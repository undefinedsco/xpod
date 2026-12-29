import { createHash } from 'node:crypto';
import {
  SUPERAGENT_CONTROL_SLOT,
  SUPERVISOR_CONTROL_RELATIVE_PATH,
  SUPERVISOR_REVIEWER_RELATIVE_PATH,
  type SupervisorActionKind,
  type SupervisorControllerRoute,
  type SupervisorControlResult,
  type SupervisorFence,
  type SupervisorReviewerScope,
  type SupervisorWorkerMessageStatus,
} from '@undefineds.co/xpod-client';

export {
  SUPERAGENT_CONTROL_SLOT,
  SUPERVISOR_CONTROL_RELATIVE_PATH,
  SUPERVISOR_REVIEWER_RELATIVE_PATH,
  type SupervisorActionKind,
  type SupervisorControllerRoute,
  type SupervisorControlResult,
  type SupervisorFence,
  type SupervisorReviewerScope,
  type SupervisorWorkerMessageStatus,
};

interface SupervisorWorkerMessageReference {
  runId: string;
  messageId: string;
  targetDeviceId: string;
  attemptId: string;
  senderRunId?: string;
}

type MessageAction = SupervisorWorkerMessageReference & { status: SupervisorWorkerMessageStatus };

export type SupervisorControlOperation =
  | { type: 'read' }
  | { type: 'claim'; instanceId: string; route?: SupervisorControllerRoute }
  | { type: 'read-reviewer'; scope: SupervisorReviewerScope }
  | { type: 'grant-reviewer'; from: SupervisorFence; scope: SupervisorReviewerScope }
  | { type: 'authorize-receipt'; from: SupervisorFence; actionId: string; capabilityDigest: string }
  | { type: 'record-message-status'; actionId: string; digest: string;
      status: Exclude<SupervisorWorkerMessageStatus, 'admitted'> }
  | { type: 'complete-action'; actionId: string; action: SupervisorActionKind; digest?: string }
  | { type: 'prune-completed-messages'; runId: string }
  | { type: 'verify'; actionId: string; action: SupervisorActionKind; digest: string; capabilityDigest?: string;
      messageAccess?: 'send' | 'receipt' }
  | { type: 'handoff'; from: SupervisorFence; to: string; operationId: string; route?: SupervisorControllerRoute }
  | { type: 'admit'; from: SupervisorFence; actionId: string; action: SupervisorActionKind; digest: string;
      reviewerScope?: SupervisorReviewerScope; capabilityDigest?: string; message?: SupervisorWorkerMessageReference };

export interface SupervisorWorkerMessageInput {
  parentTaskId: string;
  parentThreadId: string;
  from: SupervisorFence;
  runId: string;
  messageId: string;
  text: string;
  /** Exact Run of the signed scoped reviewer. Absent when the controller sends it. */
  reviewerRunId?: string;
  senderRunId?: string;
  capabilityDigest?: string;
}

export interface SupervisorControlInput {
  taskId: string;
  threadId: string;
  operation: SupervisorControlOperation;
}

type ControlEntry =
  | { type: 'reviewer'; id: string; from: SupervisorFence; scope: SupervisorReviewerScope }
  | { type: 'handoff'; id: string; from: SupervisorFence; to: SupervisorFence }
  | { type: 'action'; id: string; from: SupervisorFence; action: SupervisorActionKind; digest: string; capabilityDigest?: string;
      reader?: { from: SupervisorFence; digest: string }; message?: MessageAction };

interface SupervisorControlState {
  current: SupervisorFence;
  route?: SupervisorControllerRoute;
  entries: ControlEntry[];
}

const kind = /^[A-Za-z0-9_-]{1,128}$/;
const runnerPattern = /^[a-zA-Z0-9][\w.:-]{0,255}$/u;
const digestPattern = /^[a-f0-9]{64}$/;
const actions = new Set<SupervisorActionKind>(['dispatch', 'cancel', 'message', 'review']);

function normalizeRoute(route: SupervisorControllerRoute | undefined): SupervisorControllerRoute | undefined {
  if (route === undefined) return undefined;
  if (!route || typeof route !== 'object' || Array.isArray(route)) {
    throw new Error('Invalid SuperAgent controller route');
  }
  const normalized: SupervisorControllerRoute = {};
  if (route.runner !== undefined) {
    if (typeof route.runner !== 'string' || !runnerPattern.test(route.runner)) {
      throw new Error('Invalid SuperAgent controller runner');
    }
    normalized.runner = route.runner;
  }
  if (route.executionDeviceId !== undefined) {
    if (typeof route.executionDeviceId !== 'string' || !route.executionDeviceId.trim() ||
        route.executionDeviceId !== route.executionDeviceId.trim() || route.executionDeviceId.length > 256) {
      throw new Error('Invalid SuperAgent controller execution device');
    }
    normalized.executionDeviceId = route.executionDeviceId;
  }
  return Object.keys(normalized).length > 0 ? normalized : undefined;
}

