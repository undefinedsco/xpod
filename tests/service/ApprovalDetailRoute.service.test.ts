import { expect, it, vi } from 'vitest';
import { ApiServer } from '../../src/api/ApiServer';
import type { SolidAuthContext } from '../../src/api/auth/AuthContext';
import { registerLocalRunDeliveryRoute } from '../../src/api/handlers/LocalRunDeliveryHandler';
import { AuthMiddleware } from '../../src/api/middleware/AuthMiddleware';
import type { ApprovalDetail } from '../../src/api/runs/ApprovalRequestDetail';
import { createGatewayAdminProxyAuthSecret, createGatewayAdminProxyHeaders } from '../../src/runtime/GatewayAdminProxyAuth';

const webId = 'https://issuer.example/alice#me';
const podIri = 'https://pod.example/alice/';
const runId = 'task/work/2026/11/25/runs.ttl#run_local';
const approvalId = 'a'.repeat(64);
const detail: ApprovalDetail = {
  operation: { kind: 'execute', title: 'bash' }, command: { line: 'git push', cwd: '.' }, files: [], changes: [],
  scope: { workspace: 'inside', limits: [ 'network', 'git-write' ] }, outerSandbox: true,
};

async function withRoute(run: (input: {
  fetchDetail(headers?: Record<string, string>, requested?: string, id?: string): Promise<Response>;
  marker(loopback: boolean, id?: string): Record<string, string>;
  setAuth(next: SolidAuthContext | undefined): void;
  read: ReturnType<typeof vi.fn>;
}) => Promise<void>): Promise<void> {
  const secret = createGatewayAdminProxyAuthSecret();
  let auth: SolidAuthContext | undefined = { type: 'solid', webId };
  const server = new ApiServer({ host: '127.0.0.1', port: 0, authMiddleware: new AuthMiddleware({
    authenticator: {
      canAuthenticate: () => true,
      authenticate: async () => (auth ? { success: true, context: auth } : { success: false, error: 'denied' }),
    },
  }) });
  const read = vi.fn().mockResolvedValue(detail);
  registerLocalRunDeliveryRoute(server, {
    podBaseUrlResolver: async (owner, selected) => owner === webId && selected === podIri ? podIri : undefined,
    readApprovalDetail: read, gatewayProxySecret: secret, resolveDevice: vi.fn(),
  });
  const path = (id: string) => `/v1/runs/${encodeURIComponent(runId)}/approvals/${id}/detail`;
  try {
    await server.start();
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Missing listening port');
    await run({
      read,
      setAuth: next => { auth = next; },
      marker: (loopback, id = approvalId) =>
        createGatewayAdminProxyHeaders({ secret, url: path(id), method: 'GET', originalClientLoopback: loopback }),
      fetchDetail: (headers = {}, requested = podIri, id = approvalId) =>
        fetch(new URL(path(id), `http://127.0.0.1:${address.port}`), {
          headers: { authorization: 'Bearer fixture', ...(requested && { 'x-xpod-pod-url': requested }), ...headers },
        }),
    });
  } finally {
    await server.stop();
  }
}

async function expectRefused(response: Response, status = 403): Promise<void> {
  expect(response.status).toBe(status);
  expect(response.headers.get('cache-control')).toBe('no-store');
  expect(JSON.stringify(await response.json())).not.toContain('git push');
}

it('serves the detail only to the selected owner on the execution host, without caching', async () => {
  await withRoute(async ({ fetchDetail, marker, read }) => {
    const direct = await fetchDetail();
    expect(direct.status).toBe(200);
    expect(direct.headers.get('cache-control')).toBe('no-store');
    expect(await direct.json()).toEqual({ detail });
    const proxied = await fetchDetail(marker(true));
    expect(proxied.status).toBe(200);
    await proxied.arrayBuffer();
    expect(read).toHaveBeenCalledWith(runId, approvalId, { webId, podIri }, expect.any(AbortSignal));
  });
});

it('refuses a request that did not originate on the execution host', async () => {
  await withRoute(async ({ fetchDetail, marker, read }) => {
    // Forwarded by the Gateway for a remote client, or a forged loopback claim.
    await expectRefused(await fetchDetail(marker(false)));
    await expectRefused(await fetchDetail({ 'x-xpod-admin-proxy-loopback': '1' }));
    expect(read).not.toHaveBeenCalled();
  });
});

it('refuses Gateway API keys, internal invocations and non-Solid callers', async () => {
  await withRoute(async ({ fetchDetail, setAuth, read }) => {
    setAuth({ type: 'solid', webId, authorizedPodUrl: podIri, viaGatewayApiKey: true });
    await expectRefused(await fetchDetail());
    setAuth({ type: 'solid', webId, authorizedPodUrl: podIri, internalInvocation: true });
    await expectRefused(await fetchDetail());
    setAuth(undefined);
    expect((await fetchDetail()).status).toBe(401);
    expect(read).not.toHaveBeenCalled();
  });
});

it('refuses another Pod scope and requests without a selected Pod before reading the device', async () => {
  await withRoute(async ({ fetchDetail, read }) => {
    await expectRefused(await fetchDetail({}, 'https://pod.example/bob/'));
    await expectRefused(await fetchDetail({}, ''));
    expect(read).not.toHaveBeenCalled();
  });
});

it('answers 404 for a malformed id or a request the device does not hold for this scope', async () => {
  await withRoute(async ({ fetchDetail, read }) => {
    await expectRefused(await fetchDetail({}, podIri, 'not-an-approval'), 404);
    expect(read).not.toHaveBeenCalled();
    read.mockResolvedValueOnce(undefined);
    await expectRefused(await fetchDetail(), 404);
    read.mockRejectedValueOnce(new Error('/private/path in error'));
    const failed = await fetchDetail();
    expect(failed.status).toBe(404);
    expect(await failed.text()).not.toContain('private');
  });
});
