import { parsePodResourceRef } from '@undefineds.co/drizzle-solid';
import type { RunApprovalStore } from '../runs/RunApproval';
import type { ApprovalRow } from '@undefineds.co/models';
import type { WorkspaceRef } from '../workspace/types';
import type { TaskAuthBindingSnapshot } from './TaskAuthBinding';
import { Task, TaskStatus, TaskTriggerKind, type TaskStatusType, type TaskTriggerKindType } from './schema';

export interface TaskRecordData {
  /** Base-relative Solid resource id, e.g. `index.ttl#task_x`. */
  id: string;
  /** Trusted immutable worker dispatch identity; ordinary Task saves cannot install it. */
  workKey?: string;
  workDigest?: string;
  title?: string;
  assignedTo?: string;
  source?: string;
  /** Explicit document selected by the authorized Task creation host. */
  specification?: string;
  dueAt?: number;
  completedAt?: number;
  notes?: string;
  priority?: string;
  prompt: string;
  thread: string;
  workspace: WorkspaceRef;
  runner: string;
  status: TaskStatusType;
  triggerKind: TaskTriggerKindType;
  cron?: string;
  intervalSeconds?: number;
  eventName?: string;
  nextRunAt?: number;
  lastRunAt?: number;
  authBinding?: TaskAuthBindingSnapshot;
  metadata?: Record<string, unknown>;
  createdAt: number;
  updatedAt: number;
}

export function assertWorkerTaskAdmission(task: TaskRecordData): void {
  buildTaskResourceId(task.id);
  if (typeof task.workKey !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(task.workKey)) {
    throw new Error('Invalid worker Task workKey');
  }
  if (typeof task.workDigest !== 'string' || !/^[a-f0-9]{64}$/.test(task.workDigest)) {
    throw new Error('Invalid worker Task workDigest');
  }
  const parentRef = task.metadata?.parentTaskId;
  const parentId = typeof parentRef === 'string'
    ? (isTaskResourceId(parentRef) ? parentRef : parsePodResourceRef(Task as never, parentRef)?.resourceId)
    : undefined;
  if (!isTaskResourceId(parentId) || parentId === task.id ||
      task.metadata?.agentRole !== 'worker' || task.triggerKind !== TaskTriggerKind.ONCE) {
    throw new Error('Worker admission requires a parent Task and a one-shot worker');
  }
}

/** Only admission may install a work binding; ordinary saves retain committed values. */
export function preserveTaskWorkBinding(
  task: Pick<TaskRecordData, 'workKey' | 'workDigest'>,
  current?: Pick<TaskRecordData, 'workKey' | 'workDigest'>,
): Pick<TaskRecordData, 'workKey' | 'workDigest'> {
  for (const key of ['workKey', 'workDigest'] as const) {
    if (task[key] !== undefined && task[key] !== current?.[key]) {
      throw new Error('Task work binding may only be installed through worker admission');
    }
  }
  return { workKey: current?.workKey, workDigest: current?.workDigest };
}

export interface TaskReadOptions {
  /** Skip unrelated Thread hydration for exact authorization checks. */
  resolveThread?: boolean;
}

export interface TaskListOptions {
  status?: TaskStatusType;
  triggerKind?: TaskTriggerKindType;
  eventName?: string;
  dueAt?: number;
  limit?: number;
}

/** Reserved protocol marker. Execution still requires the device's private assignment. */
export const TASK_EXECUTION_DEVICE_METADATA = 'xpodExecutionDevice';

export function assertTaskExecutionDeviceId(deviceId: unknown): string {
  if (typeof deviceId !== 'string' || !deviceId || deviceId.length > 256 || deviceId !== deviceId.trim()) {
    throw new Error('Invalid Task execution device binding');
  }
  return deviceId;
}

export function taskExecutionDevice(task: Pick<TaskRecordData, 'metadata'>): string | undefined {
  const device = task.metadata?.[TASK_EXECUTION_DEVICE_METADATA];
  if (device === undefined) return undefined;
  return assertTaskExecutionDeviceId(device);
}

