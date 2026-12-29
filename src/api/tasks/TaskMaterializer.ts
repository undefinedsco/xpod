import { randomUUID } from 'node:crypto';
import { withTaskResumeStage } from './TaskResumeDiagnostics';
import type { TaskFailureStage, TaskRunFailureDiagnostic } from './TaskRunFailureDiagnostic';
import { RunControllerHeartbeat, type RunControllerHeartbeatStore } from '../runs/RunControllerHeartbeat';
import { monitorRunCancellation } from '../runs/RunCancellation';
import { resolveRunOwnerId, type RunLiveStepBuffer } from '../runs/RunLiveStepBuffer';
import { getLoggerFor } from 'global-logger-factory';
import { persistRunApproval, updateRunApprovalSession } from '../runs/RunApproval';
import { RunStateCenter } from '../runs/RunStateCenter';
import type { ScheduledLocalRunTransport } from '../runs/LocalRunDelivery';
import { placedOnceWorkerInvocation, scheduledLocalRunIdentity, type ScheduledLocalRunReference } from '../runs/ScheduledLocalRun';
import { nextCronOccurrence } from './cron';
import { formatTaskInput } from './TaskInput';
import type { ChatKitStore, StoreContext } from '../chatkit/store';
import type {
  ThreadItem,
  ThreadMetadata,
  ThreadRef,
  AssistantMessageItem,
  UserMessageItem,
  ClientToolCallItem,
} from '../chatkit/types';
import {
  extractAssistantMessageText,
  generateId,
  nowTimestamp,
  toThreadRef,
} from '../chatkit/types';
import {
  mergeAgentProfileIntoRuntimeConfig,
  resolvePodAgentProfileForRun,
  type PodAgentProfileResolver,
} from '../runs/AgentProfileResolver';
import { InlineRunExecutionBackend } from '../runs/InlineRunExecutionBackend';
import {
  isTerminalRunStatus,
  type RunContextRetriever,
  type RunConversationMessage,
  type RunExecutionBackend,
  type RunFinishedCallback,
  type RunRetrievedContext,
} from '../runs/RunExecutionBackend';
import {
  CausalChainError,
  preserveCausalChainAcrossMessage,
  readCausalChain,
  type CausalChain,
} from '../runs/CausalChain';
import { buildRunFinishedEvent } from '../runs/RunFinishedEvent';
import { RunStatus, XpodRunStepType as RunStepType } from '../runs/schema';
import {
  extractResourceLocalId,
  generateRunResourceId,
  generateRunStepResourceId,
  type RunRecordData,
  type RunStepRecordData,
  type RunStore,
} from '../runs/store';
import {
  parseRunnerReference,
  toPersistedAgentRuntimeConfig,
  withInvocationAiConnections,
  type AgentRole,
  type AgentRuntimeConfig,
  type RunnerProtocol,
  type RunnerType,
} from '../runs/AgentRuntimeTypes';
import type { SuperAgentBudgetLimits } from '../runs/SuperAgentTools';
import { isWorkspaceRef } from '../workspace/types';
import { TaskStatus, TaskTriggerKind } from './schema';
import type { TaskRecordData, TaskStore } from './store';
import { taskExecutionDevice } from './store';
import type { AgentActorTokenContext } from '../auth/AuthContext';
import type { AiConnectionsInvocationKeyIssuer } from '../ai-gateway/auth/AiConnectionsInvocationKeyIssuer';
import { isAllowedLocalFileWorkspace } from '../runs/InstalledPiDevices';

interface TaskExecutionDiagnostic {
  stage: TaskFailureStage;
  failure?: TaskRunFailureDiagnostic;
  /** Subsequent persistence errors cannot revise an already committed outcome. */
  outcomeCommitted?: boolean;
}

export interface MaterializedTaskRun {
  task: TaskRecordData;
  run: RunRecordData;
  assistant?: ThreadItem;
  /** This execution no longer owns the Run and published no outcome. */
  superseded?: true;
}

export interface ManualTaskRunInvocation {
  id: string;
  at: number;
  requireDeviceBound?: true;
}

type ScheduledTaskTrigger =
  | { schedule: 'cron' | 'interval'; scheduledFor: number }
  | {
    schedule: 'event';
    eventName: string;
    payload?: Record<string, unknown>;
    causalChain?: CausalChain;
    hasPayload?: boolean;
    occurrence?: { id: string; at: number };
  };

export interface TaskMaterializerOptions<TContext = StoreContext> {
  store: ChatKitStore<TContext> & RunStore<TContext> & Pick<TaskStore<TContext>, 'loadTask' | 'loadCommittedTask' | 'claimScheduledTaskOccurrence' | 'advanceScheduledTaskOccurrence' | 'recordRecurringTaskRunTime'> & RunControllerHeartbeatStore<TContext>;
  executionBackend?: RunExecutionBackend;
  executeRuns?: boolean;
  contextRetriever?: RunContextRetriever<TContext>;
  aiConnectionInvocationKeyIssuer?: Pick<AiConnectionsInvocationKeyIssuer, 'issue'>;
  requireAiConnectionsInvocationKeyIssuer?: boolean;
  /** Optional Pod Agent Profile resolver (`/agents/<agentId>/AGENTS.md` + `.meta`). */
  agentProfileResolver?: PodAgentProfileResolver<TContext>;
  /** Optional controlled callback fired once when a materialized Run reaches a terminal status. */
  onRunFinished?: RunFinishedCallback<TContext>;
  /** Stable identifier recorded in `run.leaseOwner` while this materializer executes a Run. */
  leaseOwner?: string;
  /** Lease duration in Unix seconds (matching `nowTimestamp()`). Defaults to 120s. */
  leaseDurationSeconds?: number;
  /** Periodic lease renewal interval in milliseconds. Defaults to 30_000ms. */
  heartbeatIntervalMs?: number;
  /** Optional bounded in-memory hot buffer for live in-flight Run steps. */
  liveStepBuffer?: RunLiveStepBuffer;
  /** Resolve the registered local target even while it is offline. Only legacy tasks have no binding. */
  resolveScheduledDevice?(task: TaskRecordData, context: TContext):
    Promise<{ deviceId: string; deliver: ScheduledLocalRunTransport } | undefined>;
  /** This installation's local device id; bound local `file://` tasks may run inline here. */
  localInlineDeviceId?: string;
  /** Origin of this Local installation's own Pod; remote Cloud-paired Pods never run inline. */
  localInlinePodOrigin?: string;
}

const DEFAULT_LEASE_DURATION_SECONDS = 120;
const DEFAULT_HEARTBEAT_INTERVAL_MS = 30_000;
const CANCEL_SAFETY_CHECK_INTERVAL_MS = 5_000;

export class TaskMaterializer<TContext = StoreContext> {
  private readonly store: ChatKitStore<TContext> & RunStore<TContext> & Pick<TaskStore<TContext>, 'loadTask' | 'loadCommittedTask' | 'claimScheduledTaskOccurrence' | 'advanceScheduledTaskOccurrence' | 'recordRecurringTaskRunTime'> & RunControllerHeartbeatStore<TContext>;
  private readonly executionBackend: RunExecutionBackend;
  private readonly executeRuns: boolean;
  private readonly continuation: RunStateCenter<TContext>;
  private readonly contextRetriever?: RunContextRetriever<TContext>;
  private readonly aiConnectionInvocationKeyIssuer?: Pick<AiConnectionsInvocationKeyIssuer, 'issue'>;
  private readonly requireAiConnectionsInvocationKeyIssuer: boolean;
  private readonly agentProfileResolver: PodAgentProfileResolver<TContext>;
  private readonly onRunFinished?: RunFinishedCallback<TContext>;
  private readonly leaseOwner: string;
  private readonly leaseDurationSeconds: number;
  private readonly heartbeatIntervalMs: number;
  private readonly liveStepBuffer?: RunLiveStepBuffer;
  private readonly resolveScheduledDevice?: TaskMaterializerOptions<TContext>['resolveScheduledDevice'];
  private readonly localInlineDeviceId?: string;
  private readonly localInlinePodOrigin?: string;

  public constructor(options: TaskMaterializerOptions<TContext>) {
    this.store = options.store;
    this.executionBackend = options.executionBackend ?? new InlineRunExecutionBackend();
    this.executeRuns = options.executeRuns ?? true;
    this.continuation = new RunStateCenter({ store: options.store, enableAgentRuntime: true,
      executionBackend: this.executionBackend, contextRetriever: options.contextRetriever,
      liveStepBuffer: options.liveStepBuffer });
    this.liveStepBuffer = options.liveStepBuffer;
    this.contextRetriever = options.contextRetriever;
    this.aiConnectionInvocationKeyIssuer = options.aiConnectionInvocationKeyIssuer;
    this.requireAiConnectionsInvocationKeyIssuer = options.requireAiConnectionsInvocationKeyIssuer ?? false;
    this.agentProfileResolver = options.agentProfileResolver
      ?? ((agentId, ctx) => resolvePodAgentProfileForRun(agentId, ctx as StoreContext | undefined));
    this.onRunFinished = options.onRunFinished;
    this.leaseOwner = options.leaseOwner?.trim() || `task-materializer-${process.pid}-${generateId('lease')}`;
    this.leaseDurationSeconds = Math.max(
      1,
      Math.floor(options.leaseDurationSeconds ?? DEFAULT_LEASE_DURATION_SECONDS),
    );
    this.heartbeatIntervalMs = options.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS;
    this.resolveScheduledDevice = options.resolveScheduledDevice;
    this.localInlineDeviceId = options.localInlineDeviceId;
    this.localInlinePodOrigin = options.localInlinePodOrigin;
  }

