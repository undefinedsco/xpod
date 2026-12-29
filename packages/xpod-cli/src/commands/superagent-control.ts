import { setTimeout as sleep } from 'node:timers/promises';
import type { CommandModule } from 'yargs';
import {
  callPodResource,
  createCapabilityWorkerMessageTransport,
  createWorkerMessageCapability,
  parseLocalWorkerMessageRequest,
  resolveGatewayClient,
  SUPERVISOR_CONTROL_RELATIVE_PATH,
  SUPERVISOR_REVIEWER_RELATIVE_PATH,
  workerMessageCapabilityDigest,
  type LocalWorkerMessageRequest,
  type LocalWorkerMessageRoute,
  type ResolveGatewayClientOptions,
  type SupervisorControlResult,
  type SupervisorFence,
  type SupervisorPendingAction,
  type SupervisorWorkerMessageStatus,
} from '@undefineds.co/xpod-client';
import { CliCommandError, handleCliError, writeJsonResult } from '../lib/output';

/** First receipt poll delay for {@link askWorker}; doubles per attempt up to the ceiling. */
export const WORKER_RECEIPT_INITIAL_POLL_MS = 100;
/** Upper bound for a single receipt poll delay in {@link askWorker}. */
export const WORKER_RECEIPT_MAX_POLL_MS = 1_000;

/**
 * Bounded exponential backoff for Worker receipt polling.
 * `attempt` 0 -> 100ms, 1 -> 200ms, ... capped at {@link WORKER_RECEIPT_MAX_POLL_MS} (1000ms),
 * then clamped into `[0, remainingMs]` so a poll never outlives the caller's deadline.
 */
export function nextWorkerReceiptPollDelayMs(attempt: number, remainingMs: number): number {
  const delay = Math.min(
    WORKER_RECEIPT_MAX_POLL_MS,
    WORKER_RECEIPT_INITIAL_POLL_MS * (2 ** Math.max(0, Math.floor(attempt))),
  );
  return Math.max(0, Math.min(delay, remainingMs));
}

export type SuperAgentControlPayload =
  | { operation: 'status' | 'claim' | 'workers' | 'recovery' }
  | { operation: 'renew'; expectedGeneration: number }
  | { operation: 'recover-legacy'; previousInstanceId: string; expectedGeneration: number }
  | { operation: 'resume'; snapshotDigest: string; expectedGeneration: number }
  | { operation: 'handoff'; targetRunId: string; operationId: string }
  | { operation: 'grant-reviewer'; reviewerRunId: string; runId: string }
  | { operation: 'reviewer-discover' | 'reviewer-inspect' | 'worker-result'; runId: string }
  | { operation: 'reviewer-opinion'; runId: string; evidenceDigest: string;
      verdict: 'approved' | 'rejected' | 'change_requested'; summary: string }
  | { operation: 'worker-receipt'; runId: string; messageId: string; capabilityDigest: string }
  | { operation: 'admit-message' | 'reviewer-admit-message'; runId: string; messageId: string; text: string;
      capabilityDigest?: string };

export interface SuperAgentWorkerResultSnapshot {
  taskId: string;
  taskStatus: string;
  title?: string;
  latestRun?: {
    runId: string;
    status: string;
    outputSummary?: string;
    error?: string;
    startedAt?: number;
    completedAt?: number;
  };
  evidences: Array<{
    id: string;
    evidenceKind: string;
    summary?: string;
    source?: string;
    outcome?: string;
    createdAt?: string;
  }>;
  approvals: Array<{
    id: string;
    status: string;
    toolName?: string;
    target?: string;
    action?: string;
    risk?: string;
    decisionBy?: string;
    resolvedAt?: string;
  }>;
  deviceId: string;
  attemptId: string;
}

export type SuperAgentControlResponse =
  | (SupervisorControlResult & { instanceId?: string; evidenceIds?: string[]; runId?: string })
  | (SupervisorControlResult & {
      status: 'current';
      current: SupervisorFence;
      instanceId?: string;
      snapshotDigest: string;
      pendingActions?: SupervisorPendingAction[];
      children: Array<{ taskId: string; status: string; runId?: string; runStatus?: string }>;
    })
  | { delivery: LocalWorkerMessageRequest; route?: LocalWorkerMessageRoute; messageStatus?: SupervisorWorkerMessageStatus }
  | { runId: string; taskId: string; status: string; deviceId: string; attemptId: string }
  | SuperAgentWorkerResultSnapshot
  | { workers: { runId: string; taskId: string; status: string; deviceId: string; attemptId: string; agentId?: string }[] };

