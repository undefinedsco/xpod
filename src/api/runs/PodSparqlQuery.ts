import { Parser, type SparqlQuery } from 'sparqljs';
import {
  approvalResource,
  evidenceResource,
  messageResource,
  reportResource,
  runResource,
  taskResource,
  threadResource,
} from '@undefineds.co/models';
import { isPodAccessFailure } from '../ai-gateway/pod/OwnerPodAccess';

export const DEFAULT_POD_SPARQL_SCOPE = '.data/';
export const DEFAULT_POD_SPARQL_LIMIT = 50;
export const MAX_POD_SPARQL_LIMIT = 100;
const MAX_POD_SPARQL_QUERY_LENGTH = 32_768;
const DEFAULT_POD_SPARQL_TIMEOUT_MS = 15_000;

export const FORBIDDEN_POD_SPARQL_SCOPE_ROOTS = [
  'settings',
  '.internal',
  '.well-known',
  'profile',
] as const;

const FORBIDDEN_SCOPE_ROOT_SET = new Set<string>(FORBIDDEN_POD_SPARQL_SCOPE_ROOTS);
const FORBIDDEN_SCOPE_SEGMENT_PATTERNS = [
  /credentials/iu,
  /\.acl/iu,
  /\.acp/iu,
  /\.meta/iu,
];

const FORBIDDEN_SPARQL_KEYWORDS = new Set([
  'INSERT',
  'DELETE',
  'LOAD',
  'CLEAR',
  'CREATE',
  'DROP',
  'COPY',
  'MOVE',
  'ADD',
  'CONSTRUCT',
  'DESCRIBE',
  'SERVICE',
  'FROM',
  'GRAPH',
  'WITH',
  'USING',
]);

export type PodSparqlErrorCode =
  | 'INVALID_QUERY'
  | 'FORBIDDEN_OPERATION'
  | 'INVALID_SCOPE'
  | 'LIMIT_EXCEEDED'
  | 'UPSTREAM_ERROR';

export class PodSparqlError extends Error {
  public readonly code: PodSparqlErrorCode;
  public readonly statusCode: number;

  public constructor(code: PodSparqlErrorCode, message: string, statusCode = 400) {
    super(message);
    this.name = 'PodSparqlError';
    this.code = code;
    this.statusCode = statusCode;
  }
}

export interface PodSparqlSchemaPredicate {
  field: string;
  predicate: string;
  curie?: string;
  dataType: string;
  isLink: boolean;
  notes?: string;
}

export interface PodSparqlSchemaResource {
  name: string;
  classUri: string;
  classCurie?: string;
  containerPath: string;
  sparqlEndpoint: string;
  predicates: PodSparqlSchemaPredicate[];
}

export interface PodSparqlSchemaSummary {
  version: 1;
  defaultScope: string;
  forbiddenScopeRoots: string[];
  defaultLimit: number;
  maxLimit: number;
  prefixes: Record<string, string>;
  notes: string[];
  resources: PodSparqlSchemaResource[];
  examples: Array<{
    title: string;
    scope: string;
    query: string;
  }>;
}

export interface ValidatedPodSparqlQuery {
  query: string;
  queryType: 'SELECT' | 'ASK';
  scope: string;
  limit?: number;
}

export interface ExecuteReadOnlyPodSparqlInput {
  podBaseUrl: string;
  fetchImpl: typeof fetch;
  query: string;
  scope?: string;
  timeoutMs?: number;
}

export type PodSparqlSelectResult = {
  scope: string;
  rowCount: number;
  truncated: boolean;
  vars: string[];
  rows: Array<Record<string, string>>;
};

export type PodSparqlAskResult = {
  scope: string;
  boolean: boolean;
};

export type ExecuteReadOnlyPodSparqlResult = PodSparqlSelectResult | PodSparqlAskResult;

type ReflectablePodColumn = {
  name: string;
  dataType?: string;
  getPredicate?: (namespace?: unknown) => string;
  isLink?: () => boolean;
};

