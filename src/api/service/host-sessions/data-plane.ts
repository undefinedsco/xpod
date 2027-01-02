import { randomBytes } from 'node:crypto';
import {
  createDefaultContinuationRegistry,
  sanitizeMessageActivities,
  validateModelName,
  type ContinueMode,
  type HostHarnessContinuationRegistry,
  type HostHarnessMessageActivity,
  type HostHarnessModelOption,
} from '@undefineds.co/xpod-client';
import { isSolidAuth } from '../../auth/AuthContext';
import {
  sanitizeHostSessionText,
  validateAndSanitizeBatch,
  type HostSessionSyncContext,
} from '../HostSessionSyncService';
import {
  deriveHostSessionCatalogKey,
  type HostSessionCatalogEntry,
  type HostSessionCatalogFilter,
  type HostSessionCatalogHarnessEntry,
  type HostSessionCatalogStore,
} from './catalog';
import {
  HostRpcDomainError,
  HostRpcUnreachableError,
  type HostTransportRouter,
} from './transport';

export interface HostSessionMessagePageItem {
  key: string;
  role: 'user' | 'assistant' | 'system';
  content: string;
  createdAt: string;
  senderName?: string;
  activities?: HostHarnessMessageActivity[];
}

export interface HostSessionReadMessagesResult {
  sessionKey: string;
  harnessId: string;
  harnessName: string;
  nativeSessionId: string;
  deviceId: string;
  messages: HostSessionMessagePageItem[];
  nextCursor: string | null;
  hasMore: boolean;
  deviceOnline: boolean;
  transportId: string;
}

export interface HostSessionHarnessCapability {
  harnessId: string;
  harnessName: string;
  supportsCreate: boolean;
  models?: HostHarnessModelOption[];
}

export interface HostSessionDataPlaneOptions {
  catalog: HostSessionCatalogStore;
  router: HostTransportRouter;
  continuationRegistry?: HostHarnessContinuationRegistry;
  /** Optional authoritative device ownership resolver (required for fail-closed cloud ownership checks). */
  ownedDeviceIds?: (webId: string) => Promise<string[]>;
  activeWithinSeconds?: number;
  now?: () => Date;
  defaultReadTimeoutMs?: number;
  defaultContinueTimeoutMs?: number;
}

export interface HostSessionDataPlaneHttpResult {
  statusCode: number;
  payload: Record<string, unknown>;
}

const DEFAULT_READ_MESSAGES_LIMIT = 50;
const MAX_READ_MESSAGES_LIMIT = 200;
const DEFAULT_READ_TIMEOUT_MS = 10_000;
const DEFAULT_CONTINUE_TIMEOUT_MS = 25_000;
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/u;

function isValidAbsoluteCwd(raw: string): boolean {
  return Boolean(raw)
    && !CONTROL_CHAR_RE.test(raw)
    && (raw.startsWith('/') || /^[a-zA-Z]:[\\/]/u.test(raw));
}

function requireOwner(context: HostSessionSyncContext): { ownerWebId: string; podUrl: string } {
  if (!isSolidAuth(context.auth)) {
    throw Object.assign(new Error('Solid authentication is required'), { statusCode: 401 });
  }
  const podUrl = context.podUrl?.trim() || context.auth.requestedPodUrl?.trim() || context.auth.webId;
  return { ownerWebId: context.auth.webId, podUrl };
}

function parseContinueMode(raw: unknown): ContinueMode {
  const mode = raw === undefined ? 'resume' : raw;
  if (mode === 'resume' || mode === 'takeover' || mode === 'fork') {
    return mode;
  }
  throw Object.assign(new Error('mode must be "resume", "takeover", or "fork"'), { statusCode: 400 });
}

function sanitizeDirectUrlFromBatch(rawBatch: unknown): Map<string, string> {
  const urls = new Map<string, string>();
  if (!rawBatch || typeof rawBatch !== 'object' || Array.isArray(rawBatch)) return urls;
  const obj = rawBatch as Record<string, unknown>;
  const batchDirectUrl = typeof obj.directUrl === 'string' ? obj.directUrl.trim() : undefined;
  const sessions = Array.isArray(obj.sessions) ? obj.sessions : [];
  for (const item of sessions) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    const nativeId = typeof rec.nativeSessionId === 'string' ? rec.nativeSessionId.trim() : '';
    const harnessId = typeof rec.harnessId === 'string' ? rec.harnessId.trim().toLowerCase() : '';
    const sessionDirectUrl = typeof rec.directUrl === 'string' ? rec.directUrl.trim() : batchDirectUrl;
    if (harnessId && nativeId && sessionDirectUrl) {
      urls.set(`${harnessId}:${nativeId}`, sessionDirectUrl);
    }
  }
  return urls;
}

