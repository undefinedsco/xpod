import { createHash, randomBytes } from 'node:crypto';

export const SUPERVISOR_CONTROL_RELATIVE_PATH = '.data/task/superagent-control';
export const SUPERVISOR_REVIEWER_RELATIVE_PATH = '.data/task/superagent-reviewer';
export const SUPERAGENT_CONTROL_SLOT = 'xpodSuperAgentControlV1';

export const LOCAL_WORKER_MESSAGE_PATH = '/v1/runs/worker-messages';
export const WORKER_MESSAGE_CAPABILITY_HEADER = 'x-xpod-worker-message-capability';
export const WORKER_MESSAGE_OWNER_HEADER = 'x-xpod-worker-message-owner';

export interface SupervisorFence {
  instanceId: string;
  generation: number;
}

/** Optional routable controller target recorded on claim/handoff so reverse wakes avoid hardcoded runner assumptions. */
export interface SupervisorControllerRoute {
  runner?: string;
  executionDeviceId?: string;
}

export type SupervisorActionKind = 'dispatch' | 'cancel' | 'message' | 'review';

/** Hashes of the exact committed reviewer and Worker Run IDs. */
export interface SupervisorReviewerScope {
  reviewer: string;
  target: string;
}

export type SupervisorWorkerMessageStatus = 'admitted' | 'queued' | 'received' | 'replied' | 'closed';

export type SupervisorReviewOpinion = 'approved' | 'rejected' | 'change_requested';

/** Persisted independent review state; decision fields are present after commitment. */
export interface SupervisorReviewReceipt {
  scope: SupervisorReviewerScope;
  evidenceDigest: string;
  expiresAt: string;
  opinion?: SupervisorReviewOpinion;
  summary?: string;
  decisionDigest?: string;
  reportId?: string;
  decidedAt?: string;
}

/** Content-free action reference used to reconcile a successor's recovery snapshot. */
export interface SupervisorPendingAction {
  actionId: string;
  action: SupervisorActionKind;
  digest: string;
  from: SupervisorFence;
}

export type SupervisorControlResult =
  | { status: 'current'; current?: SupervisorFence; route?: SupervisorControllerRoute;
      leaseExpiresAt?: string; expired?: boolean; recoveryPending?: boolean;
      pendingActions?: SupervisorPendingAction[]; journalDigest?: string; review?: SupervisorReviewReceipt }
  | { status: 'refused'; current?: SupervisorFence; route?: SupervisorControllerRoute }
  | { status: 'handed-off'; current: SupervisorFence; granted: SupervisorFence; route?: SupervisorControllerRoute }
  | { status: 'receipt-authorized'; current: SupervisorFence; digest: string; messageStatus?: SupervisorWorkerMessageStatus }
  | { status: 'admitted' | 'duplicate' | 'verified'; current: SupervisorFence; accepted: SupervisorFence }
  | { status: 'pruned'; current?: SupervisorFence; removed: number };

export type LocalWorkerMessageReceipt =
  | { status: 'queued' | 'received' }
  | { status: 'replied'; reply: string }
  | { status: 'closed' | 'missing' };

export type LocalWorkerMessageBinding = {
  readonly parentTaskId: string;
  readonly parentThreadId: string;
  readonly actionId: string;
  readonly runId: string;
  readonly targetDeviceId: string;
  readonly attemptId: string;
  readonly messageId: string;
  readonly digest: string;
};

export type LocalWorkerMessageRequest =
  | (LocalWorkerMessageBinding & { readonly operation: 'send'; readonly text: string })
  | (LocalWorkerMessageBinding & { readonly operation: 'receipt' });

export interface LocalWorkerMessageRoute {
  webId: string;
  podIri: string;
  origin: string;
}

export type LocalWorkerMessageTransport = (
  request: Readonly<LocalWorkerMessageRequest>,
  signal?: AbortSignal,
) => Promise<LocalWorkerMessageReceipt>;

