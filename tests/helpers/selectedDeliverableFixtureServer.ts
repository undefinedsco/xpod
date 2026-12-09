/**
 * Bun-owned child fixture for the V28 selected-deliverable browser regression.
 *
 * The spec spawns this file with Bun and talks to it over a one-line stdout
 * handshake plus a loopback control surface. It owns the disposable Xpod
 * stack, the two generated accounts, the accepted-Run seeding, and the product
 * origin that serves a freshly built settings bundle. Credentials reach the
 * spec only through the 0600 session record; they never reach stdout.
 *
 * This is the typed, checked-in form of the harness the spec previously emitted
 * into its evidence directory. Playwright transforms spec imports to CJS,
 * where the runtime's ESM-only `@earendil-works/chord/context` subpath cannot
 * resolve, so the stack must run in a normal Bun child instead of the spec.
 */
import { createReadStream } from 'node:fs';
import { mkdir, rm, stat, writeFile } from 'node:fs/promises';
import { createServer, request as httpRequest, type Server, type ServerResponse } from 'node:http';
import path from 'node:path';
import { drizzle } from '@undefineds.co/drizzle-solid';
import { runResource } from '@undefineds.co/models';
import { XpodTestStack } from './XpodTestStack';
import {
  loginWithClientCredentials,
  setupAccount,
  type AccountSetup,
  type ClientCredentialsSolidSession,
} from '../integration/helpers/solidAccount';

const readyPrefix = 'XPOD_DELIVERABLE_READY ';
const failurePrefix = 'XPOD_DELIVERABLE_ERROR ';
const bundle = process.env.XPOD_DELIVERABLE_BUNDLE ?? '';
const artifactRoot = process.env.XPOD_DELIVERABLE_ARTIFACT ?? '';
const runtimeRoot = process.env.XPOD_DELIVERABLE_RUNTIME ?? '';
const sessionPath = process.env.XPOD_DELIVERABLE_SESSION ?? '';

const PRODUCT_DOCUMENTS = new Set([
  '/tasks', '/settings', '/pod', '/ai-connections', '/ai-config', '/device', '/inbox', '/notifications',
]);
const SEEDED_DEVICE_ID = 'xpod-deliverable-device';
const ALICE_RUN = 'task/work/2026/11/25/runs.ttl#run_deliverable_alice';
const BOB_RUN = 'task/work/2026/11/25/runs.ttl#run_deliverable_bob';

type FixtureAccount = AccountSetup & { email: string; password: string };

type ProductOrigin = { server: Server; origin: string };

type FixtureSessions = {
  alice: FixtureAccount;
  bob: FixtureAccount;
  aliceSession: ClientCredentialsSolidSession;
  bobSession: ClientCredentialsSolidSession;
};

/** Machine-readable handoff record the spec reads after the ready line. */
export type SelectedDeliverableSession = {
  baseUrl: string;
  controlUrl: string;
  accounts: {
    alice: Pick<FixtureAccount, 'email' | 'password' | 'webId' | 'podUrl'>;
    bob: Pick<FixtureAccount, 'email' | 'password' | 'webId' | 'podUrl'>;
  };
  runs: { alice: string; bob: string };
  seededDeviceId: string;
};

type ControlReading = {
  status: number;
  contentType: string | null;
  bytes?: number[];
};

let gatewayOrigin = '';
const stack = new XpodTestStack();
let sessions: FixtureSessions | undefined;
let origin: ProductOrigin | undefined;
let control: Server | undefined;
let startingStack: Promise<void> | undefined;
let startup: Promise<void> | undefined;
let closing: Promise<void> | undefined;

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function contentType(file: string): string {
  if (file.endsWith('.js')) return 'text/javascript';
  if (file.endsWith('.css')) return 'text/css';
  if (file.endsWith('.json')) return 'application/json';
  if (file.endsWith('.svg')) return 'image/svg+xml';
  if (file.endsWith('.webmanifest')) return 'application/manifest+json';
  if (file.endsWith('.html')) return 'text/html; charset=utf-8';
  return 'application/octet-stream';
}

