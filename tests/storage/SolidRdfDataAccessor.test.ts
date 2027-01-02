import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import arrayifyStream from 'arrayify-stream';
import {
  BaseIdentifierStrategy,
  guardStream,
  HH,
  INTERNAL_QUADS,
  LDP,
  NotFoundHttpError,
  RDF,
  RepresentationMetadata,
} from '@solid/community-server';
import { DataFactory } from 'n3';
import { SolidRdfDataAccessor } from '../../src/storage/accessors/SolidRdfDataAccessor';
import { RdfQuadIndex, SolidRdfEngine, UnsupportedSparqlQueryError } from '../../src/storage/rdf';
import type { RdfEngineLike } from '../../src/storage/rdf';

type ResourceIdentifier = { path: string };

class SimpleIdentifierStrategy extends BaseIdentifierStrategy {
  public constructor(private baseUrl: string) {
    super();
    if (!this.baseUrl.endsWith('/')) {
      this.baseUrl = `${this.baseUrl}/`;
    }
  }

  public supportsIdentifier(identifier: ResourceIdentifier): boolean {
    return identifier.path.startsWith(this.baseUrl);
  }

  public isRootContainer(identifier: ResourceIdentifier): boolean {
    return identifier.path === this.baseUrl;
  }
}

describe('SolidRdfDataAccessor', () => {
  const baseUrl = 'http://localhost:3000/';
  let workDir: string;
  let engine: SolidRdfEngine;
  let accessor: SolidRdfDataAccessor;

  beforeEach(async () => {
    workDir = await mkdtemp(path.join(tmpdir(), 'solid-rdf-accessor-'));
    engine = new SolidRdfEngine({
      index: new RdfQuadIndex({ path: path.join(workDir, 'rdf.sqlite') }),
    });
    accessor = new SolidRdfDataAccessor(engine, new SimpleIdentifierStrategy(baseUrl));
  });

  afterEach(async () => {
    await accessor.finalize().catch(() => {});
    await rm(workDir, { recursive: true, force: true }).catch(() => {});
  });

  it('finalizes its configured eager engine before the accessor has initialized', async () => {
    const native = { start: vi.fn(async() => {}), query: vi.fn(), close: vi.fn(async() => {}) };
    const eager = new SolidRdfEngine({ index: { path: path.join(workDir, 'eager.sqlite') }, nativeSparqlClient: native, autoOpen: true });
    const unstartedAccessor = new SolidRdfDataAccessor(eager, new SimpleIdentifierStrategy(baseUrl));
    await unstartedAccessor.finalize();
    expect(native.start).toHaveBeenCalledTimes(1);
    expect(native.close).toHaveBeenCalledTimes(1);
  });

  it('writes container metadata and parent containment without Comunica', async () => {
    const engineQuerySpy = vi.spyOn(engine, 'query');
    const root = { path: baseUrl };
    const rootMetadata = containerMetadata(root);
    await accessor.writeContainer(root, rootMetadata);

    const container = { path: `${baseUrl}alice/` };
    const metadata = containerMetadata(container);
    await accessor.writeContainer(container, metadata);

    const storedMetadata = await accessor.getMetadata(container);
    expect(storedMetadata.contentType).toBe(INTERNAL_QUADS);
    expect(storedMetadata.quads().some((value) =>
      value.subject.value === container.path &&
      value.predicate.equals(RDF.terms.type) &&
      value.object.equals(LDP.terms.Container)
    )).toBe(true);

    const rootChildren = [];
    for await (const child of accessor.getChildren(root)) {
      rootChildren.push(child.identifier.value);
    }
    expect(rootChildren).toEqual([container.path]);
    expect(engineQuerySpy).not.toHaveBeenCalled();
  });

  it('replaces metadata atomically via a single applyDelta and rolls back on write failure', async () => {
    const container = { path: `${baseUrl}alice/` };
    const initial = containerMetadata(container);
    initial.addQuad(
      DataFactory.namedNode(container.path),
      DataFactory.namedNode('https://schema.org/name'),
      DataFactory.literal('before'),
    );

    const applyDeltaSpy = vi.spyOn(engine, 'applyDelta');
    const deleteSpy = vi.spyOn(engine, 'delete');
    const putSpy = vi.spyOn(engine, 'put');

    await accessor.writeContainer(container, initial);

    expect(applyDeltaSpy).toHaveBeenCalledTimes(1);
    expect(deleteSpy).not.toHaveBeenCalled();
    expect(putSpy).not.toHaveBeenCalled();

    const updated = containerMetadata(container);
    updated.addQuad(
      DataFactory.namedNode(container.path),
      DataFactory.namedNode('https://schema.org/name'),
      DataFactory.literal('after'),
    );

    const index = (engine as unknown as { index: { insertQuads: (...args: unknown[]) => unknown } }).index;
    const insertSpy = vi.spyOn(index, 'insertQuads').mockImplementationOnce(() => {
      throw new Error('simulated insert failure');
    });

    await expect(accessor.writeMetadata(container, updated)).rejects.toThrow('simulated insert failure');
    expect(insertSpy).toHaveBeenCalledTimes(1);

    const retained = await accessor.getMetadata(container);
    expect(retained.quads().length).toBeGreaterThan(0);
    expect(retained.quads().some((value) =>
      value.subject.value === container.path &&
      value.predicate.value === 'https://schema.org/name' &&
      value.object.value === 'before'
    )).toBe(true);
  });

  it('persists distinct server-owned revisions with time frozen, including metadata-only writes', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-10-01T00:00:00Z'));
    try {
      const id = { path: `${baseUrl}revision/` };
      const metadata = containerMetadata(id);
      metadata.set(HH.terms.etag, DataFactory.literal('caller-controlled'));
      await accessor.writeContainer(id, metadata);
      const first = (await accessor.getMetadata(id)).get(HH.terms.etag)!.value;
      expect(first).toMatch(/^[a-f0-9]{32}$/);
      await accessor.writeContainer(id, metadata);
      const second = (await accessor.getMetadata(id)).get(HH.terms.etag)!.value;
      expect(second).not.toBe(first);
      await accessor.writeMetadata(id, metadata);
      const third = (await accessor.getMetadata(id)).get(HH.terms.etag)!.value;
      expect(third).not.toBe(second);
      const reopened = new SolidRdfDataAccessor(engine, new SimpleIdentifierStrategy(baseUrl));
      expect((await reopened.getMetadata(id)).get(HH.terms.etag)!.value).toBe(third);
    } finally {
      vi.useRealTimers();
    }
  });

  it('stores document data in the resource graph and metadata in meta graph', async () => {
    const id = { path: `${baseUrl}alice/data.ttl` };
    const metadata = new RepresentationMetadata(id);
    metadata.contentType = INTERNAL_QUADS;
    const { literal, namedNode, quad } = DataFactory;

    await accessor.writeDocument(id, guardStream(Readable.from([
      quad(namedNode(id.path), namedNode('https://schema.org/name'), literal('direct graph')),
    ])), metadata);

    const data = await arrayifyStream(await accessor.getData(id));
    expect(data.map((value) => value.graph.termType)).toEqual(['DefaultGraph']);
    expect(data.map((value) => value.object.value)).toEqual(['direct graph']);

    const resourceGraph = engine.scan({ pattern: { graph: namedNode(id.path) } }).quads;
    expect(resourceGraph).toHaveLength(1);
    expect(resourceGraph[0].object.value).toBe('direct graph');

    const metaGraph = engine.scan({ pattern: { graph: namedNode(`meta:${id.path}`) } }).quads;
    expect(metaGraph.length).toBeGreaterThan(0);
    expect(metaGraph.every((value) => value.graph.value === `meta:${id.path}`)).toBe(true);
  });

  it('replaces source-scoped RDF facts without keeping stale file quads', async () => {
    const id = { path: `${baseUrl}alice/source.ttl` };
    const metadata = new RepresentationMetadata(id);
    metadata.contentType = INTERNAL_QUADS;
    const { literal, namedNode, quad } = DataFactory;

    await accessor.writeRdfSourceDocument(id, [
      quad(namedNode(id.path), namedNode('https://schema.org/name'), literal('before')),
    ], metadata, {
      source: id.path,
      workspace: `${baseUrl}alice/`,
      localPath: 'source.ttl',
      contentType: 'text/turtle',
      sourceVersion: 'v1',
    });

    await accessor.writeRdfSourceDocument(id, [
      quad(namedNode(id.path), namedNode('https://schema.org/name'), literal('after')),
    ], metadata, {
      source: id.path,
      workspace: `${baseUrl}alice/`,
      localPath: 'source.ttl',
      contentType: 'text/turtle',
      sourceVersion: 'v2',
    });

    const data = await arrayifyStream(await accessor.getData(id));
    expect(data.map((value) => value.object.value)).toEqual(['after']);
    expect(engine.storageStats().facts.sourceCount).toBe(1);

    await accessor.deleteRdfSourceDocument(id);
    await expect(accessor.getMetadata(id)).rejects.toBeInstanceOf(NotFoundHttpError);
    expect(await arrayifyStream(await accessor.getData(id))).toHaveLength(0);
    expect(engine.storageStats().facts.sourceCount).toBe(0);
  });

  it('does not create an implicit RDF3X product index during initialization', async () => {
    const localEngine = new SolidRdfEngine({
      index: { path: path.join(workDir, 'derived-refresh.sqlite') },
    });
    const localAccessor = new SolidRdfDataAccessor(localEngine, new SimpleIdentifierStrategy(baseUrl));
    const { literal, namedNode, quad } = DataFactory;
    const graph = namedNode(`${baseUrl}alice/derived.ttl`);

    localEngine.open();
    localEngine.put([
      quad(namedNode(`${graph.value}#message`), namedNode('https://schema.org/name'), literal('refresh me'), graph),
      quad(namedNode(`${graph.value}#message`), namedNode('https://schema.org/dateCreated'), literal('2026-05-18'), graph),
    ]);

    expect(localEngine.storageStats().rdf3x).toBeUndefined();

    try {
      await localAccessor.initialize();

      expect(localEngine.storageStats().facts.quadCount).toBe(2);
      expect(localEngine.storageStats().rdf3x).toBeUndefined();
    } finally {
      await localAccessor.finalize().catch(() => {});
    }
  });

  it('prepares child graph updates from a container boundary without forcing one source URI', async () => {
    const container = `${baseUrl}alice/native/`;
    const id = { path: `${container}prepared.ttl` };
    const sparqlQuery = vi.fn().mockResolvedValue({
      status: 'ok',
      mediaType: 'application/vnd.xpod.rdf-prepared-delta+json;version=1',
      body: JSON.stringify({
        version: 1,
        graphs: [{
          graphIri: id.path,
          sourceUri: id.path,
          deletes: [{
            subject: { type: 'uri', value: `${id.path}#item` },
            predicate: { type: 'uri', value: 'https://schema.org/name' },
            object: { type: 'literal', value: 'before', datatype: 'http://www.w3.org/2001/XMLSchema#string' },
            graph: { type: 'uri', value: id.path },
          }],
          inserts: [{
            subject: { type: 'uri', value: `${id.path}#item` },
            predicate: { type: 'uri', value: 'https://schema.org/name' },
            object: { type: 'literal', value: 'after', 'xml:lang': 'en' },
            graph: { type: 'uri', value: id.path },
          }],
        }],
      }),
      profile: null,
      error: '',
    });
    const nativeAccessor = new SolidRdfDataAccessor({
      open: vi.fn(),
      close: vi.fn(),
      refreshDerivedIndexes: vi.fn(),
      sparqlQuery,
    } as any, new SimpleIdentifierStrategy(baseUrl));
    const controller = new AbortController();

    try {
      const delta = await nativeAccessor.prepareSparqlUpdate(
        `DELETE { GRAPH <${id.path}> { ?s ?p ?o } }
         INSERT { GRAPH <${id.path}> { ?s ?p "after"@en } }
         WHERE { GRAPH <${id.path}> { ?s ?p ?o } }`,
        container,
        {
          basePath: container,
          mode: 'read',
          principal: 'https://id.example/alice#me',
        },
        { timeoutMs: 250, signal: controller.signal },
      );

      expect(delta?.version).toBe(1);
      expect(delta?.graphs).toHaveLength(1);
      expect(delta?.graphs[0]).toMatchObject({ graphIri: id.path, sourceUri: id.path });
      expect(delta?.graphs[0].deletes[0].object.value).toBe('before');
      expect(delta?.graphs[0].inserts[0].object).toMatchObject({ value: 'after', language: 'en' });
      expect(sparqlQuery).toHaveBeenCalledWith(expect.any(String), {
        basePath: container,
        operation: 'prepareUpdate',
        acceptMediaType: 'application/vnd.xpod.rdf-prepared-delta+json;version=1',
        accessScope: expect.objectContaining({
          basePath: container,
          mode: 'read',
          principal: 'https://id.example/alice#me',
        }),
        timeoutMs: 250,
        signal: controller.signal,
      });
    } finally {
      await nativeAccessor.finalize();
    }
  });

  it.each([
    [
      'fails closed for an empty allowedGraphUrls list',
      { basePath: `${baseUrl}alice/`, mode: 'read', allowedGraphUrls: [] },
      { mode: 'read', basePath: `${baseUrl}alice/`, deniedGraphPrefixes: [`${baseUrl}alice/`] },
    ],
    [
      'fails closed for an empty allowedSourceUrls list',
      { basePath: `${baseUrl}alice/`, mode: 'read', allowedSourceUrls: [] },
      { mode: 'read', basePath: `${baseUrl}alice/`, deniedGraphPrefixes: [`${baseUrl}alice/`] },
    ],
    [
      'strips basePath when forwarding a non-empty allowedGraphUrls allow-list',
      {
        basePath: `${baseUrl}alice/`,
        mode: 'read',
        allowedGraphUrls: [`${baseUrl}alice/public.ttl`, 'https://other.example/b.ttl'],
      },
      {
        mode: 'read',
        allowedGraphUrls: [`${baseUrl}alice/public.ttl`],
      },
    ],
    [
      'preserves deny-list scopes unchanged',
      {
        basePath: `${baseUrl}alice/`,
        mode: 'read',
        deniedGraphUrls: [`${baseUrl}alice/private.ttl`],
      },
      {
        basePath: `${baseUrl}alice/`,
        mode: 'read',
        deniedGraphUrls: [`${baseUrl}alice/private.ttl`],
      },
    ],
  ])('native prepareSparqlUpdate %s', async (_name, inputScope, expectedScope) => {
    const container = `${baseUrl}alice/`;
    const sparqlQuery = vi.fn().mockResolvedValue({
      status: 'ok',
      mediaType: 'application/vnd.xpod.rdf-prepared-delta+json;version=1',
      body: JSON.stringify({ version: 1, graphs: [] }),
    });
    const nativeEngine = {
      open: vi.fn(),
      close: vi.fn(),
      refreshDerivedIndexes: vi.fn(),
      sparqlQuery,
    } as any;
    const nativeAccessor = new SolidRdfDataAccessor(nativeEngine, new SimpleIdentifierStrategy(baseUrl));
    try {
      await nativeAccessor.prepareSparqlUpdate(
        `INSERT { GRAPH <${container}target.ttl> { <urn:x> <urn:p> ?o } } WHERE { GRAPH <${container}private.ttl> { ?s <urn:p> ?o } }`,
        container,
        inputScope,
      );
      expect(sparqlQuery).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({
        basePath: container,
        operation: 'prepareUpdate',
        accessScope: expectedScope,
      }));
    } finally {
      await nativeAccessor.finalize();
    }
  });

  it('prepares a public RDF query update delta when no native QLever seam exists', async () => {
    const id = { path: `${baseUrl}alice/public-prepared.ttl` };
    const { literal, namedNode, quad } = DataFactory;
    const graph = namedNode(id.path);
    const publicRdfEngine = {
      open: vi.fn(),
      close: vi.fn(),
      refreshDerivedIndexes: vi.fn(),
      query: vi.fn(),
    } as unknown as RdfEngineLike;
    const publicAccessor = new SolidRdfDataAccessor(publicRdfEngine, new SimpleIdentifierStrategy(baseUrl));

    const delta = await publicAccessor.prepareSparqlUpdate(`
DELETE DATA { GRAPH <${id.path}> { <${id.path}#item> <https://schema.org/name> "before public update" . } };
INSERT DATA { GRAPH <${id.path}> { <${id.path}#item> <https://schema.org/name> "after public update" . } }
`.trim(), id.path);

    expect(delta?.version).toBe(1);
    expect(delta?.graphs).toHaveLength(1);
    expect(delta?.graphs[0]).toMatchObject({ graphIri: id.path, sourceUri: id.path });
    expect(delta?.graphs[0].deletes).toHaveLength(1);
    expect(delta?.graphs[0].inserts).toHaveLength(1);
    expect(delta?.graphs[0].deletes[0].subject.value).toBe(`${id.path}#item`);
    expect(delta?.graphs[0].deletes[0].predicate.value).toBe('https://schema.org/name');
    expect(delta?.graphs[0].deletes[0].object.value).toBe('before public update');
    expect(delta?.graphs[0].deletes[0].graph.value).toBe(graph.value);
    expect(delta?.graphs[0].inserts[0].subject.value).toBe(`${id.path}#item`);
    expect(delta?.graphs[0].inserts[0].predicate.value).toBe('https://schema.org/name');
    expect(delta?.graphs[0].inserts[0].object.value).toBe('after public update');
    expect(delta?.graphs[0].inserts[0].graph.value).toBe(graph.value);
  });

  it('prepares a WHERE delta on Local SQLite without a native SPARQL client or writing during preparation', async () => {
    const id = `${baseUrl}alice/local-prepared.ttl`;
    const { namedNode, literal, quad } = DataFactory;
    await engine.open();
    const item = namedNode(id + '#item');
    const name = namedNode('urn:name');
    const before = quad(item, name, literal('before'), namedNode(id));
    engine.put(before, { source: { source: id, workspace: `${baseUrl}alice/`, contentType: 'text/turtle' } });

    const delta = await accessor.prepareSparqlUpdate(
      'DELETE { ?s <urn:name> ?name } INSERT { ?s <urn:name> "after" } WHERE { ?s <urn:name> ?name }',
      id,
      { basePath: id, mode: 'write', allowedGraphUrls: [id], allowedSourceUrls: [id] },
    );
    expect(delta?.graphs).toHaveLength(1);
    expect(delta?.graphs[0].deletes.map((entry) => entry.object.value)).toEqual(['before']);
    expect(delta?.graphs[0].inserts.map((entry) => entry.object.value)).toEqual(['after']);
    expect(engine.scan({ pattern: { graph: namedNode(id), predicate: name } }).quads.map((entry) => entry.object.value)).toEqual(['before']);
  });

  it('does not fall back to the public compiler when a native QLever seam rejects preparation', async () => {
    const id = { path: `${baseUrl}alice/native-fixed-authority.ttl` };
    const sparqlQuery = vi.fn().mockResolvedValue({
      status: 'unsupported',
      mediaType: 'application/vnd.xpod.rdf-prepared-delta+json;version=1',
      body: '',
      error: 'native authority rejected the update',
    });
    const nativeAccessor = new SolidRdfDataAccessor({
      open: vi.fn(),
      close: vi.fn(),
      refreshDerivedIndexes: vi.fn(),
      query: vi.fn(),
      sparqlQuery,
    } as any, new SimpleIdentifierStrategy(baseUrl));

    try {
      await expect(nativeAccessor.prepareSparqlUpdate(`
INSERT DATA { GRAPH <${id.path}> { <${id.path}#item> <https://schema.org/name> "must not compile via TS" . } }
`.trim(), id.path)).rejects.toThrow('native authority rejected the update');
      expect((nativeAccessor as any).rdfEngine.query).not.toHaveBeenCalled();
      expect(sparqlQuery).toHaveBeenCalledTimes(1);
    } finally {
      await nativeAccessor.finalize();
    }
  });

  it('fails closed when native QLever cannot prepare an update', async () => {
    const nativeAccessor = new SolidRdfDataAccessor({
      open: vi.fn(),
      close: vi.fn(),
      refreshDerivedIndexes: vi.fn(),
      sparqlQuery: vi.fn().mockResolvedValue({
        status: 'unsupported',
        mediaType: 'application/vnd.xpod.rdf-prepared-delta+json;version=1',
        body: '',
        error: 'blank-node mutation is not stable',
      }),
    } as any, new SimpleIdentifierStrategy(baseUrl));

    try {
      await expect(nativeAccessor.prepareSparqlUpdate(
        'INSERT DATA { _:item <urn:p> <urn:o> }',
        `${baseUrl}alice/native-unsupported.ttl`,
      )).rejects.toBeInstanceOf(UnsupportedSparqlQueryError);
    } finally {
      await nativeAccessor.finalize();
    }
  });

});

function containerMetadata(identifier: ResourceIdentifier): RepresentationMetadata {
  const metadata = new RepresentationMetadata(identifier);
  metadata.contentType = INTERNAL_QUADS;
  metadata.addQuad(metadata.identifier, RDF.terms.type, LDP.terms.BasicContainer);
  metadata.addQuad(metadata.identifier, RDF.terms.type, LDP.terms.Container);
  metadata.addQuad(metadata.identifier, RDF.terms.type, LDP.terms.Resource);
  return metadata;
}
