import { SuperAgentOrchestrationError } from '../runs/SuperAgentTools';
import { assertWorkerSpecificationLocation } from '../runs/WorkerSpecification';
import { placedOnceWorkerInvocation } from '../runs/ScheduledLocalRun';
import { withTaskResumeStage } from './TaskResumeDiagnostics';
import { updateRunApprovalSession } from '../runs/RunApproval';
import { cancelRun } from '../runs/RunCancellation';
import { parseRunnerReference } from '../runs/AgentRuntimeTypes';
import { nextCronOccurrence } from './cron';
import { DEFAULT_TASK_AGENT } from './TaskAgentBinding';
import type { ChatKitStore, StoreContext } from '../chatkit/store';
import type { ThreadMetadata } from '../chatkit/types';
import {
  generateId,
  nowTimestamp,
  toThreadRef,
} from '../chatkit/types';
import type { RunExecutionBackend, RunFinishedCallback, RunContextRetriever } from '../runs/RunExecutionBackend';
import type { RunLiveStepBuffer } from '../runs/RunLiveStepBuffer';
import type { AgentRole } from '../runs/AgentRuntimeTypes';
import { canDeviceExecuteAgentRole, type DeviceRole } from '../runs/DeviceRolePolicy';
import type { PodAgentProfileResolver } from '../runs/AgentProfileResolver';
import {
  advanceCausalChain,
  CausalChainError,
  DEFAULT_CAUSAL_CHAIN_MAX_VISITS_PER_AGENT,
  readCausalChain,
  type CausalChain,
} from '../runs/CausalChain';
import { extractResourceLocalId, type RunStore } from '../runs/store';
import { isWorkspaceRef, type WorkspaceRef } from '../workspace/types';
import { TaskMaterializer, type ManualTaskRunInvocation, type MaterializedTaskRun, type TaskMaterializerOptions } from './TaskMaterializer';
import { TaskStatus, TaskTriggerKind, type TaskTriggerKindType } from './schema';
import type { TaskAuthBindingSnapshot } from './TaskAuthBinding';
import { generateTaskResourceId, hasEndedTaskStatus, isRecurringTaskTrigger, sameTaskAuthBinding, taskExecutionDevice, TASK_EXECUTION_DEVICE_METADATA, type TaskListOptions, type TaskRecordData, type TaskStore } from './store';
import type { AiConnectionsInvocationKeyIssuer } from '../ai-gateway/auth/AiConnectionsInvocationKeyIssuer';

export interface CreateTaskInput {
  title?: string;
  assignedTo?: string;
  source?: string;
  specification?: string;
  /** Host-owned recheck immediately before publishing and starting a child Task. */
  checkWorkerAdmission?: () => Promise<void>;
  prompt: string;
  workspace: WorkspaceRef;
  runner?: string;
  executionDeviceId?: string;
  triggerKind?: TaskTriggerKindType;
  cron?: string;
  intervalSeconds?: number;
  eventName?: string;
  startAt?: number;
  authBinding: TaskAuthBindingSnapshot;
  parentTaskId?: string;
  parentRunId?: string;
  notifyAgentId?: string;
  agentId?: string;
  agentRole?: AgentRole;
  causalChain?: CausalChain;
  parentCausalChain?: CausalChain;
  /** For ONCE tasks, return immediately with the queued Run while execution proceeds in background. */
  background?: boolean;
  /** Stable key for a creation that may be replayed: the same key always names the same Task and its Run. */
  idempotencyKey?: string;
  workKey?: string;
  workDigest?: string;
  /** Revalidate the caller's operation authority before admission and before execution. */
  verifyDispatch?: () => Promise<void>;
  /** Winner-only side effects, after admission and the final authority check. */
  beforeWorkerStart?: () => Promise<void>;
  metadata?: Record<string, unknown>;
}

export interface CreateTaskResult {
  task: TaskRecordData;
  run?: MaterializedTaskRun['run'];
  superseded?: true;
  replayed?: true;
  /** Admission exists but no durable execution receipt is available. Never restart implicitly. */
  dispatchPending?: true;
}

