import { describe, expect, it, vi } from 'vitest';
import { InMemoryStore, type StoreContext } from '../../src/api/chatkit/store';
import { TaskService } from '../../src/api/tasks/TaskService';
import { TaskMaterializer } from '../../src/api/tasks/TaskMaterializer';
import { type TaskRecordData, TASK_EXECUTION_DEVICE_METADATA } from '../../src/api/tasks/store';
import { TaskStatus, TaskTriggerKind } from '../../src/api/tasks/schema';
import { supervisorInstance } from '../../src/api/runs/SuperAgentControl';
import { SuperAgentHost } from '../../src/api/runs/SuperAgentHost';
import { createRootCausalChain } from '../../src/api/runs/CausalChain';
import { RunStatus } from '../../src/api/runs/schema';
import type { RunRecordData } from '../../src/api/runs/store';

const pod = 'https://pod.test/alice/';
const workspace = `${pod}work/`;
const specification = `${workspace}brief.md`;
const context: StoreContext = { userId: `${pod}profile/card#me`, auth: {
  type: 'solid', webId: `${pod}profile/card#me`, authorizedPodUrl: pod,
} };
const authBinding = { id: 'grant', kind: 'solid-client-credentials' as const, webId: `${pod}profile/card#me`,
  clientId: 'fixture', status: 'active' as const, createdAt: 1 };
const version = { specification, specEtag: '"v1"', specRevision: 1,
  acknowledgedSpecEtag: '"v1"', acknowledgedSpecRevision: 1 };

async function fixture() {
  const store = new InMemoryStore<StoreContext>();
  const parent: TaskRecordData = {
    id: 'index.ttl#parent', thread: 'task/parent/index.ttl#thread', workspace, runner: 'pi:pi',
    prompt: 'Coordinate', status: TaskStatus.ACTIVE, triggerKind: TaskTriggerKind.ONCE,
    specification, authBinding, metadata: { agentRole: 'superagent', [TASK_EXECUTION_DEVICE_METADATA]: 'controller' },
    createdAt: 1, updatedAt: 1,
  };
  const run: RunRecordData = {
    id: 'task/parent/2026/12/27/runs.ttl#run', task: parent.id, thread: parent.thread, workspace,
    runner: 'pi:pi', status: RunStatus.RUNNING, deliveryState: 'accepted',
    executionDeviceId: 'controller', executionAttemptId: 'attempt', ...version, createdAt: 1, updatedAt: 1,
  };
  await store.saveTask(parent, context);
  await store.saveRun(run, context);
  const sync = vi.fn(async () => ({ version: { ...version }, content: 'Full specification', acknowledged: true }));
  Object.assign(store, { syncWorkerSpecification: sync,
    loadCommittedTask: store.loadTask.bind(store), loadCommittedRun: store.loadRun.bind(store) });
  const deliver = vi.fn(async () => { throw new Error('fixture delivery reached'); });
  const service = new TaskService({ store, bindExecutionDevice: async () => true,
    resolveScheduledDevice: async () => ({ deviceId: 'worker', deliver }) });
  const host = new SuperAgentHost({ store, taskService: service });
  const input = { agentRole: 'worker' as const, instruction: 'Implement', workspace, targetAgentId: 'worker', executionDeviceId: 'worker',
    parentTaskId: parent.id, parentRunId: run.id, parentThreadId: parent.thread,
    causalChain: createRootCausalChain({ rootTriggerId: 'root', agentId: 'superagent', maxHops: 10 }),
    storeContext: context };
  return { store, parent, run, sync, deliver, service, host, input };
}

