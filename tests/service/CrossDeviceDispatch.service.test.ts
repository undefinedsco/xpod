import { describe, expect, it, vi } from 'vitest';
import { InMemoryStore, type StoreContext } from '../../src/api/chatkit/store';
import { canDeviceExecuteAgentRole, normalizeDeviceRole, type DeviceRole } from '../../src/api/runs/DeviceRolePolicy';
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

function createHarness(deviceRoles: Record<string, DeviceRole> = {}) {
  const store = new InMemoryStore<StoreContext>();
  const deliver = vi.fn(async (reference: Readonly<ScheduledLocalRunReference>) => {
    const identity = scheduledLocalRunIdentity(reference);
    return {
      ...identity,
      targetDeviceId: reference.targetDeviceId,
      attemptId: 'attempt-1',
      projection: {
        thread: `task/${reference.taskId}`, workspace, runner: 'acp:agy', createdAt: reference.scheduledFor,
      },
    };
  });
  const resolveScheduledDevice = vi.fn(async (task: TaskRecordData) => {
    const target = task.metadata?.[TASK_EXECUTION_DEVICE_METADATA];
    return typeof target === 'string' ? { deviceId: target, deliver } : undefined;
  });
  const bindExecutionDevice = vi.fn(async () => true);
  const service = new TaskService<StoreContext>({
    store,
    bindExecutionDevice,
    resolveScheduledDevice,
    resolveDeviceRole: async (deviceId) => deviceRoles[deviceId],
    executeRuns: true,
  });
  return { store, service, deliver, bindExecutionDevice };
}

describe('Cross-device SuperAgent & multi-harness Worker dispatch', () => {
  it('enforces device role policy (observer devices cannot execute tasks)', () => {
    expect(normalizeDeviceRole('controller')).toBe('controller');
    expect(normalizeDeviceRole('observer')).toBe('observer');
    expect(normalizeDeviceRole('unknown')).toBe('workstation');
    expect(canDeviceExecuteAgentRole('workstation', 'superagent')).toBe(true);
    expect(canDeviceExecuteAgentRole('controller', 'worker')).toBe(true);
    expect(canDeviceExecuteAgentRole('observer', 'superagent')).toBe(false);
    expect(canDeviceExecuteAgentRole('observer', 'worker')).toBe(false);
  });

  it('allows targeted ONCE SuperAgent dispatch with acp:agy on an authorized workstation', async () => {
    const { store, service, deliver, bindExecutionDevice } = createHarness({ 'mac-mini': 'workstation' });
    const { task, run } = await service.createTask({
      title: 'SuperAgent on Mac mini',
      prompt: 'Read blueprint and coordinate workers',
      workspace,
      runner: 'acp:agy',
      executionDeviceId: 'mac-mini',
      triggerKind: 'once',
      agentRole: 'superagent',
      authBinding,
    }, context);

    expect(bindExecutionDevice).toHaveBeenCalledWith(expect.objectContaining({
      id: task.id, deviceId: 'mac-mini', runner: 'acp:agy', workspace,
    }), context);
    expect(deliver).toHaveBeenCalledTimes(1);
    const ref = deliver.mock.calls[0][0];
    expect(ref).toMatchObject({
      kind: 'scheduled-task',
      schedule: 'manual',
      taskId: task.id,
      targetDeviceId: 'mac-mini',
      invocationId: 'xpod-once-superagent',
      scheduledFor: task.createdAt,
    });
    expect(run?.id).toBe(scheduledLocalRunIdentity(ref).runId);

    // Device boundary accepts the exact xpod-once-superagent invocation.
    const scope = { webId, podIri: 'https://pod.example/', deviceId: 'mac-mini' };
    const accepted = await acceptScheduledLocalRun({
      reference: ref,
      scope,
      receipt: async () => undefined,
      loadTask: () => store.loadTask(task.id, context),
      accept: async (req) => ({ requestId: req.requestId, runId: req.runId, targetDeviceId: 'mac-mini', attemptId: 'att-1' }),
    });
    expect(accepted.runId).toBe(run?.id);
  });

  it('allows multi-harness placed child Worker dispatch (acp:claude / acp:codex / acp:agy / pi:pi)', async () => {
    const { service, deliver } = createHarness({ 'mac-mini': 'workstation' });
    for (const runner of ['acp:claude', 'acp:codex', 'acp:agy', 'pi:pi']) {
      const { task } = await service.createTask({
        title: `Worker ${runner}`,
        prompt: 'Implement scoped module',
        workspace,
        runner,
        executionDeviceId: 'mac-mini',
        triggerKind: 'once',
        agentRole: 'worker',
        parentTaskId: 'index.ttl#parent',
        authBinding,
      }, context);
      expect(task.runner).toBe(runner);
    }
    expect(deliver).toHaveBeenCalledTimes(4);
  });

  it('rejects observer devices and unclassified ONCE tasks targeting a device', async () => {
    const { service, bindExecutionDevice } = createHarness({ 'iphone-pwa': 'observer', 'mac-mini': 'workstation' });

    await expect(service.createTask({
      title: 'Invalid observer target',
      prompt: 'Do work on phone',
      workspace,
      runner: 'pi:pi',
      executionDeviceId: 'iphone-pwa',
      triggerKind: 'once',
      agentRole: 'superagent',
      authBinding,
    }, context)).rejects.toThrow('所选设备未授权执行此任务或访问此工作区');
    expect(bindExecutionDevice).not.toHaveBeenCalled();

    // Unclassified ONCE task (no agentRole) is still rejected.
    await expect(service.createTask({
      title: 'Unclassified once',
      prompt: 'No role specified',
      workspace,
      runner: 'pi:pi',
      executionDeviceId: 'mac-mini',
      triggerKind: 'once',
      authBinding,
    }, context)).rejects.toThrow('所选设备未授权执行此任务或访问此工作区');
  });
});
