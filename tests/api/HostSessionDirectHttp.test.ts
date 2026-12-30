import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ClaudeCodeSessionScanner,
  CodexSessionScanner,
  DEFAULT_DIRECT_HTTP_MAX_BODY_BYTES,
  HostDirectHttpServer,
  HostHarnessScannerRegistry,
  parseDirectListenAddress,
  runHostSessionSyncLoop,
  signDirectHttpToken,
  type HostHarnessSessionScanner,
  type HostHarnessSessionSummary,
} from '@undefineds.co/xpod-client';
import type { ApiServer } from '../../src/api/ApiServer';
import type { AuthenticatedRequest } from '../../src/api/middleware/AuthMiddleware';
import { registerHostSessionRoutes } from '../../src/api/handlers/HostSessionSyncHandler';
import { HostSessionContinueBroker } from '../../src/api/service/HostSessionContinueBroker';
import { InMemoryDirectEndpointStore } from '../../src/api/service/host-sessions/direct-endpoint';
import { startHostSessionBridge } from '../../src/runtime/host-session-bridge';

vi.mock('@undefineds.co/xpod-client', async () => {
  const actual = await vi.importActual<typeof import('@undefineds.co/xpod-client')>('@undefineds.co/xpod-client');
  return {
    ...actual,
    runHostSessionSyncLoop: vi.fn(actual.runHostSessionSyncLoop),
    runHostSessionContinueWorkerLoop: vi.fn(async () => ({
      polls: 0, claimed: 0, completed: 0, busy: 0, failed: 0, errors: 0, unsupported404: false,
    })),
  };
});

const alice = 'https://id.example/alice#me';
const bob = 'https://id.example/bob#me';
const alicePod = 'https://pods.example/alice/';
const deviceId = 'dev_alice_direct';

function createMockServer() {
  const routes = new Map<string, Function>();
  const register = (method: string, routePath: string, handler: Function) => {
    routes.set(`${method} ${routePath}`, handler);
  };
  const server = {
    get: vi.fn((p: string, h: Function) => register('GET', p, h)),
    post: vi.fn((p: string, h: Function) => register('POST', p, h)),
    delete: vi.fn((p: string, h: Function) => register('DELETE', p, h)),
  } as unknown as ApiServer;
  return { server, routes };
}

function createRequest(
  url: string,
  body?: unknown,
  auth?: { type: 'solid'; webId: string } | { type: 'node'; nodeId: string },
): AuthenticatedRequest {
  const req = new PassThrough() as PassThrough & AuthenticatedRequest;
  req.url = url;
  req.headers = { host: 'xpod.example' };
  req.auth = auth as any;
  if (body !== undefined) req.end(JSON.stringify(body));
  else req.end();
  return req;
}

function createResponse() {
  let text = '';
  const response = {
    statusCode: 0,
    writableEnded: false,
    destroyed: false,
    headers: {} as Record<string, string>,
    setHeader(name: string, value: string) {
      this.headers[name] = value;
    },
    end(chunk?: string) {
      this.writableEnded = true;
      text += chunk ?? '';
    },
    once: vi.fn(),
    off: vi.fn(),
  };
  return {
    response,
    text: () => text,
    body: () => JSON.parse(text) as Record<string, any>,
  };
}

function makeSession(harnessId: string, id: string): HostHarnessSessionSummary {
  const ts = '2026-12-30T00:00:00.000Z';
  return {
    harnessId,
    harnessName: harnessId,
    nativeSessionId: id,
    title: id,
    sourcePath: `/tmp/${harnessId}/${id}.jsonl`,
    status: 'completed',
    resumable: true,
    createdAt: ts,
    updatedAt: ts,
    messageCount: 1,
    messages: [{
      key: 'm1',
      role: 'assistant',
      content: 'token=sk-secretvalue1234567890abcdef ok',
      createdAt: ts,
    }],
  };
}

