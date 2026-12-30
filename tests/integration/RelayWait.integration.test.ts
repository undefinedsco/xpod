import { randomUUID } from 'node:crypto';
import Redis from 'ioredis';
import { describe, expect, it, vi } from 'vitest';
import { UrlAwareRedisLocker } from '../../src/storage/locking/UrlAwareRedisLocker';

const redisUrl = process.env.XPOD_AGENT_DIRECTORY_TEST_REDIS_URL;
import { metadataRequestContext } from '../../src/storage/MetadataRequestContext';
import { setTimeout as sleep } from 'node:timers/promises';

describe.skipIf(!redisUrl)('Relay heartbeat blocked by a persistent writer', () => {
  it('keeps an explicit resource lock releasable while closing', async () => {
    const namespace = randomUUID();
    const locker = new UrlAwareRedisLocker({ redisClient: redisUrl!, namespacePrefix: namespace });
    const observer = new Redis(redisUrl!);
    const id = { path: 'https://candidate.example/pod/explicit' };
    const key = namespace + '__XPOD_OWNER_LOCK__resource:' + id.path;
    await locker.acquire(id);
    const finished = vi.fn();
    const closing = locker.finalize().then(finished);
    try {
      await sleep(30);
      expect(finished).not.toHaveBeenCalled();
      expect(await observer.hlen(key)).toBe(1);
      await expect(locker.acquire(id)).rejects.toThrow('shutting down');
    } finally {
      try {
        await locker.release(id);
        await closing;
        expect(await observer.exists(key)).toBe(0);
      } finally { observer.disconnect(); }
    }
  });
  for (const method of ['withReadLock', 'withWriteLock'] as const) {
    it('drains ' + method + ' before disconnecting Redis', async () => {
      const namespace = randomUUID();
      const locker = new UrlAwareRedisLocker({ redisClient: redisUrl!, namespacePrefix: namespace });
      const observer = new Redis(redisUrl!);
      const id = { path: 'https://candidate.example/pod/heartbeat.bin' };
      const key = namespace + '__XPOD_OWNER_LOCK__rw:' + id.path;
      let release!: () => void;
      const gate = new Promise<void>(resolve => { release = resolve; });
      const entered = vi.fn(() => gate);
      const held = locker[method](id, entered);
      try {
        await vi.waitFor(() => expect(entered).toHaveBeenCalledOnce());
        const finished = vi.fn();
        const closing = locker.finalize().then(finished);
        await sleep(30);
        expect(finished).not.toHaveBeenCalled();
        expect(await observer.hlen(key)).toBe(1);
        await expect(locker.withReadLock(id, vi.fn())).rejects.toThrow('shutting down');
        release();
        await Promise.all([held, closing, locker.finalize()]);
        expect(await observer.exists(key)).toBe(0);
      } finally {
        release();
        await Promise.allSettled([held, locker.finalize()]);
        observer.disconnect();
      }
    });
  }
  it('reduces polling behind a persistent writer and resumes after release', async () => {
    const namespace = randomUUID();
    const locker = new UrlAwareRedisLocker({ redisClient: redisUrl!, namespacePrefix: namespace });
    const client = (locker as unknown as { redis: Redis }).redis;
    const id = { path: 'https://candidate.example/pod/heartbeat.bin' };
    const key = namespace + '__XPOD_OWNER_LOCK__rw:' + id.path;
    await client.hset(key, 'writer', 'fixture');
    const calls = vi.spyOn(client, 'evalsha');
    const action = vi.fn();
    const pending = locker.withReadLock(id, action);
    try {
      await vi.waitFor(() => expect(calls.mock.calls.length).toBeGreaterThan(0));
      await sleep(1300);
      const initial = calls.mock.calls.length;
      await sleep(1500);
      const polls = calls.mock.calls.length - initial;
      console.log({ polls });
      expect(action).not.toHaveBeenCalled();
      expect(await client.hget(key, 'writer')).toBe('fixture');
      expect(polls).toBeLessThanOrEqual(7);
      await client.hdel(key, 'writer');
      await vi.waitFor(() => expect(action).toHaveBeenCalledOnce(), { timeout: 800 });
    } finally {
      await client.hdel(key, 'writer');
      await pending;
      await locker.finalize();
    }
  });
  for (const guarded of [true, false]) {
    it(guarded ? 'stops waiting on disconnect' : 'keeps waiting without request context', async () => {
      const namespace = randomUUID();
      const locker = new UrlAwareRedisLocker({ redisClient: redisUrl!, namespacePrefix: namespace });
      const client = (locker as unknown as { redis: Redis }).redis;
      const id = { path: 'https://candidate.example/pod/heartbeat.bin' };
      const key = namespace + '__XPOD_OWNER_LOCK__rw:' + id.path;
      await client.hset(key, 'writer', 'fixture');
      const calls = vi.spyOn(client, 'evalsha');
      const action = vi.fn();
      let closed = false;
      const state = guarded ? { metadataCache: new Map(), waitingForHierarchy: true, disconnected: () => closed } : { metadataCache: new Map() };
      const pending = metadataRequestContext.run(state, () => locker.withReadLock(id, action)).catch(error => error.name);
      try {
        await vi.waitFor(() => expect(calls.mock.calls.length).toBeGreaterThan(1));
        closed = true;
        const count = calls.mock.calls.length;
        await sleep(400);
        const extra = calls.mock.calls.length - count;
        console.log({ guarded, extra });
        if (guarded) expect(extra).toBe(0);
        else expect(extra).toBeGreaterThan(0);
        expect(action).not.toHaveBeenCalled();
        expect(await client.hget(key, 'writer')).toBe('fixture');
      } finally {
        await client.hdel(key, 'writer');
        const result = await pending;
        await locker.finalize();
        expect(result).toBe(guarded ? 'AbortError' : undefined);
      }
    });
  }
});
