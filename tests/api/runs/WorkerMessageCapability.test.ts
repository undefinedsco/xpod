import { createHash } from 'node:crypto';
import { expect, it } from 'vitest';
import { createWorkerMessageCapability, workerMessageCapabilityDigest } from '../../../src/api/runs/WorkerMessageCapability';

it('uses only exact canonical capabilities and stores a digest distinct from the wire value', () => {
  const key = createWorkerMessageCapability();
  const bytes = Buffer.from(key, 'base64url');
  expect(bytes).toHaveLength(32);
  expect(workerMessageCapabilityDigest(key)).toBe(createHash('sha256').update(bytes).digest('hex'));
  const nonCanonical = 'A'.repeat(42) + 'B';
  expect(Buffer.from(nonCanonical, 'base64url')).toEqual(Buffer.alloc(32));
  expect(workerMessageCapabilityDigest(nonCanonical)).toBeUndefined();
  for (const input of [undefined, [key], key + '=', key + ' ', 'a'.repeat(42)]) {
    expect(workerMessageCapabilityDigest(input)).toBeUndefined();
  }
});
