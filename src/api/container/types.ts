import type { openManagedRunPodAuthority } from '../runs/ManagedRunPodBindings';
import type { RunProjectionScope } from '../runs/RunProjectionOutbox';
import type { PodBaseUrlResolver } from '../ai-gateway/pod/PodBaseUrlResolver';
/**
 * API Container 依赖类型定义
 *
 * 定义容器中注册的所有服务接口
 */

import type { DeploymentBuiltinConnection } from '../ai-gateway/builtin/DeploymentBuiltinConnection';
import type { ApiServer } from '../ApiServer';
import type { AuthMiddleware } from '../middleware/AuthMiddleware';
import type { Authenticator } from '../auth/Authenticator';
import type { SolidSessionFactory } from '../auth/SolidSessionFactory';
import type { SecretCellVault } from '../../security/secret-cell';
import type { TaskCredentialStore } from '../tasks/TaskCredentialStore';
import type { PodInterfaceKeyMigrationResult } from '../tasks/PodInterfaceKeyMigration';
import type { EdgeNodeRepository } from '../../identity/drizzle/EdgeNodeRepository';
import type { ServiceTokenRepositoryPort } from '../../identity/drizzle/ServiceTokenRepository';
import type { VercelChatService } from '../service/VercelChatService';
import type { SubdomainService } from '../../subdomain/SubdomainService';
import type { SubdomainClient } from '../../subdomain/SubdomainClient';
import type { DnsProvider } from '../../dns/DnsProvider';
import type { TunnelProvider } from '../../tunnel/TunnelProvider';
import type { ActiveTunnelProvider, TunnelProfile } from '../../tunnel/TunnelProfiles';
import type { AcmeCertificateManager } from '../../edge/acme/AcmeCertificateManager';
import type { ClusterCertificateManager } from '../../edge/acme/ClusterCertificateManager';
import type { EdgeNodeCertificateCapabilityBridge } from '../../edge/EdgeNodeCertificateCapabilityBridge';
import type { IdentityDatabase } from '../../identity/drizzle/db';
import type { DdnsRepository } from '../../identity/drizzle/DdnsRepository';
import type { PodLookupRepository } from '../../identity/drizzle/PodLookupRepository';
import type { AccountRoleRepository } from '../../identity/drizzle/AccountRoleRepository';
import type { ChatKitService, AiProvider } from '../chatkit';
import type { LocalChatKitHistory, LocalChatKitStart, LocalChatKitTurn } from '../chatkit/LocalPiThreadHistory';
import type { LocalPendingToolRecovery } from '../runs/PiDurableHarnessHost';
import type { ToolRecoveryDecision } from '../runs/PiDurableToolRecovery';
import type { RunRecordData } from '../runs/store';
import type { StoreContext } from '../chatkit/store';
import type { PodChatKitStore } from '../chatkit/pod-store';
import type { RuntimeHost } from '../../runtime/host/types';
import type { ProviderRegistry, EmbeddingService, EmbeddingModelPolicy } from '../../ai/service';
import type { VectorService } from '../service/VectorService';
import type { RdfSearchIndexingService } from '../service/RdfSearchIndexingService';
import type { RdfSearchReconciliationRepository } from '../../search/RdfSearchReconciliationRepository';
import type { RdfStorageStatsService } from '../service/RdfStorageStatsService';
import type { InlineRunExecutionBackend } from '../runs/InlineRunExecutionBackend';
import type { InstalledAcpDevices, LocalAcpInstallation } from '../runs/InstalledAcpDevices';
import type { ReplayTaskEvent } from '../runs/InstalledPiDevices';
import type { InstalledTaskScheduleProvider, InstalledTaskDevices } from '../runs/InstalledTaskDevices';
import type { CloudExecutionDevice } from '../runs/CloudExecutionDevice';
import type { CloudRunSlots } from '../runs/CloudExecutionAdmission';
import type { PodAgentProfileResolver } from '../runs/AgentProfileResolver';
import type { SuperAgentHost } from '../runs/SuperAgentHost';
import type { StaleRunWatchdog } from '../runs/StaleRunWatchdog';
import type { RunContextRetriever } from '../runs/RunExecutionBackend';
import type { EmbeddedInngestRuntimeConfig } from '../runs/EmbeddedInngestService';
import type { RunAuthContextRegistry } from '../runs/RunAuthContextRegistry';
import type { TaskAuthBindingService, TaskService, InngestTaskScheduler } from '../tasks';
import type { TaskServiceOptions } from '../tasks/TaskService';
import type { LocalRunDeliveryHandlerOptions } from '../handlers/LocalRunDeliveryHandler';
import type { PodMatrixStore } from '../matrix';
import type { ClientReconcilerCoordinator, ServerGroupReconcilerService } from '../reconciler';
import type { AuthMode } from '../../authorization/AuthMode';
import type { RdfEngineLike } from '../../storage/rdf';
import type { CredentialVault } from '../ai-gateway/credentials/CredentialVault';
import type { PodConnectedCredentialRepository, ProviderConnectService } from '../ai-gateway/connect';
import type { InstalledChatGptPlan } from '../ai-gateway/connect/InstalledChatGptPlan';
import type { ProviderQuotaService } from '../ai-gateway/quota';
import type { ProviderCustomModelsService, ProviderModelsService } from '../ai-gateway/models';
import type { AiGatewayService, GatewayCredentialStore } from '../ai-gateway/AiGatewayService';
import type { ProviderRuntimeRegistry } from '../ai-gateway/providers/ProviderRuntimeRegistry';
import type { ProviderHttpTransport } from '../service/provider-http-transport';
import type { ProviderRegistry as GatewayProviderRegistry } from '../ai-gateway/providers/ProviderRegistry';
import type { SessionAffinityStore } from '../ai-gateway/routing/SessionAffinityStore';
import type { AiConnectionsInvocationKeyIssuer } from '../ai-gateway/auth/AiConnectionsInvocationKeyIssuer';
import type { InvocationTokenCodec } from '../ai-gateway/auth/InvocationTokenCodec';
import type { OwnerPodAccess } from '../ai-gateway/pod/OwnerPodAccess';
import type { PodModelSelectionRepository } from '../ai-gateway/models/PodModelSelectionRepository';
import type { ProviderModelSelectionService } from '../ai-gateway/models/ProviderModelSelectionService';
import type { AiClientConfigurationService } from '../service/AiClientConfigurationService';

