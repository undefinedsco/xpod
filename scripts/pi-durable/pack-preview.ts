// Run from the repository root with Bun. The resulting private archive uses the
// same inventory, normalized modes and readback as the service capability modules.
// The optional release form only adds exact source identity; it reuses that same
// build, notice collection and physical packer, and is never a publish path.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { collectJavascriptNotices } from '../../packages/xpod-cli/src/javascript-notices';
import { MODULE_ANY_PLATFORM, modulePackageName } from '../../packages/xpod-cli/src/module-catalog';
import { packPhysicalModule } from '../lib/physical-module-archive';
import { registryLegalLockEntries } from '../lib/independent-admission/legal-registry-originals';
import { buildPiDurableEsbuildRuntime } from './build-esbuild-runtime';
import { piDurableEmittedMapBinding } from './build-provenance';
import { PI_DURABLE_TRANSPORT_SOURCES } from './build-source-contract';
import { verifyPiDurableEsbuildBuildSources } from './emitted-source-map';
import {
  loadPiDurableEsbuildCompiler, piDurableEsbuildCompilerBinding, PI_DURABLE_ESBUILD_BANNER,
} from './esbuild-compiler-originals';
import { retainPiDurableEsbuildNotices } from './esbuild-bundle-notices';
import { isCandidateVersion } from './product-version';
import { PI_DURABLE_DEVICE_ENTRY, PI_DURABLE_EMITTED_MAP, PI_DURABLE_EMITTED_MAP_LIMIT } from './product-contract';

const PREVIEW_VERSION = '0.0.0-preview.1';
const root = realpathSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..'));
const [outputArgument, ...rest] = process.argv.slice(2);
if (realpathSync(process.cwd()) !== root || !outputArgument || outputArgument.startsWith('--')) {
  throw new Error('Run from the Xpod root with a fresh output directory');
}
const options = new Map<string, string>();
for (let index = 0; index < rest.length; index += 2) {
  const flag = rest[index]!;
  const value = rest[index + 1];
  if (flag !== '--release-version' && flag !== '--source-commit') throw new Error('Unknown Pi durable pack argument: ' + flag);
  if (value === undefined || value.startsWith('--')) throw new Error('Missing value for ' + flag);
  if (options.has(flag)) throw new Error('Duplicate Pi durable pack argument: ' + flag);
  options.set(flag, value);
}
const releaseVersion = options.get('--release-version');
const sourceCommit = options.get('--source-commit');
if ((releaseVersion === undefined) !== (sourceCommit === undefined)) {
  throw new Error('Release candidate requires both --release-version and --source-commit');
}
if (releaseVersion !== undefined && !isCandidateVersion(releaseVersion)) {
  throw new Error('Release version must be exact semver without build metadata');
}
if (sourceCommit !== undefined && !/^[0-9a-f]{40}$/u.test(sourceCommit)) {
  throw new Error('Source commit must be a 40-character lowercase Git commit');
}
const release = releaseVersion !== undefined;
const sha256 = (input: string | Buffer) =>
  createHash('sha256').update(typeof input === 'string' ? readFileSync(input) : input).digest('hex');

/**
 * Files the compiler loaded while resolving the canonical compile that did not contribute
 * a metafile input are replayed from exact bytes rather than inferred from names.
 */
function resolutionInputsFrom(
  loaded: ReadonlySet<string>,
  metafile: { inputs: Record<string, unknown> },
): { path: string; bytes: number; sha256: string }[] {
  const emitted = new Set(Object.keys(metafile.inputs));
  return [...loaded].filter(file => !emitted.has(file)).sort().map(file => {
    const bytes = readFileSync(path.join(root, file));
    return { path: file, bytes: bytes.length, sha256: sha256(bytes) };
  });
}

function git(args: string[]): string {
  const result = spawnSync('git', args, { cwd: root, encoding: 'utf8' });
  if (result.error || result.status !== 0) throw new Error('Release candidate requires a successful parent checkout Git read');
  return result.stdout;
}

