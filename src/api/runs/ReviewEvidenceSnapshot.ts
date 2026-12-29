import { createHash } from 'node:crypto';
import { parsePodResourceRef, renderDefaultIdTemplate } from '@undefineds.co/drizzle-solid';
import { Evidence, EvidenceKind } from '../chatkit/schema';
import type { EvidenceRecordData } from '../chatkit/store';
import { toThreadRef } from '../chatkit/types';
import { isTaskResourceId } from '../tasks/store';
import { assertCanonicalRunId } from './RunProjectionIdentity';
import { placedWorkerEvidenceKey } from './PlacedWorkerEvidenceIdentity';
import { RunStatus } from './schema';
import type { RunRecordData } from './store';

export type ReviewEvidenceReferenceKind = 'task' | 'run' | 'evidence' | 'thread';

export interface ReviewEvidenceSnapshotInput {
  taskId: string;
  runId: string;
  evidenceIds: string[];
}

export interface ReviewEvidenceSnapshotAuthority {
  /** Must read the current authoritative Run, never a request-supplied record. */
  loadRun(id: string): Promise<RunRecordData>;
  /** Must read the complete current Evidence row, not a summary projection. */
  getEvidence(id: string): Promise<EvidenceRecordData | null>;
  /** Optional verified own-Pod alias resolution; never strip arbitrary URL prefixes. */
  normalizeReference?(kind: ReviewEvidenceReferenceKind, id: string): string;
  /**
   * Trusted, access-scoped source resolver. Return the actual current bytes, not
   * a caller digest. It must enforce the allowed source schemes and owner scope.
   * This module never fetches URLs or opens filesystem paths itself.
   */
  readSource?(evidence: EvidenceRecordData): Promise<string | Uint8Array>;
}

export interface ReviewEvidenceSnapshot {
  version: 1;
  taskId: string;
  runId: string;
  evidenceIds: string[];
  digest: string;
}

function canonicalJson(value: unknown, ancestors = new Set<object>()): string {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value);
  if (typeof value === 'number' && Number.isFinite(value)) return JSON.stringify(value);
  if (value instanceof Date) {
    if (!Number.isFinite(value.getTime())) throw new Error('Evidence snapshot requires valid JSON dates');
    return JSON.stringify(value.toISOString());
  }
  if (typeof value !== 'object' || !value || ancestors.has(value)) {
    throw new Error('Evidence snapshot requires finite, acyclic JSON content');
  }
  ancestors.add(value);
  try {
    if (Array.isArray(value)) return '[' + Array.from(value, item => canonicalJson(item, ancestors)).join(',') + ']';
    if (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null) {
      throw new Error('Evidence snapshot requires plain JSON objects');
    }
    const record = value as Record<string, unknown>;
    return '{' + Object.keys(record).filter(key => record[key] !== undefined).sort()
      .map(key => JSON.stringify(key) + ':' + canonicalJson(record[key], ancestors)).join(',') + '}';
  } finally {
    ancestors.delete(value);
  }
}

function sha256(value: string | Uint8Array): string {
  return createHash('sha256').update(value).digest('hex');
}

function hasContent(evidence: EvidenceRecordData): boolean {
  const metadata = evidence.metadata;
  return Boolean(evidence.summary?.trim()
    || (typeof metadata?.outputSummary === 'string' && metadata.outputSummary.trim())
    || (typeof metadata?.error === 'string' && metadata.error.trim())
    || (Array.isArray(metadata?.checks) && metadata.checks.length > 0));
}


