import type { ServerResponse } from 'node:http';
import { parsePage, requirePageInfo, sanitizeMessageActivities } from '@undefineds.co/xpod-client';
import type { ApiServer, RouteHandler } from '../ApiServer';
import { isSolidAuth } from '../auth/AuthContext';
import type { NodeTokenAuthenticator } from '../auth/NodeTokenAuthenticator';
import type { AuthenticatedRequest } from '../middleware/AuthMiddleware';
import {
  DEFAULT_DEVICE_POLL_WAIT_SECONDS,
  MAX_DEVICE_POLL_WAIT_SECONDS,
  type HostSessionContinueBroker,
  type HostSessionContinueJobOutcome,
} from '../service/HostSessionContinueBroker';
import type { HostSessionContinueService } from '../service/HostSessionContinueService';
import type { HostSessionSyncContext, HostSessionSyncService } from '../service/HostSessionSyncService';
import type { HostSessionDataPlane, HostSessionSuperAgentService } from '../service/host-sessions';
import type { InMemoryDirectEndpointStore } from '../service/host-sessions/direct-endpoint';
import {
  InMemoryWebRtcSignalingStore,
  WEBRTC_MAX_FRAME_BYTES,
  validateSdpDescriptor,
} from '../service/host-sessions/webrtc-signaling';
import { sendPodAccessFailure } from './PodAccessFailureResponse';
import { readBoundedRequestBody } from './readBoundedRequestBody';

const MAX_SYNC_BODY_BYTES = 4 * 1024 * 1024;
const MAX_CONTINUE_BODY_BYTES = 512 * 1024;
const MAX_OUTCOME_CWD_CHARS = 1024;
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/gu;

function sanitizeOutcomeCwd(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const cleaned = raw.replace(CONTROL_CHAR_RE, '').trim();
  if (!cleaned) return undefined;
  return cleaned.slice(0, MAX_OUTCOME_CWD_CHARS);
}

export interface HostSessionSyncHandlerOptions {
  /** Legacy Pod-backed service (retained for backward compatibility). */
  service?: HostSessionSyncService;
  /** Orthogonal Zero-Pod data plane (preferred default for production). */
  dataPlane?: HostSessionDataPlane;
  /** Pod-backed SuperAgent promotion service for resumable host sessions. */
  superAgentService?: HostSessionSuperAgentService;
  continueService?: HostSessionContinueService;
  broker?: HostSessionContinueBroker;
  nodeAuth?: Pick<NodeTokenAuthenticator, 'canAuthenticate' | 'authenticate'>;
  ownedDeviceIds?: (webId: string) => Promise<string[]>;
  webrtcSignaling?: InMemoryWebRtcSignalingStore;
  directEndpoints?: InMemoryDirectEndpointStore;
}

function sendJson(response: ServerResponse, statusCode: number, payload: unknown, headers?: Record<string, string>): void {
  response.statusCode = statusCode;
  response.setHeader('Content-Type', 'application/json');
  if (headers) {
    for (const [key, value] of Object.entries(headers)) {
      response.setHeader(key, value);
    }
  }
  response.end(JSON.stringify(payload));
}

function sendHandlerError(response: ServerResponse, error: unknown): void {
  if (sendPodAccessFailure(response, error)) return;
  const statusCode = (error as { statusCode?: number; status?: number })?.statusCode
    ?? (error as { statusCode?: number; status?: number })?.status
    ?? 400;
  const message = error instanceof Error ? error.message : 'Host session request failed';
  sendJson(response, statusCode >= 400 && statusCode < 600 ? statusCode : 400, { error: message }, {
    'Cache-Control': 'no-store',
  });
}

function decodePathParam(raw: string | undefined): string {
  const value = raw ?? '';
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function parseDeviceId(raw: unknown): string {
  if (typeof raw !== 'string') {
    throw Object.assign(new Error('deviceId is required'), { statusCode: 400 });
  }
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 128) {
    throw Object.assign(new Error('deviceId must be a non-empty string up to 128 characters'), { statusCode: 400 });
  }
  return trimmed;
}

function parseWaitSeconds(raw: string | null): number {
  if (!raw || !raw.trim()) return DEFAULT_DEVICE_POLL_WAIT_SECONDS;
  const parsed = Number(raw.trim());
  if (!Number.isFinite(parsed) || parsed < 0) {
    throw Object.assign(new Error('wait must be a non-negative number of seconds'), { statusCode: 400 });
  }
  return Math.min(parsed, MAX_DEVICE_POLL_WAIT_SECONDS);
}

