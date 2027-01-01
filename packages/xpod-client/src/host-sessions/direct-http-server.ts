import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { redactSecrets } from './redaction.js';
import { executeHostRpc, type HostRpcExecutorOptions } from './rpc-executor.js';

export const DEFAULT_DIRECT_HTTP_LISTEN = '127.0.0.1:4190';
export const DEFAULT_DIRECT_HTTP_MAX_BODY_BYTES = 256 * 1024;
export const DEFAULT_DIRECT_HTTP_TOKEN_TTL_MS = 5 * 60_000;

export interface DirectHttpTokenClaims {
  sub: string;
  dev: string;
  exp: number;
  jti: string;
}

export function generateDirectHttpSecret(): string {
  return randomBytes(32).toString('base64url');
}

export function signDirectHttpToken(secret: string, claims: DirectHttpTokenClaims): string {
  const payloadB64 = Buffer.from(JSON.stringify(claims), 'utf8').toString('base64url');
  const sigB64 = createHmac('sha256', secret).update(payloadB64).digest('base64url');
  return `${payloadB64}.${sigB64}`;
}

export function verifyDirectHttpToken(
  token: string,
  secret: string,
  expectedDeviceId: string,
  nowMs = Date.now(),
): DirectHttpTokenClaims | null {
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [payloadB64, sigB64] = parts;
  if (!payloadB64 || !sigB64) return null;

  const expectedSig = createHmac('sha256', secret).update(payloadB64).digest('base64url');
  const a = Buffer.from(expectedSig, 'utf8');
  const b = Buffer.from(sigB64, 'utf8');
  if (a.length !== b.length || !timingSafeEqual(a, b)) {
    return null;
  }

  let claims: unknown;
  try {
    claims = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
  if (!claims || typeof claims !== 'object' || Array.isArray(claims)) return null;
  const obj = claims as Record<string, unknown>;
  if (
    typeof obj.sub !== 'string' || !obj.sub.trim()
    || typeof obj.dev !== 'string' || obj.dev !== expectedDeviceId
    || typeof obj.exp !== 'number' || !Number.isFinite(obj.exp) || obj.exp <= nowMs
    || typeof obj.jti !== 'string' || !obj.jti.trim()
  ) {
    return null;
  }
  return {
    sub: obj.sub,
    dev: obj.dev,
    exp: obj.exp,
    jti: obj.jti,
  };
}

export function isAllowedDirectBaseUrl(raw: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(raw.trim());
  } catch {
    return null;
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    return null;
  }
  const host = parsed.hostname.toLowerCase();
  const isLocalHttp = parsed.protocol === 'http:' && (host === '127.0.0.1' || host === 'localhost');
  if (parsed.protocol !== 'https:' && !isLocalHttp) {
    return null;
  }
  return parsed.toString().replace(/\/+$/u, '');
}

export function isAllowedDirectCorsOrigin(origin: string | undefined): boolean {
  if (!origin) return false;
  let parsed: URL;
  try {
    parsed = new URL(origin);
  } catch {
    return false;
  }
  if (parsed.username || parsed.password) return false;
  const host = parsed.hostname.toLowerCase();
  if (parsed.protocol === 'https:') return true;
  return parsed.protocol === 'http:' && (host === 'localhost' || host === '127.0.0.1');
}

export function parseDirectListenAddress(raw?: string): { host: string; port: number } {
  const value = raw?.trim() || DEFAULT_DIRECT_HTTP_LISTEN;
  const lastColon = value.lastIndexOf(':');
  if (lastColon <= 0) {
    throw new Error(`Invalid direct HTTP listen address: ${value}`);
  }
  const host = value.slice(0, lastColon).trim();
  const portRaw = value.slice(lastColon + 1).trim();
  if (!/^\d+$/u.test(portRaw)) {
    throw new Error(`Invalid direct HTTP listen address: ${value}`);
  }
  const port = Number.parseInt(portRaw, 10);
  if (!host || !Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`Invalid direct HTTP listen address: ${value}`);
  }
  return { host, port };
}

export interface HostDirectHttpServerOptions extends HostRpcExecutorOptions {
  deviceId: string;
  directBaseUrl: string;
  listenAddress?: string;
  secret?: string;
  maxBodyBytes?: number;
  now?: () => number;
  onLog?: (message: string) => void;
}

function sendJson(
  response: ServerResponse,
  statusCode: number,
  payload: unknown,
  origin?: string,
): void {
  response.statusCode = statusCode;
  response.setHeader('Content-Type', 'application/json');
  response.setHeader('Cache-Control', 'no-store');
  response.setHeader('Vary', 'Origin');
  if (origin && isAllowedDirectCorsOrigin(origin)) {
    response.setHeader('Access-Control-Allow-Origin', origin);
    response.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type');
    response.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  }
  response.end(JSON.stringify(payload));
}

async function readBoundedBody(request: IncomingMessage, maxBytes: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of request) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) {
      throw Object.assign(new Error(`Request body exceeds ${maxBytes} bytes`), { statusCode: 413 });
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
}

