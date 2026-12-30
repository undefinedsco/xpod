/**
 * Provision Handler
 *
 * Cloud 端的 SP 注册 API
 *
 * POST /provision/nodes  - SP 注册（公开，无需认证）
 *   返回 nodeId、nodeToken、serviceToken、provisionCode（自包含 JWT）
 *
 * provisionCode 是自包含 token，编码了 SP 的 publicUrl 和短期 serviceAccessToken。
 * Local Pod creation happens before the CSS Account create lock. CSS then
 * verifies a receipt against the SP service token hash stored in identity DB.
 *
 * GET /provision/status  - Local 端 SP 状态查询（公开）
 *   返回 SP 配置状态，供 Linx 查询
 */

import type { ServerResponse, IncomingMessage } from 'node:http';
import { randomUUID } from 'node:crypto';
import { getLoggerFor } from 'global-logger-factory';
import type { ApiServer } from '../ApiServer';
import { registerServiceInfoRoute } from './ServiceInfoHandler';
import { parseTunnelProvider } from '../../tunnel/TunnelProviderCatalog';
import type { AccessRoute } from '../../edge/reachability/types';
import { PUBLIC_ROUTE_MISSING_ISSUE, isPublicRouteMissing, type PublicRouteState } from '../../edge/reachability/PublicRouteState';
import type { EdgeNodeRepository } from '../../identity/drizzle/EdgeNodeRepository';
import type { ServiceTokenRepositoryPort } from '../../identity/drizzle/ServiceTokenRepository';
import type { DdnsRepository } from '../../identity/drizzle/DdnsRepository';
import type { DnsProvider } from '../../dns/DnsProvider';
import type { TunnelProvider, TunnelConfig } from '../../tunnel/TunnelProvider';
import { ProvisionCodeCodec } from '../../provision/ProvisionCodeCodec';
import { createServiceAccessToken } from '../../provision/ServiceAccessTokenCodec';
import { resolveLocalSetupPath, resolveLocalSetupProviderId, upsertLocalProvisionState } from '../../provision/LocalProvisionState';

export interface ProvisionHandlerOptions {
  repository: EdgeNodeRepository;
  ddnsRepo?: DdnsRepository;
  dnsProvider?: DnsProvider;
  tunnelProvider?: TunnelProvider;
  /** Cloud baseUrl，用于派生 provisionCode 签名密钥 */
  baseUrl: string;
  /** 节点域名根域名，如 "undefineds.site" */
  baseStorageDomain?: string;
  /** provisionCode 有效期（秒），默认 24 小时 */
  provisionCodeTtl?: number;
  /** Cloud → Local 回调 access token 有效期（秒），默认 15 分钟 */
  serviceAccessTokenTtl?: number;
  /** Cloud API 的规范入口，用于建立到托管 Local SP 的 P2P/最优路径。 */
  signalApiUrl?: string;
  /** 为一次 provisioning 签发短期 Cloud 信令凭据。 */
  serviceTokenRepository?: ServiceTokenRepositoryPort;
}

/** 默认 24 小时 */
const DEFAULT_TTL = 24 * 60 * 60;
const DEFAULT_SERVICE_ACCESS_TOKEN_TTL = 15 * 60;
const PROVISION_STATUS_REFRESH_GRACE_SECONDS = 5 * 60;

