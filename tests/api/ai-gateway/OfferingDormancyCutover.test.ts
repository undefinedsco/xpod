import { asValue, createContainer } from 'awilix';
import { promises as fsPromises } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { registerCommonServices } from '../../../src/api/container/common';
import type { ApiContainerCradle } from '../../../src/api/container/types';
import {
  OPENAI_SUBSCRIPTION_ADMISSION,
  admittedSubscriptionMethods,
  evaluateSubscriptionAdmission,
  subscriptionAuthorizationMethods,
  subscriptionSessionImportAdmitted,
  type SubscriptionAdmissionDeclaration,
  type SubscriptionAuthorizationBinding,
} from '../../../src/api/ai-gateway/providers/OfferingAuthorization';
import { providerProductsForDeployment } from '../../../src/api/ai-gateway/providers/ProviderRegistry';
import { ProviderHttpTransport } from '../../../src/api/service/provider-http-transport';

const WEB_ID = 'https://id.example/alice/profile/card#me';

/**
 * The production container is the only authority on what a build actually
 * installs: rebuilding adapter lists in a test proves nothing about the running
 * composition. These helpers resolve the real registrations, with only the Pod
 * and identity dependencies stubbed out.
 */
function containerFor(edition: 'local' | 'cloud', transport: ProviderHttpTransport) {
  const container = createContainer<ApiContainerCradle>();
  registerCommonServices(container);
  container.register({
    config: asValue({ edition } as ApiContainerCradle['config']),
    providerHttpTransport: asValue(transport),
    ownerPodAccess: asValue(undefined as unknown as ApiContainerCradle['ownerPodAccess']),
    podLookupRepo: asValue({
      findByWebId: async () => undefined,
      findAllByWebId: async () => [],
    } as unknown as ApiContainerCradle['podLookupRepo']),
  });
  return container;
}

function noNetworkTransport(edition: 'local' | 'cloud') {
  const upstream = vi.fn(async () => {
    throw new Error('network_must_not_be_used_for_an_unadmitted_subscription');
  });
  const transport = new ProviderHttpTransport({ fetch: upstream as unknown as typeof fetch });
  return { container: containerFor(edition, transport), upstream };
}

/** The installed-instance surface a composition check needs, kept structural. */
interface ConnectInternals {
  localSessionImporters: Map<string, unknown>;
  adapters: Map<string, unknown>;
}
interface ModelsInternals {
  adapters: Map<string, unknown>;
  protocolHandlers: Map<string, unknown>;
}
interface QuotaInternals {
  adapters: Map<string, Array<{ constructor: { name: string } }>>;
}

function classNames(instances: Iterable<unknown>): string[] {
  return [...instances].map((instance) => (instance as { constructor: { name: string } }).constructor.name);
}

