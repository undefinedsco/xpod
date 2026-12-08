import { DataFactory } from 'n3';
import type { Term } from '@rdfjs/types';
import { isTerm } from '../quint/types';
import type {
  RdfQuery,
  RdfQueryFilter,
  RdfQueryPattern,
  RdfQueryTermPattern,
  RdfUnionQueryBranch,
  RdfUnionQueryGroup,
  RdfDependentQueryGroup,
  RdfOptionalQueryGroup,
  RdfQueryVariable,
  RdfQueryCacheScope,
  RdfSearchScope,
  RdfSourceScope,
  RdfTextSearchPattern,
  RdfVectorSearchPattern,
} from './types';

export const RdfAccessMode = {
  READ: 'read',
  APPEND: 'append',
  DELETE: 'delete',
  WRITE: 'write',
} as const;

export type RdfAccessMode = typeof RdfAccessMode[keyof typeof RdfAccessMode];

export interface RdfAccessScope {
  basePath: string;
  mode: RdfAccessMode;
  resolved?: boolean;
  principal?: string;
  allowedGraphUrls?: string[];
  deniedGraphUrls?: string[];
  deniedGraphPrefixes?: string[];
  allowedSourceUrls?: string[];
  deniedSourceUrls?: string[];
  deniedSourcePrefixes?: string[];
  version?: string;
}

interface ApplyState {
  physicalDefaultGraph: boolean;
  scopedUnionWithPhysicalGraph: boolean;
  impossibleGraph: RdfQueryTermPattern;
}

export function isRestrictiveRdfAccessScope(scope?: RdfAccessScope): boolean {
  return Boolean(
    scope
      && (
        scope.allowedGraphUrls !== undefined
        || (scope.deniedGraphUrls?.length ?? 0) > 0
        || (scope.deniedGraphPrefixes?.length ?? 0) > 0
        || scope.allowedSourceUrls !== undefined
        || (scope.deniedSourceUrls?.length ?? 0) > 0
        || (scope.deniedSourcePrefixes?.length ?? 0) > 0
      ),
  );
}

export function rdfAccessCacheScope(scope?: RdfAccessScope): RdfQueryCacheScope | undefined {
  if (!scope) {
    return undefined;
  }
  return {
    mode: scope.mode,
    principal: scope.principal ?? 'anonymous',
    basePath: scope.basePath,
    permissionVersion: scope.version ?? 'unversioned',
    allowedGraphUrls: scope.allowedGraphUrls,
    deniedGraphUrls: scope.deniedGraphUrls,
    deniedGraphPrefixes: scope.deniedGraphPrefixes,
    allowedSourceUrls: scope.allowedSourceUrls,
    deniedSourceUrls: scope.deniedSourceUrls,
    deniedSourcePrefixes: scope.deniedSourcePrefixes,
  };
}

export function applyRdfAccessScope(
  query: RdfQuery,
  scope?: RdfAccessScope,
  options?: { physicalDefaultGraph?: boolean; scopedUnionWithPhysicalGraph?: boolean },
): RdfQuery {
  const cacheScope = rdfAccessCacheScope(scope);
  if (!scope) {
    return query;
  }

  const state: ApplyState = {
    physicalDefaultGraph: options?.physicalDefaultGraph ?? false,
    scopedUnionWithPhysicalGraph: options?.scopedUnionWithPhysicalGraph ?? false,
    impossibleGraph: { $in: [] },
  };
  const scoped = applyScopeToQuery(query, scope, state);
  return {
    ...scoped,
    cache: {
      ...scoped.cache,
      scope: mergeRdfQueryCacheScopes(scoped.cache?.scope, cacheScope),
    },
  };
}

function mergeRdfQueryCacheScopes(
  existing: RdfQueryCacheScope | undefined,
  access: RdfQueryCacheScope | undefined,
): RdfQueryCacheScope | undefined {
  if (!existing) {
    return access;
  }
  if (!access) {
    return existing;
  }
  return [existing, access];
}

/** Metadata facets are stored under the literal scheme prefix `meta:`. */
export const METADATA_GRAPH_PREFIX = 'meta:';

export function isMetadataGraphIri(graph: string): boolean {
  return graph.startsWith(METADATA_GRAPH_PREFIX) && !graph.startsWith(`${METADATA_GRAPH_PREFIX}${METADATA_GRAPH_PREFIX}`);
}

