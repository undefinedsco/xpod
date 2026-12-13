import { describe, expect, it } from 'vitest';

import { ChatCompletionsFrontend } from '../../../src/api/ai-gateway/protocol/ChatCompletionsFrontend';
import { GatewayProtocolError } from '../../../src/api/ai-gateway/errors';
import { PiCompatibleChatRuntimeAdapter } from '../../../src/api/ai-gateway/providers/PiCompatibleChatRuntimeAdapter';
import type { GatewayEvent, GatewayRequest } from '../../../src/api/ai-gateway/types';
import { ProviderHttpTransport } from '../../../src/api/service/provider-http-transport';

interface CapturedRequest {
  url: string;
  body: Record<string, unknown>;
  headers: Headers;
}

interface Fixture {
  fetch: typeof fetch;
  captured: CapturedRequest[];
  calls: () => number;
}

/** A fake transport fetch; the adapter never touches global fetch. */
function fetchFixture(
  responder: (request: CapturedRequest) => Response | Promise<Response>,
): Fixture {
  const captured: CapturedRequest[] = [];
  return {
    captured,
    calls: () => captured.length,
    fetch: (async(input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      const record: CapturedRequest = {
        url: String(input),
        headers,
        body: typeof init?.body === 'string' ? JSON.parse(init.body) as Record<string, unknown> : {},
      };
      captured.push(record);
      return responder(record);
    }) as typeof fetch,
  };
}

function adapterFor(fixture: Fixture, overrides: Partial<ConstructorParameters<typeof PiCompatibleChatRuntimeAdapter>[0]> = {}) {
  return new PiCompatibleChatRuntimeAdapter({
    provider: 'platform-x',
    defaultBaseUrl: 'https://api.example/v1',
    safeBaseUrls: ['https://api.example/v1'],
    transport: new ProviderHttpTransport({
      fetch: fixture.fetch,
      resolver: async() => [{ address: '93.184.216.34', family: 4 }],
    }),
    ...overrides,
  });
}

function sseStream(chunks: string[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(encoder.encode(chunk));
      }
      controller.close();
    },
  });
}

function chatSse(events: Array<Record<string, unknown> | '[DONE]'>): ReadableStream<Uint8Array> {
  return sseStream(events.map((event) => event === '[DONE]'
    ? 'data: [DONE]\n\n'
    : `data: ${JSON.stringify(event)}\n\n`));
}

function sseResponse(events: Array<Record<string, unknown> | '[DONE]'>): Response {
  return new Response(chatSse(events), {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  });
}

function request(overrides: Partial<GatewayRequest> = {}): GatewayRequest {
  return {
    model: 'linx-lite',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }],
    tools: [],
    stream: true,
    protocolExtensions: {},
    ...overrides,
  };
}

async function collect(iterable: AsyncIterable<GatewayEvent>): Promise<GatewayEvent[]> {
  const events: GatewayEvent[] = [];
  for await (const event of iterable) {
    events.push(event);
  }
  return events;
}

async function execute(
  adapter: PiCompatibleChatRuntimeAdapter,
  input: Parameters<PiCompatibleChatRuntimeAdapter['execute']>[0],
): Promise<GatewayEvent[]> {
  return collect(adapter.execute(input));
}

async function rejection(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error('expected the operation to reject');
}

/** Collect the public events that precede an expected terminal stream failure. */
async function throughFailure(
  adapter: PiCompatibleChatRuntimeAdapter,
  input: Parameters<PiCompatibleChatRuntimeAdapter['execute']>[0],
): Promise<{ events: GatewayEvent[]; error: GatewayProtocolError }> {
  const events: GatewayEvent[] = [];
  try {
    for await (const event of adapter.execute(input)) {
      events.push(event);
    }
  } catch (error) {
    if (!(error instanceof GatewayProtocolError)) throw error;
    return { events, error };
  }
  throw new Error('expected the stream to fail');
}

