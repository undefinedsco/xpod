import {
  extractResourceLocalId,
  isRunResourceId,
} from '../runs/store';
import { assertTaskExecutionDeviceId, isTaskResourceId } from './store';

/**
 * Pure admission decision for one shared cron/interval Task occurrence.
 *
 * The scheduler does not perform Pod writes here. It extracts the exact
 * committed Task facts, the persisted claim (if any), the current claimant and
 * the canonical Run id supplied by the trusted occurrence identity, then uses
 * this decision to choose between creating a claim and replaying the original.
 *
 * The persisted claim and the schedule advancement must be written under one
 * compare-and-swap boundary, for example a strong-ETag `If-Match` mutation of
 * the Task document that contains both the occurrence claim and `nextRunAt`.
 * On conflict the caller re-reads the committed document and decides again; it
 * must never retry the old decision unconditionally or mint another Run id.
 */

export const TaskOccurrenceScheduleKind = {
  CRON: 'cron',
  INTERVAL: 'interval',
} as const;

export type TaskOccurrenceScheduleKindType =
  (typeof TaskOccurrenceScheduleKind)[keyof typeof TaskOccurrenceScheduleKind];

/** The exact occurrence scope. All three facts identify one claim. */
export interface TaskOccurrenceIdentity {
  readonly taskId: string;
  readonly scheduleKind: TaskOccurrenceScheduleKindType;
  readonly dueAt: number;
}

/**
 * Execution ownership of a claim. `legacy` is the in-process scheduler;
 * `device` is the one explicitly assigned device.
 */
export type TaskOccurrenceClaimOwner =
  | { readonly kind: 'legacy' }
  | { readonly kind: 'device'; readonly deviceId: string };

/** A committed or newly decided occurrence claim. */
export interface TaskOccurrenceClaim extends TaskOccurrenceIdentity {
  /** Canonical Run resource id for this occurrence. */
  readonly runId: string;
  /** Original owner. An existing claim never transfers this. */
  readonly owner: TaskOccurrenceClaimOwner;
}

/**
 * Exact committed Task facts this decision may see.
 *
 * `activeSchedule` is the Task's current active cron/interval schedule, or
 * `null` when none is active. `null` blocks a new claim but does not erase an
 * existing one. Omitting the field is unreadable data and is refused.
 */
export interface TaskOccurrenceClaimTaskState {
  /** Exact committed Task resource id, e.g. `index.ttl#task_daily`. */
  readonly id: string;
  /**
   * Committed schedule as extracted from the document, so the raw
   * `triggerKind` string is validated here rather than asserted by the caller.
   */
  readonly activeSchedule: {
    readonly kind: string;
    readonly dueAt: number;
  } | null;
  /** Current committed device assignment; absent for a legacy Task. */
  readonly assignedDeviceId?: string;
}

export interface TaskOccurrenceClaimDecisionInput {
  /** Occurrence being claimed, already looked up by its exact scope. */
  readonly occurrence: TaskOccurrenceIdentity;
  /** Exact committed Task facts read at decision time. */
  readonly task: TaskOccurrenceClaimTaskState;
  /** Who asks to own this occurrence if it is claimed for the first time. */
  readonly claimant: TaskOccurrenceClaimOwner;
  /** The persisted claim for `occurrence`, or `null` when none was persisted. */
  readonly persistedClaim: TaskOccurrenceClaim | null;
  /**
   * Canonical Run id supplied by the trusted caller (for example
   * `scheduledTaskOccurrenceIdentity`). This contract never derives a second id.
   */
  readonly expectedRunId: string;
}

export type TaskOccurrenceClaimRefusalReason =
  | 'invalid-occurrence'
  | 'invalid-claimant'
  | 'invalid-expected-run'
  | 'invalid-task-snapshot'
  | 'invalid-claim'
  | 'scope-mismatch'
  | 'claim-run-mismatch'
  | 'schedule-inactive'
  | 'schedule-mismatch'
  | 'legacy-claim-assigned'
  | 'device-claim-mismatch';

export type TaskOccurrenceClaimDecision =
  | { readonly decision: 'new-claim'; readonly claim: TaskOccurrenceClaim }
  | { readonly decision: 'existing-claim'; readonly claim: TaskOccurrenceClaim }
  | { readonly decision: 'refused'; readonly reason: TaskOccurrenceClaimRefusalReason };

