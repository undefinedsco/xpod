import { checkHierarchyWait, metadataRequestContext } from '../MetadataRequestContext';
import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import Redis from 'ioredis';
import {
  HttpError,
  Initializer,
  type ExpiringReadWriteLocker, type Finalizable, type PromiseOrValue, type ResourceIdentifier,
} from '@solid/community-server';
import { getLoggerFor } from 'global-logger-factory';
import { attachRedisClientErrorHandler } from '../redis/RedisClientLifecycle';

export interface UrlAwareRedisLockerOptions {
  redisClient?: string;
  attemptSettings_retryCount?: number;
  attemptSettings_retryDelay?: number;
  attemptSettings_retryJitter?: number;
  hierarchyMaxWaitMs?: number;
  namespacePrefix?: string;
}

// An advisory drain window gives queued writers a chance to acquire under
// overlapping reads. It never grants ownership. Existing owners remain durable.
const MAX_READER_DEFERRAL_MS = 1000;
// Observed multi-second storage writes outlive the nested-reader allowance.
// Only an abortable entrant may yield for a longer, still bounded drain window.
// This deadline affects the advisory hint only, never a held owner lock.
const ENTRY_DEFERRAL_MS = 6000;
// Bounded wait for hierarchy-lock waiters so a missed disconnect signal can
// never spin forever while holding ancestor read locks.
const DEFAULT_HIERARCHY_MAX_WAIT_MS = 30_000;
// RELEASE Lua is owner-checked and idempotent; retry transient Redis failures
// so a brief failover/socket blip cannot strand a durable lock.
const RELEASE_RETRY_DELAYS_MS = [50, 100, 200, 400] as const;
const ACQUIRE = `
  local mode = ARGV[1]
  if mode == 'write' and redis.call('hget', KEYS[1], 'writer') == ARGV[2] then return 1 end
  if mode == 'read' and redis.call('hget', KEYS[1], 'reader:'..ARGV[2]) == ARGV[2] then return 1 end
  if mode == 'write' and redis.call('hlen', KEYS[1]) > 0 then
    if KEYS[2] and redis.call('pttl', KEYS[2]) < 150 then
      redis.call('set', KEYS[2], '1', 'PX', 300)
    end
    return 0
  end
  if mode == 'read' and redis.call('hexists', KEYS[1], 'writer') == 1 then return -1 end
  if mode == 'read' and KEYS[2] and redis.call('exists', KEYS[2]) == 1 then return 0 end
  if mode == 'write' then
    if KEYS[2] then redis.call('del', KEYS[2]) end
    redis.call('hset', KEYS[1], 'writer', ARGV[2])
  else redis.call('hset', KEYS[1], 'reader:'..ARGV[2], ARGV[2]) end
  return 1
`;
const RELEASE = `
  local field = ARGV[1] == 'write' and 'writer' or 'reader:'..ARGV[2]
  if redis.call('hexists', KEYS[1], field) == 0 then return 1 end
  if redis.call('hget', KEYS[1], field) ~= ARGV[2] then return 0 end
  redis.call('hdel', KEYS[1], field)
  if redis.call('hlen', KEYS[1]) == 0 then redis.call('del', KEYS[1]) end
  return 1
`;
const ACQUIRE_SHA = createHash('sha1').update(ACQUIRE).digest('hex');
const RELEASE_SHA = createHash('sha1').update(RELEASE).digest('hex');

function isNoScriptError(error: unknown): boolean {
  return error instanceof Error && error.message.includes('NOSCRIPT');
}

/**
 * Shared owner-checked locks. Never expire an active writer without storage fencing.
 * A crashed owner remains locked until an operator proves it is stopped and repairs that key.
 * Initialize/finalize never clear the namespace or another instance's locks.
 */
export class UrlAwareRedisLocker extends Initializer implements ExpiringReadWriteLocker, Finalizable {
  protected readonly logger = getLoggerFor(this);
  private readonly redis: Redis;
  private readonly namespace: string;
  private readonly retryCount: number;
  private readonly retryDelay: number;
  private readonly retryJitter: number;
  private readonly hierarchyMaxWaitMs: number;
  private readonly resourceOwners = new Map<string, string>();
  private shuttingDown = false;
  private outstanding = 0;
  private drained?: () => void;
  private disconnecting?: Promise<void>;

