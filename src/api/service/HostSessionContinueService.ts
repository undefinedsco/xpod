import { randomBytes } from 'node:crypto';
import {
  MessageStatus,
  chatResource,
  messageResource,
  sessionResource,
  threadResource,
} from '@undefineds.co/models';
import { and, eq } from '@undefineds.co/drizzle-solid';
import {
  createDefaultContinuationRegistry,
  validateModelName,
  type ContinueMode,
  type HostSessionCapabilities,
} from '@undefineds.co/xpod-client';
import { getLoggerFor } from 'global-logger-factory';
import { isSolidAuth } from '../auth/AuthContext';
import { getProtocolMetadata, withProtocolMetadata } from '../protocol-metadata';
import {
  DEFAULT_BROKER_MAX_WAIT_MS,
  HostSessionContinueBusyError,
  type HostSessionContinueBroker,
} from './HostSessionContinueBroker';
import {
  HOST_HARNESS_SOURCE,
  HOST_SESSION_MAX_MESSAGE_CHARS,
  HOST_SESSION_PROTOCOL_NAMESPACE,
  HostSessionSyncService,
  getHarnessChatId,
  hostHarnessMessageLocalId,
  hostHarnessSessionLocalId,
  hostHarnessThreadLocalId,
  isNotFoundError,
  parseHostSessionMetadata,
  sanitizeHostSessionSingleLine,
  sanitizeHostSessionText,
  sha256Hex,
  workerClassificationMetadata,
  type HostSessionStatus,
  type HostSessionSyncContext,
} from './HostSessionSyncService';

export const DEFAULT_CONTINUE_ACTIVE_WITHIN_SECONDS = 30;
export const DEFAULT_HANDOFF_MAX_MESSAGES = 12;
export const DEFAULT_HANDOFF_MAX_CHARS = 4_000;

export type HostSessionContinueMode = ContinueMode;

export interface HostSessionContinuationRequest {
  threadId: string;
  threadIri: string;
  chatIri: string;
  harnessId: string;
  harnessName: string;
  nativeSessionId: string;
  deviceId: string;
  hostId: string;
  executorId?: string;
  mode: HostSessionContinueMode;
  model?: string;
  prompt: string;
  handoffContext?: string;
  cwd?: string;
  sourcePath?: string;
}

export interface HostSessionContinuationResponse {
  replyText: string;
  newNativeSessionId?: string;
  model?: string;
  queued?: boolean;
  queuedMessageId?: string;
  migrated?: boolean;
}

export interface HostSessionContinuationExecutor {
  continueSession(request: HostSessionContinuationRequest): Promise<HostSessionContinuationResponse>;
}

export interface HostSessionContinueInput {
  prompt: string;
  mode?: HostSessionContinueMode;
  replyText?: string;
  activeWithinSeconds?: number;
  waitMs?: number;
  hostId?: string;
  deviceId?: string;
  model?: string;
  newNativeSessionId?: string;
  messageKeyPrefix?: string;
}

export interface HostSessionContinueServiceResult {
  statusCode: number;
  payload: Record<string, unknown>;
}

export interface HostSessionContinueServiceOptions {
  syncService: HostSessionSyncService;
  executor?: HostSessionContinuationExecutor;
  broker?: HostSessionContinueBroker;
  now?: () => Date;
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function validateContinueInput(raw: unknown): HostSessionContinueInput {
  if (!isObjectRecord(raw)) {
    throw Object.assign(new Error('Request body must be a JSON object'), { statusCode: 400 });
  }
  if (typeof raw.prompt !== 'string' || !raw.prompt.trim()) {
    throw Object.assign(new Error('prompt must be a non-empty string'), { statusCode: 400 });
  }
  const modeRaw = raw.mode === undefined ? 'resume' : raw.mode;
  if (modeRaw !== 'resume' && modeRaw !== 'takeover' && modeRaw !== 'fork') {
    throw Object.assign(new Error('mode must be "resume", "takeover", or "fork"'), { statusCode: 400 });
  }
  if (raw.replyText !== undefined && typeof raw.replyText !== 'string') {
    throw Object.assign(new Error('replyText must be a string when provided'), { statusCode: 400 });
  }
  const activeWithinSeconds = raw.activeWithinSeconds === undefined
    ? DEFAULT_CONTINUE_ACTIVE_WITHIN_SECONDS
    : typeof raw.activeWithinSeconds === 'number' && Number.isFinite(raw.activeWithinSeconds) && raw.activeWithinSeconds >= 0
      ? raw.activeWithinSeconds
      : DEFAULT_CONTINUE_ACTIVE_WITHIN_SECONDS;

  let waitMs: number | undefined;
  if (raw.waitMs !== undefined) {
    if (typeof raw.waitMs !== 'number' || !Number.isFinite(raw.waitMs) || raw.waitMs < 0) {
      throw Object.assign(new Error('waitMs must be a non-negative number'), { statusCode: 400 });
    }
    waitMs = Math.min(Math.floor(raw.waitMs), DEFAULT_BROKER_MAX_WAIT_MS);
  }

  const optStr = (value: unknown, maxLen: number): string | undefined => {
    if (typeof value !== 'string') return undefined;
    const trimmed = value.trim();
    return trimmed ? trimmed.slice(0, maxLen) : undefined;
  };

  let model: string | undefined;
  if (raw.model !== undefined) {
    try {
      model = validateModelName(raw.model as string);
    } catch (error) {
      throw Object.assign(new Error(error instanceof Error ? error.message : 'Invalid model'), { statusCode: 400 });
    }
  }

  return {
    prompt: raw.prompt,
    mode: modeRaw,
    replyText: raw.replyText,
    activeWithinSeconds,
    waitMs,
    hostId: optStr(raw.hostId, 128),
    deviceId: optStr(raw.deviceId, 128),
    model,
    newNativeSessionId: optStr(raw.newNativeSessionId, 256),
    messageKeyPrefix: optStr(raw.messageKeyPrefix, 128),
  };
}

function toIsoDate(value: unknown, fallback: Date): Date {
  if (value instanceof Date && !Number.isNaN(value.getTime())) return value;
  if (typeof value === 'string' && value.trim()) {
    const parsed = Date.parse(value.trim());
    if (!Number.isNaN(parsed)) return new Date(parsed);
  }
  return fallback;
}

function matchesThreadParam(row: any, threadIri: string, target: string): boolean {
  const normalized = target.trim();
  if (!normalized) return false;
  if (String(row?.id ?? '') === normalized) return true;
  if (threadIri === normalized) return true;
  // Support opaque local IDs like hs_<20hex> as passed in /api/host-sessions/:threadId/continue.
  const idStr = String(row?.id ?? '');
  if (idStr.endsWith(`#${normalized}`) || idStr.endsWith(`/${normalized}`)) return true;
  if (threadIri.endsWith(`#${normalized}`) || threadIri.endsWith(`/${normalized}`)) return true;
  return false;
}

function extractLocalThreadId(rowId: string, threadIri: string, deviceId: string, harnessId: string, nativeSessionId: string): string {
  const hashIdx = threadIri.lastIndexOf('#');
  if (hashIdx >= 0) {
    const frag = threadIri.slice(hashIdx + 1);
    if (frag) return frag;
  }
  const slashIdx = rowId.lastIndexOf('/');
  if (slashIdx >= 0) {
    const tail = rowId.slice(slashIdx + 1);
    if (tail) return tail;
  }
  return hostHarnessThreadLocalId(deviceId, harnessId, nativeSessionId);
}

/**
 * Direct host-harness session continuation service.
 *
 * Completely bypasses SuperAgent: operates directly against the user's Pod via
 * `drizzle-solid` (reusing `HostSessionSyncService` constants/helpers) and an
 * optional injectable `HostSessionContinuationExecutor`.
 */
export class HostSessionContinueService {
  private readonly logger = getLoggerFor(this);
  private readonly continuationRegistry = createDefaultContinuationRegistry();
  private readonly syncService: HostSessionSyncService;
  private readonly executor?: HostSessionContinuationExecutor;
  private readonly broker?: HostSessionContinueBroker;
  private readonly now: () => Date;

