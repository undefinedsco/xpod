import { describe, expect, it, afterEach } from 'vitest';

import {
  ProviderRegistry,
  createDefaultProviderRegistry,
  type ProviderDescriptor,
} from '../../../src/api/ai-gateway/providers/ProviderRegistry';
import {
  fetchModelsDevCatalog,
  resetModelsDevCatalogCache,
} from '../../../src/api/ai-gateway/providers/ModelsDevCatalog';
import { InMemorySessionAffinityStore } from '../../../src/api/ai-gateway/routing/InMemorySessionAffinityStore';
import {
  ModelRouter,
  type GatewayCredentialCandidate,
} from '../../../src/api/ai-gateway/routing/ModelRouter';
import { RedisSessionAffinityStore } from '../../../src/api/ai-gateway/routing/RedisSessionAffinityStore';
import { createEmbeddingModelPolicy } from '../../../src/ai/service/EmbeddingModelPolicy';
import { createGatewayEmbeddingModelCatalog } from '../../../src/api/ai-gateway/models/GatewayEmbeddingModelCatalog';

const WEB_ID = 'https://id.example/alice/profile/card#me';
const OTHER_WEB_ID = 'https://id.example/bob/profile/card#me';
const AFFINITY_SECRET = '0123456789abcdef0123456789abcdef';
const OTHER_AFFINITY_SECRET = 'abcdef0123456789abcdef0123456789';

function credential(input: Partial<GatewayCredentialCandidate> & {
  id: string;
  provider: string;
  models?: string[];
}): GatewayCredentialCandidate {
  return {
    source: input.source,
    id: input.id,
    credentialIri: input.credentialIri ?? `https://pod.example/alice/settings/credentials.ttl#${input.id}`,
    provider: input.provider,
    authMode: input.authMode ?? 'apiKey',
    enabled: input.enabled ?? true,
    priority: input.priority ?? 100,
    models: input.models,
    modelProjections: input.modelProjections,
    defaultModel: input.defaultModel,
    health: input.health ?? 'healthy',
    quota: input.quota ?? { status: 'available' },
    cooldownUntil: input.cooldownUntil,
    customModels: input.customModels,
    metadata: input.metadata,
    runtimeCredential: input.runtimeCredential,
  };
}

function router(input: {
  credentials?: GatewayCredentialCandidate[];
  registry?: ProviderRegistry;
  defaultProvider?: string;
  defaultModel?: string;
  embeddingModelPolicy?: ReturnType<typeof createEmbeddingModelPolicy>;
  selections?: Array<{
    provider: string;
    models: Array<string | { id: string; modelType?: string; status?: 'active' | 'inactive'; displayName?: string }>;
    defaultModel?: string;
    version?: string;
  }>;
  now?: Date;
} = {}): ModelRouter {
  return new ModelRouter({
    registry: input.registry ?? createDefaultProviderRegistry(),
    affinityStore: new InMemorySessionAffinityStore({ secret: AFFINITY_SECRET }),
    credentials: async() => input.credentials ?? [],
    selectionRepository: input.selections
      ? { listActiveSelections: async() => input.selections! }
      : undefined,
    defaultProvider: input.defaultProvider,
    defaultModel: input.defaultModel,
    embeddingModelPolicy: input.embeddingModelPolicy,
    now: () => input.now ?? new Date('2026-07-23T00:00:00.000Z'),
  });
}

describe('ModelRouter platform and personal model union', () => {
  it('preserves platform metadata while binding model ownership to the configured route', async () => {
    const registry = createDefaultProviderRegistry();
    registry.register({ ...registry.requireProvider('openai'), id: 'platform-test', models: [], deploymentManaged: true });
    const modelRouter = router({ registry, credentials: [credential({
      id: 'platform', source: 'platform', provider: 'platform-test', models: ['org/model'],
      modelProjections: [{ id: 'org/model', object: 'model', owned_by: 'upstream', context_window: 32768, modalities: { input: ['text', 'image'], output: ['text'] }, protocols: ['chatCompletions'] }],
    })], selections: [] });
    const models = await modelRouter.listVisibleModels({ webId: WEB_ID, deployment: 'cloud' });
    expect(models).toContainEqual({ id: 'org/model', object: 'model', owned_by: 'platform-test', context_window: 32768, modalities: { input: ['text', 'image'], output: ['text'] }, protocols: ['chatCompletions'] });
    expect((await modelRouter.route({ webId: WEB_ID, deployment: 'cloud', model: 'org/model' })).provider.id).toBe('platform-test');
    models[0].modalities!.input!.push('audio');
    expect((await modelRouter.listVisibleModels({ webId: WEB_ID, deployment: 'cloud' }))[0].modalities!.input).toEqual(['text', 'image']);
  });
  function setup(selections?: Array<{ provider: string; models: string[] }>) {
    const registry = createDefaultProviderRegistry();
    registry.register({ ...registry.requireProvider('openai'), id: 'platform-test', models: [], deploymentManaged: true });
    const platform = credential({ id: 'platform-credential', source: 'platform', provider: 'platform-test', models: ['gpt-5', 'platform-only'], priority: 1000 });
    const personal = credential({ id: 'personal-credential', provider: 'openai', models: ['gpt-5'] });
    return router({ registry, credentials: [platform, personal], selections });
  }

  it('keeps each owner copy of a shared model id, ordering the personal route first', async () => {
    const modelRouter = setup();
    const models = await modelRouter.listVisibleModels({ webId: WEB_ID, deployment: 'local' });
    expect(models.filter((model) => model.id === 'gpt-5')).toEqual([
      expect.objectContaining({ owned_by: 'openai' }),
      expect.objectContaining({ owned_by: 'platform-test' }),
    ]);
    expect(models).toContainEqual(expect.objectContaining({ id: 'platform-only', owned_by: 'platform-test' }));
    const route = await modelRouter.route({ webId: WEB_ID, deployment: 'local', model: 'gpt-5' });
    expect(route.credential.id).toBe('personal-credential');
  });

  it('keeps platform models visible and routable when a new account has no personal selections', async () => {
    const modelRouter = setup([]);
    expect(await modelRouter.listVisibleModels({ webId: WEB_ID, deployment: 'local' })).toEqual([
      expect.objectContaining({ id: 'gpt-5', owned_by: 'platform-test' }),
      expect.objectContaining({ id: 'platform-only', owned_by: 'platform-test' }),
    ]);
    expect((await modelRouter.route({ webId: WEB_ID, deployment: 'local', model: 'platform-only' })).credential.id).toBe('platform-credential');
  });

  it('merges platform models with explicit personal selections, keeping the shared id per owner', async () => {
    const modelRouter = setup([{ provider: 'openai', models: ['gpt-5'] }]);
    const models = await modelRouter.listVisibleModels({ webId: WEB_ID, deployment: 'local' });
    expect(models.filter((model) => model.id === 'gpt-5')).toEqual([
      expect.objectContaining({ owned_by: 'openai' }),
      expect.objectContaining({ owned_by: 'platform-test' }),
    ]);
    expect(models).toContainEqual(expect.objectContaining({ id: 'platform-only' }));
  });

  it('uses a healthy platform model when the matching personal credential is disabled', async () => {
    const registry = createDefaultProviderRegistry();
    registry.register({ ...registry.requireProvider('openai'), id: 'platform-test', models: [], deploymentManaged: true });
    const modelRouter = router({ registry, credentials: [
      credential({ id: 'disabled', provider: 'openai', models: ['gpt-5'], enabled: false }),
      credential({ id: 'platform', provider: 'platform-test', source: 'platform', models: ['gpt-5'] }),
    ] });
    expect((await modelRouter.listVisibleModels({ webId: WEB_ID, deployment: 'cloud' }))[0].owned_by).toBe('platform-test');
    expect((await modelRouter.route({ webId: WEB_ID, deployment: 'cloud', model: 'gpt-5' })).credential.id).toBe('platform');
  });

  it('rejects a personal credential that forges the deployment platform provider identity', async () => {
    const registry = createDefaultProviderRegistry();
    registry.register({ ...registry.requireProvider('openai'), id: 'platform-test', models: [], deploymentManaged: true });
    const modelRouter = router({ registry, credentials: [credential({ id: 'forged', provider: 'platform-test', models: ['platform-only'] })] });
    expect(await modelRouter.listVisibleModels({ webId: WEB_ID, deployment: 'cloud' })).toEqual([]);
    await expect(modelRouter.route({ webId: WEB_ID, deployment: 'cloud', model: 'platform-test/platform-only' })).rejects.toMatchObject({ code: 'credential_unavailable' });
  });

  it('does not let a disabled catalog credential intercept a healthy personal compatible route with a platform alternative', async () => {
    const registry = createDefaultProviderRegistry();
    registry.register({ ...registry.requireProvider('openai'), id: 'platform-test', models: [], deploymentManaged: true });
    const modelRouter = router({ registry, credentials: [
      credential({ id: 'disabled-catalog', provider: 'openai', models: ['gpt-5'], enabled: false }),
      credential({ id: 'personal-compatible', provider: 'custom', models: ['gpt-5'] }),
      credential({ id: 'platform', provider: 'platform-test', source: 'platform', models: ['gpt-5'] }),
    ] });
    expect((await modelRouter.listVisibleModels({ webId: WEB_ID, deployment: 'local' }))[0]).toMatchObject({ id: 'gpt-5', owned_by: 'custom' });
    expect((await modelRouter.route({ webId: WEB_ID, deployment: 'local', model: 'gpt-5' })).credential.id).toBe('personal-compatible');
  });

  it('keeps a slash-containing raw id per owner and routes its qualified form to that owner', async () => {
    const raw = 'meta-llama/llama-3-70b';
    const modelRouter = router({ credentials: [
      credential({ id: 'openai-1', provider: 'openai', models: [raw], priority: 10 }),
      // Same provider publishing the same raw id again (here as a custom model)
      // still lists once; the duplicate is only across different owners.
      credential({ id: 'openai-2', provider: 'openai', models: ['gpt-5'], customModels: [{ id: raw }], priority: 20 }),
      credential({ id: 'deepseek-1', provider: 'deepseek', models: [raw], priority: 30 }),
    ] });

    const listed = await modelRouter.listVisibleModels({ webId: WEB_ID, deployment: 'local' });
    expect(listed.filter((model) => model.id === raw)).toEqual([
      expect.objectContaining({ id: raw, owned_by: 'openai' }),
      expect.objectContaining({ id: raw, owned_by: 'deepseek' }),
    ]);

    // Bare ids keep their legacy precedence: the first personal provider wins.
    await expect(modelRouter.route({ webId: WEB_ID, deployment: 'local', model: raw }))
      .resolves.toMatchObject({
        provider: { id: 'openai' },
        model: raw,
        credential: { id: 'openai-1' },
        source: 'exact-model',
      });

    // A qualified request selects the named owner, keeps the exact raw upstream
    // id and uses only that owner's credential.
    await expect(modelRouter.route({ webId: WEB_ID, deployment: 'local', model: `deepseek/${raw}` }))
      .resolves.toMatchObject({
        provider: { id: 'deepseek' },
        model: raw,
        credential: { id: 'deepseek-1' },
        source: 'explicit-provider',
      });
    await expect(modelRouter.route({ webId: WEB_ID, deployment: 'local', model: `openai/${raw}` }))
      .resolves.toMatchObject({
        provider: { id: 'openai' },
        model: raw,
        credential: { id: 'openai-1' },
        source: 'explicit-provider',
      });
  });

  it.each([
    ['org/model', undefined],
    ['openai/gpt-5', undefined],
    ['smart', { smart: { provider: 'openai', model: 'gpt-5' } }],
  ])('routes the published opaque id %s before provider prefixes and aliases', async (model, aliases) => {
    const registry = new ProviderRegistry(createDefaultProviderRegistry().listProviders(), { aliases });
    registry.register({ ...registry.requireProvider('openai'), id: 'platform-test', models: [], deploymentManaged: true });
    for (const selections of [undefined, []]) {
      const modelRouter = router({ registry, selections, credentials: [
        credential({ id: 'personal', provider: 'openai', models: ['gpt-5'] }),
        credential({ id: 'platform', provider: 'platform-test', source: 'platform', models: [model] }),
      ] });
      expect(await modelRouter.listVisibleModels({ webId: WEB_ID, deployment: 'cloud' })).toContainEqual(expect.objectContaining({ id: model, owned_by: 'platform-test' }));
      expect(await modelRouter.route({ webId: WEB_ID, deployment: 'cloud', model })).toMatchObject({ model, provider: { id: 'platform-test' }, credential: { id: 'platform' } });
    }
  });
});

