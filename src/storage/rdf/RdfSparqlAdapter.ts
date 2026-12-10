import { DataFactory, termToId } from 'n3';
import { Wildcard } from 'sparqljs';
import type {
  AggregateExpression,
  BindPattern,
  BgpPattern,
  ConstructQuery,
  DescribeQuery,
  Expression,
  FilterPattern,
  FunctionCallExpression,
  GraphPattern,
  GraphQuads,
  Grouping,
  IriTerm,
  LiteralTerm,
  MinusPattern,
  OperationExpression,
  Ordering,
  Pattern,
  PropertyPath,
  SelectQuery,
  SparqlQuery,
  Term as SparqlTerm,
  Triple,
  Update,
  ValuePatternRow,
  ValuesPattern,
  Variable,
  VariableExpression,
  VariableTerm,
} from 'sparqljs';
import type { NamedNode, Quad, Term } from '@rdfjs/types';
import type {
  RdfBindExpression,
  RdfQuery,
  RdfNativeSparqlQueryOptions,
  RdfNativeSparqlVectorQueryOptions,
  RdfBindingRow,
  RdfConstructTemplate,
  RdfQueryFilter,
  RdfQueryFilterOperator,
  RdfQueryFilterValue,
  RdfQueryAggregate,
  RdfQueryBind,
  RdfQueryPattern,
  RdfPropertyPath,
  RdfQueryTermPattern,
  RdfUnionQueryGroup,
  RdfValuesBindingSource,
  RdfUnionQueryBranch,
  RdfMinusQueryGroup,
  RdfExistsQueryGroup,
  RdfOptionalQueryGroup,
} from './types';
import { variable as rdfVar } from './RdfQueryExecutor';
import { hasRdfScalarArity, isRdfScalarFunction } from './RdfTermSemantics';
import { ACTIVE_GRAPH, GRAPH_CATALOG_VARIABLE } from './RdfGraphGroup';
import { analyzeServerOwnedSparql, parseServerOwnedSparql, DisabledSparqlFeatureError, UnsupportedSparqlQueryError, isQleverContainsWord } from './RdfSparqlBoundary';

export { DisabledSparqlFeatureError, UnsupportedSparqlQueryError, sparqlCorrectionForCapability } from './RdfSparqlBoundary';
export type { SparqlCorrection, SparqlCorrectionAction, SparqlCorrectionTarget, UnsupportedSparqlQueryErrorOptions } from './RdfSparqlBoundary';

const PATH_JOIN_VARIABLE_PREFIX = '__rdf_path';
const XPATH_FUNCTION_NS = 'http://www.w3.org/2005/xpath-functions#';
function parseEmbeddedSparql(query: string | SparqlQuery, basePath: string): SparqlQuery {
  const { parsed, usesQleverExtensionService } = analyzeServerOwnedSparql(query, basePath);
  if (usesQleverExtensionService) {
    throw new DisabledSparqlFeatureError('SPARQL SERVICE federation is disabled for server-owned Pod queries');
  }
  return parsed;
}

interface FixedPathSegment {
  predicates: IriTerm[];
  inverse: boolean;
}

interface FixedAlternativePath {
  predicates: IriTerm[];
  inverse: boolean;
}

interface RdfUpdateDatasetScope {
  hasUsing: boolean;
  defaultGraph?: RdfQueryTermPattern;
  namedGraph?: RdfQueryTermPattern;
}

interface RdfQueryDatasetScope {
  defaultGraph?: RdfQueryTermPattern;
  namedGraph?: RdfQueryTermPattern;
}

interface RdfQueryFromClause {
  default?: IriTerm[];
  named?: IriTerm[];
}

interface OptionalFrame {
  patterns: RdfQueryPattern[];
  filters: RdfQueryFilter[];
  binds: RdfQueryBind[];
  unions: RdfUnionQueryGroup[];
  values: RdfValuesBindingSource[];
  optional: RdfOptionalQueryGroup[];
  minus: RdfMinusQueryGroup[];
  exists: RdfExistsQueryGroup[];
}

interface RdfUpdateTemplateOptions {
  graphVariables?: ReadonlySet<string>;
}

interface RdfQueryGraphScope {
  patterns: RdfQueryPattern[];
  values?: RdfValuesBindingSource[];
  filters?: RdfQueryFilter[];
  optional?: RdfQuery['optional'];
  unions?: RdfQuery['unions'];
  minus?: RdfQuery['minus'];
  exists?: RdfQuery['exists'];
}

export interface RdfSparqlCompileResult {
  query: RdfQuery;
  variables: string[];
  queryType: 'SELECT' | 'ASK' | 'CONSTRUCT' | 'DESCRIBE';
  constructTemplate?: RdfConstructTemplate[];
  describeTargets?: RdfQueryTermPattern[];
  describeGraph?: RdfQueryTermPattern;
}

export interface RdfSparqlInsertOperation {
  type: 'insert';
  quads: Quad[];
}

export interface RdfSparqlDeleteOperation {
  type: 'delete';
  quads: Quad[];
}

export interface RdfSparqlDeleteWhereTemplate {
  graph: RdfQueryTermPattern;
  subject: RdfQueryTermPattern;
  predicate: RdfQueryTermPattern;
  object: RdfQueryTermPattern;
}

export type RdfSparqlUpdateTemplate = RdfSparqlDeleteWhereTemplate;

export interface RdfSparqlDeleteWhereOperation {
  type: 'deleteWhere';
  query: RdfQuery;
  template: RdfSparqlUpdateTemplate[];
}

export interface RdfSparqlInsertDeleteWhereOperation {
  type: 'insertDeleteWhere';
  query: RdfQuery;
  deletes: RdfSparqlUpdateTemplate[];
  inserts: RdfSparqlUpdateTemplate[];
}

export interface RdfSparqlInsertWhereOperation {
  type: 'insertWhere';
  query: RdfQuery;
  inserts: RdfSparqlUpdateTemplate[];
}

export type RdfSparqlUpdateDeltaOperation =
  | RdfSparqlInsertOperation
  | RdfSparqlDeleteOperation
  | RdfSparqlDeleteWhereOperation
  | RdfSparqlInsertDeleteWhereOperation
  | RdfSparqlInsertWhereOperation;

export interface RdfSparqlUpdateDelta {
  operations: RdfSparqlUpdateDeltaOperation[];
  inserts: Quad[];
  deletes: Quad[];
}

export interface RdfSparqlUpdateCompileOptions {
  defaultGraph?: string | NamedNode;
}

type RdfSparqlCompileOptions = Pick<RdfNativeSparqlQueryOptions, 'sourceUri' | 'vectorQuery' | 'defaultDataset'> & {
  scopedUnionGraphs?: readonly string[];
  clientDataset?: boolean;
};

export class RdfSparqlAdapter {
  private readonly namedPathGraphs = new WeakSet<object>();
  public assertServerOwnedNativeQuery(query: string, basePath: string): void {
    parseEmbeddedSparql(query, basePath);
  }

  /**
   * Client documents have already been authorized by the caller's fetch. Their
   * graph names are not constrained to one server Pod prefix. An empty scope
   * admits all graph IRIs while physical mode keeps the RDF default graph exact.
   * Server entrypoints continue to call compile(query, podBase, options).
   */
  public compileClientDataset(query: string, baseIRI: string): RdfSparqlCompileResult {
    const parsed = parseServerOwnedSparql(query, baseIRI);
    return this.compileWithDataset(parsed, '', { defaultDataset: 'physical', clientDataset: true });
  }

  public compile(
    query: string | SparqlQuery,
    basePath: string,
    options: RdfSparqlCompileOptions = {},
  ): RdfSparqlCompileResult {
    return this.compileWithDataset(query, basePath, options);
  }

  private compileWithDataset(
    query: string | SparqlQuery,
    basePath: string,
    options: RdfSparqlCompileOptions,
    activeGraph?: RdfQueryTermPattern,
    inheritedNamedGraph?: RdfQueryTermPattern,
  ): RdfSparqlCompileResult {
    const parsed = parseEmbeddedSparql(query, basePath);

    if (parsed.type === 'update') {
      throw new UnsupportedSparqlQueryError('SPARQL UPDATE is not supported by the embedded RDF engine');
    }
    const from = this.queryFromClause(parsed);
    const datasetScope = this.compileQueryDatasetScope(from, basePath);
    if (options.clientDataset && from && !from.named?.length) {
      datasetScope.namedGraph = { $in: [] };
    }
    if (!from && inheritedNamedGraph) datasetScope.namedGraph = inheritedNamedGraph;
    if (!from && options.defaultDataset === 'exactSource') {
      const source = options.sourceUri;
      if (!source || !source.startsWith(basePath) || (!basePath.endsWith('/') && source !== basePath)) {
        throw new DisabledSparqlFeatureError('Exact SPARQL source is outside the Pod scope');
      }
      datasetScope.defaultGraph = DataFactory.namedNode(source);
    } else if (!from && options.defaultDataset === 'physical') {
      datasetScope.defaultGraph = DataFactory.defaultGraph();
    } else if (!from && options.defaultDataset === 'scopedUnion' && options.scopedUnionGraphs) {
      datasetScope.defaultGraph = { $in: [
        DataFactory.defaultGraph(),
        ...options.scopedUnionGraphs.map((graph) => DataFactory.namedNode(graph)),
      ] };
    }
    if (!from && activeGraph) datasetScope.defaultGraph = activeGraph;
    const state = new CompileState(basePath, parsed.base, !this.queryFromClause(parsed));
    const where = parsed.where ?? [];
    if (!options.vectorQuery && this.canCompileOrderedBind(where)) {
      this.compileOrderedBind(where, datasetScope.defaultGraph, state, datasetScope.namedGraph);
    } else {
      this.compilePatterns(where, datasetScope.defaultGraph, state, false, datasetScope.namedGraph);
    }
    if (options.sourceUri !== undefined) {
      for (const pattern of state.query.textSearch ?? []) {
        const allowed = options.sourceUri.startsWith(basePath) && (basePath.endsWith('/') || options.sourceUri === basePath);
        pattern.scope = { ...pattern.scope, allowedSources: allowed ? [options.sourceUri] : [] };
      }
    }
    if (options.vectorQuery) {
      this.compileVectorSearch(state, options.vectorQuery, options.sourceUri);
    }
    if (parsed.values) {
      state.query.trailingValues = [this.compileValuesSource(parsed.values)];
    }
    state.optimizeBoundValues();
    // SPARQL's empty group starts from one empty solution. The plain RdfQuery
    // API uses an empty pattern list to request a scan, so send the unit table.
    if (!state.query.patterns.length && !state.query.unions?.length && !state.query.values?.length && !state.query.textSearch?.length && !state.query.vectorSearch?.length) {
      state.addValuesSource({ variables: [], rows: [{}] }, false);
    }
    const modifiers = parsed as SelectQuery;
    this.compileGroupBy(modifiers.group ?? [], state);
    const variables = parsed.queryType === 'SELECT'
      ? this.compileSelectVariables(parsed, state)
      : [];
    if (parsed.queryType === 'SELECT') {
      state.query.having = this.compileHaving((parsed as SelectQuery).having ?? [], state);
    }
    state.query.orderBy = this.compileOrder(modifiers.order ?? [], state);
    state.assertBindJoinOrder();

    const constructTemplate = parsed.queryType === 'CONSTRUCT'
      ? this.compileConstructTemplate(parsed)
      : undefined;
    const describeTargets = parsed.queryType === 'DESCRIBE'
      ? this.compileDescribeTargets(parsed, state.query)
      : undefined;

    if (parsed.queryType === 'ASK') {
      state.query.limit = 1;
    } else if (parsed.queryType === 'SELECT') {
      state.query.select = variables;
      state.query.distinct = Boolean((parsed as SelectQuery).distinct);
    }
    if (parsed.queryType !== 'ASK') {
      state.query.limit = modifiers.limit;
      state.query.offset = modifiers.offset;
    }

    return {
      query: state.query,
      variables,
      queryType: parsed.queryType,
      constructTemplate,
      describeTargets,
      ...(describeTargets ? { describeGraph: datasetScope.defaultGraph } : {}),
    };
  }

  public compileUpdateDelta(
    query: string | SparqlQuery,
    basePath: string,
    options: RdfSparqlUpdateCompileOptions = {},
  ): RdfSparqlUpdateDelta {
    const parsed = parseEmbeddedSparql(query, basePath);

    if (parsed.type !== 'update') {
      throw new UnsupportedSparqlQueryError('Only SPARQL UPDATE can compile into update delta');
    }

    const defaultGraph = this.compileUpdateDefaultGraph(options.defaultGraph, basePath);
    const operations: RdfSparqlUpdateDeltaOperation[] = [];
    for (const update of (parsed as Update).updates) {
      if (!('updateType' in update)) {
        throw new UnsupportedSparqlQueryError('SPARQL UPDATE management operations');
      }

      switch (update.updateType) {
        case 'insert':
          if (update.graph) {
            throw new UnsupportedSparqlQueryError('SPARQL UPDATE WITH/default graph scope');
          }
          operations.push({
            type: 'insert',
            quads: this.compileUpdateGraphQuads(update.insert, basePath, defaultGraph),
          });
          break;
        case 'delete':
          if (update.graph) {
            throw new UnsupportedSparqlQueryError('SPARQL UPDATE WITH/default graph scope');
          }
          operations.push({
            type: 'delete',
            quads: this.compileUpdateGraphQuads(update.delete, basePath, defaultGraph),
          });
          break;
        case 'deletewhere':
          if (update.graph) {
            throw new UnsupportedSparqlQueryError('SPARQL UPDATE WITH/default graph scope');
          }
          operations.push(this.compileDeleteWhere(update.delete, basePath, defaultGraph));
          break;
        case 'insertdelete':
          operations.push(this.compileInsertDeleteWhere(update, basePath, defaultGraph));
          break;
        default:
          throw new UnsupportedSparqlQueryError('Unsupported SPARQL UPDATE operation');
      }
    }

    const inserts = operations
      .filter((operation) => operation.type === 'insert')
      .flatMap((operation) => operation.quads);
    const deletes = operations
      .filter((operation) => operation.type === 'delete')
      .flatMap((operation) => operation.quads);
    const deleteWhereCount = operations
      .reduce((sum, operation) => {
        if (operation.type === 'deleteWhere') {
          return sum + operation.template.length;
        }
        if (operation.type === 'insertDeleteWhere') {
          return sum + operation.deletes.length + operation.inserts.length;
        }
        if (operation.type === 'insertWhere') {
          return sum + operation.inserts.length;
        }
        return sum;
      }, 0);
    if (inserts.length + deletes.length + deleteWhereCount === 0) {
      throw new UnsupportedSparqlQueryError('SPARQL UPDATE without data quads');
    }

    return { operations, inserts, deletes };
  }

  private compileDeleteWhere(
    items: Array<GraphQuads | BgpPattern>,
    basePath: string,
    defaultGraph?: NamedNode,
  ): RdfSparqlDeleteWhereOperation {
    const template = this.compileGraphQuadsTemplate(items, basePath, 'DELETE WHERE', defaultGraph);
    return {
      type: 'deleteWhere',
      query: this.queryFromUpdateTemplate(template, 'DELETE WHERE'),
      template,
    };
  }

