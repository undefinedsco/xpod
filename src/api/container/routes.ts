import { registerPodDeletionGrantRoutes } from '../handlers/PodDeletionGrantHandler';
import { PodDeletionOperationRepository } from '../../identity/drizzle/PodDeletionOperationRepository';
import { RunDevicePairingRepository } from '../../identity/drizzle/RunDevicePairingRepository';
import { confirmedRunDeviceOrigin, registeredRunDeviceOrigin } from '../runs/RunDevicePairing';
import type { RunProjectionScope } from '../runs/RunProjectionIdentity';
import { registerRunDevicePairingRoutes } from '../handlers/RunDevicePairingHandler';
import { NodeTokenAuthenticator } from '../auth/NodeTokenAuthenticator';
import { createMatrixPodResolver, resolveMatrixContext } from '../matrix/MatrixPodResolver';
import { createOwnerRoomMemberAccessGranter } from '../matrix/MatrixRoomAccess';
import { AgentWakeRuntimeService } from '../reconciler/AgentWakeRuntimeService';
import { registerAgentWakeRoutes } from '../handlers/AgentWakeHandler';
/**
 * 路由注册
 *
 * 根据容器中的服务注册 API 路由
 */

import type { AwilixContainer } from 'awilix';
import type { DdnsManager } from '../../edge/DdnsManager';
import type { TunnelProvider } from '../../tunnel/TunnelProvider';
import type { ApiContainerCradle, ApiContainerConfig } from './types';
import type { ApiServer } from '../ApiServer';
import type { IncomingMessage } from 'node:http';

import { registerEdgeNodeSignalRoutes } from '../handlers/EdgeNodeSignalHandler';
import { registerReachabilityRoutes } from '../handlers/ReachabilityHandler';
import { createPodOwnershipNodeAccessResolver } from '../../edge/reachability/NodeAccessResolver';
import { buildPublicAccessRoutes } from '../../edge/reachability/RouteSetBuilder';
import type { PublicRouteState } from '../../edge/reachability/PublicRouteState';
import { registerNodeRoutes } from '../handlers/NodeHandler';
import { registerChatRoutes } from '../handlers/ChatHandler';
import { registerSubdomainRoutes } from '../handlers/SubdomainHandler';
import { registerSubdomainClientRoutes } from '../handlers/SubdomainClientHandler';
import { registerDdnsRoutes } from '../handlers/DdnsHandler';
import { registerChatKitRoutes } from '../handlers/ChatKitHandler';
import { registerChatKitV1Routes } from '../handlers/ChatKitV1Handler';
import { registerInngestRoutes } from '../handlers/InngestHandler';
import {
  startInProcessStaleRunWatchdog,
  type InProcessWatchdogHandle,
} from '../runs/StaleRunWatchdog';
import type { InngestTaskScheduler } from '../tasks/InngestTaskScheduler';
import { registerTaskRoutes, type TaskHandlerOptions } from '../handlers/TaskHandler';
import { taskExecutionDevice } from '../tasks/store';
import type { StoreContext } from '../chatkit/store';
import type { TaskService } from '../tasks/TaskService';
import type { InstalledTaskDevices } from '../runs/InstalledTaskDevices';
import { registerRunRoutes } from '../handlers/RunHandler';
import { registerSwarmPeerSignalingRoutes } from '../handlers/SwarmPeerSignalingHandler';
import { registerPodInvocationProxyRoutes } from '../handlers/PodInvocationProxyHandler';
import { registerLocalRunDeliveryRoute, type LocalRunDeliveryHandlerOptions } from '../handlers/LocalRunDeliveryHandler';
import { registerMatrixRoutes } from '../handlers/MatrixHandler';
import { registerMatrixInviteRoutes } from '../handlers/MatrixInviteHandler';
import { registerCoordinationRoutes } from '../handlers/CoordinationHandler';
import { registerDashboardRoutes } from '../handlers/DashboardHandler';
import { registerSettingsRoutes } from '../handlers/SettingsHandler';
import { registerAuthCallbackRoutes } from '../handlers/AuthCallbackHandler';
import { registerCliDeviceAuthRoutes } from '../handlers/CliDeviceAuthHandler';
import { readDurableAdminEnvironment, registerAdminRoutes, writeDurableAdminEnvironmentPatch } from '../handlers/AdminHandler';
import { registerAdminDdnsRoutes } from '../handlers/AdminDdnsHandler';
import { registerLinxCapabilitiesRoutes } from '../handlers/LinxCapabilitiesHandler';
import { createLocalSetupProvisionStateWriter, registerProvisionRoutes, registerProvisionStatusRoute } from '../handlers/ProvisionHandler';
import { registerPodManagementRoutes } from '../handlers/PodManagementHandler';
import { DrizzlePodAiConnectionsStatusReader, registerPodSettingsRoutes } from '../handlers/PodSettingsHandler';
import { registerAiConfigRoutes } from '../handlers/AiConfigHandler';
import { DrizzlePodAiConfigStore } from '../ai-config/AiConfigStore';
import { RdfSearchAutomaticIndexing } from '../ai-config/RdfSearchAutomaticIndexing';
import { AiIndexRebuildJobStore } from '../ai-config/AiIndexRebuildJobStore';
import { InngestAiIndexRebuildService } from '../ai-config/InngestAiIndexRebuildService';
import { IndexRebuildDeferred, PodSearchIndexRebuilder, type PodSearchIndexRebuildStep } from '../ai-config/PodSearchIndexRebuilder';
import { parseEmbeddingModelRef } from '../../ai/service/EmbeddingModelPolicy';
import type { IndexRebuildRunContext } from '../ai-config/InngestAiIndexRebuildService';
import { NetworkEnvironmentConfigurationStore } from '../network/NetworkEnvironmentConfigurationStore';
import {
  createAddressReaders,
  createCertificateCapability,
  createDeploymentNetworkSettingsAuthorizer,
  createDnsStatusReader,
  createPublicAddressReader,
  createTunnelStatusReader,
  registerNetworkSettingsRoutes,
} from '../handlers/NetworkSettingsHandler';
import { registerQuotaRoutes } from '../handlers/QuotaHandler';
import { createPodLookupUsageOwnershipResolver, registerUsageRoutes } from '../handlers/UsageHandler';
import { registerRdfStatsRoutes } from '../handlers/RdfStatsHandler';
import { registerAiGatewayManagementRoutes } from '../handlers/AiGatewayManagementHandler';
import { registerEmbeddingRoute } from '../handlers/VectorHandler';
import { registerTaskCredentialRoutes } from '../handlers/TaskCredentialHandler';
import { registerAiClientConfigurationRoutes } from '../handlers/AiClientConfigurationHandler';
import { registerDeviceNotificationRuntime, type DeviceNotificationRuntimeOptions } from '../handlers/DeviceNotificationRuntime';
import { registerSystemNotificationRoutes } from '../handlers/SystemNotificationHandler';
import { registerHostSessionRoutes } from '../handlers/HostSessionSyncHandler';
import { HostSessionContinueBroker } from '../service/HostSessionContinueBroker';
import { HostSessionContinueService } from '../service/HostSessionContinueService';
import { HostSessionSyncService } from '../service/HostSessionSyncService';
import {
  CloudBrokerRelayTransport,
  HostSessionDataPlane,
  HostTransportRouter,
  InMemoryDirectEndpointStore,
  InMemoryHostSessionCatalogStore,
  InMemoryWebRtcSignalingStore,
  RedisHostSessionCatalogStore,
} from '../service/host-sessions';
import { getLoggerFor } from 'global-logger-factory';
import Redis from 'ioredis';
import { attachRedisClientErrorHandler, closeRedisClient } from '../../storage/redis/RedisClientLifecycle';
import { AiClientConfigurationService } from '../service/AiClientConfigurationService';
import type { EdgeNodeRepository } from '../../identity/drizzle/EdgeNodeRepository';
import { UsageRepository } from '../../storage/quota/UsageRepository';
import { DrizzleQuotaService } from '../../quota/DrizzleQuotaService';
import { LocalPodProvisioningService } from '../../provision/LocalPodProvisioningService';
import { verifyServiceAccessToken } from '../../provision/ServiceAccessTokenCodec';
import { deriveProvisionReceiptSecret } from '../../provision/ProvisionReceiptCodec';
import {
  findEdgeNodeCertificateCapabilityBridge,
  resolveEdgeNodeCertificateCapabilityBridgeId,
} from '../../edge/EdgeNodeCertificateCapabilityBridge';
import * as path from 'node:path';
import { PACKAGE_ROOT } from '../../runtime/package-root';
import { registerServiceInfoRoute } from '../handlers/ServiceInfoHandler';
import { resolveLocalStorageProviderBaseUrl } from './storage-base-url';

