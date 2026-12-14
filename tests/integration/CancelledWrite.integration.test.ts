import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import { BaseIdentifierStrategy, type ResourceIdentifier, type ResourceStore, type AuxiliaryIdentifierStrategy, type HttpHandlerInput } from '@solid/community-server';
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
    await locks.withReadLock(id, async () => {
      await new TracingHandler().handle({ request, response } as unknown as HttpHandlerInput);
      const claim = vi.spyOn(locks, 'withWriteLock');
      pending = store.deleteResource(id).then(() => 'mutated', (e: Error) => e.name);
      await vi.waitFor(() => expect(claim.mock.calls.some(([key]) => key.path === id.path)).toBe(true));
      request.aborted = true;
      expect(await Promise.race([pending, sleep(500, 'still waiting')])).toBe('AbortError');
      await locks.withReadLock({ path: 'http://localhost/' }, () => undefined);
    });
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
    } finally {
      await locks.finalize();
    }
  });
}
