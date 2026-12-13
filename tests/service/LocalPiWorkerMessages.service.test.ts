import { createModels } from '@earendil-works/pi-ai';
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from '@earendil-works/pi-ai/providers/faux';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { createRegistry, defineTool } from '@earendil-works/pi-durable';
import { obj } from '@earendil-works/pi-schema';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { expect, it } from 'vitest';
import {
  LocalRunDispatchStore,
  type LocalRunApprovalCandidate,
} from '../../src/api/runs/LocalRunDispatchStore';
import { createLocalPiWorkerMessageTools } from '../../src/api/runs/LocalPiWorkerMessageTools';
import { PiDurableHarnessHost } from '../../src/api/runs/PiDurableHarnessHost';
import { getSqliteRuntime } from '../../src/storage/SqliteRuntime';

const scope = {
  webId: 'https://id.example.test/owner#me',
  podIri: 'https://pod.example.test/owner/',
  deviceId: 'device-neutral-inbox',
};

function createAcceptedRun(store: LocalRunDispatchStore, runId: string, requestId: string) {
  return store.accept({
    requestId,
    runId,
    targetDeviceId: scope.deviceId,
    body: 'Work on the original task',
    projection: {
      thread: `${scope.podIri}.data/task/worker/index.ttl#thread_worker`,
      workspace: scope.podIri,
      runner: 'pi:pi',
      task: `${scope.podIri}.data/task/index.ttl#task_worker`,
      createdAt: Math.floor(Date.now() / 1000),
    },
  }, scope);
}