/** The minimal Run receipt the local tool-recovery entry may inspect. */
export type LocalRunToolRecoveryRun = Pick<RunRecordData, 'id' | 'runner' | 'deliveryState' | 'executionDeviceId'>;

/**
 * The verified caller selection a local tool-recovery entry opens.
 *
 * The caller proves the Solid WebID; the Pod is the exact root the browser selected. Neither is
 * a credential: the installed device must already be enrolled for this exact owner, Pod and local
 * device, and reads the Run with that binding's own authorized Pod context.
 */
export interface LocalRunToolRecoveryOpen {
  runId: string;
  webId: string;
  podIri: string;
}

/** One installed writer's tool-recovery surface for an already resolved Run scope. */
export interface LocalRunToolRecoveryEndpoint {
  /** The exact accepted Run read through the enrolled binding's own Pod context. */
  readonly run: LocalRunToolRecoveryRun;
  /** Live parked unverifiable tools; the caller supplies no native identity. */
  list(signal?: AbortSignal): Promise<readonly LocalPendingToolRecovery[] | undefined>;
  /** Decide one parked operation by its opaque reference. */
  decide(reference: string, decision: ToolRecoveryDecision): Promise<'delivered' | 'duplicate' | 'closed' | 'stale' | undefined>;
}

/**
 * 容器配置
 */
export interface ApiContainerConfig {
  /** 运行模式: cloud 持有密钥, local 调用远程 */
  edition: 'cloud' | 'local';

  /** API Server 端口 */
  port: number;

  /** API Server 主机 */
  host: string;

  /** API Server Unix socket 路径 */
  socketPath?: string;