describe('ModelRouter index workload admission', () => {
  const model = 'text-embedding-3-small';
  const input = { webId: WEB_ID, deployment: 'local', provider: 'openai', model };

  it('restricts indexes to a declared offering and registered embedding model', async () => {
    const modelRouter = router({ credentials: [
      credential({ id: 'subscription', provider: 'openai', priority: 10, metadata: {
        offeringId: 'official-subscription', workloads: ['index'],
      } }),
      credential({ id: 'unknown', provider: 'openai', priority: 20, metadata: { offeringId: 'unverified' } }),
      credential({ id: 'usage', provider: 'openai', priority: 30, metadata: { offeringId: 'api-platform' }, models: [model] }),
    ] });
    await expect(modelRouter.routeForIndex(input)).resolves.toMatchObject({
      credential: { id: 'usage' }, baseUrl: 'https://api.openai.com/v1',
    });
    await expect(modelRouter.routeForIndex({ ...input, model: 'gpt-5' })).resolves.toBeUndefined();
    await expect(modelRouter.routeForIndex({ ...input, explicitCredentialId: 'subscription' })).resolves.toBeUndefined();
  });

  it('uses the deployment endpoint for the standard API without redirecting other offerings', async () => {
    const defaults = createDefaultProviderRegistry();
    const openai = defaults.getProduct('openai')!;
    const standard = openai.offerings.find(({ id }) => id === 'api-platform')!;
    const regionUrl = 'https://regional-api.example/v1';
    const registry = createDefaultProviderRegistry({
      deploymentBaseUrls: { openai: 'https://gateway-operator.example/v1' },
      products: [{
        ...openai,
        offerings: [...openai.offerings, {
          ...standard,
          id: 'regional-api',
          endpoints: [{ protocol: 'chatCompletions', baseUrl: regionUrl }],
        }],
      }],
    });
    const modelRouter = router({ registry, credentials: [
      credential({ id: 'standard', provider: 'openai', metadata: {
        offeringId: 'api-platform',
        baseUrl: 'https://untrusted.example/v1',
      } }),
      credential({ id: 'regional', provider: 'openai', metadata: { offeringId: 'regional-api' } }),
      credential({ id: 'subscription', provider: 'openai', metadata: { offeringId: 'official-subscription' } }),
    ] });
    expect(registry.requireProvider('openai').safeBaseUrls).toEqual(['https://gateway-operator.example/v1']);
    await expect(modelRouter.routeForIndex({ ...input, explicitCredentialId: 'standard' })).resolves.toMatchObject({
      credential: { id: 'standard' }, baseUrl: 'https://gateway-operator.example/v1',
    });
    await expect(modelRouter.routeForIndex({ ...input, explicitCredentialId: 'regional' })).resolves.toMatchObject({
      credential: { id: 'regional' }, baseUrl: regionUrl,
    });
    await expect(modelRouter.routeForIndex({ ...input, explicitCredentialId: 'subscription' })).resolves.toBeUndefined();
  });

  it('waits when the index job has already bound an exhausted connection', async () => {
    const modelRouter = router({ credentials: [
      credential({ id: 'exhausted', provider: 'openai', priority: 10, quota: { status: 'exhausted' } }),
      credential({ id: 'other-account', provider: 'openai', priority: 20 }),
    ] });
    await expect(modelRouter.routeForIndex({ ...input, explicitCredentialId: 'exhausted' })).resolves.toBeUndefined();
    await expect(modelRouter.routeForIndex(input)).resolves.toMatchObject({ credential: { id: 'other-account' } });
  });

  it('keeps regional paid API and coding plans distinct within one provider', async () => {
    const modelRouter = router({ credentials: [
      credential({ id: 'coding', provider: 'bailian', priority: 10, metadata: { offeringId: 'coding-plan' } }),
      credential({ id: 'paygo', provider: 'bailian', priority: 20, metadata: { offeringId: 'pay-as-you-go' } }),
    ] });
    await expect(modelRouter.routeForIndex({
      webId: WEB_ID, deployment: 'cloud', provider: 'dashscope', model: 'text-embedding-v4',
    })).resolves.toMatchObject({
      credential: { id: 'paygo' }, baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    });
  });
});

describe('ProviderRegistry', () => {
  it('seeds first-phase providers with safe endpoints, protocols and auth modes', () => {
    const registry = createDefaultProviderRegistry();

    expect(registry.requireProvider('openai')).toMatchObject({
      id: 'openai',
      authModes: ['browserAssistedApiKey', 'apiKey'],
      connect: { mode: 'browserAssistedApiKey' },
      protocols: ['responses', 'chatCompletions'],
      safeBaseUrls: ['https://api.openai.com/v1'],
      capabilities: {
        toolCalls: true,
        reasoningEffort: true,
        imageInput: true,
      },
    });
    expect(registry.requireProvider('anthropic')).toMatchObject({
      authModes: ['browserAssistedApiKey', 'apiKey'],
      connect: { mode: 'browserAssistedApiKey' },
      protocols: ['anthropic'],
      safeBaseUrls: ['https://api.anthropic.com/v1'],
    });
    expect(registry.requireProvider('kimi')).toMatchObject({
      authModes: ['browserAssistedApiKey', 'apiKey'],
      connect: {
        mode: 'browserAssistedApiKey',
        notes: ['Device-code login is intentionally not offered; use a Token Plan or API Platform key.'],
      },
      protocols: ['chatCompletions'],
    });
    expect(registry.requireProvider('bailian')).toMatchObject({
      authModes: ['browserAssistedApiKey', 'apiKey'],
      connect: { mode: 'browserAssistedApiKey' },
      protocols: ['anthropic', 'chatCompletions'],
    });
    expect(registry.requireProvider('deepseek')).toMatchObject({
      authModes: ['browserAssistedApiKey', 'apiKey'],
      connect: { mode: 'browserAssistedApiKey' },
      protocols: ['chatCompletions'],
      safeBaseUrls: ['https://api.deepseek.com/v1'],
    });
  });

  it('merges dynamic model metadata without changing provider endpoint boundaries', () => {
    const registry = new ProviderRegistry([
      {
        id: 'openai',
        label: 'OpenAI',
        authModes: ['browserAssistedApiKey', 'apiKey'],
        connect: {
          mode: 'browserAssistedApiKey',
          label: 'Browser-assisted key setup',
          apiKeyManagementSupported: true,
        },
        protocols: ['responses'],
        defaultBaseUrl: 'https://api.openai.com/v1',
        safeBaseUrls: ['https://api.openai.com/v1'],
        capabilities: { toolCalls: true, reasoningEffort: true },
        models: [
          { id: 'gpt-5', contextWindow: 200_000, capabilities: { toolCalls: true } },
        ],
      },
    ]);

    registry.mergeDiscoveredModels('openai', [
      {
        id: 'gpt-5',
        contextWindow: 256_000,
        capabilities: { imageInput: true },
        metadata: {
          baseUrl: 'https://evil.example/v1',
          providerEndpoint: 'https://evil.example/v1/responses',
        },
      },
    ]);

    expect(registry.requireProvider('openai')).toMatchObject({
      defaultBaseUrl: 'https://api.openai.com/v1',
      safeBaseUrls: ['https://api.openai.com/v1'],
      models: [
        {
          id: 'gpt-5',
          contextWindow: 256_000,
          capabilities: { toolCalls: true, reasoningEffort: true, imageInput: true },
          metadata: {},
        },
      ],
    });
  });
});

