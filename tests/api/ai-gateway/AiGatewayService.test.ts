import { describe, expect, it, vi, type Mock } from 'vitest';

import { AiGatewayService, type GatewayCredentialStore, type StoredGatewayCredential } from '../../../src/api/ai-gateway/AiGatewayService';
import type { CredentialVault } from '../../../src/api/ai-gateway/credentials/CredentialVault';
import type { EncryptedCredentialSecret } from '../../../src/api/ai-gateway/credentials/KeyWrapper';
import { GatewayProtocolError } from '../../../src/api/ai-gateway/errors';
import { createDefaultProviderRegistry } from '../../../src/api/ai-gateway/providers/ProviderRegistry';
import { ProviderRuntimeRegistry } from '../../../src/api/ai-gateway/providers/ProviderRuntimeRegistry';
import { piResponseError } from '../../../src/api/ai-gateway/providers/PiRuntimeSupport';
import type { ProviderRuntimeExecuteInput } from '../../../src/api/ai-gateway/providers/ProviderRuntimeAdapter';
import type { GatewayEvent } from '../../../src/api/ai-gateway/types';
import { InMemorySessionAffinityStore } from '../../../src/api/ai-gateway/routing/InMemorySessionAffinityStore';
import { ModelRouter } from '../../../src/api/ai-gateway/routing/ModelRouter';
import type { WorkloadAdmission } from '../../../src/api/ai-gateway/routing/WorkloadAdmission';
import { ProviderHttpTransport } from '../../../src/api/service/provider-http-transport';
import type { AuthContext } from '../../../src/api/auth/AuthContext';
import { VectorService } from '../../../src/api/service/VectorService';

const WEB_ID = 'https://id.example/alice/profile/card#me';
const AUTH: AuthContext = {
  type: 'solid',
  webId: WEB_ID,
  viaGatewayApiKey: true,
  scopes: ['models:read', 'inference:write'],
};

function encrypted(id: string, provider = 'openai'): EncryptedCredentialSecret {
  return {
    algorithm: 'AES-256-GCM',
    aadPurpose: 'test',
    aadVersion: 'v1',
    ciphertext: 'ciphertext',
    nonce: 'nonce',
    webId: WEB_ID,
    credentialIri: `https://pod.example/settings/credentials.ttl#${id}`,
    provider,
    dekWrapAlgorithm: 'test',
    keyId: 'test',
    wrappedDek: 'wrapped',
  };
}

function credential(input: Partial<StoredGatewayCredential> & {
  id: string;
  provider: string;
  models?: string[];
}): StoredGatewayCredential {
  return {
    id: input.id,
    credentialIri: input.credentialIri ?? `https://pod.example/settings/credentials.ttl#${input.id}`,
    provider: input.provider,
    authMode: input.authMode ?? 'apiKey',
    enabled: input.enabled ?? true,
    priority: input.priority ?? 100,
    models: input.models,
    defaultModel: input.defaultModel,
    health: input.health ?? 'healthy',
    quota: input.quota ?? { status: 'available' },
    cooldownUntil: input.cooldownUntil,
    customModels: input.customModels,
    metadata: input.metadata,
    encryptedSecret: input.encryptedSecret ?? encrypted(input.id, input.provider),
    version: input.version,
    expiresAt: input.expiresAt,
    runtimeCredential: input.runtimeCredential,
  };
}

function serviceWith(
  credentials: StoredGatewayCredential[],
  now = new Date('2026-07-23T00:00:00.000Z'),
  options: {
    usageRecorder?: (input: {
      webId: string;
      provider: string;
      model: string;
      inputTokens: number;
      outputTokens: number;
      totalTokens: number;
    }) => Promise<void>;
    renewCredential?: GatewayCredentialStore['renewCredential'];
    vaultOpen?: CredentialVault['open'];
    execute?: (input: ProviderRuntimeExecuteInput) => AsyncIterable<GatewayEvent>;
    workloadAdmission?: WorkloadAdmission;
  } = {},
): {
  service: AiGatewayService;
  store: GatewayCredentialStore;
  vault: CredentialVault;
  execute: Mock;
} {
  const registry = createDefaultProviderRegistry();
  const store: GatewayCredentialStore = {
    listCredentials: vi.fn(async() => credentials),
    recordSuccess: vi.fn(async() => {}),
    recordFailure: vi.fn(async() => {}),
    ...(options.renewCredential ? { renewCredential: options.renewCredential } : {}),
  };
  const vault: CredentialVault = {
    seal: vi.fn(),
    rewrap: vi.fn(),
    open: options.vaultOpen ?? vi.fn(async(_principal, credentialIri) => ({
      apiKey: credentialIri.includes('backup') ? 'sk-backup' : 'sk-primary',
    })),
  };
  const execute = options.execute
    ? vi.fn((input: ProviderRuntimeExecuteInput) => options.execute!(input))
    : vi.fn(async function* () {
        yield { type: 'response.started', id: 'resp_1' };
        yield { type: 'text.delta', text: 'ok' };
        if (options.usageRecorder) {
          yield { type: 'usage', usage: { inputTokens: 7, outputTokens: 3, totalTokens: 10 } };
        }
        yield { type: 'response.completed', finishReason: 'stop' };
      });
  const runtimes = {
    get: vi.fn(() => ({ execute })),
  } as unknown as ProviderRuntimeRegistry;

  return {
    store,
    vault,
    execute,
    service: new AiGatewayService({
      deployment: 'cloud',
      registry,
      router: new ModelRouter({
        registry,
        affinityStore: new InMemorySessionAffinityStore({ secret: '0123456789abcdef0123456789abcdef' }),
        credentials: store.listCredentials,
        now: () => now,
      }),
      credentials: store,
      workloadAdmission: options.workloadAdmission,
      vault,
      runtimes,
      now: () => now,
      usageRecorder: options.usageRecorder,
    }),
  };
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

function kimiSse(): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream({
    start(controller) {
      controller.enqueue(encoder.encode('data: {"id":"chatcmpl_kimi","choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\n'));
      controller.enqueue(encoder.encode('data: [DONE]\n\n'));
      controller.close();
    },
  });
}

describe('AiGatewayService provider extensions', () => {
  function makeGateway(registry: ReturnType<typeof createDefaultProviderRegistry>, runtimes: ProviderRuntimeRegistry, provider: string) {
    const credentials = { listCredentials: async () => [credential({
      id: 'fixture-provider-key', provider, models: ['fixture-model'],
    })] };
    return new AiGatewayService({
      deployment: 'cloud',
      registry,
      router: new ModelRouter({
        registry,
        affinityStore: new InMemorySessionAffinityStore({ secret: '0123456789abcdef0123456789abcdef' }),
        credentials: credentials.listCredentials,
      }),
      credentials,
      vault: {
        seal: vi.fn(), rewrap: vi.fn(),
        open: vi.fn(async () => ({ apiKey: 'fixture-only-secret' })),
      },
      runtimes,
    });
  }

  it('lists and runs a new compatible provider from a runtime descriptor', async () => {
    const registry = createDefaultProviderRegistry();
    const provider = 'fixture-compatible';
    const baseUrl = 'https://fixture-compatible.example/v1';
    const defaults = registry.requireProvider('openai');
    registry.register({
      id: provider, label: 'Fixture Compatible', runtimeProtocol: 'openai-compatible',
      authModes: ['apiKey'], protocols: ['chatCompletions'], defaultBaseUrl: baseUrl,
      safeBaseUrls: [baseUrl], capabilities: defaults.capabilities, models: [{ id: 'fixture-model' }],
    });
    const upstream = vi.fn(async (_url: RequestInfo | URL, _init?: RequestInit) => new Response(jsonSse([
      { id: 'fixture-response', choices: [{ delta: { role: 'assistant', content: 'compatible fixture' }, finish_reason: 'stop' }] },
    ]), { headers: { 'content-type': 'text/event-stream' } }));
    const runtimes = new ProviderRuntimeRegistry({
      registry,
      transport: new ProviderHttpTransport({
        fetch: upstream as typeof fetch,
        resolver: async () => [{ address: '93.184.216.34', family: 4 }],
      }),
    });
    const service = makeGateway(registry, runtimes, provider);

    await expect(service.listModels(AUTH)).resolves.toContainEqual(expect.objectContaining({
      id: 'fixture-model', owned_by: provider,
    }));
    await expect(service.complete({
      auth: AUTH, protocol: 'chatCompletions',
      body: { model: 'fixture-model', messages: [{ role: 'user', content: 'hello' }] },
    })).resolves.toMatchObject({
      choices: [{ message: { content: 'compatible fixture' }, finish_reason: 'stop' }],
    });
    expect(upstream).toHaveBeenCalledTimes(1);
    expect(String(upstream.mock.calls[0][0])).toBe(`${baseUrl}/chat/completions`);
    expect(JSON.parse(String(upstream.mock.calls[0][1]?.body))).toMatchObject({ model: 'fixture-model' });
  });

  it('routes a declared provider through an explicitly registered special adapter', async () => {
    const registry = createDefaultProviderRegistry();
    const provider = 'fixture-special';
    const baseUrl = 'https://fixture-special.example/v1';
    registry.register({
      id: provider, label: 'Fixture Special', authModes: ['apiKey'],
      protocols: ['chatCompletions'], defaultBaseUrl: baseUrl, safeBaseUrls: [baseUrl],
      capabilities: registry.requireProvider('openai').capabilities, models: [{ id: 'fixture-model' }],
    });
    const execute = vi.fn(async function* (_input: ProviderRuntimeExecuteInput): AsyncIterable<GatewayEvent> {
      yield { type: 'response.started', id: 'special-fixture-response' };
      yield { type: 'text.delta', text: 'special fixture' };
      yield { type: 'response.completed', finishReason: 'stop' };
    });
    const runtimes = new ProviderRuntimeRegistry({ registry, additionalAdapters: [{ provider, execute }] });
    const service = makeGateway(registry, runtimes, provider);

    await expect(service.listModels(AUTH)).resolves.toContainEqual(expect.objectContaining({
      id: 'fixture-model', owned_by: provider,
    }));
    await expect(service.complete({
      auth: AUTH, protocol: 'chatCompletions',
      body: { model: 'fixture-model', messages: [{ role: 'user', content: 'hello' }] },
    })).resolves.toMatchObject({
      choices: [{ message: { content: 'special fixture' }, finish_reason: 'stop' }],
    });
    expect(execute).toHaveBeenCalledTimes(1);
    expect(execute).toHaveBeenCalledWith(expect.objectContaining({
      apiKey: 'fixture-only-secret', request: expect.objectContaining({ model: 'fixture-model' }),
    }));
  });

  it.each([
    ['missing-fixture', 'Missing provider descriptor for runtime adapter: missing-fixture'],
    ['openai', 'Duplicate provider runtime adapter: openai'],
  ])('rejects an invalid extra runtime adapter for %s', (provider, expectedError) => {
    const registry = createDefaultProviderRegistry();
    const execute = vi.fn();
    expect(() => new ProviderRuntimeRegistry({
      registry, additionalAdapters: [{ provider, execute }],
    })).toThrow(expectedError);
    expect(execute).not.toHaveBeenCalled();
  });
});

