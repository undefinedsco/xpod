import { createHash } from 'node:crypto';
import { assertCanonicalRunId } from './RunProjectionIdentity';

/**
 * Deterministic identity for the terminal evidence of a placed Worker Run.
 *
 * The key is derived only from the canonical Run resource id, so every
 * consumer (shared evidenceResource building and Pod persistence) computes
 * the same identity for the same Run without shared mutable state.
 */
export function placedWorkerEvidenceKey(runId: string): string {
  assertCanonicalRunId(runId);
  return createHash('sha256')
    .update(JSON.stringify(['xpod-placed-worker-terminal-evidence-v1', runId]))
    .digest('hex');
}
