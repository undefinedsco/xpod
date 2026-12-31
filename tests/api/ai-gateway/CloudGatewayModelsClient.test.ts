import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  CloudGatewayModelsClient,
  callerIdentityAuthorization,
  resolveCloudModelsGatewayOrigin,
  unionGatewayModelLists,
  type CloudGatewayModelsClientOptions,
} from '../../../src/api/ai-gateway/CloudGatewayModelsClient';
import { AiGatewayService, type GatewayCredentialStore, type StoredGatewayCredential } from '../../../src/api/ai-gateway/AiGatewayService';
import { createDefaultProviderRegistry } from '../../../src/api/ai-gateway/providers/ProviderRegistry';
import { InMemorySessionAffinityStore } from '../../../src/api/ai-gateway/routing/InMemorySessionAffinityStore';
import { ModelRouter } from '../../../src/api/ai-gateway/routing/ModelRouter';
import type { GatewayEvent } from '../../../src/api/ai-gateway/types';
import type { AuthContext } from '../../../src/api/auth/AuthContext';
import type { ProviderRuntimeRegistry } from '../../../src/api/ai-gateway/providers/ProviderRuntimeRegistry';

const WEB_ID = 'https://id.undefineds.co/gcloud/profile/card#me';
const AUTH: AuthContext = {
  type: 'solid',
  webId: WEB_ID,
  accessToken: 'solid-access-token',
  tokenType: 'Bearer',
  viaApiKey: true,
  scopes: ['models:read', 'inference:write'],
};
const CHAT_BODY = {
  model: 'kimi-k2',
  messages: [{ role: 'user', content: 'hello' }],
};

function localCredential(): StoredGatewayCredential {
  return {
    id: 'local-deepseek',
    credentialIri: 'https://pod.example/settings/credentials.ttl#local-deepseek',
    provider: 'deepseek',
    authMode: 'apiKey',
    enabled: true,
    models: ['deepseek-chat'],
    health: 'healthy',
    quota: { status: 'available' },
    encryptedSecret: {
      algorithm: 'AES-256-GCM',
      aadPurpose: 'test',
      aadVersion: 'v1',
      ciphertext: 'ciphertext',
      nonce: 'nonce',
      webId: WEB_ID,
      credentialIri: 'https://pod.example/settings/credentials.ttl#local-deepseek',
      provider: 'deepseek',
      dekWrapAlgorithm: 'test',
      keyId: 'test',
      wrappedDek: 'wrapped',
    },
  };
}

function serviceWithCloud(
  cloud?: CloudGatewayModelsClient,
  credentials: StoredGatewayCredential[] = [localCredential()],
  listCredentials: GatewayCredentialStore['listCredentials'] = vi.fn(async() => credentials),
): AiGatewayService {
  const registry = createDefaultProviderRegistry();
  const store: GatewayCredentialStore = {
    listCredentials,
  };
  const vaultOpen = vi.fn(async() => ({ apiKey: 'sk-local-never-print' }));
  return new AiGatewayService({
    deployment: 'local',
    registry,
    router: new ModelRouter({
      registry,
      affinityStore: new InMemorySessionAffinityStore({ secret: '0123456789abcdef0123456789abcdef' }),
      credentials: store.listCredentials,
    }),
    credentials: store,
    vault: { seal: vi.fn(), rewrap: vi.fn(), open: vaultOpen },
    runtimes: {
      get: vi.fn(() => ({
        execute: vi.fn(async function* () {
          yield { type: 'response.started', id: 'resp_local' };
          yield { type: 'text.delta', text: 'local' };
          yield { type: 'response.completed', finishReason: 'stop' };
        }),
      })),
    } as unknown as ProviderRuntimeRegistry,
    cloudModels: cloud,
  });
}

function cloudClient(fetchImpl: typeof fetch): CloudGatewayModelsClient {
  return new CloudGatewayModelsClient({
    cloudGatewayOrigin: 'https://id.undefineds.co/',
    fetch: fetchImpl,
  });
}

function jsonResponse(payload: unknown, status = 200): Response {
  return Response.json(payload, { status });
}

interface ControlledSse {
  response: Response;
  write(frame: string): void;
  cancelReasons: unknown[];
}

/**
 * A controlled SSE body bound to the fetch signal like a real HTTP response: aborting the
 * request errors the pending reader. `write` is driven explicitly by fake timers in the liveness
 * tests, so the test controls both sides of the configured window.
 */
function controlledSse(signal: AbortSignal | undefined, status = 200): ControlledSse {
  const encoder = new TextEncoder();
  const cancelReasons: unknown[] = [];
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  let closed = false;
  const stream = new ReadableStream<Uint8Array>({
    start(value) {
      controller = value;
      const abort = (): void => {
        if (closed) return;
        closed = true;
        try {
          value.error(signal?.reason);
        } catch {
          // The response already closed.
        }
      };
      if (signal?.aborted) abort();
      else signal?.addEventListener('abort', abort, { once: true });
    },
    cancel(reason) {
      closed = true;
      cancelReasons.push(reason);
    },
  });
  return {
    response: new Response(stream, {
      status,
      headers: { 'content-type': 'text/event-stream' },
    }),
    write(frame) {
      if (!closed) controller.enqueue(encoder.encode(frame));
    },
    cancelReasons,
  };
}

function sseFrame(payload: unknown): string {
  return `data: ${JSON.stringify(payload)}\n\n`;
}

