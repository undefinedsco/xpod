import { createHash } from 'node:crypto';
import {
  SuperAgentAlignmentStatus,
  SuperAgentBindingRole,
  SuperAgentBindingStatus,
  superAgentBindingResource,
  superAgentBindingResourceId,
  type SuperAgentAlignmentStatusValue,
  type SuperAgentBindingRoleValue,
  type SuperAgentBindingRow,
  type SuperAgentBindingStatusValue,
} from '@undefineds.co/models';
import type { ContinueMode } from '@undefineds.co/xpod-client';
import { getLoggerFor } from 'global-logger-factory';
import { isSolidAuth } from '../../auth/AuthContext';
import type { HostSessionSyncContext, HostSessionSyncService } from '../HostSessionSyncService';
import { deriveHostSessionCatalogKey, type HostSessionCatalogEntry } from './catalog';
import type { HostSessionDataPlane } from './data-plane';

const logger = getLoggerFor('HostSessionSuperAgentService');

export const SUPERAGENT_ENVELOPE_MAX_CHARS = 4_000;
export const SUPERAGENT_DEFAULT_CONTROL_FILE = 'ROADMAP.md';
export const SUPERAGENT_DEFAULT_META_RULES_FILE = 'wiki/symphony-meta-rules.md';
export const SUPERAGENT_AGENTS_DOC_REL_PATH = 'agents/__secretary__/AGENTS.md';
export const SUPERAGENT_SYMPHONY_SKILL_REL_PATH = 'agents/__secretary__/skills/symphony/SKILL.md';
export const SUPERAGENT_XPOD_CLI_SKILL_REL_PATH = 'agents/__secretary__/skills/xpod-cli/SKILL.md';

export const DEFAULT_SUPERAGENT_BINDINGS_CACHE_TTL_MS = 60_000;
export const DEFAULT_SUPERAGENT_BINDINGS_CACHE_MAX_ENTRIES = 500;
export const DEFAULT_SUPERAGENT_BINDINGS_READ_TIMEOUT_MS = 3_000;

const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/u;
const URL_SCHEME_RE = /^[a-z][a-z0-9+.-]*:/iu;

export interface HostSessionSuperAgentSummary {
  resourceId: string;
  sessionKey: string;
  role: SuperAgentBindingRoleValue;
  status: SuperAgentBindingStatusValue;
  alignmentStatus: SuperAgentAlignmentStatusValue;
  authorityRoot: string;
  roadmapUrl?: string;
  agentsDocUrl?: string;
  skillsChecksum?: string;
  alignmentError?: string;
  promotedAt: string;
  lastAlignedAt?: string;
  demotedAt?: string;
  updatedAt: string;
}

export interface HostSessionSuperAgentRecord extends HostSessionSuperAgentSummary {
  owner: string;
  harnessId: string;
  deviceId: string;
  nativeSessionId: string;
  title?: string;
  cwd?: string;
  createdAt: string;
}

export interface PodAuthorityAlignmentEnvelopeInput {
  podUrl: string;
  webId: string;
  sessionKey: string;
  harnessId: string;
  nativeSessionId: string;
  deviceId: string;
  title?: string;
  cwd?: string;
  controlRecordPath?: string;
  projectPath?: string;
}

export interface PodAuthorityAlignmentEnvelope {
  prompt: string;
  authorityRoot: string;
  roadmapUrl?: string;
  metaRulesUrl?: string;
  agentsDocUrl: string;
  symphonySkillUrl: string;
  xpodCliSkillUrl: string;
  skillsChecksum: string;
}

function normalizePodRoot(rawPodUrl: string): string {
  const trimmed = rawPodUrl.trim();
  if (!trimmed) {
    throw new Error('podUrl is required to build a SuperAgent authority envelope');
  }
  return trimmed.endsWith('/') ? trimmed : `${trimmed}/`;
}

function validatePodRelativeCandidate(
  value: string,
  label: string,
  isContainer: boolean,
): string[] {
  if (CONTROL_CHAR_RE.test(value)) {
    throw Object.assign(new Error(`${label} must not contain control characters`), { statusCode: 400 });
  }
  if (URL_SCHEME_RE.test(value) || value.startsWith('/') || value.includes('\\')) {
    throw Object.assign(new Error(`${label} must be a safe Pod-relative path`), { statusCode: 400 });
  }
  if (value.includes('?') || value.includes('#')) {
    throw Object.assign(new Error(`${label} must not include query strings or fragments`), { statusCode: 400 });
  }
  if (!isContainer && value.endsWith('/')) {
    throw Object.assign(new Error(`${label} must point to a resource, not a container`), { statusCode: 400 });
  }
  const withoutTrailingSlash = isContainer ? value.replace(/\/+$/u, '') : value;
  if (!withoutTrailingSlash) {
    throw Object.assign(new Error(`${label} must be a non-empty Pod-relative path`), { statusCode: 400 });
  }
  const segments = withoutTrailingSlash.split('/');
  for (const segment of segments) {
    if (!segment || segment === '.' || segment === '..') {
      throw Object.assign(new Error(`${label} contains an invalid path segment`), { statusCode: 400 });
    }
  }
  return segments;
}

