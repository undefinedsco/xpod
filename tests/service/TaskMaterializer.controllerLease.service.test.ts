import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { InMemoryStore, type StoreContext } from '../../src/api/chatkit/store';
import { TaskMaterializer } from '../../src/api/tasks/TaskMaterializer';
import type { TaskRecordData } from '../../src/api/tasks/store';
import type { RunExecutionInput } from '../../src/api/runs/RunExecutionBackend';
import type { RunRecordData } from '../../src/api/runs/store';
import { applySupervisorControl, supervisorInstance, type SupervisorControlInput, type SupervisorControlResult } from '../../src/api/runs/SuperAgentControl';

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

class ControllerStore extends InMemoryStore<StoreContext> {
  raw: string | undefined;
  applySuperAgentControl = vi.fn(async (input: SupervisorControlInput, _context: StoreContext): Promise<SupervisorControlResult> => {
    const { result, next } = applySupervisorControl(this.raw, input.operation, new Date());
    if (next) this.raw = JSON.stringify(next);
    return result;
  });
}

const context: StoreContext = { userId: 'fixture-owner' };
const cleanups: Array<() => Promise<void>> = [];
beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(new Date('2026-12-01T00:00:00.000Z')); });
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
  vi.useRealTimers();
});

async function fixture(options: { role?: 'superagent' | 'worker'; claimed?: boolean; delayedContext?: boolean } = {}) {
  const store = new ControllerStore();
  const entered = deferred<RunExecutionInput>();
  const done = deferred();
  const retrieving = deferred();
  const retrieval = deferred();
  const task: TaskRecordData = {
    id: 'index.ttl#controller', thread: 'task/controller/index.ttl#thread', prompt: 'Coordinate the work',
    workspace: 'https://pod.test/work/', runner: 'pi:pi', status: 'active', triggerKind: 'once',
    metadata: { agentRole: options.role ?? 'superagent' }, createdAt: 1, updatedAt: 1,
  };
  await store.saveTask(task, context);
  let input: RunExecutionInput | undefined;
  const setController = (generation = 1) => {
    store.raw = JSON.stringify({ current: { instanceId: supervisorInstance(input!.runId!), generation },
      entries: [], leaseExpiresAt: new Date(Date.now() + 120_000).toISOString(), recoveryPending: false });
  };
  const backend = { async *start(value: RunExecutionInput) {
    input = value;
    if (options.claimed !== false) setController();
    value.signal!.addEventListener('abort', () => done.resolve(), { once: true });
    entered.resolve(value);
    await done.promise;
  } };
  const materializer = new TaskMaterializer({
    store, executionBackend: backend, leaseOwner: 'fixture-execution', heartbeatIntervalMs: 30_000,
    ...(options.delayedContext ? { contextRetriever: { retrieve: async () => {
      retrieving.resolve(); await retrieval.promise; return undefined;
    } } } : {}),
  });
  const result = materializer.materialize({ task, context, trigger: { kind: 'manual' } });
  const finish = async () => { retrieval.resolve(); done.resolve(); await result; };
  cleanups.push(finish);
  if (options.delayedContext) await retrieving.promise;
  else await entered.promise;
  return { store, task, result, finish, setController, entered: entered.promise,
    releaseContext: () => retrieval.resolve(),
    runId: () => input!.runId!,
    endBackend: () => done.resolve(),
    controlOperations: () => store.applySuperAgentControl.mock.calls.map(([call]) => call.operation),
  };
}