/**
 * 注册所有 API 路由
 */
export function registerRoutes(container: AwilixContainer<ApiContainerCradle>): void {
  const server = container.resolve('apiServer') as ApiServer;
  const config = container.resolve('config') as ApiContainerConfig;
  const localExecution = container.resolve('installedLocalRunExecution');
  const acp = container.resolve('installedAcpDevices');

  let workerMessageOrigin: ((scope: RunProjectionScope) => Promise<string | undefined>) | undefined;
  if (config.edition === 'cloud') {
    const nodes = container.resolve('nodeRepo');
    const pods = container.resolve('podLookupRepo');
    const nodeAuth = new NodeTokenAuthenticator({ repository: nodes });
    registerPodDeletionGrantRoutes(server, new PodDeletionOperationRepository(config.databaseUrl), nodeAuth, pods && { pods, nodes });
    const pairings = new RunDevicePairingRepository(config.databaseUrl);
    const ownedDeviceIds = async (webId: string) => {
      const owned = await pods?.findAllByWebId(webId) ?? [];
      return [...new Set(owned.flatMap(pod => [pod.edgeNodeId, pod.nodeId]).filter(id => id !== undefined))];
    };
    registerRunDevicePairingRoutes(server, {
      store: pairings,
      nodeAuth, resolvePod: container.resolve('aiConnectionsPodBaseUrlResolver'),
      getDevice: id => nodes.getSpNode(id),
      ownedDeviceIds,
    });
    workerMessageOrigin = async scope => {
      const [owned, device, records] = await Promise.all([
        ownedDeviceIds(scope.webId), nodes.getSpNode(scope.deviceId), pairings.list(scope),
      ]);
      return confirmedRunDeviceOrigin(scope, owned, device, records);
    };
  } else if (localExecution && config.nodeId) {
    const publicUrl = config.publicUrl ?? config.solidBaseUrl;
    const origin = publicUrl && registeredRunDeviceOrigin(publicUrl);
    const resolvePod = config.managedRunPodAuthority?.resolveAdmission ?? container.resolve('aiConnectionsPodBaseUrlResolver');
    if (origin) {
      workerMessageOrigin = async scope => scope.deviceId === config.nodeId &&
        await resolvePod(scope.webId, scope.podIri) === scope.podIri ? origin : undefined;
    }
  }

  // 公共健康检查端点
  registerHealthRoutes(server);

  // Local identity is registered by the provisioning-state owner below.
  if (config.edition === 'cloud') {
    registerServiceInfoRoute(server, () => ({
      edition: config.edition, managed: false, publicUrl: config.publicUrl ?? config.solidBaseUrl,
    }));
  }

  // 共享路由
  registerSharedRoutes(container, server);

  // 根据 edition 注册专属路由
  if (config.edition === 'cloud') {
    registerCloudRoutes(container, server);
  } else {
    registerLocalRoutes(container, server);
    const taskDevices = container.resolve('installedTaskDevices', { allowUnregistered: true });
    if (localExecution?.receiver || acp || taskDevices) {
      const receiver: LocalRunDeliveryHandlerOptions = localExecution?.receiver ?? {
        podBaseUrlResolver: container.resolve('aiConnectionsPodBaseUrlResolver'),
        resolveDevice: async () => undefined,
      };
      registerLocalRunDeliveryRoute(server, {
        ...receiver,
        resolveNativeAcpPod: receiver.resolveNativeAcpPod ?? config.managedRunPodAuthority?.resolveAdmission,
        resolveAcpDevice: receiver.resolveAcpDevice ?? (acp ? (scope, executor) => acp.resolve(scope, executor) : undefined),
        gatewayProxySecret: config.gatewayAdminProxyAuthSecret,
        readAcpHistory: receiver.readAcpHistory ?? acp?.readSessionHistory.bind(acp),
        readApprovalDetail: receiver.readApprovalDetail ?? acp?.readApprovalDetail.bind(acp),
        checkAcpContinuation: receiver.checkAcpContinuation ?? acp?.checkContinuation.bind(acp),
        // The provider that owns the assigned runner re-leases the installation's
        // own task grant and reads through the device-bound store. The caller's
        // browser credential never becomes the execution authority.
        loadScheduledTask: receiver.loadScheduledTask
          ?? taskDevices?.loadScheduledTask.bind(taskDevices)
          ?? ((taskId, scope, auth) => container.resolve('chatKitStore')
            .loadCommittedTask(taskId, { userId: scope.webId, auth: { ...auth, authorizedPodUrl: scope.podIri } })),
        claimScheduledOccurrence: receiver.claimScheduledOccurrence ?? (async (reference, task, scope, auth) => {
          const admitted = await taskDevices?.occurrenceClaimContext(task, scope);
          const store = (admitted && container.resolve('managedDeviceTaskStore')) ?? container.resolve('chatKitStore');
          const context = admitted ?? { userId: scope.webId, auth: { ...auth, authorizedPodUrl: scope.podIri } };
          const claim = await store.claimScheduledTaskOccurrence?.({
            taskId: reference.taskId, schedule: reference.schedule, scheduledFor: reference.scheduledFor,
            owner: { kind: 'device', deviceId: scope.deviceId },
          }, context);
          return Boolean(claim && claim.status !== 'refused' &&
            claim.owner.kind === 'device' && claim.owner.deviceId === scope.deviceId);
        }),
        loadEventPayload: receiver.loadEventPayload
          ?? (taskDevices ? (event, scope) => Promise.resolve(taskDevices.loadEventPayload(event, scope)) : undefined),
        verifyAssignedTask: receiver.verifyAssignedTask ?? ((task, scope, auth) =>
          taskDevices?.verifyTaskAssignment(task, scope, { userId: scope.webId, auth: { ...auth, authorizedPodUrl: scope.podIri } })
            ?? Promise.resolve(false)),
        findScheduledReceipt: receiver.findScheduledReceipt
          ?? taskDevices?.findScheduledReceipt.bind(taskDevices),
      });
    }
  }
  if (localExecution?.close) {
    const close = localExecution.close;
    server.addShutdownHandler(close);
  }
  if (acp) server.addShutdownHandler(() => acp.close());

  // Scoped Solid Pod Proxy for agent invocation tokens (MUST be registered LAST)
  const podLookupRepository = container.resolve('podLookupRepo');
  const managedAuthority = config.managedRunPodAuthority;
  const managedHost = managedAuthority && container.resolve('managedDeviceSuperAgentHost');
  const managedStore = managedHost && container.resolve('managedDeviceTaskStore');
  if (podLookupRepository || managedHost) {
    registerPodInvocationProxyRoutes(server, {
      superAgentHost: container.resolve('superAgentHost'),
      store: container.resolve('chatKitStore'),
      workerMessageOrigin,
      resolveManagedOrchestration: managedAuthority && managedHost && managedStore
        ? async (webId, podIri) => await managedAuthority.ownsRemoteScope(webId, podIri)
          ? { superAgentHost: managedHost, store: managedStore } : undefined
        : undefined,
      podAccess: container.resolve('ownerPodAccess'),
      podBaseUrlResolver: async (webId) => {
        const pod = await podLookupRepository?.findByWebId(webId);
        return pod?.storageUrl ?? pod?.baseUrl;
      },
    });
  }
}

