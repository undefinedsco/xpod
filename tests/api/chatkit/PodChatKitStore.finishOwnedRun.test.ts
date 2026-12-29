import { describe, expect, it, vi } from 'vitest';
import { Parser } from 'n3';
import { drizzle } from '@undefineds.co/drizzle-solid';
import { PodChatKitStore } from '../../../src/api/chatkit/pod-store';
import { TaskService } from '../../../src/api/tasks/TaskService';
import { TaskAuthBindingService } from '../../../src/api/tasks/TaskAuthBinding';
import { TaskStatus, TaskTriggerKind } from '../../../src/api/tasks/schema';
import type { RunExecutionBackend } from '../../../src/api/runs/RunExecutionBackend';
import { InMemoryStore, type StoreContext } from '../../../src/api/chatkit/store';
import { Run } from '../../../src/api/runs/schema';
import type { RunRecordData } from '../../../src/api/runs/store';

const pod = 'https://pod.test/';
const id = 'task/work/2026/10/01/runs.ttl#one';
const iri = `${pod}.data/${id}`;
const proposedRun = (): RunRecordData => ({
  id, thread: 'task/work/index.ttl#thread', workspace: `${pod}work/`,
  runner: 'pi:pi', status: 'completed', createdAt: 1, updatedAt: 3, completedAt: 3,
});
const seed = (status = 'running', owner: string | null = 'worker', cancelled = false, iri = `${pod}.data/${id}`) => [
  `<${iri}> a <${Run.config.type}>; <${Run.columns.status.options.predicate}> "${status}".`,
  owner === null ? '' : `<${iri}> <${Run.columns.leaseOwner.options.predicate}> "${owner}".`,
  cancelled ? `<${iri}> <${Run.columns.cancelRequestedAt.options.predicate}> "1970-01-01T00:00:02.000Z"^^<http://www.w3.org/2001/XMLSchema#dateTime>.` : '',
  `<${iri}> <urn:untouched> "preserve".`,
].join('\n');

function fixture(initial: string, concurrent?: string, writeStatus = 204, lost?: 'http500' | 'reject') {
  let body = initial;
  let version = 1;
  let puts = 0;
  let reads = 0;
  let conflicts = 0;
  const authenticatedFetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
    if (init?.method === 'PUT') {
      puts += 1;
      if (concurrent !== undefined) {
        body = concurrent;
        concurrent = undefined;
        version += 1;
      }
      if (new Headers(init.headers).get('if-match') !== `"${version}"`) {
        conflicts += 1;
        return new Response(null, { status: 412 });
      }
      if (writeStatus !== 204) return new Response(null, { status: writeStatus });
      body = String(init.body);
      version += 1;
      // The Pod committed the PUT, but the caller never sees a success response.
      if (lost === 'reject') throw new TypeError('fetch failed');
      if (lost === 'http500') return new Response(null, { status: 500 });
      return new Response(null, { status: 204 });
    }
    reads += 1;
    return new Response(body, { headers: { 'content-type': 'text/turtle', etag: `"${version}"` } });
  }) as typeof fetch;
  const db = drizzle({ fetch: authenticatedFetch, info: { webId: `${pod}profile/card#me`, isLoggedIn: true } } as never,
    { schema: { run: Run } });
  const context: StoreContext = { userId: 'fixture-owner', _cachedDb: db,
    _cachedFetch: authenticatedFetch, _cachedPodBaseUrl: pod };
  const store = new PodChatKitStore({});
  const save = vi.spyOn(store, 'saveRun');
  return { store, context, save, get body() { return body; }, get puts() { return puts; },
    get reads() { return reads; }, get conflicts() { return conflicts; },
    values(predicate: string) {
      return new Parser({ baseIRI: iri.split('#')[0] }).parse(body)
        .filter(quad => quad.subject.value === iri && quad.predicate.value === predicate)
        .map(quad => quad.object.value);
    },
  };
}

