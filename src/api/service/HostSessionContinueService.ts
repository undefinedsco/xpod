import { randomBytes } from 'node:crypto';
import {
  MessageStatus,
  chatResource,
  messageResource,
  sessionResource,
  threadResource,
} from '@undefineds.co/models';
import { getLoggerFor } from 'global-logger-factory';
import { getProtocolMetadata, withProtocolMetadata } from '../protocol-metadata';
import {
  HOST_HARNESS_SOURCE,
  HOST_SESSION_MAX_MESSAGE_CHARS,
  HOST_SESSION_PROTOCOL_NAMESPACE,
  HostSessionSyncService,
  hostHarnessMessageLocalId,
  hostHarnessSessionLocalId,
  hostHarnessThreadLocalId,
  parseHostSessionMetadata,
  sanitizeHostSessionSingleLine,
  sanitizeHostSessionText,
  workerClassificationMetadata,
  type HostSessionStatus,
  type HostSessionSyncContext,
} from './HostSessionSyncService';

export const DEFAULT_CONTINUE_ACTIVE_WITHIN_SECONDS = 30;
export const DEFAULT_HANDOFF_MAX_MESSAGES = 12;
export const DEFAULT_HANDOFF_MAX_CHARS = 4_000;

export type HostSessionContinueMode = 'resume' | 'fork';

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
  prompt: string;
  handoffContext?: string;
  cwd?: string;
  sourcePath?: string;
}

export interface HostSessionContinuationResponse {
  replyText: string;
  newNativeSessionId?: string;
  model?: string;
}

export interface HostSessionContinuationExecutor {
  continueSession(request: HostSessionContinuationRequest): Promise<HostSessionContinuationResponse>;
}

export interface HostSessionContinueInput {
  prompt: string;
  mode?: HostSessionContinueMode;
  replyText?: string;
  activeWithinSeconds?: number;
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
  if (modeRaw !== 'resume' && modeRaw !== 'fork') {
    throw Object.assign(new Error('mode must be "resume" or "fork"'), { statusCode: 400 });
  }
  if (raw.replyText !== undefined && typeof raw.replyText !== 'string') {
    throw Object.assign(new Error('replyText must be a string when provided'), { statusCode: 400 });
  }
  const activeWithinSeconds = raw.activeWithinSeconds === undefined
    ? DEFAULT_CONTINUE_ACTIVE_WITHIN_SECONDS
    : typeof raw.activeWithinSeconds === 'number' && Number.isFinite(raw.activeWithinSeconds) && raw.activeWithinSeconds >= 0
      ? raw.activeWithinSeconds
      : DEFAULT_CONTINUE_ACTIVE_WITHIN_SECONDS;

  const optStr = (value: unknown, maxLen: number): string | undefined => {
    if (typeof value !== 'string') return undefined;
    const trimmed = value.trim();
    return trimmed ? trimmed.slice(0, maxLen) : undefined;
  };

