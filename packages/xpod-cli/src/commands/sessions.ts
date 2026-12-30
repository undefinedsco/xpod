import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, readSync } from 'node:fs';
import { createHash } from 'node:crypto';
import * as os from 'node:os';
import * as path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import type { Argv, CommandModule } from 'yargs';
import {
  authenticatedFetch,
  loadCredentials,
  normalizeGatewayBaseUrl,
  normalizePodBaseUrl,
  requireAuthContext,
  resolveGatewayClient,
  resolveLocalSetupPath,
  resolveLocalSetupProviderId,
  type CliAuthContext,
  type StoredCredentials,
} from '@undefineds.co/xpod-client';
import {
  checkSessionActiveWrite,
  chunkHostSessions,
  createDefaultContinuationRegistry,
  createDefaultHostHarnessRegistry,
  DEFAULT_ACTIVE_WITHIN_SECONDS,
  DEFAULT_HOST_SESSION_SYNC_BATCH_SIZE,
  DEFAULT_MAX_MESSAGES,
  DEFAULT_SCAN_LIMIT,
  DEFAULT_WORKER_MAX_CONCURRENT,
  DEFAULT_WORKER_WAIT_SECONDS,
  defaultAntigravityAppBrainRoots,
  defaultAntigravityCliBrainRoots,
  defaultPiSessionRoots,
  executeContinuation,
  redactSecrets,
  runHostSessionContinueWorkerLoop,
  sessionSyncFingerprint,
  sessionSyncFingerprintKey,
  type ContinueCommandRunner,
  type ContinueExecutionResult,
  type ContinueMode,
  type HostHarnessContinuationRegistry,
  type HostHarnessScannerRegistry,
  type HostHarnessSessionSummary,
  type HostHarnessSyncBatch,
  type HostSessionContinueWorkerStats,
  type HostSessionWorkerJobEvent,
} from '../lib/host-sessions';
import { CliCommandError, handleCliError, writeJsonResult } from '../lib/output';

const HOST_SESSIONS_SYNC_PATH = '/api/host-sessions/sync';
const HOST_SESSIONS_LIST_PATH = '/api/host-sessions';
const DEFAULT_HTTP_TIMEOUT_MS = 90_000;
const DEFAULT_WATCH_INTERVAL_SEC = 30;
const MAX_SYNC_BATCH_SIZE = 100;

export interface HostSessionsClientDeps {
  registry?: HostHarnessScannerRegistry;
  fetchImpl?: typeof fetch;
  env?: Record<string, string | undefined>;
  loadCredentialsImpl?: () => StoredCredentials | null;
  requireAuthContextImpl?: (options?: { url?: string }) => Promise<CliAuthContext>;
  resolveGatewayClientImpl?: typeof resolveGatewayClient;
  hostnameImpl?: () => string;
  nowImpl?: () => Date;
  sleepImpl?: (ms: number) => Promise<void>;
  homeDir?: string;
}

export interface SessionsScanOptions extends HostSessionsClientDeps {
  harness?: string;
  cwd?: string;
  limit?: number;
  withMessages?: boolean;
  maxMessages?: number;
}

export interface SessionsSyncOptions extends HostSessionsClientDeps {
  harness?: string;
  cwd?: string;
  limit?: number;
  batchSize?: number;
  withMessages?: boolean;
  metadataOnly?: boolean;
  maxMessages?: number;
  url?: string;
  podUrl?: string;
  hostName?: string;
  deviceId?: string;
  dryRun?: boolean;
  watch?: boolean;
  intervalSec?: number;
  acceptContinue?: boolean;
  waitSec?: number;
  maxConcurrent?: number;
  directUrl?: string;
  directListen?: string;
  fingerprints?: Map<string, string>;
  signal?: AbortSignal;
  maxIterations?: number;
  onJobEvent?: (event: HostSessionWorkerJobEvent) => void;
  onWorkerLog?: (message: string) => void;
}

export interface SessionsWorkerOptions extends HostSessionsClientDeps {
  deviceId?: string;
  url?: string;
  podUrl?: string;
  waitSec?: number;
  maxConcurrent?: number;
  directUrl?: string;
  directListen?: string;
  once?: boolean;
  signal?: AbortSignal;
  nodeToken?: string;
  continuationRegistry?: HostHarnessContinuationRegistry;
  allowedSessionRoots?: readonly string[];
  runner?: ContinueCommandRunner;
  timeoutMs?: number;
  backoffBaseMs?: number;
  backoffMaxMs?: number;
  onLog?: (message: string) => void;
  onJobEvent?: (event: HostSessionWorkerJobEvent) => void;
}

export interface SessionsListOptions extends HostSessionsClientDeps {
  harness?: string;
  host?: string;
  limit?: number;
  url?: string;
  podUrl?: string;
}

export interface SessionsContinueOptions extends HostSessionsClientDeps {
  sessionId: string;
  prompt: string;
  mode?: ContinueMode;
  harness?: string;
  cwd?: string;
  activeWithinSeconds?: number;
  sync?: boolean;
  url?: string;
  podUrl?: string;
  deviceId?: string;
  dryRun?: boolean;
  allowedSessionRoots?: readonly string[];
  continuationRegistry?: HostHarnessContinuationRegistry;
  runner?: ContinueCommandRunner;
  timeoutMs?: number;
  nowMs?: number;
}

export interface SessionsContinueResult {
  session: {
    harnessId: string;
    harnessName: string;
    nativeSessionId: string;
    title: string;
    cwd?: string;
    sourcePath: string;
    threadLocalId: string;
    hostId: string;
    deviceId: string;
  };
  continuation: Extract<ContinueExecutionResult, { ok: true }>;
  synced: boolean;
  syncResult?: unknown;
}

export interface SessionsSyncResult {
  hostId: string;
  hostName: string;
  deviceId: string;
  syncedAt: string;
  dryRun: boolean;
  scanned: number;
  skippedUnchanged: number;
  uploaded: number;
  batches?: number;
  url?: string;
  podUrl?: string;
  sessions: HostHarnessSessionSummary[];
  serverResult?: unknown;
}

