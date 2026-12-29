import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import * as http from 'node:http';
import type { IncomingMessage } from 'node:http';
import { getLoggerFor } from 'global-logger-factory';
import Redis from 'ioredis';
import type { Finalizable } from '@solid/community-server';
import type {
  ResourceChangeAction,
  ResourceChangeEvent,
  ResourceChangeListener,
} from '../storage/ObservableResourceStore';
import { attachRedisClientErrorHandler, closeRedisClient } from '../storage/redis/RedisClientLifecycle';

export const RESOURCE_CHANGES_REDIS_CHANNEL = 'xpod:resource-changes';
export const INTERNAL_RESOURCE_CHANGE_ENDPOINT = '/internal/notifications/resource-change';
export const INTERNAL_RESOURCE_CHANGE_HEADER = 'x-xpod-internal-notification-secret';
export const RESOURCE_CHANGE_ORIGIN_HEADER = 'x-xpod-internal-notification-origin';
export const PROCESS_RESOURCE_CHANGE_ORIGIN_ID = randomUUID();

const VALID_ACTIONS = new Set<ResourceChangeAction>(['create', 'update', 'delete']);
const LOOPBACK_ADDRESSES = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
const DEFAULT_HTTP_TIMEOUT_MS = 2_000;

export interface ResourceChangeBridgePublisherOptions {
  /** Redis connection string (defaults to CSS_REDIS_CLIENT ?? REDIS_URL). */
  redisUrl?: string;
  /** Local API TCP port for loopback POST when Redis is absent (defaults to API_PORT). */
  apiPort?: number;
  /** Local API Unix socket path for local POST when Redis is absent (defaults to API_SOCKET_PATH). */
  apiSocketPath?: string;
  /** Shared secret matching API gatewayAdminProxyAuthSecret (defaults to XPOD_GATEWAY_ADMIN_PROXY_AUTH_SECRET). */
  internalAuthSecret?: string;
  /** Per-process origin identifier used to skip duplicate self-delivery when CSS and API share a process. */
  originId?: string;
  /** Optional Redis client factory for tests. */
  createRedisClient?: (url: string) => Redis;
  /** Optional HTTP request implementation for tests. */
  httpRequest?: typeof http.request;
}

export interface ResourceChangeRedisSubscriberOptions {
  redisUrl: string;
  onEvent: (event: ResourceChangeEvent) => void | Promise<void>;
  /** Per-process origin identifier; messages emitted by the same process are skipped. */
  originId?: string;
  createRedisClient?: (url: string) => Redis;
}

/** Validates untrusted JSON payloads crossing Redis or the internal loopback endpoint. */
export function parseResourceChangeEvent(raw: unknown): ResourceChangeEvent | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return undefined;
  }
  const candidate = raw as Record<string, unknown>;
  if (
    typeof candidate.path !== 'string'
    || candidate.path.length === 0
    || typeof candidate.action !== 'string'
    || !VALID_ACTIONS.has(candidate.action as ResourceChangeAction)
    || typeof candidate.isContainer !== 'boolean'
    || typeof candidate.timestamp !== 'number'
    || !Number.isFinite(candidate.timestamp)
  ) {
    return undefined;
  }
  return {
    path: candidate.path,
    action: candidate.action as ResourceChangeAction,
    isContainer: candidate.isContainer,
    timestamp: candidate.timestamp,
  };
}

function safeSecretEquals(actual: string, expected: string): boolean {
  const actualDigest = createHash('sha256').update(actual).digest();
  const expectedDigest = createHash('sha256').update(expected).digest();
  return timingSafeEqual(actualDigest, expectedDigest);
}

/**
 * Authorizes internal CSS → API resource-change forwards.
 * When a shared secret is configured, the header must match strictly.
 * Otherwise, only loopback TCP or Unix-socket peers are permitted.
 */
