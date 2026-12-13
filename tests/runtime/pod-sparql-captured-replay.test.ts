import { canonicalPodBindings, serializePodBindings } from '../helpers/podSparqlBindings';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { PodSparqlEngine } from '../../src/pod-sparql/PodSparqlEngine';
import { createLegacyPodSparql } from '../helpers/legacyPodSparql';
import { usePodSparqlTestTemp } from '../helpers/podSparqlTemp';

const directory = process.env.POD_SPARQL_CORPUS;
describe('observed full-integration query differential', () => {
  it('replays every captured query on exactly its captured RDF snapshots', async () => {
    const fixture = directory ? undefined : JSON.parse(await readFile(path.resolve('tests/fixtures/pod-sparql/integration.json'), 'utf8'));
    const records = directory
      ? await Promise.all((await readdir(directory)).filter(file => file.endsWith('.json')).sort().map(async file => ({ ...JSON.parse(await readFile(path.join(directory, file), 'utf8')), id: file })))
      : fixture.cases.map((record: any) => ({ ...record, documents: record.documents.map((id: string) => fixture.datasets[id]) }));
    expect(records.length).toBeGreaterThan(0);
    const failures: string[] = [];
    for (const record of records) {
      try {
        const file = record.id;
        const documents = new Map(record.documents.map((doc: any) => [doc.url, doc]));
        const fetch: typeof globalThis.fetch = async (input) => {
          const url = String(input).split('#')[0];
          const doc: any = documents.get(url);
          if (!doc) throw new Error(`Missing captured source in ${file}`);
          const response = new Response(doc.text, { headers: { 'content-type': doc.contentType } });
          Object.defineProperty(response, 'url', { value: url });
          return response;
        };
        const context = { sources: record.sources, fetch, httpRetryCount: 0 };
        const actualEngine = new PodSparqlEngine();
        const legacyEngine = createLegacyPodSparql();
        if (typeof record.result === 'boolean') {
          expect(await actualEngine.queryBoolean(record.query, context), file).toBe(record.result);
          expect(await legacyEngine.queryBoolean(record.query, context), file).toBe(record.result);
        } else {
          const expected = await canonicalPodBindings(record.result);
          expect(await canonicalPodBindings(serializePodBindings(await (await legacyEngine.queryBindings(record.query, context)).toArray())), `legacy ${file}`).toEqual(expected);
          expect(await canonicalPodBindings(serializePodBindings(await (await actualEngine.queryBindings(record.query, context)).toArray())), `replacement ${file}`).toEqual(expected);
        }
      } catch (error) {
        failures.push(`${record.id}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    expect(failures, 'Every captured query must match both engines').toEqual([]);
  }, 180_000);
});
usePodSparqlTestTemp();