  private compileInsertDeleteWhere(
    update: Extract<Update['updates'][number], { updateType: 'insertdelete' }>,
    basePath: string,
    defaultGraph?: NamedNode,
  ): RdfSparqlInsertDeleteWhereOperation | RdfSparqlInsertWhereOperation | RdfSparqlDeleteWhereOperation {
    const hasInsertTemplate = (update.insert?.length ?? 0) > 0;
    const hasDeleteTemplate = (update.delete?.length ?? 0) > 0;
    if (!hasInsertTemplate && !hasDeleteTemplate) {
      throw new UnsupportedSparqlQueryError('DELETE/INSERT WHERE without DELETE or INSERT template');
    }
    const label = hasInsertTemplate && hasDeleteTemplate
      ? 'DELETE/INSERT WHERE'
      : hasInsertTemplate
      ? 'INSERT WHERE'
      : 'DELETE WHERE';
    const withGraph = this.compileWithGraph(update.graph, basePath, label) ?? defaultGraph;
    const using = this.compileUsingDatasetScope(update.using, basePath, label);
    const queryDefaultGraph = using.hasUsing
      ? using.defaultGraph ?? this.impossibleGraph(basePath)
      : withGraph;
    const queryNamedGraph = using.hasUsing
      ? using.namedGraph ?? this.impossibleGraph(basePath)
      : undefined;
    const query = this.queryFromUpdateWhere(update.where ?? [], basePath, label, {
      defaultGraph: queryDefaultGraph,
      namedGraph: queryNamedGraph,
    });
    const graphVariables = this.safeUpdateTemplateGraphVariables(query);
    const inserts = hasInsertTemplate
      ? this.compileGraphQuadsTemplate(update.insert ?? [], basePath, 'INSERT template', withGraph, { graphVariables })
      : [];
    if (hasInsertTemplate && inserts.length === 0) {
      throw new UnsupportedSparqlQueryError(`${label} without INSERT template`);
    }
    const deletes = hasDeleteTemplate
      ? this.compileGraphQuadsTemplate(update.delete ?? [], basePath, 'DELETE template', withGraph, { graphVariables })
      : [];
    if (hasDeleteTemplate && deletes.length === 0) {
      throw new UnsupportedSparqlQueryError(`${label} without DELETE template`);
    }
    if (hasInsertTemplate && !hasDeleteTemplate) {
      return {
        type: 'insertWhere',
        query,
        inserts,
      };
    }
    if (!hasInsertTemplate) {
      return {
        type: 'deleteWhere',
        query,
        template: deletes,
      };
    }
    return {
      type: 'insertDeleteWhere',
      query,
      deletes,
      inserts,
    };
  }

  private compileUsingDatasetScope(
    using: Extract<Update['updates'][number], { updateType: 'insertdelete' }>['using'],
    basePath: string,
    label: string,
  ): RdfUpdateDatasetScope {
    if (!using) {
      return { hasUsing: false };
    }

    const defaultGraphs = using.default ?? [];
    const namedGraphs = using.named ?? [];
    return {
      hasUsing: true,
      defaultGraph: this.compileUsingGraphs(defaultGraphs, basePath, label, 'USING'),
      namedGraph: this.compileUsingGraphs(namedGraphs, basePath, label, 'USING NAMED'),
    };
  }

  private compileUsingGraphs(
    graphs: IriTerm[],
    basePath: string,
    label: string,
    clause: string,
  ): RdfQueryTermPattern | undefined {
    if (graphs.length === 0) {
      return undefined;
    }
    const compiledGraphs: Term[] = graphs.map((graph) => {
      const compiled = this.compileGraphTerm(graph, basePath);
      if (compiled === null || isCompiledVariable(compiled)) {
        throw new UnsupportedSparqlQueryError(`${label} ${clause} graph outside basePath`);
      }
      return compiled as Term;
    });
    if (compiledGraphs.length === 1) {
      return compiledGraphs[0];
    }
    return { $in: uniqueTerms(compiledGraphs) };
  }

  private compileQueryDatasetScope(
    from: RdfQueryFromClause | undefined,
    basePath: string,
  ): RdfQueryDatasetScope {
    if (!from) {
      return {
        defaultGraph: this.compileImplicitQueryDefaultGraph(basePath),
      };
    }

    const defaultGraphs = from.default ?? [];
    const namedGraphs = from.named ?? [];
    return {
      defaultGraph: defaultGraphs.length > 0
        ? this.compileQueryDatasetGraphs(defaultGraphs)
        : namedGraphs.length > 0
        ? this.impossibleGraph(basePath)
        : this.compileImplicitQueryDefaultGraph(basePath),
      namedGraph: namedGraphs.length > 0
        ? this.compileQueryDatasetGraphs(namedGraphs)
        : undefined,
    };
  }

  private compileImplicitQueryDefaultGraph(basePath: string): RdfQueryTermPattern {
    return implicitQueryDefaultGraph(basePath);
  }

  private compileQueryDatasetGraphs(graphs: IriTerm[]): RdfQueryTermPattern {
    // The shared front end has already validated these dataset IRIs.
    const compiledGraphs: Term[] = graphs;
    if (compiledGraphs.length === 1) {
      return compiledGraphs[0];
    }
    return { $in: uniqueTerms(compiledGraphs) };
  }

  private queryFromClause(query: SparqlQuery): RdfQueryFromClause | undefined {
    if (!('from' in query)) {
      return undefined;
    }
    return query.from;
  }

  private compileWithGraph(
    graph: IriTerm | undefined,
    basePath: string,
    label: string,
  ): RdfQueryTermPattern | undefined {
    if (!graph) {
      return undefined;
    }
    const compiled = this.compileGraphTerm(graph, basePath);
    if (compiled === null || isCompiledVariable(compiled)) {
      throw new UnsupportedSparqlQueryError(`${label} WITH graph outside basePath`);
    }
    return compiled;
  }

  private impossibleGraph(basePath: string): Term {
    return DataFactory.namedNode(`${basePath}__outside_graph_scope__`) as unknown as Term;
  }

  private queryFromUpdateWhere(
    patterns: Pattern[] | Array<GraphQuads | BgpPattern>,
    basePath: string,
    label: string,
    dataset: { defaultGraph?: RdfQueryTermPattern; namedGraph?: RdfQueryTermPattern } = {},
  ): RdfQuery {
    if (patterns.length === 0) {
      throw new UnsupportedSparqlQueryError(`${label} without WHERE patterns`);
    }
    const state = new CompileState(basePath);
    this.assertScopedUpdateWherePatterns(patterns as Pattern[], basePath, label, Boolean(dataset.defaultGraph), dataset.namedGraph);
    this.compilePatterns(patterns as Pattern[], dataset.defaultGraph, state, false, dataset.namedGraph);
    state.assertBindJoinOrder();
    state.assertValuesVariablesBoundByRequiredPatterns();
    state.optimizeBoundValues();
    this.assertFiniteUpdateGraphVariables(state.query, basePath, label);
    if (state.query.patterns.length === 0 && (state.query.unions?.length ?? 0) === 0) {
      throw new UnsupportedSparqlQueryError(`${label} without required graph BGP patterns`);
    }
    return state.query;
  }

  private queryFromUpdateTemplate(template: RdfSparqlUpdateTemplate[], label: string): RdfQuery {
    if (template.length === 0) {
      throw new UnsupportedSparqlQueryError(`${label} without WHERE patterns`);
    }
    return {
      patterns: template.map((pattern) => ({
        graph: pattern.graph,
        subject: pattern.subject,
        predicate: pattern.predicate,
        object: pattern.object,
      })),
      optional: [],
      filters: [],
    };
  }

  private compileGraphQuadsTemplate(
    items: Array<GraphQuads | BgpPattern>,
    basePath: string,
    label: string,
    defaultGraph?: RdfQueryTermPattern,
    options: RdfUpdateTemplateOptions = {},
  ): RdfSparqlUpdateTemplate[] {
    const template: RdfSparqlUpdateTemplate[] = [];
    for (const item of items) {
      let graph = defaultGraph;
      if (item.type === 'graph') {
        if (item.name.termType === 'Variable') {
          if (!options.graphVariables?.has(item.name.value)) {
            throw new UnsupportedSparqlQueryError(`${label} GRAPH variables`);
          }
          graph = rdfVar(item.name.value);
        } else if (item.name.termType !== 'NamedNode') {
          throw new UnsupportedSparqlQueryError(`${label} GRAPH variables`);
        } else {
          graph = this.compileGraphTerm(item.name, basePath) ?? undefined;
        }
      } else if (!graph) {
        throw new UnsupportedSparqlQueryError(`${label} default graph`);
      }
      if (!graph || graph === null) {
        throw new UnsupportedSparqlQueryError(`${label} graph outside basePath`);
      }
      const state = new CompileState(basePath);
      for (const triple of this.updateTemplateTriples(item)) {
        if (!isSimpleTerm(triple.predicate)) {
          throw new UnsupportedSparqlQueryError(`${label} property path templates`);
        }
        const patterns = this.compileTriple(triple, graph, state);
        if (patterns.length !== 1) {
          throw new UnsupportedSparqlQueryError(`${label} property path templates`);
        }
        const pattern = patterns[0];
        this.assertSafeUpdateTemplatePattern(pattern, label);
        template.push({
          graph,
          subject: pattern.subject as RdfQueryTermPattern,
          predicate: pattern.predicate as RdfQueryTermPattern,
          object: pattern.object as RdfQueryTermPattern,
        });
      }
    }
    return template;
  }

  private safeUpdateTemplateGraphVariables(query: RdfQuery): ReadonlySet<string> {
    const graphVariables = new Set<string>();
    this.collectQueryGraphVariables(query, graphVariables);
    if (graphVariables.size === 0) {
      return graphVariables;
    }

    const constrainedVariables = new Set<string>();
    this.collectFiniteGraphFilterVariables(query, graphVariables, constrainedVariables);
    return constrainedVariables;
  }

  private collectQueryGraphVariables(
    query: RdfQueryGraphScope,
    graphVariables: Set<string>,
  ): void {
    for (const pattern of query.patterns) {
      if (pattern.graph && isCompiledVariable(pattern.graph)) {
        graphVariables.add(pattern.graph.variable);
      }
    }
    for (const optional of query.optional ?? []) {
      this.collectQueryGraphVariables(Array.isArray(optional) ? { patterns: optional } : optional, graphVariables);
    }
    for (const union of query.unions ?? []) {
      for (const branch of union.branches) {
        this.collectQueryGraphVariables(branch, graphVariables);
      }
    }
    for (const minus of query.minus ?? []) {
      this.collectQueryGraphVariables(minus, graphVariables);
    }
    for (const exists of query.exists ?? []) {
      this.collectQueryGraphVariables(exists, graphVariables);
    }
  }

  private collectFiniteGraphFilterVariables(
    query: RdfQueryGraphScope,
    graphVariables: Set<string>,
    constrainedVariables: Set<string>,
  ): void {
    this.collectFiniteGraphValueVariables(query.values ?? [], graphVariables, constrainedVariables, (value) => (
      this.isNamedNodeFilterValue(value)
    ));
    for (const filter of query.filters ?? []) {
      if (!graphVariables.has(filter.variable)) {
        continue;
      }
      const values = filter.values ?? (filter.value ? [filter.value] : []);
      if (
        (filter.operator === '$eq' || filter.operator === '$sameTerm' || filter.operator === '$in')
          && values.length > 0
          && values.every((value) => this.isNamedNodeFilterValue(value))
      ) {
        constrainedVariables.add(filter.variable);
      }
    }
    for (const optional of query.optional ?? []) {
      this.collectFiniteGraphFilterVariables(Array.isArray(optional) ? { patterns: optional } : optional, graphVariables, constrainedVariables);
    }
    for (const union of query.unions ?? []) {
      for (const branch of union.branches) {
        this.collectFiniteGraphFilterVariables(branch, graphVariables, constrainedVariables);
      }
    }
    for (const minus of query.minus ?? []) {
      this.collectFiniteGraphFilterVariables(minus, graphVariables, constrainedVariables);
    }
    for (const exists of query.exists ?? []) {
      this.collectFiniteGraphFilterVariables(exists, graphVariables, constrainedVariables);
    }
  }

  private isNamedNodeFilterValue(value: unknown): boolean {
    return Boolean(value && typeof value === 'object' && 'termType' in value && (value as Term).termType === 'NamedNode');
  }

  private updateTemplateTriples(item: GraphQuads | BgpPattern): Triple[] {
    if ('triples' in item && Array.isArray(item.triples)) {
      return item.triples;
    }
    const patterns = (item as unknown as { patterns?: Pattern[] }).patterns ?? [];
    return patterns.flatMap((pattern): Triple[] =>
      pattern.type === 'bgp' ? pattern.triples : []);
  }

  private assertSafeUpdateTemplatePattern(pattern: RdfQueryPattern, label: string): void {
    const terms = [ pattern.subject, pattern.predicate, pattern.object ];
    if (terms.some((term) => term && 'termType' in term && term.termType === 'BlankNode')) {
      throw new UnsupportedSparqlQueryError(`${label} blank node templates`);
    }
  }

  private assertScopedUpdateWherePatterns(
    patterns: Pattern[],
    basePath: string,
    label: string,
    inGraph: boolean,
    namedGraph?: RdfQueryTermPattern,
  ): void {
    if (patterns.length === 0) {
      throw new UnsupportedSparqlQueryError(`${label} without WHERE patterns`);
    }
    for (const pattern of patterns) {
      switch (pattern.type) {
        case 'graph':
          if (pattern.name.termType === 'Variable') {
          } else if (pattern.name.termType !== 'NamedNode') {
            throw new UnsupportedSparqlQueryError(`${label} GRAPH variables`);
          } else if (!pattern.name.value.startsWith(basePath)) {
            throw new UnsupportedSparqlQueryError(`${label} graph outside basePath`);
          }
          if (!pattern.patterns.some(requiresActiveGraphTriples)) {
            throw new UnsupportedSparqlQueryError(`${label} GRAPH without required triple pattern`);
          }
          this.assertScopedUpdateWherePatterns(pattern.patterns, basePath, label, true, namedGraph);
          break;
        case 'bgp':
          if (!inGraph) {
            throw new UnsupportedSparqlQueryError(`${label} default graph`);
          }
          if (pattern.triples.some(({ predicate }) => !isSimpleTerm(predicate)
            && !this.flattenFixedLengthPath(predicate))) {
            throw new UnsupportedSparqlQueryError(`${label} extended property paths`);
          }
          break;
        case 'optional':
        case 'group':
          this.assertScopedUpdateWherePatterns(pattern.patterns, basePath, label, inGraph, namedGraph);
          break;
        case 'union':
          for (const branch of pattern.patterns) {
            this.assertScopedUpdateWherePatterns(this.unionBranchPatterns(branch), basePath, label, inGraph, namedGraph);
          }
          break;
        case 'filter':
        case 'values':
          break;
        default:
          if ('queryType' in pattern) {
            throw new UnsupportedSparqlQueryError(`${label} subqueries`);
          }
          break;
      }
    }
  }

  private assertFiniteUpdateGraphVariables(query: RdfQueryGraphScope, basePath: string, label: string): void {
    const unboundedVariables = new Set<string>();
    this.collectUnboundedUpdateGraphVariables(query, basePath, new Set(), unboundedVariables);
    if (unboundedVariables.size > 0) {
      throw new UnsupportedSparqlQueryError(`${label} GRAPH variables require finite named graph filters`);
    }
  }

  private collectUnboundedUpdateGraphVariables(
    query: RdfQueryGraphScope,
    basePath: string,
    inheritedFiniteVariables: ReadonlySet<string>,
    unboundedVariables: Set<string>,
  ): void {
    const finiteVariables = new Set(inheritedFiniteVariables);
    this.collectFiniteGraphValueVariables(query.values ?? [], undefined, finiteVariables, (value) => (
      this.isBasePathNamedNodeFilterValue(value, basePath)
    ));
    this.collectFiniteGraphFilterVariablesFromFilters(query.filters ?? [], finiteVariables, basePath);

    for (const pattern of query.patterns) {
      if (pattern.graph && isCompiledVariable(pattern.graph) && !finiteVariables.has(pattern.graph.variable)) {
        unboundedVariables.add(pattern.graph.variable);
      }
    }
    for (const optional of query.optional ?? []) {
      this.collectUnboundedUpdateGraphVariables(
        Array.isArray(optional) ? { patterns: optional } : optional,
        basePath,
        finiteVariables,
        unboundedVariables,
      );
    }
    for (const union of query.unions ?? []) {
      for (const branch of union.branches) {
        this.collectUnboundedUpdateGraphVariables(branch, basePath, finiteVariables, unboundedVariables);
      }
    }
    for (const minus of query.minus ?? []) {
      this.collectUnboundedUpdateGraphVariables(minus, basePath, finiteVariables, unboundedVariables);
    }
    for (const exists of query.exists ?? []) {
      this.collectUnboundedUpdateGraphVariables(exists, basePath, finiteVariables, unboundedVariables);
    }
  }

  private collectFiniteGraphFilterVariablesFromFilters(
    filters: readonly RdfQueryFilter[],
    finiteVariables: Set<string>,
    basePath: string,
  ): void {
    for (const filter of filters) {
      const values = filter.values ?? (filter.value ? [filter.value] : []);
      if (
        (filter.operator === '$eq' || filter.operator === '$sameTerm' || filter.operator === '$in')
          && values.length > 0
          && values.every((value) => this.isBasePathNamedNodeFilterValue(value, basePath))
      ) {
        finiteVariables.add(filter.variable);
      }
    }
  }

