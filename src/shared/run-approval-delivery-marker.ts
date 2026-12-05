export const RUN_APPROVAL_DELIVERY_METADATA = 'xpodRunApprovalDelivery';
const MARKER_VERSION = 1;
const MARKER_FIELDS = new Set(['version', 'deviceId', 'attemptId', 'bindings', 'receipts']);

export type RunApprovalReceiptStatus = 'delivered' | 'duplicate' | 'closed';

export interface RunApprovalReceiptRecord {
  approval: string;
  status: RunApprovalReceiptStatus;
  at: number;
}

export interface RunApprovalDeliveryMarker {
  version: typeof MARKER_VERSION;
  deviceId: string;
  attemptId: string;
  bindings: Record<string, string>;
  receipts: Record<string, RunApprovalReceiptRecord>;
}

export function isRunApprovalLabel(value: unknown): value is string {
  if (typeof value !== 'string' || !value || value.length > 256 || value.trim() !== value) return false;
  for (const character of value) {
    const code = character.charCodeAt(0);
    if (code <= 0x1f || code === 0x7f) return false;
  }
  return true;
}

export function isRunApprovalIri(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  try {
    const url = new URL(value);
    return (url.protocol === 'http:' || url.protocol === 'https:') &&
      !url.username && !url.password && url.hash.length > 1 && !url.hash.slice(1).includes('/');
  } catch {
    return false;
  }
}

export function isRunApprovalReceiptStatus(value: unknown): value is RunApprovalReceiptStatus {
  return value === 'delivered' || value === 'duplicate' || value === 'closed';
}

export function createRunApprovalDeliveryMarker(deviceId: string, attemptId: string): RunApprovalDeliveryMarker {
  if (!isRunApprovalLabel(deviceId) || !isRunApprovalLabel(attemptId)) {
    throw new Error('Invalid Run approval delivery binding');
  }
  return { version: MARKER_VERSION, deviceId, attemptId, bindings: {}, receipts: {} };
}

/** Accept the wire string or the same marker already hydrated by the Pod reader. */
export function readRunApprovalDeliveryMarker(value: unknown): RunApprovalDeliveryMarker | undefined {
  if (value === undefined) return undefined;
  let marker: unknown;
  try {
    marker = typeof value === 'string' ? JSON.parse(value) : value;
  } catch {
    throw invalidMarker();
  }
  if (!isRecord(marker) || Object.keys(marker).some(key => !MARKER_FIELDS.has(key)) ||
      marker.version !== MARKER_VERSION || !isRunApprovalLabel(marker.deviceId) || !isRunApprovalLabel(marker.attemptId)) {
    throw invalidMarker();
  }
  const bindings = readBindings(marker.bindings);
  const receipts = readReceipts(marker.receipts, bindings);
  return { version: MARKER_VERSION, deviceId: marker.deviceId, attemptId: marker.attemptId, bindings, receipts };
}

function readBindings(value: unknown): Record<string, string> {
  if (!isRecord(value)) throw invalidMarker();
  const seen = new Set<string>();
  return Object.fromEntries(Object.entries(value).map(([id, approval]) => {
    if (!isRunApprovalLabel(id) || !isRunApprovalIri(approval) || seen.has(approval)) throw invalidMarker();
    seen.add(approval);
    return [id, approval];
  }));
}

function readReceipts(value: unknown, bindings: Record<string, string>): Record<string, RunApprovalReceiptRecord> {
  if (!isRecord(value)) throw invalidMarker();
  return Object.fromEntries(Object.entries(value).map(([id, receipt]) => {
    if (!isRunApprovalLabel(id) || !isRecord(receipt) || !Object.prototype.hasOwnProperty.call(bindings, id)) {
      throw invalidMarker();
    }
    const approval = bindings[id];
    if (receipt.approval !== approval || !isRunApprovalReceiptStatus(receipt.status) ||
        typeof receipt.at !== 'number' || !Number.isSafeInteger(receipt.at) || receipt.at < 0) {
      throw invalidMarker();
    }
    return [id, { approval, status: receipt.status, at: receipt.at }];
  }));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function invalidMarker(): Error {
  return new Error('Invalid Run approval delivery marker');
}