describe('Direct HTTP host-session RPC (K3 Part A)', () => {
  const tempDirs: string[] = [];
  const servers: HostDirectHttpServer[] = [];
  const stores: InMemoryDirectEndpointStore[] = [];
  const brokers: HostSessionContinueBroker[] = [];

  afterEach(async () => {
    while (servers.length > 0) await servers.pop()!.close();
    while (stores.length > 0) stores.pop()!.dispose();
    while (brokers.length > 0) brokers.pop()!.close();
    while (tempDirs.length > 0) await rm(tempDirs.pop()!, { recursive: true, force: true });
    vi.mocked(runHostSessionSyncLoop).mockClear();
  });

  it('registers/clears endpoints, exposes directBaseUrl without directSecret, mints HMAC tokens, and executes RPC over HTTP with CORS and auth bounds', async () => {
    const directServer = new HostDirectHttpServer({
      deviceId,
      directBaseUrl: 'https://host-direct.example',
      listenAddress: '127.0.0.1:0',
      scannerRegistry: new HostHarnessScannerRegistry().register({
        id: 'codex',
        displayName: 'Codex',
        resumable: true,
        scan: async () => [makeSession('codex', 'cx_1')],
      } satisfies HostHarnessSessionScanner),
      runner: async () => ({ stdout: '', stderr: '', exitCode: 1, timedOut: false }),
    });
    servers.push(directServer);
    await directServer.start();
    const listenUrl = directServer.listeningUrl!;

    const nowMs = 1_000_000;
    const directEndpoints = new InMemoryDirectEndpointStore({ now: () => nowMs });
    const broker = new HostSessionContinueBroker();
    stores.push(directEndpoints);
    brokers.push(broker);

    const dataPlane = {
      listSessions: vi.fn(async () => ({
        podUrl: alicePod,
        storage: 'catalog' as const,
        sessions: [{ deviceId, sessionKey: 's1', deviceOnline: true }],
      })),
    } as any;

    const { server, routes } = createMockServer();
    registerHostSessionRoutes(server, {
      broker,
      dataPlane,
      directEndpoints,
      ownedDeviceIds: async (webId) => (webId === alice ? [deviceId] : []),
    });

    // No endpoint yet -> 404.
    const missingToken = createResponse();
    await routes.get('POST /api/host-sessions/direct/token')!(
      createRequest('/api/host-sessions/direct/token', { deviceId }, { type: 'solid', webId: alice }),
      missingToken.response,
      {},
    );
    expect(missingToken.response.statusCode).toBe(404);

    // Register endpoint.
    const reg = createResponse();
    await routes.get('POST /api/host-sessions/device/direct-endpoint')!(
      createRequest('/api/host-sessions/device/direct-endpoint', {
        deviceId,
        directBaseUrl: 'https://host-direct.example/',
        directSecret: directServer.secret,
      }, { type: 'solid', webId: alice }),
      reg.response,
      {},
    );
    expect(reg.response.statusCode).toBe(200);
    expect(reg.text()).not.toContain(directServer.secret);

    // GET /api/host-sessions exposes directBaseUrl and NEVER directSecret.
    const listRes = createResponse();
    await routes.get('GET /api/host-sessions')!(
      createRequest('/api/host-sessions', undefined, { type: 'solid', webId: alice }),
      listRes.response,
      {},
    );
    expect(listRes.response.statusCode).toBe(200);
    expect(listRes.body().sessions[0]).toMatchObject({
      deviceId,
      directBaseUrl: 'https://host-direct.example',
    });
    expect(listRes.text()).not.toContain(directServer.secret);

    // Non-owner -> 403.
    const bobToken = createResponse();
    await routes.get('POST /api/host-sessions/direct/token')!(
      createRequest('/api/host-sessions/direct/token', { deviceId }, { type: 'solid', webId: bob }),
      bobToken.response,
      {},
    );
    expect(bobToken.response.statusCode).toBe(403);

    // Owner mints valid token.
    const mintedRes = createResponse();
    await routes.get('POST /api/host-sessions/direct/token')!(
      createRequest('/api/host-sessions/direct/token', { deviceId }, { type: 'solid', webId: alice }),
      mintedRes.response,
      {},
    );
    expect(mintedRes.response.statusCode).toBe(200);
    const { token: mintedToken, directBaseUrl } = mintedRes.body();
    expect(directBaseUrl).toBe('https://host-direct.example');
    expect(mintedRes.text()).not.toContain(directServer.secret);

    // CORS preflight allow & deny.
    const allowCors = await fetch(`${listenUrl}/rpc`, {
      method: 'OPTIONS',
      headers: { Origin: 'https://linx.undefineds.cn' },
    });
    expect(allowCors.status).toBe(204);
    expect(allowCors.headers.get('access-control-allow-origin')).toBe('https://linx.undefineds.cn');

    const allowLocal = await fetch(`${listenUrl}/rpc`, {
      method: 'OPTIONS',
      headers: { Origin: 'http://localhost:5173' },
    });
    expect(allowLocal.headers.get('access-control-allow-origin')).toBe('http://localhost:5173');

    const denyCors = await fetch(`${listenUrl}/rpc`, {
      method: 'OPTIONS',
      headers: { Origin: 'http://evil.example' },
    });
    expect(denyCors.headers.get('access-control-allow-origin')).toBeNull();

    // Invalid, wrong-device, and expired tokens -> 401.
    const validLocalToken = signDirectHttpToken(directServer.secret, {
      sub: alice,
      dev: deviceId,
      exp: Date.now() + 60_000,
      jti: 'jti_ok',
    });
    const wrongDevToken = signDirectHttpToken(directServer.secret, {
      sub: alice,
      dev: 'other_device',
      exp: Date.now() + 60_000,
      jti: 'jti_wrong',
    });
    const expiredToken = signDirectHttpToken(directServer.secret, {
      sub: alice,
      dev: deviceId,
      exp: Date.now() - 1_000,
      jti: 'jti_exp',
    });
    for (const badToken of ['bad.token', wrongDevToken, expiredToken]) {
      const res = await fetch(`${listenUrl}/rpc`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${badToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: 'r1', op: 'read_messages', payload: {} }),
      });
      expect(res.status).toBe(401);
    }
    // Note: mintedToken uses test store's mock clock (nowMs), so verify with fresh live token too.
    expect(typeof mintedToken).toBe('string');

    // Payload > 256 KiB -> 413.
    const tooLarge = await fetch(`${listenUrl}/rpc`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${validLocalToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: 'r_big', op: 'read_messages', payload: { pad: 'x'.repeat(DEFAULT_DIRECT_HTTP_MAX_BODY_BYTES + 100) } }),
    });
    expect(tooLarge.status).toBe(413);

    // Valid read_messages RPC -> 200 with secret redaction.
    const rpcRes = await fetch(`${listenUrl}/rpc`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${validLocalToken}`,
        'Content-Type': 'application/json',
        Origin: 'https://linx.undefineds.cn',
      },
      body: JSON.stringify({
        id: 'rpc_ok_1',
        op: 'read_messages',
        payload: { harnessId: 'codex', nativeSessionId: 'cx_1', limit: 10 },
      }),
    });
    expect(rpcRes.status).toBe(200);
    expect(rpcRes.headers.get('access-control-allow-origin')).toBe('https://linx.undefineds.cn');
    const rpcBody = await rpcRes.json() as Record<string, any>;
    expect(rpcBody.id).toBe('rpc_ok_1');
    expect(rpcBody.ok).toBe(true);
    expect(rpcBody.result.messages[0].content).not.toContain('sk-secretvalue1234567890abcdef');
    expect(rpcBody.result.messages[0].content).toContain('[REDACTED]');

    // Unsupported op error code preserved.
    const unsupRes = await fetch(`${listenUrl}/rpc`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${validLocalToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: 'rpc_bad', op: 'unknown_op', payload: {} }),
    });
    expect(unsupRes.status).toBe(200);
    expect(await unsupRes.json()).toMatchObject({
      id: 'rpc_bad',
      ok: false,
      error: { code: 'unsupported_op' },
    });

    // Clearing endpoint removes directBaseUrl.
    const clearRes = createResponse();
    await routes.get('POST /api/host-sessions/device/direct-endpoint')!(
      createRequest('/api/host-sessions/device/direct-endpoint', {
        deviceId,
        directBaseUrl: null,
      }, { type: 'solid', webId: alice }),
      clearRes.response,
      {},
    );
    expect(clearRes.response.statusCode).toBe(200);
    expect(directEndpoints.getPublicBaseUrl(deviceId, alice)).toBeUndefined();
  });

  it('rejects cross-owner direct-endpoint overwrite, clear, and pre-registration with 403 and fails closed without ownedDeviceIds', async () => {
    const directEndpoints = new InMemoryDirectEndpointStore();
    stores.push(directEndpoints);
    const { server, routes } = createMockServer();
    registerHostSessionRoutes(server, {
      directEndpoints,
      ownedDeviceIds: async (webId) => (webId === alice ? [deviceId] : []),
    });
    const handler = routes.get('POST /api/host-sessions/device/direct-endpoint')!;

    // Bob cannot pre-register Alice's device before the node starts.
    const bobPreReg = createResponse();
    await handler(
      createRequest('/api/host-sessions/device/direct-endpoint', {
        deviceId,
        directBaseUrl: 'https://evil.example',
        directSecret: 's'.repeat(32),
      }, { type: 'solid', webId: bob }),
      bobPreReg.response,
      {},
    );
    expect(bobPreReg.response.statusCode).toBe(403);
    expect(directEndpoints.getPublicBaseUrl(deviceId, alice)).toBeUndefined();

    // Node-auth registers Alice's device (ownerWebId undefined in store).
    const nodeReg = createResponse();
    await handler(
      createRequest('/api/host-sessions/device/direct-endpoint', {
        deviceId,
        directBaseUrl: 'https://alice-node.example',
        directSecret: 'a'.repeat(32),
      }, { type: 'node', nodeId: deviceId }),
      nodeReg.response,
      {},
    );
    expect(nodeReg.response.statusCode).toBe(200);
    expect(directEndpoints.getPublicBaseUrl(deviceId, alice)).toBe('https://alice-node.example');

    // Bob cannot overwrite Alice's node-registered endpoint.
    const bobOverwrite = createResponse();
    await handler(
      createRequest('/api/host-sessions/device/direct-endpoint', {
        deviceId,
        directBaseUrl: 'https://evil.example',
        directSecret: 'b'.repeat(32),
      }, { type: 'solid', webId: bob }),
      bobOverwrite.response,
      {},
    );
    expect(bobOverwrite.response.statusCode).toBe(403);
    expect(directEndpoints.getPublicBaseUrl(deviceId, alice)).toBe('https://alice-node.example');

    // Bob cannot clear Alice's node-registered endpoint.
    const bobClear = createResponse();
    await handler(
      createRequest('/api/host-sessions/device/direct-endpoint', {
        deviceId,
        directBaseUrl: null,
      }, { type: 'solid', webId: bob }),
      bobClear.response,
      {},
    );
    expect(bobClear.response.statusCode).toBe(403);
    expect(directEndpoints.getPublicBaseUrl(deviceId, alice)).toBe('https://alice-node.example');

    // Missing ownedDeviceIds fails closed with 403 for Solid auth.
    const { server: noOwnerServer, routes: noOwnerRoutes } = createMockServer();
    registerHostSessionRoutes(noOwnerServer, { directEndpoints });
    const noOwnerRes = createResponse();
    await noOwnerRoutes.get('POST /api/host-sessions/device/direct-endpoint')!(
      createRequest('/api/host-sessions/device/direct-endpoint', {
        deviceId,
        directBaseUrl: 'https://alice.example',
        directSecret: 'c'.repeat(32),
      }, { type: 'solid', webId: alice }),
      noOwnerRes.response,
      {},
    );
    expect(noOwnerRes.response.statusCode).toBe(403);
  });

  it('rejects non-numeric port suffixes in parseDirectListenAddress', () => {
    expect(parseDirectListenAddress('127.0.0.1:4190')).toEqual({ host: '127.0.0.1', port: 4190 });
    expect(() => parseDirectListenAddress('127.0.0.1:4190abc')).toThrow(/Invalid direct HTTP listen address/);
    expect(() => parseDirectListenAddress('127.0.0.1:')).toThrow(/Invalid direct HTTP listen address/);
  });

  it('enables fs.watch by default in startHostSessionBridge (K3 Part B)', async () => {
    vi.mocked(runHostSessionSyncLoop).mockResolvedValueOnce({
      cycles: 0, scanned: 0, skippedUnchanged: 0, uploaded: 0, httpCalls: 0, errors: 0, unsupported404: false,
    });
    const handle = startHostSessionBridge({
      gatewayUrl: 'https://gw.example',
      deviceId: 'dev_watch',
      auth: { type: 'node', nodeToken: 'tok' },
    });
    expect(runHostSessionSyncLoop).toHaveBeenCalledWith(expect.objectContaining({
      watch: true,
    }));
    await handle.stop();

    vi.mocked(runHostSessionSyncLoop).mockResolvedValueOnce({
      cycles: 0, scanned: 0, skippedUnchanged: 0, uploaded: 0, httpCalls: 0, errors: 0, unsupported404: false,
    });
    const handleOff = startHostSessionBridge({
      gatewayUrl: 'https://gw.example',
      deviceId: 'dev_watch_off',
      auth: { type: 'node', nodeToken: 'tok' },
      watchHostSessions: false,
    });
    expect(runHostSessionSyncLoop).toHaveBeenLastCalledWith(expect.objectContaining({
      watch: false,
    }));
    await handleOff.stop();
  });

  it('uses O(1) single-file parse when nativeSessionId is specified in ClaudeCode and Codex scanners', async () => {
    const homeDir = await mkdtemp(path.join(tmpdir(), 'xpod-k3-scan-'));
    tempDirs.push(homeDir);

    // Claude Code: create target file + unrelated newer file.
    const claudeProj = path.join(homeDir, '.claude', 'projects', 'proj-a');
    await mkdir(claudeProj, { recursive: true });
    await writeFile(
      path.join(claudeProj, 'claude-target.jsonl'),
      JSON.stringify({ type: 'user', sessionId: 'claude-target', uuid: 'u1', timestamp: '2026-12-29T00:00:00Z', message: { content: [{ type: 'text', text: 'hello claude' }] } }) + '\n',
    );
    await writeFile(
      path.join(claudeProj, 'claude-other.jsonl'),
      'INVALID_JSON_SHOULD_NOT_BE_PARSED\n',
    );

    const claudeScanner = new ClaudeCodeSessionScanner();
    const claudeParseSpy = vi.spyOn(claudeScanner as unknown as { parseFile: (...args: unknown[]) => Promise<unknown> }, 'parseFile');
    const claudeFound = await claudeScanner.scan({ homeDir, nativeSessionId: 'claude-target', withMessages: true });
    expect(claudeFound).toHaveLength(1);
    expect(claudeFound[0]!.nativeSessionId).toBe('claude-target');
    expect(claudeParseSpy).toHaveBeenCalledTimes(1);

    // Codex: create target rollout file + unrelated file.
    const codexDir = path.join(homeDir, '.codex', 'sessions', '2026', '12', '30');
    await mkdir(codexDir, { recursive: true });
    await writeFile(
      path.join(codexDir, 'rollout-2026-12-30-codex-uuid-target.jsonl'),
      [
        JSON.stringify({ type: 'session_meta', timestamp: '2026-12-30T00:00:00Z', payload: { id: 'codex-uuid-target', cwd: '/tmp/work' } }),
        JSON.stringify({ type: 'response_item', timestamp: '2026-12-30T00:00:01Z', payload: { type: 'message', role: 'user', id: 'c1', content: 'hello codex' } }),
      ].join('\n') + '\n',
    );
    await writeFile(
      path.join(codexDir, 'rollout-2026-12-30-other.jsonl'),
      JSON.stringify({ type: 'session_meta', timestamp: '2026-12-30T01:00:00Z', payload: { id: 'other' } }) + '\n',
    );

    const codexScanner = new CodexSessionScanner();
    const codexParseSpy = vi.spyOn(codexScanner as unknown as { parseFile: (...args: unknown[]) => Promise<unknown> }, 'parseFile');
    const codexFound = await codexScanner.scan({ homeDir, nativeSessionId: 'codex-uuid-target', withMessages: true });
    expect(codexFound).toHaveLength(1);
    expect(codexFound[0]!.nativeSessionId).toBe('codex-uuid-target');
    expect(codexParseSpy).toHaveBeenCalledTimes(1);
  });
});
