import { afterEach, describe, expect, it } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { c as packTar } from 'tar';
import { servedPackage, startLocalRegistry } from '../../scripts/module-release/local-registry';

const roots: string[] = [];
const stops: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const stop of stops.splice(0)) await stop();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

async function modulePackage() {
  const base = path.resolve('.test-data/module-release-local-registry'); mkdirSync(base, { recursive: true });
  const root = mkdtempSync(path.join(base, 'case-')); roots.push(root);
  mkdirSync(path.join(root, 'package'));
  writeFileSync(path.join(root, 'package/package.json'), JSON.stringify({ name: '@undefineds.co/xpod-api', version: '1.2.3', dependencies: { ws: '8.21.1' } }));
  const file = path.join(root, 'api.tgz');
  await packTar({ gzip: true, file, cwd: root }, ['package']);
  return file;
}

describe('local release-candidate registry', () => {
  it('serves the given package from its exact bytes and forwards everything else upstream', async () => {
    const file = await modulePackage();
    const served = servedPackage(file);
    const upstreamCalls: string[] = [];
    const upstream = createServer((request, response) => {
      upstreamCalls.push(request.url ?? '');
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ name: 'ws', from: 'upstream' }));
    });
    await new Promise<void>(resolve => upstream.listen(0, '127.0.0.1', () => resolve()));
    stops.push(() => new Promise<void>(resolve => upstream.close(() => resolve())));
    const registry = await startLocalRegistry([served], `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`);
    stops.push(registry.stop);

    const metadata = await (await fetch(`${registry.url}/${encodeURIComponent('@undefineds.co/xpod-api')}/1.2.3`)).json() as any;
    expect(metadata.name).toBe('@undefineds.co/xpod-api');
    expect(metadata.dependencies).toEqual({ ws: '8.21.1' });
    expect(new URL(metadata.dist.tarball).origin).toBe(registry.url);
    const bytes = Buffer.from(await (await fetch(metadata.dist.tarball)).arrayBuffer());
    expect(`sha512-${createHash('sha512').update(bytes).digest('base64')}`).toBe(metadata.dist.integrity);
    expect(bytes.equals(served.bytes)).toBe(true);
    const packument = await (await fetch(`${registry.url}/@undefineds.co%2fxpod-api`)).json() as any;
    expect(packument['dist-tags'].latest).toBe('1.2.3');
    expect((await fetch(`${registry.url}/@undefineds.co%2fxpod-api/9.9.9`)).status).toBe(404);

    expect(await (await fetch(`${registry.url}/ws`)).json()).toEqual({ name: 'ws', from: 'upstream' });
    expect(upstreamCalls).toEqual(['/ws']);
    expect((await fetch(`${registry.url}/ws`, { method: 'PUT', body: '{}' })).status).toBe(405);
  });
});
