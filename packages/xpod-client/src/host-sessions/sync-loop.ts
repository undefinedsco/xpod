import { createHash } from 'node:crypto';
import { watch as fsWatch, type FSWatcher } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import {
  createDefaultContinuationRegistry,
  resolveEffectiveHostSessionCapabilities,
  type HostHarnessContinuationRegistry,
  type HostSessionCapabilities,
} from './continue.js';
import { redactSecrets } from './redaction.js';
import { createDefaultScannerRegistry, type HostHarnessScannerRegistry } from './registry.js';
import type {
  HostHarnessKeepSessionRef,
  HostHarnessSessionSummary,
  HostHarnessSyncBatch,
  HostHarnessSyncCapability,
} from './types.js';
import { sendHostSessionRequest, type HostSessionWorkerAuth } from './worker.js';

export const HOST_SESSIONS_SYNC_PATH = '/api/host-sessions/sync';
export const DEFAULT_HOST_SESSION_SYNC_INTERVAL_MS = 30_000;
export const DEFAULT_HOST_SESSION_SYNC_LIMIT = 50;
export const DEFAULT_HOST_SESSION_SYNC_BATCH_SIZE = 5;
export const MAX_HOST_SESSION_SYNC_BATCH_SIZE = 20;
export const DEFAULT_HOST_SESSION_SYNC_MAX_MESSAGES = 20;
export const DEFAULT_HOST_SESSION_SYNC_TIMEOUT_MS = 90_000;
export const DEFAULT_HOST_SESSION_SYNC_BACKOFF_BASE_MS = 5_000;
export const DEFAULT_HOST_SESSION_SYNC_BACKOFF_MAX_MS = 120_000;
export const DEFAULT_HOST_SESSION_WATCH_DEBOUNCE_MS = 750;
export const DEFAULT_HOST_HARNESS_MODELS_REFRESH_MS = 60_000;
export const DEFAULT_HOST_SESSION_FULL_RESYNC_INTERVAL_MS = 10 * 60_000;

export interface HostSessionSyncCycleResult {
  scanned: number;
  skippedUnchanged: number;
  uploaded: number;
  httpCalled: boolean;
  unsupported404?: boolean;
  error?: string;
}

export interface HostSessionSyncLoopStats {
  cycles: number;
  scanned: number;
  skippedUnchanged: number;
  uploaded: number;
  httpCalls: number;
  errors: number;
  unsupported404: boolean;
}

export interface HostSessionSyncLoopOptions {
  gatewayUrl: string;
  deviceId: string;
  hostId?: string;
  hostName?: string;
  auth?: HostSessionWorkerAuth;
  getAuthHeaders?: () => Promise<Record<string, string>>;
  registry?: HostHarnessScannerRegistry;
  continuationRegistry?: HostHarnessContinuationRegistry;
  homeDir?: string;
  cwd?: string;
  harnessIds?: string[];
  limit?: number;
  batchSize?: number;
  /** Defaults to `false` (metadata-only catalog sync; zero background message body uploads). */
  withMessages?: boolean;
  maxMessages?: number;
  intervalMs?: number;
  /** Interval for periodic metadata-only full catalog resyncs (defaults to 10 minutes; 0 disables). */
  fullResyncIntervalMs?: number;
  /** Optional `fs.watch` debounce trigger on active harness session roots (gracefully falls back to timer). */
  watch?: boolean;
  watchRoots?: readonly string[];
  watchDebounceMs?: number;
  watchImpl?: (dir: string, options: { recursive?: boolean }, listener: () => void) => Pick<FSWatcher, 'close'>;
  /** Optional external wake callback registration for immediate best-effort rescans (e.g. after creating a session). */
  registerWakeTrigger?: (wake: () => void) => void;
  timeoutMs?: number;
  backoffBaseMs?: number;
  backoffMaxMs?: number;
  once?: boolean;
  maxCycles?: number;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
  sleepImpl?: (ms: number, signal?: AbortSignal) => Promise<void>;
  nowImpl?: () => Date;
  hostnameImpl?: () => string;
  fingerprints?: Map<string, string>;
  onLog?: (message: string) => void;
  onCycle?: (cycle: HostSessionSyncCycleResult) => void;
}

