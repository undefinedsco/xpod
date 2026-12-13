import { describe, expect, it } from 'vitest';
import { ApiServer } from '../../src/api/ApiServer';
import type { SolidAuthContext } from '../../src/api/auth/AuthContext';
import { hasExecutionHostAuthority } from '../../src/api/auth/ExecutionHostAuthority';
import { AuthMiddleware } from '../../src/api/middleware/AuthMiddleware';
import { GatewayProxy, getFreePort } from '../../src/runtime';
import { createGatewayAdminProxyHeaders, GATEWAY_ADMIN_PROXY_HEADERS } from '../../src/runtime/GatewayAdminProxyAuth';
import { Supervisor } from '../../src/supervisor';

const secret = 'synthetic-gateway-authority-secret';
const pathname = '/v1/models';
const solid: SolidAuthContext = { type: 'solid', webId: 'https://fixture.example/alice/profile/card#me' };

describe('verified execution-host identity', () => {
  it('preserves the original Gateway transport across authentication without trusting forwarded loopback', async () => {
    const apiPort = await getFreePort(46530, '127.0.0.1');
    const frontendPort = await getFreePort(apiPort + 1, '127.0.0.1');
    const ingressPort = await getFreePort(frontendPort + 1, '127.0.0.1');
    const api = new ApiServer({
      port: apiPort,
      host: '127.0.0.1',
      authMiddleware: new AuthMiddleware({
        authenticator: {
          canAuthenticate: () => true,
          authenticate: async () => ({ success: true, context: solid }),
        },
        executionHost: { proxySecret: secret },
      }),
    });
    api.get(pathname, async (request, response) => {
      const auth = request.auth;
      response.setHeader('Content-Type', 'application/json');
      response.end(JSON.stringify({
        local: hasExecutionHostAuthority(auth),
        copied: auth && hasExecutionHostAuthority({ ...auth }),
        serialized: hasExecutionHostAuthority(JSON.parse(JSON.stringify(auth))),
      }));
    });
    const gateway = new GatewayProxy(frontendPort, new Supervisor(), '127.0.0.1', {
      internalAdminAuthSecret: secret,
      ingressPort,
      clientRemoteAddressResolver: (request) => String(request.headers['x-fixture-peer'] ?? ''),
    });
    gateway.setTargets({ api: `http://127.0.0.1:${apiPort}` });

    async function get(port: number, headers: Record<string, string> = {}) {
      const response = await fetch(`http://127.0.0.1:${port}${pathname}`, {
        headers: { authorization: 'Bearer synthetic-user-token', ...headers },
      });
      expect(response.status).toBe(200);
      return response.json();
    }
    const granted = { local: true, copied: true, serialized: false };
    const denied = { local: false, copied: false, serialized: false };
    try {
      await api.start();
      await gateway.start();
      await expect(get(apiPort)).resolves.toEqual(granted);
      await expect(get(frontendPort, { 'x-fixture-peer': '127.0.0.1' })).resolves.toEqual(granted);
      await expect(get(frontendPort, {
        ...Object.fromEntries(GATEWAY_ADMIN_PROXY_HEADERS.map((header) => [header, 'forged'])),
        'x-fixture-peer': '203.0.113.11',
        'x-forwarded-for': '127.0.0.1',
      })).resolves.toEqual(denied);
      await expect(get(ingressPort, { 'x-fixture-peer': '127.0.0.1' })).resolves.toEqual(denied);

      await expect(get(apiPort, createGatewayAdminProxyHeaders({
        secret, method: 'GET', url: '/api/unrelated', originalClientLoopback: true,
      }))).resolves.toEqual(denied);
      await expect(get(apiPort, createGatewayAdminProxyHeaders({
        secret: 'invalid-fixture-secret', method: 'GET', url: pathname, originalClientLoopback: true,
      }))).resolves.toEqual(denied);
      expect(hasExecutionHostAuthority(solid)).toBe(false);
    } finally {
      await gateway.stop();
      await api.stop();
    }
  });
});
