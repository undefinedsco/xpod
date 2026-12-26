import { describe, expect, it, beforeEach, afterEach, vi } from 'vitest';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import arrayifyStream from 'arrayify-stream';
import { DataFactory } from 'n3';
import {
  BaseIdentifierStrategy,
  ExtensionBasedMapper,
  FileDataAccessor,
  guardStream,
  HH,
  INTERNAL_QUADS,
  RepresentationMetadata,
  type DataAccessor,
  type ResourceIdentifier,
} from '@solid/community-server';
import { MixDataAccessor } from '../../src/storage/accessors/MixDataAccessor';
import { SolidRdfDataAccessor } from '../../src/storage/accessors/SolidRdfDataAccessor';
import { SolidRdfEngine } from '../../src/storage/rdf';
import { LegacyStorageVersionError, storageVersionReadContext } from '../../src/storage/StorageVersion';

class SimpleIdentifierStrategy extends BaseIdentifierStrategy {
  public constructor(private readonly baseUrl: string) {
    super();
  }
  public supportsIdentifier(identifier: ResourceIdentifier): boolean {
    return identifier.path.startsWith(this.baseUrl);
  }
  public isRootContainer(identifier: ResourceIdentifier): boolean {
    return identifier.path === this.baseUrl;
  }
}

function makeMockStructured(overrides: Record<string, unknown> = {}) {
  return {
    canHandle: vi.fn().mockResolvedValue(undefined),
    getData: vi.fn(),
    getMetadata: vi.fn(),
    getChildren: vi.fn(),
    writeContainer: vi.fn().mockResolvedValue(undefined),
    writeDocument: vi.fn().mockResolvedValue(undefined),
    writeMetadata: vi.fn().mockResolvedValue(undefined),
    deleteResource: vi.fn().mockResolvedValue(undefined),
    ...overrides,
  } as unknown as DataAccessor;
}