export function resolveHostDeviceId(options: {
  explicitDeviceId?: string;
  hostId: string;
  env?: Record<string, string | undefined>;
  homeDir?: string;
}): string {
  const explicit = options.explicitDeviceId?.trim();
  if (explicit) return explicit;
  const env = options.env ?? process.env;
  const fromEnv = env.XPOD_DEVICE_ID?.trim();
  if (fromEnv) return fromEnv;
  // An explicit runner node ID has the same precedence as startHeadlessRunner.
  const nodeId = env.XPOD_NODE_ID?.trim();
  if (nodeId) return nodeId;
  const homeDir = options.homeDir?.trim() || os.homedir();
  const text = (value: unknown): string | undefined =>
    typeof value === 'string' && value.trim() ? value.trim() : undefined;
  const object = (value: unknown): Record<string, unknown> | undefined =>
    value !== null && typeof value === 'object' && !Array.isArray(value)
      ? value as Record<string, unknown> : undefined;
  const invalid = (source: string): CliCommandError => new CliCommandError(
    'invalid_device_identity',
    `Cannot read a valid device identity from ${source}. Select the intended runtime with --device-id.`,
    2,
  );
  const read = (filePath: string, privateReview = false): string | undefined => {
    try {
      if (!privateReview) return readFileSync(filePath, 'utf8');
      // Match the worker's private-file boundary. This reads identity only;
      // it does not approve executors, account scopes, or delivery authority.
      const uid = process.getuid?.();
      if (uid === undefined || !constants.O_NOFOLLOW) return undefined;
      const directory = lstatSync(path.dirname(filePath));
      if (!directory.isDirectory()) throw invalid(filePath);
      const fd = openSync(filePath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const stat = fstatSync(fd);
        if (directory.uid !== uid || (directory.mode & 0o077) !== 0 ||
            !stat.isFile() || stat.uid !== uid || stat.nlink !== 1 || (stat.mode & 0o077) !== 0 ||
            stat.size === 0 || stat.size > 64 * 1024) throw invalid(filePath);
        const buffer = Buffer.alloc(64 * 1024 + 1);
        const bytesRead = readSync(fd, buffer, 0, buffer.length, 0);
        if (bytesRead !== stat.size) throw invalid(filePath);
        return buffer.subarray(0, bytesRead).toString('utf8');
      } finally {
        closeSync(fd);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw invalid(filePath);
    }
  };
  const readJson = (filePath: string, privateReview = false): Record<string, unknown> | undefined => {
    const raw = read(filePath, privateReview);
    if (raw === undefined) return undefined;
    try {
      const parsed = object(JSON.parse(raw));
      if (!parsed) throw invalid(filePath);
      return parsed;
    } catch {
      throw invalid(filePath);
    }
  };

  // Runner precedence mirrors loadRuntimeIdentity without generating an ID or
  // changing registration state. Only the selected provider contributes an ID.
  const runnerRoot = path.resolve(env.XPOD_RUNNER_DATA_DIR ?? path.join(homeDir, '.xpod', 'runner'));
  const setupPath = resolveLocalSetupPath(env.XPOD_LOCAL_SETUP_PATH, runnerRoot);
  // Read once and preserve errors: the runtime's permissive provisioning reader
  // would hide corrupt/inaccessible setup and silently switch routing identities.
  const setup = readJson(setupPath);
  const providerState = setup?.[resolveLocalSetupProviderId(env.XPOD_PROVIDER_ID)];
  if (providerState !== undefined && !object(providerState)) throw invalid(setupPath);
  const configuredNodeId = object(providerState)?.nodeId;
  if (configuredNodeId !== undefined && !text(configuredNodeId)) throw invalid(setupPath);
  const runnerId = text(configuredNodeId)
    ?? text(read(path.join(runnerRoot, '.device-id')));
  if (env.XPOD_RUNNER_DATA_DIR !== undefined || env.XPOD_LOCAL_SETUP_PATH?.trim()) {
    if (!runnerId) throw invalid(runnerRoot);
    return runnerId;
  }

  const candidates: Array<{ source: string; id: string }> = [];
  if (runnerId) candidates.push({ source: runnerRoot, id: runnerId });
  const workerRoot = path.join(homeDir, '.xpod', 'worker');
  const reviewPath = path.join(workerRoot, 'native-acp-review.json');
  const review = readJson(reviewPath, true);
  if (review && (review.schemaVersion !== 1 || !text(review.deviceId) || review.deviceId !== text(review.deviceId) ||
      !Array.isArray(review.executors) || !Array.isArray(review.scopes))) throw invalid(reviewPath);
  // The worker's reviewed ID supersedes its own .device-id fallback, not IDs
  // from other runtimes that happen to share the same home directory.
  const workerId = review ? text(review.deviceId) : text(read(path.join(workerRoot, '.device-id')));
  if (workerId) candidates.push({ source: workerRoot, id: workerId });
  for (const filename of ['device.json', 'identity.json']) {
    const source = path.join(homeDir, '.xpod', filename);
    const parsed = readJson(source);
    const id = text(parsed?.deviceId) ?? text(parsed?.nodeId);
    if (id) candidates.push({ source, id });
  }
  if (new Set(candidates.map(candidate => candidate.id)).size > 1) {
    throw new CliCommandError('ambiguous_device_identity',
      `Ambiguous device identity across ${candidates.map(candidate => candidate.source).join(', ')}. Select the intended runtime with --device-id.`, 2);
  }
  return candidates[0]?.id ?? options.hostId;
}

export function deriveHostId(hostname: string, username?: string): string {
  const normalizedHost = hostname.trim().toLowerCase() || 'localhost';
  const normalizedUser = (username ?? safeUsername()).trim().toLowerCase();
  const digest = createHash('sha256')
    .update(`${normalizedHost}:${normalizedUser}`)
    .digest('hex')
    .slice(0, 16);
  return `host_${digest}`;
}

function safeUsername(): string {
  try {
    return os.userInfo().username;
  } catch {
    return process.env.USER ?? process.env.USERNAME ?? 'host';
  }
}

export function sessionFingerprint(
  session: Pick<HostHarnessSessionSummary, 'nativeSessionId' | 'updatedAt' | 'messageCount'> & { title?: string },
): string {
  return sessionSyncFingerprint(session);
}

export function sessionFingerprintKey(session: Pick<HostHarnessSessionSummary, 'harnessId' | 'nativeSessionId'>): string {
  return sessionSyncFingerprintKey(session);
}

export function parseHarnessIds(raw?: string): string[] | undefined {
  if (!raw?.trim()) return undefined;
  const ids = raw
    .split(',')
    .map((entry) => entry.trim().toLowerCase())
    .filter(Boolean);
  return ids.length > 0 ? [...new Set(ids)] : undefined;
}

function normalizePositiveInt(value: number | undefined, fallback: number, max: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    return fallback;
  }
  return Math.min(Math.floor(value), max);
}

