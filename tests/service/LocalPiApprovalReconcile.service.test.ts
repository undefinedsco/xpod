import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { createModels } from '@earendil-works/pi-ai';
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from '@earendil-works/pi-ai/providers/faux';
import { createRegistry, type Conversation } from '@earendil-works/pi-durable';
import {
  createLocalPiApprovalTool,
  requestApprovalTool,
  type ApprovedApprovalRecord,
  type LocalPendingApproval,
} from '../../src/api/runs/PiDurableToolRecovery';
import type { LocalRunApprovalSource } from '../../src/api/runs/LocalPiRunDevice';
import { LocalRunDispatchStore, type LocalRunDispatchReceipt } from '../../src/api/runs/LocalRunDispatchStore';
import { PiDurableHarnessHost } from '../../src/api/runs/PiDurableHarnessHost';
import { RunProjectionOutbox, type RunProjectionScope } from '../../src/api/runs/RunProjectionOutbox';
import { getSqliteRuntime } from '../../src/storage/SqliteRuntime';

const ROOT = path.join(process.cwd(), '.test-data/pi-approval-reconcile');
const scope: RunProjectionScope = {
  webId: 'https://pod.example/profile#me',
  podIri: 'https://pod.example/',
  deviceId: 'fixture-device',
};

const scratchDirectories: string[] = [];
afterAll(async () => {
  await Promise.all(scratchDirectories.map(directory => rm(directory, { recursive: true, force: true })));
});

function request(attemptSeed: string) {
  return {
    requestId: `approval-reconcile-${attemptSeed}`,
    runId: `task/approval/2026/11/25/runs.ttl#run_${attemptSeed}`,
    targetDeviceId: scope.deviceId,
    body: `approval fixture ${attemptSeed}`,
    projection: {
      thread: 'https://pod.example/.data/chat/default/index.ttl#thread',
      workspace: 'https://pod.example/work/',
      runner: 'pi:pi',
      createdAt: 1,
    },
  };
}

function parkCall(approvalId: string, attemptId: string) {
  return fauxToolCall('request_approval', {
    approvalId,
    attemptId,
    target: 'https://pod.example/notes/a.ttl',
    action: 'https://pod.example/policies/write',
    risk: 'medium',
    description: 'Overwrite note',
  });
}

interface Receipt {
  approvalId: string;
  attemptId: string;
  status: 'delivered' | 'duplicate' | 'closed';
  at: number;
}

/**
 * A program-owned scoped source over mutable in-memory decisions. It implements
 * the feed contract: a decision leaves the feed once its delivery is receipted.
 * `receipts` records every write attempt; only a successful write is durable.
 */
function approvalSource(decided: ApprovedApprovalRecord[], receipts: Receipt[], failFirstReceipt = false): LocalRunApprovalSource & {
  listCalls: number;
  listedAttempts: string[];
} {
  const durable = new Set<string>();
  const key = (receipt: Pick<Receipt, 'approvalId' | 'attemptId'>) => `${receipt.approvalId}\0${receipt.attemptId}`;
  const source = {
    listCalls: 0,
    listedAttempts: [] as string[],
    feed: {
      listDecided: async (attemptId: string) => {
        source.listCalls += 1;
        source.listedAttempts.push(attemptId);
        return decided.filter(approval => !durable.has(key(approval)));
      },
    },
    receipts: {
      writeDeliveryReceipt: async (receipt: Receipt) => {
        receipts.push(receipt);
        if (failFirstReceipt) {
          failFirstReceipt = false;
          throw new Error('fixture lost the Pod receipt acknowledgement');
        }
        durable.add(key(receipt));
      },
    },
  };
  return source;
}

async function scratch(): Promise<string> {
  await mkdir(ROOT, { recursive: true });
  const directory = await mkdtemp(path.join(ROOT, 'device-'));
  scratchDirectories.push(directory);
  return directory;
}

async function waitFor(check: () => boolean | Promise<boolean>, timeoutMs = 10_000): Promise<void> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (await check()) return;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  throw new Error('timed out waiting for condition');
}