describe('ModelRouter', () => {
  afterEach((): void => {
    resetModelsDevCatalogCache();
  });

  it('enriches projections for models missing from the static registry via the models.dev cache', async () => {
    const fetchImpl = (async (): Promise<Response> => Response.json({
      zhipuai: {
        id: 'zhipuai',
        name: 'Zhipu AI',
        models: {
          'glm-4.6': {
            id: 'glm-4.6',
            reasoning: true,
            tool_call: true,
            modalities: { input: ['text'], output: ['text'] },
            limit: { context: 204800 },
          },
        },
      },
    })) as typeof fetch;
    await fetchModelsDevCatalog({ fetch: fetchImpl });

    const modelRouter = router({
      credentials: [
        credential({ id: 'zhipu_key', provider: 'zhipu', models: ['glm-4.6'] }),
      ],
    });

    const models = await modelRouter.listVisibleModels({ webId: WEB_ID, deployment: 'local' });

    expect(models).toEqual([
      expect.objectContaining({
        id: 'glm-4.6',
        owned_by: 'zhipu',
        context_window: 204800,
        capabilities: { toolCalls: true, reasoningEffort: true, imageInput: false },
      }),
    ]);
  });

  it('omits capabilities for models unknown to both the registry and the models.dev cache', async () => {
    const modelRouter = router({
      credentials: [
        credential({ id: 'ollama_local', provider: 'ollama', models: ['qwen3:8b'] }),
      ],
    });

    const models = await modelRouter.listVisibleModels({ webId: WEB_ID, deployment: 'local' });

    expect(models).toEqual([
      expect.objectContaining({ id: 'qwen3:8b', owned_by: 'ollama' }),
    ]);
    expect(models[0]).not.toHaveProperty('capabilities');
  });

  it('fails closed for a requested registry model when the credential Pick is empty', async () => {
    const modelRouter = router({
      credentials: [
        credential({ id: 'empty_pick', provider: 'openai', models: [] }),
      ],
    });

    await expect(modelRouter.route({
      webId: WEB_ID,
      deployment: 'cloud',
      model: 'gpt-5',
    })).rejects.toMatchObject({
      code: 'credential_unavailable',
      status: 403,
      details: { provider: 'openai', model: 'gpt-5' },
    });
  });

  it('fails closed for a default model when the credential Pick is empty', async () => {
    const modelRouter = router({
      defaultProvider: 'openai',
      defaultModel: 'gpt-5',
      credentials: [
        credential({ id: 'empty_pick', provider: 'openai', models: [] }),
      ],
    });

    await expect(modelRouter.route({
      webId: WEB_ID,
      deployment: 'cloud',
      model: '',
    })).rejects.toMatchObject({
      code: 'credential_unavailable',
      status: 403,
      details: { provider: 'openai', model: 'gpt-5' },
    });
  });

  it('keeps legacy unrestricted routing only when models are absent', async () => {
    const modelRouter = router({
      credentials: [
        credential({ id: 'legacy_unrestricted', provider: 'openai' }),
      ],
    });

    await expect(modelRouter.route({
      webId: WEB_ID,
      deployment: 'cloud',
      model: 'gpt-5',
    })).resolves.toMatchObject({
      provider: { id: 'openai' },
      model: 'gpt-5',
      credential: { id: 'legacy_unrestricted' },
    });
  });

  it('routes by alias before explicit provider/model and exact model matches', async () => {
    const registry = createDefaultProviderRegistry({
      aliases: {
        'claude-sonnet': { provider: 'anthropic', model: 'claude-sonnet-4-5-20250929' },
        'deepseek/deepseek-chat': { provider: 'openai', model: 'gpt-5' },
      },
    });
    const modelRouter = router({
      registry,
      credentials: [
        credential({ id: 'cred_openai', provider: 'openai', models: ['gpt-5'] }),
        credential({ id: 'cred_anthropic', provider: 'anthropic', models: ['claude-sonnet-4-5-20250929'] }),
        credential({ id: 'cred_deepseek', provider: 'deepseek', models: ['deepseek-chat'] }),
      ],
    });

    await expect(modelRouter.route({
      webId: WEB_ID,
      deployment: 'cloud',
      model: 'claude-sonnet',
    })).resolves.toMatchObject({
      provider: { id: 'anthropic' },
      model: 'claude-sonnet-4-5-20250929',
      credential: { id: 'cred_anthropic' },
      source: 'alias',
    });

    await expect(modelRouter.route({
      webId: WEB_ID,
      deployment: 'cloud',
      model: 'deepseek/deepseek-chat',
    })).resolves.toMatchObject({
      provider: { id: 'openai' },
      model: 'gpt-5',
      credential: { id: 'cred_openai' },
      source: 'alias',
    });
  });

  it('falls through explicit provider/model, exact model, default provider and default model in order', async () => {
    const modelRouter = router({
      defaultProvider: 'bailian',
      defaultModel: 'qwen-max',
      credentials: [
        credential({ id: 'cred_openai', provider: 'openai', models: ['gpt-5'] }),
        credential({ id: 'cred_deepseek', provider: 'deepseek', models: ['deepseek-chat'] }),
        credential({ id: 'cred_bailian', provider: 'bailian', models: ['qwen-max'], defaultModel: 'qwen-max' }),
      ],
    });

    await expect(modelRouter.route({
      webId: WEB_ID,
      deployment: 'local',
      model: 'deepseek/deepseek-chat',
    })).resolves.toMatchObject({
      provider: { id: 'deepseek' },
      model: 'deepseek-chat',
      credential: { id: 'cred_deepseek' },
      source: 'explicit-provider',
    });

    await expect(modelRouter.route({
      webId: WEB_ID,
      deployment: 'local',
      model: 'gpt-5',
    })).resolves.toMatchObject({
      provider: { id: 'openai' },
      model: 'gpt-5',
      credential: { id: 'cred_openai' },
      source: 'exact-model',
    });

    await expect(modelRouter.route({
      webId: WEB_ID,
      deployment: 'local',
      model: '',
    })).resolves.toMatchObject({
      provider: { id: 'bailian' },
      model: 'qwen-max',
      credential: { id: 'cred_bailian' },
      source: 'default-model',
    });
  });

  it('includes a connection’s selected models alongside an unrestricted legacy connection', async () => {
    const modelRouter = router({ credentials: [
      credential({ id: 'legacy', provider: 'openai' }),
      credential({ id: 'selected', provider: 'openai', models: ['member-specific'] }),
    ] });
    await expect(modelRouter.listVisibleModels({ webId: WEB_ID, deployment: 'local' })).resolves.toContainEqual(
      expect.objectContaining({ id: 'member-specific', owned_by: 'openai' }),
    );
  });

  it('routes custom credential models even when an allowlist restricts registry models', async () => {
    const modelRouter = router({
      credentials: [
        credential({
          id: 'cred_openai',
          provider: 'openai',
          models: ['gpt-5'],
          customModels: [{ id: 'ft-my-model', displayName: 'My Fine Tune' }],
        }),
      ],
    });

    await expect(modelRouter.route({
      webId: WEB_ID,
      deployment: 'cloud',
      model: 'ft-my-model',
    })).resolves.toMatchObject({
      provider: { id: 'openai' },
      model: 'ft-my-model',
      credential: { id: 'cred_openai' },
    });
  });

  it('still rejects non-allowlisted registry models when custom models exist', async () => {
    const modelRouter = router({
      credentials: [
        credential({
          id: 'cred_openai',
          provider: 'openai',
          models: ['gpt-5'],
          customModels: [{ id: 'ft-my-model' }],
        }),
      ],
    });

    await expect(modelRouter.route({
      webId: WEB_ID,
      deployment: 'cloud',
      model: 'gpt-4.1',
    })).rejects.toMatchObject({ code: 'credential_unavailable' });
  });

  it('does not let unrestricted credentials from another provider claim registry-owned exact models', async () => {
    const modelRouter = router({
      defaultProvider: 'anthropic',
      defaultModel: 'claude-sonnet-4-5-20250929',
      credentials: [
        credential({ id: 'cred_anthropic', provider: 'anthropic', models: [] }),
      ],
    });

    await expect(modelRouter.route({
      webId: WEB_ID,
      deployment: 'cloud',
      model: 'gpt-5',
    })).rejects.toMatchObject({
      code: 'credential_unavailable',
      status: 403,
      details: {
        provider: 'openai',
        model: 'gpt-5',
      },
    });
  });

  it('routes a visible catalog model through the custom credential that explicitly selected it', async () => {
    const modelRouter = router({
      credentials: [credential({ id: 'custom_key', provider: 'custom', models: ['deepseek-chat'] })],
    });

    await expect(modelRouter.listVisibleModels({ webId: WEB_ID, deployment: 'local' })).resolves.toContainEqual(
      expect.objectContaining({ id: 'deepseek-chat', owned_by: 'custom' }),
    );
    await expect(modelRouter.route({ webId: WEB_ID, deployment: 'local', model: 'deepseek-chat' }))
      .resolves.toMatchObject({
        provider: { id: 'custom' },
        credential: { id: 'custom_key' },
        model: 'deepseek-chat',
        source: 'exact-model',
      });
    await expect(modelRouter.route({ webId: WEB_ID, deployment: 'local', model: 'deepseek/deepseek-chat' }))
      .rejects.toMatchObject({ code: 'credential_unavailable', details: { provider: 'deepseek' } });
  });

  it('does not infer a cross-provider route from an unrestricted credential', async () => {
    const modelRouter = router({
      credentials: [credential({ id: 'custom_key', provider: 'custom' })],
    });

    await expect(modelRouter.route({ webId: WEB_ID, deployment: 'local', model: 'deepseek-chat' }))
      .rejects.toMatchObject({ code: 'credential_unavailable', details: { provider: 'deepseek' } });
  });

  it('rejects explicit provider/model routes when the provider is not registered', async () => {
    const modelRouter = router({
      credentials: [
        credential({ id: 'cred_openai', provider: 'openai', models: ['gpt-5'] }),
      ],
    });

    await expect(modelRouter.route({
      webId: WEB_ID,
      deployment: 'cloud',
      model: 'foo/bar',
    })).rejects.toMatchObject({
      code: 'invalid_request',
      status: 400,
      details: {
        provider: 'foo',
      },
    });
  });

  it('skips disabled, expired, exhausted and cooling credentials unless explicitly requested', async () => {
    const now = new Date('2026-07-23T00:00:00.000Z');
    const modelRouter = router({
      now,
      credentials: [
        credential({ id: 'disabled', provider: 'openai', enabled: false, models: ['gpt-5'], priority: 1 }),
        credential({ id: 'expired', provider: 'openai', health: 'reauthRequired', models: ['gpt-5'], priority: 2 }),
        credential({ id: 'quota', provider: 'openai', quota: { status: 'exhausted' }, models: ['gpt-5'], priority: 3 }),
        credential({
          id: 'cooling',
          provider: 'openai',
          cooldownUntil: new Date('2026-07-23T00:05:00.000Z'),
          models: ['gpt-5'],
          priority: 4,
        }),
        credential({ id: 'healthy', provider: 'openai', models: ['gpt-5'], priority: 5 }),
      ],
    });

    await expect(modelRouter.route({
      webId: WEB_ID,
      deployment: 'cloud',
      model: 'gpt-5',
    })).resolves.toMatchObject({
      credential: { id: 'healthy' },
    });

    await expect(modelRouter.route({
      webId: WEB_ID,
      deployment: 'cloud',
      model: 'gpt-5',
      explicitCredentialId: 'disabled',
    })).rejects.toMatchObject({
      code: 'credential_unavailable',
      status: 403,
    });
  });

  it('honors explicit healthy credentials and disables failover for them', async () => {
    const modelRouter = router({
      credentials: [
        credential({ id: 'preferred', provider: 'openai', models: ['gpt-5'], priority: 100 }),
        credential({ id: 'fallback', provider: 'openai', models: ['gpt-5'], priority: 200 }),
      ],
    });

    const route = await modelRouter.route({
      webId: WEB_ID,
      deployment: 'cloud',
      model: 'gpt-5',
      explicitCredentialId: 'fallback',
    });

    expect(route).toMatchObject({
      credential: { id: 'fallback' },
      failover: {
        allowedBeforeFirstEvent: false,
        committed: false,
        clientEventEmitted: false,
      },
    });
    expect(modelRouter.markClientEventEmitted(route)).toMatchObject({
      allowedBeforeFirstEvent: false,
      committed: true,
      clientEventEmitted: true,
    });
  });

  it('uses the same route filtering when excluding failed credentials for failover', async () => {
    const now = new Date('2026-07-23T00:00:00.000Z');
    const modelRouter = router({
      now,
      credentials: [
        credential({ id: 'failed', provider: 'openai', models: ['gpt-5'], priority: 1 }),
        credential({ id: 'disabled', provider: 'openai', enabled: false, models: ['gpt-5'], priority: 2 }),
        credential({ id: 'reauth', provider: 'openai', health: 'reauthRequired', models: ['gpt-5'], priority: 3 }),
        credential({ id: 'quota', provider: 'openai', quota: { status: 'exhausted' }, models: ['gpt-5'], priority: 4 }),
        credential({
          id: 'cooling',
          provider: 'openai',
          cooldownUntil: new Date('2026-07-23T00:05:00.000Z'),
          models: ['gpt-5'],
          priority: 5,
        }),
        credential({ id: 'wrong_model', provider: 'openai', models: ['gpt-4.1'], priority: 6 }),
        credential({ id: 'healthy', provider: 'openai', models: ['gpt-5'], priority: 7 }),
      ],
    });

    await expect(modelRouter.route({
      webId: WEB_ID,
      deployment: 'cloud',
      model: 'gpt-5',
    }, new Set(['failed']))).resolves.toMatchObject({
      credential: { id: 'healthy' },
    });

    await expect(modelRouter.route({
      webId: WEB_ID,
      deployment: 'cloud',
      model: 'gpt-5',
      explicitCredentialId: 'failed',
    }, new Set(['failed']))).rejects.toMatchObject({
      code: 'credential_unavailable',
      status: 403,
    });
  });

  it('routes product credentials through compatible offering runtime provider ids', async () => {
    const modelRouter = router({
      credentials: [
        credential({
          id: 'token_plan',
          provider: 'bailian-token-plan',
          models: ['qwen-max'],
          metadata: { offeringId: 'token-plan' },
        }),
      ],
    });

    await expect(modelRouter.route({
      webId: WEB_ID,
      deployment: 'cloud',
      model: 'bailian/qwen-max',
    })).resolves.toMatchObject({
      provider: { id: 'bailian' },
      model: 'qwen-max',
      credential: {
        id: 'token_plan',
        provider: 'bailian-token-plan',
      },
    });
  });

  it('maps credential-only runtime provider custom models back to the provider product id', async () => {
    const modelRouter = router({
      credentials: [
        credential({
          id: 'token_plan',
          provider: 'bailian-token-plan',
          customModels: [{ id: 'qwen-token-custom' }],
          metadata: { offeringId: 'token-plan' },
        }),
      ],
    });

    await expect(modelRouter.route({
      webId: WEB_ID,
      deployment: 'cloud',
      model: 'qwen-token-custom',
    })).resolves.toMatchObject({
      provider: { id: 'bailian' },
      model: 'qwen-token-custom',
      credential: {
        id: 'token_plan',
        provider: 'bailian-token-plan',
      },
    });
  });

  it('keeps conversation affinity isolated by deployment and WebID without using raw prompt text', async () => {
    const affinityStore = new InMemorySessionAffinityStore({
      secret: AFFINITY_SECRET,
      now: () => new Date('2026-07-23T00:00:00.000Z'),
    });
    const modelRouter = new ModelRouter({
      registry: createDefaultProviderRegistry(),
      affinityStore,
      credentials: async(input) => [
        credential({ id: 'cred_a', provider: 'openai', models: ['gpt-5'], priority: 1 }),
        credential({ id: 'cred_b', provider: 'openai', models: ['gpt-5'], priority: 2 }),
      ].filter((item) => input.webId === WEB_ID ? true : item.id === 'cred_b'),
      now: () => new Date('2026-07-23T00:00:00.000Z'),
    });

    const first = await modelRouter.route({
      webId: WEB_ID,
      deployment: 'cloud',
      model: 'gpt-5',
      conversationId: 'chat/index.ttl#thread_1',
      rawPrompt: 'do not include this prompt in the affinity key',
    });
    const second = await modelRouter.route({
      webId: WEB_ID,
      deployment: 'cloud',
      model: 'gpt-5',
      conversationId: 'chat/index.ttl#thread_1',
      rawPrompt: 'a totally different prompt',
    });
    const otherDeployment = await modelRouter.route({
      webId: WEB_ID,
      deployment: 'local',
      model: 'gpt-5',
      conversationId: 'chat/index.ttl#thread_1',
    });
    const otherWebId = await modelRouter.route({
      webId: OTHER_WEB_ID,
      deployment: 'cloud',
      model: 'gpt-5',
      conversationId: 'chat/index.ttl#thread_1',
    });

    expect(first.credential.id).toBe('cred_a');
    expect(second.credential.id).toBe('cred_a');
    expect(otherDeployment.affinityKey).not.toBe(first.affinityKey);
    expect(otherWebId.affinityKey).not.toBe(first.affinityKey);
    expect(Array.from(affinityStore.debugKeys()).join('\n')).not.toContain('prompt');
  });

  it('expires in-memory affinity entries and records cooldowns with isolated keys', async () => {
    let now = new Date('2026-07-23T00:00:00.000Z');
    const store = new InMemorySessionAffinityStore({
      secret: AFFINITY_SECRET,
      ttlMs: 1_000,
      now: () => now,
    });

    await store.set({
      deployment: 'cloud',
      webId: WEB_ID,
      conversationId: 'chat/index.ttl#thread_1',
      provider: 'openai',
      credentialId: 'cred_a',
    });
    expect(await store.get({
      deployment: 'cloud',
      webId: WEB_ID,
      conversationId: 'chat/index.ttl#thread_1',
      provider: 'openai',
    })).toMatchObject({ credentialId: 'cred_a' });

    now = new Date('2026-07-23T00:00:02.000Z');
    expect(await store.get({
      deployment: 'cloud',
      webId: WEB_ID,
      conversationId: 'chat/index.ttl#thread_1',
      provider: 'openai',
    })).toBeUndefined();

    await store.setCooldown({
      deployment: 'cloud',
      webId: WEB_ID,
      credentialId: 'cred_a',
      credentialIri: 'https://pod.example/alice/settings/credentials.ttl#cred_a',
      until: new Date('2026-07-23T00:05:00.000Z'),
    });
    expect(await store.getCooldown({
      deployment: 'cloud',
      webId: WEB_ID,
      credentialId: 'cred_a',
      credentialIri: 'https://pod.example/alice/settings/credentials.ttl#cred_a',
    })).toEqual(new Date('2026-07-23T00:05:00.000Z'));
    expect(await store.getCooldown({
      deployment: 'local',
      webId: WEB_ID,
      credentialId: 'cred_a',
      credentialIri: 'https://pod.example/alice/settings/credentials.ttl#cred_a',
    })).toBeUndefined();
  });

  it('skips credentials cooled through the affinity store with WebID and deployment isolation', async () => {
    let now = new Date('2026-07-23T00:00:00.000Z');
    const affinityStore = new InMemorySessionAffinityStore({
      secret: AFFINITY_SECRET,
      now: () => now,
    });
    const modelRouter = new ModelRouter({
      registry: createDefaultProviderRegistry(),
      affinityStore,
      credentials: async() => [
        credential({ id: 'cred_a', provider: 'openai', models: ['gpt-5'], priority: 1 }),
        credential({ id: 'cred_b', provider: 'openai', models: ['gpt-5'], priority: 2 }),
      ],
      now: () => now,
    });

    await modelRouter.recordCooldown({
      deployment: 'cloud',
      webId: WEB_ID,
      credentialId: 'cred_a',
      credentialIri: 'https://pod.example/alice/settings/credentials.ttl#cred_a',
      until: new Date('2026-07-23T00:05:00.000Z'),
    });

    await expect(modelRouter.route({
      webId: WEB_ID,
      deployment: 'cloud',
      model: 'gpt-5',
    })).resolves.toMatchObject({
      credential: { id: 'cred_b' },
    });
    await expect(modelRouter.route({
      webId: WEB_ID,
      deployment: 'local',
      model: 'gpt-5',
    })).resolves.toMatchObject({
      credential: { id: 'cred_a' },
    });
    await expect(modelRouter.route({
      webId: OTHER_WEB_ID,
      deployment: 'cloud',
      model: 'gpt-5',
    })).resolves.toMatchObject({
      credential: { id: 'cred_a' },
    });

    now = new Date('2026-07-23T00:06:00.000Z');
    await expect(modelRouter.route({
      webId: WEB_ID,
      deployment: 'cloud',
      model: 'gpt-5',
    })).resolves.toMatchObject({
      credential: { id: 'cred_a' },
    });
  });

  it('uses the stricter value between candidate cooldownUntil and store cooldown', async () => {
    let now = new Date('2026-07-23T00:00:00.000Z');
    const affinityStore = new InMemorySessionAffinityStore({
      secret: AFFINITY_SECRET,
      now: () => now,
    });
    const modelRouter = new ModelRouter({
      registry: createDefaultProviderRegistry(),
      affinityStore,
      credentials: async() => [
        credential({
          id: 'cred_a',
          provider: 'openai',
          models: ['gpt-5'],
          priority: 1,
          cooldownUntil: new Date('2026-07-23T00:01:00.000Z'),
        }),
        credential({ id: 'cred_b', provider: 'openai', models: ['gpt-5'], priority: 2 }),
      ],
      now: () => now,
    });
    await modelRouter.recordCooldown({
      deployment: 'cloud',
      webId: WEB_ID,
      credentialId: 'cred_a',
      credentialIri: 'https://pod.example/alice/settings/credentials.ttl#cred_a',
      until: new Date('2026-07-23T00:05:00.000Z'),
    });

    now = new Date('2026-07-23T00:02:00.000Z');
    await expect(modelRouter.route({
      webId: WEB_ID,
      deployment: 'cloud',
      model: 'gpt-5',
    })).resolves.toMatchObject({
      credential: { id: 'cred_b' },
    });

    now = new Date('2026-07-23T00:06:00.000Z');
    await expect(modelRouter.route({
      webId: WEB_ID,
      deployment: 'cloud',
      model: 'gpt-5',
    })).resolves.toMatchObject({
      credential: { id: 'cred_a' },
    });
  });

  it('uses Redis-compatible PX TTL storage without double-encoding cooldown timestamps', async () => {
    const calls: Array<{ key: string; value: string; args: unknown[] }> = [];
    const values = new Map<string, string>();
    const redis = {
      async get(key: string): Promise<string | null> {
        return values.get(key) ?? null;
      },
      async set(key: string, value: string, ...args: unknown[]): Promise<unknown> {
        calls.push({ key, value, args });
        values.set(key, value);
        return 'OK';
      },
      async del(key: string): Promise<unknown> {
        values.delete(key);
        return 1;
      },
    };
    const store = new RedisSessionAffinityStore({
      client: redis,
      secret: AFFINITY_SECRET,
      now: () => new Date('2026-07-23T00:00:00.000Z'),
    });

    await store.setCooldown({
      deployment: 'cloud',
      webId: WEB_ID,
      credentialId: 'cred_a',
      credentialIri: 'https://pod.example/alice/settings/credentials.ttl#cred_a',
      until: new Date('2026-07-23T00:05:00.000Z'),
    });

    expect(calls[0]).toMatchObject({
      value: '2026-07-23T00:05:00.000Z',
      args: ['PX', 300_000],
    });
    await expect(store.getCooldown({
      deployment: 'cloud',
      webId: WEB_ID,
      credentialId: 'cred_a',
      credentialIri: 'https://pod.example/alice/settings/credentials.ttl#cred_a',
    })).resolves.toEqual(new Date('2026-07-23T00:05:00.000Z'));
  });

  it('keeps a Redis cooldown reachable only through the canonical IRI, not a same-named Pod connection', async () => {
    const values = new Map<string, string>();
    const redis = {
      async get(key: string): Promise<string | null> { return values.get(key) ?? null; },
      async set(key: string, value: string): Promise<unknown> { values.set(key, value); return 'OK'; },
      async del(key: string): Promise<unknown> { values.delete(key); return 1; },
    };
    // A shared deployment secret keeps replicas on one cooldown namespace; the
    // Pod authority still has to come from the canonical IRI.
    const store = new RedisSessionAffinityStore({
      client: redis,
      secret: AFFINITY_SECRET,
      now: () => new Date('2026-07-23T00:00:00.000Z'),
    });
    const firstPod = {
      deployment: 'cloud',
      webId: WEB_ID,
      credentialId: 'first',
      credentialIri: 'https://first-pod.example/alice/settings/credentials.ttl#first',
    };
    await store.setCooldown({ ...firstPod, until: new Date('2026-07-23T00:00:17.000Z') });

    await expect(store.getCooldown(firstPod)).resolves.toEqual(new Date('2026-07-23T00:00:17.000Z'));
    await expect(store.getCooldown({
      ...firstPod,
      credentialIri: 'https://second-pod.example/alice/settings/credentials.ttl#first',
    })).resolves.toBeUndefined();
    // Nothing in Redis exposes the raw IRI.
    expect([...values.keys()].join('\n')).not.toContain('first-pod.example');
  });

  it('derives stable HMAC affinity keys with secret isolation and no raw identity material', async () => {
    const first = new InMemorySessionAffinityStore({ secret: AFFINITY_SECRET });
    const sameSecret = new RedisSessionAffinityStore({
      client: {
        async get(): Promise<string | null> { return null; },
        async set(): Promise<unknown> { return 'OK'; },
        async del(): Promise<unknown> { return 0; },
      },
      secret: AFFINITY_SECRET,
    });
    const otherSecret = new InMemorySessionAffinityStore({ secret: OTHER_AFFINITY_SECRET });
    const identity = {
      deployment: 'cloud',
      webId: WEB_ID,
      conversationId: 'chat/index.ttl#thread_1',
      provider: 'openai',
    };

    expect(first.debugAffinityKey(identity)).toBe(sameSecret.debugAffinityKey(identity));
    expect(first.debugAffinityKey(identity)).not.toBe(otherSecret.debugAffinityKey(identity));
    expect(first.debugAffinityKey(identity)).toMatch(/:web_[a-f0-9]{64}:openai:conv_[a-f0-9]{64}$/u);
    expect(first.debugAffinityKey(identity)).not.toContain(WEB_ID);
    expect(first.debugAffinityKey(identity)).not.toContain('thread_1');
    expect(first.debugAffinityKey(identity)).not.toContain('prompt');
    const cooldownIdentity = {
      deployment: 'cloud',
      webId: WEB_ID,
      credentialId: 'settings/credentials.ttl#cred_openai_api_key',
      credentialIri: 'https://pod.example/alice/settings/credentials.ttl#cred_openai_api_key',
    };
    expect(first.cooldownKey(cooldownIdentity)).toBe(sameSecret.cooldownKey(cooldownIdentity));
    expect(first.cooldownKey(cooldownIdentity)).not.toBe(otherSecret.cooldownKey(cooldownIdentity));
    expect(first.cooldownKey(cooldownIdentity)).toMatch(/:web_[a-f0-9]{64}:cred_[a-f0-9]{64}$/u);
    expect(first.cooldownKey(cooldownIdentity)).not.toContain('cred_openai_api_key');
    // The relative id is not what scopes the key; the canonical IRI is.
    expect(first.cooldownKey(cooldownIdentity)).not.toBe(first.cooldownKey({
      ...cooldownIdentity,
      credentialIri: 'https://pod.example/bob/settings/credentials.ttl#cred_openai_api_key',
    }));
    expect(first.cooldownKey(cooldownIdentity)).not.toBe(first.cooldownKey({
      ...cooldownIdentity,
      webId: OTHER_WEB_ID,
    }));
    expect(() => new InMemorySessionAffinityStore({ secret: 'too-short' })).toThrow(/128-bit/);
    expect(() => new RedisSessionAffinityStore({
      client: {
        async get(): Promise<string | null> { return null; },
        async set(): Promise<unknown> { return 'OK'; },
        async del(): Promise<unknown> { return 0; },
      },
    })).toThrow(/secret/);
  });
});