  private isLocalInlineFileTask(task: TaskRecordData, context?: TContext): boolean {
    const assigned = taskExecutionDevice(task);
    if (
      !this.localInlineDeviceId
      || assigned !== this.localInlineDeviceId
      || task.runner !== 'pi:pi'
      || task.authBinding?.status !== 'active'
      || !isAllowedLocalFileWorkspace(task.workspace, false)
    ) {
      return false;
    }
    if (this.localInlinePodOrigin) {
      const auth = (context as StoreContext | undefined)?.auth as { type?: string; authorizedPodUrl?: string; requestedPodUrl?: string } | undefined;
      const podUrl = auth?.type === 'solid' ? (auth.authorizedPodUrl ?? auth.requestedPodUrl) : undefined;
      if (podUrl) {
        try {
          if (new URL(podUrl).origin !== new URL(this.localInlinePodOrigin).origin) return false;
        } catch {
          return false;
        }
      }
    }
    return true;
  }

  private assertSpecificationExecutionDevice(task: TaskRecordData, deviceId?: string): void {
    if (task.specification !== undefined &&
      (task.runner !== 'pi:pi' || !deviceId || taskExecutionDevice(task) !== deviceId)) {
      throw new Error('Specification tracking requires execution on the selected Pi device');
    }
  }

  public async materializeScheduled(input: {
    task: TaskRecordData;
    context: TContext;
  } & ScheduledTaskTrigger): Promise<MaterializedTaskRun> {
    const { context } = input;
    // The caller's snapshot may predate a committed device assignment or a
    // schedule edit. Admission always follows the exact current Task, so a
    // stale copy can neither start the legacy driver nor deliver another
    // occurrence under authority the Task no longer has.
    const task = await this.readCurrentTask(input.task, context);
    this.assertCurrentSchedule(task, input);
    const device = this.executeRuns ? await this.resolveScheduledDevice?.(task, context) : undefined;
    this.assertSpecificationExecutionDevice(task, device?.deviceId);
    if (!device) {
      // An assigned Task may only run on its own device. Falling back to the
      // in-process runner would execute it on whichever host scheduled it,
      // bypassing the assignment the API recorded.
      if (parseRunnerReference(task.runner)?.protocol === 'acp' || (taskExecutionDevice(task) !== undefined && !this.isLocalInlineFileTask(task, context))) {
        throw new Error('A scheduled assigned task requires its registered execution device');
      }
      if (input.schedule === 'event' && input.hasPayload !== undefined && !this.isLocalInlineFileTask(task, context)) {
        throw new Error('Referenced task event requires a registered execution device');
      }
    }
    let claimedRunId: string | undefined;
    if (this.executeRuns && input.schedule !== 'event' && this.store.claimScheduledTaskOccurrence) {
      const owner = device ? { kind: 'device' as const, deviceId: device.deviceId } : { kind: 'legacy' as const };
      const claim = await this.store.claimScheduledTaskOccurrence({
        taskId: task.id, schedule: input.schedule, scheduledFor: input.scheduledFor, owner,
        legacyAcpRunner: device && taskExecutionDevice(task) === undefined && parseRunnerReference(task.runner)?.protocol === 'acp'
          ? task.runner : undefined,
      }, context);
      if (claim.status === 'refused') throw new Error('Scheduled Run occurrence claim was refused');
      if (owner.kind === 'legacy' && claim.owner.kind === 'legacy' &&
          this.store.createQueuedRunIfAbsent && this.store.claimRun) {
        return this.materializeClaimedLegacyRun(task, input, claim.runId, context);
      }
      if (claim.status === 'existing' && (owner.kind !== 'device' || claim.owner.kind !== 'device' ||
          claim.owner.deviceId !== owner.deviceId)) {
        const run = this.store.loadCommittedRun
          ? await this.store.loadCommittedRun(claim.runId, context)
          : await this.store.loadRun(claim.runId, context);
        return { task, run };
      }
      claimedRunId = claim.runId;
    }
    if (!device) {
      const trigger = input.schedule === 'event'
        ? {
          kind: 'event' as const,
          eventName: input.eventName,
          payload: input.payload,
          ...(input.causalChain ? { causalChain: input.causalChain } : {}),
        }
        : { kind: input.schedule, scheduledFor: input.scheduledFor };
      return this.materialize({ task, context, trigger }, claimedRunId);
    }
    const base = { kind: 'scheduled-task' as const, taskId: task.id, targetDeviceId: device.deviceId };
    let reference: ScheduledLocalRunReference;
    if (input.schedule === 'event') {
      if (!input.occurrence) throw new Error('Local event execution requires a stable event occurrence');
      reference = {
        ...base, schedule: 'event', scheduledFor: input.occurrence.at, eventId: input.occurrence.id,
        eventName: input.eventName, hasPayload: input.hasPayload ?? (input.payload !== undefined),
      };
    } else {
      reference = { ...base, schedule: input.schedule, scheduledFor: input.scheduledFor };
    }
    return this.materializeOnDevice(task, context, device.deliver, reference);
  }

  private async materializeClaimedLegacyRun(
    task: TaskRecordData,
    occurrence: Extract<ScheduledTaskTrigger, { schedule: 'cron' | 'interval' }>,
    runId: string,
    context: TContext,
  ): Promise<MaterializedTaskRun> {
    const { createQueuedRunIfAbsent, claimRun, startClaimedRun } = this.store;
    if (!createQueuedRunIfAbsent || !claimRun || !startClaimedRun) throw new Error('Scheduled Run recovery requires atomic Pod storage');
    const threadRef = this.threadRefFromTask(task);
    const thread = await this.ensureThread(task, context);
    const prompt = formatTaskInput(task.prompt);
    const draft = await this.createUserMessage(threadRef, task, context, prompt);
    const trigger = { kind: occurrence.schedule, scheduledFor: occurrence.scheduledFor };
    await createQueuedRunIfAbsent.call(this.store, this.buildRun(task, prompt, draft, trigger, runId), context);
    const readRun = () => this.store.loadCommittedRun ? this.store.loadCommittedRun(runId, context) : this.store.loadRun(runId, context);
    const reserved = await readRun();
    const storedTrigger = reserved.metadata?.trigger;
    if (reserved.task !== task.id || !storedTrigger || typeof storedTrigger !== 'object' ||
        !('kind' in storedTrigger) || storedTrigger.kind !== trigger.kind ||
        !('scheduledFor' in storedTrigger) || storedTrigger.scheduledFor !== trigger.scheduledFor) {
      throw new Error('Persisted Run does not belong to this scheduled Task occurrence');
    }
    if (reserved.status !== RunStatus.QUEUED || reserved.startedAt !== undefined || reserved.cancelRequestedAt !== undefined) {
      await this.advanceSchedule(task, context, occurrence.schedule, occurrence.scheduledFor);
      return { task, run: reserved };
    }
    const leaseOwner = randomUUID();
    const now = nowTimestamp();
    const leased = await claimRun.call(
      this.store,
      { runId, leaseOwner, now, leaseExpiresAt: now + this.leaseDurationSeconds },
      context,
    );
    if (!leased) return { task, run: await readRun() };
    const userId = leased.metadata?.userMessageId;
    if (typeof userId !== 'string' || typeof leased.prompt !== 'string') throw new Error('Scheduled Run is missing its prepared user message');
    let userMessage: UserMessageItem;
    try {
      const item = await this.store.loadItem(threadRef, userId, context);
      if (item.type !== 'user_message') throw new Error('Prepared Task item is not a user message');
      userMessage = item;
    } catch (error) {
      if (!(error instanceof Error) || error.message !== `Item not found: ${userId}`) throw error;
      userMessage = { ...draft, id: userId, created_at: leased.createdAt, content: [{ type: 'input_text', text: leased.prompt }] };
      await this.store.addThreadItem(threadRef, userMessage, context);
    }
    const resolvedRuntimeConfig = await this.buildRuntimeConfigForExecution(task, context);
    const actor = this.resolveAgentActorContext({
      task,
      runId,
      threadId: thread.id,
      runtimeConfig: resolvedRuntimeConfig,
    });
    const executionContext = await this.withInvocationAiConnections(context, actor);
    const started = await startClaimedRun.call(this.store, { runId, leaseOwner, now: nowTimestamp() }, context);
    if (!started) return { task, run: await readRun() };

    const diagnostic: TaskExecutionDiagnostic = { stage: 'prepare_execution' };
    try {
      const steps = await this.store.loadRunSteps(runId, context);
      if (!steps.some(step => step.type === RunStepType.CREATED)) await this.recordRunCreated(started, task, trigger, context);
      await this.recordRunStarted(started, executionContext, diagnostic);
      await this.advanceSchedule(task, context, occurrence.schedule, occurrence.scheduledFor);
      const execution = await this.executeRun({
        task,
        thread,
        run: started,
        userMessage,
        runtimeConfig: resolvedRuntimeConfig,
        context: executionContext,
        diagnostic,
        alreadyStarted: true,
      });
      if (execution.superseded) return { task, run: started, superseded: true };
      await this.emitRunFinishedIfTerminal({
        task,
        run: started,
        outputSummary: execution.outputSummary,
        context,
      });
      return { task, run: started, assistant: execution.assistant };
    } catch (error) {
      if (diagnostic.outcomeCommitted) throw error;
      if (!await this.finishRun(started, RunStatus.FAILED, executionContext, String(error), undefined, diagnostic)) {
        return { task, run: started, superseded: true };
      }
      await this.emitRunFinishedIfTerminal({
        task,
        run: started,
        error: String(error),
        context,
      }).catch(() => undefined);
      throw error;
    }
  }

