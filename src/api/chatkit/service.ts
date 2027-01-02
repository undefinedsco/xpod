/**
 * ChatKit Service
 * 
 * Core service for handling ChatKit protocol requests.
 * Based on https://github.com/openai/chatkit-python/blob/main/chatkit/server.py
 */

import { createHash } from 'node:crypto';
import { getLoggerFor } from 'global-logger-factory';
import type { ChatKitStore, StoreContext } from './store';
import type {
  ChatKitReq,
  StreamingReq,
  NonStreamingReq,
  ThreadCreateParams,
  ThreadAddUserMessageParams,
  ThreadAddClientToolOutputParams,
  ThreadRetryAfterItemParams,
  ThreadCustomActionParams,
  ThreadGetByIdParams,
  ItemsListParams,
  ItemFeedbackParams,
  ThreadUpdateParams,
  ThreadDeleteParams,
  ThreadMetadata,
  ThreadRef,
  ThreadItem,
  UserMessageItem,
  AssistantMessageItem,
  ThreadStreamEvent,
  ThreadCreatedEvent,
  ThreadItemAddedEvent,
  ThreadItemDoneEvent,
  ThreadItemUpdatedEvent,
  Page,
  Thread,
  UserMessageContent,
} from './types';
import {
  getThreadParent,
  getThreadIdFromRef,
  isStreamingReq,
  generateId,
  nowTimestamp,
  toThreadRef,
  extractUserMessageText,
} from './types';
import { RunStateCenter, type RunStateEvent } from '../runs/RunStateCenter';
import type { RunLiveStepBuffer } from '../runs/RunLiveStepBuffer';
import {
  mergeAgentProfileIntoRuntimeConfig,
  resolvePodAgentProfileForRun,
  type PodAgentProfileResolver,
} from '../runs/AgentProfileResolver';
import type { RunContextRetriever, RunExecutionBackend } from '../runs/RunExecutionBackend';
import {
  isRunnerType,
  withInvocationAiConnections,
  type AcpRunnerType,
  type AgentRole,
  type AgentRuntimeConfig,
  type RunnerProtocol,
  type RunnerType,
} from '../runs/AgentRuntimeTypes';
import { isWorkspaceRef } from '../workspace/types';
import type { WorkspaceRef } from '../workspace/types';
import type { ResolvedAgentConfig } from '../../agents/config/types';
import { ASSISTANT_AGENT_ID } from '../runs/PodAssistant';
import {
  normalizeReconcilerOwner,
  reconcilerCoordinationMetadata,
  withReconcilerCoordinationMetadata,
} from '../reconciler';
import type { AiConnectionsInvocationKeyIssuer } from '../ai-gateway/auth/AiConnectionsInvocationKeyIssuer';
import type { LocalChatKitHistory, LocalChatKitStart, LocalChatKitTurn } from './LocalPiThreadHistory';

/**
 * AI Provider interface for direct text generation in tests/dev harnesses.
 *
 * Product Chat requests go through RunStateCenter / Agent Runtime. This
 * provider is not a deployment compatibility path.
 */
export interface AiProvider {
  /**
   * Stream a response for the given messages
   * Returns an async iterator of text chunks
   */
  streamResponse(
    messages: Array<{ role: 'system' | 'user' | 'assistant'; content: string }>,
    options?: {
      model?: string;
      temperature?: number;
      maxTokens?: number;
      context?: unknown; // Allow passing context for auth
    },
  ): AsyncIterable<string>;
}

/**
 * Cloud-hosted Pi runtime defaults for ChatKit threads without a local device.
 */
/** More than the assistant is given of a chat; tool calls are among them. */
const RECENT_ITEMS = 120;

export interface HostedPiRuntimeOptions<TContext = StoreContext> {
  defaultModel?: string;
  resolveDefaultWorkspace?: (context: TContext) => Promise<WorkspaceRef | undefined>;
  /** The agent that answers when a thread names none. Without it, a bare model answers. */
  resolveAgent?: (context: TContext) => Promise<Partial<ResolvedAgentConfig> | undefined>;
}

/**
 * ChatKit Service Options
 */
export interface ChatKitServiceOptions<TContext = StoreContext> {
  store: ChatKitStore<TContext>;
  localHistory?: LocalChatKitHistory<TContext>;
  localStart?: LocalChatKitStart<TContext>;
  localTurn?: LocalChatKitTurn<TContext>;
  aiProvider?: AiProvider;
  systemPrompt?: string;
  /**
   * Enable xpod Agent Runtime invocation (local-only feature).
   * When enabled, thread.metadata.runtime controls the runner/worktree.
   */
  enableAgentRuntime?: boolean;
  /**
   * ACP executors this ChatKit host can start for a new Agent Thread.
   *
   * This is a program-owned declaration, not a probe and not a backend
   * introspection: the caller lists only an executor whose ACP launch this host
   * provides (its own argv/CLI verification), because ChatKit has no installed
   * ACP device authority. It defaults to none, so a new external Agent
   * declaration is refused before the private first input is written instead of
   * falling through to the legacy whole-Run executor.
   */
  acpExecutors?: readonly AcpRunnerType[];
  allowDirectAiFallback?: boolean;
  runExecutionBackend?: RunExecutionBackend;
  contextRetriever?: RunContextRetriever<TContext>;
  liveStepBuffer?: RunLiveStepBuffer;
  aiConnectionInvocationKeyIssuer?: Pick<AiConnectionsInvocationKeyIssuer, 'issue'>;
  requireAiConnectionsInvocationKeyIssuer?: boolean;
  /** Optional Pod Agent Profile resolver (`/agents/<agentId>/AGENTS.md` + `.meta`). */
  agentProfileResolver?: PodAgentProfileResolver<TContext>;
  /** Optional Cloud-hosted Pi runtime configuration for threads executed on the server. */
  hostedPiRuntime?: HostedPiRuntimeOptions<TContext>;
}