/**
 * 健康检查路由
 */
function registerHealthRoutes(server: ApiServer): void {
  server.get('/health', async (_req, res) => {
    res.statusCode = 200;
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ status: 'ok' }));
  }, { public: true });

  server.get('/ready', async (_req, res) => {
    res.statusCode = 200;
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ status: 'ready' }));
  }, { public: true });

  // One shell build serves the dashboard, status, network and settings entries: both HTML
  // entries render the same product shell, so they share one asset set under /settings/.
  const settingsStaticDir = path.resolve(PACKAGE_ROOT, 'static/settings');
  registerDashboardRoutes(server, { staticDir: settingsStaticDir });
  registerSettingsRoutes(server, { staticDir: settingsStaticDir });
  // The callback entry is part of the settings build (one browser engine, one asset set), so its
  // HTML and theme bootstrap are served from the settings directory.
  registerAuthCallbackRoutes(server, { staticDir: settingsStaticDir });
}

/**
 * 共享路由 (cloud 和 local 都有)
 */
function registerSharedRoutes(
  container: AwilixContainer<ApiContainerCradle>,
  server: ApiServer,
): void {
  const nodeRepo = container.resolve('nodeRepo') as EdgeNodeRepository;
  const chatService = container.resolve('chatService');
  const chatKitService = container.resolve('chatKitService');
  const chatKitStore = container.resolve('chatKitStore');
  const runExecutionBackend = container.resolve('runExecutionBackend');
  const matrixStore = container.resolve('matrixStore');
  const clientReconcilerCoordinator = container.resolve('clientReconcilerCoordinator');
  const inngestTaskScheduler = container.resolve('inngestTaskScheduler');
  const inngestRuntimeConfig = container.resolve('inngestRuntimeConfig');
  const rdfStorageStatsService = container.resolve('rdfStorageStatsService');
  const rdfEngine = container.resolve('rdfEngine', { allowUnregistered: true });
  const rdfSearchIndexingService = container.resolve('rdfSearchIndexingService', { allowUnregistered: true });
  const ownerPodAccess = container.resolve('ownerPodAccess');
  const aiConnectionInvocationKeyIssuer = container.resolve('aiConnectionInvocationKeyIssuer');
  const providerConnectService = container.resolve('providerConnectService');
  const providerQuotaService = container.resolve('providerQuotaService', { allowUnregistered: true });
  const providerModelsService = container.resolve('providerModelsService', { allowUnregistered: true });
  const providerModelSelectionService = container.resolve('providerModelSelectionService', { allowUnregistered: true });
  const providerCustomModelsService = container.resolve('providerCustomModelsService', { allowUnregistered: true });
  const config = container.resolve('config') as ApiContainerConfig;
  const aiClientConfigurationService = resolveAiClientConfigurationService(container, config);
  const ddnsManager = container.resolve('ddnsManager', { allowUnregistered: true });
  const dnsProvider = container.resolve('dnsProvider', { allowUnregistered: true });
  const dnsCoordinator = container.resolve('dnsCoordinator', { allowUnregistered: true });
  const localTunnelProvider = container.resolve('localTunnelProvider', { allowUnregistered: true });
  const cloudTunnelProvider = container.resolve('tunnelProvider', { allowUnregistered: true });
  const tunnelProvider = localTunnelProvider ?? cloudTunnelProvider;
  const edgeCertificateBridge = createDynamicEdgeCertificateBridge(config);
  const certificateCapability = createCertificateCapability(
    container.resolve('certificateManager', { allowUnregistered: true }),
    container.resolve('acmeCertificateManager', { allowUnregistered: true }),
    container.resolve('clusterCertificateManager', { allowUnregistered: true }),
    edgeCertificateBridge,
  );
  const podLookupRepository = container.resolve('podLookupRepo');
  const accountRoleRepository = container.resolve('accountRoleRepo', { allowUnregistered: true });
  if (!podLookupRepository) {
    throw new Error('Pod settings route requires podLookupRepo');
  }

  registerEdgeNodeSignalRoutes(server, {
    repository: nodeRepo,
    dnsCoordinator: container.resolve('dnsCoordinator', { allowUnregistered: true }) as any,
    healthProbeService: container.resolve('healthProbeService', { allowUnregistered: true }) as any,
  });
  registerReachabilityRoutes(server, {
    repository: nodeRepo,
    baseStorageDomain: config.subdomain?.baseStorageDomain,
    apiBaseUrl: config.cloudApiEndpoint ?? process.env.CSS_BASE_URL,
    canAccessNode: createPodOwnershipNodeAccessResolver(podLookupRepository),
  });
  registerNodeRoutes(server, { repository: nodeRepo });
  const deviceAuthSolidBaseUrl = config.solidBaseUrl
    ?? config.publicUrl
    ?? process.env.CSS_BASE_URL
    ?? `http://${config.host === '0.0.0.0' ? '127.0.0.1' : config.host}:${config.port}`;
  registerCliDeviceAuthRoutes(server, {
    publicBaseUrl: config.publicUrl ?? config.solidBaseUrl,
    solidBaseUrl: deviceAuthSolidBaseUrl,
    redisUrl: config.redisUrl,
  });
  const aiGatewayService = container.resolve('aiGatewayService');
  if (aiGatewayService) {
    registerChatRoutes(server, {
      chatService,
      aiGatewayService,
      acceptanceEndpointsEnabled: process.env.XPOD_ACCEPTANCE_ENDPOINTS_ENABLED === 'true',
    });
    registerEmbeddingRoute(server, container.resolve('vectorService'));
  }
  registerChatKitRoutes(server, { chatKitService });
  registerChatKitV1Routes(server, {
    store: chatKitStore,
    loadItemsForThread: (...args) => chatKitService.loadItemsForThread(...args),
  });
  const installedPiExecution = container.resolve('installedLocalRunExecution');
  const installedPiRecovery = installedPiExecution?.toolRecovery;
  const runLiveStepBuffer = container.resolve('runLiveStepBuffer');
  registerRunRoutes(server, {
    runStore: chatKitStore,
    liveStepBuffer: runLiveStepBuffer,
    notifyCancellation: installedPiExecution?.notifyCancellation,
    publishPending: (pending, owner, context) => chatKitStore.publishPendingLocalRun(pending, owner, context),
    // A bodyless manual occurrence names a Task instead of a Run, so exactly that request reads
    // the canonical Task from the same authoritative Pod context it publishes with.
    loadTask: (taskId, context) => chatKitStore.loadTask(taskId, context),
    ...(installedPiRecovery ? {
      // One public route scope: the installed writer resolves its own enrolled device and reads the
      // Run with that binding's authorized Pod context; the caller never supplies a device, task,
      // native identifier or Pod credential.
      toolRecovery: {
        open: input => installedPiRecovery(input),
      },
    } : {}),
  });
  registerSwarmPeerSignalingRoutes(server, {
    service: container.resolve('swarmPeerSignalingService'),
  });
  const taskDevices = container.resolve('installedTaskDevices', { allowUnregistered: true });
  const acpDevices = container.resolve('installedAcpDevices', { allowUnregistered: true });
  const managedDeviceTaskService = container.resolve('managedDeviceTaskService');
  // A manual start of a Task already assigned to this installation. Only an
  // admitted device/Pod scope and its exact active grant may name the Task;
  // once assigned, a refused assignment is an error rather than a fallback to
  // the deployment store, which would execute it on another host.
  const runAssignedTask = taskDevices && managedDeviceTaskService && config.nodeId
    ? createAssignedTaskRunner(taskDevices, managedDeviceTaskService, config.nodeId)
    : undefined;
  registerTaskRoutes(server, {
    taskService: container.resolve('taskService'), runStore: chatKitStore,
    liveStepBuffer: runLiveStepBuffer,
    listTaskExecutors: taskDevices && (context => taskDevices.taskExecutors(context)),
    ...(acpDevices ? {
      setTaskConcurrency: (maxConcurrentRuns, context) =>
        acpDevices.setMaxConcurrentRunsForOwner(maxConcurrentRuns, context),
    } : {}),
    resolveDeviceTaskCreation: managedDeviceTaskService && (async (context, deviceId) => {
      const taskAgent = await taskDevices?.resolveDeviceTaskCreation(context, deviceId);
      return taskAgent && { ...taskAgent, service: managedDeviceTaskService };
    }),
    ...(runAssignedTask ? { runAssignedTask } : {}),
    submitDeviceEvent: taskDevices && (async (event, context) => {
      const { reference, confirmed } = await taskDevices.stageTaskEvent(event, context);
      if (confirmed) return { event: reference, delivery: 'accepted' as const };
      try {
        // The inline scheduler cannot replay the caller's DPoP proof, so materialize under the
        // verified source-device context instead. Without that context the event stays durably
        // staged and the source device's recovery loop retries it.
        const managedContext = reference.sourceDeviceId
          ? await taskDevices.managedTaskContext(context, reference.sourceDeviceId)
          : undefined;
        if (!managedContext) return { event: reference, delivery: 'pending' as const };
        await container.resolve('inngestTaskScheduler').materializeEventTasks({ eventName: event.eventName, reference, context: managedContext });
        const staged = await taskDevices.readStagedEvent(event.eventName, reference, context);
        return { event: reference, delivery: staged.confirmed ? 'accepted' as const : 'pending' as const };
      } catch {
        // The source already committed. Its device recovery loop retries the same event.
        return { event: reference, delivery: 'pending' as const };
      }
    }),
    resolveExecutionContext: (task, context) => task.authBinding ? container.resolve('taskAuthBindingService').resolveRunContext(task.authBinding.id, context) : Promise.resolve(undefined),
  });
  const matrixPodResolver = createMatrixPodResolver(podLookupRepository);
  const matrixServerName = (() => {
    try {
      return new URL(process.env.CSS_BASE_URL ?? '').host || undefined;
    } catch {
      return undefined;
    }
  })();
  const grantRoomMemberAccess = createOwnerRoomMemberAccessGranter({
    podAccess: ownerPodAccess,
    matrixStore,
    serverName: matrixServerName,
  });
  registerMatrixRoutes(server, { store: matrixStore, resolvePodUrl: matrixPodResolver, baseUrl: process.env.CSS_BASE_URL });
  registerMatrixInviteRoutes(server, {
    store: matrixStore,
    inviteStore: container.resolve('matrixInviteStore'),
    resolvePodUrl: matrixPodResolver,
    baseUrl: process.env.CSS_BASE_URL,
    grantRoomMemberAccess,
  });
  registerAgentWakeRoutes(server, {
    service: new AgentWakeRuntimeService(container.resolve('serverGroupReconcilerService').getQueue(), matrixStore),
    resolveContext: request => resolveMatrixContext(request, matrixPodResolver),
  });
  registerCoordinationRoutes(server, { clientReconcilerCoordinator });
  registerRdfStatsRoutes(server, {
    rdfStorageStatsService,
  });
  registerAiGatewayManagementRoutes(server, {
    deployment: config.edition,
    podBaseUrlResolver: container.resolve('aiConnectionsPodBaseUrlResolver'),
    connectService: providerConnectService,
    quotaService: providerQuotaService,
    modelsService: providerModelsService,
    providerModelSelectionService,
    customModelsService: providerCustomModelsService,
    aiClientConfiguration: aiClientConfigurationService?.capability(),
    aiConnectionInvocationKeyIssuer,
    deploymentBuiltin: container.resolve('deploymentBuiltinConnection', { allowUnregistered: true }) ?? undefined,
  });
  registerAiClientConfigurationRoutes(server, {
    service: aiClientConfigurationService,
  });
  registerTaskCredentialRoutes(server, {
    taskCredentials: container.resolve('taskCredentialStore', { allowUnregistered: true }),
    clientCredentialIssuer: config.solidBaseUrl ?? config.publicUrl,
    validateClientCredential: (apiKey) => container.resolve('authenticator').authenticate({
      headers: { authorization: `Bearer ${apiKey}` },
      method: 'POST',
      url: '/api/ai/task-credentials',
    } as IncomingMessage),
  });
  const notificationOrigin = config.publicUrl ?? config.solidBaseUrl ?? process.env.CSS_BASE_URL ?? `http://${config.host === '0.0.0.0' ? '127.0.0.1' : config.host}:${config.port}`;
  registerDeviceNotificationRuntime(server, {
    origin: notificationOrigin,
    redisUrl: config.redisUrl,
    internalAuthSecret: config.gatewayAdminProxyAuthSecret,
    authorizeTopic: createOwnerOnlyNotificationTopicAuthorizer(notificationOrigin),
  });
  registerSystemNotificationRoutes(server, {
    publicOrigin: notificationOrigin,
    dataDir: process.env.CSS_ROOT_FILE_PATH?.trim() || undefined,
    runtime: container.resolve('systemNotificationRuntime', { allowUnregistered: true }),
  });
  registerPodSettingsRoutes(server, {
    podLookupRepository,
    usageRepo: new UsageRepository(container.resolve('db')),
    aiConnectionStatusReader: new DrizzlePodAiConnectionsStatusReader(ownerPodAccess, config.edition),
  });
  const hostSessionSyncService = new HostSessionSyncService({
    podAccess: ownerPodAccess,
    podBaseUrlResolver: container.resolve('aiConnectionsPodBaseUrlResolver'),
  });
  const hostSessionContinueBroker = new HostSessionContinueBroker({
    localDeviceId: config.edition !== 'cloud' ? config.nodeId : undefined,
  });
  server.addShutdownHandler(() => hostSessionContinueBroker.close());
  const hostSessionNodeAuth = config.edition === 'cloud'
    ? new NodeTokenAuthenticator({ repository: nodeRepo })
    : undefined;
  const hostSessionOwnedDeviceIds = config.edition === 'cloud'
    ? async (webId: string) => {
      const owned = await podLookupRepository.findAllByWebId(webId);
      return [...new Set(owned.flatMap((pod) => [pod.edgeNodeId, pod.nodeId]).filter((id): id is string => id !== undefined))];
    }
    : undefined;
  const hostSessionLogger = getLoggerFor('HostSessionCatalog');
  let shuttingDownHostSessionRedis = false;
  const hostSessionCatalogRedis = config.redisUrl
    ? new Redis(config.redisUrl, { lazyConnect: true, maxRetriesPerRequest: 2 })
    : undefined;
  if (hostSessionCatalogRedis) {
    attachRedisClientErrorHandler(hostSessionCatalogRedis, {
      logger: hostSessionLogger,
      label: 'HostSessionCatalog',
      isShuttingDown: () => shuttingDownHostSessionRedis,
    });
    server.addShutdownHandler(async () => {
      shuttingDownHostSessionRedis = true;
      await closeRedisClient(hostSessionCatalogRedis, {
        logger: hostSessionLogger,
        label: 'HostSessionCatalog',
      });
    });
  }
  const hostSessionCatalog = hostSessionCatalogRedis
    ? new RedisHostSessionCatalogStore({ client: hostSessionCatalogRedis })
    : new InMemoryHostSessionCatalogStore();
  // Cloud mode never registers DirectHttpTransport unconditionally. Direct HTTP
  // remains available as a pluggable HostRpcTransport (with SSRF guard + DNS
  // pinning) for explicit router wiring.
  const hostSessionRouter = new HostTransportRouter([
    new CloudBrokerRelayTransport({ broker: hostSessionContinueBroker }),
  ]);
  const hostSessionDataPlane = new HostSessionDataPlane({
    catalog: hostSessionCatalog,
    router: hostSessionRouter,
    ownedDeviceIds: hostSessionOwnedDeviceIds,
  });
  const hostSessionWebRtcSignaling = new InMemoryWebRtcSignalingStore();
  const hostSessionDirectEndpoints = new InMemoryDirectEndpointStore();
  registerHostSessionRoutes(server, {
    service: hostSessionSyncService,
    dataPlane: hostSessionDataPlane,
    continueService: new HostSessionContinueService({
      syncService: hostSessionSyncService,
      broker: hostSessionContinueBroker,
    }),
    broker: hostSessionContinueBroker,
    nodeAuth: hostSessionNodeAuth,
    ownedDeviceIds: hostSessionOwnedDeviceIds,
    webrtcSignaling: hostSessionWebRtcSignaling,
    directEndpoints: hostSessionDirectEndpoints,
  });
  const aiConfigStore = new DrizzlePodAiConfigStore({
    podAccess: ownerPodAccess,
  });
  const ftsRebuildAvailable = Boolean(ownerPodAccess && rdfEngine?.indexTextSource);
  const vectorRebuildAvailable = Boolean(ownerPodAccess && rdfSearchIndexingService && aiGatewayService);
  const indexPodFetch = async (owner: { webId: string; podUrl: string }) => {
    const trustedFetch = await ownerPodAccess.getPodFetch(owner.webId, {
      podBaseUrl: owner.podUrl,
      taskCredential: { ownerGrant: true },
    });
    if (!trustedFetch) throw new Error('service_access_missing');
    return trustedFetch;
  };
  const rebuildFts = async (
    owner: { webId: string; podUrl: string }, step: PodSearchIndexRebuildStep, job: IndexRebuildRunContext,
  ) => {
    // Background work uses the owner's task-layer grant: the rebuild is exactly the kind of run
    // that happens while nobody is watching.
    const trustedFetch = await indexPodFetch(owner);
    if (!rdfEngine?.indexTextSource) throw new Error('fts_rebuild_unavailable');
    const result = await new PodSearchIndexRebuilder({
      trustedFetch,
      indexTextSource: async (source, text) => {
        await job.assertActive();
        await rdfEngine.indexTextSource!(source, text);
      },
    }).rebuildText(owner, step, job.checkpoints.fts);
    if (result.failed > 0) throw new Error('fts_rebuild_incomplete');
  };
  const rebuildVector = async (
    owner: { webId: string; podUrl: string }, step: PodSearchIndexRebuildStep, job: IndexRebuildRunContext,
  ) => {
    const trustedFetch = await indexPodFetch(owner);
    if (!rdfSearchIndexingService || !aiGatewayService) throw new Error('vector_rebuild_unavailable');
    const result = await new PodSearchIndexRebuilder({
      trustedFetch,
      indexVectorSource: async (source, text) => {
        const bound = await job.indexConnection();
        const ref = bound ? undefined : (await aiConfigStore.readForTask(owner)).models.embeddingModel;
        const target = bound ?? (ref ? parseEmbeddingModelRef(ref) : undefined);
        const selection = target ? await aiGatewayService.resolveIndexEmbedding(owner, target, bound) : undefined;
        if (!selection) throw new IndexRebuildDeferred('embedding_connection_unavailable');
        if (!bound) await job.bindIndexConnection(selection.binding);
        const admitted = await aiGatewayService.runIndexRequest(owner.webId, selection.binding, async (signal) => {
          await job.assertActive();
          const executionSignal = job.executionSignal();
          return rdfSearchIndexingService.indexVectorSource({
            embeddingConfig: selection.config, source, text,
            embeddingRequest: {
              abortSignal: executionSignal ? AbortSignal.any([signal, executionSignal]) : signal,
              maxRetries: 0, maxParallelCalls: 1,
            },
            beforeWrite: () => job.assertActive(),
          });
        });
        if (!admitted) throw new IndexRebuildDeferred('embedding_budget_unavailable');
        const indexed = admitted.value;
        if (indexed.status === 'retryable') throw new IndexRebuildDeferred(indexed.reason, undefined, indexed.retryAt);
        if (indexed.status === 'skipped' &&
            (indexed.reason === 'embedding_authentication_failed' || indexed.reason === 'embedding_authorization_failed')) {
          throw new IndexRebuildDeferred('embedding_connection_unavailable');
        }
        if (indexed.status !== 'indexed') throw new Error(indexed.reason);
      },
    }).rebuildVector(owner, step, job.checkpoints.vector);
    if (result.failed > 0) throw new Error('vector_rebuild_incomplete');
  };
  const aiConfigLifecycle = inngestRuntimeConfig?.enabled && inngestRuntimeConfig.durableDelivery
    ? new InngestAiIndexRebuildService({
      client: runExecutionBackend.getClient(),
      jobs: new AiIndexRebuildJobStore(container.resolve('db')),
      verifyOwnerAccess: async (owner) => { await indexPodFetch(owner); },
      ...(ownerPodAccess && rdfSearchIndexingService && aiGatewayService ? {
        automatic: new RdfSearchAutomaticIndexing({
          repository: container.resolve('rdfSearchReconciliationRepository'),
          lookup: podLookupRepository,
          policy: aiConfigStore,
          gateway: aiGatewayService,
          indexing: rdfSearchIndexingService,
          getOwnerFetch: ({ webId, podUrl }) => ownerPodAccess.getPodFetch(webId, {
            podBaseUrl: podUrl, taskCredential: { ownerGrant: true },
          }),
        }),
      } : {}),
      executors: {
        ...(ftsRebuildAvailable ? { fts: rebuildFts } : {}),
        ...(vectorRebuildAvailable ? { vector: rebuildVector } : {}),
        ...(ftsRebuildAvailable && vectorRebuildAvailable ? { all: async (owner, step, checkpoints) => {
          await rebuildFts(owner, step, checkpoints);
          await rebuildVector(owner, step, checkpoints);
        } } : {}),
      },
      configurationVersion: async (owner) => (await aiConfigStore.read(owner)).updatedAt,
    }) : undefined;
  registerInngestRoutes(server, {
    backend: runExecutionBackend,
    taskScheduler: inngestTaskScheduler,
    indexFunctions: aiConfigLifecycle?.functions,
    runtimeConfig: inngestRuntimeConfig,
    gatewayAdminProxyAuthSecret: config.gatewayAdminProxyAuthSecret,
  });
  registerInProcessStaleRunWatchdog(server, {
    inngestRuntimeConfig,
    taskScheduler: inngestTaskScheduler,
  });
  registerAiConfigRoutes(server, {
    podLookupRepository,
    store: aiConfigStore,
    lifecycle: aiConfigLifecycle,
    embeddingModelPolicy: container.resolve('embeddingModelPolicy', { allowUnregistered: true }),
    embeddingModels: () => {
      const registry = container.resolve('gatewayProviderRegistry');
      return registry.listProviders().flatMap(provider => registry.listManagedEmbeddingModels(provider.id).map(model => ({ provider: provider.id, model: model.id })));
    },
    capabilities: () => ({
      textBackends: config.edition === 'cloud' && config.sparqlEndpoint ? ['postgres-fts'] : [],
      vectorBackends: config.edition === 'cloud' && config.sparqlEndpoint ? ['pgvector'] : ['vec'],
      rebuildSupported: Boolean(aiConfigLifecycle?.supportedTargets().length),
      rebuildTargets: aiConfigLifecycle?.supportedTargets() ?? [],
    }),
  });
  registerNetworkSettingsRoutes(server, {
    endpoint: () => resolveNetworkEndpoint(config),
    ...createAddressReaders({
      endpoint: () => resolveNetworkEndpoint(config),
      port: config.port,
      publicUrls: [
        config.publicUrl,
        config.activeTunnelProfile?.publicUrl,
      ],
    }),
    publicAddresses: createPublicAddressReader({
      configuredUrls: [
        config.publicUrl,
        config.activeTunnelProfile?.publicUrl,
      ],
      ddnsManager,
      tunnelProvider,
    }),
    dnsStatusReader: createDnsStatusReader({ ddnsManager, dnsProvider, dnsCoordinator }),
    tunnelStatusReader: createTunnelStatusReader(tunnelProvider),
    tlsStatusReader: certificateCapability?.tlsStatusReader,
    certificateRenewer: certificateCapability?.certificateRenewer,
    configurationStore: new NetworkEnvironmentConfigurationStore({
      read: readDurableAdminEnvironment,
      write: writeDurableAdminEnvironmentPatch,
    }),
    authorizer: createDeploymentNetworkSettingsAuthorizer({
      deployment: config.edition,
      accountRoleRepository,
    }),
    internalAdminAuthSecret: config.gatewayAdminProxyAuthSecret,
  });

  // Quota & Usage API (Business 对接)
  try {
    const quotaService = new DrizzleQuotaService({ identityDbUrl: config.databaseUrl });
    const usageRepo = new UsageRepository(container.resolve('db'));
    const ownershipResolver = createPodLookupUsageOwnershipResolver(podLookupRepository);
    registerQuotaRoutes(server, { quotaService, usageRepo, ownershipResolver, accountRoleRepository });
    registerUsageRoutes(server, { usageRepo, ownershipResolver });
    console.log('[Shared] Quota & Usage routes registered');
  } catch (error) {
    console.log(`[Shared] Quota & Usage routes not registered: ${error}`);
  }
}

