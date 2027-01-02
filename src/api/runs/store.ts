import type { RunProjection } from './RunProjectionOutbox';
import type { WorkspaceRef } from '../workspace/types';
import type { RunStatusType, RunStepTypeValue } from './schema';

export interface RunRecordData {
  /** Base-relative Solid resource id, e.g. `chat/default/2026/05/18/runs.ttl#run_x`. */
  id: string;
  task?: string;
  /** Absolute Task relation derived by the Pod reader through the shared resource model. */
  taskIri?: string;
  /** Shared Pod resource URIs linking the Run to its dispatch and input. */
  delivery?: string;
  trigger?: string;
  input?: string;
  thread: string;
  workspace: WorkspaceRef;
  status: RunStatusType;
  /** Derived from the committed Pod projection markers, independently of execution status. */
  deliveryState?: 'pending' | 'accepted';
  /** Receiving device from the committed local-run projection. */
  executionDeviceId?: string;
  /** Exact accepted execution attempt recorded by that same committed projection. */
  executionAttemptId?: string;
  /** Same-document projection evidence; absent snapshots are legacy/unverified. */
  executionProjection?: { version: number; digest: string; deviceId: string; attemptId: string; snapshot?: RunProjection };
  runner: string;
  prompt?: string;
  externalRunId?: string;
  leaseOwner?: string;
  leaseExpiresAt?: number;
  heartbeatAt?: number;
  cancelRequestedAt?: number;
  error?: string;
  metadata?: Record<string, unknown>;
  createdAt: number;
  startedAt?: number;
  completedAt?: number;
  updatedAt: number;
}

export function resolveRunAuthBindingId(run: RunRecordData): string | undefined {
  const authBindingId = run.metadata?.authBindingId;
  if (typeof authBindingId === 'string' && authBindingId.length > 0) {
    return authBindingId;
  }
  const authBinding = run.metadata?.authBinding;
  if (authBinding && typeof authBinding === 'object') {
    const id = (authBinding as { id?: unknown }).id;
    return typeof id === 'string' && id.length > 0 ? id : undefined;
  }
  return undefined;
}

export interface RunStepRecordData {
  /** Base-relative Solid resource id, e.g. `chat/default/2026/05/18/runs.ttl#step_x`. */
  id: string;
  /** Denormalized Run resource id for lookup; semantic relation is `run`. */
  runId: string;
  run: string;
  type: RunStepTypeValue | string;
  message?: string;
  data?: Record<string, unknown>;
  createdAt: number;
}

export interface RunListOptions {
  task?: string;
  thread?: string;
  workspace?: WorkspaceRef;
  status?: RunStatusType;
  limit?: number;
}

export type RunCommandKind = 'chat' | 'task';

export interface RunCommandProjection {
  commandKind: RunCommandKind;
  surfaceId: string;
}

export interface CreateQueuedRunResult {
  outcome: 'created' | 'existing';
  runId: string;
}

export interface RunStartInput {
  runId: string;
  leaseOwner: string;
  now: number;
  /** Acquire an unreserved queued Run and start it in the same conditional write. */
  acquireUntil?: number;
}

export interface RunStore<TContext> {
  /** Resolve owned storage before constructing current-Pod relations. */
  getPodBaseUrl?(context: TContext): Promise<string | undefined>;
  /** Atomically preserve cancellation and replace the caller's row with the committed state. */
  saveRun(run: RunRecordData, context: TContext): Promise<void>;
  /** Atomically finish the current owner's RUNNING attempt; rejection leaves the proposal unchanged. */
  finishOwnedRun(proposed: RunRecordData, owner: string, context: TContext): Promise<boolean>;
  loadRun(id: string, context: TContext): Promise<RunRecordData>;
  /**
   * Read the currently committed Run for an admission decision.
   *
   * A store whose historical reads may be served from an older body must make
   * this an exact, read-only read of the committed resource. It is deliberately
   * narrow: only admission uses it, general Run history keeps using
   * {@link loadRun}.
   */
  loadCommittedRun?(id: string, context: TContext): Promise<RunRecordData>;
  listRuns(options: RunListOptions, context: TContext): Promise<RunRecordData[]>;
  appendRunStep(event: RunStepRecordData, context: TContext): Promise<void>;
  loadRunSteps(runId: string, context: TContext): Promise<RunStepRecordData[]>;
  claimRun?(input: {
    runId: string;
    leaseOwner: string;
    leaseExpiresAt: number;
    now: number;
  }, context: TContext): Promise<RunRecordData | undefined>;
  renewRunLease?(input: {
    runId: string;
    leaseOwner: string;
    leaseExpiresAt: number;
    now: number;
  }, context: TContext): Promise<RunRecordData | undefined>;
  recoverStaleRun?(input: {
    runId: string;
    now: number;
    fallbackStaleTimeoutSeconds: number;
    errorMessage: string;
  }, context: TContext): Promise<RunRecordData | undefined>;
  /** Compare the current queued lease and transition to RUNNING before starting the backend. */
  createQueuedRunIfAbsent?(run: RunRecordData, context: TContext): Promise<CreateQueuedRunResult>;
  startClaimedRun(input: RunStartInput, context: TContext):
    Promise<RunRecordData | undefined>;
}