function tcpPort(server: Server): number {
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('The fixture expected a TCP listener');
  return address.port;
}

/**
 * Only paths under the artifact root may be created or removed. An empty
 * artifact root, the root itself, or an escaping path is never accepted.
 */
function isOwnedPath(candidate: string, root: string): boolean {
  if (!candidate || !root) return false;
  const relative = path.relative(path.resolve(root), path.resolve(candidate));
  return relative.length > 0 && !relative.startsWith('..') && !path.isAbsolute(relative);
}

async function removeOwnedArtifacts(): Promise<void> {
  for (const candidate of [runtimeRoot, sessionPath]) {
    if (!isOwnedPath(candidate, artifactRoot)) continue;
    await rm(candidate, { recursive: true, force: true }).catch(() => undefined);
  }
}

async function closeServer(server: Server | undefined): Promise<void> {
  if (!server?.listening) return;
  const closed = new Promise<void>((resolve) => server.close(() => resolve()));
  // A browser keep-alive socket must not strand shutdown.
  server.closeAllConnections?.();
  await Promise.race([closed, new Promise<void>((resolve) => setTimeout(resolve, 3_000))]);
}

/**
 * Product documents come from the built bundle; everything else is the gateway.
 * The browser's headers are forwarded verbatim, including Host, because the API
 * verifies the DPoP proof against the request URI the client actually used.
 */
async function startProductOrigin(): Promise<ProductOrigin> {
  const server = createServer(async (request, response) => {
    const url = new URL(request.url ?? '/', 'http://product.local');
    const isDocument = request.method === 'GET' && String(request.headers.accept ?? '').includes('text/html');
    if (isDocument && (PRODUCT_DOCUMENTS.has(url.pathname) || url.pathname === '/auth/callback')) {
      const entry = url.pathname === '/auth/callback' ? 'auth-callback.html' : 'settings.html';
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      createReadStream(path.join(bundle, entry)).pipe(response);
      return;
    }
    const assetPrefix = '/settings/';
    if (url.pathname.startsWith(assetPrefix) && url.pathname.length > assetPrefix.length) {
      const file = path.join(bundle, url.pathname.slice(assetPrefix.length));
      try {
        if ((await stat(file)).isFile()) {
          response.writeHead(200, { 'content-type': contentType(file), 'cache-control': 'no-store' });
          createReadStream(file).pipe(response);
          return;
        }
      } catch {
        // Fall through: the gateway owns the rest of the namespace.
      }
    }
    const upstream = new URL(gatewayOrigin);
    const forwarded = httpRequest({
      host: upstream.hostname, port: upstream.port, path: request.url, method: request.method, headers: request.headers,
    }, (upstreamResponse) => {
      response.writeHead(upstreamResponse.statusCode ?? 502, upstreamResponse.headers);
      upstreamResponse.pipe(response);
    });
    forwarded.on('error', () => {
      if (!response.headersSent) response.writeHead(502);
      response.end();
    });
    request.pipe(forwarded);
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });
  return { server, origin: `http://127.0.0.1:${tcpPort(server)}/` };
}

/** Seed one accepted Run: no live execution device is attached to this stack. */
async function seedAcceptedRun(account: FixtureAccount, runId: string): Promise<void> {
  const session = await loginWithClientCredentials(account);
  const now = Math.floor(Date.now() / 1000);
  const db = drizzle(session, { podUrl: account.podUrl, schema: { run: runResource }, autoConnect: false });
  try {
    await db.insert(runResource).values({
      id: runId,
      thread: new URL('.data/task/work/index.ttl#thread_selected_deliverable', account.podUrl).href,
      workspace: new URL('work/', account.podUrl).href,
      status: 'queued',
      runner: 'pi:pi',
      metadata: { xpodRunProjection: {
        version: 1, digest: 'a'.repeat(64), deviceId: SEEDED_DEVICE_ID, attemptId: 'attempt-selected-deliverable',
      } },
      createdAt: new Date(now * 1000).toISOString(),
      updatedAt: new Date(now * 1000).toISOString(),
    });
  } finally {
    await session.logout();
  }
}

