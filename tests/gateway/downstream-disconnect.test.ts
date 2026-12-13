import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { GatewayProxy } from '../../src/runtime/Proxy';
import { getFreePort } from '../../src/runtime/port-finder';
import { Supervisor } from '../../src/supervisor/Supervisor';

/**
 * Regression cover for the V11 client-disconnect leak.
 *
 * A raw HTTP caller uploads a complete request, waits until the controlled API
 * upstream has observed it, and only then drops its TCP socket. Before the fix
 * `GatewayProxy` only watched the downstream response from `proxyRes` on, so a
 * disconnect in the interval before upstream headers (and while only SSE
 * comment frames flowed) left the outbound request - and the provider stream
 * behind it - open. The packaged evidence showed the same split on both the
 * signed Bun desktop CLI and Node: `before-headers`/`after-comments` timed out,
 * `after-text` closed promptly.
 *
 * The scenario runs on Node from Vitest and re-runs itself in a Bun child, so
 * each runtime is exercised against its own real sockets and request counts.
 */

const CHILD_ENV = 'XPOD_GATEWAY_DISCONNECT_CHILD';
const SELF_PATH = fileURLToPath(import.meta.url);
const UPSTREAM_CLOSE_BUDGET_MS = 2_500;
const TEXT_MARKER = 'visible-fixture-marker';

type Stage = 'before-headers' | 'after-comments' | 'after-text';
type UpstreamKey = Stage | 'ordinary' | 'expect-continue';

interface StageObservation {
  stage: Stage;
  upstreamRequests: number;
  bodyComplete: boolean;
  responseStarted: boolean;
  commentFrames: number;
  visibleText: boolean;
  downstreamClosed: boolean;
  upstreamClosedMs: number | null;
  gatewayBytesBeforeClose: number;
}

interface OrdinaryObservation {
  status: number;
  body: string;
  upstreamRequests: number;
  upstreamFinished: boolean;
}

export interface ExpectContinueObservation {
  interimContinue: boolean;
  upstreamRequests: number;
  upstreamClosedMs: number | null;
}

export interface DownstreamDisconnectObservations {
  stages: StageObservation[];
  expectContinue: ExpectContinueObservation;
  ordinary: OrdinaryObservation[];
  totalUpstreamRequests: number;
}

interface UpstreamState {
  requests: number;
  bodyComplete: boolean;
  responseStarted: boolean;
  commentFrames: number;
  visibleText: boolean;
  finished: boolean;
  closedAt?: number;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(
  predicate: () => boolean,
  timeoutMs: number,
  description: string,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await delay(5);
  }
  throw new Error(`Timed out waiting for ${description}`);
}

function trackUpstream(
  states: Map<UpstreamKey, UpstreamState>,
  ordinaryBodies: string[],
): http.Server {
  return http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
    req.on('end', () => {
      const payload = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { stage?: UpstreamKey };
      const key = payload.stage ?? 'ordinary';
      const observed = states.get(key);
      if (!observed) {
        res.writeHead(400);
        res.end();
        return;
      }
      observed.requests++;
      observed.bodyComplete = true;
      res.once('close', () => {
        observed.closedAt = Date.now();
      });
      res.once('finish', () => {
        observed.finished = true;
      });

      if (key === 'expect-continue') {
        // Upload completed under an already-answered expectation; hold the
        // response so only the disconnect can end this upstream request.
        return;
      }
      if (key === 'before-headers') {
        // Hold the response back: this is the interval where the outbound
        // request exists but Gateway has no `proxyRes` to watch yet.
        return;
      }
      if (key === 'after-comments') {
        // SSE comment frames with no visible text. In the packaged run the
        // caller had still received no protocol response here, so this stage
        // also exercises the interval where the client has nothing to read.
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
        res.flushHeaders();
        observed.responseStarted = true;
        const heartbeat = setInterval(() => {
          observed.commentFrames++;
          res.write(': fixture heartbeat\n\n');
        }, 20);
        heartbeat.unref?.();
        res.once('close', () => clearInterval(heartbeat));
        return;
      }
      if (key === 'after-text') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
        res.flushHeaders();
        observed.responseStarted = true;
        res.write(`data: {"delta":{"content":"${TEXT_MARKER}"}}\n\n`);
        observed.visibleText = true;
        return;
      }
      const body = JSON.stringify({ ok: true, marker: TEXT_MARKER });
      ordinaryBodies.push(body);
      res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': String(Buffer.byteLength(body)) });
      res.end(body);
    });
  });
}