function isInlineTerminalWorkerEvidence(
  evidence: EvidenceRecordData, run: RunRecordData, taskId: string, runId: string,
  normalize: (kind: ReviewEvidenceReferenceKind, value: string) => string,
): boolean {
  const metadata = evidence.metadata;
  if (evidence.evidenceKind !== EvidenceKind.RUNTIME_LOG || evidence.source !== run.workspace
    || !metadata || metadata.workspace !== run.workspace || metadata.status !== run.status
    || evidence.outcome !== run.status || typeof metadata.runId !== 'string' || typeof metadata.taskId !== 'string'
    || typeof metadata.agentId !== 'string' || !metadata.agentId.trim()
    || !evidence.task || !evidence.thread || !evidence.summary?.trim()) return false;
  // This is the exact historical ensureWorkerTerminalEvidence shape. A workspace
  // URI is provenance here; a general runtime-log file still needs a trusted reader.
  const allowed = new Set(['runId', 'taskId', 'parentTaskId', 'parentRunId', 'agentId',
    'status', 'workspace', 'outputSummary', 'error', 'causalChain']);
  if (Object.keys(metadata).some(key => !allowed.has(key))) return false;
  if ((metadata.outputSummary !== undefined && typeof metadata.outputSummary !== 'string')
    || (metadata.error !== undefined && typeof metadata.error !== 'string')) return false;
  try {
    if (normalize('run', metadata.runId) !== runId || normalize('task', metadata.taskId) !== taskId
      || normalize('task', evidence.about) !== taskId || normalize('thread', evidence.thread) !== normalize('thread', run.thread)) return false;
  } catch {
    return false;
  }
  const agentId = metadata.agentId.trim();
  const actor = /^[a-z][a-z0-9+.-]*:/iu.test(agentId) ? agentId : `urn:xpod:agent:${encodeURIComponent(agentId)}`;
  const runAgent = typeof run.metadata?.agentId === 'string' ? run.metadata.agentId.trim() : undefined;
  if (evidence.actor !== actor || (runAgent && runAgent !== metadata.agentId)) return false;
  const summary = (typeof metadata.outputSummary === 'string' && metadata.outputSummary.trim())
    || (typeof metadata.error === 'string' && metadata.error.trim())
    || `Worker "${metadata.agentId}" finished run ${metadata.runId} with status ${metadata.status}`;
  return evidence.summary === summary;
}

function isInlinePlacedWorkerEvidence(
  evidence: EvidenceRecordData, run: RunRecordData, taskId: string, runId: string,
  normalize: (kind: ReviewEvidenceReferenceKind, value: string) => string,
): boolean {
  // publishPlacedWorkerEvidence persists a receipt, not a workspace file.
  // The accepted device/attempt come from the authoritative Run projection
  // and are included in the snapshot digest alongside every receipt field.
  if (run.deliveryState !== 'accepted' || !run.executionDeviceId?.trim() || !run.executionAttemptId?.trim()
    || (run.status !== RunStatus.COMPLETED && run.status !== RunStatus.FAILED)
    || !run.workspace || evidence.source !== run.workspace
    || evidence.evidenceKind !== EvidenceKind.RUNTIME_LOG || evidence.outcome !== run.status
    || evidence.summary !== `Placed Worker finished with status ${run.status}`
    || !evidence.task || !evidence.thread
    || evidence.metadata !== undefined || evidence.actor !== undefined
    || evidence.issue !== undefined || evidence.delivery !== undefined
    || !(evidence.createdAt instanceof Date) || !Number.isFinite(evidence.createdAt.getTime())
    || !Number.isFinite(run.createdAt) || evidence.createdAt.getTime() !== run.createdAt * 1000) return false;
  try {
    if (normalize('task', evidence.about) !== taskId
      || normalize('thread', evidence.thread) !== normalize('thread', run.thread)) return false;
    const template = Evidence.columns.id.options.defaultValue;
    if (typeof template !== 'string') return false;
    const expectedId = renderDefaultIdTemplate(template, {
      key: placedWorkerEvidenceKey(runId), row: { createdAt: evidence.createdAt }, resource: Evidence as never,
    });
    return normalize('evidence', evidence.id) === expectedId;
  } catch {
    return false;
  }
}

/**
 * Recompute both when publishing a review and when reading its validity.
 * A digest is a binding to authoritative observations, not proof that a test
 * assertion is true. Publication fencing and reviewer independence belong to
 * the caller; these separate reads are not a cross-resource transaction.
 */