const WORKER_MESSAGE_CAPABILITY_BYTES = 32;
const WORKER_MESSAGE_CAPABILITY_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const BINDING_KEYS = [
  'parentTaskId', 'parentThreadId', 'actionId', 'runId',
  'targetDeviceId', 'attemptId', 'messageId', 'digest',
] as const;
const SEND_KEYS: readonly string[] = [...BINDING_KEYS, 'operation', 'text'];
const RECEIPT_KEYS: readonly string[] = [...BINDING_KEYS, 'operation'];

/**
 * Creates a canonical unpadded base64url capability string backed by 32
 * cryptographically random bytes.
 */
export function createWorkerMessageCapability(): string {
  return randomBytes(WORKER_MESSAGE_CAPABILITY_BYTES).toString('base64url');
}

/**
 * Validates a canonical (unpadded base64url encoding of exactly 32 bytes)
 * capability value and returns its lowercase SHA-256 hex digest, or
 * `undefined` when the value is not canonical.
 */
export function workerMessageCapabilityDigest(value: unknown): string | undefined {
  if (typeof value !== 'string' || !WORKER_MESSAGE_CAPABILITY_PATTERN.test(value)) {
    return undefined;
  }

  const bytes = Buffer.from(value, 'base64url');
  if (bytes.length !== WORKER_MESSAGE_CAPABILITY_BYTES) {
    return undefined;
  }

  if (bytes.toString('base64url') !== value) {
    return undefined;
  }

  return createHash('sha256').update(bytes).digest('hex');
}

/** Message action identity excludes attemptId so same-environment Harness switches preserve inbox & receipt continuity. */
export function workerMessageActionId(
  input: Pick<LocalWorkerMessageRequest, 'runId' | 'targetDeviceId' | 'messageId'>,
): string {
  return sha256(JSON.stringify([input.runId, input.targetDeviceId, input.messageId]));
}

export function workerMessageTextDigest(text: string): string {
  return sha256(text);
}

export function parseLocalWorkerMessageRequest(value: unknown): LocalWorkerMessageRequest {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw invalidRequest();
  const record = value as Record<string, unknown>;
  const operation = record.operation;
  if (operation !== 'send' && operation !== 'receipt') throw invalidRequest();
  assertExactKeys(record, operation === 'send' ? SEND_KEYS : RECEIPT_KEYS);
  const runId = record.runId;
  if (typeof runId !== 'string' || runId.length > 2048 || runId !== runId.trim()) throw invalidRequest();
  if (!isCanonicalRunId(runId)) throw invalidRequest();
  const binding = {
    parentTaskId: bounded(record.parentTaskId, 2048),
    parentThreadId: bounded(record.parentThreadId, 2048),
    actionId: hex64(record.actionId),
    runId,
    targetDeviceId: bounded(record.targetDeviceId, 256),
    attemptId: bounded(record.attemptId, 256),
    messageId: validMessageId(record.messageId),
    digest: hex64(record.digest),
  };
  if (binding.actionId !== workerMessageActionId(binding)) throw invalidRequest();
  if (operation === 'receipt') return { operation, ...binding };
  const text = record.text;
  if (typeof text !== 'string' || !text.trim() || Buffer.byteLength(text, 'utf8') > 4096) throw invalidRequest();
  if (binding.digest !== workerMessageTextDigest(text)) throw invalidRequest();
  return { operation, ...binding, text };
}

export function createCapabilityWorkerMessageTransport(
  route: LocalWorkerMessageRoute, capability: string, fetchImpl: typeof fetch = fetch,
): LocalWorkerMessageTransport {
  if (!workerMessageCapabilityDigest(capability)) throw new Error('Invalid Worker message capability');
  const origin = new URL(route.origin);
  const loopback = origin.protocol === 'http:' && ['127.0.0.1', '[::1]', 'localhost'].includes(origin.hostname);
  if ((origin.protocol !== 'https:' && !loopback) || origin.href !== `${origin.origin}/`) {
    throw new Error('Invalid Worker device origin');
  }
  return createLocalWorkerMessageHttpTransport(origin, (url, options) => {
    const headers = new Headers(options?.headers);
    headers.set(WORKER_MESSAGE_CAPABILITY_HEADER, capability);
    headers.set(WORKER_MESSAGE_OWNER_HEADER, route.webId);
    headers.set('x-xpod-pod-url', route.podIri);
    return fetchImpl(url, { ...options, headers });
  });
}

