import { describe, expect, it } from 'vitest';

import { GatewayProtocolError } from '../../../src/api/ai-gateway/errors';
import type { GatewayEvent, GatewayRequest } from '../../../src/api/ai-gateway/types';
import { ChatCompletionsFrontend } from '../../../src/api/ai-gateway/protocol/ChatCompletionsFrontend';
import { ResponsesFrontend } from '../../../src/api/ai-gateway/protocol/ResponsesFrontend';
import { AnthropicRuntimeAdapter } from '../../../src/api/ai-gateway/providers/AnthropicRuntimeAdapter';
import { BailianRuntimeAdapter } from '../../../src/api/ai-gateway/providers/BailianRuntimeAdapter';
import { DeepSeekRuntimeAdapter } from '../../../src/api/ai-gateway/providers/DeepSeekRuntimeAdapter';
import { KimiRuntimeAdapter } from '../../../src/api/ai-gateway/providers/KimiRuntimeAdapter';
import { OpenAiRuntimeAdapter } from '../../../src/api/ai-gateway/providers/OpenAiRuntimeAdapter';
import { CustomRuntimeAdapter } from '../../../src/api/ai-gateway/providers/CustomRuntimeAdapter';
import { mergeRuntimeCredential, offeringRuntimeCredential } from '../../../src/api/ai-gateway/routing/CredentialRoutingScope';
import { ProviderRuntimeRegistry } from '../../../src/api/ai-gateway/providers/ProviderRuntimeRegistry';
import {
  createDefaultProviderRegistry,
  ProviderRegistry,
} from '../../../src/api/ai-gateway/providers/ProviderRegistry';
import {
  ProviderHttpTransport,
  normalizeProviderProxyUrl,
  parseSseStream,
} from '../../../src/api/service/provider-http-transport';

interface CapturedRequest {
  url: string;
  init: RequestInit;
  body: Record<string, any>;
  headers: Headers;
}

function baseRequest(overrides: Partial<GatewayRequest> = {}): GatewayRequest {
  return {
    model: 'model-under-test',
    instructions: 'Use strict JSON when tools are called.',
    messages: [
      {
        role: 'user',
        content: [
          { type: 'text', text: 'hello' },
          { type: 'image', imageUrl: 'https://example.test/image.png', detail: 'low' },
        ],
      },
    ],
    tools: [
      {
        type: 'function',
        name: 'lookup',
        description: 'Lookup data',
        inputSchema: { type: 'object', properties: { q: { type: 'string' } } },
      },
    ],
    reasoning: { effort: 'medium', exposeSummary: true },
    stream: true,
    protocolExtensions: {},
    ...overrides,
  };
}

