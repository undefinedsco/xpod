import { createHash } from 'node:crypto';
import { getLoggerFor } from 'global-logger-factory';
import {
  DEFAULT_HOST_SESSION_SYNC_INTERVAL_MS,
  getClientCredentials,
  loadCredentials,
  resolvePodRootFromWebId,
  runHostSessionContinueWorkerLoop,
  runHostSessionSyncLoop,
  type HostHarnessScannerRegistry,
  type HostSessionSyncCycleResult,
  type HostSessionWorkerAuth,
  type StoredCredentials,
} from '@undefineds.co/xpod-client';
import { normalizeVerifiedPodRoot } from '../api/ai-gateway/pod/PodBaseUrlResolver';

export const HOST_SESSION_WARN_THROTTLE_MS = 60_000;
const CLI_BEARER_TOKEN_EXPIRY_SKEW_MS = 30_000;
const CLI_BEARER_DEFAULT_LIFETIME_SECONDS = 300;

export interface HostSessionBridgeLogger {
  info(message: string): unknown;
  warn(message: string): unknown;
  debug(message: string): unknown;
}

export interface ThrottledWarnLogger {
  warn: (channel: string, rawMessage: unknown) => void;
  reset: (channel: string) => void;
}

export interface HostSessionBridgeHandle {
  stop(): Promise<void>;
}

export interface CliSessionAuthHeadersOptions {
  /** OIDC issuer used to exchange CLI client credentials for a Bearer token. */
  issuer: string;
  /** Expected origin of stored CLI credentials (defaults to `gatewayOrigin`). */
  expectedCredentialOrigin?: string;
  /** Fallback Pod IRI when stored credentials do not carry an explicit Pod URL. */
  fallbackPodIri?: string;
  /** Optional fetch implementation (for tests). */
  fetchImpl?: typeof fetch;
  /** Cancellation signal bound to token exchange requests. */
  signal: AbortSignal;
  /** Optional credentials loader override (for tests). */
  loadCredentialsImpl?: () => StoredCredentials | null;
}

export interface StartHostSessionBridgeOptions {
  gatewayUrl: string;
  deviceId: string;
  auth?: HostSessionWorkerAuth;
  getAuthHeaders?: () => Promise<Record<string, string>>;
  /** Scan and sync local host harness sessions (default: true). */
  syncHostSessions?: boolean;
  /** Watch local host harness session roots with 750ms debounce (default: true). */
  watchHostSessions?: boolean;
  /** Host session sync scan interval in ms (default: 30_000). */
  hostSessionSyncIntervalMs?: number;
  /** Sessions per POST /api/host-sessions/sync chunk (clamped 1..20). */
  hostSessionSyncBatchSize?: number;
  /** Optional scanner registry override (for tests). */
  hostSessionRegistry?: HostHarnessScannerRegistry;
  /** Optional homeDir override for host session scanning (for tests). */
  hostSessionHomeDir?: string;
  /** Optional logger instance (defaults to global logger for HostSessionBridge). */
  logger?: HostSessionBridgeLogger;
  /** Log prefix for concise status and warning messages. */
  logPrefix?: string;
  /** Optional parent cancellation signal. */
  signal?: AbortSignal;
  /** Optional fetch implementation (for tests). */
  fetchImpl?: typeof fetch;
  /** Repeat-warning throttle window in ms (default: 60_000). */
  warnThrottleMs?: number;
}

export function safeUrlOrigin(raw: string | undefined): string | undefined {
  if (!raw?.trim()) return undefined;
  try {
    return new URL(raw.trim()).origin;
  } catch {
    return undefined;
  }
}

export function safeNormalizePodRoot(value: string): string | undefined {
  try {
    return normalizeVerifiedPodRoot(value);
  } catch {
    return undefined;
  }
}

export function safeResolveCliPodIri(podUrl: string | undefined, webId: string): string | undefined {
  if (podUrl) {
    const normalized = safeNormalizePodRoot(podUrl);
    if (normalized) return normalized;
  }
  try {
    return safeNormalizePodRoot(resolvePodRootFromWebId(webId));
  } catch {
    return undefined;
  }
}

export function sanitizeHostSessionErrorMessage(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  return raw
    .replace(/Bearer\s+\S+/giu, 'Bearer [redacted]')
    .replace(/Basic\s+\S+/giu, 'Basic [redacted]')
    .replace(/XpodNode\s+\S+/giu, 'XpodNode [redacted]')
    .replace(/\bsk-[A-Za-z0-9._~+/=-]{8,}/gu, 'sk-[redacted]')
    .replace(/(clientSecret|client_secret|nodeToken|apiKey|authorization|access_token|refresh_token)\s*[:=]\s*\S+/giu, '$1=[redacted]')
    .slice(0, 240);
}

