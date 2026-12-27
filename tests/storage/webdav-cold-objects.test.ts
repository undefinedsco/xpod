import { createHash } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Readable } from 'node:stream';
import { text } from 'node:stream/consumers';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ColdStorageUnavailableError } from '../../src/storage/accessors/ColdFileObjects';
import { resolveColdFileBackend } from '../../src/storage/accessors/ColdFileBackendRegistry';
import {
  WebDavColdFileObjects,
  WebDavUnavailable,
  createWebDavColdFileObjects,
} from '../../src/storage/accessors/WebDavColdFileObjects';

const RESOURCE = 'https://pod.example/alice/video.mp4';
const USERNAME = 'dav-user';
const PASSWORD = 'super-secret-dav-password';
const EXPECTED_AUTH = `Basic ${Buffer.from(`${USERNAME}:${PASSWORD}`, 'utf8').toString('base64')}`;

async function readBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

describe('WebDavColdFileObjects', () => {
  const collections = new Set<string>(['/dav', '/dav/nested']);
  const files = new Map<string, Buffer>();
  const requestLog: Array<{ method: string; path: string; status: number }> = [];
  let server: ReturnType<typeof createServer>;
  let baseUrl = '';

  beforeAll(async () => {
    server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const pathname = url.pathname.length > 1 ? url.pathname.replace(/\/+$/u, '') : url.pathname;
      const respond = (status: number, body?: string | Buffer, headers?: Record<string, string>) => {
        requestLog.push({ method: req.method ?? '', path: pathname, status });
        res.writeHead(status, headers);
        res.end(body);
      };

      if (pathname === '/redirect-test') {
        respond(302, undefined, { location: 'https://evil.example/leak' });
        return;
      }

      if (req.headers.authorization !== EXPECTED_AUTH) {
        respond(401, 'Unauthorized');
        return;
      }

      if (req.method === 'MKCOL') {
        if (collections.has(pathname)) {
          respond(405);
          return;
        }
        const parent = pathname.slice(0, pathname.lastIndexOf('/')) || '/';
        if (!collections.has(parent)) {
          respond(409);
          return;
        }
        collections.add(pathname);
        respond(201);
        return;
      }

      if (req.method === 'PUT') {
        const parent = pathname.slice(0, pathname.lastIndexOf('/')) || '/';
        if (!collections.has(parent)) {
          respond(409);
          return;
        }
        files.set(pathname, await readBody(req));
        respond(201);
        return;
      }

      if (req.method === 'GET') {
        const data = files.get(pathname);
        if (!data) {
          respond(404);
          return;
        }
        respond(200, data, { 'Content-Type': 'application/octet-stream' });
        return;
      }

      if (req.method === 'DELETE') {
        const existed = files.delete(pathname);
        respond(existed ? 204 : 404);
        return;
      }

      respond(501);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const address = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${address.port}/dav`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  });

  it('recursively creates parent collections via MKCOL, round trips PUT/GET, rejects tampering, and deletes idempotently', async () => {
    requestLog.length = 0;
    const backend = new WebDavColdFileObjects({
      url: baseUrl,
      username: USERNAME,
      password: PASSWORD,
      rootPath: '/nested',
    });

    const payload = 'webdav cold storage payload';
    const digest = createHash('sha256').update(payload).digest('hex');
    const shard = createHash('sha256').update(RESOURCE).digest('hex').slice(0, 2);

    const version = await backend.put(RESOURCE, Readable.from([payload]));
    expect(version).toMatch(new RegExp(`^v1\\.[a-f0-9-]{36}\\.${digest}\\.[a-f0-9]{64}$`, 'u'));

    // Verify MKCOL recursion stayed strictly under <baseUrl> (/dav/nested).
    const mkcolPaths = requestLog.filter((entry) => entry.method === 'MKCOL').map((entry) => entry.path);
    expect(mkcolPaths).toContain('/dav/nested/xpod');
    expect(mkcolPaths).toContain('/dav/nested/xpod/cold-files');
    expect(mkcolPaths).toContain('/dav/nested/xpod/cold-files/v1');
    expect(mkcolPaths).toContain(`/dav/nested/xpod/cold-files/v1/${shard}`);
    expect(mkcolPaths.every((path) => path.startsWith('/dav/nested/'))).toBe(true);

    // Round trip GET.
    expect(await text(await backend.get(RESOURCE, version))).toBe(payload);

    // Empty object round trip reuses existing collections (405 treated as ready).
    const emptyVersion = await backend.put(RESOURCE, Readable.from(['']));
    expect(await text(await backend.get(RESOURCE, emptyVersion))).toBe('');

    // Wrong-resource binding rejection.
    await expect(backend.get(`${RESOURCE}.other`, version)).rejects.toThrow(WebDavUnavailable);
    await expect(backend.delete(`${RESOURCE}.other`, version)).rejects.toThrow(WebDavUnavailable);

    // SHA-256 tamper rejection on GET.
    const uuid = version.split('.')[1];
    const objectPath = `/dav/nested/xpod/cold-files/v1/${shard}/${createHash('sha256').update(RESOURCE).digest('hex')}-${uuid}`;
    expect(files.has(objectPath)).toBe(true);
    files.set(objectPath, Buffer.from('corrupted data'));
    await expect(backend.get(RESOURCE, version)).rejects.toThrow('content changed');

    // DELETE succeeds (204) and repeating DELETE (404) is idempotent.
    await backend.delete(RESOURCE, version);
    expect(files.has(objectPath)).toBe(false);
    await backend.delete(RESOURCE, version);
    await backend.delete(RESOURCE, emptyVersion);
  });

  it('maps auth failures to ColdStorageUnavailableError without leaking passwords', async () => {
    const backend = new WebDavColdFileObjects({
      url: baseUrl,
      username: USERNAME,
      password: 'wrong-secret-password',
    });
    let caught: unknown;
    try {
      await backend.put(RESOURCE, Readable.from(['data']));
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(WebDavUnavailable);
    expect(caught).toBeInstanceOf(ColdStorageUnavailableError);
    expect((caught as Error).message).toContain('401');
    expect((caught as Error).message).not.toContain('wrong-secret-password');
    expect((caught as Error).message).not.toContain('Basic ');
  });

  it('refuses to follow redirects with Basic Auth credentials', async () => {
    const backend = new WebDavColdFileObjects({
      url: `${baseUrl.replace('/dav', '')}/redirect-test`,
      username: USERNAME,
      password: PASSWORD,
    });
    await expect(backend.put(RESOURCE, Readable.from(['data']))).rejects.toThrow(WebDavUnavailable);
  });

  it('enforces HTTPS by default and allows HTTP only for loopback or explicit allowInsecureHttp', () => {
    expect(() => new WebDavColdFileObjects({
      url: 'http://nas.example/dav',
      username: USERNAME,
      password: PASSWORD,
    })).toThrow('HTTPS');

    expect(() => new WebDavColdFileObjects({
      url: 'http://nas.example/dav',
      username: USERNAME,
      password: PASSWORD,
      allowInsecureHttp: true,
    })).not.toThrow();

    expect(() => new WebDavColdFileObjects({
      url: 'http://127.0.0.1:8080/dav',
      username: USERNAME,
      password: PASSWORD,
    })).not.toThrow();

    expect(() => new WebDavColdFileObjects({
      url: 'http://localhost:8080/dav',
      username: USERNAME,
      password: PASSWORD,
    })).not.toThrow();

    expect(() => new WebDavColdFileObjects({
      url: 'https://dav.example/base',
      username: USERNAME,
      password: PASSWORD,
      rootPath: '../escape',
    })).toThrow('Invalid WebDAV path');

    expect(() => new WebDavColdFileObjects({
      url: 'https://user:pass@dav.example/base',
      username: USERNAME,
      password: PASSWORD,
    })).toThrow('Invalid WebDAV URL');
  });

  it('registers mutually exclusive webdav backend in ColdFileBackendRegistry', () => {
    expect(resolveColdFileBackend({ env: { XPOD_WEBDAV_CREDENTIALS: '/run/secrets/webdav.json' } }).id).toBe('webdav');
    expect(() => resolveColdFileBackend({
      coldDiskPath: '/mnt/cold',
      env: { XPOD_WEBDAV_CREDENTIALS: '/run/secrets/webdav.json' },
    })).toThrow('Configure only one cold storage destination');
  });
});

it.runIf(process.env.XPOD_TEST_WEBDAV_FILE)('round trips a disposable object on WebDAV', async () => {
  const backend = createWebDavColdFileObjects(process.env.XPOD_TEST_WEBDAV_FILE!);
  const payload = `xpod-webdav-test-${crypto.randomUUID()}`;
  const version = await backend.put(RESOURCE, Readable.from([payload]));
  try {
    expect(await text(await backend.get(RESOURCE, version))).toBe(payload);
  } finally {
    await backend.delete(RESOURCE, version);
  }
  await expect(backend.get(RESOURCE, version)).rejects.toThrow(WebDavUnavailable);
}, 120_000);
