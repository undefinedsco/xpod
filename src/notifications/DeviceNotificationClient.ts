import { randomUUID } from 'node:crypto';
import { WebSocket } from 'ws';
import {
  XPOD_NOTIFICATIONS_PROTOCOL,
  type DeviceNotificationServerFrame,
} from './device-notification-protocol';

const DEFAULT_TICKET_ENDPOINT = '/v1/notifications/tickets';
const DEFAULT_WS_ENDPOINT = '/v1/notifications/ws';
const DEFAULT_INITIAL_BACKOFF_MS = 1_000;
const DEFAULT_MAX_BACKOFF_MS = 60_000;
const DEFAULT_HANDSHAKE_TIMEOUT_MS = 15_000;
const DEFAULT_CLOSE_TIMEOUT_MS = 2_000;

export interface NotificationWebSocketLike {
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  terminate?(): void;
  on(event: 'open', listener: () => void): unknown;
  on(event: 'message', listener: (data: unknown) => void): unknown;
  on(event: 'error', listener: (err: unknown) => void): unknown;
  on(event: 'close', listener: () => void): unknown;
  once(event: 'close', listener: () => void): unknown;
}

export interface DeviceNotificationClientOptions {
  origin: string;
  deviceSessionId: string;
  topics: string[] | (() => string[]);
  fetch: () => Promise<typeof fetch | undefined> | typeof fetch | undefined;
  onEvent: (reason: 'open' | 'event' | 'resync', frame?: DeviceNotificationServerFrame) => void;
  ticketEndpoint?: string;
  logger?: { debug?(message: string): unknown; warn?(message: string): unknown };
  createWebSocket?: (url: string, protocols: string[], options: { handshakeTimeout: number }) => NotificationWebSocketLike;
  initialBackoffMs?: number;
  maxBackoffMs?: number;
  handshakeTimeoutMs?: number;
}

/**
 * Shared client for Xpod's multiplexed `/v1/notifications/ws` (`xpod.notifications.v1`) channel.
 *
 * Notifications only act as wake-up hints; callers keep a calm fallback poll interval
 * to stay resilient across offline periods or dropped events.
 */
export class DeviceNotificationClient {
  private readonly origin: URL;
  private readonly ticketEndpoint: string;
  private readonly initialBackoffMs: number;
  private readonly maxBackoffMs: number;
  private readonly handshakeTimeoutMs: number;
  private readonly createWebSocket: (url: string, protocols: string[], options: { handshakeTimeout: number }) => NotificationWebSocketLike;
  private readonly registeredTopics = new Set<string>();
  private socket?: NotificationWebSocketLike;
  private connecting?: Promise<void>;
  private reconnectTimer?: ReturnType<typeof setTimeout>;
  private backoffMs: number;
  private lastSequence?: number;
  private closed = false;
  private abortController = new AbortController();

  public constructor(private readonly options: DeviceNotificationClientOptions) {
    this.origin = new URL(options.origin);
    this.ticketEndpoint = options.ticketEndpoint ?? DEFAULT_TICKET_ENDPOINT;
    this.initialBackoffMs = options.initialBackoffMs ?? DEFAULT_INITIAL_BACKOFF_MS;
    this.maxBackoffMs = options.maxBackoffMs ?? DEFAULT_MAX_BACKOFF_MS;
    this.handshakeTimeoutMs = options.handshakeTimeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS;
    this.backoffMs = this.initialBackoffMs;
    this.createWebSocket = options.createWebSocket ?? ((url, protocols, opts) => new WebSocket(url, protocols, opts));
  }

  public start(): void {
    if (this.closed || this.socket || this.connecting || this.reconnectTimer) return;
    this.connecting = this.connect()
      .catch((error) => {
        if (!this.closed) {
          this.options.logger?.debug?.(`Device notifications reconnect scheduled: ${sanitizeError(error)}`);
          this.scheduleReconnect();
        }
      })
      .finally(() => {
        this.connecting = undefined;
      });
  }

  /** Registers any newly discovered topics on the active socket without reconnecting. */
  public updateTopics(): void {
    if (this.closed) return;
    if (!this.socket || this.socket.readyState !== WebSocket.OPEN) {
      return;
    }
    const desired = this.currentTopics();
    const added = desired.filter((topic) => !this.registeredTopics.has(topic));
    if (added.length === 0) return;
    this.sendFrame({ type: 'register', requestId: randomUUID(), topics: added });
    for (const topic of added) this.registeredTopics.add(topic);
  }

