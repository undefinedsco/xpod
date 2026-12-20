import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type {
  AcpPermissionBridge, AcpPermissionOutcome, AcpPermissionRequest,
} from '../chatkit/runtime/AcpAgentRuntime';
import type { LocalPendingApproval } from './PiDurableToolRecovery';
import type { RunApprovalSource } from './RunApprovalDelivery';

const POLL_MS = 1_000;
const APPROVAL_MS = 4 * 60_000;
const RECEIPT_MS = 15_000;
const CANCELLED: AcpPermissionOutcome = { outcome: 'cancelled' };
const ACTIONS = new Map<string, string>([
  ['read', 'Read'], ['edit', 'Edit'], ['delete', 'Delete'], ['move', 'Move'],
  ['search', 'Search'], ['execute', 'Execute'], ['fetch', 'Fetch'],
]);

interface AgentPermissionOptions {
  attemptId: string;
  target: string;
  deviceSignal: AbortSignal;
  resolveSource(signal: AbortSignal): Promise<RunApprovalSource | undefined>;
  setWaiting(waiting: boolean): void;
  approvalMs?: number;
  pollMs?: number;
}

/** Delivers explicit owner decisions only to the ACP prompt that requested them. */
export function createAgentPermissionBridge(options: AgentPermissionOptions): AcpPermissionBridge {
  const { attemptId, deviceSignal, pollMs = POLL_MS } = options;
  const seen = new Set<string | number>();
  const awaitingWrite = new WeakMap<AcpPermissionRequest, string>();
  let pending = 0;
  let publication = Promise.resolve();

  return {
    async requestPermission(request, promptSignal) {
      const allow = request.options.filter(option => option.kind === 'allow_once');
      if (allow.length !== 1 || request.options.filter(option => option.optionId === allow[0].optionId).length !== 1 ||
          seen.has(request.requestId) || promptSignal.aborted || deviceSignal.aborted) return CANCELLED;
      seen.add(request.requestId);
      const approvalMs = options.approvalMs ?? APPROVAL_MS;
      const signal = AbortSignal.any([promptSignal, deviceSignal, AbortSignal.timeout(approvalMs)]);
      const createdAt = Date.now();
      const approval = pendingApproval(request, attemptId, options.target, createdAt, approvalMs);
      if (++pending === 1) options.setWaiting(true);
      let published = false;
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
              const decisions = await source.feed.listDecided(attemptId, signal);
              const decision = decisions.find(item => item.attemptId === attemptId && item.approvalId === approval.approvalId)?.decision;
              if (decision && !signal.aborted && Date.now() < approval.expiresAt) {
                if (decision.outcome === 'expired' || decision.decidedAt === undefined ||
                    decision.decidedAt < createdAt || decision.decidedAt >= approval.expiresAt) return CANCELLED;
                awaitingWrite.set(request, approval.approvalId);
                if (decision.outcome === 'approved') return { outcome: 'selected', optionId: allow[0].optionId };
                // ACP: a refusal is a selected reject option so the agent can tell it from a cancelled
                // turn. `cancelled` is only for turn cancellation, expiry and requests offering no reject.
                return rejectionOutcome(request);
              }
            }
          } catch {
            // Authorization or Pod I/O may return while this same request is live.
            // Re-resolve authority on the next poll without changing the approval ID.
          }
          await delay(pollMs, undefined, { signal }).catch(() => undefined);
        }
        // Approval timeout (approvalMs, 4 minutes by default), prompt closure or device abort:
        // nobody decided, so this stays `cancelled` rather than reading as an owner refusal.
        return CANCELLED;
      } finally {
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

/**
 * reject_once keeps the refusal scoped to this request. reject_always is never
 * chosen: it could persist a native permission preference the owner did not set.
 */
function rejectionOutcome(request: AcpPermissionRequest): AcpPermissionOutcome {
  const reject = request.options.find(option => option.kind === 'reject_once');
  return reject ? { outcome: 'selected', optionId: reject.optionId } : CANCELLED;
}

function pendingApproval(request: AcpPermissionRequest, attemptId: string, target: string,
  createdAt: number, approvalMs: number): LocalPendingApproval {
  const toolCall = request.toolCall as { toolCallId?: unknown; kind?: unknown } | undefined;
  const toolCallId = typeof toolCall?.toolCallId === 'string' ? toolCall.toolCallId : null;
  const kind = typeof toolCall?.kind === 'string' ? toolCall.kind : undefined;
  const operation = (kind === undefined ? undefined : ACTIONS.get(kind)) ?? 'Run tool';
  const approvalId = createHash('sha256')
    .update(JSON.stringify([attemptId, request.sessionId, request.requestId, toolCallId, kind]))
    .digest('hex');
  return {
    approvalId, target, action: `urn:xpod:acp:permission:${operation.toLowerCase().replace(' ', '-')}`, risk: 'high',
    description: `${operation} using the current external agent's tool. Approval is valid for this request only.`,
    createdAt, expiresAt: createdAt + approvalMs,
  };
}