type DeviceNotificationTopicAuthorizer = NonNullable<DeviceNotificationRuntimeOptions['authorizeTopic']>;

/**
 * Manual start for a Task this installation's own device was assigned.
 *
 * The only key to the Task is the admitted device/Pod/grant context resolved
 * here from the authenticated caller; a caller-supplied device, runner or Pod
 * never selects the execution host. A Task without an assignment keeps the
 * ordinary route, while an assigned Task that this device does not accept is
 * refused instead of being retried through the deployment store.
 */
function createAssignedTaskRunner(
  devices: InstalledTaskDevices,
  service: TaskService<StoreContext>,
  deviceId: string,
): NonNullable<TaskHandlerOptions['runAssignedTask']> {
  return async (caller, taskId, invocation) => {
    const admitted = await devices.managedTaskContext(caller, deviceId).catch(() => undefined);
    if (!admitted) return undefined;
    // Past admission the device-owned read is authoritative: a failure must not
    // be retried against the deployment store on this host.
    const task = await service.loadTask(taskId, admitted);
    if (taskExecutionDevice(task) === undefined) return undefined;
    if (!devices.acceptsManagedTask(task, admitted)) {
      throw new Error('Assigned task is not executable on this device');
    }
    return service.runNow(task.id, admitted, invocation);
  };
}

