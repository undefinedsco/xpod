import { describe, expect, it, vi } from 'vitest';
import { AiGatewayService, type StoredGatewayCredential } from '../../../src/api/ai-gateway/AiGatewayService';
import type { CredentialVault } from '../../../src/api/ai-gateway/credentials/CredentialVault';
import { withExecutionHostCredentialLookup, type ExecutionHostConnection, type ExecutionHostCredentialPool } from '../../../src/api/ai-gateway/credentials/ExecutionHostConnection';
import { GatewayProtocolError } from '../../../src/api/ai-gateway/errors';
import { ProviderModelsService } from '../../../src/api/ai-gateway/models/ProviderModelsService';
import { createDefaultProviderRegistry } from '../../../src/api/ai-gateway/providers/ProviderRegistry';
import type { ProviderRuntimeExecuteInput } from '../../../src/api/ai-gateway/providers/ProviderRuntimeAdapter';
import { ProviderRuntimeRegistry } from '../../../src/api/ai-gateway/providers/ProviderRuntimeRegistry';
import { InMemorySessionAffinityStore } from '../../../src/api/ai-gateway/routing/InMemorySessionAffinityStore';
import { ModelRouter } from '../../../src/api/ai-gateway/routing/ModelRouter';
import type { AuthContext } from '../../../src/api/auth/AuthContext';

const auth: AuthContext = { type: 'solid', webId: 'https://owner.example/profile#me' };
const credentialId = 'selected-local-connection';
const model = 'fixture-plan-model';
const inference = {
  auth,
  protocol: 'responses' as const,
  body: { model: `openai/${model}`, input: 'hello', credential_id: credentialId },
};
const discovery = {
  auth, webId: auth.webId!, provider: 'openai', credentialId, deployment: 'local' as const,
};

function fixture({ admitted, enabled = true, selected = true }: {
  admitted: boolean;
  enabled?: boolean;
  selected?: boolean;
}) {
  const registry = createDefaultProviderRegistry();
  if (admitted) {
    const productionAdmission = registry.admissionForCredential.bind(registry);
    vi.spyOn(registry, 'admissionForCredential').mockImplementation((input) => {
      const result = productionAdmission(input);
      return result && input.provider === 'openai' && input.offeringId === 'official-subscription'
        && input.deployment === 'local'
        ? { ...result, decision: { status: 'admitted', code: 'admitted' } }
        : result;
    });
  }
  const connection: ExecutionHostConnection = {
    id: credentialId, provider: 'openai', offeringId: 'official-subscription', authMode: 'authorizationCodeOAuth', enabled,
    discoverModels: vi.fn(async () => [{ id: model, modelType: 'chat' as const, capabilities: ['image', 'tool_call'] }]),
    openAccess: vi.fn(async () => ({ accessToken: 'fixture-plan-access', serverPolicy: 'chatgpt-plan-responses' as const })),
  };
  const ordinary: StoredGatewayCredential = {
    id: credentialId,
    credentialIri: 'https://owner.example/settings/credentials.ttl#ordinary',
    enabled: true, authMode: 'apiKey', provider: 'openai', models: [model],
    storageMode: 'plaintext-v1', secretPayload: JSON.stringify({ apiKey: 'fixture-ordinary-api-key' }),
  };
  const credentials = {
    listCredentials: vi.fn(async () => [ordinary]),
    recordSuccess: vi.fn(async () => {}),
    recordFailure: vi.fn(async () => {}),
    renewCredential: vi.fn(async () => false),
  };
  const selectedModels = vi.fn(async () => selected ? [model] : []);
  const resolve = vi.fn(async ({ credentialId: id }: { credentialId: string }) =>
    id === credentialId ? connection : undefined);
  const list = vi.fn(async (): ReturnType<ExecutionHostCredentialPool['list']> => []);
  const listProviderCredentials = vi.fn(async () => { throw new Error('fixture Pod unavailable'); });
  const vault: CredentialVault = { seal: vi.fn(), open: vi.fn(), rewrap: vi.fn() };
  const runtimes = new ProviderRuntimeRegistry({ registry });
  const rateLimit = new GatewayProtocolError('Fixture plan exhausted', {
    status: 429, code: 'provider_error', details: { classification: 'quota_exhausted', retryAfter: '45' },
  });
  const execute = vi.fn(async function* (_input: ProviderRuntimeExecuteInput) {
    throw rateLimit;
  });
  vi.spyOn(runtimes, 'get').mockReturnValue({ provider: 'openai', execute });
  const router = new ModelRouter({
    registry, affinityStore: new InMemorySessionAffinityStore({ secret: 'test-secret-that-does-not-leave-this-test' }),
    credentials: withExecutionHostCredentialLookup({
      registry, credentials: credentials.listCredentials, resolve, selectedModels,
    }),
  });
  const gateway = new AiGatewayService({ deployment: 'local', registry, router, credentials, vault, runtimes });
  const models = new ProviderModelsService({
    vault, adapters: [], providerRegistry: registry,
    credentialRepository: { listProviderCredentials } as never,
    executionHostPool: {
      provider: 'openai', resolve, recognizes: (id) => id === credentialId, list,
    },
  });
  return { gateway, models, connection, credentials, selectedModels, execute, rateLimit, vault, list, resolve,
    listProviderCredentials };
}

