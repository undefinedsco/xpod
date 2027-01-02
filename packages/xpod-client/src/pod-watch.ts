import { CliCommandError } from './errors.js';

export const WEBSOCKET_CHANNEL_SERVICE_PATH = '/.notifications/WebSocketChannel2023/';
export const WEBSOCKET_CHANNEL_TYPE = 'http://www.w3.org/ns/solid/notifications#WebSocketChannel2023';
export const NOTIFICATION_CONTEXT = 'https://www.w3.org/ns/solid/notification/v1';
export const STREAMING_HTTP_REL = 'http://www.w3.org/ns/solid/terms#updatesViaStreamingHttp2023';

export const DEFAULT_WATCH_INTERVAL_MS = 60_000;
const DEFAULT_CONNECT_TIMEOUT_MS = 15_000;
const DEFAULT_RETRY_BASE_MS = 5_000;
const DEFAULT_RETRY_MAX_MS = 60_000;
const DEFAULT_CLOSE_TIMEOUT_MS = 2_000;

export type PodWatchSource = 'initial' | 'websocket' | 'streaming-http' | 'poll';

export type PodWatchFetch = (url: string, init?: RequestInit) => Promise<Response>;

export type PodWatchWebSocketEventListener = (event: unknown) => void;

export interface PodWatchWebSocketLike {
  readonly readyState: number;
  close(code?: number, reason?: string): void;
  addEventListener(type: 'open' | 'message' | 'error' | 'close', listener: PodWatchWebSocketEventListener): void;
  removeEventListener(type: 'open' | 'message' | 'error' | 'close', listener: PodWatchWebSocketEventListener): void;
}

export interface PodWatchChangeEvent {
  resourceUrl: string;
  etag?: string;
  previousEtag?: string;
  lastModified?: string;
  source: PodWatchSource;
  observedAt: string;
}

export interface WatchPodResourceOptions {
  /** Absolute HTTP(S) Pod resource URL to watch. */
  topic: string;
  /** Authenticated fetch reused for HEAD reconciliation and notification setup. */
  authenticatedFetch: PodWatchFetch;
  /** Optional baseline ETag; emits immediately with source 'initial' if current ETag differs. */
  ifNoneMatch?: string;
  /** Fallback ETag reconciliation interval in milliseconds (default 60_000). */
  intervalMs?: number;
  /** Optional maximum wait duration in milliseconds; rejects with CliCommandError('timeout') on expiry. */
  timeoutMs?: number;
  /** Abort signal for clean cancellation (closes WebSocket with code 1000). */
  signal?: AbortSignal;
  /** Invoked whenever a change is detected via initial check, push notification, or poll. */
  onChange: (event: PodWatchChangeEvent) => void | Promise<void>;
  /** Injectable WebSocket factory for tests; defaults to globalThis.WebSocket. */
  webSocketFactory?: (url: string) => PodWatchWebSocketLike;
  /** Connection / request timeout in milliseconds (default 15_000). */
  connectTimeoutMs?: number;
  /** Initial reconnect backoff delay in milliseconds (default 5_000). */
  retryBaseMs?: number;
  /** Maximum reconnect backoff delay in milliseconds (default 60_000). */
  retryMaxMs?: number;
  /** Grace period waiting for WebSocket close handshake in milliseconds (default 2_000). */
  closeTimeoutMs?: number;
  /** Clock function for deterministic timestamps in tests. */
  now?: () => number;
}

interface HeadSnapshot {
  etag?: string;
  lastModified?: string;
  streamingHttpUrl?: string;
}

function assertPositiveFinite(value: number, name: string): number {
  if (!Number.isFinite(value) || value <= 0) {
    throw new CliCommandError('invalid_argument', `${name} must be a positive finite number.`);
  }
  return value;
}

function parseTopicUrl(topic: string): URL {
  let url: URL;
  try {
    url = new URL(topic.trim());
  } catch {
    throw new CliCommandError('invalid_path', 'Watch topic must be a valid absolute HTTP(S) URL.');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new CliCommandError('invalid_path', 'Watch topic must use http: or https: protocol.');
  }
  return url;
}