/** The subject resource a metadata facet graph belongs to. */
export function metadataResourceForGraph(graph: string): string | undefined {
  return isMetadataGraphIri(graph) ? graph.slice(METADATA_GRAPH_PREFIX.length) : undefined;
}

export function filterRdfAccessGraphs(graphs: Iterable<string>, scope?: RdfAccessScope): Set<string> {
  if (!scope) {
    return new Set(graphs);
  }
  const filtered = new Set<string>();
  for (const graph of graphs) {
    if (rdfAccessGraphAllowed(graph, scope)) {
      filtered.add(graph);
    }
  }
  return filtered;
}

/**
 * Read-side graph permission. A metadata facet graph is readable exactly when
 * its subject resource is readable; the alias never widens the subject ACL.
 * This is deliberately separate from {@link rdfAccessGraphAllowed}, which stays
 * the literal write guard.
 */
export function rdfReadGraphAllowed(graph: string, scope: RdfAccessScope): boolean {
  const resource = metadataResourceForGraph(graph);
  // A metadata-namespace scope is created ONLY by the explicit metadata read
  // request (`queryMetadataBindings`/`listMetadataGraphs` prefix the base with
  // `meta:`). Every ordinary read scope uses the data base, and there the
  // `meta:` alias must stay invisible: widening it here would expose facets to
  // ASK/CONSTRUCT/subqueries that never perform the per-subject authorization.
  const metadataScope = scope.basePath.startsWith(METADATA_GRAPH_PREFIX);
  const resourceBase = metadataScope
    ? scope.basePath.slice(METADATA_GRAPH_PREFIX.length)
    : scope.basePath;
  // Canonical-equivalent aliasing: a scope expressed over `meta:<base>` and a
  // scope expressed over `<base>` name the same subject resources, so an
  // explicit deny of either form must win over the literal allow below.
  const aliases = resource === undefined
    ? [ graph, `${METADATA_GRAPH_PREFIX}${graph}` ]
    : [ graph, resource ];
  if ((scope.deniedGraphUrls ?? []).some((denied) => aliases.includes(denied))) {
    return false;
  }
  if ((scope.deniedGraphPrefixes ?? []).some((prefix) =>
    aliases.some((alias) => alias.startsWith(prefix))
    || (prefix === METADATA_GRAPH_PREFIX && resource !== undefined)
    || (prefix.startsWith(METADATA_GRAPH_PREFIX) && aliases.includes(prefix.slice(METADATA_GRAPH_PREFIX.length))))) {
    return false;
  }
  if (rdfAccessGraphAllowed(graph, scope)) {
    return true;
  }
  if (!metadataScope || resource === undefined || !resource.startsWith(resourceBase)) {
    return false;
  }
  if (scope.allowedGraphUrls !== undefined
    && !scope.allowedGraphUrls.includes(graph)
    && !scope.allowedGraphUrls.includes(resource)) {
    return false;
  }
  return true;
}

export function rdfAccessGraphAllowed(graph: string, scope: RdfAccessScope): boolean {
  if (!graph.startsWith(scope.basePath)) {
    return false;
  }
  if (scope.allowedGraphUrls !== undefined && !scope.allowedGraphUrls.includes(graph)) {
    return false;
  }
  if (scope.deniedGraphUrls?.includes(graph)) {
    return false;
  }
  return !(scope.deniedGraphPrefixes ?? []).some((prefix) => graph.startsWith(prefix));
}

function applyScopeToQuery(query: RdfQuery, scope: RdfAccessScope, state: ApplyState): RdfQuery {
  const rootFilters: RdfQueryFilter[] = [...(query.filters ?? [])];
  const hasOtherSource = Boolean(query.values?.length || query.textSearch?.length || query.vectorSearch?.length || query.unions?.length);
  // Engines interpret an otherwise empty root as an implicit all-facts pattern.
  // Make that pattern explicit before applying permissions, never after them.
  const rootPatterns = query.patterns?.length || hasOtherSource ? query.patterns ?? [] : [{}];
  const patterns = rootPatterns.map((pattern) => scopePattern(pattern, rootFilters, scope, state));
  return {
    ...query,
    patterns,
    filters: rootFilters.length > 0 ? rootFilters : undefined,
    unions: query.unions?.map((group) => scopeUnionGroup(group, scope, state)),
    minus: query.minus?.map((group) => scopeDependentGroup(group, scope, state)),
    exists: query.exists?.map((group) => scopeDependentGroup(group, scope, state)),
    optional: query.optional?.map((group) => scopeOptionalGroup(group, scope, state)),
    textSearch: query.textSearch?.map((pattern) => scopeTextSearch(pattern, scope)),
    vectorSearch: query.vectorSearch?.map((pattern) => scopeVectorSearch(pattern, scope)),
  };
}

