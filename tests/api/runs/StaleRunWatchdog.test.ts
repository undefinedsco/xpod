import { describe, expect, it, vi } from 'vitest';
import { InMemoryStore, type StoreContext } from '../../../src/api/chatkit/store';
import { nowTimestamp } from '../../../src/api/chatkit/types';
import type { AgentRuntimeEvent } from '../../../src/api/runs/AgentRuntimeTypes';
import {
  advanceCausalChain,
  createRootCausalChain,
} from '../../../src/api/runs/CausalChain';
import { InngestRunExecutionBackend } from '../../../src/api/runs/InngestRunExecutionBackend';
import type {
  RunExecutionBackend,
  RunExecutionInput,
  RunFinishedEventData,
} from '../../../src/api/runs/RunExecutionBackend';
import {
  StaleRunWatchdog,
  WATCHDOG_LEASE_EXPIRED_ERROR,
} from '../../../src/api/runs/StaleRunWatchdog';
import { SuperAgentHost } from '../../../src/api/runs/SuperAgentHost';
import { RunStatus, XpodRunStepType as RunStepType } from '../../../src/api/runs/schema';
import {
  generateRunResourceId,
  hasActiveRunLease,
  type RunRecordData,
} from '../../../src/api/runs/store';
import { InngestTaskScheduler } from '../../../src/api/tasks/InngestTaskScheduler';
import { TaskAuthBindingService } from '../../../src/api/tasks/TaskAuthBinding';
import { TaskMaterializer } from '../../../src/api/tasks/TaskMaterializer';
import { TaskService } from '../../../src/api/tasks/TaskService';
import { TaskStatus, TaskTriggerKind } from '../../../src/api/tasks/schema';
import { generateTaskResourceId, type TaskRecordData } from '../../../src/api/tasks/store';

const ALICE_WEB_ID = 'https://pod.test/alice/profile/card#me';
const BOB_WEB_ID = 'https://pod.test/bob/profile/card#me';
const WORKSPACE_REF = `file://localhost${process.cwd()}`;

const aliceContext: StoreContext = {
  userId: ALICE_WEB_ID,
  auth: {
    type: 'solid',
    webId: ALICE_WEB_ID,
    clientId: 'alice-client',
    clientSecret: 'alice-secret',
  },
};

const bobContext: StoreContext = {
  userId: BOB_WEB_ID,
  auth: {
    type: 'solid',
    webId: BOB_WEB_ID,
    clientId: 'bob-client',
    clientSecret: 'bob-secret',
  },
};

class RecordingInngestClient {
  public sent: Array<{ id?: string; name: string; data: any }> = [];

  public async send(payload: { id?: string; name: string; data: any }): Promise<{ ids: string[] }> {
    this.sent.push(payload);
    return { ids: ['evt-1'] };
  }

  public createFunction(options: unknown, handler: unknown): { options: unknown; handler: unknown } {
    return { options, handler };
  }
}

async function createBinding(store: InMemoryStore<StoreContext>, context = aliceContext, id = 'binding-1') {
  return new TaskAuthBindingService({ repository: store }).createBinding({ id }, context);
}

async function seedTaskAndRun(input: {
  store: InMemoryStore<StoreContext>;
  context?: StoreContext;
  taskKey: string;
  runKey: string;
  now: number;
  runStatus: RunRecordData['status'];
  taskStatus?: TaskRecordData['status'];
  triggerKind?: TaskRecordData['triggerKind'];
  leaseOwner?: string;
  leaseExpiresAt?: number;
  heartbeatAt?: number;
  updatedAt?: number;
  startedAt?: number;
  createdAt?: number;
  cancelRequestedAt?: number;
  taskMetadata?: Record<string, unknown>;
  runMetadata?: Record<string, unknown>;
}): Promise<{ task: TaskRecordData; run: RunRecordData }> {
  const ctx = input.context ?? aliceContext;
  const authBinding = await createBinding(input.store, ctx, `binding-${input.taskKey}`);
  const taskId = generateTaskResourceId({ key: input.taskKey, createdAt: input.now });
  const threadId = `task/${input.taskKey}/index.ttl#this`;
  const createdAt = input.createdAt ?? input.now;

  const task: TaskRecordData = {
    id: taskId,
    title: `Task ${input.taskKey}`,
    prompt: `Run prompt for ${input.taskKey}`,
    thread: threadId,
    workspace: WORKSPACE_REF,
    runner: 'pi:pi',
    status: input.taskStatus ?? TaskStatus.ACTIVE,
    triggerKind: input.triggerKind ?? TaskTriggerKind.ONCE,
    authBinding,
    metadata: {
      authBinding,
      ...(input.taskMetadata ?? {}),
    },
    createdAt,
    updatedAt: input.updatedAt ?? createdAt,
  };
  await input.store.saveTask(task, ctx);

  const run: RunRecordData = {
    id: generateRunResourceId({
      key: input.runKey,
      parentKind: 'task',
      parentKey: input.taskKey,
      createdAt,
    }),
    task: task.id,
    thread: threadId,
    workspace: WORKSPACE_REF,
    status: input.runStatus,
    runner: 'pi:pi',
    prompt: task.prompt,
    leaseOwner: input.leaseOwner,
    leaseExpiresAt: input.leaseExpiresAt,
    heartbeatAt: input.heartbeatAt,
    cancelRequestedAt: input.runStatus === RunStatus.RUNNING ? undefined : input.cancelRequestedAt,
    metadata: {
      taskId: task.id,
      threadId,
      authBinding,
      authBindingId: authBinding.id,
      ...(input.runMetadata ?? {}),
    },
    createdAt,
    startedAt: input.startedAt ?? createdAt,
    updatedAt: input.updatedAt ?? createdAt,
  };
  await input.store.saveRun(run, ctx);

  if (input.runStatus === RunStatus.RUNNING && input.cancelRequestedAt !== undefined) {
    // Match real cancelRun() flow: cancelRequestedAt is persisted onto an already-running Run.
    run.cancelRequestedAt = input.cancelRequestedAt;
    await input.store.saveRun(run, ctx);
  }

  return { task, run };
}

