import { createHash } from 'node:crypto';
import {
  hostHarnessThreadLocalId,
  type HostSessionStatus,
} from '../HostSessionSyncService';
import { validateDirectHttpUrl } from './transport';

export const DEFAULT_CATALOG_TTL_SECONDS = 7 * 24 * 60 * 60;
export const DEFAULT_CATALOG_MAX_PER_OWNER = 1_000;
export const DEFAULT_CATALOG_MAX_TOTAL = 10_000;

/**
 * Metadata-only host harness session catalog entry.
 *
 * INVARIANT: This structure MUST NEVER contain message bodies. Full message
 * history stays on the owning host machine and is fetched on demand via
 * `HostTransportRouter` (`op: 'read_messages'`).
 */
export interface HostSessionCatalogEntry {
  sessionKey: string;
  ownerWebId: string;
  podUrl: string;
  harnessId: string;
  harnessName: string;
  nativeSessionId: string;
  title: string;
  deviceId: string;
  hostId: string;
  hostName: string;
  cwd?: string;
  gitBranch?: string;
  model?: string;
  sourcePath?: string;
  directUrl?: string;
  status: HostSessionStatus;
  sessionStatus: HostSessionStatus;
  resumable: boolean;
  canTakeover: boolean;
  canFork: boolean;
  canContinueWhileActive?: boolean;
  canQueueUntilIdle?: boolean;
  executorId?: string;
  messageCount: number;
  lastMessagePreview?: string;
  forkedFromThreadIri?: string;
  forkedFromNativeSessionId?: string;
  createdAt: string;
  updatedAt: string;
  syncedAt: string;
  surfaceRole: 'worker';
  hideableAsWorker: true;
  source: 'host-harness';
}

export interface HostSessionCatalogFilter {
  harness?: string;
  host?: string;
  device?: string;
  limit?: number;
}

export interface HostSessionCatalogStore {
  upsertBatch(ownerWebId: string, entries: readonly HostSessionCatalogEntry[]): Promise<void>;
  list(ownerWebId: string, filter?: HostSessionCatalogFilter): Promise<HostSessionCatalogEntry[]>;
  get(ownerWebId: string, sessionKey: string): Promise<HostSessionCatalogEntry | undefined>;
}

export function deriveHostSessionCatalogKey(
  deviceId: string,
  harnessId: string,
  nativeSessionId: string,
): string {
  return hostHarnessThreadLocalId(deviceId, harnessId, nativeSessionId);
}

/**
 * Defense-in-depth sanitizer guaranteeing zero message bodies enter either
 * in-memory or Redis catalog stores.
 */
function stripMessageBodies(entry: HostSessionCatalogEntry): HostSessionCatalogEntry {
  const safeDirectUrl = validateDirectHttpUrl(entry.directUrl);
  const {
    // Strip any accidental message payload carried by untyped callers.
    messages: _ignoredMessages,
    ...rest
  } = entry as HostSessionCatalogEntry & { messages?: unknown };
  return {
    ...rest,
    ...(safeDirectUrl ? { directUrl: safeDirectUrl } : { directUrl: undefined }),
  };
}

function matchesFilter(entry: HostSessionCatalogEntry, filter?: HostSessionCatalogFilter): boolean {
  if (!filter) return true;
  if (filter.harness && entry.harnessId !== filter.harness.trim().toLowerCase()) return false;
  if (filter.host && entry.hostId !== filter.host.trim()) return false;
  if (filter.device && entry.deviceId !== filter.device.trim()) return false;
  return true;
}

function sortAndLimit(
  entries: HostSessionCatalogEntry[],
  filter?: HostSessionCatalogFilter,
): HostSessionCatalogEntry[] {
  const sorted = entries
    .filter((entry) => matchesFilter(entry, filter))
    .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
  const limit = filter?.limit && Number.isFinite(filter.limit)
    ? Math.max(1, Math.min(200, Math.floor(filter.limit)))
    : 50;
  return sorted.slice(0, limit);
}

