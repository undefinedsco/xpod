import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync } from 'node:fs';
import type { IncomingMessage } from 'node:http';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createInstalledChatGptPlan } from '../../../src/api/ai-gateway/connect/InstalledChatGptPlan';
import { ProviderConnectService } from '../../../src/api/ai-gateway/connect';
import { LocalOAuthRegistrationRepository, localOAuthRegistrationDatabasePath } from '../../../src/api/ai-gateway/credentials/LocalOAuthRegistrationRepository';
import { SecretCellCredentialVault } from '../../../src/api/ai-gateway/credentials/SecretCellCredentialVault';
import { createDefaultProviderRegistry } from '../../../src/api/ai-gateway/providers/ProviderRegistry';
import { withExecutionHostAuthority } from '../../../src/api/auth/ExecutionHostAuthority';
import { ProviderHttpTransport } from '../../../src/api/service/provider-http-transport';
import { DeploymentRootKeyProvider, SecretCellVault } from '../../../src/security/secret-cell';

const testRoot = join(process.cwd(), '.test-data', 'pi-siwc-installed-binding');
const webId = 'https://owner.example/profile/card#me';
const podUrl = 'https://owner.example/pod/';
const planScope = 'chatgpt.tokens.use.direct';
const browserAuth = { type: 'solid' as const, webId, authorizedPodUrl: podUrl };
const ownerAuth = withExecutionHostAuthority(browserAuth, {
  headers: {}, socket: { remoteAddress: '127.0.0.1' } as IncomingMessage['socket'],
  method: 'POST', url: '/fixture',
});

function localRegistry() {
  const registry = createDefaultProviderRegistry();
  const productAdmission = registry.admissionForCredential.bind(registry);
  vi.spyOn(registry, 'admissionForCredential').mockImplementation((input) => {
    const result = productAdmission(input);
    if (!result || input.provider !== 'openai' || input.offeringId !== 'official-subscription'
      || input.deployment !== 'local') return result;
    return {
      decision: { status: 'admitted', code: 'admitted' },
      offering: { ...result.offering, oauthIntegrationId: 'openai-chatgpt-plan' },
    };
  });
  return registry;
}

