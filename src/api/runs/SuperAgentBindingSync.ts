import { createHash } from 'node:crypto';
import path from 'node:path';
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
import { readJsonState, saveJsonState } from './SuperAgentUpdates';

/** How often bindings are reconciled even when no Pod notification was received. */
const CHECK_MS = 60_000;
/** Upper bound on persisted revision ledger entries so local state cannot grow unbounded. */
const MAX_LEDGER_ENTRIES = 500;
/** Entries older than this are pruned when the ledger is loaded or updated. */
const LEDGER_TTL_MS = 7 * 24 * 60 * 60 * 1000;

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
  /** Private directory for durable dispatch ledger so writeback retries survive restarts without re-sending prompts. */
  root?: string;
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
  agentsDocUrl: string | null;
  skillsChecksum: string | null;
  updatedAtMs: number | null;
}

interface PendingOutcomeRecord {
  alignmentStatus: typeof SuperAgentAlignmentStatus[keyof typeof SuperAgentAlignmentStatus];
  alignmentError?: string;
  lastAlignedAt?: string;
  skillsChecksum?: string;
  updatedAt: string;
}

interface DispatchedBindingRecord {
  fingerprint: string;
  recordedAt: number;
  state: 'dispatching' | 'pending_writeback';
  outcome?: PendingOutcomeRecord;
}

interface BindingSyncLedger {
  entries: Record<string, DispatchedBindingRecord>;
}