function sse(lines: string[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream({
    start(controller) {
      for (const line of lines) {
        controller.enqueue(encoder.encode(line));
      }
      controller.close();
    },
  });
}

function jsonSse(events: Array<Record<string, unknown> | '[DONE]'>): ReadableStream<Uint8Array> {
  return sse(events.map((event) => event === '[DONE]' ? 'data: [DONE]\n\n' : `data: ${JSON.stringify(event)}\n\n`));
}

/** Real Anthropic SSE frames carry the event name; the vendor SDK dispatches on it. */
function anthropicSse(events: Array<Record<string, unknown>>): ReadableStream<Uint8Array> {
  return sse(events.map((event) => `event: ${String(event.type)}\ndata: ${JSON.stringify(event)}\n\n`));
}

function fetchFixture(response: Response | (() => Response)): { fetch: typeof fetch; captured: CapturedRequest[] } {
  const captured: CapturedRequest[] = [];
  return {
    captured,
    fetch: (async(url: string | URL | Request, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      const rawBody = typeof init?.body === 'string' ? init.body : '{}';
      captured.push({
        url: String(url),
        init: init ?? {},
        body: JSON.parse(rawBody),
        headers,
      });
      return typeof response === 'function' ? response() : response;
    }) as typeof fetch,
  };
}

async function collect(iterable: AsyncIterable<GatewayEvent>): Promise<GatewayEvent[]> {
  const events: GatewayEvent[] = [];
  for await (const event of iterable) {
    events.push(event);
  }
  return events;
}

describe('Provider runtime adapters', () => {
  it.each(['custom', 'openai', 'anthropic', 'bailian'])('preserves session metadata without forwarding credential headers (%s)', async provider => {
    const fixture = fetchFixture(() => new Response(jsonSse(['[DONE]']), { status: 200 }));
    const runtimes = new ProviderRuntimeRegistry({
      registry: createDefaultProviderRegistry(),
      transport: new ProviderHttpTransport({ fetch: fixture.fetch, resolver: async () => [{ address: '93.184.216.34', family: 4 }] }),
    });
    const invocationMetadata = {
      sessionId: 'stable-conversation-123', userAgent: 'Xpod/0.4.21',
      authorization: 'Bearer gateway-key', cookie: 'secret-cookie', host: 'evil.test', dpop: 'secret-proof',
    };
    await collect(runtimes.get(provider).execute({
      request: baseRequest({ messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }], tools: [], reasoning: undefined }),
      apiKey: 'provider-key', invocationMetadata,
      credential: { baseUrl: provider === 'custom' ? 'https://endpoint.example/v1' : undefined,
        metadata: { headers: { authorization: 'Bearer pod-key', host: 'evil.test', 'x-opencode-session': 'pod-session' } } },
    }));
    const headers = fixture.captured[0].headers;
    expect(headers.get('x-opencode-session')).toBe('stable-conversation-123');
    expect(headers.get('user-agent')).toBe('Xpod/0.4.21');
    expect(headers.get(provider === 'anthropic' ? 'x-api-key' : 'authorization'))
      .toBe(provider === 'anthropic' ? 'provider-key' : 'Bearer provider-key');
    for (const name of ['cookie', 'dpop', 'host', 'x-forwarded-for']) expect(headers.has(name)).toBe(false);
    expect(JSON.stringify([...headers])).not.toContain('gateway-key');
    expect(JSON.stringify([...headers])).not.toContain('pod-key');
  });

  it('creates adapters by provider id through a shared runtime registry and fails unknown providers', async () => {
    const fixture = fetchFixture(() => new Response(jsonSse([
      { id: 'chatcmpl_factory', choices: [{ delta: { role: 'assistant' } }] },
      { choices: [{ delta: { content: 'ok' }, finish_reason: 'stop' }] },
      '[DONE]',
    ]), { status: 200 }));
    const transport = new ProviderHttpTransport({ fetch: fixture.fetch, resolver: async () => [{ address: '93.184.216.34', family: 4 }] });
    const runtimes = new ProviderRuntimeRegistry({
      registry: createDefaultProviderRegistry(),
      transport,
    });

    await expect(collect(runtimes.get('kimi').execute({
      request: baseRequest({ model: 'kimi-k2' }),
      apiKey: 'sk-kimi',
    }))).resolves.toContainEqual({ type: 'text.delta', text: 'ok' });
    expect(fixture.captured[0].url).toBe('https://api.moonshot.ai/v1/chat/completions');
    expect(runtimes.list().map((adapter) => adapter.provider).sort()).toEqual([
      'anthropic',
      'bailian',
      'custom',
      'deepseek',
      'kimi',
      'ollama',
      'openai',
      'zhipu',
    ]);
    expect(() => runtimes.get('unknown')).toThrow(GatewayProtocolError);
  });

  it.each(['deepseek', 'kimi'])('reads %s model capabilities discovered after runtime initialization', async (provider) => {
    const registry = createDefaultProviderRegistry();
    const fixture = fetchFixture(() => new Response(jsonSse(['[DONE]']), { status: 200 }));
    const runtimes = new ProviderRuntimeRegistry({
      registry,
      transport: new ProviderHttpTransport({
        fetch: fixture.fetch,
        resolver: async () => [{ address: '93.184.216.34', family: 4 }],
      }),
    });
    const adapter = runtimes.get(provider);
    const model = `${provider}-discovered-test`;
    const input = {
      request: baseRequest({
        model,
        messages: [{ role: 'user' as const, content: [{ type: 'text' as const, text: 'hello' }] }],
        reasoning: { effort: 'medium' },
      }),
      apiKey: 'test-key',
    };
    await expect(collect(adapter.execute(input))).rejects.toMatchObject({ code: 'invalid_request' });
    registry.mergeDiscoveredModels(provider, [{ id: model, capabilities: { reasoningEffort: true } }]);
    await expect(collect(adapter.execute(input))).resolves.toBeDefined();
    expect(fixture.captured[0].body.reasoning_effort).toBe(provider === 'kimi' ? 'max' : 'high');

    registry.mergeDiscoveredModels(provider, [{ id: model, capabilities: { reasoningEffort: false } }]);
    await expect(collect(adapter.execute(input))).rejects.toMatchObject({ code: 'invalid_request' });
    expect(fixture.captured).toHaveLength(1);
  });

  it('routes custom OpenAI-compatible providers through the credential base URL', async () => {
    const fixture = fetchFixture(() => new Response(jsonSse([
      { id: 'chatcmpl_custom', choices: [{ delta: { role: 'assistant' } }] },
      { choices: [{ delta: { content: 'custom-ok' }, finish_reason: 'stop' }] },
      '[DONE]',
    ]), { status: 200 }));
    const runtimes = new ProviderRuntimeRegistry({
      registry: createDefaultProviderRegistry(),
      transport: new ProviderHttpTransport({ fetch: fixture.fetch }),
    });

    await expect(collect(runtimes.get('custom').execute({
      request: baseRequest({ model: 'gpt-5.6-sol' }),
      apiKey: 'sk-custom-secret',
      credential: { baseUrl: 'https://timicc.example' },
    }))).resolves.toContainEqual({ type: 'text.delta', text: 'custom-ok' });

    expect(fixture.captured[0].url).toBe('https://timicc.example/v1/chat/completions');
    expect(fixture.captured[0].headers.get('Authorization')).toBe('Bearer sk-custom-secret');
  });

  it('allows a trusted local runtime credential to call a loopback custom provider', async () => {
    const fixture = fetchFixture(() => new Response(jsonSse([
      { id: 'chatcmpl_local', choices: [{ delta: { role: 'assistant' } }] },
      { choices: [{ delta: { content: 'local-custom-ok' }, finish_reason: 'stop' }] },
      '[DONE]',
    ]), { status: 200 }));
    const runtimes = new ProviderRuntimeRegistry({
      registry: createDefaultProviderRegistry(),
      transport: new ProviderHttpTransport({ fetch: fixture.fetch }),
    });

    await expect(collect(runtimes.get('custom').execute({
      request: baseRequest({ model: 'local-fixture-chat' }),
      apiKey: 'local-provider-secret',
      credential: {
        baseUrl: 'http://127.0.0.1:5790/v1',
        allowPrivateNetwork: true,
      } as never,
    }))).resolves.toContainEqual({ type: 'text.delta', text: 'local-custom-ok' });

    expect(fixture.captured[0].url).toBe('http://127.0.0.1:5790/v1/chat/completions');
    expect(fixture.captured[0].headers.get('Authorization')).toBe('Bearer local-provider-secret');
  });

  it('blocks a loopback custom provider without the trusted local runtime flag', async () => {
    const fixture = fetchFixture(() => new Response(jsonSse(['[DONE]']), { status: 200 }));
    const runtimes = new ProviderRuntimeRegistry({
      registry: createDefaultProviderRegistry(),
      transport: new ProviderHttpTransport({ fetch: fixture.fetch }),
    });

    await expect(collect(runtimes.get('custom').execute({
      request: baseRequest({ model: 'local-fixture-chat' }),
      apiKey: 'must-not-leave-cloud',
      credential: { baseUrl: 'http://127.0.0.1:5790/v1' },
    }))).rejects.toMatchObject({ code: 'provider_error', status: 502 });
    expect(fixture.captured).toHaveLength(0);
  });

  it.each([
    'insufficient_quota',
    'billing_hard_limit_reached',
    'credit_balance_exhausted',
    'organization_spend_limit_exceeded',
    'project_spend_limit_exceeded',
    'organization_usage_limit_exceeded',
    'subscription_sharing_usage_limit_exceeded',
  ])('does not probe a different protocol after a custom endpoint reports %s', async (code) => {
    const fixture = fetchFixture(() => Response.json(
      { error: { code, message: 'private quota response' } },
      { status: 429 },
    ));
    const runtimes = new ProviderRuntimeRegistry({
      registry: createDefaultProviderRegistry(),
      transport: new ProviderHttpTransport({ fetch: fixture.fetch, resolver: async () => [{ address: '93.184.216.34', family: 4 }] }),
    });
    await expect(collect(runtimes.get('custom').execute({
      request: baseRequest(),
      apiKey: 'fixture-provider-key',
      credential: { baseUrl: 'https://provider.example/v1', compatibility: 'auto' },
    }))).rejects.toMatchObject({ status: 429, details: { classification: 'quota_exhausted' } });
    expect(fixture.captured).toHaveLength(1);
    expect(fixture.captured[0].url).toBe('https://provider.example/v1/chat/completions');
  });

  it.each(['explicit', 'offering'] as const)('routes %s Anthropic-compatible custom providers through /messages', async mode => {
    const fixture = fetchFixture(() => new Response(anthropicSse([
      { type: 'message_start', message: { id: 'msg_custom', usage: { input_tokens: 1, output_tokens: 0 } } },
      { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'anthropic-ok' } },
      { type: 'content_block_stop', index: 0 },
      { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 1 } },
      { type: 'message_stop' },
    ]), { status: 200 }));
    const registry = createDefaultProviderRegistry();
    const runtimes = new ProviderRuntimeRegistry({
      registry,
      transport: new ProviderHttpTransport({ fetch: fixture.fetch }),
    });
    const offering = registry.requireOffering('custom', 'anthropic-compatible');
    const credential = mergeRuntimeCredential({
      offering: offeringRuntimeCredential(offering, 'anthropic'),
      metadata: {
        baseUrl: 'https://custom.example',
        ...(mode === 'explicit' ? { compatibility: 'anthropic' } : {}),
      },
    });

    await expect(collect(runtimes.get('custom').execute({
      request: baseRequest({ model: 'claude-compatible' }),
      apiKey: 'custom-secret',
      credential,
    }))).resolves.toContainEqual({ type: 'text.delta', text: 'anthropic-ok' });
    expect(fixture.captured).toHaveLength(1);
    expect(fixture.captured[0].url).toBe('https://custom.example/v1/messages');
    expect(fixture.captured[0].headers.get('x-api-key')).toBe('custom-secret');
  });

  it('routes Ollama local chat completions without an Authorization header', async () => {
    const fixture = fetchFixture(() => new Response(jsonSse([
      { id: 'chatcmpl_ollama', choices: [{ delta: { role: 'assistant' } }] },
      { choices: [{ delta: { content: 'local-ok' }, finish_reason: 'stop' }] },
      '[DONE]',
    ]), { status: 200 }));
    const runtimes = new ProviderRuntimeRegistry({
      registry: createDefaultProviderRegistry(),
      transport: new ProviderHttpTransport({ fetch: fixture.fetch }),
    });

    await expect(collect(runtimes.get('ollama').execute({
      request: baseRequest({
        model: 'llama3.2:latest',
        messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }],
        tools: [],
        reasoning: undefined,
      }),
      apiKey: '',
      credential: { allowPrivateNetwork: true },
    }))).resolves.toContainEqual({ type: 'text.delta', text: 'local-ok' });

    expect(fixture.captured[0].url).toBe('http://localhost:11434/v1/chat/completions');
    expect(fixture.captured[0].headers.has('Authorization')).toBe(false);
  });

  it('uses the OpenAI provider descriptor allowlist when routing to a configured fixture endpoint', async () => {
    const fixture = fetchFixture(new Response(jsonSse([
      { type: 'response.created', response: { id: 'resp_fixture' } },
      { type: 'response.output_text.delta', delta: 'fixture-ok' },
      { type: 'response.completed', response: { status: 'completed' } },
      '[DONE]',
    ]), { status: 200 }));
    const registry = createDefaultProviderRegistry();
    registry.register({
      ...registry.requireProvider('openai'),
      defaultBaseUrl: 'https://fixture.example/v1',
      safeBaseUrls: ['https://fixture.example/v1'],
    });
    const runtimes = new ProviderRuntimeRegistry({
      registry,
      transport: new ProviderHttpTransport({ fetch: fixture.fetch }),
    });

    await expect(collect(runtimes.get('openai').execute({
      request: baseRequest({ model: 'gpt-5', maxOutputTokens: 64 }),
      apiKey: 'fixture-provider-token',
    }))).resolves.toContainEqual({ type: 'text.delta', text: 'fixture-ok' });

    expect(fixture.captured[0].url).toBe('https://fixture.example/v1/responses');
    expect(fixture.captured[0].headers.get('Authorization')).toBe('Bearer fixture-provider-token');
  });

  it('fails an OpenAI Responses response.failed frame opaquely while keeping ordinary text intact', async () => {
    const secret = 'sk-responses-SENTINEL';
    const fixture = fetchFixture(new Response(jsonSse([
      { type: 'response.created', response: { id: 'resp_failed' } },
      { type: 'response.output_text.delta', delta: 'partial-answer' },
      {
        type: 'response.failed',
        response: {
          status: 'failed',
          error: { type: 'invalid_request_error', code: 'invalid_api_key', message: `Incorrect API key: ${secret}` },
        },
      },
      '[DONE]',
    ]), { status: 200 }));
    const adapter = new OpenAiRuntimeAdapter({ transport: new ProviderHttpTransport({ fetch: fixture.fetch }) });

    const seen: GatewayEvent[] = [];
    const failure = await (async () => {
      try {
        for await (const event of adapter.execute({
          request: baseRequest({ model: 'gpt-5' }),
          apiKey: secret,
        })) seen.push(event);
        return undefined;
      } catch (error) {
        return error as Error;
      }
    })();
    expect(seen).toEqual([
      { type: 'response.started', id: 'resp_failed' },
      { type: 'text.delta', text: 'partial-answer' },
    ]);
    expect(failure).toBeInstanceOf(GatewayProtocolError);
    expect(failure?.message).not.toContain(secret);
    expect(`${failure?.stack ?? ''}`).not.toContain(secret);
  });

  it('streams OpenAI Responses events without buffering and preserves tools, reasoning, usage and image input', async () => {
    const fixture = fetchFixture(new Response(jsonSse([
      { type: 'response.created', response: { id: 'resp_openai' } },
      { type: 'response.output_text.delta', delta: 'hel' },
      { type: 'response.output_item.done', item: { id: 'msg_1', type: 'message' } },
      { type: 'response.reasoning_summary_text.delta', delta: 'thinking' },
      {
        type: 'response.output_item.added',
        output_index: 1,
        item: { id: 'fc_1', type: 'function_call', call_id: 'call_1', name: 'lookup' },
      },
      { type: 'response.function_call_arguments.delta', item_id: 'fc_1', output_index: 1, delta: '{"q":' },
      { type: 'response.function_call_arguments.delta', item_id: 'fc_1', output_index: 1, delta: '"xpod"}' },
      {
        type: 'response.function_call_arguments.done',
        item_id: 'fc_1',
        output_index: 1,
        arguments: '{"q":"xpod"}',
      },
      {
        type: 'response.output_item.done',
        output_index: 1,
        item: { id: 'fc_1', type: 'function_call', call_id: 'call_1', name: 'lookup', arguments: '{"q":"xpod"}' },
      },
      {
        type: 'response.completed',
        response: {
          status: 'completed',
          usage: { input_tokens: 3, output_tokens: 5, total_tokens: 8 },
        },
      },
      '[DONE]',
    ]), { status: 200 }));
    const adapter = new OpenAiRuntimeAdapter({ transport: new ProviderHttpTransport({ fetch: fixture.fetch }) });

    await expect(collect(adapter.execute({
      request: baseRequest({ model: 'gpt-5' }),
      apiKey: 'sk-openai-secret',
    }))).resolves.toEqual([
      { type: 'response.started', id: 'resp_openai' },
      { type: 'text.delta', text: 'hel' },
      { type: 'reasoning.delta', text: 'thinking' },
      { type: 'tool.started', callId: 'call_1', name: 'lookup' },
      { type: 'tool.arguments.delta', callId: 'call_1', delta: '{"q":' },
      { type: 'tool.arguments.delta', callId: 'call_1', delta: '"xpod"}' },
      { type: 'tool.completed', callId: 'call_1' },
      { type: 'usage', usage: { inputTokens: 3, outputTokens: 5, totalTokens: 8 } },
      { type: 'response.completed', finishReason: 'completed' },
    ]);

    expect(fixture.captured[0].url).toBe('https://api.openai.com/v1/responses');
    expect(fixture.captured[0].headers.get('Authorization')).toBe('Bearer sk-openai-secret');
    expect(fixture.captured[0].body).toMatchObject({
      model: 'gpt-5',
      stream: true,
      reasoning: { effort: 'medium' },
      input: [
        {
          role: 'user',
          content: [
            { type: 'input_text', text: 'hello' },
            { type: 'input_image', image_url: 'https://example.test/image.png', detail: 'low' },
          ],
        },
      ],
      tools: [
        {
          type: 'function',
          name: 'lookup',
          parameters: { type: 'object' },
        },
      ],
    });
  });

  it('projects a Chat Completions frontend request onto the OpenAI Responses upstream', async () => {
    const frontend = new ChatCompletionsFrontend();
    const fixture = fetchFixture(new Response(jsonSse([
      { type: 'response.created', response: { id: 'resp_chat_projection' } },
      { type: 'response.output_text.delta', delta: 'projected' },
      { type: 'response.completed', response: { status: 'completed' } },
      '[DONE]',
    ]), { status: 200 }));
    const adapter = new OpenAiRuntimeAdapter({
      transport: new ProviderHttpTransport({ fetch: fixture.fetch }),
    });

    const request = frontend.parseRequest({
      model: 'gpt-5',
      messages: [
        { role: 'system', content: 'Answer with strict JSON.' },
        { role: 'user', content: 'hello from chat completions' },
      ],
      stream: true,
    });
    await expect(collect(adapter.execute({
      request,
      apiKey: 'sk-openai-chat-projection',
    }))).resolves.toContainEqual({ type: 'text.delta', text: 'projected' });

    expect(fixture.captured[0].url).toBe('https://api.openai.com/v1/responses');
    expect(fixture.captured[0].body).toMatchObject({
      model: 'gpt-5',
      stream: true,
      instructions: 'Answer with strict JSON.',
      input: [{
        role: 'user',
        content: [{ type: 'input_text', text: 'hello from chat completions' }],
      }],
    });
    expect(fixture.captured[0].body).not.toHaveProperty('messages');
  });

  it('forwards an OpenAI subscription credential to the public Responses API only', async () => {
    const fixture = fetchFixture(new Response(jsonSse([
      { type: 'response.created', response: { id: 'resp_subscription' } },
      { type: 'response.output_text.delta', delta: 'ok' },
      { type: 'response.completed', response: { status: 'completed' } },
      '[DONE]',
    ]), { status: 200 }));
    const adapter = new OpenAiRuntimeAdapter({ transport: new ProviderHttpTransport({ fetch: fixture.fetch }) });

    await collect(adapter.execute({
      request: baseRequest({ model: 'gpt-5' }),
      apiKey: 'subscription-access-token',
      credential: {
        metadata: {
          offeringId: 'official-subscription',
          accountId: 'acct_subscription',
          source: 'local-codex-auth-json',
        },
      },
    }));

    // Admission decides whether a subscription credential may run at all; once
    // it runs, the call is Xpod's own public Responses request, not the
    // first-party CLI client with borrowed account headers.
    expect(fixture.captured[0].url).toBe('https://api.openai.com/v1/responses');
    expect(fixture.captured[0].headers.get('Authorization')).toBe('Bearer subscription-access-token');
    expect(fixture.captured[0].headers.has('ChatGPT-Account-Id')).toBe(false);
    expect(fixture.captured[0].headers.has('originator')).toBe(false);
    expect(fixture.captured[0].body).toMatchObject({ model: 'gpt-5', stream: true });
    expect(fixture.captured[0].body).not.toHaveProperty('store');
  });

  it.each([
    { baseUrl: 'https://chatgpt.com/backend-api/codex', offeringId: 'api-platform' },
    { baseUrl: 'http://127.0.0.1:8080/v1', offeringId: 'official-subscription' },
    { baseUrl: 'https://untrusted.example/v1', offeringId: 'official-subscription' },
  ])('rejects endpoints outside the credential offering boundary: $offeringId $baseUrl', async ({ baseUrl, offeringId }) => {
    const fixture = fetchFixture(new Response(''));
    const adapter = new OpenAiRuntimeAdapter({ transport: new ProviderHttpTransport({ fetch: fixture.fetch }) });
    await expect(collect(adapter.execute({
      request: baseRequest({ model: 'gpt-5' }),
      apiKey: 'test-secret',
      credential: { baseUrl, metadata: { offeringId } },
    }))).rejects.toMatchObject({ code: 'invalid_request', status: 400 });
    expect(fixture.captured).toHaveLength(0);
  });

  it('replays native Responses tool history as typed upstream input items', async () => {
    const frontend = new ResponsesFrontend();
    const fixture = fetchFixture(new Response(jsonSse([
      { type: 'response.created', response: { id: 'resp_tool_replay' } },
      { type: 'response.completed', response: { status: 'completed' } },
      '[DONE]',
    ]), { status: 200 }));
    const adapter = new OpenAiRuntimeAdapter({
      transport: new ProviderHttpTransport({ fetch: fixture.fetch }),
    });

    const request = frontend.parseRequest({
      model: 'gpt-5',
      input: [
        { role: 'user', content: 'Look up Xpod.' },
        { role: 'assistant', content: [{ type: 'output_text', text: 'I will look it up.' }] },
        {
          type: 'function_call',
          call_id: 'call_lookup',
          name: 'lookup',
          arguments: '{"q":"xpod"}',
        },
        {
          type: 'function_call_output',
          call_id: 'call_lookup',
          output: 'tool result',
        },
      ],
      stream: true,
    });
    await collect(adapter.execute({
      request,
      apiKey: 'sk-openai-tool-replay',
    }));

    expect(fixture.captured[0].body.input).toEqual([
      {
        role: 'user',
        content: [{ type: 'input_text', text: 'Look up Xpod.' }],
      },
      {
        role: 'assistant',
        content: [{ type: 'output_text', text: 'I will look it up.' }],
      },
      {
        type: 'function_call',
        call_id: 'call_lookup',
        name: 'lookup',
        arguments: '{"q":"xpod"}',
      },
      {
        type: 'function_call_output',
        call_id: 'call_lookup',
        output: 'tool result',
      },
    ]);
  });

  it('keeps Responses commentary and parallel tool calls in one Chat assistant turn', async () => {
    const fixture = fetchFixture(new Response(jsonSse(['[DONE]']), { status: 200 }));
    const adapter = new DeepSeekRuntimeAdapter({ transport: new ProviderHttpTransport({ fetch: fixture.fetch }) });
    const request = new ResponsesFrontend().parseRequest({
      model: 'deepseek-chat',
      input: [
        { role: 'user', content: 'Compute the result.' },
        { type: 'function_call', call_id: 'call_first', name: 'exec_command', arguments: '{"cmd":"echo 391"}' },
        { type: 'function_call', call_id: 'call_second', name: 'exec_command', arguments: '{"cmd":"pwd"}' },
        { role: 'assistant', content: [{ type: 'output_text', text: 'I will use the shell.' }] },
        { type: 'function_call_output', call_id: 'call_first', output: '391' },
        { type: 'function_call_output', call_id: 'call_second', output: '/tmp' },
        { role: 'assistant', content: [{ type: 'output_text', text: 'RESULT=391' }] },
      ],
    });
    await collect(adapter.execute({ request, apiKey: 'test-key' }));
    expect(fixture.captured[0].body.messages).toEqual([
      { role: 'user', content: 'Compute the result.' },
      {
        role: 'assistant',
        content: 'I will use the shell.',
        tool_calls: [
          { id: 'call_first', type: 'function', function: { name: 'exec_command', arguments: '{"cmd":"echo 391"}' } },
          { id: 'call_second', type: 'function', function: { name: 'exec_command', arguments: '{"cmd":"pwd"}' } },
        ],
      },
      { role: 'tool', tool_call_id: 'call_first', content: '391' },
      { role: 'tool', tool_call_id: 'call_second', content: '/tmp' },
      { role: 'assistant', content: 'RESULT=391' },
    ]);
  });

  it('streams Anthropic Messages events including thinking, signatures, partial tool JSON, usage and midstream errors', async () => {
    const fixture = fetchFixture(new Response(anthropicSse([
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
      { type: 'content_block_start', index: 2, content_block: { type: 'tool_use', id: 'toolu_1', name: 'lookup', input: {} } },
      { type: 'content_block_delta', index: 2, delta: { type: 'input_json_delta', partial_json: '{"q":' } },
      { type: 'content_block_delta', index: 2, delta: { type: 'input_json_delta', partial_json: '"xpod"}' } },
      { type: 'content_block_stop', index: 2 },
      { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 6 } },
      { type: 'message_stop' },
    ]), { status: 200 }));
    const adapter = new AnthropicRuntimeAdapter({ transport: new ProviderHttpTransport({ fetch: fixture.fetch }) });

    await expect(collect(adapter.execute({
      request: baseRequest({ model: 'claude-sonnet-4-5-20250929' }),
      apiKey: 'sk-ant-secret',
    }))).resolves.toEqual([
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

    expect(fixture.captured[0].url).toBe('https://api.anthropic.com/v1/messages');
    expect(fixture.captured[0].headers.get('x-api-key')).toBe('sk-ant-secret');
    expect(fixture.captured[0].headers.get('anthropic-version')).toBeTruthy();
    expect(fixture.captured[0].body).toMatchObject({
      model: 'claude-sonnet-4-5-20250929',
      stream: true,
      system: 'Use strict JSON when tools are called.',
      thinking: { type: 'enabled', budget_tokens: 1024 },
    });

    const historyFixture = fetchFixture(new Response(jsonSse(['[DONE]']), { status: 200 }));
    const historyAdapter = new AnthropicRuntimeAdapter({
      transport: new ProviderHttpTransport({ fetch: historyFixture.fetch }),
    });
    await collect(historyAdapter.execute({
      request: baseRequest({
        model: 'claude-sonnet-4-5-20250929',
        instructions: undefined,
        reasoning: undefined,
        messages: [
          {
            role: 'assistant',
            content: [],
            protocolExtensions: {
              tool_calls: [{
                id: 'tool_read',
                type: 'function',
                function: { name: 'read_file', arguments: '{"path":"fixture.txt"}' },
              }],
            },
          },
          {
            role: 'tool',
            toolCallId: 'tool_read',
            content: [{ type: 'text', text: 'fixture contents' }],
          },
        ],
      }),
      apiKey: 'sk-ant-secret',
    }));
    expect(historyFixture.captured[0].body.messages).toEqual([
      {
        role: 'assistant',
        content: [{ type: 'tool_use', id: 'tool_read', name: 'read_file', input: { path: 'fixture.txt' } }],
      },
      {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'tool_read', content: 'fixture contents' }],
      },
    ]);

    const errorFixture = fetchFixture(new Response(anthropicSse([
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
      { type: 'error', error: { type: 'overloaded_error', message: 'temporarily unavailable' } },
    ]), { status: 200 }));
    const errorAdapter = new AnthropicRuntimeAdapter({ transport: new ProviderHttpTransport({ fetch: errorFixture.fetch }) });
    await expect(collect(errorAdapter.execute({
      request: baseRequest({ model: 'claude-sonnet-4-5-20250929' }),
      apiKey: 'sk-ant-secret',
    }))).rejects.toMatchObject({
      code: 'provider_error',
      status: 503,
    });

    const stopReasonFixture = fetchFixture(new Response(anthropicSse([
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
    ]), { status: 200 }));
    const stopReasonAdapter = new AnthropicRuntimeAdapter({
      transport: new ProviderHttpTransport({ fetch: stopReasonFixture.fetch }),
    });
    await expect(collect(stopReasonAdapter.execute({
      request: baseRequest({ model: 'claude-sonnet-4-5-20250929' }),
      apiKey: 'sk-ant-secret',
    }))).resolves.toContainEqual({ type: 'response.completed', finishReason: 'max_tokens' });
  });

  it('rejects invalid Anthropic tool_use replay arguments instead of silently sending empty input', async () => {
    for (const argumentsValue of ['{"path":', '"primitive"', { path: 'not-a-json-string' }]) {
      const fixture = fetchFixture(new Response(jsonSse(['[DONE]']), { status: 200 }));
      const adapter = new AnthropicRuntimeAdapter({
        transport: new ProviderHttpTransport({ fetch: fixture.fetch }),
      });

      await expect(collect(adapter.execute({
        request: baseRequest({
          model: 'claude-sonnet-4-5-20250929',
          instructions: undefined,
          reasoning: undefined,
          messages: [
            {
              role: 'assistant',
              content: [],
              protocolExtensions: {
                tool_calls: [{
                  id: 'tool_read',
                  type: 'function',
                  function: { name: 'read_file', arguments: argumentsValue },
                }],
              },
            },
          ],
        }),
        apiKey: 'sk-ant-secret',
      }))).rejects.toMatchObject({
        code: 'invalid_request',
        status: 400,
      });
      expect(fixture.captured).toHaveLength(0);
    }
  });

  it('handles Kimi chat deltas and maps reasoning only when the live registry model allows it', async () => {
    const registry = createDefaultProviderRegistry();
    const fixture = fetchFixture(new Response(jsonSse([
      { id: 'chatcmpl_kimi', choices: [{ delta: { role: 'assistant' } }] },
      { choices: [{ delta: { reasoning_content: 'think' } }] },
      { choices: [{ delta: { content: 'answer' } }] },
      {
        choices: [{
          delta: {
            tool_calls: [{
              index: 0,
              id: 'call_kimi',
              type: 'function',
              function: { name: 'lookup', arguments: '{"q":' },
            }],
          },
        }],
      },
      { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '"xpod"}' } }] } }] },
      {
        choices: [{ finish_reason: 'tool_calls', delta: {} }],
        usage: { prompt_tokens: 7, completion_tokens: 9, total_tokens: 16 },
      },
      '[DONE]',
    ]), { status: 200 }));
    const adapter = new KimiRuntimeAdapter({
      transport: new ProviderHttpTransport({ fetch: fixture.fetch }),
      provider: registry.requireProvider('kimi'),
    });

    await expect(collect(adapter.execute({
      request: baseRequest({ model: 'kimi-k3-thinking', reasoning: { effort: 'high' } }),
      apiKey: 'sk-kimi-secret',
    }))).resolves.toContainEqual({ type: 'reasoning.delta', text: 'think', blockIndex: 0 });
    expect(fixture.captured[0].url).toBe('https://api.moonshot.ai/v1/chat/completions');
    expect(fixture.captured[0].headers.get('Authorization')).toBe('Bearer sk-kimi-secret');
    expect(fixture.captured[0].body).toMatchObject({
      model: 'kimi-k3-thinking',
      reasoning_effort: 'max',
    });
    expect(fixture.captured[0].body.messages[0]).toEqual({
      role: 'system',
      content: 'Use strict JSON when tools are called.',
    });

    const k2 = fetchFixture(new Response(jsonSse(['[DONE]']), { status: 200 }));
    const k2Adapter = new KimiRuntimeAdapter({
      transport: new ProviderHttpTransport({ fetch: k2.fetch }),
      provider: registry.requireProvider('kimi'),
    });
    await collect(k2Adapter.execute({
      request: baseRequest({
        model: 'kimi-k2',
        reasoning: { effort: 'high' },
        messages: [
          {
            role: 'assistant',
            content: [{ type: 'text', text: 'prior' }],
            protocolExtensions: { reasoning_content: 'preserved thinking' },
          },
        ],
      }),
      apiKey: 'sk-kimi-secret',
    }));
    expect(k2.captured[0].body).not.toHaveProperty('reasoning_effort');
    expect(k2.captured[0].body).toMatchObject({ thinking: { type: 'enabled' } });
    const k2Assistant = k2.captured[0].body.messages.find((message: Record<string, unknown>) =>
      message.role === 'assistant');
    expect(k2Assistant).toMatchObject({
      role: 'assistant',
      reasoning_content: 'preserved thinking',
    });

    await expect(collect(k2Adapter.execute({
      request: baseRequest({ model: 'kimi-dynamic-unknown', reasoning: { effort: 'high' } }),
      apiKey: 'sk-kimi-secret',
    }))).rejects.toMatchObject({
      code: 'invalid_request',
      status: 400,
      details: { capability: 'reasoningEffort' },
    });

    const officialSubscription = fetchFixture(new Response(jsonSse(['[DONE]']), { status: 200 }));
    const officialAdapter = new KimiRuntimeAdapter({
      transport: new ProviderHttpTransport({ fetch: officialSubscription.fetch }),
      provider: registry.requireProvider('kimi'),
    });
    await collect(officialAdapter.execute({
      request: baseRequest({
        model: 'kimi-for-coding',
        instructions: undefined,
        reasoning: undefined,
        messages: [{
          role: 'developer',
          content: [{ type: 'text', text: 'Follow the coding policy.' }],
        }],
        protocolExtensions: { chatCompletions: { temperature: 0 } },
      }),
      apiKey: 'sk-kimi-subscription',
      credential: { baseUrl: 'https://api.kimi.com/coding/v1' },
    }));
    expect(officialSubscription.captured[0].url).toBe('https://api.kimi.com/coding/v1/chat/completions');
    expect(officialSubscription.captured[0].body.temperature).toBe(1);
    expect(officialSubscription.captured[0].body.messages).toContainEqual({
      role: 'system',
      content: 'Follow the coding policy.',
    });

    await expect(collect(officialAdapter.execute({
      request: baseRequest({ model: 'kimi-k2', reasoning: undefined }),
      apiKey: 'sk-kimi-subscription',
      credential: { baseUrl: 'https://api.kimi.com/coding/v2' },
    }))).rejects.toMatchObject({
      code: 'invalid_request',
      status: 400,
    });
  });

  it('selects Bailian standard and Coding Plan endpoints without mixing credential key types', async () => {
    const standard = fetchFixture(new Response(jsonSse([
      { id: 'chatcmpl_bailian', choices: [{ delta: { role: 'assistant' } }] },
      { choices: [{ delta: { content: 'ok' }, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } },
      '[DONE]',
    ]), { status: 200 }));
    const adapter = new BailianRuntimeAdapter({ transport: new ProviderHttpTransport({ fetch: standard.fetch }) });

    await collect(adapter.execute({
      request: baseRequest({ model: 'qwen-max' }),
      apiKey: 'sk-bailian-standard',
      credential: { keyType: 'dashscope' },
    }));
    expect(standard.captured[0].url).toBe('https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions');

    const codingPlan = fetchFixture(new Response(anthropicSse([
      {
        type: 'message_start',
        message: {
          id: 'msg_bailian',
          type: 'message',
          role: 'assistant',
          model: 'qwen-coder-plus',
          content: [],
          usage: { input_tokens: 1, output_tokens: 0 },
        },
      },
      { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'ok' } },
      { type: 'content_block_stop', index: 0 },
      { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 1 } },
      { type: 'message_stop' },
    ]), { status: 200 }));
    const codingAdapter = new BailianRuntimeAdapter({ transport: new ProviderHttpTransport({ fetch: codingPlan.fetch }) });
    await collect(codingAdapter.execute({
      request: baseRequest({ model: 'qwen-coder-plus' }),
      apiKey: 'sk-sp-bailian',
      credential: {
        keyType: 'codingPlan',
        baseUrl: 'https://coding.dashscope.aliyuncs.com/apps/anthropic',
      },
    }));
    expect(codingPlan.captured[0].url).toBe('https://coding.dashscope.aliyuncs.com/apps/anthropic/messages');
    expect(codingPlan.captured[0].headers.get('x-api-key')).toBe('sk-sp-bailian');

    const tokenPlan = fetchFixture(new Response(jsonSse([
      { id: 'chatcmpl_token_plan', choices: [{ delta: { role: 'assistant' } }] },
      { choices: [{ delta: { content: 'ok' }, finish_reason: 'stop' }] },
      '[DONE]',
    ]), { status: 200 }));
    const tokenAdapter = new BailianRuntimeAdapter({ transport: new ProviderHttpTransport({ fetch: tokenPlan.fetch }) });
    await collect(tokenAdapter.execute({
      request: baseRequest({ model: 'qwen-max' }),
      apiKey: 'sk-token-plan',
      credential: {
        keyType: 'tokenPlan',
        baseUrl: 'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1',
      },
    }));
    expect(tokenPlan.captured[0].url).toBe(
      'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1/chat/completions',
    );

    await expect(collect(adapter.execute({
      request: baseRequest({ model: 'qwen-max' }),
      apiKey: 'sk-sp-bailian',
      credential: { keyType: 'codingPlan' },
    }))).rejects.toMatchObject({
      code: 'invalid_request',
      status: 400,
    });

    await expect(collect(codingAdapter.execute({
      request: baseRequest({ model: 'qwen-coder-plus' }),
      apiKey: 'dashscope-standard',
      credential: { keyType: 'codingPlan' },
    }))).rejects.toMatchObject({
      code: 'invalid_request',
      status: 400,
      details: { keyType: 'codingPlan' },
    });

    await expect(collect(adapter.execute({
      request: baseRequest({ model: 'qwen-max' }),
      apiKey: 'sk-bailian-standard',
      credential: {
        keyType: 'dashscope',
        baseUrl: 'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1',
      },
    }))).rejects.toMatchObject({
      code: 'invalid_request',
      status: 400,
    });

    await expect(collect(tokenAdapter.execute({
      request: baseRequest({ model: 'qwen-max' }),
      apiKey: 'sk-token-plan',
      credential: {
        keyType: 'tokenPlan',
        baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
      },
    }))).rejects.toMatchObject({
      code: 'invalid_request',
      status: 400,
    });
  });

  it('projects a Chat Completions frontend request onto the Bailian Coding Plan Anthropic Messages upstream', async () => {
    const frontend = new ChatCompletionsFrontend();
    const fixture = fetchFixture(new Response(anthropicSse([
      {
        type: 'message_start',
        message: {
          id: 'msg_coding_projection',
          type: 'message',
          role: 'assistant',
          model: 'qwen-coder-plus',
          content: [],
          usage: { input_tokens: 1, output_tokens: 0 },
        },
      },
      { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'projected' } },
      { type: 'content_block_stop', index: 0 },
      { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 1 } },
      { type: 'message_stop' },
    ]), { status: 200 }));
    const adapter = new BailianRuntimeAdapter({
      transport: new ProviderHttpTransport({ fetch: fixture.fetch }),
    });

    const request = frontend.parseRequest({
      model: 'qwen-coder-plus',
      messages: [
        { role: 'system', content: 'Follow the coding policy.' },
        { role: 'user', content: 'hello from chat completions' },
      ],
      stream: true,
    });
    await expect(collect(adapter.execute({
      request,
      apiKey: 'sk-sp-coding-projection',
      credential: {
        keyType: 'codingPlan',
        baseUrl: 'https://coding.dashscope.aliyuncs.com/apps/anthropic',
      },
    }))).resolves.toContainEqual({ type: 'text.delta', text: 'projected' });

    expect(fixture.captured[0].url).toBe('https://coding.dashscope.aliyuncs.com/apps/anthropic/messages');
    expect(fixture.captured[0].headers.get('x-api-key')).toBe('sk-sp-coding-projection');
    expect(fixture.captured[0].body).toMatchObject({
      model: 'qwen-coder-plus',
      stream: true,
      system: 'Follow the coding policy.',
      messages: [{
        role: 'user',
        content: [{ type: 'text', text: 'hello from chat completions' }],
      }],
    });
    expect(fixture.captured[0].body).not.toHaveProperty('input');
  });

  it('constructs Bailian regional workspace endpoints from enums and rejects SSRF strings or endpoint/key mismatches', async () => {
    const cn = fetchFixture(new Response(jsonSse(['[DONE]']), { status: 200 }));
    const adapter = new BailianRuntimeAdapter({ transport: new ProviderHttpTransport({ fetch: cn.fetch }) });
    await collect(adapter.execute({
      request: baseRequest({ model: 'qwen-max' }),
      apiKey: 'sk-bailian-standard',
      credential: {
        keyType: 'dashscope',
        region: 'cn-beijing',
        workspaceId: 'ws_123ABC',
      },
    }));
    expect(cn.captured[0].url).toBe(
      'https://dashscope.aliyuncs.com/api/v1/workspaces/ws_123ABC/compatible-mode/v1/chat/completions',
    );

    const intl = fetchFixture(new Response(jsonSse(['[DONE]']), { status: 200 }));
    const intlAdapter = new BailianRuntimeAdapter({ transport: new ProviderHttpTransport({ fetch: intl.fetch }) });
    await collect(intlAdapter.execute({
      request: baseRequest({ model: 'qwen-max' }),
      apiKey: 'sk-bailian-standard',
      credential: {
        keyType: 'dashscope',
        region: 'intl',
        workspaceId: 'ws_SAFE_9',
      },
    }));
    expect(intl.captured[0].url).toBe(
      'https://dashscope-intl.aliyuncs.com/api/v1/workspaces/ws_SAFE_9/compatible-mode/v1/chat/completions',
    );

    await expect(collect(adapter.execute({
      request: baseRequest({ model: 'qwen-max' }),
      apiKey: 'sk-bailian-standard',
      credential: {
        keyType: 'dashscope',
        region: 'https://evil.example',
        workspaceId: 'ws_123ABC',
      },
    }))).rejects.toMatchObject({ code: 'invalid_request', status: 400 });

    await expect(collect(adapter.execute({
      request: baseRequest({ model: 'qwen-max' }),
      apiKey: 'sk-bailian-standard',
      credential: {
        keyType: 'dashscope',
        region: 'cn-beijing',
        workspaceId: '../evil',
      },
    }))).rejects.toMatchObject({ code: 'invalid_request', status: 400 });

    await expect(collect(adapter.execute({
      request: baseRequest({ model: 'qwen-max' }),
      apiKey: 'sk-bailian-standard',
      credential: {
        keyType: 'dashscope',
        baseUrl: 'https://dashscope.aliyuncs.com/api/v1',
      },
    }))).rejects.toMatchObject({ code: 'invalid_request', status: 400 });
  });

  it('routes Bailian pay-as-you-go and Token Plan Chat through the Pi transport while preserving request reasoning', async () => {
    const standard = fetchFixture(new Response(jsonSse([
      {
        id: 'chatcmpl_payg',
        choices: [{ delta: { role: 'assistant', reasoning_content: 'plan' } }],
      },
      { choices: [{ delta: { content: 'ok' } }] },
      {
        choices: [{ delta: {}, finish_reason: 'stop' }],
        usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 },
      },
      '[DONE]',
    ]), { status: 200 }));
    const adapter = new BailianRuntimeAdapter({
      transport: new ProviderHttpTransport({
        fetch: standard.fetch,
        resolver: async() => [{ address: '93.184.216.34', family: 4 }],
      }),
    });

    const events = await collect(adapter.execute({
      request: baseRequest({
        model: 'qwen-max',
        reasoning: { effort: 'qwen-adaptive' },
        maxOutputTokens: 321,
        messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }],
        tools: [{
          type: 'function',
          name: 'lookup',
          inputSchema: { type: 'object', properties: { q: { type: 'string' } } },
        }],
        protocolExtensions: { chatCompletions: { temperature: 0.2 } },
      }),
      apiKey: 'sk-bailian-standard',
      // Same shape AiGatewayService derives from the catalog: the offering's
      // endpoint baseUrl plus its `cn` region label.
      credential: {
        keyType: 'dashscope',
        baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
        region: 'cn',
      },
      invocationMetadata: { sessionId: 'bailian-session-1', userAgent: 'Xpod/test' },
    }));

    expect(events).toEqual([
      { type: 'response.started', id: 'chatcmpl_payg' },
      { type: 'reasoning.delta', text: 'plan', blockIndex: 0 },
      { type: 'text.delta', text: 'ok' },
      { type: 'usage', usage: { inputTokens: 4, outputTokens: 2, totalTokens: 6 } },
      { type: 'response.completed', finishReason: 'stop' },
    ]);
    const request = standard.captured[0];
    expect(request.url).toBe('https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions');
    expect(request.headers.get('authorization')).toBe('Bearer sk-bailian-standard');
    expect(request.headers.get('x-opencode-session')).toBe('bailian-session-1');
    expect(request.headers.get('user-agent')).toBe('Xpod/test');
    expect(request.headers.has('x-api-key')).toBe(false);
    expect(request.body).toMatchObject({
      model: 'qwen-max',
      stream: true,
      stream_options: { include_usage: true },
      max_tokens: 321,
      temperature: 0.2,
      // Reasoning is a request-level value for Bailian; it is forwarded verbatim
      // instead of being narrowed to pi's own effort vocabulary.
      reasoning_effort: 'qwen-adaptive',
      messages: [{ role: 'system', content: 'Use strict JSON when tools are called.' }, {
        role: 'user',
        content: 'hello',
      }],
      tools: [{
        type: 'function',
        function: {
          name: 'lookup',
          parameters: { type: 'object', properties: { q: { type: 'string' } } },
        },
      }],
    });

    const tokenPlanUrl = 'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1';
    const tokenPlan = fetchFixture(new Response(jsonSse([
      { id: 'chatcmpl_token_plan', choices: [{ delta: { role: 'assistant', content: 'ok' } }] },
      { choices: [{ delta: {}, finish_reason: 'stop' }] },
      '[DONE]',
    ]), { status: 200 }));
    const tokenAdapter = new BailianRuntimeAdapter({
      transport: new ProviderHttpTransport({
        fetch: tokenPlan.fetch,
        resolver: async() => [{ address: '93.184.216.34', family: 4 }],
      }),
    });
    await collect(tokenAdapter.execute({
      request: baseRequest({
        model: 'qwen-max',
        reasoning: { effort: 'high' },
        messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }],
        tools: [],
      }),
      apiKey: 'sk-bailian-token-plan',
      credential: { keyType: 'tokenPlan', baseUrl: tokenPlanUrl, region: 'cn-beijing' },
    }));
    expect(tokenPlan.captured[0].url).toBe(`${tokenPlanUrl}/chat/completions`);
    expect(tokenPlan.captured[0].headers.get('authorization')).toBe('Bearer sk-bailian-token-plan');
    expect(tokenPlan.captured[0].body).toMatchObject({ reasoning_effort: 'high', stream: true });
  });

  it('derives Bailian workspace URLs from strict region enums and keeps the catalog endpoint label harmless', async () => {
    const catalog = fetchFixture(new Response(jsonSse(['[DONE]']), { status: 200 }));
    const adapter = new BailianRuntimeAdapter({
      transport: new ProviderHttpTransport({
        fetch: catalog.fetch,
        resolver: async() => [{ address: '93.184.216.34', family: 4 }],
      }),
    });

    // AiGatewayService attaches the offering endpoint's `cn` label to every
    // pay-as-you-go request. Without a workspaceId it must not become a
    // workspace URL, nor a validation failure.
    await collect(adapter.execute({
      request: baseRequest({ model: 'qwen-max' }),
      apiKey: 'sk-bailian-standard',
      credential: { keyType: 'apiKey', region: 'cn' },
    }));
    expect(catalog.captured[0].url).toBe('https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions');

    const workspace = fetchFixture(() => new Response(jsonSse(['[DONE]']), { status: 200 }));
    const workspaceAdapter = new BailianRuntimeAdapter({
      transport: new ProviderHttpTransport({
        fetch: workspace.fetch,
        resolver: async() => [{ address: '93.184.216.34', family: 4 }],
      }),
    });
    await collect(workspaceAdapter.execute({
      request: baseRequest({ model: 'qwen-max' }),
      apiKey: 'sk-bailian-standard',
      credential: { keyType: 'apiKey', region: 'intl', workspaceId: 'ws_safe_9' },
    }));
    expect(workspace.captured[0].url).toBe(
      'https://dashscope-intl.aliyuncs.com/api/v1/workspaces/ws_safe_9/compatible-mode/v1/chat/completions',
    );

    // The catalog's `cn` label names the China host, so it is also usable when a
    // Pod supplies a workspaceId for that region.
    await collect(workspaceAdapter.execute({
      request: baseRequest({ model: 'qwen-max' }),
      apiKey: 'sk-bailian-standard',
      credential: { keyType: 'apiKey', region: 'cn', workspaceId: 'ws_cn_1' },
    }));
    expect(workspace.captured[1].url).toBe(
      'https://dashscope.aliyuncs.com/api/v1/workspaces/ws_cn_1/compatible-mode/v1/chat/completions',
    );

    for (const credential of [
      { keyType: 'apiKey', workspaceId: 'ws_without_region' },
      { keyType: 'apiKey', region: 'cn', workspaceId: '../evil' },
      { keyType: 'apiKey', region: 'https://evil.example', workspaceId: 'ws_safe_9' },
      { keyType: 'apiKey', region: 'mars' },
    ]) {
      await expect(collect(workspaceAdapter.execute({
        request: baseRequest({ model: 'qwen-max' }),
        apiKey: 'sk-bailian-standard',
        credential,
      }))).rejects.toMatchObject({ code: 'invalid_request', status: 400 });
    }
    expect(workspace.captured).toHaveLength(2);
  });

  it('does not widen Bailian private-network policy even when the runtime credential asks for it', async () => {
    const fixture = fetchFixture(new Response(jsonSse(['[DONE]']), { status: 200 }));
    const adapter = new BailianRuntimeAdapter({
      transport: new ProviderHttpTransport({
        fetch: fixture.fetch,
        resolver: async() => [{ address: '10.20.30.40', family: 4 }],
      }),
    });

    for (const credential of [
      { keyType: 'dashscope', allowPrivateNetwork: true },
      {
        keyType: 'tokenPlan',
        baseUrl: 'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1',
        allowPrivateNetwork: true,
      },
    ]) {
      await expect(collect(adapter.execute({
        request: baseRequest({ model: 'qwen-max' }),
        apiKey: 'sk-bailian-standard',
        credential,
      }))).rejects.toMatchObject({ code: 'provider_error', status: 502 });
    }
    expect(fixture.captured).toHaveLength(0);
  });

  it('keeps the Bailian Chat wire shape for developer, image and tool-replay history', async () => {
    const fixture = fetchFixture(new Response(jsonSse(['[DONE]']), { status: 200 }));
    const adapter = new BailianRuntimeAdapter({
      transport: new ProviderHttpTransport({
        fetch: fixture.fetch,
        resolver: async() => [{ address: '93.184.216.34', family: 4 }],
      }),
    });

    await collect(adapter.execute({
      request: baseRequest({
        model: 'qwen-max',
        instructions: undefined,
        reasoning: undefined,
        messages: [
          { role: 'developer', content: [{ type: 'text', text: 'Follow the coding policy.' }] },
          {
            role: 'user',
            content: [
              { type: 'text', text: 'see this' },
              { type: 'image', imageUrl: 'https://example.test/diagram.png', detail: 'low' },
            ],
          },
          {
            role: 'assistant',
            content: [{ type: 'text', text: '' }],
            protocolExtensions: {
              tool_calls: [{
                id: 'call_lookup',
                type: 'function',
                function: { name: 'lookup', arguments: '{"q":"xpod"}' },
              }],
            },
          },
          { role: 'tool', toolCallId: 'call_lookup', name: 'lookup', content: [{ type: 'text', text: 'result' }] },
        ],
        tools: [],
      }),
      apiKey: 'sk-bailian-standard',
      credential: { keyType: 'apiKey' },
    }));

    expect(fixture.captured[0].body.messages).toEqual([
      { role: 'developer', content: 'Follow the coding policy.' },
      {
        role: 'user',
        content: [
          { type: 'text', text: 'see this' },
          { type: 'image_url', image_url: { url: 'https://example.test/diagram.png', detail: 'low' } },
        ],
      },
      {
        role: 'assistant',
        content: '',
        tool_calls: [{
          id: 'call_lookup',
          type: 'function',
          function: { name: 'lookup', arguments: '{"q":"xpod"}' },
        }],
      },
      { role: 'tool', content: 'result', tool_call_id: 'call_lookup', name: 'lookup' },
    ]);
  });

  it('enforces DeepSeek policies, maps reasoning effort through capability gate and preserves reasoning_content replay', async () => {
    const fixture = fetchFixture(new Response(jsonSse([
      { id: 'chatcmpl_deepseek', choices: [{ delta: { role: 'assistant' } }] },
      { choices: [{ delta: { reasoning_content: 'reason' } }] },
      { choices: [{ delta: { content: 'final' }, finish_reason: 'stop' }], usage: { prompt_tokens: 2, completion_tokens: 3, total_tokens: 5 } },
      '[DONE]',
    ]), { status: 200 }));
    const adapter = new DeepSeekRuntimeAdapter({ transport: new ProviderHttpTransport({ fetch: fixture.fetch }) });

    await expect(collect(adapter.execute({
      request: baseRequest({
        model: 'deepseek-reasoner',
        messages: [
          {
            role: 'assistant',
            content: [{ type: 'text', text: 'tool replay answer' }],
            protocolExtensions: { reasoning_content: 'prior reasoning' },
          },
          {
            role: 'tool',
            toolCallId: 'call_1',
            content: [{ type: 'text', text: '{"result":1}' }],
          },
          { role: 'user', content: [{ type: 'text', text: 'continue' }] },
        ],
      }),
      apiKey: 'sk-deepseek',
    }))).resolves.toContainEqual({ type: 'reasoning.delta', text: 'reason', blockIndex: 0 });
    expect(fixture.captured[0].url).toBe('https://api.deepseek.com/v1/chat/completions');
    const replayMessage = fixture.captured[0].body.messages.find((message: Record<string, unknown>) =>
      message.role === 'assistant');
    expect(replayMessage).toMatchObject({
      role: 'assistant',
      content: 'tool replay answer',
      reasoning_content: 'prior reasoning',
    });
    expect(fixture.captured[0].body).toMatchObject({
      reasoning_effort: 'high',
    });

    const max = fetchFixture(() => new Response(jsonSse(['[DONE]']), { status: 200 }));
    const maxAdapter = new DeepSeekRuntimeAdapter({ transport: new ProviderHttpTransport({ fetch: max.fetch }) });
    await collect(maxAdapter.execute({
      request: baseRequest({
        model: 'deepseek-reasoner',
        reasoning: { effort: 'low' },
        messages: [{ role: 'user', content: [{ type: 'text', text: 'think' }] }],
      }),
      apiKey: 'sk-deepseek',
    }));
    expect(max.captured[0].body).toMatchObject({ reasoning_effort: 'low' });

    await collect(maxAdapter.execute({
      request: baseRequest({
        model: 'deepseek-reasoner',
        reasoning: { effort: 'max' },
        messages: [{ role: 'user', content: [{ type: 'text', text: 'think hardest' }] }],
      }),
      apiKey: 'sk-deepseek',
    }));
    expect(max.captured[1].body).toMatchObject({ reasoning_effort: 'max' });

    await expect(collect(maxAdapter.execute({
      request: baseRequest({
        model: 'deepseek-chat',
        reasoning: { effort: 'high' },
        messages: [{ role: 'user', content: [{ type: 'text', text: 'think' }] }],
      }),
      apiKey: 'sk-deepseek',
    }))).rejects.toMatchObject({
      code: 'invalid_request',
      status: 400,
      details: { capability: 'reasoningEffort' },
    });

    const disabled = fetchFixture(new Response(jsonSse(['[DONE]']), { status: 200 }));
    const disabledAdapter = new DeepSeekRuntimeAdapter({
      transport: new ProviderHttpTransport({ fetch: disabled.fetch }),
    });
    await expect(collect(disabledAdapter.execute({
      request: baseRequest({
        model: 'deepseek-chat',
        reasoning: { effort: 'none' },
        messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }],
      }),
      apiKey: 'sk-deepseek',
    }))).resolves.toBeDefined();
    expect(disabled.captured[0].body).not.toHaveProperty('reasoning_effort');

    const developerFixture = fetchFixture(new Response(jsonSse([
      { id: 'chatcmpl_deepseek_developer', choices: [{ delta: { role: 'assistant' } }] },
      { choices: [{ delta: { content: 'final' }, finish_reason: 'stop' }] },
      '[DONE]',
    ]), { status: 200 }));
    const developerAdapter = new DeepSeekRuntimeAdapter({
      transport: new ProviderHttpTransport({ fetch: developerFixture.fetch }),
    });
    await expect(collect(developerAdapter.execute({
      request: baseRequest({
        model: 'deepseek-chat',
        instructions: undefined,
        reasoning: undefined,
        messages: [{ role: 'developer', content: [{ type: 'text', text: 'follow the coding policy' }] }],
      }),
      apiKey: 'sk-deepseek',
    }))).resolves.toContainEqual({ type: 'text.delta', text: 'final' });
    expect(developerFixture.captured[0].body.messages).toContainEqual({
      role: 'system',
      content: 'follow the coding policy',
    });

    const toolHistoryFixture = fetchFixture(new Response(jsonSse(['[DONE]']), { status: 200 }));
    const toolHistoryAdapter = new DeepSeekRuntimeAdapter({
      transport: new ProviderHttpTransport({ fetch: toolHistoryFixture.fetch }),
    });
    await collect(toolHistoryAdapter.execute({
      request: baseRequest({
        model: 'deepseek-chat',
        instructions: undefined,
        reasoning: undefined,
        messages: [
          {
            role: 'assistant',
            content: [],
            protocolExtensions: {
              tool_calls: [{
                id: 'call_lookup',
                type: 'function',
                function: { name: 'lookup', arguments: '{"q":"xpod"}' },
              }],
            },
          },
          {
            role: 'tool',
            toolCallId: 'call_lookup',
            content: [{ type: 'text', text: 'tool result' }],
          },
        ],
      }),
      apiKey: 'sk-deepseek',
    }));
    expect(toolHistoryFixture.captured[0].body.messages).toEqual([
      {
        role: 'assistant',
        content: '',
        tool_calls: [{
          id: 'call_lookup',
          type: 'function',
          function: { name: 'lookup', arguments: '{"q":"xpod"}' },
        }],
      },
      { role: 'tool', tool_call_id: 'call_lookup', content: 'tool result' },
    ]);

    await expect(collect(adapter.execute({
      request: baseRequest({
        model: 'deepseek-chat',
        messages: [{ role: 'user', content: [{ type: 'text', text: 'use a tool' }] }],
        protocolExtensions: { chatCompletions: { tool_choice: 'required' } },
      }),
      apiKey: 'sk-deepseek',
    }))).rejects.toMatchObject({
      code: 'invalid_request',
      status: 400,
    });

    const insufficientBalance = fetchFixture(() => new Response('insufficient balance sk-deepseek', { status: 402 }));
    const insufficientAdapter = new DeepSeekRuntimeAdapter({ transport: new ProviderHttpTransport({ fetch: insufficientBalance.fetch }) });
    await expect(collect(insufficientAdapter.execute({
      request: baseRequest({
        model: 'deepseek-chat',
        reasoning: undefined,
        messages: [{ role: 'user', content: [{ type: 'text', text: 'balance check' }] }],
      }),
      apiKey: 'sk-deepseek',
    }))).rejects.toMatchObject({
      code: 'provider_error',
      status: 402,
      details: { classification: 'quota_exhausted' },
    });
    await expect(collect(insufficientAdapter.execute({
      request: baseRequest({
        model: 'deepseek-chat',
        reasoning: undefined,
        messages: [{ role: 'user', content: [{ type: 'text', text: 'balance check' }] }],
      }),
      apiKey: 'sk-deepseek',
    }))).rejects.not.toThrow(/sk-deepseek/);
  });

  it('classifies provider HTTP errors per adapter with Retry-After and secret redaction', async () => {
    const factories = [
      { provider: 'openai', adapter: (transport: ProviderHttpTransport) => new OpenAiRuntimeAdapter({ transport }), request: baseRequest({ model: 'gpt-5' }) },
      { provider: 'anthropic', adapter: (transport: ProviderHttpTransport) => new AnthropicRuntimeAdapter({ transport }), request: baseRequest({ model: 'claude-sonnet-4-5-20250929' }) },
      { provider: 'kimi', adapter: (transport: ProviderHttpTransport) => new KimiRuntimeAdapter({ transport }), request: baseRequest({ model: 'kimi-k2' }) },
      { provider: 'bailian', adapter: (transport: ProviderHttpTransport) => new BailianRuntimeAdapter({ transport }), request: baseRequest({ model: 'qwen-max' }) },
      {
        provider: 'deepseek',
        adapter: (transport: ProviderHttpTransport) => new DeepSeekRuntimeAdapter({ transport }),
        request: baseRequest({
          model: 'deepseek-chat',
          reasoning: undefined,
          messages: [{ role: 'user', content: [{ type: 'text', text: 'no image' }] }],
        }),
      },
    ];
    const cases = [
      { status: 401, classification: 'authentication' },
      { status: 403, classification: 'authorization' },
      { status: 429, classification: 'rate_limited' },
      { status: 503, classification: 'upstream_unavailable', retryAfter: '9' },
    ];

    for (const factory of factories) {
      for (const item of cases) {
        const secret = `secret-${factory.provider}-${item.status}`;
        const fixture = fetchFixture(() => new Response(`body leaks ${secret}`, {
          status: item.status,
          headers: item.retryAfter ? { 'Retry-After': item.retryAfter } : {},
        }));
        const adapter = factory.adapter(new ProviderHttpTransport({ fetch: fixture.fetch }));
        await expect(collect(adapter.execute({
          request: factory.request,
          apiKey: secret,
        }))).rejects.toMatchObject({
          code: 'provider_error',
          status: item.status,
          details: {
            classification: item.classification,
            ...(item.retryAfter ? { retryAfter: item.retryAfter } : {}),
          },
        });
        await expect(collect(adapter.execute({
          request: factory.request,
          apiKey: secret,
        }))).rejects.not.toThrow(secret);
      }
    }
  });

  it('redacts secrets from streaming provider errors across native and OpenAI-compatible adapters', async () => {
    const fixture = fetchFixture(() => new Response(anthropicSse([
      { type: 'error', error: { type: 'rate_limit_error', message: 'secret is sk-stream-secret' } },
    ]), { status: 200 }));
    const adapter = new AnthropicRuntimeAdapter({ transport: new ProviderHttpTransport({ fetch: fixture.fetch }) });

    await expect(collect(adapter.execute({
      request: baseRequest({ model: 'claude-sonnet-4-5-20250929' }),
      apiKey: 'sk-stream-secret',
    }))).rejects.not.toThrow(/sk-stream-secret/);

    for (const factory of [
      (transport: ProviderHttpTransport) => new KimiRuntimeAdapter({ transport }),
      (transport: ProviderHttpTransport) => new DeepSeekRuntimeAdapter({ transport }),
    ]) {
      const compatibleFixture = fetchFixture(() => new Response(jsonSse([
        { error: { type: 'rate_limit_error', message: 'secret is sk-compatible-secret' } },
      ]), { status: 200 }));
      const compatible = factory(new ProviderHttpTransport({ fetch: compatibleFixture.fetch }));
      await expect(collect(compatible.execute({
        request: baseRequest({
          model: compatible.provider === 'kimi' ? 'kimi-k2' : 'deepseek-chat',
          reasoning: undefined,
          messages: [{ role: 'user', content: [{ type: 'text', text: 'no image' }] }],
        }),
        apiKey: 'sk-compatible-secret',
      }))).rejects.not.toThrow(/sk-compatible-secret/);
    }
  });

  it('reports sanitized diagnostics when both custom runtime protocols fail during automatic detection', async () => {
    const apiKey = 'custom-secret';
    const providerBodies = [
      `openai provider body ${apiKey} https://custom.example/v1/chat/completions`,
      `anthropic provider body ${apiKey} https://custom.example/v1/messages`,
    ];
    let probe = 0;
    const fixture = fetchFixture(() => {
      const status = probe++ === 0 ? 401 : 429;
      return new Response(providerBodies[probe - 1], {
        status,
        statusText: status === 401 ? 'Unauthorized' : 'Too Many Requests',
        headers: { 'content-type': 'application/json' },
      });
    });
    const registry = createDefaultProviderRegistry();
    const adapter = new CustomRuntimeAdapter({
      transport: new ProviderHttpTransport({ fetch: fixture.fetch }),
      descriptor: registry.requireProvider('custom'),
    });

    const error = await collect(adapter.execute({
      request: baseRequest({ model: 'custom-model' }),
      apiKey,
      credential: {
        baseUrl: 'https://custom.example/v1',
        compatibility: 'auto',
      },
    })).catch((caught: unknown) => caught);
    expect(error).toMatchObject({
      name: 'GatewayProtocolError',
      message: 'custom_protocol_detection_failed:openai_and_anthropic',
      code: 'provider_error',
      status: 502,
      details: {
        probes: {
          openai: {
            code: 'provider_error',
            status: 401,
            providerStatusCode: 401,
            classification: 'authentication',
          },
          anthropic: {
            code: 'provider_error',
            status: 429,
            providerStatusCode: 429,
            classification: 'rate_limited',
          },
        },
      },
    });
    expect(error).toBeInstanceOf(GatewayProtocolError);
    expect((error as GatewayProtocolError).details).not.toHaveProperty('probes.openai.body');
    expect((error as GatewayProtocolError).details).not.toHaveProperty('probes.anthropic.body');
    expect(JSON.stringify(error)).not.toContain(apiKey);
    expect(JSON.stringify(error)).not.toContain(providerBodies[0]);
    expect(JSON.stringify(error)).not.toContain(providerBodies[1]);
    expect(JSON.stringify(error)).not.toContain('https://custom.example/v1');
    expect(fixture.captured).toHaveLength(2);
  });

  it('normalizes max output tokens into provider request bodies and preserves unknown protocol extensions', async () => {
    const anthropicFixture = fetchFixture(new Response(jsonSse(['[DONE]']), { status: 200 }));
    const anthropic = new AnthropicRuntimeAdapter({
      transport: new ProviderHttpTransport({ fetch: anthropicFixture.fetch }),
      maxOutputTokensDefault: 2048,
    });
    await collect(anthropic.execute({
      request: baseRequest({
        model: 'claude-sonnet-4-5-20250929',
        maxOutputTokens: 777,
        protocolExtensions: { anthropic: { top_k: 5 } },
      }),
      apiKey: 'sk-ant-secret',
    }));
    expect(anthropicFixture.captured[0].body).toMatchObject({
      max_tokens: 777,
      top_k: 5,
    });

    const defaultFixture = fetchFixture(new Response(jsonSse(['[DONE]']), { status: 200 }));
    const defaultAnthropic = new AnthropicRuntimeAdapter({
      transport: new ProviderHttpTransport({ fetch: defaultFixture.fetch }),
      maxOutputTokensDefault: 4096,
    });
    await collect(defaultAnthropic.execute({
      request: baseRequest({ model: 'claude-sonnet-4-5-20250929', maxOutputTokens: undefined }),
      apiKey: 'sk-ant-secret',
    }));
    expect(defaultFixture.captured[0].body.max_tokens).toBe(4096);

    const bailianCoding = fetchFixture(new Response(jsonSse(['[DONE]']), { status: 200 }));
    const bailian = new BailianRuntimeAdapter({
      transport: new ProviderHttpTransport({ fetch: bailianCoding.fetch }),
      maxOutputTokensDefault: 1234,
    });
    await collect(bailian.execute({
      request: baseRequest({
        model: 'qwen-coder-plus',
        maxOutputTokens: undefined,
      }),
      apiKey: 'sk-sp-bailian',
      credential: {
        keyType: 'codingPlan',
        baseUrl: 'https://coding.dashscope.aliyuncs.com/apps/anthropic',
      },
    }));
    expect(bailianCoding.captured[0].body.max_tokens).toBe(1234);
  });

  it('cancels the SSE reader when a consumer returns early', async () => {
    let canceled = false;
    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode('data: {"ok":true}\n\n'));
      },
      cancel() {
        canceled = true;
      },
    });

    const iterator = parseSseStream(stream)[Symbol.asyncIterator]();
    await expect(iterator.next()).resolves.toMatchObject({
      done: false,
      value: { data: '{"ok":true}' },
    });
    await iterator.return?.();
    expect(canceled).toBe(true);
  });

  it('passes AbortSignal to upstream fetch and rejects unsafe configured provider endpoints', async () => {
    const controller = new AbortController();
    const fixture = fetchFixture(new Response(jsonSse(['[DONE]']), { status: 200 }));
    const adapter = new OpenAiRuntimeAdapter({ transport: new ProviderHttpTransport({ fetch: fixture.fetch }) });

    await collect(adapter.execute({
      request: baseRequest({ model: 'gpt-5' }),
      apiKey: 'sk-openai-secret',
      signal: controller.signal,
    }));
    expect(fixture.captured[0].init.signal).toBeInstanceOf(AbortSignal);
    expect((fixture.captured[0].init.signal as AbortSignal).aborted).toBe(false);

    await expect(collect(adapter.execute({
      request: baseRequest({ model: 'gpt-5' }),
      apiKey: 'sk-openai-secret',
      credential: { baseUrl: 'https://evil.example/v1' },
    }))).rejects.toMatchObject({
      code: 'invalid_request',
      status: 400,
    });
  });

  it('normalizes an OpenAI-compatible root URL to the v1 chat endpoint', async () => {
    const fixture = fetchFixture(new Response(jsonSse([
      { id: 'chatcmpl_custom', choices: [{ delta: { content: 'ok' }, finish_reason: 'stop' }] },
      '[DONE]',
    ]), { status: 200 }));
    const adapter = new ProviderRuntimeRegistry({
      transport: new ProviderHttpTransport({
        fetch: fixture.fetch,
        resolver: async () => [{ address: '93.184.216.34', family: 4 }],
      }),
    }).get('custom');

    await expect(collect(adapter.execute({
      request: baseRequest({ model: 'gpt-4o-compatible' }),
      apiKey: 'sk-custom-secret',
      credential: { baseUrl: 'https://fixture.example.test' },
    }))).resolves.toContainEqual({ type: 'text.delta', text: 'ok' });

    expect(fixture.captured[0].url).toBe('https://fixture.example.test/v1/chat/completions');
  });

  it('accepts non-streaming JSON when an OpenAI-compatible provider ignores stream mode', async () => {
    const fixture = fetchFixture(new Response(JSON.stringify({
      id: 'chatcmpl_non_streaming',
      object: 'chat.completion',
      choices: [{
        index: 0,
        message: { role: 'assistant', content: 'XPOD_OK' },
        finish_reason: 'stop',
      }],
      usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 },
    }), {
      status: 200,
      headers: { 'content-type': 'application/json; charset=utf-8' },
    }));
    const adapter = new ProviderRuntimeRegistry({
      transport: new ProviderHttpTransport({
        fetch: fixture.fetch,
        resolver: async () => [{ address: '93.184.216.34', family: 4 }],
      }),
    }).get('custom');

    await expect(collect(adapter.execute({
      request: baseRequest({ model: 'gpt-4o-compatible' }),
      apiKey: 'sk-custom-secret',
      credential: { baseUrl: 'https://fixture.example.test/v1' },
    }))).resolves.toEqual(expect.arrayContaining([
      { type: 'response.started', id: 'chatcmpl_non_streaming' },
      { type: 'text.delta', text: 'XPOD_OK' },
      { type: 'usage', usage: { inputTokens: 3, outputTokens: 1, totalTokens: 4 } },
      { type: 'response.completed', finishReason: 'stop' },
    ]));
  });

  it('preserves complete tool calls when a compatible provider returns one JSON response', async () => {
    const fixture = fetchFixture(new Response(JSON.stringify({
      id: 'chatcmpl_tool_json',
      object: 'chat.completion',
      choices: [{
        index: 0,
        message: { role: 'assistant', content: null, tool_calls: [
          { id: 'call_first', type: 'function', function: { name: 'lookup', arguments: '{"q":"first"}' } },
          { id: 'call_second', type: 'function', function: { name: 'lookup', arguments: '{"q":"second"}' } },
        ] },
        finish_reason: 'tool_calls',
      }],
    }), { status: 200, headers: { 'content-type': 'application/vnd.fixture+json' } }));
    const adapter = new ProviderRuntimeRegistry({
      transport: new ProviderHttpTransport({
        fetch: fixture.fetch,
        resolver: async () => [{ address: '93.184.216.34', family: 4 }],
      }),
    }).get('custom');
    const events = await collect(adapter.execute({
      request: baseRequest(),
      apiKey: 'sk-fixture',
      credential: { baseUrl: 'https://fixture.example.test/v1' },
    }));
    expect(fixture.captured).toHaveLength(1);
    expect(events).toEqual(expect.arrayContaining([
      { type: 'tool.started', callId: 'call_first', name: 'lookup' },
      { type: 'tool.arguments.delta', callId: 'call_first', delta: '{"q":"first"}' },
      { type: 'tool.completed', callId: 'call_first' },
      { type: 'tool.started', callId: 'call_second', name: 'lookup' },
      { type: 'tool.arguments.delta', callId: 'call_second', delta: '{"q":"second"}' },
      { type: 'tool.completed', callId: 'call_second' },
      { type: 'response.completed', finishReason: 'tool_calls' },
    ]));
  });

  it.each([
    ['invalid JSON', '{"provider-secret"', 'upstream_unavailable'],
    ['incomplete completion', JSON.stringify({
      choices: [{ message: { role: 'assistant', content: 'provider-secret' } }],
    }), 'upstream_unavailable'],
    ['error envelope', JSON.stringify({
      error: { code: 'insufficient_quota', message: 'provider-secret' },
    }), 'quota_exhausted'],
  ])('rejects %s from a compatible provider without replaying the request', async (_label, body, classification) => {
    const fixture = fetchFixture(new Response(body, {
      status: 200, headers: { 'content-type': 'application/json' },
    }));
    const adapter = new ProviderRuntimeRegistry({
      transport: new ProviderHttpTransport({
        fetch: fixture.fetch,
        resolver: async () => [{ address: '93.184.216.34', family: 4 }],
      }),
    }).get('custom');
    const result = await collect(adapter.execute({
      request: baseRequest(),
      apiKey: 'sk-fixture',
      credential: { baseUrl: 'https://fixture.example.test/v1', compatibility: 'auto' },
    })).catch(error => error);
    expect(result).toMatchObject({
      status: 502, code: 'provider_error',
      details: { providerStatusCode: 200, classification },
    });
    expect(JSON.stringify(result)).not.toContain('provider-secret');
    expect(fixture.captured).toHaveLength(1);
  });

  it('accepts only HTTP proxy URLs for provider transport configuration', () => {
    expect(normalizeProviderProxyUrl(' https://proxy.example.test:8443/ ')).toBe('https://proxy.example.test:8443');
    expect(() => normalizeProviderProxyUrl('socks5://proxy.example.test:1080')).toThrow('invalid_proxy_url');
  });
});