/** Parse the typed credential snapshot the Task stores under `metadata.authBinding`. */
export function parseTaskAuthBindingSnapshot(value: unknown): TaskAuthBindingSnapshot | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return undefined;
  }
  const candidate = value as Partial<TaskAuthBindingSnapshot>;
  if (
    typeof candidate.id !== 'string' || !candidate.id
    || typeof candidate.kind !== 'string'
    || typeof candidate.webId !== 'string' || !candidate.webId
    || typeof candidate.clientId !== 'string'
    || typeof candidate.status !== 'string'
    || typeof candidate.createdAt !== 'number' || !Number.isFinite(candidate.createdAt)
    || (candidate.displayName !== undefined && typeof candidate.displayName !== 'string')
    || (candidate.expiresAt !== undefined && (typeof candidate.expiresAt !== 'number' || !Number.isFinite(candidate.expiresAt)))
  ) {
    return undefined;
  }
  return {
    id: candidate.id,
    kind: candidate.kind as TaskAuthBindingSnapshot['kind'],
    webId: candidate.webId,
    clientId: candidate.clientId,
    displayName: candidate.displayName,
    status: candidate.status as TaskAuthBindingSnapshot['status'],
    createdAt: candidate.createdAt,
    expiresAt: candidate.expiresAt,
  };
}

/**
 * Exact credential revision comparison. `authBinding` is the only typed grant
 * reference the Task persists, so every identity field must still match before
 * one device may attach or renew its execution binding.
 */
export function sameTaskAuthBinding(
  left: TaskAuthBindingSnapshot | undefined,
  right: TaskAuthBindingSnapshot | undefined,
): boolean {
  if (!left || !right) return left === right;
  return left.id === right.id
    && left.kind === right.kind
    && left.webId === right.webId
    && left.clientId === right.clientId
    && left.status === right.status
    && left.createdAt === right.createdAt
    && left.expiresAt === right.expiresAt
    && (left.displayName ?? undefined) === (right.displayName ?? undefined);
}

/** A recurring Task may gain an execution binding; a one-shot Task may not. */
export function isRecurringTaskTrigger(triggerKind: string | undefined): boolean {
  return triggerKind === TaskTriggerKind.INTERVAL
    || triggerKind === TaskTriggerKind.CRON
    || triggerKind === TaskTriggerKind.EVENT;
}

const ENDED_TASK_STATUSES = new Set<TaskStatusType>([
  TaskStatus.COMPLETED, TaskStatus.FAILED, TaskStatus.CANCELLED,
]);

export function hasEndedTaskStatus(status: string | undefined): boolean {
  return ENDED_TASK_STATUSES.has(status as TaskStatusType);
}

/**
 * Input for attaching one verified Pi execution binding to an existing Task.
 *
 * The caller must already have verified the device against the owner and must
 * pass the exact grant revision and Task revision it read. The write is a
 * strong-ETag conditional mutation of the same Task document, not `saveTask`.
 */
export interface AttachTaskExecutionBindingInput {
  /** Base-relative Task resource id (`index.ttl#task_x`) or its exact IRI in this Pod. */
  taskId: string;
  /** The authenticated device that was admitted for this owner, Pod and workspace. */
  deviceId: string;
  /** Only the installed Pi runner may be attached through this contract. */
  runner: string;
  /** Workspace the device was admitted for; must equal the stored Task workspace. */
  workspace: WorkspaceRef;
  /** Exact credential snapshot the device verified for this owner. */
  expectedAuthBinding: TaskAuthBindingSnapshot;
  /** Device grant separately verified by the adoption service. */
  replacementAuthBinding?: TaskAuthBindingSnapshot;
  /** Exact `updatedAt` (seconds) the caller read; detects a stale writer. */
  expectedUpdatedAt: number;
}

/**
 * The committed Task facts the decision is made from. Extracted from the same
 * strong-ETag document the conditional write will patch, so an unreadable or
 * duplicated property is reported instead of guessed.
 */
export interface TaskExecutionBindingState {
  exists: boolean;
  /** `metadata` objects linked from the Task subject; more than one is ambiguous. */
  metadataObjects: number;
  /**
   * The metadata decision inputs (grant, schedule, device marker) are repeated,
   * unparsable or otherwise not attributable to this Task. Never guess.
   */
  ambiguous: boolean;
  /**
   * A flat Task property (`status`, `workspace`, `updatedAt`, ...) is repeated
   * or has the wrong term type, so the committed row cannot be proven.
   */
  ambiguousDocument: boolean;
  /**
   * The `metadata` child node is owned by this Task subject, i.e. it is a blank
   * node or lives under `<taskIri>/`. Documents written before drizzle-solid
   * 0.3.25 point every Task at one document-level `#metadata-1` node; that node
   * can be shared, so it is refused instead of patched.
   */
  metadataOwned: boolean;
  deviceId?: string;
  authBinding?: TaskAuthBindingSnapshot;
  workspace?: string;
  status?: string;
  runner?: string;
  triggerKind?: string;
  nextRunAt?: number;
  createdAt?: number;
  updatedAt?: number;
}

