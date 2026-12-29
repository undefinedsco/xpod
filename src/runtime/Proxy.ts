import httpProxy from 'http-proxy';
import http from 'http';
import { isIP } from 'node:net';
import type { Duplex } from 'node:stream';
import { getLoggerFor } from 'global-logger-factory';
import type { Supervisor } from '../supervisor/Supervisor';
import { nodeRuntimeHost } from './host/node/NodeRuntimeHost';
import type { RuntimeHost, RuntimeListenEndpoint } from './host/types';
import {
  createGatewayAdminProxyHeaders,
  GATEWAY_ADMIN_PROXY_HEADERS,
  GATEWAY_ADMIN_PROXY_LOOPBACK_HEADER,
  isLoopbackRemoteAddress,
  stripGatewayAdminProxyHeaders,
  verifyGatewayAdminProxyHeaders,
} from './GatewayAdminProxyAuth';
import { BunNativeUpgradeRelay } from './upgrade/BunNativeUpgradeRelay';
import { isXpodProductPath } from '../shared/xpod-route-policy';
import { podDeletionRouteName } from '../provision/PodDeletionRoute';

type InterceptedRequest = http.IncomingMessage & { __xpodInspectRootMutation?: boolean };

interface RootMutationForbiddenBody {
  name: 'ForbiddenHttpError';
  message: string;
  statusCode: 403;
  errorCode: 'H403';
  details: { cause: 'root-container-write' };
}

// CORS configuration matching CSS CorsHandler defaults
const CORS_CONFIG = {
  methods: ['GET', 'HEAD', 'OPTIONS', 'POST', 'PUT', 'PATCH', 'DELETE'],
  credentials: true,
  allowedHeaders: [
    'Authorization', 'Content-Type', 'Accept', 'DPoP', 'Origin',
    'X-Requested-With', 'If-Match', 'If-None-Match', 'Slug', 'Link',
    'X-Xpod-Canonical-Url', 'X-Xpod-Canonical-Origin', 'X-Xpod-Canonical-Host',
    'X-Xpod-Local-Route-Url',
  ],
  exposedHeaders: [
    'Accept-Patch', 'Accept-Post', 'Accept-Put', 'Allow', 'Content-Range',
    'ETag', 'Last-Modified', 'Link', 'Location', 'Updates-Via',
    'WAC-Allow', 'Www-Authenticate', 'X-Request-Id',
  ],
};

/**
 * Grace period (ms) for the listener to report a clean close; see `closeServer`.
 */
const SERVER_CLOSE_GRACE_MS = 2_000;

const SOLID_LOCAL_ROUTE_CANONICAL_URL_HEADER = 'x-xpod-canonical-url';
const SOLID_LOCAL_ROUTE_CANONICAL_ORIGIN_HEADER = 'x-xpod-canonical-origin';
const SOLID_LOCAL_ROUTE_CANONICAL_HOST_HEADER = 'x-xpod-canonical-host';
const SOLID_LOCAL_ROUTE_LOCAL_URL_HEADER = 'x-xpod-local-route-url';
const SOLID_LOCAL_ROUTE_HEADERS = [
  SOLID_LOCAL_ROUTE_CANONICAL_URL_HEADER,
  SOLID_LOCAL_ROUTE_CANONICAL_ORIGIN_HEADER,
  SOLID_LOCAL_ROUTE_CANONICAL_HOST_HEADER,
  SOLID_LOCAL_ROUTE_LOCAL_URL_HEADER,
] as const;

/**
 * Relays a premature downstream disconnect to the outbound request that
 * `http-proxy` opened for it.
 *
 * `http-proxy` only forwards a client abort while the upload is incomplete
 * (`IncomingMessage.aborted`) and only destroys the upstream response once
 * headers arrived (`proxyRes`). A client that closes after a complete upload
 * but before the upstream answered therefore used to leave the outbound
 * request - and the provider stream behind it - open.
 */
class DownstreamDisconnect {
  private readonly downstream: http.ServerResponse;
  private outboundRequest?: http.ClientRequest;
  private upstreamResponse?: http.IncomingMessage;
  /** Downstream closed before its response was fully flushed. */
  private premature = false;
  private settled = false;
  private readonly handleClose = (): void => this.onDownstreamClose();
  private readonly handleFinish = (): void => this.dispose();

  public constructor(downstream: http.ServerResponse) {
    this.downstream = downstream;
    downstream.once('close', this.handleClose);
    downstream.once('finish', this.handleFinish);
    // A disconnect can beat the first `proxyReq`/`proxyRes` hook.
    if (downstream.destroyed) this.onDownstreamClose();
  }

  /** Called from the proxy's `proxyReq` hook, before any response exists. */
  public attachOutboundRequest(outboundRequest: http.ClientRequest): void {
    this.outboundRequest = outboundRequest;
    if (this.premature) this.abortOutbound();
  }

  /** Fallback for requests whose `proxyReq` event `http-proxy` skipped. */
  public attachUpstreamResponse(upstreamResponse: http.IncomingMessage): void {
    this.upstreamResponse = upstreamResponse;
    if (this.premature) this.abortOutbound();
  }

  /** Removes downstream listeners; safe to call repeatedly and on success. */
  public dispose(): void {
    if (this.settled) return;
    this.settled = true;
    this.downstream.off('close', this.handleClose);
    this.downstream.off('finish', this.handleFinish);
  }

  private onDownstreamClose(): void {
    // Node emits `close` after a normal end too; only a close before the
    // response was fully flushed is a premature client disconnect. Bun also
    // reports `writableFinished` for an ordinary completed response.
    if (this.downstream.writableFinished || this.downstream.writableEnded) {
      this.dispose();
      return;
    }
    this.premature = true;
    this.abortOutbound();
    this.dispose();
  }

