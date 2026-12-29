import { isSpecificationAcknowledged, readRunSpecification, sameSpecificationVersion } from '@undefineds.co/models';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getLoggerFor } from 'global-logger-factory';
import type { ChatKitStore, StoreContext } from '../chatkit/store';
import { EvidenceKind, ReportKind } from '../chatkit/schema';
import { commitIndependentReview, currentReviewEvidence, isCurrentReview } from './IndependentReview';
import {
  extractAssistantMessageText,
  nowTimestamp,
  toThreadRef,
  type ClientToolCallItem,
} from '../chatkit/types';
import {
  TaskAuthBindingKind,
  TaskAuthBindingStatus,
  type TaskAuthBindingSnapshot,
} from '../tasks/TaskAuthBinding';
import { TaskStatus, TaskTriggerKind } from '../tasks/schema';
import type { CreateTaskInput, CreateTaskResult } from '../tasks/TaskService';
import { taskExecutionDevice, type TaskRecordData, type TaskStore } from '../tasks/store';
import { parseRunnerReference, usesXpodModels, type AgentRole } from './AgentRuntimeTypes';
import { resolveSwarmWorkerToolPolicy, SwarmTierRegistry } from './SwarmTierPolicy';
import {
  buildCodeGateEvidenceRecord,
  runDeterministicCodeGate,
  type CodeGateCommandSpec,
  type CodeGateReport,
  type RunCodeGateInput,
} from './DeterministicCodeGate';
import {
  CausalChainError,
  readCausalChain,
  validateCausalChainIntegrity,
  type CausalChain,
} from './CausalChain';
import { cancelRun } from './RunCancellation';
import { stableWorkerDispatch } from './WorkerDispatchIdentity';
import type { LocalWorkerMessageRequest } from './LocalWorkerMessageTransport';
import type {
  SupervisorControlInput,
  SupervisorControllerRoute,
  SupervisorControlResult,
  SupervisorFence,
  SupervisorWorkerMessageInput,
} from './SuperAgentControl';
import { supervisorInstance } from './SuperAgentControl';
import type { CustomToolsResolver, RunFinishedEventData } from './RunExecutionBackend';
import { buildRunFinishedEvent, prepareReverseWakeFromRunFinished, type ReverseWakeRequest } from './RunFinishedEvent';
import { sharedRunActivity, type RunActivityRegistry } from './RunActivityRegistry';
import { RunStatus, XpodRunStepType as RunStepType } from './schema';
import type { RunRecordData, RunStore } from './store';
import {
  clampInheritedBudget,
  createSuperAgentCustomToolsResolver,
  DEFAULT_LIST_TASKS_LIMIT,
  findOverlappingOwnedPaths,
  MAX_LIST_TASKS_LIMIT,
  normalizeOwnedPaths,
  normalizeTaskRefId,
  sameTaskRefId,
  SUPERAGENT_ORCHESTRATION_TOOL_NAMES,
  SuperAgentOrchestrationError,
  type CancelTaskRunHostInput,
  type CancelTaskRunResult,
  type DispatchWorkerTaskHostInput,
  type DispatchWorkerTaskResult,
  type GetTaskRunResultHostInput,
  type ListTasksHostInput,
  type ListTasksResult,
  type SubmitReviewReportHostInput,
  type SubmitReviewReportResult,
  type SuperAgentBudgetLimits,
  type SuperAgentTaskProgressItem,
  type SuperAgentToolHost,
  type TaskRunApprovalSummary,
  type TaskRunEvidenceSummary,
  type TaskRunResultSnapshot,
} from './SuperAgentTools';

interface ControllerAuthority {
  scope: Omit<SupervisorControlInput, 'operation'>;
  fence: SupervisorFence;
}

export type SuperAgentHostStore<TContext = StoreContext> = ChatKitStore<TContext> & RunStore<TContext> & TaskStore<TContext> & {
  applySuperAgentControl?(input: SupervisorControlInput, context: TContext): Promise<SupervisorControlResult>;
  admitSuperAgentWorkerMessage?(input: SupervisorWorkerMessageInput, context: TContext):
    Promise<Extract<LocalWorkerMessageRequest, { operation: 'send' }>>;
};

export interface SuperAgentTaskServicePort<TContext = StoreContext> {
  createTask(input: CreateTaskInput, context: TContext): Promise<CreateTaskResult>;
  loadTask?(taskId: string, context: TContext): Promise<TaskRecordData>;
}

export interface SuperAgentRunFinishedOutcome {
  evidenceIds: string[];
  woken: boolean;
  blocked: boolean;
  wakeTaskId?: string;
  wakeRunId?: string;
  errorCode?: string;
}

export interface SuperAgentHostOptions<TContext extends StoreContext = StoreContext> {
  store: SuperAgentHostStore<TContext>;
  taskService?: SuperAgentTaskServicePort<TContext>;
  getTaskService?: () => SuperAgentTaskServicePort<TContext>;
  /** Resolve a bound execution context for an unattended child/wake TaskAuthBinding. */
  resolveRunContext?: (bindingId: string, context: TContext) => Promise<TContext | undefined>;
  /** Resolve a TaskAuthBinding when no parent Task binding exists (for example from interactive Chat). */
  resolveAuthBinding?: (input: {
    parentTaskId?: string;
    parentRunId?: string;
    context: TContext;
  }) => Promise<TaskAuthBindingSnapshot | undefined>;
  /** Optional fallback context when a host call omits `storeContext`. */
  getDefaultContext?: () => TContext | undefined;
  /** Optional recorder (for example RunAuthContextRegistry.remember) for background callbacks. */
  contextRecorder?: (context: TContext | undefined) => void;
  /** Default execution mode for dispatched workers. Defaults to `true` (background + reverse wake). */
  dispatchInBackground?: boolean;
  /** Default execution mode for reverse-woken SuperAgent review tasks. Defaults to `true`. */
  wakeInBackground?: boolean;
  /** Optional default runner when dispatching a Worker without an explicit runner or parent runner. */
  defaultWorkerRunner?: string;
  /** Optional default runner when waking a controller without a control route or parent runner. */
  defaultWakeRunner?: string;
  /** Optional resolver for controller wake routing (logical Agent ID + current generation/route). */
  resolveWakeTarget?: (
    request: ReverseWakeRequest,
    context: TContext,
  ) => Promise<{
    runner?: string;
    executionDeviceId?: string;
    controllerGeneration?: number;
    controllerInstanceId?: string;
  } | undefined>;
  /** Progress ledger that dispatching and report submission feed. Defaults to the process-wide one. */
  activity?: RunActivityRegistry;
  /** Optional cancellation implementation override (defaults to `cancelRun`). */
  cancelRun?: typeof cancelRun;
  /** Optional durable execution cancellation notifier (e.g. Inngest `emitRunCancel`). */
  emitRunCancel?: (runId: string) => Promise<void> | void;
  /** Optional hook invoked after a reverse-wake SuperAgent review task is created. */
  onReverseWake?: (
    request: ReverseWakeRequest,
    created: { taskId: string; runId?: string; evidenceIds: string[] },
    event: RunFinishedEventData,
    context: TContext,
  ) => void | Promise<void>;
  /** Optional hook invoked when CausalChain blocks a reverse wake. */
  onReverseWakeBlocked?: (
    error: CausalChainError,
    event: RunFinishedEventData,
    context: TContext,
  ) => void | Promise<void>;
  /**
   * Optional user-Pod Gateway model listing used by `SwarmTierRegistry` to map
   * logical tiers (`deepseek`, `hydrogen`, `fast`, `balanced`, `strong`) onto
   * concrete configured model IDs without env fallbacks.
   */
  listAvailableModels?: (context: TContext) => Promise<readonly string[]>;
  /** Optional custom Swarm tier registry (defaults to built-in `SwarmTierRegistry`). */
  swarmTierRegistry?: SwarmTierRegistry;
  /** Optional override for Layer-1 deterministic code gate execution on completed workers. */
  runCodeGate?: (input: RunCodeGateInput) => Promise<CodeGateReport>;
}

/**
 * Host adapter bridging SuperAgent orchestration tools (`dispatch_worker_task`,
 * `get_task_run_result`, `submit_review_report`, `list_tasks`, `cancel_task_run`)
 * and `xpod/run.finished` terminal events into Xpod's Pod-backed Task/Run/Evidence/Report services.
 */
export class SuperAgentHost<TContext extends StoreContext = StoreContext> implements SuperAgentToolHost {
  private readonly logger = getLoggerFor(this);
  private readonly store: SuperAgentHostStore<TContext>;
  private readonly getTaskServiceFn: () => SuperAgentTaskServicePort<TContext>;
  private readonly dispatchInBackground: boolean;
  private readonly wakeInBackground: boolean;
  private readonly swarmTierRegistry: SwarmTierRegistry;

  public constructor(private readonly options: SuperAgentHostOptions<TContext>) {
    this.store = options.store;
    if (options.getTaskService) {
      this.getTaskServiceFn = options.getTaskService;
    } else if (options.taskService) {
      const service = options.taskService;
      this.getTaskServiceFn = () => service;
    } else {
      throw new Error('SuperAgentHost requires either taskService or getTaskService');
    }
    this.dispatchInBackground = options.dispatchInBackground ?? true;
    this.wakeInBackground = options.wakeInBackground ?? true;
    this.swarmTierRegistry = options.swarmTierRegistry ?? new SwarmTierRegistry();
  }

  public createCustomToolsResolver(): CustomToolsResolver {
    return createSuperAgentCustomToolsResolver(this, {
      resolveTaskId: (input) => input.taskId ?? input.causalChain?.parentTaskId,
      resolveBudget: (input) => input.budget,
    });
  }

