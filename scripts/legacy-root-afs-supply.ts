// Same-run supply: the lane downloads the producer's artifact with actions/download-artifact,
// and this script binds it to the producer's index digest before any consumer reads it.
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const io = require('./lib/root-registry-supply.cjs');
const normal = require('./lib/legacy-afs-supply.cjs');

export interface LegacySupplyInput {
  sourceSha: string;
  runHeadSha: string;
  runId: number;
  /** The attempt that produced the supply, frozen by the producer job. */
  runAttempt: number;
  /** sha256 of supply-index.original.json, a producer job output. */
  indexSha256: string;
}

function coordinates(input: LegacySupplyInput, consumerAttempt: number) {
  const keys = Object.keys(input).sort().join();
  if (keys !== 'indexSha256,runAttempt,runHeadSha,runId,sourceSha') throw new Error('Legacy supply: unexpected selector keys');
  if (!/^[a-f0-9]{40}$/u.test(input.sourceSha) || !/^[a-f0-9]{40}$/u.test(input.runHeadSha)) throw new Error('Legacy supply: commit coordinates required');
  if (!/^[a-f0-9]{64}$/u.test(input.indexSha256)) throw new Error('Legacy supply: index digest required');
  for (const value of [input.runId, input.runAttempt, consumerAttempt]) {
    if (!Number.isSafeInteger(value) || value < 1) throw new Error('Legacy supply: run coordinates required');
  }
  if (consumerAttempt < input.runAttempt) throw new Error('Legacy supply: consumer attempt precedes its producer');
  if (process.env.GITHUB_ACTIONS === 'true' && (String(input.runId) !== process.env.GITHUB_RUN_ID
    || String(consumerAttempt) !== process.env.GITHUB_RUN_ATTEMPT)) throw new Error('Legacy supply: not this run');
}

/** Bind a downloaded supply to its producer and write the request the lane reads. */
export function acquire(input: LegacySupplyInput, downloaded: string, output: string, consumerAttempt = Number(process.env.GITHUB_RUN_ATTEMPT)) {
  coordinates(input, consumerAttempt);
  const index = io.reference(path.join(downloaded, 'supply-index.original.json'));
  if (index.sha256 !== input.indexSha256) throw new Error('Legacy supply: index digest mismatch');
  fs.mkdirSync(output);
  const originals = path.join(output, 'originals');
  normal.copyTree(downloaded, originals);
  // verify() closes the inventory and checks every member's bytes and digest.
  const verified = normal.verify(originals, { sourceSha: input.sourceSha, runId: input.runId, runAttempt: input.runAttempt }, process.cwd());
  if (verified.index.runHeadSha !== input.runHeadSha) throw new Error('Legacy supply: run head mismatch');
  fs.writeFileSync(path.join(output, 'request.original.json'), JSON.stringify({
    kind: 'legacy-root-same-run-supply',
    input,
    producerAttempt: input.runAttempt,
    consumerAttempt,
    index: io.reference(path.join(originals, 'supply-index.original.json')),
  }, null, 2) + '\n', { flag: 'wx' });
}

if (import.meta.main) {
  if (process.argv[2] === 'produce' && process.argv.length === 5) await normal.produce(process.cwd(), path.resolve(process.argv[3]), process.argv[4]);
  else if (process.argv[2] === 'acquire' && process.argv.length === 5) {
    acquire({ sourceSha: process.env.SOURCE_SHA!, runHeadSha: process.env.RUN_HEAD_SHA!, runId: Number(process.env.GITHUB_RUN_ID),
      runAttempt: Number(process.env.SUPPLY_PRODUCER_ATTEMPT), indexSha256: process.env.SUPPLY_INDEX_SHA256! },
    path.resolve(process.argv[3]), path.resolve(process.argv[4]));
  }
  else throw new Error('produce output sourceSHA or acquire downloaded output required');
}