function scopeTextSearch(pattern: RdfTextSearchPattern, scope: RdfAccessScope): RdfTextSearchPattern {
  return {
    ...pattern,
    scope: scopeSearchSources(pattern.scope, scope),
  };
}

function scopeVectorSearch(pattern: RdfVectorSearchPattern, scope: RdfAccessScope): RdfVectorSearchPattern {
  return {
    ...pattern,
    scope: scopeSearchSources(pattern.scope, scope),
  };
}

function scopeUnionGroup(group: RdfUnionQueryGroup, scope: RdfAccessScope, state: ApplyState): RdfUnionQueryGroup {
  return {
    ...group,
    branches: group.branches.map((branch) => scopeUnionBranch(branch, scope, state)),
  };
}

function scopeUnionBranch(branch: RdfUnionQueryBranch, scope: RdfAccessScope, state: ApplyState): RdfUnionQueryBranch {
  return {
    ...scopeDependentGroup(branch, scope, state),
    subquery: branch.subquery && applyScopeToQuery(branch.subquery, scope, state),
    graphGroup: branch.graphGroup && {
      ...branch.graphGroup,
      catalog: applyRdfAccessScope(branch.graphGroup.catalog, scope, state),
      scope,
    },
  };
}

function scopeDependentGroup<T extends RdfDependentQueryGroup>(group: T, scope: RdfAccessScope, state: ApplyState): T {
  const filters: RdfQueryFilter[] = [...(group.filters ?? [])];
  return {
    ...group,
    patterns: group.patterns.map((pattern) => scopePattern(pattern, filters, scope, state)),
    filters: filters.length > 0 ? filters : undefined,
    unions: group.unions?.map((union) => scopeUnionGroup(union, scope, state)),
    optional: group.optional?.map((optional) => scopeOptionalGroup(optional, scope, state)),
    minus: group.minus?.map((minus) => scopeDependentGroup(minus, scope, state)),
    exists: group.exists?.map((exists) => scopeDependentGroup(exists, scope, state)),
  };
}

function scopeOptionalGroup(
  group: RdfQueryPattern[] | RdfOptionalQueryGroup,
  scope: RdfAccessScope,
  state: ApplyState,
): RdfQueryPattern[] | RdfOptionalQueryGroup {
  if (Array.isArray(group)) {
    return scopeOptionalGroup({ patterns: group }, scope, state);
  }

  const filters: RdfQueryFilter[] = [...(group.filters ?? [])];
  return {
    ...group,
    patterns: group.patterns.map((pattern) => scopePattern(pattern, filters, scope, state)),
    filters: filters.length > 0 ? filters : undefined,
    unions: group.unions?.map((union) => scopeUnionGroup(union, scope, state)),
    optional: group.optional?.map((optional) => scopeOptionalGroup(optional, scope, state)),
    minus: group.minus?.map((minus) => scopeDependentGroup(minus, scope, state)),
    exists: group.exists?.map((exists) => scopeDependentGroup(exists, scope, state)),
  };
}