/**
 * Streaming result wrapper
 */
export interface StreamingResult {
  type: 'streaming';
  stream(signal?: AbortSignal): AsyncIterable<Uint8Array>;
}

/**
 * Non-streaming result wrapper
 */
export interface NonStreamingResult {
  type: 'non_streaming';
  json: string;
}

export type ChatKitResult = StreamingResult | NonStreamingResult;

/**
 * ChatKit Service
 */
export class ChatKitService<TContext = StoreContext> {
  private readonly logger = getLoggerFor(this);
  private readonly store: ChatKitStore<TContext>;
  private readonly localHistory?: LocalChatKitHistory<TContext>;
  private readonly localStart?: LocalChatKitStart<TContext>;
  private readonly localTurn?: LocalChatKitTurn<TContext>;
  private readonly aiProvider?: AiProvider;
  private readonly systemPrompt: string;
  private readonly allowDirectAiFallback: boolean;
  private readonly enableAgentRuntime: boolean;
  private readonly acpExecutors: readonly AcpRunnerType[];
  private readonly runStateCenter: RunStateCenter<TContext>;
  private readonly aiConnectionInvocationKeyIssuer?: Pick<AiConnectionsInvocationKeyIssuer, 'issue'>;
  private readonly requireAiConnectionsInvocationKeyIssuer: boolean;
  private readonly agentProfileResolver: PodAgentProfileResolver<TContext>;
  private readonly hostedPiRuntime?: HostedPiRuntimeOptions<TContext>;

  public constructor(options: ChatKitServiceOptions<TContext>) {
    this.store = options.store;
    this.localHistory = options.localHistory;
    this.localStart = options.localStart;
    this.localTurn = options.localTurn;
    this.aiProvider = options.aiProvider;
    this.systemPrompt = options.systemPrompt ?? 'You are a helpful assistant.';
    this.allowDirectAiFallback = options.allowDirectAiFallback ?? false;
    this.enableAgentRuntime = options.enableAgentRuntime ?? true;
    this.acpExecutors = options.acpExecutors ?? [];
    this.aiConnectionInvocationKeyIssuer = options.aiConnectionInvocationKeyIssuer;
    this.requireAiConnectionsInvocationKeyIssuer = options.requireAiConnectionsInvocationKeyIssuer ?? false;
    this.agentProfileResolver = options.agentProfileResolver
      ?? ((agentId, ctx) => resolvePodAgentProfileForRun(agentId, ctx as StoreContext | undefined));
    this.hostedPiRuntime = options.hostedPiRuntime;
    this.runStateCenter = new RunStateCenter({
      store: this.store,
      enableAgentRuntime: options.enableAgentRuntime ?? true,
      executionBackend: options.runExecutionBackend,
      contextRetriever: options.contextRetriever,
      liveStepBuffer: options.liveStepBuffer,
    });
  }

  /**
   * Process a ChatKit request
   */
  public async process(requestBody: string | Buffer, context: TContext): Promise<ChatKitResult> {
    const requestStr = typeof requestBody === 'string' ? requestBody : requestBody.toString('utf-8');
    
    let request: ChatKitReq;
    try {
      request = JSON.parse(requestStr) as ChatKitReq;
    } catch (e) {
      throw new Error('Invalid JSON request body');
    }

    this.logger.debug(`Processing ChatKit request: ${request.type}`);

    if (isStreamingReq(request)) {
      return {
        type: 'streaming',
        stream: signal => this.processStreamingAsBytes(request, context, signal),
      };
    } else {
      const result = await this.processNonStreaming(request, context);
      return {
        type: 'non_streaming',
        json: JSON.stringify(result),
      };
    }
  }

  /**
   * Convert streaming events to SSE bytes
   */
  private async *processStreamingAsBytes(request: StreamingReq, context: TContext, signal?: AbortSignal): AsyncIterable<Uint8Array> {
    const encoder = new TextEncoder();
    try {
      for await (const event of this.processStreaming(request, context, signal)) {
        this.logger.info(`ChatKit streaming event (${request.type}): ${event.type}`);
        const data = JSON.stringify(event);
        yield encoder.encode(`data: ${data}\n\n`);
      }
    } catch (error: any) {
      if (signal?.aborted) return;
      this.logger.error(`ChatKit streaming request failed (${request.type}): ${error?.stack || error}`);
      const errorEvent: ThreadStreamEvent = {
        type: 'error',
        error: {
          code: 'internal_error',
          message: error.message || 'An error occurred',
        },
      };
      yield encoder.encode(`data: ${JSON.stringify(errorEvent)}\n\n`);
    }
  }

  /**
   * Process streaming requests
   */
  private async *processStreaming(request: StreamingReq, context: TContext, signal?: AbortSignal): AsyncIterable<ThreadStreamEvent> {
    switch (request.type) {
      case 'threads.create':
        yield* this.handleThreadsCreate(request.params, context, request.metadata, signal);
        break;
      case 'threads.add_user_message':
        yield* this.handleThreadsAddUserMessage(request.params, context, signal);
        break;
      case 'threads.add_client_tool_output':
        yield* this.handleThreadsAddClientToolOutput(request.params, context);
        break;
      case 'threads.retry_after_item':
        yield* this.handleThreadsRetryAfterItem(request.params, context);
        break;
      case 'threads.custom_action':
        yield* this.handleThreadsCustomAction(request.params, context);
        break;
    }
  }