/**
 * Validates and normalizes an optional Pod-relative path.
 * Rejects absolute paths, URL schemes, backslashes, query/hash fragments,
 * control characters, invalid percent-encoding, and `.` / `..` / empty segments
 * in both raw and percent-decoded forms.
 */
export function normalizeSafePodRelativePath(
  raw: string | undefined,
  label: string,
  options: { isContainer?: boolean } = {},
): string | undefined {
  if (raw === undefined) return undefined;
  if (CONTROL_CHAR_RE.test(raw)) {
    throw Object.assign(new Error(`${label} must not contain control characters`), { statusCode: 400 });
  }
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const isContainer = options.isContainer === true;
  const segments = validatePodRelativeCandidate(trimmed, label, isContainer);
  if (trimmed.includes('%')) {
    let decoded: string;
    try {
      decoded = decodeURIComponent(trimmed);
    } catch {
      throw Object.assign(new Error(`${label} contains invalid percent-encoding`), { statusCode: 400 });
    }
    validatePodRelativeCandidate(decoded, label, isContainer);
  }
  const normalized = segments.join('/');
  return isContainer ? `${normalized}/` : normalized;
}

function toIsoString(value: Date | string | null | undefined): string | undefined {
  if (!value) return undefined;
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? undefined : value.toISOString();
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? undefined : new Date(parsed).toISOString();
}

function redactShortError(raw: unknown): string {
  const message = raw instanceof Error ? raw.message : String(raw ?? 'alignment_failed');
  return message
    .replace(/\b(Bearer|XpodNode)\s+\S+/giu, '$1 [REDACTED]')
    .replace(/\b(?:sk-[A-Za-z0-9._-]{8,}|ghp_[A-Za-z0-9]{12,}|github_pat_[A-Za-z0-9_]{12,})/gu, '[REDACTED]')
    .replace(/[\r\n]+/gu, ' ')
    .trim()
    .slice(0, 320);
}

/**
 * Builds the canonical, runtime-adapted Pod Authority Alignment Envelope injected
 * into promoted host CLI SuperAgent sessions. Strictly bounded to <= 4,000 chars.
 * References only real `xpod` CLI commands (never `pod_read_file` or `xpod obj`).
 */