function scopePattern(
  pattern: RdfQueryPattern,
  filters: RdfQueryFilter[],
  scope: RdfAccessScope,
  state: ApplyState,
): RdfQueryPattern {
  if (pattern.path) pattern = { ...pattern, pathGraphScope: scope };
  const sourceScope = scopeFactSources(pattern.sourceScope, scope);
  if (scope.allowedGraphUrls?.length === 0) {
    return { ...pattern, graph: state.impossibleGraph, ...(sourceScope ? { sourceScope } : {}) };
  }
  const requested = pattern.graph;
  // A container IRI names a container, not a graph: asking for it asks for that
  // container and its subgraphs (LDP containment). The trailing slash is what
  // keeps `<pod/a/>` from matching `<pod/ab`, and a document IRI stays exact.
  // Resolving it here rather than inside one engine means every query path - the
  // public authority, the Pod endpoint, a direct engine query - reads the same
  // rule. See docs/rdf-graph-semantics.md.
  // A metadata facet graph is always exact, even when its IRI ends in `/`
  // because its subject is a container. Only data graph IRIs keep the
  // container-prefix meaning.
  const containerPrefix = !pattern.exactGraph && isTerm(requested as any)
    && (requested as Term).termType === 'NamedNode'
    && (requested as Term).value.endsWith('/')
    && !isMetadataGraphIri((requested as Term).value)
    ? { $startsWith: (requested as Term).value }
    : undefined;
  const graph: RdfQueryTermPattern = containerPrefix
    ?? pattern.graph
    ?? { $startsWith: scope.basePath };
  if (isVariable(graph)) {
    addGraphAccessFilters(filters, graph.variable, scope);
    return {
      ...pattern,
      ...(pattern.graph ? {} : { graph }),
      ...(sourceScope ? { sourceScope } : {}),
    };
  }
  if (isTerm(graph as any)) {
    if ((graph as Term).termType === 'DefaultGraph') {
      const defaultGraphSourceScope = defaultGraphFactSources(pattern.sourceScope, scope);
      if (defaultGraphSourceScope === false || (state.physicalDefaultGraph && scope.allowedGraphUrls !== undefined)) {
        return { ...pattern, graph: state.impossibleGraph, ...(sourceScope ? { sourceScope } : {}) };
      }
      return scope.allowedGraphUrls !== undefined
        ? { ...pattern,
          graph: scopeGraphOperators({ $startsWith: scope.basePath }, scope, state.impossibleGraph),
          ...(defaultGraphSourceScope ? { sourceScope: defaultGraphSourceScope } : {}),
        }
        : { ...pattern, ...(defaultGraphSourceScope ? { sourceScope: defaultGraphSourceScope } : {}) };
    }
    return rdfReadGraphAllowed((graph as Term).value, scope)
      ? { ...pattern, ...(sourceScope ? { sourceScope } : {}) }
      : { ...pattern, graph: state.impossibleGraph, ...(sourceScope ? { sourceScope } : {}) };
  }
  if (state.scopedUnionWithPhysicalGraph && '$in' in graph && graph.$in?.some(isPhysicalDefaultGraphTerm)) {
    const defaultSources = defaultGraphFactSources(pattern.sourceScope, scope);
    if (defaultSources === false) return { ...pattern, graph: state.impossibleGraph };
    const graphs = graph.$in.filter((term) => isPhysicalDefaultGraphTerm(term)
      ? scope.allowedGraphUrls === undefined
      : typeof term === 'object' && term !== null && 'termType' in term && term.termType === 'NamedNode'
        && rdfReadGraphAllowed(term.value, scope));
    return { ...pattern, graph: { $in: graphs }, ...(defaultSources ? { sourceScope: defaultSources } : {}) };
  }
  return {
    ...pattern,
    graph: scopeGraphOperators(graph, scope, state.impossibleGraph),
    ...(sourceScope ? { sourceScope } : {}),
  };
}

function isPhysicalDefaultGraphTerm(term: unknown): boolean {
  return typeof term === 'object' && term !== null && 'termType' in term && term.termType === 'DefaultGraph';
}

function defaultGraphFactSources(
  existing: RdfSourceScope | undefined,
  scope: RdfAccessScope,
): RdfSourceScope | false | undefined {
  const sourcePrefix = intersectSourcePrefix(existing?.sourcePrefix, scope.basePath);
  if (sourcePrefix === false) {
    return false;
  }
  const defaultGraphScope: RdfAccessScope = {
    ...scope,
    deniedSourceUrls: unionStringArrays(scope.deniedSourceUrls, scope.deniedGraphUrls),
    deniedSourcePrefixes: unionStringArrays(scope.deniedSourcePrefixes, scope.deniedGraphPrefixes),
  };
  return scopeFactSources({
    ...existing,
    ...(sourcePrefix ? { sourcePrefix } : {}),
  }, defaultGraphScope);
}

