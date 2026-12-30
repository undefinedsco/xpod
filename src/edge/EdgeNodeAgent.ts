import os from 'node:os';
import { PUBLIC_ROUTE_MISSING_ISSUE, parsePublicRouteState, type PublicRouteState } from './reachability/PublicRouteState';
import { spawn } from 'node:child_process';
import { isIP } from 'node:net';
import { getLoggerFor } from 'global-logger-factory';
import type { EdgeNodeSignalClientOptions } from '../service/EdgeNodeSignalClient';
import { EdgeNodeSignalClient } from '../service/EdgeNodeSignalClient';
import { FrpcProcessManager, type FrpcRuntimeStatus } from './frp/FrpcProcessManager';
import { AcmeCertificateManager } from './acme/AcmeCertificateManager';
import { ClusterCertificateManager } from './acme/ClusterCertificateManager';
import { EdgeNodeCapabilityDetector, type NetworkAddressInfo } from './EdgeNodeCapabilityDetector';
import {
  validateModelGatewayAdvertisement,
  type EdgeNodeModelCapabilityAdvertisement,
} from './model-gateway/types';
import {
  acceptSignaledRawTcpP2PConnectionOnce,
  createP2PDataPlaneHandler,
  createP2PSignalingClient,
  type AccessRoute,
  type P2PSignalingClient,
  type RawTcpP2PConnectSocket,
  type RawTcpP2PSleep,
  type TcpP2PDataPlaneSocketHandle,
} from './reachability';

type EdgeNodeP2PHeartbeatRoute = Omit<AccessRoute, 'canonicalUrl'> & { canonicalUrl?: string };
type EdgeNodeHeartbeatRoute = Omit<AccessRoute, 'canonicalUrl'> & { canonicalUrl?: string };

export interface EdgeNodeP2PAcceptEvent {
  sessionId: string;
  nodeId: string;
  clientId: string;
  localCandidateCount: number;
  remoteCandidateCount: number;
  nodeAddress: CandidateAddressEvidence;
  clientAddress: CandidateAddressEvidence;
  acceptedAt: string;
}

type CandidateAddressEvidence =
  | 'explicit-host'
  | 'explicit-address'
  | 'signal-observed'
  | 'candidate-url'
  | 'port-only';

const DEFAULT_P2P_ACCEPT_INTERVAL_MS = 1_000;

export interface EdgeNodeAgentOptions {
  signalEndpoint: string;
  nodeId: string;
  nodeToken: string;
  baseUrl?: string;
  directCandidates?: string | string[];
  pods?: string[];
  includeSystemMetrics?: boolean;
  enableNetworkDetection?: boolean;
  metadata?: Record<string, unknown>;
  intervalMs?: number;
  onHeartbeatResponse?: (data: unknown) => void;
  /**
   * Whether this node has a public entry right now. Reported in every heartbeat
   * so Cloud stops offering a canonical URL nobody can reach. It must be a
   * side-effect-free read; failures are tolerated and simply omit the field.
   */
  publicRoute?: () => Promise<PublicRouteState | undefined>;
  /**
   * Optional supplier of this node's local AI Gateway capability advertisement.
   * Must be side-effect-free or perform bounded loopback probes; invalid or failing
   * results are logged and omitted so normal heartbeats are never disrupted.
   */
  modelGatewaySupplier?: () => Promise<EdgeNodeModelCapabilityAdvertisement | undefined>;
  acme?: {
    mode?: 'local' | 'cluster';
    email?: string;
    domains?: string[];
    directoryUrl?: string;
    accountKeyPath?: string;
    certificateKeyPath: string;
    certificatePath: string;
    fullChainPath?: string;
    renewBeforeDays?: number;
    /** 后台续期检查间隔（默认 6 小时）；仅在本地 ACME 模式使用。 */
    renewalCheckIntervalMs?: number;
    /** 续期失败后的首次重试延迟（默认 60 秒，指数增长到上限）。 */
    renewalRetryBaseDelayMs?: number;
    renewalRetryMaxDelayMs?: number;
    propagationDelayMs?: number;
    postDeployCommand?: string[];
  };
  frp?: {
    binaryPath: string;
    configPath: string;
    workingDirectory?: string;
    logPrefix?: string;
    autoRestart?: boolean;
  };
  p2p?: {
    enabled?: boolean | string;
    targetBaseUrl: string | URL;
    /**
     * Address this node advertises as its LAN route. Defaults to `targetBaseUrl`,
     * and must be set when the forwarding target is a loopback-only listener that
     * other devices on the LAN cannot reach.
     */
    lanBaseUrl?: string | URL;
    label?: string;
    host?: string;
    address?: string;
    signaling?: P2PSignalingClient;
    acceptIntervalMs?: number | string;
    connectTimeoutMs?: number | string;
    winnerSelectionWindowMs?: number | string;
    localAddress?: string;
    sleepMs?: RawTcpP2PSleep;
    connectSocket?: RawTcpP2PConnectSocket;
    onP2PAccept?: (event: EdgeNodeP2PAcceptEvent) => void;
  };
}