/** Writes a complete request, then destroys the downstream TCP socket. */
async function disconnectAfter(
  port: number,
  stage: Stage,
  ready: () => boolean,
  onData: (chunk: Buffer) => void,
): Promise<{ downstreamClosed: boolean; gatewayBytes: number }> {
  const body = JSON.stringify({ stage });
  const socket = net.connect(port, '127.0.0.1');
  let gatewayBytes = 0;
  let closed = false;
  const closedPromise = new Promise<void>((resolve) => {
    socket.once('close', () => {
      closed = true;
      resolve();
    });
  });
  socket.on('error', () => undefined);
  socket.on('data', (chunk: Buffer) => {
    gatewayBytes += chunk.byteLength;
    onData(chunk);
  });
  await new Promise<void>((resolve, reject) => {
    socket.once('connect', resolve);
    socket.once('error', reject);
  });
  socket.write([
    `POST /v1/chat/completions HTTP/1.1`,
    `Host: api.example.test`,
    `Content-Type: application/json`,
    `Content-Length: ${Buffer.byteLength(body)}`,
    'Connection: close',
    '',
    body,
  ].join('\r\n'));
  await waitFor(ready, 5_000, `${stage} upstream readiness`);
  socket.destroy();
  await Promise.race([ closedPromise, delay(2_000) ]);
  return { downstreamClosed: closed, gatewayBytes };
}

/**
 * `Expect: 100-continue` disconnect after a complete, explicitly confirmed
 * upload.
 *
 * The Gateway's own HTTP server answers the interim `100 Continue`, and
 * `http-proxy` skips its `proxyReq` hook for any outbound request carrying
 * `expect` - so this path is the one that used to hand the relay no outbound
 * request at all. The interim handshake must still reach the caller.
 */
async function expectContinueDisconnect(
  port: number,
  upstreamRequests: () => number,
  upstreamClosed: () => boolean,
): Promise<{ interimContinue: boolean; upstreamRequests: number; upstreamClosedMs: number | null }> {
  const body = JSON.stringify({ stage: 'expect-continue' });
  const socket = net.connect(port, '127.0.0.1');
  socket.on('error', () => undefined);
  let raw = '';
  socket.on('data', (chunk: Buffer) => { raw += chunk.toString('latin1'); });
  await new Promise<void>((resolve, reject) => {
    socket.once('connect', resolve);
    socket.once('error', reject);
  });
  socket.write([
    'POST /v1/chat/completions HTTP/1.1',
    'Host: api.example.test',
    'Content-Type: application/json',
    'Expect: 100-continue',
    `Content-Length: ${Buffer.byteLength(body)}`,
    '',
    '',
  ].join('\r\n'));
  // Wait for the interim handshake before uploading, exactly like a real
  // expect-continue client.
  await waitFor(() => /^HTTP\/1\.1 100 /u.test(raw), 5_000, 'interim 100 Continue');
  const interimContinue = true;
  socket.write(body);
  await waitFor(() => upstreamRequests() > 0, 5_000, 'expect-continue upstream request');
  const abortedAt = Date.now();
  socket.destroy();
  await waitFor(upstreamClosed, UPSTREAM_CLOSE_BUDGET_MS, 'expect-continue upstream close');
  return {
    interimContinue,
    upstreamRequests: upstreamRequests(),
    upstreamClosedMs: Date.now() - abortedAt,
  };
}

