import { ASSISTANT_AGENT_ID, recentConversation } from './PodAssistant';
import { monitorRecordedRun, monitorRunCancellation } from './RunCancellation';
import { resolveRunOwnerId, type RunLiveStepBuffer } from './RunLiveStepBuffer';
import { persistRunApproval, updateRunApprovalSession } from './RunApproval';
import type {
  ChatKitStore,
  ClientToolContinuationClaim,
  StoreContext,
} from '../chatkit/store';
import type {
  AssistantMessageItem,
  ClientEffect,
  ClientToolCallItem,
  ThreadItem,
  ThreadMetadata,
  ThreadRef,
  UserMessageItem,
} from '../chatkit/types';
import {
  extractAssistantMessageText,
  extractUserMessageText,
  generateId,
  getThreadParent,
  toThreadRef,
  nowTimestamp,
} from '../chatkit/types';
import {
  deepScrubApiKey,
  isRunnerType,
  parseRunnerReference,
  toPersistedAgentRuntimeConfig,
  withInvocationAiConnections,
  type AgentRuntimeConfig,
  type RunnerProtocol,
} from './AgentRuntimeTypes';
import type { AgentRuntimeEvent } from './AgentRuntimeTypes';
import { InlineRunExecutionBackend } from './InlineRunExecutionBackend';
import { readCausalChain } from './CausalChain';
import type { SuperAgentBudgetLimits } from './SuperAgentTools';
import type {
  RunContextRetriever,
  RunConversationMessage,
  RunExecutionBackend,
  RunRetrievedContext,
} from './RunExecutionBackend';
import { isWorkspaceRef } from '../workspace/types';
import { XpodRunStepType as RunStepType, RunStatus } from './schema';
import {
  generateRunResourceId,
  generateRunStepResourceId,
  resolveRunAuthBindingId,
  type RunRecordData,
  type RunStepRecordData,
  type RunStore,
} from './store';

export type RunStateEvent =
  | { type: 'item_added'; item: ThreadItem }
  | { type: 'item_updated'; itemId: string; delta: string }
  | { type: 'item_done'; item: ThreadItem }
  | { type: 'client_effect'; effect: ClientEffect }
  | { type: 'error'; code: string; message: string };

const RUN_WAITING_STATUSES = new Set<string>([
  RunStatus.WAITING_INPUT,
  RunStatus.WAITING_RUNNER,
]);

type ActiveAssistant = {
  item: AssistantMessageItem;
  fullText: string;
  flushedTextLength: number;
};

type RuntimeProjectionResult =
  | { action: 'continue' }
  | { action: 'return' }
  | { action: 'error'; message: string };

export interface RunStateCenterOptions<TContext = StoreContext> {
  store: ChatKitStore<TContext>;
  enableAgentRuntime?: boolean;
  executionBackend?: RunExecutionBackend;
  contextRetriever?: RunContextRetriever<TContext>;
  liveStepBuffer?: RunLiveStepBuffer;
}

export interface PreparedClientToolOutput {
  claim: ClientToolContinuationClaim;
  output: string;
}

const CLIENT_TOOL_CONTINUATION_LEASE_MS = 5 * 60_000;
const CANCEL_SAFETY_CHECK_INTERVAL_MS = 5_000;

/** An answer of the owner's assistant. What matters of it is the message in the chat. */
function isChatRun(run: RunRecordData): boolean {
  return run.metadata?.agentId === ASSISTANT_AGENT_ID;
}

/**
 * Run is the xpod-side state center for Agent execution.
 *
 * ChatKit and Task APIs are command surfaces. They hand execution to this
 * center, which persists first-class Run/RunStep facts through the configured
 * RunStore while projecting visible output back to Thread/Message.
 */
export class RunStateCenter<TContext = StoreContext> {
  private readonly store: ChatKitStore<TContext>;
  private readonly runStore?: RunStore<TContext>;
  private readonly enableAgentRuntime: boolean;
  private readonly executionBackend: RunExecutionBackend;
  private readonly contextRetriever?: RunContextRetriever<TContext>;
  private readonly liveStepBuffer?: RunLiveStepBuffer;

  public constructor(options: RunStateCenterOptions<TContext>) {
    this.store = options.store;
    this.runStore = this.resolveRunStore(options.store);
    this.enableAgentRuntime = options.enableAgentRuntime ?? false;
    this.executionBackend = options.executionBackend ?? new InlineRunExecutionBackend();
    this.contextRetriever = options.contextRetriever;
    this.liveStepBuffer = options.liveStepBuffer;
  }

