import '../runtime/configure-drizzle-solid';
import { ensureSupportedBun } from '../runtime/compat/ensureSupportedBun';
import { asValue, type AwilixContainer } from 'awilix';
import { setGlobalLoggerFactory, getLoggerFor } from 'global-logger-factory';
import { ConfigurableLoggerFactory } from '../logging/ConfigurableLoggerFactory';
import { resolveLogFilePattern } from '../logging/log-file';
import { createApiContainer, loadConfigFromEnv, type ApiContainerConfig, type ApiContainerCradle } from './container';
import { registerRoutes } from './container/routes';
import { BackgroundServiceSupervisor } from './background-service-supervisor';
import type { AuthContext } from './auth/AuthContext';
import { OpenAuthMiddleware } from './middleware/OpenAuthMiddleware';
import type { AccountRoleRepository } from '../identity/drizzle/AccountRoleRepository';
import type { RuntimeHost } from '../runtime/host/types';
import { EmbeddedInngestService, type EmbeddedInngestRuntimeConfig } from './runs/EmbeddedInngestService';
import { autoProvisionFirstRunLocal } from '../provision/first-run-registration';
import path from 'node:path';
import { createReviewedAcpInstallation, nativeAcpRuntimeRoot, type ReviewedAcpInstallationOptions } from './runs/createReviewedAcpInstallation';
import { openManagedRunPodAuthority } from './runs/ManagedRunPodBindings';
import { createRunDevicePairingReconciler, registeredRunDeviceOrigin } from './runs/RunDevicePairing';
import { localPiStorageRoot } from './runs/createInstalledLocalPiExecution';
import { loadApprovedNativeAcpReview } from './runs/ApprovedNativeAcpReview';
import { createTaskCredentialSource } from './tasks/TaskCredentialStore';
import type { TaskEventReference } from './tasks/LocalTaskEventStore';
import type { StoreContext } from './chatkit/store';
import type { RunProjectionScope } from './runs/RunProjectionOutbox';
import {
  getClientCredentials,
  loadCredentials,
  normalizeBaseUrl,
  type HostHarnessScannerRegistry,
  type HostSessionWorkerAuth,
  type StoredCredentials,
} from '@undefineds.co/xpod-client';
import { loadOrGenerateDeviceId } from '../provision/device-id';
import {
  createCliSessionAuthHeaders,
  safeResolveCliPodIri,
  safeUrlOrigin,
  sanitizeHostSessionErrorMessage,
  startHostSessionBridge,
  type HostSessionBridgeHandle,
} from '../runtime/host-session-bridge';

export interface ApiHostSessionBridgeOptions {
  /** Allow starting the bridge when `process.env.VITEST` is set (for tests). */
  allowInVitest?: boolean;
  /** Optional fetch implementation (for tests). */
  fetchImpl?: typeof fetch;
  /** Optional scanner registry override (for tests). */
  hostSessionRegistry?: HostHarnessScannerRegistry;
  /** Optional homeDir override for host session scanning (for tests). */
  hostSessionHomeDir?: string;
  /** Host session sync scan interval in ms (default: 30_000). */
  hostSessionSyncIntervalMs?: number;
  /** Optional credentials loader override (for tests). */
  loadCredentialsImpl?: () => StoredCredentials | null;
}

export interface StartApiServiceOptions {
  config?: ApiContainerConfig;
  open?: boolean;
  authContext?: AuthContext;
  initializeLogger?: boolean;
  runtimeHost?: RuntimeHost;
  /** The reviewed local host package supplies executables and the workspace authority. */
  reviewedAcpInstallation?: Omit<ReviewedAcpInstallationOptions, 'storageRoot'>;
  /** Scan and sync local host harness sessions when connected to a remote Cloud (default: true). */
  syncHostSessions?: boolean;
  /** Optional overrides for the host-session bridge (primarily for tests). */
  hostSessionBridge?: ApiHostSessionBridgeOptions;
}