/** Sends an ordinary request and reads the complete response. */
async function ordinaryRequest(port: number): Promise<{ status: number; body: string }> {  const body = JSON.stringify({});
  const payload = Buffer.byteLength(body);
  const socket = net.connect(port, '127.0.0.1');
  socket.on('error', () => undefined);
  let raw = Buffer.alloc(0);
  const finished = new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('ordinary response timed out')), 5_000);
    socket.on('data', (chunk: Buffer) => {
      raw = Buffer.concat([ raw, chunk ]);
      const headerEnd = raw.indexOf('\r\n\r\n');
      if (headerEnd < 0) return;
      const headerText = raw.subarray(0, headerEnd).toString('latin1');
      const lengthMatch = /^content-length:\s*(\d+)$/imu.exec(headerText);
      const statusMatch = /^HTTP\/1\.1\s+(\d{3})/u.exec(headerText);
      if (!lengthMatch || !statusMatch) return;
      if (raw.byteLength < headerEnd + 4 + Number(lengthMatch[1])) return;
      clearTimeout(timer);
      socket.destroy();
      resolve();
    });
    socket.once('close', () => {
      clearTimeout(timer);
      resolve();
    });
  });
  await new Promise<void>((resolve, reject) => {
    socket.once('connect', resolve);
    socket.once('error', reject);
  });
  socket.write([
    'POST /v1/chat/completions HTTP/1.1',
    'Host: api.example.test',
    'Content-Type: application/json',
    `Content-Length: ${payload}`,
    'Connection: close',
    '',
    body,
  ].join('\r\n'));
  await finished;
  const headerEnd = raw.indexOf('\r\n\r\n');
  const headerText = raw.subarray(0, headerEnd).toString('latin1');
  const status = Number(/^HTTP\/1\.1\s+(\d{3})/u.exec(headerText)?.[1] ?? 0);
  return { status, body: raw.subarray(headerEnd + 4).toString('utf8') };
}

/**
 * Runs the whole disconnect lifecycle against a real `GatewayProxy` listener.
 *
 * Exported so the Vitest case and the Bun child share one definition rather
 * than drifting into two fixtures.
 */
