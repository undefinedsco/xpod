import { Parser } from 'sparqljs';
import type { IriTerm, SelectQuery, SparqlQuery } from 'sparqljs';

const QLEVER_SERVICE_HOST = 'qlever.cs.uni-freiburg.de';
const QLEVER_BUILTIN_PREFIX = `http://${QLEVER_SERVICE_HOST}/builtin-functions/`;
const QLEVER_EXTENSION_SERVICE_ENDPOINTS = new Set([
  `https://${QLEVER_SERVICE_HOST}/pathSearch/`,
  `https://${QLEVER_SERVICE_HOST}/spatialSearch/`,
  `https://${QLEVER_SERVICE_HOST}/textSearch/`,
  `https://${QLEVER_SERVICE_HOST}/external-values/`,
]);
const QLEVER_EXTENSION_SERVICE_PREFIXES = [
  `https://${QLEVER_SERVICE_HOST}/external-values-`,
  `http://${QLEVER_SERVICE_HOST}/builtin-functions/cached-result-with-name-`,
  `https://${QLEVER_SERVICE_HOST}/materializedView/`,
];

export interface UnsupportedSparqlQueryErrorOptions {
  code?: string;
  capability?: string;
  hint?: string;
  correction?: SparqlCorrection;
}

export type SparqlCorrectionAction =
  | 'rewrite_query'
  | 'constrain_graph_scope'
  | 'materialize_intermediate'
  | 'route_external_executor'
  | 'use_write_api';

export type SparqlCorrectionTarget =
  | 'embedded_rdf_engine'
  | 'trusted_client_or_federated_engine'
  | 'pod_write_api';

export interface SparqlCorrection {
  capability: string;
  primaryAction: SparqlCorrectionAction;
  availableActions: SparqlCorrectionAction[];
  target: SparqlCorrectionTarget;
  message: string;
}

export class UnsupportedSparqlQueryError extends Error {
  public readonly code: string;
  public readonly capability: string;
  public readonly hint: string;
  public readonly correction: SparqlCorrection;

  public constructor(message: string, options: UnsupportedSparqlQueryErrorOptions = {}) {
    const normalizedMessage = normalizeUnsupportedSparqlMessage(message);
    super(normalizedMessage);
    this.name = 'UnsupportedSparqlQueryError';
    this.code = options.code ?? 'rdf.sparql.unsupported_query_shape';
    this.capability = options.capability ?? inferUnsupportedSparqlCapability(normalizedMessage);
    this.hint = options.hint ?? unsupportedSparqlHint(this.capability);
    this.correction = options.correction ?? sparqlCorrectionForCapability(this.capability);
  }
}

function normalizeUnsupportedSparqlMessage(message: string): string {
  const noFallbackMatch = /^No compatibility SPARQL fallback configured for ([^:]+):\s*(.+)$/i.exec(message);
  if (noFallbackMatch) {
    return `Embedded SPARQL engine cannot execute ${noFallbackMatch[1]}: ${normalizeEmbeddedUnsupportedReason(noFallbackMatch[2])}`;
  }
  return normalizeEmbeddedUnsupportedReason(message);
}

function normalizeEmbeddedUnsupportedReason(reason: string): string {
  let normalized = reason
    .replace(/\s+fallback to compatibility engine\b/gi, ' is not supported by the embedded RDF engine')
    .replace(/\bis handled by the compatibility engine\b/gi, 'is not supported by the embedded RDF engine')
    .replace(/\bcompatibility fallback\b/gi, 'embedded RDF engine');
  if (/^unsupported shape$/i.test(normalized.trim())) {
    normalized = 'Query shape is not supported by the embedded RDF engine';
  }
  return normalized;
}

export class DisabledSparqlFeatureError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = 'DisabledSparqlFeatureError';
  }
}

export class NativeSparqlExecutionError extends Error {
  public readonly code = 'rdf.sparql.native_execution_error';

  public constructor(message: string) {
    super(message.startsWith('Native SPARQL engine failed:') ? message : `Native SPARQL engine failed: ${message}`);
    this.name = 'NativeSparqlExecutionError';
  }
}

export class NativeSparqlTimeoutError extends Error {
  public readonly code = 'rdf.sparql.timeout';

  public constructor(
    public readonly timeoutMs: number,
    detail?: string,
  ) {
    super(`Native SPARQL query timed out after ${timeoutMs}ms${detail ? `: ${detail}` : ''}`);
    this.name = 'NativeSparqlTimeoutError';
  }
}

