import { drizzle } from '@undefineds.co/drizzle-solid';
import {
  SuperAgentAlignmentStatus,
  SuperAgentBindingStatus,
  superAgentBindingResource,
  superAgentBindingResourceId,
} from '@undefineds.co/models';
import {
  createDefaultScannerRegistry,
  defaultPiSessionRoots,
  executeContinuation,
  type ContinueExecutionResult,
} from '@undefineds.co/xpod-client';
import {
  buildDemotionNotice,
  buildPodAuthorityAlignmentEnvelope,
  redactShortError,
  validateSameOriginPodUrl,
} from '../service/host-sessions/superagent-promotion';
import type { AgentWorkerLogin } from './AgentWorkerPodAccess';
import { PodDocumentChanges } from './PodDocumentChanges';

/** How often bindings are reconciled even when no Pod notification was received. */
const CHECK_MS = 60_000;

export interface SuperAgentBindingEntry {
  id: string;
  sessionKey: string;
  harnessId: string;
  deviceId: string;
  nativeSessionId: string;
  title?: string | null;
  cwd?: string | null;
  status: string;
  alignmentStatus: string;
  authorityRoot?: string | null;
  roadmapUrl?: string | null;
  agentsDocUrl?: string | null;
  skillsChecksum?: string | null;
  alignmentError?: string | null;
  updatedAt?: Date | string | null;
}

export interface SuperAgentBindingPatch {
  alignmentStatus: typeof SuperAgentAlignmentStatus[keyof typeof SuperAgentAlignmentStatus];
  alignmentError?: string | null;
  lastAlignedAt?: Date;
  skillsChecksum?: string;
  updatedAt: Date;
}

export interface SuperAgentBindingStore {
  list(): Promise<SuperAgentBindingEntry[]>;
  findById(id: string): Promise<SuperAgentBindingEntry | null>;
  updateById(id: string, patch: SuperAgentBindingPatch): Promise<void>;
}

export type SuperAgentBindingContinuationExecutor = (
  binding: SuperAgentBindingEntry,
  prompt: string,
  signal: AbortSignal,
) => Promise<ContinueExecutionResult>;

export interface SuperAgentBindingSyncOptions {
  login: Pick<AgentWorkerLogin, 'podIri' | 'webId'>;
  deviceId: string;
  podFetch(): Promise<typeof fetch | undefined>;
  report(message: string): void;
  /** Test seam: replaces Pod `drizzle-solid` store reads/writes. */
  store?: SuperAgentBindingStore;
  /** Test seam: replaces local scanner + `executeContinuation`. */
  execute?: SuperAgentBindingContinuationExecutor;
  now?: () => Date;
  checkMs?: number;
}

interface BindingSnapshot {
  status: string;
  alignmentStatus: string;
  roadmapUrl: string | null;
  updatedAtMs: number | null;
}

/**
 * Watches `/.data/superagents/` in the owner's Pod (via `WebSocketChannel2023`
 * with periodic reconciliation fallback) and executes pending SuperAgent
 * promotion alignments and demotion notices for sessions on THIS machine.
 *
 * All authority stays in the Pod: the client writes `SuperAgentBinding` rows
 * directly, and this worker writes outcome fields back using exact-ID
 * `updateById` after re-checking the binding snapshot so concurrent demotions
 * or re-promotions are never overwritten.
 */
export class SuperAgentBindingSync {
  private readonly closed = new AbortController();
  private readonly changes: PodDocumentChanges;
  private readonly inFlight = new Map<string, Promise<void>>();
  private readonly store: SuperAgentBindingStore;
  private readonly execute: SuperAgentBindingContinuationExecutor;
  private readonly now: () => Date;
  private readonly checkMs: number;
  private running?: Promise<void>;
  private failed = false;

  public constructor(private readonly options: SuperAgentBindingSyncOptions) {
    const containerUrl = new URL('.data/superagents/', normalizePodRoot(options.login.podIri)).href;
    this.changes = new PodDocumentChanges({
      topic: containerUrl,
      podFetch: options.podFetch,
    });
    this.store = options.store ?? createDrizzleBindingStore(options.login, options.podFetch);
    this.execute = options.execute ?? defaultLocalContinuationExecutor();
    this.now = options.now ?? (() => new Date());
    this.checkMs = options.checkMs ?? CHECK_MS;
  }

  public start(): void {
    this.running ??= this.run();
  }

