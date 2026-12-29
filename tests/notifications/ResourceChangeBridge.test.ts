import { EventEmitter } from 'node:events';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  INTERNAL_RESOURCE_CHANGE_ENDPOINT,
  INTERNAL_RESOURCE_CHANGE_HEADER,
  RESOURCE_CHANGES_REDIS_CHANNEL,
  ResourceChangeBridgeListener,
  ResourceChangeRedisSubscriber,
  isInternalResourceChangeAuthorized,
  parseResourceChangeEvent,
} from '../../src/notifications/ResourceChangeBridge';
import { ApiServer } from '../../src/api/ApiServer';
import { registerDeviceNotificationRuntime } from '../../src/api/handlers/DeviceNotificationRuntime';
import type { ResourceChangeEvent } from '../../src/storage/ObservableResourceStore';

function createFakeRedis() {
  const emitter = new EventEmitter();
  const published: Array<{ channel: string; message: string }> = [];
  const subscribed: string[] = [];
  const unsubscribed: string[] = [];
  let status = 'wait';
  const client = Object.assign(emitter, {
    get status() { return status; },
    connect: vi.fn(async () => { status = 'ready'; }),
    publish: vi.fn(async (channel: string, message: string) => {
      published.push({ channel, message });
      return 1;
    }),
    subscribe: vi.fn(async (channel: string) => {
      subscribed.push(channel);
      return 1;
    }),
    unsubscribe: vi.fn(async (channel: string) => {
      unsubscribed.push(channel);
      return 1;
    }),
    quit: vi.fn(async () => { status = 'end'; return 'OK'; }),
    disconnect: vi.fn(() => { status = 'end'; }),
  });
  return { client: client as any, published, subscribed, unsubscribed, emitter };
}

const sampleEvent: ResourceChangeEvent = {
  path: 'https://pod.example/alice/.data/task/index.ttl',
  action: 'update',
  isContainer: false,
  timestamp: 1_767_000_000_000,
};