export class EdgeNodeAgent {
  private readonly logger = getLoggerFor(this);
  private heartbeat?: EdgeNodeSignalClient;
  private publicRouteMissingReported = false;
  private frpManager?: FrpcProcessManager;
  private localCertificate?: AcmeCertificateManager;
  private clusterCertificate?: ClusterCertificateManager;
  private networkDetector?: EdgeNodeCapabilityDetector;
  private cachedNetworkInfo?: NetworkAddressInfo;
  private lastNetworkDetection = 0;
  private p2pAcceptInterval?: NodeJS.Timeout;
  private p2pAcceptRunning = false;
  private p2pAcceptGeneration = 0;
  private readonly p2pAcceptedSessionIds = new Set<string>();
  private readonly p2pSocketHandles = new Set<TcpP2PDataPlaneSocketHandle>();
  private readonly networkDetectionIntervalMs = 60_000; // 每分钟重新检测一次

  public async start(options: EdgeNodeAgentOptions): Promise<void> {
    if (options.acme) {
      const mode = options.acme.mode ?? 'local';
      if (mode === 'cluster') {
        await this.ensureClusterCertificate(options);
      } else {
        await this.issueCertificateLocally(options);
      }
    }
    if (options.frp) {
      this.frpManager = new FrpcProcessManager({
        binaryPath: options.frp.binaryPath,
        configPath: options.frp.configPath,
        workingDirectory: options.frp.workingDirectory,
        logPrefix: options.frp.logPrefix,
        autoRestart: options.frp.autoRestart,
      });
    }
    
    // 初始化网络检测器
    if (options.enableNetworkDetection !== false) {
      this.networkDetector = new EdgeNodeCapabilityDetector({
        dynamicDetection: {
          enableNetworkDetection: true,
        },
      });
      // 执行初始网络检测
      this.cachedNetworkInfo = await this.networkDetector.detectNetworkAddresses();
      this.lastNetworkDetection = Date.now();
      this.logger.info(`Network detection: IPv4=${this.cachedNetworkInfo.ipv4Public ?? this.cachedNetworkInfo.ipv4}, IPv6=${this.cachedNetworkInfo.ipv6Public ?? this.cachedNetworkInfo.ipv6}, hasPublicIPv6=${this.cachedNetworkInfo.hasPublicIPv6}`);
    }
    
    const systemMetrics = options.includeSystemMetrics ? this.collectSystemMetrics() : undefined;

    const certificatePayload = this.clusterCertificate?.getHeartbeatPayload();
    const heartbeatOptions: EdgeNodeSignalClientOptions = {
      edgeNodesEnabled: true,
      signalEndpoint: options.signalEndpoint,
      nodeId: options.nodeId,
      nodeToken: options.nodeToken,
      baseUrl: options.baseUrl,
      directCandidates: options.directCandidates,
      pods: options.pods,
      intervalMs: options.intervalMs,
      metadataSupplier: async () => {
        const [publicRoute, modelGateway] = await Promise.all([
          this.readPublicRoute(options),
          this.readModelGateway(options),
        ]);
        const baseMetadata = this.buildHeartbeatMetadata(options);
        const existingCapabilities = baseMetadata.capabilities && typeof baseMetadata.capabilities === 'object' && !Array.isArray(baseMetadata.capabilities)
          ? baseMetadata.capabilities as Record<string, unknown>
          : undefined;
        const metadataPayload = {
          ...baseMetadata,
          ...(publicRoute ? { publicRoute } : {}),
          ...(modelGateway ? {
            capabilities: {
              ...(existingCapabilities ?? {}),
              modelGateway,
            },
          } : {}),
          system: systemMetrics,
        } as Record<string, unknown>;
        return this.recordWithContent(metadataPayload);
      },
      metrics: systemMetrics ? JSON.stringify(systemMetrics) : undefined,
      certificate: certificatePayload ? JSON.stringify(certificatePayload) : undefined,
      onHeartbeatResponse: (data: unknown): void => {
        this.handleHeartbeatResponse(data);
        options.onHeartbeatResponse?.(data);
      },
      networkSupplier: this.networkDetector ? () => this.getNetworkInfo() : undefined,
    };
    if (this.frpManager) {
      heartbeatOptions.tunnelSupplier = () => this.buildTunnelHeartbeatPayload();
    }

    this.heartbeat = new EdgeNodeSignalClient(heartbeatOptions);
    this.startP2PAcceptLoop(options);
  }