export function createThrottledWarnLogger(
  logger: Pick<HostSessionBridgeLogger, 'warn' | 'debug'>,
  windowMs = HOST_SESSION_WARN_THROTTLE_MS,
  now: () => number = Date.now,
): ThrottledWarnLogger {
  const state = new Map<string, { lastMessage: string; lastLoggedAt: number; suppressed: number }>();
  return {
    warn(channel: string, rawMessage: unknown) {
      const message = sanitizeHostSessionErrorMessage(rawMessage);
      const currentTime = now();
      const prev = state.get(channel);
      if (prev && prev.lastMessage === message && currentTime - prev.lastLoggedAt < windowMs) {
        prev.suppressed += 1;
        logger.debug(message);
        return;
      }
      const suffix = prev && prev.suppressed > 0
        ? ` (suppressed ${prev.suppressed} repeated warnings)`
        : '';
      state.set(channel, {
        lastMessage: message,
        lastLoggedAt: currentTime,
        suppressed: 0,
      });
      logger.warn(`${message}${suffix}`);
    },
    reset(channel: string) {
      state.delete(channel);
    },
  };
}

/**
 * Exchange CLI client credentials for a plain Bearer access token (without a
 * DPoP header) so host-session sync and continuation endpoints can verify the
 * token and forward caller Bearer authority to the user's Pod.
 */
export function createCliBearerTokenProvider(
  issuer: string,
  fetchImpl: typeof fetch,
  signal: AbortSignal,
): (credential: { clientId: string; clientSecret: string }) => Promise<string> {
  const tokenEndpoint = new URL('.oidc/token', issuer.endsWith('/') ? issuer : `${issuer}/`).href;
  let cached: { key: string; accessToken: string; expiresAt: number } | undefined;
  let pending: { key: string; promise: Promise<string> } | undefined;

  return async (credential) => {
    const secretFingerprint = createHash('sha256').update(credential.clientSecret).digest('hex');
    const key = `${tokenEndpoint}\0${credential.clientId}\0${secretFingerprint}`;
    if (cached && cached.key === key && cached.expiresAt > Date.now() + CLI_BEARER_TOKEN_EXPIRY_SKEW_MS) {
      return cached.accessToken;
    }
    if (pending && pending.key === key) {
      return pending.promise;
    }

    const requestPromise = (async () => {
      const response = await fetchImpl(tokenEndpoint, {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/x-www-form-urlencoded',
          Authorization: `Basic ${Buffer.from(`${credential.clientId}:${credential.clientSecret}`, 'utf8').toString('base64')}`,
        },
        body: new URLSearchParams({
          grant_type: 'client_credentials',
          scope: 'webid',
        }),
        signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
      });
      if (!response.ok) {
        throw new Error(`CLI token exchange failed: HTTP ${response.status}`);
      }
      const raw = await response.json().catch(() => undefined) as {
        access_token?: unknown;
        expires_in?: unknown;
      } | undefined;
      if (typeof raw?.access_token !== 'string' || !raw.access_token.trim()) {
        throw new Error('CLI token exchange returned no access token');
      }
      const expiresInSeconds = typeof raw.expires_in === 'number' && Number.isFinite(raw.expires_in) && raw.expires_in > 0
        ? raw.expires_in
        : CLI_BEARER_DEFAULT_LIFETIME_SECONDS;
      const accessToken = raw.access_token.trim();
      cached = {
        key,
        accessToken,
        expiresAt: Date.now() + expiresInSeconds * 1000,
      };
      return accessToken;
    })().finally(() => {
      if (pending?.promise === requestPromise) {
        pending = undefined;
      }
    });

    pending = { key, promise: requestPromise };
    return requestPromise;
  };
}

/**
 * Build a dynamic Bearer + `X-Xpod-Pod-Url` header provider backed by the
 * user's stored CLI client-credentials login.
 */
export function createCliSessionAuthHeaders(
  options: CliSessionAuthHeadersOptions,
): () => Promise<Record<string, string>> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const loadCreds = options.loadCredentialsImpl ?? loadCredentials;
  const expectedOrigin = safeUrlOrigin(options.expectedCredentialOrigin ?? options.issuer);
  const getCliBearerToken = createCliBearerTokenProvider(options.issuer, fetchImpl, options.signal);

  return async (): Promise<Record<string, string>> => {
    const current = loadCreds();
    const currentOrigin = current ? safeUrlOrigin(current.url) : undefined;
    const creds = current && expectedOrigin && currentOrigin === expectedOrigin
      ? getClientCredentials(current)
      : undefined;
    if (!creds) {
      throw new Error('CLI credentials unavailable for host session worker');
    }
    const accessToken = await getCliBearerToken(creds);
    const podIri = current
      ? safeResolveCliPodIri(current.podUrl, current.webId) ?? options.fallbackPodIri
      : options.fallbackPodIri;
    return {
      Authorization: `Bearer ${accessToken}`,
      ...(podIri ? { 'X-Xpod-Pod-Url': podIri } : {}),
    };
  };
}

