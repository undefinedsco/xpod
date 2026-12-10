import { describe, expect, it } from 'bun:test';
import { parseDetailedOutput, summarize } from '../../scripts/w3c-sparql/run-query-suite';

const base = 'http://www.w3.org/2009/sparql/docs/tests/data-sparql11';
const output = [
  `✔ COUNT DISTINCT (${base}/aggregates/manifest#agg-count-distinct) \u001b[90m0.9ms\u001b[0m`,
  `✖ Subquery (${base}/subquery/manifest#subquery01)`,
  `✖ Wrong answer (${base}/bind/manifest#bind01)`,
  '✖ \u001b[31mSubquery\u001b[0m',
  '  UnsupportedSparqlQueryError: Subqueries',
  '    at compilePatterns (src/storage/rdf/RdfSparqlAdapter.ts:1240:23)',
  `  \u001b[34mMore info: ${base}/subquery/manifest#subquery01\u001b[0m`,
  '✖ \u001b[31mWrong answer\u001b[0m',
  '  Error: Invalid query evaluation',
  `  \u001b[34mMore info: ${base}/bind/manifest#bind01\u001b[0m`,
].join('\n');

describe('W3C SPARQL query-suite report', () => {
  it('separates passes, explicit refusals and wrong results, grouped by suite directory', () => {
    const cases = parseDetailedOutput(output);
    expect(cases.map(row => [row.group, row.outcome])).toEqual([['aggregates', 'passed'], ['subquery', 'refused'], ['bind', 'failed']]);
    expect(cases[1].reason).toBe('UnsupportedSparqlQueryError: Subqueries');
    const summary = summarize(cases);
    expect(summary.overall).toEqual({ total: 3, passed: 1, refused: 1, failed: 1 });
    expect(summary.refusalReasons).toEqual([{ reason: 'UnsupportedSparqlQueryError: Subqueries', tests: 1 }]);
  });
});
