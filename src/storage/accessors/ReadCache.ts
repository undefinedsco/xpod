import type { Quad } from '@rdfjs/types';
import { RepresentationMetadata } from '@solid/community-server';

export interface ReadCacheOptions {
  /** Maximum number of cached resource entries across metadata + quads. Defaults to 2048. */
  maxEntries?: number;
  /** Maximum total estimated bytes held in the cache. Defaults to 32 MiB. */
  maxTotalBytes?: number;
  /** Maximum estimated bytes for any single cached entry. Defaults to 256 KiB. */
  maxEntryBytes?: number;
  /** Maximum quad count for a cached RDF document. Defaults to 1000. */
  maxEntryQuads?: number;
}

export interface ReadCacheStats {
  entries: number;
  bytes: number;
  hits: number;
  misses: number;
  evictions: number;
  bypasses: number;
}

interface MetadataCacheEntry {
  kind: 'metadata';
  metadata: RepresentationMetadata;
  bytes: number;
}

interface QuadsCacheEntry {
  kind: 'quads';
  quads: Quad[];
  bytes: number;
}

type CacheEntry = MetadataCacheEntry | QuadsCacheEntry;

const DEFAULT_MAX_ENTRIES = 2048;
const DEFAULT_MAX_TOTAL_BYTES = 32 * 1024 * 1024;
const DEFAULT_MAX_ENTRY_BYTES = 256 * 1024;
const DEFAULT_MAX_ENTRY_QUADS = 1000;

export function estimateQuadBytes(quad: Quad): number {
  return 64
    + quad.subject.value.length * 2
    + quad.predicate.value.length * 2
    + quad.object.value.length * 2
    + quad.graph.value.length * 2;
}

export function estimateMetadataBytes(metadata: RepresentationMetadata): number {
  let bytes = 64 + metadata.identifier.value.length * 2;
  for (const quad of metadata.quads()) {
    bytes += estimateQuadBytes(quad);
  }
  return bytes;
}

function metadataKey(path: string): string {
  return `m:${path}`;
}

function quadsKey(path: string): string {
  return `q:${path}`;
}

function pathVariants(path: string): string[] {
  const trimmed = path.endsWith('/') ? path.replace(/\/+$/u, '') : path;
  const withSlash = path.endsWith('/') ? path : `${path}/`;
  const set = new Set<string>([path, trimmed, withSlash]);
  return [...set];
}

/**
 * Bounded post-auth LRU read cache for small hot resource metadata and RDF quads.
 *
 * ALWAYS placed inside `MixDataAccessor`, strictly behind CSS's `AuthorizingHttpHandler`.
 * Callers receive cloned `RepresentationMetadata` and shallow-copied `Quad[]` arrays
 * so in-place mutations cannot poison cached state.
 */
export class BoundedReadCache {
  private readonly maxEntries: number;
  private readonly maxTotalBytes: number;
  public readonly maxEntryBytes: number;
  public readonly maxEntryQuads: number;
  private readonly entries = new Map<string, CacheEntry>();
  private totalBytes = 0;
  private hits = 0;
  private misses = 0;
  private evictions = 0;
  private bypasses = 0;
  private writeEpoch = 0;
  private readonly pathEpochs = new Map<string, number>();

  public captureEpoch(path: string): number {
    return this.pathEpochs.get(path) ?? this.writeEpoch;
  }

  public constructor(options: ReadCacheOptions = {}) {
    this.maxEntries = Math.max(1, Math.floor(options.maxEntries ?? DEFAULT_MAX_ENTRIES));
    this.maxTotalBytes = Math.max(1024, Math.floor(options.maxTotalBytes ?? DEFAULT_MAX_TOTAL_BYTES));
    this.maxEntryBytes = Math.max(256, Math.floor(options.maxEntryBytes ?? DEFAULT_MAX_ENTRY_BYTES));
    this.maxEntryQuads = Math.max(1, Math.floor(options.maxEntryQuads ?? DEFAULT_MAX_ENTRY_QUADS));
  }

  public getMetadata(path: string): RepresentationMetadata | undefined {
    const key = metadataKey(path);
    const entry = this.entries.get(key);
    if (!entry || entry.kind !== 'metadata') {
      this.misses += 1;
      return undefined;
    }
    this.touch(key, entry);
    this.hits += 1;
    return new RepresentationMetadata(entry.metadata);
  }

