import { describe, expect, it } from 'vitest';
import { DataFactory, Parser, Store, Writer } from 'n3';
import {
  ContactClass,
  ContactType,
  agentResource,
  chatResource,
  contactResource,
  messageResource,
  sessionResource,
  threadResource,
} from '@undefineds.co/models';
import { QueryEngine } from '@comunica/query-sparql-solid';
import '../../src/runtime/configure-drizzle-solid';
import {
  HOST_SESSION_MAX_BATCH,
  HOST_SESSION_MAX_MESSAGES,
  HostSessionSyncService,
  formatThreadTitleWithHost,
  hostHarnessAgentLocalId,
  hostHarnessChatLocalId,
  hostHarnessContactLocalId,
  hostHarnessMessageLocalId,
  hostHarnessSessionLocalId,
  hostHarnessThreadLocalId,
  mergeHarnessDevices,
  redactHostSessionSecrets,
  validateAndSanitizeBatch,
} from '../../src/api/service/HostSessionSyncService';
import { registerHostSessionRoutes } from '../../src/api/handlers/HostSessionSyncHandler';
import {
  HostSessionDataPlane,
  HostTransportRouter,
  InMemoryHostSessionCatalogStore,
} from '../../src/api/service/host-sessions';
import type { ApiServer, RouteHandler } from '../../src/api/ApiServer';
import { EventEmitter } from 'node:events';

const POD_URL = 'https://pod.example/alice/';
const WEB_ID = 'https://pod.example/alice/profile/card#me';
const RDF_TYPE = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type';
const WF_PARTICIPANT = 'http://www.w3.org/2005/01/wf/flow-1.0#participant';
const SIOC_HAS_PARENT = 'http://rdfs.org/sioc/ns#has_parent';
const SIOC_HAS_MEMBER = 'http://rdfs.org/sioc/ns#has_member';

