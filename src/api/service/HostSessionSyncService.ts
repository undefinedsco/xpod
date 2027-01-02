import { createHash } from 'node:crypto';
import {
  ContactClass,
  ContactType,
  MessageStatus,
  agentResource,
  chatResource,
  contactResource,
  messageResource,
  sessionResource,
  threadResource,
} from '@undefineds.co/models';
import { and, drizzle, eq } from '@undefineds.co/drizzle-solid';
import {
  sanitizeHarnessModelOptions,
  type HostHarnessModelOption,
} from '@undefineds.co/xpod-client';
import { getLoggerFor } from 'global-logger-factory';
import type { AuthContext } from '../auth/AuthContext';
import { isSolidAuth } from '../auth/AuthContext';
import { CALLER_POD_ACCESS_UNAVAILABLE } from '../ai-gateway/auth/CallerPodAccess';
import { podAccessError, type PodAccessFetchProvider } from '../ai-gateway/pod/OwnerPodAccess';
import { normalizeVerifiedPodRoot, type PodBaseUrlResolver } from '../ai-gateway/pod/PodBaseUrlResolver';
import { getProtocolMetadata, withProtocolMetadata } from '../protocol-metadata';

export const HOST_SESSION_MAX_BATCH = 100;
export const HOST_SESSION_MAX_MESSAGES = 50;
export const HOST_SESSION_MAX_MESSAGE_CHARS = 4_000;
export const HOST_SESSION_MAX_LIST_LIMIT = 200;
export const HOST_SESSION_MAX_HARNESSES = 32;
export const HOST_SESSION_MAX_MODELS_PER_HARNESS = 128;
export const HOST_SESSION_MAX_KEEP_SESSIONS = 500;
export const HOST_SESSION_PROTOCOL_NAMESPACE = 'hostHarness';
export const HOST_HARNESS_SOURCE = 'host-harness';
export const HOST_HARNESS_SURFACE_ROLE = 'worker';