  private abortOutbound(): void {
    // Destroying the outbound request closes its socket in both Node and Bun,
    // including the interval before upstream headers existed. The upstream
    // response is a fallback for connections that never emitted `proxyReq`.
    const outbound = this.outboundRequest;
    if (outbound && !outbound.destroyed) {
      outbound.destroy();
      return;
    }
    if (this.upstreamResponse && !this.upstreamResponse.destroyed) {
      this.upstreamResponse.destroy();
    }
  }
}

export class GatewayProxy {
  private readonly logger = getLoggerFor(this);
  private proxy: httpProxy;
  private readonly proxyResponses = new WeakMap<http.IncomingMessage, http.IncomingMessage>();
  /** Downstream disconnect relay for each in-flight proxied request. */
  private readonly downstreamDisconnects = new WeakMap<http.IncomingMessage, DownstreamDisconnect>();
  private server: http.Server;
  private targets: { css?: GatewayProxyTarget; api?: GatewayProxyTarget } = {};
  private readonly runtimeHost: RuntimeHost;
  private readonly listenEndpoint: RuntimeListenEndpoint;
  private readonly exitOnStop: boolean;
  private readonly shutdownHandler?: () => Promise<void>;
  private readonly baseUrl?: string;
  private readonly internalAdminAuthSecret?: string;
  private readonly clientRemoteAddressResolver?: (req: http.IncomingMessage) => string | undefined;
  /**
   * Upgrade relay for runtimes whose HTTP server cannot expose the raw upgraded
   * socket (Bun). `undefined` keeps the byte-level `http-proxy` relay.
   */
  private readonly nativeUpgradeRelay?: BunNativeUpgradeRelay;
  /** Sockets created by `upgrade` events, dropped on shutdown. */
  private readonly upgradeSockets = new Set<Duplex>();
  /**
   * Loopback-only listener used as the origin of everything that forwards remote
   * traffic to this Gateway (managed tunnels, P2P data plane). Requests accepted
   * there are never treated as local, so a forwarded request cannot inherit the
   * trust that a real local client has.
   */
  private readonly ingressPort?: number;
  private ingressServer?: http.Server;
  private startupFailed = false;
  private readonly requireCloseCompletion: boolean;
  private readonly listenerClosures = new Map<http.Server, Promise<void>>();
  private readonly ownedListeners = new Set<http.Server>();

  constructor(
    port: number | undefined,
    private supervisor: Supervisor,
    bindHost = '0.0.0.0',
    options: GatewayProxyOptions = {},
  ) {
    this.runtimeHost = options.runtimeHost ?? nodeRuntimeHost;
    this.listenEndpoint = options.listenEndpoint ?? this.runtimeHost.createListenEndpoint({
      port,
      host: bindHost,
      socketPath: options.socketPath,
    });
    this.exitOnStop = options.exitOnStop ?? false;
    this.requireCloseCompletion = options.requireCloseCompletion ?? false;
    this.shutdownHandler = options.shutdownHandler;
    this.baseUrl = options.baseUrl;
    this.internalAdminAuthSecret = options.internalAdminAuthSecret;
    this.clientRemoteAddressResolver = options.clientRemoteAddressResolver;
    this.ingressPort = options.ingressPort;
    this.proxy = httpProxy.createProxyServer({
      xfwd: true,
    });

    this.proxy.on('error', (err, req, res) => this.handleProxyError(err, req, res));

    // `http-proxy` only exposes the outbound request through this hook. Track it
    // so a disconnect before the upstream answers still closes that resource.
    this.proxy.on('proxyReq', (proxyReq, req) => {
      this.downstreamDisconnects.get(req)?.attachOutboundRequest(proxyReq);
    });

    this.proxy.on('proxyRes', (proxyRes, req, res) => {
      this.proxyResponses.set(req, proxyRes);
      const outgoing = res as http.ServerResponse;
      const disconnect = this.downstreamDisconnects.get(req);
      // Safety net for the response phase: should `http-proxy` ever skip its
      // `proxyReq` hook again, the relay can still abort the upstream stream.
      disconnect?.attachUpstreamResponse(proxyRes);
      proxyRes.once('close', () => {
        this.proxyResponses.delete(req);
        disconnect?.dispose();
      });
      proxyRes.once('error', (err) => this.handleProxyError(err, req, res));
      this.normalizeProxiedCorsHeaders(req, proxyRes);
      this.sanitizeProxyResponseHeaders(req, proxyRes);
      const interceptedRequest = req as InterceptedRequest;
      if (!interceptedRequest.__xpodInspectRootMutation || outgoing.headersSent) {
        return;
      }

      const chunks: Buffer[] = [];
      proxyRes.on('data', (chunk) => {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      });
      proxyRes.on('end', () => {
        const originalBody = Buffer.concat(chunks);
        const rewritten = this.normalizeRootMutationProxyResponse(proxyRes, originalBody);
        outgoing.writeHead(rewritten.statusCode, rewritten.headers);
        outgoing.end(rewritten.body);
      });
    });

    this.server = this.createListener(false);
    if (this.ingressPort !== undefined) {
      this.ingressServer = this.createListener(true);
    }

    if (options.nativeUpgradeRelay ?? isBunRuntime()) {
      this.nativeUpgradeRelay = new BunNativeUpgradeRelay({
        logger: this.logger,
        fallback: (req, socket, head, target) => this.relayUpgradeWithHttpProxy(req, socket, head, target),
      });
    }
  }