  /**
   * Process non-streaming requests
   */
  private async processNonStreaming(request: NonStreamingReq, context: TContext): Promise<unknown> {
    switch (request.type) {
      case 'threads.get_by_id':
        return this.handleThreadsGetById(request.params, context);
      case 'threads.list':
        return this.handleThreadsList(request.params, context);
      case 'items.list':
        return this.handleItemsList(request.params, context);
      case 'items.feedback':
        return this.handleItemsFeedback(request.params, context);
      case 'attachments.create':
        return this.handleAttachmentsCreate(request.params, context);
      case 'attachments.delete':
        return this.handleAttachmentsDelete(request.params, context);
      case 'threads.update':
        return this.handleThreadsUpdate(request.params, context);
      case 'threads.delete':
        return this.handleThreadsDelete(request.params, context);
    }
  }

  // =========================================================================
  // Streaming Request Handlers
  // =========================================================================

  /**
   * Handle threads.create - Create a new thread and optionally respond to initial message
   */
  private async *handleThreadsCreate(
    params: ThreadCreateParams,
    context: TContext,
    metadata?: Record<string, unknown>,
    signal?: AbortSignal,
  ): AsyncIterable<ThreadStreamEvent> {
    const effectiveWorkspace = this.resolveThreadWorkspace(params.workspace)
      ?? (this.hostedPiRuntime
        ? this.resolveThreadWorkspace(await this.hostedPiRuntime.resolveDefaultWorkspace?.(context))
        : undefined);
    const declaredRuntime = this.validateDeclaredAgentRuntime(params, metadata, context, effectiveWorkspace);
    const local = declaredRuntime && declaredRuntime.runner.type !== 'pi'
      // A declared non-Pi runner has its own executor selection; this Pi device
      // must never be chosen for it. It also keeps its prior ChatKit route.
      ? undefined
      : await this.localStart?.(params, context, {
        makeThreadId: key => this.store.generateThreadId(context, key),
        readItem: (thread, itemId) => this.store.loadItem(thread, itemId, context, 'history-import'),
      }, signal, {
        // Only a declared Pi Agent session may use this installation's verified
        // device when the client did not pin one. Ordinary chat and every other
        // runner keep the prior, explicit selection rules.
        allowVerifiedDefaultDevice: declaredRuntime?.runner.type === 'pi' &&
          params.execution_device_id === undefined,
      });
    if (local) {
      yield { type: 'thread.created', thread: local.thread };
      yield* this.localTurnEvents(await local.read(signal));
      return;
    }
    if (params.execution_device_id !== undefined) {
      throw new Error('The selected execution device is unavailable');
    }
    if (params.handoff) {
      throw new Error('Importing selected history requires an authorized local execution device and a first message');
    }
    // A new Pi Agent Thread cannot fall through to the legacy Pod body writer
    // and whole-Run executor: that persists its private first input before a
    // device is selected. Refuse here, before any Thread or item is written,
    // even when this host has no local device callback. Ordinary chat has no
    // declaration and keeps its previous Pod/model behavior; a declared non-Pi
    // runner keeps its own executor route. Cloud hosted Pi explicitly opts in
    // via `hostedPiRuntime` to persist and execute on the sandboxed Pi backend.
    if (declaredRuntime?.runner.type === 'pi' && !this.hostedPiRuntime) {
      throw new Error(
        'A new Agent conversation requires an explicitly selected verified execution device',
      );
    }
    // Create new thread
    const threadId = this.store.generateThreadId(context);
    const now = nowTimestamp();
    const normalizedMetadata = this.normalizeThreadMetadata(metadata);
    const coordination = reconcilerCoordinationMetadata(
      normalizeReconcilerOwner(normalizedMetadata?.reconcilerOwner, 'client'),
    );
    
    const thread: ThreadMetadata = {
      id: threadId,
      parent: getThreadParent({ id: threadId })?.parent,
      status: { type: 'active' },
      workspace: effectiveWorkspace,
      ...coordination,
      created_at: now,
      updated_at: now,
      metadata: withReconcilerCoordinationMetadata(normalizedMetadata, coordination.reconcilerOwner),
    };

    await this.store.saveThread(thread, context);

    // Emit thread created event
    yield {
      type: 'thread.created',
      thread,
    } as ThreadCreatedEvent;

    // If input provided, add user message and respond
    if (params.input) {
      const threadRef = this.threadRefFromThread(thread);
      const userMessage = await this.createUserMessage(threadRef, params.input.content, context, thread);
      await this.store.addThreadItem(threadRef, userMessage, context);

      yield {
        type: 'thread.item.added',
        item: userMessage,
      } as ThreadItemAddedEvent;

      yield {
        type: 'thread.item.done',
        item: userMessage,
      } as ThreadItemDoneEvent;

      // Generate response (AI provider or Agent Runtime)
      yield* this.respond(thread, userMessage, context, params.input.inference_options, threadRef, { items: [ userMessage ] });
    }
  }

