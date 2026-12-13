/**
 * PodChatKitStore AI Config Operations Tests
 *
 * 测试 PodChatKitStore 中的 AI 配置相关操作:
 * - getAiConfig
 * - updateCredentialStatus
 * - recordCredentialSuccess
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { PodChatKitStore } from '../../src/api/chatkit/pod-store';
import { CredentialStatus, ServiceType } from '../../src/credential/schema/types';
import type { StoreContext } from '../../src/api/chatkit/store';
import { Provider } from '../../src/ai/schema/provider';
import { Model } from '../../src/ai/schema/model';
import { AIConfig } from '../../src/ai/schema/config';
import { aiConfigModelRef } from '@undefineds.co/models';
import { Credential } from '../../src/credential/schema/tables';

// Mock Session
vi.mock('@inrupt/solid-client-authn-node', () => ({
  Session: vi.fn().mockImplementation(() => ({
    login: vi.fn().mockResolvedValue(undefined),
    fetch: vi.fn(),
    info: { isLoggedIn: true, webId: 'http://localhost:3000/test/profile/card#me' },
  })),
}));

describe('PodChatKitStore AI Config Operations', () => {
  let store: PodChatKitStore;
  let mockDb: any;
  let mockContext: StoreContext;

  const mockCredentials = [
    {
      id: 'cred-001',
      provider: 'http://localhost:3000/test/settings/providers/openai.ttl',
      service: ServiceType.AI,
      status: CredentialStatus.ACTIVE,
      apiKey: 'sk-test-key',
      baseUrl: 'https://api.openai.com/v1',
      failCount: 0,
    },
  ];

  const mockProviders = [
    {
      id: 'openai',
      displayName: 'OpenAI',
      baseUrl: 'https://api.openai.com/v1',
      proxyUrl: null,
      '@id': 'http://localhost:3000/test/settings/providers/openai.ttl',
    },
  ];

  const mockModels = [
    {
      id: 'gpt-4o-mini',
      displayName: 'GPT-4o mini',
      isProvidedBy: 'http://localhost:3000/test/settings/providers/openai.ttl',
      contextLength: 128000,
      maxOutputTokens: 16384,
    },
    {
      id: 'custom-coder',
      displayName: 'Custom Coder',
      isProvidedBy: 'http://localhost:3000/test/settings/providers/openai.ttl',
      contextLength: 64000,
      maxOutputTokens: 8192,
    },
  ];

  beforeEach(() => {
    vi.clearAllMocks();

    store = new PodChatKitStore({ podAccess: { getPodFetch: async () => fetch } });

    mockContext = {
      userId: 'http://localhost:3000/test/profile/card#me',
      auth: {
        type: 'solid',
        webId: 'http://localhost:3000/test/profile/card#me',
        clientId: 'test-client',
        clientSecret: 'test-secret',
      },
    } as StoreContext;

    let selectCallIndex = 0;
    const createSelectChain = (
      credentials = mockCredentials,
      providers = mockProviders,
      models = mockModels,
    ) => ({
      from: vi.fn().mockImplementation(() => {
        selectCallIndex++;
        if (selectCallIndex === 1) {
          return {
            where: vi.fn().mockResolvedValue(credentials),
          };
        }
        if (selectCallIndex === 2) {
          return Promise.resolve(providers);
        }
        return Promise.resolve(models);
      }),
    });
    const findProvider = (target: string, providers = mockProviders) => providers.find((provider) => (
      target === provider.id
      || target === provider['@id']
      || target === `/settings/providers/${provider.id}.ttl`
      || target.endsWith(`/settings/providers/${provider.id}.ttl`)
    ));
    const findModel = (target: string, models = mockModels) => models.find((model) => (
      target === model.id
      || target.endsWith(`#${model.id}`)
    ));

    // Create mock db
    mockDb = {
      getDialect: () => ({ getPodUrl: () => 'http://localhost:3000/test/' }),
      select: vi.fn().mockImplementation(() => createSelectChain()),
      from: vi.fn().mockReturnThis(),
      where: vi.fn().mockResolvedValue([]),
      findByIri: vi.fn().mockImplementation((table: any, iri: string) => {
        if (table === Provider) return Promise.resolve(findProvider(iri));
        if (table === Model) return Promise.resolve(findModel(iri));
        return Promise.resolve(undefined);
      }),
      findById: vi.fn().mockImplementation((table: any, id: string) => {
        if (table === Provider) return Promise.resolve(findProvider(id));
        if (table === Model) return Promise.resolve(findModel(id));
        if (table === AIConfig) return Promise.resolve(undefined);
        return Promise.resolve(mockCredentials.find((cred) => cred.id === id));
      }),
      updateById: vi.fn().mockResolvedValue(undefined),
      init: vi.fn().mockResolvedValue(undefined),
      query: {
        chat: { findFirst: vi.fn() },
        thread: { findFirst: vi.fn() },
        message: { findFirst: vi.fn() },
      },
    };

    vi.spyOn(store as any, 'getDb').mockResolvedValue(mockDb);
  });

  describe('extractProviderId', () => {
    it('should extract provider ID from current provider resource URI', () => {
      // Access private method via any
      const extractProviderId = (store as any).extractProviderId.bind(store);

      expect(extractProviderId('http://localhost:3000/test/settings/providers/openai.ttl'))
        .toBe('openai');
    });

    it('should still extract provider ID from legacy fragment URI', () => {
      const extractProviderId = (store as any).extractProviderId.bind(store);

      expect(extractProviderId('http://example.com/path/to/file.ttl#google'))
        .toBe('google');
    });

    it('should return input if no hash found', () => {
      const extractProviderId = (store as any).extractProviderId.bind(store);

      expect(extractProviderId('openai')).toBe('openai');
      expect(extractProviderId('some-provider-id')).toBe('some-provider-id');
    });

    it('should handle empty string', () => {
      const extractProviderId = (store as any).extractProviderId.bind(store);
      expect(extractProviderId('')).toBe('');
    });
  });

  describe('getAiConfig', () => {
    it('should return undefined when db is not available', async () => {
      // Mock getDb to return null
      vi.spyOn(store as any, 'getDb').mockResolvedValue(null);

      const config = await store.getAiConfig(mockContext);
      expect(config).toBeUndefined();
    });

    it('should return undefined when no active credentials exist', async () => {
      let selectCallIndex = 0;
      mockDb.select = vi.fn().mockImplementation(() => ({
        from: vi.fn().mockImplementation(() => {
          selectCallIndex++;
          if (selectCallIndex === 1) {
            return {
              where: vi.fn().mockResolvedValue([]),
            };
          }
          return Promise.resolve([]);
        }),
      }));

      const config = await store.getAiConfig(mockContext);
      expect(config).toBeUndefined();
    });

    it('should return AI config when valid credential and provider exist', async () => {

      const config = await store.getAiConfig(mockContext);

      expect(config).toBeDefined();
      expect(config!.providerId).toBe('openai');
      expect(config!.apiKey).toBe('sk-test-key');
      expect(config!.baseUrl).toBe('https://api.openai.com/v1');
      expect(config!.credentialId).toBe('cred-001');
    });

    it('should read AI config through settings-scoped SPARQL when a cached Solid fetch is available', async () => {
      const sparqlFetch = vi.fn().mockResolvedValue(new Response(JSON.stringify({
        results: {
          bindings: [
            {
              cred: { value: 'http://localhost:3000/test/settings/credentials.ttl#cred-sparql' },
              provider: { value: 'http://localhost:3000/test/settings/providers/openrouter.ttl' },
              apiKey: { value: 'sk-sparql-key' },
              isDefault: { value: 'true' },
              failCount: { value: '0' },
              providerBaseUrl: { value: 'https://openrouter.ai/api/v1' },
              providerProxyUrl: { value: 'http://proxy.example.com:8080' },
              defaultModel: { value: 'http://localhost:3000/test/settings/providers/openrouter.ttl#openrouter/auto' },
            },
          ],
        },
      }), {
        status: 200,
        headers: { 'Content-Type': 'application/sparql-results+json' },
      }));
      (mockContext as any)._cachedFetch = sparqlFetch;
      (mockContext as any)._cachedWebId = mockContext.userId;
      mockDb.select = vi.fn(() => {
        throw new Error('document-mode collection query should not be used');
      });

      const config = await store.getAiConfig(mockContext);

      expect(config).toEqual({
        providerId: 'openrouter',
        baseUrl: 'https://openrouter.ai/api/v1',
        proxyUrl: 'http://proxy.example.com:8080',
        defaultModel: 'openrouter/auto',
        apiKey: 'sk-sparql-key',
        credentialId: 'credentials.ttl#cred-sparql',
        // The exact owned credential IRI the settings-scoped SPARQL binding returned.
        credentialIri: 'http://localhost:3000/test/settings/credentials.ttl#cred-sparql',
      });
      expect(sparqlFetch).toHaveBeenCalledWith(
        'http://localhost:3000/test/settings/-/sparql',
        expect.objectContaining({
          method: 'POST',
          headers: expect.objectContaining({
            'Content-Type': 'application/sparql-query',
            Accept: 'application/sparql-results+json',
          }),
        }),
      );
      expect(mockDb.select).not.toHaveBeenCalled();
    });

    it('should query AI config from the resolved storage provider when WebID is on a different origin', async () => {
      const sparqlFetch = vi.fn().mockResolvedValue(new Response(JSON.stringify({
        results: {
          bindings: [
            {
              cred: { value: 'https://node-0000.undefineds.co/glocal/settings/credentials.ttl#cred-local' },
              provider: { value: 'https://node-0000.undefineds.co/glocal/settings/providers/openrouter.ttl' },
              apiKey: { value: 'sk-local-key' },
              providerBaseUrl: { value: 'https://openrouter.ai/api/v1' },
            },
          ],
        },
      }), {
        status: 200,
        headers: { 'Content-Type': 'application/sparql-results+json' },
      }));
      (mockContext as any)._cachedFetch = sparqlFetch;
      (mockContext as any)._cachedWebId = 'https://id.undefineds.co/glocal/profile/card#me';
      (mockContext as any)._cachedPodBaseUrl = 'https://node-0000.undefineds.co/glocal/';
      mockDb.getDialect = () => ({ getPodUrl: () => 'https://node-0000.undefineds.co/glocal/' });
      mockDb.select = vi.fn(() => {
        throw new Error('document-mode collection query should not be used');
      });

      const config = await store.getAiConfig(mockContext);

      expect(config).toMatchObject({
        providerId: 'openrouter',
        baseUrl: 'https://openrouter.ai/api/v1',
        apiKey: 'sk-local-key',
        credentialId: 'credentials.ttl#cred-local',
      });
      expect(sparqlFetch).toHaveBeenCalledWith(
        'https://node-0000.undefineds.co/glocal/settings/-/sparql',
        expect.any(Object),
      );
      expect(mockDb.select).not.toHaveBeenCalled();
    });

    it('should let the resolved database Pod URL override a stale WebID-derived cache', async () => {
      const sparqlFetch = vi.fn().mockResolvedValue(new Response(JSON.stringify({
        results: {
          bindings: [
            {
              cred: { value: 'https://node-0000.undefineds.co/glocal/settings/credentials.ttl#cred-local' },
              provider: { value: 'https://node-0000.undefineds.co/glocal/settings/providers/openrouter.ttl' },
              apiKey: { value: 'sk-local-key' },
              providerBaseUrl: { value: 'https://openrouter.ai/api/v1' },
            },
          ],
        },
      }), {
        status: 200,
        headers: { 'Content-Type': 'application/sparql-results+json' },
      }));
      (mockContext as any)._cachedFetch = sparqlFetch;
      (mockContext as any)._cachedWebId = 'https://id.undefineds.co/glocal/profile/card#me';
      (mockContext as any)._cachedPodBaseUrl = 'https://id.undefineds.co/glocal';
      mockDb.getDialect = vi.fn(() => ({
        getPodUrl: () => 'https://node-0000.undefineds.co/glocal/',
      }));
      mockDb.select = vi.fn(() => {
        throw new Error('document-mode collection query should not be used');
      });

      const config = await store.getAiConfig(mockContext);

      expect(config).toMatchObject({
        providerId: 'openrouter',
        baseUrl: 'https://openrouter.ai/api/v1',
        apiKey: 'sk-local-key',
        credentialId: 'credentials.ttl#cred-local',
      });
      expect(sparqlFetch).toHaveBeenCalledWith(
        'https://node-0000.undefineds.co/glocal/settings/-/sparql',
        expect.any(Object),
      );
      expect((mockContext as any)._cachedPodBaseUrl).toBe('https://node-0000.undefineds.co/glocal');
      expect(mockDb.select).not.toHaveBeenCalled();
    });


    it('reads an AI Connections secret from the encryptedSecret envelope', async () => {
      const secret = { type: 'apiKey', apiKey: 'sk-connections-key' };
      const sparqlFetch = vi.fn().mockResolvedValue(new Response(JSON.stringify({
        results: {
          bindings: [
            {
              cred: { value: 'http://localhost:3000/test/settings/credentials.ttl#cloud-openai' },
              provider: { value: 'http://localhost:3000/test/settings/providers/openai.ttl' },
              encryptedSecret: {
                value: JSON.stringify({
                  algorithm: 'PLAINTEXT',
                  encoding: 'base64',
                  ciphertext: Buffer.from(JSON.stringify(secret), 'utf8').toString('base64'),
                  webId: 'http://localhost:3000/test/profile/card#me',
                  credentialIri: 'http://localhost:3000/test/settings/credentials.ttl#cloud-openai',
                  provider: 'openai',
                }),
              },
              isDefault: { value: 'true' },
              providerBaseUrl: { value: 'https://api.openai.com/v1' },
            },
          ],
        },
      }), { status: 200, headers: { 'Content-Type': 'application/sparql-results+json' } }));
      (mockContext as any)._cachedFetch = sparqlFetch;
      (mockContext as any)._cachedWebId = mockContext.userId;

      const config = await store.getAiConfig(mockContext);

      expect(config).toMatchObject({
        providerId: 'openai',
        apiKey: 'sk-connections-key',
        baseUrl: 'https://api.openai.com/v1',
      });
    });

    it('reads an AI Connections secret from the credential table when SPARQL has no apiKey', async () => {
      const secret = { type: 'apiKey', apiKey: 'sk-table-envelope' };
      const credentials = [{
        ...mockCredentials[0],
        apiKey: undefined,
        encryptedSecret: JSON.stringify({
          algorithm: 'PLAINTEXT',
          encoding: 'base64',
          ciphertext: Buffer.from(JSON.stringify(secret), 'utf8').toString('base64'),
        }),
      }];
      let selectCallIndex = 0;
      mockDb.select = vi.fn().mockImplementation(() => ({
        from: vi.fn().mockImplementation(() => {
          selectCallIndex++;
          if (selectCallIndex === 1) {
            return { where: vi.fn().mockResolvedValue(credentials) };
          }
          return Promise.resolve(mockProviders);
        }),
      }));

      const config = await store.getAiConfig(mockContext);

      expect(config).toMatchObject({ providerId: 'openai', apiKey: 'sk-table-envelope' });
    });

    it('skips a credential disabled in AI Connections', async () => {
      const sparqlFetch = vi.fn().mockResolvedValue(new Response(JSON.stringify({
        results: {
          bindings: [
            {
              cred: { value: 'http://localhost:3000/test/settings/credentials.ttl#disabled-openai' },
              provider: { value: 'http://localhost:3000/test/settings/providers/openai.ttl' },
              apiKey: { value: 'sk-disabled' },
              metadata: { value: JSON.stringify({ enabled: false }) },
              providerBaseUrl: { value: 'https://api.openai.com/v1' },
            },
          ],
        },
      }), { status: 200, headers: { 'Content-Type': 'application/sparql-results+json' } }));
      (mockContext as any)._cachedFetch = sparqlFetch;
      (mockContext as any)._cachedWebId = mockContext.userId;

      await expect(store.getAiConfig(mockContext)).resolves.toBeUndefined();
    });

    it('prefers the credential of its own deployment when a Pod holds several', async () => {
      const secret = (apiKey: string) => JSON.stringify({
        algorithm: 'PLAINTEXT',
        encoding: 'base64',
        ciphertext: Buffer.from(JSON.stringify({ type: 'apiKey', apiKey }), 'utf8').toString('base64'),
      });
      const credentials = [
        { ...mockCredentials[0], id: 'local-openai', apiKey: undefined, encryptedSecret: secret('sk-local') },
        { ...mockCredentials[0], id: 'cloud-openai', apiKey: undefined, encryptedSecret: secret('sk-cloud') },
      ];
      const mockCredentialQuery = () => {
        let selectCallIndex = 0;
        mockDb.select = vi.fn().mockImplementation(() => ({
          from: vi.fn().mockImplementation(() => {
            selectCallIndex++;
            if (selectCallIndex === 1) {
              return { where: vi.fn().mockResolvedValue(credentials) };
            }
            return Promise.resolve(mockProviders);
          }),
        }));
      };

      const cloudStore = new PodChatKitStore({
        podAccess: { getPodFetch: async () => fetch },
        deployment: 'cloud',
      });
      (cloudStore as any).getDb = async () => mockDb;

      mockCredentialQuery();
      await expect(cloudStore.getAiConfig(mockContext)).resolves.toMatchObject({
        apiKey: 'sk-cloud',
        credentialId: 'cloud-openai',
      });
      const localStore = new PodChatKitStore({
        podAccess: { getPodFetch: async () => fetch },
        deployment: 'local',
      });
      (localStore as any).getDb = async () => mockDb;

      mockCredentialQuery();
      await expect(localStore.getAiConfig(mockContext)).resolves.toMatchObject({
        apiKey: 'sk-local',
        credentialId: 'local-openai',
      });
    });

    it('uses the selected embedding model when AI Connections picked one', async () => {
      const credentials = [{ ...mockCredentials[0], apiKey: 'sk-key' }];
      const selectedModels = [
        { id: 'gpt-5', isProvidedBy: 'http://localhost:3000/test/settings/providers/openai.ttl', status: 'active', modelType: 'chat' },
        { id: 'text-embedding-3-small', isProvidedBy: 'http://localhost:3000/test/settings/providers/openai.ttl', status: 'active', modelType: 'embedding' },
      ];
      mockDb.select = vi.fn().mockImplementation(() => ({
        from: vi.fn().mockImplementation((resource: unknown) => {
          if (resource === Credential) return { where: vi.fn().mockResolvedValue(credentials) };
          if (resource === Model) return Promise.resolve(selectedModels);
          if (resource === Provider) return Promise.resolve(mockProviders);
          return Promise.resolve(mockModels);
        }),
      }));

      await expect(store.getAiConfig(mockContext)).resolves.toMatchObject({
        embeddingModel: 'text-embedding-3-small',
      });
    });

    it('refuses an embedding model outside the AI Connections selection once one is chosen', async () => {
      const credentials = [{ ...mockCredentials[0], apiKey: 'sk-key' }];
      const selectedModels = [
        { id: 'text-embedding-3-small', isProvidedBy: 'http://localhost:3000/test/settings/providers/openai.ttl', status: 'active', modelType: 'embedding' },
      ];
      mockDb.select = vi.fn().mockImplementation(() => ({
        from: vi.fn().mockImplementation((resource: unknown) => {
          if (resource === Credential) return { where: vi.fn().mockResolvedValue(credentials) };
          if (resource === Model) return Promise.resolve(selectedModels);
          if (resource === Provider) return Promise.resolve(mockProviders);
          return Promise.resolve(mockModels);
        }),
      }));
      mockDb.findById = vi.fn().mockImplementation((table: any, id: string) => {
        if (table === AIConfig && id === 'config') {
          return Promise.resolve({
            id: 'config',
            embeddingModel: aiConfigModelRef('openai', 'text-embedding-v4'),
          });
        }
        if (table === Provider) return Promise.resolve(mockProviders[0]);
        return Promise.resolve(undefined);
      });

      const config = await store.getAiConfig(mockContext);

      expect(config).toBeDefined();
      expect(config!.embeddingModel).toBeUndefined();
    });

    it('keeps the configured embedding model while the selection names none', async () => {
      const credentials = [{ ...mockCredentials[0], apiKey: 'sk-key' }];
      const selectedModels = [
        { id: 'gpt-5', isProvidedBy: 'http://localhost:3000/test/settings/providers/openai.ttl', status: 'active', modelType: 'chat' },
        { id: 'text-embedding-ada-002', isProvidedBy: 'http://localhost:3000/test/settings/providers/openai.ttl', status: 'inactive', modelType: 'embedding' },
      ];
      mockDb.select = vi.fn().mockImplementation(() => ({
        from: vi.fn().mockImplementation((resource: unknown) => {
          if (resource === Credential) return { where: vi.fn().mockResolvedValue(credentials) };
          if (resource === Model) return Promise.resolve(selectedModels);
          if (resource === Provider) return Promise.resolve(mockProviders);
          return Promise.resolve(mockModels);
        }),
      }));
      mockDb.findById = vi.fn().mockImplementation((table: any, id: string) => {
        if (table === AIConfig && id === 'config') {
          return Promise.resolve({
            id: 'config',
            embeddingModel: aiConfigModelRef('openai', 'text-embedding-3-large'),
          });
        }
        if (table === Provider) return Promise.resolve(mockProviders[0]);
        return Promise.resolve(undefined);
      });

      await expect(store.getAiConfig(mockContext)).resolves.toMatchObject({
        embeddingModel: 'text-embedding-3-large',
      });
    });

    it('should use provider baseUrl', async () => {
      const config = await store.getAiConfig(mockContext);

      expect(config).toBeDefined();
      expect(config!.baseUrl).toBe('https://api.openai.com/v1');
    });

    it('should return configured embedding model from Pod AI config', async () => {
      mockDb.findById = vi.fn().mockImplementation((table: any, id: string) => {
        if (table === AIConfig && id === 'config') {
          return Promise.resolve({
            id: 'config',
            embeddingModel: aiConfigModelRef('openai', 'text-embedding-3-small'),
          });
        }
        if (table === Provider) return Promise.resolve(mockProviders[0]);
        if (table === Model) return Promise.resolve(mockModels.find((model) => model.id === id));
        return Promise.resolve(mockCredentials.find((cred) => cred.id === id));
      });

      const config = await store.getAiConfig(mockContext);

      expect(config).toBeDefined();
      expect(config!.embeddingModel).toBe('text-embedding-3-small');
    });

    it('should use DashScope text-embedding-v4 as the default embedding model when no AIConfig is stored', async () => {
      const credentials = [{
        ...mockCredentials[0],
        id: 'cred-dashscope',
        provider: 'http://localhost:3000/test/settings/providers/dashscope.ttl',
        apiKey: 'dashscope-key',
      }];
      const providers = [{
        id: 'dashscope',
        displayName: 'DashScope',
        baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
        proxyUrl: null,
        '@id': 'http://localhost:3000/test/settings/providers/dashscope.ttl',
      }];

      let selectCallIndex = 0;
      mockDb.select = vi.fn().mockImplementation(() => ({
        from: vi.fn().mockImplementation(() => {
          selectCallIndex++;
          if (selectCallIndex === 1) {
            return {
              where: vi.fn().mockResolvedValue(credentials),
            };
          }
          return Promise.resolve(providers);
        }),
      }));
      mockDb.findByIri = vi.fn().mockImplementation((table: any, iri: string) => {
        if (table === Provider) {
          return Promise.resolve(providers.find((provider) => iri === provider['@id'] || iri.endsWith('/settings/providers/dashscope.ttl')));
        }
        return Promise.resolve(undefined);
      });
      mockDb.findById = vi.fn().mockImplementation((table: any, id: string) => {
        if (table === AIConfig && id === 'config') return Promise.resolve(undefined);
        if (table === Provider) return Promise.resolve(providers.find((provider) => id === provider.id || id.endsWith('/settings/providers/dashscope.ttl')));
        return Promise.resolve(credentials.find((cred) => cred.id === id));
      });

      const config = await store.getAiConfig(mockContext);

      expect(config).toBeDefined();
      expect(config!.providerId).toBe('dashscope');
      expect(config!.embeddingModel).toBe('text-embedding-v4');
      expect(config!.baseUrl).toBe('https://dashscope.aliyuncs.com/compatible-mode/v1');
    });

    it('should select the default credential before storage order', async () => {
      const credentials = [
        {
          ...mockCredentials[0],
          id: 'cred-alpha',
          provider: 'http://localhost:3000/test/settings/providers/openai.ttl',
          apiKey: 'sk-alpha',
        },
        {
          ...mockCredentials[0],
          id: 'cred-custom',
          provider: 'http://localhost:3000/test/settings/providers/custom.ttl',
          apiKey: 'sk-custom',
          isDefault: true,
        },
      ];
      const providers = [
        ...mockProviders,
        {
          id: 'custom',
          displayName: 'Custom',
          baseUrl: 'https://custom.example.com/v1',
          proxyUrl: null,
          '@id': 'http://localhost:3000/test/settings/providers/custom.ttl',
        },
      ];

      let selectCallIndex = 0;
      mockDb.select = vi.fn().mockImplementation(() => ({
        from: vi.fn().mockImplementation(() => {
          selectCallIndex++;
          if (selectCallIndex === 1) {
            return {
              where: vi.fn().mockResolvedValue(credentials),
            };
          }
          return Promise.resolve(providers);
        }),
      }));
      mockDb.findByIri = vi.fn().mockImplementation((table: any, iri: string) => {
        if (table === Provider) {
          return Promise.resolve(providers.find((provider) => iri === provider['@id'] || iri.endsWith(`/settings/providers/${provider.id}.ttl`)));
        }
        return Promise.resolve(undefined);
      });
      mockDb.findById = vi.fn().mockImplementation((table: any, id: string) => {
        if (table === Provider) {
          return Promise.resolve(providers.find((provider) => id === provider.id || id === `/settings/providers/${provider.id}.ttl`));
        }
        return Promise.resolve(credentials.find((cred) => cred.id === id));
      });

      const config = await store.getAiConfig(mockContext);

      expect(config).toBeDefined();
      expect(config!.providerId).toBe('custom');
      expect(config!.apiKey).toBe('sk-custom');
      expect(config!.baseUrl).toBe('https://custom.example.com/v1');
      expect(config!.credentialId).toBe('cred-custom');
    });

    it('should include proxyUrl when available on provider', async () => {
      const providerWithProxy = [
        {
          ...mockProviders[0],
          proxyUrl: 'http://proxy.example.com:8080',
        },
      ];

      let selectCallIndex = 0;
      mockDb.select = vi.fn().mockImplementation(() => ({
        from: vi.fn().mockImplementation(() => {
          selectCallIndex++;
          if (selectCallIndex === 1) {
            return {
              where: vi.fn().mockResolvedValue(mockCredentials),
            };
          }
          return Promise.resolve(providerWithProxy);
        }),
      }));
      mockDb.findByIri = vi.fn().mockImplementation((table: any, iri: string) => {
        if (table === Provider) {
          return Promise.resolve(providerWithProxy.find((provider) => iri === provider['@id'] || iri.endsWith(`/settings/providers/${provider.id}.ttl`)));
        }
        return Promise.resolve(undefined);
      });
      mockDb.findById = vi.fn().mockImplementation((table: any, id: string) => {
        if (table === Provider) {
          return Promise.resolve(providerWithProxy.find((provider) => id === provider.id || id === `/settings/providers/${provider.id}.ttl`));
        }
        return Promise.resolve(mockCredentials.find((cred) => cred.id === id));
      });

      const config = await store.getAiConfig(mockContext);

      expect(config).toBeDefined();
      expect(config!.proxyUrl).toBe('http://proxy.example.com:8080');
    });

    it('should skip credentials without provider', async () => {
      const credWithoutProvider = [{ ...mockCredentials[0], provider: null }];

      let selectCallIndex = 0;
      mockDb.select = vi.fn().mockImplementation(() => ({
        from: vi.fn().mockImplementation(() => {
          selectCallIndex++;
          if (selectCallIndex === 1) {
            return {
              where: vi.fn().mockResolvedValue(credWithoutProvider),
            };
          }
          return Promise.resolve(mockProviders);
        }),
      }));

      const config = await store.getAiConfig(mockContext);
      expect(config).toBeUndefined();
    });

    it('should handle errors gracefully', async () => {
      mockDb.select = vi.fn().mockImplementation(() => ({
        from: vi.fn().mockImplementation(() => ({
          where: vi.fn().mockRejectedValue(new Error('Query failed')),
        })),
      }));

      const config = await store.getAiConfig(mockContext);
      expect(config).toBeUndefined();
    });
  });

  describe('getReaderConfig', () => {
    it('should select reader model and credential from Pod provider settings', async () => {
      mockDb.select = vi.fn().mockImplementation(() => ({
        from: vi.fn().mockImplementation((table: any) => {
          if (table === Provider) {
            return Promise.resolve([
              {
                id: 'paddleocr',
                displayName: 'PaddleOCR',
                baseUrl: 'https://paddleocr.aistudio-app.com/api/v2/ocr/jobs',
                defaultModel: 'http://localhost:3000/test/settings/providers/paddleocr.ttl#pp-ocrv6',
              },
            ]);
          }
          if (table === Model) {
            return Promise.resolve([
              {
                id: 'paddleocr.ttl#pp-ocrv6',
                displayName: 'PP-OCRv6',
                modelType: 'reader',
                isProvidedBy: 'http://localhost:3000/test/settings/providers/paddleocr.ttl',
                status: 'active',
              },
              {
                id: 'paddleocr.ttl#chat-model',
                displayName: 'Chat-looking model',
                modelType: 'chat',
                isProvidedBy: 'http://localhost:3000/test/settings/providers/paddleocr.ttl',
                status: 'active',
              },
            ]);
          }
          return {
            where: vi.fn().mockResolvedValue([
              {
                id: 'cred_reader',
                provider: 'http://localhost:3000/test/settings/providers/paddleocr.ttl',
                service: ServiceType.AI,
                status: CredentialStatus.ACTIVE,
                apiKey: 'paddle-token',
                isDefault: true,
              },
            ]),
          };
        }),
      }));

      const config = await store.getReaderConfig(mockContext, 'paddleocr');

      expect(config).toEqual({
        providerId: 'paddleocr',
        providerDisplayName: 'PaddleOCR',
        baseUrl: 'https://paddleocr.aistudio-app.com/api/v2/ocr/jobs',
        proxyUrl: undefined,
        model: 'pp-ocrv6',
        modelDisplayName: 'PP-OCRv6',
        modelType: 'reader',
        credentialId: 'cred_reader',
      });
    });
  });

  describe('updateCredentialStatus', () => {
    it('should not throw when db is not available', async () => {
      vi.spyOn(store as any, 'getDb').mockResolvedValue(null);

      await expect(
        store.updateCredentialStatus(mockContext, 'cred-001', CredentialStatus.RATE_LIMITED),
      ).resolves.toBeUndefined();
    });

    it('should call update with correct status', async () => {
      mockDb.updateById = vi.fn().mockResolvedValue(undefined);
      vi.spyOn(store as any, 'getDb').mockResolvedValue(mockDb);

      await store.updateCredentialStatus(
        mockContext,
        'cred-001',
        CredentialStatus.RATE_LIMITED,
      );

      expect(mockDb.updateById).toHaveBeenCalled();
      expect(mockDb.updateById.mock.calls[0][2]).toEqual(
        expect.objectContaining({ status: CredentialStatus.RATE_LIMITED }),
      );
    });

    it('should include rateLimitResetAt when provided', async () => {
      mockDb.updateById = vi.fn().mockResolvedValue(undefined);
      vi.spyOn(store as any, 'getDb').mockResolvedValue(mockDb);

      const resetAt = new Date(Date.now() + 60000);
      await store.updateCredentialStatus(
        mockContext,
        'cred-001',
        CredentialStatus.RATE_LIMITED,
        { rateLimitResetAt: resetAt },
      );

      expect(mockDb.updateById.mock.calls[0][2]).toEqual(
        expect.objectContaining({
          status: CredentialStatus.RATE_LIMITED,
          rateLimitResetAt: resetAt,
        }),
      );
    });

    it('should increment failCount when requested', async () => {
      const existingCred = { ...mockCredentials[0], failCount: 2 };

      mockDb.findById = vi.fn().mockResolvedValue(existingCred);
      mockDb.updateById = vi.fn().mockResolvedValue(undefined);
      vi.spyOn(store as any, 'getDb').mockResolvedValue(mockDb);

      await store.updateCredentialStatus(
        mockContext,
        'cred-001',
        CredentialStatus.RATE_LIMITED,
        { incrementFailCount: true },
      );

      expect(mockDb.updateById.mock.calls[0][2]).toEqual(
        expect.objectContaining({
          status: CredentialStatus.RATE_LIMITED,
          failCount: 3,
        }),
      );
    });

    it('should handle errors gracefully', async () => {
      mockDb.updateById = vi.fn().mockRejectedValue(new Error('Update failed'));
      vi.spyOn(store as any, 'getDb').mockResolvedValue(mockDb);

      // Should not throw
      await expect(
        store.updateCredentialStatus(mockContext, 'cred-001', CredentialStatus.RATE_LIMITED),
      ).resolves.toBeUndefined();
    });
  });

  describe('recordCredentialSuccess', () => {
    it('should not throw when db is not available', async () => {
      vi.spyOn(store as any, 'getDb').mockResolvedValue(null);

      await expect(
        store.recordCredentialSuccess(mockContext, 'cred-001'),
      ).resolves.toBeUndefined();
    });

    it('should reset status and failCount on success', async () => {
      mockDb.updateById = vi.fn().mockResolvedValue(undefined);
      vi.spyOn(store as any, 'getDb').mockResolvedValue(mockDb);

      await store.recordCredentialSuccess(mockContext, 'cred-001');

      expect(mockDb.updateById).toHaveBeenCalled();
      expect(mockDb.updateById.mock.calls[0][2]).toEqual(
        expect.objectContaining({
          status: CredentialStatus.ACTIVE,
          failCount: 0,
          rateLimitResetAt: undefined,
        }),
      );
    });

    it('should set lastUsedAt to current date', async () => {
      mockDb.updateById = vi.fn().mockResolvedValue(undefined);
      vi.spyOn(store as any, 'getDb').mockResolvedValue(mockDb);

      const beforeCall = new Date();
      await store.recordCredentialSuccess(mockContext, 'cred-001');
      const afterCall = new Date();

      expect(mockDb.updateById).toHaveBeenCalled();
      const callArgs = mockDb.updateById.mock.calls[0][2];
      expect(callArgs.lastUsedAt).toBeInstanceOf(Date);
      expect(callArgs.lastUsedAt.getTime()).toBeGreaterThanOrEqual(beforeCall.getTime());
      expect(callArgs.lastUsedAt.getTime()).toBeLessThanOrEqual(afterCall.getTime());
    });

    it('should handle errors gracefully', async () => {
      mockDb.updateById = vi.fn().mockRejectedValue(new Error('Update failed'));
      vi.spyOn(store as any, 'getDb').mockResolvedValue(mockDb);

      // Should not throw
      await expect(
        store.recordCredentialSuccess(mockContext, 'cred-001'),
      ).resolves.toBeUndefined();
    });
  });

  describe('listAvailableModels', () => {
    it('should return empty list when no active AI config exists', async () => {
      vi.spyOn(store, 'getAiConfig').mockResolvedValueOnce(undefined);

      const models = await store.listAvailableModels(mockContext);

      expect(models).toEqual([]);
    });

    it('should return pod-defined models for current user', async () => {
      vi.spyOn(store, 'getAiConfig').mockResolvedValueOnce({
        providerId: 'openai',
        baseUrl: 'https://api.openai.com/v1',
        apiKey: 'sk-test-key',
        credentialId: 'cred-001',
        defaultModel: 'gpt-4o-mini',
      });

      mockDb.select = vi.fn().mockImplementation(() => ({
        from: vi.fn().mockImplementation((table: any) => {
          if (table === Provider) {
            return Promise.resolve(mockProviders);
          }
          if (table === Model) {
            return Promise.resolve(mockModels);
          }
          return {
            where: vi.fn().mockResolvedValue(mockCredentials),
          };
        }),
      }));

      const models = await store.listAvailableModels(mockContext);

      expect(models.map((item: any) => item.id)).toEqual(['gpt-4o-mini', 'custom-coder']);
      expect(models[0]).toEqual(expect.objectContaining({
        id: 'gpt-4o-mini',
        object: 'model',
        provider: 'openai',
        owned_by: 'OpenAI',
        context_window: 128000,
        max_tokens: 16384,
      }));
      expect(models[1]).toEqual(expect.objectContaining({
        id: 'custom-coder',
        object: 'model',
        provider: 'openai',
        owned_by: 'OpenAI',
      }));
    });

    it('should include default model when it is not already present', async () => {
      vi.spyOn(store, 'getAiConfig').mockResolvedValueOnce({
        providerId: 'openai',
        baseUrl: 'https://api.openai.com/v1',
        apiKey: 'sk-test-key',
        credentialId: 'cred-001',
        defaultModel: 'fallback-model',
      });

      mockDb.select = vi.fn().mockImplementation(() => ({
        from: vi.fn().mockImplementation((table: any) => {
          if (table === Provider) {
            return Promise.resolve(mockProviders);
          }
          if (table === Model) {
            return Promise.resolve(mockModels);
          }
          return {
            where: vi.fn().mockResolvedValue(mockCredentials),
          };
        }),
      }));

      const models = await store.listAvailableModels(mockContext);

      expect(models.map((item: any) => item.id)).toContain('fallback-model');
    });
  });
});
