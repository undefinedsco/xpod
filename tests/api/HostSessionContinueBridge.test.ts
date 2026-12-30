import { EventEmitter } from 'node:events';
import { describe, expect, it } from 'vitest';
import { DataFactory, Parser, Store, Writer } from 'n3';
import { messageResource, sessionResource, threadResource } from '@undefineds.co/models';
import { QueryEngine } from '@comunica/query-sparql-solid';
import '../../src/runtime/configure-drizzle-solid';
import {
  HostSessionSyncService,
  hostHarnessThreadLocalId,
} from '../../src/api/service/HostSessionSyncService';
import { HostSessionContinueService } from '../../src/api/service/HostSessionContinueService';
import {
  HostSessionContinueBroker,
  type HostSessionContinueBrokerOptions,
} from '../../src/api/service/HostSessionContinueBroker';
import { registerHostSessionRoutes } from '../../src/api/handlers/HostSessionSyncHandler';
import type { ApiServer, RouteHandler } from '../../src/api/ApiServer';
import type { NodeTokenAuthenticator } from '../../src/api/auth/NodeTokenAuthenticator';

const POD_URL = 'https://pod.example/alice/';
const ALICE_WEB_ID = 'https://pod.example/alice/profile/card#me';
const BOB_WEB_ID = 'https://pod.example/bob/profile/card#me';
const RDF_TYPE = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type';