  public stop(): void {
    if (this.heartbeat && typeof (this.heartbeat as any).dispose === 'function') {
      (this.heartbeat as any).dispose();
    }
    this.heartbeat = undefined;
    if (this.p2pAcceptInterval) {
      clearInterval(this.p2pAcceptInterval);
      this.p2pAcceptInterval = undefined;
    }
    this.p2pAcceptGeneration += 1;
    for (const handle of this.p2pSocketHandles) {
      handle.close();
    }
    this.p2pSocketHandles.clear();
    this.p2pAcceptedSessionIds.clear();
    this.p2pAcceptRunning = false;
    void this.frpManager?.stop();
    this.clusterCertificate?.stop();
    // 停止后不该再有后台续期：一个已停的 agent 不该继续向 CA 发请求。
    this.localCertificate?.stopAutoRenewal();
    this.localCertificate = undefined;
    this.clusterCertificate = undefined;
  }

  public getCertificateRuntime(): AcmeCertificateManager | ClusterCertificateManager | undefined {
    return this.clusterCertificate ?? this.localCertificate;
  }

  private startP2PAcceptLoop(options: EdgeNodeAgentOptions): void {
    const p2p = options.p2p;
    if (!p2p || this.normalizeBoolean(p2p.enabled) === false) {
      return;
    }
    const signaling = p2p.signaling ?? createP2PSignalingClient({
      apiBaseUrl: this.resolveP2PApiBaseUrl(options.signalEndpoint),
      nodeId: options.nodeId,
      token: options.nodeToken,
    });
    const handler = createP2PDataPlaneHandler({ targetBaseUrl: p2p.targetBaseUrl });
    const intervalMs = this.normalizePositiveInteger(p2p.acceptIntervalMs) ?? DEFAULT_P2P_ACCEPT_INTERVAL_MS;
    this.p2pAcceptGeneration += 1;
    const generation = this.p2pAcceptGeneration;
    const run = (): void => {
      void this.acceptP2PConnectionOnce({
        generation,
        signaling,
        sourceId: options.nodeId,
        host: p2p.host,
        address: p2p.address,
        handler,
        connectTimeoutMs: this.normalizePositiveInteger(p2p.connectTimeoutMs),
        winnerSelectionWindowMs: this.normalizeNonNegativeInteger(p2p.winnerSelectionWindowMs),
        localAddress: p2p.localAddress,
        sleepMs: p2p.sleepMs,
        connectSocket: p2p.connectSocket,
        onP2PAccept: p2p.onP2PAccept,
      });
    };
    run();
    this.p2pAcceptInterval = setInterval(run, intervalMs);
  }

