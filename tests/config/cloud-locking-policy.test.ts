import { readFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';
import { PodLifecycleRedisLocker } from '../../src/storage/locking/PodLifecycleRedisLocker';
import { DEFAULT_WRITER_LEASE_TTL_MS, UrlAwareRedisLocker } from '../../src/storage/locking/UrlAwareRedisLocker';

describe('CSS locking policy', () => {
  it.each([
    ['local', 'config/local.json', 'GreedyReadWriteLocker'],
    ['xpod', 'config/xpod.json', 'GreedyReadWriteLocker'],
  ])('sets %s ResourceLocker expiration to the standard 6000ms budget', async(_name, configPath, lockerType) => {
    const config = JSON.parse(await readFile(configPath, 'utf8')) as {
      '@graph': Array<Record<string, unknown>>;
    };

    const resourceLockerOverride = config['@graph'].find((entry) => {
      const instance = entry.overrideInstance as { '@id'?: string } | undefined;
      return instance?.['@id'] === 'urn:solid-server:default:ResourceLocker';
    });
    const parameters = resourceLockerOverride?.overrideParameters as {
      locker?: Record<string, unknown>;
      expiration?: number;
    } | undefined;

    expect(parameters?.locker).toMatchObject({
      '@type': lockerType,
    });
    expect(parameters?.locker).not.toHaveProperty('attemptSettings_retryCount');
    expect(parameters?.expiration).toBe(6000);
  });

  it('enforces fenced writer lease TTL (no unfenced expiration wrapper, no unbounded writer locks) in Cloud mode', async () => {
    const config = JSON.parse(await readFile('config/cloud.json', 'utf8')) as {
      '@graph': Array<Record<string, unknown>>;
    };
    const override = config['@graph'].find((entry) =>
      (entry.overrideInstance as { '@id'?: string } | undefined)?.['@id'] === 'urn:solid-server:default:ResourceLocker');
    expect(override?.overrideParameters).toMatchObject({ '@type': 'UrlAwareRedisLocker' });
    expect(override?.overrideParameters).not.toHaveProperty('expiration');
    expect(override?.overrideParameters).not.toHaveProperty('locker');
    expect(override?.overrideParameters).not.toHaveProperty('fencingEnabled', false);
    expect(override?.overrideParameters).not.toHaveProperty('writerLeaseTtlMs', 0);

    // Default Cloud ResourceLocker must enable both fencing and bounded writer TTL.
    const cloudLocker = new UrlAwareRedisLocker({ redisClient: '127.0.0.1:6379' });
    try {
      expect(cloudLocker.fencingEnabled).toBe(true);
      expect(cloudLocker.writerLeaseTtlMs).toBe(DEFAULT_WRITER_LEASE_TTL_MS);
      expect(cloudLocker.writerLeaseTtlMs).toBeGreaterThan(0);
      expect(cloudLocker.readerLeaseTtlMs).toBeGreaterThan(0);
      // A request waits 30 s at most; the lock of a dead process has to be gone well before.
      expect(cloudLocker.writerLeaseTtlMs).toBeLessThanOrEqual(15_000);
      expect(cloudLocker.readerLeaseTtlMs).toBeLessThanOrEqual(15_000);
    } finally {
      await cloudLocker.finalize();
    }

    // Refuse TTL > 0 without fencing guard.
    expect(() => new UrlAwareRedisLocker({
      redisClient: '127.0.0.1:6379',
      fencingEnabled: false,
      writerLeaseTtlMs: 30_000,
    })).toThrow(/fencingEnabled=true/);

    // Destructive whole-Pod barrier explicitly opts out (persistent, non-expiring).
    const lifecycleLocker = new PodLifecycleRedisLocker({ redisClient: '127.0.0.1:6379' });
    try {
      expect(lifecycleLocker.fencingEnabled).toBe(false);
      expect(lifecycleLocker.writerLeaseTtlMs).toBe(0);
    } finally {
      await lifecycleLocker.finalize();
    }
  });

  it('drains Cloud Pod mutations and ordinary lock callbacks before closing the RDF authority', async () => {
    const config = JSON.parse(await readFile('config/cloud.json', 'utf8')) as {
      '@graph': Array<{
        overrideInstance?: { '@id': string };
        overrideParameters?: {
          handlers?: Array<{ '@type': string; finalizable: { '@id': string } }>;
        };
      }>;
    };
    const finalizer = config['@graph'].find((entry) =>
      entry.overrideInstance?.['@id'] === 'urn:solid-server:default:CleanupFinalizer');
    expect(finalizer?.overrideParameters?.handlers).toEqual([
      'urn:undefineds:xpod:ResourceChangeBridgeListener',
      'urn:undefineds:xpod:PodLifecycleLocker',
      'urn:solid-server:default:ResourceLocker',
      'urn:undefineds:xpod:SolidRdfDataAccessor',
      'urn:undefineds:xpod:RedisInternalKeyValueStorage',
    ].map((id) => ({ '@type': 'FinalizableHandler', finalizable: { '@id': id } })));
  });
});