function requireSignedInHint(): CliCommandError {
  return new CliCommandError('auth_required', 'Not signed in. Run "xpod login --device" first.', 2);
}

function hasExplicitTokenEnv(env: Record<string, string | undefined>): boolean {
  return Boolean(
    env.XPOD_INVOCATION_TOKEN?.trim()
    || env.XPOD_AGENT_TOKEN?.trim()
    || env.XPOD_AGENT_CREDENTIAL_FILE?.trim(),
  );
}

async function resolveStrictGatewayTarget(
  deps: HostSessionsClientDeps,
  urlOverride: string | undefined,
  podUrlOverride: string | undefined,
): Promise<{ origin: string; podUrl: string; token: string; fetchImpl: typeof fetch; webId?: string }> {
  const env = deps.env ?? process.env;
  const fetchImpl = deps.fetchImpl ?? fetch;
  const resolveClient = deps.resolveGatewayClientImpl ?? resolveGatewayClient;

  if (hasExplicitTokenEnv(env)) {
    const client = await resolveClient({
      url: urlOverride,
      podUrl: podUrlOverride,
      env,
      fetchImpl,
    });
    const origin = normalizeGatewayBaseUrl(urlOverride?.trim() || client.transportOrigin || env.XPOD_GATEWAY_URL?.trim() || client.podUrl);
    return {
      origin,
      podUrl: client.podUrl,
      token: client.token,
      fetchImpl,
    };
  }

  const loadCreds = deps.loadCredentialsImpl ?? loadCredentials;
  const requireAuth = deps.requireAuthContextImpl ?? requireAuthContext;
  const stored = loadCreds();
  if (!stored) {
    throw requireSignedInHint();
  }
  let auth: CliAuthContext;
  try {
    // Always exchange tokens against the stored issuer, never an arbitrary --url override.
    auth = await requireAuth({ url: stored.url });
  } catch (error) {
    if (error instanceof CliCommandError && error.code === 'auth_required') {
      throw requireSignedInHint();
    }
    throw error;
  }

  const client = await resolveClient({
    url: urlOverride?.trim() || auth.baseUrl,
    podUrl: podUrlOverride?.trim() || auth.podRoot,
    token: auth.accessToken,
    env,
    fetchImpl,
  });
  const origin = normalizeGatewayBaseUrl(urlOverride?.trim() || client.transportOrigin || auth.baseUrl);
  return {
    origin,
    podUrl: normalizePodBaseUrl(podUrlOverride?.trim() || auth.podRoot),
    token: client.token,
    fetchImpl,
    webId: auth.webId,
  };
}

async function callGatewayJson(
  fetchImpl: typeof fetch,
  targetUrl: string,
  token: string,
  podUrl: string,
  init: RequestInit,
): Promise<unknown> {
  const headers: Record<string, string> = {
    Accept: 'application/json',
    'X-Xpod-Pod-Url': podUrl,
    ...(init.headers as Record<string, string> | undefined),
  };

  let response: Response;
  try {
    if (fetchImpl !== fetch) {
      headers.Authorization = `Bearer ${token}`;
      response = await fetchImpl(targetUrl, {
        ...init,
        headers,
        cache: 'no-store',
        redirect: 'error',
        signal: init.signal ?? AbortSignal.timeout(DEFAULT_HTTP_TIMEOUT_MS),
      });
    } else {
      response = await authenticatedFetch(targetUrl, token, {
        ...init,
        headers,
        cache: 'no-store',
        redirect: 'error',
        signal: init.signal ?? AbortSignal.timeout(DEFAULT_HTTP_TIMEOUT_MS),
      });
    }
  } catch (error) {
    const msg = redactSecrets(error instanceof Error ? error.message : String(error));
    throw new CliCommandError('network_error', `Request to ${targetUrl} failed: ${msg}`, 1);
  }

  const rawText = await response.text();
  let parsed: unknown;
  if (rawText.trim()) {
    try {
      parsed = JSON.parse(rawText);
    } catch {
      parsed = undefined;
    }
  }

  if (!response.ok) {
    const errMessage = parsed && typeof parsed === 'object' && 'error' in parsed && typeof (parsed as { error?: unknown }).error === 'string'
      ? redactSecrets((parsed as { error: string }).error)
      : `HTTP ${response.status}`;
    const code = response.status === 401
      ? 'auth_required'
      : response.status === 403
        ? 'forbidden'
        : 'api_error';
    throw new CliCommandError(code, `Host session API error (${response.status}): ${errMessage}`, 1, { status: response.status });
  }

  return parsed;
}

export async function executeSessionsScan(options: SessionsScanOptions = {}): Promise<{
  sessions: HostHarnessSessionSummary[];
  count: number;
  harnesses: string[];
}> {
  const registry = options.registry ?? createDefaultHostHarnessRegistry();
  const harnessIds = parseHarnessIds(options.harness);
  const limit = normalizePositiveInt(options.limit, DEFAULT_SCAN_LIMIT, 200);
  const maxMessages = normalizePositiveInt(options.maxMessages, DEFAULT_MAX_MESSAGES, 200);
  const sessions = await registry.scan({
    homeDir: options.homeDir,
    cwd: options.cwd,
    limit,
    withMessages: options.withMessages === true,
    maxMessages,
    harnessIds,
  });

  return {
    sessions,
    count: sessions.length,
    harnesses: registry.list().map((scanner) => scanner.id),
  };
}

