import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CUSTOM_DEFAULT_OFFERINGS,
  DEFAULT_PROVIDER_OFFERINGS,
  PROVIDER_OFFERINGS,
  PROVIDER_LABELS,
  canChangeCredentialOffering,
  credentialMigrationEndpoint,
  isCredentialMigrationEndpoint,
} from '@undefineds.co/ai-connections/provider-catalog';
import { createDefaultProviderRegistry, DEFAULT_PROVIDER_PRODUCT_DESCRIPTORS } from '../../../src/api/ai-gateway/providers/ProviderRegistry';

/**
 * The server projects its product catalog from @undefineds.co/ai-connections, so
 * Models discovery metadata must never overwrite the capability catalog's
 * product content. The wiring must also preserve a catalog provider
 * or offering that never reaches the published products, or a runtime capability
 * override that stops applying because its offering was renamed.
 */
function catalogOfferings(providerId: string): typeof DEFAULT_PROVIDER_OFFERINGS {
  if (providerId === 'custom') return CUSTOM_DEFAULT_OFFERINGS;
  return (PROVIDER_OFFERINGS as Record<string, typeof DEFAULT_PROVIDER_OFFERINGS>)[providerId]
    ?? DEFAULT_PROVIDER_OFFERINGS;
}

function publishedOffering(providerId: string, offeringId: string) {
  const product = DEFAULT_PROVIDER_PRODUCT_DESCRIPTORS.find((candidate) => candidate.id === providerId);
  if (!product) throw new Error(`provider ${providerId} is missing from the published catalog`);
  const offering = product.offerings.find((candidate) => candidate.id === offeringId);
  if (!offering) throw new Error(`offering ${providerId}/${offeringId} is missing from the published catalog`);
  return offering;
}

