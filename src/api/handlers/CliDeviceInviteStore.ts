import { createHash, randomBytes, randomUUID } from 'node:crypto';
import Redis from 'ioredis';
import type { CliDeviceRole } from './CliDeviceAuthStore';

export interface CliDeviceInviteRecord {
  id: string;
  tokenHash: string;
  webId: string;
  podUrl?: string;
  origin: string;
  deviceName?: string;
  deviceRole: CliDeviceRole;
  createdAt: number;
  expiresAt: number;
  usedAt?: number;
}

export type PublicCliDeviceInvite = Omit<CliDeviceInviteRecord, 'tokenHash'>;

export interface CreateCliDeviceInviteInput {
  webId: string;
  podUrl?: string;
  origin: string;
  deviceName?: string;
  deviceRole?: CliDeviceRole;
  expiresInSeconds?: number;
}

export interface CreatedCliDeviceInvite {
  invite: PublicCliDeviceInvite;
  inviteToken: string;
}

export interface CliDeviceInviteStore {
  create(input: CreateCliDeviceInviteInput): Promise<CreatedCliDeviceInvite>;
  listByOwner(webId: string): Promise<PublicCliDeviceInvite[]>;
  revoke(webId: string, id: string): Promise<boolean>;
  consume(rawInviteToken: string): Promise<PublicCliDeviceInvite | undefined>;
  close?(): Promise<void> | void;
}

const INVITE_TOKEN_PREFIX = 'xpod_join_v1_';
const DEFAULT_INVITE_EXPIRES_IN_SECONDS = 600;
const MIN_INVITE_EXPIRES_IN_SECONDS = 60;
const MAX_INVITE_EXPIRES_IN_SECONDS = 1_800;
const MAX_INVITES = 10_000;

export function hashInviteToken(rawToken: string): string {
  return createHash('sha256').update(rawToken, 'utf8').digest('hex');
}

export function generateInviteToken(): string {
  return `${INVITE_TOKEN_PREFIX}${randomBytes(32).toString('base64url')}`;
}

function sanitizeOptionalText(raw: string | undefined, maxLength: number): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const cleaned = raw.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, maxLength);
  return cleaned || undefined;
}

function toPublicInvite(record: CliDeviceInviteRecord): PublicCliDeviceInvite {
  const { tokenHash: _omit, ...publicRecord } = record;
  return { ...publicRecord };
}

function clampInviteTtlSeconds(raw?: number): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) {
    return DEFAULT_INVITE_EXPIRES_IN_SECONDS;
  }
  return Math.max(MIN_INVITE_EXPIRES_IN_SECONDS, Math.min(MAX_INVITE_EXPIRES_IN_SECONDS, Math.round(raw)));
}

/**
 * In-memory single-use device invite store. Stores only SHA-256 hashes of
 * invite tokens; never stores raw invite tokens or long-lived credentials.
 */
export class MemoryCliDeviceInviteStore implements CliDeviceInviteStore {
  private readonly byHash = new Map<string, CliDeviceInviteRecord>();
  private readonly hashById = new Map<string, string>();
  private readonly now: () => number;

  public constructor(options: { now?: () => number } = {}) {
    this.now = options.now ?? (() => Date.now());
  }

  public async create(input: CreateCliDeviceInviteInput): Promise<CreatedCliDeviceInvite> {
    this.evictExpired();
    if (this.byHash.size >= MAX_INVITES) {
      const oldestHash = this.byHash.keys().next().value;
      if (oldestHash) {
        this.deleteByHash(oldestHash);
      }
    }

    const now = this.now();
    const ttlSeconds = clampInviteTtlSeconds(input.expiresInSeconds);
    const inviteToken = generateInviteToken();
    const tokenHash = hashInviteToken(inviteToken);
    const record: CliDeviceInviteRecord = {
      id: randomUUID(),
      tokenHash,
      webId: input.webId,
      ...(input.podUrl ? { podUrl: input.podUrl } : {}),
      origin: input.origin,
      ...(sanitizeOptionalText(input.deviceName, 80)
        ? { deviceName: sanitizeOptionalText(input.deviceName, 80) }
        : {}),
      deviceRole: input.deviceRole === 'controller' ? 'controller' : 'workstation',
      createdAt: now,
      expiresAt: now + ttlSeconds * 1_000,
    };

    this.byHash.set(tokenHash, record);
    this.hashById.set(record.id, tokenHash);
    return { invite: toPublicInvite(record), inviteToken };
  }