export async function executeSessionsSync(options: SessionsSyncOptions = {}): Promise<SessionsSyncResult> {
  const registry = options.registry ?? createDefaultHostHarnessRegistry();
  const harnessIds = parseHarnessIds(options.harness);
  const limit = normalizePositiveInt(options.limit, DEFAULT_SCAN_LIMIT, MAX_SYNC_BATCH_SIZE);
  const maxMessages = normalizePositiveInt(options.maxMessages, DEFAULT_MAX_MESSAGES, 50);
  const withMessages = options.metadataOnly ? false : options.withMessages !== false;
  const hostname = (options.hostnameImpl ?? os.hostname)();
  const hostName = options.hostName?.trim() || hostname || 'localhost';
  const hostId = deriveHostId(hostname);
  const deviceId = resolveHostDeviceId({
    explicitDeviceId: options.deviceId,
    hostId,
    env: options.env,
    homeDir: options.homeDir,
  });
  const syncedAt = (options.nowImpl ?? (() => new Date()))().toISOString();

  const scanned = await registry.scan({
    homeDir: options.homeDir,
    cwd: options.cwd,
    limit,
    withMessages,
    maxMessages,
    harnessIds,
  });

  const fingerprints = options.fingerprints;
  const changed: HostHarnessSessionSummary[] = [];
  let skippedUnchanged = 0;

  for (const session of scanned) {
    if (fingerprints) {
      const key = sessionFingerprintKey(session);
      const fp = sessionFingerprint(session);
      if (fingerprints.get(key) === fp) {
        skippedUnchanged += 1;
        continue;
      }
    }
    changed.push(session);
  }

  if (options.dryRun) {
    return {
      hostId,
      hostName,
      deviceId,
      syncedAt,
      dryRun: true,
      scanned: scanned.length,
      skippedUnchanged,
      uploaded: 0,
      sessions: changed,
    };
  }

  if (changed.length === 0) {
    return {
      hostId,
      hostName,
      deviceId,
      syncedAt,
      dryRun: false,
      scanned: scanned.length,
      skippedUnchanged,
      uploaded: 0,
      sessions: [],
    };
  }

  const target = await resolveStrictGatewayTarget(options, options.url, options.podUrl);
  const chunks = chunkHostSessions(changed, options.batchSize ?? DEFAULT_HOST_SESSION_SYNC_BATCH_SIZE);
  let lastServerResult: unknown;
  let uploaded = 0;

  for (const chunk of chunks) {
    const batch: HostHarnessSyncBatch = {
      hostId,
      hostName,
      deviceId,
      syncedAt,
      sessions: chunk,
    };

    lastServerResult = await callGatewayJson(
      target.fetchImpl,
      `${target.origin}${HOST_SESSIONS_SYNC_PATH}`,
      target.token,
      target.podUrl,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(batch),
        ...(options.signal ? { signal: options.signal } : {}),
      },
    );

    if (fingerprints) {
      for (const session of chunk) {
        fingerprints.set(sessionFingerprintKey(session), sessionFingerprint(session));
      }
    }
    uploaded += chunk.length;
  }

  return {
    hostId,
    hostName,
    deviceId,
    syncedAt,
    dryRun: false,
    scanned: scanned.length,
    skippedUnchanged,
    uploaded,
    batches: chunks.length,
    url: target.origin,
    podUrl: target.podUrl,
    sessions: changed,
    serverResult: lastServerResult,
  };
}

export async function executeSessionsWorker(options: SessionsWorkerOptions = {}): Promise<{
  deviceId: string;
  url: string;
  podUrl?: string;
  stats: HostSessionContinueWorkerStats;
}> {
  const hostname = (options.hostnameImpl ?? os.hostname)();
  const hostId = deriveHostId(hostname);
  const deviceId = resolveHostDeviceId({
    explicitDeviceId: options.deviceId,
    hostId,
    env: options.env,
    homeDir: options.homeDir,
  });

  const env = options.env ?? process.env;
  const nodeToken = options.nodeToken?.trim() || undefined;
  let gatewayOrigin: string;
  let podUrl: string | undefined;
  let fetchImpl = options.fetchImpl ?? fetch;
  let getAuthHeaders: (() => Promise<Record<string, string>>) | undefined;
  let staticAuth: { type: 'node'; nodeToken: string } | undefined;

  if (nodeToken) {
    const rawUrl = options.url?.trim() || env.XPOD_CLOUD_URL?.trim() || env.XPOD_GATEWAY_URL?.trim();
    if (!rawUrl) {
      throw new CliCommandError('invalid_url', 'Gateway URL (--url) is required when authenticating with a node token.', 1);
    }
    gatewayOrigin = normalizeGatewayBaseUrl(rawUrl);
    staticAuth = { type: 'node', nodeToken };
  } else {
    const initial = await resolveStrictGatewayTarget(options, options.url, options.podUrl);
    gatewayOrigin = initial.origin;
    podUrl = initial.podUrl;
    fetchImpl = initial.fetchImpl;
    let firstToken: string | undefined = initial.token;
    getAuthHeaders = async () => {
      if (firstToken !== undefined) {
        const token = firstToken;
        firstToken = undefined;
        return {
          Authorization: `Bearer ${token}`,
          'X-Xpod-Pod-Url': podUrl!,
        };
      }
      const refreshed = await resolveStrictGatewayTarget(options, options.url, options.podUrl);
      return {
        Authorization: `Bearer ${refreshed.token}`,
        'X-Xpod-Pod-Url': refreshed.podUrl,
      };
    };
  }

  const allowedSessionRoots = options.allowedSessionRoots
    ?? (options.homeDir ? defaultPiSessionRoots(options.homeDir) : undefined);

  const stats = await runHostSessionContinueWorkerLoop({
    gatewayUrl: gatewayOrigin,
    deviceId,
    ...(staticAuth ? { auth: staticAuth } : {}),
    ...(getAuthHeaders ? { getAuthHeaders } : {}),
    waitSeconds: options.waitSec ?? DEFAULT_WORKER_WAIT_SECONDS,
    maxConcurrent: options.maxConcurrent ?? DEFAULT_WORKER_MAX_CONCURRENT,
    once: options.once === true,
    signal: options.signal,
    fetchImpl,
    continuationRegistry: options.continuationRegistry,
    allowedSessionRoots,
    runner: options.runner,
    timeoutMs: options.timeoutMs,
    backoffBaseMs: options.backoffBaseMs,
    backoffMaxMs: options.backoffMaxMs,
    directUrl: options.directUrl?.trim() || env.XPOD_HOST_DIRECT_URL?.trim() || undefined,
    directListen: options.directListen?.trim() || env.XPOD_HOST_DIRECT_LISTEN?.trim() || undefined,
    onLog: options.onLog,
    onJobEvent: options.onJobEvent,
  });

  return {
    deviceId,
    url: gatewayOrigin,
    ...(podUrl ? { podUrl } : {}),
    stats,
  };
}

