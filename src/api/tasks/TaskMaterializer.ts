import { withTaskResumeStage } from './TaskResumeDiagnostics';
import { monitorRunCancellation } from '../runs/RunCancellation';
import { getLoggerFor } from 'global-logger-factory';
import { persistRunApproval, updateRunApprovalSession } from '../runs/RunApproval';
import { RunStateCenter } from '../runs/RunStateCenter';
import { nextCronOccurrence } from './cron';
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
import { InngestRunExecutionBackend } from '../runs/InngestRunExecutionBackend';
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
import type { TaskRecordData } from './store';
import type { AgentActorTokenContext } from '../auth/AuthContext';
import type { AiConnectionsInvocationKeyIssuer } from '../ai-gateway/auth/AiConnectionsInvocationKeyIssuer';

export interface MaterializedTaskRun {
  task: TaskRecordData;
  run: RunRecordData;
  assistant?: ThreadItem;
}

export interface TaskMaterializerOptions<TContext = StoreContext> {
  store: ChatKitStore<TContext> & RunStore<TContext>;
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
}

const DEFAULT_LEASE_DURATION_SECONDS = 120;
const DEFAULT_HEARTBEAT_INTERVAL_MS = 30_000;

export class TaskMaterializer<TContext = StoreContext> {
  private readonly store: ChatKitStore<TContext> & RunStore<TContext>;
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