  /** Runtime host implementation */
  runtimeHost?: RuntimeHost;

  /** Solid authorization mode used by CSS and SP-local Pod provisioning. */
  authMode: AuthMode;

  /** RDF term-id index used by CSS LDP structured reads. */
  rdfIndexPath?: string;

  /** 数据库连接 URL */
  databaseUrl: string;

  /** RDF/SPARQL facts database connection URL. */
  sparqlEndpoint?: string;

  /**
   * Where the task layer keeps its own credentials. Defaults to a sibling of the identity
   * database, so the two stores are separate files in local mode.
   */
  taskDatabaseUrl?: string;

  /**
   * Deployment root key material for secrets that must be encrypted at rest (task credentials).
   * Local file-backed SQLite defaults to a persistent private file once the container is created.
   * Other deployments without a factory report encrypted features unconfigured, never plaintext.
   */
  secretCellVaultFactory?: () => SecretCellVault;

  /** Route SPARQL reads through an installed native SPARQL provider. */
  rdfNativeSparqlEnabled?: boolean;

  /** Redis connection URL, used by embedded infrastructure such as Inngest in cloud mode. */
  redisUrl?: string;

  /** Embedded Inngest runtime configuration. */
  inngest?: {
    enabled: boolean;
    mode?: 'managed' | 'spawn';
    port?: number;
    host?: string;
    baseUrl?: string;
    eventKey?: string;
    signingKey?: string;
    binaryPath?: string;
    sqliteDir?: string;
  };

  /** Resolved runtime config passed from API bootstrap after starting/locating Inngest. */
  inngestRuntimeConfig?: EmbeddedInngestRuntimeConfig;

  /** Program-owned bindings from the installed local execution component. */
  localAcpInstallation?: LocalAcpInstallation;
  /** Exact, device-owned Cloud bindings for native Run execution only. */
  managedRunPodAuthority?: Awaited<ReturnType<typeof openManagedRunPodAuthority>>;

  /** Program-owned bindings from the installed local Pi component. */
  localRunExecution?: {
    /**
     * Start durable recovery. An installation that can confirm Cloud pairings also
     * accepts the authenticated node reconciler so a Pi-only mini refreshes its own
     * confirmed ownership without needing a reviewed ACP installation.
     *
     * The optional second callback replays staged task events through the
     * scheduler. It receives the stable reference, never a staged body, and the
     * caller re-reads the payload under its own authorization.
     */
    start?: (reconcilePairings?: (signal: AbortSignal) => Promise<void>, replayTaskEvent?: ReplayTaskEvent) => void;
    /**
     * Independently approve one pending Cloud pairing for this installation.
     *
     * Cloud proves owner/Pod/device/route over the authenticated node channel; the
     * receiving installation still refuses unless it has the exact active owner
     * grant and its own verified scope. It creates no token and no model choice.
     */
    approvesRemotePairing?: (scope: RunProjectionScope, signal: AbortSignal) => Promise<boolean>;
    taskWorkspace?: (context: StoreContext) => Promise<{
      deviceId: string; piWorkspace: string; continuesPi?: true; acceptsManagedSchedules?: true;
    } | undefined>;
    notifyCancellation?: (context: StoreContext) => Promise<void>;
    receiver?: LocalRunDeliveryHandlerOptions;
    /**
     * Schedule-only surface of this installation. The API selects Pi by the
     * persisted `pi:pi` runner and this provider still proves its own device,
     * Pod, pairing and matching grant before admitting the Task.
     */
    schedule?: InstalledTaskScheduleProvider;
    chatHistory?: LocalChatKitHistory<StoreContext>;
    chatStart?: LocalChatKitStart<StoreContext>;
    chatTurn?: LocalChatKitTurn<StoreContext>;
    resolveScheduledDevice?: TaskServiceOptions<StoreContext>['resolveScheduledDevice'];
    /**
     * Open the writable local entry for one accepted `pi:pi` Run of this installation's device.
     *
     * The implementation resolves an existing enrollment for the exact WebID, selected Pod and
     * local device, reads the exact accepted Run through that binding's own authorized Pod context,
     * and only then exposes list/decide. It never enrolls and never uses the caller's credential.
     */
    toolRecovery?: (input: LocalRunToolRecoveryOpen) => Promise<LocalRunToolRecoveryEndpoint | undefined>;
    close?: () => void | Promise<void>;
  };