function inferUnsupportedSparqlCapability(message: string): string {
  const normalized = message.toLowerCase();
  if (normalized.includes('subquer')) return 'sparql.query.subquery';
  if (normalized.includes('rdf-star')) return 'sparql.query.rdf_star';
  if (normalized.includes('property path')) return 'sparql.query.property_path';
  if (normalized.includes('default graph')) return 'sparql.graph.default';
  if (normalized.includes('graph variable')) return 'sparql.graph.variable';
  if (normalized.includes('graph outside') || normalized.includes('dataset scope')) return 'sparql.graph.scope';
  if (normalized.includes('update')) return 'sparql.update.authority';
  if (normalized.includes('construct')) return 'sparql.query.construct';
  if (normalized.includes('describe')) return 'sparql.query.describe';
  if (normalized.includes('wildcard')) return 'sparql.query.wildcard_projection';
  if (normalized.includes('having')) return 'sparql.query.having';
  if (normalized.includes('group by') || normalized.includes('grouped')) return 'sparql.query.group';
  if (normalized.includes('aggregate')) return 'sparql.query.aggregate';
  if (normalized.includes('values')) return 'sparql.query.values';
  if (/\bbind\b/.test(normalized)) return 'sparql.query.bind';
  if (normalized.includes('minus')) return 'sparql.query.minus';
  if (normalized.includes('exists')) return 'sparql.query.exists';
  if (normalized.includes('optional')) return 'sparql.query.optional';
  if (normalized.includes('union')) return 'sparql.query.union';
  if (normalized.includes('filter')) return 'sparql.query.filter';
  if (normalized.includes('function')) return 'sparql.query.function';
  return 'sparql.query.shape';
}

function unsupportedSparqlHint(capability: string): string {
  switch (capability) {
    case 'sparql.query.subquery':
      return 'Flatten the subquery into required graph patterns, materialize the intermediate result, or route it through a trusted external SPARQL executor for this access scope.';
    case 'sparql.query.property_path':
      return 'Rewrite property paths as explicit predicate patterns before sending the query to the embedded RDF engine.';
    case 'sparql.graph.default':
      return 'Use explicit named GRAPH clauses inside the Pod base path instead of relying on default graph semantics.';
    case 'sparql.graph.variable':
      return 'Constrain graph variables with finite named graph filters before executing the query.';
    case 'sparql.graph.scope':
      return 'Limit GRAPH/FROM/USING targets to explicit graph documents inside the current Pod base path.';
    case 'sparql.update.authority':
    case 'sparql.update.embedded_delta':
      return 'Use embedded SPARQL UPDATE shapes that resolve to explicit local graph documents, or apply the change through a higher-level write API.';
    case 'sparql.query.construct':
      return 'Use CONSTRUCT templates made of ordinary triples with IRI or variable predicates, and keep the WHERE shape within the embedded query subset.';
    case 'sparql.query.describe':
      return 'Describe explicit IRIs or variables bound by required graph patterns; avoid DESCRIBE shapes that depend on optional-only bindings.';
    case 'sparql.query.wildcard_projection':
      return 'Project explicit variables for grouped or expression SELECT queries instead of mixing wildcard and computed projections.';
    case 'sparql.query.having':
      return 'Keep HAVING as simple comparisons between supported aggregate aliases and RDF terms.';
    case 'sparql.query.group':
      return 'Group only variables bound by required graph patterns or local BINDs, and project grouped variables or aggregate aliases.';
    case 'sparql.query.aggregate':
      return 'Use supported grouped aggregate shapes with variables bound by required graph patterns.';
    case 'sparql.query.values':
      return 'Bind VALUES variables from required graph patterns first, and avoid VALUES rows that introduce only standalone bindings.';
    case 'sparql.query.bind':
      return 'Order BIND expressions after the required graph patterns that bind every variable they reference.';
    case 'sparql.query.minus':
      return 'Make MINUS share at least one variable with the required query shape, and avoid nested dependent groups.';
    case 'sparql.query.exists':
      return 'Make FILTER EXISTS/NOT EXISTS share variables with required graph patterns, and avoid nested dependent groups.';
    case 'sparql.query.optional':
      return 'Keep OPTIONAL branches tied to variables already bound by required graph patterns.';
    case 'sparql.query.union':
      return 'Keep UNION branches as required graph-pattern branches with compatible projected variables.';
    case 'sparql.query.filter':
      return 'Use simple FILTER expressions over variables bound by required graph patterns.';
    case 'sparql.query.function':
      return 'Use the embedded engine supported XPath string functions, or precompute unsupported function results with BIND/materialized data.';
    case 'sparql.query.rdf_star':
      return 'Materialize RDF-star annotations as ordinary RDF resources or reification before querying this embedded engine.';
    default:
      return 'Rewrite the query to an embedded RDF engine supported shape, or route it through a trusted external SPARQL executor for this access scope.';
  }
}