const PEM_PRIVATE_KEY_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/gu;
const BEARER_TOKEN_RE = /\b(Bearer)\s+[A-Za-z0-9._~+/=-]{8,}/giu;
const XPOD_NODE_TOKEN_RE = /\b(XpodNode)\s+\S+/giu;
const SECRET_PREFIX_RE = /\b(?:sk-[A-Za-z0-9._-]{12,}|ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|AIza[A-Za-z0-9_-]{20,}|xox[baprs]-[A-Za-z0-9-]{10,})/gu;
const URL_QUERY_SECRET_RE = /([?&](?:token|password|secret|access_token|api_key|apikey)=)[^&\s"'<>]+/giu;
const TRUNCATION_SUFFIX = '… [truncated]';

const VALID_ROLES = new Set(['user', 'assistant', 'system']);
const VALID_STATUSES = new Set(['active', 'waiting_input', 'completed']);

const schema = {
  agent: agentResource,
  contact: contactResource,
  chat: chatResource,
  thread: threadResource,
  message: messageResource,
  session: sessionResource,
};

export type HostSessionStatus = 'active' | 'waiting_input' | 'completed';

export interface HostHarnessDeviceSummary {
  deviceId: string;
  hostName: string;
  lastSeenAt: string;
}

export type HostSessionMessageInput = {
  key: string;
  role: 'user' | 'assistant' | 'system';
  content: string;
  createdAt?: string;
  senderName?: string;
};

export type HostSessionInput = {
  harnessId: string;
  harnessName?: string;
  nativeSessionId: string;
  title?: string;
  cwd?: string;
  gitBranch?: string;
  model?: string;
  sourcePath?: string;
  status?: HostSessionStatus;
  resumable?: boolean;
  canTakeover?: boolean;
  canFork?: boolean;
  canMigrate?: boolean;
  canContinueWhileActive?: boolean;
  canQueueUntilIdle?: boolean;
  executorId?: string;
  createdAt?: string;
  updatedAt?: string;
  messageCount?: number;
  lastMessagePreview?: string;
  messages?: HostSessionMessageInput[];
};

export interface HostHarnessCapabilityInput {
  harnessId: string;
  harnessName?: string;
  supportsCreate?: boolean;
  models?: HostHarnessModelOption[];
}

export interface SanitizedHostHarnessCapability {
  harnessId: string;
  harnessName: string;
  supportsCreate: boolean;
  models?: HostHarnessModelOption[];
}

export interface HostSessionKeepRef {
  harnessId: string;
  nativeSessionId: string;
}

export type HostSessionSyncBatchInput = {
  hostId: string;
  hostName?: string;
  deviceId?: string;
  syncedAt?: string;
  pruneMissing?: boolean;
  scannedHarnesses?: string[];
  scannedHarnessesInvalid?: boolean;
  keepSessions?: HostSessionKeepRef[];
  harnesses?: HostHarnessCapabilityInput[];
  sessions: HostSessionInput[];
};

export interface HostSessionSyncContext {
  auth: AuthContext;
  podUrl?: string;
}

export interface HostSessionSyncItemResult {
  harnessId: string;
  nativeSessionId: string;
  deviceId: string;
  agentIri: string;
  contactIri: string;
  chatIri: string;
  threadIri: string;
  sessionIri: string;
  messagesWritten: number;
  messagesSkipped: number;
  createdThread: boolean;
  createdSession: boolean;
}

export interface HostSessionSyncResult {
  podUrl: string;
  hostId: string;
  hostName: string;
  deviceId: string;
  syncedAt: string;
  syncedCount: number;
  items: HostSessionSyncItemResult[];
}

export interface ProjectedHostSession {
  id: string;
  threadIri: string;
  chatIri: string;
  source: string;
  surfaceRole: string;
  hideableAsWorker: boolean;
  harnessId: string;
  harnessName: string;
  nativeSessionId: string;
  deviceId: string;
  hostId: string;
  hostName: string;
  title: string;
  preview?: string;
  cwd?: string;
  gitBranch?: string;
  model?: string;
  sourcePath?: string;
  status: HostSessionStatus;
  sessionStatus: HostSessionStatus;
  resumable: boolean;
  canTakeover: boolean;
  canFork: boolean;
  canMigrate?: boolean;
  canContinueWhileActive?: boolean;
  canQueueUntilIdle?: boolean;
  executorId?: string;
  messageCount: number;
  createdAt: string;
  updatedAt: string;
  lastSyncedAt?: string;
}

export interface HostSessionListFilter {
  harness?: string;
  host?: string;
  device?: string;
  limit?: number;
}

export interface HostSessionSyncServiceOptions {
  podAccess: PodAccessFetchProvider;
  podBaseUrlResolver: PodBaseUrlResolver;
}

export function sha256Hex(input: string, length: number): string {
  return createHash('sha256').update(input).digest('hex').slice(0, length);
}

export function hostHarnessAgentLocalId(harnessId: string): string {
  return `ha_${sha256Hex(harnessId, 16)}`;
}

export function hostHarnessContactLocalId(harnessId: string): string {
  return `hc_${sha256Hex(harnessId, 16)}`;
}

export function hostHarnessChatLocalId(harnessId: string): string {
  return `hch_${sha256Hex(harnessId, 16)}`;
}

export function hostHarnessThreadLocalId(deviceId: string, harnessId: string, nativeSessionId: string): string {
  return `hs_${sha256Hex(`${deviceId}:${harnessId}:${nativeSessionId}`, 20)}`;
}

export function hostHarnessMessageLocalId(threadLocalId: string, messageKey: string): string {
  return `hsm_${sha256Hex(`${threadLocalId}:${messageKey}`, 20)}`;
}

export function hostHarnessSessionLocalId(deviceId: string, harnessId: string, nativeSessionId: string): string {
  return `hss_${sha256Hex(`${deviceId}:${harnessId}:${nativeSessionId}`, 20)}`;
}

export function workerClassificationMetadata(harnessId: string, harnessName: string): {
  source: string;
  surfaceRole: string;
  hideableAsWorker: true;
  harnessId: string;
  harnessName: string;
} {
  return {
    source: HOST_HARNESS_SOURCE,
    surfaceRole: HOST_HARNESS_SURFACE_ROLE,
    hideableAsWorker: true,
    harnessId,
    harnessName,
  };
}

export function formatThreadTitleWithHost(title: string, hostName: string): string {
  const cleanTitle = title.trim();
  const cleanHost = hostName.trim();
  if (!cleanHost) return cleanTitle;
  const prefix = `[${cleanHost}]`;
  if (cleanTitle.startsWith(`${prefix} `) || cleanTitle === prefix) {
    return sanitizeSingleLine(cleanTitle, 160);
  }
  return sanitizeSingleLine(`${prefix} ${cleanTitle}`, 160);
}

export function mergeHarnessDevices(
  existing: unknown,
  incoming: HostHarnessDeviceSummary,
): HostHarnessDeviceSummary[] {
  const byDevice = new Map<string, HostHarnessDeviceSummary>();

  const candidates = Array.isArray(existing)
    ? existing
    : typeof existing === 'string' && existing.trim()
      ? (() => {
          try {
            const parsed = JSON.parse(existing);
            return Array.isArray(parsed) ? parsed : [];
          } catch {
            return [];
          }
        })()
      : [];

  for (const entry of candidates) {
    if (!isObjectRecord(entry)) continue;
    const deviceId = typeof entry.deviceId === 'string' ? entry.deviceId.trim() : '';
    const hostName = typeof entry.hostName === 'string' ? entry.hostName.trim() : deviceId;
    const lastSeenAt = typeof entry.lastSeenAt === 'string' ? entry.lastSeenAt.trim() : '';
    if (!deviceId || !lastSeenAt) continue;
    const prev = byDevice.get(deviceId);
    if (!prev || Date.parse(lastSeenAt) >= Date.parse(prev.lastSeenAt)) {
      byDevice.set(deviceId, { deviceId, hostName, lastSeenAt });
    }
  }

  const prev = byDevice.get(incoming.deviceId);
  if (!prev || Date.parse(incoming.lastSeenAt) >= Date.parse(prev.lastSeenAt)) {
    byDevice.set(incoming.deviceId, {
      deviceId: incoming.deviceId,
      hostName: incoming.hostName,
      lastSeenAt: incoming.lastSeenAt,
    });
  } else if (incoming.hostName && incoming.hostName !== prev.hostName) {
    byDevice.set(incoming.deviceId, {
      ...prev,
      hostName: incoming.hostName,
    });
  }

  return [...byDevice.values()].sort((a, b) => Date.parse(b.lastSeenAt) - Date.parse(a.lastSeenAt));
}

export function redactHostSessionSecrets(text: string): string {
  if (!text) return '';
  return text
    .replace(PEM_PRIVATE_KEY_RE, '[REDACTED_PRIVATE_KEY]')
    .replace(BEARER_TOKEN_RE, '$1 [REDACTED]')
    .replace(XPOD_NODE_TOKEN_RE, '$1 [REDACTED]')
    .replace(SECRET_PREFIX_RE, '[REDACTED]')
    .replace(URL_QUERY_SECRET_RE, '$1[REDACTED]');
}

export function sanitizeHostSessionText(text: string, maxChars = HOST_SESSION_MAX_MESSAGE_CHARS): string {
  const redacted = redactHostSessionSecrets(text);
  if (redacted.length <= maxChars) return redacted;
  if (maxChars <= TRUNCATION_SUFFIX.length) return redacted.slice(0, maxChars);
  return `${redacted.slice(0, maxChars - TRUNCATION_SUFFIX.length)}${TRUNCATION_SUFFIX}`;
}

export function sanitizeHostSessionSingleLine(text: string, maxChars: number): string {
  return sanitizeHostSessionText(text.replace(/\s+/gu, ' ').trim(), maxChars);
}

const sanitizeSingleLine = sanitizeHostSessionSingleLine;

function requireNonEmptyString(value: unknown, label: string, maxLen = 512): string {
  if (typeof value !== 'string') {
    throw new Error(`${label} must be a string`);
  }
  const trimmed = value.trim();
  if (!trimmed) {
    throw new Error(`${label} must be non-empty`);
  }
  if (trimmed.length > maxLen) {
    throw new Error(`${label} exceeds maximum length of ${maxLen}`);
  }
  return trimmed;
}

function optionalString(value: unknown, maxLen = 512): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  return trimmed.slice(0, maxLen);
}

function parseTimestamp(value: unknown, fallback: Date): Date {
  if (typeof value === 'string' && value.trim()) {
    const parsed = Date.parse(value.trim());
    if (!Number.isNaN(parsed)) {
      return new Date(parsed);
    }
  }
  return fallback;
}

function normalizeHarnessId(raw: string): string {
  const normalized = raw.trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9._-]{0,63}$/u.test(normalized)) {
    throw new Error(`Invalid harnessId "${raw}"`);
  }
  return normalized;
}

function normalizeIdentifier(raw: string, label: string): string {
  const normalized = raw.trim();
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/u.test(normalized)) {
    throw new Error(`Invalid ${label} "${raw}"`);
  }
  return normalized;
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