  return {
    prompt: raw.prompt,
    mode: modeRaw,
    replyText: raw.replyText,
    activeWithinSeconds,
    hostId: optStr(raw.hostId, 128),
    deviceId: optStr(raw.deviceId, 128),
    model: optStr(raw.model, 160),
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
  private readonly syncService: HostSessionSyncService;
  private readonly executor?: HostSessionContinuationExecutor;
  private readonly now: () => Date;

  constructor(options: HostSessionContinueServiceOptions) {
    this.syncService = options.syncService;
    this.executor = options.executor;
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
    await db.init(chatResource, threadResource, messageResource, sessionResource);

    const threads: any[] = await db.select().from(threadResource).execute();
    let matchedThread: any | undefined;
    let matchedThreadIri = '';
    for (const row of threads) {
      const candidateIri = typeof row?.id === 'string' && /^https?:\/\//u.test(row.id)
        ? row.id
        : db.resolveRowIri(threadResource, { id: row.id, parent: row.parent });
      if (matchesThreadParam(row, candidateIri, cleanThreadParam)) {
        matchedThread = row;
        matchedThreadIri = candidateIri;
        break;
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
    const nativeSessionId = typeof protocol.nativeSessionId === 'string' ? protocol.nativeSessionId : '';
    const hostId = input.hostId ?? (typeof protocol.hostId === 'string' ? protocol.hostId : '');
    const hostName = typeof protocol.hostName === 'string' ? protocol.hostName : hostId;
    const deviceId = input.deviceId ?? (typeof protocol.deviceId === 'string' ? protocol.deviceId : hostId);
    const executorId = typeof protocol.executorId === 'string' ? protocol.executorId : undefined;
    const cwd = typeof protocol.cwd === 'string' ? protocol.cwd : undefined;
    const sourcePath = typeof protocol.sourcePath === 'string' ? protocol.sourcePath : undefined;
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
    // against resuming a session that is actively being written elsewhere.
    if (mode === 'resume' && input.replyText === undefined && (currentStatus === 'active' || recentlyActive)) {
      return {
        statusCode: 409,
        payload: {
          error: 'session_busy',
          sessionStatus: 'active',
          suggestion: 'fork_or_wait',
          threadId: cleanThreadParam,
          threadIri: matchedThreadIri,
          nativeSessionId,
          targetDeviceId: deviceId,
        },
      };
    }

    // Build bounded, redacted Pod-context handoff from existing thread messages.
    const handoffContext = await this.buildHandoffContext(db, matchedThreadIri);
    const threadLocalId = extractLocalThreadId(
      String(matchedThread.id ?? ''),
      matchedThreadIri,
      deviceId,
      harnessId,
      nativeSessionId,
    );

    const sanitizedPrompt = sanitizeHostSessionText(input.prompt, HOST_SESSION_MAX_MESSAGE_CHARS).trim();
    if (!sanitizedPrompt) {
      return {
        statusCode: 400,
        payload: { error: 'prompt must contain non-empty text' },
      };
    }

    let finalReplyText: string | undefined;
    let nextModel: string | undefined = input.model;
    let newNativeSessionId: string | undefined = input.newNativeSessionId;

    if (input.replyText !== undefined) {
      finalReplyText = sanitizeHostSessionText(input.replyText, HOST_SESSION_MAX_MESSAGE_CHARS).trim();
    } else if (this.executor) {
      const execResult = await this.executor.continueSession({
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
        prompt: sanitizedPrompt,
        ...(handoffContext ? { handoffContext } : {}),
        ...(cwd ? { cwd } : {}),
        ...(sourcePath ? { sourcePath } : {}),
      });
      finalReplyText = sanitizeHostSessionText(execResult.replyText, HOST_SESSION_MAX_MESSAGE_CHARS).trim();
      if (execResult.model) nextModel = execResult.model;
      if (execResult.newNativeSessionId) newNativeSessionId = execResult.newNativeSessionId;
    } else {
      // No local executor wired for a remote/offline device: return structured pending handoff.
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

    const turnTime = this.now();
    const replyTime = new Date(turnTime.getTime() + 1);
    const keyPrefix = input.messageKeyPrefix ?? `cont:${turnTime.toISOString()}:${randomBytes(4).toString('hex')}`;
    const userKey = `${keyPrefix}:user`;
    const assistantKey = `${keyPrefix}:assistant`;
    const classification = workerClassificationMetadata(harnessId, harnessName);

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

    const assistantContent = finalReplyText || '(no output)';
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
    const preview = sanitizeHostSessionSingleLine(assistantContent, 240);
    const nextSessionStatus: HostSessionStatus = 'waiting_input';

    const nextProtocolMeta = {
      ...protocol,
      ...classification,
      messageCount: nextMessageCount,
      preview,
      sessionStatus: nextSessionStatus,
      updatedAt: replyTime.toISOString(),
      lastContinuedAt: replyTime.toISOString(),
      lastContinueMode: mode,
      ...(nextModel ? { model: nextModel } : {}),
      ...(newNativeSessionId && newNativeSessionId !== nativeSessionId ? { latestNativeSessionId: newNativeSessionId } : {}),
    };

    await db.updateByIri(threadResource, matchedThreadIri, {
      updatedAt: replyTime,
      metadata: withProtocolMetadata(threadMetadata, HOST_SESSION_PROTOCOL_NAMESPACE, nextProtocolMeta),
    });

    // Update matching Session record if present.
    const threadCreatedAt = toIsoDate(matchedThread.createdAt ?? protocol.createdAt, turnTime);
    const sessionLocalId = hostHarnessSessionLocalId(deviceId, harnessId, nativeSessionId);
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
      statusCode: 200,
      payload: {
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
      },
    };
  }

  private async buildHandoffContext(db: any, threadIri: string): Promise<string | undefined> {
    try {
      const allMessages: any[] = await db.select().from(messageResource).execute();
      const matching = allMessages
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