export function sparqlCorrectionForCapability(capability: string): SparqlCorrection {
  if (capability === 'sparql.geosparql') {
    return {
      capability,
      primaryAction: 'route_external_executor',
      availableActions: [ 'route_external_executor', 'materialize_intermediate' ],
      target: 'trusted_client_or_federated_engine',
      message: 'Route GeoSPARQL to a trusted external executor until Xpod has a concrete native product workload.',
    };
  }
  if (capability === 'sparql.federation.service') {
    return {
      capability,
      primaryAction: 'route_external_executor',
      availableActions: [ 'route_external_executor' ],
      target: 'trusted_client_or_federated_engine',
      message: 'Execute SERVICE federation from a trusted client-side or federated query layer.',
    };
  }
  if (capability === 'sparql.update.authority' || capability === 'sparql.update.embedded_delta') {
    return {
      capability,
      primaryAction: 'use_write_api',
      availableActions: [ 'use_write_api', 'rewrite_query' ],
      target: 'pod_write_api',
      message: 'Apply the update through the Pod write authority and its prepared-delta contract.',
    };
  }
  if (capability === 'sparql.query.subquery' || capability === 'sparql.query.rdf_star') {
    return {
      capability,
      primaryAction: 'materialize_intermediate',
      availableActions: [ 'materialize_intermediate', 'rewrite_query', 'route_external_executor' ],
      target: 'embedded_rdf_engine',
      message: 'Materialize the unsupported intermediate result before retrying, or route it through a trusted external executor.',
    };
  }
  if (capability.startsWith('sparql.graph.')) {
    return {
      capability,
      primaryAction: 'constrain_graph_scope',
      availableActions: [ 'constrain_graph_scope', 'rewrite_query' ],
      target: 'embedded_rdf_engine',
      message: 'Constrain graph scope to named graph documents inside the current Pod base path.',
    };
  }
  return {
    capability,
    primaryAction: 'rewrite_query',
    availableActions: [ 'rewrite_query', 'route_external_executor' ],
    target: 'embedded_rdf_engine',
    message: 'Rewrite the query to a shape supported by the Pod query engine, or route it through a trusted external executor.',
  };
}

interface SparqlExtensions {
  usesQleverExtensionService: boolean;
  usesQleverTextSearch: boolean;
}

interface ServerOwnedSparqlAnalysis extends SparqlExtensions {
  parsed: SparqlQuery;
}

export function isQleverContainsWord(predicate: unknown): boolean {
  if (!predicate || typeof predicate !== 'object') return false;
  const term = predicate as Record<string, unknown>;
  return term.termType === 'NamedNode' && term.value === QLEVER_BUILTIN_PREFIX + 'contains-word';
}

/** Parse and validate the common dataset and SERVICE boundary. */
export function analyzeServerOwnedSparql(
  query: string | SparqlQuery,
  basePath: string,
): ServerOwnedSparqlAnalysis {
  const parsed = typeof query === 'string' ? parseServerOwnedSparql(query, basePath) : query;
  const extensions: SparqlExtensions = { usesQleverExtensionService: false, usesQleverTextSearch: false };
  inspectExtensions(parsed, extensions);
  if (parsed.type !== 'update') {
    assertDatasetScope(queryFromClause(parsed), basePath);
  }
  return { parsed, ...extensions };
}

export function parseServerOwnedSparql(query: string, baseIRI: string): SparqlQuery {
  // sparqljs checks grouped projections before attaching query-level VALUES.
  // Validate each complete SELECT instead, including subqueries.
  const parsed = new Parser({
    baseIRI,
    prefixes: { ql: QLEVER_BUILTIN_PREFIX },
    skipUngroupedVariableCheck: true,
  }).parse(query);
  if (!groupedProjectionsValid(parsed)) throw new Error('Grouped SELECT projects an ungrouped variable or reuses a variable already in scope');
  return parsed;
}

