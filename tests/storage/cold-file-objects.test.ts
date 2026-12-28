import { Readable } from 'node:stream';
import { text } from 'node:stream/consumers';
import { expect, it, vi } from 'vitest';
import { registerColdFileBackend, resolveColdFileBackend } from '../../src/storage/accessors/ColdFileBackendRegistry';
import { S3ColdFileObjects, type ColdFileObjects } from '../../src/storage/accessors/ColdFileObjects';

it('signs and reads only the requested immutable version of each resource', async () => {
  const contents = new Map<string, string>();
  const client = {
    putObject: vi.fn(async (_bucket: string, key: string, body: Readable) => {
      contents.set(key, await text(body));
    }),
    getObject: vi.fn(async (_bucket: string, key: string) => {
      const body = contents.get(key);
      if (body === undefined) throw new Error('Object missing');
      return Readable.from([body]);
    }),
    removeObject: vi.fn(async (_bucket: string, key: string) => {
      contents.delete(key);
    }),
    presignedGetObject: vi.fn(async () => 'https://objects.example/signed'),
  };
  const objects = new S3ColdFileObjects(client, 'pod-files');
  const resource = 'https://pod.example/alice/photo.png';
  const other = 'https://pod.example/bob/photo.png';
  const first = await objects.put(resource, Readable.from(['first']));
  const second = await objects.put(resource, Readable.from(['second']));
  expect(first).not.toBe(second);
  expect(await text(await objects.get(resource, first))).toBe('first');
  await expect(objects.get(other, first)).rejects.toThrow('Object missing');

  const secondKey = client.putObject.mock.calls[1][1];
  await expect(objects.getPresignedUrl(resource, second, 60)).resolves.toBe('https://objects.example/signed');
  expect(client.presignedGetObject).toHaveBeenCalledWith('pod-files', secondKey, 60);
  await objects.delete(resource, first);
  expect(await text(await objects.get(resource, second))).toBe('second');
});

it('resolves backends through the shared registry and rejects conflicting destinations', () => {
  const fakeObjects = {} as ColdFileObjects;
  const fallback = { coldFileObjects: () => fakeObjects };
  expect(resolveColdFileBackend({ objectSource: fallback, env: {} })).toEqual({ id: 's3', objects: fakeObjects });
  expect(resolveColdFileBackend({ env: {} })).toEqual({ id: 's3', objects: undefined });
  expect(() => resolveColdFileBackend({
    coldDiskPath: '/mnt/cold',
    env: { XPOD_GOOGLE_DRIVE_CREDENTIALS: '/run/secrets/drive.json' },
  })).toThrow('Configure only one cold storage destination');

  expect(() => resolveColdFileBackend({
    coldDiskPath: '/mnt/cold',
    env: { XPOD_BAIDU_NETDISK_CREDENTIALS: '/run/secrets/baidu.json' },
  })).toThrow('Configure only one cold storage destination');
  expect(() => resolveColdFileBackend({
    env: {
      XPOD_GOOGLE_DRIVE_CREDENTIALS: '/run/secrets/drive.json',
      XPOD_WEBDAV_CREDENTIALS: '/run/secrets/webdav.json',
    },
  })).toThrow('Configure only one cold storage destination');
  expect(() => resolveColdFileBackend({
    env: {
      XPOD_BAIDU_NETDISK_CREDENTIALS: '/run/secrets/baidu.json',
      XPOD_WEBDAV_CREDENTIALS: '/run/secrets/webdav.json',
    },
  })).toThrow('Configure only one cold storage destination');
  expect(resolveColdFileBackend({ env: { XPOD_BAIDU_NETDISK_CREDENTIALS: '/run/secrets/baidu.json' } }).id)
    .toBe('baidu-netdisk');
  expect(resolveColdFileBackend({ env: { XPOD_WEBDAV_CREDENTIALS: '/run/secrets/webdav.json' } }).id)
    .toBe('webdav');

  const customObjects = {} as ColdFileObjects;
  const unregister = registerColdFileBackend({
    id: 'custom-backend',
    isConfigured: ({ env }) => Boolean(env?.XPOD_TEST_CUSTOM_URL),
    create: () => customObjects,
  });
  try {
    expect(resolveColdFileBackend({ objectSource: fallback, env: { XPOD_TEST_CUSTOM_URL: 'https://dav.example/' } }))
      .toEqual({ id: 'custom-backend', objects: customObjects });
    expect(() => resolveColdFileBackend({
      coldDiskPath: '/mnt/cold',
      env: { XPOD_TEST_CUSTOM_URL: 'https://dav.example/' },
    })).toThrow('Configure only one cold storage destination');
  } finally {
    unregister();
  }
});

const r2Enabled = process.env.XPOD_TEST_R2 === '1';
it.skipIf(!r2Enabled)('round-trips an isolated object through Cloudflare R2', async () => {
  const { randomUUID } = await import('node:crypto');
  const { ExtensionBasedMapper } = await import('@solid/community-server');
  const { MinioDataAccessor } = await import('../../src/storage/accessors/MinioDataAccessor');
  const endpoint = new URL(process.env.CSS_MINIO_ENDPOINT ?? '');
  const accessKey = process.env.CSS_MINIO_ACCESS_KEY;
  const secretKey = process.env.CSS_MINIO_SECRET_KEY;
  const bucket = process.env.CSS_MINIO_BUCKET_NAME;
  if (endpoint.protocol !== 'https:' || !endpoint.hostname.endsWith('.r2.cloudflarestorage.com')
      || !bucket?.endsWith('-test') || !accessKey || !secretKey) {
    throw new Error('R2 acceptance needs HTTPS and credentials for a dedicated -test bucket');
  }
  const mapper = new ExtensionBasedMapper('https://pod.example/', '/unused');
  const objects = new MinioDataAccessor(mapper, accessKey, secretKey, endpoint.href, bucket).coldFileObjects();
  const resource = `https://pod.example/test/${randomUUID()}.png`;
  const payload = 'Xpod isolated R2 acceptance';
  const version = await objects.put(resource, Readable.from([payload]));
  try {
    expect(await text(await objects.get(resource, version))).toBe(payload);
    const download = await fetch(await objects.getPresignedUrl!(resource, version, 60), {
      signal: AbortSignal.timeout(10_000),
    });
    expect(download.status).toBe(200);
    expect(await download.text()).toBe(payload);
  } finally {
    await objects.delete(resource, version);
  }
  await expect(objects.get(resource, version)).rejects.toThrow();
}, 45_000);
