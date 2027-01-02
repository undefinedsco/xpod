import type { AsyncIterator } from 'asynciterator';
import { ArrayIterator } from 'asynciterator';
import type { Quad, Term, Variable } from '@rdfjs/types';
import { getLoggerFor } from 'global-logger-factory';
import { Parser as N3Parser } from 'n3';
import { DataFactory as RdfDataFactory } from 'rdf-data-factory';
import type {
  SparqlEngine,
  SparqlQueryOptions,
  SparqlVoidOptions,
} from '../sparql/SubgraphQueryEngine';
import type { RdfAccessScope } from './RdfAccessScope';
import { METADATA_GRAPH_PREFIX } from './RdfAccessScope';
import {
  assertServerOwnedNativeSparqlQuery,
  NativeSparqlExecutionError,
  NativeSparqlTimeoutError,
  UnsupportedSparqlQueryError,
} from './RdfSparqlBoundary';
import { serializeSparqlIri } from './RdfSparqlSerialization';
import { RdfSparqlBindings } from './RdfSparqlBindings';
import type {
  RdfEngineLike,
  RdfNativeSparqlAccessScope,
  RdfNativeSparqlResult,
} from './types';

type QleverBindingsStream = AsyncIterator<RdfSparqlBindings> & {
  metadata(): Promise<{ variables: Variable[] }>;
};

const rdfDataFactory = new RdfDataFactory();
const XPOD_RDF_STATUS_CANCELLED = 3;
const XPOD_RDF_STATUS_STALE_STATS = 5;
const XPOD_RDF_STATUS_BACKEND_ERROR = 100;
const CONCURRENT_TERM_RESOLUTION_RETRY_DELAYS_MS = [ 25, 75 ] as const;
const OVERALL_RESULT_TERM_RESOLUTION_ERROR_RE =
  /^(?:Native SPARQL engine failed:\s*)?failed to resolve QLever result terms\b/i;

/**
 * In an access scope every condition has to hold, and an empty list allows nothing.
 * The native engine allows a graph that is listed OR lies below the base path, and
 * takes an empty list for no condition. So a list is sent alone, cut down to the
 * base path, and where nothing is allowed the base path itself is denied.
 */
export function nativeAccessScope(scope: RdfAccessScope | undefined): RdfNativeSparqlAccessScope | undefined {
  if (!scope || (scope.allowedGraphUrls === undefined && scope.allowedSourceUrls?.length !== 0)) {
    return scope;
  }
  const { basePath, allowedGraphUrls, allowedSourceUrls, ...conditions } = scope;
  const graphs = allowedGraphUrls?.filter(graph => graph.startsWith(basePath)) ?? [];
  if (graphs.length === 0 || allowedSourceUrls?.length === 0) {
    return { ...conditions, basePath, deniedGraphPrefixes: [ basePath ] };
  }
  return { ...conditions, allowedGraphUrls: graphs, ...(allowedSourceUrls ? { allowedSourceUrls } : {}) };
}

function isRetryableConcurrentTermResolutionFailure(result: RdfNativeSparqlResult): boolean {
  if (result.status !== 'error') {
    return false;
  }
  if (result.queryStatus === XPOD_RDF_STATUS_STALE_STATS) {
    return true;
  }
  if (
    typeof result.error === 'string'
    && OVERALL_RESULT_TERM_RESOLUTION_ERROR_RE.test(result.error.trim())
    && (
      result.queryStatus === undefined
      || result.queryStatus === XPOD_RDF_STATUS_BACKEND_ERROR
    )
  ) {
    return true;
  }
  return false;
}

function formatNativeSparqlError(result: RdfNativeSparqlResult): string {
  const detail = result.error || 'QLever returned an error result';
  if (result.queryStatus === undefined || /\(status=\d+\)/i.test(detail)) {
    return detail;
  }
  return `${detail} (status=${result.queryStatus})`;
}