  public constructor(options: UrlAwareRedisLockerOptions = {}) {
    super();
    const address = options.redisClient ?? '127.0.0.1:6379';
    this.redis = new Redis(address.startsWith('redis://') || address.startsWith('rediss://')
      ? address : `redis://${address.includes(':') ? address : `127.0.0.1:${address}`}`);
    this.namespace = `${options.namespacePrefix ?? ''}__XPOD_OWNER_LOCK__`;
    this.retryCount = options.attemptSettings_retryCount ?? -1;
    this.retryDelay = options.attemptSettings_retryDelay ?? 50;
    this.retryJitter = options.attemptSettings_retryJitter ?? 30;
    this.hierarchyMaxWaitMs = options.hierarchyMaxWaitMs ?? DEFAULT_HIERARCHY_MAX_WAIT_MS;
    attachRedisClientErrorHandler(this.redis, {
      logger: this.logger, label: 'UrlAwareRedisLocker', isShuttingDown: () => this.shuttingDown,
    });
  }

  public override async handle(): Promise<void> { await this.initialize(); }

  public async initialize(): Promise<void> { await this.redis.ping(); }

  public async withReadLock<T>(id: ResourceIdentifier, action: (maintainLock: () => void) => PromiseOrValue<T>): Promise<T> {
    return this.withLock(id, 'read', action);
  }

  public async withWriteLock<T>(id: ResourceIdentifier, action: (maintainLock: () => void) => PromiseOrValue<T>): Promise<T> {
    return this.withLock(id, 'write', action);
  }

  public async acquire(id: ResourceIdentifier): Promise<void> {
    const owner = randomUUID();
    this.beginOperation();
    try {
      await this.claim(`resource:${id.path}`, 'write', owner);
      this.resourceOwners.set(id.path, owner);
    } catch (error) {
      this.endOperation();
      throw error;
    }
  }

  public async release(id: ResourceIdentifier): Promise<void> {
    const owner = this.resourceOwners.get(id.path);
    if (!owner) throw new Error('This Redis locker does not own the resource lock');
    this.resourceOwners.delete(id.path);
    try { await this.releaseOwner(`resource:${id.path}`, 'write', owner); }
    finally { this.endOperation(); }
  }

  public async finalize(): Promise<void> {
    this.shuttingDown = true;
    // Stop retries first. Keep Redis available for in-flight grants and
    // owner-checked releases, including ancestor locks unwinding on shutdown.
    this.disconnecting ??= new Promise<void>(resolve => {
      if (this.outstanding === 0) resolve();
      else this.drained = resolve;
    }).then(() => {
      this.redis.disconnect(false);
    });
    await this.disconnecting;
  }

  private beginOperation(): void {
    if (this.shuttingDown) throw new Error('Redis locker is shutting down');
    this.outstanding++;
  }

  private endOperation(): void {
    if (--this.outstanding === 0) this.drained?.();
  }

  private async withLock<T>(id: ResourceIdentifier, mode: 'read' | 'write', action: (maintainLock: () => void) => PromiseOrValue<T>): Promise<T> {
    this.beginOperation();
    try {
      const owner = randomUUID();
      await this.claim(`rw:${id.path}`, mode, owner);
      try { return await action(() => undefined); }
      finally { await this.releaseOwner(`rw:${id.path}`, mode, owner); }
    } finally { this.endOperation(); }
  }