/**
 * Axis 1: Zero-Pod Host Session Data Plane.
 *
 * Strictly orthogonal to network transport: ALL host RPC operations route
 * through `HostTransportRouter` with zero `if (transport === ...)` branching.
 * ZERO Solid Pod RDF reads or writes occur on `syncCatalog`, `listSessions`,
 * `readMessages`, or `continueSession`.
 */
export class HostSessionDataPlane {
  private readonly catalog: HostSessionCatalogStore;
  private readonly router: HostTransportRouter;
  private readonly continuationRegistry: HostHarnessContinuationRegistry;
  private readonly ownedDeviceIds?: (webId: string) => Promise<string[]>;
  private readonly activeWithinSeconds: number;
  private readonly now: () => Date;
  private readonly defaultReadTimeoutMs: number;
  private readonly defaultContinueTimeoutMs: number;

  public constructor(options: HostSessionDataPlaneOptions) {
    this.catalog = options.catalog;
    this.router = options.router;
    this.continuationRegistry = options.continuationRegistry ?? createDefaultContinuationRegistry();
    this.ownedDeviceIds = options.ownedDeviceIds;
    this.activeWithinSeconds = Math.max(1, options.activeWithinSeconds ?? 30);
    this.now = options.now ?? (() => new Date());
    this.defaultReadTimeoutMs = Math.max(100, options.defaultReadTimeoutMs ?? DEFAULT_READ_TIMEOUT_MS);
    this.defaultContinueTimeoutMs = Math.max(0, options.defaultContinueTimeoutMs ?? DEFAULT_CONTINUE_TIMEOUT_MS);
  }

  public listHarnesses(): HostSessionHarnessCapability[] {
    return this.continuationRegistry.list().map((adapter) => ({
      harnessId: adapter.harnessId,
      harnessName: adapter.displayName ?? adapter.harnessId,
      supportsCreate: adapter.supportsCreate === true,
    }));
  }

  private mergeHarnessCapabilities(
    discovered: readonly HostSessionCatalogHarnessEntry[],
  ): HostSessionHarnessCapability[] {
    const base = this.listHarnesses();
    const modelsByHarness = new Map<string, HostHarnessModelOption[]>();
    const seenByHarness = new Map<string, Set<string>>();

    for (const entry of discovered) {
      if (!entry.models || entry.models.length === 0) continue;
      let list = modelsByHarness.get(entry.harnessId);
      let seen = seenByHarness.get(entry.harnessId);
      if (!list || !seen) {
        list = [];
        seen = new Set();
        modelsByHarness.set(entry.harnessId, list);
        seenByHarness.set(entry.harnessId, seen);
      }
      for (const model of entry.models) {
        if (seen.has(model.id)) continue;
        seen.add(model.id);
        list.push({ id: model.id, name: model.name });
      }
    }

    return base.map((item) => {
      const models = modelsByHarness.get(item.harnessId);
      return models && models.length > 0 ? { ...item, models } : item;
    });
  }

  private async isDeviceOwnedBy(ownerWebId: string, deviceId: string): Promise<boolean> {
    if (this.ownedDeviceIds) {
      const owned = await this.ownedDeviceIds(ownerWebId);
      return owned.includes(deviceId);
    }
    const existing = await this.catalog.list(ownerWebId, { device: deviceId, limit: 1 });
    return existing.length > 0;
  }