export interface TaskServiceOptions<TContext = StoreContext> {
  store: ChatKitStore<TContext> & RunStore<TContext> & TaskStore<TContext>;
  executionBackend?: RunExecutionBackend;
  executeRuns?: boolean;
  bindExecutionDevice?(input: Pick<TaskRecordData, 'id' | 'workspace' | 'runner' | 'authBinding'> & { deviceId: string },
    context: TContext): Promise<boolean>;
  verifyTaskExecutionBinding?: TaskServiceOptions<TContext>['bindExecutionDevice'];
  resolveDeviceRole?(deviceId: string, context: TContext): Promise<DeviceRole | undefined>;
  contextRetriever?: RunContextRetriever<TContext>;
  aiConnectionInvocationKeyIssuer?: Pick<AiConnectionsInvocationKeyIssuer, 'issue'>;
  requireAiConnectionsInvocationKeyIssuer?: boolean;
  agentProfileResolver?: PodAgentProfileResolver<TContext>;
  onRunFinished?: RunFinishedCallback<TContext>;
  leaseOwner?: string;
  leaseDurationSeconds?: number;
  heartbeatIntervalMs?: number;
  /** This installation's local device id; bound local `file://` tasks may run inline here. */
  localInlineDeviceId?: string;
  localInlinePodOrigin?: string;
  resolveScheduledDevice?: TaskMaterializerOptions<TContext>['resolveScheduledDevice'];
  liveStepBuffer?: RunLiveStepBuffer;
  acceptsScheduledTask?(task: TaskRecordData, context: TContext): boolean;
  listScheduledTasks?(options: TaskListOptions, context: TContext): Promise<TaskRecordData[]>;
}

export class TaskService<TContext = StoreContext> {
  private readonly store: ChatKitStore<TContext> & RunStore<TContext> & TaskStore<TContext>;
  private readonly materializer: TaskMaterializer<TContext>;

  public constructor(private readonly options: TaskServiceOptions<TContext>) {
    this.store = options.store;
    this.materializer = new TaskMaterializer({
      store: options.store,
      executionBackend: options.executionBackend,
      executeRuns: options.executeRuns,
      contextRetriever: options.contextRetriever,
      aiConnectionInvocationKeyIssuer: options.aiConnectionInvocationKeyIssuer,
      requireAiConnectionsInvocationKeyIssuer: options.requireAiConnectionsInvocationKeyIssuer,
      agentProfileResolver: options.agentProfileResolver,
      onRunFinished: options.onRunFinished,
      leaseOwner: options.leaseOwner,
      leaseDurationSeconds: options.leaseDurationSeconds,
      heartbeatIntervalMs: options.heartbeatIntervalMs,
      localInlineDeviceId: options.localInlineDeviceId,
      localInlinePodOrigin: options.localInlinePodOrigin,
      resolveScheduledDevice: options.resolveScheduledDevice,
      liveStepBuffer: options.liveStepBuffer,
    });
  }

