import { getLoggerFor } from 'global-logger-factory';
import type { ChatKitStore, StoreContext } from '../chatkit/store';
import { EvidenceKind, ReportKind, ReportStatus } from '../chatkit/schema';
import {
  extractAssistantMessageText,
  nowTimestamp,
  toThreadRef,
  type AssistantMessageItem,
  type ClientToolCallItem,
} from '../chatkit/types';
import {
  TaskAuthBindingKind,
  TaskAuthBindingStatus,
  type TaskAuthBindingSnapshot,
} from '../tasks/TaskAuthBinding';
import { TaskTriggerKind } from '../tasks/schema';
import type { CreateTaskInput, CreateTaskResult } from '../tasks/TaskService';
import type { TaskRecordData, TaskStore } from '../tasks/store';
import type { AgentRole } from './AgentRuntimeTypes';
import {
  CausalChainError,
  readCausalChain,
  validateCausalChainIntegrity,
  type CausalChain,
} from './CausalChain';
import type { CustomToolsResolver, RunFinishedEventData } from './RunExecutionBackend';
import { prepareReverseWakeFromRunFinished, type ReverseWakeRequest } from './RunFinishedEvent';
import { XpodRunStepType as RunStepType } from './schema';
import type { RunRecordData, RunStore } from './store';
import {
  clampInheritedBudget,
  createSuperAgentCustomToolsResolver,
  SUPERAGENT_ORCHESTRATION_TOOL_NAMES,
  type DispatchWorkerTaskHostInput,
  type DispatchWorkerTaskResult,
  type GetTaskRunResultHostInput,
  type SubmitReviewReportHostInput,
  type SubmitReviewReportResult,
  type SuperAgentBudgetLimits,
  type SuperAgentToolHost,
  type TaskRunApprovalSummary,
  type TaskRunEvidenceSummary,
  type TaskRunResultSnapshot,
} from './SuperAgentTools';

export type SuperAgentHostStore<TContext = StoreContext> = ChatKitStore<TContext> & RunStore<TContext> & TaskStore<TContext>;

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
}

/**
 * Host adapter bridging SuperAgent orchestration tools (`dispatch_worker_task`,
 * `get_task_run_result`, `submit_review_report`) and `xpod/run.finished` terminal
 * events into Xpod's Pod-backed Task/Run/Evidence/Report services.
 */
