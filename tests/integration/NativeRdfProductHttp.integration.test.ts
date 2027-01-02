import { execFileSync } from 'node:child_process';
import { createServer, get as httpGet, type Server } from 'node:http';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { Readable } from 'node:stream';
import {
  BaseIdentifierStrategy,
  ExtensionBasedMapper,
  FileDataAccessor,
  IdentifierSetMultiMap,
  RepresentationMetadata,
  guardStream,
  type ResourceIdentifier,
} from '@solid/community-server';
import { DataFactory } from 'n3';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SubgraphSparqlHttpHandler } from '../../src/http/SubgraphSparqlHttpHandler';
import { PostgresRdfEngine } from '../../src/storage/rdf/PostgresRdfEngine';
import { EmbeddedRdfSparqlEngine } from '../../src/storage/rdf/EmbeddedRdfSparqlEngine';
import { SolidRdfEngine } from '../../src/storage/rdf/SolidRdfEngine';
import type { RdfEngineLike } from '../../src/storage/rdf/types';
import { QleverSparqlEngine } from '../../src/storage/rdf/QleverSparqlEngine';
import { SubgraphQueryEngine } from '../../src/storage/sparql/SubgraphQueryEngine';
import { MixDataAccessor } from '../../src/storage/accessors/MixDataAccessor';
import { SolidRdfDataAccessor } from '../../src/storage/accessors/SolidRdfDataAccessor';

const backends = [
  { name: 'embedded SQLite', requiresDocker: false },
  ...(process.env.XPOD_RUN_NATIVE_RDF_PG_E2E === 'true'
    ? [{ name: 'native PostgreSQL', requiresDocker: true }]
    : []),
];
const image = process.env.XPOD_RDF_POSTGRES_IMAGE ?? 'xpod-rdf-postgres:pg17-dev';

function createNativeRdfEngine(connectionString: string): PostgresRdfEngine {
  return new PostgresRdfEngine({
    driver: 'pg',
    connectionString,
    nativeSparqlEnabled: true,
  });
}

describe('native RDF product HTTP fixture contract', () => {
  it('enables native SPARQL before wiring the QLever adapter', () => {
    const engine = createNativeRdfEngine('postgres://postgres:xpod@127.0.0.1:5432/xpod');

    expect(engine.sparqlQuery).toBeTypeOf('function');
    expect(() => new QleverSparqlEngine(engine)).not.toThrow();
  });
});