  private async acceptP2PConnectionOnce(options: Parameters<typeof acceptSignaledRawTcpP2PConnectionOnce>[0] & {
    generation: number;
    onP2PAccept?: (event: EdgeNodeP2PAcceptEvent) => void;
  }): Promise<void> {
    if (this.p2pAcceptRunning) {
      return;
    }
    this.p2pAcceptRunning = true;
    try {
      const { generation, onP2PAccept, ...acceptOptions } = options;
      const accepted = await acceptSignaledRawTcpP2PConnectionOnce({
        ...acceptOptions,
        signaling: this.skipAcceptedP2PSessions(acceptOptions.signaling),
        host: acceptOptions.host,
      });
      if (accepted) {
        if (generation !== this.p2pAcceptGeneration) {
          accepted.socketHandle.close();
          return;
        }
        this.p2pAcceptedSessionIds.add(accepted.session.sessionId);
        this.p2pSocketHandles.add(accepted.socketHandle);
        onP2PAccept?.({
          sessionId: accepted.session.sessionId,
          nodeId: accepted.session.nodeId,
          clientId: accepted.session.clientId,
          localCandidateCount: accepted.localCandidates.length,
          remoteCandidateCount: accepted.remoteCandidates.length,
          nodeAddress: addressEvidenceFromCandidates(accepted.localCandidates),
          clientAddress: addressEvidenceFromCandidates(accepted.remoteCandidates),
          acceptedAt: new Date().toISOString(),
        });
        this.logger.info(`Accepted raw TCP P2P session ${accepted.session.sessionId}.`);
      }
    } catch (error: unknown) {
      this.logger.debug(`Raw TCP P2P accept attempt failed: ${(error as Error).message}`);
    } finally {
      this.p2pAcceptRunning = false;
    }
  }

  private skipAcceptedP2PSessions(signaling: P2PSignalingClient): P2PSignalingClient {
    return {
      createP2PSession: (request) => signaling.createP2PSession(request),
      getP2PSession: (sessionIdOrUrl) => signaling.getP2PSession(sessionIdOrUrl),
      addP2PCandidates: (sessionIdOrUrl, request) => signaling.addP2PCandidates(sessionIdOrUrl, request),
      listP2PSessions: async () => {
        const sessions = await signaling.listP2PSessions();
        return sessions.filter((session) => !this.p2pAcceptedSessionIds.has(session.sessionId));
      },
    };
  }

  private resolveP2PApiBaseUrl(signalEndpoint: string): string {
    try {
      return new URL(signalEndpoint).origin;
    } catch {
      return signalEndpoint;
    }
  }

  private recordWithContent(data: Record<string, unknown>): Record<string, unknown> | undefined {
    const sanitized: Record<string, unknown> = {};
    for (const [ key, value ] of Object.entries(data)) {
      if (value !== undefined) {
        sanitized[key] = value;
      }
    }
    return Object.keys(sanitized).length > 0 ? sanitized : undefined;
  }

  private collectSystemMetrics(): Record<string, unknown> {
    const load = os.loadavg();
    return {
      hostname: os.hostname(),
      platform: os.platform(),
      arch: os.arch(),
      uptime: os.uptime(),
      cpuCount: os.cpus().length,
      load1: load[0],
      load5: load[1],
      load15: load[2],
      totalMem: os.totalmem(),
      freeMem: os.freemem(),
    };
  }

  private async readPublicRoute(options: EdgeNodeAgentOptions): Promise<PublicRouteState | undefined> {
    if (!options.publicRoute) {
      return undefined;
    }
    try {
      return parsePublicRouteState(await options.publicRoute());
    } catch (error) {
      this.logger.debug(`Failed to read public route state: ${error}`);
      return undefined;
    }
  }

