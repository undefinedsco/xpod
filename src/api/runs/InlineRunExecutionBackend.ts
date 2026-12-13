import { Inngest } from 'inngest';
import type { EventPayload } from 'inngest/types';
import type { StoreContext } from '../chatkit/store';
import type { AgentRuntimeEvent } from './AgentRuntimeTypes';
import type { CausalChain } from './CausalChain';
import { PiAgentRuntimeDriver } from './PiAgentRuntimeDriver';
import {
  XPOD_RUN_CANCEL_REQUESTED_EVENT,
  XPOD_RUN_FINISHED_EVENT,
  type RunExecutionBackend,
  type RunExecutionInput,
  type RunFinishedCallback,
  type RunFinishedEventData,
} from './RunExecutionBackend';
import { scopedQueueId, type RunQueueScope } from './RunAuthContextRegistry';

export const XPOD_RUN_FINISHED_FUNCTION_ID = 'xpod-run-finished';
export { XPOD_RUN_CANCEL_REQUESTED_EVENT, XPOD_RUN_FINISHED_EVENT };

export interface XpodRunContextLookupData {
  source: string;
  runId: string;
  threadId: string;
  authBindingId?: string;
  webId?: string;
  causalChain?: CausalChain;
}

export interface XpodRunFinishedEventData extends RunFinishedEventData {
  source: string;
  executionKey?: string;
}

export type XpodRunFinishedEvent = EventPayload<XpodRunFinishedEventData> & {
  name: string;
};

type InngestRunFinishedContext = {
  event: XpodRunFinishedEvent;
  step: {
    run<T>(id: string, fn: () => Promise<T> | T): Promise<T>;
  };
};

export interface InlineRunExecutionBackendOptions {
  client?: Inngest;
  source?: string;
  baseUrl?: string;
  eventKey?: string;
  signingKey?: string;
  isDev?: boolean;
  runtimeDriver?: RunExecutionBackend;
  contextRecorder?: (context: StoreContext | undefined) => RunQueueScope | void | Promise<RunQueueScope | void>;
  contextResolver?: (data: XpodRunContextLookupData) => StoreContext | Promise<StoreContext | undefined> | undefined;
  onRunFinished?: RunFinishedCallback<StoreContext>;
  durableDelivery?: boolean;
  executeInline?: boolean;
}

/** Streams explicit turns and shares the Inngest client with scheduled jobs and run-finished callbacks. */
export class InlineRunExecutionBackend implements RunExecutionBackend {
  private static readonly MAX_HANDLED_FINISHED_KEYS = 1000;

  private readonly client: Inngest;
  protected readonly source: string;
  private readonly cancelRequestedEventName: string;
  private readonly finishedEventName: string;
  protected readonly runtimeDriver: RunExecutionBackend;
  protected readonly contextRecorder?: InlineRunExecutionBackendOptions['contextRecorder'];
  private readonly contextResolver?: InlineRunExecutionBackendOptions['contextResolver'];
  private readonly onRunFinished?: RunFinishedCallback<StoreContext>;
  private readonly durableDelivery: boolean;
  private readonly executeInline: boolean;
  private readonly pendingRuns = new Map<string, AsyncPushQueue<AgentRuntimeEvent>>();
  private readonly pendingFinishedContexts = new Map<string, StoreContext>();
  private readonly handledFinishedKeys = new Set<string>();

  public readonly runFinishedFunction;

