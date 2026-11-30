import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';

export interface WorkloadIdentity {
  deployment: string;
  webId: string;
  credentialIri: string;
}

export interface InteractiveLease {
  signal: AbortSignal;
  release(): Promise<void>;
}

type Purpose = 'interactive' | 'index';
type Operation = 'enter' | 'renew' | 'release';
type LeaseResult = 'ready' | 'waiting' | 'denied';

export interface WorkloadLeaseStore {
  change(key: string, purpose: Purpose, token: string, operation: Operation, ttlMs: number): Promise<LeaseResult>;
}

export class WorkloadAdmissionUnavailable extends Error {
  public constructor() {
    super('Model workload coordination is unavailable');
    this.name = 'WorkloadAdmissionUnavailable';
  }
}

const leaseMs = 30_000;
const indexCancelPollMs = 200;
const foregroundWaitMs = 5_000;

/** Interactive reservations preempt index requests using the same upstream account. */
export class WorkloadAdmission {
  public constructor(private readonly store: WorkloadLeaseStore) {}

  public async enterInteractive(identity: WorkloadIdentity, signal?: AbortSignal): Promise<InteractiveLease> {
    signal?.throwIfAborted();
    const key = workloadKey(identity);
    const token = randomUUID();
    const start = Date.now();
    const change = (operation: Operation) => this.store.change(key, 'interactive', token, operation, leaseMs);
    try {
      let state = await change('enter');
      while (state === 'waiting' && Date.now() - start < foregroundWaitMs) {
        await sleep(indexCancelPollMs, undefined, { signal });
        state = await change('renew');
      }
      signal?.throwIfAborted();
      if (state !== 'ready') throw new WorkloadAdmissionUnavailable();
    } catch (error) {
      await change('release').catch(() => undefined);
      if (signal?.aborted) throw signal.reason;
      throw new WorkloadAdmissionUnavailable();
    }
    return keepLease(change, leaseMs / 3, signal);
  }

  public async runIndex<T>(
    identity: WorkloadIdentity,
    run: (signal: AbortSignal) => Promise<T>,
  ): Promise<{ value: T } | undefined> {
    const key = workloadKey(identity);
    const token = randomUUID();
    const change = (operation: Operation) => this.store.change(key, 'index', token, operation, leaseMs);
    const state = await change('enter').catch(() => 'denied' as const);
    if (state !== 'ready') return undefined;
    const lease = keepLease(change, indexCancelPollMs);
    try {
      return { value: await run(lease.signal) };
    } catch (error) {
      if (lease.signal.aborted) return undefined;
      throw error;
    } finally {
      await lease.release();
    }
  }
}

function keepLease(
  change: (operation: Operation) => Promise<LeaseResult>,
  interval: number,
  signal?: AbortSignal,
): InteractiveLease {
  const controller = new AbortController();
  let renewal: Promise<void> | undefined;
  const timer = setInterval(() => {
    if (renewal) return;
    renewal = change('renew').then((state) => {
      if (state === 'denied') controller.abort(new WorkloadAdmissionUnavailable());
    }, () => controller.abort(new WorkloadAdmissionUnavailable())).finally(() => { renewal = undefined; });
  }, interval);
  timer.unref();
  return {
    signal: signal ? AbortSignal.any([signal, controller.signal]) : controller.signal,
    release: async () => {
      clearInterval(timer);
      await renewal;
      await change('release').catch(() => undefined);
    },
  };
}

function workloadKey(input: WorkloadIdentity): string {
  // Existing affinity hashes use a process-local secret. A stable key is required
  // for a foreground request and a job running on different API replicas.
  return createHash('sha256').update(JSON.stringify([input.deployment, input.webId, input.credentialIri])).digest('hex');
}

interface LocalWorkloads {
  interactive: Map<string, number>;
  index?: { token: string; expires: number };
}

export class InMemoryWorkloadLeaseStore implements WorkloadLeaseStore {
  private readonly active = new Map<string, LocalWorkloads>();

  public async change(key: string, purpose: Purpose, token: string, operation: Operation, ttlMs: number): Promise<LeaseResult> {
    const state = this.active.get(key) ?? { interactive: new Map<string, number>() };
    const now = Date.now();
    for (const [id, expiry] of state.interactive) {
      if (expiry <= now) state.interactive.delete(id);
    }
    if (state.index && state.index.expires <= now) delete state.index;
    const result = purpose === 'interactive'
      ? this.changeInteractive(state, token, operation, now + ttlMs)
      : this.changeIndex(state, token, operation, now + ttlMs);
    if (state.interactive.size || state.index) this.active.set(key, state);
    else this.active.delete(key);
    return result;
  }

  private changeInteractive(state: LocalWorkloads, token: string, operation: Operation, expires: number): LeaseResult {
    if (operation === 'release') {
      state.interactive.delete(token);
      return 'ready';
    }
    if (operation === 'renew' && !state.interactive.has(token)) return 'denied';
    state.interactive.set(token, expires);
    return state.index ? 'waiting' : 'ready';
  }

  private changeIndex(state: LocalWorkloads, token: string, operation: Operation, expires: number): LeaseResult {
    if (operation === 'enter') {
      if (state.index || state.interactive.size) return 'denied';
      state.index = { token, expires };
      return 'ready';
    }
    if (state.index?.token !== token) return 'denied';
    if (operation === 'release') delete state.index;
    else {
      state.index.expires = expires;
      if (state.interactive.size) return 'denied';
    }
    return 'ready';
  }
}