  /** Admission reads the exact committed Task; the scheduler snapshot is only a lookup key. */
  private async readCurrentTask(task: TaskRecordData, context: TContext): Promise<TaskRecordData> {
    const current = this.store.loadCommittedTask
      ? await this.store.loadCommittedTask(task.id, context)
      : await this.store.loadTask(task.id, context);
    if (current.id !== task.id) throw new Error('Scheduled Task read returned another Task');
    return current;
  }

  /**
   * A occurrence is executable only while the current Task still carries that
   * schedule. Paused, revoked or re-pointed Tasks fail closed instead of
   * falling through to the legacy in-process driver.
   */
  private assertCurrentSchedule(task: TaskRecordData, input: ScheduledTaskTrigger): void {
    if (task.status !== TaskStatus.ACTIVE) {
      throw new Error(`Task ${task.id} is not active`);
    }
    if (task.authBinding !== undefined && task.authBinding.status !== 'active') {
      throw new Error('Scheduled task credential is unavailable');
    }
    if (task.triggerKind !== input.schedule) {
      throw new Error('Scheduled Run is not the current due occurrence');
    }
    if (input.schedule === 'event') {
      if (task.eventName !== input.eventName) {
        throw new Error('Scheduled Run is not the current due occurrence');
      }
      return;
    }
    if (task.nextRunAt !== input.scheduledFor) {
      throw new Error('Scheduled Run is not the current due occurrence');
    }
  }

  public async materializeManual(task: TaskRecordData, context: TContext, invocation?: ManualTaskRunInvocation,
    checkWorkerAdmission?: () => Promise<void>): Promise<MaterializedTaskRun> {
    const requiredDevice = invocation?.requireDeviceBound === true;
    const assignedDevice = taskExecutionDevice(task);
    if (requiredDevice && !assignedDevice) {
      throw new Error('A protected manual start requires a registered execution device');
    }
    const placed = placedOnceWorkerInvocation(task);
    if (placed) {
      if (invocation && (invocation.id !== placed.id || invocation.at !== placed.at)) {
        throw new Error('Placed Worker already has a fixed one-shot invocation');
      }
      invocation = placed;
      if (task.status !== TaskStatus.ACTIVE && task.status !== TaskStatus.BLOCKED) {
        const { runId } = scheduledLocalRunIdentity({
          kind: 'scheduled-task', schedule: 'manual', taskId: task.id, targetDeviceId: taskExecutionDevice(task)!,
          invocationId: placed.id, scheduledFor: placed.at,
        });
        const run = await this.store.loadCommittedRun?.(runId, context);
        if (run?.deliveryState !== 'accepted' || run.executionDeviceId !== taskExecutionDevice(task) ||
            !run.executionAttemptId || !isTerminalRunStatus(run.status)) {
          throw new Error('Placed Worker has no terminal receipt for its fixed invocation');
        }
        return { task, run };
      }
    }
    const device = this.executeRuns ? await this.resolveScheduledDevice?.(task, context) : undefined;
    if (requiredDevice && device?.deviceId !== assignedDevice) {
      throw new Error('A protected manual start requires its registered execution device');
    }
    this.assertSpecificationExecutionDevice(task, device?.deviceId);
    if (!device) {
      if (this.executeRuns && parseRunnerReference(task.runner)?.protocol === 'acp') {
        throw new Error('ACP 任务需要已绑定的执行设备');
      }
      // A manually started Task with a recorded assignment must not fall back to
      // the legacy in-process runner: that would execute on whichever host
      // served the request instead of the approved device.
      if (taskExecutionDevice(task) !== undefined && !this.isLocalInlineFileTask(task, context)) {
        throw new Error('An assigned task requires its registered execution device');
      }
      return this.materialize({ task, context, trigger: { kind: 'manual' }, background: true });
    }
    if (placed && device.deviceId !== taskExecutionDevice(task)) {
      throw new Error('Placed Worker execution device does not match its assignment');
    }
    return this.materializeOnDevice(task, context, device.deliver, {
      kind: 'scheduled-task', schedule: 'manual', taskId: task.id, targetDeviceId: device.deviceId,
      invocationId: invocation?.id ?? randomUUID(), scheduledFor: invocation?.at ?? nowTimestamp(),
    }, checkWorkerAdmission);
  }

  private async materializeOnDevice(task: TaskRecordData, context: TContext, deliver: ScheduledLocalRunTransport,
    reference: ScheduledLocalRunReference, checkWorkerAdmission?: () => Promise<void>): Promise<MaterializedTaskRun> {
    const { scheduledFor } = reference;
    const expected = scheduledLocalRunIdentity(reference);
    await checkWorkerAdmission?.();
    const receipt = await deliver(reference);
    if (receipt.requestId !== expected.requestId || receipt.runId !== expected.runId ||
        receipt.targetDeviceId !== reference.targetDeviceId || !receipt.attemptId.trim() ||
        receipt.projection.createdAt !== scheduledFor || receipt.projection.specification !== task.specification) {
      throw new Error('Execution device returned a receipt for another scheduled Run');
    }
    // The device may have committed the terminal Worker Task before returning its receipt.
    // A placed one-shot never writes the caller's stale Task snapshot back.
    if (!placedOnceWorkerInvocation(task) && (reference.schedule !== 'manual' || scheduledFor > (task.lastRunAt ?? -1))) {
      await this.advanceSchedule(task, context, reference.schedule, scheduledFor);
    }
    const run: RunRecordData = {
      ...receipt.projection, id: receipt.runId, task: task.id, status: RunStatus.QUEUED, updatedAt: scheduledFor,
    };
    return { task, run };
  }