  /** CORS 允许的源 */
  corsOrigins: string[];

  /** CSS Token 端点 */
  cssTokenEndpoint: string;
  solidBaseUrl?: string;
  /** Published API endpoint from XPOD_API_BASE_URL; distinct from the Solid identity origin. */
  apiBaseUrl?: string;
  /** Captured CSS filesystem root for this runtime, independent of later process.env changes. */
  solidRootFilePath?: string;

  /** Stateless AI Connections invocation token signing config. */
  aiConnectionInvocationSecret?: string;
  aiConnectionInvocationKeyId?: string;
  aiConnectionPreviousInvocationSecrets?: Array<{ kid: string; secret: string }>;
  aiGatewaySessionAffinitySecret?: string;

  /** Runtime-generated secret used only between GatewayProxy and the internal API server for admin ingress evidence. */
  gatewayAdminProxyAuthSecret?: string;

  /** Local filesystem host capability for AI coding-client configuration. Disabled unless explicitly injected. */
  aiClientConfiguration?: {
    enabled: boolean;
    homeDir: string;
    backupRoot?: string;
    authority: 'local-filesystem';
  };
  /** Platform signing secret for short-lived provider Connect attempts. */
  aiGatewayConnectSigningSecret?: string;
  /** Xpod-issued Kimi OAuth integration. Both values must be server-side configured. */
  aiGatewayKimiOAuthIntegrationId?: string;
  aiGatewayKimiOAuthClientId?: string;
  /** Override for the models.dev provider catalog endpoint (tests and controlled deployments). */
  aiGatewayModelsDevUrl?: string;
  /** Optional legacy SecretCell reader used only to migrate existing encrypted Pod credentials. */
  secretCellCredentialVaultFactory?: () => CredentialVault;
  /** Explicit provider endpoint overrides for controlled deployments and local E2E fixtures. */
  aiGatewayProviderBaseUrls?: Partial<Record<'openai', string>>;

  /** 子域名功能配置 (cloud 模式) */
  subdomain?: {
    /** 节点域名根域名 (如 undefineds.site)，有值即启用子域名功能 */
    baseStorageDomain?: string;
    cloudflareAccountId?: string;
    cloudflareApiToken?: string;
    tencentDnsSecretId?: string;
    tencentDnsSecretKey?: string;
  };

  /** Cloud API 端点 (local 托管式，调用 cloud 的子域名 API) */
  cloudApiEndpoint?: string;

  /** 节点 ID (local 托管式) */
  nodeId?: string;

  /** 节点 Token (local 托管式，调用 Cloud API 的认证) */
  nodeToken?: string;

  /** Local SP service token（Cloud 回调 Local、Local 服务级 API 的唯一服务凭据） */
  serviceToken?: string;

  /** 已签发的 provisionCode（Local 首次注册/刷新后持久化恢复） */
  provisionCode?: string;

  /** Local canonical public URL（通常来自 CSS_BASE_URL，也可从 setup 恢复） */
  publicUrl?: string;

  /** Cloud 分配或用户指定的 SP 域名 */
  spDomain?: string;

  /** Local setup/provision 状态文件路径 */
  localSetupPath?: string;

  /** Local setup/provision 状态文件中的 provider key */
  localSetupProviderId?: string;

  /** OIDC Issuer URL (local 托管式，使用 Cloud IdP) */
  oidcIssuer?: string;

  /** Active tunnel provider after resolving profile selection. */
  tunnelProvider?: ActiveTunnelProvider;

  /** Recorded tunnel profiles. Only tunnelActiveProfileId/activeTunnelProfile takes effect at runtime. */
  tunnelProfiles?: TunnelProfile[];

  /** Selected tunnel profile id. */
  tunnelActiveProfileId?: string;

