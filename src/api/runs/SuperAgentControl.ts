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
  type SupervisorReviewReceipt,
  type SupervisorReviewOpinion,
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
  type SupervisorReviewReceipt,
  type SupervisorReviewOpinion,
  type SupervisorWorkerMessageStatus,
};

export function supervisorInstance(runId: string): string {
  return createHash('sha256').update(`superagent-run:${runId}`, 'utf8').digest('hex');
}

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
  | { type: 'renew'; from: SupervisorFence }
  | { type: 'read-recovery'; from: SupervisorFence }
  | { type: 'reconcile'; from: SupervisorFence; journalDigest: string }
  | { type: 'recover-legacy'; from: SupervisorFence; instanceId: string; route?: SupervisorControllerRoute }
  | { type: 'claim'; instanceId: string; route?: SupervisorControllerRoute }
  | { type: 'read-reviewer'; scope: SupervisorReviewerScope }
  | { type: 'grant-reviewer'; from: SupervisorFence; scope: SupervisorReviewerScope; evidenceDigest?: string }
  | { type: 'inspect-review'; from: SupervisorFence; scope: SupervisorReviewerScope; evidenceDigest: string }
  | { type: 'record-opinion'; from: SupervisorFence; scope: SupervisorReviewerScope; evidenceDigest: string;
      opinion: SupervisorReviewOpinion; summary: string }
  | { type: 'commit-review'; from: SupervisorFence; scope: SupervisorReviewerScope; evidenceDigest: string;
      decisionDigest: string; reportId: string }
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

type ReviewEntry = SupervisorReviewReceipt & { type: 'review'; id: string; from: SupervisorFence };

type ControlEntry =
  | ReviewEntry
  | { type: 'reviewer'; id: string; from: SupervisorFence; scope: SupervisorReviewerScope }
  | { type: 'handoff'; id: string; from: SupervisorFence; to: SupervisorFence }
  | { type: 'action'; id: string; from: SupervisorFence; action: SupervisorActionKind; digest: string; capabilityDigest?: string;
      reader?: { from: SupervisorFence; digest: string }; message?: MessageAction };

interface SupervisorControlState {
  current: SupervisorFence;
  route?: SupervisorControllerRoute;
  leaseExpiresAt?: Date;
  recoveryPending?: boolean;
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
    case 'review': return validReviewEntry(entry);
    default: return false;
  }
}

export const SUPERVISOR_RENEW_INTERVAL_MS = 30_000;
export const SUPERVISOR_LEASE_MS = 120_000;

function nextGeneration(current: SupervisorFence, instanceId: string): SupervisorFence {
  if (current.generation === Number.MAX_SAFE_INTEGER) throw new Error('SuperAgent ownership generation exhausted');
  return { instanceId, generation: current.generation + 1 };
}

function leaseView(state: SupervisorControlState | undefined, now: Date) {
  if (!state?.leaseExpiresAt) return {};
  return {
    leaseExpiresAt: state.leaseExpiresAt.toISOString(),
    expired: state.leaseExpiresAt.getTime() <= now.getTime(),
    recoveryPending: state.recoveryPending === true,
  };
}

function recoveryJournal(state: SupervisorControlState) {
  const pendingActions = state.entries.flatMap(entry => entry.type === 'action' ? [{
    actionId: entry.id, action: entry.action, digest: entry.digest, from: entry.from,
  }] : []);
  // Include message progress and independent review state in the fingerprint,
  // never review content in the public recovery list. Any journal change
  // invalidates the snapshot used to reconcile a successor.
  const entries = state.entries.filter(entry => entry.type === 'action' || entry.type === 'review');
  const journalDigest = createHash('sha256').update(JSON.stringify([state.current, entries])).digest('hex');
  return { pendingActions, journalDigest };
}

function readStored(raw: string | undefined): SupervisorControlState | undefined {
  if (raw === undefined) return undefined;
  const fields = JSON.parse(raw) as (Omit<SupervisorControlState, 'leaseExpiresAt'> & { leaseExpiresAt?: string }) | null;
  if (!fields || !validFence(fields.current) || !validStoredRoute(fields.route) ||
      !Array.isArray(fields.entries) || !fields.entries.every(validEntry) ||
      (fields.recoveryPending !== undefined && typeof fields.recoveryPending !== 'boolean')) {
    throw new Error('Malformed SuperAgent control record');
  }
  const { leaseExpiresAt: stamp, ...state } = fields;
  if (stamp === undefined) {
    if (state.recoveryPending) throw new Error('Recovery requires a controller lease');
    return state;
  }
  const leaseExpiresAt = new Date(stamp);
  if (typeof stamp !== 'string' || !Number.isFinite(leaseExpiresAt.getTime()) || leaseExpiresAt.toISOString() !== stamp) {
    throw new Error('Malformed SuperAgent lease expiry');
  }
  return { ...state, leaseExpiresAt };
}

