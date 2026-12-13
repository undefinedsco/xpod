import { describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { createModels } from '@earendil-works/pi-ai';
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from '@earendil-works/pi-ai/providers/faux';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import {
  createRegistry,
  type Conversation,
  type ConversationId,
  type TaskInspection,
} from '@earendil-works/pi-durable';
import { createSqliteRuntime, type SqliteDatabase } from '../../../packages/xpod-afs/src/sqlite/SqliteRuntime';
import { PiDurableHarnessHost } from '../../../src/api/runs/PiDurableHarnessHost';
import { LocalRunDispatchStore, type LocalRunApprovalCandidate } from '../../../src/api/runs/LocalRunDispatchStore';
import { createLocalPiApprovalTool } from '../../../src/api/runs/PiDurableToolRecovery';
import { deriveLocalPiApprovalId } from '../../../src/api/runs/LocalPiApprovalBinding';

const ROOT = join(process.cwd(), '.test-data/pi-local-approval');
const USER = { webId: 'https://id.example.test/owner#me', podIri: 'https://pod.example.test/owner/' };
const SCOPE = { ...USER, deviceId: 'fixture-device' };
const RUN_ID = 'task/work/2026/11/25/runs.ttl#run_approval';
const REQUEST_ID = 'local-approval-run';
const ACTION = {
  target: 'https://pod.example.test/owner/notes/a.ttl',
  action: 'http://www.w3.org/ns/odrl/2/write',
  risk: 'medium' as const,
  description: 'Overwrite the note',
};

function freshDir(): string {
  mkdirSync(ROOT, { recursive: true });
  return mkdtempSync(join(ROOT, 'case-'));
}

function fauxModels() {
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  const model = faux.getModel();
  return { faux, models, modelRef: { provider: model.provider, modelId: model.id } };
}

/** A real accepted local dispatch, whose conversation is pinned before Pi acknowledges it. */
function acceptedDispatch(db: SqliteDatabase) {
  const store = new LocalRunDispatchStore(db, SCOPE);
  const receipt = store.accept({
    requestId: REQUEST_ID,
    runId: RUN_ID,
    targetDeviceId: SCOPE.deviceId,
    body: 'approve the write',
    projection: {
      thread: 'https://pod.example.test/owner/.data/task/work/index.ttl#thread',
      workspace: 'https://pod.example.test/owner/work/',
      runner: 'pi:pi',
      createdAt: 1,
    },
  }, USER);
  return { store, receipt };
}

type Host = PiDurableHarnessHost;

async function openHost(input: {
  dir: string;
  models: ReturnType<typeof createModels>;
  candidates: (conversationId: number) => readonly LocalRunApprovalCandidate[];
}): Promise<{ host: Host }> {
  return PiDurableHarnessHost.open({
    storageDir: input.dir,
    models: input.models,
    registry: createRegistry(),
    tools: [createLocalPiApprovalTool({ binding: { listCandidates: input.candidates } })],
    settings: { restartLimit: 3 },
  }, BACKGROUND_CONTEXT);
}

async function configure(host: Host, modelRef: { provider: string; modelId: string }): Promise<Conversation> {
  const conversation = await host.rootConversation();
  await conversation.configure({ model: modelRef }, BACKGROUND_CONTEXT);
  return conversation;
}

async function waitForParked(host: Host): Promise<TaskInspection> {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    const parked = (await host.inspect()).tasks.find(task =>
      task.record.kind === 'pi.tool' && task.state.kind === 'sleeping');
    if (parked) return parked;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  throw new Error('Approval call did not park');
}

/** The park checkpoint is on the task record, not on the scheduler inspection view. */
function checkpointOf(task: TaskInspection): Record<string, unknown> {
  const state = task.record.state;
  if (state.status !== 'sleeping') throw new Error('Task is not sleeping');
  const parked = state.checkpoint as { readonly phase?: unknown; readonly checkpoint?: unknown };
  if (parked.phase !== 'parked' || !parked.checkpoint || typeof parked.checkpoint !== 'object') {
    throw new Error('Task has no parked checkpoint');
  }
  return parked.checkpoint as Record<string, unknown>;
}

async function toolResults(conversation: Conversation): Promise<string> {
  const page = await conversation.entries({ order: 'ascending' }, 100, undefined, BACKGROUND_CONTEXT);
  return JSON.stringify(page.items.filter(entry => entry.kind === 'pi.tool-result'));
}

describe('local Pi runtime-owned approval identity', () => {
  it('derives the gate from the accepted Run and Pi call, refuses model-chosen identity, and keeps it across restart', async () => {
    const dir = freshDir();
    const { faux, models, modelRef } = fauxModels();
    const sqlite = createSqliteRuntime();
    const db = sqlite.openDatabase(join(dir, 'dispatch.sqlite'));
    const { store, receipt } = acceptedDispatch(db);
    const listed: { confirmedBeforeAck: boolean }[] = [];
    let conversationId: ConversationId | undefined;
    const candidates = (id: number): readonly LocalRunApprovalCandidate[] => {
      const candidates = store.approvalCandidates(id);
      listed.push({ confirmedBeforeAck: candidates.some(candidate =>
        candidate.requestId === receipt.requestId && candidate.submissionId === undefined) });
      return candidates;
    };

    let host: Awaited<ReturnType<typeof openHost>> | undefined;
    try {
      host = await openHost({ dir, models, candidates });
      conversationId = (await configure(host.host, modelRef)).id;
      // Pin the native conversation before Pi's submit acknowledgement.
      store.bindSubmissionConversation(receipt, conversationId);
      expect(store.confirmedSubmission(receipt)).toBeUndefined();

      faux.setResponses([
        // The model names an approval and attempt: rejected by the production
        // schema, so neither value can enter a gate.
        fauxAssistantMessage(fauxToolCall('request_approval', {
          ...ACTION, approvalId: 'attacker-chosen', attemptId: 'another-attempt',
        }), { stopReason: 'toolUse' }),
        // The production call carries action details only.
        fauxAssistantMessage(fauxToolCall('request_approval', ACTION, { id: 'call-approved' }), { stopReason: 'toolUse' }),
        fauxAssistantMessage('continued after approval'),
      ]);
      const submitted = await host.host.submit(conversationId, {
        type: 'input', requestId: REQUEST_ID, content: 'write the note',
      });

      const parked = await waitForParked(host.host);
      const checkpoint = checkpointOf(parked);
      const expectedApprovalId = deriveLocalPiApprovalId({
        runId: RUN_ID,
        attemptId: receipt.attemptId,
        submissionId: submitted.id,
        conversationId,
        taskId: String(parked.record.id),
        callId: 'call-approved',
      });
      expect(checkpoint).toEqual({
        approvalId: expectedApprovalId,
        attemptId: receipt.attemptId,
        runId: RUN_ID,
        requestId: REQUEST_ID,
        submissionId: submitted.id,
        conversationId,
        callId: 'call-approved',
      });
      // The gate was selected while the dispatch had no native submission yet.
      expect(listed.at(-1)?.confirmedBeforeAck).toBe(true);
      const initialResults = await toolResults(await host.host.conversation(conversationId));
      expect(initialResults).toContain('Validation failed');
      expect(initialResults).not.toContain('attacker-chosen:');

      // Reopen the writer: the park and its runtime-derived identity survive.
      await host.host.close();
      host = await openHost({ dir, models, candidates });
      const resumedPark = await waitForParked(host.host);
      expect(checkpointOf(resumedPark)).toEqual(checkpoint);
      const resumed = await host.host.findSubmission(conversationId, REQUEST_ID);
      expect(resumed?.id).toBe(submitted.id);
      expect(resumed).toBeDefined();

      // A decision for another attempt never reaches this park.
      expect(await host.host.deliverApproval({
        conversationId,
        approvalId: expectedApprovalId,
        attemptId: 'another-attempt',
        decision: { outcome: 'approved' },
      })).toEqual({ status: 'stale_attempt', boundAttemptId: receipt.attemptId });
      expect(await host.host.deliverApproval({
        conversationId,
        approvalId: expectedApprovalId,
        attemptId: receipt.attemptId,
        decision: { outcome: 'approved' },
      })).toEqual({ status: 'delivered' });

      expect((await host.host.waitForSubmission(resumed!)).status).toBe('done');
      const resumedConversation = await host.host.conversation(conversationId);
      expect(await toolResults(resumedConversation)).toContain(`${expectedApprovalId}:approved`);

      // Reconnect and replay the Pod feed: the same stable id and attempt are a
      // duplicate, never a second effect.
      await host.host.close();
      host = await openHost({ dir, models, candidates });
      const receipts: string[] = [];
      const results = await host.host.redeliverApprovals({
        conversationId,
        attemptId: receipt.attemptId,
        feed: {
          listDecided: async () => [{
            approvalId: expectedApprovalId,
            attemptId: receipt.attemptId,
            decision: { outcome: 'approved' },
          }],
        },
        receipts: { writeDeliveryReceipt: async value => { receipts.push(`${value.approvalId}:${value.status}`); } },
      });
      expect(results).toEqual([{ status: 'duplicate' }]);
      expect(receipts).toEqual([`${expectedApprovalId}:duplicate`]);
      // Exactly three model rounds for this Run: the rejected identity call, the
      // approved call, and the final answer. Restart and duplicate delivery add none.
      expect(faux.state.callCount).toBe(3);
    } finally {
      try {
        await host?.host.close();
      } finally {
        db.close();
        rmSync(dir, { recursive: true, force: true });
      }
    }
  }, 60_000);

  it('requires a program-owned binding source and fails closed for absent, stale, or ambiguous candidates', async () => {
    expect(() => createLocalPiApprovalTool({} as never)).toThrow('program-owned Run binding source');

    const dir = freshDir();
    const { faux, models, modelRef } = fauxModels();
    const sqlite = createSqliteRuntime();
    const db = sqlite.openDatabase(join(dir, 'dispatch.sqlite'));
    const { store, receipt } = acceptedDispatch(db);
    let candidates: readonly LocalRunApprovalCandidate[] = [];
    let host: Awaited<ReturnType<typeof openHost>> | undefined;
    try {
      host = await openHost({ dir, models, candidates: () => candidates });
      const conversation = await configure(host.host, modelRef);
      store.bindSubmissionConversation(receipt, conversation.id);

      const runTool = async (requestId: string, answer: string) => {
        faux.setResponses([
          fauxAssistantMessage(fauxToolCall('request_approval', ACTION), { stopReason: 'toolUse' }),
          fauxAssistantMessage(answer),
        ]);
        const submission = await host!.host.submit(conversation.id, {
          type: 'input', requestId, content: 'go',
        });
        expect((await host!.host.waitForSubmission(submission)).status).toBe('done');
      };

      // Absent: no candidate for this conversation, so no park and no gate.
      candidates = [];
      await runTool(`${REQUEST_ID}-absent`, 'no binding');
      expect(await toolResults(conversation)).toContain('No accepted local Run');
      expect((await host.host.inspect()).tasks.some(task => task.state.kind === 'sleeping')).toBe(false);

      const pinned = {
        requestId: receipt.requestId,
        runId: receipt.runId,
        attemptId: receipt.attemptId,
        conversationId: conversation.id,
      };
      // The confirmed candidate must be checked even if an unconfirmed copy
      // of the same candidate appeared first.
      candidates = [pinned, { ...pinned, submissionId: 999_999 }];
      await runTool(REQUEST_ID, 'stale binding');
      expect(await toolResults(conversation)).toContain('binding is stale (submission_mismatch)');
      expect((await host.host.inspect()).tasks.some(task => task.state.kind === 'sleeping')).toBe(false);

      // Ambiguous: two local candidate records for one request with different
      // Run attempts are never tie-broken by conversation id.
      candidates = [
        {
          requestId: receipt.requestId,
          runId: receipt.runId,
          attemptId: receipt.attemptId,
          conversationId: conversation.id,
        },
        {
          requestId: receipt.requestId,
          runId: receipt.runId,
          attemptId: 'replacement-attempt',
          conversationId: conversation.id,
        },
      ];
      await runTool(`${REQUEST_ID}-ambiguous`, 'ambiguous binding');
      expect(await toolResults(conversation)).toContain('ambiguous (candidate_identity_conflict)');
      expect((await host.host.inspect()).tasks.some(task => task.state.kind === 'sleeping')).toBe(false);
    } finally {
      try {
        await host?.host.close();
      } finally {
        db.close();
        rmSync(dir, { recursive: true, force: true });
      }
    }
  }, 60_000);
});
