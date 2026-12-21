import { Readable } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import type { ApiServer, RouteHandler } from '../../../src/api/ApiServer';
import type { AuthContext } from '../../../src/api/auth/AuthContext';
import { registerQuotaRoutes } from '../../../src/api/handlers/QuotaHandler';

type Method = 'get' | 'put' | 'delete';

const QUOTA = {
  storageLimitBytes: 1024,
  bandwidthLimitBps: null,
  computeLimitSeconds: null,
  tokenLimitMonthly: null,
};

const ALICE = { type: 'solid', webId: 'https://alice.example.com/profile/card#me' } as const;
const ADMIN = { type: 'solid', webId: 'https://admin.example.com/profile/card#me' } as const;
const NO_AUTH = undefined;

function setup() {
  const routes = new Map<string, RouteHandler>();
  const server = {
    get: vi.fn((path: string, route: RouteHandler) => routes.set(`get ${path}`, route)),
    put: vi.fn((path: string, route: RouteHandler) => routes.set(`put ${path}`, route)),
    delete: vi.fn((path: string, route: RouteHandler) => routes.set(`delete ${path}`, route)),
  } as unknown as ApiServer;
  const quotaService = {
    getAccountQuota: vi.fn(async () => QUOTA),
    setAccountQuota: vi.fn(async () => undefined),
    clearAccountQuota: vi.fn(async () => undefined),
    getPodQuota: vi.fn(async () => QUOTA),
    setPodQuota: vi.fn(async () => undefined),
    clearPodQuota: vi.fn(async () => undefined),
  };
  const usageRepo = {
    getAccountUsage: vi.fn(async () => undefined),
    getPodUsage: vi.fn(async () => undefined),
  };
  const ownershipResolver = {
    ownsAccount: vi.fn(async ({ webId, accountId }: { webId: string; accountId: string }) =>
      webId === ALICE.webId && accountId === 'account-alice'),
    ownsPod: vi.fn(async ({ webId, podId }: { webId: string; podId: string }) =>
      webId === ALICE.webId && podId === 'pod-alice'),
  };
  const accountRoleRepository = {
    findByWebId: vi.fn(async (webId: string) => (webId === ADMIN.webId
      ? { accountId: 'account-admin', webId, roles: ['admin'] }
      : { accountId: 'account-alice', webId, roles: ['owner'] })),
  };
  registerQuotaRoutes(server, {
    quotaService: quotaService as never,
    usageRepo: usageRepo as never,
    ownershipResolver,
    accountRoleRepository,
  });

  async function call(
    method: Method,
    path: string,
    params: Record<string, string>,
    auth: AuthContext | undefined,
    body?: unknown,
  ) {
    const route = routes.get(`${method} ${path}`);
    if (!route) {
      throw new Error(`route not registered: ${method} ${path}`);
    }
    const request = Readable.from(body === undefined ? [] : [JSON.stringify(body)]) as Readable & { auth?: AuthContext };
    request.auth = auth;
    const response = {
      statusCode: 0,
      body: '',
      setHeader: vi.fn(),
      end(value?: string) {
        this.body = value ?? '';
      },
    };
    await route(request as never, response as never, params);
    return response;
  }

  return { call, quotaService, usageRepo, accountRoleRepository };
}

const ACCOUNT = '/v1/quota/accounts/:accountId';
const POD = '/v1/quota/pods/:podId';

