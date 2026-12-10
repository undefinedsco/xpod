import type { Term, Variable } from '@rdfjs/types';

export type PodSparqlBinding = Map<Variable, Term>;
export type PodSparqlFetch = typeof globalThis.fetch;
export type PodSparqlSource = string | { type: 'sparql'; value: string };

export interface PodSparqlContext {
  sources: PodSparqlSource[];
  fetch: PodSparqlFetch;
  httpTimeout?: number;
  httpRetryCount?: number;
  httpRetryDelay?: number;
  signal?: AbortSignal;
}

export interface PodHttpDocument {
  text: string;
  contentType: string;
  status: number;
  cacheControl: string;
  etag?: string;
  lastModified?: string;
  age: number;
  url: string;
}
