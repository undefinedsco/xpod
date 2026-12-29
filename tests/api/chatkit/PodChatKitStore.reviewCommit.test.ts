import { describe, expect, it, vi } from 'vitest';
import { drizzle } from '@undefineds.co/drizzle-solid';
import { reportResource } from '@undefineds.co/models';
import { DataFactory, Parser, Store, Writer } from 'n3';
import { QueryEngine } from '@comunica/query-sparql-solid';
import { PodChatKitStore } from '../../../src/api/chatkit/pod-store';
import { reviewReportId, type CreateReviewReportInput, type StoreContext } from '../../../src/api/chatkit/store';

const pod = 'https://pod.example.test/owner/';
const owner = pod + 'profile/card#me';
const targetRun = 'task/work/2026/12/26/runs.ttl#worker';
const reviewerRun = 'task/review/2026/12/26/runs.ttl#reviewer';
const reportId = 'task/work/2026/12/26/reports.ttl#report_one';
const iri = pod + '.data/' + reportId;
const documentUrl = iri.split('#')[0];
const input = (): CreateReviewReportInput => ({
  id: reportId, reportKind: 'review', status: 'published', outcome: 'accepted',
  about: 'index.ttl#work', task: 'index.ttl#work', run: targetRun, reviewerRun,
  evidenceDigest: 'a'.repeat(64), evidence: ['evidence/2026/12/26.ttl#one', 'evidence/2026/12/26.ttl#two'],
  summary: 'Independent checks passed', reviewer: 'urn:agent:reviewer', actor: 'urn:agent:supervisor',
  metadata: { checks: { test: 'passed' }, findings: ['verified'] },
  createdAt: new Date('2026-12-26T01:00:00Z'), publishedAt: new Date('2026-12-26T01:00:00Z'),
});

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

function fixture(initial?: string) {
  const engine = new QueryEngine();
  let body = initial;
  let revision = 1;
  let puts = 0;
  let gets = 0;
  let conflicts = 0;
  let lost = false;
  let refused = false;
  let weak = false;
  const reached = deferred();
  const release = deferred();
  const quads = () => new Parser({ baseIRI: documentUrl }).parse(body ?? '');
  const makeFetch = (pause = false): typeof fetch => {
    let first = true;
    return vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const requested = typeof url === 'string' ? url : url instanceof URL ? url.href : url.url;
      const method = init?.method ?? 'GET';
      if (requested.includes('/-/sparql')) {
        const query = method === 'GET' ? new URL(requested).searchParams.get('query')! : String(init?.body);
        const stream = await engine.queryBindings(query, { sources: [new Store(quads())] });
        const rows = await stream.toArray();
        const variables = new Set<string>();
        const bindings = rows.map(row => Object.fromEntries([...row].map(([key, value]) => {
          variables.add(key.value);
          if (value.termType === 'NamedNode') return [key.value, { type: 'uri', value: value.value }];
          if (value.termType === 'BlankNode') return [key.value, { type: 'bnode', value: value.value }];
          if (value.termType === 'Literal') return [key.value, { type: 'literal', value: value.value, datatype: value.datatype.value }];
          throw new Error('Unsupported SPARQL fixture binding');
        })));
        return new Response(JSON.stringify({ head: { vars: [...variables] }, results: { bindings } }),
          { headers: { 'content-type': 'application/sparql-results+json' } });
      }
      if (method === 'PUT') {
        puts++;
        if (refused) { refused = false; return new Response('', { status: 503 }); }
        const headers = new Headers(init?.headers);
        if ((body === undefined && headers.get('if-none-match') !== '*')
          || (body !== undefined && headers.get('if-match') !== '"' + revision + '"')) {
          conflicts++;
          return new Response('', { status: 412 });
        }
        body = String(init?.body);
        revision++;
        if (lost) { lost = false; throw new Error('response lost after commit'); }
        return new Response(null, { status: 204 });
      }
      if (method !== 'GET') throw new Error('Unexpected report transport: ' + method);
      gets++;
      const snapshot = body;
      const etag = (weak ? 'W/' : '') + '"' + revision + '"';
      if (pause && first) { first = false; reached.resolve(); await release.promise; }
      return snapshot === undefined ? new Response('', { status: 404 })
        : new Response(snapshot, { headers: { 'content-type': 'text/turtle', etag } });
    }) as typeof fetch;
  };
  const client = (pause = false) => {
    const fetch = makeFetch(pause);
    const db = drizzle({ fetch, info: { webId: owner, isLoggedIn: true } } as never,
      { podUrl: pod, schema: { report: reportResource } });
    const context: StoreContext = { userId: owner, auth: { type: 'solid', webId: owner },
      _cachedDb: db, _cachedFetch: fetch, _cachedPodBaseUrl: pod };
    return { store: new PodChatKitStore({}), context, fetch };
  };
  return { client, reached, release, quads,
    get puts() { return puts; }, get gets() { return gets; }, get conflicts() { return conflicts; },
    loseResponse() { lost = true; }, refuseWrite() { refused = true; }, weakEtag() { weak = true; },
    mutate(predicate: string, value: string) {
      const current = new Store(quads());
      const subject = DataFactory.namedNode(iri);
      current.removeQuads(current.getQuads(subject, DataFactory.namedNode(predicate), null, null));
      current.addQuad(subject, DataFactory.namedNode(predicate), DataFactory.literal(value));
      body = new Writer().quadsToString(current.getQuads(null, null, null, null)); revision++;
    },
  };
}