describe('installed host-only subscription custody', () => {
  let root: string;
  let servedRoot: string;

  beforeEach(() => {
    mkdirSync(testRoot, { recursive: true });
    root = mkdtempSync(join(testRoot, 'installation-'));
    servedRoot = join(root, 'served');
    mkdirSync(servedRoot);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(root, { recursive: true, force: true });
  });

  function fixture() {
    const vault = new SecretCellCredentialVault({ vault: new SecretCellVault({
      rootKeys: new DeploymentRootKeyProvider({ activeKeyId: 'fixture', keys: { fixture: new Uint8Array(32).fill(4) } }),
    }) });
    const outbound = vi.fn(async () => { throw new Error('unexpected provider request'); });
    return {
      edition: 'local' as const,
      databaseUrl: `sqlite:${pathToFileURL(join(root, 'identity.sqlite')).href}`,
      servedRoot,
      registry: localRegistry(),
      podBaseUrlResolver: async (owner: string, selected?: string) => owner === webId && selected === podUrl ? podUrl : undefined,
      transport: new ProviderHttpTransport({ fetch: outbound }),
      secretCellVaultFactory: vi.fn(() => vault),
      vault,
      outbound,
    };
  }

  it('requires admission, an encrypted vault and installation storage outside the served tree', () => {
    const options = fixture();
    expect(createInstalledChatGptPlan({ ...options, registry: createDefaultProviderRegistry() })).toBeUndefined();
    expect(createInstalledChatGptPlan({ ...options, edition: 'cloud' })).toBeUndefined();
    expect(createInstalledChatGptPlan({ ...options, secretCellVaultFactory: undefined })).toBeUndefined();
    expect(createInstalledChatGptPlan({ ...options, databaseUrl: `sqlite:${pathToFileURL(join(servedRoot, 'identity.sqlite')).href}` }))
      .toBeUndefined();
    expect(options.secretCellVaultFactory).not.toHaveBeenCalled();
    expect(options.outbound).not.toHaveBeenCalled();
  });

  it('reopens the same installation store for authorization and exact account access', async () => {
    const options = fixture();
    const close = vi.spyOn(LocalOAuthRegistrationRepository.prototype, 'close');
    const installed = createInstalledChatGptPlan(options)!;
    const storageDirectory = join(root, 'identity.sqlite.ai-connections');
    const database = localOAuthRegistrationDatabasePath(storageDirectory);
    const request = { webId, provider: 'openai', deployment: 'local' as const, auth: ownerAuth };
    const openCredential = { ...request, credentialId: 'unbound' };
    expect(existsSync(database)).toBe(false);
    await expect(installed.connection.resolve({ ...openCredential, auth: browserAuth })).resolves.toBeUndefined();
    expect(options.secretCellVaultFactory).not.toHaveBeenCalled();

    const authorize = installed.authorization.localSession.authorize;
    const authorizedScope = await authorize({ ...request, requestedMode: 'authorizationCodeOAuth' });
    const seed = new LocalOAuthRegistrationRepository({
      scope: { webId, podRoot: podUrl, storageDirectory }, vault: options.vault,
    });
    let registrationId: string;
    try {
      expect(JSON.parse(authorizedScope)).toEqual([seed.getHostId(), webId, podUrl]);
      registrationId = (await seed.register({
        issuer: 'https://auth.openai.com', subject: 'fixture-subject', clientId: 'fixture.issued-client',
        accessToken: 'fixture-access', refreshToken: 'fixture-refresh', idToken: 'fixture-id-token',
        expiresAt: new Date(Date.now() + 120_000).toISOString(),
        authorizationExpiresAt: new Date(Date.now() + 60_000),
        grantedScopes: [planScope], inferenceGrant: planScope,
      })).registrationId;
    } finally {
      seed.close();
    }
    const records = await installed.connection.resolve({ ...openCredential, credentialId: registrationId });
    expect(records?.id).toBe(registrationId);
    expect(records?.modelSelectionRef).toMatch(/^urn:xpod:execution-host-connection:[a-f0-9]{64}$/u);
    await expect(installed.connection.list(request)).resolves.toEqual([
      expect.objectContaining({ id: registrationId, modelSelectionRef: records?.modelSelectionRef }),
    ]);
    await expect(installed.connection.list({ ...request, auth: browserAuth })).resolves.toEqual([]);
    await expect(records?.openAccess()).resolves.toEqual({ accessToken: 'fixture-access', serverPolicy: 'chatgpt-plan-responses' });
    expect(JSON.stringify(records)).not.toContain('fixture-access');
    expect(statSync(database).mode & 0o077).toBe(0);
    expect(close).toHaveBeenCalledTimes(5);
    expect(options.outbound).not.toHaveBeenCalled();
  });

  it('refuses storage redirected by a symbolic link before opening the vault', async () => {
    if (process.platform === 'win32') return;
    const options = fixture();
    const storageDirectory = join(root, 'identity.sqlite.ai-connections');
    symlinkSync(servedRoot, storageDirectory);
    await expect(createInstalledChatGptPlan(options)!.authorization.localSession.authorize({
      webId, provider: 'openai', deployment: 'local', auth: ownerAuth, requestedMode: 'authorizationCodeOAuth',
    })).rejects.toThrow('installation directory must be private');
    expect(options.secretCellVaultFactory).not.toHaveBeenCalled();
    expect(existsSync(localOAuthRegistrationDatabasePath(servedRoot))).toBe(false);
  });

  it('lists, probes and revokes just the selected host connection through the common provider pool', async () => {
    const options = fixture();
    const installed = createInstalledChatGptPlan(options)!;
    const repository = new LocalOAuthRegistrationRepository({
      scope: { webId, podRoot: podUrl, storageDirectory: join(root, 'identity.sqlite.ai-connections') },
      vault: options.vault,
    });
    try {
      const save = (account: string) => repository.register({
        issuer: 'https://auth.openai.com', subject: account, clientId: `fixture.issued-${account}`,
        accessToken: `fixture-access-${account}`, refreshToken: `fixture-refresh-${account}`, idToken: 'fixture-id-token',
        expiresAt: new Date(Date.now() + 120_000).toISOString(),
        authorizationExpiresAt: new Date(Date.now() + 60_000),
        grantedScopes: [planScope], inferenceGrant: planScope,
      });
      const first = await save('first');
      const second = await save('second');
      const service = new ProviderConnectService({
        registry: options.registry, adapters: [], executionHostCredentialPools: [installed.connection],
      });
      const input = { webId, provider: 'openai', deployment: 'local' as const, auth: ownerAuth };
      const currentPool = async (auth = ownerAuth) => (await service.listProviderCredentialPools({ ...input, auth }))
        .find((pool) => pool.id === 'openai')!;
      const initial = await currentPool();
      expect(initial.credentials).toEqual(expect.arrayContaining([
        expect.objectContaining({
          id: first.registrationId, custody: 'execution-host', actions: ['test', 'revoke', 'reauthorize'],
        }),
        expect.objectContaining({ id: second.registrationId }),
      ]));
      expect(JSON.stringify(initial.credentials)).not.toContain('fixture-access');
      expect(JSON.stringify(initial.credentials)).not.toContain('fixture-refresh');
      expect((await currentPool(browserAuth)).credentials).toEqual([]);
      const readback = { observedAt: new Date().toISOString(), models: [{ id: 'observed-model' }] };
      const list = vi.fn(async () => readback);
      const target = { ...input, credentialId: first.registrationId };
      await expect(service.testCredential({ ...target, modelsService: { list } })).resolves.toEqual({
        status: 'ok', checkedAt: readback.observedAt, models: readback.models,
      });
      expect(list).toHaveBeenCalledWith({ ...target });
      await expect(service.revokeCredential({ ...target, auth: browserAuth })).resolves.toBeUndefined();
      await expect(service.revokeCredential({ ...target, provider: 'anthropic' })).resolves.toBeUndefined();
      await expect(service.updateCredential({
        ...target, expectedVersion: first.revision, patch: { baseUrl: 'https://example.invalid' },
      })).rejects.toMatchObject({ status: 400 });
      expect(repository.list().find((row) => row.registrationId === first.registrationId)?.revision).toBe(first.revision);
      await expect(service.revokeCredential(target)).resolves.toMatchObject({
        id: first.registrationId, enabled: false, version: first.revision + 1,
      });
      await expect(service.testCredential({ ...target, modelsService: { list } })).rejects.toThrow('credential_not_found');
      expect(list).toHaveBeenCalledTimes(1);
      expect((await currentPool()).credentials).toEqual([expect.objectContaining({
        id: second.registrationId, enabled: true, version: second.revision,
      })]);
      await expect(repository.openEligibleCredential({ registrationId: first.registrationId }))
        .resolves.toEqual({ status: 'revoked' });
      expect(options.outbound).not.toHaveBeenCalled();
    } finally {
      repository.close();
    }
  });
});
