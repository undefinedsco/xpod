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
import { eq } from '@undefineds.co/drizzle-solid';
import type { ContinueMode } from '@undefineds.co/xpod-client';
import { getLoggerFor } from 'global-logger-factory';
import type { HostSessionSyncContext, HostSessionSyncService } from '../HostSessionSyncService';
import type { HostSessionCatalogEntry } from './catalog';
import type { HostSessionDataPlane } from './data-plane';

const logger = getLoggerFor('HostSessionSuperAgentService');

export const SUPERAGENT_ENVELOPE_MAX_CHARS = 4_000;
export const SUPERAGENT_ROADMAP_REL_PATH = 'projects/linx-pod/ROADMAP.md';
export const SUPERAGENT_META_RULES_REL_PATH = 'projects/linx-pod/wiki/symphony-meta-rules.md';
export const SUPERAGENT_AGENTS_DOC_REL_PATH = 'agents/__secretary__/AGENTS.md';
export const SUPERAGENT_SYMPHONY_SKILL_REL_PATH = 'agents/__secretary__/skills/symphony/SKILL.md';
export const SUPERAGENT_XPOD_CLI_SKILL_REL_PATH = 'agents/__secretary__/skills/xpod-cli/SKILL.md';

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
}

export interface PodAuthorityAlignmentEnvelope {
  prompt: string;
  authorityRoot: string;
  roadmapUrl: string;
  metaRulesUrl: string;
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
 * Uses `xpod` CLI commands for Pod access (never `pod_read_file`).
 */
export function buildPodAuthorityAlignmentEnvelope(
  input: PodAuthorityAlignmentEnvelopeInput,
): PodAuthorityAlignmentEnvelope {
  const authorityRoot = normalizePodRoot(input.podUrl);
  const roadmapUrl = new URL(SUPERAGENT_ROADMAP_REL_PATH, authorityRoot).toString();
  const metaRulesUrl = new URL(SUPERAGENT_META_RULES_REL_PATH, authorityRoot).toString();
  const agentsDocUrl = new URL(SUPERAGENT_AGENTS_DOC_REL_PATH, authorityRoot).toString();
  const symphonySkillUrl = new URL(SUPERAGENT_SYMPHONY_SKILL_REL_PATH, authorityRoot).toString();
  const xpodCliSkillUrl = new URL(SUPERAGENT_XPOD_CLI_SKILL_REL_PATH, authorityRoot).toString();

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
    `- Roadmap: ${roadmapUrl}`,
    `- Meta Rules: ${metaRulesUrl}`,
    `- Secretary Agents Guide: ${agentsDocUrl}`,
    `- Progressive Skills: ${symphonySkillUrl} | ${xpodCliSkillUrl}`,
    '',
    '## Pod Tool Surface (Host CLI)',
    '- Verify identity: `xpod auth status --json`',
    '- Read resource & ETag: `xpod get <url>`',
    '- Conditional write-back: `xpod put <url> --from <file> --if-match <etag>`',
    '- Structured Pod objects: `xpod obj ...`',
    '- Never assume private in-session tool names exist; operate on Pod via `xpod` CLI.',
    '',
    '## Symphony Operating Discipline',
    '1. Pre-flight alignment scan: read Pod ROADMAP.md + open PRs/RCs/workers before modifying code or dispatching work.',
    '2. Zero private per-session ledgers: all durable status, blockers, and decisions go back into Pod ROADMAP.md with ETag (`--if-match`).',
    '3. Single release lock: never interrupt or hijack an active staging/RC release run.',
    '4. Independent verification: require deterministic checks and an independent reviewer verdict before merging PRs.',
    '5. Cost discipline: never use top-tier flagship models (e.g. astra) for smoke tests or alignment pings; use the cheapest available model.',
    '6. Runtime safety: never disturb sibling remote-control or desktop-app sessions.',
    '',
    '## Required Confirmation',
    'Confirm promotion by briefly replying with:',
    '1. Your bound Pod Root and Session Key.',
    '2. Whether `xpod auth status --json` succeeds and the current headline/status of `ROADMAP.md` (if reachable in this turn).',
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
  ].join('\n');
  const skillsChecksum = `sha256-${createHash('sha256').update(checksumSource).digest('hex').slice(0, 16)}`;

  return {
    prompt,
    authorityRoot,
    roadmapUrl,
    metaRulesUrl,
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
}

export interface PromoteHostSessionOptions {
  model?: string;
  waitMs?: number;
  align?: boolean;
  mode?: ContinueMode;
}

export interface HostSessionSuperAgentHttpResult {
  statusCode: number;
  payload: Record<string, unknown>;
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

