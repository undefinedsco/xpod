import { ArrayIterator } from 'asynciterator';
import type { AsyncIterator } from 'asynciterator';
import { DataFactory, termToId } from 'n3';
import type { Quad, Term, Variable } from '@rdfjs/types';
import type { SparqlEngine, SparqlQueryOptions } from '../sparql/SubgraphQueryEngine';
import { applyRdfAccessScope, METADATA_GRAPH_PREFIX, rdfAccessGraphAllowed } from './RdfAccessScope';
import type { RdfAccessScope } from './RdfAccessScope';
import { RdfSparqlAdapter } from './RdfSparqlAdapter';
import { RdfSparqlBindings } from './RdfSparqlBindings';
import { DisabledSparqlFeatureError, NativeSparqlTimeoutError, UnsupportedSparqlQueryError } from './RdfSparqlBoundary';
import { serializeSparqlIri } from './RdfSparqlSerialization';
import { variable } from './RdfQueryExecutor';
import type { RdfBindingRow, RdfEngineLike } from './types';

type EmbeddedBindingsStream = ArrayIterator<RdfSparqlBindings> & {
  metadata(): Promise<{ variables: Variable[] }>;
};

export class EmbeddedRdfSparqlEngine implements SparqlEngine {
  private readonly adapter = new RdfSparqlAdapter();

  public constructor(private readonly rdfEngine: RdfEngineLike) {}

  public async queryBindings(
    sparql: string,
    basePath: string,
    accessScope?: RdfAccessScope,
    options?: SparqlQueryOptions,
  ): Promise<EmbeddedBindingsStream> {
    const { compiled, bindings } = await this.execute(sparql, ['SELECT'], basePath, accessScope, options);
    const variables = compiled.variables.map((name) => DataFactory.variable(name));
    const stream = new ArrayIterator(bindings.map((row) => new RdfSparqlBindings(
      variables.flatMap((term): [Variable, Term][] => row[term.value] ? [[term, row[term.value]]] : []),
    ))) as EmbeddedBindingsStream;
    stream.metadata = async () => ({ variables });
    return stream;
  }

  public async queryBoolean(sparql: string, basePath: string, accessScope?: RdfAccessScope, options?: SparqlQueryOptions): Promise<boolean> {
    const { bindings } = await this.execute(sparql, ['ASK'], basePath, accessScope, options);
    return bindings.length > 0;
  }

  public async queryQuads(sparql: string, basePath: string, accessScope?: RdfAccessScope, options?: SparqlQueryOptions): Promise<AsyncIterator<Quad>> {
    const { compiled, bindings } = await this.execute(sparql, ['CONSTRUCT', 'DESCRIBE'], basePath, accessScope, options);
    if (compiled.queryType === 'DESCRIBE') {
      return new ArrayIterator(await this.describe(compiled, bindings, this.scope(basePath, accessScope), options, compiled.describeGraph !== undefined && '$in' in compiled.describeGraph));
    }
    return new ArrayIterator(this.adapter.materializeConstruct(compiled.constructTemplate ?? [], bindings));
  }

  public async queryVoid(): Promise<void> {
    throw new UnsupportedSparqlQueryError('Use the Pod update authority to prepare and commit SPARQL UPDATE', {
      code: 'rdf.sparql.update_authority_required',
      capability: 'sparql.update.authority',
    });
  }

  public async constructGraph(graph: string, basePath: string, accessScope?: RdfAccessScope): Promise<AsyncIterator<Quad>> {
    if (!rdfAccessGraphAllowed(graph, this.scope(basePath, accessScope))) return new ArrayIterator<Quad>([]);
    return this.queryQuads(
      `CONSTRUCT { ?s ?p ?o } WHERE { GRAPH ${serializeSparqlIri(graph)} { ?s ?p ?o } }`,
      basePath,
      accessScope,
    );
  }

  public async listGraphs(basePath: string, accessScope?: RdfAccessScope): Promise<Set<string>> {
    const scope = this.scope(basePath, accessScope);
    const { bindings } = await this.rdfEngine.query(applyRdfAccessScope({
      patterns: [{ graph: variable('g') }],
      select: ['g'],
      distinct: true,
    }, scope));
    return new Set(bindings.flatMap(({ g }) => g?.termType === 'NamedNode' && rdfAccessGraphAllowed(g.value, scope) ? [g.value] : []));
  }

  public async queryMetadataBindings(
    sparql: string,
    basePath: string,
    accessScope?: RdfAccessScope,
    options?: SparqlQueryOptions,
  ): Promise<EmbeddedBindingsStream> {
    const metadataBase = METADATA_GRAPH_PREFIX + basePath;
    if (!accessScope?.basePath.startsWith(metadataBase)) {
      throw new DisabledSparqlFeatureError('Metadata reads require an explicit meta: access scope');
    }
    return this.queryBindings(sparql, metadataBase, accessScope, { ...options, defaultDataset: undefined });
  }

