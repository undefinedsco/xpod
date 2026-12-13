import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { createModels } from '@earendil-works/pi-ai';
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from '@earendil-works/pi-ai/providers/faux';
import { createRegistry, type Conversation } from '@earendil-works/pi-durable';
import type { LocalRunCancellationSource } from '../../src/api/runs/LocalPiRunDevice';
import { LocalRunDispatchStore, type LocalRunDispatchReceipt } from '../../src/api/runs/LocalRunDispatchStore';
import { PiDurableHarnessHost } from '../../src/api/runs/PiDurableHarnessHost';
import { requestApprovalTool } from '../../src/api/runs/PiDurableToolRecovery';
import { RunProjectionOutbox, type RunProjectionScope } from '../../src/api/runs/RunProjectionOutbox';
import { getSqliteRuntime } from '../../src/storage/SqliteRuntime';

const ROOT = path.join(process.cwd(), '.test-data/pi-local-run-cancellation');
const scope: RunProjectionScope = {
  webId: 'https://pod.example/profile#me',
  podIri: 'https://pod.example/',
  deviceId: 'fixture-device',
};

const scratchDirectories: string[] = [];
afterAll(async () => {
  await Promise.all(scratchDirectories.map(directory => rm(directory, { recursive: true, force: true })));
});

async function scratch(): Promise<string> {
  await mkdir(ROOT, { recursive: true });
  const directory = await mkdtemp(path.join(ROOT, 'device-'));
  scratchDirectories.push(directory);
  return directory;
}