  constructor(options: HostSessionContinueServiceOptions) {
    this.syncService = options.syncService;
    this.executor = options.executor;
    this.broker = options.broker;
    this.now = options.now ?? (() => new Date());
  }

  async continueSession(
    context: HostSessionSyncContext,
    threadIdParam: string,
    rawBody: unknown,
  ): Promise<HostSessionContinueServiceResult> {
    const cleanThreadParam = threadIdParam.trim();
    if (!cleanThreadParam) {
      return {
        statusCode: 400,
        payload: { error: 'threadId path parameter is required' },
      };
    }

    const input = validateContinueInput(rawBody);
    const mode = input.mode ?? 'resume';
    const { db, podUrl } = await this.syncService.openPodDb(context);
    await this.syncService.ensureInitialized(db, podUrl, [
      chatResource,
      threadResource,
      messageResource,
      sessionResource,
    ]);

    let matchedThread: any | undefined;
    let matchedThreadIri = '';

    if (/^https?:\/\//u.test(cleanThreadParam)) {
      try {
        const direct = await db.findByIri(threadResource, cleanThreadParam);
        if (direct) {
          matchedThread = direct;
          matchedThreadIri = cleanThreadParam;
        }
      } catch {
        // Fall through to scoped harness-chat lookup if direct IRI read fails.
      }
    }

    if (!matchedThread) {
      let chats: any[] = [];
      try {
        chats = await db.select().from(chatResource).execute();
      } catch (error) {
        if (!isNotFoundError(error)) {
          throw error;
        }
        chats = [];
      }

      const harnessChatIris: string[] = [];
      for (const chat of chats) {
        if (!getHarnessChatId(chat)) continue;
        const candidateChatIri = typeof chat.id === 'string' && /^https?:\/\//u.test(chat.id)
          ? chat.id
          : db.resolveRowIri(chatResource, { id: chat.id });
        harnessChatIris.push(candidateChatIri);
      }

      const threadBatches: any[][] = await Promise.all(
        harnessChatIris.map(async (candidateChatIri) => {
          try {
            return await db.select().from(threadResource).where(eq(threadResource.parent, candidateChatIri)).execute();
          } catch (error) {
            if (isNotFoundError(error)) return [];
            throw error;
          }
        }),
      );

      for (const row of threadBatches.flat()) {
        const candidateIri = typeof row?.id === 'string' && /^https?:\/\//u.test(row.id)
          ? row.id
          : db.resolveRowIri(threadResource, { id: row.id, parent: row.parent });
        if (matchesThreadParam(row, candidateIri, cleanThreadParam)) {
          matchedThread = row;
          matchedThreadIri = candidateIri;
          break;
        }
      }
    }

    if (!matchedThread) {
      return {
        statusCode: 404,
        payload: { error: 'session_not_found', threadId: cleanThreadParam },
      };
    }

    const threadMetadata = parseHostSessionMetadata(matchedThread.metadata);
    const protocol = getProtocolMetadata(threadMetadata, HOST_SESSION_PROTOCOL_NAMESPACE);
    if (!protocol) {
      return {
        statusCode: 404,
        payload: { error: 'session_not_found', threadId: cleanThreadParam },
      };
    }

    const harnessId = typeof protocol.harnessId === 'string' ? protocol.harnessId : '';
    const harnessName = typeof protocol.harnessName === 'string' ? protocol.harnessName : harnessId;
    const originalNativeSessionId = typeof protocol.nativeSessionId === 'string' ? protocol.nativeSessionId : '';
    const resumedNativeSessionId = typeof protocol.resumedNativeSessionId === 'string' && protocol.resumedNativeSessionId.trim()
      ? protocol.resumedNativeSessionId.trim()
      : undefined;
    const requiresOriginalIdentity = (mode === 'resume' || mode === 'takeover')
      && this.continuationRegistry.get(harnessId)?.preservesNativeSessionIdentityOnResume === true;
    if (requiresOriginalIdentity && resumedNativeSessionId && resumedNativeSessionId !== originalNativeSessionId) {
      return {
        statusCode: 422,
        payload: {
          error: 'session_identity_conflict',
          message: 'This thread records a different resumed session. Original-session continuation is blocked until its host-session identity is repaired.',
          threadId: cleanThreadParam,
          nativeSessionId: originalNativeSessionId,
        },
      };
    }
    const nativeSessionId = (mode === 'resume' || mode === 'takeover') && resumedNativeSessionId
      ? resumedNativeSessionId
      : originalNativeSessionId;
    const hostId = input.hostId ?? (typeof protocol.hostId === 'string' ? protocol.hostId : '');
    const hostName = typeof protocol.hostName === 'string' ? protocol.hostName : hostId;
    const deviceId = input.deviceId ?? (typeof protocol.deviceId === 'string' ? protocol.deviceId : hostId);
    const executorId = typeof protocol.executorId === 'string' ? protocol.executorId : undefined;
    const cwd = typeof protocol.cwd === 'string' ? protocol.cwd : undefined;
    const hasAdvancedResumeTarget = (mode === 'resume' || mode === 'takeover')
      && Boolean(resumedNativeSessionId)
      && resumedNativeSessionId !== originalNativeSessionId;
    const sourcePath = hasAdvancedResumeTarget
      ? undefined
      : (typeof protocol.sourcePath === 'string' ? protocol.sourcePath : undefined);
    const adapter = this.continuationRegistry.get(harnessId);
    const adapterCapabilities: HostSessionCapabilities = adapter?.resolveCapabilities?.({ sourcePath }) ?? {
      resumable: adapter?.supportsResume === true,
      canTakeover: adapter?.supportsTakeover === true,
      canFork: true,
    };
    const canContinueWhileActive = protocol.canContinueWhileActive === true || adapterCapabilities.canContinueWhileActive === true;
    const hasCanContinueWhileActive = typeof protocol.canContinueWhileActive === 'boolean'
      || typeof adapterCapabilities.canContinueWhileActive === 'boolean';
    const canQueueUntilIdle = protocol.canQueueUntilIdle === true || adapterCapabilities.canQueueUntilIdle === true;
    const canMigrate = protocol.canMigrate === true || adapterCapabilities.canMigrate === true;
    const hasCanMigrate = typeof protocol.canMigrate === 'boolean'
      || typeof adapterCapabilities.canMigrate === 'boolean';
    const capabilities: HostSessionCapabilities = {
      resumable: typeof protocol.resumable === 'boolean' ? protocol.resumable : adapterCapabilities.resumable,
      canTakeover: typeof protocol.canTakeover === 'boolean'
        ? protocol.canTakeover
        : (typeof protocol.resumable === 'boolean' ? protocol.resumable && adapterCapabilities.canTakeover : adapterCapabilities.canTakeover),
      canFork: typeof protocol.canFork === 'boolean' ? protocol.canFork : adapterCapabilities.canFork,
      ...(hasCanMigrate ? { canMigrate } : {}),
      ...(hasCanContinueWhileActive ? { canContinueWhileActive } : {}),
      ...(canQueueUntilIdle ? { canQueueUntilIdle } : {}),
    };
    const actionCapabilities = {
      canTakeover: capabilities.canTakeover,
      canFork: capabilities.canFork,
      ...(hasCanMigrate ? { canMigrate } : {}),
      ...(hasCanContinueWhileActive ? { canContinueWhileActive } : {}),
      ...(canQueueUntilIdle ? { canQueueUntilIdle } : {}),
    };
    if (mode === 'takeover' && !capabilities.canTakeover) {
      return {
        statusCode: 400,
        payload: {
          error: 'takeover_unsupported',
          message: `Session takeover is not supported for harness "${harnessId}" on this thread.`,
          capabilities: actionCapabilities,
          threadId: cleanThreadParam,
          threadIri: matchedThreadIri,
          nativeSessionId,
        },
      };
    }
    const chatIri = String(matchedThread.parent ?? '');
    const currentStatus: HostSessionStatus = typeof protocol.sessionStatus === 'string'
      ? protocol.sessionStatus as HostSessionStatus
      : 'completed';
    const now = this.now();
    const threadUpdatedAt = toIsoDate(matchedThread.updatedAt ?? protocol.updatedAt, new Date(0));
    const activeWithinSeconds = input.activeWithinSeconds ?? DEFAULT_CONTINUE_ACTIVE_WITHIN_SECONDS;
    const ageMs = Math.max(0, now.getTime() - threadUpdatedAt.getTime());
    const recentlyActive = activeWithinSeconds > 0 && ageMs <= activeWithinSeconds * 1000;

    // When executing server-side (no pre-computed replyText from CLI), guard
    // against resuming a session that is actively being written elsewhere unless
    // the adapter/session supports non-competing active continuation (the host
    // remains fail-closed if the daemon is unavailable).
    // `mode === 'takeover'` intentionally bypasses this guard to take ownership.
    if (mode === 'resume' && input.replyText === undefined && (currentStatus === 'active' || recentlyActive) && !canContinueWhileActive && !canQueueUntilIdle) {
      return {
        statusCode: 409,
        payload: {
          error: 'session_busy',
          sessionStatus: 'active',
          suggestion: 'fork_or_wait',
          capabilities: actionCapabilities,
          threadId: cleanThreadParam,
          threadIri: matchedThreadIri,
          nativeSessionId,
          targetDeviceId: deviceId,
        },
      };
    }

    // Build bounded, redacted Pod-context handoff from existing thread messages.
    const handoffContext = await this.buildHandoffContext(db, chatIri, matchedThreadIri);
    const threadLocalId = extractLocalThreadId(
      String(matchedThread.id ?? ''),
      matchedThreadIri,
      deviceId,
      harnessId,
      originalNativeSessionId,
    );

    const sanitizedPrompt = sanitizeHostSessionText(input.prompt, HOST_SESSION_MAX_MESSAGE_CHARS).trim();
    if (!sanitizedPrompt) {
      return {
        statusCode: 400,
        payload: { error: 'prompt must contain non-empty text' },
      };
    }

    if (!isSolidAuth(context.auth)) {
      return {
        statusCode: 401,
        payload: { error: 'Solid authentication required' },
      };
    }

    const execRequest: HostSessionContinuationRequest = {
      threadId: threadLocalId,
      threadIri: matchedThreadIri,
      chatIri,
      harnessId,
      harnessName,
      nativeSessionId,
      deviceId,
      hostId,
      ...(executorId ? { executorId } : {}),
      mode,
      ...(input.model ? { model: input.model } : {}),
      prompt: sanitizedPrompt,
      ...(handoffContext ? { handoffContext } : {}),
      ...(cwd ? { cwd } : {}),
      ...(sourcePath ? { sourcePath } : {}),
    };

    const persistParamsBase = {
      db,
      podUrl,
      chatIri,
      matchedThread,
      matchedThreadIri,
      threadLocalId,
      threadMetadata,
      protocol,
      harnessId,
      harnessName,
      originalNativeSessionId,
      nativeSessionId,
      deviceId,
      hostId,
      hostName,
      mode,
      sanitizedPrompt,
      messageKeyPrefix: input.messageKeyPrefix,
    };

    if (input.replyText !== undefined) {
      const finalReplyText = sanitizeHostSessionText(input.replyText, HOST_SESSION_MAX_MESSAGE_CHARS).trim();
      return {
        statusCode: 200,
        payload: await this.persistContinuedTurn({
          ...persistParamsBase,
          finalReplyText,
          model: input.model,
          newNativeSessionId: input.newNativeSessionId,
        }),
      };
    }

    const buildQueuedPayload = (
      outcome: { replyText: string; queuedMessageId?: string; newNativeSessionId?: string; migrated?: boolean },
      finalReplyText: string,
    ): Record<string, unknown> => {
      if ((mode === 'resume' || mode === 'takeover')
        && requiresOriginalIdentity
        && outcome.newNativeSessionId !== originalNativeSessionId) {
        throw Object.assign(new Error('Native continuation did not confirm the original session identity; no reply was saved.'), {
          statusCode: 502,
        });
      }
      const queuedMessageId = typeof outcome.queuedMessageId === 'string' && outcome.queuedMessageId.trim()
        ? outcome.queuedMessageId.trim()
        : undefined;
      return {
        ok: true,
        delivery: 'queued',
        queued: true,
        ...(queuedMessageId ? { queuedMessageId } : {}),
        ...(outcome.migrated === true ? { migrated: true } : {}),
        replyText: finalReplyText,
        sessionKey: threadLocalId,
        threadId: threadLocalId,
        threadIri: matchedThreadIri,
        nativeSessionId,
        mode,
        ...(outcome.newNativeSessionId ? { newNativeSessionId: outcome.newNativeSessionId } : {}),
      };
    };

    if (this.executor) {
      const execResult = await this.executor.continueSession(execRequest);
      const finalReplyText = sanitizeHostSessionText(execResult.replyText, HOST_SESSION_MAX_MESSAGE_CHARS).trim();
      if (execResult.queued === true) {
        return {
          statusCode: 200,
          payload: buildQueuedPayload(execResult, finalReplyText),
        };
      }
      return {
        statusCode: 200,
        payload: await this.persistContinuedTurn({
          ...persistParamsBase,
          finalReplyText,
          model: execResult.model ?? input.model,
          newNativeSessionId: execResult.newNativeSessionId ?? (requiresOriginalIdentity ? undefined : input.newNativeSessionId),
          ...(execResult.migrated === true ? { migrated: true } : {}),
        }),
      };
    }

    if (this.broker) {
      const broker = this.broker;
      if (broker.isLocalDevice(deviceId)) {
        try {
          const execResult = await broker.executeLocal(execRequest, { activeWithinSeconds });
          const finalReplyText = sanitizeHostSessionText(execResult.replyText, HOST_SESSION_MAX_MESSAGE_CHARS).trim();
          if (execResult.queued === true) {
            return {
              statusCode: 200,
              payload: buildQueuedPayload(execResult, finalReplyText),
            };
          }
          return {
            statusCode: 200,
            payload: await this.persistContinuedTurn({
              ...persistParamsBase,
              finalReplyText,
              model: execResult.model ?? input.model,
              newNativeSessionId: execResult.newNativeSessionId ?? (requiresOriginalIdentity ? undefined : input.newNativeSessionId),
              ...(execResult.migrated === true ? { migrated: true } : {}),
            }),
          };
        } catch (error) {
          if (error instanceof HostSessionContinueBusyError) {
            return {
              statusCode: 409,
              payload: {
                error: 'session_busy',
                sessionStatus: 'active',
                suggestion: 'fork_or_wait',
                capabilities: error.capabilities ?? actionCapabilities,
                message: sanitizeHostSessionText(error.message, 500),
                threadId: threadLocalId,
                threadIri: matchedThreadIri,
                nativeSessionId,
                targetDeviceId: deviceId,
              },
            };
          }
          throw error;
        }
      }

      const job = broker.enqueueJob({
        ownerWebId: context.auth.webId,
        podUrl,
        targetDeviceId: deviceId,
        request: execRequest,
        activeWithinSeconds,
        onCompleted: async (outcome) => {
          const finalReplyText = sanitizeHostSessionText(outcome.replyText, HOST_SESSION_MAX_MESSAGE_CHARS).trim();
          if (outcome.queued === true) {
            return buildQueuedPayload(outcome, finalReplyText);
          }
          return this.persistContinuedTurn({
            ...persistParamsBase,
            finalReplyText,
            model: outcome.model ?? input.model,
            newNativeSessionId: outcome.newNativeSessionId ?? (requiresOriginalIdentity ? undefined : input.newNativeSessionId),
            ...(outcome.migrated === true ? { migrated: true } : {}),
          });
        },
      });

      const waitMs = input.waitMs ?? broker.defaultWaitMs;
      const settled = await broker.waitForCompletion(job.jobId, waitMs);

      if (settled?.status === 'completed') {
        return {
          statusCode: 200,
          payload: {
            ...(settled.result ?? {}),
            bypassedSuperAgent: true,
            jobId: settled.jobId,
          },
        };
      }

      if (settled?.status === 'busy') {
        const resultCaps = (settled.result as { capabilities?: unknown } | undefined)?.capabilities;
        return {
          statusCode: 409,
          payload: {
            error: 'session_busy',
            sessionStatus: 'active',
            suggestion: 'fork_or_wait',
            capabilities: resultCaps ?? actionCapabilities,
            ...(settled.error ? { message: settled.error } : {}),
            threadId: threadLocalId,
            threadIri: matchedThreadIri,
            nativeSessionId,
            targetDeviceId: deviceId,
            jobId: settled.jobId,
          },
        };
      }

      if (settled?.status === 'failed') {
        return {
          statusCode: 502,
          payload: {
            error: 'execution_failed',
            message: settled.error ?? 'Host session continuation failed on target device',
            threadId: threadLocalId,
            threadIri: matchedThreadIri,
            nativeSessionId,
            targetDeviceId: deviceId,
            jobId: settled.jobId,
          },
        };
      }

      if (settled?.status === 'expired') {
        return {
          statusCode: 504,
          payload: {
            error: 'job_expired',
            message: settled.error ?? 'Host session continuation job expired',
            threadId: threadLocalId,
            threadIri: matchedThreadIri,
            nativeSessionId,
            targetDeviceId: deviceId,
            jobId: settled.jobId,
          },
        };
      }

      return {
        statusCode: 202,
        payload: {
          status: settled?.status ?? job.status,
          jobId: job.jobId,
          pollPath: `/api/host-sessions/jobs/${job.jobId}`,
          mode,
          podUrl,
          threadId: threadLocalId,
          threadIri: matchedThreadIri,
          chatIri,
          harnessId,
          harnessName,
          nativeSessionId,
          targetDeviceId: deviceId,
          deviceOnline: settled?.deviceOnline ?? broker.isDeviceOnline(deviceId),
          ...(executorId ? { executorId } : {}),
          bypassedSuperAgent: true,
        },
      };
    }

    // No local executor or broker wired for a remote/offline device: return structured pending handoff.
    return {
      statusCode: 202,
      payload: {
        status: 'pending_handoff',
        mode,
        podUrl,
        threadId: threadLocalId,
        threadIri: matchedThreadIri,
        chatIri,
        harnessId,
        harnessName,
        nativeSessionId,
        targetDeviceId: deviceId,
        ...(executorId ? { executorId } : {}),
        ...(handoffContext ? { handoffContext } : {}),
        bypassedSuperAgent: true,
      },
    };
  }

