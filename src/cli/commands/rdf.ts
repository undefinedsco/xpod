import type { Argv, CommandModule } from 'yargs';
import { existsSync, readFileSync, writeFileSync } from 'fs';
import { podSchema } from '@undefineds.co/models';
import {
  buildPodSparqlSchemaSummary,
  compactPodSparqlUri,
  DEFAULT_POD_SPARQL_SCOPE,
  normalizePodSparqlScope,
  PodSparqlError,
  type PodSparqlSchemaResource,
  type PodSparqlSchemaSummary,
} from '../../api/runs/PodSparqlQuery';
import type { RdfIndexSolidFsRebuildResult } from '../../solidfs';
import type { LocalRdfIndexAccessor } from '../../storage/accessors/MixDataAccessor';
import { requireAuthContext } from '../lib/auth-context';
import {
  callPodResource,
  resolveGatewayClient,
  type GatewayClientConfig,
  type ResolveGatewayClientOptions,
} from '../lib/agent-gateway';
import { CliCommandError, handleCliError, writeJsonResult } from '../lib/output';
import {
  ensureOk,
  fetchResource,
  resolveResourceTarget,
  responseData,
} from '../lib/resource';

interface RdfArgs {
  url?: string;
  json: boolean;
}

interface RdfGetArgs extends RdfArgs {
  resource: string;
  out?: string;
}

interface RdfPatchArgs extends RdfArgs {
  resource: string;
  insert?: string;
  delete?: string;
  'if-match'?: string;
}

interface RdfQueryArgs extends RdfArgs {
  sparql: string;
  scope?: string;
  out?: string;
}

interface RdfSparqlArgs extends RdfArgs {
  query?: string;
  scope?: string;
  'pod-url'?: string;
  schema: boolean;
}

export interface RdfSparqlClientInput {
  query?: string;
  scope?: string;
  schema?: boolean;
  asText?: boolean;
}

interface RdfSchemaArgs extends RdfArgs {
  schema?: string;
  field?: string;
}

interface RdfTextRebuildArgs extends RdfArgs {
  workspace: string;
  'source-path'?: string;
  'text-index': string;
  'dry-run': boolean;
  reset: boolean;
}

export interface RdfTextRebuildCommandInput {
  workspace: string;
  sourcePath?: string;
  textIndex: string;
  dryRun?: boolean;
  reset?: boolean;
}

function rdfOptions<T>(yargs: Argv): Argv<T> {
  return yargs
    .option('url', {
      alias: 'u',
      type: 'string',
      description: 'Server base URL override',
    })
    .option('json', {
      type: 'boolean',
      default: false,
      description: 'Output JSON envelope',
    }) as unknown as Argv<T>;
}

export function readInlineOrFile(value: string): string {
  if (value.includes('\n') || value.includes('\0')) {
    return value;
  }
  try {
    return existsSync(value) ? readFileSync(value, 'utf-8') : value;
  } catch {
    return value;
  }
}

export function documentResourceInput(input: string): string {
  const trimmed = input.trim();
  if (!/^https?:\/\//i.test(trimmed)) {
    const hashIndex = trimmed.indexOf('#');
    return hashIndex >= 0 ? trimmed.slice(0, hashIndex) : trimmed;
  }

  const url = new URL(trimmed);
  url.hash = '';
  return url.toString();
}

function looksLikeSparqlUpdate(value: string): boolean {
  const withoutPrologue = value.replace(/^\s*(?:(?:PREFIX\s+[A-Za-z][\w-]*:\s+<[^>]+>|BASE\s+<[^>]+>)\s*)*/iu, '');
  return /^(?:WITH|INSERT|DELETE|LOAD|CLEAR|CREATE|DROP|COPY|MOVE|ADD)\b/iu.test(withoutPrologue);
}

export function buildSparqlPatch(input: { insert?: string; delete?: string }): string {
  const insert = input.insert?.trim();
  const del = input.delete?.trim();
  if (!insert && !del) {
    throw new Error('Specify --insert and/or --delete.');
  }
  if (insert && !del && looksLikeSparqlUpdate(insert)) {
    return insert;
  }
  if (del && !insert && looksLikeSparqlUpdate(del)) {
    return del;
  }

  const operations: string[] = [];
  if (del) operations.push(`DELETE DATA {\n${del}\n}`);
  if (insert) operations.push(`INSERT DATA {\n${insert}\n}`);
  return operations.join(';\n');
}

