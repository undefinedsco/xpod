import { createHash } from 'node:crypto';
import type { Quad, Term } from '@rdfjs/types';
import { DataFactory, Parser as RdfParser } from 'n3';
import { Parser as SparqlParser } from 'sparqljs';
import jsonld from 'jsonld';
import { evaluatePodDocuments } from './evaluate';
import { parseSparqlJson, readPodHttpDocument } from './http';
import type { PodHttpDocument, PodSparqlBinding, PodSparqlContext, PodSparqlFetch, PodSparqlSource } from './types';

interface ParsedDocument {
  quads: Quad[];
  etag?: string;
  lastModified?: string;
  cacheControl: string;
  freshUntil: number;
  storable: boolean;
}

interface CachedDocument {
  epoch: number;
  revision: number;
  pending: Promise<ParsedDocument>;
  ready: boolean;
}

/**
 * Independently bundleable client entry. Its document evaluator shares the
 * existing SQLite SPARQL implementation without importing the server barrels.
 */
export class PodSparqlEngine {
  private readonly documents = new WeakMap<PodSparqlFetch, Map<string, CachedDocument>>();
  private readonly revisions = new Map<string, number>();
  private epoch = 0;

  public async queryBindings(query: string, context: Record<string, unknown>): Promise<{
    toArray(): Promise<PodSparqlBinding[]>;
  }> {
    const rows = await this.execute(query, context, 'SELECT');
    if (!Array.isArray(rows)) throw new TypeError('Expected SELECT bindings');
    return { toArray: async () => rows };
  }

  public async queryBoolean(query: string, context: Record<string, unknown>): Promise<boolean> {
    const result = await this.execute(query, context, 'ASK');
    if (typeof result !== 'boolean') throw new TypeError('Expected ASK boolean');
    return result;
  }

  public async invalidateHttpCache(url?: string): Promise<void> {
    if (url === undefined) {
      this.epoch += 1;
      this.revisions.clear();
    } else {
      const key = documentUrl(url);
      this.revisions.set(key, (this.revisions.get(key) ?? 0) + 1);
    }
  }

  private async execute(
    query: string,
    rawContext: Record<string, unknown>,
    expected: 'SELECT' | 'ASK',
  ): Promise<PodSparqlBinding[] | boolean> {
    const context = queryContext(rawContext);
    context.signal?.throwIfAborted();
    const parsed = new SparqlParser().parse(query);
    if (parsed.type !== 'query' || parsed.queryType !== expected) {
      throw new TypeError(`Pod client engine requires a ${expected} query`);
    }
    const endpoints = context.sources.filter((source) => typeof source !== 'string');
    if (endpoints.length) {
      if (context.sources.length !== 1) {
        throw new TypeError('Federated or mixed SPARQL endpoint sources are not supported');
      }
      const response = await readPodHttpDocument(endpoints[0].value, context, {
        method: 'POST',
        headers: {
          Accept: 'application/sparql-results+json',
          'Content-Type': 'application/sparql-query',
        },
        body: query,
      });
      return parseSparqlJson(response.text, expected);
    }

    const urls = [...new Set((context.sources as string[]).map(documentUrl))];
    const documents = await Promise.all(urls.map((url) => this.loadDocument(url, context)));
    context.signal?.throwIfAborted();
    return evaluatePodDocuments(query, documents, expected, context.signal);
  }

  private async loadDocument(url: string, context: PodSparqlContext): Promise<Quad[]> {
    let cache = this.documents.get(context.fetch);
    if (!cache) {
      cache = new Map();
      this.documents.set(context.fetch, cache);
    }
    const revision = this.revisions.get(url) ?? 0;
    const current = cache.get(url);
    const previous = current?.ready && current.epoch === this.epoch && current.revision === revision
      ? await current.pending : undefined;
    if (previous && previous.freshUntil > Date.now()) return previous.quads;

    const entry: CachedDocument = {
      epoch: this.epoch,
      revision,
      pending: this.fetchDocument(url, context, previous),
      ready: false,
    };
    cache.set(url, entry);
    // A rejected request is not a cached absence. An old request must never
    // remove a newer request installed after invalidation.
    void entry.pending.then((document) => {
      entry.ready = document.storable;
      if (!document.storable && cache?.get(url) === entry) cache.delete(url);
    }, () => {
      if (cache?.get(url) === entry) cache.delete(url);
    });
    return (await entry.pending).quads;
  }