  public async readControllerFence(scope: Omit<SupervisorControlInput, 'operation'>, context: TContext) {
    const result = await this.store.applySuperAgentControl?.({ ...scope, operation: { type: 'read' } }, context);
    return result?.current;
  }

  public async readControllerState(
    scope: Omit<SupervisorControlInput, 'operation'>,
    context: TContext,
  ): Promise<{ current?: SupervisorFence; route?: SupervisorControllerRoute } | undefined> {
    const result = await this.store.applySuperAgentControl?.({ ...scope, operation: { type: 'read' } }, context);
    if (!result || (result.status !== 'current' && result.status !== 'refused')) return undefined;
    return { current: result.current, route: result.route };
  }

  /** The caller must bind instance IDs to the authenticated orchestration session. */
  public applyControllerOperation(input: SupervisorControlInput, context: TContext): Promise<SupervisorControlResult> {
    if (!this.store.applySuperAgentControl) throw new Error('SuperAgent control requires conditional Pod storage');
    return this.store.applySuperAgentControl(input, context);
  }

  public admitWorkerMessage(input: SupervisorWorkerMessageInput, context: TContext):
    Promise<Extract<LocalWorkerMessageRequest, { operation: 'send' }>> {
    if (!this.store.admitSuperAgentWorkerMessage) throw new Error('Worker messaging requires conditional Pod storage');
    return this.store.admitSuperAgentWorkerMessage(input, context);
  }

  private async requireCurrentController(
    { scope, fence }: ControllerAuthority, callerRunId: string | undefined, context: TContext,
    code: 'DISPATCH_CONFLICT' | 'STALE_SUPERVISOR',
  ): Promise<void> {
    const state = await this.applyControllerOperation({ ...scope, operation: { type: 'read' } }, context);
    if (state.status !== 'current' || state.expired || state.recoveryPending || !callerRunId ||
        fence.instanceId !== supervisorInstance(callerRunId) ||
        state.current?.instanceId !== fence.instanceId || state.current.generation !== fence.generation) {
      throw new SuperAgentOrchestrationError(code, 'A live, reconciled controller of the same generation is required');
    }
  }

