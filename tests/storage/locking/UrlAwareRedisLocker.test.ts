import { describe, expect, it, vi } from 'vitest';
import { metadataRequestContext } from '../../../src/storage/MetadataRequestContext';
import { UrlAwareRedisLocker } from '../../../src/storage/locking/UrlAwareRedisLocker';

describe('UrlAwareRedisLocker EVALSHA optimization', () => {
  it('uses evalsha by default and falls back to eval only on NOSCRIPT', async () => {
    const locker = new UrlAwareRedisLocker({
      redisClient: '127.0.0.1:6379',
      namespacePrefix: 'test:',
    });
    const original = (locker as unknown as { redis: { disconnect: (reconnect?: boolean) => void } }).redis;
    original.disconnect(false);
    const evalsha = vi.fn()
      .mockRejectedValueOnce(new Error('NOSCRIPT No matching script. Please use EVAL.'))
      .mockResolvedValueOnce(1) // release
      .mockResolvedValueOnce(1) // second acquire (cached)
      .mockResolvedValueOnce(1); // second release (cached)
    const evalFn = vi.fn().mockResolvedValue(1);
    (locker as unknown as { redis: { evalsha: typeof evalsha; eval: typeof evalFn; disconnect: () => void } }).redis = {
      evalsha,
      eval: evalFn,
      disconnect: vi.fn(),
    };

    try {
      await locker.withReadLock({ path: 'https://pod.example/a.ttl' }, () => 'first');
      await locker.withReadLock({ path: 'https://pod.example/a.ttl' }, () => 'second');

      expect(evalsha).toHaveBeenCalledTimes(4);
      expect(evalFn).toHaveBeenCalledTimes(1);
      // Same SHA-1 digest used for repeated acquire calls; no raw script retransmission on cache hit.
      expect(evalsha.mock.calls[0]?.[0]).toBe(evalsha.mock.calls[2]?.[0]);
      // Same SHA-1 digest used for repeated release calls.
      expect(evalsha.mock.calls[1]?.[0]).toBe(evalsha.mock.calls[3]?.[0]);
      expect(evalsha.mock.calls[0]?.[0]).not.toBe(evalsha.mock.calls[1]?.[0]);
    } finally {
      await locker.finalize();
    }
  });

  it('rethrows non-NOSCRIPT evalsha errors without falling back to eval', async () => {
    const locker = new UrlAwareRedisLocker({
      redisClient: '127.0.0.1:6379',
      namespacePrefix: 'test:',
    });
    const original = (locker as unknown as { redis: { disconnect: (reconnect?: boolean) => void } }).redis;
    original.disconnect(false);
    const evalsha = vi.fn().mockRejectedValue(new Error('READONLY You can not write against a read only replica.'));
    const evalFn = vi.fn();
    (locker as unknown as { redis: { evalsha: typeof evalsha; eval: typeof evalFn; disconnect: () => void } }).redis = {
      evalsha,
      eval: evalFn,
      disconnect: vi.fn(),
    };

    try {
      await expect(locker.withReadLock({ path: 'https://pod.example/a.ttl' }, () => 'nope'))
        .rejects.toThrow('READONLY');
      expect(evalFn).not.toHaveBeenCalled();
    } finally {
      await locker.finalize();
    }
  });
});