  private isBasePathNamedNodeFilterValue(value: unknown, basePath: string): boolean {
    return this.isNamedNodeFilterValue(value) && (value as Term).value.startsWith(basePath);
  }

  private collectFiniteGraphValueVariables(
    sources: readonly RdfValuesBindingSource[],
    graphVariables: ReadonlySet<string> | undefined,
    finiteVariables: Set<string>,
    isSafeValue: (value: unknown) => boolean,
  ): void {
    for (const source of sources) {
      if (source.rows.length === 0) {
        continue;
      }
      for (const variable of source.variables) {
        if (graphVariables && !graphVariables.has(variable)) {
          continue;
        }
        if (source.rows.every((row) => isSafeValue(row[variable]))) {
          finiteVariables.add(variable);
        }
      }
    }
  }

  private compileUpdateGraphQuads(
    items: Array<GraphQuads | BgpPattern>,
    basePath: string,
    defaultGraph?: NamedNode,
  ): Quad[] {
    const quads: Quad[] = [];
    for (const item of items) {
      if (item.type !== 'graph') {
        if (!defaultGraph) {
          throw new UnsupportedSparqlQueryError('SPARQL UPDATE default graph');
        }
        for (const triple of item.triples) {
          quads.push(this.compileUpdateTriple(triple, defaultGraph));
        }
        continue;
      }
      if (item.name.termType !== 'NamedNode') {
        throw new UnsupportedSparqlQueryError('SPARQL UPDATE GRAPH variables');
      }
      if (!item.name.value.startsWith(basePath)) {
        throw new UnsupportedSparqlQueryError('SPARQL UPDATE graph outside basePath');
      }
      for (const triple of this.updateTemplateTriples(item)) {
        quads.push(this.compileUpdateTriple(triple, item.name));
      }
    }
    return quads;
  }

  private compileUpdateDefaultGraph(defaultGraph: string | NamedNode | undefined, basePath: string): NamedNode | undefined {
    if (!defaultGraph) {
      return undefined;
    }
    const graph = typeof defaultGraph === 'string'
      ? DataFactory.namedNode(defaultGraph)
      : defaultGraph;
    if (basePath && !graph.value.startsWith(basePath)) {
      throw new UnsupportedSparqlQueryError('SPARQL UPDATE default graph outside basePath');
    }
    return graph;
  }

  private compileUpdateTriple(triple: Triple, graph: NamedNode): Quad {
    const subject = this.compileUpdateNamedNode(triple.subject, 'subject');
    const predicate = this.compileUpdateNamedNode(triple.predicate, 'predicate');
    const object = this.compileUpdateObject(triple.object);
    return DataFactory.quad(subject as any, predicate as any, object as any, graph as any) as unknown as Quad;
  }

  private compileUpdateNamedNode(term: unknown, position: 'subject' | 'predicate'): NamedNode {
    if (isNamedNodeTerm(term)) {
      return term;
    }
    throw new UnsupportedSparqlQueryError(`SPARQL UPDATE ${position} must be a named node in embedded delta path`);
  }

  private compileUpdateObject(term: SparqlTerm): Term {
    if (isNamedNodeTerm(term) || isLiteralTerm(term as Expression)) {
      return term as unknown as Term;
    }
    throw new UnsupportedSparqlQueryError('SPARQL UPDATE object must be a named node or literal in embedded delta path');
  }

  private canCompileOrderedBind(patterns: Pattern[]): boolean {
    const firstBind = patterns.findIndex(({ type }) => type === 'bind');
    return firstBind >= 0 && patterns.slice(firstBind + 1).some(({ type }) => type === 'bgp' || type === 'values')
      && patterns.every((pattern) => pattern.type === 'bind' || pattern.type === 'values'
        || (pattern.type === 'filter' && !this.existsPatterns(pattern.expression) && !this.notExistsPatterns(pattern.expression))
        || (pattern.type === 'bgp' && pattern.triples.every(({ predicate }) =>
          'termType' in predicate && !isQleverContainsWord(predicate))));
  }

  private compileOrderedBind(
    patterns: Pattern[],
    graph: RdfQueryTermPattern | undefined,
    state: CompileState,
    namedGraphScope?: RdfQueryTermPattern,
  ): void {
    // Each single-branch join consumes the mappings from the preceding stage.
    // FILTER stays on the enclosing group, where later bindings are visible.
    const sources = new CompileState(state.basePath, state.expressionBase);
    const flushSources = (): void => {
      const triples = sources.query.patterns.splice(0);
      const values = sources.query.values?.splice(0) ?? [];
      if (triples.length || values.length) state.addUnion([{ patterns: triples, values }]);
    };
    for (const pattern of patterns) {
      if (pattern.type === 'filter') continue;
      if (pattern.type === 'bind') {
        flushSources();
        state.addUnion([{ patterns: [], binds: [this.compileBind(pattern, state.expressionBase)] }]);
      } else {
        this.compilePatterns([pattern], graph, sources, false, namedGraphScope);
      }
    }
    flushSources();
    this.compilePatterns(patterns.filter(({ type }) => type === 'filter'), graph, state, false, namedGraphScope);
    state.hasOrderedBind = true;
  }

  private compilePatterns(
    patterns: Pattern[],
    graph: RdfQueryTermPattern | undefined,
    state: CompileState,
    optional: boolean,
    namedGraphScope?: RdfQueryTermPattern,
  ): void {
    for (const pattern of patterns) {
      switch (pattern.type) {
        case 'bgp':
          this.compileBgp(pattern, graph, state, optional);
          break;
        case 'graph':
          this.compileGraphPattern(pattern, state, optional, namedGraphScope);
          break;
        case 'optional':
          state.startOptional();
          this.compilePatterns(pattern.patterns, graph, state, true, namedGraphScope);
          state.finishOptional();
          break;
        case 'filter': {
          const expression = (pattern as FilterPattern).expression;
          const notExistsPatterns = this.notExistsPatterns(expression);
          if (notExistsPatterns) {
            if (optional) {
              state.addOptionalMinus(this.compileDependentGroup(
                notExistsPatterns,
                graph,
                state.basePath,
                'FILTER NOT EXISTS',
                namedGraphScope,
                state.expressionBase,
              ));
              break;
            }
            state.addMinus(this.compileDependentGroup(notExistsPatterns, graph, state.basePath, 'FILTER NOT EXISTS', namedGraphScope, state.expressionBase));
            break;
          }
          const existsPatterns = this.existsPatterns(expression);
          if (existsPatterns) {
            if (optional) {
              state.addOptionalExists(this.compileDependentGroup(
                existsPatterns,
                graph,
                state.basePath,
                'FILTER EXISTS',
                namedGraphScope,
                state.expressionBase,
              ));
              break;
            }
            state.addExists(this.compileDependentGroup(existsPatterns, graph, state.basePath, 'FILTER EXISTS', namedGraphScope, state.expressionBase));
            break;
          }
          if (optional) {
            const disjunction = this.compileDisjunctiveFilterBranches(expression, graph, state, namedGraphScope);
            if (disjunction) {
              state.addFilterDisjunction(disjunction, true);
              break;
            }
            state.addOptionalFilters(this.compileFilter(expression, state.expressionBase));
            break;
          }
          const disjunction = this.compileDisjunctiveFilterBranches(expression, graph, state, namedGraphScope);
          if (disjunction) {
            state.addFilterDisjunction(disjunction, false);
            break;
          }
          state.query.filters?.push(...this.compileFilter(expression, state.expressionBase));
          break;
        }
        case 'group': {
          // A filtered braced BGP is a separate algebra scope. Its FILTER
          // runs before the group joins bindings from outside the braces.
          const hasFilter = pattern.patterns.some((item) => item.type === 'filter');
          const canIsolate = pattern.patterns.every((item) => item.type === 'bgp' || (
            item.type === 'filter' && !this.existsPatterns(item.expression) && !this.notExistsPatterns(item.expression)
          ));
          if (hasFilter && canIsolate && pattern.patterns.some((item) => item.type === 'bgp')) {
            const branches = this.compileUnionBranch(pattern, graph, state.basePath, namedGraphScope, state.expressionBase);
            if (optional) state.addOptionalUnion(branches, true);
            else state.addUnion(branches, true);
          } else {
            this.compilePatterns(pattern.patterns, graph, state, optional, namedGraphScope);
          }
          break;
        }
        case 'union': {
          const branches = this.compileUnionBranches(pattern.patterns, graph, state.basePath, namedGraphScope, state.expressionBase);
          const independent = branches.some((branch) => branch.binds?.length || branch.minus?.length || branch.exists?.length);
          if (optional) {
            state.addOptionalUnion(branches, independent);
            break;
          }
          state.addUnion(branches, independent);
          break;
        }
        case 'bind':
          state.addBind(this.compileBind(pattern as BindPattern, state.expressionBase), optional);
          break;
        case 'minus':
          if (optional) {
            state.addOptionalMinus(this.compileMinusGroup(pattern as MinusPattern, graph, state.basePath, namedGraphScope, state.expressionBase));
            break;
          }
          state.addMinus(this.compileMinusGroup(pattern as MinusPattern, graph, state.basePath, namedGraphScope, state.expressionBase));
          break;
        case 'values':
          this.compileValuesRows((pattern as ValuesPattern).values, state, optional);
          break;
        default:
          if ('queryType' in pattern) {
            const branch = this.compileSubqueryBranch(pattern, graph, state.basePath, namedGraphScope, state.expressionBase);
            if (optional) state.addOptionalUnion([branch], true);
            else state.addUnion([branch], true);
            break;
          }
          throw new UnsupportedSparqlQueryError(`Unsupported SPARQL pattern: ${(pattern as { type?: string }).type ?? 'unknown'}`);
      }
    }
  }

  private compileSubqueryBranch(
    pattern: SelectQuery,
    graph: RdfQueryTermPattern | undefined,
    basePath: string,
    namedGraphScope: RdfQueryTermPattern | undefined,
    expressionBase: string,
  ): RdfUnionQueryBranch {
    if (graph === ACTIVE_GRAPH) {
      const { query } = this.compileWithDataset({ ...pattern, base: pattern.base ?? expressionBase },
        basePath, {}, ACTIVE_GRAPH, namedGraphScope);
      return { patterns: [], subquery: query };
    }
    const isPhysical = Boolean(graph && 'termType' in graph && graph.termType === 'DefaultGraph');
    const unionGraphs = graph && '$in' in graph && isScopedUnionGraph(graph)
      ? graph.$in?.filter(isNamedNodeTerm).map((term) => term.value)
      : undefined;
    if ((!isImplicitQueryGraph(graph, basePath) && !isPhysical && !unionGraphs) || namedGraphScope) {
      throw new UnsupportedSparqlQueryError('Subquery with an inherited GRAPH or dataset restriction');
    }
    const { query } = this.compile({ ...pattern, base: pattern.base ?? expressionBase }, basePath, {
      ...(isPhysical ? { defaultDataset: 'physical' } : {}),
      ...(unionGraphs ? { defaultDataset: 'scopedUnion', scopedUnionGraphs: unionGraphs } : {}),
    });
    return { patterns: [], subquery: query };
  }

  private compileUnionBranches(
    branches: Pattern[],
    graph: RdfQueryTermPattern | undefined,
    basePath: string,
    namedGraphScope?: RdfQueryTermPattern,
    expressionBase = basePath,
  ): RdfUnionQueryBranch[] {
    if (branches.length < 2) {
      throw new UnsupportedSparqlQueryError('UNION requires at least two branches locally');
    }
    const compiledBranches: RdfUnionQueryBranch[] = [];
    for (const branch of branches) {
      compiledBranches.push(...this.compileUnionBranch(branch, graph, basePath, namedGraphScope, expressionBase));
    }
    return compiledBranches;
  }

  private compileUnionBranch(
    branch: Pattern,
    graph: RdfQueryTermPattern | undefined,
    basePath: string,
    namedGraphScope?: RdfQueryTermPattern,
    expressionBase = basePath,
  ): RdfUnionQueryBranch[] {
    if (branch.type === 'union') {
      return branch.patterns.flatMap((nestedBranch) => (
        this.compileUnionBranch(nestedBranch, graph, basePath, namedGraphScope, expressionBase)
      ));
    }
    const patterns = this.unionBranchPatterns(branch);
    if (patterns.length === 1 && 'queryType' in patterns[0]) {
      return [this.compileSubqueryBranch(patterns[0], graph, basePath, namedGraphScope, expressionBase)];
    }
    const branchState = new CompileState(basePath, expressionBase);
    this.compilePatterns(patterns, graph, branchState, false, namedGraphScope);
    branchState.optimizeBoundValues();
    branchState.assertBindJoinOrder();
    return [{
      patterns: branchState.query.patterns,
      ...(branchState.query.values?.length ? { values: branchState.query.values } : {}),
      ...(branchState.query.unions?.length ? { unions: branchState.query.unions } : {}),
      ...(branchState.query.optional?.length ? { optional: branchState.query.optional } : {}),
      ...(branchState.query.minus?.length ? { minus: branchState.query.minus } : {}),
      ...(branchState.query.exists?.length ? { exists: branchState.query.exists } : {}),
      ...(branchState.query.binds?.length ? { binds: branchState.query.binds } : {}),
      ...(branchState.query.filters?.length ? { filters: branchState.query.filters } : {}),
    }];
  }

  private compileMinusGroup(
    pattern: MinusPattern,
    graph: RdfQueryTermPattern | undefined,
    basePath: string,
    namedGraphScope?: RdfQueryTermPattern,
    expressionBase = basePath,
  ): RdfMinusQueryGroup {
    const group = this.compileDependentGroup(pattern.patterns, graph, basePath, 'MINUS', namedGraphScope, expressionBase);
    if (!graph || !isCompiledVariable(graph)) return { ...group, independent: true };

    // GRAPH binds its name outside the inner MINUS algebra. The flattened plan
    // uses that binding to identify the active graph without adding it to MINUS's domain.
    const explicitVariables = new Set<string>();
    for (const child of pattern.patterns) collectPatternVariables(child, explicitVariables);
    if (explicitVariables.has(graph.variable) || !group.patterns.some(({ graph: active }) =>
      active && isCompiledVariable(active) && active.variable === graph.variable)) {
      throw new UnsupportedSparqlQueryError('MINUS with a non-partitionable GRAPH variable');
    }
    return { ...group, independent: true, graphPartitionVariable: graph.variable };
  }

  private compileDependentGroup(
    patterns: Pattern[],
    graph: RdfQueryTermPattern | undefined,
    basePath: string,
    label: string,
    namedGraphScope?: RdfQueryTermPattern,
    expressionBase = basePath,
  ): RdfExistsQueryGroup {
    const state = new CompileState(basePath, expressionBase);
    this.compilePatterns(patterns, graph, state, false, namedGraphScope);
    state.assertBindJoinOrder();
    state.assertValuesVariablesBoundByRequiredPatterns();
    const { patterns: required, values, unions, optional, minus, exists, binds, filters } = state.query;
    if (required.length === 0 && !unions?.length) {
      throw new UnsupportedSparqlQueryError(`${label} without required BGP`);
    }
    return {
      patterns: required,
      ...(values?.length ? { values } : {}),
      ...(unions?.length ? { unions } : {}),
      ...(optional?.length ? { optional } : {}),
      ...(minus?.length ? { minus } : {}),
      ...(exists?.length ? { exists } : {}),
      ...(binds?.length ? { binds } : {}),
      ...(filters?.length ? { filters } : {}),
    };
  }

  private notExistsPatterns(expression: Expression): Pattern[] | null {
    return this.existencePatterns(expression, true);
  }

  private existsPatterns(expression: Expression): Pattern[] | null {
    return this.existencePatterns(expression, false);
  }

  private existencePatterns(expression: Expression, negated: boolean): Pattern[] | null {
    if (!isOperationExpression(expression)) return null;
    const operator = expression.operator.toLowerCase();
    if (operator === '!' && expression.args.length === 1) {
      return this.existencePatterns(expression.args[0] as Expression, !negated);
    }
    if (operator !== (negated ? 'notexists' : 'exists')) return null;
    const pattern = expression.args[0];
    if (!pattern || !isPattern(pattern)) {
      throw new UnsupportedSparqlQueryError(`FILTER ${negated ? 'NOT EXISTS' : 'EXISTS'} without graph pattern`);
    }
    return pattern.type === 'group'
      ? pattern.patterns
      : [pattern];
  }