/** Only execution completion fields may replace concurrently committed Run data. */
export function runFinishChanges(proposed: RunRecordData): Pick<RunRecordData,
  'status' | 'completedAt' | 'leaseOwner' | 'leaseExpiresAt' | 'heartbeatAt' | 'updatedAt' | 'error'> {
  return {
    status: proposed.status,
    completedAt: proposed.completedAt,
    leaseOwner: undefined,
    leaseExpiresAt: undefined,
    heartbeatAt: proposed.heartbeatAt,
    updatedAt: proposed.updatedAt,
    error: proposed.error,
  };
}

export function isRunFinishStatus(status: RunRecordData['status']): boolean {
  return status === 'completed' || status === 'failed' || status === 'cancelled' ||
    status === 'waiting_input' || status === 'waiting_runner';
}

/** Merge only metadata produced by this exit, preserving a current approval for the same tool. */
export function runFinishMetadataChanges(
  proposed: RunRecordData,
  current: Record<string, unknown> | undefined,
): Record<string, unknown> {
  const changes: Record<string, unknown> = {};
  // Approval creation writes its Session before the Run checkpoint. Seed that
  // relation once; a stale finisher must never replace a committed Session key.
  const approvalSessionKey = current?.approvalSessionKey ?? proposed.metadata?.approvalSessionKey;
  if (typeof approvalSessionKey === 'string' && approvalSessionKey.length > 0) {
    changes.approvalSessionKey = approvalSessionKey;
  }
  if (proposed.status === 'failed' && proposed.metadata?.failureDiagnostic !== undefined) {
    changes.failureDiagnostic = proposed.metadata.failureDiagnostic;
  }
  if (proposed.status === 'waiting_input') {
    if (proposed.metadata?.assistantItemId !== undefined) {
      changes.assistantItemId = proposed.metadata.assistantItemId;
    }
    const tool = proposed.metadata?.waitingTool;
    if (tool && typeof tool === 'object' && !Array.isArray(tool)) {
      const previous = current?.waitingTool;
      changes.waitingTool = previous && typeof previous === 'object' && !Array.isArray(previous) &&
        (previous as Record<string, unknown>).itemId === (tool as Record<string, unknown>).itemId
        ? { ...tool, ...previous }
        : tool;
    }
  }
  return changes;
}

export type StaleRunReason = 'lease_expired' | 'unleased_timeout';

export type RunStalenessCandidate = Pick<
  RunRecordData,
  'status' | 'leaseExpiresAt' | 'heartbeatAt' | 'updatedAt' | 'startedAt' | 'createdAt'
>;

export function getRunStaleReason(
  run: RunStalenessCandidate,
  now: number,
  fallbackStaleTimeoutSeconds: number,
): StaleRunReason | undefined {
  if (run.status !== 'running') {
    return undefined;
  }
  if (typeof run.leaseExpiresAt === 'number' && Number.isFinite(run.leaseExpiresAt)) {
    return run.leaseExpiresAt <= now ? 'lease_expired' : undefined;
  }
  const lastActivity = Math.max(
    run.heartbeatAt ?? 0,
    run.updatedAt ?? 0,
    run.startedAt ?? 0,
    run.createdAt ?? 0,
  );
  return lastActivity + fallbackStaleTimeoutSeconds <= now ? 'unleased_timeout' : undefined;
}

export function isRunStaleAt(
  run: RunStalenessCandidate,
  now: number,
  fallbackStaleTimeoutSeconds: number,
): boolean {
  return getRunStaleReason(run, now, fallbackStaleTimeoutSeconds) !== undefined;
}

/**
 * A Run whose delivery is owned by an execution device.
 *
 * `deliveryState`/`executionDeviceId` are derived from the committed Run
 * metadata markers (`xpodRunProjection`, `xpodRunPendingDelivery`) by the
 * authoritative store, never from ids or caller-supplied names. The device
 * executes such a Run itself, so a Pod-queue worker must not claim it,
 * rehydrate it, or write provider/assistant facts for it.
 */
