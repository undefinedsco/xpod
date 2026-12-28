import { beforeEach, describe, expect, it, vi } from 'vitest';
import { registerEdgeNodeSignalRoutes } from '../../../src/api/handlers/EdgeNodeSignalHandler';
import type { ApiServer } from '../../../src/api/ApiServer';
import type { ServerResponse } from 'node:http';
import type { AuthenticatedRequest } from '../../../src/api/middleware/AuthMiddleware';
import type { NodeAuthContext, SolidAuthContext } from '../../../src/api/auth/AuthContext';

// ── helpers ──

function createMockServer(): { server: ApiServer; routes: Record<string, Function> } {
  const routes: Record<string, Function> = {};
  const server = {
    post: vi.fn((path: string, handler: Function) => { routes[`POST ${path}`] = handler; }),
    get: vi.fn((path: string, handler: Function) => { routes[`GET ${path}`] = handler; }),
  } as unknown as ApiServer;
  return { server, routes };
}

function createMockRequest(body: object, auth?: any): AuthenticatedRequest {
  return {
    auth,
    headers: {},
    setEncoding: vi.fn(),
    on: vi.fn((event: string, cb: Function) => {
      if (event === 'data') cb(JSON.stringify(body));
      if (event === 'end') cb();
    }),
  } as unknown as AuthenticatedRequest;
}

function createMockResponse(): ServerResponse & { _body: () => any } {
  const res = {
    statusCode: 0,
    setHeader: vi.fn(),
    end: vi.fn(),
    _body() {
      const raw = (res.end as any).mock.calls[0]?.[0];
      return raw ? JSON.parse(raw) : undefined;
    },
  } as unknown as ServerResponse & { _body: () => any };
  return res;
}

function createMockRepo(overrides: Record<string, any> = {}) {
  return {
    getNodeMetadata: vi.fn().mockResolvedValue({ nodeId: 'node-1', metadata: {} }),
    getNodeConnectivityInfo: vi.fn().mockResolvedValue(null),
    updateNodeHeartbeat: vi.fn().mockResolvedValue(undefined),
    replaceNodePods: vi.fn().mockResolvedValue(undefined),
    ...overrides,
  } as any;
}

// ── tests ──