export async function executeSessionsSyncWatch(
  options: SessionsSyncOptions,
  onCycle?: (result: SessionsSyncResult) => void,
): Promise<SessionsSyncResult[]> {
  const fingerprints = options.fingerprints ?? new Map<string, string>();
  const intervalSec = normalizePositiveInt(options.intervalSec, DEFAULT_WATCH_INTERVAL_SEC, 3_600);
  const sleepImpl = options.sleepImpl ?? ((ms: number) => sleep(ms));
  const results: SessionsSyncResult[] = [];
  let iteration = 0;

  const shouldAcceptContinue = options.acceptContinue === true && !options.dryRun;
  let workerAbort: AbortController | undefined;
  let workerPromise: Promise<unknown> | undefined;
  const onParentAbort = () => workerAbort?.abort();

  if (shouldAcceptContinue) {
    workerAbort = new AbortController();
    if (options.signal) {
      if (options.signal.aborted) {
        workerAbort.abort();
      } else {
        options.signal.addEventListener('abort', onParentAbort, { once: true });
      }
    }
    workerPromise = executeSessionsWorker({
      ...options,
      waitSec: options.waitSec,
      maxConcurrent: options.maxConcurrent,
      signal: workerAbort.signal,
      onLog: options.onWorkerLog,
      onJobEvent: options.onJobEvent,
    }).catch((error) => {
      options.onWorkerLog?.(`Host session continuation worker stopped: ${redactSecrets(error instanceof Error ? error.message : String(error))}`);
    });
  }

  try {
    while (!options.signal?.aborted) {
      const result = await executeSessionsSync({ ...options, fingerprints });
      results.push(result);
      onCycle?.(result);
      iteration += 1;
      if (options.maxIterations !== undefined && iteration >= options.maxIterations) {
        break;
      }
      if (options.signal?.aborted) break;
      await sleepImpl(intervalSec * 1_000);
    }
  } finally {
    if (workerAbort) {
      workerAbort.abort();
    }
    if (options.signal) {
      options.signal.removeEventListener('abort', onParentAbort);
    }
    if (workerPromise) {
      await workerPromise;
    }
  }

  return results;
}

export function deriveHostSessionThreadLocalId(deviceId: string, harnessId: string, nativeSessionId: string): string {
  const digest = createHash('sha256')
    .update(`${deviceId}:${harnessId}:${nativeSessionId}`)
    .digest('hex')
    .slice(0, 20);
  return `hs_${digest}`;
}

export function buildSessionHandoffContext(session: HostHarnessSessionSummary): string | undefined {
  const messages = session.messages;
  if (!messages || messages.length === 0) return undefined;
  return messages
    .slice(-12)
    .map((m) => `${m.role}: ${m.content}`)
    .join('\n\n');
}

export function resolveSessionById(
  sessions: readonly HostHarnessSessionSummary[],
  query: string,
): HostHarnessSessionSummary {
  const needle = query.trim();
  if (!needle) {
    throw new CliCommandError('invalid_session_id', 'Session ID must be non-empty.', 1);
  }
  const exact = sessions.filter((s) => s.nativeSessionId === needle);
  if (exact.length === 1) return exact[0]!;
  if (exact.length > 1) {
    const candidates = exact.map((s) => `${s.harnessId}:${s.nativeSessionId}`).join(', ');
    throw new CliCommandError('session_ambiguous', `Session ID "${needle}" matched multiple harnesses (${candidates}). Specify --harness.`, 1, { candidates: exact.map((s) => ({ harnessId: s.harnessId, nativeSessionId: s.nativeSessionId })) });
  }
  const prefix = sessions.filter((s) => s.nativeSessionId.startsWith(needle));
  if (prefix.length === 1) return prefix[0]!;
  if (prefix.length > 1) {
    const candidates = prefix.map((s) => `${s.harnessId}:${s.nativeSessionId.slice(0, 16)}`).join(', ');
    throw new CliCommandError('session_ambiguous', `Session ID prefix "${needle}" is ambiguous (${candidates}).`, 1, { candidates: prefix.map((s) => ({ harnessId: s.harnessId, nativeSessionId: s.nativeSessionId })) });
  }
  throw new CliCommandError('session_not_found', `No local host harness session matched "${needle}".`, 1);
}

