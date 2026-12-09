import { asValue, createContainer } from 'awilix';
import { describe, expect, it, vi } from 'vitest';

import { registerCommonServices } from '../../../src/api/container/common';
import type { ApiContainerCradle } from '../../../src/api/container/types';
import { ProviderConnectService, type ConnectCredentialRecord, type PodCredentialRepository } from '../../../src/api/ai-gateway/connect';
import { PlaintextCredentialVault } from '../../../src/api/ai-gateway/credentials/PlaintextCredentialVault';
import { ProviderModelsService } from '../../../src/api/ai-gateway/models';
import { AnthropicModelsAdapter } from '../../../src/api/ai-gateway/models/ProviderModelsAdapter';
import {
  InMemoryQuotaSnapshotRepository,
  ProviderQuotaService,
  UnsupportedQuotaAdapter,
} from '../../../src/api/ai-gateway/quota';
import {
  ANTHROPIC_SUBSCRIPTION_ADMISSION,
  evaluateSubscriptionAdmission,
  subscriptionAdmissionDeclaration,
} from '../../../src/api/ai-gateway/providers/OfferingAuthorization';
import {
  createDefaultProviderRegistry,
  providerProductsForDeployment,
} from '../../../src/api/ai-gateway/providers/ProviderRegistry';
import { InMemorySessionAffinityStore } from '../../../src/api/ai-gateway/routing/InMemorySessionAffinityStore';
import { ModelRouter, type GatewayCredentialCandidate } from '../../../src/api/ai-gateway/routing/ModelRouter';
import { ProviderHttpTransport } from '../../../src/api/service/provider-http-transport';

const WEB_ID = 'https://id.example/alice/profile/card#me';
const ANTHROPIC_MODEL = 'claude-sonnet-4-5-20250929';
const DEPLOYMENTS = ['local', 'cloud'] as const;

function noNetworkTransport() {
  const upstream = vi.fn(async () => {
    throw new Error('no upstream call may be made for a retired subscription');
  });
  return { transport: new ProviderHttpTransport({ fetch: upstream as unknown as typeof fetch }), upstream };
}

function credential(input: {
  authMode: GatewayCredentialCandidate['authMode'];
  offeringId?: string;
  id?: string;
}): GatewayCredentialCandidate {
  return {
    id: input.id ?? `anthropic-${input.authMode}`,
    credentialIri: `https://pod.example/alice/settings/credentials.ttl#${input.id ?? input.authMode}`,
    provider: 'anthropic',
    authMode: input.authMode,
    enabled: true,
    health: 'healthy',
    models: [ANTHROPIC_MODEL],
    metadata: input.offeringId ? { offeringId: input.offeringId } : undefined,
  };
}

function routerFor(credentials: GatewayCredentialCandidate[], deployment: 'local' | 'cloud') {
  return new ModelRouter({
    registry: createDefaultProviderRegistry({ products: providerProductsForDeployment(deployment) }),
    affinityStore: new InMemorySessionAffinityStore({ secret: 'fixture-only-secret-never-used' }),
    credentials: async() => credentials,
  });
}