export interface ResolvedApiHostSessionBridgeConfig {
  gatewayUrl: string;
  deviceId: string;
  auth?: HostSessionWorkerAuth;
  issuer?: string;
  fallbackPodIri?: string;
}

/**
 * Determine whether `startApiService` should launch the shared host-session
 * bridge. Starts ONLY in `local` mode when sync is not disabled, not running
 * under Vitest (unless opted in), and a remote Cloud target + credentials exist.
 */
export function resolveApiHostSessionBridgeConfig(
  config: ApiContainerConfig,
  options: Pick<StartApiServiceOptions, 'syncHostSessions' | 'hostSessionBridge'> = {},
  env: NodeJS.ProcessEnv = process.env,
): ResolvedApiHostSessionBridgeConfig | undefined {
  if (config.edition !== 'local') {
    return undefined;
  }
  if (options.syncHostSessions === false || env.XPOD_SYNC_HOST_SESSIONS === '0') {
    return undefined;
  }
  if (env.VITEST && options.hostSessionBridge?.allowInVitest !== true) {
    return undefined;
  }

  const selfOrigins = new Set(
    [safeUrlOrigin(config.solidBaseUrl), safeUrlOrigin(config.publicUrl)].filter((v): v is string => Boolean(v)),
  );
  const cloudOrigin = safeUrlOrigin(config.cloudApiEndpoint) ?? safeUrlOrigin(config.oidcIssuer);
  if (!cloudOrigin || selfOrigins.has(cloudOrigin)) {
    return undefined;
  }

  if (config.nodeId && config.nodeToken) {
    return {
      gatewayUrl: cloudOrigin,
      deviceId: config.nodeId,
      auth: { type: 'node', nodeToken: config.nodeToken },
    };
  }

  const loadCreds = options.hostSessionBridge?.loadCredentialsImpl ?? loadCredentials;
  let current: StoredCredentials | null;
  try {
    current = loadCreds();
  } catch {
    return undefined;
  }
  if (!current || !getClientCredentials(current)) {
    return undefined;
  }
  if (safeUrlOrigin(current.url) !== cloudOrigin) {
    return undefined;
  }

  const deviceId = config.nodeId?.trim()
    || env.XPOD_NODE_ID?.trim()
    || (config.solidRootFilePath ? loadOrGenerateDeviceId(undefined, config.solidRootFilePath) : undefined);
  if (!deviceId) {
    return undefined;
  }

  return {
    gatewayUrl: cloudOrigin,
    deviceId,
    issuer: normalizeBaseUrl(current.url),
    fallbackPodIri: safeResolveCliPodIri(current.podUrl, current.webId),
  };
}

export interface ApiServiceHandle {
  config: ApiContainerConfig;
  container: AwilixContainer<ApiContainerCradle>;
  inngestRuntimeConfig?: EmbeddedInngestRuntimeConfig;
  stop: () => Promise<void>;
}

/** One source of truth for the Cloud identity: the local edition's default issuer. */
export { autoProvisionFirstRunLocal } from '../provision/first-run-registration';
export { OFFICIAL_CLOUD_IDENTITY_ORIGIN } from '../runtime/oidc-issuer';

function initApiLogger(): void {
  const loggerFactory = new ConfigurableLoggerFactory(process.env.CSS_LOGGING_LEVEL || 'info', {
    fileName: resolveLogFilePattern(),
    showLocation: true,
  });
  setGlobalLoggerFactory(loggerFactory);
}

/**
 * Move the API's legacy owner keys into the task layer before anything serves traffic.
 *
 * A failure here is reported and left for the next boot: the legacy table stays readable, and the
 * migration is idempotent, so a half-done run is repeatable rather than a data loss.
 */
async function migrateLegacyPodKeys(
  container: AwilixContainer<ApiContainerCradle>,
  logger: ReturnType<typeof getLoggerFor>,
): Promise<void> {
  const migrate = container.resolve('legacyPodKeyMigration', { allowUnregistered: true });
  if (!migrate) {
    return;
  }
  try {
    const result = await migrate();
    if (result.migrated > 0 || result.failed > 0) {
      logger.info(`Legacy Pod keys migrated into the task layer: ${JSON.stringify(result)}`);
    }
  } catch (error) {
    logger.warn(`Legacy Pod key migration failed: ${String(error)}`);
  }
}

