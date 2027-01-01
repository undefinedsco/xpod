import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ClaudeCodeContinuationAdapter,
  CodexContinuationAdapter,
  createDefaultContinuationRegistry,
  executeCreateSession,
  executeHostRpc,
  runHostSessionContinueWorkerLoop,
  type ContinueRunnerInput,
} from '@undefineds.co/xpod-client';
import type { ApiServer } from '../../src/api/ApiServer';
import type { AuthenticatedRequest } from '../../src/api/middleware/AuthMiddleware';
import { registerHostSessionRoutes } from '../../src/api/handlers/HostSessionSyncHandler';
import { HostSessionContinueBroker } from '../../src/api/service/HostSessionContinueBroker';
import {
  CloudBrokerRelayTransport,
  HostSessionDataPlane,
  HostTransportRouter,
  InMemoryDirectEndpointStore,
  InMemoryHostSessionCatalogStore,
} from '../../src/api/service/host-sessions';

const alice = 'https://id.example/alice#me';
const bob = 'https://id.example/bob#me';
const alicePod = 'https://pods.example/alice/';
const deviceId = 'dev_alice_start';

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
  auth?: { type: 'solid'; webId: string },
): AuthenticatedRequest {
  const req = new PassThrough() as PassThrough & AuthenticatedRequest;
  req.url = url;
  req.headers = { host: 'xpod.example', 'x-xpod-pod-url': alicePod };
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
    body: () => JSON.parse(text) as Record<string, any>,
  };
}

