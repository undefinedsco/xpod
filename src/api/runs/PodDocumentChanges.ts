import { setTimeout as delay } from 'node:timers/promises';
import { WebSocket } from 'ws';

const CHANNEL_SERVICE_PATH = '/.notifications/WebSocketChannel2023/';
const CHANNEL_TYPE = 'http://www.w3.org/ns/solid/notifications#WebSocketChannel2023';
const NOTIFICATION_CONTEXT = 'https://www.w3.org/ns/solid/notification/v1';
const CONNECT_TIMEOUT_MS = 15_000;
const CLOSE_TIMEOUT_MS = 2_000;
const FIRST_RETRY_MS = 15_000;
const LONGEST_RETRY_MS = 300_000;
/** The reader's own writes are changes too, so a wait never ends sooner than this. */
const SHORTEST_WAIT_MS = 1_000;

export interface PodDocumentChangesOptions {
  /** The Pod document to watch. */
  topic: string;
  /** The owner's authenticated fetch, or nothing while there is no usable login. */
  podFetch(): Promise<typeof fetch | undefined>;
}

/**
 * Ends a poller's pause early when a Pod document changes.
 *
 * A notification only says "read again"; its content is never used. The Pod may
 * not offer notifications or may miss one, so the caller keeps its own interval
 * and a failed connection is retried quietly.
 */
export class PodDocumentChanges {
  private readonly closed = new AbortController();
  private socket?: WebSocket;
  private connecting?: Promise<void>;
  private retryMs = FIRST_RETRY_MS;
  private nextAttemptAt = 0;
  private changed = false;
  private wake?: () => void;

  public constructor(private readonly options: PodDocumentChangesOptions) {}

  /** Resolves after `timeoutMs`, or earlier when the document changed since the last wait ended. */
  public async wait(timeoutMs: number, signal?: AbortSignal): Promise<void> {
    const stopped = signal ? AbortSignal.any([ signal, this.closed.signal ]) : this.closed.signal;
    this.connect();
    const shortest = Math.min(SHORTEST_WAIT_MS, timeoutMs);
    await pause(shortest, stopped);
    if (!this.changed && !stopped.aborted) {
      const woken = new AbortController();
      this.wake = () => woken.abort();
      await pause(timeoutMs - shortest, AbortSignal.any([ stopped, woken.signal ]));
      this.wake = undefined;
    }
    // Proxies drop a silent connection, and writing to a dead one is what reveals it.
    if (!this.changed && this.socket?.readyState === WebSocket.OPEN) this.socket.ping();
    this.changed = false;
  }

  public async close(): Promise<void> {
    this.closed.abort();
    await this.connecting;
    const { socket } = this;
    if (!socket) return;
    // The Pod removes a channel once its last socket closes, so it is told instead of just cut off.
    const ended = new Promise<void>(resolve => socket.once('close', () => resolve()));
    socket.close(1000);
    const timer = setTimeout(() => socket.terminate(), CLOSE_TIMEOUT_MS);
    await ended;
    clearTimeout(timer);
  }

  private connect(): void {
    if (this.closed.signal.aborted || this.socket || this.connecting || Date.now() < this.nextAttemptAt) return;
    this.connecting = this.subscribe().catch(() => this.retryLater()).finally(() => {
      this.connecting = undefined;
    });
  }

  private async subscribe(): Promise<void> {
    const { topic, podFetch } = this.options;
    const authenticatedFetch = await podFetch();
    if (!authenticatedFetch) return this.retryLater();
    const service = new URL(CHANNEL_SERVICE_PATH, topic);
    const response = await authenticatedFetch(service.href, {
      method: 'POST',
      headers: { 'Content-Type': 'application/ld+json', Accept: 'application/ld+json' },
      body: JSON.stringify({ '@context': [ NOTIFICATION_CONTEXT ], type: CHANNEL_TYPE, topic }),
      signal: AbortSignal.any([ this.closed.signal, AbortSignal.timeout(CONNECT_TIMEOUT_MS) ]),
    });
    if (!response.ok) {
      await response.body?.cancel();
      return this.retryLater();
    }
    const { receiveFrom } = await response.json() as { receiveFrom?: unknown };
    // The address itself grants access to the notifications, so it is neither logged nor sent in the clear.
    if (typeof receiveFrom !== 'string' || (service.protocol === 'https:' && new URL(receiveFrom).protocol !== 'wss:')) {
      return this.retryLater();
    }
    if (this.closed.signal.aborted) return;
    const socket = new WebSocket(receiveFrom, { handshakeTimeout: CONNECT_TIMEOUT_MS });
    this.socket = socket;
    socket.on('open', () => {
      this.retryMs = FIRST_RETRY_MS;
      // Whatever changed before this moment was not announced.
      this.notice();
    });
    socket.on('message', () => this.notice());
    // An error is always followed by `close`.
    socket.on('error', () => undefined);
    socket.on('close', () => {
      this.socket = undefined;
      this.retryLater();
    });
  }

  private notice(): void {
    this.changed = true;
    this.wake?.();
  }

  private retryLater(): void {
    this.nextAttemptAt = Date.now() + this.retryMs;
    this.retryMs = Math.min(this.retryMs * 2, LONGEST_RETRY_MS);
  }
}

async function pause(milliseconds: number, signal: AbortSignal): Promise<void> {
  await delay(milliseconds, undefined, { signal }).catch(() => undefined);
}