type ReflectablePodTable = {
  config?: {
    name?: string;
    type?: string;
    base?: string;
    containerPath?: string;
  };
  getType?: () => string;
  getContainerPath?: () => string;
  getSparqlEndpoint?: () => string;
  getNamespace?: () => unknown;
  getColumns?: () => Record<string, ReflectablePodColumn>;
};

export const KNOWN_POD_SPARQL_PREFIXES: Array<[string, string]> = [
  ['rdf', 'http://www.w3.org/1999/02/22-rdf-syntax-ns#'],
  ['rdfs', 'http://www.w3.org/2000/01/rdf-schema#'],
  ['xsd', 'http://www.w3.org/2001/XMLSchema#'],
  ['udfs', 'https://undefineds.co/ns#'],
  ['dcterms', 'http://purl.org/dc/terms/'],
  ['sioc', 'http://rdfs.org/sioc/ns#'],
  ['foaf', 'http://xmlns.com/foaf/0.1/'],
  ['meeting', 'http://www.w3.org/ns/pim/meeting#'],
  ['wf', 'http://www.w3.org/2005/01/wf/flow-1.0#'],
  ['schema', 'http://schema.org/'],
];

const MODEL_RESOURCES: Array<{ label: string; resource: ReflectablePodTable }> = [
  { label: 'task', resource: taskResource as unknown as ReflectablePodTable },
  { label: 'run', resource: runResource as unknown as ReflectablePodTable },
  { label: 'evidence', resource: evidenceResource as unknown as ReflectablePodTable },
  { label: 'report', resource: reportResource as unknown as ReflectablePodTable },
  { label: 'approval', resource: approvalResource as unknown as ReflectablePodTable },
  { label: 'thread', resource: threadResource as unknown as ReflectablePodTable },
  { label: 'message', resource: messageResource as unknown as ReflectablePodTable },
];

export function compactPodSparqlUri(uri: string, usedPrefixes?: Map<string, string>): string | undefined {
  for (const [prefix, namespace] of KNOWN_POD_SPARQL_PREFIXES) {
    if (uri.startsWith(namespace)) {
      usedPrefixes?.set(prefix, namespace);
      return `${prefix}:${uri.slice(namespace.length)}`;
    }
  }
  return undefined;
}

/**
 * Reflects the Pod RDF vocabulary directly from `@undefineds.co/models` at runtime
 * so SuperAgent queries never drift from the canonical schema.
 */
