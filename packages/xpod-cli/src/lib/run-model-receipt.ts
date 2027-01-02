import { createHash } from 'node:crypto';
import { CliCommandError } from './output';

type RecordValue = Record<string, unknown>;
const receiptFields = ['schemaVersion', 'requestedModel', 'reportedModel', 'nativeSessionId', 'confirmationMethod',
  'adapter', 'confirmedAt', 'lifecycle', 'runId', 'attemptId', 'webId', 'podIri', 'deviceId', 'workspace', 'executor', 'taskId'];
const snapshotFields = ['runId', 'status', 'startedAt', 'completedAt', 'updatedAt', 'modelReceipt', 'version'];
function record(value: unknown): value is RecordValue {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}
function label(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 2048 && value.trim() === value &&
    !/[\u0000-\u001f\u007f]/u.test(value);
}
function ownedResource(value: string, podIri: string): boolean {
  try {
    const url = new URL(value);
    return url.href === value && value.startsWith(podIri) && !url.username && !url.password;
  } catch { return false; }
}
function invalid(): never {
  throw new CliCommandError('model_receipt_invalid', 'Run model receipt is malformed or does not match its committed execution.', 1);
}

export interface ModelReceiptResult {
  runId: string;
  confirmation: 'unknown' | 'executor-confirmed';
  requestedModel: string | null;
  reportedModel: string | null;
  evidence: 'none' | 'executor-protocol';
  receipt?: RecordValue;
}

/** A digest checks the committed snapshot; it is not proof of provider computation. */
export function readRunModelReceipt(
  run: unknown, scope: { runId: string; webId: string; podIri: string }, expectedModel?: string,
): ModelReceiptResult {
  if (!record(run) || run.id !== scope.runId) invalid();
  const unknown: ModelReceiptResult = { runId: scope.runId, confirmation: 'unknown', requestedModel: null,
    reportedModel: null, evidence: 'none' };
  const marker = run.executionProjection;
  if (marker === undefined) return unknown;
  if (!record(marker) || !Number.isSafeInteger(marker.version) || (marker.version as number) < 0 ||
      typeof marker.digest !== 'string' || !/^[a-f0-9]{64}$/u.test(marker.digest) ||
      !label(marker.deviceId) || !label(marker.attemptId)) invalid();
  if (marker.snapshot === undefined) return unknown;
  if ((marker.version as number) < 1) invalid();
  const s = marker.snapshot;
  if (!record(s) || Object.keys(s).some(key => !snapshotFields.includes(key)) ||
      s.runId !== scope.runId || s.version !== marker.version || s.status !== run.status ||
      !Number.isFinite(s.updatedAt) || s.updatedAt !== run.updatedAt ||
      s.startedAt !== run.startedAt || s.completedAt !== run.completedAt ||
      (s.startedAt !== undefined && !Number.isFinite(s.startedAt)) ||
      (s.completedAt !== undefined && !Number.isFinite(s.completedAt))) invalid();
  const r = s.modelReceipt;
  if (!record(r) || Object.keys(r).some(key => !receiptFields.includes(key)) || r.schemaVersion !== 1 ||
      r.lifecycle !== 'turn-completed' || s.status !== 'completed' || !Number.isFinite(s.completedAt) ||
      !Number.isFinite(r.confirmedAt) || (r.confirmedAt as number) < 0 ||
      (r.confirmedAt as number) > (s.completedAt as number) ||
      (s.startedAt !== undefined && (r.confirmedAt as number) < (s.startedAt as number)) ||
      !['session-state', 'set-config-option'].includes(r.confirmationMethod as string) ||
      !['acp-exact-model', 'reviewed-codex-composite'].includes(r.adapter as string) ||
      !['requestedModel', 'reportedModel', 'nativeSessionId', 'runId', 'attemptId', 'webId', 'podIri',
        'deviceId', 'workspace', 'executor'].every(key => label(r[key])) ||
      (r.taskId !== undefined && !label(r.taskId))) invalid();
  const taskMatches = run.task === undefined
    ? r.taskId === undefined && run.taskIri === undefined
    : label(run.task) && label(run.taskIri) && r.taskId === run.taskIri && ownedResource(run.taskIri, scope.podIri);
  const requested = r.requestedModel as string;
  const reported = r.reportedModel as string;
  const compositeSuffix = reported.slice(requested.length);
  if ((r.adapter === 'reviewed-codex-composite' && r.executor !== 'codex') ||
      (r.adapter === 'acp-exact-model' ? reported !== requested
    : !reported.startsWith(requested) || !/^\[[^\[\]\s]+\]$/u.test(compositeSuffix)) ||
      r.runId !== scope.runId || r.webId !== scope.webId || r.podIri !== scope.podIri ||
      r.deviceId !== marker.deviceId || r.deviceId !== run.executionDeviceId ||
      r.attemptId !== marker.attemptId || r.attemptId !== run.executionAttemptId ||
      r.workspace !== run.workspace || !taskMatches || run.runner !== `acp:${r.executor}` ||
      run.externalRunId !== r.nativeSessionId || run.deliveryState !== 'accepted') invalid();
  // Rebuild both ordered records exactly as the producer validator does; JSON key order from transport is irrelevant.
  const receipt = Object.fromEntries(receiptFields.filter(key => r[key] !== undefined).map(key => [key, r[key]]));
  const snapshot = Object.fromEntries(snapshotFields.filter(key => s[key] !== undefined)
    .map(key => [key, key === 'modelReceipt' ? receipt : s[key]]));
  if (createHash('sha256').update(JSON.stringify(snapshot)).digest('hex') !== marker.digest) invalid();
  if (expectedModel !== undefined && expectedModel !== requested) {
    throw new CliCommandError('model_receipt_model_mismatch', 'Receipt does not confirm the expected requested model.', 1);
  }
  return { runId: scope.runId, confirmation: 'executor-confirmed', requestedModel: requested,
    reportedModel: reported, evidence: 'executor-protocol', receipt };
}