export interface InMemoryHostSessionCatalogStoreOptions {
  ttlMs?: number;
  maxPerOwner?: number;
  maxTotal?: number;
  now?: () => number;
}

interface StoredInMemoryEntry {
  entry: HostSessionCatalogEntry;
  expiresAtMs: number;
}

export class InMemoryHostSessionCatalogStore implements HostSessionCatalogStore {
  private readonly ttlMs: number;
  private readonly maxPerOwner: number;
  private readonly maxTotal: number;
  private readonly now: () => number;
  private readonly byOwner = new Map<string, Map<string, StoredInMemoryEntry>>();

  public constructor(options: InMemoryHostSessionCatalogStoreOptions = {}) {
    this.ttlMs = Math.max(1_000, options.ttlMs ?? DEFAULT_CATALOG_TTL_SECONDS * 1_000);
    this.maxPerOwner = Math.max(1, options.maxPerOwner ?? DEFAULT_CATALOG_MAX_PER_OWNER);
    this.maxTotal = Math.max(this.maxPerOwner, options.maxTotal ?? DEFAULT_CATALOG_MAX_TOTAL);
    this.now = options.now ?? (() => Date.now());
  }

  public async upsertBatch(ownerWebId: string, entries: readonly HostSessionCatalogEntry[]): Promise<void> {
    if (entries.length === 0) return;
    this.pruneExpired();
    const expiresAtMs = this.now() + this.ttlMs;

    let ownerMap = this.byOwner.get(ownerWebId);
    if (!ownerMap) {
      ownerMap = new Map();
      this.byOwner.set(ownerWebId, ownerMap);
    }

    for (const raw of entries) {
      const clean = stripMessageBodies({ ...raw, ownerWebId });
      ownerMap.set(clean.sessionKey, { entry: clean, expiresAtMs });
    }

    this.evictIfNeeded(ownerMap);
  }

  public async list(
    ownerWebId: string,
    filter?: HostSessionCatalogFilter,
  ): Promise<HostSessionCatalogEntry[]> {
    this.pruneExpired();
    const ownerMap = this.byOwner.get(ownerWebId);
    if (!ownerMap) return [];
    const results = Array.from(ownerMap.values(), (row) => ({ ...row.entry }));
    return sortAndLimit(results, filter);
  }

  public async get(
    ownerWebId: string,
    sessionKey: string,
  ): Promise<HostSessionCatalogEntry | undefined> {
    this.pruneExpired();
    const row = this.byOwner.get(ownerWebId)?.get(sessionKey);
    return row ? { ...row.entry } : undefined;
  }

  private pruneExpired(): void {
    const nowMs = this.now();
    for (const [owner, ownerMap] of this.byOwner.entries()) {
      for (const [key, row] of ownerMap.entries()) {
        if (row.expiresAtMs <= nowMs) {
          ownerMap.delete(key);
        }
      }
      if (ownerMap.size === 0) {
        this.byOwner.delete(owner);
      }
    }
  }

  private totalSize(): number {
    let total = 0;
    for (const map of this.byOwner.values()) {
      total += map.size;
    }
    return total;
  }

  private evictIfNeeded(ownerMap: Map<string, StoredInMemoryEntry>): void {
    while (ownerMap.size > this.maxPerOwner) {
      const oldestKey = this.findOldestKey(ownerMap);
      if (!oldestKey) break;
      ownerMap.delete(oldestKey);
    }
    while (this.totalSize() > this.maxTotal) {
      let oldestOwner: string | undefined;
      let oldestKey: string | undefined;
      let oldestUpdated = Infinity;
      for (const [owner, map] of this.byOwner.entries()) {
        for (const [key, row] of map.entries()) {
          const ts = Date.parse(row.entry.updatedAt) || 0;
          if (ts < oldestUpdated) {
            oldestUpdated = ts;
            oldestOwner = owner;
            oldestKey = key;
          }
        }
      }
      if (!oldestOwner || !oldestKey) break;
      const targetMap = this.byOwner.get(oldestOwner);
      targetMap?.delete(oldestKey);
      if (targetMap && targetMap.size === 0) {
        this.byOwner.delete(oldestOwner);
      }
    }
  }