export function isInternalResourceChangeAuthorized(
  request: IncomingMessage,
  internalAuthSecret?: string,
): boolean {
  const provided = request.headers[INTERNAL_RESOURCE_CHANGE_HEADER];
  if (internalAuthSecret) {
    return typeof provided === 'string' && safeSecretEquals(provided, internalAuthSecret);
  }
  const remoteAddress = request.socket?.remoteAddress;
  if (!remoteAddress) {
    // Unix-domain socket requests have no IP remoteAddress.
    return true;
  }
  return LOOPBACK_ADDRESSES.has(remoteAddress);
}

function parsePort(value: string | undefined): number | undefined {
  if (!value) return undefined;
  const parsed = Number.parseInt(value, 10);
  return Number.isInteger(parsed) && parsed > 0 && parsed <= 65535 ? parsed : undefined;
}

/**
 * Forwards CSS ObservableResourceStore events to the API DeviceNotificationRuntime.
 * Uses Redis pub/sub in multi-replica deployments and internal loopback/socket POST otherwise.
 */
export class ResourceChangeBridgeListener implements ResourceChangeListener, Finalizable {
  private readonly logger = getLoggerFor(this);
  private readonly redisUrl?: string;
  private readonly apiPort?: number;
  private readonly apiSocketPath?: string;
  private readonly internalAuthSecret?: string;
  private readonly originId: string;
  private readonly createRedisClient: (url: string) => Redis;
  private readonly httpRequest: typeof http.request;
  private redisClient?: Redis;
  private shuttingDown = false;

  public constructor(options: ResourceChangeBridgePublisherOptions = {}) {
    this.redisUrl = options.redisUrl ?? (process.env.CSS_REDIS_CLIENT?.trim() || process.env.REDIS_URL?.trim() || undefined);
    this.apiPort = options.apiPort ?? parsePort(process.env.API_PORT);
    this.apiSocketPath = options.apiSocketPath ?? (process.env.API_SOCKET_PATH?.trim() || undefined);
    this.internalAuthSecret = options.internalAuthSecret ?? (process.env.XPOD_GATEWAY_ADMIN_PROXY_AUTH_SECRET || undefined);
    this.originId = options.originId ?? PROCESS_RESOURCE_CHANGE_ORIGIN_ID;
    this.createRedisClient = options.createRedisClient ?? ((url) => new Redis(url, { lazyConnect: true, maxRetriesPerRequest: 1 }));
    this.httpRequest = options.httpRequest ?? http.request;
  }

  public async onResourceChanged(event: ResourceChangeEvent): Promise<void> {
    if (this.shuttingDown) return;
    if (this.redisUrl) {
      await this.publishRedis(JSON.stringify({ ...event, originId: this.originId }));
      return;
    }
    if (this.apiSocketPath || this.apiPort) {
      await this.publishLoopbackHttp(JSON.stringify(event));
    }
  }

  public async finalize(): Promise<void> {
    this.shuttingDown = true;
    const client = this.redisClient;
    this.redisClient = undefined;
    if (client) {
      await closeRedisClient(client, { logger: this.logger, label: 'ResourceChangeBridgePublisher' });
    }
  }

  private getRedisClient(): Redis {
    if (!this.redisClient) {
      const client = this.createRedisClient(this.redisUrl!);
      attachRedisClientErrorHandler(client, {
        logger: this.logger,
        label: 'ResourceChangeBridgePublisher',
        isShuttingDown: () => this.shuttingDown,
      });
      this.redisClient = client;
    }
    return this.redisClient;
  }