/** Normalize quoted and/or weak ETags (e.g. `W/"abc"` -> `abc`) for equality comparison. */
export function normalizeEtag(etag?: string | null): string | undefined {
  if (typeof etag !== 'string') return undefined;
  const trimmed = etag.trim();
  if (!trimmed) return undefined;
  const withoutWeak = trimmed.startsWith('W/') ? trimmed.slice(2).trim() : trimmed;
  if (withoutWeak.length >= 2 && withoutWeak.startsWith('"') && withoutWeak.endsWith('"')) {
    return withoutWeak.slice(1, -1);
  }
  return withoutWeak;
}

/** Compare two ETags after normalizing quotes and weak indicators. */
export function etagsEqual(a?: string | null, b?: string | null): boolean {
  const na = normalizeEtag(a);
  const nb = normalizeEtag(b);
  if (na === undefined && nb === undefined) return true;
  if (na === undefined || nb === undefined) return false;
  return na === nb;
}

/**
 * Extract a same-origin `StreamingHTTPChannel2023` URL from an HTTP `Link` header.
 * Never returns cross-origin URLs or HTTPS->HTTP downgrades.
 */
export function parseStreamingHttpLink(linkHeader: string | null, topicUrl: URL): string | undefined {
  if (!linkHeader) return undefined;
  const entryPattern = /<([^>]+)>((?:\s*;\s*[^,;]+)*)/g;
  let match: RegExpExecArray | null;
  while ((match = entryPattern.exec(linkHeader)) !== null) {
    const rawTarget = match[1]?.trim();
    const rawParams = match[2] ?? '';
    if (!rawTarget) continue;

    const relMatch = /;\s*rel\s*=\s*(?:"([^"]*)"|([^\s;,]+))/i.exec(rawParams);
    const relValue = relMatch?.[1] ?? relMatch?.[2];
    if (!relValue) continue;
    const relTokens = relValue.trim().split(/\s+/);
    if (!relTokens.includes(STREAMING_HTTP_REL)) continue;

    let resolved: URL;
    try {
      resolved = new URL(rawTarget, topicUrl);
    } catch {
      continue;
    }
    if (resolved.username || resolved.password) continue;
    if (resolved.origin !== topicUrl.origin) continue;
    if (resolved.protocol !== 'http:' && resolved.protocol !== 'https:') continue;
    if (topicUrl.protocol === 'https:' && resolved.protocol !== 'https:') continue;
    return resolved.href;
  }
  return undefined;
}

/**
 * Validate a Solid `WebSocketChannel2023` `receiveFrom` URL.
 * Must be same-origin (`host` matches topic URL), `ws:`/`wss:`, no embedded credentials,
 * and never downgrade `https:` to plaintext `ws:`.
 */
export function validateReceiveFromUrl(receiveFrom: unknown, topicUrl: URL): string | undefined {
  if (typeof receiveFrom !== 'string' || !receiveFrom.trim()) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(receiveFrom.trim());
  } catch {
    return undefined;
  }
  if (parsed.username || parsed.password) return undefined;
  if (parsed.protocol !== 'ws:' && parsed.protocol !== 'wss:') return undefined;
  if (topicUrl.protocol === 'https:' && parsed.protocol !== 'wss:') return undefined;
  if (parsed.host !== topicUrl.host) return undefined;
  return parsed.href;
}

function readSnapshot(response: Response, topicUrl: URL): HeadSnapshot {
  const etag = response.headers.get('etag')?.trim() || undefined;
  const lastModified = response.headers.get('last-modified')?.trim() || undefined;
  const streamingHttpUrl = parseStreamingHttpLink(response.headers.get('link'), topicUrl);
  return { etag, lastModified, streamingHttpUrl };
}

function isUnsupportedStatus(status: number): boolean {
  return status === 404 || status === 405 || status === 501;
}

function mergeSource(existing: PodWatchSource | undefined, incoming: PodWatchSource): PodWatchSource {
  if (!existing) return incoming;
  if (existing === 'websocket' || existing === 'streaming-http') return existing;
  return incoming;
}

