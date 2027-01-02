import { createHash, randomUUID } from 'node:crypto';
import {
  sanitizeHarnessModelOptions,
  type HostHarnessModelOption,
} from '@undefineds.co/xpod-client';
import {
  HOST_SESSION_MAX_HARNESSES,
  HOST_SESSION_MAX_MODELS_PER_HARNESS,
  hostHarnessThreadLocalId,
  type HostSessionStatus,
} from '../HostSessionSyncService';
import { validateDirectHttpUrl } from './transport';

export const DEFAULT_CATALOG_TTL_SECONDS = 7 * 24 * 60 * 60;
export const DEFAULT_CATALOG_MAX_PER_OWNER = 1_000;
export const DEFAULT_CATALOG_MAX_TOTAL = 10_000;
export const DEFAULT_CATALOG_MAX_HARNESS_DEVICES_PER_OWNER = 64;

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

export interface HostSessionCatalogHarnessEntry {
  ownerWebId: string;
  deviceId: string;
  harnessId: string;
  harnessName: string;
  supportsCreate: boolean;
  models?: HostHarnessModelOption[];
  syncedAt: string;
}

export interface HostSessionCatalogStore {
  upsertBatch(ownerWebId: string, entries: readonly HostSessionCatalogEntry[]): Promise<void>;
  list(ownerWebId: string, filter?: HostSessionCatalogFilter): Promise<HostSessionCatalogEntry[]>;
  get(ownerWebId: string, sessionKey: string): Promise<HostSessionCatalogEntry | undefined>;
  pruneDeviceSessions?(
    ownerWebId: string,
    deviceId: string,
    keepSessionKeys: ReadonlySet<string>,
    harnessIds?: ReadonlySet<string>,
  ): Promise<number>;
  upsertHarnesses?(ownerWebId: string, deviceId: string, entries: readonly HostSessionCatalogHarnessEntry[]): Promise<void>;
  listHarnesses?(ownerWebId: string, deviceId?: string): Promise<HostSessionCatalogHarnessEntry[]>;
  getCatalogEpoch?(ownerWebId?: string): Promise<string>;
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

function normalizeHarnessScope(harnessIds?: ReadonlySet<string>): Set<string> | undefined {
  if (!harnessIds || harnessIds.size === 0) return undefined;
  const normalized = new Set<string>();
  for (const id of harnessIds) {
    const clean = id.trim().toLowerCase();
    if (clean) normalized.add(clean);
  }
  return normalized.size > 0 ? normalized : undefined;
}

function matchesFilter(entry: HostSessionCatalogEntry, filter?: HostSessionCatalogFilter): boolean {
  if (!filter) return true;
  if (filter.harness && entry.harnessId !== filter.harness.trim().toLowerCase()) return false;
  if (filter.host && entry.hostId !== filter.host.trim()) return false;
  if (filter.device && entry.deviceId !== filter.device.trim()) return false;
  return true;
}

function compareByUpdatedAtDesc(a: HostSessionCatalogEntry, b: HostSessionCatalogEntry): number {
  return (Date.parse(b.updatedAt) || 0) - (Date.parse(a.updatedAt) || 0);
}

function sortAndLimit(
  entries: HostSessionCatalogEntry[],
  filter?: HostSessionCatalogFilter,
): HostSessionCatalogEntry[] {
  const filtered = entries.filter((entry) => matchesFilter(entry, filter));
  const limit = filter?.limit && Number.isFinite(filter.limit)
    ? Math.max(1, Math.min(200, Math.floor(filter.limit)))
    : 50;

  if (filter?.harness || filtered.length <= limit) {
    return filtered.sort(compareByUpdatedAtDesc).slice(0, limit);
  }

  const bucketsByHarness = new Map<string, HostSessionCatalogEntry[]>();
  for (const entry of filtered) {
    let bucket = bucketsByHarness.get(entry.harnessId);
    if (!bucket) {
      bucket = [];
      bucketsByHarness.set(entry.harnessId, bucket);
    }
    bucket.push(entry);
  }

  if (bucketsByHarness.size <= 1) {
    return filtered.sort(compareByUpdatedAtDesc).slice(0, limit);
  }

  const buckets = Array.from(bucketsByHarness.entries(), ([ harnessId, items ]) => ({
    harnessId,
    items: items.sort(compareByUpdatedAtDesc),
  }));
  buckets.sort((a, b) => {
    const diff = compareByUpdatedAtDesc(a.items[0]!, b.items[0]!);
    if (diff !== 0) return diff;
    return a.harnessId < b.harnessId ? -1 : a.harnessId > b.harnessId ? 1 : 0;
  });

  const selected: HostSessionCatalogEntry[] = [];
  for (let round = 0; selected.length < limit; round += 1) {
    let addedInRound = false;
    for (const bucket of buckets) {
      const entry = bucket.items[round];
      if (!entry) continue;
      selected.push(entry);
      addedInRound = true;
      if (selected.length >= limit) break;
    }
    if (!addedInRound) break;
  }

  return selected.sort(compareByUpdatedAtDesc);
}

export interface InMemoryHostSessionCatalogStoreOptions {
  ttlMs?: number;
  maxPerOwner?: number;
  maxTotal?: number;
  now?: () => number;
}

function sanitizeHarnessEntry(
  raw: HostSessionCatalogHarnessEntry,
  ownerWebId: string,
  deviceId: string,
): HostSessionCatalogHarnessEntry {
  const models = Array.isArray(raw.models)
    ? sanitizeHarnessModelOptions(raw.models.slice(0, HOST_SESSION_MAX_MODELS_PER_HARNESS))
    : [];
  return {
    ownerWebId,
    deviceId,
    harnessId: raw.harnessId.trim().toLowerCase().slice(0, 64),
    harnessName: (raw.harnessName || raw.harnessId).trim().slice(0, 80),
    supportsCreate: raw.supportsCreate === true,
    ...(models.length > 0 ? { models } : {}),
    syncedAt: raw.syncedAt,
  };
}

interface StoredInMemoryEntry {
  entry: HostSessionCatalogEntry;
  expiresAtMs: number;
}

interface StoredInMemoryHarnessEntry {
  entry: HostSessionCatalogHarnessEntry;
  expiresAtMs: number;
}

export class InMemoryHostSessionCatalogStore implements HostSessionCatalogStore {
  private readonly ttlMs: number;
  private readonly maxPerOwner: number;
  private readonly maxTotal: number;
  private readonly maxHarnessesPerOwner: number;
  private readonly now: () => number;
  private readonly byOwner = new Map<string, Map<string, StoredInMemoryEntry>>();
  private readonly harnessesByOwner = new Map<string, Map<string, StoredInMemoryHarnessEntry>>();
  private readonly catalogEpoch = randomUUID();

