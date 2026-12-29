import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { DataFactory, Parser, Store, Writer, type Quad } from 'n3';
import { QueryEngine } from '@comunica/query-sparql-solid';
import {
  EvidenceKind,
  ReportKind,
  ReportOutcome,
  ReportStatus,
  UDFS,
  deliveryResource,
  reportResource,
} from '@undefineds.co/models';
import { PodChatKitStore } from '../../../src/api/chatkit/pod-store';
import { InMemoryStore, type StoreContext } from '../../../src/api/chatkit/store';

const IDP_ORIGIN = 'https://id.example/';
const WEB_ID = `${IDP_ORIGIN}alice/profile/card#me`;
const POD_URL = 'https://storage.example/alice/';
const specification = { specification: 'urn:spec:one', specEtag: '"revision-one"', specRevision: 1 };
const nextSpecification = { specification: 'urn:spec:two', specEtag: '"revision-two"', specRevision: 2 };

/**
 * In-memory Solid Pod + SPARQL endpoint harness backed by n3.Store and
 * Comunica QueryEngine so tests exercise real drizzle-solid serialization,
 * SPARQL endpoint queries, and Comunica inline-object hydration.
 */
function createInMemorySolidPod() {
  const store = new Store();
  const engine = new QueryEngine();
  const documents = new Set<string>();

  const parsePrefixBlock = (sparql: string): string => {
    const lines = sparql.split('\n');
    return lines.filter((line) => /^\s*(PREFIX|BASE)\s+/i.test(line)).join('\n');
  };

  const applySparqlUpdate = (docUrl: string, body: string): void => {
    const prefixes = parsePrefixBlock(body);
    const graphNode = DataFactory.namedNode(docUrl);

    // Handle `DELETE WHERE { <s> <p> ?var . }` clauses used by URI-array PATCH.
    const deleteWhereRegex = /DELETE\s+WHERE\s*\{([\s\S]*?)\}/gi;
    for (const match of body.matchAll(deleteWhereRegex)) {
      const clause = match[1] ?? '';
      const tripleMatch = clause.match(/<([^>]+)>\s+<([^>]+)>\s+\?\w+/);
      if (tripleMatch) {
        const subject = DataFactory.namedNode(tripleMatch[1]);
        const predicate = DataFactory.namedNode(tripleMatch[2]);
        const existing = store.getQuads(subject, predicate, null, graphNode);
        store.removeQuads(existing);
      }
    }

    // Handle `DELETE DATA { ... }` and `INSERT DATA { ... }` (with optional `GRAPH <...> { ... }`).
    const extractBlockQuads = (keyword: 'DELETE' | 'INSERT'): Quad[] => {
      const quads: Quad[] = [];
      const regex = new RegExp(`${keyword}\\s+DATA\\s*\\{`, 'gi');
      let match: RegExpExecArray | null;
      while ((match = regex.exec(body)) !== null) {
        let depth = 1;
        let idx = match.index + match[0].length;
        const start = idx;
        while (idx < body.length && depth > 0) {
          if (body[idx] === '{') depth += 1;
          else if (body[idx] === '}') depth -= 1;
          idx += 1;
        }
        let inner = body.slice(start, idx - 1).trim();
        const graphMatch = inner.match(/^GRAPH\s+<[^>]+>\s*\{([\s\S]*)\}\s*$/i);
        if (graphMatch) {
          inner = graphMatch[1].trim();
        }
        if (!inner) continue;
        const ttl = `${prefixes}\n${inner}`.replace(/PREFIX\s+([a-zA-Z0-9_-]*):\s*<([^>]+)>/gi, '@prefix $1: <$2> .');
        const parsed = new Parser({ baseIRI: docUrl }).parse(ttl);
        quads.push(...parsed);
      }
      return quads;
    };

    for (const quad of extractBlockQuads('DELETE')) {
      const matches = store.getQuads(quad.subject, quad.predicate, quad.object, graphNode);
      store.removeQuads(matches);
    }
    for (const quad of extractBlockQuads('INSERT')) {
      store.addQuad(DataFactory.quad(quad.subject, quad.predicate, quad.object, graphNode));
    }
  };

  const serializeDocument = (docUrl: string): string => {
    const graphNode = DataFactory.namedNode(docUrl);
    const quads = store.getQuads(null, null, null, graphNode)
      .map((q) => DataFactory.quad(q.subject, q.predicate, q.object));
    const writer = new Writer({ format: 'text/turtle' });
    return writer.quadsToString(quads);
  };

  const serializeSparqlBindings = async (query: string): Promise<{ head: { vars: string[] }; results: { bindings: Array<Record<string, unknown>> } }> => {
    // Query across default graph by creating a default-graph view of all quads in `store`.
    const view = new Store(
      store.getQuads(null, null, null, null).map((q) => DataFactory.quad(q.subject, q.predicate, q.object)),
    );
    const stream = await engine.queryBindings(query, { sources: [view] });
    const rows = await stream.toArray();
    const vars = new Set<string>();
    const bindings: Array<Record<string, unknown>> = [];

    for (const row of rows) {
      const entry: Record<string, unknown> = {};
      for (const [key, term] of row) {
        const varName = key.value;
        vars.add(varName);
        if (term.termType === 'NamedNode') {
          entry[varName] = { type: 'uri', value: term.value };
        } else if (term.termType === 'BlankNode') {
          entry[varName] = { type: 'bnode', value: term.value };
        } else if (term.termType === 'Literal') {
          entry[varName] = {
            type: 'literal',
            value: term.value,
            ...(term.datatype ? { datatype: term.datatype.value } : {}),
            ...(term.language ? { 'xml:lang': term.language } : {}),
          };
        }
      }
      bindings.push(entry);
    }

    return {
      head: { vars: [...vars] },
      results: { bindings },
    };
  };

  const podFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const request = input instanceof Request ? input : undefined;
    const method = (init?.method ?? request?.method ?? 'GET').toUpperCase();
    const headers = new Headers(init?.headers ?? request?.headers);

    if (url.startsWith(IDP_ORIGIN)) {
      return new Response('Forbidden IdP access', { status: 403 });
    }

    if (url.includes('/-/sparql')) {
      const parsedUrl = new URL(url);
      const query = method === 'GET'
        ? (parsedUrl.searchParams.get('query') ?? '')
        : String(init?.body ?? '');
      if (!query.trim()) {
        return new Response(JSON.stringify({ head: { vars: [] }, results: { bindings: [] } }), {
          status: 200,
          headers: { 'content-type': 'application/sparql-results+json' },
        });
      }
      const result = await serializeSparqlBindings(query);
      return new Response(JSON.stringify(result), {
        status: 200,
        headers: { 'content-type': 'application/sparql-results+json' },
      });
    }

    const exists = documents.has(url) || store.getQuads(null, null, null, DataFactory.namedNode(url)).length > 0;
    const ttl = serializeDocument(url);
    const etag = exists ? `"${createHash('sha256').update(ttl).digest('hex')}"` : undefined;
    const ifMatch = headers.get('if-match');
    const ifNoneMatch = headers.get('if-none-match');
    // If-Match uses strong comparison; If-None-Match uses weak comparison.
    if (ifMatch !== null && (!exists || (ifMatch !== '*' && !ifMatch.split(',').some(tag => tag.trim() === etag)))) {
      return new Response(null, { status: 412 });
    }
    if (ifNoneMatch !== null && exists && (ifNoneMatch === '*'
      || ifNoneMatch.split(',').some(tag => tag.trim().replace(/^W\//, '') === etag))) {
      return new Response(null, { status: method === 'GET' || method === 'HEAD' ? 304 : 412,
        headers: { etag: etag! } });
    }

    if (method === 'PATCH') {
      applySparqlUpdate(url, init?.body !== undefined ? String(init.body) : await request?.clone().text() ?? '');
      documents.add(url);
      return new Response(null, { status: 204 });
    }

    if (method === 'PUT') {
      const graphNode = DataFactory.namedNode(url);
      const body = init?.body !== undefined ? String(init.body) : await request?.clone().text() ?? '';
      const parsed = body.trim() ? new Parser({ baseIRI: url }).parse(body) : [];
      store.removeQuads(store.getQuads(null, null, null, graphNode));
      for (const quad of parsed) {
        store.addQuad(DataFactory.quad(quad.subject, quad.predicate, quad.object, graphNode));
      }
      documents.add(url);
      return new Response(null, { status: exists ? 204 : 201 });
    }

    if (method === 'HEAD') {
      return new Response(null, { status: exists ? 200 : 404,
        headers: exists ? { 'content-type': 'text/turtle', etag: etag! } : undefined });
    }

    if (method === 'GET') {
      if (!exists) {
        return new Response('Not Found', { status: 404 });
      }
      return new Response(ttl, {
        status: 200,
        headers: { 'content-type': 'text/turtle', etag: etag! },
      });
    }

    return new Response(null, { status: 405 });
  });

  /** Simulate an out-of-band external process mutating an inline object node in the Pod. */
  const mutateInlinePredicateExternally = (
    docUrl: string,
    parentIri: string,
    linkPredicate: string,
    childPredicate: string,
    newValue: string | number,
  ): void => {
    const graphNode = DataFactory.namedNode(docUrl);
    const links = store.getQuads(
      DataFactory.namedNode(parentIri),
      DataFactory.namedNode(linkPredicate),
      null,
      graphNode,
    );
    expect(links.length).toBeGreaterThan(0);
    const childSubject = links[0].object;
    const oldQuads = store.getQuads(childSubject, DataFactory.namedNode(childPredicate), null, graphNode);
    store.removeQuads(oldQuads);
    const literal = typeof newValue === 'number'
      ? DataFactory.literal(String(newValue), DataFactory.namedNode('http://www.w3.org/2001/XMLSchema#integer'))
      : DataFactory.literal(newValue);
    store.addQuad(DataFactory.quad(childSubject as any, DataFactory.namedNode(childPredicate), literal, graphNode));
  };

  return { store, podFetch, mutateInlinePredicateExternally };
}

describe('PodChatKitStore Evidence & Report persistence (@undefineds.co/models)', () => {
  it('models strong document ETags and rejects conditional writes without mutating the document', async () => {
    const { podFetch } = createInMemorySolidPod();
    const url = `${POD_URL}conditions.ttl`;
    const initial = '<#item> <https://example.test/value> "first" .';
    const replacement = '<#item> <https://example.test/value> "second" .';
    expect((await podFetch(url, { method: 'PUT', headers: { 'if-match': '*' }, body: initial })).status).toBe(412);
    expect((await podFetch(url)).status).toBe(404);
    expect((await podFetch(url, { method: 'PUT', headers: { 'if-none-match': '*' }, body: initial })).status).toBe(201);
    const first = await podFetch(url);
    const firstBody = await first.text();
    const etag = first.headers.get('etag')!;
    expect(etag).toMatch(/^"[a-f0-9]{64}"$/);
    expect((await podFetch(url)).headers.get('etag')).toBe(etag);
    expect((await podFetch(url, { method: 'HEAD' })).headers.get('etag')).toBe(etag);

    const conditions: HeadersInit[] = [{ 'if-none-match': '*' }, { 'if-none-match': `W/${etag}` },
      { 'if-match': '"stale"' }, { 'if-match': `W/${etag}` }];
    for (const headers of conditions) {
      expect((await podFetch(url, { method: 'PUT', headers, body: replacement })).status).toBe(412);
      expect(await (await podFetch(url)).text()).toBe(firstBody);
    }
    expect((await podFetch(url, { headers: { 'if-none-match': etag } })).status).toBe(304);
    expect((await podFetch(new Request(url, { method: 'PUT', headers: { 'if-match': etag }, body: replacement }))).status)
      .toBe(204);
    const second = await podFetch(url);
    expect(second.headers.get('etag')).not.toBe(etag);
    expect(await second.text()).toContain('second');
    expect((await podFetch(url, { method: 'PUT', headers: { 'if-match': etag }, body: initial })).status).toBe(412);

    const emptyUrl = `${POD_URL}empty.ttl`;
    expect((await podFetch(emptyUrl, { method: 'PUT', headers: { 'if-none-match': '*' }, body: '' })).status).toBe(201);
    expect((await podFetch(emptyUrl)).status).toBe(200);
    expect((await podFetch(emptyUrl, { method: 'PUT', headers: { 'if-none-match': '*' }, body: '' })).status).toBe(412);
  });

  it('retries a conflicting report update with the new ETag and preserves the external change', async () => {
    const pod = createInMemorySolidPod();
    const chatKitStore = new PodChatKitStore({});
    const context = await chatKitStore.createTrustedContext({
      webId: WEB_ID, podUrl: POD_URL, fetch: pod.podFetch as unknown as typeof fetch,
    });
    const saved = await chatKitStore.saveReport(context, {
      reportKind: ReportKind.REVIEW, about: 'task/index.ttl#concurrent', task: 'index.ttl#concurrent',
      summary: 'Initial', metadata: { stage: 'initial' }, createdAt: new Date('2026-12-02T12:00:00Z'),
    });
    expect(pod.podFetch.mock.calls.some(([, init]) => init?.method === 'PUT'
      && new Headers(init.headers).get('if-none-match') === '*')).toBe(true);
    const iri = `${POD_URL}.data/${saved.id}`;
    const url = iri.split('#')[0];
    const originalFetch = pod.podFetch.getMockImplementation()!;
    const writes: Array<{ etag: string | null; status: number }> = [];
    pod.podFetch.mockImplementation(async (input, init) => {
      const target = String(input) === url && init?.method === 'PUT';
      if (target && writes.length === 0) {
        pod.mutateInlinePredicateExternally(url, iri, UDFS.metadata, `${UDFS.NAMESPACE}stage`, 'external');
      }
      const response = await originalFetch(input, init);
      if (target) writes.push({ etag: new Headers(init?.headers).get('if-match'), status: response.status });
      return response;
    });
    const updated = await chatKitStore.updateReport(context, saved.id, { summary: 'Updated after retry' });
    expect(writes.map(write => write.status)).toEqual([412, 204]);
    expect(writes[0].etag).toMatch(/^"[a-f0-9]{64}"$/);
    expect(writes[1].etag).toMatch(/^"[a-f0-9]{64}"$/);
    expect(writes[1].etag).not.toBe(writes[0].etag);
    expect(updated?.summary).toBe('Updated after retry');
    expect(updated?.metadata).toEqual({ stage: 'external' });
    expect(await chatKitStore.getReport(context, saved.id)).toMatchObject({
      summary: 'Updated after retry', metadata: { stage: 'external' },
    });
  });

  it('saves, reads, and filters Evidence by taskId/runId/threadId with inline metadata and F-02 safe trusted context', async () => {
    const pod = createInMemorySolidPod();
    const chatKitStore = new PodChatKitStore({});
    const context = await chatKitStore.createTrustedContext({
      webId: WEB_ID,
      podUrl: POD_URL,
      fetch: pod.podFetch as unknown as typeof fetch,
    });

    const createdAt = new Date('2026-12-02T10:00:00.000Z');
    const ev1 = await chatKitStore.saveEvidence(context, {
      evidenceKind: EvidenceKind.TEST,
      about: 'task/index.ttl#task_alpha',
      task: 'index.ttl#task_alpha',
      run: 'task/task_alpha/2026/12/02/runs.ttl#run_1',
      thread: 'task/task_alpha/index.ttl#thread_1',
      summary: 'Unit tests passed (18/18)',
      ...specification,
      source: `${POD_URL}work/logs/test-1.log`,
      actor: WEB_ID,
      outcome: 'passed',
      metadata: { passed: 18, failed: 0, suite: 'agents' },
      createdAt,
    });

    const ev2 = await chatKitStore.saveEvidence(context, {
      evidenceKind: EvidenceKind.DIFF,
      about: 'task/index.ttl#task_beta',
      task: 'task/index.ttl#task_beta',
      run: 'task/task_beta/2026/12/02/runs.ttl#run_2',
      thread: 'task/task_beta/index.ttl#thread_2',
      summary: 'Git diff attached',
      outcome: 'ready',
      metadata: { filesChanged: 3 },
      createdAt: new Date('2026-12-02T11:00:00.000Z'),
    });

    expect(ev1.id).toMatch(/^evidence\/2026\/12\/02\.ttl#/);
    expect(ev2.id).toMatch(/^evidence\/2026\/12\/02\.ttl#/);

    const fetched = await chatKitStore.getEvidence(context, ev1.id);
    expect(fetched).toMatchObject(specification);
    expect(fetched).toMatchObject({
      id: ev1.id,
      evidenceKind: EvidenceKind.TEST,
      about: `${POD_URL}.data/task/index.ttl#task_alpha`,
      task: 'index.ttl#task_alpha',
      run: 'task/task_alpha/2026/12/02/runs.ttl#run_1',
      thread: 'task/task_alpha/index.ttl#thread_1',
      summary: 'Unit tests passed (18/18)',
      outcome: 'passed',
      metadata: { passed: 18, failed: 0, suite: 'agents' },
    });

    // Supports filtering by taskId in base-relative, prefixed, or absolute IRI form.
    const byTaskShort = await chatKitStore.listEvidence(context, { taskId: 'index.ttl#task_alpha' });
    const byTaskPrefixed = await chatKitStore.listEvidence(context, { taskId: 'task/index.ttl#task_alpha' });
    const byTaskIri = await chatKitStore.listEvidence(context, { taskId: `${POD_URL}.data/task/index.ttl#task_alpha` });
    expect(byTaskShort.map((item) => item.id)).toEqual([ev1.id]);
    expect(byTaskPrefixed.map((item) => item.id)).toEqual([ev1.id]);
    expect(byTaskIri.map((item) => item.id)).toEqual([ev1.id]);

    const byRun = await chatKitStore.listEvidence(context, { runId: 'task/task_beta/2026/12/02/runs.ttl#run_2' });
    expect(byRun.map((item) => item.id)).toEqual([ev2.id]);
    expect(byRun[0].metadata).toEqual({ filesChanged: 3 });

    const byThread = await chatKitStore.listEvidence(context, { threadId: 'task/task_alpha/index.ttl#thread_1' });
    expect(byThread.map((item) => item.id)).toEqual([ev1.id]);

    expect(await chatKitStore.getEvidence(context, 'evidence/2026/12/02.ttl#does_not_exist')).toBeNull();

    // F-02 verification: zero requests hit the IdP origin.
    const urls = pod.podFetch.mock.calls.map(([input]) => String(input));
    expect(urls.length).toBeGreaterThan(0);
    expect(urls.every((url) => url.startsWith(POD_URL))).toBe(true);
    expect(urls.some((url) => url.startsWith(IDP_ORIGIN))).toBe(false);

    // Must never misuse deliveryResource.
    const deliveryQuads = pod.store.getQuads(
      null,
      DataFactory.namedNode('http://www.w3.org/1999/02/22-rdf-syntax-ns#type'),
      DataFactory.namedNode(deliveryResource.config.type),
      null,
    );
    expect(deliveryQuads).toHaveLength(0);
  });

  it('persists Report with multi-value evidence[] as NamedNodes without F-01 truncation or F-09 literal collapse, and refreshes inline objects (F-13)', async () => {
    const pod = createInMemorySolidPod();
    const chatKitStore = new PodChatKitStore({});
    const context = await chatKitStore.createTrustedContext({
      webId: WEB_ID,
      podUrl: POD_URL,
      fetch: pod.podFetch as unknown as typeof fetch,
    });

    const createdAt = new Date('2026-12-02T12:00:00.000Z');
    const ev1 = await chatKitStore.saveEvidence(context, {
      id: 'evidence/2026/12/02.ttl#ev_1',
      evidenceKind: EvidenceKind.TEST,
      about: 'task/index.ttl#task_review',
      task: 'index.ttl#task_review',
      run: 'task/task_review/2026/12/02/runs.ttl#run_1',
      summary: 'test run ok',
      createdAt,
    });
    const ev2 = await chatKitStore.saveEvidence(context, {
      id: 'evidence/2026/12/02.ttl#ev_2',
      evidenceKind: EvidenceKind.DIFF,
      about: 'task/index.ttl#task_review',
      task: 'index.ttl#task_review',
      run: 'task/task_review/2026/12/02/runs.ttl#run_1',
      summary: 'diff clean',
      createdAt,
    });
    const ev3 = await chatKitStore.saveEvidence(context, {
      id: 'evidence/2026/12/02.ttl#ev_3',
      evidenceKind: EvidenceKind.RUNTIME_LOG,
      about: 'task/index.ttl#task_review',
      task: 'index.ttl#task_review',
      run: 'task/task_review/2026/12/02/runs.ttl#run_1',
      summary: 'no runtime warnings',
      createdAt,
    });

    const saved = await chatKitStore.saveReport(context, {
      reportKind: ReportKind.REVIEW,
      status: ReportStatus.PUBLISHED,
      outcome: ReportOutcome.CHANGE_REQUESTED,
      about: 'task/index.ttl#task_review',
      task: 'index.ttl#task_review',
      run: 'task/task_review/2026/12/02/runs.ttl#run_1',
      thread: 'task/task_review/index.ttl#thread_1',
      evidence: [ev1.id, ev2.id, ev3.id],
      summary: 'Initial review complete',
      ...specification,
      reviewer: WEB_ID,
      metricFacts: { testsPassed: 18, coverage: 92 },
      metadata: { stage: 'round-1', reviewerAgent: 'superagent' },
      createdAt,
    });

    // Models workflowOwnerDir places task-owned reports under task/<taskKey>/<yyyy>/<MM>/<dd>/reports.ttl#<key>.
    expect(saved.id).toMatch(/^task\/task_review\/2026\/12\/02\/reports\.ttl#/);

    // F-09 check: Pod quads must store 3 distinct NamedNode IRIs, never a collapsed Literal.
    const reportIri = `${POD_URL}.data/${saved.id}`;
    const reportDocUrl = reportIri.split('#', 1)[0]!;
    const evidenceQuads = pod.store.getQuads(
      DataFactory.namedNode(reportIri),
      DataFactory.namedNode(reportResource.columns.evidence.options.predicate!),
      null,
      DataFactory.namedNode(reportDocUrl),
    );
    expect(evidenceQuads).toHaveLength(3);
    expect(evidenceQuads.every((q) => q.object.termType === 'NamedNode')).toBe(true);

    // F-01 check: getReport and listReports return all 3 evidence items intact (never truncated to 1).
    const loaded = await chatKitStore.getReport(context, saved.id);
    expect(loaded).not.toBeNull();
    expect(loaded).toMatchObject(specification);
    expect(loaded!.evidence).toHaveLength(3);
    expect(new Set(loaded!.evidence)).toEqual(new Set([ev1.id, ev2.id, ev3.id]));
    expect(loaded!.metricFacts).toEqual({ testsPassed: 18, coverage: 92 });
    expect(loaded!.metadata).toEqual({ stage: 'round-1', reviewerAgent: 'superagent' });

    const listed = await chatKitStore.listReports(context, {
      taskId: 'index.ttl#task_review',
      runId: 'task/task_review/2026/12/02/runs.ttl#run_1',
    });
    expect(listed).toHaveLength(1);
    expect(new Set(listed[0].evidence)).toEqual(new Set([ev1.id, ev2.id, ev3.id]));

    // F-13 check: external process modifies inline object() nodes while this long-lived db stays cached.
    pod.mutateInlinePredicateExternally(
      reportDocUrl,
      reportIri,
      UDFS.metadata,
      `${UDFS.NAMESPACE}stage`,
      'round-2-external',
    );
    pod.mutateInlinePredicateExternally(
      reportDocUrl,
      reportIri,
      UDFS.metricFacts,
      `${UDFS.NAMESPACE}testsPassed`,
      25,
    );

    const refreshedAfterExternalWrite = await chatKitStore.getReport(context, saved.id);
    expect(refreshedAfterExternalWrite?.metadata).toMatchObject({ stage: 'round-2-external' });
    expect(refreshedAfterExternalWrite?.metricFacts).toMatchObject({ testsPassed: 25 });

    // Update report status to approved / rejected and verify round-trip.
    const approved = await chatKitStore.updateReport(context, saved.id, {
      status: 'approved',
      outcome: ReportOutcome.ACCEPTED,
      summary: 'Approved after verification',
      ...nextSpecification,
      metadata: { stage: 'approved', reviewerAgent: 'superagent' },
      metricFacts: { testsPassed: 25, coverage: 95 },
      evidence: [ev1.id, ev2.id],
    });
    expect(approved).not.toBeNull();
    expect(approved).toMatchObject(nextSpecification);
    expect(approved!.status).toBe('approved');
    expect(approved!.outcome).toBe(ReportOutcome.ACCEPTED);
    expect(approved!.summary).toBe('Approved after verification');
    expect(approved!.metadata).toEqual({ stage: 'approved', reviewerAgent: 'superagent' });
    expect(approved!.metricFacts).toEqual({ testsPassed: 25, coverage: 95 });
    expect(new Set(approved!.evidence)).toEqual(new Set([ev1.id, ev2.id]));

    const rejected = await chatKitStore.updateReport(context, saved.id, {
      status: ReportStatus.REJECTED,
      outcome: ReportOutcome.REJECTED,
      summary: 'Rejected after regression check',
    });
    expect(rejected).not.toBeNull();
    expect(rejected!.status).toBe('rejected');
    expect(rejected!.outcome).toBe(ReportOutcome.REJECTED);
    expect(new Set(rejected!.evidence)).toEqual(new Set([ev1.id, ev2.id]));

    // Clearing evidence[] deletes all previous udfs:evidence triples from the Pod document.
    const cleared = await chatKitStore.updateReport(context, saved.id, {
      evidence: [],
    });
    expect(cleared).not.toBeNull();
    expect(cleared!.evidence).toEqual([]);
    const clearedEvidenceQuads = pod.store.getQuads(
      DataFactory.namedNode(reportIri),
      DataFactory.namedNode(reportResource.columns.evidence.options.predicate!),
      null,
      DataFactory.namedNode(reportDocUrl),
    );
    expect(clearedEvidenceQuads).toHaveLength(0);

    expect(await chatKitStore.updateReport(context, 'reports/2026/12/02/reports.ttl#missing', { status: 'rejected' })).toBeNull();
  });

  it.each([
    'evidence/2026/12/02.ttl#ev>inject',
    'https://storage.example/alice/.data/evidence/2026/12/02.ttl#ev with space',
    'evidence/2026/12/02.ttl#ev\u0007ctrl',
    'evidence/2026/12/02.ttl#ev\u007fdel',
  ])('rejects invalid evidence IRI (%j) before any Pod write or PATCH on saveReport and updateReport', async (badEvidence) => {
    const pod = createInMemorySolidPod();
    const chatKitStore = new PodChatKitStore({});
    const context = await chatKitStore.createTrustedContext({
      webId: WEB_ID,
      podUrl: POD_URL,
      fetch: pod.podFetch as unknown as typeof fetch,
    });

    pod.podFetch.mockClear();
    const quadCountBeforeSave = pod.store.size;

    await expect(chatKitStore.saveReport(context, {
      reportKind: ReportKind.REVIEW,
      about: 'task/index.ttl#task_bad',
      task: 'index.ttl#task_bad',
      evidence: [badEvidence],
      summary: 'Should fail before write',
    })).rejects.toThrow(/Invalid IRI for report evidence link/);

    expect(pod.store.size).toBe(quadCountBeforeSave);
    expect(pod.podFetch.mock.calls.some(([, init]) => (init?.method ?? 'GET').toUpperCase() === 'PATCH')).toBe(false);

    // Create a valid report, then ensure updateReport rejects bad evidence before writing/PATCHing.
    const valid = await chatKitStore.saveReport(context, {
      reportKind: ReportKind.REVIEW,
      status: ReportStatus.PUBLISHED,
      about: 'task/index.ttl#task_bad',
      task: 'index.ttl#task_bad',
      evidence: ['evidence/2026/12/02.ttl#ev_ok'],
      summary: 'Valid report',
    });

    pod.podFetch.mockClear();
    await expect(chatKitStore.updateReport(context, valid.id, {
      status: 'approved',
      evidence: [badEvidence],
    })).rejects.toThrow(/Invalid IRI for report evidence link/);

    expect(pod.podFetch.mock.calls.some(([, init]) => (init?.method ?? 'GET').toUpperCase() === 'PATCH')).toBe(false);
    const unchanged = await chatKitStore.getReport(context, valid.id);
    expect(unchanged?.status).toBe(ReportStatus.PUBLISHED);
    expect(unchanged?.evidence).toEqual(['evidence/2026/12/02.ttl#ev_ok']);
  });

  it('supports Evidence & Report CRUD consistently in InMemoryStore', async () => {
    const store = new InMemoryStore<StoreContext>();
    const context: StoreContext = { userId: WEB_ID };

    const ev1 = await store.saveEvidence(context, {
      evidenceKind: EvidenceKind.TEST,
      about: 'task/index.ttl#t1',
      task: 'index.ttl#t1',
      run: 'task/t1/2026/12/02/runs.ttl#r1',
      metadata: { passed: 5 },
      ...specification,
    });
    const ev2 = await store.saveEvidence(context, {
      evidenceKind: EvidenceKind.ARTIFACT,
      about: 'task/index.ttl#t1',
      task: 'index.ttl#t1',
      run: 'task/t1/2026/12/02/runs.ttl#r1',
    });

    expect(await store.getEvidence(context, ev1.id)).toMatchObject({ id: ev1.id, metadata: { passed: 5 }, ...specification });
    expect((await store.listEvidence(context, { taskId: 'task/index.ttl#t1' })).length).toBe(2);

    const report = await store.saveReport(context, {
      reportKind: ReportKind.CLOSURE,
      about: 'task/index.ttl#t1',
      task: 'index.ttl#t1',
      run: 'task/t1/2026/12/02/runs.ttl#r1',
      evidence: [ev1.id, ev2.id],
      summary: 'Ready for approval',
      ...specification,
      metricFacts: { score: 100 },
    });

    expect((await store.getReport(context, report.id))?.evidence).toEqual([ev1.id, ev2.id]);
    expect(await store.getReport(context, report.id)).toMatchObject(specification);
    const updated = await store.updateReport(context, report.id, {
      ...nextSpecification,
      status: 'approved',
      outcome: ReportOutcome.ACCEPTED,
    });
    expect(updated?.status).toBe('approved');
    expect(updated).toMatchObject(nextSpecification);
    expect(updated?.evidence).toEqual([ev1.id, ev2.id]);
    expect((await store.listReports(context, { runId: 'task/t1/2026/12/02/runs.ttl#r1' })).length).toBe(1);
  });
});
