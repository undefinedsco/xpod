import type { Argv, CommandModule } from 'yargs';
import {
  callGatewayApi,
  resolveGatewayClient,
  type ResolveGatewayClientOptions,
} from '../lib/agent-gateway';
import { handleCliError, writeJsonResult } from '../lib/output';

interface TaskBaseArgs {
  url?: string;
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
  'notify-on-finish'?: boolean;
  notify?: boolean;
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

export async function executeTaskDispatchCommand(
  input: TaskDispatchClientInput,
  clientOptions: ResolveGatewayClientOptions = {},
): Promise<Record<string, unknown>> {
  const client = await resolveGatewayClient(clientOptions);
  const payload: Record<string, unknown> = {
    instruction: input.instruction,
    ...(input.targetAgentId ? { targetAgentId: input.targetAgentId } : {}),
    ...(input.title ? { title: input.title } : {}),
    ...(input.ownedPaths?.length ? { ownedPaths: input.ownedPaths } : {}),
    ...(input.dependsOnTaskIds?.length ? { dependsOnTaskIds: input.dependsOnTaskIds } : {}),
    ...(input.supersedesTaskId ? { supersedesTaskId: input.supersedesTaskId } : {}),
    ...(input.contextRefs?.length ? { contextRefs: input.contextRefs } : {}),
    ...(input.workspace ? { workspace: input.workspace } : {}),
    ...(input.model ? { model: input.model } : {}),
    ...(input.runner ? { runner: input.runner } : {}),
    ...(input.notifyOnFinish !== undefined ? { notifyOnFinish: input.notifyOnFinish } : {}),
    ...(input.waitForCompletion !== undefined ? { waitForCompletion: input.waitForCompletion } : {}),
  };
  const { data } = await callGatewayApi<Record<string, unknown>>(client, {
    method: 'POST',
    path: '/api/tasks',
    body: payload,
  });
  return data;
}

export async function executeTaskCancelCommand(
  input: TaskCancelClientInput,
  clientOptions: ResolveGatewayClientOptions = {},
): Promise<Record<string, unknown>> {
  const client = await resolveGatewayClient(clientOptions);
  const encodedId = encodeURIComponent(input.taskId);
  const { data } = await callGatewayApi<Record<string, unknown>>(client, {
    method: 'POST',
    path: `/api/tasks/${encodedId}/cancel`,
    body: {
      reason: input.reason,
      ...(input.supersededByTaskId ? { supersededByTaskId: input.supersededByTaskId } : {}),
    },
  });
  return data;
}

const dispatchCommand: CommandModule<object, TaskDispatchArgs> = {
  command: 'dispatch',
  describe: 'Dispatch a worker task via POST /api/tasks',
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
      .option('notify-on-finish', {
        alias: 'notify',
        type: 'boolean',
        default: true,
        description: 'Wake caller on finish (use --no-notify-on-finish or --no-notify to disable)',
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
        notifyOnFinish: argv['notify-on-finish'] ?? argv.notify,
        ...(typeof argv['wait-for-completion'] === 'boolean'
          ? { waitForCompletion: argv['wait-for-completion'] }
          : {}),
      }, { url: argv.url });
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
  describe: 'Cancel a task run via POST /api/tasks/:taskId/cancel',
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
      }, { url: argv.url });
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
  describe: 'Task orchestration commands over the standard /api/tasks endpoints',
  builder: (yargs) =>
    (yargs
      .command(dispatchCommand)
      .command(cancelCommand)
      .demandCommand(1, 'Please specify a task subcommand') as unknown as Argv<TaskBaseArgs>),
  handler: () => {},
};