async function waitWithSignal(delayMs: number, signal?: AbortSignal): Promise<boolean> {
  if (signal?.aborted) {
    return false;
  }
  return new Promise<boolean>((resolve) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve(true);
    }, delayMs);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Thin CSS SparqlEngine adapter over the shared native QLever envelope.
 *
 * It performs product-boundary validation and result decoding only. It has no
 * alternate evaluator, planner, update compiler, or secondary execution path.
 */
export class QleverSparqlEngine implements SparqlEngine {
  private readonly logger = getLoggerFor(this);

  public constructor(private readonly rdfEngine: RdfEngineLike) {
    if (typeof rdfEngine.sparqlQuery !== 'function') {
      throw new Error('QleverSparqlEngine requires an RdfEngine with native SPARQL support');
    }
  }

  public async queryBindings(
    query: string,
    basePath: string,
    accessScope?: RdfAccessScope,
    options?: SparqlQueryOptions,
  ): Promise<QleverBindingsStream> {
    const result = await this.execute(
      query,
      basePath,
      'queryBindings',
      'application/sparql-results+json',
      accessScope,
      options,
    );
    const payload = parseSparqlJson(result);
    if (!payload.results) {
      throw new NativeSparqlExecutionError('QLever SELECT result does not contain bindings');
    }
    const variables = payload.head?.vars ?? inferVariableNames(payload.results.bindings ?? []);
    const rows = (payload.results.bindings ?? []).map((row) => toBindings(row, variables));
    const iterator = new ArrayIterator(rows) as unknown as QleverBindingsStream;
    iterator.metadata = async () => ({
      variables: variables.map((name) => rdfDataFactory.variable(name) as Variable),
    });
    return iterator;
  }

  /**
   * Explicit metadata facet read.
   *
   * The native runtime derives BOTH its graph prefix and its source URI prefix
   * from `basePath`. Metadata quads are written without a source attribution
   * (`SolidRdfDataAccessor.replaceMetadata` -> `rdfEngine.put` with no source),
   * so a `meta:` basePath would make the physical scan join `rdf_sources` and
   * drop every metadata row. A metadata-only query therefore runs with no
   * basePath (graph scope ALL) and a mandatory finite ACL scope whose
   * `basePath` is `meta:{base}`; the backend applies that allowed-graph-prefix
   * to every scan. Callers must supply the scope: this method throws rather
   * than fall back to an unscoped read.
   */
  public async queryMetadataBindings(
    query: string,
    basePath: string,
    accessScope?: RdfAccessScope,
    options?: SparqlQueryOptions,
  ): Promise<QleverBindingsStream> {
    const metadataBase = `${METADATA_GRAPH_PREFIX}${basePath}`;
    if (!accessScope?.basePath?.startsWith(metadataBase)) {
      throw new UnsupportedSparqlQueryError('Native metadata reads require a finite meta: access scope.');
    }
    return this.queryBindings(query, '', {
      ...accessScope,
      basePath: metadataBase,
      mode: 'read',
    }, { ...options, defaultDataset: 'physical' });
  }

  public async listMetadataGraphs(basePath: string, accessScope?: RdfAccessScope): Promise<Set<string>> {
    const metadataBase = `${METADATA_GRAPH_PREFIX}${basePath}`;
    if (!accessScope?.basePath?.startsWith(metadataBase)) {
      throw new UnsupportedSparqlQueryError('Native metadata reads require a finite meta: access scope.');
    }
    const stream = await this.queryBindings(
      'SELECT DISTINCT ?g WHERE { GRAPH ?g { ?s ?p ?o } }',
      '',
      { ...accessScope, basePath: metadataBase, mode: 'read' },
      { defaultDataset: 'physical' },
    );
    const graphs = new Set<string>();
    for await (const binding of stream) {
      const graph = binding.get('g');
      if (graph?.termType === 'NamedNode' && graph.value.startsWith(metadataBase)) {
        graphs.add(graph.value);
      }
    }
    return graphs;
  }