  private unionBranchPatterns(branch: Pattern): Pattern[] {
    return branch.type === 'group'
      ? branch.patterns
      : [branch];
  }

  private compileBgp(
    pattern: BgpPattern | GraphQuads,
    graph: RdfQueryTermPattern | undefined,
    state: CompileState,
    optional: boolean,
  ): void {
    for (const triple of pattern.triples) {
      if (isQleverContainsWord(triple.predicate)) {
        this.compileTextSearch(triple, graph, state, optional);
        continue;
      }
      for (const queryPattern of this.compileTriple(triple, graph, state, true)) {
        state.addPattern(queryPattern, optional);
      }
    }
  }

  private compileTextSearch(
    triple: Triple,
    graph: RdfQueryTermPattern | undefined,
    state: CompileState,
    optional: boolean,
  ): void {
    if (!state.allowTextSearch || optional || (!isImplicitQueryGraph(graph, state.basePath) && !isScopedUnionGraph(graph)) ||
      triple.subject.termType !== 'Variable' || triple.object.termType !== 'Literal' ||
      triple.object.datatype.value !== 'http://www.w3.org/2001/XMLSchema#string') {
      throw new UnsupportedSparqlQueryError('Text search needs a retrieval variable and string in the default BGP', {
        capability: 'sparql.query.text_search',
      });
    }
    state.query.textSearch ??= [];
    state.query.textSearch.push({
      query: triple.object.value,
      content: triple.subject.value,
      scope: {
        accessBasePath: state.basePath,
        sourcePrefix: state.basePath,
        ...(state.basePath.endsWith('/') ? {} : { allowedSources: [state.basePath] }),
      },
    });
  }

  private compileVectorSearch(
    state: CompileState,
    input: RdfNativeSparqlVectorQueryOptions,
    sourceUri?: string,
  ): void {
    const { basePath } = state;
    const text = state.query.textSearch?.[0];
    if (!state.allowTextSearch || (state.query.textSearch?.length ?? 0) > 1) {
      throw new UnsupportedSparqlQueryError('Vector search needs the default dataset and at most one text retrieval pattern', {
        capability: 'sparql.query.vector_search',
      });
    }
    const retrieval = input.retrievalPointVariable?.replace(/^[?$]/, '');
    const resource = input.resourceVariable?.replace(/^[?$]/, '');
    if ((!retrieval && !resource) || !input.embedding.length || !input.embedding.every(Number.isFinite)) {
      throw new TypeError('SPARQL vector search requires a finite embedding and a retrieval or resource variable');
    }
    const exactSourceAllowed = sourceUri !== undefined && sourceUri.startsWith(basePath) &&
      (basePath.endsWith('/') || sourceUri === basePath);
    const scope = {
      accessBasePath: basePath,
      sourcePrefix: basePath,
      ...(basePath.endsWith('/') ? {} : { allowedSources: [basePath] }),
      ...(!text && sourceUri !== undefined ? { allowedSources: exactSourceAllowed ? [sourceUri] : [] } : {}),
    };
    const sourceKey = '__rdf_search#source';
    const retrievalPoint = '__rdf_search#point';
    if (text) {
      text.source = resource;
      text.sourceKey = sourceKey;
      text.retrievalPoint = retrievalPoint;
    }
    state.query.vectorSearch = [{
      embedding: input.embedding,
      metric: input.metric,
      vectorProvider: input.provider,
      vectorModel: input.model,
      vectorModelVersion: input.modelVersion,
      vectorInputKind: input.inputKind,
      vectorProjectionPolicyVersion: input.projectionPolicyVersion,
      limit: input.limit,
      threshold: input.threshold,
      scope,
      ...(text ? { sourceKey, retrievalPoint } : { source: resource }),
      ...(retrieval && retrieval !== text?.content ? { content: retrieval } : {}),
    }];
  }

  private compileGraphPattern(
    pattern: GraphPattern,
    state: CompileState,
    optional: boolean,
    namedGraphScope?: RdfQueryTermPattern,
  ): void {
    const graph = this.compileScopedGraphTerm(pattern.name, state.basePath, namedGraphScope);
    if (graph === null) {
      state.addImpossibleGraphPattern(optional);
      return;
    }
    if (!pattern.patterns.some(requiresActiveGraphTriples) || pattern.patterns.some(containsSubquery)) {
      const branch = this.compileGraphGroup(pattern, graph, state, namedGraphScope);
      if (optional) state.addOptionalUnion([branch], true);
      else state.addUnion([branch], true);
      return;
    }
    this.namedPathGraphs.add(graph);
    if (pattern.name.termType === 'Variable') {
      const graphScopeFilter: RdfQueryFilter = namedGraphScope
        ? {
          variable: pattern.name.value,
          operator: '$in',
          values: this.graphScopeFilterValues(namedGraphScope),
        }
        : {
          variable: pattern.name.value,
          operator: '$startsWith',
          value: state.basePath,
        };
      if (optional) {
        state.addOptionalFilters([graphScopeFilter]);
      } else {
        state.query.filters?.push(graphScopeFilter);
      }
    }
    this.compilePatterns(pattern.patterns, graph, state, optional, namedGraphScope);
  }

  private compileGraphGroup(
    pattern: GraphPattern,
    graph: RdfQueryTermPattern,
    state: CompileState,
    namedGraphScope?: RdfQueryTermPattern,
  ): RdfUnionQueryBranch {
    this.namedPathGraphs.add(ACTIVE_GRAPH);
    const { query: body } = this.compileWithDataset({
      type: 'query',
      queryType: 'SELECT',
      variables: [new Wildcard()],
      prefixes: {},
      where: pattern.patterns,
      base: state.expressionBase,
    }, state.basePath, {}, ACTIVE_GRAPH, namedGraphScope);
    const variable = GRAPH_CATALOG_VARIABLE;
    const filters: RdfQueryFilter[] = [{ variable, operator: '$startsWith', value: state.basePath }];
    if (namedGraphScope) {
      filters.push({ variable, operator: '$in', values: this.graphScopeFilterValues(namedGraphScope) });
    }
    if (!isCompiledVariable(graph)) {
      filters.push({ variable, operator: '$eq', value: graph as Term });
    }
    return {
      patterns: [],
      graphGroup: {
        catalog: { patterns: [{ graph: rdfVar(variable) }], filters, select: [variable], distinct: true },
        body,
        ...(isCompiledVariable(graph) ? { graphVariable: graph.variable } : {}),
      },
    };
  }

  private compileScopedGraphTerm(
    term: IriTerm | VariableTerm,
    basePath: string,
    namedGraphScope?: RdfQueryTermPattern,
  ): RdfQueryTermPattern | null {
    const graph = this.compileGraphTerm(term, basePath);
    if (!namedGraphScope) {
      return graph;
    }
    if (graph === null) {
      return null;
    }
    if (term.termType === 'Variable') {
      return graph;
    }
    return this.graphScopeContains(namedGraphScope, graph as Term) ? graph : null;
  }

  private graphScopeContains(scope: RdfQueryTermPattern, graph: Term): boolean {
    if (isCompiledVariable(scope)) {
      return false;
    }
    if (isRdfJsTerm(scope)) {
      return termToId(scope as any) === termToId(graph as any);
    }
    const values = (scope as { $in?: unknown }).$in;
    return Array.isArray(values) && values.some((value) => (
      value && typeof value === 'object' && 'termType' in value && termToId(value as any) === termToId(graph as any)
    ));
  }

  private graphScopeFilterValues(scope: RdfQueryTermPattern): Term[] {
    if (isCompiledVariable(scope)) {
      throw new UnsupportedSparqlQueryError('GRAPH variable dataset scope');
    }
    if (isRdfJsTerm(scope)) {
      return [scope as Term];
    }
    const values = (scope as { $in?: unknown }).$in;
    if (Array.isArray(values) && values.every((value) => value && typeof value === 'object' && 'termType' in value)) {
      return values as Term[];
    }
    throw new UnsupportedSparqlQueryError('GRAPH variable dataset scope');
  }

  private compileBind(pattern: BindPattern, basePath: string): { variable: string; expression: RdfBindExpression } {
    return {
      variable: pattern.variable.value,
      expression: this.compileBindExpression(pattern.expression, basePath),
    };
  }

  private compileBindExpression(expression: Expression, basePath: string): RdfBindExpression {
    return this.compileBindLikeExpression(expression, basePath, 'BIND');
  }

  private compileBindLikeExpression(expression: Expression, basePath: string, label: string): RdfBindExpression {
    const normalized = this.normalizeFunctionCallExpression(expression);
    if (isRdfTermExpression(normalized) && !isVariableTerm(normalized)) {
      return {
        type: 'term',
        term: normalized as unknown as Term,
      };
    }
    if (isVariableTerm(normalized)) {
      return {
        type: 'variable',
        variable: normalized.value,
      };
    }
    if (!isOperationExpression(normalized)) {
      throw new UnsupportedSparqlQueryError(`${label} expression`);
    }

    const operator = normalized.operator.toLowerCase();
    if (operator === 'in' || operator === 'notin') {
      return this.compileMembership(normalized, basePath, false);
    }
    if (isRdfScalarFunction(operator)) {
      if (!hasRdfScalarArity(operator, normalized.args.length)) {
        throw new UnsupportedSparqlQueryError(`${label} ${operator} argument count`);
      }
      return {
        type: 'scalar',
        functionName: operator,
        expressions: normalized.args.map((arg) => this.compileBindLikeExpression(this.expressionArg(arg), basePath, label)),
      };
    }
    if (operator === 'lcase' || operator === 'lower-case') {
      return {
        type: 'lowerCase',
        expression: this.compileBindExpression(this.expressionArg(normalized.args[0]), basePath),
      };
    }
    if (operator === 'ucase' || operator === 'upper-case') {
      return {
        type: 'upperCase',
        expression: this.compileBindExpression(this.expressionArg(normalized.args[0]), basePath),
      };
    }
    if (operator === 'coalesce') {
      return {
        type: 'coalesce',
        expressions: normalized.args.map((arg: Expression | Pattern) => (
          this.compileBindExpression(this.expressionArg(arg), basePath)
        )),
      };
    }
    if (operator === 'if') {
      return {
        type: 'if',
        condition: this.compileBindLikeExpression(this.expressionArg(normalized.args[0]), basePath, 'IF condition'),
        then: this.compileBindExpression(this.expressionArg(normalized.args[1]), basePath),
        else: this.compileBindExpression(this.expressionArg(normalized.args[2]), basePath),
      };
    }
    if (operator === 'substr' || operator === 'substring') {
      return {
        type: 'substring',
        expression: this.compileBindExpression(this.expressionArg(normalized.args[0]), basePath),
        start: this.compileBindExpression(this.expressionArg(normalized.args[1]), basePath),
        ...(normalized.args[2] === undefined
          ? {}
          : { length: this.compileBindExpression(this.expressionArg(normalized.args[2]), basePath) }),
      };
    }
    if (operator === 'concat') {
      return {
        type: 'concat',
        expressions: normalized.args.map((arg: Expression | Pattern) => (
          this.compileBindExpression(this.expressionArg(arg), basePath)
        )),
      };
    }
    if (operator === 'iri' || operator === 'uri') {
      return {
        type: 'iri',
        expression: this.compileBindExpression(this.expressionArg(normalized.args[0]), basePath),
        base: basePath,
      };
    }
    if (operator === 'strdt') {
      return {
        type: 'strdt',
        lexical: this.compileBindExpression(this.expressionArg(normalized.args[0]), basePath),
        datatype: this.compileBindExpression(this.expressionArg(normalized.args[1]), basePath),
      };
    }
    if (operator === 'strlang') {
      return {
        type: 'strlang',
        lexical: this.compileBindExpression(this.expressionArg(normalized.args[0]), basePath),
        language: this.compileBindExpression(this.expressionArg(normalized.args[1]), basePath),
      };
    }

    throw new UnsupportedSparqlQueryError(`${label} ${operator}`);
  }

  private compileTriple(
    triple: Triple,
    graph: RdfQueryTermPattern | undefined,
    state: CompileState,
    existentialBlankNodes = false,
  ): RdfQueryPattern[] {
    const queryTerm = (term: SparqlTerm) => existentialBlankNodes && term.termType === 'BlankNode'
      ? rdfVar(`__rdf_blank#${term.value}`)
      : this.compileTerm(term);
    const subject = queryTerm(triple.subject);
    const object = queryTerm(triple.object);
    const pathPatterns = this.compilePropertyPath(triple.predicate, subject, object, graph, state);
    if (pathPatterns) {
      return pathPatterns;
    }
    if (!isSimpleTerm(triple.predicate)) {
      throw new UnsupportedSparqlQueryError('Property paths');
    }
    return [{
      graph,
      subject,
      predicate: this.compileTerm(triple.predicate),
      object,
    }];
  }

  private compilePropertyPath(
    predicate: Triple['predicate'],
    subject: RdfQueryTermPattern,
    object: RdfQueryTermPattern,
    graph: RdfQueryTermPattern | undefined,
    state: CompileState,
  ): RdfQueryPattern[] | null {
    if (isSimpleTerm(predicate)) {
      return null;
    }
    const alternative = this.flattenFixedAlternativePath(predicate);
    if (alternative) {
      const predicateMatch = { $in: alternative.predicates.map((entry) => entry as unknown as Term) };
      return [
        alternative.inverse
          ? {
              graph,
              subject: object,
              predicate: predicateMatch,
              object: subject,
            }
          : {
              graph,
              subject,
              predicate: predicateMatch,
              object,
            },
      ];
    }
    const segments = this.flattenFixedLengthPath(predicate);
    if (!segments) {
      return [{
        graph, subject, object, path: this.compilePathExpression(predicate),
        ...(graph && this.namedPathGraphs.has(graph) ? { pathNamedGraph: true } : {}),
      }];
    }
    if (segments.length === 0) {
      throw new UnsupportedSparqlQueryError('Empty property paths');
    }

    const patterns: RdfQueryPattern[] = [];
    let currentSubject = subject;
    for (const [index, segment] of segments.entries()) {
      const isLast = index === segments.length - 1;
      const currentObject = isLast ? object : state.nextPathJoinVariable();
      const predicate = this.compilePathSegmentPredicate(segment);
      patterns.push(segment.inverse
        ? {
            graph,
            subject: currentObject,
            predicate,
            object: currentSubject,
          }
        : {
            graph,
            subject: currentSubject,
            predicate,
            object: currentObject,
          });
      currentSubject = currentObject;
    }
    return patterns;
  }

  private compilePathSegmentPredicate(segment: FixedPathSegment): RdfQueryTermPattern {
    return segment.predicates.length === 1
      ? segment.predicates[0] as unknown as Term
      : { $in: segment.predicates.map((entry) => entry as unknown as Term) };
  }

  private compilePathExpression(path: IriTerm | PropertyPath, reverse = false): RdfPropertyPath {
    if (isNamedNodeTerm(path)) return { type: 'edge', predicate: path.value, reverse };
    const first = path.items[0];
    switch (path.pathType) {
      case '^':
        return this.compilePathExpression(first, !reverse);
      case '|':
        return { type: 'alternative', items: path.items.map((item) => this.compilePathExpression(item, reverse)) };
      case '/': {
        const items = reverse ? [...path.items].reverse() : path.items;
        return { type: 'sequence', items: items.map((item) => this.compilePathExpression(item, reverse)) };
      }
      case '?':
      case '*':
      case '+':
        return {
          type: 'repeat',
          minimum: path.pathType === '+' ? 1 : 0,
          ...(path.pathType === '?' ? { maximum: 1 } : {}),
          item: this.compilePathExpression(first, reverse),
        };
      case '!': {
        const excluded: RdfPropertyPath & { type: 'negated' } = { type: 'negated' };
        const items = !isNamedNodeTerm(first) && first.pathType === '|' ? first.items : path.items;
        for (const item of items) {
          const reversed = !isNamedNodeTerm(item);
          const term = isNamedNodeTerm(item) ? item : item.pathType === '^' ? item.items[0] : undefined;
          if (!term || !isNamedNodeTerm(term)) throw new UnsupportedSparqlQueryError('Malformed negated property set');
          const direction = reversed === reverse ? 'forward' : 'reverse';
          (excluded[direction] ??= []).push(term.value);
        }
        return excluded;
      }
      default:
        throw new UnsupportedSparqlQueryError('Unsupported property path operator');
    }
  }

