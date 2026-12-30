import { BufferedIterator } from 'asynciterator';
import { DataFactory } from 'n3';
import type {
  Quad,
  Quad_Graph,
  Quad_Object,
  Quad_Predicate,
  Quad_Subject,
  Source,
  Stream,
  Term,
  Variable,
} from '@rdfjs/types';
import { applyRdfAccessScope, type RdfAccessScope } from './RdfAccessScope';
import type {
  RdfBindingRow,
  RdfEngineLike,
  RdfQuery,
  RdfQueryPattern,
  RdfQueryResult,
  RdfQueryTermPattern,
} from './types';

const { quad, defaultGraph } = DataFactory;

export interface RdfEngineRdfJsSourceOptions {
  accessScope?: RdfAccessScope;
  signal?: AbortSignal;
  /**
   * Number of distinct predicate lookups on the same (subject, graph) before
   * prefetching all quads of that subject in one capped SPO query.
   * Default 2 avoids extra work on single-predicate hub lookups while collapsing
   * multi-predicate / multi-OPTIONAL bind-joins from O(N*P) queries to O(N).
   * Pass 1 when the SPARQL query is known to have multiple OPTIONAL clauses.
   */
  subjectPrefetchThreshold?: number;
}

const MAX_CACHED_SUBJECT_QUADS = 256;
const MAX_CACHED_SUBJECTS_PER_QUERY = 2048;

type SubjectCacheEntry =
  | { kind: 'complete'; quads: Quad[] }
  | { kind: 'oversized' };

export class RdfEngineRdfJsSource implements Source {
  private readonly subjectPrefetchThreshold: number;
  private readonly seenPredicatesBySubjectGraph = new Map<string, Set<string>>();
  private readonly subjectQuadsCache = new Map<string, Promise<SubjectCacheEntry>>();

  public constructor(
    private readonly rdfEngine: RdfEngineLike,
    private readonly options: RdfEngineRdfJsSourceOptions = {},
  ) {
    this.subjectPrefetchThreshold = Math.max(1, options.subjectPrefetchThreshold ?? 2);
  }

  public match(
    subject?: Term | null,
    predicate?: Term | null,
    object?: Term | null,
    graph?: Term | null,
  ): Stream {
    return new RdfEngineMatchIterator(this, {
      subject,
      predicate,
      object,
      graph,
    }, this.options);
  }

  public async countQuads(
    subject?: Term | null,
    predicate?: Term | null,
    object?: Term | null,
    graph?: Term | null,
  ): Promise<number> {
    assertNotAborted(this.options.signal);
    const terms: MatchTerms = { subject, predicate, object, graph };
    const cached = await this.tryResolveFromSubjectCache(terms);
    if (cached !== null) {
      assertNotAborted(this.options.signal);
      return cached.length;
    }
    return executeCount(this.rdfEngine, terms, this.options);
  }

  /** @internal */
  public async resolveMatch(terms: MatchTerms): Promise<Quad[]> {
    assertNotAborted(this.options.signal);
    const cached = await this.tryResolveFromSubjectCache(terms);
    if (cached !== null) {
      assertNotAborted(this.options.signal);
      return cached;
    }
    return executeMatch(this.rdfEngine, terms, this.options);
  }

  private async tryResolveFromSubjectCache(terms: MatchTerms): Promise<Quad[] | null> {
    if (!isCacheableBoundSubject(terms.subject)) {
      return null;
    }
    const cacheKey = subjectGraphCacheKey(terms.subject, terms.graph);
    const existing = this.subjectQuadsCache.get(cacheKey);
    if (existing) {
      const entry = await existing;
      return entry.kind === 'complete' ? filterQuads(entry.quads, terms) : null;
    }

    if (this.subjectQuadsCache.size >= MAX_CACHED_SUBJECTS_PER_QUERY) {
      return null;
    }

    // Track distinct bound predicates touched for this (subject, graph). Once
    // the threshold is reached (1 for multi-OPTIONAL queries, 2 by default),
    // fetch all quads of the subject once (capped at MAX_CACHED_SUBJECT_QUADS)
    // so subsequent predicate matches and countQuads hit memory with 0 DB calls.
    if (!isUnboundMatchTerm(terms.predicate)) {
      let seen = this.seenPredicatesBySubjectGraph.get(cacheKey);
      if (!seen) {
        seen = new Set<string>();
        this.seenPredicatesBySubjectGraph.set(cacheKey, seen);
      }
      seen.add(termIdentityKey(terms.predicate));
      if (seen.size < this.subjectPrefetchThreshold) {
        return null;
      }
    } else if (this.subjectPrefetchThreshold > 1) {
      // Unbound predicate lookup: let it execute directly and populate cache if small.
      return null;
    }

    const prefetchPromise = executeMatch(
      this.rdfEngine,
      { subject: terms.subject, predicate: null, object: null, graph: terms.graph },
      this.options,
      MAX_CACHED_SUBJECT_QUADS + 1,
    ).then<SubjectCacheEntry>((quads) => (
      quads.length > MAX_CACHED_SUBJECT_QUADS
        ? { kind: 'oversized' }
        : { kind: 'complete', quads }
    ));

    this.subjectQuadsCache.set(cacheKey, prefetchPromise);
    try {
      const entry = await prefetchPromise;
      return entry.kind === 'complete' ? filterQuads(entry.quads, terms) : null;
    } catch (error) {
      this.subjectQuadsCache.delete(cacheKey);
      throw error;
    }
  }
}

