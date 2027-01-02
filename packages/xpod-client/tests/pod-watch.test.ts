import { describe, expect, it } from 'bun:test';
import { CliCommandError } from '../src/errors';
import {
  etagsEqual,
  normalizeEtag,
  parseStreamingHttpLink,
  STREAMING_HTTP_REL,
  validateReceiveFromUrl,
  watchPodResource,
  WEBSOCKET_CHANNEL_SERVICE_PATH,
  type PodWatchChangeEvent,
  type PodWatchWebSocketEventListener,
  type PodWatchWebSocketLike,
} from '../src/pod-watch';

class FakeWebSocket implements PodWatchWebSocketLike {
  public readyState = 0; // CONNECTING
  public readonly closeCalls: Array<{ code?: number; reason?: string }> = [];
  private readonly listeners = new Map<string, Set<PodWatchWebSocketEventListener>>();

  public constructor(public readonly url: string) {}

  public addEventListener(type: 'open' | 'message' | 'error' | 'close', listener: PodWatchWebSocketEventListener): void {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(listener);
  }

  public removeEventListener(type: 'open' | 'message' | 'error' | 'close', listener: PodWatchWebSocketEventListener): void {
    this.listeners.get(type)?.delete(listener);
  }

  public emitOpen(): void {
    this.readyState = 1;
    this.emit('open', {});
  }

  public emitMessage(data = '{}'): void {
    this.emit('message', { data });
  }

  public emitClose(): void {
    this.readyState = 3;
    this.emit('close', { code: 1000 });
  }

  public close(code?: number, reason?: string): void {
    this.closeCalls.push({ code, reason });
    this.readyState = 3;
    this.emit('close', { code, reason });
  }

  private emit(type: string, event: unknown): void {
    for (const listener of [...(this.listeners.get(type) ?? [])]) {
      listener(event);
    }
  }
}

function headResponse(etag?: string, extraHeaders: Record<string, string> = {}, status = 200): Response {
  const headers: Record<string, string> = { ...extraHeaders };
  if (etag !== undefined) headers.etag = etag;
  return new Response(null, { status, headers });
}

