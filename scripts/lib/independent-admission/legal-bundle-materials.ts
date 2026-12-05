import { installedLegalOriginalViews } from './legal-installed-originals';
import path from 'node:path';
import { inspectBunHelperPrefix } from './legal-bun-helpers';
import { inspectPiDurableEsbuildGenerated, type PiDurableEsbuildGrantChecks } from './legal-esbuild-generated';
import { createHash } from 'node:crypto';
import type { CollectedArtifactView, DerivedSourceView } from './artifact-contract';
import { registryLegalOriginalView } from './legal-registry-originals';
import { legalNoticeIndexLimit } from './legal-product-manifest';
import { inspectOriginalPackageInputGrant } from './legal-material-inventory';
import { inspectTrackedOriginalGrant } from './legal-exact-source';
import { isPiDurableConsumerProduct } from './pi-durable-consumer';
import { collectPiDurableSourceInputs } from './pi-durable-source-inputs';
import { piDurableSdkOriginalView } from './pi-durable-sdk-signed-originals';
import { hasPiDurableBundleReplay } from './pi-durable-bundle-replay';

const ESBUILD_NOTICE_SHA256 = 'b40ec5baec7bb34fa5b1c09521fa3cd52d5fad7adafed74932a2010d3612a681';
const ESBUILD_NOTICE_GIT_PATH = 'packages/xpod-cli/licenses/javascript/generated/1.4.2/objects/' + ESBUILD_NOTICE_SHA256 + '.txt';
function fail(message: string): never { throw Error('Legal bundle materials: ' + message); }
const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const safe = (name: unknown): name is string => typeof name === 'string' && Boolean(name) && !name.startsWith('/')
  && !name.includes('\\') && !name.split('/').some(part => !part || part === '.' || part === '..');

/** Real bundle notice indices share the existing javascript-notices format.
 * Object retention, prefix bytes and original inputs are checked separately
 * from the producer authority needed to attest graph completeness. */