  private async persistContinuedTurn(params: {
    db: any;
    podUrl: string;
    chatIri: string;
    matchedThread: any;
    matchedThreadIri: string;
    threadLocalId: string;
    threadMetadata: Record<string, unknown>;
    protocol: Record<string, unknown>;
    harnessId: string;
    harnessName: string;
    originalNativeSessionId: string;
    nativeSessionId: string;
    deviceId: string;
    hostId: string;
    hostName: string;
    mode: HostSessionContinueMode;
    sanitizedPrompt: string;
    finalReplyText: string;
    model?: string;
    newNativeSessionId?: string;
    migrated?: boolean;
    messageKeyPrefix?: string;
  }): Promise<Record<string, unknown>> {
    const {
      db,
      podUrl,
      chatIri,
      matchedThread,
      matchedThreadIri,
      threadLocalId,
      threadMetadata,
      protocol,
      harnessId,
      harnessName,
      originalNativeSessionId,
      nativeSessionId,
      deviceId,
      hostId,
      hostName,
      mode,
      sanitizedPrompt,
      finalReplyText,
      model: nextModel,
      newNativeSessionId,
      migrated,
      messageKeyPrefix,
    } = params;

    if ((mode === 'resume' || mode === 'takeover')
      && this.continuationRegistry.get(harnessId)?.preservesNativeSessionIdentityOnResume
      && newNativeSessionId !== originalNativeSessionId) {
      throw Object.assign(new Error('Native continuation did not confirm the original session identity; no reply was saved.'), {
        statusCode: 502,
      });
    }

    const turnTime = this.now();
    const replyTime = new Date(turnTime.getTime() + 1);
    const keyPrefix = messageKeyPrefix ?? `cont:${turnTime.toISOString()}:${randomBytes(4).toString('hex')}`;
    const userKey = `${keyPrefix}:user`;
    const assistantKey = `${keyPrefix}:assistant`;
    const classification = workerClassificationMetadata(harnessId, harnessName);
    const assistantContent = finalReplyText || '(no output)';
    const preview = sanitizeHostSessionSingleLine(assistantContent, 240);

    if (mode === 'fork') {
      const forkedThreadLocalId = messageKeyPrefix
        ? `hs_fork_${sha256Hex(`${matchedThreadIri}:${messageKeyPrefix}`, 16)}`
        : `hs_fork_${randomBytes(8).toString('hex')}`;
      const forkedThreadId = threadResource.buildId({ parent: chatIri, id: forkedThreadLocalId });
      const forkedThreadIri = db.resolveRowIri(threadResource, { id: forkedThreadId, parent: chatIri });
      const rawSourceTitle = typeof protocol.title === 'string' && protocol.title.trim()
        ? protocol.title.trim()
        : (typeof matchedThread.title === 'string' && matchedThread.title.trim() ? matchedThread.title.trim() : harnessName);
      const forkedTitle = rawSourceTitle.startsWith('[分支] ')
        ? rawSourceTitle
        : `[分支] ${rawSourceTitle}`;
      const forkedNativeSessionId = newNativeSessionId ?? nativeSessionId;
      const forkedCwd = typeof protocol.cwd === 'string' && protocol.cwd.trim() ? protocol.cwd : undefined;

      const existingForkThread = await this.syncService.findByIdSafe(db, threadResource, forkedThreadId);
      let messagesWritten = 0;

      if (!existingForkThread) {
        const forkedProtocolMeta: Record<string, unknown> = {
          ...classification,
          nativeSessionId: forkedNativeSessionId,
          forkedFromThreadIri: matchedThreadIri,
          forkedFromNativeSessionId: originalNativeSessionId,
          deviceId,
          hostId,
          hostName,
          title: forkedTitle,
          preview,
          messageCount: 0,
          sessionStatus: 'completed',
          resumable: true,
          canTakeover: true,
          canFork: true,
          ...(forkedCwd ? { cwd: forkedCwd } : {}),
          ...(nextModel ? { model: nextModel } : (typeof protocol.model === 'string' ? { model: protocol.model } : {})),
          ...(typeof protocol.executorId === 'string' ? { executorId: protocol.executorId } : {}),
          createdAt: turnTime.toISOString(),
          updatedAt: replyTime.toISOString(),
          lastContinuedAt: replyTime.toISOString(),
          lastContinueMode: 'fork',
        };
        await db.insert(threadResource).values({
          id: forkedThreadId,
          parent: chatIri,
          title: forkedTitle,
          status: 'active',
          createdAt: turnTime,
          updatedAt: replyTime,
          metadata: withProtocolMetadata(undefined, HOST_SESSION_PROTOCOL_NAMESPACE, forkedProtocolMeta),
        });
      }

      const userMsgLocalId = hostHarnessMessageLocalId(forkedThreadLocalId, userKey);
      const userMsgId = messageResource.buildId({ parent: chatIri, id: userMsgLocalId, createdAt: turnTime });
      const userMsgIri = db.resolveRowIri(messageResource, { id: userMsgId, parent: chatIri, createdAt: turnTime });
      const existingUserMsg = await this.syncService.findByIdSafe(db, messageResource, userMsgId);
      if (!existingUserMsg) {
        await db.insert(messageResource).values({
          id: userMsgId,
          parent: chatIri,
          chat: chatIri,
          thread: forkedThreadIri,
          role: 'user',
          content: sanitizedPrompt,
          status: MessageStatus.COMPLETED,
          senderName: 'User',
          createdAt: turnTime,
          metadata: withProtocolMetadata(undefined, HOST_SESSION_PROTOCOL_NAMESPACE, {
            ...classification,
            nativeSessionId: forkedNativeSessionId,
            forkedFromThreadIri: matchedThreadIri,
            forkedFromNativeSessionId: originalNativeSessionId,
            deviceId,
            hostId,
            hostName,
            messageKey: userKey,
            continued: true,
            continueMode: 'fork',
          }),
        });
        messagesWritten += 1;
      }

      const assistantMsgLocalId = hostHarnessMessageLocalId(forkedThreadLocalId, assistantKey);
      const assistantMsgId = messageResource.buildId({ parent: chatIri, id: assistantMsgLocalId, createdAt: replyTime });
      const assistantMsgIri = db.resolveRowIri(messageResource, { id: assistantMsgId, parent: chatIri, createdAt: replyTime });
      const existingAssistantMsg = await this.syncService.findByIdSafe(db, messageResource, assistantMsgId);
      if (!existingAssistantMsg) {
        await db.insert(messageResource).values({
          id: assistantMsgId,
          parent: chatIri,
          chat: chatIri,
          thread: forkedThreadIri,
          role: 'assistant',
          content: assistantContent,
          status: MessageStatus.COMPLETED,
          senderName: harnessName,
          createdAt: replyTime,
          metadata: withProtocolMetadata(undefined, HOST_SESSION_PROTOCOL_NAMESPACE, {
            ...classification,
            nativeSessionId: forkedNativeSessionId,
            forkedFromSessionId: nativeSessionId,
            forkedFromThreadIri: matchedThreadIri,
            forkedFromNativeSessionId: originalNativeSessionId,
            deviceId,
            hostId,
            hostName,
            messageKey: assistantKey,
            continued: true,
            continueMode: 'fork',
          }),
        });
        messagesWritten += 1;
      }

      const existingForkProtocol = existingForkThread
        ? (getProtocolMetadata(parseHostSessionMetadata(existingForkThread.metadata), HOST_SESSION_PROTOCOL_NAMESPACE) ?? {})
        : {};
      const prevForkCount = typeof existingForkProtocol.messageCount === 'number' && Number.isFinite(existingForkProtocol.messageCount)
        ? existingForkProtocol.messageCount
        : 0;
      const nextForkCount = prevForkCount + messagesWritten;

      if (messagesWritten > 0) {
        const updatedForkMeta = withProtocolMetadata(
          existingForkThread ? parseHostSessionMetadata(existingForkThread.metadata) : undefined,
          HOST_SESSION_PROTOCOL_NAMESPACE,
          {
            ...existingForkProtocol,
            ...classification,
            nativeSessionId: forkedNativeSessionId,
            forkedFromThreadIri: matchedThreadIri,
            forkedFromNativeSessionId: originalNativeSessionId,
            deviceId,
            hostId,
            hostName,
            title: forkedTitle,
            preview,
            messageCount: nextForkCount,
            sessionStatus: 'completed',
            resumable: true,
            canTakeover: true,
            canFork: true,
            ...(forkedCwd ? { cwd: forkedCwd } : {}),
            ...(nextModel ? { model: nextModel } : {}),
            ...(typeof protocol.executorId === 'string' ? { executorId: protocol.executorId } : {}),
            updatedAt: replyTime.toISOString(),
            lastContinuedAt: replyTime.toISOString(),
            lastContinueMode: 'fork',
          },
        );
        await db.updateByIri(threadResource, forkedThreadIri, {
          updatedAt: replyTime,
          metadata: updatedForkMeta,
        });
      }

      if (chatIri) {
        try {
          await db.updateByIri(chatResource, chatIri, {
            lastActiveAt: replyTime,
            lastMessagePreview: preview,
            updatedAt: replyTime,
          });
        } catch (error) {
          this.logger.warn(`Failed to update Harness Chat ${chatIri} after fork: ${error}`);
        }
      }

      return {
        status: 'continued',
        mode: 'fork',
        source: HOST_HARNESS_SOURCE,
        podUrl,
        sourceThreadId: threadLocalId,
        sourceThreadIri: matchedThreadIri,
        forkedThreadId: forkedThreadLocalId,
        forkedThreadIri,
        threadId: forkedThreadLocalId,
        threadIri: forkedThreadIri,
        chatIri,
        harnessId,
        harnessName,
        nativeSessionId: forkedNativeSessionId,
        ...(newNativeSessionId ? { newNativeSessionId } : {}),
        ...(migrated === true ? { migrated: true } : {}),
        ...(nextModel ? { model: nextModel } : {}),
        deviceId,
        hostId,
        userMessageIri: userMsgIri,
        assistantMessageIri: assistantMsgIri,
        replyText: assistantContent,
        messagesWritten,
        messageCount: nextForkCount,
        sessionStatus: 'completed',
        updatedAt: replyTime.toISOString(),
        bypassedSuperAgent: true,
      };
    }

    const userMsgLocalId = hostHarnessMessageLocalId(threadLocalId, userKey);
    const userMsgId = messageResource.buildId({ parent: chatIri, id: userMsgLocalId, createdAt: turnTime });
    const userMsgIri = db.resolveRowIri(messageResource, { id: userMsgId, parent: chatIri, createdAt: turnTime });

    let messagesWritten = 0;
    const existingUserMsg = await this.syncService.findByIdSafe(db, messageResource, userMsgId);
    if (!existingUserMsg) {
      await db.insert(messageResource).values({
        id: userMsgId,
        parent: chatIri,
        chat: chatIri,
        thread: matchedThreadIri,
        role: 'user',
        content: sanitizedPrompt,
        status: MessageStatus.COMPLETED,
        senderName: 'User',
        createdAt: turnTime,
        metadata: withProtocolMetadata(undefined, HOST_SESSION_PROTOCOL_NAMESPACE, {
          ...classification,
          nativeSessionId,
          deviceId,
          hostId,
          hostName,
          messageKey: userKey,
          continued: true,
          continueMode: mode,
        }),
      });
      messagesWritten += 1;
    }

    const assistantMsgLocalId = hostHarnessMessageLocalId(threadLocalId, assistantKey);
    const assistantMsgId = messageResource.buildId({ parent: chatIri, id: assistantMsgLocalId, createdAt: replyTime });
    const assistantMsgIri = db.resolveRowIri(messageResource, { id: assistantMsgId, parent: chatIri, createdAt: replyTime });

    const existingAssistantMsg = await this.syncService.findByIdSafe(db, messageResource, assistantMsgId);
    if (!existingAssistantMsg) {
      await db.insert(messageResource).values({
        id: assistantMsgId,
        parent: chatIri,
        chat: chatIri,
        thread: matchedThreadIri,
        role: 'assistant',
        content: assistantContent,
        status: MessageStatus.COMPLETED,
        senderName: harnessName,
        createdAt: replyTime,
        metadata: withProtocolMetadata(undefined, HOST_SESSION_PROTOCOL_NAMESPACE, {
          ...classification,
          nativeSessionId: newNativeSessionId ?? nativeSessionId,
          ...(newNativeSessionId && newNativeSessionId !== nativeSessionId ? { forkedFromSessionId: nativeSessionId } : {}),
          deviceId,
          hostId,
          hostName,
          messageKey: assistantKey,
          continued: true,
          continueMode: mode,
        }),
      });
      messagesWritten += 1;
    }

    const prevCount = typeof protocol.messageCount === 'number' && Number.isFinite(protocol.messageCount)
      ? protocol.messageCount
      : 0;
    const nextMessageCount = prevCount + messagesWritten;
    const nextSessionStatus: HostSessionStatus = 'waiting_input';

    const hasNewNativeSessionId = Boolean(newNativeSessionId) && newNativeSessionId !== nativeSessionId;
    const shouldAdvanceResumeTarget = (mode === 'resume' || mode === 'takeover') && hasNewNativeSessionId;

    const nextProtocolMeta: Record<string, unknown> = {
      ...protocol,
      ...classification,
      messageCount: nextMessageCount,
      preview,
      sessionStatus: nextSessionStatus,
      updatedAt: replyTime.toISOString(),
      lastContinuedAt: replyTime.toISOString(),
      lastContinueMode: mode,
      ...(nextModel ? { model: nextModel } : {}),
      ...(hasNewNativeSessionId ? { latestNativeSessionId: newNativeSessionId } : {}),
      ...(shouldAdvanceResumeTarget ? { resumedNativeSessionId: newNativeSessionId } : {}),
    };
    if (shouldAdvanceResumeTarget) {
      delete nextProtocolMeta.sourcePath;
    }

    const nextThreadMetadata = withProtocolMetadata(threadMetadata, HOST_SESSION_PROTOCOL_NAMESPACE, nextProtocolMeta);
    if (shouldAdvanceResumeTarget) {
      const nextProtocols = nextThreadMetadata.protocols as Record<string, unknown> | undefined;
      const nextNamespace = nextProtocols?.[HOST_SESSION_PROTOCOL_NAMESPACE] as Record<string, unknown> | undefined;
      if (nextNamespace) {
        delete nextNamespace.sourcePath;
      }
    }

    await db.updateByIri(threadResource, matchedThreadIri, {
      updatedAt: replyTime,
      metadata: nextThreadMetadata,
    });

    // Update matching Session record if present (always keyed by original synced nativeSessionId).
    const threadCreatedAt = toIsoDate(matchedThread.createdAt ?? protocol.createdAt, turnTime);
    const sessionLocalId = hostHarnessSessionLocalId(deviceId, harnessId, originalNativeSessionId);
    const sessionId = sessionResource.buildId({ id: sessionLocalId, createdAt: threadCreatedAt });
    const sessionIri = db.resolveRowIri(sessionResource, { id: sessionId, createdAt: threadCreatedAt });
    const existingSession = await this.syncService.findByIdSafe(db, sessionResource, sessionId);
    if (existingSession) {
      const existingSessionMeta = parseHostSessionMetadata(existingSession.metadata);
      await db.updateByIri(sessionResource, sessionIri, {
        status: nextSessionStatus,
        updatedAt: replyTime,
        metadata: {
          ...existingSessionMeta,
          ...classification,
          messageCount: nextMessageCount,
          preview,
          sessionStatus: nextSessionStatus,
          updatedAt: replyTime.toISOString(),
          lastContinuedAt: replyTime.toISOString(),
          lastContinueMode: mode,
          ...(nextModel ? { model: nextModel } : {}),
        },
      });
    }

    // Update parent Harness Chat summary.
    if (chatIri) {
      try {
        await db.updateByIri(chatResource, chatIri, {
          lastActiveAt: replyTime,
          lastMessagePreview: preview,
          updatedAt: replyTime,
        });
      } catch (error) {
        this.logger.warn(`Failed to update Harness Chat ${chatIri} after continuation: ${error}`);
      }
    }

    return {
      status: 'continued',
      mode,
      source: HOST_HARNESS_SOURCE,
      podUrl,
      threadId: threadLocalId,
      threadIri: matchedThreadIri,
      chatIri,
      sessionIri: existingSession ? sessionIri : undefined,
      harnessId,
      harnessName,
      nativeSessionId,
      ...(newNativeSessionId ? { newNativeSessionId } : {}),
      ...(migrated === true ? { migrated: true } : {}),
      ...(nextModel ? { model: nextModel } : {}),
      deviceId,
      hostId,
      userMessageIri: userMsgIri,
      assistantMessageIri: assistantMsgIri,
      replyText: assistantContent,
      messagesWritten,
      messageCount: nextMessageCount,
      sessionStatus: nextSessionStatus,
      updatedAt: replyTime.toISOString(),
      bypassedSuperAgent: true,
    };
  }