const VALID_ALIGNMENT_STATUSES = new Set<string>(Object.values(SuperAgentAlignmentStatus));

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
  private readonly ledgerFile?: string;
  private ledger?: BindingSyncLedger;
  private ledgerLoad?: Promise<BindingSyncLedger>;
  private ledgerWrite: Promise<void> = Promise.resolve();
  private running?: Promise<void>;
  private failed = false;

  public constructor(private readonly options: SuperAgentBindingSyncOptions) {
    const podRoot = normalizePodRoot(options.login.podIri);
    const containerUrl = new URL('.data/superagents/', podRoot).href;
    this.changes = new PodDocumentChanges({
      topic: containerUrl,
      podFetch: options.podFetch,
    });
    this.store = options.store ?? createDrizzleBindingStore(options.login, options.podFetch);
    this.execute = options.execute ?? defaultLocalContinuationExecutor();
    this.now = options.now ?? (() => new Date());
    this.checkMs = options.checkMs ?? CHECK_MS;
    if (options.root) {
      const ledgerKey = createHash('sha256')
        .update(`${podRoot}\n${options.deviceId}`)
        .digest('hex')
        .slice(0, 32);
      this.ledgerFile = path.join(options.root, `${ledgerKey}.json`);
    }
  }

  public start(): void {
    this.running ??= this.run();
  }

  public async close(): Promise<void> {
    this.closed.abort();
    await this.changes.close();
    await this.running;
    await Promise.allSettled(this.inFlight.values());
    await this.ledgerWrite.catch(() => undefined);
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
    const fingerprint = computeBindingFingerprint(resourceId, snapshot);
    const ledger = await this.ensureLedger();
    const existing = ledger.entries[resourceId];

    if (existing && existing.fingerprint === fingerprint) {
      if (existing.state === 'pending_writeback' && existing.outcome) {
        await this.writeIfUnchanged(resourceId, snapshot, (latest) => buildPatchFromOutcome(existing.outcome!, latest));
        await this.clearLedgerEntry(resourceId, fingerprint);
        return;
      }
      // This exact revision already began dispatching and never settled; do not risk re-sending into a live session.
      return;
    }

    if (binding.status === SuperAgentBindingStatus.DEMOTED) {
      await this.processDemotion(binding, resourceId, podIri, snapshot, fingerprint);
      return;
    }

    await this.processPromotion(binding, resourceId, podIri, snapshot, fingerprint);
  }

  private async processPromotion(
    binding: SuperAgentBindingEntry,
    resourceId: string,
    podIri: string,
    snapshot: BindingSnapshot,
    fingerprint: string,
  ): Promise<void> {
    const rawRoadmap = typeof binding.roadmapUrl === 'string' ? binding.roadmapUrl : '';
    const hasRoadmap = rawRoadmap.trim().length > 0;
    const validatedRoadmap = hasRoadmap ? validateSameOriginPodUrl(rawRoadmap, podIri) : undefined;
    if (hasRoadmap && !validatedRoadmap) {
      await this.clearLedgerEntry(resourceId);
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
      await this.clearLedgerEntry(resourceId);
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
      await this.clearLedgerEntry(resourceId);
      await this.writeIfUnchanged(resourceId, snapshot, () => ({
        alignmentStatus: SuperAgentAlignmentStatus.FAILED,
        alignmentError: redactShortError(error),
        updatedAt: this.now(),
      }));
      return;
    }

    await this.runAndWriteOutcome(binding, resourceId, snapshot, fingerprint, 'promote', envelope.prompt, envelope.skillsChecksum);
  }

  private async processDemotion(
    binding: SuperAgentBindingEntry,
    resourceId: string,
    podIri: string,
    snapshot: BindingSnapshot,
    fingerprint: string,
  ): Promise<void> {
    const prompt = buildDemotionNotice({
      podUrl: podIri,
      sessionKey: binding.sessionKey,
      harnessId: binding.harnessId,
      nativeSessionId: binding.nativeSessionId,
      deviceId: binding.deviceId,
    });
    await this.runAndWriteOutcome(binding, resourceId, snapshot, fingerprint, 'demote', prompt);
  }

  private async runAndWriteOutcome(
    binding: SuperAgentBindingEntry,
    resourceId: string,
    snapshot: BindingSnapshot,
    fingerprint: string,
    kind: 'promote' | 'demote',
    prompt: string,
    skillsChecksum?: string,
  ): Promise<void> {
    const previousEntry = (await this.ensureLedger()).entries[resourceId];
    await this.setLedgerEntry(resourceId, {
      fingerprint,
      recordedAt: this.now().getTime(),
      state: 'dispatching',
    }, previousEntry);

    let result: ContinueExecutionResult;
    try {
      result = await this.execute(binding, prompt, this.closed.signal);
    } catch (error) {
      // Pre-delivery failure: clear the dispatching marker so future retries are not suppressed.
      await this.clearLedgerEntry(resourceId, fingerprint);
      const now = this.now();
      await this.writeIfUnchanged(resourceId, snapshot, () => ({
        alignmentStatus: SuperAgentAlignmentStatus.FAILED,
        alignmentError: redactShortError(error),
        updatedAt: now,
      }));
      return;
    }

    const now = this.now();
    const outcome: PendingOutcomeRecord = result.ok
      ? {
          alignmentStatus: result.queued === true
            ? SuperAgentAlignmentStatus.QUEUED
            : SuperAgentAlignmentStatus.ALIGNED,
          ...(kind === 'promote' ? { lastAlignedAt: now.toISOString() } : {}),
          ...(skillsChecksum ? { skillsChecksum } : {}),
          updatedAt: now.toISOString(),
        }
      : {
          alignmentStatus: SuperAgentAlignmentStatus.FAILED,
          alignmentError: redactShortError(result.message || result.code || 'alignment_failed'),
          updatedAt: now.toISOString(),
        };

    const record: DispatchedBindingRecord = {
      fingerprint,
      recordedAt: now.getTime(),
      state: 'pending_writeback',
      outcome,
    };
    const ledger = await this.ensureLedger();
    ledger.entries[resourceId] = record;
    pruneLedger(ledger.entries, record.recordedAt);
    await this.saveLedger().catch((error) => {
      if (!this.closed.signal.aborted) {
        this.options.report(`SuperAgent binding ledger could not be persisted for ${binding.sessionKey}: ${redactShortError(error)}`);
      }
    });
    await this.writeIfUnchanged(resourceId, snapshot, (latest) => buildPatchFromOutcome(outcome, latest));
    await this.clearLedgerEntry(resourceId, fingerprint);
  }

  private async ensureLedger(): Promise<BindingSyncLedger> {
    if (this.ledger) return this.ledger;
    if (!this.ledgerLoad) {
      this.ledgerLoad = (async () => {
        const loaded = this.ledgerFile ? await readJsonState<unknown>(this.ledgerFile) : undefined;
        const parsed = parseLedger(loaded);
        pruneLedger(parsed.entries, this.now().getTime());
        this.ledger = parsed;
        return parsed;
      })();
    }
    return this.ledgerLoad;
  }

  private async setLedgerEntry(
    resourceId: string,
    record: DispatchedBindingRecord,
    rollbackEntry?: DispatchedBindingRecord,
  ): Promise<void> {
    const ledger = await this.ensureLedger();
    ledger.entries[resourceId] = record;
    pruneLedger(ledger.entries, record.recordedAt);
    try {
      await this.saveLedger();
    } catch (error) {
      if (rollbackEntry) {
        ledger.entries[resourceId] = rollbackEntry;
      } else if (ledger.entries[resourceId] === record) {
        delete ledger.entries[resourceId];
      }
      throw error;
    }
  }

  private async clearLedgerEntry(resourceId: string, onlyFingerprint?: string): Promise<void> {
    const ledger = await this.ensureLedger();
    const existing = ledger.entries[resourceId];
    if (!existing) return;
    if (onlyFingerprint !== undefined && existing.fingerprint !== onlyFingerprint) return;
    delete ledger.entries[resourceId];
    await this.saveLedger();
  }

  private async saveLedger(): Promise<void> {
    if (!this.ledgerFile || !this.ledger) return;
    const file = this.ledgerFile;
    const snapshot = JSON.stringify(this.ledger);
    const write = this.ledgerWrite
      .catch(() => undefined)
      .then(() => saveJsonState(file, JSON.parse(snapshot)));
    this.ledgerWrite = write;
    await write;
  }

  /** Re-reads the binding before writing so stale outcomes never swallow concurrent changes. */
  private async writeIfUnchanged(
    resourceId: string,
    snapshot: BindingSnapshot,
    buildPatch: (latest: SuperAgentBindingEntry) => SuperAgentBindingPatch,
  ): Promise<boolean> {
    const latest = await this.store.findById(resourceId);
    if (!latest || !snapshotMatches(snapshot, latest, this.options.deviceId)) {
      return false;
    }
    await this.store.updateById(resourceId, buildPatch(latest));
    return true;
  }
}

