import type { ServerResponse } from 'node:http';
import type { ApiServer, RouteHandler } from '../ApiServer';
import type { AuthenticatedRequest } from '../middleware/AuthMiddleware';
import type { HostSessionContinueService } from '../service/HostSessionContinueService';
import type { HostSessionSyncContext, HostSessionSyncService } from '../service/HostSessionSyncService';
import { sendPodAccessFailure } from './PodAccessFailureResponse';
import { readBoundedRequestBody } from './readBoundedRequestBody';

const MAX_SYNC_BODY_BYTES = 4 * 1024 * 1024;
const MAX_CONTINUE_BODY_BYTES = 512 * 1024;

export interface HostSessionSyncHandlerOptions {
  service: HostSessionSyncService;
  continueService?: HostSessionContinueService;
}

function sendJson(response: ServerResponse, statusCode: number, payload: unknown): void {
  response.statusCode = statusCode;
  response.setHeader('Content-Type', 'application/json');
  response.end(JSON.stringify(payload));
}

export function registerHostSessionRoutes(server: ApiServer, options: HostSessionSyncHandlerOptions): void {
  const guarded = (
    handler: (
      request: AuthenticatedRequest,
      context: HostSessionSyncContext,
      params: Record<string, string>,
    ) => Promise<{ statusCode?: number; payload: unknown }>,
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
        sendJson(response, result.statusCode ?? 200, result.payload);
      } catch (error) {
        if (sendPodAccessFailure(response, error)) return;
        const statusCode = (error as { statusCode?: number; status?: number })?.statusCode
          ?? (error as { statusCode?: number; status?: number })?.status
          ?? 400;
        const message = error instanceof Error ? error.message : 'Host session request failed';
        sendJson(response, statusCode >= 400 && statusCode < 600 ? statusCode : 400, { error: message });
      }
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
    return { payload: await options.service.syncBatch(context, parsed) };
  }));

  server.get('/api/host-sessions', guarded(async (request, context) => {
    const url = new URL(request.url ?? '', 'http://localhost');
    const harness = url.searchParams.get('harness') ?? undefined;
    const host = url.searchParams.get('host') ?? undefined;
    const device = url.searchParams.get('device') ?? undefined;
    const rawLimit = url.searchParams.get('limit');
    const limit = rawLimit ? Number.parseInt(rawLimit, 10) : undefined;
    return { payload: await options.service.listSessions(context, { harness, host, device, limit }) };
  }));

  if (options.continueService) {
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
      const rawThreadId = params.threadId ?? '';
      let threadId = rawThreadId;
      try {
        threadId = decodeURIComponent(rawThreadId);
      } catch {
        // Keep raw param if percent-decoding fails.
      }
      return continueService.continueSession(context, threadId, parsed);
    }));
  }
}