  public async dispatchWorkerTask(
    input: DispatchWorkerTaskHostInput,
    authority?: ControllerAuthority,
  ): Promise<DispatchWorkerTaskResult> {
    if (input.executionDeviceId !== undefined && input.waitForCompletion) {
      throw new Error('A placed Worker must be dispatched in the background');
    }
    const causalChain = validateCausalChainIntegrity(input.causalChain);
    if (causalChain.hopCount > causalChain.maxHops) {
      throw new CausalChainError(
        'CAUSAL_CHAIN_MAX_HOPS_EXCEEDED',
        `CausalChain hopCount (${causalChain.hopCount}) exceeds maxHops (${causalChain.maxHops})`,
        { chain: causalChain, nextAgentId: input.targetAgentId },
      );
    }

    const ownedPaths = normalizeOwnedPaths(input.ownedPaths);
    const dependsOnTaskIds = normalizeOptionalStringList(input.dependsOnTaskIds);
    const supersedesTaskId = nonEmptyString(input.supersedesTaskId);

    const baseContext = this.requireStoreContext(input.storeContext as TContext | undefined, 'dispatchWorkerTask');
    let parentTask = await this.tryLoadParentTask(input.parentTaskId, input.parentRunId, baseContext);
    if (parentTask && this.store.loadCommittedTask) {
      parentTask = await this.store.loadCommittedTask(parentTask.id, baseContext);
    }
    if (input.executionDeviceId !== undefined && (!parentTask || !this.isTaskWithinOwnerScope(parentTask, baseContext))) {
      throw new SuperAgentOrchestrationError('TASK_NOT_FOUND', 'Placed Worker requires an authorized parent Task');
    }
    const parentRun = !parentTask && input.parentRunId
      ? await this.tryLoadRun(input.parentRunId, baseContext)
      : undefined;
    const effectiveParentTaskId = input.parentTaskId ?? parentTask?.id;
    const scope = authority?.scope ?? (input.parentTaskId && input.parentThreadId && parentTask
      ? { taskId: parentTask.id, threadId: input.parentThreadId } : undefined);
    const fence = authority?.fence ?? (scope ? await this.readControllerFence(scope, baseContext) : undefined);
    const work = stableWorkerDispatch({ ...input, parentTaskId: effectiveParentTaskId });
    if (fence && !work) {
      throw new SuperAgentOrchestrationError('INVALID_ARGUMENT', 'Managed dispatch requires a stable workKey');
    }
    if (work && (!parentTask || !this.isTaskWithinOwnerScope(parentTask, baseContext))) {
      throw new SuperAgentOrchestrationError('TASK_NOT_FOUND', 'Stable work requires an authorized parent Task');
    }
    const controller = input.parentRunId && supervisorInstance(input.parentRunId);
    const sameController = (current?: SupervisorFence) => fence && current &&
      current.generation === fence.generation && current.instanceId === fence.instanceId && fence.instanceId === controller;
    if (fence && !sameController(fence)) {
      throw new SuperAgentOrchestrationError('DISPATCH_CONFLICT', 'The SuperAgent ownership generation has changed');
    }
    if (work && supersedesTaskId && sameTaskRefId(work.taskId, supersedesTaskId)) {
      throw new SuperAgentOrchestrationError('DISPATCH_CONFLICT', 'Rework requires a new workKey',
        { conflictingTaskId: work.taskId });
    }
    const specification = parentTask?.specification;
    const rawParentRunner = parentTask?.runner?.trim();
    const inheritedWorkerRunner = rawParentRunner && !rawParentRunner.startsWith('acp:') ? rawParentRunner : undefined;
    const effectiveRunner = input.runner?.trim() || inheritedWorkerRunner || this.options.defaultWorkerRunner?.trim() || 'pi:pi';
    let checkWorkerAdmission: (() => Promise<void>) | undefined;
    if (specification !== undefined) {
      if (!parentTask || !this.isTaskWithinOwnerScope(parentTask, baseContext)
        || parentTask.workspace !== input.workspace || effectiveRunner !== 'pi:pi'
        || !input.executionDeviceId?.trim() || !input.parentRunId
        || !this.store.loadCommittedTask || !this.store.loadCommittedRun || !this.store.syncWorkerSpecification) {
        throw new Error('Specification Workers require a bound parent, a selected device and the pi:pi runtime');
      }
      const original = await this.store.loadCommittedRun(input.parentRunId, baseContext);
      const version = readRunSpecification(original);
      const identity = (task: TaskRecordData) => JSON.stringify([
        task.id, task.thread, task.workspace, task.runner, task.specification, task.status,
        task.authBinding, taskExecutionDevice(task), task.metadata?.agentRole, task.metadata?.superseded,
      ]);
      const originalIdentity = identity(parentTask);
      const validRun = (run: RunRecordData) => run.id === input.parentRunId && run.task === parentTask.id
        && run.thread === parentTask.thread && run.workspace === parentTask.workspace && run.runner === 'pi:pi'
        && run.status === RunStatus.RUNNING && run.cancelRequestedAt === undefined && run.deliveryState === 'accepted'
        && Boolean(run.executionAttemptId?.trim()) && Boolean(run.executionDeviceId?.trim())
        && run.executionDeviceId === taskExecutionDevice(parentTask)
        && run.executionAttemptId === original.executionAttemptId && run.executionDeviceId === original.executionDeviceId;
      if (!version || !isSpecificationAcknowledged(version) || version.specification !== specification
        || !validRun(original) || parentTask.status !== TaskStatus.ACTIVE
        || parentTask.metadata?.agentRole !== 'superagent' || parentTask.metadata.superseded === true) {
        throw new SuperAgentOrchestrationError('DISPATCH_CONFLICT', 'The active parent must acknowledge the specification before dispatch');
      }
      checkWorkerAdmission = async () => {
        const currentTask = await this.store.loadCommittedTask!(parentTask.id, baseContext);
        const currentRun = await this.store.loadCommittedRun!(original.id, baseContext);
        if (identity(currentTask) !== originalIdentity || !validRun(currentRun)
          || !sameSpecificationVersion(version, readRunSpecification(currentRun))) {
          throw new SuperAgentOrchestrationError('DISPATCH_CONFLICT', 'The parent assignment or specification changed before dispatch');
        }
        const observed = await this.store.syncWorkerSpecification!(baseContext, {
          runId: original.id, taskId: parentTask.id, attemptId: original.executionAttemptId!,
          deviceId: original.executionDeviceId!, specification, purpose: 'review',
        });
        const committedTask = await this.store.loadCommittedTask!(parentTask.id, baseContext);
        const committedRun = await this.store.loadCommittedRun!(original.id, baseContext);
        const committedVersion = readRunSpecification(committedRun);
        if (!observed.acknowledged || !isSpecificationAcknowledged(observed.version)
          || !sameSpecificationVersion(version, observed.version) || !committedVersion
          || !isSpecificationAcknowledged(committedVersion) || !sameSpecificationVersion(version, committedVersion)
          || identity(committedTask) !== originalIdentity || !validRun(committedRun)) {
          throw new SuperAgentOrchestrationError('DISPATCH_CONFLICT', 'The original parent specification is no longer acknowledged');
        }
      };
      await checkWorkerAdmission();
    }


    let allTasks: TaskRecordData[] | undefined;
    const loadAllTasks = async (): Promise<TaskRecordData[]> => {
      if (!allTasks) {
        allTasks = await this.store.listTasks({}, baseContext);
      }
      return allTasks;
    };

    let supersededTarget: TaskRecordData | undefined;
    if (supersedesTaskId) {
      if (effectiveParentTaskId && sameTaskRefId(supersedesTaskId, effectiveParentTaskId)) {
        throw new SuperAgentOrchestrationError(
          'SELF_CANCELLATION_FORBIDDEN',
          'Cannot supersede or cancel the currently executing SuperAgent task',
        );
      }
      const tasks = await loadAllTasks();
      supersededTarget = tasks.find((task) => sameTaskRefId(task.id, supersedesTaskId))
        ?? await this.tryLoadTask(supersedesTaskId, baseContext);
      if (!supersededTarget || !this.isTaskWithinOwnerScope(supersededTarget, baseContext)) {
        throw new SuperAgentOrchestrationError(
          'TASK_NOT_FOUND',
          `Superseded task not found in current owner scope: ${supersedesTaskId}`,
        );
      }
      if (input.parentRunId) {
        const targetRuns = await this.store.listRuns({ task: supersededTarget.id }, baseContext);
        if (targetRuns.some((run) => run.id === input.parentRunId)) {
          throw new SuperAgentOrchestrationError(
            'SELF_CANCELLATION_FORBIDDEN',
            'Cannot supersede or cancel the currently executing SuperAgent run',
          );
        }
      }
    }

    if (dependsOnTaskIds && dependsOnTaskIds.length > 0) {
      const tasks = await loadAllTasks();
      const pendingDependencies: string[] = [];
      const failedDependencies: string[] = [];
      for (const depId of dependsOnTaskIds) {
        const depTask = tasks.find((task) => sameTaskRefId(task.id, depId))
          ?? await this.tryLoadTask(depId, baseContext);
        if (!depTask || !this.isTaskWithinOwnerScope(depTask, baseContext)) {
          failedDependencies.push(depId);
          continue;
        }
        if (
          depTask.status === TaskStatus.FAILED
          || depTask.status === TaskStatus.CANCELLED
          || depTask.metadata?.superseded === true
          || (supersededTarget && sameTaskRefId(depTask.id, supersededTarget.id))
        ) {
          failedDependencies.push(depId);
          continue;
        }
        if (depTask.status !== TaskStatus.COMPLETED) {
          pendingDependencies.push(depId);
        }
      }
      if (pendingDependencies.length > 0 || failedDependencies.length > 0) {
        throw new SuperAgentOrchestrationError(
          'TASK_DEPENDENCIES_NOT_READY',
          `Prerequisite tasks are not ready (pending: ${pendingDependencies.length}, failed/cancelled: ${failedDependencies.length})`,
          {
            pendingDependencies,
            failedDependencies,
          },
        );
      }
    }

    if (ownedPaths && ownedPaths.length > 0) {
      const tasks = await loadAllTasks();
      const targetWorkspace = normalizeWorkspaceRef(input.workspace);
      for (const sibling of tasks) {
        if (work && sameTaskRefId(sibling.id, work.taskId)) continue;
        if (!this.isTaskWithinOwnerScope(sibling, baseContext)) {
          continue;
        }
        if (normalizeWorkspaceRef(sibling.workspace) !== targetWorkspace) {
          continue;
        }
        if (isTerminalTaskStatus(sibling.status) || sibling.metadata?.superseded === true) {
          continue;
        }
        if (sibling.metadata?.agentRole === 'superagent') {
          continue;
        }
        if (supersededTarget && sameTaskRefId(sibling.id, supersededTarget.id)) {
          continue;
        }
        const siblingOwnedPaths = readNormalizedOwnedPaths(sibling.metadata?.ownedPaths);
        if (!siblingOwnedPaths || siblingOwnedPaths.length === 0) {
          continue;
        }
        const overlappingPaths = findOverlappingOwnedPaths(ownedPaths, siblingOwnedPaths);
        if (overlappingPaths.length > 0) {
          throw new SuperAgentOrchestrationError(
            'WORKSPACE_PATH_CONFLICT',
            `Workspace ownedPaths conflict with active sibling task ${sibling.id}: ${overlappingPaths.join(', ')}`,
            {
              conflictingTaskId: sibling.id,
              overlappingPaths,
              hint: 'Cancel/supersede the conflicting task first or assign disjoint ownedPaths.',
            },
          );
        }
      }
    }

    const resolvedBinding = await this.resolveInheritedAuthBinding({
      parentTask,
      parentRun,
      parentTaskId: input.parentTaskId,
      parentRunId: input.parentRunId,
      context: baseContext,
    });
    const authBinding = resolvedBinding.binding;
    const executionContext = await this.resolveBoundExecutionContext(resolvedBinding, baseContext);
    this.options.contextRecorder?.(executionContext);

    const cancelReplacedWork = async () => {
      if (!supersededTarget) return;
      await this.cancelTaskRun({
        taskId: supersededTarget.id,
        reason: `Superseded by replacement worker task (${input.title?.trim() || input.targetAgentId})`,
        callerTaskId: effectiveParentTaskId,
        callerRunId: input.parentRunId,
        storeContext: baseContext,
      }, scope && fence ? { scope, fence } : undefined);
    };
    if (!work) await cancelReplacedWork();

    const parentBudget = readBudgetLimits(parentTask?.metadata?.budget);
    const inheritedBudget = clampInheritedBudget(parentBudget, input.budget);
    const swarmPolicy = input.swarmRole
      ? resolveSwarmWorkerToolPolicy({ swarmRole: input.swarmRole, disallowedTools: input.disallowedTools })
      : undefined;
    const disallowedTools = Array.from(new Set([
      ...(swarmPolicy ? swarmPolicy.disallowedTools : (input.disallowedTools ?? [])),
      ...SUPERAGENT_ORCHESTRATION_TOOL_NAMES,
    ]));

    const parsedRunner = parseRunnerReference(effectiveRunner);
    // Vendor-managed ACP executors (e.g. `acp:agy`, `acp:claude`, `acp:codex`)
    // own their live model catalogs via `session/new`. Do not resolve their
    // `modelTier` against the Pod AI Gateway's `/v1/models` list; preserve the
    // requested model and tier so the ACP runtime resolves against live models.
    const usesVendorModelCatalog = parsedRunner?.protocol === 'acp' && parsedRunner.type !== 'pi' && !usesXpodModels(parsedRunner.type);

    // Resolve logical Swarm model tier (`deepseek` / `hydrogen` / `helium` / etc.)
    // against the user's actual configured Pod AI Gateway model catalog when
    // targeting an Xpod-model runner.
    const requestedModel = input.model?.trim() || undefined;
    const requestedTier = input.modelTier?.trim() || swarmPolicy?.defaultTier;
    let resolvedModel = requestedModel;
    let resolvedTier = requestedTier;
    if (!usesVendorModelCatalog && this.options.listAvailableModels && (requestedTier || (requestedModel && this.swarmTierRegistry.get(requestedModel)))) {
      try {
        const availableModels = await this.options.listAvailableModels(executionContext);
        const match = this.swarmTierRegistry.resolveModel({
          requestedModel,
          tier: requestedTier,
          availableModels,
        });
        if (match.model) {
          resolvedModel = match.model;
        }
        if (match.tier) {
          resolvedTier = match.tier;
        }
      } catch (err) {
        this.logger.debug(`Swarm model tier resolution skipped: ${String(err)}`);
      }
    }

    let instruction = input.executionDeviceId === undefined ? input.instruction : [
      input.instruction,
      'At work boundaries, call read_worker_messages to check for questions for this Run.',
      'Use reply_worker_message with the received message ID, then continue your original task.',
    ].join('\n');
    if (specification !== undefined) instruction += [
      '', `The authoritative specification is ${specification}.`,
      'Before editing, call read_worker_specification, read the complete document, then acknowledge_worker_specification with its exact specEtag and specRevision.',
      'At work boundaries read it again; if the version changes, read and acknowledge the new version before continuing.',
    ].join('\n');
    const prompt = this.buildWorkerPrompt(instruction, input.contextRefs, ownedPaths);
    const background = input.waitForCompletion !== undefined
      ? !input.waitForCompletion
      : this.dispatchInBackground;
    const notifyAgentId = 'notifyAgentId' in input
      ? input.notifyAgentId
      : 'superagent';

    const taskService = this.getTaskServiceFn();
    const admission = work && scope && fence ? { scope, fence, actionId: work.actionId, digest: work.digest } : undefined;
    // Existing Tasks are read first by TaskService. A conflicting replay must not
    // reserve the action key and block a later retry of the original request.
    let admitted = false;
    const verifyDispatch = admission && (async () => {
      const result = await this.applyControllerOperation({
        ...admission.scope, operation: admitted
          ? { type: 'verify', action: 'dispatch', actionId: admission.actionId, digest: admission.digest }
          : { type: 'admit', action: 'dispatch', from: admission.fence,
              actionId: admission.actionId, digest: admission.digest },
      }, baseContext);
      const accepted = admitted ? result.status === 'verified' : result.status === 'admitted' || result.status === 'duplicate';
      if (!accepted || !sameController(result.current)) {
        throw new SuperAgentOrchestrationError('DISPATCH_CONFLICT', 'The dispatch differs from its admission or lost control',
          { conflictingTaskId: work?.taskId });
      }
      admitted = true;
    });
    await checkWorkerAdmission?.();
    const created = await taskService.createTask({
      ...(work && { workKey: work.workKey, workDigest: work.digest, idempotencyKey: work.actionId,
        verifyDispatch, beforeWorkerStart: supersededTarget ? cancelReplacedWork : undefined }),
      ...(specification !== undefined && { specification, checkWorkerAdmission }),
      title: input.title?.trim() || `Worker task (${input.targetAgentId})`,
      prompt,
      workspace: input.workspace,
      runner: effectiveRunner,
      ...(input.executionDeviceId !== undefined ? { executionDeviceId: input.executionDeviceId } : {}),
      triggerKind: TaskTriggerKind.ONCE,
      authBinding,
      agentId: input.targetAgentId,
      // Dispatched workers are always hard-locked to 'worker'.
      agentRole: 'worker',
      parentTaskId: effectiveParentTaskId,
      parentRunId: input.parentRunId,
      notifyAgentId,
      causalChain,
      background,
      metadata: {
        parentThreadId: input.parentThreadId,
        ...(notifyAgentId === undefined ? { notifyOnFinish: false } : {}),
        ...(input.contextRefs?.length ? { contextRefs: input.contextRefs } : {}),
        ...(ownedPaths?.length ? { ownedPaths } : {}),
        ...(dependsOnTaskIds?.length ? { dependsOnTaskIds } : {}),
        ...(supersededTarget ? { supersedesTaskId: supersededTarget.id } : {}),
        ...(input.allowedTools?.length ? { allowedTools: input.allowedTools } : {}),
        disallowedTools,
        ...(resolvedModel ? { model: resolvedModel } : {}),
        ...(resolvedTier ? { modelTier: resolvedTier } : {}),
        ...(input.swarmRole ? { swarmRole: input.swarmRole } : {}),
        ...(inheritedBudget ? { budget: inheritedBudget } : {}),
      },
    }, executionContext);

    if (created.replayed) await checkWorkerAdmission?.();

    if (admission && created.replayed) {
      // An existing Task returns without reserving the key. Check the current
      // lease at receipt time, including replays that raced a controller change.
      await this.requireCurrentController(admission, input.parentRunId, baseContext, 'DISPATCH_CONFLICT');
    }

    if (supersededTarget && !created.replayed) {
      const latestOld = await this.tryLoadTask(supersededTarget.id, baseContext) ?? supersededTarget;
      if (verifyDispatch) await verifyDispatch();
      await this.store.saveTask({
        ...latestOld,
        metadata: {
          ...(latestOld.metadata ?? {}),
          superseded: true,
          supersededByTaskId: created.task.id,
        },
        updatedAt: nowTimestamp(),
      }, baseContext);
    }

    if (admission && admitted && !created.dispatchPending) {
      // The Task now holds the durable work binding. A lost completion receipt
      // can leave the action pending, but must not cause the Worker to run again.
      await this.applyControllerOperation({
        ...admission.scope, operation: { type: 'complete-action', action: 'dispatch',
          actionId: admission.actionId, digest: admission.digest },
      }, baseContext);
    }
    (this.options.activity ?? sharedRunActivity).recordOutput(input.parentRunId);
    return {
      taskId: created.task.id,
      ...(created.replayed && { replayed: true }),
      ...(created.dispatchPending && { dispatchPending: true }),
      ...(created.run?.id ? { runId: created.run.id } : {}),
      threadId: created.task.thread,
      status: created.run?.status ?? created.task.status,
      targetAgentId: input.targetAgentId,
      causalChain,
      ...(ownedPaths?.length ? { ownedPaths } : {}),
      ...(dependsOnTaskIds?.length ? { dependsOnTaskIds } : {}),
      ...(supersededTarget ? { supersedesTaskId: supersededTarget.id } : {}),
    };
  }