describe('Pod owned Run completion', () => {
  it.each(['completed', 'failed', 'cancelled', 'waiting_input', 'waiting_runner'] as const)(
    'commits the current owner transition to %s', async status => {
      const f = fixture(seed());
      const proposed = { ...proposedRun(), status };
      expect(await f.store.finishOwnedRun(proposed, 'worker', f.context)).toBe(true);
      expect(f.values(Run.columns.status.options.predicate!)).toEqual([status]);
      expect(f.values('urn:untouched')).toEqual(['preserve']);
      expect(f.save).not.toHaveBeenCalled();
    },
  );

  it.each<[string, string | null, string]>([
    ['running', 'other', 'worker'], ['running', null, 'worker'],
    ['running', '', ''], ['running', '   ', '   '],
    ...['queued', 'completed', 'failed', 'cancelled', 'waiting_input', 'waiting_runner']
      .map((status): [string, string | null, string] => [status, 'worker', 'worker']),
  ])('refuses persisted %s / %s for %s without writing', async (status, leaseOwner, owner) => {
    const f = fixture(seed(status!, leaseOwner));
    const proposed = proposedRun();
    const snapshot = structuredClone(proposed);
    const before = f.body;
    expect(await f.store.finishOwnedRun(proposed, owner!, f.context)).toBe(false);
    expect(proposed).toEqual(snapshot);
    expect(f.body).toBe(before);
    expect(f.puts).toBe(0);
    expect(f.save).not.toHaveBeenCalled();
  });

  it.each([seed('running', 'replacement'), seed('cancelled'), seed('waiting_input')])(
    'rechecks ownership and status after a 412 without changing the proposal', async concurrent => {
      const f = fixture(seed(), concurrent);
      const proposed = proposedRun();
      const snapshot = structuredClone(proposed);
      expect(await f.store.finishOwnedRun(proposed, 'worker', f.context)).toBe(false);
      expect(f.conflicts).toBe(1);
      expect(f.reads).toBe(2);
      expect(f.puts).toBe(1);
      expect(f.body).toBe(concurrent);
      expect(proposed).toEqual(snapshot);
      expect(f.save).not.toHaveBeenCalled();
    },
  );

  it('preserves cancellation committed during a conditional write retry', async () => {
    const f = fixture(seed(), seed('running', 'worker', true));
    const proposed = { ...proposedRun(), status: 'failed' as const, error: 'late error' };
    expect(await f.store.finishOwnedRun(proposed, 'worker', f.context)).toBe(true);
    expect(f.conflicts).toBe(1);
    expect(f.puts).toBe(2);
    expect(f.values(Run.columns.status.options.predicate!)).toEqual(['cancelled']);
    expect(proposed).toMatchObject({ status: 'cancelled', cancelRequestedAt: 2 });
    expect(proposed.error).toBeUndefined();
    expect(f.save).not.toHaveBeenCalled();
  });

  it('propagates failed writes without mutation or unconditional fallback', async () => {
    const f = fixture(seed(), undefined, 403);
    const proposed = proposedRun();
    const snapshot = structuredClone(proposed);
    await expect(f.store.finishOwnedRun(proposed, 'worker', f.context)).rejects.toThrow();
    expect(proposed).toEqual(snapshot);
    expect(f.body).toBe(seed());
    expect(f.save).not.toHaveBeenCalled();
  });
});


describe('Pod completion preserves concurrent Run fields', () => {
  it('keeps the latest delivery, identity and metadata after a 412 while adding a failure diagnostic', async () => {
    const writer = fixture(seed());
    await writer.store.saveRun({ ...proposedRun(), status: 'running', leaseOwner: 'worker',
      delivery: 'https://pod.test/delivery#latest', externalRunId: 'latest-native-id',
      metadata: { control: 'latest-control', failureDiagnostic: 'old-failure' },
    }, writer.context);
    const f = fixture(seed(), writer.body);
    const proposed: RunRecordData = { ...proposedRun(), status: 'failed',
      delivery: 'https://pod.test/delivery#stale', externalRunId: 'stale-native-id',
      metadata: { control: 'stale-control', failureDiagnostic: { stage: 'finish', message: 'new-failure' } } };
    expect(await f.store.finishOwnedRun(proposed, 'worker', f.context)).toBe(true);
    expect(f.conflicts).toBe(1);
    expect(f.values(Run.columns.delivery.options.predicate!)).toEqual(['https://pod.test/delivery#latest']);
    expect(f.values(Run.columns.externalRunId.options.predicate!)).toEqual(['latest-native-id']);
    expect(f.body).toContain('latest-control');
    expect(f.body).not.toContain('stale-control');
    expect(f.body).toContain('new-failure');
    expect(f.body).not.toContain('old-failure');
    expect(f.save).not.toHaveBeenCalled();
  });
});