export function buildPodSparqlSchemaSummary(): PodSparqlSchemaSummary {
  const usedPrefixes = new Map<string, string>([
    ['rdf', 'http://www.w3.org/1999/02/22-rdf-syntax-ns#'],
    ['udfs', 'https://undefineds.co/ns#'],
    ['dcterms', 'http://purl.org/dc/terms/'],
  ]);

  const resources: PodSparqlSchemaResource[] = MODEL_RESOURCES.map(({ label, resource }) => {
    const classUri = resource.getType?.() ?? resource.config?.type ?? '';
    const containerPath = resource.getContainerPath?.() ?? resource.config?.containerPath ?? resource.config?.base ?? '/.data/';
    const sparqlEndpoint = resource.getSparqlEndpoint?.() ?? `${containerPath.replace(/\/+$/u, '')}/-/sparql`;
    const namespace = resource.getNamespace?.();
    const columns = resource.getColumns?.() ?? {};

    const predicates: PodSparqlSchemaPredicate[] = [];
    for (const [field, column] of Object.entries(columns)) {
      const predicate = column.getPredicate?.(namespace) ?? '';
      if (!predicate || predicate === '@id') {
        continue;
      }
      const dataType = column.dataType ?? 'string';
      const curie = compactPodSparqlUri(predicate, usedPrefixes);
      const notes = field === 'metadata' && dataType === 'object'
        ? 'In CSS RDF storage, drizzle-solid materializes object metadata as a linked sub-resource node (?s udfs:metadata ?m . ?m ?p ?o . with udfs:* predicates such as udfs:agentRole, udfs:agentId, udfs:ownedPaths, udfs:superseded, udfs:supersededByTaskId, udfs:supersedesTaskId); older rows may store a JSON-encoded string literal.'
        : undefined;
      predicates.push({
        field,
        predicate,
        ...(curie ? { curie } : {}),
        dataType,
        isLink: Boolean(column.isLink?.()),
        ...(notes ? { notes } : {}),
      });
    }

    const classCurie = compactPodSparqlUri(classUri, usedPrefixes);
    return {
      name: label,
      classUri,
      ...(classCurie ? { classCurie } : {}),
      containerPath,
      sparqlEndpoint,
      predicates,
    };
  });

  const prefixes: Record<string, string> = {};
  for (const [prefix, namespace] of usedPrefixes) {
    prefixes[prefix] = namespace;
  }

  return {
    version: 1,
    defaultScope: DEFAULT_POD_SPARQL_SCOPE,
    forbiddenScopeRoots: [...FORBIDDEN_POD_SPARQL_SCOPE_ROOTS],
    defaultLimit: DEFAULT_POD_SPARQL_LIMIT,
    maxLimit: MAX_POD_SPARQL_LIMIT,
    prefixes,
    notes: [
      'Only read-only SELECT and ASK queries are allowed (no INSERT/DELETE/CONSTRUCT/DESCRIBE/SERVICE/FROM/GRAPH).',
      'Queries default to scope ".data/" and LIMIT 50 (maximum LIMIT 100). Any non-sensitive relative container (e.g. ".data/", "agents/", "notes/", "projects/") is allowed; bare Pod root and sensitive roots (settings/, .internal/, .well-known/, profile/) or credentials/.acl/.acp/.meta segments are blocked.',
      'In CSS RDF storage, drizzle-solid stores object("metadata") (udfs:metadata) as a linked sub-resource node (?task udfs:metadata ?m . ?m ?p ?o . with predicates like udfs:agentRole, udfs:agentId, udfs:ownedPaths, udfs:superseded, udfs:supersededByTaskId, udfs:supersedesTaskId). If a row returns a JSON-encoded string literal instead, parse it with jq.',
    ],
    resources,
    examples: [
      {
        title: 'List recent tasks with status and metadata fields',
        scope: '.data/task/',
        query: [
          'PREFIX udfs: <https://undefineds.co/ns#>',
          'PREFIX dcterms: <http://purl.org/dc/terms/>',
          'SELECT ?task ?title ?status ?agentRole ?agentId ?ownedPath ?superseded ?supersededBy WHERE {',
          '  ?task a udfs:Task ;',
          '        udfs:status ?status .',
          '  OPTIONAL { ?task dcterms:title ?title . }',
          '  OPTIONAL {',
          '    ?task udfs:metadata ?m .',
          '    OPTIONAL { ?m udfs:agentRole ?agentRole . }',
          '    OPTIONAL { ?m udfs:agentId ?agentId . }',
          '    OPTIONAL { ?m udfs:ownedPaths ?ownedPath . }',
          '    OPTIONAL { ?m udfs:superseded ?superseded . }',
          '    OPTIONAL { ?m udfs:supersededByTaskId ?supersededBy . }',
          '  }',
          '} LIMIT 50',
        ].join('\n'),
      },
      {
        title: 'Inspect runs and evidence records for a task',
        scope: '.data/',
        query: [
          'PREFIX udfs: <https://undefineds.co/ns#>',
          'PREFIX dcterms: <http://purl.org/dc/terms/>',
          'SELECT ?run ?task ?status ?evidence ?summary WHERE {',
          '  ?run a udfs:Run ;',
          '       udfs:task ?task ;',
          '       udfs:status ?status .',
          '  OPTIONAL {',
          '    ?evidence a udfs:Evidence ;',
          '              udfs:run ?run .',
          '    OPTIONAL { ?evidence dcterms:abstract ?summary . }',
          '  }',
          '} LIMIT 20',
        ].join('\n'),
      },
    ],
  };
}

