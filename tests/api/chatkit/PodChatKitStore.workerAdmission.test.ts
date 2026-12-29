import { describe, expect, it, vi } from 'vitest';
import { Parser } from 'n3';
import { drizzle } from '@undefineds.co/drizzle-solid';
import { PodChatKitStore } from '../../../src/api/chatkit/pod-store';
import { InMemoryStore, type StoreContext } from '../../../src/api/chatkit/store';
import { Task } from '../../../src/api/tasks/schema';
import type { TaskRecordData } from '../../../src/api/tasks/store';

const pod = 'https://pod.test/alice/';
const documentUrl = `${pod}.data/task/index.ttl`;
const id = 'index.ttl#worker_one';
const iri = `${documentUrl}#worker_one`;
const digest = 'a'.repeat(64);
const task = (): TaskRecordData => ({
  id, title: 'Worker task', prompt: 'Verify the report', thread: 'task/worker_one/index.ttl#thread',
  workspace: `${pod}work/`, runner: 'pi:pi', status: 'active', triggerKind: 'once',
  workKey: 'report_1', workDigest: digest,
  metadata: { parentTaskId: 'index.ttl#parent', agentRole: 'worker' }, createdAt: 1, updatedAt: 1,
});
const sibling = `<${documentUrl}#sibling> <urn:fixture> "keep sibling".`;
const existing = `<${iri}> <urn:fixture> "do not overwrite even an untyped subject".`;
const predicate = (key: keyof typeof Task.columns) => Task.columns[key].options.predicate!;

function fixture(initial: string | null = sibling, concurrent?: string) {
  let body = initial ?? undefined;
  let version = initial === null ? 0 : 1;
  let puts = 0;
  let conflicts = 0;
  let loseResponse = false;
  let validator: string | undefined;
  const fetcher = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
    if (init?.method === 'PUT') {
      puts += 1;
      if (concurrent !== undefined) { body = concurrent; concurrent = undefined; version += 1; }
      const headers = new Headers(init.headers);
      if (body === undefined ? headers.get('if-none-match') !== '*' : headers.get('if-match') !== `"${version}"`) {
        conflicts += 1;
        return new Response(null, { status: 412 });
      }
      body = String(init.body); version += 1;
      if (loseResponse) { loseResponse = false; throw new Error('fixture lost committed response'); }
      return new Response(null, { status: 204 });
    }
    if (body === undefined) return new Response(null, { status: 404 });
    return new Response(body, { headers: { 'content-type': 'text/turtle', etag: validator ?? `"${version}"` } });
  }) as typeof fetch;
  const db = drizzle({ fetch: fetcher, info: { webId: `${pod}profile/card#me`, isLoggedIn: true } } as never,
    { schema: { task: Task } });
  const context: StoreContext = { userId: 'fixture-owner', _cachedDb: db,
    _cachedFetch: fetcher, _cachedPodBaseUrl: pod };
  const store = new PodChatKitStore({});
  return { store, context, db, fetcher, get body() { return body; }, get puts() { return puts; },
    get conflicts() { return conflicts; },
    loseNextResponse() { loseResponse = true; },
    setValidator(value: string) { validator = value; },
    values(subject: string, field: keyof typeof Task.columns) {
      return new Parser({ baseIRI: documentUrl }).parse(body ?? '')
        .filter(quad => quad.subject.value === subject && quad.predicate.value === predicate(field))
        .map(quad => quad.object.value);
    },
  };
}

describe('Pod worker admission', () => {
  it('creates only the exact missing Task while retaining other subjects', async () => {
    const f = fixture();
    expect(await f.store.admitWorkerTask(task(), f.context)).toBe('created');
    expect(f.values(iri, 'workKey')).toEqual(['report_1']);
    expect(f.values(iri, 'workDigest')).toEqual([digest]);
    expect(f.body).toContain('keep sibling');
    expect(f.puts).toBe(1);
  });

  it('creates a missing document with If-None-Match', async () => {
    const f = fixture(null);
    expect(await f.store.admitWorkerTask(task(), f.context)).toBe('created');
    expect(f.puts).toBe(1);
    expect(f.values(iri, 'workKey')).toEqual(['report_1']);
  });

  it('never overwrites any pre-existing exact subject', async () => {
    const f = fixture(existing);
    const proposed = task(); const before = structuredClone(proposed);
    expect(await f.store.admitWorkerTask(proposed, f.context)).toBe('existing');
    expect(f.body).toBe(existing); expect(f.puts).toBe(0); expect(proposed).toEqual(before);
  });

  it('rereads a conflict and returns existing without replaying the stale insert', async () => {
    const f = fixture(sibling, sibling + existing);
    expect(await f.store.admitWorkerTask(task(), f.context)).toBe('existing');
    expect(f.conflicts).toBe(1); expect(f.puts).toBe(1);
    expect(f.body).toBe(sibling + existing);
  });

  it('retries a sibling-only conflict without dropping that sibling', async () => {
    const f = fixture(sibling, sibling + `<${documentUrl}#new> <urn:fixture> "concurrent sibling".`);
    expect(await f.store.admitWorkerTask(task(), f.context)).toBe('created');
    expect(f.conflicts).toBe(1); expect(f.puts).toBe(2);
    expect(f.body).toContain('concurrent sibling');
    expect(f.values(iri, 'workKey')).toEqual(['report_1']);
  });

  it('leaves an uncertain committed write for the caller to reconcile', async () => {
    const f = fixture(); f.loseNextResponse();
    const proposed = task(); const before = structuredClone(proposed);
    await expect(f.store.admitWorkerTask(proposed, f.context)).rejects.toThrow('lost committed response');
    expect(proposed).toEqual(before);
    expect(f.puts).toBe(1);
    expect(await f.store.admitWorkerTask(proposed, f.context)).toBe('existing');
    expect(f.puts).toBe(1);
  });

  it.each(['', 'W/"1"'])('rejects a missing or weak ETag %s', async value => {
    const f = fixture(); f.setValidator(value);
    await expect(f.store.admitWorkerTask(task(), f.context)).rejects.toThrow('strong document ETag');
    expect(f.puts).toBe(0);
  });

  it('accepts an authoritative full parent IRI and rejects a foreign Pod parent', async () => {
    const f = fixture();
    expect(await f.store.admitWorkerTask({ ...task(),
      metadata: { agentRole: 'worker', parentTaskId: `${documentUrl}#parent` } }, f.context)).toBe('created');
    const other = fixture();
    await expect(other.store.admitWorkerTask({ ...task(),
      metadata: { agentRole: 'worker', parentTaskId: 'https://foreign.test/.data/task/index.ttl#parent' } },
    other.context)).rejects.toThrow();
    expect(other.puts).toBe(0);
  });
});