function validStoredRoute(route: SupervisorControllerRoute | undefined): boolean {
  if (route === undefined) return true;
  try {
    normalizeRoute(route);
    return true;
  } catch {
    return false;
  }
}

function label(input: unknown): input is string {
  return typeof input === 'string' && kind.test(input);
}

function validFence(fence: SupervisorFence | undefined): fence is SupervisorFence {
  return !!fence && label(fence.instanceId) && Number.isSafeInteger(fence.generation) && fence.generation > 0;
}

function sameFence(left: SupervisorFence, right: SupervisorFence): boolean {
  return left.instanceId === right.instanceId && left.generation === right.generation;
}

function validReviewerScope(scope: SupervisorReviewerScope | undefined): scope is SupervisorReviewerScope {
  return typeof scope?.reviewer === 'string' && typeof scope.target === 'string' &&
    digestPattern.test(scope.reviewer) && digestPattern.test(scope.target) && scope.reviewer !== scope.target;
}

function hasReviewer(state: SupervisorControlState, scope: SupervisorReviewerScope): boolean {
  return state.entries.some(entry => entry.type === 'reviewer' && sameFence(entry.from, state.current) &&
    entry.scope.reviewer === scope.reviewer && entry.scope.target === scope.target);
}

function validDigest(value: unknown): value is string {
  return typeof value === 'string' && digestPattern.test(value);
}

function validMessageCapability(action: SupervisorActionKind, digest: unknown): boolean {
  return action === 'message' && validDigest(digest);
}

const messageProgress: Record<SupervisorWorkerMessageStatus, number> = {
  admitted: 0, queued: 1, received: 2, replied: 3, closed: 3,
};

function validMessageReference(reference: SupervisorWorkerMessageReference): boolean {
  const bounded = (value: unknown, max: number) => typeof value === 'string' &&
    value.length > 0 && value.length <= max && value === value.trim();
  return bounded(reference.runId, 2048) && label(reference.messageId) &&
    bounded(reference.targetDeviceId, 256) && bounded(reference.attemptId, 256) &&
    (reference.senderRunId === undefined || bounded(reference.senderRunId, 2048));
}

function sameMessageReference(left: SupervisorWorkerMessageReference, right: SupervisorWorkerMessageReference): boolean {
  // Inbox & receipt identity is (runId, targetDeviceId, messageId); attemptId is audit/routing metadata.
  return left.runId === right.runId && left.messageId === right.messageId &&
    left.targetDeviceId === right.targetDeviceId && left.senderRunId === right.senderRunId;
}

function validEntry(entry: ControlEntry): boolean {
  if (!entry || !label(entry.id) || !validFence(entry.from)) return false;
  switch (entry.type) {
    case 'handoff': return validFence(entry.to) && entry.to.generation === entry.from.generation + 1;
    case 'action': return actions.has(entry.action) && validDigest(entry.digest) &&
      (entry.capabilityDigest === undefined || validMessageCapability(entry.action, entry.capabilityDigest)) &&
      (entry.reader === undefined || (entry.reader !== null && validFence(entry.reader.from) && validMessageCapability(entry.action, entry.reader.digest))) &&
      (entry.message === undefined || (entry.message !== null && entry.action === 'message' && validMessageReference(entry.message) &&
        typeof entry.message.status === 'string' && Object.prototype.hasOwnProperty.call(messageProgress, entry.message.status)));
    case 'reviewer': return validReviewerScope(entry.scope);
    default: return false;
  }
}

function readStored(raw: string | undefined): SupervisorControlState | undefined {
  if (raw === undefined) return undefined;
  const state = JSON.parse(raw) as SupervisorControlState | null;
  if (!state || !validFence(state.current) || !validStoredRoute(state.route) ||
      !Array.isArray(state.entries) || !state.entries.every(validEntry)) {
    throw new Error('Malformed SuperAgent control record');
  }
  return state;
}

