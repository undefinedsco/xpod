import { createHash } from 'node:crypto';
import {
  LiveDoc,
  type ConversationId,
  type SubmissionRecord,
  type TaskId,
  type Tx,
} from '@earendil-works/pi-durable';
import { assertCanonicalRunId } from './RunProjectionIdentity';
import type { LocalRunApprovalCandidate } from './LocalRunDispatchStore';

const MAX_LABEL_LENGTH = 256;

/**
 * Program-owned Run candidates for one authenticated owner, Pod and device.
 */
export interface LocalPiApprovalBindingSource {
  /**
   * Return the candidates for one native Pi conversation. The callback is
   * invoked inside the approval tool's durable commit, so it must be stable and
   * must never initiate a model or network request.
   */
  listCandidates(
    conversationId: number,
  ): readonly LocalRunApprovalCandidate[] | Promise<readonly LocalRunApprovalCandidate[]>;
}

/** The runtime-owned identity selected for one model-issued approval call. */
export interface LocalPiApprovalBinding {
  readonly runId: string;
  readonly requestId: string;
  /** Exact accepted local Run execution attempt; never chosen by the model. */
  readonly attemptId: string;
  readonly conversationId: ConversationId;
  readonly submissionId: number;
  /** The actual Pi `pi.tool` task id, as a stable string. */
  readonly taskId: string;
  /** The actual Pi tool call id inside that task. */
  readonly callId: string;
  readonly approvalId: string;
}

export type LocalPiApprovalSelectionFailure =
  | { readonly status: 'absent' }
  | {
    readonly status: 'stale';
    readonly reason:
      | 'invalid_call_identity'
      | 'invalid_candidate'
      | 'no_active_run'
      | 'submission_not_found'
      | 'submission_mismatch'
      | 'submission_not_active'
      | 'missing_generation'
      | 'call_task_missing'
      | 'call_task_not_owned'
      | 'call_identity_mismatch';
  }
  | {
    readonly status: 'ambiguous';
    readonly reason: 'candidate_identity_conflict' | 'multiple_active_candidates';
  };

export type LocalPiApprovalSelection =
  | { readonly status: 'selected'; readonly binding: LocalPiApprovalBinding }
  | LocalPiApprovalSelectionFailure;

/**
 * Derive the approval id from the durable Run attempt and the actual Pi
 * submission/call/task identity. A retry after a crash or signal reuses the
 * same task and call, so the id stays stable across the park.
 */
export function deriveLocalPiApprovalId(input: {
  readonly runId: string;
  readonly attemptId: string;
  readonly submissionId: number;
  readonly conversationId: number;
  readonly taskId: string;
  readonly callId: string;
}): string {
  if (!isLabel(input.attemptId) || !isNativeId(input.submissionId) ||
      !isNativeId(input.conversationId) || !isLabel(input.taskId) || !isLabel(input.callId)) {
    throw new Error('Invalid local Pi approval identity');
  }
  // A canonical Run id may legitimately exceed the short-label bound.
  assertCanonicalRunId(input.runId);
  const digest = createHash('sha256').update(JSON.stringify([
    'xpod.local-pi.approval.v1',
    input.runId,
    input.attemptId,
    input.submissionId,
    input.conversationId,
    input.taskId,
    input.callId,
  ])).digest('hex');
  // Same bounded shape as the existing Pod approval key.
  return `approval_${digest.slice(0, 32)}`;
}

/** A fail-closed message for a selection that found no unique active Run. */
export function localPiApprovalSelectionMessage(selection: LocalPiApprovalSelectionFailure): string {
  if (selection.status === 'absent') {
    return 'No accepted local Run is bound to this Pi conversation';
  }
  if (selection.status === 'ambiguous') {
    return `Local Pi approval binding is ambiguous (${selection.reason})`;
  }
  return `Local Pi approval binding is stale (${selection.reason})`;
}

/**
 * Select the one accepted local Run that owns this exact Pi call.
 *
 * The SDK task records are the authority:
 *
 * - the candidate's native submission must be the exact submission for its
 *   `requestId` in this conversation;
 * - that submission must be one of the active generation's `pi.live.run.inputs`,
 *   so a completed, queued or replaced Run is stale;
 * - the calling `pi.tool` task must be owned by that generation, so a call from
 *   another generation in the same conversation cannot borrow its Run;
 * - its recorded call id must be the call the SDK supplied, so a task id or call
 *   id substitution is refused.
 *
 * A conversation id alone never selects a Run: two active inputs, or two
 * candidates with conflicting Run attempt identities, are ambiguous.
 */