function scopeGraphOperators(
  graph: RdfQueryTermPattern,
  scope: RdfAccessScope,
  impossibleGraph: RdfQueryTermPattern,
): RdfQueryTermPattern {
  const operators = { ...(graph as Record<string, unknown>) };
  const prefix = intersectSourcePrefix(
    typeof operators.$startsWith === 'string' ? operators.$startsWith : undefined,
    scope.basePath,
  );
  if (prefix === false) {
    return impossibleGraph;
  }
  if (prefix) {
    operators.$startsWith = prefix;
  }
  if (scope.allowedGraphUrls !== undefined) {
    const allowedTerms = scope.allowedGraphUrls
      .filter((url) => rdfReadGraphAllowed(url, scope) && graphOperatorsMayMatch(operators as RdfQueryTermPattern, url))
      .map((url) => DataFactory.namedNode(url) as unknown as Term);
    if (allowedTerms.length === 0) {
      return impossibleGraph;
    }
    operators.$in = intersectTermArrays(operators.$in, allowedTerms);
    if ((operators.$in as Term[]).length === 0) {
      return impossibleGraph;
    }
  }
  if (scope.allowedGraphUrls === undefined && scope.deniedGraphPrefixes?.length) {
    const existing = Array.isArray(operators.$notStartsWith) ? operators.$notStartsWith as string[] : undefined;
    operators.$notStartsWith = unionStringArrays(existing, scope.deniedGraphPrefixes);
  }
  if (scope.deniedGraphUrls?.length) {
    const deniedTerms = scope.deniedGraphUrls.map((url) => DataFactory.namedNode(url) as unknown as Term);
    operators.$notIn = unionTermArrays(operators.$notIn, deniedTerms);
  }
  return operators as RdfQueryTermPattern;
}

function graphOperatorsMayMatch(graph: RdfQueryTermPattern, graphUrl: string): boolean {
  if (isVariable(graph)) {
    return true;
  }
  if (isTerm(graph as any)) {
    return (graph as Term).value === graphUrl;
  }
  const operators = graph as Record<string, unknown>;
  if (operators.$startsWith !== undefined && typeof operators.$startsWith === 'string' && !graphUrl.startsWith(operators.$startsWith)) {
    return false;
  }
  if (Array.isArray(operators.$in) && !operators.$in.some((value) => isTerm(value as any) && (value as Term).value === graphUrl)) {
    return false;
  }
  if (Array.isArray(operators.$notIn) && operators.$notIn.some((value) => isTerm(value as any) && (value as Term).value === graphUrl)) {
    return false;
  }
  return true;
}

function addGraphAccessFilters(filters: RdfQueryFilter[], variable: string, scope: RdfAccessScope): void {
  filters.push({
    variable,
    operator: '$startsWith',
    value: scope.basePath,
  });
  if (scope.allowedGraphUrls !== undefined) {
    filters.push({
      variable,
      operator: '$in',
      values: scope.allowedGraphUrls.map((url) => DataFactory.namedNode(url) as unknown as Term),
    });
  }
  if (scope.deniedGraphUrls?.length) {
    filters.push({
      variable,
      operator: '$notIn',
      values: scope.deniedGraphUrls.map((url) => DataFactory.namedNode(url) as unknown as Term),
    });
  }
  for (const prefix of scope.deniedGraphPrefixes ?? []) {
    filters.push({
      variable,
      operator: '$notStartsWith',
      value: prefix,
    });
  }
}

function isVariable(value: RdfQueryTermPattern): value is RdfQueryVariable {
  return Boolean(value && typeof value === 'object' && 'variable' in value);
}

function intersectTermArrays(existing: unknown, incoming: Term[]): Term[] {
  if (!Array.isArray(existing)) {
    return incoming;
  }
  const incomingValues = new Set(incoming.map((term) => term.value));
  return existing.filter((value): value is Term => isTerm(value as any) && incomingValues.has((value as Term).value));
}

function unionTermArrays(existing: unknown, incoming: Term[]): Term[] {
  const byValue = new Map<string, Term>();
  if (Array.isArray(existing)) {
    for (const value of existing) {
      if (isTerm(value as any)) {
        byValue.set((value as Term).value, value as Term);
      }
    }
  }
  for (const term of incoming) {
    byValue.set(term.value, term);
  }
  return [...byValue.values()];
}