describe('execution-host connections through the common model and inference routes', () => {
  it.each([
    { admitted: false, enabled: true },
    { admitted: true, enabled: false },
  ])('keeps an unavailable exact connection from opening or falling back (%j)', async (options) => {
    const current = fixture(options);
    await expect(current.gateway.complete(inference)).rejects.toMatchObject({ status: 403 });
    await expect(current.models.list(discovery)).rejects.toThrow('models_credential_not_found');
    expect(current.selectedModels).not.toHaveBeenCalled();
    expect(current.connection.discoverModels).not.toHaveBeenCalled();
    expect(current.connection.openAccess).not.toHaveBeenCalled();
    expect(current.credentials.listCredentials).not.toHaveBeenCalled();
    expect(current.execute).not.toHaveBeenCalled();
  });

  it('keeps model discovery independent of allowing a model for inference', async () => {
    const current = fixture({ admitted: true, selected: false });
    await expect(current.models.list(discovery)).resolves.toMatchObject({
      provider: 'openai', credential: credentialId, models: [{ id: model }],
    });
    await expect(current.models.list({ ...discovery, provider: 'anthropic' })).rejects.toThrow('models_credential_not_found');
    await expect(current.models.list({ ...discovery, credentialIri: 'different-connection' })).rejects.toThrow('models_credential_not_found');
    await expect(current.gateway.complete(inference)).rejects.toMatchObject({ status: 403 });
    expect(current.connection.discoverModels).toHaveBeenCalledTimes(1);
    expect(current.connection.openAccess).not.toHaveBeenCalled();
    expect(current.vault.open).not.toHaveBeenCalled();
  });

  it('preserves exact discovery sources when a second connection or the Pod is unavailable', async () => {
    const current = fixture({ admitted: true });
    const secondId = 'second-local-connection';
    const second = {
      ...current.connection,
      id: secondId,
      discoverModels: vi.fn(async () => [
        { id: model, modelType: 'chat' as const, capabilities: ['tool_call'] }, { id: 'second-only' },
      ]),
    };
    current.resolve.mockImplementation(async ({ credentialId: id }) =>
      id === credentialId ? current.connection : id === secondId ? second : undefined);
    current.list.mockResolvedValue([credentialId, secondId].map((id) => ({
      id, provider: 'openai', offeringId: current.connection.offeringId, authMode: 'oauth',
      enabled: true, priority: 1, health: 'healthy', version: 1, custody: 'execution-host',
    })));
    const scoped = { ...discovery, credentialId: undefined, custody: 'execution-host' as const };
    const first = await current.models.list(scoped);
    expect(first.complete).not.toBe(false);
    expect(first.models.map(({ id, metadata }) => [id, metadata?.sources?.map((source) => source.credential)]))
      .toEqual([[model, [credentialId, secondId]], ['second-only', [secondId]]]);
    expect(first.models[0]).toMatchObject({
      modelType: 'chat',
      capabilities: ['tool_call'],
      metadata: { sources: [
        { credential: credentialId, evidence: { modelType: 'chat', capabilities: ['image', 'tool_call'] } },
        { credential: secondId, evidence: { modelType: 'chat', capabilities: ['tool_call'] } },
      ] },
    });
    expect(current.listProviderCredentials).not.toHaveBeenCalled();

    second.discoverModels.mockRejectedValueOnce(current.rateLimit);
    await expect(current.models.list(scoped)).resolves.toMatchObject({
      complete: false,
      models: [{ id: model, metadata: { sources: [{ credential: credentialId, custody: 'execution-host' }] } }],
    });
    expect(current.listProviderCredentials).not.toHaveBeenCalled();

    await expect(current.models.list({ ...scoped, custody: undefined })).resolves.toMatchObject({
      complete: false,
      models: [{ id: model }, { id: 'second-only' }],
    });
    expect(current.listProviderCredentials).toHaveBeenCalledTimes(1);
    await expect(current.models.list({ ...scoped, deployment: 'cloud' })).rejects.toThrow('models_credential_not_found');
    expect(current.list).toHaveBeenCalledTimes(3);
    expect(current.vault.open).not.toHaveBeenCalled();
  });

  it('runs the admitted selected connection once and preserves its plan limit', async () => {
    const current = fixture({ admitted: true });
    await expect(current.gateway.complete(inference)).rejects.toBe(current.rateLimit);
    expect(current.execute).toHaveBeenCalledTimes(1);
    expect(current.execute).toHaveBeenCalledWith(expect.objectContaining({
      apiKey: 'fixture-plan-access', serverPolicy: 'chatgpt-plan-responses',
    }));
    expect(current.connection.openAccess).toHaveBeenCalledTimes(1);
    expect(current.credentials.listCredentials).not.toHaveBeenCalled();
    expect(current.credentials.renewCredential).not.toHaveBeenCalled();
    expect(current.credentials.recordFailure).not.toHaveBeenCalled();
    expect(current.vault.open).not.toHaveBeenCalled();
  });
});
