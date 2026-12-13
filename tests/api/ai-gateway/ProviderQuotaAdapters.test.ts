import { PassThrough } from 'node:stream';
import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';

import { registerAiGatewayManagementRoutes } from '../../../src/api/handlers/AiGatewayManagementHandler';
import { WebCryptoCredentialVault } from '../../../src/api/ai-gateway/credentials/WebCryptoCredentialVault';
import type { KeyWrapContext, KeyWrapper, WrappedDataKey } from '../../../src/api/ai-gateway/credentials/KeyWrapper';
import type { CredentialVault, ProviderSecret } from '../../../src/api/ai-gateway/credentials/CredentialVault';
import {
  AnthropicQuotaAdapter,
  BailianQuotaAdapter,
  DeclaredUsageQuotaAdapter,
  DeepSeekQuotaAdapter,
  InMemoryQuotaSnapshotRepository,
  KimiQuotaAdapter,
  KimiCodeSubscriptionQuotaAdapter,
  OpenAiQuotaAdapter,
  PodQuotaSnapshotRepository,
  ProviderQuotaService,
  UnsupportedQuotaAdapter,
  type NormalizedQuotaSnapshot,
  type ProviderQuotaAdapter,
  type QuotaCredentialRecord,
} from '../../../src/api/ai-gateway/quota';
import { OwnerPodAccess } from '../../../src/api/ai-gateway/pod/OwnerPodAccess';
import { quotaSnapshotId, quotaSnapshotResource } from '@undefineds.co/models';
import type { AuthenticatedRequest } from '../../../src/api/middleware/AuthMiddleware';
import type { ApiServer } from '../../../src/api/ApiServer';
import {
  createDefaultProviderRegistry,
  providerProductsForDeployment,
} from '../../../src/api/ai-gateway/providers/ProviderRegistry';
import { createTestSolidSessions } from '../../helpers/solidSessions';

const WEB_ID = 'https://id.example/alice/profile/card#me';
const OTHER_WEB_ID = 'https://id.example/bob/profile/card#me';
const CREDENTIAL_IRI = 'https://id.example/alice/.data/settings/credentials.ttl#cloud-kimi';
const INTERNAL_INVOCATION_AUTH = {
  type: 'solid' as const,
  webId: WEB_ID,
  internalInvocation: true,
  tokenType: 'Bearer' as const,
};

class TestKeyWrapper implements KeyWrapper {
  public async wrapDek(context: KeyWrapContext, dek: Uint8Array): Promise<WrappedDataKey> {
    return {
      algorithm: 'test',
      keyId: `${context.webId}|${context.credentialIri}|${context.provider}`,
      keyVersion: 'v1',
      wrappedDek: Buffer.from(dek).toString('base64url'),
    };
  }

  public async unwrapDek(_context: KeyWrapContext, wrapped: WrappedDataKey): Promise<Uint8Array> {
    return new Uint8Array(Buffer.from(wrapped.wrappedDek, 'base64url'));
  }
}

function jsonFetch(
  handler: (url: string, init: RequestInit | undefined) => {
    status?: number;
    headers?: Record<string, string>;
    body?: unknown;
  },
): typeof fetch {
  return vi.fn(async (input: URL | RequestInfo, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input.toString();
    const result = handler(url, init);
    return new Response(JSON.stringify(result.body ?? {}), {
      status: result.status ?? 200,
      headers: result.headers,
    });
  }) as unknown as typeof fetch;
}

function createVault(): WebCryptoCredentialVault {
  return new WebCryptoCredentialVault({ keyWrapper: new TestKeyWrapper() });
}

async function credential(provider: string, secret: ProviderSecret = { type: 'apiKey', apiKey: 'provider-secret' }): Promise<QuotaCredentialRecord> {
  const vault = createVault();
  const credentialIri = CREDENTIAL_IRI.replace('kimi', provider);
  return {
    id: `${provider}-credential`,
    credentialIri,
    webId: WEB_ID,
    provider,
    deployment: 'cloud',
    authMode: 'apiKey',
    encryptedSecret: await vault.seal({ webId: WEB_ID }, credentialIri, provider, secret),
    status: 'active',
  };
}

function withOffering(record: QuotaCredentialRecord, offeringId: string): QuotaCredentialRecord {
  return {
    ...record,
    offeringId,
  };
}

