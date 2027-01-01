import { setTimeout as delay } from 'node:timers/promises';
import { authenticatedFetch } from '../solid-auth.js';
import { defaultContinuationQueue, type PerSessionContinuationQueue } from './continue-queue.js';
import {
  createDefaultContinuationRegistry,
  defaultPiSessionRoots,
  executeContinuation,
  executeCreateSession,
  type ContinueCommandRunner,
  type ContinueMode,
  type HostHarnessContinuationRegistry,
  type HostSessionActionCapabilities,
} from './continue.js';
import { redactSecrets } from './redaction.js';
import { createDefaultScannerRegistry, type HostHarnessScannerRegistry } from './registry.js';
import { sanitizeMessageActivities } from './scanners/activity-utils.js';
import type { HostHarnessSessionMessage } from './types.js';
import { HistoryPageError, historyErrorCode, parsePageObject, requirePageInfo, validatePageResult, type HistoryPage, type HistoryPageInfo } from './history-protocol.js';
import { HostDirectHttpServer } from './direct-http-server.js';
import {
  HostWebRtcPeerManager,
  type WebRtcIceCandidatePayload,
  type WebRtcIceServerConfig,
  type WebRtcSessionDescriptionPayload,
  type WeriftModule,
} from './webrtc-peer.js';

const DEVICE_JOBS_NEXT_PATH = '/api/host-sessions/device/jobs/next';
const DEVICE_JOBS_BASE_PATH = '/api/host-sessions/device/jobs';
const DEVICE_DIRECT_ENDPOINT_PATH = '/api/host-sessions/device/direct-endpoint';
const WEBRTC_SESSIONS_BASE_PATH = '/api/host-sessions/webrtc/sessions';
const DIRECT_ENDPOINT_REFRESH_MS = 2 * 60_000;

export const DEFAULT_WORKER_WAIT_SECONDS = 25;
export const MAX_WORKER_WAIT_SECONDS = 30;
export const DEFAULT_WORKER_MAX_CONCURRENT = 4;
export const DEFAULT_WORKER_BACKOFF_BASE_MS = 2_000;
export const DEFAULT_WORKER_BACKOFF_MAX_MS = 30_000;

export type HostSessionWorkerAuth =
  | { type: 'solid'; token: string; podUrl?: string }
  | { type: 'node'; nodeToken: string };

export type HostSessionJobOp = 'continue' | 'read_messages' | 'start' | 'webrtc_offer';

export interface ReadMessagesJobRequest {
  threadId: string;
  threadIri: string;
  chatIri: string;
  harnessId: string;
  harnessName: string;
  nativeSessionId: string;
  deviceId: string;
  hostId: string;
  sourcePath?: string;
  afterCursor?: string;
  page?: HistoryPage;
  limit?: number;
}

export interface ClaimedContinuationJob {
  jobId: string;
  op?: HostSessionJobOp;
  claimToken: string;
  ownerWebId: string;
  podUrl: string;
  targetDeviceId: string;
  activeWithinSeconds: number;
  request: {
    threadId: string;
    threadIri: string;
    chatIri: string;
    harnessId: string;
    harnessName: string;
    nativeSessionId: string;
    deviceId: string;
    hostId: string;
    executorId?: string;
    mode?: ContinueMode;
    prompt?: string;
    handoffContext?: string;
    cwd?: string;
    model?: string;
    sourcePath?: string;
    afterCursor?: string;
    page?: HistoryPage;
    limit?: number;
    signalId?: string;
    offer?: WebRtcSessionDescriptionPayload;
    iceServers?: WebRtcIceServerConfig[];
  };
}

export interface HostSessionWorkerJobEvent {
  jobId: string;
  op?: HostSessionJobOp;
  harnessId: string;
  nativeSessionId: string;
  mode?: ContinueMode;
  status: 'claimed' | 'completed' | 'busy' | 'failed';
  error?: string;
}