describe('Task specification creation and parent admission', () => {
  it('inherits the committed parent document and only observes its original acknowledgement', async () => {
    const f = await fixture();
    await expect(f.host.dispatchWorkerTask(f.input)).rejects.toThrow('fixture delivery reached');
    const children = (await f.store.listTasks({}, context)).filter(task => task.id !== f.parent.id);
    expect(children).toHaveLength(1);
    expect(children[0]).toMatchObject({ specification, runner: 'pi:pi' });
    expect(children[0].prompt).toContain('read_worker_specification');
    expect(f.sync).toHaveBeenCalled();
    for (const call of f.sync.mock.calls as unknown as unknown[][]) {
      expect(call[1]).toEqual({ runId: f.run.id, taskId: f.parent.id, attemptId: 'attempt',
        deviceId: 'controller', specification, purpose: 'review' });
    }
    expect(f.deliver).toHaveBeenCalledOnce();
  });

  it.each(['acp:codex', 'pi:codex'])('refuses incapable runner %s before creating a child', async runner => {
    const f = await fixture();
    await expect(f.host.dispatchWorkerTask({ ...f.input, runner })).rejects.toThrow('pi:pi');
    expect(await f.store.listTasks({}, context)).toHaveLength(1);
    expect(f.deliver).not.toHaveBeenCalled();
  });

  it('refuses an unacknowledged parent without creating or delivering work', async () => {
    const f = await fixture();
    await f.store.saveRun({ ...f.run, acknowledgedSpecEtag: undefined, acknowledgedSpecRevision: undefined }, context);
    await expect(f.host.dispatchWorkerTask(f.input)).rejects.toThrow('acknowledge');
    expect(await f.store.listTasks({}, context)).toHaveLength(1);
    expect(f.deliver).not.toHaveBeenCalled();
  });

  it('refuses a later version even when the original executor has acknowledged it', async () => {
    const f = await fixture();
    f.sync.mockImplementationOnce(async () => ({ version: { ...version }, content: 'v1', acknowledged: true }))
      .mockImplementation(async () => ({ version: { ...version, specEtag: '"v2"', specRevision: 2,
        acknowledgedSpecEtag: '"v2"', acknowledgedSpecRevision: 2 }, content: 'v2', acknowledged: true }));
    await expect(f.host.dispatchWorkerTask(f.input)).rejects.toThrow('original parent specification');
    expect(f.deliver).not.toHaveBeenCalled();
    expect(await f.store.listTasks({}, context)).toHaveLength(1);
  });

  it('rechecks after saving a child and refuses delivery if the document changes', async () => {
    const f = await fixture();
    const save = f.store.saveTask.bind(f.store);
    vi.spyOn(f.store, 'saveTask').mockImplementation(async (task, ctx) => {
      await save(task, ctx);
      if (task.id !== f.parent.id) f.sync.mockResolvedValue({ version: { ...version,
        specEtag: '"v2"', specRevision: 2 }, content: 'v2', acknowledged: false });
    });
    await expect(f.host.dispatchWorkerTask(f.input)).rejects.toThrow('original parent specification');
    expect(f.deliver).not.toHaveBeenCalled();
  });

  it('checks again after resolving the device, immediately before delivery', async () => {
    const f = await fixture();
    const service = new TaskService({ store: f.store, bindExecutionDevice: async () => true,
      resolveScheduledDevice: async () => {
        await f.store.saveRun({ ...f.run, executionAttemptId: 'replacement' }, context);
        return { deviceId: 'worker', deliver: f.deliver };
      } });
    const host = new SuperAgentHost({ store: f.store, taskService: service });
    await expect(host.dispatchWorkerTask(f.input)).rejects.toThrow('parent assignment');
    expect(f.deliver).not.toHaveBeenCalled();
  });

  it('rejects self-reported execution versions and changed idempotent selections', async () => {
    const f = await fixture();
    const input = { prompt: 'Work', workspace, runner: 'pi:pi', executionDeviceId: 'worker',
      specification, triggerKind: TaskTriggerKind.INTERVAL, intervalSeconds: 60, authBinding, idempotencyKey: 'spec-test' };
    await expect(f.service.createTask({ ...input, metadata: { specRevision: 1 } }, context)).rejects.toThrow('cannot supply');
    await f.service.createTask(input, context);
    await expect(f.service.createTask({ ...input, specification: `${workspace}other.md` }, context)).rejects.toThrow('another specification');
  });

  it('cannot fall back to an inline runner or deliver to a different device', async () => {
    const f = await fixture();
    const materializer = new TaskMaterializer({ store: f.store, executeRuns: false });
    await expect(materializer.materialize({ task: f.parent, context, trigger: { kind: 'once' } })).rejects.toThrow('selected Pi device');
    await expect(materializer.materializeManual(f.parent, context)).rejects.toThrow('selected Pi device');
    const wrongDevice = new TaskMaterializer({ store: f.store,
      resolveScheduledDevice: async () => ({ deviceId: 'other', deliver: f.deliver }) });
    await expect(wrongDevice.materializeManual(f.parent, context)).rejects.toThrow('selected Pi device');
    expect(f.deliver).not.toHaveBeenCalled();
  });
});