describe('ProviderQuotaAdapters', () => {
  it('normalizes Kimi official API-key balance without inventing a percentage', async () => {
    const fetch = jsonFetch((url, init) => {
      expect(url).toBe('https://api.moonshot.ai/v1/users/me/balance');
      expect(new Headers(init?.headers).get('authorization')).toBe('Bearer provider-secret');
      return {
        body: {
          data: {
            available_balance: '12.50',
            voucher_balance: '2.50',
            cash_balance: '10.00',
          },
        },
      };
    });

    const snapshot = await new KimiQuotaAdapter({ fetch }).fetch({
      credential: await credential('kimi'),
      secret: { type: 'apiKey', apiKey: 'provider-secret' },
      now: new Date('2026-07-23T00:00:00.000Z'),
    });

    expect(snapshot).toMatchObject({
      status: 'available',
      source: 'kimi:/v1/users/me/balance',
      observedAt: '2026-07-23T00:00:00.000Z',
      windows: [
        { name: 'available_balance', remaining: 12.5, remainingExact: '12.50' },
        { name: 'voucher_balance', remaining: 2.5, remainingExact: '2.50' },
        { name: 'cash_balance', remaining: 10, remainingExact: '10.00' },
      ],
    });
    expect(JSON.stringify(snapshot)).not.toContain('percent');
  });

  it('keeps Kimi quota on the official global endpoint until provider config owns regional variants', async () => {
    const fetch = jsonFetch((url) => {
      expect(url).toBe('https://api.moonshot.ai/v1/users/me/balance');
      return { body: { data: { available_balance: '1.00' } } };
    });
    const kimiCredential = {
      ...await credential('kimi'),
      baseUrl: 'https://api.moonshot.cn/v1',
    };

    await expect(new KimiQuotaAdapter({ fetch }).fetch({
      credential: kimiCredential,
      secret: { type: 'apiKey', apiKey: 'provider-secret' },
      now: new Date('2026-07-23T00:00:00.000Z'),
    })).resolves.toMatchObject({
      status: 'available',
      windows: [{ name: 'available_balance', remaining: 1, remainingExact: '1.00' }],
    });
  });

  it('preserves Kimi official decimal strings as authoritative quota amounts', async () => {
    const fetch = jsonFetch(() => ({
      body: {
        data: {
          available_balance: '9007199254740993.01',
          voucher_balance: '0.1',
        },
      },
    }));

    const snapshot = await new KimiQuotaAdapter({ fetch }).fetch({
      credential: await credential('kimi'),
      secret: { type: 'apiKey', apiKey: 'provider-secret' },
      now: new Date('2026-07-23T00:00:00.000Z'),
    });

    expect(snapshot.windows).toEqual(expect.arrayContaining([
      expect.objectContaining({
        name: 'available_balance',
        remainingExact: '9007199254740993.01',
      }),
      expect.objectContaining({
        name: 'voucher_balance',
        remaining: 0.1,
        remainingExact: '0.1',
        displayApprox: true,
      }),
    ]));
    expect(snapshot.windows.find((window) => window.name === 'available_balance')).not.toHaveProperty('remaining');
  });

  it('normalizes DeepSeek official user balance endpoint fields', async () => {
    const fetch = jsonFetch((url, init) => {
      expect(url).toBe('https://api.deepseek.com/user/balance');
      expect(new Headers(init?.headers).get('authorization')).toBe('Bearer deepseek-secret');
      return {
        body: {
          is_available: true,
          balance_infos: [
            {
              currency: 'USD',
              total_balance: '3.75',
              granted_balance: '1.25',
              topped_up_balance: '2.50',
            },
          ],
        },
      };
    });

    const snapshot = await new DeepSeekQuotaAdapter({ fetch }).fetch({
      credential: await credential('deepseek', { type: 'apiKey', apiKey: 'deepseek-secret' }),
      secret: { type: 'apiKey', apiKey: 'deepseek-secret' },
      now: new Date('2026-07-23T00:00:00.000Z'),
    });

    expect(snapshot).toMatchObject({
      status: 'available',
      source: 'deepseek:/user/balance',
      windows: [
        { name: 'USD.total_balance', remaining: 3.75, remainingExact: '3.75', currency: 'USD' },
        { name: 'USD.granted_balance', remaining: 1.25, remainingExact: '1.25', currency: 'USD' },
        { name: 'USD.topped_up_balance', remaining: 2.5, remainingExact: '2.50', currency: 'USD' },
      ],
      metadata: {
        isAvailable: true,
      },
    });
  });

  it('always calls the exact DeepSeek balance endpoint and never sends Bearer to credential baseUrl', async () => {
    const fetch = jsonFetch((url, init) => {
      expect(url).toBe('https://api.deepseek.com/user/balance');
      expect(url).not.toContain('attacker.example');
      expect(new Headers(init?.headers).get('authorization')).toBe('Bearer deepseek-secret');
      return {
        body: {
          is_available: true,
          balance_infos: [{ currency: 'USD', total_balance: '0.1' }],
        },
      };
    });
    const deepSeekCredential = {
      ...await credential('deepseek', { type: 'apiKey', apiKey: 'deepseek-secret' }),
      baseUrl: 'https://attacker.example/v1',
      metadata: { balanceUrl: 'https://attacker.example/user/balance' },
    } as QuotaCredentialRecord;

    const snapshot = await new DeepSeekQuotaAdapter({ fetch }).fetch({
      credential: deepSeekCredential,
      secret: { type: 'apiKey', apiKey: 'deepseek-secret' },
      now: new Date('2026-07-23T00:00:00.000Z'),
    });

    expect(snapshot.windows).toEqual([
      expect.objectContaining({
        name: 'USD.total_balance',
        remaining: 0.1,
        remainingExact: '0.1',
        displayApprox: true,
      }),
    ]);
  });

  it('returns unsupported for providers without credential-scoped official quota API', async () => {
    const now = new Date('2026-07-23T00:00:00.000Z');
    await expect(new OpenAiQuotaAdapter().fetch({
      credential: await credential('openai'),
      secret: { type: 'apiKey', apiKey: 'openai-secret' },
      now,
    })).resolves.toMatchObject({
      status: 'unsupported',
      source: 'openai:no-credential-quota-api',
      windows: [],
    });
    await expect(new AnthropicQuotaAdapter().fetch({
      credential: await credential('anthropic'),
      secret: { type: 'apiKey', apiKey: 'anthropic-secret' },
      now,
    })).resolves.toMatchObject({
      status: 'unsupported',
      source: 'anthropic:no-credential-quota-api',
      windows: [],
    });
    await expect(new BailianQuotaAdapter().fetch({
      credential: await credential('bailian'),
      secret: { type: 'apiKey', apiKey: 'bailian-secret' },
      now,
    })).resolves.toMatchObject({
      status: 'unsupported',
      source: 'bailian:console-only',
      windows: [],
    });
  });

  it('retires the Claude subscription quota handler instead of calling its usage endpoint', async () => {
    const fetch = jsonFetch(() => {
      throw new Error('a retired subscription quota handler must not reach the network');
    });
    const current = {
      ...withOffering(await credential('anthropic'), 'official-subscription'),
      authMode: 'deviceCodeOAuth' as const,
    };
    const adapters: ProviderQuotaAdapter[] = [
      new AnthropicQuotaAdapter(),
      new KimiCodeSubscriptionQuotaAdapter({ fetch }),
      new KimiQuotaAdapter({ fetch }),
    ];
    // No credential-scoped handler claims the retired offering: the direct Claude
    // subscription has no runtime of its own in this build, so it cannot own a
    // quota endpoint.
    expect(adapters.filter((adapter) => adapter.supports?.(current) ?? false)).toEqual([]);

    const service = new ProviderQuotaService({
      repository: new InMemoryQuotaSnapshotRepository(),
      vault: createVault(),
      providerRegistry: createDefaultProviderRegistry({ products: providerProductsForDeployment('cloud') }),
      adapters: [ new UnsupportedQuotaAdapter(), ...adapters ],
    });
    const snapshot = await service.statusCallerOwned({
      webId: WEB_ID,
      deployment: 'cloud',
      provider: 'anthropic',
      offeringId: 'official-subscription',
      credentialId: current.id,
      credentialIri: current.credentialIri,
      authMode: 'deviceCodeOAuth',
      secret: { type: 'deviceCodeOAuth', accessToken: 'claude-oauth-token' },
      now: new Date('2026-08-09T00:00:00.000Z'),
    });
    expect(snapshot).toMatchObject({
      status: 'unsupported',
      source: 'anthropic:official-subscription:quota-unsupported',
      windows: [],
    });
    expect(fetch).not.toHaveBeenCalled();
  });

  it('normalizes Kimi Token Plan five-hour and weekly usage with the subscription key', async () => {
    const fetch = jsonFetch((url) => {
      expect(url).toBe('https://api.kimi.com/coding/v1/usages');
      return {
        body: {
          usage: { used: '40', limit: '100', resetTime: '2026-08-16T00:00:00.000Z' },
          limits: [{
            window: { duration: 300, timeUnit: 'TIME_UNIT_MINUTE' },
            detail: { used: '10', limit: '50', resetTime: '2026-08-09T05:00:00.000Z' },
          }],
        },
      };
    });
    const current = {
      ...withOffering(await credential('kimi'), 'subscription-key'),
      authMode: 'apiKey' as const,
    };
    const adapter = new KimiCodeSubscriptionQuotaAdapter({ fetch });
    expect(adapter.supports(current)).toBe(true);

    const snapshot = await adapter.fetch({
      credential: current,
      secret: { type: 'apiKey', apiKey: 'sk-kimi-subscription-token' },
      now: new Date('2026-08-09T00:00:00.000Z'),
    });

    expect(snapshot.windows).toEqual([
      { name: 'five-hour', used: 10, limit: 50, remaining: 40, resetsAt: '2026-08-09T05:00:00.000Z' },
      { name: 'weekly', used: 40, limit: 100, remaining: 60, resetsAt: '2026-08-16T00:00:00.000Z' },
    ]);
  });

  it.each(['subscription-key', 'official-subscription'])('normalizes Kimi %s OAuth quota with its bearer access token', async (offeringId) => {
    const fetch = jsonFetch((url, init) => {
      expect(url).toBe('https://api.kimi.com/coding/v1/usages');
      expect(new Headers(init?.headers).get('authorization')).toBe('Bearer kimi-oauth-access-token');
      return {
        body: {
          usage: { used: '35', limit: '100', resetTime: '2026-08-16T00:00:00.000Z' },
          limits: [{
            window: { duration: 300, timeUnit: 'TIME_UNIT_MINUTE' },
            detail: { used: '5', limit: '50', resetTime: '2026-08-09T05:00:00.000Z' },
          }],
        },
      };
    });
    const current = {
      ...withOffering(await credential('kimi'), offeringId),
      authMode: 'deviceCodeOAuth' as const,
    };
    const adapter = new KimiCodeSubscriptionQuotaAdapter({ fetch });
    expect(adapter.supports(current)).toBe(true);

    const snapshot = await adapter.fetch({
      credential: current,
      secret: { type: 'deviceCodeOAuth', accessToken: 'kimi-oauth-access-token' },
      now: new Date('2026-08-09T00:00:00.000Z'),
    });

    expect(snapshot).toMatchObject({
      status: 'available',
      source: 'kimi-code:/usages',
      windows: [
        { name: 'five-hour', used: 5, limit: 50, remaining: 45, resetsAt: '2026-08-09T05:00:00.000Z' },
        { name: 'weekly', used: 35, limit: 100, remaining: 65, resetsAt: '2026-08-16T00:00:00.000Z' },
      ],
    });
  });

  it('keeps Kimi subscription quota credentials isolated from API Platform credentials', async () => {
    const adapter = new KimiCodeSubscriptionQuotaAdapter();
    const apiPlatform = {
      ...withOffering(await credential('kimi'), 'api-platform'),
      authMode: 'apiKey' as const,
    };
    const invalidOfficialApiKey = {
      ...withOffering(await credential('kimi'), 'official-subscription'),
      authMode: 'apiKey' as const,
    };

    expect(adapter.supports(apiPlatform)).toBe(false);
    expect(adapter.supports(invalidOfficialApiKey)).toBe(false);
  });

  it('binds subscription quota handlers through the offering upstream declaration', () => {
    const quotaCredential = (
      provider: string,
      offeringId: string | undefined,
      authMode: QuotaCredentialRecord['authMode'],
    ): QuotaCredentialRecord => ({
      id: `${provider}-${offeringId ?? 'none'}-${authMode}`,
      credentialIri: `https://id.example/alice/.data/settings/credentials.ttl#${provider}-${offeringId ?? 'none'}-${authMode}`,
      webId: WEB_ID,
      provider,
      deployment: 'cloud',
      authMode,
      encryptedSecret: {} as QuotaCredentialRecord['encryptedSecret'],
      status: 'active',
      offeringId,
    });
    const kimiCode = new KimiCodeSubscriptionQuotaAdapter();

    // The retired Claude subscription declares no quota capability at all, so no
    // subscription handler can claim its stored device-code row.
    const retained: ProviderQuotaAdapter[] = [
      new AnthropicQuotaAdapter(),
      new KimiCodeSubscriptionQuotaAdapter(),
      new KimiQuotaAdapter(),
    ];
    const claims = (credentialRecord: QuotaCredentialRecord): boolean =>
      retained.some((adapter) => adapter.supports?.(credentialRecord) ?? false);
    expect(claims(quotaCredential('anthropic', 'official-subscription', 'deviceCodeOAuth'))).toBe(false);
    expect(claims(quotaCredential('anthropic', 'official-subscription', 'apiKey'))).toBe(false);

    // kimi/subscription-key and the pre-rename kimi/official-subscription id share
    // the coding-plan profile; only the legacy id is device-code only.
    expect(kimiCode.supports(quotaCredential('kimi', 'subscription-key', 'apiKey'))).toBe(true);
    expect(kimiCode.supports(quotaCredential('kimi', 'subscription-key', 'deviceCodeOAuth'))).toBe(true);
    expect(kimiCode.supports(quotaCredential('kimi', 'official-subscription', 'deviceCodeOAuth'))).toBe(true);
    expect(kimiCode.supports(quotaCredential('kimi', 'official-subscription', 'apiKey'))).toBe(false);
    expect(kimiCode.supports(quotaCredential('kimi', 'api-platform', 'apiKey'))).toBe(false);
    expect(kimiCode.supports(quotaCredential('kimi', undefined, 'apiKey'))).toBe(false);
  });

  it('keeps the subscription quota handlers free of offering id literals', () => {
    const source = readFileSync('src/api/ai-gateway/quota/SubscriptionQuotaAdapters.ts', 'utf8');
    expect(source).not.toMatch(/offeringId\s*===/u);
    expect(source).not.toContain("'official-subscription'");
    expect(source).not.toContain("'subscription-key'");
  });

  it('records 429 as cooldown metadata without fabricating remaining quota', async () => {
    const fetch = jsonFetch(() => ({
      status: 429,
      headers: { 'retry-after': '30' },
      body: { error: { message: 'slow down and secret provider-secret' } },
    }));

    const snapshot = await new KimiQuotaAdapter({ fetch }).fetch({
      credential: await credential('kimi'),
      secret: { type: 'apiKey', apiKey: 'provider-secret' },
      now: new Date('2026-07-23T00:00:00.000Z'),
    });

    expect(snapshot).toMatchObject({
      status: 'error',
      source: 'kimi:/v1/users/me/balance',
      windows: [],
      metadata: {
        cooldown: {
          reason: 'rate_limited',
          retryAfterSeconds: 30,
        },
      },
    });
    expect(JSON.stringify(snapshot)).not.toContain('provider-secret');
  });

  it('caches available, unsupported and error snapshots in the Pod-scoped repository', async () => {
    const repository = new InMemoryQuotaSnapshotRepository();
    const vault = createVault();
    const kimiCredential = await credential('kimi');
    const service = new ProviderQuotaService({
      repository,
      vault,
      adapters: [
        new KimiQuotaAdapter({
          fetch: jsonFetch(() => ({
            body: {
              data: { available_balance: '8.00' },
            },
          })),
        }),
        new OpenAiQuotaAdapter(),
      ],
      credentials: [kimiCredential, await credential('openai')],
      now: () => new Date('2026-07-23T00:00:00.000Z'),
    });

    const first = await service.status({
      webId: WEB_ID,
      deployment: 'cloud',
      provider: 'kimi',
      credentialIri: kimiCredential.credentialIri,
      refresh: true,
    });
    const cached = await service.status({
      webId: WEB_ID,
      deployment: 'cloud',
      provider: 'kimi',
      credentialIri: kimiCredential.credentialIri,
      refresh: false,
    });
    const unsupported = await service.status({
      webId: WEB_ID,
      deployment: 'cloud',
      provider: 'openai',
      refresh: true,
    });

    expect(first.status).toBe('available');
    expect(cached).toMatchObject({ status: 'available', stale: false });
    expect(unsupported.status).toBe('unsupported');
    expect(repository.rows).toHaveLength(2);
    expect(repository.rows.map((row) => row.status).sort()).toEqual(['available', 'unsupported']);
  });

  it('isolates cached quota snapshots by offering identity', async () => {
    const repository = new InMemoryQuotaSnapshotRepository();
    const vault = createVault();
    const paygCredential = withOffering(await credential('bailian'), 'pay-as-you-go');
    const tokenCredentialIri = CREDENTIAL_IRI.replace('cloud-bailian', 'cloud-bailian-token');
    const tokenCredential = withOffering({
      ...await credential('bailian'),
      id: 'bailian-token-credential',
      credentialIri: tokenCredentialIri,
      encryptedSecret: await vault.seal({ webId: WEB_ID }, tokenCredentialIri, 'bailian', {
        type: 'apiKey',
        apiKey: 'provider-secret',
      }),
    }, 'token-plan');
    const adapter: ProviderQuotaAdapter = {
      provider: 'bailian',
      fetch: vi.fn(async ({ credential: current, now }): Promise<NormalizedQuotaSnapshot> => ({
        credential: current.credentialIri,
        status: 'unsupported' as const,
        windows: [],
        observedAt: now.toISOString(),
        expiresAt: new Date(now.getTime() + 60 * 60_000).toISOString(),
        source: `bailian:${current.offeringId}:quota`,
      })),
    };
    const service = new ProviderQuotaService({
      repository,
      vault,
      adapters: [adapter],
      credentials: [paygCredential, tokenCredential],
      now: () => new Date('2026-07-23T00:00:00.000Z'),
    });

    await service.status({
      webId: WEB_ID,
      deployment: 'cloud',
      provider: 'bailian',
      offeringId: 'pay-as-you-go',
      refresh: true,
    });
    await service.status({
      webId: WEB_ID,
      deployment: 'cloud',
      provider: 'bailian',
      offeringId: 'token-plan',
      refresh: true,
    });
    const cachedPayg = await service.status({
      webId: WEB_ID,
      deployment: 'cloud',
      provider: 'bailian',
      offeringId: 'pay-as-you-go',
      refresh: false,
    });
    const cachedToken = await service.status({
      webId: WEB_ID,
      deployment: 'cloud',
      provider: 'bailian',
      offeringId: 'token-plan',
      refresh: false,
    });

    expect(adapter.fetch).toHaveBeenCalledTimes(2);
    expect(cachedPayg.source).toBe('bailian:pay-as-you-go:quota');
    expect(cachedToken.source).toBe('bailian:token-plan:quota');
    expect(repository.rows).toHaveLength(2);
    expect(new Set(repository.rows.map((row) => row.id)).size).toBe(2);
  });

  it('routes Bailian Token Plan personal and team quota through distinct offering cache identities', async () => {
    const repository = new InMemoryQuotaSnapshotRepository();
    const vault = createVault();
    const personalIri = CREDENTIAL_IRI.replace('cloud-kimi', 'cloud-bailian-token-plan-personal');
    const teamIri = CREDENTIAL_IRI.replace('cloud-kimi', 'cloud-bailian-token-plan-team');
    const personal: QuotaCredentialRecord = {
      ...await credential('bailian'),
      id: 'bailian-token-plan-personal',
      credentialIri: personalIri,
      offeringId: 'token-plan',
      encryptedSecret: await vault.seal({ webId: WEB_ID }, personalIri, 'bailian', {
        type: 'apiKey',
        apiKey: 'personal-secret',
      }),
    };
    const team: QuotaCredentialRecord = {
      ...await credential('bailian'),
      id: 'bailian-token-plan-team',
      credentialIri: teamIri,
      offeringId: 'token-plan-team',
      encryptedSecret: await vault.seal({ webId: WEB_ID }, teamIri, 'bailian', {
        type: 'apiKey',
        apiKey: 'team-secret',
      }),
    };
    const service = new ProviderQuotaService({
      repository,
      vault,
      providerRegistry: createDefaultProviderRegistry(),
      adapters: [new UnsupportedQuotaAdapter()],
      credentials: [personal, team],
      now: () => new Date('2026-08-10T00:00:00.000Z'),
    });

    const personalSnapshot = await service.status({
      webId: WEB_ID,
      deployment: 'cloud',
      provider: 'bailian',
      offeringId: 'token-plan',
      refresh: true,
    });
    const teamSnapshot = await service.status({
      webId: WEB_ID,
      deployment: 'cloud',
      provider: 'bailian',
      offeringId: 'token-plan-team',
      refresh: true,
    });

    expect(personalSnapshot).toMatchObject({
      credential: personalIri,
      status: 'unsupported',
      source: 'bailian:token-plan:quota-unsupported',
    });
    expect(teamSnapshot).toMatchObject({
      credential: teamIri,
      status: 'unsupported',
      source: 'bailian:token-plan-team:quota-unsupported',
    });
    expect(repository.rows).toHaveLength(2);
    expect(new Set(repository.rows.map((row) => row.id)).size).toBe(2);
    expect(new Set(repository.rows.map((row) => row.offeringId)).size).toBe(2);
  });

  it('reports Ollama local quota as explicitly unsupported through offering metadata', async () => {
    const repository = new InMemoryQuotaSnapshotRepository();
    const vault = createVault();
    const credentialIri = CREDENTIAL_IRI.replace('cloud-kimi', 'cloud-ollama-local');
    const service = new ProviderQuotaService({
      repository,
      vault,
      providerRegistry: createDefaultProviderRegistry(),
      adapters: [new UnsupportedQuotaAdapter()],
      credentials: [{
        ...await credential('ollama', { type: 'apiKey' }),
        id: 'ollama-local',
        credentialIri,
        offeringId: 'local',
        encryptedSecret: await vault.seal({ webId: WEB_ID }, credentialIri, 'ollama', { type: 'apiKey' }),
      }],
      now: () => new Date('2026-08-10T00:00:00.000Z'),
    });

    await expect(service.status({
      webId: WEB_ID,
      deployment: 'cloud',
      provider: 'ollama',
      offeringId: 'local',
      refresh: true,
    })).resolves.toMatchObject({
      credential: credentialIri,
      status: 'unsupported',
      source: 'ollama:local:quota-unsupported',
    });
  });

  it('routes every default registry offering to its declared quota handler without cross-offering adapter reuse', async () => {
    const now = new Date('2026-08-10T00:00:00.000Z');
    const registry = createDefaultProviderRegistry();
    const products = registry.listProducts();
    const offerings = products.flatMap((product) =>
      product.offerings.map((offering) => ({
        provider: product.id,
        offering,
      })));
    const networkCalls: string[] = [];
    const fetch = jsonFetch((url) => {
      networkCalls.push(url);
      if (url === 'https://opencode.ai/inference/go/v1/usage') {
        return { body: { usage: { rolling: { status: 'ok', percent: 10, resetsAt: '2026-08-10T05:00:00Z' }, weekly: { status: 'ok', percent: 20, resetsAt: '2026-08-17T00:00:00Z' }, monthly: { status: 'ok', percent: 30, resetsAt: '2026-09-01T00:00:00Z' } } } };
      }
      if (url === 'https://chatgpt.com/backend-api/wham/usage') {
        return {
          body: {
            rate_limit: {
              primary_window: { used_percent: 10, reset_at: 1_786_320_000, limit_window_seconds: 18_000 },
              secondary_window: { used_percent: 20, reset_at: 1_786_838_400, limit_window_seconds: 604_800 },
            },
          },
        };
      }
      if (url === 'https://api.kimi.com/coding/v1/usages') {
        return {
          body: {
            usage: { used: '45', limit: '100', resetTime: '2026-08-17T00:00:00.000Z' },
            limits: [{
              window: { duration: 300, timeUnit: 'TIME_UNIT_MINUTE' },
              detail: { used: '15', limit: '50', resetTime: '2026-08-10T05:00:00.000Z' },
            }],
          },
        };
      }
      if (url === 'https://api.moonshot.ai/v1/users/me/balance') {
        return { body: { data: { available_balance: '12.50' } } };
      }
      if (url === 'https://api.deepseek.com/user/balance') {
        return {
          body: {
            is_available: true,
            balance_infos: [{ currency: 'USD', total_balance: '3.75' }],
          },
        };
      }
      throw new Error(`Unexpected quota fixture URL: ${url}`);
    });
    const goTransport = new (await import('../../../src/api/service/provider-http-transport')).ProviderHttpTransport();
    vi.spyOn(goTransport, 'getJson').mockImplementation(async (request) => {
      const response = await fetch(request.url);
      return response.json();
    });
    const adapters = [
      new UnsupportedQuotaAdapter(),
      new DeclaredUsageQuotaAdapter({ providerRegistry: registry, transport: goTransport }),
      new OpenAiQuotaAdapter(),
      new AnthropicQuotaAdapter(),
      new KimiCodeSubscriptionQuotaAdapter({ fetch }),
      new KimiQuotaAdapter({ fetch }),
      new BailianQuotaAdapter(),
      new DeepSeekQuotaAdapter({ fetch }),
    ];
    const spies = new Map(adapters.map((adapter) => [
      adapter.constructor.name,
      vi.spyOn(adapter, 'fetch'),
    ]));
    const service = new ProviderQuotaService({
      repository: new InMemoryQuotaSnapshotRepository(),
      vault: createVault(),
      providerRegistry: registry,
      adapters,
      now: () => now,
    });
    const expectedOfferings = [
      'openai/official-subscription',
      'openai/api-platform',
      'anthropic/official-subscription',
      'anthropic/api-platform',
      'kimi/subscription-key',
      'kimi/api-platform',
      'bailian/pay-as-you-go',
      'bailian/token-plan',
      'bailian/token-plan-team',
      'bailian/coding-plan',
      'deepseek/api-platform',
      'zhipu/api-platform',
      'zhipu/coding-plan',
      'ollama/local',
      'custom/openai-compatible',
      'custom/anthropic-compatible',
      'custom/opencode-go',
    ];
    const supported = new Map<string, {
      authMode: 'apiKey' | 'deviceCodeOAuth';
      secret: ProviderSecret;
      source: string;
      expectedAdapter: string;
    }>([
      ['custom/opencode-go', {
        authMode: 'apiKey',
        secret: { type: 'apiKey', apiKey: 'go-key' },
        source: 'https://opencode.ai/inference/go/v1/usage',
        expectedAdapter: 'DeclaredUsageQuotaAdapter',
      }],
      ['kimi/subscription-key', {
        authMode: 'apiKey',
        secret: { type: 'apiKey', apiKey: 'kimi-code-key' },
        source: 'kimi-code:/usages',
        expectedAdapter: 'KimiCodeSubscriptionQuotaAdapter',
      }],
      ['kimi/api-platform', {
        authMode: 'apiKey',
        secret: { type: 'apiKey', apiKey: 'kimi-api-key' },
        source: 'kimi:/v1/users/me/balance',
        expectedAdapter: 'KimiQuotaAdapter',
      }],
      ['deepseek/api-platform', {
        authMode: 'apiKey',
        secret: { type: 'apiKey', apiKey: 'deepseek-api-key' },
        source: 'deepseek:/user/balance',
        expectedAdapter: 'DeepSeekQuotaAdapter',
      }],
    ]);

    expect(offerings.map(({ provider, offering }) => `${provider}/${offering.id}`)).toEqual(expectedOfferings);

    const snapshots: Record<string, NormalizedQuotaSnapshot> = {};
    for (const { provider, offering } of offerings) {
      const key = `${provider}/${offering.id}`;
      const supportedCase = supported.get(key);
      const snapshot = await service.statusCallerOwned({
        webId: WEB_ID,
        deployment: 'cloud',
        provider,
        offeringId: offering.id,
        credentialId: `credentials.ttl#${provider}-${offering.id}`,
        credentialIri: `https://id.example/alice/.data/settings/credentials.ttl#${provider}-${offering.id}`,
        authMode: supportedCase?.authMode ?? 'apiKey',
        secret: supportedCase?.secret ?? { type: 'apiKey', apiKey: `${provider}-${offering.id}-key` },
        now,
      });
      snapshots[key] = snapshot;
    }

    for (const [key, expected] of supported) {
      expect(snapshots[key]).toMatchObject({
        status: 'available',
        source: expected.source,
      });
      expect(spies.get(expected.expectedAdapter)).toHaveBeenCalledTimes(1);
    }
    const unsupportedOfferings = expectedOfferings.filter((key) => !supported.has(key));
    for (const key of unsupportedOfferings) {
      const [provider, offeringId] = key.split('/');
      expect(snapshots[key]).toMatchObject({
        status: 'unsupported',
        source: `${provider}:${offeringId}:quota-unsupported`,
        windows: [],
      });
    }
    expect(spies.get('UnsupportedQuotaAdapter')).toHaveBeenCalledTimes(unsupportedOfferings.length);
    expect(spies.get('OpenAiQuotaAdapter')).not.toHaveBeenCalled();
    expect(spies.get('AnthropicQuotaAdapter')).not.toHaveBeenCalled();
    expect(spies.get('BailianQuotaAdapter')).not.toHaveBeenCalled();
    // The unadmitted OpenAI subscription keeps its catalog entry and stored row,
    // but reports unsupported instead of spending its token on a usage call.
    expect(supported.has('openai/official-subscription')).toBe(false);
    expect(snapshots['openai/official-subscription']).toMatchObject({
      status: 'unsupported',
      source: 'openai:official-subscription:quota-unsupported',
      windows: [],
    });
    // No bespoke Codex usage client is installed: the unadmitted subscription
    // cannot reach chatgpt.com even if a stored token row still exists.
    expect(adapters.map((adapter) => adapter.constructor.name)).not.toContain('CodexSubscriptionQuotaAdapter');
    // The retired Claude subscription is unsupported like OpenAI's: no usage
    // request is made even though a stored device-code row still exists.
    expect(supported.has('anthropic/official-subscription')).toBe(false);
    expect(snapshots['anthropic/official-subscription']).toMatchObject({
      status: 'unsupported',
      source: 'anthropic:official-subscription:quota-unsupported',
      windows: [],
    });
    expect(networkCalls).toEqual([
      'https://api.kimi.com/coding/v1/usages',
      'https://api.moonshot.ai/v1/users/me/balance',
      'https://api.deepseek.com/user/balance',
      'https://opencode.ai/inference/go/v1/usage',
    ]);
  });

  it('reads only each connected credential\'s own windows through the one registered transport', async () => {
    const now = new Date('2026-11-23T00:00:00.000Z');
    const registry = createDefaultProviderRegistry();
    const transport = new (await import('../../../src/api/service/provider-http-transport')).ProviderHttpTransport();
    const getJson = vi.spyOn(transport, 'getJson').mockImplementation(async (request) => {
      const authorization = new Headers(request.headers).get('authorization');
      if (authorization === 'Bearer go-key-a') {
        return { usage: {
          rolling: { status: 'ok', percent: 10, resetsAt: '2026-11-23T05:00:00Z' },
          weekly: { status: 'ok', percent: 20, resetsAt: '2026-11-30T00:00:00Z' },
          monthly: { status: 'ok', percent: 30, resetsAt: '2026-12-01T00:00:00Z' },
        } };
      }
      if (authorization === 'Bearer go-key-b') {
        return { usage: {
          rolling: { status: 'ok', percent: 40, resetsAt: '2026-11-23T06:00:00Z' },
          weekly: { status: 'rate-limited', percent: 100, resetsAt: '2026-12-01T00:00:00Z' },
          monthly: { status: 'ok', percent: 60, resetsAt: '2027-01-01T00:00:00Z' },
        } };
      }
      throw new Error('unexpected credential');
    });
    const service = new ProviderQuotaService({
      repository: new InMemoryQuotaSnapshotRepository(),
      vault: createVault(),
      providerRegistry: registry,
      adapters: [
        new UnsupportedQuotaAdapter(),
        new DeclaredUsageQuotaAdapter({ providerRegistry: registry, transport }),
      ],
      now: () => now,
    });
    const owned = (suffix: string, apiKey: string) => ({
      webId: WEB_ID,
      deployment: 'cloud' as const,
      provider: 'custom',
      offeringId: 'opencode-go',
      credentialId: `credentials.ttl#go-${suffix}`,
      credentialIri: `https://id.example/alice/.data/settings/credentials.ttl#go-${suffix}`,
      authMode: 'apiKey' as const,
      secret: { type: 'apiKey' as const, apiKey },
      now,
    });
    const a = owned('a', 'go-key-a');
    const b = owned('b', 'go-key-b');
    const first = await service.statusCallerOwned(a);
    const second = await service.statusCallerOwned(b);
    expect(first).toMatchObject({ status: 'available', windows: [
      { name: 'five-hour', used: 10, remaining: 90 },
      { name: 'weekly', used: 20, remaining: 80 },
      { name: 'monthly', used: 30, remaining: 70 },
    ] });
    expect(second).toMatchObject({ status: 'available', windows: [
      { name: 'five-hour', used: 40, remaining: 60 },
      { name: 'weekly', used: 100, remaining: 0 },
      { name: 'monthly', used: 60, remaining: 40 },
    ] });
    expect(getJson).toHaveBeenCalledTimes(2);
    expect(getJson.mock.calls.map(([request]) => request.url))
      .toEqual(['https://opencode.ai/inference/go/v1/usage', 'https://opencode.ai/inference/go/v1/usage']);
    expect(getJson.mock.calls.map(([request]) => new Headers(request.headers).get('authorization')))
      .toEqual(['Bearer go-key-a', 'Bearer go-key-b']);
    expect(JSON.stringify(first)).not.toContain('go-key-b');
    expect(JSON.stringify(second)).not.toContain('go-key-a');
    expect(JSON.stringify([first, second])).not.toContain('go-key-');
  });

  it('refreshes each connected Go credential through the registry declaration without reusing another row', async () => {
    const now = new Date('2026-11-23T00:00:00.000Z');
    const registry = createDefaultProviderRegistry();
    const transport = new (await import('../../../src/api/service/provider-http-transport')).ProviderHttpTransport();
    const getJson = vi.spyOn(transport, 'getJson').mockImplementation(async (request) => {
      const authorization = new Headers(request.headers).get('authorization');
      const percent = authorization === 'Bearer alpha-key' ? 35 : 70;
      return { usage: {
        rolling: { status: 'ok', percent, resetsAt: '2026-11-23T04:00:00Z' },
        weekly: { status: 'ok', percent, resetsAt: '2026-11-30T00:00:00Z' },
        monthly: { status: 'ok', percent, resetsAt: '2026-12-01T00:00:00Z' },
      } };
    });
    const vault = createVault();
    const stored = async (suffix: string, apiKey: string) => {
      const credentialIri = `https://id.example/alice/.data/settings/credentials.ttl#go-${suffix}`;
      return {
        id: `go-${suffix}`,
        credentialIri,
        webId: WEB_ID,
        provider: 'custom',
        deployment: 'cloud' as const,
        authMode: 'apiKey' as const,
        encryptedSecret: await vault.seal({ webId: WEB_ID }, credentialIri, 'custom', { type: 'apiKey', apiKey }),
        status: 'active' as const,
        offeringId: 'opencode-go',
        priority: suffix === 'alpha' ? 10 : 20,
        enabled: true,
        health: 'healthy' as const,
      };
    };
    const repository = new InMemoryQuotaSnapshotRepository();
    const service = new ProviderQuotaService({
      repository,
      vault,
      providerRegistry: registry,
      adapters: [
        new UnsupportedQuotaAdapter(),
        new DeclaredUsageQuotaAdapter({ providerRegistry: registry, transport }),
      ],
      credentials: [await stored('alpha', 'alpha-key'), await stored('beta', 'beta-key')],
      now: () => now,
    });
    const status = (suffix: string) => service.status({
      webId: WEB_ID,
      deployment: 'cloud',
      provider: 'custom',
      offeringId: 'opencode-go',
      credentialIri: `https://id.example/alice/.data/settings/credentials.ttl#go-${suffix}`,
      refresh: true,
      now,
    });
    const alpha = await status('alpha');
    const beta = await status('beta');
    expect(alpha.windows.every((window) => window.used === 35)).toBe(true);
    expect(beta.windows.every((window) => window.used === 70)).toBe(true);
    expect(alpha.credential).toBe('https://id.example/alice/.data/settings/credentials.ttl#go-alpha');
    expect(beta.credential).toBe('https://id.example/alice/.data/settings/credentials.ttl#go-beta');
    expect(getJson.mock.calls.map(([request]) => new Headers(request.headers).get('authorization')))
      .toEqual(['Bearer alpha-key', 'Bearer beta-key']);
    // Cached snapshots stay credential-scoped: replaying without refresh reads the same row back.
    const replay = await service.status({
      webId: WEB_ID,
      deployment: 'cloud',
      provider: 'custom',
      offeringId: 'opencode-go',
      credentialIri: 'https://id.example/alice/.data/settings/credentials.ttl#go-alpha',
      now,
    });
    expect(replay.windows.every((window) => window.used === 35)).toBe(true);
    expect(getJson).toHaveBeenCalledTimes(2);
  });

  it('selects quota adapters by provider offering and credential auth mode', async () => {
    const repository = new InMemoryQuotaSnapshotRepository();
    const vault = createVault();
    const apiCredential = withOffering(await credential('openai'), 'api-platform');
    const oauthCredentialIri = `${CREDENTIAL_IRI}#openai-subscription`;
    const oauthCredential: QuotaCredentialRecord = {
      ...withOffering(await credential('openai'), 'official-subscription'),
      id: 'openai-subscription',
      credentialIri: oauthCredentialIri,
      authMode: 'deviceCodeOAuth',
      encryptedSecret: await vault.seal({ webId: WEB_ID }, oauthCredentialIri, 'openai', {
        type: 'deviceCodeOAuth',
        accessToken: 'oauth-access-token',
      }),
    };
    const apiAdapter: ProviderQuotaAdapter = {
      provider: 'openai',
      supports: (current) => current.offeringId === 'api-platform' && current.authMode === 'apiKey',
      fetch: vi.fn(async ({ credential: current, now }): Promise<NormalizedQuotaSnapshot> => ({
        credential: current.credentialIri,
        status: 'unsupported' as const,
        windows: [],
        observedAt: now.toISOString(),
        expiresAt: now.toISOString(),
        source: 'openai:api-platform',
      })),
    };
    const subscriptionAdapter: ProviderQuotaAdapter = {
      provider: 'openai',
      supports: (current) => current.offeringId === 'official-subscription' && current.authMode === 'deviceCodeOAuth',
      fetch: vi.fn(async ({ credential: current, now }): Promise<NormalizedQuotaSnapshot> => ({
        credential: current.credentialIri,
        status: 'available' as const,
        windows: [{ name: 'five-hour', used: 25, limit: 100, remaining: 75 }],
        observedAt: now.toISOString(),
        expiresAt: now.toISOString(),
        source: 'openai:subscription',
      })),
    };
    const service = new ProviderQuotaService({
      repository,
      vault,
      adapters: [apiAdapter, subscriptionAdapter],
      credentials: [apiCredential, oauthCredential],
      now: () => new Date('2026-08-09T00:00:00.000Z'),
    });

    const api = await service.status({
      webId: WEB_ID,
      deployment: 'cloud',
      provider: 'openai',
      offeringId: 'api-platform',
      refresh: true,
    });
    const subscription = await service.status({
      webId: WEB_ID,
      deployment: 'cloud',
      provider: 'openai',
      offeringId: 'official-subscription',
      refresh: true,
    });

    expect(api.source).toBe('openai:api-platform');
    expect(subscription.source).toBe('openai:subscription');
    expect(apiAdapter.fetch).toHaveBeenCalledTimes(1);
    expect(subscriptionAdapter.fetch).toHaveBeenCalledTimes(1);
  });

  it('dispatches quota handlers from Offering capability metadata instead of Provider identity', async () => {
    const repository = new InMemoryQuotaSnapshotRepository();
    const vault = createVault();
    const makeCredential = async (
      id: string,
      offeringId: string,
      authMode: QuotaCredentialRecord['authMode'],
    ): Promise<QuotaCredentialRecord> => {
      const credentialIri = `${CREDENTIAL_IRI}#${id}`;
      return {
        id,
        credentialIri,
        webId: WEB_ID,
        provider: 'kimi',
        deployment: 'cloud',
        authMode,
        encryptedSecret: await vault.seal({ webId: WEB_ID }, credentialIri, 'kimi', {
          type: authMode,
          apiKey: `${id}-secret`,
          accessToken: `${id}-token`,
        }),
        status: 'active',
        offeringId,
      };
    };
    const adapters = [
      ['rolling-quota-windows', 'kimi-code', 'token-plan-quota'],
      ['api-balance', 'moonshot', 'api-balance'],
    ].map(([protocol, profile, source]) => ({
      provider: 'not-used-for-dispatch',
      capability: { protocol, profile },
      fetch: vi.fn(async ({ credential: current, now }) => ({
        credential: current.credentialIri,
        status: 'available' as const,
        windows: [],
        observedAt: now.toISOString(),
        expiresAt: now.toISOString(),
        source,
      })),
    }));
    const credentials = [
      await makeCredential('plan', 'subscription-key', 'apiKey'),
      await makeCredential('platform', 'api-platform', 'apiKey'),
    ];
    const service = new ProviderQuotaService({
      repository,
      vault,
      adapters,
      providerRegistry: createDefaultProviderRegistry(),
      credentials,
      now: () => new Date('2026-08-10T00:00:00.000Z'),
    });

    await expect(service.status({ webId: WEB_ID, deployment: 'cloud', provider: 'kimi', offeringId: 'subscription-key', refresh: true }))
      .resolves.toMatchObject({ source: 'token-plan-quota' });
    await expect(service.status({ webId: WEB_ID, deployment: 'cloud', provider: 'kimi', offeringId: 'api-platform', refresh: true }))
      .resolves.toMatchObject({ source: 'api-balance' });
  });

  it('does not bypass a capability handler credential guard', async () => {
    const repository = new InMemoryQuotaSnapshotRepository();
    const guardedHandler: ProviderQuotaAdapter = {
      provider: 'not-used-for-dispatch',
      capability: { protocol: 'rolling-quota-windows', profile: 'kimi-code' },
      supports: () => false,
      fetch: vi.fn(),
    };
    const service = new ProviderQuotaService({
      repository,
      vault: createVault(),
      adapters: [guardedHandler],
      providerRegistry: createDefaultProviderRegistry(),
      credentials: [{
        ...await credential('kimi'),
        offeringId: 'subscription-key',
      }],
      now: () => new Date('2026-08-10T00:00:00.000Z'),
    });

    await expect(service.status({
      webId: WEB_ID,
      deployment: 'cloud',
      provider: 'kimi',
      offeringId: 'subscription-key',
      refresh: true,
    })).rejects.toThrow('quota_adapter_not_found:kimi');
    expect(guardedHandler.fetch).not.toHaveBeenCalled();
  });

  it('resolves quota refresh through the requested provider offering when credentialIri is omitted', async () => {
    const repository = new InMemoryQuotaSnapshotRepository();
    const vault = createVault();
    const paygCredentialIri = 'https://id.example/alice/.data/settings/credentials.ttl#bailian-payg';
    const tokenCredentialIri = 'https://id.example/alice/.data/settings/credentials.ttl#bailian-token';
    const paygCredential = {
      ...await credential('bailian', { type: 'apiKey', apiKey: 'payg-secret' }),
      id: 'bailian-payg',
      credentialIri: paygCredentialIri,
      encryptedSecret: await vault.seal({ webId: WEB_ID }, paygCredentialIri, 'bailian', { type: 'apiKey', apiKey: 'payg-secret' }),
      offeringId: 'pay-as-you-go',
    };
    const tokenCredential = {
      ...await credential('bailian', { type: 'apiKey', apiKey: 'token-secret' }),
      id: 'bailian-token',
      credentialIri: tokenCredentialIri,
      encryptedSecret: await vault.seal({ webId: WEB_ID }, tokenCredentialIri, 'bailian', { type: 'apiKey', apiKey: 'token-secret' }),
      offeringId: 'token-plan',
    };
    const adapter: ProviderQuotaAdapter = {
      provider: 'bailian',
      fetch: vi.fn(async (input): Promise<NormalizedQuotaSnapshot> => ({
        credential: input.credential.credentialIri,
        status: 'unsupported',
        windows: [],
        observedAt: input.now.toISOString(),
        expiresAt: new Date(input.now.getTime() + 60_000).toISOString(),
        source: `bailian:${input.credential.offeringId}:quota`,
      })),
    };
    const service = new ProviderQuotaService({
      repository,
      vault,
      adapters: [adapter],
      credentials: [paygCredential, tokenCredential],
      now: () => new Date('2026-07-23T00:00:00.000Z'),
    });

    const snapshot = await service.status({
      webId: WEB_ID,
      deployment: 'cloud',
      provider: 'bailian',
      offeringId: 'token-plan',
      refresh: true,
    });

    expect(snapshot).toMatchObject({
      credential: tokenCredential.credentialIri,
      source: 'bailian:token-plan:quota',
    });
    expect(adapter.fetch).toHaveBeenCalledWith(expect.objectContaining({
      credential: expect.objectContaining({
        id: 'bailian-token',
        offeringId: 'token-plan',
      }),
    }));
  });

  it('marks stale cached snapshots and never leaks decrypted secrets into cache rows', async () => {
    const repository = new InMemoryQuotaSnapshotRepository();
    const vault = createVault();
    const kimiCredential = await credential('kimi', { type: 'apiKey', apiKey: 'secret-never-cache' });
    const service = new ProviderQuotaService({
      repository,
      vault,
      adapters: [
        new KimiQuotaAdapter({
          fetch: jsonFetch(() => ({ status: 500, body: { error: 'secret-never-cache failed' } })),
        }),
      ],
      credentials: [kimiCredential],
      now: () => new Date('2026-07-23T00:00:00.000Z'),
    });

    await service.status({
      webId: WEB_ID,
      deployment: 'cloud',
      provider: 'kimi',
      refresh: true,
    });
    const stale = await service.status({
      webId: WEB_ID,
      deployment: 'cloud',
      provider: 'kimi',
      refresh: false,
      now: new Date('2026-07-23T01:00:00.000Z'),
    });

    expect(stale).toMatchObject({ status: 'error', stale: true });
    expect(JSON.stringify(repository.rows)).not.toContain('secret-never-cache');
  });

  it('fetches caller-owned quota without reading or writing repository and vault', async () => {
    const repository = {
      findFresh: vi.fn(),
      findLatest: vi.fn(),
      upsert: vi.fn(),
    };
    const vault = {
      seal: vi.fn(),
      open: vi.fn(),
      rewrap: vi.fn(),
      needsRewrap: vi.fn(),
    } as unknown as CredentialVault;
    const adapter = {
      provider: 'deepseek',
      fetch: vi.fn(async ({ credential: current, secret }: any) => ({
        credential: current.credentialIri,
        status: 'available' as const,
        windows: [{ name: 'USD.total_balance', remaining: 2 }],
        observedAt: '2026-07-23T00:00:00.000Z',
        expiresAt: '2026-07-23T00:05:00.000Z',
        source: 'deepseek:/user/balance',
        metadata: { receivedSecretType: secret.type },
      })),
    };
    const service = new ProviderQuotaService({
      repository: repository as never,
      vault,
      adapters: [adapter],
    });

    await expect(service.statusCallerOwned({
      webId: WEB_ID,
      deployment: 'cloud',
      provider: 'deepseek',
      credentialId: 'credentials.ttl#deepseek-primary',
      credentialIri: CREDENTIAL_IRI,
      authMode: 'apiKey',
      proxyUrl: 'https://proxy.example.test',
      secret: { type: 'apiKey', apiKey: 'transient-provider-key' },
      now: new Date('2026-07-23T00:00:00.000Z'),
    })).resolves.toMatchObject({ status: 'available' });

    expect(adapter.fetch).toHaveBeenCalledWith(expect.objectContaining({
      credential: expect.objectContaining({ proxyUrl: 'https://proxy.example.test' }),
      secret: { type: 'apiKey', apiKey: 'transient-provider-key' },
    }));
    expect(repository.findFresh).not.toHaveBeenCalled();
    expect(repository.findLatest).not.toHaveBeenCalled();
    expect(repository.upsert).not.toHaveBeenCalled();
    expect(vault.open).not.toHaveBeenCalled();
    expect(vault.seal).not.toHaveBeenCalled();
  });

  it('returns an unsupported snapshot for custom offerings instead of failing lookup', async () => {
    const service = new ProviderQuotaService({
      repository: new InMemoryQuotaSnapshotRepository(),
      vault: createVault(),
      providerRegistry: createDefaultProviderRegistry(),
      adapters: [new UnsupportedQuotaAdapter()],
    });

    await expect(service.statusCallerOwned({
      webId: WEB_ID,
      deployment: 'local',
      provider: 'custom',
      offeringId: 'openai-compatible',
      credentialId: 'credentials.ttl#custom-timicc',
      credentialIri: 'https://id.example/alice/.data/settings/credentials.ttl#custom-timicc',
      authMode: 'apiKey',
      secret: { type: 'apiKey', apiKey: 'transient-provider-key' },
      now: new Date('2026-07-23T00:00:00.000Z'),
    })).resolves.toMatchObject({
      status: 'unsupported',
      source: 'custom:openai-compatible:quota-unsupported',
    });

    await expect(service.statusCallerOwned({
      webId: WEB_ID,
      deployment: 'local',
      provider: 'custom',
      offeringId: 'unknown-compatible',
      credentialId: 'credentials.ttl#custom-unknown',
      credentialIri: 'https://id.example/alice/.data/settings/credentials.ttl#custom-unknown',
      authMode: 'apiKey',
      secret: { type: 'apiKey', apiKey: 'transient-provider-key' },
      now: new Date('2026-07-23T00:00:00.000Z'),
    })).resolves.toMatchObject({
      status: 'unsupported',
      source: 'custom:unknown-compatible:quota-unsupported',
    });
  });

  it('caches sanitized provider quota fetch failures without leaking network or parse details', async () => {
    const networkRepository = new InMemoryQuotaSnapshotRepository();
    const networkCredential = await credential('kimi', { type: 'apiKey', apiKey: 'secret-never-cache' });
    const networkService = new ProviderQuotaService({
      repository: networkRepository,
      vault: createVault(),
      adapters: [
        new KimiQuotaAdapter({
          fetch: vi.fn(async () => {
            throw new TypeError('getaddrinfo ENOTFOUND attacker.example secret-never-cache raw-body');
          }) as unknown as typeof fetch,
        }),
      ],
      credentials: [networkCredential],
      now: () => new Date('2026-07-23T00:00:00.000Z'),
    });

    await expect(networkService.status({
      webId: WEB_ID,
      deployment: 'cloud',
      provider: 'kimi',
      refresh: true,
    })).resolves.toMatchObject({
      status: 'error',
      source: 'kimi:/v1/users/me/balance',
      metadata: { reason: 'provider_quota_unavailable' },
    });
    expect(networkRepository.rows).toHaveLength(1);
    expect(JSON.stringify(networkRepository.rows)).not.toMatch(/secret-never-cache|attacker\.example|raw-body|ENOTFOUND/i);

    const jsonRepository = new InMemoryQuotaSnapshotRepository();
    const jsonCredential = await credential('deepseek', { type: 'apiKey', apiKey: 'deepseek-secret' });
    const jsonService = new ProviderQuotaService({
      repository: jsonRepository,
      vault: createVault(),
      adapters: [
        new DeepSeekQuotaAdapter({
          fetch: vi.fn(async () => new Response('not-json', { status: 200 })) as unknown as typeof fetch,
        }),
      ],
      credentials: [jsonCredential],
      now: () => new Date('2026-07-23T00:00:00.000Z'),
    });

    await expect(jsonService.status({
      webId: WEB_ID,
      deployment: 'cloud',
      provider: 'deepseek',
      refresh: true,
    })).resolves.toMatchObject({
      status: 'error',
      source: 'deepseek:/user/balance',
      metadata: { reason: 'provider_quota_unavailable' },
    });
    expect(jsonRepository.rows).toHaveLength(1);
    expect(JSON.stringify(jsonRepository.rows)).not.toMatch(/not-json|SyntaxError|Unexpected/i);
  });

  it('propagates aborted quota refreshes and does not cache cancellation snapshots', async () => {
    const repository = new InMemoryQuotaSnapshotRepository();
    const kimiCredential = await credential('kimi');
    const abortError = new DOMException('The operation was aborted', 'AbortError');
    const service = new ProviderQuotaService({
      repository,
      vault: createVault(),
      adapters: [
        new KimiQuotaAdapter({
          fetch: vi.fn(async () => {
            throw abortError;
          }) as unknown as typeof fetch,
        }),
      ],
      credentials: [kimiCredential],
      now: () => new Date('2026-07-23T00:00:00.000Z'),
    });

    await expect(service.status({
      webId: WEB_ID,
      deployment: 'cloud',
      provider: 'kimi',
      refresh: true,
    })).rejects.toMatchObject({ name: 'AbortError' });
    expect(repository.rows).toHaveLength(0);
  });

  it('deduplicates concurrent refreshes by identity deployment provider and credential only while in flight', async () => {
    const repository = new InMemoryQuotaSnapshotRepository();
    const firstCredential = await credential('kimi');
    const secondCredential: QuotaCredentialRecord = {
      ...await credential('kimi'),
      id: 'kimi-credential-two',
      credentialIri: 'https://id.example/alice/.data/settings/credentials.ttl#cloud-kimi-two',
    };
    let releaseFetch: (() => void) | undefined;
    let markFetchStarted: (() => void) | undefined;
    const fetchGate = new Promise<void>((resolve) => {
      releaseFetch = resolve;
    });
    const fetchStarted = new Promise<void>((resolve) => {
      markFetchStarted = resolve;
    });
    const vault: CredentialVault = {
      seal: vi.fn(),
      rewrap: vi.fn(),
      open: vi.fn(async () => ({ type: 'apiKey', apiKey: 'provider-secret' })),
    } as unknown as CredentialVault;
    const adapter: ProviderQuotaAdapter = {
      provider: 'kimi',
      fetch: vi.fn(async (input): Promise<NormalizedQuotaSnapshot> => {
        markFetchStarted?.();
        await fetchGate;
        return {
          credential: input.credential.credentialIri,
          status: 'available',
          windows: [{ name: 'available_balance', remaining: 1, remainingExact: '1.00' }],
          observedAt: input.now.toISOString(),
          expiresAt: new Date(input.now.getTime() + 5 * 60_000).toISOString(),
          source: 'kimi:/v1/users/me/balance',
        };
      }),
    };
    const service = new ProviderQuotaService({
      repository,
      vault,
      adapters: [adapter],
      credentials: [firstCredential, secondCredential],
      now: () => new Date('2026-07-23T00:00:00.000Z'),
    });

    const sameScopeA = service.status({
      webId: WEB_ID,
      deployment: 'cloud',
      provider: 'kimi',
      credentialIri: firstCredential.credentialIri,
      refresh: true,
    });
    const sameScopeB = service.status({
      webId: WEB_ID,
      deployment: 'cloud',
      provider: 'kimi',
        credentialIri: firstCredential.credentialIri,
        refresh: true,
      });
    await fetchStarted;
    expect(adapter.fetch).toHaveBeenCalledTimes(1);
    expect(vault.open).toHaveBeenCalledTimes(1);
    releaseFetch?.();
    await expect(Promise.all([sameScopeA, sameScopeB])).resolves.toHaveLength(2);
    expect(repository.rows.filter((row) => row.credential === firstCredential.credentialIri)).toHaveLength(1);

    const [differentScopeA, differentScopeB] = await Promise.all([
      service.status({
        webId: WEB_ID,
        deployment: 'cloud',
        provider: 'kimi',
        credentialIri: firstCredential.credentialIri,
        refresh: true,
      }),
      service.status({
        webId: WEB_ID,
        deployment: 'cloud',
        provider: 'kimi',
        credentialIri: secondCredential.credentialIri,
        refresh: true,
      }),
    ]);

    expect(differentScopeA.credential).toBe(firstCredential.credentialIri);
    expect(differentScopeB.credential).toBe(secondCredential.credentialIri);
    expect(vault.open).toHaveBeenCalledTimes(3);
    expect(adapter.fetch).toHaveBeenCalledTimes(3);
  });

  it('isolates quota snapshots by current WebID, deployment, provider and credential', async () => {
    const repository = new InMemoryQuotaSnapshotRepository();
    const aliceKimi = await credential('kimi');
    const bobCredentialIri = 'https://id.example/bob/.data/settings/credentials.ttl#cloud-kimi';
    const bobKimi: QuotaCredentialRecord = {
      ...aliceKimi,
      id: 'bob-kimi',
      webId: OTHER_WEB_ID,
      credentialIri: bobCredentialIri,
      encryptedSecret: await createVault().seal(
        { webId: OTHER_WEB_ID },
        bobCredentialIri,
        'kimi',
        { type: 'apiKey', apiKey: 'provider-secret' },
      ),
    };
    const service = new ProviderQuotaService({
      repository,
      vault: createVault(),
      adapters: [
        new KimiQuotaAdapter({
          fetch: jsonFetch(() => ({ body: { data: { available_balance: '1.00' } } })),
        }),
      ],
      credentials: [aliceKimi, bobKimi],
      now: () => new Date('2026-07-23T00:00:00.000Z'),
    });

    await service.status({ webId: WEB_ID, deployment: 'cloud', provider: 'kimi', refresh: true });
    await service.status({ webId: OTHER_WEB_ID, deployment: 'cloud', provider: 'kimi', refresh: true });

    expect(repository.rows.map((row) => row.credential).sort()).toEqual([
      aliceKimi.credentialIri,
      bobKimi.credentialIri,
    ].sort());
    await expect(service.status({
      webId: WEB_ID,
      deployment: 'local',
      provider: 'kimi',
      refresh: false,
    })).rejects.toThrow('quota_credential_not_found');
  });

  it('uses shared persisted scope helpers for Pod quota CRUD without decoding ids', async () => {
    const now = new Date('2026-07-23T00:00:00.000Z');
    const rows = new Map<string, any>();
    const credentialIri = CREDENTIAL_IRI;
    const scopedId = quotaSnapshotId({
      owner: WEB_ID,
      deployment: 'cloud',
      provider: 'kimi',
      credential: credentialIri,
    });
    rows.set('legacy-newer', {
      id: 'ai/gateway/quota.ttl#legacy-newer',
      credential: credentialIri,
      status: 'available',
      windows: JSON.stringify([{ name: 'legacy', remaining: 999 }]),
      observedAt: new Date('2026-07-23T00:03:00.000Z'),
      expiresAt: new Date('2026-07-23T01:00:00.000Z'),
      source: 'kimi:/v1/users/me/balance',
    });
    rows.set(scopedId, {
      id: scopedId,
      owner: WEB_ID,
      deployment: 'cloud',
      provider: 'kimi',
      credential: credentialIri,
      status: 'unsupported',
      windows: JSON.stringify([]),
      observedAt: now,
      expiresAt: new Date('2026-07-23T00:05:00.000Z'),
      source: 'kimi:/v1/users/me/balance',
    });
    const calls: Array<[string, unknown, unknown?, unknown?]> = [];
    const repository = new PodQuotaSnapshotRepository({
      podAccess: { getPodFetch: vi.fn(async () => fetch) },
      dbFactory: async () => ({
        init: vi.fn(),
        select: () => ({
          from: (resource: unknown) => ({
            where: (condition: unknown) => {
              calls.push(['where', resource, condition]);
              return { execute: async () => [...rows.values()].map((row) => structuredClone(row)) };
            },
          }),
        }),
        findById: async (resource: unknown, id: string) => {
          calls.push(['findById', resource, id]);
          return structuredClone(rows.get(id));
        },
        findByIri: async () => null,
        updateById: async (resource: unknown, id: string, patch: any) => {
          calls.push(['updateById', resource, id, patch]);
          const row = rows.get(id);
          if (!row) return null;
          Object.assign(row, patch);
          return structuredClone(row);
        },
        updateByIri: async () => null,
        insert: (resource: unknown) => ({
          values: (value: any) => {
            calls.push(['values', resource, value]);
            return {
              execute: async () => {
                rows.set(value.id, structuredClone(value));
                return [structuredClone(value)];
              },
            };
          },
        }),
      } as any),
    });

    await expect(repository.findFresh({
      webId: WEB_ID,
      deployment: 'cloud',
      provider: 'kimi',
      credentialIri,
      now,
      auth: INTERNAL_INVOCATION_AUTH,
    })).resolves.toMatchObject({
      id: scopedId,
      status: 'unsupported',
    });

    await repository.upsert({
      webId: WEB_ID,
      deployment: 'cloud',
      provider: 'kimi',
      auth: INTERNAL_INVOCATION_AUTH,
      snapshot: {
        credential: credentialIri,
        status: 'error',
        windows: [],
        observedAt: now.toISOString(),
        expiresAt: new Date('2026-07-23T00:05:00.000Z').toISOString(),
        source: 'kimi:/v1/users/me/balance',
      },
    });

    expect(rows.get(scopedId)).toMatchObject({
      id: scopedId,
      owner: WEB_ID,
      deployment: 'cloud',
      provider: 'kimi',
      credential: credentialIri,
      status: 'error',
    });
    expect(calls).toEqual(expect.arrayContaining([
      ['findById', quotaSnapshotResource, scopedId],
      ['updateById', quotaSnapshotResource, scopedId, expect.objectContaining({
        owner: WEB_ID,
        deployment: 'cloud',
        provider: 'kimi',
        credential: credentialIri,
      })],
    ]));
  });

  it('requires a usable Pod interface key for persisted quota snapshots', async () => {
    const repository = new PodQuotaSnapshotRepository({
      podAccess: { getPodFetch: vi.fn(async () => undefined) },
      dbFactory: async ({ fetch: podFetch }) => {
        await podFetch('https://id.example/alice/settings/ai/quota.ttl');
        return {
          init: vi.fn(),
          select: () => ({ from: () => ({ where: () => ({ execute: async () => [] }) }) }),
          findById: vi.fn(async () => null),
          findByIri: vi.fn(async () => null),
          updateById: vi.fn(async () => null),
          updateByIri: vi.fn(async () => null),
          insert: vi.fn() as any,
        } as any;
      },
    });

    await expect(repository.findLatest({
      webId: WEB_ID,
      deployment: 'cloud',
      provider: 'kimi',
      credentialIri: CREDENTIAL_IRI,
      auth: INTERNAL_INVOCATION_AUTH,
    })).rejects.toThrow('pod_interface_key_missing');
  });

  it('uses an owner-bound sk client-credentials Bearer token for persisted quota snapshots', async () => {
    const callerFetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('', { status: 200 }));
    const repository = new PodQuotaSnapshotRepository({
      podAccess: new OwnerPodAccess({
        sessions: createTestSolidSessions({
          tokenEndpoint: 'https://id.example/alice/.oidc/token',
          fetch: callerFetch as unknown as typeof fetch,
        }),
        fetch: callerFetch as unknown as typeof fetch,
      }),
      dbFactory: async ({ fetch: podFetch }) => {
        await podFetch('https://id.example/alice/settings/ai/quota.ttl');
        return {
          init: vi.fn(),
          select: () => ({ from: () => ({ where: () => ({ execute: async () => [] }) }) }),
          findById: vi.fn(async () => null),
          findByIri: vi.fn(async () => null),
          updateById: vi.fn(async () => null),
          updateByIri: vi.fn(async () => null),
          insert: vi.fn() as any,
        } as any;
      },
    });

    await repository.findLatest({
      webId: WEB_ID,
      deployment: 'cloud',
      provider: 'kimi',
      credentialIri: CREDENTIAL_IRI,
      auth: {
        type: 'solid',
        webId: WEB_ID,
        viaApiKey: true,
        accessToken: 'caller-bearer-token',
        tokenType: 'Bearer',
      },
    });

    const headers = callerFetch.mock.calls[0]![1]!.headers as Headers;
    expect(headers.get('Authorization')).toBe('Bearer caller-bearer-token');
    callerFetch.mockRestore();
  });

  it('uses the resolved hosted Pod for quota data from a same-owner browser DPoP session', async () => {
    const hostedFetch = vi.fn(async () => new Response('', { status: 200 }));
    const getPodFetch = vi.fn(async () => hostedFetch as typeof fetch);
    const dbFactory = vi.fn(async ({ fetch: podFetch }) => {
      await podFetch('https://pod.example/alice/settings/ai/quota.ttl');
      return {
        init: vi.fn(),
        select: () => ({ from: () => ({ where: () => ({ execute: async () => [] }) }) }),
        findById: vi.fn(async () => null),
        findByIri: vi.fn(async () => null),
        updateById: vi.fn(async () => null),
        updateByIri: vi.fn(async () => null),
        insert: vi.fn() as any,
      } as any;
    });
    const repository = new PodQuotaSnapshotRepository({
      podAccess: { getPodFetch },
      podBaseUrlResolver: async () => 'https://pod.example/alice/',
      dbFactory,
    });

    await repository.findLatest({
      webId: WEB_ID,
      deployment: 'local',
      provider: 'openai',
      credentialIri: CREDENTIAL_IRI,
      auth: {
        type: 'solid',
        webId: WEB_ID,
        accessToken: 'browser-dpop-token',
        tokenType: 'DPoP',
        dpopProof: 'proof-for-management-url',
      },
    });

    expect(getPodFetch).toHaveBeenCalledWith(
      WEB_ID,
      {
        auth: expect.objectContaining({ tokenType: 'DPoP', webId: WEB_ID }),
        podBaseUrl: 'https://pod.example/alice/',
      },
    );
    expect(dbFactory).toHaveBeenCalledWith(expect.objectContaining({
      podUrl: 'https://pod.example/alice/',
    }));
  });

  it('normalizes quota Pod 403 responses as service_access_missing', async () => {
    const serviceFetch = vi.fn(async () => new Response('', { status: 403 }));
    const repository = new PodQuotaSnapshotRepository({
      podAccess: { getPodFetch: vi.fn(async () => serviceFetch as typeof fetch) },
      dbFactory: async ({ fetch: podFetch }) => {
        await podFetch('https://id.example/alice/settings/ai/quota.ttl');
        return {
          init: vi.fn(),
          select: () => ({ from: () => ({ where: () => ({ execute: async () => [] }) }) }),
          findById: vi.fn(async () => null),
          findByIri: vi.fn(async () => null),
          updateById: vi.fn(async () => null),
          updateByIri: vi.fn(async () => null),
          insert: vi.fn() as any,
        } as any;
      },
    });

    await expect(repository.findLatest({
      webId: WEB_ID,
      deployment: 'cloud',
      provider: 'kimi',
      credentialIri: CREDENTIAL_IRI,
      auth: INTERNAL_INVOCATION_AUTH,
    })).rejects.toThrow('service_access_missing');
  });
});

