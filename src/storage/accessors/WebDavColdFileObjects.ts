import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { ColdStorageUnavailableError, type ColdFileObjects } from './ColdFileObjects';

const VALID_UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;
const VALID_SHA256 = /^[a-f0-9]{64}$/u;
const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/u;
const REQUEST_TIMEOUT_MS = 1_800_000;
const OBJECT_COLLECTION_PREFIX = ['xpod', 'cold-files', 'v1'] as const;

export class WebDavUnavailable extends ColdStorageUnavailableError {}

export interface WebDavCredentials {
  url: string;
  username: string;
  password: string;
  rootPath?: string;
  allowInsecureHttp?: boolean;
}

interface NormalizedWebDavConfig {
  baseUrl: string;
  authorization: string;
}

function normalizePathSegments(rawPath: string): string[] {
  if (CONTROL_CHAR_PATTERN.test(rawPath) || rawPath.includes('\\')) {
    throw new WebDavUnavailable('Invalid WebDAV path');
  }
  const trimmed = rawPath.replace(/^\/+|\/+$/gu, '');
  if (!trimmed) {
    return [];
  }
  const segments = trimmed.split('/');
  for (const segment of segments) {
    if (!segment || segment === '.' || segment === '..') {
      throw new WebDavUnavailable('Invalid WebDAV path');
    }
  }
  return segments;
}

function isLoopbackHost(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return lower === '127.0.0.1' || lower === 'localhost';
}

function normalizeWebDavConfig(input: unknown): NormalizedWebDavConfig {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new WebDavUnavailable('Invalid WebDAV credentials');
  }
  const record = input as Record<string, unknown>;
  if (
    typeof record.url !== 'string' || !record.url
    || typeof record.username !== 'string' || !record.username
    || typeof record.password !== 'string' || !record.password
  ) {
    throw new WebDavUnavailable('Invalid WebDAV credentials');
  }
  if (record.allowInsecureHttp !== undefined && typeof record.allowInsecureHttp !== 'boolean') {
    throw new WebDavUnavailable('Invalid WebDAV credentials');
  }
  if (record.rootPath !== undefined && typeof record.rootPath !== 'string') {
    throw new WebDavUnavailable('Invalid WebDAV credentials');
  }

  let parsed: URL;
  try {
    parsed = new URL(record.url);
  } catch {
    throw new WebDavUnavailable('Invalid WebDAV URL');
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new WebDavUnavailable('Invalid WebDAV URL');
  }
  if (parsed.protocol !== 'https:') {
    const httpAllowed = parsed.protocol === 'http:'
      && (isLoopbackHost(parsed.hostname) || record.allowInsecureHttp === true);
    if (!httpAllowed) {
      throw new WebDavUnavailable('WebDAV requires HTTPS');
    }
  }

  const urlSegments = normalizePathSegments(decodeURIComponent(parsed.pathname));
  const rootSegments = record.rootPath ? normalizePathSegments(record.rootPath) : [];
  const baseSegments = [...urlSegments, ...rootSegments].map((segment) => encodeURIComponent(segment));
  const basePath = baseSegments.length > 0 ? `/${baseSegments.join('/')}` : '';
  const authorization = `Basic ${Buffer.from(`${record.username}:${record.password}`, 'utf8').toString('base64')}`;

  return {
    baseUrl: `${parsed.origin}${basePath}`,
    authorization,
  };
}

export async function loadWebDavConfig(path: string): Promise<WebDavCredentials> {
  let raw: string;
  try {
    raw = await readFile(path, 'utf8');
  } catch {
    throw new WebDavUnavailable('Unable to read WebDAV credentials');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new WebDavUnavailable('Invalid WebDAV credentials');
  }
  normalizeWebDavConfig(parsed);
  return parsed as WebDavCredentials;
}

export function createWebDavColdFileObjects(credentialsPath: string): WebDavColdFileObjects {
  let cached: Promise<NormalizedWebDavConfig> | undefined;
  const load = (): Promise<NormalizedWebDavConfig> => {
    if (!cached) {
      cached = loadWebDavConfig(credentialsPath)
        .then((cfg) => normalizeWebDavConfig(cfg))
        .catch((error) => {
          cached = undefined;
          throw error;
        });
    }
    return cached;
  };
  return new WebDavColdFileObjects(load);
}

async function stage(source: Readable, filePath: string): Promise<{ size: number; digest: string }> {
  const hash = createHash('sha256');
  let size = 0;
  await pipeline(
    source,
    new Transform({
      transform(chunk: Buffer, _encoding, done) {
        size += chunk.length;
        hash.update(chunk);
        done(null, chunk);
      },
    }),
    createWriteStream(filePath, { flags: 'wx', mode: 0o600 }),
  );
  return { size, digest: hash.digest('hex') };
}

function binding(resource: string, uuid: string, digest: string): string {
  return createHash('sha256').update(JSON.stringify(['webdav', resource, uuid, digest])).digest('hex');
}

function tagsMatch(actual: string, expected: string): boolean {
  const actualBuf = Buffer.from(actual, 'utf8');
  const expectedBuf = Buffer.from(expected, 'utf8');
  return actualBuf.length === expectedBuf.length && timingSafeEqual(actualBuf, expectedBuf);
}

function parseVersion(resource: string, version: string): { uuid: string; digest: string } {
  const parts = version.split('.');
  if (parts.length !== 4) {
    throw new WebDavUnavailable('Invalid WebDAV reference');
  }
  const [prefix, uuid, digest, tag] = parts;
  if (
    prefix !== 'v1'
    || !VALID_UUID.test(uuid)
    || !VALID_SHA256.test(digest)
    || !tagsMatch(tag, binding(resource, uuid, digest))
  ) {
    throw new WebDavUnavailable('Invalid WebDAV reference');
  }
  return { uuid, digest };
}