export async function computeReviewEvidenceSnapshot(
  input: ReviewEvidenceSnapshotInput,
  authority: ReviewEvidenceSnapshotAuthority,
): Promise<ReviewEvidenceSnapshot> {
  const normalize = (kind: ReviewEvidenceReferenceKind, raw: string): string => {
    if (typeof raw !== 'string' || !raw.trim()) throw new Error('Review requires complete resource references');
    const id = authority.normalizeReference?.(kind, raw.trim()) ?? raw.trim();
    // The authority adapter must resolve an absolute alias to its own canonical
    // resource id. An identical suffix in another Pod is not the same identity.
    if (!id || /^[a-z][a-z0-9+.-]*:/i.test(id) || id.startsWith('/')) {
      throw new Error('Review requires verified canonical resource references');
    }
    if (kind === 'run') assertCanonicalRunId(id);
    if (kind === 'task' && !isTaskResourceId(id)) throw new Error('Review requires a canonical Task reference');
    if (kind === 'thread') toThreadRef({ thread_id: id });
    if (kind === 'evidence' && parsePodResourceRef(Evidence as never, id)?.resourceId !== id) {
      throw new Error('Review requires a canonical Evidence reference');
    }
    return id;
  };

  const taskId = normalize('task', input.taskId);
  const runId = normalize('run', input.runId);
  if (!Array.isArray(input.evidenceIds) || input.evidenceIds.length === 0) {
    throw new Error('Review requires non-empty evidence');
  }
  const evidenceIds = [...new Set(input.evidenceIds.map(id => normalize('evidence', id)))].sort();
  const run = await authority.loadRun(runId);
  if (normalize('run', run.id) !== runId || !run.task || normalize('task', run.task) !== taskId) {
    throw new Error('Review target Run does not belong to the target Task');
  }
  if (run.status !== RunStatus.COMPLETED && run.status !== RunStatus.FAILED && run.status !== RunStatus.CANCELLED) {
    throw new Error('Review requires a terminal target Run');
  }
  const normalizedRun = { ...run, id: runId, task: taskId, thread: normalize('thread', run.thread) };
  const records: Array<{ record: Record<string, unknown>; sourceDigest?: string }> = [];
  for (const id of evidenceIds) {
    const evidence = await authority.getEvidence(id);
    if (!evidence || normalize('evidence', evidence.id) !== id) throw new Error('Review evidence was not found');
    if (!evidence.run || normalize('run', evidence.run) !== runId) {
      throw new Error('Review evidence does not belong to the target Run');
    }
    if (evidence.task && normalize('task', evidence.task) !== taskId) {
      throw new Error('Review evidence does not belong to the target Task');
    }
    if (evidence.thread && normalize('thread', evidence.thread) !== normalizedRun.thread) {
      throw new Error('Review evidence does not belong to the target Thread');
    }
    let about = evidence.about;
    for (const kind of ['task', 'run'] as const) {
      try {
        const ref = normalize(kind, about);
        if (ref === (kind === 'task' ? taskId : runId)) about = ref;
      } catch {
        // Evidence may be about another work object while explicitly linked to this Run.
      }
    }
    const record = {
      ...evidence, id, about, run: runId,
      ...(evidence.task ? { task: taskId } : {}),
      ...(evidence.thread ? { thread: normalizedRun.thread } : {}),
    };
    // Preserve every authoritative field, including persisted hashes and model
    // extensions such as specification/specEtag/specRevision.
    canonicalJson(record);
    const inlineCodeGate = evidence.evidenceKind === EvidenceKind.TEST
      && evidence.source === 'deterministic_code_gate'
      && Boolean(evidence.summary?.trim())
      && Array.isArray(evidence.metadata?.checks) && evidence.metadata.checks.length > 0;
    const inlineTerminalWorker = isInlineTerminalWorkerEvidence(evidence, run, taskId, runId, normalize);
    const inlinePlacedWorker = isInlinePlacedWorkerEvidence(evidence, run, taskId, runId, normalize);
    if (evidence.source && !inlineCodeGate && !inlineTerminalWorker && !inlinePlacedWorker) {
      if (!authority.readSource) throw new Error('Review evidence source requires a trusted content reader');
      const content = await authority.readSource(evidence);
      if ((typeof content !== 'string' && !(content instanceof Uint8Array)) || content.length === 0) {
        throw new Error('Review evidence source requires non-empty content');
      }
      records.push({ record, sourceDigest: sha256(content) });
    } else {
      if (!hasContent(evidence)) throw new Error('Review evidence requires persisted content');
      records.push({ record });
    }
  }
  const digest = sha256(canonicalJson({
    domain: 'xpod-review-evidence-snapshot-v1', taskId, runId, run: normalizedRun, evidence: records,
  }));
  return { version: 1, taskId, runId, evidenceIds, digest };
}