function createServer(): { server: ApiServer; routes: Record<string, Function> } {
  const routes: Record<string, Function> = {};
  return {
    routes,
    server: {
      post: vi.fn((path: string, handler: Function) => { routes[`POST ${path}`] = handler; }),
      patch: vi.fn((path: string, handler: Function) => { routes[`PATCH ${path}`] = handler; }),
      get: vi.fn((path: string, handler: Function) => { routes[`GET ${path}`] = handler; }),
      put: vi.fn((path: string, handler: Function) => { routes[`PUT ${path}`] = handler; }),
      delete: vi.fn((path: string, handler: Function) => { routes[`DELETE ${path}`] = handler; }),
    } as unknown as ApiServer,
  };
}

function request(auth: AuthenticatedRequest['auth'], body?: unknown, url = '/api/ai/gateway/providers/kimi/quota/status'): AuthenticatedRequest {
  const req = new PassThrough() as PassThrough & AuthenticatedRequest;
  req.method = body === undefined ? 'GET' : 'POST';
  req.url = url;
  req.headers = {};
  req.auth = auth;
  if (body !== undefined) {
    req.end(JSON.stringify(body));
  } else {
    req.end();
  }
  return req;
}

function response(): any {
  return {
    statusCode: 0,
    headers: {} as Record<string, string>,
    setHeader(name: string, value: string) {
      this.headers[name.toLowerCase()] = value;
    },
    end: vi.fn(function(this: any, payload?: string) {
      this.body = payload;
    }),
  };
}

