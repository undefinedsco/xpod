import { describe, expect, it } from 'vitest';
import { RdfSparqlAdapter } from '../../../src/storage/rdf/RdfSparqlAdapter';
import {
  DisabledSparqlFeatureError,
  UnsupportedSparqlQueryError,
  assertServerOwnedNativeSparqlQuery,
  sparqlCorrectionForCapability,
} from '../../../src/storage/rdf';

const BASE = 'https://pod.example/alice/';

describe('native SPARQL boundary', () => {
  it('accepts query-level VALUES after grouping without admitting unrelated projections', () => {
    const baseQuery = '{ ?s <urn:p> ?o } GROUP BY ?s VALUES ?v { 1 }';
    const grouped = `SELECT ?s ?v (STR(?v) AS ?label) ${baseQuery}`;
    expect(assertServerOwnedNativeSparqlQuery(grouped, BASE)).toBe(false);
    expect(assertServerOwnedNativeSparqlQuery(`SELECT * { { ${grouped} } }`, BASE)).toBe(false);
    expect(() => assertServerOwnedNativeSparqlQuery(
      `SELECT ?s (COUNT(*) AS ?v) ${baseQuery}`, BASE,
    )).toThrow(/reuses a variable/);
    expect(() => assertServerOwnedNativeSparqlQuery(`SELECT ?s ?v ?o ${baseQuery}`, BASE)).toThrow(/ungrouped/);
    expect(() => assertServerOwnedNativeSparqlQuery(
      `SELECT * { { ${grouped} } { SELECT ?n { ?x <urn:p> ?n } GROUP BY ?x } }`, BASE,
    )).toThrow(/ungrouped/);
    expect(() => assertServerOwnedNativeSparqlQuery(`
      SELECT ?s ?v FROM <https://remote.example/data.ttl>
      { ?s <urn:p> ?o } GROUP BY ?s VALUES ?v { 1 }
    `, BASE)).toThrow(DisabledSparqlFeatureError);
  });

  it('passes server-owned query shapes to QLever without compiling them in TypeScript', () => {
    expect(assertServerOwnedNativeSparqlQuery(`
      SELECT ?message WHERE {
        { SELECT ?message WHERE { ?message a <urn:Message> } }
        OPTIONAL { ?message <urn:content> ?content }
      }
      ORDER BY ?message
      LIMIT 10
    `, BASE)).toBe(false);
  });

  it('allows QLever extension SERVICE endpoints and identifies their use', () => {
    expect(assertServerOwnedNativeSparqlQuery(`
      SELECT * WHERE {
        SERVICE <https://qlever.cs.uni-freiburg.de/textSearch/> {
          ?text <https://qlever.cs.uni-freiburg.de/builtin-functions/contains-word> "pod"
        }
      }
    `, BASE)).toBe(true);
  });

  it('rejects external SERVICE federation', () => {
    expect(() => assertServerOwnedNativeSparqlQuery(`
      SELECT * WHERE { SERVICE <https://remote.example/sparql> { ?s ?p ?o } }
    `, BASE)).toThrow(DisabledSparqlFeatureError);
  });

  it('validates every SERVICE clause after a QLever extension SERVICE', () => {
    expect(() => assertServerOwnedNativeSparqlQuery(`
      SELECT * WHERE {
        SERVICE <https://qlever.cs.uni-freiburg.de/textSearch/> {
          ?text <https://qlever.cs.uni-freiburg.de/builtin-functions/contains-word> "pod"
        }
        SERVICE <https://remote.example/sparql> { ?s ?p ?o }
      }
    `, BASE)).toThrow(DisabledSparqlFeatureError);
  });

  it('rejects FROM and FROM NAMED graphs outside the Pod scope', () => {
    expect(() => assertServerOwnedNativeSparqlQuery(`
      SELECT * FROM <https://remote.example/data.ttl> WHERE { ?s ?p ?o }
    `, BASE)).toThrow(/outside the server-owned Pod scope/);
    expect(() => assertServerOwnedNativeSparqlQuery(`
      SELECT * FROM NAMED <https://remote.example/data.ttl> WHERE { GRAPH ?g { ?s ?p ?o } }
    `, BASE)).toThrow(/outside the server-owned Pod scope/);
  });

  it('uses the same dataset and external SERVICE rejection for embedded compilation', () => {
    const adapter = new RdfSparqlAdapter();
    const queries = [
      'SELECT * FROM <https://remote.example/data.ttl> WHERE { ?s ?p ?o }',
      'SELECT * WHERE { SERVICE <https://remote.example/sparql> { ?s ?p ?o } }',
    ];
    for (const query of queries) {
      expect(() => assertServerOwnedNativeSparqlQuery(query, BASE)).toThrow(DisabledSparqlFeatureError);
      expect(() => adapter.compile(query, BASE)).toThrow(DisabledSparqlFeatureError);
    }
    expect(() => adapter.compileUpdateDelta(
      'INSERT { ?s ?p ?o } WHERE { SERVICE <https://remote.example/sparql> { ?s ?p ?o } }',
      BASE,
    )).toThrow(DisabledSparqlFeatureError);
  });

  it('returns structured correction data for unsupported capabilities', () => {
    const error = new UnsupportedSparqlQueryError(
      'Native QLever prepared-update support is required',
      { capability: 'sparql.update.authority' },
    );
    expect(error).toMatchObject({
      code: 'rdf.sparql.unsupported_query_shape',
      capability: 'sparql.update.authority',
      correction: {
        primaryAction: 'use_write_api',
        target: 'pod_write_api',
      },
    });
    expect(sparqlCorrectionForCapability('sparql.federation.service')).toMatchObject({
      primaryAction: 'route_external_executor',
      target: 'trusted_client_or_federated_engine',
    });
  });
});
