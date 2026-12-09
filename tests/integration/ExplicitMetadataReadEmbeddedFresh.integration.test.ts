import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { XpodTestStack } from '../helpers/XpodTestStack';
import { loginWithClientCredentials, setupAccount, type AccountSetup, type ClientCredentialsSolidSession } from './helpers/solidAccount';

const run = process.env.XPOD_RUN_INTEGRATION_TESTS === 'true';
const suite = run ? describe : describe.skip;
const FOAF_NAME = 'http://xmlns.com/foaf/0.1/name';
const SUCCESS = new Set([ 200, 201, 202, 204, 205, 207 ]);

function assertSuccess(response: Response, step: string): void {
  if (!SUCCESS.has(response.status)) {
    throw new Error(`${step} failed with ${response.status}`);
  }
}

suite('fresh metadata reads on default Local SQLite', () => {
  const stack = new XpodTestStack();
  let runtimeRoot: string | undefined;
  let account: AccountSetup;
  let session: ClientCredentialsSolidSession;
  let containerUrl: string;

  beforeAll(async () => {
    runtimeRoot = await mkdtemp(path.resolve('.test-data/explicit-metadata-sqlite-'));
    await stack.start('local', {
      transport: 'port', open: false, apiOpen: false, logLevel: 'error', runtimeRoot,
      // Starting QLever with this command would fail the stack startup.
      env: { XPOD_QLEVER_LOCAL_RUNTIME_COMMAND: path.join(runtimeRoot, 'missing-qlever-runtime') },
    });
    const created = await setupAccount(stack.baseUrl, 'metadata-sqlite');
    expect(created, 'account/Pod creation must succeed').not.toBeNull();
    account = created!;
    session = await loginWithClientCredentials(account);
    containerUrl = new URL(`agents/${randomUUID()}/`, account.podUrl).href;

    const create = await session.fetch(containerUrl, {
      method: 'PUT',
      headers: {
        'Content-Type': 'text/turtle',
        'If-None-Match': '*',
        Link: '<http://www.w3.org/ns/ldp#BasicContainer>; rel="type"',
      },
      body: '',
    });
    assertSuccess(create, 'create agent container');
    const patch = await session.fetch(`${containerUrl}.meta`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/sparql-update' },
      body: `INSERT DATA { <${containerUrl}> <${FOAF_NAME}> "Fresh SQLite Agent" }`,
    });
    assertSuccess(patch, 'patch container metadata');
  }, 180_000);

  afterAll(async () => {
    await stack.stop();
    if (runtimeRoot) await rm(runtimeRoot, { recursive: true, force: true });
  }, 60_000);

  const readFacet = async(step: string): Promise<string[]> => {
    const endpoint = new URL('agents/-/sparql', account.podUrl);
    endpoint.searchParams.set('query', `SELECT ?name WHERE { GRAPH <meta:${containerUrl}> { <${containerUrl}> <${FOAF_NAME}> ?name } }`);
    const response = await session.fetch(endpoint.href, { signal: AbortSignal.timeout(30_000) });
    expect(response.status, `${step}: ${await response.clone().text()}`).toBe(200);
    const json = await response.json() as { results: { bindings: Array<Record<string, { value: string }>> } };
    return json.results.bindings.map((row) => row.name?.value);
  };

  it('reads the just-written facet in the same live process', async () => {
    expect(await readFacet('after create+PATCH'), 'facet read immediately after PATCH').toEqual([ 'Fresh SQLite Agent' ]);
  }, 60_000);

  // Replacement must be visible too, not just the first insert.
  it('reads the replacement value after a second PATCH', async () => {
    const patch = await session.fetch(`${containerUrl}.meta`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/sparql-update' },
      body: `DELETE { <${containerUrl}> <${FOAF_NAME}> ?n } `
        + `INSERT { <${containerUrl}> <${FOAF_NAME}> "Fresh SQLite Agent v2" } `
        + `WHERE { <${containerUrl}> <${FOAF_NAME}> ?n }`,
    });
    assertSuccess(patch, 'patch container metadata v2');
    expect(await readFacet('after update PATCH'), 'facet read immediately after replacement').toEqual([ 'Fresh SQLite Agent v2' ]);
  }, 60_000);

  // Deletion must also be visible immediately in the same running stack.
  it('returns a rewrite correction for a query shape unsupported by the embedded executor', async () => {
    const endpoint = new URL('agents/-/sparql', account.podUrl);
    endpoint.searchParams.set('query', 'SELECT (<urn:unknown-function>(?s) AS ?result) WHERE { ?s ?p ?o }');
    const response = await session.fetch(endpoint.href, { headers: { accept: 'application/json' } });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({
      error: { code: 'rdf.sparql.unsupported_query_shape', correction: { primaryAction: 'rewrite_query' } },
    });
  }, 60_000);

  it('projects a query-level VALUES binding over the same HTTP entry point', async () => {
    const endpoint = new URL('agents/-/sparql', account.podUrl);
    endpoint.searchParams.set('query', 'SELECT ?s ?v WHERE { VALUES ?s { <urn:subject> } } GROUP BY ?s VALUES ?v { 1 }');
    const response = await session.fetch(endpoint.href);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      results: { bindings: [{ s: { value: 'urn:subject' }, v: { value: '1' } }] },
    });
  }, 60_000);

  it('reports absence after the resource is deleted', async () => {
    const response = await session.fetch(containerUrl, { method: 'DELETE' });
    assertSuccess(response, 'delete agent container');
    expect(await readFacet('after DELETE'), 'facet read immediately after delete').toEqual([]);
  }, 60_000);
});
