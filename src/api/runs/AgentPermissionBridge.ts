import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import {
  OWNER_PERMISSION_WAIT_MS, type AcpPermissionBridge, type AcpPermissionOutcome, type AcpPermissionRequest,
} from '../chatkit/runtime/AcpAgentRuntime';
import type { ApprovalDetailStore } from './ApprovalDetailStore';
import type { ApprovalJudge } from './ApprovalJudge';
import { buildApprovalDetail, type ApprovalDetail } from './ApprovalRequestDetail';
import { buildDecisionMaterial } from './DecisionMaterial';
import { DelegatedApproval } from './DelegatedApproval';
import type { LocalPendingApproval } from './PiDurableToolRecovery';
import type { RunApprovalSource } from './RunApprovalDelivery';

const POLL_MS = 1_000;
/** An owner who did not answer at once is probably away, so the Pod is read less often from then on. */
const PROMPT_ANSWER_MS = 5 * 60_000;
const AWAY_POLL_MS = 5_000;
const RECEIPT_MS = 15_000;
const CANCELLED: AcpPermissionOutcome = { outcome: 'cancelled' };
const ACTIONS = new Map<string, string>([
  ['read', 'Read'], ['edit', 'Edit'], ['delete', 'Delete'], ['move', 'Move'],
  ['search', 'Search'], ['execute', 'Execute'], ['fetch', 'Fetch'],
]);
/**
 * Tool arguments with which an executor asks to widen its own sandbox for one
 * call. Their values (such as a "full access" mode) describe the executor's
 * sandbox, not Xpod's, so they are never shown as the reason.
 */
const SANDBOX_ESCALATION_FIELDS = [ 'sandbox_permissions' ] as const;

interface AgentPermissionOptions {
  attemptId: string;
  target: string;
  deviceSignal: AbortSignal;
  resolveSource(signal: AbortSignal): Promise<RunApprovalSource | undefined>;
  setWaiting(waiting: boolean): void;
  approvalMs?: number;
  pollMs?: number;
  /**
   * The device's private store for the full request detail, kept only while
   * the request is open. Without it the owner sees the fixed Pod wording only.
   */
  detail?: { runId: string; store: Pick<ApprovalDetailStore, 'put' | 'delete'> };
  /** The owner's assistant, which decides a request the owner leaves to it. Without it only the owner answers. */
  assistant?: { judge: ApprovalJudge; goal: string };
}

/**
 * Delivers a decision only to the ACP prompt that requested it: the owner's own,
 * read from the Pod, or the assistant's, which only this device makes. A decision
 * in the Pod that names anybody but the owner is never taken as an answer.
 */
export function createAgentPermissionBridge(options: AgentPermissionOptions): AcpPermissionBridge {
  const { attemptId, deviceSignal, pollMs = POLL_MS } = options;
  // By approval ID: a turn that resumes after a sign-in restarts its request numbers.
  const seen = new Set<string>();
  const awaitingWrite = new WeakMap<AcpPermissionRequest, string>();
  let pending = 0;
  let publication = Promise.resolve();

  return {
    async requestPermission(request, promptSignal) {
      const allow = request.options.filter(option => option.kind === 'allow_once');
      if (allow.length !== 1 || request.options.filter(option => option.optionId === allow[0].optionId).length !== 1 ||
          seen.has(approvalIdFor(request, attemptId)) || promptSignal.aborted || deviceSignal.aborted) return CANCELLED;
      seen.add(approvalIdFor(request, attemptId));
      const approvalMs = options.approvalMs ?? OWNER_PERMISSION_WAIT_MS;
      const signal = AbortSignal.any([promptSignal, deviceSignal, AbortSignal.timeout(approvalMs)]);
      const createdAt = Date.now();
      // Stored before the Pod record exists, so the owner never sees a request whose detail is not yet readable.
      const detail = requestDetail(request);
      const detailStore = options.detail && detail && storeDetail(options.detail, detail, approvalIdFor(request, attemptId), attemptId, createdAt + approvalMs);
      const material = detail && buildDecisionMaterial(detail);
      const approval = pendingApproval(request, attemptId, options.target, createdAt, approvalMs, detailStore !== undefined);
      if (++pending === 1) options.setWaiting(true);
      let published = false;
      let recorded = false;
      let delegated: DelegatedApproval | undefined;
      // Ends the assistant's judging together with the request.
      const settled = new AbortController();
      const answer = (outcome: 'approved' | 'rejected'): AcpPermissionOutcome => {
        awaitingWrite.set(request, approval.approvalId);
        // ACP: a refusal is a selected reject option so the agent can tell it from a cancelled
        // turn. `cancelled` is only for turn cancellation, expiry and requests offering no reject.
        return outcome === 'approved' ? { outcome: 'selected', optionId: allow[0].optionId } : rejectionOutcome(request);
      };
      try {
        while (!signal.aborted) {
          try {
            const source = await options.resolveSource(signal);
            signal.throwIfAborted();
            if (source) {
              if (!published) {
                // Concurrent requests on one Run share its Approval Session.
                // Serialize creation without holding the queue during owner input.
                const write = publication.then(() => {
                  signal.throwIfAborted();
                  return source.publishPending(approval, signal);
                });
                publication = write.catch(() => undefined);
                await write;
                published = true;
              }
              if (material && source.delegation && !recorded) {
                // The owner can answer without it; the assistant cannot.
                recorded = await source.delegation.record(approval.approvalId, material, signal).then(() => true, () => false);
              }
              const decisions = await source.feed.listDecided(attemptId, signal);
              const decision = decisions.find(item => item.attemptId === attemptId && item.approvalId === approval.approvalId)?.decision;
              if (decision && !signal.aborted && Date.now() < approval.expiresAt) {
                if (decision.outcome === 'expired' || decision.decidedAt === undefined ||
                    decision.decidedAt < createdAt || decision.decidedAt >= approval.expiresAt) return CANCELLED;
                return answer(decision.outcome);
              }
              if (options.assistant && material && recorded && source.delegation) {
                delegated ??= new DelegatedApproval({ ...options.assistant, material, approvalId: approval.approvalId,
                  signal: AbortSignal.any([ signal, settled.signal ]) });
                const decided = await delegated.step(source.delegation, signal);
                // Written already, so it is the answer even if the prompt's time ends now.
                if (decided) return answer(decided);
              }
            }
          } catch {
            // Authorization or Pod I/O may return while this same request is live.
            // Re-resolve authority on the next poll without changing the approval ID.
          }
          const wait = Date.now() - createdAt < PROMPT_ANSWER_MS ? pollMs : Math.max(pollMs, AWAY_POLL_MS);
          await delay(wait, undefined, { signal }).catch(() => undefined);
        }
        // Approval timeout (approvalMs), prompt closure or device abort:
        // nobody decided, so this stays `cancelled` rather than reading as an owner refusal.
        return CANCELLED;
      } finally {
        settled.abort();
        // Decided, expired or cancelled: the private detail ends with the request.
        if (detailStore) {
          try {
            detailStore.delete(approval.approvalId);
          } catch {
            // The attempt's end and the next device start remove it as well.
          }
        }
        if (--pending === 0) options.setWaiting(false);
      }
    },
    async responseWritten(request) {
      const approvalId = awaitingWrite.get(request);
      if (!approvalId) return;
      awaitingWrite.delete(request);
      const receipt = { approvalId, attemptId, status: 'delivered' as const, at: Date.now() };
      const signal = AbortSignal.any([deviceSignal, AbortSignal.timeout(RECEIPT_MS)]);
      while (!signal.aborted) {
        try {
          const source = await options.resolveSource(signal);
          signal.throwIfAborted();
          if (source) {
            await source.receipts.writeDeliveryReceipt(receipt, signal);
            return;
          }
        } catch {
          // Retry only the scoped receipt. A permission response is never resent.
        }
        await delay(pollMs, undefined, { signal }).catch(() => undefined);
      }
    },
  };
}