  public async getTaskRunResult(input: GetTaskRunResultHostInput): Promise<TaskRunResultSnapshot> {
    const context = this.requireStoreContext(input.storeContext as TContext | undefined, 'getTaskRunResult');
    const task = await this.store.loadTask(input.taskId, context);
    if (!this.isTaskWithinOwnerScope(task, context)) {
      throw new SuperAgentOrchestrationError('TASK_NOT_FOUND', 'Task not found in this owner scope');
    }

    const targetRun = await this.resolveTargetRun(task, input.runId, context);
    const outputSummary = targetRun
      ? await this.extractRunOutputSummary(task, targetRun, context)
      : undefined;

    const evidences = targetRun ? await this.loadEvidencesForTask(task.id, targetRun.id, context) : [];
    const approvals = targetRun ? await this.loadApprovalsForTask(task, targetRun, context) : [];

    let runCausalChain: CausalChain | undefined;
    if (targetRun?.metadata?.causalChain !== undefined) {
      try {
        runCausalChain = readCausalChain(targetRun.metadata.causalChain);
      } catch {
        runCausalChain = undefined;
      }
    }

    return {
      taskId: task.id,
      taskStatus: task.status,
      ...taskAssignment(task),
      ...(task.title ? { title: task.title } : {}),
      ...(targetRun
        ? {
          latestRun: {
            ...runObservation(targetRun),
            ...(outputSummary ? { outputSummary } : {}),
            ...(targetRun.error ? { error: targetRun.error } : {}),
            ...(targetRun.startedAt !== undefined ? { startedAt: targetRun.startedAt } : {}),
            ...(targetRun.completedAt !== undefined ? { completedAt: targetRun.completedAt } : {}),
            ...(runCausalChain ? { causalChain: runCausalChain } : {}),
          },
        }
        : {}),
      evidences,
      approvals,
    };
  }

  public async submitReviewReport(input: SubmitReviewReportHostInput): Promise<SubmitReviewReportResult> {
    const context = this.requireStoreContext(input.storeContext as TContext | undefined, 'submitReviewReport');
    const result = await commitIndependentReview(this.store, context, input, toAgentActorUri);
    if (input.callerRunId) (this.options.activity ?? sharedRunActivity).recordOutput(input.callerRunId);
    return result;
  }

  public readReviewEvidence(taskId: string, runId: string, context: TContext) {
    return currentReviewEvidence(this.store, context, runId, taskId);
  }

  public async currentReview(reportId: string, context: TContext) {
    const report = await this.store.getReport?.(context, reportId);
    return report && await isCurrentReview(this.store, context, report) ? report : undefined;
  }

  public async listTasks(input: ListTasksHostInput): Promise<ListTasksResult> {
    const context = this.requireStoreContext(input.storeContext as TContext | undefined, 'listTasks');
    const statusFilter = input.status ?? 'all';
    const limit = clampListTasksLimit(input.limit);
    const parentTaskIdFilter = nonEmptyString(input.parentTaskId);

    const [allTasks, allRuns, allEvidences, allReports] = await Promise.all([
      this.store.listTasks({}, context),
      this.store.listRuns({}, context),
      typeof this.store.listEvidence === 'function' ? this.store.listEvidence(context) : Promise.resolve([]),
      typeof this.store.listReports === 'function' ? this.store.listReports(context) : Promise.resolve([]),
    ]);

    const latestRunByTask = new Map<string, RunRecordData>();
    for (const run of allRuns) {
      if (!run.task) {
        continue;
      }
      const key = normalizeTaskRefId(run.task);
      const existing = latestRunByTask.get(key);
      if (
        !existing
        || run.createdAt > existing.createdAt
        || (run.createdAt === existing.createdAt && run.id.localeCompare(existing.id) > 0)
      ) {
        latestRunByTask.set(key, run);
      }
    }

    const evidenceCountByTask = new Map<string, number>();
    for (const evidence of allEvidences) {
      if (!evidence.task) {
        continue;
      }
      const key = normalizeTaskRefId(evidence.task);
      evidenceCountByTask.set(key, (evidenceCountByTask.get(key) ?? 0) + 1);
    }

    const reportCountByTask = new Map<string, number>();
    for (const report of allReports) {
      if (report.reportKind === ReportKind.REVIEW && !await isCurrentReview(this.store, context, report)) continue;
      if (!report.task) {
        continue;
      }
      const key = normalizeTaskRefId(report.task);
      reportCountByTask.set(key, (reportCountByTask.get(key) ?? 0) + 1);
    }

    const filtered = allTasks
      .filter((task) => this.isTaskWithinOwnerScope(task, context))
      .filter((task) => {
        if (parentTaskIdFilter) {
          const taskParent = nonEmptyString(task.metadata?.parentTaskId);
          if (!taskParent || !sameTaskRefId(taskParent, parentTaskIdFilter)) {
            return false;
          }
        }
        if (statusFilter === 'all') {
          return true;
        }
        if (statusFilter === 'active') {
          return !isTerminalTaskStatus(task.status);
        }
        if (statusFilter === 'running') {
          const latestRun = latestRunByTask.get(normalizeTaskRefId(task.id));
          return !isTerminalTaskStatus(task.status) && latestRun?.status === RunStatus.RUNNING;
        }
        if (statusFilter === 'completed') {
          return task.status === TaskStatus.COMPLETED;
        }
        if (statusFilter === 'failed') {
          return task.status === TaskStatus.FAILED;
        }
        return task.status === TaskStatus.CANCELLED;
      })
      .sort((a, b) => b.updatedAt - a.updatedAt || b.createdAt - a.createdAt || b.id.localeCompare(a.id));

    const total = filtered.length;
    const page = filtered.slice(0, limit);
    const items: SuperAgentTaskProgressItem[] = [];

    for (const task of page) {
      const canonicalKey = normalizeTaskRefId(task.id);
      const latestRun = latestRunByTask.get(canonicalKey);
      const outputSummary = latestRun
        ? await this.extractRunOutputSummary(task, latestRun, context)
        : undefined;
      const meta = task.metadata ?? {};
      const agentId = nonEmptyString(meta.agentId);
      const agentRole: AgentRole | undefined = meta.agentRole === 'superagent' || meta.agentRole === 'worker'
        ? meta.agentRole
        : undefined;
      const parentTaskId = nonEmptyString(meta.parentTaskId);
      const ownedPaths = readStringArray(meta.ownedPaths);
      const dependsOnTaskIds = readStringArray(meta.dependsOnTaskIds);
      const supersededByTaskId = nonEmptyString(meta.supersededByTaskId);
      const supersedesTaskId = nonEmptyString(meta.supersedesTaskId);

      items.push({
        taskId: task.id,
        ...(task.title ? { title: task.title } : {}),
        status: task.status,
        ...taskAssignment(task),
        ...(agentId ? { agentId } : {}),
        ...(agentRole ? { agentRole } : {}),
        ...(parentTaskId ? { parentTaskId } : {}),
        ...(ownedPaths?.length ? { ownedPaths } : {}),
        ...(dependsOnTaskIds?.length ? { dependsOnTaskIds } : {}),
        ...(supersededByTaskId ? { supersededByTaskId } : {}),
        ...(supersedesTaskId ? { supersedesTaskId } : {}),
        ...(latestRun
          ? {
            latestRun: {
              ...runObservation(latestRun),
              ...(outputSummary ? { outputSummary } : {}),
            },
          }
          : {}),
        evidenceCount: evidenceCountByTask.get(canonicalKey) ?? 0,
        reportCount: reportCountByTask.get(canonicalKey) ?? 0,
        createdAt: task.createdAt,
        updatedAt: task.updatedAt,
      });
    }

    return {
      tasks: items,
      total,
    };
  }

