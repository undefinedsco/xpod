import { describe, expect, it, vi } from 'vitest';
import { InMemoryStore, type StoreContext } from '../../../src/api/chatkit/store';
import { nowTimestamp } from '../../../src/api/chatkit/types';
import type { AgentRuntimeEvent } from '../../../src/api/runs/AgentRuntimeTypes';
import { XpodRunStepType as RunStepType } from '../../../src/api/runs/schema';
import { TaskMaterializer } from '../../../src/api/tasks/TaskMaterializer';
import { TaskService } from '../../../src/api/tasks/TaskService';
import { TaskAuthBindingService } from '../../../src/api/tasks/TaskAuthBinding';
import {
  canClaimRun,
  isDeviceOwnedRun,
  runExecutionRefusal,
  type RunRecordData,
} from '../../../src/api/runs/store';

const base: RunRecordData = {
  id: 'chat/default/2026/11/25/runs.ttl#run_one',
  thread: 'chat/default/index.ttl#thread',
  workspace: 'https://pod.test/work/',
  status: 'queued',
  runner: 'pi:pi',
  createdAt: 1,
  updatedAt: 1,
};
const input = { leaseOwner: 'legacy-worker', now: 110 };

describe('canonical Run claim admission', () => {
  it('claims a genuine legacy queued Run whose lease is free', () => {
    expect(canClaimRun(base, input)).toBe(true);
    expect(runExecutionRefusal(base)).toBeUndefined();
  });

  it.each(['pending', 'accepted'] as const)(
    'refuses a %s device-owned Run even though it is queued and lease-free',
    deliveryState => {
      const run = { ...base, deliveryState, executionDeviceId: 'fixture-device' };
      expect(isDeviceOwnedRun(run)).toBe(true);
      expect(canClaimRun(run, input)).toBe(false);
      expect(runExecutionRefusal(run)).toBe('device-owned');
    },
  );

  it('treats the derived device id alone as authoritative ownership evidence', () => {
    const run = { ...base, executionDeviceId: 'fixture-device' };
    expect(canClaimRun(run, input)).toBe(false);
    expect(runExecutionRefusal(run)).toBe('device-owned');
  });

  it('does not let a foreign lease-holder or a cancelled Run bypass the refusal', () => {
    const deviceOwned = { ...base, deliveryState: 'accepted' as const, executionDeviceId: 'device' };
    expect(canClaimRun(deviceOwned, { leaseOwner: 'live-worker', now: 110 })).toBe(false);
    expect(canClaimRun({ ...deviceOwned, cancelRequestedAt: 5 }, input)).toBe(false);
    expect(canClaimRun({ ...base, cancelRequestedAt: 5 }, input)).toBe(false);
  });

  it('keeps normal lease arbitration for legacy Runs', () => {
    const leased = { ...base, leaseOwner: 'live-worker', leaseExpiresAt: 200 };
    expect(canClaimRun(leased, input)).toBe(false);
    // An active lease blocks even its own owner: re-entering the claim would
    // start a second turn for a Run whose first turn already began.
    expect(canClaimRun(leased, { leaseOwner: 'live-worker', now: 110 })).toBe(false);
    expect(canClaimRun({ ...leased, leaseExpiresAt: 50 }, input)).toBe(true);
    expect(canClaimRun({ ...leased, leaseExpiresAt: 50 }, { leaseOwner: 'live-worker', now: 110 })).toBe(true);
    expect(canClaimRun({ ...base, leaseOwner: 'live-worker' }, input)).toBe(true);
    expect(canClaimRun({ ...base, leaseExpiresAt: 50 }, input)).toBe(true);
  });

  it('never claims an unbound RUNNING Run whose worker may already have acted', () => {
    expect(canClaimRun({ ...base, status: 'running' }, input)).toBe(false);
    expect(runExecutionRefusal({ ...base, status: 'running' })).toBe('not-queued');
    expect(canClaimRun({ ...base, status: 'running', leaseOwner: 'lost', leaseExpiresAt: 50 }, input)).toBe(false);
  });

  it.each(['waiting_input', 'waiting_runner', 'completed', 'failed', 'cancelled'] as const)(
    'never re-claims a %s Run',
    status => {
      expect(canClaimRun({ ...base, status }, input)).toBe(false);
    },
  );
});