  public constructor(options: TaskMaterializerOptions<TContext>) {
    this.store = options.store;
    this.executionBackend = options.executionBackend ?? new InngestRunExecutionBackend();
    this.executeRuns = options.executeRuns ?? true;
    this.continuation = new RunStateCenter({ store: options.store, enableAgentRuntime: true,
      executionBackend: this.executionBackend, contextRetriever: options.contextRetriever });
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
  }): Promise<MaterializedTaskRun> {
    const { task, context, trigger } = input;
    if (task.status !== TaskStatus.ACTIVE && !(trigger.kind === 'manual' && task.status === TaskStatus.BLOCKED)) {
      throw new Error(`Task ${task.id} is not active`);
    }
    const causalChain = this.resolveCausalChainForTrigger(task, trigger);
    if (this.executeRuns && !this.aiConnectionInvocationKeyIssuer && this.requireAiConnectionsInvocationKeyIssuer) {
      throw new Error('AI Connection invocation key issuer is required');
    }

    const threadRef = this.threadRefFromTask(task);
    const thread = await this.ensureThread(task, context);
    const prompt = this.buildPrompt(task, trigger);
    const userMessage = await this.createUserMessage(threadRef, task, context, prompt);
    await this.store.addThreadItem(threadRef, userMessage, context);
    const resolvedRuntimeConfig = await this.buildRuntimeConfigForExecution(task, context);

    const runCreatedAt = nowTimestamp();
    const runId = generateRunResourceId({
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
    const run = await this.createRun(task, prompt, userMessage, context, trigger, causalChain, resolvedRuntimeConfig, {
      runId,
      createdAt: runCreatedAt,
    });
    task.lastRunAt = trigger.scheduledFor ?? nowTimestamp();
    task.updatedAt = nowTimestamp();

    if (task.triggerKind === TaskTriggerKind.ONCE) {
      task.nextRunAt = undefined;
    } else if (trigger.kind !== 'manual' && task.triggerKind === TaskTriggerKind.INTERVAL) {
      task.nextRunAt = this.computeNextIntervalRunAt(task, task.lastRunAt);
    } else if (trigger.kind !== 'manual' && task.triggerKind === TaskTriggerKind.CRON) {
      task.nextRunAt = this.computeNextCronRunAt(task, task.lastRunAt);
    }

    if (this.hasSaveTask(this.store)) {
      await this.store.saveTask(task, context);
    }

    if (this.executeRuns) {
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
        const { assistant, outputSummary } = await this.executeRun({
          task,
          thread,
          run,
          userMessage,
          runtimeConfig: resolvedRuntimeConfig,
          causalChain,
          context: executionContext,
        });
        await this.syncTerminalOnceTask(task, run, context);
        await emitSafely({ outputSummary }, isolateFinishedErrors);
        return { task, run, assistant };
      };
      if (input.background) {
        const accepted = { task: { ...task }, run: { ...run } };
        void execute(true).catch(async error => {
          try {
            if (!isTerminalRunStatus(run.status)) {
              await this.finishRun(run, RunStatus.FAILED, executionContext, String(error));
            }
            await this.syncTerminalOnceTask(task, run, context);
          } catch (persistenceError) {
            getLoggerFor(this).error(`Unable to persist background Run failure: ${String(persistenceError)}`);
          }
          await emitSafely({ error: String(error) }, true);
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
  }): Promise<{ assistant?: ThreadItem; outputSummary?: string }> {
    const { task, thread, run, userMessage, causalChain, context } = input;
    const runtimeConfig = withInvocationAiConnections(input.runtimeConfig, context);
    const threadRef = this.threadRefFromTask(task);
    const assistantItem = await this.createAssistantMessage(thread, context);
    await this.store.addThreadItem(threadRef, assistantItem, context);
    if (!await this.markRunStarted(run, context)) {
      assistantItem.status = 'incomplete';
      await this.store.saveItem(threadRef, assistantItem, context);
      return { assistant: assistantItem };
    }

    let fullText = '';
    let runtimeError: string | undefined;
    const prompt = run.prompt ?? task.prompt;
    let monitor: Awaited<ReturnType<typeof monitorRunCancellation<TContext>>> | undefined;
    let stopped = false;
    let renewing = false;
    let activeHeartbeat: Promise<void> | undefined;
    let heartbeatTimer: ReturnType<typeof setInterval> | undefined;

    const stopHeartbeat = async (): Promise<void> => {
      stopped = true;
      if (heartbeatTimer !== undefined) {
        clearInterval(heartbeatTimer);
        heartbeatTimer = undefined;
      }
      if (activeHeartbeat) {
        await activeHeartbeat;
      }
    };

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
            leaseOwner: this.leaseOwner,
            leaseExpiresAt,
            now,
          }, context);
          if (renewed && !stopped && run.status === RunStatus.RUNNING) {
            run.heartbeatAt = renewed.heartbeatAt;
            run.leaseExpiresAt = renewed.leaseExpiresAt;
            run.updatedAt = renewed.updatedAt;
          }
        } else {
          const fresh = await this.store.loadRun(run.id, context);
          if (
            !stopped
            && !monitor?.signal.aborted
            && fresh.status === RunStatus.RUNNING
            && fresh.cancelRequestedAt === undefined
            && fresh.leaseOwner === this.leaseOwner
          ) {
            fresh.heartbeatAt = now;
            fresh.leaseExpiresAt = leaseExpiresAt;
            fresh.updatedAt = now;
            await this.store.saveRun(fresh, context);
            if (!stopped && fresh.status === RunStatus.RUNNING) {
              run.heartbeatAt = fresh.heartbeatAt;
              run.leaseExpiresAt = fresh.leaseExpiresAt;
              run.updatedAt = fresh.updatedAt;
            }
          }
        }
      } catch (heartbeatError) {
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
        const tick = renewHeartbeat();
        activeHeartbeat = tick.finally(() => {
          if (activeHeartbeat === tick) {
            activeHeartbeat = undefined;
          }
        });
      }, this.heartbeatIntervalMs);
      (heartbeatTimer as { unref?: () => void }).unref?.();
    }

    try {
      const conversation = await this.loadConversation(threadRef, userMessage.id, context);
      const retrievedContext = await this.retrieveRunContext({
        runId: run.id,
        threadId: thread.id,
        prompt,
        conversation,
        config: runtimeConfig,
        context,
      });
      monitor = await monitorRunCancellation({ store: this.store, runId: run.id, context });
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
        const latest = await this.store.loadRun(run.id, context);
        if (latest.cancelRequestedAt) {
          run.cancelRequestedAt = latest.cancelRequestedAt;

          break;
        }
        if (event.type === 'text') {
          fullText += event.text;
          await this.appendRunStep(run, RunStepType.TEXT_DELTA, context, {
            message: event.text,
            data: { delta: event.text },
          });
          continue;
        }

        if (event.type === 'auth_required') {
          await this.appendRunStep(run, RunStepType.AUTH_REQUIRED, context, {
            message: event.message,
            data: {
              method: event.method,
              url: event.url,
              options: event.options,
            },
          });
          continue;
        }

        if (event.type === 'tool_call') {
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
          await this.store.addThreadItem(threadRef, toolItem, context);
          const approvalIri = await persistRunApproval({ store: this.store, run, event, context });
          run.metadata = { ...run.metadata, assistantItemId: assistantItem.id,
            waitingTool: { itemId: toolItem.id, requestId: event.requestId, name: event.name, ...(approvalIri ? { approval: approvalIri } : {}) } };
          await stopHeartbeat();
          await this.finishRun(run, RunStatus.WAITING_INPUT, context, `Tool call ${event.name} requires steering`);
          assistantItem.status = 'incomplete';
          assistantItem.content = [{ type: 'output_text', text: fullText }];
          await this.store.saveItem(threadRef, assistantItem, context);
          return { assistant: assistantItem, outputSummary: fullText };
        }

        if (event.type === 'waiting_runner') {
          runtimeError = event.message;
          await this.appendRunStep(run, RunStepType.WAITING_RUNNER, context, {
            message: event.message,
            data: { workspace: event.workspace },
          });
          await stopHeartbeat();
          await this.finishRun(run, RunStatus.WAITING_RUNNER, context, event.message);
          assistantItem.status = 'incomplete';
          assistantItem.content = [{ type: 'output_text', text: fullText }];
          await this.store.saveItem(threadRef, assistantItem, context);
          return { assistant: assistantItem, outputSummary: fullText };
        }

        runtimeError = event.message;
        await this.appendRunStep(run, RunStepType.ERROR, context, {
          message: event.message,
        });
        break;
      }

    } catch (error) {
      if (!monitor?.signal.aborted) runtimeError = String(error);
    } finally {
      stopped = true;
      if (heartbeatTimer !== undefined) {
        clearInterval(heartbeatTimer);
        heartbeatTimer = undefined;
      }
      monitor?.dispose();
      if (activeHeartbeat) {
        await activeHeartbeat;
      }
    }

    if (monitor?.error) runtimeError = `Unable to read execution state: ${String(monitor.error)}`;
    assistantItem.content = [{ type: 'output_text', text: fullText }];
    await this.finishRun(
      run,
      runtimeError ? RunStatus.FAILED : RunStatus.COMPLETED,
      context,
      runtimeError,
    );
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
    causalChain?: CausalChain,
    resolvedRuntimeConfig?: AgentRuntimeConfig,
    preallocated?: { runId: string; createdAt: number },
  ): Promise<RunRecordData> {
    const now = preallocated?.createdAt ?? nowTimestamp();
    const taskParentKey = this.resolveTaskThreadParentKey(task);
    const taskMeta = task.metadata ?? {};
    const { causalChain: _triggerCausalChain, ...persistedTrigger } = trigger;
    const runtimeConfig = resolvedRuntimeConfig ?? this.buildRuntimeConfig(task);
    const run: RunRecordData = {
      id: preallocated?.runId ?? generateRunResourceId({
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
    await this.store.saveRun(run, context);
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
    return run;
  }

  private async markRunStarted(run: RunRecordData, context: TContext): Promise<boolean> {
    const now = nowTimestamp();
    run.status = RunStatus.RUNNING;
    run.startedAt = now;
    run.leaseOwner = this.leaseOwner;
    run.heartbeatAt = now;
    run.leaseExpiresAt = now + this.leaseDurationSeconds;
    run.updatedAt = now;
    await this.store.saveRun(run, context);
    if (run.cancelRequestedAt || (run as RunRecordData).status === RunStatus.CANCELLED) {
      await this.finishRun(run, RunStatus.CANCELLED, context);
      return false;
    }
    await updateRunApprovalSession(this.store, run, 'active', context);
    await this.appendRunStep(run, RunStepType.STARTED, context, {
      message: 'Task run started',
    });
    return true;
  }

  private async finishRun(
    run: RunRecordData,
    status: RunRecordData['status'],
    context: TContext,
    error?: string,
  ): Promise<void> {
    const now = nowTimestamp();
    run.status = status;
    run.completedAt = this.isWaitingStatus(status) ? undefined : now;
    run.leaseOwner = undefined;
    run.leaseExpiresAt = undefined;
    run.heartbeatAt = now;
    run.updatedAt = now;
    run.error = error;
    await this.store.saveRun(run, context);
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
    await this.store.appendRunStep({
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
    }, context);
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

  private buildPrompt(
    task: TaskRecordData,
    trigger: {
      kind: string;
      scheduledFor?: number;
      eventName?: string;
      payload?: Record<string, unknown>;
    },
  ): string {
    if (trigger.kind !== 'event' || !trigger.payload) {
      return task.prompt;
    }
    return `${task.prompt}\n\nEvent payload:\n${JSON.stringify(trigger.payload)}`;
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

  private parseRunner(runner: string): { protocol: RunnerProtocol; type: RunnerType } {
    const [protocol, type] = runner.split(':');
    return {
      protocol: protocol === 'acp' ? 'acp' : 'pi',
      type: this.isRunnerType(type) ? type : 'pi',
    };
  }

  private isRunnerType(value: unknown): value is RunnerType {
    return value === 'pi' || value === 'codex' || value === 'claude' || value === 'codebuddy';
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