describe('AiGatewayService', () => {
  it('preempts an index request on the same connection before starting interactive inference', async () => {
    const row = credential({ id: 'same-account', provider: 'openai', models: ['gpt-5'] });
    const workloadAdmission = new InMemorySessionAffinityStore({ secret: '0123456789abcdef0123456789abcdef' }).workloadAdmission;
    const order: string[] = [];
    const fixture = serviceWith([row], undefined, {
      workloadAdmission,
      execute: async function* () {
        order.push('interactive-start');
        yield { type: 'response.started', id: 'fixture' };
        yield { type: 'text.delta', text: 'ok' };
        yield { type: 'response.completed', finishReason: 'stop' };
      },
    });
    let announceIndex!: () => void;
    const indexStarted = new Promise<void>((resolve) => { announceIndex = resolve; });
    const index = fixture.service.runIndexRequest(WEB_ID, {
      provider: 'openai', model: 'text-embedding-3-small', credentialId: row.id, credentialIri: row.credentialIri,
    }, async (signal) => {
      announceIndex();
      await new Promise((_, reject) => signal.addEventListener('abort', () => {
        order.push('index-cancelled');
        reject(signal.reason);
      }, { once: true }));
    });
    await indexStarted;
    await fixture.service.complete({
      auth: AUTH, protocol: 'chatCompletions',
      body: { model: 'gpt-5', messages: [{ role: 'user', content: 'hi' }] },
    });
    await expect(index).resolves.toBeUndefined();
    expect(order).toEqual(['index-cancelled', 'interactive-start']);
    expect(fixture.store.recordFailure).not.toHaveBeenCalled();
  });

  it('uses the same reservation for the standalone vector service and its selected Pod connection', async () => {
    const model = 'text-embedding-3-small';
    const row = credential({ id: 'vector-account', provider: 'openai', models: [model] });
    const chat = credential({ id: 'chat-account', provider: 'openai', models: ['gpt-5'], priority: 1 });
    const workloadAdmission = new InMemorySessionAffinityStore({ secret: '0123456789abcdef0123456789abcdef' }).workloadAdmission;
    const { service, vault } = serviceWith([chat, row], undefined, { workloadAdmission });
    const binding = {
      provider: 'openai', model, credentialId: row.id, credentialIri: row.credentialIri,
    };
    const embeddingService = {
      embed: vi.fn(),
      embedBatch: vi.fn(async () => {
        await expect(service.runIndexRequest(WEB_ID, binding, async () => 'index')).resolves.toBeUndefined();
        return [[0.3, 0.6]];
      }),
    };
    const vector = new VectorService({
      embeddingService, cssBaseUrl: 'https://pod.example', gateway: service,
    });
    await expect(vector.embedBatch(['fixture'], binding.model, AUTH)).resolves.toEqual([[0.3, 0.6]]);
    expect(embeddingService.embedBatch).toHaveBeenNthCalledWith(
      1, ['fixture'], expect.objectContaining({ provider: 'openai' }), binding.model,
      { abortSignal: expect.any(AbortSignal), maxRetries: 0 },
    );
    await expect(vector.embed('fixture', `openai/${model}`, AUTH)).resolves.toEqual([0.3, 0.6]);
    expect(embeddingService.embedBatch).toHaveBeenNthCalledWith(
      2, ['fixture'], expect.objectContaining({ provider: 'openai' }), model,
      { abortSignal: expect.any(AbortSignal), maxRetries: 0 },
    );
    await expect(vector.embed('fixture', 'gpt-5', AUTH)).rejects.toMatchObject({ code: 'model_not_available' });
    await expect(vector.embed('fixture', 'missing-embedding', AUTH)).rejects.toMatchObject({ code: 'model_not_available' });
    expect(embeddingService.embedBatch).toHaveBeenCalledTimes(2);
    expect(vault.open).toHaveBeenCalledTimes(2);
    expect(vault.open).toHaveBeenNthCalledWith(1, { webId: WEB_ID }, row.credentialIri, row.provider, row.encryptedSecret);
    expect(vault.open).toHaveBeenNthCalledWith(2, { webId: WEB_ID }, row.credentialIri, row.provider, row.encryptedSecret);
    await expect(service.runIndexRequest(WEB_ID, binding, async () => 'index')).resolves.toEqual({ value: 'index' });
  });

  it('does not open a Messages credential that advertises the same embedding model', async () => {
    const model = 'opaque-model-id';
    const connection = (id: string, offeringId: string, priority: number) => ({
      ...credential({ id, provider: 'custom', models: [model], metadata: { offeringId }, priority }),
      embeddingModels: [model],
      runtimeCredential: { baseUrl: 'https://fixture.invalid/v1' },
    });
    const messages = connection('messages', 'anthropic-compatible', 1);
    const vectors = connection('vectors', 'openai-compatible', 2);
    const { service, vault } = serviceWith([messages, vectors]);
    const dispatch = vi.fn(async () => [0.1]);
    await expect(service.executePodEmbedding(AUTH, model, dispatch)).resolves.toEqual([0.1]);
    expect(dispatch).toHaveBeenCalledWith(
      expect.objectContaining({ provider: 'custom', baseUrl: 'https://fixture.invalid/v1' }), model, undefined,
    );
    expect(vault.open).toHaveBeenCalledTimes(1);
    expect(vault.open).toHaveBeenCalledWith(
      { webId: WEB_ID }, vectors.credentialIri, vectors.provider, vectors.encryptedSecret,
    );
  });

  it('resolves an index connection from the exact task Pod and retains it after exhaustion', async () => {
    const owner = { webId: WEB_ID, podUrl: 'https://pod.example/alice/' };
    const model = { provider: 'openai', model: 'text-embedding-3-small' };
    const first = credential({
      id: 'first', provider: 'openai', priority: 10,
      metadata: { offeringId: 'api-platform', baseUrl: 'https://unused.example.invalid/v1' },
    });
    const second = credential({ id: 'second', provider: 'openai', priority: 20 });
    const { service, store, vault } = serviceWith([first, second]);
    const selected = await service.resolveIndexEmbedding(owner, model);
    expect(selected?.config).toMatchObject({ baseUrl: 'https://api.openai.com/v1', credentialId: 'first' });
    expect(store.listCredentials).toHaveBeenCalledWith({
      webId: WEB_ID, deployment: 'cloud', taskPodUrl: owner.podUrl,
    });
    expect(vault.open).toHaveBeenCalledWith({ webId: WEB_ID, podUrl: owner.podUrl }, first.credentialIri, 'openai', first.encryptedSecret);
    expect(selected?.binding).toEqual({ ...model, credentialId: first.id, credentialIri: first.credentialIri });

    first.quota = { status: 'exhausted' };
    await expect(service.resolveIndexEmbedding(owner, model, selected!.binding)).resolves.toBeUndefined();
    expect(vault.open).toHaveBeenCalledTimes(1);
  });

  it('records final upstream token usage once for the resolved Pod principal', async () => {
    const usageRecorder = vi.fn(async() => {});
    const { service } = serviceWith([
      credential({ id: 'openai', provider: 'openai', models: ['gpt-5'] }),
    ], undefined, { usageRecorder });
    const execution = await service.execute({
      auth: AUTH,
      protocol: 'chatCompletions',
      body: { model: 'gpt-5', messages: [{ role: 'user', content: 'hello' }], stream: true },
    });

    for await (const _event of execution.events) {
      // Usage is recorded only after the upstream stream has been consumed.
    }

    expect(usageRecorder).toHaveBeenCalledTimes(1);
    expect(usageRecorder).toHaveBeenCalledWith({
      webId: WEB_ID,
      apiKeyId: undefined,
      gatewayKeyId: undefined,
      clientId: undefined,
      provider: 'openai',
      model: 'gpt-5',
      inputTokens: 7,
      outputTokens: 3,
      totalTokens: 10,
    });
  });

  it('records successful token usage against the gateway API key principal when present', async () => {
    const usageRecorder = vi.fn(async() => {});
    const { service } = serviceWith([
      credential({ id: 'openai', provider: 'openai', models: ['gpt-5'] }),
    ], undefined, { usageRecorder });
    const execution = await service.execute({
      auth: {
        ...AUTH,
        gatewayKeyId: 'gak_usage',
        gatewayKeyFingerprint: 'fp_usage',
      },
      protocol: 'chatCompletions',
      body: { model: 'gpt-5', messages: [{ role: 'user', content: 'hello' }], stream: true },
    });

    for await (const _event of execution.events) {
      // Drain the stream so usage accounting runs.
    }

    expect(usageRecorder).toHaveBeenCalledWith(expect.objectContaining({
      webId: WEB_ID,
      apiKeyId: 'gak_usage',
      gatewayKeyId: 'gak_usage',
      totalTokens: 10,
    }));
  });

  it('falls back to the Solid clientId as the API key usage identity', async () => {
    const usageRecorder = vi.fn(async() => {});
    const { service } = serviceWith([
      credential({ id: 'openai', provider: 'openai', models: ['gpt-5'] }),
    ], undefined, { usageRecorder });
    const execution = await service.execute({
      auth: {
        ...AUTH,
        viaGatewayApiKey: undefined,
        clientId: 'solid-client-1',
      },
      protocol: 'chatCompletions',
      body: { model: 'gpt-5', messages: [{ role: 'user', content: 'hello' }], stream: true },
    });

    for await (const _event of execution.events) {
      // Drain the stream so usage accounting runs.
    }

    expect(usageRecorder).toHaveBeenCalledWith(expect.objectContaining({
      webId: WEB_ID,
      apiKeyId: 'solid-client-1',
      clientId: 'solid-client-1',
      totalTokens: 10,
    }));
  });

  it('lists the union of active credential model allowlists without exposing inactive credentials', async () => {
    const registryOnlyOpenAiModel = 'gpt-4.1';
    const { service } = serviceWith([
      credential({ id: 'limited_openai', provider: 'openai', models: ['gpt-5'] }),
      credential({ id: 'limited_deepseek', provider: 'deepseek', models: ['deepseek-chat'] }),
      credential({ id: 'disabled_openai', provider: 'openai', enabled: false, models: [registryOnlyOpenAiModel] }),
      credential({ id: 'reauth_openai', provider: 'openai', health: 'reauthRequired', models: [registryOnlyOpenAiModel] }),
    ]);

    await expect(service.listModels(AUTH)).resolves.toEqual([
      expect.objectContaining({ id: 'gpt-5', owned_by: 'openai' }),
      expect.objectContaining({ id: 'deepseek-chat', owned_by: 'deepseek' }),
    ]);
  });

  it('exposes no models when an active credential has an empty model Pick', async () => {
    const { service } = serviceWith([
      credential({
        id: 'empty_pick',
        provider: 'openai',
        models: [],
        customModels: [{ id: 'ft-hidden' }],
      }),
    ]);

    await expect(service.listModels(AUTH)).resolves.toEqual([]);
  });

  it('qualifies only ambiguous model ids whose existing qualified route is unshadowed', async () => {
    const shared = 'team/shared';
    const shadowed = 'openai/' + shared;
    const { service } = serviceWith([
      credential({ id: 'openai', provider: 'openai', models: [shared] }),
      credential({ id: 'deepseek', provider: 'deepseek', models: [shared, shadowed] }),
    ]);
    const models = await service.listModels(AUTH);
    expect(models.map(({ id, owned_by, xpod_route_id }) => [id, owned_by, xpod_route_id])).toEqual([
      [shared, 'openai', undefined],
      [shared, 'deepseek', 'deepseek/team/shared'],
      [shadowed, 'deepseek', undefined],
    ]);
  });

  it('lists provider registry and discovered models only when an active unrestricted credential exists for that provider', async () => {
    const registry = createDefaultProviderRegistry();
    registry.mergeDiscoveredModels('openai', [{ id: 'gpt-5-dynamic-safe' }]);
    const credentials = [
      credential({ id: 'limited_openai', provider: 'openai', models: ['gpt-5'] }),
      credential({ id: 'unrestricted_disabled', provider: 'openai', enabled: false, models: [] }),
      credential({ id: 'unrestricted_deepseek', provider: 'deepseek' }),
    ];
    const store: GatewayCredentialStore = {
      listCredentials: vi.fn(async() => credentials),
    };
    const service = new AiGatewayService({
      deployment: 'cloud',
      registry,
      router: new ModelRouter({
        registry,
        affinityStore: new InMemorySessionAffinityStore({ secret: '0123456789abcdef0123456789abcdef' }),
        credentials: store.listCredentials,
      }),
      credentials: store,
      vault: { seal: vi.fn(), rewrap: vi.fn(), open: vi.fn() },
      runtimes: { get: vi.fn() } as unknown as ProviderRuntimeRegistry,
    });

    const models = await service.listModels(AUTH);

    expect(models.map((model) => model.id)).toEqual([
      'gpt-5',
      'deepseek-chat',
      'deepseek-reasoner',
      'deepseek-flash',
      'deepseek-v4.1-flash',
      'deepseek-v4-flash',
      'deepseek-v4-pro',
    ]);
    expect(models.map((model) => model.id)).not.toContain('gpt-4.1');
    expect(models.map((model) => model.id)).not.toContain('gpt-5-dynamic-safe');
  });

  it('unions custom credential models with display names and capability markers', async () => {
    const { service } = serviceWith([
      credential({
        id: 'limited_openai',
        provider: 'openai',
        models: ['gpt-5'],
        customModels: [
          { id: 'ft-my-model', displayName: 'My Fine Tune', inputModalities: ['image'], capabilities: ['tool_call'] },
          { id: 'gpt-5', displayName: 'Shadow' },
        ],
      }),
    ]);

    const models = await service.listModels(AUTH);

    expect(models).toEqual([
      expect.objectContaining({ id: 'gpt-5', owned_by: 'openai' }),
      {
        id: 'ft-my-model',
        object: 'model',
        owned_by: 'openai',
        custom: true,
        display_name: 'My Fine Tune',
        modalities: { input: ['image'] },
        custom_capabilities: ['tool_call'],
      },
    ]);
    expect(models.filter((model) => model.id === 'gpt-5')).toHaveLength(1);
  });

  it('keeps custom models hidden when their credential is not model-visible', async () => {
    const { service } = serviceWith([
      credential({
        id: 'disabled_openai',
        provider: 'openai',
        enabled: false,
        models: [],
        customModels: [{ id: 'ft-hidden' }],
      }),
    ]);

    const models = await service.listModels(AUTH);
    expect(models.map((model) => model.id)).not.toContain('ft-hidden');
  });

  it('rewraps an old-key credential through the production inference read path', async() => {
    const oldEncrypted = { ...encrypted('rotating'), keyId: 'root-v1' };
    const activeEncrypted = { ...oldEncrypted, keyId: 'root-v2', wrappedDek: 'rewrapped' };
    const fixture = serviceWith([
      credential({
        id: 'rotating',
        provider: 'openai',
        models: ['gpt-5'],
        version: 4,
        encryptedSecret: oldEncrypted,
      }),
    ]);
    fixture.vault.needsRewrap = vi.fn(() => true);
    fixture.vault.rewrap = vi.fn(async() => activeEncrypted);
    fixture.store.rewrapCredential = vi.fn(async() => true);

    await fixture.service.complete({
      auth: AUTH,
      protocol: 'chatCompletions',
      body: {
        model: 'gpt-5',
        messages: [{ role: 'user', content: 'hi' }],
      },
    });

    expect(fixture.vault.rewrap).toHaveBeenCalledWith(
      { webId: WEB_ID },
      oldEncrypted,
    );
    expect(fixture.store.rewrapCredential).toHaveBeenCalledWith({
      webId: WEB_ID,
      deployment: 'cloud',
      credentialId: 'rotating',
      expectedVersion: 4,
      encryptedSecret: activeEncrypted,
      auth: AUTH,
    });
  });

  it('passes the selected offering endpoint to the runtime credential', async() => {
    const runtimeExecute = vi.fn(async function* () {
      yield { type: 'response.started' as const, id: 'resp_1' };
      yield { type: 'response.completed' as const, finishReason: 'stop' };
    });
    const registry = createDefaultProviderRegistry();
    const credentials = [
      credential({
        id: 'token_plan',
        provider: 'bailian-token-plan',
        models: ['qwen-max'],
        metadata: { offeringId: 'token-plan' },
        encryptedSecret: encrypted('token_plan', 'bailian-token-plan'),
      }),
    ];
    const store: GatewayCredentialStore = {
      listCredentials: vi.fn(async() => credentials),
    };
    const service = new AiGatewayService({
      deployment: 'cloud',
      registry,
      router: new ModelRouter({
        registry,
        affinityStore: new InMemorySessionAffinityStore({ secret: '0123456789abcdef0123456789abcdef' }),
        credentials: store.listCredentials,
      }),
      credentials: store,
      vault: {
        seal: vi.fn(),
        rewrap: vi.fn(),
        open: vi.fn(async() => ({ apiKey: 'sk-token-plan' })),
      },
      runtimes: { get: vi.fn(() => ({ execute: runtimeExecute })) } as unknown as ProviderRuntimeRegistry,
    });

    await service.complete({
      auth: AUTH,
      protocol: 'chatCompletions',
      body: {
        model: 'bailian/qwen-max',
        messages: [{ role: 'user', content: 'hi' }],
      },
    });

    expect(runtimeExecute).toHaveBeenCalledWith(expect.objectContaining({
      credential: expect.objectContaining({
        baseUrl: 'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1',
        keyType: 'tokenPlan',
      }),
    }));
  });

  it('passes Kimi Token Plan message-role capabilities to the runtime', async() => {
    const runtimeExecute = vi.fn(async function* () {
      yield { type: 'response.started' as const, id: 'resp_1' };
      yield { type: 'response.completed' as const, finishReason: 'stop' };
    });
    const registry = createDefaultProviderRegistry();
    const credentials = [
      credential({
        id: 'kimi_token_plan',
        provider: 'kimi',
        authMode: 'apiKey',
        models: ['kimi-for-coding'],
        metadata: { offeringId: 'subscription-key' },
        encryptedSecret: encrypted('kimi_token_plan', 'kimi'),
      }),
    ];
    const store: GatewayCredentialStore = {
      listCredentials: vi.fn(async() => credentials),
    };
    const service = new AiGatewayService({
      deployment: 'cloud',
      registry,
      router: new ModelRouter({
        registry,
        affinityStore: new InMemorySessionAffinityStore({ secret: '0123456789abcdef0123456789abcdef' }),
        credentials: store.listCredentials,
      }),
      credentials: store,
      vault: {
        seal: vi.fn(),
        rewrap: vi.fn(),
        open: vi.fn(async() => ({ apiKey: 'sk-kimi-token-plan' })),
      },
      runtimes: { get: vi.fn(() => ({ execute: runtimeExecute })) } as unknown as ProviderRuntimeRegistry,
    });

    await service.complete({
      auth: AUTH,
      protocol: 'chatCompletions',
      body: {
        model: 'kimi/kimi-for-coding',
        messages: [
          { role: 'developer', content: 'Follow the coding policy.' },
          { role: 'user', content: 'Hello.' },
        ],
      },
    });

    expect(runtimeExecute).toHaveBeenCalledWith(expect.objectContaining({
      credential: expect.objectContaining({
        baseUrl: 'https://api.kimi.com/coding/v1',
        keyType: 'tokenPlan',
        supportsDeveloperMessages: false,
      }),
    }));
  });

  it('routes Bailian Token Plan Team through the shared runtime endpoint without collapsing its offering identity', async() => {
    const runtimeExecute = vi.fn(async function* () {
      yield { type: 'response.started' as const, id: 'resp_1' };
      yield { type: 'text.delta' as const, text: 'ok' };
      yield { type: 'response.completed' as const, finishReason: 'stop' };
    });
    const registry = createDefaultProviderRegistry();
    const credentials = [
      credential({
        id: 'token_plan_personal',
        provider: 'bailian-token-plan',
        models: ['qwen-max'],
        metadata: { offeringId: 'token-plan' },
        encryptedSecret: encrypted('token_plan_personal', 'bailian-token-plan'),
      }),
      credential({
        id: 'token_plan_team',
        provider: 'bailian-token-plan',
        models: ['qwen-max'],
        metadata: { offeringId: 'token-plan-team' },
        priority: 200,
        encryptedSecret: encrypted('token_plan_team', 'bailian-token-plan'),
      }),
    ];
    const store: GatewayCredentialStore = {
      listCredentials: vi.fn(async() => credentials),
    };
    const service = new AiGatewayService({
      deployment: 'cloud',
      registry,
      router: new ModelRouter({
        registry,
        affinityStore: new InMemorySessionAffinityStore({ secret: '0123456789abcdef0123456789abcdef' }),
        credentials: store.listCredentials,
      }),
      credentials: store,
      vault: {
        seal: vi.fn(),
        rewrap: vi.fn(),
        open: vi.fn(async(_principal, credentialIri) => ({
          apiKey: credentialIri.includes('team') ? 'sk-token-plan-team' : 'sk-token-plan-personal',
        })),
      },
      runtimes: { get: vi.fn(() => ({ execute: runtimeExecute })) } as unknown as ProviderRuntimeRegistry,
    });

    const body = (credentialId: string) => ({
      model: 'bailian/qwen-max',
      messages: [{ role: 'user', content: 'hi' }],
      xpod_credential_id: credentialId,
    });
    const personalExecution = await service.execute({
      auth: AUTH,
      protocol: 'chatCompletions',
      body: body('token_plan_personal'),
    });
    expect(personalExecution.route.credential).toMatchObject({
      provider: 'bailian-token-plan',
      metadata: { offeringId: 'token-plan' },
    });
    for await (const _event of personalExecution.events) {
      // Drain the stream so runtime dispatch and credential health bookkeeping complete.
    }

    const teamExecution = await service.execute({
      auth: AUTH,
      protocol: 'chatCompletions',
      body: body('token_plan_team'),
    });
    expect(teamExecution.route.credential).toMatchObject({
      provider: 'bailian-token-plan',
      metadata: { offeringId: 'token-plan-team' },
    });
    for await (const _event of teamExecution.events) {
      // Drain the stream so runtime dispatch and credential health bookkeeping complete.
    }

    expect(runtimeExecute).toHaveBeenCalledTimes(2);
    expect(runtimeExecute).toHaveBeenNthCalledWith(1, expect.objectContaining({
      apiKey: 'sk-token-plan-personal',
      credential: expect.objectContaining({
        baseUrl: 'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1',
        keyType: 'tokenPlan',
      }),
    }));
    expect(runtimeExecute).toHaveBeenNthCalledWith(2, expect.objectContaining({
      apiKey: 'sk-token-plan-team',
      credential: expect.objectContaining({
        baseUrl: 'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1',
        keyType: 'tokenPlan',
      }),
    }));
  });

  it('passes Bailian Coding Plan through the Anthropic-compatible offering endpoint', async() => {
    const runtimeExecute = vi.fn(async function* () {
      yield { type: 'response.started' as const, id: 'resp_1' };
      yield { type: 'response.completed' as const, finishReason: 'stop' };
    });
    const registry = createDefaultProviderRegistry();
    const credentials = [
      credential({
        id: 'coding_plan',
        provider: 'bailian-coding-plan',
        models: ['qwen-coder-plus'],
        metadata: { offeringId: 'coding-plan' },
        encryptedSecret: encrypted('coding_plan', 'bailian-coding-plan'),
      }),
    ];
    const store: GatewayCredentialStore = {
      listCredentials: vi.fn(async() => credentials),
    };
    const service = new AiGatewayService({
      deployment: 'cloud',
      registry,
      router: new ModelRouter({
        registry,
        affinityStore: new InMemorySessionAffinityStore({ secret: '0123456789abcdef0123456789abcdef' }),
        credentials: store.listCredentials,
      }),
      credentials: store,
      vault: {
        seal: vi.fn(),
        rewrap: vi.fn(),
        open: vi.fn(async() => ({ apiKey: 'sk-sp-coding-plan' })),
      },
      runtimes: { get: vi.fn(() => ({ execute: runtimeExecute })) } as unknown as ProviderRuntimeRegistry,
    });

    await service.complete({
      auth: AUTH,
      protocol: 'chatCompletions',
      body: {
        model: 'bailian/qwen-coder-plus',
        messages: [{ role: 'user', content: 'hi' }],
      },
    });

    expect(runtimeExecute).toHaveBeenCalledWith(expect.objectContaining({
      credential: expect.objectContaining({
        baseUrl: 'https://coding.dashscope.aliyuncs.com/apps/anthropic',
        keyType: 'codingPlan',
      }),
    }));
  });

  it('keeps an explicitly configured credential base URL ahead of the offering default', async() => {
    const runtimeExecute = vi.fn(async function* () {
      yield { type: 'response.started' as const, id: 'resp_1' };
      yield { type: 'response.completed' as const, finishReason: 'stop' };
    });
    const registry = createDefaultProviderRegistry();
    const credentials = [credential({
      id: 'openai_custom_endpoint',
      provider: 'openai',
      models: ['custom-model'],
      runtimeCredential: { baseUrl: 'https://gateway.example/v1' },
    })];
    const store: GatewayCredentialStore = {
      listCredentials: vi.fn(async() => credentials),
    };
    const service = new AiGatewayService({
      deployment: 'cloud',
      registry,
      router: new ModelRouter({
        registry,
        affinityStore: new InMemorySessionAffinityStore({ secret: '0123456789abcdef0123456789abcdef' }),
        credentials: store.listCredentials,
      }),
      credentials: store,
      vault: {
        seal: vi.fn(),
        rewrap: vi.fn(),
        open: vi.fn(async() => ({ apiKey: 'sk-custom' })),
      },
      runtimes: { get: vi.fn(() => ({ execute: runtimeExecute })) } as unknown as ProviderRuntimeRegistry,
    });

    await service.complete({
      auth: AUTH,
      protocol: 'chatCompletions',
      body: {
        model: 'openai/custom-model',
        messages: [{ role: 'user', content: 'hi' }],
      },
    });

    expect(runtimeExecute).toHaveBeenCalledWith(expect.objectContaining({
      credential: expect.objectContaining({ baseUrl: 'https://gateway.example/v1' }),
    }));
  });

  it('keeps a Pod metadata endpoint when the repository runtime projection is partial', async() => {
    const runtimeExecute = vi.fn(async function* () {
      yield { type: 'response.started' as const, id: 'resp_1' };
      yield { type: 'response.completed' as const, finishReason: 'stop' };
    });
    const registry = createDefaultProviderRegistry();
    const credentials = [credential({
      id: 'openai_persisted_endpoint',
      provider: 'openai',
      models: ['custom-model'],
      metadata: { baseUrl: 'https://gateway.example/v1', offeringId: 'api-platform' },
      runtimeCredential: { metadata: { offeringId: 'api-platform' } },
    })];
    const store: GatewayCredentialStore = {
      listCredentials: vi.fn(async() => credentials),
    };
    const service = new AiGatewayService({
      deployment: 'cloud',
      registry,
      router: new ModelRouter({
        registry,
        affinityStore: new InMemorySessionAffinityStore({ secret: '0123456789abcdef0123456789abcdef' }),
        credentials: store.listCredentials,
      }),
      credentials: store,
      vault: {
        seal: vi.fn(),
        rewrap: vi.fn(),
        open: vi.fn(async() => ({ apiKey: 'sk-custom' })),
      },
      runtimes: { get: vi.fn(() => ({ execute: runtimeExecute })) } as unknown as ProviderRuntimeRegistry,
    });

    await service.complete({
      auth: AUTH,
      protocol: 'chatCompletions',
      body: {
        model: 'openai/custom-model',
        messages: [{ role: 'user', content: 'hi' }],
      },
    });

    expect(runtimeExecute).toHaveBeenCalledWith(expect.objectContaining({
      credential: expect.objectContaining({
        baseUrl: 'https://gateway.example/v1',
        metadata: { offeringId: 'api-platform' },
      }),
    }));
  });

  it('derives private-network runtime access only from the trusted Xpod deployment', async() => {
    const captureRuntimeCredential = async(deployment: 'local' | 'cloud') => {
      const runtimeExecute = vi.fn(async function* (_input: ProviderRuntimeExecuteInput) {
        yield { type: 'response.started' as const, id: 'resp_1' };
        yield { type: 'response.completed' as const, finishReason: 'stop' };
      });
      const registry = createDefaultProviderRegistry();
      const credentials = [credential({
        id: `custom_${deployment}`,
        provider: 'custom',
        models: ['local-fixture-chat'],
        runtimeCredential: {
          baseUrl: 'http://127.0.0.1:5790/v1',
          ...({ allowPrivateNetwork: deployment === 'cloud' } as Record<string, unknown>),
        },
      })];
      const store: GatewayCredentialStore = {
        listCredentials: vi.fn(async() => credentials),
      };
      const service = new AiGatewayService({
        deployment,
        registry,
        router: new ModelRouter({
          registry,
          affinityStore: new InMemorySessionAffinityStore({ secret: '0123456789abcdef0123456789abcdef' }),
          credentials: store.listCredentials,
        }),
        credentials: store,
        vault: {
          seal: vi.fn(),
          rewrap: vi.fn(),
          open: vi.fn(async() => ({ apiKey: 'provider-secret' })),
        },
        runtimes: { get: vi.fn(() => ({ execute: runtimeExecute })) } as unknown as ProviderRuntimeRegistry,
      });

      await service.complete({
        auth: AUTH,
        protocol: 'chatCompletions',
        body: {
          model: 'custom/local-fixture-chat',
          messages: [{ role: 'user', content: 'hi' }],
        },
      });
      return runtimeExecute.mock.calls[0]?.[0]?.credential;
    };

    await expect(captureRuntimeCredential('local')).resolves.toMatchObject({
      allowPrivateNetwork: true,
    });
    await expect(captureRuntimeCredential('cloud')).resolves.toMatchObject({
      allowPrivateNetwork: false,
    });
  });

  it('routes Kimi omitted offeringId by credential auth mode through the real runtime adapter', async() => {
    const captured: string[] = [];
    const registry = createDefaultProviderRegistry();
    const credentials = [
      credential({
        id: 'kimi_api_key',
        provider: 'kimi',
        authMode: 'apiKey',
        models: ['kimi-k2'],
        encryptedSecret: encrypted('kimi_api_key', 'kimi'),
      }),
      credential({
        id: 'kimi_oauth',
        provider: 'kimi',
        authMode: 'deviceCodeOAuth',
        models: ['kimi-k2'],
        priority: 200,
        encryptedSecret: encrypted('kimi_oauth', 'kimi'),
      }),
    ];
    const store: GatewayCredentialStore = {
      listCredentials: vi.fn(async() => credentials),
    };
    const service = new AiGatewayService({
      deployment: 'cloud',
      registry,
      router: new ModelRouter({
        registry,
        affinityStore: new InMemorySessionAffinityStore({ secret: '0123456789abcdef0123456789abcdef' }),
        credentials: store.listCredentials,
      }),
      credentials: store,
      vault: {
        seal: vi.fn(),
        rewrap: vi.fn(),
        open: vi.fn(async(_principal, credentialIri) => credentialIri.includes('oauth')
          ? { accessToken: 'oauth-token' }
          : { apiKey: 'sk-kimi-api-key' }),
      },
      runtimes: new ProviderRuntimeRegistry({
        registry,
        transport: new ProviderHttpTransport({
          fetch: (async(url: string | URL | Request) => {
            captured.push(String(url));
            return new Response(kimiSse(), { status: 200 });
          }) as typeof fetch,
          resolver: async () => [{ address: '93.184.216.34', family: 4 }],
        }),
      }),
    });

    await service.complete({
      auth: AUTH,
      protocol: 'chatCompletions',
      body: {
        model: 'kimi/kimi-k2',
        messages: [{ role: 'user', content: 'hi' }],
        xpod_credential_id: 'kimi_api_key',
      },
    });
    await service.complete({
      auth: AUTH,
      protocol: 'chatCompletions',
      body: {
        model: 'kimi/kimi-k2',
        messages: [{ role: 'user', content: 'hi' }],
        xpod_credential_id: 'kimi_oauth',
      },
    });

    expect(captured).toEqual([
      'https://api.moonshot.ai/v1/chat/completions',
      'https://api.kimi.com/coding/v1/chat/completions',
    ]);
  });

  it('refuses an imported OpenAI CLI subscription before opening or refreshing it', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const runtimeExecute = vi.fn(async function* () {
      yield { type: 'response.started' as const, id: 'unreachable' };
      yield { type: 'response.completed' as const, finishReason: 'stop' };
    });
    const vaultOpen = vi.fn(async () => ({ accessToken: 'local-subscription-token', refreshToken: 'fixture-refresh' }));
    const renewCredential = vi.fn(async () => true);
    const registry = createDefaultProviderRegistry();
    const credentials = [credential({
      id: 'openai_local_subscription',
      provider: 'openai',
      authMode: 'deviceCodeOAuth',
      models: ['gpt-5'],
      // Already expired, so any admitted path would try to renew it first.
      expiresAt: new Date('2026-07-22T00:00:00.000Z'),
      metadata: { offeringId: 'official-subscription', source: 'local-codex-auth-json' },
    })];
    const store: GatewayCredentialStore = { listCredentials: vi.fn(async() => credentials), renewCredential };
    const service = new AiGatewayService({
      deployment: 'local',
      registry,
      router: new ModelRouter({
        registry,
        affinityStore: new InMemorySessionAffinityStore({ secret: '0123456789abcdef0123456789abcdef' }),
        credentials: store.listCredentials,
      }),
      credentials: store,
      vault: {
        seal: vi.fn(),
        rewrap: vi.fn(),
        open: vaultOpen,
      },
      runtimes: { get: vi.fn(() => ({ execute: runtimeExecute })) } as unknown as ProviderRuntimeRegistry,
    });

    await expect(service.complete({
      auth: AUTH,
      protocol: 'chatCompletions',
      body: { model: 'gpt-5', messages: [{ role: 'user', content: 'hi' }] },
    })).rejects.toMatchObject({
      code: 'credential_unavailable',
      status: 403,
      details: {
        provider: 'openai',
        offeringId: 'official-subscription',
        reason: 'application_registration_unavailable',
      },
    });
    // No credential secret was opened, no refresh token was spent, and the
    // provider runtime never ran.
    expect(vaultOpen).not.toHaveBeenCalled();
    expect(renewCredential).not.toHaveBeenCalled();
    expect(runtimeExecute).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
  });

  it('keeps the OpenAI API-key route unchanged while the subscription is unadmitted', async () => {
    const captured: string[] = [];
    const registry = createDefaultProviderRegistry();
    const credentials = [credential({
      id: 'openai_api_key',
      provider: 'openai',
      authMode: 'apiKey',
      models: ['gpt-5'],
      metadata: { offeringId: 'api-platform' },
    })];
    const store: GatewayCredentialStore = { listCredentials: vi.fn(async() => credentials) };
    const service = new AiGatewayService({
      deployment: 'local',
      registry,
      router: new ModelRouter({
        registry,
        affinityStore: new InMemorySessionAffinityStore({ secret: '0123456789abcdef0123456789abcdef' }),
        credentials: store.listCredentials,
      }),
      credentials: store,
      vault: {
        seal: vi.fn(),
        rewrap: vi.fn(),
        open: vi.fn(async() => ({ apiKey: 'sk-openai-api-key' })),
      },
      runtimes: new ProviderRuntimeRegistry({
        registry,
        transport: new ProviderHttpTransport({
          fetch: (async(url: string | URL | Request) => {
            captured.push(String(url));
            return new Response(jsonSse([
              { type: 'response.created', response: { id: 'resp_api_key' } },
              { type: 'response.output_text.delta', delta: 'ok' },
              { type: 'response.completed', response: { status: 'completed' } },
            ]), { status: 200 });
          }) as typeof fetch,
        }),
      }),
    });

    await service.complete({
      auth: AUTH,
      protocol: 'chatCompletions',
      body: { model: 'gpt-5', messages: [{ role: 'user', content: 'hi' }] },
    });
    expect(captured).toEqual(['https://api.openai.com/v1/responses']);
  });

  it('rejects Kimi API-key credentials with OAuth-only offering metadata before runtime dispatch', async() => {
    const captured: string[] = [];
    const registry = createDefaultProviderRegistry();
    const credentials = [
      credential({
        id: 'kimi_api_key',
        provider: 'kimi',
        authMode: 'apiKey',
        models: ['kimi-k2'],
        metadata: { offeringId: 'official-subscription' },
        encryptedSecret: encrypted('kimi_api_key', 'kimi'),
      }),
    ];
    const store: GatewayCredentialStore = {
      listCredentials: vi.fn(async() => credentials),
    };
    const service = new AiGatewayService({
      deployment: 'cloud',
      registry,
      router: new ModelRouter({
        registry,
        affinityStore: new InMemorySessionAffinityStore({ secret: '0123456789abcdef0123456789abcdef' }),
        credentials: store.listCredentials,
      }),
      credentials: store,
      vault: {
        seal: vi.fn(),
        rewrap: vi.fn(),
        open: vi.fn(async() => ({ apiKey: 'sk-kimi-api-key' })),
      },
      runtimes: new ProviderRuntimeRegistry({
        registry,
        transport: new ProviderHttpTransport({
          fetch: (async(url: string | URL | Request) => {
            captured.push(String(url));
            return new Response(kimiSse(), { status: 200 });
          }) as typeof fetch,
        }),
      }),
    });

    await expect(service.complete({
      auth: AUTH,
      protocol: 'chatCompletions',
      body: {
        model: 'kimi/kimi-k2',
        messages: [{ role: 'user', content: 'hi' }],
        xpod_credential_id: 'kimi_api_key',
      },
    })).rejects.toMatchObject({
      code: 'credential_unavailable',
      status: 403,
      details: {
        provider: 'kimi',
        credentialId: 'kimi_api_key',
        offeringId: 'official-subscription',
        authMode: 'apiKey',
      },
    });
    expect(captured).toEqual([]);
  });

  it('does not fail over across credentials on provider authentication failures', async() => {
    const attempts: string[] = [];
    const runtimeExecute = vi.fn((input) => {
      attempts.push(input.apiKey);
      throw new GatewayProtocolError('Provider auth failed', {
        code: 'provider_error',
        status: 401,
        details: { classification: 'authentication' },
      });
    });
    const fixture = serviceWith([
      credential({ id: 'primary', provider: 'openai', models: ['gpt-5'], priority: 1 }),
      credential({ id: 'backup', provider: 'openai', models: ['gpt-5'], priority: 2 }),
    ]);
    (fixture.service as unknown as { runtimes: ProviderRuntimeRegistry }).runtimes = {
      get: vi.fn(() => ({ execute: runtimeExecute })),
    } as unknown as ProviderRuntimeRegistry;

    await expect(fixture.service.complete({
      auth: AUTH,
      protocol: 'chatCompletions',
      body: {
        model: 'gpt-5',
        messages: [{ role: 'user', content: 'hi' }],
      },
    })).rejects.toMatchObject({
      status: 401,
      details: { classification: 'authentication' },
    });
    expect(attempts).toEqual(['sk-primary']);
  });

  it('fails over before client events on typed transient provider failures', async() => {
    const attempts: string[] = [];
    const runtimeExecute = vi.fn(async function* (input) {
      attempts.push(input.apiKey);
      if (attempts.length === 1) {
        throw new GatewayProtocolError('Provider is rate limited', {
          code: 'provider_error',
          status: 429,
          details: { classification: 'rate_limited' },
        });
      }
      yield { type: 'response.started' as const, id: 'resp_1' };
      yield { type: 'text.delta' as const, text: 'ok' };
      yield { type: 'response.completed' as const, finishReason: 'stop' };
    });
    const fixture = serviceWith([
      credential({ id: 'primary', provider: 'openai', models: ['gpt-5'], priority: 1 }),
      credential({ id: 'backup', provider: 'openai', models: ['gpt-5'], priority: 2 }),
    ]);
    (fixture.service as unknown as { runtimes: ProviderRuntimeRegistry }).runtimes = {
      get: vi.fn(() => ({ execute: runtimeExecute })),
    } as unknown as ProviderRuntimeRegistry;

    await expect(fixture.service.complete({
      auth: AUTH,
      protocol: 'chatCompletions',
      body: {
        model: 'gpt-5',
        messages: [{ role: 'user', content: 'hi' }],
      },
    })).resolves.toMatchObject({
      choices: [
        expect.objectContaining({
          message: expect.objectContaining({ content: 'ok' }),
        }),
      ],
    });
    expect(attempts).toEqual(['sk-primary', 'sk-backup']);
    expect(fixture.store.listCredentials).toHaveBeenNthCalledWith(1, expect.objectContaining({ auth: AUTH }));
    expect(fixture.store.listCredentials).toHaveBeenNthCalledWith(2, expect.objectContaining({ auth: AUTH }));
  });

  it.each([
    [undefined, 60_000],
    ['95', 95_000],
    ['Thu, 23 Jul 2026 00:02:00 GMT', 120_000],
  ])('fails over before client events and records the HTTP 429 cooldown for %s', async(retryAfter, delayMs) => {
    const attempts: string[] = [];
    const runtimeExecute = vi.fn(async function* (input) {
      attempts.push(input.apiKey);
      if (attempts.length === 1) {
        if (retryAfter) {
          throw new GatewayProtocolError('Provider is rate limited', {
            code: 'provider_error', status: 429, details: { classification: 'rate_limited', retryAfter },
          });
        }
        throw Object.assign(new Error('rate limited'), { status: 429 });
      }
      yield { type: 'response.started' as const, id: 'resp_1' };
      yield { type: 'text.delta' as const, text: 'ok' };
      yield { type: 'response.completed' as const, finishReason: 'stop' };
    });
    const fixture = serviceWith([
      credential({ id: 'primary', provider: 'openai', models: ['gpt-5'], priority: 1 }),
      credential({ id: 'backup', provider: 'openai', models: ['gpt-5'], priority: 2 }),
    ]);
    (fixture.service as unknown as { runtimes: ProviderRuntimeRegistry }).runtimes = {
      get: vi.fn(() => ({ execute: runtimeExecute })),
    } as unknown as ProviderRuntimeRegistry;

    await expect(fixture.service.complete({
      auth: AUTH,
      protocol: 'chatCompletions',
      body: {
        model: 'gpt-5',
        messages: [{ role: 'user', content: 'hi' }],
      },
    })).resolves.toMatchObject({
      choices: [
        expect.objectContaining({
          message: expect.objectContaining({ content: 'ok' }),
        }),
      ],
    });
    expect(attempts).toEqual(['sk-primary', 'sk-backup']);
    expect(fixture.store.recordFailure).toHaveBeenCalledWith(expect.objectContaining({
      credentialId: 'primary',
      status: 429,
      errorCode: 'provider_error',
      failureCode: 'rate_limited',
      occurredAt: expect.any(Date),
      rateLimitResetAt: expect.any(Date),
      auth: AUTH,
    }));
    const recorded = vi.mocked(fixture.store.recordFailure!).mock.calls[0][0];
    expect(recorded.rateLimitResetAt!.getTime() - recorded.occurredAt!.getTime()).toBe(delayMs);
  });
/** Drains an execution event stream, surfacing any upstream failure to the caller. */
async function drain(events: AsyncIterable<unknown>): Promise<void> {
  for await (const _event of events) {
    // Consume the stream so failure recording and usage accounting run.
  }
}

describe('AiGatewayService credential renewal', () => {
  const NOW = new Date('2026-07-23T00:00:00.000Z');
  const EXPIRED = new Date('2026-07-22T23:00:00.000Z');
  const VALID = new Date('2026-07-23T01:00:00.000Z');
  const OAUTH_SECRET = { type: 'deviceCodeOAuth', accessToken: 'kimi-stored-access', refreshToken: 'kimi-stored-refresh' };

  function subscriptionCredential(expiresAt: Date = EXPIRED) {
    return credential({
      id: 'kimi_subscription',
      provider: 'kimi',
      authMode: 'deviceCodeOAuth',
      models: ['kimi-k2'],
      expiresAt,
    });
  }

  function body() {
    return { model: 'kimi-k2', messages: [{ role: 'user', content: 'hello' }], stream: true };
  }

  function authenticationFailure(): Error {
    return Object.assign(new Error('upstream rejected the credential'), { status: 401 });
  }

  it('renews an expired stored credential before inference and keeps the request single-shot', async () => {
    const renewCredential = vi.fn(async (_input: unknown) => true);
    const { service, store, execute } = serviceWith([subscriptionCredential(EXPIRED)], NOW, {
      renewCredential,
      vaultOpen: vi.fn(async() => OAUTH_SECRET),
    });

    const execution = await service.execute({ auth: AUTH, protocol: 'chatCompletions', body: body() });
    await drain(execution.events);

    expect(renewCredential).toHaveBeenCalledTimes(1);
    expect(renewCredential.mock.calls[0][0]).toMatchObject({
      webId: WEB_ID,
      provider: 'kimi',
      credentialId: 'kimi_subscription',
      reason: 'expired',
    });
    expect(execute).toHaveBeenCalledTimes(1);
    expect(store.recordFailure).not.toHaveBeenCalled();
  });

  it('never renews a credential whose stored expiry is still ahead of the request', async () => {
    const renewCredential = vi.fn(async (_input: unknown) => true);
    const { service, execute } = serviceWith([subscriptionCredential(VALID)], NOW, {
      renewCredential,
      vaultOpen: vi.fn(async() => OAUTH_SECRET),
    });

    const execution = await service.execute({ auth: AUTH, protocol: 'chatCompletions', body: body() });
    await drain(execution.events);

    expect(renewCredential).not.toHaveBeenCalled();
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it('renews once and retries the same route when the upstream rejects the credential', async () => {
    const renewCredential = vi.fn(async (_input: unknown) => true);
    let attempt = 0;
    const { service, store, execute } = serviceWith([subscriptionCredential(VALID)], NOW, {
      renewCredential,
      vaultOpen: vi.fn(async() => OAUTH_SECRET),
      execute: async function*() {
        attempt += 1;
        if (attempt === 1) throw authenticationFailure();
        yield { type: 'response.started', id: 'resp_retry' };
        yield { type: 'text.delta', text: 'ok' };
      },
    });

    const execution = await service.execute({ auth: AUTH, protocol: 'chatCompletions', body: body() });
    await drain(execution.events);

    expect(renewCredential).toHaveBeenCalledTimes(1);
    expect(renewCredential.mock.calls[0][0]).toMatchObject({ reason: 'authentication_failed' });
    expect(execute).toHaveBeenCalledTimes(2);
    expect(store.recordFailure).not.toHaveBeenCalled();
  });

  it.each([
    { expiresAt: EXPIRED, reason: 'expired', providerAttempts: 0 },
    { expiresAt: VALID, reason: 'authentication_failed', providerAttempts: 1 },
  ])('stops a cancelled $reason renewal before retry or health recording', async ({
    expiresAt, reason, providerAttempts,
  }) => {
    const controller = new AbortController();
    const renewCredential = vi.fn(async () => {
      controller.abort();
      return true;
    });
    const { service, store, execute } = serviceWith([subscriptionCredential(expiresAt)], NOW, {
      renewCredential,
      vaultOpen: vi.fn(async () => OAUTH_SECRET),
      execute: async function*() {
        throw authenticationFailure();
      },
    });
    const warn = vi.spyOn((service as unknown as { logger: { warn: (message: string) => void } }).logger, 'warn');

    const execution = await service.execute({
      auth: AUTH, protocol: 'chatCompletions', body: body(), signal: controller.signal,
    });
    await expect(drain(execution.events)).rejects.toMatchObject({ name: 'AbortError' });

    expect(renewCredential).toHaveBeenCalledTimes(1);
    expect(renewCredential).toHaveBeenCalledWith(expect.objectContaining({
      reason, signal: controller.signal,
    }));
    expect(execute).toHaveBeenCalledTimes(providerAttempts);
    expect(store.recordFailure).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it('does not retry with a credential disabled between renewal and reload', async () => {
    const row = subscriptionCredential(VALID);
    const credentials = [row];
    let attempt = 0;
    const renewCredential = vi.fn(async (_input: unknown) => {
      // A concurrent lifecycle change (disable/revoke) may land after renewal reports success but
      // before the gateway reloads the row it is about to open.
      Object.assign(row, { enabled: false, health: 'disabled' });
      return true;
    });
    const { service, store, execute } = serviceWith(credentials, NOW, {
      renewCredential,
      vaultOpen: vi.fn(async() => OAUTH_SECRET),
      execute: async function*() {
        attempt += 1;
        if (attempt === 1) throw authenticationFailure();
        yield { type: 'response.started', id: 'resp_should_not_be_revived' };
        yield { type: 'text.delta', text: 'ok' };
      },
    });

    const execution = await service.execute({ auth: AUTH, protocol: 'chatCompletions', body: body() });
    await expect(drain(execution.events)).rejects.toThrow('upstream rejected the credential');

    // The renewal itself reported success, but the reloaded row is no longer eligible: the gateway
    // must not open the revoked session for a second provider attempt.
    expect(renewCredential).toHaveBeenCalledTimes(1);
    expect(execute).toHaveBeenCalledTimes(1);
    expect(store.recordFailure).toHaveBeenCalledTimes(1);
  });

  it('reports a typed unusable result when the refreshed row is disabled before reload', async () => {
    const row = subscriptionCredential(EXPIRED);
    const credentials = [row];
    const renewCredential = vi.fn(async (_input: unknown) => {
      Object.assign(row, { enabled: false, health: 'disabled' });
      return true;
    });
    const { service, execute } = serviceWith(credentials, NOW, {
      renewCredential,
      vaultOpen: vi.fn(async() => OAUTH_SECRET),
    });

    const execution = await service.execute({ auth: AUTH, protocol: 'chatCompletions', body: body() });
    await expect(drain(execution.events)).rejects.toMatchObject({
      code: 'credential_unavailable',
      status: 401,
    });

    // The renewed-but-disabled credential is never opened against the provider.
    expect(renewCredential).toHaveBeenCalledTimes(1);
    expect(execute).not.toHaveBeenCalled();
  });

  it('stops after a single renewal retry when the renewed credential is rejected again', async () => {
    const renewCredential = vi.fn(async (_input: unknown) => true);
    const { service, store, execute } = serviceWith([subscriptionCredential(VALID)], NOW, {
      renewCredential,
      vaultOpen: vi.fn(async() => OAUTH_SECRET),
      execute: async function*() {
        throw authenticationFailure();
        // eslint-disable-next-line no-unreachable
        yield { type: 'response.started', id: 'unreachable' };
      },
    });

    const execution = await service.execute({ auth: AUTH, protocol: 'chatCompletions', body: body() });
    await expect(drain(execution.events)).rejects.toThrow('upstream rejected the credential');

    expect(renewCredential).toHaveBeenCalledTimes(1);
    expect(execute).toHaveBeenCalledTimes(2);
    expect(store.recordFailure).toHaveBeenCalledTimes(1);
  });

  it('never renews after a client event has already been emitted', async () => {
    const renewCredential = vi.fn(async (_input: unknown) => true);
    const { service, store, execute } = serviceWith([subscriptionCredential(VALID)], NOW, {
      renewCredential,
      vaultOpen: vi.fn(async() => OAUTH_SECRET),
      execute: async function*() {
        yield { type: 'response.started', id: 'resp_started' };
        throw authenticationFailure();
      },
    });

    const execution = await service.execute({ auth: AUTH, protocol: 'chatCompletions', body: body() });
    await expect(drain(execution.events)).rejects.toThrow('upstream rejected the credential');

    expect(renewCredential).not.toHaveBeenCalled();
    expect(execute).toHaveBeenCalledTimes(1);
    expect(store.recordFailure).toHaveBeenCalledTimes(1);
  });

  it('leaves API-key credentials on the existing path without consulting the renewal hook', async () => {
    const renewCredential = vi.fn(async (_input: unknown) => true);
    const { service, store, execute } = serviceWith([
      credential({ id: 'openai_api_key', provider: 'openai', authMode: 'apiKey', models: ['gpt-5'] }),
    ], NOW, {
      renewCredential,
      execute: async function*() {
        throw authenticationFailure();
        // eslint-disable-next-line no-unreachable
        yield { type: 'response.started', id: 'unreachable' };
      },
    });

    const execution = await service.execute({
      auth: AUTH,
      protocol: 'chatCompletions',
      body: { model: 'gpt-5', messages: [{ role: 'user', content: 'hello' }], stream: true },
    });
    await expect(drain(execution.events)).rejects.toThrow('upstream rejected the credential');

    expect(renewCredential).not.toHaveBeenCalled();
    expect(execute).toHaveBeenCalledTimes(1);
    expect(store.recordFailure).toHaveBeenCalledTimes(1);
  });

  it('surfaces a typed reauthorization requirement without issuing a doomed upstream request', async () => {
    const reauth = new GatewayProtocolError('Provider session requires re-authorization', {
      code: 'credential_unavailable',
      status: 401,
      details: { reauthRequired: true },
    });
    const renewCredential = vi.fn(async (_input: unknown) => { throw reauth; });
    const { service, store, execute } = serviceWith([subscriptionCredential(EXPIRED)], NOW, {
      renewCredential,
      vaultOpen: vi.fn(async() => OAUTH_SECRET),
    });

    const execution = await service.execute({ auth: AUTH, protocol: 'chatCompletions', body: body() });
    await expect(drain(execution.events)).rejects.toMatchObject({
      code: 'credential_unavailable',
      details: { reauthRequired: true },
    });

    // The known-invalid session must not be used for another provider call, and renewal must not
    // loop after the definitive invalid_grant.
    expect(execute).not.toHaveBeenCalled();
    expect(renewCredential).toHaveBeenCalledTimes(1);
    expect(store.recordFailure).toHaveBeenCalledTimes(1);
  });

  it('logs only a typed renewal failure code, never the raw upstream error text', async () => {
    const renewCredential = vi.fn(async (_input: unknown) => {
      throw new Error('Bearer sk-live-upstream-secret must never be logged');
    });
    const { service } = serviceWith([subscriptionCredential(EXPIRED)], NOW, {
      renewCredential,
      vaultOpen: vi.fn(async() => OAUTH_SECRET),
    });
    const warn = vi.spyOn((service as unknown as { logger: { warn: (message: string) => void } }).logger, 'warn');

    const execution = await service.execute({ auth: AUTH, protocol: 'chatCompletions', body: body() });
    await drain(execution.events);

    expect(warn).toHaveBeenCalledTimes(1);
    const logged = warn.mock.calls[0][0] as string;
    expect(logged).toContain('renewal_failed');
    expect(logged).not.toContain('sk-live-upstream-secret');
  });
});
});

describe('AiGatewayService credential failure version guard', () => {
  const NOW = new Date('2026-07-23T00:00:00.000Z');

  async function drain(events: AsyncIterable<unknown>): Promise<void> {
    for await (const _event of events) {
      // Consume the stream so failure recording runs.
    }
  }

  function kimiBody() {
    return { model: 'kimi-k2', messages: [{ role: 'user', content: 'hello' }], stream: true };
  }

  it('records a failure against the credential version the attempt actually used', async () => {
    const { service, store } = serviceWith([
      credential({
        id: 'kimi_subscription', provider: 'kimi', authMode: 'deviceCodeOAuth',
        models: ['kimi-k2'], version: 4, expiresAt: new Date('2026-07-23T01:00:00.000Z'),
      }),
    ], NOW, {
      renewCredential: vi.fn(async () => false),
      execute: async function*() {
        throw Object.assign(new Error('upstream rejected the credential'), { status: 401 });
        // eslint-disable-next-line no-unreachable
        yield { type: 'response.started', id: 'unreachable' };
      },
    });

    const execution = await service.execute({ auth: AUTH, protocol: 'chatCompletions', body: kimiBody() });
    await expect(drain(execution.events)).rejects.toThrow('upstream rejected the credential');

    // The CAS write must carry the version that was used, never the blanket `undefined` that
    // would let a stale failure clobber a newer replacement row.
    expect(vi.mocked(store.recordFailure!).mock.calls[0][0].expectedVersion).toBe(4);
  });

  it('does not let a delayed failure from an older version disable a newer replacement', async () => {
    const row = credential({
      id: 'kimi_subscription', provider: 'kimi', authMode: 'deviceCodeOAuth',
      models: ['kimi-k2'], version: 1, expiresAt: new Date('2026-07-23T01:00:00.000Z'),
    });
    const registry = createDefaultProviderRegistry();
    // Mirrors the Pod conditional update: a missing expectedVersion means "no guard" and would
    // overwrite whatever row is current, which is exactly the bug this guards against.
    const store: GatewayCredentialStore = {
      listCredentials: vi.fn(async() => [{ ...row }]),
      recordFailure: vi.fn(async(input) => {
        if (input.expectedVersion !== undefined && input.expectedVersion !== row.version) return;
        row.health = 'invalid';
      }),
    };
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => { release = resolve; });
    const execute = vi.fn(async function*() {
      await blocked;
      throw Object.assign(new Error('upstream rejected the credential'), { status: 401 });
      // eslint-disable-next-line no-unreachable
      yield { type: 'response.started', id: 'unreachable' };
    });
    const service = new AiGatewayService({
      deployment: 'cloud',
      registry,
      router: new ModelRouter({
        registry,
        affinityStore: new InMemorySessionAffinityStore({ secret: '0123456789abcdef0123456789abcdef' }),
        credentials: store.listCredentials,
        now: () => NOW,
      }),
      credentials: store,
      vault: { seal: vi.fn(), rewrap: vi.fn(), open: vi.fn(async() => ({ accessToken: 'kimi-access' })) },
      runtimes: { get: vi.fn(() => ({ execute })) } as unknown as ProviderRuntimeRegistry,
      now: () => NOW,
    });

    const execution = await service.execute({ auth: AUTH, protocol: 'chatCompletions', body: kimiBody() });
    const draining = drain(execution.events);
    // A later renewal replaces the row while the older attempt is still in flight.
    row.version = 2;
    release();
    await expect(draining).rejects.toThrow('upstream rejected the credential');

    expect(vi.mocked(store.recordFailure!).mock.calls[0][0].expectedVersion).toBe(1);
    expect(row.health).toBe('healthy');
  });
});

describe('AiGatewayService transient-failure offering scope', () => {
  // Bailian ships a metered `pay-as-you-go` API platform and an included
  // `token-plan` behind the same runtime provider, so a 429 on the included plan
  // must not drift the retry onto metered billing.
  const tokenPlan = (id: string, priority: number) => credential({
    id, provider: 'bailian', models: ['qwen-max'], priority,
    metadata: { offeringId: 'token-plan' },
  });
  const metered = (id: string, priority: number) => credential({
    id, provider: 'bailian', models: ['qwen-max'], priority,
    metadata: { offeringId: 'pay-as-you-go' },
  });
  const rateLimited = (retryAfter = '17') => new GatewayProtocolError('Provider is rate limited', {
    code: 'provider_error',
    status: 429,
    details: { classification: 'rate_limited', retryAfter },
  });

  it('replaces a transient 429 with a same-offering peer and never calls the metered credential', async() => {
    const attempted: string[] = [];
    const fixture = serviceWith(
      [tokenPlan('included_primary', 1), tokenPlan('included_peer', 2), metered('metered', 3)],
      undefined,
      { vaultOpen: vi.fn(async(_principal, credentialIri) => ({ apiKey: credentialIri.split('#')[1] })) },
    );
    (fixture.service as unknown as { runtimes: ProviderRuntimeRegistry }).runtimes = {
      get: vi.fn(() => ({
        execute: vi.fn(async function* (input: ProviderRuntimeExecuteInput) {
          attempted.push(input.apiKey);
          if (input.apiKey === 'included_primary') throw rateLimited();
          yield { type: 'response.started' as const, id: 'resp_1' };
          yield { type: 'response.completed' as const, finishReason: 'stop' };
        }),
      })),
    } as unknown as ProviderRuntimeRegistry;

    await expect(fixture.service.complete({
      auth: AUTH,
      protocol: 'chatCompletions',
      body: { model: 'qwen-max', messages: [{ role: 'user', content: 'hi' }] },
    })).resolves.toBeDefined();
    // The same-offering peer serves the retry; the metered row is never dispatched.
    expect(attempted).toEqual(['included_primary', 'included_peer']);
    expect(vi.mocked(fixture.store.recordFailure!)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(fixture.store.recordFailure!).mock.calls[0][0].credentialId).toBe('included_primary');
  });

  it('preserves the original 429 and its Retry-After when only a different offering remains', async() => {
    const attempted: string[] = [];
    const fixture = serviceWith([tokenPlan('included_primary', 1), metered('metered', 2)]);
    (fixture.service as unknown as { runtimes: ProviderRuntimeRegistry }).runtimes = {
      get: vi.fn(() => ({
        execute: vi.fn(async function* (input: ProviderRuntimeExecuteInput) {
          attempted.push(input.apiKey);
          throw rateLimited();
        }),
      })),
    } as unknown as ProviderRuntimeRegistry;

    await expect(fixture.service.complete({
      auth: AUTH,
      protocol: 'chatCompletions',
      body: { model: 'qwen-max', messages: [{ role: 'user', content: 'hi' }] },
    })).rejects.toMatchObject({
      code: 'provider_error',
      status: 429,
      details: { classification: 'rate_limited', retryAfter: '17' },
    });
    expect(attempted).toEqual(['sk-primary']);
    // The included 429 still cools down; the metered row is never touched.
    expect(vi.mocked(fixture.store.recordFailure!)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(fixture.store.recordFailure!).mock.calls[0][0].credentialId).toBe('included_primary');
  });

  it('keeps ordinary API-key failover working when the catalog proves one offering', async() => {
    const attempted: string[] = [];
    const fixture = serviceWith([
      credential({ id: 'primary', provider: 'openai', models: ['gpt-5'], priority: 1 }),
      credential({ id: 'backup', provider: 'openai', models: ['gpt-5'], priority: 2 }),
    ]);
    (fixture.service as unknown as { runtimes: ProviderRuntimeRegistry }).runtimes = {
      get: vi.fn(() => ({
        execute: vi.fn(async function* (input: ProviderRuntimeExecuteInput) {
          attempted.push(input.apiKey);
          if (input.apiKey === 'sk-primary') throw rateLimited();
          yield { type: 'response.started' as const, id: 'resp_1' };
          yield { type: 'response.completed' as const, finishReason: 'stop' };
        }),
      })),
    } as unknown as ProviderRuntimeRegistry;

    await expect(fixture.service.complete({
      auth: AUTH,
      protocol: 'chatCompletions',
      body: { model: 'gpt-5', messages: [{ role: 'user', content: 'hi' }] },
    })).resolves.toBeDefined();
    expect(attempted).toEqual(['sk-primary', 'sk-backup']);
  });

  it('fails closed on an unresolved declared offering instead of retrying another billing', async() => {
    const attempted: string[] = [];
    // Two Bailian token-plan offerings share the `bailian-token-plan` runtime id,
    // so an id-less row cannot prove which billing it belongs to.
    const fixture = serviceWith([
      credential({ id: 'ambiguous', provider: 'bailian-token-plan', models: ['qwen-max'], priority: 1 }),
      credential({ id: 'token_plan', provider: 'bailian-token-plan', models: ['qwen-max'], priority: 2,
        metadata: { offeringId: 'token-plan' } }),
    ]);
    (fixture.service as unknown as { runtimes: ProviderRuntimeRegistry }).runtimes = {
      get: vi.fn(() => ({
        execute: vi.fn(async function* (input: ProviderRuntimeExecuteInput) {
          attempted.push(input.apiKey);
          throw rateLimited();
        }),
      })),
    } as unknown as ProviderRuntimeRegistry;

    await expect(fixture.service.complete({
      auth: AUTH,
      protocol: 'chatCompletions',
      body: { model: 'qwen-max', messages: [{ role: 'user', content: 'hi' }] },
    })).rejects.toMatchObject({
      code: 'provider_error',
      status: 429,
      details: { classification: 'rate_limited', retryAfter: '17' },
    });
    expect(attempted).toEqual(['sk-primary']);
  });
});

describe('AiGatewayService request-level rotation', () => {
  it('rotates equal-priority same-offering connections across independent requests', async() => {
    const attempted: string[] = [];
    const fixture = serviceWith([
      credential({ id: 'first', provider: 'openai', models: ['gpt-5'], priority: 1 }),
      credential({ id: 'second', provider: 'openai', models: ['gpt-5'], priority: 1 }),
    ], undefined, {
      vaultOpen: vi.fn(async(_principal, credentialIri) => ({ apiKey: credentialIri.split('#')[1] })),
      execute: async function* (input: ProviderRuntimeExecuteInput) {
        attempted.push(input.apiKey);
        yield { type: 'response.started' as const, id: 'resp_1' };
        yield { type: 'response.completed' as const, finishReason: 'stop' };
      },
    });
    for (let count = 0; count < 4; count += 1) {
      await fixture.service.complete({
        auth: AUTH, protocol: 'chatCompletions',
        body: { model: 'gpt-5', messages: [{ role: 'user', content: 'hi' }] },
      });
    }
    expect(attempted).toEqual(['first', 'second', 'first', 'second']);
  });

  it('keeps a lower-priority connection out of the rotation while a best-priority peer is healthy', async() => {
    const attempted: string[] = [];
    const fixture = serviceWith([
      credential({ id: 'first', provider: 'openai', models: ['gpt-5'], priority: 1 }),
      credential({ id: 'second', provider: 'openai', models: ['gpt-5'], priority: 1 }),
      credential({ id: 'lower', provider: 'openai', models: ['gpt-5'], priority: 50 }),
    ], undefined, {
      vaultOpen: vi.fn(async(_principal, credentialIri) => ({ apiKey: credentialIri.split('#')[1] })),
      execute: async function* (input: ProviderRuntimeExecuteInput) {
        attempted.push(input.apiKey);
        yield { type: 'response.started' as const, id: 'resp_1' };
        yield { type: 'response.completed' as const, finishReason: 'stop' };
      },
    });
    for (let count = 0; count < 6; count += 1) {
      await fixture.service.complete({
        auth: AUTH, protocol: 'chatCompletions',
        body: { model: 'gpt-5', messages: [{ role: 'user', content: 'hi' }] },
      });
    }
    expect(attempted).toEqual(['first', 'second', 'first', 'second', 'first', 'second']);
    expect(attempted).not.toContain('lower');
  });

  it('does not rotate a request pinned to an explicit credential', async() => {
    const attempted: string[] = [];
    const fixture = serviceWith([
      credential({ id: 'first', provider: 'openai', models: ['gpt-5'], priority: 1 }),
      credential({ id: 'second', provider: 'openai', models: ['gpt-5'], priority: 1 }),
    ], undefined, {
      vaultOpen: vi.fn(async(_principal, credentialIri) => ({ apiKey: credentialIri.split('#')[1] })),
      execute: async function* (input: ProviderRuntimeExecuteInput) {
        attempted.push(input.apiKey);
        yield { type: 'response.started' as const, id: 'resp_1' };
        yield { type: 'response.completed' as const, finishReason: 'stop' };
      },
    });
    for (let count = 0; count < 2; count += 1) {
      await fixture.service.complete({
        auth: AUTH, protocol: 'chatCompletions',
        body: {
          model: 'gpt-5',
          messages: [{ role: 'user', content: 'hi' }],
          xpod_credential_id: 'second',
        },
      });
    }
    expect(attempted).toEqual(['second', 'second']);
  });
});

describe('AiGatewayService transient-failure endpoint scope', () => {
  const custom = (id: string, priority: number, baseUrl: string, extra: Partial<StoredGatewayCredential> = {}) =>
    credential({
      id, provider: 'custom', models: ['fixture-chat'], priority,
      metadata: { offeringId: 'openai-compatible', baseUrl },
      ...extra,
    });
  const rateLimited = () => new GatewayProtocolError('Provider is rate limited', {
    code: 'provider_error',
    status: 429,
    details: { classification: 'rate_limited', retryAfter: '17' },
  });

  const fixture = (rows: StoredGatewayCredential[], failure = rateLimited) => {
    const attempted: string[] = [];
    const built = serviceWith(rows, undefined, {
      vaultOpen: vi.fn(async(_principal, credentialIri) => ({ apiKey: credentialIri.split('#')[1] })),
      execute: async function* (input: ProviderRuntimeExecuteInput) {
        attempted.push(input.apiKey);
        if (input.apiKey === 'anchor') throw failure();
        yield { type: 'response.started' as const, id: 'resp_1' };
        yield { type: 'response.completed' as const, finishReason: 'stop' };
      },
    });
    return { ...built, attempted };
  };

  it('applies the upstream wait to the original connection and retries on a same-scope peer', async() => {
    const { service, attempted, store } = fixture([
      custom('anchor', 1, 'https://included.example/v1'),
      custom('peer', 2, 'https://included.example/v1'),
    ], () => piResponseError('custom', 429, new Headers({
      'retry-after-ms': '17001',
      'retry-after': '60',
    })));
    await expect(service.complete({
      auth: AUTH, protocol: 'chatCompletions',
      body: { model: 'custom/fixture-chat', messages: [{ role: 'user', content: 'hi' }] },
    })).resolves.toBeDefined();
    expect(attempted).toEqual(['anchor', 'peer']);
    expect(store.recordFailure).toHaveBeenCalledTimes(1);
    const [failure] = vi.mocked(store.recordFailure!).mock.calls[0];
    expect(failure).toMatchObject({ credentialId: 'anchor', failureCode: 'rate_limited' });
    expect(failure.rateLimitResetAt).toEqual(new Date(failure.occurredAt!.getTime() + 18_000));
  });

  it('keeps a quota refusal on the original credential despite a generic throttle code', async() => {
    const { service, attempted } = fixture([
      custom('anchor', 1, 'https://included.example/v1'),
      custom('peer', 2, 'https://included.example/v1'),
    ], () => piResponseError('custom', 429, new Headers({ 'retry-after-ms': '17001' }), JSON.stringify({
      error: { code: 'rate_limit_exceeded', type: 'GoUsageLimitError' },
    })));

    await expect(service.complete({
      auth: AUTH, protocol: 'chatCompletions',
      body: { model: 'custom/fixture-chat', messages: [{ role: 'user', content: 'hi' }] },
    })).rejects.toMatchObject({
      code: 'provider_error',
      status: 429,
      details: { classification: 'quota_exhausted', retryAfter: '18' },
    });
    expect(attempted).toEqual(['anchor']);
  });

  it('preserves the original 429 when the only peer is the same offering on a different endpoint', async() => {
    const { service, attempted } = fixture([
      custom('anchor', 1, 'https://included.example/v1'),
      custom('remote', 2, 'https://alternate.example/v1'),
    ]);
    await expect(service.complete({
      auth: AUTH, protocol: 'chatCompletions',
      body: { model: 'custom/fixture-chat', messages: [{ role: 'user', content: 'hi' }] },
    })).rejects.toMatchObject({
      code: 'provider_error',
      status: 429,
      details: { classification: 'rate_limited', retryAfter: '17' },
    });
    // The alternate destination is never dispatched.
    expect(attempted).toEqual(['anchor']);
  });

  it('bounds the stored explicit runtime endpoint that overrides identical metadata', async() => {
    const { service, attempted } = fixture([
      custom('anchor', 1, 'https://included.example/v1'),
      custom('stored', 2, 'https://included.example/v1',
        { runtimeCredential: { baseUrl: 'https://alternate.example/v1' } }),
    ]);
    await expect(service.complete({
      auth: AUTH, protocol: 'chatCompletions',
      body: { model: 'custom/fixture-chat', messages: [{ role: 'user', content: 'hi' }] },
    })).rejects.toMatchObject({ status: 429, details: { retryAfter: '17' } });
    expect(attempted).toEqual(['anchor']);
  });

  it('bounds a nested runtime endpoint override that metadata.baseUrl does not reveal', async() => {
    const nested = (id: string, priority: number, baseUrl: string) => credential({
      id, provider: 'custom', models: ['fixture-chat'], priority,
      metadata: { offeringId: 'openai-compatible', runtimeCredential: { baseUrl } },
    });
    const { service, attempted } = fixture([
      nested('anchor', 1, 'https://included.example/v1'),
      nested('remote', 2, 'https://alternate.example/v1'),
    ]);
    await expect(service.complete({
      auth: AUTH, protocol: 'chatCompletions',
      body: { model: 'custom/fixture-chat', messages: [{ role: 'user', content: 'hi' }] },
    })).rejects.toMatchObject({ status: 429, details: { retryAfter: '17' } });
    expect(attempted).toEqual(['anchor']);
  });

  it('treats the same normalized endpoint as one scope and the same offering as required', async() => {
    const { service, attempted } = fixture([
      custom('anchor', 1, 'https://included.example/v1'),
      custom('peer', 2, 'https://included.example/v1/'),
    ]);
    await expect(service.complete({
      auth: AUTH, protocol: 'chatCompletions',
      body: { model: 'custom/fixture-chat', messages: [{ role: 'user', content: 'hi' }] },
    })).resolves.toBeDefined();
    expect(attempted).toEqual(['anchor', 'peer']);
  });
});
