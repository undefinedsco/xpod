import { describe, expect, it } from 'vitest';

import { GatewayProtocolError } from '../../../src/api/ai-gateway/errors';
import type { GatewayEvent, GatewayRequest } from '../../../src/api/ai-gateway/types';
import { ResponsesFrontend } from '../../../src/api/ai-gateway/protocol/ResponsesFrontend';
import { OpenAiRuntimeAdapter } from '../../../src/api/ai-gateway/providers/OpenAiRuntimeAdapter';
import { PiOpenAiResponsesRuntimeAdapter } from '../../../src/api/ai-gateway/providers/PiOpenAiResponsesRuntimeAdapter';
import { ProviderHttpTransport } from '../../../src/api/service/provider-http-transport';

interface CapturedRequest {
  url: string;
  body: Record<string, any>;
  headers: Headers;
}

function jsonSse(events: Array<Record<string, unknown>>): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream({
    start(controller) {
      for (const event of events) {
        controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
      }
      controller.close();
    },
  });
}

function fixture(
  response: Response | (() => Response),
): { fetch: typeof fetch; captured: CapturedRequest[] } {
  const captured: CapturedRequest[] = [];
  return {
    captured,
    fetch: (async (url: string | URL | Request, init?: RequestInit) => {
      captured.push({
        url: String(url),
        body: JSON.parse(typeof init?.body === 'string' ? init.body : '{}'),
        headers: new Headers(init?.headers),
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

function userRequest(overrides: Partial<GatewayRequest> = {}): GatewayRequest {
  return {
    model: 'gpt-5',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }],
    tools: [],
    stream: true,
    protocolExtensions: {},
    ...overrides,
  };
}

function adapterWith(response: Response | (() => Response)) {
  const fixtureFetch = fixture(response);
  return {
    captured: fixtureFetch.captured,
    adapter: new OpenAiRuntimeAdapter({
      transport: new ProviderHttpTransport({ fetch: fixtureFetch.fetch }),
    }),
  };
}

describe('Pi OpenAI Responses runtime adapter', () => {
  it.each([
    ['17001', '2', '18'],
    ['17ms', '9', '9'],
    ['999999999999999999999', '4', '4'],
    ['0', undefined, '0'],
  ])('normalizes Retry-After-Ms %s with Retry-After %s to %s without retrying',
    async (milliseconds, standard, expected) => {
      const headers = new Headers({ 'retry-after-ms': milliseconds });
      if (standard !== undefined) headers.set('retry-after', standard);
      const { adapter, captured } = adapterWith(new Response(null, { status: 429, headers }));

      await expect(collect(adapter.execute({ request: userRequest(), apiKey: 'fixture-openai-key' })))
        .rejects.toMatchObject({
          status: 429,
          details: { classification: 'rate_limited', retryAfter: expected },
        });
      expect(captured).toHaveLength(1);
    });

  it('preserves a strict text format and image on the Responses wire request', async () => {
    const { adapter, captured } = adapterWith(new Response(jsonSse([
      { type: 'response.created', response: { id: 'resp_json' } },
      { type: 'response.completed', response: { id: 'resp_json', status: 'completed' } },
    ]), { status: 200 }));
    const format = {
      type: 'json_schema', name: 'classification', strict: true,
      schema: { type: 'object', properties: { label: { type: 'string' } }, required: ['label'], additionalProperties: false },
    };
    const image = { type: 'input_image', image_url: 'data:image/png;base64,YWJj', detail: 'low' };
    const parsed = new ResponsesFrontend().parseRequest({
      model: 'gpt-5', input: [{ role: 'user', content: [image] }], text: { format },
    });

    await expect(collect(adapter.execute({ request: parsed, apiKey: 'fixture-key' })))
      .resolves.toContainEqual({ type: 'response.completed', finishReason: 'completed' });
    expect(captured).toHaveLength(1);
    expect(captured[0].body).toMatchObject({ text: { format }, input: [{ role: 'user', content: [image] }] });
  });

  it('streams text and usage through the locked pi-ai Responses transport', async () => {
    const { adapter, captured } = adapterWith(new Response(jsonSse([
      { type: 'response.created', response: { id: 'resp_pi_text' } },
      {
        type: 'response.output_item.added',
        output_index: 0,
        item: { id: 'msg_pi', type: 'message' },
      },
      { type: 'response.output_text.delta', output_index: 0, delta: 'hel' },
      { type: 'response.output_text.delta', output_index: 0, delta: 'lo' },
      {
        type: 'response.output_item.done',
        output_index: 0,
        item: { id: 'msg_pi', type: 'message' },
      },
      {
        type: 'response.completed',
        response: {
          id: 'resp_pi_text',
          status: 'completed',
          usage: {
            input_tokens: 12,
            output_tokens: 2,
            total_tokens: 14,
            input_tokens_details: { cached_tokens: 2 },
          },
        },
      },
    ]), { status: 200 }));

    await expect(collect(adapter.execute({
      request: userRequest(),
      apiKey: 'sk-pi-openai',
    }))).resolves.toEqual([
      { type: 'response.started', id: 'resp_pi_text' },
      { type: 'text.delta', text: 'hel' },
      { type: 'text.delta', text: 'lo' },
      { type: 'usage', usage: { inputTokens: 12, outputTokens: 2, totalTokens: 14, cacheReadTokens: 2 } },
      { type: 'response.completed', finishReason: 'completed' },
    ]);

    expect(captured[0].url).toBe('https://api.openai.com/v1/responses');
    expect(captured[0].headers.get('Authorization')).toBe('Bearer sk-pi-openai');
    expect(captured[0].headers.get('content-type')).toBe('application/json');
    expect(captured[0].headers.get('accept')).toBe('application/json');
    expect(captured[0].headers.has('x-stainless-lang')).toBe(false);
    expect(captured[0].headers.has('openai-organization')).toBe(false);
    expect(captured[0].body).toMatchObject({
      model: 'gpt-5',
      stream: true,
      input: [{ role: 'user', content: [{ type: 'input_text', text: 'hello' }] }],
    });
    expect(captured[0].body).not.toHaveProperty('store');
    expect(captured[0].body).not.toHaveProperty('prompt_cache_key');
  });

  it('preserves Responses tool call ids, argument deltas and completion', async () => {
    const { adapter, captured } = adapterWith(new Response(jsonSse([
      { type: 'response.created', response: { id: 'resp_pi_tool' } },
      {
        type: 'response.output_item.added',
        output_index: 0,
        item: { id: 'fc_pi', type: 'function_call', call_id: 'call_pi', name: 'lookup' },
      },
      { type: 'response.function_call_arguments.delta', output_index: 0, delta: '{"q":' },
      { type: 'response.function_call_arguments.delta', output_index: 0, delta: '"xpod"}' },
      {
        type: 'response.output_item.done',
        output_index: 0,
        item: {
          id: 'fc_pi',
          type: 'function_call',
          call_id: 'call_pi',
          name: 'lookup',
          arguments: '{"q":"xpod"}',
        },
      },
      { type: 'response.completed', response: { id: 'resp_pi_tool', status: 'completed' } },
    ]), { status: 200 }));

    await expect(collect(adapter.execute({
      request: userRequest({
        tools: [{
          type: 'function',
          name: 'lookup',
          description: 'Lookup data',
          inputSchema: { type: 'object', properties: { q: { type: 'string' } } },
        }],
      }),
      apiKey: 'sk-pi-tools',
    }))).resolves.toEqual([
      { type: 'response.started', id: 'resp_pi_tool' },
      { type: 'tool.started', callId: 'call_pi', name: 'lookup' },
      { type: 'tool.arguments.delta', callId: 'call_pi', delta: '{"q":' },
      { type: 'tool.arguments.delta', callId: 'call_pi', delta: '"xpod"}' },
      { type: 'tool.completed', callId: 'call_pi' },
      { type: 'response.completed', finishReason: 'completed' },
    ]);
    expect(captured[0].body.tools).toEqual([{
      type: 'function',
      name: 'lookup',
      description: 'Lookup data',
      parameters: { type: 'object', properties: { q: { type: 'string' } } },
    }]);
  });

  it('bridges instructions, previous_response_id, extensions, exact token limits and tool history', async () => {
    const { adapter, captured } = adapterWith(new Response(jsonSse([
      { type: 'response.created', response: { id: 'resp_pi_replay' } },
      { type: 'response.completed', response: { id: 'resp_pi_replay', status: 'completed' } },
    ]), { status: 200 }));
    const request = new ResponsesFrontend().parseRequest({
      model: 'gpt-5',
      instructions: 'Use strict JSON when tools are called.',
      previous_response_id: 'resp_previous',
      max_output_tokens: 7,
      stream: true,
      store: false,
      metadata: { tenant: 'xpod' },
      input: [
        { role: 'user', content: 'Look up Xpod.' },
        { role: 'assistant', content: [{ type: 'output_text', text: 'I will look it up.' }] },
        { type: 'function_call', call_id: 'call_lookup', name: 'lookup', arguments: '{"q":"xpod"}' },
        { type: 'function_call_output', call_id: 'call_lookup', output: 'tool result' },
      ],
    });

    await collect(adapter.execute({
      request,
      apiKey: 'sk-pi-replay',
    }));

    expect(captured[0].body).toMatchObject({
      model: 'gpt-5',
      stream: true,
      instructions: 'Use strict JSON when tools are called.',
      previous_response_id: 'resp_previous',
      max_output_tokens: 7,
      store: false,
      metadata: { tenant: 'xpod' },
      input: [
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
      ],
    });
    expect(captured[0].body.input.filter((item: Record<string, unknown>) => item.role === 'system')).toEqual([]);
  });

  it('preserves remote image URL, media type and detail through the Gateway serializer', async () => {
    const { adapter, captured } = adapterWith(new Response(jsonSse([
      { type: 'response.created', response: { id: 'resp_pi_image' } },
      { type: 'response.completed', response: { id: 'resp_pi_image', status: 'completed' } },
    ]), { status: 200 }));

    await collect(adapter.execute({
      request: userRequest({
        messages: [{
          role: 'user',
          content: [
            { type: 'text', text: 'describe' },
            { type: 'image', imageUrl: 'https://example.test/image.png', detail: 'low' },
          ],
        }],
      }),
      apiKey: 'sk-pi-image',
    }));

    expect(captured[0].body.input).toEqual([{
      role: 'user',
      content: [
        { type: 'input_text', text: 'describe' },
        { type: 'input_image', image_url: 'https://example.test/image.png', detail: 'low' },
      ],
    }]);
  });

  it('keeps data URL image inputs exact through the Gateway serializer', async () => {
    const { adapter, captured } = adapterWith(new Response(jsonSse([
      { type: 'response.created', response: { id: 'resp_pi_inline' } },
      { type: 'response.completed', response: { id: 'resp_pi_inline', status: 'completed' } },
    ]), { status: 200 }));

    await collect(adapter.execute({
      request: userRequest({
        messages: [{
          role: 'user',
          content: [
            { type: 'text', text: 'describe' },
            { type: 'image', imageUrl: 'data:image/webp;base64,aW1hZ2U=' },
          ],
        }],
      }),
      apiKey: 'sk-pi-inline',
    }));

    expect(captured[0].body.input).toEqual([{
      role: 'user',
      content: [
        { type: 'input_text', text: 'describe' },
        { type: 'input_image', image_url: 'data:image/webp;base64,aW1hZ2U=' },
      ],
    }]);
  });

  it.each([
    { status: 401, classification: 'authentication' },
    { status: 403, classification: 'authorization' },
    { status: 429, classification: 'rate_limited', retryAfter: '17' },
    { status: 503, classification: 'upstream_unavailable' },
  ])('classifies HTTP $status without retrying or leaking the secret', async ({ status, classification, retryAfter }) => {
    const secret = `sk-pi-http-${status}`;
    const { adapter, captured } = adapterWith(() => new Response(`provider body leaks ${secret}`, {
      status,
      headers: retryAfter ? { 'Retry-After': retryAfter } : {},
    }));

    const failure = await collect(adapter.execute({
      request: userRequest(),
      apiKey: secret,
    })).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(GatewayProtocolError);
    expect(failure).toMatchObject({
      code: 'provider_error',
      status,
      details: {
        provider: 'openai',
        providerStatusCode: status,
        classification,
        ...(retryAfter ? { retryAfter } : {}),
      },
    });
    expect(`${(failure as Error).message}${(failure as Error).stack ?? ''}`).not.toContain(secret);
    expect(JSON.stringify((failure as GatewayProtocolError).details)).not.toContain(secret);
    expect(captured).toHaveLength(1);
  });

  it.each([
    ['invalid_request_error', 'invalid_api_key', 'upstream_unavailable'],
    ['usage_limit_reached', 'rate_limit_exceeded', 'quota_exhausted'],
  ])('classifies response.failed type %s after forwarding ordinary text', async (type, code, classification) => {
    const secret = 'sk-pi-failed-SENTINEL';
    const { adapter } = adapterWith(new Response(jsonSse([
      { type: 'response.created', response: { id: 'resp_pi_failed' } },
      {
        type: 'response.output_item.added',
        output_index: 0,
        item: { id: 'msg_pi', type: 'message' },
      },
      { type: 'response.output_text.delta', output_index: 0, delta: 'partial-answer' },
      {
        type: 'response.failed',
        response: {
          status: 'failed',
          error: { type, code, message: `Private provider detail: ${secret}` },
        },
      },
    ]), { status: 200 }));

    const seen: GatewayEvent[] = [];
    const failure = await (async () => {
      try {
        for await (const event of adapter.execute({ request: userRequest(), apiKey: secret })) {
          seen.push(event);
        }
        return undefined;
      } catch (error) {
        return error as Error;
      }
    })();

    expect(seen).toEqual([
      { type: 'response.started', id: 'resp_pi_failed' },
      { type: 'text.delta', text: 'partial-answer' },
    ]);
    expect(failure).toBeInstanceOf(GatewayProtocolError);
    expect(failure).toMatchObject({
      code: 'provider_error',
      status: 502,
      details: { classification, providerStatusCode: 502 },
    });
    expect(`${failure?.message}${failure?.stack ?? ''}`).not.toContain(secret);
    expect(JSON.stringify((failure as GatewayProtocolError).details)).not.toContain(secret);
  });

  it('keeps incomplete status and exposes only summary reasoning like the legacy parser', async () => {
    const { adapter } = adapterWith(new Response(jsonSse([
      { type: 'response.created', response: { id: 'resp_pi_incomplete' } },
      {
        type: 'response.output_item.added',
        output_index: 0,
        item: { id: 'rs_pi', type: 'reasoning' },
      },
      { type: 'response.reasoning_summary_text.delta', output_index: 0, delta: 'step one' },
      { type: 'response.reasoning_summary_part.done', output_index: 0 },
      { type: 'response.reasoning_summary_text.delta', output_index: 0, delta: 'step two' },
      { type: 'response.reasoning_text.delta', output_index: 0, delta: 'hidden chain' },
      {
        type: 'response.output_item.done',
        output_index: 0,
        item: { id: 'rs_pi', type: 'reasoning' },
      },
      {
        type: 'response.output_item.added',
        output_index: 1,
        item: { id: 'msg_pi', type: 'message' },
      },
      { type: 'response.output_text.delta', output_index: 1, delta: 'trunc' },
      {
        type: 'response.incomplete',
        response: {
          id: 'resp_pi_incomplete',
          status: 'incomplete',
          incomplete_details: { reason: 'max_output_tokens' },
        },
      },
    ]), { status: 200 }));

    await expect(collect(adapter.execute({
      request: userRequest(),
      apiKey: 'sk-pi-incomplete',
    }))).resolves.toEqual([
      { type: 'response.started', id: 'resp_pi_incomplete' },
      { type: 'reasoning.delta', text: 'step one', blockIndex: 0 },
      { type: 'reasoning.delta', text: 'step two', blockIndex: 0 },
      { type: 'text.delta', text: 'trunc' },
      { type: 'response.completed', finishReason: 'incomplete' },
    ]);
  });

  it('does not project Responses refusals as assistant text', async () => {
    const { adapter } = adapterWith(new Response(jsonSse([
      { type: 'response.created', response: { id: 'resp_pi_refusal' } },
      {
        type: 'response.output_item.added',
        output_index: 0,
        item: { id: 'msg_pi', type: 'message' },
      },
      { type: 'response.refusal.delta', output_index: 0, delta: 'I cannot help with that.' },
      {
        type: 'response.output_item.done',
        output_index: 0,
        item: { id: 'msg_pi', type: 'message' },
      },
      { type: 'response.completed', response: { id: 'resp_pi_refusal', status: 'completed' } },
    ]), { status: 200 }));

    await expect(collect(adapter.execute({
      request: userRequest(),
      apiKey: 'sk-pi-refusal',
    }))).resolves.toEqual([
      { type: 'response.started', id: 'resp_pi_refusal' },
      { type: 'response.completed', finishReason: 'completed' },
    ]);
  });

  it('preserves AbortError without emitting a completed event', async () => {
    const controller = new AbortController();
    const { adapter } = adapterWith(() => {
      controller.abort();
      return new Response(jsonSse([]), { status: 200 });
    });

    const seen: GatewayEvent[] = [];
    const failure = await (async () => {
      try {
        for await (const event of adapter.execute({
          request: userRequest(),
          apiKey: 'sk-pi-abort',
          signal: controller.signal,
        })) {
          seen.push(event);
        }
        return undefined;
      } catch (error) {
        return error as Error;
      }
    })();

    expect(failure?.name).toBe('AbortError');
    expect(seen.some((event) => event.type === 'response.completed')).toBe(false);
  });

  it('sends a subscription credential to the public Responses API without a borrowed client identity', async () => {
    const { adapter, captured } = adapterWith(new Response(jsonSse([
      { type: 'response.created', response: { id: 'resp_subscription' } },
      { type: 'response.output_text.delta', delta: 'ok' },
      { type: 'response.completed', response: { status: 'completed' } },
    ]), { status: 200 }));

    await collect(adapter.execute({
      request: userRequest({ maxOutputTokens: 9 }),
      apiKey: 'subscription-access-token',
      credential: {
        metadata: {
          offeringId: 'official-subscription',
          accountId: 'acct_subscription',
        },
      },
    }));

    // The adapter owns no subscription branch: metadata identifying a plan
    // credential must not select a first-party CLI endpoint or client identity.
    expect(captured[0].url).toBe('https://api.openai.com/v1/responses');
    expect(captured[0].headers.get('Authorization')).toBe('Bearer subscription-access-token');
    expect(captured[0].headers.has('ChatGPT-Account-Id')).toBe(false);
    expect(captured[0].headers.has('originator')).toBe(false);
    expect(captured[0].body).toMatchObject({ model: 'gpt-5', stream: true });
    expect(captured[0].body).not.toHaveProperty('store');
  });
});

describe('Pi OpenAI Responses trusted ChatGPT-plan policy', () => {
  /**
   * The trusted plan target is the fixed public origin. This fixture transport
   * only lets the test observe the real request; it remaps the hostname to a
   * loopback server at the trusted transport layer and never becomes a runtime
   * endpoint override.
   */
  function planFixture(response: Response | (() => Response)) {
    const captured: CapturedRequest[] = [];
    const transport = new ProviderHttpTransport({
      resolver: async() => [{ address: '127.0.0.1', family: 4 }],
      allowedPrivateOrigins: ['https://api.openai.com'],
      fetch: (async (url: string | URL | Request, init?: RequestInit) => {
        captured.push({
          url: String(url),
          body: JSON.parse(typeof init?.body === 'string' ? init.body : '{}'),
          headers: new Headers(init?.headers),
        });
        return typeof response === 'function' ? response() : response;
      }) as typeof fetch,
    });
    return {
      captured,
      // Deliberately misconfigure the adapter defaults: the trusted plan branch
      // must ignore them in favour of the fixed public origin.
      adapter: new PiOpenAiResponsesRuntimeAdapter({
        defaultBaseUrl: 'https://legacy.example.test/v1',
        safeBaseUrls: ['https://legacy.example.test/v1'],
        transport,
      }),
    };
  }

  const planInput = (overrides: Partial<Parameters<PiOpenAiResponsesRuntimeAdapter['execute']>[0]> = {}) => ({
    request: userRequest(),
    apiKey: 'fixture-plan-access-token',
    serverPolicy: 'chatgpt-plan-responses' as const,
    ...overrides,
  });

  it('keeps a plan usage refusal terminal without inferring a reset from an undeclared body field', async () => {
    const { adapter, captured } = planFixture(new Response(JSON.stringify({
      error: {
        code: 'subscription_sharing_usage_limit_exceeded',
        resets_at: Math.ceil(Date.now() / 1000) + 120,
      },
    }), { status: 429 }));

    const error = await collect(adapter.execute(planInput())).catch((failure: unknown) => failure);
    expect(error).toBeInstanceOf(GatewayProtocolError);
    expect(error).toMatchObject({
      status: 429,
      details: {
        provider: 'openai', providerStatusCode: 429, classification: 'quota_exhausted',
      },
    });
    expect(error).not.toHaveProperty('details.retryAfter');
    expect(captured).toHaveLength(1);
  });

  it.each([
    [{ tools: [{ type: 'file_search' }] }, 'tools'],
    [{ input: [{ role: 'user', content: 'prompt' }, { type: 'file_search_call', id: 'search_1' }] }, 'input'],
    [{ input: [{ role: 'user', content: [{ type: 'input_audio', data: 'discarded' }] }] }, 'input'],
    [{ previous_response_id: null }, 'previous_response_id'],
    [{ max_output_tokens: null }, 'max_output_tokens'],
  ])('refuses unsupported original Responses fields %j before transport', async (fields, parameter) => {
    const { adapter, captured } = planFixture(new Response('unexpected', { status: 500 }));
    const request = new ResponsesFrontend().parseRequest({
      model: 'gpt-6.1-sol',
      input: 'prompt',
      ...fields,
    });

    await expect(collect(adapter.execute(planInput({ request })))).rejects.toMatchObject({
      status: 400,
      code: 'invalid_request',
      details: { parameter },
    });
    expect(captured).toHaveLength(0);
  });

  it('sends namespaced tools and a full function-result history without losing their wire shapes', async () => {
    const { adapter, captured } = planFixture(new Response(jsonSse([
      { type: 'response.created', response: { id: 'resp_plan_tools' } },
      { type: 'response.completed', response: { id: 'resp_plan_tools', status: 'completed' } },
    ]), { headers: { 'Content-Type': 'text/event-stream' } }));
    const tools = [{
      type: 'namespace', name: 'local', description: 'Local tools',
      tools: [{ type: 'function', name: 'lookup', parameters: { type: 'object' }, strict: true }],
    }];
    const input = [
      { role: 'user', content: 'Look it up.' },
      { type: 'function_call', namespace: 'local', name: 'lookup', call_id: 'call_1', arguments: '{}' },
      { type: 'function_call_output', call_id: 'call_1', output: 'Result' },
      {
        type: 'additional_tools', role: 'developer',
        tools: [{ type: 'custom', name: 'record', format: { type: 'text' } }],
      },
    ];
    const request = new ResponsesFrontend().parseRequest({
      model: 'gpt-6.1-sol', input, tools, credential_id: 'selected-local-connection',
    });

    await collect(adapter.execute(planInput({ request })));
    expect(captured).toHaveLength(1);
    expect(captured[0].body).toEqual({
      model: 'gpt-6.1-sol', input, tools, store: false, stream: true,
    });
  });

  it('preserves a namespaced tool identity through the public Responses stream', async () => {
    const item = {
      id: 'fc_native', type: 'function_call', call_id: 'call_lookup',
      name: 'lookup', namespace: 'local', arguments: '{"id":1}',
    };
    const { adapter } = planFixture(new Response(jsonSse([
      { type: 'response.created', response: { id: 'resp_plan_tool_identity' } },
      { type: 'response.output_item.added', output_index: 0, item: { ...item, arguments: '' } },
      { type: 'response.function_call_arguments.delta', output_index: 0, delta: item.arguments },
      { type: 'response.output_item.done', output_index: 0, item },
      { type: 'response.completed', response: { id: 'resp_plan_tool_identity', status: 'completed' } },
    ]), { headers: { 'Content-Type': 'text/event-stream' } }));

    const serializer = new ResponsesFrontend().createEventSerializer({ model: 'fixture' });
    const events = await collect(adapter.execute(planInput()));
    const publicEvents = events.flatMap<Record<string, unknown>>((event) => serializer.serializeEvent(event));
    expect(publicEvents.find((event) => event.type === 'response.output_item.done')).toMatchObject({
      item: { ...item, status: 'completed' },
    });
    expect(publicEvents.find((event) => event.type === 'response.function_call_arguments.delta')).toMatchObject({
      item_id: item.id, delta: item.arguments,
    });
  });

  it('streams a reply and sends the exact documented plan body', async () => {
    const { adapter, captured } = planFixture(new Response(jsonSse([
      { type: 'response.created', response: { id: 'resp_plan_text' } },
      {
        type: 'response.output_item.added',
        output_index: 0,
        item: { id: 'msg_plan', type: 'message' },
      },
      { type: 'response.output_text.delta', output_index: 0, delta: 'plan ' },
      { type: 'response.output_text.delta', output_index: 0, delta: 'reply' },
      {
        type: 'response.output_item.done',
        output_index: 0,
        item: { id: 'msg_plan', type: 'message' },
      },
      {
        type: 'response.completed',
        response: {
          id: 'resp_plan_text',
          status: 'completed',
          usage: { input_tokens: 4, output_tokens: 2, total_tokens: 6 },
        },
      },
    ]), { status: 200 }));

    await expect(collect(adapter.execute(planInput({
      request: userRequest({
        instructions: 'Answer tersely.',
        messages: [
          { role: 'developer', content: [{ type: 'text', text: 'Stay in scope.' }] },
          { role: 'user', content: [{ type: 'text', text: 'hello' }] },
        ],
      }),
    })))).resolves.toEqual([
      { type: 'response.started', id: 'resp_plan_text' },
      { type: 'text.delta', text: 'plan ' },
      { type: 'text.delta', text: 'reply' },
      { type: 'usage', usage: { inputTokens: 4, outputTokens: 2, totalTokens: 6 } },
      { type: 'response.completed', finishReason: 'completed' },
    ]);

    expect(captured).toHaveLength(1);
    expect(captured[0].url).toBe('https://api.openai.com/v1/responses');
    expect(captured[0].headers.get('Authorization')).toBe('Bearer fixture-plan-access-token');
    // The exact wire body: nothing Pi would generate beyond the documented contract.
    expect(captured[0].body).toEqual({
      model: 'gpt-5',
      input: [
        { role: 'developer', content: [{ type: 'input_text', text: 'Stay in scope.' }] },
        { role: 'user', content: [{ type: 'input_text', text: 'hello' }] },
      ],
      instructions: 'Answer tersely.',
      store: false,
      stream: true,
    });
    expect(Object.keys(captured[0].body).sort()).toEqual([
      'input', 'instructions', 'model', 'store', 'stream',
    ]);
  });

  it.each([
    {
      name: 'previous_response_id',
      request: () => userRequest({ previousResponseId: 'resp_previous' }),
      parameter: 'previous_response_id',
    },
    {
      name: 'max_output_tokens',
      request: () => userRequest({ maxOutputTokens: 12 }),
      parameter: 'max_output_tokens',
    },
    {
      name: 'temperature extension',
      request: () => userRequest({ protocolExtensions: { responses: { temperature: 0.2 } } }),
      parameter: 'temperature',
    },
    {
      name: 'metadata extension',
      request: () => userRequest({ protocolExtensions: { responses: { metadata: { tenant: 'xpod' } } } }),
      parameter: 'metadata',
    },
    {
      name: 'store:true',
      request: () => userRequest({ protocolExtensions: { responses: { store: true } } }),
      parameter: 'store',
    },
    {
      name: 'hosted tools extension',
      request: () => userRequest({
        protocolExtensions: { responses: { tools: [{ type: 'web_search' }] } },
      }),
      parameter: 'tools',
    },
    {
      name: 'flat function tools',
      request: () => userRequest({
        tools: [{ type: 'function', name: 'lookup', inputSchema: { type: 'object' } }],
      }),
      parameter: 'tools',
    },
    {
      name: 'tool history',
      request: () => userRequest({
        messages: [
          { role: 'user', content: [{ type: 'text', text: 'look it up' }] },
          {
            role: 'assistant',
            content: [],
            protocolExtensions: {
              tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'lookup', arguments: '{}' } }],
            },
          },
          { role: 'tool', toolCallId: 'call_1', content: [{ type: 'text', text: 'result' }] },
        ],
      }),
      parameter: 'input.assistant',
    },
    {
      name: 'image input',
      request: () => userRequest({
        messages: [{
          role: 'user',
          content: [
            { type: 'text', text: 'describe' },
            { type: 'image', imageUrl: 'https://example.test/image.png' },
          ],
        }],
      }),
      parameter: 'input.user.content',
    },
  ])('rejects caller $name semantics before any upstream request', async ({ request, parameter }) => {
    const { adapter, captured } = planFixture(new Response('unexpected', { status: 500 }));

    const failure = await collect(adapter.execute(planInput({ request: request() })))
      .catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(GatewayProtocolError);
    expect(failure).toMatchObject({
      code: 'invalid_request',
      status: 400,
      details: {
        provider: 'openai',
        policy: 'chatgpt-plan-responses',
        parameter,
      },
    });
    expect(captured).toHaveLength(0);
  });

  it('rejects a credential base URL that tries to select another origin', async () => {
    const { adapter, captured } = planFixture(new Response('unexpected', { status: 500 }));

    const failure = await collect(adapter.execute(planInput({
      credential: { baseUrl: 'https://legacy.example.test/v1' },
    }))).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(GatewayProtocolError);
    expect(failure).toMatchObject({
      code: 'invalid_request',
      status: 400,
      details: { provider: 'openai', policy: 'chatgpt-plan-responses', parameter: 'baseUrl' },
    });
    expect(captured).toHaveLength(0);
  });

  it('accepts the canonical base URL when a credential repeats it', async () => {
    const { adapter, captured } = planFixture(new Response(jsonSse([
      { type: 'response.created', response: { id: 'resp_plan_canonical' } },
      { type: 'response.output_text.delta', delta: 'ok' },
      { type: 'response.completed', response: { id: 'resp_plan_canonical', status: 'completed' } },
    ]), { status: 200 }));

    await collect(adapter.execute(planInput({
      credential: { baseUrl: 'https://api.openai.com/v1/' },
    })));

    expect(captured).toHaveLength(1);
    expect(captured[0].url).toBe('https://api.openai.com/v1/responses');
  });

  it('maps a system transcript entry to a canonical developer message, never a system item', async () => {
    const { adapter, captured } = planFixture(new Response(jsonSse([
      { type: 'response.created', response: { id: 'resp_plan_system' } },
      { type: 'response.output_text.delta', delta: 'ok' },
      { type: 'response.completed', response: { id: 'resp_plan_system', status: 'completed' } },
    ]), { status: 200 }));

    await collect(adapter.execute(planInput({
      request: userRequest({
        messages: [
          { role: 'system', content: [{ type: 'text', text: 'Be precise.' }] },
          { role: 'user', content: [{ type: 'text', text: 'hello' }] },
        ],
      }),
    })));

    expect(captured[0].body.input).toEqual([
      { role: 'developer', content: [{ type: 'input_text', text: 'Be precise.' }] },
      { role: 'user', content: [{ type: 'input_text', text: 'hello' }] },
    ]);
    expect(captured[0].body.input.some((item: Record<string, unknown>) => item.role === 'system')).toBe(false);
    expect(captured[0].body).not.toHaveProperty('prompt_cache_key');
    expect(captured[0].body).not.toHaveProperty('prompt_cache_retention');
  });

  it('keeps the ordinary API-key Responses body unchanged when no policy is set', async () => {
    const captured: CapturedRequest[] = [];
    const ordinary = new PiOpenAiResponsesRuntimeAdapter({
      defaultBaseUrl: 'https://api.openai.com/v1',
      safeBaseUrls: ['https://api.openai.com/v1'],
      transport: new ProviderHttpTransport({
        resolver: async() => [{ address: '127.0.0.1', family: 4 }],
        allowedPrivateOrigins: ['https://api.openai.com'],
        fetch: (async (url: string | URL | Request, init?: RequestInit) => {
          captured.push({
            url: String(url),
            body: JSON.parse(typeof init?.body === 'string' ? init.body : '{}'),
            headers: new Headers(init?.headers),
          });
          return new Response(jsonSse([
            { type: 'response.created', response: { id: 'resp_api_key' } },
            { type: 'response.output_text.delta', delta: 'ok' },
            { type: 'response.completed', response: { id: 'resp_api_key', status: 'completed' } },
          ]), { status: 200 });
        }) as typeof fetch,
      }),
    });

    await collect(ordinary.execute({
      request: userRequest({ maxOutputTokens: 9, previousResponseId: 'resp_previous' }),
      apiKey: 'sk-ordinary',
    }));

    expect(captured).toHaveLength(1);
    expect(captured[0].url).toBe('https://api.openai.com/v1/responses');
    expect(captured[0].body).toMatchObject({
      model: 'gpt-5',
      stream: true,
      previous_response_id: 'resp_previous',
      max_output_tokens: 9,
    });
    expect(captured[0].body).not.toHaveProperty('store');
  });
});