  public async createTask(input: CreateTaskInput, context: TContext): Promise<CreateTaskResult> {
    if (!input.prompt.trim()) {
      throw new Error('Task prompt is required');
    }
    if (!isWorkspaceRef(input.workspace)) {
      throw new Error('Task workspace reference is required');
    }

    const triggerKind = input.triggerKind ?? TaskTriggerKind.ONCE;
    this.validateTrigger(input, triggerKind);
    const authBinding = this.normalizeAuthBinding(input.authBinding);
    const runner = input.runner ?? DEFAULT_TASK_AGENT.runner;
    const versionFields = ['specEtag', 'specRevision', 'acknowledgedSpecEtag', 'acknowledgedSpecRevision'];
    if (versionFields.some(key => key in input || (input.metadata && key in input.metadata))
      || input.metadata?.specification !== undefined) {
      throw new Error('Task creation cannot supply execution specification versions');
    }
    if (input.specification !== undefined) {
      const auth = (context as StoreContext | undefined)?.auth as { type?: string; authorizedPodUrl?: string } | undefined;
      if (auth?.type !== 'solid' || !auth.authorizedPodUrl) {
        throw new Error('Specification tracking requires a verified Pod root');
      }
      assertWorkerSpecificationLocation(input.specification, input.workspace, auth.authorizedPodUrl);
      if (runner !== 'pi:pi' || !input.executionDeviceId?.trim()) {
        throw new Error('Specification tracking requires a selected Pi execution device');
      }
    }
    if (input.metadata?.[TASK_EXECUTION_DEVICE_METADATA] !== undefined) {
      throw new Error('Task execution must be assigned by a device');
    }
    const agentId = input.agentId?.trim()
      || (typeof input.metadata?.agentId === 'string' && input.metadata.agentId.trim().length > 0
        ? input.metadata.agentId.trim()
        : undefined);
    const parentTaskId = input.parentTaskId?.trim()
      || (typeof input.metadata?.parentTaskId === 'string' && input.metadata.parentTaskId.trim().length > 0
        ? input.metadata.parentTaskId.trim()
        : undefined);
    const parentRunId = input.parentRunId?.trim()
      || (typeof input.metadata?.parentRunId === 'string' && input.metadata.parentRunId.trim().length > 0
        ? input.metadata.parentRunId.trim()
        : undefined);
    const notifyAgentId = input.notifyAgentId?.trim()
      || (typeof input.metadata?.notifyAgentId === 'string' && input.metadata.notifyAgentId.trim().length > 0
        ? input.metadata.notifyAgentId.trim()
        : undefined);
    const agentRole = input.agentRole
      ?? (input.metadata?.agentRole === 'superagent' || input.metadata?.agentRole === 'worker'
        ? input.metadata.agentRole
        : undefined);
    const stableWork = input.workKey !== undefined || input.workDigest !== undefined;
    if (stableWork && (!input.workKey?.trim() || !input.workDigest?.trim() || !input.idempotencyKey?.trim()
      || triggerKind !== TaskTriggerKind.ONCE || agentRole !== 'worker' || !parentTaskId)) {
      throw new Error('Stable Worker admission requires workKey, workDigest, idempotencyKey and a one-shot parented Worker');
    }
    if (stableWork && (!this.store.admitWorkerTask || !this.store.loadCommittedTask)) {
      throw new Error('Stable Worker admission requires atomic admission and authoritative Task reads');
    }
    const resolvedCausalChain = this.resolveCreateTaskCausalChain(input, {
      agentId: agentId ?? runner,
      parentTaskId,
      parentRunId,
    });

    const now = nowTimestamp();
    const taskId = generateTaskResourceId({
      key: input.idempotencyKey ? `task_${input.idempotencyKey}` : generateId('task'),
      createdAt: now,
    });
    const existing = input.idempotencyKey ? await this.findCommittedTask(taskId, context) : undefined;
    if (existing && !stableWork && existing.specification !== input.specification) {
      throw new Error('This Task already selects another specification');
    }
    await input.checkWorkerAdmission?.();
    if (existing && !stableWork) {
      return this.resumeCreatedTask(existing, context, input.background, input.checkWorkerAdmission);
    }
    const deviceId = input.executionDeviceId;
    const validRunner = Boolean(parseRunnerReference(runner));
    const placedWorker = triggerKind === TaskTriggerKind.ONCE && agentRole === 'worker' && Boolean(parentTaskId) && validRunner;
    const placedSuperAgent = triggerKind === TaskTriggerKind.ONCE && agentRole === 'superagent' && validRunner;
    const placedOnce = placedWorker || placedSuperAgent;
    const bindDevice = async () => {
      if (deviceId === undefined) return;
      const deviceRole = await this.options.resolveDeviceRole?.(deviceId, context);
      if (
        !canDeviceExecuteAgentRole(deviceRole, agentRole)
        || (triggerKind === TaskTriggerKind.ONCE && !placedOnce)
        || !await this.options.bindExecutionDevice?.({ id: taskId, workspace: input.workspace, runner, authBinding, deviceId }, context)
      ) {
        throw new Error('所选设备未授权执行此任务或访问此工作区');
      }
    };
    if (!stableWork) await bindDevice();
    const thread = await this.createTaskThread({
      taskId,
      title: input.title,
      workspace: input.workspace,
      runner,
      metadata: input.metadata,
      threadKey: input.idempotencyKey && `thread_${input.idempotencyKey}`,
      persist: !stableWork,
      context,
    });

    const task: TaskRecordData = {
      id: taskId,
      ...(stableWork ? { workKey: input.workKey, workDigest: input.workDigest } : {}),
      title: input.title,
      assignedTo: input.assignedTo ?? DEFAULT_TASK_AGENT.iri,
      source: input.source,
      ...(input.specification !== undefined && { specification: input.specification }),
      prompt: input.prompt,
      thread: thread.id,
      workspace: input.workspace,
      runner,
      status: TaskStatus.ACTIVE,
      triggerKind,
      cron: input.cron,
      intervalSeconds: input.intervalSeconds,
      eventName: input.eventName,
      nextRunAt: this.initialNextRunAt(input, triggerKind, now),
      authBinding,
      metadata: {
        ...(input.metadata ?? {}),
        authBinding,
        ...(agentId ? { agentId } : {}),
        ...(agentRole ? { agentRole } : {}),
        ...(parentTaskId ? { parentTaskId } : {}),
        ...(parentRunId ? { parentRunId } : {}),
        ...(notifyAgentId ? { notifyAgentId } : {}),
        ...(resolvedCausalChain ? { causalChain: resolvedCausalChain } : {}),
        ...(deviceId !== undefined && { [TASK_EXECUTION_DEVICE_METADATA]: deviceId }),
      },
      createdAt: now,
      updatedAt: now,
    };

    if (stableWork) {
      if (existing) return this.replayWorkerTask(existing, task, context);
      await input.verifyDispatch?.();
      await input.checkWorkerAdmission?.();
      // Only the conditional-create winner may bind a device, write a Thread or start a Run.
      // A lost write receipt may only be confirmed by an authoritative read, never another write.
      let admitted: 'created' | 'existing';
      try {
        admitted = await this.store.admitWorkerTask!(task, context);
      } catch (error) {
        const committed = await this.findCommittedTask(task.id, context);
        if (committed) return this.replayWorkerTask(committed, task, context);
        throw error;
      }
      if (admitted === 'existing') {
        const winner = await this.store.loadCommittedTask!(task.id, context);
        return this.replayWorkerTask(winner, task, context);
      }
      if (admitted !== 'created') throw new Error('Worker admission was not confirmed');
      await bindDevice();
      await this.store.saveThread(thread, context);
      await input.verifyDispatch?.();
      await input.checkWorkerAdmission?.();
      await input.beforeWorkerStart?.();
    } else {
      await input.checkWorkerAdmission?.();
      await this.store.saveTask(task, context);
    }
    await input.checkWorkerAdmission?.();
    return this.startCreatedTask(task, context, input.background, input.checkWorkerAdmission);
  }