function parseFixtureDeliverable(value: string, directory: URL): string | undefined {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return undefined;
  }
  if (url.origin !== directory.origin || url.username || url.password || url.search || url.hash ||
      !url.pathname.startsWith(directory.pathname)) return undefined;
  const name = url.pathname.slice(directory.pathname.length);
  return /^[a-z][a-z0-9-]*[.]bin$/u.test(name) ? url.href : undefined;
}

async function handleControl(response: ServerResponse, target: URL): Promise<void> {
  const send = (status: number, body: unknown): void => {
    response.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    response.end(JSON.stringify(body));
  };
  if (!['/control/bytes', '/control/peer', '/control/anonymous'].includes(target.pathname)) {
    send(404, { error: 'unknown fixture control' });
    return;
  }
  if (!sessions) throw new Error('The fixture control surface is not ready');
  const deliverables = new URL('deliverables/', sessions.alice.podUrl);
  const value = target.searchParams.get('url');
  const url = value ? parseFixtureDeliverable(value, deliverables) : undefined;
  if (!url) {
    send(400, { error: 'expected a file in the fixture deliverables directory' });
    return;
  }
  if (target.pathname === '/control/anonymous') {
    const answer = await fetch(url, { redirect: 'error' });
    await answer.arrayBuffer();
    send(200, { status: answer.status, contentType: answer.headers.get('content-type') } satisfies ControlReading);
    return;
  }
  const reader = target.pathname === '/control/peer' ? sessions.bobSession : sessions.aliceSession;
  const answer = await reader.fetch(url, { headers: { accept: '*/*' }, cache: 'no-store', redirect: 'error' });
  const bytes = new Uint8Array(await answer.arrayBuffer());
  send(200, {
    status: answer.status, contentType: answer.headers.get('content-type'), bytes: [...bytes],
  } satisfies ControlReading);
}

/**
 * Idempotent, bounded teardown. Startup failures and signals use the same path,
 * so a half-started stack never survives the child that owns it.
 */
function shutdown(code: number, waitForStartup = true): Promise<void> {
  closing ??= (async () => {
    try {
      // A start already in flight owns the runtime; let it settle before stop.
      // A signal must still leave within a bound, so the parent's escalation is
      // not the only thing that can end a wedged startup.
      if (startingStack) {
        await Promise.race([startingStack.catch(() => undefined), delay(15_000)]);
      }
      if (waitForStartup && startup) {
        await Promise.race([startup.catch(() => undefined), delay(15_000)]);
      }
      await sessions?.aliceSession.logout().catch(() => undefined);
      await sessions?.bobSession.logout().catch(() => undefined);
      await stack.stop().catch(() => undefined);
      await closeServer(origin?.server);
      await closeServer(control);
    } finally {
      await removeOwnedArtifacts();
      process.exit(code);
    }
  })();
  return closing;
}

// Install cleanup before any startup work, so SIGTERM during stack start still
// reaches the same idempotent teardown instead of leaving a runtime behind.
// Repeated signals reuse the same in-flight shutdown instead of resetting it.
for (const signal of ['SIGTERM', 'SIGINT'] as const) process.on(signal, () => void shutdown(0));

// Keep diagnostics off stdout: the parent treats stdout as the control protocol.
console.log = (...args: unknown[]) => console.error(...args);
console.info = (...args: unknown[]) => console.error(...args);
console.warn = (...args: unknown[]) => console.error(...args);

