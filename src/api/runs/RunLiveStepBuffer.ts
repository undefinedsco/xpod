import type { RunStepRecordData } from './store';

export type RunLiveStepListener = (step: RunStepRecordData) => void;

export interface RunLiveStepBufferOptions {
  /** Maximum number of runs retained concurrently (active + completed within TTL). Defaults to 256. */
  maxRuns?: number;
  /** Maximum estimated bytes of steps retained per run before oldest text deltas are dropped. Defaults to 2 MiB. */
  maxBytesPerRun?: number;
  /** How long completed run buffers remain readable after `markCompleted` (ms). Defaults to 30_000ms. */
  completedTtlMs?: number;
  /** Optional clock override for deterministic tests. */
  now?: () => number;
}

interface BufferedRunEntry {
  ownerId?: string;
  active: boolean;
  completedAt?: number;
  bytes: number;
  steps: RunStepRecordData[];
}

const DEFAULT_MAX_RUNS = 256;
const DEFAULT_MAX_BYTES_PER_RUN = 2 * 1024 * 1024;
const DEFAULT_COMPLETED_TTL_MS = 30_000;

export function resolveRunOwnerId(context: unknown): string | undefined {
  if (!context || typeof context !== 'object') {
    return undefined;
  }
  const candidate = context as { auth?: { type?: unknown; webId?: unknown }; userId?: unknown };
  if (candidate.auth?.type === 'solid' && typeof candidate.auth.webId === 'string') {
    return candidate.auth.webId;
  }
  return typeof candidate.userId === 'string' ? candidate.userId : undefined;
}

function estimateStepBytes(step: RunStepRecordData): number {
  let bytes = 64 + step.id.length + step.runId.length + step.run.length + step.type.length;
  if (step.message) {
    bytes += Buffer.byteLength(step.message, 'utf8');
  }
  if (step.data !== undefined) {
    try {
      bytes += Buffer.byteLength(JSON.stringify(step.data), 'utf8');
    } catch {
      bytes += 128;
    }
  }
  return bytes;
}

function cloneStep(step: RunStepRecordData): RunStepRecordData {
  return step.data ? { ...step, data: { ...step.data } } : { ...step };
}

/**
 * Bounded in-memory hot buffer for live in-flight Run steps.
 *
 * Keeps high-frequency streaming `TEXT_DELTA` chunks off the Pod until a
 * durable state transition or terminal commit writes one consolidated step.
 * Completed entries linger briefly (`completedTtlMs`) so polling APIs shift
 * seamlessly from hot memory to persisted Pod storage without flicker.
 */
export class RunLiveStepBuffer {
  private readonly maxRuns: number;
  private readonly maxBytesPerRun: number;
  private readonly completedTtlMs: number;
  private readonly now: () => number;
  private readonly entries = new Map<string, BufferedRunEntry>();
  private readonly listeners = new Map<string, Set<RunLiveStepListener>>();

  public constructor(options: RunLiveStepBufferOptions = {}) {
    this.maxRuns = Math.max(1, Math.floor(options.maxRuns ?? DEFAULT_MAX_RUNS));
    this.maxBytesPerRun = Math.max(1024, Math.floor(options.maxBytesPerRun ?? DEFAULT_MAX_BYTES_PER_RUN));
    this.completedTtlMs = Math.max(0, Math.floor(options.completedTtlMs ?? DEFAULT_COMPLETED_TTL_MS));
    this.now = options.now ?? (() => Date.now());
  }

  public start(runId: string, options?: { ownerId?: string; baseSteps?: RunStepRecordData[] }): void {
    this.pruneExpired();
    const existing = this.entries.get(runId);
    if (existing) {
      this.entries.delete(runId);
    }
    const entry: BufferedRunEntry = {
      ownerId: options?.ownerId ?? existing?.ownerId,
      active: true,
      completedAt: undefined,
      bytes: 0,
      steps: [],
    };
    if (options?.baseSteps?.length) {
      for (const step of options.baseSteps) {
        this.pushStep(entry, step);
      }
    } else if (existing?.steps.length) {
      for (const step of existing.steps) {
        this.pushStep(entry, step);
      }
    }
    this.entries.set(runId, entry);
    this.evictIfNeeded();
  }

  public append(runId: string, step: RunStepRecordData, ownerId?: string): void {
    this.pruneExpired();
    let entry = this.entries.get(runId);
    if (!entry) {
      entry = {
        ownerId,
        active: true,
        completedAt: undefined,
        bytes: 0,
        steps: [],
      };
      this.entries.set(runId, entry);
      this.evictIfNeeded();
    } else {
      if (ownerId && !entry.ownerId) {
        entry.ownerId = ownerId;
      }
      // Refresh recency in Map iteration order
      this.entries.delete(runId);
      this.entries.set(runId, entry);
    }
    this.pushStep(entry, step);
    this.notifyListeners(runId, step);
  }

