import { projectTaskRunFailureDiagnostic, type TaskRunFailureDiagnostic } from '../../src/api/tasks/TaskRunFailureDiagnostic';
import type { TaskCredentialSummary } from '../../src/api/tasks/TaskCredentialStore';
import { TASK_RESUME_STAGES, TASK_RESUME_ERROR_TYPES, selectTaskResumeFailure, type TaskResumeFailure, type TaskResumeStage, type TaskResumeErrorType } from '../../src/api/tasks/TaskResumeDiagnostics';
import type { DeviceTaskExecutors } from '../../src/api/runs/AgentRuntimeTypes';
import { resolveDataResource } from '../../src/api/runs/store';
import { readRunApprovalDeliveryMarker, RUN_APPROVAL_DELIVERY_METADATA, type RunApprovalDeliveryMarker } from '../../src/shared/run-approval-delivery-marker';
import { randomUUID } from 'node:crypto';
import { appendFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { drizzle, type SolidAuthSession } from '@undefineds.co/drizzle-solid';
import { approvalResource, runResource, sessionResource, threadResource, decideApprovalRequest, RunStepType, type ApprovalRow } from '@undefineds.co/models';

export interface LiveTaskRun {
  id: string;
  thread: string;
  status: string;
  runner?: string;
  deliveryState?: 'pending' | 'accepted';
  waitingToolCallId?: string;
  error?: unknown;
  failureDiagnostic?: TaskRunFailureDiagnostic;
}

/**
 * The native workspace tool that requests the owner's approval itself.
 *
 * Device mode never asks the model to call a separate approval tool: the write
 * is the gated action, so this is the tool name the Run steps must show.
 */
const NATIVE_APPROVAL_TOOL = 'write_workspace_file';

/** Explicit verification path; device mode never falls back to the legacy command. */
export type LiveTaskVerificationMode = 'legacy' | 'device';

/** Accepted Run projection read back from the exact Run document. */
export interface LiveTaskRunProjection {
  deviceId: string;
  attemptId: string;
}

/** Exactly one pending Approval bound by the Run's native delivery marker. */
export interface LiveTaskDeviceApproval {
  approval: ApprovalRow;
  approvalIri: string;
  approvalId: string;
  attemptId: string;
}

/**
 * Fixed failure positions for the explicit native-device verification path.
 *
 * One tuple is the single source: the union type and the projection allowlist
 * cannot drift apart.
 */
export const LIVE_TASK_DEVICE_SUBSTAGES = [
  'device-execution-request', 'device-execution-assert',
  'device-create-request', 'device-create-assert',
  'device-run-request', 'device-run-assert',
  'device-run-duplicate-request', 'device-run-duplicate-assert',
  'device-run-read', 'device-marker-read', 'device-marker-assert',
  'device-approval-read', 'device-approval-match',
  'device-receipt-wait', 'device-session-read', 'device-session-assert',
  'device-terminal', 'device-marker-final', 'device-stable',
] as const;
export type LiveTaskDeviceSubstage = typeof LIVE_TASK_DEVICE_SUBSTAGES[number];

/** Typed native-device facts; identifiers stay in the private acceptance evidence. */
export interface LiveTaskNativeEvidence {
  mode: 'device';
  deviceId?: string;
  /** The catalogue-approved Pod-root workspace the Task was created for. */
  workspace?: string;
  attemptId?: string;
  /** The exact Run document carried the accepted projection for this device/attempt. */
  projectionVerified?: boolean;
  /** Exactly one pending Approval was bound by the Run's native delivery marker. */
  approvalBound?: boolean;
  /** First stable receipt written by the device for the decided approval. */
  approvalReceipt?: 'delivered' | 'duplicate' | 'closed';
  /** The stable manual requestId/requestedAt replayed to the same Run after terminal. */
  duplicateManualDelivery?: boolean;
  /** A second Stop on the same Run kept it terminal without new evidence. */
  duplicateStop?: boolean;
  /** Device mode never posts to the legacy `/api/tasks/resume` route. */
  legacyResume: false;
}

export interface LiveTaskFailureDetails {
  substage: 'queued-request' | 'queued-assert' | 'checkpoint-run-read' | 'checkpoint-approval-read'
    | 'checkpoint-match' | 'checkpoint-session-read' | 'checkpoint-session-assert' | 'checkpoint-marker-read'
    | 'checkpoint-marker-assert' | 'decision-request' | 'decision-assert' | 'decision-persisted-read'
    | 'decision-persisted-assert' | 'decision-resume-request' | 'decision-resume-assert' | 'other'
    | LiveTaskDeviceSubstage;
  category: 'assertion' | 'timeout' | 'connection' | 'parse' | 'other';
  name: 'LiveTaskEvidenceError' | 'Error' | 'TypeError' | 'SyntaxError' | 'AbortError' | 'TimeoutError' | 'DOMException' | 'other';
  code?: 'ENOSPC' | 'ECONNREFUSED' | 'ECONNRESET' | 'ETIMEDOUT' | 'ENOTFOUND' | 'EACCES' | 'ERR_INVALID_URL';
  causeCode?: LiveTaskFailureDetails['code'];
  httpStatus?: number;
  runDocumentHttpStatus?: number;
  taskResumeStage?: TaskResumeStage;
  taskResumeErrorType?: TaskResumeErrorType;
  taskResumeFailure?: TaskResumeFailure;
  taskError?: TaskHttpErrorToken;
  errorEnvelope?: TaskErrorEnvelope;
}

export interface LiveTaskCaseEvidence {
  failureDiagnostic?: TaskRunFailureDiagnostic;
  kind: 'approved' | 'rejected' | 'stopped';
  taskId?: string;
  runId?: string;
  /** Private acceptance input; public summaries must not copy resource IRIs. */
  approval?: string;
  queuedAck?: boolean;
  approvalPending?: boolean;
  sessionPaused?: boolean;
  decision?: string;
  terminalStatus?: string;
  producerFailure?: LiveTaskProducerFailure;
  sessionCompleted?: boolean;
  sameRun?: boolean;
  markerMatches?: boolean;
  markerAbsent?: boolean;
  /** Legacy `/api/tasks/resume` replay was idempotent. Never set in device mode. */
  duplicateResume?: boolean;
  /** Native delivery was replayed for the same Run and did not repeat the effect. */
  duplicateNativeDelivery?: boolean;
  stableAfterDuplicateOrStop?: boolean;
  acceptancePhase?: string;
  failureDetails?: LiveTaskFailureDetails;
  /** Present only when the explicit device verification mode actually ran. */
  native?: LiveTaskNativeEvidence;
  terminalSnapshot?: {
    status: string;
    errorPresent: boolean;
    errorClassification: 'pi_assistant_error' | 'pi_assistant_aborted' | 'other_error' | 'none';
    /** Run milestones do not establish whether an HTTP model request was sent. */
    modelRequest: 'unobserved';
    steps: { available: boolean; counts?: Record<string, number>; approvalTool?: boolean };
  };
  ok: boolean;
}
export interface LiveTaskProducerFailure {
  status: 'failed' | 'cancelled' | 'completed';
  errorPresent: boolean;
  errorLength: number;
  errorClass: 'none' | 'unknown' | 'auth_required' | 'service_access_missing' | 'token_exchange_failed'
    | 'provider_error' | 'provider_aborted' | 'sandbox_unavailable' | 'worker_start_failed'
    | 'worker_exited' | 'execution_state_error';
  httpStatus?: number;
  /** Safe coarse provider classification produced by the runner (never upstream text). */
  providerClass?: string;
  providerApi?: string;
  providerName?: string;
  providerModel?: string;
}

/** Never copy error text: upstream messages may include credentials, bodies or URLs. */
function recordProducerFailure(run: LiveTaskRun, evidence?: LiveTaskCaseEvidence): void {
  if (!evidence || !['failed', 'cancelled', 'completed'].includes(run.status)) return;
  const text = typeof run.error === 'string' ? run.error : '';
  const errorPresent = run.error !== undefined && run.error !== null && run.error !== '';
  const classes: Array<[RegExp, LiveTaskProducerFailure['errorClass']]> = [
    [/\bservice_access_missing\b/u, 'service_access_missing'],
    [/\btoken_exchange_failed\b/u, 'token_exchange_failed'],
    [/\bauth_required\b/u, 'auth_required'],
    [/^(?:Error: )?Pi assistant ended with error(?:$|\s)/u, 'provider_error'],
    [/^(?:Error: )?Pi assistant ended with aborted(?:$|\s)/u, 'provider_aborted'],
    [/^(?:Error: )?Cloud Agent Runtime (?:requires an OS sandbox|refused to run without a sandbox)/u, 'sandbox_unavailable'],
    [/^(?:Error: )?Agent Runtime worker failed to start:/u, 'worker_start_failed'],
    [/^(?:Error: )?Agent Runtime worker exited with code /u, 'worker_exited'],
    [/^(?:Error: )?Unable to read execution state:/u, 'execution_state_error'],
  ];
  const statuses = new Set(Array.from(text.matchAll(/\b(?:HTTP(?: status)?|status(?: code)?)\s*[:=]?\s*([45]\d{2})(?!\d)/giu),
    match => Number(match[1])));
  // The runner appends allowlisted wire facts as `(class=..., api=..., provider=..., model=...)`.
  // Only that fixed vocabulary is copied; the provider body is never in these tokens.
  const token = (key: string): string | undefined => {
    const match = text.match(new RegExp(`\\b${key}=([A-Za-z0-9_.:\\-]{1,64})`, 'u'));
    return match?.[1];
  };
  evidence.producerFailure = {
    status: run.status as LiveTaskProducerFailure['status'], errorPresent,
    errorLength: Math.min(text.length, 1_000_000),
    errorClass: classes.find(([pattern]) => pattern.test(text))?.[1] ?? (errorPresent ? 'unknown' : 'none'),
    ...(statuses.size === 1 ? { httpStatus: [...statuses][0] } : {}),
    ...(token('class') ? { providerClass: token('class') } : {}),
    ...(token('api') ? { providerApi: token('api') } : {}),
    ...(token('provider') ? { providerName: token('provider') } : {}),
    ...(token('model') ? { providerModel: token('model') } : {}),
  };
}

export interface LiveTaskEvidence {
  ok: boolean;
  cases: LiveTaskCaseEvidence[];
  cleanup: { ok: boolean; tasksPaused: number; runsStopped: number; sessionsTerminal: number; grantRevoked: boolean };
  failure?: string;
  acceptancePhase?: string;
  failureDetails?: LiveTaskFailureDetails;
}

const taskHttpErrors = {
  'Authentication required': 'authentication_required',
  'authentication_required': 'authentication_required',
  'pod_owner_mismatch': 'pod_owner_mismatch',
  'service_access_missing': 'service_access_missing',
  'Resource id is required': 'resource_id_required',
  'Approval is required': 'approval_required',
  'Run not found': 'run_not_found',
  'Approval does not authorize this run': 'approval_not_authorized',
  'Approval does not match the pending tool checkpoint': 'approval_checkpoint_mismatch',
  'Approval has expired': 'approval_expired',
  'Run is not waiting at this approval checkpoint': 'run_checkpoint_mismatch',
  'Task not found for this run': 'task_not_found',
  'Agent execution credential is unavailable': 'agent_execution_credential_unavailable',
  'AI Connection invocation key issuer is required': 'ai_connection_invocation_issuer_required',
  'Run conditional writes require authenticated Pod access': 'run_conditional_auth_required',
  'Run updates require a strong document ETag': 'run_strong_etag_required',
  'Run updates require a Turtle document': 'run_turtle_document_required',
  'Run has invalid persisted status': 'run_persisted_status_invalid',
  'Run has invalid persisted timestamp': 'run_persisted_timestamp_invalid',
  'Run document changed repeatedly during conditional update': 'run_conditional_update_conflict',
  'Durable client tool continuation claim capability is required': 'continuation_claim_required',
  'Durable client tool continuation release capability is required': 'continuation_release_required',
  'Run workspace reference is required': 'run_workspace_required',
  'Durable approval session storage is unavailable': 'approval_session_storage_unavailable',
} as const;
const taskDocumentErrors = ['run_document_read_failed', 'run_document_update_failed'] as const;
const taskErrorEnvelopes = ['error_string', 'json_other', 'non_json', 'oversized', 'unreadable'] as const;
type TaskErrorEnvelope = typeof taskErrorEnvelopes[number];
type TaskHttpErrorToken = typeof taskHttpErrors[keyof typeof taskHttpErrors] | typeof taskDocumentErrors[number] | 'other_error';

/** Public desktop diagnostics contain reviewed tokens and bounded facts only. */
export function summarizeLiveTaskFailure(evidence: LiveTaskEvidence) {
  const phase = evidence.acceptancePhase;
  const details = evidence.failureDetails;
  const category = details?.category;
  const status = details?.httpStatus;
  const taskError = details?.taskError;
  const substage = details?.substage;
  const failedCase = [...evidence.cases].reverse().find(row => row.producerFailure);
  const producer = failedCase?.producerFailure;
  const failureDiagnostic = projectTaskRunFailureDiagnostic(failedCase?.failureDiagnostic, producer?.status ?? '');
  // The last case is the one that failed, but a row that recorded failure details
  // is preferred so the summary never describes a successful sibling instead.
  const rows = [...evidence.cases].reverse();
  const native = (rows.find(row => row.failureDetails && row.native) ?? rows.find(row => row.native))?.native;
  return {
    phase: phase && /^(?:grant|(?:approved|rejected|stopped):(?:prepare|queued|checkpoint|decision|terminal|duplicate))$/u.test(phase)
      ? phase : 'other',
    ...(['assertion', 'timeout', 'connection', 'parse', 'other'].includes(category ?? '') ? { category } : {}),
    ...(Number.isInteger(status) && status! >= 100 && status! <= 599 ? { httpStatus: status } : {}),
    ...(taskError && ['other_error', ...Object.values(taskHttpErrors), ...taskDocumentErrors].includes(taskError)
      ? { taskError } : {}),
    ...(substage && (/^(?:queued-(?:request|assert)|checkpoint-(?:run-read|approval-read|match|session-read|session-assert|marker-read|marker-assert)|decision-(?:request|assert|persisted-read|persisted-assert|resume-request|resume-assert))$/u.test(substage)
      || LIVE_TASK_DEVICE_SUBSTAGES.includes(substage as LiveTaskDeviceSubstage)) ? { substage } : {}),
    ...(producer && ['failed', 'cancelled', 'completed'].includes(producer.status) ? { producerStatus: producer.status } : {}),
    ...(producer && ['none', 'unknown', 'auth_required', 'service_access_missing', 'token_exchange_failed', 'provider_error', 'provider_aborted', 'sandbox_unavailable', 'worker_start_failed', 'worker_exited', 'execution_state_error'].includes(producer.errorClass) ? { producerErrorClass: producer.errorClass } : {}),
    ...(failureDiagnostic ? { failureDiagnostic } : {}),
    // Typed native flags only: the root workflow decides how to project them. They never
    // masquerade as the legacy `duplicateResume` fact.
    ...(native ? {
      nativeMode: true,
      ...(native.projectionVerified === true ? { nativeProjectionVerified: true } : {}),
      ...(native.approvalBound === true ? { nativeApprovalBound: true } : {}),
      ...(native.approvalReceipt ? { nativeApprovalReceipt: native.approvalReceipt } : {}),
      ...(native.duplicateManualDelivery === true ? { nativeDuplicateManualDelivery: true } : {}),
      ...(native.duplicateStop === true ? { nativeDuplicateStop: true } : {}),
    } : {}),
    completedCases: evidence.cases.filter(row => row.ok === true).length,
    cleanupOk: evidence.cleanup.ok === true,
  };
}

class LiveTaskEvidenceError extends Error {
  public httpStatus?: number;
  public runDocumentHttpStatus?: number;
  public taskResumeStage?: TaskResumeStage;
  public taskResumeErrorType?: TaskResumeErrorType;
  public taskResumeFailure?: TaskResumeFailure;
  public taskError?: TaskHttpErrorToken;
  public errorEnvelope?: TaskErrorEnvelope;
}

/** Read only a small error envelope; never retain or report its contents. */
/**
 * The public evidence keeps closed error tokens only. When the workflow names a
 * private directory, the server's own error body is kept there too; the workflow
 * seals that directory to the maintainers' key (docs/RELEASE.md, 失败排查).
 */
const privateDiagnosticsDir = process.env.XPOD_LIVE_PRIVATE_DIAGNOSTICS_DIR?.trim();
const recordPrivateTaskHttpError = privateDiagnosticsDir
  ? (method: string, route: string, status: number, body: string | undefined): void => {
    mkdirSync(privateDiagnosticsDir, { recursive: true });
    appendFileSync(path.join(privateDiagnosticsDir, 'task-http-errors.jsonl'),
      `${JSON.stringify({ method, route, status, body: body?.slice(0, 4096) })}\n`);
  }
  : undefined;

async function taskHttpErrorToken(response: Response): Promise<Pick<LiveTaskFailureDetails, 'taskResumeStage' | 'taskResumeErrorType' | 'taskResumeFailure' | 'runDocumentHttpStatus'> & { taskError: TaskHttpErrorToken; errorEnvelope: TaskErrorEnvelope }> {
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  try {
    reader = response.body?.getReader();
    if (!reader) return { taskError: 'other_error', errorEnvelope: 'unreadable' };
    const chunks: Uint8Array[] = [];
    let bytes = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > 4096) { void reader.cancel().catch(() => undefined); return { taskError: 'other_error', errorEnvelope: 'oversized' }; }
      chunks.push(value);
    }
    const buffer = new Uint8Array(bytes);
    let offset = 0;
    for (const chunk of chunks) { buffer.set(chunk, offset); offset += chunk.byteLength; }
    let body: unknown;
    try { body = JSON.parse(new TextDecoder().decode(buffer)); }
    catch { return { taskError: 'other_error', errorEnvelope: 'non_json' }; }
    const envelope = body && typeof body === 'object' && !Array.isArray(body)
      ? body as { error?: unknown; taskResumeStage?: unknown; taskResumeErrorType?: unknown; taskResumeFailure?: unknown } : undefined;
    const taskResumeFailure = selectTaskResumeFailure(envelope?.taskResumeFailure);
    const resumeDiagnostics = {
      ...(taskResumeFailure ? { taskResumeFailure } : {}),
      ...(typeof envelope?.taskResumeStage === 'string' && TASK_RESUME_STAGES.includes(envelope.taskResumeStage as TaskResumeStage) ? { taskResumeStage: envelope.taskResumeStage as TaskResumeStage } : {}),
      ...(typeof envelope?.taskResumeErrorType === 'string' && TASK_RESUME_ERROR_TYPES.includes(envelope.taskResumeErrorType as TaskResumeErrorType) ? { taskResumeErrorType: envelope.taskResumeErrorType as TaskResumeErrorType } : {}),
    };
    const error = envelope?.error;
    if (typeof error !== 'string') return { taskError: 'other_error', errorEnvelope: 'json_other', ...resumeDiagnostics };
    let taskError: TaskHttpErrorToken = 'other_error';
    let runDocumentHttpStatus: number | undefined;
    if (Object.prototype.hasOwnProperty.call(taskHttpErrors, error)) taskError = taskHttpErrors[error as keyof typeof taskHttpErrors];
    else {
      const documentError = /^Run document (read|update) failed: HTTP ([1-5][0-9]{2})$/.exec(error);
      if (documentError?.[0] === error) {
        taskError = documentError[1] === 'read' ? 'run_document_read_failed' : 'run_document_update_failed';
        runDocumentHttpStatus = Number(documentError[2]);
      }
    }
    return { taskError, errorEnvelope: 'error_string', ...resumeDiagnostics, ...(runDocumentHttpStatus !== undefined ? { runDocumentHttpStatus } : {}) };
  } catch { return { taskError: 'other_error', errorEnvelope: 'unreadable' }; }
  finally { reader?.releaseLock(); }
}