it('receives and replies via device.sqlite neutral inbox within the admitted Pi Run and closes unread messages when settled', async () => {
  const root = path.resolve('.test-data/pi-worker-messages');
  await mkdir(root, { recursive: true });
  const storageDir = await mkdtemp(path.join(root, 'inbox-'));
  const db = getSqliteRuntime().openDatabase(path.join(storageDir, 'device.sqlite'));
  const dispatch = new LocalRunDispatchStore(db, scope);
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  const model = faux.getModel();
  const candidates: LocalRunApprovalCandidate[] = [];
  let markReady!: () => void;
  let releaseWorker!: () => void;
  let markReading!: () => void;
  let markRead!: () => void;
  let releaseReply!: () => void;
  let markReplied!: () => void;
  let releaseFinish!: () => void;
  const ready = new Promise<void>(resolve => { markReady = resolve; });
  const worker = new Promise<void>(resolve => { releaseWorker = resolve; });
  const reading = new Promise<void>(resolve => { markReading = resolve; });
  const read = new Promise<void>(resolve => { markRead = resolve; });
  const reply = new Promise<void>(resolve => { releaseReply = resolve; });
  const replied = new Promise<void>(resolve => { markReplied = resolve; });
  const finish = new Promise<void>(resolve => { releaseFinish = resolve; });
  const hold = (name: string, mark: () => void, release: Promise<void>) => defineTool({
    name, description: 'Synchronize the integration fixture', parameters: obj({}),
    async execute() {
      mark();
      await release;
      return { output: [{ type: 'text', text: 'continue' }] };
    },
  });
  const opened = await PiDurableHarnessHost.open({
    storageDir,
    models,
    registry: createRegistry(),
    tools: [
      hold('wait_fixture', markReady, worker),
      hold('hold_fixture_reply', markRead, reply),
      hold('hold_fixture_finish', markReplied, finish),
      ...createLocalPiWorkerMessageTools({ listCandidates: () => candidates }, dispatch),
    ],
  }, BACKGROUND_CONTEXT);
  try {
    const conversation = await opened.host.rootConversation();
    await conversation.configure({ model: { provider: model.provider, modelId: model.id } }, BACKGROUND_CONTEXT);
    const tool = (name: string, args = {}) =>
      fauxAssistantMessage(fauxToolCall(name, args), { stopReason: 'toolUse' });
    faux.setResponses([
      tool('wait_fixture'),
      () => {
        markReading();
        return tool('read_worker_messages', { waitSeconds: 5 });
      },
      context => {
        const result = context.messages.find(message => message.role === 'toolResult' && message.toolName === 'read_worker_messages');
        expect(result?.content).toEqual([{
          type: 'text',
          text: JSON.stringify({ messages: [{ messageId: 'question', text: 'Where is the implementation?' }] }),
        }]);
        return tool('hold_fixture_reply');
      },
      tool('reply_worker_message', { messageId: 'question', reply: 'implementation.txt' }),
      tool('hold_fixture_finish'),
      fauxAssistantMessage('Finished the original work'),
    ]);
    const runId = 'task/worker/2026/12/06/runs.ttl#run_worker';
    const accepted = createAcceptedRun(dispatch, runId, 'native-worker');
    const run = {
      conversationId: conversation.id,
      requestId: accepted.requestId,
      runId,
      attemptId: accepted.attemptId,
    };
    candidates.push(run);
    const submission = await opened.host.submit(conversation.id, {
      type: 'input', requestId: run.requestId, content: 'Work on the original task',
    });
    const binding = { ...run, submissionId: submission.id };
    const isActive = () => opened.host.isRunSubmissionActive(binding);
    await ready;
    releaseWorker();
    await reading;
    await sleep(350);
    const message = { messageId: 'question', text: 'Where is the implementation?' };
    expect(dispatch.acceptWorkerMessage({ runId, ...message, active: await isActive() })).toEqual({ status: 'queued' });
    expect(dispatch.acceptWorkerMessage({ runId, ...message, active: await isActive() })).toEqual({ status: 'queued' });
    expect(() => dispatch.acceptWorkerMessage({ runId, ...message, text: 'Different question', active: true }))
      .toThrow('different text');

    await read;
    expect(dispatch.readWorkerMessageReceipt({ runId, messageId: 'question', active: await isActive() }))
      .toEqual({ status: 'received' });
    expect(dispatch.acceptWorkerMessage({ runId, messageId: 'later', text: 'Unanswered', active: await isActive() }))
      .toEqual({ status: 'queued' });
    releaseReply();
    await replied;
    expect(dispatch.readWorkerMessageReceipt({ runId, messageId: 'question', active: await isActive() }))
      .toEqual({ status: 'replied', reply: 'implementation.txt' });
    await expect(opened.host.observeRunSubmission(binding)).resolves.toMatchObject({ status: 'running' });
    releaseFinish();

    await expect(opened.host.waitForSubmission(submission)).resolves.toMatchObject({ status: 'done' });
    expect(dispatch.readWorkerMessageReceipt({ runId, messageId: 'question', active: await isActive() }))
      .toEqual({ status: 'replied', reply: 'implementation.txt' });
    expect(dispatch.readWorkerMessageReceipt({ runId, messageId: 'later', active: await isActive() }))
      .toEqual({ status: 'closed' });
    expect(dispatch.acceptWorkerMessage({ runId, messageId: 'late', text: 'Late', active: await isActive() }))
      .toEqual({ status: 'closed' });
    expect(faux.state.callCount).toBe(6);
  } finally {
    releaseWorker();
    releaseReply();
    releaseFinish();
    await opened.host.close();
    db.close();
    await rm(storageDir, { recursive: true, force: true });
  }
}, 15_000);