  public async syncCatalog(
    context: HostSessionSyncContext,
    rawBatch: unknown,
  ): Promise<{ syncedCount: number; pruned: number; storage: 'catalog'; podWrites: 0; catalogEpoch?: string; items: Array<{ sessionKey: string; harnessId: string; nativeSessionId: string; deviceId: string }> }> {
    const { ownerWebId, podUrl } = requireOwner(context);
    const batch = validateAndSanitizeBatch(rawBatch);
    const directUrlBySession = sanitizeDirectUrlFromBatch(rawBatch);
    const syncedAt = batch.syncedAt;

    const entries: HostSessionCatalogEntry[] = batch.sessions.map((session) => {
      const sessionKey = deriveHostSessionCatalogKey(batch.deviceId, session.harnessId, session.nativeSessionId);
      const lastMsg = session.messages[session.messages.length - 1];
      const preview = session.preview ?? (lastMsg ? sanitizeHostSessionText(lastMsg.content, 240) : undefined);
      const directUrl = directUrlBySession.get(`${session.harnessId}:${session.nativeSessionId}`);
      return {
        sessionKey,
        ownerWebId,
        podUrl,
        harnessId: session.harnessId,
        harnessName: session.harnessName,
        nativeSessionId: session.nativeSessionId,
        title: session.title,
        deviceId: batch.deviceId,
        hostId: batch.hostId,
        hostName: batch.hostName,
        ...(session.cwd ? { cwd: session.cwd } : {}),
        ...(session.gitBranch ? { gitBranch: session.gitBranch } : {}),
        ...(session.model ? { model: session.model } : {}),
        ...(session.sourcePath ? { sourcePath: session.sourcePath } : {}),
        ...(directUrl ? { directUrl } : {}),
        status: session.status,
        sessionStatus: session.status,
        resumable: session.resumable,
        canTakeover: session.canTakeover,
        canFork: session.canFork,
        ...(typeof session.canMigrate === 'boolean' ? { canMigrate: session.canMigrate } : {}),
        ...(typeof session.canContinueWhileActive === 'boolean' ? { canContinueWhileActive: session.canContinueWhileActive } : {}),
        ...(typeof session.canQueueUntilIdle === 'boolean' ? { canQueueUntilIdle: session.canQueueUntilIdle } : {}),
        ...(session.executorId ? { executorId: session.executorId } : {}),
        messageCount: session.messageCount,
        ...(preview ? { lastMessagePreview: preview } : {}),
        createdAt: session.createdAt.toISOString(),
        updatedAt: session.updatedAt.toISOString(),
        syncedAt,
        surfaceRole: 'worker',
        hideableAsWorker: true,
        source: 'host-harness',
      };
    });

    await this.catalog.upsertBatch(ownerWebId, entries);
    let pruned = 0;
    if (batch.pruneMissing === true && this.catalog.pruneDeviceSessions) {
      const hasScopedHarnesses = Array.isArray(batch.scannedHarnesses);
      if (
        !batch.scannedHarnessesInvalid
        && !batch.keepSessionsInvalid
        && (!hasScopedHarnesses || batch.scannedHarnesses!.length > 0)
      ) {
        const keepSessionKeys = new Set(entries.map((entry) => entry.sessionKey));
        if (batch.keepSessions) {
          for (const ref of batch.keepSessions) {
            keepSessionKeys.add(deriveHostSessionCatalogKey(batch.deviceId, ref.harnessId, ref.nativeSessionId));
          }
        }
        const harnessScope = hasScopedHarnesses ? new Set(batch.scannedHarnesses) : undefined;
        pruned = await this.catalog.pruneDeviceSessions(ownerWebId, batch.deviceId, keepSessionKeys, harnessScope);
      }
    }
    if (batch.harnesses && batch.harnesses.length > 0 && this.catalog.upsertHarnesses) {
      await this.catalog.upsertHarnesses(
        ownerWebId,
        batch.deviceId,
        batch.harnesses.map((harness) => ({
          ...harness,
          ownerWebId,
          deviceId: batch.deviceId,
          syncedAt,
        })),
      );
    }
    const catalogEpoch = this.catalog.getCatalogEpoch
      ? await this.catalog.getCatalogEpoch(ownerWebId)
      : undefined;
    return {
      syncedCount: entries.length,
      pruned,
      storage: 'catalog',
      podWrites: 0,
      ...(catalogEpoch ? { catalogEpoch } : {}),
      items: entries.map((entry) => ({
        sessionKey: entry.sessionKey,
        harnessId: entry.harnessId,
        nativeSessionId: entry.nativeSessionId,
        deviceId: entry.deviceId,
      })),
    };
  }

  public async listSessions(
    context: HostSessionSyncContext,
    filter?: HostSessionCatalogFilter,
  ): Promise<{
    podUrl: string;
    storage: 'catalog';
    harnesses: HostSessionHarnessCapability[];
    sessions: Array<HostSessionCatalogEntry & { deviceOnline: boolean }>;
  }> {
    const { ownerWebId, podUrl } = requireOwner(context);
    const [entries, discoveredHarnesses] = await Promise.all([
      this.catalog.list(ownerWebId, filter),
      this.catalog.listHarnesses ? this.catalog.listHarnesses(ownerWebId, filter?.device) : Promise.resolve([]),
    ]);
    return {
      podUrl,
      storage: 'catalog',
      harnesses: this.mergeHarnessCapabilities(discoveredHarnesses),
      sessions: entries.map((entry) => ({
        ...entry,
        deviceOnline: this.router.isDeviceOnline(entry.deviceId),
      })),
    };
  }