async function registerPrimaryServiceToken(
  container: AwilixContainer<ApiContainerCradle>,
  config: ApiContainerConfig,
  logger: ReturnType<typeof getLoggerFor>,
): Promise<void> {
  try {
    const serviceToken = config.serviceToken;
    if (!serviceToken || config.edition !== 'cloud') {
      return;
    }

    const serviceTokenRepo = container.resolve('serviceTokenRepo') as any;
    const serviceType = 'cloud';
    const serviceId = process.env.XPOD_NODE_ID || 'cloud-1';

    await serviceTokenRepo.registerToken(serviceToken, {
      serviceType,
      serviceId,
      scopes: ['quota:write', 'usage:read', 'account:manage', 'network:read', 'network:write'],
    });

    logger.info(`Registered service token for ${serviceType}:${serviceId}`);
  } catch (error) {
    logger.error(`Failed to register service token: ${error}`);
  }
}

async function reconcileLocalOwnerRoles(
  container: AwilixContainer<ApiContainerCradle>,
  config: ApiContainerConfig,
  logger: ReturnType<typeof getLoggerFor>,
): Promise<void> {
  if (config.edition !== 'local') {
    return;
  }
  try {
    const accountRoleRepo = container.resolve('accountRoleRepo', { allowUnregistered: true }) as AccountRoleRepository | undefined;
    if (!accountRoleRepo) {
      return;
    }
    const accounts = await accountRoleRepo.listAccounts();
    for (const account of accounts) {
      if (!account.roles.includes('owner')) {
        await accountRoleRepo.addRoles(account.accountId, ['owner']);
        logger.info(`Granted owner role to local account ${account.accountId}`);
      }
    }
  } catch (error) {
    logger.error(`Failed to reconcile local owner roles: ${error}`);
  }
}

/**
 * Port a managed tunnel forwards to.
 *
 * It must be the Gateway's ingress listener rather than the gateway port itself:
 * a tunnel terminating on the gateway port reaches the Gateway from loopback and
 * would let forwarded remote requests inherit local trust. Falls back to the
 * historical gateway port only when no ingress listener was provisioned.
 */
/**
 * The port a remote tunnel forwards to: the Gateway's tunnel entry.
 *
 * The runtime records the listener it actually bound in `XPOD_GATEWAY_INGRESS_PORT`, and the
 * Gateway's own port is only the fallback for an embedding that started no tunnel entry. The
 * gate is structural - anything arriving on that listener is remote whatever it claims - so a
 * tunnel pointed at the Gateway port by mistake still has the forwarding-header check behind
 * it rather than inheriting local trust.
 */
export function resolveTunnelIngressPort(env: NodeJS.ProcessEnv = process.env): number {
  for (const value of [env.XPOD_GATEWAY_INGRESS_PORT, env.XPOD_MAIN_PORT, env.XPOD_PORT, env.PORT]) {
    const parsed = Number.parseInt(value ?? '', 10);
    if (Number.isFinite(parsed) && parsed > 0) {
      return parsed;
    }
  }
  return 3000;
}

/**
 * 后台服务由 supervisor 接管（审计 N18）。
 *
 * 此前每个服务只 start 一次，失败只写日志：开机时断网、provider 抖动的隧道会一直躺着，
 * 跑着跑着死掉的也没人发现。现在启动失败按退避重试，起来之后按间隔复查存活。
 */
const backgroundSupervisors: BackgroundServiceSupervisor[] = [];