  private flattenFixedLengthPath(path: PropertyPath): FixedPathSegment[] | null {
    return this.flattenFixedLengthPathItem(path, false);
  }

  private flattenFixedAlternativePath(path: PropertyPath): FixedAlternativePath | null {
    return this.flattenFixedAlternativePathItem(path, false);
  }

  private flattenFixedAlternativePathItem(item: IriTerm | PropertyPath, inverse: boolean): FixedAlternativePath | null {
    if (isNamedNodeTerm(item)) {
      return null;
    }
    if (item.pathType === '^' && item.items.length === 1) {
      return this.flattenFixedAlternativePathItem(item.items[0], !inverse);
    }
    if (item.pathType !== '|') {
      return null;
    }

    const predicates: IriTerm[] = [];
    for (const nestedItem of item.items) {
      if (!isNamedNodeTerm(nestedItem)) {
        return null;
      }
      predicates.push(nestedItem as IriTerm);
    }
    return predicates.length > 0 && new Set(predicates.map((predicate) => predicate.value)).size === predicates.length
      ? { predicates, inverse }
      : null;
  }

  private flattenFixedLengthPathItem(item: IriTerm | PropertyPath, inverse: boolean): FixedPathSegment[] | null {
    if (isNamedNodeTerm(item)) {
      return [{ predicates: [item as IriTerm], inverse }];
    }
    if (item.pathType === '^' && item.items.length === 1) {
      return this.flattenFixedLengthPathItem(item.items[0], !inverse);
    }
    if (item.pathType === '|') {
      const predicates: IriTerm[] = [];
      for (const nestedItem of item.items) {
        if (!isNamedNodeTerm(nestedItem)) {
          return null;
        }
        predicates.push(nestedItem as IriTerm);
      }
      return predicates.length > 0 && new Set(predicates.map((predicate) => predicate.value)).size === predicates.length
        ? [{ predicates, inverse }]
        : null;
    }
    if (item.pathType !== '/') {
      return null;
    }

    const items = inverse ? [...item.items].reverse() : item.items;
    const segments: FixedPathSegment[] = [];
    for (const nestedItem of items) {
      const nested = this.flattenFixedLengthPathItem(nestedItem, inverse);
      if (!nested) {
        return null;
      }
      segments.push(...nested);
    }
    return segments;
  }

  private compileGraphTerm(term: IriTerm | VariableTerm, basePath: string): RdfQueryTermPattern | null {
    if (term.termType === 'Variable') {
      return rdfVar(term.value);
    }
    if (!term.value.startsWith(basePath)) {
      return null;
    }
    return term as unknown as Term;
  }

  private compileTerm(term: SparqlTerm): RdfQueryTermPattern {
    if (term.termType === 'Variable') {
      return rdfVar(term.value);
    }
    if (term.termType === 'Quad') {
      throw new UnsupportedSparqlQueryError('RDF-star terms');
    }
    return term as unknown as Term;
  }

  public materializeConstruct(template: RdfConstructTemplate[], rows: RdfBindingRow[], graph?: Term): Quad[] {
    return this.materializeTemplate(
      template.map((triple) => ({
        ...triple,
        graph: graph ?? DataFactory.defaultGraph(),
      })),
      rows,
      template.some(({ subject, object }) => this.isTemplateBlankNode(subject) || this.isTemplateBlankNode(object)),
    );
  }

  public materializeDeleteWhere(template: RdfSparqlUpdateTemplate[], rows: RdfBindingRow[]): Quad[] {
    return this.materializeTemplate(template, rows);
  }

  private isTemplateBlankNode(term: RdfQueryTermPattern): term is Term & { termType: 'BlankNode' } {
    return isRdfJsTerm(term) && term.termType === 'BlankNode';
  }

  private materializeTemplate(template: RdfSparqlUpdateTemplate[], rows: RdfBindingRow[], freshBlankNodes = false): Quad[] {
    const quads: Quad[] = [];
    const seen = new Set<string>();
    const boundBlankNodes = new Set<string>();
    if (freshBlankNodes) {
      for (const row of rows) {
        for (const term of Object.values(row)) {
          if (term.termType === 'BlankNode') boundBlankNodes.add(term.value);
        }
      }
    }
    for (const row of rows) {
      // A label denotes one node within a solution, with fresh nodes for every solution.
      const generated = new Map<string, Term>();
      const resolve = (term: RdfQueryTermPattern): Term | undefined => {
        if (!freshBlankNodes || !this.isTemplateBlankNode(term)) return this.resolveTemplateTerm(term, row);
        const previous = generated.get(term.value);
        if (previous) return previous;
        let node = DataFactory.blankNode();
        while (boundBlankNodes.has(node.value)) node = DataFactory.blankNode();
        generated.set(term.value, node);
        return node;
      };
      for (const triple of template) {
        const graph = resolve(triple.graph);
        const subject = resolve(triple.subject);
        const predicate = resolve(triple.predicate);
        const object = resolve(triple.object);
        if (!graph || !subject || !predicate || !object) {
          continue;
        }
        if (graph.termType !== 'NamedNode' && graph.termType !== 'DefaultGraph') {
          continue;
        }
        if (subject.termType !== 'NamedNode' && subject.termType !== 'BlankNode') {
          continue;
        }
        if (predicate.termType !== 'NamedNode') {
          continue;
        }
        if (object.termType === 'DefaultGraph') {
          continue;
        }
        const quad = DataFactory.quad(subject as any, predicate as any, object as any, graph as any) as unknown as Quad;
        const key = [quad.subject, quad.predicate, quad.object, quad.graph].map((term) => termToId(term as any)).join('\u001f');
        if (!seen.has(key)) {
          seen.add(key);
          quads.push(quad);
        }
      }
    }
    return quads;
  }

  private compileConstructTemplate(query: ConstructQuery): RdfConstructTemplate[] {
    if (!query.template || query.template.length === 0) {
      throw new UnsupportedSparqlQueryError('CONSTRUCT without template');
    }
    return query.template.map((triple) => {
      if (!isSimpleTerm(triple.predicate)) {
        throw new UnsupportedSparqlQueryError('CONSTRUCT property paths');
      }
      if (triple.predicate.termType !== 'NamedNode' && triple.predicate.termType !== 'Variable') {
        throw new UnsupportedSparqlQueryError('CONSTRUCT predicates must be IRIs or variables');
      }
      return {
        subject: this.compileTerm(triple.subject),
        predicate: this.compileTerm(triple.predicate),
        object: this.compileTerm(triple.object),
      };
    });
  }

  private compileDescribeTargets(query: DescribeQuery, rdfQuery: RdfQuery): RdfQueryTermPattern[] {
    if (query.variables.length === 1 && query.variables[0] instanceof Wildcard) {
      const variables = visibleSelectVariables(query);
      if (variables.length === 0) {
        throw new UnsupportedSparqlQueryError('DESCRIBE wildcard without visible variables');
      }
      const unboundVariable = variables.find((variable) => !queryBindsVariableInRequiredShape(rdfQuery, variable));
      if (unboundVariable) {
        throw new UnsupportedSparqlQueryError('DESCRIBE wildcard variables must be bound by required embedded query patterns');
      }
      return variables.map((variable) => rdfVar(variable));
    }

    const targets = query.variables.map((target) => {
      if (target.termType === 'Variable') {
        if (!queryBindsVariableInRequiredShape(rdfQuery, target.value)) {
          throw new UnsupportedSparqlQueryError('DESCRIBE variables must be bound by required embedded query patterns');
        }
        return rdfVar(target.value);
      }
      if (target.termType === 'NamedNode') {
        return target as unknown as Term;
      }
      throw new UnsupportedSparqlQueryError('DESCRIBE targets must be IRIs or bound variables locally');
    });

    if (targets.length === 0) {
      throw new UnsupportedSparqlQueryError('DESCRIBE without targets');
    }
    return targets;
  }

  private resolveTemplateTerm(term: RdfQueryTermPattern, row: RdfBindingRow): Term | undefined {
    if (isCompiledVariable(term)) {
      return row[term.variable];
    }
    return term as Term;
  }

  private compileSelectVariables(query: SelectQuery, state: CompileState): string[] {
    const rdfQuery = state.query;
    if (query.variables.length === 1 && query.variables[0] instanceof Wildcard) {
      if ((rdfQuery.groupBy?.length ?? 0) > 0) {
        throw new UnsupportedSparqlQueryError('Wildcard grouped SELECT');
      }
      return visibleSelectVariables(query);
    }

    const variables: string[] = [];
    const visibleVariables = visibleSelectVariables(query);
    state.setVisibleSolutionVariables(visibleVariables);
    const grouped = Boolean(rdfQuery.groupBy?.length)
      || query.variables.some((item) => isVariableExpression(item) && containsAggregateExpression(item.expression))
      || (query.having ?? []).some(containsAggregateExpression)
      || (query.order ?? []).some(({ expression }) => containsAggregateExpression(expression));
    for (const variable of query.variables) {
      if (isSelectVariableTerm(variable)) {
        variables.push(variable.value);
        continue;
      }
      if (!isVariableExpression(variable)) {
        throw new UnsupportedSparqlQueryError('Wildcard mixed with explicit SELECT projections');
      }

      if (!isAggregateExpression(variable.expression)) {
        const alias = variable.variable.value;
        if (
          variables.includes(alias)
            || visibleVariables.includes(alias)
            || (rdfQuery.binds ?? []).some((bind) => bind.variable === alias)
            || (rdfQuery.postOptionalBinds ?? []).some((bind) => bind.variable === alias)
        ) {
          throw new UnsupportedSparqlQueryError('SELECT expression alias is already bound locally');
        }
        const bind = {
          variable: alias,
          expression: this.compileSelectProjectionExpression(this.liftAggregateExpressions(variable.expression, state), state.expressionBase),
        };
        if (grouped || rdfQuery.trailingValues?.length) state.addResultBind(bind);
        else this.addSolutionBind(state, bind);
        variables.push(alias);
        continue;
      }

      const aggregate = variable.expression;
      const compiledAggregate = this.compileAggregateProjection(aggregate, variable.variable.value, state);
      rdfQuery.aggregates = [...(rdfQuery.aggregates ?? []), compiledAggregate];
      rdfQuery.aggregate ??= compiledAggregate;
      variables.push(variable.variable.value);
    }
    if (grouped) this.assertGroupProjection(query, rdfQuery);
    return variables;
  }

  private compileAggregateProjection(
    aggregate: AggregateExpression,
    as: string,
    state: CompileState,
  ): RdfQueryAggregate {
    const type = this.aggregateType(aggregate.aggregation);
    const aggregateExpression = aggregate.expression;
    if (type !== 'count' && isWildcardTerm(aggregateExpression)) {
      throw new UnsupportedSparqlQueryError(`${type.toUpperCase()}(*)`);
    }
    let variable: string | undefined;
    if (!isWildcardTerm(aggregateExpression)) {
      if (isVariableTerm(aggregateExpression)) {
        variable = aggregateExpression.value;
      } else {
        variable = state.nextAggregateInputVariable();
        state.addPostOptionalBind({
          variable,
          expression: this.compileBindLikeExpression(aggregateExpression, state.expressionBase, 'Aggregate input'),
        });
      }
    }
    return {
      type,
      as,
      variable,
      distinct: aggregate.distinct,
      ...(type === 'group_concat' ? { separator: aggregate.separator ?? ' ' } : {}),
      ...(type !== 'count' ? { sparqlSemantics: true } : {}),
      ...(type === 'count' && aggregate.distinct && !variable
        ? { distinctVariables: state.visibleSolutionVariables }
        : {}),
    };
  }

  private aggregateType(aggregation: string): RdfQueryAggregate['type'] {
    switch (aggregation.toLowerCase()) {
      case 'count':
      case 'sum':
      case 'avg':
      case 'min':
      case 'max':
      case 'sample':
      case 'group_concat':
        return aggregation.toLowerCase() as RdfQueryAggregate['type'];
      default:
        throw new UnsupportedSparqlQueryError(`Aggregate ${aggregation}`);
    }
  }

  private compileSelectProjectionExpression(expression: Expression, basePath: string): RdfBindExpression {
    return this.compileBindLikeExpression(expression, basePath, 'SELECT projection');
  }

  private compileGroupBy(group: Grouping[], state: CompileState): string[] | undefined {
    if (group.length === 0) {
      return undefined;
    }
    const groupBy: string[] = [];
    group.forEach((entry, index) => {
      if (isVariableTerm(entry.expression)) {
        const groupVariable = entry.variable?.value ?? entry.expression.value;
        groupBy.push(groupVariable);
        if (entry.variable && entry.variable.value !== entry.expression.value) {
          this.addSolutionBind(state, {
            variable: entry.variable.value,
            expression: {
              type: 'variable',
              variable: entry.expression.value,
            },
          });
        }
        return;
      }

      const groupVariable = entry.variable?.value ?? state.nextGroupVariable(index);
      this.addSolutionBind(state, {
        variable: groupVariable,
        expression: this.compileGroupByExpression(entry.expression, state.expressionBase),
      });
      groupBy.push(groupVariable);
    });
    state.query.groupBy = groupBy;
    return groupBy;
  }

  private compileGroupByExpression(expression: Expression, basePath: string): RdfBindExpression {
    return this.compileBindLikeExpression(expression, basePath, 'GROUP BY');
  }

  private compileHaving(having: Expression[], state: CompileState): RdfQueryFilter[] | undefined {
    if (having.length === 0) {
      return undefined;
    }
    const filters = having.flatMap((expression) => this.compileHavingFilter(expression, state));
    return filters.length > 0 ? filters : undefined;
  }

  private compileHavingFilter(expression: Expression, state: CompileState): RdfQueryFilter[] {
    const normalized = this.normalizeFunctionCallExpression(expression);
    if (!isOperationExpression(normalized)) {
      throw new UnsupportedSparqlQueryError('Only simple HAVING operations are supported locally');
    }
    const operator = normalized.operator.toLowerCase();
    if (operator === '&&') {
      return normalized.args.flatMap((arg: Expression | Pattern) => this.compileHavingFilter(this.expressionArg(arg), state));
    }
    const binary = this.binaryFilter(operator);
    if (!binary) {
      throw new UnsupportedSparqlQueryError(`HAVING ${operator}`);
    }

    return [this.compileHavingBinaryFilter(binary, normalized.args[0], normalized.args[1], state)];
  }

  private compileHavingBinaryFilter(
    operator: RdfQueryFilterOperator,
    left: Expression | Pattern | undefined,
    right: Expression | Pattern | undefined,
    state: CompileState,
  ): RdfQueryFilter {
    const leftExpression = this.expressionArg(left);
    const rightExpression = this.expressionArg(right);
    const leftAggregate = this.havingAggregateVariableOrUndefined(leftExpression, state);
    if (leftAggregate) {
      return {
        variable: leftAggregate,
        operator,
        value: this.filterValue(rightExpression),
      };
    }
    const rightAggregate = this.havingAggregateVariableOrUndefined(rightExpression, state);
    if (rightAggregate) {
      return {
        variable: rightAggregate,
        operator: this.reverseBinaryFilter(operator),
        value: this.filterValue(leftExpression),
      };
    }
    throw new UnsupportedSparqlQueryError('HAVING must compare one aggregate with one RDF term locally');
  }

  private havingAggregateVariableOrUndefined(expression: Expression, state: CompileState): string | undefined {
    const rdfQuery = state.query;
    const aggregates = rdfQuery.aggregates ?? (rdfQuery.aggregate ? [rdfQuery.aggregate] : []);
    if (isVariableExpressionTerm(expression)) {
      return aggregates.some((aggregate) => aggregate.as === expression.value) ? expression.value : undefined;
    }
    if (!isAggregateExpression(expression)) {
      return undefined;
    }
    return this.registerAggregateExpression(expression, state);
  }