  public async cancelTaskRun(
    input: CancelTaskRunHostInput, authority?: ControllerAuthority,
  ): Promise<CancelTaskRunResult> {
    const context = this.requireStoreContext(input.storeContext as TContext | undefined, 'cancelTaskRun');
    const taskId = nonEmptyString(input.taskId);
    const reason = nonEmptyString(input.reason);
    if (!taskId) {
      throw new SuperAgentOrchestrationError('INVALID_ARGUMENT', 'taskId must be a non-empty string');
    }
    if (!reason) {
      throw new SuperAgentOrchestrationError('INVALID_ARGUMENT', 'reason must be a non-empty string');
    }
    if (input.callerTaskId && sameTaskRefId(taskId, input.callerTaskId)) {
      throw new SuperAgentOrchestrationError(
        'SELF_CANCELLATION_FORBIDDEN',
        'Cannot cancel the currently executing SuperAgent task',
      );
    }

    const task = await this.tryLoadTask(taskId, context)
      ?? (await this.store.listTasks({}, context)).find((candidate) => sameTaskRefId(candidate.id, taskId));
    if (!task || !this.isTaskWithinOwnerScope(task, context)) {
      throw new SuperAgentOrchestrationError(
        'TASK_NOT_FOUND',
        `Task not found in current owner scope: ${taskId}`,
      );
    }

    // HTTP passes the generation admitted before the Task lookup. Direct tools
    // supply their own calling context; their arguments cannot choose a fence.
    const threadId = input.callerThreadId ?? nonEmptyString(task.metadata?.parentThreadId);
    let controller = authority;
    if (!controller && input.callerTaskId && threadId) {
      const scope = { taskId: input.callerTaskId, threadId };
      const fence = await this.readControllerFence(scope, context);
      if (fence) controller = { scope, fence };
    }
    const beforeCommit = controller
      ? this.requireCurrentController.bind(this, controller, input.callerRunId, context, 'STALE_SUPERVISOR')
      : undefined;
    const runs = await this.store.listRuns({ task: task.id }, context);
    if (input.callerRunId && runs.some((run) => run.id === input.callerRunId)) {
      throw new SuperAgentOrchestrationError(
        'SELF_CANCELLATION_FORBIDDEN',
        'Cannot cancel the currently executing SuperAgent run',
      );
    }

    const cancelRunFn = this.options.cancelRun ?? cancelRun;
    const cancelledRunIds: string[] = [];
    for (const run of runs) {
      if (['queued', 'running', 'waiting_input', 'waiting_runner'].includes(run.status)) {
        await cancelRunFn({
          beforeCommit,
          store: this.store,
          runId: run.id,
          context,
          resourceIri: (record) => record.id,
        });
        if (beforeCommit && this.options.emitRunCancel) await beforeCommit();
        await this.options.emitRunCancel?.(run.id);
        cancelledRunIds.push(run.id);
      }
    }

    const previousStatus = task.status;
    const alreadyTerminal = isTerminalTaskStatus(previousStatus);
    const existingMeta = task.metadata ?? {};
    const existingReason = nonEmptyString(existingMeta.cancelledReason);
    const nextReason = existingReason ?? reason;
    const nextSupersededByTaskId = nonEmptyString(input.supersededByTaskId)
      ?? nonEmptyString(existingMeta.supersededByTaskId);
    const nextStatus = alreadyTerminal ? previousStatus : TaskStatus.CANCELLED;

    const updatedTask: TaskRecordData = {
      ...task,
      status: nextStatus,
      metadata: {
        ...existingMeta,
        cancelledReason: nextReason,
        superseded: true,
        ...(nextSupersededByTaskId ? { supersededByTaskId: nextSupersededByTaskId } : {}),
      },
      updatedAt: nowTimestamp(),
    };
    if (beforeCommit) await beforeCommit();
    await this.store.saveTask(updatedTask, context);

    return {
      taskId: updatedTask.id,
      previousStatus,
      taskStatus: updatedTask.status,
      cancelledRunIds,
      alreadyTerminal,
      reason: nextReason,
      superseded: true,
      ...(nextSupersededByTaskId ? { supersededByTaskId: nextSupersededByTaskId } : {}),
    };
  }

  /**
   * Handle terminal `xpod/run.finished` events:
   * 1. Suppress stale callbacks for cancelled/superseded tasks so obsolete
   *    worker outputs never pollute Pod Evidence or wake SuperAgent.
   * 2. Auto-persist a durable Pod `Evidence` record (idempotently per `runId`) for
   *    finished child Worker runs (`agentRole !== 'superagent'` with `parentTaskId`).
   * 3. Run `prepareReverseWakeFromRunFinished` (CausalChain cycle & `maxHops` breaker).
   * 4. Wake the target SuperAgent review Run with Worker run/evidence context.
   *
   * Ordinary tasks without `parentTaskId` or `notifyAgentId` exit immediately with zero I/O.
   */
  public async handleRunFinished(
    event: RunFinishedEventData,
    context: TContext,
  ): Promise<SuperAgentRunFinishedOutcome> {
    return this.processRunFinished(event, context);
  }

  /**
   * Tell the SuperAgent that dispatched a Worker that the Worker has produced
   * nothing for a while (`reminder`) or was reclaimed for it (`reclaimed`).
   * Reuses the reverse-wake path, so routing, auth binding and the CausalChain
   * breaker are the ones a finished Worker gets. The prompt carries counts and
   * durations only. Each notice is created once per `kind` and `sequence`.
   */
  public async handleWorkerStalled(
    input: WorkerStalledNotice,
    context: TContext,
  ): Promise<SuperAgentRunFinishedOutcome> {
    const { run, kind, sequence } = input;
    const sourceTask = run.task ? await this.tryLoadTask(run.task, context) : undefined;
    const event = buildRunFinishedEvent({
      run, status: 'cancelled', taskMetadata: sourceTask?.metadata, context: context as StoreContext,
    });
    return this.processRunFinished(event, context, {
      kind,
      idempotencyKey: `stall-${kind}-${sequence}-${run.id}`,
      prompt: describeWorkerStall(input),
    });
  }

