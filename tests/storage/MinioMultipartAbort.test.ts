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
