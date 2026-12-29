import type { IncomingMessage, ServerResponse } from 'node:http';
import type Redis from 'ioredis';
import type { ApiServer } from '../ApiServer';
import { DeviceNotificationTicketHandler, DeviceNotificationTicketStore } from './DeviceNotificationTicketHandler';
import { DeviceNotificationWebSocketServer } from '../../http/DeviceNotificationWebSocketServer';
import { DeviceNotificationHub } from '../../notifications/DeviceNotificationHub';
import { DeviceNotificationResourceListener } from '../../notifications/DeviceNotificationResourceListener';
import {
  INTERNAL_RESOURCE_CHANGE_ENDPOINT,
  PROCESS_RESOURCE_CHANGE_ORIGIN_ID,
  RESOURCE_CHANGE_ORIGIN_HEADER,
  ResourceChangeRedisSubscriber,
  isInternalResourceChangeAuthorized,
  parseResourceChangeEvent,
} from '../../notifications/ResourceChangeBridge';
import { ObservableResourceStore } from '../../storage/ObservableResourceStore';
import { XPOD_NOTIFICATIONS_PROTOCOL } from '../../notifications/device-notification-protocol';
import type { AuthenticatedRequest } from '../middleware/AuthMiddleware';

const MAX_INTERNAL_EVENT_BYTES = 16 * 1024;

export interface DeviceNotificationRuntimeOptions {
  origin: string;
  ticketEndpoint?: string;
  webSocketEndpoint?: string;
  ticketTtlMs?: number;
  redisUrl?: string;
  internalAuthSecret?: string;
  /** Per-process origin identifier used to skip duplicate self-delivery when CSS and API share a process. */
  originId?: string;
  createRedisClient?: (url: string) => Redis;
  authorizeTopic?: ConstructorParameters<typeof DeviceNotificationHub>[0]['authorizeTopic'];
}

export interface DeviceNotificationRuntimeHandle {
  hub: DeviceNotificationHub;
  ticketHandler: DeviceNotificationTicketHandler;
  webSocketServer: DeviceNotificationWebSocketServer;
  resourceListener: DeviceNotificationResourceListener;
  descriptor: {
    protocol: typeof XPOD_NOTIFICATIONS_PROTOCOL;
    ticketEndpoint: string;
    webSocketEndpoint: string;
  };
  stop(): Promise<void>;
}

export function registerDeviceNotificationRuntime(
  server: ApiServer,
  options: DeviceNotificationRuntimeOptions,
): DeviceNotificationRuntimeHandle {
  const ticketEndpoint = options.ticketEndpoint ?? '/v1/notifications/tickets';
  const webSocketEndpoint = options.webSocketEndpoint ?? '/v1/notifications/ws';
  const descriptor: DeviceNotificationRuntimeHandle['descriptor'] = {
    protocol: XPOD_NOTIFICATIONS_PROTOCOL,
    ticketEndpoint,
    webSocketEndpoint,
  };
  const hub = new DeviceNotificationHub({
    origin: options.origin,
    authorizeTopic: options.authorizeTopic,
  });
  const ticketStore = new DeviceNotificationTicketStore();
  const ticketHandler = new DeviceNotificationTicketHandler({
    origin: options.origin,
    webSocketEndpoint,
    ticketTtlMs: options.ticketTtlMs,
    ticketStore,
  });
  const webSocketServer = new DeviceNotificationWebSocketServer({
    hub,
    ticketStore,
    path: webSocketEndpoint,
  });
  const resourceListener = new DeviceNotificationResourceListener({
    origin: options.origin,
    hub,
  });
  const originId = options.originId ?? PROCESS_RESOURCE_CHANGE_ORIGIN_ID;
  const redisSubscriber = options.redisUrl
    ? new ResourceChangeRedisSubscriber({
      redisUrl: options.redisUrl,
      originId,
      onEvent: (event) => resourceListener.onResourceChanged(event),
      createRedisClient: options.createRedisClient,
    })
    : undefined;

  server.addResponseHeaders({
    'X-Xpod-Notifications': JSON.stringify(descriptor),
  });
  server.post(ticketEndpoint, async (request, response) => {
    await ticketHandler.handle(request as AuthenticatedRequest, response);
  });
  server.post(INTERNAL_RESOURCE_CHANGE_ENDPOINT, async (request, response) => {
    if (!isInternalResourceChangeAuthorized(request, options.internalAuthSecret)) {
      sendJson(response, 403, { error: 'Forbidden' });
      return;
    }
    if (request.headers[RESOURCE_CHANGE_ORIGIN_HEADER] === originId) {
      response.writeHead(204);
      response.end();
      return;
    }
    let body: unknown;
    try {
      body = await readBoundedJson(request, MAX_INTERNAL_EVENT_BYTES);
    } catch {
      sendJson(response, 400, { error: 'Invalid resource change payload' });
      return;
    }
    const event = parseResourceChangeEvent(body);
    if (!event) {
      sendJson(response, 400, { error: 'Invalid resource change event' });
      return;
    }
    await resourceListener.onResourceChanged(event);
    response.writeHead(204);
    response.end();
  }, { public: true });
  server.get('/.well-known/xpod-notifications', async (_request, response) => {
    sendJson(response, 200, descriptor);
  }, { public: true });
  server.addUpgradeHandler((request, socket, head) => {
    webSocketServer.handleUpgrade(request, socket, head);
  });
  ObservableResourceStore.addGlobalListener(resourceListener);
  if (redisSubscriber) {
    void redisSubscriber.start();
  }
  const stop = async (): Promise<void> => {
    ticketStore.clear();
    ObservableResourceStore.removeGlobalListener(resourceListener);
    await Promise.allSettled([
      redisSubscriber?.stop(),
      webSocketServer.stop(),
    ]);
  };
  server.addShutdownHandler(stop);

  return {
    hub,
    ticketHandler,
    webSocketServer,
    resourceListener,
    descriptor,
    stop,
  };
}

async function readBoundedJson(request: IncomingMessage, maxBytes: number): Promise<unknown> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    bytes += buffer.length;
    if (bytes > maxBytes) {
      throw new Error('Payload too large');
    }
    chunks.push(buffer);
  }
  if (bytes === 0) return {};
  return JSON.parse(Buffer.concat(chunks, bytes).toString('utf8'));
}

function sendJson(response: ServerResponse, status: number, body: unknown): void {
  const encoded = JSON.stringify(body);
  response.writeHead(status, {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(encoded),
  });
  response.end(encoded);
}