describe('UrlAwareRedisLocker deadlock resilience', () => {
  function mockLocker(options: { hierarchyMaxWaitMs?: number } = {}) {
    const locker = new UrlAwareRedisLocker({
      redisClient: '127.0.0.1:6379',
      namespacePrefix: 'test:',
      attemptSettings_retryDelay: 5,
      attemptSettings_retryJitter: 0,
      hierarchyMaxWaitMs: options.hierarchyMaxWaitMs,
    });
    const original = (locker as unknown as { redis: { disconnect: (reconnect?: boolean) => void } }).redis;
    original.disconnect(false);
    const evalsha = vi.fn();
    const evalFn = vi.fn();
    (locker as unknown as { redis: { evalsha: typeof evalsha; eval: typeof evalFn; disconnect: () => void } }).redis = {
      evalsha,
      eval: evalFn,
      disconnect: vi.fn(),
    };
    return { locker, evalsha, evalFn };
  }

  it('bounds waitingForHierarchy lock acquisition and throws 503 ServiceUnavailableHttpError', async () => {
    const { locker, evalsha } = mockLocker({ hierarchyMaxWaitMs: 30 });
    evalsha.mockResolvedValue(-1); // writer held forever

    try {
      await metadataRequestContext.run(
        { metadataCache: new Map(), waitingForHierarchy: true },
        async () => {
          await expect(locker.withReadLock({ path: 'https://pod.example/index.ttl' }, () => 'never'))
            .rejects.toMatchObject({
              statusCode: 503,
              name: 'ServiceUnavailableHttpError',
            });
        },
      );
      expect(evalsha.mock.calls.length).toBeGreaterThanOrEqual(1);
    } finally {
      await locker.finalize();
    }
  });

  it('retries transient Redis errors in releaseOwner and succeeds cleanly', async () => {
    const { locker, evalsha } = mockLocker();
    evalsha
      .mockResolvedValueOnce([1, '1000', '1']) // fenced acquire
      .mockRejectedValueOnce(new Error('Connection is closed'))
      .mockRejectedValueOnce(new Error('READONLY blip'))
      .mockResolvedValueOnce(1); // release succeeds on 3rd attempt

    try {
      const value = await locker.withWriteLock({ path: 'https://pod.example/doc.ttl' }, () => 'ok');
      expect(value).toBe('ok');
      expect(evalsha).toHaveBeenCalledTimes(4);
    } finally {
      await locker.finalize();
    }
  });

  it('logs explicit ERROR with exact lock key and owner when releaseOwner permanently fails', async () => {
    const { locker, evalsha } = mockLocker();
    const errorSpy = vi.spyOn((locker as unknown as { logger: { error: (msg: string) => void } }).logger, 'error');
    evalsha
      .mockResolvedValueOnce([1, '1000', '1']) // fenced acquire
      .mockRejectedValue(new Error('redis down'));

    try {
      await expect(locker.withWriteLock({ path: 'https://pod.example/stranded.ttl' }, () => 'done'))
        .rejects.toThrow('redis down');
      // 1 acquire + 5 release attempts (initial + 4 retries)
      expect(evalsha).toHaveBeenCalledTimes(6);
      const args = evalsha.mock.calls[0] ?? [];
      const owner = args[args.length - 5];
      expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('test:__XPOD_OWNER_LOCK__rw:https://pod.example/stranded.ttl'));
      expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining(String(owner)));
    } finally {
      await locker.finalize();
    }
  });

  it('does not retry releaseOwner when ownership is already lost', async () => {
    const { locker, evalsha } = mockLocker();
    const errorSpy = vi.spyOn((locker as unknown as { logger: { error: (msg: string) => void } }).logger, 'error');
    evalsha
      .mockResolvedValueOnce([1, '1000', '1']) // fenced acquire
      .mockResolvedValueOnce(0); // owned by someone else

    try {
      await expect(locker.withWriteLock({ path: 'https://pod.example/lost.ttl' }, () => 'done'))
        .rejects.toThrow('Redis lock ownership lost');
      expect(evalsha).toHaveBeenCalledTimes(2);
      expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('test:__XPOD_OWNER_LOCK__rw:https://pod.example/lost.ttl'));
    } finally {
      await locker.finalize();
    }
  });

  it('refuses writerLeaseTtlMs > 0 when fencingEnabled is false', () => {
    expect(() => new UrlAwareRedisLocker({
      redisClient: '127.0.0.1:6379',
      fencingEnabled: false,
      writerLeaseTtlMs: 5_000,
    })).toThrow(/fencingEnabled=true/);
  });

  it('refuses readerLeaseTtlMs > 0 when fencingEnabled is false', () => {
    expect(() => new UrlAwareRedisLocker({ redisClient: '127.0.0.1:6379', fencingEnabled: false, readerLeaseTtlMs: 1_000 }))
      .toThrow('refuses readerLeaseTtlMs > 0 without fencingEnabled=true');
  });

  it('marks the active fencing lease expired when renewal returns 0 (ownership lost)', async () => {
    const { getActiveFencingLease } = await import('../../../src/storage/locking/FencingToken');
    const locker = new UrlAwareRedisLocker({
      redisClient: '127.0.0.1:6379',
      namespacePrefix: 'test:',
      fencingEnabled: true,
      writerLeaseTtlMs: 60,
    });
    const original = (locker as unknown as { redis: { disconnect: (reconnect?: boolean) => void } }).redis;
    original.disconnect(false);
    const evalsha = vi.fn()
      .mockResolvedValueOnce([1, '1000', '7']) // fenced acquire
      .mockResolvedValueOnce(0) // renewal fails (ownership lost)
      .mockResolvedValueOnce(1); // release
    (locker as unknown as { redis: { evalsha: typeof evalsha; eval: typeof evalsha; disconnect: () => void } }).redis = {
      evalsha,
      eval: vi.fn(),
      disconnect: vi.fn(),
    };

    try {
      await locker.withWriteLock({ path: 'https://pod.example/expired.ttl' }, async () => {
        const lease = getActiveFencingLease();
        expect(lease?.expired).toBe(false);
        expect(lease?.token).toBe((1000n << 20n) | 7n);
        await new Promise((resolve) => setTimeout(resolve, 60));
        expect(lease?.expired).toBe(true);
      });
    } finally {
      await locker.finalize();
    }
  });
});