  private handleProxyError(err: Error, req: http.IncomingMessage, res: http.ServerResponse | Duplex): void {
    this.logger.error('Proxy error:', err);
    this.downstreamDisconnects.get(req)?.dispose();
    if (!res || !('writeHead' in res)) return;
    // http-proxy copies headers before piping data. A parser error can arrive
    // between those steps, so terminate that stream before writing a new body.
    const upstream = this.proxyResponses.get(req);
    this.proxyResponses.delete(req);
    upstream?.unpipe(res);
    upstream?.destroy();
    if (res.writableEnded || res.destroyed) return;
    if (res.headersSent) {
      res.destroy();
      return;
    }
    const body = Buffer.from(JSON.stringify({ error: 'Service Unavailable', details: err.message }));
    res.removeHeader('Content-Length');
    res.removeHeader('Transfer-Encoding');
    res.removeHeader('Content-Encoding');
    res.writeHead(502, { 'Content-Type': 'application/json', 'Content-Length': String(body.byteLength) });
    res.end(body);
  }

  /**
   * Builds one HTTP listener plus its WebSocket routing.
   *
   * `untrustedIngress` marks the listener that tunnels and the P2P data plane
   * connect to; see `ingressPort`.
   */
  private createListener(untrustedIngress: boolean): http.Server {
    const server = http.createServer((req, res) => this.handleRequest(req, res, untrustedIngress));

    server.on('upgrade', (req, socket, head) => {
      this.trackUpgradeSocket(socket);
      const target = this.resolveUpgradeTarget(req);
      if (!target) {
        if (this.isApiUpgrade(req)) {
          socket.end('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
        } else {
          socket.destroy();
        }
        return;
      }
      if (this.nativeUpgradeRelay) {
        this.nativeUpgradeRelay.handle(req, socket, head, target);
        return;
      }
      this.relayUpgradeWithHttpProxy(req, socket, head, target);
    });

    return server;
  }

  /**
   * Upgraded sockets outlive the HTTP request that created them; they are
   * tracked so shutdown can drop them instead of waiting for a long lived
   * notification channel to end on its own.
   */
  private trackUpgradeSocket(socket: Duplex): void {
    this.upgradeSockets.add(socket);
    socket.once('close', () => {
      this.upgradeSockets.delete(socket);
    });
  }

  /**
   * Picks the internal service that owns an upgrade path.
   *
   * `/ws/*` and the device notification multiplex live on the API server; every
   * other upgrade (Solid notification channels, edge node tunnels) goes to CSS.
   */
  private resolveUpgradeTarget(req: http.IncomingMessage): GatewayProxyTarget | undefined {
    return this.isApiUpgrade(req) ? this.targets.api : this.targets.css;
  }

  private isApiUpgrade(req: http.IncomingMessage): boolean {
    const pathname = this.pathnameFromRequestUrl(req.url ?? '/');
    return pathname.startsWith('/ws/') || pathname.startsWith('/v1/notifications/ws')
      || this.isApiWebProductPath(pathname) || this.shouldRouteToApi(pathname, req.method)
      || (podDeletionRouteName(req.method, pathname) === undefined && this.isApiHost(req.headers.host));
  }

  private relayUpgradeWithHttpProxy(
    req: http.IncomingMessage,
    socket: Duplex,
    head: Buffer,
    target: GatewayProxyTarget,
  ): void {
    this.proxy.ws(req, socket, head, { target: this.toProxyTarget(target) as any });
  }

  public setTargets(targets: { css?: string | GatewayProxyTarget; api?: string | GatewayProxyTarget }): void {
    this.targets = {
      css: this.normalizeTarget(targets.css),
      api: this.normalizeTarget(targets.api),
    };
  }

  public async start(): Promise<void> {
    try {
      await this.runtimeHost.listen(this.server, this.listenEndpoint);
      this.ownedListeners.add(this.server);
      this.logger.info(`Listening on ${this.runtimeHost.formatListenEndpoint(this.listenEndpoint)}`);
      if (this.ingressServer) {
        await this.runtimeHost.listen(this.ingressServer, this.ingressListenEndpoint());
        this.ownedListeners.add(this.ingressServer);
        this.logger.info(`Ingress listener on 127.0.0.1:${this.ingressPort} (never local)`);
      }
    } catch (error) {
      // The runner has not returned this owner to XpodRuntime yet. Close its
      // resources here before a test/runtime caller considers another start.
      this.startupFailed = true;
      try { await this.stop(); }
      catch (cleanupError) {
        // Keep both errors without exposing an EADDRINUSE cause/message as a
        // retryable port conflict when cleanup completion is unknown.
        throw new AggregateError([ error, cleanupError ], 'Gateway startup cleanup did not complete');
      }
      throw error;
    }
  }

  public async stop(): Promise<void> {
    this.nativeUpgradeRelay?.close();
    // Upgraded connections never end on their own, so `server.close()` would
    // otherwise wait for an idle notification channel to time out.
    for (const socket of [ ...this.upgradeSockets ]) {
      socket.destroy();
    }
    this.upgradeSockets.clear();
    this.proxy.close();
    const closures = [ this.closeServer(this.server, this.listenEndpoint) ];
    if (this.ingressServer) closures.push(this.closeServer(this.ingressServer, this.ingressListenEndpoint()));
    const results = await Promise.allSettled(closures);
    const errors = results.flatMap(result => result.status === 'rejected' ? [result.reason] : []);
    if (errors.length === 1) throw errors[0];
    if (errors.length > 1) throw new AggregateError(errors, 'Gateway listener cleanup did not complete');
  }

  /**
   * Closes the listener with a bounded wait.
   *
   * The listening socket stops accepting as soon as `close()` is called, but
   * the callback waits for every connection to end. Node keeps upgraded sockets
   * counted until they are destroyed (done above); Bun additionally never calls
   * back once a WebSocket was closed from the server side
   * (oven-sh/bun#28396), so waiting forever would block gateway restarts.
   */
  private async closeServer(server: http.Server, endpoint: RuntimeListenEndpoint): Promise<void> {
    // A listener whose bind failed owns no listening socket. Calling close on
    // it would report ERR_SERVER_NOT_RUNNING and hide the startup error.
    if (server.listening === false && !this.ownedListeners.has(server) && !this.listenerClosures.has(server)) return;
    this.ownedListeners.add(server);
    let closing = this.listenerClosures.get(server);
    if (!closing) {
      closing = Promise.resolve().then(() => this.runtimeHost.close(server, endpoint));
      this.listenerClosures.set(server, closing);
      void closing.catch(() => { this.listenerClosures.delete(server); });
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    let timedOut: boolean;
    try {
      timedOut = await Promise.race([
        closing.then(() => false),
        new Promise<boolean>((resolve) => {
          timer = setTimeout(() => resolve(true), SERVER_CLOSE_GRACE_MS);
          timer.unref?.();
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
    if (timedOut) {
      if (this.startupFailed || this.requireCloseCompletion) {
        void closing.catch(() => undefined);
        throw new Error('Gateway listener close completion is unknown');
      }
      this.logger.warn(`Gateway server did not report a clean close within ${SERVER_CLOSE_GRACE_MS}ms; continuing shutdown`);
      void closing.catch(() => undefined);
    }
  }

  private ingressListenEndpoint(): RuntimeListenEndpoint {
    return this.runtimeHost.createListenEndpoint({ port: this.ingressPort, host: '127.0.0.1' });
  }

  private handleRequest(req: http.IncomingMessage, res: http.ServerResponse, untrustedIngress = false): void {
    const url = req.url ?? '/';
    // Route matching must ignore the query string: OIDC callbacks and other
    // product URLs arrive as `/ai-connections?code=...`, and exact-path
    // comparisons against req.url would otherwise fall through to CSS and 401.
    const pathname = url.split('?')[0];
    if (pathname.startsWith('/internal/notifications/')) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Not Found' }));
      return;
    }
    const origin = req.headers.origin;
    const originalRemoteAddress = this.clientRemoteAddressResolver?.(req) ?? req.socket.remoteAddress;
    // A loopback peer address only proves the connection came from this machine: tunnels and
    // the P2P data plane terminate here too. Forwarded-for is what separates them - a local
    // dev proxy forwards this machine's address, while a provider edge appends the address it
    // saw, so a request whose right-most forwarder is not loopback came from outside and is
    // never local, whatever its peer address or headers say.
    const originalClientLoopback = !untrustedIngress
      && !forwardedFromOutside(req)
      && isLoopbackRemoteAddress(originalRemoteAddress);
    stripGatewayAdminProxyHeaders(req.headers);

    // Store public host for routing before any CSS canonical-host rewrites.
    // External gateways pass the original domain through X-Forwarded-Host;
    // direct/local requests use Host.
    const originalHost = this.firstHeaderValue(req.headers['x-forwarded-host']) ?? req.headers.host;
    const originalProto = this.firstHeaderValue(req.headers['x-forwarded-proto'])?.split(',')[0]?.trim();
    const localCanonicalHost = originalClientLoopback
      ? this.firstHeaderValue(req.headers['x-xpod-canonical-host'])
      : undefined;
    const localCanonicalProto = originalClientLoopback
      ? this.firstHeaderValue(req.headers['x-xpod-canonical-origin'])?.split(':', 1)[0] ?? originalProto
      : undefined;
    const podDeletion = podDeletionRouteName(req.method, url) !== undefined;
    const apiHost = !podDeletion && this.isApiHost(originalHost);
    const apiPath = this.shouldRouteToApi(pathname, req.method);
    const agentInvocationRequest = this.isAgentInvocationAuthorization(req.headers.authorization);
    const clientCanonicalUrl = originalClientLoopback
      ? this.firstHeaderValue(req.headers[SOLID_LOCAL_ROUTE_CANONICAL_URL_HEADER])
      : undefined;
    const clientCanonicalOrigin = originalClientLoopback
      ? this.firstHeaderValue(req.headers[SOLID_LOCAL_ROUTE_CANONICAL_ORIGIN_HEADER])
      : undefined;
    const clientLocalRouteUrl = originalClientLoopback
      ? this.localRouteUrlFromRequest(originalHost, url)
      : undefined;
    this.stripSolidLocalRouteHeaders(req.headers);
    if (originalClientLoopback && localCanonicalHost) {
      req.headers[SOLID_LOCAL_ROUTE_CANONICAL_HOST_HEADER] = localCanonicalHost;
      if (clientCanonicalUrl) {
        req.headers[SOLID_LOCAL_ROUTE_CANONICAL_URL_HEADER] = clientCanonicalUrl;
      }
      if (clientCanonicalOrigin) {
        req.headers[SOLID_LOCAL_ROUTE_CANONICAL_ORIGIN_HEADER] = clientCanonicalOrigin;
      }
      if (clientLocalRouteUrl) {
        req.headers[SOLID_LOCAL_ROUTE_LOCAL_URL_HEADER] = clientLocalRouteUrl;
      }
    }

    // Set x-forwarded-proto based on CSS_BASE_URL
    const baseUrl = this.baseUrl ?? process.env.CSS_BASE_URL ?? '';
    if (baseUrl.startsWith('https')) {
      req.headers['x-forwarded-proto'] = 'https';
    }

    // API requests (and scoped agent invocation Pod proxy requests) keep their
    // signed ingress origin, including single-origin /api and /v1 clients.
    // CSS canonicalization must not change the DPoP htu.
    if (apiHost || apiPath || (agentInvocationRequest && !pathname.startsWith('/service/'))) {
      if (originalHost) {
        req.headers.host = originalHost;
        req.headers['x-forwarded-host'] = originalHost;
      }
      req.headers['x-forwarded-proto'] = originalProto || (apiHost && baseUrl.startsWith('https') ? 'https' : 'http');
    } else if (localCanonicalHost) {
      req.headers.host = localCanonicalHost;
      req.headers['x-forwarded-host'] = localCanonicalHost;
      req.headers['x-forwarded-proto'] = localCanonicalProto || 'https';
    } else if (baseUrl) {
      try {
        const parsedBaseUrl = new URL(baseUrl);
        req.headers.host = parsedBaseUrl.host;
        req.headers['x-forwarded-host'] = parsedBaseUrl.host;
        if (clientLocalRouteUrl) {
          // Ordinary local Account requests have no SDK routing headers. When
          // the Gateway canonicalizes their host, preserve the original URL
          // for CSS to verify the same DPoP proof, just as for an SDK route.
          // Derive all route metadata here; incoming route headers were stripped.
          req.headers[SOLID_LOCAL_ROUTE_CANONICAL_URL_HEADER] = new URL(url, parsedBaseUrl.origin).href;
          req.headers[SOLID_LOCAL_ROUTE_CANONICAL_ORIGIN_HEADER] = parsedBaseUrl.origin;
          req.headers[SOLID_LOCAL_ROUTE_CANONICAL_HOST_HEADER] = parsedBaseUrl.host;
          req.headers[SOLID_LOCAL_ROUTE_LOCAL_URL_HEADER] = clientLocalRouteUrl;
        }
      } catch {
        if (!req.headers['x-forwarded-host']) {
          req.headers['x-forwarded-host'] = originalHost;
        }
      }
    } else if (!req.headers['x-forwarded-host']) {
      req.headers['x-forwarded-host'] = originalHost;
    }

    this.logger.debug(
      `${req.method} ${url} x-forwarded-proto=${req.headers['x-forwarded-proto']} x-forwarded-host=${req.headers['x-forwarded-host']} host=${req.headers.host}`,
    );

    // 1. Internal service endpoints
    if (pathname.startsWith('/service/')) {
      if (req.method === 'OPTIONS') {
        this.handleCorsPreflightRequest(res, origin);
        return;
      }
      if (origin) {
        this.addCorsHeaders(res, origin);
      }
      void this.handleInternalApi(req, res, this.hasOperatorAuthority(req, originalClientLoopback));
      return;
    }

    // 2. API Server Routing.
    // Public API is selected by host (`api.<domain>`), not by adding an `/api`
    // path prefix to the IdP/Pod host. Path-based routing remains for local/dev
    // single-origin clients and existing legacy endpoints.

    // API-owned routes remain API-owned when that capability is unavailable.
    if (this.isApiWebProductPath(pathname) || apiHost || apiPath) {
      if (!this.targets.api) {
        res.writeHead(503);
        res.end('API Service Not Available');
        return;
      }
      this.applyInternalAdminProxyHeaders(req, originalClientLoopback);
      this.forwardToTarget(req, res, this.targets.api);
      return;
    }

    // 2b. Scoped agent invocation tokens (`Bearer xpod_inv_v1.*`) targeting
    // Solid Pod URLs are routed to the API server's PodInvocationProxyHandler
    // so CSS never receives unverified agent invocation tokens directly.
    // Never attach internal admin proxy attestation headers to untrusted agent traffic.
    if (agentInvocationRequest) {
      if (this.targets.api) {
        this.forwardToTarget(req, res, this.targets.api);
      } else {
        res.writeHead(503);
        res.end('API Service Not Available');
      }
      return;
    }

    // 3. CSS Routing (Default)
    if (this.targets.css) {
      if (this.shouldRejectRootResourceMutation(req)) {
        this.writeRootMutationForbidden(res);
        return;
      }

      const interceptedRequest = req as InterceptedRequest;
      interceptedRequest.__xpodInspectRootMutation = this.shouldInspectRootMutation(req);
      if (req.headers[SOLID_LOCAL_ROUTE_LOCAL_URL_HEADER] && req.headers[SOLID_LOCAL_ROUTE_CANONICAL_URL_HEADER]) {
        // Unix-socket CSS peers have no IP address. Attest the original local
        // transport using the existing internal signature; CSS still verifies
        // the user's DPoP proof against the actual ingress URL.
        this.applyInternalAdminProxyHeaders(req, originalClientLoopback);
      }
      this.forwardToTarget(req, res, this.targets.css, interceptedRequest.__xpodInspectRootMutation
        ? { selfHandleResponse: true }
        : {});
    } else {
      res.writeHead(503);
      res.end('CSS Service Not Available');
    }
  }

  private isAgentInvocationAuthorization(authorization: string | string[] | undefined): boolean {
    const value = this.firstHeaderValue(authorization);
    if (!value || !value.startsWith('Bearer ')) {
      return false;
    }
    return value.slice(7).trim().startsWith('xpod_inv_v1.');
  }

  /**
   * Starts a proxied request and arms the downstream disconnect relay.
   *
   * The relay is created before `proxy.web` so a client that closes while the
   * outbound request is still connecting cannot race past the listener.
   */
  private forwardToTarget(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    target: GatewayProxyTarget,
    options: httpProxy.ServerOptions = {},
  ): void {
    this.stripSatisfiedExpectation(req.headers);
    this.downstreamDisconnects.set(req, new DownstreamDisconnect(res));
    this.proxy.web(req, res, { ...options, target: this.toProxyTarget(target) as any } as any);
  }

  /**
   * Drops an `Expect: 100-continue` that this listener already satisfied.
   *
   * Node/Bun answer the interim `100 Continue` from the Gateway's own HTTP
   * server before the request handler runs, so the client is already uploading
   * and never waits on the upstream. Forwarding the header would only ask the
   * upstream for a second, now unobserved expectation - and `http-proxy` skips
   * its `proxyReq` hook whenever the outbound request carries `expect`, which
   * left the disconnect relay without the outbound request to close.
   */
  private stripSatisfiedExpectation(headers: http.IncomingHttpHeaders): void {
    const expectation = headers.expect;
    const value = Array.isArray(expectation) ? expectation.join(',') : expectation;
    if (value?.toLowerCase().includes('100-continue')) {
      delete headers.expect;
    }
  }

  private isApiWebProductPath(url: string): boolean {
    const pathname = this.pathnameFromRequestUrl(url);
    return isXpodProductPath(pathname)
      || pathname === '/auth/callback'
      || pathname === '/auth/callback/theme-init.js'
      || pathname === '/auth/callback/assets'
      || pathname.startsWith('/auth/callback/assets/');
  }

  private shouldRouteToApi(url: string, method?: string): boolean {
    if (podDeletionRouteName(method, url) !== undefined) { return false; }
    const pathname = this.pathnameFromRequestUrl(url);
    return pathname.startsWith('/v1/')
      || pathname.startsWith('/api/')
      || pathname.startsWith('/provision/')
      || pathname === '/.well-known/matrix/client'
      || pathname.startsWith('/_matrix/');
  }

  private pathnameFromRequestUrl(url: string): string {
    try {
      return new URL(url, 'http://xpod-gateway.invalid').pathname;
    } catch {
      return url.split('?', 1)[0] ?? '/';
    }
  }

  private applyInternalAdminProxyHeaders(req: http.IncomingMessage, originalClientLoopback: boolean): void {
    if (!this.internalAdminAuthSecret) {
      req.headers[GATEWAY_ADMIN_PROXY_LOOPBACK_HEADER] = originalClientLoopback ? '1' : '0';
      return;
    }
    Object.assign(req.headers, createGatewayAdminProxyHeaders({
      secret: this.internalAdminAuthSecret,
      method: req.method,
      url: req.url,
      originalClientLoopback,
    }));
  }

  private isApiHost(hostHeader: string | undefined): boolean {
    const host = this.normalizeHost(hostHeader);
    if (!host) {
      return false;
    }
    if (host.startsWith('api.') || host.startsWith('registry.')) {
      return true;
    }

    const configuredHosts = this.configuredApiHosts();
    return configuredHosts.includes(host);
  }

  private configuredApiHosts(): string[] {
    return [
      process.env.XPOD_PUBLIC_API_URL,
      process.env.XPOD_PUBLIC_REGISTRY_URL,
    ]
      .flatMap((value) => this.hostsFromUrlList(value))
      .filter((host): host is string => Boolean(host));
  }

  private hostsFromUrlList(value: string | undefined): Array<string | undefined> {
    if (!value) {
      return [];
    }
    return value.split(',').map((entry) => this.hostFromUrl(entry.trim()));
  }

  private hostFromUrl(value: string | undefined): string | undefined {
    if (!value) {
      return undefined;
    }
    try {
      return new URL(value).hostname.toLowerCase();
    } catch {
      return undefined;
    }
  }

  private normalizeHost(hostHeader: string | undefined): string | undefined {
    const host = this.firstHeaderValue(hostHeader)?.split(',')[0]?.trim();
    if (!host) {
      return undefined;
    }
    return host.replace(/:\d+$/, '').toLowerCase();
  }

  private firstHeaderValue(value: string | string[] | undefined): string | undefined {
    return Array.isArray(value) ? value[0] : value;
  }

  private stripSolidLocalRouteHeaders(headers: http.IncomingHttpHeaders): void {
    for (const header of SOLID_LOCAL_ROUTE_HEADERS) {
      delete headers[header];
    }
  }

  private localRouteUrlFromRequest(hostHeader: string | undefined, url: string): string | undefined {
    const host = this.firstHeaderValue(hostHeader);
    if (!host) {
      return undefined;
    }
    try {
      return new URL(url, `http://${host}`).toString();
    } catch {
      return undefined;
    }
  }

  private shouldInspectRootMutation(req: http.IncomingMessage): boolean {
    const method = (req.method ?? 'GET').toUpperCase();
    if (![ 'POST', 'PUT', 'PATCH', 'DELETE' ].includes(method)) {
      return false;
    }

    const pathname = new URL(req.url ?? '/', 'http://localhost').pathname;
    const segments = pathname.split('/').filter(Boolean);
    return segments.length === 1 && !segments[0].startsWith('.');
  }

  private shouldRejectRootResourceMutation(req: http.IncomingMessage): boolean {
    const method = (req.method ?? 'GET').toUpperCase();
    if (![ 'POST', 'PUT', 'PATCH', 'DELETE' ].includes(method)) {
      return false;
    }

    const pathname = new URL(req.url ?? '/', 'http://localhost').pathname;
    const segments = pathname.split('/').filter(Boolean);
    return segments.length === 1 && !segments[0].startsWith('.') && !pathname.endsWith('/');
  }

  private writeRootMutationForbidden(res: http.ServerResponse): void {
    const body = Buffer.from(JSON.stringify(this.createRootMutationForbiddenBody()));
    res.writeHead(403, {
      'Content-Type': 'application/json',
      'Content-Length': String(body.byteLength),
    });
    res.end(body);
  }

  private normalizeRootMutationProxyResponse(
    proxyRes: http.IncomingMessage,
    body: Buffer,
  ): { statusCode: number; headers: http.OutgoingHttpHeaders; body: Buffer } {
    const headers: http.OutgoingHttpHeaders = { ...proxyRes.headers };
    const statusCode = proxyRes.statusCode ?? 500;
    const contentType = typeof proxyRes.headers['content-type'] === 'string'
      ? proxyRes.headers['content-type']
      : Array.isArray(proxyRes.headers['content-type'])
        ? proxyRes.headers['content-type'][0] ?? ''
        : '';
    const bodyText = contentType.includes('application/json') ? body.toString('utf8') : '';

    if (
      statusCode === 500 &&
      bodyText.includes('Cannot obtain the parent of') &&
      bodyText.includes('because it is a root container')
    ) {
      const normalizedBody = Buffer.from(JSON.stringify(this.createRootMutationForbiddenBody()));
      delete headers['content-length'];
      delete headers['transfer-encoding'];
      headers['content-type'] = 'application/json';
      headers['content-length'] = String(normalizedBody.byteLength);
      return { statusCode: 403, headers, body: normalizedBody };
    }

    delete headers['transfer-encoding'];
    headers['content-length'] = String(body.byteLength);
    return { statusCode, headers, body };
  }

  private createRootMutationForbiddenBody(): RootMutationForbiddenBody {
    return {
      name: 'ForbiddenHttpError',
      message: 'Write to server root is not allowed.',
      statusCode: 403,
      errorCode: 'H403',
      details: { cause: 'root-container-write' },
    };
  }

  private sanitizeProxyResponseHeaders(req: http.IncomingMessage, proxyRes: http.IncomingMessage): void {
    const method = (req.method ?? 'GET').toUpperCase();
    const statusCode = proxyRes.statusCode ?? 200;
    const headers = proxyRes.headers as Record<string, string | string[] | undefined>;
    const transferEncoding = headers['transfer-encoding'];
    const hasTransferEncoding = Array.isArray(transferEncoding)
      ? transferEncoding.some((value) => value.toLowerCase().includes('chunked'))
      : typeof transferEncoding === 'string'
        ? transferEncoding.toLowerCase().includes('chunked')
        : false;

    if (method === 'HEAD' || statusCode === 204 || statusCode === 304 || (statusCode >= 100 && statusCode < 200)) {
      delete headers['transfer-encoding'];
      return;
    }

    if (hasTransferEncoding) {
      delete headers['transfer-encoding'];
      if (headers['content-length'] !== undefined) {
        delete headers['content-length'];
      }
    }
  }

  private normalizeProxiedCorsHeaders(
    req: http.IncomingMessage,
    proxyRes: http.IncomingMessage,
  ): void {
    const origin = req.headers.origin;
    if (!origin) {
      return;
    }
    proxyRes.headers['access-control-allow-origin'] = origin;
    proxyRes.headers['access-control-allow-credentials'] = 'true';
    const vary = proxyRes.headers.vary;
    const varyValues = (Array.isArray(vary) ? vary : [vary])
      .flatMap((value) => value?.split(',') ?? [])
      .map((value) => value.trim())
      .filter(Boolean);
    if (!varyValues.some((value) => value.toLowerCase() === 'origin')) {
      varyValues.push('Origin');
    }
    proxyRes.headers.vary = varyValues.join(', ');
  }

  private handleCorsPreflightRequest(
    res: http.ServerResponse,
    origin: string | undefined,
  ): void {
    this.addCorsHeaders(res, origin);
    res.writeHead(204);
    res.end();
  }

  /**
   * Add CORS headers matching CSS CorsHandler configuration
   */
  private addCorsHeaders(res: http.ServerResponse, origin: string | undefined): void {
    res.setHeader('Access-Control-Allow-Origin', origin || '*');
    res.setHeader('Access-Control-Allow-Credentials', String(CORS_CONFIG.credentials));
    res.setHeader('Access-Control-Allow-Methods', CORS_CONFIG.methods.join(', '));
    res.setHeader('Access-Control-Allow-Headers', CORS_CONFIG.allowedHeaders.join(', '));
    res.setHeader('Access-Control-Expose-Headers', CORS_CONFIG.exposedHeaders.join(', '));
  }

  /**
   * Whether this request carries operator authority.
   *
   * `/service/*` exposes logs and service control, so a caller that only reached the Gateway
   * through a tunnel must not get it - whatever address it presents. A local caller counts, and
   * so does a signed gateway admin proxy header, which is how the same machine proves it is the
   * operator through a local forwarder.
   */
  private hasOperatorAuthority(req: http.IncomingMessage, originalClientLoopback: boolean): boolean {
    if (originalClientLoopback) {
      return true;
    }
    if (!this.internalAdminAuthSecret) {
      return false;
    }
    const verification = verifyGatewayAdminProxyHeaders({
      headers: req.headers,
      secret: this.internalAdminAuthSecret,
      method: req.method,
      url: req.url,
    });
    return verification.valid;
  }

  private async handleInternalApi(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    operatorAuthorized: boolean,
  ): Promise<void> {
    try {
      const reqUrl = req.url ?? '/';
      const parsed = new URL(reqUrl, 'http://localhost');
      const pathname = parsed.pathname;

      // Status is the entry probe every client uses, and it carries no secrets.
      if (pathname === '/service/status') {
        const status = this.supervisor.getAllStatus();
        // Readiness must cover every supervised child, not just CSS: a gateway whose API child
        // crashed and gave up used to answer 200 here for hours while /api/* returned 502 (N20).
        const servicesReady = this.supervisor.isReady();
        const cssReady = servicesReady && await this.isCssReady();
        const code = servicesReady && cssReady ? 200 : 503;
        res.writeHead(code, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(status));
        return;
      }

      if (pathname === '/service/logs') {
        if (!operatorAuthorized) {
          sendOperatorRequired(res);
          return;
        }
        const level = parsed.searchParams.get('level') ?? undefined;
        const source = parsed.searchParams.get('source') ?? undefined;
        const limitValue = parsed.searchParams.get('limit');
        const limit = limitValue ? parseInt(limitValue, 10) : undefined;

        const logs = this.supervisor.getLogs({
          level,
          source,
          limit: Number.isFinite(limit as number) ? limit : undefined,
        });

        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(logs));
        return;
      }

      const restartMatch = /^\/service\/restart\/([^/]+)$/.exec(pathname);
      if (restartMatch && req.method === 'POST') {
        if (!operatorAuthorized) {
          sendOperatorRequired(res);
          return;
        }
        const service = decodeURIComponent(restartMatch[1]);
        if (service === 'gateway') {
          res.writeHead(409, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            error: 'Gateway restart requires restarting the whole Xpod runtime.',
            scope: 'runtime',
          }));
          return;
        }
        if (service !== 'css' && service !== 'api') {
          res.writeHead(404, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Unknown service.' }));
          return;
        }
        const accepted = await this.supervisor.restart(service);
        res.writeHead(accepted ? 202 : 409, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(accepted
          ? { ok: true, service }
          : { error: `${service} is not managed by this runtime.`, service }));
        return;
      }

      if (pathname === '/service/stop' && req.method === 'POST') {
        if (!operatorAuthorized) {
          sendOperatorRequired(res);
          return;
        }
        res.writeHead(202, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ accepted: true }));
        setImmediate(() => {
          const shutdown = this.shutdownHandler ?? (() => this.supervisor.stopAll());
          void Promise.resolve().then(shutdown).then(() => {
            if (this.exitOnStop) {
              process.exit(0);
            }
          }).catch((error) => {
            this.logger.error('Gateway shutdown did not complete:', error);
          });
        });
        return;
      }

      res.writeHead(404);
      res.end('Not Found');
    } catch (error) {
      this.logger.error('Internal service endpoint failed:', error);
      if (!res.headersSent) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
      }
      res.end(JSON.stringify({ error: 'Internal Server Error' }));
    }
  }

  private async isCssReady(): Promise<boolean> {
    if (!this.targets.css) {
      return true;
    }

    return this.runtimeHost.isConnectionTargetReady(this.targets.css, 1_500);
  }

  private normalizeTarget(target?: string | GatewayProxyTarget): GatewayProxyTarget | undefined {
    if (!target) {
      return undefined;
    }
    if (typeof target === 'string') {
      return { url: target };
    }
    return target;
  }

  private toProxyTarget(target: GatewayProxyTarget): string | { socketPath: string; protocol: string } {
    if (target.socketPath) {
      return {
        socketPath: target.socketPath,
        protocol: 'http:',
      };
    }
    return target.url!;
  }
}

export interface GatewayProxyTarget {
  url?: string;
  socketPath?: string;
}

export interface GatewayProxyOptions {
  /** Module leases may be released only after actual listener closure. */
  requireCloseCompletion?: boolean;
  socketPath?: string;
  listenEndpoint?: RuntimeListenEndpoint;
  runtimeHost?: RuntimeHost;
  exitOnStop?: boolean;
  shutdownHandler?: () => Promise<void>;
  baseUrl?: string;
  internalAdminAuthSecret?: string;
  clientRemoteAddressResolver?: (req: http.IncomingMessage) => string | undefined;
  /**
   * Forces the native (message level) upgrade relay on or off.
   * Defaults to `true` on Bun, where the `http-proxy` relay cannot reach the
   * client socket at all.
   */
  nativeUpgradeRelay?: boolean;
  /**
   * Port for the loopback-only ingress listener that remote forwarding paths
   * (managed tunnels, P2P data plane) use as their origin. Omit it when the
   * Gateway has no remote ingress.
   */
  ingressPort?: number;
}

function isBunRuntime(): boolean {
  return typeof (globalThis as { Bun?: unknown }).Bun !== 'undefined';
}

/**
 * Whether the client-address headers say this request travelled through a forwarder outside
 * this machine.
 *
 * This is the fallback behind the structural gate (the Gateway's tunnel entry listener): a
 * tunnel pointed at the Gateway port by mistake still must not inherit local trust. Only
 * headers that carry a client *address* count - `x-forwarded-for`, `x-real-ip` and the
 * `for=` part of `Forwarded`. `x-forwarded-host`/`x-forwarded-proto` do not: a local dev proxy
 * sets them for local browsers too, so treating them as evidence would lock the operator out
 * of their own admin surface.
 *
 * The right-most value is the address the last forwarder saw - the one our own handlers append
 * (`ClusterIngressRouter`, `EdgeNodeProxyHttpHandler`, `PodRoutingHttpHandler`) - so a client
 * cannot look local by sending its own. An unreadable value is treated as remote.
 */
/** Service control and logs are for the operator, not for whoever reached the entry. */
function sendOperatorRequired(res: http.ServerResponse): void {
  res.writeHead(403, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ error: 'Operator access required' }));
}

export function forwardedFromOutside(req: http.IncomingMessage): boolean {
  const evidence = [
    ...splitHeaderList(req.headers['x-forwarded-for']),
    ...splitHeaderList(req.headers['x-real-ip']),
    ...forwardedForParameters(req.headers.forwarded),
  ];
  const last = evidence.at(-1);
  if (last === undefined) {
    return false;
  }
  return isIP(last) === 0 || !isLoopbackRemoteAddress(last);
}

function splitHeaderList(raw: string | string[] | undefined): string[] {
  const value = Array.isArray(raw) ? raw.join(',') : raw;
  return value?.split(',').map((entry) => entry.trim()).filter(Boolean) ?? [];
}

/** The `for=` values of an RFC 7239 `Forwarded` header, in order. */
function forwardedForParameters(raw: string | string[] | undefined): string[] {
  const value = Array.isArray(raw) ? raw.join(',') : raw;
  if (!value) {
    return [];
  }
  return value.split(/[;,]/u)
    .map((part) => /^\s*for\s*=\s*(.+)$/iu.exec(part.trim())?.[1])
    .filter((entry): entry is string => Boolean(entry))
    .map((entry) => entry.replace(/^"|"$/gu, '').replace(/^\[|\]$/gu, ''));
}