function createInMemorySolidPod(brokerOptions: HostSessionContinueBrokerOptions = {}, now?: () => Date) {
  const store = new Store();
  const engine = new QueryEngine();
  const docs = new Set<string>();

  async function serializeGraph(graphIri: string): Promise<string> {
    const quads = store.getQuads(null, null, null, DataFactory.namedNode(graphIri))
      .map((q) => DataFactory.quad(q.subject, q.predicate, q.object));
    const writer = new Writer();
    writer.addQuads(quads);
    return new Promise((resolve, reject) => writer.end((err, out) => (err ? reject(err) : resolve(out))));
  }

  async function applySparqlUpdate(query: string, defaultGraph?: string): Promise<void> {
    let scoped = query;
    if (defaultGraph && !/GRAPH\s*</iu.test(query)) {
      const statements = query
        .split(/;\s*(?=(?:DELETE|INSERT|PREFIX|WITH|CLEAR|DROP|CREATE|LOAD)\b)/iu)
        .map((stmt) => {
          const trimmed = stmt.trim();
          const deleteWhereMatch = trimmed.match(/^(DELETE\s+WHERE\s*)\{([\s\S]*)\}$/iu);
          if (deleteWhereMatch) return `${deleteWhereMatch[1]}{ GRAPH <${defaultGraph}> { ${deleteWhereMatch[2]} } }`;
          const deleteDataMatch = trimmed.match(/^(DELETE\s+DATA\s*)\{([\s\S]*)\}$/iu);
          if (deleteDataMatch) return `${deleteDataMatch[1]}{ GRAPH <${defaultGraph}> { ${deleteDataMatch[2]} } }`;
          const insertMatch = trimmed.match(/^(INSERT\s+DATA\s*)\{([\s\S]*)\}$/iu);
          if (insertMatch) return `${insertMatch[1]}{ GRAPH <${defaultGraph}> { ${insertMatch[2]} } }`;
          return trimmed;
        });
      scoped = statements.join(' ;\n');
    }
    for (const match of scoped.matchAll(/GRAPH\s*<([^>]+)>/giu)) {
      if (match[1]) docs.add(match[1]);
    }
    if (defaultGraph) docs.add(defaultGraph);
    await engine.queryVoid(scoped, { sources: [store] } as never);
  }

  const podFetch: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const method = (init?.method ?? 'GET').toUpperCase();
    const headers = new Headers(init?.headers);
    const contentType = headers.get('content-type') ?? '';
    const body = init?.body ? String(init.body) : '';

    if (url.includes('/-/sparql')) {
      if (contentType.includes('sparql-update') || /^\s*(?:PREFIX[\s\S]*?)?(?:INSERT|DELETE|WITH|LOAD|CLEAR|CREATE|DROP)/iu.test(body)) {
        await applySparqlUpdate(body);
        return new Response(null, { status: 205 });
      }
      const query = method === 'GET' ? new URL(url).searchParams.get('query') ?? '' : body;
      const result = await engine.queryBindings(query, { sources: [store], unionDefaultGraph: true } as never);
      const bindings = await result.toArray();
      const vars = bindings.length > 0 ? [...bindings[0]!.keys()].map((v: any) => v.value) : [];
      const rows = bindings.map((binding: any) => {
        const obj: Record<string, unknown> = {};
        for (const [k, v] of binding) {
          if (v.termType === 'NamedNode') {
            obj[k.value] = { type: 'uri', value: v.value };
          } else if (v.termType === 'BlankNode') {
            obj[k.value] = { type: 'bnode', value: v.value };
          } else {
            obj[k.value] = {
              type: 'literal',
              value: v.value,
              ...(v.datatype?.value ? { datatype: v.datatype.value } : {}),
            };
          }
        }
        return obj;
      });
      return new Response(JSON.stringify({ head: { vars }, results: { bindings: rows } }), {
        status: 200,
        headers: { 'content-type': 'application/sparql-results+json' },
      });
    }

    if (method === 'PATCH' && contentType.includes('sparql-update')) {
      await applySparqlUpdate(body, url.split('#', 1)[0]);
      return new Response(null, { status: 205 });
    }

    if (method === 'PUT') {
      const docUrl = url.split('#', 1)[0]!;
      store.removeQuads(store.getQuads(null, null, null, DataFactory.namedNode(docUrl)));
      if (body.trim() && contentType.includes('turtle')) {
        const parsed = new Parser({ baseIRI: docUrl }).parse(body);
        store.addQuads(parsed.map((q) => DataFactory.quad(q.subject, q.predicate, q.object, DataFactory.namedNode(docUrl))));
      }
      docs.add(docUrl);
      return new Response(null, { status: 201 });
    }

    if (method === 'GET' || method === 'HEAD') {
      const docUrl = url.split('#', 1)[0]!;
      if (docUrl.endsWith('/')) {
        return new Response(method === 'HEAD' ? '' : `@prefix ldp: <http://www.w3.org/ns/ldp#> .\n<${docUrl}> a ldp:BasicContainer .\n`, {
          status: 200,
          headers: { 'content-type': 'text/turtle', 'wac-allow': 'user="read write append control"' },
        });
      }
      const quads = store.getQuads(null, null, null, DataFactory.namedNode(docUrl));
      if (!docs.has(docUrl) && quads.length === 0) {
        return new Response('Not found', { status: 404 });
      }
      const ttl = method === 'HEAD' ? '' : await serializeGraph(docUrl);
      return new Response(ttl, {
        status: 200,
        headers: { 'content-type': 'text/turtle', etag: `"v${quads.length}"` },
      });
    }

    return new Response(null, { status: 404 });
  };

  const broker = new HostSessionContinueBroker({ ...brokerOptions, now });
  const syncService = new HostSessionSyncService({
    podAccess: { getPodFetch: async () => podFetch },
    podBaseUrlResolver: async (_webId, explicit) => explicit ?? POD_URL,
  });
  const continueService = new HostSessionContinueService({
    syncService,
    broker,
    now,
  });

  const messageCount = () =>
    store.getQuads(null, DataFactory.namedNode(RDF_TYPE), DataFactory.namedNode(messageResource.config.type), null).length;

  return { store, broker, syncService, continueService, messageCount };
}

function makeMockServer() {
  const routes = new Map<string, RouteHandler>();
  const server = {
    get: (path: string, handler: RouteHandler) => { routes.set(`GET ${path}`, handler); },
    post: (path: string, handler: RouteHandler) => { routes.set(`POST ${path}`, handler); },
  } as unknown as ApiServer;
  return { routes, server };
}

async function invokeRoute(
  handler: RouteHandler,
  options: {
    method: string;
    url: string;
    params?: Record<string, string>;
    body?: unknown;
    auth?: unknown;
    headers?: Record<string, string>;
    onCreate?: (req: any, res: any) => void;
  },
): Promise<{ status: number; json: any; headers: Record<string, string> }> {
  const req = new EventEmitter() as any;
  req.method = options.method;
  req.url = options.url;
  req.headers = options.headers ?? {};
  req.auth = options.auth;
  req.resume = () => undefined;

  let output = '';
  const headers: Record<string, string> = {};
  const res = new EventEmitter() as any;
  res.writableEnded = false;
  res.destroyed = false;
  res.statusCode = 200;
  res.setHeader = (key: string, value: string) => { headers[key.toLowerCase()] = value; };
  res.end = (chunk?: string) => {
    if (chunk) output += chunk;
    res.writableEnded = true;
  };

  options.onCreate?.(req, res);
  const done = handler(req, res, options.params ?? {});
  if (options.body !== undefined) {
    queueMicrotask(() => {
      req.emit('data', Buffer.from(JSON.stringify(options.body), 'utf8'));
      req.emit('end');
    });
  } else {
    queueMicrotask(() => req.emit('end'));
  }
  await done;
  return { status: res.statusCode, json: output ? JSON.parse(output) : undefined, headers };
}

