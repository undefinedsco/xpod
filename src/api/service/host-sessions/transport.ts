import http from 'node:http';
import https from 'node:https';
import { isIP } from 'node:net';
import {
  assertPublicProbeTarget,
  isPublicIpAddress,
  resolveHostAddresses,
  type ResolveAddresses,
} from '../../../edge/ProbeTargetGuard';
import type {
  HostSessionContinueBroker,
  HostSessionContinueJobOutcome,
} from '../HostSessionContinueBroker';
import { sanitizeHostSessionText } from '../HostSessionSyncService';

export type HostRpcOp = 'continue' | 'read_messages' | 'start';

export interface HostRpcTarget {
  ownerWebId: string;
  podUrl: string;
  deviceId: string;
  /** Optional direct HTTP base URL (e.g. LAN/tailnet endpoint) declared by the host. */
  directUrl?: string;
  /** Optional per-request auth headers forwarded to direct transports. */
  authHeaders?: Record<string, string>;
}

export interface HostRpcRequestOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
}

export interface HostRpcTransport {
  readonly id: string;
  /** Lower values are preferred. */
  readonly priority: number;
  canReach(target: HostRpcTarget): Promise<boolean>;
  invoke<TReq, TRes>(
    target: HostRpcTarget,
    op: HostRpcOp,
    payload: TReq,
    options?: HostRpcRequestOptions,
  ): Promise<TRes>;
  isDeviceOnline?(deviceId: string): boolean;
}

export interface HostTransportRouteResult<TRes> {
  result: TRes;
  transportId: string;
}

/**
 * Thrown when a transport cannot deliver an RPC request to the target host.
 * `HostTransportRouter` falls through to the next lower-priority transport
 * exclusively on this error class.
 */
export class HostRpcUnreachableError extends Error {
  public readonly statusCode: number;
  public readonly code: string;

  public constructor(message: string, options: { statusCode?: number; code?: string; cause?: unknown } = {}) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = 'HostRpcUnreachableError';
    this.statusCode = options.statusCode ?? 503;
    this.code = options.code ?? 'device_offline';
  }
}

/**
 * Thrown for domain/application/auth errors returned by the host or broker
 * (e.g. `session_busy`, `401`, `403`, `404`, `takeover_unsupported`).
 * `HostTransportRouter` MUST never swallow this error or retry another transport.
 */
export class HostRpcDomainError extends Error {
  public readonly statusCode: number;
  public readonly code: string;
  public readonly payload?: Record<string, unknown>;

  public constructor(
    statusCode: number,
    code: string,
    message: string,
    payload?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'HostRpcDomainError';
    this.statusCode = statusCode;
    this.code = code;
    this.payload = payload;
  }
}

function isLocalHostname(hostname: string): boolean {
  const normalized = hostname.trim().toLowerCase().replace(/\.$/u, '');
  return normalized === 'localhost'
    || normalized === 'localhost.localdomain'
    || normalized.endsWith('.localhost');
}

function stripIpv6Brackets(hostname: string): string {
  return hostname.replace(/^\[/u, '').replace(/\]$/u, '');
}

/**
 * Validates the syntax and static SSRF guardrails of a declared direct HTTP URL.
 * Rejects non-http(s) schemes, embedded credentials, localhost names, and any
 * non-public IP literal (loopback, RFC1918, link-local/IMDS, CGNAT, unspecified,
 * multicast, and IPv4-mapped IPv6 dotted or hex forms).
 *
 * Callers that actually open a socket MUST also run `assertPublicProbeTarget`
 * and pin the connection to the validated address to prevent DNS rebinding.
 */
export function validateDirectHttpUrl(raw: string | undefined): string | undefined {
  if (!raw?.trim()) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(raw.trim());
  } catch {
    return undefined;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return undefined;
  }
  if (parsed.username || parsed.password) {
    return undefined;
  }
  const hostname = stripIpv6Brackets(parsed.hostname);
  if (!hostname || isLocalHostname(hostname)) {
    return undefined;
  }
  if (isIP(hostname) !== 0 && !isPublicIpAddress(hostname)) {
    return undefined;
  }
  return parsed.origin + parsed.pathname.replace(/\/+$/u, '');
}

