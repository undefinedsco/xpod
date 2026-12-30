import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { once } from 'node:events';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

/**
 * A loopback address that serves one native executor Run.
 *
 * Invocation credentials deliberately live for minutes while a Run can take
 * hours. The executor therefore never receives one: it gets this address and a
 * random token that only this relay accepts. The relay asks for a current
 * invocation credential on every request, so a revoked grant stops the next
 * request, and closing the Run closes the address.
 */
export interface RunRelay {
  /** `http://127.0.0.1:<port>` */
  readonly origin: string;
  /** Only this relay accepts the token. It is not a Gateway or Pod credential. */
  readonly token: string;
  close(): Promise<void>;
}

export interface RunInvocation {
  baseUrl?: string;
  apiKey?: string;
}

export interface RunRelayOptions {
  /** The path below the invocation's `baseUrl` for an allowed request. Anything else is refused before a credential is issued. */
  route(method: string, url: string): string | undefined;
  /** Tells the agent what this address does serve. */
  refusal: string;
  maxRequestBytes: number;
  /** Added to every forwarded request. */
  headers?: Readonly<Record<string, string>>;
  /**
   * Re-resolves the current grant and issues (or reuses) a short-lived invocation credential.
   * Returning nothing means the grant is gone; throwing means it could not be checked right now.
   */
  issue(signal: AbortSignal): Promise<RunInvocation | undefined>;
  signal: AbortSignal;
  fetch?: typeof fetch;
}

export const INVOCATION_TOKEN_PREFIX = 'xpod_inv_v1.';
const RESPONSE_HEADERS = [ 'content-type', 'retry-after', 'x-xpod-sparql-scope', 'x-xpod-sparql-truncated' ];

export async function openRunRelay(options: RunRelayOptions): Promise<RunRelay> {
  options.signal.throwIfAborted();
  const token = randomBytes(32).toString('base64url');
  const closing = new AbortController();
  const signal = AbortSignal.any([ options.signal, closing.signal ]);
  const server = createServer((request, response) => {
    void relay(request, response, { ...options, token, signal }).catch(() => {
      if (response.headersSent) response.destroy();
      else refuse(response, 502, 'gateway_unavailable', 'The Xpod Gateway could not be reached');
    });
  });
  // Reasoning can hold a response open far longer than the Node defaults.
  server.requestTimeout = 0;
  server.timeout = 0;
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');

  let closed: Promise<void> | undefined;
  const close = (): Promise<void> => closed ??= new Promise((resolve) => {
    options.signal.removeEventListener('abort', close);
    closing.abort();
    server.close(() => resolve());
    server.closeAllConnections();
  });
  options.signal.addEventListener('abort', close, { once: true });
  if (options.signal.aborted) {
    await close();
    options.signal.throwIfAborted();
  }
  const { port } = server.address() as AddressInfo;
  return { origin: `http://127.0.0.1:${port}`, token, close };
}

async function relay(request: IncomingMessage, response: ServerResponse,
  options: RunRelayOptions & { token: string }): Promise<void> {
  if (!authorized(request.headers.authorization, options.token)) {
    refuse(response, 401, 'unauthorized', 'This address serves one Xpod Run');
    return;
  }
  const method = request.method ?? 'GET';
  const route = options.route(method, request.url ?? '/');
  if (route === undefined) {
    refuse(response, 404, 'not_found', options.refusal);
    return;
  }

  const disconnected = new AbortController();
  response.once('close', () => disconnected.abort());
  const signal = AbortSignal.any([ options.signal, disconnected.signal ]);
  const body = method === 'GET' ? undefined : await readBody(request, options.maxRequestBytes);
  if (body === null) {
    refuse(response, 413, 'request_too_large', 'The request is too large');
    return;
  }

  // Never forward anything but a scoped invocation credential.
  let invocation: RunInvocation | undefined;
  try {
    invocation = await options.issue(signal);
  } catch {
    signal.throwIfAborted();
    // An identity or Pod outage is retryable; only a missing grant is final.
    refuse(response, 503, 'gateway_unavailable', 'The device authorization could not be checked; try again');
    return;
  }
  signal.throwIfAborted();
  if (!invocation?.baseUrl || !invocation.apiKey?.startsWith(INVOCATION_TOKEN_PREFIX)) {
    refuse(response, 403, 'grant_unavailable', 'The device authorization for this Run is no longer available');
    return;
  }
  const upstream = await (options.fetch ?? fetch)(`${invocation.baseUrl.replace(/\/+$/u, '')}${route}`, {
    method,
    headers: {
      ...options.headers,
      authorization: `Bearer ${invocation.apiKey}`,
      accept: request.headers.accept ?? 'application/json',
      ...(body && { 'content-type': request.headers['content-type'] ?? 'application/json' }),
    },
    body,
    signal,
    redirect: 'error',
    // Bun otherwise ends a quiet reasoning stream after five minutes; the Gateway owns liveness.
    ...{ timeout: false },
  } as RequestInit);

  const headers: Record<string, string> = {};
  for (const name of RESPONSE_HEADERS) {
    const value = upstream.headers.get(name);
    if (value) headers[name] = value;
  }
  response.writeHead(upstream.status, headers);
  response.flushHeaders();
  if (upstream.body) {
    for await (const chunk of upstream.body as unknown as AsyncIterable<Uint8Array>) {
      if (!response.write(chunk)) await once(response, 'drain', { signal });
    }
  }
  response.end();
}

function authorized(header: string | undefined, token: string): boolean {
  const supplied = createHash('sha256').update(header ?? '').digest();
  return timingSafeEqual(supplied, createHash('sha256').update(`Bearer ${token}`).digest());
}

async function readBody(request: IncomingMessage, limit: number): Promise<Buffer | null> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > limit) return null;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

function refuse(response: ServerResponse, status: number, code: string, message: string): void {
  response.writeHead(status, { 'content-type': 'application/json', connection: 'close' });
  response.end(JSON.stringify({ error: { code, type: code, message } }));
}