  private async readModelGateway(
    options: EdgeNodeAgentOptions,
  ): Promise<EdgeNodeModelCapabilityAdvertisement | undefined> {
    if (!options.modelGatewaySupplier) {
      return undefined;
    }
    try {
      const raw = await options.modelGatewaySupplier();
      if (!raw) {
        return undefined;
      }
      const validated = validateModelGatewayAdvertisement(raw, { nodeId: options.nodeId });
      if (!validated.ok) {
        this.logger.debug(`Ignoring invalid modelGateway advertisement: ${validated.reason}`);
        return undefined;
      }
      return validated.value;
    } catch (error) {
      this.logger.debug(`Failed to read modelGateway capability advertisement: ${error}`);
      return undefined;
    }
  }

  private buildHeartbeatMetadata(options: EdgeNodeAgentOptions): Record<string, unknown> {
    const metadata = { ...(options.metadata ?? {}) } as Record<string, unknown>;
    // Every access point this node has is reported, not just the public one:
    // clients pick the best path for where they are (`docs/multi-channel-access.md`),
    // and a same-machine client needs the loopback entry to do that.
    const loopbackRoute = this.buildLoopbackHeartbeatRoute(options);
    if (loopbackRoute) {
      metadata.routes = this.mergeHeartbeatRoutes(metadata.routes, [loopbackRoute]);
    }
    const lanRoutes = this.buildLanHeartbeatRoutes(options);
    if (lanRoutes.length > 0) {
      metadata.routes = this.mergeHeartbeatRoutes(metadata.routes, lanRoutes);
    }
    const p2pRoute = this.buildP2PHeartbeatRoute(options);
    if (p2pRoute) {
      metadata.routes = this.mergeHeartbeatRoutes(metadata.routes, [p2pRoute]);
    }
    return metadata;
  }

  /**
   * Same-machine access point: the local runtime the agent heartbeats for.
   *
   * It is published as `local-only`, so it never reaches public route discovery -
   * a loopback address is meaningless on any other machine - while managed
   * clients still see it first (priority 10). The canonical URL stays canonical:
   * loopback is only its access route.
   */
  private buildLoopbackHeartbeatRoute(options: EdgeNodeAgentOptions): EdgeNodeHeartbeatRoute | undefined {
    const target = options.p2p?.targetBaseUrl;
    const targetUrl = this.resolveLoopbackTargetUrl(target);
    if (!targetUrl) {
      return undefined;
    }
    return {
      id: 'loopback',
      nodeId: options.nodeId,
      ...(options.baseUrl ? { canonicalUrl: options.baseUrl } : {}),
      kind: 'loopback',
      targetUrl,
      priority: 10,
      requiresManagedClient: true,
      visibility: 'local-only',
      health: 'healthy',
      metadata: {
        source: 'local-runtime',
      },
    };
  }

  private resolveLoopbackTargetUrl(target: string | URL | undefined): string | undefined {
    if (!target) {
      return undefined;
    }
    try {
      const url = target instanceof URL ? target : new URL(String(target));
      if (url.protocol !== 'http:' && url.protocol !== 'https:') {
        return undefined;
      }
      const hostname = url.hostname.toLowerCase().replace(/^\[|\]$/gu, '');
      if (hostname !== 'localhost' && hostname !== '127.0.0.1' && hostname !== '::1') {
        return undefined;
      }
      return url.href.endsWith('/') ? url.href : `${url.href}/`;
    } catch {
      return undefined;
    }
  }

  private buildLanHeartbeatRoutes(options: EdgeNodeAgentOptions): EdgeNodeHeartbeatRoute[] {
    const p2p = options.p2p;
    if (!p2p || this.normalizeBoolean(p2p.enabled) === false) {
      return [];
    }
    const endpoint = this.resolveLanGatewayEndpoint(p2p.lanBaseUrl ?? p2p.targetBaseUrl);
    if (!endpoint) {
      return [];
    }

    const routes: EdgeNodeHeartbeatRoute[] = [];
    const ipv4 = this.privateNonLoopbackIpv4(this.cachedNetworkInfo?.ipv4);
    if (ipv4) {
      routes.push(this.buildLanHeartbeatRoute(options, 'lan-ipv4-http', endpoint, ipv4));
    }
    const ipv6 = this.privateNonLoopbackIpv6(this.cachedNetworkInfo?.ipv6);
    if (ipv6) {
      routes.push(this.buildLanHeartbeatRoute(options, 'lan-ipv6-http', endpoint, ipv6));
    }
    return routes;
  }