describe.each(backends)('RDF product HTTP path ($name)', ({ requiresDocker }) => {
  const container = `xpod-native-rdf-product-http-${randomUUID()}`;
  let ownsContainer = false;
  let server: Server;
  let engine: RdfEngineLike;
  let origin: string;
  let publicGraph: string;
  let privateGraph: string;
  let workDir: string;
  let rdfFileMapper: ExtensionBasedMapper;
  let structuredAccessor: SolidRdfDataAccessor;

  beforeAll(async () => {
    await mkdir('.test-data', { recursive: true });
    workDir = await mkdtemp(path.join('.test-data', 'xpod-rdf-product-http-'));
    if (requiresDocker) {
      docker(
        'run', '--rm', '-d', '--name', container,
        '-e', 'POSTGRES_PASSWORD=xpod',
        '-e', 'POSTGRES_DB=xpod',
        '-p', '127.0.0.1::5432',
        image,
      );
      ownsContainer = true;
      await waitForPostgres(container);
      const postgresPort = docker('port', container, '5432/tcp').trim().split(':').at(-1);
      if (!postgresPort) {
        throw new Error('Docker did not publish the PostgreSQL port');
      }
      engine = createNativeRdfEngine(`postgres://postgres:xpod@127.0.0.1:${postgresPort}/xpod`);
    } else {
      engine = new SolidRdfEngine({
        index: { path: path.join(workDir, 'facts.sqlite') },
        derivedIndexProfile: 'rdf3x',
      });
    }
    await engine.open();
    const sparqlEngine = requiresDocker ? new QleverSparqlEngine(engine) : new EmbeddedRdfSparqlEngine(engine);
    const queryEngine = new SubgraphQueryEngine(sparqlEngine);
    const credentialsExtractor = {
      handleSafe: async (request: { headers: Record<string, string | string[] | undefined> }) => ({
        agent: { webId: String(request.headers['x-webid'] ?? 'anonymous') },
      }),
    };
    const permissionReader = {
      handleSafe: async () => new IdentifierSetMultiMap(),
    };
    const authorizer = {
      handleSafe: async ({ credentials, requestedModes }: any) => {
        const resource = [...requestedModes.keys()][0]?.path;
        if (credentials.agent?.webId === 'https://id.example/bob#me' && resource === privateGraph) {
          throw new Error('private graph denied');
        }
      },
    };
    let handler: SubgraphSparqlHttpHandler;
    server = createServer((request, response) => {
      void handler.handle({ request: request as any, response: response as any }).catch((error: unknown) => {
        response.statusCode = 500;
        response.end(error instanceof Error ? error.message : String(error));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') {
      throw new Error('HTTP server did not expose a TCP address');
    }
    origin = `http://127.0.0.1:${address.port}`;
    publicGraph = `${origin}/alice/public.ttl`;
    privateGraph = `${origin}/alice/private.ttl`;

    const localDataDir = path.join(workDir, 'data');
    await mkdir(localDataDir, { recursive: true });
    rdfFileMapper = new ExtensionBasedMapper(`${origin}/`, localDataDir);
    const fileAccessor = new FileDataAccessor(rdfFileMapper);
    structuredAccessor = new SolidRdfDataAccessor(
      engine,
      new TestIdentifierStrategy(`${origin}/`),
    );
    const updateAuthority = new MixDataAccessor(
      structuredAccessor,
      fileAccessor,
      false,
      true,
      fileAccessor,
      false,
      rdfFileMapper,
    );
    handler = new SubgraphSparqlHttpHandler(
      queryEngine,
      credentialsExtractor as any,
      permissionReader as any,
      authorizer as any,
      {},
      updateAuthority,
    );

    const writeGraph = async (graph: string, subject: string): Promise<void> => {
      const identifier = { path: graph };
      const metadata = new RepresentationMetadata(identifier);
      metadata.contentType = 'internal/quads';
      await updateAuthority.writeDocument(
        identifier,
        guardStream(Readable.from([
          DataFactory.quad(
            DataFactory.namedNode(subject),
            DataFactory.namedNode('urn:p'),
            DataFactory.namedNode('urn:o'),
          ),
        ])),
        metadata,
      );
    };
    await writeGraph(publicGraph, 'urn:public');
    await writeGraph(privateGraph, 'urn:private');
  }, 120_000);

  afterAll(async () => {
    if (server) {
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
    await structuredAccessor?.finalize();
    await engine?.close();
    if (workDir) {
      await rm(workDir, { recursive: true, force: true });
    }
    if (ownsContainer) docker('rm', '-f', container, { ignoreFailure: true });
  });

  it('keeps ACL/ACR-derived graph scope through the HTTP and RDF engine boundaries', async () => {
    const query = encodeURIComponent(`
      SELECT ?g ?s WHERE {
        GRAPH ?g { ?s <urn:p> <urn:o> }
      }
      ORDER BY ?g
    `);

    const alice = await fetch(`${origin}/alice/-/sparql?query=${query}`, {
      headers: { 'x-webid': 'https://id.example/alice#me' },
    });
    const bob = await fetch(`${origin}/alice/-/sparql?query=${query}`, {
      headers: { 'x-webid': 'https://id.example/bob#me' },
    });

    expect(alice.status).toBe(200);
    expect(bob.status).toBe(200);
    const aliceBody = await alice.json() as any;
    const bobBody = await bob.json() as any;
    expect(aliceBody.results.bindings.map((row: any) => row.s.value)).toEqual([
      'urn:private',
      'urn:public',
    ]);
    expect(bobBody.results.bindings.map((row: any) => row.s.value)).toEqual([
      'urn:public',
    ]);
  });

  it('uses the document graph on an exact-source HTTP sidecar', async () => {
    const query = encodeURIComponent('SELECT ?s WHERE { ?s <urn:p> <urn:o> } ORDER BY ?s');
    const response = await fetch(`${publicGraph}/-/sparql?query=${query}`, {
      headers: { 'x-webid': 'https://id.example/alice#me' },
    });
    expect(response.status).toBe(200);
    const body = await response.json() as { results: { bindings: { s: { value: string } }[] } };
    expect(body.results.bindings.map(({ s }) => s.value)).toEqual(['urn:public']);
  });

  it('applies the same access scope to ASK and CONSTRUCT', async () => {
    const ask = encodeURIComponent(`ASK { GRAPH <${privateGraph}> { ?s <urn:p> <urn:o> } }`);
    const construct = encodeURIComponent(`
      CONSTRUCT { ?s <urn:visible> ?o }
      WHERE { GRAPH ?g { ?s <urn:p> ?o } }
    `);

    const aliceAsk = await fetch(`${origin}/alice/-/sparql?query=${ask}`, {
      headers: { 'x-webid': 'https://id.example/alice#me' },
    });
    const bobAsk = await fetch(`${origin}/alice/-/sparql?query=${ask}`, {
      headers: { 'x-webid': 'https://id.example/bob#me' },
    });
    const bobConstruct = await fetch(`${origin}/alice/-/sparql?query=${construct}`, {
      headers: {
        accept: 'application/n-triples',
        'x-webid': 'https://id.example/bob#me',
      },
    });

    const aliceAskText = await aliceAsk.text();
    const bobAskText = await bobAsk.text();
    expect(aliceAsk.status, aliceAskText).toBe(200);
    expect(bobAsk.status, bobAskText).toBe(200);
    expect(JSON.parse(aliceAskText).boolean).toBe(true);
    expect(JSON.parse(bobAskText).boolean).toBe(false);
    expect(bobConstruct.status).toBe(200);
    const graph = await bobConstruct.text();
    expect(graph).toContain('<urn:public> <urn:visible> <urn:o> .');
    expect(graph).not.toContain('urn:private');
  });

  it('keeps UPDATE WHERE reads inside the ACL/ACR scope', async () => {
    const update = (subject: string) => `
      INSERT { GRAPH <${publicGraph}> { <${subject}> <urn:p> ?o } }
      WHERE { GRAPH <${privateGraph}> { ?s <urn:p> ?o } }
    `;
    const post = (webId: string, body: string) => fetch(`${origin}/alice/-/sparql`, {
      method: 'POST',
      headers: {
        'content-type': 'application/sparql-update',
        'x-webid': webId,
      },
      body,
    });

    const denied = await post('https://id.example/bob#me', update('urn:denied-copy'));
    const allowed = await post('https://id.example/alice#me', update('urn:allowed-copy'));
    const deniedText = await denied.text();
    const allowedText = await allowed.text();
    expect(denied.status, deniedText).toBe(204);
    expect(allowed.status, allowedText).toBe(204);

    const verify = encodeURIComponent(`
      SELECT ?s WHERE {
        GRAPH <${publicGraph}> { ?s <urn:p> <urn:o> }
        FILTER(?s IN (<urn:denied-copy>, <urn:allowed-copy>))
      }
      ORDER BY ?s
    `);
    const response = await fetch(`${origin}/alice/-/sparql?query=${verify}`, {
      headers: { 'x-webid': 'https://id.example/bob#me' },
    });
    const body = await response.json() as any;
    expect(body.results.bindings.map((row: any) => row.s.value)).toEqual([
      'urn:allowed-copy',
    ]);
    const publicFile = await rdfFileMapper.mapUrlToFilePath(
      { path: publicGraph },
      false,
      'text/turtle',
    );
    const localAuthority = await readFile(publicFile.filePath, 'utf8');
    expect(localAuthority).toContain('urn:allowed-copy');
    expect(localAuthority).not.toContain('urn:denied-copy');
  });

  // Regression for the Bob bootstrap ordering: a Chat/Contact index document names the
  // Contact document IRI as an object before that Contact document exists, then the first
  // write to the Contact is `INSERT DATA` targeting that same IRI. Native prepared-update
  // validation used to see the globally interned graph IRI (term dictionary hit) without a
  // source node and reject the write with "prepared update source provenance is not
  // uniquely identified". Graph ownership, not global dictionary membership, must decide
  // whether the document already exists, so this first write must create it.
  it('creates a not-yet-existing target document whose IRI is already an object elsewhere', async () => {
    const targetGraph = `${origin}/alice/bootstrap/contact-1.ttl`;
    const referrerGraph = `${origin}/alice/bootstrap/chat-index.ttl`;
    const contactName = 'https://schema.org/name';

    const postUpdate = (body: string) => fetch(`${origin}/alice/-/sparql`, {
      method: 'POST',
      headers: {
        'content-type': 'application/sparql-update',
        'x-webid': 'https://id.example/alice#me',
      },
      body,
    });

    try {
      const referrer = await postUpdate(`
        INSERT DATA {
          GRAPH <${referrerGraph}> {
            <${referrerGraph}#entry> <urn:p> <${targetGraph}>
          }
        }
      `);
      const referrerText = await referrer.text();
      expect(referrer.status, referrerText).toBe(204);

      const existsBefore = encodeURIComponent(`
        ASK { GRAPH <${targetGraph}> { ?s ?p ?o } }
      `);
      const before = await fetch(`${origin}/alice/-/sparql?query=${existsBefore}`, {
        headers: { 'x-webid': 'https://id.example/alice#me' },
      });
      const beforeText = await before.text();
      expect(before.status, beforeText).toBe(200);
      expect(JSON.parse(beforeText).boolean).toBe(false);

      const target = await postUpdate(`
        INSERT DATA {
          GRAPH <${targetGraph}> {
            <${targetGraph}> <${contactName}> "Bootstrap Contact"
          }
        }
      `);
      const targetText = await target.text();
      expect(target.status, targetText).toBe(204);

      // Prove the freshly created document is readable as RDF, not merely accepted.
      const readBack = encodeURIComponent(`
        CONSTRUCT { <${targetGraph}> <${contactName}> ?name }
        WHERE { GRAPH <${targetGraph}> { <${targetGraph}> <${contactName}> ?name } }
      `);
      const verified = await fetch(`${origin}/alice/-/sparql?query=${readBack}`, {
        headers: {
          accept: 'application/n-triples',
          'x-webid': 'https://id.example/alice#me',
        },
      });
      const verifiedText = await verified.text();
      expect(verified.status, verifiedText).toBe(200);
      expect(verifiedText).toContain('"Bootstrap Contact"');
    } finally {
      // Remove only this case's documents so the shared fixture is left tidy. Two requests
      // because a pre-fix run leaves the target uncreated: its delete must not block the
      // referrer cleanup. The PostgreSQL container itself is fresh for every suite run.
      await postUpdate(`
        DELETE DATA {
          GRAPH <${targetGraph}> { <${targetGraph}> <${contactName}> "Bootstrap Contact" }
        }
      `).catch(() => undefined);
      await postUpdate(`
        DELETE DATA {
          GRAPH <${referrerGraph}> { <${referrerGraph}#entry> <urn:p> <${targetGraph}> }
        }
      `).catch(() => undefined);
    }
  });

  it('denies a private graph created between scope resolution and query execution and fails closed on empty allow-lists', async () => {
    const sparqlEngine = requiresDocker ? new QleverSparqlEngine(engine) : new EmbeddedRdfSparqlEngine(engine);
    const queryEngine = new SubgraphQueryEngine(sparqlEngine);
    const racePrivateGraph = `${origin}/alice/race-private.ttl`;
    const onlyDeniedContainer = `${origin}/alice/locked/`;
    const onlyDeniedGraph = `${onlyDeniedContainer}existing.ttl`;
    const lockedRaceGraph = `${onlyDeniedContainer}created-mid-query.ttl`;

    const writeTemp = (graph: string, subject: string) => engine.put([
      DataFactory.quad(
        DataFactory.namedNode(subject),
        DataFactory.namedNode('urn:race'),
        DataFactory.namedNode('urn:secret'),
        DataFactory.namedNode(graph),
      ),
    ]);

    try {
      await writeTemp(onlyDeniedGraph, 'urn:existing-denied');

      let injected = false;
      const raceHandler = new SubgraphSparqlHttpHandler(
        queryEngine,
        { handleSafe: async () => ({ agent: { webId: 'https://id.example/bob#me' } }) } as any,
        { handleSafe: async () => new IdentifierSetMultiMap() } as any,
        {
          handleSafe: async ({ requestedModes }: any) => {
            const resource = [...requestedModes.keys()][0]?.path;
            if (resource === publicGraph && !injected) {
              injected = true;
              await writeTemp(racePrivateGraph, 'urn:race-secret');
            }
            if (resource === onlyDeniedGraph) {
              await writeTemp(lockedRaceGraph, 'urn:locked-race-secret');
              throw new Error('denied');
            }
            if (resource === privateGraph || resource === racePrivateGraph || resource === lockedRaceGraph) {
              throw new Error('private graph denied');
            }
          },
        } as any,
        {},
      );

      const raceServer = createServer((request, response) => {
        void raceHandler.handle({ request: request as any, response: response as any }).catch((error: unknown) => {
          response.statusCode = 500;
          response.end(error instanceof Error ? error.message : String(error));
        });
      });
      await new Promise<void>((resolve) => raceServer.listen(0, '127.0.0.1', resolve));
      const raceAddress = raceServer.address();
      if (!raceAddress || typeof raceAddress === 'string') {
        throw new Error('Race HTTP server did not expose a TCP address');
      }
      const host = new URL(origin).host;
      const getWithHost = (requestPath: string) => new Promise<{ status: number; body: string }>((resolve, reject) => {
        const req = httpGet({ host: '127.0.0.1', port: raceAddress.port, path: requestPath, headers: { host } }, (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (chunk) => chunks.push(chunk));
          res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }));
          res.on('error', reject);
        });
        req.on('error', reject);
      });
      try {
        const readAll = encodeURIComponent('SELECT ?g ?s WHERE { GRAPH ?g { ?s ?p ?o } } ORDER BY ?g');

        // Case 1: bob has partial access; a private graph created mid-auth must NOT be visible.
        const partial = await getWithHost(`/alice/-/sparql?query=${readAll}`);
        expect(partial.status).toBe(200);
        const partialBody = JSON.parse(partial.body) as any;
        const partialGraphs = partialBody.results.bindings.map((row: any) => row.g.value);
        expect(partialGraphs).toContain(publicGraph);
        expect(partialGraphs).not.toContain(privateGraph);
        expect(partialGraphs).not.toContain(racePrivateGraph);
        expect(injected).toBe(true);

        // Case 2: bob is denied every listed graph (empty allow-list); fail closed with 0 bindings
        // even though another private graph appears before query execution.
        const empty = await getWithHost(`/alice/locked/-/sparql?query=${readAll}`);
        expect(empty.status).toBe(200);
        const emptyBody = JSON.parse(empty.body) as any;
        expect(emptyBody.results.bindings).toEqual([]);
      } finally {
        await new Promise<void>((resolve, reject) => raceServer.close((error) => error ? reject(error) : resolve()));
      }
    } finally {
      await engine.delete({ graph: DataFactory.namedNode(racePrivateGraph) });
      await engine.delete({ graph: DataFactory.namedNode(onlyDeniedGraph) });
      await engine.delete({ graph: DataFactory.namedNode(lockedRaceGraph) });
    }
  });

  it('allows INSERT ... WHERE into a not-yet-existing authorized target while keeping WHERE scoped to the allow-list', async () => {
    const newTarget = `${origin}/alice/new-copy.ttl`;
    const deniedTarget = `${origin}/alice/new-copy-denied.ttl`;
    const post = (body: string) => fetch(`${origin}/alice/-/sparql`, {
      method: 'POST',
      headers: {
        'content-type': 'application/sparql-update',
        'x-webid': 'https://id.example/bob#me',
      },
      body,
    });
    try {
      const allowedRes = await post(`
        INSERT { GRAPH <${newTarget}> { <urn:copied> <urn:p> ?o } }
        WHERE { GRAPH <${publicGraph}> { ?s <urn:p> ?o } }
      `);
      expect(allowedRes.status, await allowedRes.text()).toBe(204);

      const deniedRes = await post(`
        INSERT { GRAPH <${deniedTarget}> { <urn:copied> <urn:p> ?o } }
        WHERE { GRAPH <${privateGraph}> { ?s <urn:p> ?o } }
      `);
      expect(deniedRes.status, await deniedRes.text()).toBe(204);

      const check = async (graph: string) => {
        const res = await fetch(`${origin}/alice/-/sparql?query=${encodeURIComponent(`SELECT ?s WHERE { GRAPH <${graph}> { ?s <urn:p> <urn:o> } }`)}`, {
          headers: { 'x-webid': 'https://id.example/bob#me' },
        });
        expect(res.status).toBe(200);
        return ((await res.json()) as any).results.bindings.map((row: any) => row.s.value);
      };
      expect(await check(newTarget)).toEqual(['urn:copied']);
      expect(await check(deniedTarget)).toEqual([]);
    } finally {
      await engine.delete({ graph: DataFactory.namedNode(newTarget) });
      await engine.delete({ graph: DataFactory.namedNode(deniedTarget) });
    }
  });
});