  private async processRunFinished(
    event: RunFinishedEventData,
    context: TContext,
    stall?: { kind: WorkerStalledNotice['kind']; idempotencyKey: string; prompt: string },
  ): Promise<SuperAgentRunFinishedOutcome> {
    if (!event.parentTaskId && !event.notifyAgentId) {
      return { evidenceIds: [], woken: false, blocked: false };
    }

    const sourceTask = event.taskId ? await this.tryLoadTask(event.taskId, context) : undefined;
    if (
      sourceTask?.status === TaskStatus.CANCELLED
      || sourceTask?.metadata?.superseded === true
      || (event.status === 'cancelled' && Boolean(sourceTask?.metadata?.supersededByTaskId))
    ) {
      this.logger.info(
        `Suppressed reverse wake for superseded/cancelled task ${event.taskId ?? event.runId} (run ${event.runId})`,
      );
      return {
        evidenceIds: [],
        woken: false,
        blocked: true,
        errorCode: 'SUPERSEDED_OR_CANCELLED_TASK',
      };
    }

    const sourceRun = await this.tryLoadRun(event.runId, context);
    const effectiveRole = this.resolveFinishedRunRole(event, sourceTask, sourceRun);

    // A Run reclaimed for producing nothing has already told its SuperAgent.
    if (!stall && sourceRun?.metadata?.stallReclaim) return { evidenceIds: [], woken: false, blocked: false };

    const codeGateOutcome = (!stall && effectiveRole !== 'superagent' && event.status === 'completed')
      ? await this.maybeRunDeterministicCodeGate(event, sourceTask, context)
      : undefined;
    const evidenceIds = codeGateOutcome?.evidenceId
      ? [codeGateOutcome.evidenceId]
      : (!stall && effectiveRole !== 'superagent' && Boolean(event.parentTaskId))
        ? await this.ensureWorkerTerminalEvidence(event, context)
        : [];

    if (sourceTask?.metadata?.notifyOnFinish === false || sourceRun?.metadata?.notifyOnFinish === false) {
      return { evidenceIds, woken: false, blocked: false };
    }

    // A SuperAgent's own Run wakes another Agent only when its Task asks for that.
    if (effectiveRole === 'superagent' && !event.notifyAgentId) {
      return { evidenceIds, woken: false, blocked: false };
    }

    const decision = prepareReverseWakeFromRunFinished(event);
    if (!decision.shouldWake) {
      if (decision.blocked) {
        this.logger.warn(
          `Blocked reverse wake for run ${event.runId} (${decision.error.code}): ${decision.error.message}`,
        );
        await this.options.onReverseWakeBlocked?.(decision.error, event, context);
        return {
          evidenceIds,
          woken: false,
          blocked: true,
          errorCode: decision.error.code,
        };
      }
      return { evidenceIds, woken: false, blocked: false };
    }

    const request = decision.request;
    const parentTask = request.parentTaskId
      ? await this.tryLoadTask(request.parentTaskId, context)
      : undefined;
    const placed = sourceRun?.deliveryState === 'accepted' || (sourceTask && taskExecutionDevice(sourceTask) !== undefined);
    if (placed && request.parentTaskId && !(sourceTask && sourceRun && parentTask)) {
      // The review is created once. Guessing its device or runner from an
      // unreadable parent would fix it in the wrong place, so let the device retry.
      throw new Error(`The parent of device Run ${event.runId} could not be read`);
    }

    const resolvedBinding = await this.resolveInheritedAuthBinding({
      parentTask: sourceTask?.authBinding ? sourceTask : parentTask,
      parentRun: sourceRun,
      parentTaskId: request.parentTaskId ?? request.sourceTaskId,
      parentRunId: request.parentRunId ?? request.sourceRunId,
      context,
    });
    const authBinding = resolvedBinding.binding;
    const executionContext = await this.resolveBoundExecutionContext(resolvedBinding, context);
    this.options.contextRecorder?.(executionContext);

    const inheritedBudget = clampInheritedBudget(
      readBudgetLimits(parentTask?.metadata?.budget),
      readBudgetLimits(sourceTask?.metadata?.budget),
    );
    // A SuperAgent can have any Agent id, so its own Task decides whether the wake returns to it.
    const targetsParentSuperAgent = parentTask?.metadata?.agentRole === 'superagent'
      && nonEmptyString(parentTask.metadata.agentId) === request.targetAgentId;
    const targetRole: AgentRole = targetsParentSuperAgent || request.targetAgentId.trim().toLowerCase() === 'superagent'
      ? 'superagent'
      : 'worker';

    const evidenceSuffix = evidenceIds.length > 0
      ? `\nRecorded evidence IDs: ${evidenceIds.join(', ')}`
      : '';
    const codeGateSuffix = codeGateOutcome
      ? `\nDeterministic code gate: ${codeGateOutcome.report.passed ? 'PASSED' : 'FAILED'} — ${codeGateOutcome.report.summary}`
      : '';
    const workerInstruction = nonEmptyString(sourceTask?.prompt);
    const parentRequest = parentTask?.metadata?.agentRole === 'superagent'
      ? nonEmptyString(parentTask.prompt)
      : undefined;
    const workerInstructionSuffix = workerInstruction
      ? `\n\nInstruction the Worker received:\n${cutText(workerInstruction, 4000)}`
      : '';
    const parentRequestSuffix = parentRequest
      ? `\n\nOriginal request of your SuperAgent Task, for its goal and remaining steps (do not repeat steps that are already done):\n${cutText(parentRequest, 6000)}`
      : '';
    const reviewPrompt = stall
      ? `${stall.prompt}${workerInstructionSuffix}${parentRequestSuffix}`
      : `${request.reviewPrompt}${evidenceSuffix}${codeGateSuffix}${workerInstructionSuffix}${parentRequestSuffix}`;

    const customWakeTarget = await this.options.resolveWakeTarget?.(request, executionContext);
    let controlState: { current?: SupervisorFence; route?: SupervisorControllerRoute } | undefined;
    if (parentTask?.id && parentTask.thread && this.store.applySuperAgentControl) {
      try {
        controlState = await this.readControllerState(
          { taskId: parentTask.id, threadId: parentTask.thread },
          executionContext,
        );
      } catch {
        // Unmanaged parent tasks may not have a SuperAgentControl record.
      }
    }
    const wakeRunner = customWakeTarget?.runner?.trim()
      || controlState?.route?.runner?.trim()
      || parentTask?.runner?.trim()
      || sourceRun?.runner?.trim()
      || this.options.defaultWakeRunner?.trim()
      || 'pi:pi';
    const wakeExecutionDeviceId = customWakeTarget?.executionDeviceId?.trim()
      || controlState?.route?.executionDeviceId?.trim()
      || (parentTask && taskExecutionDevice(parentTask));
    const wakeModel = nonEmptyString(parentTask?.metadata?.model);
    const wakeModelTier = nonEmptyString(parentTask?.metadata?.modelTier);
    const controllerGeneration = customWakeTarget?.controllerGeneration ?? controlState?.current?.generation;
    const controllerInstanceId = customWakeTarget?.controllerInstanceId ?? controlState?.current?.instanceId;

    const taskService = this.getTaskServiceFn();
    const created = await taskService.createTask({
      title: stall
        ? `Worker ${request.sourceAgentId} ${stall.kind === 'reclaimed' ? 'reclaimed' : 'stalled'}`
        : `Review ${request.sourceAgentId} (${request.sourceStatus})`,
      prompt: reviewPrompt,
      workspace: request.workspace,
      runner: wakeRunner,
      ...(wakeExecutionDeviceId ? { executionDeviceId: wakeExecutionDeviceId } : {}),
      // A replayed completion must find the review it already created.
      idempotencyKey: stall?.idempotencyKey ?? reverseWakeKey(request.sourceRunId),
      triggerKind: TaskTriggerKind.ONCE,
      authBinding,
      agentId: request.targetAgentId,
      agentRole: targetRole,
      parentTaskId: request.parentTaskId ?? request.sourceTaskId,
      parentRunId: request.sourceRunId,
      notifyAgentId: undefined,
      causalChain: request.causalChain,
      background: this.wakeInBackground,
      metadata: {
        reverseWake: {
          sourceTaskId: request.sourceTaskId,
          sourceRunId: request.sourceRunId,
          sourceAgentId: request.sourceAgentId,
          sourceStatus: stall ? stall.kind : request.sourceStatus,
          evidenceIds,
          ...(controllerGeneration !== undefined ? { controllerGeneration } : {}),
          ...(controllerInstanceId ? { controllerInstanceId } : {}),
        },
        ...(wakeModel ? { model: wakeModel } : {}),
        ...(wakeModelTier ? { modelTier: wakeModelTier } : {}),
        ...(inheritedBudget ? { budget: inheritedBudget } : {}),
      },
    }, executionContext);

    await this.options.onReverseWake?.(
      request,
      {
        taskId: created.task.id,
        runId: created.run?.id,
        evidenceIds,
      },
      event,
      executionContext,
    );

    return {
      evidenceIds,
      woken: true,
      blocked: false,
      wakeTaskId: created.task.id,
      ...(created.run?.id ? { wakeRunId: created.run.id } : {}),
    };
  }

  private async maybeRunDeterministicCodeGate(
    event: RunFinishedEventData,
    sourceTask: TaskRecordData | undefined,
    context: TContext,
  ): Promise<{ report: CodeGateReport; evidenceId?: string } | undefined> {
    // A device Worker owns its workspace, including Git configuration that can
    // name programs. The host must not run the gate there outside its sandbox.
    if (!this.options.runCodeGate && sourceTask && taskExecutionDevice(sourceTask) !== undefined) return undefined;
    const workspaceDir = resolveLocalWorkspaceDir(event.workspace);
    const meta = sourceTask?.metadata ?? {};
    const ownedPaths = Array.isArray(meta.ownedPaths)
      ? meta.ownedPaths.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
      : [];
    const commands = Array.isArray(meta.codeGateCommands)
      ? meta.codeGateCommands.filter(isCodeGateCommandSpec)
      : [];

    if (!this.options.runCodeGate) {
      if (!workspaceDir || !existsSync(workspaceDir)) return undefined;
      const isGitWorkspace = existsSync(path.join(workspaceDir, '.git'));
      if (commands.length === 0 && (!isGitWorkspace || ownedPaths.length === 0)) return undefined;
    }
    const targetDir = workspaceDir ?? String(event.workspace);
    const runner = this.options.runCodeGate ?? runDeterministicCodeGate;
    let report: CodeGateReport;
    try {
      report = await runner({
        workspaceDir: targetDir,
        ...(ownedPaths.length > 0 ? { ownedPaths } : {}),
        ...(commands.length > 0 ? { commands } : {}),
      });
    } catch (err) {
      this.logger.warn(`Deterministic code gate skipped for run ${event.runId}: ${String(err)}`);
      return undefined;
    }

    if (typeof this.store.saveEvidence !== 'function') {
      return { report };
    }
    const record = buildCodeGateEvidenceRecord(report, {
      id: `code-gate-${event.runId}`,
      runId: event.runId,
      ...(event.taskId ? { taskId: event.taskId } : {}),
      about: event.taskId ?? event.runId,
    });
    const saved = await this.store.saveEvidence(context, {
      evidenceKind: record.evidenceKind,
      about: record.about ?? (event.taskId ?? event.runId),
      ...(event.taskId ? { task: event.taskId } : {}),
      run: event.runId,
      thread: event.threadId,
      summary: record.summary,
      source: record.source,
      actor: toAgentActorUri('deterministic_code_gate'),
      outcome: record.outcome,
      metadata: {
        ...(record.metadata ?? {}),
        runId: event.runId,
        ...(event.taskId ? { taskId: event.taskId } : {}),
        ...(event.parentTaskId ? { parentTaskId: event.parentTaskId } : {}),
        ...(event.parentRunId ? { parentRunId: event.parentRunId } : {}),
        agentId: event.agentId,
        status: event.status,
        workspace: event.workspace,
        ...(event.outputSummary ? { outputSummary: event.outputSummary } : {}),
      },
    });
    return { report, evidenceId: saved.id };
  }

