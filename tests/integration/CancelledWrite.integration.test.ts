import { AsyncResource } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import { BasicRepresentation, BaseIdentifierStrategy, type ResourceIdentifier, type ResourceStore, type AuxiliaryIdentifierStrategy, type HttpHandlerInput } from '@solid/community-server';
import { expect, it, vi } from 'vitest';
import { TracingHandler } from '../../src/http/TracingHandler';
import { HierarchyLockingResourceStore } from '../../src/storage/HierarchyLockingResourceStore';
import { UrlAwareRedisLocker } from '../../src/storage/locking/UrlAwareRedisLocker';

const redisClient = process.env.XPOD_AGENT_DIRECTORY_TEST_REDIS_URL;
class Strategy extends BaseIdentifierStrategy {
  public supportsIdentifier(): boolean { return true; }
  public isRootContainer(id: ResourceIdentifier): boolean { return id.path === 'http://localhost/'; }
}
it.skipIf(!redisClient)('unwinds a disconnected queued mutation before the competing reader releases', async () => {
  const locks = new UrlAwareRedisLocker({ redisClient, namespacePrefix: randomUUID(), attemptSettings_retryDelay: 5, attemptSettings_retryJitter: 0 });
  const id = { path: 'http://localhost/pod/file' };
  const deleteResource = vi.fn(async () => ({}));
  const store = new HierarchyLockingResourceStore({ deleteResource } as unknown as ResourceStore, locks,
    { isAuxiliaryIdentifier: () => false } as unknown as AuxiliaryIdentifierStrategy, new Strategy());
  const request = { headers: {}, aborted: false };
  const response = Object.assign(new EventEmitter(), { setHeader: vi.fn(), destroyed: false });
  let pending: Promise<string> | undefined;
  try {
    await locks.withReadLock(id, AsyncResource.bind(async () => {
      await new TracingHandler().handle({ request, response } as unknown as HttpHandlerInput);
      const claim = vi.spyOn(locks, 'withWriteLock');
      pending = store.deleteResource(id).then(() => 'mutated', (e: Error) => e.name);
      await vi.waitFor(() => expect(claim.mock.calls.some(([key]) => key.path === id.path)).toBe(true));
      request.aborted = true;
      expect(await Promise.race([pending, sleep(500, 'still waiting')])).toBe('AbortError');
      await locks.withReadLock({ path: 'http://localhost/' }, () => undefined);
    }));
    expect(deleteResource).not.toHaveBeenCalled();
  } finally {
    await pending;
    await locks.finalize();
  }
});

for (const timing of ['grant', 'commit'] as const) {
  it.skipIf(!redisClient)(`preserves ownership across a disconnect at ${timing}`, async () => {
    const locks = new UrlAwareRedisLocker({ redisClient, namespacePrefix: randomUUID(), attemptSettings_retryCount: 0 });
    const id = { path: 'http://localhost/pod/file' };
    const request = { headers: {}, aborted: false };
    const response = Object.assign(new EventEmitter(), { setHeader: vi.fn(), destroyed: false });
    const deleteResource = vi.fn(async () => {
      response.destroyed = true;
      await expect(locks.withReadLock(id, () => undefined)).rejects.toThrow('acquisition exhausted');
      await locks.withWriteLock({ path: 'http://localhost/nested' }, () => undefined);
      return {};
    });
    const store = new HierarchyLockingResourceStore({ deleteResource } as unknown as ResourceStore, locks,
      { isAuxiliaryIdentifier: () => false } as unknown as AuxiliaryIdentifierStrategy, new Strategy());
    const original = locks.withWriteLock.bind(locks);
    vi.spyOn(locks, 'withWriteLock').mockImplementation((key, run) => original(key, renew => {
      if (key.path === id.path && timing === 'grant') response.destroyed = true;
      return run(renew);
    }));
    try {
      // TracingHandler enters the caller's async context. Give this simulated
      // HTTP request its own scope so later uploads inherit no closed response.
      await AsyncResource.bind(async () => {
        await new TracingHandler().handle({ request, response } as unknown as HttpHandlerInput);
        if (timing === 'grant') {
          await expect(store.deleteResource(id)).rejects.toMatchObject({ name: 'AbortError' });
          expect(deleteResource).not.toHaveBeenCalled();
        } else {
          await expect(store.deleteResource(id)).resolves.toEqual({});
          expect(deleteResource).toHaveBeenCalledOnce();
        }
        for (const path of ['http://localhost/', 'http://localhost/pod/', id.path]) {
          await locks.withReadLock({ path }, () => undefined);
        }
      })();
    } finally {
      await locks.finalize();
    }
  });
}

it.skipIf(!redisClient)('unwinds a disconnected representation read while the leaf writer is still active', async () => {
  const locks = new UrlAwareRedisLocker({ redisClient, namespacePrefix: randomUUID(), attemptSettings_retryDelay: 5, attemptSettings_retryJitter: 0 });
  const id = { path: 'http://localhost/pod/file' };
  const getRepresentation = vi.fn(async () => { throw new Error('unexpected read'); });
  const store = new HierarchyLockingResourceStore({ getRepresentation } as unknown as ResourceStore, locks,
    { isAuxiliaryIdentifier: () => false } as unknown as AuxiliaryIdentifierStrategy, new Strategy());
  const request = { method: 'GET', headers: {}, aborted: false };
  const response = Object.assign(new EventEmitter(), { setHeader: vi.fn(), destroyed: false });
  let pending: Promise<string> | undefined;
  try {
    await locks.withWriteLock(id, AsyncResource.bind(async () => {
      await new TracingHandler().handle({ request, response } as unknown as HttpHandlerInput);
      const claim = vi.spyOn(locks, 'withReadLock');
      pending = store.getRepresentation(id, {}).then(() => 'read', (e: Error) => e.name);
      await vi.waitFor(() => expect(claim.mock.calls.some(([key]) => key.path === id.path)).toBe(true));
      response.destroyed = true;
      expect(await Promise.race([pending, sleep(500, 'still waiting')])).toBe('AbortError');
      await locks.withWriteLock({ path: 'http://localhost/' }, () => undefined);
    }));
    expect(getRepresentation).not.toHaveBeenCalled();
  } finally {
    await pending;
    await locks.finalize();
  }
});