  private buildLanHeartbeatRoute(
    options: EdgeNodeAgentOptions,
    id: string,
    endpoint: { protocol: 'http:' | 'https:'; port?: string; pathname: string },
    address: string,
  ): EdgeNodeHeartbeatRoute {
    const host = address.includes(':') ? `[${address}]` : address;
    const port = endpoint.port ? `:${endpoint.port}` : '';
    return {
      id,
      nodeId: options.nodeId,
      ...(options.baseUrl ? { canonicalUrl: options.baseUrl } : {}),
      kind: 'lan',
      targetUrl: `${endpoint.protocol}//${host}${port}${endpoint.pathname}`,
      priority: 20,
      requiresManagedClient: true,
      visibility: 'authorized-client',
      health: 'unknown',
      metadata: {
        source: 'detected-interface',
      },
    };
  }

  private buildP2PHeartbeatRoute(options: EdgeNodeAgentOptions): EdgeNodeP2PHeartbeatRoute | undefined {
    const p2p = options.p2p;
    if (!p2p || this.normalizeBoolean(p2p.enabled) === false) {
      return undefined;
    }
    const label = typeof p2p.label === 'string' && p2p.label.length > 0 ? p2p.label : undefined;
    return {
      id: 'p2p-raw-tcp',
      nodeId: options.nodeId,
      ...(options.baseUrl ? { canonicalUrl: options.baseUrl } : {}),
      kind: 'p2p',
      targetUrl: `tcp-punch://node/${encodeURIComponent(options.nodeId)}`,
      priority: 40,
      requiresManagedClient: true,
      visibility: 'authorized-client',
      health: 'healthy',
      metadata: {
        protocols: {
          'raw-tcp-hole-punch': {
            enabled: true,
            ...(label ? { label } : {}),
          },
        },
      },
    };
  }

  private mergeHeartbeatRoutes(existing: unknown, generatedRoutes: EdgeNodeHeartbeatRoute[]): EdgeNodeHeartbeatRoute[] {
    const routes = Array.isArray(existing)
      ? existing.filter((entry): entry is EdgeNodeHeartbeatRoute => Boolean(entry) && typeof entry === 'object')
      : [];
    const generatedIds = new Set(generatedRoutes.map((route) => route.id));
    const withoutGeneratedRoutes = routes.filter((route) => !generatedIds.has(route.id));
    return [...withoutGeneratedRoutes, ...generatedRoutes];
  }

