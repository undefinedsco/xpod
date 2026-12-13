import { PassThrough } from 'node:stream';
import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';

import { AiGatewayService, type GatewayCredentialStore } from '../../src/api/ai-gateway/AiGatewayService';
import { registerAiGatewayRoutes } from '../../src/api/handlers/AiGatewayHandler';
import { ChatCompletionsFrontend } from '../../src/api/ai-gateway/protocol';
import type { CredentialVault } from '../../src/api/ai-gateway/credentials/CredentialVault';
import type { EncryptedCredentialSecret } from '../../src/api/ai-gateway/credentials/KeyWrapper';
import { createDefaultProviderRegistry } from '../../src/api/ai-gateway/providers/ProviderRegistry';
import { ProviderRuntimeRegistry } from '../../src/api/ai-gateway/providers/ProviderRuntimeRegistry';
import { InMemorySessionAffinityStore } from '../../src/api/ai-gateway/routing/InMemorySessionAffinityStore';
import { ModelRouter } from '../../src/api/ai-gateway/routing/ModelRouter';
import type { GatewayEvent } from '../../src/api/ai-gateway/types';
import type { AuthenticatedRequest } from '../../src/api/middleware/AuthMiddleware';
import type { ApiServer } from '../../src/api/ApiServer';
import { ProviderHttpTransport } from '../../src/api/service/provider-http-transport';

const WEB_ID = 'https://id.example/alice/profile/card#me';

function encrypted(provider: string): EncryptedCredentialSecret {
  return {
    algorithm: 'AES-256-GCM',
    aadPurpose: 'xpod-ai-connections-test',
    aadVersion: 'v1',
    ciphertext: 'ciphertext',
    nonce: 'nonce',
    webId: WEB_ID,
    credentialIri: `https://pod.example/settings/ai-connections.ttl#${provider}`,
    provider,
    dekWrapAlgorithm: 'test',
    keyId: 'test',
    wrappedDek: 'wrapped',
  };
}

async function eventually(assertion: () => void, timeoutMs = 1_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  while (Date.now() <= deadline) {
    try {
      assertion();
      return;
    } catch (error) {
      lastError = error;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  }
  throw lastError;
}

function request(path: string, body: unknown): AuthenticatedRequest {
  const req = new PassThrough() as PassThrough & AuthenticatedRequest;
  req.method = 'POST';
  req.url = path;
  req.headers = { host: 'localhost' };
  req.auth = {
    type: 'solid',
    webId: WEB_ID,
    accountId: WEB_ID,
    scopes: ['models:read', 'inference:write'],
    viaGatewayApiKey: true,
  };
  req.end(JSON.stringify(body));
  return req;
}

function response(): any {
  const emitter = new EventEmitter();
  return Object.assign(emitter, {
    statusCode: 0,
    headers: {} as Record<string, string>,
    chunks: [] as string[],
    ended: false,
    writableEnded: false,
    destroyed: false,
    headersSent: false,
    setHeader(this: any, name: string, value: string) {
      this.headers[name.toLowerCase()] = value;
    },
    write(this: any, chunk: unknown) {
      this.headersSent = true;
      this.chunks.push(Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk));
      return true;
    },
    end(this: any, payload?: unknown) {
      if (payload !== undefined) {
        this.write(payload);
      }
      this.ended = true;
      this.writableEnded = true;
      this.body = this.chunks.join('');
    },
  });
}

function createServer(): { server: ApiServer; routes: Record<string, Function> } {
  const routes: Record<string, Function> = {};
  return {
    routes,
    server: {
      post: vi.fn((path: string, handler: Function) => { routes[`POST ${path}`] = handler; }),
      get: vi.fn((path: string, handler: Function) => { routes[`GET ${path}`] = handler; }),
    } as unknown as ApiServer,
  };
}

function parseSse(body: string | undefined, chunks: string[] = []): Array<Record<string, any> | '[DONE]'> {
  const text = body ?? chunks.join('');
  return text.trim().split('\n\n').map((block) => {
    const lines = block.split('\n').map((line) => line.trim()).filter(Boolean);
    const data = lines.filter((line) => line.startsWith('data:')).map((line) => line.slice('data:'.length).trim()).join('\n');
    return data === '[DONE]' ? '[DONE]' : JSON.parse(data);
  });
}