describe.each(['memory', 'pod'] as const)('%s worker admission validation', backend => {
  it.each([
    { workKey: '' }, { workKey: ' spaced' }, { workKey: 'nested/key' }, { workKey: 'a'.repeat(129) },
    { workDigest: undefined }, { workDigest: 'A'.repeat(64) }, { workDigest: 'a'.repeat(63) },
    { metadata: { agentRole: 'superagent', parentTaskId: 'index.ttl#parent' } },
    { metadata: { agentRole: 'worker', parentTaskId: id } },
    { metadata: { agentRole: 'worker', parentTaskId: 'not-a-task' } },
    { triggerKind: 'interval' as const },
  ])('rejects invalid admission %j before writing', async patch => {
    const f = fixture();
    const store = backend === 'memory' ? new InMemoryStore() : f.store;
    await expect(store.admitWorkerTask({ ...task(), ...patch }, f.context)).rejects.toThrow();
    expect(f.puts).toBe(0);
    if (backend === 'memory') await expect(store.loadTask(id, f.context)).rejects.toThrow('Task not found');
  });
});

describe('in-memory worker identity', () => {
  it('creates once and preserves the winner for concurrent retries', async () => {
    const store = new InMemoryStore(); const context = { userId: 'fixture-owner' };
    const results = await Promise.all([
      store.admitWorkerTask(task(), context),
      store.admitWorkerTask({ ...task(), prompt: 'different losing proposal', workDigest: 'b'.repeat(64) }, context),
    ]);
    expect(results).toEqual(['created', 'existing']);
    expect(await store.loadTask(id, context)).toMatchObject({ prompt: task().prompt, workKey: task().workKey, workDigest: digest });
  });

  it('preserves work bindings on ordinary old snapshots and refuses forged changes', async () => {
    const store = new InMemoryStore(); const context = { userId: 'fixture-owner' };
    await store.admitWorkerTask(task(), context);
    const stale = { ...task(), workKey: undefined, workDigest: undefined, title: 'Updated title' };
    await store.saveTask(stale, context);
    expect(await store.loadTask(id, context)).toMatchObject({ title: 'Updated title', workKey: 'report_1', workDigest: digest });
    await expect(store.saveTask({ ...task(), workKey: 'forged' }, context)).rejects.toThrow();
    await expect(store.saveTask({ ...task(), workDigest: 'b'.repeat(64) }, context)).rejects.toThrow();
    expect(await store.loadTask(id, context)).toMatchObject({ workKey: 'report_1', workDigest: digest });
  });

  it('requires admission instead of forging a new binding through ordinary save', async () => {
    const store = new InMemoryStore();
    await expect(store.saveTask(task(), { userId: 'fixture-owner' })).rejects.toThrow();
  });
});

describe('Pod ordinary Task saves retain trusted bindings', () => {
  it('maps binding fields on load and excludes them from ordinary updates', async () => {
    const f = fixture(existing);
    vi.spyOn(f.db, 'findById').mockResolvedValue({ id, status: 'active', workKey: 'report_1', workDigest: digest } as never);
    const update = vi.spyOn(f.db, 'updateById').mockResolvedValue(undefined as never);
    const stale = { ...task(), workKey: undefined, workDigest: undefined };
    await f.store.saveTask(stale, f.context);
    const values = update.mock.calls[0][2];
    expect(values).not.toHaveProperty('workKey'); expect(values).not.toHaveProperty('workDigest');
    expect(await f.store.loadTask(id, f.context)).toMatchObject({ workKey: 'report_1', workDigest: digest });
    await expect(f.store.saveTask({ ...task(), workDigest: 'b'.repeat(64) }, f.context)).rejects.toThrow();
    expect(update).toHaveBeenCalledTimes(1);
  });

  it('cannot install a binding through ordinary save on a missing Task', async () => {
    const f = fixture();
    vi.spyOn(f.db, 'findById').mockResolvedValue(null);
    const insert = vi.spyOn(f.db, 'insert');
    await expect(f.store.saveTask(task(), f.context)).rejects.toThrow();
    expect(insert).not.toHaveBeenCalled();
  });
});