function createOwnerOnlyNotificationTopicAuthorizer(origin: string): DeviceNotificationTopicAuthorizer {
  return async ({ identity, topic }) => {
    // Owner-only fallback until a shared Solid Read permission reader is available for runtime injection.
    // This is not a full WebACL/ACP authorization decision.
    return topic.startsWith(new URL(`/${identity.localPart}/`, origin).toString());
  };
}

function resolveAiClientConfigurationService(
  container: AwilixContainer<ApiContainerCradle>,
  config: ApiContainerConfig,
): AiClientConfigurationService | undefined {
  const injected = container.resolve('aiClientConfigurationService', { allowUnregistered: true });
  if (injected) return injected;
  const capability = config.aiClientConfiguration;
  if (!capability?.enabled || capability.authority !== 'local-filesystem') {
    return undefined;
  }
  return new AiClientConfigurationService({
    homeDir: capability.homeDir,
    backupRoot: capability.backupRoot,
  });
}

function createDynamicEdgeCertificateBridge(config: ApiContainerConfig): unknown {
  const bridgeId = resolveEdgeNodeCertificateCapabilityBridgeId({
    nodeId: config.nodeId,
    baseUrl: config.solidBaseUrl ?? config.publicUrl,
  });
  if (!bridgeId) {
    return undefined;
  }
  return {
    readCertificateStatus: async () => {
      return await findEdgeNodeCertificateCapabilityBridge(bridgeId)?.readCertificateStatus()
        ?? { supported: false, status: 'unsupported' };
    },
    renewCertificate: async () => {
      const bridge = findEdgeNodeCertificateCapabilityBridge(bridgeId);
      if (!bridge) {
        throw Object.assign(new Error('Certificate runtime is not available.'), {
          statusCode: 503,
          code: 'certificate_renewal_unavailable',
        });
      }
      return await bridge.renewCertificate();
    },
    isAvailable: async () => {
      return Boolean(await findEdgeNodeCertificateCapabilityBridge(bridgeId)?.isAvailable());
    },
  };
}