  public async queryBoolean(
    query: string,
    basePath: string,
    accessScope?: RdfAccessScope,
    options?: SparqlQueryOptions,
  ): Promise<boolean> {
    const result = await this.execute(
      query,
      basePath,
      'queryBoolean',
      'application/sparql-results+json',
      accessScope,
      options,
    );
    const payload = parseSparqlJson(result);
    if (typeof payload.boolean !== 'boolean') {
      throw new NativeSparqlExecutionError('QLever ASK result does not contain a boolean');
    }
    return payload.boolean;
  }

  public async queryQuads(
    query: string,
    basePath: string,
    accessScope?: RdfAccessScope,
    options?: SparqlQueryOptions,
  ): Promise<AsyncIterator<Quad>> {
    const result = await this.execute(
      query,
      basePath,
      'queryQuads',
      'application/n-triples',
      accessScope,
      options,
    );
    return new ArrayIterator(parseGraph(result));
  }

  public async queryVoid(
    _query: string,
    _basePath: string,
    _accessScope?: RdfAccessScope,
    _options?: SparqlVoidOptions,
  ): Promise<void> {
    throw new UnsupportedSparqlQueryError(
      'Direct SPARQL UPDATE execution is disabled; use the Pod update authority prepared-delta path',
      {
        code: 'rdf.sparql.update_authority_required',
        capability: 'sparql.update.authority',
        hint: 'Send the update through the Pod SPARQL HTTP endpoint so the authority can prepare and atomically commit source-file changes.',
      },
    );
  }

  public async constructGraph(
    graph: string,
    basePath: string,
    accessScope?: RdfAccessScope,
  ): Promise<AsyncIterator<Quad>> {
    return this.queryQuads(
      `CONSTRUCT { ?s ?p ?o } WHERE { GRAPH ${serializeSparqlIri(graph)} { ?s ?p ?o } }`,
      basePath,
      accessScope,
    );
  }

  public async listGraphs(
    basePath: string,
    accessScope?: RdfAccessScope,
  ): Promise<Set<string>> {
    const stream = await this.queryBindings(
      'SELECT DISTINCT ?g WHERE { GRAPH ?g { ?s ?p ?o } }',
      basePath,
      accessScope,
    );
    const graphs = new Set<string>();
    for await (const binding of stream) {
      const graph = binding.get('g');
      if (graph?.termType === 'NamedNode') {
        graphs.add(graph.value);
      }
    }
    return graphs;
  }

  public async close(): Promise<void> {
    await this.rdfEngine.close();
  }

