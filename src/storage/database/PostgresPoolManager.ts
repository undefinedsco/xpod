/**
 * PostgresPoolManager - 共享 PostgreSQL 连接池管理器
 *
 * 解决多个组件（PostgresKeyValueStorage, PgQuintStore 等）
 * 创建独立连接池导致的死锁问题。
 */

import { Pool } from 'pg';

interface PoolConfig {
  connectionString?: string;
  host?: string;
  port?: number;
  database?: string;
  user?: string;
  password?: string;
  options?: string;
  max?: number;
  idleTimeoutMillis?: number;
  connectionTimeoutMillis?: number;
}

interface PoolEntry {
  pool: Pool;
  refCount: number;
  idleRelease?: ReturnType<typeof setTimeout>;
  closing?: Promise<void>;
}

/**
 * 连接池管理器 - 按连接字符串共享连接池
 */
class PoolManager {
  private pools = new Map<string, PoolEntry>();
  private defaultConfig: PoolConfig = {
    max: 20,
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 5000,
  };

  /**
   * 获取或创建连接池
   */
  getPool(config: PoolConfig): Pool {
    const key = this.getPoolKey(config);

    let entry = this.pools.get(key);
    if (!entry || entry.closing) {
      const poolConfig = { ...this.defaultConfig, ...config };
      const pool = new Pool(poolConfig);

      entry = { pool, refCount: 0 };
      this.pools.set(key, entry);

      // Some tests use lightweight Pool mocks without EventEmitter APIs.
      if (typeof (pool as any).on === 'function') {
        (pool as any).on('error', () => {
          // Ignore pool-level events here; query callers handle errors.
        });
        // The pool stops listening to a connection while it is checked out. When the
        // database goes away during a transaction, the query fails for its caller, and
        // the same loss is an unhandled event here that would end this process.
        (pool as any).on('connect', (client: any) => {
          client.on('error', () => {});
        });
      }
    }

    clearTimeout(entry.idleRelease);
    entry.idleRelease = undefined;
    entry.refCount++;
    return entry.pool;
  }

  /**
   * 释放连接池引用
   */
  releasePool(config: PoolConfig, immediate = false): void {
    const key = this.getPoolKey(config);
    const entry = this.pools.get(key);

    if (!entry) {
      return;
    }

    if (immediate) {
      void this.closePool(key, entry).catch(() => {});
      return;
    }

    entry.refCount--;
    if (entry.refCount === 0) {
      // A later holder cancels the idle release and starts a fresh window
      // when it gives the pool back.
      entry.idleRelease = setTimeout(() => {
        void this.closePool(key, entry).catch(() => {});
      }, 60_000);
      entry.idleRelease.unref();
    }
  }

  async closeAll(): Promise<void> {
    const results = await Promise.allSettled([...this.pools].map(([key, entry]) => this.closePool(key, entry)));
    const errors = results.flatMap(result => result.status === 'rejected' ? [result.reason] : []);
    if (errors.length) {
      throw new AggregateError(errors, 'Failed to close shared PostgreSQL pools');
    }
  }

  private closePool(key: string, entry: PoolEntry): Promise<void> {
    if (!entry.closing) {
      clearTimeout(entry.idleRelease);
      entry.idleRelease = undefined;
      entry.closing = Promise.resolve().then(() => entry.pool.end()).finally(() => {
        if (this.pools.get(key) === entry) this.pools.delete(key);
      });
    }
    return entry.closing;
  }

  /**
   * 生成连接池 key
   */
  private getPoolKey(config: PoolConfig): string {
    if (config.connectionString) {
      return config.options ? `${config.connectionString}|options=${config.options}` : config.connectionString;
    }
    return `${config.user}@${config.host}:${config.port}/${config.database}|options=${config.options ?? ''}`;
  }

  listPools(): IterableIterator<[string, PoolEntry]> {
    return this.pools.entries();
  }
}

// 单例实例
const poolManager = new PoolManager();

// 定期打印连接池状态
const statusTimer = setInterval(() => {
  for (const [, entry] of poolManager.listPools()) {
    const pool = entry.pool;
    console.log(`[PostgresPoolManager] Status: total=${pool.totalCount}, idle=${pool.idleCount}, waiting=${pool.waitingCount}, refCount=${entry.refCount}`);
  }
}, 30000);
if (typeof (statusTimer as any).unref === 'function') {
  (statusTimer as any).unref();
}

/**
 * 获取共享连接池
 */
export function getSharedPool(config: PoolConfig): Pool {
  return poolManager.getPool(config);
}

/**
 * 释放共享连接池引用
 */
export function releaseSharedPool(config: PoolConfig): void {
  poolManager.releasePool(config);
}

/**
 * 释放共享连接池引用并立即关闭。
 */
export function releaseSharedPoolImmediately(config: PoolConfig): void {
  poolManager.releasePool(config, true);
}

/** Close process-owned pools once all services using them have drained. */
export function closeSharedPostgresPools(): Promise<void> {
  return poolManager.closeAll();
}

export { poolManager };