  public async close(): Promise<void> {
    this.closed.abort();
    await this.changes.close();
    await this.running;
    await Promise.allSettled(this.inFlight.values());
  }

  /** Runs a single reconciliation pass over pending bindings for this device. */
  public async syncOnce(): Promise<void> {
    if (this.closed.signal.aborted) return;
    const rows = await this.store.list();
    if (this.closed.signal.aborted) return;
    for (const row of rows) {
      if (this.closed.signal.aborted) break;
      if (row.deviceId !== this.options.deviceId) continue;
      if (row.alignmentStatus !== SuperAgentAlignmentStatus.PENDING) continue;
      if (row.status !== SuperAgentBindingStatus.PROMOTED && row.status !== SuperAgentBindingStatus.DEMOTED) continue;
      if (this.inFlight.has(row.sessionKey)) continue;

      const task = this.processBinding(row)
        .catch((error) => {
          if (!this.closed.signal.aborted) {
            this.options.report(`SuperAgent binding update failed for ${row.sessionKey}: ${redactShortError(error)}`);
          }
        })
        .finally(() => {
          this.inFlight.delete(row.sessionKey);
        });
      this.inFlight.set(row.sessionKey, task);
    }
  }

  private async run(): Promise<void> {
    const { signal } = this.closed;
    while (!signal.aborted) {
      try {
        await this.syncOnce();
        this.failed = false;
      } catch (error) {
        if (signal.aborted) return;
        if (!isNotFoundError(error) && !this.failed) {
          this.options.report(`SuperAgent bindings could not be synchronized: ${redactShortError(error)}. Trying again.`);
          this.failed = true;
        }
      }
      if (signal.aborted) return;
      await this.changes.wait(this.checkMs, signal);
    }
  }

  private async processBinding(binding: SuperAgentBindingEntry): Promise<void> {
    const resourceId = binding.id?.trim() || superAgentBindingResourceId(binding.sessionKey);
    const podIri = normalizePodRoot(this.options.login.podIri);
    const snapshot = captureSnapshot(binding);

    if (binding.status === SuperAgentBindingStatus.DEMOTED) {
      await this.processDemotion(binding, resourceId, podIri, snapshot);
      return;
    }

    await this.processPromotion(binding, resourceId, podIri, snapshot);
  }

  private async processPromotion(
    binding: SuperAgentBindingEntry,
    resourceId: string,
    podIri: string,
    snapshot: BindingSnapshot,
  ): Promise<void> {
    const rawRoadmap = typeof binding.roadmapUrl === 'string' ? binding.roadmapUrl : '';
    const hasRoadmap = rawRoadmap.trim().length > 0;
    const validatedRoadmap = hasRoadmap ? validateSameOriginPodUrl(rawRoadmap, podIri) : undefined;
    if (hasRoadmap && !validatedRoadmap) {
      await this.writeIfUnchanged(resourceId, snapshot, () => ({
        alignmentStatus: SuperAgentAlignmentStatus.FAILED,
        alignmentError: 'Invalid roadmapUrl: must be same-origin and inside the owner Pod',
        updatedAt: this.now(),
      }));
      return;
    }

    const rawAgentsDoc = typeof binding.agentsDocUrl === 'string' ? binding.agentsDocUrl : '';
    const hasAgentsDoc = rawAgentsDoc.trim().length > 0;
    const validatedAgentsDoc = hasAgentsDoc ? validateSameOriginPodUrl(rawAgentsDoc, podIri) : undefined;
    if (hasAgentsDoc && !validatedAgentsDoc) {
      await this.writeIfUnchanged(resourceId, snapshot, () => ({
        alignmentStatus: SuperAgentAlignmentStatus.FAILED,
        alignmentError: 'Invalid agentsDocUrl: must be same-origin and inside the owner Pod',
        updatedAt: this.now(),
      }));
      return;
    }

    let envelope: ReturnType<typeof buildPodAuthorityAlignmentEnvelope>;
    try {
      envelope = buildPodAuthorityAlignmentEnvelope({
        podUrl: podIri,
        webId: this.options.login.webId,
        sessionKey: binding.sessionKey,
        harnessId: binding.harnessId,
        nativeSessionId: binding.nativeSessionId,
        deviceId: binding.deviceId,
        ...(binding.title ? { title: binding.title } : {}),
        ...(binding.cwd ? { cwd: binding.cwd } : {}),
        ...(validatedRoadmap ? { roadmapUrl: validatedRoadmap } : {}),
        ...(validatedAgentsDoc ? { agentsDocUrl: validatedAgentsDoc } : {}),
      });
    } catch (error) {
      await this.writeIfUnchanged(resourceId, snapshot, () => ({
        alignmentStatus: SuperAgentAlignmentStatus.FAILED,
        alignmentError: redactShortError(error),
        updatedAt: this.now(),
      }));
      return;
    }

    await this.runAndWriteOutcome(binding, resourceId, snapshot, 'promote', envelope.prompt, envelope.skillsChecksum);
  }