  private async execute(
    query: string,
    basePath: string,
    operation: string,
    acceptMediaType: string,
    accessScope?: RdfAccessScope,
    options?: SparqlQueryOptions,
  ): Promise<RdfNativeSparqlResult> {
    assertServerOwnedNativeSparqlQuery(query, basePath);
    const nativeScope = nativeAccessScope(accessScope);
    const deadline = options?.timeoutMs !== undefined ? Date.now() + options.timeoutMs : undefined;
    let attempt = 0;

    while (true) {
      const remainingMs = deadline !== undefined ? Math.max(1, deadline - Date.now()) : undefined;
      const result = await this.rdfEngine.sparqlQuery!(query, {
        basePath,
        operation,
        acceptMediaType,
        ...(nativeScope ? { accessScope: nativeScope } : {}),
        ...(options?.sourceUri === undefined ? {} : { sourceUri: options.sourceUri }),
        ...(options?.vectorQuery === undefined ? {} : { vectorQuery: options.vectorQuery }),
        ...(options?.defaultDataset === undefined ? {} : { defaultDataset: options.defaultDataset }),
        ...(remainingMs === undefined ? {} : { timeoutMs: remainingMs }),
        ...(options?.signal ? { signal: options.signal } : {}),
      });
      if (result.status === 'ok') {
        return result;
      }
      if (result.status === 'unsupported') {
        throw new UnsupportedSparqlQueryError(
          result.error || 'QLever reported the SPARQL query as unsupported',
          { capability: 'sparql.qlever' },
        );
      }
      if (options?.timeoutMs !== undefined && result.queryStatus === XPOD_RDF_STATUS_CANCELLED) {
        throw new NativeSparqlTimeoutError(options.timeoutMs, result.error);
      }
      if (
        attempt < CONCURRENT_TERM_RESOLUTION_RETRY_DELAYS_MS.length
        && !options?.signal?.aborted
        && isRetryableConcurrentTermResolutionFailure(result)
      ) {
        const delayMs = CONCURRENT_TERM_RESOLUTION_RETRY_DELAYS_MS[attempt];
        if (deadline === undefined || deadline - Date.now() > delayMs) {
          attempt += 1;
          this.logger.warn(
            `Retrying native SPARQL ${operation} after transient term/snapshot race `
            + `(attempt ${attempt}/${CONCURRENT_TERM_RESOLUTION_RETRY_DELAYS_MS.length}, `
            + `status=${result.queryStatus ?? 'unknown'})`,
          );
          const completed = await waitWithSignal(delayMs, options?.signal);
          if (completed) {
            continue;
          }
        }
      }
      throw new NativeSparqlExecutionError(formatNativeSparqlError(result));
    }
  }
}

interface SparqlJsonPayload {
  head?: { vars?: string[] };
  boolean?: boolean;
  results?: { bindings?: Array<Record<string, unknown>> };
}

function parseSparqlJson(result: RdfNativeSparqlResult): SparqlJsonPayload {
  try {
    return JSON.parse(result.body) as SparqlJsonPayload;
  } catch (error) {
    throw new NativeSparqlExecutionError(
      `QLever returned invalid SPARQL JSON: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

function parseGraph(result: RdfNativeSparqlResult): Quad[] {
  const mediaType = result.mediaType.toLowerCase();
  try {
    return new N3Parser({
      format: mediaType.includes('n-quads')
        ? 'N-Quads'
        : mediaType.includes('turtle')
          ? 'Turtle'
          : 'N-Triples',
    }).parse(result.body) as unknown as Quad[];
  } catch (error) {
    throw new NativeSparqlExecutionError(
      `QLever returned an invalid graph result: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

function toBindings(row: Record<string, unknown>, variables: string[]): RdfSparqlBindings {
  const entries: [Variable, Term][] = [];
  for (const variable of variables) {
    const term = sparqlJsonTerm(row[variable]);
    if (term) {
      entries.push([ rdfDataFactory.variable(variable) as Variable, term ]);
    }
  }
  return new RdfSparqlBindings(entries);
}

function inferVariableNames(rows: Array<Record<string, unknown>>): string[] {
  const names = new Set<string>();
  for (const row of rows) {
    for (const name of Object.keys(row)) {
      names.add(name);
    }
  }
  return [ ...names ];
}

function sparqlJsonTerm(value: unknown): Term | undefined {
  if (!value || typeof value !== 'object') {
    return undefined;
  }
  const term = value as {
    type?: string;
    value?: string;
    datatype?: string;
    'xml:lang'?: string;
  };
  if (typeof term.value !== 'string') {
    return undefined;
  }
  if (term.type === 'uri') {
    return rdfDataFactory.namedNode(term.value);
  }
  if (term.type === 'bnode') {
    return rdfDataFactory.blankNode(term.value);
  }
  if (term.type === 'literal' || term.type === 'typed-literal') {
    if (term['xml:lang']) {
      return rdfDataFactory.literal(term.value, term['xml:lang']);
    }
    if (term.datatype) {
      return rdfDataFactory.literal(term.value, rdfDataFactory.namedNode(term.datatype));
    }
    return rdfDataFactory.literal(term.value);
  }
  return undefined;
}