export function isDeviceOwnedRun(
  run: Pick<RunRecordData, 'deliveryState' | 'executionDeviceId'>,
): boolean {
  return run.deliveryState !== undefined || run.executionDeviceId !== undefined;
}

/**
 * Only a queued Run may start a managed turn.
 *
 * A RUNNING Run may still be executing: the worker does not renew its lease
 * during a long turn, so an expired lease is not evidence that the turn
 * stopped. Re-capturing it would replay a turn that may already have produced
 * provider and tool side effects, which cannot be undone from Pod state.
 */
export function isClaimableRunStatus(status: RunRecordData['status']): boolean {
  return status === 'queued';
}

/** Why this worker must not start (or restore) a turn for a Run. */
export type RunExecutionRefusal = 'device-owned' | 'cancelled' | 'not-queued';

/**
 * Canonical admission for starting a managed turn from Pod state.
 *
 * Returns the reason the Run must be refused, or `undefined` when this worker
 * may claim it. Device ownership is decided first so a device-bound Run is
 * never described as merely mis-statused, and never replayed by the old
 * backend even when it is queued and lease-free.
 */
export function runExecutionRefusal(
  run: Pick<RunRecordData, 'status' | 'cancelRequestedAt' | 'deliveryState' | 'executionDeviceId'>,
): RunExecutionRefusal | undefined {
  if (isDeviceOwnedRun(run)) {
    return 'device-owned';
  }
  if (run.cancelRequestedAt !== undefined) {
    return 'cancelled';
  }
  if (!isClaimableRunStatus(run.status)) {
    return 'not-queued';
  }
  return undefined;
}

export function hasActiveRunLease(
  run: Pick<RunRecordData, 'leaseOwner' | 'leaseExpiresAt'>,
  now: number,
): boolean {
  return Boolean(run.leaseOwner && run.leaseExpiresAt && run.leaseExpiresAt > now);
}

/** Start an existing reservation, or atomically acquire an unreserved queued Run. */
export function canStartClaimedRun(
  run: Pick<RunRecordData, 'status' | 'startedAt' | 'cancelRequestedAt' | 'deliveryState' |
    'executionDeviceId' | 'leaseOwner' | 'leaseExpiresAt'>,
  input: Pick<RunStartInput, 'leaseOwner' | 'now' | 'acquireUntil'>,
): boolean {
  if (!Number.isSafeInteger(input.now) || typeof input.leaseOwner !== 'string' || !input.leaseOwner.trim() ||
      run.startedAt !== undefined || runExecutionRefusal(run)) return false;
  if (input.acquireUntil !== undefined) {
    return Number.isSafeInteger(input.acquireUntil) && input.acquireUntil > input.now && canClaimRun(run, input);
  }
  return run.leaseOwner === input.leaseOwner && hasActiveRunLease(run, input.now);
}

export function canClaimRun(
  run: Pick<RunRecordData,
    'status' | 'leaseOwner' | 'leaseExpiresAt' | 'cancelRequestedAt' | 'deliveryState' | 'executionDeviceId'>,
  input: {
    leaseOwner: string;
    now: number;
  },
): boolean {
  if (runExecutionRefusal(run) !== undefined) {
    return false;
  }
  // An active lease reserves the start even before RUNNING is committed. A
  // second callback from the same owner must not start another execution.
  return !hasActiveRunLease(run, input.now);
}