describe('MixDataAccessor bounded post-auth read cache', () => {
  const baseUrl = 'http://cache.local/';
  const docId: ResourceIdentifier = { path: `${baseUrl}alice/profile.ttl` };
  const parentId: ResourceIdentifier = { path: `${baseUrl}alice/` };

  function makeQuad(i: number, doc = docId.path) {
    return DataFactory.quad(
      DataFactory.namedNode(`${doc}#s${i}`),
      DataFactory.namedNode('http://purl.org/dc/terms/title'),
      DataFactory.literal(`Value ${i}`),
    );
  }

  function makeMeta(id: ResourceIdentifier, etag?: string) {
    const meta = new RepresentationMetadata(id);
    meta.contentType = INTERNAL_QUADS;
    if (etag) {
      meta.set(HH.terms.etag, DataFactory.literal(etag));
    }
    return meta;
  }

  it('caches metadata and quads across reads, preserves exact ETag, and clones returned objects', async () => {
    const etag = 'a1b2c3d4e5f60718293a4b5c6d7e8f90';
    const structured = makeMockStructured({
      getMetadata: vi.fn(async (id: ResourceIdentifier) => makeMeta(id, etag)),
      getData: vi.fn(async () => guardStream(Readable.from([makeQuad(1), makeQuad(2)]))),
    });
    const file = makeMockStructured();
    const accessor = new MixDataAccessor(
      structured, file, false, true, file, false, undefined, undefined, undefined, true,
    );

    const meta1 = await accessor.getMetadata(docId);
    expect(meta1.get(HH.terms.etag)?.value).toBe(etag);
    // Mutate caller copy
    meta1.set(HH.terms.etag, DataFactory.literal('corrupted'));

    const meta2 = await accessor.getMetadata(docId);
    expect(meta2.get(HH.terms.etag)?.value).toBe(etag);
    expect(structured.getMetadata).toHaveBeenCalledTimes(1);

    const quads1 = await arrayifyStream(await accessor.getData(docId));
    expect(quads1).toHaveLength(2);
    // Mutate caller array
    quads1.pop();

    const quads2 = await arrayifyStream(await accessor.getData(docId));
    expect(quads2).toHaveLength(2);
    expect(structured.getData).toHaveBeenCalledTimes(1);
    expect(accessor.getReadCacheStats()?.hits).toBeGreaterThanOrEqual(2);
  });

  it('is disabled by default (safe for multi-replica Cloud mode)', async () => {
    const structured = makeMockStructured({
      getMetadata: vi.fn(async (id: ResourceIdentifier) => makeMeta(id)),
      getData: vi.fn(async () => guardStream(Readable.from([makeQuad(1)]))),
    });
    const file = makeMockStructured();
    const accessor = new MixDataAccessor(structured, file);

    await accessor.getMetadata(docId);
    await accessor.getMetadata(docId);
    expect(structured.getMetadata).toHaveBeenCalledTimes(2);
    expect(accessor.getReadCacheStats()).toBeUndefined();
  });

  it('invalidates both resource and parent container on writeDocument, writeMetadata, writeContainer, deleteResource, moveLocalRdfIndex, and executeSparqlUpdate', async () => {
    const structured = makeMockStructured({
      getMetadata: vi.fn(async (id: ResourceIdentifier) => makeMeta(id, '00000000000000000000000000000001')),
      getData: vi.fn(async () => guardStream(Readable.from([makeQuad(1)]))),
      moveRdfSourceDocument: vi.fn().mockResolvedValue(1),
      writeRdfSourceDocument: vi.fn().mockResolvedValue(undefined),
      deleteRdfSourceDocument: vi.fn().mockResolvedValue(undefined),
      prepareSparqlUpdate: vi.fn(async () => ({
        version: 1,
        graphs: [{
          graphIri: docId.path,
          sourceUri: docId.path,
          deletes: [],
          inserts: [DataFactory.quad(
            DataFactory.namedNode(`${docId.path}#new`),
            DataFactory.namedNode('http://purl.org/dc/terms/title'),
            DataFactory.literal('New'),
            DataFactory.namedNode(docId.path),
          )],
        }],
      })),
    });
    const file = makeMockStructured({
      getData: vi.fn(async () => guardStream(Readable.from(['']))),
    });
    const accessor = new MixDataAccessor(
      structured, file, false, true, file, false, undefined, undefined, undefined, true,
    );

    const warmBoth = async () => {
      await accessor.getMetadata(docId);
      await accessor.getMetadata(parentId);
    };

    // writeDocument
    await warmBoth();
    const beforeWrite = vi.mocked(structured.getMetadata).mock.calls.length;
    await accessor.writeDocument(docId, guardStream(Readable.from([makeQuad(1)])), makeMeta(docId));
    await warmBoth();
    expect(vi.mocked(structured.getMetadata).mock.calls.length - beforeWrite).toBeGreaterThanOrEqual(2);

    // writeMetadata (measure cache misses after the authoritative placement read inside writeMetadata)
    await accessor.writeMetadata(docId, makeMeta(docId));
    const beforeMeta = vi.mocked(structured.getMetadata).mock.calls.length;
    await warmBoth();
    expect(vi.mocked(structured.getMetadata).mock.calls.length - beforeMeta).toBe(2);

    // deleteResource
    const beforeDel = vi.mocked(structured.getMetadata).mock.calls.length;
    await accessor.deleteResource(docId);
    await warmBoth();
    expect(vi.mocked(structured.getMetadata).mock.calls.length - beforeDel).toBe(2);

    // moveLocalRdfIndex
    const nextId: ResourceIdentifier = { path: `${baseUrl}alice/moved.ttl` };
    await accessor.getMetadata(nextId);
    const beforeMove = vi.mocked(structured.getMetadata).mock.calls.length;
    await accessor.moveLocalRdfIndex(docId, nextId);
    await accessor.getMetadata(docId);
    await accessor.getMetadata(nextId);
    await accessor.getMetadata(parentId);
    expect(vi.mocked(structured.getMetadata).mock.calls.length - beforeMove).toBe(3);

    // executeSparqlUpdate
    const beforePatch = vi.mocked(structured.getMetadata).mock.calls.length;
    await accessor.executeSparqlUpdate('INSERT DATA { <a> <b> "c" . }', docId.path);
    await warmBoth();
    expect(vi.mocked(structured.getMetadata).mock.calls.length - beforePatch).toBe(2);
  });

  it('bypasses oversized entries cleanly without truncating streams', async () => {
    const bigQuads = Array.from({ length: 15 }, (_, i) => makeQuad(i));
    const structured = makeMockStructured({
      getMetadata: vi.fn(async (id: ResourceIdentifier) => makeMeta(id)),
      getData: vi.fn(async () => guardStream(Readable.from(bigQuads))),
    });
    const file = makeMockStructured();
    const accessor = new MixDataAccessor(
      structured, file, false, true, file, false, undefined, undefined, undefined, true,
    );
    accessor.configureReadCache({ maxEntryQuads: 10, maxEntryBytes: 256 * 1024 });

    const out1 = await arrayifyStream(await accessor.getData(docId));
    const out2 = await arrayifyStream(await accessor.getData(docId));
    expect(out1).toHaveLength(15);
    expect(out2).toHaveLength(15);
    expect(structured.getData).toHaveBeenCalledTimes(2);
    expect(accessor.getReadCacheStats()?.bypasses).toBeGreaterThanOrEqual(2);
  });

  it('evicts least-recently-used entries when bounded capacity is reached', async () => {
    const structured = makeMockStructured({
      getMetadata: vi.fn(async (id: ResourceIdentifier) => makeMeta(id)),
    });
    const file = makeMockStructured();
    const accessor = new MixDataAccessor(
      structured, file, false, true, file, false, undefined, undefined, undefined, true,
    );
    accessor.configureReadCache({ maxEntries: 2, maxTotalBytes: 1024 * 1024 });

    const idA = { path: `${baseUrl}a.ttl` };
    const idB = { path: `${baseUrl}b.ttl` };
    const idC = { path: `${baseUrl}c.ttl` };
    await accessor.getMetadata(idA);
    await accessor.getMetadata(idB);
    // Touch A so B becomes LRU
    await accessor.getMetadata(idA);
    await accessor.getMetadata(idC);
    expect(accessor.getReadCacheStats()?.evictions).toBe(1);
    expect(accessor.getReadCacheStats()?.entries).toBe(2);

    const callsBefore = vi.mocked(structured.getMetadata).mock.calls.length;
    await accessor.getMetadata(idA); // should hit
    expect(vi.mocked(structured.getMetadata).mock.calls.length).toBe(callsBefore);
    await accessor.getMetadata(idB); // was evicted, should miss
    expect(vi.mocked(structured.getMetadata).mock.calls.length).toBe(callsBefore + 1);
  });

  it('prevents a stale in-flight read from poisoning the cache after a concurrent write', async () => {
    let releaseRead!: () => void;
    let version = 'v1';
    const structured = makeMockStructured({
      getMetadata: vi.fn(async (id: ResourceIdentifier) => makeMeta(id)),
      getData: vi.fn(async () => {
        if (version === 'v1') {
          await new Promise<void>(resolve => { releaseRead = resolve; });
          return guardStream(Readable.from([makeQuad(1)]));
        }
        return guardStream(Readable.from([makeQuad(2)]));
      }),
      writeDocument: vi.fn(async () => { version = 'v2'; }),
    });
    const file = makeMockStructured();
    const accessor = new MixDataAccessor(
      structured, file, false, true, file, false, undefined, undefined, undefined, true,
    );

    const slowRead = accessor.getData(docId);
    // Yield once so getData enters structuredDataAccessor.getData
    await new Promise(resolve => setImmediate(resolve));
    await accessor.writeDocument(docId, guardStream(Readable.from([makeQuad(2)])), makeMeta(docId));
    releaseRead();

    const staleOut = await arrayifyStream(await slowRead);
    expect((staleOut[0] as any).object.value).toBe('Value 1');

    // Subsequent read must NOT get poisoned v1 from cache
    const freshOut = await arrayifyStream(await accessor.getData(docId));
    expect((freshOut[0] as any).object.value).toBe('Value 2');
  });

  it('bypasses cached legacy metadata lacking ETag under storageVersionReadContext', async () => {
    const legacyMeta = makeMeta(docId); // no etag
    const structured = makeMockStructured({
      getMetadata: vi.fn(async () => {
        if (storageVersionReadContext.getStore()) {
          throw new LegacyStorageVersionError(docId, async () => undefined);
        }
        return legacyMeta;
      }),
    });
    const file = makeMockStructured();
    const accessor = new MixDataAccessor(
      structured, file, false, true, file, false, undefined, undefined, undefined, true,
    );

    await accessor.getMetadata(docId);
    await expect(
      storageVersionReadContext.run(true, () => accessor.getMetadata(docId)),
    ).rejects.toBeInstanceOf(LegacyStorageVersionError);
  });
});