  private async publishRedis(payload: string): Promise<void> {
    try {
      const client = this.getRedisClient();
      if (client.status === 'wait' && typeof client.connect === 'function') {
        await client.connect();
      }
      await client.publish(RESOURCE_CHANGES_REDIS_CHANNEL, payload);
    } catch (error) {
      if (!this.shuttingDown) {
        this.logger.debug(`Resource change Redis publish skipped: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }

  private publishLoopbackHttp(payload: string): Promise<void> {
    return new Promise((resolve) => {
      const body = Buffer.from(payload, 'utf8');
      const headers: Record<string, string | number> = {
        'Content-Type': 'application/json',
        'Content-Length': body.length,
        [RESOURCE_CHANGE_ORIGIN_HEADER]: this.originId,
        ...(this.internalAuthSecret ? { [INTERNAL_RESOURCE_CHANGE_HEADER]: this.internalAuthSecret } : {}),
      };
      const reqOptions: http.RequestOptions = this.apiSocketPath
        ? {
          socketPath: this.apiSocketPath,
          path: INTERNAL_RESOURCE_CHANGE_ENDPOINT,
          method: 'POST',
          headers,
          timeout: DEFAULT_HTTP_TIMEOUT_MS,
        }
        : {
          host: '127.0.0.1',
          port: this.apiPort,
          path: INTERNAL_RESOURCE_CHANGE_ENDPOINT,
          method: 'POST',
          headers,
          timeout: DEFAULT_HTTP_TIMEOUT_MS,
        };
      const request = this.httpRequest(reqOptions, (response) => {
        response.resume();
        response.once('end', () => resolve());
        response.once('error', () => resolve());
      });
      request.once('timeout', () => {
        request.destroy();
        resolve();
      });
      request.once('error', (error) => {
        if (!this.shuttingDown) {
          this.logger.debug(`Resource change loopback forward skipped: ${error instanceof Error ? error.message : String(error)}`);
        }
        resolve();
      });
      request.end(body);
    });
  }
}

/** Subscribes the API DeviceNotificationRuntime to CSS events published on Redis. */
export class ResourceChangeRedisSubscriber {
  private readonly logger = getLoggerFor(this);
  private readonly client: Redis;
  private readonly originId: string;
  private shuttingDown = false;
  private started = false;

  public constructor(private readonly options: ResourceChangeRedisSubscriberOptions) {
    this.originId = options.originId ?? PROCESS_RESOURCE_CHANGE_ORIGIN_ID;
    const create = options.createRedisClient ?? ((url) => new Redis(url, { lazyConnect: true, maxRetriesPerRequest: 1 }));
    this.client = create(options.redisUrl);
    attachRedisClientErrorHandler(this.client, {
      logger: this.logger,
      label: 'ResourceChangeRedisSubscriber',
      isShuttingDown: () => this.shuttingDown,
    });
    this.client.on('message', (channel: string, message: string) => {
      if (this.shuttingDown || channel !== RESOURCE_CHANGES_REDIS_CHANNEL) return;
      let parsed: unknown;
      try {
        parsed = JSON.parse(message);
      } catch {
        return;
      }
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        && (parsed as Record<string, unknown>).originId === this.originId) {
        return;
      }
      const event = parseResourceChangeEvent(parsed);
      if (!event) return;
      Promise.resolve(this.options.onEvent(event)).catch((error) => {
        if (!this.shuttingDown) {
          this.logger.warn(`Resource change delivery failed: ${error instanceof Error ? error.message : String(error)}`);
        }
      });
    });
  }

  public async start(): Promise<void> {
    if (this.started || this.shuttingDown) return;
    this.started = true;
    try {
      if (this.client.status === 'wait' && typeof this.client.connect === 'function') {
        await this.client.connect();
      }
      await this.client.subscribe(RESOURCE_CHANGES_REDIS_CHANNEL);
    } catch (error) {
      if (!this.shuttingDown) {
        this.logger.warn(`Resource change Redis subscribe deferred: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }

  public async stop(): Promise<void> {
    if (this.shuttingDown) return;
    this.shuttingDown = true;
    try {
      if (this.started) {
        await this.client.unsubscribe(RESOURCE_CHANGES_REDIS_CHANNEL).catch(() => undefined);
      }
    } finally {
      await closeRedisClient(this.client, { logger: this.logger, label: 'ResourceChangeRedisSubscriber' });
    }
  }
}