function objectParts(resource: string, uuid: string): { shard: string; name: string } {
  const resourceHash = createHash('sha256').update(resource).digest('hex');
  return {
    shard: resourceHash.slice(0, 2),
    name: `${resourceHash}-${uuid}`,
  };
}

export class WebDavColdFileObjects implements ColdFileObjects {
  private readonly getConfig: () => Promise<NormalizedWebDavConfig>;

  public constructor(config: WebDavCredentials | (() => Promise<NormalizedWebDavConfig>)) {
    if (typeof config === 'function') {
      this.getConfig = config;
    } else {
      const normalized = normalizeWebDavConfig(config);
      this.getConfig = async () => normalized;
    }
  }

  private async request(
    url: string,
    authorization: string,
    init: RequestInit = {},
    redirect: RequestRedirect = 'error',
  ): Promise<Response> {
    const headers = new Headers(init.headers);
    headers.set('Authorization', authorization);
    try {
      return await fetch(url, {
        ...init,
        headers,
        redirect,
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch {
      throw new WebDavUnavailable('WebDAV request failed');
    }
  }

  private async ensureCollection(config: NormalizedWebDavConfig, segments: string[]): Promise<void> {
    const url = `${config.baseUrl}/${segments.join('/')}/`;
    const attempt = async (): Promise<Response> => this.request(
      url,
      config.authorization,
      { method: 'MKCOL' },
      'manual',
    );
    let response = await attempt();
    if (response.status === 201 || response.status === 405 || response.status === 301) {
      await response.body?.cancel();
      return;
    }
    if (response.status === 409) {
      await response.body?.cancel();
      if (segments.length <= 1) {
        throw new WebDavUnavailable('WebDAV base collection missing (HTTP 409)');
      }
      await this.ensureCollection(config, segments.slice(0, -1));
      response = await attempt();
      if (response.status === 201 || response.status === 405 || response.status === 301) {
        await response.body?.cancel();
        return;
      }
    }
    const { status } = response;
    await response.body?.cancel();
    throw new WebDavUnavailable(`WebDAV MKCOL returned HTTP ${status}`);
  }

  public async put(resource: string, source: Readable): Promise<string> {
    const config = await this.getConfig();
    const dir = await mkdtemp(join(tmpdir(), 'xpod-webdav-'));
    const tempFile = join(dir, 'body');
    try {
      const { size, digest } = await stage(source, tempFile);
      const uuid = randomUUID();
      const { shard, name } = objectParts(resource, uuid);
      const collectionSegments = [...OBJECT_COLLECTION_PREFIX, shard];
      await this.ensureCollection(config, collectionSegments);

      const objectUrl = `${config.baseUrl}/${collectionSegments.join('/')}/${name}`;
      const stream = size > 0 ? createReadStream(tempFile) : undefined;
      try {
        const response = await this.request(objectUrl, config.authorization, {
          method: 'PUT',
          headers: {
            'Content-Length': String(size),
            'Content-Type': 'application/octet-stream',
          },
          body: stream ?? '',
          duplex: 'half',
        } as RequestInit);
        if (!response.ok) {
          const { status } = response;
          await response.body?.cancel();
          throw new WebDavUnavailable(`WebDAV PUT returned HTTP ${status}`);
        }
        await response.body?.cancel();
      } finally {
        stream?.destroy();
      }
      return ['v1', uuid, digest, binding(resource, uuid, digest)].join('.');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  public async get(resource: string, version: string): Promise<Readable> {
    const { uuid, digest } = parseVersion(resource, version);
    const config = await this.getConfig();
    const dir = await mkdtemp(join(tmpdir(), 'xpod-webdav-'));
    const tempFile = join(dir, 'body');
    try {
      const { shard, name } = objectParts(resource, uuid);
      const objectUrl = `${config.baseUrl}/${OBJECT_COLLECTION_PREFIX.join('/')}/${shard}/${name}`;
      const response = await this.request(objectUrl, config.authorization, { method: 'GET' });
      if (!response.ok) {
        const { status } = response;
        await response.body?.cancel();
        throw new WebDavUnavailable(`WebDAV GET returned HTTP ${status}`);
      }
      if (!response.body) {
        throw new WebDavUnavailable('Missing WebDAV response body');
      }
      const bodyStream = Readable.fromWeb(response.body as Parameters<typeof Readable.fromWeb>[0]);
      if ((await stage(bodyStream, tempFile)).digest !== digest) {
        throw new WebDavUnavailable('WebDAV content changed');
      }
      const stream = createReadStream(tempFile);
      stream.once('close', () => void rm(dir, { recursive: true, force: true }).catch(() => undefined));
      return stream;
    } catch (error) {
      await rm(dir, { recursive: true, force: true });
      throw error;
    }
  }

  public async delete(resource: string, version: string): Promise<void> {
    const { uuid } = parseVersion(resource, version);
    const config = await this.getConfig();
    const { shard, name } = objectParts(resource, uuid);
    const objectUrl = `${config.baseUrl}/${OBJECT_COLLECTION_PREFIX.join('/')}/${shard}/${name}`;
    const response = await this.request(objectUrl, config.authorization, { method: 'DELETE' });
    if (response.status === 200 || response.status === 204 || response.status === 404) {
      await response.body?.cancel();
      return;
    }
    const { status } = response;
    await response.body?.cancel();
    throw new WebDavUnavailable(`WebDAV DELETE returned HTTP ${status}`);
  }
}