export type TaskExecutionBindingRefusal =
  | 'not-found'
  | 'ambiguous-metadata'
  | 'ambiguous-document'
  | 'metadata-not-owned'
  | 'grant-mismatch'
  | 'workspace-mismatch'
  | 'runner-mismatch'
  | 'device-conflict'
  | 'not-recurring'
  | 'task-ended'
  | 'revision-changed'
  | 'occurrence-in-progress';

export type TaskExecutionBindingDecision =
  | { decision: 'attach'; updatedAt: number }
  | { decision: 'duplicate' }
  | { decision: 'refused'; reason: TaskExecutionBindingRefusal };

/**
 * Decide, from the committed document, whether this device may attach.
 *
 * `deviceId`/`authBinding` equality is the grant authority, `updatedAt` is the
 * exact revision guard, and the recurring/terminal checks describe whether the
 * Task still accepts execution. No wall-clock due-time check participates: a
 * stale scheduler must be caught by revision, not by when this happens to run.
 */
export function decideTaskExecutionBindingAttach(input: {
  deviceId: string;
  runner: string;
  workspace: string;
  expectedAuthBinding: TaskAuthBindingSnapshot;
  expectedUpdatedAt: number;
}, state: TaskExecutionBindingState, now: number): TaskExecutionBindingDecision {
  if (!state.exists) return { decision: 'refused', reason: 'not-found' };
  if (state.metadataObjects > 1 || state.ambiguous) {
    return { decision: 'refused', reason: 'ambiguous-metadata' };
  }
  if (state.metadataObjects === 1 && !state.metadataOwned) {
    return { decision: 'refused', reason: 'metadata-not-owned' };
  }
  if (state.ambiguousDocument) return { decision: 'refused', reason: 'ambiguous-document' };
  if (state.workspace !== input.workspace) return { decision: 'refused', reason: 'workspace-mismatch' };
  if (state.runner !== input.runner) return { decision: 'refused', reason: 'runner-mismatch' };
  if (!sameTaskAuthBinding(state.authBinding, input.expectedAuthBinding)) {
    return { decision: 'refused', reason: 'grant-mismatch' };
  }
  // Lifecycle precedes the binding comparison: a Task that ended or is no
  // longer recurring must not be certified as executable, not even to the
  // device that already held it.
  if (!isRecurringTaskTrigger(state.triggerKind)) return { decision: 'refused', reason: 'not-recurring' };
  if (hasEndedTaskStatus(state.status)) return { decision: 'refused', reason: 'task-ended' };
  if (state.deviceId !== undefined) {
    // A retry of the same device keeps the earlier binding even after the
    // schedule advanced; a different device may never take it over. The
    // duplicate is decided before the revision guard on purpose: a retry after
    // a lost write response still holds the pre-attach revision, and refusing
    // it would report a successful attach as a conflict.
    return state.deviceId === input.deviceId
      ? { decision: 'duplicate' }
      : { decision: 'refused', reason: 'device-conflict' };
  }
  if (!Number.isSafeInteger(state.updatedAt) || state.updatedAt !== input.expectedUpdatedAt) {
    return { decision: 'refused', reason: 'revision-changed' };
  }
  return { decision: 'attach', updatedAt: Math.max(now, input.expectedUpdatedAt + 1) };
}

/** The exact committed facts proved after the conditional write. */
export interface TaskExecutionBindingCertificate {
  taskId: string;
  iri: string;
  deviceId: string;
  authBinding: TaskAuthBindingSnapshot;
  workspace: string;
  runner: string;
  triggerKind: TaskTriggerKindType;
  status: TaskStatusType;
  // No `thread` field: the Thread owns its Task parent relation, so the Task
  // document cannot prove it. Callers keep the Thread they already resolved.
  createdAt: number;
  updatedAt: number;
  /** True only when this call performed the conditional write. */
  changed: boolean;
  /** Another writer advanced `updatedAt` after this call's write. */
  superseded: boolean;
}

