import { createHash } from 'node:crypto';
import * as os from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { redactSecrets } from './redaction.js';
import { createDefaultScannerRegistry, type HostHarnessScannerRegistry } from './registry.js';
import type { HostHarnessSessionSummary, HostHarnessSyncBatch } from './types.js';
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
  homeDir?: string;
  cwd?: string;
  harnessIds?: string[];
  limit?: number;
  batchSize?: number;
  withMessages?: boolean;
  maxMessages?: number;
  intervalMs?: number;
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
  session: Pick<HostHarnessSessionSummary, 'nativeSessionId' | 'updatedAt' | 'messageCount'> & { title?: string },
): string {
  return `${session.nativeSessionId}\0${session.updatedAt}\0${session.messageCount}\0${session.title ?? ''}`;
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
  const fetchImpl = options.fetchImpl ?? fetch;
  const sleepImpl = options.sleepImpl ?? defaultSleep;
  const nowImpl = options.nowImpl ?? (() => new Date());
  const hostnameImpl = options.hostnameImpl ?? os.hostname;
  const fingerprints = options.fingerprints ?? new Map<string, string>();
  const intervalMs = Math.max(0, Math.floor(options.intervalMs ?? DEFAULT_HOST_SESSION_SYNC_INTERVAL_MS));
  const timeoutMs = Math.max(1_000, Math.floor(options.timeoutMs ?? DEFAULT_HOST_SESSION_SYNC_TIMEOUT_MS));
  const limit = Math.min(100, Math.max(1, Math.floor(options.limit ?? DEFAULT_HOST_SESSION_SYNC_LIMIT)));
  const batchSize = normalizeHostSessionSyncBatchSize(options.batchSize);
  const maxMessages = Math.min(50, Math.max(1, Math.floor(options.maxMessages ?? DEFAULT_HOST_SESSION_SYNC_MAX_MESSAGES)));
  const withMessages = options.withMessages !== false;
  const backoffBaseMs = Math.max(1, Math.floor(options.backoffBaseMs ?? DEFAULT_HOST_SESSION_SYNC_BACKOFF_BASE_MS));
  const backoffMaxMs = Math.max(backoffBaseMs, Math.floor(options.backoffMaxMs ?? DEFAULT_HOST_SESSION_SYNC_BACKOFF_MAX_MS));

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

  while (!options.signal?.aborted) {
    stats.cycles += 1;
    let nextWaitMs = intervalMs;
    let httpCalled = false;
    let scannedCount = 0;
    let skippedUnchanged = 0;
    let cycleUploaded = 0;

    try {
      const scanned = await registry.scan({
        homeDir: options.homeDir,
        cwd: options.cwd,
        limit,
        withMessages,
        maxMessages,
        harnessIds: options.harnessIds,
      });

      if (options.signal?.aborted) break;

      scannedCount = scanned.length;
      stats.scanned += scannedCount;
      const changed: HostHarnessSessionSummary[] = [];

      for (const session of scanned) {
        const key = sessionSyncFingerprintKey(session);
        const fp = sessionSyncFingerprint(session);
        if (fingerprints.get(key) === fp) {
          skippedUnchanged += 1;
          continue;
        }
        changed.push(session);
      }
      stats.skippedUnchanged += skippedUnchanged;

      if (changed.length === 0) {
        backoffMs = backoffBaseMs;
        options.onCycle?.({
          scanned: scannedCount,
          skippedUnchanged,
          uploaded: 0,
          httpCalled: false,
        });
      } else {
        const hostname = hostnameImpl();
        const chunks = chunkHostSessions(changed, batchSize);
        let cycleError: string | undefined;
        let cycleUnsupported404 = false;

        for (const chunk of chunks) {
          if (options.signal?.aborted) break;
          const payload = buildHostSessionSyncPayload({
            deviceId,
            hostId: options.hostId,
            hostName: options.hostName,
            hostname,
            syncedAt: nowImpl().toISOString(),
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

          for (const session of chunk) {
            fingerprints.set(sessionSyncFingerprintKey(session), sessionSyncFingerprint(session));
          }
          stats.uploaded += chunk.length;
          cycleUploaded += chunk.length;
        }

        if (options.signal?.aborted) break;

        if (cycleUnsupported404) {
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
    await sleepImpl(nextWaitMs, options.signal);
  }

  return stats;
}
