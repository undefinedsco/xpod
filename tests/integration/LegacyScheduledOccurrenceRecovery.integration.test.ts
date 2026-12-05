import { expect, it } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import { TaskMaterializer } from '../../src/api/tasks/TaskMaterializer';
import { PodChatKitStore } from '../../src/api/chatkit/pod-store';
import { DEFAULT_TASK_AGENT } from '../../src/api/tasks/TaskAgentBinding';
import { XpodTestStack } from '../helpers/XpodTestStack';
import { loginWithClientCredentials, setupAccount } from './helpers/solidAccount';

import { resolveNativeQleverRuntimeBinding } from '../helpers/qleverRuntime';

const test = process.env.XPOD_RUN_INTEGRATION_TESTS === 'true' ? it : it.skip;
test.each(['before Run creation', 'after queued preparation'] as const)(
  'recovers an interrupted legacy scheduled occurrence %s once',
  async interruption => {
    const profile = await mkdtemp(path.resolve('.test-data/legacy-occurrence-recovery-'));
    const stack = new XpodTestStack();
    try {
      await stack.start('local', { transport: 'port', apiOpen: false, runtimeRoot: profile, logLevel: 'warn',
        env: { XPOD_QLEVER_LOCAL_RUNTIME_COMMAND: resolveNativeQleverRuntimeBinding().command, XPOD_INNGEST_ENABLED: 'false' } });
      const account = await setupAccount(stack.baseUrl, 'occurrence-race');
      expect(account).toBeTruthy();
      const session = await loginWithClientCredentials(account!);
      const oldStore = new PodChatKitStore({});
      const modernStore = new PodChatKitStore({});
      const createContext = (store: PodChatKitStore) => store.createTrustedContext({
        webId: account!.webId, podUrl: account!.podUrl, fetch: session.fetch,
      });
      const [oldContext, modernContext] = await Promise.all([createContext(oldStore), createContext(modernStore)]);
      const scheduledFor = Math.floor(Date.now() / 1000) - 10;
      const taskId = 'index.ttl#legacy_occurrence_race';
      const thread = 'task/legacy_occurrence_race/index.ttl#thread_occurrence_race';
      const grant = {
        id: 'fixture-task-grant', webId: account!.webId, kind: 'solid-client-credentials' as const,
        clientId: 'fixture-task-client', status: 'active' as const, createdAt: scheduledFor - 100,
      };
      await oldStore.saveThread({
        id: thread, parent: 'task/index.ttl#legacy_occurrence_race', status: { type: 'active' },
        workspace: account!.podUrl, created_at: scheduledFor, updated_at: scheduledFor,
      }, oldContext);
      await oldStore.saveTask({
        id: taskId, prompt: 'local diagnostic', thread, workspace: account!.podUrl,
        runner: DEFAULT_TASK_AGENT.runner, status: 'active', triggerKind: 'interval',
        intervalSeconds: 60, nextRunAt: scheduledFor, authBinding: grant,
        createdAt: scheduledFor - 50, updatedAt: scheduledFor - 50,
      }, oldContext);
      const before = await oldStore.loadCommittedTask(taskId, oldContext);
      expect(before.nextRunAt).toBe(scheduledFor);

      const occurrence = { taskId, schedule: 'interval' as const, scheduledFor };
      const owner = { kind: 'legacy' as const };
      const claimed = await oldStore.claimScheduledTaskOccurrence({ ...occurrence, owner }, oldContext);
      expect(claimed.status).toBe('claimed');
      const deviceId = 'fixture-mini';
      const replacementAuthBinding = { ...grant, id: 'fixture-mini-grant', clientId: 'fixture-mini-client' };
      const adoption = {
        taskId, deviceId, runner: before.runner, workspace: before.workspace,
        expectedAuthBinding: grant, replacementAuthBinding,
      };
      await expect(modernStore.attachTaskExecutionBinding({
        ...adoption, expectedUpdatedAt: before.updatedAt,
      }, modernContext)).resolves.toMatchObject({ outcome: 'refused', reason: 'occurrence-in-progress' });
      const held = await modernStore.loadCommittedTask(taskId, modernContext);
      expect(held.metadata?.xpodExecutionDevice).toBeUndefined();
      expect(held.authBinding).toEqual(grant);
      let starts = 0;
      const restarted = new TaskMaterializer({
        store: modernStore,
        executionBackend: { async *start() {
          starts++;
          yield { type: 'text', text: 'controlled recovery' };
        } },
      });
      let userId: unknown;
      if (interruption === 'after queued preparation') {
        const originalClaim = oldStore.claimRun.bind(oldStore);
        oldStore.claimRun = (lease, context) => originalClaim({ ...lease, leaseExpiresAt: lease.now + 1 }, context);
        const startRun = oldStore.startClaimedRun.bind(oldStore);
        oldStore.startClaimedRun = async () => { throw new Error('Injected stop before RUNNING'); };
        try {
          await expect(new TaskMaterializer({ store: oldStore }).materializeScheduled({
            ...occurrence, task: before, context: oldContext,
          })).rejects.toThrow('Injected stop before RUNNING');
        } finally {
          // Only the interrupted attempt uses the short lease. Either recovery
          // contender must have its normal lease while preparing the user item.
          oldStore.claimRun = originalClaim;
          oldStore.startClaimedRun = startRun;
        }
        if (!('runId' in claimed)) throw new Error('Claim missing identity');
        const prepared = await modernStore.loadCommittedRun(claimed.runId, modernContext);
        expect(prepared.status).toBe('queued');
        userId = prepared.metadata?.userMessageId;
        expect(typeof userId).toBe('string');
        expect((await modernStore.loadCommittedTask(taskId, modernContext)).nextRunAt).toBe(scheduledFor);
        await new Promise(resolve => setTimeout(resolve, 1100));
      }
      const outcomes = await Promise.all([
        restarted.materializeScheduled({ ...occurrence, task: before, context: modernContext }),
        new TaskMaterializer({
          store: oldStore,
          executionBackend: { async *start() {
            starts++;
            yield { type: 'text', text: 'controlled recovery competitor' };
          } },
        }).materializeScheduled({ ...occurrence, task: before, context: oldContext }),
      ]);
      if (!('runId' in claimed)) throw new Error('Claim missing identity');
      expect(outcomes.map(outcome => outcome.run.id)).toEqual([claimed.runId, claimed.runId]);
      expect(starts).toBe(1);
      const runs = await modernStore.listRuns({ task: taskId }, modernContext);
      expect(runs.map(run => run.id)).toEqual([claimed.runId]);
      expect(runs[0].status).toBe('completed');
      if (userId !== undefined) expect(runs[0].metadata?.userMessageId).toBe(userId);
      const messages = await modernStore.loadThreadItems({ thread_id: thread }, undefined, 20, 'asc', modernContext);
      expect(messages.data.filter(item => item.type === 'user_message').map(item => item.id))
        .toEqual([runs[0].metadata?.userMessageId]);
      const advanced = await modernStore.loadCommittedTask(taskId, modernContext);
      expect(advanced.nextRunAt).toBe(scheduledFor + 60);
      await expect(modernStore.attachTaskExecutionBinding({
        ...adoption, expectedUpdatedAt: advanced.updatedAt,
      }, modernContext)).resolves.toMatchObject({ outcome: 'certified' });
      const attached = await modernStore.loadCommittedTask(taskId, modernContext);
      expect(attached.metadata?.xpodExecutionDevice).toBe(deviceId);
      expect(attached.authBinding).toEqual(replacementAuthBinding);
      expect(attached.nextRunAt).toBe(scheduledFor + 60);
      expect((await modernStore.listRuns({ task: taskId }, modernContext)).map(run => run.id)).toEqual([claimed.runId]);
    } finally {
      try { await stack.stop(); } finally { await rm(profile, { recursive: true, force: true }); }
    }
  }, 90_000,
);