  private async processDemotion(
    binding: SuperAgentBindingEntry,
    resourceId: string,
    podIri: string,
    snapshot: BindingSnapshot,
  ): Promise<void> {
    const prompt = buildDemotionNotice({
      podUrl: podIri,
      sessionKey: binding.sessionKey,
      harnessId: binding.harnessId,
      nativeSessionId: binding.nativeSessionId,
      deviceId: binding.deviceId,
    });
    await this.runAndWriteOutcome(binding, resourceId, snapshot, 'demote', prompt);
  }

  private async runAndWriteOutcome(
    binding: SuperAgentBindingEntry,
    resourceId: string,
    snapshot: BindingSnapshot,
    kind: 'promote' | 'demote',
    prompt: string,
    skillsChecksum?: string,
  ): Promise<void> {
    try {
      const result = await this.execute(binding, prompt, this.closed.signal);
      const now = this.now();
      if (result.ok) {
        await this.writeIfUnchanged(resourceId, snapshot, (latest) => ({
          alignmentStatus: result.queued === true
            ? SuperAgentAlignmentStatus.QUEUED
            : SuperAgentAlignmentStatus.ALIGNED,
          ...(kind === 'promote' ? { lastAlignedAt: now } : {}),
          ...(skillsChecksum ? { skillsChecksum } : {}),
          ...(latest.alignmentError != null ? { alignmentError: null } : {}),
          updatedAt: now,
        }));
        return;
      }
      await this.writeIfUnchanged(resourceId, snapshot, () => ({
        alignmentStatus: SuperAgentAlignmentStatus.FAILED,
        alignmentError: redactShortError(result.message || result.code || 'alignment_failed'),
        updatedAt: now,
      }));
    } catch (error) {
      const now = this.now();
      await this.writeIfUnchanged(resourceId, snapshot, () => ({
        alignmentStatus: SuperAgentAlignmentStatus.FAILED,
        alignmentError: redactShortError(error),
        updatedAt: now,
      }));
    }
  }

  /** Re-reads the binding before writing so stale outcomes never swallow concurrent changes. */
  private async writeIfUnchanged(
    resourceId: string,
    snapshot: BindingSnapshot,
    buildPatch: (latest: SuperAgentBindingEntry) => SuperAgentBindingPatch,
  ): Promise<void> {
    const latest = await this.store.findById(resourceId);
    if (!latest || !snapshotMatches(snapshot, latest, this.options.deviceId)) {
      return;
    }
    await this.store.updateById(resourceId, buildPatch(latest));
  }
}

function captureSnapshot(binding: SuperAgentBindingEntry): BindingSnapshot {
  return {
    status: binding.status,
    alignmentStatus: binding.alignmentStatus,
    roadmapUrl: normalizeOptionalString(binding.roadmapUrl),
    updatedAtMs: toTimestampMs(binding.updatedAt),
  };
}

function snapshotMatches(
  snapshot: BindingSnapshot,
  latest: SuperAgentBindingEntry,
  deviceId: string,
): boolean {
  if (latest.deviceId !== deviceId) return false;
  if (latest.status !== snapshot.status) return false;
  if (latest.alignmentStatus !== SuperAgentAlignmentStatus.PENDING) return false;
  if (normalizeOptionalString(latest.roadmapUrl) !== snapshot.roadmapUrl) return false;
  if (toTimestampMs(latest.updatedAt) !== snapshot.updatedAtMs) return false;
  return true;
}