function normalizeOrigin(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/u, '');
  return new URL(trimmed).origin;
}

function safeUsername(): string {
  try {
    return os.userInfo().username;
  } catch {
    return process.env.USER ?? process.env.USERNAME ?? 'host';
  }
}

function deriveHostIdForSync(hostname: string): string {
  const normalizedHost = hostname.trim().toLowerCase() || 'localhost';
  const normalizedUser = safeUsername().trim().toLowerCase();
  const digest = createHash('sha256')
    .update(`${normalizedHost}:${normalizedUser}`)
    .digest('hex')
    .slice(0, 16);
  return `host_${digest}`;
}

export function sessionSyncFingerprint(
  session: Pick<HostHarnessSessionSummary, 'nativeSessionId' | 'updatedAt' | 'messageCount'> & {
    title?: string;
    canMigrate?: boolean;
    canContinueWhileActive?: boolean;
    canQueueUntilIdle?: boolean;
  },
): string {
  const base = `${session.nativeSessionId}\0${session.updatedAt}\0${session.messageCount}\0${session.title ?? ''}`;
  const withActive = typeof session.canContinueWhileActive === 'boolean'
    ? `${base}\0${session.canContinueWhileActive ? '1' : '0'}`
    : base;
  const withQueue = typeof session.canQueueUntilIdle === 'boolean'
    ? `${withActive}\0q${session.canQueueUntilIdle ? '1' : '0'}`
    : withActive;
  return typeof session.canMigrate === 'boolean'
    ? `${withQueue}\0m${session.canMigrate ? '1' : '0'}`
    : withQueue;
}

export function sessionSyncFingerprintKey(
  session: Pick<HostHarnessSessionSummary, 'harnessId' | 'nativeSessionId'>,
): string {
  return `${session.harnessId}:${session.nativeSessionId}`;
}

export function normalizeHostSessionSyncBatchSize(value?: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return DEFAULT_HOST_SESSION_SYNC_BATCH_SIZE;
  }
  return Math.min(MAX_HOST_SESSION_SYNC_BATCH_SIZE, Math.max(1, Math.floor(value)));
}

export function chunkHostSessions<T>(items: readonly T[], batchSize: number): T[][] {
  const size = normalizeHostSessionSyncBatchSize(batchSize);
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    chunks.push(items.slice(i, i + size));
  }
  return chunks;
}

export function buildHostSessionSyncPayload(params: {
  deviceId: string;
  hostId?: string;
  hostName?: string;
  syncedAt?: string;
  hostname?: string;
  pruneMissing?: boolean;
  scannedHarnesses?: string[];
  keepSessions?: HostHarnessKeepSessionRef[];
  harnesses?: HostHarnessSyncCapability[];
  sessions: HostHarnessSessionSummary[];
}): HostHarnessSyncBatch {
  const hostname = params.hostname?.trim() || os.hostname() || 'localhost';
  const hostId = params.hostId?.trim() || deriveHostIdForSync(hostname);
  const hostName = params.hostName?.trim() || hostname;
  const deviceId = params.deviceId.trim() || hostId;
  const syncedAt = params.syncedAt?.trim() || new Date().toISOString();
  return {
    hostId,
    hostName,
    deviceId,
    syncedAt,
    ...(params.pruneMissing ? { pruneMissing: true } : {}),
    ...(params.scannedHarnesses && params.scannedHarnesses.length > 0 ? { scannedHarnesses: params.scannedHarnesses } : {}),
    ...(params.keepSessions && params.keepSessions.length > 0 ? { keepSessions: params.keepSessions } : {}),
    ...(params.harnesses && params.harnesses.length > 0 ? { harnesses: params.harnesses } : {}),
    sessions: params.sessions,
  };
}

async function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0 || signal?.aborted) return;
  try {
    await delay(ms, undefined, signal ? { signal } : undefined);
  } catch {
    // AbortError terminates wait cleanly.
  }
}