describe('owned Run completion in memory', () => {
  const context = { userId: 'owner-test' };
  const running = { ...base, status: 'running' as const, leaseOwner: 'worker' };

  it.each(['completed', 'failed', 'cancelled', 'waiting_input', 'waiting_runner'] as const)(
    'allows the current owner to leave RUNNING for %s', async status => {
      const store = new InMemoryStore();
      await store.saveRun(running, context);
      const proposed = { ...running, status, leaseOwner: undefined, updatedAt: 2 };
      expect(await store.finishOwnedRun(proposed, 'worker', context)).toBe(true);
      expect(await store.loadRun(base.id, context)).toEqual(proposed);
    },
  );

  it.each([
    { status: 'running', leaseOwner: 'other' },
    { status: 'running', leaseOwner: undefined },
    { status: 'running', leaseOwner: '' },
    { status: 'running', leaseOwner: '   ' },
    ...['queued', 'completed', 'failed', 'cancelled', 'waiting_input', 'waiting_runner']
      .map(status => ({ status, leaseOwner: 'worker' })),
  ] as Array<Pick<RunRecordData, 'status' | 'leaseOwner'>>)('rejects stale or unowned state %j without mutation', async state => {
    const store = new InMemoryStore();
    const current = { ...running, ...state };
    await store.saveRun(current, context);
    const proposed = { ...running, status: 'completed' as const, updatedAt: 2 };
    const snapshot = structuredClone(proposed);
    const owner = state.leaseOwner === '' || state.leaseOwner === '   ' ? state.leaseOwner : 'worker';
    expect(await store.finishOwnedRun(proposed, owner, context)).toBe(false);
    expect(proposed).toEqual(snapshot);
    expect(await store.loadRun(base.id, context)).toEqual(current);
  });

  it('preserves a committed cancellation request and returns the committed result', async () => {
    const store = new InMemoryStore();
    await store.saveRun(running, context);
    await store.saveRun({ ...running, cancelRequestedAt: 2 }, context);
    expect(await store.loadRun(base.id, context)).toMatchObject({ status: 'running', cancelRequestedAt: 2 });
    const proposed = { ...running, status: 'failed' as const, error: 'late error', completedAt: 3 };
    expect(await store.finishOwnedRun(proposed, 'worker', context)).toBe(true);
    expect(proposed).toMatchObject({ status: 'cancelled', cancelRequestedAt: 2 });
    expect(proposed.error).toBeUndefined();
    expect(await store.loadRun(base.id, context)).toEqual(proposed);
  });

  it('refuses cancellation already finalized when the first saved record is cancelled', async () => {
    const store = new InMemoryStore();
    await store.saveRun({ ...running, cancelRequestedAt: 2 }, context);
    const current = await store.loadRun(base.id, context);
    expect(current.status).toBe('cancelled');
    const proposed = { ...running, status: 'failed' as const, error: 'late error', completedAt: 3 };
    const snapshot = structuredClone(proposed);
    expect(await store.finishOwnedRun(proposed, 'worker', context)).toBe(false);
    expect(proposed).toEqual(snapshot);
    expect(await store.loadRun(base.id, context)).toEqual(current);
  });

  it('refuses a missing Run without creating it or changing the proposal', async () => {
    const store = new InMemoryStore();
    const proposed = { ...running, status: 'completed' as const };
    const snapshot = structuredClone(proposed);
    expect(await store.finishOwnedRun(proposed, 'worker', context)).toBe(false);
    expect(proposed).toEqual(snapshot);
    await expect(store.loadRun(base.id, context)).rejects.toThrow('Run not found');
  });
});

describe('owned Run completion preserves current non-completion fields', () => {
  it('keeps current delivery, identity and metadata while adding this failure diagnostic', async () => {
    const store = new InMemoryStore();
    const context = { userId: 'owner-test' };
    const current: RunRecordData = { ...base, status: 'running', leaseOwner: 'worker',
      delivery: 'https://pod.test/delivery#latest', externalRunId: 'latest-native-id',
      metadata: { control: 'latest-control', failureDiagnostic: 'old-failure' } };
    await store.saveRun(current, context);
    const proposed: RunRecordData = { ...base, status: 'failed', completedAt: 3, updatedAt: 3,
      delivery: 'https://pod.test/delivery#stale', externalRunId: 'stale-native-id',
      metadata: { control: 'stale-control', failureDiagnostic: { stage: 'finish', message: 'new-failure' } } };
    expect(await store.finishOwnedRun(proposed, 'worker', context)).toBe(true);
    expect(await store.loadRun(base.id, context)).toMatchObject({
      delivery: current.delivery, externalRunId: current.externalRunId,
      metadata: { control: 'latest-control', failureDiagnostic: { stage: 'finish', message: 'new-failure' } },
    });
  });
});