  public async readMessages(
    context: HostSessionSyncContext,
    sessionKey: string,
    query: { afterCursor?: string; limit?: number } = {},
  ): Promise<HostSessionDataPlaneHttpResult> {
    const { ownerWebId } = requireOwner(context);
    const cleanKey = sessionKey.trim();
    const entry = cleanKey ? await this.catalog.get(ownerWebId, cleanKey) : undefined;
    if (!entry) {
      return {
        statusCode: 404,
        payload: { error: 'session_not_found' },
      };
    }

    const rawLimit = query.limit ?? DEFAULT_READ_MESSAGES_LIMIT;
    const limit = Number.isFinite(rawLimit)
      ? Math.max(1, Math.min(MAX_READ_MESSAGES_LIMIT, Math.floor(rawLimit)))
      : DEFAULT_READ_MESSAGES_LIMIT;
    const afterCursor = query.afterCursor?.trim() || undefined;

    try {
      const routed = await this.router.invoke<Record<string, unknown>, {
        messages?: HostSessionMessagePageItem[];
        nextCursor?: string | null;
        hasMore?: boolean;
        deviceOnline?: boolean;
      }>(
        {
          ownerWebId,
          podUrl: entry.podUrl,
          deviceId: entry.deviceId,
          directUrl: entry.directUrl,
        },
        'read_messages',
        {
          threadId: entry.sessionKey,
          threadIri: `host-session://${entry.deviceId}/${entry.harnessId}/${entry.nativeSessionId}`,
          chatIri: `host-session://${entry.deviceId}/${entry.harnessId}`,
          harnessId: entry.harnessId,
          harnessName: entry.harnessName,
          nativeSessionId: entry.nativeSessionId,
          deviceId: entry.deviceId,
          hostId: entry.hostId,
          ...(entry.sourcePath ? { sourcePath: entry.sourcePath } : {}),
          ...(afterCursor ? { afterCursor } : {}),
          limit,
        },
        { timeoutMs: this.defaultReadTimeoutMs },
      );

      const rawMessages = Array.isArray(routed.result.messages) ? routed.result.messages : [];
      const messages: HostSessionMessagePageItem[] = rawMessages.map((msg) => {
        const { activities: rawActivities, ...rest } = msg;
        const activities = sanitizeMessageActivities(rawActivities);
        return {
          ...rest,
          ...(activities ? { activities } : {}),
        };
      });
      const result: HostSessionReadMessagesResult = {
        sessionKey: entry.sessionKey,
        harnessId: entry.harnessId,
        harnessName: entry.harnessName,
        nativeSessionId: entry.nativeSessionId,
        deviceId: entry.deviceId,
        messages,
        nextCursor: typeof routed.result.nextCursor === 'string' ? routed.result.nextCursor : null,
        hasMore: Boolean(routed.result.hasMore),
        deviceOnline: routed.result.deviceOnline ?? this.router.isDeviceOnline(entry.deviceId),
        transportId: routed.transportId,
      };
      return { statusCode: 200, payload: result as unknown as Record<string, unknown> };
    } catch (error) {
      if (error instanceof HostRpcUnreachableError) {
        return {
          statusCode: 503,
          payload: {
            error: 'device_offline',
            message: error.message,
            sessionKey: entry.sessionKey,
            deviceId: entry.deviceId,
            deviceOnline: false,
          },
        };
      }
      if (error instanceof HostRpcDomainError) {
        return {
          statusCode: error.statusCode,
          payload: {
            error: error.code,
            message: error.message,
            ...(error.payload ?? {}),
          },
        };
      }
      throw error;
    }
  }