describe('ResourceChangeBridge', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  it('validates ResourceChangeEvent payloads strictly', () => {
    expect(parseResourceChangeEvent(sampleEvent)).toEqual(sampleEvent);
    expect(parseResourceChangeEvent(null)).toBeUndefined();
    expect(parseResourceChangeEvent([])).toBeUndefined();
    expect(parseResourceChangeEvent({ ...sampleEvent, path: '' })).toBeUndefined();
    expect(parseResourceChangeEvent({ ...sampleEvent, action: 'unknown' })).toBeUndefined();
    expect(parseResourceChangeEvent({ ...sampleEvent, isContainer: 'false' })).toBeUndefined();
    expect(parseResourceChangeEvent({ ...sampleEvent, timestamp: Number.NaN })).toBeUndefined();
  });

  it('authorizes internal resource change requests via shared secret or loopback fallback', () => {
    const req = (remoteAddress: string | undefined, header?: string) => ({
      headers: header ? { [INTERNAL_RESOURCE_CHANGE_HEADER]: header } : {},
      socket: { remoteAddress },
    }) as unknown as http.IncomingMessage;

    expect(isInternalResourceChangeAuthorized(req('10.0.0.2', 'secret-1'), 'secret-1')).toBe(true);
    expect(isInternalResourceChangeAuthorized(req('127.0.0.1', 'wrong'), 'secret-1')).toBe(false);
    expect(isInternalResourceChangeAuthorized(req('127.0.0.1'), 'secret-1')).toBe(false);

    expect(isInternalResourceChangeAuthorized(req('127.0.0.1'))).toBe(true);
    expect(isInternalResourceChangeAuthorized(req('::1'))).toBe(true);
    expect(isInternalResourceChangeAuthorized(req(undefined))).toBe(true);
    expect(isInternalResourceChangeAuthorized(req('10.0.0.2'))).toBe(false);
  });

  it('publishes and receives events through Redis pub/sub and closes cleanly', async () => {
    const pubRedis = createFakeRedis();
    const subRedis = createFakeRedis();
    const received: ResourceChangeEvent[] = [];

    const publisher = new ResourceChangeBridgeListener({
      redisUrl: 'redis://127.0.0.1:6379',
      originId: 'css-proc-1',
      createRedisClient: () => pubRedis.client,
    });
    const subscriber = new ResourceChangeRedisSubscriber({
      redisUrl: 'redis://127.0.0.1:6379',
      originId: 'api-proc-2',
      createRedisClient: () => subRedis.client,
      onEvent: (event) => { received.push(event); },
    });

    await subscriber.start();
    await publisher.onResourceChanged(sampleEvent);

    expect(subRedis.subscribed).toEqual([RESOURCE_CHANGES_REDIS_CHANNEL]);
    expect(pubRedis.published).toHaveLength(1);
    expect(pubRedis.published[0].channel).toBe(RESOURCE_CHANGES_REDIS_CHANNEL);
    expect(JSON.parse(pubRedis.published[0].message)).toEqual({ ...sampleEvent, originId: 'css-proc-1' });

    // Wrong channel, malformed JSON, and same-origin self-echoes are ignored.
    subRedis.emitter.emit('message', 'other-channel', JSON.stringify(sampleEvent));
    subRedis.emitter.emit('message', RESOURCE_CHANGES_REDIS_CHANNEL, 'not-json');
    subRedis.emitter.emit('message', RESOURCE_CHANGES_REDIS_CHANNEL, JSON.stringify({ ...sampleEvent, originId: 'api-proc-2' }));
    subRedis.emitter.emit('message', RESOURCE_CHANGES_REDIS_CHANNEL, pubRedis.published[0].message);
    await Promise.resolve();
    expect(received).toEqual([sampleEvent]);

    await publisher.finalize();
    await subscriber.stop();
    expect(pubRedis.client.quit).toHaveBeenCalledTimes(1);
    expect(subRedis.unsubscribed).toEqual([RESOURCE_CHANGES_REDIS_CHANNEL]);
    expect(subRedis.client.quit).toHaveBeenCalledTimes(1);
  });

  it('swallows Redis publish errors without breaking CSS writes', async () => {
    const redis = createFakeRedis();
    redis.client.publish.mockRejectedValueOnce(new Error('redis down'));
    const publisher = new ResourceChangeBridgeListener({
      redisUrl: 'redis://127.0.0.1:6379',
      createRedisClient: () => redis.client,
    });
    await expect(publisher.onResourceChanged(sampleEvent)).resolves.toBeUndefined();
    await publisher.finalize();
  });

  it('forwards local loopback POST events into DeviceNotificationRuntime hub and rejects unauthorized/bad payloads', async () => {
    const server = new ApiServer({
      port: 0,
      host: '127.0.0.1',
      corsOrigins: ['*'],
      authMiddleware: {
        authenticate: async () => undefined,
        canAccess: () => true,
      } as any,
    });
    const secret = 'loopback-secret-123';
    const origin = 'https://pod.example';
    const runtime = registerDeviceNotificationRuntime(server, {
      origin,
      internalAuthSecret: secret,
      originId: 'api-proc-1',
    });
    await server.start();
    cleanups.push(async () => {
      await runtime.stop();
      await server.stop();
    });

    const port = (server as unknown as { server: http.Server }).server.address() as AddressInfo;
    const delivered: unknown[] = [];
    const { connectionId } = runtime.hub.openConnection({
      identity: { webId: 'https://pod.example/alice/profile/card#me', localPart: 'alice' },
      deviceSessionId: 'runner:dev-1',
      send: (frame) => {
        delivered.push(frame);
        return true;
      },
    });
    await runtime.hub.registerTopics(connectionId, 'req-1', ['https://pod.example/alice/.data/task/']);

    // Unauthorized request is rejected.
    const denied = await fetch(`http://127.0.0.1:${port.port}${INTERNAL_RESOURCE_CHANGE_ENDPOINT}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        [INTERNAL_RESOURCE_CHANGE_HEADER]: 'wrong-secret',
      },
      body: JSON.stringify(sampleEvent),
    });
    expect(denied.status).toBe(403);

    // Invalid event body is rejected.
    const bad = await fetch(`http://127.0.0.1:${port.port}${INTERNAL_RESOURCE_CHANGE_ENDPOINT}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        [INTERNAL_RESOURCE_CHANGE_HEADER]: secret,
      },
      body: JSON.stringify({ path: '', action: 'nope' }),
    });
    expect(bad.status).toBe(400);

    // Same-process loopback echo is suppressed so in-process globalListeners do not double-publish.
    const selfPublisher = new ResourceChangeBridgeListener({
      redisUrl: '',
      apiPort: port.port,
      internalAuthSecret: secret,
      originId: 'api-proc-1',
    });
    await selfPublisher.onResourceChanged(sampleEvent);
    expect(delivered.filter((frame: any) => frame.type === 'event')).toHaveLength(0);

    // Cross-process loopback publisher forward reaches the subscribed DeviceNotificationHub connection once.
    const publisher = new ResourceChangeBridgeListener({
      redisUrl: '',
      apiPort: port.port,
      internalAuthSecret: secret,
      originId: 'css-proc-2',
    });
    await publisher.onResourceChanged(sampleEvent);

    const events = delivered.filter((frame: any) => frame.type === 'event') as Array<Record<string, unknown>>;
    expect(events).toHaveLength(1);
    expect(events[0].topic).toBe('https://pod.example/alice/.data/task/');
    expect(events[0].object).toBe(sampleEvent.path);
    expect(events[0].operation).toBe('update');
  });
});
