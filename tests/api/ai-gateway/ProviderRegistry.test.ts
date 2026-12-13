import { describe, expect, it } from 'vitest';

import {
  createDefaultProviderRegistry,
  credentialOfferingBoundary,
  providerOfferingScope,
  providerProductsForDeployment,
  resolveCredentialOffering,
  type ProviderOfferingDescriptor,
} from '../../../src/api/ai-gateway/providers/ProviderRegistry';
import { createGatewayEmbeddingModelCatalog } from '../../../src/api/ai-gateway/models/GatewayEmbeddingModelCatalog';

function offeringById(offerings: ProviderOfferingDescriptor[], id: string): ProviderOfferingDescriptor {
  const offering = offerings.find((item) => item.id === id);
  if (!offering) {
    throw new Error(`Missing offering ${id}`);
  }
  return offering;
}

function endpointMap(offering: ProviderOfferingDescriptor): Record<string, string> {
  return Object.fromEntries(offering.endpoints.map((endpoint) => [endpoint.protocol, endpoint.baseUrl]));
}

describe('ProviderRegistry provider catalog', () => {
  it('uses only the standardized Offering kinds', () => {
    const kinds = createDefaultProviderRegistry()
      .listProducts()
      .flatMap((product) => product.offerings.map((offering) => offering.kind));

    expect(new Set(kinds)).toEqual(new Set([
      'oauth-subscription',
      'api-platform',
      'token-plan',
      'local',
    ]));
  });

  it('composes auth and upstream capabilities independently on every Offering', () => {
    const products = createDefaultProviderRegistry().listProducts();

    for (const product of products) {
      for (const offering of product.offerings) {
        expect(offering.auth.length).toBeGreaterThan(0);
        expect(offering.upstream.length).toBeGreaterThan(0);
        expect(new Set(offering.auth.map((capability) => capability.protocol)).size)
          .toBe(offering.auth.length);
        expect(new Set(offering.upstream.map((capability) => `${capability.capability}:${capability.protocol}`)).size)
          .toBe(offering.upstream.length);
      }
    }
  });

  it('offers Kimi Token Plan and API Platform keys without device-code login', () => {
    const kimi = createDefaultProviderRegistry().requireProduct('kimi');

    expect(kimi.offerings.map((offering) => ({
      id: offering.id,
      kind: offering.kind,
      auth: offering.auth.map((capability) => capability.protocol),
    }))).toEqual([
      { id: 'subscription-key', kind: 'token-plan', auth: ['subscription-key'] },
      { id: 'api-platform', kind: 'api-platform', auth: ['api-key'] },
    ]);
  });

  it('groups offerings under one provider product', () => {
    const registry = createDefaultProviderRegistry();

    expect(registry.requireProduct('bailian').offerings.map((item) => item.id)).toEqual([
      'pay-as-you-go',
      'token-plan',
      'token-plan-team',
      'coding-plan',
    ]);
  });

  it('publishes the complete product contract on every offering', () => {
    const products = createDefaultProviderRegistry().listProducts();

    for (const product of products) {
      for (const offering of product.offerings) {
        expect(offering).toMatchObject({
          productLabel: expect.any(String),
          kind: expect.any(String),
          authModes: expect.any(Array),
          credentialPrefixHints: expect.any(Array),
          consoleUrl: expect.stringMatching(/^https:\/\//u),
          subscriptionUrl: expect.stringMatching(/^https:\/\//u),
          endpoints: expect.any(Array),
          modelDiscovery: {
            strategy: expect.any(String),
            path: expect.stringMatching(/^\//u),
          },
          quota: {
            strategy: expect.any(String),
            url: expect.stringMatching(/^https:\/\//u),
          },
          usagePolicyUrl: expect.stringMatching(/^https:\/\//u),
          region: expect.any(String),
          lifecycle: expect.stringMatching(/^(active|legacy|unavailable)$/u),
        });
      }
    }
  });

  it.each(['local', 'cloud'] as const)('keeps the dormant OpenAI subscription on the public API route for %s', (deployment) => {
    const product = providerProductsForDeployment(deployment).find((item) => item.id === 'openai')!;

    // The prospective, unregistered route is the public API. The retired ChatGPT
    // backend is neither advertised nor reachable, and the paid API Platform
    // routes stay exactly as they were.
    expect(endpointMap(offeringById(product.offerings, 'official-subscription'))).toEqual({
      responses: 'https://api.openai.com/v1',
    });
    expect(endpointMap(offeringById(product.offerings, 'api-platform'))).toEqual({
      responses: 'https://api.openai.com/v1',
      chatCompletions: 'https://api.openai.com/v1',
    });
  });

  it('marks host-local subscription offerings unavailable by default', () => {
    const registry = createDefaultProviderRegistry();

    expect(registry.requireOffering('openai', 'official-subscription')).toMatchObject({
      label: 'OpenAI Subscription',
      lifecycle: 'unavailable',
      // The published open-source sign-in path is browser OAuth; deployment
      // bindings decide whether its single entry is actually usable.
      authModes: ['oauth'],
      authorizationMethods: [
        expect.objectContaining({ id: 'browser-oauth', connectMode: 'authorizationCodeOAuth' }),
      ],
    });
    expect(registry.requireOffering('openai', 'official-subscription').authModes).not.toContain('local');
    expect(registry.requireOffering('anthropic', 'official-subscription')).toMatchObject({
      lifecycle: 'unavailable',
      authModes: ['oauth'],
    });
    expect(() => registry.requireOffering('kimi', 'official-subscription')).toThrow();
  });

  it.each(['local', 'cloud'] as const)('keeps unimplemented subscriptions unavailable while preserving API-key actions in %s', (deployment) => {
    const registry = createDefaultProviderRegistry({ products: providerProductsForDeployment(deployment) });

    expect(registry.requireProduct('anthropic').label).toBe('Anthropic');
    expect(registry.requireOffering('anthropic', 'official-subscription')).toMatchObject({
      label: 'Claude Pro / Max',
      productLabel: 'Claude Code',
      lifecycle: 'unavailable',
      authModes: ['oauth'],
      endpoints: [],
      authorizationMethods: [],
    });
    expect(registry.requireOffering('anthropic', 'api-platform')).toMatchObject({
      lifecycle: 'active',
      authModes: ['apiKey'],
      authorizationMethods: [
        { id: 'api-key', authMode: 'apiKey', lifecycle: 'active' },
        { id: 'browser-login', authMode: 'apiKey', connectMode: 'browserAssistedApiKey', lifecycle: 'active' },
      ],
    });
  });

  it('publishes subscription entries but no active admission without approved program evidence', () => {
    // The gateway names each entry by id and says whether this deployment can
    // offer it; the wording is the applet's. What the build cannot do is claim the
    // OpenAI subscription is usable: its declaration has no approved application
    // registration or granted inference scope, so every entry stays unavailable
    // with that explicit reason and no integration is published to start.
    const openai = new Map(providerProductsForDeployment('local').map((product) => [product.id, product]))
      .get('openai')?.offerings.find((offering) => offering.id === 'official-subscription');
    expect(openai).toMatchObject({
      label: 'OpenAI Subscription',
      lifecycle: 'unavailable',
      admission: { status: 'unavailable', code: 'application_registration_unavailable' },
      authModes: ['oauth'],
      // The published OSS path is browser authorization-code OAuth with a
      // loopback callback. Device code and host-session import are not entries
      // this offering ships, so they are not even displayed as unavailable.
      authorizationMethods: [
        expect.objectContaining({
          id: 'browser-oauth', authMode: 'oauth', connectMode: 'authorizationCodeOAuth', lifecycle: 'unavailable',
          reason: expect.stringContaining('应用注册'),
        }),
      ],
    });
    expect(openai).not.toHaveProperty('oauthIntegrationId');
    for (const deployment of ['local', 'cloud'] as const) {
      const published = new Map(providerProductsForDeployment(deployment).map((product) => [product.id, product]))
        .get('openai')?.offerings.find((offering) => offering.id === 'official-subscription');
      expect(published?.authorizationMethods?.some((method) => method.lifecycle === 'active')).toBe(false);
    }

    const kimi = providerProductsForDeployment('local').find((product) => product.id === 'kimi')!;
    expect(kimi.offerings.map((offering) => offering.id)).toEqual(['subscription-key', 'api-platform']);
    // Kimi is an existing independently valid path this build does not
    // re-adjudicate: no declaration, no admission field, catalog lifecycle kept.
    expect(kimi.offerings[0]).toMatchObject({
      lifecycle: 'active',
      oauthIntegrationId: 'kimi-code-public',
      authModes: expect.arrayContaining(['apiKey', 'deviceCode', 'local']),
      authorizationMethods: expect.arrayContaining([
        expect.objectContaining({ id: 'api-key', lifecycle: 'active' }),
        expect.objectContaining({ id: 'device-code', lifecycle: 'active' }),
        expect.objectContaining({ id: 'local-session-import', lifecycle: 'active' }),
      ]),
    });
    expect(kimi.offerings[0]).not.toHaveProperty('admission');
    // The api-platform offering has no subscription to split: it keeps the key
    // entry and the browser-assisted console entry the catalog declares.
    expect(kimi.offerings[1].authorizationMethods).toEqual([
      expect.objectContaining({ id: 'api-key', authMode: 'apiKey', lifecycle: 'active' }),
      expect.objectContaining({
        id: 'browser-login', authMode: 'apiKey', connectMode: 'browserAssistedApiKey', lifecycle: 'active',
      }),
    ]);
  });

  it('declares the browser-assisted console login only for providers that have one', () => {
    const products = new Map(providerProductsForDeployment('cloud').map((product) => [product.id, product]));
    const consoleEntries = (provider: string) => products.get(provider)?.offerings
      .flatMap((offering) => offering.authorizationMethods ?? [])
      .filter((method) => method.connectMode === 'browserAssistedApiKey')
      .map((method) => method.id) ?? [];

    // Every hosted provider whose console issues a key declares the entry, and
    // the entry is usable (it opens that offering's console URL) rather than an
    // unwired authorization.
    for (const provider of ['openai', 'anthropic', 'kimi', 'bailian', 'zhipu']) {
      expect(new Set(consoleEntries(provider))).toEqual(new Set(['browser-login']));
      for (const offering of products.get(provider)!.offerings) {
        for (const method of offering.authorizationMethods ?? []) {
          if (method.connectMode === 'browserAssistedApiKey') expect(method.lifecycle).toBe('active');
        }
      }
    }

    // DeepSeek has no account console, Ollama is a local service, and custom is
    // configured inside Xpod: none of them declares a login entry.
    for (const provider of ['deepseek', 'ollama', 'custom']) {
      expect(consoleEntries(provider)).toEqual([]);
    }
    expect(products.get('deepseek')!.offerings
      .flatMap((offering) => offering.authorizationMethods ?? [])
      .map((method) => method.id)).toEqual(['api-key']);
  });

  it('marks every current Bailian offering active and keeps Coding Plan Lite out of the current catalog', () => {
    const bailian = createDefaultProviderRegistry().requireProduct('bailian');

    expect(bailian.offerings.map((offering) => ({
      id: offering.id,
      lifecycle: offering.lifecycle,
    }))).toEqual([
      { id: 'pay-as-you-go', lifecycle: 'active' },
      { id: 'token-plan', lifecycle: 'active' },
      { id: 'token-plan-team', lifecycle: 'active' },
      { id: 'coding-plan', lifecycle: 'active' },
    ]);
    expect(bailian.offerings.map((offering) => offering.id)).not.toContain('coding-plan-lite');
  });

  it('normalizes offering runtime providers to their provider product', () => {
    const registry = createDefaultProviderRegistry();

    expect(registry.requireProduct('bailian-coding-plan').id).toBe('bailian');
    expect(registry.requireProduct('bailian-token-plan').id).toBe('bailian');
  });

  it('keeps offering and authentication mode independent', () => {
    const kimi = createDefaultProviderRegistry().requireProduct('kimi');

    expect(kimi.offerings).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: 'subscription-key',
        authModes: ['apiKey'],
        credentialPrefixHints: ['sk-kimi-'],
      }),
      expect.objectContaining({ id: 'api-platform', authModes: ['apiKey'] }),
    ]));
  });

  it('describes Kimi subscription and API platform endpoints separately', () => {
    const kimi = createDefaultProviderRegistry().requireProduct('kimi');
    const subscriptionKey = offeringById(kimi.offerings, 'subscription-key');
    const apiPlatform = offeringById(kimi.offerings, 'api-platform');

    expect(subscriptionKey).toMatchObject({
      kind: 'token-plan',
      authModes: ['apiKey'],
    });
    expect(subscriptionKey.oauthIntegrationId).toBeUndefined();
    expect(endpointMap(subscriptionKey)).toEqual({
      chatCompletions: 'https://api.kimi.com/coding/v1',
      anthropic: 'https://api.kimi.com/coding/',
    });
    expect(apiPlatform).toMatchObject({
      kind: 'api-platform',
      authModes: ['apiKey'],
    });
    expect(apiPlatform.oauthIntegrationId).toBeUndefined();
    expect(endpointMap(apiPlatform)).toEqual({
      chatCompletions: 'https://api.moonshot.ai/v1',
    });
  });

  it('describes Bailian offerings with exact OpenAI-compatible and Anthropic-compatible endpoints', () => {
    const bailian = createDefaultProviderRegistry().requireProduct('bailian');

    expect(bailian.offerings.map((offering) => ({
      id: offering.id,
      kind: offering.kind,
      authModes: offering.authModes,
      endpoints: endpointMap(offering),
    }))).toEqual([
      {
        id: 'pay-as-you-go',
        kind: 'api-platform',
        authModes: ['apiKey'],
        endpoints: {
          chatCompletions: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
          anthropic: 'https://dashscope.aliyuncs.com/apps/anthropic',
        },
      },
      {
        id: 'token-plan',
        kind: 'token-plan',
        authModes: ['apiKey'],
        endpoints: {
          chatCompletions: 'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1',
          anthropic: 'https://token-plan.cn-beijing.maas.aliyuncs.com/apps/anthropic',
        },
      },
      {
        id: 'token-plan-team',
        kind: 'token-plan',
        authModes: ['apiKey'],
        endpoints: {
          chatCompletions: 'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1',
          anthropic: 'https://token-plan.cn-beijing.maas.aliyuncs.com/apps/anthropic',
        },
      },
      {
        id: 'coding-plan',
        kind: 'token-plan',
        authModes: ['apiKey'],
        endpoints: {
          chatCompletions: 'https://coding.dashscope.aliyuncs.com/v1',
          anthropic: 'https://coding.dashscope.aliyuncs.com/apps/anthropic',
        },
      },
    ]);
  });

  it('keeps Coding Plan Lite out of the current catalog because it is legacy-only', () => {
    const ids = createDefaultProviderRegistry().requireProduct('bailian').offerings.map((item) => item.id);

    expect(ids).not.toContain('coding-plan-lite');
  });

  it('publishes Zhipu API Platform and GLM Coding Plan as distinct OpenAI-compatible Offerings', () => {
    const registry = createDefaultProviderRegistry();
    const zhipu = registry.requireProduct('zhipu');

    expect(zhipu.offerings.map((offering) => ({
      id: offering.id,
      kind: offering.kind,
      authModes: offering.authModes,
      endpoints: endpointMap(offering),
      modelDiscovery: offering.modelDiscovery,
    }))).toEqual([
      {
        id: 'api-platform',
        kind: 'api-platform',
        authModes: ['apiKey'],
        endpoints: { chatCompletions: 'https://open.bigmodel.cn/api/paas/v4' },
        modelDiscovery: { strategy: 'openaiCompatible', path: '/models', endpointProtocol: 'chatCompletions' },
      },
      {
        id: 'coding-plan',
        kind: 'token-plan',
        authModes: ['apiKey'],
        endpoints: { chatCompletions: 'https://open.bigmodel.cn/api/coding/paas/v4' },
        modelDiscovery: { strategy: 'openaiCompatible', path: '/models', endpointProtocol: 'chatCompletions' },
      },
    ]);
    expect(registry.requireProvider('zhipu')).toMatchObject({
      defaultBaseUrl: 'https://open.bigmodel.cn/api/paas/v4',
      safeBaseUrls: [
        'https://open.bigmodel.cn/api/paas/v4',
        'https://open.bigmodel.cn/api/coding/paas/v4',
      ],
      protocols: ['chatCompletions'],
    });
  });

  it('publishes Ollama as a local OpenAI-compatible Offering without API-key auth', () => {
    const registry = createDefaultProviderRegistry();
    const ollama = registry.requireProduct('ollama');

    expect(ollama.offerings.map((offering) => ({
      id: offering.id,
      kind: offering.kind,
      authModes: offering.authModes,
      auth: offering.auth.map((capability) => capability.protocol),
      endpoints: endpointMap(offering),
      quota: offering.quota,
    }))).toEqual([
      {
        id: 'local',
        kind: 'local',
        authModes: ['local'],
        auth: ['local-none'],
        endpoints: { chatCompletions: 'http://localhost:11434/v1' },
        quota: { strategy: 'unsupported', url: 'https://ollama.com' },
      },
    ]);
    expect(registry.requireProvider('ollama')).toMatchObject({
      defaultBaseUrl: 'http://localhost:11434/v1',
      safeBaseUrls: ['http://localhost:11434/v1'],
      protocols: ['chatCompletions'],
      authModes: ['connectUnsupported'],
    });
  });

  it('publishes custom OpenAI and Anthropic compatible offerings without a quota API', () => {
    const registry = createDefaultProviderRegistry();
    const custom = registry.requireProduct('custom');

    expect(custom.offerings.filter((offering) => offering.quota.strategy === 'unsupported').map((offering) => ({
      id: offering.id,
      kind: offering.kind,
      authModes: offering.authModes,
      quota: offering.quota.strategy,
      endpoints: endpointMap(offering),
    }))).toEqual([
      {
        id: 'openai-compatible',
        kind: 'api-platform',
        authModes: ['apiKey'],
        quota: 'unsupported',
        endpoints: { chatCompletions: 'https://example.invalid/v1' },
      },
      {
        id: 'anthropic-compatible',
        kind: 'api-platform',
        authModes: ['apiKey'],
        quota: 'unsupported',
        endpoints: { anthropic: 'https://example.invalid/v1' },
      },
    ]);
    expect(registry.requireOffering('custom', 'openai-compatible').upstream).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ capability: 'balance', protocol: 'unsupported-quota' }),
      ]),
    );
  });
});