  public async continueSession(
    context: HostSessionSyncContext,
    sessionKey: string,
    rawInput: unknown,
  ): Promise<HostSessionDataPlaneHttpResult> {
    const { ownerWebId } = requireOwner(context);
    if (!rawInput || typeof rawInput !== 'object' || Array.isArray(rawInput)) {
      throw Object.assign(new Error('Request body must be a JSON object'), { statusCode: 400 });
    }
    const input = rawInput as Record<string, unknown>;
    const prompt = typeof input.prompt === 'string' ? input.prompt.trim() : '';
    if (!prompt) {
      throw Object.assign(new Error('prompt must be a non-empty string'), { statusCode: 400 });
    }
    const mode = parseContinueMode(input.mode);
    let model: string | undefined;
    try {
      model = validateModelName(input.model as string | undefined);
    } catch (error) {
      return {
        statusCode: 400,
        payload: {
          error: 'invalid_request',
          message: error instanceof Error ? error.message : 'Invalid model',
        },
      };
    }
    const waitMs = typeof input.waitMs === 'number' && Number.isFinite(input.waitMs) && input.waitMs >= 0
      ? Math.floor(input.waitMs)
      : this.defaultContinueTimeoutMs;

    const cleanKey = sessionKey.trim();
    const entry = cleanKey ? await this.catalog.get(ownerWebId, cleanKey) : undefined;
    if (!entry) {
      return { statusCode: 404, payload: { error: 'session_not_found' } };
    }

    const adapter = this.continuationRegistry.get(entry.harnessId);
    const adapterCaps = adapter?.resolveCapabilities?.({ sourcePath: entry.sourcePath }) ?? {
      resumable: adapter?.supportsResume === true,
      canTakeover: adapter?.supportsTakeover === true,
      canFork: true,
    };
    const canContinueWhileActive = entry.canContinueWhileActive === true || adapterCaps.canContinueWhileActive === true;
    const canQueueUntilIdle = entry.canQueueUntilIdle === true || adapterCaps.canQueueUntilIdle === true;
    const canMigrate = entry.canMigrate === true || adapterCaps.canMigrate === true;
    const actionCapabilities = {
      canTakeover: entry.canTakeover && adapterCaps.canTakeover,
      canFork: entry.canFork && adapterCaps.canFork,
      ...(typeof entry.canMigrate === 'boolean' || typeof adapterCaps.canMigrate === 'boolean'
        ? { canMigrate }
        : {}),
      ...(typeof entry.canContinueWhileActive === 'boolean' || typeof adapterCaps.canContinueWhileActive === 'boolean'
        ? { canContinueWhileActive }
        : {}),
      ...(canQueueUntilIdle ? { canQueueUntilIdle } : {}),
    };

    if (mode === 'takeover' && !actionCapabilities.canTakeover) {
      return {
        statusCode: 400,
        payload: {
          error: 'takeover_unsupported',
          message: `Session takeover is not supported for harness "${entry.harnessId}" on this session.`,
          capabilities: actionCapabilities,
          sessionKey: entry.sessionKey,
          nativeSessionId: entry.nativeSessionId,
        },
      };
    }

    if (mode === 'resume' && adapter?.requiresExternalOwnerCheckOnResume === true && (!entry.resumable || !adapterCaps.resumable)) {
      return {
        statusCode: 409,
        payload: {
          error: 'session_busy',
          sessionStatus: 'active',
          suggestion: 'fork_or_wait',
          capabilities: { ...actionCapabilities, canTakeover: false },
          sessionKey: entry.sessionKey,
          nativeSessionId: entry.nativeSessionId,
          message: '该会话由外部进程或 Remote Control 托管，无法原地续聊，请使用 FORK 模式基于当前上下文新开分支继续。',
        },
      };
    }

    const updatedMs = Date.parse(entry.updatedAt);
    const recentlyActive = Number.isFinite(updatedMs)
      && this.now().getTime() - updatedMs < this.activeWithinSeconds * 1_000;
    if (mode === 'resume' && (entry.sessionStatus === 'active' || recentlyActive) && !canContinueWhileActive && !canQueueUntilIdle) {
      return {
        statusCode: 409,
        payload: {
          error: 'session_busy',
          sessionStatus: 'active',
          suggestion: 'fork_or_wait',
          capabilities: actionCapabilities,
          sessionKey: entry.sessionKey,
          nativeSessionId: entry.nativeSessionId,
        },
      };
    }

    try {
      const sourceThreadIri = `host-session://${entry.deviceId}/${entry.harnessId}/${entry.nativeSessionId}`;
      const routed = await this.router.invoke<Record<string, unknown>, Record<string, unknown>>(
        {
          ownerWebId,
          podUrl: entry.podUrl,
          deviceId: entry.deviceId,
          directUrl: entry.directUrl,
        },
        'continue',
        {
          threadId: entry.sessionKey,
          threadIri: sourceThreadIri,
          chatIri: `host-session://${entry.deviceId}/${entry.harnessId}`,
          harnessId: entry.harnessId,
          harnessName: entry.harnessName,
          nativeSessionId: entry.nativeSessionId,
          deviceId: entry.deviceId,
          hostId: entry.hostId,
          ...(entry.executorId ? { executorId: entry.executorId } : {}),
          ...(entry.cwd ? { cwd: entry.cwd } : {}),
          ...(entry.sourcePath ? { sourcePath: entry.sourcePath } : {}),
          ...(model ? { model } : {}),
          mode,
          prompt: sanitizeHostSessionText(prompt, 4_000),
        },
        { timeoutMs: waitMs },
      );

      if (routed.result.status === 'queued') {
        return {
          statusCode: 202,
          payload: {
            ...routed.result,
            sessionKey: entry.sessionKey,
            ...(mode === 'fork' ? { sourceThreadId: entry.sessionKey, sourceThreadIri } : {}),
            mode,
            transportId: routed.transportId,
          },
        };
      }

      if (routed.result.queued === true) {
        const queuedMessageId = typeof routed.result.queuedMessageId === 'string' && routed.result.queuedMessageId.trim()
          ? routed.result.queuedMessageId.trim()
          : undefined;
        return {
          statusCode: 200,
          payload: {
            ok: true,
            delivery: 'queued',
            queued: true,
            ...(queuedMessageId ? { queuedMessageId } : {}),
            replyText: typeof routed.result.replyText === 'string' ? routed.result.replyText : '',
            sessionKey: entry.sessionKey,
            nativeSessionId: entry.nativeSessionId,
            mode,
            transportId: routed.transportId,
          },
        };
      }

      if (mode === 'fork' && routed.result.migrated === true) {
        const replyText = typeof routed.result.replyText === 'string' ? routed.result.replyText : undefined;
        const nowIso = this.now().toISOString();
        const migratedModel = typeof routed.result.model === 'string' && routed.result.model.trim()
          ? routed.result.model.trim()
          : entry.model;
        const { sourcePath: _droppedAppSourcePath, ...entryWithoutSourcePath } = entry;

        await this.catalog.upsertBatch(ownerWebId, [ {
          ...entryWithoutSourcePath,
          ...(migratedModel ? { model: migratedModel } : {}),
          status: 'completed',
          sessionStatus: 'completed',
          resumable: true,
          canTakeover: true,
          canFork: true,
          canMigrate: false,
          canContinueWhileActive: true,
          messageCount: entry.messageCount + 2,
          ...(replyText ? { lastMessagePreview: sanitizeHostSessionText(replyText, 240) } : {}),
          updatedAt: nowIso,
          syncedAt: nowIso,
        } ]);

        return {
          statusCode: 200,
          payload: {
            ...routed.result,
            migrated: true,
            sessionKey: entry.sessionKey,
            sourceThreadId: entry.sessionKey,
            sourceThreadIri,
            threadId: entry.sessionKey,
            threadIri: sourceThreadIri,
            nativeSessionId: entry.nativeSessionId,
            mode,
            transportId: routed.transportId,
          },
        };
      }

      if (mode === 'fork') {
        const forkedThreadId = `hs_fork_${randomBytes(8).toString('hex')}`;
        const rawNewNativeId = typeof routed.result.newNativeSessionId === 'string'
          ? routed.result.newNativeSessionId.trim()
          : '';
        const forkedNativeSessionId = rawNewNativeId || entry.nativeSessionId;
        const forkedThreadIri = `host-session://${entry.deviceId}/${entry.harnessId}/${forkedNativeSessionId}/${forkedThreadId}`;
        const forkedTitle = entry.title.startsWith('[分支] ')
          ? entry.title
          : `[分支] ${entry.title}`;
        const replyText = typeof routed.result.replyText === 'string' ? routed.result.replyText : undefined;
        const nowIso = this.now().toISOString();
        const forkedModel = typeof routed.result.model === 'string' && routed.result.model.trim()
          ? routed.result.model.trim()
          : entry.model;

        await this.catalog.upsertBatch(ownerWebId, [ {
          sessionKey: forkedThreadId,
          ownerWebId,
          podUrl: entry.podUrl,
          harnessId: entry.harnessId,
          harnessName: entry.harnessName,
          nativeSessionId: forkedNativeSessionId,
          title: forkedTitle,
          deviceId: entry.deviceId,
          hostId: entry.hostId,
          hostName: entry.hostName,
          ...(entry.cwd ? { cwd: entry.cwd } : {}),
          ...(entry.gitBranch ? { gitBranch: entry.gitBranch } : {}),
          ...(forkedModel ? { model: forkedModel } : {}),
          ...(entry.sourcePath ? { sourcePath: entry.sourcePath } : {}),
          ...(entry.directUrl ? { directUrl: entry.directUrl } : {}),
          status: 'completed',
          sessionStatus: 'completed',
          resumable: true,
          canTakeover: true,
          canFork: true,
          ...(entry.executorId ? { executorId: entry.executorId } : {}),
          messageCount: 2,
          ...(replyText ? { lastMessagePreview: sanitizeHostSessionText(replyText, 240) } : {}),
          forkedFromThreadIri: sourceThreadIri,
          forkedFromNativeSessionId: entry.nativeSessionId,
          createdAt: nowIso,
          updatedAt: nowIso,
          syncedAt: nowIso,
          surfaceRole: 'worker',
          hideableAsWorker: true,
          source: 'host-harness',
        } ]);

        return {
          statusCode: 200,
          payload: {
            ...routed.result,
            sessionKey: entry.sessionKey,
            sourceThreadId: entry.sessionKey,
            sourceThreadIri,
            forkedThreadId,
            forkedThreadIri,
            threadId: forkedThreadId,
            threadIri: forkedThreadIri,
            nativeSessionId: forkedNativeSessionId,
            ...(rawNewNativeId ? { newNativeSessionId: rawNewNativeId } : {}),
            mode,
            transportId: routed.transportId,
          },
        };
      }

      return {
        statusCode: 200,
        payload: {
          ...routed.result,
          sessionKey: entry.sessionKey,
          mode,
          transportId: routed.transportId,
        },
      };
    } catch (error) {
      if (error instanceof HostRpcUnreachableError) {
        return {
          statusCode: 503,
          payload: {
            error: 'device_offline',
            message: error.message,
            sessionKey: entry.sessionKey,
            deviceId: entry.deviceId,
            deviceOnline: false,
          },
        };
      }
      if (error instanceof HostRpcDomainError) {
        return {
          statusCode: error.statusCode,
          payload: {
            error: error.code,
            message: error.message,
            ...(error.payload ?? {}),
          },
        };
      }
      throw error;
    }
  }