describe.each(['memory', 'pod'] as const)('%s guarded Run lifecycle', backend => {
  async function setup(current: RunRecordData) {
    if (backend === 'memory') {
      const store = new InMemoryStore();
      const context = { userId: 'fixture-owner' };
      await store.saveRun(current, context);
      return { store, context, read: () => store.loadRun(id, context) };
    }
    const f = fixture(seed(current.status, current.leaseOwner ?? null));
    vi.spyOn(f.store, 'loadCommittedRun').mockImplementation(async () => ({ ...current }));
    await f.store.saveRun(current, f.context);
    f.save.mockClear();
    return { ...f, read: async () => {
      const literal = (key: keyof typeof Run.columns) => f.values(Run.columns[key].options.predicate!)[0];
      return { status: literal('status'), leaseOwner: literal('leaseOwner'),
        leaseExpiresAt: literal('leaseExpiresAt') ? Date.parse(literal('leaseExpiresAt')) / 1000 : undefined,
        startedAt: literal('startedAt') ? Date.parse(literal('startedAt')) / 1000 : undefined };
    } };
  }

  it.each(['queued', 'running'] as const)('rejects an invalid completion target %s unchanged', async status => {
    const f = await setup({ ...proposedRun(), status: 'running', leaseOwner: 'worker' });
    const proposed = { ...proposedRun(), status };
    const before = structuredClone(proposed);
    expect(await f.store.finishOwnedRun(proposed, 'worker', f.context)).toBe(false);
    expect(proposed).toEqual(before);
    expect((await f.read()).status).toBe('running');
  });

  it('clears retained leases on completion', async () => {
    const f = await setup({ ...proposedRun(), status: 'running', leaseOwner: 'worker', leaseExpiresAt: 100 });
    const proposed = { ...proposedRun(), leaseOwner: 'worker', leaseExpiresAt: 100 };
    expect(await f.store.finishOwnedRun(proposed, 'worker', f.context)).toBe(true);
    expect(proposed.leaseOwner).toBeUndefined();
    expect(proposed.leaseExpiresAt).toBeUndefined();
    expect((await f.read()).leaseOwner).toBeUndefined();
  });

  it('acquires and starts an unreserved queued Run exactly once', async () => {
    const now = Math.floor(Date.now() / 1000);
    const f = await setup({ ...proposedRun(), status: 'queued' });
    const input = { runId: id, leaseOwner: 'worker', now, acquireUntil: now + 120 };
    const started = await f.store.startClaimedRun(input, f.context);
    expect(started).toMatchObject({ status: 'running', leaseOwner: 'worker', leaseExpiresAt: now + 120 });
    expect(started?.heartbeatAt).toBeGreaterThanOrEqual(now);
    expect(await f.store.startClaimedRun(input, f.context)).toBeUndefined();
  });

  it.each([
    { leaseOwner: '', acquireOffset: 120 }, { leaseOwner: '   ', acquireOffset: 120 },
    { leaseOwner: 'worker', acquireOffset: 0 }, { leaseOwner: 'worker', acquireOffset: -1 },
  ])('rejects invalid immediate acquisition %j', async value => {
    const now = Math.floor(Date.now() / 1000);
    const f = await setup({ ...proposedRun(), status: 'queued' });
    expect(await f.store.startClaimedRun({ runId: id, leaseOwner: value.leaseOwner, now,
      acquireUntil: now + value.acquireOffset }, f.context)).toBeUndefined();
    expect((await f.read()).status).toBe('queued');
  });

  it.each(['worker', 'other'])('never steals an active reservation from %s', async leaseOwner => {
    const now = Math.floor(Date.now() / 1000);
    const f = await setup({ ...proposedRun(), status: 'queued', leaseOwner, leaseExpiresAt: now + 120 });
    expect(await f.store.startClaimedRun({ runId: id, leaseOwner: 'worker', now,
      acquireUntil: now + 120 }, f.context)).toBeUndefined();
    expect((await f.read()).status).toBe('queued');
  });

  it('keeps reserved start strict and accepts the matching active lease', async () => {
    const now = Math.floor(Date.now() / 1000);
    const f = await setup({ ...proposedRun(), status: 'queued', leaseOwner: 'worker', leaseExpiresAt: now + 120 });
    expect(await f.store.startClaimedRun({ runId: id, leaseOwner: 'other', now }, f.context)).toBeUndefined();
    expect(await f.store.startClaimedRun({ runId: id, leaseOwner: 'worker', now }, f.context))
      .toMatchObject({ status: 'running', leaseOwner: 'worker' });
  });

  it('refuses immediate acquisition after a recorded start', async () => {
    const now = Math.floor(Date.now() / 1000);
    const f = await setup({ ...proposedRun(), status: 'queued', startedAt: now - 10 });
    expect(await f.store.startClaimedRun({ runId: id, leaseOwner: 'worker', now,
      acquireUntil: now + 120 }, f.context)).toBeUndefined();
    expect((await f.read()).status).toBe('queued');
  });
});