/**
 * The actual @earendil-works packages the compiler emitted, bound to their checked-in
 * lock pins. The approved set moves together, so every bundled member must carry
 * the same version as the durable SDK the host validates at first use.
 */
function bundledSdkVersions(inputs: readonly string[]): { name: string; version: string }[] {
  const lock = Bun.JSONC.parse(readFileSync(path.join(root, 'bun.lock'), 'utf8')) as {
    packages?: Record<string, unknown>;
  };
  const installed = (name: string) => JSON.parse(
    readFileSync(path.join(root, 'node_modules', name, 'package.json'), 'utf8')) as { version?: unknown };
  const roots = new Set<string>();
  for (const input of inputs) {
    const parts = input.split('/');
    if (parts[0] === 'node_modules' && parts[1] === '@earendil-works' && parts.length > 3) {
      roots.add(parts.slice(0, 3).join('/'));
    }
  }
  if (!roots.size) throw new Error('Actual Pi SDK packages are missing from the artifact');
  const rows = [...roots].sort().map(prefix => {
    const name = prefix.slice('node_modules/'.length);
    const version = installed(name).version;
    const pinned = lock.packages?.[name];
    if (typeof version !== 'string' || !Array.isArray(pinned) || pinned[0] !== name + '@' + version) {
      throw new Error('Installed Pi SDK package differs from the checked-in lock: ' + name);
    }
    return { name, version };
  });
  const durable = rows.find(row => row.name === '@earendil-works/pi-durable');
  if (!durable) throw new Error('The actual durable SDK is missing from the artifact');
  if (rows.some(row => row.version !== durable.version)) throw new Error('Bundled Pi SDK versions are not one approved set');
  const declared = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8')).devDependencies?.['@earendil-works/pi-durable'];
  if (declared !== durable.version) throw new Error('The root Pi SDK contract differs from the checked-in lock');
  return rows;
}

if (release) {
  // Exact source identity is settled before the output directory exists, so a
  // dirty or mismatched checkout never leaves a half-built candidate tree.
  if (realpathSync(git(['rev-parse', '--show-toplevel']).trim()) !== root) {
    throw new Error('Release candidate requires the repository root checkout');
  }
  if (git(['status', '--porcelain', '--untracked-files=all']).trim()) throw new Error('Release candidate requires a clean checkout');
  if (git(['rev-parse', 'HEAD']).trim() !== sourceCommit) throw new Error('Release source commit must equal the exact clean HEAD');
}
const output = path.resolve(outputArgument);
if (existsSync(output)) throw new Error('Output directory already exists');
const name = modulePackageName('pi-durable', process.platform, process.arch);
if (!name) throw new Error('Unsupported module target');
const stage = path.join(output, 'package');
mkdirSync(output);
mkdirSync(stage);
const source = PI_DURABLE_DEVICE_ENTRY;
const loadedFiles = new Set<string>();
const tool = loadPiDurableEsbuildCompiler(root, registryLegalLockEntries(readFileSync(path.join(root, 'bun.lock'))));
const compiler = piDurableEsbuildCompilerBinding(tool.target);
const result = await buildPiDurableEsbuildRuntime(root, tool.compiler, PI_DURABLE_ESBUILD_BANNER, file => loadedFiles.add(file))
  .finally(() => tool.compiler.stop());