export function resolveSparqlEndpoint(podRoot: string, scope?: string): string {
  const base = scope
    ? new URL(scope.replace(/^\/+/, ''), podRoot).toString()
    : podRoot;
  const container = base.endsWith('/') ? base : `${base}/`;
  return new URL('-/sparql', container).toString();
}

const textRebuildNoopRdfIndex: LocalRdfIndexAccessor = {
  async syncLocalRdfDocument() {},
  async deleteLocalRdfIndex() {},
};

export async function executeRdfTextRebuildCommand(
  input: RdfTextRebuildCommandInput,
): Promise<RdfIndexSolidFsRebuildResult> {
  const [{ LocalSolidFS, RdfIndexSolidFsSyncer }, { RdfTextIndex }] = await Promise.all([
    import('../../solidfs'),
    import('../../storage/rdf'),
  ]);
  const textIndex = new RdfTextIndex({ path: input.textIndex });
  textIndex.open();
  try {
    const syncer = new RdfIndexSolidFsSyncer({
      index: textRebuildNoopRdfIndex,
      textIndex,
      resolveIdentifier: () => undefined,
    });
    const solidfs = new LocalSolidFS({ syncer });
    const workspace = await solidfs.prepare({
      workspace: input.workspace,
      sourcePath: input.sourcePath,
      projection: 'direct',
    });
    return await syncer.rebuildWorkspace(workspace.manifest, {
      dryRun: input.dryRun,
      resetDerivedIndexes: input.reset,
    });
  } finally {
    textIndex.close();
  }
}

const getCommand: CommandModule<object, RdfGetArgs> = {
  command: 'get <resource>',
  describe: 'Read an RDF resource as Turtle',
  builder: (yargs) =>
    rdfOptions<RdfGetArgs>(yargs)
      .positional('resource', { type: 'string', demandOption: true, description: 'RDF resource or subject URL/path' })
      .option('out', { type: 'string', description: 'Write response body to file' }),
  handler: async (argv) => {
    try {
      const context = await requireAuthContext(argv);
      const target = resolveResourceTarget(context, documentResourceInput(argv.resource));
      const response = await fetchResource(context, target, {
        method: 'GET',
        headers: { Accept: 'text/turtle' },
      });
      ensureOk(response, response.status === 404 ? 'resource_not_found' : 'rdf_get_failed', `Failed to read RDF resource ${argv.resource}`);
      const text = await response.text();
      if (argv.json) {
        writeJsonResult({ ...responseData(target, response), body: text });
        return;
      }
      if (argv.out) {
        writeFileSync(argv.out, text, 'utf-8');
        return;
      }
      process.stdout.write(text);
    } catch (error) {
      handleCliError(error, argv.json);
    }
  },
};

const patchCommand: CommandModule<object, RdfPatchArgs> = {
  command: 'patch <resource>',
  describe: 'Patch an RDF resource with SPARQL Update',
  builder: (yargs) =>
    rdfOptions<RdfPatchArgs>(yargs)
      .positional('resource', { type: 'string', demandOption: true, description: 'RDF resource path or URL' })
      .option('insert', { type: 'string', description: 'Triple snippet, SPARQL update, or file to insert' })
      .option('delete', { type: 'string', description: 'Triple snippet, SPARQL update, or file to delete' })
      .option('if-match', { type: 'string', description: 'If-Match header for stale-write protection' })
      .check((argv) => {
        if (!argv.insert && !argv.delete) {
          throw new Error('Specify --insert and/or --delete.');
        }
        return true;
      }),
  handler: async (argv) => {
    try {
      const context = await requireAuthContext(argv);
      const target = resolveResourceTarget(context, documentResourceInput(argv.resource));
      const sparql = buildSparqlPatch({
        insert: argv.insert ? readInlineOrFile(argv.insert) : undefined,
        delete: argv.delete ? readInlineOrFile(argv.delete) : undefined,
      });
      const headers: Record<string, string> = { 'Content-Type': 'application/sparql-update' };
      if (argv['if-match']) headers['If-Match'] = argv['if-match'];
      const response = await fetchResource(context, target, {
        method: 'PATCH',
        headers,
        body: sparql,
      });
      ensureOk(response, 'rdf_patch_failed', `Failed to patch RDF resource ${argv.resource}`);
      const data = responseData(target, response);
      if (argv.json) {
        writeJsonResult(data);
        return;
      }
      console.log(`PATCH ${data.resourceUrl} -> HTTP ${data.status}`);
    } catch (error) {
      handleCliError(error, argv.json);
    }
  },
};

