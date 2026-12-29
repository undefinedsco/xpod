import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Parser, Writer, DataFactory } from 'n3';
import { drizzle } from '@undefineds.co/drizzle-solid';
import { deliveryResource } from '@undefineds.co/models';
import { PodChatKitStore } from '../../../src/api/chatkit/pod-store';
import type { StoreContext } from '../../../src/api/chatkit/store';
import { Task } from '../../../src/api/tasks/schema';
import { Thread } from '../../../src/api/chatkit/schema';
import { type SupervisorControlOperation } from '../../../src/api/runs/SuperAgentControl';

const pod = 'https://pod.test/alice/';
const taskId = 'index.ttl#parent';
const taskIri = `${pod}.data/task/${taskId}`;
const threadId = 'task/parent/index.ttl#thread';
const now = new Date('2026-12-01T00:00:00.000Z');
const fence = { instanceId: 'first', generation: 1 };
type Loss = 'committed' | 'uncommitted' | 'read-fails' | 'weak-read' | 'server-error';

function fixture() {
  let body: string | undefined;
  let documentUrl = '';
  let version = 0;
  let reads = 0;
  let puts = 0;
  let conflicts = 0;
  let loss: Loss | undefined;
  let failRead = false;
  let weakRead = false;
  let conflict: (() => void | Promise<void>) | undefined;
  const fetcher = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    documentUrl = String(url);
    if (init?.method === 'PUT') {
      puts += 1;
      if (conflict) { const action = conflict; conflict = undefined; await action(); version += 1; }
      const headers = new Headers(init.headers);
      if (body === undefined ? headers.get('if-none-match') !== '*' : headers.get('if-match') !== `"${version}"`) {
        conflicts += 1; return new Response(null, { status: 412 });
      }
      const losing = loss; loss = undefined;
      if (losing !== 'uncommitted') { body = String(init.body); version += 1; }
      if (losing) {
        failRead = losing === 'read-fails'; weakRead = losing === 'weak-read';
        if (losing === 'server-error') return new Response(null, { status: 503 });
        throw new Error('fixture uncertain PUT response');
      }
      return new Response(null, { status: 204 });
    }
    reads += 1;
    if (failRead) throw new Error('fixture confirmation read failed');
    if (body === undefined) return new Response(null, { status: 404 });
    return new Response(body, { headers: {
      'content-type': 'text/turtle', etag: weakRead ? 'W/"current"' : `"${version}"`,
    } });
  }) as typeof fetch;
  const db = drizzle({ fetch: fetcher, info: { webId: `${pod}profile/card#me`, isLoggedIn: true } } as never,
    { podUrl: pod, schema: { task: Task, thread: Thread, delivery: deliveryResource } });
  vi.spyOn(db, 'findById').mockResolvedValue({ id: taskId, createdAt: now } as never);
  vi.spyOn(db, 'findByIri').mockResolvedValue({ id: threadId, parent: taskIri } as never);
  const context: StoreContext = { userId: 'fixture-owner', _cachedDb: db, _cachedFetch: fetcher, _cachedPodBaseUrl: pod };
  const store = new PodChatKitStore({});
  vi.spyOn(store as unknown as { openCommittedReadDb(context: StoreContext): Promise<typeof db> }, 'openCommittedReadDb')
    .mockResolvedValue(db);
  const quads = () => new Parser({ baseIRI: documentUrl }).parse(body ?? '');
  return {
    control: (operation: SupervisorControlOperation) => store.applySuperAgentControl({ taskId, threadId, operation }, context),
    get reads() { return reads; }, get puts() { return puts; }, get conflicts() { return conflicts; },
    loseNext(mode: Loss) { loss = mode; },
    conflictNext(action: () => void | Promise<void>) { conflict = action; },
    values(field: 'leaseExpiresAt' | 'recoveryPending') {
      return quads().filter(q => q.predicate.value === deliveryResource.columns[field].options.predicate)
        .map(q => q.object.value);
    },
    journal() {
      for (const q of quads()) {
        if (q.object.termType !== 'Literal') continue;
        try {
          const parsed = JSON.parse(q.object.value);
          if (parsed?.current && Array.isArray(parsed.entries)) return parsed;
        } catch { /* Other RDF literals are not the control journal. */ }
      }
      throw new Error('Missing control journal');
    },
    async removeLeaseAndForgeJournal() {
      const rows = quads().filter(q => q.predicate.value !== deliveryResource.columns.leaseExpiresAt.options.predicate &&
        q.predicate.value !== deliveryResource.columns.recoveryPending.options.predicate).map(q => {
        if (q.object.termType !== 'Literal') return q;
        try {
          const parsed = JSON.parse(q.object.value);
          if (parsed?.current && Array.isArray(parsed.entries)) {
            return DataFactory.quad(q.subject, q.predicate,
              DataFactory.literal(JSON.stringify({ ...parsed, leaseExpiresAt: '2099-01-01T00:00:00.000Z' }), q.object.datatype));
          }
        } catch { /* Preserve non-journal RDF literals. */ }
        return q;
      });
      const writer = new Writer();
      writer.addQuads(rows);
      body = await new Promise<string>((resolve, reject) => writer.end((error, value) => error ? reject(error) : resolve(value)));
      version += 1;
    },
  };
}

beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(now); });
afterEach(() => { vi.useRealTimers(); });

