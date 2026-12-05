import { describe, expect, it, vi } from 'vitest';
import { InMemoryStore, type StoreContext } from '../../src/api/chatkit/store';
import { DEFAULT_TASK_AGENT } from '../../src/api/tasks/TaskAgentBinding';
import { TaskService } from '../../src/api/tasks/TaskService';
import type { TaskAuthBindingSnapshot } from '../../src/api/tasks/TaskAuthBinding';
import { TASK_EXECUTION_DEVICE_METADATA, type AttachTaskExecutionBindingInput, type TaskRecordData } from '../../src/api/tasks/store';

const webId = 'https://pod.example/profile/card#me';
const context: StoreContext = { userId: webId, auth: { type: 'solid', webId } };
const oldGrant: TaskAuthBindingSnapshot = {
  kind: 'solid-client-credentials', id: 'old-grant', clientId: 'old-client',
  webId, status: 'active', createdAt: 100,
};
const deviceGrant: TaskAuthBindingSnapshot = { ...oldGrant, id: 'new-grant', clientId: 'new-client', createdAt: 200 };
const task: TaskRecordData = {
  id: 'index.ttl#task_legacy', prompt: 'original task', thread: '', workspace: 'file:///workspace',
  runner: DEFAULT_TASK_AGENT.runner, status: 'active', triggerKind: 'interval',
  nextRunAt: 400, intervalSeconds: 60, createdAt: 200, updatedAt: 300, authBinding: oldGrant,
};

async function harness(failFirstRegistration = false) {
  let registrations = 0;
  const calls: string[] = [];
  const memory = new InMemoryStore<StoreContext>();
  await memory.saveTask(structuredClone(task), context);
  const attach = vi.fn(async (request: AttachTaskExecutionBindingInput & { replacementAuthBinding?: TaskAuthBindingSnapshot }) => {
    calls.push('pod');
    const current = await memory.loadTask(task.id, context);
    const grant = request.replacementAuthBinding!;
    await memory.saveTask({
      ...current, authBinding: grant, updatedAt: 301,
      metadata: { ...current.metadata, [TASK_EXECUTION_DEVICE_METADATA]: request.deviceId },
    }, context);
    return {
      outcome: 'certified' as const,
      certificate: {
        taskId: task.id, iri: 'https://pod.example/.data/task/index.ttl#task_legacy',
        deviceId: request.deviceId, authBinding: grant, workspace: task.workspace, runner: task.runner,
        triggerKind: task.triggerKind, status: task.status, createdAt: task.createdAt, updatedAt: 301,
        changed: true, superseded: false,
      },
    };
  });
  const service = new TaskService({
    store: Object.assign(memory, {
      loadCommittedTask: memory.loadTask.bind(memory), attachTaskExecutionBinding: attach,
    }),
    verifyTaskExecutionBinding: async () => { calls.push('verify'); return true; },
    bindExecutionDevice: async () => { calls.push('device'); registrations++; return !failFirstRegistration || registrations > 1; },
  });
  return { calls, attach, service };
}

const request = { taskId: task.id, deviceId: 'mini', expectedUpdatedAt: task.updatedAt, authBinding: deviceGrant };

describe('adopting an existing recurring Task', () => {
  it('verifies before Pod adoption and registers only the committed device grant', async () => {
    const { calls, attach, service } = await harness();
    const accepted = await service.attachRecurringTaskExecution(request, context);
    expect(calls).toEqual(['verify', 'pod', 'device']);
    expect(attach).toHaveBeenCalledWith(expect.objectContaining({
      expectedAuthBinding: oldGrant, replacementAuthBinding: deviceGrant,
      expectedUpdatedAt: task.updatedAt, taskId: task.id,
    }), context);
    expect(accepted).toMatchObject({ id: task.id, nextRunAt: task.nextRunAt, authBinding: deviceGrant });
    await service.attachRecurringTaskExecution({ ...request, authBinding: { ...deviceGrant, createdAt: 250 } }, context);
    expect(attach.mock.calls[1][0]).toMatchObject({ expectedAuthBinding: deviceGrant, replacementAuthBinding: deviceGrant });
  });

  it('repairs a failed device registration using the same committed grant', async () => {
    const { calls, attach, service } = await harness(true);
    await expect(service.attachRecurringTaskExecution(request, context)).rejects.toThrow('binding committed; retry');
    const repaired = await service.attachRecurringTaskExecution(request, context);
    expect(calls).toEqual(['verify', 'pod', 'device', 'verify', 'pod', 'device']);
    expect(attach.mock.calls[1][0]).toMatchObject({ expectedAuthBinding: deviceGrant, replacementAuthBinding: deviceGrant });
    expect(repaired).toMatchObject({ id: task.id, authBinding: deviceGrant, nextRunAt: task.nextRunAt });
  });

  it('refuses a stale revision or a grant for another owner before touching Pod or device', async () => {
    const { calls, service } = await harness();
    await expect(service.attachRecurringTaskExecution({ ...request, expectedUpdatedAt: 299 }, context)).rejects.toThrow('revision changed');
    await expect(service.attachRecurringTaskExecution({
      ...request, authBinding: { ...deviceGrant, webId: 'https://other.example/#me' },
    }, context)).rejects.toThrow('cannot be adopted');
    expect(calls).toEqual([]);
  });
});