describe('ProviderRegistry embedding catalog', () => {
  it('provides the embedding models a deployment may use', () => {
    const registry = createDefaultProviderRegistry();

    expect(registry.listManagedEmbeddingModels('openai').map((model) => model.id))
      .toEqual(['text-embedding-3-small', 'text-embedding-3-large']);
    expect(registry.listManagedEmbeddingModels('bailian').map((model) => model.id))
      .toEqual(['text-embedding-v4']);
    expect(registry.listManagedEmbeddingModels('zhipu').map((model) => model.id))
      .toEqual(['embedding-2']);
    // Providers without an embedding product stay empty instead of advertising one.
    expect(registry.listManagedEmbeddingModels('deepseek')).toEqual([]);
    expect(registry.listManagedEmbeddingModels('kimi')).toEqual([]);
    expect(registry.listManagedEmbeddingModels('custom')).toEqual([]);
  });

  it('resolves runtime provider vocabularies onto catalog providers', () => {
    const registry = createDefaultProviderRegistry();

    expect(registry.resolveManagedProviderId('dashscope')).toBe('bailian');
    expect(registry.resolveManagedProviderId('qwen')).toBe('bailian');
    expect(registry.resolveManagedProviderId('moonshot')).toBe('kimi');
    expect(registry.resolveManagedProviderId('bedrock')).toBeUndefined();
    expect(registry.isManagedEmbeddingModel('dashscope', 'text-embedding-v4')).toBe(true);
    expect(registry.isManagedEmbeddingModel('bailian', 'text-embedding-v4')).toBe(true);
    expect(registry.isManagedEmbeddingModel('bailian', 'text-embedding-3-small')).toBe(false);
    expect(registry.isManagedEmbeddingModel('bedrock', 'text-embedding-v4')).toBe(false);
  });

  it('keeps chat models out of the embedding catalog', () => {
    const registry = createDefaultProviderRegistry();

    expect(registry.isManagedEmbeddingModel('openai', 'gpt-5')).toBe(false);
    expect(registry.isManagedEmbeddingModel('openai', 'text-embedding-3-small')).toBe(true);
  });

  it('keeps embedding capability when models.dev merges a provider catalog', () => {
    const registry = createDefaultProviderRegistry();

    registry.mergeDiscoveredModels('openai', [{
      id: 'text-embedding-3-small',
      contextWindow: 8192,
      metadata: { source: 'models.dev' },
    }]);

    expect(registry.isManagedEmbeddingModel('openai', 'text-embedding-3-small')).toBe(true);
  });
});

