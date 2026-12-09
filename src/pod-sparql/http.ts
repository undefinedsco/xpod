import { DataFactory } from 'n3';
import type { Term } from '@rdfjs/types';
import { RdfSparqlBindings } from '../storage/rdf/RdfSparqlBindings';
import type { PodHttpDocument, PodSparqlBinding, PodSparqlContext } from './types';

class HttpFailure extends Error {
  public constructor(public readonly status: number) { super(`Pod HTTP request failed (${status})`); }
}

function option(value: number | undefined, fallback: number, integer = false): number {
  const result = value ?? fallback;
  if (!Number.isFinite(result) || result < 0 || (integer && !Number.isInteger(result))) {
    throw new TypeError('HTTP timeout and retry options must be finite nonnegative numbers');
  }
  return result;
}

export async function readPodHttpDocument(
  url: string, context: PodSparqlContext, init: RequestInit = {},
): Promise<PodHttpDocument> {
  const timeout = option(context.httpTimeout, 30_000);
  const retries = option(context.httpRetryCount, 1, true);
  const delay = option(context.httpRetryDelay, 1_000);
  const external = [context.signal, init.signal].filter((signal): signal is AbortSignal => !!signal);
  const userSignal = external.length ? AbortSignal.any(external) : undefined;
  for (let attempt = 0; ; attempt += 1) {
    userSignal?.throwIfAborted();
    const controller = new AbortController();
    const signal = userSignal ? AbortSignal.any([userSignal, controller.signal]) : controller.signal;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;
    try {
      const aborted = new Promise<never>((_resolve, reject) => {
        onAbort = () => reject(signal.reason);
        signal.addEventListener('abort', onAbort, { once: true });
        if (timeout > 0) timer = setTimeout(() => controller.abort(new DOMException('Pod HTTP request timed out', 'TimeoutError')), timeout);
      });
      const request = (async () => {
        const response = await context.fetch(url, { ...init, signal });
        if (!response.ok && response.status !== 304) {
          try { await response.body?.cancel?.(); } catch { /* Preserve the HTTP failure. */ }
          throw new HttpFailure(response.status);
        }
        const text = await response.text();
        return { text, contentType: response.headers.get('content-type') ?? '', url: response.url || url,
          status: response.status, cacheControl: response.headers.get('cache-control') ?? '',
          etag: response.headers.get('etag') ?? undefined, lastModified: response.headers.get('last-modified') ?? undefined,
          age: Math.max(0, Number(response.headers.get('age')) || 0),
        };
      })();
      return await Promise.race([request, aborted]);
    } catch (error) {
      userSignal?.throwIfAborted();
      const retryable = error instanceof HttpFailure
        ? error.status === 408 || error.status === 429 || error.status >= 500
        : error instanceof TypeError || (error instanceof Error && error.name === 'TimeoutError');
      if (attempt >= retries || !retryable) throw error;
    } finally {
      if (timer) clearTimeout(timer);
      if (onAbort) signal.removeEventListener('abort', onAbort);
    }
    await new Promise<void>((resolve, reject) => {
      const abort = () => { clearTimeout(timer); reject(userSignal?.reason); };
      const timer = setTimeout(() => { userSignal?.removeEventListener('abort', abort); resolve(); }, delay);
      userSignal?.addEventListener('abort', abort, { once: true });
      if (userSignal?.aborted) abort();
    });
  }
}

export function parseSparqlJson(text: string, expected: 'SELECT' | 'ASK'): PodSparqlBinding[] | boolean {
  const result = JSON.parse(text);
  if (expected === 'ASK') {
    if (typeof result?.boolean !== 'boolean') throw new TypeError('Invalid SPARQL ASK result');
    return result.boolean;
  }
  if (!Array.isArray(result?.head?.vars) || !result.head.vars.every((name: unknown) => typeof name === 'string')
    || !Array.isArray(result?.results?.bindings)) throw new TypeError('Invalid SPARQL SELECT result');
  return result.results.bindings.map((row: unknown) => {
    if (!row || typeof row !== 'object' || Array.isArray(row)) throw new TypeError('Invalid SPARQL binding');
    return new RdfSparqlBindings(Object.entries(row).map(([name, raw]) => {
      const value = raw as Record<string, unknown>;
      if (!value || typeof value.value !== 'string') throw new TypeError('Invalid RDF term');
      let term: Term;
      if (value.type === 'uri') term = DataFactory.namedNode(value.value);
      else if (value.type === 'bnode') term = DataFactory.blankNode(value.value);
      else if (value.type === 'literal' || value.type === 'typed-literal') {
        const language = value['xml:lang'] ?? value.lang;
        if (language !== undefined && typeof language !== 'string') throw new TypeError('Invalid literal language');
        if (value.datatype !== undefined && typeof value.datatype !== 'string') throw new TypeError('Invalid literal datatype');
        term = DataFactory.literal(value.value, language as string || (value.datatype ? DataFactory.namedNode(value.datatype as string) : undefined));
      } else throw new TypeError('Unsupported RDF term type');
      return [DataFactory.variable(name), term];
    }));
  });
}