/**
 * Start the shared host-session continue worker and (by default) periodic
 * session sync loop against a remote Pod/Cloud gateway.
 *
 * Errors are logged with throttling and secret redaction and never crash the
 * hosting process. Call `stop()` to abort cleanly and await both loops.
 */
export function startHostSessionBridge(options: StartHostSessionBridgeOptions): HostSessionBridgeHandle {
  const gatewayUrl = options.gatewayUrl.trim();
  const deviceId = options.deviceId.trim();
  if (!gatewayUrl || !deviceId || (!options.auth && !options.getAuthHeaders)) {
    return { stop: async () => undefined };
  }

  const logger = options.logger ?? getLoggerFor('HostSessionBridge');
  const logPrefix = options.logPrefix ?? 'Host session bridge';
  const fetchImpl = options.fetchImpl ?? fetch;
  const controller = new AbortController();
  const onParentAbort = () => controller.abort();
  if (options.signal) {
    if (options.signal.aborted) {
      controller.abort();
    } else {
      options.signal.addEventListener('abort', onParentAbort, { once: true });
    }
  }

  const hostSessionWarn = createThrottledWarnLogger(logger, options.warnThrottleMs);
  const authFields = {
    ...(options.auth ? { auth: options.auth } : {}),
    ...(options.getAuthHeaders ? { getAuthHeaders: options.getAuthHeaders } : {}),
  };

  let continueWorkerPromise: Promise<unknown> | undefined;
  let syncLoopPromise: Promise<unknown> | undefined;
  let wakeSync: (() => void) | undefined;

  if (!controller.signal.aborted) {
    continueWorkerPromise = runHostSessionContinueWorkerLoop({
      gatewayUrl,
      deviceId,
      ...authFields,
      signal: controller.signal,
      fetchImpl,
      onLog: (msg) => hostSessionWarn.warn('continue-worker', msg),
      onSessionCreated: () => {
        wakeSync?.();
      },
    }).catch((error) => {
      if (!controller.signal.aborted) {
        hostSessionWarn.warn(
          'continue-worker',
          `${logPrefix} host session worker stopped: ${sanitizeHostSessionErrorMessage(error)}`,
        );
      }
    });

    if (options.syncHostSessions !== false) {
      let loggedInitialSyncSuccess = false;
      syncLoopPromise = runHostSessionSyncLoop({
        gatewayUrl,
        deviceId,
        ...authFields,
        ...(options.hostSessionRegistry ? { registry: options.hostSessionRegistry } : {}),
        ...(options.hostSessionHomeDir ? { homeDir: options.hostSessionHomeDir } : {}),
        ...(options.hostSessionSyncBatchSize !== undefined ? { batchSize: options.hostSessionSyncBatchSize } : {}),
        intervalMs: options.hostSessionSyncIntervalMs ?? DEFAULT_HOST_SESSION_SYNC_INTERVAL_MS,
        watch: options.watchHostSessions ?? true,
        registerWakeTrigger: (wake) => {
          wakeSync = wake;
        },
        signal: controller.signal,
        fetchImpl,
        onLog: (msg) => hostSessionWarn.warn('sync', msg),
        onCycle: (cycle: HostSessionSyncCycleResult) => {
          if (cycle.error || cycle.unsupported404) {
            return;
          }
          hostSessionWarn.reset('sync');
          if (!loggedInitialSyncSuccess || cycle.uploaded > 0) {
            loggedInitialSyncSuccess = true;
            logger.info(
              `${logPrefix} host session sync complete (scanned=${cycle.scanned}, uploaded=${cycle.uploaded}, skipped=${cycle.skippedUnchanged})`,
            );
          }
        },
      }).catch((error) => {
        if (!controller.signal.aborted) {
          hostSessionWarn.warn(
            'sync',
            `${logPrefix} host session sync stopped: ${sanitizeHostSessionErrorMessage(error)}`,
          );
        }
      });
    }
  }

  let stopPromise: Promise<void> | undefined;
  return {
    stop(): Promise<void> {
      if (stopPromise) return stopPromise;
      stopPromise = (async () => {
        controller.abort();
        if (options.signal) {
          options.signal.removeEventListener('abort', onParentAbort);
        }
        await Promise.allSettled([syncLoopPromise, continueWorkerPromise]);
      })();
      return stopPromise;
    },
  };
}