  public async materialize(input: {
    task: TaskRecordData;
    context: TContext;
    /** Return the persisted Run while the existing runner executes it. */
    background?: boolean;
    trigger: {
      kind: 'once' | 'interval' | 'cron' | 'event' | 'manual';
      scheduledFor?: number;
      eventName?: string;
      payload?: Record<string, unknown>;
      causalChain?: CausalChain;
    };
  }, claimedRunId?: string): Promise<MaterializedTaskRun> {
    const { task, context, trigger } = input;
    if (task.specification !== undefined) {
      throw new Error('Specification tracking requires execution on the selected Pi device');
    }
    if (task.status !== TaskStatus.ACTIVE && !(trigger.kind === 'manual' && task.status === TaskStatus.BLOCKED)) {
      throw new Error(`Task ${task.id} is not active`);
    }
    const causalChain = this.resolveCausalChainForTrigger(task, trigger);
    if (this.executeRuns && !this.aiConnectionInvocationKeyIssuer && this.requireAiConnectionsInvocationKeyIssuer) {
      throw new Error('AI Connection invocation key issuer is required');
    }

    const threadRef = this.threadRefFromTask(task);
    const thread = await this.ensureThread(task, context);
    const prompt = formatTaskInput(task.prompt, trigger.kind === 'event' ? trigger.payload : undefined);
    const userMessage = await this.createUserMessage(threadRef, task, context, prompt);
    await this.store.addThreadItem(threadRef, userMessage, context);
    const resolvedRuntimeConfig = await this.buildRuntimeConfigForExecution(task, context);

    const runCreatedAt = claimedRunId ? userMessage.created_at : nowTimestamp();
    const runId = claimedRunId ?? generateRunResourceId({
      key: generateId('run'),
      parentKind: 'task',
      parentKey: this.resolveTaskThreadParentKey(task),
      createdAt: runCreatedAt,
    });
    const actor = this.resolveAgentActorContext({
      task,
      runId,
      threadId: thread.id,
      runtimeConfig: resolvedRuntimeConfig,
    });
    const executionContext = this.executeRuns
      ? await this.withInvocationAiConnections(context, actor)
      : context;
    const run = await this.createRun(task, prompt, userMessage, context, trigger, {
      causalChain,
      resolvedRuntimeConfig,
      preallocated: { runId, createdAt: runCreatedAt },
    });
    await this.advanceSchedule(task, context, trigger.kind, trigger.scheduledFor);

    if (this.executeRuns) {
      const diagnostic: TaskExecutionDiagnostic = { stage: 'prepare_execution' };
      let emittedFinished = false;
      const emitSafely = async (
        payload: { outputSummary?: string; error?: string },
        isolateErrors: boolean,
      ): Promise<void> => {
        if (emittedFinished) {
          return;
        }
        emittedFinished = true;
        if (!isolateErrors) {
          await this.emitRunFinishedIfTerminal({
            task,
            run,
            outputSummary: payload.outputSummary,
            error: payload.error,
            context,
          });
          return;
        }
        try {
          await this.emitRunFinishedIfTerminal({
            task,
            run,
            outputSummary: payload.outputSummary,
            error: payload.error,
            context,
          });
        } catch (notifyError) {
          getLoggerFor(this).error(`Unable to emit background run.finished event: ${String(notifyError)}`);
        }
      };

      const execute = async (isolateFinishedErrors: boolean): Promise<MaterializedTaskRun> => {
        try {
          const execution = await this.executeRun({
            task,
            thread,
            run,
            userMessage,
            runtimeConfig: resolvedRuntimeConfig,
            causalChain,
            context: executionContext,
            diagnostic,
          });
          if (execution.superseded) return { task, run, superseded: true };
          await this.syncTerminalOnceTask(task, run, context, diagnostic);
          await emitSafely({ outputSummary: execution.outputSummary }, isolateFinishedErrors);
          return { task, run, assistant: execution.assistant };
        } catch (error) {
          // A rejected start has an explicit result. An exception before the
          // lease, or after completion committed, remains a visible exception.
          if (diagnostic.outcomeCommitted) {
            // Report the committed outcome once even when its following Task,
            // assistant or step persistence failed. Never report that failure
            // as a replacement Run result.
            await emitSafely({ error: run.error }, true);
            throw error;
          }
          if (!run.leaseOwner) throw error;
          diagnostic.failure ??= { code: 'TASK_BACKGROUND_ERROR', stage: diagnostic.stage, status: 'failed' };
          if (!await this.finishRun(run, RunStatus.FAILED, executionContext, String(error), diagnostic.failure, diagnostic)) {
            return { task, run, superseded: true };
          }
          if (diagnostic.stage !== 'save_task_terminal') {
            await this.syncTerminalOnceTask(task, run, context, diagnostic);
          }
          await emitSafely({ error: String(error) }, isolateFinishedErrors);
          if (!isolateFinishedErrors) throw error;
          return { task, run };
        }
      };
      if (input.background) {
        const accepted = { task: { ...task }, run: { ...run } };
        void execute(true).catch(() => {
          getLoggerFor(this).error(JSON.stringify({
            event: 'xpod.task-persistence-error', runId: run.id,
            stage: diagnostic.stage, status: run.status,
            outcomeCommitted: diagnostic.outcomeCommitted === true,
          }));
        });
        return accepted;
      }
      return execute(false);
    }

    if (task.triggerKind === TaskTriggerKind.ONCE) {
      task.status = TaskStatus.COMPLETED;
      task.updatedAt = nowTimestamp();
      if (this.hasSaveTask(this.store)) {
        await this.store.saveTask(task, context);
      }
    }

    return { task, run };
  }

  private async advanceSchedule(task: TaskRecordData, context: TContext, kind: string, scheduledFor?: number): Promise<void> {
    if (this.store.advanceScheduledTaskOccurrence && scheduledFor !== undefined &&
        (kind === 'interval' || kind === 'cron')) {
      const schedule = kind === 'interval'
        ? { schedule: 'interval' as const, intervalSeconds: task.intervalSeconds ?? 0 }
        : { schedule: 'cron' as const, cron: task.cron ?? '' };
      const nextRunAt = kind === 'interval' ? this.computeNextIntervalRunAt(task, scheduledFor)
        : this.computeNextCronRunAt(task, scheduledFor);
      if (nextRunAt === undefined) throw new Error('Recurring Task has no next occurrence');
      await this.store.advanceScheduledTaskOccurrence({ taskId: task.id, scheduledFor, nextRunAt, ...schedule }, context);
      Object.assign(task, await this.readCurrentTask(task, context));
      return;
    }
    if (this.store.recordRecurringTaskRunTime && task.triggerKind !== TaskTriggerKind.ONCE &&
        (kind === 'manual' || kind === 'event')) {
      await this.store.recordRecurringTaskRunTime(task.id, kind, scheduledFor ?? nowTimestamp(), context);
      Object.assign(task, await this.readCurrentTask(task, context));
      return;
    }
    task.lastRunAt = scheduledFor ?? nowTimestamp();
    task.updatedAt = nowTimestamp();
    if (task.triggerKind === TaskTriggerKind.ONCE) {
      task.nextRunAt = undefined;
    } else if (kind !== 'manual' && task.triggerKind === TaskTriggerKind.INTERVAL) {
      task.nextRunAt = this.computeNextIntervalRunAt(task, task.lastRunAt);
    } else if (kind !== 'manual' && task.triggerKind === TaskTriggerKind.CRON) {
      task.nextRunAt = this.computeNextCronRunAt(task, task.lastRunAt);
    }
    if (this.hasSaveTask(this.store)) await this.store.saveTask(task, context);
  }

  private async withInvocationAiConnections(
    context: TContext,
    actor?: AgentActorTokenContext,
  ): Promise<TContext> {
    if (!this.aiConnectionInvocationKeyIssuer) {
      if (this.requireAiConnectionsInvocationKeyIssuer) {
        throw new Error('AI Connection invocation key issuer is required');
      }
      return context;
    }
    const issueContext: StoreContext = actor
      ? { ...(context as StoreContext), actor }
      : (context as StoreContext);
    return {
      ...(context as Record<string, unknown>),
      aiConnection: await this.aiConnectionInvocationKeyIssuer.issue(issueContext),
    } as TContext;
  }

  private resolveAgentActorContext(input: {
    task?: TaskRecordData;
    run?: RunRecordData;
    runId?: string;
    threadId: string;
    runtimeConfig?: AgentRuntimeConfig;
  }): AgentActorTokenContext {
    const taskMeta = input.task?.metadata;
    const runMeta = input.run?.metadata;
    const runtimeConfig = input.runtimeConfig ?? (runMeta?.runtimeConfig as AgentRuntimeConfig | undefined);
    const rawAgentId = runtimeConfig?.agentConfig?.id
      ?? (typeof taskMeta?.agentId === 'string' ? taskMeta.agentId : undefined)
      ?? (typeof runMeta?.agentId === 'string' ? runMeta.agentId : undefined);
    const agentId = typeof rawAgentId === 'string' && rawAgentId.trim().length > 0
      ? rawAgentId.trim()
      : undefined;
    const role: 'superagent' | 'worker' = runtimeConfig?.agentRole
      ?? (taskMeta?.agentRole === 'superagent' || taskMeta?.agentRole === 'worker' ? taskMeta.agentRole : undefined)
      ?? (runMeta?.agentRole === 'superagent' || runMeta?.agentRole === 'worker' ? runMeta.agentRole : undefined)
      ?? (agentId?.toLowerCase() === 'superagent' ? 'superagent' : 'worker');
    const taskId = input.task?.id ?? input.run?.task;
    const resolvedRunId = input.run?.id ?? input.runId;
    if (!resolvedRunId) {
      throw new Error('Run identifier is required to resolve agent actor context');
    }
    return {
      agentRole: role,
      agentId: agentId ?? (role === 'superagent' ? 'superagent' : 'worker'),
      runId: resolvedRunId,
      threadId: input.threadId,
      ...(taskId ? { taskId } : {}),
    };
  }

