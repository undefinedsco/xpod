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
}

export interface SuperAgentBindingPatch {
  alignmentStatus: typeof SuperAgentAlignmentStatus[keyof typeof SuperAgentAlignmentStatus];
  alignmentError: string | null;
  lastAlignedAt?: Date;
  skillsChecksum?: string;
  updatedAt: Date;
}

export interface SuperAgentBindingStore {
  list(): Promise<SuperAgentBindingEntry[]>;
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

/**
 * Watches `/.data/superagents/` in the owner's Pod (via `WebSocketChannel2023`
 * with periodic reconciliation fallback) and executes pending SuperAgent
 * promotion alignments and demotion notices for sessions on THIS machine.
 *
 * All authority stays in the Pod: the client writes `SuperAgentBinding` rows
 * directly, and this worker writes outcome fields back using exact-ID
 * `updateById` without ever clobbering `status`.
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

      const task = this.processBinding(row).finally(() => {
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

    if (binding.status === SuperAgentBindingStatus.DEMOTED) {
      await this.processDemotion(binding, resourceId, podIri);
      return;
    }

    await this.processPromotion(binding, resourceId, podIri);
  }

  private async processPromotion(
    binding: SuperAgentBindingEntry,
    resourceId: string,
    podIri: string,
  ): Promise<void> {
    const rawRoadmap = typeof binding.roadmapUrl === 'string' ? binding.roadmapUrl.trim() : '';
    if (rawRoadmap && !validateSameOriginPodUrl(rawRoadmap, podIri)) {
      await this.store.updateById(resourceId, {
        alignmentStatus: SuperAgentAlignmentStatus.FAILED,
        alignmentError: 'Invalid roadmapUrl: must be same-origin and inside the owner Pod',
        updatedAt: this.now(),
      });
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
        ...(rawRoadmap ? { roadmapUrl: rawRoadmap } : {}),
        ...(binding.agentsDocUrl ? { agentsDocUrl: binding.agentsDocUrl } : {}),
      });
    } catch (error) {
      await this.store.updateById(resourceId, {
        alignmentStatus: SuperAgentAlignmentStatus.FAILED,
        alignmentError: redactShortError(error),
        updatedAt: this.now(),
      });
      return;
    }

    await this.runAndWriteOutcome(binding, resourceId, envelope.prompt, envelope.skillsChecksum);
  }

  private async processDemotion(
    binding: SuperAgentBindingEntry,
    resourceId: string,
    podIri: string,
  ): Promise<void> {
    const prompt = buildDemotionNotice({
      podUrl: podIri,
      sessionKey: binding.sessionKey,
      harnessId: binding.harnessId,
      nativeSessionId: binding.nativeSessionId,
      deviceId: binding.deviceId,
    });
    await this.runAndWriteOutcome(binding, resourceId, prompt);
  }

  private async runAndWriteOutcome(
    binding: SuperAgentBindingEntry,
    resourceId: string,
    prompt: string,
    skillsChecksum?: string,
  ): Promise<void> {
    try {
      const result = await this.execute(binding, prompt, this.closed.signal);
      const now = this.now();
      if (result.ok) {
        await this.store.updateById(resourceId, {
          alignmentStatus: result.queued === true
            ? SuperAgentAlignmentStatus.QUEUED
            : SuperAgentAlignmentStatus.ALIGNED,
          lastAlignedAt: now,
          ...(skillsChecksum ? { skillsChecksum } : {}),
          alignmentError: null,
          updatedAt: now,
        });
        return;
      }
      await this.store.updateById(resourceId, {
        alignmentStatus: SuperAgentAlignmentStatus.FAILED,
        alignmentError: redactShortError(result.message || result.code || 'alignment_failed'),
        updatedAt: now,
      });
    } catch (error) {
      await this.store.updateById(resourceId, {
        alignmentStatus: SuperAgentAlignmentStatus.FAILED,
        alignmentError: redactShortError(error),
        updatedAt: this.now(),
      });
    }
  }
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
        .filter((row): row is Partial<typeof superAgentBindingResource.$inferSelect> & { sessionKey: string; harnessId: string; deviceId: string; nativeSessionId: string } =>
          typeof row.sessionKey === 'string' && row.sessionKey.trim().length > 0
          && typeof row.harnessId === 'string' && row.harnessId.trim().length > 0
          && typeof row.deviceId === 'string' && row.deviceId.trim().length > 0
          && typeof row.nativeSessionId === 'string' && row.nativeSessionId.trim().length > 0)
        .map((row) => ({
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
        }));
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
