import Redis from 'ioredis';
import { getLoggerFor } from 'global-logger-factory';
import { RedisWorkloadLeaseStore, type WorkloadRedisClient } from './RedisWorkloadLeaseStore';
import { WorkloadAdmission } from './WorkloadAdmission';

import {
  affinityStorageKey,
  cooldownStorageKey,
  createSessionAffinityKeyDeriver,
  isExpired,
  rotationStorageKey,
  RotationCursorUnavailableError,
  type CredentialCooldownIdentity,
  type CredentialRotationIdentity,
  type SessionAffinityKeyDeriver,
  type SessionAffinityEntry,
  type SessionAffinityIdentity,
  type SessionAffinityStore,
} from './SessionAffinityStore';
import {
  attachRedisClientErrorHandler,
  closeRedisClient,
} from '../../../storage/redis/RedisClientLifecycle';

export interface RedisSessionAffinityStoreOptions {
  client: string | RedisSessionAffinityRedisClient;
  secret?: string | Uint8Array;
  keyDeriver?: SessionAffinityKeyDeriver;
  namespace?: string;
  ttlMs?: number;
  now?: () => Date;
}

export interface RedisSessionAffinityRedisClient {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, ...args: unknown[]): Promise<unknown>;
  del(key: string): Promise<unknown>;
  eval?: WorkloadRedisClient['eval'];
}

interface StoredAffinityEntry extends Omit<SessionAffinityEntry, 'expiresAt'> {
  expiresAt?: string;
}

// INCR and the bounded TTL update run in one script so concurrent replicas get
// distinct slots and the cursor cannot grow without a lifetime. A single key
// keeps the script Redis Cluster-safe.
const rotationCursorScript = `
local slot = redis.call('INCR', KEYS[1])
redis.call('PEXPIRE', KEYS[1], ARGV[1])
return slot
`;

export class RedisSessionAffinityStore implements SessionAffinityStore {
  public readonly workloadAdmission?: WorkloadAdmission;
  protected readonly logger = getLoggerFor(this);
  private readonly client: RedisSessionAffinityRedisClient;
  private readonly ownClient: Redis | undefined;
  private readonly prefix: string;
  private readonly keyDeriver: SessionAffinityKeyDeriver;
  private readonly ttlMs: number;
  private readonly now: () => Date;
  private shuttingDown = false;

  public constructor(options: RedisSessionAffinityStoreOptions) {
    this.prefix = options.namespace ?? 'xpod:';
    this.keyDeriver = createSessionAffinityKeyDeriver(options);
    this.ttlMs = options.ttlMs ?? 60 * 60 * 1000;
    this.now = options.now ?? (() => new Date());
    if (typeof options.client === 'string') {
      this.ownClient = new Redis(options.client, { lazyConnect: false });
      attachRedisClientErrorHandler(this.ownClient, {
        logger: this.logger,
        label: 'RedisSessionAffinityStore',
        isShuttingDown: () => this.shuttingDown,
      });
      this.client = this.ownClient;
    } else {
      this.client = options.client;
    }
    if (this.client.eval) {
      this.workloadAdmission = new WorkloadAdmission(new RedisWorkloadLeaseStore({
        eval: this.client.eval.bind(this.client),
      }, this.prefix));
    }
  }

  public async finalize(): Promise<void> {
    if (!this.ownClient) {
      return;
    }
    this.shuttingDown = true;
    await closeRedisClient(this.ownClient, {
      logger: this.logger,
      label: 'RedisSessionAffinityStore',
    });
  }

  public affinityKey(input: SessionAffinityIdentity): string {
    return affinityStorageKey(input, this.keyDeriver);
  }

  public cooldownKey(input: CredentialCooldownIdentity): string {
    return cooldownStorageKey(input, this.keyDeriver);
  }

  public rotationKey(input: CredentialRotationIdentity): string {
    return rotationStorageKey(input);
  }

  public async get(input: SessionAffinityIdentity): Promise<SessionAffinityEntry | undefined> {
    const raw = await this.client.get(this.toKey(this.affinityKey(input)));
    const entry = this.parseAffinity(raw);
    if (!entry) {
      return undefined;
    }
    const expiresAt = entry.expiresAt ? new Date(entry.expiresAt) : undefined;
    if (isExpired(expiresAt, this.now())) {
      await this.delete(input);
      return undefined;
    }
    return {
      ...entry,
      expiresAt,
    };
  }

  public async set(input: SessionAffinityEntry): Promise<void> {
    const expiresAt = input.expiresAt ?? new Date(this.now().getTime() + this.ttlMs);
    await this.setWithTtl(this.toKey(this.affinityKey(input)), {
      ...input,
      expiresAt: expiresAt.toISOString(),
    }, expiresAt);
  }

  public async delete(input: SessionAffinityIdentity): Promise<void> {
    await this.client.del(this.toKey(this.affinityKey(input)));
  }

  public async getCooldown(input: CredentialCooldownIdentity): Promise<Date | undefined> {
    const raw = await this.client.get(this.toKey(this.cooldownKey(input)));
    if (!raw) {
      return undefined;
    }
    const until = new Date(raw);
    if (!Number.isFinite(until.getTime()) || isExpired(until, this.now())) {
      await this.client.del(this.toKey(this.cooldownKey(input)));
      return undefined;
    }
    return until;
  }

  public async setCooldown(input: CredentialCooldownIdentity & { until: Date }): Promise<void> {
    await this.setWithTtl(this.toKey(this.cooldownKey(input)), input.until.toISOString(), input.until);
  }

  public async nextRotationSlot(input: CredentialRotationIdentity): Promise<number> {
    const evalScript = this.client.eval?.bind(this.client);
    if (!evalScript) {
      throw new RotationCursorUnavailableError('AI gateway Redis client does not support atomic rotation');
    }
    const key = this.toKey(this.rotationKey(input));
    const reply = await evalScript(rotationCursorScript, 1, key, Math.max(1, this.ttlMs));
    const slot = typeof reply === 'number' ? reply : Number(reply);
    if (!Number.isSafeInteger(slot) || slot < 1) {
      throw new RotationCursorUnavailableError('AI gateway Redis rotation returned an invalid slot');
    }
    return slot - 1;
  }

  public debugAffinityKey(input: SessionAffinityIdentity): string {
    return this.affinityKey(input);
  }

  private async setWithTtl(key: string, value: unknown, expiresAt: Date): Promise<void> {
    const ttl = Math.max(1, expiresAt.getTime() - this.now().getTime());
    const payload = typeof value === 'string' ? value : JSON.stringify(value);
    await this.client.set(key, payload, 'PX', ttl);
  }

  private toKey(key: string): string {
    return `${this.prefix}${key}`;
  }

  private parseAffinity(raw: string | null): StoredAffinityEntry | undefined {
    if (!raw) {
      return undefined;
    }
    try {
      const value = JSON.parse(raw) as Partial<StoredAffinityEntry>;
      if (
        typeof value.deployment !== 'string'
        || typeof value.webId !== 'string'
        || typeof value.conversationId !== 'string'
        || typeof value.provider !== 'string'
        || typeof value.credentialId !== 'string'
      ) {
        return undefined;
      }
      return value as StoredAffinityEntry;
    } catch (error: unknown) {
      this.logger.warn(`Failed to parse AI gateway affinity Redis payload: ${error}`);
      return undefined;
    }
  }
}