function scopeSearchSources(existing: RdfSearchScope | undefined, scope: RdfAccessScope): RdfSearchScope {
  const prefix = intersectSourcePrefix(existing?.sourcePrefix, scope.basePath);
  const deniedPrefixes = unionStringArrays(
    unionStringArrays(existing?.deniedSourcePrefixes, scope.deniedGraphPrefixes),
    scope.deniedSourcePrefixes,
  );
  const deniedSources = unionStringArrays(
    unionStringArrays(existing?.deniedSources, scope.deniedGraphUrls),
    scope.deniedSourceUrls,
  );

  if (prefix === false) {
    return {
      ...existing,
      allowedSources: [],
      deniedSources,
      deniedSourcePrefixes: deniedPrefixes,
    };
  }

  const allowedFromScope = (scope.allowedSourceUrls ?? scope.allowedGraphUrls)
    ?.filter((source) => sourceMatchesPrefix(source, prefix));
  const allowedSources = filterStringsByPrefix(
    intersectStringArrays(existing?.allowedSources, allowedFromScope),
    prefix,
  );

  return {
    ...existing,
    accessBasePath: scope.basePath,
    ...(prefix ? { sourcePrefix: prefix } : {}),
    ...(allowedSources ? { allowedSources } : {}),
    ...(deniedSources ? { deniedSources } : {}),
    ...(deniedPrefixes ? { deniedSourcePrefixes: deniedPrefixes } : {}),
  };
}

function scopeFactSources(existing: RdfSourceScope | undefined, scope: RdfAccessScope): RdfSourceScope | undefined {
  const prefix = existing?.sourcePrefix;
  const deniedPrefixes = nonEmptyStrings(unionStringArrays(existing?.deniedSourcePrefixes, scope.deniedSourcePrefixes));
  const deniedSources = nonEmptyStrings(unionStringArrays(existing?.deniedSources, scope.deniedSourceUrls));

  // Undefined means no source restriction; an explicitly empty list grants none.
  const allowedFromScope = scope.allowedSourceUrls;
  const allowedSources = filterStringsByPrefix(
    intersectStringArrays(existing?.allowedSources, allowedFromScope),
    prefix,
  );
  const hasAllowedRestriction = existing?.allowedSources !== undefined || allowedFromScope !== undefined;
  if (
    !existing
    && !prefix
    && !hasAllowedRestriction
    && !deniedSources
    && !deniedPrefixes
  ) {
    return undefined;
  }

  return {
    ...existing,
    ...(prefix ? { sourcePrefix: prefix } : {}),
    ...(hasAllowedRestriction && allowedSources !== undefined ? { allowedSources } : {}),
    ...(deniedSources ? { deniedSources } : {}),
    ...(deniedPrefixes ? { deniedSourcePrefixes: deniedPrefixes } : {}),
  };
}

function intersectSourcePrefix(left: string | undefined, right: string | undefined): string | false | undefined {
  if (!left) {
    return right;
  }
  if (!right) {
    return left;
  }
  if (left.startsWith(right)) {
    return left;
  }
  if (right.startsWith(left)) {
    return right;
  }
  return false;
}

function intersectStringArrays(left: string[] | undefined, right: string[] | undefined): string[] | undefined {
  if (!left) {
    return right ? uniqueStrings(right) : undefined;
  }
  if (!right) {
    return uniqueStrings(left);
  }
  const rightSet = new Set(right);
  return uniqueStrings(left.filter((value) => rightSet.has(value)));
}

function unionStringArrays(left: string[] | undefined, right: string[] | undefined): string[] | undefined {
  if (!left && !right) {
    return undefined;
  }
  return uniqueStrings([...(left ?? []), ...(right ?? [])]);
}

function filterStringsByPrefix(values: string[] | undefined, prefix: string | undefined): string[] | undefined {
  if (!values || !prefix) {
    return values;
  }
  return values.filter((value) => value.startsWith(prefix));
}

function sourceMatchesPrefix(source: string, prefix: string | undefined): boolean {
  return !prefix || source.startsWith(prefix);
}

function uniqueStrings(values: string[]): string[] {
  return [...new Set(values.filter((value) => value.length > 0))].sort();
}

function nonEmptyStrings(values: string[] | undefined): string[] | undefined {
  return values && values.length > 0 ? values : undefined;
}
