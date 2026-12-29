import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import { text } from 'node:stream/consumers';
import { afterEach, expect, it, vi } from 'vitest';
import { googleDriveToken, GoogleDriveObjects } from '../../src/storage/accessors/GoogleDriveObjects';

const resource = 'https://pod.example/private.jpg';
const drive = new GoogleDriveObjects(async () => 'token');
const location = 'https://www.googleapis.com/upload/drive/v3/files?upload_id=test';
afterEach(() => { vi.unstubAllGlobals(); });

function setup(content: string, checksum = createHash('sha256').update(content).digest('hex')) {
  const request = vi.fn()
    .mockResolvedValueOnce(new Response(null, { headers: { location } }))
    .mockImplementationOnce(async (url: string, options: RequestInit) => {
      expect(url).toBe(location);
      expect(new Headers(options.headers).get('Authorization')).toBe('Bearer token');
      expect(await new Response(options.body).text()).toBe(content);
      return Response.json({ id: 'abc-123', sha256Checksum: checksum });
    });
  vi.stubGlobal('fetch', request);
  return request;
}

it.each(['hello', ''])('round trips a Drive object by ID and rejects external changes [%s]', async content => {
  const request = setup(content);
  const version = await drive.put(resource, Readable.from([content]));
  expect(JSON.parse(request.mock.calls[0][1].body).parents).toEqual(['appDataFolder']);
  await expect(drive.delete(resource + '2', version)).rejects.toThrow('reference');
  expect(request).toHaveBeenCalledTimes(2);
  request.mockResolvedValueOnce(new Response(content));
  expect(await text(await drive.get(resource, version))).toBe(content);
  expect(request.mock.calls[2][0]).toBe('https://www.googleapis.com/drive/v3/files/abc-123?alt=media');
  request.mockResolvedValueOnce(new Response('modified'));
  await expect(drive.get(resource, version)).rejects.toThrow('changed');
  for (const status of [401, 403, 404, 503]) {
    request.mockResolvedValueOnce(new Response(null, { status }));
    await expect(drive.get(resource, version)).rejects.toThrow(String(status));
  }
  request.mockResolvedValueOnce(new Response(null, { status: 404 }));
  await drive.delete(resource, version);
  expect(request.mock.calls.at(-1)?.[1].method).toBe('DELETE');
});

it('reclaims a corrupt upload before returning a pointer', async () => {
  const request = setup('body', 'wrong').mockResolvedValueOnce(new Response(null, { status: 204 }));
  await expect(drive.put(resource, Readable.from(['body']))).rejects.toThrow('checksum');
  expect(request.mock.calls[2][1].method).toBe('DELETE');
});

it('never forwards credentials to another upload origin', async () => {
  const request = vi.fn().mockResolvedValue(new Response(null, { headers: { location: 'https://example.org/upload/' } }));
  vi.stubGlobal('fetch', request);
  await expect(drive.put(resource, Readable.from(['body']))).rejects.toThrow('location');
  expect(request).toHaveBeenCalledTimes(1);
});

it.runIf(process.env.XPOD_TEST_DRIVE_FILE)('round trips a disposable object on Google Drive', async () => {
  const backend = new GoogleDriveObjects(googleDriveToken(process.env.XPOD_TEST_DRIVE_FILE!));
  const body = crypto.randomUUID();
  const version = await backend.put(resource, Readable.from([body]));
  try {
    expect(await text(await backend.get(resource, version))).toBe(body);
  } finally {
    await backend.delete(resource, version);
  }
  await expect(backend.get(resource, version)).rejects.toThrow('404');
}, 120000);

it('shares concurrent refreshes and retries after revoked authorization', async () => {
  await mkdir('.test-data', { recursive: true });
  const dir = await mkdtemp('.test-data/oauth-drive-');
  try {
    const path = dir + '/credentials.json';
    await writeFile(path, JSON.stringify({ client_id: 'app', client_secret: 'secret', refresh_token: 'refresh' }));
    const request = vi.fn()
      .mockResolvedValueOnce(Response.json({ error: 'invalid_grant' }, { status: 400 }))
      .mockResolvedValueOnce(Response.json({ access_token: 'ok', expires_in: 3600 }));
    vi.stubGlobal('fetch', request);
    const token = googleDriveToken(path);
    await expect(token()).rejects.toThrow('authorization failed');
    expect(await Promise.all([token(), token()])).toEqual(['ok', 'ok']);
    expect(await token()).toBe('ok');
    expect(request).toHaveBeenCalledTimes(2);
    expect(request.mock.calls[1][1].body.get('client_secret')).toBe('secret');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