  private async fetchDocument(url: string, context: PodSparqlContext, previous?: ParsedDocument): Promise<ParsedDocument> {
    const document = await readPodHttpDocument(url, context, {
      headers: { Accept: 'text/turtle, application/ld+json;q=0.9, application/n-triples;q=0.8',
        ...(previous?.etag ? { 'If-None-Match': previous.etag } : previous?.lastModified ? { 'If-Modified-Since': previous.lastModified } : {}),
      },
    });
    if (document.status === 304) {
      if (!previous) throw new TypeError('Pod returned 304 without a cached representation');
      return { ...previous, ...cachePolicy(document, previous) };
    }
    const mediaType = document.contentType.split(';')[0].trim().toLowerCase();
    const baseIRI = document.url || url;
    let quads: Quad[];
    if (mediaType === 'application/ld+json' || mediaType === 'application/json') {
      const nquads = await jsonld.toRDF(JSON.parse(document.text), {
        base: baseIRI,
        format: 'application/n-quads',
        documentLoader: async (contextUrl: string) => {
          const remote = await readPodHttpDocument(contextUrl, context, {
            headers: { Accept: 'application/ld+json, application/json;q=0.9' },
          });
          return { documentUrl: remote.url || contextUrl, document: JSON.parse(remote.text) };
        },
      });
      quads = new RdfParser({ format: 'N-Quads', baseIRI }).parse(nquads as string);
    } else {
      const formats: Record<string, string> = {
        'text/turtle': 'Turtle',
        'application/n-triples': 'N-Triples',
        'application/n-quads': 'N-Quads',
        'application/trig': 'TriG',
        'text/n3': 'N3',
      };
      const format = formats[mediaType];
      if (!format) throw new TypeError(`Unsupported Pod RDF media type: ${mediaType || '(missing)'}`);
      quads = new RdfParser({ format, baseIRI }).parse(document.text);
    }
    context.signal?.throwIfAborted();
    const prefix = `doc${createHash('sha256').update(url).digest('hex')}_`;
    const scope = (term: Term): Term => term.termType === 'BlankNode'
      ? DataFactory.blankNode(prefix + term.value)
      : term;
    const scoped = quads.map((quad) => DataFactory.quad(
      scope(quad.subject) as Quad['subject'],
      quad.predicate,
      scope(quad.object) as Quad['object'],
      scope(quad.graph) as Quad['graph'],
    ));
    return { quads: scoped, ...cachePolicy(document) };
  }
}

function documentUrl(value: string): string {
  const url = new URL(value);
  if (!['http:', 'https:'].includes(url.protocol)) throw new TypeError('Pod sources must be HTTP(S) URLs');
  url.hash = '';
  return url.href;
}

function queryContext(raw: Record<string, unknown>): PodSparqlContext {
  if (!Array.isArray(raw.sources) || !raw.sources.length) throw new TypeError('Pod queries require explicit sources');
  const sources: PodSparqlSource[] = raw.sources.map((source: unknown) => {
    if (typeof source === 'string') return documentUrl(source);
    if (source && typeof source === 'object' && 'type' in source && source.type === 'sparql'
      && 'value' in source && typeof source.value === 'string') {
      return { type: 'sparql', value: documentUrl(source.value) };
    }
    throw new TypeError('Only RDF document URLs and explicit SPARQL endpoint sources are supported');
  });
  const fetch = raw.fetch ?? globalThis.fetch;
  if (typeof fetch !== 'function') throw new TypeError('Pod queries require a fetch function');
  return { ...raw, sources, fetch } as PodSparqlContext;
}

function cachePolicy(document: PodHttpDocument, previous?: ParsedDocument): Omit<ParsedDocument, 'quads'> {
  const cacheControl = document.cacheControl || (document.status === 304 ? previous?.cacheControl ?? '' : '');
  const storable = !/(?:^|,)\s*no-store\b/i.test(cacheControl);
  const maxAge = cacheControl.match(/(?:^|,)\s*max-age\s*=\s*"?(\d+)/i);
  const freshness = storable && !/(?:^|,)\s*no-cache\b/i.test(cacheControl) && maxAge
    ? Math.max(0, Number(maxAge[1]) - document.age) * 1000 : 0;
  return { storable, cacheControl, freshUntil: Date.now() + freshness,
    etag: document.etag ?? (document.status === 304 ? previous?.etag : undefined),
    lastModified: document.lastModified ?? (document.status === 304 ? previous?.lastModified : undefined) };
}
