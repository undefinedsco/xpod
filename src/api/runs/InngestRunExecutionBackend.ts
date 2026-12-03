import { Inngest } from 'inngest';
import type { EventPayload } from 'inngest/types';
import type { StoreContext } from '../chatkit/store';
import type { AgentRuntimeEvent } from './AgentRuntimeTypes';
import { ManagedRunWorker, type ManagedRunStore } from './ManagedRunWorker';
import { PiAgentRuntimeDriver } from './PiAgentRuntimeDriver';
import type { CausalChain } from './CausalChain';
import {
  XPOD_RUN_FINISHED_EVENT,
  type RunContextRetriever,
  type RunExecutionBackend,
  type RunExecutionInput,
  type RunFinishedCallback,
  type RunFinishedEventData,
} from './RunExecutionBackend';
import type { AgentActorTokenContext } from '../auth/AuthContext';
import type { AiConnectionsInvocationKeyIssuer } from '../ai-gateway/auth/AiConnectionsInvocationKeyIssuer';

export const XPOD_RUN_REQUESTED_EVENT = 'xpod/run.requested';
export const XPOD_RUN_CONTINUE_REQUESTED_EVENT = 'xpod/run.continue_requested';
export const XPOD_RUN_CANCEL_REQUESTED_EVENT = 'xpod/run.cancel_requested';
export const XPOD_AGENT_RUN_FUNCTION_ID = 'xpod-agent-run';
export const XPOD_RUN_FINISHED_FUNCTION_ID = 'xpod-run-finished';
export { XPOD_RUN_FINISHED_EVENT };

export interface XpodRunRequestedEventData {
  source: string;
  runId: string;
  threadId: string;
  executionKey?: string;
  authBindingId?: string;
  webId?: string;
  continuation?: RunExecutionInput['continuation'];
  causalChain?: CausalChain;
}

export type XpodRunRequestedEvent = EventPayload<XpodRunRequestedEventData> & {
  name: string;
};

export interface XpodRunFinishedEventData extends RunFinishedEventData {
  source: string;
  executionKey?: string;
}

export type XpodRunFinishedEvent = EventPayload<XpodRunFinishedEventData> & {
  name: string;
};

export interface InngestRunExecutionBackendOptions {
  client?: Inngest;
  source?: string;
  baseUrl?: string;
  eventKey?: string;
  signingKey?: string;
  isDev?: boolean;
  runtimeDriver?: RunExecutionBackend;
  store?: ManagedRunStore<StoreContext>;
  managedRunWorker?: ManagedRunWorker<StoreContext>;
  contextRetriever?: RunContextRetriever<StoreContext>;
  contextResolver?: (data: XpodRunRequestedEventData) => StoreContext | Promise<StoreContext | undefined> | undefined;
  contextRecorder?: (context: StoreContext | undefined) => void;
  aiConnectionInvocationKeyIssuer?: Pick<AiConnectionsInvocationKeyIssuer, 'issue'>;
  onRunFinished?: RunFinishedCallback<StoreContext>;
  durableDelivery?: boolean;
  /**
   * When true, execute the registered Inngest handler in-process after sending
   * the event. This keeps Chat streaming low-latency while preserving the
   * Inngest event/function boundary for the managed-agents backend.
   */
  executeInline?: boolean;
}

type PendingRun = {
  input: RunExecutionInput;
  queue: AsyncPushQueue<AgentRuntimeEvent>;
  started: boolean;
};

type InngestHandlerContext = {
  event: XpodRunRequestedEvent;
  runId: string;
  step: {
    run<T>(id: string, fn: () => Promise<T> | T): Promise<T>;
  };
};

type InngestRunFinishedContext = {
  event: XpodRunFinishedEvent;
  step: {
    run<T>(id: string, fn: () => Promise<T> | T): Promise<T>;
  };
};

/**
 * Inngest-backed managed-agent execution backend.
 *
 * Xpod owns the Run facts; Inngest owns durable function delivery. In this
 * first API-facing implementation the function can execute inline so ChatKit
 * still receives a normal SSE stream without waiting for external polling.
 *
 * The in-memory pending map is only the streaming bridge for an active HTTP
 * request. When no pending stream exists, the registered Inngest function can
 * restore the Run from store through ManagedRunWorker.
 */
