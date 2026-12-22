import { randomUUID } from 'node:crypto';
import type { Argv, CommandModule } from 'yargs';
import {
  callPodResource,
  formatSparqlIriOrLiteral,
  formatSparqlLiteral,
  resolveGatewayClient,
  type ResolveGatewayClientOptions,
} from '@undefineds.co/xpod-client';
import { CliCommandError, handleCliError, writeJsonResult } from '../lib/output';

const TASK_INDEX_RELATIVE_PATH = '.data/task/index.ttl';

interface TaskBaseArgs {
  url?: string;
  'pod-url'?: string;
  json: boolean;
}

interface TaskDispatchArgs extends TaskBaseArgs {
  instruction: string;
  'target-agent': string;
  title?: string;
  'owned-path'?: string[];
  'depends-on'?: string[];
  supersedes?: string;
  'context-ref'?: string[];
  workspace?: string;
  model?: string;
  runner?: string;
  'execution-device'?: string;
  'swarm-role'?: string;
  'model-tier'?: string;
  'notify-on-finish'?: boolean;
  'wait-for-completion'?: boolean;
}

interface TaskCancelArgs extends TaskBaseArgs {
  taskId: string;
  reason: string;
  'superseded-by'?: string;
}

export interface TaskDispatchClientInput {
  instruction: string;
  targetAgentId?: string;
  title?: string;
  ownedPaths?: string[];
  dependsOnTaskIds?: string[];
  supersedesTaskId?: string;
  contextRefs?: string[];
  workspace?: string;
  model?: string;
  runner?: string;
  executionDeviceId?: string;
  swarmRole?: string;
  modelTier?: string;
  notifyOnFinish?: boolean;
  waitForCompletion?: boolean;
}

export interface TaskCancelClientInput {
  taskId: string;
  reason: string;
  supersededByTaskId?: string;
}

function taskOptions<T>(yargs: Argv): Argv<T> {
  return yargs
    .option('url', {
      alias: 'u',
      type: 'string',
      description: 'Gateway base URL override (defaults to $XPOD_GATEWAY_URL)',
    })
    .option('pod-url', {
      type: 'string',
      description: 'Solid Pod base URL override (defaults to $XPOD_POD_URL or authenticated profile Pod root)',
    })
    .option('json', {
      type: 'boolean',
      default: false,
      description: 'Output CLI JSON envelope',
    }) as unknown as Argv<T>;
}

function toStringList(values: unknown): string[] | undefined {
  if (!Array.isArray(values)) {
    return undefined;
  }
  const cleaned = values
    .map((item) => String(item).trim())
    .filter((item) => item.length > 0);
  return cleaned.length > 0 ? cleaned : undefined;
}

