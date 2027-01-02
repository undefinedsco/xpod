import { describe, expect, it } from 'vitest';
import { InMemoryHostSessionCatalogStore, RedisHostSessionCatalogStore, type HostSessionCatalogEntry } from '../../src/api/service/host-sessions/catalog';

function entry(id: number, owner = 'owner-a'): HostSessionCatalogEntry {
  return {
    sessionKey: `key-${id}`, ownerWebId: owner, podUrl: 'https://pod.example/',
    harnessId: 'codex', harnessName: 'Codex', nativeSessionId: `native-${id}`,
    title: 'same title', deviceId: `device-${id % 2}`, hostId: 'host', hostName: 'host',
    status: 'completed', sessionStatus: 'completed', resumable: true, canTakeover: true,
    canFork: true, messageCount: 0, createdAt: '2027-01-01T00:00:00Z',
    updatedAt: '2027-01-01T00:00:00Z', syncedAt: '2027-01-01T00:00:00Z',
    surfaceRole: 'worker', hideableAsWorker: true, source: 'host-harness',
  };
}

describe('host session catalog paging', () => {
  it('finds the 201st same-time entry across devices with stable identities', async () => {
    const store = new InMemoryHostSessionCatalogStore();
    await store.upsertBatch('owner-a', Array.from({ length: 201 }, (_, i) => entry(i)));
    const first = await store.listPage('owner-a', {}, { mode: 'latest', podUrl: 'https://pod.example/', limit: 200 });
    const second = await store.listPage('owner-a', {}, { mode: 'before', podUrl: 'https://pod.example/', cursor: first.pageInfo.nextCursor!, limit: 200 });
    expect(first.sessions).toHaveLength(200);
    expect(second.sessions).toHaveLength(1);
    expect(new Set([...first.sessions, ...second.sessions].map((x) => x.sessionKey)).size).toBe(201);
    expect(second.pageInfo.hasOlder).toBe(false);
  });
  it('rejects malformed, cross-owner, cross-filter and stale cursors', async () => {
    const store = new InMemoryHostSessionCatalogStore();
    await store.upsertBatch('owner-a', [entry(1), entry(2), entry(3)]);
    await store.upsertBatch('owner-b', [entry(1, 'owner-b'), entry(2, 'owner-b')]);
    const page = await store.listPage('owner-a', {}, { mode: 'latest', podUrl: 'https://pod.example/', limit: 1 });
    const cursor = page.pageInfo.nextCursor!;
    for (const [owner, filter, bad] of [['owner-a', {}, 'bad'], ['owner-b', {}, cursor], ['owner-a', { device: 'device-1' }, cursor]] as const) {
      await expect(store.listPage(owner, filter, { mode: 'before', podUrl: 'https://pod.example/', cursor: bad, limit: 1 })).rejects.toThrow('cursor_invalid');
    }
    await expect(store.listPage('owner-a', {}, { mode: 'before', podUrl: 'https://other.example/', cursor, limit: 1 })).rejects.toThrow('cursor_invalid');
    await store.upsertBatch('owner-a', [{ ...page.sessions[0], updatedAt: '2028-01-01T00:00:00Z' }]);
    await expect(store.listPage('owner-a', {}, { mode: 'before', podUrl: 'https://pod.example/', cursor, limit: 1 })).rejects.toThrow('cursor_invalid');
  });
});