  public async resumeClientToolOutput(run: RunRecordData, itemId: string, output: string, approval: string, context: TContext): Promise<boolean> {
    const threadId = typeof run.metadata?.threadId === 'string' && run.metadata.threadId.trim().length > 0
      ? run.metadata.threadId.trim()
      : run.thread;
    const actor = this.resolveAgentActorContext({ run, threadId });
    const executionContext = await withTaskResumeStage('invocation_issue', () => this.withInvocationAiConnections(context, actor));
    const prepared = await withTaskResumeStage('continuation_prepare', async () => {
      const prepared = await this.continuation.prepareClientToolOutput({
        threadRef: toThreadRef({ thread_id: run.thread }), itemId, output, context: executionContext,
      });
      if (prepared) prepared.claim.item.metadata = { ...prepared.claim.item.metadata, approval };
      return prepared;
    });
    if (!prepared) return false;
    let completed = false;
    let outputSummary: string | undefined;
    try {
      await withTaskResumeStage('continuation_complete', async () => {
        for await (const event of this.continuation.completePreparedClientToolOutput(prepared, executionContext)) {
          if (event.type === 'item_done' && event.item.type === 'assistant_message') {
            outputSummary = extractAssistantMessageText(event.item.content).trim() || outputSummary;
          }
        }
      });
      completed = true;
      await this.finalizeResumedTaskRun(run, outputSummary, context);
      return true;
    } finally {
      if (!completed) await withTaskResumeStage('continuation_release', () => this.continuation.releaseClientToolOutput(prepared, executionContext));
    }
  }

  private async finalizeResumedTaskRun(
    run: RunRecordData,
    outputSummary: string | undefined,
    context: TContext,
  ): Promise<void> {
    let latestRun = run;
    try {
      latestRun = await this.store.loadRun(run.id, context);
    } catch {
      // Keep the in-memory run if reload fails.
    }
    if (!isTerminalRunStatus(latestRun.status)) {
      return;
    }
    let task: TaskRecordData | undefined;
    if (latestRun.task && this.hasLoadTask(this.store)) {
      try {
        task = await this.store.loadTask(latestRun.task, context);
        task = await this.syncTerminalOnceTask(task, latestRun, context);
      } catch {
        task = undefined;
      }
    }
    await this.emitRunFinishedIfTerminal({
      task: task ?? {
        id: latestRun.task ?? '',
        prompt: latestRun.prompt ?? '',
        thread: latestRun.thread,
        workspace: latestRun.workspace,
        runner: latestRun.runner,
        status: latestRun.status === RunStatus.COMPLETED
          ? TaskStatus.COMPLETED
          : (latestRun.status === RunStatus.CANCELLED ? TaskStatus.CANCELLED : TaskStatus.FAILED),
        triggerKind: TaskTriggerKind.ONCE,
        createdAt: latestRun.createdAt,
        updatedAt: latestRun.updatedAt,
      },
      run: latestRun,
      outputSummary,
      error: latestRun.error,
      context,
    });
  }

  /**
   * Persist terminal ONCE task status without clobbering concurrent cancellation
   * or supersession metadata written by control-plane actions (`cancel_task_run`).
   */
  private async syncTerminalOnceTask(
    task: TaskRecordData,
    run: RunRecordData,
    context: TContext,
    diagnostic?: TaskExecutionDiagnostic,
  ): Promise<TaskRecordData> {
    if (task.triggerKind !== TaskTriggerKind.ONCE || this.isWaitingStatus(run.status)) {
      return task;
    }
    let current = task;
    if (this.hasLoadTask(this.store)) {
      try {
        current = await this.store.loadTask(task.id, context);
      } catch {
        current = task;
      }
    }
    let nextStatus: TaskRecordData['status'];
    if (
      current.status === TaskStatus.COMPLETED
      || current.status === TaskStatus.FAILED
      || current.status === TaskStatus.CANCELLED
    ) {
      nextStatus = current.status;
    } else if (current.metadata?.superseded === true || run.status === RunStatus.CANCELLED) {
      nextStatus = TaskStatus.CANCELLED;
    } else {
      nextStatus = run.status === RunStatus.COMPLETED ? TaskStatus.COMPLETED : TaskStatus.FAILED;
    }
    const updated: TaskRecordData = {
      ...current,
      status: nextStatus,
      updatedAt: nowTimestamp(),
    };
    if (this.hasSaveTask(this.store)) {
      if (diagnostic) diagnostic.stage = 'save_task_terminal';
      await this.store.saveTask(updated, context);
    }
    Object.assign(task, updated);
    return updated;
  }