export function buildPodAuthorityAlignmentEnvelope(
  input: PodAuthorityAlignmentEnvelopeInput,
): PodAuthorityAlignmentEnvelope {
  const authorityRoot = normalizePodRoot(input.podUrl);
  const safeProjectPath = normalizeSafePodRelativePath(input.projectPath, 'projectPath', { isContainer: true });
  const safeControlRecordPath = normalizeSafePodRelativePath(input.controlRecordPath, 'controlRecordPath');

  const projectRootUrl = safeProjectPath ? new URL(safeProjectPath, authorityRoot).toString() : undefined;
  const roadmapUrl = safeControlRecordPath
    ? new URL(safeControlRecordPath, authorityRoot).toString()
    : (projectRootUrl ? new URL(SUPERAGENT_DEFAULT_CONTROL_FILE, projectRootUrl).toString() : undefined);
  const metaRulesUrl = projectRootUrl
    ? new URL(SUPERAGENT_DEFAULT_META_RULES_FILE, projectRootUrl).toString()
    : undefined;
  const agentsDocUrl = new URL(SUPERAGENT_AGENTS_DOC_REL_PATH, authorityRoot).toString();
  const symphonySkillUrl = new URL(SUPERAGENT_SYMPHONY_SKILL_REL_PATH, authorityRoot).toString();
  const xpodCliSkillUrl = new URL(SUPERAGENT_XPOD_CLI_SKILL_REL_PATH, authorityRoot).toString();

  const controlPlaneLines = [
    ...(roadmapUrl
      ? [`- Control Record: ${roadmapUrl}`]
      : ['- Project Control Record: discover via `xpod list projects/` (locate your project\'s `ROADMAP.md`)']),
    ...(metaRulesUrl ? [`- Meta Rules: ${metaRulesUrl}`] : []),
    `- Secretary Agents Guide: ${agentsDocUrl}`,
    `- Progressive Skills: ${symphonySkillUrl} | ${xpodCliSkillUrl}`,
  ];

  const headerLines = [
    '# SuperAgent Promotion — Pod Authority Alignment',
    '',
    'This host session has been promoted to a **SuperAgent** aligned with the user Pod as single source of truth.',
    '',
    '## Authoritative Binding',
    `- Pod Root: ${authorityRoot}`,
    `- WebID: ${input.webId}`,
    `- Session Key: ${input.sessionKey}`,
    `- Runtime: ${input.harnessId} (${input.nativeSessionId}) on device ${input.deviceId}`,
    ...(input.cwd ? [`- Workspace: ${input.cwd}`] : []),
    '',
    '## Authoritative Control Plane (Read via `xpod` CLI)',
    ...controlPlaneLines,
    '',
    '## Pod Tool Surface (Host CLI)',
    '- Verify identity: `xpod auth status --json`',
    '- Discover containers: `xpod list projects/`',
    '- Read resource: `xpod get <path>`',
    '- Read ETag: `xpod head <path> --json`',
    '- Conditional write-back: `xpod put <path> --from <file> --if-match <etag>`',
    '- Structured Pod data (RDF/SPARQL): `xpod rdf sparql <query>`',
    '- Task orchestration: `xpod task ...`',
    '- Never assume private in-session tool names exist; operate on Pod via `xpod` CLI.',
    '',
    '## Symphony Operating Discipline',
    roadmapUrl
      ? '1. Pre-flight alignment scan: read the bound control record + open PRs/RCs/workers before modifying code or dispatching work.'
      : '1. Pre-flight alignment scan: discover the active project via `xpod list projects/`, read its control record + open PRs/RCs/workers before modifying code or dispatching work.',
    '2. Zero private per-session ledgers: all durable status, blockers, and decisions go back into the Pod control record with ETag (`--if-match`).',
    '3. Single release lock: never interrupt or hijack an active staging/RC release run.',
    '4. Independent verification: require deterministic checks and an independent reviewer verdict before merging PRs.',
    '5. Cost discipline: never use top-tier flagship models (e.g. astra) for smoke tests or alignment pings; use the cheapest available model.',
    '6. Runtime safety: never disturb sibling remote-control or desktop-app sessions.',
    '',
    '## Required Confirmation',
    'Confirm promotion by briefly replying with:',
    '1. Your bound Pod Root and Session Key.',
    roadmapUrl
      ? `2. Whether \`xpod auth status --json\` succeeds and the current headline/status of \`${roadmapUrl}\` (if reachable in this turn).`
      : '2. Whether `xpod auth status --json` succeeds and the current headline/status of the discovered project control record (if reachable in this turn).',
    '3. Confirmation that future work will align against Pod as the sole authority.',
  ];

  const prompt = headerLines.join('\n');
  if (prompt.length > SUPERAGENT_ENVELOPE_MAX_CHARS) {
    throw new Error(
      `Pod authority alignment envelope exceeds ${SUPERAGENT_ENVELOPE_MAX_CHARS} chars (got ${prompt.length})`,
    );
  }

  const checksumSource = [
    authorityRoot,
    roadmapUrl,
    metaRulesUrl,
    agentsDocUrl,
    symphonySkillUrl,
    xpodCliSkillUrl,
    prompt,
  ].filter(Boolean).join('\n');
  const skillsChecksum = `sha256-${createHash('sha256').update(checksumSource).digest('hex').slice(0, 16)}`;

  return {
    prompt,
    authorityRoot,
    ...(roadmapUrl ? { roadmapUrl } : {}),
    ...(metaRulesUrl ? { metaRulesUrl } : {}),
    agentsDocUrl,
    symphonySkillUrl,
    xpodCliSkillUrl,
    skillsChecksum,
  };
}

function rowToRecord(row: Partial<SuperAgentBindingRow> & { id?: string }): HostSessionSuperAgentRecord | null {
  const sessionKey = typeof row.sessionKey === 'string' ? row.sessionKey.trim() : '';
  const authorityRoot = typeof row.authorityRoot === 'string' ? row.authorityRoot.trim() : '';
  if (!sessionKey || !authorityRoot) return null;
  const resourceId = typeof row.id === 'string' && row.id.trim()
    ? row.id.trim()
    : superAgentBindingResourceId(sessionKey);
  const role: SuperAgentBindingRoleValue = row.role === SuperAgentBindingRole.SUPERAGENT
    ? SuperAgentBindingRole.SUPERAGENT
    : SuperAgentBindingRole.SUPERAGENT;
  const status: SuperAgentBindingStatusValue = row.status === SuperAgentBindingStatus.DEMOTED
    ? SuperAgentBindingStatus.DEMOTED
    : SuperAgentBindingStatus.PROMOTED;
  const alignmentStatus: SuperAgentAlignmentStatusValue = (
    row.alignmentStatus === SuperAgentAlignmentStatus.ALIGNED
    || row.alignmentStatus === SuperAgentAlignmentStatus.QUEUED
    || row.alignmentStatus === SuperAgentAlignmentStatus.FAILED
    || row.alignmentStatus === SuperAgentAlignmentStatus.PENDING
  )
    ? row.alignmentStatus
    : SuperAgentAlignmentStatus.PENDING;
  const nowIso = new Date().toISOString();
  const promotedAt = toIsoString(row.promotedAt) ?? nowIso;
  const updatedAt = toIsoString(row.updatedAt) ?? promotedAt;
  const createdAt = toIsoString(row.createdAt) ?? promotedAt;
  return {
    resourceId,
    owner: typeof row.owner === 'string' ? row.owner : '',
    sessionKey,
    harnessId: typeof row.harnessId === 'string' ? row.harnessId : '',
    deviceId: typeof row.deviceId === 'string' ? row.deviceId : '',
    nativeSessionId: typeof row.nativeSessionId === 'string' ? row.nativeSessionId : '',
    ...(typeof row.title === 'string' && row.title.trim() ? { title: row.title.trim() } : {}),
    ...(typeof row.cwd === 'string' && row.cwd.trim() ? { cwd: row.cwd.trim() } : {}),
    role,
    status,
    authorityRoot,
    ...(typeof row.roadmapUrl === 'string' && row.roadmapUrl.trim() ? { roadmapUrl: row.roadmapUrl.trim() } : {}),
    ...(typeof row.agentsDocUrl === 'string' && row.agentsDocUrl.trim() ? { agentsDocUrl: row.agentsDocUrl.trim() } : {}),
    ...(typeof row.skillsChecksum === 'string' && row.skillsChecksum.trim() ? { skillsChecksum: row.skillsChecksum.trim() } : {}),
    alignmentStatus,
    ...(typeof row.alignmentError === 'string' && row.alignmentError.trim() ? { alignmentError: row.alignmentError.trim() } : {}),
    promotedAt,
    ...(toIsoString(row.lastAlignedAt) ? { lastAlignedAt: toIsoString(row.lastAlignedAt)! } : {}),
    ...(toIsoString(row.demotedAt) ? { demotedAt: toIsoString(row.demotedAt)! } : {}),
    createdAt,
    updatedAt,
  };
}

