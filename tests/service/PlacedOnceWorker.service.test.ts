import { describe, expect, it, vi } from 'vitest';
import { InMemoryStore, type StoreContext } from '../../src/api/chatkit/store';
import { acceptScheduledLocalRun, scheduledLocalRunIdentity, type ScheduledLocalRunReference } from '../../src/api/runs/ScheduledLocalRun';
import type { TaskAuthBindingSnapshot } from '../../src/api/tasks/TaskAuthBinding';
import { TaskService } from '../../src/api/tasks/TaskService';
import { TASK_EXECUTION_DEVICE_METADATA, type TaskRecordData } from '../../src/api/tasks/store';

const webId = 'https://pod.example/profile/card#me';
const context: StoreContext = { userId: webId, auth: { type: 'solid', webId } };
const authBinding: TaskAuthBindingSnapshot = {
  kind: 'solid-client-credentials', id: 'grant', clientId: 'client',
  webId, status: 'active', createdAt: 100,
};
const workspace = 'file:///workspace';
const deviceId = 'mini';

function harness() {
  const store = new InMemoryStore<StoreContext>();
  const bound: string[] = [];
  const deliver = vi.fn(async (reference: Readonly<ScheduledLocalRunReference>) => {
    const identity = scheduledLocalRunIdentity(reference);
    return {
      ...identity,
      targetDeviceId: reference.targetDeviceId,
      attemptId: 'attempt-1',
      projection: {
        thread: `task/${reference.taskId}`, workspace, runner: 'pi:pi', createdAt: reference.scheduledFor,
      },
    };
  });
  const resolveScheduledDevice = vi.fn(async (task: TaskRecordData) => (
    task.metadata?.[TASK_EXECUTION_DEVICE_METADATA] === deviceId
      ? { deviceId, deliver }
      : undefined
  ));
  const bindExecutionDevice = vi.fn(async (input: { deviceId: string }) => {
    bound.push(input.deviceId);
    return true;
  });
  const service = new TaskService<StoreContext>({
    store, bindExecutionDevice, resolveScheduledDevice, executeRuns: true,
  });
  return { store, service, deliver, bindExecutionDevice, bound, resolveScheduledDevice };
}

async function createPlacedWorker(service: TaskService<StoreContext>) {
  return service.createTask({
    title: 'placed worker', prompt: 'do the work', workspace, runner: 'pi:pi',
    executionDeviceId: deviceId, triggerKind: 'once', agentRole: 'worker',
    parentTaskId: 'index.ttl#parent', authBinding,
  }, context);
}

describe('a placed one-shot child Worker', () => {
  it('binds the explicit device and delivers through resolveScheduledDevice instead of running inline', async () => {
    const { store, service, deliver, bindExecutionDevice, bound } = harness();
    const { task, run } = await createPlacedWorker(service);

    expect(bound).toEqual([deviceId]);
    expect(bindExecutionDevice).toHaveBeenCalledWith(expect.objectContaining({
      id: task.id, deviceId, runner: 'pi:pi', workspace,
    }), context);
    expect(task.metadata).toMatchObject({
      agentRole: 'worker', parentTaskId: 'index.ttl#parent', [TASK_EXECUTION_DEVICE_METADATA]: deviceId,
    });
    expect(deliver).toHaveBeenCalledTimes(1);
    const reference = deliver.mock.calls[0][0];
    expect(reference).toMatchObject({
      kind: 'scheduled-task', schedule: 'manual', taskId: task.id, targetDeviceId: deviceId,
      invocationId: 'xpod-once-worker', scheduledFor: task.createdAt,
    });
    expect(run?.id).toBe(scheduledLocalRunIdentity(reference).runId);
    await expect(store.listRuns({}, context)).resolves.toEqual([]);
    await expect(store.loadRun(run!.id, context)).rejects.toThrow('Run not found');
  });

  it('reuses the same invocation and Run identity on runNow, and rejects a changed explicit invocation', async () => {
    const { service, deliver } = harness();
    const { task, run } = await createPlacedWorker(service);
    const first = deliver.mock.calls[0][0];
    if (first.schedule !== 'manual') throw new Error('Expected one-shot Worker reference');

    const retried = await service.runNow(task.id, context);
    expect(deliver).toHaveBeenCalledTimes(2);
    const second = deliver.mock.calls[1][0];
    expect(second).toEqual(first);
    expect(scheduledLocalRunIdentity(second)).toEqual(scheduledLocalRunIdentity(first));
    expect(retried.run.id).toBe(run?.id);

    await expect(service.runNow(task.id, context, { id: 'other-invocation', at: first.scheduledFor }))
      .rejects.toThrow('fixed one-shot invocation');
    await expect(service.runNow(task.id, context, { id: first.invocationId, at: first.scheduledFor + 60 }))
      .rejects.toThrow('fixed one-shot invocation');
    expect(deliver).toHaveBeenCalledTimes(2);
  });

  it('accepts only the fixed invocation at the device boundary', async () => {
    const { service, store } = harness();
    const { task } = await createPlacedWorker(service);
    const scope = { webId, podIri: 'https://pod.example/', deviceId };
    const matching = {
      kind: 'scheduled-task', schedule: 'manual', taskId: task.id, targetDeviceId: deviceId,
      invocationId: 'xpod-once-worker', scheduledFor: task.createdAt,
    } as const;
    const accept = vi.fn(async (request: { requestId: string; runId: string }) => ({
      requestId: request.requestId, runId: request.runId, targetDeviceId: deviceId, attemptId: 'attempt',
    }));
    const loadTask = async () => store.loadTask(task.id, context);
    const admitted = await acceptScheduledLocalRun({
      reference: matching, scope, receipt: async () => undefined, loadTask, accept,
    });
    expect(admitted).toMatchObject(scheduledLocalRunIdentity(matching));

    for (const reference of [
      { ...matching, invocationId: 'other-invocation' },
      { ...matching, scheduledFor: matching.scheduledFor + 60 },
    ]) {
      await expect(acceptScheduledLocalRun({
        reference, scope, receipt: async () => undefined, loadTask, accept,
      })).rejects.toThrow('not the current due occurrence');
    }
    expect(accept).toHaveBeenCalledTimes(1);
  });
});