export function registerProvisionRoutes(
  server: ApiServer,
  options: ProvisionHandlerOptions,
): void {
  const logger = getLoggerFor('ProvisionHandler');
  const { repository, baseUrl, baseStorageDomain } = options;
  const ttl = options.provisionCodeTtl ?? DEFAULT_TTL;
  const serviceAccessTokenTtl = options.serviceAccessTokenTtl ?? DEFAULT_SERVICE_ACCESS_TOKEN_TTL;
  const codec = new ProvisionCodeCodec(baseUrl);

  /**
   * POST /provision/nodes
   *
   * SP 注册端点（公开，SP 启动时调用，此时用户可能还没有 Cloud 账号）
   *
   * Request:
   *   {
   *     publicUrl?: string,
   *     nodeId?: string,
   *     displayName?: string,
   *     ipv4?: string,
   *     serviceToken?: string,
   *     domainMode?: 'managed' | 'self-managed',
   *     spDomain?: string,
   *     localPort?: number,
   *     tunnelToken?: string
   *   }
   *
   * Response 201:
   *   { nodeId, nodeToken, serviceToken, provisionCode, spDomain? }
   */
  server.post('/provision/nodes', async (request, response) => {
    let body: {
      publicUrl?: string;
      nodeId?: string;
      nodeToken?: string;
      displayName?: string;
      ipv4?: string;
      serviceToken?: string;
      localPort?: number;
      tunnelToken?: string;
      tunnelMode?: 'client';
      domainMode?: 'managed' | 'self-managed';
      spDomain?: string;
    };
    try {
      body = await readJsonBody(request) as any ?? {};
    } catch {
      sendJson(response, 400, { error: 'Invalid JSON body' });
      return;
    }

    try {
      const domainMode = body.domainMode === 'self-managed' ? 'self-managed' : 'managed';
      const serviceTokenRepository = options.serviceTokenRepository;
      const signalApiUrl = options.signalApiUrl;
      const hasManagedSignalRoute = domainMode === 'managed'
        && Boolean(serviceTokenRepository && signalApiUrl);
      const hasLegacyManagedRoute = Boolean(
        body.ipv4
        || body.tunnelToken
        || (options.tunnelProvider && body.localPort && body.localPort > 0),
      );
      const requestedManagedDomain = normalizeRequestedManagedDomain(body.spDomain, baseStorageDomain);
      const shouldAllocateManagedPublicUrl = !body.publicUrl && domainMode === 'managed' && Boolean(baseStorageDomain);
      if (shouldAllocateManagedPublicUrl && !hasManagedSignalRoute && !hasLegacyManagedRoute) {
        sendJson(response, 503, { error: 'Managed route is not configured' });
        return;
      }
      const preallocatedNodeId = shouldAllocateManagedPublicUrl
        ? (body.nodeId ?? randomUUID())
        : undefined;
      const preallocatedSubdomainPrefix = preallocatedNodeId
        ? resolveManagedSubdomainPrefix({
            domainMode,
            baseStorageDomain,
            requestedManagedDomain,
            nodeId: preallocatedNodeId,
          })
        : undefined;
      const preallocatedSpDomain = preallocatedSubdomainPrefix
        ? `${preallocatedSubdomainPrefix}.${baseStorageDomain}`
        : undefined;
      const effectivePublicUrl = body.publicUrl ?? derivePublicUrlFromSpDomain(preallocatedSpDomain);

      if (!effectivePublicUrl) {
        sendJson(response, 400, { error: 'publicUrl is required' });
        return;
      }

      if (preallocatedSubdomainPrefix && baseStorageDomain && options.ddnsRepo) {
        const existing = await options.ddnsRepo.getRecord(preallocatedSubdomainPrefix);
        if (existing?.nodeId && existing.nodeId !== preallocatedNodeId) {
          sendJson(response, 409, {
            error: 'spDomain already allocated',
            spDomain: preallocatedSpDomain,
          });
          return;
        }
      }

      try {
        new URL(effectivePublicUrl);
      } catch {
        sendJson(response, 400, { error: 'Invalid publicUrl format' });
        return;
      }

      const result = await repository.registerSpNode({
        publicUrl: effectivePublicUrl,
        displayName: body.displayName,
        nodeId: preallocatedNodeId ?? body.nodeId,
        nodeToken: body.nodeToken,
        serviceToken: body.serviceToken,
      });

      const subdomainPrefix = preallocatedSubdomainPrefix
        ?? resolveManagedSubdomainPrefix({
          domainMode,
          baseStorageDomain,
          requestedManagedDomain,
          nodeId: result.nodeId,
        });
      const spDomain = subdomainPrefix
        ? `${subdomainPrefix}.${baseStorageDomain}`
        : undefined;
      const managedPublicUrl = derivePublicUrlFromSpDomain(spDomain);
      const provisionSpUrl = body.publicUrl ?? managedPublicUrl ?? effectivePublicUrl;
      let tunnelState: ManagedTunnelState | undefined;
      try {
        tunnelState = await ensureManagedTunnelState({
          repository,
          nodeId: result.nodeId,
          subdomainPrefix,
          publicUrl: provisionSpUrl,
          localPort: body.localPort,
          ipv4: body.ipv4,
          tunnelToken: body.tunnelToken,
          ddnsRepo: options.ddnsRepo,
          dnsProvider: options.dnsProvider,
          // A Cloud-managed Local SP already has a short-lived signal route.
          // Do not make first-run provisioning depend on Cloudflare Tunnel
          // creation when that route is available. An explicit client tunnel
          // token still takes precedence inside ensureManagedTunnelState.
          tunnelProvider: hasManagedSignalRoute ? undefined : options.tunnelProvider,
          baseStorageDomain,
        });
      } catch (error) {
        if (error instanceof InvalidTunnelTokenError) {
          throw error;
        }
        if (domainMode === 'managed' && body.localPort && !body.ipv4) {
          logger.error(`Failed to provision managed tunnel for ${result.nodeId}: ${error}`);
          sendJson(response, 503, { error: 'managed_tunnel_unavailable' });
          return;
        }
        throw error;
      }

      if (body.ipv4 || subdomainPrefix) {
        await repository.updateNodeMode(result.nodeId, {
          accessMode: tunnelState?.mode === 'tunnel' ? 'proxy' : 'direct',
          ipv4: body.ipv4,
          subdomain: subdomainPrefix,
        });
      }

      // 生成自包含 provisionCode（编码 SP 信息和短期 serviceAccessToken，长期 serviceToken 只保留给 Local 持久化/刷新）
      const nowSeconds = Math.floor(Date.now() / 1000);
      const accessTtl = Math.min(ttl, serviceAccessTokenTtl);
      const serviceAccessTokenExp = nowSeconds + accessTtl;
      const serviceAccessToken = createServiceAccessToken({
        serviceToken: result.serviceToken,
        subject: result.nodeId,
        scopes: ['pod:provision', 'webid:lookup'],
        expiresAt: serviceAccessTokenExp,
      });
      let routeAccess: { token: string; signalApiUrl: string } | undefined;
      if (hasManagedSignalRoute && serviceTokenRepository && signalApiUrl) {
        const token = await serviceTokenRepository.createToken({
          serviceType: 'cloud',
          serviceId: `provision:${result.nodeId}:${randomUUID()}`,
          scopes: ['network:read', 'network:connect'],
          expiresAt: new Date(serviceAccessTokenExp * 1000),
        });
        routeAccess = {
          token: token.token,
          signalApiUrl,
        };
      }
      const provisionCode = codec.encode({
        spUrl: provisionSpUrl,
        serviceAccessToken,
        serviceAccessTokenExp,
        ...(routeAccess ? {
          signalApiUrl: ensureTrailingSlash(routeAccess.signalApiUrl),
          routeAccessToken: routeAccess.token,
          routeAccessTokenExp: serviceAccessTokenExp,
        } : {}),
        nodeId: result.nodeId,
        spDomain,
        exp: serviceAccessTokenExp,
      });

      logger.info(`Registered SP node ${result.nodeId} at ${provisionSpUrl}${spDomain ? `, spDomain: ${spDomain}` : ''}`);

      const responseBody: Record<string, unknown> = {
        nodeId: result.nodeId,
        nodeToken: result.nodeToken,
        serviceToken: result.serviceToken,
        provisionCode,
      };
      if (managedPublicUrl) {
        responseBody.publicUrl = managedPublicUrl;
      }
      if (spDomain) {
        responseBody.spDomain = spDomain;
      }
      if (tunnelState?.tunnelConfig?.tunnelToken) {
        responseBody.tunnelToken = tunnelState.tunnelConfig.tunnelToken;
      }
      if (tunnelState?.tunnelConfig?.provider) {
        responseBody.tunnelProvider = tunnelState.tunnelConfig.provider;
      }
      if (tunnelState?.tunnelConfig?.endpoint) {
        responseBody.tunnelEndpoint = tunnelState.tunnelConfig.endpoint;
      }

      sendJson(response, 201, responseBody);
    } catch (error) {
      if (error instanceof InvalidTunnelTokenError) {
        sendJson(response, 400, { error: error.message });
        return;
      }
      logger.error(`Failed to register SP node: ${error}`);
      sendJson(response, 500, { error: 'Failed to register SP node' });
    }
  }, { public: true });

  logger.info('Provision routes registered');
}