export async function verifyGatewayDownstreamDisconnect(): Promise<DownstreamDisconnectObservations> {
  const stages: Stage[] = [ 'before-headers', 'after-comments', 'after-text' ];
  const states = new Map<UpstreamKey, UpstreamState>();
  for (const stage of [ ...stages, 'ordinary', 'expect-continue' ] as UpstreamKey[]) {
    states.set(stage, {
      requests: 0,
      bodyComplete: false,
      responseStarted: false,
      commentFrames: 0,
      visibleText: false,
      finished: false,
    });
  }

  const ordinaryBodies: string[] = [];
  const upstream = trackUpstream(states, ordinaryBodies);
  await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  const upstreamPort = (upstream.address() as net.AddressInfo).port;

  let gateway: GatewayProxy | undefined;
  try {
    const gatewayPort = await getFreePort(46_900, '127.0.0.1');
    gateway = new GatewayProxy(gatewayPort, new Supervisor(), '127.0.0.1');
    gateway.setTargets({ api: `http://127.0.0.1:${upstreamPort}` });
    await gateway.start();

    const observations: StageObservation[] = [];
    for (const stage of stages) {
      const observed = states.get(stage)!;
      let visibleText = false;
      const ready = (): boolean => {
        if (!observed.bodyComplete) return false;
        if (stage === 'before-headers') return true;
        if (stage === 'after-comments') return observed.commentFrames >= 2;
        return visibleText;
      };
      const closedAtBefore = observed.closedAt;
      assert.equal(closedAtBefore, undefined, `${stage} must start with an open upstream`);
      const abortedAt = { value: 0 };
      const result = await disconnectAfter(gatewayPort, stage, () => {
        if (!ready()) return false;
        if (abortedAt.value === 0) abortedAt.value = Date.now();
        return true;
      }, (chunk) => {
        if (chunk.toString('utf8').includes(TEXT_MARKER)) visibleText = true;
      });

      assert.equal(result.downstreamClosed, true, `${stage} downstream socket closed`);
      assert.equal(observed.requests, 1, `${stage} must produce exactly one upstream attempt`);
      assert.equal(observed.bodyComplete, true, `${stage} upload reached the upstream in full`);
      await waitFor(
        () => observed.closedAt !== undefined,
        UPSTREAM_CLOSE_BUDGET_MS,
        `${stage} upstream close after the downstream disconnect`,
      );
      const upstreamClosedMs = Math.max(0, observed.closedAt! - abortedAt.value);
      observations.push({
        stage,
        upstreamRequests: observed.requests,
        bodyComplete: observed.bodyComplete,
        responseStarted: observed.responseStarted,
        commentFrames: observed.commentFrames,
        visibleText,
        downstreamClosed: result.downstreamClosed,
        upstreamClosedMs,
        gatewayBytesBeforeClose: result.gatewayBytes,
      });

      if (stage === 'before-headers') {
        assert.equal(observed.responseStarted, false);
        assert.equal(result.gatewayBytes, 0, 'no public response existed before the disconnect');
      }
      if (stage === 'after-comments') {
        assert.equal(observed.responseStarted, true);
        assert.ok(observed.commentFrames >= 2, 'comment frames flowed before the disconnect');
      }
      if (stage === 'after-text') {
        assert.equal(observed.responseStarted, true);
        assert.equal(visibleText, true, 'visible stream text reached the caller before the disconnect');
        assert.ok(observed.closedAt! >= abortedAt.value, 'upstream closed only after the client did');
      }
      await delay(50);
    }

    // A completed response must not be treated as a premature disconnect and
    // must stay fully deliverable after the earlier aborts.
    const first = await ordinaryRequest(gatewayPort);
    const second = await ordinaryRequest(gatewayPort);
    const ordinaryState = states.get('ordinary')!;
    assert.equal(first.status, 200);
    assert.equal(second.status, 200);
    assert.deepEqual(JSON.parse(first.body), { ok: true, marker: TEXT_MARKER });
    assert.deepEqual(JSON.parse(second.body), { ok: true, marker: TEXT_MARKER });
    assert.equal(ordinaryState.requests, 2, 'each ordinary call reached the upstream once');
    assert.equal(ordinaryState.finished, true, 'the upstream completed normally');
    assert.equal(ordinaryState.closedAt !== undefined, true);
    // `Expect: 100-continue` must keep the interim handshake and still close
    // the outbound request on a disconnect after the confirmed upload.
    const expectState = states.get('expect-continue')!;
    const expectContinue = await expectContinueDisconnect(
      gatewayPort,
      () => expectState.requests,
      () => expectState.closedAt !== undefined,
    );
    assert.equal(expectContinue.interimContinue, true, 'the interim 100 Continue reached the caller');
    assert.equal(expectContinue.upstreamRequests, 1, 'the confirmed upload reached the upstream once');
    assert.equal(expectState.bodyComplete, true, 'the whole declared body was forwarded');
    const stagedRequests = stages.reduce((sum, stage) => sum + states.get(stage)!.requests, 0);

    return {
      stages: observations,
      expectContinue: {
        interimContinue: expectContinue.interimContinue,
        upstreamRequests: expectContinue.upstreamRequests,
        upstreamClosedMs: expectContinue.upstreamClosedMs,
      },
      ordinary: [
        { status: first.status, body: first.body, upstreamRequests: 1, upstreamFinished: true },
        { status: second.status, body: second.body, upstreamRequests: 1, upstreamFinished: true },
      ],
      totalUpstreamRequests: ordinaryState.requests + stagedRequests + expectState.requests,
    };
  } finally {
    await gateway?.stop();
    // A red run leaves the leaked upstream connection open. Drop it so the
    // fixture reports the failed assertion instead of hanging in teardown.
    upstream.closeAllConnections();
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
  }
}