  private async executeRun(input: {
    task: TaskRecordData;
    thread: ThreadMetadata;
    run: RunRecordData;
    userMessage: UserMessageItem;
    runtimeConfig: AgentRuntimeConfig;
    causalChain?: CausalChain;
    context: TContext;
    diagnostic: TaskExecutionDiagnostic;
    alreadyStarted?: boolean;
  }): Promise<{ assistant?: ThreadItem; outputSummary?: string; superseded?: true }> {
    const { task, thread, run, userMessage, causalChain, context, diagnostic } = input;
    diagnostic.stage = 'prepare_execution';
    const runtimeConfig = withInvocationAiConnections(input.runtimeConfig, context);
    const threadRef = this.threadRefFromTask(task);
    // Assistant persistence is execution work: acquire the running lease first
    // so a failure can only finish the Run through that same owner.
    if (!input.alreadyStarted && !await this.markRunStarted(run, context, diagnostic)) {
      return { superseded: true };
    }
    diagnostic.stage = 'create_assistant';
    const assistantItem = await this.createAssistantMessage(thread, context);
    diagnostic.stage = 'save_assistant_initial';
    await this.store.addThreadItem(threadRef, assistantItem, context);
    let fullText = '';
    let flushedTextLength = 0;
    let lastCancelCheckAt = Date.now();
    let runtimeError: string | undefined;
    const ownerId = resolveRunOwnerId(context);
    this.liveStepBuffer?.start(run.id, { ownerId });
    const prompt = run.prompt ?? task.prompt;
    let monitor: Awaited<ReturnType<typeof monitorRunCancellation<TContext>>> | undefined;
    let stopped = false;
    let executionActive = false;
    let renewing = false;
    let heartbeatTimer: ReturnType<typeof setInterval> | undefined;

    const stopHeartbeat = (): void => {
      stopped = true;
      executionActive = false;
      controllerHeartbeat?.stop();
      if (heartbeatTimer !== undefined) {
        clearInterval(heartbeatTimer);
        heartbeatTimer = undefined;
      }
    };

    const activeLeaseOwner = run.leaseOwner ?? this.leaseOwner;
    const controllerHeartbeat = this.store.applySuperAgentControl &&
      this.resolveAgentActorContext({ task, run, threadId: thread.id, runtimeConfig }).agentRole === 'superagent'
      ? new RunControllerHeartbeat({
        runId: run.id, leaseOwner: activeLeaseOwner, taskId: task.id, threadId: thread.id, context,
        control: this.store.applySuperAgentControl.bind(this.store),
        isLive: () => executionActive && !stopped && run.status === RunStatus.RUNNING &&
          monitor !== undefined && !monitor.signal.aborted,
      })
      : undefined;

    const renewHeartbeat = async (): Promise<void> => {
      if (renewing || stopped || run.status !== RunStatus.RUNNING || monitor?.signal.aborted) {
        return;
      }
      renewing = true;
      try {
        const now = nowTimestamp();
        const leaseExpiresAt = now + this.leaseDurationSeconds;
        if (this.store.renewRunLease) {
          const renewed = await this.store.renewRunLease({
            runId: run.id,
            leaseOwner: activeLeaseOwner,
            leaseExpiresAt,
            now,
          }, context);
          if (!renewed) controllerHeartbeat?.stop();
          if (renewed && !stopped && run.status === RunStatus.RUNNING) {
            run.heartbeatAt = renewed.heartbeatAt;
            run.leaseExpiresAt = renewed.leaseExpiresAt;
            run.updatedAt = renewed.updatedAt;
            await controllerHeartbeat?.afterRunLeaseRenewal(renewed);
          }
        }
      } catch (heartbeatError) {
        controllerHeartbeat?.stop();
        getLoggerFor(this).warn(`Failed to renew lease heartbeat for run ${run.id}: ${String(heartbeatError)}`);
      } finally {
        renewing = false;
      }
    };

    if (this.heartbeatIntervalMs > 0) {
      heartbeatTimer = setInterval(() => {
        if (renewing || stopped) {
          return;
        }
        // Both heartbeat and completion compare the live owner and RUNNING state in storage.
        // A stalled lease request must not keep the finished backend open. If it returns
        // late, the stopped guard above also prevents another controller renewal.
        void renewHeartbeat();
      }, this.heartbeatIntervalMs);
      (heartbeatTimer as { unref?: () => void }).unref?.();
    }

    try {
      diagnostic.stage = 'load_conversation';
      const conversation = await this.loadConversation(threadRef, userMessage.id, context);
      diagnostic.stage = 'retrieve_context';
      const retrievedContext = await this.retrieveRunContext({
        runId: run.id,
        threadId: thread.id,
        prompt,
        conversation,
        config: runtimeConfig,
        context,
      });
      diagnostic.stage = 'start_cancellation_monitor';
      monitor = await monitorRunCancellation({ store: this.store, runId: run.id, context });
      diagnostic.stage = 'start_backend';
      executionActive = true;
      for await (
        const event of this.executionBackend.start({
          signal: monitor.signal,
          runId: run.id,
          threadId: thread.id,
          taskId: task.id,
          ...(task.metadata?.budget ? { budget: task.metadata.budget as SuperAgentBudgetLimits } : {}),
          prompt,
          conversation,
          retrievedContext,
          config: runtimeConfig,
          authBindingId: task.authBinding?.id,
          causalChain,
          context: context as StoreContext,
        })
      ) {
        const isStreamingChunk = event.type === 'text' || event.type === 'activity';
        if (monitor.signal.aborted) {
          if (monitor.cancelRequestedAt !== undefined) {
            run.cancelRequestedAt = monitor.cancelRequestedAt;
          }
          break;
        }
        if (!isStreamingChunk || Date.now() - lastCancelCheckAt >= CANCEL_SAFETY_CHECK_INTERVAL_MS) {
          if (!isStreamingChunk) {
            diagnostic.stage = 'read_current_run';
            const latest = await this.store.loadRun(run.id, context);
            lastCancelCheckAt = Date.now();
            if (latest.cancelRequestedAt) {
              run.cancelRequestedAt = latest.cancelRequestedAt;
              break;
            }
          }
        }
        if (event.type === 'activity') continue;
        if (event.type === 'text') {
          fullText += event.text;
          this.appendLiveTextDelta(run, event.text, ownerId);
          continue;
        }

        if (event.type === 'auth_required') {
          flushedTextLength = await this.flushBufferedTextStep(run, fullText, flushedTextLength, context, diagnostic);
          diagnostic.stage = 'append_auth_step';
          await this.appendRunStep(run, RunStepType.AUTH_REQUIRED, context, {
            message: event.message,
            data: {
              method: event.method,
              url: event.url,
              options: event.options,
            },
          });
          diagnostic.stage = 'start_backend';
          continue;
        }

        if (event.type === 'tool_call') {
          flushedTextLength = await this.flushBufferedTextStep(run, fullText, flushedTextLength, context, diagnostic);
          diagnostic.stage = 'append_tool_step';
          await this.appendRunStep(run, RunStepType.TOOL_CALL, context, {
            message: event.name,
            data: {
              requestId: event.requestId,
              name: event.name,
              arguments: event.arguments,
            },
          });
          const toolItem: ClientToolCallItem = {
            id: this.store.generateItemId('client_tool_call', thread, context), thread_id: thread.id,
            type: 'client_tool_call', name: event.name, arguments: event.arguments,
            call_id: event.requestId, status: 'pending', created_at: nowTimestamp(),
            metadata: { runId: run.id, assistantItemId: assistantItem.id },
          };
          diagnostic.stage = 'save_tool_item';
          await this.store.addThreadItem(threadRef, toolItem, context);
          diagnostic.stage = 'persist_approval';
          const approvalIri = await persistRunApproval({ store: this.store, run, event, context });
          const waiting = { ...run, metadata: { ...run.metadata, assistantItemId: assistantItem.id,
            waitingTool: { itemId: toolItem.id, requestId: event.requestId, name: event.name, ...(approvalIri ? { approval: approvalIri } : {}) } } };
          stopHeartbeat();
          diagnostic.stage = 'persist_waiting';
          if (!await this.finishRun(waiting, RunStatus.WAITING_INPUT, context, `Tool call ${event.name} requires steering`, undefined, diagnostic)) {
            return { superseded: true };
          }
          Object.assign(run, waiting);
          this.liveStepBuffer?.markCompleted(run.id);
          assistantItem.status = 'incomplete';
          assistantItem.content = [{ type: 'output_text', text: fullText }];
          diagnostic.stage = 'save_waiting_assistant';
          await this.store.saveItem(threadRef, assistantItem, context);
          return { assistant: assistantItem, outputSummary: fullText };
        }

        if (event.type === 'waiting_runner') {
          flushedTextLength = await this.flushBufferedTextStep(run, fullText, flushedTextLength, context, diagnostic);
          runtimeError = event.message;
          stopHeartbeat();
          diagnostic.stage = 'persist_waiting';
          if (!await this.finishRun(run, RunStatus.WAITING_RUNNER, context, event.message, undefined, diagnostic)) {
            return { superseded: true };
          }
          diagnostic.stage = 'append_waiting_step';
          await this.appendRunStep(run, RunStepType.WAITING_RUNNER, context, {
            message: event.message,
            data: { workspace: event.workspace },
          });
          this.liveStepBuffer?.markCompleted(run.id);
          assistantItem.status = 'incomplete';
          assistantItem.content = [{ type: 'output_text', text: fullText }];
          diagnostic.stage = 'save_waiting_assistant';
          await this.store.saveItem(threadRef, assistantItem, context);
          return { assistant: assistantItem, outputSummary: fullText };
        }

        flushedTextLength = await this.flushBufferedTextStep(run, fullText, flushedTextLength, context, diagnostic);
        diagnostic.failure ??= { code: 'TASK_RUNTIME_ERROR', stage: 'start_backend', status: 'failed' };
        runtimeError = event.message;
        diagnostic.stage = 'append_runtime_error';
        await this.appendRunStep(run, RunStepType.ERROR, context, {
          message: event.message,
        });
        break;
      }

    } catch (error) {
      if (diagnostic.outcomeCommitted) throw error;
      if (!monitor?.signal.aborted) {
        diagnostic.failure ??= { code: 'TASK_EXECUTION_ERROR', stage: diagnostic.stage, status: 'failed' };
        runtimeError = String(error);
      }
    } finally {
      stopHeartbeat();
      monitor?.dispose();
    }

    if (monitor?.error) {
      diagnostic.failure ??= { code: 'TASK_STATE_READ_ERROR', stage: 'read_current_run', status: 'failed' };
      runtimeError = `Unable to read execution state: ${String(monitor.error)}`;
    }
    flushedTextLength = await this.flushBufferedTextStep(run, fullText, flushedTextLength, context, diagnostic);
    assistantItem.content = [{ type: 'output_text', text: fullText }];
    diagnostic.stage = 'persist_terminal';
    if (!await this.finishRun(
      run,
      runtimeError ? RunStatus.FAILED : RunStatus.COMPLETED,
      context,
      runtimeError,
      diagnostic.failure,
      diagnostic,
    )) return { superseded: true };
    this.liveStepBuffer?.markCompleted(run.id);
    diagnostic.stage = 'save_terminal_assistant';
    assistantItem.status = run.status === RunStatus.COMPLETED ? 'completed' : 'incomplete';
    await this.store.saveItem(threadRef, assistantItem, context);
    return { assistant: assistantItem, outputSummary: fullText };
  }

  private async retrieveRunContext(input: {
    runId: string;
    threadId: string;
    prompt: string;
    conversation: RunConversationMessage[];
    config: AgentRuntimeConfig;
    context: TContext;
  }): Promise<RunRetrievedContext | undefined> {
    const retrieved = await this.contextRetriever?.retrieve(input);
    if (!retrieved || retrieved.items.length === 0) {
      return undefined;
    }
    return retrieved;
  }

  private async ensureThread(task: TaskRecordData, context: TContext): Promise<ThreadMetadata> {
    const threadRef = this.threadRefFromTask(task);
    try {
      return await this.store.loadThread(threadRef, context);
    } catch {
      const now = nowTimestamp();
      const taskParentKey = this.resolveTaskThreadParentKey(task);
      const metadata: ThreadMetadata = {
        id: this.extractThreadId(task.thread),
        parent: `task/index.ttl#${taskParentKey}`,
        title: task.title,
        status: { type: 'active' },
        workspace: task.workspace,
        created_at: now,
        updated_at: now,
        metadata: {
          task: task.id,
          runtime: {
            workspace: task.workspace,
            runner: this.parseRunner(task.runner),
          },
        },
      };
      await this.store.saveThread(metadata, context);
      return metadata;
    }
  }

  private async createRun(
    task: TaskRecordData,
    prompt: string,
    userMessage: UserMessageItem,
    context: TContext,
    trigger: {
      kind: string;
      scheduledFor?: number;
      eventName?: string;
      payload?: Record<string, unknown>;
      causalChain?: CausalChain;
    },
    options?: {
      causalChain?: CausalChain;
      resolvedRuntimeConfig?: AgentRuntimeConfig;
      preallocated?: { runId: string; createdAt: number };
      claimedRunId?: string;
    },
  ): Promise<RunRecordData> {
    const { causalChain: _triggerCausalChain, ...persistedTrigger } = trigger;
    const run = this.buildRun(
      task,
      prompt,
      userMessage,
      trigger,
      options?.preallocated?.runId ?? options?.claimedRunId,
      options,
    );
    await this.store.saveRun(run, context);
    await this.recordRunCreated(run, task, persistedTrigger, context);
    return run;
  }