describe('PiCompatibleChatRuntimeAdapter', () => {
  it('preserves a strict response schema and supported image on the Chat wire request', async () => {
    const fixture = fetchFixture(() => sseResponse([
      { id: 'chatcmpl-json', choices: [{ index: 0, delta: { content: '{"label":"image"}' }, finish_reason: 'stop' }] },
      '[DONE]',
    ]));
    const adapter = adapterFor(fixture, { supportsImages: true, preserveCompatibleMessageFields: true });
    const format = { type: 'json_schema', json_schema: {
      name: 'classification', strict: true,
      schema: { type: 'object', properties: { label: { type: 'string' } }, required: ['label'], additionalProperties: false },
    } };
    const image = { type: 'image_url', image_url: { url: 'data:image/png;base64,YWJj', detail: 'low' } };
    const parsed = new ChatCompletionsFrontend().parseRequest({
      model: 'linx-lite', messages: [{ role: 'user', content: [image] }], response_format: format,
    });

    expect(await execute(adapter, { request: parsed, apiKey: 'fixture-key' }))
      .toContainEqual({ type: 'text.delta', text: '{"label":"image"}' });
    expect(fixture.calls()).toBe(1);
    expect(fixture.captured[0].body).toMatchObject({
      response_format: format, messages: [{ role: 'user', content: [image] }],
    });
  });

  it('streams a synthetic text completion through the policy transport', async() => {
    const fixture = fetchFixture(() => sseResponse([
      { id: 'chatcmpl-text', choices: [{ index: 0, delta: { role: 'assistant', content: 'hel' } }] },
      { choices: [{ index: 0, delta: { content: 'lo' } }] },
      {
        choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
        usage: { prompt_tokens: 7, completion_tokens: 2, total_tokens: 9 },
      },
      '[DONE]',
    ]));
    const adapter = adapterFor(fixture, { maxOutputTokensDefault: 64 });

    const events = await execute(adapter, {
      request: request({ instructions: 'Be terse.' }),
      apiKey: 'sk-live-secret',
    });

    expect(events).toEqual([
      { type: 'response.started', id: 'chatcmpl-text' },
      { type: 'text.delta', text: 'hel' },
      { type: 'text.delta', text: 'lo' },
      { type: 'usage', usage: { inputTokens: 7, outputTokens: 2, totalTokens: 9 } },
      { type: 'response.completed', finishReason: 'stop' },
    ]);

    expect(fixture.calls()).toBe(1);
    const [captured] = fixture.captured;
    expect(captured.url).toBe('https://api.example/v1/chat/completions');
    expect(captured.headers.get('authorization')).toBe('Bearer sk-live-secret');
    // Only the request-critical headers cross the boundary; SDK identity and
    // retry counters are dropped.
    expect(captured.headers.get('x-stainless-retry-count')).toBeNull();
    expect(captured.headers.get('openai-organization')).toBeNull();
    expect(captured.body).toMatchObject({
      model: 'linx-lite',
      stream: true,
      messages: [
        { role: 'system', content: 'Be terse.' },
        { role: 'user', content: 'hello' },
      ],
    });
    // Legacy parity: no max_tokens field is sent unless the caller asked for one.
    expect(captured.body).not.toHaveProperty('max_tokens');
  });

  it.each([
    { code: 'insufficient_quota' },
    { type: 'GoUsageLimitError' },
    { code: 'rate_limit_exceeded', type: 'GoUsageLimitError' },
    { code: 'rate_limit_exceeded', type: 'usage_limit_reached' },
  ])('maps an exhausted account before pi normalizes the 429: %j', async(providerError) => {
    const fixture = fetchFixture(() => new Response(
      JSON.stringify({ error: { ...providerError, message: 'key sk-live-secret is over quota' } }),
      {
        status: 429,
        headers: { 'content-type': 'application/json', 'retry-after': '17' },
      },
    ));
    const adapter = adapterFor(fixture);

    const error = await rejection(execute(adapter, {
      request: request(),
      apiKey: 'sk-live-secret',
    }));

    expect(error).toBeInstanceOf(GatewayProtocolError);
    const gatewayError = error as GatewayProtocolError;
    expect(gatewayError.code).toBe('provider_error');
    expect(gatewayError.status).toBe(429);
    expect(gatewayError.details).toEqual({
      provider: 'platform-x',
      providerStatusCode: 429,
      classification: 'quota_exhausted',
      retryAfter: '17',
    });
    // Exactly one attempt: neither pi nor the OpenAI SDK may retry.
    expect(fixture.calls()).toBe(1);
    const serialized = `${gatewayError.message}${JSON.stringify(gatewayError.details)}`;
    expect(serialized).not.toContain('sk-live-secret');
    expect(serialized).not.toContain('over quota');
  });

  it('surfaces a structured in-band rate-limit frame after partial output without replaying the turn', async() => {
    const fixture = fetchFixture(() => sseResponse([
      { id: 'chatcmpl-partial', choices: [{ index: 0, delta: { role: 'assistant' } }] },
      { choices: [{ index: 0, delta: { content: 'partial answer' } }] },
      {
        error: {
          code: 'rate_limit_exceeded',
          type: 'rate_limit_error',
          message: 'fixture rate limit after output sk-live-secret',
        },
      },
    ]));
    const adapter = adapterFor(fixture);

    const { events, error } = await throughFailure(adapter, {
      request: request(),
      apiKey: 'sk-live-secret',
    });

    // The public stream keeps its envelope semantics: the upstream HTTP
    // response was 200, so this is a 502 provider stream failure whose
    // normalized classification is the verified rate_limited one.
    expect(error).toBeInstanceOf(GatewayProtocolError);
    expect(error.code).toBe('provider_error');
    expect(error.status).toBe(502);
    expect(error.message).toBe('Provider stream failed');
    expect(error.details).toEqual({
      provider: 'platform-x',
      providerStatusCode: 200,
      classification: 'rate_limited',
      providerErrorCode: 'rate_limit_exceeded',
      providerErrorType: 'rate_limit_error',
    });
    expect(events).toEqual([
      { type: 'response.started', id: 'chatcmpl-partial' },
      { type: 'text.delta', text: 'partial answer' },
    ]);
    // Partial output must never trigger a failover replay.
    expect(fixture.calls()).toBe(1);
    const serialized = `${error.message}${JSON.stringify(error.details)}`;
    expect(serialized).not.toContain('sk-live-secret');
    expect(serialized).not.toContain('rate limit after output');
  });

  it.each([
    ['insufficient_quota', 'quota_exhausted'],
    ['rate_limit_error', 'rate_limited'],
    ['billing_hard_limit_reached', 'quota_exhausted'],
    ['credit_balance_exhausted', 'quota_exhausted'],
    ['organization_spend_limit_exceeded', 'quota_exhausted'],
    ['project_spend_limit_exceeded', 'quota_exhausted'],
    ['organization_usage_limit_exceeded', 'quota_exhausted'],
  ])('classifies an in-band %s frame as %s', async(code, classification) => {
    const fixture = fetchFixture(() => sseResponse([
      { choices: [{ index: 0, delta: { content: 'x' } }] },
      { error: { code } },
    ]));
    const error = await rejection(execute(adapterFor(fixture), {
      request: request(),
      apiKey: 'fixture-key',
    })) as GatewayProtocolError;

    expect(error.status).toBe(502);
    expect(error.details).toMatchObject({
      providerStatusCode: 200,
      classification,
      providerErrorCode: code,
    });
    expect(fixture.calls()).toBe(1);
  });

  it.each([
    [401, 'authentication'],
    [402, 'quota_exhausted'],
    [403, 'authorization'],
    [429, 'rate_limited'],
    [503, 'upstream_unavailable'],
  ])('honors an explicit in-band status %i as %s without changing the HTTP envelope', async(status, classification) => {
    const fixture = fetchFixture(() => sseResponse([
      { choices: [{ index: 0, delta: { content: 'partial' } }] },
      { error: { code: 'fixture_unknown_code', status } },
    ]));
    const error = await rejection(execute(adapterFor(fixture), {
      request: request(),
      apiKey: 'fixture-key',
    })) as GatewayProtocolError;

    // The SSE envelope was HTTP 200, so the public failure stays 502 and only
    // the diagnostic status/classification carries the provider hint.
    expect(error.status).toBe(502);
    expect(error.details).toMatchObject({
      providerStatusCode: status,
      classification,
      providerErrorCode: 'fixture_unknown_code',
    });
    expect(fixture.calls()).toBe(1);
  });

  it('accepts an explicit status_code field on the error envelope', async() => {
    const fixture = fetchFixture(() => new Response(sseStream([
      'data: {"error":{"type":"fixture_limit","status_code":429}}\n\n',
    ]), { status: 200, headers: { 'content-type': 'text/event-stream' } }));
    const error = await rejection(execute(adapterFor(fixture), {
      request: request(),
      apiKey: 'fixture-key',
    })) as GatewayProtocolError;

    expect(error.status).toBe(502);
    expect(error.details).toMatchObject({ providerStatusCode: 429, classification: 'rate_limited' });
    expect((error.details as Record<string, unknown>).providerErrorCode).toBeUndefined();
    expect(fixture.calls()).toBe(1);
  });

  it('keeps an unknown or unparseable in-band frame as the generic failure', async() => {
    for (const payload of [
      'data: {"error":{"code":"fixture_unmapped_code","message":"sk-live-secret"}}\n\n',
      'data: {"error":{"code":"fixture_unmapped_code"}}\n\n',
      'data: {not-json-sk-live-secret\n\n',
      'data: {"error":[1,2,3]}\n\n',
    ]) {
      const fixture = fetchFixture(() => new Response(sseStream([payload]), {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      }));
      const error = await rejection(execute(adapterFor(fixture), {
        request: request(),
        apiKey: 'sk-live-secret',
      })) as GatewayProtocolError;

      expect(error.code).toBe('provider_error');
      expect(error.status).toBe(502);
      expect(error.message).toBe('Provider stream failed');
      // An unrecognized or dropped frame keeps the pre-existing generic
      // provider_stream failure untouched.
      expect(error.details).toMatchObject({ providerStatusCode: 502, classification: 'upstream_unavailable' });
      expect(fixture.calls()).toBe(1);
      expect(JSON.stringify(error)).not.toContain('sk-live-secret');
    }
  });

  it('never echoes a credential that appears in a structured diagnostic field', async() => {
    const fixture = fetchFixture(() => sseResponse([
      { error: { code: 'sk-live-secret', type: 'sk-live-secret', status: 400 } },
    ]));
    const error = await rejection(execute(adapterFor(fixture), {
      request: request(),
      apiKey: 'sk-live-secret',
    })) as GatewayProtocolError;

    expect(error.status).toBe(502);
    expect(error.details).toMatchObject({ providerStatusCode: 400, classification: 'provider_error' });
    expect(error.details).not.toHaveProperty('providerErrorCode');
    expect(error.details).not.toHaveProperty('providerErrorType');
    expect(JSON.stringify(error)).not.toContain('sk-live-secret');
  });

  it('captures a split CRLF in-band error frame only after its terminator', async() => {
    const encoder = new TextEncoder();
    const payload = JSON.stringify({
      error: { code: 'rate_limit_exceeded', type: 'rate_limit_error', message: 'fixture split after output' },
    });
    const fixture = fetchFixture(() => new Response(new ReadableStream({
      async start(controller) {
        for (const piece of [
          `data: {"choices":[{"index":0,"delta":{"content":"split"}}]}\r\n\r\n`,
          `event: error\r\ndata: ${payload.slice(0, 25)}`,
          payload.slice(25, 60),
          `${payload.slice(60)}\r`,
          '\n\r\n',
        ]) {
          controller.enqueue(encoder.encode(piece));
          await new Promise((resolve) => setTimeout(resolve, 1));
        }
        controller.close();
      },
    }), { status: 200, headers: { 'content-type': 'text/event-stream' } }));
    const adapter = adapterFor(fixture);

    const { events, error } = await throughFailure(adapter, {
      request: request(),
      apiKey: 'sk-live-secret',
    });

    expect(events).toEqual([
      { type: 'response.started', id: expect.stringMatching(/^chatcmpl_/u) },
      { type: 'text.delta', text: 'split' },
    ]);
    expect(error.status).toBe(502);
    expect(error.details).toMatchObject({
      providerStatusCode: 200,
      classification: 'rate_limited',
      providerErrorCode: 'rate_limit_exceeded',
    });
    expect(fixture.calls()).toBe(1);
  });

  it('drops an oversized in-band error frame before it can be classified', async() => {
    const secret = 'fixture-token-sentinel-not-real';
    const oversized = `data: ${JSON.stringify({
      error: { code: 'rate_limit_exceeded', message: `${'f'.repeat(66_000)}${secret}` },
    })}`;
    const fixture = fetchFixture(() => new Response(sseStream([oversized, '\n\n']), {
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
    }));
    const error = await rejection(execute(adapterFor(fixture), {
      request: request(),
      apiKey: secret,
    })) as GatewayProtocolError;

    expect(error.status).toBe(502);
    expect(error.message).toBe('Provider stream failed');
    expect(error.details).toMatchObject({ providerStatusCode: 502, classification: 'upstream_unavailable' });
    expect(error.details).not.toHaveProperty('providerErrorCode');
    expect(JSON.stringify(error)).not.toContain(secret);
    expect(fixture.calls()).toBe(1);
  });

  it.each([
    [{ code: 'insufficient_quota' }, 'quota_exhausted'],
    [{ code: 'rate_limit_exceeded', type: 'GoUsageLimitError' }, 'quota_exhausted'],
    [{ code: 'rate_limit_exceeded', type: 'rate_limit_error' }, 'rate_limited'],
  ])('classifies an explicit event: error frame %j as %s', async(providerError, classification) => {
    const fixture = fetchFixture(() => new Response(sseStream([
      `event: error\ndata: ${JSON.stringify({ error: providerError })}\n\n`,
    ]), { status: 200, headers: { 'content-type': 'text/event-stream' } }));
    const error = await rejection(execute(adapterFor(fixture), {
      request: request(),
      apiKey: 'fixture-key',
    })) as GatewayProtocolError;

    expect(error.status).toBe(502);
    expect(error.details).toMatchObject({
      providerStatusCode: 200,
      classification,
      providerErrorCode: providerError.code,
    });
  });

  it('streams reasoning, tool arguments, usage and a tool_calls finish', async() => {
    const fixture = fetchFixture(() => sseResponse([
      { id: 'chatcmpl-probe', choices: [{ index: 0, delta: { role: 'assistant', reasoning_content: 'plan ' } }] },
      { choices: [{ index: 0, delta: { reasoning_content: 'more' } }] },
      { choices: [{ index: 0, delta: { content: 'hel' } }] },
      { choices: [{ index: 0, delta: { content: 'lo' } }] },
      {
        choices: [{
          index: 0,
          delta: {
            tool_calls: [{
              index: 0,
              id: 'call_1',
              type: 'function',
              function: { name: 'lookup', arguments: '{"q":' },
            }],
          },
        }],
      },
      { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: '"x"}' } }] } }] },
      {
        choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
        usage: {
          prompt_tokens: 12,
          completion_tokens: 5,
          total_tokens: 17,
          prompt_tokens_details: { cached_tokens: 2 },
        },
      },
      '[DONE]',
    ]));
    const adapter = adapterFor(fixture);

    const events = await execute(adapter, {
      request: request({
        tools: [{
          type: 'function',
          name: 'lookup',
          description: 'Lookup data',
          inputSchema: { type: 'object', properties: { q: { type: 'string' } } },
        }],
      }),
      apiKey: 'sk-live-secret',
    });

    expect(events).toEqual([
      { type: 'response.started', id: 'chatcmpl-probe' },
      { type: 'reasoning.delta', text: 'plan ', blockIndex: 0 },
      { type: 'reasoning.delta', text: 'more', blockIndex: 0 },
      { type: 'text.delta', text: 'hel' },
      { type: 'text.delta', text: 'lo' },
      { type: 'tool.started', callId: 'call_1', name: 'lookup' },
      { type: 'tool.arguments.delta', callId: 'call_1', delta: '{"q":' },
      { type: 'tool.arguments.delta', callId: 'call_1', delta: '"x"}' },
      { type: 'tool.completed', callId: 'call_1' },
      {
        type: 'usage',
        usage: {
          inputTokens: 12,
          outputTokens: 5,
          totalTokens: 17,
          cacheReadTokens: 2,
        },
      },
      { type: 'response.completed', finishReason: 'tool_calls' },
    ]);
  });

  it('replays assistant tool calls and tool results in Chat Completions shape', async() => {
    const fixture = fetchFixture(() => sseResponse([
      { id: 'chatcmpl-replay', choices: [{ index: 0, delta: { content: 'ok' } }] },
      { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
      '[DONE]',
    ]));
    const adapter = adapterFor(fixture);

    await execute(adapter, {
      request: request({
        instructions: 'Use tools.',
        messages: [
          { role: 'user', content: [{ type: 'text', text: 'hello' }] },
          {
            role: 'assistant',
            content: [{ type: 'text', text: 'checking' }],
            protocolExtensions: {
              tool_calls: [{
                id: 'call_1',
                type: 'function',
                function: { name: 'lookup', arguments: '{"q":"x"}' },
              }],
            },
          },
          {
            role: 'tool',
            toolCallId: 'call_1',
            name: 'lookup',
            content: [{ type: 'text', text: 'result text' }],
          },
        ],
        tools: [{
          type: 'function',
          name: 'lookup',
          description: 'Lookup data',
          inputSchema: { type: 'object', properties: { q: { type: 'string' } } },
        }],
      }),
      apiKey: 'sk-live-secret',
    });

    expect(fixture.captured[0].body.messages).toEqual([
      { role: 'system', content: 'Use tools.' },
      { role: 'user', content: 'hello' },
      {
        role: 'assistant',
        content: 'checking',
        tool_calls: [{
          id: 'call_1',
          type: 'function',
          function: { name: 'lookup', arguments: '{"q":"x"}' },
        }],
      },
      { role: 'tool', content: 'result text', tool_call_id: 'call_1', name: 'lookup' },
    ]);
  });

  it('keeps declared chatCompletions extensions but never lets them replace the model', async() => {
    const fixture = fetchFixture(() => sseResponse([
      { id: 'chatcmpl-ext', choices: [{ index: 0, delta: { content: 'ok' } }] },
      { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
      '[DONE]',
    ]));
    const adapter = adapterFor(fixture);

    await execute(adapter, {
      request: request({
        maxOutputTokens: 32,
        protocolExtensions: { chatCompletions: { temperature: 0.2, top_p: 0.9, model: 'smuggled' } },
      }),
      apiKey: 'sk-live-secret',
    });

    expect(fixture.captured[0].body).toMatchObject({
      model: 'linx-lite',
      temperature: 0.2,
      top_p: 0.9,
      max_tokens: 32,
      stream: true,
    });
  });

  it('sends reasoning effort only when the registered model allows it', async() => {
    const fixture = fetchFixture(() => sseResponse([
      { id: 'chatcmpl-reasoning', choices: [{ index: 0, delta: { content: 'ok' } }] },
      { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
      '[DONE]',
    ]));
    const adapter = adapterFor(fixture);

    await execute(adapter, {
      request: request({ reasoning: { effort: 'medium' } }),
      apiKey: 'sk-live-secret',
    });
    expect(fixture.captured[0].body.reasoning_effort).toBe('medium');

    const blocked = adapterFor(fetchFixture(() => sseResponse([])), {
      descriptor: {
        id: 'platform-x',
        label: 'Platform X',
        authModes: [],
        protocols: ['chatCompletions'],
        defaultBaseUrl: 'https://api.example/v1',
        safeBaseUrls: ['https://api.example/v1'],
        capabilities: {},
        models: [{ id: 'linx-lite', capabilities: { reasoningEffort: false } }],
      },
    });
    const error = await rejection(execute(blocked, {
      request: request({ reasoning: { effort: 'medium' } }),
      apiKey: 'sk-live-secret',
    })) as GatewayProtocolError;
    expect(error.code).toBe('invalid_request');
    expect(error.status).toBe(400);
    expect(error.details).toMatchObject({ capability: 'reasoningEffort' });
  });

  it('rejects an unregistered credential endpoint before any network call', async() => {
    const fixture = fetchFixture(() => sseResponse([]));
    const adapter = adapterFor(fixture);

    const error = await rejection(execute(adapter, {
      request: request(),
      apiKey: 'sk-live-secret',
      credential: { baseUrl: 'https://attacker.example/v1' },
    })) as GatewayProtocolError;

    expect(error.code).toBe('invalid_request');
    expect(error.status).toBe(400);
    expect(fixture.calls()).toBe(0);
  });

  it('rejects images when the route has no image capability', async() => {
    const fixture = fetchFixture(() => sseResponse([]));
    const adapter = adapterFor(fixture, { supportsImages: false });

    const error = await rejection(execute(adapter, {
      request: request({
        messages: [{
          role: 'user',
          content: [{ type: 'image', data: 'aGVsbG8=', mediaType: 'image/png' }],
        }],
      }),
      apiKey: 'sk-live-secret',
    })) as GatewayProtocolError;

    expect(error.code).toBe('invalid_request');
    expect(error.details).toMatchObject({ capability: 'imageInput' });
    expect(fixture.calls()).toBe(0);
  });

  it('rejects remote image URLs that would make the provider fetch them', async() => {
    const fixture = fetchFixture(() => sseResponse([]));
    const adapter = adapterFor(fixture, { supportsImages: true });

    const error = await rejection(execute(adapter, {
      request: request({
        messages: [{
          role: 'user',
          content: [{ type: 'image', imageUrl: 'https://images.example/cat.png' }],
        }],
      }),
      apiKey: 'sk-live-secret',
    })) as GatewayProtocolError;

    expect(error.code).toBe('invalid_request');
    expect(error.details).toMatchObject({ capability: 'imageUrlInput' });
    expect(fixture.calls()).toBe(0);
  });

  it('preserves explicitly supported Chat image details and developer fields through one policy request', async() => {
    const fixture = fetchFixture(() => sseResponse([
      { id: 'chatcmpl-image', choices: [{ index: 0, delta: { content: 'image accepted' }, finish_reason: 'stop' }] },
      '[DONE]',
    ]));
    const adapter = adapterFor(fixture, {
      supportsImages: true, preserveCompatibleMessageFields: true, supportsDeveloperMessages: true,
    });
    const result = await execute(adapter, {
      request: request({
        messages: [
          { role: 'developer', name: 'formatter', content: [{ type: 'text', text: 'Keep output brief' }] },
          { role: 'user', content: [{ type: 'image', imageUrl: 'https://images.example/cat.png', detail: 'low' }] },
        ],
      }),
      apiKey: 'fixture-key',
    });
    expect(result).toContainEqual({ type: 'text.delta', text: 'image accepted' });
    expect(fixture.calls()).toBe(1);
    expect(fixture.captured[0].url).toBe('https://api.example/v1/chat/completions');
    expect(fixture.captured[0].body.messages).toEqual([
      { role: 'developer', name: 'formatter', content: 'Keep output brief' },
      { role: 'user', content: [{ type: 'image_url', image_url: { url: 'https://images.example/cat.png', detail: 'low' } }] },
    ]);
  });

  it('accepts a fragmented empty Chat terminator without a content-type header', async() => {
    const fixture = fetchFixture(() => new Response(sseStream(['data: [DO', 'NE]\r\n', '\r\n'])));
    await expect(execute(adapterFor(fixture), { request: request(), apiKey: 'fixture-key' })).resolves.toEqual([]);
    expect(fixture.calls()).toBe(1);
  });

  it('supports a route-authorized keyless connection without emitting authorization', async() => {
    const fixture = fetchFixture(() => sseResponse([
      { id: 'chatcmpl-local', choices: [{ index: 0, delta: { content: 'local' }, finish_reason: 'stop' }] },
      '[DONE]',
    ]));
    const events = await execute(adapterFor(fixture), { request: request(), apiKey: '' });
    expect(events).toContainEqual({ type: 'text.delta', text: 'local' });
    expect(fixture.captured[0].headers.has('authorization')).toBe(false);
  });

  it.each([
    [401, 'authentication'],
    [403, 'authorization'],
    [503, 'upstream_unavailable'],
  ])('classifies an HTTP %i failure as %s', async(status, classification) => {
    const fixture = fetchFixture(() => new Response(
      JSON.stringify({ error: { message: 'upstream detail sk-live-secret' } }),
      { status, headers: { 'content-type': 'application/json', 'retry-after': '5' } },
    ));
    const adapter = adapterFor(fixture);

    const error = await rejection(execute(adapter, {
      request: request(),
      apiKey: 'sk-live-secret',
    })) as GatewayProtocolError;

    expect(error.status).toBe(status);
    expect(error.details).toMatchObject({
      providerStatusCode: status,
      classification,
      retryAfter: '5',
    });
    expect(JSON.stringify(error)).not.toContain('sk-live-secret');
  });

  it('surfaces malformed tool arguments as invalid_tool_arguments', async() => {
    const fixture = fetchFixture(() => sseResponse([
      {
        id: 'chatcmpl-bad-json',
        choices: [{
          index: 0,
          delta: {
            tool_calls: [{
              index: 0,
              id: 'call_bad',
              type: 'function',
              function: { name: 'lookup', arguments: '{"q":' },
            }],
          },
        }],
      },
      { choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] },
      '[DONE]',
    ]));
    const adapter = adapterFor(fixture);

    const error = await rejection(execute(adapter, {
      request: request(),
      apiKey: 'sk-live-secret',
    })) as GatewayProtocolError;

    expect(error.code).toBe('invalid_tool_arguments');
    expect(error.details).toMatchObject({ provider: 'platform-x', callId: 'call_bad' });
  });

  it('reports a stream that ends without finish_reason as a sanitized provider error', async() => {
    const fixture = fetchFixture(() => sseResponse([
      { id: 'chatcmpl-truncated', choices: [{ index: 0, delta: { content: 'partial' } }] },
      '[DONE]',
    ]));
    const adapter = adapterFor(fixture);

    const error = await rejection(execute(adapter, {
      request: request(),
      apiKey: 'sk-live-secret',
    })) as GatewayProtocolError;

    expect(error.code).toBe('provider_error');
    expect(error.status).toBe(502);
    expect(error.message).toBe('Provider stream failed');
  });

  it('does not fetch when the caller signal is already aborted', async() => {
    const fixture = fetchFixture(() => sseResponse([]));
    const adapter = adapterFor(fixture);
    const controller = new AbortController();
    controller.abort();

    const error = await rejection(execute(adapter, {
      request: request(),
      apiKey: 'sk-live-secret',
      signal: controller.signal,
    })) as Error;

    expect(error.name).toBe('AbortError');
    expect(fixture.calls()).toBe(0);
  });

  it('cancels an in-flight stream when the caller aborts', async() => {
    const encoder = new TextEncoder();
    let bodyController: ReadableStreamDefaultController<Uint8Array> | undefined;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        bodyController = controller;
        controller.enqueue(encoder.encode(
          `data: ${JSON.stringify({
            id: 'chatcmpl-abort',
            choices: [{ index: 0, delta: { content: 'first' } }],
          })}\n\n`,
        ));
      },
    });
    const fixture = fetchFixture(() => new Response(body, {
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
    }));
    const adapter = adapterFor(fixture);
    const controller = new AbortController();

    const events: GatewayEvent[] = [];
    const iterator = adapter.execute({
      request: request(),
      apiKey: 'sk-live-secret',
      signal: controller.signal,
    })[Symbol.asyncIterator]();

    const first = await iterator.next();
    expect(first.value).toEqual({ type: 'response.started', id: 'chatcmpl-abort' });
    events.push(first.value as GatewayEvent);
    const second = await iterator.next();
    expect(second.value).toEqual({ type: 'text.delta', text: 'first' });
    events.push(second.value as GatewayEvent);

    controller.abort();
    const error = await rejection(iterator.next()) as Error;

    expect(error.name).toBe('AbortError');
    expect(events.some((event) => event.type === 'response.completed')).toBe(false);
    expect(fixture.calls()).toBe(1);
    expect(bodyController).toBeDefined();
  });
});