async function rejection(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error('expected the operation to reject');
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('CloudGatewayModelsClient', () => {
  it('resolves the Cloud identity origin for local edition and skips same-origin Cloud', () => {
    expect(resolveCloudModelsGatewayOrigin({
      edition: 'local',
      oidcIssuer: 'https://id.undefineds.co/',
      solidBaseUrl: 'http://127.0.0.1:3000/',
      publicUrl: 'https://node-0000.undefineds.co/',
    })).toBe('https://id.undefineds.co');
    expect(resolveCloudModelsGatewayOrigin({
      edition: 'cloud',
      oidcIssuer: 'https://id.undefineds.co/',
      solidBaseUrl: 'https://id.undefineds.co/',
    })).toBeUndefined();
    expect(resolveCloudModelsGatewayOrigin({
      edition: 'local',
      oidcIssuer: 'http://127.0.0.1:3000/',
      solidBaseUrl: 'http://127.0.0.1:3000/',
    })).toBeUndefined();
  });

  it('forwards the caller Solid access token and never a provider key', () => {
    expect(callerIdentityAuthorization(AUTH)).toBe('Bearer solid-access-token');
    expect(callerIdentityAuthorization({
      type: 'solid',
      webId: WEB_ID,
      accessToken: 'dpop-token',
      tokenType: 'DPoP',
      dpopProof: 'proof',
    })).toBeUndefined();
    expect(callerIdentityAuthorization({
      type: 'solid',
      webId: WEB_ID,
    })).toBeUndefined();
  });

  it('unions local user-owned models with Cloud /v1/models by identity', async() => {
    const fetchImpl = vi.fn(async(url: string | URL | Request, init?: RequestInit) => {
      expect(String(url)).toBe('https://id.undefineds.co/v1/models');
      expect(new Headers(init?.headers).get('authorization')).toBe('Bearer solid-access-token');
      return Response.json({
        object: 'list',
        data: [
          { id: 'deepseek-chat', object: 'model', owned_by: 'deepseek' },
          { id: 'kimi-k2', object: 'model', owned_by: 'kimi' },
        ],
      });
    }) as unknown as typeof fetch;
    const service = serviceWithCloud(new CloudGatewayModelsClient({
      cloudGatewayOrigin: 'https://id.undefineds.co/',
      fetch: fetchImpl,
    }));

    const models = await service.listModels(AUTH);

    expect(models.map((model) => model.id)).toEqual(['deepseek-chat', 'kimi-k2']);
    expect(fetchImpl).toHaveBeenCalledOnce();
  });

  it('preserves exact case and ownership, giving the local projection precedence for the same pair', () => {
    const local = { id: 'Model-A', object: 'model' as const, owned_by: 'personal', context_window: 32_000 };
    const cloud = [
      { id: 'Model-A', object: 'model' as const, owned_by: 'cloud', context_window: 128_000 },
      { id: 'model-a', object: 'model' as const, owned_by: 'cloud', context_window: 64_000 },
    ];
    expect(unionGatewayModelLists([local], [
      ...cloud,
      { ...local, context_window: 256_000 },
      { ...cloud[1], context_window: 512_000 },
    ])).toEqual([local, ...cloud]);
  });

  it('keeps local models when Cloud is unreachable', async() => {
    const fetchImpl = vi.fn(async() => {
      throw new Error('ECONNREFUSED');
    }) as unknown as typeof fetch;
    const service = serviceWithCloud(new CloudGatewayModelsClient({
      cloudGatewayOrigin: 'https://id.undefineds.co/',
      fetch: fetchImpl,
    }));

    await expect(service.listModels(AUTH)).resolves.toEqual([
      expect.objectContaining({ id: 'deepseek-chat', owned_by: 'deepseek' }),
    ]);
  });

  it('keeps the verified Cloud directory when the Pod catalog fails', async () => {
    const cloud = cloudClient(vi.fn(async () => Response.json({
      object: 'list',
      data: [{ id: 'linx', object: 'model', owned_by: 'xpod-builtin' }],
    })) as unknown as typeof fetch);
    const service = serviceWithCloud(cloud, [], async () => { throw new Error('fixture Pod offline'); });

    await expect(service.listModels(AUTH)).resolves.toEqual([
      expect.objectContaining({ id: 'linx', owned_by: 'xpod-builtin' }),
    ]);
  });

  it('preserves the Pod error when no platform models can be confirmed', async () => {
    const cloud = cloudClient(vi.fn(async () => Response.json({
      object: 'list', data: [],
    })) as unknown as typeof fetch);
    const failure = new Error('fixture Pod offline');
    const service = serviceWithCloud(cloud, [], async () => { throw failure; });

    await expect(service.listModels(AUTH)).rejects.toBe(failure);
  });

  it('keeps Cloud rows for distinct owners and drops a duplicate of a local owner', () => {
    expect(unionGatewayModelLists(
      [{ id: 'deepseek-chat', object: 'model', owned_by: 'deepseek' }],
      [
        { id: 'deepseek-chat', object: 'model', owned_by: 'cloud' },
        { id: 'deepseek-chat', object: 'model', owned_by: 'deepseek', display_name: 'Duplicate' },
        { id: 'kimi-k2', object: 'model', owned_by: 'kimi' },
      ],
    )).toEqual([
      { id: 'deepseek-chat', object: 'model', owned_by: 'deepseek' },
      { id: 'deepseek-chat', object: 'model', owned_by: 'cloud' },
      { id: 'kimi-k2', object: 'model', owned_by: 'kimi' },
    ]);
  });

  it('forwards Chat with the caller identity when local has no usable credential', async() => {
    const fetchImpl = vi.fn(async(url: string | URL | Request, init?: RequestInit) => {
      expect(String(url)).toBe('https://id.undefineds.co/v1/chat/completions');
      expect(init?.method).toBe('POST');
      expect(new Headers(init?.headers).get('authorization')).toBe('Bearer solid-access-token');
      expect(new Headers(init?.headers).get('x-opencode-session')).toBe('conversation-cloud');
      expect(new Headers(init?.headers).get('user-agent')).toBe('Xpod/0.4.21');
      expect(JSON.parse(String(init?.body))).toMatchObject({ ...CHAT_BODY, stream: false });
      return jsonResponse({
        id: 'chatcmpl-cloud',
        object: 'chat.completion',
        choices: [{ message: { role: 'assistant', content: 'cloud-ok' }, finish_reason: 'stop' }],
      });
    }) as unknown as typeof fetch;
    const service = serviceWithCloud(cloudClient(fetchImpl), []);

    const result = await service.complete({
      auth: AUTH,
      protocol: 'chatCompletions',
      body: CHAT_BODY,
      invocationMetadata: { sessionId: 'conversation-cloud', userAgent: 'Xpod/0.4.21' },
    });

    expect(result).toEqual(expect.objectContaining({
      choices: [expect.objectContaining({
        message: expect.objectContaining({ content: 'cloud-ok' }),
      })],
    }));
    expect(fetchImpl).toHaveBeenCalledOnce();
  });

  it('forwards streaming Chat to Cloud SSE without opening a local vault secret', async() => {
    const fetchImpl = vi.fn(async(url: string | URL | Request, init?: RequestInit) => {
      expect(String(url)).toBe('https://id.undefineds.co/v1/chat/completions');
      expect(new Headers(init?.headers).get('x-opencode-session')).toBe('conversation-cloud');
      expect(new Headers(init?.headers).get('user-agent')).toBe('Xpod/0.4.21');
      expect(JSON.parse(String(init?.body))).toMatchObject({ model: 'kimi-k2', stream: true });
      return new Response(
        'data: {"id":"chatcmpl-cloud","choices":[{"delta":{"content":"hi"},"finish_reason":"stop"}]}\n\n'
        + 'data: [DONE]\n\n',
        { status: 200, headers: { 'content-type': 'text/event-stream' } },
      );
    }) as unknown as typeof fetch;
    const service = serviceWithCloud(cloudClient(fetchImpl), []);

    const execution = await service.execute({
      auth: AUTH,
      protocol: 'chatCompletions',
      body: { ...CHAT_BODY, stream: true },
      invocationMetadata: { sessionId: 'conversation-cloud', userAgent: 'Xpod/0.4.21' },
    });

    expect(execution.route.credential.id).toBe('cloud-identity');
    const events: GatewayEvent[] = [];
    for await (const event of execution.events) {
      events.push(event);
    }
    expect(events).toEqual([
      { type: 'response.started', id: 'chatcmpl-cloud' },
      { type: 'text.delta', text: 'hi' },
      { type: 'response.completed', finishReason: 'stop' },
    ]);
  });

  it('never spends an unadmitted subscription token while Cloud can still answer by identity', async() => {
    const fetchImpl = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      // The local subscription row contributes nothing: the forward carries the
      // caller's own Solid identity, exactly like any other Cloud forward.
      expect(new Headers(init?.headers).get('authorization')).toBe('Bearer solid-access-token');
      return jsonResponse({
        id: 'chatcmpl-cloud',
        object: 'chat.completion',
        choices: [{ message: { role: 'assistant', content: 'cloud-ok' }, finish_reason: 'stop' }],
      });
    });
    const subscription: StoredGatewayCredential = {
      ...localCredential(),
      id: 'legacy_openai_subscription',
      provider: 'openai',
      authMode: 'deviceCodeOAuth',
      models: ['gpt-5'],
      metadata: { offeringId: 'official-subscription' },
    };
    const service = serviceWithCloud(cloudClient(fetchImpl as unknown as typeof fetch), [subscription]);

    await expect(service.complete({
      auth: AUTH,
      protocol: 'chatCompletions',
      body: { model: 'gpt-5', messages: [{ role: 'user', content: 'hello' }] },
    })).resolves.toEqual(expect.objectContaining({
      choices: [expect.objectContaining({ message: expect.objectContaining({ content: 'cloud-ok' }) })],
    }));
    expect(fetchImpl).toHaveBeenCalledOnce();
    // Nothing in the forwarded request names the legacy offering or its token.
    const forwarded = fetchImpl.mock.calls[0]?.[1];
    expect(String(forwarded?.body)).not.toContain('official-subscription');
  });

  it('does not forward Chat when Cloud splice is not configured', async() => {
    const service = serviceWithCloud(undefined, []);

    await expect(service.complete({
      auth: AUTH,
      protocol: 'chatCompletions',
      body: CHAT_BODY,
    })).rejects.toMatchObject({ code: 'credential_unavailable', status: 403 });
  });

  it('does not forward DPoP identities to Cloud Chat', async() => {
    const fetchImpl = vi.fn(async() => jsonResponse({ data: [] })) as unknown as typeof fetch;
    const service = serviceWithCloud(cloudClient(fetchImpl), []);

    await expect(service.complete({
      auth: {
        type: 'solid',
        webId: WEB_ID,
        accessToken: 'dpop-token',
        tokenType: 'DPoP',
        dpopProof: 'proof',
        scopes: ['inference:write'],
      },
      protocol: 'chatCompletions',
      body: CHAT_BODY,
    })).rejects.toMatchObject({ code: 'credential_unavailable' });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('keeps the deployment-owned key out of log lines and upstream machine diagnostics', async() => {
    const secret = 'sk-deployment-SENTINEL-key';
    const log = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const fetchImpl = vi.fn(async() => {
      throw new TypeError(`fetch failed https://ai-gateway/v1/chat/completions?key=${secret}`);
    }) as unknown as typeof fetch;
    const client = new CloudGatewayModelsClient({
      cloudGatewayOrigin: 'http://ai-gateway',
      apiBaseUrl: 'http://ai-gateway/v1',
      deploymentOwned: true,
      authorize: () => `Bearer ${secret}`,
      fetch: fetchImpl,
    });
    await expect(client.completeJson({
      auth: AUTH,
      protocol: 'chatCompletions',
      body: CHAT_BODY,
    })).rejects.toMatchObject({ code: 'provider_error', status: 502, message: 'Cloud inference is unreachable' });
    expect(JSON.stringify(log.mock.calls)).not.toContain(secret);
    log.mockRestore();
  });

  it('never reflects a deployment-owned upstream authorization failure', async() => {
    const secret = 'sk-deployment-SENTINEL-key';
    const fetchImpl = vi.fn(async(_url: string | URL | Request, init?: RequestInit) => {
      expect(init?.redirect).toBe('error');
      return Response.json({
        error: { message: `Invalid proxy server token passed: ${secret}`, code: 'invalid_api_key', status: 401 },
      }, { status: 401 });
    }) as unknown as typeof fetch;
    const client = new CloudGatewayModelsClient({
      cloudGatewayOrigin: 'http://ai-gateway',
      apiBaseUrl: 'http://ai-gateway/v1',
      deploymentOwned: true,
      authorize: () => `Bearer ${secret}`,
      fetch: fetchImpl,
    });
    const error = await client.completeJson({
      auth: AUTH,
      protocol: 'chatCompletions',
      body: CHAT_BODY,
    }).catch((caught: unknown) => caught) as { message: string; status: number; code: string };
    expect(error.message).toBe('Deployment model inference failed');
    expect(error.status).toBe(401);
    expect(error.code).toBe('provider_error');
    expect(JSON.stringify(error)).not.toContain(secret);
  });

  describe('a deployment model that is briefly unavailable', () => {
    const unavailable = () => new Response(JSON.stringify({ error: { message: 'sk-SENTINEL busy' } }), { status: 503 });
    const answer = () => Response.json({ choices: [ { message: { content: 'ok' }, finish_reason: 'stop' } ] });
    const client = (replies: Array<() => Response>, options: Partial<CloudGatewayModelsClientOptions> = {}) => {
      const fetchImpl = vi.fn(async() => (replies.length > 1 ? replies.shift()! : replies[0])());
      return { fetchImpl, client: new CloudGatewayModelsClient({
        cloudGatewayOrigin: 'http://ai-gateway', deploymentOwned: true, authorize: () => 'Bearer sk-SENTINEL',
        unavailableRetryMs: [ 1, 1 ], fetch: fetchImpl as unknown as typeof fetch, ...options,
      }) };
    };
    const request = { auth: AUTH, protocol: 'chatCompletions' as const, body: CHAT_BODY };

    it('is asked again and answers', async() => {
      const busy = client([ unavailable, unavailable, answer ]);
      await expect(busy.client.completeJson(request)).resolves.toMatchObject({ choices: [ { finish_reason: 'stop' } ] });
      expect(busy.fetchImpl).toHaveBeenCalledTimes(3);
    });

    it('is asked again before a stream started, and never after', async() => {
      const stream = () => new Response([
        'data: {"id":"c","choices":[{"index":0,"delta":{"role":"assistant","content":"ok"}}]}',
        'data: {"id":"c","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}', 'data: [DONE]', '',
      ].join('\n\n'), { headers: { 'content-type': 'text/event-stream' } });
      const busy = client([ unavailable, stream ]);
      const events: GatewayEvent[] = [];
      for await (const event of busy.client.executeStream(request)) events.push(event);
      expect(events.filter(({ type }) => type === 'response.started')).toHaveLength(1);
      expect(events.at(-1)).toMatchObject({ type: 'response.completed' });
      expect(busy.fetchImpl).toHaveBeenCalledTimes(2);
    });

    it('fails without its text once every retry was used', async() => {
      const busy = client([ unavailable ]);
      const failure = await busy.client.completeJson(request).catch((error: unknown) => error) as Error;
      expect(failure).toMatchObject({ code: 'provider_error', status: 503, message: 'Deployment model inference failed' });
      expect(busy.fetchImpl).toHaveBeenCalledTimes(3);
    });

    it('stops waiting when the caller leaves', async() => {
      const caller = new AbortController();
      const busy = client([ unavailable ], { unavailableRetryMs: [ 60_000 ] });
      const asked = busy.client.completeJson({ ...request, signal: caller.signal });
      await vi.waitFor(() => expect(busy.fetchImpl).toHaveBeenCalledOnce());
      caller.abort(new Error('left'));
      await expect(asked).rejects.toThrow();
      expect(busy.fetchImpl).toHaveBeenCalledOnce();
    });

    it('is not asked again for any other failure, nor by a client that forwards the caller', async() => {
      for (const status of [ 400, 429, 500, 502 ]) {
        const failing = client([ () => new Response('{}', { status }) ]);
        await expect(failing.client.completeJson(request)).rejects.toMatchObject({ status });
        expect(failing.fetchImpl).toHaveBeenCalledOnce();
      }
      const forwarding = client([ unavailable ], { deploymentOwned: false });
      await expect(forwarding.client.completeJson(request)).rejects.toMatchObject({ status: 503 });
      expect(forwarding.fetchImpl).toHaveBeenCalledOnce();
    });
  });

  it('does not retain a deployment key in the inference failure cause', async() => {
    const secret = 'sk-network-SENTINEL';
    const fetchImpl = vi.fn(async() => {
      throw Object.assign(new TypeError(`connect failed for Bearer ${secret}`), { code: `ESOCKET_${secret}` });
    }) as unknown as typeof fetch;
    const client = new CloudGatewayModelsClient({
      cloudGatewayOrigin: 'http://ai-gateway',
      apiBaseUrl: 'http://ai-gateway/v1',
      deploymentOwned: true,
      authorize: () => `Bearer ${secret}`,
      fetch: fetchImpl,
    });
    const failure = await client.completeJson({
      auth: AUTH,
      protocol: 'chatCompletions',
      body: CHAT_BODY,
    }).catch((error: unknown) => error) as Error & { cause?: unknown };
    expect(failure.message).toBe('Cloud inference is unreachable');
    expect(failure.cause).toBeUndefined();
    expect(`${failure.stack}${String(failure.cause ?? '')}`).not.toContain(secret);
  });

  it('surfaces unreachable Cloud Chat as provider_error 502', async() => {
    const fetchImpl = vi.fn(async() => {
      throw new Error('ECONNREFUSED');
    }) as unknown as typeof fetch;
    const service = serviceWithCloud(cloudClient(fetchImpl), []);

    await expect(service.complete({
      auth: AUTH,
      protocol: 'chatCompletions',
      body: CHAT_BODY,
    })).rejects.toMatchObject({ code: 'provider_error', status: 502 });
  });

  it('keeps a usable local credential and never calls Cloud Chat', async() => {
    const fetchImpl = vi.fn(async() => {
      throw new Error('Cloud should not be called');
    }) as unknown as typeof fetch;
    const service = serviceWithCloud(cloudClient(fetchImpl));

    const result = await service.complete({
      auth: AUTH,
      protocol: 'chatCompletions',
      body: { model: 'deepseek-chat', messages: [{ role: 'user', content: 'hello' }] },
    });

    expect(result).toEqual(expect.objectContaining({
      choices: [expect.objectContaining({
        message: expect.objectContaining({ content: 'local' }),
      })],
    }));
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe('CloudGatewayModelsClient streaming liveness', () => {
  const WINDOW_MS = 1_000;
  const SECRET = 'sk-deployment-liveness-SENTINEL';

  function livenessClient(
    fetchImpl: typeof fetch,
    overrides: Partial<CloudGatewayModelsClientOptions> = {},
  ): CloudGatewayModelsClient {
    return new CloudGatewayModelsClient({
      cloudGatewayOrigin: 'https://id.undefineds.co/',
      fetch: fetchImpl,
      inferenceTimeoutMs: WINDOW_MS,
      ...overrides,
    });
  }

  function deploymentClient(fetchImpl: typeof fetch): CloudGatewayModelsClient {
    return livenessClient(fetchImpl, {
      cloudGatewayOrigin: 'http://ai-gateway',
      apiBaseUrl: 'http://ai-gateway/v1',
      deploymentOwned: true,
      authorize: () => `Bearer ${SECRET}`,
    });
  }

  function controlledFetch(target: { stream?: ControlledSse }, status = 200): typeof fetch {
    return (async(_url: string | URL | Request, init?: RequestInit) => {
      const stream = controlledSse(init?.signal ?? undefined, status);
      target.stream = stream;
      return stream.response;
    }) as typeof fetch;
  }

  async function consume(events: AsyncIterable<GatewayEvent>): Promise<GatewayEvent[]> {
    const collected: GatewayEvent[] = [];
    for await (const event of events) {
      collected.push(event);
    }
    return collected;
  }

  it('keeps a forwarded stream alive past the configured window while content keeps arriving', async() => {
    vi.useFakeTimers();
    const target: { stream?: ControlledSse } = {};
    const fetchImpl = vi.fn(controlledFetch(target));
    const client = livenessClient(fetchImpl as unknown as typeof fetch);

    const iterator = client.executeStream({
      auth: AUTH,
      protocol: 'chatCompletions',
      body: { ...CHAT_BODY, stream: true },
    })[Symbol.asyncIterator]();

    const started = iterator.next();
    await vi.advanceTimersByTimeAsync(0);
    target.stream!.write(sseFrame({
      id: 'chatcmpl-live',
      choices: [{ index: 0, delta: { role: 'assistant' } }],
    }));
    expect(await started).toMatchObject({ value: { type: 'response.started', id: 'chatcmpl-live' } });

    // 3 × 900 ms = 2.7 s total, well past the 1 s window, but every gap is inside it.
    for (const text of ['a', 'b', 'c']) {
      await vi.advanceTimersByTimeAsync(900);
      target.stream!.write(sseFrame({
        id: 'chatcmpl-live',
        choices: [{ index: 0, delta: { content: text } }],
      }));
      expect(await iterator.next()).toMatchObject({ value: { type: 'text.delta', text } });
    }

    target.stream!.write('data: [DONE]\n\n');
    expect(await iterator.next()).toMatchObject({
      value: { type: 'response.completed', finishReason: 'stop' },
    });
    expect(await iterator.next()).toEqual({ done: true, value: undefined });
    expect(fetchImpl).toHaveBeenCalledOnce();
  });

  it('times out when only SSE comments and keepalive frames arrive', async() => {
    vi.useFakeTimers();
    const target: { stream?: ControlledSse } = {};
    const client = livenessClient(vi.fn(controlledFetch(target)) as unknown as typeof fetch);

    const iterator = client.executeStream({
      auth: AUTH,
      protocol: 'chatCompletions',
      body: { ...CHAT_BODY, stream: true },
    })[Symbol.asyncIterator]();
    const first = rejection(iterator.next());
    await vi.advanceTimersByTimeAsync(0);

    target.stream!.write(': keepalive\n\n');
    await vi.advanceTimersByTimeAsync(900);
    target.stream!.write(': still here\n\n');
    await vi.advanceTimersByTimeAsync(100);

    const failure = await first;
    expect(failure).toMatchObject({
      code: 'provider_error',
      status: 504,
      message: 'Cloud stream timed out waiting for upstream activity',
    });
  });

  it('does not let a protocol-start frame renew the first-event window', async() => {
    vi.useFakeTimers();
    const target: { stream?: ControlledSse } = {};
    const client = livenessClient(vi.fn(controlledFetch(target)) as unknown as typeof fetch);

    const iterator = client.executeStream({
      auth: AUTH,
      protocol: 'chatCompletions',
      body: { ...CHAT_BODY, stream: true },
    })[Symbol.asyncIterator]();

    const started = iterator.next();
    await vi.advanceTimersByTimeAsync(0);
    target.stream!.write(sseFrame({
      id: 'chatcmpl-no-output',
      choices: [{ index: 0, delta: { role: 'assistant' } }],
    }));
    expect(await started).toMatchObject({ value: { type: 'response.started' } });

    const next = rejection(iterator.next());
    await vi.advanceTimersByTimeAsync(900);
    target.stream!.write(': keepalive\n\n');
    await vi.advanceTimersByTimeAsync(100);

    expect(await next).toMatchObject({ code: 'provider_error', status: 504 });
  });

  it('times out before response headers when the upstream never answers', async() => {
    vi.useFakeTimers();
    const fetchImpl = vi.fn((_url: string | URL | Request, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        const signal = init?.signal;
        const abort = (): void => reject(signal?.reason ?? new Error('aborted'));
        if (signal?.aborted) abort();
        else signal?.addEventListener('abort', abort, { once: true });
      })) as unknown as typeof fetch;
    const client = livenessClient(fetchImpl);

    const pending = rejection(consume(client.executeStream({
      auth: AUTH,
      protocol: 'chatCompletions',
      body: { ...CHAT_BODY, stream: true },
    })));
    await vi.advanceTimersByTimeAsync(WINDOW_MS);

    expect(await pending).toMatchObject({
      code: 'provider_error',
      status: 502,
      message: 'Cloud inference is unreachable',
    });
  });

  it('times out on inactivity after real progress and ignores comments in the gap', async() => {
    vi.useFakeTimers();
    const target: { stream?: ControlledSse } = {};
    const client = livenessClient(vi.fn(controlledFetch(target)) as unknown as typeof fetch);

    const iterator = client.executeStream({
      auth: AUTH,
      protocol: 'chatCompletions',
      body: { ...CHAT_BODY, stream: true },
    })[Symbol.asyncIterator]();

    const started = iterator.next();
    await vi.advanceTimersByTimeAsync(0);
    target.stream!.write(sseFrame({
      id: 'chatcmpl-stall',
      choices: [{ index: 0, delta: { role: 'assistant' } }],
    }));
    await started;

    const text = iterator.next();
    await vi.advanceTimersByTimeAsync(900);
    target.stream!.write(sseFrame({
      id: 'chatcmpl-stall',
      choices: [{ index: 0, delta: { content: 'first' } }],
    }));
    expect(await text).toMatchObject({ value: { type: 'text.delta', text: 'first' } });

    const next = rejection(iterator.next());
    await vi.advanceTimersByTimeAsync(900);
    target.stream!.write(': keepalive\n\n');
    await vi.advanceTimersByTimeAsync(100);

    expect(await next).toMatchObject({ code: 'provider_error', status: 504 });
  });

  it('shares the liveness window with a deployment-owned Responses transcript', async() => {
    vi.useFakeTimers();
    const target: { stream?: ControlledSse } = {};
    const client = deploymentClient(vi.fn(controlledFetch(target)) as unknown as typeof fetch);

    const iterator = client.executeStream({
      auth: AUTH,
      protocol: 'responses',
      body: { model: 'linx', input: 'hi', stream: true },
    })[Symbol.asyncIterator]();

    const started = iterator.next();
    await vi.advanceTimersByTimeAsync(0);
    target.stream!.write(sseFrame({
      type: 'response.created',
      response: { id: 'resp_live' },
    }));
    expect(await started).toMatchObject({ value: { type: 'response.started', id: 'resp_live' } });

    const frames: Array<{ payload: Record<string, unknown>; event: GatewayEvent }> = [
      {
        payload: { type: 'response.reasoning_summary_text.delta', delta: 'think' },
        event: { type: 'reasoning.delta', text: 'think' },
      },
      {
        payload: { type: 'response.output_text.delta', delta: 'answer' },
        event: { type: 'text.delta', text: 'answer' },
      },
      {
        payload: {
          type: 'response.output_item.added',
          item: { type: 'function_call', id: 'item_1', call_id: 'call_1', name: 'lookup' },
        },
        event: { type: 'tool.started', callId: 'call_1', name: 'lookup' },
      },
      {
        payload: { type: 'response.function_call_arguments.delta', item_id: 'item_1', delta: '{"q":"xpod"}' },
        event: { type: 'tool.arguments.delta', callId: 'call_1', delta: '{"q":"xpod"}' },
      },
      {
        payload: { type: 'response.output_item.done', item: { type: 'function_call', call_id: 'call_1', id: 'item_1' } },
        event: { type: 'tool.completed', callId: 'call_1' },
      },
    ];
    for (const frame of frames) {
      await vi.advanceTimersByTimeAsync(900);
      target.stream!.write(sseFrame(frame.payload));
      expect(await iterator.next()).toMatchObject({ value: frame.event });
    }

    await vi.advanceTimersByTimeAsync(900);
    target.stream!.write(sseFrame({ type: 'response.completed', response: { status: 'completed' } }));
    expect(await iterator.next()).toMatchObject({
      value: { type: 'response.completed', finishReason: 'completed' },
    });
    expect(await iterator.next()).toEqual({ done: true, value: undefined });
    // 6 × 900 ms is far beyond the 1 s window; parsed business activity is what kept it open.
    for (const event of frames) expect(JSON.stringify(event)).not.toContain(SECRET);
  });

  it('keeps a deployment-owned failure opaque when only comments arrive', async() => {
    vi.useFakeTimers();
    const target: { stream?: ControlledSse } = {};
    const log = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const client = deploymentClient(vi.fn(controlledFetch(target)) as unknown as typeof fetch);

    const iterator = client.executeStream({
      auth: AUTH,
      protocol: 'responses',
      body: { model: 'linx', input: 'hi', stream: true },
    })[Symbol.asyncIterator]();
    const first = rejection(iterator.next());
    await vi.advanceTimersByTimeAsync(0);
    target.stream!.write(': deployment keepalive\n\n');
    await vi.advanceTimersByTimeAsync(WINDOW_MS);

    const failure = await first;
    expect(failure).toMatchObject({
      code: 'provider_error',
      status: 504,
      message: 'Deployment model stream failed',
    });
    expect(JSON.stringify(failure)).not.toContain(SECRET);
    expect(JSON.stringify(log.mock.calls)).not.toContain(SECRET);
  });

  it('preserves caller cancellation on the deployment-owned path instead of an opaque upstream error', async() => {
    const target: { stream?: ControlledSse } = {};
    const client = deploymentClient(vi.fn(controlledFetch(target)) as unknown as typeof fetch);
    const controller = new AbortController();

    const iterator = client.executeStream({
      auth: AUTH,
      protocol: 'responses',
      body: { model: 'linx', input: 'hi', stream: true },
      signal: controller.signal,
    })[Symbol.asyncIterator]();

    const started = iterator.next();
    await vi.waitFor(() => expect(target.stream).toBeDefined());
    target.stream!.write(sseFrame({ type: 'response.created', response: { id: 'resp_abort' } }));
    await started;

    const next = iterator.next();
    controller.abort();
    const failure = await rejection(next);
    expect(failure).toBe(controller.signal.reason);
    expect((failure as Error).name).toBe('AbortError');
  });

  it('cleans timers and cancels the upstream body when the iterator is returned early', async() => {
    vi.useFakeTimers();
    const target: { stream?: ControlledSse } = {};
    const client = livenessClient(vi.fn(controlledFetch(target)) as unknown as typeof fetch);
    const controller = new AbortController();

    const iterator = client.executeStream({
      auth: AUTH,
      protocol: 'chatCompletions',
      body: { ...CHAT_BODY, stream: true },
      signal: controller.signal,
    })[Symbol.asyncIterator]();

    const started = iterator.next();
    await vi.advanceTimersByTimeAsync(0);
    target.stream!.write(sseFrame({
      id: 'chatcmpl-return',
      choices: [{ index: 0, delta: { role: 'assistant' } }],
    }));
    await started;

    await iterator.return?.();
    expect(target.stream!.cancelReasons.length).toBeGreaterThan(0);
    // The liveness timer and the caller-abort listener are both gone.
    expect(vi.getTimerCount()).toBe(0);
    controller.abort();
    await vi.advanceTimersByTimeAsync(WINDOW_MS);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('CloudGatewayModelsClient protocol parity', () => {
  const SECRET = 'sk-deployment-parity-SENTINEL';

  function sseResponse(transcript: Array<Record<string, unknown> | string>, init: ResponseInit = {}): Response {
    const body = transcript.map((item) => typeof item === 'string'
      ? item
      : `data: ${JSON.stringify(item)}\n\n`).join('');
    return new Response(body, {
      ...init,
      headers: { 'content-type': 'text/event-stream', ...(init.headers ?? {}) },
    });
  }

  function forwarded(fetchImpl: typeof fetch): CloudGatewayModelsClient {
    return new CloudGatewayModelsClient({
      cloudGatewayOrigin: 'https://id.undefineds.co/',
      fetch: fetchImpl,
      inferenceTimeoutMs: 5_000,
    });
  }

  function deployment(fetchImpl: typeof fetch): CloudGatewayModelsClient {
    return new CloudGatewayModelsClient({
      cloudGatewayOrigin: 'http://ai-gateway',
      apiBaseUrl: 'http://ai-gateway/v1',
      deploymentOwned: true,
      fetch: fetchImpl,
      inferenceTimeoutMs: 5_000,
      authorize: () => `Bearer ${SECRET}`,
    });
  }

  const chatTranscript = [
    {
      id: 'chatcmpl-full',
      choices: [{
        index: 0,
        finish_reason: null,
        delta: {
          role: 'assistant',
          reasoning_content: 'needs a lookup',
          tool_calls: [{
            index: 0,
            id: 'call_full',
            type: 'function',
            function: { name: 'lookup', arguments: '{"q":"' },
          }],
        },
      }],
    },
    {
      id: 'chatcmpl-full',
      choices: [{
        index: 0,
        finish_reason: 'tool_calls',
        delta: { tool_calls: [{ index: 0, function: { arguments: 'xpod"}' } }] },
      }],
    },
    // Standard OpenAI ordering: the finish chunk, then a usage-only chunk, then [DONE].
    { id: 'chatcmpl-full', choices: [], usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 } },
    'data: [DONE]\n\n',
  ];

  it('decodes the full forwarded identity Chat transcript, keeping usage before completion', async() => {
    const client = forwarded(vi.fn(async() => sseResponse(chatTranscript, { status: 200 })) as unknown as typeof fetch);
    const events = await (async() => {
      const collected: GatewayEvent[] = [];
      for await (const event of client.executeStream({
        auth: AUTH, protocol: 'chatCompletions', body: { ...CHAT_BODY, stream: true },
      })) collected.push(event);
      return collected;
    })();

    expect(events).toEqual([
      { type: 'response.started', id: 'chatcmpl-full' },
      { type: 'reasoning.delta', text: 'needs a lookup' },
      { type: 'tool.started', callId: 'call_full', name: 'lookup' },
      { type: 'tool.arguments.delta', callId: 'call_full', delta: '{"q":"' },
      { type: 'tool.arguments.delta', callId: 'call_full', delta: 'xpod"}' },
      { type: 'tool.completed', callId: 'call_full' },
      { type: 'usage', usage: { inputTokens: 3, outputTokens: 2, totalTokens: 5 } },
      { type: 'response.completed', finishReason: 'tool_calls' },
    ]);
  });

  it('keeps trailing usage when a deployment-owned Chat stream ends with a usage-only chunk', async() => {
    const client = deployment(vi.fn(async() => sseResponse(chatTranscript, { status: 200 })) as unknown as typeof fetch);
    const events = await (async() => {
      const collected: GatewayEvent[] = [];
      for await (const event of client.executeStream({
        auth: AUTH, protocol: 'chatCompletions', body: { ...CHAT_BODY, stream: true },
      })) collected.push(event);
      return collected;
    })();

    const kinds = events.map((event) => event.type);
    expect(kinds.indexOf('usage')).toBeGreaterThanOrEqual(0);
    expect(kinds.indexOf('usage')).toBeLessThan(kinds.indexOf('response.completed'));
    expect(events.at(-1)).toEqual({ type: 'response.completed', finishReason: 'tool_calls' });
    expect(events.filter((event) => event.type === 'response.completed')).toHaveLength(1);
    expect(JSON.stringify(events)).not.toContain(SECRET);
  });

  it('decodes forwarded identity Responses and Messages transcripts instead of synthesizing output', async() => {
    const responses = forwarded(vi.fn(async() => sseResponse([
      { type: 'response.created', response: { id: 'resp_forwarded' } },
      { type: 'response.output_text.delta', delta: 'forwarded ' },
      { type: 'response.output_text.delta', delta: 'answer' },
      {
        type: 'response.completed',
        response: { status: 'completed', usage: { input_tokens: 3, output_tokens: 2, total_tokens: 5 } },
      },
    ], { status: 200 })) as unknown as typeof fetch);
    const responseEvents: GatewayEvent[] = [];
    for await (const event of responses.executeStream({
      auth: AUTH, protocol: 'responses', body: { model: 'kimi-k2', input: 'hi' },
    })) responseEvents.push(event);
    expect(responseEvents).toEqual([
      { type: 'response.started', id: 'resp_forwarded' },
      { type: 'text.delta', text: 'forwarded ' },
      { type: 'text.delta', text: 'answer' },
      { type: 'usage', usage: { inputTokens: 3, outputTokens: 2, totalTokens: 5 } },
      { type: 'response.completed', finishReason: 'completed' },
    ]);

    const messages = forwarded(vi.fn(async() => sseResponse([
      { type: 'message_start', message: { id: 'msg_forwarded', role: 'assistant' } },
      { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'hmm' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'message answer' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'sig' } },
      { type: 'content_block_stop', index: 0 },
      { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 4 } },
      { type: 'message_stop' },
    ], { status: 200 })) as unknown as typeof fetch);
    const messageEvents: GatewayEvent[] = [];
    for await (const event of messages.executeStream({
      auth: AUTH, protocol: 'anthropic', body: { model: 'kimi-k2', messages: [] },
    })) messageEvents.push(event);
    expect(messageEvents).toEqual([
      { type: 'response.started', id: 'msg_forwarded' },
      { type: 'reasoning.delta', text: 'hmm' },
      { type: 'text.delta', text: 'message answer' },
      { type: 'reasoning.signature', provider: 'anthropic', signature: 'sig' },
      { type: 'usage', usage: { outputTokens: 4 } },
      { type: 'response.completed', finishReason: 'end_turn' },
    ]);
  });

  it('reports an early EOF after real Chat output as truncation instead of success', async() => {
    const client = forwarded(vi.fn(async() => sseResponse([{
      id: 'chatcmpl-cut',
      choices: [{ index: 0, delta: { role: 'assistant', content: 'partial' } }],
    }], { status: 200 })) as unknown as typeof fetch);
    const observed: GatewayEvent[] = [];
    const failure = await (async() => {
      try {
        for await (const event of client.executeStream({ auth: AUTH, protocol: 'chatCompletions', body: CHAT_BODY })) {
          observed.push(event);
        }
        return undefined;
      } catch (error) {
        return error as { code?: string; status?: number; message?: string };
      }
    })();
    expect(observed.map((event) => event.type)).toEqual(['response.started', 'text.delta']);
    expect(failure).toMatchObject({ code: 'provider_error', status: 502, message: 'Cloud stream ended before completion' });
  });

  it('keeps deployment-owned truncation opaque', async() => {
    const client = deployment(vi.fn(async() => sseResponse([{
      type: 'response.created', response: { id: 'resp_cut' },
    }, {
      type: 'response.output_text.delta', delta: 'partial deployment',
    }], { status: 200 })) as unknown as typeof fetch);
    const failure = await (async() => {
      try {
        for await (const _event of client.executeStream({
          auth: AUTH, protocol: 'responses', body: { model: 'linx', input: 'hi' },
        })) { /* consume */ }
        return undefined;
      } catch (error) {
        return error as { code?: string; status?: number; message?: string };
      }
    })();
    expect(failure).toMatchObject({ code: 'provider_error', status: 502, message: 'Deployment model stream failed' });
  });

  it('completes a Chat stream that has [DONE] but no finish-reason chunk', async() => {
    const client = forwarded(vi.fn(async() => sseResponse([
      { id: 'chatcmpl-done-only', choices: [{ delta: { role: 'assistant', content: 'x' } }] },
      'data: [DONE]\n\n',
    ], { status: 200 })) as unknown as typeof fetch);
    const events: GatewayEvent[] = [];
    for await (const event of client.executeStream({ auth: AUTH, protocol: 'chatCompletions', body: CHAT_BODY })) {
      events.push(event);
    }
    expect(events.at(-1)).toEqual({ type: 'response.completed', finishReason: 'stop' });
  });

  it.each([false, true])('preserves a valid upstream Retry-After as normalized details (deployment=%s)', async(deploymentOwned) => {
    const fetchImpl = vi.fn(async() => Response.json(
      { error: { code: 'provider_error', message: 'fixture opaque upstream body' } },
      { status: 429, headers: { 'retry-after': '37' } },
    )) as unknown as typeof fetch;
    const client = deploymentOwned ? deployment(fetchImpl) : forwarded(fetchImpl);

    const streaming = await (async() => {
      try {
        for await (const _event of client.executeStream({ auth: AUTH, protocol: 'chatCompletions', body: CHAT_BODY })) {
          // An error response yields no events.
        }
        return undefined;
      } catch (error) {
        return error as { status?: number; details?: Record<string, unknown>; message?: string };
      }
    })();
    expect(streaming).toMatchObject({ status: 429, details: { retryAfter: '37' } });
    // Forwarded identity keeps the upstream prose; deployment-owned stays opaque.
    expect(streaming!.message?.includes('fixture opaque upstream body')).toBe(!deploymentOwned);

    const json = await client.completeJson({ auth: AUTH, protocol: 'chatCompletions', body: CHAT_BODY })
      .catch((error: unknown) => error) as { status?: number; details?: Record<string, unknown> };
    expect(json).toMatchObject({ status: 429, details: { retryAfter: '37' } });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('drops an unparseable Retry-After instead of reflecting arbitrary bytes', async() => {
    const fetchImpl = vi.fn(async() => Response.json(
      { error: { code: 'provider_error', message: 'rate limited' } },
      { status: 429, headers: { 'retry-after': `${SECRET} arbitrary text` } },
    )) as unknown as typeof fetch;
    const client = forwarded(fetchImpl);
    const failure = await client.completeJson({ auth: AUTH, protocol: 'chatCompletions', body: CHAT_BODY })
      .catch((error: unknown) => error) as { details?: Record<string, unknown> };
    expect(failure.details?.retryAfter).toBeUndefined();
    expect(JSON.stringify(failure)).not.toContain(SECRET);
  });
});