export function parseHostSessionMetadata(raw: unknown): Record<string, unknown> {
  if (isObjectRecord(raw)) return raw;
  if (typeof raw === 'string' && raw.trim()) {
    try {
      const parsed = JSON.parse(raw);
      return isObjectRecord(parsed) ? parsed : {};
    } catch {
      return {};
    }
  }
  return {};
}

const parseMetadata = parseHostSessionMetadata;

function assertSafeIri(value: string): string {
  if (!/^[a-z][a-z0-9+.-]*:/iu.test(value) || /[\s<>"{}|^`\\]/u.test(value)) {
    throw new Error('uri_array_invalid_iri');
  }
  return `<${value}>`;
}

/**
 * Work around the documented drizzle-solid URI-array compilation defect
 * (docs/drizzle-solid-link-array-update-todo.md) by replacing only the declared
 * URI-array predicates via a single scoped Solid SPARQL PATCH so NamedNode
 * triples are stored instead of comma-joined string literals.
 */
async function patchResourceUriArrays(
  podFetch: typeof fetch,
  subjectIri: string,
  fields: Array<{ predicate: string | undefined; isArray?: boolean; baseType?: string; values: string[] }>,
): Promise<void> {
  const operations: string[] = [];
  const subjectTerm = assertSafeIri(subjectIri);

  for (const field of fields) {
    if (!field.isArray || field.baseType !== 'uri' || !field.predicate) {
      throw new Error('uri_array_column_required');
    }
    const relation = `${subjectTerm} ${assertSafeIri(field.predicate)}`;
    const uniqueValues = [...new Set(field.values)];
    const triples = uniqueValues.map((value) => `${relation} ${assertSafeIri(value)} .`).join('\n');
    operations.push(`DELETE WHERE { ${relation} ?previous . }`);
    if (triples) {
      operations.push(`INSERT DATA { ${triples} }`);
    }
  }

  if (operations.length === 0) return;

  const documentUrl = subjectIri.split('#', 1)[0]!;
  const response = await podFetch(documentUrl, {
    method: 'PATCH',
    headers: { 'content-type': 'application/sparql-update' },
    body: operations.join(';\n'),
  });
  if (!response.ok) {
    throw new Error(`uri_array_persist_failed:${response.status}`);
  }
}

function sanitizeBatchHarnesses(raw: unknown): SanitizedHostHarnessCapability[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const byId = new Map<string, SanitizedHostHarnessCapability>();
  for (const item of raw.slice(0, HOST_SESSION_MAX_HARNESSES)) {
    if (!isObjectRecord(item)) continue;
    let harnessId: string;
    try {
      harnessId = normalizeHarnessId(requireNonEmptyString(item.harnessId, 'harnesses[].harnessId', 64));
    } catch {
      continue;
    }
    const harnessName = sanitizeSingleLine(optionalString(item.harnessName, 80) ?? harnessId, 80);
    const supportsCreate = item.supportsCreate === true;
    let models: HostHarnessModelOption[] | undefined;
    if (Array.isArray(item.models)) {
      const candidateModels = item.models
        .slice(0, HOST_SESSION_MAX_MODELS_PER_HARNESS)
        .filter((entry): entry is HostHarnessModelOption => isObjectRecord(entry) && typeof entry.id === 'string');
      const sanitized = sanitizeHarnessModelOptions(candidateModels);
      if (sanitized.length > 0) {
        models = sanitized;
      }
    }
    byId.set(harnessId, {
      harnessId,
      harnessName,
      supportsCreate,
      ...(models ? { models } : {}),
    });
  }
  return byId.size > 0 ? [...byId.values()] : undefined;
}

function sanitizeScannedHarnesses(raw: unknown): {
  valid: boolean;
  scannedHarnesses?: string[];
} {
  if (raw === undefined) {
    return { valid: true };
  }
  if (!Array.isArray(raw) || raw.length > HOST_SESSION_MAX_HARNESSES) {
    return { valid: false };
  }
  if (raw.length === 0) {
    return { valid: true, scannedHarnesses: [] };
  }
  const normalized = new Set<string>();
  for (const item of raw) {
    if (typeof item !== 'string') {
      return { valid: false };
    }
    const candidate = item.trim().toLowerCase();
    if (!candidate || !/^[a-z0-9][a-z0-9._-]{0,63}$/u.test(candidate)) {
      return { valid: false };
    }
    normalized.add(candidate);
  }
  return { valid: true, scannedHarnesses: [...normalized] };
}

function sanitizeKeepSessions(raw: unknown): {
  valid: boolean;
  keepSessions?: HostSessionKeepRef[];
} {
  if (raw === undefined) {
    return { valid: true };
  }
  if (!Array.isArray(raw) || raw.length > HOST_SESSION_MAX_KEEP_SESSIONS) {
    return { valid: false };
  }
  if (raw.length === 0) {
    return { valid: true, keepSessions: [] };
  }
  const seen = new Set<string>();
  const normalized: HostSessionKeepRef[] = [];
  for (const item of raw) {
    if (!isObjectRecord(item)) {
      return { valid: false };
    }
    if (typeof item.harnessId !== 'string' || typeof item.nativeSessionId !== 'string') {
      return { valid: false };
    }
    const harnessId = item.harnessId.trim().toLowerCase();
    const nativeSessionId = item.nativeSessionId.trim();
    if (!harnessId || !/^[a-z0-9][a-z0-9._-]{0,63}$/u.test(harnessId)) {
      return { valid: false };
    }
    if (!nativeSessionId || nativeSessionId.length > 256) {
      return { valid: false };
    }
    const dedupeKey = `${harnessId}\0${nativeSessionId}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    normalized.push({ harnessId, nativeSessionId });
  }
  return { valid: true, keepSessions: normalized };
}

export function validateAndSanitizeBatch(raw: unknown): {
  hostId: string;
  hostName: string;
  deviceId: string;
  syncedAt: string;
  pruneMissing?: boolean;
  scannedHarnesses?: string[];
  scannedHarnessesInvalid?: boolean;
  keepSessions?: HostSessionKeepRef[];
  keepSessionsInvalid?: boolean;
  harnesses?: SanitizedHostHarnessCapability[];
  sessions: Array<{
    harnessId: string;
    harnessName: string;
    nativeSessionId: string;
    title: string;
    preview?: string;
    cwd?: string;
    gitBranch?: string;
    model?: string;
    sourcePath?: string;
    status: HostSessionStatus;
    resumable: boolean;
    canTakeover: boolean;
    canFork: boolean;
    canMigrate?: boolean;
    canContinueWhileActive?: boolean;
    canQueueUntilIdle?: boolean;
    executorId?: string;
    createdAt: Date;
    updatedAt: Date;
    messageCount: number;
    messages: Array<{
      key: string;
      role: 'user' | 'assistant' | 'system';
      content: string;
      createdAt: Date;
      senderName: string;
    }>;
  }>;
} {
  if (!isObjectRecord(raw)) {
    throw new Error('Request body must be a JSON object');
  }
  const hostId = normalizeIdentifier(requireNonEmptyString(raw.hostId, 'hostId', 128), 'hostId');
  const hostName = sanitizeSingleLine(optionalString(raw.hostName, 128) ?? hostId, 128);
  const rawDeviceId = optionalString(raw.deviceId, 128);
  const deviceId = rawDeviceId ? normalizeIdentifier(rawDeviceId, 'deviceId') : hostId;
  const now = new Date();
  const syncedAt = parseTimestamp(raw.syncedAt, now).toISOString();

  if (!Array.isArray(raw.sessions)) {
    throw new Error('sessions must be an array');
  }
  if (raw.sessions.length > HOST_SESSION_MAX_BATCH) {
    throw new Error(`Too many sessions in batch (max ${HOST_SESSION_MAX_BATCH})`);
  }

  const sessions = raw.sessions.map((item, idx) => {
    if (!isObjectRecord(item)) {
      throw new Error(`sessions[${idx}] must be an object`);
    }
    const harnessId = normalizeHarnessId(requireNonEmptyString(item.harnessId, `sessions[${idx}].harnessId`, 64));
    const harnessName = sanitizeSingleLine(optionalString(item.harnessName, 80) ?? harnessId, 80);
    const nativeSessionId = requireNonEmptyString(item.nativeSessionId, `sessions[${idx}].nativeSessionId`, 256);
    const createdAt = parseTimestamp(item.createdAt, now);
    const updatedAt = parseTimestamp(item.updatedAt, createdAt);
    const status: HostSessionStatus = typeof item.status === 'string' && VALID_STATUSES.has(item.status)
      ? item.status as HostSessionStatus
      : 'completed';
    const resumable = item.resumable === true;
    const canTakeover = typeof item.canTakeover === 'boolean' ? item.canTakeover : resumable;
    const canFork = typeof item.canFork === 'boolean' ? item.canFork : true;
    const canMigrate = typeof item.canMigrate === 'boolean' ? item.canMigrate : undefined;
    const canContinueWhileActive = typeof item.canContinueWhileActive === 'boolean' ? item.canContinueWhileActive : undefined;
    const canQueueUntilIdle = typeof item.canQueueUntilIdle === 'boolean' ? item.canQueueUntilIdle : undefined;
    const executorId = optionalString(item.executorId, 80);
    const cwd = optionalString(item.cwd, 1024);
    const gitBranch = optionalString(item.gitBranch, 256);
    const model = optionalString(item.model, 160);
    const sourcePath = optionalString(item.sourcePath, 1024);

    if (item.messages !== undefined && !Array.isArray(item.messages)) {
      throw new Error(`sessions[${idx}].messages must be an array`);
    }
    const rawMessages = (item.messages ?? []) as unknown[];
    if (rawMessages.length > HOST_SESSION_MAX_MESSAGES) {
      throw new Error(`sessions[${idx}].messages exceeds maximum of ${HOST_SESSION_MAX_MESSAGES}`);
    }

    const messages = rawMessages
      .map((msg, msgIdx) => {
        if (!isObjectRecord(msg)) {
          throw new Error(`sessions[${idx}].messages[${msgIdx}] must be an object`);
        }
        const key = requireNonEmptyString(msg.key, `sessions[${idx}].messages[${msgIdx}].key`, 256);
        const role = typeof msg.role === 'string' && VALID_ROLES.has(msg.role)
          ? msg.role as 'user' | 'assistant' | 'system'
          : undefined;
        if (!role) {
          throw new Error(`sessions[${idx}].messages[${msgIdx}].role must be user, assistant, or system`);
        }
        const rawContent = typeof msg.content === 'string' ? msg.content : '';
        const content = sanitizeHostSessionText(rawContent, HOST_SESSION_MAX_MESSAGE_CHARS).trim();
        if (!content) return null;
        const msgCreatedAt = parseTimestamp(msg.createdAt, updatedAt);
        const senderName = sanitizeSingleLine(
          optionalString(msg.senderName, 80) ?? (role === 'user' ? 'User' : harnessName),
          80,
        );
        return { key, role, content, createdAt: msgCreatedAt, senderName };
      })
      .filter((msg): msg is NonNullable<typeof msg> => msg !== null);

    const declaredCount = typeof item.messageCount === 'number' && Number.isFinite(item.messageCount) && item.messageCount >= 0
      ? Math.floor(item.messageCount)
      : messages.length;
    const messageCount = Math.max(declaredCount, messages.length);
    const title = sanitizeSingleLine(
      optionalString(item.title, 200) ?? `${harnessName}: ${nativeSessionId.slice(0, 12)}`,
      160,
    );
    const fallbackPreview = messages[messages.length - 1]?.content;
    const rawPreview = optionalString(item.lastMessagePreview, 400) ?? fallbackPreview;
    const preview = rawPreview ? sanitizeSingleLine(rawPreview, 240) : undefined;

    return {
      harnessId,
      harnessName,
      nativeSessionId,
      title,
      preview,
      cwd,
      gitBranch,
      model,
      sourcePath,
      status,
      resumable,
      canTakeover,
      canFork,
      ...(canMigrate !== undefined ? { canMigrate } : {}),
      ...(canContinueWhileActive !== undefined ? { canContinueWhileActive } : {}),
      ...(canQueueUntilIdle !== undefined ? { canQueueUntilIdle } : {}),
      executorId,
      createdAt,
      updatedAt,
      messageCount,
      messages,
    };
  });

  const pruneMissing = raw.pruneMissing === true;
  const scannedHarnessesResult = sanitizeScannedHarnesses(raw.scannedHarnesses);
  const keepSessionsResult = sanitizeKeepSessions(raw.keepSessions);
  const harnesses = sanitizeBatchHarnesses(raw.harnesses);
  return {
    hostId,
    hostName,
    deviceId,
    syncedAt,
    ...(pruneMissing ? { pruneMissing: true } : {}),
    ...(scannedHarnessesResult.valid && scannedHarnessesResult.scannedHarnesses !== undefined
      ? { scannedHarnesses: scannedHarnessesResult.scannedHarnesses }
      : {}),
    ...(!scannedHarnessesResult.valid ? { scannedHarnessesInvalid: true } : {}),
    ...(keepSessionsResult.valid && keepSessionsResult.keepSessions !== undefined
      ? { keepSessions: keepSessionsResult.keepSessions }
      : {}),
    ...(!keepSessionsResult.valid ? { keepSessionsInvalid: true } : {}),
    ...(harnesses ? { harnesses } : {}),
    sessions,
  };
}

const MAX_INITIALIZED_PODS_CACHE = 500;

export function isNotFoundError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const candidate = error as { status?: unknown; statusCode?: unknown; response?: { status?: unknown }; message?: unknown };
  if (candidate.status === 404 || candidate.statusCode === 404 || candidate.response?.status === 404) {
    return true;
  }
  const msg = typeof candidate.message === 'string' ? candidate.message : String(error);
  return /\b404\b|not found/iu.test(msg);
}

/**
 * Resolve the harnessId from a Harness Chat's metadata, supporting both
 * `metadata.protocols.hostHarness.harnessId` and legacy top-level
 * `metadata.source === 'host-harness' && metadata.harnessId`.
 */
export function getHarnessChatId(chat: any): string | undefined {
  const meta = parseHostSessionMetadata(chat?.metadata);
  const protocol = getProtocolMetadata(meta, HOST_SESSION_PROTOCOL_NAMESPACE);
  if (protocol && typeof protocol.harnessId === 'string' && protocol.harnessId.trim()) {
    return protocol.harnessId.trim().toLowerCase();
  }
  if (meta.source === HOST_HARNESS_SOURCE && typeof meta.harnessId === 'string' && meta.harnessId.trim()) {
    return meta.harnessId.trim().toLowerCase();
  }
  return undefined;
}

export class HostSessionSyncService {
  private readonly logger = getLoggerFor(this);
  private readonly podAccess: PodAccessFetchProvider;
  private readonly podBaseUrlResolver: PodBaseUrlResolver;
  private readonly initializedPods = new Map<string, Set<unknown>>();

  constructor(options: HostSessionSyncServiceOptions) {
    this.podAccess = options.podAccess;
    this.podBaseUrlResolver = options.podBaseUrlResolver;
  }

  /**
   * Cache `db.init(...)` completion per `podUrl` so repeated sync/list/continue
   * calls skip redundant container initialization probes. Evicts on failure.
   */
  async ensureInitialized(db: any, podUrl: string, resources: readonly unknown[]): Promise<void> {
    const cached = this.initializedPods.get(podUrl);
    const missing = cached ? resources.filter((resource) => !cached.has(resource)) : [...resources];
    if (missing.length === 0) return;

    try {
      await db.init(...missing);
      const next = cached ?? new Set<unknown>();
      for (const resource of missing) {
        next.add(resource);
      }
      if (!cached && this.initializedPods.size >= MAX_INITIALIZED_PODS_CACHE) {
        const oldestKey = this.initializedPods.keys().next().value;
        if (oldestKey !== undefined) {
          this.initializedPods.delete(oldestKey);
        }
      }
      this.initializedPods.set(podUrl, next);
    } catch (error) {
      this.initializedPods.delete(podUrl);
      throw error;
    }
  }

  clearInitializedPods(): void {
    this.initializedPods.clear();
  }

  async openPodDb(context: HostSessionSyncContext): Promise<{
    db: any;
    podUrl: string;
    webId: string;
    podFetch: typeof fetch;
  }> {
    const auth = context.auth;
    if (!isSolidAuth(auth) || !auth.webId) {
      throw new Error(CALLER_POD_ACCESS_UNAVAILABLE);
    }

    const explicitPod = context.podUrl ?? auth.requestedPodUrl ?? auth.authorizedPodUrl;
    const resolvedPod = await this.podBaseUrlResolver(auth.webId, explicitPod);
    const podUrl = resolvedPod ? normalizeVerifiedPodRoot(resolvedPod) : undefined;

    const podFetch = await this.podAccess.getPodFetch(auth.webId, {
      auth,
      podBaseUrl: podUrl,
    });
    if (!podFetch) {
      throw new Error(podAccessError(auth.webId, auth));
    }
    if (!podUrl) {
      throw new Error('Authoritative Pod storage binding unavailable');
    }

    const db: any = drizzle(
      { fetch: podFetch, info: { webId: auth.webId, isLoggedIn: true } } as any,
      { schema, podUrl },
    );

    return { db, podUrl, webId: auth.webId, podFetch };
  }

  async syncBatch(context: HostSessionSyncContext, rawInput: unknown): Promise<HostSessionSyncResult> {
    const batch = validateAndSanitizeBatch(rawInput);
    const { db, podUrl, webId, podFetch } = await this.openPodDb(context);

    await this.ensureInitialized(db, podUrl, [
      agentResource,
      contactResource,
      chatResource,
      threadResource,
      messageResource,
      sessionResource,
    ]);

    const items: HostSessionSyncItemResult[] = [];
    const ensuredHarnesses = new Map<string, {
      harnessId: string;
      harnessName: string;
      agentIri: string;
      contactIri: string;
      chatId: string;
      chatIri: string;
      chatMetadata: Record<string, unknown>;
      lastActiveAt?: Date;
      lastMessagePreview?: string;
    }>();

    for (const session of batch.sessions) {
      let harness = ensuredHarnesses.get(session.harnessId);
      if (!harness) {
        harness = await this.ensureHarnessAssistant(
          db,
          podFetch,
          webId,
          session.harnessId,
          session.harnessName,
          batch.deviceId,
          batch.hostName,
          batch.syncedAt,
          session.updatedAt,
          session.preview,
        );
        ensuredHarnesses.set(session.harnessId, harness);
      } else if (!harness.lastActiveAt || session.updatedAt >= harness.lastActiveAt) {
        harness.lastActiveAt = session.updatedAt;
        if (session.preview) {
          harness.lastMessagePreview = session.preview;
        }
      }

      const threadLocalId = hostHarnessThreadLocalId(batch.deviceId, session.harnessId, session.nativeSessionId);
      const threadId = threadResource.buildId({ parent: harness.chatIri, id: threadLocalId });
      const threadIri = db.resolveRowIri(threadResource, { id: threadId, parent: harness.chatIri });
      const formattedTitle = formatThreadTitleWithHost(session.title, batch.hostName);

      const existingThread = await this.findByIdSafe(db, threadResource, threadId);
      const threadCreatedAt = existingThread?.createdAt instanceof Date
        ? existingThread.createdAt
        : typeof existingThread?.createdAt === 'string' && !Number.isNaN(Date.parse(existingThread.createdAt))
          ? new Date(existingThread.createdAt)
          : session.createdAt;

      const classification = workerClassificationMetadata(session.harnessId, session.harnessName);
      const protocolMeta = {
        ...classification,
        nativeSessionId: session.nativeSessionId,
        deviceId: batch.deviceId,
        hostId: batch.hostId,
        hostName: batch.hostName,
        title: session.title,
        ...(session.preview ? { preview: session.preview } : {}),
        ...(session.cwd ? { cwd: session.cwd } : {}),
        ...(session.gitBranch ? { gitBranch: session.gitBranch } : {}),
        ...(session.model ? { model: session.model } : {}),
        ...(session.sourcePath ? { sourcePath: session.sourcePath } : {}),
        messageCount: session.messageCount,
        sessionStatus: session.status,
        resumable: session.resumable,
        canTakeover: session.canTakeover,
        canFork: session.canFork,
        ...(typeof session.canMigrate === 'boolean' ? { canMigrate: session.canMigrate } : {}),
        ...(typeof session.canContinueWhileActive === 'boolean' ? { canContinueWhileActive: session.canContinueWhileActive } : {}),
        ...(typeof session.canQueueUntilIdle === 'boolean' ? { canQueueUntilIdle: session.canQueueUntilIdle } : {}),
        ...(session.executorId ? { executorId: session.executorId } : {}),
        createdAt: threadCreatedAt.toISOString(),
        updatedAt: session.updatedAt.toISOString(),
        lastSyncedAt: batch.syncedAt,
      };

      let createdThread = false;
      if (!existingThread) {
        await db.insert(threadResource).values({
          id: threadId,
          parent: harness.chatIri,
          title: formattedTitle,
          status: 'active',
          createdAt: threadCreatedAt,
          updatedAt: session.updatedAt,
          metadata: withProtocolMetadata(undefined, HOST_SESSION_PROTOCOL_NAMESPACE, protocolMeta),
        });
        createdThread = true;
      } else {
        const mergedMetadata = withProtocolMetadata(
          parseMetadata(existingThread.metadata),
          HOST_SESSION_PROTOCOL_NAMESPACE,
          protocolMeta,
        );
        await db.updateByIri(threadResource, threadIri, {
          title: formattedTitle,
          updatedAt: session.updatedAt,
          metadata: mergedMetadata,
        });
      }

      let messagesWritten = 0;
      let messagesSkipped = 0;
      if (session.messages.length > 0) {
        const existingMessageIds = new Set<string>();
        const existingMessageIris = new Set<string>();
        const existingMessageKeys = new Set<string>();
        if (!createdThread) {
          const existingMessages: any[] = await db
            .select()
            .from(messageResource)
            .where(and(eq(messageResource.parent, harness.chatIri), eq(messageResource.thread, threadIri)))
            .execute()
            .catch((error: unknown) => {
              if (isNotFoundError(error)) return [];
              throw error;
            });
          for (const existing of existingMessages) {
            if (typeof existing?.id === 'string') {
              existingMessageIds.add(existing.id);
              const resolvedIri = /^https?:\/\//u.test(existing.id)
                ? existing.id
                : db.resolveRowIri(messageResource, {
                  id: existing.id,
                  parent: existing.parent ?? harness.chatIri,
                  createdAt: existing.createdAt,
                });
              existingMessageIris.add(resolvedIri);
            }
            const existingMeta = getProtocolMetadata(parseMetadata(existing?.metadata), HOST_SESSION_PROTOCOL_NAMESPACE);
            if (typeof existingMeta?.messageKey === 'string' && existingMeta.messageKey) {
              existingMessageKeys.add(existingMeta.messageKey);
            }
          }
        }

        const newMessages: Array<Record<string, unknown>> = [];
        for (const message of session.messages) {
          const messageLocalId = hostHarnessMessageLocalId(threadLocalId, message.key);
          const messageId = messageResource.buildId({
            parent: harness.chatIri,
            id: messageLocalId,
            createdAt: message.createdAt,
          });
          const messageIri = db.resolveRowIri(messageResource, {
            id: messageId,
            parent: harness.chatIri,
            createdAt: message.createdAt,
          });
          if (
            existingMessageIds.has(messageId)
            || existingMessageIris.has(messageId)
            || existingMessageIds.has(messageIri)
            || existingMessageIris.has(messageIri)
            || existingMessageKeys.has(message.key)
          ) {
            messagesSkipped += 1;
            continue;
          }
          existingMessageKeys.add(message.key);
          newMessages.push({
            id: messageId,
            parent: harness.chatIri,
            chat: harness.chatIri,
            thread: threadIri,
            role: message.role,
            content: message.content,
            status: MessageStatus.COMPLETED,
            senderName: message.senderName,
            createdAt: message.createdAt,
            metadata: withProtocolMetadata(undefined, HOST_SESSION_PROTOCOL_NAMESPACE, {
              ...classification,
              nativeSessionId: session.nativeSessionId,
              deviceId: batch.deviceId,
              hostId: batch.hostId,
              hostName: batch.hostName,
              messageKey: message.key,
            }),
          });
        }

        if (newMessages.length > 0) {
          await db.insert(messageResource).values(newMessages);
          messagesWritten = newMessages.length;
        }
      }

      const sessionLocalId = hostHarnessSessionLocalId(batch.deviceId, session.harnessId, session.nativeSessionId);
      const sessionId = sessionResource.buildId({ id: sessionLocalId, createdAt: threadCreatedAt });
      const sessionIri = db.resolveRowIri(sessionResource, { id: sessionId, createdAt: threadCreatedAt });
      const sessionMetadata = {
        ...classification,
        title: session.title,
        ...(session.preview ? { preview: session.preview } : {}),
        deviceId: batch.deviceId,
        hostId: batch.hostId,
        hostName: batch.hostName,
        nativeSessionId: session.nativeSessionId,
        ...(session.cwd ? { cwd: session.cwd } : {}),
        ...(session.gitBranch ? { gitBranch: session.gitBranch } : {}),
        ...(session.model ? { model: session.model } : {}),
        messageCount: session.messageCount,
        sessionStatus: session.status,
        resumable: session.resumable,
        canTakeover: session.canTakeover,
        canFork: session.canFork,
        ...(typeof session.canMigrate === 'boolean' ? { canMigrate: session.canMigrate } : {}),
        ...(typeof session.canContinueWhileActive === 'boolean' ? { canContinueWhileActive: session.canContinueWhileActive } : {}),
        ...(typeof session.canQueueUntilIdle === 'boolean' ? { canQueueUntilIdle: session.canQueueUntilIdle } : {}),
        ...(session.executorId ? { executorId: session.executorId } : {}),
        createdAt: threadCreatedAt.toISOString(),
        updatedAt: session.updatedAt.toISOString(),
        lastSyncedAt: batch.syncedAt,
      };

      const existingSession = await this.findByIdSafe(db, sessionResource, sessionId);
      let createdSession = false;
      if (!existingSession) {
        await db.insert(sessionResource).values({
          id: sessionId,
          owner: webId,
          chat: harness.chatIri,
          thread: threadIri,
          tool: session.harnessId,
          status: session.status,
          createdAt: threadCreatedAt,
          updatedAt: session.updatedAt,
          metadata: sessionMetadata,
        });
        createdSession = true;
      } else {
        await db.updateByIri(sessionResource, sessionIri, {
          status: session.status,
          updatedAt: session.updatedAt,
          metadata: {
            ...parseMetadata(existingSession.metadata),
            ...sessionMetadata,
          },
        });
      }

      items.push({
        harnessId: session.harnessId,
        nativeSessionId: session.nativeSessionId,
        deviceId: batch.deviceId,
        agentIri: harness.agentIri,
        contactIri: harness.contactIri,
        chatIri: harness.chatIri,
        threadIri,
        sessionIri,
        messagesWritten,
        messagesSkipped,
        createdThread,
        createdSession,
      });
    }

    for (const harness of ensuredHarnesses.values()) {
      const mergedDevices = mergeHarnessDevices(harness.chatMetadata.devices, {
        deviceId: batch.deviceId,
        hostName: batch.hostName,
        lastSeenAt: batch.syncedAt,
      });
      const nextChatMetadata = {
        ...harness.chatMetadata,
        ...workerClassificationMetadata(harness.harnessId, harness.harnessName),
        devices: mergedDevices,
      };
      await db.updateByIri(chatResource, harness.chatIri, {
        ...(harness.lastActiveAt ? { lastActiveAt: harness.lastActiveAt } : {}),
        ...(harness.lastMessagePreview ? { lastMessagePreview: harness.lastMessagePreview } : {}),
        metadata: nextChatMetadata,
        updatedAt: new Date(batch.syncedAt),
      });
    }

    return {
      podUrl,
      hostId: batch.hostId,
      hostName: batch.hostName,
      deviceId: batch.deviceId,
      syncedAt: batch.syncedAt,
      syncedCount: items.length,
      items,
    };
  }

  async listSessions(context: HostSessionSyncContext, filter: HostSessionListFilter = {}): Promise<{
    podUrl: string;
    sessions: ProjectedHostSession[];
  }> {
    const { db, podUrl } = await this.openPodDb(context);
    await this.ensureInitialized(db, podUrl, [chatResource, threadResource]);

    const limit = typeof filter.limit === 'number' && Number.isFinite(filter.limit) && filter.limit > 0
      ? Math.min(Math.floor(filter.limit), HOST_SESSION_MAX_LIST_LIMIT)
      : 50;
    const harnessFilter = filter.harness?.trim().toLowerCase();
    const hostFilter = filter.host?.trim();
    const deviceFilter = filter.device?.trim();

    let chats: any[] = [];
    try {
      chats = await db.select().from(chatResource).execute();
    } catch (error) {
      if (isNotFoundError(error)) {
        return { podUrl, sessions: [] };
      }
      this.logger.warn(`Failed to list host session chats: ${error}`);
      throw error;
    }

    const harnessChatIris: string[] = [];
    for (const chat of chats) {
      const chatHarnessId = getHarnessChatId(chat);
      if (!chatHarnessId) continue;
      if (harnessFilter && chatHarnessId !== harnessFilter) continue;
      const chatIri = typeof chat.id === 'string' && /^https?:\/\//u.test(chat.id)
        ? chat.id
        : db.resolveRowIri(chatResource, { id: chat.id });
      harnessChatIris.push(chatIri);
    }

    if (harnessChatIris.length === 0) {
      return { podUrl, sessions: [] };
    }

    const threadBatches: any[][] = await Promise.all(
      harnessChatIris.map(async (chatIri) => {
        try {
          return await db.select().from(threadResource).where(eq(threadResource.parent, chatIri)).execute();
        } catch (error) {
          if (isNotFoundError(error)) return [];
          this.logger.warn(`Failed to list host session threads for chat ${chatIri}: ${error}`);
          throw error;
        }
      }),
    );
    const rows: any[] = threadBatches.flat();

    const projected: ProjectedHostSession[] = [];
    for (const row of rows) {
      const metadata = parseMetadata(row?.metadata);
      const protocol = getProtocolMetadata(metadata, HOST_SESSION_PROTOCOL_NAMESPACE);
      if (!protocol) continue;

      const harnessId = typeof protocol.harnessId === 'string' ? protocol.harnessId : '';
      const hostId = typeof protocol.hostId === 'string' ? protocol.hostId : '';
      const deviceId = typeof protocol.deviceId === 'string' ? protocol.deviceId : hostId;
      if (!harnessId || !hostId) continue;
      if (harnessFilter && harnessId.toLowerCase() !== harnessFilter) continue;
      if (hostFilter && hostId !== hostFilter) continue;
      if (deviceFilter && deviceId !== deviceFilter) continue;

      const threadIri = typeof row.id === 'string' && /^https?:\/\//u.test(row.id)
        ? row.id
        : db.resolveRowIri(threadResource, { id: row.id, parent: row.parent });
      const createdAt = row.createdAt instanceof Date
        ? row.createdAt.toISOString()
        : String(row.createdAt ?? (typeof protocol.createdAt === 'string' ? protocol.createdAt : new Date(0).toISOString()));
      const updatedAt = row.updatedAt instanceof Date
        ? row.updatedAt.toISOString()
        : String(row.updatedAt ?? (typeof protocol.updatedAt === 'string' ? protocol.updatedAt : createdAt));
      const sessionStatus: HostSessionStatus = typeof protocol.sessionStatus === 'string' && VALID_STATUSES.has(protocol.sessionStatus)
        ? protocol.sessionStatus as HostSessionStatus
        : 'completed';

      projected.push({
        id: String(row.id ?? threadIri),
        threadIri,
        chatIri: String(row.parent ?? ''),
        source: typeof protocol.source === 'string' ? protocol.source : HOST_HARNESS_SOURCE,
        surfaceRole: typeof protocol.surfaceRole === 'string' ? protocol.surfaceRole : HOST_HARNESS_SURFACE_ROLE,
        hideableAsWorker: protocol.hideableAsWorker !== false,
        harnessId,
        harnessName: typeof protocol.harnessName === 'string' ? protocol.harnessName : harnessId,
        nativeSessionId: typeof protocol.nativeSessionId === 'string' ? protocol.nativeSessionId : '',
        deviceId,
        hostId,
        hostName: typeof protocol.hostName === 'string' ? protocol.hostName : hostId,
        title: typeof protocol.title === 'string' ? protocol.title : (typeof row.title === 'string' ? row.title : harnessId),
        ...(typeof protocol.preview === 'string' ? { preview: protocol.preview } : {}),
        ...(typeof protocol.cwd === 'string' ? { cwd: protocol.cwd } : {}),
        ...(typeof protocol.gitBranch === 'string' ? { gitBranch: protocol.gitBranch } : {}),
        ...(typeof protocol.model === 'string' ? { model: protocol.model } : {}),
        ...(typeof protocol.sourcePath === 'string' ? { sourcePath: protocol.sourcePath } : {}),
        status: sessionStatus,
        sessionStatus,
        resumable: protocol.resumable === true,
        canTakeover: typeof protocol.canTakeover === 'boolean' ? protocol.canTakeover : protocol.resumable === true,
        canFork: typeof protocol.canFork === 'boolean' ? protocol.canFork : true,
        ...(typeof protocol.canMigrate === 'boolean' ? { canMigrate: protocol.canMigrate } : {}),
        ...(typeof protocol.canContinueWhileActive === 'boolean' ? { canContinueWhileActive: protocol.canContinueWhileActive } : {}),
        ...(typeof protocol.canQueueUntilIdle === 'boolean' ? { canQueueUntilIdle: protocol.canQueueUntilIdle } : {}),
        ...(typeof protocol.executorId === 'string' ? { executorId: protocol.executorId } : {}),
        messageCount: typeof protocol.messageCount === 'number' ? protocol.messageCount : 0,
        createdAt,
        updatedAt,
        ...(typeof protocol.lastSyncedAt === 'string' ? { lastSyncedAt: protocol.lastSyncedAt } : {}),
      });
    }

    projected.sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
    return {
      podUrl,
      sessions: projected.slice(0, limit),
    };
  }

  private async ensureHarnessAssistant(
    db: any,
    podFetch: typeof fetch,
    webId: string,
    harnessId: string,
    harnessName: string,
    deviceId: string,
    hostName: string,
    syncedAt: string,
    lastActiveAt: Date,
    lastMessagePreview: string | undefined,
  ): Promise<{
    harnessId: string;
    harnessName: string;
    agentIri: string;
    contactIri: string;
    chatId: string;
    chatIri: string;
    chatMetadata: Record<string, unknown>;
    lastActiveAt?: Date;
    lastMessagePreview?: string;
  }> {
    const now = new Date();
    const classification = workerClassificationMetadata(harnessId, harnessName);
    const agentId = agentResource.buildId({ id: hostHarnessAgentLocalId(harnessId) });
    const agentIri = db.resolveRowIri(agentResource, { id: agentId });
    const existingAgent = await this.findByIdSafe(db, agentResource, agentId);
    if (!existingAgent) {
      await db.insert(agentResource).values({
        id: agentId,
        name: harnessName,
        provider: HOST_HARNESS_SOURCE,
        enabled: true,
        metadata: classification,
        createdAt: now,
        updatedAt: now,
      });
    }

    const contactId = contactResource.buildId({ id: hostHarnessContactLocalId(harnessId) });
    const contactIri = db.resolveRowIri(contactResource, { id: contactId });
    const existingContact = await this.findByIdSafe(db, contactResource, contactId);
    if (!existingContact) {
      // Remove default rdfType from the ORM insert plan before executing so drizzle-solid
      // does not emit a literal PersonContact triple; PATCH the authoritative NamedNodes right after.
      const plan = db.insert(contactResource).values({
        id: contactId,
        name: harnessName,
        contactType: ContactType.AGENT,
        about: agentIri,
        createdAt: now,
        updatedAt: now,
      }).toIR();
      for (const row of plan.rows) {
        delete row.rdfType;
      }
      await db.session.execute({ type: 'insert', table: contactResource, values: plan.rows[0], plan });
      await patchResourceUriArrays(podFetch, contactIri, [
        {
          predicate: contactResource.columns.rdfType.options.predicate,
          isArray: contactResource.columns.rdfType.options.isArray,
          baseType: contactResource.columns.rdfType.options.baseType,
          values: [contactResource.getType(), ContactClass.AGENT],
        },
      ]);
    }

    const chatId = chatResource.buildId({ id: hostHarnessChatLocalId(harnessId) });
    const chatIri = db.resolveRowIri(chatResource, { id: chatId });
    const existingChat = await this.findByIdSafe(db, chatResource, chatId);
    const existingChatMetadata = existingChat ? parseMetadata(existingChat.metadata) : {};
    const initialDevices = mergeHarnessDevices(existingChatMetadata.devices, {
      deviceId,
      hostName,
      lastSeenAt: syncedAt,
    });
    const chatMetadata: Record<string, unknown> = {
      ...existingChatMetadata,
      ...classification,
      devices: initialDevices,
    };

    if (!existingChat) {
      await db.insert(chatResource).values({
        id: chatId,
        title: harnessName,
        contact: contactIri,
        status: 'active',
        lastActiveAt,
        ...(lastMessagePreview ? { lastMessagePreview } : {}),
        metadata: chatMetadata,
        createdAt: now,
        updatedAt: now,
      });
      await patchResourceUriArrays(podFetch, chatIri, [
        {
          predicate: chatResource.columns.participants.options.predicate,
          isArray: chatResource.columns.participants.options.isArray,
          baseType: chatResource.columns.participants.options.baseType,
          values: [webId, contactIri],
        },
      ]);
    }

    return {
      harnessId,
      harnessName,
      agentIri,
      contactIri,
      chatId,
      chatIri,
      chatMetadata,
      lastActiveAt,
      lastMessagePreview,
    };
  }

  async findByIdSafe(db: any, resource: unknown, id: string): Promise<any | null> {
    try {
      const row = await db.findById(resource, id);
      return row ?? null;
    } catch {
      return null;
    }
  }
}