async function startBackgroundServices(
  container: AwilixContainer<ApiContainerCradle>,
  logger: ReturnType<typeof getLoggerFor>,
): Promise<void> {
  try {
    const localNetworkManager = container.resolve('localNetworkManager', { allowUnregistered: true }) as any;
    if (localNetworkManager) {
      localNetworkManager.start();
    }
  } catch (error) {
    logger.error(`Failed to initialize LocalNetworkManager: ${error}`);
  }

  try {
    const ddnsManager = container.resolve('ddnsManager', { allowUnregistered: true }) as any;
    if (ddnsManager) {
      const supervisor = new BackgroundServiceSupervisor({
        name: 'ddns',
        start: async () => {
          await ddnsManager.start();
        },
        stop: async () => {
          ddnsManager.stop?.();
        },
        logger,
      });
      backgroundSupervisors.push(supervisor);
      supervisor.start();
    }
  } catch (error) {
    logger.error(`Failed to initialize DdnsManager: ${error}`);
  }

  try {
    const localTunnelProvider = container.resolve('localTunnelProvider', { allowUnregistered: true }) as any;

    if (localTunnelProvider) {
      logger.info('Starting local tunnel provider...');
      const supervisor = new BackgroundServiceSupervisor({
        name: `tunnel:${String(localTunnelProvider.name ?? 'local')}`,
        start: async () => {
          const config = await localTunnelProvider.setup({
            subdomain: 'local',
            localPort: resolveTunnelIngressPort(),
            localProtocol: 'http',
          });
          await localTunnelProvider.start(config);
        },
        stop: async () => {
          await localTunnelProvider.stop?.();
        },
        // 隧道进程退出后 provider 自己知道状态，supervisor 据此重启。
        isRunning: () => Boolean(localTunnelProvider.getStatus?.().running),
        logger,
      });
      backgroundSupervisors.push(supervisor);
      supervisor.start();
    }
  } catch (error) {
    logger.error(`Failed to start local tunnel provider: ${error}`);
  }
}

async function stopBackgroundServices(container: AwilixContainer<ApiContainerCradle>): Promise<void> {
  // 先停监督器：否则一次关停会被自己排的重试撤销（ddns/tunnel 的 stop 由它们负责调用）。
  while (backgroundSupervisors.length > 0) {
    const supervisor = backgroundSupervisors.pop();
    await supervisor?.stop();
  }

  try {
    const localNetworkManager = container.resolve('localNetworkManager', { allowUnregistered: true });
    await localNetworkManager?.stop();
  } catch {
    // ignore shutdown errors
  }

  // The tunnel provider's stop is owned by its supervisor above; stopping it twice would kill
  // the same process twice and make the shutdown path look like it did more than it did.
}

async function stopApiRuntimeServices(container: AwilixContainer<ApiContainerCradle>): Promise<void> {
  try {
    const runExecutionBackend = container.resolve('runExecutionBackend', { allowUnregistered: true });
    await runExecutionBackend?.close?.();
  } catch {
    // ignore shutdown errors
  }

  try {
    const rdfEngine = container.resolve('rdfEngine', { allowUnregistered: true });
    await rdfEngine?.close?.();
  } catch {
    // ignore shutdown errors
  }
}

function resolveApiBaseUrl(config: ApiContainerConfig): string {
  if (process.env.XPOD_API_BASE_URL) {
    return process.env.XPOD_API_BASE_URL;
  }
  if (process.env.CSS_BASE_URL) {
    return process.env.CSS_BASE_URL;
  }
  if (config.socketPath) {
    return 'http://localhost/';
  }
  return `http://${config.host === '0.0.0.0' ? '127.0.0.1' : config.host}:${config.port}`;
}

