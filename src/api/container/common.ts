import { getSocketPathForOrigin } from '../../runtime/socket-origin-registry';
import { SqlMatrixEventJournal } from '../matrix/MatrixEventJournal';
/**
 * 共享服务注册
 *
 * cloud 和 local 模式都需要的服务
 */

import { asFunction, type AwilixContainer } from 'awilix';
import { randomBytes } from 'node:crypto';
import { getLoggerFor } from 'global-logger-factory';
import type { ApiContainerCradle } from './types';
import type { StoreContext } from '../chatkit/store';
import { resolvePersistentGatewayLocatorSecret } from '../../runtime/gateway-locator-secret';

import { getIdentityDatabase } from '../../identity/drizzle/db';
import { EdgeNodeRepository } from '../../identity/drizzle/EdgeNodeRepository';
import { UsageRepository } from '../../storage/quota/UsageRepository';
import { AccountRoleRepository } from '../../identity/drizzle/AccountRoleRepository';
import { ServiceTokenRepository } from '../../identity/drizzle/ServiceTokenRepository';
import { LocalSetupServiceTokenRepository } from '../../setup/LocalSetupServiceTokenRepository';
import { SolidTokenAuthenticator } from '../auth/SolidTokenAuthenticator';
import { SolidSessionFactory } from '../auth/SolidSessionFactory';
import { ClientCredentialsAuthenticator } from '../auth/ClientCredentialsAuthenticator';
import { NodeTokenAuthenticator } from '../auth/NodeTokenAuthenticator';
import { ServiceTokenAuthenticator } from '../auth/ServiceTokenAuthenticator';
import { MultiAuthenticator } from '../auth/MultiAuthenticator';
import { InvocationTokenAuthenticator } from '../ai-gateway/auth/InvocationTokenAuthenticator';
import { AiConnectionsInvocationKeyIssuer } from '../ai-gateway/auth/AiConnectionsInvocationKeyIssuer';
import { AesInvocationTokenCodec } from '../ai-gateway/auth/InvocationTokenCodec';
import { GatewayApiKeyAuthenticator } from '../ai-gateway/auth/GatewayApiKeyAuthenticator';
import { AesGatewayKeyLocatorCodec } from '../ai-gateway/auth/GatewayKeyLocatorCodec';
import { PodGatewayAccessKeyRepository } from '../ai-gateway/auth/PodGatewayAccessKeyRepository';
import { OwnerPodAccess } from '../ai-gateway/pod/OwnerPodAccess';
import { resolveHostedPodRoute } from '../ai-gateway/pod/HostedPodRoute';
import { getTaskCredentialDatabase, resolveTaskCredentialDatabaseUrl } from '../tasks/TaskCredentialDatabase';
import { createTaskCredentialSource, TaskCredentialStore } from '../tasks/TaskCredentialStore';
import { PodInterfaceKeyRepository } from '../../identity/drizzle/PodInterfaceKeyRepository';
import { PodInterfaceKeyStore } from '../ai-gateway/pod/PodInterfaceKeyStore';
import { migratePodInterfaceKeysToTaskCredentials } from '../tasks/PodInterfaceKeyMigration';
import { AiGatewayService } from '../ai-gateway/AiGatewayService';
import { PlaintextCredentialVault } from '../ai-gateway/credentials/PlaintextCredentialVault';
import { createAiCredentialSecretDecoder } from '../ai-gateway/credentials/AiCredentialSecretDecoder';
import type { CredentialVault } from '../ai-gateway/credentials/CredentialVault';
import {
  BrowserAssistedApiKeyConnectAdapter,
  InMemoryConnectAttemptStore,
  DeviceCodeConnectAdapter,
  AuthorizationCodeConnectAdapter,
  PodConnectedCredentialRepository,
  ProviderConnectService,
} from '../ai-gateway/connect';
import { LoopbackAuthorizationCallbackReceiver } from '../ai-gateway/connect/LoopbackAuthorizationCallbackReceiver';
import { FileSessionImportAdapter } from '../ai-gateway/connect/FileSessionImportAdapter';
import { OPENAI_CODEX_SESSION_IMPORT_PROFILE, KIMI_CODE_SESSION_IMPORT_PROFILE } from '../ai-gateway/connect/SessionImportProfiles';
import { createProviderOAuthIntegrations, createBrowserOAuthIntegrations } from '../ai-gateway/connect/ProviderAuthorizationProfiles';
import {
  createDefaultProviderRegistry as createDefaultGatewayProviderRegistry,
  providerProductsForDeployment,
} from '../ai-gateway/providers/ProviderRegistry';
import { syncProviderRegistryFromModelsDev } from '../ai-gateway/providers/ModelsDevCatalog';
import { ProviderRuntimeRegistry } from '../ai-gateway/providers/ProviderRuntimeRegistry';
import { createProviderModelDiscoveryAdapters } from '../ai-gateway/models/ProviderModelDiscoveryAdapters';
import { PodModelSelectionRepository } from '../ai-gateway/models/PodModelSelectionRepository';
import { ProviderModelSelectionService } from '../ai-gateway/models/ProviderModelSelectionService';
import { ModelRouter } from '../ai-gateway/routing/ModelRouter';
import {
  CloudGatewayModelsClient,
  resolveCloudModelsGatewayOrigin,
} from '../ai-gateway/CloudGatewayModelsClient';
import { InMemorySessionAffinityStore } from '../ai-gateway/routing/InMemorySessionAffinityStore';
import { RedisSessionAffinityStore } from '../ai-gateway/routing/RedisSessionAffinityStore';
import {
  AnthropicQuotaAdapter,
  BailianQuotaAdapter,
  ClaudeSubscriptionQuotaAdapter,
  CodexSubscriptionQuotaAdapter,
  DeepSeekQuotaAdapter,
  KimiQuotaAdapter,
  KimiCodeSubscriptionQuotaAdapter,
  OpenAiQuotaAdapter,
  PodQuotaSnapshotRepository,
  ProviderQuotaService,
  UnsupportedQuotaAdapter,
} from '../ai-gateway/quota';
import {
  AnthropicModelsAdapter,
  CodexSubscriptionModelsAdapter,
  createGatewayEmbeddingModelCatalog,
  OpenAiCompatibleModelsAdapter,
  ProviderCustomModelsService,
  ProviderModelsService,
} from '../ai-gateway/models';
import { AuthMiddleware } from '../middleware/AuthMiddleware';
import { VercelChatService } from '../service/VercelChatService';
import { discoverSystemProviderProxy, ProviderHttpTransport } from '../service/provider-http-transport';
import { VectorService } from '../service/VectorService';
import { RdfStorageStatsService } from '../service/RdfStorageStatsService';
import { RdfSearchReconciliationRepository } from '../../search/RdfSearchReconciliationRepository';
import { RdfSearchReconciliationWorker } from '../service/RdfSearchReconciliationWorker';
import { ApiServer } from '../ApiServer';
import { ChatKitService, PodChatKitStore, VercelAiProvider } from '../chatkit';
import { PodMatrixStore } from '../matrix';
import { ClientReconcilerCoordinator, ServerGroupReconcilerService } from '../reconciler';
import { InngestRunExecutionBackend } from '../runs/InngestRunExecutionBackend';
import { createPodAgentProfileResolver } from '../runs/AgentProfileResolver';
import { PiAgentRuntimeDriver } from '../runs/PiAgentRuntimeDriver';
import { RunAuthContextRegistry } from '../runs/RunAuthContextRegistry';
import { SuperAgentHost } from '../runs/SuperAgentHost';
import { StaleRunWatchdog } from '../runs/StaleRunWatchdog';
import {
  InngestTaskScheduler,
  TaskAuthBindingKind,
  TaskAuthBindingService,
  TaskAuthBindingStatus,
  TaskService,
} from '../tasks';
import { createEmbeddingModelPolicy, EmbeddingServiceImpl, ProviderRegistryImpl } from '../../ai/service';
import { createApiRdfEngine, createApiRdfSearchIndexingService, createApiRunContextRetriever } from './rdf';
import {
  getEdgeNodeCertificateCapabilityBridge,
  resolveEdgeNodeCertificateCapabilityBridgeId,
} from '../../edge/EdgeNodeCertificateCapabilityBridge';