  public async startSession(
    context: HostSessionSyncContext,
    rawInput: unknown,
    options: { hasOwnedDirectEndpoint?: boolean } = {},
  ): Promise<HostSessionDataPlaneHttpResult> {
    const { ownerWebId, podUrl } = requireOwner(context);
    if (!rawInput || typeof rawInput !== 'object' || Array.isArray(rawInput)) {
      throw Object.assign(new Error('Request body must be a JSON object'), { statusCode: 400 });
    }
    const input = rawInput as Record<string, unknown>;
    const deviceId = typeof input.deviceId === 'string' ? input.deviceId.trim() : '';
    if (!deviceId || deviceId.length > 128) {
      return {
        statusCode: 400,
        payload: { error: 'invalid_request', message: 'deviceId must be a non-empty string up to 128 characters' },
      };
    }
    const harnessId = typeof input.harnessId === 'string' ? input.harnessId.trim().toLowerCase() : '';
    if (!harnessId) {
      return {
        statusCode: 400,
        payload: { error: 'invalid_request', message: 'harnessId must be a non-empty string' },
      };
    }
    let cwd: string | undefined;
    if (input.cwd !== undefined) {
      if (typeof input.cwd !== 'string' || CONTROL_CHAR_RE.test(input.cwd)) {
        return {
          statusCode: 400,
          payload: { error: 'invalid_request', message: 'cwd must be a non-empty absolute directory path without control characters' },
        };
      }
      const trimmedCwd = input.cwd.trim();
      if (trimmedCwd) {
        if (!isValidAbsoluteCwd(trimmedCwd)) {
          return {
            statusCode: 400,
            payload: { error: 'invalid_request', message: 'cwd must be a non-empty absolute directory path without control characters' },
          };
        }
        cwd = trimmedCwd;
      }
    }
    const prompt = typeof input.prompt === 'string' ? input.prompt.trim() : '';
    if (!prompt) {
      return {
        statusCode: 400,
        payload: { error: 'invalid_request', message: 'prompt must be a non-empty string' },
      };
    }
    let model: string | undefined;
    try {
      model = validateModelName(input.model as string | undefined);
    } catch (error) {
      return {
        statusCode: 400,
        payload: {
          error: 'invalid_request',
          message: error instanceof Error ? error.message : 'Invalid model',
        },
      };
    }
    const waitMs = typeof input.waitMs === 'number' && Number.isFinite(input.waitMs) && input.waitMs >= 0
      ? Math.floor(input.waitMs)
      : this.defaultContinueTimeoutMs;

    const ownsDevice = await this.isDeviceOwnedBy(ownerWebId, deviceId)
      || (!this.ownedDeviceIds && options.hasOwnedDirectEndpoint === true);
    if (!ownsDevice) {
      return {
        statusCode: 403,
        payload: { error: 'forbidden', message: 'Device does not belong to authenticated owner' },
      };
    }

    const adapter = this.continuationRegistry.get(harnessId);
    if (!adapter || adapter.supportsCreate !== true) {
      return {
        statusCode: 400,
        payload: {
          error: 'create_unsupported',
          message: `Creating a new session is not supported for harness "${harnessId}"`,
        },
      };
    }
    const harnessName = adapter.displayName ?? harnessId;
    const existingDeviceEntries = await this.catalog.list(ownerWebId, { device: deviceId, limit: 1 });
    const existingDevice = existingDeviceEntries[0];
    const pendingKey = `hs_start_${randomBytes(6).toString('hex')}`;

    try {
      const routed = await this.router.invoke<Record<string, unknown>, Record<string, unknown>>(
        {
          ownerWebId,
          podUrl: existingDevice?.podUrl ?? podUrl,
          deviceId,
          directUrl: existingDevice?.directUrl,
        },
        'start',
        {
          threadId: pendingKey,
          threadIri: `host-session://${deviceId}/${harnessId}/${pendingKey}`,
          chatIri: `host-session://${deviceId}/${harnessId}`,
          harnessId,
          harnessName,
          nativeSessionId: pendingKey,
          deviceId,
          hostId: existingDevice?.hostId ?? deviceId,
          ...(cwd ? { cwd } : {}),
          prompt: sanitizeHostSessionText(prompt, 4_000),
          ...(model ? { model } : {}),
        },
        { timeoutMs: waitMs },
      );

      if (routed.result.status === 'queued') {
        const jobId = typeof routed.result.jobId === 'string' ? routed.result.jobId : '';
        const pollPath = typeof routed.result.pollPath === 'string'
          ? routed.result.pollPath
          : (jobId ? `/api/host-sessions/jobs/${jobId}` : undefined);
        return {
          statusCode: 202,
          payload: {
            ...routed.result,
            ...(pollPath ? { pollUrl: pollPath, pollPath } : {}),
            deviceId,
            harnessId,
            harnessName,
            ...(cwd ? { cwd } : {}),
            transportId: routed.transportId,
          },
        };
      }

      const rawNativeId = typeof routed.result.newNativeSessionId === 'string'
        ? routed.result.newNativeSessionId.trim()
        : '';
      const resolvedCwd = typeof routed.result.cwd === 'string' && routed.result.cwd.trim()
        ? routed.result.cwd.trim()
        : cwd;
      const replyText = typeof routed.result.replyText === 'string' ? routed.result.replyText : '';
      const resolvedModel = typeof routed.result.model === 'string' && routed.result.model.trim()
        ? routed.result.model.trim()
        : model;

      let sessionKey: string | undefined;
      if (rawNativeId) {
        sessionKey = deriveHostSessionCatalogKey(deviceId, harnessId, rawNativeId);
        const nowIso = this.now().toISOString();
        await this.catalog.upsertBatch(ownerWebId, [{
          sessionKey,
          ownerWebId,
          podUrl: existingDevice?.podUrl ?? podUrl,
          harnessId,
          harnessName,
          nativeSessionId: rawNativeId,
          title: sanitizeHostSessionText(prompt, 80) || harnessName,
          deviceId,
          hostId: existingDevice?.hostId ?? deviceId,
          hostName: existingDevice?.hostName ?? deviceId,
          ...(resolvedCwd ? { cwd: resolvedCwd } : {}),
          ...(resolvedModel ? { model: resolvedModel } : {}),
          ...(existingDevice?.directUrl ? { directUrl: existingDevice.directUrl } : {}),
          status: 'completed',
          sessionStatus: 'completed',
          resumable: adapter.supportsResume === true,
          canTakeover: adapter.supportsTakeover === true,
          canFork: true,
          ...(adapter.executorId ? { executorId: adapter.executorId } : {}),
          messageCount: replyText ? 2 : 1,
          ...(replyText ? { lastMessagePreview: sanitizeHostSessionText(replyText, 240) } : {}),
          createdAt: nowIso,
          updatedAt: nowIso,
          syncedAt: nowIso,
          surfaceRole: 'worker',
          hideableAsWorker: true,
          source: 'host-harness',
        }]);
      }

      return {
        statusCode: 200,
        payload: {
          ok: true,
          ...(sessionKey ? { sessionKey } : {}),
          harnessId,
          harnessName,
          ...(rawNativeId ? { nativeSessionId: rawNativeId } : {}),
          deviceId,
          ...(resolvedCwd ? { cwd: resolvedCwd } : {}),
          replyText,
          ...(resolvedModel ? { model: resolvedModel } : {}),
          transportId: routed.transportId,
        },
      };
    } catch (error) {
      if (error instanceof HostRpcUnreachableError) {
        return {
          statusCode: 503,
          payload: {
            error: 'device_offline',
            message: error.message,
            deviceId,
            deviceOnline: false,
          },
        };
      }
      if (error instanceof HostRpcDomainError) {
        return {
          statusCode: error.statusCode,
          payload: {
            error: error.code,
            message: error.message,
            ...(error.payload ?? {}),
          },
        };
      }
      throw error;
    }
  }
}
