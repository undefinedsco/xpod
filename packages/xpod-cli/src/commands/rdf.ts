import type { Argv, CommandModule } from 'yargs';
import {
  callPodResource,
  resolveGatewayClient,
  type GatewayClientConfig,
  type ResolveGatewayClientOptions,
} from '@undefineds.co/xpod-client';
import { CliCommandError, handleCliError, writeJsonResult } from '../lib/output';

export const DEFAULT_POD_SPARQL_SCOPE = '.data/';
export const DEFAULT_POD_SPARQL_LIMIT = 50;
export const MAX_POD_SPARQL_LIMIT = 100;

export const FORBIDDEN_POD_SPARQL_SCOPE_ROOTS = ['settings', '.internal', '.well-known', 'profile'] as const;
const FORBIDDEN_SCOPE_ROOT_SET = new Set<string>(FORBIDDEN_POD_SPARQL_SCOPE_ROOTS);
const FORBIDDEN_SCOPE_SEGMENT_PATTERNS = [/credentials/iu, /\.acl/iu, /\.acp/iu, /\.meta/iu];

/** Standard Pod SPARQL CURIE prefixes supported by client-side schema rendering. */
export const POD_SPARQL_PREFIXES: Record<string, string> = {
  udfs: 'https://undefineds.co/ns#',
  dcterms: 'http://purl.org/dc/terms/',
  schema: 'http://schema.org/',
  foaf: 'http://xmlns.com/foaf/0.1/',
  ldp: 'http://www.w3.org/ns/ldp#',
  rdf: 'http://www.w3.org/1999/02/22-rdf-syntax-ns#',
  rdfs: 'http://www.w3.org/2000/01/rdf-schema#',
  xsd: 'http://www.w3.org/2001/XMLSchema#',
};

export interface RdfSparqlClientInput {
  query?: string;
  scope?: string;
  schema?: boolean;
  asText?: boolean;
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
  examples: Array<{ title: string; scope: string; query: string }>;
}

export interface DiscoveredSparqlPredicate {
  predicate: string;
  curie?: string;
}

export interface DiscoveredCustomSparqlResource {
  name: string;
  classUri: string;
  classCurie?: string;
  scope: string;
  predicates: DiscoveredSparqlPredicate[];
}

export interface BuiltInSparqlResourceWithExtensions extends PodSparqlSchemaResource {
  extraPredicates?: DiscoveredSparqlPredicate[];
}

export interface PodSparqlLiveSchemaSummary extends Omit<PodSparqlSchemaSummary, 'resources'> {
  scope: string;
  resources: BuiltInSparqlResourceWithExtensions[];
  customResources: DiscoveredCustomSparqlResource[];
  liveIntrospection: {
    scope: string;
    succeeded: boolean;
    discoveredClassCount: number;
    customClassCount: number;
    truncated: boolean;
    error?: string;
  };
  liveIntrospectionError?: string;
}

export type RdfSparqlQueryResult =
  | {
    ok: true;
    scope: string;
    rowCount: number;
    truncated: boolean;
    vars: string[];
    rows: Array<Record<string, string>>;
  }
  | {
    ok: true;
    scope: string;
    boolean: boolean;
  };

type PredicateInput = Omit<PodSparqlSchemaPredicate, 'predicate'> & { predicate: string };
const pred = (field: string, predicate: string, dataType: string, isLink: boolean, curie?: string, notes?: string): PredicateInput =>
  ({ field, predicate, dataType, isLink, ...(curie ? { curie } : {}), ...(notes ? { notes } : {}) });

const UDFS = 'https://undefineds.co/ns#';
const DCT = 'http://purl.org/dc/terms/';
const SCHEMA = 'http://schema.org/';

const METADATA_NOTE = 'In CSS RDF storage, drizzle-solid materializes object metadata as a linked sub-resource node (?s udfs:metadata ?m . ?m ?p ?o .), while older rows may store a JSON-encoded string literal.';

/**
 * Static Pod RDF vocabulary mirrored from shared model descriptors so the standalone
 * CLI can render `rdf sparql --schema` without importing server or model packages.
 */