export async function executeSuperAgentControlCommand(
  payload: SuperAgentControlPayload,
  clientOptions: ResolveGatewayClientOptions = {},
): Promise<SuperAgentControlResponse> {
  try {
    if (payload.operation === 'renew' || payload.operation === 'recover-legacy' || payload.operation === 'resume') {
      requireExpectedGeneration(payload.expectedGeneration);
    }
    if (payload.operation === 'recover-legacy') requireOption(payload.previousInstanceId, 'previous-instance-id');
    if (payload.operation === 'resume') requireSnapshotDigest(payload.snapshotDigest);
    if (payload.operation === 'reviewer-inspect' || payload.operation === 'reviewer-opinion') {
      requireOption(payload.runId, 'run-id');
    }
    if (payload.operation === 'reviewer-opinion' && (
      typeof payload.evidenceDigest !== 'string' || payload.evidenceDigest.length !== 64
      || !/^[a-f0-9]{64}$/u.test(payload.evidenceDigest)
      || !['approved', 'rejected', 'change_requested'].includes(payload.verdict)
      || typeof payload.summary !== 'string' || !payload.summary.trim()
      || Buffer.byteLength(payload.summary, 'utf8') > 4096
    )) {
      throw new CliCommandError('invalid_reviewer_opinion',
        'Supply a 64-character lowercase hexadecimal evidence digest, a supported verdict, and a non-empty summary of at most 4096 bytes', 2);
    }
    const client = await resolveGatewayClient(clientOptions);
    const reviewer = payload.operation === 'reviewer-discover' || payload.operation === 'reviewer-admit-message'
      || payload.operation === 'reviewer-inspect' || payload.operation === 'reviewer-opinion';
    const body = reviewer ? { ...payload, operation: payload.operation.slice('reviewer-'.length) } : payload;
    const { data } = await callPodResource<SuperAgentControlResponse>(client, {
      method: 'POST',
      relativePath: reviewer ? SUPERVISOR_REVIEWER_RELATIVE_PATH : SUPERVISOR_CONTROL_RELATIVE_PATH,
      contentType: 'application/json',
      accept: 'application/json',
      body: JSON.stringify(body),
    });
    return data;
  } catch (error) {
    if (!(error instanceof CliCommandError)) {
      throw new CliCommandError('superagent_control_failed', 'SuperAgent control request failed', 1);
    }
    // Local validation/configuration errors are already safe to surface.
    const status = (error.data as { status?: unknown } | undefined)?.status;
    if (typeof status !== 'number') throw error;
    // HTTP failures may echo the Pod response body; retain only the code/status.
    throw new CliCommandError(error.code, 'SuperAgent control request failed', error.exitCode, { status });
  }
}

/** Admit once with the agent's scoped credential, then poll only that device's exact receipt. */
export async function askWorker(
  payload: Extract<SuperAgentControlPayload, { messageId: string; text: string }>,
  options: ResolveGatewayClientOptions & {
    waitMs?: number;
    capability?: string;
    /** Injected timer seam so receipt backoff can be asserted without real waiting. */
    sleepImpl?: (ms: number) => Promise<void>;
  } = {},
) {
  const {
    waitMs = 120_000,
    capability = createWorkerMessageCapability(),
    sleepImpl = (ms: number) => sleep(ms),
  } = options;
  const capabilityDigest = workerMessageCapabilityDigest(capability);
  if (!capabilityDigest || !Number.isSafeInteger(waitMs) || waitMs < 0 || waitMs > 600_000) {
    throw new CliCommandError('invalid_worker_message', 'Invalid Worker reply wait or capability', 2);
  }
  const admitted = await executeSuperAgentControlCommand({ ...payload, capabilityDigest }, options);
  if (!('delivery' in admitted) || !admitted.route) throw new Error('The Worker has no verified device route');
  const delivery = parseLocalWorkerMessageRequest(admitted.delivery);
  if (delivery.operation !== 'send' || delivery.runId !== payload.runId ||
      delivery.messageId !== payload.messageId || delivery.text !== payload.text) {
    throw new Error('Worker message admission does not match the requested message');
  }
  const transport = createCapabilityWorkerMessageTransport(admitted.route, capability, options.fetchImpl);
  let receipt = await transport(delivery, AbortSignal.timeout(20_000));
  const { text: _text, ...binding } = delivery;
  const deadline = Date.now() + waitMs;
  let pollAttempt = 0;
  while (receipt.status === 'queued' || receipt.status === 'received') {
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    await sleepImpl(nextWorkerReceiptPollDelayMs(pollAttempt++, remaining));
    if (Date.now() >= deadline) break;
    receipt = await transport({ ...binding, operation: 'receipt' }, AbortSignal.timeout(20_000));
  }
  const { runId, targetDeviceId, attemptId, messageId } = binding;
  return { runId, targetDeviceId, attemptId, messageId, receipt };
}

