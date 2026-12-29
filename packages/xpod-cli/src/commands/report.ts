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

interface ReportBaseArgs {
  url?: string;
  'pod-url'?: string;
  json: boolean;
}

interface ReportSubmitArgs extends ReportBaseArgs {
  task: string;
  verdict: 'approved' | 'rejected' | 'change_requested';
  summary: string;
  run?: string;
  'reviewer-run-id'?: string;
  evidence?: string[];
  finding?: string[];
  'next-action'?: string;
}

export interface ReportSubmitClientInput {
  taskId: string;
  verdict: 'approved' | 'rejected' | 'change_requested';
  summary: string;
  runId?: string;
  reviewerRunId?: string;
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

export function resolveDailyReportsRelativePath(now: Date = new Date()): string {
  const yyyy = String(now.getUTCFullYear());
  const mm = String(now.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(now.getUTCDate()).padStart(2, '0');
  return `.data/reports/${yyyy}/${mm}/${dd}/reports.ttl`;
}

function mapVerdictToOutcome(verdict: ReportSubmitClientInput['verdict']): string {
  return verdict === 'approved' ? 'accepted' : verdict;
}

export function buildReportSubmitSparqlUpdate(input: ReportSubmitClientInput): string {
  if (input.reviewerRunId !== undefined
    && (typeof input.reviewerRunId !== 'string' || !input.reviewerRunId.trim())) {
    throw new CliCommandError('invalid_reviewer_run', 'Supply a non-empty reviewer Run ID', 2);
  }
  const suffix = randomUUID().replace(/-/gu, '').slice(0, 12);
  const reportSubject = `<#report-${suffix}>`;
  const metaSubject = `<#report-${suffix}-meta>`;

  const reportPredicates: string[] = [
    'a udfs:Report',
    'udfs:reportKind "review"',
    'udfs:status "published"',
    `udfs:outcome ${formatSparqlLiteral(mapVerdictToOutcome(input.verdict))}`,
    `schema:about ${formatSparqlIriOrLiteral(input.taskId)}`,
    `udfs:task ${formatSparqlIriOrLiteral(input.taskId)}`,
    `dcterms:abstract ${formatSparqlLiteral(input.summary)}`,
  ];

  if (input.runId?.trim()) {
    reportPredicates.push(`udfs:run ${formatSparqlIriOrLiteral(input.runId.trim())}`);
  }
  for (const evidenceId of input.evidenceIds ?? []) {
    reportPredicates.push(`udfs:evidence ${formatSparqlIriOrLiteral(evidenceId)}`);
  }

  const metaPredicates: string[] = [
    `udfs:verdict ${formatSparqlLiteral(input.verdict)}`,
  ];
  if (input.reviewerRunId !== undefined) {
    metaPredicates.push(`udfs:reviewerRunId ${formatSparqlLiteral(input.reviewerRunId.trim())}`);
  }
  for (const finding of input.findings ?? []) {
    metaPredicates.push(`udfs:findings ${formatSparqlLiteral(finding)}`);
  }
  if (input.nextAction?.trim()) {
    metaPredicates.push(`udfs:nextAction ${formatSparqlLiteral(input.nextAction.trim())}`);
  }

  reportPredicates.push(`udfs:metadata ${metaSubject}`);

  return [
    'PREFIX dcterms: <http://purl.org/dc/terms/>',
    'PREFIX schema: <http://schema.org/>',
    'PREFIX udfs: <https://undefineds.co/ns#>',
    'INSERT DATA {',
    `  ${reportSubject} ${reportPredicates.join(' ;\n    ')} .`,
    `  ${metaSubject} ${metaPredicates.join(' ;\n    ')} .`,
    '}',
  ].join('\n');
}

export async function executeReportSubmitCommand(
  input: ReportSubmitClientInput,
  clientOptions: ResolveGatewayClientOptions = {},
): Promise<Record<string, unknown>> {
  const client = await resolveGatewayClient(clientOptions);
  const relativePath = resolveDailyReportsRelativePath();
  const sparqlUpdate = buildReportSubmitSparqlUpdate(input);
  const { data } = await callPodResource<Record<string, unknown>>(client, {
    method: 'PATCH',
    relativePath,
    contentType: 'application/sparql-update',
    accept: 'application/json',
    body: sparqlUpdate,
  });
  return data;
}

const submitCommand: CommandModule<object, ReportSubmitArgs> = {
  command: 'submit',
  describe: 'Submit a structured review report via SPARQL UPDATE PATCH <podUrl>/.data/reports/<yyyy>/<MM>/<dd>/reports.ttl',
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
      .option('reviewer-run-id', {
        type: 'string',
        description: 'Independent reviewer Run ID required by final review submission',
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
        reviewerRunId: argv['reviewer-run-id'],
        evidenceIds: toStringList(argv.evidence),
        findings: toStringList(argv.finding),
        nextAction: argv['next-action'],
      }, { url: argv.url, podUrl: argv['pod-url'] });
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
  describe: 'Review report commands targeting standard Solid Pod Report RDF resources',
  builder: (yargs) =>
    (yargs
      .command(submitCommand)
      .demandCommand(1, 'Please specify a report subcommand') as unknown as Argv<ReportBaseArgs>),
  handler: () => {},
};