export function defaultHostSessionWatchRoots(homeDir = os.homedir()): string[] {
  return [
    path.join(homeDir, '.claude', 'projects'),
    path.join(homeDir, '.codex', 'sessions'),
    path.join(homeDir, '.gemini', 'antigravity-cli', 'brain'),
    path.join(homeDir, '.gemini', 'antigravity', 'brain'),
    path.join(homeDir, '.pi', 'agent', 'sessions'),
    path.join(homeDir, '.local', 'share', 'opencode', 'storage'),
  ];
}

export interface DebouncedWatchController {
  waitForNext(ms: number, signal?: AbortSignal): Promise<void>;
  close(): void;
}

export function createHostSessionWatchTrigger(options: {
  roots: readonly string[];
  debounceMs?: number;
  watchImpl?: (dir: string, opts: { recursive?: boolean }, listener: () => void) => Pick<FSWatcher, 'close'>;
}): DebouncedWatchController {
  const debounceMs = Math.min(1_000, Math.max(500, Math.floor(options.debounceMs ?? DEFAULT_HOST_SESSION_WATCH_DEBOUNCE_MS)));
  const watchFn = options.watchImpl ?? ((dir, opts, listener) => fsWatch(dir, opts, listener));
  const watchers: Array<Pick<FSWatcher, 'close'>> = [];
  let debounceTimer: ReturnType<typeof setTimeout> | undefined;
  let dirty = false;
  let wakeWaiter: (() => void) | undefined;

  const scheduleWake = () => {
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      debounceTimer = undefined;
      dirty = true;
      const wake = wakeWaiter;
      wakeWaiter = undefined;
      wake?.();
    }, debounceMs);
    debounceTimer.unref?.();
  };

  for (const dir of options.roots) {
    try {
      watchers.push(watchFn(dir, { recursive: true }, scheduleWake));
    } catch {
      // Missing dir or unsupported recursive fs.watch: gracefully fall back to timer.
    }
  }

  return {
    async waitForNext(ms: number, signal?: AbortSignal): Promise<void> {
      if (signal?.aborted) return;
      if (dirty) {
        dirty = false;
        return;
      }
      if (watchers.length === 0) {
        await defaultSleep(ms, signal);
        return;
      }
      await new Promise<void>((resolve) => {
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          if (onAbort && signal) signal.removeEventListener('abort', onAbort);
          if (wakeWaiter === finish) wakeWaiter = undefined;
          dirty = false;
          resolve();
        };
        const timer = setTimeout(finish, Math.max(0, ms));
        timer.unref?.();
        const onAbort = signal ? () => finish() : undefined;
        if (onAbort && signal) signal.addEventListener('abort', onAbort, { once: true });
        wakeWaiter = finish;
      });
    },
    close(): void {
      if (debounceTimer) {
        clearTimeout(debounceTimer);
        debounceTimer = undefined;
      }
      const wake = wakeWaiter;
      wakeWaiter = undefined;
      wake?.();
      for (const watcher of watchers) {
        try {
          watcher.close();
        } catch {
          // Ignore close errors during shutdown.
        }
      }
      watchers.length = 0;
    },
  };
}

function combineSignals(parent: AbortSignal | undefined, timeoutMs: number): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs);
  if (!parent) return timeout;
  return AbortSignal.any([parent, timeout]);
}

/**
 * Periodic background loop that scans local host-harness sessions and syncs
 * only changed sessions (by `(nativeSessionId, updatedAt, messageCount, title)`
 * fingerprint) to `POST /api/host-sessions/sync`.
 *
 * When no sessions changed since the last successful upload, sends zero HTTP
 * requests.
 */