/**
 * Strictly orthogonal transport router. Selects reachable transports in ascending
 * `priority` order, falls through only on `HostRpcUnreachableError`, and never
 * swallows `HostRpcDomainError` (e.g. `409 session_busy` or `401/403`) or
 * unexpected programming errors (e.g. `TypeError`).
 */
export class HostTransportRouter {
  private readonly transports: readonly HostRpcTransport[];

  public constructor(transports: readonly HostRpcTransport[]) {
    this.transports = [ ...transports ].sort((a, b) => a.priority - b.priority);
  }

  public listTransports(): readonly HostRpcTransport[] {
    return this.transports;
  }

  public isDeviceOnline(deviceId: string): boolean {
    return this.transports.some((transport) => transport.isDeviceOnline?.(deviceId) === true);
  }

  public async invoke<TReq, TRes>(
    target: HostRpcTarget,
    op: HostRpcOp,
    payload: TReq,
    options?: HostRpcRequestOptions,
  ): Promise<HostTransportRouteResult<TRes>> {
    const errors: string[] = [];
    for (const transport of this.transports) {
      let reachable = false;
      try {
        reachable = await transport.canReach(target);
      } catch (error) {
        if (error instanceof HostRpcUnreachableError) {
          errors.push(`${transport.id}: ${error.message}`);
          continue;
        }
        throw error;
      }
      if (!reachable) continue;

      try {
        const result = await transport.invoke<TReq, TRes>(target, op, payload, options);
        return { result, transportId: transport.id };
      } catch (error) {
        if (error instanceof HostRpcDomainError) {
          throw error;
        }
        if (error instanceof HostRpcUnreachableError) {
          errors.push(`${transport.id}: ${error.message}`);
          continue;
        }
        throw error;
      }
    }

    const detail = errors.length > 0 ? ` (${errors.join('; ')})` : '';
    throw new HostRpcUnreachableError(
      `Target device "${target.deviceId}" is offline or unreachable${detail}`,
      { statusCode: 503, code: 'device_offline' },
    );
  }
}

export interface DirectHttpTransportOptions {
  fetchImpl?: typeof fetch;
  resolveAddresses?: ResolveAddresses;
  defaultTimeoutMs?: number;
  rpcPath?: string;
}

const DEFAULT_DIRECT_RPC_PATH = '/api/host-sessions/device/rpc';
const DEFAULT_DIRECT_TIMEOUT_MS = 10_000;

function pinnedPostJson(
  url: URL,
  address: string,
  body: string,
  headers: Record<string, string>,
  signal: AbortSignal,
): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    const transport = url.protocol === 'https:' ? https : http;
    const onAbort = (): void => {
      request.destroy(signal.reason instanceof Error ? signal.reason : new Error('Direct HTTP request aborted'));
    };
    if (signal.aborted) {
      reject(signal.reason instanceof Error ? signal.reason : new Error('Direct HTTP request aborted'));
      return;
    }
    const request = transport.request({
      protocol: url.protocol,
      hostname: url.hostname,
      port: url.port || (url.protocol === 'https:' ? 443 : 80),
      path: `${url.pathname}${url.search}`,
      method: 'POST',
      headers: {
        ...headers,
        'Content-Length': String(Buffer.byteLength(body, 'utf8')),
      },
      lookup: (_hostname, lookupOptions, callback) => {
        const entry = { address, family: isIP(address) === 6 ? 6 : 4 };
        if (lookupOptions && typeof lookupOptions === 'object' && lookupOptions.all) {
          (callback as (error: null, addresses: typeof entry[]) => void)(null, [ entry ]);
          return;
        }
        (callback as (error: null, resolvedAddress: string, family: number) => void)(null, entry.address, entry.family);
      },
    }, (response) => {
      const chunks: Buffer[] = [];
      response.on('data', (chunk: Buffer | string) => {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      });
      response.on('end', () => {
        signal.removeEventListener('abort', onAbort);
        resolve({
          status: response.statusCode ?? 0,
          text: Buffer.concat(chunks).toString('utf8'),
        });
      });
      response.on('error', (error) => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      });
    });
    signal.addEventListener('abort', onAbort, { once: true });
    request.on('error', (error) => {
      signal.removeEventListener('abort', onAbort);
      reject(error);
    });
    request.end(body);
  });
}

/**
 * Preferred low-latency direct HTTP transport (priority 10).
 * Only considered reachable when `target.directUrl` passes syntax and
 * public-address SSRF checks (including DNS resolution). Default requests pin
 * the socket to the validated address to prevent DNS rebinding.
 */