export async function selectLocalPiApprovalBinding(
  tx: Tx,
  input: {
    readonly conversationId: number;
    readonly taskId: number;
    readonly callId: string;
    readonly candidates: readonly LocalRunApprovalCandidate[];
  },
): Promise<LocalPiApprovalSelection> {
  if (!isNativeId(input.conversationId) || !isNativeId(input.taskId) || !isLabel(input.callId)) {
    return { status: 'stale', reason: 'invalid_call_identity' };
  }

  const scoped = input.candidates.filter(candidate => candidate.conversationId === input.conversationId);
  if (scoped.length === 0) {
    return { status: 'absent' };
  }

  // One request id is one native submission, and one Run has one accepted
  // attempt. Conflicting candidate records are a corrupt/stale local source,
  // not something to break a tie on.
  const byRequest = new Map<string, LocalRunApprovalCandidate>();
  const byRun = new Map<string, LocalRunApprovalCandidate>();
  for (const candidate of scoped) {
    if (!validCandidate(candidate)) {
      return { status: 'stale', reason: 'invalid_candidate' };
    }
    const boundRun = byRun.get(candidate.runId);
    if (boundRun && (boundRun.attemptId !== candidate.attemptId || boundRun.requestId !== candidate.requestId)) {
      return { status: 'ambiguous', reason: 'candidate_identity_conflict' };
    }
    byRun.set(candidate.runId, candidate);
    const previous = byRequest.get(candidate.requestId);
    if (!previous) {
      byRequest.set(candidate.requestId, candidate);
      continue;
    }
    if (previous.runId !== candidate.runId || previous.attemptId !== candidate.attemptId ||
        (previous.submissionId !== undefined && candidate.submissionId !== undefined &&
          previous.submissionId !== candidate.submissionId)) {
      return { status: 'ambiguous', reason: 'candidate_identity_conflict' };
    }
    if (previous.submissionId === undefined && candidate.submissionId !== undefined) {
      byRequest.set(candidate.requestId, candidate);
    }
  }

  const conversationId = input.conversationId as ConversationId;
  const { run } = await tx.doc(LiveDoc, conversationId);
  if (!run) {
    return { status: 'stale', reason: 'no_active_run' };
  }

  const active: { candidate: LocalRunApprovalCandidate; record: SubmissionRecord }[] = [];
  let sawSubmission = false;
  for (const candidate of byRequest.values()) {
    const record = await tx.submissionByRequest(conversationId, candidate.requestId);
    if (!record) {
      continue;
    }
    sawSubmission = true;
    if (record.type !== 'input') {
      return { status: 'stale', reason: 'submission_mismatch' };
    }
    if (candidate.submissionId !== undefined && candidate.submissionId !== record.id) {
      return { status: 'stale', reason: 'submission_mismatch' };
    }
    if (record.status !== 'placed' || !run.inputs.includes(record.id)) {
      continue;
    }
    active.push({ candidate, record });
  }
  if (active.length === 0) {
    return { status: 'stale', reason: sawSubmission ? 'submission_not_active' : 'submission_not_found' };
  }
  if (active.length > 1) {
    // Includes two inputs coalesced into one generation and duplicate local
    // dispatches for the same Run; neither has one unambiguous Xpod attempt.
    return { status: 'ambiguous', reason: 'multiple_active_candidates' };
  }

  const selected = active[0]!;
  const generation = await tx.task(run.taskId);
  if (!generation || generation.conversationId !== conversationId) {
    return { status: 'stale', reason: 'missing_generation' };
  }
  const callTask = await tx.task(input.taskId as TaskId);
  if (!callTask || callTask.kind !== 'pi.tool' || callTask.conversationId !== conversationId) {
    return { status: 'stale', reason: 'call_task_missing' };
  }
  if (callTask.owner !== generation.id) {
    return { status: 'stale', reason: 'call_task_not_owned' };
  }
  const recordedCallId = readModelCallId(callTask.input);
  if (recordedCallId !== input.callId) {
    // The task's own input is the authority for the call it runs. Without a
    // model call id it is not the approval call this API is being asked for.
    return { status: 'stale', reason: 'call_identity_mismatch' };
  }

  return {
    status: 'selected',
    binding: {
      runId: selected.candidate.runId,
      requestId: selected.candidate.requestId,
      attemptId: selected.candidate.attemptId,
      conversationId,
      submissionId: selected.record.id,
      taskId: String(input.taskId),
      callId: input.callId,
      approvalId: deriveLocalPiApprovalId({
        runId: selected.candidate.runId,
        attemptId: selected.candidate.attemptId,
        submissionId: selected.record.id,
        conversationId: input.conversationId,
        taskId: String(input.taskId),
        callId: input.callId,
      }),
    },
  };
}

function validCandidate(candidate: LocalRunApprovalCandidate): boolean {
  if (!isLabel(candidate.requestId) || !isLabel(candidate.attemptId) ||
      !isNativeId(candidate.conversationId) ||
      (candidate.submissionId !== undefined && !isNativeId(candidate.submissionId))) {
    return false;
  }
  try {
    assertCanonicalRunId(candidate.runId);
  } catch {
    return false;
  }
  return true;
}

function readModelCallId(input: unknown): string | undefined {
  if (!input || typeof input !== 'object') {
    return undefined;
  }
  const record = input as { readonly kind?: unknown; readonly callId?: unknown };
  // Only a model-issued call has `kind: "model"` and a `callId`; a nested call
  // stores its identity under `call.id` and must not select a Run this way.
  if (record.kind !== 'model' || typeof record.callId !== 'string') {
    return undefined;
  }
  return record.callId;
}

function isLabel(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= MAX_LABEL_LENGTH &&
    value === value.trim();
}

function isNativeId(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}
