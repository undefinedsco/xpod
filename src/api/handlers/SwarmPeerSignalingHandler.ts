import type { ServerResponse } from 'node:http';
import type { ApiServer } from '../ApiServer';
import { getAccountId, getWebId } from '../auth/AuthContext';
import type { StoreContext } from '../chatkit/store';
import { readBoundedJsonBody } from '../http/readBoundedJsonBody';
import type { AuthenticatedRequest } from '../middleware/AuthMiddleware';
import {
  DEFAULT_MAX_SIGNAL_PAYLOAD_BYTES,
  SwarmPeerSignalingError,
  type SwarmPeerSignalType,
  type SwarmPeerSignalingService,
} from '../runs/SwarmPeerSignalingService';

export const SWARM_PEER_CAPABILITY_HEADER = 'x-peer-capability';
const JOIN_BODY_LIMIT_BYTES = 4 * 1024;
const LEAVE_BODY_LIMIT_BYTES = 2 * 1024;
const SIGNAL_ENVELOPE_OVERHEAD_BYTES = 4 * 1024;
const SSE_KEEPALIVE_INTERVAL_MS = 15_000;

export interface SwarmPeerSignalingHandlerOptions {
  service: SwarmPeerSignalingService;
  maxPayloadBytes?: number;
}

/**
 * Pure signaling-only HTTP & SSE routes for direct User↔Worker and Swarm P2P collaboration.
 *
 * - `POST   /v1/runs/:runId/p2p/sessions`
 * - `POST   /v1/runs/:runId/p2p/sessions/:sessionId/signals`
 * - `GET    /v1/runs/:runId/p2p/sessions/:sessionId/signals` (JSON drain or `Accept: text/event-stream`)
 * - `DELETE /v1/runs/:runId/p2p/sessions/:sessionId`
 *
 * NEVER relays data-plane bytes and NEVER writes to Pod RDF.
 */
