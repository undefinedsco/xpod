/**
 * Run-attempt approval delivery state.
 *
 * The Pod Approval resource remains the authority for the decision itself. A
 * Run only publishes the scoped binding (native approval id -> exact Approval
 * IRI) and the stable delivery receipts of that one execution attempt. This
 * module owns the marker shape and the pure decision/receipt rules; the store
 * owns authorization and the same-document conditional write.
 *
 * No Approval schema is defined here, and nothing from the prompt, tool call
 * arguments, credentials or the vendor runtime enters this marker.
 */
import type {
  ApprovalDecision,
  ApprovalFeed,
  ApprovalReceiptSink,
  ApprovedApprovalRecord,
  LocalPendingApproval,
} from './PiDurableToolRecovery';

import type { ApprovalDelegation } from './DelegatedApproval';
import {
  isRunApprovalIri,
  isRunApprovalLabel,
  isRunApprovalReceiptStatus,
  type RunApprovalDeliveryMarker,
} from '../../shared/run-approval-delivery-marker';

export {
  createRunApprovalDeliveryMarker,
  isRunApprovalLabel,
  readRunApprovalDeliveryMarker,
  RUN_APPROVAL_DELIVERY_METADATA,
  type RunApprovalDeliveryMarker,
  type RunApprovalReceiptRecord,
  type RunApprovalReceiptStatus,
} from '../../shared/run-approval-delivery-marker';

export type RunApprovalReceipt = Parameters<ApprovalReceiptSink['writeDeliveryReceipt']>[0];

/** A decided approval, bound to the execution attempt that requested it. */
export type RunApprovedApproval = ApprovedApprovalRecord;

/** Pod-approved feed and receipt sink for exactly one accepted Run attempt. */
export interface RunApprovalSource {
  publishPending(approval: LocalPendingApproval, signal: AbortSignal): Promise<void>;
  readonly feed: ApprovalFeed;
  readonly receipts: ApprovalReceiptSink;
  /** Where the owner's assistant shows and records its own decision. */
  readonly delegation?: ApprovalDelegation;
}

/** Register a native approval id onto its exact Approval IRI; an existing binding is immutable. */
export function withRunApprovalBinding(
  marker: RunApprovalDeliveryMarker,
  approvalId: string,
  approval: string,
): { marker: RunApprovalDeliveryMarker; changed: boolean } {
  if (!isRunApprovalLabel(approvalId) || !isRunApprovalIri(approval)) {
    throw new Error('Invalid Approval binding');
  }
  const existing = marker.bindings[approvalId];
  if (existing !== undefined) {
    if (existing !== approval) throw new Error('Approval binding is already registered to another Approval');
    return { marker, changed: false };
  }
  const conflicting = Object.entries(marker.bindings).find(([, iri]) => iri === approval);
  if (conflicting) throw new Error('Approval is already registered under another native approval id');
  return { marker: { ...marker, bindings: { ...marker.bindings, [approvalId]: approval } }, changed: true };
}

/**
 * Persist the first delivery receipt and never replace it. A later duplicate,
 * lost-acknowledgement replay or closed result keeps the earlier stable winner;
 * `duplicate` is a successful delivery, so the feed stops returning it.
 */
export function withRunApprovalReceipt(
  marker: RunApprovalDeliveryMarker,
  input: RunApprovalReceipt,
): { marker: RunApprovalDeliveryMarker; changed: boolean } {
  if (!isRunApprovalLabel(input.approvalId) || !isRunApprovalLabel(input.attemptId) ||
      !isRunApprovalReceiptStatus(input.status) || !Number.isSafeInteger(input.at) || input.at < 0) {
    throw new Error('Invalid Approval delivery receipt');
  }
  const approval = marker.bindings[input.approvalId];
  if (!approval) throw new Error('Approval receipt requires a registered Approval binding');
  const existing = marker.receipts[input.approvalId];
  if (existing) {
    if (existing.approval !== approval) throw new Error('Approval receipt binding changed');
    return { marker, changed: false };
  }
  return {
    marker: {
      ...marker,
      receipts: {
        ...marker.receipts,
        [input.approvalId]: { approval, status: input.status, at: input.at },
      },
    },
    changed: true,
  };
}

/** Identity facts of an Approval row that must agree with the authenticated Run context. */
export interface RunApprovalAuthorityRow {
  status?: string | null;
  assignedTo?: string | null;
  decisionBy?: string | null;
  expiresAt?: Date | string | null;
  resolvedAt?: Date | string | null;
  reason?: string | null;
}

/**
 * Verify the Approval's human authority. A decided approval must name this
 * owner as its decision maker; a missing resolution time is handled by
 * `readRunApprovalDecision`, which then publishes no decision at all.
 */
export function runApprovalAuthorityProblem(row: RunApprovalAuthorityRow, owner: string): string | undefined {
  if (typeof row.assignedTo !== 'string' || row.assignedTo !== owner) {
    return 'Approval is not assigned to the verified owner';
  }
  const status = typeof row.status === 'string' ? row.status.trim() : '';
  if ((status === 'approved' || status === 'rejected') && row.decisionBy !== owner) {
    return 'Approval decision belongs to another decision maker';
  }
  return undefined;
}

/**
 * The decision the Approval model actually records, if any.
 *
 * Explicit `approved`/`rejected` are terminal. An explicit `expired` is also
 * terminal. A `pending` or `handling` approval is only decided once the
 * Approval's own `expiresAt` deadline has passed; it is never guessed early.
 * An unrecognized status has no decision semantics, so it stays undecided
 * rather than being interpreted through the deadline.
 */
export function readRunApprovalDecision(
  row: RunApprovalAuthorityRow,
  now: number,
): ApprovalDecision | undefined {
  const status = typeof row.status === 'string' ? row.status.trim() : '';
  const resolvedAt = approvalInstant(row.resolvedAt);
  const expiresAt = approvalInstant(row.expiresAt);
  if (status === 'approved' || status === 'rejected') {
    if (resolvedAt === undefined) return undefined;
    if (expiresAt !== undefined && resolvedAt > expiresAt) return { outcome: 'expired', decidedAt: expiresAt };
    return { outcome: status, ...approvalNote(row.reason), decidedAt: resolvedAt };
  }
  if (status === 'expired') {
    const decidedAt = resolvedAt ?? expiresAt;
    return { outcome: 'expired', ...(decidedAt === undefined ? {} : { decidedAt }) };
  }
  if ((status === 'pending' || status === 'handling') && expiresAt !== undefined && expiresAt <= now) {
    return { outcome: 'expired', decidedAt: expiresAt };
  }
  return undefined;
}

function approvalNote(reason: string | null | undefined): { note?: string } {
  if (typeof reason !== 'string') return {};
  const note = reason.trim();
  return note ? { note } : {};
}

function approvalInstant(value: Date | string | null | undefined): number | undefined {
  if (!value) return undefined;
  const time = value instanceof Date ? value.getTime() : Date.parse(value);
  return Number.isFinite(time) ? time : undefined;
}