export function formatPodSparqlSchemaAsText(summary: PodSparqlSchemaSummary): string {
  const lines: string[] = [
    'Xpod Read-Only Pod SPARQL Schema',
    `Default scope: ${summary.defaultScope} | Forbidden roots: ${summary.forbiddenScopeRoots.map((root) => `${root}/`).join(', ')}`,
    `Default LIMIT: ${summary.defaultLimit} | Max LIMIT: ${summary.maxLimit}`,
    '',
    'Prefixes:',
    ...Object.entries(summary.prefixes).map(([prefix, iri]) => `  PREFIX ${prefix}: <${iri}>`),
    '',
    'Notes:',
    ...summary.notes.map((note) => `  - ${note}`),
    '',
    'Built-in Resources (@undefineds.co/models):',
  ];

  for (const resource of summary.resources) {
    lines.push(`- ${resource.name}: ${resource.classCurie ?? `<${resource.classUri}>`} (${resource.containerPath})`);
    for (const pred of resource.predicates) {
      const token = pred.curie ?? `<${pred.predicate}>`;
      const suffix = pred.notes ? ` -- ${pred.notes}` : '';
      lines.push(`    ${pred.field}: ${token} (${pred.dataType}${pred.isLink ? ', link' : ''})${suffix}`);
    }
  }

  lines.push('', 'Examples:');
  for (const example of summary.examples) {
    lines.push(`# ${example.title} (scope: ${example.scope})`);
    lines.push(example.query, '');
  }

  return lines.join('\n').trimEnd() + '\n';
}

export function findForbiddenPodRelativePathReason(relativePath: string): string | undefined {
  const withoutLeading = relativePath.replace(/^\/+/u, '');
  const withoutTrailing = withoutLeading.replace(/\/+$/u, '');
  if (!withoutTrailing) {
    return 'Bare Pod root access is forbidden';
  }
  const rawSegments = withoutTrailing.split('/');
  let decodedSegments = rawSegments;
  try {
    decodedSegments = decodeURIComponent(withoutTrailing).replace(/\/+$/u, '').split('/');
  } catch {
    return `Pod path contains malformed percent-encoding: ${relativePath}`;
  }

  for (const segments of [rawSegments, decodedSegments]) {
    if (segments.length === 0) {
      return 'Pod path must not be empty';
    }
    const firstSegmentLower = segments[0].toLowerCase();
    if (FORBIDDEN_SCOPE_ROOT_SET.has(firstSegmentLower)) {
      return `Pod path root "${segments[0]}" is forbidden`;
    }
    for (const seg of segments) {
      if (!seg || seg === '.' || seg === '..') {
        return `Pod path must not contain empty or dot segments: ${relativePath}`;
      }
      if (FORBIDDEN_SCOPE_SEGMENT_PATTERNS.some((pattern) => pattern.test(seg))) {
        return `Pod path segment is forbidden: ${seg}`;
      }
    }
  }
  return undefined;
}

