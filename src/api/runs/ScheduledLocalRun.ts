import { assertWorkerSpecificationLocation } from './WorkerSpecification';
import { createHash } from 'node:crypto';
import { TaskStatus, TaskTriggerKind } from '../tasks/schema';
import {
  buildTaskResourceId, resolveTaskResource, taskExecutionDevice, type TaskRecordData,
} from '../tasks/store';
import { formatTaskInput } from '../tasks/TaskInput';
import { parseRunnerReference } from './AgentRuntimeTypes';
import type {
  LocalRunDispatch, LocalRunDispatchReceipt, LocalRunProjectionSeed, PendingLocalRunDispatch,
} from './LocalRunDispatchStore';
import { extractResourceLocalId, generateRunResourceId, resolveDataResource } from './store';
import type { RunProjectionScope } from './RunProjectionOutbox';

export type ScheduledLocalRunOccurrence =
  | { schedule: 'cron' | 'interval'; scheduledFor: number }
  | { schedule: 'manual'; scheduledFor: number; invocationId: string }
  | { schedule: 'event'; scheduledFor: number; eventId: string; eventName: string; hasPayload: boolean };

/** Durable scheduler metadata. The execution device loads the task's body. */
export type ScheduledLocalRunReference = ScheduledLocalRunOccurrence & {
  kind: 'scheduled-task';
  taskId: string;
  targetDeviceId: string;
};

/** Only the committed Run projection comes back with a scheduled delivery. */
export type RecurringLocalRunReference = ScheduledLocalRunReference & { schedule: 'cron' | 'interval' };

export interface ScheduledLocalRunReceipt extends LocalRunDispatchReceipt {
  projection: Pick<LocalRunProjectionSeed, 'thread' | 'workspace' | 'runner' | 'createdAt' | 'specification'>;
}

export type EventLocalRunReference = Extract<ScheduledLocalRunReference, { schedule: 'event' }>;

export type ManualLocalRunReference = Extract<ScheduledLocalRunReference, { schedule: 'manual' }>;

/**
 * A device-bound one-shot Worker or SuperAgent has one stable invocation, even across a retry.
 */
export function placedOnceWorkerInvocation(
  task: Pick<TaskRecordData, 'triggerKind' | 'metadata' | 'createdAt'>,
): { id: string; at: number } | undefined {
  if (task.triggerKind !== TaskTriggerKind.ONCE || taskExecutionDevice(task) === undefined) return undefined;
  if (task.metadata?.agentRole === 'worker' && typeof task.metadata?.parentTaskId === 'string') {
    return { id: 'xpod-once-worker', at: task.createdAt };
  }
  if (task.metadata?.agentRole === 'superagent') {
    return { id: 'xpod-once-superagent', at: task.createdAt };
  }
  throw new Error('Only a placed child Worker or SuperAgent can use one-shot device admission');
}

function matchesOnceWorkerInvocation(reference: ScheduledLocalRunReference, task: TaskRecordData): boolean {
  const placed = placedOnceWorkerInvocation(task);
  return !placed || (reference.schedule === 'manual' &&
    reference.invocationId === placed.id && reference.scheduledFor === placed.at);
}

const MANUAL_LOCAL_RUN_REFERENCE_FIELDS = [
  'kind', 'schedule', 'taskId', 'targetDeviceId', 'invocationId', 'scheduledFor',
] as const;

/** Parse the complete, metadata-only manual occurrence envelope. The body is never part of it. */
export function parseManualLocalRunReference(value: unknown): ManualLocalRunReference {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Invalid manual Run reference');
  }
  const fields = Object.keys(value);
  if (fields.length !== MANUAL_LOCAL_RUN_REFERENCE_FIELDS.length ||
      fields.some(field => !(MANUAL_LOCAL_RUN_REFERENCE_FIELDS as readonly string[]).includes(field))) {
    throw new Error('Invalid manual Run reference fields');
  }
  const record = value as Record<string, unknown>;
  if (record.kind !== 'scheduled-task' || record.schedule !== 'manual' ||
      typeof record.taskId !== 'string' || typeof record.targetDeviceId !== 'string' ||
      typeof record.invocationId !== 'string' || typeof record.scheduledFor !== 'number') {
    throw new Error('Invalid manual Run reference');
  }
  const reference = record as unknown as ManualLocalRunReference;
  if (!isOccurrenceLabel(reference.targetDeviceId)) {
    throw new Error('Invalid manual Run target device');
  }
  // The shared identity contract owns the Task id, timestamp and invocation label rules.
  scheduledLocalRunIdentity(reference);
  if (reference.scheduledFor > Math.floor(Date.now() / 1000)) {
    throw new Error('Manual Run occurrence cannot be in the future');
  }
  return {
    kind: 'scheduled-task', schedule: 'manual', taskId: reference.taskId,
    targetDeviceId: reference.targetDeviceId, invocationId: reference.invocationId,
    scheduledFor: reference.scheduledFor,
  };
}