async function waitFor(condition: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) {
      throw new Error('Timed out waiting for condition');
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe('pod-watch helpers', () => {
  it('normalizes quoted and weak ETags cleanly', () => {
    expect(normalizeEtag('"v1"')).toBe('v1');
    expect(normalizeEtag('W/"v1"')).toBe('v1');
    expect(normalizeEtag(' v1 ')).toBe('v1');
    expect(normalizeEtag('W/v1')).toBe('v1');
    expect(normalizeEtag('')).toBeUndefined();
    expect(normalizeEtag(undefined)).toBeUndefined();

    expect(etagsEqual('"v1"', 'W/"v1"')).toBe(true);
    expect(etagsEqual('"v1"', 'v1')).toBe(true);
    expect(etagsEqual('"v1"', '"v2"')).toBe(false);
    expect(etagsEqual(undefined, undefined)).toBe(true);
    expect(etagsEqual(undefined, '"v1"')).toBe(false);
  });

  it('extracts only same-origin StreamingHTTPChannel2023 links without HTTPS downgrade', () => {
    const httpsTopic = new URL('https://pod.example/alice/doc.txt');
    const rel = STREAMING_HTTP_REL;
    expect(parseStreamingHttpLink(
      `<https://pod.example/.notifications/StreamingHTTPChannel2023/123>; rel="${rel}"`,
      httpsTopic,
    )).toBe('https://pod.example/.notifications/StreamingHTTPChannel2023/123');
    expect(parseStreamingHttpLink(
      `</.notifications/StreamingHTTPChannel2023/rel>; rel="other ${rel}"`,
      httpsTopic,
    )).toBe('https://pod.example/.notifications/StreamingHTTPChannel2023/rel');
    expect(parseStreamingHttpLink(
      `<https://evil.example/.notifications/StreamingHTTPChannel2023/123>; rel="${rel}"`,
      httpsTopic,
    )).toBeUndefined();
    expect(parseStreamingHttpLink(
      `<http://pod.example/.notifications/StreamingHTTPChannel2023/123>; rel="${rel}"`,
      httpsTopic,
    )).toBeUndefined();
    expect(parseStreamingHttpLink(
      `<https://user:pass@pod.example/.notifications/StreamingHTTPChannel2023/123>; rel="${rel}"`,
      httpsTopic,
    )).toBeUndefined();
  });

  it('validates same-origin ws/wss receiveFrom URLs strictly', () => {
    const httpsTopic = new URL('https://pod.example/alice/doc.txt');
    expect(validateReceiveFromUrl('wss://pod.example/.notifications/ws/abc', httpsTopic))
      .toBe('wss://pod.example/.notifications/ws/abc');
    expect(validateReceiveFromUrl('ws://pod.example/.notifications/ws/abc', httpsTopic)).toBeUndefined();
    expect(validateReceiveFromUrl('wss://evil.example/.notifications/ws/abc', httpsTopic)).toBeUndefined();
    expect(validateReceiveFromUrl('wss://pod.example:8443/.notifications/ws/abc', httpsTopic)).toBeUndefined();
    expect(validateReceiveFromUrl('wss://user:pw@pod.example/.notifications/ws/abc', httpsTopic)).toBeUndefined();
    expect(validateReceiveFromUrl('https://pod.example/.notifications/ws/abc', httpsTopic)).toBeUndefined();
    expect(validateReceiveFromUrl('not a url', httpsTopic)).toBeUndefined();

    const httpTopic = new URL('http://127.0.0.1:4000/alice/doc.txt');
    expect(validateReceiveFromUrl('ws://127.0.0.1:4000/.notifications/ws/abc', httpTopic))
      .toBe('ws://127.0.0.1:4000/.notifications/ws/abc');
    expect(validateReceiveFromUrl('ws://127.0.0.1:4001/.notifications/ws/abc', httpTopic)).toBeUndefined();
  });
});

describe('watchPodResource', () => {
  it('immediately emits source=initial when ifNoneMatch differs, and skips when equivalent', async () => {
    const topic = 'https://pod.example/alice/note.txt';
    const controller = new AbortController();
    const events: PodWatchChangeEvent[] = [];

    await watchPodResource({
      topic,
      ifNoneMatch: '"v1"',
      signal: controller.signal,
      now: () => Date.parse('2027-01-01T00:00:00.000Z'),
      authenticatedFetch: async (_url, init) => {
        expect(init?.method).toBe('HEAD');
        return headResponse('"v2"', { 'last-modified': 'Fri, 01 Jan 2027 00:00:00 GMT' });
      },
      webSocketFactory: () => {
        throw new Error('Should not open WebSocket after immediate abort');
      },
      onChange: (event) => {
        events.push(event);
        controller.abort();
      },
    });

    expect(events).toEqual([
      {
        resourceUrl: topic,
        etag: '"v2"',
        previousEtag: '"v1"',
        lastModified: 'Fri, 01 Jan 2027 00:00:00 GMT',
        source: 'initial',
        observedAt: '2027-01-01T00:00:00.000Z',
      },
    ]);

    // Weak/quoted equivalent must NOT emit immediately.
    const eqController = new AbortController();
    const eqEvents: PodWatchChangeEvent[] = [];
    const watchPromise = watchPodResource({
      topic,
      ifNoneMatch: 'W/"v2"',
      intervalMs: 60_000,
      signal: eqController.signal,
      authenticatedFetch: async (url, init) => {
        if (init?.method === 'HEAD') return headResponse('"v2"');
        return new Response(null, { status: 404 });
      },
      onChange: (event) => {
        eqEvents.push(event);
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 40));
    eqController.abort();
    await watchPromise;
    expect(eqEvents).toHaveLength(0);
  });

  it('triggers HEAD reconciliation on WebSocket push and closes with code 1000 on abort', async () => {
    const topic = 'https://pod.example/alice/status.txt';
    let currentEtag = '"v1"';
    const sockets: FakeWebSocket[] = [];
    const events: PodWatchChangeEvent[] = [];
    const controller = new AbortController();
    const subscriptionRequests: Array<{ url: string; body: unknown }> = [];

    const watchPromise = watchPodResource({
      topic,
      intervalMs: 60_000,
      signal: controller.signal,
      now: () => Date.parse('2027-01-01T00:00:05.000Z'),
      authenticatedFetch: async (url, init) => {
        if (init?.method === 'HEAD') return headResponse(currentEtag);
        if (init?.method === 'POST') {
          subscriptionRequests.push({ url, body: JSON.parse(String(init.body)) });
          return new Response(
            JSON.stringify({ receiveFrom: 'wss://pod.example/.notifications/WebSocketChannel2023/ch-1' }),
            { status: 200, headers: { 'content-type': 'application/ld+json' } },
          );
        }
        throw new Error(`Unexpected fetch: ${init?.method} ${url}`);
      },
      webSocketFactory: (url) => {
        const socket = new FakeWebSocket(url);
        sockets.push(socket);
        return socket;
      },
      onChange: (event) => {
        events.push(event);
      },
    });

    await waitFor(() => sockets.length === 1);
    expect(subscriptionRequests).toHaveLength(1);
    expect(subscriptionRequests[0].url).toBe(`https://pod.example${WEBSOCKET_CHANNEL_SERVICE_PATH}`);
    expect(subscriptionRequests[0].body).toEqual({
      '@context': ['https://www.w3.org/ns/solid/notification/v1'],
      type: 'http://www.w3.org/ns/solid/notifications#WebSocketChannel2023',
      topic,
    });

    const socket = sockets[0];
    socket.emitOpen();
    // Duplicate/no-op notification must NOT emit when ETag is unchanged.
    socket.emitMessage();
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(events).toHaveLength(0);

    // Real update triggers HEAD reconciliation and emits.
    currentEtag = '"v2"';
    socket.emitMessage();
    await waitFor(() => events.length === 1);
    expect(events[0]).toEqual({
      resourceUrl: topic,
      etag: '"v2"',
      previousEtag: '"v1"',
      source: 'websocket',
      observedAt: '2027-01-01T00:00:05.000Z',
    });

    controller.abort();
    await watchPromise;
    expect(socket.closeCalls).toEqual([{ code: 1000, reason: undefined }]);
  });

  for (const status of [404, 405] as const) {
    it(`falls back to StreamingHTTPChannel2023 when WebSocket channel returns HTTP ${status}`, async () => {
      const topic = 'https://pod.example/alice/stream.txt';
      const streamUrl = 'https://pod.example/.notifications/StreamingHTTPChannel2023/s1';
      let currentEtag = '"s-v1"';
      let streamController!: ReadableStreamDefaultController<Uint8Array>;
      const events: PodWatchChangeEvent[] = [];
      const controller = new AbortController();
      let streamOpened = false;

      const watchPromise = watchPodResource({
        topic,
        intervalMs: 60_000,
        signal: controller.signal,
        authenticatedFetch: async (url, init) => {
          if (init?.method === 'HEAD') {
            return headResponse(currentEtag, {
              link: `<${streamUrl}>; rel="${STREAMING_HTTP_REL}"`,
            });
          }
          if (init?.method === 'POST') {
            return new Response(null, { status });
          }
          if (init?.method === 'GET' && url === streamUrl) {
            streamOpened = true;
            const stream = new ReadableStream<Uint8Array>({
              start(ctrl) {
                streamController = ctrl;
              },
            });
            return new Response(stream, { status: 200 });
          }
          throw new Error(`Unexpected request: ${init?.method} ${url}`);
        },
        webSocketFactory: () => {
          throw new Error('WebSocket should not be constructed when unsupported');
        },
        onChange: (event) => {
          events.push(event);
          controller.abort();
        },
      });

      await waitFor(() => streamOpened);
      currentEtag = '"s-v2"';
      streamController.enqueue(new TextEncoder().encode('event\n'));
      await watchPromise;

      expect(events).toHaveLength(1);
      expect(events[0].source).toBe('streaming-http');
      expect(events[0].etag).toBe('"s-v2"');
      expect(events[0].previousEtag).toBe('"s-v1"');
    });
  }

  it('reconciles via periodic poll fallback when notifications are missed', async () => {
    const topic = 'https://pod.example/alice/poll.txt';
    let currentEtag = '"p1"';
    const events: PodWatchChangeEvent[] = [];
    const controller = new AbortController();

    const watchPromise = watchPodResource({
      topic,
      intervalMs: 30,
      retryBaseMs: 500,
      signal: controller.signal,
      authenticatedFetch: async (_url, init) => {
        if (init?.method === 'HEAD') return headResponse(currentEtag);
        return new Response(null, { status: 404 });
      },
      onChange: (event) => {
        events.push(event);
        controller.abort();
      },
    });

    currentEtag = '"p2"';
    await watchPromise;
    expect(events).toHaveLength(1);
    expect(events[0].source).toBe('poll');
    expect(events[0].etag).toBe('"p2"');
    expect(events[0].previousEtag).toBe('"p1"');
  });

  it('rejects cleanly with CliCommandError(timeout) and closes WebSocket with code 1000', async () => {
    const topic = 'https://pod.example/alice/timeout.txt';
    const sockets: FakeWebSocket[] = [];

    let caught: unknown;
    try {
      await watchPodResource({
        topic,
        intervalMs: 60_000,
        timeoutMs: 80,
        authenticatedFetch: async (_url, init) => {
          if (init?.method === 'HEAD') return headResponse('"same"');
          return new Response(
            JSON.stringify({ receiveFrom: 'wss://pod.example/.notifications/ws/t1' }),
            { status: 200, headers: { 'content-type': 'application/ld+json' } },
          );
        },
        webSocketFactory: (url) => {
          const socket = new FakeWebSocket(url);
          sockets.push(socket);
          queueMicrotask(() => socket.emitOpen());
          return socket;
        },
        onChange: () => {
          throw new Error('Should not fire');
        },
      });
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(CliCommandError);
    expect((caught as CliCommandError).code).toBe('timeout');
    expect(sockets).toHaveLength(1);
    expect(sockets[0].closeCalls).toEqual([{ code: 1000, reason: undefined }]);
  });

  it('rejects cross-origin receiveFrom URLs without constructing a WebSocket', async () => {
    const topic = 'https://pod.example/alice/security.txt';
    const controller = new AbortController();
    let wsFactoryCalled = false;

    const watchPromise = watchPodResource({
      topic,
      intervalMs: 60_000,
      retryBaseMs: 5_000,
      signal: controller.signal,
      authenticatedFetch: async (_url, init) => {
        if (init?.method === 'HEAD') return headResponse('"v1"');
        return new Response(
          JSON.stringify({ receiveFrom: 'wss://attacker.example/.notifications/ws/steal?tok=secret' }),
          { status: 200, headers: { 'content-type': 'application/ld+json' } },
        );
      },
      webSocketFactory: () => {
        wsFactoryCalled = true;
        throw new Error('Must never connect to cross-origin URL');
      },
      onChange: () => undefined,
    });

    await new Promise((resolve) => setTimeout(resolve, 50));
    controller.abort();
    await watchPromise;
    expect(wsFactoryCalled).toBe(false);
  });

  it('reconnects with capped exponential backoff after unexpected WebSocket close', async () => {
    const topic = 'https://pod.example/alice/reconnect.txt';
    const sockets: FakeWebSocket[] = [];
    const controller = new AbortController();

    const watchPromise = watchPodResource({
      topic,
      intervalMs: 60_000,
      retryBaseMs: 25,
      retryMaxMs: 50,
      signal: controller.signal,
      authenticatedFetch: async (_url, init) => {
        if (init?.method === 'HEAD') return headResponse('"v1"');
        return new Response(
          JSON.stringify({ receiveFrom: 'wss://pod.example/.notifications/ws/r1' }),
          { status: 200, headers: { 'content-type': 'application/ld+json' } },
        );
      },
      webSocketFactory: (url) => {
        const socket = new FakeWebSocket(url);
        sockets.push(socket);
        return socket;
      },
      onChange: () => undefined,
    });

    await waitFor(() => sockets.length === 1);
    sockets[0].emitClose();
    await waitFor(() => sockets.length === 2);
    controller.abort();
    await watchPromise;
    expect(sockets[1].closeCalls).toEqual([{ code: 1000, reason: undefined }]);
  });

  it('fails fast on 401/403 from initial HEAD without opening channels', async () => {
    const topic = 'https://pod.example/alice/private.txt';
    let caught: unknown;
    try {
      await watchPodResource({
        topic,
        authenticatedFetch: async () => new Response(null, { status: 403, statusText: 'Forbidden' }),
        onChange: () => undefined,
      });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(CliCommandError);
    expect((caught as CliCommandError).code).toBe('resource_auth_failed');
  });
});