export function toSuperAgentSummary(record: HostSessionSuperAgentRecord): HostSessionSuperAgentSummary {
  const {
    owner: _owner,
    harnessId: _harnessId,
    deviceId: _deviceId,
    nativeSessionId: _nativeSessionId,
    title: _title,
    cwd: _cwd,
    createdAt: _createdAt,
    ...summary
  } = record;
  return summary;
}

export interface HostSessionSuperAgentServiceOptions {
  syncService: Pick<HostSessionSyncService, 'openPodDb' | 'ensureInitialized'>;
  dataPlane: Pick<HostSessionDataPlane, 'listSessions' | 'continueSession'>;
  now?: () => Date;
  bindingsCacheTtlMs?: number;
  bindingsCacheMaxEntries?: number;
  bindingsReadTimeoutMs?: number;
}

export interface PromoteHostSessionOptions {
  model?: string;
  waitMs?: number;
  align?: boolean;
  mode?: ContinueMode;
  controlRecordPath?: string;
  projectPath?: string;
}

export interface HostSessionSuperAgentHttpResult {
  statusCode: number;
  payload: Record<string, unknown>;
}

interface CachedBindingsEntry {
  ownerKey: string;
  podKey: string;
  records: HostSessionSuperAgentRecord[];
  expiresAtMs: number;
}

function normalizeCachePart(raw: string | undefined): string {
  if (!raw) return '';
  const trimmed = raw.trim();
  return trimmed ? trimmed.replace(/\/+$/u, '') : '';
}

function extractContextCacheParts(context: HostSessionSyncContext): {
  ownerKey: string;
  podKey: string;
  cacheKey: string;
} {
  const ownerKey = isSolidAuth(context.auth) ? normalizeCachePart(context.auth.webId) : '';
  const podKey = normalizeCachePart(
    context.podUrl ?? (isSolidAuth(context.auth) ? (context.auth.requestedPodUrl ?? context.auth.authorizedPodUrl) : undefined),
  );
  return {
    ownerKey,
    podKey,
    cacheKey: `${ownerKey}\0${podKey}`,
  };
}

function cloneRecords(records: readonly HostSessionSuperAgentRecord[]): HostSessionSuperAgentRecord[] {
  return records.map((record) => ({ ...record }));
}

function filterBindings(
  records: readonly HostSessionSuperAgentRecord[],
  includeDemoted: boolean,
): HostSessionSuperAgentRecord[] {
  const filtered = includeDemoted
    ? records
    : records.filter((item) => item.status === SuperAgentBindingStatus.PROMOTED);
  return cloneRecords(filtered);
}

/**
 * Authoritative Pod-backed service managing promotion and demotion of resumable
 * host harness sessions to SuperAgents using `@undefineds.co/models` + `drizzle-solid`.
 *
 * Strictly capability-driven: zero `if (harness === ...)` branching.
 */
export class HostSessionSuperAgentService {
  private readonly syncService: Pick<HostSessionSyncService, 'openPodDb' | 'ensureInitialized'>;
  private readonly dataPlane: Pick<HostSessionDataPlane, 'listSessions' | 'continueSession'>;
  private readonly now: () => Date;
  private readonly bindingsCacheTtlMs: number;
  private readonly bindingsCacheMaxEntries: number;
  private readonly bindingsReadTimeoutMs: number;
  private readonly bindingsCache = new Map<string, CachedBindingsEntry>();
  private readonly inFlightReads = new Map<string, Promise<HostSessionSuperAgentRecord[]>>();
  private cacheEpoch = 0;

