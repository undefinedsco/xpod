import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import type { Quad } from '@rdfjs/types';
import { termToSparqlJson } from '../src/acceptance/RdfSemanticConformance';
import { LocalQleverNativeSparqlClient } from '../src/storage/rdf/LocalQleverNativeSparqlClient';
import { Rdf3xIndex } from '../src/storage/rdf/Rdf3xIndex';
import { RdfQuadIndex } from '../src/storage/rdf/RdfQuadIndex';
import { RdfQueryExecutor } from '../src/storage/rdf/RdfQueryExecutor';
import { RdfSparqlAdapter } from '../src/storage/rdf/RdfSparqlAdapter';
import { buildRdfModelsBenchmarkSeed, syntheticMessagesForRdfModelsTargetQuads } from '../src/storage/rdf/models-benchmark';

type Row = Record<string, Record<string, string>>;
type Sample = { rows: Row[]; milliseconds: number; plan?: string[] };
const [runtime, output, targetArg, iterationsArg = '7', ...extra] = process.argv.slice(2);
const targetQuads = Number(targetArg);
const iterations = Number(iterationsArg);
if (!runtime || !output || extra.length || !Number.isSafeInteger(targetQuads) || targetQuads < 1 ||
  !Number.isSafeInteger(iterations) || iterations < 1) {
  throw new Error('Usage: bun scripts/rdf-sqlite-models-benchmark.ts <qlever-binary> <report.json> <target-quads> [iterations]');
}

const basePath = 'https://pod.example/alice/.data/chat/default/';
const exactGraph = basePath + '2026/05/18/messages.ttl';
const thread = basePath + 'index.ttl#thread_1';
const members = '<http://rdfs.org/sioc/ns#has_member>';
const created = '<http://purl.org/dc/terms/created>';
const benchmarkCases: { id: string; query: string; compareIntegerCounts?: boolean }[] = [
  {
    id: 'exact-graph-message-page',
    query: `SELECT ?message ?thread WHERE {
      GRAPH <${exactGraph}> { ?message ${members} ?thread }
    } ORDER BY ?message ?thread LIMIT 20`,
  },
  {
    id: 'latest-message-by-thread',
    query: `SELECT ?message ?createdAt WHERE {
      ?message ${members} <${thread}> ; ${created} ?createdAt .
    } ORDER BY DESC(?createdAt) ?message LIMIT 1`,
  },
  {
    id: 'message-and-distinct-thread-count',
    compareIntegerCounts: true,
    query: `SELECT (COUNT(?message) AS ?messageCount) (COUNT(DISTINCT ?thread) AS ?threadCount) WHERE {
      ?message a <http://www.w3.org/ns/pim/meeting#Message> ; ${members} ?thread .
    }`,
  },
];

