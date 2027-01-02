import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';

const { ends } = vi.hoisted(() => ({ ends: [] as Array<ReturnType<typeof vi.fn>> }));

vi.mock('pg', async () => {
  const { EventEmitter } = await import('node:events');
  return {
    Pool: class extends EventEmitter {
      public readonly end = vi.fn().mockResolvedValue(undefined);

      public constructor() {
        super();
        ends.push(this.end);
      }
    },
  };
});

import { closeSharedPostgresPools, getSharedPool, releaseSharedPool } from '../../src/storage/database/PostgresPoolManager';

const config = { connectionString: 'postgres://pool.example/fixture' };

afterEach(async () => {
  await closeSharedPostgresPools();
  ends.length = 0;
  vi.useRealTimers();
});

describe('shared PostgreSQL pool shutdown', () => {
  it('cancels delayed releases and waits for all pools, including a retained reference', async () => {
    vi.useFakeTimers();
    getSharedPool(config);
    releaseSharedPool(config);
    getSharedPool({ connectionString: 'postgres://pool.example/retained' });

    let finish!: () => void;
    const pending = new Promise<void>(resolve => { finish = resolve; });
    ends[1].mockReturnValueOnce(pending);
    const completed = vi.fn();
    const closing = closeSharedPostgresPools().then(completed);

    await vi.advanceTimersByTimeAsync(60_000);
    expect(ends[0]).toHaveBeenCalledTimes(1);
    expect(ends[1]).toHaveBeenCalledTimes(1);
    expect(completed).not.toHaveBeenCalled();

    finish();
    await closing;
    expect(completed).toHaveBeenCalledTimes(1);
  });

  it('lets a reacquired pool use a new idle window', async () => {
    vi.useFakeTimers();
    const original = getSharedPool(config);
    releaseSharedPool(config);
    await vi.advanceTimersByTimeAsync(40_000);
    expect(getSharedPool(config)).toBe(original);
    releaseSharedPool(config);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(ends[0]).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(40_000);
    expect(ends[0]).toHaveBeenCalledTimes(1);
  });

  it('survives the loss of the database while a connection is checked out', () => {
    const client = new EventEmitter();
    getSharedPool(config).emit('connect', client as never);
    expect(() => client.emit('error', new Error('Connection terminated unexpectedly'))).not.toThrow();
  });
});