export async function executeSessionsContinue(options: SessionsContinueOptions): Promise<SessionsContinueResult> {
  const registry = options.registry ?? createDefaultHostHarnessRegistry();
  const harnessIds = parseHarnessIds(options.harness);
  const mode: ContinueMode = options.mode === 'fork' ? 'fork' : 'resume';
  const scanned = await registry.scan({
    homeDir: options.homeDir,
    limit: 200,
    withMessages: true,
    maxMessages: 20,
    harnessIds,
  });

  const session = resolveSessionById(scanned, options.sessionId);
  const hostname = (options.hostnameImpl ?? os.hostname)();
  const hostId = deriveHostId(hostname);
  const deviceId = resolveHostDeviceId({
    explicitDeviceId: options.deviceId,
    hostId,
    env: options.env,
    homeDir: options.homeDir,
  });
  const threadLocalId = deriveHostSessionThreadLocalId(deviceId, session.harnessId, session.nativeSessionId);
  const allowedRoots = options.allowedSessionRoots
    ?? (session.harnessId === 'pi' && options.homeDir ? defaultPiSessionRoots(options.homeDir) : undefined);

  const continuationRegistry = options.continuationRegistry ?? createDefaultContinuationRegistry({
    allowedSessionRoots: options.homeDir ? defaultPiSessionRoots(options.homeDir) : undefined,
    ...(options.homeDir ? {
      cliBrainRoots: defaultAntigravityCliBrainRoots(options.homeDir),
      appBrainRoots: defaultAntigravityAppBrainRoots(options.homeDir),
    } : {}),
  });

  const result = await executeContinuation({
    harnessId: session.harnessId,
    nativeSessionId: session.nativeSessionId,
    prompt: options.prompt,
    mode,
    sourcePath: session.sourcePath,
    cwd: options.cwd ?? session.cwd,
    handoffContext: buildSessionHandoffContext(session),
    activeWithinSeconds: options.activeWithinSeconds ?? DEFAULT_ACTIVE_WITHIN_SECONDS,
    allowedSessionRoots: allowedRoots,
    timeoutMs: options.timeoutMs,
    dryRun: options.dryRun === true,
    nowMs: options.nowMs,
    registry: continuationRegistry,
    runner: options.runner,
  });

  if (!result.ok) {
    if ('sessionStatus' in result) {
      throw new CliCommandError('session_busy', result.message, 1, {
        status: result.status,
        sessionStatus: result.sessionStatus,
        suggestion: result.suggestion,
        harnessId: result.harnessId,
        nativeSessionId: result.nativeSessionId,
        activeCheck: result.activeCheck,
      });
    }
    throw new CliCommandError(result.code, result.message, 1, {
      status: result.status,
      harnessId: result.harnessId,
      nativeSessionId: result.nativeSessionId,
      ...(result.activeCheck ? { activeCheck: result.activeCheck } : {}),
      ...(result.command ? { command: result.command } : {}),
    });
  }

  let synced = false;
  let syncResult: unknown;
  if (options.sync && !options.dryRun) {
    const target = await resolveStrictGatewayTarget(options, options.url, options.podUrl);
    const endpoint = `${target.origin}${HOST_SESSIONS_LIST_PATH}/${encodeURIComponent(threadLocalId)}/continue`;
    syncResult = await callGatewayJson(target.fetchImpl, endpoint, target.token, target.podUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        prompt: options.prompt,
        mode,
        replyText: result.replyText,
        hostId,
        deviceId,
        ...(result.model ? { model: result.model } : {}),
        ...(result.newNativeSessionId ? { newNativeSessionId: result.newNativeSessionId } : {}),
      }),
    });
    synced = true;
  }

  return {
    session: {
      harnessId: session.harnessId,
      harnessName: session.harnessName,
      nativeSessionId: session.nativeSessionId,
      title: session.title,
      ...(session.cwd ? { cwd: session.cwd } : {}),
      sourcePath: session.sourcePath,
      threadLocalId,
      hostId,
      deviceId,
    },
    continuation: result,
    synced,
    ...(syncResult !== undefined ? { syncResult } : {}),
  };
}

export async function executeSessionsList(options: SessionsListOptions = {}): Promise<{
  url: string;
  podUrl: string;
  sessions: unknown[];
  raw: unknown;
}> {
  const target = await resolveStrictGatewayTarget(options, options.url, options.podUrl);
  const params = new URLSearchParams();
  if (options.harness?.trim()) params.set('harness', options.harness.trim());
  if (options.host?.trim()) params.set('host', options.host.trim());
  if (typeof options.limit === 'number' && Number.isFinite(options.limit) && options.limit > 0) {
    params.set('limit', String(Math.min(Math.floor(options.limit), 200)));
  }
  const query = params.toString();
  const endpoint = `${target.origin}${HOST_SESSIONS_LIST_PATH}${query ? `?${query}` : ''}`;

  const raw = await callGatewayJson(target.fetchImpl, endpoint, target.token, target.podUrl, {
    method: 'GET',
  });
  const sessions = raw && typeof raw === 'object' && Array.isArray((raw as { sessions?: unknown }).sessions)
    ? (raw as { sessions: unknown[] }).sessions
    : [];

  return {
    url: target.origin,
    podUrl: target.podUrl,
    sessions,
    raw,
  };
}

function formatHumanSessionSummary(session: HostHarnessSessionSummary): string {
  const model = session.model ? ` [${session.model}]` : '';
  const msgs = `${session.messageCount} msgs`;
  return `- [${session.harnessId}] ${session.title}${model} (${msgs}, ${session.status}, ${session.updatedAt})`;
}