it('preserves waiting fields and latest approval metadata after a 412', async () => {
  const writer = fixture(seed());
  await writer.store.saveRun({ ...proposedRun(), status: 'running', leaseOwner: 'worker',
    metadata: { control: 'latest-control', approval: 'latest-approval',
      waitingTool: { itemId: 'tool-one', approval: 'latest-tool-approval' } },
  }, writer.context);
  const f = fixture(seed(), writer.body);
  const proposed: RunRecordData = { ...proposedRun(), status: 'waiting_input',
    metadata: { control: 'stale-control', approval: 'stale-approval', assistantItemId: 'assistant-one',
      waitingTool: { itemId: 'tool-one', requestId: 'request-one', name: 'steer', approval: 'stale-tool-approval' } } };
  expect(await f.store.finishOwnedRun(proposed, 'worker', f.context)).toBe(true);
  expect(f.conflicts).toBe(1);
  expect(f.body).toContain('assistant-one');
  expect(f.body).toContain('request-one');
  expect(f.body).toContain('latest-tool-approval');
  expect(f.body).toContain('latest-approval');
  expect(f.body).toContain('latest-control');
  expect(f.body).not.toContain('stale-');
});

it('rechecks an immediate acquisition after another writer reserves the Run', async () => {
  const now = Math.floor(Date.now() / 1000);
  const writer = fixture(seed('queued', null));
  await writer.store.saveRun({ ...proposedRun(), status: 'queued', leaseOwner: 'other', leaseExpiresAt: now + 120 }, writer.context);
  const f = fixture(seed('queued', null), writer.body);
  vi.spyOn(f.store, 'loadCommittedRun').mockResolvedValue({ ...proposedRun(), status: 'queued' });
  expect(await f.store.startClaimedRun({ runId: id, leaseOwner: 'worker', now, acquireUntil: now + 120 }, f.context))
    .toBeUndefined();
  expect(f.conflicts).toBe(1);
  expect(f.puts).toBe(1);
  expect(f.values(Run.columns.leaseOwner.options.predicate!)).toEqual(['other']);
});

it('merges waiting metadata in memory without reverting current approval details', async () => {
  const store = new InMemoryStore();
  const context = { userId: 'fixture-owner' };
  await store.saveRun({ ...proposedRun(), status: 'running', leaseOwner: 'worker',
    metadata: { approval: 'latest-approval', control: 'latest-control',
      waitingTool: { itemId: 'tool-one', approval: 'latest-tool-approval' } },
  }, context);
  const proposed: RunRecordData = { ...proposedRun(), status: 'waiting_input',
    metadata: { approval: 'stale-approval', control: 'stale-control', assistantItemId: 'assistant-one',
      waitingTool: { itemId: 'tool-one', requestId: 'request-one', approval: 'stale-tool-approval' } } };
  expect(await store.finishOwnedRun(proposed, 'worker', context)).toBe(true);
  expect((await store.loadRun(id, context)).metadata).toEqual({
    approval: 'latest-approval', control: 'latest-control', assistantItemId: 'assistant-one',
    waitingTool: { itemId: 'tool-one', requestId: 'request-one', approval: 'latest-tool-approval' },
  });
});

it.each(['waiting_input', 'completed'] as const)('does not restore waiting metadata after cancellation when finishing %s', async status => {
  const writer = fixture(seed());
  await writer.store.saveRun({ ...proposedRun(), status: 'running', leaseOwner: 'worker', cancelRequestedAt: 2,
    metadata: { approval: 'latest-approval' },
  }, writer.context);
  const f = fixture(seed(), writer.body);
  const proposed: RunRecordData = { ...proposedRun(), status,
    metadata: { assistantItemId: 'stale-assistant', waitingTool: { itemId: 'stale-tool' } } };
  expect(await f.store.finishOwnedRun(proposed, 'worker', f.context)).toBe(true);
  expect(proposed.status).toBe('cancelled');
  expect(f.body).toContain('latest-approval');
  expect(f.body).not.toContain('stale-assistant');
  expect(f.body).not.toContain('stale-tool');
});

