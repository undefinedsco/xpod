import { usePodSparqlTestTemp } from '../helpers/podSparqlTemp';
import { QueryEngine } from '@comunica/query-sparql-rdfjs';
import { Parser, Store } from 'n3';
import type { Term, Variable } from '@rdfjs/types';
import { describe, expect, it } from 'vitest';
import { evaluatePodDocuments } from '../../src/pod-sparql/evaluate';

const data = new Parser().parse(`
@prefix ex: <https://example.org/> .
ex:a ex:name "Alpha"@en; ex:score 1, 2; ex:link ex:b .
ex:b ex:name "Beta"; ex:score 3 .
ex:c ex:name "Gamma" .
`);
const queries = [
  'SELECT ?s ?name WHERE { ?s ex:name ?name }',
  'SELECT ?s ?score WHERE { ?s ex:name ?name OPTIONAL { ?s ex:score ?score } }',
  'SELECT ?s WHERE { ?s ex:score ?score FILTER(?score >= 2) } ORDER BY ?s LIMIT 1',
  'SELECT ?s (COUNT(?score) AS ?count) WHERE { ?s ex:score ?score } GROUP BY ?s',
  'SELECT ?s WHERE { { ?s ex:name "Beta" } UNION { ?s ex:score 3 } }',
  'SELECT ?s WHERE { VALUES ?s { ex:a ex:b } FILTER EXISTS { ?s ex:score 3 } }',
  'SELECT ?name WHERE { ex:a ex:link/ex:name ?name }',
  'ASK { ex:a ex:score 2 }',
  'ASK { ex:a ex:score 9 }',
];
function rows(bindings: Iterable<Iterable<[Variable, Term]>>): string[] {
  return [...bindings].map((binding) => JSON.stringify([...binding].map(([key, term]) => [key.value,
    term.termType, term.value, term.termType === 'Literal' ? term.language : '',
    term.termType === 'Literal' ? term.datatype.value : '',
  ]).sort((a, b) => a[0].localeCompare(b[0])))).sort();
}

describe('shared SQLite evaluator versus Comunica (supplemental semantic cases)', () => {
  it.each(queries)('%s', async (body) => {
    const query = `PREFIX ex: <https://example.org/> ${body}`;
    const legacy = new QueryEngine();
    const expected = body.startsWith('ASK') ? 'ASK' : 'SELECT';
    const actual = await evaluatePodDocuments(query, [data], expected);
    if (expected === 'ASK') expect(actual).toBe(await legacy.queryBoolean(query, { sources: [new Store(data)] }));
    else {
      expect(typeof actual).not.toBe('boolean');
      if (typeof actual !== 'boolean') expect(rows(actual)).toEqual(rows(await (await legacy.queryBindings(query, { sources: [new Store(data)] })).toArray()));
    }
  });
});

usePodSparqlTestTemp();
