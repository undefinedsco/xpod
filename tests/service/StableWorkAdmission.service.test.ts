import { afterEach, describe, expect, it, vi } from 'vitest';
import { TaskService, type CreateTaskInput, type TaskServiceOptions } from '../../src/api/tasks/TaskService';
import { TaskMaterializer } from '../../src/api/tasks/TaskMaterializer';
import type { ThreadMetadata, ThreadRef } from '../../src/api/chatkit/types';
import type { RunRecordData } from '../../src/api/runs/store';
import type { TaskRecordData } from '../../src/api/tasks/store';

const context = { userId: 'owner' };
const input = (): CreateTaskInput => ({
  prompt: 'implement bounded work', workspace: 'file://localhost/tmp/work', runner: 'pi:codex',
  parentTaskId: 'index.ttl#parent', agentId: 'worker-1', agentRole: 'worker',
  idempotencyKey: 'stable-work', workKey: 'work-1', workDigest: 'a'.repeat(64),
  authBinding: { id: 'grant', kind: 'solid-client-credentials', webId: 'https://pod.test/profile#me',
    clientId: 'client', status: 'active', createdAt: 1 },
});

function fixture() {
  const tasks = new Map<string, TaskRecordData>();
  const runs = new Map<string, RunRecordData>();
  const threads = new Map<string, ThreadMetadata>();
  const store = {
    loadCommittedTask: vi.fn(async (id: string) => {
      const task = tasks.get(id);
      if (!task) throw new Error(`Task not found: ${id}`);
      return structuredClone(task);
    }),
    loadTask: vi.fn(async () => { throw new Error('cached read forbidden'); }),
    admitWorkerTask: vi.fn(async (task: TaskRecordData) => {
      if (tasks.has(task.id)) return 'existing' as const;
      tasks.set(task.id, structuredClone(task));
      return 'created' as const;
    }),
    saveTask: vi.fn(async (task: TaskRecordData) => { tasks.set(task.id, structuredClone(task)); }),
    saveThread: vi.fn(async (thread: ThreadMetadata) => { threads.set(thread.id, thread); }),
    loadThread: vi.fn(async (ref: ThreadRef) => {
      const thread = threads.get(ref.thread_id);
      if (!thread) throw new Error(`Thread not found: ${ref.thread_id}`);
      return thread;
    }),
    listRuns: vi.fn(async ({ task }: { task: string }) => [...runs.values()].filter(run => run.task === task)),
    loadCommittedRun: vi.fn(async (id: string) => structuredClone(runs.get(id))),
  };
  const start = vi.spyOn(TaskMaterializer.prototype, 'materialize').mockImplementation(async ({ task }) => {
    const run = { id: 'run-1', task: task.id, thread: task.thread, status: 'queued' } as RunRecordData;
    runs.set(run.id, run);
    return { task, run };
  });
  const manual = vi.spyOn(TaskMaterializer.prototype, 'materializeManual').mockImplementation(async task => {
    const run = { id: 'run-1', task: task.id, thread: task.thread, status: 'queued' } as RunRecordData;
    runs.set(run.id, run);
    return { task, run };
  });
  const bind = vi.fn(async () => true);
  const service = new TaskService({
    store: store as unknown as TaskServiceOptions<typeof context>['store'],
    bindExecutionDevice: bind, resolveDeviceRole: async () => 'controller',
  });
  return { store, service, tasks, runs, threads, start, manual, bind };
}

afterEach(() => { vi.restoreAllMocks(); });

