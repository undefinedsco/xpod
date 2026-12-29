import {
  supervisorInstance,
  type SupervisorControlInput,
  type SupervisorControlResult,
  type SupervisorFence,
} from './SuperAgentControl';
import type { RunRecordData } from './store';

export interface RunControllerHeartbeatStore<TContext> {
  applySuperAgentControl?(input: SupervisorControlInput, context: TContext): Promise<SupervisorControlResult>;
}

/** No autonomous schedule or claim authority: the live execution invokes this after its atomic Run renewal. */
export class RunControllerHeartbeat<TContext> {
  private readonly instanceId: string;
  private fence?: SupervisorFence;
  private stopped = false;
  private active = false;
  private needsRead = true;
  private readonly cancelled = new AbortController();

  public constructor(private readonly input: {
    runId: string;
    leaseOwner: string;
    taskId: string;
    threadId: string;
    context: TContext;
    isLive(): boolean;
    control(input: SupervisorControlInput, context: TContext): Promise<SupervisorControlResult>;
  }) {
    this.instanceId = supervisorInstance(input.runId);
  }

  public stop(): void {
    this.stopped = true;
    this.cancelled.abort();
  }

  public async afterRunLeaseRenewal(renewed: RunRecordData): Promise<void> {
    if (this.active || this.stopped || !this.input.isLive()) return;
    if (!this.hasLiveRunLease(renewed)) { this.stop(); return; }
    this.active = true;
    // The store has no transport cancellation contract. Stop waiting promptly,
    // and permanently retire this hook on timeout so unfinished writes cannot overlap.
    const timeout = setTimeout(() => this.stop(), 20_000);
    timeout.unref?.();
    let onAbort!: () => void;
    const cancelled = new Promise<void>(resolve => { onAbort = resolve; });
    this.cancelled.signal.addEventListener('abort', onAbort, { once: true });
    try {
      await Promise.race([this.renew(renewed), cancelled]);
    } finally {
      clearTimeout(timeout);
      this.cancelled.signal.removeEventListener('abort', onAbort);
      this.active = false;
    }
  }

  private async renew(renewed: RunRecordData): Promise<void> {
    const scope = { taskId: this.input.taskId, threadId: this.input.threadId };
    const read = async (): Promise<boolean> => {
      const observed = await this.input.control({ ...scope, operation: { type: 'read' } }, this.input.context);
      if (this.stopped || !this.input.isLive()) return false;
      if (observed.status !== 'current') { this.stop(); return false; }
      if (!this.fence) {
        // A live Run may explicitly claim later; this hook never claims for it.
        if (!observed.current || observed.current.instanceId !== this.instanceId) return false;
        this.fence = { ...observed.current };
      }
      if (!this.isCurrentLease(observed)) { this.stop(); return false; }
      this.needsRead = false;
      return true;
    };
    if (this.needsRead && !await read()) return;
    if (this.stopped || !this.input.isLive() || !this.fence) return;
    if (!this.hasLiveRunLease(renewed)) { this.stop(); return; }
    let result: SupervisorControlResult;
    try {
      result = await this.input.control({
        ...scope, operation: { type: 'renew', from: { ...this.fence } },
      }, this.input.context);
    } catch {
      if (this.stopped || !this.input.isLive()) return;
      // A missing write response permits one read, never an immediate replay.
      // If confirmation fails, the next tick must read before any new renewal.
      this.needsRead = true;
      await read();
      return;
    }
    if (this.stopped || !this.input.isLive()) return;
    if (!this.isCurrentLease(result)) this.stop();
  }

  private hasLiveRunLease(renewed: RunRecordData): boolean {
    return renewed.id === this.input.runId && renewed.status === 'running' &&
      renewed.leaseOwner === this.input.leaseOwner && renewed.cancelRequestedAt === undefined &&
      typeof renewed.leaseExpiresAt === 'number' && Number.isFinite(renewed.leaseExpiresAt) &&
      renewed.leaseExpiresAt * 1000 > Date.now();
  }

  private isCurrentLease(result: SupervisorControlResult): boolean {
    return result.status === 'current' && result.current?.instanceId === this.instanceId &&
      Number.isSafeInteger(result.current.generation) && result.current.generation > 0 &&
      result.current.generation === this.fence?.generation &&
      typeof result.leaseExpiresAt === 'string' && Date.parse(result.leaseExpiresAt) > Date.now();
  }
}