  /**
   * Handle threads.add_user_message - Add a user message and respond
   */
  private async *handleThreadsAddUserMessage(
    params: ThreadAddUserMessageParams,
    context: TContext,
    signal?: AbortSignal,
  ): AsyncIterable<ThreadStreamEvent> {
    const threadRef = this.threadRefFromParams(params);
    const items = await this.localTurn?.(threadRef, params.input, context, signal);
    if (items) {
      yield* this.localTurnEvents(items);
      return;
    }
    const local = await this.checkLocalExecution(threadRef, context);
    if (local) {
      yield local;
      return;
    }
    const thread = await this.store.loadThread(threadRef, context);

    const { request_id: requestId, ...input } = params.input;
    if (requestId !== undefined) {
      if (typeof requestId !== 'string' || !requestId || requestId.length > 256 || requestId.trim() !== requestId) {
        yield { type: 'error', error: { code: 'invalid_request', message: 'A valid request ID is required' } };
        return;
      }
      if (!this.store.claimLegacyTurn) {
        yield {
          type: 'error',
          error: { code: 'request_claim_unavailable', message: 'This thread cannot safely accept a retryable request' },
        };
        return;
      }
      const fingerprint = createHash('sha256').update(canonicalTurnInput(input)).digest('hex');
      const claim = await this.store.claimLegacyTurn(threadRef, requestId, fingerprint, context);
      if (claim !== 'claimed') {
        yield {
          type: 'error',
          error: claim === 'conflict'
            ? { code: 'request_id_conflict', message: 'This request ID was used with different input' }
            : { code: 'request_already_submitted', message: 'Open the thread history to check the previous submission' },
        };
        return;
      }
    }

    // Create and save user message
    const userMessage = await this.createUserMessage(threadRef, params.input.content, context, thread);
    await this.store.addThreadItem(threadRef, userMessage, context);

    yield {
      type: 'thread.item.added',
      item: userMessage,
    } as ThreadItemAddedEvent;

    yield {
      type: 'thread.item.done',
      item: userMessage,
    } as ThreadItemDoneEvent;

    // Generate response (AI provider or Agent Runtime)
    yield* this.respond(thread, userMessage, context, params.input.inference_options, threadRef);
  }

  private *localTurnEvents(items: ThreadItem[]): Iterable<ThreadStreamEvent> {
    for (const item of items) {
      yield { type: 'thread.item.added', item };
      yield { type: 'thread.item.done', item };
    }
  }

  /**
   * Handle threads.add_client_tool_output - Handle tool output (not fully implemented)
   */
  private async *handleThreadsAddClientToolOutput(
    params: ThreadAddClientToolOutputParams,
    context: TContext,
  ): AsyncIterable<ThreadStreamEvent> {
    const threadRef = this.threadRefFromParams(params);
    const local = await this.checkLocalExecution(threadRef, context);
    if (local) {
      yield local;
      return;
    }
    const prepared = await this.runStateCenter.prepareClientToolOutput({
      threadRef,
      itemId: params.item_id,
      output: params.output,
      context,
    });
    if (!prepared) {
      yield this.projectRunStateEvent({
        type: 'error',
        code: 'client_tool_output_conflict',
        message: 'Client tool output was already claimed or completed',
      });
      return;
    }
    let completed = false;
    try {
      const executionContext = await this.withInvocationAiConnections(context);
      for await (
        const event of this.runStateCenter.completePreparedClientToolOutput(prepared, executionContext)
      ) {
        yield this.projectRunStateEvent(event);
      }
      completed = true;
    } finally {
      if (!completed) {
        await this.runStateCenter.releaseClientToolOutput(prepared, context);
      }
    }
  }

  /**
   * Handle threads.retry_after_item - Retry generation after a specific item
   */
  private async *handleThreadsRetryAfterItem(
    params: ThreadRetryAfterItemParams,
    context: TContext,
  ): AsyncIterable<ThreadStreamEvent> {
    const threadRef = this.threadRefFromParams(params);
    // None of these reads needs another one, and the owner is waiting for all of them.
    const recent = this.hostedPiRuntime?.resolveAgent && this.store.loadRecentThreadItems;
    const everything = async (): Promise<ThreadItem[]> =>
      (await this.store.loadThreadItems(threadRef, undefined, Number.MAX_SAFE_INTEGER, 'asc', context)).data;
    const [ thread, local, read, hostedAgent ] = await Promise.all([
      this.store.loadThread(threadRef, context),
      this.checkLocalExecution(threadRef, context),
      recent ? recent.call(this.store, threadRef, RECENT_ITEMS, context) : everything(),
      this.hostedPiRuntime?.resolveAgent?.(context),
    ]);
    // An older answer may be asked for again.
    const items = read.some(({ id }) => id === params.item_id) ? read : await everything();
    if (local) {
      yield local;
      return;
    }

    // A user message is answered itself; for anything else, the last user message before it.

    let lastUserMessage: UserMessageItem | undefined;
    for (const item of items) {
      if (item.type === 'user_message') {
        lastUserMessage = item;
      }
      if (item.id === params.item_id) {
        break;
      }
    }

    if (lastUserMessage) {
      yield* this.respond(thread, lastUserMessage, context, params.inference_options, threadRef, { items, hostedAgent });
    }
  }

  /**
   * Handle threads.custom_action - Handle custom widget actions (not fully implemented)
   */
  private async *handleThreadsCustomAction(
    params: ThreadCustomActionParams,
    context: TContext,
  ): AsyncIterable<ThreadStreamEvent> {
    this.logger.info(`Custom action: ${params.action} on item ${params.item_id}`);
    // Custom actions can be implemented based on specific needs
  }

  // =========================================================================
  // Non-Streaming Request Handlers
  // =========================================================================

  /**
   * Handle threads.get_by_id
   */
  private async handleThreadsGetById(
    params: ThreadGetByIdParams,
    context: TContext,
  ): Promise<Thread> {
    const threadRef = this.threadRefFromParams(params);
    const thread = await this.store.loadThread(threadRef, context);
    const items = await this.loadItemsForThread(threadRef, undefined, 50, 'asc', context);
    
    return {
      ...thread,
      items,
    };
  }