export function registerSwarmPeerSignalingRoutes(
  server: ApiServer,
  options: SwarmPeerSignalingHandlerOptions,
): void {
  const { service } = options;
  const maxPayloadBytes = options.maxPayloadBytes ?? DEFAULT_MAX_SIGNAL_PAYLOAD_BYTES;

  server.post('/v1/runs/:runId/p2p/sessions', async (request, response, params) => {
    response.setHeader('Cache-Control', 'no-store');
    const body = await readBoundedJsonBody(request, { limitBytes: JOIN_BODY_LIMIT_BYTES });
    if (!body.ok) {
      sendJson(response, body.status, { error: body.error });
      return;
    }
    if (!isRecord(body.value)) {
      sendJson(response, 400, { error: 'Request body must be a JSON object' });
      return;
    }

    try {
      const runId = decodeURIComponent(params.runId);
      const result = await service.joinSession({
        runId,
        peerId: body.value.peerId as string,
        ...(typeof body.value.sessionId === 'string' ? { sessionId: body.value.sessionId } : {}),
        ...(body.value.createNew === true ? { createNew: true } : {}),
        ...(typeof body.value.fingerprint === 'string' ? { fingerprint: body.value.fingerprint } : {}),
        ...(typeof body.value.publicKey === 'string' ? { publicKey: body.value.publicKey } : {}),
        auth: request.auth,
        context: buildStoreContext(request),
      });
      sendJson(response, 201, result);
    } catch (error) {
      sendSignalingError(response, error);
    }
  });

  server.post('/v1/runs/:runId/p2p/sessions/:sessionId/signals', async (request, response, params) => {
    response.setHeader('Cache-Control', 'no-store');
    const body = await readBoundedJsonBody(request, {
      limitBytes: maxPayloadBytes + SIGNAL_ENVELOPE_OVERHEAD_BYTES,
    });
    if (!body.ok) {
      sendJson(response, body.status, { error: body.error });
      return;
    }
    if (!isRecord(body.value)) {
      sendJson(response, 400, { error: 'Request body must be a JSON object' });
      return;
    }

    try {
      const runId = decodeURIComponent(params.runId);
      const sessionId = decodeURIComponent(params.sessionId);
      const peerCapability = readCapabilityHeader(request)
        ?? (typeof body.value.peerCapability === 'string' ? body.value.peerCapability : undefined);

      const frame = service.sendSignal({
        runId,
        sessionId,
        fromPeerId: body.value.fromPeerId as string,
        toPeerId: body.value.toPeerId as string,
        type: body.value.type as SwarmPeerSignalType,
        payload: body.value.payload,
        auth: request.auth,
        peerCapability,
      });
      sendJson(response, 202, { frame });
    } catch (error) {
      sendSignalingError(response, error);
    }
  });

  server.get('/v1/runs/:runId/p2p/sessions/:sessionId/signals', async (request, response, params) => {
    response.setHeader('Cache-Control', 'no-store');
    const url = new URL(request.url ?? '', `http://${request.headers.host ?? 'localhost'}`);
    const peerId = url.searchParams.get('peerId') ?? '';
    const afterParam = url.searchParams.get('after');
    const after = afterParam !== null ? Number.parseInt(afterParam, 10) : 0;
    const peerCapability = readCapabilityHeader(request);
    const runId = decodeURIComponent(params.runId);
    const sessionId = decodeURIComponent(params.sessionId);

    const accept = String(request.headers.accept ?? '');
    if (accept.includes('text/event-stream')) {
      try {
        const subscription = service.subscribeSignals(
          {
            runId,
            sessionId,
            peerId,
            after: Number.isFinite(after) && after >= 0 ? after : 0,
            auth: request.auth,
            peerCapability,
          },
          (frame) => {
            if (!response.writableEnded) {
              writeSseEvent(response, 'signal', frame, frame.seq);
            }
          },
          () => {
            if (!response.writableEnded) {
              writeSseEvent(response, 'close', { sessionId, runId });
              response.end();
            }
          },
        );

        response.statusCode = 200;
        response.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
        response.setHeader('Connection', 'keep-alive');
        response.setHeader('X-Accel-Buffering', 'no');
        response.flushHeaders?.();

        for (const frame of subscription.initialSignals) {
          writeSseEvent(response, 'signal', frame, frame.seq);
        }

        const keepAlive = setInterval(() => {
          if (!response.writableEnded) {
            response.write(': keepalive\n\n');
          }
        }, SSE_KEEPALIVE_INTERVAL_MS);
        keepAlive.unref?.();

        const cleanup = (): void => {
          clearInterval(keepAlive);
          subscription.unsubscribe();
        };
        request.once('close', cleanup);
        response.once('close', cleanup);
      } catch (error) {
        sendSignalingError(response, error);
      }
      return;
    }

    try {
      const result = service.drainSignals({
        runId,
        sessionId,
        peerId,
        after: Number.isFinite(after) && after >= 0 ? after : 0,
        auth: request.auth,
        peerCapability,
      });
      sendJson(response, 200, result);
    } catch (error) {
      sendSignalingError(response, error);
    }
  });

  server.delete('/v1/runs/:runId/p2p/sessions/:sessionId', async (request, response, params) => {
    response.setHeader('Cache-Control', 'no-store');
    const url = new URL(request.url ?? '', `http://${request.headers.host ?? 'localhost'}`);
    const body = await readBoundedJsonBody(request, { limitBytes: LEAVE_BODY_LIMIT_BYTES });
    if (!body.ok) {
      sendJson(response, body.status, { error: body.error });
      return;
    }
    const bodyRecord = isRecord(body.value) ? body.value : {};
    const peerId = typeof bodyRecord.peerId === 'string'
      ? bodyRecord.peerId
      : (url.searchParams.get('peerId') ?? '');
    const peerCapability = readCapabilityHeader(request)
      ?? (typeof bodyRecord.peerCapability === 'string' ? bodyRecord.peerCapability : undefined);

    try {
      const result = service.leaveSession({
        runId: decodeURIComponent(params.runId),
        sessionId: decodeURIComponent(params.sessionId),
        peerId,
        auth: request.auth,
        peerCapability,
      });
      sendJson(response, 200, result);
    } catch (error) {
      sendSignalingError(response, error);
    }
  });
}

function buildStoreContext(request: AuthenticatedRequest): StoreContext {
  const auth = request.auth;
  const userId = auth ? getWebId(auth) ?? getAccountId(auth) ?? 'anonymous' : 'anonymous';
  return { userId, auth };
}

function readCapabilityHeader(request: AuthenticatedRequest): string | undefined {
  const raw = request.headers[SWARM_PEER_CAPABILITY_HEADER];
  const value = Array.isArray(raw) ? raw[0] : raw;
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}

function writeSseEvent(response: ServerResponse, event: string, data: unknown, id?: number): void {
  if (id !== undefined) {
    response.write(`id: ${id}\n`);
  }
  response.write(`event: ${event}\n`);
  response.write(`data: ${JSON.stringify(data)}\n\n`);
}

function sendSignalingError(response: ServerResponse, error: unknown): void {
  if (error instanceof SwarmPeerSignalingError) {
    sendJson(response, error.status, { error: error.message, code: error.code });
    return;
  }
  sendJson(response, 500, {
    error: error instanceof Error ? error.message : 'Internal signaling error',
    code: 'INTERNAL_ERROR',
  });
}

function sendJson(response: ServerResponse, status: number, data: unknown): void {
  response.statusCode = status;
  response.setHeader('Content-Type', 'application/json');
  response.end(JSON.stringify(data));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}