describe('provider catalog wiring', () => {
  afterEach(() => {
    vi.doUnmock('@undefineds.co/models');
    vi.resetModules();
  });

  it('publishes offering content from the capability catalog without legacy metadata overrides', () => {
    for (const product of DEFAULT_PROVIDER_PRODUCT_DESCRIPTORS) {
      for (const source of catalogOfferings(product.id)) {
        expect(publishedOffering(product.id, source.id)).toMatchObject(source);
      }
    }
  });

  it('ignores stale models product content while keeping the published capability declaration', async () => {
    vi.doMock('@undefineds.co/models', async () => {
      const actual = await vi.importActual<typeof import('@undefineds.co/models')>('@undefineds.co/models');
      return {
        ...actual,
        getBuiltinProvider: (slug: string) => {
          const provider = actual.getBuiltinProvider(slug);
          return provider && {
            ...provider,
            displayName: 'Stale discovery product',
            offerings: provider.offerings?.map((offering) => ({
              ...offering,
              label: 'Stale discovery offering',
              productLabel: 'Stale discovery label',
              consoleUrl: 'https://legacy.example/console',
              subscriptionUrl: 'https://legacy.example/subscription',
            })),
          };
        },
      };
    });
    vi.resetModules();
    const { createDefaultProviderRegistry } = await import('../../../src/api/ai-gateway/providers/ProviderRegistry');
    const registry = createDefaultProviderRegistry();
    const source = catalogOfferings('anthropic').find((offering) => offering.id === 'official-subscription')!;

    expect(registry.requireOffering('anthropic', source.id)).toMatchObject(source);
    expect(registry.requireProduct('anthropic').label).not.toBe('Stale discovery product');
  });

  it('publishes every catalog provider', () => {
    const expected = Object.keys(PROVIDER_LABELS).sort();
    const published = DEFAULT_PROVIDER_PRODUCT_DESCRIPTORS.map((product) => product.id).sort();
    expect(published).toEqual(expected);
    for (const product of DEFAULT_PROVIDER_PRODUCT_DESCRIPTORS) {
      expect(product.label).toBe(PROVIDER_LABELS[product.id as keyof typeof PROVIDER_LABELS]);
    }
  });

  it('uses capability catalog labels for default runtime provider descriptors', () => {
    for (const provider of createDefaultProviderRegistry().listProviders()) {
      expect(provider.label).toBe(PROVIDER_LABELS[provider.id as keyof typeof PROVIDER_LABELS]);
    }
  });

  it('publishes every catalog offering of every provider', () => {
    for (const product of DEFAULT_PROVIDER_PRODUCT_DESCRIPTORS) {
      expect({
        provider: product.id,
        offerings: product.offerings.map((offering) => offering.id),
      }).toEqual({
        provider: product.id,
        offerings: catalogOfferings(product.id).map((offering) => offering.id),
      });
    }
  });

  it('keeps runtime capability overrides attached to the offerings they describe', () => {
    const protocols = (providerId: string, offeringId: string): string[] =>
      publishedOffering(providerId, offeringId).upstream.map((capability) => capability.protocol);

    // Renaming an offering in the shared catalog would detach these overrides
    // without any other symptom. The retired Claude subscription has no runtime
    // override at all, so it keeps the catalog's generic projection rather than a
    // bespoke rolling-quota client.
    expect(protocols('anthropic', 'official-subscription')).toEqual([ 'openai-models', 'unsupported-quota' ]);
    expect(protocols('kimi', 'subscription-key')).toEqual([ 'openai-models', 'chatCompletions', 'anthropic', 'rolling-quota-windows' ]);
    expect(protocols('kimi', 'api-platform')).toEqual([ 'openai-models', 'chatCompletions', 'api-balance' ]);
    expect(protocols('deepseek', 'api-platform')).toEqual([ 'openai-models', 'chatCompletions', 'api-balance' ]);
  });

  it('publishes no bespoke Codex route for the unadmitted OpenAI subscription', () => {
    // With no registration there is no runtime capability override, so the
    // offering keeps the catalog's generic projection: its declared endpoint and
    // protocols, never a Codex models client or rolling-quota handler.
    const upstream = publishedOffering('openai', 'official-subscription').upstream;
    expect(upstream).toEqual([
      {
        capability: 'models',
        protocol: 'openai-models',
        options: { path: '/models', endpointProtocol: 'responses' },
      },
      {
        capability: 'inference',
        protocol: 'responses',
        options: { baseUrl: 'https://api.openai.com/v1' },
      },
      { capability: 'quota', protocol: 'unsupported-quota' },
    ]);
    expect(upstream.map((capability) => capability.protocol)).not.toContain('codex-models');
    expect(upstream.map((capability) => capability.protocol)).not.toContain('rolling-quota-windows');
    // The retired ChatGPT backend is not advertised anywhere in the projection.
    expect(JSON.stringify(upstream)).not.toContain('chatgpt.com/backend-api');
  });

  it('derives an inference capability from every catalog endpoint', () => {
    // An offering without a capability override must publish one inference route
    // per declared endpoint, otherwise the projected endpoints route nowhere.
    expect(publishedOffering('openai', 'api-platform').upstream).toEqual(expect.arrayContaining([
      expect.objectContaining({
        capability: 'inference',
        protocol: 'responses',
        options: { baseUrl: 'https://api.openai.com/v1' },
      }),
      expect.objectContaining({
        capability: 'inference',
        protocol: 'chatCompletions',
        options: { baseUrl: 'https://api.openai.com/v1' },
      }),
    ]));
  });

  it('scopes a declared migration to the target offering own endpoint', () => {
    // The declared transition is opt-in catalog content ...
    expect(canChangeCredentialOffering('custom', 'openai-compatible', 'opencode-go')).toBe(true);
    expect(credentialMigrationEndpoint('custom', 'openai-compatible', 'opencode-go'))
      .toBe('https://opencode.ai/inference/go/openai/v1');
    // ... and an undeclared source or target has no endpoint to prove.
    for (const [from, to] of [
      ['anthropic-compatible', 'opencode-go'],
      ['openai-compatible', 'anthropic-compatible'],
      ['opencode-go', 'openai-compatible'],
    ] as const) {
      expect(canChangeCredentialOffering('custom', from, to)).toBe(false);
      expect(credentialMigrationEndpoint('custom', from, to)).toBeUndefined();
    }
  });

  it('compares migration endpoints by effective authority and path only', () => {
    const go = 'https://opencode.ai/inference/go/openai/v1';
    expect(isCredentialMigrationEndpoint(go, go)).toBe(true);
    expect(isCredentialMigrationEndpoint(`${go}/`, go)).toBe(true);
    expect(isCredentialMigrationEndpoint('HTTPS://OpenCode.ai/inference/go/openai/v1', go)).toBe(true);
    for (const rejected of [
      'https://gateway.example/v1',
      'https://opencode.ai/inference/go/v1',
      'https://opencode.ai/inference/go/openai',
      'https://opencode.ai/inference/go/openai/v1/extra',
      'http://opencode.ai/inference/go/openai/v1',
      'https://opencode.ai:8443/inference/go/openai/v1',
      'https://opencode.ai/inference/go/openai/v1?x=1',
      'https://user:pass@opencode.ai/inference/go/openai/v1',
      '',
      undefined,
    ]) {
      expect(isCredentialMigrationEndpoint(rejected, go)).toBe(false);
    }
  });

  it('keeps the developer-message restriction on the Kimi coding endpoint', () => {
    expect(publishedOffering('kimi', 'subscription-key').endpoints).toEqual(expect.arrayContaining([
      expect.objectContaining({ protocol: 'chatCompletions', region: 'cn', supportsDeveloperMessages: false }),
    ]));
  });
});