  public constructor(options: InlineRunExecutionBackendOptions = {}) {
    this.source = normalizeInngestSource(options.source ?? process.env.XPOD_INNGEST_SOURCE);
    const identitySuffix = this.source === 'production' ? '' : `-${this.source}`;
    const eventPath = this.source === 'production' ? 'xpod' : `xpod/${this.source}`;
    this.cancelRequestedEventName = `${eventPath}/run.cancel_requested`;
    this.finishedEventName = `${eventPath}/run.finished`;
    this.durableDelivery = options.durableDelivery ?? false;
    this.executeInline = options.executeInline ?? true;
    this.client = options.client ?? new Inngest({
      id: `xpod-managed-agents${identitySuffix}`,
      baseUrl: options.baseUrl,
      eventKey: options.eventKey,
      signingKey: options.signingKey,
      isDev: options.isDev ?? !this.durableDelivery,
    });
    this.runtimeDriver = options.runtimeDriver ?? new PiAgentRuntimeDriver();
    this.contextRecorder = options.contextRecorder;
    this.contextResolver = options.contextResolver;
    this.onRunFinished = options.onRunFinished;
    this.runFinishedFunction = (options.onRunFinished !== undefined || this.durableDelivery)
      && typeof this.client.createFunction === 'function'
      ? this.client.createFunction(
        {
          id: `${XPOD_RUN_FINISHED_FUNCTION_ID}${identitySuffix}`,
          name: this.source === 'production' ? 'Xpod Run Finished' : `Xpod Run Finished (${this.source})`,
          triggers: [{ event: this.finishedEventName }],
          idempotency: 'event.data.executionKey',
        },
        (ctx: any) => this.handleRunFinished(ctx as InngestRunFinishedContext),
      )
      : undefined;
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
    await this.contextRecorder?.(context);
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
    if (input.signal?.aborted) return;
    try {
      const scope = (await this.contextRecorder?.(input.context)) || undefined;
      yield* this.streamInline(input, this.executionKey(input, scope));
    } catch (error) {
      yield { type: 'error', message: this.formatError(error) };
    }
  }

  private async *streamInline(input: RunExecutionInput, executionKey: string): AsyncIterable<AgentRuntimeEvent> {
    if (input.signal?.aborted) return;
    if (this.pendingRuns.has(executionKey)) {
      yield { type: 'error', message: 'Run execution is already active' };
      return;
    }

    const queue = new AsyncPushQueue<AgentRuntimeEvent>();
    const onAbort = () => queue.close();
    this.pendingRuns.set(executionKey, queue);
    input.signal?.addEventListener('abort', onAbort, { once: true });
    try {
      void this.forwardInlineEvents(input, queue);
      yield* queue.iterate();
    } finally {
      input.signal?.removeEventListener('abort', onAbort);
      if (this.pendingRuns.get(executionKey) === queue) this.pendingRuns.delete(executionKey);
      queue.close();
    }
  }

  private async forwardInlineEvents(input: RunExecutionInput, queue: AsyncPushQueue<AgentRuntimeEvent>): Promise<void> {
    try {
      for await (const event of this.runtimeDriver.start(input)) queue.push(event);
    } catch (error) {
      queue.push({ type: 'error', message: this.formatError(error) });
    } finally {
      queue.close();
    }
  }

  public async close(): Promise<void> {
    for (const queue of this.pendingRuns.values()) {
      queue.close();
    }
    this.pendingRuns.clear();
    this.pendingFinishedContexts.clear();
    this.handledFinishedKeys.clear();
    await (this.runtimeDriver as { close?: () => void | Promise<void> }).close?.();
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
    while (this.handledFinishedKeys.size > InlineRunExecutionBackend.MAX_HANDLED_FINISHED_KEYS) {
      const oldest = this.handledFinishedKeys.values().next().value;
      if (oldest === undefined) {
        break;
      }
      this.handledFinishedKeys.delete(oldest);
    }
  }

  private finishedExecutionKey(runId: string, status: string): string {
    const sourcePrefix = this.source === 'production' ? '' : `${this.source}:`;
    return `${sourcePrefix}run:${runId}:finished:${status}`;
  }

  protected formatError(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
  }

  protected executionKey(
    input: Pick<RunExecutionInput, 'runId' | 'continuation'>,
    scope?: { webId?: string; podIri?: string },
  ): string {
    const sourcePrefix = this.source === 'production' ? '' : `${this.source}:`;
    const key = `${sourcePrefix}run:${input.runId}`;
    const continuation = input.continuation
      ? `:${input.continuation.kind}:${input.continuation.itemId ?? 'none'}` : '';
    return scopedQueueId(continuation ? `${key}:continue${continuation}` : key, scope);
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
