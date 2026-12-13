import { createServer, type Server } from 'node:http';

import { afterEach, beforeAll, describe, expect, it } from 'vitest';

import { GatewayProtocolError } from '../../../src/api/ai-gateway/errors';
import { PiAnthropicMessagesRuntimeAdapter } from '../../../src/api/ai-gateway/providers/PiAnthropicMessagesRuntimeAdapter';
import { PiCompatibleChatRuntimeAdapter } from '../../../src/api/ai-gateway/providers/PiCompatibleChatRuntimeAdapter';
import { PiOpenAiResponsesRuntimeAdapter } from '../../../src/api/ai-gateway/providers/PiOpenAiResponsesRuntimeAdapter';
import { loadPiSubpath } from '../../../src/api/ai-gateway/providers/PiRuntimeSupport';
import { DEFAULT_INFERENCE_IDLE_MS, StreamLiveness } from '../../../src/api/ai-gateway/StreamLiveness';
import type { GatewayEvent, GatewayRequest } from '../../../src/api/ai-gateway/types';
import { DEFAULT_PROVIDER_HTTP_TIMEOUT_MS } from '../../../src/api/service/provider-http-policy';
import { ProviderHttpTransport } from '../../../src/api/service/provider-http-transport';

/*
 * Direct Pi inference regression: ProviderHttpTransport's ordinary 30 s deadline used to wrap the
 * whole response body, so a healthy long answer was cut off mid-stream. These tests use a real
 * loopback HTTP server with small but real windows, so the pinned transport, the socket and pi's
 * SSE parser all run their production async machinery. They assert the inference-only liveness
 * contract: headers, the first business event and each later gap are bounded, while total elapsed
 * time is not.
 */

const HEADER_MS = 1_000;
const IDLE_MS = 500;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function sse(payload: Record<string, unknown>): string {
  return `data: ${JSON.stringify(payload)}\n\n`;
}

function anthropicFrame(payload: Record<string, unknown>): string {
  return `event: ${String(payload.type)}\ndata: ${JSON.stringify(payload)}\n\n`;
}

function chatRequest(): GatewayRequest {
  return {
    model: 'linx-lite',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }],
    tools: [],
    stream: true,
    protocolExtensions: {},
  };
}

function anthropicRequest(): GatewayRequest {
  return {
    model: 'claude-sonnet-4-5-20250929',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }],
    tools: [],
    stream: true,
    protocolExtensions: {},
  };
}

function responsesRequest(): GatewayRequest {
  return {
    model: 'gpt-5',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }],
    tools: [],
    stream: true,
    protocolExtensions: {},
  };
}

interface Upstream {
  origin: string;
  /** Every HTTP request the adapter actually opened, in order. */
  requests: number[];
  close(): Promise<void>;
}

type Handler = (request: {
  write(frame: string): void;
  /** End the response normally. */
  end(): void;
  /** Resolves once the socket is closed, however the request ends. */
  closed: Promise<void>;
}) => void | Promise<void>;

/**
 * A loopback SSE upstream. It records each attempt, so a test can prove one attempt and one
 * upstream close, and it exposes writes so it controls exactly when bytes become available.
 */
