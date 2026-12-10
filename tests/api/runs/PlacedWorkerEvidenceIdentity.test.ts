import { describe, it, expect } from 'vitest';
import { placedWorkerEvidenceKey } from '../../../src/api/runs/PlacedWorkerEvidenceIdentity';

const SHA256_HEX = /^[0-9a-f]{64}$/;

const CANONICAL_RUN_ID = 'task/example/2026/12/06/runs.ttl#run_one';
const OTHER_CANONICAL_RUN_ID = 'task/example/2026/12/06/runs.ttl#run_two';

const INVALID_RUN_IDS = [
  '',
  'task/example/2026/12/06/runs.ttl',
  '#run_one',
  'task/example/2026/12/06/runs.ttl#',
  'task/example/2026/12/06/runs.ttl#run_one#run_two',
  '/task/example/2026/12/06/runs.ttl#run_one',
  'task/example/2026/12/06/runs.ttl#run one',
  'not-a-run-id',
];

describe('placedWorkerEvidenceKey', () => {
  it('returns a SHA256 hex key that is stable across retries for the same canonical Run ID', () => {
    const first = placedWorkerEvidenceKey(CANONICAL_RUN_ID);
    const second = placedWorkerEvidenceKey(CANONICAL_RUN_ID);
    const third = placedWorkerEvidenceKey(CANONICAL_RUN_ID);

    expect(first).toBe(second);
    expect(second).toBe(third);
    expect(first).toMatch(SHA256_HEX);
  });

  it('returns a different key for each distinct canonical Run ID', () => {
    const keyOne = placedWorkerEvidenceKey(CANONICAL_RUN_ID);
    const keyTwo = placedWorkerEvidenceKey(OTHER_CANONICAL_RUN_ID);

    expect(keyOne).toMatch(SHA256_HEX);
    expect(keyTwo).toMatch(SHA256_HEX);
    expect(keyOne).not.toBe(keyTwo);
  });

  it('rejects Run IDs that are not canonical', () => {
    for (const invalidRunId of INVALID_RUN_IDS) {
      expect(() => placedWorkerEvidenceKey(invalidRunId)).toThrow();
    }
  });
});