  public getAgentRuntimeConfig(thread: ThreadMetadata, context?: TContext): AgentRuntimeConfig | null {
    if (!this.enableAgentRuntime) {
      return null;
    }
    const runtime = (thread.metadata as any)?.runtime;
    if (!runtime) {
      return null;
    }
    if (!runtime.runner) {
      throw new Error('Invalid thread.metadata.runtime: runner is required');
    }
    const runnerType = runtime.runner.type;
    if (!isRunnerType(runnerType)) {
      throw new Error(`Invalid thread.metadata.runtime.runner.type: ${String(runnerType)}`);
    }
    if (runnerType === 'agy' && runtime.runner.protocol !== 'acp') {
      throw new Error('AGY is an ACP-only executor; thread.metadata.runtime.runner.protocol must be acp');
    }
    if (runnerType === 'pi' && runtime.runner.protocol === 'acp') {
      throw new Error('Pi cannot be selected as an ACP executor; select acp:agy or another registered ACP runtime');
    }

    const protocol = this.resolveRunnerProtocol(runtime.runner.protocol);
    const allowCustomArgv = runtime.runner.allowCustomArgv === true;
    const argv = allowCustomArgv ? runtime.runner.argv : undefined;
    const workspace = this.resolveWorkspaceRef(thread.workspace);
    if (!workspace) {
      throw new Error('Invalid thread runtime: workspace reference is required');
    }

    return withInvocationAiConnections({
      ...runtime,
      workspace,
      runner: {
        ...runtime.runner,
        argv,
        protocol,
      },
      agentConfig: runtime.agentConfig,
    } as AgentRuntimeConfig, context);
  }

  public getDefaultAgentRuntimeConfig(context: TContext): AgentRuntimeConfig | null {
    if (!this.enableAgentRuntime) {
      return null;
    }
    return null;
  }

  private resolveRunnerProtocol(protocol: unknown): RunnerProtocol {
    if (protocol === 'acp' || protocol === 'pi') {
      return protocol;
    }
    return 'pi';
  }

  private resolveWorkspaceRef(threadWorkspace: AgentRuntimeConfig['workspace'] | undefined): AgentRuntimeConfig['workspace'] | undefined {
    return isWorkspaceRef(threadWorkspace) ? threadWorkspace : undefined;
  }