describe('StaleRunWatchdog & TaskMaterializer lease heartbeats', () => {
  it('verifies Unix-seconds timestamp unit consistency across nowTimestamp, leaseExpiresAt, and fallback timeout', async () => {
    const beforeMs = Date.now();
    const nowSec = nowTimestamp();
    const afterMs = Date.now();

    // nowTimestamp() returns Unix seconds (10 digits ~ 1.7e9), NOT milliseconds (13 digits ~ 1.7e12).
    expect(nowSec).toBeGreaterThanOrEqual(Math.floor(beforeMs / 1000));
    expect(nowSec).toBeLessThanOrEqual(Math.ceil(afterMs / 1000));
    expect(nowSec).toBeLessThan(10_000_000_000);

    const store = new InMemoryStore<StoreContext>();
    const leaseDurationSeconds = 120;
    const { run } = await seedTaskAndRun({
      store,
      taskKey: 'unit_check',
      runKey: 'run_unit_check',
      now: nowSec,
      runStatus: RunStatus.RUNNING,
      leaseOwner: 'worker-unit',
      leaseExpiresAt: nowSec + leaseDurationSeconds,
      heartbeatAt: nowSec,
    });

    // At nowSec + 119s: still active in Unix seconds.
    expect(hasActiveRunLease(run, nowSec + 119)).toBe(true);
    const watchdog = new StaleRunWatchdog({ store, fallbackStaleTimeoutSeconds: 600 });
    expect(await watchdog.sweep(aliceContext, { now: nowSec + 119 })).toEqual([]);

    // At nowSec + 120s: lease expired in Unix seconds -> recovered immediately.
    expect(hasActiveRunLease(run, nowSec + 120)).toBe(false);
    const recovered = await watchdog.sweep(aliceContext, { now: nowSec + 120 });
    expect(recovered).toHaveLength(1);
    expect(recovered[0]).toMatchObject({
      runId: run.id,
      status: RunStatus.FAILED,
      reason: 'lease_expired',
      recoveredAt: nowSec + 120,
    });
  });

  it('does not touch a healthy running Run with an active lease (zero state changes, zero callbacks)', async () => {
    const store = new InMemoryStore<StoreContext>();
    const now = 1_765_000_000;
    const { task, run } = await seedTaskAndRun({
      store,
      taskKey: 'healthy_run',
      runKey: 'run_healthy',
      now,
      runStatus: RunStatus.RUNNING,
      leaseOwner: 'worker-healthy',
      leaseExpiresAt: now + 120,
      heartbeatAt: now,
    });

    const onRunFinished = vi.fn();
    const onRunCancel = vi.fn();
    const saveRunSpy = vi.spyOn(store, 'saveRun');
    const watchdog = new StaleRunWatchdog({
      store,
      onRunFinished,
      onRunCancel,
    });

    const recovered = await watchdog.sweep(aliceContext, { now: now + 60 });
    expect(recovered).toEqual([]);
    expect(onRunFinished).not.toHaveBeenCalled();
    expect(onRunCancel).not.toHaveBeenCalled();
    expect(saveRunSpy).not.toHaveBeenCalled();

    const loadedRun = await store.loadRun(run.id, aliceContext);
    expect(loadedRun.status).toBe(RunStatus.RUNNING);
    expect(loadedRun.leaseOwner).toBe('worker-healthy');
    expect(loadedRun.leaseExpiresAt).toBe(now + 120);

    const loadedTask = await store.loadTask(task.id, aliceContext);
    expect(loadedTask.status).toBe(TaskStatus.ACTIVE);
  });

  it('never touches waiting_input, waiting_runner, queued, completed, failed, or cancelled runs even when very old', async () => {
    const store = new InMemoryStore<StoreContext>();
    const oldTs = 1_700_000_000;
    const now = oldTs + 86_400;

    const statuses: RunRecordData['status'][] = [
      RunStatus.WAITING_INPUT,
      RunStatus.WAITING_RUNNER,
      RunStatus.QUEUED,
      RunStatus.COMPLETED,
      RunStatus.FAILED,
      RunStatus.CANCELLED,
    ];

    const seeded: RunRecordData[] = [];
    for (const status of statuses) {
      const { run } = await seedTaskAndRun({
        store,
        taskKey: `non_running_${status}`,
        runKey: `run_${status}`,
        now: oldTs,
        runStatus: status,
        leaseOwner: status === RunStatus.QUEUED ? undefined : 'old-owner',
        leaseExpiresAt: oldTs + 10,
      });
      seeded.push(run);
    }

    const onRunFinished = vi.fn();
    const onRunCancel = vi.fn();
    const watchdog = new StaleRunWatchdog({
      store,
      onRunFinished,
      onRunCancel,
      fallbackStaleTimeoutSeconds: 10,
    });

    const recovered = await watchdog.sweep(aliceContext, { now });
    expect(recovered).toEqual([]);
    expect(onRunFinished).not.toHaveBeenCalled();
    expect(onRunCancel).not.toHaveBeenCalled();

    for (const original of seeded) {
      const current = await store.loadRun(original.id, aliceContext);
      expect(current.status).toBe(original.status);
      expect(current.metadata?.watchdogRecovered).toBeUndefined();
    }
  });

  it('recovers an expired leased Worker Run to FAILED, syncs ONCE task, writes Evidence, and wakes SuperAgent review task', async () => {
    const store = new InMemoryStore<StoreContext>();
    const now = 1_765_000_000;
    const parentTaskId = generateTaskResourceId({ key: 'parent_superagent', createdAt: now - 300 });
    const parentRunId = generateRunResourceId({
      key: 'run_parent',
      parentKind: 'task',
      parentKey: 'parent_superagent',
      createdAt: now - 300,
    });

    const rootChain = createRootCausalChain({
      rootTriggerId: 'trig-watchdog-e2e',
      agentId: 'superagent',
      maxHops: 6,
    });
    const workerChain = advanceCausalChain(rootChain, 'worker-coder', {
      parentTaskId,
      parentRunId,
    });

    const { task, run } = await seedTaskAndRun({
      store,
      taskKey: 'zombie_worker',
      runKey: 'run_zombie_worker',
      now: now - 200,
      runStatus: RunStatus.RUNNING,
      leaseOwner: 'crashed-worker-pid-99',
      leaseExpiresAt: now - 10,
      heartbeatAt: now - 130,
      taskMetadata: {
        agentId: 'worker-coder',
        agentRole: 'worker',
        parentTaskId,
        parentRunId,
        notifyAgentId: 'superagent',
        causalChain: workerChain,
      },
      runMetadata: {
        agentId: 'worker-coder',
        agentRole: 'worker',
        parentTaskId,
        parentRunId,
        notifyAgentId: 'superagent',
        causalChain: workerChain,
      },
    });

    const wakeTaskService = new TaskService({
      store,
      executeRuns: false,
    });
    const superAgentHost = new SuperAgentHost({
      store,
      taskService: wakeTaskService,
      wakeInBackground: false,
    });

    const finishedEvents: RunFinishedEventData[] = [];
    const cancelledRunIds: string[] = [];
    const watchdog = new StaleRunWatchdog({
      store,
      onRunCancel: async (runId) => {
        cancelledRunIds.push(runId);
      },
      onRunFinished: async (event, ctx) => {
        finishedEvents.push(event);
        await superAgentHost.handleRunFinished(event, ctx);
      },
    });

    const recovered = await watchdog.sweep(aliceContext, { now });
    expect(recovered).toHaveLength(1);
    expect(recovered[0]).toEqual({
      runId: run.id,
      taskId: task.id,
      previousStatus: RunStatus.RUNNING,
      status: RunStatus.FAILED,
      reason: 'lease_expired',
      recoveredAt: now,
      error: WATCHDOG_LEASE_EXPIRED_ERROR,
    });

    // Run state updated & lease cleared.
    const recoveredRun = await store.loadRun(run.id, aliceContext);
    expect(recoveredRun.status).toBe(RunStatus.FAILED);
    expect(recoveredRun.completedAt).toBe(now);
    expect(recoveredRun.updatedAt).toBe(now);
    expect(recoveredRun.leaseOwner).toBeUndefined();
    expect(recoveredRun.leaseExpiresAt).toBeUndefined();
    expect(recoveredRun.error).toBe(WATCHDOG_LEASE_EXPIRED_ERROR);
    expect(recoveredRun.metadata?.watchdogRecovered).toBe(true);
    expect(recoveredRun.metadata?.watchdogRecoveredAt).toBe(now);

    // Audit RunStep appended.
    const steps = await store.loadRunSteps(run.id, aliceContext);
    expect(steps.some((step) => step.type === RunStepType.FAILED && step.data?.watchdogRecovered === true)).toBe(true);

    // ONCE task synced to FAILED.
    const recoveredTask = await store.loadTask(task.id, aliceContext);
    expect(recoveredTask.status).toBe(TaskStatus.FAILED);

    // onRunCancel + onRunFinished called.
    expect(cancelledRunIds).toEqual([run.id]);
    expect(finishedEvents).toHaveLength(1);
    expect(finishedEvents[0]).toMatchObject({
      runId: run.id,
      taskId: task.id,
      status: RunStatus.FAILED,
      error: WATCHDOG_LEASE_EXPIRED_ERROR,
      notifyAgentId: 'superagent',
    });

    // SuperAgentHost wrote failure Evidence and spawned a SuperAgent review task.
    const evidences = await store.listEvidence(aliceContext);
    expect(evidences.some((ev) => ev.run === run.id && ev.outcome === 'failed')).toBe(true);

    const allTasks = await store.listTasks({}, aliceContext);
    const reviewTask = allTasks.find((candidate) => (
      candidate.id !== task.id
      && candidate.metadata?.agentId === 'superagent'
      && (candidate.metadata?.reverseWake as { sourceRunId?: string } | undefined)?.sourceRunId === run.id
    ));
    expect(reviewTask).toBeDefined();
    expect(reviewTask?.prompt).toContain(WATCHDOG_LEASE_EXPIRED_ERROR);
  });

  it('transitions an expired Run with cancelRequestedAt to CANCELLED and suppresses reverse wake for superseded tasks', async () => {
    const store = new InMemoryStore<StoreContext>();
    const now = 1_765_001_000;
    const parentTaskId = generateTaskResourceId({ key: 'parent_sup', createdAt: now - 300 });
    const rootChain = createRootCausalChain({
      rootTriggerId: 'trig-superseded',
      agentId: 'superagent',
      maxHops: 6,
    });
    const workerChain = advanceCausalChain(rootChain, 'worker-old', {
      parentTaskId,
    });

    const { task, run } = await seedTaskAndRun({
      store,
      taskKey: 'superseded_worker',
      runKey: 'run_superseded_worker',
      now: now - 200,
      runStatus: RunStatus.RUNNING,
      leaseOwner: 'worker-old',
      leaseExpiresAt: now - 5,
      cancelRequestedAt: now - 50,
      taskMetadata: {
        agentId: 'worker-old',
        agentRole: 'worker',
        parentTaskId,
        notifyAgentId: 'superagent',
        superseded: true,
        causalChain: workerChain,
      },
      runMetadata: {
        agentId: 'worker-old',
        agentRole: 'worker',
        parentTaskId,
        notifyAgentId: 'superagent',
        causalChain: workerChain,
      },
    });

    const wakeTaskService = new TaskService({ store, executeRuns: false });
    const superAgentHost = new SuperAgentHost({
      store,
      taskService: wakeTaskService,
      wakeInBackground: false,
    });

    const outcomes: Array<Awaited<ReturnType<SuperAgentHost['handleRunFinished']>>> = [];
    const watchdog = new StaleRunWatchdog({
      store,
      onRunFinished: async (event, ctx) => {
        outcomes.push(await superAgentHost.handleRunFinished(event, ctx));
      },
    });

    expect(run.status).toBe(RunStatus.RUNNING);
    expect(run.cancelRequestedAt).toBe(now - 50);

    const recovered = await watchdog.sweep(aliceContext, { now });
    expect(recovered).toHaveLength(1);
    expect(recovered[0]).toMatchObject({
      runId: run.id,
      status: RunStatus.CANCELLED,
      reason: 'lease_expired',
    });

    const loadedRun = await store.loadRun(run.id, aliceContext);
    expect(loadedRun.status).toBe(RunStatus.CANCELLED);
    expect(loadedRun.leaseOwner).toBeUndefined();
    expect(loadedRun.leaseExpiresAt).toBeUndefined();

    const loadedTask = await store.loadTask(task.id, aliceContext);
    expect(loadedTask.status).toBe(TaskStatus.CANCELLED);

    const steps = await store.loadRunSteps(run.id, aliceContext);
    expect(steps.some((step) => step.type === RunStepType.CANCELLED && step.data?.watchdogRecovered === true)).toBe(true);

    // SuperAgentHost suppressed reverse wake for the superseded/cancelled task!
    expect(outcomes).toHaveLength(1);
    expect(outcomes[0]).toMatchObject({
      woken: false,
      blocked: true,
      errorCode: 'SUPERSEDED_OR_CANCELLED_TASK',
    });
    expect(await store.listEvidence(aliceContext)).toEqual([]);
    expect((await store.listTasks({}, aliceContext)).length).toBe(1);
  });

  it('recovers unleased legacy running Runs past fallbackStaleTimeoutSeconds while sparing recent unleased Runs', async () => {
    const store = new InMemoryStore<StoreContext>();
    const now = 1_765_002_000;

    const { run: oldLegacyRun } = await seedTaskAndRun({
      store,
      taskKey: 'legacy_stale',
      runKey: 'run_legacy_stale',
      now: now - 700,
      runStatus: RunStatus.RUNNING,
      leaseOwner: undefined,
      leaseExpiresAt: undefined,
      heartbeatAt: undefined,
      updatedAt: now - 650,
    });

    const { run: recentLegacyRun } = await seedTaskAndRun({
      store,
      taskKey: 'legacy_recent',
      runKey: 'run_legacy_recent',
      now: now - 300,
      runStatus: RunStatus.RUNNING,
      leaseOwner: undefined,
      leaseExpiresAt: undefined,
      heartbeatAt: now - 100,
      updatedAt: now - 100,
    });

    const watchdog = new StaleRunWatchdog({
      store,
      fallbackStaleTimeoutSeconds: 600,
    });

    const recovered = await watchdog.sweep(aliceContext, { now });
    expect(recovered).toHaveLength(1);
    expect(recovered[0]).toMatchObject({
      runId: oldLegacyRun.id,
      status: RunStatus.FAILED,
      reason: 'unleased_timeout',
    });

    expect((await store.loadRun(oldLegacyRun.id, aliceContext)).status).toBe(RunStatus.FAILED);
    expect((await store.loadRun(recentLegacyRun.id, aliceContext)).status).toBe(RunStatus.RUNNING);
  });

  it('protects against concurrent TOCTOU races (lease renewed, run completed, or concurrent cancellation during save)', async () => {
    const store = new InMemoryStore<StoreContext>();
    const now = 1_765_003_000;

    const { run: renewedRun } = await seedTaskAndRun({
      store,
      taskKey: 'race_renewed',
      runKey: 'run_race_renewed',
      now: now - 200,
      runStatus: RunStatus.RUNNING,
      leaseOwner: 'worker-1',
      leaseExpiresAt: now - 5,
    });

    const { run: completedRun } = await seedTaskAndRun({
      store,
      taskKey: 'race_completed',
      runKey: 'run_race_completed',
      now: now - 200,
      runStatus: RunStatus.RUNNING,
      leaseOwner: 'worker-2',
      leaseExpiresAt: now - 5,
    });

    const { run: cancelMergeRun } = await seedTaskAndRun({
      store,
      taskKey: 'race_cancel_merge',
      runKey: 'run_race_cancel_merge',
      now: now - 200,
      runStatus: RunStatus.RUNNING,
      leaseOwner: 'worker-3',
      leaseExpiresAt: now - 5,
    });

    const originalLoadRun = store.loadRun.bind(store);
    const originalSaveRun = store.saveRun.bind(store);
    let injectedCancelDuringSave = false;

    vi.spyOn(store, 'loadRun').mockImplementation(async (id, ctx) => {
      if (id === renewedRun.id) {
        // Simulate worker renewing lease right between listRuns and loadRun.
        await store.renewRunLease({
          runId: renewedRun.id,
          leaseOwner: 'worker-1',
          leaseExpiresAt: now + 120,
          now,
        }, ctx);
      } else if (id === completedRun.id) {
        // Simulate worker completing run right between listRuns and loadRun.
        const current = await originalLoadRun(id, ctx);
        current.status = RunStatus.COMPLETED;
        current.completedAt = now;
        current.leaseOwner = undefined;
        current.leaseExpiresAt = undefined;
        await originalSaveRun(current, ctx);
      }
      return originalLoadRun(id, ctx);
    });

    vi.spyOn(store, 'saveRun').mockImplementation(async (run, ctx) => {
      if (run.id === cancelMergeRun.id && !injectedCancelDuringSave) {
        injectedCancelDuringSave = true;
        // Simulate concurrent cancellation committed right before watchdog's saveRun;
        // RunStateMerge will force committed status to 'cancelled' instead of 'failed'.
        const current = await originalLoadRun(cancelMergeRun.id, ctx);
        current.cancelRequestedAt = now - 1;
        current.status = RunStatus.CANCELLED;
        current.completedAt = now - 1;
        await originalSaveRun(current, ctx);
      }
      return originalSaveRun(run, ctx);
    });

    const onRunFinished = vi.fn();
    const watchdog = new StaleRunWatchdog({
      store,
      onRunFinished,
    });

    const recovered = await watchdog.sweep(aliceContext, { now });
    expect(recovered).toEqual([]);
    expect(onRunFinished).not.toHaveBeenCalled();

    expect((await originalLoadRun(renewedRun.id, aliceContext)).status).toBe(RunStatus.RUNNING);
    expect((await originalLoadRun(renewedRun.id, aliceContext)).leaseExpiresAt).toBe(now + 120);
    expect((await originalLoadRun(completedRun.id, aliceContext)).status).toBe(RunStatus.COMPLETED);
    expect((await originalLoadRun(cancelMergeRun.id, aliceContext)).status).toBe(RunStatus.CANCELLED);
  });

  it('enforces owner/tenant isolation and skips Runs whose task/run binding belongs to another WebID', async () => {
    const store = new InMemoryStore<StoreContext>();
    const now = 1_765_004_000;

    // Seed a run stored in Alice's bucket whose metadata/task binding points to Bob.
    const bobBinding = await createBinding(store, bobContext, 'bob-binding');
    const taskId = generateTaskResourceId({ key: 'cross_tenant', createdAt: now - 300 });
    const threadId = 'task/cross_tenant/index.ttl#this';
    await store.saveTask({
      id: taskId,
      prompt: 'Bob task',
      thread: threadId,
      workspace: WORKSPACE_REF,
      runner: 'pi:pi',
      status: TaskStatus.ACTIVE,
      triggerKind: TaskTriggerKind.ONCE,
      authBinding: bobBinding,
      metadata: { authBinding: bobBinding },
      createdAt: now - 300,
      updatedAt: now - 300,
    }, aliceContext);

    const runId = generateRunResourceId({
      key: 'run_cross_tenant',
      parentKind: 'task',
      parentKey: 'cross_tenant',
      createdAt: now - 300,
    });
    await store.saveRun({
      id: runId,
      task: taskId,
      thread: threadId,
      workspace: WORKSPACE_REF,
      status: RunStatus.RUNNING,
      runner: 'pi:pi',
      leaseOwner: 'bob-worker',
      leaseExpiresAt: now - 10,
      metadata: { authBinding: bobBinding },
      createdAt: now - 300,
      startedAt: now - 300,
      updatedAt: now - 300,
    }, aliceContext);

    const onRunFinished = vi.fn();
    const watchdog = new StaleRunWatchdog({ store, onRunFinished });
    const recovered = await watchdog.sweep(aliceContext, { now });

    expect(recovered).toEqual([]);
    expect(onRunFinished).not.toHaveBeenCalled();
    expect((await store.loadRun(runId, aliceContext)).status).toBe(RunStatus.RUNNING);
  });

  it('TaskMaterializer sets lease on start, renews heartbeats during long execution (preventing false watchdog sweep), and clears lease on finish', async () => {
    const store = new InMemoryStore<StoreContext>();
    const authBinding = await createBinding(store);

    let releaseRun!: () => void;
    const runGate = new Promise<void>((resolve) => {
      releaseRun = resolve;
    });

    const renewSpy = vi.spyOn(store, 'renewRunLease');
    let observedRunId = '';
    const observedDuringRun: Array<{
      leaseOwner?: string;
      leaseExpiresAt?: number;
      heartbeatAt?: number;
    }> = [];

    const executionBackend: RunExecutionBackend = {
      async *start(input: RunExecutionInput): AsyncIterable<AgentRuntimeEvent> {
        observedRunId = input.runId;
        const started = await store.loadRun(input.runId, aliceContext);
        observedDuringRun.push({
          leaseOwner: started.leaseOwner,
          leaseExpiresAt: started.leaseExpiresAt,
          heartbeatAt: started.heartbeatAt,
        });
        await runGate;
        yield { type: 'text', text: 'Long task completed cleanly.' };
      },
    };

    const materializer = new TaskMaterializer({
      store,
      executionBackend,
      leaseOwner: 'test-materializer-owner',
      leaseDurationSeconds: 60,
      heartbeatIntervalMs: 25,
    });

    const taskId = generateTaskResourceId({ key: 'long_running', createdAt: nowTimestamp() });
    const task: TaskRecordData = {
      id: taskId,
      title: 'Long running worker',
      prompt: 'Do slow work',
      thread: 'task/long_running/index.ttl#this',
      workspace: WORKSPACE_REF,
      runner: 'pi:pi',
      status: TaskStatus.ACTIVE,
      triggerKind: TaskTriggerKind.ONCE,
      authBinding,
      createdAt: nowTimestamp(),
      updatedAt: nowTimestamp(),
    };
    await store.saveTask(task, aliceContext);

    const materializePromise = materializer.materialize({
      task,
      context: aliceContext,
      trigger: { kind: 'once' },
    });

    // Wait for at least two heartbeat ticks while the run is in progress.
    await vi.waitFor(() => {
      expect(renewSpy.mock.calls.length).toBeGreaterThanOrEqual(2);
    }, { timeout: 2000 });

    // Watchdog sweep during active execution must NOT recover this healthy run.
    const watchdog = new StaleRunWatchdog({ store });
    const midRunRecovered = await watchdog.sweep(aliceContext);
    expect(midRunRecovered).toEqual([]);

    const midRun = await store.loadRun(observedRunId, aliceContext);
    expect(midRun.status).toBe(RunStatus.RUNNING);
    expect(midRun.leaseOwner).toBe('test-materializer-owner');
    expect(midRun.leaseExpiresAt).toBeGreaterThan(nowTimestamp());

    // Release execution so run completes normally.
    releaseRun();
    const materialized = await materializePromise;

    expect(observedDuringRun[0]).toMatchObject({
      leaseOwner: 'test-materializer-owner',
    });
    expect(observedDuringRun[0].leaseExpiresAt).toBeTypeOf('number');
    expect(observedDuringRun[0].heartbeatAt).toBeTypeOf('number');

    const finalRun = await store.loadRun(materialized.run.id, aliceContext);
    expect(finalRun.status).toBe(RunStatus.COMPLETED);
    expect(finalRun.leaseOwner).toBeUndefined();
    expect(finalRun.leaseExpiresAt).toBeUndefined();
    expect(finalRun.heartbeatAt).toBeTypeOf('number');

    // Verify heartbeat timer was cleared (no further renewals after completion).
    const renewCountAtCompletion = renewSpy.mock.calls.length;
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(renewSpy.mock.calls.length).toBe(renewCountAtCompletion);
  });

  it('TaskMaterializer swallows transient heartbeat errors and supports stores without renewRunLease', async () => {
    const baseStore = new InMemoryStore<StoreContext>();
    const authBinding = await createBinding(baseStore);

    // Strip renewRunLease to exercise the loadRun + saveRun fallback path.
    const storeWithoutRenew = Object.create(baseStore) as InMemoryStore<StoreContext>;
    (storeWithoutRenew as { renewRunLease?: unknown }).renewRunLease = undefined;

    let loadAttempts = 0;
    const originalLoadRun = baseStore.loadRun.bind(baseStore);
    storeWithoutRenew.loadRun = async (id, ctx) => {
      loadAttempts += 1;
      if (loadAttempts === 2) {
        throw new Error('transient network hiccup during heartbeat');
      }
      return originalLoadRun(id, ctx);
    };

    let releaseRun!: () => void;
    const runGate = new Promise<void>((resolve) => {
      releaseRun = resolve;
    });

    const executionBackend: RunExecutionBackend = {
      async *start(): AsyncIterable<AgentRuntimeEvent> {
        await runGate;
        yield { type: 'text', text: 'Completed despite transient heartbeat error.' };
      },
    };

    const materializer = new TaskMaterializer({
      store: storeWithoutRenew,
      executionBackend,
      leaseOwner: 'fallback-owner',
      leaseDurationSeconds: 60,
      heartbeatIntervalMs: 20,
    });

    const task: TaskRecordData = {
      id: generateTaskResourceId({ key: 'fallback_hb', createdAt: nowTimestamp() }),
      prompt: 'Fallback heartbeat test',
      thread: 'task/fallback_hb/index.ttl#this',
      workspace: WORKSPACE_REF,
      runner: 'pi:pi',
      status: TaskStatus.ACTIVE,
      triggerKind: TaskTriggerKind.ONCE,
      authBinding,
      createdAt: nowTimestamp(),
      updatedAt: nowTimestamp(),
    };
    await baseStore.saveTask(task, aliceContext);

    const runPromise = materializer.materialize({
      task,
      context: aliceContext,
      trigger: { kind: 'once' },
    });

    await vi.waitFor(() => {
      expect(loadAttempts).toBeGreaterThanOrEqual(3);
    }, { timeout: 2000 });

    releaseRun();
    const result = await runPromise;
    expect(result.run.status).toBe(RunStatus.COMPLETED);
    expect(result.run.leaseOwner).toBeUndefined();
    expect(result.run.leaseExpiresAt).toBeUndefined();
  });

  it('InngestTaskScheduler invokes sweepStaleRuns during materializeDueTasks / cron and isolates per-context errors', async () => {
    const store = new InMemoryStore<StoreContext>();
    const now = 1_765_005_000;
    const { run: bobStaleRun } = await seedTaskAndRun({
      store,
      context: bobContext,
      taskKey: 'bob_stale',
      runKey: 'run_bob_stale',
      now: now - 300,
      runStatus: RunStatus.RUNNING,
      leaseOwner: 'bob-crashed',
      leaseExpiresAt: now - 10,
    });

    const inngestClient = new RecordingInngestClient();
    const backend = new InngestRunExecutionBackend({
      client: inngestClient as any,
      durableDelivery: false,
      executeInline: true,
    });
    const taskService = new TaskService({
      store,
      executionBackend: backend,
      executeRuns: false,
    });

    const watchdog = new StaleRunWatchdog({ store });
    const sweptContexts: string[] = [];

    const scheduler = new InngestTaskScheduler<StoreContext>({
      backend,
      taskService,
      getContexts: () => [aliceContext, bobContext],
      sweepStaleRuns: async (ctx, options) => {
        const userId = typeof ctx.userId === 'string' ? ctx.userId : 'unknown';
        sweptContexts.push(userId);
        if (userId === ALICE_WEB_ID) {
          throw new Error('simulated Alice Pod unavailable');
        }
        return watchdog.sweep(ctx, options);
      },
      durableDelivery: false,
      executeInline: true,
    });

    // Trigger the scheduled 1-minute cron handler directly (with no event payload, iterating getContexts).
    const cronHandler = (scheduler.materializeDueRunsFunction as unknown as {
      handler: (ctx: {
        event?: { data?: { now?: number } };
        step: { run<T>(id: string, fn: () => Promise<T> | T): Promise<T> };
      }) => Promise<unknown>;
    }).handler;

    const stepIds: string[] = [];
    await cronHandler({
      event: { data: { now } },
      step: {
        run: async <T>(id: string, fn: () => Promise<T> | T): Promise<T> => {
          stepIds.push(id);
          return fn();
        },
      },
    });

    expect(stepIds).toEqual(['materialize-due-tasks', 'sweep-stale-runs']);
    expect(sweptContexts).toEqual([ALICE_WEB_ID, BOB_WEB_ID]);

    // Despite Alice failing, Bob's stale run was cleanly recovered!
    const loadedBobRun = await store.loadRun(bobStaleRun.id, bobContext);
    expect(loadedBobRun.status).toBe(RunStatus.FAILED);
    expect(loadedBobRun.metadata?.watchdogRecovered).toBe(true);

    // Direct scheduler.sweepStaleRuns also works for an individual context.
    const { run: bobStaleRun2 } = await seedTaskAndRun({
      store,
      context: bobContext,
      taskKey: 'bob_stale_2',
      runKey: 'run_bob_stale_2',
      now: now - 300,
      runStatus: RunStatus.RUNNING,
      leaseOwner: 'bob-crashed-2',
      leaseExpiresAt: now - 10,
    });
    const directRecovered = await scheduler.sweepStaleRuns(bobContext, { now });
    expect(directRecovered).toHaveLength(1);
    expect(directRecovered[0].runId).toBe(bobStaleRun2.id);

    // And scheduler.materializeDueTasks invokes sweep-stale-runs inline too.
    const { run: bobStaleRun3 } = await seedTaskAndRun({
      store,
      context: bobContext,
      taskKey: 'bob_stale_3',
      runKey: 'run_bob_stale_3',
      now: now - 300,
      runStatus: RunStatus.RUNNING,
      leaseOwner: 'bob-crashed-3',
      leaseExpiresAt: now - 10,
    });
    await scheduler.materializeDueTasks(bobContext, { now });
    expect((await store.loadRun(bobStaleRun3.id, bobContext)).status).toBe(RunStatus.FAILED);
  });
});
