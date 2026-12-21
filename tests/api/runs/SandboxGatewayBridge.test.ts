import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer, request, type Server } from 'node:http';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { isSandboxGatewayRoute, openSandboxGatewayBridge, type SandboxGatewayBridge } from '../../../src/api/runs/SandboxGatewayBridge';
import { MacOSSandbox } from '../../../src/terminal/sandbox';

const dataRoot = path.resolve('.test-data/sandbox-gateway-bridge');

function viaSocket(socketPath: string, method: string, urlPath: string, body?: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = request({ socketPath, method, path: urlPath, headers: { host: 'sandbox.invalid', 'content-type': 'application/json' } }, (res) => {
      let text = '';
      res.on('data', chunk => { text += chunk; });
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: text }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

describe('sandbox gateway bridge', () => {
  let gateway: Server;
  let internal: Server;
  let internalHits = 0;
  const seen: Array<{ method?: string; url?: string; host?: string; body: string }> = [];
  let bridge: SandboxGatewayBridge;
  let directory: string;

  beforeAll(async () => {
    mkdirSync(dataRoot, { recursive: true });
    directory = mkdtempSync(path.join(dataRoot, 'run-'));
    gateway = createServer(async (req, res) => {
      let body = '';
      for await (const chunk of req) body += chunk;
      seen.push({ method: req.method, url: req.url, host: req.headers.host, body });
      res.writeHead(200, { 'content-type': 'application/json' }).end('{"ok":true}');
    });
    internal = createServer((_req, res) => { internalHits += 1; res.end('internal'); });
    await Promise.all([gateway, internal].map(server => new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))));
    const port = (gateway.address() as { port: number }).port;
    bridge = await openSandboxGatewayBridge({
      targetBaseUrl: `http://127.0.0.1:${port}/v1`, socketPath: path.join(directory, 'gateway.sock'),
    });
  }, 30_000);

  afterAll(async () => {
    await bridge?.close();
    await Promise.all([gateway, internal].map(server => new Promise<void>(resolve => server.close(() => resolve()))));
    rmSync(dataRoot, { recursive: true, force: true });
  });

  it('allows only inference routes under the gateway base', () => {
    expect(isSandboxGatewayRoute('/v1/chat/completions', '/v1')).toBe(true);
    expect(isSandboxGatewayRoute('/v1/responses?stream=true', '/v1/')).toBe(true);
    expect(isSandboxGatewayRoute('/v1/models', '/v1')).toBe(true);
    for (const denied of ['/v1/runs/pending', '/alice/profile/card', '/v1/chat/completions/../../admin', '/v1/%2e%2e/admin', '/v1', '/v2/chat/completions']) {
      expect(isSandboxGatewayRoute(denied, '/v1')).toBe(false);
    }
  });

  it('forwards inference requests to the configured gateway and refuses everything else', async () => {
    await expect(viaSocket(bridge.socketPath, 'POST', '/v1/chat/completions', '{"model":"m"}')).resolves
      .toEqual({ status: 200, body: '{"ok":true}' });
    expect(seen.at(-1)).toMatchObject({ method: 'POST', url: '/v1/chat/completions', body: '{"model":"m"}' });
    expect(seen.at(-1)?.host).toMatch(/^127\.0\.0\.1:\d+$/u);
    const before = seen.length;
    expect((await viaSocket(bridge.socketPath, 'GET', '/alice/private.ttl')).status).toBe(403);
    expect((await viaSocket(bridge.socketPath, 'POST', '/v1/runs/pending')).status).toBe(403);
    expect(seen).toHaveLength(before);
  });

  it.runIf(process.platform === 'darwin')('an isolated sandbox cannot reach internal TCP but can reach its bridge', async () => {
    const sandbox = new MacOSSandbox();
    await expect(sandbox.probeNetworkIsolation()).resolves.toBe(true);
    const internalPort = (internal.address() as { port: number }).port;
    // 169.254.169.254 stands in for a cloud metadata endpoint; any TCP must fail.
    const script = `
      const net = require('net'); const http = require('http');
      const tcp = (host, port) => new Promise(r => net.connect(port, host).on('connect', () => r('open')).on('error', () => r('blocked')));
      (async () => {
        const internal = await tcp('127.0.0.1', ${internalPort});
        const metadata = await tcp('169.254.169.254', 80);
        const bridged = await new Promise(r => http.request({ socketPath: process.argv[1], method: 'POST', path: '/v1/chat/completions' },
          res => r(res.statusCode)).on('error', e => r(String(e.code))).end('{}'));
        process.stdout.write(JSON.stringify({ internal, metadata, bridged }));
      })();`;
    const { process: child } = sandbox.launch({
      workdir: directory, command: process.execPath, args: ['-e', script, bridge.socketPath], env: {},
      isolateNetwork: true, allowUnixSockets: [bridge.socketPath],
    });
    let output = '';
    child.stdout?.on('data', chunk => { output += chunk; });
    await new Promise(resolve => child.on('close', resolve));
    expect(JSON.parse(output)).toEqual({ internal: 'blocked', metadata: 'blocked', bridged: 200 });
    expect(internalHits).toBe(0);
  }, 30_000);
});