  /**
   * Handle threads.list
   */
  private async handleThreadsList(
    params: { limit?: number; order?: string; after?: string } | undefined,
    context: TContext,
  ): Promise<Page<ThreadMetadata>> {
    return this.store.loadThreads(
      params?.limit ?? 20,
      params?.after,
      params?.order ?? 'desc',
      context,
    );
  }

  /**
   * Handle items.list
   */
  private async handleItemsList(
    params: ItemsListParams,
    context: TContext,
  ): Promise<Page<ThreadItem>> {
    return this.loadItemsForThread(
      this.threadRefFromParams(params),
      params.after,
      params.limit ?? 50,
      params.order ?? 'asc',
      context,
    );
  }

  public async loadItemsForThread(
    thread: ThreadRef,
    after: string | undefined,
    limit: number,
    order: string,
    context: TContext,
  ): Promise<Page<ThreadItem>> {
    const localItems = await this.localHistory?.(thread, { after, limit, order }, context);
    return localItems ?? this.store.loadThreadItems(thread, after, limit, order, context);
  }

  private async checkLocalExecution(thread: ThreadRef, context: TContext): Promise<ThreadStreamEvent | undefined> {
    if (await this.localHistory?.(thread, { limit: 0, order: 'asc' }, context) ||
        await this.store.hasLocalRunForThread?.(thread, context)) {
      return this.projectRunStateEvent({
        type: 'error',
        code: 'local_execution_required',
        message: 'Continue this conversation on its execution device',
      });
    }
  }

  /**
   * Handle items.feedback (acknowledge only for now)
   */
  private async handleItemsFeedback(
    params: ItemFeedbackParams,
    context: TContext,
  ): Promise<{ success: boolean }> {
    this.logger.info(`Feedback received: ${params.feedback} for items ${params.item_ids.join(', ')}`);
    // Store feedback in metadata or separate table if needed
    return { success: true };
  }

  /**
   * Handle attachments.create
   */
  private async handleAttachmentsCreate(
    params: { name: string; size: number; mime_type: string },
    context: TContext,
  ): Promise<{ attachment_id: string; upload_url?: string }> {
    const attachmentId = generateId('attach');
    // For now, return a placeholder - actual upload handling would need S3/MinIO integration
    return {
      attachment_id: attachmentId,
      // upload_url would be provided for actual file upload
    };
  }

  /**
   * Handle attachments.delete
   */
  private async handleAttachmentsDelete(
    params: { attachment_id: string },
    context: TContext,
  ): Promise<{ success: boolean }> {
    if (this.store.deleteAttachment) {
      await this.store.deleteAttachment(params.attachment_id, context);
    }
    return { success: true };
  }

  /**
   * Handle threads.update
   */
  private async handleThreadsUpdate(
    params: ThreadUpdateParams,
    context: TContext,
  ): Promise<ThreadMetadata> {
    const threadRef = this.threadRefFromParams(params);
    const thread = await this.store.loadThread(threadRef, context);
    
    if (params.title !== undefined) {
      thread.title = params.title;
    }
    if (params.workspace !== undefined) {
      thread.workspace = params.workspace || undefined;
    }
    thread.updated_at = nowTimestamp();

    await this.store.saveThread(thread, context);
    return thread;
  }

  /**
   * Handle threads.delete
   */
  private async handleThreadsDelete(
    params: ThreadDeleteParams,
    context: TContext,
  ): Promise<{ success: boolean }> {
    await this.store.deleteThread(this.threadRefFromParams(params), context);
    return { success: true };
  }

  // =========================================================================
  // Core Response Generation
  // =========================================================================