describe('gateway embedding catalog adapter', () => {
  const registry = createDefaultProviderRegistry();

  it('provides the operator-designated endpoint for cloud providers', () => {
    const catalog = createGatewayEmbeddingModelCatalog(registry, 'cloud');

    expect(catalog.managedEmbeddingBaseUrl('openai')).toBe('https://api.openai.com/v1');
    expect(catalog.managedEmbeddingBaseUrl('dashscope'))
      .toBe('https://dashscope.aliyuncs.com/compatible-mode/v1');
    expect(catalog.isManagedEmbeddingModel('openai', 'text-embedding-3-small')).toBe(true);
  });

  it('never provides a local-only provider in cloud', () => {
    const catalog = createGatewayEmbeddingModelCatalog(registry, 'cloud');

    // Ollama's only offering is a local daemon; pinning Cloud egress to it would
    // mean Cloud calling its own loopback.
    expect(catalog.managedEmbeddingBaseUrl('ollama')).toBeUndefined();
    expect(catalog.isManagedEmbeddingModel('ollama', 'nomic-embed-text')).toBe(false);
  });

  it('keeps local-only providers usable in a local deployment', () => {
    const catalog = createGatewayEmbeddingModelCatalog(registry, 'local');

    expect(catalog.managedEmbeddingBaseUrl('ollama')).toBe('http://localhost:11434/v1');
    expect(catalog.isManagedEmbeddingModel('ollama', 'nomic-embed-text')).toBe(true);
  });
});