const queryCommand: CommandModule<object, RdfQueryArgs> = {
  command: 'query',
  describe: 'Run a read-only SPARQL query against a Pod sidecar endpoint',
  builder: (yargs) =>
    rdfOptions<RdfQueryArgs>(yargs)
      .option('sparql', {
        type: 'string',
        demandOption: true,
        description: 'SPARQL query or local file path; pass with --sparql, not as a positional argument',
      })
      .option('scope', { type: 'string', description: 'Pod-relative container scope. Defaults to the Pod root.' })
      .option('out', { type: 'string', description: 'Write response body to file' }),
  handler: async (argv) => {
    try {
      const context = await requireAuthContext(argv);
      const endpoint = resolveSparqlEndpoint(context.podRoot, argv.scope);
      const query = readInlineOrFile(argv.sparql);
      const response = await fetchResource(context, {
        input: endpoint,
        resourceUrl: endpoint,
        webId: context.webId,
        podRoot: context.podRoot,
        baseIri: context.baseIri,
      }, {
        method: 'POST',
        headers: {
          Accept: 'application/sparql-results+json, application/n-quads;q=0.9, text/turtle;q=0.8, */*;q=0.1',
          'Content-Type': 'application/sparql-query',
        },
        body: query,
      });
      ensureOk(response, 'rdf_query_failed', `Failed to query RDF scope ${argv.scope ?? '/'}`);
      const body = await response.text();
      if (argv.json) {
        writeJsonResult({
          endpoint,
          contentType: response.headers.get('content-type') ?? undefined,
          body,
        });
        return;
      }
      if (argv.out) {
        writeFileSync(argv.out, body, 'utf-8');
        return;
      }
      process.stdout.write(body);
    } catch (error) {
      handleCliError(error, argv.json);
    }
  },
};

const classesCommand: CommandModule<object, RdfSchemaArgs> = {
  command: 'classes',
  describe: 'List known RDF classes from shared model descriptors',
  builder: (yargs) =>
    rdfOptions<RdfSchemaArgs>(yargs)
      .option('schema', { type: 'string', description: 'Schema URI filter' }),
  handler: (argv) => {
    const classes = podSchema.classes({ schemaUri: argv.schema });
    if (argv.json) {
      writeJsonResult({ classes });
      return;
    }
    for (const entry of classes) {
      console.log(`${entry.schemaUri}\t${entry.class}\t${entry.resourceKind}`);
    }
  },
};

const predicatesCommand: CommandModule<object, RdfSchemaArgs> = {
  command: 'predicates',
  describe: 'List known RDF predicates from shared model descriptors',
  builder: (yargs) =>
    rdfOptions<RdfSchemaArgs>(yargs)
      .option('schema', { type: 'string', description: 'Schema URI filter' })
      .option('field', { type: 'string', description: 'Descriptor field filter' }),
  handler: (argv) => {
    const predicates = podSchema.predicates({ schemaUri: argv.schema, field: argv.field });
    if (argv.json) {
      writeJsonResult({ predicates });
      return;
    }
    for (const entry of predicates) {
      console.log(`${entry.schemaUri}\t${entry.field}\t${entry.predicate}`);
    }
  },
};