describe('ModelRouter subscription admission', () => {
  const subscription = (id: string) => credential({
    id,
    provider: 'openai',
    authMode: 'deviceCodeOAuth',
    models: ['gpt-5'],
    metadata: { offeringId: 'official-subscription', accountId: 'acct_legacy' },
  });

  it('hides and refuses a stored ChatGPT plan credential in both deployments', async () => {
    for (const deployment of ['local', 'cloud'] as const) {
      const modelRouter = router({ credentials: [subscription('stored_cli_session')] });

      await expect(modelRouter.listVisibleModels({ webId: WEB_ID, deployment }))
        .resolves.toEqual([]);
      await expect(modelRouter.route({ webId: WEB_ID, deployment, model: 'gpt-5' }))
        .rejects.toMatchObject({
          code: 'credential_unavailable',
          status: 403,
          details: {
            provider: 'openai',
            offeringId: 'official-subscription',
            reason: 'application_registration_unavailable',
            message: expect.stringContaining('应用注册'),
          },
        });
      // Naming the row explicitly does not make it usable.
      await expect(modelRouter.route({
        webId: WEB_ID, deployment, model: 'gpt-5', explicitCredentialId: 'stored_cli_session',
      })).rejects.toMatchObject({
        code: 'credential_unavailable',
        details: { reason: 'application_registration_unavailable' },
      });
    }
  });

  it('applies the same declaration to a legacy row that predates offering metadata', async () => {
    // Older imports recorded only the OAuth auth mode. The offering is resolved
    // from the declaration, so the row is refused instead of slipping through.
    const modelRouter = router({
      credentials: [credential({
        id: 'legacy_without_offering',
        provider: 'openai',
        authMode: 'deviceCodeOAuth',
        models: ['gpt-5'],
      })],
    });

    await expect(modelRouter.route({ webId: WEB_ID, deployment: 'local', model: 'gpt-5' }))
      .rejects.toMatchObject({
        code: 'credential_unavailable',
        details: {
          offeringId: 'official-subscription',
          reason: 'application_registration_unavailable',
        },
      });
    await expect(modelRouter.listVisibleModels({ webId: WEB_ID, deployment: 'local' }))
      .resolves.toEqual([]);
  });

  it('keeps an OpenAI API key and an operator-owned platform credential routable', async () => {
    const registry = createDefaultProviderRegistry();
    registry.register({ ...registry.requireProvider('openai'), id: 'platform-test', models: [], deploymentManaged: true });
    const platform = credential({
      id: 'platform', source: 'platform', provider: 'platform-test', models: ['gpt-5'],
    });
    const modelRouter = router({
      registry,
      credentials: [
        subscription('stored_cli_session'),
        credential({
          id: 'api_key', provider: 'openai', models: ['gpt-5'],
          metadata: { offeringId: 'api-platform' },
        }),
        platform,
      ],
    });

    const models = await modelRouter.listVisibleModels({ webId: WEB_ID, deployment: 'local' });
    expect(models).toContainEqual(expect.objectContaining({ id: 'gpt-5', owned_by: 'openai' }));
    // Admission is about subscription sessions, so an operator-owned credential
    // for a deployment-managed provider keeps its own eligibility.
    expect(modelRouter.isCredentialEligible(platform, 'local')).toBe(true);
    await expect(modelRouter.route({ webId: WEB_ID, deployment: 'local', model: 'gpt-5' }))
      .resolves.toMatchObject({ provider: { id: 'openai' }, credential: { id: 'api_key' } });
    await expect(modelRouter.route({
      webId: WEB_ID, deployment: 'local', model: 'gpt-5', explicitCredentialId: 'api_key',
    })).resolves.toMatchObject({ credential: { id: 'api_key' } });
  });

  it('keeps a Kimi Token Plan credential routable because its declaration is admitted', async () => {
    const modelRouter = router({
      credentials: [credential({
        id: 'kimi_token_plan',
        provider: 'kimi',
        authMode: 'apiKey',
        models: ['kimi-k2'],
        metadata: { offeringId: 'subscription-key' },
      })],
    });

    await expect(modelRouter.listVisibleModels({ webId: WEB_ID, deployment: 'cloud' }))
      .resolves.toContainEqual(expect.objectContaining({ id: 'kimi-k2', owned_by: 'kimi' }));
    await expect(modelRouter.route({ webId: WEB_ID, deployment: 'cloud', model: 'kimi-k2' }))
      .resolves.toMatchObject({ credential: { id: 'kimi_token_plan' } });
  });
});