/**
 * Direct HTTP (`frp` / tunnel) RPC server for host sessions (Priority 20).
 *
 * Keeps an ephemeral 256-bit HMAC secret strictly in memory (never persisted
 * or logged) and executes typed `read_messages` / `continue` calls via the
 * shared `executeHostRpc` executor.
 */
export class HostDirectHttpServer {
  public readonly deviceId: string;
  public readonly directBaseUrl: string;
  public readonly secret: string;
  private readonly host: string;
  private readonly port: number;
  private readonly maxBodyBytes: number;
  private readonly now: () => number;
  private readonly executorOptions: HostRpcExecutorOptions;
  private readonly onLog?: (message: string) => void;
  private server?: Server;
  private boundPort?: number;

  constructor(options: HostDirectHttpServerOptions) {
    const normalizedBaseUrl = isAllowedDirectBaseUrl(options.directBaseUrl);
    if (!normalizedBaseUrl) {
      throw new Error('directBaseUrl must be https: or http://127.0.0.1 / http://localhost');
    }
    const { host, port } = parseDirectListenAddress(options.listenAddress);
    this.deviceId = options.deviceId.trim();
    this.directBaseUrl = normalizedBaseUrl;
    this.secret = options.secret?.trim() || generateDirectHttpSecret();
    this.host = host;
    this.port = port;
    this.maxBodyBytes = options.maxBodyBytes ?? DEFAULT_DIRECT_HTTP_MAX_BODY_BYTES;
    this.now = options.now ?? (() => Date.now());
    this.onLog = options.onLog;
    this.executorOptions = {
      deviceId: this.deviceId,
      scannerRegistry: options.scannerRegistry,
      continuationRegistry: options.continuationRegistry,
      queue: options.queue,
      homeDir: options.homeDir,
      allowedSessionRoots: options.allowedSessionRoots,
      runner: options.runner,
      timeoutMs: options.timeoutMs,
    };
  }

  public get listeningUrl(): string | undefined {
    if (this.boundPort === undefined) return undefined;
    return `http://${this.host}:${this.boundPort}`;
  }

  public async start(): Promise<void> {
    if (this.server) return;
    const server = createServer((req, res) => {
      void this.handleRequest(req, res);
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(this.port, this.host, () => {
        server.off('error', reject);
        const addr = server.address();
        if (addr && typeof addr === 'object') {
          this.boundPort = addr.port;
        }
        resolve();
      });
    });
    this.server = server;
  }

  public async close(): Promise<void> {
    const server = this.server;
    if (!server) return;
    this.server = undefined;
    this.boundPort = undefined;
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
  }

  private async handleRequest(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const origin = typeof request.headers.origin === 'string' ? request.headers.origin : undefined;
    const url = new URL(request.url ?? '/', 'http://127.0.0.1');

    if (url.pathname !== '/rpc') {
      sendJson(response, 404, { error: 'not_found' }, origin);
      return;
    }

    if (request.method === 'OPTIONS') {
      response.statusCode = 204;
      response.setHeader('Vary', 'Origin');
      if (origin && isAllowedDirectCorsOrigin(origin)) {
        response.setHeader('Access-Control-Allow-Origin', origin);
        response.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type');
        response.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
      }
      response.end();
      return;
    }

    if (request.method !== 'POST') {
      sendJson(response, 405, { error: 'method_not_allowed' }, origin);
      return;
    }

    const authHeader = typeof request.headers.authorization === 'string' ? request.headers.authorization : '';
    const bearerMatch = /^Bearer\s+(\S+)$/i.exec(authHeader.trim());
    if (!bearerMatch?.[1] || !verifyDirectHttpToken(bearerMatch[1], this.secret, this.deviceId, this.now())) {
      sendJson(response, 401, { error: 'unauthorized' }, origin);
      return;
    }

    let rawBody: Buffer;
    try {
      rawBody = await readBoundedBody(request, this.maxBodyBytes);
    } catch (error) {
      const statusCode = (error as { statusCode?: number })?.statusCode ?? 400;
      sendJson(response, statusCode, { error: error instanceof Error ? error.message : 'invalid_body' }, origin);
      return;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(rawBody.toString('utf8'));
    } catch {
      sendJson(response, 400, { error: 'invalid_json' }, origin);
      return;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      sendJson(response, 400, { error: 'invalid_request' }, origin);
      return;
    }

    const body = parsed as Record<string, unknown>;
    const id = typeof body.id === 'string' && body.id.trim() ? body.id.trim() : '';
    if (!id) {
      sendJson(response, 400, { error: 'id_required' }, origin);
      return;
    }

    try {
      const outcome = await executeHostRpc(body.op, body.payload, this.executorOptions);
      sendJson(response, 200, { id, ...outcome }, origin);
    } catch (error) {
      this.onLog?.(`Direct HTTP RPC failed: ${redactSecrets(error instanceof Error ? error.message : String(error))}`);
      sendJson(response, 200, {
        id,
        ok: false,
        error: { code: 'execution_failed', message: 'Host RPC execution failed' },
      }, origin);
    }
  }
}