  private findOldestKey(map: Map<string, StoredInMemoryEntry>): string | undefined {
    let oldestKey: string | undefined;
    let oldestUpdated = Infinity;
    for (const [key, row] of map.entries()) {
      const ts = Date.parse(row.entry.updatedAt) || 0;
      if (ts < oldestUpdated) {
        oldestUpdated = ts;
        oldestKey = key;
      }
    }
    return oldestKey;
  }
}

/** Minimal Redis hash surface compatible with `ioredis` and unit-test mocks. */
export interface HostSessionCatalogRedisClient {
  hset(key: string, values: Record<string, string>): Promise<unknown>;
  hget(key: string, field: string): Promise<string | null>;
  hgetall(key: string): Promise<Record<string, string>>;
  expire(key: string, seconds: number): Promise<unknown>;
}

export interface RedisHostSessionCatalogStoreOptions {
  client: HostSessionCatalogRedisClient;
  keyPrefix?: string;
  ttlSeconds?: number;
}

export function redisCatalogKey(ownerWebId: string, keyPrefix = 'xpod:host-sessions:catalog:'): string {
  const hash = createHash('sha256').update(ownerWebId).digest('hex').slice(0, 32);
  return `${keyPrefix}${hash}`;
}

export class RedisHostSessionCatalogStore implements HostSessionCatalogStore {
  private readonly client: HostSessionCatalogRedisClient;
  private readonly keyPrefix: string;
  private readonly ttlSeconds: number;

  public constructor(options: RedisHostSessionCatalogStoreOptions) {
    this.client = options.client;
    this.keyPrefix = options.keyPrefix ?? 'xpod:host-sessions:catalog:';
    this.ttlSeconds = Math.max(60, Math.floor(options.ttlSeconds ?? DEFAULT_CATALOG_TTL_SECONDS));
  }

  public async upsertBatch(ownerWebId: string, entries: readonly HostSessionCatalogEntry[]): Promise<void> {
    if (entries.length === 0) return;
    const key = redisCatalogKey(ownerWebId, this.keyPrefix);
    const values: Record<string, string> = {};
    for (const raw of entries) {
      const clean = stripMessageBodies({ ...raw, ownerWebId });
      values[clean.sessionKey] = JSON.stringify(clean);
    }
    await this.client.hset(key, values);
    await this.client.expire(key, this.ttlSeconds);
  }

  public async list(
    ownerWebId: string,
    filter?: HostSessionCatalogFilter,
  ): Promise<HostSessionCatalogEntry[]> {
    const key = redisCatalogKey(ownerWebId, this.keyPrefix);
    const rawMap = await this.client.hgetall(key);
    const entries: HostSessionCatalogEntry[] = [];
    for (const raw of Object.values(rawMap)) {
      try {
        const parsed = JSON.parse(raw) as HostSessionCatalogEntry;
        if (parsed && parsed.ownerWebId === ownerWebId && typeof parsed.sessionKey === 'string') {
          entries.push(stripMessageBodies(parsed));
        }
      } catch {
        // Skip corrupt catalog JSON entries cleanly.
      }
    }
    return sortAndLimit(entries, filter);
  }

  public async get(
    ownerWebId: string,
    sessionKey: string,
  ): Promise<HostSessionCatalogEntry | undefined> {
    const key = redisCatalogKey(ownerWebId, this.keyPrefix);
    const raw = await this.client.hget(key, sessionKey);
    if (!raw) return undefined;
    try {
      const parsed = JSON.parse(raw) as HostSessionCatalogEntry;
      if (parsed && parsed.ownerWebId === ownerWebId && parsed.sessionKey === sessionKey) {
        return stripMessageBodies(parsed);
      }
      return undefined;
    } catch {
      return undefined;
    }
  }
}