export interface HostSessionContinueWorkerStats {
  polls: number;
  claimed: number;
  completed: number;
  busy: number;
  failed: number;
  errors: number;
  unsupported404: boolean;
}

export interface HostSessionContinueWorkerOptions {
  gatewayUrl: string;
  deviceId: string;
  auth?: HostSessionWorkerAuth;
  getAuthHeaders?: () => Promise<Record<string, string>>;
  waitSeconds?: number;
  maxConcurrent?: number;
  once?: boolean;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
  continuationRegistry?: HostHarnessContinuationRegistry;
  queue?: PerSessionContinuationQueue;
  scannerRegistry?: HostHarnessScannerRegistry;
  homeDir?: string;
  cwd?: string;
  allowedSessionRoots?: readonly string[];
  runner?: ContinueCommandRunner;
  timeoutMs?: number;
  backoffBaseMs?: number;
  backoffMaxMs?: number;
  sleepImpl?: (ms: number, signal?: AbortSignal) => Promise<void>;
  onLog?: (message: string) => void;
  onJobEvent?: (event: HostSessionWorkerJobEvent) => void;
  /** Advertise `webrtc=1` on heartbeat polls and lazily handle `op: 'webrtc_offer'` jobs. Defaults to `true`. */
  enableWebRtc?: boolean;
  webrtcPeerManager?: HostWebRtcPeerManager;
  maxWebRtcPeers?: number;
  webrtcIdleTimeoutMs?: number;
  webrtcIceServers?: WebRtcIceServerConfig[];
  /** Optional lazy `werift` module loader override for tests. */
  loadWerift?: () => Promise<WeriftModule>;
  /** Optional public HTTPS (or loopback HTTP) direct RPC base URL (e.g., via frp tunnel). */
  directUrl?: string;
  /** Optional local listen address for direct HTTP RPC server (default `127.0.0.1:4190`). */
  directListen?: string;
  /** Optional best-effort callback invoked after a `start` job succeeds (e.g. trigger immediate catalog rescan). */
  onSessionCreated?: (info: { harnessId: string; nativeSessionId?: string; cwd?: string }) => void | Promise<void>;
}

function normalizeOrigin(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/u, '');
  const parsed = new URL(trimmed);
  return parsed.origin;
}

async function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0 || signal?.aborted) return;
  try {
    await delay(ms, undefined, signal ? { signal } : undefined);
  } catch {
    // AbortError ends backoff wait cleanly.
  }
}

function buildStaticAuthHeaders(deviceId: string, auth?: HostSessionWorkerAuth): Record<string, string> {
  if (!auth) return {};
  if (auth.type === 'node') {
    return { Authorization: `XpodNode ${deviceId}:${auth.nodeToken}` };
  }
  return {
    Authorization: `Bearer ${auth.token}`,
    ...(auth.podUrl ? { 'X-Xpod-Pod-Url': auth.podUrl } : {}),
  };
}

export async function sendHostSessionRequest(
  fetchImpl: typeof fetch,
  url: string,
  auth: HostSessionWorkerAuth | undefined,
  getAuthHeaders: (() => Promise<Record<string, string>>) | undefined,
  deviceId: string,
  init: RequestInit,
): Promise<Response> {
  const dynamicHeaders = getAuthHeaders ? await getAuthHeaders() : buildStaticAuthHeaders(deviceId, auth);
  const headers: Record<string, string> = {
    Accept: 'application/json',
    ...dynamicHeaders,
    ...(init.headers as Record<string, string> | undefined),
  };

  const authHeader = headers.Authorization ?? headers.authorization ?? '';
  const isNodeAuth = authHeader.startsWith('XpodNode ');
  const isBearerSolid = !isNodeAuth && authHeader.startsWith('Bearer ') && fetchImpl === fetch;

  if (isBearerSolid) {
    const token = authHeader.slice(7).trim();
    const restHeaders = { ...headers };
    delete restHeaders.Authorization;
    delete restHeaders.authorization;
    return authenticatedFetch(url, token, {
      ...init,
      headers: restHeaders,
      cache: 'no-store',
      redirect: 'error',
    });
  }

  return fetchImpl(url, {
    ...init,
    headers,
    cache: 'no-store',
    redirect: 'error',
  });
}