  private registerAggregateExpression(expression: AggregateExpression, state: CompileState): string {
    const rdfQuery = state.query;
    const aggregates = rdfQuery.aggregates ?? (rdfQuery.aggregate ? [rdfQuery.aggregate] : []);
    const type = this.aggregateType(expression.aggregation);
    const aggregateExpression = expression.expression;
    const wildcard = isWildcardTerm(aggregateExpression);
    const variable = !wildcard && isVariableTerm(aggregateExpression) ? aggregateExpression.value : undefined;
    const matchingAggregate = aggregates.find((aggregate) => (
      (wildcard || variable !== undefined) && type === aggregate.type
        && variable === aggregate.variable
        && expression.distinct === Boolean(aggregate.distinct)
        && (type !== 'group_concat' || (expression.separator ?? ' ') === (aggregate.separator ?? ' '))
    ));
    if (matchingAggregate) {
      return matchingAggregate.as;
    }
    const hiddenAggregate = this.compileAggregateProjection(expression, state.nextAggregateExpressionVariable(), state);
    rdfQuery.aggregates = [...(rdfQuery.aggregates ?? []), hiddenAggregate];
    return hiddenAggregate.as;
  }

  private assertGroupProjection(query: SelectQuery, rdfQuery: RdfQuery): void {
    const groupBy = rdfQuery.groupBy ?? [];
    const groupableVariables = new Set([
      ...variablesBoundByRequiredShape(rdfQuery),
      ...(rdfQuery.postOptionalBinds ?? []).map((bind) => bind.variable),
      ...variablesBoundByNestedOptionalGroups(rdfQuery.optional ?? []),
    ]);
    if (groupBy.some((variableName) => !groupableVariables.has(variableName))) {
      throw new UnsupportedSparqlQueryError('GROUP BY variables must come from required BGP patterns or local binds');
    }

    const groupVariables = new Set([...groupBy, ...variablesInValuesSources(rdfQuery.trailingValues ?? [])]);
    for (const variable of query.variables) {
      if (isSelectVariableTerm(variable) && !groupVariables.has(variable.value)) {
        throw new UnsupportedSparqlQueryError('Grouped SELECT variables must be present in GROUP BY or trailing VALUES');
      }
    }
  }

  private liftAggregateExpressions(expression: Expression, state: CompileState): Expression {
    if (isAggregateExpression(expression)) {
      return DataFactory.variable(this.registerAggregateExpression(expression, state)) as VariableTerm;
    }
    if (isFunctionCallExpression(expression)) {
      return { ...expression, args: expression.args.map((arg) => this.liftAggregateExpressions(arg, state)) };
    }
    if (isOperationExpression(expression)) {
      return { ...expression, args: expression.args.map((arg) => Array.isArray(arg)
        ? arg.map((item) => this.liftAggregateExpressions(this.expressionArg(item), state))
        : isPattern(arg) ? arg : this.liftAggregateExpressions(arg, state)) };
    }
    return expression;
  }

  private compileOrder(order: Ordering[], state: CompileState): RdfQuery['orderBy'] {
    if (order.length === 0) {
      return undefined;
    }
    return order.map((entry, index) => {
      if (isVariableTerm(entry.expression)) {
        return {
          variable: entry.expression.value,
          direction: entry.descending ? 'desc' : 'asc',
          rdfTermOrder: true,
        };
      }
      const orderVariable = state.nextOrderVariable(index);
      const expression = this.liftAggregateExpressions(entry.expression, state);
      const bind = { variable: orderVariable, expression: this.compileOrderExpression(expression, state.expressionBase) };
      if (state.query.groupBy?.length || state.query.aggregates?.length || state.query.trailingValues?.length) {
        state.addResultBind(bind);
      } else {
        this.addSolutionBind(state, bind);
      }
      return {
        variable: orderVariable,
        direction: entry.descending ? 'desc' : 'asc',
        rdfTermOrder: true,
      };
    });
  }

  private addSolutionBind(state: CompileState, bind: RdfQueryBind): void {
    const optionalVariables = new Set(variablesBoundByNestedOptionalGroups(state.query.optional ?? []));
    const dependsOnOptionalVariable = variablesInBindExpression(bind.expression)
      .some((variableName) => optionalVariables.has(variableName));
    if (state.hasOrderedBind || state.query.unions?.length || dependsOnOptionalVariable) {
      state.addPostOptionalBind(bind);
      return;
    }
    state.addBind(bind, false);
  }

  private compileOrderExpression(expression: Expression, basePath: string): RdfBindExpression {
    return this.compileBindLikeExpression(expression, basePath, 'ORDER BY');
  }

  private compileFilter(expression: Expression, basePath: string): RdfQueryFilter[] {
    try {
      return this.compileIndexedFilter(expression, basePath);
    } catch (error) {
      if (!(error instanceof UnsupportedSparqlQueryError)) throw error;
      try {
        return [{ operator: '$expression', variable: '', expression: this.compileBindLikeExpression(expression, basePath, 'FILTER') }];
      } catch (expressionError) {
        if (!(expressionError instanceof UnsupportedSparqlQueryError)) throw expressionError;
        throw error;
      }
    }
  }

  private compileIndexedFilter(expression: Expression, basePath: string): RdfQueryFilter[] {
    const normalizedExpression = this.normalizeFunctionCallExpression(expression);
    if (!isOperationExpression(expression)) {
      if (!normalizedExpression || !isOperationExpression(normalizedExpression)) {
        throw new UnsupportedSparqlQueryError('Only simple FILTER operations are supported locally');
      }
      expression = normalizedExpression;
    } else {
      expression = normalizedExpression as OperationExpression;
    }

    const operator = expression.operator.toLowerCase();
    if (operator === '&&') {
      return expression.args.flatMap((arg: Expression | Pattern) => this.compileFilter(this.expressionArg(arg), basePath));
    }
    if (operator === '||') {
      return [this.compileOrFilter(expression, basePath)];
    }
    if (operator === 'bound') {
      return [{
        variable: this.expressionVariable(this.expressionArg(expression.args[0])),
        operator: '$bound',
        value: true,
      }];
    }
    const termTest = this.compileTermTestFilter(operator, expression);
    if (termTest) {
      return [termTest];
    }
    if (operator === '!' || operator === 'not') {
      return this.compileNegatedFilter(this.expressionArg(expression.args[0]), basePath);
    }
    if (operator === 'langmatches') {
      return [this.compileLangMatchesFilter(expression)];
    }

    const binary = this.binaryFilter(operator);
    if (binary) {
      return [this.compileBinaryFilter(binary, expression.args[0], expression.args[1])];
    }

    if (operator === 'in' || operator === 'notin') {
      return [{ operator: '$expression', variable: '', expression: this.compileMembership(expression, basePath, false) }];
    }

    const stringOperator = this.stringFilter(operator);
    if (stringOperator) {
      const [left, right, flags] = expression.args;
      const leftOperand = this.stringOperandVariable(this.expressionArg(left));
      return [{
        variable: leftOperand.variable,
        operator: stringOperator,
        operand: leftOperand.operand,
        value: this.literalString(this.expressionArg(right)),
        flags: operator === 'regex' && flags ? this.literalString(this.expressionArg(flags)) : undefined,
      }];
    }

    throw new UnsupportedSparqlQueryError(`FILTER ${operator}`);
  }

  private compileDisjunctiveFilterBranches(
    expression: Expression,
    graph: RdfQueryTermPattern | undefined,
    state: CompileState,
    namedGraphScope?: RdfQueryTermPattern,
  ): RdfUnionQueryBranch[] | undefined {
    const normalized = this.normalizeFunctionCallExpression(expression);
    if (!normalized || !isOperationExpression(normalized) || normalized.operator.toLowerCase() !== '||') {
      return undefined;
    }

    try {
      this.compileOrFilter(normalized, state.expressionBase);
      return undefined;
    } catch (error) {
      if (!(error instanceof UnsupportedSparqlQueryError)) {
        throw error;
      }
    }

    return this.flattenOrExpressions(normalized).map((branch) => {
      const branchState = new CompileState(state.basePath, state.expressionBase);
      const conditions = this.flattenLogicalExpressions(branch, '&&');
      this.compilePatterns(conditions.map((condition) => ({ type: 'filter', expression: condition })), graph,
        branchState, false, namedGraphScope);
      const { patterns, minus, exists, unions, filters } = branchState.query;
      return { patterns, minus, exists, unions, filters };
    });
  }

  private compileOrFilter(expression: OperationExpression, basePath: string): RdfQueryFilter {
    const branches = this.flattenOrExpressions(expression);
    let variable: string | undefined;
    let operand: RdfQueryFilter['operand'] = undefined;
    let operandInitialized = false;
    const values: RdfQueryFilterValue[] = [];
    const seen = new Set<string>();

    for (const branch of branches) {
      const filters = this.compileFilter(branch, basePath);
      if (filters.length !== 1) {
        throw new UnsupportedSparqlQueryError('FILTER OR only supports equality or IN branches on one variable locally');
      }

      const filter = filters[0];
      if (filter.operator !== '$eq' && filter.operator !== '$in') {
        throw new UnsupportedSparqlQueryError('FILTER OR only supports equality or IN branches on one variable locally');
      }
      if (variable && variable !== filter.variable) {
        throw new UnsupportedSparqlQueryError('FILTER OR branches must constrain the same variable locally');
      }
      if (operandInitialized && operand !== filter.operand) {
        throw new UnsupportedSparqlQueryError('FILTER OR branches must use the same operand locally');
      }
      variable = filter.variable;
      operand = filter.operand;
      operandInitialized = true;

      const branchValues = filter.operator === '$eq'
        ? filter.value === undefined ? [] : [filter.value]
        : filter.values ?? [];
      if (branchValues.length === 0) {
        throw new UnsupportedSparqlQueryError('FILTER OR branch without values');
      }
      for (const value of branchValues) {
        const key = this.filterValueKey(value);
        if (!seen.has(key)) {
          seen.add(key);
          values.push(value);
        }
      }
    }

    if (!variable || values.length === 0) {
      throw new UnsupportedSparqlQueryError('FILTER OR without equality branches');
    }
    return {
      variable,
      operator: '$in',
      operand,
      values,
    };
  }

  private flattenOrExpressions(expression: Expression): Expression[] {
    return this.flattenLogicalExpressions(expression, '||');
  }

  private flattenLogicalExpressions(expression: Expression, operator: '&&' | '||'): Expression[] {
    if (isOperationExpression(expression) && expression.operator.toLowerCase() === operator) {
      return expression.args.flatMap((arg: Expression | Pattern) => this.flattenLogicalExpressions(this.expressionArg(arg), operator));
    }
    return [expression];
  }

  private filterValueKey(value: RdfQueryFilterValue): string {
    if (value && typeof value === 'object' && 'termType' in value) {
      return `term:${termToId(value as any)}`;
    }
    return `${typeof value}:${String(value)}`;
  }

  private compileBinaryFilter(
    operator: RdfQueryFilterOperator,
    left: Expression | Pattern | undefined,
    right: Expression | Pattern | undefined,
  ): RdfQueryFilter {
    const leftExpression = this.expressionArg(left);
    const rightExpression = this.expressionArg(right);
    const leftStringLengthVariable = this.stringLengthVariableOrUndefined(leftExpression);
    const rightStringLengthVariable = this.stringLengthVariableOrUndefined(rightExpression);
    if (leftStringLengthVariable && rightStringLengthVariable) {
      return {
        variable: leftStringLengthVariable,
        operator,
        operand: 'stringLength',
        variable2: rightStringLengthVariable,
      };
    }
    if (leftStringLengthVariable) {
      return {
        variable: leftStringLengthVariable,
        operator,
        operand: 'stringLength',
        value: this.filterValue(rightExpression),
      };
    }
    if (rightStringLengthVariable) {
      return {
        variable: rightStringLengthVariable,
        operator: this.reverseBinaryFilter(operator),
        operand: 'stringLength',
        value: this.filterValue(leftExpression),
      };
    }
    const leftFunction = this.compileFunctionComparisonFilter(operator, leftExpression, rightExpression);
    if (leftFunction) {
      return leftFunction;
    }
    const rightFunction = this.compileFunctionComparisonFilter(this.reverseBinaryFilter(operator), rightExpression, leftExpression);
    if (rightFunction) {
      return rightFunction;
    }
    const leftStringOperand = this.stringOperandVariableOrUndefined(leftExpression);
    const rightStringOperand = this.stringOperandVariableOrUndefined(rightExpression);
    if (leftStringOperand && rightStringOperand) {
      if (leftStringOperand.operand !== rightStringOperand.operand) {
        throw new UnsupportedSparqlQueryError('FILTER string expression comparison must use matching operands locally');
      }
      return {
        variable: leftStringOperand.variable,
        operator,
        operand: leftStringOperand.operand,
        variable2: rightStringOperand.variable,
      };
    }
    if (leftStringOperand) {
      return {
        variable: leftStringOperand.variable,
        operator,
        operand: leftStringOperand.operand,
        value: this.literalString(rightExpression),
      };
    }
    if (rightStringOperand) {
      return {
        variable: rightStringOperand.variable,
        operator: this.reverseBinaryFilter(operator),
        operand: rightStringOperand.operand,
        value: this.literalString(leftExpression),
      };
    }
    const leftVariable = this.expressionVariableOrUndefined(leftExpression);
    const rightVariable = this.expressionVariableOrUndefined(rightExpression);

    if (leftVariable && !rightVariable) {
      return {
        variable: leftVariable,
        operator,
        value: this.filterValue(rightExpression),
      };
    }

    if (leftVariable && rightVariable) {
      return {
        variable: leftVariable,
        operator,
        variable2: rightVariable,
      };
    }

    if (rightVariable && !leftVariable) {
      return {
        variable: rightVariable,
        operator: this.reverseBinaryFilter(operator),
        value: this.filterValue(leftExpression),
      };
    }

    throw new UnsupportedSparqlQueryError('FILTER comparison must compare one variable with one RDF term locally');
  }

  private compileTermTestFilter(operator: string, expression: OperationExpression): RdfQueryFilter | null {
    switch (operator) {
      case 'isiri':
      case 'isuri':
        return {
          variable: this.expressionVariable(this.expressionArg(expression.args[0])),
          operator: '$termType',
          value: 'iri',
        };
      case 'isblank':
        return {
          variable: this.expressionVariable(this.expressionArg(expression.args[0])),
          operator: '$termType',
          value: 'blank',
        };
      case 'isliteral':
        return {
          variable: this.expressionVariable(this.expressionArg(expression.args[0])),
          operator: '$termType',
          value: 'literal',
        };
      case 'isnumeric':
        return {
          variable: this.expressionVariable(this.expressionArg(expression.args[0])),
          operator: '$termType',
          value: 'numeric',
        };
      case 'sameterm': {
        const leftExpression = this.expressionArg(expression.args[0]);
        const rightExpression = this.expressionArg(expression.args[1]);
        const leftVariable = this.expressionVariableOrUndefined(leftExpression);
        const rightVariable = this.expressionVariableOrUndefined(rightExpression);
        if (leftVariable && rightVariable) {
          return {
            variable: leftVariable,
            operator: '$sameTerm',
            variable2: rightVariable,
          };
        }
        if (leftVariable) {
          return {
            variable: leftVariable,
            operator: '$sameTerm',
            value: this.filterValue(rightExpression),
          };
        }
        if (rightVariable) {
          return {
            variable: rightVariable,
            operator: '$sameTerm',
            value: this.filterValue(leftExpression),
          };
        }
        throw new UnsupportedSparqlQueryError('sameTerm FILTER must compare at least one variable locally');
      }
      default:
        return null;
    }
  }

  private compileFunctionComparisonFilter(
    operator: RdfQueryFilterOperator,
    functionExpression: Expression,
    valueExpression: Expression,
  ): RdfQueryFilter | null {
    if (operator !== '$eq' && operator !== '$ne') {
      return null;
    }
    if (!isOperationExpression(functionExpression)) {
      return null;
    }
    const functionOperator = functionExpression.operator.toLowerCase();
    if (functionOperator === 'lang') {
      return {
        variable: this.expressionVariable(this.expressionArg(functionExpression.args[0])),
        operator: operator === '$eq' ? '$lang' : '$notLang',
        value: this.literalString(valueExpression),
      };
    }
    if (functionOperator === 'datatype') {
      const value = this.filterValue(valueExpression);
      if (!isNamedNodeTerm(value)) {
        throw new UnsupportedSparqlQueryError('DATATYPE FILTER value must be an IRI locally');
      }
      return {
        variable: this.expressionVariable(this.expressionArg(functionExpression.args[0])),
        operator: operator === '$eq' ? '$datatype' : '$notDatatype',
        value,
      };
    }
    return null;
  }