  public constructor(options: HostSessionSuperAgentServiceOptions) {
    this.syncService = options.syncService;
    this.dataPlane = options.dataPlane;
    this.now = options.now ?? (() => new Date());
    this.bindingsCacheTtlMs = Math.max(0, options.bindingsCacheTtlMs ?? DEFAULT_SUPERAGENT_BINDINGS_CACHE_TTL_MS);
    this.bindingsCacheMaxEntries = Math.max(1, options.bindingsCacheMaxEntries ?? DEFAULT_SUPERAGENT_BINDINGS_CACHE_MAX_ENTRIES);
    this.bindingsReadTimeoutMs = Math.max(0, options.bindingsReadTimeoutMs ?? DEFAULT_SUPERAGENT_BINDINGS_READ_TIMEOUT_MS);
  }

  public invalidateBindingsCache(
    context: HostSessionSyncContext,
    resolved?: { webId?: string; podUrl?: string },
  ): void {
    this.cacheEpoch += 1;
    const { ownerKey, podKey } = extractContextCacheParts(context);
    const ownerKeys = new Set([ownerKey, normalizeCachePart(resolved?.webId)].filter(Boolean));
    const podKeys = new Set([podKey, normalizeCachePart(resolved?.podUrl)].filter(Boolean));

    for (const [key, entry] of this.bindingsCache.entries()) {
      if (
        (entry.ownerKey && ownerKeys.has(entry.ownerKey))
        || (entry.podKey && podKeys.has(entry.podKey))
      ) {
        this.bindingsCache.delete(key);
      }
    }
    for (const key of this.inFlightReads.keys()) {
      const [inFlightOwner = '', inFlightPod = ''] = key.split('\0');
      if (
        (inFlightOwner && ownerKeys.has(inFlightOwner))
        || (inFlightPod && podKeys.has(inFlightPod))
      ) {
        this.inFlightReads.delete(key);
      }
    }
  }

  private getCachedBindings(cacheKey: string): HostSessionSuperAgentRecord[] | undefined {
    if (this.bindingsCacheTtlMs <= 0) return undefined;
    const entry = this.bindingsCache.get(cacheKey);
    if (!entry) return undefined;
    if (entry.expiresAtMs <= this.now().getTime()) {
      this.bindingsCache.delete(cacheKey);
      return undefined;
    }
    // Refresh insertion order for LRU-like eviction.
    this.bindingsCache.delete(cacheKey);
    this.bindingsCache.set(cacheKey, entry);
    return entry.records;
  }

  private setCachedBindings(
    cacheKey: string,
    ownerKey: string,
    podKey: string,
    records: HostSessionSuperAgentRecord[],
  ): void {
    if (this.bindingsCacheTtlMs <= 0) return;
    this.bindingsCache.delete(cacheKey);
    const nowMs = this.now().getTime();
    while (this.bindingsCache.size >= this.bindingsCacheMaxEntries) {
      const oldestKey = this.bindingsCache.keys().next().value;
      if (oldestKey === undefined) break;
      this.bindingsCache.delete(oldestKey);
    }
    this.bindingsCache.set(cacheKey, {
      ownerKey,
      podKey,
      records,
      expiresAtMs: nowMs + this.bindingsCacheTtlMs,
    });
  }

  private async openInitializedDb(context: HostSessionSyncContext): Promise<{
    db: any;
    podUrl: string;
    webId: string;
  }> {
    const { db, podUrl, webId } = await this.syncService.openPodDb(context);
    await this.syncService.ensureInitialized(db, podUrl, [superAgentBindingResource]);
    return { db, podUrl, webId };
  }

  private async readBindingsFromPod(context: HostSessionSyncContext): Promise<{
    records: HostSessionSuperAgentRecord[];
    webId: string;
    podUrl: string;
  }> {
    const { db, podUrl, webId } = await this.openInitializedDb(context);
    const rows = await db.select().from(superAgentBindingResource).execute();
    const records = (Array.isArray(rows) ? rows : [])
      .map((row) => rowToRecord(row as Partial<SuperAgentBindingRow> & { id?: string }))
      .filter((item): item is HostSessionSuperAgentRecord => item !== null)
      .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
    return { records, webId, podUrl };
  }