  private async recordRunCreated(
    run: RunRecordData, task: TaskRecordData, trigger: unknown, context: TContext,
  ): Promise<void> {
    await this.appendRunStep(run, RunStepType.CREATED, context, {
      message: 'Task run created',
      data: {
        task: run.task,
        thread: run.thread,
        workspace: run.workspace,
        runner: run.runner,
        trigger,
        authBinding: task.authBinding,
      },
    });
  }

  private buildRun(
    task: TaskRecordData,
    prompt: string,
    userMessage: UserMessageItem,
    trigger: {
      kind: string;
      scheduledFor?: number;
      eventName?: string;
      payload?: Record<string, unknown>;
      causalChain?: CausalChain;
    },
    claimedRunId?: string,
    options?: {
      causalChain?: CausalChain;
      resolvedRuntimeConfig?: AgentRuntimeConfig;
      preallocated?: { runId: string; createdAt: number };
    },
  ): RunRecordData {
    const now = options?.preallocated?.createdAt ?? (claimedRunId ? userMessage.created_at : nowTimestamp());
    const taskParentKey = this.resolveTaskThreadParentKey(task);
    const taskMeta = task.metadata ?? {};
    const { causalChain: _triggerCausalChain, ...persistedTrigger } = trigger;
    const runtimeConfig = options?.resolvedRuntimeConfig ?? this.buildRuntimeConfig(task);
    const causalChain = options?.causalChain;
    return {
      id: options?.preallocated?.runId ?? claimedRunId ?? generateRunResourceId({
        key: generateId('run'),
        parentKind: 'task',
        parentKey: taskParentKey,
        createdAt: now,
      }),
      task: task.id,
      thread: task.thread,
      workspace: task.workspace,
      status: RunStatus.QUEUED,
      runner: task.runner,
      prompt,
      metadata: {
        taskId: task.id,
        threadId: this.extractThreadId(task.thread),
        userMessageId: userMessage.id,
        runtimeConfig: toPersistedAgentRuntimeConfig(runtimeConfig),
        authBinding: task.authBinding,
        authBindingId: task.authBinding?.id,
        trigger: persistedTrigger,
        ...(typeof taskMeta.agentId === 'string' && taskMeta.agentId.trim().length > 0
          ? { agentId: taskMeta.agentId.trim() }
          : {}),
        ...(runtimeConfig.agentRole
          ? { agentRole: runtimeConfig.agentRole }
          : (taskMeta.agentRole === 'superagent' || taskMeta.agentRole === 'worker'
            ? { agentRole: taskMeta.agentRole }
            : {})),
        ...(typeof taskMeta.parentTaskId === 'string' && taskMeta.parentTaskId.trim().length > 0
          ? { parentTaskId: taskMeta.parentTaskId.trim() }
          : {}),
        ...(typeof taskMeta.parentRunId === 'string' && taskMeta.parentRunId.trim().length > 0
          ? { parentRunId: taskMeta.parentRunId.trim() }
          : {}),
        ...(typeof taskMeta.notifyAgentId === 'string' && taskMeta.notifyAgentId.trim().length > 0
          ? { notifyAgentId: taskMeta.notifyAgentId.trim() }
          : {}),
        ...(taskMeta.budget ? { budget: taskMeta.budget } : {}),
        ...(causalChain ? { causalChain } : {}),
      },
      createdAt: now,
      updatedAt: now,
    };
  }

  private async markRunStarted(run: RunRecordData, context: TContext, diagnostic: TaskExecutionDiagnostic): Promise<boolean> {
    diagnostic.stage = 'mark_run_started';
    if (run.status !== RunStatus.QUEUED || run.cancelRequestedAt !== undefined) return false;
    const now = nowTimestamp();
    diagnostic.stage = 'save_started';
    const started = await this.store.startClaimedRun({
      runId: run.id, leaseOwner: this.leaseOwner, now, acquireUntil: now + this.leaseDurationSeconds,
    }, context);
    if (!started) return false;
    Object.assign(run, started);
    await this.recordRunStarted(run, context, diagnostic);
    return true;
  }

  private async recordRunStarted(run: RunRecordData, context: TContext, diagnostic: TaskExecutionDiagnostic): Promise<void> {
    diagnostic.stage = 'update_started_session';
    await updateRunApprovalSession(this.store, run, 'active', context);
    diagnostic.stage = 'append_started_step';
    await this.appendRunStep(run, RunStepType.STARTED, context, {
      message: 'Task run started',
    });
  }

  private async finishRun(
    run: RunRecordData,
    status: RunRecordData['status'],
    context: TContext,
    error?: string,
    failure?: TaskRunFailureDiagnostic,
    diagnostic?: TaskExecutionDiagnostic,
  ): Promise<boolean> {
    const owner = run.leaseOwner;
    if (!owner) return false;
    const now = nowTimestamp();
    const proposed: RunRecordData = {
      ...run,
      status,
      completedAt: this.isWaitingStatus(status) ? undefined : now,
      leaseOwner: undefined,
      leaseExpiresAt: undefined,
      heartbeatAt: now,
      updatedAt: now,
      error,
      ...(status === RunStatus.FAILED && failure && { metadata: { ...run.metadata, failureDiagnostic: failure } }),
    };
    // The store verifies the running lease and may preserve a concurrent
    // cancellation. A refusal never changes the caller or publishes an outcome.
    if (!await this.store.finishOwnedRun(proposed, owner, context)) return false;
    Object.assign(run, proposed);
    if (diagnostic) diagnostic.outcomeCommitted = true;
    status = run.status;
    error = run.error;
    await updateRunApprovalSession(this.store, run, status === 'waiting_input' || status === 'waiting_runner' ? 'paused' : status === 'failed' ? 'error' : 'completed', context);
    await this.appendRunStep(
      run,
      this.stepTypeForStatus(status),
      context,
      {
        message: error ?? `Run ${status}`,
        data: { status },
      },
    );
    return true;
  }

  private isWaitingStatus(status: RunRecordData['status']): boolean {
    return status === RunStatus.WAITING_INPUT || status === RunStatus.WAITING_RUNNER;
  }

  private stepTypeForStatus(status: RunRecordData['status']): RunStepRecordData['type'] {
    if (status === RunStatus.COMPLETED) {
      return RunStepType.COMPLETED;
    }
    if (status === RunStatus.CANCELLED) {
      return RunStepType.CANCELLED;
    }
    if (status === RunStatus.WAITING_INPUT) {
      return RunStepType.WAITING_INPUT;
    }
    if (status === RunStatus.WAITING_RUNNER) {
      return RunStepType.WAITING_RUNNER;
    }
    return RunStepType.FAILED;
  }

  private appendLiveTextDelta(run: RunRecordData, text: string, ownerId?: string): void {
    if (!this.liveStepBuffer) {
      return;
    }
    const createdAt = nowTimestamp();
    this.liveStepBuffer.append(run.id, {
      id: generateRunStepResourceId({
        key: generateId('run-step'),
        runId: run.id,
        createdAt,
      }),
      runId: run.id,
      run: run.id,
      type: RunStepType.TEXT_DELTA,
      message: text,
      data: { delta: text, liveBufferOnly: true },
      createdAt,
    }, ownerId);
  }

  private async flushBufferedTextStep(
    run: RunRecordData,
    fullText: string,
    flushedLength: number,
    context: TContext,
    diagnostic: TaskExecutionDiagnostic,
  ): Promise<number> {
    if (fullText.length <= flushedLength) {
      return flushedLength;
    }
    const pendingText = fullText.slice(flushedLength);
    diagnostic.stage = 'append_text_step';
    const createdAt = nowTimestamp();
    const step: RunStepRecordData = {
      id: generateRunStepResourceId({
        key: generateId('run-step'),
        runId: run.id,
        createdAt,
      }),
      runId: run.id,
      run: run.id,
      type: RunStepType.TEXT_DELTA,
      message: pendingText,
      data: { delta: pendingText },
      createdAt,
    };
    await this.store.appendRunStep(step, context);
    this.liveStepBuffer?.consolidateTextDelta(run.id, step, RunStepType.TEXT_DELTA);
    diagnostic.stage = 'start_backend';
    return fullText.length;
  }

  private async appendRunStep(
    run: RunRecordData,
    type: RunStepRecordData['type'],
    context: TContext,
    options: {
      message?: string;
      data?: Record<string, unknown>;
    } = {},
  ): Promise<void> {
    const createdAt = nowTimestamp();
    const step: RunStepRecordData = {
      id: generateRunStepResourceId({
        key: generateId('run-step'),
        runId: run.id,
        createdAt,
      }),
      runId: run.id,
      run: run.id,
      type,
      message: options.message,
      data: options.data,
      createdAt,
    };
    await this.store.appendRunStep(step, context);
    this.liveStepBuffer?.append(run.id, step, resolveRunOwnerId(context));
  }

