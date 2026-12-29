import { describe, expect, it, vi } from 'vitest';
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