function approvalResults(conversation: Conversation) {
  return conversation.entries({ order: 'ascending' }, 100, undefined, BACKGROUND_CONTEXT)
    .then(page => page.items.filter(entry => entry.kind === 'pi.tool-result'));
}

async function toolResults(conversation: Conversation): Promise<number> {
  return (await approvalResults(conversation)).length;
}

describe('Local Pi approval reconciliation', () => {
  it('publishes only the owner-facing action and retries the same approval after a lost publication acknowledgement', async () => {
    const root = await scratch();
    const db = getSqliteRuntime().openDatabase(path.join(root, 'dispatch.sqlite'));
    const dispatch = new LocalRunDispatchStore(db, scope);
    const outbox = new RunProjectionOutbox(db, scope);
    let accepted: LocalRunDispatchReceipt;
    const faux = fauxProvider();
    const models = createModels();
    models.setProvider(faux.provider);
    const model = faux.getModel();
    const action = {
      target: 'https://pod.example/notes/a.ttl', action: 'https://pod.example/policies/write',
      risk: 'medium' as const, description: 'Overwrite note',
    };
    faux.setResponses([
      fauxAssistantMessage(fauxToolCall('request_approval', action), { stopReason: 'toolUse' }),
      fauxAssistantMessage('approved after restart'),
    ]);
    const publications: LocalPendingApproval[] = [];
    const receipts: Receipt[] = [];
    const decisions: ApprovedApprovalRecord[] = [];
    const source = {
      ...approvalSource(decisions, receipts),
      async publishPending(approval: LocalPendingApproval, signal: AbortSignal) {
        signal.throwIfAborted();
        publications.push(approval);
        if (publications.length === 1) throw new Error('fixture lost publication response');
      },
    };
    const open = () => PiDurableHarnessHost.open({
      storageDir: path.join(root, 'harness'), models, registry: createRegistry(),
      tools: [createLocalPiApprovalTool({ binding: { listCandidates: id => dispatch.approvalCandidates(id) } })],
      localRunDevice: () => ({
        dispatch, outbox, approvalIntervalMs: 0,
        resolveApprovals: binding => {
          expect(binding).toEqual({ runId: accepted.runId, attemptId: accepted.attemptId });
          return source;
        },
        syncNextProjection: async () => false,
        configureConversation: conversation =>
          conversation.configure({ model: { provider: model.provider, modelId: model.id } }, BACKGROUND_CONTEXT),
      }),
    }, BACKGROUND_CONTEXT);
    let opened: Awaited<ReturnType<typeof open>> | undefined;
    try {
      opened = await open();
      accepted = opened.localRuns!.accept(request('publish-approval'), scope);
      await waitFor(() => publications.length === 1);
      const approval = publications[0]!;
      expect(approval).toEqual({
        ...action, approvalId: expect.stringMatching(/^approval_[a-f0-9]{32}$/u),
        createdAt: expect.any(Number), expiresAt: expect.any(Number),
      });
      expect(faux.state.callCount).toBe(1);
      expect(receipts).toEqual([]);
      await opened.host.close();
      opened = undefined;

      decisions.push({ approvalId: approval.approvalId, attemptId: accepted.attemptId, decision: { outcome: 'approved' } });
      opened = await open();
      await waitFor(() => receipts.length === 1);
      const native = dispatch.confirmedSubmission(accepted)!;
      expect(JSON.stringify(await opened.host.readLocalTurn({ ...native, requestId: accepted.requestId })))
        .toContain('approved after restart');
      expect(publications).toEqual([approval, approval]);
      expect(receipts[0]).toMatchObject({ approvalId: approval.approvalId, attemptId: accepted.attemptId, status: 'delivered' });
      expect(faux.state.callCount).toBe(2);
    } finally {
      try {
        await opened?.host.close();
      } finally {
        db.close();
      }
    }
  }, 60_000);

  it('keeps a second turn in SQLite while the first is parked and admits it after restart and Stop', async () => {
    const root = await scratch();
    const sqlite = getSqliteRuntime();
    const filename = path.join(root, 'dispatch.sqlite');
    let db = sqlite.openDatabase(filename);
    const faux = fauxProvider();
    const models = createModels();
    models.setProvider(faux.provider);
    const model = faux.getModel();
    const first = request('stop-and-follow');
    const follow = { thread: first.projection.thread, clientRequestId: 'queued-follow-up', body: 'follow-up input' };
    let dispatch = new LocalRunDispatchStore(db, scope);
    const open = () => PiDurableHarnessHost.open({
      storageDir: path.join(root, 'harness'), models, registry: createRegistry(), tools: [requestApprovalTool],
      localRunDevice: () => ({
        dispatch, outbox: new RunProjectionOutbox(db, scope), syncNextProjection: async () => false,
        configureConversation: conversation =>
          conversation.configure({ model: { provider: model.provider, modelId: model.id } }, BACKGROUND_CONTEXT),
      }),
    }, BACKGROUND_CONTEXT);
    let opened: Awaited<ReturnType<typeof open>> | undefined;
    try {
      opened = await open();
      const firstReceipt = opened.localRuns!.accept(first, scope);
      faux.setResponses([
        fauxAssistantMessage(parkCall('approval-before-stop', firstReceipt.attemptId), { stopReason: 'toolUse' }),
      ]);
      await waitFor(async () => (await opened!.host.waitingTasks()).some(task => task.phase === 'parked'));
      const original = dispatch.confirmedSubmission(firstReceipt)!;
      const waiting = opened.localRuns!.submitThreadTurn(follow, scope).then(
        () => 'answered',
        (error: Error) => error.name,
      );
      await waitFor(() => dispatch.nextAccepted()?.body === follow.body);
      const queued = dispatch.nextAccepted()!;
      expect(await opened.host.findSubmission(original.conversationId as Conversation['id'], queued.requestId)).toBeUndefined();

      const other = request('independent-thread');
      other.projection.thread += '_independent';
      faux.setResponses([fauxAssistantMessage('independent answer')]);
      const otherReceipt = opened.localRuns!.accept(other, scope);
      await waitFor(() => Boolean(dispatch.confirmedSubmission(otherReceipt)));
      const independent = dispatch.confirmedSubmission(otherReceipt)!;
      expect(independent.conversationId).not.toBe(original.conversationId);
      await expect(opened.host.readLocalTurn({ ...independent, requestId: otherReceipt.requestId }))
        .resolves.toEqual(expect.arrayContaining([expect.objectContaining({ kind: 'pi.assistant' })]));
      expect(dispatch.nextAccepted()?.requestId).toBe(queued.requestId);

      await opened.host.close();
      opened = undefined;
      expect(await waiting).toBe('AbortError');
      db.close();
      db = sqlite.openDatabase(filename);
      dispatch = new LocalRunDispatchStore(db, scope);
      opened = await open();
      expect(dispatch.nextAccepted()?.requestId).toBe(queued.requestId);
      const answer = opened.localRuns!.submitThreadTurn(follow, scope);
      // Attach a handler before stopping the active task, so failed admission
      // is reported by the assertion below rather than as an unhandled rejection.
      void answer.catch(() => undefined);
      faux.setResponses([fauxAssistantMessage('answer after Stop')]);
      expect(await opened.host.cancelRunSubmission({ ...original, requestId: firstReceipt.requestId })).toBe('requested');

      expect(JSON.stringify(await answer)).toContain('answer after Stop');
      expect(dispatch.confirmedSubmission(queued)?.conversationId).toBe(original.conversationId);
      expect(dispatch.nextAccepted()).toBeUndefined();
      expect(faux.state.callCount).toBe(3);
    } finally {
      try {
        await opened?.host.close();
      } finally {
        db.close();
      }
    }
  }, 60_000);

  it('redelivers a decided approval on writer startup and keeps the receipt stable as a duplicate', async () => {
    const root = await scratch();
    const sqlite = getSqliteRuntime();
    const sqlitePath = path.join(root, 'dispatch.sqlite');
    const storageDir = path.join(root, 'harness');
    const faux = fauxProvider();
    const models = createModels();
    models.setProvider(faux.provider);
    const model = faux.getModel();
    let db = sqlite.openDatabase(sqlitePath);
    let dispatch = new LocalRunDispatchStore(db, scope);
    const outbox = new RunProjectionOutbox(db, scope);
    const dispatchRequest = request('startup');
    const configureConversation = async (conversation: Conversation) =>
      conversation.configure({ model: { provider: model.provider, modelId: model.id } }, BACKGROUND_CONTEXT);
    let opened: Awaited<ReturnType<typeof PiDurableHarnessHost.open>> | undefined;
    let receipt: LocalRunDispatchReceipt | undefined;
    let conversation: Conversation | undefined;
    try {
      // Park a real approval in durable Pi state, then close the writer.
      opened = await PiDurableHarnessHost.open({
        storageDir, models, registry: createRegistry(), tools: [requestApprovalTool],
        localRunDevice: () => ({
          dispatch, outbox, configureConversation,
          syncNextProjection: async () => false,
        }),
      }, BACKGROUND_CONTEXT);
      // The response factory reads the exact admitted attempt when the model
      // actually asks for approval, after acceptance has committed it.
      let attemptId = '';
      faux.setResponses([
        () => fauxAssistantMessage(parkCall('approval-startup', attemptId), { stopReason: 'toolUse' }),
        fauxAssistantMessage('approved and done'),
      ]);
      receipt = opened.localRuns!.accept(dispatchRequest, scope);
      attemptId = receipt.attemptId;
      await waitFor(() => opened!.localRuns!.recoverLocal().then(async () => {
        const waiting = await opened!.host.waitingTasks();
        return waiting.some(task => task.kind === 'pi.tool' && task.phase === 'parked');
      }));
      conversation = await opened.host.conversationForLocalThread(dispatch.localConversationBinding(receipt));
      await opened.host.close();
      opened = undefined;

      const receipts: Receipt[] = [];
      const decisions: ApprovedApprovalRecord[] = [{
        approvalId: 'approval-startup',
        attemptId: receipt.attemptId,
        decision: { outcome: 'approved' },
      }];
      const source = approvalSource(decisions, receipts);
      opened = await PiDurableHarnessHost.open({
        storageDir, models, registry: createRegistry(), tools: [requestApprovalTool],
        localRunDevice: () => ({
          dispatch, outbox, configureConversation, resolveApprovals: () => source,
          // The startup drain alone must deliver the durable decision.
          approvalIntervalMs: 0,
          syncNextProjection: async () => false,
        }),
      }, BACKGROUND_CONTEXT);
      conversation = await opened.host.readLocalThread(dispatch.localConversationBinding(receipt!));
      expect(conversation).toBeDefined();
      await waitFor(() => receipts.length === 1);
      expect(source.listedAttempts.length).toBeGreaterThan(0);
      expect(source.listedAttempts.every(attempt => attempt === receipt!.attemptId)).toBe(true);
      expect(receipts[0]).toMatchObject({
        approvalId: 'approval-startup', attemptId: receipt!.attemptId, status: 'delivered',
      });
      await waitFor(async () => (await toolResults(conversation!)) === 1);
      // The original decision remains the one durable result; the signal ran once.
      expect(await toolResults(conversation!)).toBe(1);
      expect((await opened.host.waitingTasks()).filter(task => task.kind === 'pi.tool')).toHaveLength(0);
      expect(dispatch.pendingApprovalReconciliations()).toEqual([]);
    } finally {
      await opened?.host.close().catch(() => undefined);
      db.close();
    }
  }, 60_000);

  it('polls decided approvals periodically, ignores a stale attempt, and stops on close', async () => {
    const root = await scratch();
    const sqlite = getSqliteRuntime();
    let db = sqlite.openDatabase(path.join(root, 'dispatch.sqlite'));
    const dispatch = new LocalRunDispatchStore(db, scope);
    const outbox = new RunProjectionOutbox(db, scope);
    const faux = fauxProvider();
    const models = createModels();
    models.setProvider(faux.provider);
    const model = faux.getModel();
    const receipts: Receipt[] = [];
    const decisions: ApprovedApprovalRecord[] = [];
    const source = approvalSource(decisions, receipts);
    let canReachPod = false;
    const resolveApprovals = vi.fn(async () => canReachPod ? source : undefined);
    let attemptId = '';
    let opened: Awaited<ReturnType<typeof PiDurableHarnessHost.open>> | undefined;
    try {
      opened = await PiDurableHarnessHost.open({
        storageDir: path.join(root, 'harness'), models, registry: createRegistry(), tools: [requestApprovalTool],
        localRunDevice: () => ({
          dispatch, outbox, resolveApprovals, approvalIntervalMs: 20,
          configureConversation: conversation =>
            conversation.configure({ model: { provider: model.provider, modelId: model.id } }, BACKGROUND_CONTEXT),
          syncNextProjection: async () => false,
        }),
      }, BACKGROUND_CONTEXT);
      const accepted = opened.localRuns!.accept(request('periodic'), scope);
      attemptId = accepted.attemptId;
      // The factory resolves the exact persisted attempt after admission.
      faux.setResponses([
        () => fauxAssistantMessage(parkCall('approval-periodic', attemptId), { stopReason: 'toolUse' }),
        fauxAssistantMessage('approved once'),
      ]);
      await waitFor(async () => (await opened!.host.waitingTasks()).some(task => task.phase === 'parked'));
      await waitFor(() => resolveApprovals.mock.calls.length > 0);
      expect(resolveApprovals).toHaveBeenCalledWith({ runId: accepted.runId, attemptId }, expect.any(AbortSignal));
      expect(source.listCalls).toBe(0);
      const conversation = await opened.host.conversationForLocalThread(dispatch.localConversationBinding(accepted));
      const callsBeforeDecision = source.listCalls;
      decisions.push(
        // A decision bound to another attempt is never signalled or receipted.
        { approvalId: 'approval-stale', attemptId: 'replaced-attempt', decision: { outcome: 'approved' } },
        { approvalId: 'approval-periodic', attemptId, decision: { outcome: 'approved' } },
      );
      canReachPod = true;
      await waitFor(() => source.listCalls > callsBeforeDecision && receipts.length === 1);
      expect(receipts).toEqual([expect.objectContaining({
        approvalId: 'approval-periodic', attemptId, status: 'delivered',
      })]);
      expect(source.listedAttempts.every(candidate => candidate === attemptId)).toBe(true);
      await waitFor(async () => (await toolResults(conversation)) === 1);
      expect(await toolResults(conversation)).toBe(1);

      await opened.host.close();
      opened = undefined;
      const callsAfterClose = source.listCalls;
      await new Promise(resolve => setTimeout(resolve, 100));
      expect(source.listCalls).toBe(callsAfterClose);
    } finally {
      await opened?.host.close().catch(() => undefined);
      db.close();
    }
  }, 60_000);

  it.each(['approved', 'rejected', 'expired'] as const)('delivers a %s approval on reconnect', async outcome => {
    const root = await scratch();
    const sqlite = getSqliteRuntime();
    const db = sqlite.openDatabase(path.join(root, 'dispatch.sqlite'));
    const dispatch = new LocalRunDispatchStore(db, scope);
    const outbox = new RunProjectionOutbox(db, scope);
    const faux = fauxProvider();
    const models = createModels();
    models.setProvider(faux.provider);
    const model = faux.getModel();
    const receipts: Receipt[] = [];
    const decisions: ApprovedApprovalRecord[] = [];
    const source = approvalSource(decisions, receipts);
    let opened: Awaited<ReturnType<typeof PiDurableHarnessHost.open>> | undefined;
    try {
      opened = await PiDurableHarnessHost.open({
        storageDir: path.join(root, 'harness'), models, registry: createRegistry(), tools: [requestApprovalTool],
        localRunDevice: () => ({
          dispatch, outbox, resolveApprovals: () => source,
          // Only the explicit reconnect pass may drain decisions here.
          approvalIntervalMs: 0,
          configureConversation: conversation =>
            conversation.configure({ model: { provider: model.provider, modelId: model.id } }, BACKGROUND_CONTEXT),
          syncNextProjection: async () => false,
        }),
      }, BACKGROUND_CONTEXT);
      const accepted = opened.localRuns!.accept(request('reconnect'), scope);
      const attemptId = accepted.attemptId;
      faux.setResponses([
        () => fauxAssistantMessage(parkCall('approval-reconnect', attemptId), { stopReason: 'toolUse' }),
        fauxAssistantMessage('approval resolved after reconnect'),
      ]);
      await waitFor(async () => (await opened!.host.waitingTasks()).some(task => task.phase === 'parked'));
      const conversation = await opened.host.conversationForLocalThread(dispatch.localConversationBinding(accepted));
      expect(receipts).toEqual([]);
      decisions.push({ approvalId: 'approval-reconnect', attemptId, decision: { outcome } });

      await opened.localRuns!.syncProjection();
      await waitFor(() => receipts.length === 1);
      expect(receipts[0]).toMatchObject({
        approvalId: 'approval-reconnect', attemptId, status: 'delivered',
      });
      await waitFor(async () => (await toolResults(conversation)) === 1);
      const results = await approvalResults(conversation);
      expect(results).toHaveLength(1);
      expect(JSON.stringify(results[0])).toContain(`approval-reconnect:${outcome}`);
    } finally {
      await opened?.host.close().catch(() => undefined);
      db.close();
    }
  }, 60_000);

  it('retries a lost receipt after the run ended and confirms the duplicate without re-running the tool', async () => {
    const root = await scratch();
    const sqlite = getSqliteRuntime();
    let db = sqlite.openDatabase(path.join(root, 'dispatch.sqlite'));
    const dispatch = new LocalRunDispatchStore(db, scope);
    const outbox = new RunProjectionOutbox(db, scope);
    const faux = fauxProvider();
    const models = createModels();
    models.setProvider(faux.provider);
    const model = faux.getModel();
    const receipts: Receipt[] = [];
    const decisions: ApprovedApprovalRecord[] = [];
    const source = approvalSource(decisions, receipts, true);
    let attemptId = '';
    let opened: Awaited<ReturnType<typeof PiDurableHarnessHost.open>> | undefined;
    try {
      opened = await PiDurableHarnessHost.open({
        storageDir: path.join(root, 'harness'), models, registry: createRegistry(), tools: [requestApprovalTool],
        localRunDevice: () => ({
          dispatch, outbox, resolveApprovals: () => source,
          // The test drives both drains explicitly.
          approvalIntervalMs: 0,
          configureConversation: conversation =>
            conversation.configure({ model: { provider: model.provider, modelId: model.id } }, BACKGROUND_CONTEXT),
          syncNextProjection: async () => false,
        }),
      }, BACKGROUND_CONTEXT);
      const accepted = opened.localRuns!.accept(request('retry'), scope);
      attemptId = accepted.attemptId;
      faux.setResponses([
        () => fauxAssistantMessage(parkCall('approval-retry', attemptId), { stopReason: 'toolUse' }),
        fauxAssistantMessage('approved exactly once'),
      ]);
      await waitFor(async () => (await opened!.host.waitingTasks()).some(task => task.phase === 'parked'));
      const conversation = await opened.host.conversationForLocalThread(dispatch.localConversationBinding(accepted));
      decisions.push({ approvalId: 'approval-retry', attemptId, decision: { outcome: 'approved' } });

      await opened.localRuns!.reconcileApprovals();
      expect(receipts).toEqual([expect.objectContaining({
        approvalId: 'approval-retry', attemptId, status: 'delivered',
      })]);
      // The first drain reached the durable signal but lost its Pod receipt.
      await waitFor(() => receipts.length === 1);
      // The native run can finish before the Pod confirmation exists.
      await waitFor(() => !dispatch.pendingNativeProjections().some(binding => binding.requestId === accepted.requestId));
      await waitFor(async () => (await toolResults(conversation)) === 1);
      expect(receipts[0]).toMatchObject({
        approvalId: 'approval-retry', attemptId, status: 'delivered',
      });

      // The next drain re-reads the still-unreceipted decision and answers with
      // the stable duplicate receipt, whether or not a live observer already
      // requested it.
      await opened.localRuns!.reconcileApprovals();
      await waitFor(() => receipts.some(entry => entry.status === 'duplicate'));
      expect(receipts.filter(entry => entry.status === 'duplicate').at(-1)).toMatchObject({
        approvalId: 'approval-retry', attemptId, status: 'duplicate',
      });
      // The decision itself never changes; only its delivery acknowledgement does.
      expect(receipts[0]).toMatchObject({
        approvalId: 'approval-retry', attemptId, status: 'delivered',
      });
      // A duplicate keeps the original decision and never runs the tool again.
      expect(await toolResults(conversation)).toBe(1);
      expect(dispatch.pendingApprovalReconciliations()).toEqual([]);
    } finally {
      await opened?.host.close().catch(() => undefined);
      db.close();
    }
  }, 60_000);

  it('aborts an in-flight Pod approval read and keeps its retry marker when the writer closes', async () => {
    const root = await scratch();
    const db = getSqliteRuntime().openDatabase(path.join(root, 'dispatch.sqlite'));
    const dispatch = new LocalRunDispatchStore(db, scope);
    const outbox = new RunProjectionOutbox(db, scope);
    const faux = fauxProvider();
    const models = createModels();
    models.setProvider(faux.provider);
    const model = faux.getModel();
    const accepted = dispatch.accept(request('shutdown'), scope);
    faux.setResponses([
      fauxAssistantMessage(parkCall('approval-shutdown', accepted.attemptId), { stopReason: 'toolUse' }),
    ]);
    const writeDeliveryReceipt = vi.fn(async () => undefined);
    let readSignal: AbortSignal | undefined;
    const source: LocalRunApprovalSource = {
      feed: {
        async listDecided(_attemptId, signal) {
          if (!signal) throw new Error('Approval read did not receive a cancellation signal');
          readSignal = signal;
          signal.throwIfAborted();
          return new Promise((_, reject) => {
            signal.addEventListener('abort', () => reject(signal.reason), { once: true });
          });
        },
      },
      receipts: { writeDeliveryReceipt },
    };
    let opened: Awaited<ReturnType<typeof PiDurableHarnessHost.open>> | undefined;
    try {
      opened = await PiDurableHarnessHost.open({
        storageDir: path.join(root, 'harness'), models, registry: createRegistry(), tools: [requestApprovalTool],
        localRunDevice: () => ({
          dispatch, outbox, resolveApprovals: () => source, approvalIntervalMs: 0,
          configureConversation: conversation =>
            conversation.configure({ model: { provider: model.provider, modelId: model.id } }, BACKGROUND_CONTEXT),
          syncNextProjection: async () => false,
        }),
      }, BACKGROUND_CONTEXT);
      await waitFor(() => readSignal !== undefined);
      await opened.host.close();
      opened = undefined;
      expect(readSignal?.aborted).toBe(true);
      expect(writeDeliveryReceipt).not.toHaveBeenCalled();
      expect(dispatch.pendingApprovalReconciliations()).toEqual([
        expect.objectContaining({ requestId: accepted.requestId, attemptId: accepted.attemptId }),
      ]);
    } finally {
      await opened?.host.close().catch(() => undefined);
      db.close();
    }
  }, 60_000);
});