/** Bounded, redacted startup failure message for the one-line protocol. */
function redactedFailure(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message
    .replace(/https?:\/\/[^\s"']+/gu, (raw) => {
      try {
        const url = new URL(raw);
        return `${url.origin}${url.pathname}`;
      } catch { return '<redacted-url>'; }
    })
    .replace(/((?:token|secret|password|authorization|cookie)["']?\s*[:=]\s*)[^\s,}]+/giu, '$1<redacted>')
    .replace(/\b[A-Za-z0-9_+/=-]{48,}\b/gu, '<redacted-value>')
    .slice(0, 1_000);
}

async function main(): Promise<void> {
  if (!bundle || !artifactRoot || !runtimeRoot || !sessionPath) {
    throw new Error('The fixture needs its bundle, artifact root, runtime, and session paths');
  }
  if (!isOwnedPath(runtimeRoot, artifactRoot) || !isOwnedPath(sessionPath, artifactRoot)) {
    throw new Error('The fixture runtime and session must be inside its artifact root');
  }

  await mkdir(runtimeRoot, { recursive: true });
  origin = await startProductOrigin();
  startingStack = stack.start('local', {
    baseUrl: origin.origin, runtimeRoot, open: false, apiOpen: false, transport: 'port', logLevel: 'error',
  });
  await startingStack;
  startingStack = undefined;
  gatewayOrigin = `http://127.0.0.1:${stack.port}/`;
  const aliceSetup = await setupAccount(origin.origin, 'deliverable-alice');
  const bobSetup = await setupAccount(origin.origin, 'deliverable-bob');
  if (!aliceSetup?.email || !aliceSetup.password || !bobSetup?.email || !bobSetup.password) {
    throw new Error('The disposable Pod accounts were not created');
  }
  const alice: FixtureAccount = { ...aliceSetup, email: aliceSetup.email, password: aliceSetup.password };
  const bob: FixtureAccount = { ...bobSetup, email: bobSetup.email, password: bobSetup.password };
  await seedAcceptedRun(alice, ALICE_RUN);
  await seedAcceptedRun(bob, BOB_RUN);
  sessions = {
    alice, bob,
    aliceSession: await loginWithClientCredentials(alice),
    bobSession: await loginWithClientCredentials(bob),
  };

  control = createServer((request, response) => {
    const target = new URL(request.url ?? '/', 'http://control.local');
    if (request.method === 'POST' && target.pathname === '/control/shutdown') {
      response.writeHead(202, { 'content-type': 'application/json' });
      response.end('{"stopping":true}');
      void shutdown(0);
      return;
    }
    if (request.method === 'GET' && target.pathname.startsWith('/control/')) {
      void handleControl(response, target).catch((error: unknown) => {
        if (response.headersSent) return;
        response.writeHead(500, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ error: redactedFailure(error).slice(0, 200) }));
      });
      return;
    }
    response.writeHead(404, { 'content-type': 'application/json' });
    response.end('{"error":"not found"}');
  });
  await new Promise<void>((resolve, reject) => {
    control!.once('error', reject);
    control!.listen(0, '127.0.0.1', () => {
      control!.off('error', reject);
      resolve();
    });
  });

  const controlUrl = `http://127.0.0.1:${tcpPort(control)}/`;
  const session: SelectedDeliverableSession = {
    baseUrl: origin.origin,
    controlUrl,
    accounts: {
      alice: { email: alice.email, password: alice.password, webId: alice.webId, podUrl: alice.podUrl },
      bob: { email: bob.email, password: bob.password, webId: bob.webId, podUrl: bob.podUrl },
    },
    runs: { alice: ALICE_RUN, bob: BOB_RUN },
    seededDeviceId: SEEDED_DEVICE_ID,
  };
  // The record is 0600 and holds the disposable passwords the browser types.
  // It never reaches stdout, and teardown removes it.
  await rm(sessionPath, { force: true });
  await writeFile(sessionPath, JSON.stringify(session, null, 2), { mode: 0o600 });
  process.stdout.write(`${readyPrefix}${JSON.stringify({ baseUrl: origin.origin, controlUrl })}\n`);
}

startup = main();
try {
  await startup;
} catch (error) {
  process.stderr.write(`Selected-deliverable fixture startup failed: ${redactedFailure(error)}\n`);
  // Only the bounded, redacted message crosses the startup protocol. Runtime
  // stderr can contain account/control data and must never be forwarded whole.
  process.stdout.write(`${failurePrefix}${JSON.stringify({
    error: 'startup_failed', message: redactedFailure(error),
  })}\n`);
  await shutdown(1, false).catch(() => {
    process.exit(1);
  });
}