async function runChild(): Promise<void> {
  const observations = await verifyGatewayDownstreamDisconnect();
  process.stdout.write(`${JSON.stringify(observations)}\n`);
}

if (process.env[CHILD_ENV] === '1') {
  try {
    await runChild();
    process.exit(0);
  } catch (error) {
    console.error(error);
    process.exit(1);
  }
} else {
  const { describe, expect, it } = await import('vitest');

  describe('Gateway downstream disconnect lifecycle', () => {
    it('stops the upstream on a real socket close before headers and after comment frames', async () => {
      const observations = await verifyGatewayDownstreamDisconnect();

      expect(observations.stages.map(({ stage }) => stage)).toEqual([
        'before-headers',
        'after-comments',
        'after-text',
      ]);
      expect(observations.stages.map(({ upstreamRequests }) => upstreamRequests)).toEqual([ 1, 1, 1 ]);
      for (const stage of observations.stages) {
        expect(stage.downstreamClosed).toBe(true);
        expect(stage.bodyComplete).toBe(true);
        // The red packaged evidence used a 3.5s budget. A real disconnect has
        // to propagate to the upstream well inside it, not after a timeout.
        expect(stage.upstreamClosedMs).not.toBeNull();
        expect(stage.upstreamClosedMs!).toBeLessThan(1_000);
      }
      expect(observations.stages[0].gatewayBytesBeforeClose).toBe(0);
      expect(observations.stages[1].commentFrames).toBeGreaterThanOrEqual(2);
      expect(observations.stages[2].visibleText).toBe(true);
      expect(observations.expectContinue.interimContinue).toBe(true);
      expect(observations.expectContinue.upstreamRequests).toBe(1);
      expect(observations.expectContinue.upstreamClosedMs).not.toBeNull();
      expect(observations.expectContinue.upstreamClosedMs!).toBeLessThan(1_000);
      expect(observations.ordinary.map(({ status }) => status)).toEqual([ 200, 200 ]);
      expect(observations.totalUpstreamRequests).toBe(6);
    }, 30_000);

    it('behaves the same on Bun', async () => {
      const child = spawn('bun', [ 'run', SELF_PATH ], {
        cwd: path.resolve(import.meta.dirname, '../..'),
        env: { ...process.env, [CHILD_ENV]: '1' },
        stdio: [ 'ignore', 'pipe', 'pipe' ],
      });
      let stdout = '';
      let stderr = '';
      child.stdout.setEncoding('utf8');
      child.stderr.setEncoding('utf8');
      child.stdout.on('data', (chunk: string) => { stdout += chunk; });
      child.stderr.on('data', (chunk: string) => { stderr += chunk; });
      const exitCode = await new Promise<number | null>((resolve) => {
        child.once('close', resolve);
        child.once('error', () => resolve(null));
      });
      // Bun prints a source excerpt with the thrown message, so assert on the
      // exit status and surface the child's stderr in the failure itself.
      expect(exitCode, stderr).toBe(0);
      const childObservations = JSON.parse(stdout.trim().split('\n').at(-1) ?? '{}') as DownstreamDisconnectObservations;
      expect(childObservations.stages.map(({ upstreamRequests }) => upstreamRequests)).toEqual([ 1, 1, 1 ]);
      for (const stage of childObservations.stages) {
        expect(stage.upstreamClosedMs).not.toBeNull();
        expect(stage.upstreamClosedMs!).toBeLessThan(1_000);
      }
      expect(childObservations.stages[2].visibleText).toBe(true);
      expect(childObservations.expectContinue.interimContinue).toBe(true);
      expect(childObservations.expectContinue.upstreamClosedMs).not.toBeNull();
      expect(childObservations.expectContinue.upstreamClosedMs!).toBeLessThan(1_000);
      expect(childObservations.totalUpstreamRequests).toBe(6);
    }, 45_000);
  });
}