tool.verifyUnchanged();
const resolutionInputs = resolutionInputsFrom(loadedFiles, result.metafile);
const entry = path.join(stage, 'entry.mjs');
writeFileSync(entry, result.entry);
const metadata = path.join(output, 'inputs.json');
writeFileSync(metadata, JSON.stringify(result.metafile));
// One bundled JS entry with no native code: the package serves every host.
const target = `${MODULE_ANY_PLATFORM}-${MODULE_ANY_PLATFORM}`;
const inputs = Object.keys(result.metafile.inputs);
const emittedInputs = Object.values(result.metafile.outputs)[0]?.inputs;
const harness = 'node_modules/@earendil-works/pi-durable/dist/harness/agent.js';
const harnessBytesInOutput = emittedInputs?.[harness]?.bytesInOutput;
if (!emittedInputs?.[source]?.bytesInOutput || !harnessBytesInOutput) {
  throw new Error('Durable device or the actual SDK is missing from the artifact');
}
const canonicalInputs = new Set(PI_DURABLE_TRANSPORT_SOURCES);
for (const input of inputs) {
  if (input.split('/').includes('..')
    || (!/^(?:src\/|node_modules\/)/u.test(input) && !canonicalInputs.has(input))) {
    throw new Error('Unexpected durable module source ' + input);
  }
}
for (const input of canonicalInputs) {
  if (!emittedInputs[input]?.bytesInOutput) throw new Error('Narrow source contract is missing from the artifact: ' + input);
}
const sdkPackages = release
  ? bundledSdkVersions(Object.entries(emittedInputs).filter(([, material]) => material.bytesInOutput > 0).map(([file]) => file))
  : undefined;
collectJavascriptNotices({
  repoRoot: root, stageRoot: root, metafile: metadata, destination: path.join(stage, 'licenses'),
  cli: entry, bunVersion: Bun.version, target, supplements: path.join(root, 'packages/xpod-cli/licenses/javascript'),
});
retainPiDurableEsbuildNotices(root, path.join(stage, 'licenses'), result.entry);
const noticeIndex = path.join(stage, 'licenses/index.json');
function retainEmittedSourceMap(): { sha256: string } {
  const bytes = result.emittedMap;
  if (bytes.length > PI_DURABLE_EMITTED_MAP_LIMIT) throw Error('Expected a bounded detached map for the durable device entry');
  verifyPiDurableEsbuildBuildSources(bytes, JSON.parse(readFileSync(noticeIndex, 'utf8')).inputs);
  writeFileSync(path.join(output, PI_DURABLE_EMITTED_MAP), bytes, { flag: 'wx', mode: 0o600 });
  return { sha256: sha256(bytes) };
}
const emittedSourceMap = release ? retainEmittedSourceMap() : undefined;
copyFileSync(path.join(root, 'LICENSE'), path.join(stage, 'LICENSE'));
const version = releaseVersion ?? PREVIEW_VERSION;
const engines = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8')).engines;
writeFileSync(path.join(stage, 'package.json'), JSON.stringify({ name, version, private: !release, license: 'MIT', type: 'module', engines }));
mkdirSync(path.join(stage, 'provenance'));
const build: Record<string, unknown> = {
  entry: source, target, bun: Bun.version, sha256: sha256(entry),
  ...(release ? {
    version, sourceCommit,
    lockSha256: sha256(path.join(root, 'bun.lock')),
    inputsSha256: sha256(metadata),
    noticeIndexSha256: sha256(noticeIndex),
    compiler,
    emittedSourceMap,
    resolutionInputs,
    sdk: {
      packages: sdkPackages,
      harness,
      harnessSha256: sha256(path.join(root, harness)),
      harnessBytesInOutput,
    },
  } : {}),
};
writeFileSync(path.join(stage, 'provenance/build.json'), JSON.stringify(build));

/** Recheck the exact loaded-file snapshot, bytes included, immediately before pack. */
function verifyResolutionInputs(claimed: unknown): void {
  if (!resolutionInputs || JSON.stringify(claimed) !== JSON.stringify(resolutionInputs)) {
    throw new Error('Release candidate resolution inputs drifted');
  }
  for (const row of resolutionInputs) {
    const bytes = readFileSync(path.join(root, row.path));
    if (bytes.length !== row.bytes || sha256(bytes) !== row.sha256) {
      throw new Error('Release candidate resolution input drifted: ' + row.path);
    }
  }
}