describe('OpenAI subscription dormant cutover', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each(['local', 'cloud'] as const)('installs no legacy Codex host-file or client adapter in %s', async (edition) => {
    const reads: string[] = [];
    const readFile = vi.spyOn(fsPromises, 'readFile');
    readFile.mockImplementation((async (filePath: string) => {
      reads.push(String(filePath));
      const error = new Error(`ENOENT: ${String(filePath)}`) as NodeJS.ErrnoException;
      error.code = 'ENOENT';
      throw error;
    }) as unknown as typeof fsPromises.readFile);
    const { container, upstream } = noNetworkTransport(edition);

    const connect = container.resolve('providerConnectService') as unknown as ConnectInternals;
    const models = container.resolve('providerModelsService') as unknown as ModelsInternals;
    const quota = container.resolve('providerQuotaService') as unknown as QuotaInternals;

    // Import custody is installed per profile, never per provider name: only the
    // Kimi Token Plan profile exists, and only in the local edition.
    expect([...connect.localSessionImporters.keys()]).toEqual(
      edition === 'local' ? ['kimi:subscription-key'] : [],
    );
    // The browser-assisted API-key entries and Kimi's device-code integration are
    // the whole installed Connect surface; no OpenAI subscription mode is present.
    expect([...connect.adapters.keys()].filter((key) => key.startsWith('openai:')))
      .toEqual(['openai::browserAssistedApiKey']);
    expect([...connect.adapters.keys()].filter((key) => key.startsWith('kimi:')))
      .toEqual(['kimi::browserAssistedApiKey', 'kimi:subscription-key:deviceCodeOAuth']);
    // The retired bespoke clients are not reachable through any connect,
    // models, or quota registration.
    expect(classNames(connect.adapters.values())).not.toContain('OpenAiSubscriptionSessionImportAdapter');
    expect(classNames(models.adapters.values())).not.toContain('CodexSubscriptionModelsAdapter');
    expect([...models.protocolHandlers.keys()]).not.toContain('codex-models');
    expect(classNames(models.protocolHandlers.values())).not.toContain('CodexSubscriptionModelsAdapter');
    expect(classNames([...quota.adapters.values()].flat())).not.toContain('CodexSubscriptionQuotaAdapter');
    expect(reads).toEqual([]);
    expect(upstream).not.toHaveBeenCalled();
  });

  it('leaves a stored legacy subscription row unusable without any upstream call', async () => {
    const reads: string[] = [];
    vi.spyOn(fsPromises, 'readFile').mockImplementation((async (filePath: string) => {
      reads.push(String(filePath));
      const error = new Error(`ENOENT: ${String(filePath)}`) as NodeJS.ErrnoException;
      error.code = 'ENOENT';
      throw error;
    }) as unknown as typeof fsPromises.readFile);
    const { container, upstream } = noNetworkTransport('local');
    const models = container.resolve('providerModelsService')!;
    const quota = container.resolve('providerQuotaService')!;
    const connect = container.resolve('providerConnectService')!;

    // A row imported by the retired host-file profile: offering metadata and a
    // stored device-code token, but no admission behind it.
    await expect(models.listFromSecret({
      webId: WEB_ID,
      provider: 'openai',
      offeringId: 'official-subscription',
      credentialId: 'https://id.example/alice/.data/settings/credentials.ttl#legacy-openai',
      authMode: 'deviceCodeOAuth',
      secret: { type: 'deviceCodeOAuth', accessToken: 'legacy-host-token' },
    })).rejects.toThrow('models_credential_not_found');

    const snapshot = await quota.statusCallerOwned({
      webId: WEB_ID,
      deployment: 'local',
      provider: 'openai',
      offeringId: 'official-subscription',
      credentialId: 'legacy-openai',
      credentialIri: 'https://id.example/alice/.data/settings/credentials.ttl#legacy-openai',
      authMode: 'deviceCodeOAuth',
      secret: { type: 'deviceCodeOAuth', accessToken: 'legacy-host-token' },
    });
    expect(snapshot).toMatchObject({
      status: 'unsupported',
      source: 'openai:official-subscription:quota-unsupported',
      windows: [],
    });

    await expect(connect.createLocalCredential({
      webId: WEB_ID,
      deployment: 'local',
      provider: 'openai',
      offeringId: 'official-subscription',
    })).rejects.toMatchObject({
      code: 'invalid_request',
      status: 403,
      details: { provider: 'openai', offeringId: 'official-subscription', reason: 'application_registration_unavailable' },
    });
    // The retired host-file profile is never consulted, even on the explicit
    // local-import entry point.
    expect(reads).toEqual([]);
    expect(upstream).not.toHaveBeenCalled();
  });

  it('keeps the ordinary API key and Kimi controls on the same production container', async () => {
    const { container, upstream } = noNetworkTransport('local');
    const connect = container.resolve('providerConnectService')!;
    const capabilities = connect.getAuthorizationMethods();
    const openai = capabilities.find((item) => item.provider === 'openai' && item.offeringId === 'api-platform');
    const kimi = capabilities.find((item) => item.provider === 'kimi' && item.offeringId === 'subscription-key');

    expect(openai?.authorizationMethods).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: 'api-key', authMode: 'apiKey', lifecycle: 'active' }),
    ]));
    expect(kimi?.authorizationMethods).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: 'api-key', lifecycle: 'active' }),
      expect.objectContaining({ id: 'device-code', lifecycle: 'active', connectMode: 'deviceCodeOAuth' }),
      expect.objectContaining({ id: 'local-session-import', lifecycle: 'active' }),
    ]));
    // Kimi's locally installed device code is the one subscription authorization
    // the production profile still knows how to start.
    expect(await connect.begin({
      webId: WEB_ID,
      deployment: 'local',
      provider: 'openai',
      offeringId: 'api-platform',
      requestedMode: 'browserAssistedApiKey',
      authorizationMethodId: 'api-key',
    })).toMatchObject({ provider: 'openai', offeringId: 'api-platform', status: 'pending' });
    expect(upstream).not.toHaveBeenCalled();
  });

  it('publishes display capabilities instead of a registration identity', async () => {
    const local = providerProductsForDeployment('local');
    const openai = local.find((product) => product.id === 'openai')!;
    const offering = openai.offerings.find((candidate) => candidate.id === 'official-subscription')!;

    expect(offering).not.toHaveProperty('oauthIntegrationId');
    expect(offering.authModes).not.toContain('local');
    // The published path is interactive browser OAuth only: device code and host
    // session import are not part of it, so the product never names them.
    expect(offering.authorizationMethods?.map((method) => method.id)).toEqual(['browser-oauth']);
    for (const method of offering.authorizationMethods ?? []) {
      expect(method).toMatchObject({ connectMode: 'authorizationCodeOAuth', lifecycle: 'unavailable' });
      expect(method.reason).toContain('应用注册');
    }
    // The prospective route is the public Responses API, never the retired
    // ChatGPT backend.
    expect(offering.endpoints).toEqual([{ protocol: 'responses', baseUrl: 'https://api.openai.com/v1' }]);
    // The retired public CLI identity is a registration id, not a display
    // capability: it must not survive anywhere in the published catalog.
    const published = JSON.stringify(local);
    expect(published).not.toContain('openai-codex-browser-public');
    expect(published).not.toContain('openai-codex-public');
    expect(published).not.toContain('chatgpt.com/backend-api');
  });

  it('keeps the retired adapters out of the module surface', async () => {
    const [connect, models, quota, profiles] = await Promise.all([
      import('../../../src/api/ai-gateway/connect'),
      import('../../../src/api/ai-gateway/models'),
      import('../../../src/api/ai-gateway/quota'),
      import('../../../src/api/ai-gateway/connect/SessionImportProfiles'),
    ]);

    expect('OpenAiSubscriptionSessionImportAdapter' in connect).toBe(false);
    expect('FileSessionImportAdapter' in connect).toBe(true);
    expect('CodexSubscriptionModelsAdapter' in models).toBe(false);
    expect('CodexSubscriptionQuotaAdapter' in quota).toBe(false);
    expect(Object.keys(profiles)).toEqual(['KIMI_CODE_SESSION_IMPORT_PROFILE']);
  });

  it('never exposes host-session import for Xpod-owned custody, even after a future approval', () => {
    const approved: SubscriptionAdmissionDeclaration = {
      ...OPENAI_SUBSCRIPTION_ADMISSION,
      approval: {
        registration: { integrationId: 'approved-xpod-registration' },
        inferenceGrant: 'chatgpt.tokens.use.direct',
        granted: true,
      },
    };
    const binding: SubscriptionAuthorizationBinding = {
      provider: 'openai',
      offeringId: 'official-subscription',
      integrationId: 'approved-xpod-registration',
      admission: approved,
    };

    // Only explicitly registered methods are exposed, and the declaration's
    // deployment scope still bounds them.
    expect(admittedSubscriptionMethods(binding, 'local')).toEqual(['browser-oauth']);
    expect(admittedSubscriptionMethods(binding, 'cloud')).toEqual([]);
    for (const deployment of ['local', 'cloud'] as const) {
      // Host-session import is another product's token custody and is not part of
      // the published browser path, so it stays off even after an approval.
      expect(subscriptionSessionImportAdmitted(binding, deployment)).toBe(false);
    }

    const methods = subscriptionAuthorizationMethods('local', binding, { status: 'admitted', code: 'admitted' });
    expect(methods).toEqual([
      expect.objectContaining({ id: 'browser-oauth', lifecycle: 'active', connectMode: 'authorizationCodeOAuth' }),
    ]);
  });

  it('requires explicit host-session custody before import can be registered', () => {
    const approve = (overrides: Partial<SubscriptionAdmissionDeclaration>): SubscriptionAuthorizationBinding => ({
      provider: 'openai',
      offeringId: 'official-subscription',
      integrationId: 'approved-xpod-registration',
      admission: {
        ...OPENAI_SUBSCRIPTION_ADMISSION,
        // The registered/displayed set is the generic variable here, not the
        // shipped OpenAI one: an import entry only ever comes from a declaration
        // that names it.
        displayMethods: ['browser-oauth', 'local-session-import'],
        approval: {
          registration: { integrationId: 'approved-xpod-registration' },
          inferenceGrant: 'chatgpt.tokens.use.direct',
          granted: true,
        },
        ...overrides,
      },
    });

    // Custody is host-session, but import is not a registered method.
    expect(subscriptionSessionImportAdmitted(approve({ tokenBoundary: 'host-session-import' }), 'local')).toBe(false);
    // Registered, but custody is Xpod's own store.
    expect(subscriptionSessionImportAdmitted(
      approve({ registeredMethods: ['browser-oauth', 'local-session-import'] }),
      'local',
    )).toBe(false);
    // Both: the only combination that installs a host-session importer.
    expect(subscriptionSessionImportAdmitted(approve({
      tokenBoundary: 'host-session-import',
      registeredMethods: ['browser-oauth', 'local-session-import'],
    }), 'local')).toBe(true);
    // The declaration's deployment scope still applies.
    expect(subscriptionSessionImportAdmitted(approve({
      tokenBoundary: 'host-session-import',
      registeredMethods: ['browser-oauth', 'local-session-import'],
    }), 'cloud')).toBe(false);
  });

  it('treats a build flag or granted scope alone as no authority at all', () => {
    // Everything except `approval.registration` claims a usable path.
    const declaration: SubscriptionAdmissionDeclaration = {
      ...OPENAI_SUBSCRIPTION_ADMISSION,
      deployments: ['local', 'cloud'],
      workloads: ['interactive', 'index'],
      approval: { inferenceGrant: 'chatgpt.tokens.use.direct', granted: true },
    };

    for (const deployment of ['local', 'cloud'] as const) {
      expect(evaluateSubscriptionAdmission(declaration, { deployment, workload: 'index' })).toMatchObject({
        status: 'unavailable',
        code: 'application_registration_unavailable',
      });
      expect(evaluateSubscriptionAdmission(declaration, { deployment })).toMatchObject({
        status: 'unavailable',
        code: 'application_registration_unavailable',
      });
    }
    // And no method may start without the declaration being admitted.
    const binding: SubscriptionAuthorizationBinding = {
      provider: 'openai', offeringId: 'official-subscription', admission: declaration,
    };
    expect(subscriptionAuthorizationMethods('local', binding).every((method) => method.lifecycle === 'unavailable'))
      .toBe(true);
  });
});
