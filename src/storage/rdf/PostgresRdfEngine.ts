import { createHash, randomUUID } from 'node:crypto';
import { DataFactory, termToId } from 'n3';
import type { Quad, Term } from '@rdfjs/types';
import type { PGlite } from '@electric-sql/pglite';
import { openPglite } from '../database/pglite';
import { ConflictHttpError } from '@solid/community-server/dist/util/errors/ConflictHttpError';
import { assertActiveFencingLeases } from '../locking/FencingToken';
import { getLoggerFor } from 'global-logger-factory';
import { getSharedPool, releaseSharedPool } from '../database/PostgresPoolManager';
import { RDF_TERM_VALUE_HEAD_LENGTH, rdfTermValueHead } from './RdfTermDictionary';
import { joinPropertyPath, queryHasPropertyPath } from './RdfPropertyPath';
import { compileGraphGroupBody, graphGroupCandidates } from './RdfGraphGroup';
import { extendRdfExpressionBinding, hasVolatileRdfExpression, withRdfExpressionContext } from './RdfExpressionContext';
import {
  compareSparqlOrderTerms,
  effectiveRdfBoolean,
  evaluateRdfScalarFunction,
  hasCompatibleSharedBinding,
  isFiniteNumericLexical,
  isRdfNumericDatatype,
  isRdfNumericTerm,
  joinSolutionMappings,
  rdfNumericValue,
  requiresSparqlAggregation,
  sparqlConcat,
  sparqlAggregateLiteral,
  sparqlStrdt,
  sparqlStringCase,
  sparqlStringLength,
  sparqlStrlang,
  sparqlSubstring,
} from './RdfTermSemantics';
import { rdfSubjectStarJoinKey, rdfSubjectStarJoinPlanMarker } from './RdfJoinShape';
import { describeFusionRankPlan } from './RdfFusionRankPlan';
import { RdfTextIndex } from './RdfTextIndex';
import { RdfVectorIndex } from './RdfVectorIndex';
import { PostgresRdfTextIndex, type PostgresRdfTextIndexOptions } from './PostgresRdfTextIndex';
import { PostgresRdfVectorIndex, type PostgresRdfVectorIndexOptions } from './PostgresRdfVectorIndex';
import { PostgresRdfStatisticsStore } from './PostgresRdfStatisticsStore';
import type { RdfStatisticsDimensionKind, RdfStatisticsPairKind } from './RdfStatisticsStore';
import { NativeSparqlExecutionError } from './RdfSparqlBoundary';
import type {
  RdfBindingRow,
  RdfDerivedIndexMaintenanceResult,
  RdfDerivedIndexRefreshOptions,
  RdfDerivedIndexRefreshResult,
  RdfEngineColdStartPhaseStats,
  RdfEngineColdStartStats,
  RdfEngineLifecycleStats,
  RdfDerivedCacheStats,
  RdfDerivedCacheEvictionStats,
  RdfDerivedCacheScopeEntry,
  RdfDerivedCacheScopeStatsOptions,
  RdfSlowQueryDerivedCacheExplain,
  RdfEngineLike,
  RdfEngineStorageStats,
  RdfStorageStatsOptions,
  RdfSourceScope,
  RdfCardinalityDistributions,
  RdfCardinalityTerm,
  RdfIndexMetrics,
  RdfIndexPutOptions,
  RdfIndexSpaceObject,
  RdfIndexStats,
  RdfLiteralDatatypeDistribution,
  RdfBoundedPath,
  RdfBoundedPathSearchOptions,
  RdfBoundedPathSearchResult,
  RdfPathEdgeDirection,
  RdfMaterializedViewActivationInput,
  RdfMaterializedViewActivationResult,
  RdfMaterializedResultCacheStats,
  RdfMaterializedViewBindingSource,
  RdfMaterializedViewBuildInput,
  RdfMaterializedViewBuildResult,
  RdfMaterializedViewReadResult,
  RdfSchemaExplorerOptions,
  RdfSchemaExplorerResult,
  RdfSchemaExplorerTermEntry,
  RdfTextChunkInput,
  RdfTextIndexLike,
  RdfTextIndexOptions,
  RdfTextSearchOptions,
  RdfTextSearchPattern,
  RdfTextSearchResult,
  RdfTextSourceInput,
  RdfTextSourceListOptions,
  RdfTextSourceMetadata,
  RdfQuery,
  RdfQueryCacheExplain,
  RdfQueryMetrics,
  RdfQueryPlannerExplain,
  RdfQueryResultCacheStats,
  RdfQueryTemplateCacheStats,
  RdfAccessControlOverrideIndexStats,
  RdfQueryResult,
  RdfQueryTemplateCacheExplain,
  RdfPlannerStatsRefreshResult,
  RdfPgAccelerationProfile,
  RdfPgAccelerationProvider,
  RdfPgAccelerationStats,
  RdfSlowQueryStats,
  RdfSlowQueryStatsEntry,
  RdfPatternQuery,
  RdfQueryFilter,
  RdfQueryPattern,
  RdfQueryPatternKey,
  RdfQueryTermPattern,
  RdfQueryCacheScope,
  RdfQueryCacheScopeDescriptor,
  RdfQueryMaterializedResultOptions,
  RdfQueryFilterValue,
  RdfQueryAggregate,
  RdfQueryBind,
  RdfBindExpression,
  RdfValuesBindingSource,
  RdfOptionalQueryGroup,
  RdfUnionQueryGroup,
  RdfMinusQueryGroup,
  RdfExistsQueryGroup,
  RdfQuadIndexScanResult,
  RdfQuadScanOptions,
  RdfSlotTermKeyRange,
  RdfSourceInput,
  RdfStoragePattern,
  RdfVectorChunkInput,
  RdfVectorIndexLike,
  RdfVectorIndexOptions,
  RdfVectorSearchOptions,
  RdfVectorSearchPattern,
  RdfVectorSearchResult,
  RdfVectorSourceInput,
  Rdf3xIndexStats,
  Rdf3xObjectRangePattern,
  Rdf3xObjectTextSearchPattern,
  Rdf3xPairProjectionName,
  Rdf3xTermMetadataPattern,
  Rdf3xTermProjectionName,
  Rdf3xTermTypePatternValue,
  RdfBulkLoadStats,
  RdfQueryPlannerHistogramHint,
  RdfTermRewriteInput,
  RdfTermRewriteResult,
  RdfTermRewriteSkippedTerm,
  RdfTermKind,
  RdfNativeSparqlQueryOptions,
  RdfNativeSparqlResult,
} from './types';
import type { QueryOptions, QuintPattern, TermMatch, TermName, TermOperators } from '../quint/types';
import { isTerm } from '../quint/types';

const { namedNode, quad } = DataFactory;
const XSD_STRING = 'http://www.w3.org/2001/XMLSchema#string';
const XSD_INTEGER = 'http://www.w3.org/2001/XMLSchema#integer';
const XSD_DECIMAL = 'http://www.w3.org/2001/XMLSchema#decimal';
const RDF_LANG_STRING = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#langString';
const RDF_TYPE = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type';
const POSTGRES_RDF_SCHEMA_VERSION = 1;
const RDF_FENCING_TOKENS_TABLE = 'rdf_fencing_tokens';
const PG_STRING_ESCAPE = '\u001f';
const POSTGRES_RDF_WRITE_RETRY_DELAYS_MS = [100, 250, 500, 1000, 2000];
/**
 * The native engine reads the facts and their statistics in many statements. With
 * the default isolation each of them sees the latest commit, so a write in between
 * makes one query work on two versions of the data: it fails, or reads past the end
 * of a block and ends the database process, which restarts the whole database.
 */
const BEGIN_ONE_SNAPSHOT = 'BEGIN ISOLATION LEVEL REPEATABLE READ';
const RETRYABLE_POSTGRES_WRITE_ERROR_CODES = new Set(['40P01', '40001']);
const RDF_QUERY_RESULT_CACHE_TABLE = 'rdf_query_result_cache';
const RDF_MATERIALIZED_RESULT_CACHE_TABLE = 'rdf_materialized_result_cache';
const RDF_MATERIALIZED_VIEW_TABLE = 'rdf_materialized_views';
const RDF_MATERIALIZED_VIEW_CELL_TABLE = 'rdf_materialized_view_cells';
const RDF_DIRTY_SOURCE_TABLE = 'rdf_dirty_sources';
const RDF_MAINTENANCE_LEASE_TABLE = 'rdf_maintenance_leases';
const PG_PLANNER_SAMPLE_BINDINGS = 16;
const PG_BOUND_SOURCE_EXACT_SEARCH_MAX = 32;
const PG_FACTS_BATCH_BOUND_TERM_MIN_ROWS = 32;
const PG_SEARCH_CANDIDATE_BUDGET_MIN = 256;
const PG_SEARCH_CANDIDATE_BUDGET_MAX = 4_096;
const PG_SEARCH_CANDIDATE_BUDGET_MULTIPLIER = 32;
const RDF_ACCESS_CONTROL_OVERRIDE_TABLE = 'rdf_access_control_overrides';
const RDF_TERMS_TABLE = 'rdf_terms';
const RDF_DERIVED_INDEX_MAINTENANCE_LEASE = 'rdf-derived-indexes';
const RDF_QUERY_RESULT_CACHE_KEY_VERSION = 2;
const RDF_MATERIALIZED_RESULT_CACHE_KEY_VERSION = 1;
const RDF_QUERY_TEMPLATE_CACHE_KEY_VERSION = 1;
const DEFAULT_QUERY_RESULT_CACHE_MAX_ENTRIES = 512;
const DEFAULT_QUERY_RESULT_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const DEFAULT_QUERY_RESULT_CACHE_MAX_BYTES = 64 * 1024 * 1024;
const DEFAULT_MATERIALIZED_RESULT_CACHE_MAX_ENTRIES = 256;
const DEFAULT_MATERIALIZED_RESULT_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const DEFAULT_MATERIALIZED_RESULT_CACHE_MAX_BYTES = 64 * 1024 * 1024;
const DEFAULT_RDF_MATERIALIZED_VIEW_VERSION = 'default';
const DEFAULT_QUERY_TEMPLATE_CACHE_MAX_ENTRIES = 512;
const DEFAULT_QUERY_TEMPLATE_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_COMPILED_SQL_TEMPLATES_PER_QUERY_TEMPLATE = 8;
const DEFAULT_DERIVED_CACHE_MAX_BYTES = 0;
const DEFAULT_DERIVED_CACHE_SCOPE_MAX_BYTES = 0;
const DEFAULT_DERIVED_CACHE_SCOPE_STATS_MAX_ENTRIES = 10;
const MAX_DERIVED_CACHE_SCOPE_STATS_ENTRIES = 100;
const POSTGRES_RDF_BULK_UNNEST_CHUNK_SIZE = 5000;
const POSTGRES_RDF_BULK_STAGING_MIN_ROWS = 5001;
const DEFAULT_QUERY_EXPLAIN_SLOW_MS = 1_000;
const DEFAULT_QUERY_EXPLAIN_LARGE_SCAN_ROWS = 100_000;
const DEFAULT_QUERY_EXPLAIN_SCAN_AMPLIFICATION = 100;
const DEFAULT_QUERY_EXPLAIN_SLOW_QUERY_MAX_ENTRIES = 20;
const PLANNER_HISTOGRAM_CACHE_TTL_MS = 5_000;
const PLANNER_HISTOGRAM_HINT_LIMIT = 100;
const POSTGRES_RDF_SESSION_OPTIONS = '-c jit=off';
const RESULT_CACHE_REQUIRED_CAPABILITIES = [
  'cache.result',
];
const ACL_ACCESS_TO = 'http://www.w3.org/ns/auth/acl#accessTo';
const ACL_DEFAULT = 'http://www.w3.org/ns/auth/acl#default';
const ACP_ACCESS_CONTROL = 'http://www.w3.org/ns/solid/acp#accessControl';
const ACP_APPLY = 'http://www.w3.org/ns/solid/acp#apply';
const PG_ENGINE_SQL_HOT_OPERATOR_CAPABILITIES = [
  'scan.exact_graph',
  'scan.graph_prefix',
  'scan.term_in',
  'join.required_bgp',
  'join.values',
  'aggregate.count',
  'aggregate.numeric',
] as const;
const HOT_OPERATOR_REQUIRED_CAPABILITIES = [
  ...PG_ENGINE_SQL_HOT_OPERATOR_CAPABILITIES,
  ...RESULT_CACHE_REQUIRED_CAPABILITIES,
];
const SQL_ABI_ALLOWED_CAPABILITIES = [
  'cache.result',
];
const RDF_PLANNER_STATS_TABLES = [
  'rdf_terms',
  'rdf_sources',
  'rdf_quads',
] as const;
const RDF_SHARED_PLANNER_STATS_TABLES = [
  'xpod_rdf.rdf_stats_pod',
  'xpod_rdf.rdf_stats_dimension',
  'xpod_rdf.rdf_stats_pair',
  'xpod_rdf.rdf_stats_membership',
  'xpod_rdf.rdf_stats_metrics',
  'xpod_rdf.rdf_stats_distributions',
] as const;

type PgPatternKey = 'graph' | 'subject' | 'predicate' | 'object';
type PgTermKey = 'subject' | 'predicate' | 'object';
type PgIndexedColumn = 'graph_id' | 'subject_id' | 'predicate_id' | 'object_id';
type PgPermutationName = 'SPO' | 'SOP' | 'PSO' | 'POS' | 'OSP' | 'OPS';

interface PgPermutation {
  name: PgPermutationName;
  indexName: string;
  columns: PgIndexedColumn[];
}


interface PgResolvedPattern {
  ids: Partial<Record<PgPatternKey, number>>;
  idSets: Partial<Record<PgPatternKey, number[]>>;
  excludedIdSets: Partial<Record<PgPatternKey, number[]>>;
  termFilters: Partial<Record<PgPatternKey, PgResolvedTermFilter>>;
  graphPrefix?: string;
  graphPrefixIds?: number[];
  objectRange?: PgObjectRange;
  unresolved?: PgPatternKey;
}

interface PgResolvedTermFilter {
  excludedPrefixes?: string[];
  termType?: Rdf3xTermTypePatternValue;
  language?: string;
  notLanguage?: string;
  langMatches?: string;
  datatype?: PgResolvedDatatypeFilter;
  notDatatype?: PgResolvedDatatypeFilter;
  textSearches?: PgTextSearch[];
}

type PgResolvedDatatypeFilter =
  | { kind: 'id'; id: number }
  | { kind: 'xsd-string' }
  | { kind: 'unknown' };

interface PgTextSearch {
  operator: '$contains' | '$endsWith';
  value: string;
}

interface PgObjectRange {
  mode: 'numeric' | 'lexical';
  min?: number | string;
  minInclusive?: boolean;
  max?: number | string;
  maxInclusive?: boolean;
}

interface PgQuadIdRow {
  graph_id: number;
  subject_id: number;
  predicate_id: number;
  object_id: number;
}


type PgDirtySourceOperation = 'upsert' | 'delete';

interface PgCompiledScan {
  sql: string;
  params: unknown[];
  countSql: string;
  countParams: unknown[];
  indexChoice: string;
  queryPlan: string[];
}

interface PgCompiledJoinPattern {
  pattern: RdfStoragePattern;
  variables: Partial<Record<PgPatternKey, string>>;
  equalities: PgPatternEquality[];
}

interface PgCompiledValuesSource {
  variables: string[];
  rows: number[][];
}

interface PgCompiledSlotFilterSource {
  variable: string;
  values: number[];
}

interface PgJoinSource {
  inputIndex: number;
  alias: string;
  entry: PgCompiledJoinPattern;
  resolved: PgResolvedPattern;
  permutation: PgPermutation;
  estimateRows: number;
}

interface PgCompiledJoin {
  sql: string;
  params: unknown[];
  countSql?: string;
  countParams: unknown[];
  indexChoice: string;
  queryPlan: string[];
  variableAliases: Map<string, string>;
  sourceEstimates: Array<{ inputIndex: number; estimateRows: number; hasGraphPrefixFanout: boolean }>;
  unresolved?: PgPatternKey;
}

interface PgPatternEquality {
  variable: string;
  left: PgPatternKey;
  right: PgPatternKey;
}

interface PgAggregateSqlExpression {
  variableName: string;
  alias: string;
  type: 'integer' | 'decimal';
  expression: string;
  sql: string;
}

interface PgFactsQueryOptions {
  start?: number;
  planPrefix?: string[];
}

type PgRequiredSource =
  | { kind: 'pattern'; pattern: RdfQueryPattern; originalIndex: number }
  | { kind: 'values'; source: RdfValuesBindingSource; originalIndex: number }
  | { kind: 'text'; pattern: RdfTextSearchPattern; originalIndex: number }
  | { kind: 'vector'; pattern: RdfVectorSearchPattern; originalIndex: number };

interface PgRequiredSourceChoice {
  source: PgRequiredSource;
  originalOrder: number;
  priority: number;
  connected: boolean;
  disconnectedPenalty: number;
  inputRows: number;
  estimateRows: number;
  baseRows: number;
  variableDistinctRows: Record<string, number>;
  outputRows: number;
  costRows: number;
  cpuCostRows: number;
  ioCostRows: number;
  futureCostRows: number;
  futureCostBounded: boolean;
  totalCostRows: number;
}

const PG_PLANNER_SUFFIX_LOOKAHEAD_WIDTH = 6;
const PG_PLANNER_SUFFIX_LOOKAHEAD_DEPTH = 6;

interface PgNumericAggregateFactsCutoverDecision {
  minSourceRows: number;
  maxSourceRows: number;
  threshold: number;
}

interface PgQueryResultCacheRow {
  result_json: string;
  row_count: number;
  query_shape?: string;
}

interface PgQueryTemplateCacheEntry {
  templateKey: string;
  templateShape: string;
  compiledSqlTemplates: Map<string, PgCompiledSqlTemplateCacheEntry>;
  hitCount: number;
  createdAtMs: number;
  lastHitAtMs: number;
}

interface PgCompiledSqlTemplateCacheEntry {
  shapeKey: string;
  physicalShape: string;
  hitCount: number;
  createdAtMs: number;
  lastHitAtMs: number;
}

type PgDerivedCacheCandidateKind = 'query-result' | 'materialized-result' | 'query-template';

interface PgCacheCounterStats {
  hitCount: number;
  missCount: number;
  refreshCount: number;
  storeCount: number;
  bypassCount: number;
  disabledCount: number;
}

type PgCacheCounterKind = keyof PgCacheCounterStats;

interface PgDerivedCacheCandidate {
  kind: PgDerivedCacheCandidateKind;
  cacheKey: string;
  scopeHash?: string;
  factsDataVersion?: number;
  bytes: number;
  createdAtMs: number;
  lastUsedAtMs: number;
}

interface PgDerivedCacheScopeStats {
  scopeVersionCount: number;
  scopeEntries: RdfDerivedCacheScopeEntry[];
  largestScopeBytes: number;
  largestScopeHash?: string;
  largestScopeFactsDataVersion?: number;
}

interface PgQueryTemplateResolution {
  queryShape: string;
  cacheScope: PgResolvedQueryCacheScope;
  cacheKey: string;
  templateKey: string;
  planMarker: string;
  explain: RdfQueryTemplateCacheExplain;
}

interface PgMaterializedResultResolution {
  shape: string;
  cacheKey: string;
  planMarker: string;
}

interface PgMaterializedResultCacheRow extends PgQueryResultCacheRow {
  template_key?: string;
}

interface PgMaterializedViewRow {
  view_key: string;
  view_version: string;
  scope_hash: string;
  facts_data_version: number | string;
  variables: string[] | string;
  row_count: number | string;
  active: boolean | string;
  created_at: string;
  activated_at: string | null;
}

interface PgMaterializedViewCellRow {
  row_index: number | string;
  variable: string;
  term_json: string;
}

interface PgNormalizedSchemaExplorerOptions {
  query: string;
  graphPrefix: string;
  limit: number;
}

interface PgNormalizedPathSearchOptions {
  direction: 'out' | 'in' | 'both';
  graphPrefix: string;
  maxDepth: number;
  maxPaths: number;
}

interface PgPathEdgeRow {
  graph_id: number;
  subject_id: number;
  predicate_id: number;
  object_id: number;
}

interface PgPathEdgeState extends PgPathEdgeRow {
  direction: RdfPathEdgeDirection;
}

interface PgPathState {
  nodeIds: number[];
  edges: PgPathEdgeState[];
}

interface PgResolvedQueryCacheScope {
  shape: string;
  hash: string;
  principal: string | null;
  basePath: string | null;
  mode: string | null;
  authorizationModel: string | null;
  permissionVersion: string | null;
  allowedGraphUrls: string[] | null;
  deniedGraphUrls: string[] | null;
  deniedGraphPrefixes: string[] | null;
  allowedSourceUrls: string[] | null;
  deniedSourceUrls: string[] | null;
  deniedSourcePrefixes: string[] | null;
}

interface RdfAccessControlCacheInvalidation {
  fallbackScopes: RdfAccessControlInvalidationScope[];
  sourceKeys: string[];
  sourceTargets: RdfAccessControlOverrideTargets[];
}

interface RdfAccessControlInvalidationScope {
  basePath: string;
  permissionVersions: string[] | null;
}

interface RdfAccessControlOverrideTargets {
  sourceKey: string;
  basePaths: string[];
  sourceVersion: string | null;
}

interface PgQueryExplainOptions {
  query?: RdfQuery;
  template: PgQueryTemplateResolution;
  factsDataVersion?: number;
  resultCache?: RdfQueryCacheExplain;
  materializedCache?: RdfQueryCacheExplain;
}

interface SerializedRdfTerm {
  termType: 'NamedNode' | 'BlankNode' | 'DefaultGraph' | 'Literal';
  value: string;
  language?: string;
  datatype?: string;
}

interface SerializedRdfQueryResult {
  bindings: Array<Record<string, SerializedRdfTerm>>;
  count?: number;
  sourcePlan?: string[];
  sourceIndexChoices?: string[];
}

interface PgAccelerationCapabilityProbe {
  provider: RdfPgAccelerationProvider;
  version: string;
  capabilities: string[];
}

const TERM_KEYS: PgTermKey[] = ['subject', 'predicate', 'object'];
const PATTERN_KEYS: PgPatternKey[] = ['graph', 'subject', 'predicate', 'object'];
const RDF_FACTS_TABLE = 'rdf_quads';

const TERM_COLUMN: Record<PgPatternKey, PgIndexedColumn> = {
  graph: 'graph_id',
  subject: 'subject_id',
  predicate: 'predicate_id',
  object: 'object_id',
};

const PERMUTATIONS: PgPermutation[] = [
  { name: 'SPO', indexName: 'rdf_quads_spog', columns: ['subject_id', 'predicate_id', 'object_id', 'graph_id'] },
  { name: 'SOP', indexName: 'rdf_quads_sopg', columns: ['subject_id', 'object_id', 'predicate_id', 'graph_id'] },
  { name: 'PSO', indexName: 'rdf_quads_psog', columns: ['predicate_id', 'subject_id', 'object_id', 'graph_id'] },
  { name: 'POS', indexName: 'rdf_quads_posg', columns: ['predicate_id', 'object_id', 'subject_id', 'graph_id'] },
  { name: 'OSP', indexName: 'rdf_quads_ospg', columns: ['object_id', 'subject_id', 'predicate_id', 'graph_id'] },
  { name: 'OPS', indexName: 'rdf_quads_opsg', columns: ['object_id', 'predicate_id', 'subject_id', 'graph_id'] },
];

const OBJECT_RANGE_KINDS: RdfTermKind[] = ['iri', 'literal', 'blank'];
const DEFAULT_RDF_MAINTENANCE_LEASE_TTL_MS = 120_000;
const DEFAULT_NUMERIC_AGGREGATE_FACTS_CUTOVER_MAX_SOURCE_ROWS = 64;

type RdfTextIndexInput = PostgresRdfTextIndexOptions | RdfTextIndexOptions | RdfTextIndexLike;
type RdfVectorIndexInput = PostgresRdfVectorIndexOptions | RdfVectorIndexOptions | RdfVectorIndexLike;

interface AsyncSqlExecutor {
  query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]>;
  exec(sql: string, params?: unknown[]): Promise<void>;
  copyFromRows?(input: AsyncSqlCopyFromRowsInput): Promise<boolean>;
  transaction<T>(fn: (tx: AsyncSqlExecutor) => Promise<T>, begin?: string): Promise<T>;
  close(): Promise<void>;
}

interface AsyncSqlCopyFromRowsInput {
  table: string;
  columns: string[];
  rows: Iterable<readonly unknown[]>;
}

interface PgCopyFromRowsStats {
  attempts: number;
  succeeded: number;
  fallbacks: number;
  rows: number;
  tables: Map<string, { statements: number; rows: number }>;
}

export interface PostgresRdfEngineOptions {
  driver?: 'pglite' | 'pg';
  dataDir?: string;
  connectionString?: string;
  host?: string;
  port?: number;
  database?: string;
  user?: string;
  password?: string;
  pool?: any;
  autoOpen?: boolean;
  queryResultCacheEnabled?: boolean;
  queryResultCacheMaxEntries?: number;
  queryResultCacheTtlMs?: number;
  queryResultCacheMaxBytes?: number;
  materializedResultCacheEnabled?: boolean;
  materializedResultCacheMaxEntries?: number;
  materializedResultCacheTtlMs?: number;
  materializedResultCacheMaxBytes?: number;
  derivedCacheMaxBytes?: number;
  derivedCacheScopeMaxBytes?: number;
  queryTemplateCacheMaxEntries?: number;
  queryTemplateCacheTtlMs?: number;
  queryExplainSlowMs?: number;
  queryExplainLargeScanRows?: number;
  queryExplainSlowQueryMaxEntries?: number;
  rdfAccelerationProfile?: RdfPgAccelerationProfile;
  rdfAccelerationRequiredCapabilities?: string[];
  maintenanceIntervalMs?: number;
  maintenanceSourceBatchSize?: number;
  maintenanceLeaseTtlMs?: number;
  maintenanceLeaseOwner?: string;
  numericAggregateFactsCutoverMaxSourceRows?: number;
  textIndex?: RdfTextIndexInput;
  vectorIndex?: RdfVectorIndexInput;
  nativeSparqlEnabled?: boolean;
}

interface PostgresRdfTermRow {
  id: number;
  kind: RdfTermKind;
  value: string;
  value_head: string;
  datatype_id: number | null;
  lang: string | null;
  hash: string;
  normalized_text: string | null;
  numeric_value: number | null;
  created_at: string;
}

interface PostgresRdfSourceRow {
  id: number;
  source: string;
  workspace: string;
  local_path: string | null;
  content_type: string | null;
  last_indexed_at: string | null;
  source_version: string | null;
}

interface RdfTermIdentity {
  kind: RdfTermKind;
  value: string;
  valueHead: string;
  datatypeId: number | null;
  lang: string | null;
  normalizedText: string | null;
  numericValue: number | null;
  hash: string;
}

interface RdfTermDictionaryMissingEntry {
  identity: RdfTermIdentity;
  term: Term;
  indexes: number[];
}

function toPgSafe(value: string): string {
  return value
    .replaceAll(PG_STRING_ESCAPE, `${PG_STRING_ESCAPE}${PG_STRING_ESCAPE}`)
    .replaceAll('\u0000', `${PG_STRING_ESCAPE}0`);
}

function fromPgSafe(value: string): string {
  let result = '';
  for (let i = 0; i < value.length; i += 1) {
    const char = value[i];
    if (char !== PG_STRING_ESCAPE) {
      result += char;
      continue;
    }
    const next = value[i + 1];
    if (next === '0') {
      result += '\u0000';
      i += 1;
    } else if (next === PG_STRING_ESCAPE) {
      result += PG_STRING_ESCAPE;
      i += 1;
    } else {
      // Legacy rows from the earlier direct replacement format used a bare
      // separator as a null-byte placeholder.
      result += '\u0000';
    }
  }
  return result;
}

function normalizePgValue(value: unknown): unknown {
  if (typeof value === 'string') {
    return toPgSafe(value);
  }
  if (Array.isArray(value)) {
    return value.map((item) => normalizePgValue(item));
  }
  return value;
}

function isRetryablePostgresWriteError(error: unknown): boolean {
  const candidate = error as { code?: unknown; message?: unknown } | undefined;
  const code = typeof candidate?.code === 'string' ? candidate.code : undefined;
  if (code && RETRYABLE_POSTGRES_WRITE_ERROR_CODES.has(code)) {
    return true;
  }

  const message = typeof candidate?.message === 'string' ? candidate.message.toLowerCase() : '';
  return message.includes('deadlock detected')
    || message.includes('could not serialize access due to concurrent update');
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

class PgliteExecutor implements AsyncSqlExecutor {
  public constructor(private readonly db: PGlite) {}

  public async query<T = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T[]> {
    const result = await this.db.query(sql, params.map((value) => normalizePgValue(value)));
    return (result.rows as T[]).map((row) => restoreRow(row));
  }

  public async exec(sql: string, params: unknown[] = []): Promise<void> {
    await this.db.query(sql, params.map((value) => normalizePgValue(value)));
  }

  public async transaction<T>(fn: (tx: AsyncSqlExecutor) => Promise<T>, begin = 'BEGIN'): Promise<T> {
    await this.db.query(begin);
    try {
      const result = await fn(this);
      await this.db.query('COMMIT');
      return result;
    } catch (error) {
      await this.db.query('ROLLBACK');
      throw error;
    }
  }

  public async close(): Promise<void> {
    await this.db.close();
  }
}

class PgPoolExecutor implements AsyncSqlExecutor {
  public constructor(
    private readonly pool: any,
    private readonly client?: any,
    private readonly copyFromRowsStats?: PgCopyFromRowsStats,
  ) {}

  public async query<T = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T[]> {
    const result = this.client
      ? await this.client.query(sql, params.map((value) => normalizePgValue(value)))
      : await this.pool.query(sql, params.map((value) => normalizePgValue(value)));
    return (result.rows as T[]).map((row: T) => restoreRow(row));
  }

  public async exec(sql: string, params: unknown[] = []): Promise<void> {
    if (this.client) {
      await this.client.query(sql, params.map((value) => normalizePgValue(value)));
      return;
    }
    await this.pool.query(sql, params.map((value) => normalizePgValue(value)));
  }

  public async copyFromRows(input: AsyncSqlCopyFromRowsInput): Promise<boolean> {
    const client = this.client ?? await this.pool.connect();
    const rowCount = copyFromRowsInputRowCount(input);
    this.copyFromRowsStats && recordCopyFromRowsAttempt(this.copyFromRowsStats);
    try {
      if (!pgClientSupportsCopyFromRows(client)) {
        this.copyFromRowsStats && recordCopyFromRowsFallback(this.copyFromRowsStats);
        return false;
      }
      await pgCopyFromRows(client, input);
      this.copyFromRowsStats && recordCopyFromRowsSuccess(this.copyFromRowsStats, input.table, rowCount);
      return true;
    } finally {
      if (!this.client) {
        client.release();
      }
    }
  }

  public async transaction<T>(fn: (tx: AsyncSqlExecutor) => Promise<T>, begin = 'BEGIN'): Promise<T> {
    if (this.client) {
      const result = await fn(this);
      return result;
    }

    const client = await this.pool.connect();
    const tx = new PgPoolExecutor(this.pool, client, this.copyFromRowsStats);
    try {
      await client.query(begin);
      const result = await fn(tx);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      try {
        await client.query('ROLLBACK');
      } catch {
      }
      throw error;
    } finally {
      client.release();
    }
  }

  public async close(): Promise<void> {
    if (this.client) {
      return;
    }
    await this.pool.end();
  }
}

class PgCopyFromRowsQuery {
  public callback?: (error: Error | null) => void;
  private completed = false;

  public constructor(
    private readonly sql: string,
    private readonly columns: string[],
    private readonly rows: Iterable<readonly unknown[]>,
  ) {}

  public submit(connection: any): Error | void {
    connection.query(this.sql);
  }

  public handleCopyInResponse(connection: any): void {
    try {
      for (const chunk of pgCopyCsvChunks(this.rows, this.columns.length)) {
        connection.sendCopyFromChunk(chunk);
      }
      connection.endCopyFrom();
    } catch (error) {
      const copyError = error instanceof Error ? error : new Error(String(error));
      try {
        connection.sendCopyFail(copyError.message);
      } catch {
      }
      this.handleError(copyError);
    }
  }

  public handleCopyData(): void {
  }

  public handleCommandComplete(): void {
  }

  public handleReadyForQuery(): void {
    this.finish(null);
  }

  public handleError(error: Error): void {
    this.finish(error);
  }

  private finish(error: Error | null): void {
    if (this.completed) {
      return;
    }
    this.completed = true;
    this.callback?.(error);
  }
}

function pgClientSupportsCopyFromRows(client: any): boolean {
  return typeof client?.query === 'function'
    && typeof client?.connection?.sendCopyFromChunk === 'function'
    && typeof client?.connection?.endCopyFrom === 'function'
    && typeof client?.connection?.sendCopyFail === 'function';
}

async function pgCopyFromRows(client: any, input: AsyncSqlCopyFromRowsInput): Promise<void> {
  const query = new PgCopyFromRowsQuery(pgCopyFromRowsSql(input.table, input.columns), input.columns, input.rows);
  await new Promise<void>((resolve, reject) => {
    query.callback = (error) => {
      if (error) {
        reject(error);
      } else {
        resolve();
      }
    };
    try {
      client.query(query);
    } catch (error) {
      reject(error);
    }
  });
}

function pgCopyFromRowsSql(table: string, columns: string[]): string {
  if (columns.length === 0) {
    throw new Error('COPY requires at least one column');
  }
  return `COPY ${pgIdentifier(table)} (${columns.map((column) => pgIdentifier(column)).join(', ')}) FROM STDIN WITH (FORMAT csv, NULL '\\N')`;
}

function pgIdentifier(value: string): string {
  return `"${value.replaceAll('"', '""')}"`;
}

function* pgCopyCsvChunks(
  rows: Iterable<readonly unknown[]>,
  columnCount: number,
  maxBytes = 256 * 1024,
): Iterable<Buffer> {
  let lines: string[] = [];
  let bytes = 0;
  for (const row of rows) {
    const line = pgCopyCsvLine(row, columnCount);
    const lineBytes = Buffer.byteLength(line);
    if (lines.length > 0 && bytes + lineBytes > maxBytes) {
      yield Buffer.from(lines.join(''), 'utf8');
      lines = [];
      bytes = 0;
    }
    lines.push(line);
    bytes += lineBytes;
  }
  if (lines.length > 0) {
    yield Buffer.from(lines.join(''), 'utf8');
  }
}

function pgCopyCsvLine(row: readonly unknown[], columnCount: number): string {
  if (row.length !== columnCount) {
    throw new Error(`COPY row has ${row.length} values, expected ${columnCount}`);
  }
  return `${row.map((value) => pgCopyCsvValue(value)).join(',')}\n`;
}

function pgCopyCsvValue(value: unknown): string {
  const normalized = normalizePgValue(value);
  if (normalized === null || normalized === undefined) {
    return '\\N';
  }
  return `"${String(normalized).replaceAll('"', '""')}"`;
}

function emptyPgCopyFromRowsStats(): PgCopyFromRowsStats {
  return {
    attempts: 0,
    succeeded: 0,
    fallbacks: 0,
    rows: 0,
    tables: new Map(),
  };
}

function recordCopyFromRowsAttempt(stats: PgCopyFromRowsStats): void {
  stats.attempts += 1;
}

function recordCopyFromRowsFallback(stats: PgCopyFromRowsStats): void {
  stats.fallbacks += 1;
}

function recordCopyFromRowsSuccess(stats: PgCopyFromRowsStats, table: string, rows: number): void {
  stats.succeeded += 1;
  stats.rows += rows;
  const kind = copyFromRowsTableKind(table);
  const existing = stats.tables.get(kind) ?? { statements: 0, rows: 0 };
  existing.statements += 1;
  existing.rows += rows;
  stats.tables.set(kind, existing);
}

function copyFromRowsInputRowCount(input: AsyncSqlCopyFromRowsInput): number {
  if (Array.isArray(input.rows)) {
    return input.rows.length;
  }
  return 0;
}

function copyFromRowsTableKind(table: string): string {
  if (table.startsWith('rdf_terms_bulk_stage_')) {
    return 'rdf_terms_bulk_stage';
  }
  if (table.startsWith('rdf_quads_bulk_stage_')) {
    return 'rdf_quads_bulk_stage';
  }
  return table;
}

function snapshotBulkLoadStats(stats: PgCopyFromRowsStats): RdfBulkLoadStats {
  return {
    copyFromRows: {
      attempts: stats.attempts,
      succeeded: stats.succeeded,
      fallbacks: stats.fallbacks,
      rows: stats.rows,
      tables: Array.from(stats.tables.entries())
        .map(([kind, tableStats]) => ({
          kind,
          statements: tableStats.statements,
          rows: tableStats.rows,
        }))
        .sort((left, right) => left.kind.localeCompare(right.kind)),
    },
  };
}

class PgSqlBuilder {
  private params: unknown[] = [];

  public constructor(initialParams: unknown[] = []) {
    this.params = [...initialParams];
  }

  public add(value: unknown): string {
    this.params.push(value);
    return `$${this.params.length}`;
  }

  public addAll(values: unknown[]): string {
    return values.map((value) => this.add(value)).join(', ');
  }

  public snapshot(): unknown[] {
    return [...this.params];
  }
}

class PostgresRdfTermDictionary {
  private readonly termCache = new Map<string, number>();
  private readonly idCache = new Map<number, Term>();

  public constructor(private readonly executor: AsyncSqlExecutor) {}

  public clearCaches(): void {
    this.termCache.clear();
    this.idCache.clear();
  }

  public async initialize(): Promise<void> {
    await this.executor.exec(`
      CREATE TABLE IF NOT EXISTS rdf_terms (
        id BIGSERIAL PRIMARY KEY,
        kind TEXT NOT NULL,
        value TEXT NOT NULL,
        value_head TEXT NOT NULL,
        datatype_id BIGINT,
        lang TEXT,
        hash TEXT NOT NULL UNIQUE,
        normalized_text TEXT,
        numeric_value DOUBLE PRECISION,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await this.executor.exec(`
      CREATE UNIQUE INDEX IF NOT EXISTS rdf_terms_identity_hash ON rdf_terms (hash)
    `);
    await this.executor.exec('CREATE INDEX IF NOT EXISTS rdf_terms_kind_value_head ON rdf_terms (kind, value_head)');
    await this.executor.exec('CREATE INDEX IF NOT EXISTS rdf_terms_kind_datatype ON rdf_terms (kind, datatype_id)');
    await this.executor.exec('CREATE INDEX IF NOT EXISTS rdf_terms_kind_lang ON rdf_terms (kind, lang)');
    await this.executor.exec('CREATE INDEX IF NOT EXISTS rdf_terms_kind_numeric_value ON rdf_terms (kind, numeric_value)');
  }

  public async getOrCreate(term: Term): Promise<number> {
    const identity = await this.toIdentity(term);
    const cacheKey = this.identityCacheKey(identity);
    const cached = this.termCache.get(cacheKey);
    if (cached !== undefined) {
      return cached;
    }

    const inserted = await this.executor.query<{ id: number }>(`
      INSERT INTO rdf_terms (
        kind,
        value,
        value_head,
        datatype_id,
        lang,
        hash,
        normalized_text,
        numeric_value
      )
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
      ON CONFLICT (hash) DO NOTHING
      RETURNING id
    `, [
      identity.kind,
      identity.value,
      identity.valueHead,
      identity.datatypeId,
      identity.lang,
      identity.hash,
      identity.normalizedText,
      identity.numericValue,
    ]);
    let id: number | undefined = inserted[0]?.id;
    if (id === undefined) {
      const existing = await this.executor.query<PostgresRdfTermRow>('SELECT * FROM rdf_terms WHERE hash = $1', [identity.hash]);
      id = existing.find((row) => this.rowMatchesIdentity(row, identity))?.id;
    }
    const resolvedId = id;
    if (resolvedId === undefined) {
      throw new Error('Failed to insert or load RDF term');
    }
    this.termCache.set(cacheKey, resolvedId);
    this.idCache.set(resolvedId, term);
    return resolvedId;
  }

  public async getOrCreateMany(terms: Term[]): Promise<number[]> {
    if (terms.length === 0) {
      return [];
    }

    const identities = await this.identitiesForTerms(terms);
    const result = new Array<number>(terms.length);
    const missing = new Map<string, RdfTermDictionaryMissingEntry>();

    for (const [index, identity] of identities.entries()) {
      const cacheKey = this.identityCacheKey(identity);
      const cached = this.termCache.get(cacheKey);
      if (cached !== undefined) {
        result[index] = cached;
        continue;
      }

      const entry = missing.get(cacheKey);
      if (entry) {
        entry.indexes.push(index);
      } else {
        missing.set(cacheKey, { identity, term: terms[index], indexes: [index] });
      }
    }

    if (missing.size === 0) {
      return result;
    }

    const missingEntries = [...missing.values()];
    if (missingEntries.length >= POSTGRES_RDF_BULK_STAGING_MIN_ROWS) {
      await this.insertMissingTermsViaStagingTable(missingEntries);
    } else {
      await this.insertMissingTermsViaUnnest(missingEntries);
    }

    const rowsByHash = new Map<string, PostgresRdfTermRow[]>();
    for (const hashChunk of chunkArray(missingEntries.map(({ identity }) => identity.hash), POSTGRES_RDF_BULK_UNNEST_CHUNK_SIZE)) {
      const rows = await this.executor.query<PostgresRdfTermRow>(
        'SELECT * FROM rdf_terms WHERE hash = ANY($1::text[])',
        [hashChunk],
      );
      for (const row of rows) {
        const rowsForHash = rowsByHash.get(row.hash);
        if (rowsForHash) {
          rowsForHash.push(row);
        } else {
          rowsByHash.set(row.hash, [row]);
        }
      }
    }

    for (const { identity, term, indexes } of missingEntries) {
      const row = rowsByHash.get(identity.hash)?.find((candidate) => this.rowMatchesIdentity(candidate, identity));
      if (!row) {
        throw new Error('Failed to insert or load RDF term');
      }
      const id = row.id;
      const cacheKey = this.identityCacheKey(identity);
      this.termCache.set(cacheKey, id);
      this.idCache.set(id, term);
      for (const index of indexes) {
        result[index] = id;
      }
    }

    return result;
  }

  private async insertMissingTermsViaUnnest(missingEntries: RdfTermDictionaryMissingEntry[]): Promise<void> {
    for (const chunk of chunkArray(missingEntries, POSTGRES_RDF_BULK_UNNEST_CHUNK_SIZE)) {
      await this.executor.exec(`
        INSERT INTO rdf_terms (
          kind,
          value,
          value_head,
          datatype_id,
          lang,
          hash,
          normalized_text,
          numeric_value
        )
        SELECT
          kind,
          value,
          value_head,
          datatype_id,
          lang,
          hash,
          normalized_text,
          numeric_value
        FROM UNNEST(
          $1::text[],
          $2::text[],
          $3::text[],
          $4::bigint[],
          $5::text[],
          $6::text[],
          $7::text[],
          $8::double precision[]
        ) AS input(
          kind,
          value,
          value_head,
          datatype_id,
          lang,
          hash,
          normalized_text,
          numeric_value
        )
        ON CONFLICT (hash) DO NOTHING
      `, [
        chunk.map(({ identity }) => identity.kind),
        chunk.map(({ identity }) => identity.value),
        chunk.map(({ identity }) => identity.valueHead),
        chunk.map(({ identity }) => identity.datatypeId),
        chunk.map(({ identity }) => identity.lang),
        chunk.map(({ identity }) => identity.hash),
        chunk.map(({ identity }) => identity.normalizedText),
        chunk.map(({ identity }) => identity.numericValue),
      ]);
    }
  }

  private async insertMissingTermsViaStagingTable(missingEntries: RdfTermDictionaryMissingEntry[]): Promise<void> {
    const stageTable = `rdf_terms_bulk_stage_${randomUUID().replace(/-/g, '')}`;
    await this.executor.exec(`
      CREATE TEMP TABLE ${stageTable} (
        kind TEXT NOT NULL,
        value TEXT NOT NULL,
        value_head TEXT NOT NULL,
        datatype_id BIGINT,
        lang TEXT,
        hash TEXT NOT NULL,
        normalized_text TEXT,
        numeric_value DOUBLE PRECISION
      )
    `);
    try {
      const copied = await this.executor.copyFromRows?.({
        table: stageTable,
        columns: [
          'kind',
          'value',
          'value_head',
          'datatype_id',
          'lang',
          'hash',
          'normalized_text',
          'numeric_value',
        ],
        rows: missingEntries.map(({ identity }) => [
          identity.kind,
          identity.value,
          identity.valueHead,
          identity.datatypeId,
          identity.lang,
          identity.hash,
          identity.normalizedText,
          identity.numericValue,
        ]),
      });
      if (!copied) {
        for (const chunk of chunkArray(missingEntries, POSTGRES_RDF_BULK_UNNEST_CHUNK_SIZE)) {
          await this.executor.exec(`
            INSERT INTO ${stageTable} (
              kind,
              value,
              value_head,
              datatype_id,
              lang,
              hash,
              normalized_text,
              numeric_value
            )
            SELECT
              kind,
              value,
              value_head,
              datatype_id,
              lang,
              hash,
              normalized_text,
              numeric_value
            FROM UNNEST(
              $1::text[],
              $2::text[],
              $3::text[],
              $4::bigint[],
              $5::text[],
              $6::text[],
              $7::text[],
              $8::double precision[]
            ) AS input(
              kind,
              value,
              value_head,
              datatype_id,
              lang,
              hash,
              normalized_text,
              numeric_value
            )
          `, [
            chunk.map(({ identity }) => identity.kind),
            chunk.map(({ identity }) => identity.value),
            chunk.map(({ identity }) => identity.valueHead),
            chunk.map(({ identity }) => identity.datatypeId),
            chunk.map(({ identity }) => identity.lang),
            chunk.map(({ identity }) => identity.hash),
            chunk.map(({ identity }) => identity.normalizedText),
            chunk.map(({ identity }) => identity.numericValue),
          ]);
        }
      }

      await this.executor.exec(`
        INSERT INTO rdf_terms (
          kind,
          value,
          value_head,
          datatype_id,
          lang,
          hash,
          normalized_text,
          numeric_value
        )
        SELECT DISTINCT
          kind,
          value,
          value_head,
          datatype_id,
          lang,
          hash,
          normalized_text,
          numeric_value
        FROM ${stageTable}
        ON CONFLICT (hash) DO NOTHING
      `);
    } finally {
      await this.executor.exec(`DROP TABLE IF EXISTS ${stageTable}`);
    }
  }

  public async find(term: Term): Promise<number | undefined> {
    const identity = await this.toIdentity(term);
    const cacheKey = this.identityCacheKey(identity);
    const cached = this.termCache.get(cacheKey);
    if (cached !== undefined) {
      return cached;
    }

    const rows = await this.executor.query<PostgresRdfTermRow>('SELECT * FROM rdf_terms WHERE hash = $1', [identity.hash]);
    const id = rows.find((row) => this.rowMatchesIdentity(row, identity))?.id;
    if (id !== undefined) {
      this.termCache.set(cacheKey, id);
    }
    return id;
  }

  public async termForId(id: number): Promise<Term> {
    const cached = this.idCache.get(id);
    if (cached) {
      return cached;
    }
    const row = await this.executor.query<PostgresRdfTermRow>('SELECT * FROM rdf_terms WHERE id = $1', [id]);
    const termRow = row[0];
    if (!termRow) {
      throw new Error(`RDF term not found: ${id}`);
    }
    const term = await this.rowToTerm(termRow);
    this.idCache.set(id, term);
    return term;
  }

  public async rowsForIds(ids: number[]): Promise<Map<number, Term>> {
    const result = new Map<number, Term>();
    const uniqueIds = Array.from(new Set(ids));
    if (uniqueIds.length === 0) {
      return result;
    }

    const rows = await this.executor.query<PostgresRdfTermRow>('SELECT * FROM rdf_terms WHERE id = ANY($1::bigint[])', [uniqueIds]);
    for (const row of rows) {
      const term = await this.rowToTerm(row);
      this.idCache.set(row.id, term);
      result.set(row.id, term);
    }
    return result;
  }

  public async identityForNamedNodeValue(value: string): Promise<RdfTermIdentity> {
    return this.identity('iri', value, null, null, value, null);
  }

  public async rowsByNormalizedTextRegex(kinds: RdfTermKind[], pattern: string): Promise<number[]> {
    if (kinds.length === 0) {
      return [];
    }
    const rows = await this.executor.query<{ id: number; value: string }>(`
      SELECT id, value
      FROM rdf_terms
      WHERE kind = ANY($1::text[])
        AND normalized_text IS NOT NULL
    `, [kinds]);
    const regex = new RegExp(pattern);
    return rows
      .filter((row) => regex.test(row.value.toLowerCase()))
      .map((row) => row.id);
  }

  public async count(): Promise<number> {
    const row = await this.executor.query<{ count: number }>('SELECT COUNT(*) AS count FROM rdf_terms');
    return row[0]?.count ?? 0;
  }

  private async toIdentity(term: Term): Promise<RdfTermIdentity> {
    switch (term.termType) {
      case 'NamedNode':
        return this.identity('iri', term.value, null, null, term.value, null);
      case 'BlankNode':
        return this.identity('blank', term.value, null, null, term.value, null);
      case 'DefaultGraph':
        return this.identity('default_graph', '', null, null, null, null);
      case 'Literal': {
        const datatypeValue = term.datatype?.value || XSD_STRING;
        const datatypeId = datatypeValue === XSD_STRING && !term.language
          ? null
          : await this.getOrCreate(namedNode(datatypeValue));
        return this.identity(
          'literal',
          term.value,
          datatypeId,
          term.language || null,
          term.value,
          this.numericValueForLiteral(term.value, datatypeValue),
        );
      }
      case 'Variable':
        throw new Error(`Variables cannot be indexed as RDF terms: ${term.value}`);
      case 'Quad':
        throw new Error('Nested RDF-star quads are not supported by the first PostgresRdfEngine index');
      default: {
        const exhaustive: never = term;
        throw new Error(`Unsupported RDF term: ${String(exhaustive)}`);
      }
    }
  }

  private async identitiesForTerms(terms: Term[]): Promise<RdfTermIdentity[]> {
    const datatypeValues = new Set<string>();
    for (const term of terms) {
      if (term.termType !== 'Literal') {
        continue;
      }
      const datatypeValue = term.datatype?.value || XSD_STRING;
      if (datatypeValue !== XSD_STRING || term.language) {
        datatypeValues.add(datatypeValue);
      }
    }

    const datatypeIds = new Map<string, number>();
    const datatypeTerms = [...datatypeValues].map((value) => namedNode(value));
    const resolvedDatatypeIds = await this.getOrCreateMany(datatypeTerms);
    for (const [index, value] of [...datatypeValues].entries()) {
      datatypeIds.set(value, resolvedDatatypeIds[index]);
    }

    return terms.map((term) => this.toIdentityWithDatatypeIds(term, datatypeIds));
  }

  private toIdentityWithDatatypeIds(term: Term, datatypeIds: Map<string, number>): RdfTermIdentity {
    switch (term.termType) {
      case 'NamedNode':
        return this.identity('iri', term.value, null, null, term.value, null);
      case 'BlankNode':
        return this.identity('blank', term.value, null, null, term.value, null);
      case 'DefaultGraph':
        return this.identity('default_graph', '', null, null, null, null);
      case 'Literal': {
        const datatypeValue = term.datatype?.value || XSD_STRING;
        const datatypeId = datatypeValue === XSD_STRING && !term.language
          ? null
          : datatypeIds.get(datatypeValue);
        if (datatypeId === undefined && (datatypeValue !== XSD_STRING || term.language)) {
          throw new Error(`Failed to resolve RDF literal datatype term: ${datatypeValue}`);
        }
        return this.identity(
          'literal',
          term.value,
          datatypeId ?? null,
          term.language || null,
          term.value,
          this.numericValueForLiteral(term.value, datatypeValue),
        );
      }
      case 'Variable':
        throw new Error(`Variables cannot be indexed as RDF terms: ${term.value}`);
      case 'Quad':
        throw new Error('Nested RDF-star quads are not supported by the first PostgresRdfEngine index');
      default: {
        const exhaustive: never = term;
        throw new Error(`Unsupported RDF term: ${String(exhaustive)}`);
      }
    }
  }

  private identity(
    kind: RdfTermKind,
    value: string,
    datatypeId: number | null,
    lang: string | null,
    normalizedText: string | null,
    numericValue: number | null,
  ): RdfTermIdentity {
    const hash = createHash('sha256')
      .update(kind)
      .update('\0')
      .update(value)
      .update('\0')
      .update(String(datatypeId ?? ''))
      .update('\0')
      .update(lang ?? '')
      .digest('hex');
    return {
      kind,
      value,
      valueHead: rdfTermValueHead(value),
      datatypeId,
      lang,
      normalizedText: normalizedText ? normalizedText.toLowerCase() : null,
      numericValue,
      hash,
    };
  }

  private numericValueForLiteral(value: string, datatypeValue: string): number | null {
    if (!isRdfNumericDatatype(datatypeValue)) {
      return null;
    }
    const numeric = rdfNumericValue(value);
    return Number.isFinite(numeric) ? numeric : null;
  }

  private identityCacheKey(identity: RdfTermIdentity): string {
    return [
      identity.kind,
      identity.value,
      identity.datatypeId ?? '',
      identity.lang ?? '',
    ].join('\u001f');
  }

  private rowMatchesIdentity(row: PostgresRdfTermRow, identity: RdfTermIdentity): boolean {
    return row.kind === identity.kind
      && row.value === identity.value
      && row.datatype_id === identity.datatypeId
      && row.lang === identity.lang;
  }

  private async rowToTerm(row: PostgresRdfTermRow): Promise<Term> {
    switch (row.kind) {
      case 'iri':
        return DataFactory.namedNode(row.value);
      case 'blank':
        return DataFactory.blankNode(row.value);
      case 'default_graph':
        return DataFactory.defaultGraph();
      case 'literal': {
        const value = row.value;
        if (row.lang) {
          return DataFactory.literal(value, row.lang);
        }
        if (row.datatype_id) {
          const datatype = await this.termForId(row.datatype_id);
          if (datatype.termType === 'NamedNode' && datatype.value !== XSD_STRING && datatype.value !== RDF_LANG_STRING) {
            return DataFactory.literal(value, datatype);
          }
        }
        return DataFactory.literal(value);
      }
      default:
        throw new Error(`Unsupported RDF term kind in row: ${row.kind}`);
    }
  }
}

export class PostgresRdfEngine implements RdfEngineLike {
  private readonly logger = getLoggerFor(this);
  private executor: AsyncSqlExecutor | null = null;
  private termDictionary: PostgresRdfTermDictionary | null = null;
  private statisticsStore: PostgresRdfStatisticsStore | null = null;
  private initialized = false;
  private initializing: Promise<void> | null = null;
  private readonly pgOptions: PostgresRdfEngineOptions;
  private pgAcceleration: RdfPgAccelerationStats | null = null;
  private readonly queryTemplateCache = new Map<string, PgQueryTemplateCacheEntry>();
  private queryTemplateCacheHits = 0;
  private queryTemplateCacheMisses = 0;
  private queryTemplateCacheEvictions = 0;
  private compiledSqlTemplateCacheHits = 0;
  private compiledSqlTemplateCacheMisses = 0;
  private compiledSqlTemplateCacheEvictions = 0;
  private queryResultCacheCounters: PgCacheCounterStats = emptyPgCacheCounterStats();
  private materializedResultCacheCounters: PgCacheCounterStats = emptyPgCacheCounterStats();
  private derivedCacheEvictions: RdfDerivedCacheEvictionStats = emptyDerivedCacheEvictionStats();
  private readonly copyFromRowsStats = emptyPgCopyFromRowsStats();
  private slowQueryHistory: RdfSlowQueryStatsEntry[] = [];
  private plannerHistogramCache: {
    factsDataVersion: number;
    createdAtMs: number;
    distributions: RdfCardinalityDistributions;
  } | null = null;
  private sharedPoolConfig: {
    connectionString?: string;
    host?: string;
    port?: number;
    database?: string;
    user?: string;
    password?: string;
    options?: string;
  } | null = null;
  private pglite: PGlite | null = null;
  private pgPool: any = null;
  private readonly textIndex?: RdfTextIndexLike;
  private readonly vectorIndex?: RdfVectorIndexLike;
  private readonly ownsTextIndex: boolean;
  private readonly ownsVectorIndex: boolean;
  private readonly maintenanceLeaseOwner: string;
  private maintenanceTimer?: NodeJS.Timeout;
  private maintenanceRunning: Promise<void> | null = null;
  private lifecycleStatus: RdfEngineLifecycleStats['status'] = 'closed';
  private lifecycleOpenCount = 0;
  private lastOpenStartedAt?: string;
  private lastReadyAt?: string;
  private lastOpenDurationMs?: number;
  private lastOpenFailedAt?: string;
  private lastOpenError?: string;
  private lastColdStart?: RdfEngineColdStartStats;
  public sparqlQuery?: (
    query: string,
    options: RdfNativeSparqlQueryOptions,
  ) => Promise<RdfNativeSparqlResult>;

  public constructor(options: PostgresRdfEngineOptions) {
    this.pgOptions = {
      ...options,
      driver: options.driver ?? (options.connectionString || options.pool ? 'pg' : 'pglite'),
    };
    if (this.pgOptions.driver === 'pg' && this.pgOptions.nativeSparqlEnabled === true) {
      this.sparqlQuery = this.executeNativeSparql.bind(this);
    }
    this.maintenanceLeaseOwner = options.maintenanceLeaseOwner ?? `xpod-rdf-${process.pid}-${randomUUID()}`;
    if (isRdfTextIndexLike(options.textIndex)) {
      this.textIndex = options.textIndex;
      this.ownsTextIndex = false;
    } else if (isPostgresRdfTextIndexOptions(options.textIndex)) {
      this.textIndex = new PostgresRdfTextIndex(options.textIndex);
      this.ownsTextIndex = true;
    } else if (isRdfTextIndexOptions(options.textIndex)) {
      this.textIndex = new RdfTextIndex(options.textIndex);
      this.ownsTextIndex = true;
    } else {
      this.ownsTextIndex = false;
    }
    if (isRdfVectorIndexLike(options.vectorIndex)) {
      this.vectorIndex = options.vectorIndex;
      this.ownsVectorIndex = false;
    } else if (isPostgresRdfVectorIndexOptions(options.vectorIndex)) {
      this.vectorIndex = new PostgresRdfVectorIndex(options.vectorIndex);
      this.ownsVectorIndex = true;
    } else if (isRdfVectorIndexOptions(options.vectorIndex)) {
      this.vectorIndex = new RdfVectorIndex(options.vectorIndex);
      this.ownsVectorIndex = true;
    } else {
      this.ownsVectorIndex = false;
    }
    if (options.autoOpen) {
      void this.open();
    }
  }

  public async open(): Promise<void> {
    if (this.initialized) {
      return;
    }

    this.initializing ??= Promise.resolve()
      .then(async () => {
        const startedAtMs = Date.now();
        const startedAt = new Date(startedAtMs).toISOString();
        const phases: RdfEngineColdStartPhaseStats[] = [];
        const runPhase = async <T>(name: RdfEngineColdStartPhaseStats['name'], run: () => Promise<T>): Promise<T> => {
          const phaseStartedAtMs = Date.now();
          try {
            return await run();
          } finally {
            phases.push({
              name,
              durationMs: Date.now() - phaseStartedAtMs,
            });
          }
        };

        this.lifecycleStatus = 'opening';
        this.lifecycleOpenCount += 1;
        this.lastOpenStartedAt = startedAt;
        this.lastOpenFailedAt = undefined;
        this.lastOpenError = undefined;
        try {
          await runPhase('executor', () => this.openExecutor());
          await runPhase('text-index', async () => {
            await this.textIndex?.open();
          });
          await runPhase('vector-index', async () => {
            await this.vectorIndex?.open();
          });
          this.termDictionary = new PostgresRdfTermDictionary(this.requireExecutor());
          await runPhase('term-dictionary', () => this.termDictionary!.initialize());
          await runPhase('schema', () => this.initializeSchema());
          await this.initializeStatisticsStore();
          this.pgAcceleration = await runPhase('acceleration-probe', () => this.probePgAcceleration());
          if (this.pgOptions.nativeSparqlEnabled === true) {
            await runPhase('native-sparql-probe', () => this.probeNativeSparql());
          }
          this.initialized = true;
          await runPhase('maintenance-scheduler', async () => {
            this.startMaintenanceScheduler();
          });

          const readyAtMs = Date.now();
          const readyAt = new Date(readyAtMs).toISOString();
          this.lastReadyAt = readyAt;
          this.lastOpenDurationMs = readyAtMs - startedAtMs;
          this.lastColdStart = {
            startedAt,
            readyAt,
            durationMs: this.lastOpenDurationMs,
            phases,
            maintenanceEnabled: (this.pgOptions.maintenanceIntervalMs ?? 0) > 0,
            ownsTextIndex: this.ownsTextIndex,
            ownsVectorIndex: this.ownsVectorIndex,
          };
          this.lifecycleStatus = 'ready';
        } catch (error) {
          this.lifecycleStatus = 'failed';
          this.lastOpenFailedAt = new Date().toISOString();
          this.lastOpenError = errorMessage(error);
          throw error;
        }
      })
      .finally(() => {
        this.initializing = null;
      });

    await this.initializing;
  }

  public async close(): Promise<void> {
    if (this.initializing) {
      await this.initializing.catch(() => {});
    }
    this.stopMaintenanceScheduler();
    if (this.maintenanceRunning) {
      await this.maintenanceRunning.catch(() => {});
    }
    if (this.ownsVectorIndex) {
      await this.vectorIndex?.close();
    }
    if (this.ownsTextIndex) {
      await this.textIndex?.close();
    }
    this.executor = null;
    this.statisticsStore = null;
    if (this.pglite) {
      await this.pglite.close();
      this.pglite = null;
    }
    if (this.pgPool) {
      if (this.sharedPoolConfig) {
        releaseSharedPool(this.sharedPoolConfig);
      } else {
        await this.pgPool.end();
      }
      this.pgPool = null;
      this.sharedPoolConfig = null;
    }
    this.termDictionary = null;
    this.initialized = false;
    this.queryTemplateCache.clear();
    this.queryTemplateCacheHits = 0;
    this.queryTemplateCacheMisses = 0;
    this.queryTemplateCacheEvictions = 0;
    this.compiledSqlTemplateCacheHits = 0;
    this.compiledSqlTemplateCacheMisses = 0;
    this.compiledSqlTemplateCacheEvictions = 0;
    this.queryResultCacheCounters = emptyPgCacheCounterStats();
    this.materializedResultCacheCounters = emptyPgCacheCounterStats();
    this.derivedCacheEvictions = emptyDerivedCacheEvictionStats();
    this.slowQueryHistory = [];
    this.plannerHistogramCache = null;
    this.lifecycleStatus = 'closed';
  }

  private async executeNativeSparql(
    query: string,
    options: RdfNativeSparqlQueryOptions,
  ): Promise<RdfNativeSparqlResult> {
    await this.ensureReady();
    const wireOptions = {
      basePath: options.basePath,
      ...(options.sourceUri === undefined ? {} : { sourceUri: options.sourceUri }),
      ...(options.defaultDataset === undefined ? {} : { defaultDataset: options.defaultDataset }),
      ...(options.operation === undefined ? {} : { operation: options.operation }),
      ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
      ...(options.acceptMediaType === undefined ? {} : { acceptMediaType: options.acceptMediaType }),
      ...(options.loadDocument === undefined ? {} : { loadDocument: options.loadDocument }),
      ...(options.accessScope === undefined ? {} : { accessScope: options.accessScope }),
      ...(options.vectorQuery === undefined ? {} : { vectorQuery: options.vectorQuery }),
    };

    let rows: Array<{ result: unknown }>;
    try {
      // Every native operation only reads; an update is prepared here and applied elsewhere.
      rows = await this.withRetryableWrite(() => this.requireExecutor().transaction(tx => tx.query<{ result: unknown }>(
        'SELECT xpod_rdf.native_sparql_query($1, $2::jsonb) AS result',
        [query, JSON.stringify(wireOptions)],
      ), BEGIN_ONE_SNAPSHOT));
    } catch (error) {
      throw new NativeSparqlExecutionError(errorMessage(error));
    }
    const envelope = typeof rows[0]?.result === 'string'
      ? JSON.parse(rows[0].result)
      : rows[0]?.result;
    if (!envelope || typeof envelope !== 'object') {
      throw new Error('Native SPARQL ABI returned an invalid envelope');
    }
    const result = envelope as Partial<RdfNativeSparqlResult>;
    if (
      (result.status !== 'ok' && result.status !== 'unsupported' && result.status !== 'error')
      || typeof result.mediaType !== 'string'
      || typeof result.body !== 'string'
    ) {
      throw new Error('Native SPARQL ABI returned an invalid envelope');
    }
    // The envelope check above guarantees both fields.
    const typed = result as RdfNativeSparqlResult;
    if (typed.status === 'unsupported') {
      // Safe diagnostic for fresh-account `query-options-failed`: only an allow-listed reason and
      // typed option metadata. Queries, URIs, principals, tokens and arbitrary upstream text never
      // enter the log. See nativeSparqlUnsupportedDiagnostic.
      this.logger.warn(`Native SPARQL unsupported: ${nativeSparqlUnsupportedDiagnostic(wireOptions, typed)}`);
    }
    return typed;
  }

  private async probeNativeSparql(): Promise<void> {
    if (this.pgOptions.driver !== 'pg') {
      return;
    }
    let rows: Array<{ capabilities: unknown }>;
    try {
      rows = await this.requireExecutor().query<{ capabilities: unknown }>(
        'SELECT xpod_rdf.native_sparql_capabilities() AS capabilities',
      );
    } catch (error) {
      if (isMissingNativeSparqlCapability(error)) {
        throw new NativeSparqlUnavailableError(
          `Native SPARQL requires ABI version 1: ${errorMessage(error)}`,
        );
      }
      throw error;
    }
    const raw = rows[0]?.capabilities;
    const capabilities = typeof raw === 'string' ? JSON.parse(raw) as unknown : raw;
    if (!capabilities || typeof capabilities !== 'object') {
      throw new Error('Native SPARQL capabilities returned an invalid response');
    }
    const capabilityRecord = capabilities as { abiVersion?: unknown; ready?: unknown };
    if (
      (typeof capabilityRecord.abiVersion === 'number' && capabilityRecord.abiVersion !== 1)
      || (typeof capabilityRecord.ready === 'boolean' && capabilityRecord.ready === false)
    ) {
      throw new NativeSparqlUnavailableError('Native SPARQL requires native SPARQL ABI version 1');
    }
    if (capabilityRecord.abiVersion !== 1 || capabilityRecord.ready !== true) {
      throw new Error('Native SPARQL capabilities returned an invalid response');
    }
  }

  public async maintainDerivedIndexes(): Promise<RdfDerivedIndexMaintenanceResult> {
    await this.ensureReady();
    const pendingSources = await this.dirtySourceQueueCount();
    const factsDataVersion = await this.readFactsDataVersion();
    const rdf3xFactsDataVersion = await this.readRdf3xFactsDataVersion();
    if (pendingSources === 0 && factsDataVersion === rdf3xFactsDataVersion) {
      return {
        attempted: false,
        claimed: false,
        refreshed: false,
        reason: 'idle',
        pendingSources,
      };
    }

    const claimed = await this.tryClaimMaintenanceLease();
    if (!claimed) {
      return {
        attempted: true,
        claimed: false,
        refreshed: false,
        reason: 'lease_busy',
        pendingSources,
      };
    }

    const refresh = await this.refreshDerivedIndexes({
      maxDirtySources: this.normalizeDirtySourceBatchSize(this.pgOptions.maintenanceSourceBatchSize),
    });
    const drainedSources = refresh.rdf3x?.sourceQueue?.drainedSources ?? 0;
    return {
      attempted: true,
      claimed: true,
      refreshed: Boolean(refresh.rdf3x?.refreshed || drainedSources > 0),
      pendingSources,
      refresh,
    };
  }

  public async put(quads: Quad | Quad[], options?: RdfIndexPutOptions): Promise<void> {
    await this.ensureReady();
    const quadList = Array.isArray(quads) ? quads : [quads];
    const accessCacheInvalidation = rdfAccessControlCacheInvalidation(quadList, options?.source);
    const executor = this.requireExecutor();
    await this.withRetryableWrite(async () => {
      await executor.transaction(async (tx) => {
        await this.assertAndRecordFencingLease(tx);
        const scopedDictionary = new PostgresRdfTermDictionary(tx);
        const sourceId = options?.source ? await this.upsertSource(options.source, tx) : null;
        if (options?.source) {
          await this.markDirtySource(tx, options.source, 'upsert');
        }
        const insertedRows = await this.insertQuads(tx, scopedDictionary, quadList, sourceId, options?.sourceLineNo ?? null);
        await this.bumpFactsDataVersion(tx);
        if (accessCacheInvalidation) {
          await this.invalidateAccessControlQueryCaches(tx, accessCacheInvalidation);
          await this.mergeAccessControlOverrideTargets(tx, accessCacheInvalidation);
        }
      });
    });
  }

  public async replaceSource(quads: Quad[], source: RdfSourceInput): Promise<void> {
    await this.ensureReady();
    const accessCacheInvalidation = rdfAccessControlCacheInvalidation(quads, source);
    const executor = this.requireExecutor();
    await this.withRetryableWrite(async () => {
      await executor.transaction(async (tx) => {
        await this.assertAndRecordFencingLease(tx);
        const scopedDictionary = new PostgresRdfTermDictionary(tx);
        const sourceId = await this.upsertSource(source, tx);
        await this.markDirtySource(tx, source, 'upsert');
        await tx.exec('DELETE FROM rdf_quads WHERE source_file_id = $1', [sourceId]);
        await this.insertQuads(tx, scopedDictionary, quads, sourceId, null);
        await this.bumpFactsDataVersion(tx);
        if (accessCacheInvalidation) {
          await this.invalidateAccessControlQueryCaches(tx, accessCacheInvalidation);
          await this.replaceAccessControlOverrideTargets(tx, accessCacheInvalidation);
        }
      });
    });
  }

  public async deleteSource(source: string): Promise<number> {
    await this.ensureReady();
    const executor = this.requireExecutor();
    return this.withRetryableWrite(async () => {
      const sourceRow = await this.findSourceRow(source, executor);
      if (!sourceRow) {
        return 0;
      }
      const accessCacheInvalidation = rdfSourceAccessControlCacheInvalidation(
        sourceRow.source,
        sourceRow.local_path,
        sourceRow.workspace,
        sourceRow.source_version,
      );
      const result = await executor.transaction(async (tx) => {
        await this.assertAndRecordFencingLease(tx);
        const deletedRows = await this.quadRowsForSource(sourceRow.id, tx);
        const deleteResult = await tx.query<{ count: number }>('DELETE FROM rdf_quads WHERE source_file_id = $1 RETURNING 1', [sourceRow.id]);
        await this.markDirtySourceRow(tx, sourceRow, 'delete');
        await tx.exec('DELETE FROM rdf_sources WHERE id = $1', [sourceRow.id]);
        await this.bumpFactsDataVersion(tx);
        if (accessCacheInvalidation) {
          await this.invalidateAccessControlQueryCaches(tx, accessCacheInvalidation);
          await this.deleteAccessControlOverrideTargets(tx, accessCacheInvalidation.sourceKeys);
        }
        return deleteResult.length;
      });
      return result;
    });
  }

  public async moveSource(oldSource: string, next: RdfSourceInput): Promise<number> {
    await this.ensureReady();
    const executor = this.requireExecutor();
    return await executor.transaction(async (tx) => {
      await this.assertAndRecordFencingLease(tx);
      const scopedDictionary = new PostgresRdfTermDictionary(tx);
      const sourceRows = await tx.query<PostgresRdfSourceRow>('SELECT * FROM rdf_sources WHERE source = $1', [oldSource]);
      const sourceRow = sourceRows[0];
      if (!sourceRow) {
        return 0;
      }
      await scopedDictionary.getOrCreate(namedNode(next.source));
      const affectedRows = await tx.query<{ count: number | string }>('SELECT COUNT(*) AS count FROM rdf_quads WHERE source_file_id = $1', [sourceRow.id]);
      const affectedQuads = Number(affectedRows[0]?.count ?? 0);
      const targetRows = await tx.query<PostgresRdfSourceRow>('SELECT * FROM rdf_sources WHERE source = $1', [next.source]);
      const targetRow = targetRows[0];
      if (targetRow && targetRow.id !== sourceRow.id) {
        await tx.exec('UPDATE rdf_quads SET source_file_id = $1 WHERE source_file_id = $2', [targetRow.id, sourceRow.id]);
        await tx.exec('DELETE FROM rdf_sources WHERE id = $1', [sourceRow.id]);
        await tx.exec(`
          UPDATE rdf_sources
          SET source = $2,
              workspace = $3,
              local_path = $4,
              content_type = $5,
              source_version = $6,
              last_indexed_at = NOW()
          WHERE id = $1
        `, [
          targetRow.id,
          next.source,
          next.workspace,
          next.localPath ?? null,
          next.contentType ?? null,
          next.sourceVersion ?? null,
        ]);
      } else {
        await tx.exec(`
          UPDATE rdf_sources
          SET source = $2,
              workspace = $3,
              local_path = $4,
              content_type = $5,
              source_version = $6,
              last_indexed_at = NOW()
          WHERE id = $1
        `, [
          sourceRow.id,
          next.source,
          next.workspace,
          next.localPath ?? null,
          next.contentType ?? null,
          next.sourceVersion ?? null,
        ]);
      }
      await this.bumpFactsDataVersion(tx);
      return Math.max(1, affectedQuads);
    });
  }

  public async delete(pattern: QuintPattern): Promise<number> {
    await this.ensureReady();
    const scan = await this.scan({ pattern });
    if (scan.quads.length === 0) {
      return 0;
    }
    const accessCacheInvalidation = rdfAccessControlCacheInvalidation(scan.quads);
    const executor = this.requireExecutor();
    await this.withRetryableWrite(async () => {
      await executor.transaction(async (tx) => {
        await this.assertAndRecordFencingLease(tx);
        const scopedDictionary = new PostgresRdfTermDictionary(tx);
        for (const value of scan.quads) {
          await this.deleteExactQuad(tx, scopedDictionary, value);
        }
        await this.bumpFactsDataVersion(tx);
        if (accessCacheInvalidation) {
          await this.invalidateAccessControlQueryCaches(tx, accessCacheInvalidation);
        }
      });
    });
    return scan.quads.length;
  }

  public async applyDelta(deletes: QuintPattern[], inserts: Quad[], options?: RdfIndexPutOptions): Promise<{ deletedRows: number; insertedRows: number }> {
    await this.ensureReady();
    if (deletes.length === 0 && inserts.length === 0) {
      return { deletedRows: 0, insertedRows: 0 };
    }

    const deleteQuads: Quad[] = [];
    for (const pattern of deletes) {
      deleteQuads.push(...(await this.scan({ pattern })).quads);
    }
    const uniqueDeleteQuads = uniqueQuads(deleteQuads);
    const accessCacheInvalidation = rdfAccessControlCacheInvalidation([...uniqueDeleteQuads, ...inserts], options?.source);
    const accessControlOverrideMerge = rdfAccessControlCacheInvalidation(inserts, options?.source);
    const executor = this.requireExecutor();
    let deletedRows = 0;
    deletedRows = await this.withRetryableWrite(async () => {
      deletedRows = await executor.transaction(async (tx) => {
        await this.assertAndRecordFencingLease(tx);
        const scopedDictionary = new PostgresRdfTermDictionary(tx);
        let deletedRows = 0;
        for (const value of uniqueDeleteQuads) {
          const deleted = await this.deleteExactQuad(tx, scopedDictionary, value);
          deletedRows += deleted;
        }
        const sourceId = options?.source ? await this.upsertSource(options.source, tx) : null;
        if (options?.source) {
          await this.markDirtySource(tx, options.source, 'upsert');
        }
        const insertedRows = await this.insertQuads(tx, scopedDictionary, inserts, sourceId, options?.sourceLineNo ?? null);
        if (deletedRows > 0 || inserts.length > 0) {
          await this.bumpFactsDataVersion(tx);
          if (accessCacheInvalidation) {
            await this.invalidateAccessControlQueryCaches(tx, accessCacheInvalidation);
          }
          if (accessControlOverrideMerge) {
            await this.mergeAccessControlOverrideTargets(tx, accessControlOverrideMerge);
          }
        }
        return deletedRows;
      });
      return deletedRows;
    });
    return {
      deletedRows,
      insertedRows: inserts.length,
    };
  }

  public async rewriteTerms(input: RdfTermRewriteInput): Promise<RdfTermRewriteResult> {
    await this.ensureReady();
    const executor = this.requireExecutor();
    const dictionary = this.requireDictionary();
    const oldPrefix = input.oldPrefix;
    const newPrefix = input.newPrefix;
    if (!oldPrefix || !newPrefix || oldPrefix === newPrefix) {
      return { matchedTerms: 0, rewrittenTerms: 0, remappedTerms: 0, skippedTerms: [], affectedQuads: 0 };
    }
    const escapedOldPrefix = escapeLikePattern(oldPrefix);
    const oldPrefixFragmentPattern = `${escapedOldPrefix}#%`;
    const oldPrefixDirectoryPattern = `${escapedOldPrefix}%`;
    const oldPrefixAllowsDirectory = oldPrefix.endsWith('/');
    const exactResourceBoundary = (
      column: string,
      exactParam: string,
      fragmentParam: string,
      directoryAllowedParam: string,
      directoryParam: string,
    ): string => `(
      ${column} = ${exactParam}
      OR ${column} LIKE ${fragmentParam} ESCAPE '\\'
      OR (${directoryAllowedParam}::boolean AND ${column} LIKE ${directoryParam} ESCAPE '\\')
    )`;

    let matchedTerms = 0;
    let rewrittenTerms = 0;
    let affectedQuads = 0;
    const skippedTerms: RdfTermRewriteSkippedTerm[] = [];

    await executor.transaction(async (tx) => {
      const scopedDictionary = new PostgresRdfTermDictionary(tx);
      const rows = await tx.query<PostgresRdfTermRow>(`
        SELECT *
        FROM rdf_terms
        WHERE kind = 'iri'
          AND ${exactResourceBoundary('value', '$1', '$2', '$3', '$4')}
        ORDER BY id ASC
      `, [oldPrefix, oldPrefixFragmentPattern, oldPrefixAllowsDirectory, oldPrefixDirectoryPattern]);
      matchedTerms = rows.length;
      const termsToRewrite: Array<{
        row: PostgresRdfTermRow;
        nextValue: string;
        nextIdentity: RdfTermIdentity;
      }> = [];
      for (const row of rows) {
        const nextValue = `${newPrefix}${row.value.slice(oldPrefix.length)}`;
        const nextIdentity = await scopedDictionary.identityForNamedNodeValue(nextValue);
        const existing = await tx.query<{ id: number }>('SELECT id FROM rdf_terms WHERE hash = $1', [nextIdentity.hash]);
        const existingId = existing[0]?.id;
        if (existingId !== undefined && existingId !== row.id) {
          skippedTerms.push({ id: row.id, value: row.value, reason: 'collision_conflict' });
          continue;
        }
        const outsideScopeRows = await tx.query<{ count: number | string }>(`
          SELECT COUNT(*) AS count
          FROM rdf_quads quad
          JOIN rdf_terms graph ON graph.id = quad.graph_id
          WHERE (
            quad.graph_id = $1
            OR quad.subject_id = $1
            OR quad.predicate_id = $1
            OR quad.object_id = $1
          )
            AND NOT ${exactResourceBoundary('graph.value', '$2', '$3', '$4', '$5')}
        `, [row.id, oldPrefix, oldPrefixFragmentPattern, oldPrefixAllowsDirectory, oldPrefixDirectoryPattern]);
        if (Number(outsideScopeRows[0]?.count ?? 0) > 0) {
          skippedTerms.push({ id: row.id, value: row.value, reason: 'mixed_usage' });
          continue;
        }
        termsToRewrite.push({ row, nextValue, nextIdentity });
      }
      const rewrittenTermIds = termsToRewrite.map(({ row }) => row.id);
      if (rewrittenTermIds.length > 0) {
        const affectedRows = await tx.query<{ count: number | string }>(`
          SELECT COUNT(*) AS count
          FROM rdf_quads
          WHERE graph_id = ANY($1::bigint[])
             OR subject_id = ANY($1::bigint[])
             OR predicate_id = ANY($1::bigint[])
             OR object_id = ANY($1::bigint[])
        `, [rewrittenTermIds]);
        affectedQuads = Number(affectedRows[0]?.count ?? 0);
      }
      for (const { row, nextValue, nextIdentity } of termsToRewrite) {
        await tx.exec(`
          UPDATE rdf_terms
          SET value = $1,
              value_head = $2,
              hash = $3,
              normalized_text = $4
          WHERE id = $5
        `, [nextValue, nextIdentity.valueHead, nextIdentity.hash, nextIdentity.normalizedText, row.id]);
        rewrittenTerms += 1;
      }
      if (rewrittenTermIds.length > 0) {
        await this.bumpFactsDataVersion(tx);
      }
    });

    if (rewrittenTerms > 0) {
      dictionary.clearCaches();
    }

    return {
      matchedTerms,
      rewrittenTerms,
      remappedTerms: 0,
      skippedTerms,
      affectedQuads,
    };
  }

  public async scan(query: RdfPatternQuery): Promise<RdfQuadIndexScanResult> {
    await this.ensureReady();
    return isPgSqlScanCompatiblePattern(query.pattern)
      ? this.scanNative(query.pattern, query.options, query.pattern.sourceScope)
      : this.scanPostFilter(query.pattern, query.options, query.pattern.sourceScope);
  }

  public async indexTextSource(source: RdfTextSourceInput, text: string, chunks?: RdfTextChunkInput[]): Promise<void> {
    await this.requireTextIndex().indexText(source, text, chunks);
  }

  public async deleteTextSource(source: string): Promise<number> {
    return await this.requireTextIndex().deleteSource(source);
  }

  public async moveTextSource(oldSource: string, next: RdfTextSourceInput): Promise<number> {
    return await this.requireTextIndex().moveSource(oldSource, next);
  }

  public async searchText(options: RdfTextSearchOptions | string): Promise<RdfTextSearchResult[]> {
    return await this.requireTextIndex().search(typeof options === 'string' ? { query: options } : options);
  }

  public async listTextSources(options?: RdfTextSourceListOptions): Promise<RdfTextSourceMetadata[]> {
    return await this.requireTextIndex().listSources(options);
  }

  public async indexVectorSource(source: RdfVectorSourceInput, chunks: RdfVectorChunkInput[]): Promise<void> {
    await this.requireVectorIndex().indexVector(source, chunks);
  }

  public async deleteVectorSource(source: string): Promise<number> {
    return await this.requireVectorIndex().deleteSource(source);
  }

  public async moveVectorSource(oldSource: string, next: RdfVectorSourceInput): Promise<number> {
    return await this.requireVectorIndex().moveSource(oldSource, next);
  }

  public async searchVector(options: RdfVectorSearchOptions): Promise<RdfVectorSearchResult[]> {
    return await this.requireVectorIndex().search(options);
  }

  public async materializeView(input: RdfMaterializedViewBuildInput): Promise<RdfMaterializedViewBuildResult> {
    await this.ensureReady();
    const viewKey = normalizeMaterializedViewKey(input.key);
    const viewVersion = normalizeMaterializedViewVersion(input.version);
    const scope = resolveRdfQueryCacheScope(input.scope ?? input.query.cache?.scope);
    const factsDataVersion = await this.readFactsDataVersion();
    const sourceQuery = stripMaterializedViewBuildCache(input.query);
    const result = await this.query(sourceQuery);
    const variables = normalizeMaterializedViewVariables(
      input.variables ?? input.query.select ?? inferBindingVariables(result.bindings),
    );
    if (input.maxRows !== undefined && result.bindings.length > Math.max(0, Math.floor(input.maxRows))) {
      throw new Error(`RDF materialized view ${viewKey} produced ${result.bindings.length} rows, exceeding maxRows=${input.maxRows}`);
    }

    const viewShape = JSON.stringify(normalizeQueryCacheValue({
      key: viewKey,
      version: viewVersion,
      variables,
      queryShape: stableRdfQueryShape(input.query),
      scope: scope.shape,
    }));
    const queryShape = stableRdfQueryShape(input.query);
    const active = input.activate !== false;
    const cells = materializedViewCells(result.bindings, variables);

    await this.requireExecutor().transaction(async (tx) => {
      await tx.exec(`
        INSERT INTO ${RDF_MATERIALIZED_VIEW_TABLE} (
          view_key,
          view_version,
          scope_hash,
          scope_shape,
          scope_principal,
          scope_base_path,
          scope_mode,
          scope_authorization_model,
          scope_permission_version,
          scope_allowed_graph_urls,
          scope_denied_graph_urls,
          scope_denied_graph_prefixes,
          facts_data_version,
          view_shape,
          query_shape,
          variables,
          row_count,
          active,
          created_at,
          activated_at
        )
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, FALSE, NOW(), NULL)
        ON CONFLICT (view_key, view_version, scope_hash, facts_data_version) DO UPDATE
        SET scope_shape = EXCLUDED.scope_shape,
            scope_principal = EXCLUDED.scope_principal,
            scope_base_path = EXCLUDED.scope_base_path,
            scope_mode = EXCLUDED.scope_mode,
            scope_authorization_model = EXCLUDED.scope_authorization_model,
            scope_permission_version = EXCLUDED.scope_permission_version,
            scope_allowed_graph_urls = EXCLUDED.scope_allowed_graph_urls,
            scope_denied_graph_urls = EXCLUDED.scope_denied_graph_urls,
            scope_denied_graph_prefixes = EXCLUDED.scope_denied_graph_prefixes,
            view_shape = EXCLUDED.view_shape,
            query_shape = EXCLUDED.query_shape,
            variables = EXCLUDED.variables,
            row_count = EXCLUDED.row_count,
            active = FALSE,
            activated_at = NULL,
            created_at = NOW()
      `, [
        viewKey,
        viewVersion,
        scope.hash,
        scope.shape,
        scope.principal,
        scope.basePath,
        scope.mode,
        scope.authorizationModel,
        scope.permissionVersion,
        scope.allowedGraphUrls,
        scope.deniedGraphUrls,
        scope.deniedGraphPrefixes,
        factsDataVersion,
        viewShape,
        queryShape,
        variables,
        result.bindings.length,
      ]);
      await tx.exec(`
        DELETE FROM ${RDF_MATERIALIZED_VIEW_CELL_TABLE}
        WHERE view_key = $1
          AND view_version = $2
          AND scope_hash = $3
          AND facts_data_version = $4
      `, [viewKey, viewVersion, scope.hash, factsDataVersion]);
      for (const cell of cells) {
        await tx.exec(`
          INSERT INTO ${RDF_MATERIALIZED_VIEW_CELL_TABLE} (
            view_key,
            view_version,
            scope_hash,
            facts_data_version,
            row_index,
            variable,
            term_json
          )
          VALUES ($1, $2, $3, $4, $5, $6, $7)
        `, [viewKey, viewVersion, scope.hash, factsDataVersion, cell.rowIndex, cell.variable, cell.termJson]);
      }
      if (active) {
        await tx.exec(`
          UPDATE ${RDF_MATERIALIZED_VIEW_TABLE}
          SET active = FALSE
          WHERE view_key = $1
            AND view_version = $2
            AND scope_hash = $3
            AND active = TRUE
        `, [viewKey, viewVersion, scope.hash]);
        await tx.exec(`
          UPDATE ${RDF_MATERIALIZED_VIEW_TABLE}
          SET active = TRUE,
              activated_at = NOW()
          WHERE view_key = $1
            AND view_version = $2
            AND scope_hash = $3
            AND facts_data_version = $4
        `, [viewKey, viewVersion, scope.hash, factsDataVersion]);
      }
    });

    return {
      key: viewKey,
      version: viewVersion,
      scopeHash: scope.hash,
      factsDataVersion,
      variables,
      rowCount: result.bindings.length,
      active,
    };
  }

  public async readMaterializedView(source: RdfMaterializedViewBindingSource): Promise<RdfMaterializedViewReadResult | undefined> {
    await this.ensureReady();
    const viewKey = normalizeMaterializedViewKey(source.key);
    const viewVersion = normalizeMaterializedViewVersion(source.version);
    const scope = resolveRdfQueryCacheScope(source.scope);
    const views = await this.requireExecutor().query<PgMaterializedViewRow>(`
      SELECT *
      FROM ${RDF_MATERIALIZED_VIEW_TABLE}
      WHERE view_key = $1
        AND view_version = $2
        AND scope_hash = $3
        AND active = TRUE
      ORDER BY activated_at DESC NULLS LAST, facts_data_version DESC
      LIMIT 1
    `, [viewKey, viewVersion, scope.hash]);
    const view = views[0];
    if (!view) {
      return undefined;
    }

    const storedVariables = normalizeMaterializedViewVariables(parsePgTextArray(view.variables));
    const requestedVariables = source.variables
      ? normalizeMaterializedViewVariables(source.variables)
      : storedVariables;
    for (const variable of requestedVariables) {
      if (!storedVariables.includes(variable)) {
        throw new Error(`RDF materialized view ${viewKey} does not contain variable: ${variable}`);
      }
    }

    const variablePlaceholders = requestedVariables.map((_variable, index) => `$${5 + index}`).join(', ');
    const rows = await this.requireExecutor().query<PgMaterializedViewCellRow>(`
      SELECT row_index, variable, term_json
      FROM ${RDF_MATERIALIZED_VIEW_CELL_TABLE}
      WHERE view_key = $1
        AND view_version = $2
        AND scope_hash = $3
        AND facts_data_version = $4
        AND variable IN (${variablePlaceholders})
      ORDER BY row_index ASC, variable ASC
    `, [viewKey, viewVersion, scope.hash, Number(view.facts_data_version), ...requestedVariables]);
    const allBindings = bindingsFromMaterializedViewCells(rows);
    const offset = Math.max(0, source.offset ?? 0);
    const limit = source.limit === undefined ? undefined : Math.max(0, source.limit);
    const slicedBindings = allBindings.slice(offset, limit === undefined ? undefined : offset + limit);
    return {
      key: viewKey,
      version: viewVersion,
      scopeHash: scope.hash,
      factsDataVersion: Number(view.facts_data_version),
      variables: requestedVariables,
      rows: slicedBindings,
      rowCount: Number(view.row_count),
      active: pgBoolean(view.active),
      createdAt: view.created_at,
      ...(view.activated_at ? { activatedAt: view.activated_at } : {}),
    };
  }

  public async activateMaterializedView(source: RdfMaterializedViewActivationInput): Promise<RdfMaterializedViewActivationResult> {
    await this.ensureReady();
    const viewKey = normalizeMaterializedViewKey(source.key);
    const viewVersion = normalizeMaterializedViewVersion(source.version);
    const scope = resolveRdfQueryCacheScope(source.scope);
    return await this.requireExecutor().transaction(async (tx) => {
      const targetRows = await tx.query<{ facts_data_version: number | string }>(`
        SELECT facts_data_version
        FROM ${RDF_MATERIALIZED_VIEW_TABLE}
        WHERE view_key = $1
          AND view_version = $2
          AND scope_hash = $3
          ${source.factsDataVersion === undefined ? '' : 'AND facts_data_version = $4'}
        ORDER BY facts_data_version DESC
        LIMIT 1
      `, source.factsDataVersion === undefined
        ? [viewKey, viewVersion, scope.hash]
        : [viewKey, viewVersion, scope.hash, source.factsDataVersion]);
      const target = targetRows[0];
      if (!target) {
        throw new Error(`RDF materialized view build is not available for activation: ${viewKey}`);
      }
      const factsDataVersion = Number(target.facts_data_version);
      const previousRows = await tx.query<{ facts_data_version: number | string }>(`
        SELECT facts_data_version
        FROM ${RDF_MATERIALIZED_VIEW_TABLE}
        WHERE view_key = $1
          AND view_version = $2
          AND scope_hash = $3
          AND active = TRUE
        ORDER BY activated_at DESC NULLS LAST, facts_data_version DESC
        LIMIT 1
      `, [viewKey, viewVersion, scope.hash]);
      await tx.exec(`
        UPDATE ${RDF_MATERIALIZED_VIEW_TABLE}
        SET active = FALSE
        WHERE view_key = $1
          AND view_version = $2
          AND scope_hash = $3
          AND active = TRUE
      `, [viewKey, viewVersion, scope.hash]);
      const activated = await tx.query<{ facts_data_version: number | string }>(`
        UPDATE ${RDF_MATERIALIZED_VIEW_TABLE}
        SET active = TRUE,
            activated_at = NOW()
        WHERE view_key = $1
          AND view_version = $2
          AND scope_hash = $3
          AND facts_data_version = $4
        RETURNING facts_data_version
      `, [viewKey, viewVersion, scope.hash, factsDataVersion]);
      return {
        key: viewKey,
        version: viewVersion,
        scopeHash: scope.hash,
        factsDataVersion: Number(activated[0]?.facts_data_version ?? factsDataVersion),
        activated: activated.length > 0,
        ...(previousRows[0] ? { previousFactsDataVersion: Number(previousRows[0].facts_data_version) } : {}),
      };
    });
  }

  public async deleteMaterializedView(source: RdfMaterializedViewBindingSource): Promise<number> {
    await this.ensureReady();
    const viewKey = normalizeMaterializedViewKey(source.key);
    const viewVersion = normalizeMaterializedViewVersion(source.version);
    const scope = resolveRdfQueryCacheScope(source.scope);
    return await this.requireExecutor().transaction(async (tx) => {
      const rows = await tx.query<{ facts_data_version: number | string }>(`
        SELECT facts_data_version
        FROM ${RDF_MATERIALIZED_VIEW_TABLE}
        WHERE view_key = $1
          AND view_version = $2
          AND scope_hash = $3
      `, [viewKey, viewVersion, scope.hash]);
      await tx.exec(`
        DELETE FROM ${RDF_MATERIALIZED_VIEW_CELL_TABLE}
        WHERE view_key = $1
          AND view_version = $2
          AND scope_hash = $3
      `, [viewKey, viewVersion, scope.hash]);
      await tx.exec(`
        DELETE FROM ${RDF_MATERIALIZED_VIEW_TABLE}
        WHERE view_key = $1
          AND view_version = $2
          AND scope_hash = $3
      `, [viewKey, viewVersion, scope.hash]);
      return rows.length;
    });
  }

  public async exploreSchema(options: RdfSchemaExplorerOptions = {}): Promise<RdfSchemaExplorerResult> {
    await this.ensureReady();
    const normalized = normalizeSchemaExplorerOptions(options);
    const [graphs, predicates, classes, terms] = await Promise.all([
      this.schemaGraphSuggestions(normalized),
      this.schemaPredicateSuggestions(normalized),
      this.schemaClassSuggestions(normalized),
      this.schemaTermSuggestions(normalized),
    ]);
    return {
      graphs,
      predicates,
      classes,
      terms,
    };
  }

  public async searchPaths(options: RdfBoundedPathSearchOptions): Promise<RdfBoundedPathSearchResult> {
    await this.ensureReady();
    const normalized = normalizePathSearchOptions(options);
    const startId = await this.requireDictionary().find(options.start);
    if (startId === undefined) {
      return emptyPathSearchResult(normalized.maxDepth);
    }
    const targetId = options.target ? await this.requireDictionary().find(options.target) : undefined;
    if (options.target && targetId === undefined) {
      return emptyPathSearchResult(normalized.maxDepth);
    }
    const predicateIds: number[] = [];
    for (const predicate of options.predicates ?? []) {
      const predicateId = await this.requireDictionary().find(predicate);
      if (predicateId === undefined) {
        return emptyPathSearchResult(normalized.maxDepth);
      }
      predicateIds.push(predicateId);
    }

    let frontier: PgPathState[] = [{ nodeIds: [startId], edges: [] }];
    const complete: PgPathState[] = [];
    let scannedEdges = 0;
    let truncated = false;
    for (let depth = 0; depth < normalized.maxDepth && frontier.length > 0 && complete.length < normalized.maxPaths; depth += 1) {
      const frontierIds = uniqueNumbers(frontier.map((state) => state.nodeIds[state.nodeIds.length - 1]));
      const edgeLimit = Math.min(10_000, Math.max(128, normalized.maxPaths * 128));
      const rows = await this.pathEdgesForFrontier(frontierIds, predicateIds, normalized, edgeLimit);
      scannedEdges += rows.length;
      if (rows.length >= edgeLimit) {
        truncated = true;
      }

      const nextFrontier: PgPathState[] = [];
      for (const state of frontier) {
        const currentId = state.nodeIds[state.nodeIds.length - 1];
        for (const row of rows) {
          for (const candidate of pathTraversalCandidates(row, currentId, normalized.direction)) {
            if (state.nodeIds.includes(candidate.nextId)) {
              continue;
            }
            const next: PgPathState = {
              nodeIds: [...state.nodeIds, candidate.nextId],
              edges: [...state.edges, { ...row, direction: candidate.direction }],
            };
            if (targetId === undefined || candidate.nextId === targetId) {
              complete.push(next);
              if (complete.length >= normalized.maxPaths) {
                truncated = true;
                break;
              }
            }
            if (targetId === undefined || candidate.nextId !== targetId) {
              nextFrontier.push(next);
            }
          }
          if (complete.length >= normalized.maxPaths) {
            break;
          }
        }
        if (complete.length >= normalized.maxPaths) {
          break;
        }
      }
      if (nextFrontier.length > normalized.maxPaths) {
        truncated = true;
      }
      frontier = nextFrontier.slice(0, normalized.maxPaths);
    }

    return {
      paths: await this.materializePathStates(complete.slice(0, normalized.maxPaths)),
      truncated,
      scannedEdges,
      maxDepth: normalized.maxDepth,
    };
  }

  private async pathEdgesForFrontier(
    frontierIds: number[],
    predicateIds: number[],
    options: PgNormalizedPathSearchOptions,
    edgeLimit: number,
  ): Promise<PgPathEdgeRow[]> {
    if (frontierIds.length === 0) {
      return [];
    }
    const params: unknown[] = [];
    const frontierSql = frontierIds.map((id) => addPgParam(params, id)).join(', ');
    const conditions: string[] = [];
    if (options.direction === 'out') {
      conditions.push(`q.subject_id IN (${frontierSql})`);
    } else if (options.direction === 'in') {
      conditions.push(`q.object_id IN (${frontierSql})`);
    } else {
      conditions.push(`(q.subject_id IN (${frontierSql}) OR q.object_id IN (${frontierSql}))`);
    }
    if (predicateIds.length > 0) {
      conditions.push(`q.predicate_id IN (${predicateIds.map((id) => addPgParam(params, id)).join(', ')})`);
    }
    const graphJoin = options.graphPrefix
      ? `JOIN rdf_terms graph ON graph.id = q.graph_id AND graph.value LIKE ${addPgParam(params, `${options.graphPrefix}%`)}`
      : '';
    return await this.requireExecutor().query<PgPathEdgeRow>(`
      SELECT q.graph_id, q.subject_id, q.predicate_id, q.object_id
      FROM ${RDF_FACTS_TABLE} q
      ${graphJoin}
      WHERE ${conditions.join(' AND ')}
      ORDER BY q.graph_id, q.subject_id, q.predicate_id, q.object_id
      LIMIT ${addPgParam(params, edgeLimit)}
    `, params);
  }

  private async materializePathStates(states: PgPathState[]): Promise<RdfBoundedPath[]> {
    const ids = uniqueNumbers(states.flatMap((state) => [
      ...state.nodeIds,
      ...state.edges.flatMap((edge) => [edge.graph_id, edge.subject_id, edge.predicate_id, edge.object_id]),
    ]));
    const terms = await this.requireDictionary().rowsForIds(ids);
    return states.map((state) => ({
      nodes: state.nodeIds.map((id) => this.requiredTerm(terms, id)),
      edges: state.edges.map((edge) => ({
        graph: this.requiredTerm(terms, edge.graph_id),
        subject: this.requiredTerm(terms, edge.subject_id),
        predicate: this.requiredTerm(terms, edge.predicate_id),
        object: this.requiredTerm(terms, edge.object_id),
        direction: edge.direction,
      })),
    }));
  }

  private async expandMaterializedViewSources(query: RdfQuery): Promise<RdfQuery> {
    if ((query.materializedViews?.length ?? 0) === 0) {
      return query;
    }

    const sources: RdfValuesBindingSource[] = [];
    for (const source of query.materializedViews ?? []) {
      const view = await this.readMaterializedView(source);
      if (!view) {
        if (source.required === false) {
          continue;
        }
        throw new Error(`RDF materialized view is not active: ${source.key}`);
      }
      sources.push({
        variables: view.variables,
        rows: view.rows,
      });
    }
    const { materializedViews: _materializedViews, ...rest } = query;
    return {
      ...rest,
      values: [...(query.values ?? []), ...sources],
    };
  }

  public async query(query: RdfQuery): Promise<RdfQueryResult> {
    return withRdfExpressionContext(() => this.evaluateQuery(query));
  }

  private async evaluateQuery(query: RdfQuery): Promise<RdfQueryResult> {
    await this.ensureReady();
    query = await this.expandMaterializedViewSources(query);
    if (hasVolatileRdfExpression(query)) query = { ...query, cache: { ...query.cache, mode: 'bypass' } };
    this.assertSearchIndexesConfigured(query);
    const template = this.resolveQueryTemplate(query);
    const materialized = this.resolveMaterializedResult(query);
    const cacheMode = query.cache?.mode ?? 'default';
    if (materialized && this.isMaterializedResultCacheEnabled(query)) {
      const factsDataVersion = await this.readFactsDataVersion();
      const cacheTtlMs = this.materializedResultCacheTtlMs(query);
      await this.pruneMaterializedResultCache(factsDataVersion, cacheTtlMs);
      if (cacheMode !== 'refresh') {
        const cached = await this.readMaterializedResultCache(materialized, template, factsDataVersion);
        if (cached) {
          this.recordMaterializedResultCacheCounter('hitCount');
          return this.withPostgresQueryExplain(this.withPgAccelerationFallbackPlan(withQueryCachePlan(
            cached,
            template.planMarker,
            materialized.planMarker,
          ), query), {
            query,
            template,
            factsDataVersion,
            materializedCache: {
              status: 'hit',
              key: materialized.cacheKey,
              templateKey: template.templateKey,
              factsDataVersion,
              ttlMs: cacheTtlMs,
              maxEntries: this.materializedResultCacheMaxEntries(),
              maxBytes: this.materializedResultCacheMaxBytes(),
            },
            resultCache: {
              status: 'not-applicable',
            },
          });
        }
      }

      const rdf3x = await this.queryRdf3x(query, template);
      const result = rdf3x ?? await this.queryFacts(query);
      this.recordMaterializedResultCacheCounter(cacheMode === 'refresh' ? 'refreshCount' : 'missCount');
      const storePlan = await this.writeMaterializedResultCache(
        materialized,
        template,
        factsDataVersion,
        result,
      );
      this.recordMaterializedResultCacheCounter('storeCount');
      await this.pruneMaterializedResultCache(factsDataVersion, cacheTtlMs);
      return this.withPostgresQueryExplain(this.withPgAccelerationFallbackPlan(withQueryCachePlan(
        result,
        template.planMarker,
        materialized.planMarker,
        cacheMode === 'refresh' ? 'PostgresMaterializedResultRefresh' : 'PostgresMaterializedResultMiss',
        ...storePlan,
      ), query), {
        query,
        template,
        factsDataVersion,
        materializedCache: {
          status: cacheMode === 'refresh' ? 'refresh' : 'miss',
          key: materialized.cacheKey,
          templateKey: template.templateKey,
          factsDataVersion,
          ttlMs: cacheTtlMs,
          maxEntries: this.materializedResultCacheMaxEntries(),
          maxBytes: this.materializedResultCacheMaxBytes(),
          stored: true,
        },
        resultCache: {
          status: 'not-applicable',
        },
      });
    }

    if (!this.isQueryResultCacheEnabled(query)) {
      const rdf3x = await this.queryRdf3x(query, template);
      this.recordQueryResultCacheCounter(query.cache?.mode === 'bypass' ? 'bypassCount' : 'disabledCount');
      if (materialized) {
        this.recordMaterializedResultCacheCounter('bypassCount');
      }
      return this.withPostgresQueryExplain(this.withPgAccelerationFallbackPlan(withQueryCachePlan(
        rdf3x ?? await this.queryFacts(query),
        template.planMarker,
      ), query), {
        query,
        template,
        resultCache: {
          status: query.cache?.mode === 'bypass' ? 'bypass' : 'disabled',
          maxEntries: this.queryResultCacheMaxEntries(),
          maxBytes: this.queryResultCacheMaxBytes(),
        },
        materializedCache: materialized
          ? {
              status: 'bypass',
              key: materialized.cacheKey,
              templateKey: template.templateKey,
              maxEntries: this.materializedResultCacheMaxEntries(),
              maxBytes: this.materializedResultCacheMaxBytes(),
            }
          : {
              status: 'not-applicable',
            },
      });
    }

    const factsDataVersion = await this.readFactsDataVersion();
    const cacheTtlMs = this.queryResultCacheTtlMs(query);
    await this.pruneQueryResultCache(factsDataVersion, cacheTtlMs);
    if (cacheMode !== 'refresh') {
      const cached = await this.readQueryResultCache(template, factsDataVersion);
      if (cached) {
        this.recordQueryResultCacheCounter('hitCount');
        return this.withPostgresQueryExplain(this.withPgAccelerationFallbackPlan(withQueryCachePlan(cached, template.planMarker), query), {
          query,
          template,
          factsDataVersion,
          resultCache: {
            status: 'hit',
            key: template.cacheKey,
            factsDataVersion,
            ttlMs: cacheTtlMs,
            maxEntries: this.queryResultCacheMaxEntries(),
            maxBytes: this.queryResultCacheMaxBytes(),
          },
          materializedCache: {
            status: 'not-applicable',
          },
        });
      }
    }

    const rdf3x = await this.queryRdf3x(query, template);
    const result = rdf3x ?? await this.queryFacts(query);
    this.recordQueryResultCacheCounter(cacheMode === 'refresh' ? 'refreshCount' : 'missCount');
    const storePlan = await this.writeQueryResultCache(
      template.cacheKey,
      factsDataVersion,
      template.queryShape,
      template.cacheScope,
      result,
    );
    this.recordQueryResultCacheCounter('storeCount');
    await this.pruneQueryResultCache(factsDataVersion, cacheTtlMs);
    return this.withPostgresQueryExplain(this.withPgAccelerationFallbackPlan(withQueryCachePlan(
      result,
      template.planMarker,
      cacheMode === 'refresh' ? 'PostgresResultCacheRefresh' : 'PostgresResultCacheMiss',
      ...storePlan,
    ), query), {
      query,
      template,
      factsDataVersion,
      resultCache: {
        status: cacheMode === 'refresh' ? 'refresh' : 'miss',
        key: template.cacheKey,
        factsDataVersion,
        ttlMs: cacheTtlMs,
        maxEntries: this.queryResultCacheMaxEntries(),
        maxBytes: this.queryResultCacheMaxBytes(),
        stored: true,
      },
      materializedCache: {
        status: 'not-applicable',
      },
    });
  }

  public async invalidateQueryResultCache(scope?: RdfQueryCacheScope): Promise<number> {
    await this.ensureReady();
    const executor = this.requireExecutor();
    if (scope === undefined) {
      return this.clearQueryCaches(executor);
    }

    const resolved = resolveRdfQueryCacheScope(scope);
    const resultRows = await executor.query<{ count: number }>(`
      WITH deleted AS (
        DELETE FROM ${RDF_QUERY_RESULT_CACHE_TABLE}
        WHERE scope_hash = $1
        RETURNING 1
      )
      SELECT COUNT(*) AS count FROM deleted
    `, [resolved.hash]);
    const materializedRows = await executor.query<{ count: number }>(`
      WITH deleted AS (
        DELETE FROM ${RDF_MATERIALIZED_RESULT_CACHE_TABLE}
        WHERE scope_hash = $1
        RETURNING 1
      )
      SELECT COUNT(*) AS count FROM deleted
    `, [resolved.hash]);
    return Number(resultRows[0]?.count ?? 0) + Number(materializedRows[0]?.count ?? 0);
  }

  private async clearQueryCaches(executor: AsyncSqlExecutor): Promise<number> {
    const resultRows = await executor.query<{ count: number }>(`
      WITH deleted AS (
        DELETE FROM ${RDF_QUERY_RESULT_CACHE_TABLE}
        RETURNING 1
      )
      SELECT COUNT(*) AS count FROM deleted
    `);
    const materializedRows = await executor.query<{ count: number }>(`
      WITH deleted AS (
        DELETE FROM ${RDF_MATERIALIZED_RESULT_CACHE_TABLE}
        RETURNING 1
      )
      SELECT COUNT(*) AS count FROM deleted
    `);
    return Number(resultRows[0]?.count ?? 0) + Number(materializedRows[0]?.count ?? 0);
  }

  private async invalidateAccessControlQueryCaches(
    executor: AsyncSqlExecutor,
    invalidation: RdfAccessControlCacheInvalidation,
  ): Promise<number> {
    const scopes = await this.accessControlInvalidationScopes(executor, invalidation);
    if (scopes.length === 0) {
      return this.clearQueryCaches(executor);
    }

    const affectedRows = scopes.map((_, index) => {
      const offset = index * 2;
      return `($${offset + 1}, $${offset + 2}::text[])`;
    }).join(', ');
    const affectedParams = scopes.flatMap((scope) => [scope.basePath, scope.permissionVersions]);
    const pathOverlap = (left: string, right: string): string => `
      (
        LEFT(${left}, LENGTH(${right})) = ${right}
        OR LEFT(${right}, LENGTH(${left})) = ${left}
      )
    `;
    const permissionVersionOverlap = `
      (
        affected_access_scope.permission_versions IS NULL
        OR scope_permission_version IS NULL
        OR scope_permission_version = ANY(affected_access_scope.permission_versions)
      )
    `;
    const affectedVersionOverlap = `
      EXISTS (
        SELECT 1
        FROM affected_access_scope
        WHERE ${permissionVersionOverlap}
      )
    `;
    const affectedBasePathOverlap = `
      EXISTS (
        SELECT 1
        FROM affected_access_scope
        WHERE ${permissionVersionOverlap}
          AND ${pathOverlap('scope_base_path', 'base_path')}
      )
    `;
    const graphScopeOverlap = (column: string): string => `
      EXISTS (
        SELECT 1
        FROM affected_access_scope
        WHERE ${permissionVersionOverlap}
          AND EXISTS (
            SELECT 1
            FROM UNNEST(COALESCE(${column}, ARRAY[]::text[])) AS graph_scope(value)
            WHERE ${pathOverlap('graph_scope.value', 'base_path')}
          )
      )
    `;
    const hasNoAllowedGraphs = 'COALESCE(array_length(scope_allowed_graph_urls, 1), 0) = 0';
    const overlapCondition = `
      (
        ${hasNoAllowedGraphs}
        AND ${affectedVersionOverlap}
        AND (
          scope_base_path IS NULL
          OR ${affectedBasePathOverlap}
        )
      )
      OR ${graphScopeOverlap('scope_allowed_graph_urls')}
      OR ${graphScopeOverlap('scope_denied_graph_urls')}
      OR ${graphScopeOverlap('scope_denied_graph_prefixes')}
    `;
    const resultRows = await executor.query<{ count: number }>(`
      WITH affected_access_scope(base_path, permission_versions) AS (VALUES ${affectedRows}),
      deleted AS (
        DELETE FROM ${RDF_QUERY_RESULT_CACHE_TABLE}
        WHERE ${overlapCondition}
        RETURNING 1
      )
      SELECT COUNT(*) AS count FROM deleted
    `, affectedParams);
    const materializedRows = await executor.query<{ count: number }>(`
      WITH affected_access_scope(base_path, permission_versions) AS (VALUES ${affectedRows}),
      deleted AS (
        DELETE FROM ${RDF_MATERIALIZED_RESULT_CACHE_TABLE}
        WHERE ${overlapCondition}
        RETURNING 1
      )
      SELECT COUNT(*) AS count FROM deleted
    `, affectedParams);
    return Number(resultRows[0]?.count ?? 0) + Number(materializedRows[0]?.count ?? 0);
  }

  private async accessControlInvalidationScopes(
    executor: AsyncSqlExecutor,
    invalidation: RdfAccessControlCacheInvalidation,
  ): Promise<RdfAccessControlInvalidationScope[]> {
    const stored = await this.accessControlOverrideTargetsForSources(executor, invalidation.sourceKeys);
    const exact = accessControlInvalidationScopesForTargetReplacements(stored, invalidation.sourceTargets);
    return exact.length > 0 ? exact : invalidation.fallbackScopes;
  }

  public async refreshDerivedIndexes(options?: RdfDerivedIndexRefreshOptions): Promise<RdfDerivedIndexRefreshResult> {
    await this.ensureReady();
    const factsDataVersion = await this.readFactsDataVersion();
    const sourceQueueCutoff = await this.dirtySourceQueueCutoff();
    const pendingSources = await this.dirtySourceQueueCount(this.requireExecutor(), sourceQueueCutoff);
    const maxDirtySources = this.normalizeDirtySourceBatchSize(options?.maxDirtySources);
    if (options?.mode === 'full' && this.statisticsStore) {
      await this.requireExecutor().query('SELECT xpod_rdf.rebuild_statistics(NULL)');
    }
    const plannerStats = await this.refreshPlannerStats(this.requireExecutor());
    const drainedSources = await this.clearDirtySourceQueue(this.requireExecutor(), sourceQueueCutoff, maxDirtySources);
    return {
      derivedIndexProfile: 'rdf3x',
      factsDataVersion,
      rdf3x: {
        refreshed: options?.mode === 'full' && Boolean(this.statisticsStore),
        previousFactsDataVersion: factsDataVersion,
        factsDataVersion,
        syncedWithFacts: true,
        plannerStats,
        sourceQueue: {
          pendingSources,
          drainedSources,
        },
      },
    };
  }

  public async storageStats(options: RdfStorageStatsOptions = {}): Promise<RdfEngineStorageStats> {
    await this.ensureReady();
    const facts = await this.factsStats();
    const rdf3x = await this.rdf3xStats();
    const factsDataVersion = await this.readFactsDataVersion();
    const pendingSources = await this.dirtySourceQueueCount();
    const queryResultCache = await this.queryResultCacheStats();
    const materializedResultCache = await this.materializedResultCacheStats();
    const queryTemplateCache = this.queryTemplateCacheStats();
    const accessControlOverrides = await this.accessControlOverrideStats();
    const derivedCache = this.derivedCacheStats(
      queryResultCache,
      materializedResultCache,
      queryTemplateCache,
      await this.derivedCacheScopeStats(options.cacheScope),
    );
    const factsBytes = facts.databaseBytes;
    const derivedBytes = rdf3x.databaseBytes
      + queryResultCache.totalBytes
      + materializedResultCache.totalBytes
      + queryTemplateCache.totalBytes
      + accessControlOverrides.totalBytes;
    const totalBytes = factsBytes + derivedBytes;
    return {
      derivedIndexProfile: 'rdf3x',
      lifecycle: this.lifecycleStats(),
      facts,
      rdf3x: {
        stats: rdf3x,
        factsDataVersion,
        rdf3xFactsDataVersion: rdf3x.factsDataVersion,
        refreshLag: Math.max(0, factsDataVersion - rdf3x.factsDataVersion),
        syncedWithFacts: rdf3x.factsDataVersion === factsDataVersion,
        pendingSources,
      },
      derivedCache,
      queryResultCache,
      materializedResultCache,
      queryTemplateCache,
      accessControlOverrides,
      slowQueries: this.slowQueryStats(),
      pgAcceleration: await this.pgAccelerationStats(),
      bulkLoad: snapshotBulkLoadStats(this.copyFromRowsStats),
      factsBytes,
      derivedBytes,
      totalBytes,
      derivedToFactsRatio: factsBytes === 0 ? 0 : derivedBytes / factsBytes,
      totalToFactsRatio: factsBytes === 0 ? 0 : totalBytes / factsBytes,
    };
  }

  private lifecycleStats(): RdfEngineLifecycleStats {
    return {
      status: this.lifecycleStatus,
      driver: this.pgOptions.driver,
      openCount: this.lifecycleOpenCount,
      ...(this.lastOpenStartedAt ? { lastOpenStartedAt: this.lastOpenStartedAt } : {}),
      ...(this.lastReadyAt ? { lastReadyAt: this.lastReadyAt } : {}),
      ...(this.lastOpenDurationMs !== undefined ? { lastOpenDurationMs: this.lastOpenDurationMs } : {}),
      ...(this.lastOpenFailedAt ? { lastOpenFailedAt: this.lastOpenFailedAt } : {}),
      ...(this.lastOpenError ? { lastOpenError: this.lastOpenError } : {}),
      ...(this.lastColdStart ? { coldStart: this.lastColdStart } : {}),
    };
  }

  private async pgAccelerationStats(): Promise<RdfPgAccelerationStats> {
    const acceleration = this.pgAcceleration ?? this.disabledPgAccelerationStats();
    return {
      ...acceleration,
      activeOperators: this.effectivePgAccelerationActiveOperators(acceleration),
    };
  }

  private async initializeSchema(): Promise<void> {
    const executor = this.requireExecutor();
    await this.ensureCompatibleSchemaVersion(executor);
    await executor.exec(`
      CREATE TABLE IF NOT EXISTS rdf_sources (
        id BIGSERIAL PRIMARY KEY,
        source TEXT NOT NULL UNIQUE,
        workspace TEXT NOT NULL,
        local_path TEXT,
        content_type TEXT,
        last_indexed_at TIMESTAMPTZ,
        source_version TEXT
      )
    `);
    await this.initializeDirtySourceQueueSchema(executor);
    await this.initializeAccessControlOverrideSchema(executor);
    await this.initializeFencingTokenSchema(executor);
    await executor.exec(`
      CREATE TABLE IF NOT EXISTS rdf_quads (
        graph_id BIGINT NOT NULL,
        subject_id BIGINT NOT NULL,
        predicate_id BIGINT NOT NULL,
        object_id BIGINT NOT NULL,
        source_file_id BIGINT,
        source_line_no BIGINT,
        PRIMARY KEY (graph_id, subject_id, predicate_id, object_id)
      )
    `);
    await executor.exec('CREATE INDEX IF NOT EXISTS rdf_quads_spog ON rdf_quads (subject_id, predicate_id, object_id, graph_id)');
    await executor.exec('CREATE INDEX IF NOT EXISTS rdf_quads_sopg ON rdf_quads (subject_id, object_id, predicate_id, graph_id)');
    await executor.exec('CREATE INDEX IF NOT EXISTS rdf_quads_psog ON rdf_quads (predicate_id, subject_id, object_id, graph_id)');
    await executor.exec('CREATE INDEX IF NOT EXISTS rdf_quads_posg ON rdf_quads (predicate_id, object_id, subject_id, graph_id)');
    await executor.exec('CREATE INDEX IF NOT EXISTS rdf_quads_ospg ON rdf_quads (object_id, subject_id, predicate_id, graph_id)');
    await executor.exec('CREATE INDEX IF NOT EXISTS rdf_quads_opsg ON rdf_quads (object_id, predicate_id, subject_id, graph_id)');
    await executor.exec('CREATE INDEX IF NOT EXISTS rdf_quads_gspo ON rdf_quads (graph_id, subject_id, predicate_id, object_id)');
    await executor.exec('CREATE INDEX IF NOT EXISTS rdf_quads_gpos ON rdf_quads (graph_id, predicate_id, object_id, subject_id)');
    await executor.exec('CREATE INDEX IF NOT EXISTS rdf_quads_source ON rdf_quads (source_file_id, source_line_no)');
    await executor.exec(`
      CREATE TABLE IF NOT EXISTS rdf_index_metadata (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      )
    `);
    await executor.exec(`
      INSERT INTO rdf_index_metadata (key, value)
      VALUES ('schema_version', '${POSTGRES_RDF_SCHEMA_VERSION}')
      ON CONFLICT (key) DO NOTHING
    `);
    await executor.exec(`
      INSERT INTO rdf_index_metadata (key, value)
      VALUES ('data_version', '0')
      ON CONFLICT (key) DO NOTHING
    `);
    await this.initializeQueryResultCacheSchema(executor);
    await this.initializeMaterializedResultCacheSchema(executor);
    await this.initializeMaterializedViewSchema(executor);
  }

  private async initializeQueryResultCacheSchema(executor: AsyncSqlExecutor): Promise<void> {
    await executor.exec(`
      CREATE TABLE IF NOT EXISTS ${RDF_QUERY_RESULT_CACHE_TABLE} (
        cache_key TEXT NOT NULL,
        facts_data_version BIGINT NOT NULL,
        query_shape TEXT NOT NULL,
        scope_hash TEXT NOT NULL DEFAULT 'legacy',
        scope_shape TEXT NOT NULL DEFAULT 'legacy',
        scope_principal TEXT,
        scope_base_path TEXT,
        scope_mode TEXT,
        scope_authorization_model TEXT,
        scope_permission_version TEXT,
        scope_allowed_graph_urls TEXT[],
        scope_denied_graph_urls TEXT[],
        scope_denied_graph_prefixes TEXT[],
        result_json TEXT NOT NULL,
        row_count BIGINT NOT NULL,
        hit_count BIGINT NOT NULL DEFAULT 0,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        last_hit_at TIMESTAMPTZ,
        PRIMARY KEY (cache_key, scope_hash, facts_data_version)
      )
    `);
    await executor.exec(`
      ALTER TABLE ${RDF_QUERY_RESULT_CACHE_TABLE}
      ADD COLUMN IF NOT EXISTS scope_hash TEXT NOT NULL DEFAULT 'legacy'
    `);
    await executor.exec(`
      ALTER TABLE ${RDF_QUERY_RESULT_CACHE_TABLE}
      ADD COLUMN IF NOT EXISTS scope_shape TEXT NOT NULL DEFAULT 'legacy'
    `);
    await executor.exec(`
      ALTER TABLE ${RDF_QUERY_RESULT_CACHE_TABLE}
      ADD COLUMN IF NOT EXISTS scope_principal TEXT
    `);
    await executor.exec(`
      ALTER TABLE ${RDF_QUERY_RESULT_CACHE_TABLE}
      ADD COLUMN IF NOT EXISTS scope_base_path TEXT
    `);
    await executor.exec(`
      ALTER TABLE ${RDF_QUERY_RESULT_CACHE_TABLE}
      ADD COLUMN IF NOT EXISTS scope_mode TEXT
    `);
    await executor.exec(`
      ALTER TABLE ${RDF_QUERY_RESULT_CACHE_TABLE}
      ADD COLUMN IF NOT EXISTS scope_authorization_model TEXT
    `);
    await executor.exec(`
      ALTER TABLE ${RDF_QUERY_RESULT_CACHE_TABLE}
      ADD COLUMN IF NOT EXISTS scope_permission_version TEXT
    `);
    await executor.exec(`
      ALTER TABLE ${RDF_QUERY_RESULT_CACHE_TABLE}
      ADD COLUMN IF NOT EXISTS scope_allowed_graph_urls TEXT[]
    `);
    await executor.exec(`
      ALTER TABLE ${RDF_QUERY_RESULT_CACHE_TABLE}
      ADD COLUMN IF NOT EXISTS scope_denied_graph_urls TEXT[]
    `);
    await executor.exec(`
      ALTER TABLE ${RDF_QUERY_RESULT_CACHE_TABLE}
      ADD COLUMN IF NOT EXISTS scope_denied_graph_prefixes TEXT[]
    `);
    await executor.exec(`
      ALTER TABLE ${RDF_QUERY_RESULT_CACHE_TABLE}
      DROP CONSTRAINT IF EXISTS rdf_query_result_cache_pkey
    `);
    await executor.exec(`
      ALTER TABLE ${RDF_QUERY_RESULT_CACHE_TABLE}
      ADD PRIMARY KEY (cache_key, scope_hash, facts_data_version)
    `);
    await executor.exec(`
      CREATE INDEX IF NOT EXISTS rdf_query_result_cache_version
      ON ${RDF_QUERY_RESULT_CACHE_TABLE} (facts_data_version)
    `);
    await executor.exec(`
      CREATE INDEX IF NOT EXISTS rdf_query_result_cache_scope
      ON ${RDF_QUERY_RESULT_CACHE_TABLE} (facts_data_version, scope_hash)
    `);
    await executor.exec(`
      CREATE INDEX IF NOT EXISTS rdf_query_result_cache_access_scope
      ON ${RDF_QUERY_RESULT_CACHE_TABLE} (
        scope_base_path,
        scope_principal,
        scope_mode,
        scope_authorization_model,
        scope_permission_version
      )
    `);
    await executor.exec(`
      CREATE INDEX IF NOT EXISTS rdf_query_result_cache_created_at
      ON ${RDF_QUERY_RESULT_CACHE_TABLE} (created_at)
    `);
  }

  private async initializeMaterializedResultCacheSchema(executor: AsyncSqlExecutor): Promise<void> {
    await executor.exec(`
      CREATE TABLE IF NOT EXISTS ${RDF_MATERIALIZED_RESULT_CACHE_TABLE} (
        cache_key TEXT NOT NULL,
        facts_data_version BIGINT NOT NULL,
        materialized_shape TEXT NOT NULL,
        template_key TEXT NOT NULL DEFAULT 'legacy',
        query_shape TEXT NOT NULL,
        scope_hash TEXT NOT NULL,
        scope_shape TEXT NOT NULL,
        scope_principal TEXT,
        scope_base_path TEXT,
        scope_mode TEXT,
        scope_authorization_model TEXT,
        scope_permission_version TEXT,
        scope_allowed_graph_urls TEXT[],
        scope_denied_graph_urls TEXT[],
        scope_denied_graph_prefixes TEXT[],
        result_json TEXT NOT NULL,
        row_count BIGINT NOT NULL,
        hit_count BIGINT NOT NULL DEFAULT 0,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        last_hit_at TIMESTAMPTZ,
        PRIMARY KEY (cache_key, scope_hash, facts_data_version)
      )
    `);
    await executor.exec(`
      ALTER TABLE ${RDF_MATERIALIZED_RESULT_CACHE_TABLE}
      ADD COLUMN IF NOT EXISTS template_key TEXT NOT NULL DEFAULT 'legacy'
    `);
    await executor.exec(`
      ALTER TABLE ${RDF_MATERIALIZED_RESULT_CACHE_TABLE}
      ADD COLUMN IF NOT EXISTS scope_allowed_graph_urls TEXT[]
    `);
    await executor.exec(`
      ALTER TABLE ${RDF_MATERIALIZED_RESULT_CACHE_TABLE}
      ADD COLUMN IF NOT EXISTS scope_denied_graph_urls TEXT[]
    `);
    await executor.exec(`
      ALTER TABLE ${RDF_MATERIALIZED_RESULT_CACHE_TABLE}
      ADD COLUMN IF NOT EXISTS scope_denied_graph_prefixes TEXT[]
    `);
    await executor.exec(`
      CREATE INDEX IF NOT EXISTS rdf_materialized_result_cache_version
      ON ${RDF_MATERIALIZED_RESULT_CACHE_TABLE} (facts_data_version)
    `);
    await executor.exec(`
      CREATE INDEX IF NOT EXISTS rdf_materialized_result_cache_scope
      ON ${RDF_MATERIALIZED_RESULT_CACHE_TABLE} (facts_data_version, scope_hash)
    `);
    await executor.exec(`
      CREATE INDEX IF NOT EXISTS rdf_materialized_result_cache_access_scope
      ON ${RDF_MATERIALIZED_RESULT_CACHE_TABLE} (
        scope_base_path,
        scope_principal,
        scope_mode,
        scope_authorization_model,
        scope_permission_version
      )
    `);
    await executor.exec(`
      CREATE INDEX IF NOT EXISTS rdf_materialized_result_cache_created_at
      ON ${RDF_MATERIALIZED_RESULT_CACHE_TABLE} (created_at)
    `);
  }

  private async initializeMaterializedViewSchema(executor: AsyncSqlExecutor): Promise<void> {
    await executor.exec(`
      CREATE TABLE IF NOT EXISTS ${RDF_MATERIALIZED_VIEW_TABLE} (
        view_key TEXT NOT NULL,
        view_version TEXT NOT NULL DEFAULT '${DEFAULT_RDF_MATERIALIZED_VIEW_VERSION}',
        scope_hash TEXT NOT NULL,
        scope_shape TEXT NOT NULL,
        scope_principal TEXT,
        scope_base_path TEXT,
        scope_mode TEXT,
        scope_authorization_model TEXT,
        scope_permission_version TEXT,
        scope_allowed_graph_urls TEXT[],
        scope_denied_graph_urls TEXT[],
        scope_denied_graph_prefixes TEXT[],
        facts_data_version BIGINT NOT NULL,
        view_shape TEXT NOT NULL,
        query_shape TEXT NOT NULL,
        variables TEXT[] NOT NULL,
        row_count BIGINT NOT NULL,
        active BOOLEAN NOT NULL DEFAULT FALSE,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        activated_at TIMESTAMPTZ,
        PRIMARY KEY (view_key, view_version, scope_hash, facts_data_version)
      )
    `);
    await executor.exec(`
      CREATE TABLE IF NOT EXISTS ${RDF_MATERIALIZED_VIEW_CELL_TABLE} (
        view_key TEXT NOT NULL,
        view_version TEXT NOT NULL DEFAULT '${DEFAULT_RDF_MATERIALIZED_VIEW_VERSION}',
        scope_hash TEXT NOT NULL,
        facts_data_version BIGINT NOT NULL,
        row_index BIGINT NOT NULL,
        variable TEXT NOT NULL,
        term_json TEXT NOT NULL,
        PRIMARY KEY (view_key, view_version, scope_hash, facts_data_version, row_index, variable)
      )
    `);
    await executor.exec(`
      CREATE INDEX IF NOT EXISTS rdf_materialized_views_active
      ON ${RDF_MATERIALIZED_VIEW_TABLE} (view_key, view_version, scope_hash, active, activated_at)
    `);
    await executor.exec(`
      CREATE INDEX IF NOT EXISTS rdf_materialized_views_version
      ON ${RDF_MATERIALIZED_VIEW_TABLE} (facts_data_version)
    `);
    await executor.exec(`
      CREATE INDEX IF NOT EXISTS rdf_materialized_view_cells_view
      ON ${RDF_MATERIALIZED_VIEW_CELL_TABLE} (view_key, view_version, scope_hash, facts_data_version, row_index)
    `);
  }

  private async ensureCompatibleSchemaVersion(executor: AsyncSqlExecutor): Promise<void> {
    await executor.exec(`
      CREATE TABLE IF NOT EXISTS rdf_index_metadata (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      )
    `);
    const row = await executor.query<{ value: string }>("SELECT value FROM rdf_index_metadata WHERE key = 'schema_version'");
    const version = row[0]?.value;
    if (version === undefined || version === String(POSTGRES_RDF_SCHEMA_VERSION)) {
      return;
    }

    await executor.transaction(async (tx) => {
      await tx.exec('DROP TABLE IF EXISTS rdf_quads');
      await tx.exec('DROP TABLE IF EXISTS rdf_sources');
      await tx.exec('DROP TABLE IF EXISTS rdf_terms');
      await tx.exec(`DROP TABLE IF EXISTS ${RDF_DIRTY_SOURCE_TABLE}`);
      await tx.exec(`DROP TABLE IF EXISTS ${RDF_MAINTENANCE_LEASE_TABLE}`);
      await tx.exec(`DROP TABLE IF EXISTS ${RDF_ACCESS_CONTROL_OVERRIDE_TABLE}`);
      await tx.exec(`DROP TABLE IF EXISTS ${RDF_QUERY_RESULT_CACHE_TABLE}`);
      await tx.exec(`DROP TABLE IF EXISTS ${RDF_MATERIALIZED_RESULT_CACHE_TABLE}`);
      await tx.exec(`DROP TABLE IF EXISTS ${RDF_MATERIALIZED_VIEW_CELL_TABLE}`);
      await tx.exec(`DROP TABLE IF EXISTS ${RDF_MATERIALIZED_VIEW_TABLE}`);
      await tx.exec('DELETE FROM rdf_index_metadata');
      await tx.exec(
        "INSERT INTO rdf_index_metadata (key, value) VALUES ('schema_version', $1)",
        [String(POSTGRES_RDF_SCHEMA_VERSION)],
      );
      await tx.exec("INSERT INTO rdf_index_metadata (key, value) VALUES ('data_version', '0')");
    });
  }

  private async initializeDirtySourceQueueSchema(executor: AsyncSqlExecutor): Promise<void> {
    await executor.exec(`
      CREATE TABLE IF NOT EXISTS ${RDF_DIRTY_SOURCE_TABLE} (
        source TEXT PRIMARY KEY,
        workspace TEXT,
        local_path TEXT,
        content_type TEXT,
        source_version TEXT,
        operation TEXT NOT NULL,
        changed_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
      )
    `);
    await executor.exec(`
      CREATE INDEX IF NOT EXISTS rdf_dirty_sources_changed_at
      ON ${RDF_DIRTY_SOURCE_TABLE} (changed_at)
    `);
    await executor.exec(`
      CREATE TABLE IF NOT EXISTS ${RDF_MAINTENANCE_LEASE_TABLE} (
        name TEXT PRIMARY KEY,
        owner TEXT NOT NULL,
        claimed_at_ms BIGINT NOT NULL,
        heartbeat_at_ms BIGINT NOT NULL,
        expires_at_ms BIGINT NOT NULL
      )
    `);
    await executor.exec(`
      CREATE INDEX IF NOT EXISTS rdf_maintenance_leases_expires_at
      ON ${RDF_MAINTENANCE_LEASE_TABLE} (expires_at_ms)
    `);
  }


  private async initializeFencingTokenSchema(executor: AsyncSqlExecutor): Promise<void> {
    await executor.exec(`
      CREATE TABLE IF NOT EXISTS ${RDF_FENCING_TOKENS_TABLE} (
        resource_key TEXT PRIMARY KEY,
        last_token BIGINT NOT NULL,
        lease_id TEXT NOT NULL,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
  }

  private async assertAndRecordFencingLease(tx: AsyncSqlExecutor): Promise<void> {
    const stack = assertActiveFencingLeases();
    if (stack.length === 0) {
      return;
    }
    // Deduplicate identical (resourceKey, token, leaseId) entries and sort by
    // resourceKey (then token, leaseId) for deadlock-free lock acquisition order.
    const unique = new Map<string, (typeof stack)[number]>();
    for (const lease of stack) {
      unique.set(`${lease.resourceKey}\0${lease.token}\0${lease.leaseId}`, lease);
    }
    const ordered = [...unique.values()].sort((a, b) => {
      if (a.resourceKey < b.resourceKey) return -1;
      if (a.resourceKey > b.resourceKey) return 1;
      if (a.token < b.token) return -1;
      if (a.token > b.token) return 1;
      if (a.leaseId < b.leaseId) return -1;
      if (a.leaseId > b.leaseId) return 1;
      return 0;
    });
    for (const lease of ordered) {
      const rows = await tx.query<{ last_token: string | number }>(
        `INSERT INTO ${RDF_FENCING_TOKENS_TABLE} (resource_key, last_token, lease_id, updated_at)
         VALUES ($1, $2::BIGINT, $3, NOW())
         ON CONFLICT (resource_key) DO UPDATE
         SET last_token = EXCLUDED.last_token,
             lease_id = EXCLUDED.lease_id,
             updated_at = NOW()
         WHERE ${RDF_FENCING_TOKENS_TABLE}.last_token < EXCLUDED.last_token
            OR (${RDF_FENCING_TOKENS_TABLE}.last_token = EXCLUDED.last_token
                AND ${RDF_FENCING_TOKENS_TABLE}.lease_id = EXCLUDED.lease_id)
         RETURNING last_token`,
        [lease.resourceKey, lease.token.toString(), lease.leaseId],
      );
      if (rows.length === 0) {
        throw new ConflictHttpError(
          `FENCING_TOKEN_STALE: rejected stale write for resource=${lease.resourceKey} token=${lease.token} leaseId=${lease.leaseId}`,
        );
      }
    }
  }

  private async initializeAccessControlOverrideSchema(executor: AsyncSqlExecutor): Promise<void> {
    await executor.exec(`
      CREATE TABLE IF NOT EXISTS ${RDF_ACCESS_CONTROL_OVERRIDE_TABLE} (
        source_key TEXT NOT NULL,
        affected_base_path TEXT NOT NULL,
        source_version TEXT,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        PRIMARY KEY (source_key, affected_base_path)
      )
    `);
    await executor.exec(`
      CREATE INDEX IF NOT EXISTS rdf_access_control_overrides_affected
      ON ${RDF_ACCESS_CONTROL_OVERRIDE_TABLE} (affected_base_path)
    `);
    await executor.exec(`
      CREATE INDEX IF NOT EXISTS rdf_access_control_overrides_updated_at
      ON ${RDF_ACCESS_CONTROL_OVERRIDE_TABLE} (updated_at)
    `);
  }



  private async dirtySourceQueueCutoff(executor = this.requireExecutor()): Promise<string> {
    const rows = await executor.query<{ cutoff: string }>('SELECT clock_timestamp()::text AS cutoff');
    return rows[0]?.cutoff ?? new Date().toISOString();
  }

  private async dirtySourceQueueCount(
    executor = this.requireExecutor(),
    changedAtCutoff?: string,
  ): Promise<number> {
    try {
      const rows = changedAtCutoff
        ? await executor.query<{ count: number }>(
            `SELECT COUNT(*) AS count FROM ${RDF_DIRTY_SOURCE_TABLE} WHERE changed_at <= $1::timestamptz`,
            [changedAtCutoff],
          )
        : await executor.query<{ count: number }>(`SELECT COUNT(*) AS count FROM ${RDF_DIRTY_SOURCE_TABLE}`);
      return Number(rows[0]?.count ?? 0) || 0;
    } catch {
      await this.initializeDirtySourceQueueSchema(executor);
      return 0;
    }
  }

  private normalizeDirtySourceBatchSize(value: number | undefined): number | undefined {
    if (value === undefined || !Number.isFinite(value)) {
      return undefined;
    }
    const batchSize = Math.floor(value);
    return batchSize > 0 ? batchSize : undefined;
  }

  private async clearDirtySourceQueue(
    executor: AsyncSqlExecutor,
    changedAtCutoff: string,
    maxSources?: number,
  ): Promise<number> {
    if (maxSources !== undefined) {
      const rows = await executor.query<{ count: number }>(`
        WITH selected AS (
          SELECT source
          FROM ${RDF_DIRTY_SOURCE_TABLE}
          WHERE changed_at <= $1::timestamptz
          ORDER BY changed_at, source
          LIMIT $2
        ),
        deleted AS (
          DELETE FROM ${RDF_DIRTY_SOURCE_TABLE} dirty
          USING selected
          WHERE dirty.source = selected.source
            AND dirty.changed_at <= $1::timestamptz
          RETURNING 1
        )
        SELECT COUNT(*) AS count FROM deleted
      `, [changedAtCutoff, maxSources]);
      return Number(rows[0]?.count ?? 0) || 0;
    }
    const rows = await executor.query<{ count: number }>(`
      WITH deleted AS (
        DELETE FROM ${RDF_DIRTY_SOURCE_TABLE}
        WHERE changed_at <= $1::timestamptz
        RETURNING 1
      )
      SELECT COUNT(*) AS count FROM deleted
    `, [changedAtCutoff]);
    return Number(rows[0]?.count ?? 0) || 0;
  }

  private async tryClaimMaintenanceLease(
    name = RDF_DERIVED_INDEX_MAINTENANCE_LEASE,
    executor = this.requireExecutor(),
  ): Promise<boolean> {
    const leaseTtlMs = this.pgOptions.maintenanceLeaseTtlMs ?? DEFAULT_RDF_MAINTENANCE_LEASE_TTL_MS;
    const rows = await executor.query<{ count: number }>(`
      WITH now_value AS (
        SELECT FLOOR(EXTRACT(EPOCH FROM NOW()) * 1000)::BIGINT AS now_ms
      ),
      claimed AS (
        INSERT INTO ${RDF_MAINTENANCE_LEASE_TABLE} (
          name,
          owner,
          claimed_at_ms,
          heartbeat_at_ms,
          expires_at_ms
        )
        SELECT $1, $2, now_ms, now_ms, now_ms + $3
        FROM now_value
        ON CONFLICT (name) DO UPDATE
        SET
          owner = EXCLUDED.owner,
          claimed_at_ms = EXCLUDED.claimed_at_ms,
          heartbeat_at_ms = EXCLUDED.heartbeat_at_ms,
          expires_at_ms = EXCLUDED.expires_at_ms
        WHERE ${RDF_MAINTENANCE_LEASE_TABLE}.expires_at_ms <= (
          SELECT now_ms FROM now_value
        ) OR ${RDF_MAINTENANCE_LEASE_TABLE}.owner = $2
        RETURNING 1
      )
      SELECT COUNT(*) AS count FROM claimed
    `, [name, this.maintenanceLeaseOwner, leaseTtlMs]);
    return (Number(rows[0]?.count ?? 0) || 0) > 0;
  }

  private startMaintenanceScheduler(): void {
    const intervalMs = this.pgOptions.maintenanceIntervalMs ?? 0;
    if (intervalMs <= 0 || this.maintenanceTimer) {
      return;
    }
    this.maintenanceTimer = setInterval(() => {
      if (this.maintenanceRunning) {
        return;
      }
      this.maintenanceRunning = this.maintainDerivedIndexes()
        .then(() => undefined)
        .catch((error: unknown) => {
          this.logger.warn(`RDF derived index maintenance failed: ${(error as Error).message}`);
        })
        .finally(() => {
          this.maintenanceRunning = null;
        });
    }, intervalMs);
    this.maintenanceTimer.unref?.();
  }

  private stopMaintenanceScheduler(): void {
    if (!this.maintenanceTimer) {
      return;
    }
    clearInterval(this.maintenanceTimer);
    this.maintenanceTimer = undefined;
  }

  private async refreshPlannerStats(executor: AsyncSqlExecutor): Promise<RdfPlannerStatsRefreshResult> {
    const start = Date.now();
    const tables = this.statisticsStore
      ? [...RDF_PLANNER_STATS_TABLES, ...RDF_SHARED_PLANNER_STATS_TABLES]
      : [...RDF_PLANNER_STATS_TABLES];
    for (const table of tables) {
      await executor.exec(`ANALYZE ${table}`);
    }
    return {
      analyzedTables: tables,
      durationMs: Date.now() - start,
    };
  }

  private async scanNative(
    pattern: QuintPattern,
    options?: RdfQuadScanOptions,
    sourceScope?: RdfSourceScope,
  ): Promise<RdfQuadIndexScanResult> {
    const start = Date.now();
    const resolved = await this.resolvePattern(pattern, sourceScope);
    if (resolved.unresolved) {
      return {
        quads: [],
        metrics: this.indexMetrics('none', 0, 0, start, [`unresolved ${resolved.unresolved}`]),
      };
    }
    const compiled = this.compileScanSql(resolved, options, sourceScope);
    const matchedRows = await this.scalarCount(compiled.countSql, compiled.countParams);
    const rows = await this.requireExecutor().query<PgQuadIdRow>(compiled.sql, compiled.params);
    return {
      quads: await this.rowsToQuads(rows),
      metrics: this.indexMetrics(compiled.indexChoice, matchedRows, rows.length, start, [
        ...this.pgAccelerationActiveMarkersForScan(pattern),
        ...compiled.queryPlan,
        compiled.sql,
      ]),
    };
  }

  private nativeScanCanUseLimitEarlyStop(options?: QueryOptions): boolean {
    return options?.limit !== undefined && (!options.order || options.order.length === 0);
  }

  private async scanPostFilter(
    pattern: QuintPattern,
    options?: RdfQuadScanOptions,
    sourceScope?: RdfSourceScope,
  ): Promise<RdfQuadIndexScanResult> {
    const start = Date.now();
    const conditions: string[] = [];
    const joins: string[] = [];
    const builder = new PgSqlBuilder();
    this.appendPgFactSourceScope(sourceScope, 'q', joins, conditions, builder);
    const rows = await this.requireExecutor().query<PgQuadIdRow>(`
      SELECT q.graph_id, q.subject_id, q.predicate_id, q.object_id
      FROM ${RDF_FACTS_TABLE} q${joins.join('')}
      ${conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : ''}
      ORDER BY q.graph_id, q.subject_id, q.predicate_id, q.object_id
    `, builder.snapshot());
    const rangedRows = this.filterRowsBySlotTermRanges(rows, options?.slotTermRanges);
    const quads = await this.rowsToQuads(rangedRows);
    const matched = quads.filter((value) => matchesQuadPattern(value, pattern));
    const ordered = orderQuads(matched, options);
    const startOffset = Math.max(0, options?.offset ?? 0);
    const endOffset = options?.limit === undefined
      ? undefined
      : startOffset + Math.max(0, options.limit);
    const page = ordered.slice(startOffset, endOffset);
    return {
      quads: page,
      metrics: this.indexMetrics('facts-post-filter', matched.length, page.length, start, [
        'PostgresFactsScan',
        'PostgresFactsPostFilter',
        ...(joins.length > 0 ? ['PostgresFactsSourceScope'] : []),
        ...this.slotTermRangePlanMarkers(options?.slotTermRanges),
        ...(options?.order?.length ? [`PostgresFactsScanOrder(${describeScanOrder(options)})`] : []),
        ...(options?.limit !== undefined || options?.offset !== undefined ? ['PostgresFactsScanLimit'] : []),
      ]),
    };
  }

  private buildPgValuesJoins(
    sources: PgCompiledValuesSource[],
    variableColumns: Map<string, string>,
    builder: PgSqlBuilder,
  ): { joins: string; queryPlan: string[] } {
    if (sources.length === 0) {
      return { joins: '', queryPlan: [] };
    }
    const joins: string[] = [];
    const queryPlan: string[] = [];
    for (const [sourceIndex, source] of sources.entries()) {
      const alias = `join_values_${sourceIndex}`;
      const columns = source.variables.map((_variableName, variableIndex) => `value_${variableIndex}_id`);
      const valuesSql = source.rows.length > 0
        ? `VALUES ${source.rows.map((row) => `(${row.map((id) => `${builder.add(id)}::bigint`).join(', ')})`).join(', ')}`
        : `SELECT ${columns.map((column) => `NULL::bigint AS ${column}`).join(', ')} WHERE FALSE`;
      const onClause = source.variables.map((variableName, variableIndex) => {
        const column = variableColumns.get(variableName);
        if (!column) {
          throw new Error(`Postgres RDF-3X VALUES join cannot constrain unbound variable: ${variableName}`);
        }
        return `${alias}.${columns[variableIndex]} = ${column}`;
      }).join(' AND ');
      joins.push(` JOIN (${valuesSql}) AS ${alias}(${columns.join(', ')}) ON ${onClause}`);
      queryPlan.push(`Rdf3xJoinTupleValues(${source.variables.map((variableName) => `?${variableName}`).join(',')})`);
    }
    return {
      joins: joins.join(''),
      queryPlan,
    };
  }

  private async queryRdf3x(
    query: RdfQuery,
    template: PgQueryTemplateResolution,
  ): Promise<RdfQueryResult | undefined> {
    if (query.trailingValues?.length || query.resultBinds?.length || query.postOptionalBinds?.length || !this.canTryRdf3xQuery(query)) {
      return undefined;
    }
    const start = Date.now();
    const aggregates = queryAggregates(query);
    if (query.groupBy?.length && aggregates.length === 0) {
      return undefined;
    }
    const requiredPatterns = query.patterns.length > 0 ? query.patterns : [{}];
    const compiledPatterns = await this.compileRdf3xJoinPatterns(requiredPatterns, query.filters ?? []);
    if (!compiledPatterns) {
      return undefined;
    }
    if (!this.allFiltersPushed(query.filters ?? [], compiledPatterns)) {
      return undefined;
    }

    const visibleVariables = uniqueStrings(requiredPatterns.flatMap((pattern) => variablesInPattern(pattern)));
    const compiledValues = await this.compileRdf3xValuesSources(query.values ?? [], visibleVariables);
    if ((query.values?.length ?? 0) > 0 && !compiledValues) {
      return undefined;
    }

    if (aggregates.length > 0) {
      if (!query.patterns.length) {
        return undefined;
      }
      const aggregateResult = await this.queryRdf3xAggregate(query, template, compiledPatterns, aggregates, compiledValues ?? [], start);
      return aggregateResult;
    }

    if (query.select?.length === 0) return undefined;
    const project = query.select ?? visibleVariables;
    if (project.some((variableName) => !visibleVariables.includes(variableName))) {
      return undefined;
    }
    if ((query.orderBy ?? []).some((entry) => !visibleVariables.includes(entry.variable))) {
      return undefined;
    }
    const orderBy = query.orderBy ?? [];
    const orderInBindings = orderBy.some((entry) => entry.rdfTermOrder);
    const paginate = query.limit !== undefined || query.offset !== undefined;
    const joinOptions = {
      template,
      project: orderInBindings
        ? uniqueStrings([...project, ...orderBy.map((entry) => entry.variable)])
        : project,
      distinct: !orderInBindings && query.distinct,
      orderBy: orderInBindings ? undefined : query.orderBy,
      limit: orderInBindings ? undefined : query.limit,
      offset: orderInBindings ? undefined : query.offset,
      countMatchedRows: !orderInBindings && paginate,
      values: compiledValues ?? [],
    };
    const compiled = await this.compileJoinSql(compiledPatterns, joinOptions);
    if (compiled.unresolved) {
      return {
        bindings: [],
        metrics: this.localMetrics(start, 0, 0, 0, [compiled.indexChoice], [
          ...compiled.queryPlan,
          `unresolved ${compiled.unresolved}`,
        ], query.filters?.length ?? 0),
      };
    }
    const rows = await this.requireExecutor().query<Record<string, number>>(compiled.sql, compiled.params);
    const matchedRows = compiled.countSql
      ? await this.scalarCount(compiled.countSql, compiled.countParams)
      : rows.length;
    let bindings = await this.joinRowsToBindings(rows, compiled.variableAliases);
    if (orderInBindings) {
      bindings = orderBindingsForQuery(bindings, orderBy).map((binding) => projectBinding(binding, project));
      if (query.distinct) bindings = distinctBindings(bindings);
      if (paginate) bindings = paginateBindings(bindings, query);
    }
    const plan = [
      ...storagePlanMarkers(compiled.queryPlan),
      ...this.pgAccelerationActiveMarkersForQuery(query),
      ...rdfSubjectStarJoinPlanMarker('PostgresRdf3xSubjectStarJoin', compiledPatterns),
      `PostgresRdf3xJoin(${compiledPatterns.map((entry) => describePatternSource(entry)).join('|')})`,
      ...(orderInBindings ? ['Sort'] : []),
      ...(query.distinct ? [orderInBindings ? 'Distinct' : `PostgresRdf3xJoinDistinct(${project.map((variableName) => `?${variableName}`).join(',')})`] : []),
      ...(paginate ? [orderInBindings ? 'Limit' : 'PostgresRdf3xJoinLimit'] : []),
    ];
    return {
      bindings,
      metrics: this.localMetrics(
        start,
        matchedRows,
        matchedRows,
        bindings.length,
        [compiled.indexChoice],
        plan,
        query.filters?.length ?? 0,
      ),
    };
  }

  private async choosePgRequiredSourceIndex(
    sources: PgRequiredSource[],
    bindings: RdfBindingRow[],
    metrics: RdfQueryMetrics,
  ): Promise<number> {
    const boundVariables = pgBoundVariables(bindings);
    const boundDistinctRows = pgBoundVariableDistinctRows(bindings);
    const hasBoundVariables = boundVariables.size > 0;
    const inputRows = Math.max(1, bindings.length);
    if (sources.length === 1) {
      const source = sources[0];
      if (!source) {
        return 0;
      }
      const connected = !hasBoundVariables || pgRequiredSourceConnected(source, boundVariables);
      const estimateRows = await this.estimatePgRequiredSourceRows(source, bindings);
      const baseRows = pgPlannerBindingsAreRoot(bindings)
        ? estimateRows
        : await this.estimatePgRequiredSourceRows(source, [{}]);
      const variableDistinctRows = await this.estimatePgRequiredSourceVariableDistinctRows(source, baseRows);
      const outputRows = connected ? estimateRows : estimateRows * inputRows;
      const immediateCost = estimatePgPlannerImmediateCostRows(source, estimateRows, outputRows, inputRows);
      const choice: PgRequiredSourceChoice = {
        source,
        originalOrder: 0,
        connected,
        disconnectedPenalty: hasBoundVariables && !connected ? 1 : 0,
        priority: pgRequiredSourcePriority(source),
        inputRows,
        estimateRows,
        baseRows,
        variableDistinctRows,
        outputRows,
        costRows: immediateCost.costRows,
        cpuCostRows: immediateCost.cpuCostRows,
        ioCostRows: immediateCost.ioCostRows,
        futureCostRows: 0,
        futureCostBounded: false,
        totalCostRows: immediateCost.totalCostRows,
      };
      metrics.plan.push(describePgPlannerSourceChoice(choice, [choice]));
      return 0;
    }
    const rankedWithoutFuture = await Promise.all(sources.map(async (source, originalOrder): Promise<PgRequiredSourceChoice> => {
      const connected = !hasBoundVariables || pgRequiredSourceConnected(source, boundVariables);
      const estimateRows = await this.estimatePgRequiredSourceRows(source, bindings);
      const baseRows = pgPlannerBindingsAreRoot(bindings)
        ? estimateRows
        : await this.estimatePgRequiredSourceRows(source, [{}]);
      const variableDistinctRows = await this.estimatePgRequiredSourceVariableDistinctRows(source, baseRows);
      const outputRows = connected ? estimateRows : estimateRows * inputRows;
      const immediateCost = estimatePgPlannerImmediateCostRows(source, estimateRows, outputRows, inputRows);
      return {
        source,
        originalOrder,
        connected,
        disconnectedPenalty: hasBoundVariables && !connected ? 1 : 0,
        priority: pgRequiredSourcePriority(source),
        inputRows,
        estimateRows,
        baseRows,
        variableDistinctRows,
        outputRows,
        costRows: immediateCost.costRows,
        cpuCostRows: immediateCost.cpuCostRows,
        ioCostRows: immediateCost.ioCostRows,
        futureCostRows: 0,
        futureCostBounded: false,
        totalCostRows: immediateCost.totalCostRows,
      };
    }));
    const ranked = rankedWithoutFuture.map((choice): PgRequiredSourceChoice => {
      const futureCost = estimatePgPlannerFutureCostRows(choice, rankedWithoutFuture, boundVariables, boundDistinctRows);
      return {
        ...choice,
        futureCostRows: futureCost.costRows,
        futureCostBounded: futureCost.bounded,
        totalCostRows: choice.costRows + choice.cpuCostRows + choice.ioCostRows + futureCost.costRows,
      };
    });
    const sorted = ranked
      .sort((left, right) => (
        left.priority - right.priority
          || left.disconnectedPenalty - right.disconnectedPenalty
          || left.totalCostRows - right.totalCostRows
          || left.costRows - right.costRows
          || left.estimateRows - right.estimateRows
          || left.originalOrder - right.originalOrder
      ));
    if (sorted.length > 0) {
      metrics.plan.push(describePgPlannerSourceChoice(sorted[0], sorted));
    }
    return sorted[0]?.originalOrder ?? 0;
  }

  private async estimatePgRequiredSourceRows(
    source: PgRequiredSource,
    bindings: RdfBindingRow[] = [{}],
  ): Promise<number> {
    switch (source.kind) {
      case 'pattern': {
        const sample = (bindings.length > 0 ? bindings : [{}]).slice(0, PG_PLANNER_SAMPLE_BINDINGS);
        let rows = 0;
        for (const binding of sample) {
          const compiled = compilePatternForBinding(source.pattern, binding);
          if (!compiled) {
            continue;
          }
          const resolved = await this.resolvePattern(compiled);
          rows += resolved.unresolved ? 0 : await this.estimateResolvedRows(resolved);
        }
        return bindings.length > sample.length && sample.length > 0
          ? Math.ceil(rows * (bindings.length / sample.length))
          : rows;
      }
      case 'values': {
        const sample = (bindings.length > 0 ? bindings : [{}]).slice(0, PG_PLANNER_SAMPLE_BINDINGS);
        let rows = 0;
        for (const binding of sample) {
          for (const row of source.source.rows) {
            if (mergeTupleValuesBinding(binding, source.source.variables, row)) {
              rows++;
            }
          }
        }
        return bindings.length > sample.length && sample.length > 0
          ? Math.ceil(rows * (bindings.length / sample.length))
          : rows;
      }
      case 'text': {
        const boundRows = await this.estimatePgSearchRowsByBoundSources(source, bindings);
        if (boundRows !== undefined) {
          return boundRows;
        }
        return (await this.requireTextIndex().estimateSearchCardinality(textSearchOptions(source.pattern))).rows;
      }
      case 'vector': {
        const boundRows = await this.estimatePgSearchRowsByBoundSources(source, bindings);
        if (boundRows !== undefined) {
          return boundRows;
        }
        return (await this.requireVectorIndex().estimateSearchCardinality(vectorSearchOptions(source.pattern))).rows;
      }
    }
  }

  private async estimatePgRequiredSourceVariableDistinctRows(
    source: PgRequiredSource,
    estimateRows = 0,
  ): Promise<Record<string, number>> {
    switch (source.kind) {
      case 'pattern':
        return this.estimatePgPatternVariableDistinctRows(source.pattern, estimateRows);
      case 'values':
        return estimateValuesSourceVariableDistinctRows(source.source);
      case 'text':
      case 'vector':
        return Object.fromEntries(pgVariablesInRequiredSource(source).map((variableName) => [
          variableName,
          Math.max(1, estimateRows),
        ]));
    }
  }

  private async estimatePgPatternVariableDistinctRows(
    pattern: RdfQueryPattern,
    fallbackRows: number,
  ): Promise<Record<string, number>> {
    const variableKeys = patternVariableKeys(pattern);
    const estimates = new Map<string, number>();
    const compiled = compilePatternForBinding(pattern, {});
    if (!compiled) {
      return {};
    }
    const resolved = await this.resolvePattern(compiled);
    for (const [variableName, keys] of variableKeys) {
      const [key] = keys;
      if (!key) {
        continue;
      }
      const distinctRows = resolved.unresolved ? 0 : await this.estimateResolvedDistinctRows(resolved, key);
      estimates.set(variableName, Math.max(1, Math.min(Math.max(1, fallbackRows), distinctRows)));
    }
    return Object.fromEntries(estimates);
  }

  private async estimatePgSearchRowsByBoundSources(
    source: Extract<PgRequiredSource, { kind: 'text' | 'vector' }>,
    bindings: RdfBindingRow[],
  ): Promise<number | undefined> {
    const sourceVariable = source.pattern.source;
    if (!sourceVariable || !canUseBoundSourceSearch(bindings, source.pattern, sourceVariable)) {
      return undefined;
    }

    let rows = 0;
    for (const exactSource of boundSearchSourceValues(bindings, sourceVariable)) {
      rows += source.kind === 'text'
        ? (await this.requireTextIndex().estimateSearchCardinality(textSearchOptions(source.pattern, exactSource))).rows
        : (await this.requireVectorIndex().estimateSearchCardinality(vectorSearchOptions(source.pattern, exactSource))).rows;
    }
    return rows;
  }

  private async queryFacts(query: RdfQuery, options?: PgFactsQueryOptions): Promise<RdfQueryResult> {
    const budgeted = applyPgSearchCandidateBudget(query);
    query = budgeted.query;
    const start = options?.start ?? Date.now();
    const metrics = this.localMetrics(start, 0, 0, 0, ['facts-post-filter'], [
      'PostgresFactsQuery',
      ...budgeted.plan,
      ...(options?.planPrefix ?? []),
    ]);
    const hasNonPatternSource = (query.values?.length ?? 0) > 0
      || (query.textSearch?.length ?? 0) > 0
      || (query.vectorSearch?.length ?? 0) > 0;
    const requiredPatterns = query.patterns.length > 0
      ? query.patterns
      : query.unions?.length || hasNonPatternSource
        ? []
        : [{}];
    const aggregates = queryAggregates(query);
    let bindings: RdfBindingRow[] = [{}];
    let aggregateCount: number | undefined;

    if (bindings.length > 0) {
      const requiredSources = buildPgRequiredSources(requiredPatterns, query);
      while (requiredSources.length > 0) {
        const sourceIndex = await this.choosePgRequiredSourceIndex(requiredSources, bindings, metrics);
        const [source] = requiredSources.splice(sourceIndex, 1);
        if (!source) {
          break;
        }
        switch (source.kind) {
          case 'pattern': {
            const beforeScannedRows = metrics.scannedRows;
            bindings = await this.joinFactsPattern(bindings, source.pattern, query.filters ?? [], metrics, false);
            metrics.plan.push(describePgSourceEstimate(
              `RdfBgpSource#${source.originalIndex}`,
              bindings.length,
              metrics.scannedRows - beforeScannedRows,
              'none',
              true,
            ));
            metrics.plan.push(`PostgresFactsScan(${describeQueryPattern(source.pattern)})`);
            break;
          }
          case 'text': {
            const connected = pgSearchSourceConnected(bindings, source.pattern);
            const beforeScannedRows = metrics.scannedRows;
            bindings = await this.joinFactsTextSearch(bindings, source.pattern, metrics);
            const scannedRows = metrics.scannedRows - beforeScannedRows;
            metrics.plan.push(describePgSourceEstimate(
              `TextMatchSource#${source.originalIndex}`,
              scannedRows,
              scannedRows,
              describePgSearchTopK(source.pattern),
              connected,
            ));
            metrics.plan.push(...describePgSearchScopeSourceEstimates(source.pattern, source.originalIndex, scannedRows, scannedRows, connected));
            metrics.plan.push(...describeTextSearchPlan(source.pattern));
            break;
          }
          case 'vector': {
            const connected = pgSearchSourceConnected(bindings, source.pattern);
            const beforeScannedRows = metrics.scannedRows;
            bindings = await this.joinFactsVectorSearch(bindings, source.pattern, metrics);
            const scannedRows = metrics.scannedRows - beforeScannedRows;
            metrics.plan.push(describePgSourceEstimate(
              `VectorMatchSource#${source.originalIndex}`,
              scannedRows,
              scannedRows,
              describePgSearchTopK(source.pattern),
              connected,
            ));
            metrics.plan.push(...describePgSearchScopeSourceEstimates(source.pattern, source.originalIndex, scannedRows, scannedRows, connected));
            metrics.plan.push(...describeVectorSearchPlan(source.pattern));
            break;
          }
          case 'values': {
            const connected = pgRequiredSourceConnected(source, pgBoundVariables(bindings));
            bindings = joinValuesSource(bindings, source.source);
            metrics.scannedRows += source.source.rows.length;
            metrics.plan.push(describePgSourceEstimate(
              `ValuesSource#${source.originalIndex}`,
              bindings.length,
              source.source.rows.length,
              'none',
              connected,
            ));
            metrics.plan.push(`PostgresFactsValues(${source.source.variables.map((variableName) => `?${variableName}`).join(',')})`);
            break;
          }
        }
        if (bindings.length === 0) {
          break;
        }
      }
    }

    if ((query.binds?.length ?? 0) > 0 && bindings.length > 0) {
      bindings = this.applyFactsBinds(bindings, query.binds ?? []);
      metrics.plan.push(`PostgresFactsBind(${(query.binds ?? []).map(describeBind).join(',')})`);
      metrics.plan.push(...describeFusionRankPlan(query));
    }

    for (const rawOptionalGroup of query.optional ?? []) {
      bindings = await this.joinFactsOptionalGroup(bindings, normalizeOptionalGroup(rawOptionalGroup), metrics);
      metrics.plan.push(`PostgresFactsOptionalJoin(${normalizeOptionalGroup(rawOptionalGroup).patterns.map(describeQueryPattern).join(',')})`);
    }

    for (const unionGroup of query.unions ?? []) {
      bindings = await this.joinFactsUnionGroup(bindings, unionGroup, query.filters ?? [], metrics);
      metrics.plan.push(`PostgresFactsUnion(${unionGroup.branches.map((branch) => branch.patterns.map(describeQueryPattern).join(',')).join('|')})`);
      if (bindings.length === 0) {
        break;
      }
    }

    for (const minusGroup of query.minus ?? []) {
      bindings = await this.applyFactsMinusGroup(bindings, minusGroup, metrics);
      metrics.plan.push(`PostgresFactsMinus(${minusGroup.patterns.map(describeQueryPattern).join(',')})`);
      if (bindings.length === 0) {
        break;
      }
    }

    for (const existsGroup of query.exists ?? []) {
      bindings = await this.applyFactsExistsGroup(bindings, existsGroup, metrics);
      metrics.plan.push(`PostgresFactsExists(${existsGroup.patterns.map(describeQueryPattern).join(',')})`);
      if (bindings.length === 0) {
        break;
      }
    }

    if ((query.filters?.length ?? 0) > 0) {
      bindings = bindings.filter((binding) => matchesBindingFilters(binding, query.filters ?? []));
      metrics.filtersApplied += query.filters?.length ?? 0;
      metrics.plan.push(`PostgresFactsFilter(${(query.filters ?? []).map(describeFilter).join(',')})`);
    }

    if ((query.postOptionalBinds?.length ?? 0) > 0) {
      bindings = this.applyFactsBinds(bindings, query.postOptionalBinds ?? []);
      metrics.plan.push(`PostgresFactsPostOptionalBind(${(query.postOptionalBinds ?? []).map(describeBind).join(',')})`);
    }

    if (query.groupBy?.length) {
      const joinedRows = bindings.length;
      bindings = groupAggregateBindings(bindings, query.groupBy, aggregates);
      metrics.joinedRows = joinedRows;
      metrics.plan.push(aggregates.length ? aggregatePlan(aggregates, true) : 'PostgresFactsGroup');
      if ((query.having?.length ?? 0) > 0) {
        bindings = bindings.filter((binding) => matchesBindingFilters(binding, query.having ?? []));
        metrics.filtersApplied += query.having?.length ?? 0;
        metrics.plan.push(`PostgresFactsHaving(${(query.having ?? []).map(describeFilter).join(',')})`);
      }
    } else if (aggregates.length > 0) {
      const { binding, firstCount } = aggregateBindings(bindings, aggregates);
      const having = query.having ?? [];
      metrics.joinedRows = bindings.length;
      metrics.plan.push(aggregatePlan(aggregates, false));
      if (having.length > 0 && !matchesBindingFilters(binding, having)) {
        metrics.filtersApplied += having.length;
        metrics.plan.push(`PostgresFactsHaving(${having.map(describeFilter).join(',')})`);
        metrics.returnedRows = 0;
        metrics.durationMs = Date.now() - start;
        return {
          bindings: [],
          count: firstCount,
          metrics,
        };
      }
      if (having.length > 0) {
        metrics.filtersApplied += having.length;
        metrics.plan.push(`PostgresFactsHaving(${having.map(describeFilter).join(',')})`);
      }
      metrics.returnedRows = 1;
      metrics.durationMs = Date.now() - start;
      bindings = [binding];
      aggregateCount = firstCount;
    }

    bindings = this.applyFactsValues(bindings, query.trailingValues, metrics, 'Trailing');
    if (query.resultBinds?.length) {
      bindings = this.applyFactsBinds(bindings, query.resultBinds);
      metrics.plan.push(`PostgresFactsResultBind(${query.resultBinds.map(describeBind).join(',')})`);
    }
    const joinedRows = metrics.joinedRows > 0 ? metrics.joinedRows : bindings.length;

    if ((query.orderBy?.length ?? 0) > 0) {
      const rdfTermOrder = queryHasPropertyPath(query);
      bindings = [...bindings].sort((left, right) => compareBindings(left, right, query.orderBy ?? [], rdfTermOrder));
      metrics.plan.push(`PostgresFactsSort(${describeQueryOrder(query.orderBy ?? [])})`);
    }

    let projected = query.select !== undefined
      ? bindings.map((binding) => projectBinding(binding, query.select ?? []))
      : bindings;

    if (query.distinct) {
      projected = distinctBindings(projected);
      metrics.plan.push('PostgresFactsDistinct');
    }

    if (query.offset !== undefined || query.limit !== undefined) {
      projected = paginateBindings(projected, query);
      metrics.plan.push('PostgresFactsLimit');
    }

    metrics.joinedRows = joinedRows;
    metrics.returnedRows = projected.length;
    metrics.durationMs = Date.now() - start;
    return {
      bindings: projected,
      ...(aggregateCount === undefined ? {} : { count: aggregateCount }),
      metrics,
    };
  }

  private async readQueryResultCache(
    template: PgQueryTemplateResolution,
    factsDataVersion: number,
  ): Promise<RdfQueryResult | undefined> {
    const start = Date.now();
    const rows = await this.requireExecutor().query<PgQueryResultCacheRow>(`
      SELECT result_json, row_count, query_shape
      FROM ${RDF_QUERY_RESULT_CACHE_TABLE}
      WHERE cache_key = $1
        AND scope_hash = $2
        AND facts_data_version = $3
    `, [template.cacheKey, template.cacheScope.hash, factsDataVersion]);
    const row = rows[0];
    if (!row) {
      return undefined;
    }
    if (row.query_shape !== template.queryShape) {
      await this.requireExecutor().exec(`
        DELETE FROM ${RDF_QUERY_RESULT_CACHE_TABLE}
        WHERE cache_key = $1
          AND scope_hash = $2
          AND facts_data_version = $3
      `, [template.cacheKey, template.cacheScope.hash, factsDataVersion]);
      return undefined;
    }

    try {
      const payload = JSON.parse(row.result_json) as SerializedRdfQueryResult;
      const bindings = deserializeQueryResultBindings(payload.bindings);
      await this.requireExecutor().exec(`
        UPDATE ${RDF_QUERY_RESULT_CACHE_TABLE}
        SET hit_count = hit_count + 1,
            last_hit_at = NOW()
        WHERE cache_key = $1
          AND scope_hash = $2
          AND facts_data_version = $3
      `, [template.cacheKey, template.cacheScope.hash, factsDataVersion]);
      return {
        bindings,
        ...(payload.count !== undefined ? { count: payload.count } : {}),
        metrics: this.localMetrics(start, 0, Number(row.row_count ?? bindings.length) || bindings.length, bindings.length, [
          'pg-query-result-cache',
          ...(payload.sourceIndexChoices ?? []),
        ], [
          'PostgresResultCacheHit',
          ...(payload.sourcePlan ?? []),
          `PostgresResultCacheVersion(${factsDataVersion})`,
        ]),
      };
    } catch {
      await this.requireExecutor().exec(`
        DELETE FROM ${RDF_QUERY_RESULT_CACHE_TABLE}
        WHERE cache_key = $1
          AND scope_hash = $2
          AND facts_data_version = $3
      `, [template.cacheKey, template.cacheScope.hash, factsDataVersion]);
      return undefined;
    }
  }

  private async readMaterializedResultCache(
    materialized: PgMaterializedResultResolution,
    template: PgQueryTemplateResolution,
    factsDataVersion: number,
  ): Promise<RdfQueryResult | undefined> {
    const start = Date.now();
    const rows = await this.requireExecutor().query<PgMaterializedResultCacheRow>(`
      SELECT result_json, row_count, query_shape, template_key
      FROM ${RDF_MATERIALIZED_RESULT_CACHE_TABLE}
      WHERE cache_key = $1
        AND scope_hash = $2
        AND facts_data_version = $3
    `, [materialized.cacheKey, template.cacheScope.hash, factsDataVersion]);
    const row = rows[0];
    if (!row) {
      return undefined;
    }
    const cachedTemplateKey = row.template_key ?? 'legacy';
    if (
      row.query_shape !== template.queryShape
      || (cachedTemplateKey !== 'legacy' && cachedTemplateKey !== template.templateKey)
    ) {
      await this.requireExecutor().exec(`
        DELETE FROM ${RDF_MATERIALIZED_RESULT_CACHE_TABLE}
        WHERE cache_key = $1
          AND scope_hash = $2
          AND facts_data_version = $3
      `, [materialized.cacheKey, template.cacheScope.hash, factsDataVersion]);
      return undefined;
    }

    try {
      const payload = JSON.parse(row.result_json) as SerializedRdfQueryResult;
      const bindings = deserializeQueryResultBindings(payload.bindings);
      await this.requireExecutor().exec(`
        UPDATE ${RDF_MATERIALIZED_RESULT_CACHE_TABLE}
        SET hit_count = hit_count + 1,
            last_hit_at = NOW()
        WHERE cache_key = $1
          AND scope_hash = $2
          AND facts_data_version = $3
      `, [materialized.cacheKey, template.cacheScope.hash, factsDataVersion]);
      return {
        bindings,
        ...(payload.count !== undefined ? { count: payload.count } : {}),
        metrics: this.localMetrics(start, 0, Number(row.row_count ?? bindings.length) || bindings.length, bindings.length, [
          'pg-materialized-result-cache',
          ...(payload.sourceIndexChoices ?? []),
        ], [
          'PostgresMaterializedResultHit',
          materializedResultTemplatePlanMarker(template),
          ...(payload.sourcePlan ?? []),
          `PostgresMaterializedResultVersion(${factsDataVersion})`,
        ]),
      };
    } catch {
      await this.requireExecutor().exec(`
        DELETE FROM ${RDF_MATERIALIZED_RESULT_CACHE_TABLE}
        WHERE cache_key = $1
          AND scope_hash = $2
          AND facts_data_version = $3
      `, [materialized.cacheKey, template.cacheScope.hash, factsDataVersion]);
      return undefined;
    }
  }

  private resolveQueryTemplate(query: RdfQuery): PgQueryTemplateResolution {
    const queryShape = stableRdfQueryShape(query);
    const cacheScope = resolveRdfQueryCacheScope(query.cache?.scope);
    const cacheKey = queryResultCacheKey(queryShape);
    const maxEntries = this.queryTemplateCacheMaxEntries();
    const ttlMs = this.queryTemplateCacheTtlMs();
    if (maxEntries <= 0) {
      return {
        queryShape,
        cacheScope,
        cacheKey,
        templateKey: 'disabled',
        planMarker: 'PostgresQueryTemplateCacheBypass',
        explain: {
          status: 'bypass',
          maxEntries,
          ttlMs,
        },
      };
    }

    const templateShape = stableRdfQueryTemplateShape(query);
    const templateKey = queryTemplateCacheKey(templateShape);
    const now = Date.now();
    this.pruneQueryTemplateCache(now, ttlMs);
    const existing = this.queryTemplateCache.get(templateKey);
    if (existing) {
      this.queryTemplateCache.delete(templateKey);
      existing.hitCount += 1;
      existing.lastHitAtMs = now;
      this.queryTemplateCache.set(templateKey, existing);
      this.queryTemplateCacheHits += 1;
      return {
        queryShape,
        cacheScope,
        cacheKey,
        templateKey,
        planMarker: `PostgresQueryTemplateCacheHit(${shortCacheKey(templateKey)})`,
        explain: {
          status: 'hit',
          key: templateKey,
          maxEntries,
          ttlMs,
        },
      };
    }

    this.queryTemplateCacheMisses += 1;
    this.queryTemplateCache.set(templateKey, {
      templateKey,
      templateShape,
      compiledSqlTemplates: new Map(),
      hitCount: 0,
      createdAtMs: now,
      lastHitAtMs: now,
    });
    while (this.queryTemplateCache.size > maxEntries) {
      const firstKey = this.queryTemplateCache.keys().next().value;
      if (!firstKey) {
        break;
      }
      this.deleteQueryTemplateCacheEntry(firstKey);
      this.queryTemplateCacheEvictions += 1;
      this.recordDerivedCacheEviction('templateMaxEntries');
    }
    this.pruneQueryTemplateCacheByteBudget();
    return {
      queryShape,
      cacheScope,
      cacheKey,
      templateKey,
      planMarker: `PostgresQueryTemplateCacheMiss(${shortCacheKey(templateKey)})`,
      explain: {
        status: 'miss',
        key: templateKey,
        maxEntries,
        ttlMs,
      },
    };
  }

  private recordCompiledSqlTemplate(
    template: PgQueryTemplateResolution | undefined,
    physicalShape: string,
  ): string[] {
    if (!template || template.templateKey === 'disabled') {
      return ['PostgresCompiledSqlTemplateBypass'];
    }
    const entry = this.queryTemplateCache.get(template.templateKey);
    if (!entry) {
      return [`PostgresCompiledSqlTemplateBypass(${shortCacheKey(template.templateKey)})`];
    }

    const shapeKey = queryTemplateCacheKey(physicalShape);
    const now = Date.now();
    const existing = entry.compiledSqlTemplates.get(shapeKey);
    if (existing) {
      entry.compiledSqlTemplates.delete(shapeKey);
      existing.hitCount += 1;
      existing.lastHitAtMs = now;
      entry.compiledSqlTemplates.set(shapeKey, existing);
      this.compiledSqlTemplateCacheHits += 1;
      return [`PostgresCompiledSqlTemplateHit(${shortCacheKey(template.templateKey)}:${shortCacheKey(shapeKey)})`];
    }

    this.compiledSqlTemplateCacheMisses += 1;
    entry.compiledSqlTemplates.set(shapeKey, {
      shapeKey,
      physicalShape,
      hitCount: 0,
      createdAtMs: now,
      lastHitAtMs: now,
    });
    while (entry.compiledSqlTemplates.size > MAX_COMPILED_SQL_TEMPLATES_PER_QUERY_TEMPLATE) {
      const firstKey = entry.compiledSqlTemplates.keys().next().value;
      if (!firstKey) {
        break;
      }
      entry.compiledSqlTemplates.delete(firstKey);
      this.compiledSqlTemplateCacheEvictions += 1;
    }
    this.pruneQueryTemplateCacheByteBudget();
    return [`PostgresCompiledSqlTemplateMiss(${shortCacheKey(template.templateKey)}:${shortCacheKey(shapeKey)})`];
  }

  private resolveMaterializedResult(query: RdfQuery): PgMaterializedResultResolution | undefined {
    const configured = query.cache?.materialized;
    if (!configured) {
      return undefined;
    }
    const normalized = normalizeMaterializedResultConfig(configured);
    if (normalized.key.trim().length === 0) {
      throw new Error('RdfQuery cache.materialized.key must not be empty');
    }
    const shape = JSON.stringify(normalizeQueryCacheValue(normalized));
    const cacheKey = materializedResultCacheKey(shape);
    return {
      shape,
      cacheKey,
      planMarker: `PostgresMaterializedResultKey(${shortCacheKey(cacheKey)})`,
    };
  }

  private async writeQueryResultCache(
    cacheKey: string,
    factsDataVersion: number,
    queryShape: string,
    cacheScope: PgResolvedQueryCacheScope,
    result: RdfQueryResult,
  ): Promise<string[]> {
    const resultJson = serializeQueryResult(result);
    await this.requireExecutor().exec(`
      INSERT INTO ${RDF_QUERY_RESULT_CACHE_TABLE} (
        cache_key,
        facts_data_version,
        query_shape,
        scope_hash,
        scope_shape,
        scope_principal,
        scope_base_path,
        scope_mode,
        scope_authorization_model,
        scope_permission_version,
        scope_allowed_graph_urls,
        scope_denied_graph_urls,
        scope_denied_graph_prefixes,
        result_json,
        row_count,
        created_at
      )
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, NOW())
      ON CONFLICT (cache_key, scope_hash, facts_data_version) DO UPDATE
      SET query_shape = EXCLUDED.query_shape,
          scope_shape = EXCLUDED.scope_shape,
          scope_principal = EXCLUDED.scope_principal,
          scope_base_path = EXCLUDED.scope_base_path,
          scope_mode = EXCLUDED.scope_mode,
          scope_authorization_model = EXCLUDED.scope_authorization_model,
          scope_permission_version = EXCLUDED.scope_permission_version,
          scope_allowed_graph_urls = EXCLUDED.scope_allowed_graph_urls,
          scope_denied_graph_urls = EXCLUDED.scope_denied_graph_urls,
          scope_denied_graph_prefixes = EXCLUDED.scope_denied_graph_prefixes,
          result_json = EXCLUDED.result_json,
          row_count = EXCLUDED.row_count,
          created_at = NOW()
    `, [
      cacheKey,
      factsDataVersion,
      queryShape,
      cacheScope.hash,
      cacheScope.shape,
      cacheScope.principal,
      cacheScope.basePath,
      cacheScope.mode,
      cacheScope.authorizationModel,
      cacheScope.permissionVersion,
      cacheScope.allowedGraphUrls,
      cacheScope.deniedGraphUrls,
      cacheScope.deniedGraphPrefixes,
      resultJson,
      result.bindings.length,
    ]);
    return ['PostgresResultCacheStore'];
  }

  private async writeMaterializedResultCache(
    materialized: PgMaterializedResultResolution,
    template: PgQueryTemplateResolution,
    factsDataVersion: number,
    result: RdfQueryResult,
  ): Promise<string[]> {
    const resultJson = serializeQueryResult(result);
    await this.requireExecutor().exec(`
      INSERT INTO ${RDF_MATERIALIZED_RESULT_CACHE_TABLE} (
        cache_key,
        facts_data_version,
        materialized_shape,
        template_key,
        query_shape,
        scope_hash,
        scope_shape,
        scope_principal,
        scope_base_path,
        scope_mode,
        scope_authorization_model,
        scope_permission_version,
        scope_allowed_graph_urls,
        scope_denied_graph_urls,
        scope_denied_graph_prefixes,
        result_json,
        row_count,
        created_at
      )
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, NOW())
      ON CONFLICT (cache_key, scope_hash, facts_data_version) DO UPDATE
      SET materialized_shape = EXCLUDED.materialized_shape,
          template_key = EXCLUDED.template_key,
          query_shape = EXCLUDED.query_shape,
          scope_shape = EXCLUDED.scope_shape,
          scope_principal = EXCLUDED.scope_principal,
          scope_base_path = EXCLUDED.scope_base_path,
          scope_mode = EXCLUDED.scope_mode,
          scope_authorization_model = EXCLUDED.scope_authorization_model,
          scope_permission_version = EXCLUDED.scope_permission_version,
          scope_allowed_graph_urls = EXCLUDED.scope_allowed_graph_urls,
          scope_denied_graph_urls = EXCLUDED.scope_denied_graph_urls,
          scope_denied_graph_prefixes = EXCLUDED.scope_denied_graph_prefixes,
          result_json = EXCLUDED.result_json,
          row_count = EXCLUDED.row_count,
          created_at = NOW()
    `, [
      materialized.cacheKey,
      factsDataVersion,
      materialized.shape,
      template.templateKey,
      template.queryShape,
      template.cacheScope.hash,
      template.cacheScope.shape,
      template.cacheScope.principal,
      template.cacheScope.basePath,
      template.cacheScope.mode,
      template.cacheScope.authorizationModel,
      template.cacheScope.permissionVersion,
      template.cacheScope.allowedGraphUrls,
      template.cacheScope.deniedGraphUrls,
      template.cacheScope.deniedGraphPrefixes,
      resultJson,
      result.bindings.length,
    ]);
    return [
      'PostgresMaterializedResultStore',
      materializedResultTemplatePlanMarker(template),
    ];
  }

  private async pruneQueryResultCache(factsDataVersion: number, ttlMs = this.queryResultCacheTtlMs()): Promise<void> {
    const executor = this.requireExecutor();
    this.recordDerivedCacheEviction('factsVersion', await this.deleteRowsAndCount(executor, `
      DELETE FROM ${RDF_QUERY_RESULT_CACHE_TABLE}
      WHERE facts_data_version < $1
    `, [factsDataVersion]));

    if (ttlMs > 0) {
      this.recordDerivedCacheEviction('ttl', await this.deleteRowsAndCount(executor, `
        DELETE FROM ${RDF_QUERY_RESULT_CACHE_TABLE}
        WHERE created_at < $1::timestamptz
      `, [new Date(Date.now() - ttlMs).toISOString()]));
    }

    const maxEntries = this.queryResultCacheMaxEntries();
    const rows = await executor.query<{ cache_key: string; scope_hash: string; facts_data_version: number }>(`
      SELECT cache_key, scope_hash, facts_data_version
      FROM ${RDF_QUERY_RESULT_CACHE_TABLE}
      WHERE facts_data_version = $1
      ORDER BY COALESCE(last_hit_at, created_at) DESC, created_at DESC, cache_key DESC, scope_hash DESC
    `, [factsDataVersion]);
    for (const row of rows.slice(maxEntries)) {
      this.recordDerivedCacheEviction('maxEntries', await this.deleteRowsAndCount(executor, `
        DELETE FROM ${RDF_QUERY_RESULT_CACHE_TABLE}
        WHERE cache_key = $1
          AND scope_hash = $2
          AND facts_data_version = $3
      `, [row.cache_key, row.scope_hash, row.facts_data_version]));
    }
    await this.pruneQueryResultCachePayloadBytes(executor, factsDataVersion);
    await this.pruneDerivedCacheScopeBudgets(executor, factsDataVersion);
    await this.pruneDerivedCacheBudget(executor, factsDataVersion);
  }

  private async pruneMaterializedResultCache(
    factsDataVersion: number,
    ttlMs = this.materializedResultCacheTtlMs(),
  ): Promise<void> {
    const executor = this.requireExecutor();
    this.recordDerivedCacheEviction('factsVersion', await this.deleteRowsAndCount(executor, `
      DELETE FROM ${RDF_MATERIALIZED_RESULT_CACHE_TABLE}
      WHERE facts_data_version < $1
    `, [factsDataVersion]));

    if (ttlMs > 0) {
      this.recordDerivedCacheEviction('ttl', await this.deleteRowsAndCount(executor, `
        DELETE FROM ${RDF_MATERIALIZED_RESULT_CACHE_TABLE}
        WHERE created_at < $1::timestamptz
      `, [new Date(Date.now() - ttlMs).toISOString()]));
    }

    const maxEntries = this.materializedResultCacheMaxEntries();
    const rows = await executor.query<{ cache_key: string; scope_hash: string; facts_data_version: number }>(`
      SELECT cache_key, scope_hash, facts_data_version
      FROM ${RDF_MATERIALIZED_RESULT_CACHE_TABLE}
      WHERE facts_data_version = $1
      ORDER BY COALESCE(last_hit_at, created_at) DESC, created_at DESC, cache_key DESC, scope_hash DESC
    `, [factsDataVersion]);
    for (const row of rows.slice(maxEntries)) {
      this.recordDerivedCacheEviction('maxEntries', await this.deleteRowsAndCount(executor, `
        DELETE FROM ${RDF_MATERIALIZED_RESULT_CACHE_TABLE}
        WHERE cache_key = $1
          AND scope_hash = $2
          AND facts_data_version = $3
      `, [row.cache_key, row.scope_hash, row.facts_data_version]));
    }
    await this.pruneMaterializedResultCachePayloadBytes(executor, factsDataVersion);
    await this.pruneDerivedCacheScopeBudgets(executor, factsDataVersion);
    await this.pruneDerivedCacheBudget(executor, factsDataVersion);
  }

  private async pruneQueryResultCachePayloadBytes(executor: AsyncSqlExecutor, factsDataVersion: number): Promise<void> {
    const maxBytes = this.queryResultCacheMaxBytes();
    if (maxBytes <= 0) {
      return;
    }
    const rows = await executor.query<{ cache_key: string; scope_hash: string; facts_data_version: number }>(`
      SELECT cache_key, scope_hash, facts_data_version
      FROM (
        SELECT
          cache_key,
          scope_hash,
          facts_data_version,
          SUM(OCTET_LENGTH(result_json)) OVER (
            ORDER BY COALESCE(last_hit_at, created_at) DESC, created_at DESC, cache_key DESC, scope_hash DESC
          ) AS retained_bytes
        FROM ${RDF_QUERY_RESULT_CACHE_TABLE}
        WHERE facts_data_version = $1
      ) retained
      WHERE retained_bytes > $2
    `, [factsDataVersion, maxBytes]);
    for (const row of rows) {
      this.recordDerivedCacheEviction('payloadBytes', await this.deleteRowsAndCount(executor, `
        DELETE FROM ${RDF_QUERY_RESULT_CACHE_TABLE}
        WHERE cache_key = $1
          AND scope_hash = $2
          AND facts_data_version = $3
      `, [row.cache_key, row.scope_hash, row.facts_data_version]));
    }
  }

  private async pruneMaterializedResultCachePayloadBytes(executor: AsyncSqlExecutor, factsDataVersion: number): Promise<void> {
    const maxBytes = this.materializedResultCacheMaxBytes();
    if (maxBytes <= 0) {
      return;
    }
    const rows = await executor.query<{ cache_key: string; scope_hash: string; facts_data_version: number }>(`
      SELECT cache_key, scope_hash, facts_data_version
      FROM (
        SELECT
          cache_key,
          scope_hash,
          facts_data_version,
          SUM(OCTET_LENGTH(result_json)) OVER (
            ORDER BY COALESCE(last_hit_at, created_at) DESC, created_at DESC, cache_key DESC, scope_hash DESC
          ) AS retained_bytes
        FROM ${RDF_MATERIALIZED_RESULT_CACHE_TABLE}
        WHERE facts_data_version = $1
      ) retained
      WHERE retained_bytes > $2
    `, [factsDataVersion, maxBytes]);
    for (const row of rows) {
      this.recordDerivedCacheEviction('payloadBytes', await this.deleteRowsAndCount(executor, `
        DELETE FROM ${RDF_MATERIALIZED_RESULT_CACHE_TABLE}
        WHERE cache_key = $1
          AND scope_hash = $2
          AND facts_data_version = $3
      `, [row.cache_key, row.scope_hash, row.facts_data_version]));
    }
  }

  private async pruneDerivedCacheBudget(executor: AsyncSqlExecutor, factsDataVersion: number): Promise<void> {
    const maxBytes = this.derivedCacheMaxBytes();
    if (maxBytes <= 0) {
      return;
    }
    this.pruneQueryTemplateCache();
    const candidates = [
      ...await this.derivedCacheRowCandidates(executor, factsDataVersion),
      ...this.queryTemplateCacheCandidates(),
    ].filter((candidate) => candidate.bytes > 0);
    candidates.sort(compareDerivedCacheCandidates);

    let retainedBytes = 0;
    for (const candidate of candidates) {
      if (retainedBytes + candidate.bytes <= maxBytes) {
        retainedBytes += candidate.bytes;
        continue;
      }
      this.recordDerivedCacheEviction('totalBytes', await this.deleteDerivedCacheCandidate(executor, candidate));
    }
  }

  private async pruneDerivedCacheScopeBudgets(executor: AsyncSqlExecutor, factsDataVersion: number): Promise<void> {
    const maxBytes = this.derivedCacheScopeMaxBytes();
    if (maxBytes <= 0) {
      return;
    }
    const retainedBytesByScope = new Map<string, number>();
    const candidates = (await this.derivedCacheRowCandidates(executor, factsDataVersion))
      .filter((candidate) => candidate.bytes > 0 && candidate.scopeHash);
    candidates.sort(compareDerivedCacheCandidates);

    for (const candidate of candidates) {
      const scopeHash = candidate.scopeHash!;
      const retainedBytes = retainedBytesByScope.get(scopeHash) ?? 0;
      if (retainedBytes + candidate.bytes <= maxBytes) {
        retainedBytesByScope.set(scopeHash, retainedBytes + candidate.bytes);
        continue;
      }
      this.recordDerivedCacheEviction('scopeBytes', await this.deleteDerivedCacheCandidate(executor, candidate));
    }
  }

  private async derivedCacheRowCandidates(
    executor: AsyncSqlExecutor,
    factsDataVersion: number,
  ): Promise<PgDerivedCacheCandidate[]> {
    const rows = await executor.query<{
      kind: PgDerivedCacheCandidateKind;
      cache_key: string;
      scope_hash: string | null;
      facts_data_version: number | string;
      bytes: number | string;
      created_at_ms: number | string | null;
      last_used_at_ms: number | string | null;
    }>(`
      SELECT
        'query-result' AS kind,
        cache_key,
        scope_hash,
        facts_data_version,
        OCTET_LENGTH(result_json) AS bytes,
        EXTRACT(EPOCH FROM created_at) * 1000 AS created_at_ms,
        EXTRACT(EPOCH FROM COALESCE(last_hit_at, created_at)) * 1000 AS last_used_at_ms
      FROM ${RDF_QUERY_RESULT_CACHE_TABLE}
      WHERE facts_data_version = $1
      UNION ALL
      SELECT
        'materialized-result' AS kind,
        cache_key,
        scope_hash,
        facts_data_version,
        OCTET_LENGTH(result_json) AS bytes,
        EXTRACT(EPOCH FROM created_at) * 1000 AS created_at_ms,
        EXTRACT(EPOCH FROM COALESCE(last_hit_at, created_at)) * 1000 AS last_used_at_ms
      FROM ${RDF_MATERIALIZED_RESULT_CACHE_TABLE}
      WHERE facts_data_version = $1
    `, [factsDataVersion]);
    return rows.map((row) => ({
      kind: row.kind,
      cacheKey: row.cache_key,
      ...(row.scope_hash ? { scopeHash: row.scope_hash } : {}),
      factsDataVersion: Number(row.facts_data_version),
      bytes: Number(row.bytes ?? 0) || 0,
      createdAtMs: Number(row.created_at_ms ?? 0) || 0,
      lastUsedAtMs: Number(row.last_used_at_ms ?? row.created_at_ms ?? 0) || 0,
    }));
  }

  private queryTemplateCacheCandidates(): PgDerivedCacheCandidate[] {
    return [...this.queryTemplateCache.values()].map((entry) => ({
      kind: 'query-template',
      cacheKey: entry.templateKey,
      bytes: this.queryTemplateCacheEntryBytes(entry),
      createdAtMs: entry.createdAtMs,
      lastUsedAtMs: entry.lastHitAtMs,
    }));
  }

  private async deleteDerivedCacheCandidate(
    executor: AsyncSqlExecutor,
    candidate: PgDerivedCacheCandidate,
  ): Promise<number> {
    if (candidate.kind === 'query-template') {
      if (this.deleteQueryTemplateCacheEntry(candidate.cacheKey)) {
        this.queryTemplateCacheEvictions += 1;
        return 1;
      }
      return 0;
    }
    if (candidate.kind === 'query-result') {
      return this.deleteRowsAndCount(executor, `
        DELETE FROM ${RDF_QUERY_RESULT_CACHE_TABLE}
        WHERE cache_key = $1
          AND scope_hash = $2
          AND facts_data_version = $3
      `, [candidate.cacheKey, candidate.scopeHash ?? '', candidate.factsDataVersion ?? 0]);
    }
    return this.deleteRowsAndCount(executor, `
      DELETE FROM ${RDF_MATERIALIZED_RESULT_CACHE_TABLE}
      WHERE cache_key = $1
        AND scope_hash = $2
        AND facts_data_version = $3
    `, [candidate.cacheKey, candidate.scopeHash ?? '', candidate.factsDataVersion ?? 0]);
  }

  private async deleteRowsAndCount(
    executor: AsyncSqlExecutor,
    deleteSql: string,
    params: unknown[],
  ): Promise<number> {
    const rows = await executor.query<{ count: number | string }>(`
      WITH deleted AS (
        ${deleteSql}
        RETURNING 1
      )
      SELECT COUNT(*) AS count FROM deleted
    `, params);
    return Number(rows[0]?.count ?? 0) || 0;
  }

  private isQueryResultCacheEnabled(query?: RdfQuery): boolean {
    return this.pgOptions.queryResultCacheEnabled !== false
      && query?.cache?.mode !== 'bypass'
      && this.queryResultCacheMaxEntries() > 0;
  }

  private isMaterializedResultCacheEnabled(query?: RdfQuery): boolean {
    return this.pgOptions.materializedResultCacheEnabled !== false
      && Boolean(query?.cache?.materialized)
      && query?.cache?.mode !== 'bypass'
      && this.materializedResultCacheMaxEntries() > 0;
  }

  private queryResultCacheMaxEntries(): number {
    const configured = this.pgOptions.queryResultCacheMaxEntries ?? DEFAULT_QUERY_RESULT_CACHE_MAX_ENTRIES;
    return Number.isFinite(configured) ? Math.max(0, Math.floor(configured)) : DEFAULT_QUERY_RESULT_CACHE_MAX_ENTRIES;
  }

  private materializedResultCacheMaxEntries(): number {
    const configured = this.pgOptions.materializedResultCacheMaxEntries ?? DEFAULT_MATERIALIZED_RESULT_CACHE_MAX_ENTRIES;
    return Number.isFinite(configured) ? Math.max(0, Math.floor(configured)) : DEFAULT_MATERIALIZED_RESULT_CACHE_MAX_ENTRIES;
  }

  private queryResultCacheTtlMs(query?: RdfQuery): number {
    const configured = query?.cache?.ttlMs ?? this.pgOptions.queryResultCacheTtlMs ?? DEFAULT_QUERY_RESULT_CACHE_TTL_MS;
    return Number.isFinite(configured) ? Math.max(0, Math.floor(configured)) : DEFAULT_QUERY_RESULT_CACHE_TTL_MS;
  }

  private queryResultCacheMaxBytes(): number {
    const configured = this.pgOptions.queryResultCacheMaxBytes ?? DEFAULT_QUERY_RESULT_CACHE_MAX_BYTES;
    return Number.isFinite(configured) ? Math.max(0, Math.floor(configured)) : DEFAULT_QUERY_RESULT_CACHE_MAX_BYTES;
  }

  private materializedResultCacheTtlMs(query?: RdfQuery): number {
    const configured = materializedResultConfigTtlMs(query?.cache?.materialized)
      ?? query?.cache?.ttlMs
      ?? this.pgOptions.materializedResultCacheTtlMs
      ?? DEFAULT_MATERIALIZED_RESULT_CACHE_TTL_MS;
    return Number.isFinite(configured) ? Math.max(0, Math.floor(configured)) : DEFAULT_MATERIALIZED_RESULT_CACHE_TTL_MS;
  }

  private materializedResultCacheMaxBytes(): number {
    const configured = this.pgOptions.materializedResultCacheMaxBytes ?? DEFAULT_MATERIALIZED_RESULT_CACHE_MAX_BYTES;
    return Number.isFinite(configured) ? Math.max(0, Math.floor(configured)) : DEFAULT_MATERIALIZED_RESULT_CACHE_MAX_BYTES;
  }

  private derivedCacheMaxBytes(): number {
    const configured = this.pgOptions.derivedCacheMaxBytes ?? DEFAULT_DERIVED_CACHE_MAX_BYTES;
    return Number.isFinite(configured) ? Math.max(0, Math.floor(configured)) : DEFAULT_DERIVED_CACHE_MAX_BYTES;
  }

  private derivedCacheScopeMaxBytes(): number {
    const configured = this.pgOptions.derivedCacheScopeMaxBytes ?? DEFAULT_DERIVED_CACHE_SCOPE_MAX_BYTES;
    return Number.isFinite(configured) ? Math.max(0, Math.floor(configured)) : DEFAULT_DERIVED_CACHE_SCOPE_MAX_BYTES;
  }

  private queryTemplateCacheMaxEntries(): number {
    const configured = this.pgOptions.queryTemplateCacheMaxEntries ?? DEFAULT_QUERY_TEMPLATE_CACHE_MAX_ENTRIES;
    return Number.isFinite(configured) ? Math.max(0, Math.floor(configured)) : DEFAULT_QUERY_TEMPLATE_CACHE_MAX_ENTRIES;
  }

  private queryTemplateCacheTtlMs(): number {
    const configured = this.pgOptions.queryTemplateCacheTtlMs ?? DEFAULT_QUERY_TEMPLATE_CACHE_TTL_MS;
    return Number.isFinite(configured) ? Math.max(0, Math.floor(configured)) : DEFAULT_QUERY_TEMPLATE_CACHE_TTL_MS;
  }

  private pruneQueryTemplateCache(now = Date.now(), ttlMs = this.queryTemplateCacheTtlMs()): void {
    if (ttlMs <= 0 || this.queryTemplateCache.size === 0) {
      return;
    }
    const expiresBefore = now - ttlMs;
    for (const [key, entry] of this.queryTemplateCache) {
      if (entry.lastHitAtMs < expiresBefore) {
        this.deleteQueryTemplateCacheEntry(key);
        this.queryTemplateCacheEvictions += 1;
        this.recordDerivedCacheEviction('templateTtl');
      }
    }
  }

  private pruneQueryTemplateCacheByteBudget(maxBytes = this.derivedCacheMaxBytes()): void {
    if (maxBytes <= 0 || this.queryTemplateCache.size === 0) {
      return;
    }
    const candidates = this.queryTemplateCacheCandidates().filter((candidate) => candidate.bytes > 0);
    candidates.sort(compareDerivedCacheCandidates);
    let retainedBytes = 0;
    for (const candidate of candidates) {
      if (retainedBytes + candidate.bytes <= maxBytes) {
        retainedBytes += candidate.bytes;
        continue;
      }
      if (this.deleteQueryTemplateCacheEntry(candidate.cacheKey)) {
        this.queryTemplateCacheEvictions += 1;
        this.recordDerivedCacheEviction('templateBytes');
      }
    }
  }

  private queryTemplateCacheStats(): RdfQueryTemplateCacheStats {
    this.pruneQueryTemplateCache();
    this.pruneQueryTemplateCacheByteBudget();
    return {
      entryCount: this.queryTemplateCache.size,
      maxEntries: this.queryTemplateCacheMaxEntries(),
      ttlMs: this.queryTemplateCacheTtlMs(),
      hitCount: this.queryTemplateCacheHits,
      missCount: this.queryTemplateCacheMisses,
      evictionCount: this.queryTemplateCacheEvictions,
      compiledSqlEntryCount: this.compiledSqlTemplateCacheEntryCount(),
      compiledSqlHitCount: this.compiledSqlTemplateCacheHits,
      compiledSqlMissCount: this.compiledSqlTemplateCacheMisses,
      compiledSqlEvictionCount: this.compiledSqlTemplateCacheEvictions,
      totalBytes: this.queryTemplateCacheMemoryBytes(),
    };
  }

  private queryTemplateCacheMemoryBytes(): number {
    let totalBytes = 0;
    for (const entry of this.queryTemplateCache.values()) {
      totalBytes += this.queryTemplateCacheEntryBytes(entry);
    }
    return totalBytes;
  }

  private queryTemplateCacheEntryBytes(entry: PgQueryTemplateCacheEntry): number {
    let total = Buffer.byteLength(entry.templateKey, 'utf8')
      + Buffer.byteLength(entry.templateShape, 'utf8')
      + 24;
    for (const compiled of entry.compiledSqlTemplates.values()) {
      total += Buffer.byteLength(compiled.shapeKey, 'utf8')
        + Buffer.byteLength(compiled.physicalShape, 'utf8')
        + 24;
    }
    return total;
  }

  private compiledSqlTemplateCacheEntryCount(): number {
    let count = 0;
    for (const entry of this.queryTemplateCache.values()) {
      count += entry.compiledSqlTemplates.size;
    }
    return count;
  }

  private deleteQueryTemplateCacheEntry(templateKey: string): boolean {
    const entry = this.queryTemplateCache.get(templateKey);
    if (!entry) {
      return false;
    }
    this.queryTemplateCache.delete(templateKey);
    this.compiledSqlTemplateCacheEvictions += entry.compiledSqlTemplates.size;
    return true;
  }

  private async probePgAcceleration(): Promise<RdfPgAccelerationStats> {
    const profile = this.pgOptions.rdfAccelerationProfile ?? 'baseline';
    const requiredCapabilities = this.requiredPgAccelerationCapabilities(profile);
    if (profile === 'baseline') {
      return this.disabledPgAccelerationStats();
    }

    const engineSqlCapabilities = this.engineSqlPgAccelerationCapabilities(profile);
    const providerProbe = await this.probeXpodRdfAccelerationProvider();
    const providerCapabilities = providerProbe?.capabilities ?? [];
    const capabilities = uniqueStrings([
      ...engineSqlCapabilities,
      ...providerCapabilities,
    ]).sort();
    const capabilityProviders = this.pgAccelerationCapabilityProviders(engineSqlCapabilities, providerProbe);
    const missingCapabilities = requiredCapabilities.filter((capability) => !capabilities.includes(capability));
    if (missingCapabilities.length > 0) {
      return {
        profile,
        requested: true,
        available: true,
        enabled: false,
        provider: providerProbe?.provider ?? 'engine-sql',
        version: providerProbe?.version ?? 'engine-sql',
        capabilities,
        capabilityProviders,
        requiredCapabilities,
        missingCapabilities,
        fallbackReason: 'capability-missing',
        fallbackDetail: `Missing PostgreSQL RDF acceleration capabilities: ${missingCapabilities.join(', ')}`,
      };
    }

    const provider = this.preferredPgAccelerationProvider(profile, providerProbe);
    return {
      profile,
      requested: true,
      available: true,
      enabled: true,
      provider,
      version: providerProbe?.version ?? 'engine-sql',
      capabilities,
      capabilityProviders,
      requiredCapabilities,
      missingCapabilities: [],
      activeOperators: this.activePgAccelerationOperators(capabilities),
    };
  }

  private async probeXpodRdfAccelerationProvider(): Promise<PgAccelerationCapabilityProbe | null> {
    const executor = this.requireExecutor();
    try {
      const probeRows = await executor.query<{
        extension_version: string | null;
        has_version: boolean;
        has_capabilities: boolean;
      }>(`
        WITH function_probe AS (
          SELECT
            to_regprocedure('xpod_rdf.version()') IS NOT NULL AS has_version,
            to_regprocedure('xpod_rdf.capabilities()') IS NOT NULL AS has_capabilities
        ),
        extension_probe AS (
          SELECT extversion AS extension_version
          FROM pg_extension
          WHERE extname = 'xpod_rdf'
        )
        SELECT
          (SELECT extension_version FROM extension_probe) AS extension_version,
          function_probe.has_version,
          function_probe.has_capabilities
        FROM function_probe
      `);
      const functionProbe = probeRows[0];
      if (!functionProbe?.has_version || !functionProbe.has_capabilities) {
        return null;
      }

      const versionRows = await executor.query<{ version: string }>('SELECT xpod_rdf.version() AS version');
      const capabilityRows = await executor.query<{ capabilities: string }>('SELECT xpod_rdf.capabilities() AS capabilities');
      const provider: RdfPgAccelerationProvider = functionProbe.extension_version ? 'extension' : 'sql-abi';
      const rawCapabilities = parsePgAccelerationCapabilities(capabilityRows[0]?.capabilities);
      const capabilities = provider === 'sql-abi'
        ? rawCapabilities.filter((capability) => SQL_ABI_ALLOWED_CAPABILITIES.includes(capability))
        : rawCapabilities;
      return {
        provider,
        version: versionRows[0]?.version ?? functionProbe.extension_version ?? provider,
        capabilities: uniqueStrings(capabilities).sort(),
      };
    } catch {
      return null;
    }
  }

  private disabledPgAccelerationStats(): RdfPgAccelerationStats {
    return {
      profile: this.pgOptions.rdfAccelerationProfile ?? 'baseline',
      requested: false,
      available: false,
      enabled: false,
      capabilities: [],
      requiredCapabilities: [],
      missingCapabilities: [],
      fallbackReason: 'profile-disabled',
    };
  }

  private requiredPgAccelerationCapabilities(profile: RdfPgAccelerationProfile): string[] {
    if (this.pgOptions.rdfAccelerationRequiredCapabilities) {
      return [...this.pgOptions.rdfAccelerationRequiredCapabilities].sort();
    }
    switch (profile) {
      case 'baseline':
        return [];
      case 'pg-result-cache':
        return [...RESULT_CACHE_REQUIRED_CAPABILITIES];
      case 'pg-hot-operators':
        return [...HOT_OPERATOR_REQUIRED_CAPABILITIES];
      default: {
        const exhaustive: never = profile;
        throw new Error(`Unsupported PostgreSQL RDF acceleration profile: ${String(exhaustive)}`);
      }
    }
  }

  private canUsePgAccelerationCapability(capability: string): boolean {
    return this.pgAcceleration?.enabled === true
      && this.effectivePgAccelerationActiveOperators(this.pgAcceleration).includes(capability);
  }

  private activePgAccelerationOperators(capabilities: string[]): string[] {
    const wiredOperators = new Set<string>([
      ...PG_ENGINE_SQL_HOT_OPERATOR_CAPABILITIES,
      ...RESULT_CACHE_REQUIRED_CAPABILITIES,
    ]);
    return capabilities.filter((capability) => wiredOperators.has(capability)).sort();
  }

  private effectivePgAccelerationActiveOperators(acceleration: RdfPgAccelerationStats | null = this.pgAcceleration): string[] {
    return acceleration?.activeOperators ?? [];
  }

  private pgAccelerationCapabilityProviders(
    engineSqlCapabilities: string[],
    providerProbe: PgAccelerationCapabilityProbe | null,
  ): Record<string, RdfPgAccelerationProvider> {
    const providers = new Map<string, RdfPgAccelerationProvider>();
    for (const capability of engineSqlCapabilities) {
      providers.set(capability, 'engine-sql');
    }
    if (providerProbe) {
      for (const capability of providerProbe.capabilities) {
        if (!providers.has(capability)) {
          providers.set(capability, providerProbe.provider);
        }
      }
    }
    return Object.fromEntries([...providers.entries()].sort(([left], [right]) => left.localeCompare(right)));
  }

  private preferredPgAccelerationProvider(
    profile: RdfPgAccelerationProfile,
    providerProbe: PgAccelerationCapabilityProbe | null,
  ): RdfPgAccelerationProvider {
    return 'engine-sql';
  }

  private engineSqlPgAccelerationCapabilities(profile: RdfPgAccelerationProfile): string[] {
    switch (profile) {
      case 'baseline':
        return [];
      case 'pg-result-cache':
        return [...RESULT_CACHE_REQUIRED_CAPABILITIES];
      case 'pg-hot-operators':
        return [...HOT_OPERATOR_REQUIRED_CAPABILITIES];
      default: {
        const exhaustive: never = profile;
        throw new Error(`Unsupported PostgreSQL RDF acceleration profile: ${String(exhaustive)}`);
      }
    }
  }

  private pgAccelerationActiveMarkersForQuery(query: RdfQuery): string[] {
    return this.pgAccelerationCapabilitiesForQuery(query)
      .filter((capability) => this.canUsePgAccelerationCapability(capability))
      .map((capability) => `XpodRdfPgHotOperator(${capability})`);
  }

  private pgAccelerationActiveMarkersForScan(pattern: RdfQueryPattern): string[] {
    return this.pgAccelerationScanCapabilities(pattern)
      .filter((capability) => this.canUsePgAccelerationCapability(capability))
      .map((capability) => `XpodRdfPgHotOperator(${capability})`);
  }

  private withPgAccelerationFallbackPlan(result: RdfQueryResult, query?: RdfQuery): RdfQueryResult {
    const acceleration = this.pgAcceleration;
    if (!acceleration?.requested || acceleration.enabled) {
      const unsupportedMarkers = query ? this.unsupportedPgAccelerationMarkers(query) : [];
      return unsupportedMarkers.length > 0
        ? withQueryCachePlan(result, ...unsupportedMarkers)
        : result;
    }
    return withQueryCachePlan(result, `PostgresRdfAccelerationFallback(${acceleration.fallbackReason ?? 'unknown'})`);
  }

  private unsupportedPgAccelerationMarkers(query: RdfQuery): string[] {
    return this.unsupportedPgAccelerationCapabilities(query)
      .map((capability) => `PostgresRdfAccelerationUnsupported(${capability})`);
  }

  private unsupportedPgAccelerationCapabilities(query: RdfQuery): string[] {
    const acceleration = this.pgAcceleration;
    if (!acceleration?.enabled) {
      return [];
    }
    const activeOperators = new Set(this.effectivePgAccelerationActiveOperators(acceleration));
    return this.pgAccelerationCapabilitiesForQuery(query)
      .filter((capability) => !activeOperators.has(capability));
  }

  private async withPostgresQueryExplain(result: RdfQueryResult, options: PgQueryExplainOptions): Promise<RdfQueryResult> {
    const acceleration = this.pgAcceleration;
    const planner = await this.postgresQueryPlannerExplain(result, options.query, options.factsDataVersion);
    const cache = {
      template: options.template.explain,
      result: options.resultCache,
      materialized: options.materializedCache,
      scope: {
        hash: options.template.cacheScope.hash,
        shape: options.template.cacheScope.shape,
        principal: options.template.cacheScope.principal,
        basePath: options.template.cacheScope.basePath,
        mode: options.template.cacheScope.mode,
        authorizationModel: options.template.cacheScope.authorizationModel,
        permissionVersion: options.template.cacheScope.permissionVersion,
        allowedGraphUrls: options.template.cacheScope.allowedGraphUrls,
        deniedGraphUrls: options.template.cacheScope.deniedGraphUrls,
        deniedGraphPrefixes: options.template.cacheScope.deniedGraphPrefixes,
        allowedSourceUrls: options.template.cacheScope.allowedSourceUrls,
        deniedSourceUrls: options.template.cacheScope.deniedSourceUrls,
        deniedSourcePrefixes: options.template.cacheScope.deniedSourcePrefixes,
      },
    };
    const accelerationExplain: RdfSlowQueryStatsEntry['acceleration'] = {
      profile: this.pgOptions.rdfAccelerationProfile ?? 'baseline',
      requested: Boolean(acceleration?.requested),
      enabled: Boolean(acceleration?.enabled),
      ...(acceleration?.provider ? { provider: acceleration.provider } : {}),
      ...(acceleration?.fallbackReason ? { fallbackReason: acceleration.fallbackReason } : {}),
      ...(acceleration?.activeOperators ? { activeOperators: this.effectivePgAccelerationActiveOperators(acceleration) } : {}),
      ...(options.query ? { unsupportedCapabilities: this.unsupportedPgAccelerationCapabilities(options.query) } : {}),
    };
    await this.recordSlowQuerySnapshot(planner, options, cache.scope, accelerationExplain);
    return {
      ...result,
      metrics: {
        ...result.metrics,
        explain: {
          ...result.metrics.explain,
          engine: 'postgres-rdf',
          ...(options.factsDataVersion !== undefined ? { factsDataVersion: options.factsDataVersion } : {}),
          derived: {
            profile: 'rdf3x',
            ...(options.factsDataVersion !== undefined ? { factsDataVersion: options.factsDataVersion } : {}),
          },
          planner,
          cache,
          acceleration: accelerationExplain,
        },
      },
    };
  }

  private async postgresQueryPlannerExplain(
    result: RdfQueryResult,
    query?: RdfQuery,
    factsDataVersion?: number,
  ): Promise<RdfQueryPlannerExplain> {
    const plan = result.metrics.plan ?? [];
    const hasPlan = (marker: string): boolean => plan.some((entry) => entry.includes(marker));
    const hasPlanPrefix = (marker: string): boolean => plan.some((entry) => entry.startsWith(marker));
    const rejectedCapabilities = query ? this.unsupportedPgAccelerationCapabilities(query) : [];
    const reasons = new Set<string>();
    const estimateInputs = new Set<string>();
    const availableStats = new Set<string>([
      'facts.cardinalityDistributions',
      'facts.literalDatatypeDistribution',
      'rdf3x.projectionStats',
      'pg.tableStats',
    ]);
    const runtime = this.queryPlannerRuntimeExplain(result.metrics);

    let selectedPath: RdfQueryPlannerExplain['selectedPath'] = 'unknown';
    if (hasPlan('PostgresMaterializedResultHit')) {
      selectedPath = 'materialized-result-cache';
      reasons.add('materialized-result-cache-hit');
      estimateInputs.add('facts.dataVersion');
      estimateInputs.add('query.cache.scope');
    } else if (hasPlan('PostgresResultCacheHit')) {
      selectedPath = 'query-result-cache';
      reasons.add('query-result-cache-hit');
      estimateInputs.add('facts.dataVersion');
      estimateInputs.add('query.cache.scope');
    } else if (hasPlan('PostgresRdf3x') || hasPlanPrefix('Rdf3xJoinBGP(')) {
      selectedPath = 'rdf3x';
      reasons.add('rdf3x-sql-path-selected');
      if (hasPlan('Rdf3xJoinOrder(')) {
        reasons.add('join-order-by-pattern-cardinality');
        estimateInputs.add('facts.exactPatternCounts');
      }
      if (hasPlan('Rdf3xJoinOrderBy(') || hasPlan('Rdf3xJoinLimit')) {
        reasons.add('order-pagination-pushed-down');
      }
      if (hasPlan('Rdf3xJoinTupleValues(')) {
        reasons.add('values-source-pushed-down');
      }
      if (hasPlan('PostgresRdf3xSubjectStarJoin(')) {
        reasons.add('subject-star-shape-detected');
      }
      if (hasPlan('PostgresRdf3xGroupCount') || hasPlan('PostgresRdf3xJoinAggregate') || hasPlan('PostgresRdf3xGroupAggregate')) {
        reasons.add('aggregate-pushed-down');
      }
    } else if (hasPlan('PostgresFactsQuery')) {
      selectedPath = 'facts';
      reasons.add('facts-fallback-selected');
      if (hasPlan('PostgresNumericAggregateFactsCutover')) {
        reasons.add('numeric-aggregate-cost-cutover');
        estimateInputs.add('facts.exactPatternCounts');
      }
      if ((query?.optional?.length ?? 0) > 0) reasons.add('optional-shape-requires-facts-fallback');
      if ((query?.unions?.length ?? 0) > 0) reasons.add('union-shape-requires-facts-fallback');
      if ((query?.minus?.length ?? 0) > 0) reasons.add('minus-shape-requires-facts-fallback');
      if ((query?.exists?.length ?? 0) > 0) reasons.add('exists-shape-requires-facts-fallback');
      if ((query?.textSearch?.length ?? 0) > 0) reasons.add('text-search-requires-external-index');
      if ((query?.vectorSearch?.length ?? 0) > 0) reasons.add('vector-search-requires-external-index');
      if ((query?.filters ?? []).some((filter) => filter.operator === '$regex' || filter.operator === '$notRegex')) {
        reasons.add('regex-filter-requires-facts-fallback');
      }
    }

    const shouldExplainHistograms = query
      && selectedPath !== 'materialized-result-cache'
      && selectedPath !== 'query-result-cache';
    const histogramHints = shouldExplainHistograms
      ? await this.queryPlannerHistogramHints(query, factsDataVersion)
      : [];
    for (const hint of histogramHints) {
      if (hint.kind === 'graph') {
        reasons.add('histogram-graph-cardinality-available');
        estimateInputs.add('facts.graphCardinality');
      } else if (hint.kind === 'predicate') {
        reasons.add('histogram-predicate-cardinality-available');
        estimateInputs.add('facts.predicateCardinality');
      } else if (hint.kind === 'predicate-object') {
        reasons.add('histogram-predicate-object-cardinality-available');
        estimateInputs.add('facts.predicateObjectCardinality');
      } else if (hint.kind === 'subject-predicate') {
        reasons.add('histogram-subject-predicate-cardinality-available');
        estimateInputs.add('facts.subjectPredicateCardinality');
      }
    }

    const shouldExplainDerivedStats = selectedPath !== 'materialized-result-cache'
      && selectedPath !== 'query-result-cache';
    const staleStats = shouldExplainDerivedStats
      ? await this.queryPlannerStaleStatsExplain(factsDataVersion)
      : undefined;
    if (staleStats?.stale) {
      reasons.add('rdf3x-stats-stale');
      estimateInputs.add('facts.dataVersion');
      estimateInputs.add('rdf3x.factsDataVersion');
    }

    if (hasPlanPrefix('XpodRdfPgHotOperator(')) {
      reasons.add('pg-hot-operator-enabled');
      estimateInputs.add('pgAcceleration.capabilities');
    }
    if (hasPlan('PostgresQueryTemplateCacheHit')) {
      reasons.add('query-template-cache-hit');
    } else if (hasPlan('PostgresQueryTemplateCacheMiss')) {
      reasons.add('query-template-cache-miss');
    } else if (hasPlan('PostgresQueryTemplateCacheBypass')) {
      reasons.add('query-template-cache-bypass');
    }
    if (hasPlan('PostgresMaterializedResultStore')) {
      reasons.add('materialized-result-cache-store');
    }
    if (hasPlan('PostgresResultCacheStore')) {
      reasons.add('query-result-cache-store');
    }
    if (rejectedCapabilities.length > 0) {
      reasons.add('pg-acceleration-capability-unsupported');
    }
    if (runtime.scannedRows > 0) {
      reasons.add('runtime-scan-rows-reported');
      estimateInputs.add('query.metrics.scannedRows');
    }
    const slowQuery = this.queryPlannerSlowQueryExplain(runtime);
    if (slowQuery) {
      reasons.add('slow-query-detected');
      for (const reason of slowQuery.reasons) {
        reasons.add(`slow-query-${reason}`);
      }
    }

    return {
      selectedPath,
      reasons: [...reasons],
      estimateInputs: [...estimateInputs],
      availableStats: [...availableStats],
      runtime,
      ...(staleStats ? { staleStats } : {}),
      ...(slowQuery ? { slowQuery } : {}),
      ...(histogramHints.length > 0 ? { histogramHints } : {}),
      ...(rejectedCapabilities.length > 0 ? { rejectedCapabilities } : {}),
    };
  }

  private queryPlannerRuntimeExplain(metrics: RdfQueryMetrics): RdfQueryPlannerExplain['runtime'] {
    return {
      durationMs: metrics.durationMs,
      scannedRows: metrics.scannedRows,
      joinedRows: metrics.joinedRows,
      returnedRows: metrics.returnedRows,
      filtersApplied: metrics.filtersApplied,
      filtersPushedDown: metrics.filtersPushedDown,
      indexChoices: [...metrics.indexChoices],
      planSize: metrics.plan.length,
    };
  }

  private async queryPlannerStaleStatsExplain(
    factsDataVersion?: number,
  ): Promise<RdfQueryPlannerExplain['staleStats']> {
    const resolvedFactsDataVersion = factsDataVersion ?? await this.readFactsDataVersion();
    const rdf3xFactsDataVersion = await this.readRdf3xFactsDataVersion();
    return {
      factsDataVersion: resolvedFactsDataVersion,
      rdf3xFactsDataVersion,
      stale: rdf3xFactsDataVersion !== resolvedFactsDataVersion,
      lag: Math.max(0, resolvedFactsDataVersion - rdf3xFactsDataVersion),
    };
  }

  private queryPlannerSlowQueryExplain(runtime: RdfQueryPlannerExplain['runtime']): RdfQueryPlannerExplain['slowQuery'] | undefined {
    const thresholdMs = this.queryExplainSlowMs();
    const scannedRowsThreshold = this.queryExplainLargeScanRows();
    const scanAmplification = runtime.returnedRows <= 0
      ? runtime.scannedRows
      : runtime.scannedRows / runtime.returnedRows;
    const reasons: string[] = [];
    if (runtime.durationMs >= thresholdMs) {
      reasons.push('duration-threshold');
    }
    if (runtime.scannedRows >= scannedRowsThreshold) {
      reasons.push('scan-rows-threshold');
    }
    if (
      runtime.scannedRows >= scannedRowsThreshold
      && scanAmplification >= DEFAULT_QUERY_EXPLAIN_SCAN_AMPLIFICATION
    ) {
      reasons.push('scan-amplification');
    }
    if (reasons.length === 0) {
      return undefined;
    }
    return {
      durationMs: runtime.durationMs,
      thresholdMs,
      scannedRows: runtime.scannedRows,
      scannedRowsThreshold,
      scanAmplification,
      reasons,
    };
  }

  private async recordSlowQuerySnapshot(
    planner: RdfQueryPlannerExplain,
    options: PgQueryExplainOptions,
    cacheScope: {
      hash: string;
      basePath: string | null;
      principal: string | null;
    },
    acceleration: RdfSlowQueryStatsEntry['acceleration'],
  ): Promise<void> {
    if (!planner.slowQuery) {
      return;
    }
    const maxEntries = this.queryExplainSlowQueryMaxEntries();
    if (maxEntries <= 0) {
      this.slowQueryHistory = [];
      return;
    }
    const derivedCache = await this.slowQueryDerivedCacheExplain();

    this.slowQueryHistory.push({
      generatedAt: new Date().toISOString(),
      queryKey: options.template.cacheKey,
      ...(options.template.templateKey !== 'disabled' ? { templateKey: options.template.templateKey } : {}),
      selectedPath: planner.selectedPath,
      reasons: [...planner.reasons],
      runtime: {
        ...planner.runtime,
        indexChoices: [...planner.runtime.indexChoices],
      },
      slowQuery: {
        ...planner.slowQuery,
        reasons: [...planner.slowQuery.reasons],
      },
      ...(planner.staleStats ? { staleStats: { ...planner.staleStats } } : {}),
      ...(planner.histogramHints ? { histogramHints: planner.histogramHints.map(clonePlannerHistogramHint) } : {}),
      ...(planner.rejectedNativeOperators
        ? { rejectedNativeOperators: planner.rejectedNativeOperators.map((entry) => ({ ...entry })) }
        : {}),
      derivedCache,
      cache: {
        templateStatus: options.template.explain.status,
        ...(options.resultCache ? { resultStatus: options.resultCache.status } : {}),
        ...(options.materializedCache ? { materializedStatus: options.materializedCache.status } : {}),
        ...(options.resultCache ? { result: cloneQueryCacheExplain(options.resultCache) } : {}),
        ...(options.materializedCache ? { materialized: cloneQueryCacheExplain(options.materializedCache) } : {}),
        scopeHash: cacheScope.hash,
        scopeBasePath: cacheScope.basePath,
        scopePrincipal: cacheScope.principal,
      },
      acceleration: {
        ...acceleration,
        ...(acceleration.activeOperators ? { activeOperators: [...acceleration.activeOperators] } : {}),
        ...(acceleration.unsupportedCapabilities ? { unsupportedCapabilities: [...acceleration.unsupportedCapabilities] } : {}),
      },
    });
    this.trimSlowQueryHistory(maxEntries);
  }

  private async slowQueryDerivedCacheExplain(): Promise<RdfSlowQueryDerivedCacheExplain> {
    const queryResultCache = await this.queryResultCacheStats();
    const materializedResultCache = await this.materializedResultCacheStats();
    const queryTemplateCache = this.queryTemplateCacheStats();
    const derivedCache = this.derivedCacheStats(
      queryResultCache,
      materializedResultCache,
      queryTemplateCache,
      await this.derivedCacheScopeStats({ limit: 1 }),
    );
    return {
      cacheBytes: derivedCache.cacheBytes,
      maxCacheBytes: derivedCache.maxCacheBytes,
      cachePressure: derivedCache.cachePressure,
      largestScopeBytes: derivedCache.largestScopeBytes,
      largestScopePressure: derivedCache.largestScopePressure,
      ...(derivedCache.largestScopeHash ? { largestScopeHash: derivedCache.largestScopeHash } : {}),
      ...(derivedCache.largestScopeFactsDataVersion !== undefined
        ? { largestScopeFactsDataVersion: derivedCache.largestScopeFactsDataVersion }
        : {}),
      evictionCount: derivedCache.evictionCount,
      evictions: { ...derivedCache.evictions },
    };
  }

  private slowQueryStats(): RdfSlowQueryStats {
    const maxEntries = this.queryExplainSlowQueryMaxEntries();
    this.trimSlowQueryHistory(maxEntries);
    if (maxEntries <= 0) {
      return {
        entryCount: 0,
        maxEntries,
        entries: [],
      };
    }
    const entries = [...this.slowQueryHistory]
      .reverse()
      .map((entry) => ({
        ...entry,
        reasons: [...entry.reasons],
        runtime: {
          ...entry.runtime,
          indexChoices: [...entry.runtime.indexChoices],
        },
        slowQuery: {
          ...entry.slowQuery,
          reasons: [...entry.slowQuery.reasons],
        },
        ...(entry.staleStats ? { staleStats: { ...entry.staleStats } } : {}),
        ...(entry.histogramHints ? { histogramHints: entry.histogramHints.map(clonePlannerHistogramHint) } : {}),
        ...(entry.rejectedNativeOperators
          ? { rejectedNativeOperators: entry.rejectedNativeOperators.map((operator) => ({ ...operator })) }
          : {}),
        derivedCache: {
          ...entry.derivedCache,
          evictions: { ...entry.derivedCache.evictions },
        },
        cache: {
          ...entry.cache,
          ...(entry.cache.result ? { result: cloneQueryCacheExplain(entry.cache.result) } : {}),
          ...(entry.cache.materialized ? { materialized: cloneQueryCacheExplain(entry.cache.materialized) } : {}),
        },
        acceleration: {
          ...entry.acceleration,
          ...(entry.acceleration.activeOperators ? { activeOperators: [...entry.acceleration.activeOperators] } : {}),
          ...(entry.acceleration.unsupportedCapabilities ? { unsupportedCapabilities: [...entry.acceleration.unsupportedCapabilities] } : {}),
        },
      }));
    return {
      entryCount: entries.length,
      maxEntries,
      entries,
    };
  }

  private trimSlowQueryHistory(maxEntries = this.queryExplainSlowQueryMaxEntries()): void {
    if (maxEntries <= 0) {
      this.slowQueryHistory = [];
      return;
    }
    const extra = this.slowQueryHistory.length - maxEntries;
    if (extra > 0) {
      this.slowQueryHistory.splice(0, extra);
    }
  }

  private queryExplainSlowMs(): number {
    return Math.max(0, this.pgOptions.queryExplainSlowMs ?? DEFAULT_QUERY_EXPLAIN_SLOW_MS);
  }

  private queryExplainLargeScanRows(): number {
    return Math.max(0, this.pgOptions.queryExplainLargeScanRows ?? DEFAULT_QUERY_EXPLAIN_LARGE_SCAN_ROWS);
  }

  private queryExplainSlowQueryMaxEntries(): number {
    const configured = this.pgOptions.queryExplainSlowQueryMaxEntries ?? DEFAULT_QUERY_EXPLAIN_SLOW_QUERY_MAX_ENTRIES;
    return Number.isFinite(configured) ? Math.max(0, Math.floor(configured)) : DEFAULT_QUERY_EXPLAIN_SLOW_QUERY_MAX_ENTRIES;
  }

  private async queryPlannerHistogramHints(
    query: RdfQuery,
    factsDataVersion?: number,
  ): Promise<NonNullable<RdfQueryPlannerExplain['histogramHints']>> {
    if (query.patterns.length === 0) {
      return [];
    }
    const distributions = await this.cachedPlannerHistogramDistributions(factsDataVersion);
    const hints: NonNullable<RdfQueryPlannerExplain['histogramHints']> = [];
    query.patterns.forEach((pattern, patternIndex) => {
      const graph = cardinalityTermFromQueryPattern(pattern.graph);
      if (graph) {
        const match = distributions.graphs.find((entry) => sameCardinalityTerm(entry.graph, graph));
        if (match) {
          hints.push({
            kind: 'graph',
            patternIndex,
            graph: match.graph,
            quadCount: match.quadCount,
            distinctSubjects: match.distinctSubjects,
            distinctPredicates: match.distinctPredicates,
            distinctObjects: match.distinctObjects,
          });
        }
      }

      const predicate = cardinalityTermFromQueryPattern(pattern.predicate);
      if (!predicate) {
        return;
      }
      const predicateMatch = distributions.predicates.find((entry) => sameCardinalityTerm(entry.predicate, predicate));
      if (predicateMatch) {
        hints.push({
          kind: 'predicate',
          patternIndex,
          predicate: predicateMatch.predicate,
          quadCount: predicateMatch.quadCount,
          graphCount: predicateMatch.graphCount,
          distinctSubjects: predicateMatch.distinctSubjects,
          distinctObjects: predicateMatch.distinctObjects,
        });
      }

      const object = cardinalityTermFromQueryPattern(pattern.object);
      if (object) {
        const match = distributions.predicateObjects.find((entry) => (
          sameCardinalityTerm(entry.predicate, predicate)
          && sameCardinalityTerm(entry.object, object)
        ));
        if (match) {
          hints.push({
            kind: 'predicate-object',
            patternIndex,
            predicate: match.predicate,
            object: match.object,
            quadCount: match.quadCount,
            graphCount: match.graphCount,
            distinctSubjects: match.distinctSubjects,
          });
        }
      }

      const subject = cardinalityTermFromQueryPattern(pattern.subject);
      if (subject) {
        const match = distributions.subjectPredicates.find((entry) => (
          sameCardinalityTerm(entry.subject, subject)
          && sameCardinalityTerm(entry.predicate, predicate)
        ));
        if (match) {
          hints.push({
            kind: 'subject-predicate',
            patternIndex,
            subject: match.subject,
            predicate: match.predicate,
            quadCount: match.quadCount,
            graphCount: match.graphCount,
            distinctObjects: match.distinctObjects,
          });
        }
      }
    });
    return hints;
  }

  private async cachedPlannerHistogramDistributions(factsDataVersion?: number): Promise<RdfCardinalityDistributions> {
    const resolvedFactsDataVersion = factsDataVersion ?? await this.readFactsDataVersion();
    const now = Date.now();
    if (
      this.plannerHistogramCache
      && this.plannerHistogramCache.factsDataVersion === resolvedFactsDataVersion
      && now - this.plannerHistogramCache.createdAtMs <= PLANNER_HISTOGRAM_CACHE_TTL_MS
    ) {
      return this.plannerHistogramCache.distributions;
    }
    const distributions = await this.cardinalityDistributions(PLANNER_HISTOGRAM_HINT_LIMIT);
    this.plannerHistogramCache = {
      factsDataVersion: resolvedFactsDataVersion,
      createdAtMs: now,
      distributions,
    };
    return distributions;
  }

  private pgAccelerationCapabilitiesForQuery(query: RdfQuery): string[] {
    const capabilities = new Set<string>();
    const aggregates = queryAggregates(query);
    if (aggregates.some((aggregate) => aggregate.type === 'count')) {
      capabilities.add('aggregate.count');
    }
    if (aggregates.some((aggregate) => aggregate.type !== 'count')) {
      capabilities.add('aggregate.numeric');
    }
    if ((query.values?.length ?? 0) > 0) {
      capabilities.add('join.values');
    }

    const requiredPatterns = query.patterns.length > 0 ? query.patterns : [{}];
    if (requiredPatterns.length > 1) {
      capabilities.add('join.required_bgp');
    } else if (requiredPatterns.length === 1) {
      this.pgAccelerationScanCapabilities(requiredPatterns[0]).forEach((capability) => capabilities.add(capability));
    }
    return [...capabilities].sort();
  }

  private pgAccelerationScanCapabilities(pattern: RdfQueryPattern): string[] {
    const capabilities = new Set<string>();
    if (isQueryExactTerm(pattern.graph)) {
      capabilities.add('scan.exact_graph');
    } else if (isQueryTermOperator(pattern.graph) && typeof pattern.graph.$startsWith === 'string') {
      capabilities.add('scan.graph_prefix');
    }
    if (
      (isQueryTermOperator(pattern.subject) && pattern.subject.$in)
      || (isQueryTermOperator(pattern.predicate) && pattern.predicate.$in)
      || (isQueryTermOperator(pattern.object) && pattern.object.$in)
    ) {
      capabilities.add('scan.term_in');
    }
    return [...capabilities].sort();
  }

  private async joinFactsPattern(
    input: RdfBindingRow[],
    pattern: RdfQueryPattern,
    filters: RdfQueryFilter[],
    metrics: RdfQueryMetrics,
    optional: boolean,
  ): Promise<RdfBindingRow[]> {
    if (pattern.path) {
      const graphPattern = compilePatternForBinding({ graph: pattern.graph }, {});
      if (!graphPattern) return [];
      const scan = isPgSqlScanCompatiblePattern(graphPattern)
        ? await this.scanNative(graphPattern, undefined, pattern.sourceScope)
        : await this.scanPostFilter(graphPattern, undefined, pattern.sourceScope);
      const graphVariable = isVariable(pattern.graph) ? pattern.graph.variable : undefined;
      const graphFilters = filters.filter((filter) => filter.variable === graphVariable && !filter.variable2);
      metrics.scannedRows += scan.metrics.matchedRows;
      metrics.indexChoices.push(scan.metrics.indexChoice);
      metrics.plan.push('PostgresFactsPropertyPath');
      return joinPropertyPath(input, pattern, scan.quads,
        (row) => matchesBindingFilters(row, graphFilters), (row, previous) => matchesNewlyBoundFilters(row, previous, filters));
    }
    const batched = await this.tryJoinFactsPatternByBoundTerm(input, pattern, filters, metrics, optional);
    if (batched) {
      return batched;
    }
    return await this.joinFactsPatternPerBinding(input, pattern, filters, metrics, optional);
  }

  private async joinFactsPatternPerBinding(
    input: RdfBindingRow[],
    pattern: RdfQueryPattern,
    filters: RdfQueryFilter[],
    metrics: RdfQueryMetrics,
    optional: boolean,
  ): Promise<RdfBindingRow[]> {
    const output: RdfBindingRow[] = [];
    for (const binding of input) {
      const compiled = compilePatternForBinding(pattern, binding);
      if (!compiled) {
        if (optional) {
          output.push(binding);
        }
        continue;
      }
      const scan = isPgSqlScanCompatiblePattern(compiled)
        ? await this.scanNative(compiled, undefined, pattern.sourceScope)
        : await this.scanPostFilter(compiled, undefined, pattern.sourceScope);
      metrics.scannedRows += scan.metrics.matchedRows;
      metrics.indexChoices.push(scan.metrics.indexChoice);
      metrics.plan.push(...storagePlanMarkers(scan.metrics.queryPlan));
      const before = output.length;
      for (const value of scan.quads) {
        const next = bindQuadPattern(pattern, binding, value);
        if (next && matchesNewlyBoundFilters(next, binding, filters)) {
          output.push(next);
        }
      }
      if (optional && output.length === before) {
        output.push(binding);
      }
    }
    return output;
  }

  private async tryJoinFactsPatternByBoundTerm(
    input: RdfBindingRow[],
    pattern: RdfQueryPattern,
    filters: RdfQueryFilter[],
    metrics: RdfQueryMetrics,
    optional: boolean,
  ): Promise<RdfBindingRow[] | undefined> {
    const candidate = pgBoundTermBatchCandidate(input, pattern);
    if (!candidate) {
      return undefined;
    }

    const batchPattern = {
      ...pattern,
      [candidate.key]: { $in: candidate.terms },
    } satisfies RdfQueryPattern;
    const compiled = compilePatternForBinding(batchPattern, {});
    if (!compiled) {
      return undefined;
    }

    const scan = isPgSqlScanCompatiblePattern(compiled)
      ? await this.scanNative(compiled, undefined, pattern.sourceScope)
      : await this.scanPostFilter(compiled, undefined, pattern.sourceScope);
    metrics.scannedRows += scan.metrics.matchedRows;
    metrics.indexChoices.push(scan.metrics.indexChoice);
    metrics.plan.push(...storagePlanMarkers(scan.metrics.queryPlan));
    metrics.plan.push(`PostgresFactsBatchScan(?${candidate.variable}:${candidate.terms.length})`);

    const output: RdfBindingRow[] = [];
    const matchedBindings = new Set<RdfBindingRow>();
    for (const value of scan.quads) {
      const bucket = candidate.buckets.get(termToId(value[candidate.key] as any));
      if (!bucket) {
        continue;
      }
      for (const binding of bucket) {
        const next = bindQuadPattern(pattern, binding, value);
        if (next && matchesNewlyBoundFilters(next, binding, filters)) {
          output.push(next);
          matchedBindings.add(binding);
        }
      }
    }

    if (optional) {
      for (const bindings of candidate.buckets.values()) {
        for (const binding of bindings) {
          if (!matchedBindings.has(binding)) {
            output.push(binding);
          }
        }
      }
    }

    if (candidate.unbatched.length > 0) {
      output.push(...await this.joinFactsPatternPerBinding(candidate.unbatched, pattern, filters, metrics, optional));
    }

    return output;
  }

  private async joinFactsTextSearch(
    input: RdfBindingRow[],
    pattern: RdfTextSearchPattern,
    metrics: RdfQueryMetrics,
  ): Promise<RdfBindingRow[]> {
    metrics.indexChoices.push('text-chunk');
    const sourceVariable = pattern.source;
    if (sourceVariable && canUseBoundSourceSearch(input, pattern, sourceVariable)) {
      return await this.joinFactsTextSearchByBoundSource(input, pattern, sourceVariable, metrics);
    }
    if (sourceVariable && canUseGlobalSearchForBoundSources(input, pattern, sourceVariable)) {
      const results = await this.textSearchResults(pattern);
      this.appendTextSearchBackendPlan(metrics, results);
      metrics.scannedRows += results.length;
      metrics.plan.push(`PostgresFactsSearchBatchSource(TextSearch ?${sourceVariable}:${boundSearchSourceCount(input, sourceVariable)})`);
      return bindTextSearchResultsBySource(input, pattern, sourceVariable, results);
    }

    const results = await this.textSearchResults(pattern);
    this.appendTextSearchBackendPlan(metrics, results);
    metrics.scannedRows += results.length;

    const output: RdfBindingRow[] = [];
    for (const binding of input) {
      for (const result of results) {
        const next = bindTextSearchResult(binding, pattern, result);
        if (next) {
          output.push(next);
        }
      }
    }
    return output;
  }

  private async joinFactsVectorSearch(
    input: RdfBindingRow[],
    pattern: RdfVectorSearchPattern,
    metrics: RdfQueryMetrics,
  ): Promise<RdfBindingRow[]> {
    metrics.indexChoices.push('vector-chunk');
    const sourceVariable = pattern.source;
    if (sourceVariable && canUseBoundSourceSearch(input, pattern, sourceVariable)) {
      return await this.joinFactsVectorSearchByBoundSource(input, pattern, sourceVariable, metrics);
    }
    if (sourceVariable && canUseGlobalSearchForBoundSources(input, pattern, sourceVariable)) {
      const results = await this.vectorSearchResults(pattern);
      this.appendVectorSearchBackendPlan(metrics, results);
      metrics.scannedRows += results.length;
      metrics.plan.push(`PostgresFactsSearchBatchSource(VectorSearch ?${sourceVariable}:${boundSearchSourceCount(input, sourceVariable)})`);
      return bindVectorSearchResultsBySource(input, pattern, sourceVariable, results);
    }

    const results = await this.vectorSearchResults(pattern);
    this.appendVectorSearchBackendPlan(metrics, results);
    metrics.scannedRows += results.length;

    const output: RdfBindingRow[] = [];
    for (const binding of input) {
      for (const result of results) {
        const next = bindVectorSearchResult(binding, pattern, result);
        if (next) {
          output.push(next);
        }
      }
    }
    return output;
  }

  private async joinFactsTextSearchByBoundSource(
    input: RdfBindingRow[],
    pattern: RdfTextSearchPattern,
    sourceVariable: string,
    metrics: RdfQueryMetrics,
  ): Promise<RdfBindingRow[]> {
    const cache = new Map<string, RdfTextSearchResult[]>();
    const countedSources = new Set<string>();
    let globalResults: RdfTextSearchResult[] | undefined;
    let countedGlobal = false;
    const output: RdfBindingRow[] = [];

    for (const binding of input) {
      const term = binding[sourceVariable];
      let results: RdfTextSearchResult[];
      if (!term) {
        globalResults ??= await this.textSearchResults(pattern);
        results = globalResults;
        this.appendTextSearchBackendPlan(metrics, results);
        if (!countedGlobal) {
          metrics.scannedRows += results.length;
          countedGlobal = true;
        }
      } else if (term.termType !== 'NamedNode') {
        continue;
      } else {
        if (!cache.has(term.value)) {
          cache.set(term.value, await this.textSearchResults(pattern, term.value));
        }
        results = cache.get(term.value) ?? [];
        this.appendTextSearchBackendPlan(metrics, results);
        if (!countedSources.has(term.value)) {
          metrics.scannedRows += results.length;
          countedSources.add(term.value);
        }
      }

      for (const result of results) {
        const next = bindTextSearchResult(binding, pattern, result);
        if (next) {
          output.push(next);
        }
      }
    }

    return output;
  }

  private async joinFactsVectorSearchByBoundSource(
    input: RdfBindingRow[],
    pattern: RdfVectorSearchPattern,
    sourceVariable: string,
    metrics: RdfQueryMetrics,
  ): Promise<RdfBindingRow[]> {
    const cache = new Map<string, RdfVectorSearchResult[]>();
    const countedSources = new Set<string>();
    let globalResults: RdfVectorSearchResult[] | undefined;
    let countedGlobal = false;
    const output: RdfBindingRow[] = [];

    for (const binding of input) {
      const term = binding[sourceVariable];
      let results: RdfVectorSearchResult[];
      if (!term) {
        globalResults ??= await this.vectorSearchResults(pattern);
        results = globalResults;
        this.appendVectorSearchBackendPlan(metrics, results);
        if (!countedGlobal) {
          metrics.scannedRows += results.length;
          countedGlobal = true;
        }
      } else if (term.termType !== 'NamedNode') {
        continue;
      } else {
        if (!cache.has(term.value)) {
          cache.set(term.value, await this.vectorSearchResults(pattern, term.value));
        }
        results = cache.get(term.value) ?? [];
        this.appendVectorSearchBackendPlan(metrics, results);
        if (!countedSources.has(term.value)) {
          metrics.scannedRows += results.length;
          countedSources.add(term.value);
        }
      }

      for (const result of results) {
        const next = bindVectorSearchResult(binding, pattern, result);
        if (next) {
          output.push(next);
        }
      }
    }

    return output;
  }

  private async textSearchResults(pattern: RdfTextSearchPattern, exactSource?: string): Promise<RdfTextSearchResult[]> {
    return await this.requireTextIndex().search(textSearchOptions(pattern, exactSource));
  }

  private appendTextSearchBackendPlan(metrics: RdfQueryMetrics, results: readonly RdfTextSearchResult[]): void {
    if (!results.some((result) => result.scoreComponents?.algorithm === 'pg-ts-rank-cd')) {
      return;
    }
    pushUniquePlan(metrics.plan, 'PostgresNativeFts(TextSearch pg-ts-rank-cd)');
    pushUniquePlan(metrics.plan, 'PostgresNativeFtsGin(TextSearch)');
    pushUniquePlan(metrics.plan, 'PostgresNativeFtsRank(ts_rank_cd)');
  }

  private appendVectorSearchBackendPlan(metrics: RdfQueryMetrics, results: readonly RdfVectorSearchResult[]): void {
    if (!results.some((result) => result.scoreComponents?.backend === 'pg-vector')) {
      return;
    }
    pushUniquePlan(metrics.plan, 'PostgresNativeVector(VectorSearch pgvector)');
    pushUniquePlan(metrics.plan, 'PostgresNativeVectorHnsw(VectorSearch)');
    pushUniquePlan(metrics.plan, 'PostgresNativeVectorRank(pgvector)');
  }

  private async vectorSearchResults(pattern: RdfVectorSearchPattern, exactSource?: string): Promise<RdfVectorSearchResult[]> {
    return await this.requireVectorIndex().search(vectorSearchOptions(pattern, exactSource));
  }

  private async joinFactsOptionalGroup(
    input: RdfBindingRow[],
    optionalGroup: RdfOptionalQueryGroup,
    metrics: RdfQueryMetrics,
  ): Promise<RdfBindingRow[]> {
    const filters = optionalGroup.filters ?? [];
    const output: RdfBindingRow[] = [];
    for (const binding of input) {
      let matches: RdfBindingRow[] = [binding];
      matches = this.applyFactsValues(matches, optionalGroup.values, metrics, 'Optional');
      if (matches.length > 0) {
        for (const pattern of optionalGroup.patterns) {
          matches = await this.joinFactsPattern(matches, pattern, filters, metrics, false);
          if (matches.length === 0) {
            break;
          }
        }
      }
      if (matches.length > 0) {
        for (const unionGroup of optionalGroup.unions ?? []) {
          matches = await this.joinFactsUnionGroup(matches, unionGroup, filters, metrics);
          metrics.plan.push(`PostgresFactsOptionalUnion(${unionGroup.branches.map((branch) => branch.patterns.map(describeQueryPattern).join(',')).join('|')})`);
          if (matches.length === 0) {
            break;
          }
        }
      }
      if (matches.length > 0) {
        for (const rawNestedOptional of optionalGroup.optional ?? []) {
          matches = await this.joinFactsOptionalGroup(matches, normalizeOptionalGroup(rawNestedOptional), metrics);
          if (matches.length === 0) {
            break;
          }
        }
      }
      if (matches.length > 0) {
        for (const minusGroup of optionalGroup.minus ?? []) {
          matches = await this.applyFactsMinusGroup(matches, minusGroup, metrics);
          if (matches.length === 0) {
            break;
          }
        }
      }
      if (matches.length > 0) {
        for (const existsGroup of optionalGroup.exists ?? []) {
          matches = await this.applyFactsExistsGroup(matches, existsGroup, metrics);
          if (matches.length === 0) {
            break;
          }
        }
      }
      if ((optionalGroup.binds?.length ?? 0) > 0 && matches.length > 0) {
        matches = this.applyFactsBinds(matches, optionalGroup.binds ?? []);
        metrics.plan.push(`PostgresFactsOptionalBind(${(optionalGroup.binds ?? []).map(describeBind).join(',')})`);
      }
      if (filters.length > 0 && matches.length > 0) {
        matches = matches.filter((match) => matchesBindingFilters(match, filters));
        metrics.filtersApplied += filters.length;
        metrics.plan.push(`PostgresFactsOptionalFilter(${filters.map(describeFilter).join(',')})`);
      }
      output.push(...(matches.length > 0 ? matches : [binding]));
    }
    return output;
  }

  private async joinFactsUnionGroup(
    input: RdfBindingRow[],
    group: RdfUnionQueryGroup,
    outerFilters: RdfQueryFilter[],
    metrics: RdfQueryMetrics,
  ): Promise<RdfBindingRow[]> {
    if (group.filterOnly) {
      const output: RdfBindingRow[] = [];
      for (const binding of input) {
        for (const branch of group.branches) {
          if ((await this.evaluateFactsDependentGroup([binding], branch, metrics, 'FilterAlternative')).length > 0) {
            output.push(binding);
            break;
          }
        }
      }
      return output;
    }
    if (group.independent) {
      if (input.length === 0) return input;
      const right = await this.joinFactsUnionGroup([{}], { branches: group.branches }, [], metrics);
      return joinSolutionMappings(input, right);
    }
    const { branches } = group;
    const output: RdfBindingRow[] = [];
    for (const binding of input) {
      for (const branch of branches) {
        if (branch.graphGroup) {
          const { graphGroup } = branch;
          const catalog = await this.query(graphGroup.catalog);
          metrics.scannedRows += catalog.metrics.scannedRows;
          metrics.plan.push('PostgresFactsNamedGraphGroup');
          for (const graph of graphGroupCandidates(graphGroup, catalog.bindings)) {
            const graphBinding = graphGroup.graphVariable ? { [graphGroup.graphVariable]: graph } : {};
            const result = await this.query(compileGraphGroupBody(graphGroup, graph));
            metrics.scannedRows += result.metrics.scannedRows;
            output.push(...joinSolutionMappings([binding], joinSolutionMappings([graphBinding], result.bindings)));
          }
          continue;
        }
        if (branch.subquery) {
          const result = await this.query(branch.subquery);
          output.push(...joinSolutionMappings([binding], result.bindings));
          metrics.scannedRows += result.metrics.scannedRows;
          metrics.plan.push('Subquery');
          continue;
        }
        const branchFilters = [...outerFilters, ...(branch.filters ?? [])];
        let matches: RdfBindingRow[] = [binding];
        matches = this.applyFactsValues(matches, branch.values, metrics, 'Union');
        if (matches.length === 0) {
          continue;
        }
        for (const pattern of branch.patterns) {
          matches = await this.joinFactsPattern(matches, pattern, branchFilters, metrics, false);
          if (matches.length === 0) {
            break;
          }
        }
        if (matches.length === 0) {
          continue;
        }
        for (const unionGroup of branch.unions ?? []) {
          matches = await this.joinFactsUnionGroup(matches, unionGroup, branchFilters, metrics);
          if (matches.length === 0) {
            break;
          }
        }
        if (matches.length === 0) {
          continue;
        }
        if ((branch.binds?.length ?? 0) > 0) {
          matches = this.applyFactsBinds(matches, branch.binds ?? []);
        }
        for (const rawOptionalGroup of branch.optional ?? []) {
          matches = await this.joinFactsOptionalGroup(matches, normalizeOptionalGroup(rawOptionalGroup), metrics);
          if (matches.length === 0) {
            break;
          }
        }
        for (const minus of branch.minus ?? []) {
          matches = await this.applyFactsMinusGroup(matches, minus, metrics);
        }
        for (const exists of branch.exists ?? []) {
          matches = await this.applyFactsExistsGroup(matches, exists, metrics);
        }
        if ((branch.filters?.length ?? 0) > 0) {
          matches = matches.filter((match) => matchesBindingFilters(match, branch.filters ?? []));
          metrics.filtersApplied += branch.filters?.length ?? 0;
          metrics.plan.push(`PostgresFactsUnionFilter(${(branch.filters ?? []).map(describeFilter).join(',')})`);
        }
        output.push(...matches);
      }
    }
    return output;
  }

  private async applyFactsMinusGroup(
    input: RdfBindingRow[],
    minusGroup: RdfMinusQueryGroup,
    metrics: RdfQueryMetrics,
  ): Promise<RdfBindingRow[]> {
    if (input.length === 0) return input;
    if (minusGroup.independent) {
      const right = await this.evaluateFactsDependentGroup([{}], minusGroup, metrics, 'Minus');
      return input.filter((left) => !right.some((match) =>
        hasCompatibleSharedBinding(left, match, minusGroup.graphPartitionVariable)));
    }

    const output: RdfBindingRow[] = [];
    for (const binding of input) {
      if ((await this.evaluateFactsDependentGroup([binding], minusGroup, metrics, 'Minus')).length === 0) output.push(binding);
    }
    return output;
  }

  private async applyFactsExistsGroup(
    input: RdfBindingRow[],
    existsGroup: RdfExistsQueryGroup,
    metrics: RdfQueryMetrics,
  ): Promise<RdfBindingRow[]> {
    const output: RdfBindingRow[] = [];
    for (const binding of input) {
      const matches = await this.evaluateFactsDependentGroup([binding], existsGroup, metrics, 'Exists');
      if (matches.length > 0) {
        output.push(binding);
      }
    }
    return output;
  }

  private async evaluateFactsDependentGroup(
    input: RdfBindingRow[],
    group: RdfMinusQueryGroup | RdfExistsQueryGroup,
    metrics: RdfQueryMetrics,
    label: 'Minus' | 'Exists' | 'FilterAlternative',
  ): Promise<RdfBindingRow[]> {
    let matches = this.applyFactsValues(input, group.values, metrics, label);
    for (const pattern of group.patterns) {
      matches = await this.joinFactsPattern(matches, pattern, group.filters ?? [], metrics, false);
      if (matches.length === 0) {
        return [];
      }
    }
    for (const unionGroup of group.unions ?? []) {
      matches = await this.joinFactsUnionGroup(matches, unionGroup, group.filters ?? [], metrics);
      if (matches.length === 0) {
        return [];
      }
    }
    for (const rawOptionalGroup of group.optional ?? []) {
      matches = await this.joinFactsOptionalGroup(matches, normalizeOptionalGroup(rawOptionalGroup), metrics);
    }
    if ((group.binds?.length ?? 0) > 0) {
      matches = this.applyFactsBinds(matches, group.binds ?? []);
    }
    for (const minus of group.minus ?? []) {
      matches = await this.applyFactsMinusGroup(matches, minus, metrics);
    }
    for (const exists of group.exists ?? []) {
      matches = await this.applyFactsExistsGroup(matches, exists, metrics);
    }
    const filters = group.filters ?? [];
    metrics.filtersApplied += filters.length;
    return filters.length > 0 ? matches.filter((match) => matchesBindingFilters(match, filters)) : matches;
  }

  private applyFactsValues(
    input: RdfBindingRow[],
    sources: RdfValuesBindingSource[] | undefined,
    metrics: RdfQueryMetrics,
    label: 'Optional' | 'Union' | 'Minus' | 'Exists' | 'Trailing' | 'FilterAlternative',
  ): RdfBindingRow[] {
    let output = input;
    for (const source of sources ?? []) {
      output = joinValuesSource(output, source);
      metrics.scannedRows += source.rows.length;
      metrics.plan.push(`PostgresFacts${label}Values(${source.variables.map((variableName) => `?${variableName}`).join(',')})`);
      if (output.length === 0) {
        break;
      }
    }
    return output;
  }

  private applyFactsBinds(input: RdfBindingRow[], binds: RdfQueryBind[]): RdfBindingRow[] {
    let output = input;
    for (const bind of binds) {
      output = output.flatMap((binding) => {
        if (binding[bind.variable]) {
          return [];
        }
        const value = evaluateBindExpression(bind.expression, binding);
        return value ? [extendRdfExpressionBinding(binding, bind.variable, value)] : [binding];
      });
    }
    return output;
  }

  private async queryRdf3xAggregate(
    query: RdfQuery,
    template: PgQueryTemplateResolution,
    patterns: PgCompiledJoinPattern[],
    aggregates: ReturnType<typeof queryAggregates>,
    values: PgCompiledValuesSource[],
    start: number,
  ): Promise<RdfQueryResult | undefined> {
    if (!this.canRdf3xAggregate(query, aggregates)) {
      return undefined;
    }
    const visibleVariables = uniqueStrings(query.patterns.flatMap((pattern) => variablesInPattern(pattern)));
    const joinOptions = {
      template,
      project: visibleVariables,
      countMatchedRows: false,
      values,
      fenceGraphPrefix: aggregates.some((aggregate) => aggregate.distinct || (aggregate.distinctVariables ?? []).length > 0),
    };
    const compiled = await this.compileJoinSql(patterns, joinOptions);
    if (compiled.unresolved) {
      return {
        bindings: [],
        count: 0,
        metrics: this.localMetrics(start, 0, 0, 0, [compiled.indexChoice], [
          ...compiled.queryPlan,
          `unresolved ${compiled.unresolved}`,
        ], query.filters?.length ?? 0),
      };
    }
    const factsCutover = this.numericAggregateFactsCutoverDecision(query, aggregates, compiled);
    if (factsCutover) {
      return this.queryFacts(query, {
        start,
        planPrefix: [
          `PostgresNumericAggregateFactsCutover(minSourceRows=${factsCutover.minSourceRows},maxSourceRows=${factsCutover.maxSourceRows},threshold=${factsCutover.threshold})`,
        ],
      });
    }
    const aggregateAliases = new Map<string, string>();
    const aggregateTypes = new Map<string, 'integer' | 'decimal'>();
    const numericJoins = new Map<string, string>();
    const numericJoinSql: string[] = [];
    const aggregateColumns = aggregates.map((aggregate, index) => this.compileAggregateColumn(
      aggregate,
      index,
      compiled.variableAliases,
      aggregateAliases,
      aggregateTypes,
      numericJoins,
      numericJoinSql,
    ));
    const groupColumns = (query.groupBy ?? []).map((variableName) => {
      const alias = compiled.variableAliases.get(variableName);
      if (!alias) {
        throw new Error(`Postgres RDF-3X group aggregate cannot read unbound variable: ${variableName}`);
      }
      return { variableName, alias, column: `source.${alias}` };
    });
    const projection = [
      ...groupColumns.map((group) => `${group.column} AS ${group.alias}`),
      ...aggregateColumns.map((aggregate) => aggregate.sql),
    ].filter(Boolean).join(', ');
    const aggregateFrom = `(${compiled.sql}) source${numericJoinSql.join('')}`;
    let sql = `SELECT ${projection} FROM ${aggregateFrom}`;
    if (groupColumns.length > 0) {
      sql += ` GROUP BY ${groupColumns.map((group) => group.column).join(', ')}`;
    }
    const builder = new PgSqlBuilder(compiled.params);
    const havingClause = this.buildAggregateHavingClause(query.having ?? [], aggregateColumns, builder);
    sql += havingClause.sql;
    const orderBy = query.orderBy ?? [];
    const orderInBindings = orderBy.some((entry) => entry.rdfTermOrder && !aggregateAliases.has(entry.variable));
    if (!orderInBindings) {
      sql += this.buildAggregateOrderClause(orderBy, compiled.variableAliases, aggregateColumns);
    }
    const pagination = this.buildPagination(orderInBindings ? undefined : query, builder);
    sql += pagination.sql;
    const params = builder.snapshot();
    const rows = await this.requireExecutor().query<Record<string, number>>(sql, params);
    const matchedRows = groupColumns.length > 0
      ? await this.scalarCount(
          `SELECT COUNT(*) AS count FROM (
            SELECT ${groupColumns.map((group) => group.column).join(', ')}
            FROM ${aggregateFrom}
            GROUP BY ${groupColumns.map((group) => group.column).join(', ')}
            ${havingClause.sql}
          ) grouped_count`,
          builder.snapshot().slice(0, builder.snapshot().length - pagination.paramCount),
        )
      : rows.length;
    let bindings = await this.joinRowsToBindings(rows, new Map(groupColumns.map((group) => [group.variableName, group.alias])), aggregateAliases, aggregateTypes);
    if (orderInBindings) {
      bindings = orderBindingsForQuery(bindings, orderBy);
      if (query.offset !== undefined || query.limit !== undefined) {
        bindings = paginateBindings(bindings, query);
      }
    }
    const firstCount = !groupColumns.length && aggregates[0] ? Number(bindings[0]?.[aggregates[0].as]?.value ?? 0) : undefined;
    const aggregateMarker = this.postgresRdf3xAggregateMarker(aggregates, groupColumns.length > 0);
    const plan = [
      ...storagePlanMarkers(compiled.queryPlan),
      ...this.pgAccelerationActiveMarkersForQuery(query),
      aggregateMarker,
      aggregatePlan(aggregates, groupColumns.length > 0),
      ...(havingClause.sql ? [`PostgresRdf3xAggregateHaving(${(query.having ?? []).map(describeFilter).join(',')})`] : []),
      ...(orderBy.length > 0 ? [orderInBindings ? 'Sort' : `PostgresRdf3xAggregateOrder(${describeQueryOrder(orderBy)})`] : []),
      ...(pagination.sql ? ['PostgresRdf3xAggregateLimit'] : []),
      ...(orderInBindings && (query.offset !== undefined || query.limit !== undefined) ? ['Limit'] : []),
    ];
    return {
      bindings,
      ...(firstCount !== undefined ? { count: firstCount } : {}),
      metrics: this.localMetrics(
        start,
        matchedRows,
        matchedRows,
        bindings.length,
        [compiled.indexChoice],
        plan,
        query.filters?.length ?? 0,
      ),
    };
  }

  private numericAggregateFactsCutoverDecision(
    query: RdfQuery,
    aggregates: ReturnType<typeof queryAggregates>,
    compiled: PgCompiledJoin,
  ): PgNumericAggregateFactsCutoverDecision | undefined {
    if (
      (query.groupBy?.length ?? 0) === 0
      || !aggregates.some((aggregate) => aggregate.type !== 'count')
    ) {
      return undefined;
    }
    const threshold = this.numericAggregateFactsCutoverMaxSourceRows();
    if (threshold <= 0 || compiled.sourceEstimates.length === 0) {
      return undefined;
    }
    if (compiled.sourceEstimates.some((source) => source.hasGraphPrefixFanout)) {
      return undefined;
    }
    const estimates = compiled.sourceEstimates.map((source) => source.estimateRows);
    const minSourceRows = Math.min(...estimates);
    const maxSourceRows = Math.max(...estimates);
    return maxSourceRows <= threshold
      ? { minSourceRows, maxSourceRows, threshold }
      : undefined;
  }

  private numericAggregateFactsCutoverMaxSourceRows(): number {
    return Math.max(
      0,
      this.pgOptions.numericAggregateFactsCutoverMaxSourceRows
        ?? DEFAULT_NUMERIC_AGGREGATE_FACTS_CUTOVER_MAX_SOURCE_ROWS,
    );
  }

  private canRdf3xAggregate(
    query: RdfQuery,
    aggregates: ReturnType<typeof queryAggregates>,
  ): boolean {
    if (aggregates.length === 0) {
      return false;
    }
    const visibleVariables = uniqueStrings(query.patterns.flatMap((pattern) => variablesInPattern(pattern)));
    const aggregateVariables = new Set(aggregates.map((aggregate) => aggregate.as));
    if (aggregates.some((aggregate) => !this.canRdf3xAggregateExpression(aggregate, visibleVariables))) {
      return false;
    }
    if ((query.groupBy ?? []).some((variableName) => !visibleVariables.includes(variableName))) {
      return false;
    }
    if (aggregates.some((aggregate) => (
      aggregate.variable !== undefined && !visibleVariables.includes(aggregate.variable)
    ))) {
      return false;
    }
    if (aggregates.some((aggregate) => (
      aggregate.distinctVariables !== undefined
        && aggregate.distinctVariables.some((variableName) => !visibleVariables.includes(variableName))
    ))) {
      return false;
    }
    if ((query.having ?? []).some((filter) => !this.canRdf3xAggregateHaving(filter, aggregateVariables))) {
      return false;
    }
    if ((query.orderBy ?? []).some((entry) => (
      !visibleVariables.includes(entry.variable) && !aggregateVariables.has(entry.variable)
    ))) {
      return false;
    }
    if ((query.groupBy ?? []).length === 0) {
      return !query.distinct
        && (query.having ?? []).length === 0
        && (query.orderBy ?? []).length === 0
        && query.limit === undefined
        && query.offset === undefined
        && (query.select ?? []).every((variableName) => aggregateVariables.has(variableName));
    }
    return !query.distinct && (query.orderBy ?? []).every((entry) => (
      (query.groupBy ?? []).includes(entry.variable) || aggregateVariables.has(entry.variable)
    )) && (query.select ?? []).every((variableName) => (
      (query.groupBy ?? []).includes(variableName) || aggregateVariables.has(variableName)
    ));
  }

  private canRdf3xAggregateExpression(
    aggregate: RdfQueryAggregate,
    visibleVariables: string[],
  ): boolean {
    if (requiresSparqlAggregation(aggregate)) return false;
    if (aggregate.type === 'count') {
      return aggregate.variable === undefined
        ? (aggregate.distinctVariables ?? []).every((variableName) => visibleVariables.includes(variableName))
        : visibleVariables.includes(aggregate.variable)
          && (aggregate.distinctVariables ?? []).every((variableName) => visibleVariables.includes(variableName));
    }
    return Boolean(aggregate.variable)
      && visibleVariables.includes(aggregate.variable!)
      && !aggregate.distinct
      && aggregate.distinctVariables === undefined;
  }

  private canRdf3xAggregateHaving(filter: RdfQueryFilter, aggregateVariables: Set<string>): boolean {
    return aggregateVariables.has(filter.variable)
      && !filter.operand
      && !filter.variable2
      && filter.value !== undefined
      && isRdf3xAggregateHavingOperator(filter.operator)
      && typeof filter.value !== 'boolean'
      && this.aggregateFilterValue(filter.value) !== undefined;
  }

  private compileAggregateColumn(
    aggregate: NonNullable<RdfQuery['aggregates']>[number],
    index: number,
    variableAliases: Map<string, string>,
    aggregateAliases: Map<string, string>,
    aggregateTypes: Map<string, 'integer' | 'decimal'>,
    numericJoins: Map<string, string>,
    numericJoinSql: string[],
  ): PgAggregateSqlExpression {
    const alias = `a${index}`;
    aggregateAliases.set(aggregate.as, alias);
    if (aggregate.type === 'count' && !aggregate.variable) {
      aggregateTypes.set(aggregate.as, 'integer');
      const expression = aggregate.distinct
        ? `COUNT(DISTINCT ${joinSolutionMappingKeyExpression(variableAliases, aggregate.distinctVariables)})`
        : 'COUNT(*)';
      return {
        variableName: aggregate.as,
        alias,
        type: 'integer',
        expression,
        sql: `${expression} AS ${alias}`,
      };
    }
    if (!aggregate.variable) {
      throw new Error(`Postgres RDF-3X ${aggregate.type} aggregate requires a bound variable`);
    }
    const variableAlias = variableAliases.get(aggregate.variable);
    if (!variableAlias) {
      throw new Error(`Postgres RDF-3X aggregate cannot read unbound variable: ${aggregate.variable}`);
    }
    if (aggregate.type === 'count') {
      aggregateTypes.set(aggregate.as, 'integer');
      const expression = `COUNT(${aggregate.distinct ? 'DISTINCT ' : ''}source.${variableAlias})`;
      return {
        variableName: aggregate.as,
        alias,
        type: 'integer',
        expression,
        sql: `${expression} AS ${alias}`,
      };
    }
    if (aggregate.distinct) {
      throw new Error(`Postgres RDF-3X ${aggregate.type} DISTINCT aggregate is not supported in RDF-3X aggregate path`);
    }
    aggregateTypes.set(aggregate.as, 'decimal');
    const termAlias = numericJoins.get(aggregate.variable) ?? `agg_numeric_t${numericJoins.size}`;
    if (!numericJoins.has(aggregate.variable)) {
      numericJoins.set(aggregate.variable, termAlias);
      numericJoinSql.push(` JOIN rdf_terms ${termAlias} ON ${termAlias}.id = source.${variableAlias} AND ${termAlias}.kind = 'literal' AND ${termAlias}.numeric_value IS NOT NULL`);
    }
    const expression = this.numericAggregateExpression(aggregate, termAlias);
    return {
      variableName: aggregate.as,
      alias,
      type: 'decimal',
      expression,
      sql: `${expression} AS ${alias}`,
    };
  }

  private numericAggregateExpression(aggregate: RdfQueryAggregate, termAlias: string): string {
    switch (aggregate.type) {
      case 'sum':
        return `COALESCE(SUM(${termAlias}.numeric_value), 0)`;
      case 'avg':
        return `AVG(${termAlias}.numeric_value)`;
      case 'min':
        return `MIN(${termAlias}.numeric_value)`;
      case 'max':
        return `MAX(${termAlias}.numeric_value)`;
      case 'count':
        throw new Error('Postgres RDF-3X count aggregate should not use numericAggregateExpression');
      case 'sample':
      case 'group_concat':
        throw new Error(`Unsupported aggregate in numeric execution path: ${aggregate.type}`);
    }
  }

  private postgresRdf3xAggregateMarker(aggregates: RdfQueryAggregate[], grouped: boolean): string {
    const countOnly = aggregates.every((aggregate) => aggregate.type === 'count');
    if (grouped) {
      return countOnly ? 'PostgresRdf3xGroupCount' : 'PostgresRdf3xGroupAggregate';
    }
    return countOnly ? 'PostgresRdf3xJoinCount' : 'PostgresRdf3xJoinAggregate';
  }

  private buildAggregateHavingClause(
    filters: RdfQueryFilter[],
    aggregates: PgAggregateSqlExpression[],
    builder: PgSqlBuilder,
  ): { sql: string } {
    if (filters.length === 0) {
      return { sql: '' };
    }
    return {
      sql: ` HAVING ${filters.map((filter) => {
        const aggregate = aggregates.find((entry) => entry.variableName === filter.variable);
        if (!aggregate) {
          throw new Error(`Postgres RDF-3X aggregate cannot HAVING on unknown aggregate: ${filter.variable}`);
        }
        return `${aggregate.expression} ${aggregateSqlOperator(filter.operator)} ${builder.add(this.aggregateFilterValue(filter.value))}`;
      }).join(' AND ')}`,
    };
  }

  private buildAggregateOrderClause(
    orderBy: NonNullable<RdfQuery['orderBy']>,
    variableAliases: Map<string, string>,
    aggregates: PgAggregateSqlExpression[],
  ): string {
    if (orderBy.length === 0) {
      return '';
    }
    const order = orderBy.map((entry) => {
      const aggregate = aggregates.find((candidate) => candidate.variableName === entry.variable);
      if (aggregate) {
        return `${aggregate.alias} ${entry.direction === 'desc' ? 'DESC' : 'ASC'}`;
      }
      const alias = variableAliases.get(entry.variable);
      if (!alias) {
        throw new Error(`Postgres RDF-3X aggregate cannot order by unbound variable: ${entry.variable}`);
      }
      return `source.${alias} ${entry.direction === 'desc' ? 'DESC' : 'ASC'}`;
    });
    return ` ORDER BY ${order.join(', ')}`;
  }

  private aggregateFilterValue(value: RdfQueryFilter['value']): number | undefined {
    if (typeof value === 'number') return Number.isFinite(value) ? value : undefined;
    if (typeof value === 'string') {
      const numeric = Number(value);
      return Number.isFinite(numeric) ? numeric : undefined;
    }
    if (value && typeof value === 'object' && 'termType' in value) {
      const numeric = rdfNumericValue(value.value);
      return Number.isFinite(numeric) ? numeric : undefined;
    }
    return undefined;
  }

  private canTryRdf3xQuery(query: RdfQuery): boolean {
    return (query.textSearch?.length ?? 0) === 0
      && (query.vectorSearch?.length ?? 0) === 0
      && (query.unions?.length ?? 0) === 0
      && (query.minus?.length ?? 0) === 0
      && (query.exists?.length ?? 0) === 0
      && (query.optional?.length ?? 0) === 0
      && (query.binds?.length ?? 0) === 0;
  }

  private async compileRdf3xJoinPatterns(
    patterns: RdfQueryPattern[],
    filters: RdfQueryFilter[],
  ): Promise<Array<PgCompiledJoinPattern & { pushedDownFilterIndexes: number[] }> | undefined> {
    const result: Array<PgCompiledJoinPattern & { pushedDownFilterIndexes: number[] }> = [];
    for (const pattern of patterns) {
      if (pattern.path) return undefined;
      const compiled: RdfStoragePattern = {};
      const variables: Partial<Record<PgPatternKey, string>> = {};
      const slotsByVariable = new Map<string, PgPatternKey[]>();
      const pushed = new Set<number>();
      for (const key of PATTERN_KEYS) {
        const value = pattern[key];
        if (!value) continue;
        if (isVariable(value)) {
          variables[key] = value.variable;
          slotsByVariable.set(value.variable, [...(slotsByVariable.get(value.variable) ?? []), key]);
          const pushdown = this.compilePushdownFilterWithIndexes(value.variable, filters);
          if (pushdown) {
            compiled[key] = pushdown.pattern;
            pushdown.filterIndexes.forEach((index) => pushed.add(index));
          }
        } else {
          compiled[key] = value;
        }
      }
      result.push({
        pattern: {
          ...compiled,
          ...(pattern.sourceScope ? { sourceScope: pattern.sourceScope } : {}),
        },
        variables,
        equalities: patternEqualities(slotsByVariable),
        pushedDownFilterIndexes: [...pushed],
      });
    }
    return result;
  }

  private async compileRdf3xValuesSources(
    sources: RdfValuesBindingSource[],
    visibleVariables: string[],
  ): Promise<PgCompiledValuesSource[] | undefined> {
    if (sources.length === 0) {
      return [];
    }
    const visible = new Set(visibleVariables);
    const compiled: PgCompiledValuesSource[] = [];
    for (const source of sources) {
      if (source.variables.length === 0 || source.variables.some((variableName) => !visible.has(variableName))) {
        return undefined;
      }
      const rows: number[][] = [];
      for (const row of source.rows) {
        if (source.variables.some((variableName) => !row[variableName])) {
          return undefined;
        }
        const ids = await Promise.all(source.variables.map((variableName) => this.requireDictionary().find(row[variableName])));
        if (ids.every((id): id is number => id !== undefined)) {
          rows.push(ids);
        }
      }
      compiled.push({
        variables: [...source.variables],
        rows,
      });
    }
    return compiled;
  }

  private allFiltersPushed(
    filters: RdfQueryFilter[],
    patterns: Array<PgCompiledJoinPattern & { pushedDownFilterIndexes: number[] }>,
  ): boolean {
    const pushed = new Set(patterns.flatMap((pattern) => pattern.pushedDownFilterIndexes));
    return filters.every((_filter, index) => pushed.has(index));
  }

  private compilePushdownFilterWithIndexes(
    variableName: string,
    filters: RdfQueryFilter[],
  ): { pattern: QuintPattern[keyof QuintPattern]; filterIndexes: number[] } | null {
    const operators: Record<string, unknown> = {};
    const filterIndexes: number[] = [];
    for (const [index, filter] of filters.entries()) {
      if (filter.variable !== variableName || filter.variable2 || !this.isPushdownFilter(filter)) {
        continue;
      }
      switch (filter.operator) {
        case '$eq':
        case '$ne':
          if (filter.value === undefined || !isTerm(filter.value as any)) return null;
          operators[filter.operator] = filter.value;
          filterIndexes.push(index);
          break;
        case '$gt':
        case '$gte':
        case '$lt':
        case '$lte':
          if (filter.value === undefined) return null;
          operators[filter.operator] = filter.value;
          filterIndexes.push(index);
          break;
        case '$in':
        case '$notIn':
          if (!filter.values?.length || filter.values.some((value) => !isTerm(value as any))) return null;
          operators[filter.operator] = filter.values;
          filterIndexes.push(index);
          break;
        case '$sameTerm':
          if (filter.value === undefined || !isTerm(filter.value as any)) return null;
          operators.$eq = filter.value;
          filterIndexes.push(index);
          break;
        case '$termType':
          if (typeof filter.value !== 'string' || !['iri', 'blank', 'literal', 'numeric'].includes(filter.value)) return null;
          operators.$termType = filter.value;
          filterIndexes.push(index);
          break;
        case '$lang':
          if (typeof filter.value !== 'string') return null;
          operators.$language = filter.value;
          filterIndexes.push(index);
          break;
        case '$notLang':
          if (typeof filter.value !== 'string') return null;
          operators.$notLanguage = filter.value;
          filterIndexes.push(index);
          break;
        case '$langMatches':
          if (typeof filter.value !== 'string') return null;
          operators.$langMatches = filter.value;
          filterIndexes.push(index);
          break;
        case '$datatype':
        case '$notDatatype':
          if (filter.value === undefined || !isTerm(filter.value as any) || (filter.value as Term).termType !== 'NamedNode') return null;
          operators[filter.operator] = filter.value;
          filterIndexes.push(index);
          break;
        case '$startsWith':
          if (typeof filter.value !== 'string') return null;
          operators.$startsWith = filter.value;
          filterIndexes.push(index);
          break;
        case '$contains':
        case '$endsWith':
          if (typeof filter.value !== 'string') return null;
          operators[filter.operator] = filter.value;
          filterIndexes.push(index);
          break;
        default:
          return null;
      }
    }
    return Object.keys(operators).length > 0 ? { pattern: operators as TermMatch, filterIndexes } : null;
  }

  private isPushdownFilter(filter: RdfQueryFilter): boolean {
    if (filter.operand === 'stringLength' || filter.operand === 'lowerStringValue' || filter.operand === 'upperStringValue') {
      return false;
    }
    if (filter.operand === 'stringValue') {
      return filter.operator === '$startsWith'
        || filter.operator === '$contains'
        || filter.operator === '$endsWith';
    }
    return filter.operator === '$eq'
      || filter.operator === '$ne'
      || filter.operator === '$gt'
      || filter.operator === '$gte'
      || filter.operator === '$lt'
      || filter.operator === '$lte'
      || filter.operator === '$in'
      || filter.operator === '$notIn'
      || filter.operator === '$startsWith'
      || filter.operator === '$contains'
      || filter.operator === '$endsWith'
      || filter.operator === '$sameTerm'
      || filter.operator === '$termType'
      || filter.operator === '$lang'
      || filter.operator === '$notLang'
      || filter.operator === '$langMatches'
      || filter.operator === '$datatype'
      || filter.operator === '$notDatatype';
  }

  private async resolvePattern(pattern: QuintPattern, explicitSourceScope?: RdfSourceScope): Promise<PgResolvedPattern> {
    const ids: Partial<Record<PgPatternKey, number>> = {};
    const idSets: Partial<Record<PgPatternKey, number[]>> = {};
    const excludedIdSets: Partial<Record<PgPatternKey, number[]>> = {};
    const termFilters: Partial<Record<PgPatternKey, PgResolvedTermFilter>> = {};
    let graphPrefix: string | undefined;
    let objectRange: PgObjectRange | undefined;

    for (const key of PATTERN_KEYS) {
      const value = pattern[key];
      if (!value) {
        continue;
      }
      if (isTerm(value as any)) {
        // A query that names no graph asks its own scope's container, so the
        // scope's container prefix becomes the graph prefix: Pod documents are
        // stored as named graphs (their document IRI) and a client cannot name
        // one, because the SPARQL endpoint takes no dataset parameter. Without a
        // prefix there is nothing to scope by and the condition stays off, which
        // is what used to keep ordinary Pod queries from returning nothing.
        // See docs/rdf-graph-semantics.md.
        const sourceScope = explicitSourceScope ?? (pattern as RdfQueryPattern).sourceScope;
        if (key === 'graph' && (value as Term).termType === 'DefaultGraph' && sourceScopeHasFilters(sourceScope)) {
          if (sourceScope?.sourcePrefix) {
            graphPrefix = sourceScope.sourcePrefix;
          }
          continue;
        }
        const id = await this.requireDictionary().find(value as Term);
        if (id === undefined) {
          return { ids, idSets, excludedIdSets, termFilters, unresolved: key };
        }
        ids[key] = id;
        continue;
      }
      const operators = value as TermOperators;
      if (operators.$eq !== undefined) {
        const id = await this.termOperatorValueId(operators.$eq);
        if (id === undefined) return { ids, idSets, excludedIdSets, termFilters, unresolved: key };
        ids[key] = id;
      }
      if (operators.$in !== undefined) {
        const set = uniqueNumbers((await Promise.all(operators.$in.map((entry) => this.termOperatorValueId(entry))))
          .filter((id): id is number => id !== undefined));
        if (set.length === 0) return { ids, idSets, excludedIdSets, termFilters, unresolved: key };
        idSets[key] = set;
      }
      if (operators.$notIn !== undefined) {
        const set = uniqueNumbers((await Promise.all(operators.$notIn.map((entry) => this.termOperatorValueId(entry))))
          .filter((id): id is number => id !== undefined));
        if (set.length > 0) excludedIdSets[key] = set;
      }
      if (operators.$ne !== undefined) {
        const id = await this.termOperatorValueId(operators.$ne);
        if (id !== undefined) excludedIdSets[key] = uniqueNumbers([...(excludedIdSets[key] ?? []), id]);
      }
      if (key === 'graph' && operators.$startsWith !== undefined) {
        graphPrefix = operators.$startsWith;
      }
      const filter = await this.resolveTermFilter(key, operators);
      if (filter) termFilters[key] = filter;
      if (key === 'object') {
        objectRange = this.resolveObjectRange(operators);
      }
    }
    return { ids, idSets, excludedIdSets, termFilters, ...(graphPrefix !== undefined ? { graphPrefix } : {}), ...(objectRange ? { objectRange } : {}) };
  }

  private async resolveTermFilter(key: PgPatternKey, operators: TermOperators): Promise<PgResolvedTermFilter | undefined> {
    const filter: PgResolvedTermFilter = {};
    if (operators.$notStartsWith?.length) filter.excludedPrefixes = operators.$notStartsWith;
    if (operators.$termType !== undefined) filter.termType = operators.$termType;
    if (operators.$language !== undefined) filter.language = operators.$language;
    if (operators.$notLanguage !== undefined) filter.notLanguage = operators.$notLanguage;
    if (operators.$langMatches !== undefined) filter.langMatches = operators.$langMatches;
    if (operators.$datatype !== undefined) filter.datatype = await this.resolveDatatypeFilter(operators.$datatype);
    if (operators.$notDatatype !== undefined) filter.notDatatype = await this.resolveDatatypeFilter(operators.$notDatatype);
    if (key === 'object') {
      const textSearches: PgTextSearch[] = [];
      if (operators.$contains !== undefined) textSearches.push({ operator: '$contains', value: operators.$contains });
      if (operators.$endsWith !== undefined) textSearches.push({ operator: '$endsWith', value: operators.$endsWith });
      if (textSearches.length > 0) filter.textSearches = textSearches;
    }
    return Object.keys(filter).length > 0 ? filter : undefined;
  }

  private async resolveDatatypeFilter(datatype: Term): Promise<PgResolvedDatatypeFilter> {
    if (datatype.termType !== 'NamedNode') {
      return { kind: 'unknown' };
    }
    if (datatype.value === XSD_STRING) {
      return { kind: 'xsd-string' };
    }
    const id = await this.requireDictionary().find(datatype);
    return id === undefined ? { kind: 'unknown' } : { kind: 'id', id };
  }

  private resolveObjectRange(match: TermOperators): PgObjectRange | undefined {
    const numericRange: PgObjectRange = { mode: 'numeric' };
    const lexicalRange: PgObjectRange = { mode: 'lexical' };
    let hasRange = false;
    let allNumeric = true;
    for (const [operator, inclusive] of [
      ['$gt', false],
      ['$gte', true],
      ['$lt', false],
      ['$lte', true],
    ] as const) {
      const value = match[operator];
      if (value === undefined) continue;
      hasRange = true;
      const numericValue = this.numericValueForPattern(value);
      const lexicalValue = this.lexicalValueForPattern(value);
      allNumeric = allNumeric && numericValue !== undefined;
      if (lexicalValue === undefined) return undefined;
      if (operator === '$gt' || operator === '$gte') {
        if (numericValue !== undefined) numericRange.min = numericValue;
        numericRange.minInclusive = inclusive;
        lexicalRange.min = lexicalValue;
        lexicalRange.minInclusive = inclusive;
      } else {
        if (numericValue !== undefined) numericRange.max = numericValue;
        numericRange.maxInclusive = inclusive;
        lexicalRange.max = lexicalValue;
        lexicalRange.maxInclusive = inclusive;
      }
    }
    if (!hasRange) return undefined;
    return allNumeric ? numericRange : lexicalRange;
  }

  private numericValueForPattern(value: Term | string | number): number | undefined {
    if (typeof value === 'number') return Number.isFinite(value) ? value : undefined;
    if (typeof value === 'string') {
      const parsed = Number(value);
      return Number.isFinite(parsed) ? parsed : undefined;
    }
    if (value.termType !== 'Literal' || !isRdfNumericDatatype(value.datatype.value)) return undefined;
    const parsed = rdfNumericValue(value.value);
    return Number.isFinite(parsed) ? parsed : undefined;
  }

  private lexicalValueForPattern(value: Term | string | number): string | undefined {
    if (typeof value === 'number') return Number.isFinite(value) ? String(value) : undefined;
    if (typeof value === 'string') return value;
    return value.value;
  }

  private async termOperatorValueId(value: unknown): Promise<number | undefined> {
    if (!value || typeof value !== 'object' || !('termType' in value)) {
      throw new Error('PostgresRdfEngine exact operators only support RDF terms');
    }
    return this.requireDictionary().find(value as Term);
  }

  private compileScanSql(
    resolved: PgResolvedPattern,
    options?: RdfQuadScanOptions,
    sourceScope?: RdfSourceScope,
  ): PgCompiledScan {
    const conditions: string[] = [];
    const joins: string[] = [];
    const builder = new PgSqlBuilder();
    const queryPlan: string[] = [];
    const useMembershipSource = shouldUseMembershipSource(resolved);
    const permutation = this.choosePermutation(resolved);
    const alias = 'q';
    this.appendPgFactSourceScope(sourceScope, alias, joins, conditions, builder);
    this.appendResolvedPatternConditions(resolved, alias, conditions, joins, builder, queryPlan, false);
    this.appendSlotTermRangeConditions(options?.slotTermRanges, alias, conditions, builder, queryPlan);
    const order = this.buildOrderClause(options, alias);
    const pagination = this.buildPagination(options, builder);
    const from = `${RDF_FACTS_TABLE} ${alias}`;
    const whereClause = conditions.length > 0 ? ` WHERE ${conditions.join(' AND ')}` : '';
    return {
      sql: `
        SELECT ${alias}.graph_id, ${alias}.subject_id, ${alias}.predicate_id, ${alias}.object_id
        FROM ${from}${joins.join('')}
        ${whereClause}
        ${order || ` ORDER BY ${permutation.columns.map((column) => `${alias}.${column}`).join(', ')}`}
        ${pagination.sql}
      `,
      params: builder.snapshot(),
      countSql: `SELECT COUNT(*) AS count FROM ${from}${joins.join('')}${whereClause}`,
      countParams: builder.snapshot().slice(0, builder.snapshot().length - pagination.paramCount),
      indexChoice: useMembershipSource ? 'source-membership' : permutation.name,
      queryPlan: [
        ...(useMembershipSource ? ['Rdf3xMembershipScan'] : [`Rdf3xPermutationScan(${permutation.name})`]),
        ...(sourceScopeHasFilters(sourceScope) ? ['PostgresFactsSourceScope'] : []),
        ...queryPlan,
        ...(order ? [`Rdf3xJoinOrder(${describeScanOrder(options)})`] : []),
        ...(pagination.sql ? ['Pagination'] : []),
      ],
    };
  }

  private async compileJoinSql(
    patterns: PgCompiledJoinPattern[],
    options?: {
      template?: PgQueryTemplateResolution;
      project?: string[];
      distinct?: boolean;
      orderBy?: RdfQuery['orderBy'];
      limit?: number;
      offset?: number;
      countMatchedRows?: boolean;
      fenceGraphPrefix?: boolean;
      values?: PgCompiledValuesSource[];
    },
  ): Promise<PgCompiledJoin> {
    const resolvedSources: PgJoinSource[] = [];
    for (const [inputIndex, entry] of patterns.entries()) {
      const resolved = await this.resolvePattern(entry.pattern);
      const permutation = this.choosePermutation(resolved);
      const estimateRows = resolved.unresolved ? 0 : await this.estimateResolvedRows(resolved);
      resolvedSources.push({
        inputIndex,
        alias: `q${inputIndex}`,
        entry,
        resolved,
        permutation,
        estimateRows,
      });
    }
    const orderedSources = this.orderJoinSources(resolvedSources);
    const sourceEstimates = orderedSources.map((source) => ({
      inputIndex: source.inputIndex,
      estimateRows: source.estimateRows,
      hasGraphPrefixFanout: source.resolved.graphPrefix !== undefined && source.resolved.ids.graph === undefined,
    }));
    const builder = new PgSqlBuilder();
    const conditions: string[] = [];
    const joins: string[] = [];
    const queryPlan: string[] = [
      `Rdf3xJoinBGP(${patterns.length})`,
      `Rdf3xJoinOrder(${orderedSources.map((source) => `?${source.inputIndex}:${source.estimateRows}`).join('>')})`,
    ];
    const variableColumns = new Map<string, string>();
    const variableAliases = new Map<string, string>();
    const indexChoices: string[] = [];

    for (const [position, source] of orderedSources.entries()) {
      if (source.resolved.unresolved) {
        return {
          sql: '',
          params: [],
          countParams: [],
          indexChoice: 'none',
          queryPlan,
          variableAliases,
          sourceEstimates,
          unresolved: source.resolved.unresolved,
        };
      }
      const alias = source.alias;
      if (position === 0) {
        joins.push(`${RDF_FACTS_TABLE} ${alias}`);
      } else {
        const mergeConditions = this.mergeJoinConditions(source, variableColumns);
        joins.push(` JOIN ${RDF_FACTS_TABLE} ${alias} ON ${mergeConditions.length > 0 ? mergeConditions.join(' AND ') : '1 = 1'}`);
        if (mergeConditions.length > 0) {
          queryPlan.push(`Rdf3xMergeJoin(${mergeConditions.length})`);
        }
      }
      this.appendPgFactSourceScope(source.entry.pattern.sourceScope, alias, joins, conditions, builder);
      this.appendResolvedPatternConditions(
        source.resolved,
        alias,
        conditions,
        joins,
        builder,
        queryPlan,
        options?.fenceGraphPrefix === true,
      );
      this.appendPatternEqualityConditions(source.entry.equalities, alias, conditions, queryPlan);
      indexChoices.push(shouldUseMembershipSource(source.resolved) ? 'source-membership' : source.permutation.name);

      for (const key of PATTERN_KEYS) {
        const variableName = source.entry.variables[key];
        if (!variableName) continue;
        const column = `${alias}.${TERM_COLUMN[key]}`;
        if (!variableColumns.has(variableName)) {
          variableColumns.set(variableName, column);
        }
      }
    }

    const projectVariables = options?.project ?? [...variableColumns.keys()];
    const projectionColumns = projectVariables.map((variableName) => {
      const column = variableColumns.get(variableName);
      if (!column) throw new Error(`Postgres RDF-3X join cannot project unbound variable: ${variableName}`);
      const alias = `v${variableAliases.size}`;
      variableAliases.set(variableName, alias);
      return `${column} AS ${alias}`;
    });
    const projection = projectionColumns.length > 0
      ? `${options?.distinct ? 'DISTINCT ' : ''}${projectionColumns.join(', ')}`
      : `${options?.distinct ? 'DISTINCT ' : ''}1 AS __empty`;
    const valuesJoins = this.buildPgValuesJoins(options?.values ?? [], variableColumns, builder);
    queryPlan.push(...valuesJoins.queryPlan);
    const whereClause = conditions.length > 0 ? ` WHERE ${conditions.join(' AND ')}` : '';
    const orderClause = this.buildJoinOrderClause(options?.orderBy, variableColumns);
    const pagination = this.buildPagination(options, builder);
    const from = `${joins.join('')}${valuesJoins.joins}`;
    const countSql = pagination.sql && options?.countMatchedRows !== false
      ? `SELECT COUNT(*) AS count FROM ${from}${orderClause.joins}${whereClause}`
      : undefined;
    const countParams = builder.snapshot().slice(0, builder.snapshot().length - pagination.paramCount);
    const sql = `
      SELECT ${projection}
      FROM ${from}${orderClause.joins}
      ${whereClause}
      ${orderClause.orderBy}
      ${pagination.sql}
    `;
    const indexChoice = `Rdf3xJoinBGP(${indexChoices.join('>')})`;
    const compiledSqlTemplatePlan = this.recordCompiledSqlTemplate(
      options?.template,
      compiledSqlPhysicalShape({
        sql,
        countSql,
        indexChoice,
        variableAliases,
      }),
    );
    return {
      sql,
      params: builder.snapshot(),
      countSql,
      countParams,
      indexChoice,
      queryPlan: [
        ...queryPlan,
        ...(orderClause.orderBy ? [`Rdf3xJoinOrderBy(${(options?.orderBy ?? []).map((entry) => `${entry.direction ?? 'asc'}:${entry.variable}`).join(',')})`] : []),
        ...(options?.distinct ? [`Rdf3xJoinDistinct(${projectVariables.map((variableName) => `?${variableName}`).join(',')})`] : []),
        ...(pagination.sql ? ['Rdf3xJoinLimit'] : []),
        ...compiledSqlTemplatePlan,
        sql,
      ],
      variableAliases,
      sourceEstimates,
    };
  }

  private slotTermRangePlanMarkers(ranges: RdfSlotTermKeyRange[] | undefined): string[] {
    if (!ranges?.length) return [];
    return ranges
      .filter((range) => range.lower !== undefined || range.upper !== undefined)
      .map((range) => `TermKeyRange(${range.slot})`);
  }

  private appendSlotTermRangeConditions(
    ranges: RdfSlotTermKeyRange[] | undefined,
    alias: string,
    conditions: string[],
    builder: PgSqlBuilder,
    queryPlan: string[],
  ): void {
    for (const range of ranges ?? []) {
      if (range.lower === undefined && range.upper === undefined) continue;
      const column = `${alias}.${TERM_COLUMN[range.slot]}`;
      if (range.lower !== undefined) {
        conditions.push(`${column} ${range.lowerInclusive === false ? '>' : '>='} ${builder.add(range.lower)}`);
      }
      if (range.upper !== undefined) {
        conditions.push(`${column} ${range.upperExclusive === false ? '<=' : '<'} ${builder.add(range.upper)}`);
      }
      queryPlan.push(`TermKeyRange(${range.slot})`);
    }
  }

  private appendPgFactSourceScope(
    scope: RdfSourceScope | undefined,
    quadAlias: string,
    joins: string[],
    conditions: string[],
    builder: PgSqlBuilder,
  ): void {
    if (!sourceScopeHasFilters(scope)) {
      return;
    }

    const sourceAlias = `${quadAlias}_source_scope`;
    const sourceColumn = `${sourceAlias}.source`;
    const localPathColumn = `${sourceAlias}.local_path`;
    const sourceIdColumn = `${quadAlias}.source_file_id`;
    joins.push(` LEFT JOIN rdf_sources ${sourceAlias} ON ${sourceAlias}.id = ${sourceIdColumn}`);

    const allowedSources = normalizedSourceScopeValues(scope?.allowedSources ?? []);
    if (scope?.allowedSources) {
      conditions.push(allowedSources.length === 0
        ? '1 = 0'
        : `${sourceColumn} = ANY(${builder.add(allowedSources)}::text[])`);
    }
    if (scope?.sourcePrefix) {
      conditions.push(pgTextPrefixCondition(sourceColumn, scope.sourcePrefix, builder));
    }
    if (scope?.localPathPrefix) {
      conditions.push(pgTextPrefixCondition(localPathColumn, scope.localPathPrefix, builder));
    }

    const deniedSources = normalizedSourceScopeValues(scope?.deniedSources ?? []);
    if (deniedSources.length > 0) {
      conditions.push(`(${sourceIdColumn} IS NULL OR NOT (${sourceColumn} = ANY(${builder.add(deniedSources)}::text[])))`);
    }
    for (const deniedPrefix of normalizedSourceScopeValues(scope?.deniedSourcePrefixes ?? [])) {
      conditions.push(`(${sourceIdColumn} IS NULL OR NOT (${pgTextPrefixCondition(sourceColumn, deniedPrefix, builder)}))`);
    }
  }

  private filterRowsBySlotTermRanges(
    rows: PgQuadIdRow[],
    ranges: RdfSlotTermKeyRange[] | undefined,
  ): PgQuadIdRow[] {
    if (!ranges?.length) return rows;
    return rows.filter((row) => ranges.every((range) => {
      const value = row[TERM_COLUMN[range.slot]];
      if (range.lower !== undefined) {
        if (range.lowerInclusive === false ? value <= range.lower : value < range.lower) return false;
      }
      if (range.upper !== undefined) {
        if (range.upperExclusive === false ? value > range.upper : value >= range.upper) return false;
      }
      return true;
    }));
  }

  private pgValuePrefixConditions(alias: string, prefix: string, builder: PgSqlBuilder): string[] {
    const valueHead = rdfTermValueHead(prefix);
    return [
      `${alias}.kind = ${builder.add('iri')}`,
      `${alias}.value_head COLLATE "C" >= ${builder.add(valueHead)}`,
      `${alias}.value_head COLLATE "C" < ${builder.add(`${valueHead}\uffff`)}`,
      `starts_with(${alias}.value, ${builder.add(prefix)})`,
    ];
  }

  private appendResolvedPatternConditions(
    resolved: PgResolvedPattern,
    alias: string,
    conditions: string[],
    joins: string[],
    builder: PgSqlBuilder,
    queryPlan: string[],
    fenceGraphPrefix: boolean,
  ): void {
    for (const key of PATTERN_KEYS) {
      const column = `${alias}.${TERM_COLUMN[key]}`;
      const id = resolved.ids[key];
      if (id !== undefined) {
        conditions.push(`${column} = ${builder.add(id)}`);
        if (key === 'graph') queryPlan.push('GraphMembershipFilter');
      }
      const ids = resolved.idSets[key];
      if (ids?.length) {
        conditions.push(`${column} = ANY(${builder.add(ids)}::bigint[])`);
        queryPlan.push(`TermIn(${key})`);
      }
      const excluded = resolved.excludedIdSets[key];
      if (excluded?.length) {
        conditions.push(`NOT (${column} = ANY(${builder.add(excluded)}::bigint[]))`);
        queryPlan.push(`TermNotIn(${key})`);
      }
      const filter = resolved.termFilters[key];
      if (filter) {
        const filterAlias = `${alias}_${key}_term_filter`;
        joins.push(` JOIN rdf_terms ${filterAlias} ON ${filterAlias}.id = ${column}`);
        this.appendTermFilterCondition(key, filterAlias, filter, conditions, builder, queryPlan);
      }
    }
    if (resolved.graphPrefix !== undefined) {
      const graphAlias = `${alias}_graph_prefix`;
      if (fenceGraphPrefix) {
        const prefixConditions = this.pgValuePrefixConditions(graphAlias, resolved.graphPrefix, builder);
        conditions.push(`EXISTS (
          SELECT 1
          FROM rdf_terms ${graphAlias}
          WHERE ${graphAlias}.id = ${alias}.graph_id
            AND ${prefixConditions.join('\n            AND ')}
          OFFSET 0
        )`);
      } else {
        joins.push(` JOIN rdf_terms ${graphAlias} ON ${graphAlias}.id = ${alias}.graph_id`);
        conditions.push(...this.pgValuePrefixConditions(graphAlias, resolved.graphPrefix, builder));
      }
      queryPlan.push('GraphPrefixMembershipFilter');
    }
    if (resolved.objectRange) {
      const rangeAlias = `${alias}_object_range`;
      joins.push(` JOIN rdf_terms ${rangeAlias} ON ${rangeAlias}.id = ${alias}.object_id`);
      this.appendObjectRangeCondition(rangeAlias, resolved.objectRange, conditions, builder, queryPlan);
    }
  }

  private appendPatternEqualityConditions(
    equalities: PgPatternEquality[],
    alias: string,
    conditions: string[],
    queryPlan: string[],
  ): void {
    for (const equality of equalities) {
      conditions.push(`${alias}.${TERM_COLUMN[equality.left]} = ${alias}.${TERM_COLUMN[equality.right]}`);
      queryPlan.push(`Rdf3xPatternEquality(?${equality.variable}:${equality.left}=${equality.right})`);
    }
  }

  private appendTermFilterCondition(
    key: PgPatternKey,
    alias: string,
    filter: PgResolvedTermFilter,
    conditions: string[],
    builder: PgSqlBuilder,
    queryPlan: string[],
  ): void {
    if (filter.excludedPrefixes?.length) {
      for (const prefix of filter.excludedPrefixes) {
        conditions.push(`NOT starts_with(${alias}.value, ${builder.add(prefix)})`);
      }
      queryPlan.push(`PrefixExclusion(${key})`);
    }
    if (filter.termType !== undefined) {
      this.appendTermTypeCondition(key, alias, filter.termType, conditions, builder);
      queryPlan.push(`TermType(${key}:${filter.termType})`);
    }
    if (filter.language !== undefined) {
      this.appendLanguageCondition(key, alias, '$language', filter.language, conditions, builder);
      queryPlan.push(`Language(${key}$language)`);
    }
    if (filter.notLanguage !== undefined) {
      this.appendLanguageCondition(key, alias, '$notLanguage', filter.notLanguage, conditions, builder);
      queryPlan.push(`Language(${key}$notLanguage)`);
    }
    if (filter.langMatches !== undefined) {
      this.appendLanguageCondition(key, alias, '$langMatches', filter.langMatches, conditions, builder);
      queryPlan.push(`Language(${key}$langMatches)`);
    }
    if (filter.datatype !== undefined) {
      this.appendDatatypeCondition(key, alias, '$datatype', filter.datatype, conditions, builder);
      queryPlan.push(`Datatype(${key}$datatype)`);
    }
    if (filter.notDatatype !== undefined) {
      this.appendDatatypeCondition(key, alias, '$notDatatype', filter.notDatatype, conditions, builder);
      queryPlan.push(`Datatype(${key}$notDatatype)`);
    }
    for (const search of filter.textSearches ?? []) {
      this.appendTextSearchCondition(key, alias, search, conditions, builder, queryPlan);
    }
  }

  private appendTermTypeCondition(
    key: PgPatternKey,
    alias: string,
    termType: Rdf3xTermTypePatternValue,
    conditions: string[],
    builder: PgSqlBuilder,
  ): void {
    const possibleKinds = termKindsForPatternKey(key);
    if (termType === 'numeric') {
      conditions.push(possibleKinds.includes('literal')
        ? `${alias}.kind = 'literal' AND ${alias}.numeric_value IS NOT NULL`
        : '1 = 0');
      return;
    }
    if (!possibleKinds.includes(termType)) {
      conditions.push('1 = 0');
      return;
    }
    conditions.push(`${alias}.kind = ${builder.add(termType)}`);
  }

  private appendLanguageCondition(
    key: PgPatternKey,
    alias: string,
    operator: '$language' | '$notLanguage' | '$langMatches',
    language: string,
    conditions: string[],
    builder: PgSqlBuilder,
  ): void {
    if (!termKindsForPatternKey(key).includes('literal')) {
      conditions.push('1 = 0');
      return;
    }
    if (operator === '$language') {
      conditions.push(`${alias}.kind = 'literal' AND COALESCE(${alias}.lang, '') = ${builder.add(language)}`);
      return;
    }
    if (operator === '$notLanguage') {
      conditions.push(`${alias}.kind = 'literal' AND COALESCE(${alias}.lang, '') != ${builder.add(language)}`);
      return;
    }
    if (language === '*') {
      conditions.push(`${alias}.kind = 'literal' AND ${alias}.lang IS NOT NULL AND ${alias}.lang != ''`);
      return;
    }
    conditions.push(`${alias}.kind = 'literal'
      AND (lower(${alias}.lang) = lower(${builder.add(language)}) OR lower(${alias}.lang) LIKE lower(${builder.add(`${escapeLikePattern(language)}-%`)}) ESCAPE '\\')`);
  }

  private appendDatatypeCondition(
    key: PgPatternKey,
    alias: string,
    operator: '$datatype' | '$notDatatype',
    datatype: PgResolvedDatatypeFilter,
    conditions: string[],
    builder: PgSqlBuilder,
  ): void {
    if (!termKindsForPatternKey(key).includes('literal')) {
      conditions.push('1 = 0');
      return;
    }
    if (datatype.kind === 'xsd-string') {
      conditions.push(operator === '$datatype'
        ? `${alias}.kind = 'literal' AND ${alias}.lang IS NULL AND ${alias}.datatype_id IS NULL`
        : `${alias}.kind = 'literal' AND NOT (${alias}.lang IS NULL AND ${alias}.datatype_id IS NULL)`);
      return;
    }
    if (datatype.kind === 'unknown') {
      conditions.push(operator === '$datatype' ? '1 = 0' : `${alias}.kind = 'literal'`);
      return;
    }
    conditions.push(operator === '$datatype'
      ? `${alias}.kind = 'literal' AND ${alias}.datatype_id = ${builder.add(datatype.id)}`
      : `${alias}.kind = 'literal' AND (${alias}.datatype_id IS NULL OR ${alias}.datatype_id != ${builder.add(datatype.id)})`);
  }

  private appendTextSearchCondition(
    key: PgPatternKey,
    alias: string,
    search: PgTextSearch,
    conditions: string[],
    builder: PgSqlBuilder,
    queryPlan: string[],
  ): void {
    const kinds = termKindsForPatternKey(key);
    const kindArray = builder.add(kinds);
    const normalized = search.value.toLowerCase();
    switch (search.operator) {
      case '$contains':
        conditions.push(`${alias}.kind = ANY(${kindArray}::text[])
          AND ${alias}.normalized_text LIKE ${builder.add(`%${escapeLikePattern(normalized)}%`)} ESCAPE '\\'
          AND strpos(${alias}.value, ${builder.add(search.value)}) > 0`);
        queryPlan.push(`TextSearch(${key}$contains)`);
        return;
      case '$endsWith':
        conditions.push(`${alias}.kind = ANY(${kindArray}::text[])
          AND ${alias}.normalized_text LIKE ${builder.add(`%${escapeLikePattern(normalized)}`)} ESCAPE '\\'
          AND right(${alias}.value, length(${builder.add(search.value)})) = ${builder.add(search.value)}`);
        queryPlan.push(`TextSearch(${key}$endsWith)`);
        return;
      default: {
        const exhaustive: never = search.operator;
        throw new Error(`Unsupported PostgreSQL RDF-3X text search operator: ${exhaustive}`);
      }
    }
  }

  private appendObjectRangeCondition(
    alias: string,
    range: PgObjectRange,
    conditions: string[],
    builder: PgSqlBuilder,
    queryPlan: string[],
  ): void {
    if (range.mode === 'numeric') {
      conditions.push(`${alias}.kind = 'literal'`);
      conditions.push(`${alias}.numeric_value IS NOT NULL`);
      if (range.min !== undefined) conditions.push(`${alias}.numeric_value ${range.minInclusive ? '>=' : '>'} ${builder.add(range.min)}`);
      if (range.max !== undefined) conditions.push(`${alias}.numeric_value ${range.maxInclusive ? '<=' : '<'} ${builder.add(range.max)}`);
      queryPlan.push(`NumericRange(object${rangeSuffix(range)})`);
      return;
    }
    conditions.push(`${alias}.kind = ANY(${builder.add(OBJECT_RANGE_KINDS)}::text[])`);
    if (range.min !== undefined) conditions.push(`${alias}.value ${range.minInclusive ? '>=' : '>'} ${builder.add(range.min)}`);
    if (range.max !== undefined) conditions.push(`${alias}.value ${range.maxInclusive ? '<=' : '<'} ${builder.add(range.max)}`);
    queryPlan.push(`LexicalRange(object${rangeSuffix(range)})`);
  }

  private mergeJoinConditions(source: PgJoinSource, variableColumns: Map<string, string>): string[] {
    const conditions: string[] = [];
    for (const key of PATTERN_KEYS) {
      const variableName = source.entry.variables[key];
      if (!variableName) continue;
      const existing = variableColumns.get(variableName);
      if (existing) {
        conditions.push(`${existing} = ${source.alias}.${TERM_COLUMN[key]}`);
      }
    }
    return conditions;
  }

  private choosePermutation(resolved: PgResolvedPattern, preferredKey?: PgTermKey): PgPermutation {
    const has = (key: PgTermKey): boolean => resolved.ids[key] !== undefined || Boolean(resolved.idSets[key]?.length);
    const hasObjectConstraint = has('object') || Boolean(resolved.objectRange) || Boolean(resolved.termFilters.object);
    if (preferredKey === 'subject') {
      if (has('predicate')) return this.permutation('PSO');
      if (hasObjectConstraint) return this.permutation('OSP');
      return this.permutation('SPO');
    }
    if (preferredKey === 'predicate') {
      if (has('subject')) return this.permutation('SPO');
      if (hasObjectConstraint) return this.permutation('OPS');
      return this.permutation('PSO');
    }
    if (preferredKey === 'object') {
      if (has('predicate')) return this.permutation('POS');
      if (has('subject')) return this.permutation('SOP');
      return this.permutation('OSP');
    }
    if (has('subject') && has('predicate')) return this.permutation('SPO');
    if (has('subject') && hasObjectConstraint) return this.permutation('SOP');
    if (has('predicate') && has('subject')) return this.permutation('PSO');
    if (has('predicate') && hasObjectConstraint) return this.permutation('POS');
    if (hasObjectConstraint && has('subject')) return this.permutation('OSP');
    if (hasObjectConstraint && has('predicate')) return this.permutation('OPS');
    if (has('subject')) return this.permutation('SPO');
    if (has('predicate')) return this.permutation('PSO');
    if (hasObjectConstraint) return this.permutation('OSP');
    return this.permutation('SPO');
  }

  private permutation(name: PgPermutationName): PgPermutation {
    const permutation = PERMUTATIONS.find((candidate) => candidate.name === name);
    if (!permutation) throw new Error(`Unknown PostgreSQL RDF-3X permutation: ${name}`);
    return permutation;
  }

  private async estimateResolvedRows(resolved: PgResolvedPattern): Promise<number> {
    const sharedEstimate = await this.estimateResolvedRowsFromSharedStatistics(resolved);
    if (sharedEstimate !== undefined) {
      return sharedEstimate;
    }
    const compiled = this.compileScanSql(resolved, { limit: 0 });
    return this.scalarCount(compiled.countSql, compiled.countParams);
  }

  private async estimateResolvedRowsFromSharedStatistics(resolved: PgResolvedPattern): Promise<number | undefined> {
    const graphId = resolved.ids.graph;
    if (!this.statisticsStore || graphId === undefined) {
      return undefined;
    }
    const podScopeId = await this.statisticsStore.podScopeForGraph(graphId);
    if (!podScopeId) {
      return undefined;
    }

    const estimates: number[] = [];
    const dimensions: Array<[RdfStatisticsDimensionKind, number | undefined]> = [
      ['graph', graphId],
      ['subject', resolved.ids.subject],
      ['predicate', resolved.ids.predicate],
      ['object', resolved.ids.object],
    ];
    for (const [kind, key] of dimensions) {
      if (key !== undefined) {
        const snapshot = await this.statisticsStore.dimension(podScopeId, kind, key);
        if (snapshot) estimates.push(snapshot.quadCount);
      }
    }
    const pairs: Array<[RdfStatisticsPairKind, number | undefined, number | undefined]> = [
      ['GP', graphId, resolved.ids.predicate],
      ['SP', resolved.ids.subject, resolved.ids.predicate],
      ['SO', resolved.ids.subject, resolved.ids.object],
      ['PO', resolved.ids.predicate, resolved.ids.object],
    ];
    for (const [kind, leftKey, rightKey] of pairs) {
      if (leftKey !== undefined && rightKey !== undefined) {
        const snapshot = await this.statisticsStore.pair(podScopeId, kind, leftKey, rightKey);
        if (snapshot) estimates.push(snapshot.quadCount);
      }
    }
    return estimates.length > 0 ? Math.min(...estimates) : undefined;
  }

  private async estimateResolvedDistinctRows(resolved: PgResolvedPattern, key: PgPatternKey): Promise<number> {
    const compiled = this.compileScanSql(resolved, { limit: 0 });
    const column = TERM_COLUMN[key];
    const distinctSql = compiled.countSql.replace(
      'SELECT COUNT(*) AS count',
      `SELECT COUNT(DISTINCT q.${column}) AS count`,
    );
    return this.scalarCount(distinctSql, compiled.countParams);
  }

  private orderJoinSources(sources: PgJoinSource[]): PgJoinSource[] {
    const remaining = [...sources];
    const selected: PgJoinSource[] = [];
    const selectedVariables = new Set<string>();
    while (remaining.length > 0) {
      const hasSelectedVariables = selectedVariables.size > 0;
      remaining.sort((left, right) => {
        const leftConnected = !hasSelectedVariables || joinSourceVariables(left).some((variableName) => selectedVariables.has(variableName));
        const rightConnected = !hasSelectedVariables || joinSourceVariables(right).some((variableName) => selectedVariables.has(variableName));
        return Number(rightConnected) - Number(leftConnected)
          || left.estimateRows - right.estimateRows
          || left.inputIndex - right.inputIndex;
      });
      const [next] = remaining.splice(0, 1);
      selected.push(next);
      for (const variableName of joinSourceVariables(next)) {
        selectedVariables.add(variableName);
      }
    }
    return selected;
  }

  private buildOrderClause(options: QueryOptions | undefined, alias: string): string {
    if (!options?.order || options.order.length === 0) return '';
    const directions = 'orderDirections' in options && Array.isArray((options as QueryOptions & { orderDirections?: Array<'asc' | 'desc'> }).orderDirections)
      ? (options as QueryOptions & { orderDirections?: Array<'asc' | 'desc'> }).orderDirections as Array<'asc' | 'desc'>
      : options.order.map(() => (options.reverse ? 'desc' : 'asc'));
    return ` ORDER BY ${options.order.map((key, index) => `${alias}.${TERM_COLUMN[key]} ${(directions[index] ?? 'asc').toUpperCase()}`).join(', ')}`;
  }

  private buildJoinOrderClause(
    orderBy: RdfQuery['orderBy'] | undefined,
    variableColumns: Map<string, string>,
  ): { joins: string; orderBy: string } {
    if (!orderBy || orderBy.length === 0) return { joins: '', orderBy: '' };
    const joins: string[] = [];
    const orders: string[] = [];
    for (const [index, entry] of orderBy.entries()) {
      const column = variableColumns.get(entry.variable);
      if (!column) throw new Error(`Postgres RDF-3X join cannot order by unbound variable: ${entry.variable}`);
      const alias = `join_order_t${index}`;
      joins.push(` JOIN rdf_terms ${alias} ON ${alias}.id = ${column}`);
      orders.push(`${alias}.value ${entry.direction === 'desc' ? 'DESC' : 'ASC'}`);
    }
    return { joins: joins.join(''), orderBy: ` ORDER BY ${orders.join(', ')}` };
  }

  private buildPagination(
    options: { limit?: number; offset?: number } | undefined,
    builder: PgSqlBuilder,
  ): { sql: string; paramCount: number } {
    let sql = '';
    let paramCount = 0;
    if (options?.limit !== undefined) {
      sql += ` LIMIT ${builder.add(Math.max(0, options.limit))}`;
      paramCount++;
    }
    if (options?.offset !== undefined) {
      if (options.limit === undefined) {
        sql += ' LIMIT ALL';
      }
      sql += ` OFFSET ${builder.add(Math.max(0, options.offset))}`;
      paramCount++;
    }
    return { sql, paramCount };
  }

  private async rowsToQuads(rows: PgQuadIdRow[]): Promise<Quad[]> {
    const ids = rows.flatMap((row) => [row.graph_id, row.subject_id, row.predicate_id, row.object_id]);
    const terms = await this.requireDictionary().rowsForIds(ids);
    return rows.map((row) => quad(
      this.requiredTerm(terms, row.subject_id) as any,
      this.requiredTerm(terms, row.predicate_id) as any,
      this.requiredTerm(terms, row.object_id) as any,
      this.requiredTerm(terms, row.graph_id) as any,
    ));
  }

  private async joinRowsToBindings(
    rows: Array<Record<string, unknown>>,
    variableAliases: Map<string, string>,
    aggregateAliases?: Map<string, string>,
    aggregateTypes?: Map<string, 'integer' | 'decimal'>,
  ): Promise<RdfBindingRow[]> {
    const termIds = rows.flatMap((row) => [...variableAliases.values()]
      .map((alias) => row[alias])
      .map(pgInteger)
      .filter((value): value is number => value !== undefined));
    const terms = await this.requireDictionary().rowsForIds(termIds);
    return rows.map((row) => {
      const binding: RdfBindingRow = {};
      for (const [variableName, alias] of variableAliases) {
        const id = pgInteger(row[alias]);
        if (id !== undefined) binding[variableName] = this.requiredTerm(terms, id);
      }
      for (const [variableName, alias] of aggregateAliases ?? []) {
        const type = aggregateTypes?.get(variableName) ?? 'integer';
        const value = type === 'decimal' ? pgNumber(row[alias]) : pgInteger(row[alias]);
        if (value !== undefined) {
          binding[variableName] = DataFactory.literal(
            String(value),
            DataFactory.namedNode(type === 'decimal' ? XSD_DECIMAL : XSD_INTEGER),
          ) as Term;
        }
      }
      return binding;
    });
  }

  private indexMetrics(
    indexChoice: string,
    matchedRows: number,
    returnedRows: number,
    start: number,
    queryPlan: string[],
  ): RdfIndexMetrics {
    return {
      engine: 'solid-rdf',
      indexChoice,
      matchedRows,
      returnedRows,
      durationMs: Date.now() - start,
      queryPlan,
    };
  }

  private localMetrics(
    start: number,
    scannedRows: number,
    joinedRows: number,
    returnedRows: number,
    indexChoices: string[],
    plan: string[],
    filtersPushedDown = 0,
  ): RdfQueryMetrics {
    return {
      engine: 'solid-rdf',
      plan,
      scannedRows,
      joinedRows,
      returnedRows,
      durationMs: Date.now() - start,
      indexChoices,
      cardinalityEstimates: 0,
      distinctCardinalityEstimates: 0,
      searchCardinalityEstimates: 0,
      filtersApplied: 0,
      filtersPushedDown,
    };
  }

  private async insertQuads(
    executor: AsyncSqlExecutor,
    dictionary: PostgresRdfTermDictionary,
    quads: Quad[],
    sourceId: number | null,
    sourceLineNo: number | null,
  ): Promise<PgQuadIdRow[]> {
    if (quads.length === 0) {
      return [];
    }

    const termIds = await dictionary.getOrCreateMany(quads.flatMap((quadValue) => [
      quadValue.graph,
      quadValue.subject,
      quadValue.predicate,
      quadValue.object,
    ]));
    const rowsByKey = new Map<string, PgQuadIdRow>();
    for (let index = 0; index < quads.length; index += 1) {
      const offset = index * 4;
      const row = {
        graph_id: termIds[offset],
        subject_id: termIds[offset + 1],
        predicate_id: termIds[offset + 2],
        object_id: termIds[offset + 3],
      };
      rowsByKey.set(`${row.graph_id}\u001f${row.subject_id}\u001f${row.predicate_id}\u001f${row.object_id}`, row);
    }

    const rows = [...rowsByKey.values()];
    if (rows.length >= POSTGRES_RDF_BULK_STAGING_MIN_ROWS) {
      await this.insertQuadRowsViaStagingTable(executor, rows, sourceId, sourceLineNo);
      return rows;
    }

    await this.insertQuadRowsViaUnnest(executor, rows, sourceId, sourceLineNo);
    return rows;
  }

  private async insertQuadRowsViaUnnest(
    executor: AsyncSqlExecutor,
    rows: PgQuadIdRow[],
    sourceId: number | null,
    sourceLineNo: number | null,
  ): Promise<void> {
    for (const chunk of chunkArray(rows, POSTGRES_RDF_BULK_UNNEST_CHUNK_SIZE)) {
      await executor.exec(`
        INSERT INTO rdf_quads (
          graph_id,
          subject_id,
          predicate_id,
          object_id,
          source_file_id,
          source_line_no
        )
        SELECT
          graph_id,
          subject_id,
          predicate_id,
          object_id,
          $5::bigint AS source_file_id,
          $6::bigint AS source_line_no
        FROM UNNEST(
          $1::bigint[],
          $2::bigint[],
          $3::bigint[],
          $4::bigint[]
        ) AS input(
          graph_id,
          subject_id,
          predicate_id,
          object_id
        )
        ON CONFLICT (graph_id, subject_id, predicate_id, object_id)
        DO UPDATE SET
          source_file_id = EXCLUDED.source_file_id,
          source_line_no = EXCLUDED.source_line_no
      `, [
        chunk.map((row) => row.graph_id),
        chunk.map((row) => row.subject_id),
        chunk.map((row) => row.predicate_id),
        chunk.map((row) => row.object_id),
        sourceId,
        sourceLineNo,
      ]);
    }
  }

  private async insertQuadRowsViaStagingTable(
    executor: AsyncSqlExecutor,
    rows: PgQuadIdRow[],
    sourceId: number | null,
    sourceLineNo: number | null,
  ): Promise<void> {
    const stageTable = `rdf_quads_bulk_stage_${randomUUID().replace(/-/g, '')}`;
    await executor.exec(`
      CREATE TEMP TABLE ${stageTable} (
        graph_id BIGINT NOT NULL,
        subject_id BIGINT NOT NULL,
        predicate_id BIGINT NOT NULL,
        object_id BIGINT NOT NULL,
        source_file_id BIGINT,
        source_line_no BIGINT
      )
    `);
    try {
      const copied = await executor.copyFromRows?.({
        table: stageTable,
        columns: [
          'graph_id',
          'subject_id',
          'predicate_id',
          'object_id',
          'source_file_id',
          'source_line_no',
        ],
        rows: rows.map((row) => [
          row.graph_id,
          row.subject_id,
          row.predicate_id,
          row.object_id,
          sourceId,
          sourceLineNo,
        ]),
      });
      if (!copied) {
        for (const chunk of chunkArray(rows, POSTGRES_RDF_BULK_UNNEST_CHUNK_SIZE)) {
          await executor.exec(`
            INSERT INTO ${stageTable} (
              graph_id,
              subject_id,
              predicate_id,
              object_id,
              source_file_id,
              source_line_no
            )
            SELECT
              graph_id,
              subject_id,
              predicate_id,
              object_id,
              $5::bigint AS source_file_id,
              $6::bigint AS source_line_no
            FROM UNNEST(
              $1::bigint[],
              $2::bigint[],
              $3::bigint[],
              $4::bigint[]
            ) AS input(
              graph_id,
              subject_id,
              predicate_id,
              object_id
            )
          `, [
            chunk.map((row) => row.graph_id),
            chunk.map((row) => row.subject_id),
            chunk.map((row) => row.predicate_id),
            chunk.map((row) => row.object_id),
            sourceId,
            sourceLineNo,
          ]);
        }
      }

      await executor.exec(`
        INSERT INTO rdf_quads (
          graph_id,
          subject_id,
          predicate_id,
          object_id,
          source_file_id,
          source_line_no
        )
        SELECT DISTINCT
          graph_id,
          subject_id,
          predicate_id,
          object_id,
          source_file_id,
          source_line_no
        FROM ${stageTable}
        ON CONFLICT (graph_id, subject_id, predicate_id, object_id)
        DO UPDATE SET
          source_file_id = EXCLUDED.source_file_id,
          source_line_no = EXCLUDED.source_line_no
      `);
    } finally {
      await executor.exec(`DROP TABLE IF EXISTS ${stageTable}`);
    }
  }

  private async quadRowsForSource(sourceId: number, executor = this.requireExecutor()): Promise<PgQuadIdRow[]> {
    return executor.query<PgQuadIdRow>(`
      SELECT graph_id, subject_id, predicate_id, object_id
      FROM ${RDF_FACTS_TABLE}
      WHERE source_file_id = $1
    `, [sourceId]);
  }

  private async withRetryableWrite<T>(operation: () => Promise<T>): Promise<T> {
    let attempt = 0;
    while (true) {
      try {
        return await operation();
      } catch (error) {
        const delayMs = POSTGRES_RDF_WRITE_RETRY_DELAYS_MS[attempt];
        if (delayMs === undefined || !isRetryablePostgresWriteError(error)) {
          throw error;
        }
        attempt += 1;
        await sleep(delayMs);
      }
    }
  }

  private async deleteExactQuad(
    executor: AsyncSqlExecutor,
    dictionary: PostgresRdfTermDictionary,
    value: Quad,
  ): Promise<number> {
    const graphId = await dictionary.find(value.graph);
    const subjectId = await dictionary.find(value.subject);
    const predicateId = await dictionary.find(value.predicate);
    const objectId = await dictionary.find(value.object);
    if (graphId === undefined || subjectId === undefined || predicateId === undefined || objectId === undefined) {
      return 0;
    }
    const result = await executor.query<{ one: number }>(
      `
        DELETE FROM rdf_quads
        WHERE graph_id = $1
          AND subject_id = $2
          AND predicate_id = $3
          AND object_id = $4
        RETURNING 1 AS one
      `,
      [graphId, subjectId, predicateId, objectId],
    );
    return result.length;
  }

  private async upsertSource(source: RdfSourceInput, executor = this.requireExecutor()): Promise<number> {
    const scopedDictionary = new PostgresRdfTermDictionary(executor);
    await scopedDictionary.getOrCreate(namedNode(source.source));
    const row = await executor.query<{ id: number }>(`
      INSERT INTO rdf_sources (
        source,
        workspace,
        local_path,
        content_type,
        source_version,
        last_indexed_at
      )
      VALUES ($1, $2, $3, $4, $5, NOW())
      ON CONFLICT (source) DO UPDATE
      SET
        workspace = EXCLUDED.workspace,
        local_path = EXCLUDED.local_path,
        content_type = EXCLUDED.content_type,
        source_version = EXCLUDED.source_version,
        last_indexed_at = NOW()
      RETURNING id
    `, [
      source.source,
      source.workspace,
      source.localPath ?? null,
      source.contentType ?? null,
      source.sourceVersion ?? null,
    ]);
    const id = row[0]?.id;
    if (id === undefined) {
      throw new Error(`Failed to upsert RDF source ${source.source}`);
    }
    return id;
  }

  private async markDirtySource(
    executor: AsyncSqlExecutor,
    source: RdfSourceInput,
    operation: PgDirtySourceOperation,
  ): Promise<void> {
    await executor.exec(`
      INSERT INTO ${RDF_DIRTY_SOURCE_TABLE} (
        source,
        workspace,
        local_path,
        content_type,
        source_version,
        operation,
        changed_at
      )
      VALUES ($1, $2, $3, $4, $5, $6, clock_timestamp())
      ON CONFLICT (source) DO UPDATE
      SET
        workspace = EXCLUDED.workspace,
        local_path = EXCLUDED.local_path,
        content_type = EXCLUDED.content_type,
        source_version = EXCLUDED.source_version,
        operation = EXCLUDED.operation,
        changed_at = clock_timestamp()
    `, [
      source.source,
      source.workspace,
      source.localPath ?? null,
      source.contentType ?? null,
      source.sourceVersion ?? null,
      operation,
    ]);
  }

  private async markDirtySourceRow(
    executor: AsyncSqlExecutor,
    source: PostgresRdfSourceRow,
    operation: PgDirtySourceOperation,
  ): Promise<void> {
    await this.markDirtySource(executor, {
      source: source.source,
      workspace: source.workspace,
      localPath: source.local_path ?? undefined,
      contentType: source.content_type ?? undefined,
      sourceVersion: source.source_version ?? undefined,
    }, operation);
  }

  private async replaceAccessControlOverrideTargets(
    executor: AsyncSqlExecutor,
    invalidation: RdfAccessControlCacheInvalidation,
  ): Promise<void> {
    if (invalidation.sourceKeys.length === 0) {
      return;
    }
    await this.deleteAccessControlOverrideTargets(executor, invalidation.sourceKeys);
    await this.mergeAccessControlOverrideTargets(executor, invalidation);
  }

  private async mergeAccessControlOverrideTargets(
    executor: AsyncSqlExecutor,
    invalidation: RdfAccessControlCacheInvalidation,
  ): Promise<void> {
    const rows = invalidation.sourceTargets.flatMap((target) => target.basePaths.map((basePath) => ({
      sourceKey: target.sourceKey,
      basePath,
      sourceVersion: target.sourceVersion,
    })));
    if (rows.length === 0) {
      return;
    }

    const values = rows.map((_, index) => {
      const offset = index * 3;
      return `($${offset + 1}, $${offset + 2}, $${offset + 3}, NOW())`;
    }).join(', ');
    const params = rows.flatMap((row) => [row.sourceKey, row.basePath, row.sourceVersion]);
    await executor.exec(`
      INSERT INTO ${RDF_ACCESS_CONTROL_OVERRIDE_TABLE} (
        source_key,
        affected_base_path,
        source_version,
        updated_at
      )
      VALUES ${values}
      ON CONFLICT (source_key, affected_base_path) DO UPDATE
      SET source_version = EXCLUDED.source_version,
          updated_at = NOW()
    `, params);
  }

  private async deleteAccessControlOverrideTargets(
    executor: AsyncSqlExecutor,
    sourceKeys: string[],
  ): Promise<void> {
    if (sourceKeys.length === 0) {
      return;
    }
    await executor.exec(`
      DELETE FROM ${RDF_ACCESS_CONTROL_OVERRIDE_TABLE}
      WHERE source_key = ANY($1::text[])
    `, [sourceKeys]);
  }

  private async accessControlOverrideTargetsForSources(
    executor: AsyncSqlExecutor,
    sourceKeys: string[],
  ): Promise<RdfAccessControlOverrideTargets[]> {
    if (sourceKeys.length === 0) {
      return [];
    }
    const rows = await executor.query<{
      source_key: string;
      affected_base_path: string;
      source_version: string | null;
    }>(`
      SELECT DISTINCT source_key, affected_base_path, source_version
      FROM ${RDF_ACCESS_CONTROL_OVERRIDE_TABLE}
      WHERE source_key = ANY($1::text[])
      ORDER BY source_key, source_version, affected_base_path
    `, [sourceKeys]);
    const targetsBySourceVersion = new Map<string, RdfAccessControlOverrideTargets>();
    for (const row of rows) {
      const key = `${row.source_key}\0${row.source_version ?? ''}`;
      const existing = targetsBySourceVersion.get(key);
      if (existing) {
        existing.basePaths.push(row.affected_base_path);
        continue;
      }
      targetsBySourceVersion.set(key, {
        sourceKey: row.source_key,
        basePaths: [row.affected_base_path],
        sourceVersion: row.source_version,
      });
    }
    return [...targetsBySourceVersion.values()].map((target) => ({
      ...target,
      basePaths: uniqueStrings(target.basePaths).sort(),
    }));
  }

  private async findSourceRow(source: string, executor = this.requireExecutor()): Promise<PostgresRdfSourceRow | undefined> {
    const rows = await executor.query<PostgresRdfSourceRow>('SELECT * FROM rdf_sources WHERE source = $1', [source]);
    return rows[0];
  }

  private async bumpFactsDataVersion(executor = this.requireExecutor()): Promise<void> {
    await executor.exec(`
      UPDATE rdf_index_metadata
      SET value = (COALESCE(NULLIF(value, ''), '0')::bigint + 1)::text
      WHERE key = 'data_version'
    `);
  }

  private async readFactsDataVersion(): Promise<number> {
    const row = await this.requireExecutor().query<{ value: string }>("SELECT value FROM rdf_index_metadata WHERE key = 'data_version'");
    return Number(row[0]?.value ?? 0) || 0;
  }

  private async readRdf3xFactsDataVersion(): Promise<number> {
    return this.readFactsDataVersion();
  }

  private async ensureReady(): Promise<void> {
    await this.open();
  }

  private async scalarCount(sql: string, params: unknown[] = []): Promise<number> {
    const row = await this.requireExecutor().query<{ count: number }>(sql, params);
    return Number(row[0]?.count ?? 0) || 0;
  }

  private async factsStats(): Promise<RdfIndexStats> {
    const [termCount, quadCount, sourceCount, graphCount] = await Promise.all([
      this.scalarCount('SELECT COUNT(*) AS count FROM rdf_terms'),
      this.scalarCount(`SELECT COUNT(*) AS count FROM ${RDF_FACTS_TABLE}`),
      this.scalarCount('SELECT COUNT(*) AS count FROM rdf_sources'),
      this.scalarCount(`SELECT COUNT(DISTINCT graph_id) AS count FROM ${RDF_FACTS_TABLE}`),
    ]);
    const spaceObjects = await this.collectSpaceObjects(false);
    const databaseBytes = spaceObjects.reduce((sum, object) => sum + object.bytes, 0);
    return {
      termCount,
      quadCount,
      sourceCount,
      graphCount,
      databaseBytes,
      tableBytes: sumSpaceObjects(spaceObjects, 'table'),
      indexBytes: sumSpaceObjects(spaceObjects, 'index'),
      spaceObjects,
      serializedTermTextBytes: await this.scalarCount('SELECT COALESCE(SUM(length(value)), 0) AS count FROM rdf_terms'),
      literalDatatypeDistribution: await this.literalDatatypeDistribution(),
      cardinalityDistributions: await this.cardinalityDistributions(),
    };
  }

  private async schemaGraphSuggestions(options: PgNormalizedSchemaExplorerOptions): Promise<RdfCardinalityDistributions['graphs']> {
    const params: unknown[] = [];
    const conditions = schemaTermConditions('graph', options, params, true);
    const rows = await this.requireExecutor().query<{
      graph_id: number;
      quad_count: number | string;
      distinct_subjects: number | string;
      distinct_predicates: number | string;
      distinct_objects: number | string;
    }>(`
      SELECT
        q.graph_id,
        COUNT(*) AS quad_count,
        COUNT(DISTINCT q.subject_id) AS distinct_subjects,
        COUNT(DISTINCT q.predicate_id) AS distinct_predicates,
        COUNT(DISTINCT q.object_id) AS distinct_objects
      FROM ${RDF_FACTS_TABLE} q
      JOIN rdf_terms graph ON graph.id = q.graph_id
      ${conditions.length ? `WHERE ${conditions.join(' AND ')}` : ''}
      GROUP BY q.graph_id
      ORDER BY COUNT(*) DESC, q.graph_id ASC
      LIMIT ${addPgParam(params, options.limit)}
    `, params);
    const terms = await this.requireDictionary().rowsForIds(rows.map((row) => row.graph_id));
    return rows.map((row) => ({
      graph: this.cardinalityTerm(terms, row.graph_id),
      quadCount: Number(row.quad_count ?? 0) || 0,
      distinctSubjects: Number(row.distinct_subjects ?? 0) || 0,
      distinctPredicates: Number(row.distinct_predicates ?? 0) || 0,
      distinctObjects: Number(row.distinct_objects ?? 0) || 0,
    }));
  }

  private async schemaPredicateSuggestions(options: PgNormalizedSchemaExplorerOptions): Promise<RdfCardinalityDistributions['predicates']> {
    const params: unknown[] = [];
    const conditions = schemaTermConditions('predicate', options, params, false);
    const graphJoin = appendSchemaGraphPrefixCondition('q', 'graph', options, conditions, params);
    const rows = await this.requireExecutor().query<{
      predicate_id: number;
      quad_count: number | string;
      graph_count: number | string;
      distinct_subjects: number | string;
      distinct_objects: number | string;
    }>(`
      SELECT
        q.predicate_id,
        COUNT(*) AS quad_count,
        COUNT(DISTINCT q.graph_id) AS graph_count,
        COUNT(DISTINCT q.subject_id) AS distinct_subjects,
        COUNT(DISTINCT q.object_id) AS distinct_objects
      FROM ${RDF_FACTS_TABLE} q
      JOIN rdf_terms predicate ON predicate.id = q.predicate_id
      ${graphJoin}
      ${conditions.length ? `WHERE ${conditions.join(' AND ')}` : ''}
      GROUP BY q.predicate_id
      ORDER BY COUNT(*) DESC, q.predicate_id ASC
      LIMIT ${addPgParam(params, options.limit)}
    `, params);
    const terms = await this.requireDictionary().rowsForIds(rows.map((row) => row.predicate_id));
    return rows.map((row) => ({
      predicate: this.cardinalityTerm(terms, row.predicate_id),
      quadCount: Number(row.quad_count ?? 0) || 0,
      graphCount: Number(row.graph_count ?? 0) || 0,
      distinctSubjects: Number(row.distinct_subjects ?? 0) || 0,
      distinctObjects: Number(row.distinct_objects ?? 0) || 0,
    }));
  }

  private async schemaClassSuggestions(options: PgNormalizedSchemaExplorerOptions): Promise<RdfCardinalityDistributions['predicateObjects']> {
    const rdfTypeId = await this.requireDictionary().find(namedNode(RDF_TYPE));
    if (rdfTypeId === undefined) {
      return [];
    }
    const params: unknown[] = [rdfTypeId];
    const conditions = ['q.predicate_id = $1', ...schemaTermConditions('object', options, params, false)];
    const graphJoin = appendSchemaGraphPrefixCondition('q', 'graph', options, conditions, params);
    const rows = await this.requireExecutor().query<{
      predicate_id: number;
      object_id: number;
      quad_count: number | string;
      graph_count: number | string;
      distinct_subjects: number | string;
    }>(`
      SELECT
        q.predicate_id,
        q.object_id,
        COUNT(*) AS quad_count,
        COUNT(DISTINCT q.graph_id) AS graph_count,
        COUNT(DISTINCT q.subject_id) AS distinct_subjects
      FROM ${RDF_FACTS_TABLE} q
      JOIN rdf_terms object ON object.id = q.object_id
      ${graphJoin}
      WHERE ${conditions.join(' AND ')}
      GROUP BY q.predicate_id, q.object_id
      ORDER BY COUNT(*) DESC, q.object_id ASC
      LIMIT ${addPgParam(params, options.limit)}
    `, params);
    const terms = await this.requireDictionary().rowsForIds(rows.flatMap((row) => [row.predicate_id, row.object_id]));
    return rows.map((row) => ({
      predicate: this.cardinalityTerm(terms, row.predicate_id),
      object: this.cardinalityTerm(terms, row.object_id),
      quadCount: Number(row.quad_count ?? 0) || 0,
      graphCount: Number(row.graph_count ?? 0) || 0,
      distinctSubjects: Number(row.distinct_subjects ?? 0) || 0,
    }));
  }

  private async schemaTermSuggestions(options: PgNormalizedSchemaExplorerOptions): Promise<RdfSchemaExplorerTermEntry[]> {
    const params: unknown[] = [];
    const graphJoin = options.graphPrefix
      ? `JOIN rdf_terms graph ON graph.id = q.graph_id AND graph.value LIKE ${addPgParam(params, `${options.graphPrefix}%`)}`
      : '';
    const termConditions = schemaTermConditions('term', options, params, false);
    const rows = await this.requireExecutor().query<{
      term_id: number;
      subject_quad_count: number | string;
      predicate_quad_count: number | string;
      object_quad_count: number | string;
      graph_quad_count: number | string;
    }>(`
      WITH scoped_quads AS (
        SELECT q.*
        FROM ${RDF_FACTS_TABLE} q
        ${graphJoin}
      ),
      uses AS (
        SELECT subject_id AS term_id, COUNT(*) AS subject_quad_count, 0::bigint AS predicate_quad_count, 0::bigint AS object_quad_count, 0::bigint AS graph_quad_count
        FROM scoped_quads GROUP BY subject_id
        UNION ALL
        SELECT predicate_id AS term_id, 0::bigint, COUNT(*) AS predicate_quad_count, 0::bigint, 0::bigint
        FROM scoped_quads GROUP BY predicate_id
        UNION ALL
        SELECT object_id AS term_id, 0::bigint, 0::bigint, COUNT(*) AS object_quad_count, 0::bigint
        FROM scoped_quads GROUP BY object_id
        UNION ALL
        SELECT graph_id AS term_id, 0::bigint, 0::bigint, 0::bigint, COUNT(*) AS graph_quad_count
        FROM scoped_quads GROUP BY graph_id
      )
      SELECT
        uses.term_id,
        SUM(uses.subject_quad_count) AS subject_quad_count,
        SUM(uses.predicate_quad_count) AS predicate_quad_count,
        SUM(uses.object_quad_count) AS object_quad_count,
        SUM(uses.graph_quad_count) AS graph_quad_count
      FROM uses
      JOIN rdf_terms term ON term.id = uses.term_id
      ${termConditions.length ? `WHERE ${termConditions.join(' AND ')}` : ''}
      GROUP BY uses.term_id
      ORDER BY (
        SUM(uses.subject_quad_count)
        + SUM(uses.predicate_quad_count)
        + SUM(uses.object_quad_count)
        + SUM(uses.graph_quad_count)
      ) DESC, uses.term_id ASC
      LIMIT ${addPgParam(params, options.limit)}
    `, params);
    const terms = await this.requireDictionary().rowsForIds(rows.map((row) => row.term_id));
    return rows.map((row) => ({
      term: this.cardinalityTerm(terms, row.term_id),
      subjectQuadCount: Number(row.subject_quad_count ?? 0) || 0,
      predicateQuadCount: Number(row.predicate_quad_count ?? 0) || 0,
      objectQuadCount: Number(row.object_quad_count ?? 0) || 0,
      graphQuadCount: Number(row.graph_quad_count ?? 0) || 0,
    }));
  }

  private async literalDatatypeDistribution(): Promise<RdfLiteralDatatypeDistribution[]> {
    const rows = await this.requireExecutor().query<{
      datatype: string | null;
      term_count: number | string;
      object_quad_count: number | string | null;
    }>(`
      SELECT
        COALESCE(datatype.value, $1) AS datatype,
        COUNT(DISTINCT literal.id) AS term_count,
        COUNT(quad.object_id) AS object_quad_count
      FROM rdf_terms literal
      LEFT JOIN rdf_terms datatype ON datatype.id = literal.datatype_id
      LEFT JOIN ${RDF_FACTS_TABLE} quad ON quad.object_id = literal.id
      WHERE literal.kind = 'literal'
      GROUP BY COALESCE(datatype.value, $1)
      ORDER BY COUNT(quad.object_id) DESC, COUNT(DISTINCT literal.id) DESC, COALESCE(datatype.value, $1) ASC
    `, [XSD_STRING]);
    return rows.map((row) => ({
      datatype: row.datatype ?? XSD_STRING,
      termCount: Number(row.term_count ?? 0) || 0,
      objectQuadCount: Number(row.object_quad_count ?? 0) || 0,
    }));
  }

  private async cardinalityDistributions(limit = 100): Promise<RdfCardinalityDistributions> {
    const [
      graphs,
      predicates,
      predicateObjects,
      subjectPredicates,
    ] = await Promise.all([
      this.graphCardinalityDistribution(limit),
      this.predicateCardinalityDistribution(limit),
      this.predicateObjectCardinalityDistribution(limit),
      this.subjectPredicateCardinalityDistribution(limit),
    ]);
    return {
      graphs,
      predicates,
      predicateObjects,
      subjectPredicates,
    };
  }

  private async graphCardinalityDistribution(limit: number): Promise<RdfCardinalityDistributions['graphs']> {
    const rows = await this.requireExecutor().query<{
      graph_id: number;
      quad_count: number | string;
      distinct_subjects: number | string;
      distinct_predicates: number | string;
      distinct_objects: number | string;
    }>(`
      SELECT
        graph_id,
        COUNT(*) AS quad_count,
        COUNT(DISTINCT subject_id) AS distinct_subjects,
        COUNT(DISTINCT predicate_id) AS distinct_predicates,
        COUNT(DISTINCT object_id) AS distinct_objects
      FROM ${RDF_FACTS_TABLE}
      GROUP BY graph_id
      ORDER BY COUNT(*) DESC, graph_id ASC
      LIMIT $1
    `, [limit]);
    const terms = await this.requireDictionary().rowsForIds(rows.map((row) => row.graph_id));
    return rows.map((row) => ({
      graph: this.cardinalityTerm(terms, row.graph_id),
      quadCount: Number(row.quad_count ?? 0) || 0,
      distinctSubjects: Number(row.distinct_subjects ?? 0) || 0,
      distinctPredicates: Number(row.distinct_predicates ?? 0) || 0,
      distinctObjects: Number(row.distinct_objects ?? 0) || 0,
    }));
  }

  private async predicateCardinalityDistribution(limit: number): Promise<RdfCardinalityDistributions['predicates']> {
    const rows = await this.requireExecutor().query<{
      predicate_id: number;
      quad_count: number | string;
      graph_count: number | string;
      distinct_subjects: number | string;
      distinct_objects: number | string;
    }>(`
      SELECT
        predicate_id,
        COUNT(*) AS quad_count,
        COUNT(DISTINCT graph_id) AS graph_count,
        COUNT(DISTINCT subject_id) AS distinct_subjects,
        COUNT(DISTINCT object_id) AS distinct_objects
      FROM ${RDF_FACTS_TABLE}
      GROUP BY predicate_id
      ORDER BY COUNT(*) DESC, predicate_id ASC
      LIMIT $1
    `, [limit]);
    const terms = await this.requireDictionary().rowsForIds(rows.map((row) => row.predicate_id));
    return rows.map((row) => ({
      predicate: this.cardinalityTerm(terms, row.predicate_id),
      quadCount: Number(row.quad_count ?? 0) || 0,
      graphCount: Number(row.graph_count ?? 0) || 0,
      distinctSubjects: Number(row.distinct_subjects ?? 0) || 0,
      distinctObjects: Number(row.distinct_objects ?? 0) || 0,
    }));
  }

  private async predicateObjectCardinalityDistribution(limit: number): Promise<RdfCardinalityDistributions['predicateObjects']> {
    const rows = await this.requireExecutor().query<{
      predicate_id: number;
      object_id: number;
      quad_count: number | string;
      graph_count: number | string;
      distinct_subjects: number | string;
    }>(`
      SELECT
        predicate_id,
        object_id,
        COUNT(*) AS quad_count,
        COUNT(DISTINCT graph_id) AS graph_count,
        COUNT(DISTINCT subject_id) AS distinct_subjects
      FROM ${RDF_FACTS_TABLE}
      GROUP BY predicate_id, object_id
      ORDER BY COUNT(*) DESC, predicate_id ASC, object_id ASC
      LIMIT $1
    `, [limit]);
    const terms = await this.requireDictionary().rowsForIds(rows.flatMap((row) => [row.predicate_id, row.object_id]));
    return rows.map((row) => ({
      predicate: this.cardinalityTerm(terms, row.predicate_id),
      object: this.cardinalityTerm(terms, row.object_id),
      quadCount: Number(row.quad_count ?? 0) || 0,
      graphCount: Number(row.graph_count ?? 0) || 0,
      distinctSubjects: Number(row.distinct_subjects ?? 0) || 0,
    }));
  }

  private async subjectPredicateCardinalityDistribution(limit: number): Promise<RdfCardinalityDistributions['subjectPredicates']> {
    const rows = await this.requireExecutor().query<{
      subject_id: number;
      predicate_id: number;
      quad_count: number | string;
      graph_count: number | string;
      distinct_objects: number | string;
    }>(`
      SELECT
        subject_id,
        predicate_id,
        COUNT(*) AS quad_count,
        COUNT(DISTINCT graph_id) AS graph_count,
        COUNT(DISTINCT object_id) AS distinct_objects
      FROM ${RDF_FACTS_TABLE}
      GROUP BY subject_id, predicate_id
      ORDER BY COUNT(*) DESC, subject_id ASC, predicate_id ASC
      LIMIT $1
    `, [limit]);
    const terms = await this.requireDictionary().rowsForIds(rows.flatMap((row) => [row.subject_id, row.predicate_id]));
    return rows.map((row) => ({
      subject: this.cardinalityTerm(terms, row.subject_id),
      predicate: this.cardinalityTerm(terms, row.predicate_id),
      quadCount: Number(row.quad_count ?? 0) || 0,
      graphCount: Number(row.graph_count ?? 0) || 0,
      distinctObjects: Number(row.distinct_objects ?? 0) || 0,
    }));
  }

  private cardinalityTerm(termMap: Map<number, Term>, id: number): RdfCardinalityTerm {
    const term = this.requiredTerm(termMap, id);
    const result: RdfCardinalityTerm = {
      value: term.value,
      kind: postgresRdfTermKind(term),
    };
    if (term.termType === 'Literal') {
      if (term.datatype.value) {
        result.datatype = term.datatype.value;
      }
      if (term.language) {
        result.language = term.language;
      }
    }
    return result;
  }

  private async rdf3xStats(): Promise<Rdf3xIndexStats> {
    const spaceObjects = await this.collectSpaceObjects(true);
    const databaseBytes = spaceObjects.reduce((sum, object) => sum + object.bytes, 0);
    const uniqueTriples = await this.scalarCount(`
      SELECT COUNT(*) AS count
      FROM (
        SELECT DISTINCT subject_id, predicate_id, object_id
        FROM ${RDF_FACTS_TABLE}
      ) distinct_triples
    `);
    const pairColumns: Record<Rdf3xPairProjectionName, [PgIndexedColumn, PgIndexedColumn]> = {
      SP: ['subject_id', 'predicate_id'],
      SO: ['subject_id', 'object_id'],
      PS: ['predicate_id', 'subject_id'],
      PO: ['predicate_id', 'object_id'],
      OS: ['object_id', 'subject_id'],
      OP: ['object_id', 'predicate_id'],
    };
    const termColumns: Record<Rdf3xTermProjectionName, PgIndexedColumn> = {
      S: 'subject_id',
      P: 'predicate_id',
      O: 'object_id',
    };
    const pairProjectionRows = Object.fromEntries(await Promise.all(
      Object.entries(pairColumns).map(async ([name, columns]) => [
        name,
        await this.scalarCount(`
          SELECT COUNT(*) AS count
          FROM (
            SELECT DISTINCT ${columns[0]}, ${columns[1]}
            FROM ${RDF_FACTS_TABLE}
          ) distinct_pairs
        `),
      ]),
    )) as Rdf3xIndexStats['pairProjectionRows'];
    const termProjectionRows = Object.fromEntries(await Promise.all(
      Object.entries(termColumns).map(async ([name, column]) => [
        name,
        await this.scalarCount(`SELECT COUNT(DISTINCT ${column}) AS count FROM ${RDF_FACTS_TABLE}`),
      ]),
    )) as Rdf3xIndexStats['termProjectionRows'];
    return {
      uniqueTriples,
      membershipCount: await this.scalarCount(`SELECT COUNT(*) AS count FROM ${RDF_FACTS_TABLE}`),
      graphCount: await this.scalarCount(`SELECT COUNT(DISTINCT graph_id) AS count FROM ${RDF_FACTS_TABLE}`),
      factsDataVersion: await this.readFactsDataVersion(),
      permutationRows: Object.fromEntries(PERMUTATIONS.map((permutation) => [permutation.name, uniqueTriples])) as Rdf3xIndexStats['permutationRows'],
      pairProjectionRows,
      termProjectionRows,
      databaseBytes,
      tableBytes: sumSpaceObjects(spaceObjects, 'table'),
      indexBytes: sumSpaceObjects(spaceObjects, 'index'),
      spaceObjects,
    };
  }


  private async queryResultCacheStats(): Promise<RdfQueryResultCacheStats> {
    const spaceObjects = await this.collectCacheSpaceObjects(RDF_QUERY_RESULT_CACHE_TABLE);
    return {
      entryCount: await this.scalarCount(`SELECT COUNT(*) AS count FROM ${RDF_QUERY_RESULT_CACHE_TABLE}`),
      scopeCount: await this.scalarCount(`SELECT COUNT(DISTINCT scope_hash) AS count FROM ${RDF_QUERY_RESULT_CACHE_TABLE}`),
      maxEntries: this.queryResultCacheMaxEntries(),
      ttlMs: this.queryResultCacheTtlMs(),
      ...this.queryResultCacheCounters,
      payloadBytes: await this.cachePayloadBytes(RDF_QUERY_RESULT_CACHE_TABLE),
      maxPayloadBytes: this.queryResultCacheMaxBytes(),
      tableBytes: sumSpaceObjects(spaceObjects, 'table'),
      indexBytes: sumSpaceObjects(spaceObjects, 'index'),
      totalBytes: spaceObjects.reduce((sum, object) => sum + object.bytes, 0),
      spaceObjects,
    };
  }

  private async materializedResultCacheStats(): Promise<RdfMaterializedResultCacheStats> {
    const spaceObjects = await this.collectCacheSpaceObjects(RDF_MATERIALIZED_RESULT_CACHE_TABLE);
    return {
      entryCount: await this.scalarCount(`SELECT COUNT(*) AS count FROM ${RDF_MATERIALIZED_RESULT_CACHE_TABLE}`),
      scopeCount: await this.scalarCount(`SELECT COUNT(DISTINCT scope_hash) AS count FROM ${RDF_MATERIALIZED_RESULT_CACHE_TABLE}`),
      maxEntries: this.materializedResultCacheMaxEntries(),
      ttlMs: this.materializedResultCacheTtlMs(),
      ...this.materializedResultCacheCounters,
      payloadBytes: await this.cachePayloadBytes(RDF_MATERIALIZED_RESULT_CACHE_TABLE),
      maxPayloadBytes: this.materializedResultCacheMaxBytes(),
      tableBytes: sumSpaceObjects(spaceObjects, 'table'),
      indexBytes: sumSpaceObjects(spaceObjects, 'index'),
      totalBytes: spaceObjects.reduce((sum, object) => sum + object.bytes, 0),
      spaceObjects,
    };
  }

  private async accessControlOverrideStats(): Promise<RdfAccessControlOverrideIndexStats> {
    const spaceObjects = await this.collectCacheSpaceObjects(RDF_ACCESS_CONTROL_OVERRIDE_TABLE);
    return {
      entryCount: await this.scalarCount(`SELECT COUNT(*) AS count FROM ${RDF_ACCESS_CONTROL_OVERRIDE_TABLE}`),
      tableBytes: sumSpaceObjects(spaceObjects, 'table'),
      indexBytes: sumSpaceObjects(spaceObjects, 'index'),
      totalBytes: spaceObjects.reduce((sum, object) => sum + object.bytes, 0),
    };
  }

  private derivedCacheStats(
    queryResultCache: RdfQueryResultCacheStats,
    materializedResultCache: RdfMaterializedResultCacheStats,
    queryTemplateCache: RdfQueryTemplateCacheStats,
    scopeStats: PgDerivedCacheScopeStats,
  ): RdfDerivedCacheStats {
    const cacheBytes = queryResultCache.payloadBytes
      + materializedResultCache.payloadBytes
      + queryTemplateCache.totalBytes;
    const maxCacheBytes = this.derivedCacheMaxBytes();
    const maxScopeBytes = this.derivedCacheScopeMaxBytes();
    return {
      cacheBytes,
      maxCacheBytes,
      cachePressure: bytePressure(cacheBytes, maxCacheBytes),
      maxScopeBytes,
      scopeVersionCount: scopeStats.scopeVersionCount,
      scopeEntries: scopeStats.scopeEntries,
      largestScopeBytes: scopeStats.largestScopeBytes,
      largestScopePressure: bytePressure(scopeStats.largestScopeBytes, maxScopeBytes),
      ...(scopeStats.largestScopeHash ? { largestScopeHash: scopeStats.largestScopeHash } : {}),
      ...(scopeStats.largestScopeFactsDataVersion !== undefined
        ? { largestScopeFactsDataVersion: scopeStats.largestScopeFactsDataVersion }
        : {}),
      evictionCount: this.derivedCacheEvictionCount(),
      evictions: { ...this.derivedCacheEvictions },
      queryResultPayloadBytes: queryResultCache.payloadBytes,
      materializedResultPayloadBytes: materializedResultCache.payloadBytes,
      queryTemplateBytes: queryTemplateCache.totalBytes,
    };
  }

  private recordDerivedCacheEviction(cause: keyof RdfDerivedCacheEvictionStats, count = 1): void {
    if (count <= 0) {
      return;
    }
    this.derivedCacheEvictions[cause] += count;
  }

  private recordQueryResultCacheCounter(kind: PgCacheCounterKind, count = 1): void {
    if (count <= 0) {
      return;
    }
    this.queryResultCacheCounters[kind] += count;
  }

  private recordMaterializedResultCacheCounter(kind: PgCacheCounterKind, count = 1): void {
    if (count <= 0) {
      return;
    }
    this.materializedResultCacheCounters[kind] += count;
  }

  private derivedCacheEvictionCount(): number {
    return Object.values(this.derivedCacheEvictions).reduce((sum, count) => sum + count, 0);
  }

  private async derivedCacheScopeStats(options: RdfDerivedCacheScopeStatsOptions = {}): Promise<PgDerivedCacheScopeStats> {
    const scopeOptions = normalizeDerivedCacheScopeStatsOptions(options);
    const params: unknown[] = [];
    const filters: string[] = [];
    const addParam = (value: unknown): string => {
      params.push(value);
      return `$${params.length}`;
    };
    if (scopeOptions.query) {
      const queryParam = addParam(sqlLikeContains(scopeOptions.query));
      filters.push(`LOWER(
        COALESCE(scope_hash, '') || ' ' ||
        COALESCE(scope_shape, '') || ' ' ||
        COALESCE(scope_principal, '') || ' ' ||
        COALESCE(scope_base_path, '') || ' ' ||
        COALESCE(scope_mode, '') || ' ' ||
        COALESCE(scope_authorization_model, '') || ' ' ||
        COALESCE(scope_permission_version, '')
      ) LIKE ${queryParam} ESCAPE '\\'`);
    }
    if (scopeOptions.principal) {
      filters.push(`scope_principal = ${addParam(scopeOptions.principal)}`);
    }
    if (scopeOptions.basePath) {
      filters.push(`scope_base_path = ${addParam(scopeOptions.basePath)}`);
    }
    if (scopeOptions.mode) {
      filters.push(`scope_mode = ${addParam(scopeOptions.mode)}`);
    }
    if (scopeOptions.authorizationModel) {
      filters.push(`scope_authorization_model = ${addParam(scopeOptions.authorizationModel)}`);
    }
    if (scopeOptions.permissionVersion) {
      filters.push(`scope_permission_version = ${addParam(scopeOptions.permissionVersion)}`);
    }
    const whereClause = filters.length > 0 ? `WHERE ${filters.join(' AND ')}` : '';
    const limitParam = addParam(scopeOptions.limit);
    const rows = await this.requireExecutor().query<{
      scope_hash: string;
      facts_data_version: number | string;
      payload_bytes: number | string;
      query_result_payload_bytes: number | string;
      materialized_result_payload_bytes: number | string;
      query_result_entries: number | string;
      materialized_result_entries: number | string;
      scope_shape: string | null;
      scope_principal: string | null;
      scope_base_path: string | null;
      scope_mode: string | null;
      scope_authorization_model: string | null;
      scope_permission_version: string | null;
      scope_version_count: number | string;
    }>(`
      WITH scoped_cache AS (
        SELECT
          'query-result' AS kind,
          scope_hash,
          facts_data_version,
          scope_shape,
          scope_principal,
          scope_base_path,
          scope_mode,
          scope_authorization_model,
          scope_permission_version,
          OCTET_LENGTH(result_json) AS payload_bytes
        FROM ${RDF_QUERY_RESULT_CACHE_TABLE}
        UNION ALL
        SELECT
          'materialized-result' AS kind,
          scope_hash,
          facts_data_version,
          scope_shape,
          scope_principal,
          scope_base_path,
          scope_mode,
          scope_authorization_model,
          scope_permission_version,
          OCTET_LENGTH(result_json) AS payload_bytes
        FROM ${RDF_MATERIALIZED_RESULT_CACHE_TABLE}
      ),
      filtered_scope AS (
        SELECT *
        FROM scoped_cache
        ${whereClause}
      ),
      scope_versions AS (
        SELECT
          scope_hash,
          facts_data_version,
          MAX(scope_shape) AS scope_shape,
          MAX(scope_principal) AS scope_principal,
          MAX(scope_base_path) AS scope_base_path,
          MAX(scope_mode) AS scope_mode,
          MAX(scope_authorization_model) AS scope_authorization_model,
          MAX(scope_permission_version) AS scope_permission_version,
          SUM(payload_bytes) AS payload_bytes,
          SUM(CASE WHEN kind = 'query-result' THEN payload_bytes ELSE 0 END) AS query_result_payload_bytes,
          SUM(CASE WHEN kind = 'materialized-result' THEN payload_bytes ELSE 0 END) AS materialized_result_payload_bytes,
          SUM(CASE WHEN kind = 'query-result' THEN 1 ELSE 0 END) AS query_result_entries,
          SUM(CASE WHEN kind = 'materialized-result' THEN 1 ELSE 0 END) AS materialized_result_entries
        FROM filtered_scope
        GROUP BY scope_hash, facts_data_version
      )
      SELECT
        *,
        COUNT(*) OVER () AS scope_version_count
      FROM scope_versions
      ORDER BY payload_bytes DESC, scope_hash ASC, facts_data_version DESC
      LIMIT ${limitParam}
    `, params);
    const largest = rows[0];
    const scopeEntries = rows.map((row) => ({
      scopeHash: row.scope_hash,
      factsDataVersion: Number(row.facts_data_version),
      payloadBytes: Number(row.payload_bytes ?? 0) || 0,
      queryResultPayloadBytes: Number(row.query_result_payload_bytes ?? 0) || 0,
      materializedResultPayloadBytes: Number(row.materialized_result_payload_bytes ?? 0) || 0,
      queryResultEntries: Number(row.query_result_entries ?? 0) || 0,
      materializedResultEntries: Number(row.materialized_result_entries ?? 0) || 0,
      ...(row.scope_shape ? { scopeShape: row.scope_shape } : {}),
      ...(row.scope_principal ? { principal: row.scope_principal } : {}),
      ...(row.scope_base_path ? { basePath: row.scope_base_path } : {}),
      ...(row.scope_mode ? { mode: row.scope_mode } : {}),
      ...(row.scope_authorization_model ? { authorizationModel: row.scope_authorization_model } : {}),
      ...(row.scope_permission_version ? { permissionVersion: row.scope_permission_version } : {}),
    }));
    return {
      scopeVersionCount: Number(largest?.scope_version_count ?? 0) || 0,
      scopeEntries,
      largestScopeBytes: largest ? Number(largest.payload_bytes ?? 0) || 0 : 0,
      ...(largest ? { largestScopeHash: largest.scope_hash } : {}),
      ...(largest ? { largestScopeFactsDataVersion: Number(largest.facts_data_version) } : {}),
    };
  }

  private async cachePayloadBytes(tableName: string): Promise<number> {
    return this.scalarCount(`SELECT COALESCE(SUM(OCTET_LENGTH(result_json)), 0) AS count FROM ${tableName}`);
  }

  private async collectCacheSpaceObjects(tableName: string): Promise<RdfIndexSpaceObject[]> {
    try {
      const rows = await this.requireExecutor().query<{
        name: string;
        kind: 'table' | 'index';
        table_name: string | null;
        bytes: number;
      }>(`
        SELECT
          rel.relname AS name,
          CASE WHEN rel.relkind = 'i' THEN 'index' ELSE 'table' END AS kind,
          tbl.relname AS table_name,
          pg_total_relation_size(rel.oid) AS bytes
        FROM pg_class rel
        JOIN pg_namespace namespace ON namespace.oid = rel.relnamespace
        LEFT JOIN pg_index idx ON idx.indexrelid = rel.oid
        LEFT JOIN pg_class tbl ON tbl.oid = idx.indrelid
        WHERE rel.relkind IN ('r', 'i')
          AND (rel.relname = '${tableName}' OR tbl.relname = '${tableName}')
        ORDER BY rel.relname
      `);
      return rows.map((row) => ({
        name: row.name,
        kind: row.kind,
        ...(row.table_name && row.table_name !== row.name ? { tableName: row.table_name } : {}),
        bytes: Number(row.bytes ?? 0),
        pages: 0,
        estimated: false,
      }));
    } catch {
      const rows = await this.scalarCount(`SELECT COUNT(*) AS count FROM ${tableName}`).catch(() => 0);
      const bytes = Math.max(4096, rows * 512);
      return [{
        name: tableName,
        kind: 'table',
        bytes,
        pages: Math.max(1, Math.ceil(bytes / 4096)),
        estimated: true,
      }];
    }
  }

  private async collectSpaceObjects(derived: boolean): Promise<RdfIndexSpaceObject[]> {
    try {
      const rows = await this.requireExecutor().query<{
        name: string;
        kind: 'table' | 'index';
        table_name: string | null;
        bytes: number;
      }>(`
        SELECT
          rel.relname AS name,
          CASE WHEN rel.relkind = 'i' THEN 'index' ELSE 'table' END AS kind,
          tbl.relname AS table_name,
          pg_total_relation_size(rel.oid) AS bytes
        FROM pg_class rel
        LEFT JOIN pg_index idx ON idx.indexrelid = rel.oid
        LEFT JOIN pg_class tbl ON tbl.oid = idx.indrelid
        WHERE rel.relkind IN ('r', 'i')
          AND ${derived
            ? "namespace.nspname = 'xpod_rdf' AND (rel.relname LIKE 'rdf_stats_%' OR tbl.relname LIKE 'rdf_stats_%')"
            : `namespace.nspname = current_schema() AND (rel.relname LIKE 'rdf_%' OR tbl.relname LIKE 'rdf_%')
              AND rel.relname <> '${RDF_QUERY_RESULT_CACHE_TABLE}'
              AND COALESCE(tbl.relname, '') <> '${RDF_QUERY_RESULT_CACHE_TABLE}'
              AND rel.relname <> '${RDF_MATERIALIZED_RESULT_CACHE_TABLE}'
              AND COALESCE(tbl.relname, '') <> '${RDF_MATERIALIZED_RESULT_CACHE_TABLE}'
              AND rel.relname <> '${RDF_ACCESS_CONTROL_OVERRIDE_TABLE}'
              AND COALESCE(tbl.relname, '') <> '${RDF_ACCESS_CONTROL_OVERRIDE_TABLE}'`}
        ORDER BY rel.relname
      `);
      return rows.map((row) => ({
        name: row.name,
        kind: row.kind,
        ...(row.table_name && row.table_name !== row.name ? { tableName: row.table_name } : {}),
        bytes: Number(row.bytes ?? 0),
        pages: 0,
        estimated: false,
      }));
    } catch {
      const tables = derived
        ? [...RDF_SHARED_PLANNER_STATS_TABLES]
        : ['rdf_terms', 'rdf_sources', RDF_DIRTY_SOURCE_TABLE, RDF_MAINTENANCE_LEASE_TABLE, RDF_FACTS_TABLE, 'rdf_index_metadata'];
      const rows = await Promise.all(tables.map(async (table) => ({
        name: table,
        kind: 'table' as const,
        rows: await this.scalarCount(`SELECT COUNT(*) AS count FROM ${table}`).catch(() => 0),
      })));
      return rows.map((row) => ({
        name: row.name,
        kind: row.kind,
        bytes: Math.max(4096, row.rows * 128),
        pages: Math.max(1, Math.ceil(Math.max(4096, row.rows * 128) / 4096)),
        estimated: true,
      }));
    }
  }

  private requireExecutor(): AsyncSqlExecutor {
    if (!this.executor) {
      throw new Error('PostgresRdfEngine is not open');
    }
    return this.executor;
  }

  private async initializeStatisticsStore(): Promise<void> {
    const rows = await this.requireExecutor().query<{ statistics_table: string | null }>(
      "SELECT to_regclass('xpod_rdf.rdf_stats_versions')::text AS statistics_table",
    );
    if (!rows[0]?.statistics_table) {
      this.statisticsStore = null;
      return;
    }
    await this.requireExecutor().query('SELECT xpod_rdf.ensure_statistics_triggers()');
    const state = await this.requireExecutor().query<{ fact_count: number | string; version_count: number | string }>(`
      SELECT
        (SELECT COUNT(*) FROM rdf_quads) AS fact_count,
        (SELECT COUNT(*) FROM xpod_rdf.rdf_stats_versions) AS version_count
    `);
    if (Number(state[0]?.fact_count ?? 0) > 0 && Number(state[0]?.version_count ?? 0) === 0) {
      await this.requireExecutor().query('SELECT xpod_rdf.rebuild_statistics(NULL)');
    }
    this.statisticsStore = new PostgresRdfStatisticsStore(this.requireExecutor());
  }

  private requireTextIndex(): RdfTextIndexLike {
    if (!this.textIndex) {
      throw new Error('RdfQuery textSearch requires a configured RdfTextIndex');
    }
    return this.textIndex;
  }

  private requireVectorIndex(): RdfVectorIndexLike {
    if (!this.vectorIndex) {
      throw new Error('RdfQuery vectorSearch requires a configured RdfVectorIndex');
    }
    return this.vectorIndex;
  }

  private assertSearchIndexesConfigured(query: RdfQuery): void {
    if ((query.textSearch?.length ?? 0) > 0 && !this.textIndex) {
      throw new Error('RdfQuery textSearch requires a configured RdfTextIndex');
    }
    if ((query.vectorSearch?.length ?? 0) > 0 && !this.vectorIndex) {
      throw new Error('RdfQuery vectorSearch requires a configured RdfVectorIndex');
    }
  }

  private requireDictionary(): PostgresRdfTermDictionary {
    if (!this.termDictionary) {
      throw new Error('PostgresRdfEngine term dictionary is not initialized');
    }
    return this.termDictionary;
  }

  private requiredTerm(termMap: Map<number, Term>, id: number): Term {
    const term = termMap.get(id);
    if (!term) {
      throw new Error(`RDF term not found while reading quad row: ${id}`);
    }
    return term;
  }

  private async openExecutor(): Promise<void> {
    if (this.executor) {
      return;
    }
    if (this.pgOptions.pool) {
      this.pgPool = this.pgOptions.pool;
      this.sharedPoolConfig = null;
      this.executor = new PgPoolExecutor(this.pgPool, undefined, this.copyFromRowsStats);
      return;
    }

    if (this.pgOptions.driver === 'pglite') {
      this.pglite = await openPglite(this.pgOptions.dataDir);
      this.executor = new PgliteExecutor(this.pglite);
      return;
    }

    this.sharedPoolConfig = {
      connectionString: this.pgOptions.connectionString,
      host: this.pgOptions.host,
      port: this.pgOptions.port,
      database: this.pgOptions.database,
      user: this.pgOptions.user,
      password: this.pgOptions.password,
      options: POSTGRES_RDF_SESSION_OPTIONS,
    };
    this.pgPool = getSharedPool(this.sharedPoolConfig);
    this.executor = new PgPoolExecutor(this.pgPool, undefined, this.copyFromRowsStats);
  }
}

function restoreRow<T>(row: T): T {
  if (!row || typeof row !== 'object') {
    return row;
  }
  const restored: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(row as Record<string, unknown>)) {
    restored[key] = restoreValue(key, value);
  }
  return restored as T;
}

function emptyDerivedCacheEvictionStats(): RdfDerivedCacheEvictionStats {
  return {
    factsVersion: 0,
    ttl: 0,
    maxEntries: 0,
    payloadBytes: 0,
    scopeBytes: 0,
    totalBytes: 0,
    templateTtl: 0,
    templateMaxEntries: 0,
    templateBytes: 0,
  };
}

function emptyPgCacheCounterStats(): PgCacheCounterStats {
  return {
    hitCount: 0,
    missCount: 0,
    refreshCount: 0,
    storeCount: 0,
    bypassCount: 0,
    disabledCount: 0,
  };
}

function cloneQueryCacheExplain<T extends RdfQueryCacheExplain>(cache: T): T {
  return { ...cache };
}

function clonePlannerHistogramHint(hint: RdfQueryPlannerHistogramHint): RdfQueryPlannerHistogramHint {
  return {
    ...hint,
    ...(hint.subject ? { subject: { ...hint.subject } } : {}),
    ...(hint.predicate ? { predicate: { ...hint.predicate } } : {}),
    ...(hint.object ? { object: { ...hint.object } } : {}),
    ...(hint.graph ? { graph: { ...hint.graph } } : {}),
  };
}

function bytePressure(bytes: number, maxBytes: number): number {
  return maxBytes > 0 ? bytes / maxBytes : 0;
}

function normalizeDerivedCacheScopeStatsOptions(
  options: RdfDerivedCacheScopeStatsOptions,
): Required<RdfDerivedCacheScopeStatsOptions> {
  const limit = Number.isFinite(options.limit)
    ? Math.min(MAX_DERIVED_CACHE_SCOPE_STATS_ENTRIES, Math.max(1, Math.floor(Number(options.limit))))
    : DEFAULT_DERIVED_CACHE_SCOPE_STATS_MAX_ENTRIES;
  return {
    query: normalizeStatsFilterText(options.query),
    principal: normalizeStatsFilterText(options.principal),
    basePath: normalizeStatsFilterText(options.basePath),
    mode: normalizeStatsFilterText(options.mode),
    authorizationModel: normalizeStatsFilterText(options.authorizationModel),
    permissionVersion: normalizeStatsFilterText(options.permissionVersion),
    limit,
  };
}

function normalizeStatsFilterText(value: string | undefined): string {
  return value?.trim().slice(0, 512) ?? '';
}

function sqlLikeContains(value: string): string {
  return `%${value.toLowerCase().replace(/[\\%_]/g, (match) => `\\${match}`)}%`;
}

function addPgParam(params: unknown[], value: unknown): string {
  params.push(value);
  return `$${params.length}`;
}

function normalizeSchemaExplorerOptions(options: RdfSchemaExplorerOptions): PgNormalizedSchemaExplorerOptions {
  const limit = Number.isFinite(options.limit)
    ? Math.min(100, Math.max(1, Math.floor(Number(options.limit))))
    : 20;
  return {
    query: options.query?.trim().slice(0, 512).toLowerCase() ?? '',
    graphPrefix: options.graphPrefix?.trim().slice(0, 2048) ?? '',
    limit,
  };
}

function schemaTermConditions(
  termAlias: string,
  options: PgNormalizedSchemaExplorerOptions,
  params: unknown[],
  includeGraphPrefix: boolean,
): string[] {
  const conditions: string[] = [];
  if (options.query) {
    conditions.push(`LOWER(${termAlias}.value) LIKE ${addPgParam(params, sqlLikeContains(options.query))} ESCAPE '\\'`);
  }
  if (includeGraphPrefix && options.graphPrefix) {
    conditions.push(`${termAlias}.value LIKE ${addPgParam(params, `${options.graphPrefix}%`)}`);
  }
  return conditions;
}

function appendSchemaGraphPrefixCondition(
  quadAlias: string,
  graphAlias: string,
  options: PgNormalizedSchemaExplorerOptions,
  conditions: string[],
  params: unknown[],
): string {
  if (!options.graphPrefix) {
    return '';
  }
  conditions.push(`${graphAlias}.value LIKE ${addPgParam(params, `${options.graphPrefix}%`)}`);
  return `JOIN rdf_terms ${graphAlias} ON ${graphAlias}.id = ${quadAlias}.graph_id`;
}

function normalizePathSearchOptions(options: RdfBoundedPathSearchOptions): PgNormalizedPathSearchOptions {
  const maxDepth = Number.isFinite(options.maxDepth)
    ? Math.min(8, Math.max(1, Math.floor(Number(options.maxDepth))))
    : 3;
  const maxPaths = Number.isFinite(options.maxPaths)
    ? Math.min(500, Math.max(1, Math.floor(Number(options.maxPaths))))
    : 50;
  return {
    direction: options.direction ?? 'out',
    graphPrefix: options.graphPrefix?.trim().slice(0, 2048) ?? '',
    maxDepth,
    maxPaths,
  };
}

function emptyPathSearchResult(maxDepth: number): RdfBoundedPathSearchResult {
  return {
    paths: [],
    truncated: false,
    scannedEdges: 0,
    maxDepth,
  };
}

function pathTraversalCandidates(
  row: PgPathEdgeRow,
  currentId: number,
  direction: PgNormalizedPathSearchOptions['direction'],
): Array<{ nextId: number; direction: RdfPathEdgeDirection }> {
  const candidates: Array<{ nextId: number; direction: RdfPathEdgeDirection }> = [];
  if ((direction === 'out' || direction === 'both') && row.subject_id === currentId) {
    candidates.push({ nextId: row.object_id, direction: 'out' });
  }
  if ((direction === 'in' || direction === 'both') && row.object_id === currentId) {
    candidates.push({ nextId: row.subject_id, direction: 'in' });
  }
  return candidates;
}

function compareDerivedCacheCandidates(left: PgDerivedCacheCandidate, right: PgDerivedCacheCandidate): number {
  return right.lastUsedAtMs - left.lastUsedAtMs
    || right.createdAtMs - left.createdAtMs
    || right.cacheKey.localeCompare(left.cacheKey)
    || right.kind.localeCompare(left.kind)
    || (right.scopeHash ?? '').localeCompare(left.scopeHash ?? '');
}

function stableRdfQueryShape(query: RdfQuery): string {
  const { cache, ...semanticQuery } = query;
  return JSON.stringify(normalizeQueryCacheValue(semanticQuery));
}

function stableRdfQueryTemplateShape(query: RdfQuery): string {
  const { cache, ...semanticQuery } = query;
  return JSON.stringify(normalizeQueryTemplateValue({
    ...semanticQuery,
    cacheScope: rdfQueryCacheScope(query),
  }));
}

function rdfQueryCacheScope(query: RdfQuery): string {
  return resolveRdfQueryCacheScope(query.cache?.scope).shape;
}

function resolveRdfQueryCacheScope(scope?: RdfQueryCacheScope): PgResolvedQueryCacheScope {
  const normalized = normalizeRdfQueryCacheScope(scope ?? 'default');
  const shape = typeof normalized === 'string'
    ? normalized
    : JSON.stringify(normalizeQueryCacheValue(normalized));
  const descriptors = collectRdfQueryCacheScopeDescriptors(scope);
  return {
    shape,
    hash: rdfQueryCacheScopeHash(shape),
    principal: lastDescriptorString(descriptors, 'principal'),
    basePath: lastDescriptorString(descriptors, 'basePath'),
    mode: lastDescriptorString(descriptors, 'mode'),
    authorizationModel: lastDescriptorString(descriptors, 'authorizationModel'),
    permissionVersion: lastDescriptorString(descriptors, 'permissionVersion'),
    allowedGraphUrls: descriptorStringArray(descriptors, 'allowedGraphUrls'),
    deniedGraphUrls: descriptorStringArray(descriptors, 'deniedGraphUrls'),
    deniedGraphPrefixes: descriptorStringArray(descriptors, 'deniedGraphPrefixes'),
    allowedSourceUrls: descriptorStringArray(descriptors, 'allowedSourceUrls'),
    deniedSourceUrls: descriptorStringArray(descriptors, 'deniedSourceUrls'),
    deniedSourcePrefixes: descriptorStringArray(descriptors, 'deniedSourcePrefixes'),
  };
}

function rdfQueryCacheScopeHash(scopeShape: string): string {
  return createHash('sha256')
    .update('rdf-query-cache-scope')
    .update('\0')
    .update(scopeShape)
    .digest('hex');
}

function normalizeRdfQueryCacheScope(scope: RdfQueryCacheScope): unknown {
  if (typeof scope === 'string') {
    return scope;
  }
  if (Array.isArray(scope)) {
    return scope.map((entry) => normalizeRdfQueryCacheScope(entry));
  }
  return Object.fromEntries(Object.entries({
    principal: scope.principal,
    basePath: scope.basePath,
    mode: scope.mode,
    authorizationModel: scope.authorizationModel,
    permissionVersion: scope.permissionVersion === undefined ? undefined : String(scope.permissionVersion),
    allowedGraphUrls: sortedOptional(scope.allowedGraphUrls),
    deniedGraphUrls: sortedOptional(scope.deniedGraphUrls),
    deniedGraphPrefixes: sortedOptional(scope.deniedGraphPrefixes),
    allowedSourceUrls: sortedOptional(scope.allowedSourceUrls),
    deniedSourceUrls: sortedOptional(scope.deniedSourceUrls),
    deniedSourcePrefixes: sortedOptional(scope.deniedSourcePrefixes),
    components: scope.components?.map((component) => normalizeRdfQueryCacheScope(component)),
  }).filter(([, value]) => value !== undefined));
}

function collectRdfQueryCacheScopeDescriptors(scope?: RdfQueryCacheScope): RdfQueryCacheScopeDescriptor[] {
  if (!scope || typeof scope === 'string') {
    return [];
  }
  if (Array.isArray(scope)) {
    return scope.flatMap((entry) => collectRdfQueryCacheScopeDescriptors(entry));
  }
  return [
    ...(scope.components?.flatMap((entry) => collectRdfQueryCacheScopeDescriptors(entry)) ?? []),
    scope,
  ];
}

function sortedOptional(values?: string[]): string[] | undefined {
  return values === undefined ? undefined : [...values].sort();
}

function lastDescriptorString(
  descriptors: RdfQueryCacheScopeDescriptor[],
  key: keyof Pick<
    RdfQueryCacheScopeDescriptor,
    'principal' | 'basePath' | 'mode' | 'authorizationModel' | 'permissionVersion'
  >,
): string | null {
  for (let i = descriptors.length - 1; i >= 0; i -= 1) {
    const value = descriptors[i][key];
    if (value !== undefined) {
      return String(value);
    }
  }
  return null;
}

function descriptorStringArray(
  descriptors: RdfQueryCacheScopeDescriptor[],
  key: keyof Pick<
    RdfQueryCacheScopeDescriptor,
    | 'allowedGraphUrls'
    | 'deniedGraphUrls'
    | 'deniedGraphPrefixes'
    | 'allowedSourceUrls'
    | 'deniedSourceUrls'
    | 'deniedSourcePrefixes'
  >,
): string[] | null {
  const values = uniqueStrings(descriptors.flatMap((descriptor) => descriptor[key] ?? []));
  return values.length > 0 ? values.sort() : null;
}

function queryResultCacheKey(queryShape: string): string {
  return createHash('sha256')
    .update(`rdf-query-result-cache:${RDF_QUERY_RESULT_CACHE_KEY_VERSION}`)
    .update('\0')
    .update(queryShape)
    .digest('hex');
}

function normalizeMaterializedResultConfig(
  configured: string | RdfQueryMaterializedResultOptions,
): RdfQueryMaterializedResultOptions {
  if (typeof configured === 'string') {
    return { key: configured };
  }
  return {
    key: configured.key,
    ...(configured.version !== undefined ? { version: String(configured.version) } : {}),
    ...(configured.ttlMs !== undefined ? { ttlMs: configured.ttlMs } : {}),
  };
}

function materializedResultConfigTtlMs(configured?: string | RdfQueryMaterializedResultOptions): number | undefined {
  return typeof configured === 'object' && configured !== null ? configured.ttlMs : undefined;
}

function materializedResultCacheKey(materializedShape: string): string {
  return createHash('sha256')
    .update(`rdf-materialized-result-cache:${RDF_MATERIALIZED_RESULT_CACHE_KEY_VERSION}`)
    .update('\0')
    .update(materializedShape)
    .digest('hex');
}

function queryTemplateCacheKey(templateShape: string): string {
  return createHash('sha256')
    .update(`rdf-query-template-cache:${RDF_QUERY_TEMPLATE_CACHE_KEY_VERSION}`)
    .update('\0')
    .update(templateShape)
    .digest('hex');
}

function materializedResultTemplatePlanMarker(template: PgQueryTemplateResolution): string {
  return template.templateKey === 'disabled'
    ? 'PostgresMaterializedResultTemplate(disabled)'
    : `PostgresMaterializedResultTemplate(${shortCacheKey(template.templateKey)})`;
}

function compiledSqlPhysicalShape(compiled: {
  sql: string;
  countSql?: string;
  indexChoice: string;
  variableAliases: Map<string, string>;
}): string {
  return JSON.stringify({
    sql: normalizeSqlShape(compiled.sql),
    ...(compiled.countSql ? { countSql: normalizeSqlShape(compiled.countSql) } : {}),
    indexChoice: compiled.indexChoice,
    variableAliases: [...compiled.variableAliases.entries()],
  });
}

function normalizeSqlShape(sql: string): string {
  return sql.replace(/\s+/g, ' ').trim();
}

function shortCacheKey(cacheKey: string): string {
  return cacheKey.slice(0, 12);
}

function normalizeQueryCacheValue(value: unknown): unknown {
  if (isTerm(value as any)) {
    return { $term: termToId(value as any) };
  }
  if (Array.isArray(value)) {
    return value.map((entry) => normalizeQueryCacheValue(entry));
  }
  if (!value || typeof value !== 'object') {
    return value;
  }
  return Object.fromEntries(Object.entries(value as Record<string, unknown>)
    .filter(([, entry]) => entry !== undefined)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([key, entry]) => [key, normalizeQueryCacheValue(entry)]));
}

function normalizeQueryTemplateValue(value: unknown, key = ''): unknown {
  if (isTerm(value as any)) {
    return rdfTermTemplate(value as any);
  }
  if (Array.isArray(value)) {
    if (key === 'embedding') {
      return { $vector: value.length };
    }
    return value.map((entry) => normalizeQueryTemplateValue(entry, key));
  }
  if (!value || typeof value !== 'object') {
    return shouldMaskQueryTemplateScalar(key) ? scalarTemplate(value) : value;
  }
  return Object.fromEntries(Object.entries(value as Record<string, unknown>)
    .filter(([, entry]) => entry !== undefined)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([entryKey, entry]) => [entryKey, normalizeQueryTemplateValue(entry, entryKey)]));
}

function rdfTermTemplate(term: Term): unknown {
  switch (term.termType) {
    case 'NamedNode':
    case 'BlankNode':
    case 'DefaultGraph':
      return { $term: term.termType };
    case 'Literal':
      return {
        $term: 'Literal',
        datatype: term.datatype?.value ?? XSD_STRING,
        language: term.language || undefined,
      };
    case 'Variable':
      return { $term: 'Variable' };
    case 'Quad':
      return { $term: 'Quad' };
    default: {
      const exhaustive: never = term;
      return { $term: String(exhaustive) };
    }
  }
}

function shouldMaskQueryTemplateScalar(key: string): boolean {
  return [
    '$contains',
    '$endsWith',
    '$eq',
    '$gt',
    '$gte',
    '$lt',
    '$lte',
    '$ne',
    '$startsWith',
    'content',
    'embedding',
    'localPath',
    'query',
    'source',
    'sourcePrefix',
    'threshold',
    'value',
    'values',
    'workspace',
  ].includes(key);
}

function scalarTemplate(value: unknown): unknown {
  if (value === null) {
    return { $scalar: 'null' };
  }
  return { $scalar: typeof value };
}

function serializeQueryResult(result: RdfQueryResult): string {
  const payload: SerializedRdfQueryResult = {
    bindings: result.bindings.map(serializeBinding),
    sourcePlan: result.metrics.plan,
    sourceIndexChoices: result.metrics.indexChoices,
    ...(result.count !== undefined ? { count: result.count } : {}),
  };
  return JSON.stringify(payload);
}

function serializeBinding(binding: RdfBindingRow): Record<string, SerializedRdfTerm> {
  return Object.fromEntries(Object.entries(binding)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([key, term]) => [key, serializeTerm(term)]));
}

function serializeTerm(term: Term): SerializedRdfTerm {
  switch (term.termType) {
    case 'NamedNode':
      return { termType: 'NamedNode', value: term.value };
    case 'BlankNode':
      return { termType: 'BlankNode', value: term.value };
    case 'DefaultGraph':
      return { termType: 'DefaultGraph', value: '' };
    case 'Literal':
      return {
        termType: 'Literal',
        value: term.value,
        ...(term.language ? { language: term.language } : {}),
        datatype: term.datatype?.value ?? XSD_STRING,
      };
    case 'Variable':
      throw new Error(`Cannot cache RDF variable term: ${term.value}`);
    case 'Quad':
      throw new Error('Cannot cache nested RDF-star quads');
    default: {
      const exhaustive: never = term;
      throw new Error(`Unsupported RDF term in query result cache: ${String(exhaustive)}`);
    }
  }
}

function deserializeQueryResultBindings(bindings: SerializedRdfQueryResult['bindings']): RdfBindingRow[] {
  return bindings.map((binding) => Object.fromEntries(Object.entries(binding)
    .map(([key, term]) => [key, deserializeTerm(term)])));
}

function deserializeTerm(term: SerializedRdfTerm): Term {
  switch (term.termType) {
    case 'NamedNode':
      return DataFactory.namedNode(term.value) as Term;
    case 'BlankNode':
      return DataFactory.blankNode(term.value) as Term;
    case 'DefaultGraph':
      return DataFactory.defaultGraph() as Term;
    case 'Literal':
      if (term.language) {
        return DataFactory.literal(term.value, term.language) as Term;
      }
      return DataFactory.literal(term.value, DataFactory.namedNode(term.datatype ?? XSD_STRING)) as Term;
    default: {
      const exhaustive: never = term.termType;
      throw new Error(`Unsupported cached RDF term type: ${String(exhaustive)}`);
    }
  }
}

function stripMaterializedViewBuildCache(query: RdfQuery): RdfQuery {
  const cache = {
    ...(query.cache ?? {}),
    mode: 'bypass' as const,
  };
  delete cache.materialized;
  return {
    ...query,
    cache,
  };
}

function normalizeMaterializedViewKey(key: string): string {
  const normalized = key.trim();
  if (!normalized) {
    throw new Error('RDF materialized view key must not be empty');
  }
  return normalized;
}

function normalizeMaterializedViewVersion(version: string | number | undefined): string {
  const normalized = version === undefined ? DEFAULT_RDF_MATERIALIZED_VIEW_VERSION : String(version).trim();
  if (!normalized) {
    throw new Error('RDF materialized view version must not be empty');
  }
  return normalized;
}

function normalizeMaterializedViewVariables(variables: string[]): string[] {
  const normalized = uniqueStrings(variables.map((variable) => variable.trim()).filter(Boolean));
  if (normalized.length === 0) {
    throw new Error('RDF materialized view requires at least one variable');
  }
  return normalized;
}

function inferBindingVariables(bindings: RdfBindingRow[]): string[] {
  return uniqueStrings(bindings.flatMap((binding) => Object.keys(binding))).sort();
}

function materializedViewCells(
  bindings: RdfBindingRow[],
  variables: string[],
): Array<{ rowIndex: number; variable: string; termJson: string }> {
  return bindings.flatMap((binding, rowIndex) => variables.flatMap((variable) => {
    const term = binding[variable];
    return term ? [{ rowIndex, variable, termJson: JSON.stringify(serializeTerm(term)) }] : [];
  }));
}

function bindingsFromMaterializedViewCells(rows: PgMaterializedViewCellRow[]): RdfBindingRow[] {
  const bindings = new Map<number, RdfBindingRow>();
  for (const row of rows) {
    const rowIndex = Number(row.row_index);
    const binding = bindings.get(rowIndex) ?? {};
    binding[row.variable] = deserializeTerm(JSON.parse(row.term_json) as SerializedRdfTerm);
    bindings.set(rowIndex, binding);
  }
  return [...bindings.entries()]
    .sort(([left], [right]) => left - right)
    .map(([, binding]) => binding);
}

function parsePgTextArray(value: string[] | string): string[] {
  if (Array.isArray(value)) {
    return value;
  }
  const trimmed = value.trim();
  if (!trimmed) {
    return [];
  }
  if (trimmed.startsWith('[')) {
    return JSON.parse(trimmed) as string[];
  }
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) {
    return [trimmed];
  }
  const body = trimmed.slice(1, -1);
  if (!body) {
    return [];
  }
  return body.split(',').map((entry) => entry.replace(/^"(.*)"$/, '$1').replace(/\\"/g, '"'));
}

function pgBoolean(value: boolean | string): boolean {
  return value === true || value === 't' || value === 'true';
}

function withQueryCachePlan(result: RdfQueryResult, ...markers: string[]): RdfQueryResult {
  return {
    ...result,
    metrics: {
      ...result.metrics,
      plan: [
        ...result.metrics.plan,
        ...markers,
      ],
    },
  };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

class NativeSparqlUnavailableError extends Error {}

function isMissingNativeSparqlCapability(error: unknown): boolean {
  const code = typeof error === 'object' && error !== null && 'code' in error
    ? String((error as { code?: unknown }).code ?? '')
    : '';
  if (code === '3F000' || code === '42883') {
    return true;
  }
  const message = errorMessage(error);
  return /schema ["']xpod_rdf["'] does not exist/i.test(message)
    || /function xpod_rdf\.native_sparql_capabilities\([^)]*\) does not exist/i.test(message);
}

function chunkArray<T>(values: T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let index = 0; index < values.length; index += size) {
    chunks.push(values.slice(index, index + size));
  }
  return chunks;
}

function restoreValue(key: string, value: unknown): unknown {
  if (typeof value !== 'string') {
    return value;
  }
  if (isIntegerResultKey(key) && /^-?\d+$/.test(value)) {
    return Number(value);
  }
  return fromPgSafe(value);
}

function isIntegerResultKey(key: string): boolean {
  return INTEGER_RESULT_KEYS.has(key) || INTEGER_ALIAS_RESULT_KEY.test(key);
}

function pgInteger(value: unknown): number | undefined {
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : undefined;
  }
  if (typeof value === 'string' && /^-?\d+$/.test(value)) {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return undefined;
}

function pgNumber(value: unknown): number | undefined {
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : undefined;
  }
  if (typeof value === 'string') {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return undefined;
}

function isVariable(value: RdfQueryTermPattern | undefined): value is { variable: string } {
  return Boolean(value && typeof value === 'object' && 'variable' in value);
}

function cardinalityTermFromQueryPattern(value: RdfQueryTermPattern | undefined): RdfCardinalityTerm | undefined {
  if (!value || isVariable(value) || !isTerm(value as any)) {
    return undefined;
  }
  const term = value as Term;
  const result: RdfCardinalityTerm = {
    value: term.value,
    kind: postgresRdfTermKind(term),
  };
  if (term.termType === 'Literal') {
    if (term.datatype.value) {
      result.datatype = term.datatype.value;
    }
    if (term.language) {
      result.language = term.language;
    }
  }
  return result;
}

function sameCardinalityTerm(left: RdfCardinalityTerm, right: RdfCardinalityTerm): boolean {
  return left.value === right.value
    && left.kind === right.kind
    && (left.datatype ?? '') === (right.datatype ?? '')
    && (left.language ?? '') === (right.language ?? '');
}

function variablesInPattern(pattern: RdfQueryPattern): string[] {
  return uniqueStrings(PATTERN_KEYS
    .map((key) => pattern[key])
    .filter(isVariable)
    .map((value) => value.variable));
}

function patternVariableKeys(pattern: RdfQueryPattern): Map<string, PgPatternKey[]> {
  const keys = new Map<string, PgPatternKey[]>();
  for (const key of PATTERN_KEYS) {
    const value = pattern[key];
    if (!isVariable(value)) {
      continue;
    }
    keys.set(value.variable, [...(keys.get(value.variable) ?? []), key]);
  }
  return keys;
}

function normalizeOptionalGroup(group: RdfQueryPattern[] | RdfOptionalQueryGroup): RdfOptionalQueryGroup {
  return Array.isArray(group) ? { patterns: group } : group;
}

function isPgSqlScanCompatiblePattern(pattern: QuintPattern): boolean {
  return isPgRdf3xCompatiblePattern(pattern);
}

function isPgRdf3xCompatiblePattern(pattern: QuintPattern): boolean {
  return PATTERN_KEYS.every((key) => {
    const value = pattern[key];
    if (!value || isTerm(value as any)) return true;
    if (value === null || typeof value !== 'object' || 'termType' in value) return false;
    const operators = value as Record<string, unknown>;
    const allowed = new Set<string>([
      '$eq',
      '$ne',
      '$in',
      '$notIn',
      '$termType',
      '$language',
      '$notLanguage',
      '$langMatches',
      '$datatype',
      '$notDatatype',
      ...(key === 'graph' ? ['$startsWith'] : []),
      ...(key === 'object' ? ['$gt', '$gte', '$lt', '$lte', '$contains', '$endsWith'] : []),
    ]);
    if (Object.keys(operators).length === 0 || Object.keys(operators).some((operator) => !allowed.has(operator))) return false;
    if (operators.$eq !== undefined && !isTerm(operators.$eq as any)) return false;
    if (operators.$ne !== undefined && !isTerm(operators.$ne as any)) return false;
    if (operators.$in !== undefined && (!Array.isArray(operators.$in) || operators.$in.length === 0 || !operators.$in.every((entry) => isTerm(entry as any)))) return false;
    if (operators.$notIn !== undefined && (!Array.isArray(operators.$notIn) || operators.$notIn.length === 0 || !operators.$notIn.every((entry) => isTerm(entry as any)))) return false;
    if (operators.$startsWith !== undefined && typeof operators.$startsWith !== 'string') return false;
    if (operators.$termType !== undefined && !['iri', 'blank', 'literal', 'numeric'].includes(operators.$termType as string)) return false;
    for (const languageOperator of ['$language', '$notLanguage', '$langMatches']) {
      if (operators[languageOperator] !== undefined && typeof operators[languageOperator] !== 'string') return false;
    }
    for (const datatypeOperator of ['$datatype', '$notDatatype']) {
      const datatype = operators[datatypeOperator];
      if (datatype !== undefined && (!isTerm(datatype as any) || (datatype as Term).termType !== 'NamedNode')) return false;
    }
    if (key === 'object') {
      for (const rangeOperator of ['$gt', '$gte', '$lt', '$lte']) {
        const value = operators[rangeOperator];
        if (value !== undefined && !isObjectRangeValue(value)) return false;
      }
      for (const textOperator of ['$contains', '$endsWith']) {
        if (operators[textOperator] !== undefined && typeof operators[textOperator] !== 'string') return false;
      }
    }
    return true;
  });
}

function isObjectRangeValue(value: unknown): boolean {
  return typeof value === 'number'
    ? Number.isFinite(value)
    : typeof value === 'string'
      ? true
      : isTerm(value as any);
}

function shouldUseMembershipSource(resolved: PgResolvedPattern): boolean {
  return resolved.ids.graph !== undefined
    || Boolean(resolved.idSets.graph?.length)
    || Boolean(resolved.excludedIdSets.graph?.length)
    || resolved.graphPrefix !== undefined;
}

function termKindsForPatternKey(key: PgPatternKey): RdfTermKind[] {
  switch (key) {
    case 'object':
      return ['iri', 'literal', 'blank'];
    case 'subject':
      return ['iri', 'blank'];
    case 'graph':
      return ['iri', 'default_graph'];
    case 'predicate':
      return ['iri'];
    default: {
      const exhaustive: never = key;
      throw new Error(`Unsupported RDF pattern key: ${exhaustive}`);
    }
  }
}

function escapeLikePattern(value: string): string {
  return value.replace(/[\\%_]/g, (char) => `\\${char}`);
}

function rangeSuffix(range: PgObjectRange): string {
  return `${range.min !== undefined ? (range.minInclusive ? '$gte' : '$gt') : ''}${range.max !== undefined ? (range.maxInclusive ? '$lte' : '$lt') : ''}`;
}

function describeScanOrder(options?: QueryOptions): string {
  const order = options?.order ?? [];
  const directions = 'orderDirections' in (options ?? {})
    ? ((options as QueryOptions & { orderDirections?: Array<'asc' | 'desc'> })?.orderDirections ?? [])
    : order.map(() => (options?.reverse ? 'desc' : 'asc'));
  return order.map((entry, index) => `${directions[index] ?? 'asc'}:${entry}`).join(',');
}

function describeQueryPattern(pattern: RdfQueryPattern): string {
  return PATTERN_KEYS
    .filter((key) => pattern[key])
    .map((key) => `${key}:${describeQueryPatternValue(pattern[key])}`)
    .join(',');
}

function describeQueryPatternValue(value: RdfQueryTermPattern | undefined): string {
  if (!value) return '*';
  if (isVariable(value)) return `?${value.variable}`;
  if (isTerm(value as any)) return termToId(value as any);
  return 'op';
}

function describePatternSource(source: { pattern: QuintPattern; variables: Partial<Record<PgPatternKey, string>> }): string {
  return PATTERN_KEYS
    .map((key) => {
      const variableName = source.variables[key];
      if (variableName) return `${key}:?${variableName}`;
      const value = source.pattern[key];
      return value ? `${key}:${termMatchKey(value)}` : undefined;
    })
    .filter(Boolean)
    .join(',');
}

function termMatchKey(match: QuintPattern[keyof QuintPattern] | undefined): string {
  if (!match) return '*';
  if (isTerm(match as any)) return `${(match as Term).termType}:${(match as Term).value}`;
  return JSON.stringify(match);
}

function queryAggregates(query: RdfQuery): NonNullable<RdfQuery['aggregates']> {
  if (query.aggregates && query.aggregates.length > 0) return query.aggregates;
  return query.aggregate ? [query.aggregate] : [];
}

function aggregatePlan(aggregates: NonNullable<RdfQuery['aggregates']>, grouped: boolean): string {
  return `Aggregate(${grouped ? 'group-' : ''}${aggregates.map((aggregate) => (
    `${aggregate.type}${aggregate.distinct ? ':DISTINCT' : ''}(${aggregate.variable ? `?${aggregate.variable}` : '*'})`
  )).join(',')})`;
}

function isOnlyNumericTermFilter(filter: PgResolvedTermFilter): boolean {
  return filter.termType === 'numeric'
    && filter.language === undefined
    && filter.notLanguage === undefined
    && filter.langMatches === undefined
    && filter.datatype === undefined
    && filter.notDatatype === undefined
    && (filter.textSearches?.length ?? 0) === 0;
}

function describeFilter(filter: RdfQueryFilter): string {
  return `?${filter.variable}${filter.operand ? `:${filter.operand}` : ''}${filter.operator}`;
}

function describeQueryOrder(orderBy: NonNullable<RdfQuery['orderBy']>): string {
  return orderBy.map((entry) => `${entry.direction ?? 'asc'}:${entry.variable}`).join(',');
}

function isRdf3xAggregateHavingOperator(operator: RdfQueryFilter['operator']): boolean {
  return operator === '$eq'
    || operator === '$ne'
    || operator === '$gt'
    || operator === '$gte'
    || operator === '$lt'
    || operator === '$lte';
}

function aggregateSqlOperator(operator: RdfQueryFilter['operator']): string {
  switch (operator) {
    case '$eq':
      return '=';
    case '$ne':
      return '!=';
    case '$gt':
      return '>';
    case '$gte':
      return '>=';
    case '$lt':
      return '<';
    case '$lte':
      return '<=';
    default:
      throw new Error(`Unsupported PostgreSQL RDF-3X aggregate HAVING operator: ${operator}`);
  }
}

function patternEqualities(slotsByVariable: Map<string, PgPatternKey[]>): PgPatternEquality[] {
  const equalities: PgPatternEquality[] = [];
  for (const [variable, slots] of slotsByVariable) {
    const [first, ...rest] = slots;
    if (!first) continue;
    for (const slot of rest) {
      equalities.push({ variable, left: first, right: slot });
    }
  }
  return equalities;
}

function storagePlanMarkers(queryPlan: string[] | undefined): string[] {
  return (queryPlan ?? []).filter((entry) => (
    entry.startsWith('TextSearch(')
      || entry.startsWith('TextMatchSource(')
      || entry.startsWith('VectorSearch(')
      || entry.startsWith('VectorMatchSource(')
      || entry.startsWith('PathScopeSource(')
      || entry.startsWith('AclScopeSource(')
      || entry.startsWith('TopKPushdown(')
      || entry.startsWith('PerSourceCap(')
      || entry === 'NoTsFullMaterialize(TextSearch)'
      || entry === 'NoTsFullMaterialize(VectorSearch)'
      || entry.startsWith('Rdf3x')
      || entry === 'GraphMembershipFilter'
      || entry === 'GraphPrefixMembershipFilter'
      || entry.startsWith('LexicalRange(')
      || entry.startsWith('NumericRange(')
      || entry.startsWith('TermIn(')
      || entry.startsWith('TermNotIn(')
      || entry.startsWith('TermType(')
      || entry.startsWith('Language(')
      || entry.startsWith('Datatype(')
      || entry.startsWith('PostgresCompiledSqlTemplate')
  ));
}

function compilePatternForBinding(pattern: RdfQueryPattern, binding: RdfBindingRow): QuintPattern | null {
  const compiled: QuintPattern = {};
  for (const key of PATTERN_KEYS) {
    const value = pattern[key];
    if (!value) {
      continue;
    }
    if (isVariable(value)) {
      const bound = binding[value.variable];
      if (bound) {
        compiled[key] = bound;
      }
      continue;
    }
    compiled[key] = value;
  }
  return compiled;
}

function bindQuadPattern(pattern: RdfQueryPattern, binding: RdfBindingRow, value: Quad): RdfBindingRow | null {
  const next = { ...binding };
  for (const key of PATTERN_KEYS) {
    const patternValue = pattern[key];
    if (!isVariable(patternValue)) {
      continue;
    }
    const term = value[key] as Term;
    const existing = next[patternValue.variable];
    if (existing && !sameTerm(existing, term)) {
      return null;
    }
    next[patternValue.variable] = term;
  }
  return next;
}

function matchesQuadPattern(value: Quad, pattern: QuintPattern): boolean {
  return PATTERN_KEYS.every((key) => {
    const match = pattern[key];
    return !match || matchesTermPattern(value[key] as Term, key, match);
  });
}

function isQueryExactTerm(match: RdfQueryTermPattern | undefined): match is Term {
  return Boolean(match) && isTerm(match as any);
}

function isQueryTermOperator(match: RdfQueryTermPattern | undefined): match is TermOperators {
  return Boolean(match) && typeof match === 'object' && !isTerm(match as any) && !('variable' in match);
}

function isTermOperator(match: TermMatch | undefined): match is TermOperators {
  return Boolean(match) && typeof match === 'object' && !isTerm(match as any);
}

function matchesTermPattern(term: Term, key: PgPatternKey, match: TermMatch): boolean {
  if (isTerm(match as any)) {
    return sameTerm(term, match as Term);
  }
  const operators = match as TermOperators;
  if (operators.$eq !== undefined && !sameTermOrLexical(term, operators.$eq)) return false;
  if (operators.$ne !== undefined && sameTermOrLexical(term, operators.$ne)) return false;
  if (operators.$in !== undefined && !operators.$in.some((candidate) => sameTermOrLexical(term, candidate))) return false;
  if (operators.$notIn !== undefined && operators.$notIn.some((candidate) => sameTermOrLexical(term, candidate))) return false;
  if (operators.$startsWith !== undefined && !term.value.startsWith(operators.$startsWith)) return false;
  if (operators.$notStartsWith?.some((prefix) => term.value.startsWith(prefix))) return false;
  if (operators.$contains !== undefined && !term.value.includes(operators.$contains)) return false;
  if (operators.$endsWith !== undefined && !term.value.endsWith(operators.$endsWith)) return false;
  if (operators.$regex !== undefined && !new RegExp(operators.$regex).test(term.value)) return false;
  if (operators.$strStartsWith !== undefined && !term.value.startsWith(operators.$strStartsWith)) return false;
  if (operators.$strContains !== undefined && !term.value.includes(operators.$strContains)) return false;
  if (operators.$strEndsWith !== undefined && !term.value.endsWith(operators.$strEndsWith)) return false;
  if (operators.$strRegex !== undefined && !new RegExp(operators.$strRegex).test(term.value)) return false;
  if (operators.$language !== undefined && !(term.termType === 'Literal' && term.language === operators.$language)) return false;
  if (operators.$notLanguage !== undefined && !(term.termType === 'Literal' && term.language !== operators.$notLanguage)) return false;
  if (operators.$langMatches !== undefined && !(term.termType === 'Literal' && langMatches(term.language, operators.$langMatches))) return false;
  if (operators.$datatype !== undefined && !(term.termType === 'Literal' && sameTerm(term.datatype, operators.$datatype))) return false;
  if (operators.$notDatatype !== undefined && !(term.termType === 'Literal' && !sameTerm(term.datatype, operators.$notDatatype))) return false;
  if (operators.$termType !== undefined && !matchesTermTypeForKey(term, key, operators.$termType)) return false;
  if (operators.$isNull !== undefined) return !operators.$isNull;
  for (const operator of ['$gt', '$gte', '$lt', '$lte'] as const) {
    const expected = operators[operator];
    if (expected === undefined) continue;
    const comparison = compareFilterValues(term, expected);
    if (operator === '$gt' && comparison <= 0) return false;
    if (operator === '$gte' && comparison < 0) return false;
    if (operator === '$lt' && comparison >= 0) return false;
    if (operator === '$lte' && comparison > 0) return false;
  }
  return true;
}

function orderQuads(values: Quad[], options?: QueryOptions): Quad[] {
  if (!options?.order?.length) {
    return values;
  }
  const directions = 'orderDirections' in options && Array.isArray((options as QueryOptions & { orderDirections?: Array<'asc' | 'desc'> }).orderDirections)
    ? (options as QueryOptions & { orderDirections?: Array<'asc' | 'desc'> }).orderDirections as Array<'asc' | 'desc'>
    : options.order.map(() => (options.reverse ? 'desc' : 'asc'));
  return [...values].sort((left, right) => {
    for (const [index, key] of (options.order ?? []).entries()) {
      const comparison = termToId(left[key] as any).localeCompare(termToId(right[key] as any));
      if (comparison !== 0) {
        return directions[index] === 'desc' ? -comparison : comparison;
      }
    }
    return 0;
  });
}

function matchesNewlyBoundFilters(binding: RdfBindingRow, previousBinding: RdfBindingRow, filters: RdfQueryFilter[]): boolean {
  const newlyBound = filters.filter((filter) => {
    const variables = filter.variable2 ? [filter.variable, filter.variable2] : [filter.variable];
    return variables.every((variableName) => binding[variableName])
      && variables.some((variableName) => !previousBinding[variableName]);
  });
  return matchesBindingFilters(binding, newlyBound);
}

function matchesBindingFilters(binding: RdfBindingRow, filters: RdfQueryFilter[]): boolean {
  return filters.every((filter) => matchesBindingFilter(binding, filter));
}

function matchesBindingFilter(binding: RdfBindingRow, filter: RdfQueryFilter): boolean {
  if (filter.operator === '$expression') {
    return filter.expression !== undefined && effectiveRdfBoolean(evaluateBindExpression(filter.expression, binding)) === true;
  }
  const value = binding[filter.variable];
  if (filter.operator === '$bound') {
    return Boolean(filter.value) ? Boolean(value) : !value;
  }
  if (!value) {
    return false;
  }
  const comparisonValue = filterOperandValue(value, filter.operand);
  switch (filter.operator) {
    case '$eq':
      if (filter.variable2) return compareVariableFilter(binding, comparisonValue, filter, (comparison) => comparison === 0);
      return filter.value !== undefined && sameTermOrLexical(comparisonValue, filter.value);
    case '$ne':
      if (filter.variable2) return compareVariableFilter(binding, comparisonValue, filter, (comparison) => comparison !== 0);
      return filter.value === undefined || !sameTermOrLexical(comparisonValue, filter.value);
    case '$gt':
      if (filter.variable2) return compareVariableFilter(binding, comparisonValue, filter, (comparison) => comparison > 0);
      return compareTermsForFilter(comparisonValue, filter.value) > 0;
    case '$gte':
      if (filter.variable2) return compareVariableFilter(binding, comparisonValue, filter, (comparison) => comparison >= 0);
      return compareTermsForFilter(comparisonValue, filter.value) >= 0;
    case '$lt':
      if (filter.variable2) return compareVariableFilter(binding, comparisonValue, filter, (comparison) => comparison < 0);
      return compareTermsForFilter(comparisonValue, filter.value) < 0;
    case '$lte':
      if (filter.variable2) return compareVariableFilter(binding, comparisonValue, filter, (comparison) => comparison <= 0);
      return compareTermsForFilter(comparisonValue, filter.value) <= 0;
    case '$in':
      return (filter.values ?? []).some((candidate) => sameTermOrLexical(comparisonValue, candidate));
    case '$notIn':
      return !(filter.values ?? []).some((candidate) => sameTermOrLexical(comparisonValue, candidate));
    case '$startsWith':
      return typeof filter.value === 'string' && filterStringValue(value, comparisonValue).startsWith(filter.value);
    case '$notStartsWith':
      return typeof filter.value === 'string' && !filterStringValue(value, comparisonValue).startsWith(filter.value);
    case '$contains':
      return typeof filter.value === 'string' && filterStringValue(value, comparisonValue).includes(filter.value);
    case '$notContains':
      return typeof filter.value === 'string' && !filterStringValue(value, comparisonValue).includes(filter.value);
    case '$endsWith':
      return typeof filter.value === 'string' && filterStringValue(value, comparisonValue).endsWith(filter.value);
    case '$notEndsWith':
      return typeof filter.value === 'string' && !filterStringValue(value, comparisonValue).endsWith(filter.value);
    case '$regex':
      return typeof filter.value === 'string' && new RegExp(filter.value, filter.flags).test(filterStringValue(value, comparisonValue));
    case '$notRegex':
      return typeof filter.value === 'string' && !new RegExp(filter.value, filter.flags).test(filterStringValue(value, comparisonValue));
    case '$termType':
      return typeof filter.value === 'string' && matchesTermType(value, filter.value);
    case '$notTermType':
      return typeof filter.value === 'string' && !matchesTermType(value, filter.value);
    case '$sameTerm': {
      const right = filter.variable2 ? binding[filter.variable2] : filter.value;
      return Boolean(right && isTerm(right as any) && sameTerm(value, right as Term));
    }
    case '$notSameTerm': {
      const right = filter.variable2 ? binding[filter.variable2] : filter.value;
      return Boolean(right && isTerm(right as any) && !sameTerm(value, right as Term));
    }
    case '$lang':
      return typeof filter.value === 'string' && value.termType === 'Literal' && value.language === filter.value;
    case '$notLang':
      return typeof filter.value === 'string' && value.termType === 'Literal' && value.language !== filter.value;
    case '$langIn':
      return value.termType === 'Literal' && (filter.values ?? []).some((candidate) => typeof candidate === 'string' && value.language === candidate);
    case '$notLangIn':
      return value.termType === 'Literal' && !(filter.values ?? []).some((candidate) => typeof candidate === 'string' && value.language === candidate);
    case '$langMatches':
      return typeof filter.value === 'string' && value.termType === 'Literal' && langMatches(value.language, filter.value);
    case '$notLangMatches':
      return typeof filter.value === 'string' && value.termType === 'Literal' && !langMatches(value.language, filter.value);
    case '$datatype':
      return filter.value !== undefined && value.termType === 'Literal' && sameTermOrLexical(value.datatype, filter.value);
    case '$notDatatype':
      return filter.value !== undefined && value.termType === 'Literal' && !sameTermOrLexical(value.datatype, filter.value);
    case '$datatypeIn':
      return value.termType === 'Literal' && (filter.values ?? []).some((candidate) => sameTermOrLexical(value.datatype, candidate));
    case '$notDatatypeIn':
      return value.termType === 'Literal' && !(filter.values ?? []).some((candidate) => sameTermOrLexical(value.datatype, candidate));
    default: {
      const exhaustive: never = filter.operator;
      throw new Error(`Unsupported RDF facts filter operator: ${exhaustive}`);
    }
  }
}

function compareVariableFilter(
  binding: RdfBindingRow,
  comparisonValue: Term | number | string,
  filter: RdfQueryFilter,
  predicate: (comparison: number) => boolean,
): boolean {
  if (!filter.variable2) {
    return false;
  }
  const right = binding[filter.variable2];
  if (!right) {
    return false;
  }
  return predicate(compareFilterValues(comparisonValue, filterOperandValue(right, filter.operand)));
}

function filterOperandValue(value: Term, operand: RdfQueryFilter['operand']): Term | number | string {
  switch (operand) {
    case 'stringLength':
      return Array.from(value.value).length;
    case 'stringValue':
      return value.value;
    case 'lowerStringValue':
      return value.value.toLowerCase();
    case 'upperStringValue':
      return value.value.toUpperCase();
    default:
      return value;
  }
}

function filterStringValue(value: Term, comparisonValue: Term | number | string): string {
  return typeof comparisonValue === 'string' ? comparisonValue : value.value;
}

function sameTerm(left: Term, right: Term): boolean {
  return termToId(left as any) === termToId(right as any);
}

function sameTermOrLexical(left: Term | number | string, right: RdfQueryFilterValue | TermOperators['$eq']): boolean {
  if (typeof left === 'number') {
    if (isNumericFilterValue(right)) {
      return left === rdfNumericValue(isTerm(right as any) ? (right as Term).value : String(right));
    }
    return String(left) === String(right);
  }
  if (typeof left === 'string') {
    return left === (isTerm(right as any) ? (right as Term).value : String(right));
  }
  return isTerm(right as any) ? sameTerm(left, right as Term) : left.value === String(right);
}

function compareTermsForFilter(left: Term | number | string, right: RdfQueryFilterValue | undefined): number {
  if (right === undefined) {
    return 1;
  }
  return compareFilterValues(left, right);
}

function compareFilterValues(left: Term | number | string, right: Term | number | string | boolean): number {
  if (typeof left === 'number') {
    if (isNumericFilterValue(right)) {
      return left - rdfNumericValue(isTerm(right as any) ? (right as Term).value : String(right));
    }
    return String(left).localeCompare(String(right));
  }
  if (typeof left === 'string') {
    return left.localeCompare(isTerm(right as any) ? (right as Term).value : String(right));
  }
  if (isRdfNumericTerm(left) && isNumericFilterValue(right)) {
    return rdfNumericValue(left.value) - rdfNumericValue(isTerm(right as any) ? (right as Term).value : String(right));
  }
  return left.value.localeCompare(isTerm(right as any) ? (right as Term).value : String(right));
}

function matchesTermTypeForKey(term: Term, key: PgPatternKey, expected: string): boolean {
  return termKindsForPatternKey(key).includes(expected as RdfTermKind) && matchesTermType(term, expected);
}

function matchesTermType(term: Term, expected: string): boolean {
  switch (expected) {
    case 'iri':
      return term.termType === 'NamedNode';
    case 'blank':
      return term.termType === 'BlankNode';
    case 'literal':
      return term.termType === 'Literal';
    case 'numeric':
      return isRdfNumericTerm(term);
    default:
      return false;
  }
}

function langMatches(languageTag: string, languageRange: string): boolean {
  if (!languageTag) {
    return false;
  }
  if (languageRange === '*') {
    return true;
  }
  const normalizedTag = languageTag.toLowerCase();
  const normalizedRange = languageRange.toLowerCase();
  return normalizedTag === normalizedRange || normalizedTag.startsWith(`${normalizedRange}-`);
}

function isNumericFilterValue(value: RdfQueryFilterValue | TermOperators['$eq']): boolean {
  return isTerm(value as any)
    ? isRdfNumericTerm(value as Term)
    : (typeof value === 'number' || (typeof value === 'string' && isFiniteNumericLexical(value)));
}

function joinValuesSource(input: RdfBindingRow[], source: RdfValuesBindingSource): RdfBindingRow[] {
  const output: RdfBindingRow[] = [];
  for (const binding of input) {
    for (const row of source.rows) {
      const next = mergeTupleValuesBinding(binding, source.variables, row);
      if (next) {
        output.push(next);
      }
    }
  }
  return output;
}

function mergeTupleValuesBinding(binding: RdfBindingRow, variables: string[], row: RdfBindingRow): RdfBindingRow | null {
  const next = { ...binding };
  for (const variableName of variables) {
    const value = row[variableName];
    if (!value) {
      continue;
    }
    const existing = next[variableName];
    if (existing && !sameTerm(existing, value)) {
      return null;
    }
    next[variableName] = value;
  }
  return next;
}

function estimateValuesSourceVariableDistinctRows(
  source: RdfValuesBindingSource,
): Record<string, number> {
  const output = joinValuesSource([{}], source);
  return Object.fromEntries(source.variables.map((variableName) => [
    variableName,
    Math.max(1, countBindings(output, variableName, true)),
  ]));
}

function projectBinding(binding: RdfBindingRow, select: string[]): RdfBindingRow {
  const projected: RdfBindingRow = {};
  for (const variableName of select) {
    const value = binding[variableName];
    if (value) {
      projected[variableName] = value;
    }
  }
  return projected;
}

function compareBindings(left: RdfBindingRow, right: RdfBindingRow, orderBy: NonNullable<RdfQuery['orderBy']>, rdfTermOrder: boolean): number {
  for (const order of orderBy) {
    const comparison = compareSparqlOrderTerms(
      left[order.variable], right[order.variable], rdfTermOrder || order.rdfTermOrder === true,
    );
    if (comparison !== 0) {
      return order.direction === 'desc' ? -comparison : comparison;
    }
  }
  return 0;
}

function orderBindingsForQuery(bindings: RdfBindingRow[], orderBy: NonNullable<RdfQuery['orderBy']>): RdfBindingRow[] {
  return [...bindings].sort((left, right) => compareBindings(left, right, orderBy, false));
}

function paginateBindings(bindings: RdfBindingRow[], query: Pick<RdfQuery, 'offset' | 'limit'>): RdfBindingRow[] {
  const offset = Math.max(0, query.offset ?? 0);
  const end = query.limit === undefined ? undefined : offset + Math.max(0, query.limit);
  return bindings.slice(offset, end);
}
function bindingKey(binding: RdfBindingRow, variables?: string[]): string {
  return [...(variables ?? Object.keys(binding))]
    .sort()
    .map((key) => {
      const value = binding[key];
      return `${key}=${value ? termToId(value as any) : '__UNBOUND__'}`;
    })
    .join('\u001f');
}

function distinctBindings(bindings: RdfBindingRow[]): RdfBindingRow[] {
  const seen = new Set<string>();
  const output: RdfBindingRow[] = [];
  for (const binding of bindings) {
    const key = bindingKey(binding);
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    output.push(binding);
  }
  return output;
}

function aggregateBindings(bindings: RdfBindingRow[], aggregates: RdfQueryAggregate[]): { binding: RdfBindingRow; firstCount: number } {
  const binding: RdfBindingRow = {};
  let firstCount = 0;
  aggregates.forEach((aggregate, index) => {
    const count = aggregate.type === 'count'
      ? countBindings(bindings, aggregate.variable, aggregate.distinct, aggregate.distinctVariables)
      : 0;
    if (index === 0) {
      firstCount = count;
    }
    const term = aggregateLiteral(bindings, aggregate);
    if (term) {
      binding[aggregate.as] = term;
    }
  });
  return { binding, firstCount };
}

function groupAggregateBindings(bindings: RdfBindingRow[], groupBy: string[], aggregates: RdfQueryAggregate[]): RdfBindingRow[] {
  const groups = new Map<string, RdfBindingRow[]>();
  for (const binding of bindings) {
    const key = groupBy.map((variableName) => {
      const value = binding[variableName];
      return value ? termToId(value as any) : '__UNBOUND__';
    }).join('\u001f');
    groups.set(key, [...(groups.get(key) ?? []), binding]);
  }
  return [...groups.values()].map((groupBindings) => {
    const first = groupBindings[0];
    const grouped: RdfBindingRow = {};
    for (const variableName of groupBy) {
      if (first[variableName]) {
        grouped[variableName] = first[variableName];
      }
    }
    for (const aggregate of aggregates) {
      const term = aggregateLiteral(groupBindings, aggregate);
      if (term) {
        grouped[aggregate.as] = term;
      }
    }
    return grouped;
  });
}

function countBindings(bindings: RdfBindingRow[], variable?: string, distinct?: boolean, distinctVariables?: string[]): number {
  if (!distinct) {
    return variable ? bindings.filter((binding) => binding[variable]).length : bindings.length;
  }
  if (!variable) {
    return new Set(bindings.map((binding) => bindingKey(binding, distinctVariables))).size;
  }
  return new Set(bindings
    .map((binding) => binding[variable])
    .filter((term): term is Term => Boolean(term))
    .map((term) => termToId(term as any))).size;
}

function aggregateLiteral(bindings: RdfBindingRow[], aggregate: RdfQueryAggregate): Term | undefined {
  if (aggregate.type === 'count') {
    return countLiteral(countBindings(bindings, aggregate.variable, aggregate.distinct, aggregate.distinctVariables));
  }
  if (requiresSparqlAggregation(aggregate)) {
    return sparqlAggregateLiteral(bindings, aggregate);
  }
  const values = numericAggregateValues(bindings, aggregate.variable, aggregate.distinct);
  if (values.length === 0) {
    return aggregate.type === 'sum' ? decimalLiteral(0) : undefined;
  }
  switch (aggregate.type) {
    case 'sum':
      return decimalLiteral(values.reduce((sum, value) => sum + value, 0));
    case 'avg':
      return decimalLiteral(values.reduce((sum, value) => sum + value, 0) / values.length);
    case 'min':
      return decimalLiteral(Math.min(...values));
    case 'max':
      return decimalLiteral(Math.max(...values));
    case 'sample':
    case 'group_concat':
      throw new Error(`Unsupported aggregate in numeric execution path: ${aggregate.type}`);
  }
}

function numericAggregateValues(bindings: RdfBindingRow[], variable?: string, distinct?: boolean): number[] {
  if (!variable) {
    return [];
  }
  const values: number[] = [];
  const seen = new Set<string>();
  for (const binding of bindings) {
    const term = binding[variable];
    if (!term || !isRdfNumericTerm(term)) {
      continue;
    }
    if (distinct) {
      const key = termToId(term as any);
      if (seen.has(key)) {
        continue;
      }
      seen.add(key);
    }
    values.push(rdfNumericValue(term.value));
  }
  return values;
}

function countLiteral(count: number): Term {
  return DataFactory.literal(String(count), DataFactory.namedNode(XSD_INTEGER)) as Term;
}

function decimalLiteral(value: number): Term {
  return DataFactory.literal(String(value), DataFactory.namedNode(XSD_DECIMAL)) as Term;
}

function evaluateBindExpression(expression: RdfBindExpression, binding: RdfBindingRow): Term | undefined {
  switch (expression.type) {
    case 'term':
      return expression.term;
    case 'variable':
      return binding[expression.variable];
    case 'stringValue': {
      const value = binding[expression.variable];
      return value ? DataFactory.literal(value.value) as Term : undefined;
    }
    case 'stringLength': {
      const value = binding[expression.variable];
      const length = sparqlStringLength(value);
      return length === undefined ? undefined : countLiteral(length);
    }
    case 'lowerCase': {
      const value = evaluateBindExpression(expression.expression, binding);
      return sparqlStringCase(value, false);
    }
    case 'upperCase': {
      const value = evaluateBindExpression(expression.expression, binding);
      return sparqlStringCase(value, true);
    }
    case 'coalesce':
      for (const item of expression.expressions) {
        const value = evaluateBindExpression(item, binding);
        if (value) {
          return value;
        }
      }
      return undefined;
    case 'if': {
      const condition = Array.isArray(expression.condition)
        ? matchesBindingFilters(binding, expression.condition)
        : effectiveRdfBoolean(evaluateBindExpression(expression.condition, binding));
      if (condition === undefined) return undefined;
      return evaluateBindExpression(condition ? expression.then : expression.else, binding);
    }
    case 'numericValue': {
      const value = evaluateBindExpression(expression.expression, binding);
      const numeric = value ? finiteBindNumber(value) : undefined;
      return numeric === undefined ? undefined : decimalLiteral(numeric);
    }
    case 'add': {
      const values = expression.expressions.map((item) => evaluateBindNumber(item, binding));
      return values.every((value): value is number => value !== undefined)
        ? decimalLiteral(values.reduce((total, value) => total + value, 0))
        : undefined;
    }
    case 'multiply': {
      if (expression.expressions.length === 0) {
        return undefined;
      }
      const values = expression.expressions.map((item) => evaluateBindNumber(item, binding));
      return values.every((value): value is number => value !== undefined)
        ? decimalLiteral(values.reduce((total, value) => total * value, 1))
        : undefined;
    }
    case 'substring': {
      const value = evaluateBindExpression(expression.expression, binding);
      const startTerm = evaluateBindExpression(expression.start, binding);
      const start = startTerm ? finiteBindNumber(startTerm) : undefined;
      const lengthTerm = expression.length ? evaluateBindExpression(expression.length, binding) : undefined;
      const length = lengthTerm ? finiteBindNumber(lengthTerm) : undefined;
      if (!value || start === undefined || (expression.length && length === undefined)) {
        return undefined;
      }
      return sparqlSubstring(value, start, length);
    }
    case 'concat': {
      const values = expression.expressions.map((item) => evaluateBindExpression(item, binding));
      return sparqlConcat(values);
    }
    case 'scalar':
      return evaluateRdfScalarFunction(expression.functionName, expression.expressions.map((item) =>
        evaluateBindExpression(item, binding)), binding);
    case 'iri': {
      const value = evaluateBindExpression(expression.expression, binding);
      if (!value) {
        return undefined;
      }
      try {
        return DataFactory.namedNode(new URL(value.value, expression.base).href) as Term;
      } catch {
        return undefined;
      }
    }
    case 'strdt': {
      const lexical = evaluateBindExpression(expression.lexical, binding);
      const datatype = evaluateBindExpression(expression.datatype, binding);
      return sparqlStrdt(lexical, datatype);
    }
    case 'strlang': {
      const lexical = evaluateBindExpression(expression.lexical, binding);
      const language = evaluateBindExpression(expression.language, binding);
      return sparqlStrlang(lexical, language);
    }
    default: {
      const exhaustive: never = expression;
      throw new Error(`Unsupported RDF facts BIND expression: ${JSON.stringify(exhaustive)}`);
    }
  }
}

function evaluateBindNumber(expression: RdfBindExpression, binding: RdfBindingRow): number | undefined {
  const value = evaluateBindExpression(expression, binding);
  return value ? finiteBindNumber(value) : undefined;
}

function finiteBindNumber(term: Term): number | undefined {
  if (term.termType !== 'Literal') {
    return undefined;
  }
  const value = Number(term.value);
  return Number.isFinite(value) ? value : undefined;
}

function describeBind(bind: RdfQueryBind): string {
  return `?${bind.variable}:=${describeBindExpression(bind.expression)}`;
}

function describeBindExpression(expression: RdfBindExpression): string {
  switch (expression.type) {
    case 'term':
      return termToId(expression.term as any);
    case 'variable':
      return `?${expression.variable}`;
    case 'stringValue':
      return `STR(?${expression.variable})`;
    case 'stringLength':
      return `STRLEN(?${expression.variable})`;
    case 'lowerCase':
      return `LCASE(${describeBindExpression(expression.expression)})`;
    case 'upperCase':
      return `UCASE(${describeBindExpression(expression.expression)})`;
    case 'coalesce':
      return `COALESCE(${expression.expressions.map(describeBindExpression).join(',')})`;
    case 'if':
      return `IF(${Array.isArray(expression.condition) ? expression.condition.map(describeFilter).join('&') : describeBindExpression(expression.condition)},${describeBindExpression(expression.then)},${describeBindExpression(expression.else)})`;
    case 'numericValue':
      return `NUM(${describeBindExpression(expression.expression)})`;
    case 'add':
      return `(${expression.expressions.map(describeBindExpression).join('+')})`;
    case 'multiply':
      return `(${expression.expressions.map(describeBindExpression).join('*')})`;
    case 'substring':
      return `SUBSTR(${[
        describeBindExpression(expression.expression),
        describeBindExpression(expression.start),
        expression.length ? describeBindExpression(expression.length) : undefined,
      ].filter(Boolean).join(',')})`;
    case 'concat':
      return `CONCAT(${expression.expressions.map(describeBindExpression).join(',')})`;
    case 'scalar':
      return `${expression.functionName.toUpperCase()}(${expression.expressions.map(describeBindExpression).join(',')})`;
    case 'iri':
      return `IRI(${describeBindExpression(expression.expression)})`;
    case 'strdt':
      return `STRDT(${describeBindExpression(expression.lexical)},${describeBindExpression(expression.datatype)})`;
    case 'strlang':
      return `STRLANG(${describeBindExpression(expression.lexical)},${describeBindExpression(expression.language)})`;
    default: {
      const exhaustive: never = expression;
      return JSON.stringify(exhaustive);
    }
  }
}

function describeTextSearch(pattern: RdfTextSearchPattern): string {
  const bindings = [
    pattern.source ? `source:?${pattern.source}` : undefined,
    pattern.chunk ? `chunk:?${pattern.chunk}` : undefined,
    pattern.content ? `content:?${pattern.content}` : undefined,
    pattern.heading ? `heading:?${pattern.heading}` : undefined,
    pattern.score ? `score:?${pattern.score}` : undefined,
  ].filter(Boolean).join(',');
  const scope = pattern.scope?.workspace
    ? `workspace:${pattern.scope.workspace}`
    : pattern.scope?.sourcePrefix
      ? `prefix:${pattern.scope.sourcePrefix}`
      : '*';
  const entityConstraint = pattern.entities?.length ? ` entities:${pattern.entities.length}` : '';
  return `${JSON.stringify(pattern.query)}@${scope}${bindings ? ` ${bindings}` : ''}${entityConstraint}${describeSearchWindow(pattern.limit, pattern.offset)}${describeSearchOrder(pattern.orderBy)}`;
}

function describeTextSearchPlan(pattern: RdfTextSearchPattern): string[] {
  const source = describeTextSearch(pattern);
  const entries = [
    `TextSearch(${source})`,
    `TextMatchSource(${source})`,
  ];
  entries.push(...describeSearchScopePlan(pattern.scope));
  const topK = describeTextSearchTopKPushdown(pattern);
  if (topK) {
    entries.push(topK, 'NoTsFullMaterialize(TextSearch)');
  }
  const perSourceCap = describeTextSearchPerSourceCap(pattern);
  if (perSourceCap) {
    entries.push(perSourceCap);
  }
  return entries;
}

function pushUniquePlan(plan: string[], entry: string): void {
  if (!plan.includes(entry)) {
    plan.push(entry);
  }
}

function describePgSourceEstimate(
  source: string,
  estimatedRows: number,
  estimatedCostRows: number,
  topK: string,
  connected: boolean,
): string {
  const rows = Math.max(0, Math.ceil(estimatedRows));
  const costRows = Math.max(rows, Math.ceil(estimatedCostRows));
  const selectivity = costRows > 0 ? rows / costRows : 0;
  return `SourceEstimate(${source} rows:${rows} cost:${costRows} selectivity:${formatPlanRatio(selectivity)} topk:${topK} connected:${connected})`;
}

function describePgSearchScopeSourceEstimates(
  pattern: RdfTextSearchPattern | RdfVectorSearchPattern,
  sourceIndex: number,
  estimatedRows: number,
  estimatedCostRows: number,
  connected: boolean,
): string[] {
  const scope = pattern.scope;
  if (!scope) {
    return [];
  }

  const entries: string[] = [];
  if (scope.workspace || scope.sourcePrefix || scope.localPathPrefix) {
    entries.push(describePgSourceEstimate(
      `PathScopeSource#${sourceIndex}`,
      estimatedRows,
      estimatedCostRows,
      'none',
      connected,
    ));
  }
  if (
    scope.accessBasePath
    || (scope.allowedSources?.length ?? 0) > 0
    || (scope.deniedSources?.length ?? 0) > 0
    || (scope.deniedSourcePrefixes?.length ?? 0) > 0
  ) {
    entries.push(describePgSourceEstimate(
      `AclScopeSource#${sourceIndex}`,
      estimatedRows,
      estimatedCostRows,
      'none',
      connected,
    ));
  }
  return entries;
}

function buildPgRequiredSources(
  requiredPatterns: RdfQueryPattern[],
  query: RdfQuery,
): PgRequiredSource[] {
  return [
    ...(query.values ?? []).map((source, originalIndex): PgRequiredSource => ({
      kind: 'values',
      source,
      originalIndex,
    })),
    ...requiredPatterns.map((pattern, originalIndex): PgRequiredSource => ({
      kind: 'pattern',
      pattern,
      originalIndex,
    })),
    ...(query.textSearch ?? []).map((pattern, originalIndex): PgRequiredSource => ({
      kind: 'text',
      pattern,
      originalIndex,
    })),
    ...(query.vectorSearch ?? []).map((pattern, originalIndex): PgRequiredSource => ({
      kind: 'vector',
      pattern,
      originalIndex,
    })),
  ];
}

function pgBoundVariables(bindings: RdfBindingRow[]): Set<string> {
  const names = new Set<string>();
  for (const binding of bindings.slice(0, PG_PLANNER_SAMPLE_BINDINGS)) {
    for (const name of Object.keys(binding)) {
      names.add(name);
    }
  }
  return names;
}

function pgBoundVariableDistinctRows(bindings: RdfBindingRow[]): Map<string, number> {
  const distinctRows = new Map<string, number>();
  for (const variableName of pgBoundVariables(bindings)) {
    distinctRows.set(variableName, Math.max(1, countBindings(bindings, variableName, true)));
  }
  return distinctRows;
}

function pgPlannerBindingsAreRoot(bindings: RdfBindingRow[]): boolean {
  return bindings.length === 0
    || (bindings.length === 1 && Object.keys(bindings[0] ?? {}).length === 0);
}

function pgRequiredSourceConnected(source: PgRequiredSource, boundVariables: Set<string>): boolean {
  const sourceVariables = pgVariablesInRequiredSource(source);
  return sourceVariables.length === 0 || sourceVariables.some((name) => boundVariables.has(name));
}

function estimatePgPlannerFutureCostRows(
  selected: PgRequiredSourceChoice,
  candidates: PgRequiredSourceChoice[],
  boundVariables: Set<string>,
  boundDistinctRows: Map<string, number>,
): { costRows: number; bounded: boolean } {
  const remaining = candidates.filter((candidate) => candidate.originalOrder !== selected.originalOrder);
  if (remaining.length === 0) {
    return { costRows: 0, bounded: false };
  }
  const nextBoundVariables = new Set(boundVariables);
  for (const variable of pgVariablesInRequiredSource(selected.source)) {
    nextBoundVariables.add(variable);
  }
  const nextBoundDistinctRows = mergePgPlannerBoundDistinctRows(
    boundDistinctRows,
    selected,
    selected.outputRows,
  );
  return estimatePgPlannerSuffixCostRows(
    remaining,
    nextBoundVariables,
    nextBoundDistinctRows,
    Math.max(1, selected.outputRows),
    PG_PLANNER_SUFFIX_LOOKAHEAD_DEPTH,
  );
}

function estimatePgPlannerSuffixCostRows(
  candidates: PgRequiredSourceChoice[],
  boundVariables: Set<string>,
  boundDistinctRows: Map<string, number>,
  inputRows: number,
  depthRemaining: number,
): { costRows: number; bounded: boolean } {
  if (candidates.length === 0) {
    return { costRows: 0, bounded: false };
  }
  if (depthRemaining <= 0) {
    return {
      costRows: estimatePgPlannerGreedySuffixCostRows(candidates, boundVariables, boundDistinctRows, inputRows),
      bounded: true,
    };
  }

  let bestCost = Number.POSITIVE_INFINITY;
  let bounded = candidates.length > PG_PLANNER_SUFFIX_LOOKAHEAD_WIDTH;
  const considered = rankPgPlannerLookaheadCandidates(candidates, boundVariables, boundDistinctRows, inputRows)
    .slice(0, PG_PLANNER_SUFFIX_LOOKAHEAD_WIDTH);
  for (const candidate of considered) {
    const connected = pgRequiredSourceConnected(candidate.source, boundVariables);
    const outputRows = estimatePgPlannerAbstractOutputRows(
      candidate.source,
      candidate.baseRows,
      inputRows,
      connected,
      boundDistinctRows,
      candidate.variableDistinctRows,
    );
    const immediateCost = estimatePgPlannerImmediateCostRows(candidate.source, candidate.baseRows, outputRows, inputRows);
    const nextBoundVariables = new Set(boundVariables);
    for (const variable of pgVariablesInRequiredSource(candidate.source)) {
      nextBoundVariables.add(variable);
    }
    const nextBoundDistinctRows = mergePgPlannerBoundDistinctRows(boundDistinctRows, candidate, outputRows);
    const remaining = candidates.filter((entry) => entry.originalOrder !== candidate.originalOrder);
    const suffixCost = estimatePgPlannerSuffixCostRows(
      remaining,
      nextBoundVariables,
      nextBoundDistinctRows,
      Math.max(1, outputRows),
      depthRemaining - 1,
    );
    bounded = bounded || suffixCost.bounded;
    const cost = immediateCost.totalCostRows + suffixCost.costRows;
    bestCost = Math.min(bestCost, cost);
  }
  return {
    costRows: Number.isFinite(bestCost) ? bestCost : 0,
    bounded,
  };
}

function estimatePgPlannerAbstractOutputRows(
  source: PgRequiredSource,
  estimateRows: number,
  inputRows: number,
  connected: boolean,
  boundDistinctRows?: Map<string, number>,
  sourceVariableDistinctRows?: Record<string, number>,
): number {
  const safeEstimateRows = Math.max(0, estimateRows);
  const safeInputRows = Math.max(1, inputRows);
  if (!connected) {
    return safeEstimateRows * safeInputRows;
  }
  const variables = pgVariablesInRequiredSource(source);
  if (variables.length === 0) {
    return safeEstimateRows;
  }
  const sharedVariables = boundDistinctRows
    ? variables.filter((variableName) => boundDistinctRows.has(variableName))
    : [];
  if (sharedVariables.length === 0) {
    return Math.max(safeEstimateRows, safeInputRows);
  }
  let outputRows = safeInputRows * safeEstimateRows;
  for (const variableName of sharedVariables) {
    const inputDistinctRows = Math.max(1, boundDistinctRows?.get(variableName) ?? safeInputRows);
    const sourceDistinctRows = Math.max(1, sourceVariableDistinctRows?.[variableName] ?? safeEstimateRows);
    outputRows /= Math.max(inputDistinctRows, sourceDistinctRows);
  }
  return Math.max(1, Math.ceil(Math.min(safeInputRows * safeEstimateRows, outputRows)));
}

function estimatePgPlannerImmediateCostRows(
  source: PgRequiredSource,
  estimateRows: number,
  outputRows: number,
  inputRows: number,
): { costRows: number; cpuCostRows: number; ioCostRows: number; totalCostRows: number } {
  const safeEstimateRows = Math.max(0, estimateRows);
  const safeOutputRows = Math.max(0, outputRows);
  const safeInputRows = Math.max(1, inputRows);
  const costRows = safeOutputRows;
  let cpuCostRows = 0;
  let ioCostRows = 0;
  switch (source.kind) {
    case 'values':
      cpuCostRows = safeInputRows * safeEstimateRows;
      ioCostRows = 0;
      break;
    case 'pattern':
      cpuCostRows = safeOutputRows * 0.1;
      ioCostRows = safeEstimateRows;
      break;
    case 'text':
      cpuCostRows = safeEstimateRows * 0.75 + safeOutputRows * 0.25;
      ioCostRows = safeEstimateRows > 0 ? Math.max(1, safeEstimateRows * 0.2) : 0;
      break;
    case 'vector':
      cpuCostRows = safeEstimateRows * 1.25 + safeOutputRows * 0.25;
      ioCostRows = safeEstimateRows > 0 ? Math.max(1, safeEstimateRows * 0.4) : 0;
      break;
  }
  return {
    costRows,
    cpuCostRows,
    ioCostRows,
    totalCostRows: costRows + cpuCostRows + ioCostRows,
  };
}

function mergePgPlannerBoundDistinctRows(
  boundDistinctRows: Map<string, number>,
  source: PgRequiredSourceChoice,
  outputRows: number,
): Map<string, number> {
  const next = new Map(boundDistinctRows);
  mergePgPlannerBoundDistinctRowsInPlace(next, source, outputRows);
  return next;
}

function mergePgPlannerBoundDistinctRowsInPlace(
  boundDistinctRows: Map<string, number>,
  source: PgRequiredSourceChoice,
  outputRows: number,
): void {
  const safeOutputRows = Math.max(1, outputRows);
  for (const variableName of pgVariablesInRequiredSource(source.source)) {
    const sourceDistinctRows = Math.max(1, source.variableDistinctRows[variableName] ?? source.estimateRows);
    const existingDistinctRows = boundDistinctRows.get(variableName);
    const mergedDistinctRows = existingDistinctRows === undefined
      ? sourceDistinctRows
      : Math.min(existingDistinctRows, sourceDistinctRows);
    boundDistinctRows.set(variableName, Math.max(1, Math.min(safeOutputRows, mergedDistinctRows)));
  }
}

function estimatePgPlannerGreedySuffixCostRows(
  candidates: PgRequiredSourceChoice[],
  boundVariables: Set<string>,
  boundDistinctRows: Map<string, number>,
  inputRows: number,
): number {
  let remaining = [...candidates];
  const currentBoundVariables = new Set(boundVariables);
  const currentBoundDistinctRows = new Map(boundDistinctRows);
  let currentInputRows = inputRows;
  let totalCostRows = 0;
  while (remaining.length > 0) {
    const [candidate] = rankPgPlannerLookaheadCandidates(
      remaining,
      currentBoundVariables,
      currentBoundDistinctRows,
      currentInputRows,
    );
    if (!candidate) {
      break;
    }
    const connected = pgRequiredSourceConnected(candidate.source, currentBoundVariables);
    const outputRows = estimatePgPlannerAbstractOutputRows(
      candidate.source,
      candidate.baseRows,
      currentInputRows,
      connected,
      currentBoundDistinctRows,
      candidate.variableDistinctRows,
    );
    totalCostRows += estimatePgPlannerImmediateCostRows(candidate.source, candidate.baseRows, outputRows, currentInputRows).totalCostRows;
    currentInputRows = Math.max(1, outputRows);
    for (const variable of pgVariablesInRequiredSource(candidate.source)) {
      currentBoundVariables.add(variable);
    }
    mergePgPlannerBoundDistinctRowsInPlace(currentBoundDistinctRows, candidate, outputRows);
    remaining = remaining.filter((entry) => entry.originalOrder !== candidate.originalOrder);
  }
  return totalCostRows;
}

function rankPgPlannerLookaheadCandidates(
  candidates: PgRequiredSourceChoice[],
  boundVariables: Set<string>,
  boundDistinctRows: Map<string, number>,
  inputRows: number,
): PgRequiredSourceChoice[] {
  return [...candidates].sort((left, right) => {
    const leftConnected = pgRequiredSourceConnected(left.source, boundVariables);
    const rightConnected = pgRequiredSourceConnected(right.source, boundVariables);
    const leftOutputRows = estimatePgPlannerAbstractOutputRows(
      left.source,
      left.baseRows,
      inputRows,
      leftConnected,
      boundDistinctRows,
      left.variableDistinctRows,
    );
    const rightOutputRows = estimatePgPlannerAbstractOutputRows(
      right.source,
      right.baseRows,
      inputRows,
      rightConnected,
      boundDistinctRows,
      right.variableDistinctRows,
    );
    const leftCost = estimatePgPlannerImmediateCostRows(left.source, left.baseRows, leftOutputRows, inputRows);
    const rightCost = estimatePgPlannerImmediateCostRows(right.source, right.baseRows, rightOutputRows, inputRows);
    return left.priority - right.priority
      || Number(!leftConnected) - Number(!rightConnected)
      || leftCost.totalCostRows - rightCost.totalCostRows
      || leftOutputRows - rightOutputRows
      || left.estimateRows - right.estimateRows
      || left.originalOrder - right.originalOrder;
  });
}

function pgVariablesInRequiredSource(source: PgRequiredSource): string[] {
  if (source.kind === 'pattern') {
    return variablesInPattern(source.pattern);
  }
  if (source.kind === 'values') {
    return source.source.variables;
  }
  return uniqueStrings([
    source.pattern.source,
    source.pattern.chunk,
    source.pattern.content,
    source.pattern.heading,
    source.pattern.score,
    source.pattern.scoreComponents,
    source.pattern.workspace,
    source.pattern.localPath,
    source.pattern.contentType,
    source.pattern.sourceKey,
    source.pattern.retrievalPoint,
    source.pattern.ordinal,
    source.pattern.level,
    source.pattern.startOffset,
    source.pattern.endOffset,
    ...(source.kind === 'text'
      ? [
          source.pattern.retrievalKind,
          source.pattern.entityProvenance,
        ]
      : [
          source.pattern.distance,
          source.pattern.provider,
          source.pattern.model,
          source.pattern.modelVersion,
          source.pattern.inputKind,
          source.pattern.inputHash,
          source.pattern.projectionPolicyVersion,
        ]),
  ].filter((value): value is string => typeof value === 'string' && value.length > 0));
}

function describePgPlannerSourceChoice(
  selected: PgRequiredSourceChoice,
  candidates: PgRequiredSourceChoice[],
): string {
  return `PostgresPlannerSourceChoice(selected:${describePgRequiredSourceName(selected.source)} candidates:${candidates.map((candidate) => (
    `${describePgRequiredSourceName(candidate.source)}[priority:${candidate.priority},connected:${candidate.connected},input:${candidate.inputRows},rows:${Math.max(0, Math.ceil(candidate.estimateRows))},base:${Math.max(0, Math.ceil(candidate.baseRows))},dist:${describePgPlannerDistinctRows(candidate.variableDistinctRows)},output:${Math.max(0, Math.ceil(candidate.outputRows))},cost:${Math.max(0, Math.ceil(candidate.costRows))},cpu:${Math.max(0, Math.ceil(candidate.cpuCostRows))},io:${Math.max(0, Math.ceil(candidate.ioCostRows))},future:${Math.max(0, Math.ceil(candidate.futureCostRows))},lookahead:${candidate.futureCostBounded ? 'bounded' : 'full'},total:${Math.max(0, Math.ceil(candidate.totalCostRows))},penalty:${candidate.disconnectedPenalty}]`
  )).join(',')})`;
}

function describePgPlannerDistinctRows(variableDistinctRows: Record<string, number>): string {
  const entries = Object.entries(variableDistinctRows)
    .filter(([, rows]) => Number.isFinite(rows) && rows > 0)
    .sort(([left], [right]) => left.localeCompare(right));
  return entries.length > 0
    ? entries.map(([variableName, rows]) => `${variableName}=${Math.max(1, Math.ceil(rows))}`).join('|')
    : 'none';
}

function describePgRequiredSourceName(source: PgRequiredSource): string {
  switch (source.kind) {
    case 'pattern':
      return `RdfBgpSource#${source.originalIndex}`;
    case 'values':
      return `ValuesSource#${source.originalIndex}`;
    case 'text':
      return `TextMatchSource#${source.originalIndex}`;
    case 'vector':
      return `VectorMatchSource#${source.originalIndex}`;
  }
}

function applyPgSearchCandidateBudget(query: RdfQuery): { query: RdfQuery; plan: string[] } {
  const budget = pgSearchCandidateBudget(query);
  if (budget === undefined) {
    return { query, plan: [] };
  }
  const rankedVariables = pgSearchRankInputVariables(query);
  if (rankedVariables.size === 0) {
    return { query, plan: [] };
  }

  const plan: string[] = [];
  const textSearch = (query.textSearch ?? []).map((pattern) => {
    if (!pattern.score || !rankedVariables.has(pattern.score) || hasSearchWindow(pattern)) {
      return pattern;
    }
    plan.push(`CandidateBudget(TextSearch limit:${budget} from-query-limit:${Math.max(0, query.limit ?? 0)})`);
    return { ...pattern, candidateLimit: budget };
  });
  const vectorSearch = (query.vectorSearch ?? []).map((pattern) => {
    if (!pattern.score || !rankedVariables.has(pattern.score) || hasSearchWindow(pattern)) {
      return pattern;
    }
    plan.push(`CandidateBudget(VectorSearch limit:${budget} from-query-limit:${Math.max(0, query.limit ?? 0)})`);
    return { ...pattern, candidateLimit: budget };
  });

  if (plan.length === 0) {
    return { query, plan: [] };
  }

  return {
    query: {
      ...query,
      ...(textSearch.length > 0 ? { textSearch } : {}),
      ...(vectorSearch.length > 0 ? { vectorSearch } : {}),
    },
    plan,
  };
}

function pgSearchCandidateBudget(query: RdfQuery): number | undefined {
  if (query.limit === undefined) {
    return undefined;
  }
  if ((query.textSearch?.length ?? 0) === 0 && (query.vectorSearch?.length ?? 0) === 0) {
    return undefined;
  }
  if (!query.orderBy?.some((entry) => (entry.direction ?? 'asc') === 'desc')) {
    return undefined;
  }
  const requestedRows = Math.max(0, query.limit + (query.offset ?? 0));
  if (requestedRows === 0) {
    return 0;
  }
  return Math.min(
    PG_SEARCH_CANDIDATE_BUDGET_MAX,
    Math.max(PG_SEARCH_CANDIDATE_BUDGET_MIN, requestedRows * PG_SEARCH_CANDIDATE_BUDGET_MULTIPLIER),
  );
}

function pgSearchRankInputVariables(query: RdfQuery): Set<string> {
  const rankedVariables = new Set<string>();
  for (const order of query.orderBy ?? []) {
    if ((order.direction ?? 'asc') !== 'desc') {
      continue;
    }
    const bind = query.binds?.find((entry) => entry.variable === order.variable);
    if (!bind) {
      continue;
    }
    for (const variable of bindExpressionVariables(bind.expression)) {
      rankedVariables.add(variable);
    }
  }
  return rankedVariables;
}

function bindExpressionVariables(expression: RdfBindExpression): Set<string> {
  const variables = new Set<string>();
  collectBindExpressionVariables(expression, variables);
  return variables;
}

function collectBindExpressionVariables(expression: RdfBindExpression, variables: Set<string>): void {
  switch (expression.type) {
    case 'variable':
      variables.add(expression.variable);
      return;
    case 'stringValue':
    case 'stringLength':
      variables.add(expression.variable);
      return;
    case 'term':
      return;
    case 'lowerCase':
    case 'upperCase':
    case 'numericValue':
    case 'iri':
      collectBindExpressionVariables(expression.expression, variables);
      return;
    case 'coalesce':
    case 'add':
    case 'multiply':
    case 'concat':
    case 'scalar':
      for (const child of expression.expressions) {
        collectBindExpressionVariables(child, variables);
      }
      return;
    case 'if':
      if (!Array.isArray(expression.condition)) collectBindExpressionVariables(expression.condition, variables);
      collectBindExpressionVariables(expression.then, variables);
      collectBindExpressionVariables(expression.else, variables);
      return;
    case 'substring':
      collectBindExpressionVariables(expression.expression, variables);
      collectBindExpressionVariables(expression.start, variables);
      if (expression.length) {
        collectBindExpressionVariables(expression.length, variables);
      }
      return;
    case 'strdt':
      collectBindExpressionVariables(expression.lexical, variables);
      collectBindExpressionVariables(expression.datatype, variables);
      return;
    case 'strlang':
      collectBindExpressionVariables(expression.lexical, variables);
      collectBindExpressionVariables(expression.language, variables);
      return;
    default: {
      const exhaustive: never = expression;
      throw new Error(`Unsupported RDF bind expression: ${JSON.stringify(exhaustive)}`);
    }
  }
}

function pgRequiredSourcePriority(source: PgRequiredSource): number {
  if ((source.kind === 'text' || source.kind === 'vector') && hasSearchWindow(source.pattern)) {
    return 0;
  }
  return 1;
}

function describePgSearchTopK(pattern: RdfTextSearchPattern | RdfVectorSearchPattern): string {
  return hasSearchWindow(pattern) ? 'source-local' : 'none';
}

function pgSearchSourceConnected(
  bindings: RdfBindingRow[],
  pattern: RdfTextSearchPattern | RdfVectorSearchPattern,
): boolean {
  const variables = [
    pattern.source,
    pattern.chunk,
    pattern.content,
    pattern.heading,
    pattern.score,
  ].filter((value): value is string => Boolean(value));
  if (pattern.source === undefined && variables.length === 0) {
    return true;
  }
  return bindings.some((binding) => variables.some((variableName) => binding[variableName] !== undefined));
}

function formatPlanRatio(value: number): string {
  if (!Number.isFinite(value)) {
    return '0.000';
  }
  return Math.max(0, Math.min(1, value)).toFixed(3);
}

function describeVectorSearchPlan(pattern: RdfVectorSearchPattern): string[] {
  const source = describeVectorSearch(pattern);
  const entries = [
    `VectorSearch(${source})`,
    `VectorMatchSource(${source})`,
  ];
  entries.push(...describeSearchScopePlan(pattern.scope));
  const topK = describeVectorSearchTopKPushdown(pattern);
  if (topK) {
    entries.push(topK, 'NoTsFullMaterialize(VectorSearch)');
  }
  return entries;
}

function describeVectorSearchTopKPushdown(pattern: RdfVectorSearchPattern): string | undefined {
  const window = describeSearchWindow(pattern.limit ?? pattern.candidateLimit, pattern.offset).trim();
  if (!window) {
    return undefined;
  }
  const order = describeSearchOrder(pattern.orderBy).trim();
  return `TopKPushdown(VectorSearch ${[window, order].filter(Boolean).join(' ')})`;
}

function describeTextSearchTopKPushdown(pattern: RdfTextSearchPattern): string | undefined {
  const window = describeSearchWindow(pattern.limit ?? pattern.candidateLimit, pattern.offset).trim();
  if (!window) {
    return undefined;
  }
  const order = describeSearchOrder(pattern.orderBy).trim();
  return `TopKPushdown(TextSearch ${[window, order].filter(Boolean).join(' ')})`;
}

function describeTextSearchPerSourceCap(pattern: RdfTextSearchPattern): string | undefined {
  if (pattern.perSourceLimit === undefined || !Number.isFinite(pattern.perSourceLimit)) {
    return undefined;
  }
  return `PerSourceCap(TextSearch per-source:${Math.max(0, Math.trunc(pattern.perSourceLimit))})`;
}

function describeSearchScopePlan(scope: RdfTextSearchPattern['scope']): string[] {
  if (!scope) {
    return [];
  }
  const entries: string[] = [];
  const pathParts = [
    scope.workspace ? `workspace:${scope.workspace}` : undefined,
    scope.sourcePrefix ? `prefix:${scope.sourcePrefix}` : undefined,
    scope.localPathPrefix ? `local-path-prefix:${scope.localPathPrefix}` : undefined,
  ].filter(Boolean);
  if (pathParts.length > 0) {
    entries.push(`PathScopeSource(${pathParts.join(',')})`);
  }
  const aclParts = [
    scope.accessBasePath ? `base-path:${scope.accessBasePath}` : undefined,
    scope.allowedSources ? `allowed:${scope.allowedSources.length}` : undefined,
    scope.deniedSources?.length ? `denied:${scope.deniedSources.length}` : undefined,
    scope.deniedSourcePrefixes?.length ? `denied-prefix:${scope.deniedSourcePrefixes.length}` : undefined,
  ].filter(Boolean);
  if (aclParts.length > 0) {
    entries.push(`AclScopeSource(${aclParts.join(' ')})`);
  }
  return entries;
}

function describeVectorSearch(pattern: RdfVectorSearchPattern): string {
  const bindings = [
    pattern.source ? `source:?${pattern.source}` : undefined,
    pattern.chunk ? `chunk:?${pattern.chunk}` : undefined,
    pattern.content ? `content:?${pattern.content}` : undefined,
    pattern.heading ? `heading:?${pattern.heading}` : undefined,
    pattern.score ? `score:?${pattern.score}` : undefined,
    pattern.distance ? `distance:?${pattern.distance}` : undefined,
  ].filter(Boolean).join(',');
  const scope = pattern.scope?.workspace
    ? `workspace:${pattern.scope.workspace}`
    : pattern.scope?.sourcePrefix
      ? `prefix:${pattern.scope.sourcePrefix}`
      : '*';
  const metric = pattern.metric ?? 'cosine';
  return `${metric}:${pattern.embedding.length}d@${scope}${bindings ? ` ${bindings}` : ''}${describeSearchWindow(pattern.limit, pattern.offset)}${describeSearchOrder(pattern.orderBy)}`;
}

function describeSearchWindow(limit?: number, offset?: number): string {
  const parts = [
    limit !== undefined ? `limit:${Math.max(0, limit)}` : undefined,
    offset !== undefined ? `offset:${Math.max(0, offset)}` : undefined,
  ].filter(Boolean);
  return parts.length > 0 ? ` ${parts.join(',')}` : '';
}

function describeSearchOrder(orderBy: Array<{ field: string; direction?: 'asc' | 'desc' }> | undefined): string {
  if (!orderBy?.length) {
    return '';
  }
  return ` order:${orderBy.map((entry) => `${entry.field}:${entry.direction ?? 'asc'}`).join(',')}`;
}

function textSearchOptions(pattern: RdfTextSearchPattern, exactSource?: string): RdfTextSearchOptions {
  return {
    query: pattern.query,
    source: exactSource,
    workspace: pattern.scope?.workspace,
    sourcePrefix: pattern.scope?.sourcePrefix,
    localPathPrefix: pattern.scope?.localPathPrefix,
    allowedSources: pattern.scope?.allowedSources,
    deniedSources: pattern.scope?.deniedSources,
    deniedSourcePrefixes: pattern.scope?.deniedSourcePrefixes,
    entities: pattern.entities,
    limit: pattern.limit ?? pattern.candidateLimit,
    offset: pattern.offset,
    perSourceLimit: pattern.perSourceLimit,
    orderBy: pattern.orderBy,
  };
}

function vectorSearchOptions(pattern: RdfVectorSearchPattern, exactSource?: string): RdfVectorSearchOptions {
  return {
    embedding: pattern.embedding,
    metric: pattern.metric,
    provider: pattern.vectorProvider,
    model: pattern.vectorModel,
    modelVersion: pattern.vectorModelVersion,
    inputKind: pattern.vectorInputKind,
    inputHash: pattern.vectorInputHash,
    projectionPolicyVersion: pattern.vectorProjectionPolicyVersion,
    source: exactSource,
    workspace: pattern.scope?.workspace,
    sourcePrefix: pattern.scope?.sourcePrefix,
    localPathPrefix: pattern.scope?.localPathPrefix,
    allowedSources: pattern.scope?.allowedSources,
    deniedSources: pattern.scope?.deniedSources,
    deniedSourcePrefixes: pattern.scope?.deniedSourcePrefixes,
    limit: pattern.limit ?? pattern.candidateLimit,
    offset: pattern.offset,
    threshold: pattern.threshold,
    orderBy: pattern.orderBy,
  };
}

interface PgBoundTermBatchCandidate {
  key: PgPatternKey;
  variable: string;
  terms: Term[];
  buckets: Map<string, RdfBindingRow[]>;
  unbatched: RdfBindingRow[];
}

function pgBoundTermBatchCandidate(
  input: RdfBindingRow[],
  pattern: RdfQueryPattern,
): PgBoundTermBatchCandidate | undefined {
  if (input.length < PG_FACTS_BATCH_BOUND_TERM_MIN_ROWS) {
    return undefined;
  }
  const keyOrder: PgPatternKey[] = ['subject', 'object', 'predicate', 'graph'];
  for (const key of keyOrder) {
    const patternValue = pattern[key];
    if (!isVariable(patternValue)) {
      continue;
    }
    const buckets = new Map<string, RdfBindingRow[]>();
    const termsByKey = new Map<string, Term>();
    const unbatched: RdfBindingRow[] = [];
    for (const binding of input) {
      const term = binding[patternValue.variable];
      if (!term || !termKindsForPatternKey(key).includes(postgresRdfTermKind(term))) {
        unbatched.push(binding);
        continue;
      }
      const termKey = termToId(term as any);
      termsByKey.set(termKey, term);
      const bucket = buckets.get(termKey);
      if (bucket) {
        bucket.push(binding);
      } else {
        buckets.set(termKey, [binding]);
      }
    }
    if (termsByKey.size >= PG_FACTS_BATCH_BOUND_TERM_MIN_ROWS) {
      return {
        key,
        variable: patternValue.variable,
        terms: [...termsByKey.values()],
        buckets,
        unbatched,
      };
    }
  }
  return undefined;
}

function canUseGlobalSearchForBoundSources(
  input: RdfBindingRow[],
  pattern: RdfTextSearchPattern | RdfVectorSearchPattern,
  sourceVariable: string,
): boolean {
  return !hasSearchWindow(pattern) && boundSearchSourceCount(input, sourceVariable) > PG_BOUND_SOURCE_EXACT_SEARCH_MAX;
}

function boundSearchSourceCount(input: RdfBindingRow[], sourceVariable: string): number {
  return boundSearchSourceValues(input, sourceVariable).length;
}

function boundSearchSourceValues(input: RdfBindingRow[], sourceVariable: string): string[] {
  const sources = new Set<string>();
  for (const binding of input) {
    const term = binding[sourceVariable];
    if (term?.termType === 'NamedNode') {
      sources.add(term.value);
    }
  }
  return [...sources];
}

function bindTextSearchResultsBySource(
  input: RdfBindingRow[],
  pattern: RdfTextSearchPattern,
  sourceVariable: string,
  results: RdfTextSearchResult[],
): RdfBindingRow[] {
  return bindSearchResultsBySource(input, sourceVariable, results, (binding, result) => bindTextSearchResult(binding, pattern, result));
}

function bindVectorSearchResultsBySource(
  input: RdfBindingRow[],
  pattern: RdfVectorSearchPattern,
  sourceVariable: string,
  results: RdfVectorSearchResult[],
): RdfBindingRow[] {
  return bindSearchResultsBySource(input, sourceVariable, results, (binding, result) => bindVectorSearchResult(binding, pattern, result));
}

function bindSearchResultsBySource<Result extends { source: string }>(
  input: RdfBindingRow[],
  sourceVariable: string,
  results: Result[],
  bind: (binding: RdfBindingRow, result: Result) => RdfBindingRow | null,
): RdfBindingRow[] {
  const resultsBySource = new Map<string, Result[]>();
  for (const result of results) {
    const bucket = resultsBySource.get(result.source);
    if (bucket) {
      bucket.push(result);
    } else {
      resultsBySource.set(result.source, [result]);
    }
  }

  const output: RdfBindingRow[] = [];
  for (const binding of input) {
    const term = binding[sourceVariable];
    const candidates = term === undefined
      ? results
      : term.termType === 'NamedNode'
        ? resultsBySource.get(term.value) ?? []
        : [];
    for (const result of candidates) {
      const next = bind(binding, result);
      if (next) {
        output.push(next);
      }
    }
  }
  return output;
}

function canUseBoundSourceSearch(
  input: RdfBindingRow[],
  pattern: RdfTextSearchPattern | RdfVectorSearchPattern,
  sourceVariable: string,
): boolean {
  if (hasSearchWindow(pattern)) {
    return false;
  }

  const boundSources = new Set<string>();
  let sawBound = false;

  for (const binding of input) {
    const term = binding[sourceVariable];
    if (!term) {
      continue;
    }

    sawBound = true;
    if (term.termType !== 'NamedNode') {
      continue;
    }

    boundSources.add(term.value);
  }

  return sawBound && boundSources.size > 0 && boundSources.size <= PG_BOUND_SOURCE_EXACT_SEARCH_MAX;
}

function hasSearchWindow(pattern: RdfTextSearchPattern | RdfVectorSearchPattern): boolean {
  return pattern.limit !== undefined || pattern.offset !== undefined;
}

function bindTextSearchResult(
  binding: RdfBindingRow,
  pattern: RdfTextSearchPattern,
  result: RdfTextSearchResult,
): RdfBindingRow | null {
  const next = { ...binding };
  const chunkResource = `${result.source}#chunk-${encodeURIComponent(result.chunkKey)}`;
  const candidates: Array<[string | undefined, Term | undefined]> = [
    [pattern.source, DataFactory.namedNode(result.source) as Term],
    [pattern.chunk, DataFactory.namedNode(chunkResource) as Term],
    [pattern.content, DataFactory.literal(result.content) as Term],
    [pattern.heading, result.heading ? DataFactory.literal(result.heading) as Term : undefined],
    [pattern.score, decimalLiteral(result.score)],
    [pattern.scoreComponents, result.scoreComponents ? DataFactory.literal(JSON.stringify(result.scoreComponents)) as Term : undefined],
    [pattern.workspace, DataFactory.namedNode(result.workspace) as Term],
    [pattern.localPath, result.localPath ? DataFactory.literal(result.localPath) as Term : undefined],
    [pattern.contentType, result.contentType ? DataFactory.literal(result.contentType) as Term : undefined],
    [pattern.sourceKey, DataFactory.literal(result.sourceKey) as Term],
    [pattern.retrievalPoint, DataFactory.literal(result.retrievalPointKey) as Term],
    [pattern.retrievalKind, DataFactory.literal(result.retrievalKind) as Term],
    [pattern.entityProvenance, DataFactory.literal(JSON.stringify(result.entities)) as Term],
    [pattern.ordinal, integerLiteral(result.ordinal)],
    [pattern.level, integerLiteral(result.level)],
    [pattern.startOffset, integerLiteral(result.startOffset)],
    [pattern.endOffset, integerLiteral(result.endOffset)],
  ];

  for (const [variableName, term] of candidates) {
    if (!variableName || !term) {
      continue;
    }
    const existing = next[variableName];
    if (existing && !sameTerm(existing, term)) {
      return null;
    }
    next[variableName] = term;
  }
  return next;
}

function bindVectorSearchResult(
  binding: RdfBindingRow,
  pattern: RdfVectorSearchPattern,
  result: RdfVectorSearchResult,
): RdfBindingRow | null {
  const next = { ...binding };
  const chunkResource = `${result.source}#chunk-${encodeURIComponent(result.chunkKey)}`;
  const candidates: Array<[string | undefined, Term | undefined]> = [
    [pattern.source, DataFactory.namedNode(result.source) as Term],
    [pattern.chunk, DataFactory.namedNode(chunkResource) as Term],
    [pattern.content, DataFactory.literal(result.content) as Term],
    [pattern.heading, result.heading ? DataFactory.literal(result.heading) as Term : undefined],
    [pattern.score, decimalLiteral(result.score)],
    [pattern.distance, decimalLiteral(result.distance)],
    [pattern.scoreComponents, result.scoreComponents ? DataFactory.literal(JSON.stringify(result.scoreComponents)) as Term : undefined],
    [pattern.workspace, DataFactory.namedNode(result.workspace) as Term],
    [pattern.localPath, result.localPath ? DataFactory.literal(result.localPath) as Term : undefined],
    [pattern.contentType, result.contentType ? DataFactory.literal(result.contentType) as Term : undefined],
    [pattern.sourceKey, DataFactory.literal(result.sourceKey) as Term],
    [pattern.retrievalPoint, DataFactory.literal(result.retrievalPointKey) as Term],
    [pattern.ordinal, integerLiteral(result.ordinal)],
    [pattern.level, integerLiteral(result.level)],
    [pattern.startOffset, integerLiteral(result.startOffset)],
    [pattern.endOffset, integerLiteral(result.endOffset)],
    [pattern.provider, result.provider ? DataFactory.literal(result.provider) as Term : undefined],
    [pattern.model, result.model ? DataFactory.literal(result.model) as Term : undefined],
    [pattern.modelVersion, result.modelVersion ? DataFactory.literal(result.modelVersion) as Term : undefined],
    [pattern.inputKind, result.inputKind ? DataFactory.literal(result.inputKind) as Term : undefined],
    [pattern.inputHash, result.inputHash ? DataFactory.literal(result.inputHash) as Term : undefined],
    [pattern.projectionPolicyVersion, result.projectionPolicyVersion ? DataFactory.literal(result.projectionPolicyVersion) as Term : undefined],
  ];

  for (const [variableName, term] of candidates) {
    if (!variableName || !term) {
      continue;
    }
    const existing = next[variableName];
    if (existing && !sameTerm(existing, term)) {
      return null;
    }
    next[variableName] = term;
  }
  return next;
}

function integerLiteral(value: number): Term {
  return DataFactory.literal(String(value), DataFactory.namedNode(XSD_INTEGER)) as Term;
}

function isRdfTextIndexOptions(input: RdfTextIndexInput | undefined): input is RdfTextIndexOptions {
  return input !== undefined && typeof (input as RdfTextIndexOptions).path === 'string'
    && !isRdfTextIndexLike(input);
}

function isPostgresRdfTextIndexOptions(input: RdfTextIndexInput | undefined): input is PostgresRdfTextIndexOptions {
  if (input === undefined || isRdfTextIndexLike(input) || isRdfTextIndexOptions(input)) {
    return false;
  }
  const options = input as PostgresRdfTextIndexOptions;
  return options.driver === 'pg'
    || options.driver === 'pglite'
    || typeof options.connectionString === 'string'
    || typeof options.dataDir === 'string'
    || typeof options.host === 'string'
    || typeof options.port === 'number'
    || typeof options.database === 'string'
    || typeof options.user === 'string'
    || typeof options.password === 'string'
    || options.pool !== undefined
    || typeof options.autoOpen === 'boolean';
}

function isRdfTextIndexLike(input: RdfTextIndexInput | undefined): input is RdfTextIndexLike {
  return input !== undefined
    && typeof (input as Partial<RdfTextIndexLike>).indexText === 'function'
    && typeof (input as Partial<RdfTextIndexLike>).search === 'function';
}

function isRdfVectorIndexOptions(input: RdfVectorIndexInput | undefined): input is RdfVectorIndexOptions {
  return input !== undefined && typeof (input as RdfVectorIndexOptions).path === 'string'
    && !isRdfVectorIndexLike(input);
}

function isPostgresRdfVectorIndexOptions(input: RdfVectorIndexInput | undefined): input is PostgresRdfVectorIndexOptions {
  if (input === undefined || isRdfVectorIndexLike(input) || isRdfVectorIndexOptions(input)) {
    return false;
  }
  const options = input as PostgresRdfVectorIndexOptions;
  return options.driver === 'pg'
    || options.driver === 'pglite'
    || typeof options.connectionString === 'string'
    || typeof options.dataDir === 'string'
    || typeof options.host === 'string'
    || typeof options.port === 'number'
    || typeof options.database === 'string'
    || typeof options.user === 'string'
    || typeof options.password === 'string'
    || options.backend === 'pgvector'
    || options.backend === 'component'
    || options.pool !== undefined
    || typeof options.autoOpen === 'boolean';
}

function isRdfVectorIndexLike(input: RdfVectorIndexInput | undefined): input is RdfVectorIndexLike {
  return input !== undefined
    && typeof (input as Partial<RdfVectorIndexLike>).indexVector === 'function'
    && typeof (input as Partial<RdfVectorIndexLike>).search === 'function';
}

function uniqueStrings(values: string[]): string[] {
  return [...new Set(values)];
}

function normalizedSourceScopeValues(values: string[]): string[] {
  return [...new Set(values.filter((value) => value.length > 0))].sort();
}

function sourceScopeHasFilters(scope: RdfSourceScope | undefined): boolean {
  return !!scope
    && (
      !!scope.sourcePrefix
      || !!scope.localPathPrefix
      || scope.allowedSources !== undefined
      || (scope.deniedSources?.length ?? 0) > 0
      || (scope.deniedSourcePrefixes?.length ?? 0) > 0
    );
}

function pgTextPrefixCondition(column: string, prefix: string, builder: PgSqlBuilder): string {
  const lower = builder.add(prefix);
  const upper = builder.add(`${prefix}\uffff`);
  const exact = builder.add(prefix);
  return `(${column} COLLATE "C") >= (${lower} COLLATE "C") AND (${column} COLLATE "C") < (${upper} COLLATE "C") AND starts_with(${column}, ${exact})`;
}

function rdfAccessControlCacheInvalidation(
  quads: readonly Quad[],
  source?: RdfSourceInput,
): RdfAccessControlCacheInvalidation | undefined {
  const fallbackScopes = [
    ...accessControlAffectedScopes(source?.source, source?.workspace, source?.sourceVersion),
    ...accessControlAffectedScopes(source?.localPath, source?.workspace, source?.sourceVersion),
    ...quads.flatMap((value) => accessControlAffectedScopes(value.graph.value)),
  ];
  const sourceKeys = accessControlInvalidationSourceKeys(quads, source);
  const sourceTargets = accessControlOverrideTargets(quads, source, sourceKeys);
  if (fallbackScopes.length === 0 && sourceKeys.length === 0 && sourceTargets.length === 0) {
    return undefined;
  }
  return {
    fallbackScopes: mergeAccessControlInvalidationScopes(fallbackScopes),
    sourceKeys,
    sourceTargets,
  };
}

function rdfSourceAccessControlCacheInvalidation(
  source?: string | null,
  localPath?: string | null,
  workspace?: string | null,
  sourceVersion?: string | null,
): RdfAccessControlCacheInvalidation | undefined {
  const fallbackScopes = [
    ...accessControlAffectedScopes(source, workspace, sourceVersion),
    ...accessControlAffectedScopes(localPath, workspace, sourceVersion),
  ];
  const sourceKeys = uniqueStrings([
    ...accessControlSourceKeys(source, workspace),
    ...accessControlSourceKeys(localPath, workspace),
  ]);
  if (fallbackScopes.length === 0 && sourceKeys.length === 0) {
    return undefined;
  }
  return {
    fallbackScopes: mergeAccessControlInvalidationScopes(fallbackScopes),
    sourceKeys,
    sourceTargets: [],
  };
}

function accessControlInvalidationSourceKeys(
  quads: readonly Quad[],
  source?: RdfSourceInput,
): string[] {
  return uniqueStrings([
    ...accessControlSourceKeys(source?.source, source?.workspace),
    ...accessControlSourceKeys(source?.localPath, source?.workspace),
    ...quads.flatMap((value) => accessControlSourceKeys(value.graph.value)),
  ]);
}

function accessControlOverrideTargets(
  quads: readonly Quad[],
  source: RdfSourceInput | undefined,
  sourceKeys: string[],
): RdfAccessControlOverrideTargets[] {
  const targetsBySource = new Map<string, Set<string>>();
  const sourceInputKeys = uniqueStrings([
    ...accessControlSourceKeys(source?.source, source?.workspace),
    ...accessControlSourceKeys(source?.localPath, source?.workspace),
  ]);
  const allTargetBasePaths = new Set<string>();

  for (const value of quads) {
    const target = accessControlOverrideTargetBasePath(value);
    if (!target) {
      continue;
    }
    allTargetBasePaths.add(target);
    for (const sourceKey of accessControlSourceKeys(value.graph.value)) {
      addMapSetValue(targetsBySource, sourceKey, target);
    }
  }

  for (const sourceKey of sourceInputKeys) {
    for (const target of allTargetBasePaths) {
      addMapSetValue(targetsBySource, sourceKey, target);
    }
  }

  return sourceKeys
    .map((sourceKey) => ({
      sourceKey,
      basePaths: [...(targetsBySource.get(sourceKey) ?? new Set<string>())].sort(),
      sourceVersion: source?.sourceVersion ?? null,
    }))
    .filter((target) => target.basePaths.length > 0);
}

function accessControlInvalidationScopesForTargetReplacements(
  storedTargets: RdfAccessControlOverrideTargets[],
  currentTargets: RdfAccessControlOverrideTargets[],
): RdfAccessControlInvalidationScope[] {
  const targetsBySource = new Map<string, {
    basePaths: Set<string>;
    permissionVersions: Set<string> | null;
  }>();
  for (const target of [...storedTargets, ...currentTargets]) {
    let sourceTargets = targetsBySource.get(target.sourceKey);
    if (!sourceTargets) {
      sourceTargets = {
        basePaths: new Set<string>(),
        permissionVersions: new Set<string>(),
      };
      targetsBySource.set(target.sourceKey, sourceTargets);
    }
    for (const basePath of target.basePaths) {
      sourceTargets.basePaths.add(basePath);
    }
    if (target.sourceVersion) {
      sourceTargets.permissionVersions?.add(target.sourceVersion);
    } else {
      sourceTargets.permissionVersions = null;
    }
  }

  const scopes: RdfAccessControlInvalidationScope[] = [];
  for (const sourceTargets of targetsBySource.values()) {
    const permissionVersions = sourceTargets.permissionVersions === null
      ? null
      : [...sourceTargets.permissionVersions].sort();
    for (const basePath of sourceTargets.basePaths) {
      scopes.push({ basePath, permissionVersions });
    }
  }
  return mergeAccessControlInvalidationScopes(scopes);
}

function mergeAccessControlInvalidationScopes(
  scopes: RdfAccessControlInvalidationScope[],
): RdfAccessControlInvalidationScope[] {
  const versionsByBasePath = new Map<string, Set<string> | null>();
  for (const scope of scopes) {
    const existing = versionsByBasePath.get(scope.basePath);
    if (existing === null) {
      continue;
    }
    if (scope.permissionVersions === null) {
      versionsByBasePath.set(scope.basePath, null);
      continue;
    }
    const next = existing ?? new Set<string>();
    for (const version of scope.permissionVersions) {
      next.add(version);
    }
    versionsByBasePath.set(scope.basePath, next);
  }

  return [...versionsByBasePath.entries()]
    .map(([basePath, versions]) => ({
      basePath,
      permissionVersions: versions === null ? null : [...versions].sort(),
    }))
    .sort((left, right) => left.basePath.localeCompare(right.basePath));
}

function addMapSetValue(map: Map<string, Set<string>>, key: string, value: string): void {
  const existing = map.get(key);
  if (existing) {
    existing.add(value);
    return;
  }
  map.set(key, new Set([value]));
}

function accessControlOverrideTargetBasePath(value: Quad): string | undefined {
  const predicate = value.predicate.value;
  if (predicate === ACL_ACCESS_TO || predicate === ACL_DEFAULT || predicate === ACP_APPLY) {
    return value.object.termType === 'NamedNode'
      ? normalizeAccessControlTargetPath(value.object.value)
      : undefined;
  }
  if (predicate === ACP_ACCESS_CONTROL) {
    return value.subject.termType === 'NamedNode'
      ? normalizeAccessControlTargetPath(value.subject.value)
      : undefined;
  }
  return undefined;
}

function accessControlSourceKeys(value?: string | null, workspace?: string | null): string[] {
  if (typeof value !== 'string' || !isAccessControlResourcePath(value)) {
    return [];
  }
  return [normalizeAccessControlResourcePath(value, workspace)];
}

function accessControlAffectedScopes(
  value?: string | null,
  workspace?: string | null,
  sourceVersion?: string | null,
): RdfAccessControlInvalidationScope[] {
  return accessControlAffectedBasePaths(value, workspace).map((basePath) => ({
    basePath,
    permissionVersions: sourceVersion ? [sourceVersion] : null,
  }));
}

function accessControlAffectedBasePaths(value?: string | null, workspace?: string | null): string[] {
  if (typeof value !== 'string' || !isAccessControlResourcePath(value)) {
    return [];
  }
  const normalized = normalizeAccessControlResourcePath(value, workspace);
  const affected = affectedBasePathForAccessControlResource(normalized);
  return affected ? [affected] : [];
}

function isAccessControlResourcePath(value: string): boolean {
  const normalized = value.split(/[?#]/, 1)[0] ?? value;
  return normalized.endsWith('.acl')
    || normalized.endsWith('/.acl')
    || normalized.endsWith('.acr')
    || normalized.endsWith('/.acr')
    || normalized.includes('/.acr/');
}

function normalizeAccessControlResourcePath(value: string, workspace?: string | null): string {
  try {
    const url = workspace ? new URL(value, workspace) : new URL(value);
    url.hash = '';
    url.search = '';
    return url.href;
  } catch {
    return value.split(/[?#]/, 1)[0] ?? value;
  }
}

function normalizeAccessControlTargetPath(value: string): string {
  try {
    const url = new URL(value);
    url.hash = '';
    url.search = '';
    return url.href;
  } catch {
    return value.split(/[?#]/, 1)[0] ?? value;
  }
}

function affectedBasePathForAccessControlResource(value: string): string | undefined {
  if (value.endsWith('/.acl')) {
    return value.slice(0, -'.acl'.length);
  }
  if (value.endsWith('.acl')) {
    return value.slice(0, -'.acl'.length);
  }
  if (value.endsWith('/.acr')) {
    return value.slice(0, -'.acr'.length);
  }
  if (value.endsWith('.acr')) {
    return value.slice(0, -'.acr'.length);
  }
  const nestedAcrIndex = value.indexOf('/.acr/');
  if (nestedAcrIndex >= 0) {
    return `${value.slice(0, nestedAcrIndex)}/`;
  }
  return undefined;
}

function parsePgAccelerationCapabilities(value: unknown): string[] {
  if (typeof value !== 'string') {
    return [];
  }
  return value
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean);
}

function parseJsonObject(value: unknown): Record<string, unknown> {
  if (typeof value !== 'string') {
    return {};
  }
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : {};
  } catch {
    return {};
  }
}

function patternKeyForVariable(variables: Partial<Record<PgPatternKey, string>>, variableName: string): PgPatternKey | undefined {
  for (const key of PATTERN_KEYS) {
    if (variables[key] === variableName) {
      return key;
    }
  }
  return undefined;
}

function patternHasIdSet(resolved: PgResolvedPattern): boolean {
  return PATTERN_KEYS.some((key) => (resolved.idSets[key]?.length ?? 0) > 0);
}

function uniqueNumbers(values: number[]): number[] {
  return [...new Set(values)];
}

function intersectNumbers(left: number[], right: number[]): number[] {
  const rightSet = new Set(right);
  return uniqueNumbers(left.filter((value) => rightSet.has(value)));
}

function joinSourceVariables(source: PgJoinSource): string[] {
  return uniqueStrings(Object.values(source.entry.variables).filter((value): value is string => Boolean(value)));
}

function pgPatternKeyForIndexedColumn(column: PgIndexedColumn): PgPatternKey {
  switch (column) {
    case 'graph_id':
      return 'graph';
    case 'subject_id':
      return 'subject';
    case 'predicate_id':
      return 'predicate';
    case 'object_id':
      return 'object';
    default: {
      const exhaustive: never = column;
      throw new Error(`Unsupported PostgreSQL RDF indexed column: ${String(exhaustive)}`);
    }
  }
}

function joinSolutionMappingKeyExpression(variableAliases: Map<string, string>, variables?: string[]): string {
  const variableNames = uniqueStrings(variables ?? [...variableAliases.keys()]);
  if (variableNames.length === 0) return '1';
  return variableNames.map((variableName) => {
    const alias = variableAliases.get(variableName);
    if (!alias) throw new Error(`Postgres RDF-3X COUNT(DISTINCT *) cannot read unbound variable: ${variableName}`);
    return `source.${alias}`;
  }).join(` || ':' || `);
}

function sumSpaceObjects(objects: RdfIndexSpaceObject[], kind: RdfIndexSpaceObject['kind']): number {
  return objects
    .filter((object) => object.kind === kind)
    .reduce((sum, object) => sum + object.bytes, 0);
}

function postgresRdfTermKind(term: Term): RdfTermKind {
  switch (term.termType) {
    case 'NamedNode':
      return 'iri';
    case 'BlankNode':
      return 'blank';
    case 'Literal':
      return 'literal';
    case 'DefaultGraph':
      return 'default_graph';
    default:
      return 'iri';
  }
}

const INTEGER_RESULT_KEYS = new Set([
  'id',
  'graph_id',
  'subject_id',
  'predicate_id',
  'object_id',
  'source_file_id',
  'source_line_no',
  'datatype_id',
  'count',
  'term_count',
  'quad_count',
  'source_count',
  'graph_count',
]);
const INTEGER_ALIAS_RESULT_KEY = /^(?:v|a)\d+$/;

function uniqueQuads(quads: Quad[]): Quad[] {
  const seen = new Set<string>();
  const result: Quad[] = [];
  for (const value of quads) {
    const key = [
      value.graph.termType,
      value.graph.value,
      value.subject.termType,
      value.subject.value,
      value.predicate.termType,
      value.predicate.value,
      value.object.termType,
      value.object.value,
      value.object.termType === 'Literal' ? value.object.language : '',
      value.object.termType === 'Literal' ? value.object.datatype.value : '',
    ].join('\u001f');
    if (!seen.has(key)) {
      seen.add(key);
      result.push(value);
    }
  }
  return result;
}


/**
 * Reasons the native ABI may publish for an `unsupported` result. Only these exact enum values
 * survive into logs; anything else collapses to `unknown-native-error` so an upstream message can
 * never smuggle a query, URI, principal, token or response body into a log line.
 */
const NATIVE_SPARQL_UNSUPPORTED_REASONS = new Set([
  'query-options-failed',
  'query-options-invalid',
  'query-options-missing',
  'access-scope-unsupported',
  'operation-unsupported',
  'query-unsupported',
  'unsupported-query',
]);

const NATIVE_SPARQL_OPTION_KEYS = [
  'basePath',
  'sourceUri',
  'defaultDataset',
  'operation',
  'timeoutMs',
  'acceptMediaType',
  'loadDocument',
  'accessScope',
  'vectorQuery',
] as const;

const NATIVE_SPARQL_OPERATIONS = new Set(['queryBindings', 'queryBoolean', 'queryQuads', 'prepareUpdate']);
const NATIVE_SPARQL_DATASETS = new Set(['physical', 'exactSource', 'scopedUnion']);
const NATIVE_SPARQL_SCOPE_MODES = new Set(['read', 'append', 'delete', 'write']);
const NATIVE_SPARQL_METRICS = new Set(['cosine', 'dot', 'euclidean']);

function nativeSparqlUnsupportedReason(result: Pick<RdfNativeSparqlResult, 'error' | 'body'>): string {
  for (const candidate of [result.error, result.body]) {
    if (typeof candidate !== 'string') continue;
    const sample = candidate.slice(0, 512);
    for (const reason of NATIVE_SPARQL_UNSUPPORTED_REASONS) {
      if (sample.includes(reason)) return reason;
    }
  }
  return 'unknown-native-error';
}

function nativeSparqlValueType(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  return typeof value;
}

function nativeSparqlEnum(value: unknown, allowed: ReadonlySet<string>): string {
  return typeof value === 'string' && allowed.has(value) ? value : value === undefined ? 'absent' : 'invalid';
}

function nativeSparqlList(value: unknown): string {
  if (value === undefined) return 'absent';
  if (!Array.isArray(value)) return 'invalid';
  return value.every((item) => typeof item === 'string') ? `${value.length}:valid` : `${value.length}:invalid`;
}

function nativeSparqlTimeoutBucket(value: unknown): string {
  if (value === undefined) return 'absent';
  if (typeof value !== 'number' || !Number.isFinite(value)) return 'invalid';
  if (value <= 0) return 'zero-or-negative';
  if (value <= 1_000) return '1-1000';
  if (value <= 30_000) return '1001-30000';
  if (value <= 300_000) return '30001-300000';
  return 'over-300000';
}

function nativeSparqlObject(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

/**
 * Bounded, typed description of an unsupported native SPARQL call.
 *
 * Deliberately never serializes wire options: a `basePath`/`sourceUri` can carry query-string
 * credentials, an access scope can carry principals and graph URLs, and the upstream error/body is
 * arbitrary text. Callers get enum presence and cardinality only.
 */
export function nativeSparqlUnsupportedDiagnostic(
  options: Record<string, unknown>,
  result: Pick<RdfNativeSparqlResult, 'error' | 'body'>,
): string {
  const parts = [
    `reason=${nativeSparqlUnsupportedReason(result)}`,
    `optionTypes=${NATIVE_SPARQL_OPTION_KEYS
      .filter((key) => key in options)
      .map((key) => `${key}:${nativeSparqlValueType(options[key])}`)
      .join(',') || 'none'}`,
    `basePath=${options.basePath === undefined ? 'absent' : 'present'}`,
    `sourceUri=${options.sourceUri === undefined ? 'absent' : 'present'}`,
    `operation=${nativeSparqlEnum(options.operation, NATIVE_SPARQL_OPERATIONS)}`,
    `defaultDataset=${nativeSparqlEnum(options.defaultDataset, NATIVE_SPARQL_DATASETS)}`,
    `timeoutMs=${nativeSparqlTimeoutBucket(options.timeoutMs)}`,
    `acceptMediaType=${options.acceptMediaType === undefined ? 'absent' : 'present'}`,
  ];

  const loadDocument = nativeSparqlObject(options.loadDocument);
  if (!loadDocument) {
    parts.push(`loadDocument=${options.loadDocument === undefined ? 'absent' : 'invalid'}`);
  } else {
    const bodyLength = typeof loadDocument.body === 'string' ? loadDocument.body.length : -1;
    parts.push(
      `loadDocument=present(sourceUri:${loadDocument.sourceUri === undefined ? 'absent' : 'present'},`
      + `mediaType:${loadDocument.mediaType === undefined ? 'absent' : 'present'},`
      + `bodyLength:${bodyLength >= 0 ? bodyLength : 'invalid'})`,
    );
  }

  const scope = nativeSparqlObject(options.accessScope);
  if (!scope) {
    parts.push(`accessScope=${options.accessScope === undefined ? 'absent' : 'invalid'}`);
  } else {
    parts.push(
      `accessScope=present(basePath:${scope.basePath === undefined ? 'absent' : 'present'},`
      + `mode:${nativeSparqlEnum(scope.mode, NATIVE_SPARQL_SCOPE_MODES)},`
      + `allowedGraphUrls:${nativeSparqlList(scope.allowedGraphUrls)},`
      + `deniedGraphUrls:${nativeSparqlList(scope.deniedGraphUrls)},`
      + `deniedGraphPrefixes:${nativeSparqlList(scope.deniedGraphPrefixes)},`
      + `allowedSourceUrls:${nativeSparqlList(scope.allowedSourceUrls)},`
      + `deniedSourceUrls:${nativeSparqlList(scope.deniedSourceUrls)},`
      + `deniedSourcePrefixes:${nativeSparqlList(scope.deniedSourcePrefixes)},`
      + `hasPrincipal:${typeof scope.principal === 'string' && scope.principal.length > 0},`
      + `hasVersion:${typeof scope.version === 'string' && scope.version.length > 0},`
      + `resolved:${scope.resolved === undefined ? 'absent' : scope.resolved === true})`,
    );
  }

  const vectorQuery = nativeSparqlObject(options.vectorQuery);
  if (!vectorQuery) {
    parts.push(`vectorQuery=${options.vectorQuery === undefined ? 'absent' : 'invalid'}`);
  } else {
    parts.push(
      `vectorQuery=present(embedding:${Array.isArray(vectorQuery.embedding)
        ? vectorQuery.embedding.every((value) => typeof value === 'number' && Number.isFinite(value))
          ? `valid:${vectorQuery.embedding.length}`
          : `invalid:${vectorQuery.embedding.length}`
        : 'invalid'},`
      + `metric:${nativeSparqlEnum(vectorQuery.metric, NATIVE_SPARQL_METRICS)},`
      + `limit:${nativeSparqlTimeoutBucket(vectorQuery.limit)})`,
    );
  }

  return parts.join(' ');
}