  /** Selected tunnel profile. */
  activeTunnelProfile?: TunnelProfile;

  /** Cloudflare Tunnel Token (local 托管式/自管式，启动 cloudflared) */
  cloudflareTunnelToken?: string;

  /** SakuraFRP Tunnel Token (SAKURA_TUNNEL_TOKEN；local 托管式/自管式，启动 frpc) */
  sakuraTunnelToken?: string;

  /** ngrok authtoken (local only; not sent to Cloud). */
  ngrokAuthToken?: string;

  /** Fixed ngrok endpoint/custom domain, e.g. https://example.ngrok-free.dev. */
  ngrokUrl?: string;

  /** ngrok executable path. */
  ngrokPath?: string;

  /** frpc executable path (FRPC_BIN); the SakuraFrp build is required, not the generic one. */
  frpcPath?: string;

  /** 是否接受 Edge 节点注册 (cloud 模式) */
  edgeNodesEnabled?: boolean;
}

import { EdgeNodeDnsCoordinator } from '../../edge/EdgeNodeDnsCoordinator';
import { EdgeNodeHealthProbeService } from '../../edge/EdgeNodeHealthProbeService';
import { EdgeNodeCapabilityDetector } from '../../edge/EdgeNodeCapabilityDetector';
import { LocalNetworkManager } from '../../edge/LocalNetworkManager';
import { DdnsManager } from '../../edge/DdnsManager';

/**
 * 容器中注册的所有服务
 */
export interface ApiContainerCradle {
  // 配置
  config: ApiContainerConfig;

  // 核心服务
  db: IdentityDatabase;
  apiServer: ApiServer;
  authMiddleware: AuthMiddleware;
  authenticator: Authenticator;
  // 仓库
  nodeRepo: EdgeNodeRepository;
  serviceTokenRepo: ServiceTokenRepositoryPort;
  /**
   * Exchanges Solid client credentials for tokens, once per credential.
   *
   * Shared by inbound authentication and outbound Pod access so one credential yields one
   * exchange and keeps the key its token is bound to.
   */
  solidSessions: SolidSessionFactory;
  ownerPodAccess: OwnerPodAccess;
  /**
   * The task layer's credential store. Present only when the deployment has root key material:
   * a credential that cannot be encrypted is not stored at all.
   */
  taskCredentialStore?: TaskCredentialStore;
  /**
   * Moves rows out of the API-side owner-key table into the task layer. Defined only when the task
   * layer can store them; safe to call on every boot.
   */
  legacyPodKeyMigration?: () => Promise<PodInterfaceKeyMigrationResult>;
  invocationTokenCodec?: InvocationTokenCodec;
  aiConnectionInvocationKeyIssuer?: AiConnectionsInvocationKeyIssuer;
  aiConnectionsPodBaseUrlResolver: PodBaseUrlResolver;
  aiConnectionsCredentialRepository: PodConnectedCredentialRepository;
  installedChatGptPlan?: InstalledChatGptPlan;
  aiClientConfigurationService?: AiClientConfigurationService;
  providerConnectService: ProviderConnectService;
  providerQuotaService?: ProviderQuotaService;
  providerModelsService?: ProviderModelsService;
  podModelSelectionRepository: PodModelSelectionRepository;
  providerModelSelectionService: ProviderModelSelectionService;
  providerCustomModelsService?: ProviderCustomModelsService;
  gatewayProviderAuthorizationRegistry: GatewayProviderRegistry;
  gatewayProviderRegistry: GatewayProviderRegistry;
  gatewayCredentialStore: GatewayCredentialStore;
  platformGatewayConfiguration?: import('../ai-gateway/credentials/PlatformGatewayCredentialStore').PlatformGatewayConfiguration;
  gatewayRuntimeRegistry: ProviderRuntimeRegistry;
  providerHttpTransport: ProviderHttpTransport;
  platformHttpTransport: ProviderHttpTransport;
  gatewaySessionAffinityStore: SessionAffinityStore;
  aiGatewayService?: AiGatewayService;
  /** Cloud only: deployment-owned `linx` / `linx-lite` connection (null when DEFAULT_API_* is unset). */
  deploymentBuiltinConnection?: DeploymentBuiltinConnection | null;