describe('registerQuotaRoutes write authorization', () => {
  it('rejects quota writes from a Solid user without the admin role, for own and other resources', async () => {
    const { call, quotaService } = setup();
    const cases: Array<[Method, string, Record<string, string>]> = [
      ['put', ACCOUNT, { accountId: 'account-alice' }],
      ['put', ACCOUNT, { accountId: 'account-bob' }],
      ['delete', ACCOUNT, { accountId: 'account-alice' }],
      ['delete', ACCOUNT, { accountId: 'account-bob' }],
      ['put', POD, { podId: 'pod-alice' }],
      ['put', POD, { podId: 'pod-bob' }],
      ['delete', POD, { podId: 'pod-alice' }],
      ['delete', POD, { podId: 'pod-bob' }],
    ];
    for (const [method, path, params] of cases) {
      const response = await call(method, path, params, ALICE, { storageLimitBytes: 1 });
      expect(response.statusCode, `${method} ${JSON.stringify(params)}`).toBe(403);
    }
    expect(quotaService.setAccountQuota).not.toHaveBeenCalled();
    expect(quotaService.clearAccountQuota).not.toHaveBeenCalled();
    expect(quotaService.setPodQuota).not.toHaveBeenCalled();
    expect(quotaService.clearPodQuota).not.toHaveBeenCalled();
  });

  it('allows a service token with the quota:write scope to change quotas', async () => {
    const { call, quotaService } = setup();
    const service: AuthContext = { type: 'service', serviceType: 'business', serviceId: 'biz', scopes: ['quota:write'] };

    expect((await call('put', ACCOUNT, { accountId: 'account-bob' }, service, { storageLimitBytes: 2048 })).statusCode).toBe(200);
    expect(quotaService.setAccountQuota).toHaveBeenCalledWith('account-bob', { storageLimitBytes: 2048 });
    expect((await call('delete', ACCOUNT, { accountId: 'account-bob' }, service)).statusCode).toBe(200);
    expect((await call('put', POD, { podId: 'pod-bob' }, service, { tokenLimitMonthly: 10 })).statusCode).toBe(200);
    expect(quotaService.setPodQuota).toHaveBeenCalledWith('pod-bob', { tokenLimitMonthly: 10 });
    expect((await call('delete', POD, { podId: 'pod-bob' }, service)).statusCode).toBe(200);
  });

  it('rejects a service token without the quota:write scope', async () => {
    const { call, quotaService } = setup();
    const service: AuthContext = { type: 'service', serviceType: 'compute', serviceId: 'c1', scopes: ['usage:read'] };

    expect((await call('put', ACCOUNT, { accountId: 'account-bob' }, service, { storageLimitBytes: 1 })).statusCode).toBe(403);
    expect((await call('delete', POD, { podId: 'pod-bob' }, service)).statusCode).toBe(403);
    expect(quotaService.setAccountQuota).not.toHaveBeenCalled();
    expect(quotaService.clearPodQuota).not.toHaveBeenCalled();
  });

  it('requires authentication for quota writes', async () => {
    const { call } = setup();
    expect((await call('put', ACCOUNT, { accountId: 'account-bob' }, NO_AUTH, { storageLimitBytes: 1 })).statusCode).toBe(401);
    expect((await call('delete', ACCOUNT, { accountId: 'account-bob' }, NO_AUTH)).statusCode).toBe(401);
    expect((await call('put', POD, { podId: 'pod-bob' }, NO_AUTH, { storageLimitBytes: 1 })).statusCode).toBe(401);
    expect((await call('delete', POD, { podId: 'pod-bob' }, NO_AUTH)).statusCode).toBe(401);
  });

  it('allows a Solid principal holding the admin role to change quotas', async () => {
    const { call, quotaService } = setup();
    expect((await call('put', ACCOUNT, { accountId: 'account-bob' }, ADMIN, { storageLimitBytes: 4096 })).statusCode).toBe(200);
    expect(quotaService.setAccountQuota).toHaveBeenCalledWith('account-bob', { storageLimitBytes: 4096 });
  });

  it('does not grant admin rights through constrained Solid principals', async () => {
    const { call, quotaService } = setup();
    const gatewayKey: AuthContext = { ...ADMIN, viaGatewayApiKey: true };
    const invocation: AuthContext = { ...ADMIN, internalInvocation: true };
    expect((await call('put', ACCOUNT, { accountId: 'account-bob' }, gatewayKey, { storageLimitBytes: 1 })).statusCode).toBe(403);
    expect((await call('delete', POD, { podId: 'pod-bob' }, invocation)).statusCode).toBe(403);
    expect(quotaService.setAccountQuota).not.toHaveBeenCalled();
    expect(quotaService.clearPodQuota).not.toHaveBeenCalled();
  });

  it('fails closed when the role lookup throws', async () => {
    const { call, accountRoleRepository, quotaService } = setup();
    accountRoleRepository.findByWebId.mockRejectedValueOnce(new Error('db down'));
    expect((await call('put', ACCOUNT, { accountId: 'account-bob' }, ADMIN, { storageLimitBytes: 1 })).statusCode).toBe(403);
    expect(quotaService.setAccountQuota).not.toHaveBeenCalled();
  });

  it('rejects node principals', async () => {
    const { call } = setup();
    const node: AuthContext = { type: 'node', nodeId: 'node-1', accountId: 'account-alice' };
    expect((await call('put', ACCOUNT, { accountId: 'account-alice' }, node, { storageLimitBytes: 1 })).statusCode).toBe(403);
  });
});

describe('registerQuotaRoutes read authorization', () => {
  it('lets a Solid user read quota for their own account and Pod', async () => {
    const { call, quotaService } = setup();
    expect((await call('get', ACCOUNT, { accountId: 'account-alice' }, ALICE)).statusCode).toBe(200);
    expect((await call('get', POD, { podId: 'pod-alice' }, ALICE)).statusCode).toBe(200);
    expect(quotaService.getAccountQuota).toHaveBeenCalledWith('account-alice');
    expect(quotaService.getPodQuota).toHaveBeenCalledWith('pod-alice');
  });

  it('rejects a Solid user reading another account or Pod without touching storage', async () => {
    const { call, quotaService, usageRepo } = setup();
    expect((await call('get', ACCOUNT, { accountId: 'account-bob' }, ALICE)).statusCode).toBe(403);
    expect((await call('get', POD, { podId: 'pod-bob' }, ALICE)).statusCode).toBe(403);
    expect(quotaService.getAccountQuota).not.toHaveBeenCalled();
    expect(quotaService.getPodQuota).not.toHaveBeenCalled();
    expect(usageRepo.getAccountUsage).not.toHaveBeenCalled();
    expect(usageRepo.getPodUsage).not.toHaveBeenCalled();
  });

  it('lets admins and service tokens read any quota', async () => {
    const { call } = setup();
    const service: AuthContext = { type: 'service', serviceType: 'local', serviceId: 'local', scopes: [] };
    expect((await call('get', ACCOUNT, { accountId: 'account-bob' }, ADMIN)).statusCode).toBe(200);
    expect((await call('get', POD, { podId: 'pod-bob' }, service)).statusCode).toBe(200);
  });

  it('requires authentication and rejects node principals for reads', async () => {
    const { call } = setup();
    expect((await call('get', ACCOUNT, { accountId: 'account-alice' }, NO_AUTH)).statusCode).toBe(401);
    const node: AuthContext = { type: 'node', nodeId: 'node-1', accountId: 'account-alice' };
    expect((await call('get', ACCOUNT, { accountId: 'account-alice' }, node)).statusCode).toBe(403);
  });
});
