#!/usr/bin/env bun
/**
 * A loopback npm registry for release candidates (docs/module-publication-v2.md §7 S5).
 *
 * It answers metadata and tarball requests for the module packages given on the command
 * line from those exact files, and forwards every other request to the upstream registry,
 * so a packaged desktop pointed at it (`NPM_CONFIG_REGISTRY`) installs the candidate's own
 * module while its dependencies still come from npm.
 *
 * Usage: bun scripts/module-release/local-registry.ts --package <module.tgz> [--package …]
 *          --url-file <path> [--upstream https://registry.npmjs.org]
 */
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { gunzipSync } from 'node:zlib';

interface Served { name: string; version: string; bytes: Buffer; integrity: string; shasum: string; manifest: Record<string, unknown> }

/** The package manifest inside an npm tarball (`package/package.json`). */
function packedManifest(tarball: Buffer): Record<string, unknown> {
  const tar = gunzipSync(tarball);
  for (let offset = 0; offset + 512 <= tar.length;) {
    const name = tar.subarray(offset, offset + 100).toString('utf8').replace(/\0.*$/s, '');
    if (!name) break;
    const size = Number.parseInt(tar.subarray(offset + 124, offset + 136).toString('utf8').replace(/\0.*$/s, '').trim() || '0', 8);
    if (name === 'package/package.json') return JSON.parse(tar.subarray(offset + 512, offset + 512 + size).toString('utf8'));
    offset += 512 + Math.ceil(size / 512) * 512;
  }
  throw new Error('package/package.json not found in tarball');
}

export function servedPackage(file: string): Served {
  const bytes = readFileSync(file);
  const manifest = packedManifest(bytes);
  if (typeof manifest.name !== 'string' || typeof manifest.version !== 'string') throw new Error(`${file} has no name and version`);
  return { name: manifest.name, version: manifest.version, bytes, manifest,
    integrity: `sha512-${createHash('sha512').update(bytes).digest('base64')}`,
    shasum: createHash('sha1').update(bytes).digest('hex') };
}

export async function startLocalRegistry(packages: Served[], upstream = 'https://registry.npmjs.org'): Promise<{ url: string; stop: () => Promise<void> }> {
  const byName = new Map(packages.map(row => [row.name, row]));
  const tarballPath = (row: Served) => `/${row.name}/-/${row.name.split('/').pop()}-${row.version}.tgz`;
  const answer = async (request: IncomingMessage, origin: string): Promise<{ status: number; headers: Record<string, string>; body: Buffer }> => {
    const url = new URL(request.url ?? '/', origin);
    const json = (value: unknown) => ({ status: 200, headers: { 'content-type': 'application/json' }, body: Buffer.from(JSON.stringify(value)) });
    const segments = decodeURIComponent(url.pathname).split('/').filter(Boolean);
    const name = segments[0]?.startsWith('@') ? `${segments[0]}/${segments[1]}` : segments[0];
    const rest = segments.slice(name?.includes('/') ? 2 : 1);
    const served = name ? byName.get(name) : undefined;
    if (served) {
      const dist = { integrity: served.integrity, shasum: served.shasum, tarball: `${origin}${tarballPath(served)}` };
      const version = { ...served.manifest, dist };
      if (rest.length === 0) return json({ name: served.name, 'dist-tags': { latest: served.version }, versions: { [served.version]: version } });
      if (rest.length === 1 && (rest[0] === served.version || rest[0] === 'latest')) return json(version);
      if (rest[0] === '-' && decodeURIComponent(url.pathname) === tarballPath(served)) {
        return { status: 200, headers: { 'content-type': 'application/octet-stream' }, body: served.bytes };
      }
      return { status: 404, headers: {}, body: Buffer.from('not found') };
    }
    if (request.method !== 'GET' && request.method !== 'HEAD') return { status: 405, headers: {}, body: Buffer.from('read-only registry') };
    // Everything else is npm's. Package documents name absolute tarball URLs, so
    // only metadata passes through here; fetch decodes the body.
    const headers: Record<string, string> = {};
    if (typeof request.headers.accept === 'string') headers.accept = request.headers.accept;
    const response = await fetch(`${upstream}${url.pathname}${url.search}`, { method: request.method, headers, redirect: 'follow' });
    const contentType = response.headers.get('content-type');
    return { status: response.status, headers: contentType ? { 'content-type': contentType } : {}, body: Buffer.from(await response.arrayBuffer()) };
  };
  const server = createServer((request, response) => {
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    answer(request, origin).then(({ status, headers, body }) => {
      response.writeHead(status, { ...headers, 'content-length': String(body.length) });
      response.end(request.method === 'HEAD' ? undefined : body);
    }, (cause: unknown) => {
      response.writeHead(502, { 'content-type': 'text/plain' });
      response.end(`upstream request failed: ${cause instanceof Error ? cause.message : String(cause)}`);
    });
  });
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', () => resolve()); });
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    stop: () => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); }),
  };
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const values = (flag: string) => args.flatMap((value, index) => (args[index - 1] === flag ? [value] : []));
  const packages = values('--package'); const urlFile = values('--url-file')[0];
  if (!packages.length || !urlFile) {
    console.error('usage: local-registry.ts --package <module.tgz> [--package …] --url-file <path> [--upstream <url>]');
    process.exit(2);
  }
  const registry = await startLocalRegistry(packages.map(servedPackage), values('--upstream')[0]);
  writeFileSync(urlFile, registry.url + '\n');
  console.log(`local registry ${registry.url} serving ${packages.length} package(s)`);
}