  public async listMetadataGraphs(basePath: string, accessScope?: RdfAccessScope): Promise<Set<string>> {
    const metadataBase = METADATA_GRAPH_PREFIX + basePath;
    if (!accessScope?.basePath.startsWith(metadataBase)) {
      throw new DisabledSparqlFeatureError('Metadata reads require an explicit meta: access scope');
    }
    return this.listGraphs(metadataBase, accessScope);
  }

  public async close(): Promise<void> {
    await this.rdfEngine.close();
  }

  private async describe(
    compiled: ReturnType<RdfSparqlAdapter['compile']>,
    bindings: RdfBindingRow[],
    scope: RdfAccessScope,
    options?: SparqlQueryOptions,
    scopedUnionWithPhysicalGraph = false,
  ): Promise<Quad[]> {
    const pending: Term[] = [];
    for (const target of compiled.describeTargets ?? []) {
      if ('variable' in target) {
        for (const binding of bindings) {
          const value = binding[target.variable];
          if (value) pending.push(value);
        }
      } else if ('termType' in target) {
        pending.push(target);
      }
    }
    const seen = new Set<string>();
    const quads = new Map<string, Quad>();
    for (let i = 0; i < pending.length; i += 1) {
      options?.signal?.throwIfAborted();
      const subject = pending[i];
      if (subject.termType !== 'NamedNode' && subject.termType !== 'BlankNode') continue;
      const id = termToId(subject as Parameters<typeof termToId>[0]);
      if (seen.has(id)) continue;
      seen.add(id);
      const { bindings: triples } = await this.rdfEngine.query(applyRdfAccessScope({
        patterns: [{ subject, predicate: variable('p'), object: variable('o'), graph: compiled.describeGraph }],
        select: ['p', 'o'],
      }, scope, { physicalDefaultGraph: options?.defaultDataset === 'physical', scopedUnionWithPhysicalGraph }));
      for (const { p, o } of triples) {
        if (p?.termType !== 'NamedNode' || (o?.termType !== 'NamedNode' && o?.termType !== 'BlankNode' && o?.termType !== 'Literal')) continue;
        const key = JSON.stringify([id, p.value, termToId(o as Parameters<typeof termToId>[0])]);
        quads.set(key, DataFactory.quad(subject, p, o));
        if (o.termType === 'BlankNode') pending.push(o);
      }
    }
    return [...quads.values()];
  }

  private scope(basePath: string, accessScope: RdfAccessScope | undefined): RdfAccessScope {
    if (!basePath || (accessScope && !containsScope(basePath, accessScope.basePath) && !containsScope(accessScope.basePath, basePath))) {
      throw new DisabledSparqlFeatureError('SPARQL read needs an access scope within the Pod');
    }
    const scopedBasePath = accessScope && containsScope(basePath, accessScope.basePath) ? accessScope.basePath : basePath;
    return { ...accessScope, basePath: scopedBasePath, mode: 'read' };
  }

  private async physicalAndNamedGraphs(scope: RdfAccessScope): Promise<string[] | undefined> {
    const physical = await this.rdfEngine.query(applyRdfAccessScope({
      patterns: [{ graph: DataFactory.defaultGraph() }],
      limit: 1,
    }, scope, { physicalDefaultGraph: true }));
    if (!physical.bindings.length) return undefined;
    return [...await this.listGraphs(scope.basePath, scope)];
  }

  private async execute(
    sparql: string,
    types: string[],
    basePath: string,
    accessScope?: RdfAccessScope,
    options?: SparqlQueryOptions,
  ): Promise<{ compiled: ReturnType<RdfSparqlAdapter['compile']>; bindings: RdfBindingRow[] }> {
    options?.signal?.throwIfAborted();
    const start = Date.now();
    const scope = this.scope(basePath, accessScope);
    const scopedUnionGraphs = options?.defaultDataset === 'scopedUnion'
      ? scope.allowedGraphUrls?.filter((url) => rdfAccessGraphAllowed(url, scope)) ?? await this.physicalAndNamedGraphs(scope)
      : undefined;
    const compiled = this.adapter.compile(sparql, basePath, { ...options, scopedUnionGraphs });
    if (!types.includes(compiled.queryType)) {
      throw new UnsupportedSparqlQueryError(`Expected ${types.join(' or ')}; received ${compiled.queryType}`);
    }
    const result = await this.rdfEngine.query(applyRdfAccessScope(compiled.query, scope, {
      physicalDefaultGraph: options?.defaultDataset === 'physical',
      scopedUnionWithPhysicalGraph: scopedUnionGraphs !== undefined,
    }));
    options?.signal?.throwIfAborted();
    if (options?.timeoutMs && options.timeoutMs > 0 && Date.now() - start >= options.timeoutMs) {
      throw new NativeSparqlTimeoutError(options.timeoutMs);
    }
    return { compiled, bindings: result.bindings };
  }
}

function containsScope(outer: string, inner: string): boolean {
  return outer === inner || (outer.endsWith('/') && inner.startsWith(outer));
}
