import { metadataRequestContext } from '../../../src/storage/MetadataRequestContext';
import { BasicRepresentation, BaseIdentifierStrategy, type AuxiliaryIdentifierStrategy, type ResourceIdentifier, type ResourceStore } from '@solid/community-server';
import { HierarchyLockingResourceStore } from '../../../src/storage/HierarchyLockingResourceStore';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import Redis from 'ioredis';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { getFreePortForWildcard } from '../../../src/runtime/port-finder';
import { PodLifecycleRedisLocker } from '../../../src/storage/locking/PodLifecycleRedisLocker';
import { UrlAwareRedisLocker } from '../../../src/storage/locking/UrlAwareRedisLocker';

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

/** Own disposable Redis only; never reads a developer/production Redis setting. */
describe('PodLifecycleRedisLocker with isolated Redis', () => {
  const container = `xpod-lifecycle-lock-${process.pid}-${randomUUID().slice(0, 8)}`;
  let client: Redis;
  let redisClient: string;
  let dockerAttempted = false;
  const lockers: UrlAwareRedisLocker[] = [];
  const releases: Array<() => void> = [];
  const operations: Promise<unknown>[] = [];
  const docker = (args: string[]) => {
    // A cold CI runner can pull the Redis image during this bounded start.
    const result = spawnSync('docker', args, { encoding: 'utf8', timeout: 60_000 });
    if (result.error || result.status !== 0) {
      throw new Error(`Disposable Redis fixture failed: ${result.error?.message ?? result.stderr}`);
    }
    return result.stdout.trim();
  };
  const removeContainer = () => {
    // Best-effort cleanup of the owned container name; never throws over cleanup.
    try { spawnSync('docker', ['rm', '-f', container], { encoding: 'utf8', timeout: 20_000 }); } catch { /* owned cleanup */ }
  };
  const makeLocker = (prefix: string) => {
    const locker = new PodLifecycleRedisLocker({ redisClient, namespacePrefix: prefix, attemptSettings_retryDelay: 10, attemptSettings_retryJitter: 0 });
    lockers.push(locker);
    return locker;
  };
  const hold = () => {
    const deferredValue = deferred();
    releases.push(deferredValue.resolve);
    return deferredValue;
  };
  beforeAll(async () => {
    // An explicit isolated test-only binding wins (produced by fullIntegrationInfraEnv).
    // The developer/production CSS_REDIS_CLIENT is deliberately never read.
    const remote = process.env.XPOD_AGENT_DIRECTORY_TEST_REDIS_URL;
    if (remote) {
      redisClient = remote;
    } else {
      const port = await getFreePortForWildcard(29701);
      // Record the owned name before spawning: a timeout can create the container
      // and still fail, so cleanup must not depend on a status-0 return.
      dockerAttempted = true;
      docker(['run', '--rm', '-d', '--name', container, '-p', `127.0.0.1:${port}:6379`, 'redis:7-alpine', 'redis-server', '--save', '', '--appendonly', 'no']);
      redisClient = `redis://127.0.0.1:${port}`;
    }
    client = new Redis(redisClient);
    client.on('error', () => {});
    await client.ping();
  }, 75_000);
  afterEach(async () => {
    releases.splice(0).forEach((release) => release());
    await Promise.allSettled(operations.splice(0));
    await Promise.all(lockers.splice(0).map((locker) => locker.finalize()));
  });
  afterAll(async () => {
    client?.disconnect(false);
    // Only the attempted local Docker branch may touch Docker; the remote binding never does.
    if (dockerAttempted) { removeContainer(); }
  });

  it('serializes independent heartbeat and election files at their shared root', async () => {
    const root = 'https://example.test/';
    class Strategy extends BaseIdentifierStrategy {
      public supportsIdentifier(id: ResourceIdentifier): boolean { return id.path.startsWith(root); }
      public isRootContainer(id: ResourceIdentifier): boolean { return id.path === root; }
    }
    const prefix = randomUUID() + ':';
    const clients = [makeLocker(prefix), makeLocker(prefix), makeLocker(prefix)];
    await Promise.all(clients.map(lock => lock.initialize()));
    const [first, second, planner] = clients.map(lock => new HierarchyLockingResourceStore(
      {} as ResourceStore, lock, { isAuxiliaryIdentifier: () => false } as unknown as AuxiliaryIdentifierStrategy,
      new Strategy()));
    const entered = hold(), release = hold();
    const order: string[] = [];
    const startPulse = first.withMutationLocks({ path: root + 'relay/a/heartbeat' }, async () => {
      entered.resolve();
      await release.promise;
      order.push('first');
    });
    operations.push(startPulse);
    await entered.promise;
    const nextPulse = second.withMutationLocks({ path: root + 'relay/b/heartbeat' }, async () => {
      order.push('second');
    });
    const elect = () => planner.withMutationLocks({ path: root + 'jobs/election' }, async () => {
      order.push('planner');
    });
    const pending = elect();
    operations.push(nextPulse, pending);
    await delay(100);
    expect(order).toEqual([]);
    release.resolve();
    await Promise.all([startPulse, nextPulse, pending]);
    expect(order[0]).toBe('first');
    expect(order.slice(1).sort()).toEqual(['planner', 'second']);
    await elect();
    expect(order.at(-1)).toBe('planner');
  });

  it.each(['commit', 'disconnect', 'bounded'])('drains slow root readers before admitting a new HTTP replacement: %s', async mode => {
    const root = 'https://example.test/';
    class Strategy extends BaseIdentifierStrategy {
      public supportsIdentifier(id: ResourceIdentifier): boolean { return id.path.startsWith(root); }
      public isRootContainer(id: ResourceIdentifier): boolean { return id.path === root; }
    }
    const prefix = randomUUID() + ':';
    const [owner, writer, reader] = [0, 1, 2].map(() => {
      const locker = new UrlAwareRedisLocker({ redisClient, namespacePrefix: prefix,
        attemptSettings_retryDelay: 10, attemptSettings_retryJitter: 0 });
      lockers.push(locker);
      return locker;
    });
    const order: string[] = [];
    const entered = hold(), release = hold();
    const first = owner.withReadLock({ path: root }, async () => { entered.resolve(); await release.promise; });
    operations.push(first);
    await entered.promise;
    const writing = writer.withWriteLock({ path: root }, () => { order.push('writer'); });
    operations.push(writing);
    const hint = '__XPOD_WRITE_WAIT__:{' + prefix + '__XPOD_OWNER_LOCK__rw:' + root + '}';
    for (let i = 0; i < 50 && !await client.exists(hint); i++) await delay(10);
    expect(await client.exists(hint)).toBe(1);
    const source = {
      hasResource: async () => true,
      setRepresentation: async () => { order.push('replacement'); return {}; },
    } as unknown as ResourceStore;
    const store = new HierarchyLockingResourceStore(source, reader,
      { isAuxiliaryIdentifier: () => false } as unknown as AuxiliaryIdentifierStrategy, new Strategy());
    let disconnected = false;
    const later = metadataRequestContext.run({ metadataCache: new Map(), disconnected: () => disconnected },
      () => store.setRepresentation({ path: root + 'inbox/status' }, new BasicRepresentation('ok', 'text/plain')));
    operations.push(later);
    await delay(1300);
    expect(order).toEqual([]);
    if (mode === 'bounded') {
      await later;
      expect(order).toEqual(['replacement']);
      expect(await client.exists(hint)).toBe(1);
      release.resolve();
      await Promise.all([first, writing]);
      expect(order).toEqual(['replacement', 'writer']);
      return;
    }
    if (mode === 'disconnect') {
      disconnected = true;
      await expect(later).rejects.toMatchObject({ name: 'AbortError' });
    }
    release.resolve();
    await Promise.all([first, writing]);
    if (!disconnected) await later;
    expect(order).toEqual(disconnected ? ['writer'] : ['writer', 'replacement']);
  }, 12000);

  it.each(['release', 'cancel', 'nested'])('bounds late reader admission during writer wait: %s', async mode => {
    const prefix = randomUUID() + ':';
    const [first, writer, late] = [0, 1, 2].map(() => {
      const locker = new UrlAwareRedisLocker({ redisClient, namespacePrefix: prefix,
        attemptSettings_retryDelay: 10, attemptSettings_retryJitter: 0 });
      lockers.push(locker);
      return locker;
    });
    const id = { path: 'https://example.test/relay/' };
    const key = prefix + '__XPOD_OWNER_LOCK__rw:' + id.path;
    const hint = '__XPOD_WRITE_WAIT__:{' + key + '}';
    const entered = hold(), release = hold(), order: string[] = [];
    const reading = first.withReadLock(id, async () => { entered.resolve(); await release.promise; });
    operations.push(reading);
    await entered.promise;
    const writing = writer.withWriteLock(id, () => { order.push('writer'); });
    operations.push(writing);
    for (let i = 0; i < 30 && !await client.exists(hint); i++) await delay(10);
    expect(await client.pttl(hint)).toBeGreaterThan(0);
    expect(await client.pttl(key)).toBe(-1);
    if (mode === 'cancel') {
      const stopped = expect(writing).rejects.toThrow(/shutting down|closed/i);
      await writer.finalize();
      await stopped;
    }
    const later = late.withReadLock(id, () => { order.push('late'); });
    operations.push(later);
    if (mode === 'release') {
      await delay(50);
      expect(order).toEqual([]);
    } else {
      // A nested reader must still make progress while the first reader holds its lock.
      await later;
      expect(order).toEqual(['late']);
      expect(await client.pttl(key)).toBe(-1);
    }
    release.resolve();
    await Promise.all([reading, later]);
    if (mode !== 'cancel') await writing;
    expect(order).toEqual(mode === 'release' ? ['writer', 'late'] : mode === 'nested' ? ['late', 'writer'] : ['late']);
    expect(await client.exists(key)).toBe(0);
  });

  it('keeps single-key reader semantics for tagged namespaces and finite retry callers', async () => {
    for (const options of [{ namespacePrefix: `{${randomUUID()}}:` },
      { namespacePrefix: randomUUID() + ':', attemptSettings_retryCount: 0 }]) {
      const locker = new UrlAwareRedisLocker({ redisClient, ...options });
      lockers.push(locker);
      const id = { path: 'https://example.test/relay/' };
      const key = options.namespacePrefix + '__XPOD_OWNER_LOCK__rw:' + id.path;
      const hint = '__XPOD_WRITE_WAIT__:{' + key + '}';
      await client.set(hint, '1', 'PX', 5000);
      try {
        await locker.withReadLock(id, async () => {
          expect(await client.pttl(key)).toBe(-1);
          expect(await client.exists(hint)).toBe(1);
        });
        expect(await client.exists(key)).toBe(0);
      } finally { await client.del(hint); }
    }
  });

  it.each(['read', 'write'] as const)('keeps ordinary writer locks fenced with TTL while %s lifecycle barriers stay persistent', async (mode) => {
    const prefix = `${randomUUID()}:`;
    const first = makeLocker(prefix); const second = makeLocker(prefix);
    const ordinary = new UrlAwareRedisLocker({ redisClient, namespacePrefix: `${prefix}ordinary:` });
    lockers.push(ordinary);
    await Promise.all([first.initialize(), second.initialize(), ordinary.initialize()]);
    const identifier = { path: 'urn:owned-test:pod' };
    await ordinary.acquire(identifier);
    const ordinaryKey = `${prefix}ordinary:__XPOD_OWNER_LOCK__resource:${identifier.path}`;
    const ordinaryPttl = await client.pttl(ordinaryKey);
    expect(ordinaryPttl).toBeGreaterThan(0);
    expect(ordinaryPttl).toBeLessThanOrEqual(ordinary.writerLeaseTtlMs);
    const entered = deferred(); const release = hold();
    const action = async (maintain: () => void) => { maintain(); entered.resolve(); await release.promise; return 'finished'; };
    const held = mode === 'read' ? first.withReadLock(identifier, action) : first.withWriteLock(identifier, action);
    operations.push(held);
    await entered.promise;
    const key = `${prefix}pod-lifecycle:__XPOD_OWNER_LOCK__rw:${identifier.path}`;
    expect(await client.pttl(key)).toBe(-1);
    expect(await client.exists(`__XPOD_READER_LEASES__:{${key}}`)).toBe(0);
    let writerEntered = false;
    const writer = second.withWriteLock(identifier, async () => { writerEntered = true; });
    operations.push(writer);
    await delay(1_200);
    expect(await client.pttl(ordinaryKey)).toBeGreaterThan(0);
    expect(await client.pttl(key)).toBe(-1);
    expect(writerEntered).toBe(false);
    release.resolve();
    await expect(held).resolves.toBe('finished');
    await writer;
    expect(writerEntered).toBe(true);
    expect(await client.exists(key)).toBe(0);
    await ordinary.release(identifier);
    expect(await client.exists(ordinaryKey)).toBe(0);
  });

  it('issues monotonic fencing tokens, renews healthy slow writers, and auto-expires crashed writers after TTL', async () => {
    const prefix = `${randomUUID()}:`;
    const { getActiveFencingLease } = await import('../../../src/storage/locking/FencingToken');
    const locker = new UrlAwareRedisLocker({
      redisClient,
      namespacePrefix: prefix,
      fencingEnabled: true,
      writerLeaseTtlMs: 300,
      attemptSettings_retryDelay: 10,
      attemptSettings_retryJitter: 0,
    });
    lockers.push(locker);
    await locker.initialize();
    const id = { path: 'https://example.test/fenced.ttl' };
    const lockKey = `${prefix}__XPOD_OWNER_LOCK__rw:${id.path}`;

    const tokens: bigint[] = [];
    await locker.withWriteLock(id, async () => {
      const lease = getActiveFencingLease();
      expect(lease).toBeDefined();
      tokens.push(lease!.token);
      // Wait past initial TTL (300ms): heartbeat renewal (every 100ms) keeps the lock alive.
      await delay(500);
      expect(lease!.expired).toBe(false);
      expect(await client.pttl(lockKey)).toBeGreaterThan(0);
    });
    expect(await client.exists(lockKey)).toBe(0);

    await locker.withWriteLock(id, async () => {
      tokens.push(getActiveFencingLease()!.token);
    });
    expect(tokens[1]).toBeGreaterThan(tokens[0]);

    // Simulate a SIGKILL/OOM-crashed owner: key exists with bounded TTL and no renewal.
    await client.hset(lockKey, 'writer', 'dead-owner-uuid');
    await client.pexpire(lockKey, 150);
    await delay(220);
    expect(await client.exists(lockKey)).toBe(0);

    // New healthy writer acquires cleanly after expiry with a strictly higher fencing token.
    await locker.withWriteLock(id, async () => {
      tokens.push(getActiveFencingLease()!.token);
    });
    expect(tokens[2]).toBeGreaterThan(tokens[1]);
  });

  it('lets a writer in once the reader of a dead process has run out, but never past a living one', async () => {
    const prefix = `${randomUUID()}:`;
    const open = () => {
      const locker = new UrlAwareRedisLocker({
        redisClient, namespacePrefix: prefix, readerLeaseTtlMs: 300, attemptSettings_retryDelay: 10, attemptSettings_retryJitter: 0,
      });
      lockers.push(locker);
      return locker;
    };
    const [ living, dying, writing ] = [ open(), open(), open() ];
    const id = { path: 'https://example.test/alice/' };
    const lockKey = `${prefix}__XPOD_OWNER_LOCK__rw:${id.path}`;
    const release = hold(); const dead = hold();
    const entered = [ deferred(), deferred() ];
    const read = living.withReadLock(id, async () => { entered[0].resolve(); await release.promise; });
    const lost = dying.withReadLock(id, async () => { entered[1].resolve(); await dead.promise; });
    operations.push(read, lost);
    await Promise.all(entered.map(({ promise }) => promise));
    // A killed process neither renews nor releases.
    (dying as unknown as { redis: Redis }).redis.disconnect(false);
    let wrote = false;
    const write = writing.withWriteLock(id, async () => { wrote = true; });
    operations.push(write);

    await delay(900);
    expect(await client.hkeys(lockKey)).toHaveLength(1);
    expect(wrote).toBe(false);

    release.resolve();
    await Promise.all([ read, write ]);
    expect(wrote).toBe(true);
    expect(await client.exists(lockKey)).toBe(0);
    expect(await client.zcard(`__XPOD_READER_LEASES__:{${lockKey}}`)).toBe(0);
  });

  it('gives a reader of an older release time to finish, and then removes it', async () => {
    const prefix = `${randomUUID()}:`;
    const locker = new UrlAwareRedisLocker({ redisClient, namespacePrefix: prefix, attemptSettings_retryDelay: 10, attemptSettings_retryJitter: 0 });
    lockers.push(locker);
    const id = { path: 'https://example.test/alice/' };
    const lockKey = `${prefix}__XPOD_OWNER_LOCK__rw:${id.path}`;
    const leasesKey = `__XPOD_READER_LEASES__:{${lockKey}}`;
    await client.hset(lockKey, 'reader:old', 'old');
    let wrote = false;
    const write = locker.withWriteLock(id, async () => { wrote = true; });
    operations.push(write);

    await delay(300);
    expect(wrote).toBe(false);
    expect(Number(await client.zscore(leasesKey, 'old')) - Date.now()).toBeGreaterThan(500_000);

    await client.zadd(leasesKey, 1, 'old');
    await write;
    expect(wrote).toBe(true);
    expect(await client.exists(lockKey)).toBe(0);
  });

  it('does not clear another process lock on initialize or finalize, and waits for its own callback before shutdown', async () => {
    const prefix = `${randomUUID()}:`;
    const first = makeLocker(prefix);
    await first.initialize();
    const identifier = { path: 'urn:owned-test:shutdown' };
    const entered = deferred(); const release = hold();
    const held = first.withWriteLock(identifier, async () => { entered.resolve(); await release.promise; });
    operations.push(held);
    await entered.promise;
    const key = `${prefix}pod-lifecycle:__XPOD_OWNER_LOCK__rw:${identifier.path}`;
    const owner = await client.hget(key, 'writer');
    expect(owner).toBeTruthy();
    const second = makeLocker(prefix);
    await second.initialize();
    expect(await client.hget(key, 'writer')).toBe(owner);
    await second.finalize();
    expect(await client.hget(key, 'writer')).toBe(owner);
    // A distinct OS process must not clear this process's live barrier either.
    const child = spawnSync('bun', ['--no-env-file', '-e', `
      import { PodLifecycleRedisLocker } from './src/storage/locking/PodLifecycleRedisLocker.ts';
      const locker = new PodLifecycleRedisLocker(${JSON.stringify({ redisClient, namespacePrefix: prefix })});
      await locker.initialize();
      await locker.finalize();
    `], { cwd: process.cwd(), encoding: 'utf8', timeout: 15_000 });
    expect(child.status, child.stderr).toBe(0);
    expect(await client.hget(key, 'writer')).toBe(owner);
    const ordinary = new UrlAwareRedisLocker({ redisClient, namespacePrefix: prefix });
    lockers.push(ordinary);
    await ordinary.initialize(); await ordinary.finalize();
    expect(await client.hget(key, 'writer')).toBe(owner);
    let shutdownFinished = false;
    const shutdown = first.finalize().then(() => { shutdownFinished = true; });
    await delay(30);
    expect(shutdownFinished).toBe(false);
    expect(await client.hget(key, 'writer')).toBe(owner);
    await expect(first.withReadLock(identifier, async () => {})).rejects.toThrow('closing');
    release.resolve();
    await Promise.all([held, shutdown]);
    expect(await client.exists(key)).toBe(0);
  });

  it('refuses to release a resource lock owned by another instance', async () => {
    const prefix = `${randomUUID()}:`;
    const first = makeLocker(prefix); const second = makeLocker(prefix);
    await Promise.all([first.initialize(), second.initialize()]);
    const identifier = { path: 'urn:owned-test:ownership' };
    const key = `${prefix}pod-lifecycle:__XPOD_OWNER_LOCK__resource:${identifier.path}`;
    await first.acquire(identifier);
    const owner = await client.hget(key, 'writer');
    expect(owner).toBeTruthy();
    await expect(second.release(identifier)).rejects.toThrow('does not own');
    expect(await client.hget(key, 'writer')).toBe(owner);
    await first.release(identifier);
    expect(await client.exists(key)).toBe(0);
  });

  it('does not delete a resource lock whose stored owner has changed', async () => {
    const prefix = `${randomUUID()}:`;
    const locker = makeLocker(prefix);
    await locker.initialize();
    const identifier = { path: 'urn:owned-test:changed-owner' };
    const key = `${prefix}pod-lifecycle:__XPOD_OWNER_LOCK__resource:${identifier.path}`;
    await locker.acquire(identifier);
    const otherOwner = randomUUID();
    // Fixture-only corruption exercises the atomic owner comparison in RELEASE.
    await client.hset(key, 'writer', otherOwner);
    await expect(locker.release(identifier)).rejects.toThrow('refusing to release another owner');
    expect(await client.hget(key, 'writer')).toBe(otherOwner);
  });

  it('separates lifecycle barriers from ordinary locks with the same configured prefix', async () => {
    const prefix = `${randomUUID()}:`;
    const lifecycle = makeLocker(prefix);
    const ordinary = new UrlAwareRedisLocker({ redisClient, namespacePrefix: prefix });
    lockers.push(ordinary);
    await Promise.all([lifecycle.initialize(), ordinary.initialize()]);
    const identifier = { path: 'urn:owned-test:namespaces' };
    const entered = deferred(); const release = hold();
    const held = lifecycle.withWriteLock(identifier, async () => { entered.resolve(); await release.promise; });
    operations.push(held);
    await entered.promise;
    await expect(ordinary.withWriteLock(identifier, async () => 'ordinary writer')).resolves.toBe('ordinary writer');
    expect(await client.pttl(`${prefix}pod-lifecycle:__XPOD_OWNER_LOCK__rw:${identifier.path}`)).toBe(-1);
    release.resolve();
    await held;
  });

  it('drains its queued callbacks before shutdown and rejects newly submitted operations', async () => {
    const prefix = `${randomUUID()}:`;
    const locker = makeLocker(prefix);
    await locker.initialize();
    const identifier = { path: 'urn:owned-test:queued-shutdown' };
    const entered = deferred(); const release = hold(); const queuedRelease = hold();
    const queuedEntered = deferred();
    const held = locker.withWriteLock(identifier, async () => { entered.resolve(); await release.promise; });
    operations.push(held);
    await entered.promise;
    const queued = locker.withWriteLock(identifier, async () => { queuedEntered.resolve(); await queuedRelease.promise; });
    operations.push(queued);
    let shutdownFinished = false;
    const shutdown = locker.finalize().then(() => { shutdownFinished = true; });
    await expect(locker.withWriteLock(identifier, async () => {})).rejects.toThrow('closing');
    release.resolve();
    await queuedEntered.promise;
    expect(shutdownFinished).toBe(false);
    queuedRelease.resolve();
    await Promise.all([held, queued, shutdown]);
    expect(shutdownFinished).toBe(true);
    expect(await client.exists(`${prefix}pod-lifecycle:__XPOD_OWNER_LOCK__rw:${identifier.path}`)).toBe(0);
    await expect(locker.initialize()).rejects.toThrow('closing');
    await locker.finalize();
  });

  it.each(['read', 'write'] as const)('releases %s locks when callbacks throw without swallowing the error', async (mode) => {
    const prefix = `${randomUUID()}:`;
    const locker = makeLocker(prefix);
    await locker.initialize();
    const identifier = { path: 'urn:owned-test:error' };
    const fail = async () => { throw new Error('callback failed'); };
    await expect(mode === 'read' ? locker.withReadLock(identifier, fail) : locker.withWriteLock(identifier, fail)).rejects.toThrow('callback failed');
    await expect(locker.withWriteLock(identifier, async () => 'next writer')).resolves.toBe('next writer');
  });
});