async function startEmbeddedInngestService(
  config: ApiContainerConfig,
  logger: ReturnType<typeof getLoggerFor>,
): Promise<{ service: EmbeddedInngestService; runtimeConfig: EmbeddedInngestRuntimeConfig }> {
  const service = new EmbeddedInngestService({
    edition: config.edition,
    apiBaseUrl: resolveApiBaseUrl(config),
    databaseUrl: config.databaseUrl,
    redisUrl: config.redisUrl,
    enabled: config.inngest?.enabled,
    mode: config.inngest?.mode,
    host: config.inngest?.host,
    port: config.inngest?.port,
    baseUrl: config.inngest?.baseUrl,
    eventKey: config.inngest?.eventKey,
    signingKey: config.inngest?.signingKey,
    binaryPath: config.inngest?.binaryPath,
    sqliteDir: config.inngest?.sqliteDir,
    // Unix-socket transport cannot name a TCP callback address; the service
    // derives a private loopback bridge and signs it with the Gateway marker.
    socketPath: config.socketPath,
    gatewayAdminProxyAuthSecret: config.gatewayAdminProxyAuthSecret,
    runtimeHost: config.runtimeHost,
  });
  const runtimeConfig = await service.start();
  if (runtimeConfig.enabled) {
    logger.info(`Inngest runtime configured: ${runtimeConfig.baseUrl}`);
  } else {
    logger.info('Inngest runtime disabled');
  }
  return { service, runtimeConfig };
}