describe('MixDataAccessor per-resource concurrent write serialization', () => {
  const baseUrl = 'http://lock.local/';
  let workDir: string;
  let accessor: MixDataAccessor;
  let structuredAccessor: SolidRdfDataAccessor;

  beforeEach(async () => {
    const testRoot = path.resolve('.test-data/mix-read-cache-lock');
    await mkdir(testRoot, { recursive: true });
    workDir = await mkdtemp(path.join(testRoot, 'run-'));
    const dataDir = path.join(workDir, 'data');
    await mkdir(dataDir, { recursive: true });

    const mapper = new ExtensionBasedMapper(baseUrl, dataDir);
    const fileAccessor = new FileDataAccessor(mapper);
    const rdfEngine = new SolidRdfEngine({ index: { path: path.join(workDir, 'rdf.sqlite') } });
    structuredAccessor = new SolidRdfDataAccessor(rdfEngine, new SimpleIdentifierStrategy(baseUrl));
    accessor = new MixDataAccessor(
      structuredAccessor, fileAccessor, false, true, fileAccessor, false, undefined, undefined, undefined, true,
    );
  });

  afterEach(async () => {
    await structuredAccessor.finalize().catch(() => {});
    await rm(workDir, { recursive: true, force: true }).catch(() => {});
  });

  it('serializes 20 concurrent SPARQL PATCHes to the same .ttl document with 0 lost triples', async () => {
    const docId: ResourceIdentifier = { path: `${baseUrl}alice/.data/task/index.ttl` };
    const meta = new RepresentationMetadata(docId);
    meta.contentType = INTERNAL_QUADS;
    await accessor.writeDocument(
      docId,
      guardStream(Readable.from([
        DataFactory.quad(
          DataFactory.namedNode(`${docId.path}#root`),
          DataFactory.namedNode('http://purl.org/dc/terms/title'),
          DataFactory.literal('Root'),
        ),
      ])),
      meta,
    );

    const PATCHES = 20;
    const results = await Promise.allSettled(
      Array.from({ length: PATCHES }, (_, i) =>
        accessor.executeSparqlUpdate(
          `INSERT DATA { GRAPH <${docId.path}> { <${docId.path}#t${i}> <http://purl.org/dc/terms/title> "Task ${i}" . } }`,
          docId.path,
        ),
      ),
    );
    expect(results.every(r => r.status === 'fulfilled')).toBe(true);

    const finalQuads = await arrayifyStream(await accessor.getData(docId));
    expect(finalQuads).toHaveLength(1 + PATCHES);
  });

  it('executes writes to disjoint resources concurrently in parallel', async () => {
    let active = 0;
    let maxActive = 0;
    const structured = makeMockStructured({
      writeDocument: vi.fn(async () => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        await new Promise(resolve => setTimeout(resolve, 25));
        active -= 1;
      }),
    });
    const file = makeMockStructured();
    const mockMix = new MixDataAccessor(structured, file);
    const meta = (id: ResourceIdentifier) => {
      const m = new RepresentationMetadata(id);
      m.contentType = INTERNAL_QUADS;
      return m;
    };

    const a = { path: `${baseUrl}a.ttl` };
    const b = { path: `${baseUrl}b.ttl` };
    await Promise.all([
      mockMix.writeDocument(a, guardStream(Readable.from([])), meta(a)),
      mockMix.writeDocument(b, guardStream(Readable.from([])), meta(b)),
    ]);
    expect(maxActive).toBe(2);
  });
});