export const CORE_POD_SPARQL_RESOURCES: PodSparqlSchemaResource[] = [
  {
    name: 'task',
    classUri: `${UDFS}Task`,
    classCurie: 'udfs:Task',
    containerPath: '/.data/task/',
    sparqlEndpoint: '/.data/task/-/sparql',
    predicates: [
      pred('title', `${DCT}title`, 'string', false, 'dcterms:title'),
      pred('instruction', `${UDFS}instruction`, 'string', false, 'udfs:instruction'),
      pred('prompt', `${UDFS}prompt`, 'string', false, 'udfs:prompt'),
      pred('issue', `${UDFS}issue`, 'uri', true, 'udfs:issue'),
      pred('message', `${UDFS}message`, 'uri', false, 'udfs:message'),
      pred('workspace', `${UDFS}workspace`, 'uri', false, 'udfs:workspace'),
      pred('status', `${UDFS}status`, 'string', false, 'udfs:status'),
      pred('priority', `${UDFS}priority`, 'string', false, 'udfs:priority'),
      pred('dueAt', `${UDFS}dueAt`, 'datetime', false, 'udfs:dueAt'),
      pred('completedAt', `${UDFS}completedAt`, 'datetime', false, 'udfs:completedAt'),
      pred('notes', `${DCT}description`, 'string', false, 'dcterms:description'),
      pred('metadata', `${UDFS}metadata`, 'object', false, 'udfs:metadata', METADATA_NOTE),
      pred('createdAt', `${DCT}created`, 'datetime', false, 'dcterms:created'),
      pred('updatedAt', `${DCT}modified`, 'datetime', false, 'dcterms:modified'),
    ],
  },
  {
    name: 'run',
    classUri: `${UDFS}Run`,
    classCurie: 'udfs:Run',
    containerPath: '/.data/',
    sparqlEndpoint: '/.data/-/sparql',
    predicates: [
      pred('task', `${UDFS}task`, 'uri', true, 'udfs:task'),
      pred('delivery', `${UDFS}delivery`, 'uri', true, 'udfs:delivery'),
      pred('trigger', `${UDFS}trigger`, 'uri', false, 'udfs:trigger'),
      pred('input', `${UDFS}input`, 'uri', false, 'udfs:input'),
      pred('thread', `${UDFS}inThread`, 'uri', true, 'udfs:inThread'),
      pred('workspace', `${UDFS}workspace`, 'uri', false, 'udfs:workspace'),
      pred('status', `${UDFS}status`, 'string', false, 'udfs:status'),
      pred('runner', `${UDFS}runner`, 'string', false, 'udfs:runner'),
      pred('prompt', `${UDFS}prompt`, 'string', false, 'udfs:prompt'),
      pred('error', `${UDFS}error`, 'string', false, 'udfs:error'),
      pred('metadata', `${UDFS}metadata`, 'object', false, 'udfs:metadata', METADATA_NOTE),
      pred('createdAt', `${DCT}created`, 'datetime', false, 'dcterms:created'),
      pred('startedAt', `${UDFS}startedAt`, 'datetime', false, 'udfs:startedAt'),
      pred('completedAt', `${UDFS}completedAt`, 'datetime', false, 'udfs:completedAt'),
      pred('updatedAt', `${DCT}modified`, 'datetime', false, 'dcterms:modified'),
    ],
  },
  {
    name: 'evidence',
    classUri: `${UDFS}Evidence`,
    classCurie: 'udfs:Evidence',
    containerPath: '/.data/',
    sparqlEndpoint: '/.data/-/sparql',
    predicates: [
      pred('evidenceKind', `${UDFS}evidenceKind`, 'string', false, 'udfs:evidenceKind'),
      pred('about', `${SCHEMA}about`, 'uri', false, 'schema:about'),
      pred('issue', `${UDFS}issue`, 'uri', true, 'udfs:issue'),
      pred('task', `${UDFS}task`, 'uri', true, 'udfs:task'),
      pred('delivery', `${UDFS}delivery`, 'uri', true, 'udfs:delivery'),
      pred('run', `${UDFS}run`, 'uri', true, 'udfs:run'),
      pred('thread', `${UDFS}inThread`, 'uri', true, 'udfs:inThread'),
      pred('summary', `${DCT}abstract`, 'string', false, 'dcterms:abstract'),
      pred('source', `${DCT}source`, 'uri', false, 'dcterms:source'),
      pred('actor', `${DCT}creator`, 'uri', false, 'dcterms:creator'),
      pred('outcome', `${UDFS}outcome`, 'string', false, 'udfs:outcome'),
      pred('metadata', `${UDFS}metadata`, 'object', false, 'udfs:metadata', METADATA_NOTE),
      pred('createdAt', `${DCT}created`, 'datetime', false, 'dcterms:created'),
    ],
  },
  {
    name: 'report',
    classUri: `${UDFS}Report`,
    classCurie: 'udfs:Report',
    containerPath: '/.data/',
    sparqlEndpoint: '/.data/-/sparql',
    predicates: [
      pred('reportKind', `${UDFS}reportKind`, 'string', false, 'udfs:reportKind'),
      pred('status', `${UDFS}status`, 'string', false, 'udfs:status'),
      pred('outcome', `${UDFS}outcome`, 'string', false, 'udfs:outcome'),
      pred('about', `${SCHEMA}about`, 'uri', false, 'schema:about'),
      pred('issue', `${UDFS}issue`, 'uri', true, 'udfs:issue'),
      pred('task', `${UDFS}task`, 'uri', true, 'udfs:task'),
      pred('delivery', `${UDFS}delivery`, 'uri', true, 'udfs:delivery'),
      pred('run', `${UDFS}run`, 'uri', true, 'udfs:run'),
      pred('thread', `${UDFS}inThread`, 'uri', true, 'udfs:inThread'),
      pred('evidence', `${UDFS}evidence`, 'array', true, 'udfs:evidence'),
      pred('summary', `${DCT}abstract`, 'string', false, 'dcterms:abstract'),
      pred('reviewer', `${SCHEMA}reviewedBy`, 'uri', false, 'schema:reviewedBy'),
      pred('metadata', `${UDFS}metadata`, 'object', false, 'udfs:metadata', METADATA_NOTE),
      pred('createdAt', `${DCT}created`, 'datetime', false, 'dcterms:created'),
      pred('publishedAt', `${DCT}issued`, 'datetime', false, 'dcterms:issued'),
      pred('updatedAt', `${DCT}modified`, 'datetime', false, 'dcterms:modified'),
    ],
  },
  {
    name: 'approval',
    classUri: `${UDFS}ApprovalRequest`,
    classCurie: 'udfs:ApprovalRequest',
    containerPath: '/.data/approvals/',
    sparqlEndpoint: '/.data/approvals/-/sparql',
    predicates: [
      pred('session', `${UDFS}session`, 'uri', false, 'udfs:session'),
      pred('chat', `${UDFS}conversation`, 'uri', true, 'udfs:conversation'),
      pred('thread', `${UDFS}inThread`, 'uri', true, 'udfs:inThread'),
      pred('toolCallId', `${UDFS}toolCallId`, 'string', false, 'udfs:toolCallId'),
      pred('toolName', `${UDFS}toolName`, 'string', false, 'udfs:toolName'),
      pred('target', 'http://www.w3.org/ns/odrl/2/target', 'uri', false),
      pred('action', 'http://www.w3.org/ns/odrl/2/action', 'uri', false),
      pred('risk', `${UDFS}risk`, 'string', false, 'udfs:risk'),
      pred('status', `${UDFS}status`, 'string', false, 'udfs:status'),
      pred('decisionBy', `${UDFS}decisionBy`, 'uri', false, 'udfs:decisionBy'),
      pred('reason', `${UDFS}reason`, 'string', false, 'udfs:reason'),
      pred('createdAt', `${DCT}created`, 'datetime', false, 'dcterms:created'),
      pred('resolvedAt', `${UDFS}resolvedAt`, 'datetime', false, 'udfs:resolvedAt'),
    ],
  },
  {
    name: 'agentConfig',
    classUri: `${UDFS}AgentConfig`,
    classCurie: 'udfs:AgentConfig',
    containerPath: '/agents/',
    sparqlEndpoint: '/agents/-/sparql',
    predicates: [
      pred('name', 'http://xmlns.com/foaf/0.1/name', 'string', false, 'foaf:name'),
      pred('description', `${DCT}description`, 'string', false, 'dcterms:description'),
      pred('instructions', `${UDFS}systemPrompt`, 'string', false, 'udfs:systemPrompt'),
      pred('provider', `${UDFS}provider`, 'uri', false, 'udfs:provider'),
      pred('runtimeKind', `${UDFS}runtimeKind`, 'string', false, 'udfs:runtimeKind'),
      pred('agentRole', `${UDFS}agentRole`, 'string', false, 'udfs:agentRole'),
      pred('credential', `${UDFS}credential`, 'uri', false, 'udfs:credential'),
      pred('model', `${UDFS}model`, 'uri', false, 'udfs:model'),
      pred('enabled', `${UDFS}enabled`, 'string', false, 'udfs:enabled'),
      pred('allowedTool', `${UDFS}allowedTool`, 'array', false, 'udfs:allowedTool'),
      pred('skill', `${UDFS}skill`, 'array', false, 'udfs:skill'),
      pred('mcpServer', `${UDFS}mcpServer`, 'array', false, 'udfs:mcpServer'),
      pred('maxTurns', `${UDFS}maxTurns`, 'integer', false, 'udfs:maxTurns'),
      pred('createdAt', `${DCT}created`, 'datetime', false, 'dcterms:created'),
      pred('updatedAt', `${DCT}modified`, 'datetime', false, 'dcterms:modified'),
    ],
  },
  {
    name: 'credential',
    classUri: `${UDFS}Credential`,
    classCurie: 'udfs:Credential',
    containerPath: '/settings/',
    sparqlEndpoint: '/settings/-/sparql',
    predicates: [
      pred('provider', `${UDFS}provider`, 'uri', true, 'udfs:provider'),
      pred('authMode', `${UDFS}authMode`, 'string', false, 'udfs:authMode'),
      pred('offeringId', `${UDFS}offeringId`, 'string', false, 'udfs:offeringId'),
      pred('service', `${UDFS}service`, 'string', false, 'udfs:service'),
      pred('status', `${UDFS}status`, 'string', false, 'udfs:status'),
      pred('apiKey', `${UDFS}apiKey`, 'string', false, 'udfs:apiKey'),
      pred('baseUrl', `${UDFS}baseUrl`, 'string', false, 'udfs:baseUrl'),
      pred('proxyUrl', `${UDFS}proxyUrl`, 'string', false, 'udfs:proxyUrl'),
      pred('label', `${UDFS}label`, 'string', false, 'udfs:label'),
      pred('isDefault', `${UDFS}isDefault`, 'boolean', false, 'udfs:isDefault'),
      pred('scopes', `${UDFS}scopes`, 'array', false, 'udfs:scopes'),
      pred('expiresAt', `${UDFS}expiresAt`, 'datetime', false, 'udfs:expiresAt'),
      pred('createdAt', `${DCT}created`, 'datetime', false, 'dcterms:created'),
      pred('lastUsedAt', `${UDFS}lastUsedAt`, 'datetime', false, 'udfs:lastUsedAt'),
    ],
  },
  {
    name: 'aiProvider',
    classUri: `${UDFS}Provider`,
    classCurie: 'udfs:Provider',
    containerPath: '/settings/providers/',
    sparqlEndpoint: '/settings/providers/-/sparql',
    predicates: [
      pred('displayName', `${UDFS}displayName`, 'string', false, 'udfs:displayName'),
      pred('baseUrl', `${UDFS}baseUrl`, 'string', false, 'udfs:baseUrl'),
      pred('proxyUrl', `${UDFS}proxyUrl`, 'string', false, 'udfs:proxyUrl'),
      pred('homepage', `${UDFS}homepage`, 'string', false, 'udfs:homepage'),
      pred('connectMode', `${UDFS}connectMode`, 'string', false, 'udfs:connectMode'),
      pred('hasModel', `${UDFS}hasModel`, 'array', true, 'udfs:hasModel'),
      pred('defaultModel', `${UDFS}defaultModel`, 'uri', true, 'udfs:defaultModel'),
      pred('capabilities', `${UDFS}capability`, 'array', false, 'udfs:capability'),
      pred('rotationPolicy', `${UDFS}rotationPolicy`, 'string', false, 'udfs:rotationPolicy'),
    ],
  },
  {
    name: 'aiModel',
    classUri: `${UDFS}AIModel`,
    classCurie: 'udfs:AIModel',
    containerPath: '/settings/providers/',
    sparqlEndpoint: '/settings/providers/-/sparql',
    predicates: [
      pred('rdfType', `${POD_SPARQL_PREFIXES.rdf}type`, 'array', false, 'rdf:type'),
      pred('displayName', `${UDFS}displayName`, 'string', false, 'udfs:displayName'),
      pred('isProvidedBy', `${UDFS}isProvidedBy`, 'uri', true, 'udfs:isProvidedBy'),
      pred('inputModalities', `${UDFS}inputModality`, 'array', false, 'udfs:inputModality'),
      pred('outputModalities', `${UDFS}outputModality`, 'array', false, 'udfs:outputModality'),
      pred('runtimeCapabilities', `${UDFS}capability`, 'array', false, 'udfs:capability'),
      pred('capabilities', `${UDFS}hasCapability`, 'array', false, 'udfs:hasCapability'),
      pred('status', `${UDFS}status`, 'string', false, 'udfs:status'),
      pred('createdAt', `${UDFS}createdAt`, 'datetime', false, 'udfs:createdAt'),
      pred('updatedAt', `${UDFS}updatedAt`, 'datetime', false, 'udfs:updatedAt'),
    ],
  },
];