const textRebuildCommand: CommandModule<object, RdfTextRebuildArgs> = {
  command: 'text-rebuild <workspace>',
  describe: 'Rebuild derived RDF text indexes for a SolidFS workspace',
  builder: (yargs) =>
    rdfOptions<RdfTextRebuildArgs>(yargs)
      .positional('workspace', { type: 'string', demandOption: true, description: 'Workspace URI or absolute local path' })
      .option('source-path', { type: 'string', description: 'Local source directory when workspace is a remote URI' })
      .option('text-index', { type: 'string', demandOption: true, description: 'SQLite RDF text index path' })
      .option('dry-run', { type: 'boolean', default: false, description: 'Scan and report without writing derived index rows' })
      .option('reset', { type: 'boolean', default: false, description: 'Clear derived text index rows before rebuilding' }),
  handler: async (argv) => {
    try {
      const result = await executeRdfTextRebuildCommand({
        workspace: argv.workspace,
        sourcePath: argv['source-path'],
        textIndex: argv['text-index'],
        dryRun: argv['dry-run'],
        reset: argv.reset,
      });
      if (argv.json) {
        writeJsonResult(result, 'rdf_text_rebuild');
        return;
      }
      console.log(JSON.stringify(result, null, 2));
    } catch (error) {
      handleCliError(error, argv.json);
    }
  },
};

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

interface SparqlResultsJsonPayload {
  head?: { vars?: string[] };
  results?: { bindings?: Array<Record<string, { type?: string; value?: string }>> };
  boolean?: boolean;
}

interface NormalizedPodSparqlSelectResult {
  ok: true;
  scope: string;
  rowCount: number;
  truncated: boolean;
  vars: string[];
  rows: Array<Record<string, string>>;
}

interface NormalizedPodSparqlAskResult {
  ok: true;
  scope: string;
  boolean: boolean;
}

type NormalizedPodSparqlResult = NormalizedPodSparqlSelectResult | NormalizedPodSparqlAskResult;

async function runPodSparqlEndpointQuery(
  client: GatewayClientConfig,
  rawScope: string | undefined,
  query: string,
  expectedLimit?: number,
): Promise<NormalizedPodSparqlResult> {
  let scope: string;
  try {
    scope = normalizePodSparqlScope(rawScope ?? DEFAULT_POD_SPARQL_SCOPE);
  } catch (error) {
    if (error instanceof PodSparqlError) {
      throw new CliCommandError(error.code, error.message, 2);
    }
    throw error;
  }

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
    return {
      ok: true,
      scope,
      boolean: data.boolean,
    };
  }

  if (!Array.isArray(data.results?.bindings)) {
    throw new CliCommandError(
      'invalid_sparql_response',
      'SPARQL endpoint JSON response is missing results.bindings or boolean',
      1,
    );
  }

  const bindings = data.results.bindings;
  const seenVars = new Set<string>(Array.isArray(data?.head?.vars) ? data.head!.vars! : []);
  const rows: Array<Record<string, string>> = [];
  for (const binding of bindings) {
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

  const headerTruncated = headers.get('x-xpod-sparql-truncated')?.toLowerCase() === 'true';
  const truncated = headerTruncated || (expectedLimit !== undefined && rows.length >= expectedLimit);

  return {
    ok: true,
    scope,
    rowCount: rows.length,
    truncated,
    vars: Array.from(seenVars),
    rows,
  };
}

function deriveLocalClassName(classUri: string): string {
  const hashIndex = classUri.lastIndexOf('#');
  if (hashIndex >= 0 && hashIndex + 1 < classUri.length) {
    return classUri.slice(hashIndex + 1);
  }
  const trimmed = classUri.replace(/\/+$/u, '');
  const slashIndex = trimmed.lastIndexOf('/');
  if (slashIndex >= 0 && slashIndex + 1 < trimmed.length) {
    return trimmed.slice(slashIndex + 1);
  }
  return classUri;
}

