import { isSolidAuth, type AuthContext } from '../auth/AuthContext';
import { taskExecutionDevice } from '../tasks/store';
import { getSocketPathForOrigin } from '../../runtime/socket-origin-registry';
import { SqlMatrixEventJournal } from '../matrix/MatrixEventJournal';
/**
 * 共享服务注册
 *
 * cloud 和 local 模式都需要的服务
 */

import { asFunction, type AwilixContainer } from 'awilix';
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { getLoggerFor } from 'global-logger-factory';
import type { ApiContainerCradle } from './types';
import type { StoreContext } from '../chatkit/store';
import { resolveLocalStorageProviderBaseUrl } from './storage-base-url';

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
import { localExecutionProofInput } from '../ai-gateway/auth/LocalExecutionProof';
import { AesInvocationTokenCodec } from '../ai-gateway/auth/InvocationTokenCodec';
import { GatewayApiKeyAuthenticator } from '../ai-gateway/auth/GatewayApiKeyAuthenticator';
import {
  createOwnerPodBaseUrlResolver,
  normalizeVerifiedPodRoot,
  resolveOwnerPodBaseUrl,
  type PodBaseUrlResolver,
} from '../ai-gateway/pod/PodBaseUrlResolver';
import { OwnerPodAccess } from '../ai-gateway/pod/OwnerPodAccess';
import { resolveHostedPodRoute } from '../ai-gateway/pod/HostedPodRoute';
import { getTaskCredentialDatabase, resolveTaskCredentialDatabaseUrl } from '../tasks/TaskCredentialDatabase';
import { createTaskCredentialSource, createTaskExecutionGrantVerifier, TaskCredentialStore } from '../tasks/TaskCredentialStore';
import { createInstalledLocalPiExecution, localPiStorageRoot } from '../runs/createInstalledLocalPiExecution';
import { InstalledAcpDevices, nativeAcpDeviceStorageRoot } from '../runs/InstalledAcpDevices';
import { createRunModelAccessOpener } from '../runs/RunModelAccess';
import { createAcpSuperAgentControlResolver } from '../runs/SuperAgentControlContext';
import { extractAcpWorkerTaskPolicy } from '../runs/LocalAcpRunDevice';
import { bundledXpodCli } from '../runs/XpodCliShim';
import { createSystemNotificationRuntime } from '../handlers/SystemNotificationHandler';
import { InstalledTaskDevices } from '../runs/InstalledTaskDevices';
import { PodInterfaceKeyRepository } from '../../identity/drizzle/PodInterfaceKeyRepository';
import { PodInterfaceKeyStore } from '../ai-gateway/pod/PodInterfaceKeyStore';
import { migratePodInterfaceKeysToTaskCredentials } from '../tasks/PodInterfaceKeyMigration';
import { AiGatewayService } from '../ai-gateway/AiGatewayService';
import type { GatewayCredentialRenewalRequest } from '../ai-gateway/AiGatewayService';
import type { GatewayDeployment } from '../ai-gateway/auth/InvocationTokenCodec';
import { PlaintextCredentialVault } from '../ai-gateway/credentials/PlaintextCredentialVault';
import { PlatformGatewayCredentialStore, platformGatewayConfiguration, registerPlatformGatewayProvider } from '../ai-gateway/credentials/PlatformGatewayCredentialStore';
import { createAiCredentialSecretDecoder } from '../ai-gateway/credentials/AiCredentialSecretDecoder';
import type { CredentialVault } from '../ai-gateway/credentials/CredentialVault';
import { withExecutionHostCredentialLookup } from '../ai-gateway/credentials/ExecutionHostConnection';
import {
  BrowserAssistedApiKeyConnectAdapter,
  InMemoryConnectAttemptStore,
  DeviceCodeConnectAdapter,
  AuthorizationCodeConnectAdapter,
  PodConnectedCredentialRepository,
  ProviderConnectService,
} from '../ai-gateway/connect';
import { LoopbackAuthorizationCallbackReceiver } from '../ai-gateway/connect/LoopbackAuthorizationCallbackReceiver';
import { createInstalledChatGptPlan } from '../ai-gateway/connect/InstalledChatGptPlan';
import { FileSessionImportAdapter } from '../ai-gateway/connect/FileSessionImportAdapter';
import { KIMI_CODE_SESSION_IMPORT_PROFILE } from '../ai-gateway/connect/SessionImportProfiles';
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
  DeploymentBuiltinConnection,
  resolveDeploymentBuiltinConfig,
} from '../ai-gateway/builtin/DeploymentBuiltinConnection';
import {
  CloudGatewayModelsClient,
  resolveCloudModelsGatewayOrigin,
} from '../ai-gateway/CloudGatewayModelsClient';
import { InMemorySessionAffinityStore } from '../ai-gateway/routing/InMemorySessionAffinityStore';
import { RedisSessionAffinityStore } from '../ai-gateway/routing/RedisSessionAffinityStore';
import {
  AnthropicQuotaAdapter,
  BailianQuotaAdapter,
  DeclaredUsageQuotaAdapter,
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
import { ApiServer } from '../ApiServer';
import { ChatKitService } from '../chatkit/service';
import { PodChatKitStore, type PodChatKitStoreOptions } from '../chatkit/pod-store';
import { VercelAiProvider } from '../chatkit/ai-provider';
import { createMatrixStorageVerifier, PodMatrixStore, SqlMatrixRoomDirectory, SqlMatrixRoomInviteStore, type MatrixRoomInviteStore } from '../matrix';
import { ClientReconcilerCoordinator, ServerGroupReconcilerService } from '../reconciler';
import { AgentRuntimeRegistry } from '../runs/AgentRuntimeRegistry';
import { InlineRunExecutionBackend } from '../runs/InlineRunExecutionBackend';
import { createPodAgentProfileResolver } from '../runs/AgentProfileResolver';
import { PiAgentRuntimeDriver } from '../runs/PiAgentRuntimeDriver';
import { RunAuthContextRegistry } from '../runs/RunAuthContextRegistry';
import { RunLiveStepBuffer } from '../runs/RunLiveStepBuffer';
import { SuperAgentHost } from '../runs/SuperAgentHost';
import { StaleRunWatchdog } from '../runs/StaleRunWatchdog';
import { SwarmPeerSignalingService } from '../runs/SwarmPeerSignalingService';
import {
  InngestTaskScheduler,
  TaskAuthBindingKind,
  TaskAuthBindingService,
  TaskAuthBindingStatus,
  TaskService,
} from '../tasks';
import { approvalNotificationText } from '../../shared/agent-sign-in-approval';
import { createEmbeddingModelPolicy, EmbeddingServiceImpl, ProviderRegistryImpl } from '../../ai/service';
import { createApiRdfEngine, createApiRdfSearchIndexingService, createApiRunContextRetriever } from './rdf';
import {
  getEdgeNodeCertificateCapabilityBridge,
  resolveEdgeNodeCertificateCapabilityBridgeId,
} from '../../edge/EdgeNodeCertificateCapabilityBridge';

const logger = getLoggerFor('ApiContainer');

function queuedRunContextResolver(
  contexts: RunAuthContextRegistry,
  bindings: TaskAuthBindingService,
  resolvePod: PodBaseUrlResolver,
) {
  return async (data: { webId?: string; podIri?: string; authBindingId?: string }) => {
    if (typeof data.webId !== 'string' || !data.webId) return undefined;
    let podIri = data.podIri;
    if (podIri === undefined) {
      try {
        podIri = await resolveOwnerPodBaseUrl(data.webId, resolvePod);
      } catch {
        // An older event identified the owner only. It cannot choose between Pods.
        return undefined;
      }
    }
    const context = contexts.resolve({ webId: data.webId, podIri });
    if (!context || data.authBindingId === undefined) return context;
    if (typeof data.authBindingId !== 'string' || !data.authBindingId) return undefined;
    return bindings.resolveRunContext(data.authBindingId, context);
  };
}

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

function podBaseUrlResolver(cradle: ApiContainerCradle, selection: 'first' | 'unique' = 'first') {
  return createOwnerPodBaseUrlResolver(cradle.podLookupRepo, selection);
}

function createChatKitStore(
  cradle: ApiContainerCradle,
  // Device Runs finish through their Pod projection and join the event path of
  // in-process Runs. The backend resolves lazily because it needs this store.
  onRunFinished: RunFinishedHandler = async (event, context) => cradle.runExecutionBackend.emitRunFinished(event, context),
  resolver: PodBaseUrlResolver = cradle.aiConnectionsPodBaseUrlResolver,
) {
  const { config, ownerPodAccess, serverGroupReconcilerService, systemNotificationRuntime } = cradle;
  return new PodChatKitStore({
    podAccess: ownerPodAccess,
    podBaseUrlResolver: resolver,
    serverGroupReconcilerService,
    deployment: config.edition,
    credentialSecretDecoder: createAiCredentialSecretDecoder({ vault: credentialVaultForConfig(config) }),
    onApprovalPending: ({ webId, runId, approvalIri, approval }) => {
      void systemNotificationRuntime.dispatcher.dispatch(webId, {
        kind: 'approval_required',
        ...approvalNotificationText(approval),
        runId,
        approvalId: approvalIri,
        priority: 'high',
        createdAt: Date.now(),
      }).catch(() => undefined);
    },
    onRunFinished,
  });
}

type RunFinishedHandler = NonNullable<PodChatKitStoreOptions['onRunFinished']>;

/** Every terminal Run ends here: the SuperAgent host of its own store first, then the owner's notification. */
function runFinishedHandler(cradle: ApiContainerCradle, host: () => SuperAgentHost<StoreContext>): RunFinishedHandler {
  return async (event, context) => {
    cradle.swarmPeerSignalingService.evictSessionsForRun(event.runId);
    await host().handleRunFinished(event, context);
    if (event.webId && (event.status === 'completed' || event.status === 'failed')) {
      const isCompleted = event.status === 'completed';
      void cradle.systemNotificationRuntime.dispatcher.dispatch(event.webId, {
        kind: isCompleted ? 'run_completed' : 'run_failed',
        title: isCompleted ? `任务已完成（${event.agentId}）` : `任务执行失败（${event.agentId}）`,
        body: event.outputSummary || event.error || `Run ${event.runId} ${event.status}`,
        runId: event.runId,
        taskId: event.taskId,
        priority: isCompleted ? 'normal' : 'high',
        createdAt: Date.now(),
      }).catch(() => undefined);
    }
  };
}

function createTaskAuthBindingService(
  cradle: ApiContainerCradle,
  repository = cradle.chatKitStore,
  resolver = cradle.aiConnectionsPodBaseUrlResolver,
) {
  const { config, taskCredentialStore } = cradle;
  const issuer = config.solidBaseUrl ?? config.publicUrl;
  return new TaskAuthBindingService({
    repository,
    podBaseUrlResolver: resolver,
    ...(taskCredentialStore && issuer
      ? {
        taskCredentials: createTaskCredentialSource({ store: taskCredentialStore, issuer }),
        taskCredentialStore,
        taskCredentialIssuer: issuer,
      }
      : {}),
  });
}

function createSuperAgentHost(
  cradle: ApiContainerCradle,
  store = cradle.chatKitStore,
  getTaskService: () => TaskService<StoreContext> = () => cradle.taskService,
  taskAuthBindingService = cradle.taskAuthBindingService,
): SuperAgentHost<StoreContext> {
  const { config, taskCredentialStore, runAuthContextRegistry } = cradle;
  const issuer = config.solidBaseUrl ?? config.publicUrl;
  const taskCredentials = taskCredentialStore && issuer
    ? createTaskCredentialSource({ store: taskCredentialStore, issuer })
    : undefined;
  return new SuperAgentHost({
    store,
    getTaskService,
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
    listAvailableModels: cradle.aiGatewayService
      ? async (context) => {
          const auth = context.auth as AuthContext | undefined;
          if (!auth) return [];
          const items = await cradle.aiGatewayService!.listModels(auth);
          return items.map((item) => item.id);
        }
      : undefined,
  });
}

/**
 * 注册共享服务到容器
 */
export function registerCommonServices(
  container: AwilixContainer<ApiContainerCradle>,
): void {
  container.register({
    aiConnectionsPodBaseUrlResolver: asFunction((cradle: ApiContainerCradle) => podBaseUrlResolver(cradle, 'unique')).singleton(),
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
          // XPOD_INTERNAL_GATEWAY_HOST / XPOD_MAIN_PORT are runtime-derived (internal, not user
          // config): the address the Gateway bound. Read here, while the runtime still has its
          // environment applied.
          gatewayHost: process.env.XPOD_INTERNAL_GATEWAY_HOST,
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
        // Execution evidence is verified against the grants this deployment sealed
        // for the owner. Nothing new is stored, and a context that names no grant
        // simply issues the same token it issued before.
        ...(cradle.taskCredentialStore
          ? { taskCredentials: createTaskCredentialSource({
            store: cradle.taskCredentialStore,
            issuer: config.solidBaseUrl ?? config.publicUrl ?? '',
          }) }
          : {}),
      });
    }).singleton(),

    aiConnectionsCredentialRepository: asFunction((cradle: ApiContainerCradle) => new PodConnectedCredentialRepository({
      podAccess: cradle.ownerPodAccess,
      podBaseUrlResolver: cradle.aiConnectionsPodBaseUrlResolver,
    })).singleton(),

    gatewayProviderAuthorizationRegistry: asFunction(({ config }: ApiContainerCradle) => createDefaultGatewayProviderRegistry({
      products: providerProductsForDeployment(config.edition),
    })).singleton(),

    installedChatGptPlan: asFunction((cradle: ApiContainerCradle) => createInstalledChatGptPlan({
      edition: cradle.config.edition,
      databaseUrl: cradle.config.databaseUrl,
      servedRoot: cradle.config.solidRootFilePath,
      registry: cradle.gatewayProviderAuthorizationRegistry,
      podBaseUrlResolver: cradle.aiConnectionsPodBaseUrlResolver,
      transport: cradle.providerHttpTransport,
      secretCellVaultFactory: cradle.config.secretCellCredentialVaultFactory,
    })).singleton(),

    providerConnectService: asFunction((cradle: ApiContainerCradle) => {
      const { config } = cradle;
      const credentialRepository = cradle.aiConnectionsCredentialRepository;
      const vault = credentialVaultForConfig(config);
      // AI Gateway Connect has no on/off switch: installing ai-connections
      // means Connect is available. Connect attempts are short-lived in-memory
      // state, so a process-random signing secret is sufficient by default.
      const signingSecret = config.aiGatewayConnectSigningSecret ?? randomBytes(32).toString('hex');
      const attempts = new InMemoryConnectAttemptStore();
      const registry = cradle.gatewayProviderAuthorizationRegistry;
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
      const installedPlan = cradle.installedChatGptPlan;
      const installedBrowser = installedPlan?.authorization;
      const browserIntegrations = config.edition === 'local'
        ? createBrowserOAuthIntegrations(installedBrowser ? [installedBrowser.integration] : []) : [];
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
        ...browserIntegrations.map((integration) => new AuthorizationCodeConnectAdapter({
          ...adapterOptions, integration, callbackReceiver,
          ...(installedBrowser?.integration === integration ? { localSession: installedBrowser.localSession } : {}),
        })),
        ...createProviderOAuthIntegrations().map((integration) => new DeviceCodeConnectAdapter({
          ...adapterOptions,
          integration,
        })),
      ];
      return new ProviderConnectService({
        registry,
        adapters,
        // Only profiles the program actually declares are installed. The OpenAI
        // host session is not one of them: its token custody is the CLI's, not
        // Xpod's, so no importer exists for that offering in any deployment.
        localSessionImporters: config.edition === 'local'
          ? [KIMI_CODE_SESSION_IMPORT_PROFILE]
            .map((profile) => new FileSessionImportAdapter({ profile }))
          : [],
        credentialRepository,
        executionHostCredentialPools: installedPlan ? [installedPlan.connection] : [],
        vault,
      });
    }).singleton(),

    platformGatewayConfiguration: asFunction(() => platformGatewayConfiguration()).singleton(),

    gatewayProviderRegistry: asFunction(({ config, platformGatewayConfiguration }: ApiContainerCradle) => {
      const registry = createDefaultGatewayProviderRegistry({
        products: providerProductsForDeployment(config.edition),
        deploymentBaseUrls: config.aiGatewayProviderBaseUrls,
      });
      if (platformGatewayConfiguration) registerPlatformGatewayProvider(registry, platformGatewayConfiguration);
      void syncProviderRegistryFromModelsDev(registry, { url: config.aiGatewayModelsDevUrl })
        .catch((error: unknown) => {
          getLoggerFor('GatewayProviderRegistry').warn(`models.dev sync failed: ${(error as Error).message}`);
        });
      return registry;
    }).singleton(),

    providerHttpTransport: asFunction(({ config }: ApiContainerCradle) => new ProviderHttpTransport({
      // The hermetic acceptance stack may allow only its own exact loopback origin.
      allowedPrivateOrigins: process.env.XPOD_ACCEPTANCE_PROVIDER_ORIGIN
        ? [process.env.XPOD_ACCEPTANCE_PROVIDER_ORIGIN] : [],
      // Trust the local host proxy for explicitly configured connections.
      systemProxy: config.edition === 'local' ? discoverSystemProviderProxy() : undefined,
    })).singleton(),

    platformHttpTransport: asFunction(({ platformGatewayConfiguration }: ApiContainerCradle) => new ProviderHttpTransport({
      allowedPrivateOrigins: platformGatewayConfiguration ? [new URL(platformGatewayConfiguration.baseUrl).origin] : [],
    })).singleton(),

    gatewayCredentialStore: asFunction((cradle: ApiContainerCradle) => {
      const { managedRunPodAuthority } = cradle.config;
      const hosted = cradle.aiConnectionsPodBaseUrlResolver;
      const store = managedRunPodAuthority
        ? new PodConnectedCredentialRepository({
          podAccess: cradle.ownerPodAccess,
          // A paired Pod is available to the model Gateway when explicitly
          // selected. Account and connection management keep their hosted resolver.
          podBaseUrlResolver: async (webId, requestedPodUrl) =>
            await hosted(webId, requestedPodUrl) ??
            (requestedPodUrl ? managedRunPodAuthority.resolveAdmission(webId, requestedPodUrl) : undefined),
        })
        : cradle.aiConnectionsCredentialRepository;
      // Use-time OAuth renewal belongs to the shared credential lifecycle: inference only asks the
      // store for a usable session. Delegated lazily to the composed Connect service so the
      // container keeps no construction-time cycle, and the hook stays absent for stores that
      // cannot renew.
      const personal = Object.assign(store, {
        renewCredential: (input: GatewayCredentialRenewalRequest) =>
          cradle.providerConnectService.renewCredential({
            webId: input.webId,
            deployment: input.deployment as GatewayDeployment,
            provider: input.provider,
            credentialId: input.credentialId,
            observedVersion: input.observedVersion,
            reason: input.reason,
            auth: input.auth,
            signal: input.signal,
          }),
      });
      return cradle.platformGatewayConfiguration ? new PlatformGatewayCredentialStore({
        personal,
        config: cradle.platformGatewayConfiguration,
        transport: cradle.platformHttpTransport,
      }) : personal;
    }).singleton(),

    podModelSelectionRepository: asFunction((cradle: ApiContainerCradle) => {
      const { ownerPodAccess } = cradle;
      return new PodModelSelectionRepository({
        podAccess: ownerPodAccess,
        podBaseUrlResolver: cradle.aiConnectionsPodBaseUrlResolver,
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
          podBaseUrlResolver: cradle.aiConnectionsPodBaseUrlResolver,
        }),
        selectionRepository: podModelSelectionRepository,
        providerRegistry: gatewayProviderRegistry,
        discoveryRegistry: createProviderModelDiscoveryAdapters({ registry: gatewayProviderRegistry }),
        modelsService: providerModelsService,
        credentialVault: credentialVaultForConfig(config),
        embeddingModelPolicy: cradle.embeddingModelPolicy,
      });
    }).singleton(),

    gatewayRuntimeRegistry: asFunction(({ config, gatewayProviderRegistry, providerHttpTransport, platformHttpTransport }: ApiContainerCradle) => {
      return new ProviderRuntimeRegistry({
        registry: gatewayProviderRegistry,
        transport: providerHttpTransport,
        deploymentTransport: platformHttpTransport,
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

    deploymentBuiltinConnection: asFunction(({ config }: ApiContainerCradle) => {
      const builtin = resolveDeploymentBuiltinConfig(config.edition);
      return builtin ? new DeploymentBuiltinConnection(builtin) : null;
    }).singleton(),

    aiGatewayService: asFunction((cradle: ApiContainerCradle) => {
      const { config } = cradle;
      const gatewayProviderRegistry = cradle.gatewayProviderRegistry;
      const gatewayCredentialStore = cradle.gatewayCredentialStore;
      const installedConnection = cradle.installedChatGptPlan?.connection;
      const listCredentials = gatewayCredentialStore.listCredentials.bind(gatewayCredentialStore);
      const gatewayRuntimeRegistry = cradle.gatewayRuntimeRegistry;
      const gatewaySessionAffinityStore = cradle.gatewaySessionAffinityStore;
      const usageRepository = new UsageRepository(cradle.db);
      // One verification of the sealed task grant serves both routing (which must
      // refuse a declared offering before opening a credential) and dispatch.
      const executionGrants = cradle.taskCredentialStore
        ? createTaskExecutionGrantVerifier({
          store: cradle.taskCredentialStore,
          issuer: config.solidBaseUrl ?? config.publicUrl ?? '',
          verifiesLocalExecution: input => cradle.aiConnectionInvocationKeyIssuer?.verifiesLocalExecution(input) === true,
        })
        : undefined;
      const router = new ModelRouter({
        registry: gatewayProviderRegistry,
        affinityStore: gatewaySessionAffinityStore,
        credentials: installedConnection ? withExecutionHostCredentialLookup({
          registry: gatewayProviderRegistry,
          credentials: listCredentials,
          resolve: installedConnection.resolve,
          recognizes: installedConnection.recognizes,
          async selectedModels(input, connection) {
            const models = await cradle.aiConnectionsCredentialRepository.listSelectedOfferingModels({
              webId: input.webId, auth: input.auth,
              provider: connection.provider, offeringId: connection.offeringId,
              connectionRef: connection.modelSelectionRef,
            });
            if (models.length === 0) return [];
            const available = await connection.discoverModels(input.signal, { allowCached: true });
            const availableIds = new Set(available.map((model) => model.id));
            return models.filter((model) => availableIds.has(model.id)).map((model) => model.id);
          },
        }) : listCredentials,
        embeddingModelPolicy: cradle.embeddingModelPolicy,
        defaultProvider: cradle.platformGatewayConfiguration?.provider,
        defaultModel: cradle.platformGatewayConfiguration?.defaultModel,
        ...(executionGrants ? {
          dispatchEvidence: {
            async verify({ webId, auth }) {
              const proof = localExecutionProofInput(auth, webId);
              return Boolean(proof && await executionGrants.verify(proof));
            },
          },
        } : {}),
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
        workloadAdmission: config.edition === 'local' || config.redisUrl
          ? gatewaySessionAffinityStore.workloadAdmission : undefined,
        credentials: gatewayCredentialStore,
        runtimes: gatewayRuntimeRegistry,
        transport: cradle.providerHttpTransport,
        vault: credentialVaultForConfig(config),
        cloudModels: cloudGatewayOrigin
          ? new CloudGatewayModelsClient({ cloudGatewayOrigin })
          : undefined,
        builtin: cradle.deploymentBuiltinConnection ?? undefined,
        // Program-side dispatch evidence: revalidate the caller's own client
        // credential against the grant this deployment sealed for the owner.
        ...(executionGrants ? { executionGrants } : {}),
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
          podBaseUrlResolver: cradle.aiConnectionsPodBaseUrlResolver,
        }),
        credentialRepository: new PodConnectedCredentialRepository({
          podAccess,
          podBaseUrlResolver: cradle.aiConnectionsPodBaseUrlResolver,
        }),
        vault: credentialVaultForConfig(config),
        providerRegistry: cradle.gatewayProviderRegistry,
        adapters: [
          new UnsupportedQuotaAdapter(),
          new DeclaredUsageQuotaAdapter({ providerRegistry: cradle.gatewayProviderRegistry, transport: cradle.providerHttpTransport }),
          new OpenAiQuotaAdapter(),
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
      const registry = cradle.gatewayProviderRegistry;
      const safeBaseUrls = (provider: string): string[] => [
        ...registry.requireProvider(provider).safeBaseUrls,
        ...(registry.getProduct(provider)?.offerings.flatMap((offering) =>
          offering.endpoints.map((endpoint) => endpoint.baseUrl)) ?? []),
      ];
      return new ProviderModelsService({
        credentialRepository: cradle.aiConnectionsCredentialRepository,
        vault: credentialVaultForConfig(config),
        providerRegistry: registry,
        executionHostPool: cradle.installedChatGptPlan?.connection,
        adapters: [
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
          podBaseUrlResolver: cradle.aiConnectionsPodBaseUrlResolver,
        }),
        embeddingModelPolicy: cradle.embeddingModelPolicy,
        registry: cradle.gatewayProviderRegistry,
      });
    }).singleton(),

    authenticator: asFunction(({
      nodeRepo,
      serviceTokenRepo,
      invocationTokenCodec,
      solidSessions,
      config,
    }: ApiContainerCradle) => {
      // Local managed runtimes advertise Cloud-issued canonical Pods, so once a
      // publicUrl has actually been issued the authenticator's canonical resource
      // origin must be the SAME verified authority the Local Pod provisioning API
      // uses. Without one, keep config.solidBaseUrl exactly (including undefined):
      // the helper's localhost default is a provisioning default, not authority
      // this new auth call may invent.
      const solidAuthenticator = new SolidTokenAuthenticator({
        resolveAccountId: async (webId) => webId,
        publicBaseUrl: config.edition === 'local' && config.publicUrl
          ? resolveLocalStorageProviderBaseUrl(config)
          : config.solidBaseUrl,
        apiBaseUrl: config.edition === 'cloud' ? config.apiBaseUrl : undefined,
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

      // Verifies the AI-Connections invocation tokens that carry `models:read` / `inference:write`
      // for the model gateway. It no longer accepts `xpod_gw_v1.*` Gateway API Keys: those are
      // gone, so such a bearer now falls through to the client-credentials authenticator.
      const gatewayApiKeyAuthenticator = new GatewayApiKeyAuthenticator({
        deployment: config.edition,
        invocationTokenCodec,
        invocationTokenAudience: resolveAiConnectionsAudience(config),
      });

      return new MultiAuthenticator({
        // Client-configuration invocation tokens share the invocation prefix with
        // inference tokens, so route-scoped authentication must run before the
        // generic client-credentials authenticator claims the bearer.
        // Order: Solid DPoP → Service Token → Node Token →
        // Client Configuration Invocation → Inference Invocation → Client Credentials.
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

    authMiddleware: asFunction(({ authenticator, config }: ApiContainerCradle) => {
      return new AuthMiddleware({
        authenticator,
        executionHost: config.edition === 'local' ? { proxySecret: config.gatewayAdminProxyAuthSecret } : undefined,
      });
    }).singleton(),

    // Reconciler / Wake 运行态协调
    serverGroupReconcilerService: asFunction(({ config }: ApiContainerCradle) => {
      return new ServerGroupReconcilerService({
        redisUrl: config.redisUrl,
      });
    }).singleton(),

    systemNotificationRuntime: asFunction(({ config }: ApiContainerCradle) => {
      const publicOrigin = config.publicUrl
        ?? config.solidBaseUrl
        ?? process.env.CSS_BASE_URL
        ?? `http://${config.host === '0.0.0.0' ? '127.0.0.1' : config.host}:${config.port}`;
      return createSystemNotificationRuntime({
        publicOrigin,
        dataDir: config.solidRootFilePath?.trim() || process.env.CSS_ROOT_FILE_PATH?.trim() || undefined,
      });
    }).singleton(),

    // ChatKit 存储与服务
    chatKitStore: asFunction((cradle: ApiContainerCradle) => createChatKitStore(cradle)).singleton(),

    managedDeviceTaskStore: asFunction((cradle: ApiContainerCradle) => {
      const authority = cradle.config.managedRunPodAuthority;
      if (!authority) return undefined;
      // Only the paired host can open this Pod, and its contexts must not enter
      // the deployment scheduler's registry, so it handles completion directly.
      return createChatKitStore(
        cradle, runFinishedHandler(cradle, () => cradle.managedDeviceSuperAgentHost ?? cradle.superAgentHost), authority.resolveKnown,
      );
    }).singleton(),

    installedLocalRunExecution: asFunction((cradle: ApiContainerCradle) => {
      const { config } = cradle;
      if (config.edition !== 'local') return undefined;
      if (config.localRunExecution) return config.localRunExecution;
      const issuer = config.solidBaseUrl ?? config.publicUrl;
      const { taskCredentialStore, aiConnectionInvocationKeyIssuer, managedDeviceTaskStore } = cradle;
      if (!config.nodeId || !config.solidRootFilePath || !issuer || !taskCredentialStore || !aiConnectionInvocationKeyIssuer) return undefined;
      const storageRoot = localPiStorageRoot(config.databaseUrl, config.solidRootFilePath);
      if (!storageRoot) return undefined;
      const authority = config.managedRunPodAuthority;
      return createInstalledLocalPiExecution({
        storageRoot, deviceId: config.nodeId,
        // A managed installation reads and writes a confirmed Cloud Pod through its
        // exact device-owned binding; a Local one uses the deployment resolver.
        pod: managedDeviceTaskStore ?? cradle.chatKitStore,
        resolvePod: authority?.resolveAdmission ?? cradle.aiConnectionsPodBaseUrlResolver,
        ...(authority ? {
          recoveryPod: authority.resolveKnown,
          managedPairings: true,
          ownsRemoteTaskScope: authority.ownsRemoteScope,
          localPodOrigin: issuer,
        } : {}),
        // The installed workspace read tool asks this owner-bound transport for a
        // fetch on every call; it never receives a stored token.
        podAccess: cradle.ownerPodAccess,
        grants: createTaskCredentialSource({ store: taskCredentialStore, issuer }),
        invocationKeys: aiConnectionInvocationKeyIssuer,
        gateway: {
          canonicalBaseUrl: resolveAiConnectionsBaseUrl(config),
          runtimeBaseUrl: resolveAiConnectionsRuntimeBaseUrl(config),
        },
      });
    }).singleton(),

    installedAcpDevices: asFunction((cradle: ApiContainerCradle) => {
      const { config, chatKitStore, taskAuthBindingService, aiConnectionsPodBaseUrlResolver, managedDeviceTaskStore, aiConnectionInvocationKeyIssuer } = cradle;
      const { localAcpInstallation: installation, nodeId, solidRootFilePath, managedRunPodAuthority } = config;
      if (config.edition !== 'local' || !installation || !nodeId || !solidRootFilePath) return undefined;
      const root = localPiStorageRoot(config.databaseUrl, solidRootFilePath);
      if (!root) return undefined;
      const bindings = managedDeviceTaskStore && managedRunPodAuthority
        ? createTaskAuthBindingService(cradle, managedDeviceTaskStore, managedRunPodAuthority.resolveKnown)
        : taskAuthBindingService;
      const pod = managedDeviceTaskStore ?? chatKitStore;
      const resolveSuperAgentControl = aiConnectionInvocationKeyIssuer
        ? createAcpSuperAgentControlResolver<StoreContext>({
            loadTask: (taskId, context) => (pod.loadCommittedTask
              ? pod.loadCommittedTask(taskId, context)
              : pod.loadTask(taskId, context)),
            issueInvocation: (context) => aiConnectionInvocationKeyIssuer.issue(context),
            gatewayUrl: resolveAiConnectionsRuntimeBaseUrl(config),
            resolveCli: bundledXpodCli,
          })
        : undefined;
      const openModelAccess = aiConnectionInvocationKeyIssuer
        ? createRunModelAccessOpener({
            loadTask: (taskId, context) => (pod.loadCommittedTask
              ? pod.loadCommittedTask(taskId, context)
              : pod.loadTask(taskId, context)),
            issueInvocation: context => aiConnectionInvocationKeyIssuer.issue(context),
            gatewayUrl: resolveAiConnectionsRuntimeBaseUrl(config),
          })
        : undefined;
      return new InstalledAcpDevices({
        storageRoot: nativeAcpDeviceStorageRoot(root), deviceId: nodeId, installation,
        pod,
        resolvePod: managedRunPodAuthority?.resolveAdmission ?? aiConnectionsPodBaseUrlResolver,
        managedPairings: Boolean(managedRunPodAuthority),
        ownsRemoteTaskScope: managedRunPodAuthority?.ownsRemoteScope,
        authorizeScheduledTask: async (task, context) => Boolean(task.authBinding &&
          await bindings.resolveRunContext(task.authBinding.id, context)),
        ...(resolveSuperAgentControl ? { resolveSuperAgentControl } : {}),
        ...(openModelAccess ? { openModelAccess } : {}),
        resolveTaskPolicy: async ({ taskId, context }) => {
          const task = await (pod.loadCommittedTask
            ? pod.loadCommittedTask(taskId, context)
            : pod.loadTask(taskId, context));
          return extractAcpWorkerTaskPolicy(task?.metadata);
        },
      });
    }).singleton(),

    /**
     * One server-owned schedule selection over the installed Pi and ACP
     * executors. The persisted runner reference picks the provider; each still
     * proves its own current owner/Pod/device scope, pairing and exact grant.
     */
    installedTaskDevices: asFunction((cradle: ApiContainerCradle) => {
      const { config, installedLocalRunExecution, installedAcpDevices } = cradle;
      if (config.edition !== 'local' || !config.nodeId) return undefined;
      const pi = config.localRunExecution?.schedule ?? installedLocalRunExecution?.schedule;
      if (!pi && !installedAcpDevices) return undefined;
      return new InstalledTaskDevices({ deviceId: config.nodeId, pi, acp: installedAcpDevices });
    }).singleton(),

    clientReconcilerCoordinator: asFunction(({ config }: ApiContainerCradle) => {
      return new ClientReconcilerCoordinator({
        redisUrl: config.redisUrl,
      });
    }).singleton(),

    matrixInviteStore: asFunction(({ db }: ApiContainerCradle) => {
      return new SqlMatrixRoomInviteStore(db);
    }).singleton(),

    matrixStore: asFunction(({ db, ownerPodAccess, podLookupRepo, serverGroupReconcilerService }: ApiContainerCradle) => {
      return new PodMatrixStore({
        serverGroupReconcilerService,
        podAccess: ownerPodAccess,
        journal: new SqlMatrixEventJournal(db),
        // Reference directory shares the identity DB so it survives restarts.
        // Verification uses persisted Pod ownership, never a caller-supplied address.
        directory: new SqlMatrixRoomDirectory(db,
          podLookupRepo ? createMatrixStorageVerifier(podLookupRepo) : undefined),
        ...(podLookupRepo ? { verifyStorage: createMatrixStorageVerifier(podLookupRepo) } : {}),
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

    runAuthContextRegistry: asFunction(({ chatKitStore }: ApiContainerCradle) => {
      return new RunAuthContextRegistry(context => chatKitStore.getPodBaseUrl(context));
    }).singleton(),

    taskAuthBindingService: asFunction((cradle: ApiContainerCradle) => createTaskAuthBindingService(cradle)).singleton(),

    rdfEngine: asFunction(({ config }: ApiContainerCradle) => {
      return createApiRdfEngine(config);
    }).singleton(),

    runContextRetriever: asFunction((cradle: ApiContainerCradle) => {
      const { rdfEngine, chatKitStore, embeddingService, ownerPodAccess, aiGatewayService } = cradle;
      return createApiRunContextRetriever(rdfEngine, { chatKitStore, embeddingService, gateway: aiGatewayService,
        podAccess: ownerPodAccess, podBaseUrlResolver: podBaseUrlResolver(cradle) });
    }).singleton(),

    rdfSearchIndexingService: asFunction(({ rdfEngine, embeddingService }: ApiContainerCradle) => {
      return createApiRdfSearchIndexingService(rdfEngine, { embeddingService });
    }).singleton(),

    rdfSearchReconciliationRepository: asFunction(({ db }: ApiContainerCradle) => {
      return new RdfSearchReconciliationRepository(db);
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

    superAgentHost: asFunction((cradle: ApiContainerCradle) => createSuperAgentHost(cradle)).singleton(),

    swarmPeerSignalingService: asFunction((cradle: ApiContainerCradle) => {
      return new SwarmPeerSignalingService({
        runStore: cradle.chatKitStore,
        taskStore: cradle.chatKitStore,
      });
    }).singleton(),

    managedDeviceSuperAgentHost: asFunction((cradle: ApiContainerCradle) => {
      const authority = cradle.config.managedRunPodAuthority;
      const store = cradle.managedDeviceTaskStore;
      if (!authority || !store || !cradle.managedDeviceTaskService) return undefined;
      return createSuperAgentHost(cradle, store, () => cradle.managedDeviceTaskService!,
        createTaskAuthBindingService(cradle, store, authority.resolveKnown));
    }).singleton(),

    runExecutionBackend: asFunction((cradle: ApiContainerCradle) => {
      const { config, inngestRuntimeConfig, taskAuthBindingService, runAuthContextRegistry, ownerPodAccess } = cradle;
      return new InlineRunExecutionBackend({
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
        executeInline: true,
        onRunFinished: runFinishedHandler(cradle, () => cradle.superAgentHost),
        // Explicit turns stream here. Scheduled tasks, run-finished callbacks and
        // indexing share the Inngest client without registering a whole-turn replay handler.
        contextRecorder: context => runAuthContextRegistry.record(context),
        contextResolver: queuedRunContextResolver(runAuthContextRegistry, taskAuthBindingService, podBaseUrlResolver(cradle, 'unique')),
        runtimeDriver: new AgentRuntimeRegistry(new PiAgentRuntimeDriver({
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
          allowEphemeralPodWorkspace: config.edition === 'cloud',
        })),
      });
    }).singleton(),

    runLiveStepBuffer: asFunction(() => new RunLiveStepBuffer()).singleton(),

    chatKitService: asFunction(({ config, installedLocalRunExecution: localExecution, chatKitStore, chatKitAiProvider, runExecutionBackend, runContextRetriever, aiConnectionInvocationKeyIssuer, agentProfileResolver, runLiveStepBuffer }: ApiContainerCradle) => {
      return new ChatKitService({
        store: chatKitStore,
        localHistory: localExecution?.chatHistory,
        localStart: localExecution?.chatStart,
        localTurn: localExecution?.chatTurn,
        aiProvider: chatKitAiProvider,
        enableAgentRuntime: true,
        runExecutionBackend,
        contextRetriever: runContextRetriever,
        liveStepBuffer: runLiveStepBuffer,
        aiConnectionInvocationKeyIssuer,
        requireAiConnectionsInvocationKeyIssuer: true,
        agentProfileResolver,
        hostedPiRuntime: config.edition === 'cloud'
          ? {
              defaultModel: process.env.DEFAULT_MODEL?.trim() || 'linx-lite',
              resolveDefaultWorkspace: async (context) => chatKitStore.getPodBaseUrl(context),
            }
          : undefined,
      });
    }).singleton(),

    taskService: asFunction(({
      config, chatKitStore, runExecutionBackend, runContextRetriever, aiConnectionInvocationKeyIssuer,
      installedTaskDevices, agentProfileResolver, runLiveStepBuffer,
    }: ApiContainerCradle) => {
      const localInlineDeviceId = config.edition === 'local' ? config.nodeId : undefined;
      const localInlinePodOrigin = config.edition === 'local' ? (config.solidBaseUrl ?? config.publicUrl) : undefined;
      return new TaskService({
        store: chatKitStore,
        executionBackend: runExecutionBackend,
        contextRetriever: runContextRetriever,
        liveStepBuffer: runLiveStepBuffer,
        bindExecutionDevice: installedTaskDevices?.bindTaskExecution,
        resolveScheduledDevice: installedTaskDevices
          ? installedTaskDevices.resolveScheduledDevice.bind(installedTaskDevices)
          : config.localRunExecution?.resolveScheduledDevice,
        aiConnectionInvocationKeyIssuer,
        requireAiConnectionsInvocationKeyIssuer: true,
        agentProfileResolver,
        ...(config.edition === 'cloud' && { acceptsScheduledTask: task => taskExecutionDevice(task) === undefined }),
        ...(localInlineDeviceId ? { localInlineDeviceId } : {}),
        ...(localInlinePodOrigin ? { localInlinePodOrigin } : {}),
      });
    }).singleton(),

    staleRunWatchdog: asFunction(({ chatKitStore, runExecutionBackend, superAgentHost }: ApiContainerCradle) => {
      return new StaleRunWatchdog({
        store: chatKitStore,
        onNoProgress: async (notice, context) => {
          await superAgentHost.handleWorkerStalled(notice, context);
        },
        onRunFinished: async (event, context) => {
          await runExecutionBackend.emitRunFinished(event, context);
        },
        onRunCancel: async (runId) => {
          await runExecutionBackend.emitRunCancel(runId);
        },
      });
    }).singleton(),

    /**
     * The Task service used when the caller selected an installed device.
     *
     * A managed installation writes through its confirmed Cloud Pod store; a
     * Local one writes through the deployment store. Both bind and schedule
     * through the same server-owned provider selection, so Pi and ACP share one
     * path and neither can act on the other's assignment.
     */
    managedDeviceTaskService: asFunction(({
      config, installedTaskDevices, managedDeviceTaskStore, chatKitStore, runExecutionBackend,
      runContextRetriever, aiConnectionInvocationKeyIssuer, agentProfileResolver, runLiveStepBuffer,
    }: ApiContainerCradle) => {
      if (!installedTaskDevices) return undefined;
      const store = managedDeviceTaskStore ?? chatKitStore;
      const localInlineDeviceId = config.edition === 'local' ? config.nodeId : undefined;
      const localInlinePodOrigin = config.edition === 'local' ? (config.solidBaseUrl ?? config.publicUrl) : undefined;
      return new TaskService({
        store, executionBackend: runExecutionBackend,
        contextRetriever: runContextRetriever,
        liveStepBuffer: runLiveStepBuffer,
        bindExecutionDevice: installedTaskDevices.bindTaskExecution,
        verifyTaskExecutionBinding: installedTaskDevices.verifyTaskExecutionBinding,
        resolveScheduledDevice: installedTaskDevices.resolveScheduledDevice.bind(installedTaskDevices),
        aiConnectionInvocationKeyIssuer,
        requireAiConnectionsInvocationKeyIssuer: true,
        agentProfileResolver,
        ...(localInlineDeviceId ? { localInlineDeviceId } : {}),
        ...(localInlinePodOrigin ? { localInlinePodOrigin } : {}),
        // Only a paired Cloud Pod needs the assignment index to read its own
        // managed Tasks. A Local Pod keeps the existing deployment scheduler.
        ...(managedDeviceTaskStore && {
          listScheduledTasks: (options, context) => installedTaskDevices.managedTasks(managedDeviceTaskStore, options, context),
          acceptsScheduledTask: (task, context) => installedTaskDevices.acceptsManagedTask(task, context),
        }),
      });
    }).singleton(),

    inngestTaskScheduler: asFunction((cradle: ApiContainerCradle) => {
      const { runExecutionBackend, taskService, taskAuthBindingService, inngestRuntimeConfig, runAuthContextRegistry,
        installedTaskDevices, managedDeviceTaskService, managedDeviceTaskStore, staleRunWatchdog } = cradle;
      return new InngestTaskScheduler({
        backend: runExecutionBackend,
        taskService,
        getContexts: () => mergeScheduledRunContexts({
          runAuthContextRegistry,
          taskAuthBindingService,
        }),
        recordContext: context => runAuthContextRegistry.record(context),
        readStagedEvent: installedTaskDevices?.readStagedEvent.bind(installedTaskDevices),
        managedTasks: installedTaskDevices && managedDeviceTaskStore && managedDeviceTaskService ? {
          service: managedDeviceTaskService,
          contexts: () => installedTaskDevices.managedScheduleContexts(),
          identifyEvent: async (context, deviceId) => {
            const scoped = await installedTaskDevices.managedTaskContext(context, deviceId);
            const auth = scoped?.auth as AuthContext | undefined;
            return auth?.type === 'solid' && auth.authorizedPodUrl
              ? { webId: auth.webId, podIri: auth.authorizedPodUrl } : undefined;
          },
          resolveEvent: data => installedTaskDevices.managedTaskContextFor(data),
        } : undefined,
        resolveContext: queuedRunContextResolver(runAuthContextRegistry, taskAuthBindingService, podBaseUrlResolver(cradle, 'unique')),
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

    embeddingService: asFunction(({ providerRegistry, embeddingModelPolicy, providerHttpTransport }: ApiContainerCradle) => {
      return new EmbeddingServiceImpl(providerRegistry, { policy: embeddingModelPolicy, transport: providerHttpTransport });
    }).singleton(),

    vectorService: asFunction(({ embeddingService, aiGatewayService }: ApiContainerCradle) => {
      if (!aiGatewayService) throw new Error('Vector service requires the AI Gateway');
      return new VectorService({
        cssBaseUrl: resolveCssServiceBaseUrl(),
        embeddingService,
        gateway: aiGatewayService,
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

function normalizePodScopeKey(podUrl: string | undefined): string {
  if (!podUrl) {
    return '';
  }
  try {
    return normalizeVerifiedPodRoot(podUrl);
  } catch {
    return podUrl;
  }
}

function hasContextTaskCredential(context: StoreContext): boolean {
  if (context.taskCredential) {
    return true;
  }
  const auth = context.auth as AuthContext | undefined;
  return Boolean(auth && isSolidAuth(auth) && auth.taskCredential);
}

function scheduledContextIdentity(context: StoreContext): {
  key: string;
  webId?: string;
  podScope?: string;
} | undefined {
  const auth = context.auth as AuthContext | undefined;
  if (auth && isSolidAuth(auth) && auth.webId) {
    const podScope = normalizePodScopeKey(auth.authorizedPodUrl ?? auth.requestedPodUrl);
    return {
      key: `solid:${auth.webId}\u0000${podScope}`,
      webId: auth.webId,
      podScope,
    };
  }
  if (typeof context.userId === 'string' && context.userId.length > 0) {
    return { key: `user:${context.userId}` };
  }
  return undefined;
}

/**
 * Combine in-memory hot run contexts with persisted active task-grant contexts
 * so scheduled tasks and the stale-run watchdog keep working after cold API
 * restarts. Deduplicates by `(webId, authorizedPodUrl ?? requestedPodUrl ?? '')`,
 * preferring the persisted task-grant context when an in-memory entry lacks
 * `taskCredential`, dropping unscoped entries for any `webId` that has at least
 * one Pod-scoped context, and keeping distinct Pods for multi-Pod owners.
 */
export async function mergeScheduledRunContexts<TContext extends StoreContext = StoreContext>(deps: {
  runAuthContextRegistry: { list(): TContext[] };
  taskAuthBindingService?: { listActiveContexts?(options?: { limit?: number }): Promise<TContext[]> };
}): Promise<TContext[]> {
  const hotContexts = deps.runAuthContextRegistry.list();
  let persistedContexts: TContext[] = [];
  if (deps.taskAuthBindingService?.listActiveContexts) {
    try {
      persistedContexts = await deps.taskAuthBindingService.listActiveContexts();
    } catch (error) {
      logger.warn(`Failed to list persisted task auth contexts: ${String(error)}`);
    }
  }

  const byKey = new Map<string, { context: TContext; webId?: string; podScope?: string }>();
  const scopedWebIds = new Set<string>();
  const unkeyed: TContext[] = [];
  const seenRefs = new Set<TContext>();

  const insert = (context: TContext): void => {
    const identity = scheduledContextIdentity(context);
    if (!identity) {
      if (!seenRefs.has(context)) {
        seenRefs.add(context);
        unkeyed.push(context);
      }
      return;
    }
    if (identity.webId && identity.podScope) {
      scopedWebIds.add(identity.webId);
    }
    const existing = byKey.get(identity.key);
    if (!existing) {
      byKey.set(identity.key, {
        context,
        webId: identity.webId,
        podScope: identity.podScope,
      });
      return;
    }
    if (!hasContextTaskCredential(existing.context) && hasContextTaskCredential(context)) {
      byKey.set(identity.key, {
        context,
        webId: identity.webId,
        podScope: identity.podScope,
      });
    }
  };

  for (const context of hotContexts) {
    insert(context);
  }
  for (const context of persistedContexts) {
    insert(context);
  }

  const merged: TContext[] = [];
  for (const entry of byKey.values()) {
    if (entry.webId && entry.podScope === '' && scopedWebIds.has(entry.webId)) {
      continue;
    }
    merged.push(entry.context);
  }
  merged.push(...unkeyed);
  return merged;
}