for (const timing of ['before', 'during', 'premature-close'] as const) {
  it.skipIf(!redisClient)(`releases every hierarchy lock when the quota input disappears: ${timing}`, async () => {
    const { PassThrough } = await import('node:stream');
    const { UsageTrackingStore } = await import('../../src/storage/quota/UsageTrackingStore');
    const locks = new UrlAwareRedisLocker({ redisClient, namespacePrefix: randomUUID(), attemptSettings_retryCount: 0 });
    const id = { path: 'http://localhost/pod/file' };
    const input = new PassThrough();
    const body = new BasicRepresentation(input, 'application/octet-stream', true);
    const commit = vi.fn();
    const backend = new UsageTrackingStore({
      async hasResource() { return true; },
      async setRepresentation(_id: ResourceIdentifier, rep: typeof body) {
        if (timing !== 'before') {
          input.write(Buffer.from('partial'));
          input.destroy(timing === 'during' ? new Error('upload aborted') : undefined);
        }
        for await (const chunk of rep.data) void chunk;
        commit();
        return {};
      },
    } as unknown as ResourceStore, { defaultAccountBandwidthLimitBps: 10485760 });
    Object.defineProperty(backend, 'podLookup', { value: { findByResourceIdentifier: async () => ({ accountId: 'a', podId: 'p' }) } });
    const store = new HierarchyLockingResourceStore(backend, locks,
      { isAuxiliaryIdentifier: () => false } as unknown as AuxiliaryIdentifierStrategy, new Strategy());
    try {
      if (timing === 'before') {
        input.destroy(new Error('upload aborted'));
        await sleep(5);
      }
      const pending = store.setRepresentation(id, body).then(() => 'committed', (e: Error) => e.message);
      expect(await Promise.race([pending, sleep(800, 'still waiting')])).toMatch(/upload aborted|premature close/i);
      expect(commit).not.toHaveBeenCalled();
      for (const path of ['http://localhost/', 'http://localhost/pod/', id.path]) {
        await locks.withWriteLock({ path }, () => undefined);
      }
    } finally {
      await locks.finalize();
    }
  });
}

it.skipIf(!redisClient).each([ 'PUT', 'POST' ])('allows a subsequent %s after a metered mid-body disconnect', async method => {
  const { createServer, request } = await import('node:http');
  const { UsageTrackingStore } = await import('../../src/storage/quota/UsageTrackingStore');
  const locks = new UrlAwareRedisLocker({ redisClient, namespacePrefix: randomUUID(), attemptSettings_retryCount: 0 });
  const id = { path: method === 'POST' ? 'http://localhost/pod/inbox/' : 'http://localhost/pod/receipt' };
  const commits: string[] = [];
  const consumed = new EventEmitter();
  const backend = new UsageTrackingStore({
    async hasResource() { return true; },
    async [method === 'POST' ? 'addResource' : 'setRepresentation'](_id: ResourceIdentifier, rep: BasicRepresentation) {
      let value = '';
      for await (const chunk of rep.data) {
        value += chunk.toString();
        consumed.emit('chunk');
      }
      commits.push(value);
      return {};
    },
  } as unknown as ResourceStore, { defaultAccountBandwidthLimitBps: 10485760 });
  Object.defineProperty(backend, 'podLookup', { value: { findByResourceIdentifier: async () => ({ accountId: 'a', podId: 'p' }) } });
  const store = new HierarchyLockingResourceStore(backend, locks,
    { isAuxiliaryIdentifier: () => false } as unknown as AuxiliaryIdentifierStrategy, new Strategy());
  const server = createServer(async (req, res) => {
    try {
      await new TracingHandler().handle({ request: req, response: res } as unknown as HttpHandlerInput);
      if (method === 'POST') {
        await store.addResource(id, new BasicRepresentation(req, 'application/ld+json', true));
      } else {
        await store.setRepresentation(id, new BasicRepresentation(req, 'application/octet-stream', true));
      }
      res.writeHead(204).end();
    } catch (error) {
      consumed.emit('failed', (error as Error).message);
      if (!res.destroyed) res.writeHead(500).end();
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing HTTP listener');
  const url = 'http://127.0.0.1:' + address.port + new URL(id.path).pathname;
  const client = request(url, { method, headers: { 'content-length': 100 } });
  client.on('error', () => { /* The client is deliberately destroyed below. */ });
  try {
    const first = once(consumed, 'chunk', { signal: AbortSignal.timeout(3000) });
    const failed = once(consumed, 'failed', { signal: AbortSignal.timeout(5000) });
    client.write('partial');
    await first;
    client.destroy();
    expect((await failed)[0]).toMatch(/abort|premature close/i);
    const response = await fetch(url, { method, body: 'complete', signal: AbortSignal.timeout(3000) });
    expect(response.status).toBe(204);
    expect(commits).toEqual(['complete']);
  } finally {
    client.destroy();
    server.closeAllConnections();
    server.close();
    await locks.finalize();
  }
});