function captureSnapshot(binding: SuperAgentBindingEntry): BindingSnapshot {
  return {
    status: binding.status,
    alignmentStatus: binding.alignmentStatus,
    roadmapUrl: normalizeOptionalString(binding.roadmapUrl),
    agentsDocUrl: normalizeOptionalString(binding.agentsDocUrl),
    skillsChecksum: normalizeOptionalString(binding.skillsChecksum),
    updatedAtMs: toTimestampMs(binding.updatedAt),
  };
}

function computeBindingFingerprint(resourceId: string, snapshot: BindingSnapshot): string {
  const canonical = JSON.stringify([
    resourceId,
    snapshot.status,
    snapshot.updatedAtMs,
    snapshot.skillsChecksum,
    snapshot.roadmapUrl,
    snapshot.agentsDocUrl,
  ]);
  return createHash('sha256').update(canonical).digest('hex').slice(0, 32);
}

function buildPatchFromOutcome(
  outcome: PendingOutcomeRecord,
  latest: SuperAgentBindingEntry,
): SuperAgentBindingPatch {
  const isSuccess = outcome.alignmentStatus === SuperAgentAlignmentStatus.ALIGNED
    || outcome.alignmentStatus === SuperAgentAlignmentStatus.QUEUED;
  return {
    alignmentStatus: outcome.alignmentStatus,
    ...(outcome.lastAlignedAt ? { lastAlignedAt: new Date(outcome.lastAlignedAt) } : {}),
    ...(outcome.skillsChecksum ? { skillsChecksum: outcome.skillsChecksum } : {}),
    ...(outcome.alignmentError !== undefined ? { alignmentError: outcome.alignmentError } : {}),
    ...(isSuccess && latest.alignmentError != null ? { alignmentError: null } : {}),
    updatedAt: new Date(outcome.updatedAt),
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
  if (normalizeOptionalString(latest.agentsDocUrl) !== snapshot.agentsDocUrl) return false;
  if (normalizeOptionalString(latest.skillsChecksum) !== snapshot.skillsChecksum) return false;
  if (toTimestampMs(latest.updatedAt) !== snapshot.updatedAtMs) return false;
  return true;
}

function isValidOutcome(value: unknown): value is PendingOutcomeRecord {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const candidate = value as Partial<PendingOutcomeRecord>;
  if (typeof candidate.alignmentStatus !== 'string' || !VALID_ALIGNMENT_STATUSES.has(candidate.alignmentStatus)) {
    return false;
  }
  if (typeof candidate.updatedAt !== 'string' || Number.isNaN(Date.parse(candidate.updatedAt))) {
    return false;
  }
  if (candidate.lastAlignedAt !== undefined
    && (typeof candidate.lastAlignedAt !== 'string' || Number.isNaN(Date.parse(candidate.lastAlignedAt)))) {
    return false;
  }
  if (candidate.skillsChecksum !== undefined && typeof candidate.skillsChecksum !== 'string') {
    return false;
  }
  if (candidate.alignmentError !== undefined && typeof candidate.alignmentError !== 'string') {
    return false;
  }
  return true;
}

function parseLedger(raw: unknown): BindingSyncLedger {
  if (!raw || typeof raw !== 'object' || !('entries' in raw)) {
    return { entries: {} };
  }
  const rawEntries = (raw as { entries?: unknown }).entries;
  if (!rawEntries || typeof rawEntries !== 'object' || Array.isArray(rawEntries)) {
    return { entries: {} };
  }
  const entries: Record<string, DispatchedBindingRecord> = {};
  for (const [id, value] of Object.entries(rawEntries)) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
    const candidate = value as Partial<DispatchedBindingRecord>;
    if (typeof candidate.fingerprint !== 'string' || !candidate.fingerprint) continue;
    if (typeof candidate.recordedAt !== 'number' || !Number.isFinite(candidate.recordedAt)) continue;
    if (candidate.state === 'pending_writeback') {
      if (!isValidOutcome(candidate.outcome)) continue;
      entries[id] = {
        fingerprint: candidate.fingerprint,
        recordedAt: candidate.recordedAt,
        state: 'pending_writeback',
        outcome: candidate.outcome,
      };
    } else if (candidate.state === 'dispatching') {
      entries[id] = {
        fingerprint: candidate.fingerprint,
        recordedAt: candidate.recordedAt,
        state: 'dispatching',
      };
    }
  }
  return { entries };
}

function pruneLedger(entries: Record<string, DispatchedBindingRecord>, nowMs: number): void {
  for (const [key, record] of Object.entries(entries)) {
    if (!record || nowMs - record.recordedAt > LEDGER_TTL_MS) {
      delete entries[key];
    }
  }
  const remaining = Object.entries(entries);
  if (remaining.length <= MAX_LEDGER_ENTRIES) return;
  remaining.sort((a, b) => a[1].recordedAt - b[1].recordedAt);
  const excess = remaining.length - MAX_LEDGER_ENTRIES;
  for (let i = 0; i < excess; i += 1) {
    delete entries[remaining[i]![0]];
  }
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
