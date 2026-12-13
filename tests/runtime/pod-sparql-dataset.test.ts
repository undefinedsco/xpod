import { QueryEngine } from '@comunica/query-sparql-rdfjs';
import { Parser, Store } from 'n3';
import { expect, it } from 'vitest';
import { evaluatePodDocuments } from '../../src/pod-sparql/evaluate';
import { usePodSparqlTestTemp } from '../helpers/podSparqlTemp';

it.each([
  'SELECT ?s ?v WHERE { ?s <https://ex/p> ?v }',
  'SELECT ?g ?s ?v WHERE { GRAPH ?g { ?s <https://ex/p> ?v } }',
  'SELECT ?s ?v FROM <https://ex/g> WHERE { ?s <https://ex/p> ?v }',
  'SELECT ?s ?v FROM NAMED <https://ex/g> WHERE { GRAPH <https://ex/g> { ?s <https://ex/p> ?v } }',
])('preserves physical dataset semantics: %s', async (query) => {
  const data = new Parser({ format: 'TriG' }).parse('<https://ex/default> <https://ex/p> 1 . <https://ex/g> { <https://ex/named> <https://ex/p> 2 . }');
  const legacy = await (await new QueryEngine().queryBindings(query, { sources: [new Store(data)] })).toArray();
  const actual = await evaluatePodDocuments(query, [data], 'SELECT');
  const normalize = (rows: any[]) => rows.map(row => JSON.stringify([...row].map(([key, term]: any) => [key.value, term.termType, term.value]).sort())).sort();
  expect(normalize(actual as any[])).toEqual(normalize(legacy));
});
usePodSparqlTestTemp();

it('does not expose named graphs when FROM only defines a default graph', async () => {
  const data = new Parser({ format: 'TriG' }).parse('<https://ex/g> { <https://ex/s> <https://ex/p> 1 . }');
  expect(await evaluatePodDocuments('SELECT ?g ?s FROM <https://ex/g> WHERE { GRAPH ?g { ?s ?p ?o } }', [data], 'SELECT')).toEqual([]);
});