export class InngestRunExecutionBackend implements RunExecutionBackend {
  private static readonly MAX_HANDLED_FINISHED_KEYS = 1000;

  private readonly client: Inngest;
  private readonly source: string;
  private readonly requestedEventName: string;
  private readonly continueRequestedEventName: string;
  private readonly cancelRequestedEventName: string;
  private readonly finishedEventName: string;
  private readonly runtimeDriver: RunExecutionBackend;
  private readonly store?: ManagedRunStore<StoreContext>;
  private readonly managedRunWorker?: ManagedRunWorker<StoreContext>;
  private readonly contextResolver?: InngestRunExecutionBackendOptions['contextResolver'];
  private readonly contextRecorder?: InngestRunExecutionBackendOptions['contextRecorder'];
  private readonly aiConnectionInvocationKeyIssuer?: Pick<AiConnectionsInvocationKeyIssuer, 'issue'>;
  private readonly onRunFinished?: RunFinishedCallback<StoreContext>;
  private readonly executeInline: boolean;
  private readonly durableDelivery: boolean;
  private readonly pendingRuns = new Map<string, PendingRun>();
  private readonly pendingFinishedContexts = new Map<string, StoreContext>();
  private readonly handledFinishedKeys = new Set<string>();

  public readonly agentRunFunction;
  public readonly runFinishedFunction;

  public constructor(options: InngestRunExecutionBackendOptions = {}) {
    this.source = normalizeInngestSource(options.source ?? process.env.XPOD_INNGEST_SOURCE);
    const identitySuffix = this.source === 'production' ? '' : `-${this.source}`;
    const eventPath = this.source === 'production' ? 'xpod' : `xpod/${this.source}`;
    this.requestedEventName = `${eventPath}/run.requested`;
    this.continueRequestedEventName = `${eventPath}/run.continue_requested`;
    this.cancelRequestedEventName = `${eventPath}/run.cancel_requested`;
    this.finishedEventName = `${eventPath}/run.finished`;
    this.client = options.client ?? new Inngest({
      id: `xpod-managed-agents${identitySuffix}`,
      baseUrl: options.baseUrl,
      eventKey: options.eventKey,
      signingKey: options.signingKey,
      isDev: options.isDev ?? !options.durableDelivery,
    });
    this.runtimeDriver = options.runtimeDriver ?? new PiAgentRuntimeDriver();
    this.store = options.store;
    this.onRunFinished = options.onRunFinished;
    this.managedRunWorker = options.managedRunWorker
      ?? (options.store
        ? new ManagedRunWorker({
          store: options.store,
          runtimeDriver: this.runtimeDriver,
          contextRetriever: options.contextRetriever,
          onRunFinished: (event, ctx) => this.emitRunFinished(event, ctx),
        })
        : undefined);
    this.contextResolver = options.contextResolver;
    this.contextRecorder = options.contextRecorder;
    this.aiConnectionInvocationKeyIssuer = options.aiConnectionInvocationKeyIssuer;
    this.durableDelivery = options.durableDelivery ?? true;
    this.executeInline = options.executeInline ?? true;
    this.agentRunFunction = this.client.createFunction(
      {
        id: `${XPOD_AGENT_RUN_FUNCTION_ID}${identitySuffix}`,
        name: this.source === 'production' ? 'Xpod Agent Run' : `Xpod Agent Run (${this.source})`,
        triggers: [
          { event: this.requestedEventName },
          { event: this.continueRequestedEventName },
        ],
        cancelOn: [
          { event: this.cancelRequestedEventName, match: 'data.runId' },
        ],
        idempotency: 'event.data.executionKey',
      },
      (ctx: any) => this.handleAgentRun(ctx as InngestHandlerContext),
    );
    this.runFinishedFunction = this.client.createFunction(
      {
        id: `${XPOD_RUN_FINISHED_FUNCTION_ID}${identitySuffix}`,
        name: this.source === 'production' ? 'Xpod Run Finished' : `Xpod Run Finished (${this.source})`,
        triggers: [{ event: this.finishedEventName }],
        idempotency: 'event.data.executionKey',
      },
      (ctx: any) => this.handleRunFinished(ctx as InngestRunFinishedContext),
    );
  }