export function normalizePodSparqlScope(rawScope: unknown): string {
  if (rawScope === undefined) {
    return DEFAULT_POD_SPARQL_SCOPE;
  }
  if (typeof rawScope !== 'string') {
    throw new PodSparqlError('INVALID_SCOPE', 'SPARQL scope must be a string');
  }
  if (/[\u0000-\u001f\u007f]/u.test(rawScope)) {
    throw new PodSparqlError('INVALID_SCOPE', 'SPARQL scope contains forbidden control characters');
  }
  const trimmed = rawScope.trim();
  if (!trimmed || trimmed === '/') {
    throw new PodSparqlError('INVALID_SCOPE', 'SPARQL scope must target a non-sensitive relative Pod container (bare Pod root is forbidden)');
  }
  if (trimmed.startsWith('/')) {
    throw new PodSparqlError('INVALID_SCOPE', `SPARQL scope must be a relative Pod container path: ${rawScope}`);
  }
  if (/[\u0000-\u001f\u007f\s\\?#]/u.test(trimmed)) {
    throw new PodSparqlError('INVALID_SCOPE', `SPARQL scope contains forbidden characters: ${rawScope}`);
  }
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/u.test(trimmed)) {
    throw new PodSparqlError('INVALID_SCOPE', `SPARQL scope must not contain a URI scheme: ${rawScope}`);
  }
  if (/%(?:2e|2f|5c|25|00|[01][0-9a-f]|7f)/iu.test(trimmed)) {
    throw new PodSparqlError('INVALID_SCOPE', `SPARQL scope must not contain percent-encoded traversal, control characters, or separators: ${rawScope}`);
  }

  let decoded: string;
  try {
    decoded = decodeURIComponent(trimmed);
  } catch {
    throw new PodSparqlError('INVALID_SCOPE', `SPARQL scope contains malformed percent-encoding: ${rawScope}`);
  }
  if (
    /[\u0000-\u001f\u007f\s\\?#]/u.test(decoded)
    || decoded.startsWith('/')
    || /^[a-zA-Z][a-zA-Z0-9+.-]*:/u.test(decoded)
  ) {
    throw new PodSparqlError('INVALID_SCOPE', `SPARQL scope is invalid after decoding: ${rawScope}`);
  }

  const rawWithoutTrailing = trimmed.replace(/\/+$/u, '');
  const decodedWithoutTrailing = decoded.replace(/\/+$/u, '');
  if (!rawWithoutTrailing || !decodedWithoutTrailing) {
    throw new PodSparqlError('INVALID_SCOPE', 'SPARQL scope must not target the bare Pod root');
  }
  const rawSegments = rawWithoutTrailing.split('/');
  const decodedSegments = decodedWithoutTrailing.split('/');

  for (const segments of [rawSegments, decodedSegments]) {
    if (segments.length === 0) {
      throw new PodSparqlError('INVALID_SCOPE', 'SPARQL scope must not be empty');
    }
    const firstSegmentLower = segments[0].toLowerCase();
    if (FORBIDDEN_SCOPE_ROOT_SET.has(firstSegmentLower)) {
      throw new PodSparqlError(
        'INVALID_SCOPE',
        `SPARQL scope root "${segments[0]}" is forbidden`,
      );
    }
    for (const seg of segments) {
      if (!seg || seg === '.' || seg === '..') {
        throw new PodSparqlError('INVALID_SCOPE', `SPARQL scope must not contain empty or dot segments: ${rawScope}`);
      }
      if (FORBIDDEN_SCOPE_SEGMENT_PATTERNS.some((pattern) => pattern.test(seg))) {
        throw new PodSparqlError('INVALID_SCOPE', `SPARQL scope segment is forbidden: ${seg}`);
      }
    }
  }

  return `${rawSegments.join('/')}/`;
}

/**
 * Strip SPARQL comments, string literals, and IRI references in a single lexical pass
 * so keyword checks cannot be bypassed via comments or fooled by string contents.
 */
function stripSparqlCommentsAndLiterals(query: string): string {
  let out = '';
  let i = 0;
  const len = query.length;

  while (i < len) {
    const ch = query[i];

    // Backslash escapes in prefixed-name local parts (PN_LOCAL_ESC such as `ex:foo\#bar`)
    // must be consumed as 2 characters so `\#` is never mistaken for a `#` line comment.
    if (ch === '\\' && i + 1 < len) {
      out += ' ';
      i += 2;
      continue;
    }

    // Comments: # to end of line
    if (ch === '#') {
      while (i < len && query[i] !== '\n' && query[i] !== '\r') {
        i += 1;
      }
      out += ' ';
      continue;
    }

    // IRI references: <...> (only treat as IRI ref when no whitespace/newlines inside)
    if (ch === '<') {
      let j = i + 1;
      let isIri = false;
      while (j < len) {
        const c = query[j];
        if (c === '>') {
          isIri = true;
          j += 1;
          break;
        }
        if (/[\s<>"{}|^`\\]/u.test(c)) {
          break;
        }
        j += 1;
      }
      if (isIri) {
        out += ' <IRI> ';
        i = j;
        continue;
      }
    }

    // Long string literals: """...""" or '''...'''
    if (
      (ch === '"' && query.slice(i, i + 3) === '"""')
      || (ch === '\'' && query.slice(i, i + 3) === '\'\'\'')
    ) {
      const delim = query.slice(i, i + 3);
      i += 3;
      while (i < len) {
        if (query[i] === '\\') {
          i += 2;
          continue;
        }
        if (query.slice(i, i + 3) === delim) {
          i += 3;
          break;
        }
        i += 1;
      }
      out += ' "" ';
      continue;
    }

    // Short string literals: "..." or '...'
    if (ch === '"' || ch === '\'') {
      const quote = ch;
      i += 1;
      while (i < len) {
        if (query[i] === '\\') {
          i += 2;
          continue;
        }
        if (query[i] === quote) {
          i += 1;
          break;
        }
        i += 1;
      }
      out += ' "" ';
      continue;
    }

    out += ch;
    i += 1;
  }

  return out;
}

function assertNoForbiddenAstNodes(root: unknown): void {
  const visited = new Set<object>();

  const walk = (node: unknown): void => {
    if (node === null || node === undefined || typeof node !== 'object') {
      return;
    }
    if (visited.has(node)) {
      return;
    }
    visited.add(node);

    if (Array.isArray(node)) {
      for (const item of node) {
        walk(item);
      }
      return;
    }

    const record = node as Record<string, unknown>;
    const nodeType = record.type;

    if (nodeType === 'service') {
      throw new PodSparqlError('FORBIDDEN_OPERATION', 'SPARQL SERVICE federation is forbidden');
    }
    if (nodeType === 'graph') {
      throw new PodSparqlError('FORBIDDEN_OPERATION', 'SPARQL GRAPH clauses are forbidden');
    }
    if (nodeType === 'update') {
      throw new PodSparqlError('FORBIDDEN_OPERATION', 'SPARQL UPDATE operations are forbidden');
    }
    if (nodeType === 'query') {
      const queryType = record.queryType;
      if (queryType !== 'SELECT' && queryType !== 'ASK') {
        throw new PodSparqlError(
          'FORBIDDEN_OPERATION',
          'Only read-only SPARQL SELECT and ASK queries are allowed',
        );
      }
      const fromClause = record.from as { default?: unknown[]; named?: unknown[] } | undefined;
      if (
        fromClause
        && (
          (Array.isArray(fromClause.default) && fromClause.default.length > 0)
          || (Array.isArray(fromClause.named) && fromClause.named.length > 0)
        )
      ) {
        throw new PodSparqlError('FORBIDDEN_OPERATION', 'SPARQL FROM clauses are forbidden');
      }
      if (record.limit !== undefined) {
        const limitVal = record.limit;
        if (
          typeof limitVal !== 'number'
          || !Number.isSafeInteger(limitVal)
          || limitVal < 1
          || limitVal > MAX_POD_SPARQL_LIMIT
        ) {
          throw new PodSparqlError(
            'LIMIT_EXCEEDED',
            `SPARQL LIMIT must be between 1 and ${MAX_POD_SPARQL_LIMIT}`,
          );
        }
      }
    }

    for (const value of Object.values(record)) {
      walk(value);
    }
  };

  walk(root);
}

export function validateReadOnlyPodSparql(
  rawQuery: unknown,
  rawScope?: unknown,
): ValidatedPodSparqlQuery {
  const scope = normalizePodSparqlScope(rawScope);

  if (typeof rawQuery !== 'string' || rawQuery.trim().length === 0) {
    throw new PodSparqlError('INVALID_QUERY', 'SPARQL query must be a non-empty string');
  }
  if (rawQuery.length > MAX_POD_SPARQL_QUERY_LENGTH) {
    throw new PodSparqlError('INVALID_QUERY', `SPARQL query exceeds maximum length of ${MAX_POD_SPARQL_QUERY_LENGTH} bytes`);
  }

  const trimmedQuery = rawQuery.trim();
  const stripped = stripSparqlCommentsAndLiterals(trimmedQuery);

  // Check lexical tokens after stripping comments/literals/IRIs
  const words = stripped.match(/\b[A-Za-z]+\b/gu) ?? [];
  for (const word of words) {
    const upper = word.toUpperCase();
    if (FORBIDDEN_SPARQL_KEYWORDS.has(upper)) {
      throw new PodSparqlError(
        'FORBIDDEN_OPERATION',
        `SPARQL keyword "${upper}" is forbidden on read-only Pod queries`,
      );
    }
  }

  // Enforce LIMIT <= 100 lexically too (catches subqueries and malformed numbers)
  for (const match of stripped.matchAll(/\bLIMIT\s+(\d+)\b/giu)) {
    const limitVal = Number.parseInt(match[1], 10);
    if (!Number.isSafeInteger(limitVal) || limitVal < 1 || limitVal > MAX_POD_SPARQL_LIMIT) {
      throw new PodSparqlError(
        'LIMIT_EXCEEDED',
        `SPARQL LIMIT must be between 1 and ${MAX_POD_SPARQL_LIMIT}`,
      );
    }
  }

  // Full SPARQL 1.1 AST parse verification via sparqljs
  let parsed: SparqlQuery;
  try {
    const parser = new Parser({ baseIRI: 'https://pod.local/' });
    parsed = parser.parse(trimmedQuery);
  } catch (error) {
    throw new PodSparqlError(
      'INVALID_QUERY',
      `Invalid SPARQL syntax: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  if (parsed.type !== 'query' || (parsed.queryType !== 'SELECT' && parsed.queryType !== 'ASK')) {
    throw new PodSparqlError(
      'FORBIDDEN_OPERATION',
      'Only read-only SPARQL SELECT and ASK queries are allowed',
    );
  }

  if (parsed.from && (parsed.from.default?.length || parsed.from.named?.length)) {
    throw new PodSparqlError('FORBIDDEN_OPERATION', 'SPARQL FROM clauses are forbidden');
  }

  assertNoForbiddenAstNodes(parsed);

  if (parsed.queryType === 'ASK') {
    return {
      query: trimmedQuery,
      queryType: 'ASK',
      scope,
    };
  }

  if (parsed.limit !== undefined) {
    if (!Number.isSafeInteger(parsed.limit) || parsed.limit < 1 || parsed.limit > MAX_POD_SPARQL_LIMIT) {
      throw new PodSparqlError(
        'LIMIT_EXCEEDED',
        `SPARQL LIMIT must be between 1 and ${MAX_POD_SPARQL_LIMIT}`,
      );
    }
    return {
      query: trimmedQuery,
      queryType: 'SELECT',
      scope,
      limit: parsed.limit,
    };
  }

  const withDefaultLimit = `${trimmedQuery}\nLIMIT ${DEFAULT_POD_SPARQL_LIMIT}`;
  // Re-parse to guarantee appended LIMIT produces valid SPARQL syntax.
  try {
    new Parser({ baseIRI: 'https://pod.local/' }).parse(withDefaultLimit);
  } catch (error) {
    throw new PodSparqlError(
      'INVALID_QUERY',
      `Unable to apply default LIMIT to SPARQL query: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  return {
    query: withDefaultLimit,
    queryType: 'SELECT',
    scope,
    limit: DEFAULT_POD_SPARQL_LIMIT,
  };
}

interface SparqlJsonTerm {
  type?: string;
  value?: string;
}

interface SparqlJsonPayload {
  head?: {
    vars?: string[];
  };
  results?: {
    bindings?: Array<Record<string, SparqlJsonTerm>>;
  };
  boolean?: boolean;
}

export async function executeReadOnlyPodSparql(
  input: ExecuteReadOnlyPodSparqlInput,
): Promise<ExecuteReadOnlyPodSparqlResult> {
  const validated = validateReadOnlyPodSparql(input.query, input.scope);
  const base = input.podBaseUrl.trim().endsWith('/')
    ? input.podBaseUrl.trim()
    : `${input.podBaseUrl.trim()}/`;
  const endpointUrl = new URL(`${validated.scope}-/sparql`, base).toString();
  const timeoutMs = typeof input.timeoutMs === 'number' && Number.isFinite(input.timeoutMs) && input.timeoutMs > 0
    ? Math.min(Math.floor(input.timeoutMs), 60_000)
    : DEFAULT_POD_SPARQL_TIMEOUT_MS;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let response: Response;
  try {
    response = await input.fetchImpl(endpointUrl, {
      method: 'POST',
      headers: {
        'content-type': 'application/sparql-query',
        accept: 'application/sparql-results+json, application/json',
      },
      body: validated.query,
      signal: controller.signal,
    });
  } catch (error) {
    if (controller.signal.aborted) {
      throw new PodSparqlError('UPSTREAM_ERROR', `Pod SPARQL query timed out after ${timeoutMs}ms`, 504);
    }
    const errMessage = error instanceof Error ? error.message : String(error);
    if (isPodAccessFailure(errMessage)) {
      throw new PodSparqlError(
        'UPSTREAM_ERROR',
        'Pod credential is unavailable, revoked, or rotated',
        401,
      );
    }
    throw new PodSparqlError(
      'UPSTREAM_ERROR',
      `Pod SPARQL request failed: ${errMessage}`,
      502,
    );
  } finally {
    clearTimeout(timer);
  }

  if (!response.ok) {
    const detail = (await response.text().catch(() => '')).trim().slice(0, 500);
    const statusCode = response.status === 400 || response.status === 401 || response.status === 403 || response.status === 404
      ? response.status
      : 502;
    throw new PodSparqlError(
      'UPSTREAM_ERROR',
      `Pod SPARQL endpoint returned HTTP ${response.status}${detail ? `: ${detail}` : ''}`,
      statusCode,
    );
  }

  let payload: SparqlJsonPayload;
  try {
    payload = await response.json() as SparqlJsonPayload;
  } catch (error) {
    throw new PodSparqlError(
      'UPSTREAM_ERROR',
      `Pod SPARQL endpoint returned invalid JSON: ${error instanceof Error ? error.message : String(error)}`,
      502,
    );
  }

  if (validated.queryType === 'ASK') {
    return {
      scope: validated.scope,
      boolean: Boolean(payload.boolean),
    };
  }

  const rawBindings = Array.isArray(payload.results?.bindings) ? payload.results!.bindings! : [];
  const limit = validated.limit ?? DEFAULT_POD_SPARQL_LIMIT;
  const bounded = rawBindings.slice(0, limit);
  const seenVars = new Set<string>(Array.isArray(payload.head?.vars) ? payload.head!.vars! : []);
  const rows: Array<Record<string, string>> = [];

  for (const binding of bounded) {
    if (!binding || typeof binding !== 'object') {
      continue;
    }
    const row: Record<string, string> = {};
    for (const [key, term] of Object.entries(binding)) {
      if (term && typeof term === 'object' && typeof term.value === 'string') {
        row[key] = term.value;
        seenVars.add(key);
      }
    }
    rows.push(row);
  }

  return {
    scope: validated.scope,
    rowCount: rows.length,
    truncated: rawBindings.length > limit || rows.length >= limit,
    vars: Array.from(seenVars),
    rows,
  };
}