function combineSignals(parent: AbortSignal | undefined, timeoutMs: number): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs);
  if (!parent) return timeout;
  return AbortSignal.any([parent, timeout]);
}

function parseClaimedJob(raw: unknown): ClaimedContinuationJob | null {
  if (!raw || typeof raw !== 'object') return null;
  const candidate = 'job' in raw ? (raw as { job?: unknown }).job : raw;
  if (!candidate || typeof candidate !== 'object') return null;
  const job = candidate as Record<string, unknown>;
  if (
    typeof job.jobId !== 'string' || !job.jobId.trim()
    || typeof job.claimToken !== 'string' || !job.claimToken.trim()
    || !job.request || typeof job.request !== 'object'
  ) {
    return null;
  }
  return candidate as ClaimedContinuationJob;
}

export interface ExecuteReadMessagesJobResult {
  messages: HostHarnessSessionMessage[];
  nextCursor: string | null;
  hasMore: boolean;
  pageInfo?: HistoryPageInfo;
}

/**
 * Executes an on-demand `read_messages` RPC directly against local host harness
 * logs, slicing by cursor and redacting secrets locally before bytes leave the host.
 */
export async function executeReadMessagesJob(
  request: Pick<ReadMessagesJobRequest, 'harnessId' | 'nativeSessionId' | 'afterCursor' | 'page' | 'limit'> & { deviceId?: string },
  options: { scannerRegistry?: HostHarnessScannerRegistry; homeDir?: string } = {},
): Promise<ExecuteReadMessagesJobResult> {
  const scannerRegistry = options.scannerRegistry ?? createDefaultScannerRegistry();
  const limit = Math.max(1, Math.min(200, Math.floor(request.limit ?? 50)));
  if (request.page !== undefined) {
    if (request.limit !== undefined && (!Number.isInteger(request.limit) || request.limit < 1 || request.limit > 200)) {
      throw new HistoryPageError('invalid_request');
    }
    const page = parsePageObject(request.page, request.afterCursor);
    if (typeof request.deviceId !== 'string' || !request.deviceId.trim()) {
      throw new HistoryPageError('invalid_request');
    }
    const scanner = scannerRegistry.get(request.harnessId);
    if (!scanner?.readMessagePage) throw new HistoryPageError('unsupported_pagination');
    const result = await scanner.readMessagePage({
      deviceId: request.deviceId,
      nativeSessionId: request.nativeSessionId,
      homeDir: options.homeDir,
      page,
      limit,
    });
    const pageInfo = requirePageInfo(result.pageInfo);
    if (!Array.isArray(result.messages) || result.messages.length > limit) {
      throw new HistoryPageError('history_unavailable');
    }
    validatePageResult(page, pageInfo, result.messages.length);
    const messages = result.messages.map((msg) => {
      const activities = sanitizeMessageActivities(msg.activities);
      return {
        key: msg.key,
        role: msg.role,
        content: redactSecrets(msg.content),
        createdAt: msg.createdAt,
        ...(msg.senderName ? { senderName: redactSecrets(msg.senderName) } : {}),
        ...(activities ? { activities } : {}),
      };
    });
    return { messages, nextCursor: null, hasMore: false, pageInfo };
  }
  const sessions = await scannerRegistry.scan({
    homeDir: options.homeDir,
    harnessIds: [ request.harnessId ],
    nativeSessionId: request.nativeSessionId,
    withMessages: true,
    maxMessages: 200,
    limit: 1,
  });
  const target = sessions.find(
    (s) => s.harnessId === request.harnessId && s.nativeSessionId === request.nativeSessionId,
  );
  if (!target || !Array.isArray(target.messages)) {
    return { messages: [], nextCursor: null, hasMore: false };
  }

  const all = target.messages;
  let startIndex = 0;
  if (request.afterCursor) {
    const cursorIndex = all.findIndex((msg) => msg.key === request.afterCursor);
    if (cursorIndex >= 0) {
      startIndex = cursorIndex + 1;
    } else {
      const numeric = Number.parseInt(request.afterCursor, 10);
      if (Number.isFinite(numeric) && numeric >= 0 && String(numeric) === request.afterCursor) {
        startIndex = numeric;
      }
    }
  }

  const slice = all.slice(startIndex, startIndex + limit).map((msg) => {
    const activities = sanitizeMessageActivities(msg.activities);
    return {
      key: msg.key,
      role: msg.role,
      content: redactSecrets(msg.content),
      createdAt: msg.createdAt,
      ...(msg.senderName ? { senderName: redactSecrets(msg.senderName) } : {}),
      ...(activities ? { activities } : {}),
    };
  });
  const hasMore = startIndex + limit < all.length;
  const nextCursor = hasMore && slice.length > 0 ? slice[slice.length - 1]!.key : null;
  return { messages: slice, nextCursor, hasMore };
}