export const sessionsCommand: CommandModule = {
  command: 'sessions <operation>',
  describe: 'Scan local host AI harness sessions and sync them into your Pod for LinX',
  builder: (yargs: Argv) => yargs
    .version(false)
    .command(
      'scan',
      'Scan local host harness session logs offline (read-only)',
      (parser) => parser
        .version(false)
        .option('harness', {
          type: 'string',
          description: 'Comma-separated harness ids (e.g. claude-code,codex,antigravity,opencode,pi)',
        })
        .option('cwd', {
          type: 'string',
          description: 'Filter sessions matching working directory prefix',
        })
        .option('limit', {
          type: 'number',
          default: DEFAULT_SCAN_LIMIT,
          description: 'Maximum number of sessions to return',
        })
        .option('with-messages', {
          type: 'boolean',
          default: false,
          description: 'Include bounded secret-redacted message history',
        })
        .option('max-messages', {
          type: 'number',
          default: DEFAULT_MAX_MESSAGES,
          description: 'Maximum recent messages per session when --with-messages is set',
        })
        .option('json', {
          type: 'boolean',
          default: false,
          description: 'Output CLI JSON envelope',
        }),
      async (argv) => {
        try {
          const result = await executeSessionsScan({
            harness: argv.harness,
            cwd: argv.cwd,
            limit: argv.limit,
            withMessages: argv['with-messages'],
            maxMessages: argv['max-messages'],
          });
          if (argv.json) {
            writeJsonResult(result);
            return;
          }
          if (result.sessions.length === 0) {
            console.log('No host harness sessions found.');
            return;
          }
          console.log(`Found ${result.count} session(s):`);
          for (const session of result.sessions) {
            console.log(formatHumanSessionSummary(session));
          }
        } catch (error) {
          handleCliError(error, argv.json === true);
        }
      },
    )
    .command(
      'sync',
      'Scan local host harness sessions and sync them to your Pod',
      (parser) => parser
        .version(false)
        .option('harness', {
          type: 'string',
          description: 'Comma-separated harness ids to sync',
        })
        .option('cwd', {
          type: 'string',
          description: 'Filter sessions matching working directory prefix',
        })
        .option('limit', {
          type: 'number',
          default: DEFAULT_SCAN_LIMIT,
          description: 'Maximum number of sessions to sync per cycle',
        })
        .option('with-messages', {
          type: 'boolean',
          default: true,
          description: 'Include recent secret-redacted messages (use --no-messages or --metadata-only to sync metadata only)',
        })
        .option('metadata-only', {
          type: 'boolean',
          default: false,
          description: 'Sync rich session metadata index without uploading message bodies',
        })
        .option('max-messages', {
          type: 'number',
          default: DEFAULT_MAX_MESSAGES,
          description: 'Maximum recent messages per session',
        })
        .option('watch', {
          type: 'boolean',
          default: false,
          description: 'Continuously scan and sync changed sessions',
        })
        .option('interval', {
          type: 'number',
          default: DEFAULT_WATCH_INTERVAL_SEC,
          description: 'Watch polling interval in seconds',
        })
        .option('accept-continue', {
          type: 'boolean',
          default: true,
          description: 'In --watch mode, also long-poll for remote host session continuation jobs (use --no-accept-continue to disable)',
        })
        .option('url', {
          alias: 'u',
          type: 'string',
          description: 'Gateway base URL override',
        })
        .option('pod-url', {
          type: 'string',
          description: 'Solid Pod base URL override',
        })
        .option('host-name', {
          type: 'string',
          description: 'Friendly display name for this host',
        })
        .option('device-id', {
          type: 'string',
          description: 'Stable device identifier override (defaults to XPOD_DEVICE_ID, ~/.xpod/device.json, ~/.xpod/identity.json, ~/.xpod/worker/native-acp-review.json, or host fingerprint)',
        })
        .option('dry-run', {
          type: 'boolean',
          default: false,
          description: 'Scan and redact locally without uploading to Pod',
        })
        .option('json', {
          type: 'boolean',
          default: false,
          description: 'Output CLI JSON envelope',
        }),
      async (argv) => {
        try {
          const baseOptions: SessionsSyncOptions = {
            harness: argv.harness,
            cwd: argv.cwd,
            limit: argv.limit,
            withMessages: argv['with-messages'],
            metadataOnly: argv['metadata-only'],
            maxMessages: argv['max-messages'],
            url: argv.url,
            podUrl: argv['pod-url'],
            hostName: argv['host-name'],
            deviceId: argv['device-id'],
            dryRun: argv['dry-run'],
          };
          if (argv.watch) {
            await executeSessionsSyncWatch(
              {
                ...baseOptions,
                intervalSec: argv.interval,
                acceptContinue: argv['accept-continue'] !== false && !argv['dry-run'],
                onWorkerLog: (message) => {
                  if (!argv.json) console.error(message);
                },
                onJobEvent: (event) => {
                  if (argv.json) {
                    console.log(JSON.stringify({ ok: true, code: 'job_event', data: event, warnings: [] }));
                  } else {
                    console.log(`[continue:${event.status}] ${event.harnessId}:${event.nativeSessionId} (${event.jobId})${event.error ? ` - ${event.error}` : ''}`);
                  }
                },
              },
              (result) => {
                if (argv.json) {
                  console.log(JSON.stringify({ ok: true, code: 'ok', data: result, warnings: [] }));
                } else {
                  console.log(
                    `[${result.syncedAt}] scanned=${result.scanned} skipped=${result.skippedUnchanged} uploaded=${result.uploaded}${result.dryRun ? ' (dry-run)' : ''}`,
                  );
                }
              },
            );
            return;
          }
          const result = await executeSessionsSync(baseOptions);
          if (argv.json) {
            writeJsonResult(result);
            return;
          }
          if (result.dryRun) {
            console.log(`Dry run: ${result.scanned} session(s) ready to sync (${result.hostName}).`);
            for (const session of result.sessions) {
              console.log(formatHumanSessionSummary(session));
            }
            return;
          }
          console.log(`Synced ${result.uploaded} session(s) (scanned=${result.scanned}, skipped=${result.skippedUnchanged}) to ${result.podUrl ?? 'Pod'}.`);
        } catch (error) {
          handleCliError(error, argv.json === true);
        }
      },
    )
    .command(
      'list',
      'List synced host harness sessions stored in your Pod',
      (parser) => parser
        .version(false)
        .option('harness', {
          type: 'string',
          description: 'Filter by harness id',
        })
        .option('host', {
          type: 'string',
          description: 'Filter by host id',
        })
        .option('limit', {
          type: 'number',
          default: DEFAULT_SCAN_LIMIT,
          description: 'Maximum number of sessions to return',
        })
        .option('url', {
          alias: 'u',
          type: 'string',
          description: 'Gateway base URL override',
        })
        .option('pod-url', {
          type: 'string',
          description: 'Solid Pod base URL override',
        })
        .option('json', {
          type: 'boolean',
          default: false,
          description: 'Output CLI JSON envelope',
        }),
      async (argv) => {
        try {
          const result = await executeSessionsList({
            harness: argv.harness,
            host: argv.host,
            limit: argv.limit,
            url: argv.url,
            podUrl: argv['pod-url'],
          });
          if (argv.json) {
            writeJsonResult({
              url: result.url,
              podUrl: result.podUrl,
              sessions: result.sessions,
              count: result.sessions.length,
            });
            return;
          }
          if (result.sessions.length === 0) {
            console.log('No synced host harness sessions found.');
            return;
          }
          console.log(`Found ${result.sessions.length} synced session(s):`);
          for (const entry of result.sessions) {
            if (entry && typeof entry === 'object') {
              const s = entry as Partial<HostHarnessSessionSummary> & { hostName?: string };
              console.log(`- [${s.harnessId ?? 'unknown'}] ${s.title ?? s.nativeSessionId ?? '(untitled)'} (${s.hostName ?? 'host'}, ${s.status ?? 'unknown'})`);
            }
          }
        } catch (error) {
          handleCliError(error, argv.json === true);
        }
      },
    )
    .command(
      'continue <sessionId> <prompt>',
      'Continue a local host harness session directly (bypassing SuperAgent)',
      (parser) => parser
        .version(false)
        .positional('sessionId', {
          type: 'string',
          demandOption: true,
          description: 'Native session ID or unique prefix of a local host harness session',
        })
        .positional('prompt', {
          type: 'string',
          demandOption: true,
          description: 'Prompt text to send to the session',
        })
        .option('mode', {
          type: 'string',
          choices: ['resume', 'fork'] as const,
          default: 'resume',
          description: 'Resume in place (guarded against active writes) or fork/handoff safely',
        })
        .option('harness', {
          type: 'string',
          description: 'Restrict lookup to a specific harness id',
        })
        .option('cwd', {
          type: 'string',
          description: 'Working directory override for continuation command',
        })
        .option('active-window', {
          type: 'number',
          default: DEFAULT_ACTIVE_WITHIN_SECONDS,
          description: 'Block resume if session file was written within this many seconds',
        })
        .option('sync', {
          type: 'boolean',
          default: false,
          description: 'Opt-in: persist the new turn to Pod via POST /api/host-sessions/:threadId/continue',
        })
        .option('url', {
          alias: 'u',
          type: 'string',
          description: 'Gateway base URL override (used with --sync)',
        })
        .option('pod-url', {
          type: 'string',
          description: 'Solid Pod base URL override (used with --sync)',
        })
        .option('device-id', {
          type: 'string',
          description: 'Stable device identifier override (used with --sync)',
        })
        .option('dry-run', {
          type: 'boolean',
          default: false,
          description: 'Print exact redacted argv plan and active-write check without executing',
        })
        .option('json', {
          type: 'boolean',
          default: false,
          description: 'Output CLI JSON envelope',
        }),
      async (argv) => {
        try {
          const result = await executeSessionsContinue({
            sessionId: String(argv.sessionId),
            prompt: String(argv.prompt),
            mode: argv.mode as ContinueMode,
            harness: argv.harness,
            cwd: argv.cwd,
            activeWithinSeconds: argv['active-window'],
            sync: argv.sync === true,
            url: argv.url,
            podUrl: argv['pod-url'],
            deviceId: argv['device-id'],
            dryRun: argv['dry-run'] === true,
          });
          if (argv.json) {
            writeJsonResult(result);
            return;
          }
          if (result.continuation.dryRun) {
            console.log(`Dry run [${result.session.harnessId}/${result.continuation.strategy}] ${result.session.nativeSessionId}`);
            console.log(`Command: ${[result.continuation.command.executable, ...result.continuation.command.args].join(' ')}`);
            console.log(`Active write check: busy=${result.continuation.activeCheck.busy} (window=${result.continuation.activeCheck.activeWithinSeconds}s)`);
            if (result.continuation.command.note) {
              console.log(`Note: ${result.continuation.command.note}`);
            }
            return;
          }
          console.log(result.continuation.replyText || '(empty reply)');
          if (result.synced) {
            console.log(`Synced turn to Pod thread ${result.session.threadLocalId}.`);
          }
        } catch (error) {
          handleCliError(error, argv.json === true);
        }
      },
    )
    .command(
      'worker',
      'Long-poll for remote host session continuation jobs and execute them locally',
      (parser) => parser
        .version(false)
        .option('device-id', {
          type: 'string',
          description: 'Stable device identifier override (defaults to XPOD_DEVICE_ID, ~/.xpod/device.json, ~/.xpod/identity.json, ~/.xpod/worker/native-acp-review.json, or host fingerprint)',
        })
        .option('url', {
          alias: 'u',
          type: 'string',
          description: 'Gateway base URL override',
        })
        .option('pod-url', {
          type: 'string',
          description: 'Solid Pod base URL override',
        })
        .option('wait', {
          type: 'number',
          default: DEFAULT_WORKER_WAIT_SECONDS,
          description: 'Long-poll wait duration in seconds (0-30)',
        })
        .option('max-concurrent', {
          type: 'number',
          default: DEFAULT_WORKER_MAX_CONCURRENT,
          description: 'Maximum concurrent continuation jobs on this device',
        })
        .option('direct-url', {
          type: 'string',
          description: 'Optional public HTTPS (or loopback HTTP) direct RPC base URL (env: XPOD_HOST_DIRECT_URL)',
        })
        .option('direct-listen', {
          type: 'string',
          description: 'Local listen address for direct HTTP RPC server (default: 127.0.0.1:4190, env: XPOD_HOST_DIRECT_LISTEN)',
        })
        .option('once', {
          type: 'boolean',
          default: false,
          description: 'Poll once, wait for any claimed job to finish, and exit',
        })
        .option('json', {
          type: 'boolean',
          default: false,
          description: 'Output CLI JSON envelope',
        }),
      async (argv) => {
        try {
          const result = await executeSessionsWorker({
            deviceId: argv['device-id'],
            url: argv.url,
            podUrl: argv['pod-url'],
            waitSec: argv.wait,
            maxConcurrent: argv['max-concurrent'],
            directUrl: argv['direct-url'],
            directListen: argv['direct-listen'],
            once: argv.once === true,
            onLog: (message) => {
              if (!argv.json) console.error(message);
            },
            onJobEvent: (event) => {
              if (argv.json) {
                if (!argv.once) {
                  console.log(JSON.stringify({ ok: true, code: 'job_event', data: event, warnings: [] }));
                }
              } else {
                console.log(`[continue:${event.status}] ${event.harnessId}:${event.nativeSessionId} (${event.jobId})${event.error ? ` - ${event.error}` : ''}`);
              }
            },
          });
          if (argv.json) {
            writeJsonResult(result);
            return;
          }
          console.log(
            `Worker finished (deviceId=${result.deviceId}, polls=${result.stats.polls}, claimed=${result.stats.claimed}, completed=${result.stats.completed}, busy=${result.stats.busy}, failed=${result.stats.failed}).`,
          );
        } catch (error) {
          handleCliError(error, argv.json === true);
        }
      },
    )
    .demandCommand(1, 'Specify an operation: scan, sync, list, continue, or worker.')
    .strict(),
  handler: () => undefined,
};
