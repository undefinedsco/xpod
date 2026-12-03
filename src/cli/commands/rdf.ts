import type { Argv, CommandModule } from 'yargs';
import { existsSync, readFileSync, writeFileSync } from 'fs';
import { podSchema } from '@undefineds.co/models';
import {
  LocalSolidFS,
  RdfIndexSolidFsSyncer,
  type RdfIndexSolidFsRebuildResult,
} from '../../solidfs';
import type { LocalRdfIndexAccessor } from '../../storage/accessors/MixDataAccessor';
import { RdfTextIndex } from '../../storage/rdf';
import { requireAuthContext } from '../lib/auth-context';
import {
  callGatewayApi,
  resolveGatewayClient,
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
  return existsSync(value) ? readFileSync(value, 'utf-8') : value;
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

export async function executeRdfSparqlCommand(
  input: RdfSparqlClientInput,
  clientOptions: ResolveGatewayClientOptions = {},
): Promise<unknown> {
  const client = await resolveGatewayClient(clientOptions);
  if (input.schema) {
    const { data, rawText } = await callGatewayApi(client, {
      method: 'GET',
      path: '/v1/pod/sparql/schema',
      accept: input.asText ? 'text/plain' : 'application/json',
    });
    return input.asText ? rawText : data;
  }
  const rawQuery = input.query?.trim();
  if (!rawQuery) {
    throw new CliCommandError('invalid_argument', 'Provide a SPARQL query or pass --schema', 2);
  }
  const query = readInlineOrFile(rawQuery);
  const { data } = await callGatewayApi(client, {
    method: 'POST',
    path: '/v1/pod/sparql',
    body: {
      query,
      ...(input.scope ? { scope: input.scope } : {}),
    },
  });
  return data;
}

const sparqlCommand: CommandModule<object, RdfSparqlArgs> = {
  command: 'sparql [query]',
  describe: 'Run a read-only Pod SPARQL query via POST /v1/pod/sparql (or --schema for GET /v1/pod/sparql/schema)',
  builder: (yargs) =>
    rdfOptions<RdfSparqlArgs>(yargs)
      .positional('query', {
        type: 'string',
        description: 'Read-only SPARQL SELECT/ASK query string or path to a .rq file',
      })
      .option('scope', {
        type: 'string',
        default: '.data/',
        description: 'Pod-relative subgraph scope (must be under .data/ or agents/)',
      })
      .option('schema', {
        type: 'boolean',
        default: false,
        description: 'Fetch the reflected Pod SPARQL vocabulary from GET /v1/pod/sparql/schema',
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
      }, { url: argv.url });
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
