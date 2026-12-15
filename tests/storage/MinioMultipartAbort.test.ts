import { PassThrough } from 'node:stream';
import { setTimeout as sleep } from 'node:timers/promises';
import { Client } from 'minio';
import { describe, expect, it, vi } from 'vitest';

describe('MinIO multipart request lifetime', () => {
  for (const timing of ['before', 'during', 'complete'] as const) {
    it(`settles a streamed upload when the input ends ${timing}`, async() => {
      const client = new Client({ endPoint: '127.0.0.1', port: 1, useSSL: false });
      const complete = vi.fn(async() => ({}));
      const part = vi.fn(async() => ({ headers: { etag: 'part' } }));
      // Exercise the installed SDK's stream processing, replacing only object-store I/O.
      Object.assign(client, {
        findUploadId: async() => null,
        initiateNewMultipartUpload: async() => 'upload',
        makeRequestAsyncOmit: part,
        completeMultipartUpload: complete,
      });
      const input = new PassThrough();
      input.on('error', () => {});
      input.write('part');
      if (timing === 'before') {
        input.destroy(new Error('disconnected'));
        await sleep(0);
      }
      const result = client.putObject('bucket', 'file', input).then(() => 'stored', () => 'rejected');
      if (timing === 'during') {
        await sleep(10);
        input.destroy(new Error('disconnected'));
      }
      if (timing === 'complete') input.end();
      expect(await Promise.race([result, sleep(750, 'pending')])).toBe(timing === 'complete' ? 'stored' : 'rejected');
      expect(complete).toHaveBeenCalledTimes(timing === 'complete' ? 1 : 0);
      expect(part).toHaveBeenCalledTimes(timing === 'complete' ? 1 : 0);
    });
  }
});

it.each(['part', 'commit'])('waits for an outstanding %s before releasing the writer', async(stage) => {
  const client = new Client({ endPoint: '127.0.0.1', port: 1, useSSL: false });
  let started!: () => void;
  let finish!: () => void;
  const writing = new Promise<void>(resolve => { started = resolve; });
  const gate = new Promise<void>(resolve => { finish = resolve; });
  const complete = vi.fn(async() => {
    if (stage === 'commit') {
      started();
      await gate;
    }
    return {};
  });
  Object.assign(client, {
    calculatePartSize: () => 4,
    findUploadId: async() => null,
    initiateNewMultipartUpload: async() => 'upload',
    makeRequestAsyncOmit: async() => {
      if (stage === 'part') {
        started();
        await gate;
      }
      return { headers: { etag: 'part' } };
    },
    completeMultipartUpload: complete,
  });
  const input = new PassThrough();
  const result = client.putObject('bucket', 'file', input).then(() => 'stored', () => 'rejected');
  input.write('partx');
  if (stage === 'commit') input.end();
  try {
    await writing;
    input.destroy(new Error('disconnected'));
    expect(await Promise.race([ result, sleep(50, 'pending') ])).toBe('pending');
  } finally {
    finish();
  }
  expect(await result).toBe(stage === 'commit' ? 'stored' : 'rejected');
  expect(complete).toHaveBeenCalledTimes(stage === 'commit' ? 1 : 0);
});
