import { getLoggerFor } from 'global-logger-factory';
import { NATIVE_LOGIN_OWNER_REVIEW_MESSAGE } from './NativeLoginSession';
import { isAgentRuntimeFailureReason } from './AgentRuntimeTypes';
import type { AcpSessionHistoryReadResult } from './AcpSessionHistoryReplay';
import type { RunProjectionScope } from './RunProjectionOutbox';
import type { StoreContext } from '../chatkit/store';
import type { RunRecordData } from './store';

export const RESULT_TEXT_LIMIT = 4_000;
const HISTORY_TIMEOUT_MS = 60_000;
const logger = getLoggerFor('AgentWorkerReply');

/** Why the executor's last reply could not be written next to the outcome. */
export interface ReplyUnavailable {
  /** Safe to show the owner: no path, token, link or raw process output. */
  cause: string;
  /** A later read may still succeed, for example once the device has restored its scopes. */
  retryable: boolean;
}

export interface ExecutorReply {
  /** Paragraphs written after the outcome line. */
  body: string[];
  unavailable?: ReplyUnavailable;
}

export interface ExecutorReplySource {
  listRuns(options: { task: string; limit: number }, context: StoreContext): Promise<Pick<RunRecordData, 'id'>[]>;
}

export interface ExecutorHistorySource {
  readSessionHistory(runId: string, owner: Pick<RunProjectionScope, 'webId' | 'podIri'>, signal: AbortSignal): Promise<AcpSessionHistoryReadResult>;
}

const CLI_DEPRECATION_WARNING_BANNER_RE = /^Warning:\s+\[features\]\.[^\n]*(?:\n(?!\s*\n)[^\n]*)*\n*/gmu;

function stripCliWarningBanners(text: string): string {
  return text.replace(CLI_DEPRECATION_WARNING_BANNER_RE, '').trim();
}

/** The last non-blank thing the agent said, cut to what a Task note keeps. */
export function lastAgentText(items: AcpSessionHistoryReadResult['items']): string | undefined {
  for (let index = items.length - 1; index >= 0; index--) {
    const item = items[index];
    const text = item.kind === 'agent_text' ? stripCliWarningBanners(item.text.trim()) : '';
    if (text) return text.length > RESULT_TEXT_LIMIT ? `${text.slice(0, RESULT_TEXT_LIMIT)}…` : text;
  }
  return undefined;
}

/** Underlying reasons are fixed program text; anything that could carry a path or link is left out. */
function safeReason(reason: string | undefined): string | undefined {
  if (!reason || reason.length > 120 || /[\r\n\\~]|https?:|(^|\s)\//u.test(reason)) return undefined;
  return reason;
}

function describeHistory({ status, reason }: Pick<AcpSessionHistoryReadResult, 'status' | 'reason'>): ReplyUnavailable {
  const detail = safeReason(reason);
  const suffix = detail ? `: ${detail}` : '';
  if (status === 'unsupported') return { cause: `this executor does not provide conversation history${suffix}`, retryable: false };
  if (status === 'missing') return { cause: `the conversation history is missing${suffix}`, retryable: false };
  return { cause: `the conversation history is unavailable${suffix}`, retryable: true };
}

/** Reads the executor's last reply, or says why it cannot. It never throws: the outcome matters more than its description. */
export async function readExecutorReply(input: {
  store: ExecutorReplySource;
  devices: ExecutorHistorySource;
  executionId: string;
  scope: Pick<RunProjectionScope, 'webId' | 'podIri'>;
  context: StoreContext;
}): Promise<ExecutorReply> {
  const { store, devices, executionId, scope, context } = input;
  try {
    const [ run ] = await store.listRuns({ task: executionId, limit: 1 }, context);
    if (!run) return missing({ cause: 'no Run was found for this task', retryable: true });
    const history = await devices.readSessionHistory(run.id, scope, AbortSignal.timeout(HISTORY_TIMEOUT_MS));
    const reply = lastAgentText(history.items);
    const failure = history.failureReason === 'sign-in-owner-review-required'
      ? NATIVE_LOGIN_OWNER_REVIEW_MESSAGE
      : isAgentRuntimeFailureReason(history.failureReason) ? history.failureReason : undefined;
    const reasonLine = failure ? [ `Reason: ${failure}` ] : [];
    if (reply) return { body: [ ...reasonLine, reply ] };
    const unavailable = history.status === 'complete' || history.status === 'truncated'
      ? { cause: 'the executor sent no reply text', retryable: false }
      : describeHistory(history);
    return { body: [ ...reasonLine, replyUnavailable(unavailable) ], unavailable };
  } catch (error) {
    // Details stay on this machine; the Pod only gets the category.
    logger.warn(`Reading the executor reply of ${executionId} failed: ${error instanceof Error ? error.message : String(error)}`);
    return missing({ cause: 'the conversation history could not be read; see the worker log on this machine', retryable: true });
  }
}

export function replyUnavailable({ cause }: ReplyUnavailable): string {
  return `Reply unavailable: ${cause}`;
}

function missing(unavailable: ReplyUnavailable): ExecutorReply {
  return { body: [ replyUnavailable(unavailable) ], unavailable };
}
