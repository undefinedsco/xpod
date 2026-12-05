import { createHash } from 'node:crypto';
import type { CollectedArtifactView, DerivedSourceView } from './artifact-contract';
import { registryLegalLockEntries, registryLegalLockLayoutEntries } from './legal-registry-originals';
import { piDurableEmittedMapBinding } from '../../pi-durable/build-provenance';
import {
  PI_DURABLE_ESBUILD_VERSION, verifyPiDurableEsbuildLock,
} from '../../pi-durable/esbuild-compiler-originals';
import { verifyPiDurableBuildSources, verifyPiDurableEsbuildBuildSources } from '../../pi-durable/emitted-source-map';
import {
  PI_DURABLE_DEVICE_ENTRY, PI_DURABLE_EMITTED_MAP, PI_DURABLE_EMITTED_MAP_LIMIT,
} from '../../pi-durable/product-contract';

const METADATA_MAX = 8 * 1024 ** 2;
const INPUT_MAX = 8_192;
const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

function fail(message: string): never {
  throw new Error('Pi Durable source inputs: ' + message);
}

interface BundleInput { bytes?: unknown }
interface BundleOutput {
  bytes?: unknown;
  entryPoint?: unknown;
  inputs?: Record<string, { bytesInOutput?: unknown }>;
}
interface NoticeInput {
  path: string; sha256: string; bytes: number; bytesInOutput: number; packageRoot?: string;
}
interface NoticePackage {
  name: string; version: string; root: string; inputCount: number; packageJsonSha256?: unknown;
}

/** One emitted input, relative to the package placement that owns it. */
export interface PiDurableRegistryInputFile {
  readonly path: string; readonly bytes: number; readonly sha256: string;
}
/** One exact logical install location for a registry original. */
export interface PiDurableRegistryPlacement {
  readonly logicalPath: string; readonly manifestSha256: string;
  readonly files: readonly PiDurableRegistryInputFile[];
}
/** Registry originals are grouped by the lock's canonical name/version/SRI;
 * every distinct installation placement remains a separate row. */
export interface PiDurableRegistryOriginalGroup {
  readonly name: string; readonly version: string; readonly integrity: string;
  readonly placements: readonly PiDurableRegistryPlacement[];
}
export interface PiDurableSourceInputsCollection {
  readonly trackedInputs: number; readonly dependencyInputs: number; readonly lockedPackages: number;
  readonly registryOriginals: readonly PiDurableRegistryOriginalGroup[];
}

interface ReplayPlacement {
  readonly logicalPath: string;
  readonly manifestSha256?: string;
  readonly files: readonly PiDurableRegistryInputFile[];
}
interface ReplayRegistryGroup {
  readonly name: string; readonly version: string; readonly integrity: string;
  readonly placements: readonly ReplayPlacement[];
}

/** Compiler originals belong to the same Git lock but are not bundled inputs. */
export function piDurableReplayCompilerOriginals(
  artifact: Pick<CollectedArtifactView, 'identity' | 'readMember'>,
  source: Pick<DerivedSourceView, 'sourceSha' | 'readTracked'>,
) {
  if (artifact.identity.sourceSha !== source.sourceSha) fail('compiler source revision differs');
  const build = JSON.parse(artifact.readMember('provenance/build.json', METADATA_MAX).toString());
  if (piDurableEmittedMapBinding(build)?.compiler !== 'esbuild') return undefined;
  const { target } = artifact.identity;
  if (typeof target !== 'string' || build.target !== target) fail('compiler target differs from physical package');
  const locks = registryLegalLockEntries(source.readTracked('bun.lock'));
  const producer = verifyPiDurableEsbuildLock(locks, target);
  const host = verifyPiDurableEsbuildLock(locks, process.platform + '-' + process.arch);
  const originals = [producer.wrapper, producer.executable];
  if (host.executable.name !== producer.executable.name) originals.push(host.executable);
  return { producer, host, originals, version: PI_DURABLE_ESBUILD_VERSION };
}

/** Replay additionally needs files loaded before tree-shaking. They are bound
 * separately so the notice graph continues to describe the actual bundle. */
