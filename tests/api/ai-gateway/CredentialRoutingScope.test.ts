import { describe, expect, it } from 'vitest';

import {
  credentialRoutingScope,
  mergeRuntimeCredential,
  offeringRuntimeCredential,
  resolveDispatchOffering,
  sameCredentialRoutingScope,
} from '../../../src/api/ai-gateway/routing/CredentialRoutingScope';
import { createDefaultProviderRegistry } from '../../../src/api/ai-gateway/providers/ProviderRegistry';
import type { GatewayProtocol } from '../../../src/api/ai-gateway/types';

const registry = createDefaultProviderRegistry();

function scope(input: {
  provider: string;
  authMode?: 'apiKey' | 'deviceCodeOAuth' | 'local';
  offeringId?: string;
  metadata?: Record<string, unknown>;
  runtimeCredential?: { baseUrl?: string; compatibility?: 'auto' | 'openai' | 'anthropic' };
  protocol?: GatewayProtocol;
}) {
  return credentialRoutingScope({
    product: registry.getProduct(input.provider),
    provider: registry.getProvider(input.provider),
    protocol: input.protocol,
    credential: {
      provider: input.provider,
      authMode: input.authMode ?? 'apiKey',
      offeringId: input.offeringId,
      metadata: input.metadata,
      runtimeCredential: input.runtimeCredential,
    },
  });
}