export function scheduledLocalRunIdentity(reference: ScheduledLocalRunReference): { requestId: string; runId: string } {
  if (reference.kind !== 'scheduled-task') throw new Error('Invalid scheduled Run occurrence');
  return scheduledTaskOccurrenceIdentity(reference);
}

/** Identity shared by schedulers before choosing an execution owner. */
export function scheduledTaskOccurrenceIdentity(
  reference: ScheduledLocalRunOccurrence & { taskId: string },
): { requestId: string; runId: string } {
  buildTaskResourceId(reference.taskId);
  if (!Number.isSafeInteger(reference.scheduledFor) || reference.scheduledFor < 0 ||
      !Number.isFinite(new Date(reference.scheduledFor * 1000).getTime())) {
    throw new Error('Invalid scheduled Run occurrence');
  }
  let instance: number | string;
  if (reference.schedule === 'event') {
    if (!isOccurrenceLabel(reference.eventId) || !isOccurrenceLabel(reference.eventName) || typeof reference.hasPayload !== 'boolean') {
      throw new Error('Invalid event Run occurrence');
    }
    instance = reference.eventId;
  } else if (reference.schedule === 'manual' && isOccurrenceLabel(reference.invocationId)) {
    instance = reference.invocationId;
  } else if (reference.schedule === 'cron' || reference.schedule === 'interval') {
    instance = reference.scheduledFor;
  } else {
    throw new Error('Invalid scheduled Run occurrence');
  }
  const key = createHash('sha256')
    .update(JSON.stringify([reference.taskId, reference.schedule, instance]))
    .digest('hex');
  return {
    requestId: `task-${key}`,
    runId: generateRunResourceId({
      key: `run_${key}`, parentKind: 'task', parentKey: extractResourceLocalId(reference.taskId),
      createdAt: reference.scheduledFor,
    }),
  };
}

export function scheduledTaskOccurrenceMetadataKey(requestId: string): string {
  return `xpodOccurrence_${requestId.slice('task-'.length)}`;
}