describe('Host session start RPC (Track C1)', () => {
  const tempDirs: string[] = [];
  const brokers: HostSessionContinueBroker[] = [];
  const stores: InMemoryDirectEndpointStore[] = [];

  afterEach(async () => {
    while (brokers.length > 0) brokers.pop()!.close();
    while (stores.length > 0) stores.pop()!.dispose();
    while (tempDirs.length > 0) await rm(tempDirs.pop()!, { recursive: true, force: true });
  });

  it('executeCreateSession validates cwd/harness declaratively and spawns Claude & Codex with secret redaction', async () => {
    const workDir = await mkdtemp(path.join(tmpdir(), 'xpod-c1-cwd-'));
    tempDirs.push(workDir);
    const notADir = path.join(workDir, 'file.txt');
    await writeFile(notADir, 'hi');

    const calls: ContinueRunnerInput[] = [];
    const claudeResult = await executeCreateSession({
      harnessId: 'claude-code',
      prompt: 'say hello',
      cwd: workDir,
      model: 'claude-sonnet-4-5',
      runner: async (input) => {
        calls.push(input);
        return {
          exitCode: 0,
          timedOut: false,
          stderr: '',
          stdout: JSON.stringify({
            type: 'result',
            session_id: 'cc_new_123',
            model: 'claude-sonnet-4-5',
            result: 'Hello! key=sk-secretvalue1234567890abcdef',
          }) + '\n',
        };
      },
    });
    expect(claudeResult.ok).toBe(true);
    if (claudeResult.ok) {
      expect(claudeResult.newNativeSessionId).toBe('cc_new_123');
      expect(claudeResult.model).toBe('claude-sonnet-4-5');
      expect(claudeResult.replyText).not.toContain('sk-secretvalue1234567890abcdef');
      expect(claudeResult.replyText).toContain('[REDACTED]');
      expect(claudeResult.cwd).toBe(workDir);
    }
    expect(calls[0]).toMatchObject({
      executable: 'claude',
      args: ['-p', '--output-format', 'stream-json', '--verbose', '--model', 'claude-sonnet-4-5', '--', 'say hello'],
      cwd: workDir,
    });

    const codexResult = await executeCreateSession({
      harnessId: 'codex',
      prompt: 'inspect repo',
      cwd: workDir,
      runner: async (input) => {
        calls.push(input);
        return {
          exitCode: 0,
          timedOut: false,
          stderr: '',
          stdout: [
            JSON.stringify({ type: 'thread.started', thread_id: 'cx_new_456' }),
            JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'Done inspecting.' } }),
          ].join('\n') + '\n',
        };
      },
    });
    expect(codexResult.ok).toBe(true);
    if (codexResult.ok) {
      expect(codexResult.newNativeSessionId).toBe('cx_new_456');
      expect(codexResult.replyText).toBe('Done inspecting.');
    }
    expect(calls[1]).toMatchObject({
      executable: 'codex',
      args: ['exec', '--json', '--skip-git-repo-check', '--', 'inspect repo'],
      cwd: workDir,
    });

    // Leading-dash prompts are strictly separated with `--` so they cannot be parsed as CLI flags.
    const claudeAdapter = new ClaudeCodeContinuationAdapter();
    const codexAdapter = new CodexContinuationAdapter();
    for (const flagPrompt of ['--dangerously-skip-permissions', '- fix this']) {
      expect(claudeAdapter.buildCreateCommand({ prompt: flagPrompt, cwd: workDir }).args).toEqual([
        '-p', '--output-format', 'stream-json', '--verbose', '--', flagPrompt,
      ]);
      expect(codexAdapter.buildCreateCommand({ prompt: flagPrompt, cwd: workDir }).args).toEqual([
        'exec', '--json', '--skip-git-repo-check', '--', flagPrompt,
      ]);
    }

    // Relative / non-existent / file / control-char explicit cwd -> 400 invalid_request.
    const neverRun = vi.fn(async () => ({ exitCode: 0, timedOut: false, stdout: '', stderr: '' }));
    for (const badCwd of ['relative/dir', path.join(workDir, 'missing'), notADir, `${workDir}\n`, `${workDir}\x00x`]) {
      const res = await executeCreateSession({
        harnessId: 'claude-code',
        prompt: 'hi',
        cwd: badCwd,
        runner: neverRun,
      });
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.status).toBe(400);
        expect(res.code).toBe('invalid_request');
      }
    }
    expect(neverRun).not.toHaveBeenCalled();

    // Omitted/blank cwd falls back to defaultCwd.
    const fallbackResult = await executeCreateSession({
      harnessId: 'claude-code',
      prompt: 'hi',
      cwd: '',
      defaultCwd: workDir,
      runner: async (input) => {
        expect(input.cwd).toBe(workDir);
        return {
          exitCode: 0,
          timedOut: false,
          stderr: '',
          stdout: JSON.stringify({ type: 'result', session_id: 'cc_default_cwd', result: 'ok' }) + '\n',
        };
      },
    });
    expect(fallbackResult.ok).toBe(true);
    if (fallbackResult.ok) {
      expect(fallbackResult.cwd).toBe(workDir);
    }

    // Invalid model flag injection -> 400 invalid_request.
    const badModel = await executeCreateSession({
      harnessId: 'claude-code',
      prompt: 'hi',
      cwd: workDir,
      model: '--dangerously-skip-permissions',
    });
    expect(badModel.ok).toBe(false);
    if (!badModel.ok) {
      expect(badModel.status).toBe(400);
      expect(badModel.code).toBe('invalid_request');
    }

    // Non-creatable / unknown harnesses -> 400 create_unsupported.
    for (const harnessId of ['pi', 'opencode', 'unknown']) {
      const res = await executeCreateSession({
        harnessId,
        prompt: 'hi',
        cwd: workDir,
      });
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.status).toBe(400);
        expect(res.code).toBe('create_unsupported');
      }
    }

    // Declarative flags match adapters directly.
    expect(new ClaudeCodeContinuationAdapter().supportsCreate).toBe(true);
    expect(new CodexContinuationAdapter().supportsCreate).toBe(true);
    expect(createDefaultContinuationRegistry().get('antigravity')?.supportsCreate).toBe(true);
    expect(createDefaultContinuationRegistry().get('pi')?.supportsCreate).toBe(false);
  });

  it('executeHostRpc("start") returns redacted output and preserves domain errors', async () => {
    const workDir = await mkdtemp(path.join(tmpdir(), 'xpod-c1-rpc-'));
    tempDirs.push(workDir);

    const okRes = await executeHostRpc('start', {
      harnessId: 'claude-code',
      cwd: workDir,
      prompt: 'hi',
    }, {
      runner: async () => ({
        exitCode: 0,
        timedOut: false,
        stderr: '',
        stdout: JSON.stringify({ type: 'result', session_id: 'cc_rpc_1', result: 'ok sk-secretvalue1234567890abcdef' }) + '\n',
      }),
    });
    expect(okRes.ok).toBe(true);
    if (okRes.ok && 'replyText' in okRes.result) {
      expect(okRes.result.newNativeSessionId).toBe('cc_rpc_1');
      expect(okRes.result.replyText).toContain('[REDACTED]');
    }

    const unsupported = await executeHostRpc('start', {
      harnessId: 'opencode',
      cwd: workDir,
      prompt: 'hi',
    });
    expect(unsupported).toMatchObject({
      ok: false,
      error: { code: 'create_unsupported' },
    });

    const invalid = await executeHostRpc('start', { harnessId: 'claude-code' });
    expect(invalid).toMatchObject({
      ok: false,
      error: { code: 'invalid_request' },
    });
  });

  it('POST /api/host-sessions/start enforces 403 ownership, returns harnesses on GET, upserts catalog on 200, and returns 202 pollUrl on timeout', async () => {
    const workDir = await mkdtemp(path.join(tmpdir(), 'xpod-c1-api-'));
    tempDirs.push(workDir);

    const catalog = new InMemoryHostSessionCatalogStore();
    const broker = new HostSessionContinueBroker({ defaultWaitMs: 5_000 });
    const directEndpoints = new InMemoryDirectEndpointStore();
    brokers.push(broker);
    stores.push(directEndpoints);

    const router = new HostTransportRouter([
      new CloudBrokerRelayTransport({ broker, defaultWaitMs: 5_000 }),
    ]);
    const dataPlane = new HostSessionDataPlane({
      catalog,
      router,
      ownedDeviceIds: async (webId) => (webId === alice ? [deviceId] : []),
    });
    const { server, routes } = createMockServer();
    registerHostSessionRoutes(server, {
      dataPlane,
      broker,
      directEndpoints,
      ownedDeviceIds: async (webId) => (webId === alice ? [deviceId] : []),
    });

    // GET /api/host-sessions exposes additive declarative harnesses list.
    const listBefore = createResponse();
    await routes.get('GET /api/host-sessions')!(
      createRequest('/api/host-sessions', undefined, { type: 'solid', webId: alice }),
      listBefore.response,
      {},
    );
    expect(listBefore.response.statusCode).toBe(200);
    expect(listBefore.body().harnesses).toEqual(expect.arrayContaining([
      { harnessId: 'claude-code', harnessName: 'Claude Code', supportsCreate: true },
      { harnessId: 'codex', harnessName: 'Codex', supportsCreate: true },
      { harnessId: 'antigravity', harnessName: 'Antigravity', supportsCreate: true },
      { harnessId: 'pi', harnessName: 'Pi', supportsCreate: false },
    ]));

    // Omitted cwd on POST /api/host-sessions/start is accepted (falls back on host) and returns 202 when offline.
    const omittedCwdRes = createResponse();
    await routes.get('POST /api/host-sessions/start')!(
      createRequest('/api/host-sessions/start', {
        deviceId,
        harnessId: 'antigravity',
        model: 'gemini-pro-orchestrator-neon',
        prompt: 'start without explicit cwd',
        waitMs: 0,
      }, { type: 'solid', webId: alice }),
      omittedCwdRes.response,
      {},
    );
    expect(omittedCwdRes.response.statusCode).toBe(202);
    expect(omittedCwdRes.body().harnessId).toBe('antigravity');
    broker.cancelJob(omittedCwdRes.body().jobId);

    // Cross-owner -> 403 even when device has zero catalog sessions.
    const bobDenied = createResponse();
    await routes.get('POST /api/host-sessions/start')!(
      createRequest('/api/host-sessions/start', {
        deviceId,
        harnessId: 'claude-code',
        cwd: workDir,
        prompt: 'steal device',
      }, { type: 'solid', webId: bob }),
      bobDenied.response,
      {},
    );
    expect(bobDenied.response.statusCode).toBe(403);

    // Non-creatable harness -> 400 create_unsupported before touching broker.
    const unsupportedRes = createResponse();
    await routes.get('POST /api/host-sessions/start')!(
      createRequest('/api/host-sessions/start', {
        deviceId,
        harnessId: 'opencode',
        cwd: workDir,
        prompt: 'hi',
      }, { type: 'solid', webId: alice }),
      unsupportedRes.response,
      {},
    );
    expect(unsupportedRes.response.statusCode).toBe(400);
    expect(unsupportedRes.body().error).toBe('create_unsupported');

    // Timeout waiting for offline device -> 202 with jobId and pollUrl.
    const queuedRes = createResponse();
    await routes.get('POST /api/host-sessions/start')!(
      createRequest('/api/host-sessions/start', {
        deviceId,
        harnessId: 'claude-code',
        cwd: workDir,
        prompt: 'run later',
        waitMs: 0,
      }, { type: 'solid', webId: alice }),
      queuedRes.response,
      {},
    );
    expect(queuedRes.response.statusCode).toBe(202);
    expect(queuedRes.body().jobId).toMatch(/^hscj_/);
    expect(queuedRes.body().pollUrl).toBe(`/api/host-sessions/jobs/${queuedRes.body().jobId}`);

    // Fulfill queued 'start' job via real worker loop and verify onSessionCreated fires!
    const createdEvents: Array<{ harnessId: string; nativeSessionId?: string; cwd?: string }> = [];
    const startPromise = (async () => {
      const res = createResponse();
      await routes.get('POST /api/host-sessions/start')!(
        createRequest('/api/host-sessions/start', {
          deviceId,
          harnessId: 'codex',
          cwd: workDir,
          prompt: 'create live session',
          waitMs: 3_000,
        }, { type: 'solid', webId: alice }),
        res.response,
        {},
      );
      return res;
    })();

    // Give enqueue a tick then run worker once against the in-memory routes.
    await new Promise((r) => setTimeout(r, 20));
    // Cancel the earlier queued job? Actually let's cancel first job so worker claims our live codex job.
    broker.cancelJob(queuedRes.body().jobId);

    const mockFetch: typeof fetch = async (input, init) => {
      const url = new URL(String(input));
      const method = (init?.method ?? 'GET').toUpperCase();
      if (method === 'GET' && url.pathname === '/api/host-sessions/device/jobs/next') {
        const res = createResponse();
        await routes.get('GET /api/host-sessions/device/jobs/next')!(
          createRequest(`${url.pathname}${url.search}`, undefined, { type: 'solid', webId: alice }),
          res.response,
          {},
        );
        return new Response(JSON.stringify(res.body()), { status: res.response.statusCode });
      }
      if (method === 'POST' && url.pathname.endsWith('/complete')) {
        const jobId = url.pathname.split('/')[5]!;
        const res = createResponse();
        await routes.get('POST /api/host-sessions/device/jobs/:jobId/complete')!(
          createRequest(url.pathname, JSON.parse(String(init?.body ?? '{}')), { type: 'solid', webId: alice }),
          res.response,
          { jobId },
        );
        return new Response(JSON.stringify(res.body()), { status: res.response.statusCode });
      }
      return new Response('{}', { status: 404 });
    };

    await runHostSessionContinueWorkerLoop({
      gatewayUrl: 'https://xpod.example',
      deviceId,
      auth: { type: 'solid', token: 'tok' },
      fetchImpl: mockFetch,
      enableWebRtc: false,
      waitSeconds: 1,
      once: true,
      runner: async () => ({
        exitCode: 0,
        timedOut: false,
        stderr: '',
        stdout: [
          JSON.stringify({ type: 'thread.started', thread_id: 'cx_live_999' }),
          JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'Created!' } }),
        ].join('\n') + '\n',
      }),
      onSessionCreated: (info) => {
        createdEvents.push(info);
      },
    });

    const startRes = await startPromise;
    expect(startRes.response.statusCode).toBe(200);
    expect(startRes.body()).toMatchObject({
      ok: true,
      harnessId: 'codex',
      harnessName: 'Codex',
      nativeSessionId: 'cx_live_999',
      deviceId,
      cwd: workDir,
      replyText: 'Created!',
      transportId: 'cloud-broker-relay',
    });
    expect(typeof startRes.body().sessionKey).toBe('string');
    expect(createdEvents).toEqual([{ harnessId: 'codex', nativeSessionId: 'cx_live_999', cwd: workDir }]);

    // Optimistic upsert makes the new session visible in GET /api/host-sessions immediately!
    const listAfter = createResponse();
    await routes.get('GET /api/host-sessions')!(
      createRequest('/api/host-sessions', undefined, { type: 'solid', webId: alice }),
      listAfter.response,
      {},
    );
    expect(listAfter.body().sessions).toEqual(expect.arrayContaining([
      expect.objectContaining({
        sessionKey: startRes.body().sessionKey,
        harnessId: 'codex',
        nativeSessionId: 'cx_live_999',
        deviceId,
        cwd: workDir,
      }),
    ]));

    // Node-registered direct endpoint with no ownerWebId does NOT grant Bob ownership when ownedDeviceIds is absent.
    const noOwnerCatalog = new InMemoryHostSessionCatalogStore();
    const noOwnerDirect = new InMemoryDirectEndpointStore();
    stores.push(noOwnerDirect);
    noOwnerDirect.register({
      deviceId: 'dev_node_only',
      directBaseUrl: 'https://node.example',
      directSecret: 's'.repeat(32),
    });
    const noOwnerDataPlane = new HostSessionDataPlane({ catalog: noOwnerCatalog, router });
    const { server: s2, routes: r2 } = createMockServer();
    registerHostSessionRoutes(s2, { dataPlane: noOwnerDataPlane, directEndpoints: noOwnerDirect });
    const bobNoOwner = createResponse();
    await r2.get('POST /api/host-sessions/start')!(
      createRequest('/api/host-sessions/start', {
        deviceId: 'dev_node_only',
        harnessId: 'claude-code',
        cwd: workDir,
        prompt: 'hijack',
      }, { type: 'solid', webId: bob }),
      bobNoOwner.response,
      {},
    );
    expect(bobNoOwner.response.statusCode).toBe(403);
  });
});
