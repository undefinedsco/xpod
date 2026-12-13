import { readFileSync, writeFileSync } from 'node:fs';
import { basename } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { SparqlQuery } from 'sparqljs';
import { parseServerOwnedSparql } from '../../src/storage/rdf/RdfSparqlBoundary';
import { DisabledSparqlFeatureError, RdfSparqlAdapter, UnsupportedSparqlQueryError } from '../../src/storage/rdf/RdfSparqlAdapter';
import { loadQueryCases } from './manifest';

const [manifest, reportPath, ...extra] = process.argv.slice(2);
if (!manifest || !reportPath || extra.length) {
  throw new Error('Usage: bun scripts/rdf-w3c/compile-inventory.ts <manifest.ttl> <report.json>');
}

const adapter = new RdfSparqlAdapter();
const results = loadQueryCases(manifest).map((test) => {
  const query = readFileSync(test.queryPath, 'utf8');
  const base = pathToFileURL(test.queryPath).href;
  let parsed: SparqlQuery;
  try {
    parsed = parseServerOwnedSparql(query, base);
  } catch (error: unknown) {
    return { id: test.id, status: 'parser-rejected', reason: error instanceof Error ? error.message : String(error) };
  }
  try {
    const fixtureScope = new URL('./', base).href;
    return { id: test.id, status: 'compiled', queryType: adapter.compile(parsed, fixtureScope, { defaultDataset: 'physical' }).queryType };
  } catch (error: unknown) {
    const status = error instanceof DisabledSparqlFeatureError ? 'policy-rejected'
      : error instanceof UnsupportedSparqlQueryError ? 'shape-rejected' : 'error';
    return { id: test.id, status, reason: error instanceof Error ? error.message : String(error) };
  }
});
const counts = {
  compiled: results.filter(({ status }) => status === 'compiled').length,
  shapeRejected: results.filter(({ status }) => status === 'shape-rejected').length,
  policyRejected: results.filter(({ status }) => status === 'policy-rejected').length,
  parserRejected: results.filter(({ status }) => status === 'parser-rejected').length,
  error: results.filter(({ status }) => status === 'error').length,
};
writeFileSync(reportPath, JSON.stringify({ manifest: basename(manifest), stage: 'compile-only', counts, results }, null, 2) + '\n');
console.log(JSON.stringify(counts));
if (counts.error > 0) process.exitCode = 1;