describe('immediate Task materialization acquires an owned start', () => {
  const context: StoreContext = { userId: 'immediate-owner' };

  function starter(materializer: TaskMaterializer<StoreContext>) {
    return materializer as unknown as {
      markRunStarted(run: RunRecordData, context: StoreContext, diagnostic: { stage: string }): Promise<boolean>;
    };
  }

  it.each(['reserved', 'running', 'completed', 'cancelled', 'device-owned'] as const)(
    'preserves the queued caller when current %s state refuses immediate start', async state => {
      const store = new InMemoryStore<StoreContext>();
      const now = nowTimestamp();
      const current: RunRecordData = {
        ...base,
        ...(state === 'reserved' ? { leaseOwner: 'another-owner', leaseExpiresAt: now + 120 }
          : state === 'device-owned' ? { executionDeviceId: 'fixture-device', deliveryState: 'accepted' as const }
            : { status: state }),
      };
      await store.saveRun(current, context);
      const caller = structuredClone(base);
      const before = structuredClone(caller);
      const start = vi.spyOn(store, 'startClaimedRun');
      const save = vi.spyOn(store, 'saveRun');
      const steps = vi.spyOn(store, 'appendRunStep');
      const materializer = new TaskMaterializer({ store, leaseOwner: 'immediate-worker', leaseDurationSeconds: 60 });

      expect(await starter(materializer).markRunStarted(caller, context, { stage: 'prepare_execution' })).toBe(false);

      expect(start).toHaveBeenCalledOnce();
      expect(start).toHaveBeenCalledWith({
        runId: base.id, leaseOwner: 'immediate-worker', now: expect.any(Number), acquireUntil: expect.any(Number),
      }, context);
      expect(caller).toEqual(before);
      expect(await store.loadRun(base.id, context)).toEqual(current);
      expect(save).not.toHaveBeenCalled();
      expect(steps).not.toHaveBeenCalled();
    },
  );

  it('starts with acquireUntil and only then updates the caller from the committed Run', async () => {
    const store = new InMemoryStore<StoreContext>();
    await store.saveRun({ ...base, metadata: { current: 'retained' } }, context);
    const caller = structuredClone(base);
    const start = vi.spyOn(store, 'startClaimedRun');
    const save = vi.spyOn(store, 'saveRun');
    const materializer = new TaskMaterializer({ store, leaseOwner: 'immediate-worker', leaseDurationSeconds: 60 });

    expect(await starter(materializer).markRunStarted(caller, context, { stage: 'prepare_execution' })).toBe(true);

    const request = start.mock.calls[0][0];
    expect(request.acquireUntil).toBe(request.now + 60);
    expect(caller).toEqual(await store.loadRun(base.id, context));
    expect(caller).toMatchObject({ status: 'running', leaseOwner: 'immediate-worker', metadata: { current: 'retained' } });
    expect(save).not.toHaveBeenCalled();
    expect((await store.loadRunSteps(base.id, context)).map(step => step.type)).toEqual([RunStepType.STARTED]);
  });

  it('cannot replace a missing atomic start with a whole-Run save', async () => {
    const store = new InMemoryStore<StoreContext>();
    await store.saveRun(base, context);
    (store as unknown as { startClaimedRun?: unknown }).startClaimedRun = undefined;
    const caller = structuredClone(base);
    const before = structuredClone(caller);
    const save = vi.spyOn(store, 'saveRun');
    const materializer = new TaskMaterializer({ store });

    await expect(starter(materializer).markRunStarted(caller, context, { stage: 'prepare_execution' })).rejects.toThrow();

    expect(caller).toEqual(before);
    expect(save).not.toHaveBeenCalled();
  });
});