/**
 * Long-poll worker loop that pulls cross-device host session continuation jobs
 * from Cloud/Gateway (`GET /api/host-sessions/device/jobs/next`), executes them
 * locally via `executeContinuation()` (or `executeReadMessagesJob()` for
 * `op: 'read_messages'`), and reports results back with `claimToken`.
 */
export async function runHostSessionContinueWorkerLoop(
  options: HostSessionContinueWorkerOptions,
): Promise<HostSessionContinueWorkerStats> {
  const origin = normalizeOrigin(options.gatewayUrl);
  const deviceId = options.deviceId.trim();
  if (!deviceId) {
    throw new Error('deviceId is required for host session continuation worker');
  }

  const fetchImpl = options.fetchImpl ?? fetch;
  const waitSeconds = Math.min(
    MAX_WORKER_WAIT_SECONDS,
    Math.max(0, Math.floor(options.waitSeconds ?? DEFAULT_WORKER_WAIT_SECONDS)),
  );
  const maxConcurrent = Math.min(
    16,
    Math.max(1, Math.floor(options.maxConcurrent ?? DEFAULT_WORKER_MAX_CONCURRENT)),
  );
  const backoffBaseMs = Math.max(1, Math.floor(options.backoffBaseMs ?? DEFAULT_WORKER_BACKOFF_BASE_MS));
  const backoffMaxMs = Math.max(backoffBaseMs, Math.floor(options.backoffMaxMs ?? DEFAULT_WORKER_BACKOFF_MAX_MS));
  const sleepImpl = options.sleepImpl ?? defaultSleep;
  const allowedSessionRoots = options.allowedSessionRoots ?? defaultPiSessionRoots();
  const registry = options.continuationRegistry ?? createDefaultContinuationRegistry({
    allowedSessionRoots,
  });
  const continuationQueue = options.queue ?? defaultContinuationQueue;

  const stats: HostSessionContinueWorkerStats = {
    polls: 0,
    claimed: 0,
    completed: 0,
    busy: 0,
    failed: 0,
    errors: 0,
    unsupported404: false,
  };

  const activeTasks = new Set<Promise<void>>();
  const enableWebRtc = options.enableWebRtc !== false;
  const ownsPeerManager = !options.webrtcPeerManager;
  let peerManager = options.webrtcPeerManager;
  const candidatePollTimers = new Map<string, ReturnType<typeof setInterval>>();
  const seenRemoteCandidates = new Map<string, Set<string>>();
  let directServer: HostDirectHttpServer | undefined;
  let lastDirectRegisterMs = 0;

  const registerDirectEndpoint = async (payload: { directBaseUrl: string | null; directSecret?: string }): Promise<void> => {
    const url = `${origin}${DEVICE_DIRECT_ENDPOINT_PATH}`;
    await sendHostSessionRequest(fetchImpl, url, options.auth, options.getAuthHeaders, deviceId, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ deviceId, ...payload }),
      signal: AbortSignal.timeout(10_000),
    });
  };

  const stopCandidatePolling = (signalId: string): void => {
    const timer = candidatePollTimers.get(signalId);
    if (timer) {
      clearInterval(timer);
      candidatePollTimers.delete(signalId);
    }
    seenRemoteCandidates.delete(signalId);
  };

  const ensurePeerManager = (): HostWebRtcPeerManager => {
    if (!peerManager) {
      peerManager = new HostWebRtcPeerManager({
        deviceId,
        scannerRegistry: options.scannerRegistry,
        continuationRegistry: registry,
        queue: continuationQueue,
        homeDir: options.homeDir,
        allowedSessionRoots,
        runner: options.runner,
        timeoutMs: options.timeoutMs,
        maxPeers: options.maxWebRtcPeers,
        idleTimeoutMs: options.webrtcIdleTimeoutMs,
        iceServers: options.webrtcIceServers,
        onLog: options.onLog,
        loadWerift: options.loadWerift,
        onLocalCandidate: async (signalId, candidate) => {
          const url = `${origin}${WEBRTC_SESSIONS_BASE_PATH}/${encodeURIComponent(signalId)}/candidates`;
          await sendHostSessionRequest(fetchImpl, url, options.auth, options.getAuthHeaders, deviceId, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ deviceId, role: 'host', candidate }),
            signal: AbortSignal.timeout(10_000),
          });
        },
        onPeerStateChange: (signalId, state) => {
          if (state === 'connected' || state === 'closed' || state === 'failed' || state === 'disconnected') {
            stopCandidatePolling(signalId);
          }
        },
      });
    }
    return peerManager;
  };

  const startCandidatePolling = (signalId: string): void => {
    stopCandidatePolling(signalId);
    const seen = new Set<string>();
    seenRemoteCandidates.set(signalId, seen);
    let attempts = 0;
    const pollUrl = `${origin}${WEBRTC_SESSIONS_BASE_PATH}/${encodeURIComponent(signalId)}?deviceId=${encodeURIComponent(deviceId)}`;
    const timer = setInterval(() => {
      attempts += 1;
      if (attempts > 30 || options.signal?.aborted) {
        stopCandidatePolling(signalId);
        return;
      }
      void sendHostSessionRequest(fetchImpl, pollUrl, options.auth, options.getAuthHeaders, deviceId, {
        method: 'GET',
        signal: AbortSignal.timeout(5_000),
      }).then(async (res) => {
        if (!res.ok) return;
        const body = await res.json() as { clientCandidates?: WebRtcIceCandidatePayload[] };
        const manager = peerManager;
        if (!manager) return;
        for (const candidate of body.clientCandidates ?? []) {
          if (!candidate?.candidate) continue;
          const key = `${candidate.candidate}|${candidate.sdpMid ?? ''}|${candidate.sdpMLineIndex ?? ''}`;
          if (seen.has(key)) continue;
          seen.add(key);
          await manager.addRemoteCandidate(signalId, candidate).catch(() => undefined);
        }
      }).catch(() => undefined);
    }, 500);
    timer.unref?.();
    candidatePollTimers.set(signalId, timer);
  };

  let backoffMs = backoffBaseMs;
  let logged404 = false;

  const dispatchJob = async (job: ClaimedContinuationJob): Promise<void> => {
    const req = job.request;
    const op: HostSessionJobOp = job.op === 'read_messages'
      ? 'read_messages'
      : job.op === 'start'
        ? 'start'
        : job.op === 'webrtc_offer'
          ? 'webrtc_offer'
          : 'continue';
    const mode: ContinueMode = req.mode ?? 'resume';
    options.onJobEvent?.({
      jobId: job.jobId,
      op,
      harnessId: req.harnessId,
      nativeSessionId: req.nativeSessionId,
      ...(op === 'continue' ? { mode } : {}),
      status: 'claimed',
    });

    let outcome:
      | { ok: true; replyText: string; cwd?: string; newNativeSessionId?: string; model?: string; queued?: boolean; queuedMessageId?: string }
      | { ok: true; messages: HostHarnessSessionMessage[]; nextCursor: string | null; hasMore: boolean; pageInfo?: HistoryPageInfo }
      | { ok: true; answer: WebRtcSessionDescriptionPayload }
      | {
        ok: false;
        code: 'session_busy';
        message: string;
        sessionStatus: 'active';
        suggestion: 'fork_or_wait';
        capabilities: HostSessionActionCapabilities;
      }
      | { ok: false; code: 'execution_failed' | 'invalid_request' | 'create_unsupported' | 'unsupported_pagination' | 'cursor_invalid' | 'history_unavailable' | 'scan_limit_exceeded'; message: string };

    try {
      if (op === 'webrtc_offer') {
        if (!enableWebRtc) {
          outcome = { ok: false, code: 'execution_failed', message: 'WebRTC host peer is disabled' };
        } else if (!req.signalId || !req.offer?.sdp || req.offer.type !== 'offer') {
          outcome = { ok: false, code: 'execution_failed', message: 'Invalid WebRTC offer job payload' };
        } else {
          const answer = await ensurePeerManager().acceptOffer({
            signalId: req.signalId,
            offer: req.offer,
            iceServers: req.iceServers,
          });
          startCandidatePolling(req.signalId);
          outcome = { ok: true, answer };
        }
      } else if (op === 'start') {
        const execResult = await executeCreateSession({
          harnessId: req.harnessId,
          prompt: req.prompt ?? '',
          ...(req.cwd !== undefined ? { cwd: req.cwd } : {}),
          defaultCwd: options.cwd ?? process.cwd(),
          ...(req.model !== undefined ? { model: req.model } : {}),
          timeoutMs: options.timeoutMs,
          registry,
          runner: options.runner,
        });
        if (execResult.ok) {
          outcome = {
            ok: true,
            replyText: redactSecrets(execResult.replyText),
            cwd: execResult.cwd,
            ...(execResult.newNativeSessionId ? { newNativeSessionId: execResult.newNativeSessionId } : {}),
            ...(execResult.model ? { model: execResult.model } : {}),
          };
          if (options.onSessionCreated) {
            void Promise.resolve(options.onSessionCreated({
              harnessId: req.harnessId,
              nativeSessionId: execResult.newNativeSessionId,
              cwd: execResult.cwd,
            })).catch(() => undefined);
          }
        } else {
          const code = execResult.code === 'invalid_request' || execResult.code === 'create_unsupported'
            ? execResult.code
            : 'execution_failed';
          outcome = {
            ok: false,
            code,
            message: redactSecrets(execResult.message),
          };
        }
      } else if (op === 'read_messages') {
        if (req.page !== undefined && req.deviceId !== deviceId) throw new HistoryPageError('invalid_request');
        const page = await executeReadMessagesJob(
          {
            harnessId: req.harnessId,
            nativeSessionId: req.nativeSessionId,
            deviceId,
            afterCursor: req.afterCursor,
            page: req.page,
            limit: req.limit,
          },
          { scannerRegistry: options.scannerRegistry, homeDir: options.homeDir },
        );
        outcome = {
          ok: true,
          messages: page.messages,
          nextCursor: page.nextCursor,
          hasMore: page.hasMore,
          ...(page.pageInfo ? { pageInfo: page.pageInfo } : {}),
        };
      } else {
        const execResult = await executeContinuation({
          harnessId: req.harnessId,
          nativeSessionId: req.nativeSessionId,
          prompt: req.prompt ?? '',
          mode,
          ...(typeof req.model === 'string' ? { model: req.model } : {}),
          sourcePath: req.sourcePath,
          cwd: req.cwd,
          handoffContext: req.handoffContext,
          activeWithinSeconds: job.activeWithinSeconds,
          allowedSessionRoots: req.harnessId === 'pi' ? allowedSessionRoots : undefined,
          timeoutMs: options.timeoutMs,
          registry,
          queue: continuationQueue,
          runner: options.runner,
        });

        if (execResult.ok) {
          outcome = {
            ok: true,
            replyText: redactSecrets(execResult.replyText),
            ...(execResult.newNativeSessionId ? { newNativeSessionId: execResult.newNativeSessionId } : {}),
            ...(execResult.model ? { model: execResult.model } : {}),
            ...(execResult.queued ? { queued: true } : {}),
            ...(execResult.queuedMessageId ? { queuedMessageId: execResult.queuedMessageId } : {}),
          };
        } else if (execResult.code === 'session_busy' && 'capabilities' in execResult) {
          outcome = {
            ok: false,
            code: 'session_busy',
            sessionStatus: 'active',
            suggestion: 'fork_or_wait',
            capabilities: execResult.capabilities,
            message: redactSecrets(execResult.message),
          };
        } else if (execResult.code === 'session_busy') {
          outcome = {
            ok: false,
            code: 'session_busy',
            sessionStatus: 'active',
            suggestion: 'fork_or_wait',
            capabilities: { canTakeover: false, canFork: true },
            message: redactSecrets(execResult.message),
          };
        } else {
          outcome = {
            ok: false,
            code: 'execution_failed',
            message: redactSecrets(execResult.message),
          };
        }
      }
    } catch (error) {
      outcome = {
        ok: false,
        code: historyErrorCode(error) ?? 'execution_failed',
        message: historyErrorCode(error) ?? 'execution_failed',
      };
    }

    const completeUrl = `${origin}${DEVICE_JOBS_BASE_PATH}/${encodeURIComponent(job.jobId)}/complete`;
    try {
      const response = await sendHostSessionRequest(
        fetchImpl,
        completeUrl,
        options.auth,
        options.getAuthHeaders,
        deviceId,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            deviceId,
            claimToken: job.claimToken,
            outcome,
          }),
          signal: AbortSignal.timeout(30_000),
        },
      );
      if (!response.ok) {
        stats.errors += 1;
        options.onLog?.(`Failed to complete host session job ${job.jobId}: HTTP ${response.status}`);
      }
    } catch (error) {
      stats.errors += 1;
      options.onLog?.(`Failed to post completion for host session job ${job.jobId}: ${redactSecrets(error instanceof Error ? error.message : String(error))}`);
    }

    if (outcome.ok) {
      stats.completed += 1;
      options.onJobEvent?.({
        jobId: job.jobId,
        op,
        harnessId: req.harnessId,
        nativeSessionId: req.nativeSessionId,
        ...(op === 'continue' ? { mode } : {}),
        status: 'completed',
      });
    } else if (outcome.code === 'session_busy') {
      stats.busy += 1;
      options.onJobEvent?.({
        jobId: job.jobId,
        op,
        harnessId: req.harnessId,
        nativeSessionId: req.nativeSessionId,
        ...(op === 'continue' ? { mode } : {}),
        status: 'busy',
        error: outcome.message,
      });
    } else {
      stats.failed += 1;
      options.onJobEvent?.({
        jobId: job.jobId,
        op,
        harnessId: req.harnessId,
        nativeSessionId: req.nativeSessionId,
        ...(op === 'continue' ? { mode } : {}),
        status: 'failed',
        error: outcome.message,
      });
    }
  };

  try {
    if (options.directUrl?.trim()) {
      directServer = new HostDirectHttpServer({
        deviceId,
        directBaseUrl: options.directUrl.trim(),
        listenAddress: options.directListen,
        scannerRegistry: options.scannerRegistry,
        continuationRegistry: registry,
        queue: continuationQueue,
        homeDir: options.homeDir,
        allowedSessionRoots,
        runner: options.runner,
        timeoutMs: options.timeoutMs,
        onLog: options.onLog,
      });
      await directServer.start();
      await registerDirectEndpoint({
        directBaseUrl: directServer.directBaseUrl,
        directSecret: directServer.secret,
      }).catch((error) => {
        options.onLog?.(`Failed to register direct HTTP endpoint: ${redactSecrets(error instanceof Error ? error.message : String(error))}`);
      });
      lastDirectRegisterMs = Date.now();
    }

    while (!options.signal?.aborted) {
      if (directServer && Date.now() - lastDirectRegisterMs >= DIRECT_ENDPOINT_REFRESH_MS) {
        lastDirectRegisterMs = Date.now();
        void registerDirectEndpoint({
          directBaseUrl: directServer.directBaseUrl,
          directSecret: directServer.secret,
        }).catch(() => undefined);
      }
      if (activeTasks.size >= maxConcurrent) {
        await Promise.race(activeTasks);
        continue;
      }

      const pollUrl = `${origin}${DEVICE_JOBS_NEXT_PATH}?deviceId=${encodeURIComponent(deviceId)}&wait=${waitSeconds}${enableWebRtc ? '&webrtc=1' : ''}`;
      stats.polls += 1;

      let response: Response;
      try {
        response = await sendHostSessionRequest(
          fetchImpl,
          pollUrl,
          options.auth,
          options.getAuthHeaders,
          deviceId,
          {
            method: 'GET',
            signal: combineSignals(options.signal, (waitSeconds + 15) * 1_000),
          },
        );
      } catch (error) {
        if (options.signal?.aborted) break;
        stats.errors += 1;
        options.onLog?.(`Host session worker poll failed: ${redactSecrets(error instanceof Error ? error.message : String(error))}`);
        if (options.once) break;
        await sleepImpl(backoffMs, options.signal);
        backoffMs = Math.min(backoffMaxMs, backoffMs * 2);
        continue;
      }

      if (response.status === 404) {
        stats.unsupported404 = true;
        if (!logged404) {
          logged404 = true;
          options.onLog?.('Remote gateway does not expose host session continuation jobs (404); backing off.');
        }
        if (options.once) break;
        const waitMs = Math.min(backoffMaxMs, Math.max(backoffMs, backoffBaseMs * 4));
        await sleepImpl(waitMs, options.signal);
        backoffMs = Math.min(backoffMaxMs, waitMs * 2);
        continue;
      }

      if (!response.ok) {
        stats.errors += 1;
        options.onLog?.(`Host session worker poll returned HTTP ${response.status}; backing off.`);
        if (options.once) break;
        await sleepImpl(backoffMs, options.signal);
        backoffMs = Math.min(backoffMaxMs, backoffMs * 2);
        continue;
      }

      backoffMs = backoffBaseMs;

      let job: ClaimedContinuationJob | null = null;
      if (response.status !== 204) {
        const text = await response.text();
        if (text.trim()) {
          try {
            job = parseClaimedJob(JSON.parse(text));
          } catch {
            job = null;
          }
        }
      }

      if (job) {
        stats.claimed += 1;
        const task = dispatchJob(job).finally(() => {
          activeTasks.delete(task);
        });
        activeTasks.add(task);
      }

      if (options.once) {
        break;
      }
    }
  } finally {
    if (activeTasks.size > 0) {
      await Promise.allSettled(activeTasks);
    }
    for (const signalId of [...candidatePollTimers.keys()]) {
      stopCandidatePolling(signalId);
    }
    if (ownsPeerManager && peerManager) {
      await peerManager.closeAll();
    }
    if (directServer) {
      await registerDirectEndpoint({ directBaseUrl: null }).catch(() => undefined);
      await directServer.close();
    }
  }

  return stats;
}
