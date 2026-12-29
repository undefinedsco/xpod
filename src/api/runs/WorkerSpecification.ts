import { readRunSpecification, type RunSpecification, type SpecificationVersion } from '@undefineds.co/models';
import { normalizeVerifiedPodRoot } from '../ai-gateway/pod/normalizeVerifiedPodRoot';

/** The execution host supplies all identity fields from its committed receipt. */
export interface WorkerSpecificationInput {
  runId: string;
  taskId: string;
  attemptId: string;
  deviceId: string;
  specification: string;
  /** A reviewer may inspect a completed Run but can never acknowledge for it. */
  purpose?: 'review';
  /** Only an explicit acknowledgement by the bound submission supplies this. */
  expected?: SpecificationVersion;
}

export interface WorkerSpecificationResult {
  version: RunSpecification;
  content: string;
  acknowledged: boolean;
}

/** Only the explicitly selected, ordinary file in the authorized workspace is readable. */
export function assertWorkerSpecificationLocation(specification: string, workspace: string, podRoot: string): void {
  const root = normalizeVerifiedPodRoot(podRoot);
  const directory = normalizeVerifiedPodRoot(workspace);
  if (typeof specification !== 'string' || !directory.startsWith(root) || !specification.startsWith(directory)
    || /[\\?#\s]|%(?:2e|2f|5c|25)/iu.test(specification) || new URL(specification).href !== specification) {
    throw new Error('The specification must be a canonical file inside the accepted Pod workspace');
  }
  // Check the full Pod-relative path, including the accepted directory itself.
  // URL parsing alone would let a percent-encoded segment become a control path.
  for (const segment of specification.slice(root.length).split('/')) {
    const name = decodeURIComponent(segment);
    if (!name || name.startsWith('.') || name.startsWith('$') || /^(?:settings|credentials)$/iu.test(name)
      || /\.(?:acl|acr|acp|meta|metadata)$/iu.test(name) || /\p{Cc}/u.test(name)) {
      throw new Error('The specification cannot name a private or reserved Pod resource');
    }
  }
}

/** Versioned evidence has no authority to acknowledge a Run. */
export function specificationFields(row: Partial<SpecificationVersion>): SpecificationVersion | undefined {
  const { specification, specEtag, specRevision } = row;
  return readRunSpecification({ specification, specEtag, specRevision });
}
