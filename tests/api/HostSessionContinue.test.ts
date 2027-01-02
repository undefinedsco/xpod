import { EventEmitter } from 'node:events';
import { describe, expect, it } from 'vitest';
import { DataFactory, Parser, Store, Writer } from 'n3';
import {
  chatResource,
  messageResource,
  sessionResource,
  threadResource,
} from '@undefineds.co/models';
import { QueryEngine } from '@comunica/query-sparql-solid';
import '../../src/runtime/configure-drizzle-solid';
import {
  HOST_SESSION_PROTOCOL_NAMESPACE,
  HostSessionSyncService,
  hostHarnessThreadLocalId,
  parseHostSessionMetadata,
} from '../../src/api/service/HostSessionSyncService';
import { getProtocolMetadata, withProtocolMetadata } from '../../src/api/protocol-metadata';
import {
  HostSessionContinueService,
  type HostSessionContinuationExecutor,
  type HostSessionContinuationRequest,
} from '../../src/api/service/HostSessionContinueService';
import { registerHostSessionRoutes } from '../../src/api/handlers/HostSessionSyncHandler';
import type { ApiServer, RouteHandler } from '../../src/api/ApiServer';

const POD_URL = 'https://pod.example/alice/';
const WEB_ID = 'https://pod.example/alice/profile/card#me';
const RDF_TYPE = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type';
const SIOC_HAS_MEMBER = 'http://rdfs.org/sioc/ns#has_member';

function createInMemorySolidPod(options: { executor?: HostSessionContinuationExecutor; now?: () => Date; missingChatContainer?: boolean } = {}) {
  const store = new Store();
  const engine = new QueryEngine();
  const docs = new Set<string>();
  const fetchCalls: Array<{ method: string; url: string; body: string }> = [];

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
    fetchCalls.push({ method, url, body });

    if (options.missingChatContainer && url.includes('/.data/chat/')) {
      return new Response('Not found', { status: 404 });
    }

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

  const syncService = new HostSessionSyncService({
    podAccess: { getPodFetch: async () => podFetch },
    podBaseUrlResolver: async (_webId, explicit) => explicit ?? POD_URL,
  });
  const continueService = new HostSessionContinueService({
    syncService,
    executor: options.executor,
    now: options.now,
  });

  return { store, syncService, continueService, fetchCalls };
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
  },
): Promise<{ status: number; json: any }> {
  const req = new EventEmitter() as any;
  req.method = options.method;
  req.url = options.url;
  req.headers = options.headers ?? {};
  req.auth = options.auth;
  req.resume = () => undefined;

  let status = 200;
  let output = '';
  const res = {
    get statusCode() { return status; },
    set statusCode(code: number) { status = code; },
    setHeader: () => undefined,
    end: (chunk?: string) => { if (chunk) output += chunk; },
  } as any;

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
  return { status, json: output ? JSON.parse(output) : undefined };
}