interface MatchTerms {
  subject?: Term | null;
  predicate?: Term | null;
  object?: Term | null;
  graph?: Term | null;
}

class RdfEngineMatchIterator extends BufferedIterator<Quad> {
  private started = false;
  private readonly abort: () => void;

  public constructor(
    private readonly source: RdfEngineRdfJsSource,
    private readonly terms: MatchTerms,
    private readonly options: RdfEngineRdfJsSourceOptions,
  ) {
    super({ autoStart: false });
    this.abort = (): void => this.destroy(createAbortError(options.signal));
    options.signal?.addEventListener('abort', this.abort, { once: true });
  }

  protected override _read(_count: number, done: () => void): void {
    if (this.started) {
      done();
      return;
    }
    this.started = true;

    this.source.resolveMatch(this.terms)
      .then((quads) => {
        for (const item of quads) {
          this._push(item);
        }
        this.close();
        done();
      })
      .catch((error: unknown) => {
        this.destroy(error instanceof Error ? error : new Error(String(error)));
        done();
      });
  }

  protected override _destroy(cause: Error | undefined, callback: (error?: Error) => void): void {
    this.options.signal?.removeEventListener('abort', this.abort);
    super._destroy(cause, callback);
  }
}

type RdfSlotName = 'subject' | 'predicate' | 'object' | 'graph';

const SLOT_NAMES: RdfSlotName[] = ['subject', 'predicate', 'object', 'graph'];

async function executeMatch(
  rdfEngine: RdfEngineLike,
  terms: MatchTerms,
  options: RdfEngineRdfJsSourceOptions,
  limit?: number,
): Promise<Quad[]> {
  // A graph term that names a container - or names nothing at all - is a *prefix*
  // the facts must fall under, not a graph the rows belong to. Reporting it back
  // would show the caller a graph that no triple is stored in (the container IRI,
  // or the default-graph marker); the row's own graph is the truthful answer and
  // is always under that prefix. See docs/rdf-graph-semantics.md.
  const graphIsScopedPrefix = isUnboundMatchTerm(terms.graph)
    || (terms.graph as Term).termType === 'DefaultGraph'
    || ((terms.graph as Term).termType === 'NamedNode' && (terms.graph as Term).value.endsWith('/'));
  const select = SLOT_NAMES.filter((slot) =>
    isUnboundMatchTerm(terms[slot]) || (slot === 'graph' && graphIsScopedPrefix));
  const result = await queryWithAbort(rdfEngine, applyRdfAccessScope({
    patterns: [matchPattern(terms)],
    select,
    ...(limit !== undefined ? { limit } : {}),
  }, options.accessScope), options.signal);
  assertNotAborted(options.signal);
  return result.bindings.map((row) => {
    assertNotAborted(options.signal);
    return quad(
      requireQuadSubject(isUnboundMatchTerm(terms.subject) ? requireBinding(row, 'subject') : terms.subject),
      requireQuadPredicate(isUnboundMatchTerm(terms.predicate) ? requireBinding(row, 'predicate') : terms.predicate),
      requireQuadObject(isUnboundMatchTerm(terms.object) ? requireBinding(row, 'object') : terms.object),
      requireQuadGraph(graphIsScopedPrefix ? (row.graph ?? defaultGraph()) : (terms.graph as Term)),
    );
  });
}

async function executeCount(
  rdfEngine: RdfEngineLike,
  terms: MatchTerms,
  options: RdfEngineRdfJsSourceOptions,
): Promise<number> {
  const countSlot = 'count';
  const result = await queryWithAbort(rdfEngine, applyRdfAccessScope({
    patterns: [matchPattern(terms)],
    select: [countSlot],
    aggregates: [{ type: 'count', as: countSlot }],
  }, options.accessScope), options.signal);
  const count = Number(result.bindings[0]?.[countSlot]?.value ?? result.count);
  if (!Number.isSafeInteger(count) || count < 0) {
    throw new Error('RDF/JS source count query returned an invalid count');
  }
  return count;
}