interface ManagedTunnelState {
  mode: 'direct' | 'tunnel';
  tunnelConfig?: TunnelConfig;
}

class InvalidTunnelTokenError extends Error {}

async function ensureManagedTunnelState(options: {
  repository: EdgeNodeRepository;
  ddnsRepo?: DdnsRepository;
  dnsProvider?: DnsProvider;
  tunnelProvider?: TunnelProvider;
  nodeId: string;
  subdomainPrefix?: string;
  baseStorageDomain?: string;
  publicUrl: string;
  localPort?: number;
  ipv4?: string;
  tunnelToken?: string;
}): Promise<ManagedTunnelState | undefined> {
  const {
    repository,
    ddnsRepo,
    dnsProvider,
    tunnelProvider,
    nodeId,
    subdomainPrefix,
    baseStorageDomain,
    publicUrl,
    localPort,
    ipv4,
    tunnelToken,
  } = options;

  if (!subdomainPrefix || !baseStorageDomain) {
    return undefined;
  }

  const mode: 'direct' | 'tunnel' = ipv4 ? 'direct' : 'tunnel';

  if (mode === 'direct') {
    if (ddnsRepo) {
      const existing = await ddnsRepo.getRecord(subdomainPrefix);
      if (!existing) {
        await ddnsRepo.allocateSubdomain({
          subdomain: subdomainPrefix,
          domain: baseStorageDomain,
          nodeId,
          ipAddress: ipv4,
        });
      }
    }

    return { mode };
  }

  if (tunnelToken) {
    if (!localPort || localPort <= 0) {
      throw new InvalidTunnelTokenError('localPort is required when tunnelToken is provided');
    }

    return {
      mode,
      tunnelConfig: await ensureManagedTokenTunnelState({
        repository,
        ddnsRepo,
        dnsProvider,
        nodeId,
        subdomainPrefix,
        baseStorageDomain,
        publicUrl,
        localPort,
        tunnelToken,
      }),
    };
  }

  if (ddnsRepo) {
    const existing = await ddnsRepo.getRecord(subdomainPrefix);
    if (!existing) {
      await ddnsRepo.allocateSubdomain({
        subdomain: subdomainPrefix,
        domain: baseStorageDomain,
        nodeId,
      });
    }
  }

  if (!tunnelProvider || !localPort || localPort <= 0) {
    return { mode };
  }

  const metadataRecord = await repository.getNodeMetadata(nodeId);
  const metadata = metadataRecord?.metadata as Record<string, unknown> | null;
  const existingTunnel = readManagedTunnelConfig(metadata);
  if (existingTunnel && existingTunnel.subdomain === subdomainPrefix && existingTunnel.localPort === localPort) {
    return {
      mode,
      tunnelConfig: existingTunnel.config,
    };
  }

  const tunnelConfig = await tunnelProvider.setup({
    subdomain: subdomainPrefix,
    localPort,
  });

  await repository.mergeNodeMetadata(nodeId, {
    managedTunnel: {
      provider: tunnelConfig.provider,
      tunnelId: tunnelConfig.tunnelId,
      tunnelToken: tunnelConfig.tunnelToken,
      endpoint: tunnelConfig.endpoint,
      subdomain: subdomainPrefix,
      localPort,
      configuredAt: new Date().toISOString(),
    },
  });

  return {
    mode,
    tunnelConfig,
  };
}

