import { getLoggerFor } from 'global-logger-factory';
import type { StoreContext } from '../chatkit/store';
import type { AgentRuntimeEvent } from './AgentRuntimeTypes';
import type { RunExecutionBackend, RunExecutionInput, RunFinishedEventData } from './RunExecutionBackend';
import type { CloudRunSlots } from './CloudExecutionAdmission';

export interface CloudComputeMeterOptions {
  /** The verified account and Pod a Run's context acts for; `undefined` when it cannot be proven. */
  resolveScope(context: StoreContext): Promise<{ accountId: string; podId: string } | undefined>;
  slots: CloudRunSlots;
  /** Account and Pod scoped accumulation (`UsageRepository.incrementComputeUsage`). */
  record(accountId: string, podId: string, seconds: number): Promise<void>;
  now?(): number;
}

/**
 * Meter every Run this deployment executes on its own compute.
 *
 * It wraps the runtime that actually runs the Agent loop, so the measured time
 * is the Run's real execution span, from the first runtime step to its last
 * event, cancellation or failure. Seconds round up so a short Run is never
 * free. Only metering and the in-flight count live here: refusing work is the
 * hosted device's admission, and nothing is billed.
 */
export class CloudComputeMeter implements RunExecutionBackend {
  private readonly logger = getLoggerFor(this);
  private readonly now: () => number;

  public constructor(private readonly inner: RunExecutionBackend, private readonly options: CloudComputeMeterOptions) {
    this.now = options.now ?? Date.now;
  }

  public async *start(input: RunExecutionInput): AsyncIterable<AgentRuntimeEvent> {
    const scope = input.context ? await this.options.resolveScope(input.context).catch(() => undefined) : undefined;
    const release = scope ? this.options.slots.enter(scope.accountId) : undefined;
    const startedAt = this.now();
    try {
      yield* this.inner.start(input);
    } finally {
      release?.();
      if (scope) {
        const seconds = Math.max(1, Math.ceil((this.now() - startedAt) / 1000));
        await this.options.record(scope.accountId, scope.podId, seconds).catch((error: unknown) => {
          this.logger.warn(`Failed to record compute usage for Run ${input.runId}: ${String(error)}`);
        });
      }
    }
  }

  public async emitRunFinished(event: RunFinishedEventData, context?: StoreContext): Promise<void> {
    await this.inner.emitRunFinished?.(event, context);
  }

  public async emitRunCancel(runId: string): Promise<void> {
    await this.inner.emitRunCancel?.(runId);
  }

  /** The owning backend closes its runtime driver; forward it to the metered runtime. */
  public async close(): Promise<void> {
    await (this.inner as { close?: () => void | Promise<void> }).close?.();
  }
}