function defaultWebSocketFactory(): ((url: string) => PodWatchWebSocketLike) | undefined {
  const ctor = globalThis.WebSocket;
  if (typeof ctor !== 'function') return undefined;
  return (url: string) => new ctor(url);
}

/**
 * Watch a Solid Pod resource using standard Solid Notifications:
 * 1. Initial `HEAD` (and immediate emission if `ifNoneMatch` already differs).
 * 2. `WebSocketChannel2023` push subscription (same-origin validated).
 * 3. `StreamingHTTPChannel2023` fallback when WebSocket channels are unsupported/unavailable.
 * 4. Periodic `HEAD` ETag reconciliation every `intervalMs` as safety net.
 *
 * Notification payloads are never trusted or logged; every notification only triggers
 * a `HEAD` ETag reconciliation.
 */
export async function watchPodResource(options: WatchPodResourceOptions): Promise<void> {
  const topicUrl = parseTopicUrl(options.topic);
  const topicHref = topicUrl.toString();
  const intervalMs = assertPositiveFinite(options.intervalMs ?? DEFAULT_WATCH_INTERVAL_MS, 'intervalMs');
  const timeoutMs = options.timeoutMs !== undefined ? assertPositiveFinite(options.timeoutMs, 'timeoutMs') : undefined;
  const connectTimeoutMs = assertPositiveFinite(options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS, 'connectTimeoutMs');
  const retryBaseMs = assertPositiveFinite(options.retryBaseMs ?? DEFAULT_RETRY_BASE_MS, 'retryBaseMs');
  const retryMaxMs = assertPositiveFinite(options.retryMaxMs ?? DEFAULT_RETRY_MAX_MS, 'retryMaxMs');
  const closeTimeoutMs = assertPositiveFinite(options.closeTimeoutMs ?? DEFAULT_CLOSE_TIMEOUT_MS, 'closeTimeoutMs');
  const now = options.now ?? (() => Date.now());
  const { authenticatedFetch, onChange } = options;

  if (options.signal?.aborted) return;

  const stopController = new AbortController();
  let stopped = false;
  let stopReason: 'abort' | 'timeout' | 'error' | undefined;
  let stopError: unknown;
  let resolveDone!: () => void;
  const done = new Promise<void>((resolve) => {
    resolveDone = resolve;
  });

  let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
  let pollTimer: ReturnType<typeof setTimeout> | undefined;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let connectTimer: ReturnType<typeof setTimeout> | undefined;

  let activeSocket: PodWatchWebSocketLike | undefined;
  let activeSocketCleanup: (() => void) | undefined;
  let activeReader: ReadableStreamDefaultReader<Uint8Array> | undefined;

  let wsUnsupported = false;
  let streamingActive = false;
  let retryMs = retryBaseMs;
  let lastEtag: string | undefined;
  let lastLastModified: string | undefined;
  let latestStreamingHttpUrl: string | undefined;

  let reconciling: Promise<void> | undefined;
  let pendingSource: PodWatchSource | undefined;

  const stop = (reason: 'abort' | 'timeout' | 'error', error?: unknown): void => {
    if (stopped) return;
    stopped = true;
    stopReason = reason;
    stopError = error;
    if (timeoutTimer) {
      clearTimeout(timeoutTimer);
      timeoutTimer = undefined;
    }
    if (pollTimer) {
      clearTimeout(pollTimer);
      pollTimer = undefined;
    }
    if (retryTimer) {
      clearTimeout(retryTimer);
      retryTimer = undefined;
    }
    if (connectTimer) {
      clearTimeout(connectTimer);
      connectTimer = undefined;
    }
    stopController.abort();
    resolveDone();
  };

  const onExternalAbort = (): void => stop('abort');
  options.signal?.addEventListener('abort', onExternalAbort, { once: true });

  if (timeoutMs !== undefined) {
    timeoutTimer = setTimeout(() => {
      stop(
        'timeout',
        new CliCommandError(
          'timeout',
          `Timed out waiting for changes to ${topicHref} after ${timeoutMs}ms.`,
          1,
          { resourceUrl: topicHref, timeoutMs },
        ),
      );
    }, timeoutMs);
  }

  const emitChange = async (event: PodWatchChangeEvent): Promise<void> => {
    if (stopped) return;
    try {
      await onChange(event);
    } catch (error) {
      stop('error', error);
    }
  };

  const clearConnectTimer = (): void => {
    if (connectTimer) {
      clearTimeout(connectTimer);
      connectTimer = undefined;
    }
  };

  const closeActiveSocket = async (): Promise<void> => {
    const socket = activeSocket;
    const detach = activeSocketCleanup;
    activeSocket = undefined;
    activeSocketCleanup = undefined;
    clearConnectTimer();
    if (!socket) return;

    // readyState: 0 = CONNECTING, 1 = OPEN, 2 = CLOSING, 3 = CLOSED
    if (socket.readyState === 3) {
      detach?.();
      return;
    }

    await new Promise<void>((resolve) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const finish = (): void => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        socket.removeEventListener('close', onClose);
        detach?.();
        resolve();
      };
      const onClose = (): void => finish();
      socket.addEventListener('close', onClose);
      timer = setTimeout(finish, closeTimeoutMs);
      try {
        socket.close(1000);
      } catch {
        finish();
      }
    });
  };

  const fetchHead = async (): Promise<Response> => {
    return authenticatedFetch(topicHref, {
      method: 'HEAD',
      signal: AbortSignal.any([stopController.signal, AbortSignal.timeout(connectTimeoutMs)]),
    });
  };

  const requestReconcile = (source: PodWatchSource): void => {
    if (stopped) return;
    if (reconciling) {
      pendingSource = mergeSource(pendingSource, source);
      return;
    }
    const run = async (initialSource: PodWatchSource): Promise<void> => {
      let currentSource: PodWatchSource | undefined = initialSource;
      while (currentSource && !stopped) {
        const activeSource = currentSource;
        currentSource = undefined;
        try {
          const response = await fetchHead();
          if (stopped) return;
          if (response.status === 404) {
            const streamingHttpUrl = parseStreamingHttpLink(response.headers.get('link'), topicUrl);
            if (streamingHttpUrl) latestStreamingHttpUrl = streamingHttpUrl;
            const etagChanged = !etagsEqual(undefined, lastEtag);
            const hadLastModified = lastEtag === undefined && lastLastModified !== undefined;
            if (etagChanged || hadLastModified) {
              const previousEtag = lastEtag;
              lastEtag = undefined;
              lastLastModified = undefined;
              await emitChange({
                resourceUrl: topicHref,
                previousEtag,
                source: activeSource,
                observedAt: new Date(now()).toISOString(),
              });
            }
          } else if (response.ok) {
            const snapshot = readSnapshot(response, topicUrl);
            if (snapshot.streamingHttpUrl) {
              latestStreamingHttpUrl = snapshot.streamingHttpUrl;
              if (wsUnsupported && !streamingActive && !retryTimer && !stopped) {
                void startChannel();
              }
            }
            const etagChanged = !etagsEqual(snapshot.etag, lastEtag);
            const lastModifiedChanged = snapshot.etag === undefined &&
              lastEtag === undefined &&
              snapshot.lastModified !== undefined &&
              snapshot.lastModified !== lastLastModified;
            if (etagChanged || lastModifiedChanged) {
              const previousEtag = lastEtag;
              lastEtag = snapshot.etag;
              lastLastModified = snapshot.lastModified;
              await emitChange({
                resourceUrl: topicHref,
                ...(snapshot.etag !== undefined ? { etag: snapshot.etag } : {}),
                ...(previousEtag !== undefined ? { previousEtag } : {}),
                ...(snapshot.lastModified !== undefined ? { lastModified: snapshot.lastModified } : {}),
                source: activeSource,
                observedAt: new Date(now()).toISOString(),
              });
            }
          }
        } catch {
          // Transient HEAD failures are ignored; subsequent notifications or poll retries reconcile.
        }
        if (!stopped && pendingSource) {
          currentSource = pendingSource;
          pendingSource = undefined;
        }
      }
    };
    reconciling = run(source).finally(() => {
      reconciling = undefined;
    });
  };

  const schedulePoll = (): void => {
    if (stopped) return;
    pollTimer = setTimeout(() => {
      pollTimer = undefined;
      if (stopped) return;
      requestReconcile('poll');
      schedulePoll();
    }, intervalMs);
  };

  const scheduleRetry = (): void => {
    if (stopped || retryTimer) return;
    const delayMs = retryMs;
    retryMs = Math.min(retryMs * 2, retryMaxMs);
    retryTimer = setTimeout(() => {
      retryTimer = undefined;
      if (!stopped) {
        void startChannel();
      }
    }, delayMs);
  };

  const startStreamingHttp = async (): Promise<void> => {
    if (stopped || streamingActive || !latestStreamingHttpUrl) return;
    streamingActive = true;
    let shouldRetry = false;
    try {
      const response = await authenticatedFetch(latestStreamingHttpUrl, {
        method: 'GET',
        headers: { Accept: 'text/turtle, text/plain, */*' },
        signal: stopController.signal,
      });
      if (stopped) {
        await response.body?.cancel().catch(() => undefined);
        return;
      }
      if (!response.ok || !response.body) {
        await response.body?.cancel().catch(() => undefined);
        shouldRetry = true;
        return;
      }
      retryMs = retryBaseMs;
      // Reconcile immediately on stream open to catch changes missed before subscribing.
      requestReconcile('streaming-http');

      const reader = response.body.getReader();
      activeReader = reader;
      try {
        while (!stopped) {
          const chunk = await reader.read();
          if (chunk.done || stopped) break;
          requestReconcile('streaming-http');
        }
      } finally {
        if (activeReader === reader) activeReader = undefined;
        await reader.cancel().catch(() => undefined);
        try {
          reader.releaseLock();
        } catch {
          // Ignore release failures when stream already closed.
        }
      }
      if (!stopped) shouldRetry = true;
    } catch {
      if (!stopped) shouldRetry = true;
    } finally {
      streamingActive = false;
      if (shouldRetry && !stopped) scheduleRetry();
    }
  };

  const connectWebSocket = (receiveFromUrl: string, factory: (url: string) => PodWatchWebSocketLike): void => {
    if (stopped) return;
    let socket: PodWatchWebSocketLike;
    try {
      socket = factory(receiveFromUrl);
    } catch {
      scheduleRetry();
      return;
    }

    let closed = false;
    const onOpen = (): void => {
      clearConnectTimer();
      retryMs = retryBaseMs;
      // Reconcile on open/reconnect to catch changes missed before the channel connected.
      requestReconcile('websocket');
    };
    const onMessage = (): void => {
      requestReconcile('websocket');
    };
    const onError = (): void => {
      // Wait for close event (or connect timeout) to schedule reconnect.
    };
    const detach = (): void => {
      socket.removeEventListener('open', onOpen);
      socket.removeEventListener('message', onMessage);
      socket.removeEventListener('error', onError);
      socket.removeEventListener('close', onClose);
    };
    const onClose = (): void => {
      if (closed) return;
      closed = true;
      clearConnectTimer();
      detach();
      if (activeSocket === socket) {
        activeSocket = undefined;
        activeSocketCleanup = undefined;
      }
      if (!stopped) scheduleRetry();
    };

    activeSocket = socket;
    activeSocketCleanup = detach;
    socket.addEventListener('open', onOpen);
    socket.addEventListener('message', onMessage);
    socket.addEventListener('error', onError);
    socket.addEventListener('close', onClose);

    connectTimer = setTimeout(() => {
      connectTimer = undefined;
      if (closed || stopped) return;
      try {
        socket.close(1000);
      } catch {
        onClose();
      }
    }, connectTimeoutMs);
  };

  const startChannel = async (): Promise<void> => {
    if (stopped || activeSocket || streamingActive) return;

    if (wsUnsupported) {
      if (latestStreamingHttpUrl) {
        void startStreamingHttp();
      }
      return;
    }

    const factory = options.webSocketFactory ?? defaultWebSocketFactory();
    if (!factory) {
      wsUnsupported = true;
      retryMs = retryBaseMs;
      if (latestStreamingHttpUrl) {
        void startStreamingHttp();
      }
      return;
    }

    const serviceUrl = new URL(WEBSOCKET_CHANNEL_SERVICE_PATH, topicUrl.origin).href;
    try {
      const response = await authenticatedFetch(serviceUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/ld+json',
          Accept: 'application/ld+json',
        },
        body: JSON.stringify({
          '@context': [NOTIFICATION_CONTEXT],
          type: WEBSOCKET_CHANNEL_TYPE,
          topic: topicHref,
        }),
        signal: AbortSignal.any([stopController.signal, AbortSignal.timeout(connectTimeoutMs)]),
      });
      if (stopped) {
        await response.body?.cancel().catch(() => undefined);
        return;
      }
      if (isUnsupportedStatus(response.status)) {
        await response.body?.cancel().catch(() => undefined);
        wsUnsupported = true;
        retryMs = retryBaseMs;
        if (latestStreamingHttpUrl) {
          void startStreamingHttp();
        }
        return;
      }
      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);
        scheduleRetry();
        return;
      }

      let payload: { receiveFrom?: unknown };
      try {
        payload = await response.json() as { receiveFrom?: unknown };
      } catch {
        scheduleRetry();
        return;
      }
      if (stopped) return;

      const validatedUrl = validateReceiveFromUrl(payload?.receiveFrom, topicUrl);
      if (!validatedUrl) {
        // Never connect to cross-origin, insecure, or malformed receiveFrom URLs;
        // do not log or expose receiveFrom in errors.
        scheduleRetry();
        return;
      }

      connectWebSocket(validatedUrl, factory);
    } catch {
      if (!stopped) scheduleRetry();
    }
  };

  try {
    let initialResponse: Response;
    try {
      initialResponse = await fetchHead();
    } catch (error) {
      if (stopped) {
        if (stopReason === 'timeout') throw stopError;
        if (stopReason === 'error') throw stopError;
        return;
      }
      throw error;
    }

    if (stopped) {
      if (stopReason === 'timeout') throw stopError;
      if (stopReason === 'error') throw stopError;
      return;
    }

    if (initialResponse.status === 401 || initialResponse.status === 403) {
      throw new CliCommandError(
        'resource_auth_failed',
        `Failed to watch ${topicHref}: HTTP ${initialResponse.status} ${initialResponse.statusText}`,
        1,
        { status: initialResponse.status, statusText: initialResponse.statusText },
      );
    }
    if (!initialResponse.ok && initialResponse.status !== 404) {
      throw new CliCommandError(
        'resource_read_failed',
        `Failed to HEAD ${topicHref}: HTTP ${initialResponse.status} ${initialResponse.statusText}`,
        1,
        { status: initialResponse.status, statusText: initialResponse.statusText },
      );
    }

    const initialSnapshot = initialResponse.status === 404
      ? { streamingHttpUrl: parseStreamingHttpLink(initialResponse.headers.get('link'), topicUrl) }
      : readSnapshot(initialResponse, topicUrl);
    lastEtag = initialSnapshot.etag;
    lastLastModified = initialSnapshot.lastModified;
    latestStreamingHttpUrl = initialSnapshot.streamingHttpUrl;

    if (options.ifNoneMatch !== undefined && !etagsEqual(initialSnapshot.etag, options.ifNoneMatch)) {
      await emitChange({
        resourceUrl: topicHref,
        ...(initialSnapshot.etag !== undefined ? { etag: initialSnapshot.etag } : {}),
        previousEtag: options.ifNoneMatch,
        ...(initialSnapshot.lastModified !== undefined ? { lastModified: initialSnapshot.lastModified } : {}),
        source: 'initial',
        observedAt: new Date(now()).toISOString(),
      });
    }

    if (stopped) {
      if (stopReason === 'timeout') throw stopError;
      if (stopReason === 'error') throw stopError;
      return;
    }

    schedulePoll();
    void startChannel();

    await done;

    if (stopReason === 'timeout' || stopReason === 'error') {
      throw stopError;
    }
  } finally {
    stop(stopReason ?? 'abort');
    options.signal?.removeEventListener('abort', onExternalAbort);
    const reader = activeReader;
    activeReader = undefined;
    if (reader) {
      await reader.cancel().catch(() => undefined);
    }
    await closeActiveSocket();
  }
}