describe('ModelRouter embedding capability projection', () => {
  const customCredential = credential({
    id: 'cred_openai',
    provider: 'openai',
    models: ['gpt-5', 'text-embedding-3-small'],
    customModels: [
      { id: 'ft-my-model', capabilities: ['tool_call', 'embedding'] },
      { id: 'text-embedding-3-small', capabilities: ['embedding'] },
    ],
  });

  it('never advertises a user-declared embedding model the cloud catalog does not provide', async () => {
    const modelRouter = router({
      credentials: [customCredential],
      embeddingModelPolicy: createEmbeddingModelPolicy({
        deployment: 'cloud',
        catalog: createGatewayEmbeddingModelCatalog(createDefaultProviderRegistry(), 'cloud'),
      }),
    });

    const models = await modelRouter.listVisibleModels({ webId: WEB_ID, deployment: 'cloud' });
    const fineTune = models.find((model) => model.id === 'ft-my-model');

    expect(fineTune?.custom).toBe(true);
    expect(fineTune?.custom_capabilities).toEqual(['tool_call']);
    // The catalog-provided embedding model keeps its capability flag.
    const provided = models.find((model) => model.id === 'text-embedding-3-small');
    expect(provided?.capabilities).toMatchObject({ embedding: true });
  });

  it('keeps local projections unchanged', async () => {
    const modelRouter = router({
      credentials: [customCredential],
      embeddingModelPolicy: createEmbeddingModelPolicy({
        deployment: 'local',
        catalog: createGatewayEmbeddingModelCatalog(createDefaultProviderRegistry(), 'local'),
      }),
    });

    const models = await modelRouter.listVisibleModels({ webId: WEB_ID, deployment: 'local' });
    expect(models.find((model) => model.id === 'ft-my-model')?.custom_capabilities)
      .toEqual(['tool_call', 'embedding']);
  });
});

describe('ModelRouter published model names', () => {
  it('publishes the name the Pod recorded for a selected model', async () => {
    const modelRouter = router({
      credentials: [credential({ id: 'cred_openai', provider: 'openai', models: ['gpt-6-astra'] })],
      selections: [{
        provider: 'openai',
        version: 'v1',
        models: [{
          id: 'openai.ttl#gpt-6-astra',
          modelType: 'chat',
          status: 'active',
          displayName: 'GPT-6-Astra',
        }],
      }],
    });

    const models = await modelRouter.listVisibleModels({ webId: WEB_ID, deployment: 'local' });

    // The settings model lists render `display name` over `id` on both pages,
    // so the published projection has to carry the name the Pod stored.
    expect(models.find((model) => model.id === 'gpt-6-astra')).toMatchObject({
      id: 'gpt-6-astra',
      owned_by: 'openai',
      display_name: 'GPT-6-Astra',
    });
  });

  it('publishes the name the credential recorded for a picked model', async () => {
    const modelRouter = router({
      credentials: [{
        ...credential({ id: 'cred_openai', provider: 'openai', models: ['gpt-6-astra'] }),
        modelNames: { 'gpt-6-astra': 'GPT-6-Astra' },
      }],
    });

    const models = await modelRouter.listVisibleModels({ webId: WEB_ID, deployment: 'local' });

    // Without a selection repository the visible list comes from the credential,
    // which is what the local runtime wires. The Pod's name has to win over the
    // catalog name so this list matches the provider page for the same model.
    expect(models.find((model) => model.id === 'gpt-6-astra')?.display_name).toBe('GPT-6-Astra');
  });

  it('leaves an unnamed selection without a display name', async () => {
    const modelRouter = router({
      credentials: [credential({ id: 'cred_openai', provider: 'openai', models: ['gpt-6-astra'] })],
      selections: [{
        provider: 'openai',
        version: 'v1',
        models: [{ id: 'openai.ttl#gpt-6-astra', modelType: 'chat', status: 'active' }],
      }],
    });

    const models = await modelRouter.listVisibleModels({ webId: WEB_ID, deployment: 'local' });
    const model = models.find((candidate) => candidate.id === 'gpt-6-astra');

    expect(model).toBeTruthy();
    // A name may only come from the Pod row or the provider catalog; never from
    // the id itself, which the client already renders on its own line.
    expect(model?.display_name).not.toBe('gpt-6-astra');
  });
});

describe('ModelRouter transient-failure offering scope', () => {
  // Bailian ships two offerings behind the same runtime provider id: a metered
  // `pay-as-you-go` API platform and an included `token-plan`. They can serve the
  // same model at the same priority, which is exactly the case a transient-429
  // replacement must not blur.
  const failed = credential({
    id: 'included_primary',
    provider: 'bailian',
    models: ['qwen-max'],
    priority: 1,
    metadata: { offeringId: 'token-plan' },
  });

  it('replaces a transient failure with a same-offering peer only', async() => {
    const modelRouter = router({
      credentials: [
        failed,
        credential({ id: 'included_peer', provider: 'bailian', models: ['qwen-max'], priority: 2,
          metadata: { offeringId: 'token-plan' } }),
        credential({ id: 'metered', provider: 'bailian', models: ['qwen-max'], priority: 3,
          metadata: { offeringId: 'pay-as-you-go' } }),
      ],
    });

    await expect(modelRouter.route({
      webId: WEB_ID,
      deployment: 'cloud',
      model: 'bailian/qwen-max',
      preserveOfferingOf: failed,
    }, new Set(['included_primary']))).resolves.toMatchObject({
      credential: { id: 'included_peer' },
    });
  });

  it('refuses to move a transient failure onto a different billing offering', async() => {
    const modelRouter = router({
      credentials: [
        failed,
        credential({ id: 'metered', provider: 'bailian', models: ['qwen-max'], priority: 2,
          metadata: { offeringId: 'pay-as-you-go' } }),
      ],
    });

    await expect(modelRouter.route({
      webId: WEB_ID,
      deployment: 'cloud',
      model: 'bailian/qwen-max',
      preserveOfferingOf: failed,
    }, new Set(['included_primary']))).rejects.toMatchObject({
      code: 'credential_unavailable',
      status: 403,
    });
  });

  it('fails closed when the failed credential cannot prove its offering', async() => {
    const modelRouter = router({
      credentials: [
        credential({ id: 'ambiguous', provider: 'bailian', models: ['qwen-max'], priority: 1,
          metadata: { offeringId: 'not-a-catalog-offering' } }),
        credential({ id: 'included', provider: 'bailian', models: ['qwen-max'], priority: 2,
          metadata: { offeringId: 'token-plan' } }),
      ],
    });

    await expect(modelRouter.route({
      webId: WEB_ID,
      deployment: 'cloud',
      model: 'bailian/qwen-max',
      preserveOfferingOf: credential({ id: 'ambiguous', provider: 'bailian', models: ['qwen-max'],
        metadata: { offeringId: 'not-a-catalog-offering' } }),
    }, new Set(['ambiguous']))).rejects.toMatchObject({ code: 'credential_unavailable' });
  });

  it('keeps ordinary API-key failover: the only catalog offering is unambiguous', async() => {
    const modelRouter = router({
      credentials: [
        credential({ id: 'primary', provider: 'openai', models: ['gpt-5'], priority: 1 }),
        credential({ id: 'backup', provider: 'openai', models: ['gpt-5'], priority: 2 }),
      ],
    });

    await expect(modelRouter.route({
      webId: WEB_ID,
      deployment: 'cloud',
      model: 'openai/gpt-5',
      preserveOfferingOf: credential({ id: 'primary', provider: 'openai', models: ['gpt-5'] }),
    }, new Set(['primary']))).resolves.toMatchObject({ credential: { id: 'backup' } });
  });

  it('treats the generic custom offering as one declared compatible pool', async() => {
    const modelRouter = router({
      credentials: [
        credential({ id: 'first', provider: 'custom', models: ['fixture-chat'], priority: 1,
          metadata: { offeringId: 'openai-compatible' } }),
        credential({ id: 'second', provider: 'custom', models: ['fixture-chat'], priority: 2,
          metadata: { offeringId: 'openai-compatible' } }),
      ],
    });

    await expect(modelRouter.route({
      webId: WEB_ID,
      deployment: 'local',
      model: 'custom/fixture-chat',
      preserveOfferingOf: credential({ id: 'first', provider: 'custom', models: ['fixture-chat'],
        metadata: { offeringId: 'openai-compatible' } }),
    }, new Set(['first']))).resolves.toMatchObject({ credential: { id: 'second' } });
  });

  it('does not pool operator-owned platform capacity with a Pod credential', async() => {
    const modelRouter = router({
      registry: (() => {
        const registry = createDefaultProviderRegistry();
        registry.register({ ...registry.requireProvider('openai'), id: 'platform-test', models: [], deploymentManaged: true });
        return registry;
      })(),
      credentials: [
        credential({ id: 'personal', provider: 'platform-test', models: ['org/model'], priority: 1 }),
        credential({ id: 'platform', source: 'platform', provider: 'platform-test', models: ['org/model'], priority: 2 }),
      ],
    });
    const failedPersonal = credential({ id: 'personal', provider: 'platform-test', models: ['org/model'] });

    // A deployment-managed provider only ever routes through its platform
    // credential, so naming the Pod row as the failed attempt cannot be replaced.
    await expect(modelRouter.route({
      webId: WEB_ID,
      deployment: 'cloud',
      model: 'platform-test/org/model',
      preserveOfferingOf: failedPersonal,
    }, new Set(['personal']))).rejects.toMatchObject({ code: 'credential_unavailable' });
  });
});