  private async replayWorkerTask(
    task: TaskRecordData, expected: TaskRecordData, context: TContext,
  ): Promise<CreateTaskResult> {
    if (task.id !== expected.id || task.workKey !== expected.workKey || task.workDigest !== expected.workDigest
      || task.triggerKind !== TaskTriggerKind.ONCE || task.metadata?.agentRole !== 'worker'
      || task.metadata?.parentTaskId !== expected.metadata?.parentTaskId
      || task.metadata?.agentId !== expected.metadata?.agentId
      || task.metadata?.notifyAgentId !== expected.metadata?.notifyAgentId
      || task.assignedTo !== expected.assignedTo || task.prompt !== expected.prompt
      || task.workspace !== expected.workspace || task.runner !== expected.runner
      || task.specification !== expected.specification
      || taskExecutionDevice(task) !== taskExecutionDevice(expected)
      || !sameTaskAuthBinding(task.authBinding, expected.authBinding)) {
      throw new SuperAgentOrchestrationError('DISPATCH_CONFLICT',
        'The work key already belongs to a different Worker dispatch', { conflictingTaskId: task.id });
    }
    if (!task.thread) return { task, replayed: true, dispatchPending: true };
    try {
      await this.store.loadThread(toThreadRef({ thread_id: task.thread }), context);
    } catch (error) {
      if (error instanceof Error && error.message === `Thread not found: ${task.thread}`) {
        return { task, replayed: true, dispatchPending: true };
      }
      throw error;
    }
    const [listedRun] = await this.store.listRuns({ task: task.id, limit: 1 }, context);
    if (!listedRun) return { task, replayed: true, dispatchPending: true };
    let run = listedRun;
    if (this.store.loadCommittedRun) {
      try {
        run = await this.store.loadCommittedRun(listedRun.id, context);
      } catch (error) {
        if (error instanceof Error && error.message === `Run not found: ${listedRun.id}`) {
          return { task, replayed: true, dispatchPending: true };
        }
        throw error;
      }
    }
    if (run.task !== task.id || run.thread !== task.thread) {
      throw new Error('Worker execution receipt does not match its admission');
    }
    return { task, run, replayed: true };
  }

  private async startCreatedTask(task: TaskRecordData, context: TContext, background?: boolean, checkWorkerAdmission?: () => Promise<void>): Promise<CreateTaskResult> {
    if (task.triggerKind !== TaskTriggerKind.ONCE) return { task };
    if (taskExecutionDevice(task) !== undefined) return this.materializer.materializeManual(task, context, undefined, checkWorkerAdmission);
    const materialized = await this.materializer.materialize({
      task,
      context,
      background,
      trigger: {
        kind: 'once',
        scheduledFor: task.createdAt,
      },
    });
    return { task: materialized.task, run: materialized.run, ...(materialized.superseded && { superseded: true }) };
  }

  /** Finish an interrupted creation without starting a second Run. A device re-delivery is idempotent by itself. */
  private async resumeCreatedTask(task: TaskRecordData, context: TContext, background?: boolean, checkWorkerAdmission?: () => Promise<void>): Promise<CreateTaskResult> {
    if (taskExecutionDevice(task) === undefined) {
      const [run] = await this.store.listRuns({ task: task.id, limit: 1 }, context);
      if (run) return { task, run };
      if (hasEndedTaskStatus(task.status)) return { task };
    }
    return this.startCreatedTask(task, context, background, checkWorkerAdmission);
  }