  private async buildHandoffContext(db: any, chatIri: string, threadIri: string): Promise<string | undefined> {
    if (!chatIri) return undefined;
    try {
      const scopedMessages: any[] = await db
        .select()
        .from(messageResource)
        .where(and(eq(messageResource.parent, chatIri), eq(messageResource.thread, threadIri)))
        .execute();
      const matching = scopedMessages
        .filter((m) => String(m?.thread ?? '') === threadIri)
        .sort((a, b) => {
          const ta = Date.parse(a?.createdAt instanceof Date ? a.createdAt.toISOString() : String(a?.createdAt ?? 0));
          const tb = Date.parse(b?.createdAt instanceof Date ? b.createdAt.toISOString() : String(b?.createdAt ?? 0));
          return (Number.isNaN(ta) ? 0 : ta) - (Number.isNaN(tb) ? 0 : tb);
        })
        .slice(-DEFAULT_HANDOFF_MAX_MESSAGES);
      if (matching.length === 0) return undefined;
      const joined = matching
        .map((m) => `${String(m.role ?? 'user')}: ${String(m.content ?? '')}`)
        .join('\n\n');
      return sanitizeHostSessionText(joined, DEFAULT_HANDOFF_MAX_CHARS);
    } catch {
      return undefined;
    }
  }
}
