import { createRequire } from 'node:module';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { drizzle, configureSparqlEngine, podTable, string, int, gt, eq, inArray, count, desc, type SPARQLQueryEngine, type SolidAuthSession } from '@undefineds.co/drizzle-solid';
import { describe, expect, it } from 'vitest';
import { createBundledQueryEngine } from '../../src/runtime/configure-drizzle-solid';
import { PodSparqlEngine } from '../../src/pod-sparql/PodSparqlEngine';
import { createLegacyPodSparql } from '../helpers/legacyPodSparql';
import { usePodSparqlTestTemp } from '../helpers/podSparqlTemp';

const source = 'https://pod.example/alice/data.ttl';
const document = `@prefix ex: <https://ex/> .
<#a> a ex:Thing; ex:id "a"; ex:name "Alpha"@en; ex:score 1 .
<#b> a ex:Thing; ex:id "b"; ex:name "Beta"; ex:score 3 .
<#c> a ex:Thing; ex:id "c" .`;
const resource = podTable('ReplacementCorpus', {
  id: string('id').primaryKey().predicate('https://ex/id'),
  name: string('name').predicate('https://ex/name'),
  score: int('score').predicate('https://ex/score'),
}, { type: 'https://ex/Thing', base: source, subjectTemplate: '#{id}' });
interface RecordQuery { query: string; sources: unknown; result: string[] }
function serialize(rows: unknown[]): string[] {
  return rows.map((binding: any) => {
    const terms: unknown[][] = [];
    binding.forEach((term: any, key: any) => terms.push([key.value ?? key, term.termType, term.value,
      term.language ?? '', term.datatype?.value ?? '']));
    terms.sort((a, b) => String(a[0]).localeCompare(String(b[0])));
    return JSON.stringify(terms);
  }).sort();
}
function fixtureSession(): SolidAuthSession {
  return { info: { isLoggedIn: true, webId: 'https://pod.example/alice/profile#me', podUrl: 'https://pod.example/alice/' },
    fetch: async () => {
      const result = new Response(document, { headers: { 'content-type': 'text/turtle' } });
      Object.defineProperty(result, 'url', { value: source });
      return result;
    } } as unknown as SolidAuthSession;
}
async function collect(engine: SPARQLQueryEngine): Promise<{ records: RecordQuery[]; rows: unknown[] }> {
  const records: RecordQuery[] = [];
  const session = fixtureSession();
  const db = drizzle(session, { podUrl: 'https://pod.example/alice/', disableInteropDiscovery: true,
    sparql: { createQueryEngine: async () => ({
      queryBindings: async (query, context) => {
        const rows = await (await engine.queryBindings(query, context)).toArray();
        records.push({ query, sources: context.sources, result: serialize(rows) });
        return { toArray: async () => rows };
      }, queryBoolean: engine.queryBoolean.bind(engine), invalidateHttpCache: engine.invalidateHttpCache?.bind(engine),
    }) } });
  const rows: unknown[] = [];
  rows.push(await db.select().from(resource).execute());
  rows.push(await db.select().from(resource).where(gt(resource.score, 1)).execute());
  rows.push(await db.select().from(resource).where(inArray(resource.score, [1, 3])).execute());
  rows.push(await db.select().from(resource).where(eq(resource.name, 'Beta')).execute());
  rows.push(await db.select().from(resource).orderBy(desc(resource.name)).limit(2).offset(1).execute());
  rows.push(await db.select({ name: resource.name }).from(resource).distinct().execute());
  rows.push(await db.select({ n: count(resource.score) }).from(resource).execute());
  rows.push(await db.findByIri(resource, `${source}#b`));
  return { records, rows };
}

describe('installed ORM query capture and differential replay', () => {
  it('requires explicit registration rather than silently loading a legacy engine', async () => {
    const registry = createRequire(import.meta.url)('../../node_modules/@undefineds.co/drizzle-solid/dist/core/sparql-engine.js');
    registry.configureSparqlEngine({});
    try {
      await expect(registry.getConfiguredSparqlEngineFactory()()).rejects.toThrow('SPARQL query engine is required');
      await expect(registry.createNodeModuleSparqlEngineFactory(import.meta.url)()).rejects.toThrow('Legacy module loading is not shipped');
    }
    finally { registry.configureSparqlEngine({ createQueryEngine: createBundledQueryEngine }); }
  });
  it('shares host registration between the ESM and CJS package entrypoints', () => {
    const registry = createRequire(import.meta.url)('../../node_modules/@undefineds.co/drizzle-solid/dist/core/sparql-engine.js');
    const factory = async () => new PodSparqlEngine();
    configureSparqlEngine({ createQueryEngine: factory });
    try { expect(registry.getConfiguredSparqlEngineFactory()).toBe(factory); }
    finally { configureSparqlEngine({ createQueryEngine: createBundledQueryEngine }); }
  });
  it('prefers an instance factory over the registered global factory', async () => {
    configureSparqlEngine({ createQueryEngine: async () => { throw new Error('incorrect global factory'); } });
    try { expect((await collect(new PodSparqlEngine())).records.length).toBeGreaterThanOrEqual(7); }
    finally { configureSparqlEngine({ createQueryEngine: createBundledQueryEngine }); }
  });
  it('keeps actual generated queries, RDF bindings and hydrated rows equivalent', async () => {
    const legacy = await collect(createLegacyPodSparql());
    expect(legacy.records.length).toBeGreaterThanOrEqual(7);
    const fixture = path.resolve('tests/fixtures/pod-sparql/orm.json');
    const snapshot = { source, document, records: legacy.records, rows: legacy.rows };
    if (process.env.POD_SPARQL_RECORD === '1') {
      await mkdir(path.dirname(fixture), { recursive: true });
      await writeFile(fixture, JSON.stringify(snapshot, null, 2) + '\n');
    }
    expect(snapshot).toEqual(JSON.parse(await readFile(fixture, 'utf8')));
    const actual = await collect(new PodSparqlEngine());
    expect(actual.records).toEqual(legacy.records);
    expect(actual.rows).toEqual(legacy.rows);
  }, 30_000);
});
usePodSparqlTestTemp();