function resolveCssServiceBaseUrl(): string {
  return `http://127.0.0.1:${process.env.CSS_PORT ?? '3000'}/`;
}

function resolveHostedPodCssBaseUrl(config: ApiContainerCradle['config']): string | undefined {
  const gatewayPort = process.env.XPOD_MAIN_PORT?.trim();
  if (gatewayPort) {
    return `http://127.0.0.1:${gatewayPort}/`;
  }
  // Socket transport binds no gateway port. Its canonical origin is the one the runtime maps
  // onto the owned gateway socket, so internal WebID/JWKS reads resolve through that origin
  // instead of a foreign loopback port.
  return config.solidBaseUrl;
}

function resolveAiConnectionsCanonicalOrigin(config: ApiContainerCradle['config']): string {
  return config.publicUrl
    ?? process.env.XPOD_PUBLIC_URL
    ?? process.env.CSS_BASE_URL
    ?? `http://${config.host === '0.0.0.0' ? '127.0.0.1' : config.host}:${config.port}`;
}

function aiConnectionsV1Url(origin: string): string {
  return new URL('/v1', origin.endsWith('/') ? origin : `${origin}/`).toString().replace(/\/$/u, '');
}

/** The canonical identity realm: token audience/issuer and the two authenticators use this. */
function resolveAiConnectionsBaseUrl(config: ApiContainerCradle['config']): string {
  return aiConnectionsV1Url(resolveAiConnectionsCanonicalOrigin(config));
}

function credentialVaultForConfig(config: ApiContainerCradle['config']): CredentialVault {
  return new PlaintextCredentialVault({
    legacyVault: config.secretCellCredentialVaultFactory?.(),
  });
}

function resolveAiConnectionsRuntimeBaseUrl(config: ApiContainerCradle['config']): string {
  // Runtime inference must reach the Gateway even when the canonical public route is absent.
  // Socket mode keeps the canonical origin registered on the owned Gateway socket.
  const internalBaseUrl = resolveHostedPodCssBaseUrl(config);
  return internalBaseUrl
    ? new URL('/v1', internalBaseUrl).toString().replace(/\/$/u, '')
    : resolveAiConnectionsBaseUrl(config);
}

function resolveAiConnectionsAudience(config: ApiContainerCradle['config']): string {
  return new URL(resolveAiConnectionsBaseUrl(config)).origin;
}

function resolveGatewayLocatorSecret(config: ApiContainerCradle['config']): string {
  if (config.gatewayLocatorSecret?.trim()) {
    return config.gatewayLocatorSecret;
  }
  return resolvePersistentGatewayLocatorSecret({
    databaseUrl: config.databaseUrl,
    edition: config.edition,
  });
}

function podBaseUrlResolver(cradle: ApiContainerCradle, selection: 'first' | 'unique' = 'first') {
  return async (webId: string): Promise<string | undefined> => {
    const pods = selection === 'unique'
      ? await cradle.podLookupRepo?.findAllByWebId(webId) ?? []
      : [await cradle.podLookupRepo?.findByWebId(webId)];
    const roots = pods.flatMap(pod => {
      const root = pod?.storageUrl ?? pod?.baseUrl;
      return root ? [root] : [];
    });
    if (selection === 'first') return roots[0];
    const normalized = new Set(roots.map(root => {
      const url = new URL(root);
      if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
        throw new Error('Invalid Pod storage binding');
      }
      return url.href.replace(/\/+$/u, '');
    }));
    if (normalized.size > 1) throw new Error('Authoritative Pod storage binding ambiguous');
    return normalized.values().next().value;
  };
}