  private async findCommittedTask(taskId: string, context: TContext): Promise<TaskRecordData | undefined> {
    try {
      return await (this.store.loadCommittedTask ?? this.store.loadTask).call(this.store, taskId, context);
    } catch (error) {
      // Only a confirmed absence may create the Task. An unreadable Pod must be retried.
      if (error instanceof Error && error.message === `Task not found: ${taskId}`) return undefined;
      throw error;
    }
  }

  public async loadTask(taskId: string, context: TContext): Promise<TaskRecordData> {
    return this.store.loadTask(taskId, context);
  }

  public async listTasks(context: TContext): Promise<TaskRecordData[]> {
    return this.store.listTasks({}, context);
  }

  public async createTodo(input: {
    prompt: string; workspace: WorkspaceRef; assignedTo: string; dueAt?: number;
    notes?: string; priority?: string; source?: string;
  }, context: TContext): Promise<TaskRecordData> {
    if (!input.prompt.trim() || !isWorkspaceRef(input.workspace)) {
      throw new Error('Task instruction and workspace are required');
    }
    const now = nowTimestamp();
    const task: TaskRecordData = {
      id: generateTaskResourceId(generateId('task')), title: input.prompt.trim(),
      ...input, prompt: input.prompt.trim(), thread: '', runner: '',
      triggerKind: TaskTriggerKind.ONCE, status: TaskStatus.OPEN,
      createdAt: now, updatedAt: now,
    };
    await this.store.saveTask(task, context);
    return task;
  }

  public async updateTodo(id: string, owner: string, input: {
    completed?: boolean; dueAt?: number | null; notes?: string; priority?: string;
  }, context: TContext): Promise<TaskRecordData> {
    const task = await this.store.loadTask(id, context);
    if (task.assignedTo !== owner) throw new Error('Only your own todo can be edited here');
    if (input.completed !== undefined) {
      task.status = input.completed ? TaskStatus.COMPLETED : TaskStatus.OPEN;
      task.completedAt = input.completed ? nowTimestamp() : undefined;
    }
    if (input.dueAt !== undefined) task.dueAt = input.dueAt ?? undefined;
    if (input.notes !== undefined) task.notes = input.notes;
    if (input.priority !== undefined) task.priority = input.priority;
    task.updatedAt = nowTimestamp();
    await this.store.saveTask(task, context);
    return task;
  }

  public async attachRecurringTaskExecution(
    input: { taskId: string; deviceId: string; expectedUpdatedAt: number; authBinding: TaskAuthBindingSnapshot },
    context: TContext,
  ): Promise<TaskRecordData> {
    const { attachTaskExecutionBinding, loadCommittedTask } = this.store;
    const { bindExecutionDevice, verifyTaskExecutionBinding } = this.options;
    if (!attachTaskExecutionBinding || !loadCommittedTask || !bindExecutionDevice || !verifyTaskExecutionBinding) {
      throw new Error('Task adoption requires verified device and conditional Pod storage');
    }
    const task = await loadCommittedTask.call(this.store, input.taskId, context);
    const currentGrant = task.authBinding;
    if (!currentGrant || currentGrant.status !== 'active' || input.authBinding.status !== 'active' ||
        currentGrant.webId !== input.authBinding.webId || task.runner !== DEFAULT_TASK_AGENT.runner ||
        !isRecurringTaskTrigger(task.triggerKind) ||
        (task.status !== TaskStatus.ACTIVE && task.status !== TaskStatus.BLOCKED)) {
      throw new Error('This Task cannot be adopted by Pi');
    }
    const existingDevice = taskExecutionDevice(task);
    if (existingDevice && (existingDevice !== input.deviceId || currentGrant.id !== input.authBinding.id ||
        currentGrant.clientId !== input.authBinding.clientId)) {
      throw new Error('Task already has a different execution binding');
    }
    if (!existingDevice && task.updatedAt !== input.expectedUpdatedAt) throw new Error('Task revision changed');
    const targetGrant = existingDevice ? currentGrant : input.authBinding;
    const assignment = {
      id: task.id, workspace: task.workspace, runner: task.runner, deviceId: input.deviceId, authBinding: targetGrant,
    };
    if (!await verifyTaskExecutionBinding(assignment, context)) throw new Error('Selected device cannot execute this Task');
    const request = {
      taskId: task.id, deviceId: input.deviceId, runner: task.runner, workspace: task.workspace,
      expectedUpdatedAt: input.expectedUpdatedAt, expectedAuthBinding: currentGrant,
      replacementAuthBinding: targetGrant,
    };
    const attached = await attachTaskExecutionBinding.call(this.store, request, context);
    if (attached.outcome !== 'certified') throw new Error(`Task binding was not confirmed: ${attached.reason}`);
    if (attached.certificate.taskId !== task.id || attached.certificate.deviceId !== input.deviceId ||
        !sameTaskAuthBinding(attached.certificate.authBinding, targetGrant)) {
      throw new Error('Task device grant was not committed');
    }
    if (!await bindExecutionDevice(assignment, context)) throw new Error('Task binding committed; retry to register it on the device');
    return loadCommittedTask.call(this.store, task.id, context);
  }