describe('PodChatKitStore review report projection', () => {
  it('uses the shared model default to derive a stable ID from seconds', () => {
    const id = reviewReportId('index.ttl#work', Date.parse('2026-12-26T01:00:00Z') / 1000, 'a'.repeat(64));
    expect(id).toBe('task/work/2026/12/26/reports.ttl#report_' + 'a'.repeat(64));
    expect(() => reviewReportId('index.ttl#work', Number.NaN, 'a'.repeat(64))).toThrow();
  });

  it('atomically creates the report with every evidence link and returns the two model fields', async () => {
    const f = fixture();
    const { store, context } = f.client();
    const report = await store.createReviewReportIfAbsent(context, input());
    expect(report).toMatchObject({ id: reportId, run: targetRun, reviewerRun, evidenceDigest: 'a'.repeat(64) });
    expect(report.evidence).toHaveLength(2);
    expect(f.puts).toBe(1);
    const links = f.quads().filter(q => q.predicate.value === reportResource.columns.evidence.options.predicate);
    expect(links).toHaveLength(2);
    expect(links.every(q => q.object.termType === 'NamedNode')).toBe(true);
    expect(await store.getReport(context, reportId)).toMatchObject({ reviewerRun, evidenceDigest: 'a'.repeat(64) });
    expect((await store.listReports(context))[0]).toMatchObject({ reviewerRun, evidenceDigest: 'a'.repeat(64) });
  });

  it('retries read-only and compares nested metadata as well as evidence', async () => {
    const f = fixture();
    const { store, context } = f.client();
    const original = await store.createReviewReportIfAbsent(context, input());
    expect(await store.createReviewReportIfAbsent(context, input())).toEqual(original);
    await expect(store.createReviewReportIfAbsent(context, { ...input(), metadata: { checks: { test: 'failed' } } }))
      .rejects.toThrow(/conflict/i);
    await expect(store.createReviewReportIfAbsent(context, { ...input(), evidence: [input().evidence[0]] }))
      .rejects.toThrow(/conflict/i);
    expect(f.puts).toBe(1);
  });

  it('lets only one concurrent report win and rejects different content on the loser read', async () => {
    const f = fixture();
    const stale = f.client(true); const winner = f.client();
    const pending = stale.store.createReviewReportIfAbsent(stale.context, { ...input(), summary: 'different verdict' });
    await f.reached.promise;
    await winner.store.createReviewReportIfAbsent(winner.context, input());
    f.release.resolve();
    await expect(pending).rejects.toThrow(/conflict/i);
    expect(f.conflicts).toBe(1);
  });

  it('confirms a lost receipt with one read and no second write', async () => {
    const f = fixture();
    const { store, context } = f.client();
    f.loseResponse();
    expect(await store.createReviewReportIfAbsent(context, input())).toMatchObject({ id: reportId });
    expect(f.puts).toBe(1);
    expect(f.gets).toBe(2);
  });

  it('does not allow ordinary save or patch to manufacture review bindings', async () => {
    const f = fixture();
    const { store, context } = f.client();
    await expect(store.saveReport(context, input())).rejects.toThrow(/review|protected/i);
    await expect(store.updateReport(context, reportId, { evidenceDigest: 'b'.repeat(64) } as never))
      .rejects.toThrow(/review|protected/i);
    expect(f.puts).toBe(0);
  });

  it('makes a committed review immutable through ordinary save and patch', async () => {
    const f = fixture();
    const { store, context } = f.client();
    await store.createReviewReportIfAbsent(context, input());
    const { reviewerRun: ignoredRun, evidenceDigest: ignoredDigest, ...ordinary } = input();
    await expect(store.saveReport(context, { ...ordinary, summary: 'overwrite' })).rejects.toThrow(/review|protected/i);
    await expect(store.updateReport(context, reportId, { summary: 'overwrite' })).rejects.toThrow(/review|protected/i);
    expect(f.puts).toBe(1);
  });

  it('rebases a racing ordinary save and refuses to overwrite the new review', async () => {
    const f = fixture();
    const stale = f.client(true); const winner = f.client();
    const { reviewerRun: ignoredRun, evidenceDigest: ignoredDigest, ...ordinary } = input();
    const pending = stale.store.saveReport(stale.context, ordinary);
    await f.reached.promise;
    await winner.store.createReviewReportIfAbsent(winner.context, input());
    f.release.resolve();
    await expect(pending).rejects.toThrow(/review|protected/i);
    expect(f.conflicts).toBe(1);
  });

  it('does not replace an ordinary report that already occupies the stable identity', async () => {
    const f = fixture();
    const { store, context } = f.client();
    const { reviewerRun: ignoredRun, evidenceDigest: ignoredDigest, ...ordinary } = input();
    await store.saveReport(context, ordinary);
    await expect(store.createReviewReportIfAbsent(context, input())).rejects.toThrow(/conflict/i);
    expect(f.puts).toBe(1);
  });

  it('refuses weak validators and preserves unrelated subjects in the same document', async () => {
    const f = fixture('<' + documentUrl + '#other> <urn:test:untouched> "keep" .');
    const { store, context } = f.client();
    f.weakEtag();
    await expect(store.createReviewReportIfAbsent(context, input())).rejects.toThrow(/strong.*ETag/);
    expect(f.puts).toBe(0);
    const other = fixture('<' + documentUrl + '#other> <urn:test:untouched> "keep" .');
    const client = other.client();
    await client.store.createReviewReportIfAbsent(client.context, input());
    expect(other.quads().some(q => q.subject.value === documentUrl + '#other' && q.object.value === 'keep')).toBe(true);
  });
  it('replays without treating unrelated blank nodes as part of the review', async () => {
    const f = fixture('<' + documentUrl + '#other> <urn:test:metadata> [ <urn:test:value> "keep" ] .');
    const { store, context } = f.client();
    const first = await store.createReviewReportIfAbsent(context, input());
    expect(await store.createReviewReportIfAbsent(context, input())).toEqual(first);
    expect(f.puts).toBe(1);
  });

  it('returns the first receipt when identical independent clients race', async () => {
    const f = fixture();
    const first = f.client(true); const second = f.client();
    const pending = first.store.createReviewReportIfAbsent(first.context, input());
    await f.reached.promise;
    const winner = await second.store.createReviewReportIfAbsent(second.context, input());
    f.release.resolve();
    expect(await pending).toEqual(winner);
    expect(f.conflicts).toBe(1);
  });

  it('keeps omitted timestamps from the original committed receipt', async () => {
    const f = fixture();
    const { store, context } = f.client();
    const { createdAt, publishedAt, ...withoutTimestamps } = input();
    const original = await store.createReviewReportIfAbsent(context, withoutTimestamps);
    expect(await store.createReviewReportIfAbsent(context, withoutTimestamps)).toEqual(original);
    expect(f.puts).toBe(1);
  });

  it.each([
    { evidence: [] }, { evidenceDigest: 'claimed' }, { reviewerRun: targetRun },
    { reportKind: 'status' }, { status: 'draft' }, { summary: '' },
  ])('rejects invalid trusted projection input %j before writing', async overrides => {
    const f = fixture();
    const { store, context } = f.client();
    await expect(store.createReviewReportIfAbsent(context, { ...input(), ...overrides })).rejects.toThrow();
    expect(f.puts).toBe(0);
  });

  it('confirms absence once after a failed write and does not replay the mutation', async () => {
    const f = fixture();
    const { store, context } = f.client();
    f.refuseWrite();
    await expect(store.createReviewReportIfAbsent(context, input())).rejects.toThrow(/503/);
    expect(f.puts).toBe(1);
    expect(f.gets).toBe(2);
    expect(f.quads()).toEqual([]);
  });

  it('compares reordered evidence references as the same committed set', async () => {
    const f = fixture();
    const { store, context } = f.client();
    const original = await store.createReviewReportIfAbsent(context, input());
    expect(await store.createReviewReportIfAbsent(context, {
      ...input(), evidence: [...input().evidence].reverse().concat(input().evidence[0]),
    })).toEqual(original);
    expect(f.puts).toBe(1);
  });

  it('rejects an invalid explicit timestamp rather than manufacturing a fresh revision', async () => {
    const f = fixture();
    const { store, context } = f.client();
    await expect(store.createReviewReportIfAbsent(context, { ...input(), createdAt: 'invalid-date' })).rejects.toThrow(/timestamp/);
    expect(f.puts).toBe(0);
  });

  it.each([
    { specification: 'urn:spec:other' }, { specEtag: '"changed"' }, { specRevision: 2 },
  ])('rejects specification drift on committed review replay %j', async change => {
    const f = fixture();
    const { store, context } = f.client();
    await store.createReviewReportIfAbsent(context, { ...input(), specification: 'urn:spec:one', specEtag: '"original"', specRevision: 1 });
    await expect(store.createReviewReportIfAbsent(context, {
      ...input(), specification: 'urn:spec:one', specEtag: '"original"', specRevision: 1, ...change,
    })).rejects.toThrow(/conflict/);
    expect(f.puts).toBe(1);
  });

});