/**
 * 注册共享服务到容器
 */
export function registerCommonServices(
  container: AwilixContainer<ApiContainerCradle>,
): void {
  container.register({
    // 数据库
    db: asFunction(({ config }: ApiContainerCradle) => {
      return getIdentityDatabase(config.databaseUrl);
    }).singleton(),

    edgeNodeCertificateCapabilityBridge: asFunction(({ config }: ApiContainerCradle) => {
      const bridgeId = resolveEdgeNodeCertificateCapabilityBridgeId({
        nodeId: config.nodeId,
        baseUrl: config.solidBaseUrl ?? config.publicUrl,
      });
      return bridgeId ? getEdgeNodeCertificateCapabilityBridge(bridgeId) : undefined;
    }).singleton(),

    // 仓库
    nodeRepo: asFunction(({ db, config }: ApiContainerCradle) => {
      return new EdgeNodeRepository(db, {
        ensureClusterTables: config.edition === 'cloud',
      });
    }).singleton(),

    accountRoleRepo: asFunction(({ db }: ApiContainerCradle) => {
      return new AccountRoleRepository(db);
    }).singleton(),

    // 认证
    serviceTokenRepo: asFunction(({ db, config }: ApiContainerCradle) => {
      if (config.edition === 'cloud') {
        return new ServiceTokenRepository(db);
      }

      return new LocalSetupServiceTokenRepository({
        token: config.serviceToken,
        serviceType: 'local',
        serviceId: config.nodeId ?? 'local-1',
        scopes: ['quota:write', 'usage:read', 'account:manage', 'network:read', 'network:write'],
      });
    }).singleton(),

    legacyPodKeyMigration: asFunction(({ config, db, taskCredentialStore }: ApiContainerCradle) => {
      const issuer = config.solidBaseUrl ?? config.publicUrl;
      if (!taskCredentialStore || !issuer) {
        return undefined;
      }
      return async() => await migratePodInterfaceKeysToTaskCredentials({
        keys: new PodInterfaceKeyStore({
          repository: new PodInterfaceKeyRepository(db),
          vault: credentialVaultForConfig(config),
        }),
        taskCredentials: taskCredentialStore,
        issuer,
      });
    }).singleton(),

    taskCredentialStore: asFunction(({ config }: ApiContainerCradle) => {
      // No root key means no encrypted store: a credential that cannot be sealed is not kept.
      const vault = config.secretCellVaultFactory?.();
      if (!vault) {
        return undefined;
      }
      const url = resolveTaskCredentialDatabaseUrl({
        identityDatabaseUrl: config.databaseUrl,
        configuredUrl: config.taskDatabaseUrl,
      });
      return new TaskCredentialStore({ database: getTaskCredentialDatabase(url), vault });
    }).singleton(),

    solidSessions: asFunction(({ config }: ApiContainerCradle) => {
      return new SolidSessionFactory({
        tokenEndpoint: config.cssTokenEndpoint,
        // Managed Local's Pod origin differs from the issuer of its client credentials.
        publicBaseUrl: config.oidcIssuer ?? config.solidBaseUrl,
      });
    }).singleton(),

    ownerPodAccess: asFunction(({ config, solidSessions, taskCredentialStore }: ApiContainerCradle) => {
      // Background work uses the owner's task-layer grant; a request uses the credential its
      // caller brought. Nothing is read from a deployment-held key any more.
      const issuer = config.solidBaseUrl ?? config.publicUrl;
      return new OwnerPodAccess({
        sessions: solidSessions,
        ...(taskCredentialStore && issuer
          ? { taskCredentials: createTaskCredentialSource({ store: taskCredentialStore, issuer }) }
          : {}),
        route: resolveHostedPodRoute({
          canonicalBaseUrl: config.solidBaseUrl,
          // API_HOST is the address the runtime bound its services to; XPOD_MAIN_PORT is the
          // Gateway's. Both are read here, while the runtime still has its environment applied.
          gatewayHost: process.env.API_HOST,
          gatewayPort: process.env.XPOD_MAIN_PORT,
        }),
      });
    }).singleton(),

    invocationTokenCodec: asFunction(() => {
      // Invocation tokens are short-lived and process-local: a fresh random
      // secret per process is sufficient for browser-session invocation.
      return new AesInvocationTokenCodec({
        active: {
          kid: 'active',
          secret: randomBytes(32).toString('hex'),
        },
      });
    }).singleton(),

    gatewayAccessKeyRepository: asFunction((cradle: ApiContainerCradle) => {
      const { config, ownerPodAccess } = cradle;
      return new PodGatewayAccessKeyRepository({
        locatorCodec: new AesGatewayKeyLocatorCodec({
          active: {
            kid: config.gatewayLocatorKeyId ?? 'active',
            secret: resolveGatewayLocatorSecret(config),
          },
          previous: config.gatewayPreviousLocatorSecrets,
        }),
        podAccess: ownerPodAccess,
        podBaseUrlResolver: podBaseUrlResolver(cradle),
      });
    }).singleton(),

    aiConnectionInvocationKeyIssuer: asFunction((cradle: ApiContainerCradle) => {
      const { config } = cradle;
      return new AiConnectionsInvocationKeyIssuer({
        codec: cradle.invocationTokenCodec!,
        deployment: config.edition,
        baseUrl: resolveAiConnectionsBaseUrl(config),
        audience: resolveAiConnectionsAudience(config),
        issuer: resolveAiConnectionsAudience(config),
        // The task runtime reaches the Gateway through this key, so it must name the owner's
        // active model; otherwise the runner asks the Gateway for a placeholder it cannot route.
        resolveModel: async ({ auth }) => {
          const models = await cradle.aiGatewayService?.listModels(auth);
          return models?.find((model) => typeof model.id === 'string' && model.id.trim().length > 0)?.id;
        },
      });
    }).singleton(),

    providerConnectService: asFunction((cradle: ApiContainerCradle) => {
      const { config } = cradle;
      const credentialRepository = new PodConnectedCredentialRepository({
        podAccess: cradle.ownerPodAccess,
        podBaseUrlResolver: podBaseUrlResolver(cradle),
      });
      const vault = credentialVaultForConfig(config);
      // AI Gateway Connect has no on/off switch: installing ai-connections
      // means Connect is available. Connect attempts are short-lived in-memory
      // state, so a process-random signing secret is sufficient by default.
      const signingSecret = config.aiGatewayConnectSigningSecret ?? randomBytes(32).toString('hex');
      const attempts = new InMemoryConnectAttemptStore();
      const registry = createDefaultGatewayProviderRegistry({
        products: providerProductsForDeployment(config.edition),
      });
      const adapterOptions = {
        attempts, credentialRepository, vault, deployment: config.edition, signingSecret,
        // Connect owns its official endpoints, form bodies and timeout signal;
        // the shared transport owns proxy routing, target validation and cleanup.
        fetch: (input: RequestInfo | URL, init?: RequestInit) => {
          if (typeof input !== 'string' && !(input instanceof URL)) {
            throw new TypeError('Connect transport requires an endpoint URL');
          }
          return cradle.providerHttpTransport.request({
            url: input.toString(),
            method: init?.method,
            headers: init?.headers,
            body: init?.body,
            signal: init?.signal ?? undefined,
            redirect: 'error',
          });
        },
      };
      const callbackReceiver = new LoopbackAuthorizationCallbackReceiver();
      const adapters = [
        ...registry.listProviders()
          .filter((provider) => provider.connect?.mode === 'browserAssistedApiKey')
          .map((provider) => new BrowserAssistedApiKeyConnectAdapter({
            ...adapterOptions,
            provider: provider.id,
            consoleUrl: (input) => {
              const offerings = registry.requireProduct(provider.id).offerings;
              const offeringId = input.offeringId
                ?? (offerings.find((offering) => offering.kind === 'api-platform') ?? offerings[0]).id;
              return registry.requireOffering(provider.id, offeringId).consoleUrl;
            },
          })),
        ...(config.edition === 'local' ? createBrowserOAuthIntegrations().map((integration) => new AuthorizationCodeConnectAdapter({
          ...adapterOptions, integration, callbackReceiver,
        })) : []),
        ...createProviderOAuthIntegrations().map((integration) => new DeviceCodeConnectAdapter({
          ...adapterOptions,
          integration,
        })),
      ];
      return new ProviderConnectService({
        registry,
        adapters,
        localSessionImporters: config.edition === 'local'
          ? [OPENAI_CODEX_SESSION_IMPORT_PROFILE, KIMI_CODE_SESSION_IMPORT_PROFILE]
            .map((profile) => new FileSessionImportAdapter({ profile }))
          : [],
        credentialRepository,
        vault,
      });
    }).singleton(),

    gatewayProviderRegistry: asFunction(({ config }: ApiContainerCradle) => {
      const registry = createDefaultGatewayProviderRegistry({
        products: providerProductsForDeployment(config.edition),
      });
      const openAiBaseUrl = config.aiGatewayProviderBaseUrls?.openai;
      if (openAiBaseUrl) {
        registry.register({
          ...registry.requireProvider('openai'),
          defaultBaseUrl: openAiBaseUrl,
          safeBaseUrls: [openAiBaseUrl],
        });
      }
      void syncProviderRegistryFromModelsDev(registry, { url: config.aiGatewayModelsDevUrl })
        .catch((error: unknown) => {
          getLoggerFor('GatewayProviderRegistry').warn(`models.dev sync failed: ${(error as Error).message}`);
        });
      return registry;
    }).singleton(),

    providerHttpTransport: asFunction(({ config }: ApiContainerCradle) => new ProviderHttpTransport({
      // The hermetic acceptance stack may allow only its own exact loopback origin.
      allowedPrivateOrigins: process.env.XPOD_ACCEPTANCE_PROVIDER_ORIGIN
        ? [process.env.XPOD_ACCEPTANCE_PROVIDER_ORIGIN]
        : [],
      systemProxy: config.edition === 'local' ? discoverSystemProviderProxy() : undefined,
    })).singleton(),

    gatewayCredentialStore: asFunction((cradle: ApiContainerCradle) => {
      const { ownerPodAccess } = cradle;
      return new PodConnectedCredentialRepository({
        podAccess: ownerPodAccess,
        podBaseUrlResolver: podBaseUrlResolver(cradle),
      });
    }).singleton(),

    podModelSelectionRepository: asFunction((cradle: ApiContainerCradle) => {
      const { ownerPodAccess } = cradle;
      return new PodModelSelectionRepository({
        podAccess: ownerPodAccess,
        podBaseUrlResolver: podBaseUrlResolver(cradle),
      });
    }).singleton(),

    providerModelSelectionService: asFunction((cradle: ApiContainerCradle) => {
      const {
      config,
      gatewayProviderRegistry,
      ownerPodAccess,
      podModelSelectionRepository,
      providerModelsService,
      } = cradle;
      return new ProviderModelSelectionService({
        credentialRepository: new PodConnectedCredentialRepository({
          podAccess: ownerPodAccess,
          podBaseUrlResolver: podBaseUrlResolver(cradle),
        }),
        selectionRepository: podModelSelectionRepository,
        providerRegistry: gatewayProviderRegistry,
        discoveryRegistry: createProviderModelDiscoveryAdapters({ registry: gatewayProviderRegistry }),
        modelsService: providerModelsService,
        credentialVault: credentialVaultForConfig(config),
        embeddingModelPolicy: cradle.embeddingModelPolicy,
      });
    }).singleton(),

    gatewayRuntimeRegistry: asFunction(({ config, gatewayProviderRegistry, providerHttpTransport }: ApiContainerCradle) => {
      return new ProviderRuntimeRegistry({
        registry: gatewayProviderRegistry,
        transport: providerHttpTransport,
        // A user-owned endpoint is a Local capability; Cloud uses the catalog's.
        allowCredentialBaseUrl: config.edition === 'local',
      });
    }).singleton(),

    gatewaySessionAffinityStore: asFunction(({ config }: ApiContainerCradle) => {
      // Session affinity secrets are process-local by default: a fresh random
      // secret per process is safe, it just does not survive restarts or
      // coordinate across replicas.
      const secret = randomBytes(32).toString('hex');
      if (config.redisUrl) {
        return new RedisSessionAffinityStore({
          client: config.redisUrl,
          secret,
        });
      }
      return new InMemorySessionAffinityStore({ secret });
    }).singleton(),

    aiGatewayService: asFunction((cradle: ApiContainerCradle) => {
      const { config } = cradle;
      const gatewayProviderRegistry = cradle.gatewayProviderRegistry;
      const gatewayCredentialStore = cradle.gatewayCredentialStore;
      const gatewayRuntimeRegistry = cradle.gatewayRuntimeRegistry;
      const gatewaySessionAffinityStore = cradle.gatewaySessionAffinityStore;
      const usageRepository = new UsageRepository(cradle.db);
      const router = new ModelRouter({
        registry: gatewayProviderRegistry,
        affinityStore: gatewaySessionAffinityStore,
        credentials: gatewayCredentialStore.listCredentials.bind(gatewayCredentialStore),
        embeddingModelPolicy: cradle.embeddingModelPolicy,
      });
      const cloudGatewayOrigin = resolveCloudModelsGatewayOrigin({
        edition: config.edition,
        oidcIssuer: config.oidcIssuer,
        solidBaseUrl: config.solidBaseUrl,
        publicUrl: config.publicUrl,
      });
      return new AiGatewayService({
        deployment: config.edition,
        registry: gatewayProviderRegistry,
        router,
        credentials: gatewayCredentialStore,
        runtimes: gatewayRuntimeRegistry,
        vault: credentialVaultForConfig(config),
        cloudModels: cloudGatewayOrigin
          ? new CloudGatewayModelsClient({ cloudGatewayOrigin })
          : undefined,
        usageRecorder: async ({ webId, apiKeyId, totalTokens }) => {
          const pod = await cradle.podLookupRepo?.findByWebId(webId);
          if (!pod) {
            return;
          }
          if (apiKeyId) {
            await usageRepository.incrementApiKeyTokenUsage(pod.accountId, pod.podId, apiKeyId, totalTokens);
            return;
          }
          await usageRepository.incrementTokenUsage(pod.accountId, pod.podId, totalTokens);
        },
      });
    }).singleton(),

    providerQuotaService: asFunction((cradle: ApiContainerCradle) => {
      const { config } = cradle;
      const podAccess = cradle.ownerPodAccess;
      return new ProviderQuotaService({
        repository: new PodQuotaSnapshotRepository({
          podAccess,
          podBaseUrlResolver: podBaseUrlResolver(cradle),
        }),
        credentialRepository: new PodConnectedCredentialRepository({
          podAccess,
          podBaseUrlResolver: podBaseUrlResolver(cradle),
        }),
        vault: credentialVaultForConfig(config),
        providerRegistry: cradle.gatewayProviderRegistry,
        adapters: [
          new UnsupportedQuotaAdapter(),
          new CodexSubscriptionQuotaAdapter({ transport: cradle.providerHttpTransport }),
          new OpenAiQuotaAdapter(),
          new ClaudeSubscriptionQuotaAdapter({ transport: cradle.providerHttpTransport }),
          new AnthropicQuotaAdapter(),
          new KimiCodeSubscriptionQuotaAdapter({ transport: cradle.providerHttpTransport }),
          new KimiQuotaAdapter({ transport: cradle.providerHttpTransport }),
          new BailianQuotaAdapter(),
          new DeepSeekQuotaAdapter({ transport: cradle.providerHttpTransport }),
        ],
      });
    }).singleton(),

    providerModelsService: asFunction((cradle: ApiContainerCradle) => {
      const { config } = cradle;
      const podAccess = cradle.ownerPodAccess;
      const registry = cradle.gatewayProviderRegistry;
      const safeBaseUrls = (provider: string): string[] => [
        ...registry.requireProvider(provider).safeBaseUrls,
        ...(registry.getProduct(provider)?.offerings.flatMap((offering) =>
          offering.endpoints.map((endpoint) => endpoint.baseUrl)) ?? []),
      ];
      return new ProviderModelsService({
        credentialRepository: new PodConnectedCredentialRepository({
          podAccess,
          podBaseUrlResolver: podBaseUrlResolver(cradle),
        }),
        vault: credentialVaultForConfig(config),
        providerRegistry: registry,
        adapters: [
          new CodexSubscriptionModelsAdapter({ transport: cradle.providerHttpTransport }),
          new OpenAiCompatibleModelsAdapter({
            protocol: 'openai-models',
            registry,
            transport: cradle.providerHttpTransport,
          }),
          new OpenAiCompatibleModelsAdapter({
            provider: 'openai',
            defaultBaseUrl: 'https://api.openai.com/v1',
            safeBaseUrls: safeBaseUrls('openai'),
            product: registry.requireProduct('openai'),
            transport: cradle.providerHttpTransport,
          }),
          new AnthropicModelsAdapter({
            safeBaseUrls: safeBaseUrls('anthropic'),
            product: registry.requireProduct('anthropic'),
            transport: cradle.providerHttpTransport,
          }),
          new OpenAiCompatibleModelsAdapter({
            provider: 'kimi',
            defaultBaseUrl: 'https://api.moonshot.ai/v1',
            safeBaseUrls: safeBaseUrls('kimi'),
            product: registry.requireProduct('kimi'),
            transport: cradle.providerHttpTransport,
          }),
          new OpenAiCompatibleModelsAdapter({
            provider: 'bailian',
            defaultBaseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
            safeBaseUrls: safeBaseUrls('bailian'),
            product: registry.requireProduct('bailian'),
            transport: cradle.providerHttpTransport,
          }),
          new OpenAiCompatibleModelsAdapter({
            provider: 'deepseek',
            defaultBaseUrl: 'https://api.deepseek.com/v1',
            safeBaseUrls: safeBaseUrls('deepseek'),
            product: registry.requireProduct('deepseek'),
            transport: cradle.providerHttpTransport,
          }),
          new OpenAiCompatibleModelsAdapter({
            provider: 'zhipu',
            defaultBaseUrl: 'https://open.bigmodel.cn/api/paas/v4',
            safeBaseUrls: safeBaseUrls('zhipu'),
            product: registry.requireProduct('zhipu'),
            transport: cradle.providerHttpTransport,
          }),
          new OpenAiCompatibleModelsAdapter({
            provider: 'ollama',
            defaultBaseUrl: 'http://localhost:11434/v1',
            safeBaseUrls: safeBaseUrls('ollama'),
            product: registry.requireProduct('ollama'),
            transport: cradle.providerHttpTransport,
          }),
        ],
      });
    }).singleton(),

    providerCustomModelsService: asFunction((cradle: ApiContainerCradle) => {
      return new ProviderCustomModelsService({
        credentialRepository: new PodConnectedCredentialRepository({
          podAccess: cradle.ownerPodAccess,
          podBaseUrlResolver: podBaseUrlResolver(cradle),
        }),
        embeddingModelPolicy: cradle.embeddingModelPolicy,
        registry: cradle.gatewayProviderRegistry,
      });
    }).singleton(),

    authenticator: asFunction(({
      nodeRepo,
      serviceTokenRepo,
      invocationTokenCodec,
      gatewayAccessKeyRepository,
      solidSessions,
      config,
    }: ApiContainerCradle) => {
      const solidAuthenticator = new SolidTokenAuthenticator({
        resolveAccountId: async (webId) => webId,
        publicBaseUrl: config.solidBaseUrl,
        // Token discovery is a public OIDC concern. WebID/JWKS verification is
        // an internal service call and must not hairpin through public ingress.
        internalBaseUrl: resolveHostedPodCssBaseUrl(config),
      });

      const clientCredAuthenticator = new ClientCredentialsAuthenticator({
        sessions: solidSessions,
      });

      const nodeTokenAuthenticator = new NodeTokenAuthenticator({
        repository: nodeRepo,
      });

      const serviceTokenAuthenticator = new ServiceTokenAuthenticator({
        repository: serviceTokenRepo,
      });

      const clientConfigurationInvocationAuthenticator = invocationTokenCodec
        ? new InvocationTokenAuthenticator({
          codec: invocationTokenCodec,
          deployment: config.edition,
          audience: resolveAiConnectionsAudience(config),
        })
        : undefined;

      const gatewayApiKeyAuthenticator = new GatewayApiKeyAuthenticator({
        repository: gatewayAccessKeyRepository,
        deployment: config.edition,
        invocationTokenCodec,
        invocationTokenAudience: resolveAiConnectionsAudience(config),
      });

      return new MultiAuthenticator({
        // Client-configuration invocation tokens share the invocation prefix with
        // inference tokens, so route-scoped authentication must run before the
        // generic client-credentials authenticator claims the bearer.
        // Order: Solid DPoP → Service Token → Node Token →
        // Client Configuration Invocation → Gateway API Key → Client Credentials.
        // Agent execution is scoped by ChatKit thread/workspace and Run state, not standalone Agent JWTs.
        authenticators: [
          solidAuthenticator,
          serviceTokenAuthenticator,
          nodeTokenAuthenticator,
          ...(clientConfigurationInvocationAuthenticator ? [clientConfigurationInvocationAuthenticator] : []),
          gatewayApiKeyAuthenticator,
          clientCredAuthenticator,
        ],
      });
    }).singleton(),

    authMiddleware: asFunction(({ authenticator }: ApiContainerCradle) => {
      return new AuthMiddleware({ authenticator });
    }).singleton(),

    // Reconciler / Wake 运行态协调
    serverGroupReconcilerService: asFunction(({ config }: ApiContainerCradle) => {
      return new ServerGroupReconcilerService({
        redisUrl: config.redisUrl,
      });
    }).singleton(),

    // ChatKit 存储与服务
    chatKitStore: asFunction((cradle: ApiContainerCradle) => {
      const { config, ownerPodAccess, serverGroupReconcilerService } = cradle;
      return new PodChatKitStore({
        podAccess: ownerPodAccess,
        podBaseUrlResolver: podBaseUrlResolver(cradle, 'unique'),
        serverGroupReconcilerService,
        deployment: config.edition,
        credentialSecretDecoder: createAiCredentialSecretDecoder({
          vault: credentialVaultForConfig(config),
        }),
      });
    }).singleton(),

    clientReconcilerCoordinator: asFunction(({ config }: ApiContainerCradle) => {
      return new ClientReconcilerCoordinator({
        redisUrl: config.redisUrl,
      });
    }).singleton(),

    matrixStore: asFunction(({ db, ownerPodAccess, serverGroupReconcilerService }: ApiContainerCradle) => {
      return new PodMatrixStore({
        serverGroupReconcilerService,
        podAccess: ownerPodAccess,
        journal: new SqlMatrixEventJournal(db),
        serverName: (() => {
          try {
            return new URL(process.env.CSS_BASE_URL ?? '').host || undefined;
          } catch {
            return undefined;
          }
        })(),
      });
    }).singleton(),

    chatKitAiProvider: asFunction(({ chatKitStore, aiGatewayService }: ApiContainerCradle) => {
      return new VercelAiProvider({ store: chatKitStore, aiGatewayService });
    }).singleton(),

    runAuthContextRegistry: asFunction(() => {
      return new RunAuthContextRegistry();
    }).singleton(),

    taskAuthBindingService: asFunction(({ chatKitStore, taskCredentialStore, config }: ApiContainerCradle) => {
      const issuer = config.solidBaseUrl ?? config.publicUrl;
      return new TaskAuthBindingService({
        repository: chatKitStore,
        // Unattended runs take their credential from the task layer; the Pod-stored credential
        // stays the fallback until every binding names a grant.
        ...(taskCredentialStore && issuer
          ? { taskCredentials: createTaskCredentialSource({ store: taskCredentialStore, issuer }) }
          : {}),
      });
    }).singleton(),

    rdfEngine: asFunction(({ config }: ApiContainerCradle) => {
      return createApiRdfEngine(config);
    }).singleton(),

    runContextRetriever: asFunction((cradle: ApiContainerCradle) => {
      const { rdfEngine, chatKitStore, embeddingService, ownerPodAccess } = cradle;
      return createApiRunContextRetriever(rdfEngine, { chatKitStore, embeddingService,
        podAccess: ownerPodAccess, podBaseUrlResolver: podBaseUrlResolver(cradle) });
    }).singleton(),

    rdfSearchIndexingService: asFunction(({ rdfEngine, chatKitStore, embeddingService }: ApiContainerCradle) => {
      return createApiRdfSearchIndexingService(rdfEngine, { chatKitStore, embeddingService });
    }).singleton(),

    rdfSearchReconciliationRepository: asFunction(({ db }: ApiContainerCradle) => {
      return new RdfSearchReconciliationRepository(db);
    }).singleton(),

    rdfSearchReconciliationWorker: asFunction(({
      rdfSearchReconciliationRepository,
      rdfSearchIndexingService,
      runAuthContextRegistry,
      chatKitStore,
      rdfEngine,
    }: ApiContainerCradle) => {
      const logger = getLoggerFor('RdfSearchReconciliationWorker');
      return new RdfSearchReconciliationWorker({
        repository: rdfSearchReconciliationRepository,
        indexingService: rdfSearchIndexingService,
        contextRegistry: runAuthContextRegistry,
        store: chatKitStore,
        rdfEngine,
        onError: (error, input) => {
          logger.error(`Failed RDF search ${input.phase} for ${input.sourceUri ?? input.sourceKey ?? 'unknown source'}: ${error}`);
        },
      });
    }).singleton(),

    rdfStorageStatsService: asFunction(({ config, rdfEngine }: ApiContainerCradle) => {
      return new RdfStorageStatsService({
        edition: config.edition,
        sparqlEndpoint: config.sparqlEndpoint,
        rdfEngine,
      });
    }).singleton(),

    agentProfileResolver: asFunction((cradle: ApiContainerCradle) => {
      return createPodAgentProfileResolver({
        podAccess: cradle.ownerPodAccess,
        podBaseUrlResolver: podBaseUrlResolver(cradle, 'unique'),
      });
    }).singleton(),

    superAgentHost: asFunction((cradle: ApiContainerCradle) => {
      const {
        config,
        chatKitStore,
        taskAuthBindingService,
        taskCredentialStore,
        runAuthContextRegistry,
      } = cradle;
      const issuer = config.solidBaseUrl ?? config.publicUrl;
      const taskCredentials = taskCredentialStore && issuer
        ? createTaskCredentialSource({ store: taskCredentialStore, issuer })
        : undefined;
      return new SuperAgentHost({
        store: chatKitStore,
        getTaskService: () => cradle.taskService,
        resolveRunContext: async (bindingId, context) => taskAuthBindingService.resolveRunContext(bindingId, context),
        resolveAuthBinding: async ({ context }) => {
          if (!taskCredentials) {
            return undefined;
          }
          const auth = context.auth as { type?: unknown; webId?: unknown } | undefined;
          const webId = auth?.type === 'solid' && typeof auth.webId === 'string' ? auth.webId : undefined;
          if (!webId) {
            return undefined;
          }
          const active = await taskCredentials.activeFor(webId);
          if (!active) {
            return undefined;
          }
          return {
            id: active.credentialRef,
            kind: TaskAuthBindingKind.SOLID_CLIENT_CREDENTIALS,
            webId,
            clientId: active.clientId,
            status: TaskAuthBindingStatus.ACTIVE,
            createdAt: Math.floor(Date.now() / 1000),
          };
        },
        contextRecorder: (context) => runAuthContextRegistry.remember(context),
        emitRunCancel: async (runId) => cradle.runExecutionBackend.emitRunCancel(runId),
      });
    }).singleton(),

    runExecutionBackend: asFunction((cradle: ApiContainerCradle) => {
      const { config, inngestRuntimeConfig, chatKitStore, taskAuthBindingService, runAuthContextRegistry, runContextRetriever, rdfSearchIndexingService, rdfSearchReconciliationRepository, aiConnectionInvocationKeyIssuer, ownerPodAccess, superAgentHost } = cradle;
      return new InngestRunExecutionBackend({
        baseUrl: inngestRuntimeConfig?.baseUrl,
        eventKey: inngestRuntimeConfig?.eventKey,
        signingKey: inngestRuntimeConfig?.signingKey,
        // Signature protocol follows the executor that actually started
        // (`EmbeddedInngestRuntimeConfig.mode`): the spawned `inngest dev`
        // executor never signs its callbacks, a managed Inngest server does.
        // This is independent of whether delivery is durable; deriving it from
        // durableDelivery made a durable spawned executor reject every callback
        // with 401 and stall Task Runs in queued.
        isDev: inngestRuntimeConfig?.enabled ? inngestRuntimeConfig.mode === 'spawn' : true,
        durableDelivery: inngestRuntimeConfig?.durableDelivery ?? false,
        store: chatKitStore,
        contextRetriever: runContextRetriever,
        aiConnectionInvocationKeyIssuer,
        onRunFinished: async (event, context) => {
          await superAgentHost.handleRunFinished(event, context);
        },
        contextRecorder: (context) => runAuthContextRegistry.remember(context),
        contextResolver: async (data) => resolveTaskBoundRunContext(data, {
          runAuthContextRegistry,
          taskAuthBindingService,
        }),
        runtimeDriver: new PiAgentRuntimeDriver({
          podWorkspaceMapping: config.solidBaseUrl && config.solidRootFilePath
            ? { baseUrl: config.solidBaseUrl, rootFilePath: config.solidRootFilePath }
            : undefined,
          podAccess: ownerPodAccess,
          podBaseUrlResolver: podBaseUrlResolver(cradle),
          gatewayTransport: {
            canonicalBaseUrl: resolveAiConnectionsBaseUrl(config),
            baseUrl: resolveAiConnectionsRuntimeBaseUrl(config),
            socketPath: getSocketPathForOrigin(resolveAiConnectionsRuntimeBaseUrl(config)),
          },
          agentLoopIsolation: config.edition === 'cloud' ? 'sandboxed-process' : 'in-process',
          requireSandbox: config.edition === 'cloud',
          sandboxSuperAgent: true,
          rdfSearchIndexingService,
          rdfSearchReconciliationRepository,
        }),
      });
    }).singleton(),

    chatKitService: asFunction(({ chatKitStore, chatKitAiProvider, runExecutionBackend, runContextRetriever, aiConnectionInvocationKeyIssuer, agentProfileResolver }: ApiContainerCradle) => {
      return new ChatKitService({
        store: chatKitStore,
        aiProvider: chatKitAiProvider,
        enableAgentRuntime: true,
        runExecutionBackend,
        contextRetriever: runContextRetriever,
        aiConnectionInvocationKeyIssuer,
        requireAiConnectionsInvocationKeyIssuer: true,
        agentProfileResolver,
      });
    }).singleton(),

    taskService: asFunction(({ chatKitStore, runExecutionBackend, runContextRetriever, aiConnectionInvocationKeyIssuer, agentProfileResolver }: ApiContainerCradle) => {
      return new TaskService({
        store: chatKitStore,
        executionBackend: runExecutionBackend,
        contextRetriever: runContextRetriever,
        aiConnectionInvocationKeyIssuer,
        requireAiConnectionsInvocationKeyIssuer: true,
        agentProfileResolver,
      });
    }).singleton(),

    staleRunWatchdog: asFunction(({ chatKitStore, runExecutionBackend }: ApiContainerCradle) => {
      return new StaleRunWatchdog({
        store: chatKitStore,
        onRunFinished: async (event, context) => {
          await runExecutionBackend.emitRunFinished(event, context);
        },
        onRunCancel: async (runId) => {
          await runExecutionBackend.emitRunCancel(runId);
        },
      });
    }).singleton(),

    inngestTaskScheduler: asFunction(({ runExecutionBackend, taskService, taskAuthBindingService, inngestRuntimeConfig, runAuthContextRegistry, staleRunWatchdog }: ApiContainerCradle) => {
      return new InngestTaskScheduler({
        backend: runExecutionBackend,
        taskService,
        getContexts: () => runAuthContextRegistry.list(),
        recordContext: (context) => runAuthContextRegistry.remember(context),
        resolveContext: async (data) => resolveTaskBoundRunContext(data, {
          runAuthContextRegistry,
          taskAuthBindingService,
        }),
        sweepStaleRuns: (context, options) => staleRunWatchdog.sweep(context, options),
        durableDelivery: inngestRuntimeConfig?.durableDelivery ?? false,
        executeInline: true,
      });
    }).singleton(),

    providerRegistry: asFunction(() => {
      return new ProviderRegistryImpl();
    }).singleton(),

    embeddingModelPolicy: asFunction(({ config, gatewayProviderRegistry }: ApiContainerCradle) => {
      return createEmbeddingModelPolicy({
        deployment: config.edition,
        catalog: createGatewayEmbeddingModelCatalog(gatewayProviderRegistry, config.edition),
      });
    }).singleton(),

    embeddingService: asFunction(({ providerRegistry, embeddingModelPolicy }: ApiContainerCradle) => {
      return new EmbeddingServiceImpl(providerRegistry, { policy: embeddingModelPolicy });
    }).singleton(),

    vectorService: asFunction(({ chatKitStore, embeddingService }: ApiContainerCradle) => {
      return new VectorService({
        cssBaseUrl: resolveCssServiceBaseUrl(),
        store: chatKitStore,
        embeddingService,
      });
    }).singleton(),

    // 业务服务
    chatService: asFunction(({ chatKitStore, aiGatewayService }: ApiContainerCradle) => {
      return new VercelChatService(chatKitStore, { aiGatewayService });
    }).singleton(),


    // API Server
    apiServer: asFunction(({ config, authMiddleware }: ApiContainerCradle) => {
      return new ApiServer({
        port: config.port,
        host: config.host,
        socketPath: config.socketPath,
        runtimeHost: config.runtimeHost,
        authMiddleware,
        corsOrigins: config.corsOrigins,
      });
    }).singleton(),
  });
}

/**
 * Resolve execution context for background Runs and scheduled Tasks.
 *
 * When `authBindingId` is present, resolution fails closed: if the bound
 * credential was revoked, expired, or cannot be opened, this returns
 * `undefined` rather than falling back to a cached in-memory caller context.
 */
export async function resolveTaskBoundRunContext<TContext extends StoreContext = StoreContext>(
  data: { webId?: string; authBindingId?: string },
  deps: {
    runAuthContextRegistry: { resolve(input: { webId?: string }): TContext | undefined };
    taskAuthBindingService: { resolveRunContext(bindingId: string, context: TContext): Promise<TContext | undefined> };
  },
): Promise<TContext | undefined> {
  const fallback = deps.runAuthContextRegistry.resolve({ webId: data.webId });
  if (data.authBindingId) {
    if (!fallback) {
      return undefined;
    }
    return await deps.taskAuthBindingService.resolveRunContext(data.authBindingId, fallback);
  }
  return fallback;
}