function normalizeOptionalString(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function toTimestampMs(value: Date | string | null | undefined): number | null {
  if (value instanceof Date) {
    const ms = value.getTime();
    return Number.isNaN(ms) ? null : ms;
  }
  if (typeof value === 'string' && value.trim()) {
    const ms = Date.parse(value);
    return Number.isNaN(ms) ? null : ms;
  }
  return null;
}

function normalizeBindingRow(
  row: Partial<typeof superAgentBindingResource.$inferSelect> | null | undefined,
): SuperAgentBindingEntry | null {
  if (
    !row
    || typeof row.sessionKey !== 'string' || !row.sessionKey.trim()
    || typeof row.harnessId !== 'string' || !row.harnessId.trim()
    || typeof row.deviceId !== 'string' || !row.deviceId.trim()
    || typeof row.nativeSessionId !== 'string' || !row.nativeSessionId.trim()
  ) {
    return null;
  }
  return {
    id: typeof row.id === 'string' && row.id.trim()
      ? row.id.trim()
      : superAgentBindingResourceId(row.sessionKey),
    sessionKey: row.sessionKey,
    harnessId: row.harnessId,
    deviceId: row.deviceId,
    nativeSessionId: row.nativeSessionId,
    title: row.title ?? null,
    cwd: row.cwd ?? null,
    status: typeof row.status === 'string' ? row.status : SuperAgentBindingStatus.PROMOTED,
    alignmentStatus: typeof row.alignmentStatus === 'string'
      ? row.alignmentStatus
      : SuperAgentAlignmentStatus.PENDING,
    authorityRoot: row.authorityRoot ?? null,
    roadmapUrl: row.roadmapUrl ?? null,
    agentsDocUrl: row.agentsDocUrl ?? null,
    skillsChecksum: row.skillsChecksum ?? null,
    alignmentError: row.alignmentError ?? null,
    updatedAt: row.updatedAt ?? null,
  };
}

function createDrizzleBindingStore(
  login: Pick<AgentWorkerLogin, 'podIri' | 'webId'>,
  podFetch: () => Promise<typeof fetch | undefined>,
): SuperAgentBindingStore {
  const openDb = async () => {
    const fetchPod = await podFetch();
    if (!fetchPod) throw new Error('The login was removed');
    return drizzle(
      { fetch: fetchPod, info: { webId: login.webId, isLoggedIn: true } } as never,
      { podUrl: normalizePodRoot(login.podIri), schema: { superAgentBindingResource } } as never,
    );
  };

  return {
    list: async () => {
      const db = await openDb();
      const rows = await db.select().from(superAgentBindingResource) as Array<Partial<typeof superAgentBindingResource.$inferSelect>>;
      return rows
        .map((row) => normalizeBindingRow(row))
        .filter((entry): entry is SuperAgentBindingEntry => entry !== null);
    },
    findById: async (id) => {
      const db = await openDb();
      try {
        const row = await (db as any).findById(superAgentBindingResource, id) as Partial<typeof superAgentBindingResource.$inferSelect> | null;
        return normalizeBindingRow(row);
      } catch (error) {
        if (isNotFoundError(error)) return null;
        throw error;
      }
    },
    updateById: async (id, patch) => {
      const db = await openDb();
      await (db as any).updateById(superAgentBindingResource, id, patch);
    },
  };
}

function defaultLocalContinuationExecutor(): SuperAgentBindingContinuationExecutor {
  const scanners = createDefaultScannerRegistry();
  return async (binding, prompt) => {
    const found = (await scanners.scan({
      harnessIds: [binding.harnessId],
      nativeSessionId: binding.nativeSessionId,
      limit: 1,
    })).find((candidate) => candidate.nativeSessionId === binding.nativeSessionId);
    if (!found) {
      throw new Error('its session is no longer on this machine');
    }
    return executeContinuation({
      harnessId: binding.harnessId,
      nativeSessionId: binding.nativeSessionId,
      prompt,
      mode: 'resume',
      sourcePath: found.sourcePath,
      cwd: found.cwd,
      ...(binding.harnessId === 'pi' && { allowedSessionRoots: defaultPiSessionRoots() }),
    });
  };
}

function normalizePodRoot(rawPodUrl: string): string {
  return rawPodUrl.endsWith('/') ? rawPodUrl : `${rawPodUrl}/`;
}

function isNotFoundError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const candidate = error as { status?: unknown; statusCode?: unknown; response?: { status?: unknown }; message?: unknown };
  if (candidate.status === 404 || candidate.statusCode === 404 || candidate.response?.status === 404) {
    return true;
  }
  const msg = typeof candidate.message === 'string' ? candidate.message : String(error);
  return /\b404\b|not found/iu.test(msg);
}