  public async setSchedulePaused(id: string, paused: boolean, context: TContext): Promise<TaskRecordData> {
    if (this.store.setRecurringTaskPaused) return this.store.setRecurringTaskPaused(id, paused, context);
    const task = await this.store.loadTask(id, context);
    if (!task.authBinding || task.triggerKind === TaskTriggerKind.ONCE) throw new Error('Task has no recurring schedule');
    if (task.status !== TaskStatus.ACTIVE && task.status !== TaskStatus.BLOCKED) throw new Error('Task has ended');
    task.status = paused ? TaskStatus.BLOCKED : TaskStatus.ACTIVE;
    const now = nowTimestamp();
    if (!paused) {
      if (task.triggerKind === TaskTriggerKind.CRON) task.nextRunAt = nextCronOccurrence(task.cron ?? '', now);
      if (task.triggerKind === TaskTriggerKind.INTERVAL) task.nextRunAt = now + (task.intervalSeconds ?? 0);
    }
    task.updatedAt = now;
    await this.store.saveTask(task, context);
    return task;
  }

  public async runNow(id: string, context: TContext, invocation?: ManualTaskRunInvocation): Promise<MaterializedTaskRun> {
    const task = await this.store.loadTask(id, context);
    if (invocation?.requireDeviceBound && task.id !== id) throw new Error('An exact Task identifier is required');
    if (!task.authBinding || (task.status !== TaskStatus.ACTIVE && task.status !== TaskStatus.BLOCKED &&
        !placedOnceWorkerInvocation(task))) throw new Error('Only scheduled AI tasks can run');
    return this.materializer.materializeManual(task, context, invocation);
  }

  public async resumeApprovedRun(input: { runId: string; approval: string; owner: string }, context: TContext,
    resolveExecutionContext?: (task: TaskRecordData, caller: TContext) => Promise<TContext | undefined>) {
    const run = await withTaskResumeStage('run_read', () => this.store.loadRun(input.runId, context));
    const approval = await withTaskResumeStage('approval_validation', async () => {
      const approval = await this.store.readTaskApproval?.(input.approval, context);
      if (!approval || !['approved', 'rejected'].includes(approval.status)
        || approval.decisionBy !== input.owner || (approval.assignedTo && approval.assignedTo !== input.owner) || !approval.resolvedAt
        || approval.thread !== run.thread) throw new Error('Approval does not authorize this run');
      return approval;
    });
    const threadRef = toThreadRef({ thread_id: run.thread });
    const output = JSON.stringify({ kind: 'approval_decision', approval: input.approval, decision: approval.status, actionExecuted: false });
    const waiting = run.metadata?.waitingTool as { itemId?: string; requestId?: string } | undefined;
    // Bind the checkpoint to this Run through the durable waiting-tool receipt. The receipt
    // lives on the Run row, independent of the client_tool_call item's free-form metadata;
    // `metadata.runId` remains only as a fallback for runs that predate the receipt.
    const item = await withTaskResumeStage('checkpoint_validation', async () => {
      const items = await this.store.loadThreadItems(threadRef, undefined, 1000, 'asc', context);
      const item = items.data.find(item => item.type === 'client_tool_call' && item.call_id === approval.toolCallId
        && (waiting?.itemId !== undefined ? item.id === waiting.itemId : item.metadata?.runId === run.id));
      if (!item || item.type !== 'client_tool_call' || item.name !== approval.toolName) throw new Error('Approval does not match the pending tool checkpoint');
      return item;
    });
    const atCheckpoint = waiting?.itemId === item.id && waiting.requestId === approval.toolCallId;
    if (item.status === 'completed' && item.output === output) {
      if (approval.status === 'rejected' && atCheckpoint && run.status === 'waiting_input') {
        const cancelled = await cancelRun({ store: this.store, runId: run.id, context, resourceIri: () => run.id });
        return { run: cancelled, resumed: false, duplicate: true };
      }
      if (run.status === 'cancelled') await updateRunApprovalSession(this.store, run, 'completed', context);
      return { run, resumed: false, duplicate: true };
    }
    await withTaskResumeStage('approval_validation', async () => {
      if (approval.expiresAt && new Date(approval.expiresAt).getTime() <= Date.now()) throw new Error('Approval has expired');
    });
    await withTaskResumeStage('checkpoint_validation', async () => {
      if (run.status !== 'waiting_input' || waiting?.itemId !== item.id || waiting.requestId !== approval.toolCallId) throw new Error('Run is not waiting at this approval checkpoint');
    });
    if (approval.status === 'rejected') {
      await this.store.saveItem(threadRef, { ...item, status: 'completed', output, metadata: { ...item.metadata, approval: input.approval } }, context);
      const cancelled = await cancelRun({ store: this.store, runId: run.id, context, resourceIri: () => run.id });
      return { run: cancelled, resumed: false };
    }
    // Foreground Chat resumes with the authenticated caller. Scheduled Task runs
    // must still restore their separately granted execution credential.
    let execution = context;
    if (run.task) {
      const task = await withTaskResumeStage('task_lookup', async () => {
        const tasks = await this.store.listTasks({}, context);
        const task = tasks.find(task => task.id === run.task);
        if (!task) throw new Error('Task not found for this run');
        return task;
      });
      const granted = await withTaskResumeStage('task_auth_restore', async () => {
        const granted = await resolveExecutionContext?.(task, context);
        if (!granted) throw new Error('Agent execution credential is unavailable');
        return granted;
      });
      execution = granted;
    }
    const resumed = await this.materializer.resumeClientToolOutput(run, item.id, output, input.approval, execution);
    return { run: await withTaskResumeStage('run_result_read', () => this.store.loadRun(run.id, context)), resumed, ...(!resumed ? { duplicate: true } : {}) };
  }