function groupedProjectionsValid(value: unknown): boolean {
  if (Array.isArray(value)) return value.every(groupedProjectionsValid);
  if (!value || typeof value !== 'object' || 'termType' in value) return true;
  if ('queryType' in value && value.queryType === 'SELECT' && !groupedSelectProjectionValid(value as SelectQuery)) {
    return false;
  }
  return Object.values(value).every(groupedProjectionsValid);
}

function groupedSelectProjectionValid(query: SelectQuery): boolean {
  if (!query.group && !query.variables.some((entry) => 'expression' in entry && hasProjectionAggregate(entry.expression))) return true;
  const available = new Set<string>();
  for (const grouping of query.group ?? []) {
    if (grouping.variable) available.add(grouping.variable.value);
    else if ('termType' in grouping.expression && grouping.expression.termType === 'Variable') {
      available.add(grouping.expression.value);
    }
  }
  for (const row of query.values ?? []) {
    for (const key of Object.keys(row)) available.add(key.replace(/^\?/u, ''));
  }
  for (const entry of query.variables) {
    if ('expression' in entry) {
      if (available.has(entry.variable.value)
        || !projectionDependencies(entry.expression).every((name) => available.has(name))) return false;
      available.add(entry.variable.value);
    } else if ('termType' in entry && entry.termType === 'Variable' && !available.has(entry.value)) {
      return false;
    }
  }
  return true;
}

function hasProjectionAggregate(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(hasProjectionAggregate);
  if (!value || typeof value !== 'object' || !('type' in value)) return false;
  return value.type === 'aggregate'
    || ((value.type === 'operation' || value.type === 'functionCall') && 'args' in value && hasProjectionAggregate(value.args));
}

function projectionDependencies(value: unknown): string[] {
  if (Array.isArray(value)) return value.flatMap(projectionDependencies);
  if (!value || typeof value !== 'object') return [];
  if ('termType' in value && value.termType === 'Variable' && 'value' in value && typeof value.value === 'string') {
    return [value.value];
  }
  if ('type' in value && (value.type === 'operation' || value.type === 'functionCall') && 'args' in value) {
    return projectionDependencies(value.args);
  }
  return [];
}

/** Validate only the server-owned graph and SERVICE boundary before native QLever execution. */
export function assertServerOwnedNativeSparqlQuery(query: string, basePath: string): boolean {
  return analyzeServerOwnedSparql(query, basePath).usesQleverExtensionService;
}

function isQleverExtensionServiceEndpoint(value: unknown): boolean {
  if (value === null || typeof value !== 'object') return false;
  const endpoint = value as Record<string, unknown>;
  if (endpoint.termType !== 'NamedNode' || typeof endpoint.value !== 'string') return false;
  return QLEVER_EXTENSION_SERVICE_ENDPOINTS.has(endpoint.value)
    || QLEVER_EXTENSION_SERVICE_PREFIXES.some((prefix) => (endpoint.value as string).startsWith(prefix));
}

function inspectExtensions(value: unknown, extensions: SparqlExtensions): void {
  if (Array.isArray(value)) {
    for (const item of value) inspectExtensions(item, extensions);
    return;
  }
  if (value === null || typeof value !== 'object') return;
  const record = value as Record<string, unknown>;
  if (record.type === 'service') {
    if (!isQleverExtensionServiceEndpoint(record.name)) {
      throw new DisabledSparqlFeatureError(
        'SPARQL SERVICE federation is disabled for server-owned Pod queries',
      );
    }
    extensions.usesQleverExtensionService = true;
  }
  if (isQleverContainsWord(record.predicate)) extensions.usesQleverTextSearch = true;
  for (const child of Object.values(record)) inspectExtensions(child, extensions);
}

function assertDatasetScope(
  datasets: { default: IriTerm[]; named: IriTerm[] },
  basePath: string,
): void {
  for (const graph of [ ...datasets.default, ...datasets.named ]) {
    if (!graph.value.startsWith(basePath)) {
      throw new DisabledSparqlFeatureError(
        `SPARQL dataset graph is outside the server-owned Pod scope: ${graph.value}`,
      );
    }
  }
}

function queryFromClause(query: SparqlQuery): { default: IriTerm[]; named: IriTerm[] } {
  const from = 'from' in query ? query.from : undefined;
  return {
    default: from?.default ?? [],
    named: from?.named ?? [],
  };
}