/** The destination and credentials come from the selected device's authenticated connection. */
export function createLocalWorkerMessageHttpTransport(
  baseUrl: URL,
  deviceFetch: typeof fetch,
): LocalWorkerMessageTransport {
  const endpoint = new URL(LOCAL_WORKER_MESSAGE_PATH, baseUrl);
  return async (request, signal) => {
    const response = await deviceFetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      redirect: 'error',
      cache: 'no-store',
      body: JSON.stringify(request),
      signal,
    });
    if (response.status !== 200) {
      await response.body?.cancel().catch(() => undefined);
      throw new Error(`Execution device did not acknowledge the Worker message (HTTP ${response.status})`);
    }
    return readReceipt(request, await response.json());
  };
}

function readReceipt(request: Readonly<LocalWorkerMessageRequest>, received: unknown): LocalWorkerMessageReceipt {
  if (!received || typeof received !== 'object') throw invalidReceipt();
  const binding = received as Record<string, unknown>;
  // Inbox and receipt identity exclude attemptId so same-environment Harness
  // switches preserve receipts under (runId, targetDeviceId, messageId).
  if (binding.runId !== request.runId || binding.targetDeviceId !== request.targetDeviceId ||
      binding.messageId !== request.messageId) {
    throw new Error('Worker message receipt does not match the request in flight');
  }
  const receipt = binding.receipt;
  if (!receipt || typeof receipt !== 'object' || !('status' in receipt)) throw invalidReceipt();
  const status = receipt.status;
  if (status === 'queued' || status === 'received' || status === 'closed' || status === 'missing') {
    return { status };
  }
  if (status === 'replied') {
    const reply = 'reply' in receipt ? receipt.reply : undefined;
    if (typeof reply !== 'string' || !reply.trim()) throw invalidReceipt();
    return { status, reply };
  }
  throw invalidReceipt();
}

function isCanonicalRunId(runId: string): boolean {
  if (!runId || /^https?:\/\//.test(runId) || runId.startsWith('/') || runId.startsWith('#')) return false;
  if (!/\.(ttl|jsonld|json)(?:#[^#]+)?$/i.test(runId)) return false;
  if (!/^(chat|task)\/[^/]+\/\d{4}\/\d{2}\/\d{2}\/runs\.ttl#[^#/]+$/.test(runId)) return false;
  try {
    const reference = new URL(runId, 'https://pod.invalid/.data/');
    const [resourcePath, fragment] = runId.split('#');
    return !reference.search && !/%2f|%5c/iu.test(reference.pathname) &&
      reference.pathname === `/.data/${resourcePath}` && reference.hash === `#${fragment}`;
  } catch {
    return false;
  }
}

function assertExactKeys(record: Record<string, unknown>, expected: readonly string[]): void {
  const keys = Object.keys(record);
  if (keys.length !== expected.length || !expected.every((key) => Object.prototype.hasOwnProperty.call(record, key))) {
    throw invalidRequest();
  }
}

function bounded(value: unknown, max: number): string {
  if (typeof value !== 'string' || !value.trim() || value !== value.trim() || value.length > max) throw invalidRequest();
  return value;
}

function validMessageId(value: unknown): string {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(value)) throw invalidRequest();
  return value;
}

function hex64(value: unknown): string {
  if (typeof value !== 'string' || !/^[0-9a-f]{64}$/.test(value)) throw invalidRequest();
  return value;
}

function sha256(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function invalidRequest(): Error {
  return new Error('Invalid local Worker message request');
}

function invalidReceipt(): Error {
  return new Error('Execution device returned an invalid Worker message receipt');
}
