import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { executeOAuthRefreshRequest, safeJson } from '../../oauth/tokenTransport';
import { ColdStorageUnavailableError, type ColdFileObjects } from './ColdFileObjects';

const origin = 'https://www.googleapis.com';
const files = origin + '/drive/v3/files';
const validId = /^[a-zA-Z0-9_-]{1,256}$/u;

export class DriveUnavailable extends ColdStorageUnavailableError {}

export function googleDriveToken(path: string): () => Promise<string> {
  let pending: Promise<string> | undefined;
  let expires = 0;
  async function refresh(): Promise<string> {
    const cfg = JSON.parse(await readFile(path, 'utf8'));
    if (![cfg?.client_id, cfg?.client_secret, cfg?.refresh_token].every(v => typeof v === 'string' && v)) {
      throw new DriveUnavailable('Invalid Google Drive credentials');
    }
    const { ok, body } = await executeOAuthRefreshRequest(fetch, init => ({
      ...init, redirect: 'error', signal: AbortSignal.timeout(30000),
    }), { endpoint: 'https://oauth2.googleapis.com/token' }, cfg.client_id, cfg.refresh_token, {
      clientSecret: cfg.client_secret,
    });
    if (!ok || typeof body.access_token !== 'string' || !body.access_token) {
      throw new DriveUnavailable('Google Drive authorization failed');
    }
    expires = Date.now() + ((Number(body.expires_in) || 0) - 60) * 1000;
    return body.access_token;
  }
  return () => {
    if (!pending || Date.now() >= expires) {
      expires = Infinity;
      pending = refresh().catch(() => {
        pending = undefined;
        throw new DriveUnavailable('Google Drive authorization failed');
      });
    }
    return pending;
  };
}

// Keep unverified bytes out of Pod responses. Uploads also need a known length.
async function stage(source: Readable, path: string) {
  const hash = createHash('sha256');
  let size = 0;
  await pipeline(source, new Transform({
    transform(chunk, _, done) {
      size += chunk.length;
      hash.update(chunk);
      done(null, chunk);
    },
  }), createWriteStream(path, { flags: 'wx', mode: 0o600 }));
  return { size, digest: hash.digest('hex') };
}

function binding(resource: string, id: string, digest: string): string {
  return createHash('sha256').update(JSON.stringify([resource, id, digest])).digest('hex');
}

function parse(resource: string, version: string) {
  const [id, digest, tag, extra] = version.split('.');
  if (extra !== undefined || !validId.test(id) || !/^[a-f0-9]{64}$/u.test(digest) ||
      tag !== binding(resource, id, digest)) throw new DriveUnavailable('Invalid Google Drive reference');
  return { id, digest };
}

export class GoogleDriveObjects implements ColdFileObjects {
  public constructor(private readonly token: () => Promise<string>) {}

  private async request(url: string, init: RequestInit = {}): Promise<Response> {
    const headers = new Headers(init.headers);
    headers.set('Authorization', 'Bearer ' + await this.token());
    const response = await fetch(url, { ...init, headers, redirect: 'error', signal: AbortSignal.timeout(1800000) })
      .catch(() => { throw new DriveUnavailable('Google Drive request failed'); });
    if (!response.ok && !(init.method === 'DELETE' && response.status === 404)) {
      await response.body?.cancel();
      throw new DriveUnavailable('Google Drive returned HTTP ' + response.status);
    }
    return response;
  }

  public async put(resource: string, source: Readable): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), 'xpod-drive-'));
    const path = join(dir, 'body');
    try {
      const { size, digest } = await stage(source, path);
      const start = await this.request(origin + '/upload/drive/v3/files?uploadType=resumable&fields=id,sha256Checksum', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Upload-Content-Length': String(size),
          'X-Upload-Content-Type': 'application/octet-stream' },
        body: JSON.stringify({ parents: ['appDataFolder'], name: createHash('sha256').update(resource).digest('hex') }),
      });
      const location = start.headers.get('location');
      await start.body?.cancel();
      if (!location || !location.startsWith(origin + '/upload/')) throw new DriveUnavailable('Invalid upload location');
      const stream = size ? createReadStream(path) : undefined;
      try {
        const response = await this.request(location, {
          method: 'PUT', headers: { 'Content-Length': String(size), 'Content-Type': 'application/octet-stream' },
          body: stream ?? '', duplex: 'half',
        } as RequestInit);
        const { id, sha256Checksum } = await safeJson(response);
        if (typeof id !== 'string' || !validId.test(id)) throw new DriveUnavailable('Invalid Drive file ID');
        const version = [id, digest, binding(resource, id, digest)].join('.');
        if (sha256Checksum !== digest) {
          await this.delete(resource, version);
          throw new DriveUnavailable('Google Drive upload checksum mismatch');
        }
        return version;
      } finally {
        stream?.destroy();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  public async get(resource: string, version: string): Promise<Readable> {
    const { id, digest } = parse(resource, version);
    const dir = await mkdtemp(join(tmpdir(), 'xpod-drive-'));
    const path = join(dir, 'body');
    try {
      const response = await this.request(files + '/' + id + '?alt=media');
      if (!response.body) throw new DriveUnavailable('Missing Google Drive body');
      const source = Readable.fromWeb(response.body as Parameters<typeof Readable.fromWeb>[0]);
      if ((await stage(source, path)).digest !== digest) throw new DriveUnavailable('Google Drive content changed');
      const stream = createReadStream(path);
      stream.once('close', () => void rm(dir, { recursive: true, force: true }).catch(() => undefined));
      return stream;
    } catch (error) {
      await rm(dir, { recursive: true, force: true });
      throw error;
    }
  }

  public async delete(resource: string, version: string): Promise<void> {
    const { id } = parse(resource, version);
    await this.request(files + '/' + id, { method: 'DELETE' });
  }
}