  public getClient(): Inngest {
    return this.client;
  }

  public getSource(): string {
    return this.source;
  }

  public getFinishedEventName(): string {
    return this.finishedEventName;
  }

  public getCancelRequestedEventName(): string {
    return this.cancelRequestedEventName;
  }

  public async emitRunCancel(runId: string): Promise<void> {
    const trimmedRunId = runId.trim();
    if (!trimmedRunId || !this.durableDelivery) {
      return;
    }
    await this.client.send({
      name: this.cancelRequestedEventName,
      data: {
        source: this.source,
        runId: trimmedRunId,
      },
    });
  }

  public async emitRunFinished(event: RunFinishedEventData, context?: StoreContext): Promise<void> {
    const executionKey = this.finishedExecutionKey(event.runId, event.status);
    this.contextRecorder?.(context);
    const data: XpodRunFinishedEventData = {
      ...event,
      source: this.source,
      executionKey,
    };
    if (context) {
      this.pendingFinishedContexts.set(executionKey, context);
    }
    try {
      if (this.durableDelivery) {
        await this.client.send({
          id: executionKey,
          name: this.finishedEventName,
          data,
        });
      }
      if (this.executeInline && this.onRunFinished) {
        await this.handleRunFinished({
          event: {
            id: executionKey,
            name: this.finishedEventName,
            data,
          },
          step: {
            run: async <T>(_id: string, fn: () => Promise<T> | T): Promise<T> => fn(),
          },
        });
      }
    } finally {
      this.pendingFinishedContexts.delete(executionKey);
    }
  }

  public async *start(input: RunExecutionInput): AsyncIterable<AgentRuntimeEvent> {
    const queue = new AsyncPushQueue<AgentRuntimeEvent>();
    const onAbort = () => queue.close();
    if (input.signal?.aborted) return;
    input.signal?.addEventListener('abort', onAbort, { once: true });
    this.pendingRuns.set(input.runId, { input, queue, started: false });
    const context = (input as RunExecutionInput & { context?: StoreContext }).context;
    this.contextRecorder?.(context);
    const eventName = input.continuation
      ? this.continueRequestedEventName
      : this.requestedEventName;
    const executionKey = this.executionKeyForInput(input);

    try {
      if (!this.durableDelivery && !this.executeInline) {
        yield {
          type: 'error',
          message: 'Run execution backend has neither durable delivery nor inline execution enabled',
        };
        return;
      }

      if (this.durableDelivery) {
        await this.client.send({
          id: executionKey,
          name: eventName,
          data: {
            source: this.source,
            runId: input.runId,
            threadId: input.threadId,
            executionKey,
            continuation: input.continuation,
            ...(input.causalChain ? { causalChain: input.causalChain } : {}),
            ...this.contextEventData(input, context),
          },
        });
      }

      if (!this.executeInline) {
        queue.close();
        return;
      }

      if (this.executeInline) {
        void this.handleAgentRun(this.createInlineContext(input)).catch((error) => {
          queue.push({ type: 'error', message: this.formatError(error) });
          queue.close();
        });
      }

      for await (const event of queue.iterate()) {
        yield event;
      }
    } catch (error) {
      yield { type: 'error', message: this.formatError(error) };
    } finally {
      input.signal?.removeEventListener('abort', onAbort);
      this.pendingRuns.delete(input.runId);
      queue.close();
    }
  }