export class DirectHttpTransport implements HostRpcTransport {
  public readonly id = 'direct-http';
  public readonly priority = 10;
  private readonly fetchImpl?: typeof fetch;
  private readonly resolveAddresses: ResolveAddresses;
  private readonly defaultTimeoutMs: number;
  private readonly rpcPath: string;

  public constructor(options: DirectHttpTransportOptions = {}) {
    this.fetchImpl = options.fetchImpl;
    this.resolveAddresses = options.resolveAddresses ?? resolveHostAddresses;
    this.defaultTimeoutMs = Math.max(100, options.defaultTimeoutMs ?? DEFAULT_DIRECT_TIMEOUT_MS);
    this.rpcPath = options.rpcPath ?? DEFAULT_DIRECT_RPC_PATH;
  }

  private async resolveSafeTarget(rawUrl: string | undefined): Promise<{ url: URL; address: string } | undefined> {
    const baseUrl = validateDirectHttpUrl(rawUrl);
    if (!baseUrl) return undefined;
    const url = new URL(`${baseUrl}${this.rpcPath}`);
    const decision = await assertPublicProbeTarget(url, this.resolveAddresses);
    if (!decision.allowed) return undefined;
    return { url, address: decision.address };
  }

  public async canReach(target: HostRpcTarget): Promise<boolean> {
    return (await this.resolveSafeTarget(target.directUrl)) !== undefined;
  }

  public async invoke<TReq, TRes>(
    target: HostRpcTarget,
    op: HostRpcOp,
    payload: TReq,
    options?: HostRpcRequestOptions,
  ): Promise<TRes> {
    const baseUrl = validateDirectHttpUrl(target.directUrl);
    if (!baseUrl) {
      throw new HostRpcUnreachableError('Direct HTTP URL is missing, invalid, or blocked by SSRF policy');
    }
    const rpcUrl = new URL(`${baseUrl}${this.rpcPath}`);
    const decision = await assertPublicProbeTarget(rpcUrl, this.resolveAddresses);
    if (!decision.allowed) {
      throw new HostRpcUnreachableError(
        `Direct HTTP target blocked by SSRF policy (${decision.reason})`,
      );
    }

    const timeoutSignal = AbortSignal.timeout(Math.max(100, options?.timeoutMs ?? this.defaultTimeoutMs));
    const signal = options?.signal ? AbortSignal.any([ options.signal, timeoutSignal ]) : timeoutSignal;
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      ...(target.authHeaders ?? {}),
    };
    const body = JSON.stringify({
      op,
      deviceId: target.deviceId,
      payload,
    });

    let status: number;
    let rawText: string;
    try {
      if (this.fetchImpl) {
        const response = await this.fetchImpl(rpcUrl.toString(), {
          method: 'POST',
          headers,
          body,
          signal,
          redirect: 'error',
        });
        status = response.status;
        rawText = await response.text().catch(() => '');
      } else {
        const pinned = await pinnedPostJson(rpcUrl, decision.address, body, headers, signal);
        status = pinned.status;
        rawText = pinned.text;
      }
    } catch (error) {
      throw new HostRpcUnreachableError(
        `Direct HTTP transport failed: ${error instanceof Error ? error.message : String(error)}`,
        { cause: error },
      );
    }

    let parsed: Record<string, unknown> | undefined;
    try {
      parsed = rawText ? JSON.parse(rawText) as Record<string, unknown> : undefined;
    } catch {
      parsed = undefined;
    }

    if (status === 502 || status === 503 || status === 504) {
      throw new HostRpcUnreachableError(
        `Direct HTTP endpoint returned HTTP ${status}`,
        { statusCode: 503, code: 'device_offline' },
      );
    }

    if (status >= 300 && status < 400) {
      throw new HostRpcUnreachableError(
        `Direct HTTP redirect blocked (HTTP ${status})`,
        { statusCode: 503, code: 'device_offline' },
      );
    }

    if (status < 200 || status >= 300) {
      const code = typeof parsed?.error === 'string' && parsed.error.trim()
        ? parsed.error.trim()
        : `http_${status}`;
      const message = typeof parsed?.message === 'string' && parsed.message.trim()
        ? sanitizeHostSessionText(parsed.message, 500)
        : `Direct host returned HTTP ${status}`;
      throw new HostRpcDomainError(status, code, message, parsed);
    }