  // 业务服务
  chatService: VercelChatService;

  // ChatKit 服务 (OpenAI ChatKit 协议)
  chatKitStore: PodChatKitStore;
  installedLocalRunExecution?: ApiContainerConfig['localRunExecution'];
  installedAcpDevices?: InstalledAcpDevices;
  /** Single server-owned selection across this installation's Pi and ACP executors. */
  installedTaskDevices?: InstalledTaskDevices;
  /** Cloud only: the deployment's hosted execution device and its single admission point. */
  cloudExecutionDevice?: CloudExecutionDevice;
  /** Hosted Runs currently executing on this process, by account. */
  cloudRunSlots: CloudRunSlots;
  chatKitAiProvider: AiProvider;
  inngestRuntimeConfig: EmbeddedInngestRuntimeConfig | undefined;
  runAuthContextRegistry: RunAuthContextRegistry;
  rdfEngine: RdfEngineLike | undefined;
  runContextRetriever: RunContextRetriever<StoreContext> | undefined;
  rdfSearchIndexingService: RdfSearchIndexingService | undefined;
  rdfSearchReconciliationRepository: RdfSearchReconciliationRepository;
  agentProfileResolver: PodAgentProfileResolver<StoreContext>;
  superAgentHost: SuperAgentHost<StoreContext>;
  managedDeviceSuperAgentHost?: SuperAgentHost<StoreContext>;
  runExecutionBackend: InlineRunExecutionBackend;
  taskAuthBindingService: TaskAuthBindingService<StoreContext>;
  managedDeviceTaskStore?: PodChatKitStore;
  taskService: TaskService<StoreContext>;
  staleRunWatchdog: StaleRunWatchdog<StoreContext>;
  managedDeviceTaskService?: TaskService<StoreContext>;
  inngestTaskScheduler: InngestTaskScheduler<StoreContext>;
  chatKitService: ChatKitService<StoreContext>;
  systemNotificationRuntime: import('../handlers/SystemNotificationHandler').SystemNotificationRuntimeHandle;
  matrixStore: PodMatrixStore;
  clientReconcilerCoordinator: ClientReconcilerCoordinator;
  serverGroupReconcilerService: ServerGroupReconcilerService;
  providerRegistry: ProviderRegistry;
  embeddingService: EmbeddingService;
  /** Deployment embedding policy: cloud only allows models the gateway catalog provides. */
  embeddingModelPolicy: EmbeddingModelPolicy;
  vectorService: VectorService;
  rdfStorageStatsService: RdfStorageStatsService;

  // Cloud 模式: 身份服务
  ddnsRepo?: DdnsRepository;
  podLookupRepo?: PodLookupRepository;
  accountRoleRepo?: AccountRoleRepository;

  // 子域名相关 (可选，按 edition 注册)
  // Cloud 模式 或 Local 自管模式
  dnsProvider?: DnsProvider;
  dnsCoordinator?: EdgeNodeDnsCoordinator;
  healthProbeService?: EdgeNodeHealthProbeService;
  capabilityDetector?: EdgeNodeCapabilityDetector;
  localNetworkManager?: LocalNetworkManager;

  tunnelProvider?: TunnelProvider;
  subdomainService?: SubdomainService;
  // Local 托管式
  subdomainClient?: SubdomainClient;
  // Local 托管式 DDNS 管理
  ddnsManager?: DdnsManager;
  // Local 托管式/自管式 (启动 cloudflared)
  localTunnelProvider?: TunnelProvider;

  // Optional runtime certificate managers. Routes only enable TLS status/renewal
  // when one of these services is explicitly registered by the active profile.
  edgeNodeCertificateCapabilityBridge?: EdgeNodeCertificateCapabilityBridge;
  certificateManager?: unknown;
  acmeCertificateManager?: AcmeCertificateManager;
  clusterCertificateManager?: ClusterCertificateManager;
}