  private async handleAgentRun(ctx: InngestHandlerContext): Promise<{ runId: string; status: string }> {
    const runId = ctx.event.data?.runId;
    if (!runId) {
      return { runId: 'unknown', status: 'missing_run_id' };
    }
    const pending = this.pendingRuns.get(runId);
    if (pending) {
      if (pending.started) {
        return { runId, status: 'skipped' };
      }
      pending.started = true;
      await ctx.step.run('run-agent', async () => {
        try {
          for await (const event of this.runtimeDriver.start(pending.input)) {
            pending.queue.push(event);
          }
        } catch (error) {
          pending.queue.push({ type: 'error', message: this.formatError(error) });
        } finally {
          pending.queue.close();
        }
      });

      return { runId, status: 'completed' };
    }

    if (!this.managedRunWorker || !this.contextResolver) {
      return { runId, status: 'not_found' };
    }

    const resolvedContext = await this.contextResolver(ctx.event.data!);
    if (!resolvedContext) {
      return { runId, status: 'not_found' };
    }
    const actor = await this.resolveStoredRunActor(runId, ctx.event.data?.threadId, resolvedContext);
    const issueContext = actor ? { ...resolvedContext, actor } : resolvedContext;
    const context = this.aiConnectionInvocationKeyIssuer
      ? {
        ...resolvedContext,
        aiConnection: await this.aiConnectionInvocationKeyIssuer.issue(issueContext),
      }
      : resolvedContext;

    const result = await ctx.step.run('run-agent-from-store', async () => {
      return this.managedRunWorker!.executeRun(runId, context);
    });

    return { runId, status: result.status };
  }

  private async handleRunFinished(ctx: InngestRunFinishedContext): Promise<{ runId: string; handled: boolean }> {
    const data = ctx.event.data;
    if (!data?.runId) {
      return { runId: 'unknown', handled: false };
    }
    if (!this.onRunFinished) {
      return { runId: data.runId, handled: false };
    }
    const executionKey = data.executionKey;
    const dedupeKey = executionKey ?? this.finishedExecutionKey(data.runId, data.status);
    if (this.handledFinishedKeys.has(dedupeKey)) {
      return { runId: data.runId, handled: false };
    }
    const pendingContext = executionKey ? this.pendingFinishedContexts.get(executionKey) : undefined;
    const resolvedContext = pendingContext ?? await this.contextResolver?.({
      source: data.source,
      runId: data.runId,
      threadId: data.threadId,
      authBindingId: data.authBindingId,
      webId: data.webId,
      causalChain: data.causalChain,
    });
    if (!resolvedContext) {
      return { runId: data.runId, handled: false };
    }
    this.rememberFinishedKey(dedupeKey);
    try {
      await ctx.step.run('handle-run-finished', async () => {
        await this.onRunFinished!(data, resolvedContext);
      });
    } catch (error) {
      this.handledFinishedKeys.delete(dedupeKey);
      throw error;
    }
    return { runId: data.runId, handled: true };
  }

  private rememberFinishedKey(key: string): void {
    this.handledFinishedKeys.add(key);
    while (this.handledFinishedKeys.size > InngestRunExecutionBackend.MAX_HANDLED_FINISHED_KEYS) {
      const oldest = this.handledFinishedKeys.values().next().value;
      if (oldest === undefined) {
        break;
      }
      this.handledFinishedKeys.delete(oldest);
    }
  }

  public async restoreExecutionInput(runId: string, context: StoreContext): Promise<RunExecutionInput> {
    if (!this.managedRunWorker) {
      throw new Error('Managed Run worker is not configured');
    }
    return this.managedRunWorker.loadExecutionInput(runId, context);
  }

  public async close(): Promise<void> {
    for (const pending of this.pendingRuns.values()) {
      pending.queue.close();
    }
    this.pendingRuns.clear();
    this.pendingFinishedContexts.clear();
    this.handledFinishedKeys.clear();
    await (this.runtimeDriver as { close?: () => void | Promise<void> }).close?.();
  }