async function ensureManagedTokenTunnelState(options: {
  repository: EdgeNodeRepository;
  ddnsRepo?: DdnsRepository;
  dnsProvider?: DnsProvider;
  nodeId: string;
  subdomainPrefix: string;
  baseStorageDomain: string;
  publicUrl: string;
  localPort: number;
  tunnelToken: string;
}): Promise<TunnelConfig> {
  const {
    repository,
    ddnsRepo,
    dnsProvider,
    nodeId,
    subdomainPrefix,
    baseStorageDomain,
    publicUrl,
    localPort,
    tunnelToken,
  } = options;

  const parsed = parseCloudflareTunnelToken(tunnelToken);
  if (!parsed?.tunnelId) {
    throw new InvalidTunnelTokenError('Invalid Cloudflare tunnel token');
  }

  const endpoint = `https://${subdomainPrefix}.${baseStorageDomain}`;
  const cnameTarget = `${parsed.tunnelId}.cfargotunnel.com`;

  if (ddnsRepo) {
    const existing = await ddnsRepo.getRecord(subdomainPrefix);
    if (!existing) {
      await ddnsRepo.allocateSubdomain({
        subdomain: subdomainPrefix,
        domain: baseStorageDomain,
        nodeId,
        ipAddress: cnameTarget,
        recordType: 'CNAME',
      });
    } else if (
      existing.recordType !== 'CNAME'
      || existing.ipAddress !== cnameTarget
      || existing.ipv6Address
    ) {
      await ddnsRepo.updateRecordIp(subdomainPrefix, {
        ipAddress: cnameTarget,
        ipv6Address: null,
        recordType: 'CNAME',
      });
    }
  }

  if (dnsProvider) {
    await dnsProvider.upsertRecord({
      domain: baseStorageDomain,
      subdomain: subdomainPrefix,
      type: 'CNAME',
      value: cnameTarget,
      ttl: 60,
    });
  }

  const config: TunnelConfig = {
    provider: 'cloudflare',
    subdomain: subdomainPrefix,
    endpoint,
    tunnelId: parsed.tunnelId,
    tunnelToken,
  };

  await repository.mergeNodeMetadata(nodeId, {
    managedTunnel: {
      provider: config.provider,
      tunnelId: config.tunnelId,
      tunnelToken: config.tunnelToken,
      endpoint: config.endpoint,
      subdomain: subdomainPrefix,
      localPort,
      configuredAt: new Date().toISOString(),
      source: 'client-token',
    },
  });

  return config;
}

function parseCloudflareTunnelToken(token: string): { accountId?: string; tunnelId?: string } | undefined {
  const decoded = decodeJsonBase64UrlSegment(token) ?? decodeJsonBase64UrlSegment(token.split('.')[0] ?? '');
  if (!decoded || typeof decoded !== 'object') {
    return undefined;
  }

  const value = decoded as Record<string, unknown>;
  return {
    accountId: typeof value.a === 'string' ? value.a : undefined,
    tunnelId: typeof value.t === 'string' ? value.t : undefined,
  };
}

function decodeJsonBase64UrlSegment(segment: string): unknown {
  if (!segment) {
    return undefined;
  }

  try {
    const normalized = segment.replace(/-/g, '+').replace(/_/g, '/');
    const padding = normalized.length % 4 === 0 ? '' : '='.repeat(4 - (normalized.length % 4));
    const json = Buffer.from(`${normalized}${padding}`, 'base64').toString('utf8');
    return JSON.parse(json);
  } catch {
    return undefined;
  }
}

export function readManagedTunnelConfig(metadata: Record<string, unknown> | null): { subdomain?: string; localPort?: number; config: TunnelConfig } | undefined {
  const raw = metadata?.managedTunnel;
  if (!raw || typeof raw !== 'object') {
    return undefined;
  }

  const value = raw as Record<string, unknown>;
  const provider = value.provider;
  const endpoint = value.endpoint;
  const tunnelToken = value.tunnelToken;
  const tunnelId = value.tunnelId;
  const subdomain = typeof value.subdomain === 'string' ? value.subdomain : undefined;
  const localPort = typeof value.localPort === 'number' ? value.localPort : undefined;

  // Provision callers historically spell Sakura with a hyphen; the catalogue owns the
  // canonical id, so accept either spelling and store one.
  const canonicalProvider = parseTunnelProvider(provider);
  if (
    (canonicalProvider !== 'cloudflare' && canonicalProvider !== 'frp' && canonicalProvider !== 'sakura_frp')
    || typeof endpoint !== 'string'
  ) {
    return undefined;
  }

  return {
    subdomain,
    localPort,
    config: {
      provider: canonicalProvider,
      subdomain: subdomain ?? 'local',
      endpoint,
      tunnelId: typeof tunnelId === 'string' ? tunnelId : undefined,
      tunnelToken: typeof tunnelToken === 'string' ? tunnelToken : undefined,
    },
  };
}

/**
 * Local 端 SP 状态查询路由
 */