export function collectPiDurableReplayInputs(
  artifact: Pick<CollectedArtifactView, 'identity' | 'members' | 'readMember' | 'readProducerOriginal'>,
  source: Pick<DerivedSourceView, 'sourceSha' | 'trackedPaths' | 'readTracked'>,
): { readonly trackedFiles: readonly PiDurableRegistryInputFile[]; readonly registry: readonly ReplayRegistryGroup[] } | undefined {
  const build = JSON.parse(artifact.readMember('provenance/build.json', METADATA_MAX).toString());
  if (build.resolutionInputs === undefined) return undefined;
  const { registryOriginals } = collectPiDurableSourceInputs(artifact, source);
  const notice = JSON.parse(artifact.readMember('licenses/index.json', METADATA_MAX).toString()) as { inputs: NoticeInput[] };
  if (!build.emittedSourceMap || !Array.isArray(build.resolutionInputs)
    || notice.inputs.length + build.resolutionInputs.length > INPUT_MAX) fail('bounded replay inputs required');
  const tracked = new Set(source.trackedPaths);
  const seen = new Set(notice.inputs.map(row => row.path));
  const files = (row: PiDurableRegistryInputFile) => ({ path: row.path, bytes: row.bytes, sha256: row.sha256 });
  const trackedFiles = notice.inputs.filter(row => !row.path.startsWith('node_modules/')).map(files);
  const layouts = new Map(registryLegalLockLayoutEntries(source.readTracked('bun.lock')).map(row => [row.logicalPath, row]));
  const roots = new Set(layouts.keys());
  const placements = new Map<string, { logicalPath: string; manifestSha256?: string; files: PiDurableRegistryInputFile[] }>();
  for (const group of registryOriginals) {
    for (const placement of group.placements) placements.set(placement.logicalPath, { ...placement, files: [...placement.files] });
  }
  let previous = '';
  for (const row of build.resolutionInputs) {
    const name = row?.path;
    if (!ordinaryRelativePath(name) || name <= previous || seen.has(name)
      || typeof row.sha256 !== 'string' || !/^[a-f0-9]{64}$/u.test(row.sha256)
      || !Number.isSafeInteger(row.bytes) || row.bytes < 0) fail('invalid resolver-only input inventory');
    previous = name;
    if (!name.startsWith('node_modules/')) {
      if (!tracked.has(name)) fail('untracked resolver-only input: ' + name);
      const bytes = source.readTracked(name);
      if (bytes.length !== row.bytes || hash(bytes) !== row.sha256) fail('tracked resolver-only input differs: ' + name);
      trackedFiles.push(files(row));
      continue;
    }
    const owner = nearestLockedOwner(roots, name);
    if (!owner || name.slice(owner.length + 1).split('/').includes('node_modules')) fail('resolver-only package placement differs: ' + name);
    const placement = placements.get(owner) ?? { logicalPath: owner, manifestSha256: undefined, files: [] };
    placement.files.push({ ...files(row), path: name.slice(owner.length + 1) });
    placements.set(owner, placement);
  }
  const registry = new Map<string, { name: string; version: string; integrity: string; placements: ReplayPlacement[] }>();
  for (const placement of placements.values()) {
    const { name, version, integrity } = layouts.get(placement.logicalPath)!;
    const key = JSON.stringify([name, version, integrity]);
    const group = registry.get(key) ?? { name, version, integrity, placements: [] };
    group.placements.push(placement);
    registry.set(key, group);
  }
  return { trackedFiles, registry: [...registry.values()] };
}

interface MutableRegistryOriginalGroup {
  name: string; version: string; integrity: string; placements: PiDurableRegistryPlacement[];
}

/** Longest known lock layout path that contains the input. A nested package's
 * own boundary always wins over a parent placement. */
function nearestLockedOwner(paths: ReadonlySet<string>, name: string): string | undefined {
  for (let at = name.lastIndexOf('/'); at > 0; at = name.lastIndexOf('/', at - 1)) {
    const candidate = name.slice(0, at);
    if (paths.has(candidate)) return candidate;
  }
  return undefined;
}