export function isBaseRelativeResourceId(value: string | null | undefined): value is string {
  if (!value || /^https?:\/\//.test(value) || value.startsWith('/') || value.startsWith('#')) {
    return false;
  }
  return /\.(ttl|jsonld|json)(?:#[^#]+)?$/i.test(value);
}

export function isRunResourceId(value: string | null | undefined): value is string {
  return isBaseRelativeResourceId(value)
    && /^(chat|task)\/[^/]+\/\d{4}\/\d{2}\/\d{2}\/runs\.ttl#[^#/]+$/.test(value);
}

export function deriveRunCommandProjection(runId: string | null | undefined): RunCommandProjection | undefined {
  const match = runId?.match(/^(chat|task)\/([^/]+)\/\d{4}\/\d{2}\/\d{2}\/runs\.ttl#[^#/]+$/);
  if (!match) {
    return undefined;
  }
  return {
    commandKind: match[1] as RunCommandKind,
    surfaceId: decodeURIComponent(match[2]),
  };
}

function assertLocalKey(value: string, label: string): void {
  if (value.includes('/') || value.includes('#') || /\.(ttl|jsonld|json)(?:#|$)/i.test(value)) {
    throw new Error(`${label} requires a local key: ${value}`);
  }
}

/**
 * Extracts the local template fragment for display or protocol compatibility.
 * Do not use this to turn a canonical resource id back into the durable `id`.
 */
export function extractResourceLocalId(resourceId: string): string {
  const hashIndex = resourceId.lastIndexOf('#');
  if (hashIndex >= 0 && hashIndex < resourceId.length - 1) {
    return resourceId.slice(hashIndex + 1);
  }
  const slashIndex = resourceId.lastIndexOf('/');
  return slashIndex >= 0 && slashIndex < resourceId.length - 1
    ? resourceId.slice(slashIndex + 1)
    : resourceId;
}

export function datePathFromTimestamp(timestamp: number | undefined): { yyyy: string; MM: string; dd: string } {
  const date = typeof timestamp === 'number' ? new Date(timestamp * 1000) : new Date();
  return {
    yyyy: String(date.getUTCFullYear()),
    MM: String(date.getUTCMonth() + 1).padStart(2, '0'),
    dd: String(date.getUTCDate()).padStart(2, '0'),
  };
}

export function generateRunResourceId(input: {
  key: string;
  parentKind: RunCommandKind;
  parentKey: string;
  createdAt?: number;
}): string {
  if (isBaseRelativeResourceId(input.key)) {
    throw new Error(`Run id generator requires a local key, got resource id: ${input.key}`);
  }
  assertLocalKey(input.key, 'Run id generator');
  const { yyyy, MM, dd } = datePathFromTimestamp(input.createdAt);
  return `${input.parentKind}/${input.parentKey}/${yyyy}/${MM}/${dd}/runs.ttl#${input.key}`;
}

export function generateRunStepResourceId(input: {
  key: string;
  runId?: string;
  parentKind?: RunCommandKind;
  parentKey?: string;
  createdAt?: number;
}): string {
  if (isBaseRelativeResourceId(input.key)) {
    throw new Error(`RunStep id generator requires a local key, got resource id: ${input.key}`);
  }
  assertLocalKey(input.key, 'RunStep id generator');

  if (input.runId && isRunResourceId(input.runId)) {
    const runDoc = input.runId.slice(0, input.runId.lastIndexOf('#'));
    return `${runDoc}#${input.key}`;
  }

  if (!input.parentKind || !input.parentKey) {
    throw new Error('RunStep id generator requires runId or parentKind/parentKey');
  }

  const { yyyy, MM, dd } = datePathFromTimestamp(input.createdAt);
  return `${input.parentKind}/${input.parentKey}/${yyyy}/${MM}/${dd}/runs.ttl#${input.key}`;
}

export function buildRunResourceId(input: string | {
  id: string;
  createdAt?: number;
}): string {
  const id = typeof input === 'string' ? input : input.id;
  if (!isRunResourceId(id)) {
    throw new Error(`Run id must be a complete Run resource id: ${id}`);
  }
  return id;
}

export function buildRunStepResourceId(input: string | {
  id: string;
  runId?: string;
  createdAt?: number;
}): string {
  const id = typeof input === 'string' ? input : input.id;
  if (!isRunResourceId(id)) {
    throw new Error(`RunStep id must be a complete RunStep resource id: ${id}`);
  }
  return id;
}

/** Internal stores/contexts carry selected storage bindings; identity URLs are never storage. */
export async function resolveBoundPodBaseUrl<TContext>(
  store: Pick<RunStore<TContext>, 'getPodBaseUrl'> | undefined,
  context: TContext,
): Promise<string | undefined> {
  if (store?.getPodBaseUrl) {
    const root = await store.getPodBaseUrl(context);
    if (!root) throw new Error('Authoritative Pod storage binding unavailable');
    return root.replace(/\/+$/u, '');
  }
  // Non-Pod stores retain their URN behavior without an explicit internal binding.
  const record = context as Record<string, unknown>;
  for (const key of ['podBaseUrl', 'podUrl', 'storageUrl', 'storageProviderUrl', '_cachedPodBaseUrl']) {
    const root = record?.[key];
    if (typeof root === 'string' && root.trim()) return root.trim().replace(/\/+$/u, '');
  }
  return undefined;
}

export function resolveRunUrn(runId: string): string {
  return `urn:xpod:run:${encodeURIComponent(runId)}`;
}

export function resolveDataResource(podBaseUrl: string, resourceId: string): string {
  if (/^https?:\/\//.test(resourceId)) {
    return resourceId;
  }
  const base = podBaseUrl.replace(/\/$/, '');
  const relative = resourceId.replace(/^\/+/, '');
  if (relative.startsWith('.data/')) {
    return `${base}/${relative}`;
  }
  return `${base}/.data/${relative}`;
}