export interface ProvisionStatusOptions {
  /** Cloud API 端点 */
  cloudUrl?: string;
  /** 节点 ID */
  nodeId?: string;
  /** 节点 Token */
  nodeToken?: string;
  /** SP service token，刷新 provisionCode 时回传给 Cloud */
  serviceToken?: string;
  /** 当前 SP canonical public URL */
  publicUrl?: string;
  /** Internal provenance: a transport fallback is not an allocated/canonical node address. */
  publicUrlIsFallback?: boolean;
  /** SP 子域名 */
  spDomain?: string;
  /** 本地端口，供 Cloud 管理 tunnel 元数据 */
  localPort?: number;
  /** tunnel token，供 Cloud 维护托管域名连通性 */
  tunnelToken?: string;
  /** Cloud baseUrl，用于拼 provisionUrl */
  cloudBaseUrl?: string;
  /** provisionCode（可选，由环境变量传入） */
  provisionCode?: string;
  /**
   * Live state of the public route, read per request.
   *
   * A configured tunnel is not the same thing as a reachable public route, and a
   * node whose tunnel is down still owns a canonical URL that same-machine
   * clients reach over the loopback access route (`docs/multi-channel-access.md`).
   * Clients need to tell those apart before they decide whether a canonical
   * request can leave the machine, so this is reported rather than implied.
   */
  readPublicRoute?: () => PublicRouteStatus | Promise<PublicRouteStatus>;
  /**
   * Every access point this node can currently prove it offers, read per request.
   *
   * A canonical URL is one identity reachable over several physical paths, and
   * only the client knows which path it is standing on, so the runtime reports
   * the paths themselves (canonical public route, tunnel, ...) instead of picking
   * one for the client (`docs/multi-channel-access.md`).
   */
  readAccessRoutes?: () => AccessRoute[] | Promise<AccessRoute[]>;
  /** Persist refreshed local-only setup state to the single local setup file. */
  persistState?: (state: ProvisionStatusStateUpdate) => Promise<void> | void;
  /** 测试/调试注入 */
  fetchImpl?: typeof fetch;
  now?: () => number;
  refreshGraceSeconds?: number;
}

/** What a client can learn about reaching this node's canonical URL from outside. */
export type PublicRouteStatus = PublicRouteState;

/**
 * Only the facts a client needs to rank and use an access point are reported:
 * where it points, how it is reached and whether it is currently known to work.
 */
function reportableAccessRoutes(routes: AccessRoute[] | undefined): Array<Record<string, unknown>> {
  return (routes ?? []).map((route) => ({
    id: route.id,
    kind: route.kind,
    targetUrl: route.targetUrl,
    priority: route.priority,
    requiresManagedClient: route.requiresManagedClient,
    visibility: route.visibility,
    health: route.health,
  }));
}

export interface ProvisionStatusStateUpdate {  nodeId: string;
  nodeToken: string;
  serviceToken: string;
  provisionCode: string;
  publicUrl?: string;
  spDomain?: string;
  tunnelToken?: string;
  tunnelProvider?: string;
  tunnelEndpoint?: string;
  cloudUrl?: string;
  cloudBaseUrl?: string;
}

