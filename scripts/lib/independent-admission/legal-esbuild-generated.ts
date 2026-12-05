import { createHash } from 'node:crypto';
import type { CollectedArtifactView, DerivedSourceView } from './artifact-contract';
import { inspectTrackedOriginalGrant } from './legal-exact-source';
import { hasPiDurableBundleReplay } from './pi-durable-bundle-replay';
import { piDurableEmittedMapBinding } from '../../pi-durable/build-provenance';
import {
  PI_DURABLE_ESBUILD_BANNER, PI_DURABLE_ESBUILD_SOURCE, PI_DURABLE_ESBUILD_SOURCE_FILES, PI_DURABLE_ESBUILD_VERSION,
} from '../../pi-durable/esbuild-compiler-originals';
import { PI_DURABLE_EMITTED_MAP_LIMIT } from '../../pi-durable/product-contract';

// The 13 declarations from the pinned runtime.go were independently compared
// with the actual compiled helper bodies. A different profile needs review.
const REVIEWED_HELPERS_BYTES = 2160;
const REVIEWED_HELPERS_SHA256 = '5355c312f0b03aa8886168c120bd76c42059c0cc759926a89228c77c6ff8e8ca';
const BANNER_SOURCE = 'scripts/pi-durable/esbuild-compiler-originals.ts';
const banner = Buffer.from(PI_DURABLE_ESBUILD_BANNER + '\n');
const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

export interface PiDurableEsbuildGrantChecks {
  verifyGrant(bytes: Buffer, declaredLicense?: unknown): boolean;
  declarations(bytes: Buffer, declaredLicense?: unknown): string[];
}

/** Byte predicate only. It issues no source, compiler, or grant authority. */
export function matchesReviewedPiDurableEsbuildPrefix(prefix: Buffer): boolean {
  return prefix.length === banner.length + REVIEWED_HELPERS_BYTES
    && prefix.subarray(0, banner.length).equals(banner)
    && hash(prefix.subarray(banner.length)) === REVIEWED_HELPERS_SHA256;
}

export function inspectPiDurableEsbuildGenerated(
  artifact: CollectedArtifactView,
  source: DerivedSourceView,
  generated: { kind?: unknown; version?: unknown; sourceCommit?: unknown; prefixBytes?: unknown; prefixSha256?: unknown; files: unknown[] },
  originals: readonly unknown[],
  checks: PiDurableEsbuildGrantChecks,
): { prefix?: string; originalNotices: [string, string][]; pending: string[] } {
  const missing = (message: string) => ({ originalNotices: [], pending: [message] });
  if (!hasPiDurableBundleReplay(artifact, source, originals)) return missing('Same-artifact esbuild replay required');
  const build = JSON.parse(artifact.readMember('provenance/build.json', PI_DURABLE_EMITTED_MAP_LIMIT).toString());
  if (piDurableEmittedMapBinding(build)?.compiler !== 'esbuild' || generated.kind !== 'esbuild'
    || generated.version !== PI_DURABLE_ESBUILD_VERSION || generated.sourceCommit !== PI_DURABLE_ESBUILD_SOURCE) {
    return missing('Reviewed esbuild generation and compiler binding required');
  }
  if (generated.files.length !== 3 || !artifact.readMemberRange || generated.prefixBytes !== banner.length + REVIEWED_HELPERS_BYTES) {
    return missing('Bounded reviewed esbuild prefix and three exact originals required');
  }
  const prefix = artifact.readMemberRange('entry.mjs', 0, generated.prefixBytes);
  if (!matchesReviewedPiDurableEsbuildPrefix(prefix) || hash(prefix) !== generated.prefixSha256) {
    return missing('Actual esbuild helper bytes differ from reviewed runtime and Xpod banner');
  }

  const retained = (sourcePath: string, original: Buffer): string | undefined => {
    const sha256 = hash(original);
    const object = 'objects/' + sha256 + '.txt';
    const rows = generated.files.filter((value): value is Record<string, unknown> =>
      !!value && typeof value === 'object' && (value as Record<string, unknown>).sourcePath === sourcePath);
    if (rows.length !== 1 || rows[0]!.sha256 !== sha256 || rows[0]!.object !== object) return undefined;
    const filename = 'licenses/' + object;
    const member = artifact.members.find(row => row.path === filename);
    return member?.sha256 === sha256 && member.bytes === original.length
      && artifact.readMember(filename, 65536).equals(original) ? filename : undefined;
  };

  const { license: licensePin, runtime: runtimePin } = PI_DURABLE_ESBUILD_SOURCE_FILES;
  const paths = new Set(source.trackedPaths);
  if (![BANNER_SOURCE, licensePin.path, runtimePin.path].every(name => paths.has(name))) {
    return missing('Immutable compiler grants and Xpod banner source required');
  }
  const license = source.readTracked(licensePin.path);
  const runtime = source.readTracked(runtimePin.path);
  if (hash(license) !== licensePin.sha256 || hash(runtime) !== runtimePin.sha256 || !checks.verifyGrant(license, 'MIT')
    || checks.declarations(runtime, 'MIT').length) return missing('Unverified esbuild runtime grant or conflicting license declaration');
  const licensePath = retained('esbuild-LICENSE.md', license);
  const runtimePath = retained(runtimePin.upstreamPath, runtime);
  const prefixPath = retained('generated-prefix.js', prefix);
  if (!licensePath || !runtimePath || !prefixPath) return missing('Exact retained esbuild license, runtime source and prefix required');

  const bannerSource = source.readTracked(BANNER_SOURCE);
  if (!bannerSource.includes(PI_DURABLE_ESBUILD_BANNER)) return missing('Immutable Xpod banner source differs');
  const pending = inspectTrackedOriginalGrant(source, artifact, BANNER_SOURCE, bannerSource,
    bytes => checks.verifyGrant(bytes), bytes => checks.declarations(bytes));
  if (pending.length) return { originalNotices: [], pending };
  return { prefix: prefixPath, originalNotices: [[licensePath, licensePin.upstreamPath], [runtimePath, runtimePin.upstreamPath]], pending: [] };
}