it('replays identical claimed batches by (runId, claimKey), resets received-unreplied messages on Harness switch, and fences stale attempts', async () => {
  const root = path.resolve('.test-data/pi-worker-messages');
  await mkdir(root, { recursive: true });
  const storageDir = await mkdtemp(path.join(root, 'neutral-inbox-'));
  const db = getSqliteRuntime().openDatabase(path.join(storageDir, 'device.sqlite'));
  try {
    const dispatch = new LocalRunDispatchStore(db, scope);
    const runId = 'task/worker/2026/12/06/runs.ttl#run_switch';
    const accepted = createAcceptedRun(dispatch, runId, 'req-switch');

    expect(dispatch.acceptWorkerMessage({ runId, messageId: 'm1', text: 'First question', active: true }))
      .toEqual({ status: 'queued' });
    expect(dispatch.acceptWorkerMessage({ runId, messageId: 'm2', text: 'Second question', active: true }))
      .toEqual({ status: 'queued' });

    // Crash-replay idempotency: same (runId, claimKey) replays the exact same batch.
    const claimKey = `pi:${accepted.attemptId}:task-42`;
    const firstRead = dispatch.readWorkerMessages({ runId, attemptId: accepted.attemptId, claimKey });
    expect(firstRead).toEqual([
      { messageId: 'm1', text: 'First question' },
      { messageId: 'm2', text: 'Second question' },
    ]);
    const replayedRead = dispatch.readWorkerMessages({ runId, attemptId: accepted.attemptId, claimKey });
    expect(replayedRead).toEqual(firstRead);

    // Reply only to m1; leave m2 received && unreplied; enqueue m3.
    dispatch.replyWorkerMessage({ runId, attemptId: accepted.attemptId, messageId: 'm1', reply: 'Answer 1' });
    // Same active attempt replay of identical reply is idempotent.
    dispatch.replyWorkerMessage({ runId, attemptId: accepted.attemptId, messageId: 'm1', reply: 'Answer 1' });
    expect(dispatch.acceptWorkerMessage({ runId, messageId: 'm3', text: 'Third question', active: true }))
      .toEqual({ status: 'queued' });

    // Same-environment Harness switch: advance attemptId & runner, reset received&&unreplied (m2) back to queued.
    const handoff = dispatch.handoffWorkerInboxToAttempt({
      runId,
      newAttemptId: 'attempt-claude-2',
      newRunner: 'acp:claude',
    });
    expect(handoff).toEqual({
      previousAttemptId: accepted.attemptId,
      resetMessageIds: ['m2'],
      pendingMessageIds: ['m2', 'm3'],
    });

    // Active-attempt write fencing: stale attempt cannot read or write replies.
    expect(() => dispatch.readWorkerMessages({
      runId, attemptId: accepted.attemptId, claimKey: `pi:${accepted.attemptId}:task-99`,
    })).toThrow('Stale execution attempt');
    expect(() => dispatch.replyWorkerMessage({
      runId, attemptId: accepted.attemptId, messageId: 'm2', reply: 'Zombie reply',
    })).toThrow('Stale execution attempt');

    // New Harness attempt reads reset m2 + queued m3 (never re-reads already replied m1).
    const nextClaimKey = 'acp:attempt-claude-2:turn-1';
    const nextClaim = dispatch.readWorkerMessages({
      runId, attemptId: 'attempt-claude-2', claimKey: nextClaimKey,
    });
    expect(nextClaim).toEqual([
      { messageId: 'm2', text: 'Second question' },
      { messageId: 'm3', text: 'Third question' },
    ]);

    // Retrying handoffWorkerInboxToAttempt with the already-active attempt must be idempotent
    // and MUST NOT wipe newAttemptId's own claimKey batch.
    expect(dispatch.handoffWorkerInboxToAttempt({
      runId,
      newAttemptId: 'attempt-claude-2',
      newRunner: 'acp:claude',
    })).toEqual({
      previousAttemptId: 'attempt-claude-2',
      resetMessageIds: [],
      pendingMessageIds: [],
    });
    expect(dispatch.readWorkerMessages({
      runId, attemptId: 'attempt-claude-2', claimKey: nextClaimKey,
    })).toEqual(nextClaim);

    dispatch.replyWorkerMessage({ runId, attemptId: 'attempt-claude-2', messageId: 'm2', reply: 'Answer 2 from ACP' });

    // Receipts remain readable under (runId, deviceId, messageId) across the Harness switch.
    expect(dispatch.readWorkerMessageReceipt({ runId, messageId: 'm1', active: true }))
      .toEqual({ status: 'replied', reply: 'Answer 1' });
    expect(dispatch.readWorkerMessageReceipt({ runId, messageId: 'm2', active: true }))
      .toEqual({ status: 'replied', reply: 'Answer 2 from ACP' });
    expect(dispatch.readWorkerMessageReceipt({ runId, messageId: 'm3', active: true }))
      .toEqual({ status: 'received' });
    // Once the Run settles (active: false), an unanswered received message closes cleanly.
    expect(dispatch.readWorkerMessageReceipt({ runId, messageId: 'm3', active: false }))
      .toEqual({ status: 'closed' });
  } finally {
    db.close();
    await rm(storageDir, { recursive: true, force: true });
  }
});