describe('versioned dispatch replay after controller handoff', () => {
  async function replayFixture() {
    const f = await fixture();
    // This is the takeover controller B's original execution receipt, generation 2.
    const fence = { instanceId: supervisorInstance(f.run.id), generation: 2 };
    const control = vi.fn(async () => ({ status: 'current' as const, current: { ...fence } }));
    Object.assign(f.store, { applySuperAgentControl: control });
    const replay = vi.spyOn(f.service, 'createTask').mockResolvedValue({
      task: { ...f.parent, id: 'index.ttl#old-worker' }, replayed: true,
    });
    return { ...f, fence, control, replay, input: { ...f.input, workKey: 'original-work' } };
  }

  it('returns a conflict before replay when B has observed but not acknowledged v2', async () => {
    const f = await replayFixture();
    await f.store.saveRun({ ...f.run, specEtag: '"v2"', specRevision: 2 }, context);
    await expect(f.host.dispatchWorkerTask(f.input)).rejects.toMatchObject({ code: 'DISPATCH_CONFLICT' });
    expect(f.replay).not.toHaveBeenCalled();
    expect(f.deliver).not.toHaveBeenCalled();
  });

  it('returns a conflict when the same document URL has v2 but B still holds v1', async () => {
    const f = await replayFixture();
    f.sync.mockResolvedValue({ version: { ...version, specEtag: '"v2"', specRevision: 2 },
      content: 'v2', acknowledged: false });
    await expect(f.host.dispatchWorkerTask(f.input)).rejects.toMatchObject({ code: 'DISPATCH_CONFLICT' });
    expect(f.replay).not.toHaveBeenCalled();
    expect(f.deliver).not.toHaveBeenCalled();
  });

  it('refuses an old result if the specification changes while TaskService reads the replay', async () => {
    const f = await replayFixture();
    f.replay.mockImplementation(async () => {
      f.sync.mockResolvedValue({ version: { ...version, specEtag: '"v2"', specRevision: 2 },
        content: 'v2', acknowledged: false });
      return { task: { ...f.parent, id: 'index.ttl#old-worker' }, replayed: true };
    });
    await expect(f.host.dispatchWorkerTask(f.input)).rejects.toMatchObject({ code: 'DISPATCH_CONFLICT' });
    expect(f.replay).toHaveBeenCalledOnce();
    expect(f.deliver).not.toHaveBeenCalled();
  });

  it('rechecks controller ownership after the asynchronous replay specification recheck', async () => {
    const f = await replayFixture();
    f.replay.mockImplementation(async () => {
      f.sync.mockImplementation(async () => {
        f.control.mockResolvedValue({ status: 'current', current: { ...f.fence, generation: 3 } });
        return { version: { ...version }, content: 'v1', acknowledged: true };
      });
      return { task: { ...f.parent, id: 'index.ttl#old-worker' }, replayed: true };
    });
    await expect(f.host.dispatchWorkerTask(f.input)).rejects.toMatchObject({ code: 'DISPATCH_CONFLICT' });
    expect(f.replay).toHaveBeenCalledOnce();
    expect(f.deliver).not.toHaveBeenCalled();
  });

  it('preserves genuine specification read failures instead of relabeling them as conflicts', async () => {
    const f = await replayFixture();
    const failure = new Error('Pod transport failed');
    f.sync.mockRejectedValue(failure);
    await expect(f.host.dispatchWorkerTask(f.input)).rejects.toBe(failure);
    expect(f.replay).not.toHaveBeenCalled();
  });

  it('still returns an unchanged replay for the current controller with an acknowledged version', async () => {
    const f = await replayFixture();
    await expect(f.host.dispatchWorkerTask(f.input)).resolves.toMatchObject({
      taskId: 'index.ttl#old-worker', replayed: true,
    });
    expect(f.replay).toHaveBeenCalledOnce();
    expect(f.deliver).not.toHaveBeenCalled();
  });
});