describe('POST /api/host-sessions/:threadId/continue', () => {
  const auth = { type: 'solid' as const, webId: WEB_ID, requestedPodUrl: POD_URL };
  const context = { auth, podUrl: POD_URL };

  async function codexFixture(returnedId: string | undefined) {
    const requests: HostSessionContinuationRequest[] = [];
    const pod = createInMemorySolidPod({
      now: () => new Date('2026-12-26T15:00:00.000Z'),
      executor: { continueSession: async (request) => {
        requests.push(request);
        return { replyText: 'Codex fixture reply', newNativeSessionId: returnedId };
      } },
    });
    await pod.syncService.syncBatch(context, {
      hostId: 'fixture-host', deviceId: 'fixture-device',
      sessions: [{
        harnessId: 'codex', harnessName: 'Codex', nativeSessionId: 'codex-original',
        title: 'Original session', status: 'completed', resumable: true,
        createdAt: '2026-12-26T13:00:00.000Z', updatedAt: '2026-12-26T14:00:00.000Z',
        messageCount: 0, messages: [],
      }],
    });
    const { routes, server } = makeMockServer();
    registerHostSessionRoutes(server, { service: pod.syncService, continueService: pod.continueService });
    const handler = routes.get('POST /api/host-sessions/:threadId/continue')!;
    const threadId = hostHarnessThreadLocalId('fixture-device', 'codex', 'codex-original');
    const { db } = await pod.syncService.openPodDb(context);
    await db.init(threadResource);
    const [thread] = await db.select().from(threadResource).execute();
    const threadIri = db.resolveRowIri(threadResource, { id: thread.id, parent: thread.parent });
    const send = (body: Record<string, unknown>) => invokeRoute(handler, {
      method: 'POST', url: `/api/host-sessions/${threadId}/continue`, params: { threadId },
      auth, headers: { 'x-xpod-pod-url': POD_URL }, body: { prompt: 'Fixture follow-up', ...body },
    });
    return { pod, requests, db, thread, threadIri, send };
  }

  it('rejects legacy Codex resume redirection before dispatch, while retaining explicit fork', async () => {
    const fixture = await codexFixture('codex-explicit-fork');
    await fixture.db.updateByIri(threadResource, fixture.threadIri, {
      metadata: withProtocolMetadata(parseHostSessionMetadata(fixture.thread.metadata), HOST_SESSION_PROTOCOL_NAMESPACE, {
        resumedNativeSessionId: 'codex-legacy-other', latestNativeSessionId: 'codex-history-fork',
      }),
    });
    const rejected = await fixture.send({ mode: 'resume' });
    expect(rejected.status).toBe(422);
    expect(rejected.json.error).toBe('session_identity_conflict');
    expect(rejected.json.message).toContain('different resumed session');
    expect(fixture.requests).toHaveLength(0);
    const forked = await fixture.send({ mode: 'fork' });
    expect(forked.status).toBe(200);
    expect(fixture.requests[0]!.nativeSessionId).toBe('codex-original');
    expect(forked.json.newNativeSessionId).toBe('codex-explicit-fork');
    expect(forked.json.messagesWritten).toBe(2);
    expect(forked.json.sourceThreadIri).toBe(fixture.threadIri);
    expect(forked.json.forkedThreadIri).toBeTruthy();
    expect(forked.json.forkedThreadIri).not.toBe(fixture.threadIri);
    expect(forked.json.forkedThreadId).toMatch(/^hs_fork_/u);
    expect(forked.json.threadIri).toBe(forked.json.forkedThreadIri);
    const allThreads = await fixture.db.select().from(threadResource).execute();
    expect(allThreads).toHaveLength(2);
    const originalThread = allThreads.find((t: any) => fixture.db.resolveRowIri(threadResource, { id: t.id, parent: t.parent }) === fixture.threadIri)!;
    const forkedThread = allThreads.find((t: any) => fixture.db.resolveRowIri(threadResource, { id: t.id, parent: t.parent }) === forked.json.forkedThreadIri)!;
    const originalProtocol = getProtocolMetadata(parseHostSessionMetadata(originalThread.metadata), HOST_SESSION_PROTOCOL_NAMESPACE);
    expect(originalProtocol?.nativeSessionId).toBe('codex-original');
    expect(originalProtocol?.resumedNativeSessionId).toBe('codex-legacy-other');
    expect(originalProtocol?.latestNativeSessionId).toBe('codex-history-fork');
    expect(forkedThread.title).toBe('[分支] Original session');
    const forkedProtocol = getProtocolMetadata(parseHostSessionMetadata(forkedThread.metadata), HOST_SESSION_PROTOCOL_NAMESPACE);
    expect(forkedProtocol?.nativeSessionId).toBe('codex-explicit-fork');
    expect(forkedProtocol?.forkedFromThreadIri).toBe(fixture.threadIri);
    expect(forkedProtocol?.forkedFromNativeSessionId).toBe('codex-original');
    expect(forkedProtocol?.resumable).toBe(true);
    expect(forkedProtocol?.canTakeover).toBe(true);
    expect(forkedProtocol?.canFork).toBe(true);
    expect(forkedProtocol?.sessionStatus).toBe('completed');
  });

  it.each(['codex-other', undefined])('does not persist a Codex resume reply with unconfirmed identity (%s)', async (returnedId) => {
    const fixture = await codexFixture(returnedId);
    const writesBefore = fixture.pod.fetchCalls.filter((call) => call.method !== 'GET').length;
    const result = await fixture.send({ mode: 'resume' });
    expect(result.status).toBe(502);
    expect(result.json.error).toContain('did not confirm the original session identity');
    expect(fixture.requests[0]!.nativeSessionId).toBe('codex-original');
    expect(fixture.pod.fetchCalls.filter((call) => call.method !== 'GET')).toHaveLength(writesBefore);
    const [thread] = await fixture.db.select().from(threadResource).execute();
    expect(getProtocolMetadata(parseHostSessionMetadata(thread.metadata), HOST_SESSION_PROTOCOL_NAMESPACE)?.resumedNativeSessionId).toBeUndefined();
  });

  it('persists an exact Codex resume and ignores latestNativeSessionId left by explicit fork', async () => {
    const fixture = await codexFixture('codex-original');
    await fixture.db.updateByIri(threadResource, fixture.threadIri, {
      metadata: withProtocolMetadata(parseHostSessionMetadata(fixture.thread.metadata), HOST_SESSION_PROTOCOL_NAMESPACE, {
        latestNativeSessionId: 'codex-history-fork',
      }),
    });
    const result = await fixture.send({ mode: 'resume' });
    expect(result.status).toBe(200);
    expect(result.json.messagesWritten).toBe(2);
    expect(result.json.threadIri).toBe(fixture.threadIri);
    expect(fixture.requests[0]!.nativeSessionId).toBe('codex-original');
    expect(result.json.newNativeSessionId).toBe('codex-original');
  });

  it('requires exact Codex identity for precomputed CLI replies too', async () => {
    const fixture = await codexFixture('codex-original');
    const result = await fixture.send({ mode: 'resume', replyText: 'Precomputed reply', newNativeSessionId: 'codex-other' });
    expect(result.status).toBe(502);
    expect(fixture.requests).toHaveLength(0);
    expect(fixture.pod.fetchCalls.filter((call) => call.method === 'PATCH' && call.body.includes('Precomputed reply'))).toHaveLength(0);
  });

  it('does not substitute a caller-provided ID for missing executor identity', async () => {
    const fixture = await codexFixture(undefined);
    const result = await fixture.send({ mode: 'resume', newNativeSessionId: 'codex-original' });
    expect(result.status).toBe(502);
    expect(result.json.error).toContain('did not confirm the original session identity');
  });

  it('rejects unauthenticated requests with 401 and unknown threadId with 404', async () => {
    const pod = createInMemorySolidPod();
    const { routes, server } = makeMockServer();
    registerHostSessionRoutes(server, { service: pod.syncService, continueService: pod.continueService });
    const handler = routes.get('POST /api/host-sessions/:threadId/continue')!;

    const unauth = await invokeRoute(handler, {
      method: 'POST',
      url: '/api/host-sessions/hs_missing/continue',
      params: { threadId: 'hs_missing' },
      body: { prompt: 'hello' },
    });
    expect(unauth.status).toBe(401);

    const missing = await invokeRoute(handler, {
      method: 'POST',
      url: '/api/host-sessions/hs_missing/continue',
      params: { threadId: 'hs_missing' },
      auth,
      headers: { 'x-xpod-pod-url': POD_URL },
      body: { prompt: 'hello' },
    });
    expect(missing.status).toBe(404);
    expect(missing.json.error).toBe('session_not_found');
  });

  it('blocks resume on active thread with 409 session_busy and allows fork with Pod-context handoff', async () => {
    const fixedNow = new Date('2026-12-26T10:00:00.000Z');
    const capturedExec: HostSessionContinuationRequest[] = [];
    const pod = createInMemorySolidPod({
      now: () => fixedNow,
      executor: {
        continueSession: async (req) => {
          capturedExec.push(req);
          return {
            replyText: 'Forked answer with Bearer hidden_token_xyz',
            model: 'claude-sonnet-4-5',
            newNativeSessionId: 'cc-fork-2',
          };
        },
      },
    });
    const { routes, server } = makeMockServer();
    registerHostSessionRoutes(server, { service: pod.syncService, continueService: pod.continueService });
    const handler = routes.get('POST /api/host-sessions/:threadId/continue')!;

    await pod.syncService.syncBatch(context, {
      hostId: 'host_dev',
      hostName: 'Dev Box',
      deviceId: 'dev_01',
      syncedAt: '2026-12-26T09:59:55.000Z',
      sessions: [
        {
          harnessId: 'pi',
          harnessName: 'Pi',
          nativeSessionId: 'cc-active-1',
          title: 'Active task',
          status: 'active',
          resumable: true,
          executorId: 'claude-acp',
          createdAt: '2026-12-26T09:50:00.000Z',
          updatedAt: '2026-12-26T09:59:55.000Z',
          messageCount: 1,
          messages: [
            {
              key: 'm1',
              role: 'user',
              content: 'Prior context with sk-proj-1234567890abcdef1234',
              createdAt: '2026-12-26T09:50:00.000Z',
            },
          ],
        },
      ],
    });
    const threadLocalId = hostHarnessThreadLocalId('dev_01', 'pi', 'cc-active-1');
    const { db: inspectDb } = await pod.syncService.openPodDb(context);
    await inspectDb.init(threadResource);
    const [seededThread] = await inspectDb.select().from(threadResource).execute();
    const sourceThreadIri = inspectDb.resolveRowIri(threadResource, { id: seededThread.id, parent: seededThread.parent });
    const sourceThreadUpdatedBefore = pod.store.getQuads(
      DataFactory.namedNode(sourceThreadIri),
      DataFactory.namedNode(threadResource.columns.updatedAt.options.predicate!),
      null,
      null,
    )[0]?.object.value;
    const sessionIriBefore = pod.store.getQuads(
      null,
      DataFactory.namedNode(RDF_TYPE),
      DataFactory.namedNode(sessionResource.config.type),
      null,
    )[0]!.subject.value;
    const sessionUpdatedBefore = pod.store.getQuads(
      DataFactory.namedNode(sessionIriBefore),
      DataFactory.namedNode(sessionResource.columns.updatedAt.options.predicate!),
      null,
      null,
    )[0]?.object.value;

    // resume blocked with 409 session_busy including capabilities
    const busy = await invokeRoute(handler, {
      method: 'POST',
      url: `/api/host-sessions/${threadLocalId}/continue`,
      params: { threadId: threadLocalId },
      auth,
      headers: { 'x-xpod-pod-url': POD_URL },
      body: { prompt: 'Keep going', mode: 'resume' },
    });
    expect(busy.status).toBe(409);
    expect(busy.json.error).toBe('session_busy');
    expect(busy.json.sessionStatus).toBe('active');
    expect(busy.json.suggestion).toBe('fork_or_wait');
    expect(busy.json.capabilities).toEqual({ canTakeover: true, canFork: true });
    expect(capturedExec).toHaveLength(0);

    // fork bypasses busy guard, passes redacted handoff context, creates a NEW forked Thread leaving original untouched
    const forked = await invokeRoute(handler, {
      method: 'POST',
      url: `/api/host-sessions/${threadLocalId}/continue`,
      params: { threadId: threadLocalId },
      auth,
      headers: { 'x-xpod-pod-url': POD_URL },
      body: { prompt: 'Fork with ghp_1234567890abcdefghij123456', mode: 'fork', messageKeyPrefix: 'turn-1' },
    });
    expect(forked.status).toBe(200);
    expect(forked.json.status).toBe('continued');
    expect(forked.json.mode).toBe('fork');
    expect(forked.json.bypassedSuperAgent).toBe(true);
    expect(forked.json.replyText).toBe('Forked answer with Bearer [REDACTED]');
    expect(forked.json.messagesWritten).toBe(2);
    expect(forked.json.messageCount).toBe(2);
    expect(forked.json.sourceThreadId).toBe(threadLocalId);
    expect(forked.json.sourceThreadIri).toBe(sourceThreadIri);
    expect(forked.json.forkedThreadId).toMatch(/^hs_fork_/u);
    expect(forked.json.forkedThreadIri).toBeTruthy();
    expect(forked.json.forkedThreadIri).not.toBe(sourceThreadIri);
    expect(forked.json.threadId).toBe(forked.json.forkedThreadId);
    expect(forked.json.threadIri).toBe(forked.json.forkedThreadIri);
    expect(forked.json.sessionStatus).toBe('completed');

    expect(capturedExec).toHaveLength(1);
    expect(capturedExec[0]!.handoffContext).toContain('Prior context with [REDACTED]');
    expect(capturedExec[0]!.handoffContext).not.toContain('sk-proj-1234567890abcdef1234');

    // Verify 3 total Messages (1 untouched on original thread + 2 on NEW forked thread)
    expect(pod.store.getQuads(null, DataFactory.namedNode(RDF_TYPE), DataFactory.namedNode(messageResource.config.type), null)).toHaveLength(3);
    expect(
      pod.store.getQuads(
        DataFactory.namedNode(sourceThreadIri),
        DataFactory.namedNode(SIOC_HAS_MEMBER),
        null,
        null,
      ),
    ).toHaveLength(1);
    expect(
      pod.store.getQuads(
        DataFactory.namedNode(forked.json.forkedThreadIri),
        DataFactory.namedNode(SIOC_HAS_MEMBER),
        null,
        null,
      ),
    ).toHaveLength(2);

    // Verify server-side redaction on persisted user & assistant message content
    const contentPred = DataFactory.namedNode(messageResource.columns.content.options.predicate!);
    const persistedTexts = pod.store.getQuads(null, contentPred, null, null).map((q) => q.object.value);
    expect(persistedTexts.some((t) => t === 'Fork with [REDACTED]')).toBe(true);
    expect(persistedTexts.some((t) => t === 'Forked answer with Bearer [REDACTED]')).toBe(true);
    expect(persistedTexts.some((t) => t.includes('ghp_1234567890abcdefghij123456'))).toBe(false);
    expect(persistedTexts.some((t) => t.includes('hidden_token_xyz'))).toBe(false);

    // Verify Chat.lastMessagePreview updated
    const chatPreview = pod.store.getQuads(
      DataFactory.namedNode(forked.json.chatIri),
      DataFactory.namedNode(chatResource.columns.lastMessagePreview.options.predicate!),
      null,
      null,
    )[0]?.object.value;
    expect(chatPreview).toBe('Forked answer with Bearer [REDACTED]');

    // Verify forked Thread updatedAt is replyTime while original Thread & Session remain untouched
    const expectedReplyIso = new Date(fixedNow.getTime() + 1).toISOString();
    const forkedUpdated = pod.store.getQuads(
      DataFactory.namedNode(forked.json.forkedThreadIri),
      DataFactory.namedNode(threadResource.columns.updatedAt.options.predicate!),
      null,
      null,
    )[0]?.object.value;
    expect(forkedUpdated).toBe(expectedReplyIso);

    const sourceThreadUpdatedAfter = pod.store.getQuads(
      DataFactory.namedNode(sourceThreadIri),
      DataFactory.namedNode(threadResource.columns.updatedAt.options.predicate!),
      null,
      null,
    )[0]?.object.value;
    expect(sourceThreadUpdatedAfter).toBe(sourceThreadUpdatedBefore);

    const sessionUpdatedAfter = pod.store.getQuads(
      DataFactory.namedNode(sessionIriBefore),
      DataFactory.namedNode(sessionResource.columns.updatedAt.options.predicate!),
      null,
      null,
    )[0]?.object.value;
    expect(sessionUpdatedAfter).toBe(sessionUpdatedBefore);

    // Replaying same messageKeyPrefix hits the same deterministic forked thread and writes zero duplicate messages
    const replay = await invokeRoute(handler, {
      method: 'POST',
      url: `/api/host-sessions/${threadLocalId}/continue`,
      params: { threadId: threadLocalId },
      auth,
      headers: { 'x-xpod-pod-url': POD_URL },
      body: {
        prompt: 'Fork with ghp_1234567890abcdefghij123456',
        mode: 'fork',
        replyText: 'Forked answer with Bearer hidden_token_xyz',
        messageKeyPrefix: 'turn-1',
      },
    });
    expect(replay.status).toBe(200);
    expect(replay.json.forkedThreadIri).toBe(forked.json.forkedThreadIri);
    expect(replay.json.messagesWritten).toBe(0);
    expect(pod.store.getQuads(null, DataFactory.namedNode(RDF_TYPE), DataFactory.namedNode(messageResource.config.type), null)).toHaveLength(3);
  });

  it('allows takeover through busy guard and rejects takeover with 400 when canTakeover is false', async () => {
    const fixedNow = new Date('2026-12-26T10:00:00.000Z');
    const capturedExec: HostSessionContinuationRequest[] = [];
    const pod = createInMemorySolidPod({
      now: () => fixedNow,
      executor: {
        continueSession: async (req) => {
          capturedExec.push(req);
          return {
            replyText: 'Taken over cleanly',
            newNativeSessionId: req.nativeSessionId,
          };
        },
      },
    });
    const { routes, server } = makeMockServer();
    registerHostSessionRoutes(server, { service: pod.syncService, continueService: pod.continueService });
    const handler = routes.get('POST /api/host-sessions/:threadId/continue')!;

    await pod.syncService.syncBatch(context, {
      hostId: 'host_takeover',
      hostName: 'Takeover Box',
      deviceId: 'dev_takeover',
      syncedAt: '2026-12-26T09:59:55.000Z',
      sessions: [
        {
          harnessId: 'claude-code',
          harnessName: 'Claude Code',
          nativeSessionId: 'cc-takeover-1',
          title: 'Active CLI session',
          status: 'active',
          resumable: true,
          canTakeover: true,
          canFork: true,
          createdAt: '2026-12-26T09:50:00.000Z',
          updatedAt: '2026-12-26T09:59:55.000Z',
          messageCount: 1,
          messages: [{ key: 'm1', role: 'user', content: 'In progress', createdAt: '2026-12-26T09:50:00.000Z' }],
        },
        {
          harnessId: 'antigravity',
          harnessName: 'Antigravity',
          nativeSessionId: 'agy-app-locked',
          title: 'Desktop App session',
          status: 'active',
          resumable: false,
          canTakeover: false,
          canFork: true,
          sourcePath: '/Users/alice/.gemini/antigravity/brain/agy-app-locked/.system_generated/logs/transcript.jsonl',
          createdAt: '2026-12-26T09:50:00.000Z',
          updatedAt: '2026-12-26T09:59:55.000Z',
          messageCount: 1,
          messages: [{ key: 'm1', role: 'user', content: 'App chat', createdAt: '2026-12-26T09:50:00.000Z' }],
        },
      ],
    });

    const cliThreadId = hostHarnessThreadLocalId('dev_takeover', 'claude-code', 'cc-takeover-1');
    const appThreadId = hostHarnessThreadLocalId('dev_takeover', 'antigravity', 'agy-app-locked');

    const rejected = await invokeRoute(handler, {
      method: 'POST',
      url: `/api/host-sessions/${appThreadId}/continue`,
      params: { threadId: appThreadId },
      auth,
      headers: { 'x-xpod-pod-url': POD_URL },
      body: { prompt: 'Take over app', mode: 'takeover' },
    });
    expect(rejected.status).toBe(400);
    expect(rejected.json.error).toBe('takeover_unsupported');
    expect(rejected.json.capabilities).toEqual({ canTakeover: false, canFork: true, canMigrate: true, canContinueWhileActive: false });
    expect(capturedExec).toHaveLength(0);

    const takenOver = await invokeRoute(handler, {
      method: 'POST',
      url: `/api/host-sessions/${cliThreadId}/continue`,
      params: { threadId: cliThreadId },
      auth,
      headers: { 'x-xpod-pod-url': POD_URL },
      body: { prompt: 'Take over CLI', mode: 'takeover' },
    });
    expect(takenOver.status).toBe(200);
    expect(takenOver.json.mode).toBe('takeover');
    expect(takenOver.json.replyText).toBe('Taken over cleanly');
    expect(capturedExec).toHaveLength(1);
    expect(capturedExec[0]!.mode).toBe('takeover');
  });

  it('returns 202 pending_handoff when no local executor is wired for a remote/offline device', async () => {
    const fixedNow = new Date('2026-12-26T12:00:00.000Z');
    const pod = createInMemorySolidPod({ now: () => fixedNow });
    const { routes, server } = makeMockServer();
    registerHostSessionRoutes(server, { service: pod.syncService, continueService: pod.continueService });
    const handler = routes.get('POST /api/host-sessions/:threadId/continue')!;

    await pod.syncService.syncBatch(context, {
      hostId: 'host_remote',
      hostName: 'Remote Linux',
      deviceId: 'dev_remote',
      syncedAt: '2026-12-26T10:00:00.000Z',
      sessions: [
        {
          harnessId: 'codex',
          harnessName: 'Codex',
          nativeSessionId: 'cx-remote-1',
          title: 'Idle session',
          status: 'waiting_input',
          resumable: true,
          executorId: 'codex-acp',
          updatedAt: '2026-12-26T10:00:00.000Z',
          messageCount: 1,
          messages: [
            { key: 'u1', role: 'user', content: 'Context from remote box', createdAt: '2026-12-26T10:00:00.000Z' },
          ],
        },
      ],
    });
    const threadLocalId = hostHarnessThreadLocalId('dev_remote', 'codex', 'cx-remote-1');

    const pending = await invokeRoute(handler, {
      method: 'POST',
      url: `/api/host-sessions/${threadLocalId}/continue`,
      params: { threadId: threadLocalId },
      auth,
      headers: { 'x-xpod-pod-url': POD_URL },
      body: { prompt: 'Run next check', mode: 'resume' },
    });
    expect(pending.status).toBe(202);
    expect(pending.json.status).toBe('pending_handoff');
    expect(pending.json.mode).toBe('resume');
    expect(pending.json.targetDeviceId).toBe('dev_remote');
    expect(pending.json.executorId).toBe('codex-acp');
    expect(pending.json.nativeSessionId).toBe('cx-remote-1');
    expect(pending.json.handoffContext).toContain('Context from remote box');
    expect(pending.json.bypassedSuperAgent).toBe(true);
    // No fake reply persisted
    expect(pod.store.getQuads(null, DataFactory.namedNode(RDF_TYPE), DataFactory.namedNode(messageResource.config.type), null)).toHaveLength(1);
  });

  it('advances resume target and clears stale Desktop App sourcePath after resume pod-handoff', async () => {
    let clockMs = Date.parse('2026-12-26T14:00:00.000Z');
    const capturedExec: HostSessionContinuationRequest[] = [];
    const pod = createInMemorySolidPod({
      now: () => new Date(clockMs),
      executor: {
        continueSession: async (req) => {
          capturedExec.push(req);
          if (capturedExec.length === 1) {
            return {
              replyText: 'Handed off to CLI session',
              newNativeSessionId: 'agy-cli-new-2',
              model: 'gemini-2.5-pro',
            };
          }
          if (capturedExec.length === 2) {
            return {
              replyText: 'Resumed CLI session turn 2',
              newNativeSessionId: 'agy-cli-new-2',
              model: 'gemini-2.5-pro',
            };
          }
          return {
            replyText: 'Forked branch reply',
            newNativeSessionId: 'agy-cli-fork-3',
            model: 'gemini-2.5-pro',
          };
        },
      },
    });
    const { routes, server } = makeMockServer();
    registerHostSessionRoutes(server, { service: pod.syncService, continueService: pod.continueService });
    const handler = routes.get('POST /api/host-sessions/:threadId/continue')!;

    const appSourcePath = '/Users/alice/.gemini/antigravity/brain/agy-app-1/.system_generated/logs/transcript.jsonl';
    await pod.syncService.syncBatch(context, {
      hostId: 'host_mac',
      hostName: 'Alice Mac',
      deviceId: 'dev_mac',
      syncedAt: '2026-12-26T13:50:00.000Z',
      sessions: [
        {
          harnessId: 'antigravity',
          harnessName: 'Antigravity',
          nativeSessionId: 'agy-app-1',
          title: 'Desktop App chat',
          status: 'waiting_input',
          resumable: true,
          executorId: 'agy-acp',
          sourcePath: appSourcePath,
          createdAt: '2026-12-26T13:40:00.000Z',
          updatedAt: '2026-12-26T13:50:00.000Z',
          messageCount: 1,
          messages: [
            { key: 'm1', role: 'user', content: 'Remember marker ALPHA', createdAt: '2026-12-26T13:40:00.000Z' },
          ],
        },
      ],
    });
    const threadLocalId = hostHarnessThreadLocalId('dev_mac', 'antigravity', 'agy-app-1');

    // Turn 1: resume on App-only session triggers pod-handoff -> returns agy-cli-new-2
    const turn1 = await invokeRoute(handler, {
      method: 'POST',
      url: `/api/host-sessions/${threadLocalId}/continue`,
      params: { threadId: threadLocalId },
      auth,
      headers: { 'x-xpod-pod-url': POD_URL },
      body: { prompt: 'First follow-up', mode: 'resume', messageKeyPrefix: 't1' },
    });
    expect(turn1.status).toBe(200);
    expect(capturedExec[0]!.nativeSessionId).toBe('agy-app-1');
    expect(capturedExec[0]!.sourcePath).toBe(appSourcePath);
    expect(turn1.json.newNativeSessionId).toBe('agy-cli-new-2');

    // Persisted thread metadata should retain canonical nativeSessionId, record resumedNativeSessionId, and drop stale sourcePath
    const readThreadProtocol = async () => {
      const { db } = await pod.syncService.openPodDb(context);
      await db.init(threadResource);
      const rows: any[] = await db.select().from(threadResource).execute();
      const row = rows.find((r) => String(r.id).includes(threadLocalId) || db.resolveRowIri(threadResource, { id: r.id, parent: r.parent }) === turn1.json.threadIri);
      return getProtocolMetadata(parseHostSessionMetadata(row?.metadata), HOST_SESSION_PROTOCOL_NAMESPACE);
    };
    const ns1 = await readThreadProtocol();
    expect(ns1?.nativeSessionId).toBe('agy-app-1');
    expect(ns1?.resumedNativeSessionId).toBe('agy-cli-new-2');
    expect(ns1?.latestNativeSessionId).toBe('agy-cli-new-2');
    expect(ns1?.sourcePath).toBeUndefined();

    // Turn 2: subsequent resume routes directly to agy-cli-new-2 with no stale Desktop App sourcePath
    clockMs += 60_000;
    const turn2 = await invokeRoute(handler, {
      method: 'POST',
      url: `/api/host-sessions/${threadLocalId}/continue`,
      params: { threadId: threadLocalId },
      auth,
      headers: { 'x-xpod-pod-url': POD_URL },
      body: { prompt: 'Second follow-up', mode: 'resume', messageKeyPrefix: 't2' },
    });
    expect(turn2.status).toBe(200);
    expect(capturedExec[1]!.nativeSessionId).toBe('agy-cli-new-2');
    expect(capturedExec[1]!.sourcePath).toBeUndefined();
    expect(turn2.json.sessionIri).toBe(turn1.json.sessionIri);
    expect(turn2.json.messageCount).toBe(5);

    // Turn 3: fork creates a new forked Thread without mutating the original thread's native pointers
    clockMs += 60_000;
    const turn3 = await invokeRoute(handler, {
      method: 'POST',
      url: `/api/host-sessions/${threadLocalId}/continue`,
      params: { threadId: threadLocalId },
      auth,
      headers: { 'x-xpod-pod-url': POD_URL },
      body: { prompt: 'Fork branch', mode: 'fork', messageKeyPrefix: 't3' },
    });
    expect(turn3.status).toBe(200);
    expect(turn3.json.forkedThreadIri).toBeTruthy();
    expect(turn3.json.forkedThreadIri).not.toBe(turn1.json.threadIri);
    const ns3 = await readThreadProtocol();
    expect(ns3?.latestNativeSessionId).toBe('agy-cli-new-2');
    expect(ns3?.resumedNativeSessionId).toBe('agy-cli-new-2');
    const { db: forkDb } = await pod.syncService.openPodDb(context);
    await forkDb.init(threadResource);
    const forkRows: any[] = await forkDb.select().from(threadResource).execute();
    const forkRow = forkRows.find((r) => forkDb.resolveRowIri(threadResource, { id: r.id, parent: r.parent }) === turn3.json.forkedThreadIri);
    const forkProtocol = getProtocolMetadata(parseHostSessionMetadata(forkRow?.metadata), HOST_SESSION_PROTOCOL_NAMESPACE);
    expect(forkProtocol?.nativeSessionId).toBe('agy-cli-fork-3');
    expect(forkProtocol?.forkedFromThreadIri).toBe(turn1.json.threadIri);
    expect(forkProtocol?.forkedFromNativeSessionId).toBe('agy-app-1');
  });

  it('scopes thread & handoff message queries without crawling /.data/ or decoy containers and handles direct IRIs & 404 chat container', async () => {
    const missingPod = createInMemorySolidPod({ missingChatContainer: true });
    const missingResult = await missingPod.continueService.continueSession(context, 'hs_missing', { prompt: 'hello' });
    expect(missingResult.statusCode).toBe(404);
    expect(missingResult.payload.error).toBe('session_not_found');
    expect(missingPod.fetchCalls.some((c) => c.url.endsWith('/.data/') || c.url.includes('/.data/decoy/'))).toBe(false);

    const fixedNow = new Date('2026-12-26T15:00:00.000Z');
    const capturedExec: HostSessionContinuationRequest[] = [];
    const pod = createInMemorySolidPod({
      now: () => fixedNow,
      executor: {
        continueSession: async (req) => {
          capturedExec.push(req);
          return { replyText: 'Scoped reply' };
        },
      },
    });
    const synced = await pod.syncService.syncBatch(context, {
      hostId: 'host_scope',
      hostName: 'Scope Box',
      deviceId: 'dev_scope',
      syncedAt: '2026-12-26T14:50:00.000Z',
      sessions: [
        {
          harnessId: 'codex',
          harnessName: 'Codex',
          nativeSessionId: 'cx-scope-1',
          title: 'Scoped test',
          status: 'waiting_input',
          resumable: true,
          updatedAt: '2026-12-26T14:50:00.000Z',
          messageCount: 1,
          messages: [
            { key: 'm1', role: 'user', content: 'Handoff marker OMEGA', createdAt: '2026-12-26T14:50:00.000Z' },
          ],
        },
      ],
    });
    const threadIri = synced.items[0]!.threadIri;
    const chatIri = synced.items[0]!.chatIri;

    pod.fetchCalls.length = 0;
    const directRes = await pod.continueService.continueSession(context, threadIri, {
      prompt: 'Direct IRI follow-up',
      mode: 'fork',
      messageKeyPrefix: 'direct-1',
    });
    expect(directRes.statusCode).toBe(200);
    expect(capturedExec[0]?.handoffContext).toContain('Handoff marker OMEGA');
    expect(pod.fetchCalls.some((c) => c.url.endsWith('/.data/') || c.url.includes('/.data/decoy/'))).toBe(false);

    // Every SPARQL query against /.data/-/sparql must carry a scoped FILTER
    const dataSparqlQueries = pod.fetchCalls
      .filter((c) => c.url.includes('/.data/-/sparql'))
      .map((c) => decodeURIComponent(c.url.replace(/\+/g, ' ')));
    expect(dataSparqlQueries.length).toBeGreaterThanOrEqual(1);
    for (const q of dataSparqlQueries) {
      expect(q).toContain('FILTER');
      expect(q).toContain(chatIri);
      if (q.includes('meeting#Message')) {
        expect(q).toContain(threadIri);
      }
    }
  });

  it('forwards active resume when canContinueWhileActive is true and returns 200 delivery=queued without persisting a fake reply', async () => {
    const fixedNow = new Date('2026-12-30T10:00:00.000Z');
    const capturedExec: HostSessionContinuationRequest[] = [];
    const pod = createInMemorySolidPod({
      now: () => fixedNow,
      executor: {
        continueSession: async (req) => {
          capturedExec.push(req);
          return {
            replyText: '',
            newNativeSessionId: req.nativeSessionId,
            queued: true,
            queuedMessageId: 'msg-pod-queued-1',
          };
        },
      },
    });
    const { routes, server } = makeMockServer();
    registerHostSessionRoutes(server, { service: pod.syncService, continueService: pod.continueService });
    const handler = routes.get('POST /api/host-sessions/:threadId/continue')!;

    await pod.syncService.syncBatch(context, {
      hostId: 'host_codex',
      deviceId: 'dev_codex',
      syncedAt: '2026-12-30T09:59:58.000Z',
      sessions: [
        {
          harnessId: 'codex',
          harnessName: 'Codex',
          nativeSessionId: 'cx-active-svc-1',
          title: 'Active Codex thread',
          status: 'active',
          resumable: true,
          canContinueWhileActive: true,
          createdAt: '2026-12-30T09:50:00.000Z',
          updatedAt: '2026-12-30T09:59:58.000Z',
          messageCount: 1,
          messages: [{ key: 'm1', role: 'user', content: 'Initial', createdAt: '2026-12-30T09:50:00.000Z' }],
        },
      ],
    });
    const threadLocalId = hostHarnessThreadLocalId('dev_codex', 'codex', 'cx-active-svc-1');

    const res = await invokeRoute(handler, {
      method: 'POST',
      url: `/api/host-sessions/${threadLocalId}/continue`,
      params: { threadId: threadLocalId },
      auth,
      headers: { 'x-xpod-pod-url': POD_URL },
      body: { prompt: 'Queued turn', mode: 'resume' },
    });
    expect(res.status).toBe(200);
    expect(res.json.ok).toBe(true);
    expect(res.json.delivery).toBe('queued');
    expect(res.json.queued).toBe(true);
    expect(res.json.queuedMessageId).toBe('msg-pod-queued-1');
    expect(res.json.replyText).toBe('');
    expect(res.json.sessionKey).toBe(threadLocalId);
    expect(res.json.nativeSessionId).toBe('cx-active-svc-1');
    expect(res.json.mode).toBe('resume');
    expect(capturedExec).toHaveLength(1);
    // No fake assistant "(no output)" turn persisted
    expect(pod.store.getQuads(null, DataFactory.namedNode(RDF_TYPE), DataFactory.namedNode(messageResource.config.type), null)).toHaveLength(1);
  });

  it('forwards migrated=true from HostSessionContinueService executor responses', async () => {
    const fixedNow = new Date('2027-01-02T17:40:00.000Z');
    const pod = createInMemorySolidPod({
      now: () => fixedNow,
      executor: {
        continueSession: async (req) => ({
          replyText: 'Migrated via service',
          newNativeSessionId: req.nativeSessionId,
          migrated: true,
        }),
      },
    });
    const { routes, server } = makeMockServer();
    registerHostSessionRoutes(server, { service: pod.syncService, continueService: pod.continueService });
    const handler = routes.get('POST /api/host-sessions/:threadId/continue')!;

    await pod.syncService.syncBatch(context, {
      hostId: 'host_agy',
      deviceId: 'dev_agy',
      syncedAt: '2027-01-02T17:39:00.000Z',
      sessions: [
        {
          harnessId: 'antigravity',
          harnessName: 'Antigravity',
          nativeSessionId: 'agy-app-svc-1',
          title: 'App session',
          status: 'completed',
          resumable: false,
          canTakeover: false,
          canFork: true,
          canMigrate: true,
          sourcePath: '/Users/alice/.gemini/antigravity/brain/agy-app-svc-1/.system_generated/logs/transcript.jsonl',
          createdAt: '2027-01-02T17:00:00.000Z',
          updatedAt: '2027-01-02T17:39:00.000Z',
          messageCount: 1,
          messages: [{ key: 'm1', role: 'user', content: 'Hello app', createdAt: '2027-01-02T17:00:00.000Z' }],
        },
      ],
    });
    const threadLocalId = hostHarnessThreadLocalId('dev_agy', 'antigravity', 'agy-app-svc-1');

    const res = await invokeRoute(handler, {
      method: 'POST',
      url: `/api/host-sessions/${threadLocalId}/continue`,
      params: { threadId: threadLocalId },
      auth,
      headers: { 'x-xpod-pod-url': POD_URL },
      body: { prompt: 'Promote', mode: 'fork', messageKeyPrefix: 'mig1' },
    });
    expect(res.status).toBe(200);
    expect(res.json.migrated).toBe(true);
    expect(res.json.replyText).toBe('Migrated via service');
  });
});
