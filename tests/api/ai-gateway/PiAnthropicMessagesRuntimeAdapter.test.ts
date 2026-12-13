import { afterEach, describe, expect, it, vi } from 'vitest';

import { MessagesFrontend } from '../../../src/api/ai-gateway/protocol/MessagesFrontend';
import { GatewayProtocolError } from '../../../src/api/ai-gateway/errors';
import { AnthropicRuntimeAdapter } from '../../../src/api/ai-gateway/providers/AnthropicRuntimeAdapter';
import { BailianRuntimeAdapter } from '../../../src/api/ai-gateway/providers/BailianRuntimeAdapter';
import {
  parseAnthropicMessagesSse,
  parseAnthropicUsage,
} from '../../../src/api/ai-gateway/providers/ProviderRuntimeAdapter';
import type { GatewayEvent, GatewayRequest } from '../../../src/api/ai-gateway/types';
import { ProviderHttpTransport, parseSseStream } from '../../../src/api/service/provider-http-transport';

interface CapturedRequest {
  url: string;
  headers: Headers;
  body: Record<string, unknown>;
}

interface Fixture {
  fetch: typeof fetch;
  captured: CapturedRequest[];
}

function fetchFixture(responder: (request: CapturedRequest) => Response): Fixture {
  const captured: CapturedRequest[] = [];
  return {
    captured,
    fetch: (async(input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const request: CapturedRequest = {
        url: String(input),
        headers: new Headers(init?.headers),
        body: typeof init?.body === 'string' ? JSON.parse(init.body) as Record<string, unknown> : {},
      };
      captured.push(request);
      return responder(request);
    }) as typeof fetch,
  };
}

function transportFor(fixture: Fixture): ProviderHttpTransport {
  return new ProviderHttpTransport({
    fetch: fixture.fetch,
    resolver: async() => [{ address: '93.184.216.34', family: 4 }],
  });
}

function sse(events: Array<Record<string, unknown>>): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream({
    start(controller) {
      for (const event of events) {
        controller.enqueue(encoder.encode(`event: ${String(event.type)}\ndata: ${JSON.stringify(event)}\n\n`));
      }
      controller.close();
    },
  });
}

function sseResponse(events: Array<Record<string, unknown>>): Response {
  return new Response(sse(events), {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  });
}

function textStream(text: string): Array<Record<string, unknown>> {
  return [
    {
      type: 'message_start',
      message: {
        id: 'msg_fixture',
        type: 'message',
        role: 'assistant',
        model: 'claude-sonnet-4-5-20250929',
        content: [],
        usage: { input_tokens: 3, output_tokens: 0 },
      },
    },
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } },
    { type: 'content_block_stop', index: 0 },
    {
      type: 'message_delta',
      delta: { stop_reason: 'end_turn' },
      usage: { output_tokens: 2 },
    },
    { type: 'message_stop' },
  ];
}

function request(overrides: Partial<GatewayRequest> = {}): GatewayRequest {
  return {
    model: 'claude-sonnet-4-5-20250929',
    instructions: 'Follow the fixture policy.',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }],
    tools: [],
    stream: true,
    protocolExtensions: {},
    ...overrides,
  };
}

async function collect(iterable: AsyncIterable<GatewayEvent>): Promise<GatewayEvent[]> {
  const events: GatewayEvent[] = [];
  for await (const event of iterable) events.push(event);
  return events;
}

async function rejection(iterable: AsyncIterable<GatewayEvent>): Promise<unknown> {
  try {
    await collect(iterable);
  } catch (error) {
    return error;
  }
  throw new Error('expected the adapter to reject');
}

