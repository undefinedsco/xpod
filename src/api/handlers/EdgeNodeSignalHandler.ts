import type { ServerResponse } from 'node:http';
import { parsePublicRouteState, publicRouteIssues } from '../../edge/reachability/PublicRouteState';
import { validateModelGatewayAdvertisement } from '../../edge/model-gateway/types';
import { getLoggerFor } from 'global-logger-factory';
import type { AuthenticatedRequest } from '../middleware/AuthMiddleware';
import type { ApiServer } from '../ApiServer';
import type { EdgeNodeRepository } from '../../identity/drizzle/EdgeNodeRepository';
import type { EdgeNodeDnsCoordinator } from '../../edge/EdgeNodeDnsCoordinator';
import type { EdgeNodeHealthProbeService } from '../../edge/EdgeNodeHealthProbeService';
import { isNodeAuth, getNodeId } from '../auth/AuthContext';

export interface EdgeNodeSignalHandlerOptions {
  repository: EdgeNodeRepository;
  dnsCoordinator?: EdgeNodeDnsCoordinator;
  healthProbeService?: EdgeNodeHealthProbeService;
}

/**
 * Handler for edge node signaling API
 *
 * POST /v1/signal - Edge node heartbeat/signal
 *
 * Requires API authentication and a nodeId in the request body.
 */
export function registerEdgeNodeSignalRoutes(server: ApiServer, options: EdgeNodeSignalHandlerOptions): void {
  const logger = getLoggerFor('EdgeNodeSignalHandler');
  const repo = options.repository;
  const { dnsCoordinator, healthProbeService } = options;

  // POST /v1/signal and /v1/signal/heartbeat - authenticated via nodeToken.
  const handleSignal = async (request: AuthenticatedRequest, response: ServerResponse, _params: Record<string, string>) => {
    const auth = request.auth;
    if (!auth) {
      sendJson(response, 401, { error: 'Authentication required' });
      return;
    }

    const body = await readJsonBody(request);
    if (!body || typeof body !== 'object') {
      sendJson(response, 400, { error: 'Request body must be a JSON object' });
      return;
    }
    const payload = body as Record<string, unknown>;

    // Resolve nodeId based on auth type
    let nodeId: string;

    if (isNodeAuth(auth)) {
      // nodeToken 认证：nodeId 来自认证结果，无需 owner 检查
      nodeId = getNodeId(auth)!;
    } else {
      sendJson(response, 501, { error: 'WebID/API-key based node signaling is temporarily unavailable' });
      return;
    }

    const now = new Date();

    try {
      // Get current metadata to merge
      const existing = await repo.getNodeMetadata(nodeId);
      const merged = mergeMetadata(existing?.metadata ?? {}, payload, now, nodeId);
      const metadata = merged.metadata;
      const modelGatewayIssue = merged.modelGatewayIssue;
      if (modelGatewayIssue) {
        logger.warn(`Dropped invalid modelGateway advertisement from node ${nodeId}: ${modelGatewayIssue}`);
      }

      // 从 DB connectivity 列注入 subdomain/ipv4，供 dnsCoordinator 使用
      const connectivityInfo = await repo.getNodeConnectivityInfo(nodeId);
      // The subdomain a node may publish is assigned by the control plane, never by the
      // node itself: a heartbeat must not be able to retarget another node's record.
      delete metadata.subdomain;
      if (isRecord(metadata.dns)) {
        metadata.dns = Object.fromEntries(
          Object.entries(metadata.dns).filter(([ key ]) => key !== 'subdomain'),
        );
      }
      if (connectivityInfo) {
        if (connectivityInfo.subdomain) {
          metadata.subdomain = connectivityInfo.subdomain;
        }
        if (connectivityInfo.ipv4 && !metadata.ipv4) {
          metadata.ipv4 = connectivityInfo.ipv4;
        }
        if (connectivityInfo.connectivityStatus && !metadata.connectivityStatus) {
          metadata.connectivityStatus = connectivityInfo.connectivityStatus;
        }
      }

      // Update heartbeat
      await repo.updateNodeHeartbeat(nodeId, metadata, now);

      // Update pods if provided
      if (Array.isArray(payload.pods)) {
        await repo.replaceNodePods(nodeId, payload.pods as string[]);
      }

      // 健康检查 → DNS 同步
      if (healthProbeService) {
        await healthProbeService.probeNode(nodeId);
        // 健康检查结果写入了 DB metadata，重新读取
        const freshMeta = await repo.getNodeMetadata(nodeId);
        if (freshMeta?.metadata) {
          const reachability = (freshMeta.metadata as Record<string, unknown>).reachability;
          if (reachability) {
            metadata.reachability = reachability;
            const status = (reachability as Record<string, unknown>).status;
            if (typeof status === 'string') {
              metadata.connectivityStatus = status === 'unreachable' ? 'unreachable' : 'reachable';
            }
          }
        }
      }

      if (dnsCoordinator) {
        // The control plane decides which subdomain this node owns; the coordinator gets
        // that assignment explicitly instead of reading it back out of node metadata.
        await dnsCoordinator.synchronize(nodeId, metadata, { subdomain: connectivityInfo?.subdomain });
      }

      logger.debug(`Signal received from node ${nodeId}`);

      const issues: Array<{ code: string; message: string }> = [
        ...publicRouteIssues(parsePublicRouteState(metadata.publicRoute)),
        ...(modelGatewayIssue ? [{ code: 'invalid_model_gateway_advertisement', message: modelGatewayIssue }] : []),
      ];
      sendJson(response, 200, {
        status: 'ok',
        nodeId,
        lastSeen: now.toISOString(),
        metadata,
        ...(issues.length > 0 ? { issues } : {}),
      });
    } catch (error) {
      logger.error(`Signal handling error for node ${nodeId}:`, error);
      if (error instanceof Error) {
        logger.error(`Stack trace: ${error.stack}`);
      }
      sendJson(response, 500, { error: 'Failed to process signal' });
    }
  };

  server.post('/v1/signal', handleSignal);
  server.post('/v1/signal/heartbeat', handleSignal);
}

