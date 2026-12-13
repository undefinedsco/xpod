import { describe, expect, it, vi } from 'vitest';
import { Parser } from 'n3';
import { drizzle } from '@undefineds.co/drizzle-solid';
import { PodChatKitStore } from '../../../src/api/chatkit/pod-store';
import type { StoreContext } from '../../../src/api/chatkit/store';
import { Run } from '../../../src/api/runs/schema';
import type { RunRecordData } from '../../../src/api/runs/store';

const pod = 'https://pod.test/alice/';
const owner = `${pod}profile/card#me`;
const taskIri = `${pod}.data/task/work/index.ttl#task`;
const threadIri = `${pod}.data/task/work/index.ttl#thread`;
const runId = 'task/work/2026/10/01/runs.ttl#one';
const iri = `${pod}.data/${runId}`;
const documentUrl = iri.split('#')[0];
const statusPredicate = Run.columns.status.options.predicate!;
const threadPredicate = Run.columns.thread.options.predicate!;
const createdAtPredicate = Run.columns.createdAt.options.predicate!;
const updatedAtPredicate = Run.columns.updatedAt.options.predicate!;
const XSD_DATE_TIME = 'http://www.w3.org/2001/XMLSchema#dateTime';
const scheduledFor = 1_790_000_000;

const queuedRun = (overrides: Partial<RunRecordData> = {}): RunRecordData => ({
  id: runId,
  task: taskIri,
  thread: threadIri,
  workspace: 'file:///work',
  runner: 'pi:pi',
  status: 'queued',
  metadata: { trigger: { kind: 'interval', scheduledFor } },
  createdAt: scheduledFor,
  updatedAt: scheduledFor,
  ...overrides,
});

/** One exact Run subject, a sibling Run and an unrelated node in the same document. */
const seed = (status = 'running'): string => `
<${iri}> a <${Run.config.type}>;
  <${statusPredicate}> "${status}";
  <${threadPredicate}> <${threadIri}>;
  <${createdAtPredicate}> "${new Date(scheduledFor * 1000).toISOString()}"^^<${XSD_DATE_TIME}>;
  <${updatedAtPredicate}> "${new Date((scheduledFor + 5) * 1000).toISOString()}"^^<${XSD_DATE_TIME}>;
  <urn:untouched> "preserve this field".
<${documentUrl}#two> a <${Run.config.type}>; <${statusPredicate}> "queued".
<${documentUrl}#step> <urn:message> "preserve this step".
`;

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

function documentServer(initial: string | undefined) {
  let body = initial;
  let version = 1;
  let puts = 0;
  let conflicts = 0;
  const reached = deferred();
  const release = deferred();
  const makeFetch = (pauseFirstRead = false): typeof fetch => {
    let first = true;
    return vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      if (init?.method === 'PUT') {
        const headers = new Headers(init.headers);
        if (body === undefined) {
          if (headers.get('if-none-match') !== '*') { conflicts += 1; return new Response(null, { status: 412 }); }
          puts += 1;
          body = String(init.body);
          return new Response(null, { status: 201 });
        }
        if (headers.get('if-none-match') === '*' || headers.get('if-match') !== `"${version}"`) {
          conflicts += 1;
          return new Response(null, { status: 412 });
        }
        puts += 1;
        body = String(init.body);
        version += 1;
        return new Response(null, { status: 204 });
      }
      // Capture the representation (and its validator) before pausing, so a
      // writer that commits while this read is parked still yields a real 412.
      const missing = body === undefined;
      const snapshot = body;
      const etag = `"${version}"`;
      if (first && pauseFirstRead) {
        first = false;
        reached.resolve();
        await release.promise;
      }
      if (missing) return new Response(null, { status: 404 });
      return new Response(snapshot, { headers: { 'content-type': 'text/turtle', etag } });
    }) as typeof fetch;
  };
  return {
    makeFetch, reached, release,
    get body() { return body; },
    get puts() { return puts; },
    get conflicts() { return conflicts; },
    values(subject: string, predicate: string) {
      return new Parser({ baseIRI: documentUrl }).parse(body ?? '')
        .filter(quad => quad.subject.value === subject && quad.predicate.value === predicate)
        .map(quad => quad.object.value);
    },
  };
}

function client(authenticatedFetch: typeof fetch) {
  const db = drizzle({ fetch: authenticatedFetch, info: { webId: owner, isLoggedIn: true } } as never,
    { schema: { run: Run } });
  const context: StoreContext = {
    userId: owner, auth: { type: 'solid', webId: owner },
    _cachedDb: db, _cachedFetch: authenticatedFetch, _cachedPodBaseUrl: pod,
  };
  return { store: new PodChatKitStore({}), context };
}