/** Recompute the decision and its time against each fresh conditional-write snapshot. */
export function applySupervisorControl(raw: string | undefined, operation: SupervisorControlOperation, now = new Date()): {
  result: SupervisorControlResult;
  next?: SupervisorControlState;
} {
  if (!Number.isFinite(now.getTime())) throw new Error('Invalid SuperAgent server time');
  const state = readStored(raw);
  const current = state?.current;
  const route = state?.route;
  const view = leaseView(state, now);
  const refused = { result: { status: 'refused' as const, current } };
  const present = (source?: SupervisorControlState) => ({
    status: 'current' as const, current: source?.current,
    ...(source?.route ? { route: source.route } : {}), ...leaseView(source, now),
  });
  const expiresAt = () => new Date(now.getTime() + SUPERVISOR_LEASE_MS);
  if (operation.type === 'read') return { result: present(state) };

  if (operation.type === 'claim' || operation.type === 'recover-legacy') {
    if (!label(operation.instanceId)) throw new Error('Invalid SuperAgent instance ID');
    const claimedRoute = normalizeRoute(operation.route);
    if (operation.type === 'recover-legacy') {
      // No implicit timeout can be derived from a legacy journal. The signed
      // successor must name exactly the owner and generation it is replacing.
      if (!state || state.leaseExpiresAt || !validFence(operation.from) ||
          !sameFence(state.current, operation.from) || state.current.instanceId === operation.instanceId) return refused;
    } else if (state) {
      if (state.current.instanceId === operation.instanceId) {
        return view.expired ? refused : { result: present(state) };
      }
      if (!view.expired) return refused;
    }
    const next: SupervisorControlState = {
      current: state ? nextGeneration(state.current, operation.instanceId) : { instanceId: operation.instanceId, generation: 1 },
      ...(claimedRoute ? { route: claimedRoute } : {}),
      leaseExpiresAt: expiresAt(),
      recoveryPending: Boolean(state),
      // Old reviewer grants and handoff routes expire with their owner.
      entries: state ? state.entries.filter(entry => entry.type === 'action' || entry.type === 'review') : [],
    };
    return { result: present(next), next };
  }

  if (operation.type === 'renew' || operation.type === 'read-recovery' || operation.type === 'reconcile') {
    if (!state || !validFence(operation.from) || !sameFence(state.current, operation.from) || view.expired) return refused;
    if (operation.type === 'renew') {
      const leaseExpiresAt = expiresAt();
      if (state.leaseExpiresAt && leaseExpiresAt <= state.leaseExpiresAt) return { result: present(state) };
      const next = { ...state, leaseExpiresAt, recoveryPending: state.recoveryPending === true };
      return { result: present(next), next };
    }
    if (!state.recoveryPending) return refused;
    const journal = recoveryJournal(state);
    if (operation.type === 'read-recovery') return { result: { ...present(state), ...journal } };
    if (operation.journalDigest !== journal.journalDigest) return refused;
    const next = { ...state, recoveryPending: false };
    return { result: present(next), next };
  }

  // Already authorized Worker receipts and completion bookkeeping survive
  // ownership changes. New controller decisions require a live, reconciled lease.
  if ((view.expired || state?.recoveryPending) &&
      !(operation.type === 'record-message-status' || operation.type === 'prune-completed-messages' ||
        operation.type === 'complete-action' || (operation.type === 'verify' && operation.action === 'message'))) {
    return refused;
  }

  if (operation.type === 'complete-action') {
    if (!label(operation.actionId) || !actions.has(operation.action) ||
        (operation.digest !== undefined && !validDigest(operation.digest))) {
      throw new Error('Invalid SuperAgent action completion request');
    }
    if (!state) return { result: { status: 'pruned', removed: 0 } };
    const entry = state.entries.find(candidate => candidate.type !== 'review' && candidate.id === operation.actionId);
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
    const action = state?.entries.find(entry => entry.type !== 'review' && entry.id === operation.actionId);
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
    const entry = state?.entries.find(candidate => candidate.type !== 'review' && candidate.id === operation.actionId);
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
    const entry = state.entries.find(candidate => candidate.type !== 'review' && candidate.id === operation.actionId);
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

  if (operation.type === 'inspect-review' || operation.type === 'record-opinion' || operation.type === 'commit-review' ||
      (operation.type === 'grant-reviewer' && operation.evidenceDigest !== undefined)) {
    return applyReview(state, operation, now);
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
  const prior = state.entries.find(entry => entry.type !== 'review' && entry.id === id);
  if (prior) {
    // A reconciled current controller may resume the exact admitted work key.
    // Its original fence and content remain immutable in the journal.
    const resumeDispatch = operation.type === 'admit' && operation.action === 'dispatch' &&
      prior.type === 'action' && prior.action === 'dispatch' && sameFence(operation.from, state.current);
    if (!resumeDispatch && !sameFence(prior.from, operation.from)) return { result: { status: 'refused', current } };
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
    const nextRoute = normalizeRoute(operation.route);
    const granted = nextGeneration(state.current, operation.to);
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
        leaseExpiresAt: expiresAt(),
        recoveryPending: false,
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

/** Review candidates expire on the server clock; retries do not extend their lifetime. */
export const SUPERVISOR_REVIEW_TTL_MS = 300_000;

function validReviewEntry(entry: ReviewEntry): boolean {
  const hasOpinion = entry.opinion !== undefined || entry.summary !== undefined;
  const hasDecision = entry.reportId !== undefined || entry.decisionDigest !== undefined || entry.decidedAt !== undefined;
  return validReviewerScope(entry.scope) && validDigest(entry.evidenceDigest) &&
    validReviewTimestamp(entry.expiresAt) &&
    (!hasOpinion || (validOpinion(entry.opinion) && validSummary(entry.summary))) &&
    (!hasDecision || (hasOpinion && validDigest(entry.decisionDigest) && validReportId(entry.reportId) && validReviewTimestamp(entry.decidedAt)));
}

function validOpinion(value: unknown): value is SupervisorReviewOpinion {
  return value === 'approved' || value === 'rejected' || value === 'change_requested';
}

function validSummary(value: unknown): value is string {
  return typeof value === 'string' && !!value.trim() && value.length <= 16_384;
}

function validReportId(value: unknown): value is string {
  return typeof value === 'string' && !!value.trim() && value === value.trim() && value.length <= 2048;
}

function reviewReceipt(entry: ReviewEntry): SupervisorReviewReceipt {
  const { type: _type, id: _id, from: _from, ...receipt } = entry;
  return receipt;
}

function applyReview(
  state: SupervisorControlState | undefined,
  operation: Extract<SupervisorControlOperation, { type: 'grant-reviewer' | 'inspect-review' | 'record-opinion' | 'commit-review' }>,
  now: Date,
): { result: SupervisorControlResult; next?: SupervisorControlState } {
  const refused = { result: { status: 'refused' as const, current: state?.current } };
  if (!validReviewerScope(operation.scope) || !validDigest(operation.evidenceDigest) ||
      !Number.isFinite(now.getTime())) throw new Error('Invalid SuperAgent independent review');
  if (operation.type === 'record-opinion' && (!validOpinion(operation.opinion) || !validSummary(operation.summary))) {
    throw new Error('Invalid SuperAgent review opinion');
  }
  if (operation.type === 'commit-review' && (!validDigest(operation.decisionDigest) || !validReportId(operation.reportId))) {
    throw new Error('Invalid SuperAgent review decision');
  }
  if (!state || !validFence(operation.from) || !sameFence(state.current, operation.from)) return refused;
  const reviews = state.entries.filter((entry): entry is ReviewEntry =>
    entry.type === 'review' && entry.scope.target === operation.scope.target);
  const latest = reviews[reviews.length - 1];
  const sameEvidence = latest?.evidenceDigest === operation.evidenceDigest;
  const sameScope = sameEvidence && latest.scope.reviewer === operation.scope.reviewer;
  const active = latest && sameFence(latest.from, state.current) && Date.parse(latest.expiresAt) > now.getTime();
  const success = (entry: ReviewEntry) => ({
    result: { status: 'current' as const, current: state.current, review: reviewReceipt(entry) },
  });
  if (operation.type === 'grant-reviewer') {
    if (sameScope && (latest.decisionDigest || active)) return success(latest);
    if (sameEvidence && (latest.decisionDigest || active)) return refused;
    // A superseded evidence snapshot or candidate cannot be revived by a delayed retry (ABA).
    if (reviews.some(entry => entry.evidenceDigest === operation.evidenceDigest &&
        (!sameEvidence || entry.scope.reviewer === operation.scope.reviewer))) return refused;
    const entry: ReviewEntry = {
      type: 'review',
      id: createHash('sha256').update(JSON.stringify(['review', operation.scope.target,
        operation.evidenceDigest, operation.scope.reviewer, state.current.generation])).digest('hex'),
      from: state.current, scope: { ...operation.scope }, evidenceDigest: operation.evidenceDigest,
      expiresAt: new Date(now.getTime() + SUPERVISOR_REVIEW_TTL_MS).toISOString(),
    };
    return { ...success(entry), next: { ...state, entries: [...state.entries, entry] } };
  }
  if (!sameScope || !latest) return refused;
  // Completed receipts survive controller handoff and timeout; only the current controller may retrieve/retry them.
  if (latest.decisionDigest) {
    if (operation.type === 'commit-review' &&
        (operation.decisionDigest !== latest.decisionDigest || operation.reportId !== latest.reportId)) return refused;
    if (operation.type === 'record-opinion' &&
        (operation.opinion !== latest.opinion || operation.summary !== latest.summary)) return refused;
    return success(latest);
  }
  if (!active) return refused;
  if (operation.type === 'inspect-review') return success(latest);
  let updated: ReviewEntry;
  if (operation.type === 'record-opinion') {
    if (latest.opinion) return operation.opinion === latest.opinion && operation.summary === latest.summary
      ? success(latest) : refused;
    updated = { ...latest, opinion: operation.opinion, summary: operation.summary };
  } else {
    if (!latest.opinion) return refused;
    updated = { ...latest, reportId: operation.reportId, decisionDigest: operation.decisionDigest, decidedAt: now.toISOString() };
  }
  return { ...success(updated), next: { ...state, entries: state.entries.map(entry => entry === latest ? updated : entry) } };
}

function validReviewTimestamp(value: unknown): value is string {
  return typeof value === 'string' && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;
}