function mergeMetadata(
  previous: Record<string, unknown>,
  payload: Record<string, unknown>,
  now: Date,
  nodeId: string,
): { metadata: Record<string, unknown>; modelGatewayIssue?: string } {
  const next: Record<string, unknown> = { ...previous };
  next.lastHeartbeatAt = now.toISOString();

  const nestedMetadata = isRecord(payload.metadata) ? payload.metadata : undefined;
  if (nestedMetadata) {
    Object.assign(next, nestedMetadata);
  }

  const copyIfPresent = (key: string) => {
    if (payload[key] !== undefined) {
      next[key] = payload[key];
    }
  };

  copyIfPresent('baseUrl');
  copyIfPresent('hostname');
  copyIfPresent('ipv4');
  copyIfPresent('ipv6');
  copyIfPresent('version');
  copyIfPresent('status');
  copyIfPresent('capabilities');
  copyIfPresent('reachability');
  copyIfPresent('directCandidates');
  copyIfPresent('tunnel');
  copyIfPresent('certificate');
  copyIfPresent('metrics');

  const payloadRoutes = normalizeRouteArray(payload.routes);
  const nestedRoutes = normalizeRouteArray(nestedMetadata?.routes);
  const routes = [...payloadRoutes, ...nestedRoutes];
  if (routes.length > 0) {
    next.routes = routes;
  }

  // Validate ephemeral AI capability advertisement strictly and bind it to the
  // authenticated nodeId + server clock. Never persist raw unvalidated payloads.
  const payloadCaps = isRecord(payload.capabilities) ? payload.capabilities : undefined;
  const nestedCaps = isRecord(nestedMetadata?.capabilities) ? nestedMetadata.capabilities : undefined;
  const previousCaps = isRecord(previous.capabilities) ? previous.capabilities : undefined;
  const incomingModelGateway = payload.modelGateway !== undefined
    ? payload.modelGateway
    : payloadCaps?.modelGateway !== undefined
      ? payloadCaps.modelGateway
      : nestedMetadata?.modelGateway !== undefined
        ? nestedMetadata.modelGateway
        : nestedCaps?.modelGateway;

  delete next.modelGateway;
  let modelGatewayIssue: string | undefined;

  if (incomingModelGateway !== undefined) {
    const baseCaps = isRecord(next.capabilities)
      ? { ...next.capabilities }
      : previousCaps
        ? { ...previousCaps }
        : {};
    delete baseCaps.modelGateway;

    const validated = validateModelGatewayAdvertisement(incomingModelGateway, { nodeId, now });
    if (validated.ok) {
      baseCaps.modelGateway = validated.value;
      next.capabilities = baseCaps;
    } else {
      modelGatewayIssue = validated.reason;
      if (Object.keys(baseCaps).length > 0) {
        next.capabilities = baseCaps;
      } else {
        delete next.capabilities;
      }
    }
  } else if (isRecord(next.capabilities) && next.capabilities.modelGateway !== undefined) {
    const baseCaps = { ...next.capabilities };
    delete baseCaps.modelGateway;
    if (previousCaps?.modelGateway !== undefined) {
      baseCaps.modelGateway = previousCaps.modelGateway;
    }
    if (Object.keys(baseCaps).length > 0) {
      next.capabilities = baseCaps;
    } else {
      delete next.capabilities;
    }
  }

  return { metadata: next, ...(modelGatewayIssue ? { modelGatewayIssue } : {}) };
}

function normalizeRouteArray(value: unknown): Record<string, unknown>[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return value.filter(isRecord);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

async function readJsonBody(request: AuthenticatedRequest): Promise<unknown> {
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
      } catch {
        resolve(undefined);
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