describe('canonical queued Run create-if-absent', () => {
  it('converges racing creators on one canonical queued Run', async () => {
    const server = documentServer(undefined);
    const first = client(server.makeFetch(true));
    const second = client(server.makeFetch());

    const pending = first.store.createQueuedRunIfAbsent(queuedRun(), first.context);
    await server.reached.promise;

    // The second retry commits while the first still holds its stale 404.
    await expect(second.store.createQueuedRunIfAbsent(queuedRun(), second.context))
      .resolves.toEqual({ outcome: 'created', runId });

    server.release.resolve();
    await expect(pending).resolves.toEqual({ outcome: 'existing', runId });

    expect(server.puts).toBe(1);
    expect(server.conflicts).toBe(1);
    expect(server.values(iri, statusPredicate)).toEqual(['queued']);
    expect(server.values(iri, threadPredicate)).toEqual([threadIri]);
    expect(server.values(iri, createdAtPredicate)).toEqual([new Date(scheduledFor * 1000).toISOString()]);
    expect(server.values(iri, updatedAtPredicate)).toEqual([new Date(scheduledFor * 1000).toISOString()]);
    expect(server.values(`${documentUrl}#two`, statusPredicate)).toEqual([]);
  });

  it('converges racing creators in an existing document on one subject', async () => {
    const initial = `<${documentUrl}#step> <urn:message> "preserve this step".\n`;
    const server = documentServer(initial);
    const first = client(server.makeFetch(true));
    const second = client(server.makeFetch());

    const pending = first.store.createQueuedRunIfAbsent(queuedRun(), first.context);
    await server.reached.promise;

    await expect(second.store.createQueuedRunIfAbsent(queuedRun(), second.context))
      .resolves.toEqual({ outcome: 'created', runId });

    server.release.resolve();
    await expect(pending).resolves.toEqual({ outcome: 'existing', runId });

    expect(server.puts).toBe(1);
    expect(server.conflicts).toBe(1);
    expect(server.values(iri, statusPredicate)).toEqual(['queued']);
    expect(server.values(`${documentUrl}#step`, 'urn:message')).toEqual(['preserve this step']);
  });

  it.each(['running', 'waiting_input', 'completed', 'failed', 'cancelled'] as const)(
    'honors an existing %s Run without touching the document',
    async status => {
      const initial = seed(status);
      const server = documentServer(initial);
      const actor = client(server.makeFetch());

      await expect(actor.store.createQueuedRunIfAbsent(queuedRun(), actor.context))
        .resolves.toEqual({ outcome: 'existing', runId });

      expect(server.puts).toBe(0);
      expect(server.body).toBe(initial);
      expect(server.values(iri, statusPredicate)).toEqual([status]);
      expect(server.values(iri, 'urn:untouched')).toEqual(['preserve this field']);
      expect(server.values(`${documentUrl}#two`, statusPredicate)).toEqual(['queued']);
      expect(server.values(`${documentUrl}#step`, 'urn:message')).toEqual(['preserve this step']);
    },
  );

  it('creates only the exact Run subject and preserves neighboring records', async () => {
    // The document already holds another Run and an unrelated node, but the
    // canonical subject is absent; the recovery write must add just that one.
    const initial = `
<${documentUrl}#two> a <${Run.config.type}>; <${statusPredicate}> "running"; <urn:untouched> "keep".
<${documentUrl}#step> <urn:message> "preserve this step".
`;
    const server = documentServer(initial);
    const actor = client(server.makeFetch());

    await expect(actor.store.createQueuedRunIfAbsent(queuedRun(), actor.context))
      .resolves.toEqual({ outcome: 'created', runId });

    expect(server.puts).toBe(1);
    expect(server.values(iri, statusPredicate)).toEqual(['queued']);
    expect(server.values(iri, threadPredicate)).toEqual([threadIri]);
    expect(server.values(`${documentUrl}#two`, statusPredicate)).toEqual(['running']);
    expect(server.values(`${documentUrl}#two`, 'urn:untouched')).toEqual(['keep']);
    expect(server.values(`${documentUrl}#step`, 'urn:message')).toEqual(['preserve this step']);
  });

  it('refuses to create a Run that is not canonical queued state', async () => {
    const server = documentServer(undefined);
    const actor = client(server.makeFetch());

    await expect(actor.store.createQueuedRunIfAbsent(queuedRun({ status: 'running' }), actor.context))
      .rejects.toThrow('only creates a queued Run');
    await expect(actor.store.createQueuedRunIfAbsent(queuedRun({ id: 'runs.ttl#not-canonical' }), actor.context))
      .rejects.toThrow('Run id must be a complete Run resource id');
    expect(server.puts).toBe(0);
  });
});
