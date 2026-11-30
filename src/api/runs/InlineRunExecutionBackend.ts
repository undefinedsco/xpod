import { Inngest } from 'inngest';
import type { StoreContext } from '../chatkit/store';
import type { AgentRuntimeEvent } from './AgentRuntimeTypes';
import { PiAgentRuntimeDriver } from './PiAgentRuntimeDriver';
import type { RunExecutionBackend, RunExecutionInput } from './RunExecutionBackend';
import { scopedQueueId, type RunQueueScope } from './RunAuthContextRegistry';

export interface InlineRunExecutionBackendOptions {
  client?: Inngest;
  source?: string;
  baseUrl?: string;
  eventKey?: string;
  signingKey?: string;
  isDev?: boolean;
  runtimeDriver?: RunExecutionBackend;
  contextRecorder?: (context: StoreContext | undefined) => RunQueueScope | void | Promise<RunQueueScope | void>;
}

/** Streams explicit turns and shares the Inngest client with scheduled jobs. */
export class InlineRunExecutionBackend implements RunExecutionBackend {
  private readonly client: Inngest;
  protected readonly source: string;
  protected readonly runtimeDriver: RunExecutionBackend;
  protected readonly contextRecorder?: InlineRunExecutionBackendOptions['contextRecorder'];
  private readonly pendingRuns = new Map<string, AsyncPushQueue<AgentRuntimeEvent>>();

  public constructor(options: InlineRunExecutionBackendOptions = {}) {
    this.source = normalizeInngestSource(options.source ?? process.env.XPOD_INNGEST_SOURCE);
    const identitySuffix = this.source === 'production' ? '' : `-${this.source}`;
    this.client = options.client ?? new Inngest({
      id: `xpod-managed-agents${identitySuffix}`,
      baseUrl: options.baseUrl,
      eventKey: options.eventKey,
      signingKey: options.signingKey,
      isDev: options.isDev ?? true,
    });
    this.runtimeDriver = options.runtimeDriver ?? new PiAgentRuntimeDriver();
    this.contextRecorder = options.contextRecorder;
  }

  public getClient(): Inngest {
    return this.client;
  }

  public getSource(): string {
    return this.source;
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
    await (this.runtimeDriver as { close?: () => void | Promise<void> }).close?.();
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
