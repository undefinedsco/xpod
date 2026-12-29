import { expect, it, vi } from 'vitest';
import { ApiServer } from '../../src/api/ApiServer';
import type { SolidAuthContext } from '../../src/api/auth/AuthContext';
import { registerLocalRunDeliveryRoute } from '../../src/api/handlers/LocalRunDeliveryHandler';
import { AuthMiddleware } from '../../src/api/middleware/AuthMiddleware';
import type { AcpSessionHistoryReadResult } from '../../src/api/runs/AcpSessionHistoryReplay';
import { createGatewayAdminProxyAuthSecret, createGatewayAdminProxyHeaders } from '../../src/runtime/GatewayAdminProxyAuth';

it('returns display-only history to the execution host and selected owner, through the normal GET route', async () => {
  const webId = 'https://issuer.example/alice#me';
  const podIri = 'https://pod.example/alice/';
  const runId = 'task/work/2026/11/25/runs.ttl#run_local';
  const url = '/v1/runs/' + encodeURIComponent(runId) + '/native-history';
  const secret = createGatewayAdminProxyAuthSecret();
  let auth: SolidAuthContext = { type: 'solid', webId };
  const server = new ApiServer({ host: '127.0.0.1', port: 0, authMiddleware: new AuthMiddleware({
    authenticator: { canAuthenticate: () => true, authenticate: async () => ({ success: true, context: auth }) },
  }) });
  const history: AcpSessionHistoryReadResult = { status: 'complete', reason: 'private diagnostic', items: [
    { kind: 'user_text', text: 'previous request' },
    { kind: 'agent_text', text: 'previous answer' },
    { kind: 'tool', toolCallId: 'private-id', title: 'private command', toolKind: 'read', status: 'completed' },
    { kind: 'tool', toolCallId: 'second-id', toolKind: 'vendor private details', status: 'private output' },
  ] };
  const read = vi.fn().mockResolvedValue(history);
  const resolveDevice = vi.fn();
  registerLocalRunDeliveryRoute(server, {
    podBaseUrlResolver: async (owner, selected) => owner === webId && selected === podIri ? podIri : undefined,
    readAcpHistory: read, gatewayProxySecret: secret, resolveDevice,
  });
  try {
    await server.start();
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Missing listening port');
    const endpoint = new URL(url, 'http://127.0.0.1:' + address.port);
    const fetchHistory = (headers: Record<string,string> = {}, requested = podIri) => fetch(endpoint, {
      headers: { authorization: 'Bearer fixture', ...(requested && { 'x-xpod-pod-url': requested }), ...headers },
    });
    const marker = (loopback: boolean) => createGatewayAdminProxyHeaders({ secret, url, method: 'GET', originalClientLoopback: loopback });
    for (const response of [
      await fetchHistory(marker(false)), await fetchHistory({ 'x-xpod-admin-proxy-loopback': '1' }),
      await fetchHistory({}, 'https://pod.example/bob/'), await fetchHistory({}, ''),
    ]) {
      expect(response.status).toBe(403);
      await response.arrayBuffer();
    }
    auth = { type: 'solid', webId, authorizedPodUrl: podIri, viaGatewayApiKey: true };
    const apiKey = await fetchHistory();
    await apiKey.arrayBuffer();
    expect(apiKey.status).toBe(403);
    expect(read).not.toHaveBeenCalled();
    auth = { type: 'solid', webId };
    const valid = await fetchHistory(marker(true));
    expect(valid.status).toBe(200);
    expect(valid.headers.get('cache-control')).toBe('no-store');
    expect(await valid.json()).toEqual({ status: 'complete', items: [
      { kind: 'user_text', text: 'previous request' }, { kind: 'agent_text', text: 'previous answer' },
      { kind: 'tool', toolKind: 'read', status: 'completed' }, { kind: 'tool' },
    ] });
    expect(read).toHaveBeenCalledWith(runId, { webId, podIri }, expect.any(AbortSignal));
    // The typed cause is the only new field, and only for the sign-in constant.
    read.mockResolvedValueOnce({ ...history, failureReason: 'sign-in-required' });
    const signIn = await fetchHistory();
    expect(await signIn.json()).toEqual({
      status: 'complete', failureReason: 'sign-in-required',
      items: [
        { kind: 'user_text', text: 'previous request' }, { kind: 'agent_text', text: 'previous answer' },
        { kind: 'tool', toolKind: 'read', status: 'completed' }, { kind: 'tool' },
      ],
    });
    for (const failureReason of ['sign-in-owner-review-required', 'vendor-private']) {
      read.mockResolvedValueOnce({ status: 'unavailable', items: [], failureReason });
      const response = await fetchHistory();
      expect(await response.json()).toEqual({ status: 'unavailable', items: [],
        ...(failureReason === 'sign-in-owner-review-required' && { failureReason }),
      });
    }
    // Completed prior history and the ordinary status/items stay unchanged for
    // an unaffected read.
    read.mockResolvedValueOnce(history);
    const unaffected = await fetchHistory();
    expect(await unaffected.json()).toEqual({ status: 'complete', items: [
      { kind: 'user_text', text: 'previous request' }, { kind: 'agent_text', text: 'previous answer' },
      { kind: 'tool', toolKind: 'read', status: 'completed' }, { kind: 'tool' },
    ] });
    // Completed history without a native session (for example a deleted
    // session) keeps its unavailable status and no cause.
    read.mockResolvedValueOnce({ ...history, status: 'unavailable', items: [] });
    const deleted = await fetchHistory();
    expect(await deleted.json()).toEqual({ status: 'unavailable', items: [] });
    expect(resolveDevice).not.toHaveBeenCalled();
  } finally {
    await server.stop();
  }
});

it('never returns the internal history reason and keeps authorization before any cause', async () => {
  const webId = 'https://issuer.example/alice#me';
  const podIri = 'https://pod.example/alice/';
  const runId = 'task/work/2026/11/25/runs.ttl#run_local';
  const url = '/v1/runs/' + encodeURIComponent(runId) + '/native-history';
  const secret = createGatewayAdminProxyAuthSecret();
  const auth: SolidAuthContext = { type: 'solid', webId };
  const server = new ApiServer({ host: '127.0.0.1', port: 0, authMiddleware: new AuthMiddleware({
    authenticator: { canAuthenticate: () => true, authenticate: async () => ({ success: true, context: auth }) },
  }) });
  const readAcpHistory = vi.fn();
  registerLocalRunDeliveryRoute(server, {
    podBaseUrlResolver: async (owner, selected) => owner === webId && selected === podIri ? podIri : undefined,
    readAcpHistory, gatewayProxySecret: secret, resolveDevice: vi.fn(),
  });
  try {
    await server.start();
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Missing listening port');
    const endpoint = new URL(url, 'http://127.0.0.1:' + address.port);
    const fetchHistory = (requested = podIri) => fetch(endpoint, {
      headers: { authorization: 'Bearer fixture', ...(requested && { 'x-xpod-pod-url': requested }) },
    });
    // An arbitrary internal diagnostic or an unknown reason is never exposed.
    readAcpHistory.mockResolvedValueOnce({
      status: 'missing', items: [], reason: 'private diagnostic', failureReason: 'vendor-private',
    });
    expect(await (await fetchHistory()).json()).toEqual({ status: 'missing', items: [] });
    // A foreign Pod selection fails before the device is consulted.
    expect((await fetchHistory('https://pod.example/bob/')).status).toBe(403);
    expect(readAcpHistory).toHaveBeenCalledOnce();
  } finally {
    await server.stop();
  }
});