export async function runHostSessionSyncLoop(
  options: HostSessionSyncLoopOptions,
): Promise<HostSessionSyncLoopStats> {
  const origin = normalizeOrigin(options.gatewayUrl);
  const deviceId = options.deviceId.trim();
  if (!deviceId) {
    throw new Error('deviceId is required for host session sync loop');
  }

  const registry = options.registry ?? createDefaultScannerRegistry();
  const continuationRegistry = options.continuationRegistry ?? createDefaultContinuationRegistry();
  const fetchImpl = options.fetchImpl ?? fetch;
  const sleepImpl = options.sleepImpl ?? defaultSleep;
  const nowImpl = options.nowImpl ?? (() => new Date());
  const hostnameImpl = options.hostnameImpl ?? os.hostname;
  const fingerprints = options.fingerprints ?? new Map<string, string>();
  const intervalMs = Math.max(0, Math.floor(options.intervalMs ?? DEFAULT_HOST_SESSION_SYNC_INTERVAL_MS));
  const fullResyncIntervalMs = Math.max(0, Math.floor(options.fullResyncIntervalMs ?? DEFAULT_HOST_SESSION_FULL_RESYNC_INTERVAL_MS));
  const timeoutMs = Math.max(1_000, Math.floor(options.timeoutMs ?? DEFAULT_HOST_SESSION_SYNC_TIMEOUT_MS));
  const limit = Math.min(100, Math.max(1, Math.floor(options.limit ?? DEFAULT_HOST_SESSION_SYNC_LIMIT)));
  const batchSize = normalizeHostSessionSyncBatchSize(options.batchSize);
  const maxMessages = Math.min(50, Math.max(1, Math.floor(options.maxMessages ?? DEFAULT_HOST_SESSION_SYNC_MAX_MESSAGES)));
  const withMessages = options.withMessages === true;
  const backoffBaseMs = Math.max(1, Math.floor(options.backoffBaseMs ?? DEFAULT_HOST_SESSION_SYNC_BACKOFF_BASE_MS));
  const backoffMaxMs = Math.max(backoffBaseMs, Math.floor(options.backoffMaxMs ?? DEFAULT_HOST_SESSION_SYNC_BACKOFF_MAX_MS));
  const watchTrigger = options.watch && !options.sleepImpl && !options.once
    ? createHostSessionWatchTrigger({
      roots: options.watchRoots ?? defaultHostSessionWatchRoots(options.homeDir),
      debounceMs: options.watchDebounceMs,
      watchImpl: options.watchImpl,
    })
    : undefined;
  let externalDirty = false;
  let externalWake: (() => void) | undefined;
  const triggerExternalWake = (): void => {
    externalDirty = true;
    const wake = externalWake;
    externalWake = undefined;
    wake?.();
  };
  options.registerWakeTrigger?.(triggerExternalWake);

  const syncUrl = `${origin}${HOST_SESSIONS_SYNC_PATH}`;
  const stats: HostSessionSyncLoopStats = {
    cycles: 0,
    scanned: 0,
    skippedUnchanged: 0,
    uploaded: 0,
    httpCalls: 0,
    errors: 0,
    unsupported404: false,
  };

  let backoffMs = backoffBaseMs;
  let logged404 = false;
  let cachedHarnesses: HostHarnessSyncCapability[] = [];
  let cachedHarnessesExpiresAt = 0;
  let lastSyncedHarnessesFingerprint = '';
  let lastFullResyncAtMs: number | undefined;
  let fullResyncInProgress = false;
  let lastCatalogEpoch: string | undefined;
  let pendingEpochResync = false;

  const harnessFilter = options.harnessIds && options.harnessIds.length > 0
    ? new Set(options.harnessIds.map((id) => id.trim().toLowerCase()).filter(Boolean))
    : undefined;

  const resolveHarnesses = async (nowMs: number): Promise<HostHarnessSyncCapability[]> => {
    if (cachedHarnessesExpiresAt > nowMs) {
      return cachedHarnesses;
    }
    const adapters = continuationRegistry.list().filter(
      (adapter) => !harnessFilter || harnessFilter.has(adapter.harnessId.toLowerCase()),
    );
    const resolved = await Promise.all(
      adapters.map(async (adapter): Promise<HostHarnessSyncCapability> => {
        let models: HostHarnessSyncCapability['models'];
        if (adapter.discoverModels) {
          try {
            const discovered = await adapter.discoverModels();
            if (Array.isArray(discovered) && discovered.length > 0) {
              models = discovered;
            }
          } catch {
            models = undefined;
          }
        }
        return {
          harnessId: adapter.harnessId,
          harnessName: adapter.displayName ?? adapter.harnessId,
          supportsCreate: adapter.supportsCreate === true,
          ...(models ? { models } : {}),
        };
      }),
    );
    cachedHarnesses = resolved;
    cachedHarnessesExpiresAt = nowMs + DEFAULT_HOST_HARNESS_MODELS_REFRESH_MS;
    return resolved;
  };

  try {
  while (!options.signal?.aborted) {
    stats.cycles += 1;
    let nextWaitMs = intervalMs;
    let httpCalled = false;
    let scannedCount = 0;
    let skippedUnchanged = 0;
    let cycleUploaded = 0;

    try {
      const cycleNowMs = nowImpl().getTime();
      const periodicFullResyncDue = fullResyncIntervalMs > 0
        && lastFullResyncAtMs !== undefined
        && !fullResyncInProgress
        && cycleNowMs - lastFullResyncAtMs >= fullResyncIntervalMs;
      if (periodicFullResyncDue) {
        fingerprints.clear();
        lastSyncedHarnessesFingerprint = '';
        fullResyncInProgress = true;
      }

      let scanned: HostHarnessSessionSummary[];
      let completeHarnesses: string[] = [];
      if (typeof registry.scanWithReport === 'function') {
        const report = await registry.scanWithReport({
          homeDir: options.homeDir,
          cwd: options.cwd,
          limit,
          withMessages,
          maxMessages,
          harnessIds: options.harnessIds,
        });
        scanned = report.sessions;
        completeHarnesses = [...new Set(report.completeHarnesses.map((id) => id.trim().toLowerCase()).filter(Boolean))];
      } else {
        scanned = await registry.scan({
          homeDir: options.homeDir,
          cwd: options.cwd,
          limit,
          withMessages,
          maxMessages,
          harnessIds: options.harnessIds,
        });
      }

      if (options.signal?.aborted) break;

      const capabilityCache = new Map<string, Promise<HostSessionCapabilities>>();
      const resolveSessionCapabilities = async (session: HostHarnessSessionSummary): Promise<HostSessionCapabilities | undefined> => {
        const adapter = continuationRegistry.get(session.harnessId);
        if (!adapter || (!adapter.resolveCapabilities && !adapter.probeRuntimeCapabilities)) {
          return undefined;
        }
        const cacheKey = `${session.harnessId}\0${session.sourcePath ?? ''}`;
        let pending = capabilityCache.get(cacheKey);
        if (!pending) {
          pending = resolveEffectiveHostSessionCapabilities(adapter, { sourcePath: session.sourcePath });
          capabilityCache.set(cacheKey, pending);
        }
        return pending;
      };

      const enriched: HostHarnessSessionSummary[] = await Promise.all(
        scanned.map(async (session) => {
          const caps = await resolveSessionCapabilities(session);
          const extra: Partial<HostHarnessSessionSummary> = {};
          if (typeof caps?.canContinueWhileActive === 'boolean') {
            extra.canContinueWhileActive = caps.canContinueWhileActive;
          }
          if (typeof caps?.canQueueUntilIdle === 'boolean') {
            extra.canQueueUntilIdle = caps.canQueueUntilIdle;
          }
          if (typeof caps?.canMigrate === 'boolean') {
            extra.canMigrate = caps.canMigrate;
          }
          return Object.keys(extra).length > 0 ? { ...session, ...extra } : session;
        }),
      );

      scannedCount = enriched.length;
      stats.scanned += scannedCount;
      const changed: HostHarnessSessionSummary[] = [];

      for (const session of enriched) {
        const key = sessionSyncFingerprintKey(session);
        const fp = sessionSyncFingerprint(session);
        if (fingerprints.get(key) === fp) {
          skippedUnchanged += 1;
          continue;
        }
        changed.push(session);
      }
      stats.skippedUnchanged += skippedUnchanged;

      const harnesses = await resolveHarnesses(cycleNowMs);
      const harnessesFingerprint = JSON.stringify(harnesses);
      const hasDiscoveredModels = harnesses.some((h) => (h.models?.length ?? 0) > 0);
      const harnessesChanged = hasDiscoveredModels && harnessesFingerprint !== lastSyncedHarnessesFingerprint;

      const isFullResync = lastFullResyncAtMs === undefined || fullResyncInProgress;
      const scannedHarnesses = completeHarnesses;
      const shouldEmptyPrune = isFullResync && scannedCount === 0 && scannedHarnesses.length > 0;

      if (changed.length === 0 && !harnessesChanged && !shouldEmptyPrune) {
        if (lastFullResyncAtMs === undefined || fullResyncInProgress) {
          lastFullResyncAtMs = cycleNowMs;
          fullResyncInProgress = false;
        }
        backoffMs = backoffBaseMs;
        options.onCycle?.({
          scanned: scannedCount,
          skippedUnchanged,
          uploaded: 0,
          httpCalled: false,
        });
      } else {
        const hostname = hostnameImpl();
        const chunks = changed.length > 0 ? chunkHostSessions(changed, batchSize) : [[]];
        const shouldPruneOnFinalChunk = isFullResync
          && changed.length === scannedCount
          && scannedHarnesses.length > 0;
        const keepSessions: HostHarnessKeepSessionRef[] | undefined = shouldPruneOnFinalChunk
          ? enriched.map((session) => ({
            harnessId: session.harnessId.trim().toLowerCase(),
            nativeSessionId: session.nativeSessionId.trim(),
          }))
          : undefined;
        let cycleError: string | undefined;
        let cycleUnsupported404 = false;
        let epochResyncTriggered = false;

        for (let chunkIndex = 0; chunkIndex < chunks.length; chunkIndex += 1) {
          const chunk = chunks[chunkIndex]!;
          if (options.signal?.aborted) break;
          const isFinalChunk = chunkIndex === chunks.length - 1;
          const attachPrune = shouldPruneOnFinalChunk && isFinalChunk && !cycleError && !cycleUnsupported404;
          const payload = buildHostSessionSyncPayload({
            deviceId,
            hostId: options.hostId,
            hostName: options.hostName,
            hostname,
            syncedAt: nowImpl().toISOString(),
            ...(attachPrune
              ? {
                pruneMissing: true,
                scannedHarnesses,
                ...(keepSessions && keepSessions.length > 0 ? { keepSessions } : {}),
              }
              : {}),
            ...(chunkIndex === 0 && harnesses.length > 0 ? { harnesses } : {}),
            sessions: chunk,
          });

          stats.httpCalls += 1;
          httpCalled = true;
          const response = await sendHostSessionRequest(
            fetchImpl,
            syncUrl,
            options.auth,
            options.getAuthHeaders,
            deviceId,
            {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify(payload),
              signal: combineSignals(options.signal, timeoutMs),
            },
          );

          if (response.status === 404) {
            stats.unsupported404 = true;
            cycleUnsupported404 = true;
            if (!logged404) {
              logged404 = true;
              options.onLog?.('Remote gateway does not expose host session sync (404); backing off.');
            }
            break;
          }
          if (!response.ok) {
            stats.errors += 1;
            cycleError = `HTTP ${response.status}`;
            options.onLog?.(`Host session sync returned ${cycleError}; backing off.`);
            break;
          }

          let responseEpoch: string | undefined;
          try {
            const bodyText = await response.text();
            if (bodyText) {
              const bodyJson = JSON.parse(bodyText) as { catalogEpoch?: unknown };
              if (typeof bodyJson?.catalogEpoch === 'string' && bodyJson.catalogEpoch.trim()) {
                responseEpoch = bodyJson.catalogEpoch.trim();
              }
            }
          } catch {
            // Non-JSON or empty 200 response from older gateways; ignore safely.
          }

          if (responseEpoch) {
            if (lastCatalogEpoch !== undefined && responseEpoch !== lastCatalogEpoch) {
              // Update lastCatalogEpoch FIRST so subsequent responses with the new epoch cannot loop.
              lastCatalogEpoch = responseEpoch;
              fingerprints.clear();
              lastSyncedHarnessesFingerprint = '';
              epochResyncTriggered = true;
              pendingEpochResync = true;
              options.onLog?.('Host session catalog epoch changed; triggering full resync.');
            } else {
              lastCatalogEpoch = responseEpoch;
            }
          }

          if (chunkIndex === 0 && harnesses.length > 0) {
            lastSyncedHarnessesFingerprint = harnessesFingerprint;
          }
          for (const session of chunk) {
            fingerprints.set(sessionSyncFingerprintKey(session), sessionSyncFingerprint(session));
          }
          stats.uploaded += chunk.length;
          cycleUploaded += chunk.length;
        }

        if (options.signal?.aborted) break;

        if (cycleUnsupported404) {
          pendingEpochResync = false;
          nextWaitMs = Math.min(backoffMaxMs, Math.max(backoffMs, intervalMs));
          backoffMs = Math.min(backoffMaxMs, backoffMs * 2);
          options.onCycle?.({
            scanned: scannedCount,
            skippedUnchanged,
            uploaded: cycleUploaded,
            httpCalled: true,
            unsupported404: true,
          });
        } else if (cycleError) {
          pendingEpochResync = false;
          nextWaitMs = Math.min(backoffMaxMs, Math.max(backoffMs, intervalMs));
          backoffMs = Math.min(backoffMaxMs, backoffMs * 2);
          options.onCycle?.({
            scanned: scannedCount,
            skippedUnchanged,
            uploaded: cycleUploaded,
            httpCalled: true,
            error: cycleError,
          });
        } else {
          if (lastFullResyncAtMs === undefined || fullResyncInProgress || epochResyncTriggered) {
            lastFullResyncAtMs = cycleNowMs;
            fullResyncInProgress = false;
          }
          backoffMs = backoffBaseMs;
          options.onCycle?.({
            scanned: scannedCount,
            skippedUnchanged,
            uploaded: cycleUploaded,
            httpCalled: true,
          });
        }
      }
    } catch (error) {
      if (options.signal?.aborted) break;
      stats.errors += 1;
      const errMsg = redactSecrets(error instanceof Error ? error.message : String(error));
      options.onLog?.(`Host session sync cycle failed: ${errMsg}`);
      nextWaitMs = Math.min(backoffMaxMs, Math.max(backoffMs, intervalMs));
      backoffMs = Math.min(backoffMaxMs, backoffMs * 2);
      options.onCycle?.({
        scanned: scannedCount,
        skippedUnchanged,
        uploaded: cycleUploaded,
        httpCalled,
        error: errMsg,
      });
    }

    if (options.once) break;
    if (options.maxCycles !== undefined && stats.cycles >= options.maxCycles) break;
    if (options.signal?.aborted) break;
    if (pendingEpochResync) {
      pendingEpochResync = false;
      continue;
    }
    if (externalDirty) {
      externalDirty = false;
      continue;
    }
    if (watchTrigger) {
      await new Promise<void>((resolve) => {
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          externalDirty = false;
          if (externalWake === finish) externalWake = undefined;
          resolve();
        };
        externalWake = finish;
        void watchTrigger.waitForNext(nextWaitMs, options.signal).then(finish, finish);
      });
    } else if (options.registerWakeTrigger && !options.sleepImpl) {
      await new Promise<void>((resolve) => {
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          externalDirty = false;
          clearTimeout(timer);
          if (onAbort && options.signal) options.signal.removeEventListener('abort', onAbort);
          if (externalWake === finish) externalWake = undefined;
          resolve();
        };
        const timer = setTimeout(finish, Math.max(0, nextWaitMs));
        timer.unref?.();
        const onAbort = options.signal ? () => finish() : undefined;
        if (onAbort && options.signal) options.signal.addEventListener('abort', onAbort, { once: true });
        externalWake = finish;
      });
    } else {
      await sleepImpl(nextWaitMs, options.signal);
    }
  }
  } finally {
    watchTrigger?.close();
  }

  return stats;
}
