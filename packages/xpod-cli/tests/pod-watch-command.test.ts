import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { spawn } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

let tempHome = '';
let server: ReturnType<typeof Bun.serve>;
let baseUrl = '';
let currentEtag = '"etag-1"';
const wsClients = new Set<{ send(data: string): void }>();

function runCliSubprocess(
  args: string[],
  timeoutMs = 10_000,
): Promise<{ status: number | null; stdout: string; stderr: string }> {
  const corePath = new URL('../src/core.ts', import.meta.url).pathname;
  return new Promise((resolve, reject) => {
    const child = spawn(
      'bun',
      [
        '-e',
        `import { runCli } from ${JSON.stringify(corePath)}; const code = await runCli(${JSON.stringify(args)}); process.exitCode = code;`,
      ],
      {
        env: { ...process.env, SOLID_HOME: tempHome },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      stdout += String(chunk);
    });
    child.stderr.on('data', (chunk) => {
      stderr += String(chunk);
    });
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`Subprocess timed out after ${timeoutMs}ms: ${args.join(' ')}`));
    }, timeoutMs);
    child.on('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ status: code, stdout, stderr });
    });
  });
}

beforeAll(() => {
  tempHome = mkdtempSync(path.join(tmpdir(), 'xpod-watch-cli-test-'));
  const authDir = path.join(tempHome, 'auth');
  mkdirSync(authDir, { recursive: true });

  server = Bun.serve({
    port: 0,
    fetch(req, srv) {
      const url = new URL(req.url);
      if (url.pathname === '/.notifications/WebSocketChannel2023/' && req.method === 'POST') {
        const receiveFrom = `ws://127.0.0.1:${url.port}/ws/ch-1`;
        return new Response(JSON.stringify({ receiveFrom }), {
          status: 200,
          headers: { 'content-type': 'application/ld+json' },
        });
      }
      if (url.pathname === '/ws/ch-1') {
        if (srv.upgrade(req)) return;
        return new Response('Upgrade failed', { status: 400 });
      }
      if (req.method === 'HEAD' && url.pathname === '/alice/test.txt') {
        return new Response(null, { status: 200, headers: { etag: currentEtag } });
      }
      return new Response('Not found', { status: 404 });
    },
    websocket: {
      open(ws) {
        wsClients.add(ws);
      },
      close(ws) {
        wsClients.delete(ws);
      },
      message() {
        // No-op
      },
    },
  });

  baseUrl = `http://127.0.0.1:${server.port}/`;
  const credsPath = path.join(authDir, 'credentials.json');
  writeFileSync(
    credsPath,
    JSON.stringify({
      url: baseUrl,
      webId: `${baseUrl}alice/profile/card#me`,
      podUrl: `${baseUrl}alice/`,
      authType: 'oidc_oauth',
      secrets: {
        oidcRefreshToken: 'dummy-refresh',
        oidcAccessToken: 'dummy-access',
        oidcExpiresAt: '2099-01-01T00:00:00.000Z',
      },
    }),
  );
  chmodSync(credsPath, 0o600);
});

afterAll(() => {
  wsClients.clear();
  server?.stop(true);
  if (tempHome) rmSync(tempHome, { recursive: true, force: true });
});

describe('xpod watch CLI command', () => {
  it('shows watch options in --help', async () => {
    const result = await runCliSubprocess(['watch', '--help']);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('watch <path>');
    for (const flag of ['--once', '--if-none-match', '--timeout', '--interval', '--json', '--url']) {
      expect(result.stdout).toContain(flag);
    }
  });

  it('emits a single JSON envelope immediately with --once --if-none-match --json when ETag differs', async () => {
    currentEtag = '"etag-2"';
    const result = await runCliSubprocess([
      'watch',
      'test.txt',
      '--once',
      '--if-none-match',
      '"etag-1"',
      '--json',
    ]);
    expect(result.status).toBe(0);
    const envelope = JSON.parse(result.stdout.trim());
    expect(envelope.ok).toBe(true);
    expect(envelope.code).toBe('ok');
    expect(envelope.data.source).toBe('initial');
    expect(envelope.data.etag).toBe('"etag-2"');
    expect(envelope.data.previousEtag).toBe('"etag-1"');
    expect(envelope.data.resourceUrl).toBe(`${baseUrl}alice/test.txt`);
  });

  it('exits 0 quickly on real WebSocket notification with --once --json', async () => {
    currentEtag = '"etag-ws-1"';
    const childPromise = runCliSubprocess([
      'watch',
      'test.txt',
      '--once',
      '--if-none-match',
      '"etag-ws-1"',
      '--interval',
      '60',
      '--timeout',
      '10',
      '--json',
    ]);

    const deadline = Date.now() + 3_000;
    while (wsClients.size === 0 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 15));
    }
    expect(wsClients.size).toBeGreaterThan(0);

    currentEtag = '"etag-ws-2"';
    for (const ws of wsClients) {
      ws.send(JSON.stringify({ type: 'Update' }));
    }

    const result = await childPromise;
    expect(result.status).toBe(0);
    const envelope = JSON.parse(result.stdout.trim());
    expect(envelope.ok).toBe(true);
    expect(envelope.code).toBe('ok');
    expect(envelope.data.source).toBe('websocket');
    expect(envelope.data.etag).toBe('"etag-ws-2"');
    expect(envelope.data.previousEtag).toBe('"etag-ws-1"');
  });

  it('exits non-zero with structured timeout error when --timeout expires', async () => {
    currentEtag = '"etag-same"';
    const result = await runCliSubprocess([
      'watch',
      'test.txt',
      '--once',
      '--if-none-match',
      '"etag-same"',
      '--timeout',
      '0.2',
      '--interval',
      '60',
      '--json',
    ]);
    expect(result.status).toBe(1);
    const envelope = JSON.parse(result.stdout.trim());
    expect(envelope.ok).toBe(false);
    expect(envelope.code).toBe('timeout');
  });

  it('rejects non-positive --interval and --timeout', async () => {
    const badInterval = await runCliSubprocess(['watch', 'test.txt', '--interval', '0', '--json']);
    expect(badInterval.status).toBe(1);
    expect(JSON.parse(badInterval.stdout.trim()).code).toBe('invalid_argument');

    const badTimeout = await runCliSubprocess(['watch', 'test.txt', '--timeout', '-1', '--json']);
    expect(badTimeout.status).toBe(1);
    expect(JSON.parse(badTimeout.stdout.trim()).code).toBe('invalid_argument');
  });
});
