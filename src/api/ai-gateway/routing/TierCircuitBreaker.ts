import type { ModelCircuitState, ModelGatewayModality } from '../../../edge/model-gateway/types';

export interface TierCircuitBreakerOptions {
  /** Consecutive retryable failures before tripping open (default: 3). */
  failureThreshold?: number;
  /** Initial cooldown in milliseconds after tripping open (default: 30_000). */
  baseCooldownMs?: number;
  /** Maximum exponential backoff cooldown in milliseconds (default: 300_000). */
  maxCooldownMs?: number;
  /** Injectable clock for deterministic tests. */
  now?: () => number;
}

export interface TierCircuitSnapshot {
  state: ModelCircuitState;
  failures: number;
  openUntil?: string;
}

interface CircuitEntry {
  state: ModelCircuitState;
  failures: number;
  consecutiveOpens: number;
  openUntilMs?: number;
  probeInFlight: boolean;
}

export const DEFAULT_CIRCUIT_FAILURE_THRESHOLD = 3;
export const DEFAULT_CIRCUIT_BASE_COOLDOWN_MS = 30_000;
export const DEFAULT_CIRCUIT_MAX_COOLDOWN_MS = 300_000;

/** Builds a scoped circuit key for a `(nodeId | credentialId, modality)` pair. */
export function tierCircuitKey(scopeId: string, modality: ModelGatewayModality): string {
  return `${scopeId}::${modality}`;
}

/**
 * Lightweight per-`(nodeId, modality)` circuit breaker with exponential backoff and a
 * single-probe `half-open` state. Client cancellations (`aborted: true`) never trip or
 * advance failure counters.
 */
export class TierCircuitBreaker {
  private readonly failureThreshold: number;
  private readonly baseCooldownMs: number;
  private readonly maxCooldownMs: number;
  private readonly now: () => number;
  private readonly entries = new Map<string, CircuitEntry>();

  public constructor(options: TierCircuitBreakerOptions = {}) {
    this.failureThreshold = Math.max(1, Math.floor(options.failureThreshold ?? DEFAULT_CIRCUIT_FAILURE_THRESHOLD));
    this.baseCooldownMs = Math.max(1, Math.floor(options.baseCooldownMs ?? DEFAULT_CIRCUIT_BASE_COOLDOWN_MS));
    this.maxCooldownMs = Math.max(this.baseCooldownMs, Math.floor(options.maxCooldownMs ?? DEFAULT_CIRCUIT_MAX_COOLDOWN_MS));
    this.now = options.now ?? (() => Date.now());
  }

  /**
   * Read-only availability check used during candidate planning so unexecuted candidates
   * (for example under `quality-first`) never consume a `half-open` probe slot.
   */
  public isAvailable(key: string): boolean {
    const entry = this.entries.get(key);
    if (!entry || entry.state === 'closed') {
      return true;
    }
    if (entry.state === 'open') {
      return entry.openUntilMs !== undefined && this.now() >= entry.openUntilMs;
    }
    return !entry.probeInFlight;
  }

  /**
   * Returns whether a request may attempt `key`. When a cooldown expires, transitions from
   * `open` to `half-open` and admits exactly one trial probe until `recordSuccess` or
   * `recordFailure` resolves it.
   */
  public canAttempt(key: string): boolean {
    const entry = this.entries.get(key);
    if (!entry || entry.state === 'closed') {
      return true;
    }
    const nowMs = this.now();
    if (entry.state === 'open') {
      if (entry.openUntilMs !== undefined && nowMs >= entry.openUntilMs) {
        entry.state = 'half-open';
        entry.probeInFlight = true;
        return true;
      }
      return false;
    }
    // half-open: permit at most one concurrent probe.
    if (!entry.probeInFlight) {
      entry.probeInFlight = true;
      return true;
    }
    return false;
  }

  public recordSuccess(key: string): void {
    const entry = this.entries.get(key);
    if (!entry) {
      return;
    }
    entry.state = 'closed';
    entry.failures = 0;
    entry.consecutiveOpens = 0;
    entry.openUntilMs = undefined;
    entry.probeInFlight = false;
  }

  public recordFailure(key: string, options: { aborted?: boolean } = {}): void {
    if (options.aborted) {
      // Client cancellation is never an upstream fault.
      const existing = this.entries.get(key);
      if (existing && existing.state === 'half-open') {
        existing.probeInFlight = false;
      }
      return;
    }
    const entry = this.getOrCreate(key);
    entry.failures += 1;
    if (entry.state === 'half-open' || entry.failures >= this.failureThreshold) {
      const delayMs = Math.min(
        this.maxCooldownMs,
        this.baseCooldownMs * (2 ** entry.consecutiveOpens),
      );
      entry.state = 'open';
      entry.openUntilMs = this.now() + delayMs;
      entry.consecutiveOpens += 1;
      entry.probeInFlight = false;
    }
  }

  /**
   * Releases an in-flight `half-open` probe slot without recording an upstream fault
   * (for example when the request failed fast with a client 400/401/403 error).
   */
  public releaseProbe(key: string): void {
    const entry = this.entries.get(key);
    if (entry && entry.state === 'half-open') {
      entry.probeInFlight = false;
    }
  }

  public snapshot(key: string): TierCircuitSnapshot {
    const entry = this.entries.get(key);
    if (!entry) {
      return { state: 'closed', failures: 0 };
    }
    return {
      state: entry.state,
      failures: entry.failures,
      ...(entry.openUntilMs !== undefined ? { openUntil: new Date(entry.openUntilMs).toISOString() } : {}),
    };
  }

  private getOrCreate(key: string): CircuitEntry {
    let entry = this.entries.get(key);
    if (!entry) {
      entry = {
        state: 'closed',
        failures: 0,
        consecutiveOpens: 0,
        probeInFlight: false,
      };
      this.entries.set(key, entry);
    }
    return entry;
  }
}