/** Re-check the exact materials the candidate claims, immediately before pack. */
function verifyReleaseMaterials(stageRoot: string): void {
  tool.verifyUnchanged();
  const actual = JSON.parse(readFileSync(path.join(stageRoot, 'provenance/build.json'), 'utf8'));
  const mapBinding = piDurableEmittedMapBinding(actual);
  if (actual.entry !== source || actual.target !== target || actual.bun !== Bun.version || actual.sha256 !== sha256(entry)
    || actual.version !== version || actual.sourceCommit !== sourceCommit
    || actual.lockSha256 !== sha256(path.join(root, 'bun.lock')) || actual.inputsSha256 !== sha256(metadata)
    || actual.noticeIndexSha256 !== sha256(path.join(stageRoot, 'licenses/index.json'))
    || !emittedSourceMap || mapBinding?.compiler !== 'esbuild' || mapBinding.sha256 !== emittedSourceMap.sha256
    || sha256(path.join(output, PI_DURABLE_EMITTED_MAP)) !== emittedSourceMap.sha256) {
    throw new Error('Release candidate build provenance drifted');
  }
  verifyResolutionInputs(actual.resolutionInputs);
  const sdk = actual.sdk;
  if (!Array.isArray(sdk?.packages) || JSON.stringify(sdk.packages) !== JSON.stringify(sdkPackages)
    || sdk.harness !== harness || sdk.harnessSha256 !== sha256(path.join(root, harness))
    || sdk.harnessBytesInOutput !== harnessBytesInOutput) {
    throw new Error('Release candidate actual Pi SDK binding drifted');
  }
  const notices = JSON.parse(readFileSync(path.join(stageRoot, 'licenses/index.json'), 'utf8'));
  if (notices.schemaVersion !== 1 || notices.target !== target || notices.cliSha256 !== actual.sha256
    || !Array.isArray(notices.packages) || !Array.isArray(notices.inputs)
    || notices.generated?.kind !== 'esbuild' || !Array.isArray(notices.generated.files)
    || notices.inputs.find((row: { path?: string }) => row.path === harness)?.bytesInOutput !== harnessBytesInOutput) {
    throw new Error('Release candidate notice inventory drifted');
  }
  for (const pi of sdk.packages as { name: string; version: string }[]) {
    if (!notices.packages.some((row: { name?: string; version?: string }) =>
      row.name === pi.name && row.version === pi.version)) {
      throw new Error('Release candidate notice inventory is missing ' + pi.name);
    }
  }
  const objects = new Set<string>();
  for (const pkg of [...notices.packages, notices.generated]) {
    if (!pkg || !Array.isArray(pkg.files)) throw new Error('Release candidate notice package inventory is invalid');
    for (const file of pkg.files) {
      if (!file || !/^objects\/[a-f0-9]{64}\.txt$/u.test(file.object) || file.sha256 !== file.object.slice(8, -4)) {
        throw new Error('Release candidate notice object is invalid');
      }
      if (objects.has(file.object)) continue;
      if (sha256(path.join(stageRoot, 'licenses', file.object)) !== file.sha256) throw new Error('Release candidate notice object drifted');
      objects.add(file.object);
    }
  }
  if (!readFileSync(path.join(stageRoot, 'LICENSE')).equals(readFileSync(path.join(root, 'LICENSE')))) {
    throw new Error('Release candidate license drifted');
  }
}

if (release) {
  writeFileSync(path.join(stage, 'provenance/publication.json'), JSON.stringify({
    schemaVersion: 1, mode: 'release', version, sourceCommit,
    status: 'candidate', declaredSourceClean: true, gateStatus: 'material-build-only',
  }, null, 2) + '\n');
}
const archive = packPhysicalModule(stage, path.join(output, 'pi-durable.tgz'), {
  moduleId: 'pi-durable', entry: 'entry.mjs',
  ...(release ? { sourceRoot: root, verifyReleaseMaterials } : {}),
});
console.log(JSON.stringify(archive));