describe('Anthropic direct subscription retirement', () => {
  it.each(DEPLOYMENTS)('publishes the offering closed in %s while keeping ordinary Anthropic intact', (deployment) => {
    // The deployment projection is what installs the admission decision on the
    // descriptor; the bare default catalog has no deployment at all.
    const registry = createDefaultProviderRegistry({ products: providerProductsForDeployment(deployment) });
    const offering = registry.requireOffering('anthropic', 'official-subscription');

    expect(offering).toMatchObject({
      label: 'Claude Pro / Max',
      lifecycle: 'unavailable',
      admission: { status: 'unavailable', code: 'application_registration_unavailable' },
      // No Connect surface at all: the applet already rendered this offering
      // without an authorization action, and that stays true.
      authorizationMethods: [],
      // No integration is published, so nothing can be started or renewed.
      authModes: ['oauth'],
    });
    expect(offering).not.toHaveProperty('oauthIntegrationId');
    // The retired bespoke quota route is gone; the catalog's generic projection
    // is what remains, and it routes nowhere without a registration.
    expect(offering.upstream.map((capability) => `${capability.capability}:${capability.protocol}`)).toEqual([
      'models:openai-models',
      'quota:unsupported-quota',
    ]);
    expect(subscriptionAdmissionDeclaration('anthropic', 'official-subscription'))
      .toBe(ANTHROPIC_SUBSCRIPTION_ADMISSION);

    // Ordinary Anthropic API-key support is untouched: Messages inference,
    // Anthropic model discovery, and the API-key Connect entries all remain.
    const apiPlatform = registry.requireOffering('anthropic', 'api-platform');
    expect(apiPlatform).toMatchObject({ lifecycle: 'active', authModes: ['apiKey'] });
    expect(apiPlatform.upstream).toEqual(expect.arrayContaining([
      expect.objectContaining({ capability: 'inference', protocol: 'anthropic', options: { baseUrl: 'https://api.anthropic.com/v1' } }),
      expect.objectContaining({ capability: 'models', protocol: 'anthropic-models' }),
    ]));
    expect(apiPlatform.authorizationMethods).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: 'api-key', authMode: 'apiKey', lifecycle: 'active' }),
      expect.objectContaining({ id: 'browser-login', connectMode: 'browserAssistedApiKey', lifecycle: 'active' }),
    ]));
  });

  it('declares the retirement without a registration, a deployment grant, or a reusable method', () => {
    for (const deployment of DEPLOYMENTS) {
      expect(evaluateSubscriptionAdmission(ANTHROPIC_SUBSCRIPTION_ADMISSION, { deployment })).toMatchObject({
        status: 'unavailable',
        // The first missing evidence is the approved application registration.
        code: 'application_registration_unavailable',
      });
    }
    // Nothing may come back through a future grant: the retirement is a code
    // change, never a flag, a login, or a stored approval.
    expect(ANTHROPIC_SUBSCRIPTION_ADMISSION.registeredMethods).toEqual([]);
    expect(ANTHROPIC_SUBSCRIPTION_ADMISSION.displayMethods).toEqual([]);
    expect(ANTHROPIC_SUBSCRIPTION_ADMISSION.approval.registration).toBeUndefined();
    expect(ANTHROPIC_SUBSCRIPTION_ADMISSION.approval.granted).toBe(false);
    // Tokens stay Xpod's own: no host-session custody is adopted for Claude.
    expect(ANTHROPIC_SUBSCRIPTION_ADMISSION.tokenBoundary).toBe('xpod-credential-store');
  });

  it.each(DEPLOYMENTS)('hides and refuses every stored Claude session in %s', async (deployment) => {
    const rows = [
      credential({ authMode: 'deviceCodeOAuth', offeringId: 'official-subscription' }),
      credential({ authMode: 'authorizationCodeOAuth', offeringId: 'official-subscription' }),
      // A row written before offering metadata existed resolves through the
      // declaration by its auth mode instead of slipping past the check.
      credential({ authMode: 'deviceCodeOAuth', id: 'legacy-without-offering' }),
      credential({ authMode: 'authorizationCodeOAuth', id: 'legacy-authorization-without-offering' }),
    ];
    const modelRouter = routerFor(rows, deployment);

    await expect(modelRouter.listVisibleModels({ webId: WEB_ID, deployment })).resolves.toEqual([]);
    for (const row of rows) {
      await expect(modelRouter.route({ webId: WEB_ID, deployment, model: ANTHROPIC_MODEL }))
        .rejects.toMatchObject({
          code: 'credential_unavailable',
          status: 403,
          details: {
            provider: 'anthropic',
            offeringId: 'official-subscription',
            reason: 'application_registration_unavailable',
          },
        });
      // Naming the retired row explicitly does not make it usable either.
      await expect(modelRouter.route({
        webId: WEB_ID, deployment, model: ANTHROPIC_MODEL, explicitCredentialId: row.id,
      })).rejects.toMatchObject({ code: 'credential_unavailable', status: 403 });
    }
  });

  it.each(DEPLOYMENTS)('keeps the Anthropic API key routable and discoverable in %s', async (deployment) => {
    const apiKey = credential({ authMode: 'apiKey', offeringId: 'api-platform', id: 'anthropic-key' });
    const modelRouter = routerFor([
      credential({ authMode: 'deviceCodeOAuth', offeringId: 'official-subscription' }),
      apiKey,
    ], deployment);

    const routed = await modelRouter.route({ webId: WEB_ID, deployment, model: ANTHROPIC_MODEL });
    expect(routed.credential.id).toBe('anthropic-key');
    await expect(modelRouter.listVisibleModels({ webId: WEB_ID, deployment }))
      .resolves.toEqual([ expect.objectContaining({ id: ANTHROPIC_MODEL, owned_by: 'anthropic' }) ]);

    const fetch = vi.fn(async () => Response.json({
      data: [ { id: 'claude-opus-4-1', display_name: 'Claude Opus 4.1', type: 'model' } ],
    }));
    const vault = new PlaintextCredentialVault();
    const modelService = new ProviderModelsService({
      vault,
      providerRegistry: createDefaultProviderRegistry({ products: providerProductsForDeployment(deployment) }),
      credentialRepository: {
        listProviderCredentials: async() => [{
          id: 'anthropic-key',
          credentialIri: apiKey.credentialIri,
          webId: WEB_ID,
          provider: 'anthropic',
          deployment,
          authMode: 'apiKey',
          status: 'active',
          offeringId: 'api-platform',
          encryptedSecret: await vault.seal(
            { webId: WEB_ID }, apiKey.credentialIri, 'anthropic', { type: 'apiKey', apiKey: 'sk-ant-fixture' },
          ),
        }],
      } as unknown as PodCredentialRepository,
      adapters: [ new AnthropicModelsAdapter({ fetchImpl: fetch as unknown as typeof globalThis.fetch }) ],
    });

    await expect(modelService.list({ webId: WEB_ID, deployment, provider: 'anthropic' }))
      .resolves.toMatchObject({ models: [{ id: 'claude-opus-4-1' }] });
    const [ url, init ] = fetch.mock.calls[0] as unknown as [ string, RequestInit ];
    expect(url).toBe('https://api.anthropic.com/v1/models');
    expect(new Headers(init.headers).get('x-api-key')).toBe('sk-ant-fixture');
    expect(new Headers(init.headers).get('anthropic-version')).toBe('2023-06-01');
  });

  it('reports the retired offering as unsupported quota without opening a secret', async () => {
    const vault = new PlaintextCredentialVault();
    const open = vi.spyOn(vault, 'open');
    const service = new ProviderQuotaService({
      repository: new InMemoryQuotaSnapshotRepository(),
      vault,
      providerRegistry: createDefaultProviderRegistry({ products: providerProductsForDeployment('local') }),
      adapters: [ new UnsupportedQuotaAdapter() ],
    });

    const snapshot = await service.statusCallerOwned({
      webId: WEB_ID,
      deployment: 'local',
      provider: 'anthropic',
      offeringId: 'official-subscription',
      credentialId: 'legacy-claude',
      credentialIri: 'https://pod.example/alice/settings/credentials.ttl#legacy-claude',
      authMode: 'deviceCodeOAuth',
      secret: { type: 'deviceCodeOAuth', accessToken: 'stored-claude-token' },
    });

    expect(snapshot).toMatchObject({
      status: 'unsupported',
      source: 'anthropic:official-subscription:quota-unsupported',
      windows: [],
    });
    // The retired offering's quota is answered from the declaration alone: the
    // stored token is never decrypted and no usage endpoint is consulted.
    expect(open).not.toHaveBeenCalled();
  });

  it('installs no Claude subscription client in the production container', () => {
    const { transport, upstream } = noNetworkTransport();
    const container = createContainer<ApiContainerCradle>();
    registerCommonServices(container);
    container.register({
      config: asValue({ edition: 'local' } as ApiContainerCradle['config']),
      providerHttpTransport: asValue(transport),
      ownerPodAccess: asValue(undefined as unknown as ApiContainerCradle['ownerPodAccess']),
      podLookupRepo: asValue({
        findByWebId: async() => undefined,
        findAllByWebId: async() => [],
      } as unknown as ApiContainerCradle['podLookupRepo']),
    });

    const quota = container.resolve('providerQuotaService') as unknown as {
      adapters: Map<string, Array<{ constructor: { name: string } }>>;
    };
    const anthropicAdapters = (quota.adapters.get('anthropic') ?? [])
      .map((adapter) => adapter.constructor.name);
    // The ordinary API-key quota adapter stays; the bespoke subscription usage
    // client is gone from the installed composition.
    expect(anthropicAdapters).toEqual(['AnthropicQuotaAdapter']);
    expect(anthropicAdapters).not.toContain('ClaudeSubscriptionQuotaAdapter');
    expect(classNames(quota.adapters)).not.toContain('ClaudeSubscriptionQuotaAdapter');
    expect(upstream).not.toHaveBeenCalled();
  });
});