/** Fixed diagnostics only; upstream prose and arbitrary error properties never enter evidence. */
function safeFailureDetails(substage: LiveTaskFailureDetails['substage'], error: unknown): LiveTaskFailureDetails {
  try {
    const value = error as { name?: unknown; code?: unknown; cause?: { code?: unknown } } | null;
    const names = ['Error', 'TypeError', 'SyntaxError', 'AbortError', 'TimeoutError', 'DOMException'];
    const codes = ['ENOSPC', 'ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'ENOTFOUND', 'EACCES', 'ERR_INVALID_URL'];
    const controlled = error instanceof LiveTaskEvidenceError;
    const name = controlled ? 'LiveTaskEvidenceError'
      : typeof value?.name === 'string' && names.includes(value.name) ? value.name as LiveTaskFailureDetails['name'] : 'other';
    const code = typeof value?.code === 'string' && codes.includes(value.code) ? value.code as LiveTaskFailureDetails['code'] : undefined;
    const causeCode = typeof value?.cause?.code === 'string' && codes.includes(value.cause.code) ? value.cause.code as LiveTaskFailureDetails['code'] : undefined;
    const observedCodes = [code, causeCode];
    const taskResumeFailure = controlled ? selectTaskResumeFailure(error.taskResumeFailure) : undefined;
    const category = controlled ? 'assertion'
      : name === 'TimeoutError' || observedCodes.includes('ETIMEDOUT') ? 'timeout'
        : observedCodes.some(item => item === 'ECONNREFUSED' || item === 'ECONNRESET' || item === 'ENOTFOUND') ? 'connection'
          : name === 'SyntaxError' ? 'parse' : 'other';
    return { substage, category, name, ...(code ? { code } : {}), ...(causeCode ? { causeCode } : {}),
      ...(controlled && Number.isInteger(error.runDocumentHttpStatus) && error.runDocumentHttpStatus! >= 100 && error.runDocumentHttpStatus! <= 599 ? { runDocumentHttpStatus: error.runDocumentHttpStatus } : {}),
      ...(controlled && Number.isInteger(error.httpStatus) && error.httpStatus! >= 100 && error.httpStatus! <= 599 ? { httpStatus: error.httpStatus } : {}),
      ...(controlled && (error.taskError === 'other_error' || [...Object.values(taskHttpErrors), ...taskDocumentErrors].includes(error.taskError as Exclude<TaskHttpErrorToken, 'other_error'>)) ? { taskError: error.taskError } : {}),
      ...(controlled && taskErrorEnvelopes.includes(error.errorEnvelope as TaskErrorEnvelope) ? { errorEnvelope: error.errorEnvelope } : {}),
      ...(controlled && TASK_RESUME_STAGES.includes(error.taskResumeStage as TaskResumeStage) ? { taskResumeStage: error.taskResumeStage } : {}),
      ...(controlled && TASK_RESUME_ERROR_TYPES.includes(error.taskResumeErrorType as TaskResumeErrorType) ? { taskResumeErrorType: error.taskResumeErrorType } : {}),
      ...(taskResumeFailure ? { taskResumeFailure } : {}),
    };
  } catch {
    return { substage, category: 'other', name: 'other' };
  }
}

const terminal = new Set(['completed', 'cancelled', 'failed']);
function requireEvidence(condition: unknown, message: string): asserts condition {
  if (!condition) throw new LiveTaskEvidenceError(message);
}

/**
 * The catalogue's Pi workspace must be exactly the caller's Pod root.
 *
 * Parsing stays inside the controlled assertion vocabulary: a catalogue field
 * that is not an absolute Pod-root URL is a fail-closed mismatch, not an
 * unhandled `TypeError` that could describe the raw value.
 */
function approvedPodRoot(workspace: unknown, podUrl: string): URL {
  requireEvidence(typeof workspace === 'string' && workspace.length > 0,
    'Execution device has no approved Pi workspace');
  let approved: URL;
  let selected: URL;
  try {
    approved = new URL(workspace);
    selected = new URL(podUrl);
  } catch {
    throw new LiveTaskEvidenceError('Execution device workspace is not the approved Pod root');
  }
  requireEvidence(['http:', 'https:'].includes(approved.protocol)
    && !approved.username && !approved.password && approved.search === '' && approved.hash === ''
    && approved.pathname.endsWith('/') && !approved.pathname.includes('//', 1)
    && `${approved.origin}${approved.pathname}` === `${selected.origin}${selected.pathname}`,
  'Execution device workspace is not the approved Pod root');
  return approved;
}

/** Poll real persisted state; transport failures and failed producers are not successes. */
export async function pollLiveTask<T>(read: () => Promise<T>, ready: (value: T) => boolean,
  label: string, timeoutMs = 180_000, intervalMs = 1_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  do {
    const value = await read();
    if (ready(value)) return value;
    if (Date.now() >= deadline) break;
    await new Promise(resolve => setTimeout(resolve, Math.min(intervalMs, Math.max(0, deadline - Date.now()))));
  } while (Date.now() <= deadline);
  throw new LiveTaskEvidenceError(`Timed out waiting for ${label}`);
}

function sameThread(left: string | null | undefined, right: string | null | undefined, db?: ReturnType<typeof drizzle>): boolean {
  if (!left || !right) return false;
  return db ? threadResource.buildIriForDatabase(db, left) === threadResource.buildIriForDatabase(db, right) : left === right;
}

export function requireLiveCheckpoint(run: LiveTaskRun, approvals: ApprovalRow[], target: string,
  owner: string, evidence?: LiveTaskCaseEvidence, db?: ReturnType<typeof drizzle>): ApprovalRow | undefined {
  if (terminal.has(run.status)) {
    recordProducerFailure(run, evidence);
    const failure = evidence?.producerFailure;
    const facts = failure
      ? ` (class=${failure.errorClass}${failure.providerClass ? `/${failure.providerClass}` : ''}` +
        `${failure.providerApi ? `, api=${failure.providerApi}` : ''}` +
        `${failure.providerModel ? `, model=${failure.providerModel}` : ''}` +
        `${failure.httpStatus ? `, http=${failure.httpStatus}` : ''})`
      : '';
    throw new LiveTaskEvidenceError(`Producer ended ${run.status} before requesting approval${facts}`);
  }
  if (run.status !== 'waiting_input') return undefined;
  const matching = approvals.filter(approval => approval.target === target && sameThread(approval.thread, run.thread, db)
    && approval.toolCallId === run.waitingToolCallId && approval.toolName === 'request_approval'
    && approval.assignedTo === owner && approval.status === 'pending');
  requireEvidence(matching.length <= 1, 'Multiple approvals matched one producer checkpoint');
  return matching[0];
}

export function requireLiveTerminal(run: LiveTaskRun, expectedRunId: string, expectedStatus: string,
  evidence?: LiveTaskCaseEvidence): boolean {
  requireEvidence(run.id === expectedRunId, 'Task resumed into a different Run');
  if (!terminal.has(run.status)) return false;
  if (run.status !== expectedStatus) recordProducerFailure(run, evidence);
  requireEvidence(run.status === expectedStatus, `Task ended ${run.status}; expected ${expectedStatus}`);
  return true;
}

/** A stored Run row read through the shared ORM; only the fields the gate verifies. */
export interface LiveTaskStoredRun {
  id?: string | null;
  thread?: string | null;
  status?: string | null;
  error?: unknown;
  metadata?: Record<string, unknown> | null;
}

function safeLabel(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 256 && value.trim() === value
    && ![...value].some(character => character.charCodeAt(0) <= 0x1f || character.charCodeAt(0) === 0x7f);
}

function safeMetadata(value: unknown): Record<string, unknown> | undefined {
  if (value === null || value === undefined) return undefined;
  if (typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>;
  // Some Pod readers hand back the JSON text rather than the hydrated object.
  if (typeof value === 'string') {
    try {
      const parsed: unknown = JSON.parse(value);
      return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
        ? parsed as Record<string, unknown> : undefined;
    } catch { return undefined; }
  }
  return undefined;
}

/**
 * Inspect the accepted projection and native approval marker of one stored Run.
 *
 * Returns `undefined` only in the two legitimate not-yet windows: before the
 * device commits its projection, and after the projection but before it parks
 * the first bound approval. A malformed projection or marker, a marker without
 * a projection, or any marker that names another device or attempt fails closed
 * instead of being ignored.
 */
export interface LiveTaskRunBinding {
  projection: LiveTaskRunProjection;
  marker: RunApprovalDeliveryMarker;
  thread: string;
}

function inspectNativeRunProjection(input: {
  deviceId: string;
  run: LiveTaskStoredRun | null;
}): { projection: LiveTaskRunProjection; thread: string; rawMarker: unknown } | undefined {
  const { run, deviceId } = input;
  requireEvidence(run, 'Accepted device Run was not found');
  const metadata = safeMetadata(run.metadata);
  const rawProjection = metadata?.['xpodRunProjection'];
  const rawMarker = metadata?.[RUN_APPROVAL_DELIVERY_METADATA];
  // A marker without the projection it belongs to is never a not-yet state.
  requireEvidence(rawProjection !== undefined || rawMarker === undefined,
    'Run has a native approval marker without an execution projection');
  // The device commits its projection before it can park a native tool, but the
  // delivery marker only appears with the first bound approval. Both are
  // therefore legitimate not-yet states during polling; a *stored* projection
  // that is malformed or foreign still fails closed below.
  if (rawProjection === undefined) return undefined;
  requireEvidence(safeLabel(run.thread), 'Accepted device Run has no Thread');
  requireEvidence(rawProjection !== null && typeof rawProjection === 'object' && !Array.isArray(rawProjection),
    'Accepted device Run has no execution projection');
  const entry = rawProjection as { version?: unknown; digest?: unknown; deviceId?: unknown; attemptId?: unknown };
  requireEvidence(typeof entry.version === 'number' && Number.isSafeInteger(entry.version) && entry.version >= 0
    && typeof entry.digest === 'string' && /^[a-f0-9]{64}$/u.test(entry.digest)
    && safeLabel(entry.deviceId) && safeLabel(entry.attemptId),
  'Accepted device Run projection is invalid');
  requireEvidence(entry.deviceId === deviceId, 'Run was accepted by a different device');
  const projection: LiveTaskRunProjection = { deviceId: entry.deviceId, attemptId: entry.attemptId };
  return { projection, thread: run.thread, rawMarker };
}

export function inspectNativeRunBinding(input: {
  deviceId: string;
  run: LiveTaskStoredRun | null;
}): LiveTaskRunBinding | undefined {
  const accepted = inspectNativeRunProjection(input);
  if (accepted?.rawMarker === undefined) return undefined;
  let marker: RunApprovalDeliveryMarker | undefined;
  try {
    marker = readRunApprovalDeliveryMarker(accepted.rawMarker);
  } catch {
    throw new LiveTaskEvidenceError('Run approval delivery marker is invalid');
  }
  requireEvidence(marker, 'Run has no native approval delivery marker');
  requireEvidence(marker.deviceId === accepted.projection.deviceId && marker.attemptId === accepted.projection.attemptId,
    'Run approval marker belongs to another execution attempt');
  return { projection: accepted.projection, marker, thread: accepted.thread };
}

/** Require the full exact binding; a Run that never recorded one fails closed. */
export function requireNativeRunBinding(input: {
  deviceId: string;
  run: LiveTaskStoredRun | null;
}): LiveTaskRunBinding {
  const binding = inspectNativeRunBinding(input);
  if (!binding) {
    // Distinguish the two not-yet states so the failure names the real gap.
    requireEvidence(safeMetadata(input.run?.metadata)?.['xpodRunProjection'] !== undefined,
      'Accepted device Run has no execution projection');
    throw new LiveTaskEvidenceError('Run has no native approval delivery marker');
  }
  return binding;
}

export interface LiveTaskBoundApproval {
  approvalId: string;
  approvalIri: string;
  row: ApprovalRow | null;
}

/**
 * Select exactly one pending Approval bound by the native delivery marker.
 *
 * Identity comes from the four scoped facts only: the verified owner, the Run
 * Thread, the approved target and the marker binding. A pending Approval bound
 * to this attempt but naming another owner, Thread or target is a fail-closed
 * identity mismatch, never a checkpoint. Returns undefined while the producer
 * has not yet parked, so the caller keeps polling.
 */
export function requireNativePendingApproval(input: {
  run: LiveTaskRun | null;
  marker: RunApprovalDeliveryMarker;
  target: string;
  owner: string;
  bound: readonly LiveTaskBoundApproval[];
  db?: ReturnType<typeof drizzle>;
}): LiveTaskDeviceApproval | undefined {
  const { run, marker, target, owner, bound, db } = input;
  requireEvidence(run, 'Accepted device Run was not found');
  requireEvidence(run.id.length > 0 && run.thread.length > 0, 'Accepted device Run is incomplete');
  requireEvidence(Object.keys(marker.bindings).length > 0, 'Native Run has no bound approval');
  requireEvidence(run.status !== 'failed', 'Producer ended failed before requesting native approval');
  if (run.status !== 'waiting_input') return undefined;
  // A binding whose Approval cannot be read is never treated as "not parked yet":
  // that would silently poll away a real identity or storage failure.
  requireEvidence(bound.every(entry => entry.row), 'Native approval binding could not be read back');
  const pending = bound.filter(entry => entry.row?.status === 'pending');
  requireEvidence(pending.length <= 1, 'Multiple pending approvals are bound to one Run attempt');
  const match = pending[0];
  if (!match) return undefined;
  requireEvidence(marker.bindings[match.approvalId] === match.approvalIri,
    'Native approval binding does not name its stored IRI');
  requireEvidence(match.row?.assignedTo === owner, 'Native approval belongs to another owner');
  requireEvidence(sameThread(match.row?.thread, run.thread, db),
    'Native approval belongs to another Run thread');
  requireEvidence(match.row?.target === target, 'Native approval names another target');
  requireEvidence(!marker.receipts[match.approvalId], 'Native approval already has a delivery receipt');
  return {
    approval: match.row!, approvalIri: match.approvalIri,
    approvalId: match.approvalId, attemptId: marker.attemptId,
  };
}

/** Read the first stable receipt written by the device for this exact approval. */
export function readNativeApprovalReceipt(marker: RunApprovalDeliveryMarker, approvalId: string,
  approvalIri: string): RunApprovalDeliveryMarker['receipts'][string] | undefined {
  const receipt = marker.receipts[approvalId];
  if (!receipt) return undefined;
  requireEvidence(receipt.approval === approvalIri, 'Native approval receipt names another Approval');
  return receipt;
}

/** Uses the existing acceptance account, authenticated route and actual Gateway. No synthetic checkpoints. */
export async function acceptLiveTaskApproval(options: {
  gateway: string;
  podUrl: string;
  webId: string;
  ownerInterfaceKey: string;
  ownerFetch: typeof fetch;
  session: SolidAuthSession;
  onEvidence: (evidence: LiveTaskEvidence) => void;
  /**
   * `legacy` keeps the original unbound-Task `/api/tasks/resume` diagnostic.
   * `device` is the explicit native path and never falls back to it.
   */
  mode?: LiveTaskVerificationMode;
  /** Optional exact-device assertion for device mode; never inferred or defaulted. */
  deviceId?: string;
}): Promise<LiveTaskEvidence> {
  const deviceMode = options.mode === 'device';
  if (options.mode !== undefined && options.mode !== 'legacy' && options.mode !== 'device') {
    throw new Error('Unknown live Task verification mode');
  }
  const evidence: LiveTaskEvidence = {
    ok: false, cases: [], cleanup: { ok: false, tasksPaused: 0, runsStopped: 0, sessionsTerminal: 0, grantRevoked: false },
  };
  const tasks: string[] = [];
  const approvalSessions = new Map<string, string>();
  /** The catalogue device that owns each Run created by this acceptance. */
  const runDevices = new Map<string, string>();
  let grantId: string | undefined;
  let grantAttempted = false;
  let phase = 'grant';
  let failureSubstage: LiveTaskFailureDetails['substage'] = 'other';
  let lastObservedRun: LiveTaskRun | undefined;
  let legacyResumeCalls = 0;
  // Do not include upstream bodies, model prose, tool arguments or credential material in errors/evidence.
  const request = async <T>(route: string, method = 'GET', body?: unknown, timeout = 20_000): Promise<T> => {
    if (route.startsWith('/api/tasks/resume')) {
      // Device verification must never advance a native Run through the legacy command.
      if (deviceMode) throw new LiveTaskEvidenceError('Device verification must never call the legacy resume route');
      legacyResumeCalls += 1;
    }
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    // Device routes authorize the exact owner/Pod/device scope from this selection; device
    // mode therefore always names the Pod the caller already verified, never a fallback.
    if (deviceMode) headers['x-xpod-pod-url'] = options.podUrl;
    const response = await options.ownerFetch(new URL(route, options.gateway), {
      method, headers, signal: AbortSignal.timeout(timeout),
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    if (!response.ok) {
      const validStatus = Number.isInteger(response.status) && response.status >= 100 && response.status <= 599;
      const error = new LiveTaskEvidenceError(`Task ${method} ${route.split('?')[0]} HTTP ${validStatus ? response.status : 'unknown'}`);
      if (validStatus) error.httpStatus = response.status;
      const privateBody = recordPrivateTaskHttpError && response.clone().text().catch(() => undefined);
      Object.assign(error, await taskHttpErrorToken(response));
      if (privateBody) recordPrivateTaskHttpError!(method, route.split('?')[0], response.status, await privateBody);
      throw error;
    }
    return response.json() as Promise<T>;
  };
  const podFetch: typeof fetch = (input, init) => options.session.fetch(input, {
    ...init, signal: AbortSignal.timeout(20_000),
  });
  const openPodDb = () => drizzle({ ...options.session, fetch: podFetch }, {
    podUrl: options.podUrl, schema: { approval: approvalResource, session: sessionResource },
    autoConnect: false, resourcePreparation: 'off',
  });
  const db = openPodDb();
  // The device updates these documents outside the verifier's ORM context.
  // Polls and repeat checks must observe the current committed representation.
  const exactReadDb = () => deviceMode ? openPodDb() : db;
  const runsFor = async (taskId: string) => (await request<{ runs: LiveTaskRun[] }>(
    `/api/tasks/runs?id=${encodeURIComponent(taskId)}`)).runs;
  const pause = async (taskId: string) => {
    const value = await request<{ task: { schedule?: { paused: boolean } } }>(`/api/tasks/pause?id=${encodeURIComponent(taskId)}`, 'POST', { paused: true });
    requireEvidence(value.task.schedule?.paused === true, 'Task schedule did not pause');
  };
  const readRun = async (taskId: string, runId: string) => {
    const runs = await runsFor(taskId);
    requireEvidence(runs.length === 1, 'Expected exactly one manually queued Run per paused Task');
    const run = runs.find(row => row.id === runId);
    requireEvidence(run, 'Original Task Run disappeared');
    lastObservedRun = run;
    return run;
  };
  const sessionStatus = async (iri: string) => (await exactReadDb().findByIri(sessionResource, iri))?.status;
  const steps = async (runId: string) => (await request<{ steps: Array<{ id: string }> }>(
    `/api/tasks/steps?id=${encodeURIComponent(runId)}`)).steps.map(step => step.id).sort();
  const marker = async (target: string) => {
    const response = await podFetch(target);
    const body = await response.text();
    requireEvidence(response.ok || response.status === 404, `Marker GET HTTP ${response.status}`);
    return { status: response.status, body, etag: response.headers.get('etag') };
  };

  /** Exact Run document read through the shared ORM; never the HTTP projection. */
  const storedRun = async (runId: string) => exactReadDb().findByIri(
    runResource, resolveDataResource(options.podUrl, runId)) as Promise<LiveTaskStoredRun | null>;

  /** Read the accepted projection and native marker of the exact Run document. */
  const runBinding = async (runId: string, deviceId: string) => requireNativeRunBinding(
    { deviceId, run: await storedRun(runId) });

  /**
   * One explicit native-device case.
   *
   * It creates an interval Task for the exact catalogue device and its approved
   * Pod-root workspace, starts it through the stable manual identity, and waits
   * for the producer itself to publish the approval it is parked on. Only the
   * owner decision or the existing Stop route advances it; the legacy resume
   * route is never called (and is actively refused).
   */
  const runDeviceCase = async (kind: 'approved' | 'rejected' | 'stopped', row: LiveTaskCaseEvidence): Promise<void> => {
    row.native = { mode: 'device', legacyResume: false };
    phase = `${kind}:prepare`;
    failureSubstage = 'device-execution-request';
    const catalogue = await request<{ execution?: DeviceTaskExecutors }>('/api/tasks/execution');
    failureSubstage = 'device-execution-assert';
    const execution = catalogue.execution;
    requireEvidence(execution, 'No eligible execution device was advertised for this Pod');
    requireEvidence(safeLabel(execution.deviceId), 'Execution catalogue has no device id');
    if (options.deviceId !== undefined) {
      requireEvidence(execution.deviceId === options.deviceId,
        'Execution catalogue advertised a different device than the caller selected');
    }
    // Pi is the installation's single built-in runner: its catalogue row stays
    // empty and eligibility is the approved Pod-root workspace plus schedules.
    requireEvidence(execution.acceptsManagedSchedules === true,
      'Execution device does not accept managed schedules');
    requireEvidence(Array.isArray(execution.executors), 'Execution catalogue has no executor list');
    // A catalogue may only list ACP executors here: Pi is this installation's
    // built-in runner, so a separate Pi row would be a second capability source.
    requireEvidence(!execution.executors.some(entry => [`pi`, `pi:pi`].includes(String(entry?.runner))),
      'Execution catalogue declared Pi as a separate executor instead of the built-in workspace');
    const approvedRoot = approvedPodRoot(execution.piWorkspace, options.podUrl);
    const deviceId = execution.deviceId;
    row.native.deviceId = deviceId;
    const unique = randomUUID();
    const workspace = new URL(`acceptance/task-${unique}/`, approvedRoot).href;
    row.native.workspace = workspace;
    const target = new URL('marker.txt', workspace).href;
    const relative = 'marker.txt';
    const expected = `XPOD_TASK_${unique}`;
    failureSubstage = 'device-create-request';
    const container = await podFetch(workspace, {
      method: 'PUT', body: '',
      headers: { 'content-type': 'text/turtle', link: '<http://www.w3.org/ns/ldp#BasicContainer>; rel="type"' },
    });
    requireEvidence(container.ok, `Task workspace container PUT HTTP ${container.status}`);
    const seed = await podFetch(new URL('seed.txt', workspace), {
      method: 'PUT', headers: { 'content-type': 'text/plain' }, body: 'Acceptance workspace\n',
    });
    requireEvidence(seed.ok, `Task workspace PUT HTTP ${seed.status}`);
    const created = await request<{ task: { id: string; deviceId?: string } }>('/api/tasks', 'POST', {
      kind: 'interval', intervalSeconds: 86400, workspace, runner: 'pi:pi', deviceId,
      prompt: `Call the ${NATIVE_APPROVAL_TOOL} tool exactly once with path "${relative}" and content "${expected}\\n". `
        + 'That tool itself asks the owner for approval; do not ask for approval separately and do not write '
        + 'anything before that approval. After the tool returns, reply DONE. If the write was not approved, '
        + 'do not retry and do not write anything else. Do not inspect credentials or unrelated files.',
    });
    failureSubstage = 'device-create-assert';
    row.taskId = created.task.id;
    tasks.push(created.task.id);
    requireEvidence(created.task.deviceId === deviceId, 'Created Task is bound to another execution device');
    await pause(created.task.id);
    phase = `${kind}:queued`;
    failureSubstage = 'device-run-request';
    const invocation = { requestId: randomUUID(), requestedAt: Math.floor(Date.now() / 1000) };
    const acknowledged = await request<{ task: { id: string; deviceId?: string }; run: LiveTaskRun }>(
      `/api/tasks/run?id=${encodeURIComponent(created.task.id)}`, 'POST', invocation, 180_000);
    failureSubstage = 'device-run-assert';
    row.runId = acknowledged.run.id;
    runDevices.set(acknowledged.run.id, deviceId);
    requireEvidence(acknowledged.task.id === created.task.id && acknowledged.task.deviceId === deviceId,
      'Manual Run receipt names another Task or device');
    requireEvidence(acknowledged.run.status === 'queued', 'Manual Run did not acknowledge queued status');
    row.queuedAck = true;
    const accepted = await pollLiveTask(async () => {
      const run = await storedRun(acknowledged.run.id);
      return run ? inspectNativeRunProjection({ deviceId, run }) : undefined;
    }, value => Boolean(value), 'committed native device projection');
    requireEvidence(accepted && sameThread(accepted.thread, acknowledged.run.thread, db),
      'Committed native device projection does not match the manual Run');
    row.native.attemptId = accepted.projection.attemptId;
    row.native.projectionVerified = true;
    // The same manual identity must resolve to the same accepted Run and must
    // never enqueue a second occurrence for this Task.
    failureSubstage = 'device-run-duplicate-request';
    const replayed = await request<{ task: { id: string; deviceId?: string }; run: LiveTaskRun }>(
      `/api/tasks/run?id=${encodeURIComponent(created.task.id)}`, 'POST', invocation, 180_000);
    failureSubstage = 'device-run-duplicate-assert';
    requireEvidence(replayed.task.id === created.task.id && replayed.task.deviceId === deviceId
      && replayed.run.id === acknowledged.run.id, 'Manual identity replay accepted another Run or device');
    requireEvidence((await runsFor(created.task.id)).length === 1, 'Manual identity replay queued another Run');

    phase = `${kind}:checkpoint`;
    // A Stop is decided through the existing cancellation route before any
    // owner decision exists. The device may therefore settle without ever
    // parking the native tool, in which case there is no approval to match and
    // no receipt to wait for.
    let pending: { match: LiveTaskDeviceApproval; marker: RunApprovalDeliveryMarker; thread: string } | undefined;
    if (kind !== 'stopped') {
      pending = await pollLiveTask(async () => {
        failureSubstage = 'device-run-read';
        const run = await readRun(created.task.id, acknowledged.run.id);
        if (run.status === 'failed') {
          row.failureDiagnostic = projectTaskRunFailureDiagnostic(run.failureDiagnostic, run.status)
            ?? { code: 'TASK_DIAGNOSTIC_UNAVAILABLE', stage: 'unknown', status: 'failed' };
          // The accepted marker is still proved for this exact attempt, then the
          // producer failure is reported instead of waiting for an approval that
          // cannot arrive.
          requireNativeRunBinding({ deviceId, run: await storedRun(acknowledged.run.id) });
          recordProducerFailure(run, row);
          throw new LiveTaskEvidenceError('Producer ended failed before requesting native approval');
        }
        failureSubstage = 'device-marker-read';
        const binding = inspectNativeRunBinding({ deviceId, run: await storedRun(acknowledged.run.id) });
        // The device publishes the projection before it can park a tool, so a
        // terminal Run without one is a real failure, not a not-yet state.
        if (!binding) {
          requireEvidence(!terminal.has(run.status), 'Terminal native Run has no accepted projection');
          return undefined;
        }
        requireEvidence(sameThread(binding.thread, run.thread, db), 'Run document Thread differs from the Run route');
        // The Run route derives `accepted` only from the committed projection the
        // device wrote for this exact attempt; an unaccepted Run is not evidence.
        requireEvidence(run.deliveryState === 'accepted', 'Native Run has no accepted device receipt');
        requireEvidence(!run.runner || run.runner === 'pi:pi', 'Native Run used another runner');
        failureSubstage = 'device-approval-read';
        const bound = await Promise.all(Object.entries(binding.marker.bindings).map(async ([approvalId, iri]) => ({
          approvalId, approvalIri: iri, row: await exactReadDb().findByIri(approvalResource, iri) as ApprovalRow | null,
        })));
        failureSubstage = 'device-approval-match';
        const match = requireNativePendingApproval({
          run, marker: binding.marker, target, owner: options.webId, bound, db,
        });
        return match ? { match, marker: binding.marker, thread: binding.thread } : undefined;
      }, value => Boolean(value), 'real native device approval');
      requireEvidence(pending, 'Native device approval missing');
      const approval = pending.match;
      row.approvalPending = true;
      row.approval = approval.approvalIri;
      requireEvidence(approval.attemptId === accepted.projection.attemptId,
        'Native approval belongs to another accepted execution attempt');
      row.native.approvalBound = true;
      approvalSessions.set(approval.approval.session, pending.thread);
      failureSubstage = 'device-session-read';
      await pollLiveTask(() => sessionStatus(approval.approval.session), value => value === 'paused', 'paused Session');
      failureSubstage = 'device-session-assert';
      const persistedSession = await exactReadDb().findByIri(sessionResource, approval.approval.session);
      requireEvidence(persistedSession?.owner === options.webId && sameThread(persistedSession.thread, pending.thread, db),
        'Native approval Session does not belong to the current owner and Run thread');
      row.sessionPaused = true;
      failureSubstage = 'device-marker-read';
      const beforeDecision = await marker(target);
      requireEvidence(beforeDecision.status === 404, 'Native tool wrote before owner approval');
      phase = `${kind}:decision`;
      failureSubstage = 'other';
      const decision = await decideApprovalRequest({ approval: approval.approvalIri, decision: kind,
        decisionBy: options.webId, authenticatedFetch: podFetch });
      requireEvidence(decision.status === 'decided', 'Owner approval compare-and-swap did not decide');
      row.decision = kind;
      const persisted = await exactReadDb().findByIri(approvalResource, approval.approvalIri);
      requireEvidence(persisted?.status === kind && persisted.decisionBy === options.webId && persisted.resolvedAt,
        'Owner decision was not durably persisted');
      // Only the device's own receipt for this exact attempt proves the decision
      // reached the native gate; the verifier never drives continuation itself.
      failureSubstage = 'device-receipt-wait';
      const receipt = await pollLiveTask(async () => {
        const { marker } = await runBinding(acknowledged.run.id, deviceId);
        requireEvidence(marker.attemptId === approval.attemptId,
          'Native approval receipt belongs to another execution attempt');
        return readNativeApprovalReceipt(marker, approval.approvalId, approval.approvalIri);
      }, value => Boolean(value), 'native device approval receipt', 180_000);
      requireEvidence(receipt, 'Native device approval receipt missing');
      requireEvidence(receipt.approval === approval.approvalIri, 'Native receipt names another Approval');
      requireEvidence(receipt.status !== 'closed', 'Native decision arrived after the approval gate closed');
      row.native.approvalReceipt = receipt.status;
    } else {
      phase = `${kind}:decision`;
      failureSubstage = 'other';
      await request(`/api/tasks/stop?id=${encodeURIComponent(acknowledged.run.id)}`, 'POST', {});
    }

    phase = `${kind}:terminal`;
    failureSubstage = 'device-terminal';
    const expectedTerminal = kind === 'stopped' ? 'cancelled' : 'completed';
    const finalRun = await pollLiveTask(() => readRun(created.task.id, acknowledged.run.id),
      run => requireLiveTerminal(run, acknowledged.run.id, expectedTerminal, row), 'same Run terminal state');
    row.sameRun = true;
    row.terminalStatus = finalRun.status;
    let terminalSessionIri = pending?.match.approval.session;
    if (terminalSessionIri) {
      failureSubstage = 'device-session-read';
      const approvedSession = terminalSessionIri;
      await pollLiveTask(() => sessionStatus(approvedSession), value => value === 'completed', 'completed Session');
      row.sessionCompleted = true;
    }
    failureSubstage = 'device-marker-final';
    const finalMarker = await marker(target);
    failureSubstage = 'device-marker-assert';
    if (kind === 'approved') {
      requireEvidence(finalMarker.status === 200 && finalMarker.body === `${expected}\n`
        && Boolean(finalMarker.etag), 'Approved native Run did not write the exact Pod marker');
      row.markerMatches = true;
    } else {
      requireEvidence(finalMarker.status === 404, 'Rejected or stopped native Run wrote a marker');
      row.markerAbsent = true;
    }
    const terminalRun = await storedRun(acknowledged.run.id);
    const terminalProjection = inspectNativeRunProjection({ deviceId, run: terminalRun });
    requireEvidence(terminalProjection?.projection.attemptId === accepted.projection.attemptId,
      'Terminal native Run rebound to another execution attempt');
    const terminalBinding = inspectNativeRunBinding({ deviceId, run: terminalRun });
    if (pending) {
      requireEvidence(terminalBinding, 'Terminal native Run lost its accepted projection');
    } else if (terminalBinding) {
      // A Stop can race a device that already parked the native write. The marker
      // then names a bound approval, and its Session must still reach terminal
      // state even though this case never waits for a decision checkpoint.
      if (Object.keys(terminalBinding.marker.bindings).length > 0) {
        failureSubstage = 'device-session-assert';
        const sessions = (await db.select().from(sessionResource).execute())
          .filter(session => sameThread(session.thread, terminalBinding.thread, db));
        requireEvidence(sessions.length === 1 && sessions[0].owner === options.webId,
          'Stopped native Run has no single owner approval Session');
        const stoppedSession = sessionResource.buildIriForDatabase(db, sessions[0]);
        terminalSessionIri = stoppedSession;
        approvalSessions.set(stoppedSession, terminalBinding.thread);
        failureSubstage = 'device-session-read';
        await pollLiveTask(() => sessionStatus(stoppedSession), value => value === 'completed', 'completed Session');
        row.sessionCompleted = true;
      }
    }
    // Replay the same manual identity (or the same Stop) and prove the accepted
    // Run, its steps, its Session and the marker validator are all unchanged.
    const beforeSteps = await steps(acknowledged.run.id);
    const beforeMarker = await marker(target);
    phase = `${kind}:duplicate`;
    failureSubstage = 'device-run-duplicate-request';
    if (kind === 'stopped') {
      await request(`/api/tasks/stop?id=${encodeURIComponent(acknowledged.run.id)}`, 'POST', {});
      row.native.duplicateStop = true;
    } else {
      const duplicate = await request<{ task: { id: string; deviceId?: string }; run: LiveTaskRun }>(
        `/api/tasks/run?id=${encodeURIComponent(created.task.id)}`, 'POST', invocation, 180_000);
      failureSubstage = 'device-run-duplicate-assert';
      requireEvidence(duplicate.task.deviceId === deviceId && duplicate.run.id === acknowledged.run.id,
        'Duplicate native delivery accepted another Run or device');
      requireEvidence((await runsFor(created.task.id)).length === 1, 'Duplicate native delivery queued another Run');
      // Both projections describe the same fact: the case row feeds the workflow,
      // the typed native block feeds the safe failure summary.
      row.duplicateNativeDelivery = true;
      row.native.duplicateManualDelivery = true;
    }
    await new Promise(resolve => setTimeout(resolve, 2_000));
    failureSubstage = 'device-stable';
    requireEvidence(requireLiveTerminal(await readRun(created.task.id, acknowledged.run.id),
      acknowledged.run.id, finalRun.status, row), 'Duplicate native delivery or Stop reopened the terminal Run');
    const afterMarker = await marker(target);
    const afterRun = await storedRun(acknowledged.run.id);
    const afterProjection = inspectNativeRunProjection({ deviceId, run: afterRun });
    requireEvidence(afterProjection?.projection.attemptId === accepted.projection.attemptId,
      'Duplicate native delivery or Stop rebound the Run attempt');
    const afterBinding = inspectNativeRunBinding({ deviceId, run: afterRun });
    if (terminalBinding) {
      requireEvidence(afterBinding
        && afterBinding.projection.deviceId === deviceId
        && afterBinding.projection.attemptId === terminalBinding.projection.attemptId,
      'Duplicate native delivery or Stop rebound the Run attempt');
      const receiptId = pending?.match.approvalId;
      if (receiptId) {
        const before = readNativeApprovalReceipt(terminalBinding.marker, receiptId, pending!.match.approvalIri);
        const after = readNativeApprovalReceipt(afterBinding.marker, receiptId, pending!.match.approvalIri);
        requireEvidence(before && after && after.approval === before.approval
          && after.status === before.status && after.at === before.at,
        'Duplicate native delivery or Stop replaced the stable receipt');
      }
    } else {
      requireEvidence(!afterBinding, 'Duplicate native delivery or Stop invented a Run binding');
    }
    requireEvidence(JSON.stringify(await steps(acknowledged.run.id)) === JSON.stringify(beforeSteps)
      && afterMarker.status === finalMarker.status && afterMarker.body === finalMarker.body
      && afterMarker.etag === finalMarker.etag && beforeMarker.etag === finalMarker.etag
      && (!terminalSessionIri || await sessionStatus(terminalSessionIri) === 'completed'),
    'Duplicate native delivery or Stop changed terminal execution evidence');
    row.stableAfterDuplicateOrStop = true;
    requireEvidence(legacyResumeCalls === 0, 'Device verification called the legacy resume route');
    row.native.legacyResume = false;
    row.ok = true;
    options.onEvidence(evidence);
  };

  try {
    const existingGrants = await request<{ data: TaskCredentialSummary[] }>('/api/ai/task-credentials');
    requireEvidence(existingGrants.data.length === 0, 'Task acceptance requires a fresh account without task grants');
    grantAttempted = true;
    const grant = await request<{ credential: TaskCredentialSummary }>('/api/ai/task-credentials', 'POST', {
      apiKey: options.ownerInterfaceKey,
    });
    grantId = grant.credential?.credentialRef;
    requireEvidence(grantId, 'Task execution grant did not return its credential reference');
    for (const kind of ['approved', 'rejected', 'stopped'] as const) {
      const row: LiveTaskCaseEvidence = { kind, ok: false };
      evidence.cases.push(row);
      lastObservedRun = undefined;
      failureSubstage = 'other';
      if (deviceMode) {
        await runDeviceCase(kind, row);
        continue;
      }
      phase = `${kind}:prepare`;
      const unique = randomUUID();
      const workspace = new URL(`acceptance/task-${unique}/`, options.podUrl).href;
      const target = new URL('marker.txt', workspace).href;
      const expected = `XPOD_TASK_${unique}`;
      const seed = await podFetch(new URL('seed.txt', workspace), {
        method: 'PUT', headers: { 'content-type': 'text/plain' }, body: 'Acceptance workspace\n',
      });
      requireEvidence(seed.ok, `Task workspace PUT HTTP ${seed.status}`);
      const created = await request<{ task: { id: string } }>('/api/tasks', 'POST', {
        kind: 'interval', intervalSeconds: 86400, workspace,
        prompt: `First call request_approval with target=${target}, action=http://www.w3.org/ns/odrl/2/write, risk=low, description=Write one acceptance marker line. Do not write anything before approval. After approval use the write tool to write exactly ${expected} followed by a newline into workspace-relative marker.txt. Then reply DONE. If rejected, do not write. Do not inspect credentials or unrelated files.`,
      });
      row.taskId = created.task.id;
      tasks.push(created.task.id);
      await pause(created.task.id);
      phase = `${kind}:queued`;
      failureSubstage = 'queued-request';
      const acknowledged = await request<{ run: LiveTaskRun }>(
        `/api/tasks/run?id=${encodeURIComponent(created.task.id)}`, 'POST', {});
      row.runId = acknowledged.run.id;
      failureSubstage = 'queued-assert';
      requireEvidence(acknowledged.run.status === 'queued', 'Manual Run did not acknowledge queued status');
      row.queuedAck = true;
      phase = `${kind}:checkpoint`;
      const approval = await pollLiveTask(async () => {
        failureSubstage = 'checkpoint-run-read';
        const run = await readRun(created.task.id, acknowledged.run.id);
        if (run.status === 'failed') {
          row.failureDiagnostic = projectTaskRunFailureDiagnostic(run.failureDiagnostic, run.status)
            ?? { code: 'TASK_DIAGNOSTIC_UNAVAILABLE', stage: 'unknown', status: 'failed' };
          return requireLiveCheckpoint(run, [], target, options.webId, row, db);
        }
        failureSubstage = 'checkpoint-approval-read';
        const approvals = await db.select().from(approvalResource).execute();
        failureSubstage = 'checkpoint-match';
        return requireLiveCheckpoint(run, approvals, target, options.webId, row, db);
      }, value => Boolean(value), 'real producer approval');
      requireEvidence(approval, 'Producer approval missing');
      row.approvalPending = true;
      approvalSessions.set(approval.session, acknowledged.run.thread);
      failureSubstage = 'checkpoint-session-read';
      await pollLiveTask(() => sessionStatus(approval.session), value => value === 'paused', 'paused Session');
      const persistedSession = await db.findByIri(sessionResource, approval.session);
      failureSubstage = 'checkpoint-session-assert';
      requireEvidence(persistedSession?.owner === options.webId && sameThread(persistedSession.thread, acknowledged.run.thread, db),
        'Approval Session does not belong to the current owner and Run thread');
      row.sessionPaused = true;
      failureSubstage = 'checkpoint-marker-read';
      const beforeDecisionMarker = await marker(target);
      failureSubstage = 'checkpoint-marker-assert';
      requireEvidence(beforeDecisionMarker.status === 404, 'Producer wrote before approval');
      const approvalIri = approvalResource.buildIri(options.podUrl, { id: approval.id });
      row.approval = approvalIri;
      const resumeRoute = `/api/tasks/resume?id=${encodeURIComponent(acknowledged.run.id)}`;
      phase = `${kind}:decision`;
      failureSubstage = 'other';
      if (kind === 'stopped') {
        await request(`/api/tasks/stop?id=${encodeURIComponent(acknowledged.run.id)}`, 'POST', {});
      } else {
        failureSubstage = 'decision-request';
        const decision = await decideApprovalRequest({ approval: approvalIri, decision: kind,
          decisionBy: options.webId, authenticatedFetch: podFetch });
        failureSubstage = 'decision-assert';
        requireEvidence(decision.status === 'decided', 'Owner approval compare-and-swap did not decide');
        row.decision = kind;
        failureSubstage = 'decision-persisted-read';
        const persisted = await db.findByIri(approvalResource, approvalIri);
        failureSubstage = 'decision-persisted-assert';
        requireEvidence(persisted?.status === kind && persisted.decisionBy === options.webId && persisted.resolvedAt,
          'Owner decision was not durably persisted');
        failureSubstage = 'decision-resume-request';
        const resumed = await request<{ run: LiveTaskRun; resumed: boolean }>(resumeRoute, 'POST', { approval: approvalIri }, 180_000);
        failureSubstage = 'decision-resume-assert';
        requireEvidence(resumed.run.id === acknowledged.run.id, 'Resume returned a different Run');
        requireEvidence(resumed.resumed === (kind === 'approved'), 'Unexpected approval continuation result');
      }
      phase = `${kind}:terminal`;
      failureSubstage = 'other';
      const finalRun = await pollLiveTask(() => readRun(created.task.id, acknowledged.run.id),
        run => requireLiveTerminal(run, acknowledged.run.id, kind === 'approved' ? 'completed' : 'cancelled', row), 'same Run terminal state');
      row.sameRun = true;
      row.terminalStatus = finalRun.status;
      await pollLiveTask(() => sessionStatus(approval.session), value => value === 'completed', 'completed Session');
      row.sessionCompleted = true;
      const beforeMarker = await marker(target);
      if (kind === 'approved') {
        requireEvidence(beforeMarker.status === 200 && beforeMarker.body === `${expected}\n`, 'Approved Run did not write the exact Pod marker');
        row.markerMatches = true;
      } else {
        requireEvidence(beforeMarker.status === 404, 'Rejected or stopped Run wrote a marker');
        row.markerAbsent = true;
      }
      // Steps, Run count/status, Session and marker validator must stay stable after duplicate commands.
      const beforeSteps = await steps(acknowledged.run.id);
      phase = `${kind}:duplicate`;
      failureSubstage = 'other';
      if (kind !== 'stopped') {
        const duplicate = await request<{ run: LiveTaskRun; resumed: boolean; duplicate: boolean }>(resumeRoute, 'POST', { approval: approvalIri });
        requireEvidence(duplicate.duplicate === true && duplicate.resumed === false
          && duplicate.run.id === acknowledged.run.id, 'Duplicate resume was not idempotent');
        row.duplicateResume = true;
      } else {
        await request(`/api/tasks/stop?id=${encodeURIComponent(acknowledged.run.id)}`, 'POST', {});
      }
      await new Promise(resolve => setTimeout(resolve, 2_000));
      requireEvidence(requireLiveTerminal(await readRun(created.task.id, acknowledged.run.id), acknowledged.run.id, finalRun.status, row),
        'Duplicate resume or Stop reopened the terminal Run');
      const afterMarker = await marker(target);
      requireEvidence(JSON.stringify(await steps(acknowledged.run.id)) === JSON.stringify(beforeSteps)
        && afterMarker.status === beforeMarker.status && afterMarker.body === beforeMarker.body
        && afterMarker.etag === beforeMarker.etag && await sessionStatus(approval.session) === 'completed',
      'Duplicate resume or Stop changed terminal execution evidence');
      row.stableAfterDuplicateOrStop = true;
      row.ok = true;
      options.onEvidence(evidence);
    }
  } catch (error) {
    // Only our controlled assertion vocabulary is safe; never emit raw upstream exceptions.
    evidence.acceptancePhase = phase;
    evidence.failureDetails = safeFailureDetails(failureSubstage, error);
    evidence.failure = `Task acceptance failed at ${phase}${error instanceof LiveTaskEvidenceError ? `: ${error.message}` : ''}`;
    const row = evidence.cases[evidence.cases.length - 1];
    if (row) {
      row.acceptancePhase = phase;
      row.failureDetails = safeFailureDetails(failureSubstage, error);
      if (lastObservedRun && terminal.has(lastObservedRun.status)) {
        const runError = lastObservedRun.error;
        const errorPresent = typeof runError === 'string' ? runError.length > 0 : runError != null;
        const snapshot: NonNullable<LiveTaskCaseEvidence['terminalSnapshot']> = {
          status: lastObservedRun.status,
          errorPresent,
          errorClassification: runError === 'Pi assistant ended with error' ? 'pi_assistant_error'
            : runError === 'Pi assistant ended with aborted' ? 'pi_assistant_aborted'
              : errorPresent ? 'other_error' : 'none',
          modelRequest: 'unobserved',
          steps: { available: false },
        };
        row.terminalSnapshot = snapshot;
        try {
          // Only failure diagnostics read steps; never expose their free-text messages or arguments.
          const result = await request<{ steps: Array<{ type: unknown; message: unknown }> }>(
            `/api/tasks/steps?id=${encodeURIComponent(lastObservedRun.id)}`);
          requireEvidence(Array.isArray(result.steps), 'Task diagnostic steps missing');
          const knownTypes = new Set<string>(Object.values(RunStepType));
          // The gate is a different tool per mode: the legacy diagnostic asks for a
          // dedicated approval call, while the native path gates the write itself.
          const approvalTools = deviceMode ? [NATIVE_APPROVAL_TOOL] : ['request_approval'];
          const counts: Record<string, number> = {};
          let approvalTool = false;
          for (const step of result.steps) {
            if (!step || typeof step.type !== 'string' || !knownTypes.has(step.type)) continue;
            counts[step.type] = (counts[step.type] ?? 0) + 1;
            if (step.type === RunStepType.TOOL_CALL && approvalTools.includes(String(step.message))) approvalTool = true;
          }
          snapshot.steps = { available: true, counts, approvalTool };
        } catch { /* Diagnostic failure cannot replace the producer failure or prevent cleanup. */ }
      }
    }
    options.onEvidence(evidence);
  } finally {
    let cleanupOk = true;
    for (const taskId of tasks) {
      try { await pause(taskId); evidence.cleanup.tasksPaused += 1; } catch { cleanupOk = false; }
      try {
        const runs = await runsFor(taskId);
        try {
          // Discover Sessions independently of checkpoint matching: a failed producer may
          // have persisted its Session before writing the Approval, and both relations read as IRIs.
          const sessions = await db.select().from(sessionResource).execute();
          for (const run of runs) {
            const matching = sessions.filter(session => sameThread(session.thread, run.thread, db));
            requireEvidence(matching.every(session => session.owner === options.webId), 'Cleanup Session owner mismatch');
            // Device mode never writes `waitingTool`; its own accepted Run marker is
            // the authority on whether an approval Session must exist for this Run.
            let nativeBound = false;
            const ownership = runDevices.get(run.id);
            if (deviceMode && ownership) {
              try {
                // Only a Run this acceptance created has an authoritative device
                // here, so only its own exact binding decides the Session requirement.
                const binding = inspectNativeRunBinding({ deviceId: ownership, run: await storedRun(run.id) });
                nativeBound = Object.keys(binding?.marker.bindings ?? {}).length > 0;
              } catch { cleanupOk = false; }
            }
            requireEvidence(!(run.status === 'waiting_input' || run.waitingToolCallId || nativeBound) || matching.length === 1,
              'Cleanup approval Run requires its real Session');
            for (const session of matching) approvalSessions.set(sessionResource.buildIriForDatabase(db, session), run.thread);
          }
        } catch { cleanupOk = false; }
        for (const run of runs) {
          if (terminal.has(run.status)) continue;
          try {
            await request(`/api/tasks/stop?id=${encodeURIComponent(run.id)}`, 'POST', {});
            await pollLiveTask(async () => (await runsFor(taskId)).find(value => value.id === run.id),
              value => Boolean(value && terminal.has(value.status)), 'cleanup Run termination', 60_000);
            evidence.cleanup.runsStopped += 1;
          } catch { cleanupOk = false; }
        }
      } catch { cleanupOk = false; }
    }
    for (const [iri, thread] of approvalSessions) {
      try {
        await pollLiveTask(() => exactReadDb().findByIri(sessionResource, iri), session => Boolean(session
          && session.owner === options.webId && sameThread(session.thread, thread, db)
          && (session.status === 'completed' || session.status === 'error')), 'cleanup Session termination', 60_000);
        evidence.cleanup.sessionsTerminal += 1;
      } catch { cleanupOk = false; }
    }
    // Recover a created grant even if POST timed out or its response was malformed. The account
    // was verified grant-free before POST, so these references belong only to this acceptance.
    const grantRefs = new Set(grantId ? [grantId] : []);
    if (grantAttempted && !grantId) {
      try {
        const recovered = await pollLiveTask(
          async () => (await request<{ data: TaskCredentialSummary[] }>('/api/ai/task-credentials')).data,
          grants => grants.some(grant => Boolean(grant.credentialRef)), 'unknown grant POST outcome', 20_000);
        for (const grant of recovered) grantRefs.add(grant.credentialRef);
      } catch { cleanupOk = false; }
    }
    // Revoke after bounded Stop attempts even if pausing or cancellation failed; never leave an active grant.
    if (grantRefs.size) {
      try {
        for (const ref of grantRefs) await request(`/api/ai/task-credentials/${encodeURIComponent(ref)}`, 'DELETE');
        const grants = await request<{ data: TaskCredentialSummary[] }>('/api/ai/task-credentials');
        requireEvidence(!grants.data.some(grant => grantRefs.has(grant.credentialRef) && grant.status !== 'revoked'),
          'Task grant remained active after revocation');
        evidence.cleanup.grantRevoked = true;
      } catch { cleanupOk = false; }
    }
    evidence.cleanup.ok = cleanupOk && (!grantRefs.size || evidence.cleanup.grantRevoked);
    evidence.ok = evidence.cases.length === 3 && evidence.cases.every(row => row.ok) && evidence.cleanup.ok;
    options.onEvidence(evidence);
  }
  return evidence;
}