  public async listByOwner(webId: string): Promise<PublicCliDeviceInvite[]> {
    this.evictExpired();
    const items: PublicCliDeviceInvite[] = [];
    for (const record of this.byHash.values()) {
      if (record.webId === webId && record.usedAt === undefined) {
        items.push(toPublicInvite(record));
      }
    }
    items.sort((a, b) => b.createdAt - a.createdAt);
    return items;
  }

  public async revoke(webId: string, id: string): Promise<boolean> {
    const hash = this.hashById.get(id);
    if (!hash) return false;
    const record = this.byHash.get(hash);
    if (!record || record.webId !== webId) return false;
    this.deleteByHash(hash);
    return true;
  }

  public async consume(rawInviteToken: string): Promise<PublicCliDeviceInvite | undefined> {
    const trimmed = rawInviteToken.trim();
    if (!trimmed.startsWith(INVITE_TOKEN_PREFIX) || trimmed.length > 256) {
      return undefined;
    }
    const tokenHash = hashInviteToken(trimmed);
    const record = this.byHash.get(tokenHash);
    if (!record) return undefined;
    const now = this.now();
    if (now >= record.expiresAt || record.usedAt !== undefined) {
      this.deleteByHash(tokenHash);
      return undefined;
    }
    record.usedAt = now;
    const result = toPublicInvite(record);
    // Single-use: remove immediately after consumption.
    this.deleteByHash(tokenHash);
    return result;
  }

  private deleteByHash(tokenHash: string): void {
    const record = this.byHash.get(tokenHash);
    this.byHash.delete(tokenHash);
    if (record) {
      this.hashById.delete(record.id);
    }
  }

  private evictExpired(): void {
    const now = this.now();
    for (const [tokenHash, record] of this.byHash) {
      if (now >= record.expiresAt) {
        this.deleteByHash(tokenHash);
      }
    }
  }
}

const CONSUME_LUA = `
local raw = redis.call('GET', KEYS[1])
if not raw then return nil end
redis.call('DEL', KEYS[1])
return raw
`;

/**
 * Redis-backed single-use device invite store. Only SHA-256 hashes are used as
 * keys and stored records exclude raw invite tokens.
 */
export class RedisCliDeviceInviteStore implements CliDeviceInviteStore {
  private readonly redis: Redis;
  private readonly prefix: string;

  public constructor(redisUrl: string, prefix = 'xpod:cli-device-invite:') {
    this.redis = new Redis(redisUrl, { lazyConnect: false, maxRetriesPerRequest: 2 });
    this.prefix = prefix;
  }

  private hashKey(tokenHash: string): string {
    return `${this.prefix}hash:${tokenHash}`;
  }

  private idKey(id: string): string {
    return `${this.prefix}id:${id}`;
  }

  private ownerSetKey(webId: string): string {
    return `${this.prefix}owner:${hashInviteToken(webId)}`;
  }