/**
 * Cloud 模式专属路由
 */
function registerCloudRoutes(
  container: AwilixContainer<ApiContainerCradle>,
  server: ApiServer,
): void {
  // 子域名管理 API (需要 SubdomainService)
  try {
    const subdomainService = container.resolve('subdomainService') as ApiContainerCradle['subdomainService'];
    if (subdomainService) {
      registerSubdomainRoutes(server, { subdomainService });
      console.log('[Cloud] Subdomain routes registered');
    }
  } catch {
    console.log('[Cloud] Subdomain routes not registered (service not available)');
  }

  // DDNS 服务
  try {
    const ddnsRepo = container.resolve('ddnsRepo', { allowUnregistered: true });
    const dnsProvider = container.resolve('dnsProvider', { allowUnregistered: true });
    const config = container.resolve('config') as ApiContainerConfig;

    if (ddnsRepo) {
      const baseStorageDomain = config.subdomain?.baseStorageDomain;
      if (baseStorageDomain) {
        registerDdnsRoutes(server, {
          ddnsRepo: ddnsRepo as any,
          dnsProvider: dnsProvider as any,
          defaultDomain: baseStorageDomain,
        });
        console.log(`[Cloud] DDNS routes registered (domain: ${baseStorageDomain})`);
      } else {
        console.log('[Cloud] DDNS routes not registered (no CSS_BASE_STORAGE_DOMAIN)');
      }
    }
  } catch {
    console.log('[Cloud] DDNS routes not registered (repo not available)');
  }

  // SP Provision API (SP 注册)
  try {
    const nodeRepo = container.resolve('nodeRepo') as EdgeNodeRepository;
    const config = container.resolve('config') as ApiContainerConfig;
    const baseUrl = process.env.CSS_BASE_URL || 'http://localhost:3000/';
    const baseStorageDomain = config.subdomain?.baseStorageDomain;
    const ddnsRepo = container.resolve('ddnsRepo', { allowUnregistered: true }) as any;
    const dnsProvider = container.resolve('dnsProvider', { allowUnregistered: true }) as any;
    const tunnelProvider = container.resolve('tunnelProvider', { allowUnregistered: true }) as any;
    const serviceTokenRepository = container.resolve('serviceTokenRepo');
    registerProvisionRoutes(server, {
      repository: nodeRepo,
      ddnsRepo,
      dnsProvider,
      tunnelProvider,
      serviceTokenRepository,
      baseUrl,
      baseStorageDomain,
      signalApiUrl: resolveCloudSignalApiUrl(config),
    });
    console.log(`[Cloud] Provision routes registered${baseStorageDomain ? ` (baseStorageDomain: ${baseStorageDomain})` : ''}`);
  } catch {
    console.log('[Cloud] Provision routes not registered (dependencies not available)');
  }
}