  /**
   * Subscribe to live steps appended to `runId` (e.g. direct P2P stream bridge).
   * Returns an idempotent unsubscribe callback.
   */
  public subscribe(runId: string, listener: RunLiveStepListener): () => void {
    let set = this.listeners.get(runId);
    if (!set) {
      set = new Set();
      this.listeners.set(runId, set);
    }
    set.add(listener);
    return () => {
      const current = this.listeners.get(runId);
      if (!current) {
        return;
      }
      current.delete(listener);
      if (current.size === 0) {
        this.listeners.delete(runId);
      }
    };
  }

  /**
   * Replace live un-persisted `TEXT_DELTA` chunks with the consolidated step
   * written to the Pod at a durable boundary, preserving exact step order.
   */
  public consolidateTextDelta(runId: string, consolidatedStep: RunStepRecordData, textDeltaType: string): void {
    const entry = this.entries.get(runId);
    if (!entry) {
      return;
    }
    const retained: RunStepRecordData[] = [];
    let bytes = 0;
    let replaced = false;
    for (const step of entry.steps) {
      if (step.type === textDeltaType && step.data?.liveBufferOnly === true) {
        if (!replaced) {
          const clean = cloneStep(consolidatedStep);
          retained.push(clean);
          bytes += estimateStepBytes(clean);
          replaced = true;
        }
        continue;
      }
      retained.push(step);
      bytes += estimateStepBytes(step);
    }
    if (!replaced) {
      const clean = cloneStep(consolidatedStep);
      retained.push(clean);
      bytes += estimateStepBytes(clean);
    }
    entry.steps = retained;
    entry.bytes = bytes;
    this.enforceEntryBytes(entry);
  }

  /**
   * Return hot buffered steps for `runId` if present (and not expired).
   * When an entry records an `ownerId`, callers must present the matching `ownerId`.
   */
  public get(runId: string, ownerId?: string): RunStepRecordData[] | undefined {
    this.pruneExpired();
    const entry = this.entries.get(runId);
    if (!entry) {
      return undefined;
    }
    if (entry.ownerId !== undefined && entry.ownerId !== ownerId) {
      return undefined;
    }
    // Refresh recency
    this.entries.delete(runId);
    this.entries.set(runId, entry);
    return entry.steps.map(cloneStep);
  }

  public isActive(runId: string): boolean {
    this.pruneExpired();
    return this.entries.get(runId)?.active === true;
  }

  public markCompleted(runId: string): void {
    const entry = this.entries.get(runId);
    if (!entry) {
      return;
    }
    entry.active = false;
    entry.completedAt = this.now();
    if (this.completedTtlMs === 0) {
      this.entries.delete(runId);
    }
  }

  public clear(runId: string): void {
    this.entries.delete(runId);
  }

  public get size(): number {
    this.pruneExpired();
    return this.entries.size;
  }

  private pushStep(entry: BufferedRunEntry, step: RunStepRecordData): void {
    const cloned = cloneStep(step);
    entry.steps.push(cloned);
    entry.bytes += estimateStepBytes(cloned);
    this.enforceEntryBytes(entry);
  }

  private notifyListeners(runId: string, step: RunStepRecordData): void {
    const set = this.listeners.get(runId);
    if (!set || set.size === 0) {
      return;
    }
    for (const listener of set) {
      try {
        listener(cloneStep(step));
      } catch {
        // Subscriber errors must never disrupt the live run or other listeners.
      }
    }
  }

  private enforceEntryBytes(entry: BufferedRunEntry): void {
    while (entry.bytes > this.maxBytesPerRun && entry.steps.length > 1) {
      // Prefer dropping oldest live-only delta steps before dropping durable lifecycle steps.
      const dropIndex = entry.steps.findIndex((step) => step.data?.liveBufferOnly === true);
      const index = dropIndex >= 0 ? dropIndex : 0;
      const [removed] = entry.steps.splice(index, 1);
      entry.bytes = Math.max(0, entry.bytes - estimateStepBytes(removed));
    }
  }

  private pruneExpired(): void {
    if (this.entries.size === 0) {
      return;
    }
    const cutoff = this.now() - this.completedTtlMs;
    for (const [runId, entry] of this.entries) {
      if (!entry.active && entry.completedAt !== undefined && entry.completedAt <= cutoff) {
        this.entries.delete(runId);
      }
    }
  }

  private evictIfNeeded(): void {
    while (this.entries.size > this.maxRuns) {
      // Evict oldest completed entry first; fall back to oldest active entry if all are active.
      let evictKey: string | undefined;
      for (const [runId, entry] of this.entries) {
        if (!entry.active) {
          evictKey = runId;
          break;
        }
      }
      if (evictKey === undefined) {
        evictKey = this.entries.keys().next().value;
      }
      if (evictKey === undefined) {
        break;
      }
      this.entries.delete(evictKey);
    }
  }
}