describe('ProviderRegistry deployment provider set', () => {
  const registry = createDefaultProviderRegistry();

  it('cloud provides only the operator-designated providers', () => {
    expect(registry.isProvidedInDeployment('openai', 'cloud')).toBe(true);
    expect(registry.isProvidedInDeployment('bailian', 'cloud')).toBe(true);
    expect(registry.isProvidedInDeployment('zhipu', 'cloud')).toBe(true);
    // Self-hosted endpoints and local daemons are Local-only.
    expect(registry.isProvidedInDeployment('custom', 'cloud')).toBe(false);
    expect(registry.isProvidedInDeployment('ollama', 'cloud')).toBe(false);
    expect(registry.isProvidedInDeployment('bedrock', 'cloud')).toBe(false);
    expect(registry.listProvidedProviders('cloud').map((provider) => provider.id))
      .toEqual(['openai', 'anthropic', 'kimi', 'bailian', 'deepseek', 'zhipu']);
  });

  it('local provides every catalog provider', () => {
    expect(registry.isProvidedInDeployment('custom', 'local')).toBe(true);
    expect(registry.isProvidedInDeployment('ollama', 'local')).toBe(true);
    expect(registry.listProvidedProviders('local').map((provider) => provider.id))
      .toEqual(['openai', 'anthropic', 'kimi', 'bailian', 'deepseek', 'zhipu', 'ollama', 'custom']);
  });
});