  public setMetadata(path: string, metadata: RepresentationMetadata, expectedEpoch?: number): boolean {
    if (expectedEpoch !== undefined && expectedEpoch !== this.captureEpoch(path)) {
      return false;
    }
    const cloned = new RepresentationMetadata(metadata);
    const bytes = estimateMetadataBytes(cloned);
    if (bytes > this.maxEntryBytes) {
      this.bypasses += 1;
      this.deleteKey(metadataKey(path));
      return false;
    }
    this.setEntry(metadataKey(path), { kind: 'metadata', metadata: cloned, bytes });
    return true;
  }

  public getQuads(path: string): Quad[] | undefined {
    const key = quadsKey(path);
    const entry = this.entries.get(key);
    if (!entry || entry.kind !== 'quads') {
      this.misses += 1;
      return undefined;
    }
    this.touch(key, entry);
    this.hits += 1;
    return entry.quads.slice();
  }

  public setQuads(path: string, quads: Quad[], precomputedBytes?: number, expectedEpoch?: number): boolean {
    if (expectedEpoch !== undefined && expectedEpoch !== this.captureEpoch(path)) {
      return false;
    }
    if (quads.length > this.maxEntryQuads) {
      this.bypasses += 1;
      this.deleteKey(quadsKey(path));
      return false;
    }
    const bytes = precomputedBytes ?? quads.reduce((sum, quad) => sum + estimateQuadBytes(quad), 64);
    if (bytes > this.maxEntryBytes) {
      this.bypasses += 1;
      this.deleteKey(quadsKey(path));
      return false;
    }
    this.setEntry(quadsKey(path), { kind: 'quads', quads: quads.slice(), bytes });
    return true;
  }

  public invalidate(path: string, parentPath?: string): void {
    const nextEpoch = this.bumpGlobalEpoch();
    for (const variant of pathVariants(path)) {
      this.deleteKey(metadataKey(variant));
      this.deleteKey(quadsKey(variant));
      this.recordPathEpoch(variant, nextEpoch);
    }
    if (parentPath && parentPath !== path) {
      for (const variant of pathVariants(parentPath)) {
        this.deleteKey(metadataKey(variant));
        this.deleteKey(quadsKey(variant));
        this.recordPathEpoch(variant, nextEpoch);
      }
    }
  }

  public invalidatePrefix(prefix: string): void {
    this.bumpGlobalEpoch();
    const toDelete: string[] = [];
    for (const key of this.entries.keys()) {
      const resourcePath = key.slice(2);
      if (resourcePath.startsWith(prefix)) {
        toDelete.push(key);
      }
    }
    for (const key of toDelete) {
      this.deleteKey(key);
    }
    for (const path of this.pathEpochs.keys()) {
      if (path.startsWith(prefix)) {
        this.pathEpochs.delete(path);
      }
    }
  }

  public clear(): void {
    this.bumpGlobalEpoch();
    this.entries.clear();
    this.pathEpochs.clear();
    this.totalBytes = 0;
  }

  private bumpGlobalEpoch(): number {
    this.writeEpoch += 1;
    return this.writeEpoch;
  }

  private recordPathEpoch(path: string, epoch: number): void {
    if (this.pathEpochs.size >= this.maxEntries * 4) {
      this.pathEpochs.clear();
    }
    this.pathEpochs.set(path, epoch);
  }

  public getStats(): ReadCacheStats {
    return {
      entries: this.entries.size,
      bytes: this.totalBytes,
      hits: this.hits,
      misses: this.misses,
      evictions: this.evictions,
      bypasses: this.bypasses,
    };
  }

  private touch(key: string, entry: CacheEntry): void {
    this.entries.delete(key);
    this.entries.set(key, entry);
  }

  private deleteKey(key: string): void {
    const existing = this.entries.get(key);
    if (!existing) {
      return;
    }
    this.entries.delete(key);
    this.totalBytes = Math.max(0, this.totalBytes - existing.bytes);
  }

  private setEntry(key: string, entry: CacheEntry): void {
    this.deleteKey(key);
    this.entries.set(key, entry);
    this.totalBytes += entry.bytes;
    while (this.entries.size > this.maxEntries || this.totalBytes > this.maxTotalBytes) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey === undefined) {
        break;
      }
      this.deleteKey(oldestKey);
      this.evictions += 1;
    }
  }
}