describe('EdgeNodeSignalHandler', () => {
  let mockServer: ReturnType<typeof createMockServer>;
  let repo: ReturnType<typeof createMockRepo>;

  beforeEach(() => {
    vi.clearAllMocks();
    mockServer = createMockServer();
    repo = createMockRepo();
  });

  function register(opts: { dnsCoordinator?: any; healthProbeService?: any } = {}) {
    registerEdgeNodeSignalRoutes(mockServer.server, {
      repository: repo,
      ...opts,
    });
    return mockServer.routes['POST /v1/signal'];
  }

  it('注册 POST /v1/signal 和 /v1/signal/heartbeat 路由', () => {
    register();
    expect(mockServer.server.post).toHaveBeenCalledWith('/v1/signal', expect.any(Function));
    expect(mockServer.server.post).toHaveBeenCalledWith('/v1/signal/heartbeat', expect.any(Function));
  });

  // ── 认证 ──

  describe('认证', () => {
    it('无认证返回 401', async () => {
      const handler = register();
      const req = createMockRequest({ nodeId: 'node-1' }, undefined);
      const res = createMockResponse();
      await handler(req, res, {});
      expect(res.statusCode).toBe(401);
    });

    it('WebID 认证当前返回 501', async () => {
      const handler = register();
      const auth: SolidAuthContext = { type: 'solid', webId: 'https://example.com/profile/card#me' };
      const req = createMockRequest({ nodeId: 'node-1' }, auth);
      const res = createMockResponse();
      await handler(req, res, {});
      expect(res.statusCode).toBe(501);
    });

    it('非 nodeToken 认证当前返回 501', async () => {
      const handler = register();
      const auth: SolidAuthContext = { type: 'solid', webId: 'https://other.com/profile/card#me' };
      const req = createMockRequest({ nodeId: 'node-1' }, auth);
      const res = createMockResponse();
      await handler(req, res, {});
      expect(res.statusCode).toBe(501);
    });

    it('nodeToken 认证 → 跳过账号关系检查，直接 200', async () => {
      const handler = register();
      const auth: NodeAuthContext = { type: 'node', nodeId: 'node-1' };
      const req = createMockRequest({}, auth);
      const res = createMockResponse();
      await handler(req, res, {});
      expect(res.statusCode).toBe(200);
    });

    it('nodeToken 认证使用 auth.nodeId 而非 body.nodeId', async () => {
      const handler = register();
      const auth: NodeAuthContext = { type: 'node', nodeId: 'real-node' };
      const req = createMockRequest({ nodeId: 'fake-node' }, auth);
      const res = createMockResponse();
      await handler(req, res, {});
      expect(res.statusCode).toBe(200);
      const body = res._body();
      expect(body.nodeId).toBe('real-node');
    });
  });

  describe('缺少公网入口提示', () => {
    it('心跳上报 publicRoute.configured=false 时响应带 issues', async () => {
      const handler = register();
      const auth: NodeAuthContext = { type: 'node', nodeId: 'node-1' };
      const res = createMockResponse();
      await handler(createMockRequest({ metadata: { publicRoute: { configured: false, available: false } } }, auth), res, {});
      expect(res.statusCode).toBe(200);
      expect(res._body().issues).toEqual([ expect.objectContaining({ code: 'public-route-missing' }) ]);
    });

    it('有公网入口或未上报时没有 issues', async () => {
      const handler = register();
      const auth: NodeAuthContext = { type: 'node', nodeId: 'node-1' };
      const withRoute = createMockResponse();
      await handler(createMockRequest({ metadata: { publicRoute: { configured: true, available: true } } }, auth), withRoute, {});
      expect(withRoute._body().issues).toBeUndefined();
      const silent = createMockResponse();
      await handler(createMockRequest({}, auth), silent, {});
      expect(silent._body().issues).toBeUndefined();
    });
  });

  // ── connectivity info 注入 ──

  describe('connectivity info 注入', () => {
    it('从 DB 注入 subdomain 和 ipv4', async () => {
      repo.getNodeConnectivityInfo.mockResolvedValue({
        subdomain: 'alice',
        ipv4: '1.2.3.4',
        connectivityStatus: 'reachable',
      });
      const handler = register();
      const auth: NodeAuthContext = { type: 'node', nodeId: 'node-1' };
      const req = createMockRequest({}, auth);
      const res = createMockResponse();
      await handler(req, res, {});
      expect(res.statusCode).toBe(200);
      const body = res._body();
      expect(body.metadata.subdomain).toBe('alice');
      expect(body.metadata.ipv4).toBe('1.2.3.4');
    });
  });

  // ── DNS 同步 ──

  describe('DNS 同步', () => {
    it('心跳后调用 healthProbeService.probeNode + dnsCoordinator.synchronize', async () => {
      const dnsCoordinator = { synchronize: vi.fn().mockResolvedValue(undefined) };
      const healthProbeService = { probeNode: vi.fn().mockResolvedValue(undefined) };

      const handler = register({ dnsCoordinator, healthProbeService });
      const auth: NodeAuthContext = { type: 'node', nodeId: 'node-1' };
      const req = createMockRequest({ ipv4: '1.2.3.4' }, auth);
      const res = createMockResponse();
      await handler(req, res, {});

      expect(res.statusCode).toBe(200);
      expect(healthProbeService.probeNode).toHaveBeenCalledWith('node-1');
      expect(dnsCoordinator.synchronize).toHaveBeenCalledWith('node-1', expect.any(Object), { subdomain: undefined });
    });

    it('无 dnsCoordinator 时正常返回（不报错）', async () => {
      const handler = register();
      const auth: NodeAuthContext = { type: 'node', nodeId: 'node-1' };
      const req = createMockRequest({}, auth);
      const res = createMockResponse();
      await handler(req, res, {});
      expect(res.statusCode).toBe(200);
    });

    it('健康检查后 reachability 写入 metadata', async () => {
      const reachability = { status: 'direct', lastProbeAt: '2026-01-01T00:00:00.000Z', samples: [] };
      repo.getNodeMetadata
        .mockResolvedValueOnce({ nodeId: 'node-1', metadata: {} })
        .mockResolvedValueOnce({ nodeId: 'node-1', metadata: { reachability } });

      const dnsCoordinator = { synchronize: vi.fn().mockResolvedValue(undefined) };
      const healthProbeService = { probeNode: vi.fn().mockResolvedValue(undefined) };

      const handler = register({ dnsCoordinator, healthProbeService });
      const auth: NodeAuthContext = { type: 'node', nodeId: 'node-1' };
      const req = createMockRequest({}, auth);
      const res = createMockResponse();
      await handler(req, res, {});

      expect(res.statusCode).toBe(200);
      const body = res._body();
      expect(body.metadata.reachability).toEqual(reachability);
      expect(body.metadata.connectivityStatus).toBe('reachable');
    });

    it('健康检查 unreachable → connectivityStatus 为 unreachable', async () => {
      const reachability = { status: 'unreachable', lastProbeAt: '2026-01-01T00:00:00.000Z', samples: [] };
      repo.getNodeMetadata
        .mockResolvedValueOnce({ nodeId: 'node-1', metadata: {} })
        .mockResolvedValueOnce({ nodeId: 'node-1', metadata: { reachability } });

      const dnsCoordinator = { synchronize: vi.fn().mockResolvedValue(undefined) };
      const healthProbeService = { probeNode: vi.fn().mockResolvedValue(undefined) };

      const handler = register({ dnsCoordinator, healthProbeService });
      const auth: NodeAuthContext = { type: 'node', nodeId: 'node-1' };
      const req = createMockRequest({}, auth);
      const res = createMockResponse();
      await handler(req, res, {});

      const body = res._body();
      expect(body.metadata.connectivityStatus).toBe('unreachable');
    });

    it('心跳写入 directCandidates 和 tunnel 作为运行时入口', async () => {
      const handler = register();
      const auth: NodeAuthContext = { type: 'node', nodeId: 'node-1' };
      const req = createMockRequest({
        directCandidates: [ 'https://edge.example/' ],
        tunnel: {
          status: 'active',
          entrypoint: 'https://tunnel.example/',
        },
      }, auth);
      const res = createMockResponse();
      await handler(req, res, {});

      expect(res.statusCode).toBe(200);
      const metadata = repo.updateNodeHeartbeat.mock.calls[0][1];
      expect(metadata.directCandidates).toEqual([ 'https://edge.example/' ]);
      expect(metadata.tunnel).toEqual({
        status: 'active',
        entrypoint: 'https://tunnel.example/',
      });
    });
    it('心跳写入 reachability、routes 和 metadata.routes 作为 route registry 输入', async () => {
      const handler = register();
      const auth: NodeAuthContext = { type: 'node', nodeId: 'node-1' };
      const req = createMockRequest({
        reachability: {
          status: 'direct',
          lastProbeAt: '2026-06-19T00:00:00.000Z',
        },
        routes: [
          {
            id: 'loopback-main',
            kind: 'loopback',
            targetUrl: 'http://127.0.0.1:5737/',
            priority: 10,
            requiresManagedClient: true,
            visibility: 'local-only',
            health: 'healthy',
          },
        ],
        metadata: {
          routes: [
            {
              id: 'lan-main',
              kind: 'lan',
              targetUrl: 'http://192.168.1.20:5737/',
              priority: 20,
              requiresManagedClient: true,
              visibility: 'authorized-client',
              health: 'healthy',
            },
          ],
        },
      }, auth);
      const res = createMockResponse();
      await handler(req, res, {});

      expect(res.statusCode).toBe(200);
      const metadata = repo.updateNodeHeartbeat.mock.calls[0][1];
      expect(metadata.reachability).toEqual({
        status: 'direct',
        lastProbeAt: '2026-06-19T00:00:00.000Z',
      });
      expect(metadata.routes).toEqual([
        expect.objectContaining({ id: 'loopback-main', kind: 'loopback' }),
        expect.objectContaining({ id: 'lan-main', kind: 'lan' }),
      ]);
      expect(res._body().metadata.routes).toHaveLength(2);
    });

  });

  // ── subdomain 归属 ──

  describe('subdomain 归属', () => {
    it('节点上报的 subdomain 不能覆盖控制面绑定的值', async () => {
      repo.getNodeConnectivityInfo.mockResolvedValue({ subdomain: 'alice', ipv4: '1.2.3.4' });
      const dnsCoordinator = { synchronize: vi.fn().mockResolvedValue(undefined) };
      const handler = register({ dnsCoordinator });
      const auth: NodeAuthContext = { type: 'node', nodeId: 'node-1' };
      const req = createMockRequest({
        metadata: { subdomain: 'bob' },
        ipv4: '1.2.3.4',
      }, auth);
      const res = createMockResponse();
      await handler(req, res, {});

      expect(res.statusCode).toBe(200);
      expect(repo.updateNodeHeartbeat.mock.calls[0][1].subdomain).toBe('alice');
      expect(res._body().metadata.subdomain).toBe('alice');
      // The coordinator is told which subdomain this node owns instead of trusting
      // whatever the heartbeat carried.
      const [ syncNodeId, syncMetadata, syncBinding ] = dnsCoordinator.synchronize.mock.calls[0];
      expect(syncNodeId).toBe('node-1');
      expect(syncMetadata.subdomain).toBe('alice');
      expect(syncBinding).toEqual({ subdomain: 'alice' });
    });

    it('控制面没有绑定 subdomain 时不采用节点上报值', async () => {
      repo.getNodeConnectivityInfo.mockResolvedValue({ ipv4: '1.2.3.4' });
      const dnsCoordinator = { synchronize: vi.fn().mockResolvedValue(undefined) };
      const handler = register({ dnsCoordinator });
      const auth: NodeAuthContext = { type: 'node', nodeId: 'node-1' };
      const req = createMockRequest({
        metadata: { subdomain: 'bob', dns: { subdomain: 'bob' } },
        ipv4: '1.2.3.4',
      }, auth);
      const res = createMockResponse();
      await handler(req, res, {});

      expect(res.statusCode).toBe(200);
      expect(repo.updateNodeHeartbeat.mock.calls[0][1].subdomain).toBeUndefined();
      expect(res._body().metadata.subdomain).toBeUndefined();
      expect(repo.updateNodeHeartbeat.mock.calls[0][1].dns).toEqual({});
      const [ syncNodeId, syncMetadata, syncBinding ] = dnsCoordinator.synchronize.mock.calls[0];
      expect(syncNodeId).toBe('node-1');
      expect(syncMetadata.subdomain).toBeUndefined();
      expect(syncBinding).toEqual({ subdomain: undefined });
    });
  });

  // ── modelGateway 能力广告 ──

  describe('modelGateway 能力广告', () => {
    it('校验并落库合法的 modelGateway 广告，使用服务端权威时间戳且保留 subdomain 保护', async () => {
      repo.getNodeConnectivityInfo.mockResolvedValue({ subdomain: 'alice', ipv4: '1.2.3.4' });
      const handler = register();
      const auth: NodeAuthContext = { type: 'node', nodeId: 'node-1' };
      const req = createMockRequest({
        metadata: {
          subdomain: 'evil-spoof',
          capabilities: {
            existingCap: true,
            modelGateway: {
              schemaVersion: '1',
              tier: 'tier1',
              nodeId: 'node-1',
              online: true,
              reportedAt: '2099-01-01T00:00:00.000Z',
              ttlSeconds: 90,
              health: { status: 'healthy', latencyMs: 14, lastCheckedAt: '2099-01-01T00:00:00.000Z' },
              models: [
                {
                  id: 'sensevoice-small',
                  modalities: ['stt'],
                  protocols: ['audioTranscriptions'],
                  licenseClass: 'permissive',
                  isolationMode: 'external-http-sidecar',
                  extraNote: 'should-be-stripped',
                },
              ],
              routeIds: ['tunnel-main'],
            },
          },
        },
      }, auth);
      const res = createMockResponse();
      await handler(req, res, {});

      expect(res.statusCode).toBe(200);
      const saved = repo.updateNodeHeartbeat.mock.calls[0][1];
      expect(saved.subdomain).toBe('alice');
      expect(saved.capabilities.existingCap).toBe(true);
      expect(saved.capabilities.modelGateway.nodeId).toBe('node-1');
      expect(saved.capabilities.modelGateway.reportedAt).toBe(res._body().lastSeen);
      expect(saved.capabilities.modelGateway.models[0].extraNote).toBeUndefined();
      expect(saved.modelGateway).toBeUndefined();
    });

    it('拒绝模型条目中携带 secret 字段的 modelGateway 广告', async () => {
      const handler = register();
      const auth: NodeAuthContext = { type: 'node', nodeId: 'node-1' };
      const req = createMockRequest({
        capabilities: {
          modelGateway: {
            schemaVersion: '1',
            tier: 'tier1',
            nodeId: 'node-1',
            online: true,
            ttlSeconds: 90,
            health: { status: 'healthy', lastCheckedAt: new Date().toISOString() },
            models: [{ id: 'whisper-1', modalities: ['stt'], secret: 'sk-do-not-store' }],
          },
        },
      }, auth);
      const res = createMockResponse();
      await handler(req, res, {});

      expect(res.statusCode).toBe(200);
      const saved = repo.updateNodeHeartbeat.mock.calls[0][1];
      expect(saved.capabilities?.modelGateway).toBeUndefined();
      expect(res._body().issues).toEqual([
        expect.objectContaining({ code: 'invalid_model_gateway_advertisement' }),
      ]);
    });

    it('丢弃伪造 nodeId 或含秘密字段/私网 IP routeIds 的 modelGateway 广告并返回 issue', async () => {
      const handler = register();
      const auth: NodeAuthContext = { type: 'node', nodeId: 'node-1' };
      const req = createMockRequest({
        capabilities: {
          otherCap: 'ok',
          modelGateway: {
            schemaVersion: '1',
            tier: 'tier1',
            nodeId: 'other-node',
            online: true,
            reportedAt: new Date().toISOString(),
            ttlSeconds: 90,
            health: { status: 'healthy', lastCheckedAt: new Date().toISOString() },
            models: [{ id: 'whisper-1', modalities: ['stt'] }],
            routeIds: ['192.168.1.50'],
          },
        },
      }, auth);
      const res = createMockResponse();
      await handler(req, res, {});

      expect(res.statusCode).toBe(200);
      const saved = repo.updateNodeHeartbeat.mock.calls[0][1];
      expect(saved.capabilities.otherCap).toBe('ok');
      expect(saved.capabilities.modelGateway).toBeUndefined();
      expect(res._body().issues).toEqual([
        expect.objectContaining({ code: 'invalid_model_gateway_advertisement' }),
      ]);
    });
  });

  // ── pods 更新 ──

  describe('pods 更新', () => {
    it('payload 含 pods 时调用 replaceNodePods', async () => {
      const handler = register();
      const auth: NodeAuthContext = { type: 'node', nodeId: 'node-1' };
      const req = createMockRequest({ pods: ['https://pod.example/alice/'] }, auth);
      const res = createMockResponse();
      await handler(req, res, {});
      expect(repo.replaceNodePods).toHaveBeenCalledWith('node-1', ['https://pod.example/alice/']);
    });
  });
});