  public async materializeDueTasks(
    context: TContext,
    options: { now?: number; limit?: number } = {},
  ): Promise<MaterializedTaskRun[]> {
    const now = options.now ?? nowTimestamp();
    const dueTasks = await this.listScheduledTasks({
      status: TaskStatus.ACTIVE,
      dueAt: now,
      limit: this.options.acceptsScheduledTask ? undefined : options.limit,
    }, context);

    const materialized: MaterializedTaskRun[] = [];
    for (const task of dueTasks) {
      if (task.triggerKind !== TaskTriggerKind.INTERVAL && task.triggerKind !== TaskTriggerKind.CRON) {
        continue;
      }
      if (this.options.acceptsScheduledTask && !this.options.acceptsScheduledTask(task, context)) continue;
      if (options.limit !== undefined && materialized.length >= options.limit) break;
      materialized.push(await this.materializer.materializeScheduled({
        task,
        context,
        schedule: task.triggerKind,
        scheduledFor: task.nextRunAt ?? now,
      }));
    }
    return materialized;
  }

  public async materializeEventTasks(input: {
    eventName: string;
    payload?: Record<string, unknown>;
    causalChain?: CausalChain;
    hasPayload?: boolean;
    occurrence?: { id: string; at: number };
    sourceDeviceId?: string;
    selectTasks?(candidates: string[]): string[];
    context: TContext;
  }): Promise<MaterializedTaskRun[]> {
    const incomingChain = readCausalChain(input.causalChain ?? input.payload?.causalChain);
    const tasks = await this.listScheduledTasks({
      status: TaskStatus.ACTIVE,
      triggerKind: TaskTriggerKind.EVENT,
      eventName: input.eventName,
    }, input.context);

    const matchesSource = (task: TaskRecordData) => (
      !this.options.acceptsScheduledTask || this.options.acceptsScheduledTask(task, input.context)
    ) && (input.sourceDeviceId === undefined ||
      (taskExecutionDevice(task) === input.sourceDeviceId && task.createdAt <= (input.occurrence?.at ?? 0)));
    const candidates = new Map(tasks.filter(matchesSource).map(task => [task.id, task]));
    const ids = [...candidates.keys()];
    const selected = input.selectTasks?.(ids) ?? ids;
    const materialized: MaterializedTaskRun[] = [];
    for (const id of selected) {
      const task = candidates.get(id) ?? await this.store.loadTask(id, input.context);
      if (!matchesSource(task) || task.status !== TaskStatus.ACTIVE || task.triggerKind !== TaskTriggerKind.EVENT ||
          task.eventName !== input.eventName) throw new Error('A staged event task no longer matches its source');
      let nextCausalChain: CausalChain | undefined;
      if (incomingChain) {
        const targetAgentId = this.resolveTaskAgentId(task);
        const parentRunId = typeof input.payload?.runId === 'string' ? input.payload.runId : undefined;
        const parentTaskId = typeof input.payload?.taskId === 'string' ? input.payload.taskId : undefined;
        nextCausalChain = advanceCausalChain(incomingChain, targetAgentId, {
          parentRunId,
          parentTaskId,
        });
      }
      materialized.push(await this.materializer.materializeScheduled({
        task,
        context: input.context,
        schedule: 'event',
        eventName: input.eventName,
        payload: input.payload,
        ...(nextCausalChain ? { causalChain: nextCausalChain } : {}),
        hasPayload: input.hasPayload,
        occurrence: input.occurrence,
      }));
    }
    return materialized;
  }