function classNames(adapters: Map<string, Array<{ constructor: { name: string } }>>): string[] {
  return [...adapters.values()].flat().map((adapter) => adapter.constructor.name);
}

/**
 * Connect is where a stored row could otherwise be turned back into a live
 * session. Every entry point that could create or renew one is checked with a
 * spy on the vault, so "no credential is opened" is evidence rather than an
 * inference from the thrown error.
 */
describe('Anthropic subscription Connect retirement', () => {
  const CONNECTION_ID = 'credentials.ttl#local-anthropic-connection-a';
  const CONNECTION_IRI = `https://pod.example/alice/settings/${CONNECTION_ID}`;

  class RecordingRepository implements PodCredentialRepository {
    public readonly rows: ConnectCredentialRecord[] = [];
    public readonly revokeCalls: string[] = [];
    public version = 0;

    public async getCredentialById(input: {
      webId: string; provider: string; deployment: 'local' | 'cloud'; credentialId: string;
    }): Promise<ConnectCredentialRecord | undefined> {
      const row = this.rows.find((candidate) =>
        candidate.webId === input.webId
        && candidate.provider === input.provider
        && candidate.deployment === input.deployment
        && candidate.id === input.credentialId);
      return row ? structuredClone(row) : undefined;
    }

    public async listProviderCredentials(input: {
      webId: string; provider: string; deployment: 'local' | 'cloud';
    }): Promise<ConnectCredentialRecord[]> {
      return this.rows
        .filter((row) =>
          row.webId === input.webId
          && row.provider === input.provider
          && row.deployment === input.deployment)
        .map((row) => structuredClone(row));
    }

    public async getActiveCredential(input: {
      webId: string; provider: string; deployment: 'local' | 'cloud';
    }): Promise<ConnectCredentialRecord | undefined> {
      return (await this.listProviderCredentials(input)).filter((row) => row.status === 'active')[0];
    }

    public async createCredential(record: ConnectCredentialRecord): Promise<ConnectCredentialRecord> {
      this.rows.push(structuredClone(record));
      return structuredClone(record);
    }

    public async updateCredential(input: {
      webId: string; provider: string; deployment: 'local' | 'cloud'; credentialId: string;
      patch: Partial<ConnectCredentialRecord>;
    }): Promise<ConnectCredentialRecord | undefined> {
      const row = this.rows.find((candidate) =>
        candidate.id === input.credentialId
        && candidate.webId === input.webId
        && candidate.provider === input.provider
        && candidate.deployment === input.deployment);
      if (!row) return undefined;
      Object.assign(row, input.patch, { version: (row.version ?? 0) + 1 });
      return structuredClone(row);
    }

    public async revokeCredential(input: {
      webId: string; provider: string; deployment: 'local' | 'cloud'; credentialId: string;
    }): Promise<ConnectCredentialRecord | undefined> {
      this.revokeCalls.push(input.credentialId);
      return this.updateCredential({ ...input, patch: { status: 'revoked', enabled: false, health: 'disabled' } });
    }

    public async upsertConnectedCredential(record: ConnectCredentialRecord): Promise<ConnectCredentialRecord> {
      this.version += 1;
      const stored = structuredClone({ ...record, version: this.version });
      this.rows.push(stored);
      return structuredClone(stored);
    }

    public async markReauthRequired(): Promise<ConnectCredentialRecord | undefined> {
      return undefined;
    }

    public async disconnect(input: {
      webId: string; provider: string; deployment: 'local' | 'cloud'; credentialId?: string;
    }): Promise<ConnectCredentialRecord | undefined> {
      const row = this.rows.find((candidate) =>
        candidate.webId === input.webId
        && candidate.provider === input.provider
        && candidate.deployment === input.deployment
        && (input.credentialId === undefined || candidate.id === input.credentialId));
      if (!row) return undefined;
      row.status = 'revoked';
      return structuredClone(row);
    }
  }

  async function storedSession(
    repository: RecordingRepository,
    vault: PlaintextCredentialVault,
    input: { authMode?: 'deviceCodeOAuth'; offeringId?: string; deployment?: 'local' | 'cloud' } = {},
  ): Promise<ConnectCredentialRecord> {
    const authMode = input.authMode ?? 'deviceCodeOAuth';
    const deployment = input.deployment ?? 'local';
    const row: ConnectCredentialRecord = {
      id: CONNECTION_ID,
      credentialIri: CONNECTION_IRI,
      webId: WEB_ID,
      provider: 'anthropic',
      deployment,
      authMode,
      status: 'active',
      enabled: true,
      health: 'healthy',
      version: 1,
      accountLabel: 'Claude Pro',
      ...(input.offeringId ? { offeringId: input.offeringId } : {}),
      encryptedSecret: await vault.seal({ webId: WEB_ID }, CONNECTION_IRI, 'anthropic', {
        type: 'deviceCodeOAuth',
        accessToken: 'stored-claude-token',
        refreshToken: 'stored-claude-refresh',
        expiresAt: new Date(1_000).toISOString(),
      }),
    };
    repository.rows.push(structuredClone(row));
    return row;
  }

  function serviceFor(
    repository: RecordingRepository,
    vault: PlaintextCredentialVault,
    deployment: 'local' | 'cloud' = 'local',
  ): ProviderConnectService {
    return new ProviderConnectService({
      registry: createDefaultProviderRegistry({ products: providerProductsForDeployment(deployment) }),
      credentialRepository: repository,
      vault,
      // The production registry installs no Anthropic subscription adapter, so
      // the fixture deliberately has none: an adapter would only prove that a
      // missing-adapter error can also look like enforcement.
      adapters: [],
    });
  }

  it.each(DEPLOYMENTS)('refuses to begin a Claude authorization in %s', async (deployment) => {
    const vault = new PlaintextCredentialVault();
    const repository = new RecordingRepository();
    const service = serviceFor(repository, vault, deployment);

    await expect(service.begin({
      webId: WEB_ID,
      deployment,
      provider: 'anthropic',
      offeringId: 'official-subscription',
      requestedMode: 'deviceCodeOAuth',
      authorizationMethodId: 'device-code',
    })).rejects.toMatchObject({
      code: 'invalid_request',
      status: 403,
      details: { provider: 'anthropic', offeringId: 'official-subscription', reason: 'application_registration_unavailable' },
    });
    expect(repository.rows).toEqual([]);
  });

  it('refuses to import a local Claude session and never reads a host file', async () => {
    const vault = new PlaintextCredentialVault();
    const repository = new RecordingRepository();
    const service = serviceFor(repository, vault);
    const open = vi.spyOn(vault, 'open');

    await expect(service.createLocalCredential({
      webId: WEB_ID,
      deployment: 'local',
      provider: 'anthropic',
      offeringId: 'official-subscription',
    })).rejects.toMatchObject({
      code: 'invalid_request',
      status: 403,
      details: { offeringId: 'official-subscription', reason: 'application_registration_unavailable' },
    });
    expect(repository.rows).toEqual([]);
    expect(open).not.toHaveBeenCalled();
  });

  it('never refreshes or renews a stored Claude session', async () => {
    const vault = new PlaintextCredentialVault();
    const repository = new RecordingRepository();
    await storedSession(repository, vault, { offeringId: 'official-subscription' });
    const service = serviceFor(repository, vault);
    const open = vi.spyOn(vault, 'open');

    await expect(service.refresh({
      webId: WEB_ID,
      deployment: 'local',
      provider: 'anthropic',
      offeringId: 'official-subscription',
      credentialId: CONNECTION_ID,
    })).rejects.toMatchObject({
      status: 403,
      details: { offeringId: 'official-subscription', reason: 'application_registration_unavailable' },
    });
    await expect(service.renewCredential({
      webId: WEB_ID,
      deployment: 'local',
      provider: 'anthropic',
      credentialId: CONNECTION_ID,
      reason: 'expired',
    })).rejects.toMatchObject({
      status: 403,
      details: { reason: 'application_registration_unavailable' },
    });
    await expect(service.refreshCallerOwned({
      webId: WEB_ID,
      deployment: 'local',
      provider: 'anthropic',
      offeringId: 'official-subscription',
      credentialId: CONNECTION_ID,
      refreshToken: 'stored-claude-refresh',
      expectedVersion: 1,
    })).rejects.toMatchObject({
      status: 403,
      details: { reason: 'application_registration_unavailable' },
    });

    // The stored row is untouched and its token is never decrypted.
    expect(open).not.toHaveBeenCalled();
    expect(repository.rows[0]).toMatchObject({ status: 'active', version: 1 });
  });

  it('resolves a legacy row without offering metadata to the same closed declaration', async () => {
    const vault = new PlaintextCredentialVault();
    const repository = new RecordingRepository();
    await storedSession(repository, vault, { offeringId: undefined });
    const service = serviceFor(repository, vault);
    const open = vi.spyOn(vault, 'open');

    await expect(service.refresh({
      webId: WEB_ID,
      deployment: 'local',
      provider: 'anthropic',
    })).rejects.toMatchObject({
      status: 403,
      details: { offeringId: 'official-subscription', reason: 'application_registration_unavailable' },
    });
    expect(open).not.toHaveBeenCalled();
  });

  it('keeps the stored row listed for management and removable by identity', async () => {
    const vault = new PlaintextCredentialVault();
    const repository = new RecordingRepository();
    await storedSession(repository, vault);
    const service = serviceFor(repository, vault);

    // Management listing is not model visibility: the user must still see the
    // dead row in order to remove it, and its public identity is unchanged.
    const pools = await service.listProviderCredentialPools({ webId: WEB_ID, deployment: 'local' });
    const anthropic = pools.find((pool) => pool.id === 'anthropic');
    const listed = anthropic?.credentials.find((candidate) => candidate.id === CONNECTION_ID);
    expect(listed).toMatchObject({
      id: CONNECTION_ID,
      provider: 'anthropic',
      offeringId: 'official-subscription',
      authMode: 'deviceCode',
      enabled: true,
    });
    expect(anthropic?.offerings.find((offering) => offering.id === 'official-subscription'))
      .toMatchObject({ lifecycle: 'unavailable', authorizationMethods: [] });

    const revoked = await service.revokeCredential({
      webId: WEB_ID,
      deployment: 'local',
      provider: 'anthropic',
      credentialId: CONNECTION_ID,
    });
    // The public summary keeps the same credential id and offering identity, so
    // the applet's removal call addresses the row the user still sees.
    expect(revoked).toMatchObject({
      id: CONNECTION_ID,
      provider: 'anthropic',
      offeringId: 'official-subscription',
      enabled: false,
      health: 'unknown',
    });
    expect(repository.revokeCalls).toEqual([CONNECTION_ID]);
    // Removal deletes the exact stored resource, never a re-keyed replacement.
    expect(repository.rows).toHaveLength(1);
    expect(repository.rows[0].credentialIri).toBe(CONNECTION_IRI);
  });

  it('leaves Kimi and the ordinary API-key paths admitted on the same registry', async () => {
    const kimi = providerProductsForDeployment('local')
      .find((product) => product.id === 'kimi')?.offerings
      .find((offering) => offering.id === 'subscription-key');
    expect(kimi).toMatchObject({ lifecycle: 'active' });
    expect(kimi?.authorizationMethods).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: 'device-code', lifecycle: 'active', connectMode: 'deviceCodeOAuth' }),
      expect.objectContaining({ id: 'local-session-import', lifecycle: 'active' }),
    ]));
    expect(subscriptionAdmissionDeclaration('kimi', 'subscription-key')).toBeUndefined();

    for (const provider of [ 'openai', 'anthropic', 'kimi' ] as const) {
      const apiPlatform = providerProductsForDeployment('local')
        .find((product) => product.id === provider)?.offerings
        .find((offering) => offering.id === 'api-platform');
      expect(apiPlatform).toMatchObject({ lifecycle: 'active' });
      expect(apiPlatform?.authorizationMethods?.some((method) => method.id === 'api-key' && method.lifecycle === 'active'))
        .toBe(true);
    }
  });
});