export function inspectBundleLegalMaterials(artifact: CollectedArtifactView, originals: readonly unknown[] = [],
  installed?: { source: DerivedSourceView; materials: unknown; artifactCapability?: unknown }, checks?: PiDurableEsbuildGrantChecks) {
  const installedViews = installed ? installedLegalOriginalViews(installed.source, installed.materials, installed.artifactCapability) : [];
  const registryViews = originals.map(registryLegalOriginalView);
  const members = new Map(artifact.members.map(member => [member.path, member]));
  const verifiedNotices = new Map<string, string>();
  const unverifiedNotices = new Set<string>();
  const generatedOutputs: [string, string][] = [];
  const pending: string[] = []; let indices = 0;
  let scopedInputs: { tracked: number; trackedVerified: number; dependency: number; dependencyVerified: number } | undefined;
  const resolveObject = (indexPath: string, row: any) => {
    if (!row || typeof row.object !== 'string' || row.object.includes('\\') || row.object.startsWith('/')
      || typeof row.sourcePath !== 'string' || !/^[a-f0-9]{64}$/u.test(row.sha256)) fail('invalid notice object');
    const name = path.posix.normalize(path.posix.join(path.posix.dirname(indexPath), row.object));
    if (!safe(name)) fail('notice object outside archive');
    const member = members.get(name);
    if (!member || (!member.bytes && row.sourcePath !== 'generated-prefix.js') || member.sha256 !== row.sha256) fail('retained original object differs: ' + name);
    return member;
  };
  const indicesToRead = artifact.members.filter(row => /(?:^|\/)licenses\/(?:[^/]+\/)*index\.json$/u.test(row.path));
  if (indicesToRead.length > 128) fail('bundle index count budget exceeded');
  for (const member of indicesToRead) {
    const index = JSON.parse(artifact.readMember(member.path, legalNoticeIndexLimit(artifact.identity, member.path)).toString());
    if (index.schemaVersion !== 1 || !Array.isArray(index.inputs) || !Array.isArray(index.packages) || !index.cliSha256) continue;
    indices++;
    const pendingBeforeIndex = pending.length;
    if (!/^[a-f0-9]{64}$/u.test(index.cliSha256) || index.inputs.length > 20000 || index.packages.length > 20000) fail('invalid bundle inventory');
    const isPiIndex = member.path === 'licenses/index.json' && isPiDurableConsumerProduct(artifact.identity);
    const output = artifact.members.find(row => row.sha256 === index.cliSha256 && (!isPiIndex || row.path === 'entry.mjs'));
    if (!output) fail('actual bundle digest absent');
    const pi = isPiIndex && installed && checks ? collectPiDurableSourceInputs(artifact, installed.source) : undefined;
    const replayed = Boolean(pi && installed && hasPiDurableBundleReplay(artifact, installed.source, originals));
    const originalViews = pi ? registryViews : [...installedViews, ...registryViews];
    const placements = new Map(pi?.registryOriginals.flatMap(group =>
      group.placements.map(placement => [placement.logicalPath, group.integrity] as const)));
    if (pi) scopedInputs = { tracked: pi.trackedInputs, dependency: pi.dependencyInputs, trackedVerified: 0, dependencyVerified: 0 };
    const packages = new Map<string, any>();
    for (const pkg of index.packages) {
      if (!safe(pkg.root) || packages.has(pkg.root) || typeof pkg.name !== 'string' || typeof pkg.version !== 'string' || !Array.isArray(pkg.files)) fail('invalid bundle package');
      packages.set(pkg.root, pkg);
      const notices = new Map<string, ReturnType<typeof resolveObject>>();
      for (const row of pkg.files) {
        if (pi && (!safe(row?.sourcePath) || notices.has(row.sourcePath)
          || row.object !== 'objects/' + row.sha256 + '.txt')) fail('invalid scoped package notice');
        const retained = resolveObject(member.path, row);
        notices.set(row.sourcePath, retained);
      }
      if (pkg.sourceAuthority) resolveObject(member.path, pkg.sourceAuthority);
      const original = originalViews.find(view => view?.sourceSha === artifact.identity.sourceSha
        && view.name === pkg.name && view.version === pkg.version
        && (!pi || (view.integrity === placements.get(pkg.root) && (!('root' in view) || view.root === pkg.root)))
        && view.members.some(member => member.path === 'package.json' && member.sha256 === pkg.packageJsonSha256));
      if (!original) {
        pending.push('Immutable original issuer required for bundle package: ' + pkg.name + '@' + pkg.version);
        for (const retained of notices.values()) unverifiedNotices.add(retained.path);
      }
      else {
        const originalMembers = new Map(original.members.map(row => [row.path, row]));
        const declaredLicense: unknown = pi ? JSON.parse(original.readMember('package.json').toString('utf8')).license : undefined;
        const sdkOriginal = pi && 'readArchiveRange' in original
          ? originals.map(cap => piDurableSdkOriginalView(cap, installed?.artifactCapability, original)).find(Boolean)
          : undefined;
        const sourceTerms = sdkOriginal?.readRootNotice();
        const beforeInputGrants = pending.length;
        for (const input of index.inputs.filter((row: any) => row.packageRoot === pkg.root)) {
          if (!safe(input.path) || !input.path.startsWith(pkg.root + '/')) fail('bundle input outside owner');
          const relative = input.path.slice(pkg.root.length + 1);
          const upstream = originalMembers.get(relative);
          if (!upstream || upstream.sha256 !== input.sha256 || upstream.bytes !== input.bytes) {
            pending.push('Bundle input differs from original: ' + input.path);
          } else if (pi && scopedInputs && checks) {
            const sourceInput = sdkOriginal?.readInput(pkg.root, relative);
            const retained = notices.get('repository LICENSE');
            const sourceDeclarations = sourceInput ? checks.declarations(sourceInput.bytes, declaredLicense) : [];
            for (const conflict of sourceDeclarations) pending.push(sourceInput!.path + ': ' + conflict);
            const typeBoxTerms = sourceInput?.typeBoxTerms?.toString('utf8').replace(/^TypeBox\r?\n\r?\n/u, '');
            const hasSupplementalGrant = Boolean(sourceInput && sourceTerms && retained?.sha256 === hash(sourceTerms)
              && retained.bytes === sourceTerms.length && !sourceDeclarations.length && checks.verifyGrant(sourceTerms, declaredLicense)
              && (typeBoxTerms === undefined || checks.verifyGrant(Buffer.from(typeBoxTerms), declaredLicense)));
            const grants = inspectOriginalPackageInputGrant({ ...checks, original, originalMembers, member: input, relative,
              placement: pkg.root, retainedNotice: notice => notices.get(notice.path), declaredLicense, hasSupplementalGrant });
            pending.push(...grants);
            if (!grants.length && !sourceDeclarations.length) scopedInputs.dependencyVerified++;
          }
        }
        if (replayed) {
          for (const [name, retained] of notices) {
            const raw = originalMembers.get(name);
            const bound = raw ? raw.bytes === retained.bytes && raw.sha256 === retained.sha256
              : name === 'repository LICENSE' && sourceTerms && sourceTerms.length === retained.bytes && hash(sourceTerms) === retained.sha256;
            if (pending.length === beforeInputGrants && bound) {
              verifiedNotices.set(retained.path, pkg.name + '@' + pkg.version + '/' + name);
            } else unverifiedNotices.add(retained.path);
          }
        }
      }
    }
    const seen = new Set<string>();
    for (const input of index.inputs) {
      if (!safe(input.path) || seen.has(input.path) || !/^[a-f0-9]{64}$/u.test(input.sha256) || !Number.isSafeInteger(input.bytes) || input.bytes < 0
        || !Number.isFinite(input.bytesInOutput) || input.bytesInOutput < 0 || (input.packageRoot && !packages.has(input.packageRoot))) fail('invalid or uncovered bundle input');
      seen.add(input.path);
      if (pi && !input.packageRoot && installed && checks && scopedInputs) {
        const source = installed.source;
        const grants = input.bytes > 4 * 1024 ** 2 ? ['Bounded tracked bundle input required: ' + input.path]
          : inspectTrackedOriginalGrant(source, artifact, input.path, source.readTracked(input.path),
            bytes => checks.verifyGrant(bytes), bytes => checks.declarations(bytes));
        pending.push(...grants);
        if (!grants.length) scopedInputs.trackedVerified++;
      }
    }
    if (index.generated) {
      const generated = index.generated;
      if (!Array.isArray(generated.files) || !Number.isSafeInteger(generated.prefixBytes) || generated.prefixBytes < 0 || generated.prefixBytes > output.bytes
        || !/^[a-f0-9]{64}$/u.test(generated.prefixSha256)) fail('invalid generated prefix');
      for (const row of generated.files) resolveObject(member.path, row);
      if (generated.kind === 'esbuild') {
        if (!pi || !installed || !checks) pending.push('Unregistered esbuild-generated bundle scope: ' + output.path);
        else {
          const checked = inspectPiDurableEsbuildGenerated(artifact, installed.source, generated, originals, checks);
          pending.push(...checked.pending);
          for (const [path, original] of checked.originalNotices) verifiedNotices.set(path, original);
          if (checked.prefix) {
            generatedOutputs.push([checked.prefix, 'reviewed esbuild runtime helpers and Xpod banner']);
            if (pending.length === pendingBeforeIndex && scopedInputs?.tracked === scopedInputs?.trackedVerified
              && scopedInputs?.dependency === scopedInputs?.dependencyVerified) {
              generatedOutputs.push([output.path, 'same-artifact esbuild replay and complete original input grants']);
            }
          }
        }
      } else {
        // Retain the reviewed original attribution independently of any Bun
        // code grant. It does not license the generated prefix or Bun sources.
        if (replayed && installed && checks && installed.source.trackedPaths.includes(ESBUILD_NOTICE_GIT_PATH)) {
          const upstream = installed.source.readTracked(ESBUILD_NOTICE_GIT_PATH);
          const attribution = generated.files.find((row: any) => row.sourcePath === 'esbuild-LICENSE.md' && row.sha256 === ESBUILD_NOTICE_SHA256);
          if (attribution && hash(upstream) === ESBUILD_NOTICE_SHA256 && checks.verifyGrant(upstream, 'MIT')) {
            const retained = resolveObject(member.path, attribution);
            if (retained.bytes === upstream.length) verifiedNotices.set(retained.path, 'pinned esbuild LICENSE.md');
          }
        }
        const prefix = generated.files.find((row: any) => row.sourcePath === 'generated-prefix.js');
        if (!prefix || prefix.sha256 !== generated.prefixSha256) fail('generated prefix original binding differs');
        if (!artifact.readMemberRange) pending.push('Bounded actual bundle prefix reader required: ' + output.path);
        else {
          const hash = createHash('sha256');
          for (let offset = 0; offset < generated.prefixBytes; offset += 65536) {
            const length = Math.min(65536, generated.prefixBytes - offset), bytes = artifact.readMemberRange(output.path, offset, length);
            if (bytes.length !== length) fail('truncated bundle prefix'); hash.update(bytes);
          }
          if (hash.digest('hex') !== generated.prefixSha256) fail('actual generated bundle prefix differs');
        }
        if (generated.prefixBytes > 65536 || !artifact.readMemberRange) pending.push('Bounded Bun helper mapping prefix required: ' + output.path);
        else pending.push(...inspectBunHelperPrefix(artifact, member.path, generated, artifact.readMemberRange(output.path, 0, generated.prefixBytes), originals).pending);
      }
    }
    if (pi && installed) {
      if (!index.generated?.prefixBytes || !replayed) {
        pending.push('Complete emitted bundle grant mapping required: ' + output.path);
      }
    } else {
      pending.push('Observed complete bundle input graph and scoped grant coverage required: ' + output.path);
    }
  }
  const originalNotices = [...verifiedNotices].filter(([name]) => !unverifiedNotices.has(name));
  return { pending: [...new Set(pending)], indices, ...(scopedInputs ? { scopedInputs } : {}),
    ...(originalNotices.length ? { originalNotices } : {}), ...(generatedOutputs.length ? { generatedOutputs } : {}) };
}