export async function readWorkerReply(
  input: { runId: string; messageId: string }, options: ResolveGatewayClientOptions = {},
) {
  const capability = createWorkerMessageCapability();
  const response = await executeSuperAgentControlCommand({
    operation: 'worker-receipt', ...input, capabilityDigest: workerMessageCapabilityDigest(capability)!,
  }, options);
  if (!('delivery' in response) || !response.route) throw new Error('The Worker has no verified device route');
  const delivery = parseLocalWorkerMessageRequest(response.delivery);
  if (delivery.operation !== 'receipt' || delivery.runId !== input.runId || delivery.messageId !== input.messageId) {
    throw new Error('Worker receipt authorization does not match the selected message');
  }
  const transport = createCapabilityWorkerMessageTransport(response.route, capability, options.fetchImpl);
  const receipt = await transport(delivery, AbortSignal.timeout(20_000));
  const { runId, targetDeviceId, attemptId, messageId } = delivery;
  return { runId, targetDeviceId, attemptId, messageId, recordedStatus: response.messageStatus, receipt };
}

function requireOption<T extends string>(value: T | undefined, name: string): T {
  if (typeof value === 'string' && value.trim()) return value;
  throw new CliCommandError('missing_option', `Supply --${name} for this operation`, 2);
}

function requireExpectedGeneration(value: number | undefined): number {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) return value;
  throw new CliCommandError('invalid_argument', 'Supply --expected-generation as a positive safe integer', 2);
}

function requireSnapshotDigest(value: string | undefined): string {
  if (typeof value === 'string' && value.length === 64 && /^[0-9a-f]{64}$/u.test(value)) return value;
  throw new CliCommandError('invalid_argument', 'Supply --snapshot-digest as exactly 64 lowercase hexadecimal characters', 2);
}

async function readMessageText(): Promise<string> {
  if (process.stdin.isTTY) {
    throw new CliCommandError('missing_message', 'Pipe the Worker message text to stdin', 2);
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    const bytes = Buffer.from(chunk);
    size += bytes.length;
    if (size > 4096) throw new CliCommandError('invalid_message', 'Worker message exceeds 4096 bytes', 2);
    chunks.push(bytes);
  }
  const text = Buffer.concat(chunks).toString('utf8');
  if (!text.trim()) throw new CliCommandError('missing_message', 'Supply Worker message text on stdin', 2);
  return text;
}

const operations = ['status', 'claim', 'renew', 'recover-legacy', 'recovery', 'resume', 'handoff', 'admit-message', 'grant-reviewer',
  'reviewer-discover', 'reviewer-inspect', 'reviewer-opinion', 'reviewer-admit-message', 'ask', 'reviewer-ask', 'worker-result', 'worker-receipt', 'workers'] as const;
interface ControlArgs {
  operation: typeof operations[number];
  'expected-generation'?: number;
  'previous-instance-id'?: string;
  'snapshot-digest'?: string;
  'target-run-id'?: string;
  'operation-id'?: string;
  'run-id'?: string;
  'reviewer-run-id'?: string;
  'evidence-digest'?: string;
  verdict?: 'approved' | 'rejected' | 'change_requested';
  summary?: string;
  'message-id'?: string;
  'wait-ms'?: number;
  'pod-url'?: string;
  url?: string;
  json: boolean;
}