async function seedRemoteSession(
  syncService: HostSessionSyncService,
  deviceId = 'dev_remote',
  nativeSessionId = 'cc-remote-1',
  harnessId = 'claude-code',
) {
  await syncService.syncBatch(
    { auth: { type: 'solid', webId: ALICE_WEB_ID, requestedPodUrl: POD_URL }, podUrl: POD_URL },
    {
      hostId: 'host_remote',
      hostName: 'Remote Linux',
      deviceId,
      syncedAt: '2026-12-26T10:00:00.000Z',
      sessions: [
        {
          harnessId,
          harnessName: 'Claude Code',
          nativeSessionId,
          title: 'Idle remote session',
          status: 'waiting_input',
          resumable: true,
          executorId: 'claude-acp',
          createdAt: '2026-12-26T09:50:00.000Z',
          updatedAt: '2026-12-26T10:00:00.000Z',
          messageCount: 1,
          messages: [
            { key: 'u1', role: 'user', content: 'Initial remote context', createdAt: '2026-12-26T09:50:00.000Z' },
          ],
        },
      ],
    },
  );
  return hostHarnessThreadLocalId(deviceId, harnessId, nativeSessionId);
}

describe('Phase 3 cross-device host session continuation bridge', () => {
  const aliceAuth = { type: 'solid' as const, webId: ALICE_WEB_ID, requestedPodUrl: POD_URL };
  const bobAuth = { type: 'solid' as const, webId: BOB_WEB_ID, requestedPodUrl: 'https://pod.example/bob/' };

  it.each(['codex-original', 'codex-other', undefined])('checks late Codex worker identity before Pod persistence (%s)', async (returnedId) => {
    const pod = createInMemorySolidPod({}, () => new Date('2026-12-26T12:00:00.000Z'));
    try {
      const { routes, server } = makeMockServer();
      registerHostSessionRoutes(server, { service: pod.syncService, continueService: pod.continueService, broker: pod.broker });
      const threadId = await seedRemoteSession(pod.syncService, 'dev_codex', 'codex-original', 'codex');
      const accepted = await invokeRoute(routes.get('POST /api/host-sessions/:threadId/continue')!, {
        method: 'POST', url: `/api/host-sessions/${threadId}/continue`, params: { threadId }, auth: aliceAuth,
        headers: { 'x-xpod-pod-url': POD_URL },
        body: { prompt: 'Codex fixture follow-up', mode: 'resume', waitMs: 0, newNativeSessionId: 'codex-original' },
      });
      expect(accepted.status).toBe(202);
      expect(pod.messageCount()).toBe(1);
      const claimed = await invokeRoute(routes.get('GET /api/host-sessions/device/jobs/next')!, {
        method: 'GET', url: '/api/host-sessions/device/jobs/next?deviceId=dev_codex&wait=0', auth: aliceAuth,
      });
      expect(claimed.json.job.request.nativeSessionId).toBe('codex-original');
      const jobId = accepted.json.jobId;
      const completed = await invokeRoute(routes.get('POST /api/host-sessions/device/jobs/:jobId/complete')!, {
        method: 'POST', url: `/api/host-sessions/device/jobs/${jobId}/complete`, params: { jobId }, auth: aliceAuth,
        body: { deviceId: 'dev_codex', claimToken: claimed.json.job.claimToken,
          outcome: { ok: true, replyText: 'Codex fixture reply', newNativeSessionId: returnedId } },
      });
      expect(completed.status).toBe(200);
      const status = await invokeRoute(routes.get('GET /api/host-sessions/jobs/:jobId')!, {
        method: 'GET', url: `/api/host-sessions/jobs/${jobId}`, params: { jobId }, auth: aliceAuth,
      });
      if (returnedId === 'codex-original') {
        expect(status.json.job.status).toBe('completed');
        expect(status.json.job.result.messagesWritten).toBe(2);
        expect(status.json.job.result.newNativeSessionId).toBe('codex-original');
        expect(pod.messageCount()).toBe(3);
      } else {
        expect(status.json.job.status).toBe('failed');
        expect(status.json.job.error).toContain('did not confirm the original session identity');
        expect(pod.messageCount()).toBe(1);
      }
    } finally {
      pod.broker.close();
    }
  });

  it('uses same-host fast path when localDeviceId matches and preserves 409 session_busy', async () => {
    const fixedNow = new Date('2026-12-26T12:00:00.000Z');
    let nextResult: any = {
      ok: true,
      harnessId: 'claude-code',
      mode: 'resume',
      strategy: 'native-resume',
      nativeSessionId: 'cc-local-1',
      replyText: 'Local fast reply with Bearer secret_local_123',
      model: 'claude-sonnet-4-5',
      usedHandoff: false,
      dryRun: false,
      exitCode: 0,
      activeCheck: { busy: false, activeWithinSeconds: 30 },
      command: { executable: 'claude', args: [] },
    };
    const pod = createInMemorySolidPod(
      {
        localDeviceId: 'dev_local',
        localExecute: async () => nextResult,
      },
      () => fixedNow,
    );
    const { routes, server } = makeMockServer();
    registerHostSessionRoutes(server, {
      service: pod.syncService,
      continueService: pod.continueService,
      broker: pod.broker,
    });
    const threadLocalId = await seedRemoteSession(pod.syncService, 'dev_local', 'cc-local-1');
    const continueHandler = routes.get('POST /api/host-sessions/:threadId/continue')!;

    const okRes = await invokeRoute(continueHandler, {
      method: 'POST',
      url: `/api/host-sessions/${threadLocalId}/continue`,
      params: { threadId: threadLocalId },
      auth: aliceAuth,
      headers: { 'x-xpod-pod-url': POD_URL },
      body: { prompt: 'Run locally', mode: 'resume', messageKeyPrefix: 'local-1' },
    });
    expect(okRes.status).toBe(200);
    expect(okRes.json.status).toBe('continued');
    expect(okRes.json.replyText).toBe('Local fast reply with Bearer [REDACTED]');
    expect(okRes.json.messagesWritten).toBe(2);
    expect(pod.messageCount()).toBe(3);

    nextResult = {
      ok: false,
      code: 'session_busy',
      status: 409,
      sessionStatus: 'active',
      suggestion: 'fork_or_wait',
      capabilities: { canTakeover: true, canFork: true },
      message: 'Session file written 2s ago',
      harnessId: 'claude-code',
      mode: 'resume',
      nativeSessionId: 'cc-local-1',
      activeCheck: { busy: true, activeWithinSeconds: 30 },
    };
    const busyRes = await invokeRoute(continueHandler, {
      method: 'POST',
      url: `/api/host-sessions/${threadLocalId}/continue`,
      params: { threadId: threadLocalId },
      auth: aliceAuth,
      headers: { 'x-xpod-pod-url': POD_URL },
      body: { prompt: 'Try again', mode: 'resume' },
    });
    expect(busyRes.status).toBe(409);
    expect(busyRes.json.error).toBe('session_busy');
    expect(busyRes.json.sessionStatus).toBe('active');
    expect(busyRes.json.suggestion).toBe('fork_or_wait');
    expect(busyRes.json.capabilities).toEqual({ canTakeover: true, canFork: true });
    pod.broker.close();
  });

  it('wakes long-polling device immediately and returns 200 OK within waitMs with persisted Pod turn', async () => {
    const fixedNow = new Date('2026-12-26T12:00:00.000Z');
    const pod = createInMemorySolidPod({}, () => fixedNow);
    const { routes, server } = makeMockServer();
    registerHostSessionRoutes(server, {
      service: pod.syncService,
      continueService: pod.continueService,
      broker: pod.broker,
    });
    const threadLocalId = await seedRemoteSession(pod.syncService, 'dev_remote', 'cc-remote-1');
    const continueHandler = routes.get('POST /api/host-sessions/:threadId/continue')!;
    const nextHandler = routes.get('GET /api/host-sessions/device/jobs/next')!;
    const completeHandler = routes.get('POST /api/host-sessions/device/jobs/:jobId/complete')!;

    // Start device long-poll before job is enqueued
    const pollPromise = invokeRoute(nextHandler, {
      method: 'GET',
      url: '/api/host-sessions/device/jobs/next?deviceId=dev_remote&wait=5',
      auth: aliceAuth,
    });

    // Give waiter a microtask to register
    await new Promise((r) => setTimeout(r, 15));

    const continuePromise = invokeRoute(continueHandler, {
      method: 'POST',
      url: `/api/host-sessions/${threadLocalId}/continue`,
      params: { threadId: threadLocalId },
      auth: aliceAuth,
      headers: { 'x-xpod-pod-url': POD_URL },
      body: { prompt: 'Check remote status', mode: 'resume', waitMs: 5_000, messageKeyPrefix: 'remote-sync' },
    });

    const claimed = await pollPromise;
    expect(claimed.status).toBe(200);
    expect(claimed.headers['cache-control']).toBe('no-store');
    expect(claimed.json.job.jobId).toMatch(/^hscj_[0-9a-f]+$/u);
    expect(claimed.json.job.claimToken).toBeTruthy();
    expect(claimed.json.job.request.prompt).toBe('Check remote status');
    // Zero Pod writes while running
    expect(pod.messageCount()).toBe(1);

    const completed = await invokeRoute(completeHandler, {
      method: 'POST',
      url: `/api/host-sessions/device/jobs/${claimed.json.job.jobId}/complete`,
      params: { jobId: claimed.json.job.jobId },
      auth: aliceAuth,
      body: {
        deviceId: 'dev_remote',
        claimToken: claimed.json.job.claimToken,
        outcome: {
          ok: true,
          replyText: 'Remote reply ok with sk-proj-1234567890abcdef1234',
          model: 'claude-sonnet-4-5',
        },
      },
    });
    expect(completed.status).toBe(200);
    expect(completed.json.job.status).toBe('completed');
    expect(completed.json.job.claimToken).toBeUndefined();

    const contRes = await continuePromise;
    expect(contRes.status).toBe(200);
    expect(contRes.json.jobId).toBe(claimed.json.job.jobId);
    expect(contRes.json.bypassedSuperAgent).toBe(true);
    expect(contRes.json.messagesWritten).toBe(2);
    expect(contRes.json.replyText).toBe('Remote reply ok with [REDACTED]');
    expect(contRes.json.userMessageIri).toBeTruthy();
    expect(contRes.json.assistantMessageIri).toBeTruthy();
    expect(pod.messageCount()).toBe(3);

    // Replaying completion returns 409 already terminal
    const replay = await invokeRoute(completeHandler, {
      method: 'POST',
      url: `/api/host-sessions/device/jobs/${claimed.json.job.jobId}/complete`,
      params: { jobId: claimed.json.job.jobId },
      auth: aliceAuth,
      body: {
        deviceId: 'dev_remote',
        claimToken: claimed.json.job.claimToken,
        outcome: { ok: true, replyText: 'duplicate' },
      },
    });
    expect(replay.status).toBe(409);
    pod.broker.close();
  });

  it('returns 202 Accepted when waitMs expires and persists turn automatically on late completion', async () => {
    const fixedNow = new Date('2026-12-26T12:00:00.000Z');
    const pod = createInMemorySolidPod({}, () => fixedNow);
    const { routes, server } = makeMockServer();
    registerHostSessionRoutes(server, {
      service: pod.syncService,
      continueService: pod.continueService,
      broker: pod.broker,
    });
    const threadLocalId = await seedRemoteSession(pod.syncService, 'dev_slow', 'cc-slow-1');
    const sessionUpdatedBefore = pod.store.getQuads(
      null,
      DataFactory.namedNode(sessionResource.columns.updatedAt.options.predicate!),
      null,
      null,
    )[0]?.object.value;
    const continueHandler = routes.get('POST /api/host-sessions/:threadId/continue')!;
    const statusHandler = routes.get('GET /api/host-sessions/jobs/:jobId')!;
    const nextHandler = routes.get('GET /api/host-sessions/device/jobs/next')!;
    const completeHandler = routes.get('POST /api/host-sessions/device/jobs/:jobId/complete')!;

    // Device polled recently so deviceOnline should be true
    pod.broker.recordDeviceSeen('dev_slow');

    const accepted = await invokeRoute(continueHandler, {
      method: 'POST',
      url: `/api/host-sessions/${threadLocalId}/continue`,
      params: { threadId: threadLocalId },
      auth: aliceAuth,
      headers: { 'x-xpod-pod-url': POD_URL },
      body: { prompt: 'Long task', mode: 'fork', waitMs: 0, messageKeyPrefix: 'late-1' },
    });
    expect(accepted.status).toBe(202);
    expect(accepted.json.status).toBe('queued');
    expect(accepted.json.jobId).toMatch(/^hscj_/u);
    expect(accepted.json.pollPath).toBe(`/api/host-sessions/jobs/${accepted.json.jobId}`);
    expect(accepted.json.deviceOnline).toBe(true);
    expect(accepted.json.bypassedSuperAgent).toBe(true);
    expect(pod.messageCount()).toBe(1);

    // Owner sees queued status without claimToken; other owner gets 404
    const aliceStatus = await invokeRoute(statusHandler, {
      method: 'GET',
      url: `/api/host-sessions/jobs/${accepted.json.jobId}`,
      params: { jobId: accepted.json.jobId },
      auth: aliceAuth,
    });
    expect(aliceStatus.status).toBe(200);
    expect(aliceStatus.json.job.status).toBe('queued');
    expect(aliceStatus.json.job.claimToken).toBeUndefined();

    const bobStatus = await invokeRoute(statusHandler, {
      method: 'GET',
      url: `/api/host-sessions/jobs/${accepted.json.jobId}`,
      params: { jobId: accepted.json.jobId },
      auth: bobAuth,
    });
    expect(bobStatus.status).toBe(404);

    // Late worker claim & completion
    const claimed = await invokeRoute(nextHandler, {
      method: 'GET',
      url: '/api/host-sessions/device/jobs/next?deviceId=dev_slow&wait=1',
      auth: aliceAuth,
    });
    expect(claimed.status).toBe(200);
    expect(claimed.json.job.jobId).toBe(accepted.json.jobId);

    // Wrong claimToken -> 403
    const badToken = await invokeRoute(completeHandler, {
      method: 'POST',
      url: `/api/host-sessions/device/jobs/${accepted.json.jobId}/complete`,
      params: { jobId: accepted.json.jobId },
      auth: aliceAuth,
      body: {
        deviceId: 'dev_slow',
        claimToken: 'wrong-claim-token-value',
        outcome: { ok: true, replyText: 'hijack' },
      },
    });
    expect(badToken.status).toBe(403);
    expect(pod.messageCount()).toBe(1);

    // Correct completion persists turn asynchronously even though HTTP caller already got 202
    const done = await invokeRoute(completeHandler, {
      method: 'POST',
      url: `/api/host-sessions/device/jobs/${accepted.json.jobId}/complete`,
      params: { jobId: accepted.json.jobId },
      auth: aliceAuth,
      body: {
        deviceId: 'dev_slow',
        claimToken: claimed.json.job.claimToken,
        outcome: { ok: true, replyText: 'Late completed answer', newNativeSessionId: 'cc-slow-fork' },
      },
    });
    expect(done.status).toBe(200);
    expect(done.json.job.status).toBe('completed');
    expect(pod.messageCount()).toBe(3);

    const finalStatus = await invokeRoute(statusHandler, {
      method: 'GET',
      url: `/api/host-sessions/jobs/${accepted.json.jobId}`,
      params: { jobId: accepted.json.jobId },
      auth: aliceAuth,
    });
    expect(finalStatus.status).toBe(200);
    expect(finalStatus.json.job.status).toBe('completed');
    expect(finalStatus.json.job.result.replyText).toBe('Late completed answer');
    expect(finalStatus.json.job.result.messagesWritten).toBe(2);

    // Verify forked Thread created with updatedAt = expectedIso while original Thread remains untouched
    const expectedIso = new Date(fixedNow.getTime() + 1).toISOString();
    expect(finalStatus.json.job.result.forkedThreadIri).toBeTruthy();
    expect(finalStatus.json.job.result.forkedThreadIri).not.toBe(accepted.json.threadIri);
    expect(finalStatus.json.job.result.sourceThreadIri).toBe(accepted.json.threadIri);
    expect(
      pod.store.getQuads(
        DataFactory.namedNode(finalStatus.json.job.result.forkedThreadIri),
        DataFactory.namedNode(threadResource.columns.updatedAt.options.predicate!),
        null,
        null,
      )[0]?.object.value,
    ).toBe(expectedIso);
    expect(
      pod.store.getQuads(
        DataFactory.namedNode(accepted.json.threadIri),
        DataFactory.namedNode(threadResource.columns.updatedAt.options.predicate!),
        null,
        null,
      )[0]?.object.value,
    ).toBe('2026-12-26T10:00:00.000Z');
    expect(
      pod.store.getQuads(
        null,
        DataFactory.namedNode(sessionResource.columns.updatedAt.options.predicate!),
        null,
        null,
      )[0]?.object.value,
    ).toBe(sessionUpdatedBefore);

    pod.broker.close();
  });

  it('enforces XpodNode auth, nodeId match, ownedDeviceIds, disconnect abort, and close()', async () => {
    const pod = createInMemorySolidPod();
    const { routes, server } = makeMockServer();
    const nodeAuth: Pick<NodeTokenAuthenticator, 'canAuthenticate' | 'authenticate'> = {
      canAuthenticate: (req) => Boolean(req.headers.authorization?.startsWith('XpodNode ')),
      authenticate: async (req) => {
        const creds = req.headers.authorization!.slice(9);
        const [nodeId, token] = creds.split(':');
        if (token === 'valid-tok') return { success: true, context: { type: 'node', nodeId } };
        return { success: false, error: 'Invalid node token' };
      },
    };
    const ownership: Record<string, string[]> = {
      [ALICE_WEB_ID]: ['dev_alice'],
      [BOB_WEB_ID]: ['dev_bob'],
    };
    registerHostSessionRoutes(server, {
      service: pod.syncService,
      continueService: pod.continueService,
      broker: pod.broker,
      nodeAuth,
      ownedDeviceIds: async (webId) => ownership[webId] ?? [],
    });

    const threadLocalId = await seedRemoteSession(pod.syncService, 'dev_alice', 'cc-alice-1');
    const continueHandler = routes.get('POST /api/host-sessions/:threadId/continue')!;
    const nextHandler = routes.get('GET /api/host-sessions/device/jobs/next')!;
    const completeHandler = routes.get('POST /api/host-sessions/device/jobs/:jobId/complete')!;

    // Mismatched nodeId vs query deviceId -> 403
    const mismatch = await invokeRoute(nextHandler, {
      method: 'GET',
      url: '/api/host-sessions/device/jobs/next?deviceId=dev_alice&wait=0',
      headers: { authorization: 'XpodNode dev_bob:valid-tok' },
    });
    expect(mismatch.status).toBe(403);

    // Enqueue a busy-outcome job for Alice's device
    const accepted = await invokeRoute(continueHandler, {
      method: 'POST',
      url: `/api/host-sessions/${threadLocalId}/continue`,
      params: { threadId: threadLocalId },
      auth: aliceAuth,
      headers: { 'x-xpod-pod-url': POD_URL },
      body: { prompt: 'Wait busy', mode: 'resume', waitMs: 0 },
    });
    expect(accepted.status).toBe(202);

    // Bob's device cannot claim Alice's job even if Alice's deviceId were changed in ownership
    ownership[ALICE_WEB_ID] = [];
    const denied = await invokeRoute(nextHandler, {
      method: 'GET',
      url: '/api/host-sessions/device/jobs/next?deviceId=dev_alice&wait=0',
      headers: { authorization: 'XpodNode dev_alice:valid-tok' },
    });
    expect(denied.status).toBe(200);
    expect(denied.json.job).toBeNull();

    // Restore ownership so dev_alice claims & reports session_busy
    ownership[ALICE_WEB_ID] = ['dev_alice'];
    const claimed = await invokeRoute(nextHandler, {
      method: 'GET',
      url: '/api/host-sessions/device/jobs/next?deviceId=dev_alice&wait=1',
      headers: { authorization: 'XpodNode dev_alice:valid-tok' },
    });
    expect(claimed.status).toBe(200);
    expect(claimed.json.job.jobId).toBe(accepted.json.jobId);

    const busyDone = await invokeRoute(completeHandler, {
      method: 'POST',
      url: `/api/host-sessions/device/jobs/${accepted.json.jobId}/complete`,
      params: { jobId: accepted.json.jobId },
      headers: { authorization: 'XpodNode dev_alice:valid-tok' },
      body: {
        deviceId: 'dev_alice',
        claimToken: claimed.json.job.claimToken,
        outcome: { ok: false, code: 'session_busy', message: 'Active writer detected' },
      },
    });
    expect(busyDone.status).toBe(200);
    expect(busyDone.json.job.status).toBe('busy');

    // Unknown job -> 404
    const missingComplete = await invokeRoute(completeHandler, {
      method: 'POST',
      url: '/api/host-sessions/device/jobs/hscj_missing/complete',
      params: { jobId: 'hscj_missing' },
      headers: { authorization: 'XpodNode dev_alice:valid-tok' },
      body: {
        deviceId: 'dev_alice',
        claimToken: 'abc',
        outcome: { ok: false, code: 'execution_failed', message: 'nope' },
      },
    });
    expect(missingComplete.status).toBe(404);

    // Client disconnect aborts long-poll cleanly
    const disconnectPoll = invokeRoute(nextHandler, {
      method: 'GET',
      url: '/api/host-sessions/device/jobs/next?deviceId=dev_alice&wait=25',
      headers: { authorization: 'XpodNode dev_alice:valid-tok' },
      onCreate: (_req, res) => {
        setTimeout(() => {
          res.emit('close');
        }, 20);
      },
    });
    await disconnectPoll;

    // broker.close() unblocks pending long-polls immediately
    const pendingWait = pod.broker.waitForNextJob({ deviceId: 'dev_close_test', waitMs: 25_000 });
    await new Promise((r) => setTimeout(r, 10));
    pod.broker.close();
    expect(await pendingWait).toBeNull();
  });

  it('returns 409 session_busy and 502 execution_failed inline when worker replies within waitMs', async () => {
    const pod = createInMemorySolidPod();
    const { routes, server } = makeMockServer();
    registerHostSessionRoutes(server, {
      service: pod.syncService,
      continueService: pod.continueService,
      broker: pod.broker,
    });
    const threadLocalId = await seedRemoteSession(pod.syncService, 'dev_err', 'cc-err-1');
    const continueHandler = routes.get('POST /api/host-sessions/:threadId/continue')!;

    // Test busy inline
    const busyWaiter = pod.broker.waitForNextJob({ deviceId: 'dev_err', waitMs: 2_000 });
    const busyContinue = invokeRoute(continueHandler, {
      method: 'POST',
      url: `/api/host-sessions/${threadLocalId}/continue`,
      params: { threadId: threadLocalId },
      auth: aliceAuth,
      headers: { 'x-xpod-pod-url': POD_URL },
      body: { prompt: 'Run busy', waitMs: 2_000 },
    });
    const busyClaim = (await busyWaiter)!;
    await pod.broker.completeJob({
      jobId: busyClaim.jobId,
      claimToken: busyClaim.claimToken,
      deviceId: 'dev_err',
      ownerWebId: ALICE_WEB_ID,
      outcome: {
        ok: false,
        code: 'session_busy',
        message: 'busy now',
        capabilities: { canTakeover: false, canFork: true },
      },
    });
    const busyResp = await busyContinue;
    expect(busyResp.status).toBe(409);
    expect(busyResp.json.error).toBe('session_busy');
    expect(busyResp.json.capabilities).toEqual({ canTakeover: false, canFork: true });

    // Test failed inline
    const failWaiter = pod.broker.waitForNextJob({ deviceId: 'dev_err', waitMs: 2_000 });
    const failContinue = invokeRoute(continueHandler, {
      method: 'POST',
      url: `/api/host-sessions/${threadLocalId}/continue`,
      params: { threadId: threadLocalId },
      auth: aliceAuth,
      headers: { 'x-xpod-pod-url': POD_URL },
      body: { prompt: 'Run fail', waitMs: 2_000 },
    });
    const failClaim = (await failWaiter)!;
    await pod.broker.completeJob({
      jobId: failClaim.jobId,
      claimToken: failClaim.claimToken,
      deviceId: 'dev_err',
      ownerWebId: ALICE_WEB_ID,
      outcome: { ok: false, code: 'execution_failed', message: 'crash with Bearer secret_err_999' },
    });
    const failResp = await failContinue;
    expect(failResp.status).toBe(502);
    expect(failResp.json.error).toBe('execution_failed');
    expect(failResp.json.message).toContain('Bearer [REDACTED]');
    expect(failResp.json.message).not.toContain('secret_err_999');

    pod.broker.close();
  });
});