function ordinaryRelativePath(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 512 && !/[\\\u0000-\u001f\u007f:?#]/u.test(value)
    && value.split('/').every(part => part && part !== '.' && part !== '..');
}

/** Check tracked source and plan registry observations for each lock placement. */
export function collectPiDurableSourceInputs(
  artifact: Pick<CollectedArtifactView, 'identity' | 'members' | 'readMember' | 'readProducerOriginal'>,
  source: Pick<DerivedSourceView, 'sourceSha' | 'trackedPaths' | 'readTracked'>,
): PiDurableSourceInputsCollection {
  const { sourceSha, target, version } = artifact.identity;
  if (source.sourceSha !== sourceSha) return fail('source revision differs');
  const read = (name: string) => JSON.parse(artifact.readMember(name, METADATA_MAX).toString('utf8'));
  const build = read('provenance/build.json');
  const notice = read('licenses/index.json') as {
    target: string; cliSha256: string; inputs?: NoticeInput[]; packages?: NoticePackage[];
  };
  const lock = source.readTracked('bun.lock');
  const inputs = artifact.readProducerOriginal('inputs.json', METADATA_MAX);
  const metadata = JSON.parse(inputs.toString('utf8')) as {
    inputs?: Record<string, BundleInput>; outputs?: Record<string, BundleOutput>;
  };
  const entry = artifact.members.find(row => row.path === 'entry.mjs');
  const outputRows = Object.values(metadata.outputs ?? {});
  const output = outputRows[0];
  if (!entry || !output || outputRows.length !== 1 || output.entryPoint !== PI_DURABLE_DEVICE_ENTRY
    || output.bytes !== entry.bytes || build.entry !== PI_DURABLE_DEVICE_ENTRY
    || build.sourceCommit !== sourceSha || build.target !== target || build.version !== version
    || build.sha256 !== entry.sha256 || build.inputsSha256 !== hash(inputs)
    || notice.target !== target || notice.cliSha256 !== entry.sha256
    || build.lockSha256 !== hash(lock)) return fail('entry, lock or compiler graph binding differs');

  const tracked = new Set(source.trackedPaths);
  const graph = Object.keys(metadata.inputs ?? {});
  if (!graph.length || graph.length > INPUT_MAX || !Array.isArray(notice.inputs)
    || notice.inputs.length !== graph.length || Object.keys(output.inputs ?? {}).length !== graph.length) {
    return fail('complete bounded input and notice graph required');
  }
  const seen = new Set<string>();
  const locked = new Map(registryLegalLockLayoutEntries(lock).map(row => [row.logicalPath, row]));
  const lockedPaths = new Set(locked.keys());
  const packageInputs = new Map<string, PiDurableRegistryInputFile[]>();
  let trackedCount = 0;
  for (const row of notice.inputs) {
    const name = row?.path;
    if (!ordinaryRelativePath(name) || seen.has(name) || !Object.prototype.hasOwnProperty.call(metadata.inputs, name)
      || !Object.prototype.hasOwnProperty.call(output.inputs, name) || !/^[a-f0-9]{64}$/u.test(row.sha256)
      || !Number.isSafeInteger(row.bytes) || row.bytes < 0
      || !Number.isSafeInteger(row.bytesInOutput) || row.bytesInOutput < 0
      || metadata.inputs![name].bytes !== row.bytes || output.inputs![name].bytesInOutput !== row.bytesInOutput) {
      return fail('compiler and notice input graph differs');
    }
    seen.add(name);
    if (name.startsWith('node_modules/')) {
      const claimed = row.packageRoot;
      if (!ordinaryRelativePath(claimed) || !claimed.startsWith('node_modules/') || !name.startsWith(claimed + '/')) {
        return fail('dependency input package placement differs');
      }
      // The nearest known lock boundary owns the file. A file that claims its
      // own parent while sitting inside a nested placement is a mismatch even
      // when the claimed parent exists in the lock.
      const relative = name.slice(claimed.length + 1);
      if (relative.split('/').includes('node_modules')) {
        return fail('dependency input package placement differs: ' + name);
      }
      if (nearestLockedOwner(lockedPaths, name) !== claimed) {
        return fail('dependency input package placement differs: ' + name);
      }
      const files = packageInputs.get(claimed) ?? [];
      files.push(Object.freeze({ path: relative, bytes: row.bytes, sha256: row.sha256 }));
      packageInputs.set(claimed, files);
      continue;
    }
    if (!tracked.has(name)) return fail('untracked source input: ' + name);
    const sourceBytes = source.readTracked(name);
    if (sourceBytes.length !== row.bytes || hash(sourceBytes) !== row.sha256) return fail('tracked input differs: ' + name);
    trackedCount++;
  }
  if (!seen.has(PI_DURABLE_DEVICE_ENTRY) || output.inputs![PI_DURABLE_DEVICE_ENTRY].bytesInOutput === 0) {
    return fail('device entry source did not contribute to bundle');
  }
  const mapBinding = piDurableEmittedMapBinding(build);
  if (mapBinding) {
    const map = artifact.readProducerOriginal(PI_DURABLE_EMITTED_MAP, PI_DURABLE_EMITTED_MAP_LIMIT);
    if (mapBinding.sha256 !== hash(map)) return fail('retained emitted source map differs');
    if (mapBinding.compiler === 'bun') verifyPiDurableBuildSources(map, notice.inputs, mapBinding.debugId);
    else verifyPiDurableEsbuildBuildSources(map, notice.inputs);
  }
  if (!Array.isArray(notice.packages) || notice.packages.length !== packageInputs.size) {
    return fail('complete dependency placements required');
  }
  const originals = new Map<string, MutableRegistryOriginalGroup>();
  for (const pkg of notice.packages) {
    const expected = locked.get(pkg?.root);
    const files = packageInputs.get(pkg?.root);
    const manifestSha256 = pkg?.packageJsonSha256;
    if (!expected || files === undefined || pkg.inputCount !== files.length
      || pkg.name !== expected.name || pkg.version !== expected.version
      || typeof manifestSha256 !== 'string' || !/^[a-f0-9]{64}$/u.test(manifestSha256)) {
      return fail('dependency package differs from exact lock placement');
    }
    // The manifest may stay outside the emitted graph, but when it is emitted
    // its own bytes must be the exact manifest the notice inventory recorded.
    const manifest = files.find(row => row.path === 'package.json');
    if (manifest && manifest.sha256 !== manifestSha256) {
      return fail('dependency package manifest differs from exact placement');
    }
    const coordinate = JSON.stringify([expected.name, expected.version, expected.integrity]);
    const group = originals.get(coordinate) ?? { name: expected.name, version: expected.version,
      integrity: expected.integrity, placements: [] };
    group.placements.push(Object.freeze({ logicalPath: expected.logicalPath, manifestSha256,
      files: Object.freeze([...files].sort((left, right) =>
        left.path < right.path ? -1 : left.path > right.path ? 1 : 0)) }));
    originals.set(coordinate, group);
    packageInputs.delete(pkg.root);
  }
  const registryOriginals = Object.freeze([...originals.keys()].sort().map(key => {
    const group = originals.get(key)!;
    return Object.freeze({ ...group, placements: Object.freeze(group.placements.sort((left, right) =>
      left.logicalPath < right.logicalPath ? -1 : left.logicalPath > right.logicalPath ? 1 : 0)) });
  }));
  return Object.freeze({ trackedInputs: trackedCount, dependencyInputs: graph.length - trackedCount,
    lockedPackages: notice.packages.length, registryOriginals });
}

/** Check tracked source bytes against the producer's compiler inputs and
 * physical archive. Registry dependencies and legal clearance are separate. */
export function verifyPiDurableSourceInputs(
  artifact: Pick<CollectedArtifactView, 'identity' | 'members' | 'readMember' | 'readProducerOriginal'>,
  source: Pick<DerivedSourceView, 'sourceSha' | 'trackedPaths' | 'readTracked'>,
) {
  const { trackedInputs, dependencyInputs, lockedPackages } = collectPiDurableSourceInputs(artifact, source);
  return { trackedInputs, dependencyInputs, lockedPackages };
}