export function registerProvisionStatusRoute(
  server: ApiServer,
  options: ProvisionStatusOptions,
): void {
  const logger = getLoggerFor('ProvisionStatusHandler');
  const fetchImpl = options.fetchImpl ?? fetch;
  const now = options.now ?? (() => Date.now());
  const refreshGraceSeconds = options.refreshGraceSeconds ?? PROVISION_STATUS_REFRESH_GRACE_SECONDS;
  const state: ProvisionStatusState = {
    provisionCode: options.provisionCode,
    nodeId: options.nodeId,
    nodeToken: options.nodeToken,
    serviceToken: options.serviceToken,
    publicUrl: normalizeUrl(options.publicUrl),
    publicUrlIsFallback: options.publicUrlIsFallback ?? false,
    spDomain: options.spDomain,
    tunnelToken: undefined,
    tunnelProvider: undefined,
    tunnelEndpoint: undefined,
  };
  let refreshPromise: Promise<void> | undefined;

  registerServiceInfoRoute(server, () => ({
    edition: 'local',
    managed: Boolean(options.cloudUrl),
    publicUrl: state.publicUrlIsFallback ? undefined : state.publicUrl,
    oidcIssuer: options.cloudBaseUrl ?? options.cloudUrl,
  }));

  async function readPublicRouteBody(): Promise<PublicRouteState> {
    let publicRoute: PublicRouteStatus | undefined;
    try {
      publicRoute = await options.readPublicRoute?.();
    } catch (error) {
      logger.warn(`Failed to read public route state: ${error}`);
    }
    return {
      configured: Boolean(publicRoute?.configured),
      available: Boolean(publicRoute?.available),
      ...(publicRoute?.provider ? { provider: publicRoute.provider } : {}),
      ...(publicRoute?.endpoint ? { endpoint: publicRoute.endpoint } : {}),
    };
  }

  // Read-only twin of the publicRoute part of /provision/status. The status
  // route refreshes provisionCode and calls Cloud, so the heartbeat must not
  // poll it; this one has no side effects.
  server.get('/provision/public-route', async (_request, response) => {
    if (!options.readPublicRoute) {
      sendJson(response, 404, { error: 'public_route_unavailable' });
      return;
    }
    const publicRoute = await readPublicRouteBody();
    sendJson(response, 200, {
      publicRoute,
      ...(isPublicRouteMissing(publicRoute) ? { issue: PUBLIC_ROUTE_MISSING_ISSUE } : {}),
    });
  });

  server.get('/provision/status', async (_request, response) => {
    const registered = Boolean(options.nodeId && options.nodeToken && options.cloudUrl);

    const body: Record<string, unknown> = {
      registered,
      managed: Boolean(options.cloudUrl),
    };

    // Route discovery is needed by browser clients even before Cloud has
    // registered this Local instance. In development the UI and Gateway use
    // different loopback origins, so withholding the canonical URL makes
    // same-Xpod Account controls look like an untrusted cross-origin server.
    if (state.publicUrl) {
      body.publicUrl = state.publicUrl;
    }

    // Identity belongs to the configured IdP even while this device is being
    // registered. Provisioning credentials remain gated below; Account login
    // must not depend on obtaining permission to create a Local Pod first.
    if (options.cloudUrl && options.cloudBaseUrl) {
      body.cloudUrl = options.cloudUrl;
      body.oidcIssuer = normalizeUrl(options.cloudBaseUrl);
    }

    // Whether the canonical URL is reachable from outside is a separate fact
    // from whether it exists. A failed read is reported as unavailable, never as
    // available, because guessing here would send a same-machine client to a
    // public route that does not answer.
    if (options.readPublicRoute) {
      const publicRoute = await readPublicRouteBody();
      body.publicRoute = publicRoute;
      if (isPublicRouteMissing(publicRoute)) {
        logger.warn(`${PUBLIC_ROUTE_MISSING_ISSUE.message}`);
        body.issue = PUBLIC_ROUTE_MISSING_ISSUE;
      }
    }

    // Access points are reported as data: which one is best depends on where the
    // client stands, which only the client knows.
    if (options.readAccessRoutes) {
      let routes: AccessRoute[] | undefined;
      try {
        routes = await options.readAccessRoutes();
      } catch (error) {
        logger.warn(`Failed to read access routes: ${error}`);
      }
      body.routes = reportableAccessRoutes(routes);
    }

    if (registered) {
      const canRefresh = canRefreshProvisionStatus(options, state);
      const currentNow = now();
      const requiresManagedRoute = Boolean(canRefresh && options.cloudUrl && state.spDomain);
      const fresh = isProvisionCodeFresh(state.provisionCode, currentNow, refreshGraceSeconds, {
        requireManagedRoute: requiresManagedRoute,
      });
      const codeState = inspectProvisionCodeExpiration(state.provisionCode);
      if (!canRefresh && codeState.kind !== 'missing' && !isProvisionCodeUsable(state.provisionCode, currentNow, {
        requireManagedRoute: requiresManagedRoute,
      })) {
        body.error = 'provision_refresh_unavailable';
        body.message = 'Local managed-route credentials are unavailable. Please reconnect this Xpod and try again.';
      }

      if (!body.error && canRefresh && !fresh) {
        let didRefresh = false;
        refreshPromise ??= refreshProvisionStatus({
          options,
          state,
          fetchImpl,
          logger,
        }).finally(() => {
          refreshPromise = undefined;
        });
        try {
          await refreshPromise;
          didRefresh = true;
        } catch (error) {
          logger.warn(`Failed to refresh provisionCode for ${state.nodeId}: ${error}`);
          if (!isProvisionCodeUsable(state.provisionCode, now(), {
            requireManagedRoute: requiresManagedRoute,
          })) {
            body.error = 'provision_refresh_failed';
            body.message = 'Local managed-route credentials could not be refreshed. Please try again later.';
          }
        }
        if (didRefresh) {
          await persistProvisionStatusState(options, state, logger);
        }
      }

      body.nodeId = state.nodeId ?? options.nodeId;
      if (state.spDomain) {
        body.spDomain = state.spDomain;
      }
      if (!body.error && state.provisionCode) {
        body.provisionCode = state.provisionCode;
      }
      if (options.cloudBaseUrl) {
        const provisionUrl = !body.error && state.provisionCode
          ? `${options.cloudBaseUrl.replace(/\/$/, '')}/.account/create-pod/?provisionCode=${encodeURIComponent(state.provisionCode)}`
          : `${options.cloudBaseUrl.replace(/\/$/, '')}/.account/`;
        body.provisionUrl = provisionUrl;
      }
    }

    sendJson(response, 200, body);
  }, { public: true });

  logger.info('Provision status route registered');
}

export function createLocalSetupProvisionStateWriter(
  setupPath: string | undefined,
  providerId: string | undefined,
): ProvisionStatusOptions['persistState'] | undefined {
  const targetPath = resolveLocalSetupPath(setupPath);
  const targetProviderId = resolveLocalSetupProviderId(providerId);
  return async (state): Promise<void> => {
    upsertLocalProvisionState(targetPath, targetProviderId, state);
  };
}

