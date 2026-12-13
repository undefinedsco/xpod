import { usePodSparqlTestTemp } from '../helpers/podSparqlTemp';
import { describe, expect, it, vi } from 'vitest';
import { PodSparqlEngine } from '../../src/pod-sparql/PodSparqlEngine';

const url = 'https://pod.example/data.ttl';
const query = 'SELECT ?s ?name WHERE { ?s <https://schema.org/name> ?name }';
const turtle = '<#alice> <https://schema.org/name> "Alice"@en .';
const response = (body = turtle) => new Response(body, { headers: { 'Content-Type': 'text/turtle', 'Cache-Control': 'max-age=60' } });

describe('Pod document engine integration', () => {
  it('uses authenticated fetch, caches per identity and invalidates fragment URLs', async () => {
    const engine = new PodSparqlEngine();
    const fetch = vi.fn(async () => response());
    const context = { sources: [url], fetch };
    const rows = await (await engine.queryBindings(query, context)).toArray();
    expect([...rows[0]].map(([key, value]) => [key.value, value.value])).toEqual([
      ['s', `${url}#alice`], ['name', 'Alice'],
    ]);
    expect([...rows[0].values()][1]).toMatchObject({ language: 'en' });
    await engine.queryBindings(query, context);
    expect(fetch).toHaveBeenCalledTimes(1);
    await engine.invalidateHttpCache(`${url}#alice`);
    await engine.queryBindings(query, context);
    expect(fetch).toHaveBeenCalledTimes(2);
    const otherFetch = vi.fn(async () => response(''));
    expect(await (await engine.queryBindings(query, { ...context, fetch: otherFetch })).toArray()).toEqual([]);
    expect(otherFetch).toHaveBeenCalledTimes(1);
    await engine.invalidateHttpCache();
    await engine.queryBindings(query, context);
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it('revalidates cached RDF with ETag and observes another writers update', async () => {
    const fetch = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit): Promise<Response> => response());
    fetch.mockResolvedValueOnce(new Response(turtle, { headers: { 'content-type': 'text/turtle', etag: '"v1"', 'cache-control': 'no-cache' } }))
      .mockResolvedValueOnce(new Response(null, { status: 304 }))
      .mockResolvedValueOnce(new Response('<#alice> <https://schema.org/name> "Updated" .', { headers: { 'content-type': 'text/turtle', etag: '"v2"' } }));
    const engine = new PodSparqlEngine();
    const context = { sources: [url], fetch };
    await engine.queryBindings(query, context);
    expect(await (await engine.queryBindings(query, context)).toArray()).toHaveLength(1);
    expect(new Headers(fetch.mock.calls[1][1]?.headers).get('if-none-match')).toBe('"v1"');
    const updated = await (await engine.queryBindings(query, context)).toArray();
    expect([...updated[0].values()][1].value).toBe('Updated');
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it('does not assume freshness when the server provides no cache policy', async () => {
    const fetch = vi.fn().mockResolvedValueOnce(new Response(turtle, { headers: { 'content-type': 'text/turtle' } }))
      .mockResolvedValueOnce(new Response('', { headers: { 'content-type': 'text/turtle' } }));
    const engine = new PodSparqlEngine();
    const context = { sources: [url], fetch };
    expect(await (await engine.queryBindings(query, context)).toArray()).toHaveLength(1);
    expect(await (await engine.queryBindings(query, context)).toArray()).toEqual([]);
  });

  it('scopes blank nodes to documents and deduplicates repeated sources', async () => {
    const fetch = vi.fn(async () => response('_:a <https://schema.org/name> "A" .'));
    const engine = new PodSparqlEngine();
    const rows = await (await engine.queryBindings(query, { sources: [url, url, `${url}?second`], fetch })).toArray();
    expect(rows).toHaveLength(2);
    expect(new Set(rows.map((row) => [...row.values()][0].value)).size).toBe(2);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('fetches remote JSON-LD contexts through the authenticated fetch', async () => {
    const fetch = vi.fn(async (input: RequestInfo | URL) => String(input).endsWith('context.json')
      ? new Response(JSON.stringify({ '@context': { name: 'https://schema.org/name' } }), { headers: { 'Content-Type': 'application/ld+json' } })
      : new Response(JSON.stringify({ '@context': 'https://pod.example/context.json', '@id': '#alice', name: 'Alice' }), { headers: { 'Content-Type': 'application/ld+json' } }));
    const rows = await (await new PodSparqlEngine().queryBindings(query, { sources: [url], fetch })).toArray();
    expect(rows).toHaveLength(1);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('does not share one callers cancellation with another in-flight read', async () => {
    const engine = new PodSparqlEngine();
    const pending: Array<(response: Response) => void> = [];
    const fetch = vi.fn(async () => await new Promise<Response>((resolve) => pending.push(resolve)));
    const controller = new AbortController();
    const first = engine.queryBindings(query, { sources: [url], fetch, signal: controller.signal });
    const firstFailure = expect(first).rejects.toMatchObject({ name: 'AbortError' });
    const second = engine.queryBindings(query, { sources: [url], fetch });
    controller.abort();
    pending[0](response()); pending[1](response());
    await firstFailure;
    expect(await (await second).toArray()).toHaveLength(1);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('prevents an older in-flight read from repopulating an invalidated cache', async () => {
    const engine = new PodSparqlEngine();
    let finish!: (response: Response) => void;
    const fetch = vi.fn().mockImplementationOnce(() => new Promise<Response>(resolve => { finish = resolve; }))
      .mockImplementation(async () => response('<#new> <https://schema.org/name> "New" .'));
    const context = { sources: [url], fetch };
    const old = engine.queryBindings(query, context);
    await engine.invalidateHttpCache(url);
    const fresh = await engine.queryBindings(query, context);
    finish(response());
    await old;
    const cached = await (await engine.queryBindings(query, context)).toArray();
    expect([...cached[0].values()][1].value).toBe('New');
    expect(await fresh.toArray()).toHaveLength(1);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('pushes explicit endpoint queries down without source discovery', async () => {
    const fetch = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => new Response('{"boolean":true}', { headers: { 'Content-Type': 'application/sparql-results+json' } }));
    const engine = new PodSparqlEngine();
    expect(await engine.queryBoolean('ASK { ?s ?p ?o }', { sources: [{ type: 'sparql', value: url }], fetch })).toBe(true);
    expect(fetch.mock.calls[0]?.[1]).toMatchObject({ method: 'POST', body: 'ASK { ?s ?p ?o }' });
    await expect(engine.queryBindings('DELETE WHERE { ?s ?p ?o }', { sources: [url], fetch })).rejects.toThrow();
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});

usePodSparqlTestTemp();