it('serves explicit pages through the HTTP route without changing legacy responses', async () => {
  const { ApiServer } = await import('../../src/api/ApiServer');
  const { AuthMiddleware } = await import('../../src/api/middleware/AuthMiddleware');
  const { registerHostSessionRoutes } = await import('../../src/api/handlers/HostSessionSyncHandler');
  const { HostSessionDataPlane, HostTransportRouter } = await import('../../src/api/service/host-sessions');
  const store = new InMemoryHostSessionCatalogStore();
  const owner = 'https://pod.example/owner#me';
  await store.upsertBatch(owner, Array.from({ length: 201 }, (_, i) => entry(i, owner)));
  const server = new ApiServer({ host: '127.0.0.1', port: 0, authMiddleware: new AuthMiddleware({
    authenticator: { canAuthenticate: () => true, authenticate: async () => ({ success: true, context: { type: 'solid', webId: owner } }) },
  }) });
  registerHostSessionRoutes(server, { dataPlane: new HostSessionDataPlane({ catalog: store, router: new HostTransportRouter([]) }) });
  await server.start();
  try {
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('no loopback');
    const base = `http://127.0.0.1:${address.port}/api/host-sessions`;
    const headers = { authorization: 'Bearer synthetic', 'x-xpod-pod-url': 'https://pod.example/' };
    const old = await (await fetch(base, { headers })).json();
    expect(old.sessions).toHaveLength(50);
    expect(old.catalogPage).toBeUndefined();
    const first = await (await fetch(`${base}?page=latest&limit=200`, { headers })).json();
    expect(first.sessions).toHaveLength(200);
    expect(first.catalogPage.hasOlder).toBe(true);
    expect(first.catalogPage.nextCursor).not.toContain('native-');
    const last = await (await fetch(`${base}?page=before&cursor=${first.catalogPage.nextCursor}`, { headers })).json();
    expect(last.sessions).toHaveLength(1);
    expect(last.catalogPage.hasOlder).toBe(false);
    for (const query of ['?page=before&cursor=bad', '?page=latest&cursor=x', '?cursor=x', '?page=before', '?page=unknown']) {
      expect((await fetch(base + query, { headers })).status).toBe(400);
    }
  } finally {
    await server.stop();
  }
});

it('applies the same page contract to the Redis catalog', async () => {
  const rows = new Map<string, Record<string, string>>();
  const client = {
    hset: async (key: string, values: Record<string, string>) => { rows.set(key, { ...rows.get(key), ...values }); },
    hget: async (key: string, field: string) => rows.get(key)?.[field] ?? null,
    hgetall: async (key: string) => rows.get(key) ?? {},
    expire: async () => true,
  };
  const store = new RedisHostSessionCatalogStore({ client });
  await store.upsertBatch('owner-a', Array.from({ length: 201 }, (_, i) => entry(i)));
  const first = await store.listPage('owner-a', {}, { mode: 'latest', podUrl: 'https://pod.example/', limit: 200 });
  const last = await store.listPage('owner-a', {}, { mode: 'before', podUrl: 'https://pod.example/', cursor: first.pageInfo.nextCursor!, limit: 200 });
  expect(new Set([...first.sessions, ...last.sessions].map((item) => item.sessionKey)).size).toBe(201);
  await expect(store.listPage('owner-b', {}, { mode: 'before', podUrl: 'https://pod.example/', cursor: first.pageInfo.nextCursor! })).rejects.toThrow('cursor_invalid');
});

it('does not claim paging support for the legacy Pod-only service', async () => {
  const { ApiServer } = await import('../../src/api/ApiServer');
  const { AuthMiddleware } = await import('../../src/api/middleware/AuthMiddleware');
  const { registerHostSessionRoutes } = await import('../../src/api/handlers/HostSessionSyncHandler');
  const server = new ApiServer({ host: '127.0.0.1', port: 0, authMiddleware: new AuthMiddleware({
    authenticator: { canAuthenticate: () => true, authenticate: async () => ({ success: true, context: { type: 'solid', webId: 'https://pod.example/owner#me' } }) },
  }) });
  let calls = 0;
  registerHostSessionRoutes(server, { service: { listSessions: async () => { calls++; return { podUrl: 'https://pod.example/', sessions: [] }; } } as never });
  await server.start();
  try {
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('no loopback');
    const base = `http://127.0.0.1:${address.port}/api/host-sessions`;
    const headers = { authorization: 'Bearer synthetic', 'x-xpod-pod-url': 'https://pod.example/' };
    const unsupported = await fetch(`${base}?page=latest`, { headers });
    expect(unsupported.status).toBe(400);
    expect((await unsupported.json()).error).toBe('unsupported_pagination');
    expect(calls).toBe(0);
    expect((await fetch(base, { headers })).status).toBe(200);
    expect(calls).toBe(1);
  } finally { await server.stop(); }
});