  public constructor(options: HostSessionSuperAgentServiceOptions) {
    this.syncService = options.syncService;
    this.dataPlane = options.dataPlane;
    this.now = options.now ?? (() => new Date());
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

  public async listBindings(
    context: HostSessionSyncContext,
    options: { includeDemoted?: boolean; failOpen?: boolean } = {},
  ): Promise<HostSessionSuperAgentRecord[]> {
    try {
      const { db } = await this.openInitializedDb(context);
      const rows = await db.select().from(superAgentBindingResource).execute();
      const records = (Array.isArray(rows) ? rows : [])
        .map((row) => rowToRecord(row as Partial<SuperAgentBindingRow> & { id?: string }))
        .filter((item): item is HostSessionSuperAgentRecord => item !== null)
        .filter((item) => options.includeDemoted === true || item.status === SuperAgentBindingStatus.PROMOTED)
        .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
      return records;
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
    const existingRows = await db
      .select()
      .from(superAgentBindingResource)
      .where(eq(superAgentBindingResource.id, resourceId))
      .execute();
    const existing = Array.isArray(existingRows) && existingRows.length > 0 ? existingRows[0] : undefined;

    if (existing) {
      const { id: _id, createdAt: _createdAt, ...updates } = values;
      await db
        .update(superAgentBindingResource)
        .set(updates)
        .where(eq(superAgentBindingResource.id, resourceId))
        .execute();
      const merged = rowToRecord({ ...existing, ...updates, id: resourceId });
      if (!merged) throw new Error('Failed to materialize updated SuperAgentBinding record');
      return merged;
    }

    await db
      .insert(superAgentBindingResource)
      .values({ id: resourceId, ...values })
      .execute();
    const created = rowToRecord({ id: resourceId, ...values });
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
    const resourceId = superAgentBindingResourceId(entry.sessionKey);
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
    });

    const baseValues: Record<string, unknown> = {
      owner: webId,
      sessionKey: entry.sessionKey,
      harnessId: entry.harnessId,
      deviceId: entry.deviceId,
      nativeSessionId: entry.nativeSessionId,
      ...(entry.title ? { title: entry.title } : {}),
      ...(entry.cwd ? { cwd: entry.cwd } : {}),
      role: SuperAgentBindingRole.SUPERAGENT,
      status: SuperAgentBindingStatus.PROMOTED,
      authorityRoot: envelope.authorityRoot,
      roadmapUrl: envelope.roadmapUrl,
      agentsDocUrl: envelope.agentsDocUrl,
      skillsChecksum: envelope.skillsChecksum,
      alignmentStatus: SuperAgentAlignmentStatus.PENDING,
      alignmentError: null,
      promotedAt: now,
      demotedAt: null,
      createdAt: now,
      updatedAt: now,
    };

    let binding = await this.upsertBinding(db, resourceId, baseValues);

    if (options.align === false) {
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

    const mode: ContinueMode = options.mode === 'takeover' || options.mode === 'fork' ? options.mode : 'resume';
    let alignmentStatus: SuperAgentAlignmentStatusValue = SuperAgentAlignmentStatus.FAILED;
    let alignmentError: string | undefined;
    let lastAlignedAt: Date | undefined;
    let alignmentPayload: Record<string, unknown>;

    try {
      const result = await this.dataPlane.continueSession(context, entry.sessionKey, {
        prompt: envelope.prompt,
        mode,
        ...(options.model ? { model: options.model } : {}),
        ...(typeof options.waitMs === 'number' && Number.isFinite(options.waitMs) ? { waitMs: options.waitMs } : {}),
      });
      const isQueued = result.statusCode === 202 || result.payload.queued === true || result.payload.delivery === 'queued';
      if (result.statusCode >= 200 && result.statusCode < 300) {
        alignmentStatus = isQueued ? SuperAgentAlignmentStatus.QUEUED : SuperAgentAlignmentStatus.ALIGNED;
        lastAlignedAt = this.now();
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

    const updatedAt = this.now();
    binding = await this.upsertBinding(db, resourceId, {
      ...baseValues,
      alignmentStatus,
      alignmentError: alignmentError ?? null,
      ...(lastAlignedAt ? { lastAlignedAt } : {}),
      updatedAt,
    });

    return {
      statusCode: 200,
      payload: {
        ok: alignmentStatus !== SuperAgentAlignmentStatus.FAILED,
        binding,
        superagent: toSuperAgentSummary(binding),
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

    const { db } = await this.openInitializedDb(context);
    const resourceId = superAgentBindingResourceId(sessionKey);
    const existingRows = await db
      .select()
      .from(superAgentBindingResource)
      .where(eq(superAgentBindingResource.id, resourceId))
      .execute();
    const existing = Array.isArray(existingRows) && existingRows.length > 0 ? existingRows[0] : undefined;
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
    await db
      .update(superAgentBindingResource)
      .set(updates)
      .where(eq(superAgentBindingResource.id, resourceId))
      .execute();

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