/** Pure decision, recomputed against the newest record after any failed conditional write. */
export function applySupervisorControl(raw: string | undefined, operation: SupervisorControlOperation): {
  result: SupervisorControlResult;
  next?: SupervisorControlState;
} {
  const state = readStored(raw);
  const current = state?.current;
  const route = state?.route;
  if (operation.type === 'read') {
    return { result: { status: 'current', current, ...(route ? { route } : {}) } };
  }

  if (operation.type === 'claim') {
    if (!label(operation.instanceId)) throw new Error('Invalid SuperAgent instance ID');
    const claimedRoute = normalizeRoute(operation.route);
    if (current) {
      return {
        result: {
          status: current.instanceId === operation.instanceId ? 'current' : 'refused',
          current,
          ...(route ? { route } : {}),
        },
      };
    }
    const claimed = { instanceId: operation.instanceId, generation: 1 };
    return {
      result: { status: 'current', current: claimed, ...(claimedRoute ? { route: claimedRoute } : {}) },
      next: { current: claimed, ...(claimedRoute ? { route: claimedRoute } : {}), entries: [] },
    };
  }

  if (operation.type === 'complete-action') {
    if (!label(operation.actionId) || !actions.has(operation.action) ||
        (operation.digest !== undefined && !validDigest(operation.digest))) {
      throw new Error('Invalid SuperAgent action completion request');
    }
    if (!state) return { result: { status: 'pruned', removed: 0 } };
    const entry = state.entries.find(candidate => candidate.id === operation.actionId);
    if (!entry) return { result: { status: 'pruned', current: state.current, removed: 0 } };
    if (entry.type !== 'action' || entry.action !== operation.action ||
        (operation.digest !== undefined && entry.digest !== operation.digest)) {
      return { result: { status: 'refused', current: state.current } };
    }
    // Message entries may only be pruned after reaching replied/closed, regardless of generation.
    if (entry.action === 'message' &&
        entry.message?.status !== 'replied' && entry.message?.status !== 'closed') {
      return { result: { status: 'refused', current: state.current } };
    }
    const nextEntries = state.entries.filter(candidate => candidate !== entry);
    return {
      result: { status: 'pruned', current: state.current, removed: 1 },
      next: { ...state, entries: nextEntries },
    };
  }

  if (operation.type === 'prune-completed-messages') {
    if (typeof operation.runId !== 'string' || !operation.runId.trim() || operation.runId.length > 2048) {
      throw new Error('Invalid SuperAgent message pruning run ID');
    }
    if (!state) return { result: { status: 'pruned', removed: 0 } };
    const nextEntries = state.entries.filter(entry => !(
      entry.type === 'action' &&
      entry.action === 'message' &&
      entry.message?.runId === operation.runId &&
      (entry.message.status === 'replied' || entry.message.status === 'closed')
    ));
    const removed = state.entries.length - nextEntries.length;
    if (removed === 0) return { result: { status: 'pruned', current: state.current, removed: 0 } };
    return {
      result: { status: 'pruned', current: state.current, removed },
      next: { ...state, entries: nextEntries },
    };
  }

  // A device may deliver an already admitted action even after the leader
  // changes. This path gives no authority to create another action.
  if (operation.type === 'verify') {
    const action = state?.entries.find(entry => entry.id === operation.actionId);
    if (state && action?.type === 'action' &&
        action.action === operation.action && action.digest === operation.digest &&
        (operation.capabilityDigest === undefined ||
          (validMessageCapability(operation.action, operation.capabilityDigest) &&
            (action.capabilityDigest === operation.capabilityDigest ||
              (operation.messageAccess === 'receipt' && action.reader?.digest === operation.capabilityDigest &&
                sameFence(action.reader.from, state.current)))))) {
      return { result: { status: 'verified', current: state.current, accepted: action.from } };
    }
    return { result: { status: 'refused', current } };
  }

  if (operation.type === 'record-message-status') {
    const entry = state?.entries.find(candidate => candidate.id === operation.actionId);
    if (!state || entry?.type !== 'action' || entry.action !== 'message' || entry.digest !== operation.digest ||
        typeof operation.status !== 'string' || !Object.prototype.hasOwnProperty.call(messageProgress, operation.status)) {
      return { result: { status: 'refused', current } };
    }
    const result = { status: 'verified' as const, current: state.current, accepted: entry.from };
    if (!entry.message || messageProgress[entry.message.status] >= messageProgress[operation.status]) return { result };
    const message = { ...entry.message, status: operation.status };
    return {
      result, next: { ...state, entries: state.entries.map(candidate => candidate === entry ? { ...entry, message } : candidate) },
    };
  }

  if (operation.type === 'authorize-receipt') {
    if (!state || !validFence(operation.from) || !sameFence(state.current, operation.from) ||
        !label(operation.actionId) || !validMessageCapability('message', operation.capabilityDigest)) {
      return { result: { status: 'refused', current } };
    }
    const entry = state.entries.find(candidate => candidate.id === operation.actionId);
    if (entry?.type !== 'action' || entry.action !== 'message') return { result: { status: 'refused', current } };
    const result = {
      status: 'receipt-authorized' as const, current: state.current,
      digest: entry.digest, messageStatus: entry.message?.status,
    };
    if (entry.reader?.digest === operation.capabilityDigest && sameFence(entry.reader.from, operation.from)) return { result };
    return {
      result,
      next: {
        ...state,
        entries: state.entries.map(candidate => candidate === entry
          ? { ...entry, reader: { from: operation.from, digest: operation.capabilityDigest } } : candidate),
      },
    };
  }

  if (operation.type === 'read-reviewer' || operation.type === 'grant-reviewer') {
    if (!validReviewerScope(operation.scope)) throw new Error('Invalid SuperAgent reviewer scope');
    if (!state) return { result: { status: 'refused' } };
    if (operation.type === 'read-reviewer') {
      return { result: { status: hasReviewer(state, operation.scope) ? 'current' : 'refused', current: state.current } };
    }
    if (!validFence(operation.from) || !sameFence(operation.from, state.current)) {
      return { result: { status: 'refused', current: state.current } };
    }
    const result = { status: 'current' as const, current: state.current };
    if (hasReviewer(state, operation.scope)) return { result };
    const id = createHash('sha256').update(JSON.stringify([
      'reviewer', state.current.generation, operation.scope.reviewer, operation.scope.target,
    ])).digest('hex');
    const grant: ControlEntry = { type: 'reviewer', id, from: state.current, scope: operation.scope };
    return { result, next: { ...state, entries: [...state.entries, grant] } };
  }

  if (!validFence(operation.from)) throw new Error('Invalid SuperAgent ownership generation');
  const id = operation.type === 'handoff' ? operation.operationId : operation.actionId;
  if (!label(id) || (operation.type === 'handoff'
    ? !label(operation.to) || operation.to === operation.from.instanceId
    : !actions.has(operation.action) || !validDigest(operation.digest))) {
    throw new Error('Invalid SuperAgent control operation');
  }
  if (!state) return { result: { status: 'refused' } };
  if (operation.type === 'admit' && operation.capabilityDigest !== undefined &&
      !validMessageCapability(operation.action, operation.capabilityDigest)) {
    return { result: { status: 'refused', current } };
  }
  if (operation.type === 'admit' && operation.message &&
      (operation.action !== 'message' || !validMessageReference(operation.message))) {
    return { result: { status: 'refused', current } };
  }
  if (operation.type === 'admit' && operation.reviewerScope !== undefined &&
      (operation.action !== 'message' || !validReviewerScope(operation.reviewerScope) ||
        !sameFence(state.current, operation.from) || !hasReviewer(state, operation.reviewerScope))) {
    return { result: { status: 'refused', current } };
  }
  const prior = state.entries.find(entry => entry.id === id);
  if (prior) {
    if (!sameFence(prior.from, operation.from)) return { result: { status: 'refused', current } };
    if (operation.type === 'handoff' && prior.type === 'handoff' && operation.to === prior.to.instanceId) {
      return { result: { status: 'handed-off', current: state.current, granted: prior.to, ...(route ? { route } : {}) } };
    }
    if (operation.type === 'admit' && prior.type === 'action' &&
        operation.action === prior.action && operation.digest === prior.digest &&
        operation.capabilityDigest === prior.capabilityDigest &&
        (!prior.message || (operation.message && sameMessageReference(prior.message, operation.message)))) {
      return { result: { status: 'duplicate', current: state.current, accepted: prior.from } };
    }
    return { result: { status: 'refused', current } };
  }
  if (!sameFence(state.current, operation.from)) return { result: { status: 'refused', current } };

  if (operation.type === 'handoff') {
    if (state.current.generation === Number.MAX_SAFE_INTEGER) throw new Error('SuperAgent ownership generation exhausted');
    const nextRoute = normalizeRoute(operation.route);
    const granted = { instanceId: operation.to, generation: state.current.generation + 1 };
    // Prune expired old-generation reviewer grants and keep only the latest handoff pointer,
    // while preserving every still-unfinished action entry from any generation.
    const retainedEntries = state.entries.filter(entry => {
      if (entry.type === 'reviewer' && entry.from.generation < granted.generation) return false;
      if (entry.type === 'handoff') return false;
      return true;
    });
    return {
      result: { status: 'handed-off', current: granted, granted, ...(nextRoute ? { route: nextRoute } : {}) },
      next: {
        current: granted,
        ...(nextRoute ? { route: nextRoute } : {}),
        entries: [...retainedEntries, { type: 'handoff', id, from: operation.from, to: granted }],
      },
    };
  }
  return {
    result: { status: 'admitted', current: state.current, accepted: operation.from },
    next: { ...state, entries: [...state.entries, {
      type: 'action', id, from: operation.from, action: operation.action, digest: operation.digest,
      ...(operation.capabilityDigest ? { capabilityDigest: operation.capabilityDigest } : {}),
      ...(operation.message ? { message: { ...operation.message, status: 'admitted' as const } } : {}),
    }] },
  };
}