/**
 * Normalize a Pod-relative SPARQL scope using the server-side safety rules.
 * Rejects absolute URLs, traversal/dot segments, forbidden roots/segments and
 * returns a trailing-slash relative container path (default `.data/`).
 */
export function normalizePodSparqlScope(rawScope?: unknown): string {
  if (rawScope === undefined) {
    return DEFAULT_POD_SPARQL_SCOPE;
  }
  if (typeof rawScope !== 'string') {
    throw new CliCommandError('INVALID_SCOPE', 'SPARQL scope must be a string', 2);
  }
  if (/[\u0000-\u001f\u007f]/u.test(rawScope)) {
    throw new CliCommandError('INVALID_SCOPE', 'SPARQL scope contains forbidden control characters', 2);
  }
  const trimmed = rawScope.trim();
  if (!trimmed || trimmed === '/') {
    throw new CliCommandError('INVALID_SCOPE', 'SPARQL scope must target a non-sensitive relative Pod container (bare Pod root is forbidden)', 2);
  }
  if (trimmed.startsWith('/')) {
    throw new CliCommandError('INVALID_SCOPE', `SPARQL scope must be a relative Pod container path: ${rawScope}`, 2);
  }
  if (/[\u0000-\u001f\u007f\s\\?#]/u.test(trimmed)) {
    throw new CliCommandError('INVALID_SCOPE', `SPARQL scope contains forbidden characters: ${rawScope}`, 2);
  }
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/u.test(trimmed)) {
    throw new CliCommandError('INVALID_SCOPE', `SPARQL scope must not contain a URI scheme: ${rawScope}`, 2);
  }
  if (/%(?:2e|2f|5c|25|00|[01][0-9a-f]|7f)/iu.test(trimmed)) {
    throw new CliCommandError('INVALID_SCOPE', `SPARQL scope must not contain percent-encoded traversal, control characters, or separators: ${rawScope}`, 2);
  }

  let decoded: string;
  try {
    decoded = decodeURIComponent(trimmed);
  } catch {
    throw new CliCommandError('INVALID_SCOPE', `SPARQL scope contains malformed percent-encoding: ${rawScope}`, 2);
  }
  if (
    /[\u0000-\u001f\u007f\s\\?#]/u.test(decoded)
    || decoded.startsWith('/')
    || /^[a-zA-Z][a-zA-Z0-9+.-]*:/u.test(decoded)
  ) {
    throw new CliCommandError('INVALID_SCOPE', `SPARQL scope is invalid after decoding: ${rawScope}`, 2);
  }

  const rawWithoutTrailing = trimmed.replace(/\/+$/u, '');
  const decodedWithoutTrailing = decoded.replace(/\/+$/u, '');
  if (!rawWithoutTrailing || !decodedWithoutTrailing) {
    throw new CliCommandError('INVALID_SCOPE', 'SPARQL scope must not target the bare Pod root', 2);
  }
  const rawSegments = rawWithoutTrailing.split('/');
  const decodedSegments = decodedWithoutTrailing.split('/');

  for (const segments of [rawSegments, decodedSegments]) {
    if (segments.length === 0) {
      throw new CliCommandError('INVALID_SCOPE', 'SPARQL scope must not be empty', 2);
    }
    if (FORBIDDEN_SCOPE_ROOT_SET.has(segments[0].toLowerCase())) {
      throw new CliCommandError('INVALID_SCOPE', `SPARQL scope root "${segments[0]}" is forbidden`, 2);
    }
    for (const seg of segments) {
      if (!seg || seg === '.' || seg === '..') {
        throw new CliCommandError('INVALID_SCOPE', `SPARQL scope must not contain empty or dot segments: ${rawScope}`, 2);
      }
      if (FORBIDDEN_SCOPE_SEGMENT_PATTERNS.some((pattern) => pattern.test(seg))) {
        throw new CliCommandError('INVALID_SCOPE', `SPARQL scope segment is forbidden: ${seg}`, 2);
      }
    }
  }

  return `${rawSegments.join('/')}/`;
}

/**
 * Compact an RDF IRI using the standard prefixes. When a Map or record is passed,
 * the matching prefix is also recorded in it for schema rendering.
 */
export function compactPodSparqlUri(
  uri: string,
  usedPrefixes?: Map<string, string> | Record<string, string>,
): string | undefined {
  for (const [prefix, namespace] of Object.entries(POD_SPARQL_PREFIXES)) {
    if (uri.startsWith(namespace)) {
      if (usedPrefixes instanceof Map) {
        usedPrefixes.set(prefix, namespace);
      } else if (usedPrefixes) {
        usedPrefixes[prefix] = namespace;
      }
      return `${prefix}:${uri.slice(namespace.length)}`;
    }
  }
  return undefined;
}

export function buildPodSparqlSchemaSummary(
  staticResources: readonly PodSparqlSchemaResource[] = CORE_POD_SPARQL_RESOURCES,
): PodSparqlSchemaSummary {
  return {
    version: 1,
    defaultScope: DEFAULT_POD_SPARQL_SCOPE,
    forbiddenScopeRoots: [...FORBIDDEN_POD_SPARQL_SCOPE_ROOTS],
    defaultLimit: DEFAULT_POD_SPARQL_LIMIT,
    maxLimit: MAX_POD_SPARQL_LIMIT,
    prefixes: { ...POD_SPARQL_PREFIXES },
    notes: [
      'Only read-only SELECT and ASK queries are allowed (no INSERT/DELETE/CONSTRUCT/DESCRIBE/SERVICE/FROM/GRAPH).',
      'Queries default to scope ".data/" and LIMIT 50 (maximum LIMIT 100). Any non-sensitive relative container (e.g. ".data/", "agents/", "notes/", "projects/") is allowed; bare Pod root and sensitive roots (settings/, .internal/, .well-known/, profile/) or credentials/.acl/.acp/.meta segments are blocked.',
      'In CSS RDF storage, drizzle-solid stores object("metadata") (udfs:metadata) as a linked sub-resource node (?task udfs:metadata ?m . ?m ?p ?o .). If a row returns a JSON-encoded string literal instead, parse it with jq.',
    ],
    resources: staticResources.map((resource) => ({
      ...resource,
      predicates: resource.predicates.map((predicate) => ({ ...predicate })),
    })),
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
    for (const predicate of resource.predicates) {
      const token = predicate.curie ?? `<${predicate.predicate}>`;
      const suffix = predicate.notes ? ` -- ${predicate.notes}` : '';
      lines.push(`    ${predicate.field}: ${token} (${predicate.dataType}${predicate.isLink ? ', link' : ''})${suffix}`);
    }
  }
  lines.push('', 'Examples:');
  for (const example of summary.examples) {
    lines.push(`# ${example.title} (scope: ${example.scope})`);
    lines.push(example.query, '');
  }
  return lines.join('\n').trimEnd() + '\n';
}

const RDF_TYPE_URI = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type';
const IGNORED_STORAGE_CLASS_URIS = new Set<string>([
  'http://www.w3.org/ns/ldp#Container',
  'http://www.w3.org/ns/ldp#BasicContainer',
  'http://www.w3.org/ns/ldp#DirectContainer',
  'http://www.w3.org/ns/ldp#IndirectContainer',
  'http://www.w3.org/ns/ldp#Resource',
  'http://www.w3.org/ns/ldp#RDFSource',
  'http://www.w3.org/ns/ldp#NonRDFSource',
  'http://www.w3.org/ns/posix/stat#Directory',
  'http://www.w3.org/ns/posix/stat#File',
]);

interface SparqlResultsJsonPayload {
  head?: { vars?: string[] };
  results?: { bindings?: Array<Record<string, { type?: string; value?: string }>> };
  boolean?: boolean;
}

export async function runPodSparqlEndpointQuery(
  client: GatewayClientConfig,
  rawScope: string | undefined,
  query: string,
  expectedLimit?: number,
  requiredIriVariable?: string,
): Promise<RdfSparqlQueryResult> {
  const scope = normalizePodSparqlScope(rawScope ?? DEFAULT_POD_SPARQL_SCOPE);
  const { data, headers, contentType } = await callPodResource<SparqlResultsJsonPayload>(client, {
    method: 'POST',
    relativePath: `${scope}-/sparql`,
    contentType: 'application/sparql-query',
    accept: 'application/sparql-results+json',
    body: query,
  });

  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new CliCommandError(
      'invalid_sparql_response',
      `SPARQL endpoint returned unexpected non-JSON response (Content-Type: ${contentType || 'unknown'})`,
      1,
    );
  }
  if (typeof data.boolean === 'boolean') {
    return { ok: true, scope, boolean: data.boolean };
  }
  if (!Array.isArray(data.results?.bindings)) {
    throw new CliCommandError('invalid_sparql_response', 'SPARQL endpoint JSON response is missing results.bindings or boolean', 1);
  }

  const bindings = data.results.bindings;
  if (requiredIriVariable && (!Array.isArray(data.head?.vars) || !data.head.vars.includes(requiredIriVariable) ||
      bindings.some(binding => !binding || binding[requiredIriVariable]?.type !== 'uri' ||
        typeof binding[requiredIriVariable]?.value !== 'string' || !binding[requiredIriVariable]?.value))) {
    throw new CliCommandError('invalid_sparql_response', 'SPARQL query did not return the required IRI binding.', 1);
  }
  const seenVars = new Set<string>(Array.isArray(data.head?.vars) ? data.head.vars : []);
  const rows: Array<Record<string, string>> = [];
  for (const binding of bindings) {
    if (!binding || typeof binding !== 'object') continue;
    const row: Record<string, string> = {};
    for (const [key, term] of Object.entries(binding)) {
      if (term && typeof term === 'object' && typeof term.value === 'string') {
        row[key] = term.value;
        seenVars.add(key);
      }
    }
    rows.push(row);
  }
  const headerTruncated = headers.get('x-xpod-sparql-truncated')?.toLowerCase() === 'true';
  const truncated = headerTruncated || (expectedLimit !== undefined && rows.length >= expectedLimit);
  return { ok: true, scope, rowCount: rows.length, truncated, vars: Array.from(seenVars), rows };
}

