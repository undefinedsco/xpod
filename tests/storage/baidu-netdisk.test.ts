import { createHash, randomBytes } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { Readable } from 'node:stream';
import { buffer, text } from 'node:stream/consumers';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  BaiduNetdiskObjects,
  BaiduNetdiskUnavailable,
  baiduNetdiskToken,
  createBaiduNetdiskObjects,
  isTrustedBaiduDownloadUrl,
  validateBaiduAppName,
} from '../../src/storage/accessors/BaiduNetdiskObjects';
import { ColdStorageUnavailableError } from '../../src/storage/accessors/ColdFileObjects';

const RESOURCE = 'https://pod.example/alice/archive.bin';
const APP_NAME = 'xpod-test-app';
const SLICE_SIZE = 4 * 1024 * 1024;
const SECRET_TOKEN = 'secret-access-token-value';

afterEach(() => {
  vi.unstubAllGlobals();
});

function md5(data: Buffer): string {
  return createHash('md5').update(data).digest('hex');
}

function sha256(data: Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}

describe('BaiduNetdiskObjects', () => {
  it('validates app_name against path traversal and control characters', () => {
    expect(validateBaiduAppName('my_app-1.0')).toBe('my_app-1.0');
    for (const invalid of ['', '   ', '.', '..', 'foo/../bar', 'foo/bar', 'foo\\bar', 'bad\nname', 'bad\u0000name', 123]) {
      expect(() => validateBaiduAppName(invalid)).toThrow(BaiduNetdiskUnavailable);
      expect(() => new BaiduNetdiskObjects(async () => SECRET_TOKEN, invalid as string)).toThrow(BaiduNetdiskUnavailable);
    }
  });

  it('checks trusted Baidu download domains strictly over HTTPS', () => {
    expect(isTrustedBaiduDownloadUrl('https://d.pcs.baidu.com/file/abc')).toBe(true);
    expect(isTrustedBaiduDownloadUrl('https://bjdd.baidupcs.com/file/abc')).toBe(true);
    expect(isTrustedBaiduDownloadUrl('https://cdn.bdstatic.com/file/abc')).toBe(true);
    expect(isTrustedBaiduDownloadUrl('https://baidu.com/file/abc')).toBe(true);

    expect(isTrustedBaiduDownloadUrl('http://d.pcs.baidu.com/file/abc')).toBe(false);
    expect(isTrustedBaiduDownloadUrl('https://evil.example/file/abc')).toBe(false);
    expect(isTrustedBaiduDownloadUrl('https://evilbaidu.com/file/abc')).toBe(false);
    expect(isTrustedBaiduDownloadUrl('https://d.pcs.baidu.com.evil.example/file/abc')).toBe(false);
    expect(isTrustedBaiduDownloadUrl('https://user:pass@d.pcs.baidu.com/file/abc')).toBe(false);
    expect(isTrustedBaiduDownloadUrl('not-a-url')).toBe(false);
  });

  it('uploads files larger than 4 MiB in chunks via precreate, superfile2, and create', async () => {
    const payload = randomBytes(SLICE_SIZE + 128 * 1024);
    const chunk0 = payload.subarray(0, SLICE_SIZE);
    const chunk1 = payload.subarray(SLICE_SIZE);
    const expectedBlocks = [md5(chunk0), md5(chunk1)];
    const receivedChunks = new Map<number, Buffer>();
    let remotePath = '';

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.hostname === 'pan.baidu.com' && url.searchParams.get('method') === 'precreate') {
        const params = init?.body as URLSearchParams;
        remotePath = params.get('path') ?? '';
        expect(remotePath).toMatch(new RegExp(`^/apps/${APP_NAME}/xpod/cold-files/v1/${sha256(Buffer.from(RESOURCE))}-[a-f0-9-]{36}$`, 'u'));
        expect(params.get('rtype')).toBe('0');
        expect(params.get('size')).toBe(String(payload.length));
        expect(JSON.parse(params.get('block_list') ?? '[]')).toEqual(expectedBlocks);
        return Response.json({ errno: 0, uploadid: 'upload-123', block_list: [0, 1], return_type: 1 });
      }
      if (url.hostname === 'd.pcs.baidu.com' && url.pathname === '/rest/2.0/pcs/superfile2') {
        expect(url.searchParams.get('uploadid')).toBe('upload-123');
        expect(url.searchParams.get('path')).toBe(remotePath);
        const partseq = Number(url.searchParams.get('partseq'));
        const form = init?.body as FormData;
        const file = form.get('file') as Blob;
        const bytes = Buffer.from(await file.arrayBuffer());
        receivedChunks.set(partseq, bytes);
        return Response.json({ md5: md5(bytes) });
      }
      if (url.hostname === 'pan.baidu.com' && url.searchParams.get('method') === 'create') {
        const params = init?.body as URLSearchParams;
        expect(params.get('path')).toBe(remotePath);
        expect(params.get('uploadid')).toBe('upload-123');
        expect(params.get('rtype')).toBe('0');
        expect(JSON.parse(params.get('block_list') ?? '[]')).toEqual(expectedBlocks);
        return Response.json({ errno: 0, fs_id: 9876543210 });
      }
      throw new Error(`Unexpected request: ${url.origin}${url.pathname}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    const backend = new BaiduNetdiskObjects(async () => SECRET_TOKEN, APP_NAME);
    const version = await backend.put(RESOURCE, Readable.from([payload]));
    expect(version).toMatch(new RegExp(`^v1\\.9876543210\\.${sha256(payload)}\\.[a-f0-9]{64}$`, 'u'));
    expect(receivedChunks.get(0)?.equals(chunk0)).toBe(true);
    expect(receivedChunks.get(1)?.equals(chunk1)).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(4);

    // Binding mismatch must reject without calling upstream.
    await expect(backend.get(`${RESOURCE}.other`, version)).rejects.toThrow(BaiduNetdiskUnavailable);
    await expect(backend.delete(`${RESOURCE}.other`, version)).rejects.toThrow(BaiduNetdiskUnavailable);
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });

  it('downloads via filemetas + dlink following trusted HTTPS redirects and rejects tampering', async () => {
    const content = Buffer.from('hello baidu netdisk');
    const digest = sha256(content);
    const fakeDlink = `https://d.pcs.baidu.com/rest/2.0/pcs/file?method=download&path=%2Fapps%2Ftest`;
    const cdnUrl = 'https://bjdd.baidupcs.com/file/signed-object?sign=ok';
    const backend = new BaiduNetdiskObjects(async () => SECRET_TOKEN, APP_NAME);

    // Create a valid bound version using a single-chunk upload.
    const uploadFetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      if (url.searchParams.get('method') === 'precreate') {
        return Response.json({ errno: 0, uploadid: 'u1', block_list: [0], return_type: 1 });
      }
      if (url.pathname === '/rest/2.0/pcs/superfile2') {
        return Response.json({ md5: md5(content) });
      }
      return Response.json({ errno: 0, fs_id: 42 });
    });
    vi.stubGlobal('fetch', uploadFetch);
    const version = await backend.put(RESOURCE, Readable.from([content]));
    expect(version.startsWith(`v1.42.${digest}.`)).toBe(true);

    // Successful download following trusted HTTPS CDN redirect.
    const downloadFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.searchParams.get('method') === 'filemetas') {
        expect(url.searchParams.get('fsids')).toBe('[42]');
        expect(url.searchParams.get('dlink')).toBe('1');
        return Response.json({ errno: 0, list: [{ fs_id: 42, path: '/apps/test/file', dlink: fakeDlink }] });
      }
      if (url.hostname === 'd.pcs.baidu.com') {
        expect(new Headers(init?.headers).get('User-Agent')).toBe('pan.baidu.com');
        expect(url.searchParams.get('access_token')).toBe(SECRET_TOKEN);
        expect(init?.redirect).toBe('manual');
        return new Response(null, { status: 302, headers: { location: cdnUrl } });
      }
      if (url.toString() === cdnUrl) {
        expect(new Headers(init?.headers).get('User-Agent')).toBe('pan.baidu.com');
        expect(url.searchParams.has('access_token')).toBe(false);
        return new Response(content);
      }
      throw new Error(`Unexpected download call: ${url.origin}${url.pathname}`);
    });
    vi.stubGlobal('fetch', downloadFetch);
    expect(await buffer(await backend.get(RESOURCE, version))).toEqual(content);

    // SHA-256 tamper rejection.
    downloadFetch.mockImplementation(async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      if (url.searchParams.get('method') === 'filemetas') {
        return Response.json({ errno: 0, list: [{ fs_id: 42, dlink: cdnUrl }] });
      }
      return new Response('tampered bytes');
    });
    await expect(backend.get(RESOURCE, version)).rejects.toThrow('content changed');
  });

  it('rejects untrusted redirect domains and HTTP downgrades without leaking secrets', async () => {
    const content = Buffer.from('protected payload');
    const backend = new BaiduNetdiskObjects(async () => SECRET_TOKEN, APP_NAME);
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      if (url.searchParams.get('method') === 'precreate') {
        return Response.json({ errno: 0, uploadid: 'u1', block_list: [0], return_type: 1 });
      }
      if (url.pathname === '/rest/2.0/pcs/superfile2') {
        return Response.json({ md5: md5(content) });
      }
      return Response.json({ errno: 0, fs_id: 77 });
    }));
    const version = await backend.put(RESOURCE, Readable.from([content]));

    const badTargets = [
      'https://evil.example/payload',
      'https://baidupcs.com.evil.example/payload',
      'http://bjdd.baidupcs.com/payload',
    ];
    for (const target of badTargets) {
      const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
        const url = new URL(String(input));
        if (url.searchParams.get('method') === 'filemetas') {
          return Response.json({
            errno: 0,
            list: [{ fs_id: 77, dlink: 'https://d.pcs.baidu.com/rest/2.0/pcs/file?method=download' }],
          });
        }
        return new Response(null, { status: 302, headers: { location: target } });
      });
      vi.stubGlobal('fetch', fetchMock);
      let caught: unknown;
      try {
        await backend.get(RESOURCE, version);
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(BaiduNetdiskUnavailable);
      expect(caught).toBeInstanceOf(ColdStorageUnavailableError);
      const message = (caught as Error).message;
      expect(message).toContain('Untrusted');
      expect(message).not.toContain(SECRET_TOKEN);
      expect(message).not.toContain(target);
      expect(fetchMock).toHaveBeenCalledTimes(2);
    }
  });

  it('deletes objects idempotently via filemetas and filemanager', async () => {
    const content = Buffer.from('delete me');
    const backend = new BaiduNetdiskObjects(async () => SECRET_TOKEN, APP_NAME);
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      if (url.searchParams.get('method') === 'precreate') {
        return Response.json({ errno: 0, uploadid: 'u1', block_list: [0], return_type: 1 });
      }
      if (url.pathname === '/rest/2.0/pcs/superfile2') {
        return Response.json({ md5: md5(content) });
      }
      return Response.json({ errno: 0, fs_id: 55 });
    }));
    const version = await backend.put(RESOURCE, Readable.from([content]));

    const deleteCalls: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.searchParams.get('method') === 'filemetas') {
        return Response.json({ errno: 0, list: [{ fs_id: 55, path: `/apps/${APP_NAME}/xpod/cold-files/v1/abc` }] });
      }
      if (url.searchParams.get('method') === 'filemanager' && url.searchParams.get('opera') === 'delete') {
        const params = init?.body as URLSearchParams;
        deleteCalls.push(params.get('filelist') ?? '');
        return Response.json({ errno: 0 });
      }
      throw new Error(`Unexpected call: ${url.origin}${url.pathname}`);
    }));
    await backend.delete(RESOURCE, version);
    expect(deleteCalls).toEqual([JSON.stringify([`/apps/${APP_NAME}/xpod/cold-files/v1/abc`])]);

    // Missing fs_id is treated as idempotent success.
    const missingFetch = vi.fn(async () => Response.json({ errno: 0, list: [] }));
    vi.stubGlobal('fetch', missingFetch);
    await backend.delete(RESOURCE, version);
    expect(missingFetch).toHaveBeenCalledTimes(1);
  });

  it('refreshes and atomically rotates refresh_token, tolerating read-only credential mounts', async () => {
    await mkdir('.test-data', { recursive: true });
    const dir = await mkdtemp('.test-data/oauth-baidu-');
    const readonlyDir = await mkdtemp('.test-data/oauth-baidu-ro-');
    try {
      const credPath = `${dir}/baidu.json`;
      await writeFile(credPath, JSON.stringify({
        client_id: 'cid',
        client_secret: 'csecret',
        refresh_token: 'refresh-1',
        app_name: APP_NAME,
      }), { mode: 0o600 });

      const refreshFetch = vi.fn()
        .mockResolvedValueOnce(Response.json({ access_token: 'acc-1', refresh_token: 'refresh-2', expires_in: 1 }))
        .mockResolvedValueOnce(Response.json({ access_token: 'acc-2', refresh_token: 'refresh-3', expires_in: 3600 }));
      vi.stubGlobal('fetch', refreshFetch);

      const token = baiduNetdiskToken(credPath);
      expect(await Promise.all([token(), token()])).toEqual(['acc-1', 'acc-1']);
      const persisted = JSON.parse(await readFile(credPath, 'utf8'));
      expect(persisted.refresh_token).toBe('refresh-2');
      expect((await stat(credPath)).mode & 0o777).toBe(0o600);

      // Token already within 60s expiry margin triggers a fresh call with the rotated token.
      expect(await token()).toBe('acc-2');
      expect(refreshFetch.mock.calls[1][1].body.get('refresh_token')).toBe('refresh-2');

      // Read-only credential directory must not fail refresh or throw EACCES/EROFS.
      const roPath = `${readonlyDir}/baidu.json`;
      await writeFile(roPath, JSON.stringify({
        client_id: 'cid',
        client_secret: 'csecret',
        refresh_token: 'ro-refresh-1',
        app_name: APP_NAME,
      }), { mode: 0o600 });
      await chmod(readonlyDir, 0o500);
      try {
        const roFetch = vi.fn()
          .mockResolvedValueOnce(Response.json({ access_token: 'ro-acc-1', refresh_token: 'ro-refresh-2', expires_in: 1 }))
          .mockResolvedValueOnce(Response.json({ access_token: 'ro-acc-2', expires_in: 3600 }));
        vi.stubGlobal('fetch', roFetch);
        const roToken = baiduNetdiskToken(roPath);
        expect(await roToken()).toBe('ro-acc-1');
        expect(await roToken()).toBe('ro-acc-2');
        expect(roFetch.mock.calls[1][1].body.get('refresh_token')).toBe('ro-refresh-2');
      } finally {
        await chmod(readonlyDir, 0o700);
      }

      // Authorization failures never expose client_secret or refresh_token.
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({ error: 'invalid_grant' }, { status: 400 })));
      const failingToken = baiduNetdiskToken(credPath);
      await expect(failingToken()).rejects.toThrow('Baidu Netdisk authorization failed');
    } finally {
      await rm(dir, { recursive: true, force: true });
      await rm(readonlyDir, { recursive: true, force: true });
    }
  });
});

it.runIf(process.env.XPOD_TEST_BAIDU_NETDISK_FILE)('round trips a disposable object on Baidu Netdisk', async () => {
  const backend = createBaiduNetdiskObjects(process.env.XPOD_TEST_BAIDU_NETDISK_FILE!);
  const payload = `xpod-baidu-test-${crypto.randomUUID()}`;
  const version = await backend.put(RESOURCE, Readable.from([payload]));
  try {
    expect(await text(await backend.get(RESOURCE, version))).toBe(payload);
  } finally {
    await backend.delete(RESOURCE, version);
  }
  await expect(backend.get(RESOURCE, version)).rejects.toThrow(BaiduNetdiskUnavailable);
}, 120_000);
