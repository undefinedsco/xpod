import { describe, expect, it, vi } from 'vitest';
import { DisabledSparqlFeatureError } from '../../../src/storage/rdf/RdfSparqlBoundary';
import { QleverSparqlEngine } from '../../../src/storage/rdf/QleverSparqlEngine';
import type {
  RdfEngineLike,
  RdfNativeSparqlQueryOptions,
  RdfNativeSparqlResult,
} from '../../../src/storage/rdf/types';

function engineReturning(result: RdfNativeSparqlResult): {
  engine: QleverSparqlEngine;
  sparqlQuery: any;
  close: any;
} {
  const sparqlQuery = vi.fn(async (_query: string, _options: RdfNativeSparqlQueryOptions) => result);
  const close = vi.fn();
  const rdfEngine = {
    sparqlQuery,
    close,
  } as unknown as RdfEngineLike;
  return { engine: new QleverSparqlEngine(rdfEngine), sparqlQuery, close };
}

describe('QleverSparqlEngine', () => {
  it('requires the native QLever seam', () => {
    expect(() => new QleverSparqlEngine({ close: vi.fn() } as unknown as RdfEngineLike))
      .toThrow('requires an RdfEngine with native SPARQL support');
  });

  it('decodes SELECT bindings and forwards scope, vector search, timeout, and abort', async () => {
    const { engine, sparqlQuery } = engineReturning({
      status: 'ok',
      mediaType: 'application/sparql-results+json',
      body: JSON.stringify({
        head: { vars: [ 's', 'label' ] },
        results: {
          bindings: [ {
            s: { type: 'uri', value: 'https://pod.example/a' },
            label: { type: 'literal', value: '你好', 'xml:lang': 'zh' },
          } ],
        },
      }),
    });
    const controller = new AbortController();
    const query = 'SELECT ?s ?label WHERE { ?s ?p ?label }';
    const vectorQuery: NonNullable<RdfNativeSparqlQueryOptions['vectorQuery']> = {
      embedding: [ 0.1, 0.2 ],
      metric: 'cosine',
      provider: 'fixture-provider',
      model: 'fixture-model',
      modelVersion: '1',
      inputKind: 'document',
      projectionPolicyVersion: '1',
      resourceVariable: 's',
      limit: 5,
    };
    const stream = await engine.queryBindings(query, 'https://pod.example/', {
      basePath: 'https://pod.example/',
      mode: 'read',
      allowedGraphUrls: [ 'https://pod.example/a.ttl' ],
    }, {
      sourceUri: 'https://pod.example/a.ttl',
      defaultDataset: 'exactSource',
      vectorQuery,
      timeoutMs: 500,
      signal: controller.signal,
    });
    const rows = [];
    for await (const row of stream) {
      rows.push(row);
    }

    expect((await stream.metadata()).variables.map((variable) => variable.value)).toEqual([ 's', 'label' ]);
    expect(rows[0].get('s')).toMatchObject({
      termType: 'NamedNode',
      value: 'https://pod.example/a',
    });
    expect(rows[0].get('label')).toMatchObject({
      termType: 'Literal',
      value: '你好',
      language: 'zh',
    });
    expect(sparqlQuery).toHaveBeenCalledWith(query, expect.objectContaining({
      operation: 'queryBindings',
      sourceUri: 'https://pod.example/a.ttl',
      defaultDataset: 'exactSource',
      vectorQuery,
      timeoutMs: 500,
      signal: controller.signal,
      accessScope: expect.objectContaining({
        allowedGraphUrls: [ 'https://pod.example/a.ttl' ],
      }),
    }));
  });

  it.each([
    [ 'a list, without the base path that would allow everything below it',
      { allowedGraphUrls: [ 'https://pod.example/a.ttl', 'https://other.example/b.ttl' ] }, { allowedGraphUrls: [ 'https://pod.example/a.ttl' ] } ],
    [ 'nothing for an empty list', { allowedGraphUrls: [] }, { basePath: 'https://pod.example/', deniedGraphPrefixes: [ 'https://pod.example/' ] } ],
    [ 'nothing for a list outside of the base path', { allowedGraphUrls: [ 'https://other.example/b.ttl' ] }, { basePath: 'https://pod.example/', deniedGraphPrefixes: [ 'https://pod.example/' ] } ],
    [ 'nothing for an empty list of sources', { allowedSourceUrls: [] }, { basePath: 'https://pod.example/', deniedGraphPrefixes: [ 'https://pod.example/' ] } ],
    [ 'the base path when nothing is listed', { deniedGraphUrls: [ 'https://pod.example/a.ttl' ] },
      { basePath: 'https://pod.example/', deniedGraphUrls: [ 'https://pod.example/a.ttl' ] } ],
  ])('sends %s', async (_name, conditions, sent) => {
    const { engine, sparqlQuery } = engineReturning({ status: 'ok', mediaType: 'application/sparql-results+json', body: '{"head":{},"boolean":false}' });
    await engine.queryBoolean('ASK { ?s ?p ?o }', 'https://pod.example/', { basePath: 'https://pod.example/', mode: 'read', ...conditions });
    expect(sparqlQuery.mock.calls[0][1].accessScope).toEqual({ mode: 'read', ...sent });
  });

  it('decodes ASK and graph results', async () => {
    const ask = engineReturning({
      status: 'ok',
      mediaType: 'application/sparql-results+json',
      body: '{"boolean":true}',
    });
    await expect(ask.engine.queryBoolean('ASK {}', 'https://pod.example/')).resolves.toBe(true);

    const graph = engineReturning({
      status: 'ok',
      mediaType: 'application/n-triples',
      body: '<https://pod.example/s> <https://pod.example/p> "value" .\n',
    });
    const stream = await graph.engine.queryQuads('CONSTRUCT { ?s ?p ?o } WHERE { ?s ?p ?o }', 'https://pod.example/');
    const rows = [];
    for await (const quad of stream) {
      rows.push(quad);
    }
    expect(rows).toHaveLength(1);
    expect(rows[0].graph.termType).toBe('DefaultGraph');
    expect(graph.sparqlQuery).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({
      operation: 'queryQuads',
      acceptMediaType: 'application/n-triples',
    }));
  });

  it('uses QLever for graph listing and graph construction', async () => {
    const { engine, sparqlQuery } = engineReturning({
      status: 'ok',
      mediaType: 'application/sparql-results+json',
      body: JSON.stringify({
        head: { vars: [ 'g' ] },
        results: { bindings: [ { g: { type: 'uri', value: 'https://pod.example/a.ttl' } } ] },
      }),
    });
    await expect(engine.listGraphs('https://pod.example/')).resolves.toEqual(new Set([ 'https://pod.example/a.ttl' ]));
    expect(sparqlQuery).toHaveBeenCalledWith(expect.stringContaining('SELECT DISTINCT ?g'), expect.any(Object));
  });

  it('requires the authority path for every direct update', async () => {
    const { engine, sparqlQuery } = engineReturning({
      status: 'ok',
      mediaType: 'application/json',
      body: '{}',
    });
    await expect(engine.queryVoid('INSERT DATA {}', 'https://pod.example/')).rejects.toMatchObject({
      code: 'rdf.sparql.update_authority_required',
    });
    expect(sparqlQuery).not.toHaveBeenCalled();
  });

  it('fails closed on unsupported, error, timeout, and invalid result shapes', async () => {
    await expect(engineReturning({
      status: 'unsupported',
      mediaType: 'application/json',
      body: '',
      error: 'shape unavailable',
    }).engine.queryBoolean('ASK {}', 'https://pod.example/')).rejects.toMatchObject({
      name: 'UnsupportedSparqlQueryError',
    });

    await expect(engineReturning({
      status: 'error',
      mediaType: 'application/json',
      body: '',
      error: 'cancelled',
      queryStatus: 3,
    }).engine.queryBoolean('ASK {}', 'https://pod.example/', undefined, { timeoutMs: 10 }))
      .rejects.toMatchObject({ name: 'NativeSparqlTimeoutError' });

    await expect(engineReturning({
      status: 'ok',
      mediaType: 'application/sparql-results+json',
      body: '{}',
    }).engine.queryBoolean('ASK {}', 'https://pod.example/'))
      .rejects.toMatchObject({ name: 'NativeSparqlExecutionError' });
  });

  it('blocks external SERVICE before invoking QLever and closes the backing engine', async () => {
    const { engine, sparqlQuery, close } = engineReturning({
      status: 'ok',
      mediaType: 'application/sparql-results+json',
      body: '{"boolean":true}',
    });
    await expect(engine.queryBoolean(`ASK { SERVICE <https://external.example/sparql> { ?s ?p ?o } }`, 'https://pod.example/'))
      .rejects.toBeInstanceOf(DisabledSparqlFeatureError);
    expect(sparqlQuery).not.toHaveBeenCalled();
    await engine.close();
    expect(close).toHaveBeenCalledOnce();
  });

  it('retries concurrent reads hitting STALE_STATS or overall resolveTerms race until fresh snapshot succeeds', async () => {
    const attempts = new Map<string, number>();
    const okResult = (id: string): RdfNativeSparqlResult => ({
      status: 'ok',
      mediaType: 'application/sparql-results+json',
      body: JSON.stringify({
        head: { vars: [ 's' ] },
        results: { bindings: [ { s: { type: 'uri', value: `https://pod.example/thread/${id}` } } ] },
      }),
    });

    const sparqlQuery = vi.fn(async (query: string) => {
      const seen = (attempts.get(query) ?? 0) + 1;
      attempts.set(query, seen);
      const id = /#task_offer_(\d+)/.exec(query)?.[1] ?? '0';
      if (seen === 1) {
        const mod = Number(id) % 3;
        if (mod === 0) {
          return {
            status: 'error' as const,
            mediaType: 'application/json',
            body: '',
            queryStatus: 5,
            error: 'failed to resolve QLever result terms',
          };
        }
        if (mod === 1) {
          return {
            status: 'error' as const,
            mediaType: 'application/json',
            body: '',
            queryStatus: 100,
            error: 'failed to resolve QLever result terms (status=100)',
          };
        }
        return {
          status: 'error' as const,
          mediaType: 'application/json',
          body: '',
          error: 'failed to resolve QLever result terms',
        };
      }
      return okResult(id);
    });

    const engine = new QleverSparqlEngine({ sparqlQuery, close: vi.fn() } as unknown as RdfEngineLike);
    const ids = Array.from({ length: 8 }, (_, index) => String(index));
    const results = await Promise.all(ids.map(async (id) => {
      const stream = await engine.queryBindings(
        `SELECT ?s WHERE { ?s <http://rdfs.org/sioc/ns#has_parent> <https://pod.example/task/index.ttl#task_offer_${id}> }`,
        'https://pod.example/',
      );
      const values: string[] = [];
      for await (const row of stream) {
        values.push(row.get('s')?.value ?? '');
      }
      return values;
    }));

    expect(results).toEqual(ids.map((id) => [ `https://pod.example/thread/${id}` ]));
    expect(sparqlQuery).toHaveBeenCalledTimes(16);
  });

  it('retries STALE_STATS regardless of error text and bounds persistent races to 2 retries', async () => {
    const sparqlQuery = vi.fn(async (): Promise<RdfNativeSparqlResult> => ({
      status: 'error',
      mediaType: 'application/json',
      body: '',
      queryStatus: 5,
      error: 'snapshot invalidated during scan',
    }));
    const engine = new QleverSparqlEngine({ sparqlQuery, close: vi.fn() } as unknown as RdfEngineLike);

    await expect(engine.queryBoolean('ASK { ?s ?p ?o }', 'https://pod.example/'))
      .rejects.toThrow('Native SPARQL engine failed: snapshot invalidated during scan (status=5)');
    expect(sparqlQuery).toHaveBeenCalledTimes(3);

    const single = engineReturning({
      status: 'ok',
      mediaType: 'application/sparql-results+json',
      body: '{"boolean":true}',
    });
    await expect(single.engine.queryBoolean('ASK { ?s ?p ?o }', 'https://pod.example/')).resolves.toBe(true);
    expect(single.sparqlQuery).toHaveBeenCalledTimes(1);
  });

  it('does not retry missing term rows, non-transient statuses, cancelled queries, or aborted signals', async () => {
    const nonRetryable: RdfNativeSparqlResult[] = [
      {
        status: 'error',
        mediaType: 'application/json',
        body: '',
        queryStatus: 100,
        error: 'failed to resolve one or more QLever result terms',
      },
      {
        status: 'error',
        mediaType: 'application/json',
        body: '',
        queryStatus: 1,
        error: 'failed to resolve QLever result terms',
      },
      {
        status: 'error',
        mediaType: 'application/json',
        body: '',
        queryStatus: 2,
        error: 'failed to resolve QLever result terms',
      },
      {
        status: 'error',
        mediaType: 'application/json',
        body: '',
        queryStatus: 3,
        error: 'failed to resolve QLever result terms',
      },
      {
        status: 'error',
        mediaType: 'application/json',
        body: '',
        queryStatus: 4,
        error: 'failed to resolve QLever result terms',
      },
    ];

    for (const failure of nonRetryable) {
      const { engine, sparqlQuery } = engineReturning(failure);
      await expect(engine.queryBoolean('ASK { ?s ?p ?o }', 'https://pod.example/'))
        .rejects.toMatchObject({ name: 'NativeSparqlExecutionError' });
      expect(sparqlQuery).toHaveBeenCalledTimes(1);
    }

    const controller = new AbortController();
    controller.abort();
    const aborted = engineReturning({
      status: 'error',
      mediaType: 'application/json',
      body: '',
      queryStatus: 5,
      error: 'failed to resolve QLever result terms',
    });
    await expect(
      aborted.engine.queryBoolean('ASK { ?s ?p ?o }', 'https://pod.example/', undefined, { signal: controller.signal }),
    ).rejects.toMatchObject({ name: 'NativeSparqlExecutionError' });
    expect(aborted.sparqlQuery).toHaveBeenCalledTimes(1);
  });

  it('respects remaining timeout budget and stops retry backoff promptly on abort', async () => {
    const tightBudget = engineReturning({
      status: 'error',
      mediaType: 'application/json',
      body: '',
      queryStatus: 5,
      error: 'failed to resolve QLever result terms',
    });
    await expect(
      tightBudget.engine.queryBoolean('ASK { ?s ?p ?o }', 'https://pod.example/', undefined, { timeoutMs: 20 }),
    ).rejects.toMatchObject({ name: 'NativeSparqlExecutionError' });
    expect(tightBudget.sparqlQuery).toHaveBeenCalledTimes(1);

    const shrinking = vi.fn<
      [string, RdfNativeSparqlQueryOptions],
      Promise<RdfNativeSparqlResult>
    >(async (_query, _options) => {
      if (shrinking.mock.calls.length === 1) {
        return {
          status: 'error',
          mediaType: 'application/json',
          body: '',
          queryStatus: 5,
          error: 'failed to resolve QLever result terms',
        };
      }
      return {
        status: 'ok',
        mediaType: 'application/sparql-results+json',
        body: '{"boolean":true}',
      };
    });
    const budgetEngine = new QleverSparqlEngine({ sparqlQuery: shrinking, close: vi.fn() } as unknown as RdfEngineLike);
    await expect(
      budgetEngine.queryBoolean('ASK { ?s ?p ?o }', 'https://pod.example/', undefined, { timeoutMs: 500 }),
    ).resolves.toBe(true);
    expect(shrinking).toHaveBeenCalledTimes(2);
    expect(shrinking.mock.calls[1][1].timeoutMs).toBeLessThan(500);
    expect(shrinking.mock.calls[1][1].timeoutMs).toBeGreaterThan(0);

    const abortMidSleep = new AbortController();
    const aborting = vi.fn(async (): Promise<RdfNativeSparqlResult> => {
      setTimeout(() => abortMidSleep.abort(), 5);
      return {
        status: 'error',
        mediaType: 'application/json',
        body: '',
        queryStatus: 5,
        error: 'failed to resolve QLever result terms',
      };
    });
    const abortEngine = new QleverSparqlEngine({ sparqlQuery: aborting, close: vi.fn() } as unknown as RdfEngineLike);
    await expect(
      abortEngine.queryBoolean('ASK { ?s ?p ?o }', 'https://pod.example/', undefined, { signal: abortMidSleep.signal }),
    ).rejects.toMatchObject({ name: 'NativeSparqlExecutionError' });
    expect(aborting).toHaveBeenCalledTimes(1);
  });
});