  private resolveCreateTaskCausalChain(
    input: CreateTaskInput,
    details: { agentId: string; parentTaskId?: string; parentRunId?: string },
  ): CausalChain | undefined {
    if (input.parentCausalChain) {
      return advanceCausalChain(input.parentCausalChain, details.agentId, {
        parentTaskId: details.parentTaskId,
        parentRunId: details.parentRunId,
        maxVisitsPerAgent: DEFAULT_CAUSAL_CHAIN_MAX_VISITS_PER_AGENT,
      });
    }
    const existing = readCausalChain(input.causalChain ?? input.metadata?.causalChain);
    if (existing && existing.hopCount > existing.maxHops) {
      throw new CausalChainError(
        'CAUSAL_CHAIN_MAX_HOPS_EXCEEDED',
        `CausalChain hopCount (${existing.hopCount}) exceeds maxHops (${existing.maxHops})`,
        { chain: existing, nextAgentId: details.agentId },
      );
    }
    return existing;
  }

  private resolveTaskAgentId(task: TaskRecordData): string {
    const metaAgentId = task.metadata?.agentId;
    if (typeof metaAgentId === 'string' && metaAgentId.trim().length > 0) {
      return metaAgentId.trim();
    }
    if (task.metadata?.agentRole === 'superagent') {
      return 'superagent';
    }
    return task.assignedTo?.trim() || task.runner?.trim() || task.id;
  }

  private listScheduledTasks(options: TaskListOptions, context: TContext): Promise<TaskRecordData[]> {
    return this.options.listScheduledTasks?.(options, context) ?? this.store.listTasks(options, context);
  }

  private async createTaskThread(input: {
    taskId: string;
    title?: string;
    workspace: WorkspaceRef;
    runner: string;
    metadata?: Record<string, unknown>;
    threadKey?: string;
    persist?: boolean;
    context: TContext;
  }): Promise<ThreadMetadata> {
    const now = nowTimestamp();
    const taskParentKey = extractResourceLocalId(input.taskId);
    const thread: ThreadMetadata = {
      id: `task/${taskParentKey}/index.ttl#${input.threadKey || generateId('thread')}`,
      parent: `task/index.ttl#${taskParentKey}`,
      title: input.title,
      status: { type: 'active' },
      workspace: input.workspace,
      created_at: now,
      updated_at: now,
      metadata: {
        ...(input.metadata ?? {}),
        taskId: input.taskId,
        runtime: {
          workspace: input.workspace,
          runner: this.parseRunnerMetadata(input.runner),
        },
      },
    };
    if (input.persist !== false) await this.store.saveThread(thread, input.context);
    return thread;
  }

  private validateTrigger(input: CreateTaskInput, triggerKind: TaskTriggerKindType): void {
    if (!input.authBinding) {
      throw new Error('Task auth binding is required');
    }
    if (triggerKind === TaskTriggerKind.INTERVAL && (!input.intervalSeconds || !Number.isFinite(input.intervalSeconds) || input.intervalSeconds <= 0)) {
      throw new Error('intervalSeconds must be a positive number for interval tasks');
    }
    if (triggerKind === TaskTriggerKind.CRON) {
      if (!input.cron?.trim()) throw new Error('cron is required for cron tasks');
      nextCronOccurrence(input.cron, nowTimestamp());
    }
    if (triggerKind === TaskTriggerKind.EVENT && !input.eventName?.trim()) {
      throw new Error('eventName is required for event tasks');
    }
  }

  private normalizeAuthBinding(input: TaskAuthBindingSnapshot): TaskAuthBindingSnapshot {
    if (!input.id.trim()) {
      throw new Error('Task auth binding id is required');
    }
    if (!input.webId.trim()) {
      throw new Error('Task auth binding webId is required');
    }
    if (!input.clientId.trim()) {
      throw new Error('Task auth binding clientId is required');
    }
    return { ...input };
  }

  private initialNextRunAt(input: CreateTaskInput, triggerKind: TaskTriggerKindType, now: number): number | undefined {
    if (triggerKind === TaskTriggerKind.INTERVAL) {
      return input.startAt ?? now + input.intervalSeconds!;
    }
    if (triggerKind === TaskTriggerKind.CRON) {
      return input.startAt ?? nextCronOccurrence(input.cron!, now);
    }
    return undefined;
  }

  private parseRunnerMetadata(runner: string): { protocol: string; type: string } {
    const parsed = parseRunnerReference(runner);
    if (!parsed) throw new Error('Unsupported task executor');
    return parsed;
  }
}