  private compileMembership(expression: OperationExpression, basePath: string, negated: boolean): RdfBindExpression {
    const [left, candidates] = expression.args;
    if (!Array.isArray(candidates)) throw new UnsupportedSparqlQueryError('IN expects an expression list');
    return {
      type: 'scalar',
      functionName: (expression.operator.toLowerCase() === 'notin') !== negated ? 'notin' : 'in',
      expressions: [this.expressionArg(left), ...candidates].map((item) =>
        this.compileBindLikeExpression(item, basePath, 'IN')),
    };
  }

  private stringLengthVariableOrUndefined(expression: Expression): string | undefined {
    const normalized = this.normalizeFunctionCallExpression(expression);
    if (!isOperationExpression(normalized) || normalized.operator.toLowerCase() !== 'strlen') {
      return undefined;
    }
    return this.stringOperandVariable(this.expressionArg(normalized.args[0])).variable;
  }

  private stringValueVariableOrUndefined(expression: Expression): string | undefined {
    const operand = this.stringOperandVariableOrUndefined(expression);
    return operand?.operand === 'stringValue' ? operand.variable : undefined;
  }

  private stringOperandVariable(expression: Expression): { variable: string; operand?: RdfQueryFilter['operand'] } {
    const stringOperand = this.stringOperandVariableOrUndefined(expression);
    if (stringOperand) {
      return stringOperand;
    }
    return {
      variable: this.expressionVariable(expression),
    };
  }

  private stringOperandVariableOrUndefined(expression: Expression): { variable: string; operand: RdfQueryFilter['operand'] } | undefined {
    if (isStrOperation(expression)) {
      return {
        variable: this.expressionVariable(this.expressionArg(expression.args[0])),
        operand: 'stringValue',
      };
    }
    const normalized = this.normalizeFunctionCallExpression(expression);
    if (!isOperationExpression(normalized)) {
      return undefined;
    }
    const operator = normalized.operator.toLowerCase();
    if (operator !== 'lcase' && operator !== 'lower-case' && operator !== 'ucase' && operator !== 'upper-case') {
      return undefined;
    }
    const innerOperand = this.stringOperandVariableOrUndefined(this.expressionArg(normalized.args[0]));
    if (!innerOperand || innerOperand.operand !== 'stringValue') {
      return undefined;
    }
    return {
      variable: innerOperand.variable,
      operand: operator === 'lcase' || operator === 'lower-case' ? 'lowerStringValue' : 'upperStringValue',
    };
  }

  private compileLangMatchesFilter(expression: OperationExpression): RdfQueryFilter {
    const langExpression = this.expressionArg(expression.args[0]);
    if (!isOperationExpression(langExpression) || langExpression.operator.toLowerCase() !== 'lang') {
      throw new UnsupportedSparqlQueryError('LANGMATCHES first argument must be LANG(?var) locally');
    }
    return {
      variable: this.expressionVariable(this.expressionArg(langExpression.args[0])),
      operator: '$langMatches',
      value: this.literalString(this.expressionArg(expression.args[1])),
    };
  }

  private compileValuesRows(rows: ValuePatternRow[], state: CompileState, optional = false): void {
    state.addValuesSource(this.compileValuesSource(rows), optional);
  }

  private compileValuesSource(rows: ValuePatternRow[]): RdfValuesBindingSource {
    const keys = unique(rows.flatMap((row) => Object.keys(row))).sort();
    const variables = keys.map((key) => key.replace(/^\?/u, ''));
    return {
      variables,
      rows: rows.map((row) => {
        const binding: RdfBindingRow = {};
        keys.forEach((key, index) => {
          const expression = row[key];
          if (expression) {
            binding[variables[index]] = this.valuesTerm(expression as Expression);
          }
        });
        return binding;
      }),
    };
  }

  private valuesTerm(expression: Expression): Term {
    const value = this.filterValue(expression);
    if (!isRdfJsTerm(value)) {
      throw new UnsupportedSparqlQueryError('VALUES rows must contain RDF terms locally');
    }
    return value;
  }

  private compileNegatedFilter(expression: Expression, basePath: string): RdfQueryFilter[] {
    if (!isOperationExpression(expression)) {
      throw new UnsupportedSparqlQueryError('Only safely negated FILTER operations are supported locally');
    }

    const operator = expression.operator.toLowerCase();
    if (operator === 'bound') {
      return [{
        variable: this.expressionVariable(this.expressionArg(expression.args[0])),
        operator: '$bound',
        value: false,
      }];
    }
    const termTest = this.compileTermTestFilter(operator, expression);
    if (termTest) {
      return [this.negateTermTestFilter(termTest)];
    }
    if (operator === 'langmatches') {
      const filter = this.compileLangMatchesFilter(expression);
      return [{
        ...filter,
        operator: '$notLangMatches',
      }];
    }
    if (operator === '||') {
      const filter = this.compileOrFilter(expression, basePath);
      return [{
        ...filter,
        operator: '$notIn',
      }];
    }

    const binary = this.negatedBinaryFilter(operator);
    if (binary) {
      return [this.compileBinaryFilter(binary, expression.args[0], expression.args[1])];
    }

    if (operator === 'in' || operator === 'notin') {
      return [{ operator: '$expression', variable: '', expression: this.compileMembership(expression, basePath, true) }];
    }

    const stringOperator = this.stringFilter(operator);
    if (stringOperator) {
      const [left, right, flags] = expression.args;
      const leftOperand = this.stringOperandVariable(this.expressionArg(left));
      return [{
        variable: leftOperand.variable,
        operator: this.negatedStringFilter(stringOperator),
        operand: leftOperand.operand,
        value: this.literalString(this.expressionArg(right)),
        flags: operator === 'regex' && flags ? this.literalString(this.expressionArg(flags)) : undefined,
      }];
    }

    throw new UnsupportedSparqlQueryError(`FILTER !${operator}`);
  }

  private expressionArg(value: Expression | Pattern | undefined): Expression {
    if (!value || (value as Pattern).type === 'bgp') {
      throw new UnsupportedSparqlQueryError('Unsupported FILTER argument');
    }
    return this.normalizeFunctionCallExpression(value as Expression);
  }

  private expressionVariable(expression: Expression): string {
    if (isVariableTerm(expression)) {
      return expression.value;
    }
    throw new UnsupportedSparqlQueryError('Only variable expressions are supported in this query position');
  }

  private expressionVariableOrUndefined(expression: Expression): string | undefined {
    return isVariableTerm(expression) ? expression.value : undefined;
  }

  private filterValue(expression: Expression): Term | string | number | boolean {
    if (isRdfTermExpression(expression)) {
      return expression as unknown as Term;
    }
    throw new UnsupportedSparqlQueryError('Only RDF term filter values are supported locally');
  }

  private literalString(expression: Expression): string {
    if (isLiteralTerm(expression)) {
      return expression.value;
    }
    throw new UnsupportedSparqlQueryError('String FILTER arguments must be literals');
  }

  private binaryFilter(operator: string): RdfQueryFilterOperator | null {
    switch (operator) {
      case '=':
        return '$eq';
      case '!=':
        return '$ne';
      case '>':
        return '$gt';
      case '>=':
        return '$gte';
      case '<':
        return '$lt';
      case '<=':
        return '$lte';
      default:
        return null;
    }
  }

  private reverseBinaryFilter(operator: RdfQueryFilterOperator): RdfQueryFilterOperator {
    switch (operator) {
      case '$eq':
      case '$ne':
        return operator;
      case '$gt':
        return '$lt';
      case '$gte':
        return '$lte';
      case '$lt':
        return '$gt';
      case '$lte':
        return '$gte';
      default:
        throw new UnsupportedSparqlQueryError(`FILTER ${operator} cannot be reversed locally`);
    }
  }

  private negatedBinaryFilter(operator: string): RdfQueryFilterOperator | null {
    switch (operator) {
      case '=':
        return '$ne';
      case '!=':
        return '$eq';
      case '>':
        return '$lte';
      case '>=':
        return '$lt';
      case '<':
        return '$gte';
      case '<=':
        return '$gt';
      default:
        return null;
    }
  }

  private stringFilter(operator: string): RdfQueryFilterOperator | null {
    switch (operator) {
      case 'strstarts':
        return '$startsWith';
      case 'contains':
        return '$contains';
      case 'strends':
        return '$endsWith';
      case 'regex':
        return '$regex';
      default:
        return null;
    }
  }

  private negatedStringFilter(operator: RdfQueryFilterOperator): RdfQueryFilterOperator {
    switch (operator) {
      case '$startsWith':
        return '$notStartsWith';
      case '$contains':
        return '$notContains';
      case '$endsWith':
        return '$notEndsWith';
      case '$regex':
        return '$notRegex';
      default:
        throw new UnsupportedSparqlQueryError(`FILTER !${operator}`);
    }
  }

  private negateTermTestFilter(filter: RdfQueryFilter): RdfQueryFilter {
    switch (filter.operator) {
      case '$termType':
        return {
          ...filter,
          operator: '$notTermType',
        };
      case '$sameTerm':
        return {
          ...filter,
          operator: '$notSameTerm',
        };
      default:
        throw new UnsupportedSparqlQueryError(`FILTER !${filter.operator}`);
    }
  }

  private normalizeFunctionCallExpression(expression: Expression): Expression {
    if (!isFunctionCallExpression(expression)) {
      return expression;
    }
    if (expression.distinct) {
      throw new UnsupportedSparqlQueryError('DISTINCT function calls');
    }
    const functionIri = typeof expression.function === 'string'
      ? expression.function
      : expression.function.value;
    const cast = /^http:\/\/www\.w3\.org\/2001\/XMLSchema#(string|boolean|integer|decimal|float|double|dateTime)$/u.exec(functionIri);
    const operator = cast ? 'xsd:' + cast[1].toLowerCase() : this.xpathFunctionOperator(functionIri);
    if (!operator) {
      throw new UnsupportedSparqlQueryError(`Unsupported SPARQL function ${functionIri}`);
    }
    return {
      type: 'operation',
      operator,
      args: expression.args.map((arg) => (
        Array.isArray(arg)
          ? arg.map((item) => this.normalizeFunctionCallExpression(this.expressionArg(item)))
          : this.normalizeFunctionCallExpression(this.expressionArg(arg))
      )),
    } as OperationExpression;
  }

  private xpathFunctionOperator(iri: string): string | null {
    if (!iri.startsWith(XPATH_FUNCTION_NS)) {
      return null;
    }
    switch (iri.slice(XPATH_FUNCTION_NS.length).toLowerCase()) {
      case 'concat':
        return 'concat';
      case 'contains':
        return 'contains';
      case 'starts-with':
        return 'strstarts';
      case 'ends-with':
        return 'strends';
      case 'substring-before':
        return 'strbefore';
      case 'substring-after':
        return 'strafter';
      case 'encode-for-uri':
        return 'encode_for_uri';
      case 'matches':
        return 'regex';
      case 'replace':
        return 'replace';
      case 'string-length':
        return 'strlen';
      case 'lower-case':
        return 'lcase';
      case 'upper-case':
        return 'ucase';
      case 'substring':
        return 'substring';
      case 'langmatches':
        return 'langmatches';
      default:
        return null;
    }
  }
}

class CompileState {
  public readonly query: RdfQuery = {
    patterns: [],
    unions: [],
    optional: [],
    filters: [],
  };

  private readonly optionalStack: OptionalFrame[] = [];
  private pathJoinVariableIndex = 0;
  private groupVariableIndex = 0;
  private orderVariableIndex = 0;
  private aggregateExpressionVariableIndex = 0;
  private aggregateInputVariableIndex = 0;
  public visibleSolutionVariables: string[] | undefined;
  public hasOrderedBind = false;

  public constructor(
    public readonly basePath: string,
    public readonly expressionBase = basePath,
    public readonly allowTextSearch = false,
  ) {}

  public setVisibleSolutionVariables(variables: string[]): void {
    this.visibleSolutionVariables = variables;
  }

  public addPattern(pattern: RdfQueryPattern, optional: boolean): void {
    if (optional) {
      this.currentOptionalFrame().patterns.push(this.scopePattern(pattern));
      return;
    }
    this.query.patterns.push(this.scopePattern(pattern));
  }

  public addImpossibleGraphPattern(optional: boolean): void {
    const impossible = DataFactory.namedNode(`${this.basePath}__outside_graph_scope__`) as unknown as NamedNode;
    this.addPattern({ graph: impossible }, optional);
  }

  public startOptional(): void {
    this.optionalStack.push({
      patterns: [],
      filters: [],
      binds: [],
      unions: [],
      values: [],
      optional: [],
      minus: [],
      exists: [],
    });
  }

  public finishOptional(): void {
    const frame = this.optionalStack.pop();
    if (!frame) {
      throw new UnsupportedSparqlQueryError('OPTIONAL scope');
    }
    if (
      frame.patterns.length > 0
        || frame.filters.length > 0
        || frame.binds.length > 0
        || frame.unions.length > 0
        || frame.values.length > 0
        || frame.optional.length > 0
        || frame.minus.length > 0
        || frame.exists.length > 0
    ) {
      const optionalGroup: RdfOptionalQueryGroup = {
        patterns: frame.patterns,
        ...(frame.values.length ? { values: frame.values } : {}),
        ...(frame.unions.length ? { unions: frame.unions } : {}),
        ...(frame.optional.length ? { optional: frame.optional } : {}),
        ...(frame.minus.length ? { minus: frame.minus } : {}),
        ...(frame.exists.length ? { exists: frame.exists } : {}),
        ...(frame.binds.length ? { binds: frame.binds } : {}),
        ...(frame.filters.length > 0 ? { filters: frame.filters } : {}),
      };
      const parent = this.peekOptionalFrame() ?? this.query;
      if (parent.unions?.length) {
        // Preserve SPARQL group order when this left join follows a UNION.
        parent.unions.push({ branches: [{ patterns: [], optional: [optionalGroup] }] });
      } else {
        parent.optional?.push(optionalGroup);
      }
    }
  }

  public addOptionalFilters(filters: RdfQueryFilter[]): void {
    this.currentOptionalFrame().filters.push(...filters);
  }

  public addBind(bind: RdfQueryBind, optional: boolean): void {
    if (optional) {
      this.currentOptionalFrame().binds.push(bind);
      return;
    }
    this.query.binds ??= [];
    this.query.binds.push(bind);
  }

  public addPostOptionalBind(bind: RdfQueryBind): void {
    this.query.postOptionalBinds ??= [];
    this.query.postOptionalBinds.push(bind);
  }

  public addResultBind(bind: RdfQueryBind): void {
    this.query.resultBinds ??= [];
    this.query.resultBinds.push(bind);
  }

  public nextAggregateInputVariable(): string {
    this.aggregateInputVariableIndex += 1;
    return `__rdf_aggregate_input#${this.aggregateInputVariableIndex}`;
  }

  public addFilterDisjunction(branches: RdfUnionQueryBranch[], optional: boolean): void {
    const group = { branches, filterOnly: true };
    if (optional) this.currentOptionalFrame().unions.push(group);
    else this.query.unions?.push(group);
  }

  public addOptionalUnion(branches: RdfUnionQueryBranch[], independent?: boolean): void {
    this.currentOptionalFrame().unions.push({ branches, ...(independent ? { independent } : {}) });
  }

  public addUnion(branches: RdfUnionQueryBranch[], independent?: boolean): void {
    this.query.unions?.push({ branches, ...(independent ? { independent } : {}) });
  }

  public addOptionalMinus(group: RdfMinusQueryGroup): void {
    this.currentOptionalFrame().minus.push(group);
  }

  public addMinus(group: RdfMinusQueryGroup): void {
    this.query.minus ??= [];
    this.query.minus.push(group);
  }

  public addOptionalExists(group: RdfExistsQueryGroup): void {
    this.currentOptionalFrame().exists.push(group);
  }

  public addExists(group: RdfExistsQueryGroup): void {
    this.query.exists ??= [];
    this.query.exists.push(group);
  }

  public addValuesSource(source: RdfValuesBindingSource, optional: boolean): void {
    if (optional) {
      this.currentOptionalFrame().values.push(source);
      return;
    }
    this.query.values ??= [];
    this.query.values.push(source);
  }

  public nextPathJoinVariable(): RdfQueryTermPattern {
    this.pathJoinVariableIndex += 1;
    return rdfVar(`${PATH_JOIN_VARIABLE_PREFIX}_${this.pathJoinVariableIndex}`);
  }