/** A request whose detail cannot be built still reaches the owner, with the fixed wording only. */
function requestDetail(request: AcpPermissionRequest): ApprovalDetail | undefined {
  try {
    return buildApprovalDetail(request);
  } catch {
    return undefined;
  }
}

/** Keep the private detail of one request on the device. One that cannot be stored is not announced. */
function storeDetail(target: NonNullable<AgentPermissionOptions['detail']>, detail: ApprovalDetail, approvalId: string,
  attemptId: string, expiresAt: number): Pick<ApprovalDetailStore, 'delete'> | undefined {
  try {
    target.store.put({ approvalId, runId: target.runId, attemptId, detail, expiresAt });
    return target.store;
  } catch {
    return undefined;
  }
}

function toolCallFields(request: AcpPermissionRequest) {
  const toolCall = request.toolCall as { toolCallId?: unknown; kind?: unknown; rawInput?: unknown } | undefined;
  return {
    toolCallId: typeof toolCall?.toolCallId === 'string' ? toolCall.toolCallId : null,
    kind: typeof toolCall?.kind === 'string' ? toolCall.kind : undefined,
    rawInput: toolCall?.rawInput,
  };
}

function approvalIdFor(request: AcpPermissionRequest, attemptId: string): string {
  const { toolCallId, kind } = toolCallFields(request);
  return createHash('sha256')
    .update(JSON.stringify([attemptId, request.sessionId, request.requestId, toolCallId, kind]))
    .digest('hex');
}

/**
 * reject_once keeps the refusal scoped to this request. reject_always is never
 * chosen: it could persist a native permission preference the owner did not set.
 */
function rejectionOutcome(request: AcpPermissionRequest): AcpPermissionOutcome {
  const reject = request.options.find(option => option.kind === 'reject_once');
  return reject ? { outcome: 'selected', optionId: reject.optionId } : CANCELLED;
}

function pendingApproval(request: AcpPermissionRequest, attemptId: string, target: string,
  createdAt: number, approvalMs: number, deviceDetail: boolean): LocalPendingApproval {
  const { kind, rawInput } = toolCallFields(request);
  const operation = (kind === undefined ? undefined : ACTIONS.get(kind)) ?? 'Run tool';
  return {
    approvalId: approvalIdFor(request, attemptId), target, action: `urn:xpod:acp:permission:${operation.toLowerCase().replace(' ', '-')}`, risk: 'high',
    description: approvalDescription(operation, rawInput, request.outerSandbox === true, deviceDetail),
    createdAt, expiresAt: createdAt + approvalMs,
  };
}

/** Fixed wording only: no tool argument, output or local path enters the Pod record. */
function approvalDescription(operation: string, rawInput: unknown, outerSandbox: boolean, deviceDetail: boolean): string {
  const escalates = typeof rawInput === 'object' && rawInput !== null &&
    SANDBOX_ESCALATION_FIELDS.some(field => (rawInput as Record<string, unknown>)[field] !== undefined);
  return [
    `${operation} using the current external agent's tool. Approval is valid for this request only.`,
    ...(escalates ? [ 'The executor\'s own sandbox is unavailable here, so it asks before running this.' ] : []),
    ...(outerSandbox ? [ 'Xpod\'s outer OS sandbox remains in effect (外层沙箱仍然有效).' ] : []),
    ...(deviceDetail ? [ 'Details are available on the execution device (详情请在执行设备上查看).' ] : []),
  ].join(' ');
}
