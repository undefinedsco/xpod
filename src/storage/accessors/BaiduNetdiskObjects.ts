import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdtemp, open, readFile, rename, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { executeOAuthRefreshRequest, safeJson } from '../../oauth/tokenTransport';
import { ColdStorageUnavailableError, type ColdFileObjects } from './ColdFileObjects';

const OAUTH_TOKEN_ENDPOINT = 'https://openapi.baidu.com/oauth/2.0/token';
const PAN_ORIGIN = 'https://pan.baidu.com';
const PCS_ORIGIN = 'https://d.pcs.baidu.com';
const SLICE_SIZE = 4 * 1024 * 1024;
const EMPTY_MD5 = createHash('md5').update(Buffer.alloc(0)).digest('hex');
const MAX_REDIRECTS = 5;
const REQUEST_TIMEOUT_MS = 30_000;
const TRANSFER_TIMEOUT_MS = 1_800_000;
const TRUSTED_DOWNLOAD_DOMAINS = ['baidu.com', 'baidupcs.com', 'bdstatic.com'] as const;
const VALID_FS_ID = /^[0-9]{1,32}$/u;
const VALID_SHA256 = /^[a-f0-9]{64}$/u;
const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/u;

export class BaiduNetdiskUnavailable extends ColdStorageUnavailableError {}

interface BaiduNetdiskCredentialsFile {
  client_id: string;
  client_secret: string;
  refresh_token: string;
  app_name: string;
}

export interface BaiduNetdiskAuthContext {
  token: () => Promise<string>;
  appName: () => Promise<string>;
}

/** Validate Baidu Netdisk sandbox app_name against path traversal and control characters. */
export function validateBaiduAppName(value: unknown): string {
  if (
    typeof value !== 'string'
    || value.length === 0
    || value.trim().length === 0
    || value === '.'
    || value.includes('..')
    || value.includes('/')
    || value.includes('\\')
    || CONTROL_CHAR_PATTERN.test(value)
  ) {
    throw new BaiduNetdiskUnavailable('Invalid Baidu Netdisk app_name');
  }
  return value;
}

/** Verify a Baidu download/redirect URL uses HTTPS and targets a trusted Baidu domain suffix. */
export function isTrustedBaiduDownloadUrl(rawUrl: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password) {
    return false;
  }
  const hostname = parsed.hostname.toLowerCase();
  if (!hostname) {
    return false;
  }
  return TRUSTED_DOWNLOAD_DOMAINS.some(
    (domain) => hostname === domain || hostname.endsWith(`.${domain}`),
  );
}

function parseCredentials(raw: string): BaiduNetdiskCredentialsFile {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new BaiduNetdiskUnavailable('Invalid Baidu Netdisk credentials');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new BaiduNetdiskUnavailable('Invalid Baidu Netdisk credentials');
  }
  const record = parsed as Record<string, unknown>;
  if (
    typeof record.client_id !== 'string' || !record.client_id
    || typeof record.client_secret !== 'string' || !record.client_secret
    || typeof record.refresh_token !== 'string' || !record.refresh_token
  ) {
    throw new BaiduNetdiskUnavailable('Invalid Baidu Netdisk credentials');
  }
  const appName = validateBaiduAppName(record.app_name);
  return {
    client_id: record.client_id,
    client_secret: record.client_secret,
    refresh_token: record.refresh_token,
    app_name: appName,
  };
}

function isReadOnlyFsError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === 'EROFS' || code === 'EACCES';
}