async function persistProvisionStatusState(
  options: ProvisionStatusOptions,
  state: ProvisionStatusState,
  logger: ReturnType<typeof getLoggerFor>,
): Promise<void> {
  if (!options.persistState || !state.nodeId || !state.nodeToken || !state.serviceToken || !state.provisionCode) {
    return;
  }

  try {
    await options.persistState({
      nodeId: state.nodeId,
      nodeToken: state.nodeToken,
      serviceToken: state.serviceToken,
      provisionCode: state.provisionCode,
      publicUrl: state.publicUrl,
      spDomain: state.spDomain,
      tunnelToken: state.tunnelToken,
      tunnelProvider: state.tunnelProvider,
      tunnelEndpoint: state.tunnelEndpoint,
      cloudUrl: options.cloudUrl,
      cloudBaseUrl: options.cloudBaseUrl,
    });
  } catch (error) {
    logger.warn(`Failed to persist refreshed local provision state: ${error}`);
  }
}

interface ProvisionStatusState {
  provisionCode?: string;
  nodeId?: string;
  nodeToken?: string;
  serviceToken?: string;
  publicUrl?: string;
  publicUrlIsFallback: boolean;
  spDomain?: string;
  tunnelToken?: string;
  tunnelProvider?: string;
  tunnelEndpoint?: string;
}

interface ProvisionNodeRefreshResponse {
  nodeId: string;
  nodeToken: string;
  serviceToken: string;
  provisionCode: string;
  publicUrl?: string;
  spDomain?: string;
  tunnelToken?: string;
  tunnelProvider?: string;
  tunnelEndpoint?: string;
}

function canRefreshProvisionStatus(options: ProvisionStatusOptions, state: ProvisionStatusState): boolean {
  return Boolean(
    options.cloudUrl
    && state.nodeId
    && state.nodeToken
    && state.serviceToken
    && state.publicUrl,
  );
}

async function refreshProvisionStatus(options: {
  options: ProvisionStatusOptions;
  state: ProvisionStatusState;
  fetchImpl: typeof fetch;
  logger: ReturnType<typeof getLoggerFor>;
}): Promise<void> {
  const { options: statusOptions, state, fetchImpl, logger } = options;
  const endpoint = new URL('/provision/nodes', ensureTrailingSlash(statusOptions.cloudUrl!)).toString();
  const requestBody: Record<string, unknown> = {
    publicUrl: state.publicUrl,
    nodeId: state.nodeId,
    nodeToken: state.nodeToken,
    serviceToken: state.serviceToken,
    domainMode: state.spDomain ? 'managed' : 'self-managed',
    spDomain: state.spDomain,
  };

  if (statusOptions.localPort && statusOptions.localPort > 0) {
    requestBody.localPort = statusOptions.localPort;
  }
  if (statusOptions.tunnelToken) {
    requestBody.tunnelToken = statusOptions.tunnelToken;
    requestBody.tunnelMode = 'client';
  }

  let result = await fetchImpl(endpoint, {
    method: 'POST',
    headers: {
      Accept: 'application/json',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(requestBody),
  });

  // Tunnel maintenance is ancillary to credential refresh. A Cloud tunnel
  // backend outage must not invalidate an otherwise healthy Local session.
  if (
    !result.ok
    && ('localPort' in requestBody || 'tunnelToken' in requestBody)
  ) {
    await result.text().catch(() => '');
    delete requestBody.localPort;
    delete requestBody.tunnelToken;
    delete requestBody.tunnelMode;
    result = await fetchImpl(endpoint, {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(requestBody),
    });
  }

  if (!result.ok) {
    const detail = await result.text().catch(() => '');
    throw new Error(detail || `HTTP ${result.status}`);
  }

  const payload = await result.json().catch(() => undefined) as Partial<ProvisionNodeRefreshResponse> | undefined;
  if (
    !payload
    || typeof payload.nodeId !== 'string'
    || typeof payload.nodeToken !== 'string'
    || typeof payload.serviceToken !== 'string'
    || typeof payload.provisionCode !== 'string'
  ) {
    throw new Error('Cloud returned an incomplete provision refresh response.');
  }

  const requiresManagedRoute = Boolean(statusOptions.cloudUrl && (payload.spDomain ?? state.spDomain));
  const refreshedAt = statusOptions.now?.() ?? Date.now();
  if (!isProvisionCodeUsable(payload.provisionCode, refreshedAt, { requireManagedRoute: requiresManagedRoute })) {
    throw new Error(requiresManagedRoute
      ? 'Cloud returned a provision code without usable managed-route credentials.'
      : 'Cloud returned an unusable provision code.');
  }

  state.nodeId = payload.nodeId;
  state.nodeToken = payload.nodeToken;
  state.serviceToken = payload.serviceToken;
  state.provisionCode = payload.provisionCode;
  const assignedPublicUrl = normalizeUrl(payload.publicUrl);
  if (assignedPublicUrl) {
    state.publicUrl = assignedPublicUrl;
    state.publicUrlIsFallback = false;
  }
  state.spDomain = typeof payload.spDomain === 'string' ? payload.spDomain : state.spDomain;
  state.tunnelToken = typeof payload.tunnelToken === 'string' ? payload.tunnelToken : state.tunnelToken;
  state.tunnelProvider = typeof payload.tunnelProvider === 'string' ? payload.tunnelProvider : state.tunnelProvider;
  state.tunnelEndpoint = typeof payload.tunnelEndpoint === 'string' ? payload.tunnelEndpoint : state.tunnelEndpoint;

  process.env.XPOD_NODE_ID = state.nodeId;
  process.env.XPOD_NODE_TOKEN = state.nodeToken;
  process.env.XPOD_SERVICE_TOKEN = state.serviceToken;
  process.env.XPOD_PROVISION_CODE = state.provisionCode;
  if (statusOptions.cloudBaseUrl) {
    process.env.XPOD_PROVISION_URL = `${statusOptions.cloudBaseUrl.replace(/\/$/u, '')}/.account/create-pod/?provisionCode=${encodeURIComponent(state.provisionCode)}`;
  }
  if (state.spDomain) {
    process.env.XPOD_SP_DOMAIN = state.spDomain;
  }

  logger.info(`Refreshed provisionCode for ${state.nodeId}`);
}

function isProvisionCodeFresh(
  code: string | undefined,
  nowMs: number,
  graceSeconds: number,
  options: { requireManagedRoute?: boolean } = {},
): boolean {
  const state = inspectProvisionCodeExpiration(code);
  return state.kind === 'self-contained'
    && state.expiresAt > Math.floor(nowMs / 1000) + graceSeconds
    && (!options.requireManagedRoute || state.hasManagedRoute);
}

function isProvisionCodeUsable(
  code: string | undefined,
  nowMs: number,
  options: { requireManagedRoute?: boolean } = {},
): boolean {
  const state = inspectProvisionCodeExpiration(code);
  if (state.kind === 'legacy') {
    return !options.requireManagedRoute;
  }
  return state.kind === 'self-contained'
    && state.expiresAt > Math.floor(nowMs / 1000)
    && (!options.requireManagedRoute || state.hasManagedRoute);
}

function inspectProvisionCodeExpiration(code: string | undefined): { kind: 'missing' | 'legacy' | 'invalid' } | { kind: 'self-contained'; expiresAt: number; hasManagedRoute: boolean } {
  if (!code) {
    return { kind: 'missing' };
  }
  const dotIndex = code.indexOf('.');
  if (dotIndex <= 0) {
    return { kind: 'legacy' };
  }

  try {
    const payload = JSON.parse(Buffer.from(code.slice(0, dotIndex), 'base64url').toString('utf8')) as {
      exp?: unknown;
      nodeId?: unknown;
      routeAccessToken?: unknown;
      routeAccessTokenExp?: unknown;
      signalApiUrl?: unknown;
    };
    return typeof payload.exp === 'number' && Number.isFinite(payload.exp)
      ? {
        kind: 'self-contained',
        expiresAt: payload.exp,
        hasManagedRoute: typeof payload.nodeId === 'string'
          && typeof payload.signalApiUrl === 'string'
          && typeof payload.routeAccessToken === 'string'
          && typeof payload.routeAccessTokenExp === 'number',
      }
      : { kind: 'invalid' };
  } catch {
    return { kind: 'invalid' };
  }
}

function ensureTrailingSlash(value: string): string {
  return value.endsWith('/') ? value : `${value}/`;
}

function normalizeUrl(value: string | undefined): string | undefined {
  if (!value?.trim()) {
    return undefined;
  }

  try {
    return new URL(value.trim()).toString().replace(/\/+$/u, '') + '/';
  } catch {
    return value.trim().replace(/\/+$/u, '') + '/';
  }
}

async function readJsonBody(request: IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    let data = '';
    request.setEncoding('utf8');
    request.on('data', (chunk: string) => {
      data += chunk;
    });
    request.on('end', () => {
      if (!data) {
        resolve(undefined);
        return;
      }
      try {
        resolve(JSON.parse(data));
      } catch (error) {
        reject(error);
      }
    });
    request.on('error', reject);
  });
}