function matchPattern(terms: MatchTerms): RdfQueryPattern {
  return {
    subject: termPattern(terms.subject, 'subject'),
    predicate: termPattern(terms.predicate, 'predicate'),
    object: termPattern(terms.object, 'object'),
    graph: termPattern(terms.graph, 'graph'),
  };
}

function queryWithAbort(
  rdfEngine: RdfEngineLike,
  query: RdfQuery,
  signal?: AbortSignal,
): Promise<RdfQueryResult> {
  assertNotAborted(signal);
  if (!signal) {
    return Promise.resolve(rdfEngine.query(query));
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    const settle = (complete: () => void): void => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', onAbort);
      complete();
    };
    const onAbort = (): void => settle(() => reject(createAbortError(signal)));
    signal.addEventListener('abort', onAbort, { once: true });
    if (signal.aborted) {
      onAbort();
      return;
    }
    Promise.resolve()
      .then(() => {
        assertNotAborted(signal);
        return rdfEngine.query(query);
      })
      .then(
        (result) => settle(() => resolve(result)),
        (error: unknown) => settle(() => reject(error)),
      );
  });
}

function termPattern(term: Term | null | undefined, variable: RdfSlotName): RdfQueryTermPattern | undefined {
  if (isUnboundMatchTerm(term)) {
    return { variable };
  }
  return term;
}

function isUnboundMatchTerm(term: Term | null | undefined): term is undefined | null | Variable {
  return !term || term.termType === 'Variable';
}

function requireBinding(row: RdfBindingRow, slot: RdfSlotName): Term {
  const term = row[slot];
  if (!term) {
    throw new Error(`RDF/JS source query result is missing ${slot} binding`);
  }
  return term;
}

function requireQuadSubject(term: Term): Quad_Subject {
  if (term.termType === 'NamedNode' || term.termType === 'BlankNode') {
    return term;
  }
  throw new Error(`RDF/JS source query result has invalid subject term type ${term.termType}`);
}

function requireQuadPredicate(term: Term): Quad_Predicate {
  if (term.termType === 'NamedNode') {
    return term;
  }
  throw new Error(`RDF/JS source query result has invalid predicate term type ${term.termType}`);
}

function requireQuadObject(term: Term): Quad_Object {
  if (
    term.termType === 'NamedNode'
    || term.termType === 'BlankNode'
    || term.termType === 'Literal'
  ) {
    return term;
  }
  throw new Error(`RDF/JS source query result has invalid object term type ${term.termType}`);
}

function requireQuadGraph(term: Term): Quad_Graph {
  if (term.termType === 'DefaultGraph' || term.termType === 'NamedNode' || term.termType === 'BlankNode') {
    return term;
  }
  throw new Error(`RDF/JS source query result has invalid graph term type ${term.termType}`);
}

function assertNotAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw createAbortError(signal);
  }
}

function createAbortError(signal?: AbortSignal): Error {
  return signal?.reason instanceof Error
    ? signal.reason
    : new DOMException('RDF/JS source match aborted', 'AbortError');
}

function isCacheableBoundSubject(term: Term | null | undefined): term is Quad_Subject {
  return Boolean(term && (term.termType === 'NamedNode' || term.termType === 'BlankNode'));
}

function termIdentityKey(term: Term): string {
  if (term.termType === 'Literal') {
    return `L:${term.value}\0${term.language}\0${term.datatype.value}`;
  }
  return `${term.termType[0]}:${term.value}`;
}

function subjectGraphCacheKey(subject: Quad_Subject, graph: Term | null | undefined): string {
  const graphKey = isUnboundMatchTerm(graph) ? '*' : termIdentityKey(graph);
  return `${termIdentityKey(subject)}\u0001${graphKey}`;
}

function termsEqual(left: Term, right: Term): boolean {
  if (left.termType !== right.termType || left.value !== right.value) {
    return false;
  }
  if (left.termType === 'Literal' && right.termType === 'Literal') {
    return left.language === right.language && left.datatype.value === right.datatype.value;
  }
  return true;
}

function filterQuads(quads: readonly Quad[], terms: MatchTerms): Quad[] {
  const filterPredicate = !isUnboundMatchTerm(terms.predicate);
  const filterObject = !isUnboundMatchTerm(terms.object);
  if (!filterPredicate && !filterObject) {
    return [...quads];
  }
  return quads.filter((item) => (
    (!filterPredicate || termsEqual(item.predicate, terms.predicate as Term))
    && (!filterObject || termsEqual(item.object, terms.object as Term))
  ));
}