async function persistRotatedCredentials(
  path: string,
  credentials: BaiduNetdiskCredentialsFile,
): Promise<void> {
  const tempPath = join(dirname(path), `.baidu-cred-${randomUUID()}.tmp`);
  try {
    await writeFile(tempPath, `${JSON.stringify(credentials, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
    await rename(tempPath, path);
  } catch (error) {
    await unlink(tempPath).catch(() => undefined);
    if (!isReadOnlyFsError(error)) {
      // Best-effort persistence: never fail an active refresh or expose credential contents.
      return;
    }
  }
}

export function baiduNetdiskAuth(path: string): BaiduNetdiskAuthContext {
  let pending: Promise<string> | undefined;
  let expiresAt = 0;
  let inMemoryRefreshToken: string | undefined;
  let cachedAppName: string | undefined;

  async function readConfig(): Promise<BaiduNetdiskCredentialsFile> {
    let raw: string;
    try {
      raw = await readFile(path, 'utf8');
    } catch {
      throw new BaiduNetdiskUnavailable('Unable to read Baidu Netdisk credentials');
    }
    const cfg = parseCredentials(raw);
    cachedAppName = cfg.app_name;
    return cfg;
  }

  async function refresh(): Promise<string> {
    const cfg = await readConfig();
    const refreshToken = inMemoryRefreshToken ?? cfg.refresh_token;
    let result: { ok: boolean; body: Record<string, unknown> };
    try {
      result = await executeOAuthRefreshRequest(
        fetch,
        (init) => ({ ...init, redirect: 'error', signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) }),
        { endpoint: OAUTH_TOKEN_ENDPOINT },
        cfg.client_id,
        refreshToken,
        { clientSecret: cfg.client_secret },
      );
    } catch {
      throw new BaiduNetdiskUnavailable('Baidu Netdisk authorization failed');
    }
    const { ok, body } = result;
    if (!ok || typeof body.access_token !== 'string' || !body.access_token) {
      throw new BaiduNetdiskUnavailable('Baidu Netdisk authorization failed');
    }
    if (typeof body.refresh_token === 'string' && body.refresh_token && body.refresh_token !== refreshToken) {
      inMemoryRefreshToken = body.refresh_token;
      await persistRotatedCredentials(path, {
        ...cfg,
        refresh_token: body.refresh_token,
      });
    } else if (!inMemoryRefreshToken) {
      inMemoryRefreshToken = refreshToken;
    }
    const expiresInSeconds = Number(body.expires_in) || 0;
    expiresAt = Date.now() + (expiresInSeconds - 60) * 1000;
    return body.access_token;
  }

  return {
    token: () => {
      if (!pending || Date.now() >= expiresAt) {
        expiresAt = Infinity;
        pending = refresh().catch(() => {
          pending = undefined;
          expiresAt = 0;
          throw new BaiduNetdiskUnavailable('Baidu Netdisk authorization failed');
        });
      }
      return pending;
    },
    appName: async () => {
      if (cachedAppName) {
        return cachedAppName;
      }
      return (await readConfig()).app_name;
    },
  };
}

export function baiduNetdiskToken(path: string): () => Promise<string> {
  return baiduNetdiskAuth(path).token;
}

export function createBaiduNetdiskObjects(credentialsPath: string): BaiduNetdiskObjects {
  const auth = baiduNetdiskAuth(credentialsPath);
  return new BaiduNetdiskObjects(auth.token, auth.appName);
}

interface StagedUpload {
  size: number;
  sha256: string;
  blockList: string[];
}

async function stageUpload(source: Readable, filePath: string): Promise<StagedUpload> {
  const sha256 = createHash('sha256');
  const blockList: string[] = [];
  let size = 0;
  let chunkHash = createHash('md5');
  let chunkSize = 0;

  await pipeline(
    source,
    new Transform({
      transform(chunk: Buffer, _encoding, done) {
        size += chunk.length;
        sha256.update(chunk);
        let offset = 0;
        while (offset < chunk.length) {
          const remaining = SLICE_SIZE - chunkSize;
          const take = Math.min(remaining, chunk.length - offset);
          chunkHash.update(chunk.subarray(offset, offset + take));
          chunkSize += take;
          offset += take;
          if (chunkSize === SLICE_SIZE) {
            blockList.push(chunkHash.digest('hex'));
            chunkHash = createHash('md5');
            chunkSize = 0;
          }
        }
        done(null, chunk);
      },
    }),
    createWriteStream(filePath, { flags: 'wx', mode: 0o600 }),
  );

  if (chunkSize > 0) {
    blockList.push(chunkHash.digest('hex'));
  } else if (size === 0) {
    blockList.push(EMPTY_MD5);
  }

  return { size, sha256: sha256.digest('hex'), blockList };
}

async function stageDownload(source: Readable, filePath: string): Promise<string> {
  const sha256 = createHash('sha256');
  await pipeline(
    source,
    new Transform({
      transform(chunk: Buffer, _encoding, done) {
        sha256.update(chunk);
        done(null, chunk);
      },
    }),
    createWriteStream(filePath, { flags: 'wx', mode: 0o600 }),
  );
  return sha256.digest('hex');
}

function binding(resource: string, fsId: string, digest: string): string {
  return createHash('sha256').update(JSON.stringify(['baidu-netdisk', resource, fsId, digest])).digest('hex');
}

function tagsMatch(actual: string, expected: string): boolean {
  const actualBuf = Buffer.from(actual, 'utf8');
  const expectedBuf = Buffer.from(expected, 'utf8');
  return actualBuf.length === expectedBuf.length && timingSafeEqual(actualBuf, expectedBuf);
}

function parseVersion(resource: string, version: string): { fsId: string; digest: string } {
  const parts = version.split('.');
  if (parts.length !== 4) {
    throw new BaiduNetdiskUnavailable('Invalid Baidu Netdisk reference');
  }
  const [prefix, fsId, digest, tag] = parts;
  if (
    prefix !== 'v1'
    || !VALID_FS_ID.test(fsId)
    || !VALID_SHA256.test(digest)
    || !tagsMatch(tag, binding(resource, fsId, digest))
  ) {
    throw new BaiduNetdiskUnavailable('Invalid Baidu Netdisk reference');
  }
  return { fsId, digest };
}

async function readSlice(filePath: string, partIndex: number, totalSize: number): Promise<Buffer> {
  const start = partIndex * SLICE_SIZE;
  const end = Math.min(start + SLICE_SIZE, totalSize);
  const length = Math.max(0, end - start);
  if (length === 0) {
    return Buffer.alloc(0);
  }
  const handle = await open(filePath, 'r');
  try {
    const buffer = Buffer.allocUnsafe(length);
    let offset = 0;
    while (offset < length) {
      const { bytesRead } = await handle.read(buffer, offset, length - offset, start + offset);
      if (bytesRead === 0) {
        break;
      }
      offset += bytesRead;
    }
    return offset === length ? buffer : buffer.subarray(0, offset);
  } finally {
    await handle.close();
  }
}

export class BaiduNetdiskObjects implements ColdFileObjects {
  private readonly getAppName: () => Promise<string>;

  public constructor(
    private readonly token: () => Promise<string>,
    appName: string | (() => Promise<string>),
  ) {
    if (typeof appName === 'function') {
      this.getAppName = async () => validateBaiduAppName(await appName());
    } else {
      const validated = validateBaiduAppName(appName);
      this.getAppName = async () => validated;
    }
  }

  private async requestJson(
    url: string,
    init: RequestInit,
    errorPrefix: string,
    timeoutMs = REQUEST_TIMEOUT_MS,
  ): Promise<Record<string, unknown>> {
    let response: Response;
    try {
      response = await fetch(url, {
        ...init,
        redirect: 'error',
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch {
      throw new BaiduNetdiskUnavailable(`${errorPrefix} request failed`);
    }
    if (!response.ok) {
      await response.body?.cancel();
      throw new BaiduNetdiskUnavailable(`${errorPrefix} returned HTTP ${response.status}`);
    }
    try {
      return await safeJson(response);
    } catch {
      throw new BaiduNetdiskUnavailable(`${errorPrefix} returned invalid response`);
    }
  }

  private async lookupFileMeta(
    accessToken: string,
    fsId: string,
    includeDlink: boolean,
  ): Promise<{ path?: string; dlink?: string } | undefined> {
    const query = new URLSearchParams({
      method: 'filemetas',
      access_token: accessToken,
      fsids: `[${fsId}]`,
    });
    if (includeDlink) {
      query.set('dlink', '1');
    }
    const body = await this.requestJson(
      `${PAN_ORIGIN}/rest/2.0/xpan/multimedia?${query.toString()}`,
      { method: 'GET' },
      'Baidu Netdisk filemetas',
    );
    const errno = Number(body.errno);
    if (errno !== 0) {
      throw new BaiduNetdiskUnavailable(`Baidu Netdisk filemetas failed (errno ${Number.isFinite(errno) ? errno : 'unknown'})`);
    }
    const list = body.list;
    if (!Array.isArray(list)) {
      return undefined;
    }
    for (const item of list) {
      if (item && typeof item === 'object' && String((item as Record<string, unknown>).fs_id) === fsId) {
        const entry = item as Record<string, unknown>;
        return {
          path: typeof entry.path === 'string' && entry.path ? entry.path : undefined,
          dlink: typeof entry.dlink === 'string' && entry.dlink ? entry.dlink : undefined,
        };
      }
    }
    return undefined;
  }

  private async fetchTrustedDownload(dlink: string, accessToken: string): Promise<Response> {
    if (!isTrustedBaiduDownloadUrl(dlink)) {
      throw new BaiduNetdiskUnavailable('Untrusted Baidu Netdisk download URL');
    }
    const initialUrl = new URL(dlink);
    if (!initialUrl.searchParams.has('access_token')) {
      initialUrl.searchParams.set('access_token', accessToken);
    }
    let currentUrl = initialUrl.toString();

    for (let redirects = 0; redirects <= MAX_REDIRECTS; redirects += 1) {
      let response: Response;
      try {
        response = await fetch(currentUrl, {
          method: 'GET',
          headers: { 'User-Agent': 'pan.baidu.com' },
          redirect: 'manual',
          signal: AbortSignal.timeout(TRANSFER_TIMEOUT_MS),
        });
      } catch {
        throw new BaiduNetdiskUnavailable('Baidu Netdisk download request failed');
      }

      if (response.status >= 300 && response.status < 400) {
        const location = response.headers.get('location');
        await response.body?.cancel();
        if (!location) {
          throw new BaiduNetdiskUnavailable('Baidu Netdisk redirect missing location');
        }
        let nextUrl: string;
        try {
          nextUrl = new URL(location, currentUrl).toString();
        } catch {
          throw new BaiduNetdiskUnavailable('Invalid Baidu Netdisk redirect URL');
        }
        if (!isTrustedBaiduDownloadUrl(nextUrl)) {
          throw new BaiduNetdiskUnavailable('Untrusted Baidu Netdisk redirect target');
        }
        currentUrl = nextUrl;
        continue;
      }

      if (!response.ok) {
        await response.body?.cancel();
        throw new BaiduNetdiskUnavailable(`Baidu Netdisk download returned HTTP ${response.status}`);
      }
      return response;
    }

    throw new BaiduNetdiskUnavailable('Baidu Netdisk download exceeded redirect limit');
  }

  public async put(resource: string, source: Readable): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), 'xpod-baidu-'));
    const tempFile = join(dir, 'body');
    try {
      const { size, sha256, blockList } = await stageUpload(source, tempFile);
      const accessToken = await this.token();
      const appName = await this.getAppName();
      const remotePath = `/apps/${appName}/xpod/cold-files/v1/${createHash('sha256').update(resource).digest('hex')}-${randomUUID()}`;
      const encodedBlockList = JSON.stringify(blockList);

      // Step 1: precreate
      const precreateBody = await this.requestJson(
        `${PAN_ORIGIN}/rest/2.0/xpan/file?method=precreate&access_token=${encodeURIComponent(accessToken)}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({
            path: remotePath,
            size: String(size),
            isdir: '0',
            autoinit: '1',
            rtype: '0',
            block_list: encodedBlockList,
          }),
        },
        'Baidu Netdisk precreate',
      );
      const precreateErrno = Number(precreateBody.errno);
      if (precreateErrno !== 0) {
        throw new BaiduNetdiskUnavailable(`Baidu Netdisk precreate failed (errno ${Number.isFinite(precreateErrno) ? precreateErrno : 'unknown'})`);
      }

      let rawFsId: unknown;
      if (precreateBody.return_type === 2 && precreateBody.info && typeof precreateBody.info === 'object') {
        rawFsId = (precreateBody.info as Record<string, unknown>).fs_id;
      } else {
        const uploadId = precreateBody.uploadid;
        if (typeof uploadId !== 'string' || !uploadId) {
          throw new BaiduNetdiskUnavailable('Baidu Netdisk precreate missing uploadid');
        }
        const pendingBlocks = Array.isArray(precreateBody.block_list)
          ? precreateBody.block_list
            .map((index) => Number(index))
            .filter((index) => Number.isInteger(index) && index >= 0 && index < blockList.length)
          : blockList.map((_hash, index) => index);

        // Step 2: upload 4 MiB slices via superfile2
        for (const partseq of pendingBlocks) {
          const slice = await readSlice(tempFile, partseq, size);
          const form = new FormData();
          form.append('file', new Blob([slice], { type: 'application/octet-stream' }), 'chunk');
          const uploadQuery = new URLSearchParams({
            method: 'upload',
            access_token: accessToken,
            type: 'tmpfile',
            path: remotePath,
            uploadid: uploadId,
            partseq: String(partseq),
          });
          const uploadBody = await this.requestJson(
            `${PCS_ORIGIN}/rest/2.0/pcs/superfile2?${uploadQuery.toString()}`,
            { method: 'POST', body: form },
            'Baidu Netdisk upload',
            TRANSFER_TIMEOUT_MS,
          );
          if (uploadBody.error_code !== undefined && Number(uploadBody.error_code) !== 0) {
            throw new BaiduNetdiskUnavailable(`Baidu Netdisk upload failed (error_code ${Number(uploadBody.error_code)})`);
          }
          if (uploadBody.errno !== undefined && Number(uploadBody.errno) !== 0) {
            throw new BaiduNetdiskUnavailable(`Baidu Netdisk upload failed (errno ${Number(uploadBody.errno)})`);
          }
          if (typeof uploadBody.md5 === 'string' && uploadBody.md5.toLowerCase() !== blockList[partseq]) {
            throw new BaiduNetdiskUnavailable('Baidu Netdisk chunk checksum mismatch');
          }
        }

        // Step 3: create
        const createBody = await this.requestJson(
          `${PAN_ORIGIN}/rest/2.0/xpan/file?method=create&access_token=${encodeURIComponent(accessToken)}`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body: new URLSearchParams({
              path: remotePath,
              size: String(size),
              isdir: '0',
              rtype: '0',
              uploadid: uploadId,
              block_list: encodedBlockList,
            }),
          },
          'Baidu Netdisk create',
        );
        const createErrno = Number(createBody.errno);
        if (createErrno !== 0) {
          throw new BaiduNetdiskUnavailable(`Baidu Netdisk create failed (errno ${Number.isFinite(createErrno) ? createErrno : 'unknown'})`);
        }
        rawFsId = createBody.fs_id;
      }

      const fsId = rawFsId === undefined || rawFsId === null ? '' : String(rawFsId);
      if (!VALID_FS_ID.test(fsId)) {
        throw new BaiduNetdiskUnavailable('Invalid Baidu Netdisk fs_id');
      }
      return ['v1', fsId, sha256, binding(resource, fsId, sha256)].join('.');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  public async get(resource: string, version: string): Promise<Readable> {
    const { fsId, digest } = parseVersion(resource, version);
    const dir = await mkdtemp(join(tmpdir(), 'xpod-baidu-'));
    const tempFile = join(dir, 'body');
    try {
      const accessToken = await this.token();
      const meta = await this.lookupFileMeta(accessToken, fsId, true);
      if (!meta?.dlink) {
        throw new BaiduNetdiskUnavailable('Baidu Netdisk file not found (404)');
      }
      const response = await this.fetchTrustedDownload(meta.dlink, accessToken);
      if (!response.body) {
        throw new BaiduNetdiskUnavailable('Missing Baidu Netdisk response body');
      }
      const bodyStream = Readable.fromWeb(response.body as Parameters<typeof Readable.fromWeb>[0]);
      const actualDigest = await stageDownload(bodyStream, tempFile);
      if (actualDigest !== digest) {
        throw new BaiduNetdiskUnavailable('Baidu Netdisk content changed');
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
    const { fsId } = parseVersion(resource, version);
    const accessToken = await this.token();
    const meta = await this.lookupFileMeta(accessToken, fsId, false);
    if (!meta?.path) {
      // Missing/already deleted fs_id is treated as idempotent success.
      return;
    }
    const query = new URLSearchParams({
      method: 'filemanager',
      opera: 'delete',
      access_token: accessToken,
    });
    const body = await this.requestJson(
      `${PAN_ORIGIN}/rest/2.0/xpan/file?${query.toString()}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          async: '0',
          filelist: JSON.stringify([meta.path]),
        }),
      },
      'Baidu Netdisk delete',
    );
    const errno = Number(body.errno);
    if (errno === 0 || errno === -9) {
      return;
    }
    throw new BaiduNetdiskUnavailable(`Baidu Netdisk delete failed (errno ${Number.isFinite(errno) ? errno : 'unknown'})`);
  }
}