  private async createUserMessage(
    threadRef: ThreadRef,
    task: TaskRecordData,
    context: TContext,
    prompt: string,
  ): Promise<UserMessageItem> {
    const thread = await this.store.loadThread(threadRef, context);
    return {
      id: this.store.generateItemId('user_message', thread, context),
      thread_id: thread.id,
      type: 'user_message',
      content: [{ type: 'input_text', text: prompt }],
      created_at: nowTimestamp(),
    };
  }

  private async createAssistantMessage(
    thread: ThreadMetadata,
    context: TContext,
  ): Promise<AssistantMessageItem> {
    return {
      id: this.store.generateItemId('assistant_message', thread, context),
      thread_id: thread.id,
      type: 'assistant_message',
      content: [{ type: 'output_text', text: '' }],
      status: 'in_progress',
      created_at: nowTimestamp(),
    };
  }

  private async loadConversation(
    threadRef: ThreadRef,
    currentUserMessageId: string,
    context: TContext,
  ): Promise<Array<{ role: 'user' | 'assistant'; text: string; createdAt: number }>> {
    const items = await this.store.loadThreadItems(threadRef, undefined, 1000, 'asc', context);
    const conversation: Array<{ role: 'user' | 'assistant'; text: string; createdAt: number }> = [];

    for (const item of items.data) {
      if (item.id === currentUserMessageId) {
        break;
      }
      if (item.type === 'user_message') {
        const text = item.content
          .filter((content) => content.type === 'input_text')
          .map((content) => content.text)
          .join('\n')
          .trim();
        if (text) {
          conversation.push({ role: 'user', text, createdAt: item.created_at });
        }
        continue;
      }
      if (item.type === 'assistant_message' && item.status !== 'in_progress') {
        const text = item.content
          .filter((content) => content.type === 'output_text')
          .map((content) => content.text)
          .join('\n')
          .trim();
        if (text) {
          conversation.push({ role: 'assistant', text, createdAt: item.created_at });
        }
      }
    }

    return conversation;
  }

  private resolveCausalChainForTrigger(
    task: TaskRecordData,
    trigger: {
      payload?: Record<string, unknown>;
      causalChain?: CausalChain;
    },
  ): CausalChain | undefined {
    const taskChain = readCausalChain(task.metadata?.causalChain);
    const incomingRaw = trigger.causalChain ?? trigger.payload?.causalChain;
    const incomingChain = readCausalChain(incomingRaw);
    const resolved = taskChain && incomingChain
      ? preserveCausalChainAcrossMessage(taskChain, incomingChain, 'event')
      : incomingChain ?? taskChain;

    if (resolved && resolved.hopCount > resolved.maxHops) {
      throw new CausalChainError(
        'CAUSAL_CHAIN_MAX_HOPS_EXCEEDED',
        `CausalChain hopCount (${resolved.hopCount}) exceeds maxHops (${resolved.maxHops}) for task ${task.id}`,
        { chain: resolved },
      );
    }
    return resolved;
  }

  private async emitRunFinishedIfTerminal(input: {
    task: TaskRecordData;
    run: RunRecordData;
    outputSummary?: string;
    error?: string;
    context: TContext;
  }): Promise<void> {
    if (!isTerminalRunStatus(input.run.status)) {
      return;
    }
    if (!this.onRunFinished && !this.executionBackend.emitRunFinished) {
      return;
    }
    const event = buildRunFinishedEvent({
      run: input.run,
      status: input.run.status,
      outputSummary: input.outputSummary,
      error: input.error ?? input.run.error,
      taskMetadata: input.task.metadata,
      context: input.context as StoreContext,
    });
    if (this.onRunFinished) {
      await this.onRunFinished(event, input.context);
    }
    if (this.executionBackend.emitRunFinished) {
      await this.executionBackend.emitRunFinished(event, input.context as StoreContext);
    }
  }

  private async buildRuntimeConfigForExecution(
    task: TaskRecordData,
    context: TContext,
  ): Promise<AgentRuntimeConfig> {
    const base = this.buildRuntimeConfig(task);
    const meta = task.metadata ?? {};
    const agentId = typeof meta.agentId === 'string' && meta.agentId.trim().length > 0
      ? meta.agentId.trim()
      : undefined;
    const explicitRole: AgentRole | undefined = meta.agentRole === 'superagent' || meta.agentRole === 'worker'
      ? meta.agentRole
      : undefined;
    const allowedTools = Array.isArray(meta.allowedTools)
      ? meta.allowedTools.filter((item): item is string => typeof item === 'string')
      : undefined;
    const disallowedTools = Array.isArray(meta.disallowedTools)
      ? meta.disallowedTools.filter((item): item is string => typeof item === 'string')
      : undefined;
    const model = typeof meta.model === 'string' && meta.model.trim().length > 0
      ? meta.model.trim()
      : undefined;

    if (!agentId && !explicitRole && !allowedTools?.length && !disallowedTools?.length && !model) {
      return base;
    }

    const profile = agentId
      ? await this.agentProfileResolver(agentId, context)
      : null;

    return mergeAgentProfileIntoRuntimeConfig({
      runtimeConfig: base,
      agentId,
      profile,
      explicitRole,
      allowedTools,
      disallowedTools,
      model,
    });
  }

  private buildRuntimeConfig(task: TaskRecordData): AgentRuntimeConfig {
    if (!isWorkspaceRef(task.workspace)) {
      throw new Error('Task workspace reference is required');
    }
    const role = task.metadata?.agentRole;
    const agentRole: AgentRole | undefined = role === 'superagent' || role === 'worker' ? role : undefined;
    return {
      workspace: task.workspace,
      runner: this.parseRunner(task.runner),
      ...(agentRole ? { agentRole } : {}),
    };
  }

  /**
   * Parse the persisted Task runner without redirecting it to another executor.
   * An unknown reference is refused instead of silently becoming Pi, and AGY is
   * ACP-only, so `pi:agy` can never start the Pi runtime.
   */
  private parseRunner(runner: string): { protocol: RunnerProtocol; type: RunnerType } {
    const parsed = parseRunnerReference(runner);
    if (!parsed) {
      throw new Error(`Unsupported Task runner reference: ${runner}`);
    }
    return parsed;
  }

  private computeNextIntervalRunAt(task: TaskRecordData, from: number): number | undefined {
    if (!task.intervalSeconds || task.intervalSeconds <= 0) {
      return undefined;
    }
    return from + task.intervalSeconds;
  }

  private computeNextCronRunAt(task: TaskRecordData, from: number): number {
    return nextCronOccurrence(task.cron ?? '', from);
  }

  private threadRefFromTask(task: TaskRecordData): ThreadRef {
    const parsed = this.parseThreadResource(task.thread);
    if (parsed) {
      return parsed;
    }
    return toThreadRef({
      thread_id: this.extractThreadId(task.thread),
    });
  }

  private resolveTaskThreadParentKey(task: TaskRecordData): string {
    const threadId = this.extractThreadId(task.thread);
    const match = threadId.match(/^task\/([^/]+)\//);
    return match ? decodeURIComponent(match[1]) : extractResourceLocalId(task.id);
  }

  private parseThreadResource(thread: string): ThreadRef | undefined {
    if (!/^https?:\/\//.test(thread)) {
      return undefined;
    }
    try {
      const url = new URL(thread);
      const match = url.pathname.match(/\/\.data\/(?:chat|task)\/([^/]+)\/index\.ttl$/);
      return match
        ? { thread_id: thread as `http://${string}` | `https://${string}` }
        : { thread_id: thread as `http://${string}` | `https://${string}` };
    } catch {
      return undefined;
    }
  }

  private extractThreadId(thread: string): string {
    const dataMarker = '/.data/';
    if (/^https?:\/\//.test(thread)) {
      try {
        const url = new URL(thread);
        const markerIndex = url.pathname.indexOf(dataMarker);
        if (markerIndex >= 0 && url.hash) {
          return `${url.pathname.slice(markerIndex + dataMarker.length)}${url.hash}`;
        }
        return url.hash.startsWith('#') ? decodeURIComponent(url.hash.slice(1)) : thread;
      } catch {
        return thread;
      }
    }
    if (thread.includes(dataMarker)) {
      return thread.slice(thread.indexOf(dataMarker) + dataMarker.length);
    }
    const urnMarker = 'urn:xpod:thread:';
    if (thread.startsWith(urnMarker)) {
      const parts = thread.slice(urnMarker.length).split(':');
      return parts.length > 1 ? decodeURIComponent(parts[1]) : decodeURIComponent(parts[0]);
    }
    return thread;
  }

  private hasSaveTask(value: unknown): value is { saveTask(task: TaskRecordData, context: TContext): Promise<void> } {
    return typeof (value as { saveTask?: unknown }).saveTask === 'function';
  }

  private hasLoadTask(value: unknown): value is { loadTask(taskId: string, context: TContext): Promise<TaskRecordData> } {
    return typeof (value as { loadTask?: unknown }).loadTask === 'function';
  }
}
