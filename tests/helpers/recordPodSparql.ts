/** Temporary legacy-engine observation hook for the replacement acceptance run. */
import { createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { SPARQLQueryEngine } from '@undefineds.co/drizzle-solid';

export function recordPodSparql(engine: SPARQLQueryEngine, directory: string): SPARQLQueryEngine {
  const snapshots = new Map<string, {url: string; text: string; contentType: string}>();
  const save = async (record: unknown, failed = false) => {
    const target = failed ? path.join(directory, 'errors') : directory;
    const json = JSON.stringify(record, null, 2);
    await mkdir(target, { recursive: true });
    await writeFile(path.join(target, createHash('sha256').update(json).digest('hex') + '.json'), json);
  };
  const capture = async (query: string, context: Record<string, unknown>, ask: boolean) => {
    const responses: {url: string; status: number}[] = [];
    const original = (context.fetch ?? globalThis.fetch) as typeof fetch;
    const observedFetch: typeof fetch = async (input, init) => {
      const response = await original(input, init);
      const requestUrl = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      responses.push({ url: requestUrl, status: response.status });
      if ((!init?.method || init.method === 'GET') && response.ok) {
        const contentType = response.headers.get('content-type') ?? '';
        if (/turtle|ld\+json|n-triples|n-quads|trig/.test(contentType)) {
          const text = await response.text();
          const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
          snapshots.set(url, { url, text, contentType });
          // drizzle-solid's safeFetch.clone() returns a Promise and refetches;
          // read once and replay the same bytes instead of calling clone().
          const replay = new Response(text, { status: response.status, statusText: response.statusText, headers: new Headers(response.headers) });
          Object.defineProperty(replay, 'url', { value: response.url });
          return replay;
        }
      }
      return response;
    };
    let result;
    try {
      result = ask ? await engine.queryBoolean(query, { ...context, fetch: observedFetch })
        : await (await engine.queryBindings(query, { ...context, fetch: observedFetch })).toArray();
    } catch (error) {
      await save({ query, sources: context.sources, documents: [...snapshots.values()], responses,
        error: error instanceof Error ? { name: error.name, message: error.message } : { name: 'UnknownError' } }, true);
      throw error;
    }
    const rows = typeof result === 'boolean' ? result : result.map((binding: any) => {
      const row: Record<string, unknown> = {};
      binding.forEach((term: any, variable: any) => {
        row[variable.value ?? variable] = { termType: term.termType, value: term.value,
          ...(term.termType === 'Literal' ? { language: term.language, datatype: term.datatype.value } : {}) };
      });
      return row;
    });
    const record = { query, sources: context.sources, documents: [...snapshots.values()], result: rows };
    await save(record);
    return result;
  };
  return {
    queryBindings: async (query, context) => {
      const rows = await capture(query, context ?? {}, false);
      return { toArray: async () => rows as unknown[] };
    },
    queryBoolean: async (query, context) => await capture(query, context ?? {}, true) as boolean,
    invalidateHttpCache: async (url) => {
      if (url === undefined) snapshots.clear(); else snapshots.delete(url.split('#')[0]);
      await engine.invalidateHttpCache?.(url);
    },
  };
}