  /**
   * Generate AI response for a user message
   * This is the main response generation logic
   */
  private async *respond(
    thread: ThreadMetadata,
    userMessage: UserMessageItem,
    context: TContext,
    inferenceOptions?: any,
    threadRef: ThreadRef = this.threadRefFromThread(thread),
    /** What the caller has read already. */
    known: { items?: readonly ThreadItem[]; hostedAgent?: Partial<ResolvedAgentConfig> } = {},
  ): AsyncIterable<ThreadStreamEvent> {
    const configuredRuntime = this.runStateCenter.getAgentRuntimeConfig(thread, context)
      ?? this.runStateCenter.getDefaultAgentRuntimeConfig(context)
      ?? await this.resolveHostedPiRuntimeConfig(thread, context, known.hostedAgent);
    const executionContext = configuredRuntime
      ? await this.withInvocationAiConnections(context)
      : context;
    const baseRuntimeConfig = configuredRuntime
      ? withInvocationAiConnections(
          this.runStateCenter.getAgentRuntimeConfig(thread, executionContext) ?? configuredRuntime,
          executionContext,
        )
      : null;
    const resolvedRuntimeConfig = baseRuntimeConfig
      ? await this.resolveRuntimeConfigWithAgentProfile(thread, baseRuntimeConfig, executionContext)
      : null;
    const runtimeConfig = resolvedRuntimeConfig
      ? applyInferenceOptionsToRuntimeConfig(resolvedRuntimeConfig, inferenceOptions)
      : null;
    if (runtimeConfig) {
      const events = this.runStateCenter.startAgentRun({
        thread,
        userMessage,
        context: executionContext,
        runtimeConfig,
        items: known.items,
      });
      // The assistant finishes its answer when the page is closed. Stopping it is a Run cancellation.
      const outlivesClient = runtimeConfig.agentConfig?.id === ASSISTANT_AGENT_ID;
      for await (const event of outlivesClient ? this.keepRunning(events) : events) {
        yield this.projectRunStateEvent(event);
      }
      return;
    }

    if (!this.allowDirectAiFallback || !this.aiProvider) {
      yield {
        type: 'error',
        error: {
          code: 'runtime_required',
          message: 'Chat requires Agent Runtime; direct AI fallback is disabled',
        },
      };
      return;
    }

    // Build conversation history
    const messages = await this.buildConversationHistory(threadRef, context);
    
    // Create assistant message item
    const assistantItemId = this.store.generateItemId('assistant_message', thread, context);
    const assistantItem: AssistantMessageItem = {
      id: assistantItemId,
      thread_id: thread.id,
      type: 'assistant_message',
      content: [{ type: 'output_text', text: '' }],
      status: 'in_progress',
      created_at: nowTimestamp(),
    };

    await this.store.addThreadItem(threadRef, assistantItem, context);

    // Emit item added event
    yield {
      type: 'thread.item.added',
      item: assistantItem,
    } as ThreadItemAddedEvent;

    // Stream AI response
    let fullText = '';
    let partIndex = 0;

    try {
      for await (const chunk of this.aiProvider.streamResponse(messages, {
        model: inferenceOptions?.model,
        temperature: inferenceOptions?.temperature,
        maxTokens: inferenceOptions?.max_tokens,
        context, // Pass context for auth
      })) {
        fullText += chunk;

        // Emit text delta update
        yield {
          type: 'thread.item.updated',
          item_id: assistantItemId,
          update: {
            type: 'assistant_message.content_part.text_delta',
            part_index: partIndex,
            delta: chunk,
          },
        } as ThreadItemUpdatedEvent;
      }

      // Update item with full content
      assistantItem.content = [{ type: 'output_text', text: fullText }];
      assistantItem.status = 'completed';
      await this.store.saveItem(threadRef, assistantItem, context);

      // Emit item done event
      yield {
        type: 'thread.item.done',
        item: assistantItem,
      } as ThreadItemDoneEvent;
    } catch (error: any) {
      this.logger.error(`AI response generation failed: ${error}`);

      assistantItem.content = [{ type: 'output_text', text: 'Sorry, an error occurred while generating the response.' }];
      assistantItem.status = 'incomplete';
      await this.store.saveItem(threadRef, assistantItem, context);

      yield {
        type: 'thread.item.done',
        item: assistantItem,
      } as ThreadItemDoneEvent;

      yield {
        type: 'error',
        error: {
          code: 'generation_error',
          message: error.message || 'Failed to generate response',
        },
      };
    }

    // Auto-generate title if this is the first exchange (outside try/catch to not affect message saving)
    if (!thread.title) {
      try {
        const title = this.generateThreadTitle(userMessage, fullText);
        thread.title = title;
        thread.updated_at = nowTimestamp();
        await this.store.saveThread(thread, context);

        yield {
          type: 'thread.updated',
          thread,
        };
      } catch (titleError: any) {
        this.logger.warn(`Failed to auto-generate thread title: ${titleError.message}`);
        // Don't throw - title generation failure shouldn't affect the response
      }
    }
  }

  /** Reads on to the end even when nobody takes the events any more. */
  private async *keepRunning(events: AsyncIterable<RunStateEvent>): AsyncIterable<RunStateEvent> {
    const pending: RunStateEvent[] = [];
    let ended = false;
    let left = false;
    let failure: { error: unknown } | undefined;
    let wake: (() => void) | undefined;
    void (async () => {
      try {
        for await (const event of events) {
          if (!left) pending.push(event);
          wake?.();
        }
      } catch (error) {
        failure = { error };
        if (left) this.logger.error(`An answer failed after its client left: ${String(error)}`);
      }
      ended = true;
      wake?.();
    })();
    try {
      for (;;) {
        while (pending.length > 0) yield pending.shift()!;
        if (failure) throw failure.error;
        if (ended) return;
        await new Promise<void>((resolve) => { wake = resolve; });
      }
    } finally {
      left = true;
    }
  }

  private async resolveHostedPiRuntimeConfig(
    thread: ThreadMetadata,
    context: TContext,
    knownAgent?: Partial<ResolvedAgentConfig>,
  ): Promise<AgentRuntimeConfig | null> {
    if (!this.enableAgentRuntime || !this.hostedPiRuntime) {
      return null;
    }
    const workspace = this.resolveThreadWorkspace(thread.workspace)
      ?? this.resolveThreadWorkspace(await this.hostedPiRuntime.resolveDefaultWorkspace?.(context));
    if (!workspace) {
      return null;
    }
    const defaultModel = this.hostedPiRuntime.defaultModel?.trim() || undefined;
    const agent = knownAgent ?? await this.hostedPiRuntime.resolveAgent?.(context);
    return {
      workspace,
      runner: {
        protocol: 'pi',
        type: 'pi',
      },
      ...(defaultModel || agent
        ? {
            agentConfig: {
              id: 'assistant',
              ...(defaultModel ? { model: defaultModel } : {}),
              ...agent,
            } as AgentRuntimeConfig['agentConfig'],
          }
        : {}),
    };
  }

  private async resolveRuntimeConfigWithAgentProfile(
    thread: ThreadMetadata,
    runtimeConfig: AgentRuntimeConfig,
    context: TContext,
  ): Promise<AgentRuntimeConfig> {
    const threadMeta = (thread.metadata ?? {}) as Record<string, unknown>;
    const runtimeMeta = (threadMeta.runtime ?? {}) as Record<string, unknown>;
    const agentId = [
      threadMeta.agentId,
      runtimeMeta.agentId,
      runtimeConfig.agentConfig?.id,
    ].find((candidate): candidate is string => typeof candidate === 'string' && candidate.trim().length > 0)?.trim();
    const isCanonicalSuperAgent = agentId?.toLowerCase() === 'superagent';
    const rawRole = runtimeConfig.agentRole ?? runtimeMeta.agentRole ?? threadMeta.agentRole;
    const explicitRole: AgentRole | undefined = isCanonicalSuperAgent
      ? 'superagent'
      : (rawRole === 'superagent' || rawRole === 'worker' ? rawRole : undefined);

    if (!agentId && !explicitRole) {
      return runtimeConfig;
    }

    const profile = !runtimeConfig.agentConfig && agentId
      ? await this.agentProfileResolver(agentId, context)
      : null;

    return mergeAgentProfileIntoRuntimeConfig({
      runtimeConfig,
      agentId,
      profile,
      explicitRole,
    });
  }