  private async fetchBindingsWithCache(context: HostSessionSyncContext): Promise<HostSessionSuperAgentRecord[]> {
    const { ownerKey, podKey, cacheKey } = extractContextCacheParts(context);
    const cached = this.getCachedBindings(cacheKey);
    if (cached) return cached;

    if (this.bindingsCacheTtlMs > 0) {
      const existingInFlight = this.inFlightReads.get(cacheKey);
      if (existingInFlight) return existingInFlight;
    }

    const startEpoch = this.cacheEpoch;
    const readPromise = (async () => {
      const rawRead = this.readBindingsFromPod(context);
      let result: { records: HostSessionSuperAgentRecord[]; webId: string; podUrl: string };
      if (this.bindingsReadTimeoutMs > 0) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          const timeoutPromise = new Promise<never>((_, reject) => {
            timer = setTimeout(() => {
              reject(new Error(`SuperAgent binding list timed out after ${this.bindingsReadTimeoutMs}ms`));
            }, this.bindingsReadTimeoutMs);
            timer.unref?.();
          });
          rawRead.catch(() => undefined);
          result = await Promise.race([rawRead, timeoutPromise]);
        } finally {
          if (timer) clearTimeout(timer);
        }
      } else {
        result = await rawRead;
      }
      if (this.bindingsCacheTtlMs > 0 && this.cacheEpoch === startEpoch) {
        const resolvedOwnerKey = normalizeCachePart(result.webId) || ownerKey;
        const resolvedPodKey = normalizeCachePart(result.podUrl) || podKey;
        this.setCachedBindings(cacheKey, resolvedOwnerKey, resolvedPodKey, result.records);
      }
      return result.records;
    })();

    if (this.bindingsCacheTtlMs > 0) {
      while (this.inFlightReads.size >= this.bindingsCacheMaxEntries) {
        const oldestKey = this.inFlightReads.keys().next().value;
        if (oldestKey === undefined) break;
        this.inFlightReads.delete(oldestKey);
      }
      this.inFlightReads.set(cacheKey, readPromise);
      readPromise.finally(() => {
        if (this.inFlightReads.get(cacheKey) === readPromise) {
          this.inFlightReads.delete(cacheKey);
        }
      }).catch(() => undefined);
    }

    return readPromise;
  }

  public async listBindings(
    context: HostSessionSyncContext,
    options: { includeDemoted?: boolean; failOpen?: boolean } = {},
  ): Promise<HostSessionSuperAgentRecord[]> {
    const includeDemoted = options.includeDemoted === true;
    try {
      const records = await this.fetchBindingsWithCache(context);
      return filterBindings(records, includeDemoted);
    } catch (error) {
      if (options.failOpen) {
        logger.debug(`SuperAgent binding list failed open: ${redactShortError(error)}`);
        return [];
      }
      throw error;
    }
  }

  public async enrichSessions<T extends { sessionKey: string }>(
    context: HostSessionSyncContext,
    sessions: readonly T[],
  ): Promise<Array<T & { superagent?: HostSessionSuperAgentSummary }>> {
    if (sessions.length === 0) return [];
    const bindings = await this.listBindings(context, { includeDemoted: true, failOpen: true });
    if (bindings.length === 0) return sessions.map((session) => ({ ...session }));
    const byKey = new Map(bindings.map((binding) => [binding.sessionKey, binding]));
    return sessions.map((session) => {
      const matched = byKey.get(session.sessionKey);
      if (!matched) return { ...session };
      return {
        ...session,
        superagent: toSuperAgentSummary(matched),
      };
    });
  }

  private async upsertBinding(
    db: any,
    resourceId: string,
    values: Record<string, unknown>,
  ): Promise<HostSessionSuperAgentRecord> {
    const existing = await db.findById(superAgentBindingResource, resourceId);

    if (existing) {
      const { id: _id, createdAt: _createdAt, ...updates } = values;
      await db.updateById(superAgentBindingResource, resourceId, updates);
      const merged = rowToRecord({ ...existing, ...updates, id: resourceId });
      if (!merged) throw new Error('Failed to materialize updated SuperAgentBinding record');
      return merged;
    }

    const insertValues: Record<string, unknown> = { id: resourceId };
    for (const [key, value] of Object.entries(values)) {
      if (value !== null && value !== undefined) {
        insertValues[key] = value;
      }
    }
    await db
      .insert(superAgentBindingResource)
      .values(insertValues)
      .execute();
    const created = rowToRecord(insertValues);
    if (!created) throw new Error('Failed to materialize inserted SuperAgentBinding record');
    return created;
  }

  private async findCatalogEntry(
    context: HostSessionSyncContext,
    sessionKey: string,
  ): Promise<HostSessionCatalogEntry | undefined> {
    const listed = await this.dataPlane.listSessions(context, { limit: 200 });
    return listed.sessions.find((session) => session.sessionKey === sessionKey);
  }

  public async promoteSession(
    context: HostSessionSyncContext,
    rawSessionKey: string,
    options: PromoteHostSessionOptions = {},
  ): Promise<HostSessionSuperAgentHttpResult> {
    const sessionKey = rawSessionKey.trim();
    if (!sessionKey) {
      return {
        statusCode: 400,
        payload: { error: 'invalid_session_key', message: 'sessionKey is required' },
      };
    }

    let safeControlRecordPath: string | undefined;
    let safeProjectPath: string | undefined;
    try {
      safeControlRecordPath = normalizeSafePodRelativePath(options.controlRecordPath, 'controlRecordPath');
      safeProjectPath = normalizeSafePodRelativePath(options.projectPath, 'projectPath', { isContainer: true });
    } catch (error) {
      return {
        statusCode: 400,
        payload: {
          error: 'invalid_control_path',
          message: error instanceof Error ? error.message : 'Invalid Pod-relative path',
        },
      };
    }

    const entry = await this.findCatalogEntry(context, sessionKey);
    if (!entry) {
      return {
        statusCode: 404,
        payload: { error: 'session_not_found', message: `Host session not found: ${sessionKey}` },
      };
    }

    if (!entry.resumable) {
      return {
        statusCode: 400,
        payload: {
          error: 'session_not_promotable',
          message: 'This host session is read-only/non-resumable and cannot be promoted to SuperAgent.',
          sessionKey: entry.sessionKey,
          harnessId: entry.harnessId,
        },
      };
    }

    const { db, podUrl, webId } = await this.openInitializedDb(context);
    const now = this.now();
    const envelope = buildPodAuthorityAlignmentEnvelope({
      podUrl,
      webId,
      sessionKey: entry.sessionKey,
      harnessId: entry.harnessId,
      nativeSessionId: entry.nativeSessionId,
      deviceId: entry.deviceId,
      title: entry.title,
      cwd: entry.cwd,
      ...(safeControlRecordPath ? { controlRecordPath: safeControlRecordPath } : {}),
      ...(safeProjectPath ? { projectPath: safeProjectPath } : {}),
    });

    const buildBindingValues = (target: {
      sessionKey: string;
      nativeSessionId: string;
      title?: string;
    }): Record<string, unknown> => ({
      owner: webId,
      sessionKey: target.sessionKey,
      harnessId: entry.harnessId,
      deviceId: entry.deviceId,
      nativeSessionId: target.nativeSessionId,
      ...(target.title ? { title: target.title } : {}),
      ...(entry.cwd ? { cwd: entry.cwd } : {}),
      role: SuperAgentBindingRole.SUPERAGENT,
      status: SuperAgentBindingStatus.PROMOTED,
      authorityRoot: envelope.authorityRoot,
      ...(envelope.roadmapUrl ? { roadmapUrl: envelope.roadmapUrl } : {}),
      agentsDocUrl: envelope.agentsDocUrl,
      skillsChecksum: envelope.skillsChecksum,
      alignmentStatus: SuperAgentAlignmentStatus.PENDING,
      alignmentError: null,
      promotedAt: now,
      demotedAt: null,
      createdAt: now,
      updatedAt: now,
    });

    const mode: ContinueMode = options.mode === 'takeover' || options.mode === 'fork' ? options.mode : 'resume';
    if (options.align === false && mode === 'fork') {
      return {
        statusCode: 400,
        payload: {
          error: 'invalid_promote_options',
          message: 'Cannot promote with mode="fork" when align is false.',
        },
      };
    }

    if (options.align === false) {
      const resourceId = superAgentBindingResourceId(entry.sessionKey);
      const binding = await this.upsertBinding(db, resourceId, buildBindingValues({
        sessionKey: entry.sessionKey,
        nativeSessionId: entry.nativeSessionId,
        title: entry.title,
      }));
      this.invalidateBindingsCache(context, { webId, podUrl });
      return {
        statusCode: 200,
        payload: {
          ok: true,
          binding,
          superagent: toSuperAgentSummary(binding),
          alignment: {
            status: binding.alignmentStatus,
            skipped: true,
          },
        },
      };
    }

    let alignmentStatus: SuperAgentAlignmentStatusValue = SuperAgentAlignmentStatus.FAILED;
    let alignmentError: string | undefined;
    let lastAlignedAt: Date | undefined;
    let alignmentPayload: Record<string, unknown>;
    let targetSessionKey = entry.sessionKey;
    let targetNativeSessionId = entry.nativeSessionId;
    let targetTitle = entry.title;
    let didFork = false;
    let isQueued = false;
    let continueHttpStatus = 500;

    try {
      const result = await this.dataPlane.continueSession(context, entry.sessionKey, {
        prompt: envelope.prompt,
        mode,
        ...(options.model ? { model: options.model } : {}),
        ...(typeof options.waitMs === 'number' && Number.isFinite(options.waitMs) ? { waitMs: options.waitMs } : {}),
      });
      continueHttpStatus = result.statusCode;
      isQueued = result.statusCode === 202 || result.payload.queued === true || result.payload.delivery === 'queued';
      if (result.statusCode >= 200 && result.statusCode < 300) {
        alignmentStatus = isQueued ? SuperAgentAlignmentStatus.QUEUED : SuperAgentAlignmentStatus.ALIGNED;
        lastAlignedAt = this.now();

        const rawNewNativeId = typeof result.payload.newNativeSessionId === 'string' && result.payload.newNativeSessionId.trim()
          ? result.payload.newNativeSessionId.trim()
          : undefined;
        const candidateForkedThreadId = typeof result.payload.forkedThreadId === 'string'
          ? result.payload.forkedThreadId.trim()
          : '';
        const candidateThreadId = typeof result.payload.threadId === 'string'
          ? result.payload.threadId.trim()
          : '';
        const rawForkedSessionKey = candidateForkedThreadId && candidateForkedThreadId !== entry.sessionKey
          ? candidateForkedThreadId
          : (candidateThreadId && candidateThreadId !== entry.sessionKey ? candidateThreadId : undefined);
        const nativeChanged = Boolean(rawNewNativeId && rawNewNativeId !== entry.nativeSessionId);
        const sessionKeyChanged = Boolean(rawForkedSessionKey && rawForkedSessionKey !== entry.sessionKey);
        if (nativeChanged || sessionKeyChanged) {
          didFork = true;
          targetNativeSessionId = nativeChanged ? rawNewNativeId! : entry.nativeSessionId;
          targetSessionKey = sessionKeyChanged
            ? rawForkedSessionKey!
            : deriveHostSessionCatalogKey(entry.deviceId, entry.harnessId, targetNativeSessionId);
          if (mode === 'fork') {
            targetTitle = entry.title.startsWith('[分支] ') ? entry.title : `[分支] ${entry.title}`;
          }
        }

        alignmentPayload = {
          status: alignmentStatus,
          httpStatus: result.statusCode,
          queued: isQueued,
          ...(typeof result.payload.replyText === 'string' ? { replyText: result.payload.replyText } : {}),
          ...(typeof result.payload.queuedMessageId === 'string' ? { queuedMessageId: result.payload.queuedMessageId } : {}),
          ...(typeof result.payload.jobId === 'string' ? { jobId: result.payload.jobId } : {}),
          ...(typeof result.payload.transportId === 'string' ? { transportId: result.payload.transportId } : {}),
        };
      } else {
        alignmentStatus = SuperAgentAlignmentStatus.FAILED;
        alignmentError = redactShortError(result.payload.message ?? result.payload.error ?? `HTTP ${result.statusCode}`);
        alignmentPayload = {
          status: alignmentStatus,
          httpStatus: result.statusCode,
          error: result.payload.error ?? 'alignment_failed',
          message: alignmentError,
        };
      }
    } catch (error) {
      alignmentStatus = SuperAgentAlignmentStatus.FAILED;
      alignmentError = redactShortError(error);
      alignmentPayload = {
        status: alignmentStatus,
        error: 'alignment_failed',
        message: alignmentError,
      };
    }

    // Never register a binding on the original session when mode === 'fork'.
    if (mode === 'fork' && !didFork) {
      if (isQueued && alignmentStatus === SuperAgentAlignmentStatus.QUEUED) {
        return {
          statusCode: continueHttpStatus === 202 ? 202 : 200,
          payload: {
            ok: true,
            forkPending: true,
            sourceSessionKey: entry.sessionKey,
            alignment: alignmentPayload,
          },
        };
      }
      if (alignmentStatus === SuperAgentAlignmentStatus.FAILED) {
        return {
          statusCode: continueHttpStatus >= 400 && continueHttpStatus < 600 ? continueHttpStatus : 502,
          payload: {
            ok: false,
            error: alignmentPayload.error ?? 'alignment_failed',
            message: alignmentPayload.message ?? alignmentError ?? 'Fork promotion failed',
            sourceSessionKey: entry.sessionKey,
            alignment: alignmentPayload,
          },
        };
      }
      return {
        statusCode: 502,
        payload: {
          ok: false,
          error: 'fork_session_missing',
          message: 'Fork promotion did not return a distinct forked session identifier.',
          sourceSessionKey: entry.sessionKey,
          alignment: alignmentPayload,
        },
      };
    }

    const updatedAt = this.now();
    const targetResourceId = superAgentBindingResourceId(targetSessionKey);
    const binding = await this.upsertBinding(db, targetResourceId, {
      ...buildBindingValues({
        sessionKey: targetSessionKey,
        nativeSessionId: targetNativeSessionId,
        title: targetTitle,
      }),
      alignmentStatus,
      alignmentError: alignmentError ?? null,
      ...(lastAlignedAt ? { lastAlignedAt } : {}),
      updatedAt,
    });
    this.invalidateBindingsCache(context, { webId, podUrl });

    return {
      statusCode: 200,
      payload: {
        ok: alignmentStatus !== SuperAgentAlignmentStatus.FAILED,
        binding,
        superagent: toSuperAgentSummary(binding),
        ...(didFork ? { sourceSessionKey: entry.sessionKey, forked: true } : {}),
        alignment: alignmentPayload,
      },
    };
  }

  public async demoteSession(
    context: HostSessionSyncContext,
    rawSessionKey: string,
  ): Promise<HostSessionSuperAgentHttpResult> {
    const sessionKey = rawSessionKey.trim();
    if (!sessionKey) {
      return {
        statusCode: 400,
        payload: { error: 'invalid_session_key', message: 'sessionKey is required' },
      };
    }

    const { db, podUrl, webId } = await this.openInitializedDb(context);
    const resourceId = superAgentBindingResourceId(sessionKey);
    const existing = await db.findById(superAgentBindingResource, resourceId);
    if (!existing) {
      return {
        statusCode: 404,
        payload: { error: 'binding_not_found', message: `SuperAgent binding not found for session: ${sessionKey}` },
      };
    }

    const now = this.now();
    const updates = {
      status: SuperAgentBindingStatus.DEMOTED,
      demotedAt: now,
      updatedAt: now,
    };
    await db.updateById(superAgentBindingResource, resourceId, updates);
    this.invalidateBindingsCache(context, { webId, podUrl });

    const binding = rowToRecord({ ...existing, ...updates, id: resourceId });
    if (!binding) {
      throw new Error('Failed to materialize demoted SuperAgentBinding record');
    }

    return {
      statusCode: 200,
      payload: {
        ok: true,
        binding,
        superagent: toSuperAgentSummary(binding),
      },
    };
  }
}