describe('stable Worker admission', () => {
  it('admits before side effects and only starts one concurrent dispatch', async () => {
    const f = fixture();
    const verifyDispatch = vi.fn(async () => {});
    const beforeWorkerStart = vi.fn(async () => {});
    const results = await Promise.all([1, 2].map(() => f.service.createTask({
      ...input(), verifyDispatch, beforeWorkerStart,
    }, context)));
    expect(f.tasks.size).toBe(1);
    expect(f.start).toHaveBeenCalledTimes(1);
    expect(f.store.saveThread).toHaveBeenCalledTimes(1);
    expect(f.store.saveTask).not.toHaveBeenCalled();
    expect(beforeWorkerStart).toHaveBeenCalledTimes(1);
    expect(results.filter(result => result.replayed)).toHaveLength(1);
    expect(f.store.admitWorkerTask.mock.invocationCallOrder[0]).toBeLessThan(f.store.saveThread.mock.invocationCallOrder[0]);
    expect(verifyDispatch.mock.invocationCallOrder[0]).toBeLessThan(f.store.admitWorkerTask.mock.invocationCallOrder[0]);
    expect(verifyDispatch.mock.calls.length).toBeGreaterThanOrEqual(2);
  });

  it('replays the original receipt read-only and rejects changed content without writes', async () => {
    const f = fixture();
    const first = await f.service.createTask(input(), context);
    f.store.saveThread.mockClear();
    const replay = await f.service.createTask(input(), context);
    expect(replay).toMatchObject({ task: { id: first.task.id }, run: first.run, replayed: true });
    await expect(f.service.createTask({ ...input(), workDigest: 'b'.repeat(64) }, context))
      .rejects.toMatchObject({ code: 'DISPATCH_CONFLICT', details: { conflictingTaskId: first.task.id } });
    expect(f.start).toHaveBeenCalledTimes(1);
    expect(f.store.saveThread).not.toHaveBeenCalled();
    expect(f.store.saveTask).not.toHaveBeenCalled();
  });

  it('reports an interrupted admission as pending without guessing a new execution', async () => {
    const f = fixture();
    f.store.saveThread.mockRejectedValueOnce(new Error('thread write interrupted'));
    await expect(f.service.createTask(input(), context)).rejects.toThrow('thread write interrupted');
    const replay = await f.service.createTask(input(), context);
    expect(replay).toMatchObject({ replayed: true, dispatchPending: true });
    expect(f.start).not.toHaveBeenCalled();
    expect(f.store.saveThread).toHaveBeenCalledTimes(1);
  });

  it.each(['admitWorkerTask', 'loadCommittedTask'] as const)('fails closed when %s is unavailable', async capability => {
    const f = fixture();
    Object.assign(f.store, { [capability]: undefined });
    await expect(f.service.createTask(input(), context)).rejects.toThrow(/admission/);
    expect(f.store.saveTask).not.toHaveBeenCalled();
    expect(f.store.saveThread).not.toHaveBeenCalled();
  });

  it.each([
    { workDigest: undefined }, { workKey: undefined }, { workKey: '' }, { idempotencyKey: undefined },
    { agentRole: 'superagent' }, { parentTaskId: undefined }, { triggerKind: 'interval', intervalSeconds: 10 },
  ])('rejects malformed stable dispatch input %j', async overrides => {
    const f = fixture();
    await expect(f.service.createTask({ ...input(), ...overrides } as CreateTaskInput, context)).rejects.toThrow();
    expect(f.store.admitWorkerTask).not.toHaveBeenCalled();
    expect(f.store.saveThread).not.toHaveBeenCalled();
  });

  it('checks operation authority again before starting the admitted task', async () => {
    const f = fixture();
    const verifyDispatch = vi.fn().mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('lost authority'));
    const beforeWorkerStart = vi.fn(async () => {});
    await expect(f.service.createTask({ ...input(), verifyDispatch, beforeWorkerStart }, context)).rejects.toThrow('lost authority');
    expect(f.start).not.toHaveBeenCalled();
    expect(beforeWorkerStart).not.toHaveBeenCalled();
    expect((await f.service.createTask(input(), context)).dispatchPending).toBe(true);
  });
  it.each([
    { parentTaskId: 'index.ttl#other' }, { agentId: 'other-worker' }, { workspace: 'file://localhost/tmp/other' },
    { runner: 'pi:pi' }, { executionDeviceId: 'other-device' }, { prompt: 'different instruction' },
    { authBinding: { ...input().authBinding, clientId: 'other-client' } },
  ])('rejects identity or execution capability drift %j', async overrides => {
    const f = fixture();
    const first = await f.service.createTask(input(), context);
    await expect(f.service.createTask({ ...input(), ...overrides }, context))
      .rejects.toMatchObject({ code: 'DISPATCH_CONFLICT', details: { conflictingTaskId: first.task.id } });
    expect(f.start).toHaveBeenCalledTimes(1);
    expect(f.store.admitWorkerTask).toHaveBeenCalledTimes(1);
  });

  it('does not bind or redeliver a device on replay', async () => {
    const f = fixture();
    const args = { ...input(), executionDeviceId: 'device-1' };
    await f.service.createTask(args, context);
    const replay = await f.service.createTask(args, context);
    expect(replay.replayed).toBe(true);
    expect(f.bind).toHaveBeenCalledTimes(1);
    expect(f.manual).toHaveBeenCalledTimes(1);
    expect(f.store.admitWorkerTask.mock.invocationCallOrder[0]).toBeLessThan(f.bind.mock.invocationCallOrder[0]);
  });

  it('confirms a lost admission receipt by reads only, including retries', async () => {
    const f = fixture();
    f.store.admitWorkerTask.mockImplementationOnce(async task => {
      f.tasks.set(task.id, structuredClone(task));
      throw new Error('response lost');
    });
    expect(await f.service.createTask(input(), context)).toMatchObject({ replayed: true, dispatchPending: true });
    expect(await f.service.createTask(input(), context)).toMatchObject({ replayed: true, dispatchPending: true });
    expect(f.store.admitWorkerTask).toHaveBeenCalledTimes(1);
    expect(f.store.saveThread).not.toHaveBeenCalled();
    expect(f.start).not.toHaveBeenCalled();
  });

  it('loads the current winner after losing admission instead of overwriting it', async () => {
    const f = fixture();
    f.store.admitWorkerTask.mockImplementationOnce(async task => {
      f.tasks.set(task.id, { ...task, workDigest: 'c'.repeat(64) });
      return 'existing';
    });
    await expect(f.service.createTask(input(), context)).rejects.toMatchObject({ code: 'DISPATCH_CONFLICT' });
    expect(f.store.loadCommittedTask).toHaveBeenCalledTimes(2);
    expect(f.store.saveTask).not.toHaveBeenCalled();
    expect(f.store.saveThread).not.toHaveBeenCalled();
    expect(f.start).not.toHaveBeenCalled();
  });

  it('does not interpret an unreadable authority as an absent Task', async () => {
    const f = fixture();
    f.store.loadCommittedTask.mockRejectedValueOnce(new Error('Pod unavailable'));
    await expect(f.service.createTask(input(), context)).rejects.toThrow('Pod unavailable');
    expect(f.store.admitWorkerTask).not.toHaveBeenCalled();
  });

  it('fails before any write when authority is already lost', async () => {
    const f = fixture();
    await expect(f.service.createTask({ ...input(), verifyDispatch: async () => { throw new Error('not owner'); } }, context))
      .rejects.toThrow('not owner');
    expect(f.store.admitWorkerTask).not.toHaveBeenCalled();
    expect(f.store.saveThread).not.toHaveBeenCalled();
  });

  it('reads the latest Run state rather than returning a stale listing', async () => {
    const f = fixture();
    await f.service.createTask(input(), context);
    f.store.loadCommittedRun.mockResolvedValueOnce({ ...f.runs.get('run-1')!, status: 'completed' });
    expect((await f.service.createTask(input(), context)).run?.status).toBe('completed');
    expect(f.start).toHaveBeenCalledTimes(1);
  });

  it('reports a missing Thread as pending even when a Run exists', async () => {
    const f = fixture();
    await f.service.createTask(input(), context);
    f.threads.clear();
    expect(await f.service.createTask(input(), context)).toMatchObject({ replayed: true, dispatchPending: true });
    expect(f.start).toHaveBeenCalledTimes(1);
  });

  it('keeps ordinary creation on its existing saveTask path', async () => {
    const f = fixture();
    const { workKey, workDigest, ...ordinary } = input();
    await f.service.createTask(ordinary, context);
    expect(f.store.saveTask).toHaveBeenCalledTimes(1);
    expect(f.store.admitWorkerTask).not.toHaveBeenCalled();
    expect(f.start).toHaveBeenCalledTimes(1);
  });

  it('returns the existing Run after its creation response is lost', async () => {
    const f = fixture();
    f.start.mockImplementationOnce(async ({ task }) => {
      f.runs.set('run-1', { id: 'run-1', task: task.id, thread: task.thread, status: 'queued' } as RunRecordData);
      throw new Error('Run response lost');
    });
    await expect(f.service.createTask(input(), context)).rejects.toThrow('Run response lost');
    const replay = await f.service.createTask(input(), context);
    expect(replay).toMatchObject({ replayed: true, run: { id: 'run-1' } });
    expect(f.start).toHaveBeenCalledTimes(1);
    expect(f.store.saveThread).toHaveBeenCalledTimes(1);
  });

  it('replays across different parent Runs without creating new work', async () => {
    const f = fixture();
    await f.service.createTask({ ...input(), parentRunId: 'run-parent-1' }, context);
    expect((await f.service.createTask({ ...input(), parentRunId: 'run-parent-2' }, context)).replayed).toBe(true);
    expect(f.start).toHaveBeenCalledTimes(1);
  });

  it('reports a missing authoritative Run as pending without materializing', async () => {
    const f = fixture();
    await f.service.createTask(input(), context);
    f.store.loadCommittedRun.mockRejectedValueOnce(new Error('Run not found: run-1'));
    expect(await f.service.createTask(input(), context)).toMatchObject({ replayed: true, dispatchPending: true });
    expect(f.start).toHaveBeenCalledTimes(1);
  });

  it('propagates an unreadable Run instead of guessing absence', async () => {
    const f = fixture();
    await f.service.createTask(input(), context);
    f.store.loadCommittedRun.mockRejectedValueOnce(new Error('receipt access denied'));
    await expect(f.service.createTask(input(), context)).rejects.toThrow('receipt access denied');
    expect(f.start).toHaveBeenCalledTimes(1);
  });

  it('propagates admission failure when authoritative storage confirms no Task', async () => {
    const f = fixture();
    f.store.admitWorkerTask.mockRejectedValueOnce(new Error('admission refused'));
    await expect(f.service.createTask(input(), context)).rejects.toThrow('admission refused');
    expect(f.store.admitWorkerTask).toHaveBeenCalledTimes(1);
    expect(f.store.saveThread).not.toHaveBeenCalled();
    expect(f.start).not.toHaveBeenCalled();
  });

});