function sendJson(response: ServerResponse, status: number, data: unknown): void {
  response.statusCode = status;
  response.setHeader('Content-Type', 'application/json');
  response.end(JSON.stringify(data));
}

function derivePublicUrlFromSpDomain(spDomain: string | undefined): string | undefined {
  return spDomain ? `https://${spDomain}/` : undefined;
}

function normalizeRequestedManagedDomain(value: string | undefined, baseStorageDomain: string | undefined): string | undefined {
  if (!value || !baseStorageDomain) {
    return undefined;
  }

  const domain = value.trim().toLowerCase().replace(/^https?:\/\//u, '').replace(/\/.*$/u, '').replace(/\.$/u, '');
  const suffix = `.${baseStorageDomain.toLowerCase()}`;
  if (!domain.endsWith(suffix)) {
    return undefined;
  }

  const prefix = domain.slice(0, -suffix.length).replace(/[^a-z0-9-]/giu, '').slice(0, 63);
  if (!prefix) {
    return undefined;
  }

  return `${prefix}.${baseStorageDomain}`;
}

function resolveManagedSubdomainPrefix(options: {
  domainMode: 'managed' | 'self-managed';
  baseStorageDomain?: string;
  requestedManagedDomain?: string;
  nodeId: string;
}): string | undefined {
  if (options.domainMode !== 'managed' || !options.baseStorageDomain) {
    return undefined;
  }

  if (options.requestedManagedDomain) {
    const suffix = `.${options.baseStorageDomain}`;
    return options.requestedManagedDomain.slice(0, -suffix.length);
  }

  return options.nodeId.replace(/[^a-z0-9-]/gi, '').toLowerCase().slice(0, 63) || options.nodeId.split('-')[0];
}
