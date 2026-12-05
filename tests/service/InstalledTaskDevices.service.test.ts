import { describe, expect, it, vi } from 'vitest';
import type { StoreContext } from '../../src/api/chatkit/store';
import type { TaskRecordData } from '../../src/api/tasks/store';
import type { ScheduledLocalRunReceipt } from '../../src/api/runs/ScheduledLocalRun';
import type { InstalledTaskScheduleProvider } from '../../src/api/runs/InstalledTaskDevices';
import { InstalledTaskDevices } from '../../src/api/runs/InstalledTaskDevices';

const owner = 'https://pod.test/alice/profile/card#me';
const pod = 'https://storage.test/alice/';
const deviceId = 'installed-task-device';
const scope = { webId: owner, podIri: pod, deviceId };
const context: StoreContext = { userId: owner, auth: { type: 'solid', webId: owner, authorizedPodUrl: pod } };

function task(runner: string, id = 'index.ttl#task_a'): TaskRecordData & { deviceId: string } {
  return {
    id, title: 'Fixture', assignedTo: 'urn:xpod:agent:pi', prompt: 'private instruction',
    thread: 'task/a/index.ttl#thread_a', workspace: pod, runner, status: 'active', triggerKind: 'interval',
    intervalSeconds: 60, nextRunAt: 100, createdAt: 10, updatedAt: 10,
    authBinding: {
      id: 'taskcred_a', kind: 'solid-client-credentials', webId: owner,
      clientId: 'agent-key', status: 'active', createdAt: 10,
    },
    metadata: { xpodExecutionDevice: deviceId },
    deviceId,
  } as TaskRecordData & { deviceId: string };
}

function provider(overrides: Partial<InstalledTaskScheduleProvider> = {}): InstalledTaskScheduleProvider {
  return {
    bindTaskExecution: vi.fn(async () => true),
    ...overrides,
  };
}