/** Decide whether this claimant creates the occurrence claim or must replay it. */
export function decideTaskOccurrenceClaim(
  input: TaskOccurrenceClaimDecisionInput,
): TaskOccurrenceClaimDecision {
  const occurrence = input?.occurrence;
  if (!isOccurrenceIdentity(occurrence)) return refused('invalid-occurrence');
  if (!isClaimOwner(input.claimant)) return refused('invalid-claimant');
  if (!isCanonicalRunIdForTask(input.expectedRunId, occurrence.taskId)) {
    return refused('invalid-expected-run');
  }

  if (input.task === undefined || input.task === null) return refused('invalid-task-snapshot');
  const task = readTaskState(input.task);
  if (!task) return refused('invalid-task-snapshot');
  if (task.id !== occurrence.taskId) return refused('scope-mismatch');

  // An existing claim is replayed before any current schedule or assignment
  // check. The Task may have advanced, gained a device, or lost that device
  // after the claim committed; none of that may transfer or duplicate it.
  if (input.persistedClaim !== null) {
    const claim = readClaim(input.persistedClaim);
    if (!claim) return refused('invalid-claim');
    if (!sameOccurrence(claim, occurrence)) return refused('scope-mismatch');
    if (claim.runId !== input.expectedRunId) return refused('claim-run-mismatch');
    return { decision: 'existing-claim', claim };
  }

  const active = task.activeSchedule;
  if (!active) return refused('schedule-inactive');
  if (active.kind !== occurrence.scheduleKind || active.dueAt !== occurrence.dueAt) {
    return refused('schedule-mismatch');
  }
  if (input.claimant.kind === 'legacy') {
    if (task.assignedDeviceId !== undefined) return refused('legacy-claim-assigned');
  } else if (task.assignedDeviceId !== input.claimant.deviceId) {
    return refused('device-claim-mismatch');
  }

  return {
    decision: 'new-claim',
    claim: {
      taskId: occurrence.taskId,
      scheduleKind: occurrence.scheduleKind,
      dueAt: occurrence.dueAt,
      runId: input.expectedRunId,
      owner: copyOwner(input.claimant),
    },
  };
}

function refused(reason: TaskOccurrenceClaimRefusalReason): TaskOccurrenceClaimDecision {
  return { decision: 'refused', reason };
}

function isScheduleKind(value: unknown): value is TaskOccurrenceScheduleKindType {
  return value === TaskOccurrenceScheduleKind.CRON
    || value === TaskOccurrenceScheduleKind.INTERVAL;
}

function isDueAt(value: unknown): value is number {
  return typeof value === 'number'
    && Number.isSafeInteger(value)
    && value >= 0
    && Number.isFinite(new Date(value * 1000).getTime());
}

function isDeviceId(value: unknown): value is string {
  try {
    assertTaskExecutionDeviceId(value);
    return true;
  } catch {
    return false;
  }
}

function isOccurrenceIdentity(value: unknown): value is TaskOccurrenceIdentity {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const candidate = value as Partial<TaskOccurrenceIdentity>;
  return isTaskResourceId(candidate.taskId)
    && isScheduleKind(candidate.scheduleKind)
    && isDueAt(candidate.dueAt);
}

function isClaimOwner(value: unknown): value is TaskOccurrenceClaimOwner {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const candidate = value as Record<string, unknown>;
  if (candidate.kind === 'legacy') return candidate.deviceId === undefined;
  return candidate.kind === 'device' && isDeviceId(candidate.deviceId);
}

function copyOwner(owner: TaskOccurrenceClaimOwner): TaskOccurrenceClaimOwner {
  return owner.kind === 'legacy'
    ? { kind: 'legacy' }
    : { kind: 'device', deviceId: owner.deviceId };
}

/**
 * A Run id is only accepted for this Task when its canonical parent segment is
 * exactly this Task's local key. Comparing the raw segment avoids treating a
 * differently percent-encoded id as the same canonical Run. A different scope
 * and a second id both fail.
 */
function isCanonicalRunIdForTask(runId: unknown, taskId: string): runId is string {
  if (typeof runId !== 'string' || !isRunResourceId(runId)) return false;
  return runId.startsWith(`task/${extractResourceLocalId(taskId)}/`);
}

function readTaskState(value: unknown): TaskOccurrenceClaimTaskState | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const candidate = value as Partial<TaskOccurrenceClaimTaskState>;
  const id = candidate.id;
  if (!isTaskResourceId(id)) return undefined;
  if (!Object.prototype.hasOwnProperty.call(candidate, 'activeSchedule')) return undefined;
  const assignedDeviceId = candidate.assignedDeviceId;
  if (assignedDeviceId !== undefined && !isDeviceId(assignedDeviceId)) return undefined;
  const active = candidate.activeSchedule;
  if (active === null) {
    return { id, activeSchedule: null, assignedDeviceId };
  }
  if (!active || typeof active !== 'object' || Array.isArray(active)
    || !isScheduleKind(active.kind) || !isDueAt(active.dueAt)) {
    return undefined;
  }
  return {
    id,
    activeSchedule: { kind: active.kind, dueAt: active.dueAt },
    assignedDeviceId,
  };
}

function readClaim(value: unknown): TaskOccurrenceClaim | undefined {
  if (!isOccurrenceIdentity(value)) return undefined;
  const candidate = value as Partial<TaskOccurrenceClaim>;
  if (!isCanonicalRunIdForTask(candidate.runId, value.taskId)) return undefined;
  if (!isClaimOwner(candidate.owner)) return undefined;
  return {
    taskId: value.taskId,
    scheduleKind: value.scheduleKind,
    dueAt: value.dueAt,
    runId: candidate.runId,
    owner: copyOwner(candidate.owner),
  };
}

function sameOccurrence(left: TaskOccurrenceIdentity, right: TaskOccurrenceIdentity): boolean {
  return left.taskId === right.taskId
    && left.scheduleKind === right.scheduleKind
    && left.dueAt === right.dueAt;
}