describe('in-process controller renewal follows live atomic Run renewal', () => {
  it('renews the already claimed controller only after the live Run lease succeeds, then stops on completion', async () => {
    const f = await fixture();
    const renew = vi.spyOn(f.store, 'renewRunLease');
    await vi.advanceTimersByTimeAsync(30_000);
    expect(renew).toHaveBeenCalledTimes(1);
    expect(f.controlOperations()).toEqual([
      { type: 'read' },
      { type: 'renew', from: { instanceId: supervisorInstance(f.runId()), generation: 1 } },
    ]);
    expect(renew.mock.invocationCallOrder[0]).toBeLessThan(f.store.applySuperAgentControl.mock.invocationCallOrder[0]);
    expect(JSON.parse(f.store.raw!).leaseExpiresAt).toBe('2026-12-01T00:02:30.000Z');
    await f.finish();
    await vi.advanceTimersByTimeAsync(90_000);
    expect(f.store.applySuperAgentControl).toHaveBeenCalledTimes(2);
  });

  it('does not claim for an unclaimed live Run, but can latch a later explicit first claim', async () => {
    const f = await fixture({ claimed: false });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(f.controlOperations()).toEqual([{ type: 'read' }]);
    expect(f.store.raw).toBeUndefined();
    f.setController(3);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(f.controlOperations().at(-1)).toEqual({
      type: 'renew', from: { instanceId: supervisorInstance(f.runId()), generation: 3 },
    });
    expect(f.controlOperations().some(operation => operation.type === 'claim')).toBe(false);
  });

  it('does not renew a worker controller even if a matching record exists', async () => {
    const f = await fixture({ role: 'worker' });
    const renew = vi.spyOn(f.store, 'renewRunLease');
    await vi.advanceTimersByTimeAsync(30_000);
    expect(renew).toHaveBeenCalledTimes(1);
    expect(f.store.applySuperAgentControl).not.toHaveBeenCalled();
  });

  it('does not write any heartbeat if the store cannot renew conditionally', async () => {
    const f = await fixture();
    Object.defineProperty(f.store, 'renewRunLease', { value: undefined });
    const save = vi.spyOn(f.store, 'saveRun');
    await vi.advanceTimersByTimeAsync(30_000);
    expect(save).not.toHaveBeenCalled();
    expect(f.store.applySuperAgentControl).not.toHaveBeenCalled();
  });

  it('stops controller renewal permanently after losing the Run lease', async () => {
    const f = await fixture();
    vi.spyOn(f.store, 'renewRunLease').mockResolvedValueOnce(undefined);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(f.store.applySuperAgentControl).not.toHaveBeenCalled();
  });

  it.each([
    { leaseOwner: 'replacement' }, { status: 'cancelled' as const }, { cancelRequestedAt: 1 },
    { id: 'task/controller/2026/12/01/runs.ttl#another' }, { leaseExpiresAt: 0 },
  ])('refuses a renewed row that no longer proves this live attempt (%j)', async patch => {
    const f = await fixture();
    vi.spyOn(f.store, 'renewRunLease').mockImplementationOnce(async input => ({
      ...await f.store.loadRun(input.runId, context), leaseExpiresAt: input.leaseExpiresAt, ...patch,
    }));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(f.store.applySuperAgentControl).not.toHaveBeenCalled();
  });

  it('does not restart controller renewal after atomic renewal throws', async () => {
    const f = await fixture();
    vi.spyOn(f.store, 'renewRunLease').mockRejectedValueOnce(new Error('fixture authority revoked'));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(f.store.applySuperAgentControl).not.toHaveBeenCalled();
  });

  it('never follows a later generation, even if the same instance id returns', async () => {
    const f = await fixture();
    await vi.advanceTimersByTimeAsync(30_000);
    f.setController(2);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(f.controlOperations().at(-1)).toEqual({
      type: 'renew', from: { instanceId: supervisorInstance(f.runId()), generation: 1 },
    });
    const count = f.store.applySuperAgentControl.mock.calls.length;
    f.setController(1);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(f.store.applySuperAgentControl).toHaveBeenCalledTimes(count);
  });

  it('stops after control authority is revoked instead of retrying a new claim', async () => {
    const f = await fixture();
    f.store.applySuperAgentControl.mockRejectedValueOnce(new Error('fixture control grant revoked'));
    await vi.advanceTimersByTimeAsync(90_000);
    expect(f.controlOperations()).toEqual([{ type: 'read' }]);
  });

  it('does not renew between a pending control read and cancellation', async () => {
    const f = await fixture();
    const read = deferred<SupervisorControlResult>();
    f.store.applySuperAgentControl.mockImplementationOnce(async () => read.promise);
    await vi.advanceTimersByTimeAsync(30_000);
    const run = await f.store.loadRun(f.runId(), context);
    await f.store.saveRun({ ...run, cancelRequestedAt: Math.floor(Date.now() / 1000) }, context);
    await vi.advanceTimersByTimeAsync(500);
    read.resolve({ status: 'current', current: { instanceId: supervisorInstance(f.runId()), generation: 1 },
      leaseExpiresAt: new Date(Date.now() + 120_000).toISOString() });
    await f.result;
    expect(f.controlOperations()).toEqual([{ type: 'read' }]);
  });

  it('can finish before a conditional lease heartbeat returns and ignores its late result', async () => {
    const f = await fixture();
    const pending = deferred<RunRecordData | undefined>();
    vi.spyOn(f.store, 'renewRunLease').mockImplementationOnce(async () => pending.promise);
    await vi.advanceTimersByTimeAsync(30_000);
    const run = await f.store.loadRun(f.runId(), context);
    f.endBackend();
    const finished = vi.fn();
    void f.result.then(finished);
    await vi.advanceTimersByTimeAsync(1);
    try {
      expect(finished).toHaveBeenCalledTimes(1);
    } finally {
      pending.resolve({ ...run, leaseExpiresAt: Math.floor(Date.now() / 1000) + 120 });
    }
    await vi.advanceTimersByTimeAsync(30_000);
    expect(f.store.applySuperAgentControl).not.toHaveBeenCalled();
    expect(await f.store.loadRun(f.runId(), context)).toMatchObject({ status: 'completed' });
  });

  it('does not renew when the backend ended while atomic Run renewal was pending', async () => {
    const f = await fixture();
    const pending = deferred<RunRecordData | undefined>();
    vi.spyOn(f.store, 'renewRunLease').mockImplementationOnce(async () => pending.promise);
    await vi.advanceTimersByTimeAsync(30_000);
    const run = await f.store.loadRun(f.runId(), context);
    f.endBackend();
    await Promise.resolve(); await Promise.resolve();
    pending.resolve({ ...run, leaseExpiresAt: Math.floor(Date.now() / 1000) + 120 });
    await f.result;
    expect(f.store.applySuperAgentControl).not.toHaveBeenCalled();
  });

  it('does not mistake a persisted running row for a started in-process execution', async () => {
    const f = await fixture({ delayedContext: true });
    const renew = vi.spyOn(f.store, 'renewRunLease');
    await vi.advanceTimersByTimeAsync(30_000);
    expect(renew).toHaveBeenCalledTimes(1);
    expect(f.store.applySuperAgentControl).not.toHaveBeenCalled();
    f.releaseContext(); await f.entered;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(f.controlOperations().at(-1)?.type).toBe('renew');
  });
});


it('does not reuse expired Run liveness proof after a delayed controller read', async () => {
  const f = await fixture();
  const read = deferred<SupervisorControlResult>();
  f.store.applySuperAgentControl.mockImplementationOnce(async () => read.promise);
  await vi.advanceTimersByTimeAsync(30_000);
  await vi.advanceTimersByTimeAsync(121_000);
  read.resolve({ status: 'current', current: { instanceId: supervisorInstance(f.runId()), generation: 1 },
    leaseExpiresAt: new Date(Date.now() + 120_000).toISOString() });
  await Promise.resolve(); await Promise.resolve();
  await vi.advanceTimersByTimeAsync(30_000);
  expect(f.controlOperations()).toEqual([{ type: 'read' }]);
});