function collectTypePredicates(
  rows: Array<Record<string, string>>,
  byClass: Map<string, Set<string>>,
): void {
  for (const row of rows) {
    const typeUri = typeof row.type === 'string' ? row.type.trim() : '';
    if (!typeUri) {
      continue;
    }
    let predicates = byClass.get(typeUri);
    if (!predicates) {
      predicates = new Set<string>();
      byClass.set(typeUri, predicates);
    }
    const predUri = typeof row.p === 'string' ? row.p.trim() : '';
    if (predUri && predUri !== RDF_TYPE_URI) {
      predicates.add(predUri);
    }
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
    for (const pred of resource.predicates) {
      const token = pred.curie ?? `<${pred.predicate}>`;
      const suffix = pred.notes ? ` -- ${pred.notes}` : '';
      lines.push(`    ${pred.field}: ${token} (${pred.dataType}${pred.isLink ? ', link' : ''})${suffix}`);
    }
    if (resource.extraPredicates && resource.extraPredicates.length > 0) {
      for (const extra of resource.extraPredicates) {
        const token = extra.curie ?? `<${extra.predicate}>`;
        lines.push(`    [custom]: ${token} (discovered in Pod)`);
      }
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
        for (const pred of custom.predicates) {
          lines.push(`    ${pred.curie ?? `<${pred.predicate}>`}`);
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
): Promise<PodSparqlLiveSchemaSummary> {
  const baseSummary = buildPodSparqlSchemaSummary();
  let scope = DEFAULT_POD_SPARQL_SCOPE;
  if (rawScope !== undefined) {
    try {
      scope = normalizePodSparqlScope(rawScope);
    } catch (error) {
      if (error instanceof PodSparqlError) {
        throw new CliCommandError(error.code, error.message, 2);
      }
      throw error;
    }
  }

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

    // If a busy Pod hit LIMIT 100 on built-in classes, run one follow-up query excluding
    // built-in model classes so user/Applet custom tables are never crowded out.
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
  for (const resource of baseSummary.resources) {
    builtInByClassUri.set(resource.classUri, resource);
  }

  const resources: BuiltInSparqlResourceWithExtensions[] = baseSummary.resources.map((resource) => {
    const livePreds = byClass.get(resource.classUri);
    if (!livePreds || livePreds.size === 0) {
      return { ...resource };
    }
    const knownPreds = new Set(resource.predicates.map((p) => p.predicate));
    const extraPredicates: DiscoveredSparqlPredicate[] = Array.from(livePreds)
      .filter((predUri) => !knownPreds.has(predUri))
      .sort()
      .map((predUri) => {
        const curie = compactPodSparqlUri(predUri, usedPrefixes);
        return { predicate: predUri, ...(curie ? { curie } : {}) };
      });
    return extraPredicates.length > 0
      ? { ...resource, extraPredicates }
      : { ...resource };
  });

  const customResources: DiscoveredCustomSparqlResource[] = [];
  for (const [classUri, predSet] of Array.from(byClass.entries()).sort(([a], [b]) => a.localeCompare(b))) {
    if (builtInByClassUri.has(classUri) || IGNORED_STORAGE_CLASS_URIS.has(classUri)) {
      continue;
    }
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
  for (const [prefix, namespace] of usedPrefixes) {
    prefixes[prefix] = namespace;
  }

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
): Promise<unknown> {
  if (input.schema) {
    const summary = await buildLivePodSparqlSchema(input.scope, clientOptions);
    return input.asText ? formatLivePodSparqlSchemaAsText(summary) : summary;
  }
  const client = await resolveGatewayClient(clientOptions);
  const rawQuery = input.query?.trim();
  if (!rawQuery) {
    throw new CliCommandError('invalid_argument', 'Provide a SPARQL query or pass --schema', 2);
  }
  const query = readInlineOrFile(rawQuery);
  return await runPodSparqlEndpointQuery(client, input.scope ?? DEFAULT_POD_SPARQL_SCOPE, query);
}

const sparqlCommand: CommandModule<object, RdfSparqlArgs> = {
  command: 'sparql [query]',
  describe: 'Run a read-only Pod SPARQL query against POST <podUrl>/<scope>/-/sparql (or --schema to inspect built-in models + live user tables)',
  builder: (yargs) =>
    rdfOptions<RdfSparqlArgs>(yargs)
      .positional('query', {
        type: 'string',
        description: 'Read-only SPARQL SELECT/ASK query string or path to a .rq file',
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
        description: 'Reflect @undefineds.co/models built-in vocabulary and introspect live user/custom tables via POST <podUrl>/<scope>/-/sparql',
      })
      .check((argv) => {
        if (!argv.schema && (!argv.query || !argv.query.trim())) {
          throw new Error('Provide a SPARQL query argument or pass --schema.');
        }
        return true;
      }),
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
      .command(getCommand)
      .command(patchCommand)
      .command(queryCommand)
      .command(sparqlCommand)
      .command(classesCommand)
      .command(predicatesCommand)
      .command(textRebuildCommand)
      .demandCommand(1, 'Please specify an RDF subcommand') as unknown as Argv<RdfArgs>),
  handler: () => {},
};