    return parsed as TRes;
  }
}

export interface CloudBrokerRelayTransportOptions {
  broker: HostSessionContinueBroker;
  defaultWaitMs?: number;
  activeWithinSeconds?: number;
}

/**
 * Guaranteed NAT-proof fallback transport (priority 90) riding the existing
 * outbound HTTPS long-poll job broker (`HostSessionContinueBroker`).
 */
export class CloudBrokerRelayTransport implements HostRpcTransport {
  public readonly id = 'cloud-broker-relay';
  public readonly priority = 90;
  private readonly broker: HostSessionContinueBroker;
  private readonly defaultWaitMs: number;
  private readonly activeWithinSeconds: number;

  public constructor(options: CloudBrokerRelayTransportOptions) {
    this.broker = options.broker;
    this.defaultWaitMs = Math.max(0, options.defaultWaitMs ?? 25_000);
    this.activeWithinSeconds = Math.max(1, options.activeWithinSeconds ?? 30);
  }

  public isDeviceOnline(deviceId: string): boolean {
    return this.broker.isDeviceOnline(deviceId);
  }

  public async canReach(_target: HostRpcTarget): Promise<boolean> {
    return true;
  }

  public async invoke<TReq, TRes>(
    target: HostRpcTarget,
    op: HostRpcOp,
    payload: TReq,
    options?: HostRpcRequestOptions,
  ): Promise<TRes> {
    const reqObj = payload as Record<string, unknown>;
    const waitMs = options?.timeoutMs !== undefined ? Math.max(0, options.timeoutMs) : this.defaultWaitMs;

    const queued = this.broker.enqueueOpJob({
      op,
      ownerWebId: target.ownerWebId,
      podUrl: target.podUrl,
      targetDeviceId: target.deviceId,
      request: reqObj as never,
      activeWithinSeconds: this.activeWithinSeconds,
    });

    const settled = await this.broker.waitForCompletion(queued.jobId, waitMs, options?.signal);
    if (!settled) {
      throw new HostRpcUnreachableError(`Broker job ${queued.jobId} vanished`, {
        statusCode: 503,
        code: 'device_offline',
      });
    }

    if (settled.status === 'completed') {
      if (op === 'read_messages' && reqObj.page !== undefined) {
        this.broker.clearReadMessagesResult(queued.jobId);
      }
      return {
        ...(settled.result ?? {}),
        jobId: settled.jobId,
        deviceOnline: settled.deviceOnline,
      } as TRes;
    }

    if (settled.status === 'busy') {
      const busyPayload = settled.result ?? {};
      throw new HostRpcDomainError(
        409,
        'session_busy',
        settled.error ?? 'Session is actively being written on target device',
        busyPayload,
      );
    }

    if (settled.status === 'failed') {
      const errorCode = typeof settled.result?.error === 'string' && (
        ['invalid_request','create_unsupported','unsupported_pagination','cursor_invalid','history_unavailable','scan_limit_exceeded'].includes(settled.result.error)
      )
        ? settled.result.error
        : 'execution_failed';
      const statusCode = errorCode === 'invalid_request' || errorCode === 'create_unsupported' ? 400 : errorCode === 'execution_failed' ? 502 : 409;
      throw new HostRpcDomainError(
        statusCode,
        errorCode,
        settled.error ?? `Host session ${op} failed on target device`,
        settled.result,
      );
    }

    // Still queued/running after waitMs -> device is offline or timed out.
    if (op === 'read_messages') {
      this.broker.cancelJob(queued.jobId);
      throw new HostRpcUnreachableError(
        settled.deviceOnline
          ? `Target device "${target.deviceId}" did not answer read_messages within ${waitMs}ms`
          : `Target device "${target.deviceId}" is offline`,
        { statusCode: 503, code: 'device_offline' },
      );
    }

    // For `continue`, preserve 202 async job polling semantics!
    return {
      status: 'queued',
      jobId: settled.jobId,
      pollPath: `/api/host-sessions/jobs/${settled.jobId}`,
      deviceOnline: settled.deviceOnline,
      bypassedSuperAgent: true,
    } as TRes;
  }
}

export type { HostSessionContinueJobOutcome };