function request(seed: string) {
  return {
    requestId: `cancel-${seed}`,
    runId: `task/cancel/2026/11/25/runs.ttl#run_${seed}`,
    targetDeviceId: scope.deviceId,
    body: `cancellation fixture ${seed}`,
    projection: {
      thread: `https://pod.example/.data/chat/${seed}/index.ttl#thread`,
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

interface DeviceFixture {
  db: ReturnType<ReturnType<typeof getSqliteRuntime>['openDatabase']>;
  dispatch: LocalRunDispatchStore;
  outbox: RunProjectionOutbox;
  models: ReturnType<typeof createModels>;
  faux: ReturnType<typeof fauxProvider>;
  model: NonNullable<ReturnType<ReturnType<typeof fauxProvider>['getModel']>>;
}

function fixture(root: string): DeviceFixture {
  const db = getSqliteRuntime().openDatabase(path.join(root, 'dispatch.sqlite'));
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  return {
    db,
    dispatch: new LocalRunDispatchStore(db, scope),
    outbox: new RunProjectionOutbox(db, scope),
    models,
    faux,
    model: faux.getModel(),
  };
}

function openDevice(input: DeviceFixture & {
  root: string;
  resolveCancellation?: LocalRunCancellationSource;
  cancellationIntervalMs?: number;
}): Promise<Awaited<ReturnType<typeof PiDurableHarnessHost.open>>> {
  return PiDurableHarnessHost.open({
    storageDir: path.join(input.root, 'harness'),
    models: input.models,
    registry: createRegistry(),
    tools: [requestApprovalTool],
    localRunDevice: () => ({
      dispatch: input.dispatch,
      outbox: input.outbox,
      ...(input.resolveCancellation === undefined ? {} : { resolveCancellation: input.resolveCancellation }),
      ...(input.cancellationIntervalMs === undefined ? {} : { cancellationIntervalMs: input.cancellationIntervalMs }),
      syncNextProjection: async () => false,
      configureConversation: conversation =>
        conversation.configure({ model: { provider: input.model.provider, modelId: input.model.id } }, BACKGROUND_CONTEXT),
    }),
  }, BACKGROUND_CONTEXT);
}

async function waitFor(check: () => boolean | Promise<boolean>, timeoutMs = 10_000): Promise<void> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (await check()) return;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  throw new Error('timed out waiting for condition');
}

function bindingKey(run: Readonly<{ runId: string; attemptId: string }>): string {
  return `${run.runId}\0${run.attemptId}`;
}

function conversationId(native: { conversationId: number }): Conversation['id'] {
  return native.conversationId as Conversation['id'];
}

describe('Local Pi Run cancellation reconciliation', () => {
  it('enumerates only confirmed, nonterminal native submissions for the exact accepted attempt', async () => {
    const root = await scratch();
    const { db, dispatch } = fixture(root);
    try {
      const accepted = dispatch.accept(request('enumerator'), scope);
      const native = { conversationId: 21, submissionId: 47 };
      expect(dispatch.pendingNativeCancellations()).toEqual([]);
      dispatch.bindSubmissionConversation(accepted, native.conversationId);
      // A pinned conversation is not yet an admitted native submission.
      expect(dispatch.pendingNativeCancellations()).toEqual([]);
      dispatch.confirmSubmission(accepted, native);
      expect(dispatch.pendingNativeCancellations()).toEqual([{
        runId: accepted.runId,
        requestId: accepted.requestId,
        attemptId: accepted.attemptId,
        ...native,
      }]);
      dispatch.confirmTerminalProjection({
        runId: accepted.runId, requestId: accepted.requestId, ...native,
      });
      expect(dispatch.pendingNativeCancellations()).toEqual([]);
      expect(dispatch.pendingNativeProjections()).toEqual([]);
    } finally {
      db.close();
    }
  });

  it('cancels only the authorized parked Run and keeps a queued neighboring turn answerable', async () => {
    const root = await scratch();
    const f = fixture(root);
    const { dispatch } = f;
    const first = request('neighbor');
    const follow = { thread: first.projection.thread, clientRequestId: 'neighbor-follow-up', body: 'neighbor input' };
    const authorized = new Set<string>();
    const calls: { runId: string; attemptId: string; keys: string[] }[] = [];
    const source: LocalRunCancellationSource = (run, signal) => {
      expect(signal).toBeInstanceOf(AbortSignal);
      calls.push({ ...run, keys: Object.keys(run).sort() });
      return authorized.has(bindingKey(run));
    };
    let opened: Awaited<ReturnType<typeof PiDurableHarnessHost.open>> | undefined;
    try {
      opened = await openDevice({ ...f, root, resolveCancellation: source });
      const receipt = opened.localRuns!.accept(first, scope);
      f.faux.setResponses([
        fauxAssistantMessage(parkCall('approval-neighbor', receipt.attemptId), { stopReason: 'toolUse' }),
      ]);
      await waitFor(async () => (await opened!.host.waitingTasks()).some(task => task.phase === 'parked'));
      const native = dispatch.confirmedSubmission(receipt)!;
      const answering = opened.localRuns!.submitThreadTurn(follow, scope).then(
        value => value,
        (error: Error) => error,
      );
      await waitFor(() => dispatch.nextAccepted()?.body === follow.body);
      const queued = dispatch.nextAccepted()!;
      expect(await opened.host.findSubmission(conversationId(native), queued.requestId)).toBeUndefined();

      // No authorization yet: the parked Run and its neighbor are untouched.
      await opened.localRuns!.reconcileCancellations();
      expect(await opened.host.observeRunSubmission({ ...native, requestId: receipt.requestId }))
        .toMatchObject({ status: 'waiting_input' });
      expect(dispatch.nextAccepted()?.requestId).toBe(queued.requestId);

      // The source is asked only about an exact accepted Run and attempt; the
      // queued neighbor is never authorized, so it is never aborted.
      expect(calls.some(call => call.runId === receipt.runId && call.attemptId === receipt.attemptId)).toBe(true);
      expect(calls.every(call => call.keys.join(',') === 'attemptId,runId')).toBe(true);
      expect(calls.every(call => call.runId === receipt.runId || call.runId === queued.runId)).toBe(true);
      expect(calls.every(call => call.runId === receipt.runId
        ? call.attemptId === receipt.attemptId
        : call.attemptId === queued.attemptId)).toBe(true);

      authorized.add(bindingKey(receipt));
      f.faux.setResponses([fauxAssistantMessage('neighbor answered after the exact stop')]);
      await opened.localRuns!.reconcileCancellations();
      await waitFor(async () => (await opened!.host.observeRunSubmission({ ...native, requestId: receipt.requestId }))
        .status === 'cancelled');
      // A replayed authorization after a lost receipt still names only this Run.
      await opened.localRuns!.reconcileCancellations();
      await opened.localRuns!.reconcileCancellations();

      const answer = await answering;
      expect(JSON.stringify(answer)).toContain('neighbor answered after the exact stop');
      expect(dispatch.confirmedSubmission(queued)?.conversationId).toBe(native.conversationId);
      expect(dispatch.nextAccepted()).toBeUndefined();
      expect(f.faux.state.callCount).toBe(2);
      expect(calls.some(call => call.runId === receipt.runId && call.attemptId === receipt.attemptId)).toBe(true);
    } finally {
      await opened?.host.close().catch(() => undefined);
      f.db.close();
    }
  }, 60_000);

  it('makes no native cancellation while authorization is unavailable, absent or false', async () => {
    const root = await scratch();
    const f = fixture(root);
    const { dispatch } = f;
    let mode: 'throw' | 'undefined' | 'false' | 'true' = 'throw';
    const calls: { runId: string; attemptId: string }[] = [];
    const source: LocalRunCancellationSource = (run, signal) => {
      expect(signal).toBeInstanceOf(AbortSignal);
      calls.push(run);
      if (mode === 'throw') throw new Error('fixture Pod read is unavailable');
      if (mode === 'undefined') return undefined;
      return mode === 'true';
    };
    let opened: Awaited<ReturnType<typeof PiDurableHarnessHost.open>> | undefined;
    try {
      opened = await openDevice({ ...f, root, resolveCancellation: source });
      const receipt = opened.localRuns!.accept(request('unavailable'), scope);
      f.faux.setResponses([
        fauxAssistantMessage(parkCall('approval-unavailable', receipt.attemptId), { stopReason: 'toolUse' }),
      ]);
      await waitFor(async () => (await opened!.host.waitingTasks()).some(task => task.phase === 'parked'));
      const native = dispatch.confirmedSubmission(receipt)!;
      const status = async () =>
        (await opened!.host.observeRunSubmission({ ...native, requestId: receipt.requestId })).status;

      for (const next of ['throw', 'undefined', 'false'] as const) {
        mode = next;
        await opened.localRuns!.reconcileCancellations();
        expect(await status()).toBe('waiting_input');
      }
      expect(calls.length).toBeGreaterThanOrEqual(3);
      expect(calls.every(call => call.runId === receipt.runId && call.attemptId === receipt.attemptId)).toBe(true);

      mode = 'true';
      await opened.localRuns!.reconcileCancellations();
      await waitFor(async () => await status() === 'cancelled');
      expect(dispatch.pendingNativeCancellations()).toEqual([]);
    } finally {
      await opened?.host.close().catch(() => undefined);
      f.db.close();
    }
  }, 60_000);

  it('reconciles an already admitted parked Run at startup without waiting for Pod access', async () => {
    const root = await scratch();
    const sqlite = getSqliteRuntime();
    const filename = path.join(root, 'dispatch.sqlite');
    let db = sqlite.openDatabase(filename);
    let dispatch = new LocalRunDispatchStore(db, scope);
    let outbox = new RunProjectionOutbox(db, scope);
    const faux = fauxProvider();
    const models = createModels();
    models.setProvider(faux.provider);
    const model = faux.getModel();
    const accepted = request('startup');
    let receipt: LocalRunDispatchReceipt | undefined;
    let opened: Awaited<ReturnType<typeof PiDurableHarnessHost.open>> | undefined;
    const open = () => PiDurableHarnessHost.open({
      storageDir: path.join(root, 'harness'),
      models,
      registry: createRegistry(),
      tools: [requestApprovalTool],
      localRunDevice: () => ({
        dispatch,
        outbox,
        resolveCancellation: source,
        cancellationIntervalMs: 0,
        syncNextProjection: async () => false,
        configureConversation: conversation =>
          conversation.configure({ model: { provider: model.provider, modelId: model.id } }, BACKGROUND_CONTEXT),
      }),
    }, BACKGROUND_CONTEXT);
    let source: LocalRunCancellationSource = () => false;
    try {
      opened = await open();
      receipt = opened.localRuns!.accept(accepted, scope);
      faux.setResponses([
        fauxAssistantMessage(parkCall('approval-startup-cancel', receipt.attemptId), { stopReason: 'toolUse' }),
      ]);
      await waitFor(async () => (await opened!.host.waitingTasks()).some(task => task.phase === 'parked'));
      await opened.host.close();
      opened = undefined;
      db.close();

      // Reopen as a fresh writer. Startup must return while the Pod read is
      // still pending, then use the durable authorization to stop this Run.
      db = sqlite.openDatabase(filename);
      dispatch = new LocalRunDispatchStore(db, scope);
      outbox = new RunProjectionOutbox(db, scope);
      let release!: (authorized: boolean) => void;
      let readStarted!: () => void;
      const started = new Promise<void>(resolve => { readStarted = resolve; });
      const seen: string[] = [];
      source = (run, signal) => {
        expect(signal).toBeInstanceOf(AbortSignal);
        seen.push(bindingKey(run));
        readStarted();
        return new Promise<boolean>(resolve => { release = resolve; });
      };
      opened = await Promise.race([
        open(),
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error('device open waited for Pod access')), 5_000)),
      ]);
      await started;
      expect(seen).toEqual([bindingKey(receipt)]);
      expect(dispatch.pendingNativeCancellations()).toHaveLength(1);
      release(true);
      const native = dispatch.confirmedSubmission(receipt)!;
      await waitFor(async () => (await opened!.host.observeRunSubmission({
        ...native, requestId: receipt!.requestId,
      })).status === 'cancelled');
    } finally {
      await opened?.host.close().catch(() => undefined);
      db.close();
    }
  }, 60_000);

  it('retries the same nonoverlapping drain on reconnect and periodically', async () => {
    const root = await scratch();
    const f = fixture(root);
    const { dispatch } = f;
    const authorized = new Set<string>();
    let active = 0;
    let maxActive = 0;
    const calls: string[] = [];
    const source: LocalRunCancellationSource = async (run, signal) => {
      expect(signal).toBeInstanceOf(AbortSignal);
      active += 1;
      maxActive = Math.max(maxActive, active);
      calls.push(bindingKey(run));
      try {
        await new Promise(resolve => setTimeout(resolve, 20));
        return authorized.has(bindingKey(run));
      } finally {
        active -= 1;
      }
    };
    let opened: Awaited<ReturnType<typeof PiDurableHarnessHost.open>> | undefined;
    try {
      opened = await openDevice({
        ...f, root, resolveCancellation: source, cancellationIntervalMs: 20,
      });
      const reconnect = opened.localRuns!.accept(request('reconnect'), scope);
      f.faux.setResponses([
        fauxAssistantMessage(parkCall('approval-reconnect-cancel', reconnect.attemptId), { stopReason: 'toolUse' }),
      ]);
      await waitFor(async () => (await opened!.host.waitingTasks()).some(task => task.phase === 'parked'));
      await waitFor(() => calls.includes(bindingKey(reconnect)));
      expect(await opened.host.observeRunSubmission({
        ...dispatch.confirmedSubmission(reconnect)!, requestId: reconnect.requestId,
      })).toMatchObject({ status: 'waiting_input' });

      authorized.add(bindingKey(reconnect));
      // The reconnect entry point reuses the one drain.
      await opened.localRuns!.syncProjection();
      await waitFor(async () => (await opened!.host.observeRunSubmission({
        ...dispatch.confirmedSubmission(reconnect)!, requestId: reconnect.requestId,
      })).status === 'cancelled');

      const periodic = opened.localRuns!.accept(request('periodic'), scope);
      f.faux.setResponses([
        fauxAssistantMessage(parkCall('approval-periodic-cancel', periodic.attemptId), { stopReason: 'toolUse' }),
      ]);
      await waitFor(async () => (await opened!.host.waitingTasks()).some(task => task.phase === 'parked'));
      const before = calls.filter(call => call === bindingKey(periodic)).length;
      await waitFor(() => calls.filter(call => call === bindingKey(periodic)).length > before);
      expect(await opened.host.observeRunSubmission({
        ...dispatch.confirmedSubmission(periodic)!, requestId: periodic.requestId,
      })).toMatchObject({ status: 'waiting_input' });

      authorized.add(bindingKey(periodic));
      // No explicit pass: only the periodic timer may stop this exact Run.
      await waitFor(async () => (await opened!.host.observeRunSubmission({
        ...dispatch.confirmedSubmission(periodic)!, requestId: periodic.requestId,
      })).status === 'cancelled');

      expect(maxActive).toBe(1);
      expect(calls.every(call => call === bindingKey(reconnect) || call === bindingKey(periodic))).toBe(true);
    } finally {
      await opened?.host.close().catch(() => undefined);
      f.db.close();
    }
  }, 60_000);

  it('leaves a submission that settles during the authorization read alone and answers its neighbor', async () => {
    const root = await scratch();
    const f = fixture(root);
    const { dispatch } = f;
    const first = request('race');
    const follow = { thread: first.projection.thread, clientRequestId: 'race-follow-up', body: 'race neighbor input' };
    let release!: (authorized: boolean) => void;
    let readStarted!: () => void;
    const started = new Promise<void>(resolve => { readStarted = resolve; });
    const source: LocalRunCancellationSource = (run, signal) => {
      expect(signal).toBeInstanceOf(AbortSignal);
      readStarted();
      return new Promise<boolean>(resolve => { release = resolve; });
    };
    let opened: Awaited<ReturnType<typeof PiDurableHarnessHost.open>> | undefined;
    try {
      opened = await openDevice({
        ...f, root, resolveCancellation: source, cancellationIntervalMs: 0,
      });
      const receipt = opened.localRuns!.accept(first, scope);
      f.faux.setResponses([
        fauxAssistantMessage(parkCall('approval-race', receipt.attemptId), { stopReason: 'toolUse' }),
        fauxAssistantMessage('race first completed'),
        fauxAssistantMessage('race neighbor answered'),
      ]);
      await waitFor(async () => (await opened!.host.waitingTasks()).some(task => task.phase === 'parked'));
      const native = dispatch.confirmedSubmission(receipt)!;
      const answering = opened.localRuns!.submitThreadTurn(follow, scope);
      await waitFor(() => dispatch.nextAccepted()?.body === follow.body);

      const reconciling = opened.localRuns!.reconcileCancellations();
      await started;
      // The exact submission settles while the Pod authorization read is in
      // flight. The decision to stop is already stale.
      expect(await opened.host.deliverApproval({
        conversationId: conversationId(native),
        approvalId: 'approval-race',
        attemptId: receipt.attemptId,
        decision: { outcome: 'approved' },
      })).toEqual({ status: 'delivered' });
      await waitFor(async () => (await opened!.host.observeRunSubmission({
        ...native, requestId: receipt.requestId,
      })).status === 'completed');
      release(true);
      await reconciling;

      expect(await opened.host.observeRunSubmission({ ...native, requestId: receipt.requestId }))
        .toMatchObject({ status: 'completed' });
      expect(JSON.stringify(await answering)).toContain('race neighbor answered');
      expect(dispatch.nextAccepted()).toBeUndefined();
      expect(f.faux.state.callCount).toBe(3);
    } finally {
      await opened?.host.close().catch(() => undefined);
      f.db.close();
    }
  }, 60_000);

  it('aborts an in-flight authorization read on close and makes no native cancellation', async () => {
    const root = await scratch();
    const f = fixture(root);
    let readSignal: AbortSignal | undefined;
    let readStarted!: () => void;
    const started = new Promise<void>(resolve => { readStarted = resolve; });
    const source: LocalRunCancellationSource = (_run, signal) => {
      readSignal = signal;
      readStarted();
      return new Promise<boolean>((_, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
    };
    let opened: Awaited<ReturnType<typeof PiDurableHarnessHost.open>> | undefined;
    try {
      opened = await openDevice({
        ...f, root, resolveCancellation: source, cancellationIntervalMs: 0,
      });
      const cancel = vi.spyOn(opened.host, 'cancelRunSubmission');
      const receipt = opened.localRuns!.accept(request('shutdown'), scope);
      f.faux.setResponses([
        fauxAssistantMessage(parkCall('approval-shutdown-cancel', receipt.attemptId), { stopReason: 'toolUse' }),
      ]);
      await started;
      await opened.host.close();
      opened = undefined;
      expect(readSignal?.aborted).toBe(true);
      expect(cancel).not.toHaveBeenCalled();
      expect(f.dispatch.pendingNativeCancellations()).toEqual([
        expect.objectContaining({ requestId: receipt.requestId, attemptId: receipt.attemptId }),
      ]);
    } finally {
      await opened?.host.close().catch(() => undefined);
      f.db.close();
    }
  }, 60_000);
});