describe('installed Task scheduling selection', () => {
  it('selects exactly one provider by the persisted runner reference', async () => {
    const piBind = vi.fn(async () => true);
    const acpBind = vi.fn(async () => true);
    const devices = new InstalledTaskDevices({
      deviceId,
      pi: provider({ bindTaskExecution: piBind }),
      acp: provider({ bindTaskExecution: acpBind }),
    });
    expect(await devices.bindTaskExecution(task('pi:pi'), context)).toBe(true);
    expect(piBind).toHaveBeenCalledTimes(1);
    expect(acpBind).not.toHaveBeenCalled();
    expect(await devices.bindTaskExecution(task('acp:claude'), context)).toBe(true);
    expect(acpBind).toHaveBeenCalledTimes(1);
    expect(await devices.bindTaskExecution(task('unknown:runner'), context)).toBe(false);
  });

  it('merges the Pi workspace into the ACP catalogue instead of replacing it', async () => {
    const devices = new InstalledTaskDevices({
      deviceId,
      pi: provider({ taskExecutors: async () => ({
        deviceId, piWorkspace: pod, continuesPi: true as const, acceptsManagedSchedules: true as const, executors: [],
      }) }),
      acp: provider({ taskExecutors: async () => ({
        deviceId, executors: [{ runner: 'acp:claude', label: 'Claude Code' } as never],
        workspaces: [{ runner: 'acp:claude', workspace: `${pod}work/` }],
        acceptsTaskAssignments: true as const,
      }) }),
    });
    expect(await devices.taskExecutors(context)).toEqual({
      deviceId, executors: [{ runner: 'acp:claude', label: 'Claude Code' }],
      workspaces: [{ runner: 'acp:claude', workspace: `${pod}work/` }],
      acceptsTaskAssignments: true, piWorkspace: pod, continuesPi: true, acceptsManagedSchedules: true,
    });
  });

  it('refuses to merge catalogues that resolved different devices', async () => {
    const devices = new InstalledTaskDevices({
      deviceId,
      pi: provider({ taskExecutors: async () => ({ deviceId, piWorkspace: pod, executors: [] }) }),
      acp: provider({ taskExecutors: async () => ({ deviceId: 'other', executors: [] }) }),
    });
    await expect(devices.taskExecutors(context)).rejects.toThrow('different devices');
  });

  it('reads only the union of both providers’ durable assignments', async () => {
    const reader = {
      listTasks: vi.fn(async (_options, _context, assigned?: readonly string[]) =>
        (assigned ?? []).map(id => task('pi:pi', id))),
    };
    const piTask = task('pi:pi', 'index.ttl#task_pi');
    const acpTask = task('acp:claude', 'index.ttl#task_acp');
    const devices = new InstalledTaskDevices({
      deviceId,
      pi: provider({
        managedTaskIds: () => ['index.ttl#task_pi'],
        acceptsManagedTask: item => item.id === 'index.ttl#task_pi',
      }),
      acp: provider({
        managedTaskIds: () => ['index.ttl#task_acp'],
        acceptsManagedTask: item => item.id === 'index.ttl#task_acp',
      }),
    });
    reader.listTasks.mockResolvedValueOnce([piTask, acpTask]);
    expect((await devices.managedTasks(reader, {}, context)).map(item => item.id))
      .toEqual(['index.ttl#task_pi', 'index.ttl#task_acp']);
    expect(reader.listTasks).toHaveBeenCalledWith({}, context, ['index.ttl#task_acp', 'index.ttl#task_pi']);
    // A Task no provider accepted is dropped even when the store returned it.
    reader.listTasks.mockResolvedValueOnce([task('pi:pi', 'index.ttl#task_legacy')]);
    expect(await devices.managedTasks(reader, {}, context)).toEqual([]);
  });

  it('does not schedule a legacy task without any assignment', async () => {
    const reader = { listTasks: vi.fn(async () => [task('pi:pi')]) };
    const devices = new InstalledTaskDevices({ deviceId, pi: provider() });
    expect(await devices.managedTasks(reader, {}, context)).toEqual([]);
    expect(reader.listTasks).not.toHaveBeenCalled();
  });

  it('reports conflicting receipts instead of returning either one', async () => {
    const receipt = (attemptId: string): ScheduledLocalRunReceipt => ({
      requestId: 'task-1', runId: 'task/a/2026/01/01/runs.ttl#run_a', targetDeviceId: deviceId, attemptId,
      projection: { thread: `${pod}thread`, workspace: pod, runner: 'pi:pi', createdAt: 100 },
    });
    const devices = new InstalledTaskDevices({
      deviceId,
      pi: provider({ findScheduledReceipt: async () => receipt('pi-attempt') }),
      acp: provider({ findScheduledReceipt: async () => receipt('acp-attempt') }),
    });
    await expect(devices.findScheduledReceipt('task-1', scope)).rejects.toThrow('conflicting device receipts');
    const agreeing = new InstalledTaskDevices({
      deviceId,
      pi: provider({ findScheduledReceipt: async () => receipt('same') }),
      acp: provider({ findScheduledReceipt: async () => receipt('same') }),
    });
    expect((await agreeing.findScheduledReceipt('task-1', scope))?.attemptId).toBe('same');
  });

  it('rejects a second event stage that disagrees with the first', async () => {
    const event = { id: 'event-1', at: 100, eventName: 'deployment.ready' };
    const reference = { id: 'event-1', at: 100, hasPayload: false, sourceDeviceId: deviceId };
    const devices = new InstalledTaskDevices({
      deviceId,
      pi: provider({ stageTaskEvent: async () => ({ reference, confirmed: false }) }),
      acp: provider({ stageTaskEvent: async () => ({ reference: { ...reference, at: 99 }, confirmed: false }) }),
    });
    await expect(devices.stageTaskEvent(event, context)).rejects.toThrow('different task events');
  });

  it('keeps one event stage when the other installation does not admit the scope', async () => {
    const reference = { id: 'event-1', at: 100, hasPayload: true, sourceDeviceId: deviceId };
    const devices = new InstalledTaskDevices({
      deviceId,
      pi: provider({ stageTaskEvent: async () => ({ reference, confirmed: true }) }),
      acp: provider({ stageTaskEvent: async () => { throw new Error('Device task event requires an approved execution scope'); } }),
    });
    expect(await devices.stageTaskEvent({ id: 'event-1', at: 100, eventName: 'deployment.ready', payload: {} }, context))
      .toEqual({ reference, confirmed: true });
  });

  it('yields one scheduling context when both installations share the same scope', async () => {
    async function* same() { yield context; }
    const devices = new InstalledTaskDevices({
      deviceId,
      pi: provider({ managedScheduleContexts: same }),
      acp: provider({ managedScheduleContexts: same }),
    });
    const contexts: StoreContext[] = [];
    for await (const item of devices.managedScheduleContexts()) contexts.push(item);
    expect(contexts).toEqual([context]);
  });
});