export async function startApiService(options: StartApiServiceOptions = {}): Promise<ApiServiceHandle> {
  ensureSupportedBun();
  if (options.initializeLogger !== false) {
    initApiLogger();
  }

  const baseConfig = options.config ?? loadConfigFromEnv();
  let config: ApiContainerConfig = {
    ...baseConfig,
    runtimeHost: options.runtimeHost ?? baseConfig.runtimeHost,
  };
  const logger = getLoggerFor('ApiRuntime');

  if (!config.databaseUrl) {
    throw new Error('CSS_IDENTITY_DB_URL or DATABASE_URL environment variable is required');
  }

  logger.info(`Starting API Service (edition: ${config.edition})...`);
  config = await autoProvisionFirstRunLocal(config, logger);

  const embeddedInngest = await startEmbeddedInngestService(config, logger);
  const container = createApiContainer({
    ...config,
    inngestRuntimeConfig: embeddedInngest.runtimeConfig,
  });

  if (options.open) {
    container.register({
      authMiddleware: asValue(new OpenAuthMiddleware({ context: options.authContext })),
    });
  }

  let server: ApiContainerCradle['apiServer'];
  let localAcpInstallation: ApiContainerConfig['localAcpInstallation'];
  // A caller-provided authority is already verified by that caller and stays theirs,
  // so this process only closes what it opened itself.
  let managedRunPodAuthority: ApiContainerConfig['managedRunPodAuthority'];
  let ownsAuthority = false;
  const closeAuthority = async () => {
    const authority = ownsAuthority ? managedRunPodAuthority : undefined;
    managedRunPodAuthority = undefined;
    ownsAuthority = false;
    await authority?.close();
  };
  let backgroundServicesStarted = false;
  let hostSessionBridge: HostSessionBridgeHandle | undefined;
  const hostSessionBridgeAbort = new AbortController();
  try {
    // A Pi-only mini needs the confirmed Cloud ownership authority and its single
    // writer lease for the whole service lifetime, with or without a reviewed ACP
    // installation. Releasing it before serving let a second process take the same
    // device's authority while this API was still running.
    managedRunPodAuthority = container.resolve('config', { allowUnregistered: true })?.managedRunPodAuthority;
    if (!managedRunPodAuthority) {
      managedRunPodAuthority = await createManagedRunPodAuthority(container).catch(() => {
        logger.warn('Managed native Run authority could not be opened');
        return undefined;
      });
      ownsAuthority = managedRunPodAuthority !== undefined;
    }
    try {
      localAcpInstallation = await createConfiguredNativeAcp(container, options.reviewedAcpInstallation,
        managedRunPodAuthority?.resolveKnown);
    } catch {
      logger.warn('The reviewed native ACP installation could not be opened');
    }
    // A mini that runs Pi without a reviewed ACP installation still needs the
    // confirmed Cloud binding authority and its writer lease for the whole
    // service lifetime. Releasing it here let a second process take the same
    // device's authority while this API was still serving. An ACP failure must
    // not take Pi's already verified managed ownership away either.
    if (localAcpInstallation || managedRunPodAuthority) {
      config = {
        ...container.resolve('config'),
        ...(localAcpInstallation ? { localAcpInstallation } : {}),
        managedRunPodAuthority,
      };
      container.register({ config: asValue(config) });
    }
    registerRoutes(container);
    server = container.resolve('apiServer');
    await container.resolve('rdfEngine', { allowUnregistered: true })?.open?.();
    await migrateLegacyPodKeys(container, logger);
    await registerPrimaryServiceToken(container, config, logger);
    await reconcileLocalOwnerRoles(container, config, logger);
    await startBackgroundServices(container, logger);
    backgroundServicesStarted = true;
    await server.start();
    const pi = container.resolve('installedLocalRunExecution');
    const acp = container.resolve('installedAcpDevices');
    const { nodeId, nodeToken, cloudApiEndpoint, publicUrl } = config;
    // The already configured managed node reconciles its own authenticated Cloud
    // pairings even when Pi is its only executor. The receiving installation must
    // approve each pending owner/Pod/device scope itself; Cloud only records it.
    const approvers = [
      ...(acp ? [(scope: RunProjectionScope, signal: AbortSignal) => acp.approvesRemotePairing(scope, signal)] : []),
      ...(pi?.approvesRemotePairing ? [pi.approvesRemotePairing] : []),
    ];
    const verifyPairing = approvers.length
      ? async (scope: RunProjectionScope, signal: AbortSignal) => {
        for (const approve of approvers) if (await approve(scope, signal)) return true;
        return false;
      }
      : undefined;
    const reconcilePairings = verifyPairing && nodeId && nodeToken && cloudApiEndpoint && publicUrl
      ? createRunDevicePairingReconciler({ deviceId: nodeId, nodeToken, cloudApiEndpoint, publicUrl },
        verifyPairing, fetch, managedRunPodAuthority?.update)
      : undefined;
    // One pairing poll per installation: ACP owns it when it is installed,
    // otherwise the Pi executor does. Both read the same confirmed authority.
    const replayEvent = (eventName: string, reference: TaskEventReference, context: StoreContext) =>
      container.resolve('inngestTaskScheduler').materializeEventTasks({ eventName, reference, context });
    pi?.start?.(acp ? undefined : reconcilePairings, replayEvent);
    acp?.start(replayEvent, reconcilePairings);
    try {
      const bridgeConfig = resolveApiHostSessionBridgeConfig(config, options);
      if (bridgeConfig) {
        const bridgeOpts = options.hostSessionBridge;
        const getAuthHeaders = !bridgeConfig.auth && bridgeConfig.issuer
          ? createCliSessionAuthHeaders({
            issuer: bridgeConfig.issuer,
            expectedCredentialOrigin: bridgeConfig.gatewayUrl,
            fallbackPodIri: bridgeConfig.fallbackPodIri,
            fetchImpl: bridgeOpts?.fetchImpl,
            signal: hostSessionBridgeAbort.signal,
            loadCredentialsImpl: bridgeOpts?.loadCredentialsImpl,
          })
          : undefined;
        hostSessionBridge = startHostSessionBridge({
          gatewayUrl: bridgeConfig.gatewayUrl,
          deviceId: bridgeConfig.deviceId,
          ...(bridgeConfig.auth ? { auth: bridgeConfig.auth } : {}),
          ...(getAuthHeaders ? { getAuthHeaders } : {}),
          syncHostSessions: options.syncHostSessions,
          hostSessionSyncIntervalMs: bridgeOpts?.hostSessionSyncIntervalMs,
          hostSessionRegistry: bridgeOpts?.hostSessionRegistry,
          hostSessionHomeDir: bridgeOpts?.hostSessionHomeDir,
          fetchImpl: bridgeOpts?.fetchImpl,
          signal: hostSessionBridgeAbort.signal,
          logger,
          logPrefix: 'API service',
        });
      }
    } catch (error) {
      logger.warn(`Host session bridge could not be started: ${sanitizeHostSessionErrorMessage(error)}`);
    }
  } catch (error) {
    hostSessionBridgeAbort.abort();
    await hostSessionBridge?.stop().catch(() => undefined);
    hostSessionBridge = undefined;
    if (backgroundServicesStarted) {
      await stopBackgroundServices(container);
    }
    await stopApiRuntimeServices(container);
    try {
      await localAcpInstallation?.close?.();
    } catch {
      logger.warn('The native ACP installation could not be closed after startup failed');
    }
    try { await closeAuthority(); } finally { await embeddedInngest.service.stop().catch(() => undefined); }
    throw error;
  }
  logger.info(`API Service active on ${config.socketPath ? `unix://${config.socketPath}` : `${config.host}:${config.port}`}`);

  return {
    config,
    container,
    inngestRuntimeConfig: embeddedInngest.runtimeConfig,
    stop: async(): Promise<void> => {
      logger.info('Stopping API Service...');
      hostSessionBridgeAbort.abort();
      if (hostSessionBridge) {
        const bridge = hostSessionBridge;
        hostSessionBridge = undefined;
        await bridge.stop().catch(() => undefined);
      }
      await stopBackgroundServices(container);
      try {
        await server.stop();
        await stopApiRuntimeServices(container);
      } finally {
        try { await closeAuthority(); } finally { await embeddedInngest.service.stop(); }
      }
    },
  };
}

async function createManagedRunPodAuthority(container: AwilixContainer<ApiContainerCradle>) {
  const config = container.resolve('config');
  const { nodeId, nodeToken, publicUrl, cloudApiEndpoint, solidRootFilePath } = config;
  if (config.edition !== 'local' || !nodeId || !nodeToken || !publicUrl || !cloudApiEndpoint ||
      !solidRootFilePath) return undefined;
  const origin = registeredRunDeviceOrigin(publicUrl);
  const root = localPiStorageRoot(config.databaseUrl, solidRootFilePath);
  if (!origin || !root) return undefined;
  return openManagedRunPodAuthority({
    storageRoot: root, deviceId: nodeId, cloudApiEndpoint, origin,
    local: container.resolve('aiConnectionsPodBaseUrlResolver'),
  });
}

async function createConfiguredNativeAcp(
  container: AwilixContainer<ApiContainerCradle>,
  reviewed: StartApiServiceOptions['reviewedAcpInstallation'],
  managedPodResolver?: NonNullable<ApiContainerConfig['managedRunPodAuthority']>['resolveKnown'],
): Promise<ApiContainerConfig['localAcpInstallation']> {
  const config = container.resolve('config');
  if (config.edition !== 'local' || config.localAcpInstallation || !config.nodeId || !config.solidRootFilePath) return undefined;
  const root = localPiStorageRoot(config.databaseUrl, config.solidRootFilePath);
  if (!root) return undefined;
  let review = reviewed;
  if (!review) {
    const issuer = config.solidBaseUrl ?? config.publicUrl;
    const store = container.resolve('taskCredentialStore');
    if (!store || !issuer) return undefined;
    review = await loadApprovedNativeAcpReview({
      storageRoot: root,
      deviceId: config.nodeId,
      resolvePod: managedPodResolver ?? container.resolve('aiConnectionsPodBaseUrlResolver'),
      taskCredentials: createTaskCredentialSource({ store, issuer }),
    });
  }
  // The owner's Pod grants are read through the store that serves this device's Runs, resolved when
  // the first grant is read: a managed installation's store only exists once its authority is open.
  const podGrants: NonNullable<typeof review>['podGrants'] = {
    listAutonomyGrants: (context, options) => (
      container.resolve('managedDeviceTaskStore', { allowUnregistered: true }) ?? container.resolve('chatKitStore')
    ).listAutonomyGrants(context, options),
  };
  return review && createReviewedAcpInstallation({ ...review, podGrants: review.podGrants ?? podGrants, storageRoot: nativeAcpRuntimeRoot(root) });
}
