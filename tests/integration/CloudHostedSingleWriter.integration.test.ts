import { expect, it } from 'vitest';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import { TaskMaterializer } from '../../src/api/tasks/TaskMaterializer';
import { PodChatKitStore } from '../../src/api/chatkit/pod-store';
import { DEFAULT_TASK_AGENT } from '../../src/api/tasks/TaskAgentBinding';
import { CLOUD_EXECUTION_DEVICE_ID } from '../../src/api/runs/CloudExecutionDevice';
import { TASK_EXECUTION_DEVICE_METADATA } from '../../src/api/tasks/store';
import { XpodTestStack } from '../helpers/XpodTestStack';
import { loginWithClientCredentials, setupAccount } from './helpers/solidAccount';

const test = process.env.XPOD_RUN_INTEGRATION_TESTS === 'true' ? it : it.skip;

/**
 * Two deployment instances schedule the same hosted-device occurrence against
 * one Pod. The Pod's conditional occurrence claim plus the queued-Run lease must
 * leave exactly one active Run for the Task's session.
 */
test('two instances start one hosted-device occurrence exactly once', async () => {
  await mkdir(path.resolve('.test-data'), { recursive: true });
  const profile = await mkdtemp(path.resolve('.test-data/cloud-hosted-single-writer-'));
  const stack = new XpodTestStack();
  try {
    await stack.start('local', { transport: 'port', apiOpen: false, runtimeRoot: profile, logLevel: 'warn',
      env: { XPOD_INNGEST_ENABLED: 'false' } });
    const account = await setupAccount(stack.baseUrl, 'hosted-race');
    expect(account).toBeTruthy();
    const session = await loginWithClientCredentials(account!);
    const first = new PodChatKitStore({});
    const second = new PodChatKitStore({});
    const contextFor = (store: PodChatKitStore) => store.createTrustedContext({
      webId: account!.webId, podUrl: account!.podUrl, fetch: session.fetch,
    });
    const [firstContext, secondContext] = await Promise.all([contextFor(first), contextFor(second)]);
    const scheduledFor = Math.floor(Date.now() / 1000) - 10;
    const taskId = 'index.ttl#hosted_occurrence_race';
    const thread = 'task/hosted_occurrence_race/index.ttl#thread_hosted_race';
    const grant = {
      id: 'fixture-task-grant', webId: account!.webId, kind: 'solid-client-credentials' as const,
      clientId: 'fixture-task-client', status: 'active' as const, createdAt: scheduledFor - 100,
    };
    await first.saveThread({
      id: thread, parent: 'task/index.ttl#hosted_occurrence_race', status: { type: 'active' },
      workspace: account!.podUrl, created_at: scheduledFor, updated_at: scheduledFor,
    }, firstContext);
    await first.saveTask({
      id: taskId, prompt: 'hosted diagnostic', thread, workspace: account!.podUrl,
      runner: DEFAULT_TASK_AGENT.runner, status: 'active', triggerKind: 'interval',
      intervalSeconds: 60, nextRunAt: scheduledFor, authBinding: grant,
      metadata: { [TASK_EXECUTION_DEVICE_METADATA]: CLOUD_EXECUTION_DEVICE_ID },
      createdAt: scheduledFor - 50, updatedAt: scheduledFor - 50,
    }, firstContext);
    const task = await first.loadCommittedTask(taskId, firstContext);
    expect(task.metadata?.[TASK_EXECUTION_DEVICE_METADATA]).toBe(CLOUD_EXECUTION_DEVICE_ID);

    let starts = 0;
    let active = 0;
    let maxActive = 0;
    const instance = (store: PodChatKitStore) => new TaskMaterializer({
      store,
      hostedExecution: { deviceId: CLOUD_EXECUTION_DEVICE_ID, admit: async () => true },
      executionBackend: { async *start() {
        starts++;
        active++;
        maxActive = Math.max(maxActive, active);
        await new Promise(resolve => setTimeout(resolve, 200));
        active--;
        yield { type: 'text', text: 'hosted run' };
      } },
    });
    const occurrence = { taskId, schedule: 'interval' as const, scheduledFor };
    const outcomes = await Promise.all([
      instance(first).materializeScheduled({ ...occurrence, task, context: firstContext }),
      instance(second).materializeScheduled({ ...occurrence, task, context: secondContext }),
    ]);
    expect(outcomes[0].run.id).toBe(outcomes[1].run.id);
    expect(starts).toBe(1);
    expect(maxActive).toBe(1);
    const runs = await first.listRuns({ task: taskId }, firstContext);
    expect(runs).toHaveLength(1);
    expect(runs[0].status).toBe('completed');
    const advanced = await second.loadCommittedTask(taskId, secondContext);
    expect(advanced.nextRunAt).toBe(scheduledFor + 60);
  } finally {
    try { await stack.stop(); } finally { await rm(profile, { recursive: true, force: true }); }
  }
}, 90_000);
