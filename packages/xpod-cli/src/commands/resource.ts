import type { Argv, CommandModule } from 'yargs';
import { writeFileSync } from 'fs';
import { authFetch, requireAuthContext } from '../lib/auth-context';
import { CliCommandError, handleCliError, ok, writeJsonResult } from '../lib/output';
import {
  ensureOk,
  fetchResource,
  parseContainedResources,
  readBodyFile,
  relativeToPodRoot,
  resolveResourceTarget,
  responseData,
  watchPodResource,
} from '../lib/resource';
import type { PodWatchChangeEvent } from '../lib/resource';

interface ResourceArgs {
  url?: string;
  json: boolean;
}

interface GetArgs extends ResourceArgs {
  path: string;
  accept?: string;
  out?: string;
}

interface WriteArgs extends ResourceArgs {
  path: string;
  from: string;
  'content-type'?: string;
  'if-match'?: string;
}

interface DeleteArgs extends ResourceArgs {
  path: string;
  'if-match'?: string;
}

interface ListArgs extends ResourceArgs {
  path: string;
  depth: number;
}

interface WatchArgs extends ResourceArgs {
  path: string;
  once: boolean;
  'if-none-match'?: string;
  timeout?: number;
  interval: number;
}

function resourceOptions<T>(yargs: Argv): Argv<T> {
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

async function readCommand(argv: GetArgs, method: 'GET' | 'HEAD'): Promise<void> {
  try {
    const context = await requireAuthContext(argv);
    const target = resolveResourceTarget(context, argv.path);
    const headers: Record<string, string> = {};
    if (argv.accept) headers.Accept = argv.accept;

    const response = await fetchResource(context, target, { method, headers });
    ensureOk(response, response.status === 404 ? 'resource_not_found' : 'resource_read_failed', `Failed to ${method} ${argv.path}`);
    const data = responseData(target, response);

    if (method === 'GET') {
      const body = Buffer.from(await response.arrayBuffer());
      if (argv.out) {
        writeFileSync(argv.out, body);
      }

      if (argv.json) {
        writeJsonResult({
          ...data,
          ...(argv.out ? { out: argv.out } : { body: body.toString('utf-8') }),
        });
        return;
      }

      if (!argv.out) {
        process.stdout.write(body);
      }
      return;
    }

    if (argv.json) {
      writeJsonResult(data);
      return;
    }

    for (const [ key, value ] of Object.entries(data.headers)) {
      console.log(`${key}: ${value}`);
    }
  } catch (error) {
    handleCliError(error, argv.json);
  }
}

async function writeCommand(argv: WriteArgs, method: 'PUT' | 'PATCH'): Promise<void> {
  try {
    const context = await requireAuthContext(argv);
    const target = resolveResourceTarget(context, argv.path);
    const file = readBodyFile(argv.from);
    const headers: Record<string, string> = {
      'Content-Type': argv['content-type'] ?? file.contentType,
    };
    if (argv['if-match']) headers['If-Match'] = argv['if-match'];

    const response = await fetchResource(context, target, {
      method,
      headers,
      body: file.body,
    });
    ensureOk(response, 'resource_write_failed', `Failed to ${method} ${argv.path}`);
    const data = responseData(target, response);

    if (argv.json) {
      writeJsonResult(data);
      return;
    }
    console.log(`${method} ${data.resourceUrl} -> HTTP ${data.status}`);
  } catch (error) {
    handleCliError(error, argv.json);
  }
}

export const getCommand: CommandModule<object, GetArgs> = {
  command: 'get <path>',
  describe: 'Read a file or resource from your Pod',
  builder: (yargs) =>
    resourceOptions<GetArgs>(yargs)
      .positional('path', { type: 'string', demandOption: true, description: 'Pod-root relative path or absolute URL' })
      .option('accept', { type: 'string', description: 'Accept header' })
      .option('out', { type: 'string', description: 'Write response body to file' }),
  handler: (argv) => readCommand(argv, 'GET'),
};

export const headCommand: CommandModule<object, GetArgs> = {
  command: 'head <path>',
  describe: 'Inspect metadata headers of a Pod resource',
  builder: (yargs) =>
    resourceOptions<GetArgs>(yargs)
      .positional('path', { type: 'string', demandOption: true, description: 'Pod-root relative path or absolute URL' })
      .option('accept', { type: 'string', description: 'Accept header' }),
  handler: (argv) => readCommand(argv, 'HEAD'),
};

export const putCommand: CommandModule<object, WriteArgs> = {
  command: 'put <path>',
  describe: 'Upload a local file to your Pod',
  builder: (yargs) =>
    resourceOptions<WriteArgs>(yargs)
      .positional('path', { type: 'string', demandOption: true, description: 'Pod-root relative path or absolute URL' })
      .option('from', { type: 'string', demandOption: true, description: 'Local file to upload' })
      .option('content-type', { type: 'string', description: 'Content-Type header' })
      .option('if-match', { type: 'string', description: 'If-Match header for stale-write protection' }),
  handler: (argv) => writeCommand(argv, 'PUT'),
};

export const patchCommand: CommandModule<object, WriteArgs> = {
  command: 'patch <path>',
  describe: 'Patch a resource in your Pod',
  builder: (yargs) =>
    resourceOptions<WriteArgs>(yargs)
      .positional('path', { type: 'string', demandOption: true, description: 'Pod-root relative path or absolute URL' })
      .option('from', { type: 'string', demandOption: true, description: 'Local patch/update file' })
      .option('content-type', { type: 'string', description: 'Content-Type header' })
      .option('if-match', { type: 'string', description: 'If-Match header for stale-write protection' }),
  handler: (argv) => writeCommand(argv, 'PATCH'),
};

export const deleteCommand: CommandModule<object, DeleteArgs> = {
  command: 'delete <path>',
  describe: 'Delete a resource from your Pod',
  builder: (yargs) =>
    resourceOptions<DeleteArgs>(yargs)
      .positional('path', { type: 'string', demandOption: true, description: 'Pod-root relative path or absolute URL' })
      .option('if-match', { type: 'string', description: 'If-Match header for stale-write protection' }),
  handler: async (argv) => {
    try {
      const context = await requireAuthContext(argv);
      const target = resolveResourceTarget(context, argv.path);
      const headers: Record<string, string> = {};
      if (argv['if-match']) headers['If-Match'] = argv['if-match'];

      const response = await fetchResource(context, target, { method: 'DELETE', headers });
      ensureOk(response, response.status === 404 ? 'resource_not_found' : 'resource_delete_failed', `Failed to DELETE ${argv.path}`);
      const data = responseData(target, response);
      if (argv.json) {
        writeJsonResult(data);
        return;
      }
      console.log(`DELETE ${data.resourceUrl} -> HTTP ${data.status}`);
    } catch (error) {
      handleCliError(error, argv.json);
    }
  },
};

export const listCommand: CommandModule<object, ListArgs> = {
  command: 'list [path]',
  describe: 'List files in a Pod container (defaults to Pod root)',
  builder: (yargs) =>
    resourceOptions<ListArgs>(yargs)
      .positional('path', { type: 'string', default: '/', description: 'Pod-root relative container path or absolute URL' })
      .option('depth', { type: 'number', default: 1, description: 'List depth (currently 1)' }),
  handler: async (argv) => {
    try {
      if (argv.depth !== 1) {
        throw new Error('Only --depth 1 is currently supported.');
      }
      const rawPath = argv.path?.trim() || '/';
      const context = await requireAuthContext(argv);
      const target = resolveResourceTarget(context, rawPath.endsWith('/') ? rawPath : `${rawPath}/`);
      const response = await fetchResource(context, target, {
        method: 'GET',
        headers: { Accept: 'text/turtle' },
      });
      ensureOk(response, response.status === 404 ? 'resource_not_found' : 'container_list_failed', `Failed to list ${rawPath}`);
      const turtle = await response.text();
      const resources = parseContainedResources(turtle, target.resourceUrl).map((url) => ({
        url,
        path: relativeToPodRoot(url, context.podRoot),
      }));
      const data = {
        ...responseData(target, response),
        resources,
      };
      if (argv.json) {
        writeJsonResult(data);
        return;
      }
      if (resources.length === 0) {
        console.log('(empty)');
        return;
      }
      for (const resource of resources) {
        console.log(resource.path);
      }
    } catch (error) {
      handleCliError(error, argv.json);
    }
  },
};

function parsePositiveSeconds(value: number | undefined, flagName: string): number | undefined {
  if (value === undefined) return undefined;
  if (!Number.isFinite(value) || value <= 0) {
    throw new CliCommandError('invalid_argument', `${flagName} must be a positive number of seconds.`);
  }
  return value * 1_000;
}

export const watchCommand: CommandModule<object, WatchArgs> = {
  command: 'watch <path>',
  describe: 'Watch a Pod resource for real-time Solid notifications',
  builder: (yargs) =>
    resourceOptions<WatchArgs>(yargs)
      .positional('path', { type: 'string', demandOption: true, description: 'Pod-root relative path or absolute URL' })
      .option('once', { type: 'boolean', default: false, description: 'Exit 0 on the first observed change' })
      .option('if-none-match', { type: 'string', description: 'Baseline ETag; emit immediately if current ETag differs' })
      .option('timeout', { type: 'number', description: 'Maximum wait time in seconds before exiting with a timeout error' })
      .option('interval', { type: 'number', default: 60, description: 'Fallback ETag reconciliation interval in seconds' }),
  handler: async (argv) => {
    const abortController = new AbortController();
    const onSignal = (): void => abortController.abort();
    process.on('SIGINT', onSignal);
    process.on('SIGTERM', onSignal);
    try {
      const intervalMs = parsePositiveSeconds(argv.interval, '--interval')!;
      const timeoutMs = parsePositiveSeconds(argv.timeout, '--timeout');
      const context = await requireAuthContext(argv);
      const target = resolveResourceTarget(context, argv.path);

      const formatEventData = (event: PodWatchChangeEvent) => ({
        webId: target.webId,
        podRoot: target.podRoot,
        baseIri: target.baseIri,
        resourceUrl: event.resourceUrl,
        etag: event.etag ?? null,
        previousEtag: event.previousEtag ?? null,
        lastModified: event.lastModified ?? null,
        source: event.source,
        observedAt: event.observedAt,
      });

      await watchPodResource({
        topic: target.resourceUrl,
        authenticatedFetch: (url, init) => authFetch(context, url, init),
        ifNoneMatch: argv['if-none-match'],
        intervalMs,
        timeoutMs,
        signal: abortController.signal,
        onChange: (event) => {
          const data = formatEventData(event);
          if (argv.json) {
            if (argv.once) {
              writeJsonResult(data);
            } else {
              console.log(JSON.stringify(ok(data)));
            }
          } else {
            const prev = event.previousEtag ? ` prev=${event.previousEtag}` : '';
            console.log(`[${event.observedAt}] ${event.source} ${event.resourceUrl} etag=${event.etag ?? '(none)'}${prev}`);
          }
          if (argv.once) {
            abortController.abort();
          }
        },
      });
    } catch (error) {
      handleCliError(error, argv.json);
    } finally {
      process.off('SIGINT', onSignal);
      process.off('SIGTERM', onSignal);
    }
  },
};