class TestIdentifierStrategy extends BaseIdentifierStrategy {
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

function docker(...input: Array<string | { ignoreFailure?: boolean }>): string {
  const options = typeof input.at(-1) === 'object' ? input.pop() as { ignoreFailure?: boolean } : {};
  try {
    return execFileSync('docker', input as string[], {
      encoding: 'utf8',
      stdio: [ 'ignore', 'pipe', 'pipe' ],
    });
  } catch (error) {
    if (options.ignoreFailure) {
      return '';
    }
    throw error;
  }
}

async function waitForPostgres(container: string): Promise<void> {
  for (let attempt = 0; attempt < 120; attempt += 1) {
    try {
      const logs = docker('logs', container);
      if (!logs.includes('PostgreSQL init process complete; ready for start up.')) {
        throw new Error('PostgreSQL init scripts are still running');
      }
      docker('exec', container, 'pg_isready', '-U', 'postgres', '-d', 'xpod');
      const runtimeReady = docker(
        'exec', container, 'psql', '-U', 'postgres', '-d', 'xpod', '-Atc',
        "SELECT xpod_rdf.native_sparql_capabilities()->>'ready'",
      ).trim();
      if (runtimeReady !== 'true') {
        throw new Error(`Native SPARQL ABI is not ready: ${runtimeReady}`);
      }
      return;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  }
  throw new Error('PostgreSQL did not become ready');
}
