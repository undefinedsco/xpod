import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import {
  DeviceNotificationClient,
  type NotificationWebSocketLike,
} from '../../src/notifications/DeviceNotificationClient';
import { XPOD_NOTIFICATIONS_PROTOCOL } from '../../src/notifications/device-notification-protocol';

class FakeSocket extends EventEmitter implements NotificationWebSocketLike {
  public readyState: number = WebSocket.CONNECTING;
  public readonly sent: Array<Record<string, unknown>> = [];
  public closedWith?: { code?: number; reason?: string };

  public send(data: string): void {
    this.sent.push(JSON.parse(data));
  }

  public close(code?: number, reason?: string): void {
    this.closedWith = { code, reason };
    this.readyState = WebSocket.CLOSED;
    this.emit('close');
  }

  public terminate(): void {
    this.readyState = WebSocket.CLOSED;
    this.emit('close');
  }

  public open(): void {
    this.readyState = WebSocket.OPEN;
    this.emit('open');
  }

  public receive(frame: Record<string, unknown>): void {
    this.emit('message', JSON.stringify(frame));
  }
}

describe('DeviceNotificationClient', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('connects via ticket, registers topics, acks events, updates dynamic topics, and reconnects with resumeFrom', async () => {
    vi.useFakeTimers();
    const sockets: FakeSocket[] = [];
    const createdUrls: Array<{ url: string; protocols: string[] }> = [];
    const wakeups: string[] = [];
    const logs: string[] = [];
    const dynamicTopics = ['https://pod.example/alice/.data/task/'];
    let ticketCount = 0;

    const client = new DeviceNotificationClient({
      origin: 'https://pod.example',
      deviceSessionId: 'runner:dev-1',
      topics: () => dynamicTopics,
      fetch: async () => (async () => new Response(JSON.stringify({
        protocol: XPOD_NOTIFICATIONS_PROTOCOL,
        ticket: `secret-ticket-${++ticketCount}`,
        webSocketEndpoint: '/v1/notifications/ws',
        expiresInMs: 60_000,
      }), { status: 201, headers: { 'Content-Type': 'application/json' } })) as unknown as typeof fetch,
      createWebSocket: (url, protocols) => {
        createdUrls.push({ url, protocols });
        const socket = new FakeSocket();
        sockets.push(socket);
        return socket;
      },
      logger: {
        debug: (message) => { logs.push(message); },
        warn: (message) => { logs.push(message); },
      },
      onEvent: (reason) => { wakeups.push(reason); },
      initialBackoffMs: 1_000,
      maxBackoffMs: 4_000,
    });

    client.start();
    await vi.runAllTimersAsync();
    expect(sockets).toHaveLength(1);
    expect(createdUrls[0].url).toBe('wss://pod.example/v1/notifications/ws');
    expect(createdUrls[0].protocols).toEqual([XPOD_NOTIFICATIONS_PROTOCOL, 'secret-ticket-1']);

    sockets[0].open();
    expect(sockets[0].sent[0]).toEqual({ type: 'hello', protocol: XPOD_NOTIFICATIONS_PROTOCOL });
    expect(sockets[0].sent[1]).toMatchObject({
      type: 'register',
      topics: ['https://pod.example/alice/.data/task/'],
    });
    expect(wakeups).toEqual(['open']);

    sockets[0].receive({ type: 'ready', connectionId: 'c1', sequence: 4 });
    sockets[0].receive({
      type: 'event',
      sequence: 7,
      eventId: 'urn:uuid:1',
      topic: 'https://pod.example/alice/.data/task/',
      operation: 'create',
      emittedAt: '2026-12-29T15:00:00.000Z',
    });
    expect(sockets[0].sent[2]).toEqual({ type: 'ack', sequence: 7 });
    expect(wakeups).toEqual(['open', 'event']);

    // Adding a topic registers only the delta without reconnecting.
    dynamicTopics.push('https://pod.example/alice/.data/approvals/');
    client.updateTopics();
    expect(sockets[0].sent[3]).toMatchObject({
      type: 'register',
      topics: ['https://pod.example/alice/.data/approvals/'],
    });

    // resync-required wakes the caller.
    sockets[0].receive({ type: 'resync-required', topics: dynamicTopics, reason: 'expired' });
    expect(wakeups).toEqual(['open', 'event', 'resync']);

    // Closing triggers backoff reconnect with resumeFrom set to last seen sequence.
    sockets[0].close();
    await vi.advanceTimersByTimeAsync(999);
    expect(sockets).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(sockets).toHaveLength(2);
    sockets[1].open();
    expect(sockets[1].sent[0]).toEqual({
      type: 'hello',
      protocol: XPOD_NOTIFICATIONS_PROTOCOL,
      resumeFrom: 7,
    });

    await client.close();
    expect(sockets[1].closedWith).toEqual({ code: 1000, reason: 'shutdown' });
    expect(logs.join('\n')).not.toContain('secret-ticket-');
  });

  it('backs off cleanly when ticket acquisition fails and never leaks secrets', async () => {
    vi.useFakeTimers();
    let attempts = 0;
    const logs: string[] = [];

    const client = new DeviceNotificationClient({
      origin: 'https://pod.example',
      deviceSessionId: 'runner:dev-1',
      topics: ['https://pod.example/alice/.data/task/'],
      fetch: async () => (async () => {
        attempts += 1;
        throw new Error('ticket=super-secret failed');
      }) as unknown as typeof fetch,
      logger: { debug: (message) => { logs.push(message); } },
      onEvent: () => {},
      initialBackoffMs: 500,
      maxBackoffMs: 2_000,
    });

    client.start();
    await Promise.resolve();
    await Promise.resolve();
    expect(attempts).toBe(1);
    await vi.advanceTimersByTimeAsync(499);
    expect(attempts).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(attempts).toBe(2);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(attempts).toBe(3);

    await client.close();
    expect(logs.join('\n')).not.toContain('super-secret');
  });
});