  public nextGroupVariable(index: number): string {
    this.groupVariableIndex += 1;
    return `__rdf_group_${index}_${this.groupVariableIndex}`;
  }

  public nextOrderVariable(index: number): string {
    this.orderVariableIndex += 1;
    return `__rdf_order_${index}_${this.orderVariableIndex}`;
  }

  public nextAggregateExpressionVariable(): string {
    this.aggregateExpressionVariableIndex += 1;
    return `__rdf_aggregate_expression#${this.aggregateExpressionVariableIndex}`;
  }

  public optimizeBoundValues(): void {
    this.query.values = this.query.values?.filter((source) => {
      const [variable] = source.variables;
      if (source.variables.length !== 1 || !patternsBindVariable(this.query.patterns, variable)) return true;
      const values: Term[] = [];
      for (const row of source.rows) {
        if (!row[variable]) return true;
        values.push(row[variable]);
      }
      if (uniqueTerms(values).length !== values.length) return true;
      // Required BGP already binds the variable. Membership is safe only
      // when VALUES has no UNDEF cells or duplicate solutions.
      this.query.filters?.push({ variable, operator: '$in', values, source: 'values' });
      return false;
    });
  }

  public assertValuesVariablesBoundByRequiredPatterns(): void {
    for (const source of this.query.values ?? []) {
      for (const variable of source.variables) {
        if (!this.isVariableBoundByRequiredShape(variable)) {
          throw new UnsupportedSparqlQueryError('VALUES must constrain a variable from every required embedded query branch');
        }
      }
    }
    for (const filter of this.query.filters ?? []) {
      if (filter.operator !== '$in' || filter.source !== 'values') {
        continue;
      }
      if (!this.isVariableBoundByRequiredShape(filter.variable)) {
        throw new UnsupportedSparqlQueryError('VALUES must constrain a variable from every required embedded query branch');
      }
    }
  }

  public assertBindJoinOrder(): void {
    for (const bind of this.query.binds ?? []) {
      if (patternsBindVariable(this.query.patterns, bind.variable)) {
        throw new UnsupportedSparqlQueryError('BGP consuming a BIND result requires an ordered join');
      }
    }
  }

  private isVariableBoundByRequiredShape(variableName: string): boolean {
    return queryBindsVariableInRequiredShape(this.query, variableName);
  }

  private scopePattern(pattern: RdfQueryPattern): RdfQueryPattern {
    return pattern.graph ? pattern : { ...pattern, graph: implicitQueryDefaultGraph(this.basePath) };
  }

  private currentOptionalFrame(): OptionalFrame {
    const frame = this.peekOptionalFrame();
    if (!frame) {
      throw new UnsupportedSparqlQueryError('OPTIONAL scope');
    }
    return frame;
  }

  private peekOptionalFrame(): OptionalFrame | undefined {
    return this.optionalStack[this.optionalStack.length - 1];
  }
}

function isScopedUnionGraph(graph?: RdfQueryTermPattern): boolean {
  return Boolean(graph && '$in' in graph && graph.$in?.some((term) =>
    typeof term === 'object' && term !== null && 'termType' in term && term.termType === 'DefaultGraph',
  ));
}

function isImplicitQueryGraph(graph: RdfQueryTermPattern | undefined, basePath: string): boolean {
  return !graph || (!basePath.endsWith('/') && isNamedNodeTerm(graph) && graph.value === basePath) ||
    ('$startsWith' in graph && graph.$startsWith === basePath);
}

function implicitQueryDefaultGraph(basePath: string): RdfQueryTermPattern {
  return basePath.endsWith('/')
    ? { $startsWith: basePath }
    : DataFactory.namedNode(basePath) as unknown as Term;
}

function isVariableTerm(value: Variable | Expression): value is VariableTerm {
  return Boolean(value && 'termType' in value && value.termType === 'Variable');
}

function isSelectVariableTerm(value: Variable | Wildcard): value is VariableTerm {
  return Boolean(value && 'termType' in value && value.termType === 'Variable');
}

function isVariableExpression(value: Variable | Wildcard): value is VariableExpression {
  return Boolean(value && 'expression' in value && 'variable' in value);
}

function isVariableExpressionTerm(value: Expression): value is VariableTerm {
  return Boolean(value && 'termType' in value && value.termType === 'Variable');
}

function isOperationExpression(value: Expression): value is OperationExpression {
  return Boolean(value && 'type' in value && value.type === 'operation');
}

function isStrOperation(value: Expression): value is OperationExpression {
  return isOperationExpression(value) && value.operator.toLowerCase() === 'str';
}

function isFunctionCallExpression(value: Expression): value is FunctionCallExpression {
  return Boolean(value && 'type' in value && value.type === 'functionCall');
}

function containsAggregateExpression(expression: Expression): boolean {
  if (isAggregateExpression(expression)) return true;
  if (!isOperationExpression(expression) && !isFunctionCallExpression(expression)) return false;
  return expression.args.flat().some((arg) => !isPattern(arg) && containsAggregateExpression(arg));
}

function isAggregateExpression(value: Expression): value is AggregateExpression {
  return Boolean(value && 'type' in value && value.type === 'aggregate');
}

function isLiteralTerm(value: Expression): value is LiteralTerm {
  return Boolean(value && 'termType' in value && value.termType === 'Literal');
}

function isWildcardTerm(value: Expression | Wildcard): value is Wildcard {
  return value instanceof Wildcard;
}

function isRdfTermExpression(value: Expression): value is LiteralTerm | IriTerm | VariableTerm {
  return Boolean(value && 'termType' in value && value.termType !== 'Quad');
}

function isNamedNodeTerm(value: unknown): value is NamedNode {
  return Boolean(value && typeof value === 'object' && 'termType' in value && value.termType === 'NamedNode');
}

function isRdfJsTerm(value: unknown): value is Term {
  return Boolean(value && typeof value === 'object' && 'termType' in value);
}

function isSimpleTerm(value: Triple['predicate']): value is IriTerm | VariableTerm {
  return Boolean(value && 'termType' in value);
}

function visibleSelectVariables(query: { where?: Pattern[]; values?: ValuePatternRow[] }): string[] {
  const variables = new Set<string>();
  for (const pattern of query.where ?? []) {
    collectPatternVariables(pattern, variables, true);
  }
  for (const row of query.values ?? []) {
    for (const key of Object.keys(row)) {
      variables.add(key.replace(/^\?/, ''));
    }
  }
  return [...variables];
}

function collectPatternVariables(pattern: Pattern, variables: Set<string>, scopeOnly = false): void {
  switch (pattern.type) {
    case 'bgp':
      for (const triple of pattern.triples) {
        collectTripleVariables(triple, variables);
      }
      break;
    case 'graph':
      if (pattern.name.termType === 'Variable') {
        variables.add(pattern.name.value);
      }
      for (const child of pattern.patterns) {
        collectPatternVariables(child, variables, scopeOnly);
      }
      break;
    case 'optional':
    case 'group':
    case 'union':
    case 'minus':
    case 'service':
      if (pattern.type === 'minus' && scopeOnly) break;
      for (const child of pattern.patterns) {
        collectPatternVariables(child, variables, scopeOnly);
      }
      break;
    case 'filter':
      if (!scopeOnly) collectExpressionVariables(pattern.expression, variables);
      break;
    case 'bind':
      if (!scopeOnly) collectExpressionVariables(pattern.expression, variables);
      variables.add(pattern.variable.value);
      break;
    case 'values':
      for (const row of pattern.values) {
        for (const key of Object.keys(row)) {
          variables.add(key.replace(/^\?/, ''));
        }
      }
      break;
    default:
      if ('queryType' in pattern) {
        for (const projection of pattern.variables) {
          if (projection instanceof Wildcard) {
            for (const name of visibleSelectVariables(pattern)) variables.add(name);
          } else if (isVariableTerm(projection)) {
            variables.add(projection.value);
          } else if (isVariableExpression(projection)) {
            variables.add(projection.variable.value);
          }
        }
      }
      break;
  }
}

function collectTripleVariables(triple: Triple, variables: Set<string>): void {
  collectTermVariables(triple.subject, variables);
  if (isSimpleTerm(triple.predicate)) {
    collectTermVariables(triple.predicate, variables);
  } else {
    collectPathVariables(triple.predicate, variables);
  }
  collectTermVariables(triple.object, variables);
}

function collectPathVariables(path: PropertyPath, variables: Set<string>): void {
  for (const item of path.items) {
    if (isSimpleTerm(item)) {
      collectTermVariables(item, variables);
    } else {
      collectPathVariables(item, variables);
    }
  }
}

function collectExpressionVariables(expression: Expression, variables: Set<string>): void {
  if (isVariableTerm(expression)) {
    variables.add(expression.value);
    return;
  }
  if (!expression || typeof expression !== 'object' || !('type' in expression)) {
    return;
  }
  if (isOperationExpression(expression) || isFunctionCallExpression(expression)) {
    for (const arg of expression.args) {
      if (Array.isArray(arg)) {
        for (const item of arg) {
          collectExpressionVariables(item, variables);
        }
      } else if (arg && !isPattern(arg)) {
        collectExpressionVariables(arg as Expression, variables);
      }
    }
    return;
  }
  if (isAggregateExpression(expression) && !isWildcardTerm(expression.expression)) {
    collectExpressionVariables(expression.expression, variables);
  }
}

function collectTermVariables(term: SparqlTerm, variables: Set<string>): void {
  if (term.termType === 'Variable') {
    variables.add(term.value);
  }
}

function isPattern(value: Expression | Pattern): value is Pattern {
  return Boolean(
    value
      && typeof value === 'object'
      && 'type' in value
      && [
        'bgp',
        'optional',
        'union',
        'group',
        'graph',
        'minus',
        'service',
        'filter',
        'bind',
        'values',
        'query',
      ].includes(value.type),
  );
}

function isCompiledVariable(value: RdfQueryTermPattern): value is { variable: string } {
  return Boolean(value && typeof value === 'object' && 'variable' in value);
}

function unique<T>(values: T[]): T[] {
  return [...new Set(values)];
}

function uniqueTerms<T extends Term>(values: T[]): T[] {
  const seen = new Set<string>();
  return values.filter((value) => {
    const key = termToId(value as any);
    if (seen.has(key)) {
      return false;
    }
    seen.add(key);
    return true;
  });
}

function variablesInPattern(pattern: RdfQueryPattern): string[] {
  const values = [pattern.graph, pattern.subject, pattern.predicate, pattern.object];
  return values
    .filter((value): value is { variable: string } => Boolean(value && typeof value === 'object' && 'variable' in value))
    .map((value) => value.variable);
}

function patternsBindVariable(patterns: RdfQueryPattern[], variableName: string): boolean {
  return patterns.some((pattern) => variablesInPattern(pattern).includes(variableName));
}

function variablesInPatterns(patterns: RdfQueryPattern[]): string[] {
  return unique(patterns.flatMap((pattern) => variablesInPattern(pattern)));
}

function variablesBoundByOptionalGroup(optionalGroup: RdfOptionalQueryGroup): string[] {
  return unique([
    ...variablesInPatterns(optionalGroup.patterns),
    ...variablesInValuesSources(optionalGroup.values ?? []),
    ...variablesInUnionGroups(optionalGroup.unions ?? []),
    ...((optionalGroup.binds ?? []).map((bind) => bind.variable)),
  ]);
}

function variablesInUnionGroups(unions: RdfUnionQueryGroup[]): string[] {
  return unique(unions.flatMap((unionGroup) => (
    unionGroup.branches.flatMap((branch) => [
      ...(branch.subquery?.select ?? []),
      ...(branch.graphGroup?.body.select ?? []),
      ...(branch.graphGroup?.graphVariable ? [branch.graphGroup.graphVariable] : []),
      ...variablesInPatterns(branch.patterns),
      ...variablesInValuesSources(branch.values ?? []),
      ...variablesInUnionGroups(branch.unions ?? []),
      ...((branch.binds ?? []).map((bind) => bind.variable)),
    ])
  )));
}

function variablesBoundByRequiredShape(query: RdfQuery): Set<string> {
  return new Set([
    ...variablesInPatterns(query.patterns),
    ...variablesInValuesSources(query.values ?? []),
    ...variablesInUnionGroups(query.unions ?? []),
    ...((query.binds ?? []).map((bind) => bind.variable)),
  ]);
}

function variablesBoundByNestedOptionalGroups(groups: Array<RdfQueryPattern[] | RdfOptionalQueryGroup>): string[] {
  return unique(groups.flatMap((group) => variablesBoundByOptionalGroup(normalizeOptionalGroupForAdapter(group))));
}

function variablesInValuesSources(sources: RdfValuesBindingSource[]): string[] {
  return unique(sources.flatMap((source) => source.variables));
}

function variablesInBindExpression(expression: RdfBindExpression): string[] {
  switch (expression.type) {
    case 'term':
      return [];
    case 'variable':
    case 'stringValue':
    case 'stringLength':
      return [expression.variable];
    case 'lowerCase':
    case 'upperCase':
    case 'numericValue':
      return variablesInBindExpression(expression.expression);
    case 'coalesce':
    case 'add':
    case 'multiply':
      return unique(expression.expressions.flatMap((item) => variablesInBindExpression(item)));
    case 'if':
      return unique([
        ...(Array.isArray(expression.condition)
          ? variablesInFilters(expression.condition) : variablesInBindExpression(expression.condition)),
        ...variablesInBindExpression(expression.then),
        ...variablesInBindExpression(expression.else),
      ]);
    case 'substring':
      return unique([
        ...variablesInBindExpression(expression.expression),
        ...variablesInBindExpression(expression.start),
        ...(expression.length ? variablesInBindExpression(expression.length) : []),
      ]);
    case 'concat':
    case 'scalar':
      return unique(expression.expressions.flatMap((item) => variablesInBindExpression(item)));
    case 'iri':
      return variablesInBindExpression(expression.expression);
    case 'strdt':
      return unique([
        ...variablesInBindExpression(expression.lexical),
        ...variablesInBindExpression(expression.datatype),
      ]);
    case 'strlang':
      return unique([
        ...variablesInBindExpression(expression.lexical),
        ...variablesInBindExpression(expression.language),
      ]);
    default: {
      const exhaustive: never = expression;
      return exhaustive;
    }
  }
}

function variablesInFilters(filters: RdfQueryFilter[]): string[] {
  return unique(filters.flatMap((filter) => filter.expression
    ? variablesInBindExpression(filter.expression)
    : [filter.variable, filter.variable2].filter((value): value is string => Boolean(value))));
}

function queryBindsVariableInRequiredShape(query: RdfQuery, variableName: string): boolean {
  if (patternsBindVariable(query.patterns, variableName)) {
    return true;
  }
  if ((query.unions?.length ?? 0) === 0) {
    return false;
  }
  return (query.unions ?? []).every((group) => (
    group.branches.every((branch) => unionBranchBindsVariable(branch, variableName))
  ));
}

function unionBranchBindsVariable(branch: RdfUnionQueryBranch, variableName: string): boolean {
  if (branch.subquery?.select?.includes(variableName)) return true;
  if (branch.graphGroup?.graphVariable === variableName || branch.graphGroup?.body.select?.includes(variableName)) return true;
  if (patternsBindVariable(branch.patterns, variableName)) {
    return true;
  }
  const unions = branch.unions ?? [];
  return unions.length > 0 && unions.every((group) => (
    group.branches.every((nestedBranch) => unionBranchBindsVariable(nestedBranch, variableName))
  ));
}

function requiresActiveGraphTriples(pattern: Pattern): boolean {
  if (pattern.type === 'bgp') return pattern.triples.length > 0;
  if (pattern.type === 'group') return pattern.patterns.some(requiresActiveGraphTriples);
  if (pattern.type === 'union') return pattern.patterns.length > 0 && pattern.patterns.every(requiresActiveGraphTriples);
  return false;
}

function containsSubquery(pattern: Pattern): boolean {
  if ('queryType' in pattern) return true;
  if (pattern.type === 'group' || pattern.type === 'union' || pattern.type === 'optional' || pattern.type === 'minus') {
    return pattern.patterns.some(containsSubquery);
  }
  return false;
}

function normalizeOptionalGroupForAdapter(group: RdfQueryPattern[] | RdfOptionalQueryGroup): RdfOptionalQueryGroup {
  return Array.isArray(group) ? { patterns: group } : group;
}