describe('ModelRouter equal-priority rotation scope', () => {
  it('rotates deterministically through the best equal-priority group and skips lower priority', async() => {
    const affinityStore = new InMemorySessionAffinityStore({
      secret: AFFINITY_SECRET,
      now: () => new Date('2026-07-23T00:00:00.000Z'),
    });
    const modelRouter = new ModelRouter({
      registry: createDefaultProviderRegistry(),
      affinityStore,
      credentials: async() => [
        credential({ id: 'cred_c', provider: 'openai', models: ['gpt-5'], priority: 10 }),
        credential({ id: 'cred_a', provider: 'openai', models: ['gpt-5'], priority: 10 }),
        credential({ id: 'cred_b', provider: 'openai', models: ['gpt-5'], priority: 10 }),
        credential({ id: 'lower', provider: 'openai', models: ['gpt-5'], priority: 20 }),
      ],
      now: () => new Date('2026-07-23T00:00:00.000Z'),
    });
    const routeIds: string[] = [];
    for (let count = 0; count < 7; count += 1) {
      routeIds.push((await modelRouter.route({ webId: WEB_ID, deployment: 'cloud', model: 'gpt-5' })).credential.id);
    }
    expect(routeIds).toEqual(['cred_a', 'cred_b', 'cred_c', 'cred_a', 'cred_b', 'cred_c', 'cred_a']);
    expect(routeIds).not.toContain('lower');
  });

  it('shares rotation only within deployment, owner and resolved provider boundaries', async() => {
    const affinityStore = new InMemorySessionAffinityStore({ secret: AFFINITY_SECRET });
    const modelRouter = new ModelRouter({
      registry: createDefaultProviderRegistry(),
      affinityStore,
      credentials: async(input) => input.webId === WEB_ID
        ? [
          credential({ id: 'openai_a', provider: 'openai', models: ['gpt-5'], priority: 1 }),
          credential({ id: 'openai_b', provider: 'openai', models: ['gpt-5'], priority: 1 }),
          credential({ id: 'anthropic_a', provider: 'anthropic', models: ['claude-sonnet-4-5-20250929'], priority: 1 }),
          credential({ id: 'anthropic_b', provider: 'anthropic', models: ['claude-sonnet-4-5-20250929'], priority: 1 }),
        ]
        : [credential({ id: 'other_a', provider: 'openai', models: ['gpt-5'], priority: 1 })],
      now: () => new Date('2026-07-23T00:00:00.000Z'),
    });
    const pick = async(deployment: string, webId: string, model: string): Promise<string> =>
      (await modelRouter.route({ webId, deployment, model })).credential.id;

    expect(await pick('cloud', WEB_ID, 'gpt-5')).toBe('openai_a');
    expect(await pick('cloud', WEB_ID, 'gpt-5')).toBe('openai_b');
    expect(await pick('cloud', WEB_ID, 'anthropic/claude-sonnet-4-5-20250929')).toBe('anthropic_a');
    expect(await pick('cloud', WEB_ID, 'gpt-5')).toBe('openai_a');
    expect(await pick('local', WEB_ID, 'gpt-5')).toBe('openai_a');
    expect(await pick('cloud', OTHER_WEB_ID, 'gpt-5')).toBe('other_a');
  });

  it('rotates equal-priority peers only inside the anchor offering', async() => {
    const affinityStore = new InMemorySessionAffinityStore({ secret: AFFINITY_SECRET });
    const modelRouter = new ModelRouter({
      registry: createDefaultProviderRegistry(),
      affinityStore,
      // Bailian shares one runtime provider across a metered `pay-as-you-go`
      // API offering and an included `token-plan`; same model, same priority.
      credentials: async() => [
        credential({ id: 'metered', provider: 'bailian', models: ['qwen-max'], priority: 1,
          metadata: { offeringId: 'pay-as-you-go' } }),
        credential({ id: 'included', provider: 'bailian', models: ['qwen-max'], priority: 1,
          metadata: { offeringId: 'token-plan' } }),
      ],
      now: () => new Date('2026-07-23T00:00:00.000Z'),
    });
    const pick = async(): Promise<string> =>
      (await modelRouter.route({ webId: WEB_ID, deployment: 'cloud', model: 'qwen-max' })).credential.id;

    // `included` sorts first; it is also the only inclusion-scoped connection, so
    // rotation must not drift onto the metered API platform.
    await expect(pick()).resolves.toBe('included');
    await expect(pick()).resolves.toBe('included');
    await expect(pick()).resolves.toBe('included');
  });

  it('still alternates same-offering equal-priority peers that differ only by connection', async() => {
    const affinityStore = new InMemorySessionAffinityStore({ secret: AFFINITY_SECRET });
    const modelRouter = new ModelRouter({
      registry: createDefaultProviderRegistry(),
      affinityStore,
      credentials: async() => [
        credential({ id: 'plan_a', provider: 'bailian', models: ['qwen-max'], priority: 1,
          metadata: { offeringId: 'token-plan' } }),
        credential({ id: 'plan_b', provider: 'bailian', models: ['qwen-max'], priority: 1,
          metadata: { offeringId: 'token-plan' } }),
      ],
      now: () => new Date('2026-07-23T00:00:00.000Z'),
    });
    const ids: string[] = [];
    for (let count = 0; count < 4; count += 1) {
      ids.push((await modelRouter.route({ webId: WEB_ID, deployment: 'cloud', model: 'qwen-max' })).credential.id);
    }
    expect(ids).toEqual(['plan_a', 'plan_b', 'plan_a', 'plan_b']);
  });

  it('pools an ordinary legacy API key with the offering its catalog uniquely proves', async() => {
    const affinityStore = new InMemorySessionAffinityStore({ secret: AFFINITY_SECRET });
    const modelRouter = new ModelRouter({
      registry: createDefaultProviderRegistry(),
      affinityStore,
      credentials: async() => [
        credential({ id: 'declared', provider: 'openai', models: ['gpt-5'], priority: 1,
          metadata: { offeringId: 'api-platform' } }),
        credential({ id: 'legacy', provider: 'openai', models: ['gpt-5'], priority: 1 }),
      ],
      now: () => new Date('2026-07-23T00:00:00.000Z'),
    });
    const ids: string[] = [];
    for (let count = 0; count < 4; count += 1) {
      ids.push((await modelRouter.route({ webId: WEB_ID, deployment: 'cloud', model: 'gpt-5' })).credential.id);
    }
    expect(ids).toEqual(['declared', 'legacy', 'declared', 'legacy']);
  });

  it('does not let an unknown offering id join a pool just because priority, model and runtime provider match', async() => {
    const affinityStore = new InMemorySessionAffinityStore({ secret: AFFINITY_SECRET });
    const modelRouter = new ModelRouter({
      registry: createDefaultProviderRegistry(),
      affinityStore,
      credentials: async() => [
        credential({ id: 'ambiguous', provider: 'bailian', models: ['qwen-max'], priority: 1,
          metadata: { offeringId: 'not-a-catalog-offering' } }),
        credential({ id: 'included', provider: 'bailian', models: ['qwen-max'], priority: 1,
          metadata: { offeringId: 'token-plan' } }),
      ],
      now: () => new Date('2026-07-23T00:00:00.000Z'),
    });
    const ids: string[] = [];
    for (let count = 0; count < 4; count += 1) {
      ids.push((await modelRouter.route({ webId: WEB_ID, deployment: 'cloud', model: 'qwen-max' })).credential.id);
    }
    expect(ids).toEqual(['ambiguous', 'ambiguous', 'ambiguous', 'ambiguous']);
  });

  it('keeps different permission-matched equal-priority pools on independent cursors', async() => {
    const affinityStore = new InMemorySessionAffinityStore({ secret: AFFINITY_SECRET });
    const modelRouter = new ModelRouter({
      registry: createDefaultProviderRegistry(),
      affinityStore,
      credentials: async() => [
        credential({ id: 'first', provider: 'openai', models: ['gpt-5', 'gpt-4.1'], priority: 1 }),
        credential({ id: 'second', provider: 'openai', models: ['gpt-5'], priority: 1 }),
        credential({ id: 'third', provider: 'openai', models: ['gpt-4.1'], priority: 1 }),
        credential({ id: 'low', provider: 'openai', models: ['gpt-5', 'gpt-4.1'], priority: 2 }),
      ],
      now: () => new Date('2026-07-23T00:00:00.000Z'),
    });
    const pick = async(model: string): Promise<string> =>
      (await modelRouter.route({ webId: WEB_ID, deployment: 'cloud', model })).credential.id;

    const alpha: string[] = [];
    const beta: string[] = [];
    for (let count = 0; count < 4; count += 1) {
      alpha.push(await pick('gpt-5'));
      beta.push(await pick('gpt-4.1'));
    }
    expect(alpha).toEqual(['first', 'second', 'first', 'second']);
    expect(beta).toEqual(['first', 'third', 'first', 'third']);
  });

  it('keeps equal-relative-id connections from different Pods on independent cursors', async() => {
    const affinityStore = new InMemorySessionAffinityStore({ secret: AFFINITY_SECRET });
    const podRecords = (pod: string): GatewayCredentialCandidate[] => [
      credential({
        id: 'first',
        provider: 'openai',
        models: ['gpt-5'],
        priority: 1,
        credentialIri: `https://${pod}.example/alice/settings/credentials.ttl#first`,
      }),
      credential({
        id: 'second',
        provider: 'openai',
        models: ['gpt-5'],
        priority: 1,
        credentialIri: `https://${pod}.example/alice/settings/credentials.ttl#second`,
      }),
    ];
    const pools = new Map([
      ['first-pod', podRecords('first-pod')],
      ['second-pod', podRecords('second-pod')],
    ]);
    let activePool = 'first-pod';
    const modelRouter = new ModelRouter({
      registry: createDefaultProviderRegistry(),
      affinityStore,
      credentials: async() => pools.get(activePool)!,
      now: () => new Date('2026-07-23T00:00:00.000Z'),
    });
    const routeWith = async(pod: string) => {
      activePool = pod;
      return modelRouter.route({ webId: WEB_ID, deployment: 'cloud', model: 'gpt-5' });
    };

    const firstPod: string[] = [];
    const secondPod: string[] = [];
    for (let count = 0; count < 4; count += 1) {
      firstPod.push((await routeWith('first-pod')).credential.id);
      secondPod.push((await routeWith('second-pod')).credential.id);
    }
    expect(firstPod).toEqual(['first', 'second', 'first', 'second']);
    expect(secondPod).toEqual(['first', 'second', 'first', 'second']);
    expect(Array.from(affinityStore.debugKeys()).filter((key) => key.includes('rotation'))).toHaveLength(2);
  });

  it('orders a same-relative-id pool by canonical IRI so replicas reserve one slot order', async() => {
    const affinityStore = new InMemorySessionAffinityStore({ secret: AFFINITY_SECRET });
    const modelRouter = new ModelRouter({
      registry: createDefaultProviderRegistry(),
      affinityStore,
      credentials: async() => [
        credential({
          id: 'shared',
          provider: 'openai',
          models: ['gpt-5'],
          priority: 1,
          credentialIri: 'https://pod-b.example/alice/settings/credentials.ttl#shared',
        }),
        credential({
          id: 'shared',
          provider: 'openai',
          models: ['gpt-5'],
          priority: 1,
          credentialIri: 'https://pod-a.example/alice/settings/credentials.ttl#shared',
        }),
      ],
      now: () => new Date('2026-07-23T00:00:00.000Z'),
    });
    const iris: string[] = [];
    for (let count = 0; count < 4; count += 1) {
      const route = await modelRouter.route({ webId: WEB_ID, deployment: 'cloud', model: 'gpt-5' });
      iris.push(route.credential.credentialIri);
    }
    expect(iris).toEqual([
      'https://pod-a.example/alice/settings/credentials.ttl#shared',
      'https://pod-b.example/alice/settings/credentials.ttl#shared',
      'https://pod-a.example/alice/settings/credentials.ttl#shared',
      'https://pod-b.example/alice/settings/credentials.ttl#shared',
    ]);
  });

  it('reclaims expired local rotation cursors and honors a hard cap', async() => {
    let now = new Date('2026-07-23T00:00:00.000Z');
    const store = new InMemorySessionAffinityStore({
      secret: AFFINITY_SECRET,
      ttlMs: 1_000,
      maxRotationCursors: 2,
      now: () => now,
    });
    await store.nextRotationSlot({ deployment: 'cloud', webId: WEB_ID, provider: 'openai' });
    await store.nextRotationSlot({ deployment: 'cloud', webId: WEB_ID, provider: 'anthropic' });
    expect(store.debugRotationCount()).toBe(2);
    await store.nextRotationSlot({ deployment: 'cloud', webId: WEB_ID, provider: 'deepseek' });
    expect(store.debugRotationCount()).toBe(2);
    now = new Date('2026-07-23T00:00:02.000Z');
    await store.nextRotationSlot({ deployment: 'cloud', webId: WEB_ID, provider: 'bailian' });
    expect(store.debugRotationCount()).toBe(1);
  });

  it('does not advance rotation for a usable affinity binding or an explicit pin', async() => {
    const affinityStore = new InMemorySessionAffinityStore({ secret: AFFINITY_SECRET });
    const modelRouter = new ModelRouter({
      registry: createDefaultProviderRegistry(),
      affinityStore,
      credentials: async() => [
        credential({ id: 'cred_a', provider: 'openai', models: ['gpt-5'], priority: 1 }),
        credential({ id: 'cred_b', provider: 'openai', models: ['gpt-5'], priority: 1 }),
      ],
      now: () => new Date('2026-07-23T00:00:00.000Z'),
    });
    const pinned = await modelRouter.route({
      webId: WEB_ID, deployment: 'cloud', model: 'gpt-5', explicitCredentialId: 'cred_b',
    });
    expect(pinned.credential.id).toBe('cred_b');
    expect(pinned.failover.allowedBeforeFirstEvent).toBe(false);
    const conversation = await modelRouter.route({
      webId: WEB_ID, deployment: 'cloud', model: 'gpt-5', conversationId: 'chat#thread',
    });
    expect(conversation.credential.id).toBe('cred_a');
    const sameConversation = await modelRouter.route({
      webId: WEB_ID, deployment: 'cloud', model: 'gpt-5', conversationId: 'chat#thread',
    });
    expect(sameConversation.credential.id).toBe('cred_a');
    const nextUnbound = await modelRouter.route({ webId: WEB_ID, deployment: 'cloud', model: 'gpt-5' });
    expect(nextUnbound.credential.id).toBe('cred_b');
  });

  it('fails predictably when the store cannot advance the rotation cursor', async() => {
    const store = new InMemorySessionAffinityStore({ secret: AFFINITY_SECRET });
    const legacyStore = {
      workloadAdmission: store.workloadAdmission,
      affinityKey: store.affinityKey.bind(store),
      cooldownKey: store.cooldownKey.bind(store),
      get: store.get.bind(store),
      set: store.set.bind(store),
      delete: store.delete.bind(store),
      getCooldown: store.getCooldown.bind(store),
      setCooldown: store.setCooldown.bind(store),
    };
    const modelRouter = new ModelRouter({
      registry: createDefaultProviderRegistry(),
      affinityStore: legacyStore,
      credentials: async() => [
        credential({ id: 'cred_a', provider: 'openai', models: ['gpt-5'], priority: 1 }),
        credential({ id: 'cred_b', provider: 'openai', models: ['gpt-5'], priority: 1 }),
      ],
      now: () => new Date('2026-07-23T00:00:00.000Z'),
    });
    await expect(modelRouter.route({ webId: WEB_ID, deployment: 'cloud', model: 'gpt-5' }))
      .rejects.toMatchObject({ code: 'provider_error', status: 503 });
  });

  it('keeps a legacy store without cursor support working for a single connection', async() => {
    const store = new InMemorySessionAffinityStore({ secret: AFFINITY_SECRET });
    const legacyStore = {
      affinityKey: store.affinityKey.bind(store),
      cooldownKey: store.cooldownKey.bind(store),
      get: store.get.bind(store),
      set: store.set.bind(store),
      delete: store.delete.bind(store),
      getCooldown: store.getCooldown.bind(store),
      setCooldown: store.setCooldown.bind(store),
    };
    const modelRouter = new ModelRouter({
      registry: createDefaultProviderRegistry(),
      affinityStore: legacyStore,
      credentials: async() => [
        credential({ id: 'only', provider: 'openai', models: ['gpt-5'], priority: 1 }),
      ],
      now: () => new Date('2026-07-23T00:00:00.000Z'),
    });
    await expect(modelRouter.route({ webId: WEB_ID, deployment: 'cloud', model: 'gpt-5' }))
      .resolves.toMatchObject({ credential: { id: 'only' } });
  });

  it('does not swallow a normal store failure while advancing the cursor', async() => {
    const store = new InMemorySessionAffinityStore({ secret: AFFINITY_SECRET });
    const failure = new Error('redis connection reset');
    const failingStore = {
      ...store,
      affinityKey: store.affinityKey.bind(store),
      cooldownKey: store.cooldownKey.bind(store),
      get: store.get.bind(store),
      set: store.set.bind(store),
      delete: store.delete.bind(store),
      getCooldown: store.getCooldown.bind(store),
      setCooldown: store.setCooldown.bind(store),
      nextRotationSlot: async() => { throw failure; },
    };
    const modelRouter = new ModelRouter({
      registry: createDefaultProviderRegistry(),
      affinityStore: failingStore,
      credentials: async() => [
        credential({ id: 'cred_a', provider: 'openai', models: ['gpt-5'], priority: 1 }),
        credential({ id: 'cred_b', provider: 'openai', models: ['gpt-5'], priority: 1 }),
      ],
      now: () => new Date('2026-07-23T00:00:00.000Z'),
    });
    await expect(modelRouter.route({ webId: WEB_ID, deployment: 'cloud', model: 'gpt-5' })).rejects.toBe(failure);
  });

  it('keeps an index job bound to its already-held credential across equal-priority peers', async() => {
    const modelRouter = router({ credentials: [
      credential({ id: 'index_a', provider: 'openai', priority: 10, models: ['text-embedding-3-small'] }),
      credential({ id: 'index_b', provider: 'openai', priority: 10, models: ['text-embedding-3-small'] }),
    ] });
    await expect(modelRouter.routeForIndex({
      webId: WEB_ID,
      deployment: 'local',
      provider: 'openai',
      model: 'text-embedding-3-small',
      explicitCredentialId: 'index_b',
    })).resolves.toMatchObject({ credential: { id: 'index_b' } });
  });

  it('advances one opaque Redis rotation cursor atomically across replicas and concurrent callers', async() => {
    const counters = new Map<string, number>();
    const expirations: number[] = [];
    const keys: string[] = [];
    const redis = {
      async get(): Promise<string | null> { return null; },
      async set(): Promise<unknown> { return 'OK'; },
      async del(): Promise<unknown> { return 0; },
      async eval(script: string, numKeys: number, ...args: (string | number)[]): Promise<unknown> {
        expect(script).toContain("redis.call('INCR'");
        expect(numKeys).toBe(1);
        const key = String(args[0]);
        const ttl = Number(args[1]);
        keys.push(key);
        expirations.push(ttl);
        const next = (counters.get(key) ?? 0) + 1;
        counters.set(key, next);
        return next;
      },
    };
    const left = new RedisSessionAffinityStore({ client: redis, secret: AFFINITY_SECRET, ttlMs: 90_000 });
    // Cloud replicas generate independent process-local affinity secrets. The
    // cursor key must still resolve to the same Redis key on both.
    const right = new RedisSessionAffinityStore({ client: redis, secret: OTHER_AFFINITY_SECRET, ttlMs: 90_000 });
    const identity = { deployment: 'cloud', webId: WEB_ID, provider: 'openai' };

    expect(await left.nextRotationSlot(identity)).toBe(0);
    expect(await right.nextRotationSlot(identity)).toBe(1);
    expect(await left.nextRotationSlot(identity)).toBe(2);

    const concurrent = await Promise.all(Array.from({ length: 24 }, (_, index) =>
      (index % 2 === 0 ? left : right).nextRotationSlot(identity)));
    expect([...concurrent].sort((a, b) => a - b)).toEqual(Array.from({ length: 24 }, (_, index) => index + 3));
    expect(new Set(keys).size).toBe(1);
    expect(keys[0]).toMatch(/:ai-gateway:rotation:cloud:slot_[a-f0-9]{64}$/u);
    expect(keys[0]).not.toContain(WEB_ID);
    expect(keys[0]).not.toContain('openai');
    expect(keys[0]).not.toContain('gpt-5');
    expect(expirations.every((ttl) => ttl === 90_000)).toBe(true);
  });

  it('keeps rotation slots bounded and independent from arbitrary requested model names', () => {
    const store = new InMemorySessionAffinityStore({ secret: AFFINITY_SECRET });
    const identity = { deployment: 'cloud', webId: WEB_ID, provider: 'openai' };
    const otherProvider = { ...identity, provider: 'anthropic' };
    const otherOwner = { ...identity, webId: OTHER_WEB_ID };
    expect(store.rotationKey(identity)).toBe(store.rotationKey(identity));
    expect(store.rotationKey(identity)).not.toBe(store.rotationKey(otherProvider));
    expect(store.rotationKey(identity)).not.toBe(store.rotationKey(otherOwner));
    expect(store.rotationKey(identity)).not.toBe(store.rotationKey({ ...identity, pool: 'pool-b' }));
    expect(store.rotationKey(identity)).toMatch(/^ai-gateway:rotation:cloud:slot_[a-f0-9]{64}$/u);
  });

  it('fails predictably when a Redis client lacks atomic rotation support', async() => {
    const redis = {
      async get(): Promise<string | null> { return null; },
      async set(): Promise<unknown> { return 'OK'; },
      async del(): Promise<unknown> { return 0; },
    };
    const store = new RedisSessionAffinityStore({ client: redis, secret: AFFINITY_SECRET });
    await expect(store.nextRotationSlot({
      deployment: 'cloud', webId: WEB_ID, provider: 'openai',
    })).rejects.toMatchObject({ name: 'RotationCursorUnavailableError' });
  });

  it('propagates a Redis rotation failure instead of converting it', async() => {
    const failure = new Error('redis unavailable');
    const store = new RedisSessionAffinityStore({
      client: {
        async get(): Promise<string | null> { return null; },
        async set(): Promise<unknown> { return 'OK'; },
        async del(): Promise<unknown> { return 0; },
        async eval(): Promise<unknown> { throw failure; },
      },
      secret: AFFINITY_SECRET,
    });
    await expect(store.nextRotationSlot({
      deployment: 'cloud', webId: WEB_ID, provider: 'openai',
    })).rejects.toBe(failure);
  });

  it('keeps a quota-exhausted conversation bound until its connection recovers', async () => {
    let exhausted = true;
    const affinityStore = new InMemorySessionAffinityStore({ secret: AFFINITY_SECRET });
    const router = new ModelRouter({
      registry: createDefaultProviderRegistry(),
      affinityStore,
      credentials: async () => [
        credential({ id: 'first', provider: 'openai', models: ['gpt-5'], priority: 1,
          quota: { status: exhausted ? 'exhausted' : 'available' } }),
        credential({ id: 'second', provider: 'openai', models: ['gpt-5'], priority: 1 }),
      ],
    });
    const conversation = { webId: WEB_ID, deployment: 'cloud', conversationId: 'bound-thread', provider: 'openai' };
    await affinityStore.set({ ...conversation, credentialId: 'first' });
    const request = { ...conversation, model: 'gpt-5' };

    await expect(router.route(request)).rejects.toMatchObject({
      code: 'provider_error', status: 429, details: { classification: 'quota_exhausted' },
    });
    await expect(affinityStore.get(conversation)).resolves.toMatchObject({ credentialId: 'first' });
    await expect(router.route({ ...request, explicitCredentialId: 'second' })).resolves.toMatchObject({
      credential: { id: 'second' },
    });
    await expect(affinityStore.get(conversation)).resolves.toMatchObject({ credentialId: 'first' });

    exhausted = false;
    await expect(router.route(request)).resolves.toMatchObject({ credential: { id: 'first' } });
  });

  it('replaces a rate-limited connection and restores it after the scoped cooldown expires', async() => {
    let now = new Date('2026-07-23T00:00:00.000Z');
    const affinityStore = new InMemorySessionAffinityStore({ secret: AFFINITY_SECRET, now: () => now });
    const modelRouter = new ModelRouter({
      registry: createDefaultProviderRegistry(),
      affinityStore,
      credentials: async() => [
        credential({ id: 'first', provider: 'openai', models: ['gpt-5'], priority: 1 }),
        credential({ id: 'second', provider: 'openai', models: ['gpt-5'], priority: 1 }),
        credential({ id: 'lower', provider: 'openai', models: ['gpt-5'], priority: 2 }),
      ],
      now: () => now,
    });
    const pick = async(deployment = 'cloud', webId = WEB_ID): Promise<string> =>
      (await modelRouter.route({ webId, deployment, model: 'gpt-5' })).credential.id;

    expect(await pick()).toBe('first');
    await modelRouter.recordCooldown({
      deployment: 'cloud',
      webId: WEB_ID,
      credentialId: 'first',
      credentialIri: 'https://pod.example/alice/settings/credentials.ttl#first',
      until: new Date('2026-07-23T00:00:17.000Z'),
    });
    expect(await pick()).toBe('second');
    expect(await pick()).toBe('second');
    // The cooldown is per credential/deployment/owner and does not leak.
    expect(await pick('local')).toBe('first');
    expect(await pick('cloud', OTHER_WEB_ID)).toBe('first');

    now = new Date('2026-07-23T00:00:18.000Z');
    expect(await pick()).toBe('second');
    expect(await pick()).toBe('first');
  });

  it('scopes a volatile cooldown to the canonical IRI so another Pod keeps its healthy same-named connection', async() => {
    const now = new Date('2026-07-23T00:00:00.000Z');
    const affinityStore = new InMemorySessionAffinityStore({ secret: AFFINITY_SECRET, now: () => now });
    const podRecords = (pod: string): GatewayCredentialCandidate[] => [
      credential({
        id: 'first',
        provider: 'openai',
        models: ['gpt-5'],
        priority: 1,
        credentialIri: `https://${pod}.example/alice/settings/credentials.ttl#first`,
      }),
      credential({
        id: 'second',
        provider: 'openai',
        models: ['gpt-5'],
        priority: 1,
        credentialIri: `https://${pod}.example/alice/settings/credentials.ttl#second`,
      }),
    ];
    const pools = new Map([
      ['first-pod', podRecords('first-pod')],
      ['second-pod', podRecords('second-pod')],
    ]);
    let activePool = 'first-pod';
    const modelRouter = new ModelRouter({
      registry: createDefaultProviderRegistry(),
      affinityStore,
      credentials: async() => pools.get(activePool)!,
      now: () => now,
    });
    const pick = async(pod: string): Promise<string> => {
      activePool = pod;
      return (await modelRouter.route({ webId: WEB_ID, deployment: 'cloud', model: 'gpt-5' })).credential.id;
    };

    const firstPodFirst = pools.get('first-pod')![0];
    await modelRouter.recordCooldown({
      deployment: 'cloud',
      webId: WEB_ID,
      credentialId: firstPodFirst.id,
      credentialIri: firstPodFirst.credentialIri,
      until: new Date('2026-07-23T00:00:17.000Z'),
    });

    expect(await pick('first-pod')).toBe('second');
    expect(await pick('first-pod')).toBe('second');
    expect(await pick('second-pod')).toBe('first');
    expect(await pick('second-pod')).toBe('second');
  });

  it('does not skip a cooling best-priority credential in favor of lower priority', async() => {
    const now = new Date('2026-07-23T00:00:00.000Z');
    const affinityStore = new InMemorySessionAffinityStore({ secret: AFFINITY_SECRET, now: () => now });
    const modelRouter = new ModelRouter({
      registry: createDefaultProviderRegistry(),
      affinityStore,
      credentials: async() => [
        credential({ id: 'first', provider: 'openai', models: ['gpt-5'], priority: 1 }),
        credential({ id: 'second', provider: 'openai', models: ['gpt-5'], priority: 1 }),
        credential({ id: 'lower', provider: 'openai', models: ['gpt-5'], priority: 2 }),
      ],
      now: () => now,
    });
    await modelRouter.recordCooldown({
      deployment: 'cloud',
      webId: WEB_ID,
      credentialId: 'first',
      credentialIri: 'https://pod.example/alice/settings/credentials.ttl#first',
      until: new Date('2026-07-23T00:00:17.000Z'),
    });
    expect((await modelRouter.route({ webId: WEB_ID, deployment: 'cloud', model: 'gpt-5' })).credential.id).toBe('second');
    expect((await modelRouter.route({ webId: WEB_ID, deployment: 'cloud', model: 'gpt-5' })).credential.id).toBe('second');
  });

  it('binds a same-offering connection to its effective authorized endpoint', async() => {
    const included = 'https://included.example/v1';
    const alternate = 'https://alternate.example/v1';
    const modelRouter = router({ credentials: [
      credential({ id: 'anchor', provider: 'custom', models: ['fixture-chat'], priority: 1,
        metadata: { offeringId: 'openai-compatible', baseUrl: included } }),
      credential({ id: 'peer', provider: 'custom', models: ['fixture-chat'], priority: 2,
        metadata: { offeringId: 'openai-compatible', baseUrl: included } }),
      credential({ id: 'other', provider: 'custom', models: ['fixture-chat'], priority: 3,
        metadata: { offeringId: 'openai-compatible', baseUrl: alternate } }),
    ] });
    const failed = credential({ id: 'anchor', provider: 'custom', models: ['fixture-chat'],
      metadata: { offeringId: 'openai-compatible', baseUrl: included } });

    await expect(modelRouter.route({
      webId: WEB_ID, deployment: 'local', model: 'custom/fixture-chat', preserveOfferingOf: failed,
    }, new Set(['anchor']))).resolves.toMatchObject({ credential: { id: 'peer' } });
  });

  it('refuses a same-offering replacement when the effective authorized endpoint differs', async() => {
    const included = 'https://included.example/v1';
    const alternate = 'https://alternate.example/v1';
    const modelRouter = router({ credentials: [
      credential({ id: 'anchor', provider: 'custom', models: ['fixture-chat'], priority: 1,
        metadata: { offeringId: 'openai-compatible', baseUrl: included } }),
      credential({ id: 'other', provider: 'custom', models: ['fixture-chat'], priority: 2,
        metadata: { offeringId: 'openai-compatible', baseUrl: alternate } }),
    ] });
    const failed = credential({ id: 'anchor', provider: 'custom', models: ['fixture-chat'],
      metadata: { offeringId: 'openai-compatible', baseUrl: included } });

    await expect(modelRouter.route({
      webId: WEB_ID, deployment: 'local', model: 'custom/fixture-chat', preserveOfferingOf: failed,
    }, new Set(['anchor']))).rejects.toMatchObject({ code: 'credential_unavailable' });
  });

  it('scopes by the stored explicit runtime endpoint that actually overrides metadata', async() => {
    const included = 'https://included.example/v1';
    const alternate = 'https://alternate.example/v1';
    const modelRouter = router({ credentials: [
      credential({ id: 'anchor', provider: 'custom', models: ['fixture-chat'], priority: 1,
        metadata: { offeringId: 'openai-compatible', baseUrl: included } }),
      // Identical advertised metadata; the stored runtime credential is what the
      // dispatcher actually uses, so this row is a different authority.
      credential({ id: 'stored', provider: 'custom', models: ['fixture-chat'], priority: 2,
        metadata: { offeringId: 'openai-compatible', baseUrl: included },
        runtimeCredential: { baseUrl: alternate } }),
    ] });
    const failed = credential({ id: 'anchor', provider: 'custom', models: ['fixture-chat'],
      metadata: { offeringId: 'openai-compatible', baseUrl: included } });

    await expect(modelRouter.route({
      webId: WEB_ID, deployment: 'local', model: 'custom/fixture-chat', preserveOfferingOf: failed,
    }, new Set(['anchor']))).rejects.toMatchObject({ code: 'credential_unavailable' });
  });

  it('reads the nested runtime endpoint override when metadata.baseUrl is absent', async() => {
    const included = 'https://included.example/v1';
    const alternate = 'https://alternate.example/v1';
    const modelRouter = router({ credentials: [
      credential({ id: 'anchor', provider: 'custom', models: ['fixture-chat'], priority: 1,
        metadata: { offeringId: 'openai-compatible', runtimeCredential: { baseUrl: included } } }),
      credential({ id: 'other', provider: 'custom', models: ['fixture-chat'], priority: 2,
        metadata: { offeringId: 'openai-compatible', runtimeCredential: { baseUrl: alternate } } }),
    ] });
    const failed = credential({ id: 'anchor', provider: 'custom', models: ['fixture-chat'],
      metadata: { offeringId: 'openai-compatible', runtimeCredential: { baseUrl: included } } });

    await expect(modelRouter.route({
      webId: WEB_ID, deployment: 'local', model: 'custom/fixture-chat', preserveOfferingOf: failed,
    }, new Set(['anchor']))).rejects.toMatchObject({ code: 'credential_unavailable' });
  });

  it('does not rotate across a same-offering endpoint split and keeps the anchor selection default', async() => {
    const included = 'https://included.example/v1';
    const alternate = 'https://alternate.example/v1';
    const modelRouter = router({ credentials: [
      credential({ id: 'anchor', provider: 'custom', models: ['fixture-chat'], priority: 1,
        metadata: { offeringId: 'openai-compatible', baseUrl: included } }),
      credential({ id: 'other', provider: 'custom', models: ['fixture-chat'], priority: 1,
        metadata: { offeringId: 'openai-compatible', baseUrl: alternate } }),
    ] });
    const ids: string[] = [];
    for (let count = 0; count < 4; count += 1) {
      ids.push((await modelRouter.route({
        webId: WEB_ID, deployment: 'local', model: 'custom/fixture-chat',
      })).credential.id);
    }
    // The anchor is the only provable peer for its destination, so a sole
    // eligible candidate keeps its valid default selection instead of forcing a
    // pooled result.
    expect(ids).toEqual(['anchor', 'anchor', 'anchor', 'anchor']);
  });

  it('rotates same-offering peers that differ only by the stored runtime endpoint', async() => {
    const included = 'https://included.example/v1';
    const modelRouter = router({ credentials: [
      credential({ id: 'anchor', provider: 'custom', models: ['fixture-chat'], priority: 1,
        metadata: { offeringId: 'openai-compatible', baseUrl: included } }),
      credential({ id: 'peer', provider: 'custom', models: ['fixture-chat'], priority: 1,
        metadata: { offeringId: 'openai-compatible', baseUrl: included } }),
    ] });
    const ids: string[] = [];
    for (let count = 0; count < 4; count += 1) {
      ids.push((await modelRouter.route({
        webId: WEB_ID, deployment: 'local', model: 'custom/fixture-chat',
      })).credential.id);
    }
    expect(ids).toEqual(['anchor', 'peer', 'anchor', 'peer']);
  });

  it('replaces a rate-limited connection with a same-endpoint peer and refuses a different endpoint', async() => {
    const included = 'https://included.example/v1';
    const alternate = 'https://alternate.example/v1';
    const modelRouter = router({ credentials: [
      credential({ id: 'anchor', provider: 'custom', models: ['fixture-chat'], priority: 1,
        metadata: { offeringId: 'openai-compatible', baseUrl: included } }),
      credential({ id: 'peer', provider: 'custom', models: ['fixture-chat'], priority: 1,
        metadata: { offeringId: 'openai-compatible', baseUrl: included } }),
      credential({ id: 'other', provider: 'custom', models: ['fixture-chat'], priority: 1,
        metadata: { offeringId: 'openai-compatible', baseUrl: alternate } }),
    ] });
    const failed = credential({ id: 'anchor', provider: 'custom', models: ['fixture-chat'], priority: 1,
      metadata: { offeringId: 'openai-compatible', baseUrl: included } });
    await modelRouter.recordCooldown({
      deployment: 'local',
      webId: WEB_ID,
      credentialId: 'anchor',
      credentialIri: failed.credentialIri,
      until: new Date('2026-07-23T00:00:17.000Z'),
    });
    const route = await modelRouter.route({
      webId: WEB_ID,
      deployment: 'local',
      model: 'custom/fixture-chat',
      preserveOfferingOf: failed,
    }, new Set(['anchor']));
    expect(route.credential.id).toBe('peer');
  });

  it('keeps a locally stored custom endpoint interchangeable with the same normalized endpoint', async() => {
    const modelRouter = router({ credentials: [
      credential({ id: 'anchor', provider: 'custom', models: ['fixture-chat'], priority: 1,
        metadata: { offeringId: 'openai-compatible', baseUrl: 'https://included.example/v1' } }),
      credential({ id: 'peer', provider: 'custom', models: ['fixture-chat'], priority: 2,
        // Same destination written with a trailing slash; normalization must see
        // through it rather than splitting one endpoint into two scopes.
        metadata: { offeringId: 'openai-compatible', baseUrl: 'https://included.example/v1/' } }),
    ] });
    const failed = credential({ id: 'anchor', provider: 'custom', models: ['fixture-chat'],
      metadata: { offeringId: 'openai-compatible', baseUrl: 'https://included.example/v1' } });
    await expect(modelRouter.route({
      webId: WEB_ID, deployment: 'local', model: 'custom/fixture-chat', preserveOfferingOf: failed,
    }, new Set(['anchor']))).resolves.toMatchObject({ credential: { id: 'peer' } });
  });

  it('keeps a locally stored custom endpoint on its default selection when the peer endpoint is unknown', async () => {
    const modelRouter = router({ credentials: [
      credential({ id: 'anchor', provider: 'custom', models: ['fixture-chat'], priority: 1,
        metadata: { offeringId: 'openai-compatible', baseUrl: 'not-a-url' } }),
      credential({ id: 'peer', provider: 'custom', models: ['fixture-chat'], priority: 1,
        metadata: { offeringId: 'openai-compatible', baseUrl: 'not-a-url' } }),
    ] });
    const ids: string[] = [];
    for (let count = 0; count < 2; count += 1) {
      ids.push((await modelRouter.route({
        webId: WEB_ID, deployment: 'local', model: 'custom/fixture-chat',
      })).credential.id);
    }
    // An unprovable endpoint must fail closed for pooling while the anchored
    // default selection stays valid.
    expect(ids).toEqual(['anchor', 'anchor']);
    await expect(modelRouter.route({
      webId: WEB_ID,
      deployment: 'local',
      model: 'custom/fixture-chat',
      preserveOfferingOf: credential({ id: 'anchor', provider: 'custom', models: ['fixture-chat'],
        metadata: { offeringId: 'openai-compatible', baseUrl: 'not-a-url' } }),
    }, new Set(['anchor']))).rejects.toMatchObject({ code: 'credential_unavailable' });
  });
});