describe('Pi Anthropic Messages runtime adapter', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it.each([
    { type: 'adaptive', display: 'omitted' },
    { type: 'enabled', budget_tokens: 1024, display: 'omitted' },
    { type: 'disabled' },
    { type: 'between_tools' },
  ])('preserves native Messages thinking $type and the structured response schema', async thinking => {
    const fixture = fetchFixture(() => sseResponse(textStream('{"label":"image"}')));
    const adapter = new AnthropicRuntimeAdapter({ transport: transportFor(fixture) });
    const outputConfig = {
      format: { type: 'json_schema',
        schema: { type: 'object', properties: { label: { type: 'string' } }, required: ['label'], additionalProperties: false } },
    };
    const image = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'YWJj' } };
    const parsed = new MessagesFrontend().parseRequest({
      model: 'claude-sonnet-4-5-20250929', max_tokens: 2048, thinking, output_config: outputConfig,
      messages: [{ role: 'user', content: [image] }],
    });

    expect(await collect(adapter.execute({ request: parsed, apiKey: 'fixture-key' })))
      .toContainEqual({ type: 'text.delta', text: '{"label":"image"}' });
    expect(fixture.captured).toHaveLength(1);
    expect(fixture.captured[0].body).toMatchObject({
      thinking, output_config: outputConfig, messages: [{ role: 'user', content: [image] }],
    });
  });

  it('rejects an unknown Messages thinking mode at the public frontend', () => {
    expect(() => new MessagesFrontend().parseRequest({
      model: 'claude-sonnet-4-5-20250929', thinking: { type: 'unknown' },
    })).toThrow('Unsupported Messages thinking mode');
  });

  it('preserves a Messages tool result image and error flag on the wire', async () => {
    const fixture = fetchFixture(() => sseResponse(textStream('received')));
    const adapter = new AnthropicRuntimeAdapter({ transport: transportFor(fixture) });
    const toolResult = {
      type: 'tool_result', tool_use_id: 'toolu_fixture', is_error: true,
      content: [
        { type: 'text', text: 'partial tool output' },
        { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'YWJj' } },
      ],
    };
    const parsed = new MessagesFrontend().parseRequest({
      model: 'claude-sonnet-4-5-20250929', max_tokens: 2048,
      tools: [{ name: 'inspect', input_schema: { type: 'object' } }],
      tool_choice: { type: 'auto' },
      messages: [
        { role: 'user', content: 'analyze' },
        { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_fixture', name: 'inspect', input: {} }] },
        { role: 'user', content: [toolResult] },
      ],
    });

    await collect(adapter.execute({ request: parsed, apiKey: 'fixture-key' }));
    expect(fixture.captured).toHaveLength(1);
    expect(fixture.captured[0].body).toMatchObject({ tool_choice: { type: 'auto' } });
    expect(fixture.captured[0].body.messages).toEqual(expect.arrayContaining([
      { role: 'user', content: [toolResult] },
    ]));
  });

  it('preserves signed and redacted thinking blocks when continuing Messages after a tool call', async () => {
    const fixture = fetchFixture(() => sseResponse(textStream('continued')));
    const adapter = new AnthropicRuntimeAdapter({ transport: transportFor(fixture) });
    const originalAssistant = {
      role: 'assistant',
      content: [
        { type: 'thinking', thinking: 'fixture reasoning', signature: 'fixture-signature' },
        { type: 'redacted_thinking', data: 'fixture-redacted-data' },
        { type: 'text', text: 'I will inspect the attachment.' },
        { type: 'tool_use', id: 'toolu_fixture', name: 'inspect', input: {} },
      ],
    };
    const parsed = new MessagesFrontend().parseRequest({
      model: 'claude-sonnet-4-5-20250929', max_tokens: 2048,
      messages: [
        { role: 'user', content: 'inspect it' },
        originalAssistant,
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_fixture', content: 'done' }] },
      ],
    });

    await collect(adapter.execute({ request: parsed, apiKey: 'fixture-key' }));
    expect(fixture.captured).toHaveLength(1);
    expect(fixture.captured[0].body.messages).toEqual(expect.arrayContaining([originalAssistant]));
  });

  it('streams Messages through pi at the exact approved endpoint and preserves the public wire contract', async() => {
    const fixture = fetchFixture(() => sseResponse([
      {
        type: 'message_start',
        message: {
          id: 'msg_anthropic',
          type: 'message',
          role: 'assistant',
          model: 'claude-sonnet-4-5-20250929',
          content: [],
          usage: { input_tokens: 4, output_tokens: 0, cache_read_input_tokens: 2 },
        },
      },
      { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'hi' } },
      { type: 'content_block_stop', index: 0 },
      { type: 'content_block_start', index: 1, content_block: { type: 'thinking', thinking: '' } },
      { type: 'content_block_delta', index: 1, delta: { type: 'thinking_delta', thinking: 'chain' } },
      { type: 'content_block_delta', index: 1, delta: { type: 'signature_delta', signature: 'sig' } },
      { type: 'content_block_stop', index: 1 },
      {
        type: 'content_block_start',
        index: 2,
        content_block: { type: 'tool_use', id: 'toolu_1', name: 'lookup', input: {} },
      },
      { type: 'content_block_delta', index: 2, delta: { type: 'input_json_delta', partial_json: '{"q":' } },
      { type: 'content_block_delta', index: 2, delta: { type: 'input_json_delta', partial_json: '"xpod"}' } },
      { type: 'content_block_stop', index: 2 },
      {
        type: 'message_delta',
        delta: { stop_reason: 'tool_use' },
        usage: { output_tokens: 6 },
      },
      { type: 'message_stop' },
    ]));
    const adapter = new AnthropicRuntimeAdapter({ transport: transportFor(fixture) });
    const events = await collect(adapter.execute({
      request: request({
        maxOutputTokens: 512,
        reasoning: { effort: '2048' },
        instructions: 'Follow the fixture policy.',
        messages: [
          { role: 'user', content: [{ type: 'text', text: 'read it' }] },
          {
            role: 'assistant',
            content: [{ type: 'text', text: 'reading' }],
            protocolExtensions: {
              tool_calls: [{
                id: 'toolu_read',
                type: 'function',
                function: { name: 'read_file', arguments: '{"path":"fixture.txt"}' },
              }],
            },
          },
          { role: 'tool', toolCallId: 'toolu_read', content: [{ type: 'text', text: 'contents' }] },
        ],
        tools: [{
          type: 'function',
          name: 'lookup',
          description: 'Lookup data',
          inputSchema: {
            type: 'object',
            properties: { q: { type: 'string' } },
            required: ['q'],
            additionalProperties: false,
          },
        }],
        protocolExtensions: { anthropic: { top_k: 5 } },
      }),
      apiKey: 'sk-ant-fixture',
      invocationMetadata: { sessionId: 'session-fixture', userAgent: 'Xpod/test' },
    }));

    expect(events).toEqual([
      { type: 'response.started', id: 'msg_anthropic' },
      { type: 'text.delta', text: 'hi' },
      { type: 'reasoning.delta', text: 'chain', blockIndex: 1 },
      { type: 'reasoning.signature', provider: 'anthropic', signature: 'sig', blockIndex: 1 },
      { type: 'tool.started', callId: 'toolu_1', name: 'lookup' },
      { type: 'tool.arguments.delta', callId: 'toolu_1', delta: '{"q":' },
      { type: 'tool.arguments.delta', callId: 'toolu_1', delta: '"xpod"}' },
      { type: 'tool.completed', callId: 'toolu_1' },
      { type: 'usage', usage: { inputTokens: 4, outputTokens: 6, cacheReadTokens: 2 } },
      { type: 'response.completed', finishReason: 'tool_use' },
    ]);

    expect(fixture.captured).toHaveLength(1);
    const captured = fixture.captured[0];
    expect(captured.url).toBe('https://api.anthropic.com/v1/messages');
    expect(new URL(captured.url).search).toBe('');
    expect(captured.headers.get('x-api-key')).toBe('sk-ant-fixture');
    expect(captured.headers.get('authorization')).toBeNull();
    expect(captured.headers.get('anthropic-version')).toBe('2023-06-01');
    expect(captured.headers.get('x-opencode-session')).toBe('session-fixture');
    expect(captured.headers.get('user-agent')).toBe('Xpod/test');
    expect(captured.headers.get('cookie')).toBeNull();
    expect(captured.body).toMatchObject({
      model: 'claude-sonnet-4-5-20250929',
      stream: true,
      max_tokens: 512,
      top_k: 5,
      system: 'Follow the fixture policy.',
      thinking: { type: 'enabled', budget_tokens: 2048 },
    });
    expect(captured.body.tools).toEqual([{
      name: 'lookup',
      description: 'Lookup data',
      input_schema: {
        type: 'object',
        properties: { q: { type: 'string' } },
        required: ['q'],
        additionalProperties: false,
      },
    }]);
    expect(captured.body.messages).toEqual([
      { role: 'user', content: [{ type: 'text', text: 'read it' }] },
      {
        role: 'assistant',
        content: [
          { type: 'text', text: 'reading' },
          { type: 'tool_use', id: 'toolu_read', name: 'read_file', input: { path: 'fixture.txt' } },
        ],
      },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_read', content: 'contents' }] },
    ]);
  });

  it('reports provider-native finish reasons and keeps non-stream callers on the streaming upstream', async() => {
    const fixture = fetchFixture(() => sseResponse([
      {
        type: 'message_start',
        message: {
          id: 'msg_stop',
          type: 'message',
          role: 'assistant',
          model: 'claude-sonnet-4-5-20250929',
          content: [],
          usage: { input_tokens: 1, output_tokens: 0 },
        },
      },
      { type: 'message_delta', delta: { stop_reason: 'max_tokens' }, usage: { output_tokens: 1 } },
      { type: 'message_stop' },
    ]));
    const adapter = new AnthropicRuntimeAdapter({ transport: transportFor(fixture) });

    await expect(collect(adapter.execute({
      request: request({ stream: false }),
      apiKey: 'sk-ant-fixture',
    }))).resolves.toContainEqual({ type: 'response.completed', finishReason: 'max_tokens' });
    expect(fixture.captured[0].body.stream).toBe(true);
  });

  it('honours a custom endpoint prefix and the Bailian Coding Plan Anthropic route', async() => {
    const customFixture = fetchFixture(() => sseResponse(textStream('custom')));
    const custom = new AnthropicRuntimeAdapter({
      provider: 'custom',
      transport: transportFor(customFixture),
      defaultBaseUrl: 'https://example.invalid/v1',
      safeBaseUrls: [],
      allowCredentialBaseUrl: true,
    });
    await collect(custom.execute({
      request: request({ model: 'claude-compatible' }),
      apiKey: 'sk-custom-fixture',
      credential: { baseUrl: 'https://custom.example' },
    }));
    expect(customFixture.captured[0].url).toBe('https://custom.example/v1/messages');
    expect(customFixture.captured[0].headers.get('x-api-key')).toBe('sk-custom-fixture');

    const bailianFixture = fetchFixture(() => sseResponse(textStream('bailian')));
    const bailian = new BailianRuntimeAdapter({ transport: transportFor(bailianFixture) });
    await collect(bailian.execute({
      request: request({ model: 'qwen-coder-plus', tools: [], reasoning: undefined }),
      apiKey: 'sk-sp-fixture',
      credential: {
        keyType: 'codingPlan',
        baseUrl: 'https://coding.dashscope.aliyuncs.com/apps/anthropic',
      },
    }));
    expect(bailianFixture.captured[0].url)
      .toBe('https://coding.dashscope.aliyuncs.com/apps/anthropic/messages');
    expect(bailianFixture.captured[0].headers.get('x-api-key')).toBe('sk-sp-fixture');
  });

  it('never reads ambient Anthropic credentials, endpoints, or custom headers', async() => {
    const identityTokenFile = '.test-data/pi-anthropic/does-not-exist-identity-token';
    vi.stubEnv('ANTHROPIC_API_KEY', 'sk-ant-ambient');
    vi.stubEnv('ANTHROPIC_AUTH_TOKEN', 'sk-ant-ambient-token');
    vi.stubEnv('ANTHROPIC_BASE_URL', 'https://ambient.invalid');
    vi.stubEnv('ANTHROPIC_CUSTOM_HEADERS', 'x-ambient: leaked');
    vi.stubEnv('ANTHROPIC_FEDERATION_RULE_ID', 'fed_fixture');
    vi.stubEnv('ANTHROPIC_ORGANIZATION_ID', 'org_fixture');
    vi.stubEnv('ANTHROPIC_SERVICE_ACCOUNT_ID', 'sa_fixture');
    vi.stubEnv('ANTHROPIC_IDENTITY_TOKEN_FILE', identityTokenFile);
    vi.stubEnv('PI_CACHE_RETENTION', 'long');

    const fixture = fetchFixture(() => sseResponse(textStream('scoped')));
    const adapter = new AnthropicRuntimeAdapter({ transport: transportFor(fixture) });
    await collect(adapter.execute({
      request: request({ instructions: 'Ambient-free.' }),
      apiKey: 'sk-ant-scoped',
    }));

    expect(fixture.captured).toHaveLength(1);
    const captured = fixture.captured[0];
    expect(captured.url).toBe('https://api.anthropic.com/v1/messages');
    expect(captured.headers.get('x-api-key')).toBe('sk-ant-scoped');
    expect(captured.headers.get('authorization')).toBeNull();
    expect(captured.headers.get('x-ambient')).toBeNull();
    expect(captured.body).not.toHaveProperty('cache_control');
  });

  it('rejects a blank scoped key before any SDK request', async() => {
    const fixture = fetchFixture(() => sseResponse(textStream('never')));
    const adapter = new AnthropicRuntimeAdapter({ transport: transportFor(fixture) });

    await expect(rejection(adapter.execute({
      request: request(),
      apiKey: '   ',
    }))).resolves.toMatchObject({
      code: 'credential_unavailable',
      status: 401,
      details: { provider: 'anthropic', capability: 'apiKey' },
    });
    expect(fixture.captured).toHaveLength(0);
  });

  it.each([
    { status: 401, classification: 'authentication' },
    { status: 403, classification: 'authorization' },
    { status: 429, classification: 'rate_limited', retryAfter: '17' },
    { status: 503, classification: 'upstream_unavailable', retryAfter: '9' },
  ])('preserves HTTP $status with Retry-After and one upstream attempt', async({ status, classification, retryAfter }) => {
    const secret = `sk-ant-error-${status}`;
    const fixture = fetchFixture(() => new Response(`body leaks ${secret}`, {
      status,
      headers: retryAfter ? { 'Retry-After': retryAfter } : {},
    }));
    const adapter = new AnthropicRuntimeAdapter({ transport: transportFor(fixture) });

    const error = await rejection(adapter.execute({
      request: request(),
      apiKey: secret,
    })) as GatewayProtocolError;

    expect(error).toMatchObject({
      code: 'provider_error',
      status,
      details: {
        provider: 'anthropic',
        providerStatusCode: status,
        classification,
        ...(retryAfter ? { retryAfter } : {}),
      },
    });
    expect(error.message).not.toContain(secret);
    expect(JSON.stringify(error)).not.toContain(secret);
    expect(fixture.captured).toHaveLength(1);
  });

  it('keeps the overloaded stream-error status and redacts the provider message', async() => {
    const fixture = fetchFixture(() => sseResponse([
      {
        type: 'message_start',
        message: {
          id: 'msg_error',
          type: 'message',
          role: 'assistant',
          model: 'claude-sonnet-4-5-20250929',
          content: [],
          usage: { input_tokens: 1, output_tokens: 0 },
        },
      },
      {
        type: 'error',
        error: { type: 'overloaded_error', message: 'secret is sk-ant-stream-secret' },
      },
    ]));
    const adapter = new AnthropicRuntimeAdapter({ transport: transportFor(fixture) });

    const error = await rejection(adapter.execute({
      request: request(),
      apiKey: 'sk-ant-stream-secret',
    })) as GatewayProtocolError;

    expect(error).toMatchObject({ code: 'provider_error', status: 503 });
    expect(error.details).toMatchObject({
      provider: 'anthropic',
      providerStatusCode: 503,
      classification: 'upstream_unavailable',
      providerErrorType: 'overloaded_error',
    });
    expect(JSON.stringify(error)).not.toContain('sk-ant-stream-secret');
  });

  it('records a split overloaded error only after the complete CRLF frame arrives', async() => {
    const secret = 'sk-ant-split-secret';
    const payload = JSON.stringify({
      type: 'error',
      error: { type: 'overloaded_error', message: `synthetic refusal: ${secret}` },
    });
    const chunks = [
      `event: error\r\ndata: ${payload.slice(0, 7)}`,
      payload.slice(7, 19),
      // The CR of this CRLF pair ends one chunk; the LF opens the next.
      `${payload.slice(19)}\r`,
      '\n\r\n',
    ];
    const encoder = new TextEncoder();
    const fixture = fetchFixture(() => new Response(new ReadableStream({
      async start(controller) {
        for (const chunk of chunks) {
          controller.enqueue(encoder.encode(chunk));
          await new Promise((resolve) => setTimeout(resolve, 1));
        }
        controller.close();
      },
    }), { status: 200, headers: { 'content-type': 'text/event-stream' } }));
    const adapter = new AnthropicRuntimeAdapter({ transport: transportFor(fixture) });

    const error = await rejection(adapter.execute({
      request: request(),
      apiKey: secret,
    })) as GatewayProtocolError;

    expect(error).toMatchObject({ code: 'provider_error', status: 503 });
    expect(error.details).toMatchObject({
      provider: 'anthropic',
      providerStatusCode: 503,
      classification: 'upstream_unavailable',
      providerErrorType: 'overloaded_error',
    });
    expect(JSON.stringify(error)).not.toContain(secret);
    expect(fixture.captured).toHaveLength(1);
  });

  it('keeps the first parseable error frame instead of a later frame', async() => {
    const fixture = fetchFixture(() => sseResponse([
      { type: 'error', error: { type: 'overloaded_error', message: 'first' } },
      { type: 'error', error: { type: 'rate_limit_error', message: 'second' } },
    ]));
    const adapter = new AnthropicRuntimeAdapter({ transport: transportFor(fixture) });

    const error = await rejection(adapter.execute({
      request: request(),
      apiKey: 'sk-ant-fixture',
    })) as GatewayProtocolError;

    expect(error).toMatchObject({ code: 'provider_error', status: 503 });
    expect(error.details).toMatchObject({ providerErrorType: 'overloaded_error' });
  });

  it('skips a malformed complete error frame and keeps the next parseable frame', async() => {
    const encoder = new TextEncoder();
    const fixture = fetchFixture(() => new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(encoder.encode('event: error\ndata: {not-json\n\n'));
        controller.enqueue(encoder.encode(
          `event: error\ndata: ${JSON.stringify({
            type: 'error',
            error: { type: 'overloaded_error', message: 'valid second frame' },
          })}\n\n`,
        ));
        controller.close();
      },
    }), { status: 200, headers: { 'content-type': 'text/event-stream' } }));
    const adapter = new AnthropicRuntimeAdapter({ transport: transportFor(fixture) });

    const error = await rejection(adapter.execute({
      request: request(),
      apiKey: 'sk-ant-fixture',
    })) as GatewayProtocolError;

    expect(error).toMatchObject({ code: 'provider_error', status: 503 });
    expect(error.details).toMatchObject({
      providerErrorType: 'overloaded_error',
      providerStatusCode: 503,
    });
    expect(fixture.captured).toHaveLength(1);
  });

  it('sanitizes a truncated stream without surfacing pi or provider internals', async() => {
    const fixture = fetchFixture(() => sseResponse([
      {
        type: 'message_start',
        message: {
          id: 'msg_truncated',
          type: 'message',
          role: 'assistant',
          model: 'claude-sonnet-4-5-20250929',
          content: [],
          usage: { input_tokens: 1, output_tokens: 0 },
        },
      },
      { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'partial' } },
    ]));
    const adapter = new AnthropicRuntimeAdapter({ transport: transportFor(fixture) });

    const error = await rejection(adapter.execute({
      request: request(),
      apiKey: 'sk-ant-fixture',
    })) as GatewayProtocolError;

    expect(error).toMatchObject({ code: 'provider_error', status: 502 });
    expect(error.message).toBe('Provider stream failed');
    expect(JSON.stringify(error)).not.toContain('msg_truncated');
  });

  it('does not fetch when the caller signal is already aborted', async() => {
    const fixture = fetchFixture(() => sseResponse(textStream('never')));
    const adapter = new AnthropicRuntimeAdapter({ transport: transportFor(fixture) });
    const controller = new AbortController();
    controller.abort();

    const error = await rejection(adapter.execute({
      request: request(),
      apiKey: 'sk-ant-fixture',
      signal: controller.signal,
    })) as Error;

    expect(error.name).toBe('AbortError');
    expect(fixture.captured).toHaveLength(0);
  });

  it('cancels an in-flight stream when the caller aborts', async() => {
    const encoder = new TextEncoder();
    let bodyController: ReadableStreamDefaultController<Uint8Array> | undefined;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        bodyController = controller;
        controller.enqueue(encoder.encode([
          `event: message_start\ndata: ${JSON.stringify({
            type: 'message_start',
            message: {
              id: 'msg_abort',
              type: 'message',
              role: 'assistant',
              model: 'claude-sonnet-4-5-20250929',
              content: [],
              usage: { input_tokens: 1, output_tokens: 0 },
            },
          })}\n\n`,
          `event: content_block_start\ndata: ${JSON.stringify({
            type: 'content_block_start',
            index: 0,
            content_block: { type: 'text', text: '' },
          })}\n\n`,
          `event: content_block_delta\ndata: ${JSON.stringify({
            type: 'content_block_delta',
            index: 0,
            delta: { type: 'text_delta', text: 'first' },
          })}\n\n`,
        ].join('')));
      },
    });
    const fixture = fetchFixture(() => new Response(body, {
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
    }));
    const adapter = new AnthropicRuntimeAdapter({ transport: transportFor(fixture) });
    const controller = new AbortController();
    const iterator = adapter.execute({
      request: request(),
      apiKey: 'sk-ant-fixture',
      signal: controller.signal,
    })[Symbol.asyncIterator]();

    await expect(iterator.next()).resolves.toEqual({
      done: false,
      value: { type: 'response.started', id: 'msg_abort' },
    });
    controller.abort();
    // The buffered delta may already be in flight; the stream must still end
    // with an AbortError instead of a clean completion.
    const error = await rejection({ [Symbol.asyncIterator]: () => iterator }) as Error;

    expect(error.name).toBe('AbortError');
    expect(fixture.captured).toHaveLength(1);
    expect(bodyController).toBeDefined();
  });

  it('forwards CRLF Messages chunks unchanged apart from inspection', async() => {
    const encoder = new TextEncoder();
    const frames = textStream('crlf').map(
      (event) => `event: ${String(event.type)}\r\ndata: ${JSON.stringify(event)}\r\n\r\n`,
    );
    // Put one CR at the end of a chunk and its LF at the start of the next, and
    // split a JSON body mid-string, so neither framing nor decoding may assume
    // chunk-aligned records.
    const payloadIndex = frames[1].indexOf('{"type"') + 4;
    const pieces = [
      frames.slice(0, 1).join(''),
      frames[1].slice(0, payloadIndex),
      `${frames[1].slice(payloadIndex)}\r`,
      `\n${frames.slice(2).join('')}`,
    ];
    const fixture = fetchFixture(() => new Response(new ReadableStream({
      async start(controller) {
        for (const piece of pieces) {
          controller.enqueue(encoder.encode(piece));
          await new Promise((resolve) => setTimeout(resolve, 1));
        }
        controller.close();
      },
    }), { status: 200, headers: { 'content-type': 'text/event-stream' } }));
    const adapter = new AnthropicRuntimeAdapter({ transport: transportFor(fixture) });

    const events = await collect(adapter.execute({
      request: request(),
      apiKey: 'sk-ant-fixture',
    }));

    expect(events).toContainEqual({ type: 'text.delta', text: 'crlf' });
    expect(events).toContainEqual({ type: 'response.completed', finishReason: 'end_turn' });
    expect(fixture.captured).toHaveLength(1);
  });

  it('drops an oversized unterminated frame and still records the next error frame', async() => {
    const encoder = new TextEncoder();
    const oversized = `event: content_block_delta\ndata: ${JSON.stringify({
      type: 'content_block_delta',
      index: 0,
      delta: { type: 'text_delta', text: 'x'.repeat(70 * 1024) },
    })}`;
    const fixture = fetchFixture(() => new Response(new ReadableStream({
      async start(controller) {
        for (const piece of [
          oversized.slice(0, 40 * 1024),
          oversized.slice(40 * 1024) + '\n\n',
          `event: error\ndata: ${JSON.stringify({
            type: 'error',
            error: { type: 'overloaded_error', message: 'after oversized frame' },
          })}\n\n`,
        ]) {
          controller.enqueue(encoder.encode(piece));
          await new Promise((resolve) => setTimeout(resolve, 1));
        }
        controller.close();
      },
    }), { status: 200, headers: { 'content-type': 'text/event-stream' } }));
    const adapter = new AnthropicRuntimeAdapter({ transport: transportFor(fixture) });

    const error = await rejection(adapter.execute({
      request: request(),
      apiKey: 'sk-ant-fixture',
    })) as GatewayProtocolError;

    expect(error).toMatchObject({ code: 'provider_error', status: 503 });
    expect(error.details).toMatchObject({ providerErrorType: 'overloaded_error' });
    expect(fixture.captured).toHaveLength(1);
  });

  it('preserves the CRLF delimiter state when an oversized comment precedes the next frame', async() => {
    const encoder = new TextEncoder();
    const secret = 'sk-ant-oversize-sentinel';
    const fixture = fetchFixture(() => new Response(new ReadableStream({
      async start(controller) {
        // The giant comment line ends with CRLF; the next chunk starts with the
        // blank-line CRLF that terminates the oversized frame and then carries a
        // valid error frame. The delimiter state must survive discard mode.
        controller.enqueue(encoder.encode(`: ${'f'.repeat(66 * 1024)}\r\n`));
        await new Promise((resolve) => setTimeout(resolve, 1));
        controller.enqueue(encoder.encode(
          `\r\nevent: error\r\ndata: ${JSON.stringify({
            type: 'error',
            error: { type: 'overloaded_error', message: `fixture overloaded ${secret}` },
          })}\r\n\r\n`,
        ));
        controller.close();
      },
    }), { status: 200, headers: { 'content-type': 'text/event-stream' } }));
    const adapter = new AnthropicRuntimeAdapter({ transport: transportFor(fixture) });

    const error = await rejection(adapter.execute({
      request: request(),
      apiKey: secret,
    })) as GatewayProtocolError;

    expect(error).toMatchObject({ code: 'provider_error', status: 503 });
    expect(error.details).toMatchObject({ providerErrorType: 'overloaded_error' });
    expect(JSON.stringify(error)).not.toContain(secret);
    expect(fixture.captured).toHaveLength(1);
  });

  it('drops a complete oversized error frame before parsing and stays opaque', async() => {
    const encoder = new TextEncoder();
    const secret = 'fixture-token-sentinel-not-real';
    const fixture = fetchFixture(() => new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(encoder.encode(
          `event: error\r\ndata: ${JSON.stringify({
            type: 'error',
            error: { type: 'overloaded_error', message: 'f'.repeat(66_000) + secret },
          })}\r\n\r\n`,
        ));
        controller.close();
      },
    }), { status: 200, headers: { 'content-type': 'text/event-stream' } }));
    const adapter = new AnthropicRuntimeAdapter({ transport: transportFor(fixture) });

    const error = await rejection(adapter.execute({
      request: request(),
      apiKey: secret,
    })) as GatewayProtocolError;

    // The oversized frame is discarded before parse, so the provider's status
    // and 66KB message must not be reflected through the public diagnostic.
    expect(error).toMatchObject({ code: 'provider_error', status: 502 });
    expect(error.message).toBe('Provider stream failed');
    expect((error.message ?? '').length).toBeLessThan(1_000);
    expect(JSON.stringify(error)).not.toContain(secret);
    expect(fixture.captured).toHaveLength(1);
  });

  it('decodes an already-open forwarded Messages stream without another upstream call', async() => {
    const encoder = new TextEncoder();
    const frames = [
      `event: message_start\r\ndata: ${JSON.stringify({
        type: 'message_start',
        message: {
          id: 'msg_forwarded',
          type: 'message',
          role: 'assistant',
          model: 'claude-sonnet-4-5-20250929',
          content: [],
          usage: { input_tokens: 5, output_tokens: 0, cache_read_input_tokens: 2 },
        },
      })}\r\n\r\n`,
      `event: content_block_start\r\ndata: ${JSON.stringify({
        type: 'content_block_start',
        index: 0,
        content_block: { type: 'text', text: '' },
      })}\r\n\r\n`,
      `event: content_block_delta\r\ndata: ${JSON.stringify({
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'text_delta', text: 'forwarded' },
      })}\r\n\r\n`,
      `event: content_block_stop\r\ndata: ${JSON.stringify({ type: 'content_block_stop', index: 0 })}\r\n\r\n`,
      `event: message_delta\r\ndata: ${JSON.stringify({
        type: 'message_delta',
        delta: { stop_reason: 'end_turn' },
        usage: { output_tokens: 1 },
      })}\r\n\r\n`,
      'event: message_stop\ndata: {"type":"message_stop"}',
    ];
    const splitAt = frames[2].indexOf('forwarded') + 4;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const part of [
          frames.slice(0, 2).join(''),
          frames[2].slice(0, splitAt),
          frames[2].slice(splitAt),
          frames.slice(3).join(''),
        ]) {
          controller.enqueue(encoder.encode(part));
        }
        controller.close();
      },
    });

    await expect(collect(parseAnthropicMessagesSse(parseSseStream(stream), 'sk-ant-secret'))).resolves.toEqual([
      { type: 'response.started', id: 'msg_forwarded' },
      { type: 'text.delta', text: 'forwarded' },
      // The legacy receiving decoder reports the message_delta usage record.
      { type: 'usage', usage: { outputTokens: 1 } },
      { type: 'response.completed', finishReason: 'end_turn' },
    ]);
    expect(parseAnthropicUsage({ input_tokens: 3, cache_creation_input_tokens: 1 }))
      .toEqual({ inputTokens: 3, cacheWriteTokens: 1 });
  });
});
