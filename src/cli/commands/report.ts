import type { Argv, CommandModule } from 'yargs';
import {
  callGatewayApi,
  resolveGatewayClient,
  type ResolveGatewayClientOptions,
} from '../lib/agent-gateway';
import { handleCliError, writeJsonResult } from '../lib/output';

interface ReportBaseArgs {
  url?: string;
  json: boolean;
}

interface ReportSubmitArgs extends ReportBaseArgs {
  task: string;
  verdict: 'approved' | 'rejected' | 'change_requested';
  summary: string;
  run?: string;
  evidence?: string[];
  finding?: string[];
  'next-action'?: string;
}

export interface ReportSubmitClientInput {
  taskId: string;
  verdict: 'approved' | 'rejected' | 'change_requested';
  summary: string;
  runId?: string;
  evidenceIds?: string[];
  findings?: string[];
  nextAction?: string;
}

function reportOptions<T>(yargs: Argv): Argv<T> {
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

export async function executeReportSubmitCommand(
  input: ReportSubmitClientInput,
  clientOptions: ResolveGatewayClientOptions = {},
): Promise<Record<string, unknown>> {
  const client = await resolveGatewayClient(clientOptions);
  const { data } = await callGatewayApi<Record<string, unknown>>(client, {
    method: 'POST',
    path: '/api/reports',
    body: {
      taskId: input.taskId,
      verdict: input.verdict,
      summary: input.summary,
      ...(input.runId ? { runId: input.runId } : {}),
      ...(input.evidenceIds?.length ? { evidenceIds: input.evidenceIds } : {}),
      ...(input.findings?.length ? { findings: input.findings } : {}),
      ...(input.nextAction ? { nextAction: input.nextAction } : {}),
    },
  });
  return data;
}

const submitCommand: CommandModule<object, ReportSubmitArgs> = {
  command: 'submit',
  describe: 'Submit a structured review report via POST /api/reports',
  builder: (yargs) =>
    reportOptions<ReportSubmitArgs>(yargs)
      .option('task', {
        type: 'string',
        demandOption: true,
        description: 'Reviewed task ID',
      })
      .option('verdict', {
        type: 'string',
        choices: ['approved', 'rejected', 'change_requested'] as const,
        demandOption: true,
        description: 'Review verdict',
      })
      .option('summary', {
        type: 'string',
        demandOption: true,
        description: 'Concise review summary',
      })
      .option('run', {
        type: 'string',
        description: 'Optional reviewed run ID',
      })
      .option('evidence', {
        type: 'array',
        string: true,
        description: 'Supporting evidence ID (repeatable)',
      })
      .option('finding', {
        type: 'array',
        string: true,
        description: 'Review finding item (repeatable)',
      })
      .option('next-action', {
        type: 'string',
        description: 'Recommended next action',
      }),
  handler: async (argv) => {
    try {
      const result = await executeReportSubmitCommand({
        taskId: argv.task,
        verdict: argv.verdict,
        summary: argv.summary,
        runId: argv.run,
        evidenceIds: toStringList(argv.evidence),
        findings: toStringList(argv.finding),
        nextAction: argv['next-action'],
      }, { url: argv.url });
      if (argv.json) {
        writeJsonResult(result, 'report_submit');
        return;
      }
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    } catch (error) {
      handleCliError(error, argv.json);
    }
  },
};

export const reportCommand: CommandModule<object, ReportBaseArgs> = {
  command: 'report',
  describe: 'Review report commands over the standard /api/reports endpoint',
  builder: (yargs) =>
    (yargs
      .command(submitCommand)
      .demandCommand(1, 'Please specify a report subcommand') as unknown as Argv<ReportBaseArgs>),
  handler: () => {},
};