  private async resolveStoredRunActor(
    runId: string,
    fallbackThreadId: string | undefined,
    context: StoreContext,
  ): Promise<AgentActorTokenContext | undefined> {
    if (!this.store) {
      return undefined;
    }
    try {
      const run = await this.store.loadRun(runId, context);
      const runMeta = run.metadata ?? {};
      const runtimeConfig = runMeta.runtimeConfig as { agentRole?: unknown; agentConfig?: { id?: unknown } } | undefined;
      const rawAgentId = (typeof runtimeConfig?.agentConfig?.id === 'string' ? runtimeConfig.agentConfig.id : undefined)
        ?? (typeof runMeta.agentId === 'string' ? runMeta.agentId : undefined);
      const agentId = rawAgentId?.trim() || undefined;
      const role: 'superagent' | 'worker' = runtimeConfig?.agentRole === 'superagent' || runMeta.agentRole === 'superagent'
        ? 'superagent'
        : (agentId?.toLowerCase() === 'superagent' ? 'superagent' : 'worker');
      const threadId = (typeof runMeta.threadId === 'string' && runMeta.threadId.trim().length > 0
        ? runMeta.threadId.trim()
        : undefined)
        ?? run.thread
        ?? fallbackThreadId;
      if (!threadId) {
        return undefined;
      }
      return {
        agentRole: role,
        agentId: agentId ?? (role === 'superagent' ? 'superagent' : 'worker'),
        runId: run.id,
        threadId,
        ...(run.task ? { taskId: run.task } : {}),
      };
    } catch {
      return undefined;
    }
  }

  private createInlineContext(input: RunExecutionInput): InngestHandlerContext {
    const executionKey = this.executionKeyForInput(input);
    return {
      event: {
        id: executionKey,
        name: input.continuation ? this.continueRequestedEventName : this.requestedEventName,
        data: {
          source: this.source,
          runId: input.runId,
          threadId: input.threadId,
          executionKey,
          continuation: input.continuation,
          ...(input.causalChain ? { causalChain: input.causalChain } : {}),
          ...this.contextEventData(input, (input as RunExecutionInput & { context?: StoreContext }).context),
        },
      },
      runId: `inline:${executionKey}`,
      step: {
        run: async <T>(_id: string, fn: () => Promise<T> | T): Promise<T> => fn(),
      },
    };
  }

  private formatError(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
  }

  private executionKeyForInput(input: RunExecutionInput): string {
    const sourcePrefix = this.source === 'production' ? '' : `${this.source}:`;
    if (!input.continuation) {
      return `${sourcePrefix}run:${input.runId}`;
    }
    return `${sourcePrefix}run:${input.runId}:continue:${input.continuation.kind}:${input.continuation.itemId ?? 'none'}`;
  }

  private finishedExecutionKey(runId: string, status: string): string {
    const sourcePrefix = this.source === 'production' ? '' : `${this.source}:`;
    return `${sourcePrefix}run:${runId}:finished:${status}`;
  }

  private contextEventData(input: RunExecutionInput, context: StoreContext | undefined): Partial<XpodRunRequestedEventData> {
    const auth = context?.auth as { type?: unknown; webId?: unknown } | undefined;
    if (input.authBindingId) {
      return {
        authBindingId: input.authBindingId,
        ...(auth?.type === 'solid' && typeof auth.webId === 'string' ? { webId: auth.webId } : {}),
      };
    }
    if (auth?.type !== 'solid' || typeof auth.webId !== 'string') {
      return {};
    }
    return { webId: auth.webId };
  }
}

function normalizeInngestSource(source: string | undefined): string {
  const normalized = source?.trim().toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '');
  return normalized || 'production';
}

class AsyncPushQueue<T> {
  private readonly items: T[] = [];
  private resolvers: Array<() => void> = [];
  private closed = false;

  public push(item: T): void {
    if (this.closed) {
      return;
    }
    this.items.push(item);
    const resolver = this.resolvers.shift();
    resolver?.();
  }

  public close(): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    for (const resolver of this.resolvers) {
      resolver();
    }
    this.resolvers = [];
  }

  public async *iterate(): AsyncIterable<T> {
    while (true) {
      if (this.items.length > 0) {
        yield this.items.shift()!;
        continue;
      }
      if (this.closed) {
        return;
      }
      await new Promise<void>((resolve) => this.resolvers.push(resolve));
    }
  }
}