function parseJobOutcome(raw: unknown): HostSessionContinueJobOutcome {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw Object.assign(new Error('outcome must be a JSON object'), { statusCode: 400 });
  }
  const obj = raw as Record<string, unknown>;
  if (obj.ok === true) {
    if (obj.answer && typeof obj.answer === 'object' && !Array.isArray(obj.answer)) {
      const answer = validateSdpDescriptor(obj.answer, 'answer', WEBRTC_MAX_FRAME_BYTES);
      return { ok: true, answer };
    }
    if (Array.isArray(obj.messages)) {
      const messages = obj.messages
        .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === 'object' && !Array.isArray(item))
        .map((item) => {
          const role: 'user' | 'assistant' | 'system' = item.role === 'user' || item.role === 'assistant' || item.role === 'system'
            ? item.role
            : 'user';
          const activities = sanitizeMessageActivities(item.activities);
          return {
            key: typeof item.key === 'string' ? item.key : '',
            role,
            content: typeof item.content === 'string' ? item.content : '',
            createdAt: typeof item.createdAt === 'string' ? item.createdAt : new Date().toISOString(),
            ...(typeof item.senderName === 'string' && item.senderName.trim()
              ? { senderName: item.senderName.trim().slice(0, 160) }
              : {}),
            ...(activities ? { activities } : {}),
          };
        });
      return {
        ok: true,
        messages,
        nextCursor: typeof obj.nextCursor === 'string' ? obj.nextCursor : null,
        hasMore: Boolean(obj.hasMore),
        ...(obj.pageInfo !== undefined ? { pageInfo: requirePageInfo(obj.pageInfo) } : {}),
      };
    }
    if (typeof obj.replyText !== 'string') {
      throw Object.assign(new Error('outcome.replyText must be a string (or messages array) when ok=true'), { statusCode: 400 });
    }
    const sanitizedCwd = sanitizeOutcomeCwd(obj.cwd);
    return {
      ok: true,
      replyText: obj.replyText,
      ...(sanitizedCwd ? { cwd: sanitizedCwd } : {}),
      ...(typeof obj.newNativeSessionId === 'string' && obj.newNativeSessionId.trim()
        ? { newNativeSessionId: obj.newNativeSessionId.trim().slice(0, 256) }
        : {}),
      ...(typeof obj.model === 'string' && obj.model.trim()
        ? { model: obj.model.trim().slice(0, 160) }
        : {}),
      ...(obj.queued === true ? { queued: true } : {}),
      ...(typeof obj.queuedMessageId === 'string' && obj.queuedMessageId.trim()
        ? { queuedMessageId: obj.queuedMessageId.trim().slice(0, 256) }
        : {}),
    };
  }
  if (obj.ok === false) {
    if (obj.code === 'session_busy') {
      const rawCaps = obj.capabilities && typeof obj.capabilities === 'object' && !Array.isArray(obj.capabilities)
        ? obj.capabilities as Record<string, unknown>
        : undefined;
      const capabilities = rawCaps && typeof rawCaps.canTakeover === 'boolean' && typeof rawCaps.canFork === 'boolean'
        ? {
          canTakeover: rawCaps.canTakeover,
          canFork: rawCaps.canFork,
          ...(typeof rawCaps.canContinueWhileActive === 'boolean'
            ? { canContinueWhileActive: rawCaps.canContinueWhileActive }
            : {}),
          ...(typeof rawCaps.canQueueUntilIdle === 'boolean'
            ? { canQueueUntilIdle: rawCaps.canQueueUntilIdle }
            : {}),
        }
        : undefined;
      return {
        ok: false,
        code: 'session_busy',
        sessionStatus: 'active',
        suggestion: 'fork_or_wait',
        ...(capabilities ? { capabilities } : {}),
        ...(typeof obj.message === 'string' ? { message: obj.message } : {}),
      };
    }
    if (obj.code === 'execution_failed' || obj.code === 'invalid_request' || obj.code === 'create_unsupported' || obj.code === 'unsupported_pagination' || obj.code === 'cursor_invalid' || obj.code === 'history_unavailable' || obj.code === 'scan_limit_exceeded') {
      return {
        ok: false,
        code: obj.code,
        ...(typeof obj.message === 'string' ? { message: obj.message } : {}),
      };
    }
    throw Object.assign(new Error('outcome.code must be "session_busy", "invalid_request", "create_unsupported", or "execution_failed"'), { statusCode: 400 });
  }
  throw Object.assign(new Error('outcome.ok must be a boolean'), { statusCode: 400 });
}