describe('CredentialRoutingScope', () => {
  it('proves a catalog offering plus the destination as one opaque scope', () => {
    const first = scope({ provider: 'custom', offeringId: 'openai-compatible',
      metadata: { baseUrl: 'https://included.example/v1' } });
    const same = scope({ provider: 'custom', offeringId: 'openai-compatible',
      metadata: { baseUrl: 'https://included.example/v1/' } });
    const other = scope({ provider: 'custom', offeringId: 'openai-compatible',
      metadata: { baseUrl: 'https://alternate.example/v1' } });

    expect(first.kind).toBe('scope');
    expect(sameCredentialRoutingScope(first, same)).toBe(true);
    expect(sameCredentialRoutingScope(first, other)).toBe(false);
    // The destination facet is an opaque digest: no URL, credential or owner
    // material appears in the value used to group rotation/failover. The
    // offering facet is catalog content, not user data.
    const serialized = JSON.stringify(first);
    expect(serialized).not.toContain('included.example');
    expect(serialized).toContain('"kind":"scope"');
    expect(serialized).toContain('custom/openai-compatible:api-platform');
  });

  it('keeps two billings apart even at the same destination', () => {
    const included = scope({ provider: 'bailian', offeringId: 'token-plan',
      metadata: { baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1' } });
    const metered = scope({ provider: 'bailian', offeringId: 'pay-as-you-go',
      metadata: { baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1' } });
    expect(sameCredentialRoutingScope(included, metered)).toBe(false);
  });

  it('fails closed for an offering the catalog contradicts', () => {
    expect(scope({ provider: 'openai', offeringId: 'not-a-catalog-offering' }))
      .toMatchObject({ kind: 'unresolved', facet: 'offering' });
    // `official-subscription` is OAuth-only; an API key naming it is contradictory.
    expect(scope({ provider: 'openai', offeringId: 'official-subscription' }))
      .toMatchObject({ kind: 'unresolved' });
    expect(scope({ provider: 'bailian-token-plan' })).toMatchObject({ kind: 'unresolved' });
  });

  it('fails closed when the effective destination cannot be normalized', () => {
    expect(scope({ provider: 'custom', offeringId: 'openai-compatible',
      metadata: { baseUrl: 'not-a-url' } })).toMatchObject({ kind: 'unresolved', facet: 'endpoint' });
  });

  it('compares an unmodeled provider by destination alone', () => {
    const product = undefined;
    const provider = registry.requireProvider('custom');
    const base = { product, provider, credential: { provider: 'fixture', authMode: 'apiKey' as const } };
    const left = credentialRoutingScope({ ...base, credential: {
      ...base.credential, metadata: { baseUrl: 'https://one.example/v1' },
    } });
    const right = credentialRoutingScope({ ...base, credential: {
      ...base.credential, metadata: { baseUrl: 'https://two.example/v1' },
    } });
    expect(left.kind).toBe('scope');
    expect(sameCredentialRoutingScope(left, right)).toBe(false);
  });

  it('applies the real dispatch precedence: stored runtime wins over metadata', () => {
    const merged = mergeRuntimeCredential({
      offering: { baseUrl: 'https://offering.example/v1', keyType: 'tokenPlan' },
      metadata: {
        baseUrl: 'https://metadata.example/v1',
        runtimeCredential: { baseUrl: 'https://nested.example/v1', region: 'cn' },
      },
      stored: { baseUrl: 'https://stored.example/v1' },
    });
    expect(merged).toMatchObject({
      baseUrl: 'https://stored.example/v1',
      keyType: 'tokenPlan',
      region: 'cn',
    });
  });

  it('groups an inferred Messages credential with the same explicit compatibility', () => {
    const common = { provider: 'custom', offeringId: 'anthropic-compatible', protocol: 'anthropic' as const };
    const implicit = scope({ ...common, metadata: { baseUrl: 'https://custom.example/v1' } });
    const explicit = scope({ ...common, metadata: { baseUrl: 'https://custom.example/v1', compatibility: 'anthropic' } });
    const override = scope({ ...common, metadata: { baseUrl: 'https://custom.example/v1', compatibility: 'openai' } });
    expect(implicit.kind).toBe('scope');
    expect(sameCredentialRoutingScope(implicit, explicit)).toBe(true);
    expect(sameCredentialRoutingScope(implicit, override)).toBe(false);
  });

  it('resolves the offering the dispatcher actually uses, including a legacy coding plan', () => {
    const explicit = resolveDispatchOffering(registry.getProduct('bailian'), {
      provider: 'bailian', authMode: 'apiKey', offeringId: 'token-plan',
    });
    expect(explicit.offering?.id).toBe('token-plan');
    expect(offeringRuntimeCredential(explicit.offering, 'chatCompletions')).toMatchObject({
      baseUrl: 'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1',
      keyType: 'tokenPlan',
    });

    const coding = resolveDispatchOffering(registry.getProduct('bailian'), {
      provider: 'bailian', authMode: 'apiKey', offeringId: 'coding-plan',
    });
    expect(offeringRuntimeCredential(coding.offering, 'chatCompletions')).toMatchObject({
      keyType: 'codingPlan',
    });
    expect(resolveDispatchOffering(registry.getProduct('bailian'), {
      provider: 'bailian', authMode: 'apiKey', offeringId: 'not-a-catalog-offering',
    })).toMatchObject({ incompatibleOffering: true });
  });
});

describe('CredentialRoutingScope protocol-specific effective endpoint', () => {
  // One offering, two protocol endpoints. `kimi/subscription-key` genuinely
  // declares Chat under `.../coding/v1` and Messages under `.../coding/`, which
  // is exactly the shape a protocol-blind scope gets wrong.
  const chatEndpoint = 'https://api.kimi.com/coding/v1';
  const messagesEndpoint = 'https://api.kimi.com/coding/';

  it('binds a Messages request to the Messages endpoint and a Chat request to the Chat endpoint', () => {
    const messages = scope({ provider: 'kimi', offeringId: 'subscription-key', protocol: 'anthropic' });
    const chat = scope({ provider: 'kimi', offeringId: 'subscription-key', protocol: 'chatCompletions' });
    expect(messages.kind).toBe('scope');
    expect(chat.kind).toBe('scope');
    expect(sameCredentialRoutingScope(messages, chat)).toBe(false);

    // Two connections of the offering with no override are interchangeable for
    // the *same* protocol, and only for that protocol.
    const peerMessages = scope({ provider: 'kimi', offeringId: 'subscription-key', protocol: 'anthropic' });
    expect(sameCredentialRoutingScope(messages, peerMessages)).toBe(true);
  });

  it('rejects an override that points at another protocol endpoint when dispatching Messages', () => {
    const primary = scope({ provider: 'kimi', offeringId: 'subscription-key', protocol: 'anthropic' });
    // The override happens to equal this offering's Chat endpoint. For a Messages
    // request the actual destination differs, so it is not a legal peer.
    const chatOverride = scope({
      provider: 'kimi', offeringId: 'subscription-key', protocol: 'anthropic',
      metadata: { baseUrl: chatEndpoint },
    });
    expect(sameCredentialRoutingScope(primary, chatOverride)).toBe(false);
    // ... while an override equal to the Messages endpoint would be equivalent.
    const messagesOverride = scope({
      provider: 'kimi', offeringId: 'subscription-key', protocol: 'anthropic',
      metadata: { baseUrl: messagesEndpoint },
    });
    expect(sameCredentialRoutingScope(primary, messagesOverride)).toBe(true);
  });

  it('keeps stored and nested runtime overrides protocol-aware, with stored still winning', () => {
    const chatOverride = scope({
      provider: 'kimi', offeringId: 'subscription-key', protocol: 'anthropic',
      runtimeCredential: { baseUrl: chatEndpoint },
    });
    expect(sameCredentialRoutingScope(
      scope({ provider: 'kimi', offeringId: 'subscription-key', protocol: 'anthropic' }),
      chatOverride,
    )).toBe(false);

    // Nested metadata override participates too.
    const nestedChat = scope({
      provider: 'kimi', offeringId: 'subscription-key', protocol: 'anthropic',
      metadata: { runtimeCredential: { baseUrl: chatEndpoint } },
    });
    expect(sameCredentialRoutingScope(
      scope({ provider: 'kimi', offeringId: 'subscription-key', protocol: 'anthropic' }),
      nestedChat,
    )).toBe(false);

    // A stored override wins over metadata, so identical metadata plus a stored
    // Chat endpoint is a different Messages destination.
    const storedWins = scope({
      provider: 'kimi', offeringId: 'subscription-key', protocol: 'anthropic',
      metadata: { baseUrl: messagesEndpoint },
      runtimeCredential: { baseUrl: chatEndpoint },
    });
    expect(sameCredentialRoutingScope(
      scope({ provider: 'kimi', offeringId: 'subscription-key', protocol: 'anthropic',
        metadata: { baseUrl: messagesEndpoint } }),
      storedWins,
    )).toBe(false);
  });

  it('uses the established legacy Coding Plan Messages endpoint, not Chat', () => {
    // `bailian/coding-plan` dispatches Messages under `.../apps/anthropic` and
    // Chat under `.../v1`; the Messages identity must be the former.
    const messages = scope({ provider: 'bailian', offeringId: 'coding-plan', protocol: 'anthropic' });
    expect(messages.kind).toBe('scope');
    const chatOverride = scope({
      provider: 'bailian', offeringId: 'coding-plan', protocol: 'anthropic',
      metadata: { baseUrl: 'https://coding.dashscope.aliyuncs.com/v1' },
    });
    expect(sameCredentialRoutingScope(messages, chatOverride)).toBe(false);
    const messagesOverride = scope({
      provider: 'bailian', offeringId: 'coding-plan', protocol: 'anthropic',
      metadata: { baseUrl: 'https://coding.dashscope.aliyuncs.com/apps/anthropic' },
    });
    expect(sameCredentialRoutingScope(messages, messagesOverride)).toBe(true);
  });

  it('stays conservative without a protocol instead of narrowing to Chat', () => {
    const anyProtocol = scope({ provider: 'kimi', offeringId: 'subscription-key' });
    expect(anyProtocol.kind).toBe('scope');
    // An override equal to any one declared endpoint is a change for the other
    // protocols, so an unresolved caller must not see it as equivalent.
    expect(sameCredentialRoutingScope(anyProtocol, scope({
      provider: 'kimi', offeringId: 'subscription-key', metadata: { baseUrl: chatEndpoint },
    }))).toBe(false);
    // Two untouched peers of one offering still match.
    expect(sameCredentialRoutingScope(anyProtocol, scope({
      provider: 'kimi', offeringId: 'subscription-key',
    }))).toBe(true);
  });
});