export async function acceptScheduledLocalRun(input: {
  reference: ScheduledLocalRunReference;
  scope: RunProjectionScope;
  requireOccurrenceClaim?: boolean;
  claimOccurrence?(reference: RecurringLocalRunReference, task: TaskRecordData): Promise<boolean>;
  receipt(requestId: string, scope: RunProjectionScope): Promise<ScheduledLocalRunReceipt | undefined>;
  loadTask(taskId: string): Promise<TaskRecordData>;
  loadEventPayload?(reference: EventLocalRunReference): Promise<Record<string, unknown>>;
  accept(request: LocalRunDispatch, scope: RunProjectionScope): Promise<LocalRunDispatchReceipt>;
}): Promise<ScheduledLocalRunReceipt> {
  const { reference, scope } = input;
  if (reference.targetDeviceId !== scope.deviceId) throw new Error('Scheduled Run targets another device');
  const identity = scheduledLocalRunIdentity(reference);
  const accepted = async () => {
    const receipt = await input.receipt(identity.requestId, scope);
    if (receipt && (receipt.requestId !== identity.requestId || receipt.runId !== identity.runId ||
        receipt.targetDeviceId !== scope.deviceId || receipt.projection.createdAt !== reference.scheduledFor)) {
      throw new Error('Scheduled Run does not match the accepted occurrence');
    }
    return receipt;
  };
  const previous = await accepted();
  if (previous) return previous;

  const task = await input.loadTask(reference.taskId);
  const concurrent = await accepted();
  if (concurrent) return concurrent;
  const matchesOccurrence = reference.schedule === 'manual'
    ? task.authBinding?.status === 'active' && task.authBinding.webId === scope.webId &&
      (task.status === TaskStatus.ACTIVE || task.status === TaskStatus.BLOCKED)
    : task.status === TaskStatus.ACTIVE && task.triggerKind === reference.schedule &&
      (reference.schedule === 'event' ? task.eventName === reference.eventName : task.nextRunAt === reference.scheduledFor);
  if (task.id !== reference.taskId || !matchesOccurrence || !matchesOnceWorkerInvocation(reference, task) || reference.scheduledFor > Math.floor(Date.now() / 1000)) {
    throw new Error('Scheduled Run is not the current due occurrence');
  }
  if (input.requireOccurrenceClaim && (reference.schedule === 'cron' || reference.schedule === 'interval')) {
    const claim = task.metadata?.[scheduledTaskOccurrenceMetadataKey(identity.requestId)] as
      | { taskId?: string; scheduleKind?: string; dueAt?: number; runId?: string; owner?: { kind?: string; deviceId?: string } }
      | undefined;
    const claimed = claim?.taskId === task.id && claim.scheduleKind === reference.schedule &&
      claim.dueAt === reference.scheduledFor && claim.runId === identity.runId &&
      claim.owner?.kind === 'device' && claim.owner.deviceId === scope.deviceId;
    if (!claimed && (claim !== undefined ||
        !await input.claimOccurrence?.({ ...reference, schedule: reference.schedule }, task))) {
      throw new Error('Scheduled Run occurrence is not claimed by this execution device');
    }
  }
  let body = task.prompt;
  if (reference.schedule === 'event' && reference.hasPayload) {
    if (!input.loadEventPayload) throw new Error('Event context is unavailable on the execution device');
    let eventPayload: Record<string, unknown>;
    try {
      eventPayload = await input.loadEventPayload(reference);
    } catch (error) {
      // A concurrent delivery can confirm the source event after committing this receipt.
      const committed = await accepted();
      if (committed) return committed;
      throw error;
    }
    const concurrentEvent = await accepted();
    if (concurrentEvent) return concurrentEvent;
    body = formatTaskInput(task.prompt, eventPayload);
  }
  const projection = scheduledLocalRunProjection(reference, task, scope);
  const receipt = await input.accept({
    ...identity, targetDeviceId: scope.deviceId, body,
    projection: { ...projection, task: resolveTaskResource(scope.podIri, task.id) },
  }, scope);
  return { ...receipt, projection };
}

/**
 * Project a manual occurrence into the origin's pending metadata without touching the body.
 *
 * Authorization still has to be restored by the caller; this only proves the occurrence names
 * this device, the Task it claims, the caller's owner binding and a runnable executor.
 */
export function projectPendingManualLocalRun(
  reference: ManualLocalRunReference,
  task: TaskRecordData,
  scope: RunProjectionScope,
): PendingLocalRunDispatch {
  const identity = scheduledLocalRunIdentity(reference);
  if (task.id !== reference.taskId || scope.deviceId !== reference.targetDeviceId ||
      taskExecutionDevice(task) !== reference.targetDeviceId || !matchesOnceWorkerInvocation(reference, task)) {
    throw new Error('Manual Run does not match the Task execution device');
  }
  if (task.authBinding?.status !== 'active' || task.authBinding.webId !== scope.webId) {
    throw new Error('Manual Run requires the active Task auth binding');
  }
  if (task.status !== TaskStatus.ACTIVE && task.status !== TaskStatus.BLOCKED) {
    throw new Error('Manual Run requires an active or blocked Task');
  }
  if (!parseRunnerReference(task.runner)) throw new Error('Manual Run requires a valid runner reference');
  return {
    ...identity,
    targetDeviceId: scope.deviceId,
    projection: {
      ...scheduledLocalRunProjection(reference, task, scope),
      task: resolveTaskResource(scope.podIri, task.id),
    },
  };
}

function scheduledLocalRunProjection(
  reference: Pick<ScheduledLocalRunReference, 'scheduledFor'>,
  task: Pick<TaskRecordData, 'thread' | 'workspace' | 'runner' | 'specification' | 'metadata'>,
  scope: Pick<RunProjectionScope, 'podIri' | 'deviceId'>,
): ScheduledLocalRunReceipt['projection'] {
  if (task.specification !== undefined) {
    assertWorkerSpecificationLocation(task.specification, task.workspace, scope.podIri);
    if (task.runner !== 'pi:pi' || taskExecutionDevice(task) !== scope.deviceId) {
      throw new Error('Specification tracking requires the Pi execution device');
    }
  }
  return {
    thread: resolveDataResource(scope.podIri, task.thread), workspace: task.workspace,
    runner: task.runner, createdAt: reference.scheduledFor,
    ...(task.specification !== undefined && { specification: task.specification }),
  };
}

function isOccurrenceLabel(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 256 && value === value.trim();
}