async function upstream(handler: Handler): Promise<Upstream> {
  const requests: number[] = [];
  const server: Server = createServer((_request, response) => {
    requests.push(Date.now());
    response.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-cache',
      connection: 'keep-alive',
    });
    let ended = false;
    const end = (): void => {
      if (ended) return;
      ended = true;
      response.end();
    };
    const closed = new Promise<void>((resolve) => {
      response.on('close', () => resolve());
    });
    handler({
      write: (frame) => response.write(frame),
      end,
      closed,
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.on('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('test_upstream_not_listening');
  const origin = `http://127.0.0.1:${address.port}`;
  return {
    origin,
    requests,
    close: () => new Promise<void>((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
      server.closeAllConnections();
    }),
  };
}

function transportFor(upstreamServer: Upstream): ProviderHttpTransport {
  return new ProviderHttpTransport({
    resolver: async() => [{ address: '127.0.0.1', family: 4 }],
    allowedPrivateOrigins: [upstreamServer.origin],
  });
}

interface AdapterCase {
  name: string;
  build(origin: string, transport: ProviderHttpTransport): AsyncIterable<GatewayEvent>;
  startFrames: string[];
  textFrame(text: string): string;
  finishFrames: string[];
  expectedStart: GatewayEvent;
  expectedText(text: string): GatewayEvent;
  expectedCompleted: GatewayEvent;
}

const CHAT_START = [
  sse({ id: 'chatcmpl-live', choices: [{ index: 0, delta: { role: 'assistant' } }] }),
];
const CHAT_FINISH = [
  sse({ id: 'chatcmpl-live', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }),
  'data: [DONE]\n\n',
];
const ANTHROPIC_START = [
  anthropicFrame({
    type: 'message_start',
    message: {
      id: 'msg_live',
      type: 'message',
      role: 'assistant',
      model: 'claude-sonnet-4-5-20250929',
      content: [],
      usage: { input_tokens: 1, output_tokens: 0 },
    },
  }),
  anthropicFrame({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }),
];
const ANTHROPIC_FINISH = [
  anthropicFrame({ type: 'content_block_stop', index: 0 }),
  anthropicFrame({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 3 } }),
  anthropicFrame({ type: 'message_stop' }),
];
const RESPONSES_START = [
  sse({ type: 'response.created', response: { id: 'resp_live' } }),
  sse({ type: 'response.output_item.added', output_index: 0, item: { id: 'msg_live', type: 'message' } }),
];
const RESPONSES_FINISH = [
  sse({ type: 'response.output_item.done', output_index: 0, item: { id: 'msg_live', type: 'message' } }),
  sse({ type: 'response.completed', response: { id: 'resp_live', status: 'completed' } }),
];

const ADAPTERS: AdapterCase[] = [
  {
    name: 'compatible Chat Completions',
    build: (origin, transport) => new PiCompatibleChatRuntimeAdapter({
      provider: 'platform-x',
      defaultBaseUrl: origin,
      safeBaseUrls: [origin],
      allowCredentialBaseUrl: true,
      transport,
      headerTimeoutMs: HEADER_MS,
      inferenceIdleMs: IDLE_MS,
    }).execute({ request: chatRequest(), apiKey: 'sk-liveness-secret' }),
    startFrames: CHAT_START,
    textFrame: (text) => sse({ id: 'chatcmpl-live', choices: [{ index: 0, delta: { content: text } }] }),
    finishFrames: CHAT_FINISH,
    expectedStart: { type: 'response.started', id: 'chatcmpl-live' },
    expectedText: (text) => ({ type: 'text.delta', text }),
    expectedCompleted: { type: 'response.completed', finishReason: 'stop' },
  },
  {
    name: 'Anthropic Messages',
    build: (origin, transport) => new PiAnthropicMessagesRuntimeAdapter({
      provider: 'anthropic',
      defaultBaseUrl: origin,
      safeBaseUrls: [origin],
      allowCredentialBaseUrl: true,
      transport,
      headerTimeoutMs: HEADER_MS,
      inferenceIdleMs: IDLE_MS,
    }).execute({ request: anthropicRequest(), apiKey: 'sk-ant-liveness-secret' }),
    startFrames: ANTHROPIC_START,
    textFrame: (text) => anthropicFrame({
      type: 'content_block_delta',
      index: 0,
      delta: { type: 'text_delta', text },
    }),
    finishFrames: ANTHROPIC_FINISH,
    expectedStart: { type: 'response.started', id: 'msg_live' },
    expectedText: (text) => ({ type: 'text.delta', text }),
    expectedCompleted: { type: 'response.completed', finishReason: 'end_turn' },
  },
  {
    name: 'OpenAI Responses',
    build: (origin, transport) => new PiOpenAiResponsesRuntimeAdapter({
      defaultBaseUrl: origin,
      safeBaseUrls: [origin],
      transport,
      headerTimeoutMs: HEADER_MS,
      inferenceIdleMs: IDLE_MS,
    }).execute({ request: responsesRequest(), apiKey: 'sk-openai-liveness-secret' }),
    startFrames: RESPONSES_START,
    textFrame: (text) => sse({ type: 'response.output_text.delta', output_index: 0, delta: text }),
    finishFrames: RESPONSES_FINISH,
    expectedStart: { type: 'response.started', id: 'resp_live' },
    expectedText: (text) => ({ type: 'text.delta', text }),
    expectedCompleted: { type: 'response.completed', finishReason: 'completed' },
  },
];

type SingleIterator = AsyncIterable<GatewayEvent>;

function remaining(iterator: AsyncIterator<GatewayEvent>): SingleIterator {
  return { [Symbol.asyncIterator]: () => iterator };
}

async function collect(iterator: AsyncIterator<GatewayEvent>): Promise<GatewayEvent[]> {
  const events: GatewayEvent[] = [];
  for (;;) {
    const result = await iterator.next();
    if (result.done) return events;
    events.push(result.value);
  }
}

async function rejection(iterable: SingleIterator): Promise<GatewayProtocolError> {
  try {
    for await (const _event of iterable) {
      // Drain until the expected termination.
    }
  } catch (error) {
    expect(error).toBeInstanceOf(GatewayProtocolError);
    return error as GatewayProtocolError;
  }
  throw new Error('expected the stream to fail');
}

describe('direct Pi inference liveness', () => {
  const servers: Upstream[] = [];

  beforeAll(async() => {
    // Warm the lazily imported pi-ai protocol modules once so a first dynamic import is never
    // mistaken for a deadline failure.
    await Promise.all([
      loadPiSubpath('api/anthropic-messages'),
      loadPiSubpath('api/openai-completions'),
      loadPiSubpath('api/openai-responses'),
      loadPiSubpath('utils/transcript'),
    ]);
  });

  afterEach(async() => {
    await Promise.all(servers.splice(0).map(async(server) => server.close()));
  });

  async function serve(handler: Handler): Promise<Upstream> {
    const server = await upstream(handler);
    servers.push(server);
    return server;
  }

  for (const adapterCase of ADAPTERS) {
    it(`keeps ${adapterCase.name} alive past the idle window and delivers the normal stop`, async() => {
      const server = await serve(async({ write, end }) => {
        for (const frame of adapterCase.startFrames) write(frame);
        // Five text frames ~140 ms apart: ~700 ms total, past the 500 ms idle window, while every
        // individual gap stays inside it. No fixed total deadline may cut the answer.
        for (const text of ['a', 'b', 'c', 'd', 'e']) {
          await sleep(140);
          write(adapterCase.textFrame(text));
        }
        for (const frame of adapterCase.finishFrames) write(frame);
        end();
      });
      const startedAt = Date.now();
      const events = await collect(
        adapterCase.build(server.origin, transportFor(server))[Symbol.asyncIterator](),
      );

      expect(Date.now() - startedAt).toBeGreaterThan(IDLE_MS);
      expect(events[0]).toEqual(adapterCase.expectedStart);
      expect(events.filter((event) => event.type === 'text.delta')).toEqual(
        ['a', 'b', 'c', 'd', 'e'].map((text) => adapterCase.expectedText(text)),
      );
      expect(events[events.length - 1]).toEqual(adapterCase.expectedCompleted);
      // One request, no replay, no fallback.
      expect(server.requests).toHaveLength(1);
    });
  }

  it('does not renew the window on comments, empty frames or keepalives', async() => {
    const chat = ADAPTERS[0]!;
    const server = await serve(async({ write }) => {
      write(chat.startFrames[0]!);
      // Chatter keeps arriving for longer than the first-event window, but no semantic output.
      // A comment line, a whitespace-only line and a chunk boundary carrying no frame must all
      // be inert: none of them proves the model is still producing an answer.
      for (let index = 0; index < 8; index += 1) {
        await sleep(90);
        write(': keepalive\n\n');
        write('   \n');
        write('\n\n');
      }
    });
    const error = await rejection(chat.build(server.origin, transportFor(server)));
    expect(error.message).toBe('Provider stream timed out waiting for upstream activity');
    expect(error.status).toBe(504);
    expect(error.details).toMatchObject({ timeoutPhase: 'event' });
    expect(server.requests).toHaveLength(1);
  });

  it('does not let the protocol-start frame renew the first-event window', async() => {
    const responses = ADAPTERS[2]!;
    const server = await serve(async({ write }) => {
      // The protocol start announces the response id, so it is a real public event; it still
      // proves nothing about model output and must not renew the first-business-event window.
      write(responses.startFrames[0]!);
      await sleep(IDLE_MS / 2);
      write(': still here\n\n');
    });
    const iterator = responses.build(server.origin, transportFor(server))[Symbol.asyncIterator]();
    expect((await iterator.next()).value).toEqual(responses.expectedStart);

    const error = await rejection(remaining(iterator));
    expect(error.status).toBe(504);
    expect(error.details).toMatchObject({ timeoutPhase: 'event' });
  });

  it('renews the window on reasoning progress before any text', async() => {
    const chat = ADAPTERS[0]!;
    const server = await serve(async({ write, end }) => {
      write(chat.startFrames[0]!);
      for (const reasoning of ['plan ', 'more ', 'done']) {
        await sleep(IDLE_MS - 150);
        write(sse({
          id: 'chatcmpl-live',
          choices: [{ index: 0, delta: { reasoning_content: reasoning } }],
        }));
      }
      for (const frame of chat.finishFrames) write(frame);
      end();
    });
    const events = await collect(chat.build(server.origin, transportFor(server))[Symbol.asyncIterator]());
    expect(events.filter((event) => event.type === 'reasoning.delta')).toEqual([
      { type: 'reasoning.delta', text: 'plan ', blockIndex: 0 },
      { type: 'reasoning.delta', text: 'more ', blockIndex: 0 },
      { type: 'reasoning.delta', text: 'done', blockIndex: 0 },
    ]);
    expect(events[events.length - 1]).toEqual(chat.expectedCompleted);
    expect(server.requests).toHaveLength(1);
  });

  it('renews the window on tool argument progress', async() => {
    const responses = ADAPTERS[2]!;
    const server = await serve(async({ write, end }) => {
      write(responses.startFrames[0]!);
      write(sse({
        type: 'response.output_item.added',
        output_index: 0,
        item: { id: 'fc_live', type: 'function_call', call_id: 'call_live', name: 'lookup' },
      }));
      for (const delta of ['{"q":', '"xpod"', '}']) {
        await sleep(IDLE_MS - 150);
        write(sse({ type: 'response.function_call_arguments.delta', output_index: 0, delta }));
      }
      write(sse({ type: 'response.output_item.done', output_index: 0, item: {
        id: 'fc_live',
        type: 'function_call',
        call_id: 'call_live',
        name: 'lookup',
        arguments: '{"q":"xpod"}',
      } }));
      write(sse({ type: 'response.completed', response: { id: 'resp_live', status: 'completed' } }));
      end();
    });
    const events = await collect(responses.build(server.origin, transportFor(server))[Symbol.asyncIterator]());
    expect(events.filter((event) => event.type === 'tool.arguments.delta')).toHaveLength(3);
    expect(events[events.length - 1]).toEqual(responses.expectedCompleted);
    expect(server.requests).toHaveLength(1);
  });

  it('bounds the header wait with the ordinary provider deadline', async() => {
    const chat = ADAPTERS[0]!;
    // Accept the connection but never send response headers.
    const server = await serve(() => undefined);
    const startedAt = Date.now();
    const error = await rejection(chat.build(server.origin, transportFor(server)));
    const elapsed = Date.now() - startedAt;

    expect(error.message).toBe('Provider request timed out before response headers');
    expect(error.status).toBe(502);
    expect(error.details).toMatchObject({ timeoutPhase: 'response' });
    // Explicit bounded contract: the header phase keeps the ordinary provider deadline and does
    // not inherit the inference activity window.
    expect(elapsed).toBeGreaterThanOrEqual(HEADER_MS - 50);
    expect(elapsed).toBeLessThan(HEADER_MS + 1_500);
    expect(server.requests).toHaveLength(1);
  });

  it('closes the upstream on caller abort, reports the caller reason and keeps one attempt', async() => {
    // Responses announces the response id before any business output, so the caller can cancel
    // while the adapter is genuinely waiting on the upstream rather than on a buffered event.
    const responses = ADAPTERS[2]!;
    let upstreamClosed!: Promise<void>;
    const server = await serve(async({ write, closed }) => {
      upstreamClosed = closed;
      write(responses.startFrames[0]!);
    });
    const controller = new AbortController();
    const request = new PiOpenAiResponsesRuntimeAdapter({
      defaultBaseUrl: server.origin,
      safeBaseUrls: [server.origin],
      transport: transportFor(server),
      headerTimeoutMs: HEADER_MS,
      inferenceIdleMs: IDLE_MS,
    }).execute({
      request: responsesRequest(),
      apiKey: 'sk-openai-liveness-secret',
      signal: controller.signal,
    })[Symbol.asyncIterator]();

    expect((await request.next()).value).toEqual(responses.expectedStart);
    const abortedAt = Date.now();
    controller.abort();
    const settled = await request.next().then(
      (value) => ({ ok: true as const, value }),
      (error: unknown) => ({ ok: false as const, error }),
    );
    if (settled.ok) throw new Error('expected the stream to abort');
    expect((settled.error as Error).name).toBe('AbortError');
    // The caller's cancellation, not the 1 s inference window, ended the turn.
    expect(Date.now() - abortedAt).toBeLessThan(IDLE_MS);
    await upstreamClosed;
    expect(server.requests).toHaveLength(1);
  });

  it('reports inactivity after real progress instead of replaying the turn', async() => {
    const chat = ADAPTERS[0]!;
    const server = await serve(async({ write }) => {
      write(chat.startFrames[0]!);
      await sleep(100);
      write(chat.textFrame('partial'));
      // Then only chatter; the activity window must still end the turn.
      for (let index = 0; index < 6; index += 1) {
        await sleep(90);
        write(': keepalive\n\n');
      }
    });
    const iterator = chat.build(server.origin, transportFor(server))[Symbol.asyncIterator]();
    expect((await iterator.next()).value).toEqual(chat.expectedStart);
    expect((await iterator.next()).value).toEqual({ type: 'text.delta', text: 'partial' });

    const error = await rejection(remaining(iterator));
    expect(error.status).toBe(504);
    expect(error.details).toMatchObject({ timeoutPhase: 'activity' });
    // No replay and no second upstream attempt after real output.
    expect(server.requests).toHaveLength(1);
  });

  it('preserves the provider status and Retry-After when the error body stalls', async() => {
    // A real provider answered 429 with Retry-After but never finishes the body. The HTTP
    // envelope must outrank the coincident liveness expiry instead of becoming a 504.
    const transport = new ProviderHttpTransport({
      fetch: (async() => new Response(new ReadableStream<Uint8Array>({ start() { /* stalls */ } }), {
        status: 429,
        headers: { 'content-type': 'application/json', 'retry-after': '17' },
      })) as unknown as typeof fetch,
      resolver: async() => [{ address: '93.184.216.34', family: 4 }],
    });
    const error = await rejection(new PiCompatibleChatRuntimeAdapter({
      provider: 'platform-x',
      defaultBaseUrl: 'https://api.example/v1',
      safeBaseUrls: ['https://api.example/v1'],
      transport,
      headerTimeoutMs: HEADER_MS,
      inferenceIdleMs: IDLE_MS,
    }).execute({ request: chatRequest(), apiKey: 'sk-liveness-secret' }));
    expect(error.status).toBe(429);
    expect(error.details).toMatchObject({
      providerStatusCode: 429,
      classification: 'rate_limited',
      retryAfter: '17',
    });
  });
});

describe('StreamLiveness phase budgets', () => {
  it('applies the header budget, then the activity budget', async() => {
    const header = new StreamLiveness({ responseMs: 40, eventMs: 200, activityMs: 200 });
    await sleep(80);
    expect(header.expired).toBe(true);
    expect(header.timedOutPhase).toBe('response');
    header.dispose();

    const activity = new StreamLiveness({ responseMs: 200, eventMs: 200, activityMs: 40 });
    activity.responseReceived();
    for (let index = 0; index < 4; index += 1) {
      activity.progress();
      await sleep(20);
      expect(activity.expired).toBe(false);
    }
    await sleep(60);
    expect(activity.expired).toBe(true);
    expect(activity.timedOutPhase).toBe('activity');
    activity.dispose();
  });

  it('stops its timer and listener when disposed', async() => {
    const controller = new AbortController();
    const liveness = new StreamLiveness(30, controller.signal);
    liveness.dispose();
    await sleep(60);
    expect(liveness.expired).toBe(false);
    expect(liveness.signal.aborted).toBe(false);
    // A disposed guard no longer forwards the caller's cancellation.
    controller.abort();
    expect(liveness.signal.aborted).toBe(false);
  });
});

describe('ProviderHttpTransport deadline ownership', () => {
  it('still applies the ordinary deadline to a raw request and its body', async() => {
    const body = new ReadableStream<Uint8Array>({ start() { /* stays open */ } });
    const transport = new ProviderHttpTransport({
      fetch: (async() => new Response(body, { status: 200 })) as unknown as typeof fetch,
      resolver: async() => [{ address: '93.184.216.34', family: 4 }],
    });
    const response = await transport.request({
      url: 'https://api.example/v1/models',
      timeoutMs: 50,
    });
    await expect(response.text()).rejects.toThrow('provider_request_timeout');
  });

  it('keeps the ordinary 30 s provider deadline as the default outside inference', async() => {
    // Inference is the only caller that opts into a renewed liveness budget; the transport's
    // default for discovery, quota and other ordinary requests is unchanged.
    expect(DEFAULT_PROVIDER_HTTP_TIMEOUT_MS).toBe(30_000);
    expect(DEFAULT_INFERENCE_IDLE_MS).toBe(60_000);

    // Passing a caller signal is not enough to take over the deadline: only `deadline: 'caller'`
    // is opt-in, so an ordinary request still expires on the transport's own timer.
    const body = new ReadableStream<Uint8Array>({ start() { /* stays open */ } });
    const transport = new ProviderHttpTransport({
      fetch: (async() => new Response(body, { status: 200 })) as unknown as typeof fetch,
      resolver: async() => [{ address: '93.184.216.34', family: 4 }],
    });
    const caller = new AbortController();
    const response = await transport.request({
      url: 'https://api.example/v1/models',
      timeoutMs: 50,
      signal: caller.signal,
    });
    await expect(response.text()).rejects.toThrow('provider_request_timeout');
  });

  it('honours a caller-owned liveness signal for streaming inference only', async() => {
    let upstreamSignal: AbortSignal | undefined;
    // Healthy HTTP 200 whose body stays open: only the supplied deadline may end it.
    const body = new ReadableStream<Uint8Array>({ start() { /* stays open */ } });
    const transport = new ProviderHttpTransport({
      fetch: (async(_input: Parameters<typeof fetch>[0], init?: RequestInit) => {
        upstreamSignal = init?.signal ?? undefined;
        return new Response(body, { status: 200 });
      }) as unknown as typeof fetch,
      resolver: async() => [{ address: '93.184.216.34', family: 4 }],
    });
    const liveness = new StreamLiveness({ responseMs: 5_000, eventMs: 5_000, activityMs: 5_000 });
    await transport.request({
      url: 'https://api.example/v1/chat/completions',
      // The transport's own deadline would fire long before the liveness window.
      timeoutMs: 40,
      deadline: 'caller',
      signal: liveness.signal,
    });
    liveness.responseReceived();
    await sleep(150);
    // Past the transport timeout the signal is still the caller's and has not expired.
    expect(liveness.expired).toBe(false);
    expect(upstreamSignal?.aborted).toBe(false);
    liveness.dispose();
  });

  it('rejects a caller-owned deadline without a signal', async() => {
    const transport = new ProviderHttpTransport({
      fetch: (async() => new Response(null, { status: 204 })) as unknown as typeof fetch,
      resolver: async() => [{ address: '93.184.216.34', family: 4 }],
    });
    await expect(transport.request({
      url: 'https://api.example/v1/chat/completions',
      deadline: 'caller',
    })).rejects.toThrow('provider_request_deadline_requires_signal');
  });
});