function extractTaskFragmentKey(rawTaskId: string): string {
  const trimmed = rawTaskId.trim();
  if (!trimmed || /[\u0000-\u0020\u007f<>"{}|^`\\]/u.test(trimmed)) {
    throw new CliCommandError('invalid_argument', `Invalid task identifier: ${rawTaskId}`, 2);
  }
  const hashIndex = trimmed.lastIndexOf('#');
  const fragment = hashIndex >= 0 ? trimmed.slice(hashIndex + 1) : trimmed;
  if (!fragment) {
    throw new CliCommandError('invalid_argument', `Invalid task fragment identifier: ${rawTaskId}`, 2);
  }
  return fragment;
}

export function buildTaskDispatchSparqlUpdate(input: TaskDispatchClientInput): string {
  const suffix = randomUUID().replace(/-/gu, '').slice(0, 12);
  const taskSubject = `<#task-${suffix}>`;
  const metaSubject = `<#task-${suffix}-meta>`;
  const now = `"${new Date().toISOString()}"^^xsd:dateTime`;

  const taskPredicates: string[] = [
    'a udfs:Task',
    `udfs:instruction ${formatSparqlLiteral(input.instruction)}`,
    `udfs:prompt ${formatSparqlLiteral(input.instruction)}`,
    'udfs:status "active"',
    // Readers of the shared Task model skip a record without these dates.
    `dcterms:created ${now}`,
    `dcterms:modified ${now}`,
  ];
  if (input.title?.trim()) {
    taskPredicates.push(`dcterms:title ${formatSparqlLiteral(input.title.trim())}`);
  }
  if (input.workspace?.trim()) {
    taskPredicates.push(`udfs:workspace ${formatSparqlIriOrLiteral(input.workspace.trim())}`);
  }

  const metaPredicates: string[] = [];
  if (input.targetAgentId?.trim()) {
    metaPredicates.push(`udfs:agentId ${formatSparqlLiteral(input.targetAgentId.trim())}`);
  }
  for (const ownedPath of input.ownedPaths ?? []) {
    metaPredicates.push(`udfs:ownedPaths ${formatSparqlLiteral(ownedPath)}`);
  }
  for (const depId of input.dependsOnTaskIds ?? []) {
    metaPredicates.push(`udfs:dependsOnTaskIds ${formatSparqlLiteral(depId)}`);
  }
  if (input.supersedesTaskId?.trim()) {
    metaPredicates.push(`udfs:supersedesTaskId ${formatSparqlLiteral(input.supersedesTaskId.trim())}`);
  }
  for (const ref of input.contextRefs ?? []) {
    metaPredicates.push(`udfs:contextRefs ${formatSparqlLiteral(ref)}`);
  }
  if (input.model?.trim()) {
    metaPredicates.push(`udfs:model ${formatSparqlLiteral(input.model.trim())}`);
  }
  if (input.runner?.trim()) {
    metaPredicates.push(`udfs:runner ${formatSparqlLiteral(input.runner.trim())}`);
  }
  if (input.executionDeviceId?.trim()) {
    metaPredicates.push(`udfs:executionDeviceId ${formatSparqlLiteral(input.executionDeviceId.trim())}`);
  }
  if (input.swarmRole?.trim()) {
    metaPredicates.push(`udfs:swarmRole ${formatSparqlLiteral(input.swarmRole.trim())}`);
  }
  if (input.modelTier?.trim()) {
    metaPredicates.push(`udfs:modelTier ${formatSparqlLiteral(input.modelTier.trim())}`);
  }
  if (typeof input.notifyOnFinish === 'boolean') {
    metaPredicates.push(`udfs:notifyOnFinish ${input.notifyOnFinish ? 'true' : 'false'}`);
  }
  if (typeof input.waitForCompletion === 'boolean') {
    metaPredicates.push(`udfs:waitForCompletion ${input.waitForCompletion ? 'true' : 'false'}`);
  }

  const triples: string[] = [];
  if (metaPredicates.length > 0) {
    taskPredicates.push(`udfs:metadata ${metaSubject}`);
  }
  triples.push(`  ${taskSubject} ${taskPredicates.join(' ;\n    ')} .`);
  if (metaPredicates.length > 0) {
    triples.push(`  ${metaSubject} ${metaPredicates.join(' ;\n    ')} .`);
  }

  return [
    'PREFIX dcterms: <http://purl.org/dc/terms/>',
    'PREFIX udfs: <https://undefineds.co/ns#>',
    'PREFIX xsd: <http://www.w3.org/2001/XMLSchema#>',
    'INSERT DATA {',
    ...triples,
    '}',
  ].join('\n');
}

export function buildTaskCancelSparqlUpdate(input: TaskCancelClientInput): string {
  const fragment = extractTaskFragmentKey(input.taskId);
  const taskSubject = `<#${fragment}>`;
  const metaSubject = `<#${fragment}-cancel-${randomUUID().replace(/-/gu, '').slice(0, 8)}>`;

  // The Task description has one value and may already hold a worker's note, so the reason stays here.
  const metaPredicates: string[] = [
    `udfs:reason ${formatSparqlLiteral(input.reason)}`,
  ];
  if (input.supersededByTaskId?.trim()) {
    metaPredicates.push(`udfs:supersededByTaskId ${formatSparqlLiteral(input.supersededByTaskId.trim())}`);
  }

  return [
    'PREFIX udfs: <https://undefineds.co/ns#>',
    'DELETE {',
    `  ${taskSubject} udfs:status ?oldStatus .`,
    '}',
    'INSERT {',
    `  ${taskSubject} udfs:status "cancelled" ;`,
    `    udfs:metadata ${metaSubject} .`,
    `  ${metaSubject} ${metaPredicates.join(' ;\n    ')} .`,
    '}',
    'WHERE {',
    // The server needs one required pattern; it also keeps an unknown id from creating a Task.
    `  ${taskSubject} a udfs:Task .`,
    `  OPTIONAL { ${taskSubject} udfs:status ?oldStatus . }`,
    '}',
  ].join('\n');
}

export async function executeTaskDispatchCommand(
  input: TaskDispatchClientInput,
  clientOptions: ResolveGatewayClientOptions = {},
): Promise<Record<string, unknown>> {
  const client = await resolveGatewayClient(clientOptions);
  const sparqlUpdate = buildTaskDispatchSparqlUpdate(input);
  const { data } = await callPodResource<Record<string, unknown>>(client, {
    method: 'PATCH',
    relativePath: TASK_INDEX_RELATIVE_PATH,
    contentType: 'application/sparql-update',
    accept: 'application/json',
    body: sparqlUpdate,
  });
  return data;
}

export async function executeTaskCancelCommand(
  input: TaskCancelClientInput,
  clientOptions: ResolveGatewayClientOptions = {},
): Promise<Record<string, unknown>> {
  const client = await resolveGatewayClient(clientOptions);
  const sparqlUpdate = buildTaskCancelSparqlUpdate(input);
  const { data } = await callPodResource<Record<string, unknown>>(client, {
    method: 'PATCH',
    relativePath: TASK_INDEX_RELATIVE_PATH,
    contentType: 'application/sparql-update',
    accept: 'application/json',
    body: sparqlUpdate,
  });
  return data;
}

const dispatchCommand: CommandModule<object, TaskDispatchArgs> = {
  command: 'dispatch',
  describe: 'Dispatch a worker task via SPARQL UPDATE PATCH <podUrl>/.data/task/index.ttl',
  builder: (yargs) =>
    taskOptions<TaskDispatchArgs>(yargs)
      .option('instruction', {
        type: 'string',
        demandOption: true,
        description: 'Self-contained execution instruction for the worker',
      })
      .option('target-agent', {
        type: 'string',
        default: 'worker',
        description: 'Target worker agent id',
      })
      .option('title', {
        type: 'string',
        description: 'Short human-readable task title',
      })
      .option('owned-path', {
        type: 'array',
        string: true,
        description: 'Relative workspace path owned by this worker (repeatable)',
      })
      .option('depends-on', {
        type: 'array',
        string: true,
        description: 'Prerequisite task ID that must complete first (repeatable)',
      })
      .option('supersedes', {
        type: 'string',
        description: 'Existing task ID to cancel and replace',
      })
      .option('context-ref', {
        type: 'array',
        string: true,
        description: 'Context reference URI or file path (repeatable)',
      })
      .option('workspace', {
        type: 'string',
        description: 'Optional workspace reference URI override',
      })
      .option('model', {
        type: 'string',
        description: 'Optional model override for the worker',
      })
      .option('runner', {
        type: 'string',
        description: 'Optional runner binding (e.g. pi:pi)',
      })
      .option('execution-device', {
        type: 'string',
        description: 'Verified execution device for a managed SuperAgent Worker',
      })
      .option('swarm-role', {
        type: 'string',
        choices: ['builder', 'verifier', 'scout'] as const,
        description: 'Logical Swarm worker role (verifier/scout enforce read-only tools)',
      })
      .option('model-tier', {
        type: 'string',
        description: 'Logical Swarm model tier (e.g. deepseek, hydrogen, fast, balanced, strong)',
      })
      .option('notify-on-finish', {
        type: 'boolean',
        default: true,
        description: 'Wake caller on finish (use --no-notify-on-finish to disable)',
      })
      .option('wait-for-completion', {
        type: 'boolean',
        description: 'Wait for worker completion before returning (use --no-wait-for-completion to dispatch asynchronously)',
      }),
  handler: async (argv) => {
    try {
      const result = await executeTaskDispatchCommand({
        instruction: argv.instruction,
        targetAgentId: argv['target-agent'],
        title: argv.title,
        ownedPaths: toStringList(argv['owned-path']),
        dependsOnTaskIds: toStringList(argv['depends-on']),
        supersedesTaskId: argv.supersedes,
        contextRefs: toStringList(argv['context-ref']),
        workspace: argv.workspace,
        model: argv.model,
        runner: argv.runner,
        executionDeviceId: argv['execution-device'],
        swarmRole: argv['swarm-role'],
        modelTier: argv['model-tier'],
        notifyOnFinish: argv['notify-on-finish'],
        ...(typeof argv['wait-for-completion'] === 'boolean'
          ? { waitForCompletion: argv['wait-for-completion'] }
          : {}),
      }, { url: argv.url, podUrl: argv['pod-url'] });
      if (argv.json) {
        writeJsonResult(result, 'task_dispatch');
        return;
      }
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    } catch (error) {
      handleCliError(error, argv.json);
    }
  },
};

const cancelCommand: CommandModule<object, TaskCancelArgs> = {
  command: 'cancel <taskId>',
  describe: 'Cancel a task run via SPARQL UPDATE PATCH <podUrl>/.data/task/index.ttl',
  builder: (yargs) =>
    taskOptions<TaskCancelArgs>(yargs)
      .positional('taskId', {
        type: 'string',
        demandOption: true,
        description: 'Task resource identifier to cancel',
      })
      .option('reason', {
        type: 'string',
        demandOption: true,
        description: 'Cancellation reason',
      })
      .option('superseded-by', {
        type: 'string',
        description: 'Optional replacement task ID',
      }),
  handler: async (argv) => {
    try {
      const result = await executeTaskCancelCommand({
        taskId: argv.taskId,
        reason: argv.reason,
        supersededByTaskId: argv['superseded-by'],
      }, { url: argv.url, podUrl: argv['pod-url'] });
      if (argv.json) {
        writeJsonResult(result, 'task_cancel');
        return;
      }
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    } catch (error) {
      handleCliError(error, argv.json);
    }
  },
};

export const taskCommand: CommandModule<object, TaskBaseArgs> = {
  command: 'task',
  describe: 'Task orchestration commands targeting standard Solid Pod Task RDF resources',
  builder: (yargs) =>
    (yargs
      .command(dispatchCommand)
      .command(cancelCommand)
      .demandCommand(1, 'Please specify a task subcommand') as unknown as Argv<TaskBaseArgs>),
  handler: () => {},
};