describe('TaskService reports supersession and committed-outcome failures separately', () => {
  const context: StoreContext = {
    userId: 'materialization-owner',
    auth: { type: 'solid', webId: 'https://pod.test/owner/profile#me', clientId: 'fixture-client', clientSecret: 'fixture-secret' },
  };

  async function fixture() {
    const store = new InMemoryStore<StoreContext>();
    const authBinding = await new TaskAuthBindingService({ repository: store }).createBinding({ id: 'materialization-binding' }, context);
    const taskInput = { prompt: 'Inspect a synthetic workspace', workspace: 'file:///synthetic-workspace' as const,
      runner: 'pi:pi', triggerKind: 'once' as const, authBinding };
    return { store, taskInput };
  }

  it('returns superseded through createTask without creating an assistant or running the backend', async () => {
    const { store, taskInput } = await fixture();
    const start = vi.spyOn(store, 'startClaimedRun').mockResolvedValue(undefined);
    const save = vi.spyOn(store, 'saveRun');
    const onRunFinished = vi.fn();
    const entered = vi.fn();
    const service = new TaskService({
      store, onRunFinished,
      executionBackend: { async *start(): AsyncIterable<AgentRuntimeEvent> { entered(); yield { type: 'text', text: 'unexpected' }; } },
    });

    const result = await service.createTask(taskInput, context);

    expect(result).toMatchObject({ superseded: true, run: { status: 'queued' }, task: { status: 'active' } });
    expect(start).toHaveBeenCalledOnce();
    // Initial creation is still one save; refusing to start must not rewrite it.
    expect(save).toHaveBeenCalledOnce();
    expect(entered).not.toHaveBeenCalled();
    expect(onRunFinished).not.toHaveBeenCalled();
    const items = await store.loadThreadItems({ thread_id: result.task.thread }, undefined, 100, 'asc', context);
    expect(items.data.filter(item => item.type === 'assistant_message')).toEqual([]);
  });

  it.each([
    ['completed', 'task-save'],
    ['completed', 'event'],
    ['completed', 'step'],
    ['completed', 'assistant-save'],
    ['waiting_input', 'step'],
    ['waiting_runner', 'step'],
  ] as const)('surfaces a %s %s error after the owned outcome committed without attempting another finish', async (outcome, boundary) => {
    const { store, taskInput } = await fixture();
    const failure = new Error('Synthetic failure after outcome commit');
    const finish = vi.spyOn(store, 'finishOwnedRun');
    const persistTask = store.saveTask.bind(store);
    vi.spyOn(store, 'saveTask').mockImplementation(async (task, ctx) => {
      if (boundary === 'task-save' && task.status === 'completed') throw failure;
      return persistTask(task, ctx);
    });
    const append = store.appendRunStep.bind(store);
    vi.spyOn(store, 'appendRunStep').mockImplementation(async (step, ctx) => {
      const expected = outcome === 'completed' ? RunStepType.COMPLETED
        : outcome === 'waiting_input' ? RunStepType.WAITING_INPUT : RunStepType.WAITING_RUNNER;
      if (boundary === 'step' && step.type === expected) throw failure;
      return append(step, ctx);
    });
    if (boundary === 'assistant-save') vi.spyOn(store, 'saveItem').mockRejectedValue(failure);
    const onRunFinished = vi.fn(async () => { if (boundary === 'event') throw failure; });
    const service = new TaskService({
      store, onRunFinished, heartbeatIntervalMs: 0,
      executionBackend: {
        async *start(): AsyncIterable<AgentRuntimeEvent> {
          if (outcome === 'waiting_input') yield { type: 'tool_call', requestId: 'request-1', name: 'request_approval', arguments: '{}' };
          else if (outcome === 'waiting_runner') yield { type: 'waiting_runner', workspace: taskInput.workspace, message: 'Waiting' };
          else yield { type: 'text', text: 'Completed work' };
        },
      },
    });

    await expect(service.createTask(taskInput, context)).rejects.toBe(failure);

    expect(finish).toHaveBeenCalledOnce();
    const runs = await store.listRuns({}, context);
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ status: outcome });
    expect(runs[0].leaseOwner).toBeUndefined();
    expect(runs[0].metadata?.failureDiagnostic).toBeUndefined();
  });
});