export const superAgentControlCommand: CommandModule<object, ControlArgs> = {
  command: 'superagent <operation>',
  // Internal orchestration control plane used by runtimes/superagents; keep hidden from top-level user --help.
  describe: false,
  builder: (yargs) => yargs
    .positional('operation', { choices: operations, demandOption: true })
    .option('expected-generation', { type: 'number', description: 'Explicit current controller generation for renew, recover-legacy or resume' })
    .option('previous-instance-id', { type: 'string', description: 'Explicit previous controller instance for recover-legacy' })
    .option('snapshot-digest', { type: 'string', description: 'Exact recovery snapshot digest to acknowledge before resume' })
    .option('target-run-id', { type: 'string', description: 'Replacement SuperAgent Run for handoff' })
    .option('operation-id', { type: 'string', description: 'Stable handoff operation ID' })
    .option('run-id', { type: 'string', description: 'Exact target Worker Run' })
    .option('reviewer-run-id', { type: 'string', description: 'Exact reviewer Run to grant access' })
    .option('evidence-digest', { type: 'string', description: 'Exact 64-character lowercase hexadecimal digest returned by reviewer-inspect' })
    .option('verdict', { type: 'string', choices: ['approved', 'rejected', 'change_requested'] as const, description: 'Independent review verdict' })
    .option('summary', { type: 'string', description: 'Non-empty review summary, at most 4096 UTF-8 bytes' })
    .option('message-id', { type: 'string', description: 'Stable Worker message ID' })
    .option('wait-ms', { type: 'number', description: 'How long ask waits for the Worker reply in milliseconds' })
    .option('url', { type: 'string', description: 'Gateway endpoint' })
    .option('pod-url', { type: 'string', description: 'Exact orchestration Pod URL' })
    .option('json', { type: 'boolean', default: false }),
  async handler(args) {
    try {
      const { operation } = args;
      const options = { url: args.url, podUrl: args['pod-url'] };
      if (operation === 'ask' || operation === 'reviewer-ask') {
        const result = await askWorker({
          operation: operation === 'ask' ? 'admit-message' : 'reviewer-admit-message',
          runId: requireOption(args['run-id'], 'run-id'),
          messageId: requireOption(args['message-id'], 'message-id'),
          text: await readMessageText(),
        }, { ...options, waitMs: args['wait-ms'] });
        if (args.json) writeJsonResult(result, 'worker_reply');
        else process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
        return;
      }
      if (operation === 'worker-receipt') {
        const result = await readWorkerReply({
          runId: requireOption(args['run-id'], 'run-id'), messageId: requireOption(args['message-id'], 'message-id'),
        }, options);
        if (args.json) writeJsonResult(result, 'worker_reply');
        else process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
        return;
      }
      let payload: SuperAgentControlPayload;
      switch (operation) {
        case 'status':
        case 'claim':
        case 'workers':
        case 'recovery':
          payload = { operation };
          break;
        case 'renew':
          payload = { operation, expectedGeneration: requireExpectedGeneration(args['expected-generation']) };
          break;
        case 'recover-legacy':
          payload = {
            operation,
            previousInstanceId: requireOption(args['previous-instance-id'], 'previous-instance-id'),
            expectedGeneration: requireExpectedGeneration(args['expected-generation']),
          };
          break;
        case 'resume':
          payload = {
            operation,
            snapshotDigest: requireSnapshotDigest(args['snapshot-digest']),
            expectedGeneration: requireExpectedGeneration(args['expected-generation']),
          };
          break;
        case 'handoff':
          payload = {
            operation,
            targetRunId: requireOption(args['target-run-id'], 'target-run-id'),
            operationId: requireOption(args['operation-id'], 'operation-id'),
          };
          break;
        case 'grant-reviewer':
          payload = { operation, reviewerRunId: requireOption(args['reviewer-run-id'], 'reviewer-run-id'),
            runId: requireOption(args['run-id'], 'run-id') };
          break;
        case 'reviewer-opinion':
          payload = { operation, runId: requireOption(args['run-id'], 'run-id'),
            evidenceDigest: requireOption(args['evidence-digest'], 'evidence-digest'),
            verdict: requireOption(args.verdict, 'verdict'), summary: requireOption(args.summary, 'summary') };
          break;
        case 'reviewer-discover':
        case 'reviewer-inspect':
        case 'worker-result':
          payload = { operation, runId: requireOption(args['run-id'], 'run-id') };
          break;
        case 'admit-message':
        case 'reviewer-admit-message':
          payload = {
            operation,
            runId: requireOption(args['run-id'], 'run-id'),
            messageId: requireOption(args['message-id'], 'message-id'),
            text: await readMessageText(),
          };
          break;
      }
      const result = await executeSuperAgentControlCommand(payload, options);
      if (args.json) writeJsonResult(result, 'superagent_control');
      else process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    } catch (error) {
      handleCliError(error, args.json);
    }
  },
};