export type AttachTaskExecutionBindingResult =
  | { outcome: 'certified'; certificate: TaskExecutionBindingCertificate }
  | { outcome: 'refused'; reason: TaskExecutionBindingRefusal; taskId: string }
  | {
    outcome: 'uncertain';
    /**
     * `readback-unavailable`: the document could not be read back under a
     * strong ETag. `readback-ambiguous`: it was read but carries repeated or
     * unparsable binding facts. `readback-mismatch`: it was read and proves a
     * different binding, revision or lifecycle state.
     */
    reason: 'readback-unavailable' | 'readback-ambiguous' | 'readback-mismatch';
    taskId: string;
    iri: string;
  };

export type ScheduledTaskClaimOwner = { kind: 'legacy' } | { kind: 'device'; deviceId: string };

export interface ScheduledTaskClaimInput {
  taskId: string;
  schedule: 'interval' | 'cron';
  scheduledFor: number;
  owner: ScheduledTaskClaimOwner;
  /** Only the trusted installed ACP resolver can supply this legacy enrollment proof. */
  legacyAcpRunner?: string;
}

export type ScheduledTaskClaimResult =
  | { status: 'claimed' | 'existing'; runId: string; owner: ScheduledTaskClaimOwner }
  | { status: 'refused' };

export type ScheduledTaskAdvanceInput = {
  taskId: string;
  scheduledFor: number;
  nextRunAt: number;
} & ({ schedule: 'interval'; intervalSeconds: number } | { schedule: 'cron'; cron: string });

export interface TaskStore<TContext> extends RunApprovalStore<TContext> {
  readTaskApproval?(iri: string, context: TContext): Promise<ApprovalRow | null>;
  saveTask(task: TaskRecordData, context: TContext): Promise<void>;
  /** Exact create-if-absent. Existing subjects are never rewritten or certified by this call. */
  admitWorkerTask?(task: TaskRecordData, context: TContext): Promise<'created' | 'existing'>;
  loadTask(taskId: string, context: TContext): Promise<TaskRecordData>;
  recordRecurringTaskRunTime?(taskId: string, kind: 'manual' | 'event', at: number, context: TContext): Promise<void>;
  setRecurringTaskPaused?(taskId: string, paused: boolean, context: TContext): Promise<TaskRecordData>;
  advanceScheduledTaskOccurrence?(input: ScheduledTaskAdvanceInput, context: TContext): Promise<boolean>;
  claimScheduledTaskOccurrence?(input: ScheduledTaskClaimInput, context: TContext): Promise<ScheduledTaskClaimResult>;
  loadCommittedTask?(
    taskId: string, context: TContext, signal?: AbortSignal, options?: TaskReadOptions,
  ): Promise<TaskRecordData>;
  listTasks(options: TaskListOptions, context: TContext): Promise<TaskRecordData[]>;
  /**
   * Attach one verified Pi execution binding to an existing unbound recurring
   * Task through a conditional same-document mutation. Optional because
   * non-Pod stores may not implement the strong-document contract.
   */
  attachTaskExecutionBinding?(
    input: AttachTaskExecutionBindingInput,
    context: TContext,
  ): Promise<AttachTaskExecutionBindingResult>;
}

export function isTaskResourceId(value: string | null | undefined): value is string {
  return typeof value === 'string'
    && /^index\.ttl#[^#/]+$/.test(value);
}

export function buildTaskResourceId(id: string): string {
  if (!isTaskResourceId(id)) {
    throw new Error(`Task id must be a complete Task resource id under index.ttl: ${id}`);
  }
  return id;
}

export function generateTaskResourceId(input: string | {
  key: string;
  createdAt?: number;
}): string {
  const key = typeof input === 'string' ? input : input.key;
  if (/^index\.ttl#[^#/]+$/.test(key)) {
    throw new Error(`Task id generator requires a local key, got resource id: ${key}`);
  }
  if (/\.ttl(?:#|$)/i.test(key) || key.includes('/') || key.includes('#')) {
    throw new Error(`Task id generator requires a local key: ${key}`);
  }
  return `index.ttl#${key}`;
}

export function generateDefaultTaskResourceId(key: string): string {
  return generateTaskResourceId(key);
}

export function resolveTaskResource(podBaseUrl: string, taskId: string): string {
  if (/^https?:\/\//.test(taskId)) {
    return taskId;
  }
  const base = podBaseUrl.replace(/\/$/, '');
  const relative = buildTaskResourceId(taskId).replace(/^\/+/, '');
  return `${base}/.data/task/${relative}`;
}

export function resolveTaskUrn(taskId: string): string {
  return `urn:xpod:task:${encodeURIComponent(buildTaskResourceId(taskId))}`;
}