describe.each(['memory', 'pod'] as const)('%s approval session preservation', backend => {
  it.each([undefined, 'latest-session'])('persists the new session key without replacing %s', async existingKey => {
    const current: RunRecordData = { ...proposedRun(), status: 'running', leaseOwner: 'worker',
      metadata: existingKey ? { approvalSessionKey: existingKey } : {} };
    const writer = fixture(seed());
    await writer.store.saveRun(current, writer.context);
    const f = fixture(seed(), writer.body);
    const store = backend === 'memory' ? new InMemoryStore() : f.store;
    if (backend === 'memory') await store.saveRun(current, f.context);
    const proposed: RunRecordData = { ...proposedRun(), status: 'waiting_input',
      metadata: { approvalSessionKey: 'new-session', assistantItemId: 'assistant-one',
        waitingTool: { itemId: 'tool-one', approval: 'https://pod.test/approval#one' } } };
    expect(await store.finishOwnedRun(proposed, 'worker', f.context)).toBe(true);
    expect(proposed.metadata?.approvalSessionKey).toBe(existingKey ?? 'new-session');
    if (backend === 'memory') {
      expect((await store.loadRun(id, f.context)).metadata?.approvalSessionKey).toBe(existingKey ?? 'new-session');
    } else {
      expect(f.conflicts).toBe(1);
      expect(f.body).toContain(existingKey ?? 'new-session');
      if (existingKey) expect(f.body).not.toContain('new-session');
    }
  });
});


describe('Pod owned Run completion with an unknown write outcome', () => {
  const finished = () => ({ ...proposedRun(), status: 'failed' as const, error: 'boom', heartbeatAt: 3 });

  it.each(['http500', 'reject'] as const)('confirms its own committed write after %s', async lost => {
    const f = fixture(seed(), undefined, 204, lost);
    const proposed = finished();
    expect(await f.store.finishOwnedRun(proposed, 'worker', f.context)).toBe(true);
    expect(f.puts).toBe(1); // never replays the write
    expect(f.values(Run.columns.status.options.predicate!)).toEqual(['failed']);
    expect(proposed).toMatchObject({ status: 'failed', error: 'boom', leaseOwner: undefined });
  });

  it('still surfaces the failure when the write did not commit', async () => {
    const f = fixture(seed(), undefined, 503);
    const proposed = finished();
    const snapshot = structuredClone(proposed);
    await expect(f.store.finishOwnedRun(proposed, 'worker', f.context)).rejects.toThrow('503');
    expect(f.puts).toBe(1);
    expect(f.body).toBe(seed());
    expect(proposed).toEqual(snapshot);
  });
});


describe('Task outcome after a Pod write whose response was lost', () => {
  it.each(['http500', 'reject'] as const)('syncs the Task and notifies once when the PUT committed then %s', async lost => {
    const store = new InMemoryStore<StoreContext>();
    const pods = new Map<string, ReturnType<typeof fixture>>();
    vi.spyOn(store, 'finishOwnedRun').mockImplementation(async (proposed, owner, ctx) => {
      let pod = pods.get(proposed.id);
      if (!pod) pods.set(proposed.id, pod = fixture(seed('running', owner, false, `https://pod.test/.data/${proposed.id}`), undefined, 204, lost));
      const ok = await pod.store.finishOwnedRun(proposed, owner, pod.context);
      if (ok) await store.saveRun({ ...proposed }, ctx);
      return ok;
    });
    const onRunFinished = vi.fn(async () => undefined);
    const backend: RunExecutionBackend = { async *start() { yield { type: 'text' as const, text: 'done' }; } };
    const service = new TaskService({ store, executionBackend: backend, onRunFinished });
    const context = { userId: 'u1', auth: { type: 'solid' as const, webId: 'http://localhost/alice/profile/card#me',
      clientId: 'client', clientSecret: 'secret' } };
    const authBinding = await new TaskAuthBindingService({ repository: store }).createBinding({}, context);
    const result = await service.createTask({ title: 'Lost response', prompt: 'work', workspace: `file://localhost${process.cwd()}`,
      runner: 'pi:pi', triggerKind: TaskTriggerKind.ONCE, authBinding }, context);
    expect(result.run?.status).toBe('completed');
    expect((await store.loadTask(result.task.id, context)).status).toBe(TaskStatus.COMPLETED);
    expect(onRunFinished).toHaveBeenCalledTimes(1);
    expect(onRunFinished).toHaveBeenCalledWith(expect.objectContaining({ status: 'completed' }), expect.anything());
    expect([...pods.values()].map(pod => pod.puts)).toEqual([1]);
  });
});