export function resolveCloudSignalApiUrl(
  config: Pick<ApiContainerConfig, 'cloudApiEndpoint' | 'publicUrl'>,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  return env.XPOD_PUBLIC_API_URL ?? config.cloudApiEndpoint ?? config.publicUrl;
}

// Sole definition lives in the pure helper so the auth wiring can share it
// without importing this HTTP route layer; re-exported for existing importers.
export { resolveLocalStorageProviderBaseUrl };

/**
 * Starts a lightweight single-flight in-process periodic watchdog timer when
 * durable Inngest delivery is disabled (e.g. local/desktop default) and hooks
 * its teardown into `server.addShutdownHandler`.
 */
export function registerInProcessStaleRunWatchdog(
  server: Pick<ApiServer, 'addShutdownHandler'>,
  options: {
    inngestRuntimeConfig?: { durableDelivery?: boolean };
    taskScheduler?: Pick<InngestTaskScheduler<StoreContext>, 'sweepAllStaleRuns'>;
    intervalMs?: number;
    bootDelayMs?: number;
  },
): InProcessWatchdogHandle | undefined {
  if (
    options.inngestRuntimeConfig?.durableDelivery === true
    || typeof options.taskScheduler?.sweepAllStaleRuns !== 'function'
  ) {
    return undefined;
  }
  const handle = startInProcessStaleRunWatchdog({
    sweep: () => options.taskScheduler!.sweepAllStaleRuns(),
    intervalMs: options.intervalMs,
    bootDelayMs: options.bootDelayMs,
  });
  server.addShutdownHandler(() => handle.stop());
  return handle;
}

/**
 * Local 模式专属路由
 */
