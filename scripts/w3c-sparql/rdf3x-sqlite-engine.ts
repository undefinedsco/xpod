/**
 * W3C SPARQL 1.1 query-suite engine for the RDF-3X kernel over SQLite
 * (docs/rdf-engine-deployment-split.md, step E1).
 *
 * rdf-test-suite calls `parse` and `query`. Each query runs on a fresh in-memory
 * `SolidRdfEngine`: SPARQL is compiled by `RdfSparqlAdapter` into an `RdfQuery`
 * and executed by `SolidRdfEngine.query()`, the same path a Pod's SPARQL would take.
 *
 * Dataset mapping. The adapter applies Pod semantics: graph IRIs must start with the
 * base path, and with a base path that has no trailing slash the implicit default
 * graph is exactly that IRI. The base path is therefore the test's directory URL
 * without its trailing slash: the W3C default graph is stored under that IRI, and
 * the named graphs (files in the same directory) keep their own IRIs.
 */
import type * as RDF from '@rdfjs/types';
import { DataFactory } from 'n3';
import { Parser as SparqlParser } from 'sparqljs';
import { QueryResultBindings, QueryResultBoolean, QueryResultQuads, type IQueryEngine, type IQueryResult } from 'rdf-test-suite';
import { RdfSparqlAdapter } from '../../src/storage/rdf/RdfSparqlAdapter';
import { SolidRdfEngine } from '../../src/storage/rdf/SolidRdfEngine';

function basePathOf(options: Record<string, unknown>): string {
  const base = typeof options.baseIRI === 'string' ? options.baseIRI : 'urn:w3c:sparql11:';
  return base.slice(0, base.lastIndexOf('/'));
}

async function load(engine: SolidRdfEngine, data: RDF.Quad[], basePath: string): Promise<void> {
  const byGraph = new Map<string, RDF.Quad[]>();
  for (const quad of data) {
    const graph = quad.graph.termType === 'DefaultGraph' ? basePath : quad.graph.value;
    const mapped = DataFactory.quad(quad.subject as never, quad.predicate as never, quad.object as never, DataFactory.namedNode(graph));
    byGraph.set(graph, [...(byGraph.get(graph) ?? []), mapped]);
  }
  for (const [graph, quads] of byGraph) {
    engine.applyDelta([], quads as never, { source: { source: graph, workspace: 'w3c', localPath: `/w3c/${encodeURIComponent(graph)}`, contentType: 'text/turtle' } } as never);
  }
  await engine.refreshDerivedIndexes({ mode: 'full' } as never);
}

export const engine: IQueryEngine = {
  // Syntax tests exercise the parser (the unified front end), not the compiler's coverage.
  async parse(queryString: string, options: Record<string, unknown>): Promise<void> {
    new SparqlParser({ baseIRI: typeof options.baseIRI === 'string' ? options.baseIRI : undefined }).parse(queryString);
  },

  async query(data: RDF.Quad[], queryString: string, options: Record<string, unknown>): Promise<IQueryResult> {
    const basePath = basePathOf(options);
    const adapter = new RdfSparqlAdapter();
    const compiled = adapter.compile(queryString, basePath);
    const store = new SolidRdfEngine({ index: { path: ':memory:' }, autoOpen: true } as never);
    await store.open();
    try {
      await load(store, data, basePath);
      const result = await store.query(compiled.query);
      if (compiled.queryType === 'ASK') return new QueryResultBoolean(result.bindings.length > 0);
      if (compiled.queryType === 'CONSTRUCT' && compiled.constructTemplate) {
        return new QueryResultQuads(adapter.materializeConstruct(compiled.constructTemplate, result.bindings) as never);
      }
      if (compiled.queryType !== 'SELECT') throw new Error(`${compiled.queryType} results are not compared by this runner`);
      const rows = result.bindings.map(row => Object.fromEntries(
        Object.entries(row).map(([name, term]) => [`?${name.replace(/^\?/u, '')}`, term as RDF.Term])));
      return new QueryResultBindings(compiled.variables.map(name => `?${name.replace(/^\?/u, '')}`), rows, /ORDER\s+BY/iu.test(queryString));
    } finally {
      await store.close();
    }
  },
};

// rdf-test-suite requires the module and calls these exports directly.
export const parse = engine.parse.bind(engine);
export const query = engine.query.bind(engine);