  private async claim(path: string, mode: 'read' | 'write', owner: string): Promise<void> {
    const key = this.namespace + path;
    // A Redis hash tag keeps the hint in the owner's slot. Custom names containing
    // braces already define their own hashing semantics. Preserve single-key
    // locking there and for callers with an explicit finite retry budget.
    const hint = this.retryCount < 0 && path.startsWith('rw:') && !/[{}]/u.test(key)
      ? `__XPOD_WRITE_WAIT__:{${key}}` : undefined;
    const context = metadataRequestContext.getStore();
    const entry = context?.hierarchyEntryPath;
    const waitingForHierarchy = Boolean(context?.waitingForHierarchy);
    const entrant = mode === 'read' && entry !== undefined && path === `rw:${entry}`;
    const started = performance.now();
    const admitAt = started + (entrant ? ENTRY_DEFERRAL_MS : MAX_READER_DEFERRAL_MS);
    for (let attempt = 0; ; attempt += 1) {
      // Never race an in-flight acquire against cancellation. On success the
      // caller enters withLock's finally before checking the request again.
      checkHierarchyWait();
      if (this.shuttingDown) throw new Error('Redis locker is shutting down');
      if (waitingForHierarchy && this.retryCount < 0 && performance.now() - started >= this.hierarchyMaxWaitMs) {
        throw new HttpError(
          503,
          'ServiceUnavailableHttpError',
          `Timed out waiting for Redis lock after ${this.hierarchyMaxWaitMs}ms`,
        );
      }
      // A reader can be nested under an existing read. Bound the preference
      // per caller so such a reader cannot deadlock with a queued writer.
      const keys = hint && (mode === 'write' || performance.now() < admitAt) ? [key, hint] : [key];
      const result = await this.evalScript(ACQUIRE, ACQUIRE_SHA, keys.length, ...keys, mode, owner);
      if (result === 1) return;
      if (this.retryCount >= 0 && attempt >= this.retryCount) throw new Error('Redis lock acquisition exhausted');
      // Only -1 identifies a held writer. Keep writer hint renewal and finite
      // retry budgets unchanged. Sample long waits at most four times a second.
      const slowRead = mode === 'read' && result === -1 && this.retryCount < 0 && performance.now() - started >= 1000;
      const interval = slowRead ? Math.max(250, this.retryDelay) : this.retryDelay;
      await delay(interval + Math.floor(Math.random() * this.retryJitter));
    }
  }

  private async releaseOwner(path: string, mode: 'read' | 'write', owner: string): Promise<void> {
    const key = `${this.namespace}${path}`;
    let lastError: unknown;
    for (let attempt = 0; attempt <= RELEASE_RETRY_DELAYS_MS.length; attempt += 1) {
      try {
        if (await this.evalScript(RELEASE, RELEASE_SHA, 1, key, mode, owner) !== 1) {
          const message = `Redis lock ownership lost for key=${key} mode=${mode} owner=${owner}; refusing to release another owner`;
          this.logger.error(message);
          throw new Error(message);
        }
        return;
      } catch (error) {
        if (error instanceof Error && error.message.startsWith('Redis lock ownership lost')) {
          throw error;
        }
        lastError = error;
        if (attempt < RELEASE_RETRY_DELAYS_MS.length) {
          const backoffMs = RELEASE_RETRY_DELAYS_MS[attempt];
          this.logger.warn(
            `Retrying Redis lock release for key=${key} mode=${mode} owner=${owner} `
            + `(attempt ${attempt + 1}/${RELEASE_RETRY_DELAYS_MS.length}, backoffMs=${backoffMs}): `
            + `${error instanceof Error ? error.message : String(error)}`,
          );
          await delay(backoffMs);
        }
      }
    }
    const detail = lastError instanceof Error ? lastError.message : String(lastError);
    this.logger.error(
      `CRITICAL: Failed to release Redis lock after ${RELEASE_RETRY_DELAYS_MS.length + 1} attempts; `
      + `lock may be stranded! key=${key} mode=${mode} owner=${owner}: ${detail}`,
    );
    throw lastError;
  }

  private async evalScript(script: string, sha: string, numKeys: number, ...args: (string | number)[]): Promise<unknown> {
    try {
      return await this.redis.evalsha(sha, numKeys, ...args);
    } catch (error) {
      if (!isNoScriptError(error)) throw error;
      return await this.redis.eval(script, numKeys, ...args);
    }
  }
}