  private async withInvocationAiConnections(context: TContext): Promise<TContext> {
    if (!this.aiConnectionInvocationKeyIssuer) {
      if (this.requireAiConnectionsInvocationKeyIssuer) {
        throw new Error('AI Connection invocation key issuer is required');
      }
      return context;
    }
    const aiConnection = await this.aiConnectionInvocationKeyIssuer.issue(context as StoreContext);
    return {
      ...(context as Record<string, unknown>),
      aiConnection,
    } as TContext;
  }

  /**
   * Build conversation history from thread items
   */
  private async buildConversationHistory(
    thread: ThreadRef,
    context: TContext,
  ): Promise<Array<{ role: 'system' | 'user' | 'assistant'; content: string }>> {
    const messages: Array<{ role: 'system' | 'user' | 'assistant'; content: string }> = [];

    // Add system prompt
    messages.push({ role: 'system', content: this.systemPrompt });

    // Load thread items
    const items = await this.store.loadThreadItems(thread, undefined, 100, 'asc', context);

    for (const item of items.data) {
      if (item.type === 'user_message') {
        const text = extractUserMessageText(item.content);
        if (text) {
          messages.push({ role: 'user', content: text });
        }
      } else if (item.type === 'assistant_message') {
        const text = item.content
          .filter((c) => c.type === 'output_text')
          .map((c) => c.text)
          .join('\n');
        if (text) {
          messages.push({ role: 'assistant', content: text });
        }
      }
    }

    return messages;
  }

  /**
   * Create a user message item
   */
  private async createUserMessage(
    threadRef: ThreadRef,
    content: UserMessageContent[],
    context: TContext,
    thread?: ThreadMetadata,
  ): Promise<UserMessageItem> {
    // Use provided thread or load it
    const threadMeta = thread || await this.store.loadThread(threadRef, context);
    const threadId = getThreadIdFromRef(threadRef);
    const itemId = this.store.generateItemId('user_message', threadMeta, context);

    return {
      id: itemId,
      thread_id: threadId,
      type: 'user_message',
      content,
      created_at: nowTimestamp(),
    };
  }

  /**
   * Generate a title for the thread based on the first exchange
   */
  private generateThreadTitle(userMessage: UserMessageItem, assistantResponse: string): string {
    const userText = extractUserMessageText(userMessage.content);
    // Use the first 50 chars of user message as title
    let title = userText.slice(0, 50);
    if (userText.length > 50) {
      title += '...';
    }
    return title || 'New Chat';
  }

  private projectRunStateEvent(event: RunStateEvent): ThreadStreamEvent {
    switch (event.type) {
      case 'item_added':
        return { type: 'thread.item.added', item: event.item } as ThreadItemAddedEvent;
      case 'item_updated':
        return {
          type: 'thread.item.updated',
          item_id: event.itemId,
          update: {
            type: 'assistant_message.content_part.text_delta',
            part_index: 0,
            delta: event.delta,
          },
        } as ThreadItemUpdatedEvent;
      case 'item_done':
        return { type: 'thread.item.done', item: event.item } as ThreadItemDoneEvent;
      case 'client_effect':
        return { type: 'client_effect', effect: event.effect };
      case 'error':
        return {
          type: 'error',
          error: {
            code: event.code,
            message: event.message,
          },
        };
    }
  }

  private normalizeThreadMetadata(
    metadata: Record<string, unknown> | undefined,
  ): Record<string, unknown> | undefined {
    const normalized = { ...(metadata ?? {}) };
    delete normalized.chat_id;
    delete normalized.surface_id;
    delete normalized.commandKind;
    delete normalized.conversationKind;
    const reconcilerOwner = normalizeReconcilerOwner(normalized.reconcilerOwner, 'client');
    return withReconcilerCoordinationMetadata(
      Object.keys(normalized).length > 0 ? normalized : undefined,
      reconcilerOwner,
    );
  }

  /**
   * Resolve the caller's declared Agent intent through the same contract that
   * executes the Thread, before any Thread or item is written.
   *
   * Any explicitly provided `metadata.runtime` is Agent intent, even when it is
   * malformed or this process cannot execute Agent Runs. An absent declaration
   * is ordinary Pod/model chat and keeps its previous behavior. Declarations
   * therefore fail here, before persistence, instead of after a private first
   * input has already been saved.
   */
  private validateDeclaredAgentRuntime(
    params: ThreadCreateParams,
    metadata: Record<string, unknown> | undefined,
    context: TContext,
    workspaceOverride?: WorkspaceRef,
  ): AgentRuntimeConfig | undefined {
    if (!metadata || !Object.prototype.hasOwnProperty.call(metadata, 'runtime') || metadata.runtime === undefined) {
      return undefined;
    }
    if (!this.enableAgentRuntime) {
      throw new Error('A new Agent conversation requires an enabled Agent Runtime');
    }
    const runtime = metadata.runtime;
    if (!runtime || typeof runtime !== 'object' || Array.isArray(runtime)) {
      throw new Error('Invalid thread.metadata.runtime: runtime must be an object');
    }
    const declaration = runtime as Record<string, unknown>;
    const selection = this.declaredRunnerSelection(declaration);
    const candidate: ThreadMetadata = {
      id: '',
      status: { type: 'active' },
      workspace: workspaceOverride ?? this.resolveThreadWorkspace(params.workspace),
      created_at: 0,
      updated_at: 0,
      metadata: { runtime: declaration },
    };
    const resolved = this.runStateCenter.getAgentRuntimeConfig(candidate, context);
    if (!resolved) throw new Error('A new Agent conversation requires an enabled Agent Runtime');
    // The declared pair is validated before the runtime contract so that a
    // mismatched or unknown selection never reaches the legacy whole-run
    // executor, which would persist the private first input first.
    this.assertDeclaredExecutorAvailable(selection);
    return resolved;
  }