function registerLocalRoutes(
  container: AwilixContainer<ApiContainerCradle>,
  server: ApiServer,
): void {
  const config = container.resolve('config') as ApiContainerConfig;
  registerLinxCapabilitiesRoutes(server);

  // DDNS state (托管式 Local 模式). One manager answers both the DDNS status
  // route and the admin reachability verdict, which must agree.
  const ddnsManager = resolveDdnsManager(container);
  // Admin API (配置管理、重启)
  registerAdminRoutes(server, {
    internalAdminAuthSecret: config.gatewayAdminProxyAuthSecret,
    ddnsManager,
  });
  try {
    registerAdminDdnsRoutes(server, {
      ddnsManager,
      internalAdminAuthSecret: config.gatewayAdminProxyAuthSecret,
    });
  } catch {
    // ignore
  }

  // 子域名客户端 API (通过 SubdomainClient 调用 Cloud)
  try {
    const subdomainClient = container.resolve('subdomainClient') as ApiContainerCradle['subdomainClient'];
    if (subdomainClient) {
      registerSubdomainClientRoutes(server, { subdomainClient });
      console.log('[Local] Subdomain client routes registered');
    }
  } catch {
    console.log('[Local] Subdomain client routes not registered (client not available)');
  }

  // Pod Provision API (SP 端，由调用方在 Cloud Account 资源锁外预创建 Pod)
  try {
    const config = container.resolve('config') as ApiContainerConfig;
    // rootDir: CSS 数据目录，默认 ./data
    const rootDir = process.env.CSS_ROOT_FILE_PATH || './data';
    // serviceToken 验证：从 SP 配置中读取
    const expectedServiceToken = config.serviceToken;

    if (expectedServiceToken) {
      const baseUrl = resolveLocalStorageProviderBaseUrl(config);
      const sparqlEndpoint = process.env.CSS_SPARQL_ENDPOINT || process.env.SPARQL_ENDPOINT;
      const identityDbUrl = process.env.CSS_IDENTITY_DB_URL || process.env.DATABASE_URL;
      const provisioningService = sparqlEndpoint && identityDbUrl
        ? new LocalPodProvisioningService({
          baseUrl,
          rootDir,
          sparqlEndpoint,
          identityDbUrl,
          rdfIndexPath: config.rdfIndexPath,
          oidcIssuer: process.env.SOLID_OIDC_ISSUER ?? config.oidcIssuer,
          authMode: config.authMode,
        })
        : undefined;

      registerPodManagementRoutes(server, {
        rootDir,
        internalAdminAuthSecret: config.gatewayAdminProxyAuthSecret,
        verifyServiceToken: async (token: string) => (
          token === expectedServiceToken
          || verifyServiceAccessToken(token, { serviceToken: expectedServiceToken }).valid
        ),
        receiptSigningSecret: deriveProvisionReceiptSecret(expectedServiceToken),
        provisioningService,
        podLookupRepository: container.resolve('podLookupRepo', { allowUnregistered: true }),
        storageProviderBaseUrl: baseUrl,
      });
      console.log(`[Local] Pod provision routes registered (/provision/pods, /provision/webids, ${provisioningService ? 'css-compatible' : 'directory-only'})`);
    } else {
      console.log('[Local] Pod provision routes not registered (serviceToken not configured)');
    }
  } catch (error) {
    console.log(`[Local] Pod provision routes not registered: ${error}`);
  }

  // SP 状态查询 (供 Linx 查询 SP 配置状态)
  try {
    const config = container.resolve('config') as ApiContainerConfig;
    const statusTunnelProvider = (container.resolve('localTunnelProvider', { allowUnregistered: true })
      ?? container.resolve('tunnelProvider', { allowUnregistered: true })) as TunnelProvider | undefined;
    const statusDdnsManager = resolveDdnsManager(container);
    const readPublicRoute = (): PublicRouteState => readLocalPublicRouteState(statusTunnelProvider, statusDdnsManager);
    registerProvisionStatusRoute(server, {
      cloudUrl: config.cloudApiEndpoint,
      nodeId: config.nodeId,
      nodeToken: config.nodeToken,
      serviceToken: config.serviceToken,
      publicUrl: process.env.XPOD_PUBLIC_URL ?? config.publicUrl ?? process.env.CSS_BASE_URL,
      publicUrlIsFallback: !(process.env.XPOD_PUBLIC_URL ?? config.publicUrl),
      spDomain: process.env.XPOD_SP_DOMAIN ?? config.spDomain,
      localPort: readPositiveInteger(
        process.env.XPOD_MAIN_PORT ?? process.env.CSS_PORT ?? process.env.XPOD_PORT ?? process.env.PORT,
      ),
      tunnelToken: process.env.CLOUDFLARE_TUNNEL_TOKEN
        ?? config.cloudflareTunnelToken
        ?? process.env.SAKURA_TUNNEL_TOKEN
        ?? config.sakuraTunnelToken
        ?? process.env.SAKURA_TOKEN,
      cloudBaseUrl: config.oidcIssuer || config.cloudApiEndpoint,
      provisionCode: process.env.XPOD_PROVISION_CODE ?? config.provisionCode,
      // A configured tunnel (or a DDNS record pointing at a public address)
      // only becomes a public route once it is proxy-ready; clients use this to
      // decide whether a canonical request can leave the machine at all.
      readPublicRoute,
      persistState: createLocalSetupProvisionStateWriter(
        config.localSetupPath,
        config.localSetupProviderId,
      ),
      // A client ranks access points by where it stands, so the node reports the
      // paths it can prove: its canonical public route, plus the tunnel endpoint
      // whenever a provider confirms one that is not simply the canonical URL.
      readAccessRoutes: () => {
        const status = statusTunnelProvider?.getStatus();
        const publicRoute = readPublicRoute();
        const publicUrl = process.env.XPOD_PUBLIC_URL ?? config.publicUrl ?? process.env.CSS_BASE_URL;
        return buildPublicAccessRoutes({
          canonicalUrl: publicUrl,
          publicRouteAvailable: publicRoute.available,
          publicRouteConfigured: publicRoute.configured,
          tunnelEndpoint: status?.endpoint ?? statusTunnelProvider?.getEndpoint(),
        });
      },
    });
    console.log('[Local] Provision status route registered (/provision/status)');
  } catch (error) {
    console.log(`[Local] Provision status route not registered: ${error}`);
  }
}

function readPositiveInteger(value: string | undefined): number | undefined {
  if (!value) {
    return undefined;
  }

  const parsed = Number.parseInt(value, 10);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : undefined;
}

/**
 * The DDNS manager is optional: a node without `XPOD_NODE_TOKEN` registers no
 * DDNS routes and reports its public route as unknowable rather than failed.
 */
/**
 * One answer to "does this node have a public entry": a tunnel provider, or a
 * DDNS record that points directly at a public address. The status route, the
 * heartbeat and the access routes all read it, so they cannot disagree.
 */
export function readLocalPublicRouteState(
  tunnelProvider: TunnelProvider | undefined,
  ddnsManager: Pick<DdnsManager, 'getStatus'> | undefined,
): PublicRouteState {
  if (tunnelProvider) {
    const status = tunnelProvider.getStatus();
    const endpoint = status.endpoint ?? tunnelProvider.getEndpoint();
    return {
      configured: true,
      available: Boolean(status.connected),
      ...(tunnelProvider.name ? { provider: tunnelProvider.name } : {}),
      ...(endpoint ? { endpoint } : {}),
    };
  }
  const ddns = ddnsManager?.getStatus();
  if (ddns?.allocated && ddns.mode === 'direct') {
    return { configured: true, available: true, provider: 'ddns' };
  }
  return { configured: false, available: false };
}

function resolveDdnsManager(container: AwilixContainer<ApiContainerCradle>): DdnsManager | undefined {
  try {
    return container.resolve('ddnsManager', { allowUnregistered: true }) as DdnsManager | undefined;
  } catch {
    return undefined;
  }
}

function resolveNetworkEndpoint(config: ApiContainerConfig): string {
  const configured = config.publicUrl
    ?? config.activeTunnelProfile?.publicUrl
    ?? config.solidBaseUrl
    ?? `http://${config.host === '0.0.0.0' ? '127.0.0.1' : config.host}:${config.port}/`;
  try {
    return new URL(configured).toString().replace(/\/+$/u, '') + '/';
  } catch {
    return `http://127.0.0.1:${config.port}/`;
  }
}