/** Protocol-owned SSE `event:` names paired with their JSON payloads. */
function parseNamedSse(body: string): Array<{ event?: string; data: Record<string, any> }> {
  return body.trim().split('\n\n').map((block) => {
    const lines = block.split('\n').map((line) => line.trim()).filter(Boolean);
    const event = lines.find((line) => line.startsWith('event:'))?.slice('event:'.length).trim();
    const data = lines.filter((line) => line.startsWith('data:')).map((line) => line.slice('data:'.length).trim()).join('\n');
    return { ...(event ? { event } : {}), data: JSON.parse(data) };
  });
}

function createFixture(options: {
  events?: GatewayEvent[];
  streamFactory?: (input: { signal: AbortSignal }) => AsyncIterable<GatewayEvent>;
} = {}): {
  routes: Record<string, Function>;
  runtimeExecute: any;
  store: GatewayCredentialStore;
} {
  const registry = createDefaultProviderRegistry();
  const defaultEvents = options.events ?? [
    { type: 'response.started', id: 'resp_stream' },
    { type: 'reasoning.delta', text: 'think' },
    { type: 'reasoning.signature', provider: 'openai', signature: 'sig_1' },
    { type: 'text.delta', text: 'hello' },
    { type: 'tool.started', callId: 'call_1', name: 'lookup' },
    { type: 'tool.arguments.delta', callId: 'call_1', delta: '{"q":"xpod"}' },
    { type: 'tool.completed', callId: 'call_1' },
    { type: 'usage', usage: { inputTokens: 3, outputTokens: 5, totalTokens: 8 } },
    { type: 'response.completed', finishReason: 'tool_calls' },
  ] satisfies GatewayEvent[];
  const store: GatewayCredentialStore = {
    listCredentials: vi.fn(async() => [{
      id: 'cred_openai',
      credentialIri: 'https://pod.example/settings/ai-connections.ttl#openai',
      provider: 'openai',
      authMode: 'apiKey' as const,
      enabled: true,
      models: ['gpt-5'],
      health: 'healthy' as const,
      quota: { status: 'available' as const },
      encryptedSecret: encrypted('openai'),
    }]),
    recordSuccess: vi.fn(async() => {}),
    recordFailure: vi.fn(async() => {}),
  };
  const vault: CredentialVault = {
    seal: vi.fn(),
    rewrap: vi.fn(),
    open: vi.fn(async() => ({ apiKey: 'sk-runtime-only' })),
  };
  const runtimeExecute = vi.fn((input: { signal: AbortSignal }) => {
    if (options.streamFactory) {
      return options.streamFactory(input);
    }
    return {
      async *[Symbol.asyncIterator]() {
        for (const event of defaultEvents) {
          yield event;
        }
      },
    };
  });
  const service = new AiGatewayService({
    deployment: 'cloud',
    registry,
    router: new ModelRouter({
      registry,
      affinityStore: new InMemorySessionAffinityStore({ secret: '0123456789abcdef0123456789abcdef' }),
      credentials: store.listCredentials,
    }),
    credentials: store,
    vault,
    runtimes: {
      get: vi.fn(() => ({ execute: runtimeExecute })),
    } as unknown as ProviderRuntimeRegistry,
  });
  const { server, routes } = createServer();
  registerAiGatewayRoutes(server, { service });
  return { routes, runtimeExecute, store };
}

async function call(routes: Record<string, Function>, methodAndPath: string, req: AuthenticatedRequest, res = response()): Promise<any> {
  await routes[methodAndPath](req, res, {});
  return res;
}