  /**
   * Read the persisted `protocol:type` runner reference a new Agent Thread
   * declares.
   *
   * A declaration is only accepted when the pair itself is unambiguous:
   * `pi` is the only Pi protocol, an ACP executor must name `acp`, and Pi is
   * never an ACP executor. An omitted protocol is accepted only for the
   * unambiguous Pi runner. Anything else needs an explicit selection instead
   * of being normalized to Pi or to another executor.
   */
  private declaredRunnerSelection(runtime: Record<string, unknown>): {
    protocol: RunnerProtocol;
    type: RunnerType;
  } {
    const runner = runtime.runner;
    if (!runner || typeof runner !== 'object' || Array.isArray(runner)) {
      throw new Error('Invalid thread.metadata.runtime: runner is required');
    }
    const { type, protocol } = runner as { type?: unknown; protocol?: unknown };
    if (!isRunnerType(type)) {
      throw new Error(`Invalid thread.metadata.runtime.runner.type: ${String(type)}`);
    }
    if (protocol === undefined && type === 'pi') {
      return { protocol: 'pi', type };
    }
    if (protocol !== 'pi' && protocol !== 'acp') {
      throw new Error(`Invalid thread.metadata.runtime.runner.protocol: ${String(protocol)}`);
    }
    if (type === 'pi' && protocol === 'acp') {
      throw new Error('Pi cannot be selected as an ACP executor; select acp:agy or another registered ACP runtime');
    }
    if (type !== 'pi' && protocol === 'pi') {
      throw new Error(
        `Invalid thread.metadata.runtime.runner: ${type} cannot run on the Pi protocol; declare pi:pi or acp:${type}`,
      );
    }
    return { protocol, type };
  }

  /**
   * Refuse a declared executor this host cannot start for a new Thread.
   *
   * A Pi declaration is admitted by the verified installed device above, and a
   * declared ACP executor must be one this host actually provides. Without that
   * proof the request would otherwise fall through to the legacy whole-run
   * path, save the private first input and only fail at execution time.
   */
  private assertDeclaredExecutorAvailable(selection: { protocol: RunnerProtocol; type: RunnerType }): void {
    if (selection.protocol !== 'acp') return;
    const type = selection.type;
    if (type === 'pi') return;
    if (!this.acpExecutors.includes(type)) {
      throw new Error(
        `A new ${type} ACP Agent conversation requires a verified execution device; select an explicit device on the host that provides it`,
      );
    }
  }

  private resolveThreadWorkspace(workspace: WorkspaceRef | undefined): WorkspaceRef | undefined {
    return isWorkspaceRef(workspace) ? workspace : undefined;
  }

  private threadRefFromParams(params: { thread_id: string }): ThreadRef {
    return toThreadRef(params);
  }

  private threadRefFromThread(thread: ThreadMetadata): ThreadRef {
    return {
      thread_id: thread.id,
    };
  }
}

/** Hash the parsed wire input independent of the order of JSON object keys. */
function canonicalTurnInput(input: unknown): string {
  return JSON.stringify(input, (_key, value: unknown) => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
    return Object.fromEntries(Object.entries(value).sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0));
  });
}

type PiThinkingLevel = 'off' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh';

export function normalizeChatKitThinkingLevel(value: unknown): PiThinkingLevel | undefined {
  if (typeof value !== 'string') return undefined;
  const normalized = value.trim().toLowerCase();
  if (normalized === 'none' || normalized === 'off') return 'off';
  if (
    normalized === 'minimal'
    || normalized === 'low'
    || normalized === 'medium'
    || normalized === 'high'
    || normalized === 'xhigh'
  ) {
    return normalized;
  }
  return undefined;
}

export function applyInferenceOptionsToRuntimeConfig(
  runtimeConfig: AgentRuntimeConfig,
  inferenceOptions?: { model?: unknown; reasoning_effort?: unknown; thinking_level?: unknown },
): AgentRuntimeConfig {
  if (!inferenceOptions || typeof inferenceOptions !== 'object') {
    return runtimeConfig;
  }
  const requestedModel = typeof inferenceOptions.model === 'string' && inferenceOptions.model.trim()
    ? inferenceOptions.model.trim()
    : undefined;
  const thinkingLevel = normalizeChatKitThinkingLevel(
    inferenceOptions.reasoning_effort ?? inferenceOptions.thinking_level,
  );
  if (!requestedModel && !thinkingLevel) {
    return runtimeConfig;
  }
  const currentAgent = (runtimeConfig.agentConfig ?? {}) as Record<string, unknown>;
  return {
    ...runtimeConfig,
    agentConfig: {
      ...currentAgent,
      ...(requestedModel ? { model: requestedModel } : {}),
      ...(thinkingLevel ? { thinkingLevel } : {}),
    } as AgentRuntimeConfig['agentConfig'],
  };
}