describe('ProviderRegistry credential offering boundary', () => {
  const registry = createDefaultProviderRegistry();
  const boundary = (provider: string, authMode: 'apiKey' | 'deviceCodeOAuth' | 'local', offeringId?: string) =>
    credentialOfferingBoundary(registry.getProduct(provider), { provider, authMode, offeringId });

  it('resolves an explicit declared offering to one canonical billing scope', () => {
    expect(boundary('bailian', 'apiKey', 'token-plan')).toEqual({
      kind: 'offering',
      scope: 'bailian/token-plan:token-plan',
    });
    // Two offerings that serve the same runtime provider id must not collide.
    expect(boundary('bailian', 'apiKey', 'pay-as-you-go')).not.toEqual(
      boundary('bailian', 'apiKey', 'token-plan'),
    );
  });

  it('claims an id-less ordinary API-key row through the unique catalog offering', () => {
    expect(boundary('deepseek', 'apiKey')).toEqual({ kind: 'offering', scope: 'deepseek/api-platform:api-platform' });
    expect(boundary('openai', 'apiKey')).toEqual({ kind: 'offering', scope: 'openai/api-platform:api-platform' });
  });

  it('treats an id-less row with several compatible offerings as unresolved', () => {
    // `bailian-token-plan` is declared by both `token-plan` and `token-plan-team`.
    expect(boundary('bailian-token-plan', 'apiKey')).toEqual({ kind: 'unresolved' });
  });

  it('refuses an unknown or auth-incompatible declared offering instead of guessing', () => {
    expect(boundary('openai', 'apiKey', 'not-a-catalog-offering')).toEqual({ kind: 'unresolved' });
    // `official-subscription` is OAuth-only, so an API key naming it is contradictory.
    expect(boundary('openai', 'apiKey', 'official-subscription')).toEqual({ kind: 'unresolved' });
  });

  it('reports an unmodeled deployment provider as having no catalog billing axis', () => {
    expect(credentialOfferingBoundary(undefined, { provider: 'test-provider', authMode: 'apiKey' }))
      .toEqual({ kind: 'unmodeled' });
  });

  it('exposes one canonical offering resolver and scope for every caller', () => {
    const registry = createDefaultProviderRegistry();
    expect(providerOfferingScope(registry.requireProduct('bailian'), registry.requireOffering('bailian', 'token-plan')))
      .toBe('bailian/token-plan:token-plan');
    expect(resolveCredentialOffering(registry.getProduct('bailian'), {
      provider: 'bailian-token-plan', authMode: 'apiKey', offeringId: 'token-plan-team',
    })?.id).toBe('token-plan-team');
    // An unknown or auth-incompatible declaration resolves to nothing so callers
    // fail closed instead of guessing.
    expect(resolveCredentialOffering(registry.getProduct('openai'), {
      provider: 'openai', authMode: 'apiKey', offeringId: 'official-subscription',
    })).toBeUndefined();
    expect(resolveCredentialOffering(undefined, { provider: 'x', authMode: 'apiKey' })).toBeUndefined();
  });

  it('keeps the two generic custom pools separate', () => {
    expect(boundary('custom', 'apiKey', 'openai-compatible')).not.toEqual(
      boundary('custom', 'apiKey', 'anthropic-compatible'),
    );
  });
});

it('declares Go quota and a separate models address without changing ordinary custom offerings', () => {
  const registry = createDefaultProviderRegistry();
  const offering = registry.getOffering('custom', 'opencode-go')!;
  expect(offering.endpoints[0].baseUrl).toBe('https://opencode.ai/inference/go/openai/v1');
  expect(offering.modelDiscovery.baseUrl).toBe('https://opencode.ai/inference/go/v1');
  expect(offering.upstream.find((item) => item.capability === 'quota')).toMatchObject({ protocol: 'usage-percent-windows', options: { url: 'https://opencode.ai/inference/go/v1/usage', windows: { rolling: 'five-hour', weekly: 'weekly', monthly: 'monthly' } } });
  expect(registry.getOffering('custom', 'openai-compatible')!.upstream.some((item) => item.protocol === 'usage-percent-windows')).toBe(false);
});
