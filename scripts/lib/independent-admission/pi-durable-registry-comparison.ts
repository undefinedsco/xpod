import type { PiDurableRegistryPlacement } from './pi-durable-source-inputs';

/** Observed bytes and SHA256 for one exact path in a placement. */
type ObservedFile = Readonly<{ bytes: number; sha256: string }>;

/** Paths whose observed bytes or SHA256 disagree with the placement, sorted. */
export function piDurableRegistryPlacementDifferences(
  placement: PiDurableRegistryPlacement,
  observed: ReadonlyMap<string, ObservedFile>,
): string[] {
  const differences = new Set<string>();
  const expected = new Map<string, { bytes?: number; sha256: string }>();
  for (const file of placement.files) {
    expected.set(file.path, { bytes: file.bytes, sha256: file.sha256 });
  }
  // The manifest SHA256 is authoritative even when the compiler emitted no
  // package.json, in which case its byte count is unknown and not compared.
  expected.set('package.json', {
    bytes: expected.get('package.json')?.bytes,
    sha256: placement.manifestSha256,
  });

  for (const [path, want] of expected) {
    const actual = observed.get(path);
    if (!actual || actual.sha256 !== want.sha256
      || (want.bytes !== undefined && actual.bytes !== want.bytes)) {
      differences.add(path);
    }
  }
  return [...differences].sort();
}