function createInMemorySolidPod(options: { missingChatContainer?: boolean } = {}) {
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
    // Record touched graphs so subsequent GET/HEAD sees them.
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
      if (docUrl.endsWith('/.data/')) {
        return new Response(
          method === 'HEAD' ? '' : `@prefix ldp: <http://www.w3.org/ns/ldp#> .\n<${docUrl}> a ldp:BasicContainer ; ldp:contains <${docUrl}decoy/>, <${docUrl}chat/> .\n`,
          { status: 200, headers: { 'content-type': 'text/turtle', 'wac-allow': 'user="read write append control"' } },
        );
      }
      if (docUrl.endsWith('/.data/decoy/')) {
        return new Response(
          method === 'HEAD' ? '' : `@prefix ldp: <http://www.w3.org/ns/ldp#> .\n<${docUrl}> a ldp:BasicContainer ; ldp:contains <${docUrl}huge.ttl> .\n`,
          { status: 200, headers: { 'content-type': 'text/turtle' } },
        );
      }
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

  const service = new HostSessionSyncService({
    podAccess: {
      getPodFetch: async () => podFetch,
    },
    podBaseUrlResolver: async (_webId, explicit) => explicit ?? POD_URL,
  });

  return { store, service, podFetch, fetchCalls };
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
  options: { method: string; url: string; body?: unknown; auth?: unknown; headers?: Record<string, string> },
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

  const done = handler(req, res, {});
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

describe('HostSessionSyncService validation & redaction', () => {
  it('redacts secrets server-side and enforces batch/message/char bounds', () => {
    expect(redactHostSessionSecrets('Bearer secret_token_12345 sk-proj-1234567890abcdef')).toBe('Bearer [REDACTED] [REDACTED]');

    const sanitized = validateAndSanitizeBatch({
      hostId: 'host_abc',
      hostName: 'Dev Mac',
      sessions: [
        {
          harnessId: 'claude-code',
          harnessName: 'Claude Code',
          nativeSessionId: 'cc-1',
          title: 'Token Bearer super_secret_token_999',
          messages: [
            {
              key: 'm1',
              role: 'user',
              content: `key=ghp_1234567890abcdefghij123456 ${'x'.repeat(5000)}`,
              createdAt: '2026-12-26T05:00:00Z',
            },
          ],
        },
      ],
    });
    expect(sanitized.sessions[0]?.title).toContain('Bearer [REDACTED]');
    expect(sanitized.sessions[0]?.messages[0]?.content).not.toContain('ghp_1234567890abcdefghij123456');
    expect(sanitized.sessions[0]?.messages[0]?.content.length).toBe(4_000);

    const tooManySessions = Array.from({ length: HOST_SESSION_MAX_BATCH + 1 }, (_, i) => ({
      harnessId: 'codex',
      nativeSessionId: `s-${i}`,
    }));
    expect(() => validateAndSanitizeBatch({ hostId: 'h1', sessions: tooManySessions })).toThrow();

    const tooManyMessages = Array.from({ length: HOST_SESSION_MAX_MESSAGES + 1 }, (_, i) => ({
      key: `m-${i}`,
      role: 'user',
      content: 'hi',
    }));
    expect(() =>
      validateAndSanitizeBatch({
        hostId: 'h1',
        sessions: [{ harnessId: 'codex', nativeSessionId: 's1', messages: tooManyMessages }],
      }),
    ).toThrow();
  });
});

describe('HostSessionSyncService real drizzle-solid persistence & idempotency', () => {
  it('writes LinX-compatible Agent, Contact, Chat, Thread, Message, Session records with zero duplicates on re-sync', async () => {
    const pod = createInMemorySolidPod();
    const context = {
      auth: { type: 'solid' as const, webId: WEB_ID, requestedPodUrl: POD_URL },
      podUrl: POD_URL,
    };

    const payload = {
      hostId: 'host_dev01',
      hostName: 'Dev MacBook',
      syncedAt: '2026-12-26T06:00:00.000Z',
      sessions: [
        {
          harnessId: 'claude-code',
          harnessName: 'Claude Code',
          nativeSessionId: 'session-cc-1',
          title: 'Add session sync',
          cwd: '/work/xpod',
          gitBranch: 'feat/sync',
          model: 'claude-sonnet-4-5',
          sourcePath: '/home/alice/.claude/projects/xpod/session-cc-1.jsonl',
          status: 'active',
          createdAt: '2026-12-26T05:00:00.000Z',
          updatedAt: '2026-12-26T05:05:00.000Z',
          messageCount: 2,
          messages: [
            {
              key: 'u1',
              role: 'user',
              content: 'Sync with Bearer top_secret_value_123',
              createdAt: '2026-12-26T05:00:00.000Z',
              senderName: 'User',
            },
            {
              key: 'a1',
              role: 'assistant',
              content: 'Session sync implemented.',
              createdAt: '2026-12-26T05:05:00.000Z',
              senderName: 'Claude Code',
            },
          ],
        },
      ],
    };

    const first = await pod.service.syncBatch(context, payload);
    expect(first.syncedCount).toBe(1);
    const item = first.items[0]!;
    expect(item.createdThread).toBe(true);
    expect(item.createdSession).toBe(true);
    expect(item.messagesWritten).toBe(2);
    expect(item.messagesSkipped).toBe(0);

    // Deterministic ID checks
    expect(item.agentIri).toContain(hostHarnessAgentLocalId('claude-code'));
    expect(item.contactIri).toContain(hostHarnessContactLocalId('claude-code'));
    expect(item.chatIri).toContain(hostHarnessChatLocalId('claude-code'));
    const threadLocal = hostHarnessThreadLocalId('host_dev01', 'claude-code', 'session-cc-1');
    expect(item.threadIri).toContain(threadLocal);
    expect(item.sessionIri).toContain(hostHarnessSessionLocalId('host_dev01', 'claude-code', 'session-cc-1'));

    // Verify ContactType.AGENT and ContactClass.AGENT NamedNode (not literal!)
    const contactTypeQuads = pod.store.getQuads(
      DataFactory.namedNode(item.contactIri),
      DataFactory.namedNode(contactResource.columns.contactType.options.predicate!),
      null,
      null,
    );
    expect(contactTypeQuads.map((q) => q.object.value)).toEqual([ContactType.AGENT]);

    const contactClassQuads = pod.store.getQuads(
      DataFactory.namedNode(item.contactIri),
      DataFactory.namedNode(RDF_TYPE),
      DataFactory.namedNode(ContactClass.AGENT),
      null,
    );
    expect(contactClassQuads).toHaveLength(1);
    const strayContactTypeLiterals = pod.store
      .getQuads(DataFactory.namedNode(item.contactIri), DataFactory.namedNode(RDF_TYPE), null, null)
      .filter((q) => q.object.termType !== 'NamedNode');
    expect(strayContactTypeLiterals).toHaveLength(0);

    // Verify Chat.participants stored as NamedNode triples
    const participantQuads = pod.store.getQuads(
      DataFactory.namedNode(item.chatIri),
      DataFactory.namedNode(WF_PARTICIPANT),
      null,
      null,
    );
    expect(participantQuads.every((q) => q.object.termType === 'NamedNode')).toBe(true);
    expect(new Set(participantQuads.map((q) => q.object.value))).toEqual(new Set([WEB_ID, item.contactIri]));

    // Verify Thread.parent, Message.thread inverse link, and Session.thread
    expect(
      pod.store.getQuads(
        DataFactory.namedNode(item.threadIri),
        DataFactory.namedNode(SIOC_HAS_PARENT),
        DataFactory.namedNode(item.chatIri),
        null,
      ),
    ).toHaveLength(1);

    const threadMemberQuads = pod.store.getQuads(
      DataFactory.namedNode(item.threadIri),
      DataFactory.namedNode(SIOC_HAS_MEMBER),
      null,
      null,
    );
    expect(threadMemberQuads).toHaveLength(2);

    expect(
      pod.store.getQuads(
        DataFactory.namedNode(item.sessionIri),
        DataFactory.namedNode(sessionResource.columns.thread.options.predicate!),
        DataFactory.namedNode(item.threadIri),
        null,
      ),
    ).toHaveLength(1);

    // Verify server-side redaction persisted to Pod
    const msg1Local = hostHarnessMessageLocalId(threadLocal, 'u1');
    const msg1Quads = pod.store
      .getQuads(null, DataFactory.namedNode(messageResource.columns.content.options.predicate!), null, null)
      .filter((q) => q.subject.value.includes(msg1Local));
    expect(msg1Quads).toHaveLength(1);
    expect(msg1Quads[0]!.object.value).toBe('Sync with Bearer [REDACTED]');

    // Re-sync the exact same batch -> 100% idempotent, zero duplicates
    const second = await pod.service.syncBatch(context, payload);
    expect(second.items[0]?.createdThread).toBe(false);
    expect(second.items[0]?.createdSession).toBe(false);
    expect(second.items[0]?.messagesWritten).toBe(0);
    expect(second.items[0]?.messagesSkipped).toBe(2);

    expect(pod.store.getQuads(null, DataFactory.namedNode(RDF_TYPE), DataFactory.namedNode(agentResource.config.type), null)).toHaveLength(1);
    expect(pod.store.getQuads(null, DataFactory.namedNode(RDF_TYPE), DataFactory.namedNode(contactResource.config.type), null)).toHaveLength(1);
    expect(pod.store.getQuads(null, DataFactory.namedNode(RDF_TYPE), DataFactory.namedNode(chatResource.config.type), null)).toHaveLength(1);
    expect(pod.store.getQuads(null, DataFactory.namedNode(RDF_TYPE), DataFactory.namedNode(threadResource.config.type), null)).toHaveLength(1);
    expect(pod.store.getQuads(null, DataFactory.namedNode(RDF_TYPE), DataFactory.namedNode(messageResource.config.type), null)).toHaveLength(2);
    expect(pod.store.getQuads(null, DataFactory.namedNode(RDF_TYPE), DataFactory.namedNode(sessionResource.config.type), null)).toHaveLength(1);
  });

  it('filters GET /api/host-sessions via HTTP handler by harness, host, and limit', async () => {
    const pod = createInMemorySolidPod();
    const { routes, server } = makeMockServer();
    registerHostSessionRoutes(server, { service: pod.service });
    const auth = { type: 'solid', webId: WEB_ID, requestedPodUrl: POD_URL };

    const postHandler = routes.get('POST /api/host-sessions/sync')!;
    const getHandler = routes.get('GET /api/host-sessions')!;

    // Unauthenticated rejected with 401
    const unauth = await invokeRoute(getHandler, { method: 'GET', url: '/api/host-sessions' });
    expect(unauth.status).toBe(401);

    const syncRes = await invokeRoute(postHandler, {
      method: 'POST',
      url: '/api/host-sessions/sync',
      auth,
      headers: { 'x-xpod-pod-url': POD_URL },
      body: {
        hostId: 'host_alpha',
        hostName: 'Alpha',
        sessions: [
          {
            harnessId: 'claude-code',
            harnessName: 'Claude Code',
            nativeSessionId: 'cc-1',
            title: 'Claude Session',
            updatedAt: '2026-12-26T05:00:00.000Z',
          },
          {
            harnessId: 'codex',
            harnessName: 'Codex',
            nativeSessionId: 'cx-1',
            title: 'Codex Session',
            updatedAt: '2026-12-26T06:00:00.000Z',
          },
        ],
      },
    });
    expect(syncRes.status).toBe(200);
    expect(syncRes.json.syncedCount).toBe(2);

    const all = await invokeRoute(getHandler, {
      method: 'GET',
      url: '/api/host-sessions',
      auth,
      headers: { 'x-xpod-pod-url': POD_URL },
    });
    expect(all.status).toBe(200);
    expect(all.json.sessions.map((s: any) => s.harnessId)).toEqual(['codex', 'claude-code']);

    const filtered = await invokeRoute(getHandler, {
      method: 'GET',
      url: '/api/host-sessions?harness=claude-code&host=host_alpha&limit=1',
      auth,
      headers: { 'x-xpod-pod-url': POD_URL },
    });
    expect(filtered.status).toBe(200);
    expect(filtered.json.sessions).toHaveLength(1);
    expect(filtered.json.sessions[0].nativeSessionId).toBe('cc-1');
  });

  it('deduplicates devices on Harness Chat.metadata across multi-device syncs and preserves worker/continuation metadata', async () => {
    const pod = createInMemorySolidPod();
    const context = {
      auth: { type: 'solid' as const, webId: WEB_ID, requestedPodUrl: POD_URL },
      podUrl: POD_URL,
    };

    // Pure helper checks
    expect(formatThreadTitleWithHost('Fix tests', 'MacBook')).toBe('[MacBook] Fix tests');
    expect(formatThreadTitleWithHost('[MacBook] Fix tests', 'MacBook')).toBe('[MacBook] Fix tests');
    const merged = mergeHarnessDevices(
      [{ deviceId: 'dev_a', hostName: 'Mac A', lastSeenAt: '2026-12-26T01:00:00.000Z' }],
      { deviceId: 'dev_a', hostName: 'Mac A Renamed', lastSeenAt: '2026-12-26T02:00:00.000Z' },
    );
    expect(merged).toEqual([
      { deviceId: 'dev_a', hostName: 'Mac A Renamed', lastSeenAt: '2026-12-26T02:00:00.000Z' },
    ]);

    // Sync metadata-only from Device A
    const syncA = await pod.service.syncBatch(context, {
      hostId: 'host_a',
      hostName: 'MacBook Pro',
      deviceId: 'dev_a',
      syncedAt: '2026-12-26T05:00:00.000Z',
      sessions: [
        {
          harnessId: 'codex',
          harnessName: 'Codex',
          nativeSessionId: 'cx-meta-1',
          title: 'Metadata index test',
          lastMessagePreview: 'Summary with Bearer hidden_token_xyz',
          cwd: '/work/xpod',
          gitBranch: 'staging',
          model: 'gpt-5',
          status: 'waiting_input',
          resumable: true,
          executorId: 'codex-acp',
          messageCount: 12,
          createdAt: '2026-12-26T04:00:00.000Z',
          updatedAt: '2026-12-26T04:55:00.000Z',
        },
      ],
    });
    expect(syncA.items[0]?.messagesWritten).toBe(0);
    expect(pod.store.getQuads(null, DataFactory.namedNode(RDF_TYPE), DataFactory.namedNode(messageResource.config.type), null)).toHaveLength(0);

    // Sync from Device B into the SAME Harness Chat, then re-sync Device A with newer timestamp
    await pod.service.syncBatch(context, {
      hostId: 'host_b',
      hostName: 'Linux Box',
      deviceId: 'dev_b',
      syncedAt: '2026-12-26T06:00:00.000Z',
      sessions: [
        {
          harnessId: 'codex',
          harnessName: 'Codex',
          nativeSessionId: 'cx-meta-2',
          title: 'Second device session',
          status: 'active',
          resumable: true,
          executorId: 'codex-acp',
          messageCount: 3,
        },
      ],
    });

    await pod.service.syncBatch(context, {
      hostId: 'host_a',
      hostName: 'MacBook Pro',
      deviceId: 'dev_a',
      syncedAt: '2026-12-26T07:00:00.000Z',
      sessions: [
        {
          harnessId: 'codex',
          harnessName: 'Codex',
          nativeSessionId: 'cx-meta-1',
          title: 'Metadata index test',
          lastMessagePreview: 'Updated summary',
          cwd: '/work/xpod',
          gitBranch: 'staging',
          model: 'gpt-5',
          status: 'waiting_input',
          resumable: true,
          executorId: 'codex-acp',
          messageCount: 14,
          updatedAt: '2026-12-26T06:55:00.000Z',
        },
      ],
    });

    // Strictly ONE top-level Chat, Agent, Contact for Codex
    expect(pod.store.getQuads(null, DataFactory.namedNode(RDF_TYPE), DataFactory.namedNode(agentResource.config.type), null)).toHaveLength(1);
    expect(pod.store.getQuads(null, DataFactory.namedNode(RDF_TYPE), DataFactory.namedNode(contactResource.config.type), null)).toHaveLength(1);
    expect(pod.store.getQuads(null, DataFactory.namedNode(RDF_TYPE), DataFactory.namedNode(chatResource.config.type), null)).toHaveLength(1);
    expect(pod.store.getQuads(null, DataFactory.namedNode(RDF_TYPE), DataFactory.namedNode(threadResource.config.type), null)).toHaveLength(2);
    expect(pod.store.getQuads(null, DataFactory.namedNode(RDF_TYPE), DataFactory.namedNode(sessionResource.config.type), null)).toHaveLength(2);
    expect(pod.store.getQuads(null, DataFactory.namedNode(RDF_TYPE), DataFactory.namedNode(messageResource.config.type), null)).toHaveLength(0);

    // Inspect Agent.metadata worker classification
    const agentMetaPredicate = 'https://undefineds.co/ns#metadata';
    const agentMetaNode = pod.store.getQuads(
      DataFactory.namedNode(syncA.items[0]!.agentIri),
      DataFactory.namedNode(agentMetaPredicate),
      null,
      null,
    )[0]!.object;
    const agentSurfaceRole = pod.store.getQuads(agentMetaNode, DataFactory.namedNode('https://undefineds.co/ns#surfaceRole'), null, null)[0]?.object.value;
    const agentHideable = pod.store.getQuads(agentMetaNode, DataFactory.namedNode('https://undefineds.co/ns#hideableAsWorker'), null, null)[0]?.object.value;
    expect(agentSurfaceRole).toBe('worker');
    expect(agentHideable).toBe('true');

    // Inspect Chat.metadata deduplicated devices[] & worker classification
    const chatMetaNode = pod.store.getQuads(
      DataFactory.namedNode(syncA.items[0]!.chatIri),
      DataFactory.namedNode(agentMetaPredicate),
      null,
      null,
    )[0]!.object;
    const chatSurfaceRole = pod.store.getQuads(chatMetaNode, DataFactory.namedNode('https://undefineds.co/ns#surfaceRole'), null, null)[0]?.object.value;
    const chatHideable = pod.store.getQuads(chatMetaNode, DataFactory.namedNode('https://undefineds.co/ns#hideableAsWorker'), null, null)[0]?.object.value;
    expect(chatSurfaceRole).toBe('worker');
    expect(chatHideable).toBe('true');

    const deviceQuads = pod.store.getQuads(chatMetaNode, DataFactory.namedNode('https://undefineds.co/ns#devices'), null, null);
    expect(deviceQuads).toHaveLength(1);
    const deviceIds = JSON.parse(deviceQuads[0]!.object.value) as Array<{ deviceId: string; hostName: string; lastSeenAt: string }>;
    expect(deviceIds).toHaveLength(2);
    expect(deviceIds.find((d) => d.deviceId === 'dev_a')?.lastSeenAt).toBe('2026-12-26T07:00:00.000Z');
    expect(deviceIds.find((d) => d.deviceId === 'dev_b')?.lastSeenAt).toBe('2026-12-26T06:00:00.000Z');

    // Thread title includes [hostName] prefix
    const threadTitle = pod.store.getQuads(
      DataFactory.namedNode(syncA.items[0]!.threadIri),
      DataFactory.namedNode('http://purl.org/dc/terms/title'),
      null,
      null,
    )[0]?.object.value;
    expect(threadTitle).toBe('[MacBook Pro] Metadata index test');

    // Projected session carries Orca-aligned continuation & worker classification fields
    const listed = await pod.service.listSessions(context, { harness: 'codex', device: 'dev_a' });
    expect(listed.sessions).toHaveLength(1);
    const s = listed.sessions[0]!;
    expect(s.deviceId).toBe('dev_a');
    expect(s.hostName).toBe('MacBook Pro');
    expect(s.sessionStatus).toBe('waiting_input');
    expect(s.status).toBe('waiting_input');
    expect(s.resumable).toBe(true);
    expect(s.executorId).toBe('codex-acp');
    expect(s.source).toBe('host-harness');
    expect(s.surfaceRole).toBe('worker');
    expect(s.hideableAsWorker).toBe(true);
    expect(s.messageCount).toBe(14);
    expect(s.preview).toBe('Updated summary');
    expect(s.cwd).toBe('/work/xpod');
    expect(s.gitBranch).toBe('staging');
    expect(s.model).toBe('gpt-5');
  });

  it('returns empty sessions when /.data/chat/ is missing (404)', async () => {
    const pod = createInMemorySolidPod({ missingChatContainer: true });
    const context = {
      auth: { type: 'solid' as const, webId: WEB_ID, requestedPodUrl: POD_URL },
      podUrl: POD_URL,
    };
    const listed = await pod.service.listSessions(context);
    expect(listed.podUrl).toBe(POD_URL);
    expect(listed.sessions).toEqual([]);
    expect(pod.fetchCalls.some((c) => c.url.endsWith('/.data/') || c.url.includes('/.data/decoy/'))).toBe(false);
  });

  it('never crawls /.data/ or decoy containers in listSessions and batches 10-message syncBatch writes', async () => {
    const pod = createInMemorySolidPod();
    const context = {
      auth: { type: 'solid' as const, webId: WEB_ID, requestedPodUrl: POD_URL },
      podUrl: POD_URL,
    };

    // Seed decoy triple under /.data/decoy/
    pod.store.addQuad(
      DataFactory.namedNode(`${POD_URL}.data/decoy/item.ttl#this`),
      DataFactory.namedNode(RDF_TYPE),
      DataFactory.namedNode('https://example.test/Decoy'),
      DataFactory.namedNode(`${POD_URL}.data/decoy/item.ttl`),
    );

    const tenMessages = Array.from({ length: 10 }, (_, i) => ({
      key: `msg-${i}`,
      role: (i % 2 === 0 ? 'user' : 'assistant') as 'user' | 'assistant',
      content: `Message number ${i}`,
      createdAt: `2026-12-26T05:00:${String(i).padStart(2, '0')}.000Z`,
    }));

    const batchPayload = {
      hostId: 'host_perf',
      hostName: 'Perf Box',
      deviceId: 'dev_perf',
      syncedAt: '2026-12-26T06:00:00.000Z',
      sessions: [
        {
          harnessId: 'claude-code',
          harnessName: 'Claude Code',
          nativeSessionId: 'cc-batch-10',
          title: 'Batch test 10 messages',
          createdAt: '2026-12-26T05:00:00.000Z',
          updatedAt: '2026-12-26T05:00:09.000Z',
          messageCount: 10,
          messages: tenMessages,
        },
        {
          harnessId: 'codex',
          harnessName: 'Codex',
          nativeSessionId: 'cx-other-1',
          title: 'Other harness session',
          createdAt: '2026-12-26T05:10:00.000Z',
          updatedAt: '2026-12-26T05:10:00.000Z',
          messageCount: 0,
        },
      ],
    };

    pod.fetchCalls.length = 0;
    const first = await pod.service.syncBatch(context, batchPayload);
    expect(first.items[0]?.createdThread).toBe(true);
    expect(first.items[0]?.messagesWritten).toBe(10);
    expect(first.items[0]?.messagesSkipped).toBe(0);

    const messageWritesFirst = pod.fetchCalls.filter((c) => c.method === 'PATCH' && c.url.includes('messages.ttl'));
    const messageGetsFirst = pod.fetchCalls.filter((c) => c.method === 'GET' && c.url.includes('messages.ttl'));
    expect(messageWritesFirst).toHaveLength(1);
    expect(messageGetsFirst).toHaveLength(0);
    expect(pod.fetchCalls.some((c) => c.url.endsWith('/.data/') || c.url.includes('/.data/decoy/'))).toBe(false);

    // Re-sync: single scoped SPARQL query for existing messages, zero per-message GETs or PATCHes
    pod.fetchCalls.length = 0;
    const second = await pod.service.syncBatch(context, batchPayload);
    expect(second.items[0]?.createdThread).toBe(false);
    expect(second.items[0]?.messagesWritten).toBe(0);
    expect(second.items[0]?.messagesSkipped).toBe(10);

    const messageWritesSecond = pod.fetchCalls.filter((c) => c.method === 'PATCH' && c.url.includes('messages.ttl'));
    const messageGetsSecond = pod.fetchCalls.filter((c) => c.method === 'GET' && c.url.includes('messages.ttl'));
    const messageSparqlSecond = pod.fetchCalls.filter((c) => c.url.includes('/-/sparql') && c.url.includes('Message'));
    expect(messageWritesSecond).toHaveLength(0);
    // At most 1 document GET (for metadata blank-node hydration on the shared date-bucket doc), never 10 per-message GETs
    expect(messageGetsSecond.length).toBeLessThanOrEqual(1);
    expect(messageSparqlSecond).toHaveLength(1);
    expect(decodeURIComponent(messageSparqlSecond[0]!.url.replace(/\+/g, ' '))).toContain('FILTER');
    expect(pod.fetchCalls.some((c) => c.url.endsWith('/.data/') || c.url.includes('/.data/decoy/'))).toBe(false);

    // listSessions filtered to harness=codex queries chatResource once, then ONLY codex's chat threads
    pod.fetchCalls.length = 0;
    const codexOnly = await pod.service.listSessions(context, { harness: 'codex' });
    expect(codexOnly.sessions.map((s) => s.nativeSessionId)).toEqual(['cx-other-1']);
    expect(pod.fetchCalls.some((c) => c.url.endsWith('/.data/') || c.url.includes('/.data/decoy/'))).toBe(false);
    const chatQueries = pod.fetchCalls.filter((c) => c.url.includes('/.data/chat/-/sparql'));
    const threadQueries = pod.fetchCalls.filter((c) => c.url.includes('/.data/-/sparql'));
    expect(chatQueries).toHaveLength(1);
    expect(threadQueries).toHaveLength(1);
    const decodedThreadQuery = decodeURIComponent(threadQueries[0]!.url.replace(/\+/g, ' '));
    expect(decodedThreadQuery).toContain(first.items[1]!.chatIri);
    expect(decodedThreadQuery).not.toContain(first.items[0]!.chatIri);
  });

  it('returns a non-empty catalogEpoch from POST /api/host-sessions/sync that changes across fresh InMemoryHostSessionCatalogStore instances', async () => {
    const auth = { type: 'solid' as const, webId: WEB_ID, requestedPodUrl: POD_URL };
    const syncBody = {
      hostId: 'host_epoch',
      hostName: 'Epoch Mac',
      deviceId: 'dev_epoch',
      sessions: [
        {
          harnessId: 'codex',
          harnessName: 'Codex',
          nativeSessionId: 'cx-epoch-1',
          title: 'Epoch check',
          updatedAt: '2026-12-26T05:00:00.000Z',
        },
      ],
    };

    const store1 = new InMemoryHostSessionCatalogStore();
    const { routes: routes1, server: server1 } = makeMockServer();
    registerHostSessionRoutes(server1, {
      dataPlane: new HostSessionDataPlane({ catalog: store1, router: new HostTransportRouter([]) }),
    });
    const res1a = await invokeRoute(routes1.get('POST /api/host-sessions/sync')!, {
      method: 'POST',
      url: '/api/host-sessions/sync',
      auth,
      headers: { 'x-xpod-pod-url': POD_URL },
      body: syncBody,
    });
    const res1b = await invokeRoute(routes1.get('POST /api/host-sessions/sync')!, {
      method: 'POST',
      url: '/api/host-sessions/sync',
      auth,
      headers: { 'x-xpod-pod-url': POD_URL },
      body: syncBody,
    });
    expect(res1a.status).toBe(200);
    expect(typeof res1a.json.catalogEpoch).toBe('string');
    expect(res1a.json.catalogEpoch.length).toBeGreaterThan(0);
    expect(res1b.json.catalogEpoch).toBe(res1a.json.catalogEpoch);

    const store2 = new InMemoryHostSessionCatalogStore();
    const { routes: routes2, server: server2 } = makeMockServer();
    registerHostSessionRoutes(server2, {
      dataPlane: new HostSessionDataPlane({ catalog: store2, router: new HostTransportRouter([]) }),
    });
    const res2 = await invokeRoute(routes2.get('POST /api/host-sessions/sync')!, {
      method: 'POST',
      url: '/api/host-sessions/sync',
      auth,
      headers: { 'x-xpod-pod-url': POD_URL },
      body: syncBody,
    });
    expect(res2.status).toBe(200);
    expect(typeof res2.json.catalogEpoch).toBe('string');
    expect(res2.json.catalogEpoch.length).toBeGreaterThan(0);
    expect(res2.json.catalogEpoch).not.toBe(res1a.json.catalogEpoch);
  });

  it('fairly interleaves harnesses on unfiltered GET /api/host-sessions while keeping filtered and small lists newest-first', async () => {
    const catalog = new InMemoryHostSessionCatalogStore();
    const { routes, server } = makeMockServer();
    registerHostSessionRoutes(server, {
      dataPlane: new HostSessionDataPlane({ catalog, router: new HostTransportRouter([]) }),
    });
    const auth = { type: 'solid', webId: WEB_ID, requestedPodUrl: POD_URL };
    const getHandler = routes.get('GET /api/host-sessions')!;
    const baseTs = Date.parse('2026-12-30T00:00:00.000Z');
    const makeSession = (harnessId: string, nativeSessionId: string, updatedAtMs: number) => ({
      sessionKey: hostHarnessThreadLocalId('dev_sync_fair', harnessId, nativeSessionId),
      ownerWebId: WEB_ID,
      podUrl: POD_URL,
      harnessId,
      harnessName: harnessId,
      nativeSessionId,
      title: `${harnessId} ${nativeSessionId}`,
      deviceId: 'dev_sync_fair',
      hostId: 'host_sync_fair',
      hostName: 'Mac mini',
      status: 'completed' as const,
      sessionStatus: 'completed' as const,
      resumable: true,
      canTakeover: true,
      canFork: true,
      messageCount: 1,
      createdAt: new Date(updatedAtMs - 1_000).toISOString(),
      updatedAt: new Date(updatedAtMs).toISOString(),
      syncedAt: new Date(baseTs + 20_000_000).toISOString(),
      surfaceRole: 'worker' as const,
      hideableAsWorker: true as const,
      source: 'host-harness' as const,
    });

    await catalog.upsertBatch(WEB_ID, [
      ...Array.from({ length: 100 }, (_, i) => makeSession('codex', `cx-${i}`, baseTs + 10_000_000 + i * 1_000)),
      ...Array.from({ length: 10 }, (_, i) => makeSession('antigravity', `agy-${i}`, baseTs + 2_000_000 + i * 1_000)),
      ...Array.from({ length: 10 }, (_, i) => makeSession('claude-code', `cc-${i}`, baseTs + 1_000_000 + i * 1_000)),
    ]);

    const countByHarness = (sessions: Array<{ harnessId: string }>): Record<string, number> => {
      const counts: Record<string, number> = {};
      for (const session of sessions) {
        counts[session.harnessId] = (counts[session.harnessId] ?? 0) + 1;
      }
      return counts;
    };

    const assertNewestFirst = (sessions: Array<{ updatedAt: string }>): void => {
      for (let i = 1; i < sessions.length; i += 1) {
        expect(Date.parse(sessions[i]!.updatedAt)).toBeLessThanOrEqual(Date.parse(sessions[i - 1]!.updatedAt));
      }
    };

    const unfiltered = await invokeRoute(getHandler, {
      method: 'GET',
      url: '/api/host-sessions?limit=30',
      auth,
      headers: { 'x-xpod-pod-url': POD_URL },
    });
    expect(unfiltered.status).toBe(200);
    expect(unfiltered.json.sessions).toHaveLength(30);
    expect(countByHarness(unfiltered.json.sessions)).toEqual({
      codex: 10,
      antigravity: 10,
      'claude-code': 10,
    });
    assertNewestFirst(unfiltered.json.sessions);

    const filtered = await invokeRoute(getHandler, {
      method: 'GET',
      url: '/api/host-sessions?harness=codex&limit=30',
      auth,
      headers: { 'x-xpod-pod-url': POD_URL },
    });
    expect(filtered.status).toBe(200);
    expect(filtered.json.sessions).toHaveLength(30);
    expect(countByHarness(filtered.json.sessions)).toEqual({ codex: 30 });
    assertNewestFirst(filtered.json.sessions);

    const allRes = await invokeRoute(getHandler, {
      method: 'GET',
      url: '/api/host-sessions?limit=200',
      auth,
      headers: { 'x-xpod-pod-url': POD_URL },
    });
    expect(allRes.status).toBe(200);
    expect(allRes.json.sessions).toHaveLength(120);
    assertNewestFirst(allRes.json.sessions);

    const singleCatalog = new InMemoryHostSessionCatalogStore();
    await singleCatalog.upsertBatch(
      WEB_ID,
      Array.from({ length: 15 }, (_, i) => makeSession('codex', `only-${i}`, baseTs + i * 1_000)),
    );
    const { routes: singleRoutes, server: singleServer } = makeMockServer();
    registerHostSessionRoutes(singleServer, {
      dataPlane: new HostSessionDataPlane({ catalog: singleCatalog, router: new HostTransportRouter([]) }),
    });
    const singleRes = await invokeRoute(singleRoutes.get('GET /api/host-sessions')!, {
      method: 'GET',
      url: '/api/host-sessions?limit=5',
      auth,
      headers: { 'x-xpod-pod-url': POD_URL },
    });
    expect(singleRes.status).toBe(200);
    expect(singleRes.json.sessions.map((s: any) => s.nativeSessionId)).toEqual([
      'only-14',
      'only-13',
      'only-12',
      'only-11',
      'only-10',
    ]);
  });

  it('prunes vanished entries on POST /api/host-sessions/sync only when pruneMissing is true', async () => {
    const catalog = new InMemoryHostSessionCatalogStore();
    const { routes, server } = makeMockServer();
    registerHostSessionRoutes(server, {
      dataPlane: new HostSessionDataPlane({ catalog, router: new HostTransportRouter([]) }),
    });
    const auth = { type: 'solid', webId: WEB_ID, requestedPodUrl: POD_URL };
    const headers = { 'x-xpod-pod-url': POD_URL };
    const postSync = routes.get('POST /api/host-sessions/sync')!;
    const getSessions = routes.get('GET /api/host-sessions')!;

    const makeItem = (harnessId: string, nativeSessionId: string) => ({
      harnessId,
      harnessName: harnessId,
      nativeSessionId,
      title: `${harnessId} ${nativeSessionId}`,
      status: 'completed',
      resumable: true,
      createdAt: '2026-12-30T01:00:00.000Z',
      updatedAt: '2026-12-30T01:00:00.000Z',
      messageCount: 1,
    });

    const seedDev1 = await invokeRoute(postSync, {
      method: 'POST',
      url: '/api/host-sessions/sync',
      auth,
      headers,
      body: {
        hostId: 'host_prune_1',
        deviceId: 'dev_prune_1',
        sessions: [
          makeItem('codex', 'cx-keep'),
          makeItem('codex', 'cx-gone'),
          makeItem('claude-code', 'cc-keep'),
        ],
      },
    });
    expect(seedDev1.status).toBe(200);
    expect(seedDev1.json.pruned).toBe(0);

    const seedDev2 = await invokeRoute(postSync, {
      method: 'POST',
      url: '/api/host-sessions/sync',
      auth,
      headers,
      body: {
        hostId: 'host_prune_2',
        deviceId: 'dev_prune_2',
        sessions: [makeItem('codex', 'cx-other-dev')],
      },
    });
    expect(seedDev2.status).toBe(200);

    // Omitting pruneMissing keeps vanished entries intact.
    const noPrune = await invokeRoute(postSync, {
      method: 'POST',
      url: '/api/host-sessions/sync',
      auth,
      headers,
      body: {
        hostId: 'host_prune_1',
        deviceId: 'dev_prune_1',
        sessions: [makeItem('codex', 'cx-keep')],
      },
    });
    expect(noPrune.status).toBe(200);
    expect(noPrune.json.pruned).toBe(0);

    const afterNoPrune = await invokeRoute(getSessions, {
      method: 'GET',
      url: '/api/host-sessions?limit=50',
      auth,
      headers,
    });
    expect(afterNoPrune.json.sessions.map((s: any) => s.nativeSessionId).sort()).toEqual([
      'cc-keep',
      'cx-gone',
      'cx-keep',
      'cx-other-dev',
    ]);

    // Scoped pruneMissing removes only vanished codex entries on dev_prune_1.
    const scopedPrune = await invokeRoute(postSync, {
      method: 'POST',
      url: '/api/host-sessions/sync',
      auth,
      headers,
      body: {
        hostId: 'host_prune_1',
        deviceId: 'dev_prune_1',
        pruneMissing: true,
        scannedHarnesses: [' Codex '],
        sessions: [makeItem('codex', 'cx-keep')],
      },
    });
    expect(scopedPrune.status).toBe(200);
    expect(scopedPrune.json.pruned).toBe(1);

    const afterScoped = await invokeRoute(getSessions, {
      method: 'GET',
      url: '/api/host-sessions?limit=50',
      auth,
      headers,
    });
    expect(afterScoped.json.sessions.map((s: any) => s.nativeSessionId).sort()).toEqual([
      'cc-keep',
      'cx-keep',
      'cx-other-dev',
    ]);

    // Malformed scannedHarnesses shapes must fail closed (never unscoped prune).
    const invalidCases = [
      { label: 'bad id', scannedHarnesses: ['bad id!'] },
      { label: 'empty item mixed with valid', scannedHarnesses: ['codex', ''] },
      { label: 'non-array string', scannedHarnesses: 'codex' },
      { label: 'oversized > 32', scannedHarnesses: Array.from({ length: 33 }, (_, i) => `h-${i}`) },
      { label: 'explicit empty array', scannedHarnesses: [] },
    ];
    for (const invalidCase of invalidCases) {
      const invalidScope = await invokeRoute(postSync, {
        method: 'POST',
        url: '/api/host-sessions/sync',
        auth,
        headers,
        body: {
          hostId: 'host_prune_1',
          deviceId: 'dev_prune_1',
          pruneMissing: true,
          scannedHarnesses: invalidCase.scannedHarnesses,
          sessions: [],
        },
      });
      expect(invalidScope.status).toBe(200);
      expect(invalidScope.json.pruned).toBe(0);
    }

    // Scoped empty full resync deletes the last remaining codex entry on dev_prune_1 only.
    const emptyScopedPrune = await invokeRoute(postSync, {
      method: 'POST',
      url: '/api/host-sessions/sync',
      auth,
      headers,
      body: {
        hostId: 'host_prune_1',
        deviceId: 'dev_prune_1',
        pruneMissing: true,
        scannedHarnesses: ['codex'],
        sessions: [],
      },
    });
    expect(emptyScopedPrune.status).toBe(200);
    expect(emptyScopedPrune.json.pruned).toBe(1);

    const afterEmptyScoped = await invokeRoute(getSessions, {
      method: 'GET',
      url: '/api/host-sessions?limit=50',
      auth,
      headers,
    });
    expect(afterEmptyScoped.json.sessions.map((s: any) => s.nativeSessionId).sort()).toEqual([
      'cc-keep',
      'cx-other-dev',
    ]);

    // Unscoped pruneMissing removes remaining dev_prune_1 entry while leaving dev_prune_2 intact.
    const unscopedPrune = await invokeRoute(postSync, {
      method: 'POST',
      url: '/api/host-sessions/sync',
      auth,
      headers,
      body: {
        hostId: 'host_prune_1',
        deviceId: 'dev_prune_1',
        pruneMissing: true,
        sessions: [],
      },
    });
    expect(unscopedPrune.status).toBe(200);
    expect(unscopedPrune.json.pruned).toBe(1);

    const afterUnscoped = await invokeRoute(getSessions, {
      method: 'GET',
      url: '/api/host-sessions?limit=50',
      auth,
      headers,
    });
    expect(afterUnscoped.json.sessions.map((s: any) => s.nativeSessionId)).toEqual(['cx-other-dev']);
  });

  it('supports multi-batch keepSessions on POST /api/host-sessions/sync and fails closed on malformed or oversized keepSessions', async () => {
    const catalog = new InMemoryHostSessionCatalogStore();
    const { routes, server } = makeMockServer();
    registerHostSessionRoutes(server, {
      dataPlane: new HostSessionDataPlane({ catalog, router: new HostTransportRouter([]) }),
    });
    const auth = { type: 'solid', webId: WEB_ID, requestedPodUrl: POD_URL };
    const headers = { 'x-xpod-pod-url': POD_URL };
    const postSync = routes.get('POST /api/host-sessions/sync')!;
    const getSessions = routes.get('GET /api/host-sessions')!;

    const makeItem = (harnessId: string, nativeSessionId: string) => ({
      harnessId,
      harnessName: harnessId,
      nativeSessionId,
      title: `${harnessId} ${nativeSessionId}`,
      status: 'completed',
      resumable: true,
      createdAt: '2026-12-30T01:00:00.000Z',
      updatedAt: '2026-12-30T01:00:00.000Z',
      messageCount: 1,
    });

    // Seed vanished session + chunk1 session + chunk2 session + unrelated harness + unrelated device.
    await invokeRoute(postSync, {
      method: 'POST',
      url: '/api/host-sessions/sync',
      auth,
      headers,
      body: {
        hostId: 'host_mb_1',
        deviceId: 'dev_mb_1',
        sessions: [
          makeItem('codex', 'cx-vanished-1'),
          makeItem('codex', 'cx-vanished-2'),
          makeItem('claude-code', 'cc-keep'),
        ],
      },
    });
    await invokeRoute(postSync, {
      method: 'POST',
      url: '/api/host-sessions/sync',
      auth,
      headers,
      body: {
        hostId: 'host_mb_2',
        deviceId: 'dev_mb_2',
        sessions: [makeItem('codex', 'cx-other-dev')],
      },
    });

    // Chunk 1 uploads cx-chunk-1 without pruneMissing.
    const chunk1 = await invokeRoute(postSync, {
      method: 'POST',
      url: '/api/host-sessions/sync',
      auth,
      headers,
      body: {
        hostId: 'host_mb_1',
        deviceId: 'dev_mb_1',
        sessions: [makeItem('codex', 'cx-chunk-1')],
      },
    });
    expect(chunk1.status).toBe(200);
    expect(chunk1.json.pruned).toBe(0);

    // Malformed keepSessions fails closed (pruned: 0, vanished sessions remain).
    const malformed = await invokeRoute(postSync, {
      method: 'POST',
      url: '/api/host-sessions/sync',
      auth,
      headers,
      body: {
        hostId: 'host_mb_1',
        deviceId: 'dev_mb_1',
        pruneMissing: true,
        scannedHarnesses: ['codex'],
        keepSessions: [
          { harnessId: 'codex', nativeSessionId: 'cx-chunk-1' },
          { harnessId: 'codex', nativeSessionId: '   ' },
        ],
        sessions: [makeItem('codex', 'cx-chunk-2')],
      },
    });
    expect(malformed.status).toBe(200);
    expect(malformed.json.pruned).toBe(0);

    // Oversized keepSessions (> 500 items) fails closed.
    const oversized = await invokeRoute(postSync, {
      method: 'POST',
      url: '/api/host-sessions/sync',
      auth,
      headers,
      body: {
        hostId: 'host_mb_1',
        deviceId: 'dev_mb_1',
        pruneMissing: true,
        scannedHarnesses: ['codex'],
        keepSessions: Array.from({ length: 501 }, (_, i) => ({
          harnessId: 'codex',
          nativeSessionId: `cx-over-${i}`,
        })),
        sessions: [makeItem('codex', 'cx-chunk-2')],
      },
    });
    expect(oversized.status).toBe(200);
    expect(oversized.json.pruned).toBe(0);

    // Chunk 2 with valid keepSessions (including chunk 1) keeps cx-chunk-1 & cx-chunk-2,
    // preserves cc-keep and cx-other-dev, and prunes only cx-vanished-1 & cx-vanished-2.
    const chunk2 = await invokeRoute(postSync, {
      method: 'POST',
      url: '/api/host-sessions/sync',
      auth,
      headers,
      body: {
        hostId: 'host_mb_1',
        deviceId: 'dev_mb_1',
        pruneMissing: true,
        scannedHarnesses: ['codex'],
        keepSessions: [
          { harnessId: ' Codex ', nativeSessionId: ' cx-chunk-1 ' },
          { harnessId: 'codex', nativeSessionId: 'cx-chunk-2' },
        ],
        sessions: [makeItem('codex', 'cx-chunk-2')],
      },
    });
    expect(chunk2.status).toBe(200);
    expect(chunk2.json.pruned).toBe(2);

    const remaining = await invokeRoute(getSessions, {
      method: 'GET',
      url: '/api/host-sessions?limit=50',
      auth,
      headers,
    });
    expect(remaining.json.sessions.map((s: any) => s.nativeSessionId).sort()).toEqual([
      'cc-keep',
      'cx-chunk-1',
      'cx-chunk-2',
      'cx-other-dev',
    ]);
  });
});