  private async ensureWorkerTerminalEvidence(
    event: RunFinishedEventData,
    context: TContext,
  ): Promise<string[]> {
    if (typeof this.store.saveEvidence !== 'function') {
      return [];
    }
    if (typeof this.store.listEvidence === 'function') {
      const existing = await this.store.listEvidence(context, { runId: event.runId });
      if (existing.length > 0) {
        return existing.map((item) => item.id);
      }
    }

    const summary = event.outputSummary?.trim()
      || event.error?.trim()
      || `Worker "${event.agentId}" finished run ${event.runId} with status ${event.status}`;
    const saved = await this.store.saveEvidence(context, {
      evidenceKind: EvidenceKind.RUNTIME_LOG,
      about: event.taskId ?? event.runId,
      ...(event.taskId ? { task: event.taskId } : {}),
      run: event.runId,
      thread: event.threadId,
      summary,
      source: event.workspace,
      actor: toAgentActorUri(event.agentId),
      outcome: event.status,
      metadata: {
        runId: event.runId,
        ...(event.taskId ? { taskId: event.taskId } : {}),
        ...(event.parentTaskId ? { parentTaskId: event.parentTaskId } : {}),
        ...(event.parentRunId ? { parentRunId: event.parentRunId } : {}),
        agentId: event.agentId,
        status: event.status,
        workspace: event.workspace,
        ...(event.outputSummary ? { outputSummary: event.outputSummary } : {}),
        ...(event.error ? { error: event.error } : {}),
        ...(event.causalChain ? { causalChain: event.causalChain } : {}),
      },
    });
    return [saved.id];
  }

  private resolveFinishedRunRole(
    event: RunFinishedEventData,
    task: TaskRecordData | undefined,
    run: RunRecordData | undefined,
  ): AgentRole {
    const runRole = run?.metadata?.agentRole;
    if (runRole === 'superagent' || runRole === 'worker') {
      return runRole;
    }
    const taskRole = task?.metadata?.agentRole;
    if (taskRole === 'superagent' || taskRole === 'worker') {
      return taskRole;
    }
    if (event.agentId.trim().toLowerCase() === 'superagent') {
      return 'superagent';
    }
    return 'worker';
  }

  private buildWorkerPrompt(instruction: string, contextRefs?: string[], ownedPaths?: string[]): string {
    const sections = [instruction.trim()];
    if (ownedPaths && ownedPaths.length > 0) {
      sections.push(`Owned workspace paths:\n${ownedPaths.map((entry) => `- ${entry}`).join('\n')}`);
    }
    if (contextRefs && contextRefs.length > 0) {
      sections.push(`Context references:\n${contextRefs.map((ref) => `- ${ref}`).join('\n')}`);
    }
    return sections.join('\n\n');
  }

  private isTaskWithinOwnerScope(task: TaskRecordData, context: TContext): boolean {
    const auth = context.auth as { type?: unknown; webId?: unknown } | undefined;
    const callerWebId = auth?.type === 'solid' && typeof auth.webId === 'string' && auth.webId.trim().length > 0
      ? auth.webId.trim()
      : undefined;
    const taskWebId = nonEmptyString(task.authBinding?.webId);
    if (callerWebId && taskWebId && callerWebId !== taskWebId) {
      return false;
    }
    return true;
  }

  private requireStoreContext(context: TContext | undefined, operation: string): TContext {
    const resolved = context ?? this.options.getDefaultContext?.();
    if (!resolved) {
      throw new Error(`SuperAgentHost.${operation} requires a StoreContext`);
    }
    return resolved;
  }

  private async tryLoadTask(taskId: string, context: TContext): Promise<TaskRecordData | undefined> {
    try {
      return await this.store.loadTask(taskId, context);
    } catch {
      return undefined;
    }
  }

  private async tryLoadRun(runId: string, context: TContext): Promise<RunRecordData | undefined> {
    try {
      return await this.store.loadRun(runId, context);
    } catch {
      return undefined;
    }
  }

  private async tryLoadParentTask(
    parentTaskId: string | undefined,
    parentRunId: string | undefined,
    context: TContext,
  ): Promise<TaskRecordData | undefined> {
    if (parentTaskId) {
      const direct = await this.tryLoadTask(parentTaskId, context);
      if (direct) {
        return direct;
      }
    }
    if (parentRunId) {
      const run = await this.tryLoadRun(parentRunId, context);
      if (run?.task) {
        return this.tryLoadTask(run.task, context);
      }
    }
    return undefined;
  }

  private async resolveInheritedAuthBinding(input: {
    parentTask?: TaskRecordData;
    parentRun?: RunRecordData;
    parentTaskId?: string;
    parentRunId?: string;
    context: TContext;
  }): Promise<{ binding: TaskAuthBindingSnapshot; requireResolvedContext: boolean }> {
    if (input.parentTask?.authBinding) {
      return { binding: input.parentTask.authBinding, requireResolvedContext: true };
    }
    const runBinding = input.parentRun?.metadata?.authBinding as TaskAuthBindingSnapshot | undefined;
    if (runBinding && typeof runBinding.id === 'string' && runBinding.id.trim().length > 0) {
      return { binding: runBinding, requireResolvedContext: true };
    }
    const resolved = await this.options.resolveAuthBinding?.({
      parentTaskId: input.parentTaskId,
      parentRunId: input.parentRunId,
      context: input.context,
    });
    if (resolved) {
      return { binding: resolved, requireResolvedContext: true };
    }

    const auth = input.context.auth as {
      type?: unknown;
      webId?: unknown;
      clientId?: unknown;
      taskCredential?: { credentialRef?: unknown };
    } | undefined;
    const contextTaskCredential = input.context.taskCredential as { credentialRef?: unknown } | undefined;
    const webId = auth?.type === 'solid' && typeof auth.webId === 'string' && auth.webId.trim().length > 0
      ? auth.webId.trim()
      : undefined;
    const credentialRef = typeof contextTaskCredential?.credentialRef === 'string' && contextTaskCredential.credentialRef.trim().length > 0
      ? contextTaskCredential.credentialRef.trim()
      : (typeof auth?.taskCredential?.credentialRef === 'string' && auth.taskCredential.credentialRef.trim().length > 0
        ? auth.taskCredential.credentialRef.trim()
        : undefined);
    const clientId = typeof auth?.clientId === 'string' && auth.clientId.trim().length > 0
      ? auth.clientId.trim()
      : undefined;

    if (webId && credentialRef) {
      return {
        binding: {
          id: credentialRef,
          kind: TaskAuthBindingKind.SOLID_CLIENT_CREDENTIALS,
          webId,
          clientId: clientId ?? 'task-credential',
          status: TaskAuthBindingStatus.ACTIVE,
          createdAt: nowTimestamp(),
        },
        requireResolvedContext: true,
      };
    }

    const explicitBindingId = typeof input.context.authBindingId === 'string' && input.context.authBindingId.trim().length > 0
      ? input.context.authBindingId.trim()
      : undefined;
    if (webId && clientId) {
      return {
        binding: {
          id: explicitBindingId ?? 'task-auth-inline',
          kind: TaskAuthBindingKind.SOLID_CLIENT_CREDENTIALS,
          webId,
          clientId,
          status: TaskAuthBindingStatus.ACTIVE,
          createdAt: nowTimestamp(),
        },
        requireResolvedContext: Boolean(explicitBindingId),
      };
    }

    throw new Error('Unable to resolve TaskAuthBinding for SuperAgent child/review task');
  }

  private async resolveBoundExecutionContext(
    resolved: { binding: TaskAuthBindingSnapshot; requireResolvedContext: boolean },
    baseContext: TContext,
  ): Promise<TContext> {
    const authBinding = resolved.binding;
    if (
      authBinding.status !== TaskAuthBindingStatus.ACTIVE
      || (authBinding.expiresAt !== undefined && authBinding.expiresAt <= nowTimestamp())
    ) {
      throw new Error(`Task auth binding is inactive or expired: ${authBinding.id}`);
    }
    if (this.options.resolveRunContext && authBinding.id) {
      const bound = await this.options.resolveRunContext(authBinding.id, baseContext);
      if (bound) {
        return stripEphemeralAiConnection(bound);
      }
      if (resolved.requireResolvedContext) {
        throw new Error(`Bound task credential is unavailable or revoked: ${authBinding.id}`);
      }
    }
    return stripEphemeralAiConnection(baseContext);
  }

  private async resolveTargetRun(
    task: TaskRecordData,
    runId: string | undefined,
    context: TContext,
  ): Promise<RunRecordData | undefined> {
    if (runId) {
      const direct = await this.store.loadRun(runId, context);
      if (direct.task !== task.id) {
        throw new Error(`Run ${runId} does not belong to task ${task.id}`);
      }
      return direct;
    }
    const runs = await this.store.listRuns({ task: task.id, limit: 1 }, context);
    return runs[0];
  }

  private async extractRunOutputSummary(
    task: TaskRecordData,
    run: RunRecordData,
    context: TContext,
  ): Promise<string | undefined> {
    const threadRef = toThreadRef({ thread_id: task.thread || run.thread });
    const assistantItemId = typeof run.metadata?.assistantItemId === 'string'
      ? run.metadata.assistantItemId
      : undefined;
    if (assistantItemId) {
      try {
        const item = await this.store.loadItem(threadRef, assistantItemId, context);
        if (item.type === 'assistant_message') {
          const text = extractAssistantMessageText(item.content).trim();
          if (text) {
            return text;
          }
        }
      } catch {
        // The referenced item may have been pruned. Run steps retain the exact binding.
      }
    }

    // A Thread can contain multiple attempts. Its latest message cannot prove this Run's output.
    try {
      const steps = await this.store.loadRunSteps(run.id, context);
      const deltaText = steps
        .filter((step) => step.type === RunStepType.TEXT_DELTA)
        .map((step) => {
          const delta = step.data?.delta;
          return typeof delta === 'string' ? delta : (step.message ?? '');
        })
        .join('')
        .trim();
      if (deltaText) {
        return deltaText;
      }
    } catch {
      // Fall through to run error.
    }

    return run.error?.trim() || undefined;
  }

