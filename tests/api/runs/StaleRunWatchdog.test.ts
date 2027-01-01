import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { Parser } from 'n3';
import { drizzle } from '@undefineds.co/drizzle-solid';
import { sessionResource } from '@undefineds.co/models';
import { PodChatKitStore } from '../../../src/api/chatkit/pod-store';
import { InMemoryStore, type StoreContext } from '../../../src/api/chatkit/store';
import { nowTimestamp } from '../../../src/api/chatkit/types';
import { mergeScheduledRunContexts } from '../../../src/api/container/common';
import { registerInProcessStaleRunWatchdog } from '../../../src/api/container/routes';
import type { AgentRuntimeEvent } from '../../../src/api/runs/AgentRuntimeTypes';
import {
  advanceCausalChain,
  createRootCausalChain,
} from '../../../src/api/runs/CausalChain';
import { InlineRunExecutionBackend } from '../../../src/api/runs/InlineRunExecutionBackend';
import { RunAuthContextRegistry } from '../../../src/api/runs/RunAuthContextRegistry';
import type {
  RunExecutionBackend,
  RunExecutionInput,
  RunFinishedEventData,
} from '../../../src/api/runs/RunExecutionBackend';
import {
  StaleRunWatchdog,
  startInProcessStaleRunWatchdog,
  WATCHDOG_LEASE_EXPIRED_ERROR,
} from '../../../src/api/runs/StaleRunWatchdog';
import { SuperAgentHost } from '../../../src/api/runs/SuperAgentHost';
import { Run, RunStatus, XpodRunStepType as RunStepType } from '../../../src/api/runs/schema';
import {
  generateRunResourceId,
  hasActiveRunLease,
  type RunRecordData,
} from '../../../src/api/runs/store';
import { InngestTaskScheduler } from '../../../src/api/tasks/InngestTaskScheduler';
import { TaskAuthBindingService } from '../../../src/api/tasks/TaskAuthBinding';
import {
  getTaskCredentialDatabase,
  resetTaskCredentialDatabases,
} from '../../../src/api/tasks/TaskCredentialDatabase';
import { TaskCredentialStore } from '../../../src/api/tasks/TaskCredentialStore';
import { TaskMaterializer } from '../../../src/api/tasks/TaskMaterializer';
import { TaskService } from '../../../src/api/tasks/TaskService';
import { TaskStatus, TaskTriggerKind } from '../../../src/api/tasks/schema';
import { generateTaskResourceId, type TaskRecordData } from '../../../src/api/tasks/store';
import { DeploymentRootKeyProvider, SecretCellVault } from '../../../src/security/secret-cell';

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

  it('protects against concurrent TOCTOU races between loadTask and atomic recoverStaleRun CAS (completed, waiting_input, renewRunLease, cancelRequestedAt)', async () => {
    const store = new InMemoryStore<StoreContext>();
    const now = 1_765_003_000;

    const { task: completedTask, run: completedRun } = await seedTaskAndRun({
      store,
      taskKey: 'race_completed',
      runKey: 'run_race_completed',
      now: now - 200,
      runStatus: RunStatus.RUNNING,
      leaseOwner: 'worker-1',
      leaseExpiresAt: now - 5,
    });

    const { task: waitingTask, run: waitingRun } = await seedTaskAndRun({
      store,
      taskKey: 'race_waiting',
      runKey: 'run_race_waiting',
      now: now - 200,
      runStatus: RunStatus.RUNNING,
      leaseOwner: 'worker-2',
      leaseExpiresAt: now - 5,
    });

    const { task: renewedTask, run: renewedRun } = await seedTaskAndRun({
      store,
      taskKey: 'race_renewed',
      runKey: 'run_race_renewed',
      now: now - 200,
      runStatus: RunStatus.RUNNING,
      leaseOwner: 'worker-3',
      leaseExpiresAt: now - 5,
    });

    const { task: cancelledTask, run: cancelledRun } = await seedTaskAndRun({
      store,
      taskKey: 'race_cancel_requested',
      runKey: 'run_race_cancel_requested',
      now: now - 200,
      runStatus: RunStatus.RUNNING,
      leaseOwner: 'worker-4',
      leaseExpiresAt: now - 5,
      runMetadata: {
        approvalSessionKey: 'run_race_cancel_session',
      },
    });

    const savedApprovalSessions: Array<{ status: string }> = [];
    (store as { saveRunApprovalSession?: (session: { status: string }) => Promise<string> }).saveRunApprovalSession =
      async (session) => {
        savedApprovalSessions.push({ status: session.status });
        return 'https://pod.test/alice/.data/sessions.ttl#run_race_cancel_session';
      };

    const originalLoadTask = store.loadTask.bind(store);
    const injected = new Set<string>();
    vi.spyOn(store, 'loadTask').mockImplementation(async (taskId, ctx) => {
      const loaded = await originalLoadTask(taskId, ctx);
      if (injected.has(taskId)) {
        return loaded;
      }
      injected.add(taskId);
      if (taskId === completedTask.id) {
        // Worker completes concurrently right after watchdog reads the task, before recoverStaleRun CAS.
        const current = await store.loadRun(completedRun.id, ctx);
        current.status = RunStatus.COMPLETED;
        current.completedAt = now;
        current.leaseOwner = undefined;
        current.leaseExpiresAt = undefined;
        await store.saveRun(current, ctx);
      } else if (taskId === waitingTask.id) {
        // Worker pauses for client tool approval right before recoverStaleRun CAS.
        const current = await store.loadRun(waitingRun.id, ctx);
        current.status = RunStatus.WAITING_INPUT;
        current.leaseOwner = undefined;
        current.leaseExpiresAt = undefined;
        await store.saveRun(current, ctx);
      } else if (taskId === renewedTask.id) {
        // Worker renews lease right before recoverStaleRun CAS.
        await store.renewRunLease({
          runId: renewedRun.id,
          leaseOwner: 'worker-3',
          leaseExpiresAt: now + 120,
          now,
        }, ctx);
      } else if (taskId === cancelledTask.id) {
        // Concurrent cancelRun() sets cancelRequestedAt on the running Run right before recoverStaleRun CAS.
        const current = await store.loadRun(cancelledRun.id, ctx);
        current.cancelRequestedAt = now - 2;
        await store.saveRun(current, ctx);
      }
      return loaded;
    });

    const finishedEvents: RunFinishedEventData[] = [];
    const cancelledRunIds: string[] = [];
    const watchdog = new StaleRunWatchdog({
      store,
      onRunCancel: async (runId) => {
        cancelledRunIds.push(runId);
      },
      onRunFinished: async (event) => {
        finishedEvents.push(event);
      },
    });

    const recovered = await watchdog.sweep(aliceContext, { now });

    // Only the still-expired running run with concurrent cancelRequestedAt was recovered — atomically as CANCELLED!
    expect(recovered).toHaveLength(1);
    expect(recovered[0]).toMatchObject({
      runId: cancelledRun.id,
      taskId: cancelledTask.id,
      status: RunStatus.CANCELLED,
      reason: 'lease_expired',
    });

    // Completed, waiting_input, and renewed runs were NOT overwritten and emitted zero bogus events.
    expect((await store.loadRun(completedRun.id, aliceContext)).status).toBe(RunStatus.COMPLETED);
    expect((await originalLoadTask(completedTask.id, aliceContext)).status).toBe(TaskStatus.ACTIVE);

    expect((await store.loadRun(waitingRun.id, aliceContext)).status).toBe(RunStatus.WAITING_INPUT);
    expect((await originalLoadTask(waitingTask.id, aliceContext)).status).toBe(TaskStatus.ACTIVE);

    const freshRenewed = await store.loadRun(renewedRun.id, aliceContext);
    expect(freshRenewed.status).toBe(RunStatus.RUNNING);
    expect(freshRenewed.leaseExpiresAt).toBe(now + 120);
    expect((await originalLoadTask(renewedTask.id, aliceContext)).status).toBe(TaskStatus.ACTIVE);

    // The concurrently-cancelled stale run completed ALL post-recovery actions cleanly.
    const finalCancelledRun = await store.loadRun(cancelledRun.id, aliceContext);
    expect(finalCancelledRun.status).toBe(RunStatus.CANCELLED);
    expect(finalCancelledRun.leaseOwner).toBeUndefined();
    expect(finalCancelledRun.leaseExpiresAt).toBeUndefined();
    expect(finalCancelledRun.metadata?.watchdogRecovered).toBe(true);

    const steps = await store.loadRunSteps(cancelledRun.id, aliceContext);
    expect(steps.some((step) => step.type === RunStepType.CANCELLED && step.data?.watchdogRecovered === true)).toBe(true);
    expect(savedApprovalSessions).toEqual([{ status: 'completed' }]);
    expect((await originalLoadTask(cancelledTask.id, aliceContext)).status).toBe(TaskStatus.CANCELLED);
    expect(cancelledRunIds).toEqual([cancelledRun.id]);
    expect(finishedEvents).toHaveLength(1);
    expect(finishedEvents[0]).toMatchObject({
      runId: cancelledRun.id,
      status: RunStatus.CANCELLED,
    });
  });

  it('PodChatKitStore.recoverStaleRun enforces strong ETag If-Match CAS across concurrent completed, renewRunLease, and cancelRequestedAt races', async () => {
    const pod = 'https://pod.test/alice/';
    const runId = 'task/watchdog_pod/2026/12/05/runs.ttl#run_pod_1';
    const iri = `${pod}.data/${runId}`;
    const documentUrl = iri.split('#')[0];
    const statusPredicate = Run.columns.status.options.predicate!;
    const leaseOwnerPredicate = Run.columns.leaseOwner.options.predicate!;
    const leaseExpiresAtPredicate = Run.columns.leaseExpiresAt.options.predicate!;
    const cancelPredicate = Run.columns.cancelRequestedAt.options.predicate!;
    const updatedPredicate = Run.columns.updatedAt.options.predicate!;
    const createdPredicate = Run.columns.createdAt.options.predicate!;
    const errorPredicate = Run.columns.error.options.predicate!;

    const now = 1_765_010_000;
    const expiredIso = new Date((now - 15) * 1000).toISOString();
    const createdIso = new Date((now - 200) * 1000).toISOString();

    const makeBaseRun = (): RunRecordData => ({
      id: runId,
      thread: `${pod}.data/task/watchdog_pod/index.ttl#thread`,
      workspace: `${pod}work/`,
      runner: 'pi:pi',
      status: RunStatus.RUNNING,
      leaseOwner: 'worker-pod',
      leaseExpiresAt: now - 15,
      heartbeatAt: now - 135,
      createdAt: now - 200,
      startedAt: now - 200,
      updatedAt: now - 135,
      metadata: { label: 'pod-test' },
    });

    const seedDoc = () => `
<${iri}> a <${Run.config.type}>;
  <${statusPredicate}> "running";
  <${leaseOwnerPredicate}> "worker-pod";
  <${leaseExpiresAtPredicate}> "${expiredIso}"^^<http://www.w3.org/2001/XMLSchema#dateTime>;
  <${createdPredicate}> "${createdIso}"^^<http://www.w3.org/2001/XMLSchema#dateTime>;
  <${updatedPredicate}> "${createdIso}"^^<http://www.w3.org/2001/XMLSchema#dateTime>;
  <urn:untouched> "preserve-pod-field".
<${documentUrl}#sibling> a <${Run.config.type}>; <${statusPredicate}> "queued".
`;

    const createDeferred = () => {
      let resolve!: () => void;
      const promise = new Promise<void>((done) => {
        resolve = done;
      });
      return { promise, resolve };
    };

    const createDocServer = (initial: string) => {
      let body = initial;
      let version = 1;
      let conflicts = 0;
      const reached = createDeferred();
      const release = createDeferred();
      const makeFetch = (pauseFirstRead = false): typeof fetch => {
        let first = true;
        return vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
          if (init?.method === 'PUT') {
            if (new Headers(init.headers).get('if-match') !== `"${version}"`) {
              conflicts += 1;
              return new Response('', { status: 412 });
            }
            body = String(init.body);
            version += 1;
            return new Response(null, { status: 204 });
          }
          const snapshot = body;
          const etag = `"${version}"`;
          if (first && pauseFirstRead) {
            first = false;
            reached.resolve();
            await release.promise;
          }
          return new Response(snapshot, { headers: { 'content-type': 'text/turtle', etag } });
        }) as typeof fetch;
      };
      return {
        makeFetch,
        reached,
        release,
        values(subject: string, predicate: string) {
          return new Parser({ baseIRI: documentUrl })
            .parse(body)
            .filter((quad) => quad.subject.value === subject && quad.predicate.value === predicate)
            .map((quad) => quad.object.value);
        },
        get conflicts() {
          return conflicts;
        },
      };
    };

    const makeClient = (authenticatedFetch: typeof fetch, existing: RunRecordData = makeBaseRun()) => {
      const db = drizzle(
        { fetch: authenticatedFetch, info: { webId: ALICE_WEB_ID, isLoggedIn: true } } as never,
        { schema: { run: Run, session: sessionResource } },
      );
      vi.spyOn(db, 'findById').mockResolvedValue({
        ...existing,
        createdAt: new Date(existing.createdAt * 1000).toISOString(),
        startedAt: existing.startedAt ? new Date(existing.startedAt * 1000).toISOString() : null,
        updatedAt: new Date(existing.updatedAt * 1000).toISOString(),
        leaseExpiresAt: existing.leaseExpiresAt ? new Date(existing.leaseExpiresAt * 1000).toISOString() : null,
        heartbeatAt: existing.heartbeatAt ? new Date(existing.heartbeatAt * 1000).toISOString() : null,
      } as never);
      const context: StoreContext = {
        userId: ALICE_WEB_ID,
        auth: { type: 'solid', webId: ALICE_WEB_ID },
        _cachedDb: db,
        _cachedFetch: authenticatedFetch,
        _cachedPodBaseUrl: pod,
      };
      return { store: new PodChatKitStore({}), context };
    };

    // 1. Concurrent completion wins before watchdog PUT -> 412 retry returns undefined and preserves 'completed'.
    {
      const server = createDocServer(seedDoc());
      const watchdogClient = makeClient(server.makeFetch(true));
      const workerClient = makeClient(server.makeFetch());
      const pending = watchdogClient.store.recoverStaleRun({
        runId,
        now,
        fallbackStaleTimeoutSeconds: 600,
        errorMessage: WATCHDOG_LEASE_EXPIRED_ERROR,
      }, watchdogClient.context);
      await server.reached.promise;
      await workerClient.store.saveRun({
        ...makeBaseRun(),
        status: RunStatus.COMPLETED,
        completedAt: now,
        leaseOwner: undefined,
        leaseExpiresAt: undefined,
      }, workerClient.context);
      server.release.resolve();
      expect(await pending).toBeUndefined();
      expect(server.conflicts).toBe(1);
      expect(server.values(iri, statusPredicate)).toEqual(['completed']);
    }

    // 2. Concurrent renewRunLease wins before watchdog PUT -> 412 retry returns undefined and preserves renewed lease.
    {
      const server = createDocServer(seedDoc());
      const watchdogClient = makeClient(server.makeFetch(true));
      const workerClient = makeClient(server.makeFetch());
      const pending = watchdogClient.store.recoverStaleRun({
        runId,
        now,
        fallbackStaleTimeoutSeconds: 600,
        errorMessage: WATCHDOG_LEASE_EXPIRED_ERROR,
      }, watchdogClient.context);
      await server.reached.promise;
      const renewed = await workerClient.store.renewRunLease({
        runId,
        leaseOwner: 'worker-pod',
        leaseExpiresAt: now + 120,
        now,
      }, workerClient.context);
      expect(renewed?.leaseExpiresAt).toBe(now + 120);
      server.release.resolve();
      expect(await pending).toBeUndefined();
      expect(server.conflicts).toBe(1);
      expect(server.values(iri, statusPredicate)).toEqual(['running']);
      expect(server.values(iri, leaseExpiresAtPredicate)).toEqual([new Date((now + 120) * 1000).toISOString()]);
    }

    // 3. Concurrent cancelRequestedAt on running Run wins ETag before watchdog PUT -> 412 retry transitions atomically to CANCELLED.
    {
      const server = createDocServer(seedDoc());
      const watchdogClient = makeClient(server.makeFetch(true));
      const cancellerClient = makeClient(server.makeFetch());
      const pending = watchdogClient.store.recoverStaleRun({
        runId,
        now,
        fallbackStaleTimeoutSeconds: 600,
        errorMessage: WATCHDOG_LEASE_EXPIRED_ERROR,
      }, watchdogClient.context);
      await server.reached.promise;
      await cancellerClient.store.saveRun({
        ...makeBaseRun(),
        status: RunStatus.RUNNING,
        cancelRequestedAt: now - 1,
      }, cancellerClient.context);
      expect(server.values(iri, statusPredicate)).toEqual(['running']);
      server.release.resolve();
      const recovered = await pending;
      expect(recovered).toMatchObject({
        id: runId,
        status: RunStatus.CANCELLED,
        cancelRequestedAt: now - 1,
      });
      expect(recovered?.leaseOwner).toBeUndefined();
      expect(recovered?.leaseExpiresAt).toBeUndefined();
      expect(recovered?.metadata?.watchdogRecovered).toBe(true);
      expect(server.conflicts).toBe(1);
      expect(server.values(iri, statusPredicate)).toEqual(['cancelled']);
      expect(server.values(iri, cancelPredicate)).toEqual([new Date((now - 1) * 1000).toISOString()]);
      expect(server.values(iri, errorPredicate)).toEqual([]);
      expect(server.values(iri, leaseOwnerPredicate)).toEqual([]);
      expect(server.values(iri, 'urn:untouched')).toEqual(['preserve-pod-field']);
      expect(server.values(`${documentUrl}#sibling`, statusPredicate)).toEqual(['queued']);
    }

    // 4. Clean stale recovery on PodChatKitStore transitions to FAILED and clears lease.
    {
      const server = createDocServer(seedDoc());
      const watchdogClient = makeClient(server.makeFetch());
      const recovered = await watchdogClient.store.recoverStaleRun({
        runId,
        now,
        fallbackStaleTimeoutSeconds: 600,
        errorMessage: WATCHDOG_LEASE_EXPIRED_ERROR,
      }, watchdogClient.context);
      expect(recovered).toMatchObject({
        id: runId,
        status: RunStatus.FAILED,
        error: WATCHDOG_LEASE_EXPIRED_ERROR,
      });
      expect(recovered?.metadata?.watchdogRecovered).toBe(true);
      expect(server.values(iri, statusPredicate)).toEqual(['failed']);
      expect(server.values(iri, errorPredicate)).toEqual([WATCHDOG_LEASE_EXPIRED_ERROR]);
      expect(server.values(iri, leaseOwnerPredicate)).toEqual([]);
      expect(server.values(iri, leaseExpiresAtPredicate)).toEqual([]);
    }
  });

  it('does not loop when a SuperAgent self-run expires and recovers legitimate tasks whose assignedTo differs from owner WebID', async () => {
    const store = new InMemoryStore<StoreContext>();
    const now = 1_765_003_500;
    const parentTaskId = generateTaskResourceId({ key: 'parent_sa_self', createdAt: now - 400 });

    const { task: superAgentTask, run: superAgentRun } = await seedTaskAndRun({
      store,
      taskKey: 'sa_self_review',
      runKey: 'run_sa_self_review',
      now: now - 200,
      runStatus: RunStatus.RUNNING,
      leaseOwner: 'crashed-superagent',
      leaseExpiresAt: now - 10,
      taskMetadata: {
        agentId: 'superagent',
        agentRole: 'superagent',
        parentTaskId,
      },
      runMetadata: {
        agentId: 'superagent',
        agentRole: 'superagent',
        parentTaskId,
      },
    });

    const { task: assignedWorkerTask, run: assignedWorkerRun } = await seedTaskAndRun({
      store,
      taskKey: 'assigned_worker',
      runKey: 'run_assigned_worker',
      now: now - 200,
      runStatus: RunStatus.RUNNING,
      leaseOwner: 'crashed-worker',
      leaseExpiresAt: now - 10,
    });
    // Legitimate agent URI in assignedTo differs from owner WebID; authBinding.webId matches owner.
    assignedWorkerTask.assignedTo = 'http://pod.example/alice/agents/worker#me';
    await store.saveTask(assignedWorkerTask, aliceContext);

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

    const recovered = await watchdog.sweep(aliceContext, { now });
    expect(recovered.map((item) => item.runId).sort()).toEqual([superAgentRun.id, assignedWorkerRun.id].sort());

    // SuperAgent self-run failure did NOT loop (no review task spawned, no worker Evidence written).
    expect((await store.loadRun(superAgentRun.id, aliceContext)).status).toBe(RunStatus.FAILED);
    expect((await store.loadTask(superAgentTask.id, aliceContext)).status).toBe(TaskStatus.FAILED);
    expect(outcomes.every((outcome) => outcome.woken === false)).toBe(true);
    expect(await store.listEvidence(aliceContext)).toEqual([]);
    expect((await store.listTasks({}, aliceContext)).map((t) => t.id).sort()).toEqual(
      [superAgentTask.id, assignedWorkerTask.id].sort(),
    );

    // Legitimate worker task with agent assignedTo URI was NOT skipped.
    expect((await store.loadRun(assignedWorkerRun.id, aliceContext)).status).toBe(RunStatus.FAILED);
    expect((await store.loadTask(assignedWorkerTask.id, aliceContext)).status).toBe(TaskStatus.FAILED);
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

  it.each([true, false])('TaskMaterializer never falls back to whole-Run heartbeat writes (atomic renewal available: %s)', async atomicRenewal => {
    const store = new InMemoryStore<StoreContext>();
    const authBinding = await createBinding(store);
    const renew = vi.spyOn(store, 'renewRunLease');
    if (atomicRenewal) {
      renew.mockRejectedValueOnce(new Error('transient renewal failure'));
    } else {
      (store as { renewRunLease?: unknown }).renewRunLease = undefined;
    }
    let releaseRun!: () => void;
    const held = new Promise<void>(resolve => { releaseRun = resolve; });
    let started!: () => void;
    const entered = new Promise<void>(resolve => { started = resolve; });
    const materializer = new TaskMaterializer({
      store, leaseOwner: 'heartbeat-owner', leaseDurationSeconds: 60, heartbeatIntervalMs: 20,
      executionBackend: {
        async *start(): AsyncIterable<AgentRuntimeEvent> {
          started();
          await held;
          yield { type: 'text', text: 'Finished after heartbeat checks.' };
        },
      },
    });
    const task: TaskRecordData = {
      id: generateTaskResourceId({ key: 'conditional_heartbeat', createdAt: nowTimestamp() }),
      prompt: 'Check heartbeat ownership', thread: 'task/conditional_heartbeat/index.ttl#this',
      workspace: WORKSPACE_REF, runner: 'pi:pi', status: TaskStatus.ACTIVE,
      triggerKind: TaskTriggerKind.ONCE, authBinding, createdAt: nowTimestamp(), updatedAt: nowTimestamp(),
    };
    await store.saveTask(task, aliceContext);
    const save = vi.spyOn(store, 'saveRun');
    const pending = materializer.materialize({ task, context: aliceContext, trigger: { kind: 'once' } });
    await Promise.race([entered, pending.then(() => { throw new Error('Execution did not start'); })]);
    let writesDuringExecution = 0;
    try {
      save.mockClear();
      if (atomicRenewal) await vi.waitFor(() => expect(renew.mock.calls.length).toBeGreaterThanOrEqual(3));
      else await new Promise(resolve => setTimeout(resolve, 80));
      writesDuringExecution = save.mock.calls.length;
    } finally {
      releaseRun();
    }
    const result = await pending;
    expect(writesDuringExecution).toBe(0);
    expect(result.run.status).toBe(RunStatus.COMPLETED);
    expect(result.run.leaseOwner).toBeUndefined();
    if (atomicRenewal) {
      expect(renew.mock.results[0]).toMatchObject({ type: 'throw', value: new Error('transient renewal failure') });
      expect(renew.mock.results[1]).toMatchObject({ type: 'return', value: { leaseOwner: 'heartbeat-owner' } });
    }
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
    const backend = new InlineRunExecutionBackend({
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

  it('renews lease using the claimed run.leaseOwner during materializeClaimedLegacyRun and prevents StaleRunWatchdog false kill', async () => {
    const baseStore = new InMemoryStore<StoreContext>();
    const renewCalls: Array<{ runId: string; leaseOwner: string; leaseExpiresAt: number; now: number }> = [];
    const scheduledFor = nowTimestamp();
    const authBinding = await new TaskAuthBindingService({ repository: baseStore }).createBinding(
      { id: 'binding-claimed-legacy' },
      aliceContext,
    );
    const { task } = await new TaskService({ store: baseStore, executeRuns: false }).createTask({
      title: 'Claimed legacy scheduled task',
      prompt: 'Run long scheduled job',
      workspace: WORKSPACE_REF,
      runner: 'pi:pi',
      triggerKind: TaskTriggerKind.INTERVAL,
      intervalSeconds: 3600,
      startAt: scheduledFor,
      authBinding,
    }, aliceContext);
    const claimedRunId = generateRunResourceId({
      key: 'run_claimed_legacy_1',
      parentKind: 'task',
      parentKey: task.id.split('#')[1] ?? 'task_claimed_legacy_1',
      createdAt: scheduledFor,
    });

    // Augment InMemoryStore with the atomic legacy-claim hooks used by materializeClaimedLegacyRun.
    const originalLoadItem = baseStore.loadItem.bind(baseStore);
    const store = Object.assign(baseStore, {
      async loadItem(thread: Parameters<typeof originalLoadItem>[0], itemId: string, ctx: StoreContext) {
        try {
          return await originalLoadItem(thread, itemId, ctx);
        } catch (error) {
          if (error instanceof Error && error.message.startsWith('Thread not found:')) {
            throw new Error(`Item not found: ${itemId}`);
          }
          throw error;
        }
      },
      async claimScheduledTaskOccurrence() {
        return { status: 'claimed' as const, runId: claimedRunId, owner: { kind: 'legacy' as const } };
      },
      async createQueuedRunIfAbsent(run: RunRecordData, ctx: StoreContext) {
        await baseStore.saveRun(run, ctx);
        return { outcome: 'created' as const, runId: run.id };
      },
      async claimRun(input: { runId: string; leaseOwner: string; leaseExpiresAt: number; now: number }, ctx: StoreContext) {
        const existing = await baseStore.loadRun(input.runId, ctx);
        existing.leaseOwner = input.leaseOwner;
        existing.leaseExpiresAt = input.leaseExpiresAt;
        existing.heartbeatAt = input.now;
        existing.updatedAt = input.now;
        await baseStore.saveRun(existing, ctx);
        return { ...existing };
      },
      async startClaimedRun(input: { runId: string; leaseOwner: string; now: number }, ctx: StoreContext) {
        const existing = await baseStore.loadRun(input.runId, ctx);
        if (existing.leaseOwner !== input.leaseOwner) return undefined;
        existing.status = RunStatus.RUNNING;
        existing.startedAt = input.now;
        existing.updatedAt = input.now;
        await baseStore.saveRun(existing, ctx);
        return { ...existing };
      },
      async renewRunLease(input: { runId: string; leaseOwner: string; leaseExpiresAt: number; now: number }, ctx: StoreContext) {
        renewCalls.push(input);
        const existing = await baseStore.loadRun(input.runId, ctx);
        if (existing.status !== RunStatus.RUNNING || existing.leaseOwner !== input.leaseOwner) {
          return undefined;
        }
        existing.heartbeatAt = input.now;
        existing.leaseExpiresAt = input.leaseExpiresAt;
        existing.updatedAt = input.now;
        await baseStore.saveRun(existing, ctx);
        return { ...existing };
      },
    });

    let releaseRun!: () => void;
    const holdRun = new Promise<void>((resolve) => { releaseRun = resolve; });
    let runEntered!: () => void;
    const enteredPromise = new Promise<void>((resolve) => { runEntered = resolve; });

    const materializer = new TaskMaterializer<StoreContext>({
      store,
      leaseOwner: 'materializer-default-owner',
      leaseDurationSeconds: 10,
      heartbeatIntervalMs: 40,
      executionBackend: {
        async *start(): AsyncIterable<AgentRuntimeEvent> {
          runEntered();
          await holdRun;
          yield { type: 'text', text: 'claimed legacy run finished cleanly' };
        },
      },
    });

    const watchdog = new StaleRunWatchdog({ store });

    const runPromise = materializer.materializeScheduled({
      task,
      context: aliceContext,
      schedule: 'interval',
      scheduledFor,
    });

    await Promise.race([
      enteredPromise,
      runPromise.then((res) => {
        throw new Error(`materializeScheduled returned before execution started: status=${res.run.status}`);
      }),
    ]);
    await vi.waitFor(() => expect(renewCalls.length).toBeGreaterThanOrEqual(2), { timeout: 2_000 });

    const inFlight = await store.loadRun(claimedRunId, aliceContext);
    expect(inFlight.status).toBe(RunStatus.RUNNING);
    // The claimed leaseOwner is a per-claim UUID (NOT materializer-default-owner),
    // and renewRunLease MUST have used that exact claimed leaseOwner!
    expect(inFlight.leaseOwner).toBeDefined();
    expect(inFlight.leaseOwner).not.toBe('materializer-default-owner');
    for (const call of renewCalls) {
      expect(call.leaseOwner).toBe(inFlight.leaseOwner);
    }
    expect(hasActiveRunLease(inFlight, nowTimestamp())).toBe(true);

    // Watchdog sweep while the run is actively renewing MUST NOT kill it!
    const swept = await watchdog.sweep(aliceContext, { now: nowTimestamp() });
    expect(swept).toEqual([]);

    releaseRun();
    const finished = await runPromise;
    expect(finished.run.status).toBe(RunStatus.COMPLETED);
  });

  it('recovers a pre-restart zombie Worker Run after cold restart with empty RunAuthContextRegistry using persisted TaskCredentialStore and wakes SuperAgentHost', async () => {
    const tempDir = await mkdtemp(path.join(tmpdir(), 'xpod-watchdog-cold-restart-'));
    try {
      const store = new InMemoryStore<StoreContext>();
      const now = 1_765_020_000;
      const parentTaskId = generateTaskResourceId({ key: 'parent_cold_restart', createdAt: now - 400 });
      const parentRunId = generateRunResourceId({
        key: 'run_parent_cold_restart',
        parentKind: 'task',
        parentKey: 'parent_cold_restart',
        createdAt: now - 400,
      });

      const rootChain = createRootCausalChain({
        rootTriggerId: 'trig-cold-restart',
        agentId: 'superagent',
        maxHops: 6,
      });
      const workerChain = advanceCausalChain(rootChain, 'worker-coder', {
        parentTaskId,
        parentRunId,
      });

      const { task, run } = await seedTaskAndRun({
        store,
        context: aliceContext,
        taskKey: 'cold_restart_zombie',
        runKey: 'run_cold_restart_zombie',
        now: now - 300,
        runStatus: RunStatus.RUNNING,
        leaseOwner: 'pre-restart-worker-pid-1',
        leaseExpiresAt: now - 30,
        heartbeatAt: now - 150,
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

      const vault = new SecretCellVault({
        rootKeys: new DeploymentRootKeyProvider({
          activeKeyId: 'k1',
          keys: { k1: Buffer.alloc(32, 3) },
        }),
      });
      const dbUrl = `sqlite:${path.join(tempDir, 'tasks.sqlite')}`;
      const preRestartCredStore = new TaskCredentialStore({
        database: getTaskCredentialDatabase(dbUrl),
        vault,
      });
      const granted = await preRestartCredStore.grant({
        ownerWebId: ALICE_WEB_ID,
        issuer: 'https://pod.test/',
        clientId: 'alice-client',
        clientSecret: 'alice-secret',
        status: 'active',
      });

      // Simulate a cold API restart: fresh DB handle + completely empty RunAuthContextRegistry!
      resetTaskCredentialDatabases();
      const postRestartCredStore = new TaskCredentialStore({
        database: getTaskCredentialDatabase(dbUrl),
        vault,
      });
      const runAuthContextRegistry = new RunAuthContextRegistry<StoreContext>();
      expect(runAuthContextRegistry.list()).toEqual([]);

      const taskAuthBindingService = new TaskAuthBindingService<StoreContext>({
        repository: store,
        taskCredentialStore: postRestartCredStore,
        taskCredentialIssuer: 'https://pod.test/',
      });

      const wakeTaskService = new TaskService({ store, executeRuns: false });
      const superAgentHost = new SuperAgentHost({
        store,
        taskService: wakeTaskService,
        wakeInBackground: false,
      });
      const handleRunFinishedSpy = vi.spyOn(superAgentHost, 'handleRunFinished');

      const inngestClient = new RecordingInngestClient();
      const backend = new InlineRunExecutionBackend({
        client: inngestClient as any,
        durableDelivery: false,
        executeInline: true,
        onRunFinished: async (event, ctx) => {
          await superAgentHost.handleRunFinished(event, ctx);
        },
      });

      const watchdog = new StaleRunWatchdog({
        store,
        onRunFinished: async (event, ctx) => {
          await backend.emitRunFinished(event, ctx);
        },
        onRunCancel: async (runId) => {
          await backend.emitRunCancel(runId);
        },
      });

      const scheduler = new InngestTaskScheduler<StoreContext>({
        backend,
        taskService: wakeTaskService,
        getContexts: () => mergeScheduledRunContexts({
          runAuthContextRegistry,
          taskAuthBindingService,
        }),
        sweepStaleRuns: (ctx, options) => watchdog.sweep(ctx, options),
        durableDelivery: false,
        executeInline: true,
      });

      // Trigger cold-restart sweep with ZERO prior user requests since restart!
      const recovered = await scheduler.sweepAllStaleRuns({ now });
      expect(recovered).toHaveLength(1);
      expect(recovered[0]).toMatchObject({
        runId: run.id,
        taskId: task.id,
        status: RunStatus.FAILED,
        reason: 'lease_expired',
        error: WATCHDOG_LEASE_EXPIRED_ERROR,
      });

      // Pre-restart zombie Run transitioned to FAILED and ONCE task synced.
      const loadedRun = await store.loadRun(run.id, aliceContext);
      expect(loadedRun.status).toBe(RunStatus.FAILED);
      expect(loadedRun.metadata?.watchdogRecovered).toBe(true);
      expect((await store.loadTask(task.id, aliceContext)).status).toBe(TaskStatus.FAILED);

      // SuperAgentHost was woken with the reconstructed task-grant context and spawned a review task.
      expect(handleRunFinishedSpy).toHaveBeenCalledTimes(1);
      const evidences = await store.listEvidence(aliceContext);
      expect(evidences.some((ev) => ev.run === run.id && ev.outcome === 'failed')).toBe(true);
      const allTasks = await store.listTasks({}, aliceContext);
      expect(allTasks.some((candidate) => (
        candidate.id !== task.id
        && candidate.metadata?.agentId === 'superagent'
        && (candidate.metadata?.reverseWake as { sourceRunId?: string } | undefined)?.sourceRunId === run.id
      ))).toBe(true);

      // Background sweep used recordUsage: false, so lastUsedAt remains untouched.
      const [summary] = await postRestartCredStore.listForOwner(ALICE_WEB_ID);
      expect(summary?.credentialRef).toBe(granted.credentialRef);
      expect(summary?.lastUsedAt).toBeUndefined();
    } finally {
      resetTaskCredentialDatabases();
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it('mergeScheduledRunContexts deduplicates by (webId, podUrl), prefers persisted taskCredential, keeps multi-Pod scopes, and tolerates DB failure', async () => {
    const podA = 'https://pod-a.test/alice/';
    const podB = 'https://pod-b.test/alice/';
    const hotPodANoGrant: StoreContext = {
      userId: ALICE_WEB_ID,
      auth: { type: 'solid', webId: ALICE_WEB_ID, authorizedPodUrl: podA, clientId: 'hot-a' },
    };
    const hotPodB: StoreContext = {
      userId: ALICE_WEB_ID,
      auth: { type: 'solid', webId: ALICE_WEB_ID, authorizedPodUrl: podB, clientId: 'hot-b' },
    };
    const persistedPodAWithGrant: StoreContext = {
      userId: ALICE_WEB_ID,
      taskCredential: { credentialRef: 'taskcred_alice', version: 1 },
      auth: {
        type: 'solid',
        webId: ALICE_WEB_ID,
        authorizedPodUrl: podA,
        clientId: 'grant-a',
        taskCredential: { credentialRef: 'taskcred_alice', version: 1 },
      },
    };
    const persistedBob: StoreContext = {
      userId: BOB_WEB_ID,
      taskCredential: { credentialRef: 'taskcred_bob', version: 1 },
      auth: {
        type: 'solid',
        webId: BOB_WEB_ID,
        clientId: 'grant-bob',
        taskCredential: { credentialRef: 'taskcred_bob', version: 1 },
      },
    };

    const merged = await mergeScheduledRunContexts({
      runAuthContextRegistry: { list: () => [hotPodANoGrant, hotPodB] },
      taskAuthBindingService: {
        listActiveContexts: async () => [persistedPodAWithGrant, persistedBob],
      },
    });

    // Pod A replaced by persisted task-grant context; Pod B kept as distinct Pod; Bob added.
    expect(merged).toHaveLength(3);
    expect(merged).toContain(persistedPodAWithGrant);
    expect(merged).not.toContain(hotPodANoGrant);
    expect(merged).toContain(hotPodB);
    expect(merged).toContain(persistedBob);

    // DB failure in listActiveContexts does not break in-memory contexts.
    const fallbackOnly = await mergeScheduledRunContexts({
      runAuthContextRegistry: { list: () => [hotPodANoGrant] },
      taskAuthBindingService: {
        listActiveContexts: async () => {
          throw new Error('database unavailable');
        },
      },
    });
    expect(fallbackOnly).toEqual([hotPodANoGrant]);

    // Unscoped (webId, '') in registry + Pod-scoped [podA, podB] in persisted -> drops unscoped, returns ONLY [podA, podB].
    const hotUnscopedAlice: StoreContext = {
      userId: ALICE_WEB_ID,
      auth: { type: 'solid', webId: ALICE_WEB_ID, clientId: 'hot-unscoped' },
    };
    const persistedPodBWithGrant: StoreContext = {
      userId: ALICE_WEB_ID,
      taskCredential: { credentialRef: 'taskcred_alice', version: 1 },
      auth: {
        type: 'solid',
        webId: ALICE_WEB_ID,
        authorizedPodUrl: podB,
        clientId: 'grant-b',
        taskCredential: { credentialRef: 'taskcred_alice', version: 1 },
      },
    };
    const droppedHotUnscoped = await mergeScheduledRunContexts({
      runAuthContextRegistry: { list: () => [hotUnscopedAlice] },
      taskAuthBindingService: {
        listActiveContexts: async () => [persistedPodAWithGrant, persistedPodBWithGrant],
      },
    });
    expect(droppedHotUnscoped).toEqual([persistedPodAWithGrant, persistedPodBWithGrant]);

    // Reverse direction: Pod-scoped in registry + unscoped persisted -> drops unscoped, keeps scoped!
    const persistedUnscopedAlice: StoreContext = {
      userId: ALICE_WEB_ID,
      taskCredential: { credentialRef: 'taskcred_alice', version: 1 },
      auth: {
        type: 'solid',
        webId: ALICE_WEB_ID,
        clientId: 'grant-unscoped',
        taskCredential: { credentialRef: 'taskcred_alice', version: 1 },
      },
    };
    const droppedPersistedUnscoped = await mergeScheduledRunContexts({
      runAuthContextRegistry: { list: () => [hotPodANoGrant] },
      taskAuthBindingService: {
        listActiveContexts: async () => [persistedUnscopedAlice],
      },
    });
    expect(droppedPersistedUnscoped).toEqual([hotPodANoGrant]);
  });

  it('InngestTaskScheduler isolates failing contexts in handleDueTasks and normalizes/suppresses unscoped duplicates in sweepAllStaleRuns', async () => {
    const store = new InMemoryStore<StoreContext>();
    const now = 1_765_030_000;
    const { run: bobStaleRun } = await seedTaskAndRun({
      store,
      context: bobContext,
      taskKey: 'bob_due_isolation_stale',
      runKey: 'run_bob_due_isolation_stale',
      now: now - 300,
      runStatus: RunStatus.RUNNING,
      leaseOwner: 'bob-crashed',
      leaseExpiresAt: now - 10,
    });

    const inngestClient = new RecordingInngestClient();
    const backend = new InlineRunExecutionBackend({
      client: inngestClient as any,
      durableDelivery: false,
      executeInline: true,
    });
    const taskService = new TaskService({
      store,
      executionBackend: backend,
      executeRuns: false,
    });

    const materializedFor: string[] = [];
    vi.spyOn(taskService, 'materializeDueTasks').mockImplementation(async (ctx) => {
      const userId = String(ctx.userId ?? 'unknown');
      materializedFor.push(userId);
      if (userId === ALICE_WEB_ID) {
        throw new Error('simulated Alice due materialization failure');
      }
      return [];
    });

    const watchdog = new StaleRunWatchdog({ store });
    const scheduler = new InngestTaskScheduler<StoreContext>({
      backend,
      taskService,
      getContexts: () => [aliceContext, bobContext],
      sweepStaleRuns: (ctx, options) => watchdog.sweep(ctx, options),
      durableDelivery: false,
      executeInline: true,
    });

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

    // Alice failed in materializeDueTasks, yet Bob's due tasks AND sweep-stale-runs both ran!
    expect(materializedFor).toEqual([ALICE_WEB_ID, BOB_WEB_ID]);
    expect(stepIds).toEqual(['materialize-due-tasks', 'sweep-stale-runs']);
    expect((await store.loadRun(bobStaleRun.id, bobContext)).status).toBe(RunStatus.FAILED);

    // sweepAllStaleRuns normalizes trailing slashes and drops unscoped webId when Pod-scoped exists across resolveDueContexts + managedTasks.
    const sweptPodUrls: Array<string | undefined> = [];
    const aliceUnscoped: StoreContext = {
      userId: ALICE_WEB_ID,
      auth: { type: 'solid', webId: ALICE_WEB_ID },
    };
    const aliceScopedNoSlash: StoreContext = {
      userId: ALICE_WEB_ID,
      auth: { type: 'solid', webId: ALICE_WEB_ID, authorizedPodUrl: 'https://pod-a.test/alice' },
    };
    const aliceScopedWithSlash: StoreContext = {
      userId: ALICE_WEB_ID,
      auth: { type: 'solid', webId: ALICE_WEB_ID, authorizedPodUrl: 'https://pod-a.test/alice/' },
    };
    const dedupeScheduler = new InngestTaskScheduler<StoreContext>({
      backend,
      taskService,
      getContexts: () => [aliceUnscoped, aliceScopedNoSlash],
      managedTasks: {
        service: taskService,
        contexts: async function* () {
          yield aliceScopedWithSlash;
        },
        identifyEvent: async () => undefined,
        resolveEvent: async () => undefined,
      },
      sweepStaleRuns: async (ctx) => {
        const auth = ctx.auth as { authorizedPodUrl?: string } | undefined;
        sweptPodUrls.push(auth?.authorizedPodUrl);
        return [];
      },
      durableDelivery: false,
      executeInline: true,
    });

    await dedupeScheduler.sweepAllStaleRuns({ now });
    expect(sweptPodUrls).toEqual(['https://pod-a.test/alice']);
  });

  it('in-process watchdog timer enforces single-flight guard, clean shutdown teardown, zero-I/O when empty, and does not start when durableDelivery is true', async () => {
    vi.useFakeTimers();
    try {
      // 1. When durableDelivery is true, no timer and no shutdown handler are registered.
      const addShutdownWhenEnabled = vi.fn();
      const sweepWhenEnabled = vi.fn(async () => []);
      const enabledHandle = registerInProcessStaleRunWatchdog(
        { addShutdownHandler: addShutdownWhenEnabled },
        {
          inngestRuntimeConfig: { durableDelivery: true },
          taskScheduler: { sweepAllStaleRuns: sweepWhenEnabled },
          bootDelayMs: 50,
          intervalMs: 100,
        },
      );
      expect(enabledHandle).toBeUndefined();
      expect(addShutdownWhenEnabled).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(500);
      expect(sweepWhenEnabled).not.toHaveBeenCalled();

      // 2. When durableDelivery is false, boot timer + periodic timer fire with single-flight guard and clean teardown.
      const shutdownHandlers: Array<() => void | Promise<void>> = [];
      let releaseFirstSweep!: () => void;
      let sweepCalls = 0;
      const sweepAllStaleRuns = vi.fn(async () => {
        sweepCalls += 1;
        if (sweepCalls === 1) {
          await new Promise<void>((resolve) => {
            releaseFirstSweep = resolve;
          });
        } else if (sweepCalls === 2) {
          throw new Error('transient sweep failure');
        }
        return [];
      });

      const handle = registerInProcessStaleRunWatchdog(
        {
          addShutdownHandler: (fn) => {
            shutdownHandlers.push(fn);
          },
        },
        {
          inngestRuntimeConfig: { durableDelivery: false },
          taskScheduler: { sweepAllStaleRuns },
          bootDelayMs: 50,
          intervalMs: 100,
        },
      );
      expect(handle).toBeDefined();
      expect(shutdownHandlers).toHaveLength(1);

      // Boot sweep fires at 50ms and remains in-flight.
      await vi.advanceTimersByTimeAsync(50);
      expect(sweepAllStaleRuns).toHaveBeenCalledTimes(1);

      // Periodic ticks at 100ms and 200ms are skipped by the single-flight guard while call #1 is in-flight!
      await vi.advanceTimersByTimeAsync(200);
      expect(sweepAllStaleRuns).toHaveBeenCalledTimes(1);

      // Finish call #1, then next periodic tick runs call #2 (which throws transiently and is swallowed).
      releaseFirstSweep();
      await Promise.resolve();
      await vi.advanceTimersByTimeAsync(100);
      expect(sweepAllStaleRuns).toHaveBeenCalledTimes(2);

      // Next periodic tick runs call #3 despite call #2 having thrown.
      await vi.advanceTimersByTimeAsync(100);
      expect(sweepAllStaleRuns).toHaveBeenCalledTimes(3);

      // Shutdown clears timers immediately and prevents any further firing.
      await shutdownHandlers[0]();
      expect(handle?.isStopped()).toBe(true);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(sweepAllStaleRuns).toHaveBeenCalledTimes(3);

      // 3. Direct helper with empty scheduler performs zero sweepStaleRunsFn calls (strictly zero I/O).
      const emptyStore = new InMemoryStore<StoreContext>();
      const emptyBackend = new InlineRunExecutionBackend({
        client: new RecordingInngestClient() as any,
        durableDelivery: false,
        executeInline: true,
      });
      const sweepSpy = vi.fn(async () => []);
      const emptyScheduler = new InngestTaskScheduler<StoreContext>({
        backend: emptyBackend,
        taskService: new TaskService({ store: emptyStore, executeRuns: false }),
        getContexts: () => [],
        sweepStaleRuns: sweepSpy,
        durableDelivery: false,
        executeInline: true,
      });
      const zeroIoHandle = startInProcessStaleRunWatchdog({
        sweep: () => emptyScheduler.sweepAllStaleRuns(),
        bootDelayMs: 10,
        intervalMs: 50,
      });
      await vi.advanceTimersByTimeAsync(120);
      expect(sweepSpy).not.toHaveBeenCalled();
      zeroIoHandle.stop();
    } finally {
      vi.useRealTimers();
    }
  });
});


describe('TaskMaterializer conditional owner completion', () => {
  const statuses = [RunStatus.COMPLETED, RunStatus.FAILED, RunStatus.CANCELLED,
    RunStatus.WAITING_INPUT, RunStatus.WAITING_RUNNER] as const;

  function finisher(materializer: TaskMaterializer<StoreContext>) {
    return materializer as unknown as {
      finishRun(run: RunRecordData, status: RunRecordData['status'], context: StoreContext, error?: string): Promise<boolean>;
    };
  }

  it.each(statuses)('does not mutate the caller or publish %s when ownership is refused', async status => {
    const store = new InMemoryStore<StoreContext>();
    const { task, run } = await seedTaskAndRun({
      store, taskKey: 'refused_owner', runKey: 'refused_owner_run', now: nowTimestamp(),
      runStatus: RunStatus.RUNNING, leaseOwner: 'original-owner', leaseExpiresAt: nowTimestamp() + 60,
    });
    const before = structuredClone(run);
    const finishOwnedRun = vi.fn(async (_proposed: RunRecordData, _owner: string, _context: StoreContext) => false);
    Object.assign(store, { finishOwnedRun });
    const save = vi.spyOn(store, 'saveRun');
    const taskSave = vi.spyOn(store, 'saveTask');
    const steps = vi.spyOn(store, 'appendRunStep');
    const materializer = new TaskMaterializer({ store, leaseOwner: 'different-materializer-owner' });

    expect(await finisher(materializer).finishRun(run, status, aliceContext, 'execution outcome')).toBe(false);

    expect(finishOwnedRun).toHaveBeenCalledOnce();
    expect(finishOwnedRun).toHaveBeenCalledWith(expect.objectContaining({ id: run.id, status }),
      'original-owner', aliceContext);
    expect(finishOwnedRun.mock.calls[0][0]).not.toBe(run);
    expect(run).toEqual(before);
    expect(await store.loadRun(run.id, aliceContext)).toEqual(before);
    expect(await store.loadTask(task.id, aliceContext)).toEqual(task);
    expect(save).not.toHaveBeenCalled();
    expect(taskSave).not.toHaveBeenCalled();
    expect(steps).not.toHaveBeenCalled();
  });

  it('updates the caller only after its exact owner completion has committed', async () => {
    const store = new InMemoryStore<StoreContext>();
    const { run } = await seedTaskAndRun({
      store, taskKey: 'accepted_owner', runKey: 'accepted_owner_run', now: nowTimestamp(),
      runStatus: RunStatus.RUNNING, leaseOwner: 'claimed-owner', leaseExpiresAt: nowTimestamp() + 60,
    });
    const before = structuredClone(run);
    const persist = store.saveRun.bind(store);
    const finishOwnedRun = vi.fn(async (proposed: RunRecordData, owner: string, ctx: StoreContext) => {
      expect(owner).toBe('claimed-owner');
      expect(run).toEqual(before);
      expect(proposed).not.toBe(run);
      await persist(proposed, ctx);
      return true;
    });
    Object.assign(store, { finishOwnedRun });
    const save = vi.spyOn(store, 'saveRun');
    const materializer = new TaskMaterializer({ store, leaseOwner: 'different-materializer-owner' });

    expect(await finisher(materializer).finishRun(run, RunStatus.COMPLETED, aliceContext)).toBe(true);

    expect(finishOwnedRun).toHaveBeenCalledOnce();
    expect(save).not.toHaveBeenCalled();
    expect(run.status).toBe(RunStatus.COMPLETED);
    expect(run.leaseOwner).toBeUndefined();
    expect(run.leaseExpiresAt).toBeUndefined();
    expect(run).toEqual(await store.loadRun(run.id, aliceContext));
    expect((await store.loadRunSteps(run.id, aliceContext)).map(step => step.type)).toEqual([RunStepType.COMPLETED]);
  });

  it('cannot downgrade a missing owner-completion capability to saveRun', async () => {
    const store = new InMemoryStore<StoreContext>();
    const { run } = await seedTaskAndRun({
      store, taskKey: 'missing_finish', runKey: 'missing_finish_run', now: nowTimestamp(),
      runStatus: RunStatus.RUNNING, leaseOwner: 'original-owner', leaseExpiresAt: nowTimestamp() + 60,
    });
    const before = structuredClone(run);
    (store as unknown as { finishOwnedRun?: unknown }).finishOwnedRun = undefined;
    const save = vi.spyOn(store, 'saveRun');
    const materializer = new TaskMaterializer({ store });

    await expect(finisher(materializer).finishRun(run, RunStatus.COMPLETED, aliceContext)).rejects.toThrow();

    expect(run).toEqual(before);
    expect(save).not.toHaveBeenCalled();
  });

  it.each([
    ['completed', { type: 'text', text: 'Finished work' }],
    ['failed', { type: 'error', message: 'Execution failed' }],
    ['waiting_input', { type: 'tool_call', requestId: 'request-1', name: 'request_approval', arguments: '{}' }],
    ['waiting_runner', { type: 'waiting_runner', workspace: WORKSPACE_REF, message: 'Waiting for execution' }],
  ] as const)('returns superseded without Task writes or outcome events after %s is refused', async (_outcome, event) => {
    const store = new InMemoryStore<StoreContext>();
    const authBinding = await createBinding(store);
    const task: TaskRecordData = {
      id: generateTaskResourceId({ key: 'lost_materializer', createdAt: nowTimestamp() }),
      prompt: 'Work under an owned lease', thread: 'task/lost_materializer/index.ttl#this',
      workspace: WORKSPACE_REF, runner: 'pi:pi', status: TaskStatus.ACTIVE,
      triggerKind: TaskTriggerKind.ONCE, authBinding, createdAt: nowTimestamp(), updatedAt: nowTimestamp(),
    };
    await store.saveTask(task, aliceContext);
    const finishOwnedRun = vi.fn(async (_proposed: RunRecordData, _owner: string, _context: StoreContext) => false);
    Object.assign(store, { finishOwnedRun });
    const saveRun = vi.spyOn(store, 'saveRun');
    const saveTask = vi.spyOn(store, 'saveTask');
    const onRunFinished = vi.fn();
    const emitRunFinished = vi.fn();
    let taskBeforeFinish: TaskRecordData | undefined;
    const materializer = new TaskMaterializer({
      store, leaseOwner: 'executing-owner', heartbeatIntervalMs: 0, onRunFinished,
      executionBackend: {
        emitRunFinished,
        async *start(): AsyncIterable<AgentRuntimeEvent> {
          taskBeforeFinish = await store.loadTask(task.id, aliceContext);
          saveTask.mockClear();
          saveRun.mockClear();
          yield event;
        },
      },
    });

    const result = await materializer.materialize({ task, context: aliceContext, trigger: { kind: 'once' } });

    expect(result).toMatchObject({ superseded: true });
    expect(finishOwnedRun).toHaveBeenCalledOnce();
    expect(result.run.status).toBe(RunStatus.RUNNING);
    expect(result.run.leaseOwner).toBe('executing-owner');
    expect(await store.loadTask(task.id, aliceContext)).toEqual(taskBeforeFinish);
    expect(saveTask).not.toHaveBeenCalled();
    expect(saveRun).not.toHaveBeenCalled();
    expect(onRunFinished).not.toHaveBeenCalled();
    expect(emitRunFinished).not.toHaveBeenCalled();
    const outcomeTypes = [RunStepType.COMPLETED, RunStepType.FAILED, RunStepType.CANCELLED,
      RunStepType.WAITING_INPUT, RunStepType.WAITING_RUNNER];
    expect((await store.loadRunSteps(result.run.id, aliceContext))
      .filter(step => outcomeTypes.includes(step.type as typeof outcomeTypes[number]))).toEqual([]);
  });
});