describe('AiGatewayManagementHandler quota routes', () => {
  it('exposes quota status and refresh only to the current Solid identity', async () => {
    const kimiCredential = await credential('kimi');
    const quotaService = {
      status: vi.fn(async () => ({
        status: 'available',
        source: 'kimi:/v1/users/me/balance',
        observedAt: '2026-07-23T00:00:00.000Z',
        expiresAt: '2026-07-23T00:05:00.000Z',
        windows: [{ name: 'available_balance', remaining: 1 }],
        stale: false,
      })),
      statusCallerOwned: vi.fn(async () => ({
        status: 'available',
        source: 'kimi:/v1/users/me/balance',
        observedAt: '2026-07-23T00:00:00.000Z',
        expiresAt: '2026-07-23T00:05:00.000Z',
        windows: [{ name: 'available_balance', remaining: 1 }],
        stale: false,
      })),
    };
    const { server, routes } = createServer();
    registerAiGatewayManagementRoutes(server, {
      deployment: 'cloud',
      quotaService: quotaService as never,
    });

    const status = response();
    await routes['GET /api/ai/gateway/providers/:provider/quota/status'](request(
      { type: 'solid', webId: WEB_ID },
      undefined,
      `/api/ai/gateway/providers/kimi/quota/status?credentialIri=${encodeURIComponent(kimiCredential.credentialIri)}&offeringId=api-platform`,
    ), status, { provider: 'kimi' });

    expect(status.statusCode).toBe(200);
    expect(JSON.parse(status.body)).toMatchObject({ status: 'available' });
    expect(quotaService.status).toHaveBeenCalledWith(expect.objectContaining({
      webId: WEB_ID,
      deployment: 'cloud',
      provider: 'kimi',
      credentialIri: kimiCredential.credentialIri,
      offeringId: 'api-platform',
      refresh: false,
    }));

    const refresh = response();
    await routes['POST /api/ai/gateway/providers/:provider/quota/refresh'](request(
      { type: 'solid', webId: WEB_ID },
      {
        credentialId: kimiCredential.id,
        credentialIri: kimiCredential.credentialIri,
        offeringId: 'api-platform',
        authMode: 'apiKey',
        secret: { type: 'apiKey', apiKey: 'transient-provider-key' },
      },
      '/api/ai/gateway/providers/kimi/quota/refresh',
    ), refresh, { provider: 'kimi' });
    expect(refresh.statusCode).toBe(200);
    expect(quotaService.statusCallerOwned).toHaveBeenCalledWith(expect.objectContaining({
      credentialId: kimiCredential.id,
      offeringId: 'api-platform',
      secret: { type: 'apiKey', apiKey: 'transient-provider-key' },
    }));
    expect(refresh.body).not.toContain('transient-provider-key');
  });

  it('rejects gateway-key principals from provider quota management routes', async () => {
    const { server, routes } = createServer();
    registerAiGatewayManagementRoutes(server, {
      deployment: 'cloud',
      quotaService: { status: vi.fn() } as never,
    });
    const res = response();

    await routes['GET /api/ai/gateway/providers/:provider/quota/status'](request({
      type: 'solid',
      webId: WEB_ID,
      viaGatewayApiKey: true,
    } as any), res, { provider: 'kimi' });

    expect(res.statusCode).toBe(403);
    expect(JSON.parse(res.body)).toEqual({ error: 'Gateway API keys cannot manage provider quota state' });
  });
});