type DualAuthPrincipal =
  | { kind: 'solid'; ownerWebId: string }
  | { kind: 'node'; nodeId: string };

export function registerHostSessionRoutes(server: ApiServer, options: HostSessionSyncHandlerOptions): void {
  const guarded = (
    handler: (
      request: AuthenticatedRequest,
      context: HostSessionSyncContext,
      params: Record<string, string>,
    ) => Promise<{ statusCode?: number; payload: unknown; headers?: Record<string, string> }>,
  ): RouteHandler =>
    async (request, response, params) => {
      if (request.auth?.type !== 'solid') {
        sendJson(response, 401, { error: 'Authentication required' });
        return;
      }
      const podHeader = request.headers['x-xpod-pod-url'];
      const podUrl = typeof podHeader === 'string' && podHeader.trim() ? podHeader.trim() : undefined;
      try {
        const result = await handler(request, { auth: request.auth, podUrl }, params ?? {});
        sendJson(response, result.statusCode ?? 200, result.payload, result.headers);
      } catch (error) {
        sendHandlerError(response, error);
      }
    };

  const resolveDeviceAuth = async (request: AuthenticatedRequest, deviceId: string): Promise<DualAuthPrincipal> => {
    let auth = request.auth;
    if (!auth && options.nodeAuth?.canAuthenticate(request)) {
      const result = await options.nodeAuth.authenticate(request);
      if (!result.success || !result.context) {
        throw Object.assign(new Error(result.error ?? 'Authentication failed'), { statusCode: 401 });
      }
      auth = result.context;
    }
    if (!auth) {
      throw Object.assign(new Error('Authentication required'), { statusCode: 401 });
    }
    if (auth.type === 'solid') {
      return { kind: 'solid', ownerWebId: auth.webId };
    }
    if (auth.type === 'node') {
      if (auth.nodeId !== deviceId) {
        throw Object.assign(new Error('Device credentials do not match deviceId'), { statusCode: 403 });
      }
      if (!options.ownedDeviceIds) {
        throw Object.assign(new Error('Device ownership resolver is not configured'), { statusCode: 403 });
      }
      return { kind: 'node', nodeId: auth.nodeId };
    }
    throw Object.assign(new Error('Authentication required'), { statusCode: 401 });
  };

  server.post('/api/host-sessions/sync', guarded(async (request, context) => {
    const buffers = await readBoundedRequestBody(
      request,
      MAX_SYNC_BODY_BYTES,
      'Host session sync payload exceeds maximum size',
    );
    const rawText = Buffer.concat(buffers).toString('utf8');
    let parsed: unknown;
    try {
      parsed = rawText ? JSON.parse(rawText) : undefined;
    } catch {
      throw new Error('Request body must be valid JSON');
    }
    if (options.dataPlane) {
      return { payload: await options.dataPlane.syncCatalog(context, parsed) };
    }
    if (!options.service) {
      throw Object.assign(new Error('Host session sync service is not configured'), { statusCode: 503 });
    }
    return { payload: await options.service.syncBatch(context, parsed) };
  }));

  server.get('/api/host-sessions', guarded(async (request, context) => {
    const url = new URL(request.url ?? '', 'http://localhost');
    const harness = url.searchParams.get('harness') ?? undefined;
    const host = url.searchParams.get('host') ?? undefined;
    const device = url.searchParams.get('device') ?? undefined;
    const rawLimit = url.searchParams.get('limit');
    const limit = rawLimit ? Number.parseInt(rawLimit, 10) : undefined;
    const mode = url.searchParams.get('page');
    const cursor = url.searchParams.get('cursor');
    if (url.searchParams.getAll('page').length > 1 || url.searchParams.getAll('cursor').length > 1 ||
        (mode !== null && mode !== 'latest' && mode !== 'before') ||
        (mode === null && cursor !== null) || (mode === 'latest' && cursor !== null) ||
        (mode === 'before' && !cursor) ||
        (mode !== null && rawLimit !== null && (!/^[1-9]\d*$/.test(rawLimit) || Number(rawLimit) > 200))) {
      throw Object.assign(new Error('invalid_pagination'), { statusCode: 400 });
    }
    if (options.dataPlane) {
      const page: { mode: 'latest' | 'before'; cursor?: string; limit?: number } | undefined = mode === 'latest' || mode === 'before'
        ? { mode, ...(cursor ? { cursor } : {}), limit }
        : undefined;
      const result = await options.dataPlane.listSessions(context, { harness, host, device, limit }, page);
      const broker = options.broker;
      const directEndpoints = options.directEndpoints;
      const ownerWebId = isSolidAuth(context.auth) ? context.auth.webId : undefined;
      const decorated = result.sessions.map((session) => {
        const directBaseUrl = directEndpoints?.getPublicBaseUrl(session.deviceId, ownerWebId);
        return {
          ...session,
          ...(broker ? { webrtcSupported: broker.isDeviceWebRtcSupported(session.deviceId) } : {}),
          ...(directBaseUrl ? { directBaseUrl } : {}),
        };
      });
      const sessions = options.superAgentService
        ? await options.superAgentService.enrichSessions(context, decorated)
        : decorated;
      return {
        payload: {
          ...result,
          sessions,
        },
      };
    }
    if (mode) throw Object.assign(new Error('unsupported_pagination'), { statusCode: 400 });
    if (!options.service) {
      throw Object.assign(new Error('Host session sync service is not configured'), { statusCode: 503 });
    }
    return { payload: await options.service.listSessions(context, { harness, host, device, limit }) };
  }));

  if (options.dataPlane) {
    const dataPlane = options.dataPlane;
    server.post('/api/host-sessions/start', guarded(async (request, context) => {
      const buffers = await readBoundedRequestBody(
        request,
        MAX_CONTINUE_BODY_BYTES,
        'Host session start payload exceeds maximum size',
      );
      const rawText = Buffer.concat(buffers).toString('utf8');
      let parsed: unknown;
      try {
        parsed = rawText ? JSON.parse(rawText) : undefined;
      } catch {
        throw Object.assign(new Error('Request body must be valid JSON'), { statusCode: 400 });
      }
      const deviceId = parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        && typeof (parsed as Record<string, unknown>).deviceId === 'string'
        ? ((parsed as Record<string, unknown>).deviceId as string).trim()
        : '';
      const hasOwnedDirectEndpoint = Boolean(
        deviceId
        && isSolidAuth(context.auth)
        && options.directEndpoints?.isOwnedBy(deviceId, context.auth.webId),
      );
      return {
        ...(await dataPlane.startSession(context, parsed, { hasOwnedDirectEndpoint })),
        headers: { 'Cache-Control': 'no-store' },
      };
    }));
    server.get('/api/host-sessions/:sessionKey/messages', guarded(async (request, context, params) => {
      const url = new URL(request.url ?? '', 'http://localhost');
      const search = url.searchParams;
      const afterCursor = search.get('after') ?? undefined;
      const pageMode = search.get('page') ?? undefined;
      const cursor = search.get('cursor') ?? undefined;
      if ((pageMode !== undefined || cursor !== undefined)
        && [ 'page', 'cursor', 'after', 'limit' ].some((key) => search.getAll(key).length > 1)) {
        throw Object.assign(new Error('invalid_request'), { statusCode: 400 });
      }
      const page = parsePage(pageMode, cursor, afterCursor);
      const rawLimit = search.get('limit');
      if (page && rawLimit !== null && (!/^[1-9][0-9]*$/u.test(rawLimit) || Number(rawLimit) > 200)) {
        throw Object.assign(new Error('invalid_request'), { statusCode: 400 });
      }
      const limit = rawLimit ? Number.parseInt(rawLimit, 10) : undefined;
      const sessionKey = decodePathParam(params.sessionKey);
      return {
        ...(await dataPlane.readMessages(context, sessionKey, { afterCursor, page, limit })),
        headers: { 'Cache-Control': 'no-store' },
      };
    }));
  }

  if (options.broker) {
    const broker = options.broker;

    server.get('/api/host-sessions/jobs/:jobId', guarded(async (_request, context, params) => {
      if (!isSolidAuth(context.auth)) {
        return {
          statusCode: 401,
          payload: { error: 'Authentication required' },
          headers: { 'Cache-Control': 'no-store' },
        };
      }
      const jobId = decodePathParam(params.jobId).trim();
      const job = jobId ? broker.getJobStatus(jobId, context.auth.webId) : undefined;
      if (!job) {
        return {
          statusCode: 404,
          payload: { error: 'job_not_found' },
          headers: { 'Cache-Control': 'no-store' },
        };
      }
      return {
        statusCode: 200,
        payload: { job },
        headers: { 'Cache-Control': 'no-store' },
      };
    }));

    server.get('/api/host-sessions/device/jobs/next', async (request, response) => {
      const abortController = new AbortController();
      const onAbort = () => abortController.abort();
      const onResponseClose = () => {
        if (!response.writableEnded) {
          abortController.abort();
        }
      };
      request.once('aborted', onAbort);
      response.once?.('close', onResponseClose);

      try {
        const url = new URL(request.url ?? '', 'http://localhost');
        const deviceId = parseDeviceId(url.searchParams.get('deviceId'));
        const waitSeconds = parseWaitSeconds(url.searchParams.get('wait'));
        const webrtcParam = url.searchParams.get('webrtc');
        const webrtcSupported = webrtcParam === '1' || webrtcParam === 'true'
          ? true
          : webrtcParam === '0' || webrtcParam === 'false'
            ? false
            : undefined;
        const principal = await resolveDeviceAuth(request, deviceId);

        const job = await broker.waitForNextJob({
          deviceId,
          waitMs: waitSeconds * 1000,
          signal: abortController.signal,
          ...(webrtcSupported !== undefined ? { webrtcSupported } : {}),
          ...(principal.kind === 'solid'
            ? { ownerWebId: principal.ownerWebId }
            : {
              authorizeOwner: async (ownerWebId: string) => {
                const owned = await options.ownedDeviceIds!(ownerWebId);
                return owned.includes(principal.nodeId);
              },
            }),
        });

        if (response.writableEnded || response.destroyed) {
          return;
        }
        sendJson(response, 200, { job }, { 'Cache-Control': 'no-store' });
      } catch (error) {
        if (!response.writableEnded && !response.destroyed) {
          sendHandlerError(response, error);
        }
      } finally {
        request.off?.('aborted', onAbort);
        response.off?.('close', onResponseClose);
      }
    });

    server.post('/api/host-sessions/device/jobs/:jobId/complete', async (request, response, params) => {
      try {
        const jobId = decodePathParam(params?.jobId).trim();
        if (!jobId) {
          throw Object.assign(new Error('jobId is required'), { statusCode: 400 });
        }
        const buffers = await readBoundedRequestBody(
          request,
          MAX_CONTINUE_BODY_BYTES,
          'Host session job completion payload exceeds maximum size',
        );
        const rawText = Buffer.concat(buffers).toString('utf8');
        let parsed: unknown;
        try {
          parsed = rawText ? JSON.parse(rawText) : undefined;
        } catch {
          throw Object.assign(new Error('Request body must be valid JSON'), { statusCode: 400 });
        }
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          throw Object.assign(new Error('Request body must be a JSON object'), { statusCode: 400 });
        }
        const body = parsed as Record<string, unknown>;
        const url = new URL(request.url ?? '', 'http://localhost');
        const deviceId = parseDeviceId(body.deviceId ?? url.searchParams.get('deviceId'));
        const claimToken = typeof body.claimToken === 'string' ? body.claimToken.trim() : '';
        if (!claimToken || claimToken.length > 256) {
          throw Object.assign(new Error('claimToken must be a non-empty string'), { statusCode: 400 });
        }
        const outcome = parseJobOutcome(body.outcome);
        const principal = await resolveDeviceAuth(request, deviceId);

        const job = await broker.completeJob({
          jobId,
          claimToken,
          deviceId,
          outcome,
          ...(principal.kind === 'solid'
            ? { ownerWebId: principal.ownerWebId }
            : {
              authorizeOwner: async (ownerWebId: string) => {
                const owned = await options.ownedDeviceIds!(ownerWebId);
                return owned.includes(principal.nodeId);
              },
            }),
        });

        if (
          options.webrtcSignaling
          && job.op === 'webrtc_offer'
          && job.status === 'completed'
          && outcome.ok
          && 'answer' in outcome
        ) {
          const signalId = typeof job.nativeSessionId === 'string' ? job.nativeSessionId : '';
          if (signalId) {
            try {
              options.webrtcSignaling.recordAnswer({
                signalId,
                ownerWebId: job.ownerWebId,
                deviceId,
                answer: outcome.answer,
              });
            } catch (error) {
              const code = (error as { code?: string })?.code;
              if (code === 'signal_not_found') {
                sendJson(response, 200, { job, signalExpired: true }, { 'Cache-Control': 'no-store' });
                return;
              }
              throw error;
            }
          }
        }

        sendJson(response, 200, { job }, { 'Cache-Control': 'no-store' });
      } catch (error) {
        sendHandlerError(response, error);
      }
    });

    if (options.webrtcSignaling) {
      const signaling = options.webrtcSignaling;

      server.post('/api/host-sessions/webrtc/sessions', guarded(async (request, context) => {
        if (!isSolidAuth(context.auth)) {
          throw Object.assign(new Error('Authentication required'), { statusCode: 401 });
        }
        const buffers = await readBoundedRequestBody(
          request,
          WEBRTC_MAX_FRAME_BYTES,
          'WebRTC signaling offer payload exceeds 32 KiB',
        );
        const rawText = Buffer.concat(buffers).toString('utf8');
        let parsed: unknown;
        try {
          parsed = rawText ? JSON.parse(rawText) : undefined;
        } catch {
          throw Object.assign(new Error('Request body must be valid JSON'), { statusCode: 400 });
        }
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          throw Object.assign(new Error('Request body must be a JSON object'), { statusCode: 400 });
        }
        const body = parsed as Record<string, unknown>;
        const deviceId = parseDeviceId(body.deviceId);
        if (options.ownedDeviceIds) {
          const owned = await options.ownedDeviceIds(context.auth.webId);
          if (!owned.includes(deviceId)) {
            throw Object.assign(new Error('Device does not belong to authenticated owner'), { statusCode: 403 });
          }
        }
        const session = signaling.createSession({
          ownerWebId: context.auth.webId,
          deviceId,
          offer: body.offer,
        });
        const job = broker.enqueueOpJob({
          op: 'webrtc_offer',
          ownerWebId: context.auth.webId,
          podUrl: context.podUrl ?? '',
          targetDeviceId: deviceId,
          activeWithinSeconds: 60,
          request: {
            signalId: session.signalId,
            deviceId,
            offer: session.offer as { type: 'offer'; sdp: string },
            threadId: session.signalId,
            threadIri: '',
            chatIri: '',
            harnessId: 'webrtc',
            harnessName: 'WebRTC',
            nativeSessionId: session.signalId,
            hostId: deviceId,
          },
        });
        return {
          statusCode: 201,
          payload: {
            signalId: session.signalId,
            deviceId: session.deviceId,
            status: session.status,
            expiresAt: session.expiresAt,
            jobId: job.jobId,
          },
          headers: { 'Cache-Control': 'no-store' },
        };
      }));

      server.get('/api/host-sessions/webrtc/sessions/:signalId', async (request, response, params) => {
        try {
          const signalId = decodePathParam(params?.signalId).trim();
          if (!signalId) {
            throw Object.assign(new Error('signalId is required'), { statusCode: 400 });
          }
          const url = new URL(request.url ?? '', 'http://localhost');
          let session;
          if (request.auth?.type === 'solid') {
            session = signaling.getSession(signalId, request.auth.webId);
          } else {
            const deviceId = parseDeviceId(url.searchParams.get('deviceId'));
            const principal = await resolveDeviceAuth(request, deviceId);
            if (principal.kind === 'solid') {
              session = signaling.getSession(signalId, principal.ownerWebId);
            } else {
              session = await signaling.getSessionForDevice(signalId, principal.nodeId, async (ownerWebId) => {
                const owned = await options.ownedDeviceIds!(ownerWebId);
                return owned.includes(principal.nodeId);
              });
            }
          }
          if (!session) {
            sendJson(response, 404, { error: 'signal_not_found' }, { 'Cache-Control': 'no-store' });
            return;
          }
          sendJson(response, 200, session, { 'Cache-Control': 'no-store' });
        } catch (error) {
          sendHandlerError(response, error);
        }
      });

      server.post('/api/host-sessions/webrtc/sessions/:signalId/candidates', async (request, response, params) => {
        try {
          const signalId = decodePathParam(params?.signalId).trim();
          if (!signalId) {
            throw Object.assign(new Error('signalId is required'), { statusCode: 400 });
          }
          const buffers = await readBoundedRequestBody(
            request,
            WEBRTC_MAX_FRAME_BYTES,
            'WebRTC ICE candidate payload exceeds 32 KiB',
          );
          const rawText = Buffer.concat(buffers).toString('utf8');
          let parsed: unknown;
          try {
            parsed = rawText ? JSON.parse(rawText) : undefined;
          } catch {
            throw Object.assign(new Error('Request body must be valid JSON'), { statusCode: 400 });
          }
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            throw Object.assign(new Error('Request body must be a JSON object'), { statusCode: 400 });
          }
          const body = parsed as Record<string, unknown>;
          const url = new URL(request.url ?? '', 'http://localhost');

          let result;
          if (request.auth?.type === 'solid') {
            const role: 'client' | 'host' = body.role === 'host' ? 'host' : 'client';
            result = await signaling.addCandidate({
              signalId,
              role,
              candidate: body.candidate,
              ownerWebId: request.auth.webId,
              ...(typeof body.deviceId === 'string' && body.deviceId.trim() ? { deviceId: body.deviceId.trim() } : {}),
            });
          } else {
            const deviceId = parseDeviceId(body.deviceId ?? url.searchParams.get('deviceId'));
            const principal = await resolveDeviceAuth(request, deviceId);
            if (principal.kind === 'solid') {
              const role: 'client' | 'host' = body.role === 'host' ? 'host' : 'client';
              result = await signaling.addCandidate({
                signalId,
                role,
                candidate: body.candidate,
                ownerWebId: principal.ownerWebId,
                deviceId,
              });
            } else {
              result = await signaling.addCandidate({
                signalId,
                role: 'host',
                candidate: body.candidate,
                deviceId: principal.nodeId,
                authorizeOwner: async (ownerWebId) => {
                  const owned = await options.ownedDeviceIds!(ownerWebId);
                  return owned.includes(principal.nodeId);
                },
              });
            }
          }
          sendJson(response, 200, { ok: true, ...result }, { 'Cache-Control': 'no-store' });
        } catch (error) {
          sendHandlerError(response, error);
        }
      });
    }
  }

  if (options.directEndpoints) {
    const directEndpoints = options.directEndpoints;

    server.post('/api/host-sessions/device/direct-endpoint', async (request, response) => {
      try {
        const buffers = await readBoundedRequestBody(
          request,
          16 * 1024,
          'Direct endpoint registration payload exceeds 16 KiB',
        );
        const rawText = Buffer.concat(buffers).toString('utf8');
        let parsed: unknown;
        try {
          parsed = rawText ? JSON.parse(rawText) : undefined;
        } catch {
          throw Object.assign(new Error('Request body must be valid JSON'), { statusCode: 400 });
        }
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          throw Object.assign(new Error('Request body must be a JSON object'), { statusCode: 400 });
        }
        const body = parsed as Record<string, unknown>;
        const deviceId = parseDeviceId(body.deviceId);
        const principal = await resolveDeviceAuth(request, deviceId);
        if (principal.kind === 'solid') {
          if (!options.ownedDeviceIds) {
            throw Object.assign(new Error('Device ownership resolver is not configured'), { statusCode: 403 });
          }
          const owned = await options.ownedDeviceIds(principal.ownerWebId);
          if (!owned.includes(deviceId)) {
            throw Object.assign(new Error('Device does not belong to authenticated owner'), { statusCode: 403 });
          }
        }
        const directBaseUrl = body.directBaseUrl === null
          ? null
          : typeof body.directBaseUrl === 'string'
            ? body.directBaseUrl
            : '';
        const directSecret = typeof body.directSecret === 'string' ? body.directSecret : undefined;
        const result = directEndpoints.register({
          deviceId,
          ...(principal.kind === 'solid' ? { ownerWebId: principal.ownerWebId } : {}),
          directBaseUrl,
          directSecret,
        });
        sendJson(response, 200, result, { 'Cache-Control': 'no-store' });
      } catch (error) {
        sendHandlerError(response, error);
      }
    });

    server.post('/api/host-sessions/direct/token', guarded(async (request, context) => {
      if (!isSolidAuth(context.auth)) {
        throw Object.assign(new Error('Authentication required'), { statusCode: 401 });
      }
      const buffers = await readBoundedRequestBody(
        request,
        8 * 1024,
        'Direct token request payload exceeds 8 KiB',
      );
      const rawText = Buffer.concat(buffers).toString('utf8');
      let parsed: unknown;
      try {
        parsed = rawText ? JSON.parse(rawText) : undefined;
      } catch {
        throw Object.assign(new Error('Request body must be valid JSON'), { statusCode: 400 });
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw Object.assign(new Error('Request body must be a JSON object'), { statusCode: 400 });
      }
      const body = parsed as Record<string, unknown>;
      const deviceId = parseDeviceId(body.deviceId);
      if (options.ownedDeviceIds) {
        const owned = await options.ownedDeviceIds(context.auth.webId);
        if (!owned.includes(deviceId)) {
          throw Object.assign(new Error('Device does not belong to authenticated owner'), { statusCode: 403 });
        }
      }
      const minted = directEndpoints.mintToken({ ownerWebId: context.auth.webId, deviceId });
      if (!minted) {
        throw Object.assign(new Error('No active direct HTTP endpoint for this device'), { statusCode: 404 });
      }
      return {
        statusCode: 200,
        payload: minted,
        headers: { 'Cache-Control': 'no-store' },
      };
    }));
  }

  if (options.superAgentService) {
    const superAgentService = options.superAgentService;
    server.get('/api/host-sessions/superagents', guarded(async (request, context) => {
      const url = new URL(request.url ?? '', 'http://localhost');
      const includeDemoted = url.searchParams.get('includeDemoted') === 'true'
        || url.searchParams.get('includeDemoted') === '1';
      const bindings = await superAgentService.listBindings(context, { includeDemoted });
      return { payload: { bindings } };
    }));

    server.post('/api/host-sessions/:sessionKey/promote', guarded(async (request, context, params) => {
      const buffers = await readBoundedRequestBody(
        request,
        MAX_CONTINUE_BODY_BYTES,
        'Host session promote payload exceeds maximum size',
      );
      const rawText = Buffer.concat(buffers).toString('utf8');
      let parsed: Record<string, unknown> = {};
      if (rawText.trim()) {
        let candidate: unknown;
        try {
          candidate = JSON.parse(rawText);
        } catch {
          throw Object.assign(new Error('Request body must be valid JSON'), { statusCode: 400 });
        }
        if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) {
          throw Object.assign(new Error('Request body must be a JSON object'), { statusCode: 400 });
        }
        parsed = candidate as Record<string, unknown>;
      }
      const sessionKey = decodePathParam(params.sessionKey);
      const mode = parsed.mode === 'resume' || parsed.mode === 'takeover' || parsed.mode === 'fork'
        ? parsed.mode
        : undefined;
      return superAgentService.promoteSession(context, sessionKey, {
        ...(typeof parsed.model === 'string' && parsed.model.trim() ? { model: parsed.model.trim() } : {}),
        ...(typeof parsed.waitMs === 'number' && Number.isFinite(parsed.waitMs) ? { waitMs: parsed.waitMs } : {}),
        ...(typeof parsed.align === 'boolean' ? { align: parsed.align } : {}),
        ...(mode ? { mode } : {}),
      });
    }));

    server.post('/api/host-sessions/:sessionKey/demote', guarded(async (_request, context, params) => {
      const sessionKey = decodePathParam(params.sessionKey);
      return superAgentService.demoteSession(context, sessionKey);
    }));
  }

  if (options.dataPlane || options.continueService) {
    const dataPlane = options.dataPlane;
    const continueService = options.continueService;
    server.post('/api/host-sessions/:threadId/continue', guarded(async (request, context, params) => {
      const buffers = await readBoundedRequestBody(
        request,
        MAX_CONTINUE_BODY_BYTES,
        'Host session continue payload exceeds maximum size',
      );
      const rawText = Buffer.concat(buffers).toString('utf8');
      let parsed: unknown;
      try {
        parsed = rawText ? JSON.parse(rawText) : undefined;
      } catch {
        throw new Error('Request body must be valid JSON');
      }
      const threadId = decodePathParam(params.threadId);
      if (dataPlane) {
        const result = await dataPlane.continueSession(context, threadId, parsed);
        if (result.statusCode === 404 && result.payload.error === 'session_not_found' && continueService) {
          return continueService.continueSession(context, threadId, parsed);
        }
        return result;
      }
      return continueService!.continueSession(context, threadId, parsed);
    }));
  }
}