  public constructor(options: InMemoryHostSessionCatalogStoreOptions = {}) {
    this.ttlMs = Math.max(1_000, options.ttlMs ?? DEFAULT_CATALOG_TTL_SECONDS * 1_000);
    this.maxPerOwner = Math.max(1, options.maxPerOwner ?? DEFAULT_CATALOG_MAX_PER_OWNER);
    this.maxTotal = Math.max(this.maxPerOwner, options.maxTotal ?? DEFAULT_CATALOG_MAX_TOTAL);
    this.maxHarnessesPerOwner = DEFAULT_CATALOG_MAX_HARNESS_DEVICES_PER_OWNER * HOST_SESSION_MAX_HARNESSES;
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

  public async pruneDeviceSessions(
    ownerWebId: string,
    deviceId: string,
    keepSessionKeys: ReadonlySet<string>,
    harnessIds?: ReadonlySet<string>,
  ): Promise<number> {
    const cleanDeviceId = deviceId.trim();
    if (!cleanDeviceId) return 0;
    this.pruneExpired();
    const ownerMap = this.byOwner.get(ownerWebId);
    if (!ownerMap) return 0;
    const scopedHarnesses = normalizeHarnessScope(harnessIds);
    let pruned = 0;
    for (const [key, row] of ownerMap.entries()) {
      if (row.entry.ownerWebId !== ownerWebId) continue;
      if (row.entry.deviceId !== cleanDeviceId) continue;
      if (scopedHarnesses && !scopedHarnesses.has(row.entry.harnessId.trim().toLowerCase())) continue;
      if (keepSessionKeys.has(key)) continue;
      ownerMap.delete(key);
      pruned += 1;
    }
    if (ownerMap.size === 0) {
      this.byOwner.delete(ownerWebId);
    }
    return pruned;
  }

  public async upsertHarnesses(
    ownerWebId: string,
    deviceId: string,
    entries: readonly HostSessionCatalogHarnessEntry[],
  ): Promise<void> {
    const cleanDeviceId = deviceId.trim();
    if (!cleanDeviceId || entries.length === 0) return;
    this.pruneExpired();
    const expiresAtMs = this.now() + this.ttlMs;

    let ownerMap = this.harnessesByOwner.get(ownerWebId);
    if (!ownerMap) {
      ownerMap = new Map();
      this.harnessesByOwner.set(ownerWebId, ownerMap);
    }

    for (const raw of entries.slice(0, HOST_SESSION_MAX_HARNESSES)) {
      const clean = sanitizeHarnessEntry(raw, ownerWebId, cleanDeviceId);
      if (!clean.harnessId) continue;
      ownerMap.set(`${cleanDeviceId}\0${clean.harnessId}`, { entry: clean, expiresAtMs });
    }

    while (ownerMap.size > this.maxHarnessesPerOwner) {
      let oldestKey: string | undefined;
      let oldestTs = Infinity;
      for (const [key, row] of ownerMap.entries()) {
        const ts = Date.parse(row.entry.syncedAt) || 0;
        if (ts < oldestTs) {
          oldestTs = ts;
          oldestKey = key;
        }
      }
      if (!oldestKey) break;
      ownerMap.delete(oldestKey);
    }
  }

  public async listHarnesses(
    ownerWebId: string,
    deviceId?: string,
  ): Promise<HostSessionCatalogHarnessEntry[]> {
    this.pruneExpired();
    const ownerMap = this.harnessesByOwner.get(ownerWebId);
    if (!ownerMap) return [];
    const targetDevice = deviceId?.trim();
    const results: HostSessionCatalogHarnessEntry[] = [];
    for (const row of ownerMap.values()) {
      if (targetDevice && row.entry.deviceId !== targetDevice) continue;
      results.push({
        ...row.entry,
        ...(row.entry.models ? { models: row.entry.models.map((m) => ({ ...m })) } : {}),
      });
    }
    return results.sort((a, b) => (Date.parse(b.syncedAt) || 0) - (Date.parse(a.syncedAt) || 0));
  }

  public async getCatalogEpoch(): Promise<string> {
    return this.catalogEpoch;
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
    for (const [owner, ownerMap] of this.harnessesByOwner.entries()) {
      for (const [key, row] of ownerMap.entries()) {
        if (row.expiresAtMs <= nowMs) {
          ownerMap.delete(key);
        }
      }
      if (ownerMap.size === 0) {
        this.harnessesByOwner.delete(owner);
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
  hdel(key: string, ...fields: string[]): Promise<unknown>;
  expire(key: string, seconds: number): Promise<unknown>;
  get?(key: string): Promise<string | null>;
  set?(key: string, value: string, ex: 'EX', seconds: number, nx: 'NX'): Promise<unknown>;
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

export function redisCatalogHarnessesKey(ownerWebId: string, keyPrefix = 'xpod:host-sessions:catalog:'): string {
  const hash = createHash('sha256').update(ownerWebId).digest('hex').slice(0, 32);
  return `${keyPrefix}harnesses:${hash}`;
}

export function redisCatalogEpochKey(keyPrefix = 'xpod:host-sessions:catalog:'): string {
  return `${keyPrefix}epoch`;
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
    await this.touchCatalogEpoch();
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

  public async pruneDeviceSessions(
    ownerWebId: string,
    deviceId: string,
    keepSessionKeys: ReadonlySet<string>,
    harnessIds?: ReadonlySet<string>,
  ): Promise<number> {
    const cleanDeviceId = deviceId.trim();
    if (!cleanDeviceId) return 0;
    const key = redisCatalogKey(ownerWebId, this.keyPrefix);
    const rawMap = await this.client.hgetall(key);
    const scopedHarnesses = normalizeHarnessScope(harnessIds);
    const fieldsToDelete: string[] = [];

    for (const [field, raw] of Object.entries(rawMap)) {
      try {
        const parsed = JSON.parse(raw) as Partial<HostSessionCatalogEntry>;
        if (!parsed || parsed.ownerWebId !== ownerWebId || parsed.deviceId !== cleanDeviceId) {
          continue;
        }
        const entryHarness = typeof parsed.harnessId === 'string'
          ? parsed.harnessId.trim().toLowerCase()
          : '';
        if (scopedHarnesses && !scopedHarnesses.has(entryHarness)) {
          continue;
        }
        const entryKey = typeof parsed.sessionKey === 'string' ? parsed.sessionKey : field;
        if (keepSessionKeys.has(field) || keepSessionKeys.has(entryKey)) {
          continue;
        }
        fieldsToDelete.push(field);
      } catch {
        // Leave corrupt JSON entries untouched because ownership/device cannot be verified.
      }
    }

    if (fieldsToDelete.length === 0) return 0;

    let pruned = 0;
    const chunkSize = 500;
    for (let i = 0; i < fieldsToDelete.length; i += chunkSize) {
      const chunk = fieldsToDelete.slice(i, i + chunkSize);
      const deleted = await this.client.hdel(key, ...chunk);
      pruned += typeof deleted === 'number' && Number.isFinite(deleted) ? deleted : chunk.length;
    }
    if (pruned > 0) {
      await this.touchCatalogEpoch();
    }
    return pruned;
  }

  public async upsertHarnesses(
    ownerWebId: string,
    deviceId: string,
    entries: readonly HostSessionCatalogHarnessEntry[],
  ): Promise<void> {
    const cleanDeviceId = deviceId.trim();
    if (!cleanDeviceId || entries.length === 0) return;
    const key = redisCatalogHarnessesKey(ownerWebId, this.keyPrefix);
    const values: Record<string, string> = {};
    for (const raw of entries.slice(0, HOST_SESSION_MAX_HARNESSES)) {
      const clean = sanitizeHarnessEntry(raw, ownerWebId, cleanDeviceId);
      if (!clean.harnessId) continue;
      values[`${cleanDeviceId}\0${clean.harnessId}`] = JSON.stringify(clean);
    }
    if (Object.keys(values).length === 0) return;
    await this.client.hset(key, values);
    await this.client.expire(key, this.ttlSeconds);
    await this.touchCatalogEpoch();
  }

  public async listHarnesses(
    ownerWebId: string,
    deviceId?: string,
  ): Promise<HostSessionCatalogHarnessEntry[]> {
    const key = redisCatalogHarnessesKey(ownerWebId, this.keyPrefix);
    const rawMap = await this.client.hgetall(key);
    const targetDevice = deviceId?.trim();
    const results: HostSessionCatalogHarnessEntry[] = [];
    for (const raw of Object.values(rawMap)) {
      try {
        const parsed = JSON.parse(raw) as HostSessionCatalogHarnessEntry;
        if (parsed && parsed.ownerWebId === ownerWebId && typeof parsed.deviceId === 'string' && typeof parsed.harnessId === 'string') {
          if (targetDevice && parsed.deviceId !== targetDevice) continue;
          results.push(sanitizeHarnessEntry(parsed, ownerWebId, parsed.deviceId));
        }
      } catch {
        // Skip corrupt harness metadata entries cleanly.
      }
    }
    return results.sort((a, b) => (Date.parse(b.syncedAt) || 0) - (Date.parse(a.syncedAt) || 0));
  }

  public async getCatalogEpoch(): Promise<string> {
    const key = redisCatalogEpochKey(this.keyPrefix);
    try {
      const existing = this.client.get ? await this.client.get(key) : null;
      if (existing) return existing;
      if (!this.client.set) return '';
      const candidate = randomUUID();
      const result = await this.client.set(key, candidate, 'EX', this.ttlSeconds, 'NX');
      if (result === 'OK' || result === true) {
        return candidate;
      }
      const winner = this.client.get ? await this.client.get(key) : null;
      return winner ?? '';
    } catch {
      return '';
    }
  }

  private async touchCatalogEpoch(): Promise<void> {
    const key = redisCatalogEpochKey(this.keyPrefix);
    try {
      if (this.client.set) {
        const result = await this.client.set(key, randomUUID(), 'EX', this.ttlSeconds, 'NX');
        if (result !== 'OK' && result !== true) {
          await this.client.expire(key, this.ttlSeconds);
        }
      } else {
        await this.client.expire(key, this.ttlSeconds);
      }
    } catch {
      // Epoch maintenance must never break catalog upserts.
    }
  }
}