describe('Pod controller lease storage', () => {
  it('writes the server lease and recovery flag only as Delivery fields', async () => {
    const f = fixture();
    expect(await f.control({ type: 'claim', instanceId: 'first' })).toMatchObject({ status: 'current', current: fence });
    expect(f.values('leaseExpiresAt')).toEqual(['2026-12-01T00:02:00.000Z']);
    expect(f.values('recoveryPending')).toEqual(['false']);
    expect(f.journal()).not.toHaveProperty('leaseExpiresAt');
    expect(f.journal()).not.toHaveProperty('recoveryPending');
  });

  it('recomputes renewal time after a 412 using the new server clock', async () => {
    const f = fixture(); await f.control({ type: 'claim', instanceId: 'first' });
    vi.setSystemTime(new Date(now.getTime() + 10_000));
    f.conflictNext(() => { vi.setSystemTime(new Date(now.getTime() + 40_000)); });
    expect(await f.control({ type: 'renew', from: fence })).toMatchObject({ status: 'current', current: fence });
    expect(f.conflicts).toBe(1);
    expect(f.values('leaseExpiresAt')).toEqual(['2026-12-01T00:02:40.000Z']);
  });

  it('allows a new claimant only through the generation-changing conditional write after expiry', async () => {
    const f = fixture(); await f.control({ type: 'claim', instanceId: 'first' });
    vi.setSystemTime(new Date(now.getTime() + 121_000));
    expect(await f.control({ type: 'claim', instanceId: 'second' }))
      .toMatchObject({ status: 'current', current: { instanceId: 'second', generation: 2 } });
    expect(f.values('recoveryPending')).toEqual(['true']);
    expect(f.journal().current).toEqual({ instanceId: 'second', generation: 2 });
  });

  it('refuses an expired controller action without writing', async () => {
    const f = fixture(); await f.control({ type: 'claim', instanceId: 'first' });
    vi.setSystemTime(new Date(now.getTime() + 121_000));
    const puts = f.puts;
    expect(await f.control({ type: 'admit', from: fence, actionId: 'work', action: 'dispatch', digest: 'a'.repeat(64) }))
      .toMatchObject({ status: 'refused' });
    expect(f.puts).toBe(puts);
  });

  it('does not treat metadata-only expiry as a lease on a legacy Delivery', async () => {
    const f = fixture(); await f.control({ type: 'claim', instanceId: 'first' });
    await f.removeLeaseAndForgeJournal();
    const puts = f.puts;
    expect(await f.control({ type: 'claim', instanceId: 'second' })).toMatchObject({ status: 'refused' });
    expect(f.puts).toBe(puts);
  });

  it.each(['committed', 'server-error'] as const)('confirms a %s unknown PUT with one strong-ETag read and no replay', async mode => {
    const f = fixture(); f.loseNext(mode);
    expect(await f.control({ type: 'claim', instanceId: 'first' })).toMatchObject({ status: 'current', current: fence });
    expect(f.puts).toBe(1);
    expect(f.reads).toBe(2);
    expect(f.values('leaseExpiresAt')).toEqual(['2026-12-01T00:02:00.000Z']);
    expect(f.journal()).not.toHaveProperty('leaseExpiresAt');
  });

  it.each(['uncommitted', 'read-fails', 'weak-read'] as const)('fails closed after %s uncertainty without replay', async mode => {
    const f = fixture(); f.loseNext(mode);
    await expect(f.control({ type: 'claim', instanceId: 'first' })).rejects.toThrow();
    expect(f.puts).toBe(1);
    expect(f.reads).toBe(2);
  });

  it('confirms an uncertain update of an existing Delivery, including the exact new lease', async () => {
    const f = fixture(); await f.control({ type: 'claim', instanceId: 'first' });
    vi.setSystemTime(new Date(now.getTime() + 30_000));
    const reads = f.reads; const puts = f.puts;
    f.loseNext('committed');
    expect(await f.control({ type: 'renew', from: fence })).toMatchObject({ status: 'current', current: fence });
    expect(f.puts - puts).toBe(1); expect(f.reads - reads).toBe(2);
    expect(f.values('leaseExpiresAt')).toEqual(['2026-12-01T00:02:30.000Z']);
  });

  it('does not mistake the old same-owner journal for an uncommitted renewal', async () => {
    const f = fixture(); await f.control({ type: 'claim', instanceId: 'first' });
    vi.setSystemTime(new Date(now.getTime() + 30_000));
    const reads = f.reads; const puts = f.puts;
    f.loseNext('uncommitted');
    await expect(f.control({ type: 'renew', from: fence })).rejects.toThrow();
    expect(f.puts - puts).toBe(1); expect(f.reads - reads).toBe(2);
    expect(f.values('leaseExpiresAt')).toEqual(['2026-12-01T00:02:00.000Z']);
  });
});


it('rereads a competing takeover after a 412 instead of publishing two generations', async () => {
  const f = fixture(); await f.control({ type: 'claim', instanceId: 'first' });
  vi.setSystemTime(new Date(now.getTime() + 121_000));
  f.conflictNext(async () => {
    expect(await f.control({ type: 'claim', instanceId: 'winner' }))
      .toMatchObject({ status: 'current', current: { instanceId: 'winner', generation: 2 } });
  });
  expect(await f.control({ type: 'claim', instanceId: 'loser' }))
    .toMatchObject({ status: 'refused', current: { instanceId: 'winner', generation: 2 } });
  expect(f.conflicts).toBe(1);
  expect(f.journal().current).toEqual({ instanceId: 'winner', generation: 2 });
});

it('does not confirm an uncommitted action from an otherwise matching live lease', async () => {
  const f = fixture(); await f.control({ type: 'claim', instanceId: 'first' });
  const reads = f.reads; const puts = f.puts;
  f.loseNext('uncommitted');
  await expect(f.control({ type: 'admit', from: fence, actionId: 'work', action: 'dispatch', digest: 'a'.repeat(64) }))
    .rejects.toThrow();
  expect(f.puts - puts).toBe(1); expect(f.reads - reads).toBe(2);
  expect(f.journal().entries).toEqual([]);
});
