import { randomUUID } from 'node:crypto';
import Redis from 'ioredis';
import { expect, it, vi } from 'vitest';
import { metadataRequestContext } from '../../src/storage/MetadataRequestContext';
import { UrlAwareRedisLocker } from '../../src/storage/locking/UrlAwareRedisLocker';
import { PodLifecycleRedisLocker } from '../../src/storage/locking/PodLifecycleRedisLocker';

const redisClient = process.env.XPOD_AGENT_DIRECTORY_TEST_REDIS_URL;
it.skipIf(!redisClient)('drains HTTP hierarchy waiters before the resource locker is finalized', async () => {
  const namespacePrefix = randomUUID();
  const lifecycle = new PodLifecycleRedisLocker({ redisClient, namespacePrefix });
  const resources = new UrlAwareRedisLocker({ redisClient, namespacePrefix });
  const observer = new Redis(redisClient!);
  const pod = { path: 'https://example.test/pod/' };
  const leaf = { path: pod.path + 'heartbeat.bin' };
  const key = namespacePrefix + '__XPOD_OWNER_LOCK__rw:';
  const commit = vi.fn();
  await observer.hset(key + leaf.path, 'writer', 'fixture');
  const pending = lifecycle.withReadLock(pod, () =>
    metadataRequestContext.run({ metadataCache: new Map(), disconnected: () => false, waitingForHierarchy: true },
      () => resources.withReadLock(pod, () => resources.withWriteLock(leaf, commit)))).catch(error => error.name);
  try {
    await vi.waitFor(async () => expect(await observer.hlen(key + pod.path)).toBe(1));
    const done = vi.fn();
    const shutdown = lifecycle.finalize().then(done);
    await vi.waitFor(() => expect(done).toHaveBeenCalledOnce());
    await shutdown;
    expect(await pending).toBe('AbortError');
    expect(commit).not.toHaveBeenCalled();
    expect(await observer.exists(key + pod.path)).toBe(0);
    expect(await observer.hget(key + leaf.path, 'writer')).toBe('fixture');
  } finally {
    await observer.hdel(key + leaf.path, 'writer');
    await pending;
    await lifecycle.finalize();
    await resources.finalize();
    observer.disconnect();
  }
});