  public async create(input: CreateCliDeviceInviteInput): Promise<CreatedCliDeviceInvite> {
    const now = Date.now();
    const ttlSeconds = clampInviteTtlSeconds(input.expiresInSeconds);
    const inviteToken = generateInviteToken();
    const tokenHash = hashInviteToken(inviteToken);
    const safeName = sanitizeOptionalText(input.deviceName, 80);
    const record: CliDeviceInviteRecord = {
      id: randomUUID(),
      tokenHash,
      webId: input.webId,
      ...(input.podUrl ? { podUrl: input.podUrl } : {}),
      origin: input.origin,
      ...(safeName ? { deviceName: safeName } : {}),
      deviceRole: input.deviceRole === 'controller' ? 'controller' : 'workstation',
      createdAt: now,
      expiresAt: now + ttlSeconds * 1_000,
    };

    const ownerKey = this.ownerSetKey(input.webId);
    await this.redis
      .multi()
      .set(this.hashKey(tokenHash), JSON.stringify(record), 'EX', ttlSeconds)
      .set(this.idKey(record.id), tokenHash, 'EX', ttlSeconds)
      .sadd(ownerKey, record.id)
      .expire(ownerKey, MAX_INVITE_EXPIRES_IN_SECONDS)
      .exec();

    return { invite: toPublicInvite(record), inviteToken };
  }

  public async listByOwner(webId: string): Promise<PublicCliDeviceInvite[]> {
    const ownerKey = this.ownerSetKey(webId);
    const ids = await this.redis.smembers(ownerKey);
    if (ids.length === 0) return [];
    const items: PublicCliDeviceInvite[] = [];
    const staleIds: string[] = [];
    const now = Date.now();
    for (const id of ids) {
      const hash = await this.redis.get(this.idKey(id));
      if (!hash) { staleIds.push(id); continue; }
      const raw = await this.redis.get(this.hashKey(hash));
      if (!raw) { staleIds.push(id); continue; }
      const record = JSON.parse(raw) as CliDeviceInviteRecord;
      if (record.webId !== webId || now >= record.expiresAt || record.usedAt !== undefined) {
        staleIds.push(id);
        continue;
      }
      items.push(toPublicInvite(record));
    }
    if (staleIds.length > 0) {
      await this.redis.srem(ownerKey, ...staleIds);
    }
    items.sort((a, b) => b.createdAt - a.createdAt);
    return items;
  }

  public async revoke(webId: string, id: string): Promise<boolean> {
    const hash = await this.redis.get(this.idKey(id));
    if (!hash) {
      await this.redis.srem(this.ownerSetKey(webId), id);
      return false;
    }
    const raw = await this.redis.get(this.hashKey(hash));
    if (!raw) {
      await this.redis.multi().del(this.idKey(id)).srem(this.ownerSetKey(webId), id).exec();
      return false;
    }
    const record = JSON.parse(raw) as CliDeviceInviteRecord;
    if (record.webId !== webId) return false;
    await this.redis
      .multi()
      .del(this.hashKey(hash))
      .del(this.idKey(id))
      .srem(this.ownerSetKey(webId), id)
      .exec();
    return true;
  }

  public async consume(rawInviteToken: string): Promise<PublicCliDeviceInvite | undefined> {
    const trimmed = rawInviteToken.trim();
    if (!trimmed.startsWith(INVITE_TOKEN_PREFIX) || trimmed.length > 256) {
      return undefined;
    }
    const tokenHash = hashInviteToken(trimmed);
    const raw = await this.redis.eval(CONSUME_LUA, 1, this.hashKey(tokenHash)) as string | null;
    if (!raw) return undefined;
    const record = JSON.parse(raw) as CliDeviceInviteRecord;
    await this.redis
      .multi()
      .del(this.idKey(record.id))
      .srem(this.ownerSetKey(record.webId), record.id)
      .exec();
    const now = Date.now();
    if (now >= record.expiresAt || record.usedAt !== undefined) {
      return undefined;
    }
    record.usedAt = now;
    return toPublicInvite(record);
  }

  public async close(): Promise<void> {
    await this.redis.quit().catch(() => {
      this.redis.disconnect();
    });
  }
}

export function createCliDeviceInviteStore(options: { redisUrl?: string } = {}): CliDeviceInviteStore {
  if (options.redisUrl) {
    return new RedisCliDeviceInviteStore(options.redisUrl);
  }
  return new MemoryCliDeviceInviteStore();
}