function deriveLocalClassName(classUri: string): string {
  const hashIndex = classUri.lastIndexOf('#');
  if (hashIndex >= 0 && hashIndex + 1 < classUri.length) return classUri.slice(hashIndex + 1);
  const trimmed = classUri.replace(/\/+$/u, '');
  const slashIndex = trimmed.lastIndexOf('/');
  if (slashIndex >= 0 && slashIndex + 1 < trimmed.length) return trimmed.slice(slashIndex + 1);
  return classUri;
}

function collectTypePredicates(rows: Array<Record<string, string>>, byClass: Map<string, Set<string>>): void {
  for (const row of rows) {
    const typeUri = typeof row.type === 'string' ? row.type.trim() : '';
    if (!typeUri) continue;
    let predicates = byClass.get(typeUri);
    if (!predicates) {
      predicates = new Set<string>();
      byClass.set(typeUri, predicates);
    }
    const predUri = typeof row.p === 'string' ? row.p.trim() : '';
    if (predUri && predUri !== RDF_TYPE_URI) predicates.add(predUri);
  }
}

export function formatLivePodSparqlSchemaAsText(summary: PodSparqlLiveSchemaSummary): string {
  const lines: string[] = [
    'Xpod Read-Only Pod SPARQL Schema',
    `Introspected scope: ${summary.scope} | Default scope: ${summary.defaultScope} | Forbidden roots: ${summary.forbiddenScopeRoots.map((root) => `${root}/`).join(', ')}`,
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
    for (const predicate of resource.predicates) {
      const token = predicate.curie ?? `<${predicate.predicate}>`;
      const suffix = predicate.notes ? ` -- ${predicate.notes}` : '';
      lines.push(`    ${predicate.field}: ${token} (${predicate.dataType}${predicate.isLink ? ', link' : ''})${suffix}`);
    }
    for (const extra of resource.extraPredicates ?? []) {
      lines.push(`    [custom]: ${extra.curie ?? `<${extra.predicate}>`} (discovered in Pod)`);
    }
  }
  lines.push('', `Discovered User/Custom Tables (live introspection, scope: ${summary.scope}):`);
  if (!summary.liveIntrospection.succeeded) {
    lines.push(`  Live introspection unavailable (liveIntrospectionError): ${summary.liveIntrospectionError ?? 'unknown error'}`);
  } else if (summary.customResources.length === 0) {
    lines.push(`  (none discovered in scope "${summary.scope}")`);
  } else {
    for (const custom of summary.customResources) {
      lines.push(`- ${custom.name}: ${custom.classCurie ?? `<${custom.classUri}>`} (scope: ${custom.scope})`);
      if (custom.predicates.length === 0) {
        lines.push('    (no additional predicates discovered)');
      } else {
        for (const predicate of custom.predicates) {
          lines.push(`    ${predicate.curie ?? `<${predicate.predicate}>`}`);
        }
      }
    }
  }
  lines.push('', 'Examples:');
  for (const example of summary.examples) {
    lines.push(`# ${example.title} (scope: ${example.scope})`);
    lines.push(example.query, '');
  }
  return lines.join('\n').trimEnd() + '\n';
}