  public async *startAgentRun(input: {
    thread: ThreadMetadata;
    userMessage: UserMessageItem;
    context: TContext;
    runtimeConfig: AgentRuntimeConfig;
    /** The latest items of the chat, when the caller has just read them. Only the assistant makes do with those. */
    items?: readonly ThreadItem[];
  }): AsyncIterable<RunStateEvent> {
    const { thread, userMessage, context, runtimeConfig } = input;
    const prompt = extractUserMessageText(userMessage.content);
    if (!prompt.trim()) {
      return;
    }

    const threadRef = this.threadRefFromThread(thread);
    const assistantItem = await this.createAssistantMessage(thread, context);
    const run = this.buildRun({ thread, userMessage, prompt, runtimeConfig });
    // In a chat the owner waits for the first words, so the Run is written once, while the model thinks.
    // Nothing later is written before it, and a failure to write it still ends the Run.
    const chat = isChatRun(run);
    // LinX writes milliseconds. In whole seconds the answer could come before its question.
    if (chat) assistantItem.created_at = Math.max(Date.now() / 1_000, userMessage.created_at + 0.001);
    const recorded = chat ? this.recordChatRun(run, threadRef, assistantItem, context) : Promise.resolve();
    recorded.catch(() => undefined);
    if (!chat) {
      await this.recordCreatedRun(run, context);
      await this.store.addThreadItem(threadRef, assistantItem, context);
    }
    yield { type: 'item_added', item: assistantItem };
    if (!chat) await this.markRunStarted(run, context);

    const assistantState: ActiveAssistant = { item: assistantItem, fullText: '', flushedTextLength: 0 };
    const ownerId = resolveRunOwnerId(context);
    this.liveStepBuffer?.start(run.id, { ownerId });
    let runtimeError: string | undefined;
    let lastCancelCheckAt = Date.now();

    const whole = await this.loadConversation(threadRef, userMessage.id, context, chat ? input.items : undefined);
    const conversation = chat ? recentConversation(whole) : whole;
    const retrievedContext = await this.retrieveRunContext({
      runId: run.id,
      threadId: thread.id,
      prompt,
      conversation,
      config: runtimeConfig,
      context,
    });

    const monitor = this.runStore
      ? chat
        ? monitorRecordedRun({ store: this.runStore, runId: run.id, context, recorded })
        : await monitorRunCancellation({ store: this.runStore, runId: run.id, context })
      : undefined;
    try {
      for await (
        const event of this.executionBackend.start({
          signal: monitor?.signal,
          runId: run.id,
          threadId: thread.id,
          prompt,
          conversation,
          retrievedContext,
          config: runtimeConfig,
          context: context as StoreContext,
        })
      ) {
        const isStreamingChunk = event.type === 'text' || event.type === 'activity';
        if (monitor?.signal.aborted) {
          const cancellation = await this.checkCancellation(run, threadRef, assistantState, context);
          if (cancellation) {
            yield { type: 'item_done', item: cancellation };
            yield { type: 'error', code: 'runtime_cancelled', message: 'Run cancellation requested' };
            return;
          }
          break;
        }
        // What a tool did is written after the Run it belongs to.
        if (!isStreamingChunk) await recorded;
        if ((!isStreamingChunk && !chat) || (!monitor && Date.now() - lastCancelCheckAt >= CANCEL_SAFETY_CHECK_INTERVAL_MS)) {
          lastCancelCheckAt = Date.now();
          const cancellation = await this.checkCancellation(run, threadRef, assistantState, context);
          if (cancellation) {
            yield { type: 'item_done', item: cancellation };
            yield { type: 'error', code: 'runtime_cancelled', message: 'Run cancellation requested' };
            return;
          }
        }

        const result = yield* this.projectRuntimeEvent(event, {
          run,
          thread,
          threadRef,
          assistant: assistantState,
          context,
        });
        if (result.action === 'continue') {
          continue;
        }
        if (result.action === 'return') {
          return;
        }

        runtimeError = result.message;
        break;
      }

    } catch (error) {
      await recorded;
      const cancelled = await this.checkCancellation(run, threadRef, assistantState, context);
      if (!cancelled) throw error;
      yield { type: 'item_done', item: cancelled };
      return;
    } finally {
      monitor?.dispose();
    }
    await recorded;
    if (monitor?.error) throw monitor.error;
    const cancellation = await this.checkCancellation(run, threadRef, assistantState, context);
    if (cancellation) {
      yield { type: 'item_done', item: cancellation };
      yield { type: 'error', code: 'runtime_cancelled', message: 'Run cancellation requested' };
      return;
    }

    const finalStatus = runtimeError ? 'incomplete' : 'completed';
    await this.flushBufferedTextStep(run, assistantState, context);
    const finalItem = this.finalizeAssistantMessage(assistantState.item, assistantState.fullText, finalStatus);
    await this.store.saveItem(threadRef, finalItem, context);
    await this.finishRun(
      run,
      runtimeError ? RunStatus.FAILED : RunStatus.COMPLETED,
      context,
      runtimeError,
    );
    this.liveStepBuffer?.markCompleted(run.id);
    yield { type: 'item_done', item: finalItem };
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

  public async prepareClientToolOutput(input: {
    threadRef: ThreadRef;
    itemId: string;
    output: string;
    context: TContext;
  }): Promise<PreparedClientToolOutput | undefined> {
    const { threadRef, itemId, output, context } = input;
    if (!this.store.claimClientToolContinuation) {
      throw new Error('Durable client tool continuation claim capability is required');
    }
    const now = nowTimestamp();
    const claim = await this.store.claimClientToolContinuation({
      threadRef,
      itemId,
      claimId: generateId('client-tool-continuation'),
      leaseExpiresAt: now + CLIENT_TOOL_CONTINUATION_LEASE_MS,
      now,
    }, context);
    if (!claim) {
      return undefined;
    }
    return { claim, output };
  }

  public async releaseClientToolOutput(
    prepared: PreparedClientToolOutput,
    context: TContext,
  ): Promise<boolean> {
    if (!this.store.releaseClientToolContinuation) {
      throw new Error('Durable client tool continuation release capability is required');
    }
    return this.store.releaseClientToolContinuation(
      prepared.claim,
      nowTimestamp(),
      context,
    );
  }

  public async *completeClientToolOutput(input: {
    threadRef: ThreadRef;
    itemId: string;
    output: string;
    context: TContext;
  }): AsyncIterable<RunStateEvent> {
    const prepared = await this.prepareClientToolOutput(input);
    if (!prepared) {
      return;
    }
    let completed = false;
    try {
      yield* this.completePreparedClientToolOutput(prepared, input.context);
      completed = true;
    } finally {
      if (!completed) {
        await this.releaseClientToolOutput(prepared, input.context);
      }
    }
  }

  public async *completePreparedClientToolOutput(
    prepared: PreparedClientToolOutput,
    context: TContext,
  ): AsyncIterable<RunStateEvent> {
    const { threadRef, item, run } = prepared.claim;
    const { output } = prepared;

    const updatedItem: ClientToolCallItem = {
      ...item,
      output,
      status: 'completed',
    };
    await this.store.saveItem(threadRef, updatedItem, context);
    yield { type: 'item_done', item: updatedItem };

    const now = nowTimestamp();
    await this.appendRunStep(run, RunStepType.CLIENT_TOOL_OUTPUT, context, {
      message: updatedItem.name,
      data: {
        itemId: updatedItem.id,
        callId: updatedItem.call_id,
        output,
      },
    });
    await this.appendRunStep(run, RunStepType.CONTINUE_REQUESTED, context, {
      message: 'Run continuation requested',
      data: {
        kind: 'client_tool_output',
        itemId: updatedItem.id,
      },
    });
    run.status = RunStatus.QUEUED;
    run.completedAt = undefined;
    run.error = undefined;
    run.updatedAt = now;
    run.metadata = {
      ...(run.metadata ?? {}),
      continuation: {
        kind: 'client_tool_output',
        itemId: updatedItem.id,
        output,
        queuedAt: now,
      },
    };
    await this.saveRun(run, context);

    const thread = await this.store.loadThread(threadRef, context);
    const assistantItemId = typeof run.metadata?.assistantItemId === 'string' ? run.metadata.assistantItemId : undefined;
    const assistantItem = assistantItemId
      ? await this.store.loadItem(threadRef, assistantItemId, context) as AssistantMessageItem
      : await this.createAssistantMessage(thread, context);
    if (!assistantItemId) {
      await this.store.addThreadItem(threadRef, assistantItem, context);
      yield { type: 'item_added', item: assistantItem };
    }
    const initialText = extractAssistantMessageText(assistantItem.content);
    const assistantState: ActiveAssistant = {
      item: assistantItem,
      fullText: initialText,
      flushedTextLength: initialText.length,
    };
    const ownerId = resolveRunOwnerId(context);
    this.liveStepBuffer?.start(run.id, { ownerId });
    let lastCancelCheckAt = Date.now();
    await this.markRunStarted(run, context);
    const continuationPrompt = this.buildContinuationPrompt(updatedItem);
    const conversation = await this.loadConversation(threadRef, undefined, context);
    const runtimeConfig = this.resolveRuntimeConfigForContinuation(run, context);
    const retrievedContext = await this.retrieveRunContext({
      runId: run.id,
      threadId: this.extractThreadIdFromRef(threadRef),
      prompt: continuationPrompt,
      conversation,
      config: runtimeConfig,
      context,
    });

    const monitor = this.runStore ? await monitorRunCancellation({ store: this.runStore, runId: run.id, context }) : undefined;
    try {
      const initialCancellation = await this.checkCancellation(run, threadRef, assistantState, context);
      if (initialCancellation) {
        yield { type: 'item_done', item: initialCancellation };
        return;
      }
      for await (
        const event of this.executionBackend.start({
          signal: monitor?.signal,
          runId: run.id,
          threadId: this.extractThreadIdFromRef(threadRef),
          ...(run.task ? { taskId: run.task } : {}),
          ...(run.metadata?.budget ? { budget: run.metadata.budget as SuperAgentBudgetLimits } : {}),
          prompt: continuationPrompt,
          conversation,
          retrievedContext,
          config: runtimeConfig,
          continuation: {
            kind: 'client_tool_output',
            itemId: updatedItem.id,
          },
          authBindingId: resolveRunAuthBindingId(run),
          causalChain: readCausalChain(run.metadata?.causalChain),
          context: context as StoreContext,
        })
      ) {
        const isStreamingChunk = event.type === 'text' || event.type === 'activity';
        if (monitor?.signal.aborted) {
          const cancellation = await this.checkCancellation(run, threadRef, assistantState, context);
          if (cancellation) {
            yield { type: 'item_done', item: cancellation };
            yield { type: 'error', code: 'runtime_cancelled', message: 'Run cancellation requested' };
            return;
          }
          break;
        }
        if (!isStreamingChunk || (!monitor && Date.now() - lastCancelCheckAt >= CANCEL_SAFETY_CHECK_INTERVAL_MS)) {
          lastCancelCheckAt = Date.now();
          const cancellation = await this.checkCancellation(run, threadRef, assistantState, context);
          if (cancellation) {
            yield { type: 'item_done', item: cancellation };
            yield { type: 'error', code: 'runtime_cancelled', message: 'Run cancellation requested' };
            return;
          }
        }

        const result = yield* this.projectRuntimeEvent(event, {
          run,
          thread,
          threadRef,
          assistant: assistantState,
          context,
        });
        if (result.action === 'continue') {
          continue;
        }
        if (result.action === 'return') {
          return;
        }
        throw new Error(result.message);
      }

    } catch (error) {
      const cancelled = await this.checkCancellation(run, threadRef, assistantState, context);
      if (!cancelled) throw error;
      yield { type: 'item_done', item: cancelled };
      return;
    } finally {
      monitor?.dispose();
    }
    if (monitor?.error) throw monitor.error;
    const cancellation = await this.checkCancellation(run, threadRef, assistantState, context);
    if (cancellation) {
      yield { type: 'item_done', item: cancellation };
      yield { type: 'error', code: 'runtime_cancelled', message: 'Run cancellation requested' };
      return;
    }

    await this.flushBufferedTextStep(run, assistantState, context);
    const finalItem = this.finalizeAssistantMessage(assistantState.item, assistantState.fullText, 'completed');
    await this.store.saveItem(threadRef, finalItem, context);
    await this.finishRun(run, RunStatus.COMPLETED, context);
    this.liveStepBuffer?.markCompleted(run.id);
    yield { type: 'item_done', item: finalItem };
  }

  private resolveRunStore(store: ChatKitStore<TContext>): RunStore<TContext> | undefined {
    if (
      typeof store.saveRun === 'function'
      && typeof store.loadRun === 'function'
      && typeof store.listRuns === 'function'
      && typeof store.appendRunStep === 'function'
      && typeof store.loadRunSteps === 'function'
    ) {
      return store as RunStore<TContext>;
    }
    return undefined;
  }

  private buildRun(input: {
    thread: ThreadMetadata;
    userMessage: UserMessageItem;
    prompt: string;
    runtimeConfig: AgentRuntimeConfig;
  }): RunRecordData {
    const { thread, userMessage, prompt, runtimeConfig } = input;
    const now = nowTimestamp();
    const parent = this.resolveThreadStorageParent(thread);
    return {
      id: generateRunResourceId({
        key: generateId('run'),
        parentKind: parent.parentKind,
        parentKey: parent.parentKey,
        createdAt: now,
      }),
      thread: thread.id,
      workspace: runtimeConfig.workspace,
      status: RunStatus.QUEUED,
      runner: `${runtimeConfig.runner.protocol ?? 'pi'}:${runtimeConfig.runner.type}`,
      prompt,
      metadata: {
        threadId: thread.id,
        userMessageId: userMessage.id,
        runtimeConfig: toPersistedAgentRuntimeConfig(runtimeConfig),
        ...(runtimeConfig.agentConfig?.id ? { agentId: runtimeConfig.agentConfig.id } : {}),
        ...(runtimeConfig.agentRole ? { agentRole: runtimeConfig.agentRole } : {}),
      },
      createdAt: now,
      updatedAt: now,
    };
  }

  /** One Run and the place of its answer. Its steps would only repeat what the chat shows. */
  private async recordChatRun(run: RunRecordData, threadRef: ThreadRef, item: AssistantMessageItem, context: TContext): Promise<void> {
    run.status = RunStatus.RUNNING;
    run.startedAt = run.createdAt;
    await this.saveRun(run, context);
    await this.store.addThreadItem(threadRef, { ...item }, context);
  }

  private async recordCreatedRun(run: RunRecordData, context: TContext): Promise<void> {
    await this.saveRun(run, context);
    await this.appendRunStep(run, RunStepType.CREATED, context, {
      message: 'Run created',
      data: {
        thread: run.thread,
        workspace: run.workspace,
        runner: run.runner,
      },
    });
  }

  private async markRunStarted(run: RunRecordData, context: TContext): Promise<void> {
    const now = nowTimestamp();
    run.status = RunStatus.RUNNING;
    run.startedAt = now;
    run.updatedAt = now;
    await this.saveRun(run, context);
    await updateRunApprovalSession(this.store, run, (run as RunRecordData).status === RunStatus.CANCELLED ? 'completed' : 'active', context);
    if ((run as RunRecordData).status === RunStatus.CANCELLED || run.cancelRequestedAt !== undefined) return;
    await this.appendRunStep(run, RunStepType.STARTED, context, {
      message: 'Run started',
    });
  }

  private async finishRun(
    run: RunRecordData,
    status: RunRecordData['status'],
    context: TContext,
    error?: string,
  ): Promise<void> {
    const now = nowTimestamp();
    run.status = status;
    run.completedAt = now;
    run.leaseOwner = undefined;
    run.leaseExpiresAt = undefined;
    run.updatedAt = now;
    run.error = error;
    await this.saveRun(run, context);
    status = run.status;
    error = run.error;
    await updateRunApprovalSession(this.store, run, status === 'waiting_input' || status === 'waiting_runner' ? 'paused' : status === 'failed' ? 'error' : 'completed', context);
    await this.appendRunStep(
      run,
      this.stepTypeForTerminalStatus(status),
      context,
      {
        message: error ?? `Run ${status}`,
        data: { status },
      },
    );
  }

  private async pauseRun(
    run: RunRecordData,
    status: RunRecordData['status'],
    context: TContext,
    message: string,
  ): Promise<void> {
    const now = nowTimestamp();
    run.status = status;
    run.completedAt = undefined;
    run.heartbeatAt = now;
    run.leaseOwner = undefined;
    run.leaseExpiresAt = undefined;
    run.updatedAt = now;
    run.error = message;
    await this.saveRun(run, context);
    await updateRunApprovalSession(this.store, run, run.status === RunStatus.CANCELLED ? 'completed' : 'paused', context);
  }

  private async *projectRuntimeEvent(
    event: AgentRuntimeEvent,
    input: {
      run: RunRecordData;
      thread: ThreadMetadata;
      threadRef: ThreadRef;
      assistant: ActiveAssistant;
      context: TContext;
    },
  ): AsyncGenerator<RunStateEvent, RuntimeProjectionResult> {
    const { run, thread, threadRef, assistant, context } = input;

    // Progress accounting belongs to the executing device, not this Run's transcript.
    if (event.type === 'activity') return { action: 'continue' };

    if (event.type === 'text') {
      assistant.fullText += event.text;
      this.appendLiveTextDelta(run, event.text, resolveRunOwnerId(context));
      yield { type: 'item_updated', itemId: assistant.item.id, delta: event.text };
      return { action: 'continue' };
    }

    if (event.type === 'auth_required') {
      await this.flushBufferedTextStep(run, assistant, context);
      await this.appendRunStep(run, RunStepType.AUTH_REQUIRED, context, {
        message: event.message,
        data: {
          method: event.method,
          url: event.url,
          options: event.options,
        },
      });
      yield {
        type: 'client_effect',
        effect: {
          effect_type: 'runtime.auth_required',
          data: {
            method: event.method,
            url: event.url,
            message: event.message,
            options: event.options,
          },
        },
      };
      return { action: 'continue' };
    }

    if (event.type === 'tool_call') {
      await this.flushBufferedTextStep(run, assistant, context);
      await this.appendRunStep(run, RunStepType.TOOL_CALL, context, {
        message: event.name,
        data: {
          requestId: event.requestId,
          name: event.name,
          arguments: event.arguments,
        },
      });
      const toolItem: ClientToolCallItem = {
        id: this.store.generateItemId('client_tool_call', thread, context),
        thread_id: thread.id,
        type: 'client_tool_call',
        name: event.name,
        arguments: event.arguments,
        call_id: event.requestId,
        status: 'pending',
        metadata: {
          runId: run.id,
          assistantItemId: assistant.item.id,
        },
        created_at: nowTimestamp(),
      };
      await this.store.addThreadItem(threadRef, toolItem, context);
      await persistRunApproval({ store: this.store, run, event, context });
      yield { type: 'item_added', item: toolItem };

      const incomplete = this.finalizeAssistantMessage(assistant.item, assistant.fullText, 'incomplete');
      assistant.item = incomplete;
      await this.store.saveItem(threadRef, incomplete, context);
      yield { type: 'item_done', item: incomplete };
      run.metadata = {
        ...(run.metadata ?? {}),
        assistantItemId: assistant.item.id,
        waitingTool: {
          itemId: toolItem.id,
          requestId: event.requestId,
          name: event.name,
        },
      };
      await this.pauseRun(run, RunStatus.WAITING_INPUT, context, `Waiting for client tool output: ${event.name}`);
      this.liveStepBuffer?.markCompleted(run.id);
      yield {
        type: 'error',
        code: 'runtime_waiting_input',
        message: `Run is waiting for client tool output: ${event.name}`,
      };
      return { action: 'return' };
    }

    if (event.type === 'waiting_runner') {
      await this.flushBufferedTextStep(run, assistant, context);
      await this.appendRunStep(run, RunStepType.WAITING_RUNNER, context, {
        message: event.message,
        data: {
          workspace: event.workspace,
        },
      });
      yield { type: 'error', code: 'waiting_runner', message: event.message };
      await this.finishRun(run, RunStatus.WAITING_RUNNER, context, event.message);
      this.liveStepBuffer?.markCompleted(run.id);
      return { action: 'return' };
    }

    await this.flushBufferedTextStep(run, assistant, context);
    await this.appendRunStep(run, RunStepType.ERROR, context, {
      message: event.message,
    });
    yield { type: 'error', code: 'runtime_error', message: event.message };
    return { action: 'error', message: event.message };
  }

  private async checkCancellation(
    run: RunRecordData,
    threadRef: ThreadRef,
    assistant: ActiveAssistant,
    context: TContext,
  ): Promise<AssistantMessageItem | undefined> {
    if (!this.runStore?.loadRun) {
      return undefined;
    }
    const latest = await this.runStore.loadRun(run.id, context);
    if (!latest.cancelRequestedAt) {
      return undefined;
    }
    run.cancelRequestedAt = latest.cancelRequestedAt;
    await this.flushBufferedTextStep(run, assistant, context);
    const finalItem = this.finalizeAssistantMessage(assistant.item, assistant.fullText, 'incomplete');
    assistant.item = finalItem;
    await this.store.saveItem(threadRef, finalItem, context);
    await this.finishRun(run, RunStatus.CANCELLED, context, 'Run cancellation requested');
    this.liveStepBuffer?.markCompleted(run.id);
    return finalItem;
  }

  private stepTypeForTerminalStatus(status: RunRecordData['status']): RunStepRecordData['type'] {
    if (status === RunStatus.COMPLETED) {
      return RunStepType.COMPLETED;
    }
    if (status === RunStatus.CANCELLED) {
      return RunStepType.CANCELLED;
    }
    if (RUN_WAITING_STATUSES.has(status)) {
      return status === RunStatus.WAITING_RUNNER ? RunStepType.WAITING_RUNNER : RunStepType.WAITING_INPUT;
    }
    return RunStepType.FAILED;
  }

  private async saveRun(run: RunRecordData, context: TContext): Promise<void> {
    const persisted = deepScrubApiKey(run);
    await this.runStore?.saveRun(persisted, context);
    Object.assign(run, persisted);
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
    assistant: ActiveAssistant,
    context: TContext,
  ): Promise<void> {
    if (assistant.fullText.length <= assistant.flushedTextLength) {
      return;
    }
    if (isChatRun(run)) {
      assistant.flushedTextLength = assistant.fullText.length;
      return;
    }
    const pendingText = assistant.fullText.slice(assistant.flushedTextLength);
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
    await this.runStore?.appendRunStep(step, context);
    this.liveStepBuffer?.consolidateTextDelta(run.id, step, RunStepType.TEXT_DELTA);
    assistant.flushedTextLength = assistant.fullText.length;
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
    // The Run itself says that an answer is complete.
    if (!(isChatRun(run) && type === RunStepType.COMPLETED)) await this.runStore?.appendRunStep(step, context);
    this.liveStepBuffer?.append(run.id, step, resolveRunOwnerId(context));
  }

  private async resolveWaitingRunForToolOutput(
    item: ClientToolCallItem,
    threadRef: ThreadRef,
    context: TContext,
  ): Promise<RunRecordData | undefined> {
    const metadataRunId = item.metadata?.runId;
    if (typeof metadataRunId === 'string' && this.runStore?.loadRun) {
      const run = await this.runStore.loadRun(metadataRunId, context);
      if (run.status === RunStatus.WAITING_INPUT) {
        return run;
      }
    }

    if (!this.runStore?.listRuns) {
      return undefined;
    }

    const threadCandidates = await this.threadCandidatesForRunLookup(threadRef, context);
    for (const thread of threadCandidates) {
      const candidates = await this.runStore.listRuns({
        thread,
        status: RunStatus.WAITING_INPUT,
        limit: 10,
      }, context);
      const match = candidates.find((run) => {
        const tool = run.metadata?.waitingTool;
        return !tool || typeof tool !== 'object' || (tool as any).itemId === item.id;
      }) ?? candidates[0];
      if (match) {
        return match;
      }
    }
    return undefined;
  }

  private extractThreadIdFromRef(threadRef: ThreadRef): string {
    return threadRef.thread_id;
  }

  private async threadCandidatesForRunLookup(threadRef: ThreadRef, context: TContext): Promise<string[]> {
    const candidates: string[] = [];
    const add = (value: string | undefined): void => {
      if (value && !candidates.includes(value)) {
        candidates.push(value);
      }
    };

    const threadId = this.extractThreadIdFromRef(threadRef);
    add(threadId);
    add(this.extractBaseRelativeThreadId(threadId));
    return candidates;
  }

  private extractBaseRelativeThreadId(threadId: string): string | undefined {
    if (/^(chat|task)\/[^/]+\/index\.ttl#[^#]+$/.test(threadId)) {
      return threadId;
    }
    if (!/^https?:\/\//.test(threadId)) {
      return undefined;
    }
    try {
      const url = new URL(threadId);
      const marker = '/.data/';
      const index = url.pathname.indexOf(marker);
      if (index >= 0 && url.hash) {
        return `${url.pathname.slice(index + marker.length)}${url.hash}`;
      }
    } catch {
      return undefined;
    }
    return undefined;
  }

  private buildContinuationPrompt(item: ClientToolCallItem): string {
    if (item.metadata?.approval) {
      return `Continue this same run from its approval checkpoint. The following is an authorization decision, not a tool result; the requested action has NOT been executed. Carry out only the approved action, preserving prior completed work.\n\nRequested tool: ${item.name}\nArguments: ${item.arguments}\nApproval decision: ${item.output ?? ''}`;
    }
    return `Continue the previous run after client tool output.\n\nTool: ${item.name}\nOutput:\n${item.output ?? ''}`;
  }

  private resolveRuntimeConfigForContinuation(run: RunRecordData, context: TContext): AgentRuntimeConfig {
    const runtimeConfig = run.metadata?.runtimeConfig;
    if (runtimeConfig && typeof runtimeConfig === 'object') {
      return withInvocationAiConnections(runtimeConfig as AgentRuntimeConfig, context);
    }
    if (!isWorkspaceRef(run.workspace)) {
      throw new Error('Run workspace reference is required');
    }
    // Refuse an unknown or AGY-as-Pi runner instead of silently resuming as Pi.
    const parsed = parseRunnerReference(run.runner);
    if (!parsed) {
      throw new Error(`Unsupported Run runner reference: ${run.runner}`);
    }
    return {
      workspace: run.workspace,
      runner: {
        protocol: parsed.protocol,
        type: parsed.type,
      },
    };
  }

  private resolveThreadStorageParent(thread: ThreadMetadata): { parentKind: 'chat' | 'task'; parentKey: string } {
    const parent = getThreadParent(thread);
    return {
      parentKind: parent?.kind ?? 'chat',
      parentKey: parent?.key ?? 'default',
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

  private finalizeAssistantMessage(
    item: AssistantMessageItem,
    text: string,
    status: 'completed' | 'incomplete',
  ): AssistantMessageItem {
    return {
      ...item,
      content: [{ type: 'output_text', text }],
      status,
    };
  }

  private threadRefFromThread(thread: ThreadMetadata): ThreadRef {
    return toThreadRef({
      thread_id: thread.id,
    });
  }

  private async loadConversation(
    threadRef: ThreadRef,
    currentUserMessageId: string | undefined,
    context: TContext,
    known?: readonly ThreadItem[],
  ): Promise<Array<{ role: 'user' | 'assistant'; text: string; createdAt: number }>> {
    // All of it: a limit here would cut off the latest messages of a long chat.
    const items = known ?? (await this.store.loadThreadItems(threadRef, undefined, Number.MAX_SAFE_INTEGER, 'asc', context)).data;
    const conversation: Array<{ role: 'user' | 'assistant'; text: string; createdAt: number }> = [];

    for (const item of items) {
      if (currentUserMessageId !== undefined && item.id === currentUserMessageId) {
        break;
      }
      if (item.type === 'user_message') {
        const text = extractUserMessageText(item.content).trim();
        if (text) {
          conversation.push({ role: 'user', text, createdAt: item.created_at });
        }
        continue;
      }
      if (item.type === 'assistant_message' && item.status !== 'in_progress') {
        const text = extractAssistantMessageText(item.content).trim();
        if (text) {
          conversation.push({ role: 'assistant', text, createdAt: item.created_at });
        }
      }
    }

    return conversation;
  }
}