describe('AI Connection streaming integration', () => {
  it.each(['rate_limited', 'quota_exhausted', 'upstream_unavailable'])('applies Gateway policy to a Pi Chat failure classified %s', async classification => {
    const registry = createDefaultProviderRegistry();
    const observed: string[] = [];
    const transport = new ProviderHttpTransport({
      resolver: async () => [{ address: '93.184.216.34', family: 4 }],
      fetch: (async (_url: string | URL | Request, init?: RequestInit) => {
        observed.push(new Headers(init?.headers).get('authorization') ?? '');
        if (observed.length === 1) {
          if (classification === 'upstream_unavailable') throw new TypeError('provider transport closed');
          return Response.json({ error: {
            code: classification === 'quota_exhausted' ? 'insufficient_quota' : 'rate_limit_exceeded',
            message: 'private provider detail',
          } }, { status: 429, headers: { 'Retry-After': '95' } });
        }
        const data = [
          { id: 'resp_pi_fixture', choices: [{ index: 0, delta: { reasoning_content: 'think', content: 'answer' } }] },
          { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 } },
        ].map(payload => `data: ${JSON.stringify(payload)}\n\n`).join('');
        return new Response(`${data}data: [DONE]\n\n`, { headers: { 'Content-Type': 'text/event-stream' } });
      }) as typeof fetch,
    });
    const store: GatewayCredentialStore = {
      listCredentials: async () => ['primary', 'backup'].map((id, index) => ({
        id, credentialIri: `https://pod.example/settings/ai-connections.ttl#${id}`,
        provider: 'custom', authMode: 'apiKey', enabled: true, health: 'healthy', priority: index + 1,
        models: ['fixture-chat'], quota: { status: 'available' }, encryptedSecret: encrypted('custom'),
        runtimeCredential: { baseUrl: 'https://provider.example/v1', compatibility: 'auto' },
      })),
      recordFailure: vi.fn(async () => {}),
    };
    const service = new AiGatewayService({
      deployment: 'local', registry, credentials: store, runtimes: new ProviderRuntimeRegistry({ registry, transport }),
      router: new ModelRouter({
        registry, credentials: store.listCredentials,
        affinityStore: new InMemorySessionAffinityStore({ secret: '0123456789abcdef0123456789abcdef' }),
      }),
      vault: { seal: vi.fn(), rewrap: vi.fn(), open: vi.fn(async (_principal, iri) => ({ apiKey: iri.split('#')[1] })) },
      now: () => new Date('2026-11-25T00:00:00Z'),
    });
    const { server, routes } = createServer();
    registerAiGatewayRoutes(server, { service });
    const path = '/v1/chat/completions';
    const result = await call(routes, `POST ${path}`, request(path, {
      model: 'fixture-chat', messages: [{ role: 'user', content: 'hello' }], stream: true,
      stream_options: { include_usage: true },
    }));
    const failure = vi.mocked(store.recordFailure!).mock.calls[0][0];
    expect(failure.failureCode).toBe(classification);
    expect(result.body).not.toContain('private provider detail');
    if (classification !== 'rate_limited') {
      expect(observed).toEqual(['Bearer primary']);
      expect(result.statusCode).toBe(classification === 'quota_exhausted' ? 429 : 502);
      expect(failure.rateLimitResetAt).toBeUndefined();
    } else {
      expect(observed).toEqual(['Bearer primary', 'Bearer backup']);
      expect(result.statusCode).toBe(200);
      expect(result.body).toContain('answer');
      expect(result.body).toContain('resp_pi_fixture');
      expect(result.body).toContain('"total_tokens":5');
      expect(failure.rateLimitResetAt?.getTime()).toBe(Date.parse('2026-11-25T00:01:35Z'));
    }
  });
  it('streams native Responses events in stable gateway order including reasoning, tool calls and usage', async() => {
    const { routes } = createFixture();

    const res = await call(routes, 'POST /v1/responses', request('/v1/responses', {
      model: 'gpt-5',
      stream: true,
      input: 'hi',
      tools: [{ type: 'function', name: 'lookup', parameters: { type: 'object' } }],
    }));

    const events = parseSse(res.body);
    expect(events.map((event) => event === '[DONE]' ? '[DONE]' : event.type)).toEqual([
      'response.created',
      'response.output_item.added',
      'response.reasoning_summary_part.added',
      'response.reasoning_summary_text.delta',
      'response.reasoning_summary_part.done',
      'response.output_item.done',
      'response.output_item.added',
      'response.content_part.added',
      'response.output_text.delta',
      'response.content_part.done',
      'response.output_item.done',
      'response.output_item.added',
      'response.function_call_arguments.delta',
      'response.function_call_arguments.done',
      'response.output_item.done',
      'response.completed',
      '[DONE]',
    ]);
    // Stable identity and indexes are announced before their deltas.
    expect(events[1]).toMatchObject({ output_index: 0, item: { id: 'rs_0', type: 'reasoning', summary: [] } });
    expect(events[3]).toMatchObject({
      type: 'response.reasoning_summary_text.delta',
      item_id: 'rs_0',
      output_index: 0,
      summary_index: 0,
      delta: 'think',
    });
    expect(events[6]).toMatchObject({
      output_index: 1,
      item: { id: 'msg_1', type: 'message', role: 'assistant', content: [] },
    });
    expect(events[8]).toMatchObject({
      type: 'response.output_text.delta',
      item_id: 'msg_1',
      output_index: 1,
      content_index: 0,
      delta: 'hello',
    });
    expect(events[12]).toMatchObject({
      type: 'response.function_call_arguments.delta',
      item_id: 'fc_call_1',
      output_index: 2,
      delta: '{"q":"xpod"}',
    });
    expect(events[13]).toMatchObject({
      type: 'response.function_call_arguments.done',
      item_id: 'fc_call_1',
      output_index: 2,
      arguments: '{"q":"xpod"}',
    });
    // Usage travels in the terminal object, not an unsupported top-level frame.
    expect(events[15]).toMatchObject({
      type: 'response.completed',
      response: {
        status: 'completed',
        usage: { input_tokens: 3, output_tokens: 5, total_tokens: 8 },
      },
    });
    expect(events.some((event) => event !== '[DONE]' && event.type === 'response.completed')).toBe(true);
    expect(events.some((event) => event !== '[DONE]' && event.type === 'response.usage')).toBe(false);
  });

  it('streams converted Messages and Chat Completions protocol shapes without reordering tool events', async() => {
    const { routes } = createFixture();

    const messages = await call(routes, 'POST /v1/messages', request('/v1/messages', {
      model: 'gpt-5',
      stream: true,
      max_tokens: 64,
      messages: [{ role: 'user', content: 'hi' }],
      tools: [{ name: 'lookup', input_schema: { type: 'object' } }],
    }));
    const chat = await call(routes, 'POST /v1/chat/completions', request('/v1/chat/completions', {
      model: 'gpt-5',
      stream: true,
      messages: [{ role: 'user', content: 'hi' }],
      tools: [{ type: 'function', function: { name: 'lookup', parameters: { type: 'object' } } }],
    }));

    const messagesFrames = parseNamedSse(messages.body);
    expect(messagesFrames.map((frame) => frame.event)).toEqual([
      'message_start',
      'content_block_start',
      'content_block_delta',
      'content_block_delta',
      'content_block_stop',
      'content_block_start',
      'content_block_delta',
      'content_block_stop',
      'content_block_start',
      'content_block_delta',
      'content_block_stop',
      'message_delta',
      'message_stop',
    ]);
    expect(messagesFrames.map((frame) => frame.data.type)).toEqual(messagesFrames.map((frame) => frame.event));
    expect(messagesFrames[0].data.message).toMatchObject({
      id: 'resp_stream',
      type: 'message',
      role: 'assistant',
      model: 'gpt-5',
      content: [],
      stop_reason: null,
    });
    // Text, signed thinking and the tool call occupy ordered, noncolliding blocks.
    expect(messagesFrames[1].data).toMatchObject({ index: 0, content_block: { type: 'thinking', thinking: '' } });
    expect(messagesFrames[5].data).toMatchObject({ index: 1, content_block: { type: 'text', text: '' } });
    expect(messagesFrames[8].data).toMatchObject({
      index: 2,
      content_block: { type: 'tool_use', id: 'call_1', name: 'lookup', input: {} },
    });
    expect(messagesFrames[11].data).toEqual({
      type: 'message_delta',
      delta: { stop_reason: 'tool_use', stop_sequence: null },
      usage: { input_tokens: 3, output_tokens: 5 },
    });
    expect(messagesFrames[12].data).toEqual({ type: 'message_stop' });
    // No OpenAI sentinel follows a complete Messages conversation.
    expect(messages.body).not.toContain('[DONE]');
    expect(parseSse(chat.body, chat.chunks)[4]).toMatchObject({
      choices: [{ delta: { tool_calls: [{ id: 'call_1', function: { name: 'lookup' } }] } }],
    });
    expect(parseSse(chat.body, chat.chunks)[5]).toMatchObject({
      choices: [{ delta: { tool_calls: [{ function: { arguments: '{"q":"xpod"}' } }] } }],
    });
  });

  it('returns HTTP JSON instead of SSE when a streaming request fails before the first event', async() => {
    const { server, routes } = createServer();
    const service = {
      execute: vi.fn(async() => ({
        frontend: new ChatCompletionsFrontend(),
        events: {
          async *[Symbol.asyncIterator]() {
            throw Object.assign(new Error('credential unavailable'), { status: 403 });
          },
        },
      })),
      complete: vi.fn(),
      listModels: vi.fn(),
    };
    registerAiGatewayRoutes(server, { service: service as any });

    const res = await call(routes, 'POST /v1/chat/completions', request('/v1/chat/completions', {
      model: 'gpt-5',
      stream: true,
      messages: [{ role: 'user', content: 'hi' }],
    }));

    expect(res.statusCode).toBe(403);
    expect(res.headers['content-type']).toContain('application/json');
    expect(res.headers['content-type']).not.toContain('text/event-stream');
    expect(JSON.parse(res.body)).toMatchObject({ error: { code: 'provider_error' } });
  });

  it('emits a terminal SSE error after the first event without replaying on another credential', async() => {
    const { routes, runtimeExecute, store } = createFixture({
      streamFactory: () => ({
        async *[Symbol.asyncIterator]() {
          yield { type: 'response.started', id: 'resp_partial' } satisfies GatewayEvent;
          throw Object.assign(new Error('upstream reset'), { status: 502 });
        },
      }),
    });

    const res = await call(routes, 'POST /v1/chat/completions', request('/v1/chat/completions', {
      model: 'gpt-5',
      stream: true,
      messages: [{ role: 'user', content: 'hi' }],
    }));

    const events = parseSse(res.body);
    expect(events[0]).toMatchObject({ id: 'resp_partial' });
    expect(events[1]).toMatchObject({ error: { code: 'internal_error', status: 502 } });
    expect(events.at(-1)).toBe('[DONE]');
    expect(runtimeExecute).toHaveBeenCalledTimes(1);
    expect(store.recordFailure).toHaveBeenCalledTimes(1);
  });

  it('aborts upstream without writing a synthetic completion when a streaming client disconnects', async() => {
    let upstreamAborted = false;
    const { routes } = createFixture({
      streamFactory: ({ signal }) => {
        signal.addEventListener('abort', () => {
          upstreamAborted = true;
        }, { once: true });
        return {
          [Symbol.asyncIterator]() {
            let index = 0;
            return {
              async next() {
                if (index++ === 0) {
                  return { done: false, value: { type: 'response.started', id: 'resp_cancel' } as GatewayEvent };
                }
                return await new Promise<IteratorResult<GatewayEvent>>((resolve) => {
                  const onAbort = (): void => resolve({ done: true, value: undefined });
                  signal.addEventListener('abort', onAbort, { once: true });
                });
              },
              async return() {
                return { done: true, value: undefined };
              },
            };
          },
        };
      },
    });
    const res = response();
    const pending = routes['POST /v1/chat/completions'](request('/v1/chat/completions', {
      model: 'gpt-5',
      stream: true,
      messages: [{ role: 'user', content: 'hi' }],
    }), res, {});

    await eventually(() => expect(res.chunks).toHaveLength(1));
    res.destroyed = true;
    res.emit('close');
    await pending;

    expect(upstreamAborted).toBe(true);
    expect(res.ended).toBe(false);
    expect(res.chunks.join('')).not.toContain('[DONE]');
    expect(res.listenerCount('close')).toBe(0);
  });
});