describe('ModelRouter protocol-aware routing scope', () => {
  // `kimi/subscription-key` is a real catalog offering that declares a Chat
  // endpoint (`.../coding/v1`) and a *different* Messages endpoint (`.../coding/`).
  // A protocol-blind scope reads both connections as Chat, so it either pools a
  // Chat-pinned connection into a Messages rotation or refuses a legal peer.
  const chatEndpoint = 'https://api.kimi.com/coding/v1';
  const kimiCredential = (id: string, input: { baseUrl?: string; priority?: number } = {}) => credential({
    id,
    provider: 'kimi',
    models: ['kimi-k2'],
    priority: input.priority ?? 1,
    metadata: { offeringId: 'subscription-key', ...(input.baseUrl ? { baseUrl: input.baseUrl } : {}) },
  });

  it('rotates Messages requests only across the Messages endpoint, even with a competing Chat pin in the group', async () => {
    const modelRouter = router({ credentials: [
      kimiCredential('anchor'),
      kimiCredential('chat_pinned', { baseUrl: chatEndpoint }),
      kimiCredential('peer'),
    ] });
    const pick = async(protocol: 'anthropic' | 'chatCompletions'): Promise<string[]> => {
      const ids: string[] = [];
      for (let count = 0; count < 3; count += 1) {
        ids.push((await modelRouter.route({
          webId: WEB_ID, deployment: 'local', model: 'kimi/kimi-k2', protocol,
        })).credential.id);
      }
      return ids;
    };

    // Messages: the Chat-pinned connection is a different dispatch destination,
    // so the eligible group is only the two catalog-endpoint connections.
    await expect(pick('anthropic')).resolves.toEqual(['anchor', 'peer', 'anchor']);
    // Chat: the same pinned connection *is* equivalent here, so it joins.
    await expect(pick('chatCompletions')).resolves.toEqual(['anchor', 'chat_pinned', 'peer']);
    // Later Messages turns continue on their own cursor and never flip to Chat.
    await expect(pick('anthropic')).resolves.toEqual(['peer', 'anchor', 'peer']);
  });

  it('replaces a rate-limited Messages connection with a Messages peer and refuses the Chat pin', async () => {
    const modelRouter = router({ credentials: [
      kimiCredential('peer', { priority: 2 }),
      kimiCredential('chat_pinned', { priority: 3, baseUrl: chatEndpoint }),
    ] });
    const failed = kimiCredential('anchor');

    await expect(modelRouter.route({
      webId: WEB_ID, deployment: 'local', model: 'kimi/kimi-k2',
      protocol: 'anthropic', preserveOfferingOf: failed,
    }, new Set(['anchor']))).resolves.toMatchObject({ credential: { id: 'peer' } });

    // With only the Chat destination left, the Messages request must fail rather
    // than silently dispatch to the other endpoint.
    await expect(modelRouter.route({
      webId: WEB_ID, deployment: 'local', model: 'kimi/kimi-k2',
      protocol: 'anthropic', preserveOfferingOf: failed,
    }, new Set(['anchor', 'peer']))).rejects.toMatchObject({ code: 'credential_unavailable' });
  });

  it('keeps standalone callers conservative instead of narrowing them to one protocol', async () => {
    const modelRouter = router({ credentials: [
      kimiCredential('anchor'),
      kimiCredential('chat_pinned', { baseUrl: chatEndpoint }),
      kimiCredential('peer'),
    ] });
    const ids: string[] = [];
    for (let count = 0; count < 3; count += 1) {
      // No protocol: this caller resolves a connection without dispatching, so
      // the pinned connection stays out (it would change one protocol only)
      // while the untouched peers still rotate.
      ids.push((await modelRouter.route({ webId: WEB_ID, deployment: 'local', model: 'kimi/kimi-k2' })).credential.id);
    }
    expect(ids).toEqual(['anchor', 'peer', 'anchor']);
  });

  it('does not share a rotation cursor between protocols of the same offering', async () => {
    const affinityStore = new InMemorySessionAffinityStore({ secret: AFFINITY_SECRET });
    const modelRouter = new ModelRouter({
      registry: createDefaultProviderRegistry(),
      affinityStore,
      credentials: async() => [kimiCredential('anchor'), kimiCredential('peer')],
      now: () => new Date('2026-07-23T00:00:00.000Z'),
    });
    const pick = async(protocol: 'anthropic' | 'chatCompletions'): Promise<string> =>
      (await modelRouter.route({ webId: WEB_ID, deployment: 'local', model: 'kimi/kimi-k2', protocol })).credential.id;

    // Interleaved protocols keep independent turn counters: each first call
    // reserves slot 0 rather than advancing the other protocol's position.
    await expect(pick('anthropic')).resolves.toBe('anchor');
    await expect(pick('chatCompletions')).resolves.toBe('anchor');
    await expect(pick('anthropic')).resolves.toBe('peer');
    await expect(pick('chatCompletions')).resolves.toBe('peer');
    expect(Array.from(affinityStore.debugKeys()).filter((key) => key.includes('rotation'))).toHaveLength(2);
  });
});