mkdirSync(dirname(output), { recursive: true });
const scratch = mkdtempSync(join(dirname(output), '.rdf-sqlite-benchmark-'));
const sqlitePath = join(scratch, 'facts.sqlite');
const facts = new RdfQuadIndex({ path: sqlitePath });
const rdf3x = new Rdf3xIndex({ path: sqlitePath });
const qlever = new LocalQleverNativeSparqlClient({ command: resolve(runtime), args: ['--sqlite-path', resolve(sqlitePath)] });
const adapter = new RdfSparqlAdapter();
try {
  facts.open();
  const quads = buildRdfModelsBenchmarkSeed({
    syntheticMessages: syntheticMessagesForRdfModelsTargetQuads(targetQuads),
    syntheticPodCount: 1,
  });
  const documents = new Map<string, Quad[]>();
  for (const quad of quads) {
    const group = documents.get(quad.graph.value);
    if (group) group.push(quad);
    else documents.set(quad.graph.value, [quad]);
  }
  for (const [graph, triples] of documents) {
    if (!graph) {
      facts.multiPut(triples);
      continue;
    }
    facts.replaceSource(triples, {
      source: graph,
      workspace: 'https://pod.example/alice/',
      localPath: new URL(graph).pathname,
      contentType: 'text/turtle',
    });
  }
  const allowedGraphUrls = [...documents.keys()].filter((graph) => graph.startsWith(basePath));
  rdf3x.open();
  const setupStart = performance.now();
  rdf3x.rebuildFromCurrentQuads();
  const rdf3xRefreshMs = performance.now() - setupStart;
  const nativeStart = performance.now();
  await qlever.start();
  const qleverStartupMs = performance.now() - nativeStart;
  const executor = new RdfQueryExecutor(facts, undefined, undefined, rdf3x);
  const results = [];
  for (const test of benchmarkCases) {
    const embedded = (): Sample => {
      const start = performance.now();
      const compiled = adapter.compile(test.query, basePath);
      const result = executor.query(compiled.query);
      const milliseconds = performance.now() - start;
      return {
        rows: result.bindings.map((row) => Object.fromEntries(Object.entries(row).map(([name, term]) => [name, termToSparqlJson(term)]))),
        milliseconds,
        plan: result.metrics.plan,
      };
    };
    const native = async (): Promise<Sample> => {
      const start = performance.now();
      const result = await qlever.query(test.query, {
        basePath,
        defaultDataset: 'scopedUnion',
        operation: 'queryBindings',
        acceptMediaType: 'application/sparql-results+json',
        accessScope: { basePath, mode: 'read', resolved: true, allowedGraphUrls },
      });
      if (result.status !== 'ok') throw new Error(`${test.id}: QLever returned ${result.status}: ${result.error ?? result.body}`);
      const milliseconds = performance.now() - start;
      const payload = JSON.parse(result.body) as { results?: { bindings: Row[] } };
      if (!Array.isArray(payload.results?.bindings)) throw new Error(`${test.id}: QLever did not return SELECT results`);
      return { rows: payload.results.bindings, milliseconds };
    };

    const firstEmbedded = embedded();
    const firstNative = await native();
    const countValues = test.compareIntegerCounts === true;
    const expected = canonical(firstEmbedded.rows, countValues);
    const nativeCanonical = canonical(firstNative.rows, countValues);
    let rdfTermsMatch = canonical(firstEmbedded.rows) === canonical(firstNative.rows);
    const embeddedTimes: number[] = [];
    const nativeTimes: number[] = [];
    let matching = firstEmbedded.rows.length > 0 && expected === nativeCanonical;
    for (let index = 0; matching && index < iterations; index++) {
      // Alternate execution order so it does not consistently favor one engine.
      let left: Sample;
      let right: Sample;
      if (index % 2 === 0) {
        left = embedded();
        right = await native();
      } else {
        right = await native();
        left = embedded();
      }
      matching = canonical(left.rows, countValues) === expected && canonical(right.rows, countValues) === expected;
      rdfTermsMatch &&= canonical(left.rows) === canonical(right.rows);
      embeddedTimes.push(left.milliseconds);
      nativeTimes.push(right.milliseconds);
    }
    const rdf3xPrimary = firstEmbedded.plan?.some((marker) => marker.startsWith('Rdf3x')) ?? false;
    results.push({
      id: test.id, matching, rdfTermsMatch, rdf3xPrimary, plan: firstEmbedded.plan,
      rdf3xRows: firstEmbedded.rows.length, qleverRows: firstNative.rows.length,
      ...(matching ? {
        rdf3x: sampleSummary(firstEmbedded.milliseconds, embeddedTimes),
        qlever: sampleSummary(firstNative.milliseconds, nativeTimes),
      } : {}),
      ...(!rdfTermsMatch ? { rdf3xFirstRow: firstEmbedded.rows[0], qleverFirstRow: firstNative.rows[0] } : {}),
    });
  }
  const report = {
    targetQuads, storedQuads: facts.stats().quadCount, iterations, rdf3xRefreshMs, qleverStartupMs, results,
  };
  writeFileSync(output, JSON.stringify(report, null, 2) + '\n');
  console.log(JSON.stringify({ storedQuads: report.storedQuads, results: results.map(({ id, matching, rdfTermsMatch, rdf3x, qlever }) => ({ id, matching, rdfTermsMatch, rdf3xP95Ms: rdf3x?.p95Ms, qleverP95Ms: qlever?.p95Ms })) }));
  if (report.storedQuads < targetQuads || results.some(({ matching, rdf3xPrimary }) => !matching || !rdf3xPrimary)) process.exitCode = 1;
} finally {
  try {
    await qlever.close();
  } finally {
    rdf3x.close();
    facts.close();
    rmSync(scratch, { recursive: true, force: true });
  }
}

function canonical(rows: Row[], compareIntegerCounts = false): string {
  const xsd = 'http://www.w3.org/2001/XMLSchema#';
  return JSON.stringify(rows.map((row) => Object.entries(row).sort(([left], [right]) => left.localeCompare(right))
    .map(([name, term]) => [
      name, term.type === 'typed-literal' ? 'literal' : term.type, term.value,
      term.datatype === xsd + 'string' ? '' : compareIntegerCounts && /^[0-9]+$/.test(term.value) &&
        (term.datatype === xsd + 'int' || term.datatype === xsd + 'integer') ? xsd + 'integer' : term.datatype ?? '',
      term['xml:lang']?.toLowerCase() ?? '',
    ])));
}

function sampleSummary(firstMs: number, samples: number[]) {
  const sorted = [...samples].sort((left, right) => left - right);
  return { firstMs, p50Ms: sorted[Math.ceil(sorted.length * 0.5) - 1], p95Ms: sorted[Math.ceil(sorted.length * 0.95) - 1], samples };
}
