import { afterAll, describe, expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import { LocalRunDispatchStore } from '../../../src/api/runs/LocalRunDispatchStore';
import { getSqliteRuntime } from '../../../src/storage/SqliteRuntime';
import { buildWorkerHandoffPrompt, switchWorkerHarnessInPlace } from '../../../src/api/runs/WorkerHarnessHandoff';

const ROOT = '.test-data/worker-harness-handoff';
const SCOPE = {
  webId: 'https://id.example/owner#me',
  podIri: 'https://pod.example/owner/',
  deviceId: 'dev_1',
};

function makeProjection(taskId: string) {
  return {
    thread: 'https://pod.example/owner/chat/t1/index.ttl#this',
    workspace: 'https://pod.example/owner/workspaces/w1#this',
    runner: 'pi:pi',
    task: taskId,
    createdAt: Math.floor(Date.now() / 1000),
  };
}

afterAll(async () => {
  await rm(ROOT, { recursive: true, force: true });
});

describe('WorkerHarnessHandoff', () => {
  it('switches pi:pi -> acp:claude in place and resets only unanswered inbox messages', async () => {
    await mkdir(ROOT, { recursive: true });
    const dir = await mkdtemp(path.join(ROOT, 'switch-'));
    const db = getSqliteRuntime().openDatabase(path.join(dir, 'device.sqlite'));
    try {
      const store = new LocalRunDispatchStore(db, SCOPE);
      const runId = 'task/worker/2026/12/06/runs.ttl#run_1';
      const receipt = store.accept(
        {
          requestId: 'req_1',
          runId,
          targetDeviceId: SCOPE.deviceId,
          body: JSON.stringify({ prompt: 'Ship the handoff' }),
          projection: makeProjection('https://pod.example/owner/tasks/task1#this'),
        },
        { webId: SCOPE.webId, podIri: SCOPE.podIri },
      );

      store.acceptWorkerMessage({ runId, messageId: 'msg_answered', text: 'first', active: true });
      store.readWorkerMessages({ runId, attemptId: receipt.attemptId, claimKey: 'claim_answered' });
      store.replyWorkerMessage({ runId, attemptId: receipt.attemptId, messageId: 'msg_answered', reply: 'ok' });

      store.acceptWorkerMessage({ runId, messageId: 'msg_pending', text: 'second', active: true });
      store.readWorkerMessages({ runId, attemptId: receipt.attemptId, claimKey: 'claim_pending' });

      // Never claimed by attempt 1; must still be preserved in packet.pendingMessageIds.
      store.acceptWorkerMessage({ runId, messageId: 'msg_queued', text: 'third', active: true });

      const order: string[] = [];
      const realHandoff = store.handoffWorkerInboxToAttempt.bind(store);
      const spy = vi.spyOn(store, 'handoffWorkerInboxToAttempt').mockImplementation((input) => {
        order.push('handoff');
        return realHandoff(input);
      });

      const result = await switchWorkerHarnessInPlace({
        dispatch: store,
        scope: SCOPE,
        runId,
        toHarness: 'acp:claude',
        toAttemptId: 'attempt_2',
        workspacePath: '/workspace/project',
        summary: 'Half way there',
        completedSteps: ['wrote module'],
        expectedFromAttemptId: receipt.attemptId,
        stopPreviousHarness: () => { order.push('stop'); },
        startNextHarness: () => { order.push('start'); },
        now: () => 1_700_000_000_000,
      });

      expect(order).toEqual(['stop', 'handoff', 'start']);
      expect(spy).toHaveBeenCalledTimes(1);
      expect(result.resetMessageIds).toEqual(['msg_pending']);
      expect(result.packet.pendingMessageIds).toEqual(['msg_pending', 'msg_queued']);
      expect(result.packet.fromAttemptId).toBe(receipt.attemptId);
      expect(result.packet.toAttemptId).toBe('attempt_2');
      expect(result.packet.createdAt).toBe(1_700_000_000_000);

      const prompt = buildWorkerHandoffPrompt(result.packet);
      expect(prompt).toBe(result.continuationPrompt);
      expect(prompt).toContain('pi:pi -> acp:claude');
      expect(prompt).toContain('msg_pending');
      expect(prompt).toContain('msg_queued');
      expect(prompt).not.toContain('msg_answered');

      const reset = store.readWorkerMessageReceipt({ runId, messageId: 'msg_pending', active: true });
      expect(reset.status).toBe('queued');
      const queued = store.readWorkerMessageReceipt({ runId, messageId: 'msg_queued', active: true });
      expect(queued.status).toBe('queued');
      const answered = store.readWorkerMessageReceipt({ runId, messageId: 'msg_answered', active: true });
      expect(answered.status).toBe('replied');

      expect(() =>
        store.replyWorkerMessage({ runId, attemptId: receipt.attemptId, messageId: 'msg_pending', reply: 'stale' }),
      ).toThrow();
      const inbox = store.readWorkerMessages({ runId, attemptId: 'attempt_2', claimKey: 'claim_1' });
      expect(inbox.map((message) => message.messageId)).toEqual(['msg_pending', 'msg_queued']);
      store.replyWorkerMessage({ runId, attemptId: 'attempt_2', messageId: 'msg_pending', reply: 'done' });
      store.replyWorkerMessage({ runId, attemptId: 'attempt_2', messageId: 'msg_queued', reply: 'done_2' });
      expect(store.readWorkerMessageReceipt({ runId, messageId: 'msg_pending', active: true })).toEqual({
        status: 'replied',
        reply: 'done',
      });
      expect(store.readWorkerMessageReceipt({ runId, messageId: 'msg_queued', active: true })).toEqual({
        status: 'replied',
        reply: 'done_2',
      });
    } finally {
      db.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('includes already-queued messages in pendingMessageIds even when resetMessageIds is empty', async () => {
    await mkdir(ROOT, { recursive: true });
    const dir = await mkdtemp(path.join(ROOT, 'queued-only-'));
    const db = getSqliteRuntime().openDatabase(path.join(dir, 'device.sqlite'));
    try {
      const store = new LocalRunDispatchStore(db, SCOPE);
      const runId = 'task/worker/2026/12/06/runs.ttl#run_queued_only';
      const receipt = store.accept(
        {
          requestId: 'req_queued_only',
          runId,
          targetDeviceId: SCOPE.deviceId,
          body: JSON.stringify({ prompt: 'Queued only' }),
          projection: makeProjection('https://pod.example/owner/tasks/task_q#this'),
        },
        { webId: SCOPE.webId, podIri: SCOPE.podIri },
      );

      store.acceptWorkerMessage({ runId, messageId: 'msg_only_queued', text: 'unread yet', active: true });

      const result = await switchWorkerHarnessInPlace({
        dispatch: store,
        scope: SCOPE,
        runId,
        toHarness: 'acp:codex',
        toAttemptId: 'attempt_q2',
        workspacePath: '/workspace/project',
        summary: 'Switching before inbox drain',
        expectedFromAttemptId: receipt.attemptId,
      });

      expect(result.resetMessageIds).toEqual([]);
      expect(result.packet.pendingMessageIds).toEqual(['msg_only_queued']);
      expect(result.continuationPrompt).toContain('- msg_only_queued');
      expect(result.continuationPrompt).toContain('Read these pending messages from the neutral device inbox');
      expect(result.continuationPrompt).not.toContain('(none pending)');
    } finally {
      db.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('rejects invalid toAttemptId, stale attempts, same-Harness switches and unknown Runs without stopping previous Harness', async () => {
    await mkdir(ROOT, { recursive: true });
    const dir = await mkdtemp(path.join(ROOT, 'reject-'));
    const db = getSqliteRuntime().openDatabase(path.join(dir, 'device.sqlite'));
    try {
      const store = new LocalRunDispatchStore(db, SCOPE);
      const runId = 'task/worker/2026/12/06/runs.ttl#run_2';
      const receipt = store.accept(
        {
          requestId: 'req_2',
          runId,
          targetDeviceId: SCOPE.deviceId,
          body: JSON.stringify({ prompt: 'Keep it stable' }),
          projection: makeProjection('https://pod.example/owner/tasks/task2#this'),
        },
        { webId: SCOPE.webId, podIri: SCOPE.podIri },
      );
      const stopPreviousHarness = vi.fn();
      const base = {
        dispatch: store,
        scope: SCOPE,
        workspacePath: '/workspace/project',
        summary: 'continue',
        stopPreviousHarness,
      };

      for (const badAttemptId of ['', '   ', ' attempt_2 ', 'a'.repeat(257), ` ${receipt.attemptId}`]) {
        await expect(
          switchWorkerHarnessInPlace({
            ...base,
            runId,
            toHarness: 'acp:claude',
            toAttemptId: badAttemptId,
            expectedFromAttemptId: receipt.attemptId,
          }),
        ).rejects.toThrow('Invalid replacement execution attempt');
      }
      await expect(
        switchWorkerHarnessInPlace({ ...base, runId, toHarness: 'acp:claude', expectedFromAttemptId: 'attempt_stale' }),
      ).rejects.toThrow('Stale Worker execution attempt cannot be switched');
      await expect(
        switchWorkerHarnessInPlace({ ...base, runId, toHarness: 'pi:pi', expectedFromAttemptId: receipt.attemptId }),
      ).rejects.toThrow('Target Harness must differ from current Harness');
      await expect(
        switchWorkerHarnessInPlace({ ...base, runId: 'task/worker/2026/12/06/runs.ttl#run_missing', toHarness: 'acp:claude' }),
      ).rejects.toThrow('Unknown Run cannot be switched');
      expect(stopPreviousHarness).not.toHaveBeenCalled();
    } finally {
      db.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('bounds prompt fields and omits whitespace-only optional sections', () => {
    const prompt = buildWorkerHandoffPrompt({
      version: 1,
      taskId: 'https://pod.example/owner/tasks/task3#this',
      runId: 'task/worker/2026/12/06/runs.ttl#run_3',
      deviceId: 'dev_1',
      workspacePath: '/workspace/project',
      fromHarness: 'pi:pi',
      toHarness: 'acp:claude',
      fromAttemptId: 'attempt_1',
      toAttemptId: 'attempt_2',
      specRef: '   ',
      summary: 's'.repeat(4500),
      completedSteps: ['  ', ...Array.from({ length: 45 }, (_, idx) => `${idx}_${'x'.repeat(600)}`)],
      gitStatusSummary: '  \n\t ',
      pendingMessageIds: Array.from({ length: 55 }, (_, idx) => `msg_${idx}`),
      createdAt: 1_700_000_000_000,
    });

    expect(prompt).not.toContain('\nSpec:');
    expect(prompt).not.toContain('## Git status');
    const summaryLine = prompt.split('## Summary\n')[1].split('\n\n## Completed steps')[0];
    expect(summaryLine.length).toBe(4000);
    expect(summaryLine.endsWith('…')).toBe(true);
    const stepLines = prompt.split('## Completed steps\n')[1].split('\n\n## Pending inbox messages')[0].split('\n');
    expect(stepLines).toHaveLength(40);
    expect(stepLines[0].slice(2).length).toBe(500);
    expect(prompt).toContain('(+5 more pending messages in device inbox)');

    const withOptional = buildWorkerHandoffPrompt({
      version: 1,
      taskId: 'https://pod.example/owner/tasks/task4#this',
      runId: 'task/worker/2026/12/06/runs.ttl#run_4',
      deviceId: 'dev_1',
      workspacePath: '/workspace/project',
      fromHarness: 'pi:pi',
      toHarness: 'acp:claude',
      fromAttemptId: 'attempt_1',
      toAttemptId: 'attempt_2',
      specRef: '  docs/spec.md  ',
      summary: 'ok',
      completedSteps: [],
      gitStatusSummary: '  M src/index.ts  ',
      pendingMessageIds: [],
      createdAt: 1_700_000_000_000,
    });
    expect(withOptional).toContain('Spec: docs/spec.md');
    expect(withOptional).toContain('## Git status\nM src/index.ts');
  });
});