async function buildLivePodSparqlSchema(
  rawScope: string | undefined,
  clientOptions: ResolveGatewayClientOptions,
  staticResources: readonly PodSparqlSchemaResource[] = CORE_POD_SPARQL_RESOURCES,
): Promise<PodSparqlLiveSchemaSummary> {
  const baseSummary = buildPodSparqlSchemaSummary(staticResources);
  const scope = rawScope === undefined ? DEFAULT_POD_SPARQL_SCOPE : normalizePodSparqlScope(rawScope);
  const usedPrefixes = new Map<string, string>(Object.entries(baseSummary.prefixes));
  const byClass = new Map<string, Set<string>>();
  let succeeded = false;
  let truncated = false;
  let liveIntrospectionError: string | undefined;

  try {
    const client = await resolveGatewayClient(clientOptions);
    const primaryQuery = [
      'SELECT DISTINCT ?type ?p WHERE {',
      '  ?s a ?type ;',
      '     ?p ?o .',
      '} LIMIT 100',
    ].join('\n');
    const primary = await runPodSparqlEndpointQuery(client, scope, primaryQuery, 100);
    if ('rows' in primary) {
      collectTypePredicates(primary.rows, byClass);
      truncated = primary.truncated;
    }
    succeeded = true;

    if (truncated) {
      const builtInIris = baseSummary.resources
        .map((resource) => resource.classUri)
        .filter((uri) => uri.length > 0 && !/[\u0000-\u0020<>"{}|^`\\]/u.test(uri));
      if (builtInIris.length > 0) {
        const customOnlyQuery = [
          'SELECT DISTINCT ?type ?p WHERE {',
          '  ?s a ?type ;',
          '     ?p ?o .',
          `  FILTER(?type NOT IN (${builtInIris.map((uri) => `<${uri}>`).join(', ')}))`,
          '} LIMIT 100',
        ].join('\n');
        try {
          const followUp = await runPodSparqlEndpointQuery(client, scope, customOnlyQuery, 100);
          if ('rows' in followUp) {
            collectTypePredicates(followUp.rows, byClass);
            truncated = followUp.truncated;
          }
        } catch (error) {
          liveIntrospectionError = error instanceof Error ? error.message : String(error);
        }
      }
    }
  } catch (error) {
    liveIntrospectionError = error instanceof Error ? error.message : String(error);
  }

  const builtInByClassUri = new Map<string, PodSparqlSchemaResource>();
  for (const resource of baseSummary.resources) builtInByClassUri.set(resource.classUri, resource);

  const resources: BuiltInSparqlResourceWithExtensions[] = baseSummary.resources.map((resource) => {
    const livePreds = byClass.get(resource.classUri);
    if (!livePreds || livePreds.size === 0) return { ...resource };
    const knownPreds = new Set(resource.predicates.map((predicate) => predicate.predicate));
    const extraPredicates: DiscoveredSparqlPredicate[] = Array.from(livePreds)
      .filter((predUri) => !knownPreds.has(predUri))
      .sort()
      .map((predUri) => {
        const curie = compactPodSparqlUri(predUri, usedPrefixes);
        return { predicate: predUri, ...(curie ? { curie } : {}) };
      });
    return extraPredicates.length > 0 ? { ...resource, extraPredicates } : { ...resource };
  });

  const customResources: DiscoveredCustomSparqlResource[] = [];
  for (const [classUri, predSet] of Array.from(byClass.entries()).sort(([a], [b]) => a.localeCompare(b))) {
    if (builtInByClassUri.has(classUri) || IGNORED_STORAGE_CLASS_URIS.has(classUri)) continue;
    const classCurie = compactPodSparqlUri(classUri, usedPrefixes);
    const predicates: DiscoveredSparqlPredicate[] = Array.from(predSet)
      .sort()
      .map((predUri) => {
        const curie = compactPodSparqlUri(predUri, usedPrefixes);
        return { predicate: predUri, ...(curie ? { curie } : {}) };
      });
    customResources.push({
      name: deriveLocalClassName(classUri),
      classUri,
      ...(classCurie ? { classCurie } : {}),
      scope,
      predicates,
    });
  }

  const prefixes: Record<string, string> = {};
  for (const [prefix, namespace] of usedPrefixes) prefixes[prefix] = namespace;

  return {
    ...baseSummary,
    scope,
    prefixes,
    resources,
    customResources,
    liveIntrospection: {
      scope,
      succeeded,
      discoveredClassCount: byClass.size,
      customClassCount: customResources.length,
      truncated,
      ...(liveIntrospectionError ? { error: liveIntrospectionError } : {}),
    },
    ...(liveIntrospectionError ? { liveIntrospectionError } : {}),
  };
}

export async function executeRdfSparqlCommand(
  input: RdfSparqlClientInput,
  clientOptions: ResolveGatewayClientOptions = {},
  extraOptions: { staticResources?: readonly PodSparqlSchemaResource[] } = {},
): Promise<RdfSparqlQueryResult | PodSparqlLiveSchemaSummary | string> {
  if (input.schema) {
    const summary = await buildLivePodSparqlSchema(
      input.scope,
      clientOptions,
      extraOptions.staticResources ?? CORE_POD_SPARQL_RESOURCES,
    );
    return input.asText ? formatLivePodSparqlSchemaAsText(summary) : summary;
  }
  const client = await resolveGatewayClient(clientOptions);
  const rawQuery = input.query?.trim();
  if (!rawQuery) {
    throw new CliCommandError('invalid_argument', 'Provide a SPARQL query or pass --schema', 2);
  }
  return runPodSparqlEndpointQuery(client, input.scope ?? DEFAULT_POD_SPARQL_SCOPE, rawQuery);
}

interface RdfArgs {
  url?: string;
  json: boolean;
}

interface RdfSparqlArgs extends RdfArgs {
  query?: string;
  scope?: string;
  'pod-url'?: string;
  schema: boolean;
}

const sparqlCommand: CommandModule<object, RdfSparqlArgs> = {
  command: 'sparql [query]',
  describe: 'Run a read-only Pod SPARQL query against POST <podUrl>/<scope>/-/sparql (or --schema to inspect built-in models + live user tables)',
  builder: (yargs) =>
    (yargs
      .option('url', {
        alias: 'u',
        type: 'string',
        description: 'Server base URL override',
      })
      .option('json', {
        type: 'boolean',
        default: false,
        description: 'Output JSON envelope',
      })
      .positional('query', {
        type: 'string',
        description: 'Read-only SPARQL SELECT/ASK query string',
      })
      .option('scope', {
        type: 'string',
        default: '.data/',
        description: 'Pod-relative non-sensitive container scope (e.g. .data/, notes/, projects/)',
      })
      .option('pod-url', {
        type: 'string',
        description: 'Solid Pod base URL override (defaults to $XPOD_POD_URL or authenticated profile Pod root)',
      })
      .option('schema', {
        type: 'boolean',
        default: false,
        description: 'Reflect built-in vocabulary and introspect live user/custom tables via POST <podUrl>/<scope>/-/sparql',
      })
      .check((argv) => {
        if (!argv.schema && (!argv.query || !argv.query.trim())) {
          throw new Error('Provide a SPARQL query argument or pass --schema.');
        }
        return true;
      }) as unknown as Argv<RdfSparqlArgs>),
  handler: async (argv) => {
    try {
      const result = await executeRdfSparqlCommand({
        query: argv.query,
        scope: argv.scope,
        schema: argv.schema,
        asText: argv.schema && !argv.json,
      }, { url: argv.url, podUrl: argv['pod-url'] });
      if (argv.json) {
        writeJsonResult(result, argv.schema ? 'rdf_sparql_schema' : 'rdf_sparql');
        return;
      }
      if (typeof result === 'string') {
        process.stdout.write(result.endsWith('\n') ? result : `${result}\n`);
        return;
      }
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    } catch (error) {
      handleCliError(error, argv.json);
    }
  },
};

export const rdfCommand: CommandModule<object, RdfArgs> = {
  command: 'rdf',
  describe: 'RDF graph/resource operations',
  builder: (yargs) =>
    (yargs
      .command(sparqlCommand)
      .demandCommand(1, 'Please specify an RDF subcommand') as unknown as Argv<RdfArgs>),
  handler: () => {},
};