  private async loadEvidencesForTask(
    taskId: string,
    runId: string,
    context: TContext,
  ): Promise<TaskRunEvidenceSummary[]> {
    if (typeof this.store.listEvidence !== 'function') {
      return [];
    }
    const records = await this.store.listEvidence(context, { taskId, runId });
    return records.map((record) => ({
      id: record.id,
      evidenceKind: record.evidenceKind,
      ...(record.summary ? { summary: record.summary } : {}),
      ...(record.source ? { source: record.source } : {}),
      ...(record.outcome ? { outcome: record.outcome } : {}),
      createdAt: record.createdAt instanceof Date ? record.createdAt.toISOString() : record.createdAt,
    }));
  }

  private async loadApprovalsForTask(
    task: TaskRecordData,
    run: RunRecordData,
    context: TContext,
  ): Promise<TaskRunApprovalSummary[]> {
    const threadId = run.thread || task.thread;
    if (!threadId) {
      return [];
    }

    const waitingTool = run.metadata?.waitingTool as { itemId?: string; approval?: string } | undefined;
    let items: ClientToolCallItem[];
    try {
      const page = await this.store.loadThreadItems(toThreadRef({ thread_id: threadId }), undefined, 200, 'asc', context);
      items = page.data.filter((item): item is ClientToolCallItem =>
        item.type === 'client_tool_call'
        && item.name === 'request_approval'
        // Only the exact waiting item can link a checkpoint that has no Run id.
        && (item.metadata?.runId === run.id
          || (item.metadata?.runId === undefined && item.id === waitingTool?.itemId)));
    } catch {
      return [];
    }

    const summaries: TaskRunApprovalSummary[] = [];

    for (const item of items) {
      const parsedArgs = parseJsonRecord(item.arguments);
      const parsedOutput = parseJsonRecord(item.output);
      const approvalIri = (typeof item.metadata?.approval === 'string' && item.metadata.approval)
        || (waitingTool?.itemId === item.id && typeof waitingTool.approval === 'string' ? waitingTool.approval : undefined)
        || (typeof parsedOutput?.approval === 'string' ? parsedOutput.approval : undefined);

      if (approvalIri && typeof this.store.readTaskApproval === 'function') {
        try {
          const row = await this.store.readTaskApproval(approvalIri, context);
          if (row) {
            summaries.push({
              id: approvalIri,
              status: String(row.status),
              toolName: row.toolName ?? item.name,
              ...(row.target ? { target: row.target } : {}),
              ...(row.action ? { action: row.action } : {}),
              ...(row.risk ? { risk: row.risk } : {}),
              ...(row.decisionBy ? { decisionBy: row.decisionBy } : {}),
              ...(row.resolvedAt ? { resolvedAt: row.resolvedAt instanceof Date ? row.resolvedAt.toISOString() : String(row.resolvedAt) } : {}),
            });
            continue;
          }
        } catch {
          // Fall back to checkpoint item projection.
        }
      }

      const decisionStatus = typeof parsedOutput?.decision === 'string'
        ? parsedOutput.decision
        : (item.status === 'pending' ? 'pending' : (item.status ?? 'pending'));
      summaries.push({
        id: approvalIri ?? item.call_id ?? item.id,
        status: decisionStatus,
        toolName: item.name,
        ...(typeof parsedArgs?.target === 'string' ? { target: parsedArgs.target } : {}),
        ...(typeof parsedArgs?.action === 'string' ? { action: parsedArgs.action } : {}),
        ...(typeof parsedArgs?.risk === 'string' ? { risk: parsedArgs.risk } : {}),
      });
    }

    return summaries;
  }
}

/** One review per finished Run, whichever process reports the completion. */
export interface WorkerStalledNotice {
  run: RunRecordData;
  kind: 'reminder' | 'reclaimed';
  /** 1-based reminder count; always 1 for a reclaim. */
  sequence: number;
  runningSeconds: number;
  idleSeconds: number;
  operations: number;
  outputs: number;
}

function describeWorkerStall(input: WorkerStalledNotice): string {
  const minutes = (seconds: number): number => Math.max(1, Math.round(seconds / 60));
  const facts = `It has run for ${minutes(input.runningSeconds)} minutes, made ${input.operations} operations, `
    + `and has produced nothing for ${minutes(input.idleSeconds)} minutes `
    + `(${input.outputs === 0 ? 'no workspace change, report or dispatch at all' : 'no new workspace change, report or dispatch'}).`;
  if (input.kind === 'reclaimed') {
    return `Worker run "${input.run.id}" was cancelled automatically (reason: no-progress). ${facts}\n`
      + 'Narrow the scope or answer its open design questions, then dispatch it again.';
  }
  return `Worker run "${input.run.id}" is still running but looks stalled. ${facts}\n`
    + 'Narrow its scope, or reclaim it with `xpod task cancel <taskId> --reason \'...\'`.';
}

function reverseWakeKey(sourceRunId: string): string {
  return createHash('sha256').update(JSON.stringify(['xpod-reverse-wake-v1', sourceRunId])).digest('hex');
}

function toAgentActorUri(agentId: string): string {
  const trimmed = agentId.trim();
  if (/^[a-z][a-z0-9+.-]*:/iu.test(trimmed)) {
    return trimmed;
  }
  return `urn:xpod:agent:${encodeURIComponent(trimmed || 'agent')}`;
}

function stripEphemeralAiConnection<TContext extends StoreContext>(context: TContext): TContext {
  if (!('aiConnection' in context)) {
    return context;
  }
  const copy = { ...context };
  delete (copy as Record<string, unknown>).aiConnection;
  return copy;
}

function readBudgetLimits(value: unknown): SuperAgentBudgetLimits | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return undefined;
  }
  const record = value as Record<string, unknown>;
  const result: SuperAgentBudgetLimits = {};
  if (typeof record.maxRuns === 'number' && Number.isFinite(record.maxRuns) && record.maxRuns > 0) {
    result.maxRuns = Math.floor(record.maxRuns);
  }
  if (typeof record.maxTokens === 'number' && Number.isFinite(record.maxTokens) && record.maxTokens > 0) {
    result.maxTokens = Math.floor(record.maxTokens);
  }
  if (typeof record.maxDurationMs === 'number' && Number.isFinite(record.maxDurationMs) && record.maxDurationMs > 0) {
    result.maxDurationMs = Math.floor(record.maxDurationMs);
  }
  if (typeof record.maxCostUsd === 'number' && Number.isFinite(record.maxCostUsd) && record.maxCostUsd > 0) {
    result.maxCostUsd = record.maxCostUsd;
  }
  return Object.keys(result).length > 0 ? result : undefined;
}

function parseJsonRecord(value: string | undefined): Record<string, unknown> | undefined {
  if (!value || typeof value !== 'string') {
    return undefined;
  }
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : undefined;
  } catch {
    return undefined;
  }
}

function cutText(value: string, maxLength: number): string {
  return value.length > maxLength ? value.slice(0, maxLength) : value;
}

function taskAssignment(task: TaskRecordData) {
  const assignedDeviceId = taskExecutionDevice(task);
  return {
    ...(task.workKey && { workKey: task.workKey }),
    ...(assignedDeviceId && { assignedDeviceId }),
  };
}

/** Preserve observations without inferring liveness or exposing private execution credentials. */
function runObservation(run: RunRecordData) {
  return {
    runId: run.id, status: run.status,
    ...(run.deliveryState && { deliveryState: run.deliveryState }),
    ...(run.executionDeviceId && { executionDeviceId: run.executionDeviceId }),
    ...(run.heartbeatAt !== undefined && { heartbeatAt: run.heartbeatAt }),
    ...(run.leaseExpiresAt !== undefined && { leaseExpiresAt: run.leaseExpiresAt }),
  };
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function normalizeOptionalStringList(values: unknown): string[] | undefined {
  if (!Array.isArray(values)) {
    return undefined;
  }
  const normalized = values
    .filter((item): item is string => typeof item === 'string')
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
  return normalized.length > 0 ? Array.from(new Set(normalized)) : undefined;
}

function readStringArray(value: unknown): string[] | undefined {
  return normalizeOptionalStringList(value);
}

function readNormalizedOwnedPaths(value: unknown): string[] | undefined {
  const raw = readStringArray(value);
  if (!raw) {
    return undefined;
  }
  try {
    return normalizeOwnedPaths(raw);
  } catch {
    return undefined;
  }
}

function normalizeWorkspaceRef(workspace: string): string {
  return workspace.trim().replace(/\/+$/u, '');
}

function isTerminalTaskStatus(status: string): boolean {
  return status === TaskStatus.COMPLETED
    || status === TaskStatus.FAILED
    || status === TaskStatus.CANCELLED;
}

function clampListTasksLimit(limit: number | undefined): number {
  if (typeof limit !== 'number' || !Number.isFinite(limit) || limit < 1) {
    return DEFAULT_LIST_TASKS_LIMIT;
  }
  return Math.min(Math.floor(limit), MAX_LIST_TASKS_LIMIT);
}

function resolveLocalWorkspaceDir(workspace: string | undefined): string | undefined {
  if (typeof workspace !== 'string') return undefined;
  const trimmed = workspace.trim();
  if (!trimmed) return undefined;
  if (trimmed.startsWith('file://')) {
    try {
      return fileURLToPath(trimmed);
    } catch {
      return undefined;
    }
  }
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//u.test(trimmed)) {
    return undefined;
  }
  return trimmed.startsWith('/') ? trimmed : undefined;
}

function isCodeGateCommandSpec(value: unknown): value is CodeGateCommandSpec {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Record<string, unknown>;
  return typeof candidate.id === 'string'
    && candidate.id.trim().length > 0
    && typeof candidate.command === 'string'
    && candidate.command.trim().length > 0
    && Array.isArray(candidate.args)
    && candidate.args.every((arg) => typeof arg === 'string');
}