  public async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.abortController.abort();
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = undefined;
    }
    await this.connecting?.catch(() => undefined);
    const socket = this.socket;
    this.socket = undefined;
    this.registeredTopics.clear();
    if (!socket) return;
    if (socket.readyState === WebSocket.CLOSED) return;
    const ended = new Promise<void>((resolve) => {
      socket.once('close', () => resolve());
    });
    try {
      socket.close(1000, 'shutdown');
    } catch {
      return;
    }
    const timer = setTimeout(() => {
      try {
        socket.terminate?.();
      } catch {
        // Ignore terminate errors on shutdown.
      }
    }, DEFAULT_CLOSE_TIMEOUT_MS);
    timer.unref?.();
    try {
      await ended;
    } finally {
      clearTimeout(timer);
    }
  }

  private currentTopics(): string[] {
    const raw = typeof this.options.topics === 'function' ? this.options.topics() : this.options.topics;
    const unique = new Set<string>();
    for (const entry of raw) {
      try {
        const parsed = new URL(entry);
        if (parsed.origin === this.origin.origin) {
          parsed.hash = '';
          parsed.search = '';
          unique.add(parsed.toString());
        }
      } catch {
        // Ignore malformed topic entries.
      }
    }
    return [...unique];
  }

  private async connect(): Promise<void> {
    const authenticatedFetch = await this.options.fetch();
    if (this.closed) return;
    if (!authenticatedFetch) {
      this.scheduleReconnect();
      return;
    }
    const ticketUrl = new URL(this.ticketEndpoint, this.origin).toString();
    const response = await authenticatedFetch(ticketUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({
        deviceSessionId: this.options.deviceSessionId,
        origin: this.origin.origin,
      }),
      signal: AbortSignal.any([this.abortController.signal, AbortSignal.timeout(this.handshakeTimeoutMs)]),
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      throw new Error(`Ticket request failed with HTTP ${response.status}`);
    }
    const payload = await response.json() as {
      protocol?: unknown;
      ticket?: unknown;
      webSocketEndpoint?: unknown;
    };
    if (this.closed) return;
    if (payload.protocol !== XPOD_NOTIFICATIONS_PROTOCOL || typeof payload.ticket !== 'string' || !payload.ticket) {
      throw new Error('Invalid notification ticket response');
    }
    const endpoint = typeof payload.webSocketEndpoint === 'string' && payload.webSocketEndpoint.startsWith('/')
      ? payload.webSocketEndpoint
      : DEFAULT_WS_ENDPOINT;
    const wsUrl = new URL(endpoint, this.origin);
    if (this.origin.protocol === 'https:') {
      wsUrl.protocol = 'wss:';
    } else if (this.origin.protocol === 'http:') {
      wsUrl.protocol = 'ws:';
    } else {
      throw new Error(`Unsupported notification origin protocol: ${this.origin.protocol}`);
    }
    const socket = this.createWebSocket(wsUrl.toString(), [XPOD_NOTIFICATIONS_PROTOCOL, payload.ticket], {
      handshakeTimeout: this.handshakeTimeoutMs,
    });
    this.socket = socket;
    this.registeredTopics.clear();

    socket.on('open', () => {
      if (this.closed || this.socket !== socket) return;
      this.backoffMs = this.initialBackoffMs;
      this.sendFrame({
        type: 'hello',
        protocol: XPOD_NOTIFICATIONS_PROTOCOL,
        ...(this.lastSequence !== undefined ? { resumeFrom: this.lastSequence } : {}),
      });
      const topics = this.currentTopics();
      if (topics.length > 0) {
        this.sendFrame({ type: 'register', requestId: randomUUID(), topics });
        for (const topic of topics) this.registeredTopics.add(topic);
      }
      this.options.onEvent('open');
    });

    socket.on('message', (data) => {
      if (this.closed || this.socket !== socket) return;
      this.handleMessage(data);
    });

    socket.on('error', () => {
      // `close` always follows `error` and schedules reconnect.
    });

    socket.on('close', () => {
      if (this.socket === socket) {
        this.socket = undefined;
        this.registeredTopics.clear();
      }
      if (!this.closed) {
        this.scheduleReconnect();
      }
    });
  }

  private handleMessage(data: unknown): void {
    let frame: DeviceNotificationServerFrame;
    try {
      const text = typeof data === 'string' ? data : Buffer.isBuffer(data) ? data.toString('utf8') : String(data);
      frame = JSON.parse(text) as DeviceNotificationServerFrame;
    } catch {
      return;
    }
    if (!frame || typeof frame !== 'object') return;
    if (frame.type === 'ready') {
      if (typeof frame.sequence === 'number' && Number.isInteger(frame.sequence) && this.lastSequence === undefined) {
        this.lastSequence = frame.sequence;
      }
      return;
    }
    if (frame.type === 'event') {
      if (typeof frame.sequence === 'number' && Number.isInteger(frame.sequence)) {
        this.lastSequence = Math.max(this.lastSequence ?? 0, frame.sequence);
        this.sendFrame({ type: 'ack', sequence: frame.sequence });
      }
      this.options.onEvent('event', frame);
      return;
    }
    if (frame.type === 'resync-required') {
      this.options.onEvent('resync', frame);
    }
  }

  private sendFrame(frame: Record<string, unknown>): void {
    const socket = this.socket;
    if (!socket || socket.readyState !== WebSocket.OPEN) return;
    try {
      socket.send(JSON.stringify(frame));
    } catch {
      // Reconnect happens on socket close.
    }
  }

  private scheduleReconnect(): void {
    if (this.closed || this.reconnectTimer) return;
    const delay = this.backoffMs;
    this.backoffMs = Math.min(this.backoffMs * 2, this.maxBackoffMs);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      this.start();
    }, delay);
    this.reconnectTimer.unref?.();
  }
}

function sanitizeError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.replace(/(ticket|token|bearer|secret)=?[^\s&]*/giu, '$1=[redacted]');
}
