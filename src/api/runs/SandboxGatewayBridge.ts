import { createServer, request as httpRequest, type IncomingHttpHeaders, type IncomingMessage, type ServerResponse } from 'node:http';
import { request as httpsRequest } from 'node:https';
import type { Socket } from 'node:net';
import { rm } from 'node:fs/promises';

/**
 * Inference endpoints a sandboxed Agent loop may call, relative to the
 * gateway's runtime base (`…/v1`). Everything else on the gateway origin —
 * Pod resources, device and admin routes — is refused at the bridge.
 */
export const SANDBOX_GATEWAY_ROUTES: readonly string[] = Object.freeze([
  '/chat/completions',
  '/responses',
  '/messages',
  '/embeddings',
  '/models',
]);

const HOP_BY_HOP = new Set([
  'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailer',
  'transfer-encoding', 'upgrade', 'host',
]);

export interface SandboxGatewayBridge {
  /** The only network endpoint the sandbox receives. */
  socketPath: string;
  close(): Promise<void>;
}

/** Whether `path` (with optional query) is an allowlisted inference route under `basePath`. */
export function isSandboxGatewayRoute(path: string, basePath: string): boolean {
  const pathname = path.split('?')[0] ?? '';
  if (/%2e|%2f|%5c|\/\.\.?(?:\/|$)/iu.test(pathname)) return false;
  const base = basePath.replace(/\/+$/u, '');
  if (!pathname.startsWith(`${base}/`)) return false;
  const route = pathname.slice(base.length);
  return SANDBOX_GATEWAY_ROUTES.some(allowed => route === allowed || route.startsWith(`${allowed}/`));
}

function forwardedHeaders(headers: IncomingHttpHeaders, host?: string): Record<string, string | string[]> {
  const result: Record<string, string | string[]> = host ? { host } : {};
  for (const [name, value] of Object.entries(headers)) {
    if (value !== undefined && !HOP_BY_HOP.has(name.toLowerCase())) result[name] = value;
  }
  return result;
}

/**
 * Open a per-Run Unix-socket forwarder to the inference gateway.
 *
 * The sandbox runs in its own network namespace (bubblewrap `--unshare-net`)
 * or under a Seatbelt `deny network*` profile, so it cannot open any TCP
 * connection: not to internal hosts, cloud metadata, the database or Redis.
 * Its single route out is this socket, and the bridge forwards only the
 * allowlisted inference paths to the one configured gateway target. The
 * caller owns the directory and removes it with the Run.
 */
export async function openSandboxGatewayBridge(options: {
  /** Runtime gateway base the worker would otherwise call, e.g. `http://127.0.0.1:3101/v1`. */
  targetBaseUrl: string;
  /** When the gateway itself listens on a Unix socket, forward there instead of TCP. */
  targetSocketPath?: string;
  socketPath: string;
}): Promise<SandboxGatewayBridge> {
  const target = new URL(options.targetBaseUrl);
  // A gateway socket speaks plain HTTP whatever its canonical origin's scheme (as the socket shim does).
  const send = target.protocol === 'https:' && !options.targetSocketPath ? httpsRequest : httpRequest;
  const sockets = new Set<Socket>();
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const path = req.url ?? '/';
    if (!isSandboxGatewayRoute(path, target.pathname)) {
      res.writeHead(403, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'Route not available to sandboxed Runs' }));
      req.resume();
      return;
    }
    const upstream = send({
      ...(options.targetSocketPath
        ? { socketPath: options.targetSocketPath }
        : { protocol: target.protocol, hostname: target.hostname, port: target.port || undefined }),
      method: req.method,
      path,
      headers: forwardedHeaders(req.headers, target.host),
    }, (response) => {
      res.writeHead(response.statusCode ?? 502, forwardedHeaders(response.headers));
      response.pipe(res);
    });
    upstream.on('error', () => {
      if (!res.headersSent) res.writeHead(502, { 'content-type': 'application/json' });
      res.end(res.headersSent ? undefined : JSON.stringify({ error: 'Inference gateway unavailable' }));
    });
    req.on('aborted', () => upstream.destroy());
    req.pipe(upstream);
  });
  server.on('connection', (socket: Socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.socketPath, () => {
      server.off('error', reject);
      resolve();
    });
  });
  let closed: Promise<void> | undefined;
  return {
    socketPath: options.socketPath,
    close: () => closed ??= (async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>(resolve => server.close(() => resolve()));
      await rm(options.socketPath, { force: true });
    })(),
  };
}
