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
import { combineFencingToken, runWithFencingLease, type FencingLease } from './FencingToken';

export interface UrlAwareRedisLockerOptions {
  redisClient?: string;
  attemptSettings_retryCount?: number;
  attemptSettings_retryDelay?: number;
  attemptSettings_retryJitter?: number;
  hierarchyMaxWaitMs?: number;
  /**
   * Enable monotonic per-resource fencing tokens for writer locks.
   * Defaults to `true`. `writerLeaseTtlMs > 0` requires `fencingEnabled: true`.
   */
  fencingEnabled?: boolean;
  /**
   * Bounded TTL (ms) for writer locks. Defaults to `15_000` when fenced, `0`
   * (non-expiring persistent barrier) when `fencingEnabled: false`.
   * Healthy slow writes stay alive via owner-checked Lua heartbeat renewal.
   */
  writerLeaseTtlMs?: number;
  /**
   * Lease (ms) of a reader, renewed while it reads. A writer removes readers whose
   * lease ran out, so a killed process cannot block a resource for good.
   * Defaults to `15_000` when fenced, `0` (readers never expire) otherwise.
   */
  readerLeaseTtlMs?: number;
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
// Bounded leases, renewed while the lock is held; writers also carry a monotonic fencing token.
// Shorter than a request waits for a lock, so after a crash others are delayed and do not fail.
// Three renewals fit in, which leaves room for a busy event loop.
export const DEFAULT_WRITER_LEASE_TTL_MS = 15_000;
export const DEFAULT_READER_LEASE_TTL_MS = 15_000;
// A reader without a lease comes from a release that had none. It may still be
// reading during a rolling update, so it gets this long from when a writer first meets it.
const UNLEASED_READER_GRACE_MS = 600_000;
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

// KEYS: [lockKey, leasesKey] or [lockKey, leasesKey, hintKey]
// ARGV: [owner, ttlMs]
// Leases are kept beside the lock, not in it: a release without leases still
// understands the lock, and never finds a field that it would not remove.
const ACQUIRE_LEASED_READ = `
  if redis.call('hexists', KEYS[1], 'writer') == 1 then return -1 end
  local field = 'reader:'..ARGV[1]
  if redis.call('hexists', KEYS[1], field) == 0 and KEYS[3] and redis.call('exists', KEYS[3]) == 1 then return 0 end
  local time = redis.call('time')
  local now = tonumber(time[1]) * 1000 + math.floor(tonumber(time[2]) / 1000)
  redis.call('hset', KEYS[1], field, ARGV[1])
  redis.call('zadd', KEYS[2], now + tonumber(ARGV[2]), ARGV[1])
  redis.call('pexpire', KEYS[2], ${2 * UNLEASED_READER_GRACE_MS})
  return 1
`;

// KEYS: [lockKey, leasesKey], ARGV: [owner, ttlMs]
const RENEW_READ = `
  if redis.call('hexists', KEYS[1], 'reader:'..ARGV[1]) == 0 then return 0 end
  local time = redis.call('time')
  local now = tonumber(time[1]) * 1000 + math.floor(tonumber(time[2]) / 1000)
  redis.call('zadd', KEYS[2], now + tonumber(ARGV[2]), ARGV[1])
  redis.call('pexpire', KEYS[2], ${2 * UNLEASED_READER_GRACE_MS})
  return 1
`;

// KEYS: [lockKey, leasesKey], ARGV: [owner]
const RELEASE_LEASED_READ = `
  redis.call('zrem', KEYS[2], ARGV[1])
  redis.call('hdel', KEYS[1], 'reader:'..ARGV[1])
  return 1
`;

// Atomic fenced writer acquire:
// - Returns { 1, epoch, seq } on grant (with PEXPIRE on KEYS[1] and monotonic
//   (epoch, seq) persisted on fence hash without TTL).
// - Uses wall-clock ms epoch + 20-bit intra-ms sequence so even if Redis loses
//   or restarts without the fence key, post-recovery tokens stay above earlier
//   tokens issued before the current wall-clock ms (no 64-bit float precision
//   loss in Lua).
// - Removes readers whose lease ran out before it gives way to readers.
// KEYS: [lockKey, fenceKey, leasesKey] (hasHint='0') or [lockKey, hintKey, fenceKey, leasesKey] (hasHint='1')
// ARGV: [owner, ttlMs, nowMs, hasHint, hasReaderLeases]
const ACQUIRE_FENCED_WRITE = `
  local owner = ARGV[1]
  local ttl = tonumber(ARGV[2])
  local now = tonumber(ARGV[3])
  local hasHint = ARGV[4] == '1'
  local lockKey = KEYS[1]
  local hintKey = hasHint and KEYS[2] or nil
  local fenceKey = hasHint and KEYS[3] or KEYS[2]
  local leasesKey = hasHint and KEYS[4] or KEYS[3]

  if redis.call('hget', lockKey, 'writer') == owner then
    if ttl > 0 then redis.call('pexpire', lockKey, ttl) end
    local epoch = redis.call('hget', fenceKey, 'epoch') or tostring(now)
    local seq = redis.call('hget', fenceKey, 'seq') or '1'
    return { 1, epoch, seq }
  end
  if ARGV[5] == '1' and redis.call('hexists', lockKey, 'writer') == 0 then
    local time = redis.call('time')
    local clock = tonumber(time[1]) * 1000 + math.floor(tonumber(time[2]) / 1000)
    for _, field in ipairs(redis.call('hkeys', lockKey)) do
      local reader = string.sub(field, 8)
      local deadline = redis.call('zscore', leasesKey, reader)
      if not deadline then
        redis.call('zadd', leasesKey, clock + ${UNLEASED_READER_GRACE_MS}, reader)
        redis.call('pexpire', leasesKey, ${2 * UNLEASED_READER_GRACE_MS})
      elseif tonumber(deadline) <= clock then
        redis.call('hdel', lockKey, field)
        redis.call('zrem', leasesKey, reader)
      end
    end
  end
  if redis.call('hlen', lockKey) > 0 then
    if hintKey and redis.call('pttl', hintKey) < 150 then
      redis.call('set', hintKey, '1', 'PX', 300)
    end
    return { 0 }
  end
  if hintKey then redis.call('del', hintKey) end
  redis.call('hset', lockKey, 'writer', owner)
  if ttl > 0 then redis.call('pexpire', lockKey, ttl) end
  local epoch = tonumber(redis.call('hget', fenceKey, 'epoch') or '0')
  local seq = tonumber(redis.call('hget', fenceKey, 'seq') or '0')
  if now > epoch then
    epoch = now
    seq = 1
  else
    seq = seq + 1
    if seq >= 1048576 then
      epoch = epoch + 1
      seq = 1
    end
  end
  redis.call('hset', fenceKey, 'epoch', tostring(epoch), 'seq', tostring(seq))
  return { 1, tostring(epoch), tostring(seq) }
`;

const RENEW_WRITE = `
  if redis.call('hget', KEYS[1], 'writer') == ARGV[1] then
    return redis.call('pexpire', KEYS[1], tonumber(ARGV[2]))
  end
  return 0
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
const ACQUIRE_FENCED_WRITE_SHA = createHash('sha1').update(ACQUIRE_FENCED_WRITE).digest('hex');
const RENEW_WRITE_SHA = createHash('sha1').update(RENEW_WRITE).digest('hex');
const RELEASE_SHA = createHash('sha1').update(RELEASE).digest('hex');
const ACQUIRE_LEASED_READ_SHA = createHash('sha1').update(ACQUIRE_LEASED_READ).digest('hex');
const RENEW_READ_SHA = createHash('sha1').update(RENEW_READ).digest('hex');
const RELEASE_LEASED_READ_SHA = createHash('sha1').update(RELEASE_LEASED_READ).digest('hex');

function isNoScriptError(error: unknown): boolean {
  return error instanceof Error && error.message.includes('NOSCRIPT');
}

function companionKeyFor(prefix: string, lockKey: string): string {
  // Preserve Redis Cluster slot co-location: reuse an existing {tag} if present,
  // otherwise hash-tag the lockKey itself.
  return /[{}]/u.test(lockKey) ? `${prefix}:${lockKey}` : `${prefix}:{${lockKey}}`;
}

function fenceKeyFor(lockKey: string): string {
  return companionKeyFor('__XPOD_FENCE__', lockKey);
}

function readerLeasesKeyFor(lockKey: string): string {
  return companionKeyFor('__XPOD_READER_LEASES__', lockKey);
}

interface ResourceOwnerEntry {
  readonly owner: string;
  readonly stopRenewal?: () => void;
}

/**
 * Shared owner-checked Redis locks.
 *
 * By default (`fencingEnabled: true`, `writerLeaseTtlMs: 15_000`), writer locks
 * issue a strictly monotonic fencing token propagated via `AsyncLocalStorage`
 * and enforce a bounded lease TTL kept alive by an owner-checked Lua heartbeat.
 * Crashed/SIGKILLed owners self-heal within `<= writerLeaseTtlMs`, and stale
 * late writes are rejected atomically by storage fencing guards. Readers hold a
 * renewed lease too, so the locks of a killed process run out on both sides.
 *
 * Setting `writerLeaseTtlMs > 0` with `fencingEnabled: false` is forbidden.
 * Destructive cross-system barriers (such as `PodLifecycleRedisLocker`) opt out
 * explicitly with `fencingEnabled: false, writerLeaseTtlMs: 0`.
 *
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
  public readonly fencingEnabled: boolean;
  public readonly writerLeaseTtlMs: number;
  public readonly readerLeaseTtlMs: number;
  private readonly renewIntervalMs: number;
  private readonly resourceOwners = new Map<string, ResourceOwnerEntry>();
  private shuttingDown = false;
  private outstanding = 0;
  private drained?: () => void;
  private disconnecting?: Promise<void>;

  public constructor(options: UrlAwareRedisLockerOptions = {}) {
    super();
    this.fencingEnabled = options.fencingEnabled ?? true;
    const requestedTtl = options.writerLeaseTtlMs ?? (this.fencingEnabled ? DEFAULT_WRITER_LEASE_TTL_MS : 0);
    if (!Number.isFinite(requestedTtl) || requestedTtl < 0) {
      throw new Error('UrlAwareRedisLocker writerLeaseTtlMs must be a non-negative finite number');
    }
    if (requestedTtl > 0 && !this.fencingEnabled) {
      throw new Error('UrlAwareRedisLocker refuses writerLeaseTtlMs > 0 without fencingEnabled=true');
    }
    const readerTtl = options.readerLeaseTtlMs ?? (this.fencingEnabled ? DEFAULT_READER_LEASE_TTL_MS : 0);
    if (!Number.isFinite(readerTtl) || readerTtl < 0) {
      throw new Error('UrlAwareRedisLocker readerLeaseTtlMs must be a non-negative finite number');
    }
    if (readerTtl > 0 && !this.fencingEnabled) {
      throw new Error('UrlAwareRedisLocker refuses readerLeaseTtlMs > 0 without fencingEnabled=true');
    }
    this.readerLeaseTtlMs = readerTtl;
    this.writerLeaseTtlMs = requestedTtl;
    this.renewIntervalMs = this.writerLeaseTtlMs > 0
      ? Math.max(20, Math.floor(this.writerLeaseTtlMs / 3))
      : 0;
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
    const lockPath = `resource:${id.path}`;
    this.beginOperation();
    try {
      const lease = await this.claim(lockPath, id.path, 'write', owner);
      const stopRenewal = lease && this.writerLeaseTtlMs > 0
        ? this.startWriterRenewal(lockPath, owner, lease)
        : undefined;
      this.resourceOwners.set(id.path, { owner, stopRenewal });
    } catch (error) {
      this.endOperation();
      throw error;
    }
  }

  public async release(id: ResourceIdentifier): Promise<void> {
    const entry = this.resourceOwners.get(id.path);
    if (!entry) throw new Error('This Redis locker does not own the resource lock');
    this.resourceOwners.delete(id.path);
    entry.stopRenewal?.();
    try { await this.releaseOwner(`resource:${id.path}`, 'write', entry.owner); }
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
      const lockPath = `rw:${id.path}`;
      const lease = await this.claim(lockPath, id.path, mode, owner);
      const stopRenewal = lease && this.writerLeaseTtlMs > 0
        ? this.startWriterRenewal(lockPath, owner, lease)
        : mode === 'read' && this.readerLeaseTtlMs > 0
          ? this.startReaderRenewal(lockPath, owner)
          : undefined;
      try {
        if (lease) {
          return await runWithFencingLease(lease, () => action(() => undefined));
        }
        return await action(() => undefined);
      } finally {
        stopRenewal?.();
        await this.releaseOwner(lockPath, mode, owner);
      }
    } finally { this.endOperation(); }
  }

  private startReaderRenewal(lockPath: string, owner: string): () => void {
    const key = `${this.namespace}${lockPath}`;
    let inFlight = false;
    const tick = async (): Promise<void> => {
      if (inFlight) return;
      inFlight = true;
      try {
        const result = await this.evalScript(
          RENEW_READ, RENEW_READ_SHA, 2, key, readerLeasesKeyFor(key), owner, this.readerLeaseTtlMs,
        );
        if (result !== 1 && !stopped) {
          stop();
          this.logger.error(`Reader lock lease ran out while still reading key=${key} owner=${owner}`);
        }
      } catch (error) {
        if (!stopped) {
          this.logger.warn(`Reader lock renewal error for key=${key} owner=${owner}: ${error instanceof Error ? error.message : String(error)}`);
        }
      } finally {
        inFlight = false;
      }
    };
    let stopped = false;
    const timer = setInterval(() => { void tick(); }, Math.max(20, Math.floor(this.readerLeaseTtlMs / 3)));
    timer.unref?.();
    const stop = (): void => {
      stopped = true;
      clearInterval(timer);
    };
    return stop;
  }

  private startWriterRenewal(lockPath: string, owner: string, lease: FencingLease): () => void {
    const key = `${this.namespace}${lockPath}`;
    let stopped = false;
    let inFlight = false;
    let lastRenewedAt = Date.now();

    const stop = (): void => {
      if (stopped) return;
      stopped = true;
      clearInterval(timer);
    };

    const tick = async (): Promise<void> => {
      if (stopped || inFlight || lease.expired) return;
      inFlight = true;
      try {
        const result = await this.evalScript(RENEW_WRITE, RENEW_WRITE_SHA, 1, key, owner, this.writerLeaseTtlMs);
        if (stopped) return;
        if (result !== 1) {
          lease.expired = true;
          stop();
          this.logger.error(
            `CRITICAL: Writer lock lease lost during renewal; marking lease expired `
            + `key=${key} owner=${owner} token=${lease.token}`,
          );
          return;
        }
        lastRenewedAt = Date.now();
      } catch (error) {
        if (stopped) return;
        const message = error instanceof Error ? error.message : String(error);
        if (Date.now() - lastRenewedAt >= this.writerLeaseTtlMs) {
          lease.expired = true;
          stop();
          this.logger.error(
            `CRITICAL: Writer lock renewal failed past lease TTL; marking lease expired `
            + `key=${key} owner=${owner} token=${lease.token}: ${message}`,
          );
          return;
        }
        this.logger.warn(
          `Transient Redis writer lock renewal error for key=${key} owner=${owner} token=${lease.token}: ${message}`,
        );
      } finally {
        inFlight = false;
      }
    };

    const timer = setInterval(() => { void tick(); }, this.renewIntervalMs);
    timer.unref?.();
    return stop;
  }

  private async claim(
    path: string,
    resourceKey: string,
    mode: 'read' | 'write',
    owner: string,
  ): Promise<FencingLease | undefined> {
    const key = this.namespace + path;
    // A Redis hash tag keeps the hint in the owner's slot. Custom names containing
    // braces already define their own hashing semantics. Preserve single-key
    // locking there and for callers with an explicit finite retry budget.
    const hint = this.retryCount < 0 && path.startsWith('rw:') && !/[{}]/u.test(key)
      ? `__XPOD_WRITE_WAIT__:{${key}}` : undefined;
    const useFencedWrite = mode === 'write' && this.fencingEnabled;
    const fenceKey = useFencedWrite ? fenceKeyFor(key) : undefined;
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

      let result: unknown;
      if (useFencedWrite && fenceKey) {
        const keys = [key, ...hint ? [hint] : [], fenceKey, readerLeasesKeyFor(key)];
        const raw = await this.evalScript(
          ACQUIRE_FENCED_WRITE,
          ACQUIRE_FENCED_WRITE_SHA,
          keys.length,
          ...keys,
          owner,
          this.writerLeaseTtlMs,
          Date.now(),
          hint ? '1' : '0',
          this.readerLeaseTtlMs > 0 ? '1' : '0',
        );
        if (Array.isArray(raw) && raw[0] === 1) {
          if (raw.length < 3 || raw[1] === undefined || raw[2] === undefined) {
            throw new Error(`Redis fenced writer acquire returned invalid token payload for key=${key}`);
          }
          const token = combineFencingToken(String(raw[1]), String(raw[2]));
          return { resourceKey, token, leaseId: owner, expired: false };
        }
        result = Array.isArray(raw) ? raw[0] : raw;
      } else {
        // A reader can be nested under an existing read. Bound the preference
        // per caller so such a reader cannot deadlock with a queued writer.
        const hints = hint && (mode === 'write' || performance.now() < admitAt) ? [hint] : [];
        if (mode === 'read' && this.readerLeaseTtlMs > 0) {
          const keys = [key, readerLeasesKeyFor(key), ...hints];
          result = await this.evalScript(ACQUIRE_LEASED_READ, ACQUIRE_LEASED_READ_SHA, keys.length, ...keys, owner, this.readerLeaseTtlMs);
        } else {
          const keys = [key, ...hints];
          result = await this.evalScript(ACQUIRE, ACQUIRE_SHA, keys.length, ...keys, mode, owner);
        }
        if (result === 1) return undefined;
      }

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
        const released = mode === 'read' && this.readerLeaseTtlMs > 0
          ? await this.evalScript(RELEASE_LEASED_READ, RELEASE_LEASED_READ_SHA, 2, key, readerLeasesKeyFor(key), owner)
          : await this.evalScript(RELEASE, RELEASE_SHA, 1, key, mode, owner);
        if (released !== 1) {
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