export class SuperAgentHost<TContext extends StoreContext = StoreContext> implements SuperAgentToolHost {
  private readonly logger = getLoggerFor(this);
  private readonly store: SuperAgentHostStore<TContext>;
  private readonly getTaskServiceFn: () => SuperAgentTaskServicePort<TContext>;
  private readonly dispatchInBackground: boolean;
  private readonly wakeInBackground: boolean;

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
  }

  public createCustomToolsResolver(): CustomToolsResolver {
    return createSuperAgentCustomToolsResolver(this, {
      resolveTaskId: (input) => input.taskId ?? input.causalChain?.parentTaskId,
      resolveBudget: (input) => input.budget,
    });
  }

  public async dispatchWorkerTask(input: DispatchWorkerTaskHostInput): Promise<DispatchWorkerTaskResult> {
    const causalChain = validateCausalChainIntegrity(input.causalChain);
    if (causalChain.hopCount > causalChain.maxHops) {
      throw new CausalChainError(
        'CAUSAL_CHAIN_MAX_HOPS_EXCEEDED',
        `CausalChain hopCount (${causalChain.hopCount}) exceeds maxHops (${causalChain.maxHops})`,
        { chain: causalChain, nextAgentId: input.targetAgentId },
      );
    }

    const baseContext = this.requireStoreContext(input.storeContext as TContext | undefined, 'dispatchWorkerTask');
    const parentTask = await this.tryLoadParentTask(input.parentTaskId, input.parentRunId, baseContext);
    const parentRun = !parentTask && input.parentRunId
      ? await this.tryLoadRun(input.parentRunId, baseContext)
      : undefined;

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

    const parentBudget = readBudgetLimits(parentTask?.metadata?.budget);
    const inheritedBudget = clampInheritedBudget(parentBudget, input.budget);
    const disallowedTools = Array.from(new Set([
      ...(input.disallowedTools ?? []),
      ...SUPERAGENT_ORCHESTRATION_TOOL_NAMES,
    ]));

    const prompt = this.buildWorkerPrompt(input.instruction, input.contextRefs);
    const background = input.waitForCompletion !== undefined
      ? !input.waitForCompletion
      : this.dispatchInBackground;
    const notifyAgentId = 'notifyAgentId' in input
      ? input.notifyAgentId
      : 'superagent';

    const taskService = this.getTaskServiceFn();
    const created = await taskService.createTask({
      title: input.title?.trim() || `Worker task (${input.targetAgentId})`,
      prompt,
      workspace: input.workspace,
      runner: input.runner?.trim() || 'pi:pi',
      triggerKind: TaskTriggerKind.ONCE,
      authBinding,
      agentId: input.targetAgentId,
      // Dispatched workers are always hard-locked to 'worker'.
      agentRole: 'worker',
      parentTaskId: input.parentTaskId ?? parentTask?.id,
      parentRunId: input.parentRunId,
      notifyAgentId,
      causalChain,
      background,
      metadata: {
        parentThreadId: input.parentThreadId,
        ...(input.contextRefs?.length ? { contextRefs: input.contextRefs } : {}),
        ...(input.allowedTools?.length ? { allowedTools: input.allowedTools } : {}),
        disallowedTools,
        ...(input.model?.trim() ? { model: input.model.trim() } : {}),
        ...(inheritedBudget ? { budget: inheritedBudget } : {}),
      },
    }, executionContext);

    return {
      taskId: created.task.id,
      ...(created.run?.id ? { runId: created.run.id } : {}),
      threadId: created.task.thread,
      status: created.run?.status ?? created.task.status,
      targetAgentId: input.targetAgentId,
      causalChain,
    };
  }

  public async getTaskRunResult(input: GetTaskRunResultHostInput): Promise<TaskRunResultSnapshot> {
    const context = this.requireStoreContext(input.storeContext as TContext | undefined, 'getTaskRunResult');
    const task = await this.store.loadTask(input.taskId, context);

    const targetRun = await this.resolveTargetRun(task, input.runId, context);
    const outputSummary = targetRun
      ? await this.extractRunOutputSummary(task, targetRun, context)
      : undefined;

    const evidences = await this.loadEvidencesForTask(task.id, input.runId, context);
    const approvals = await this.loadApprovalsForTask(task, targetRun, context);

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
      ...(task.title ? { title: task.title } : {}),
      ...(targetRun
        ? {
          latestRun: {
            runId: targetRun.id,
            status: targetRun.status,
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
    if (typeof this.store.saveReport !== 'function') {
      throw new Error('Configured ChatKitStore does not support Report persistence');
    }

    const task = await this.tryLoadTask(input.taskId, context);
    let runId = input.runId?.trim() || undefined;
    if (!runId && task) {
      const latest = (await this.store.listRuns({ task: task.id, limit: 1 }, context))[0];
      runId = latest?.id;
    }

    const now = new Date();
    const saved = await this.store.saveReport(context, {
      reportKind: ReportKind.REVIEW,
      status: ReportStatus.PUBLISHED,
      outcome: input.reportOutcome,
      about: task?.id ?? input.taskId,
      task: task?.id ?? input.taskId,
      ...(runId ? { run: runId } : {}),
      ...(task?.thread ? { thread: task.thread } : {}),
      evidence: input.evidenceIds,
      summary: input.summary,
      reviewer: toAgentActorUri(input.reviewerAgentId),
      actor: toAgentActorUri(input.reviewerAgentId),
      publishedAt: now,
      createdAt: now,
      updatedAt: now,
      metadata: {
        reviewerAgentId: input.reviewerAgentId,
        verdict: input.verdict,
        findings: input.findings,
        ...(input.nextAction ? { nextAction: input.nextAction } : {}),
        causalChain: input.causalChain,
      },
    });

    return {
      reportId: saved.id,
      taskId: task?.id ?? input.taskId,
      ...(saved.run ?? runId ? { runId: saved.run ?? runId } : {}),
      verdict: input.verdict,
      reportOutcome: input.reportOutcome,
      summary: saved.summary,
      evidenceIds: saved.evidence,
      findings: input.findings,
      ...(input.nextAction ? { nextAction: input.nextAction } : {}),
      createdAt: saved.createdAt.toISOString(),
    };
  }

  /**
   * Handle terminal `xpod/run.finished` events:
   * 1. Auto-persist a durable Pod `Evidence` record (idempotently per `runId`) for
   *    finished child Worker runs (`agentRole !== 'superagent'` with `parentTaskId`).
   * 2. Run `prepareReverseWakeFromRunFinished` (CausalChain cycle & `maxHops` breaker).
   * 3. Wake the target SuperAgent review Run with Worker run/evidence context.
   *
   * Ordinary tasks without `parentTaskId` or `notifyAgentId` exit immediately with zero I/O.
   */
  public async handleRunFinished(
    event: RunFinishedEventData,
    context: TContext,
  ): Promise<SuperAgentRunFinishedOutcome> {
    if (!event.parentTaskId && !event.notifyAgentId) {
      return { evidenceIds: [], woken: false, blocked: false };
    }

    const sourceTask = event.taskId ? await this.tryLoadTask(event.taskId, context) : undefined;
    const sourceRun = await this.tryLoadRun(event.runId, context);
    const effectiveRole = this.resolveFinishedRunRole(event, sourceTask, sourceRun);

    const evidenceIds = (effectiveRole !== 'superagent' && Boolean(event.parentTaskId))
      ? await this.ensureWorkerTerminalEvidence(event, context)
      : [];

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
    const targetRole: AgentRole = request.targetAgentId.trim().toLowerCase() === 'superagent'
      ? 'superagent'
      : 'worker';

    const evidenceSuffix = evidenceIds.length > 0
      ? `\nRecorded evidence IDs: ${evidenceIds.join(', ')}`
      : '';
    const reviewPrompt = `${request.reviewPrompt}${evidenceSuffix}`;

    const taskService = this.getTaskServiceFn();
    const created = await taskService.createTask({
      title: `Review ${request.sourceAgentId} (${request.sourceStatus})`,
      prompt: reviewPrompt,
      workspace: request.workspace,
      runner: 'pi:pi',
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
          sourceStatus: request.sourceStatus,
          evidenceIds,
        },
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

  private buildWorkerPrompt(instruction: string, contextRefs?: string[]): string {
    const trimmed = instruction.trim();
    if (!contextRefs || contextRefs.length === 0) {
      return trimmed;
    }
    return `${trimmed}\n\nContext references:\n${contextRefs.map((ref) => `- ${ref}`).join('\n')}`;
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
      const direct = await this.tryLoadRun(runId, context);
      if (direct) {
        if (direct.task && direct.task !== task.id) {
          throw new Error(`Run ${runId} does not belong to task ${task.id}`);
        }
        return direct;
      }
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
          const text = extractAssistantMessageText((item as AssistantMessageItem).content).trim();
          if (text) {
            return text;
          }
        }
      } catch {
        // Fall through to thread item scan / run steps.
      }
    }

    try {
      const items = await this.store.loadThreadItems(threadRef, undefined, 200, 'desc', context);
      const latestAssistant = items.data.find((item): item is AssistantMessageItem => item.type === 'assistant_message');
      if (latestAssistant) {
        const text = extractAssistantMessageText(latestAssistant.content).trim();
        if (text) {
          return text;
        }
      }
    } catch {
      // Fall through to run steps.
    }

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
    runId: string | undefined,
    context: TContext,
  ): Promise<TaskRunEvidenceSummary[]> {
    if (typeof this.store.listEvidence !== 'function') {
      return [];
    }
    const records = await this.store.listEvidence(context, {
      taskId,
      ...(runId ? { runId } : {}),
    });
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
    run: RunRecordData | undefined,
    context: TContext,
  ): Promise<TaskRunApprovalSummary[]> {
    const threadId = task.thread || run?.thread;
    if (!threadId) {
      return [];
    }

    let items: ClientToolCallItem[];
    try {
      const page = await this.store.loadThreadItems(toThreadRef({ thread_id: threadId }), undefined, 200, 'asc', context);
      items = page.data.filter((item): item is ClientToolCallItem =>
        item.type === 'client_tool_call'
        && item.name === 'request_approval'
        && (!run || !item.metadata?.runId || item.metadata.runId === run.id));
    } catch {
      return [];
    }

    const waitingTool = run?.metadata?.waitingTool as { itemId?: string; approval?: string } | undefined;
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