  private normalizePositiveInteger(value: number | string | undefined): number | undefined {
    if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
      return Math.floor(value);
    }
    if (typeof value === 'string') {
      const parsed = Number(value);
      if (Number.isFinite(parsed) && parsed > 0) {
        return Math.floor(parsed);
      }
    }
    return undefined;
  }

  private normalizeNonNegativeInteger(value: number | string | undefined): number | undefined {
    if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
      return Math.floor(value);
    }
    if (typeof value === 'string') {
      const parsed = Number(value);
      if (Number.isFinite(parsed) && parsed >= 0) {
        return Math.floor(parsed);
      }
    }
    return undefined;
  }

  private normalizeBoolean(value: boolean | string | undefined): boolean {
    if (value === undefined) {
      return true;
    }
    if (typeof value === 'boolean') {
      return value;
    }
    const normalized = value.trim().toLowerCase();
    return normalized === 'true' || normalized === '1' || normalized === 'yes' || normalized === 'on';
  }

  private resolveLanGatewayEndpoint(
    targetBaseUrl: string | URL,
  ): { protocol: 'http:' | 'https:'; port?: string; pathname: string } | undefined {
    try {
      const url = targetBaseUrl instanceof URL ? targetBaseUrl : new URL(String(targetBaseUrl));
      if (url.protocol !== 'http:' && url.protocol !== 'https:') {
        return undefined;
      }
      const pathname = url.pathname.endsWith('/') ? url.pathname : `${url.pathname}/`;
      return {
        protocol: url.protocol,
        port: url.port || this.defaultPortForProtocol(url.protocol),
        pathname: pathname || '/',
      };
    } catch {
      return undefined;
    }
  }

  private defaultPortForProtocol(protocol: 'http:' | 'https:'): string | undefined {
    return protocol === 'http:' ? '80' : '443';
  }

  private privateNonLoopbackIpv4(value: string | undefined): string | undefined {
    if (!value || isIP(value) !== 4) {
      return undefined;
    }
    const octets = value.split('.').map((part) => Number(part));
    const [a, b] = octets;
    if (a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254)) {
      return value;
    }
    return undefined;
  }

  private privateNonLoopbackIpv6(value: string | undefined): string | undefined {
    if (!value || isIP(value) !== 6) {
      return undefined;
    }
    const normalized = value.toLowerCase();
    if (normalized === '::1') {
      return undefined;
    }
    return normalized.startsWith('fc') || normalized.startsWith('fd')
      ? value
      : undefined;
  }

  /** Warns once when the missing-public-entry issue appears, again only after it cleared. */
  private noteReachabilityIssues(issues: unknown): void {
    const missing = Array.isArray(issues)
      && issues.some((issue) => (issue as { code?: unknown } | undefined)?.code === PUBLIC_ROUTE_MISSING_ISSUE.code);
    if (missing && !this.publicRouteMissingReported) {
      this.logger.warn(`Cloud reports: ${PUBLIC_ROUTE_MISSING_ISSUE.message}`);
    }
    this.publicRouteMissingReported = missing;
  }

  private handleHeartbeatResponse(data: unknown): void {
    if (!data || typeof data !== 'object') {
      return;
    }
    const body = data as Record<string, any>;
    this.noteReachabilityIssues(body.issues);
    const metadata = body.metadata as Record<string, any> | undefined;
    this.clusterCertificate?.handleHeartbeatMetadata(metadata);
    const tunnel = metadata?.tunnel as Record<string, any> | undefined;
    const config = tunnel?.config as Record<string, any> | undefined;
    if (config) {
      this.logger.debug(`接收到隧道配置: ${JSON.stringify({ entrypoint: tunnel?.entrypoint, proxyName: config.proxyName })}`);
    }
    const entrypoint = typeof tunnel?.entrypoint === 'string' ? tunnel.entrypoint :
      typeof config?.publicUrl === 'string' ? config.publicUrl : undefined;
    void this.frpManager?.applyConfig(config as any, tunnel?.status as string | undefined, entrypoint);
  }

  private async issueCertificateLocally(options: EdgeNodeAgentOptions): Promise<void> {
    const acmeOptions = options.acme!;
    if (!acmeOptions.email || !acmeOptions.domains || acmeOptions.domains.length === 0) {
      throw new Error('本地 ACME 模式需要提供 email 与 domains。');
    }
    if (!acmeOptions.accountKeyPath) {
      throw new Error('本地 ACME 模式需要提供 accountKeyPath。');
    }
    const manager = new AcmeCertificateManager({
      signalEndpoint: options.signalEndpoint,
      nodeId: options.nodeId,
      nodeToken: options.nodeToken,
      email: acmeOptions.email!,
      domains: acmeOptions.domains!,
      directoryUrl: acmeOptions.directoryUrl,
      accountKeyPath: acmeOptions.accountKeyPath!,
      certificateKeyPath: acmeOptions.certificateKeyPath,
      certificatePath: acmeOptions.certificatePath,
      fullChainPath: acmeOptions.fullChainPath,
      renewBeforeDays: acmeOptions.renewBeforeDays,
      propagationDelayMs: acmeOptions.propagationDelayMs,
    });
    this.localCertificate = manager;
    try {
      const issued = await manager.ensureCertificate();
      if (issued && acmeOptions.postDeployCommand && acmeOptions.postDeployCommand.length > 0) {
        await this.runPostDeploy(acmeOptions.postDeployCommand);
      }
      // 启动即检查只解决"开机时过期"，节点长期运行要靠后台续期（审计 N15）。
      manager.startAutoRenewal({
        intervalMs: acmeOptions.renewalCheckIntervalMs,
        retryBaseDelayMs: acmeOptions.renewalRetryBaseDelayMs,
        retryMaxDelayMs: acmeOptions.renewalRetryMaxDelayMs,
      });
    } catch (error: unknown) {
      this.logger.error(`自动签发证书失败：${(error as Error).message}`);
      throw error;
    }
  }

  private async ensureClusterCertificate(options: EdgeNodeAgentOptions): Promise<void> {
    const acmeOptions = options.acme!;
    if (!acmeOptions.certificateKeyPath || !acmeOptions.certificatePath) {
      throw new Error('Cluster 模式需要提供 certificateKeyPath 与 certificatePath。');
    }
    const manager = new ClusterCertificateManager({
      signalEndpoint: options.signalEndpoint,
      nodeId: options.nodeId,
      nodeToken: options.nodeToken,
      certificateKeyPath: acmeOptions.certificateKeyPath,
      certificatePath: acmeOptions.certificatePath,
      fullChainPath: acmeOptions.fullChainPath,
      renewBeforeDays: acmeOptions.renewBeforeDays,
      onCertificateInstalled: acmeOptions.postDeployCommand ? () => this.runPostDeploy(acmeOptions.postDeployCommand!) : undefined,
    });
    this.clusterCertificate = manager;
    await manager.start();
  }

  private async runPostDeploy(command: string[]): Promise<void> {
    const [ executable, ...args ] = command;
    if (!executable) {
      return;
    }
    await new Promise<void>((resolve, reject) => {
      const child = spawn(executable, args, { stdio: 'inherit' });
      child.on('error', reject);
      child.on('exit', (code) => {
        if (code === 0) {
          resolve();
        } else {
          reject(new Error(`命令 ${executable} 退出码 ${code}`));
        }
      });
    });
  }

  private buildTunnelHeartbeatPayload(): Record<string, unknown> | undefined {
    const status: FrpcRuntimeStatus | undefined = this.frpManager?.getStatus();
    if (!status) {
      return undefined;
    }
    return { client: status };
  }

  /**
   * 获取网络信息（带缓存，每分钟刷新一次）
   */
  private async getNetworkInfo(): Promise<{ ipv4?: string; ipv6?: string }> {
    const now = Date.now();
    
    // 如果缓存过期，重新检测
    if (!this.cachedNetworkInfo || (now - this.lastNetworkDetection) > this.networkDetectionIntervalMs) {
      if (this.networkDetector) {
        try {
          this.cachedNetworkInfo = await this.networkDetector.detectNetworkAddresses();
          this.lastNetworkDetection = now;
        } catch (error: unknown) {
          this.logger.debug(`Network detection failed: ${(error as Error).message}`);
        }
      }
    }
    
    // 优先返回公网地址
    return {
      ipv4: this.cachedNetworkInfo?.ipv4Public ?? this.cachedNetworkInfo?.ipv4,
      ipv6: this.cachedNetworkInfo?.ipv6Public ?? this.cachedNetworkInfo?.ipv6,
    };
  }
}

function addressEvidenceFromCandidates(candidates: Array<{ host?: string; address?: string; url?: string }>): CandidateAddressEvidence {
  const evidence = candidates.map(candidateAddressEvidence);
  return evidence.find((entry) => entry === 'explicit-host')
    ?? evidence.find((entry) => entry === 'explicit-address')
    ?? evidence.find((entry) => entry === 'signal-observed')
    ?? evidence.find((entry) => entry === 'candidate-url')
    ?? 'port-only';
}

function candidateAddressEvidence(candidate: { host?: string; address?: string; url?: string }): CandidateAddressEvidence {
  if (candidate.host) {
    return 'explicit-host';
  }
  if (candidate.address && candidate.url) {
    return 'explicit-address';
  }
  if (candidate.address) {
    return 'signal-observed';
  }
  if (candidate.url) {
    return 'candidate-url';
  }
  return 'port-only';
}
