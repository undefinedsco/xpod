#!/usr/bin/env bun
/**
 * Turn a checked module tarball into the install-time dependency form published to npm
 * (docs/module-publication-v2.md §10).
 *
 * The producer stages the complete runtime closure under `node_modules`. Here that closure
 * is replaced by what reproduces it: exact `dependencies` (runtime roots plus the packages
 * that satisfy peers), the repository `resolutions`, a `bun.lock` pruned from the
 * repository lock (so every version and integrity is the tested one) and bun patches for
 * every dependency file the repository patched. Nothing is trusted from the derivation:
 * a frozen, script-free install must reproduce the resolved dependencies and
 * staged dependency files, byte for byte, or the conversion fails.
 *
 * Usage: bun scripts/module-release/dependency-form.ts <in.tgz> <out.tgz> --directory <packages/xpod-…>
 */
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { c as createTar, x as extractTar } from 'tar';
import { collectPhysicalDependencies, installedPackageRoot } from '../lib/physical-module-stage';
import { MODULE_ANY_PLATFORM, MODULE_DEPENDENCY_INSTALL_ARGS, moduleIsCrossPlatform } from '../../packages/xpod-cli/src/module-catalog';
import { RELEASE_TAR_MTIME } from './stamp-repository';
import { retainLocalResolutions } from './local-resolutions';

const repoRoot = path.resolve(import.meta.dir, '../..');
const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const LOCKFILE = 'bun.lock';
const PATCHES = 'patches';
const CSS_WORKSPACE_DEPENDENCIES = ['@undefineds.co/xpod-afs', '@undefineds.co/xpod-client'];

function publishableWorkspaceManifest(bytes: Buffer, packageRoot: string): Buffer {
  const manifest = JSON.parse(bytes.toString('utf8'));
  for (const [name, range] of Object.entries(manifest.dependencies ?? {})) {
    if (typeof range === 'string' && range.startsWith('workspace:')) {
      const dependency = installedPackageRoot(path.join(packageRoot, 'package.json'), name);
      const version = JSON.parse(readFileSync(path.join(dependency, 'package.json'), 'utf8')).version;
      manifest.dependencies[name] = version;
    }
  }
  delete manifest.devDependencies;
  return Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`);
}

function run(command: string, args: string[], cwd: string): void {
  const result = spawnSync(command, args, { cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (result.status !== 0) throw new Error(`${command} ${args.join(' ')} failed in ${cwd}:\n${result.stdout}${result.stderr}`);
}

function regularFiles(root: string, relative = ''): string[] {
  const found: string[] = [];
  if (!existsSync(path.join(root, relative))) return found;
  for (const entry of readdirSync(path.join(root, relative), { withFileTypes: true })) {
    const name = relative ? `${relative}/${entry.name}` : entry.name;
    if (entry.isDirectory()) found.push(...regularFiles(root, name));
    else if (entry.isFile()) found.push(name);
  }
  return found;
}

/** ELF, Mach-O (thin and universal) and PE headers: native code that only fits one platform. */
const NATIVE_MAGIC = [[0x7f, 0x45, 0x4c, 0x46], [0xcf, 0xfa, 0xed, 0xfe], [0xce, 0xfa, 0xed, 0xfe], [0xca, 0xfe, 0xba, 0xbe], [0x4d, 0x5a]];
const isNative = (bytes: Buffer) => NATIVE_MAGIC.some(magic => magic.every((byte, index) => bytes[index] === byte));

/** bun names patch files `<name with / escaped>@<version>.patch`. */
const patchFileName = (name: string, version: string) => `${name.replace('/', '%2F')}@${version}.patch`;

/**
 * Runtime roots: the declared and imported ones, plus every top-level package the staged
 * closure carries that those do not reach. A module whose source manifest declares nothing
 * (CSS resolves its runtime from the root workspace) is thereby described by what it ships.
 */
function carriedRoots(packageRoot: string, known: string[]): string[] {
  const modules = path.join(packageRoot, 'node_modules');
  const topLevel: string[] = [];
  for (const entry of readdirSync(modules, { withFileTypes: true })) {
    if (entry.name.startsWith('.') || !entry.isDirectory()) continue;
    const names = entry.name.startsWith('@')
      ? readdirSync(path.join(modules, entry.name), { withFileTypes: true }).filter(child => child.isDirectory()).map(child => `${entry.name}/${child.name}`)
      : [entry.name];
    topLevel.push(...names.filter(name => existsSync(path.join(modules, name, 'package.json'))));
  }
  const owner = path.join(packageRoot, 'package.json');
  const locations = new Map([...new Set([...known, ...topLevel])].map(name => [name, installedPackageRoot(owner, name)]));
  // A carried package that another carried package depends on is not a root of its own.
  const graph = collectPhysicalDependencies(locations.values());
  const depended = new Set([...graph.values()].flatMap(({ dependencies }) => [...dependencies.keys()]));
  const roots = [...new Set([...known, ...topLevel.filter(name => !depended.has(name))])];
  const reachedNames = new Set<string>();
  const reachedPaths = new Set<string>();
  const addReachable = (location: string): void => {
    if (reachedPaths.has(location)) return;
    reachedPaths.add(location);
    const { manifest, dependencies } = graph.get(location)!;
    reachedNames.add(manifest.name);
    for (const child of dependencies.values()) addReachable(child);
  };
  for (const name of roots) addReachable(locations.get(name)!);
  // Packages only reachable through a dependency cycle still need one root each.
  for (const name of topLevel) {
    if (reachedNames.has(name)) continue;
    roots.push(name);
    addReachable(locations.get(name)!);
  }
  return roots.sort();
}

/** The dependency closure as the staged entry resolves it: runtime roots plus every peer provider. */
function deriveDependencies(packageRoot: string, rootNames: string[]): Record<string, string> {
  const owner = path.join(packageRoot, 'package.json');
  const seeds = rootNames.map(name => installedPackageRoot(owner, name));
  const graph = collectPhysicalDependencies(seeds);
  const dependencies: Record<string, string> = {};
  const add = (name: string, version: string) => {
    if (dependencies[name] && dependencies[name] !== version) throw new Error(`Conflicting direct versions for ${name}: ${dependencies[name]} and ${version}`);
    dependencies[name] = version;
  };
  for (const seed of seeds) {
    const { manifest } = graph.get(seed)!;
    add(manifest.name, manifest.version);
  }
  // A fresh install picks its own peer versions; pin the ones the staged closure used.
  for (const { manifest, dependencies: edges } of graph.values()) {
    for (const name of Object.keys(manifest.peerDependencies ?? {})) {
      const target = edges.get(name);
      if (target) add(name, graph.get(target)!.manifest.version);
    }
  }
  return Object.fromEntries(Object.entries(dependencies).sort(([a], [b]) => a.localeCompare(b)));
}

function install(files: Record<string, Buffer>, patches: Map<string, Buffer>, cleanup: string[]): string {
  const target = mkdtempSync(path.join(tmpdir(), 'xpod-dependency-form-install-'));
  cleanup.push(target);
  for (const [name, bytes] of Object.entries(files)) {
    const destination = path.join(target, name);
    mkdirSync(path.dirname(destination), { recursive: true });
    writeFileSync(destination, bytes);
  }
  if (patches.size) mkdirSync(path.join(target, PATCHES));
  for (const [name, bytes] of patches) writeFileSync(path.join(target, PATCHES, name), bytes);
  run('bun', [...MODULE_DEPENDENCY_INSTALL_ARGS], target);
  return target;
}

interface PackageInstance { id: string; root: string; edges: string }
interface RuntimePackage { name: string; version: string }

function assertRuntimePackages(treeRoot: string, packages: RuntimePackage[]): void {
  for (const { name, version } of packages) {
    const root = installedPackageRoot(path.join(treeRoot, 'package.json'), name);
    const manifest = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'));
    if (manifest.name !== name || manifest.version !== version) {
      throw new Error(`direct runtime import ${name} requires the staged ${version}; got ${manifest.version}`);
    }
  }
}
/** Every package instance the roots reach, keyed by name@version, with the name@version each edge resolves to. */
function closureOf(treeRoot: string, rootNames: string[]): Map<string, PackageInstance[]> {
  const graph = collectPhysicalDependencies(rootNames.map(name => installedPackageRoot(path.join(treeRoot, 'package.json'), name)));
  const id = (root: string) => { const { name, version } = graph.get(root)!.manifest; return `${name}@${version}`; };
  const closure = new Map<string, PackageInstance[]>();
  for (const [root, { dependencies }] of graph) {
    const edges = JSON.stringify([...dependencies].map(([name, target]) => [name, id(target)]).sort(([a], [b]) => a.localeCompare(b)));
    const instance = { id: id(root), root, edges };
    closure.set(instance.id, [...(closure.get(instance.id) ?? []), instance]);
  }
  return closure;
}

/**
 * The producer drops dependency command entrypoints (`bin`) it does not ship; an install
 * creates them as bin links instead, which ModuleStore records and verifies. That manifest
 * normalisation is not a patch to reproduce.
 */
function sameFile(file: string, installed: Buffer, staged: Buffer): boolean {
  if (installed.equals(staged)) return true;
  if (file !== 'package.json') return false;
  const withoutBin = (bytes: Buffer) => { const manifest = JSON.parse(bytes.toString('utf8')); delete manifest.bin; return JSON.stringify(manifest); };
  return withoutBin(installed) === withoutBin(staged);
}

/** A package's own files, without the packages nested under it. */
function ownFiles(packageRoot: string): string[] {
  return regularFiles(packageRoot).filter(file => {
    if (file.split('/').includes('node_modules')) return false;
    // Bun may create a zero-byte marker when it applies a patch. The patched
    // content is still compared. The install backend can omit the marker.
    return !/^\.bun-tag-[0-9a-f]+$/.test(file) || lstatSync(path.join(packageRoot, file)).size !== 0;
  });
}

/**
 * Compare a staged closure with an installed one. Placement may differ (the producer hoists
 * its own way); identity may not: the same name@version set, the same resolved edges, and
 * every staged file present with the same bytes. Returns the files that differ per name@version.
 */
function compareClosures(staged: Map<string, PackageInstance[]>, installed: Map<string, PackageInstance[]>): Map<string, { staged: string; installed: string; files: string[] }> {
  const ids = (closure: Map<string, PackageInstance[]>) => [...closure.keys()].sort().join('\n');
  if (ids(staged) !== ids(installed)) {
    const missing = [...staged.keys()].filter(id => !installed.has(id)), extra = [...installed.keys()].filter(id => !staged.has(id));
    throw new Error(`installed closure differs: missing ${missing.join(', ') || '-'}; extra ${extra.join(', ') || '-'}`);
  }
  const changed = new Map<string, { staged: string; installed: string; files: string[] }>();
  for (const [id, instances] of staged) {
    const targets = installed.get(id)!;
    const edges = (rows: PackageInstance[]) => [...new Set(rows.map(row => row.edges))].sort().join('\n');
    const stagedEdges = edges(instances);
    const installedEdges = edges(targets);
    if (stagedEdges !== installedEdges) {
      throw new Error(`${id} resolves its dependencies differently once installed\nstaged: ${stagedEdges}\ninstalled: ${installedEdges}`);
    }
    const target = targets[0]!;
    for (const instance of instances) {
      const files = ownFiles(instance.root).filter(file => {
        const installedFile = path.join(target.root, file);
        if (!existsSync(installedFile)) throw new Error(`install does not provide ${id}/${file}`);
        return !sameFile(file, readFileSync(installedFile), readFileSync(path.join(instance.root, file)));
      });
      if (!files.length) continue;
      const previous = changed.get(id);
      if (previous && previous.files.join('\n') !== files.join('\n')) throw new Error(`${id} is patched differently at different placements`);
      changed.set(id, { staged: instance.root, installed: target.root, files });
    }
  }
  return changed;
}

export async function toDependencyForm(input: string, output: string, directory: string): Promise<{ dependencies: number; patched: string[]; files: number }> {
  if (!/^packages\/[a-z0-9-]+$/.test(directory)) throw new Error(`invalid package directory: ${directory}`);
  const work = mkdtempSync(path.join(tmpdir(), 'xpod-dependency-form-'));
  const cleanup: string[] = [work];
  try {
    await extractTar({ file: input, cwd: work, strict: true });
    const root = path.join(work, 'package');
    const manifestPath = path.join(root, 'package.json');
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
    const module = manifest.xpodModule;
    if (!module || !Array.isArray(module.files)) throw new Error('package has no xpodModule inventory');
    if (module.install !== undefined) throw new Error('package is already in the dependency form');
    if (!existsSync(path.join(root, 'node_modules'))) throw new Error('package carries no dependency closure');

    // Runtime roots: what the module manifest declares and what its bundles leave external.
    // A declared dependency the package does not carry was bundled into the module's own
    // code (AFS bundles @undefineds.co/models and yargs); the install check runs the result.
    const declared = Object.keys(JSON.parse(readFileSync(path.join(repoRoot, directory, 'package.json'), 'utf8')).dependencies ?? {})
      .filter(name => existsSync(path.join(root, 'node_modules', name, 'package.json')));
    const receipt = path.join(root, 'provenance/bundle-products.json');
    const imports = existsSync(receipt)
      ? (JSON.parse(readFileSync(receipt, 'utf8')).products as { runtimeImports?: { specifier: string }[] }[]).flatMap(product => (product.runtimeImports ?? []).map(row => row.specifier))
      : [];
    const compilerReceipt = path.join(root, 'provenance/compiler.json');
    const runtimePackages: RuntimePackage[] = existsSync(compilerReceipt)
      ? JSON.parse(readFileSync(compilerReceipt, 'utf8')).runtimePackages : [];
    if (!Array.isArray(runtimePackages)) throw new Error('compiled module is missing its direct runtime package bindings');
    assertRuntimePackages(root, runtimePackages);
    const rootNames = carriedRoots(root, [...new Set([...declared, ...imports, ...runtimePackages.map(({ name }) => name)])].sort());
    const dependencies = deriveDependencies(root, rootNames);
    const embedded: Record<string, Buffer> = {};
    const workspaceResolutions: Record<string, string> = {};
    const cssWorkspaces = module.id === 'css' ? CSS_WORKSPACE_DEPENDENCIES.filter(name =>
      existsSync(path.join(root, 'node_modules', name, 'package.json'))) : [];
    for (const name of cssWorkspaces) {
      // CSS was built against the same-source workspace output. Retain its
      // portable files, including the exact generated client notices.
      const packageRoot = installedPackageRoot(manifestPath, name);
      const files = ownFiles(packageRoot);
      if (files.some(file => isNative(readFileSync(path.join(packageRoot, file))))) {
        throw new Error(`CSS workspace dependency must contain only portable files: ${name}`);
      }
      const relative = `vendor/${name.split('/')[1]}.tgz`;
      const archive = path.join(root, relative);
      // Normalise only the extracted scratch copy. The comparison below reads
      // that same manifest and still checks every resolved dependency edge.
      const workspaceManifest = path.join(packageRoot, 'package.json');
      writeFileSync(workspaceManifest, publishableWorkspaceManifest(readFileSync(workspaceManifest), packageRoot));
      mkdirSync(path.dirname(archive), { recursive: true });
      await createTar({ file: archive, gzip: true, cwd: packageRoot, prefix: 'package', noDirRecurse: true,
        portable: true, mtime: RELEASE_TAR_MTIME }, files);
      embedded[relative] = readFileSync(archive);
      const specifier = `file:./${relative}`;
      dependencies[name] = specifier;
      // A dependency of AFS can name the same client version by semver. Resolve
      // that edge to the checked workspace bytes too, rather than a second copy.
      workspaceResolutions[name] = specifier;
    }

    const repoManifest = JSON.parse(readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));
    const local = retainLocalResolutions(repoRoot, root, repoManifest.resolutions ?? {});
    Object.assign(embedded, local.embedded);
    const project = {
      name: manifest.name, version: manifest.version, private: true, dependencies,
      resolutions: { ...local.resolutions, ...workspaceResolutions },
    } as Record<string, unknown>;
    const lockOf = (description: Record<string, unknown>, patches: Map<string, Buffer>) => {
      const directory = mkdtempSync(path.join(tmpdir(), 'xpod-dependency-form-lock-'));
      cleanup.push(directory);
      writeFileSync(path.join(directory, 'package.json'), JSON.stringify(description, null, 2));
      copyFileSync(path.join(repoRoot, LOCKFILE), path.join(directory, LOCKFILE));
      for (const [relative, bytes] of Object.entries(embedded)) {
        const destination = path.join(directory, relative);
        mkdirSync(path.dirname(destination), { recursive: true });
        writeFileSync(destination, bytes);
      }
      if (patches.size) mkdirSync(path.join(directory, PATCHES));
      for (const [name, bytes] of patches) writeFileSync(path.join(directory, PATCHES, name), bytes);
      // Prune the repository lock to this closure; versions and integrity are inherited.
      run('bun', ['install', '--lockfile-only', '--ignore-scripts'], directory);
      return readFileSync(path.join(directory, LOCKFILE));
    };

    const staged = closureOf(root, rootNames);
    const pristine = install({ ...embedded, 'package.json': Buffer.from(JSON.stringify(project, null, 2)),
      [LOCKFILE]: lockOf(project, new Map()) }, new Map(), cleanup);
    assertRuntimePackages(pristine, runtimePackages);
    const changed = compareClosures(staged, closureOf(pristine, rootNames));

    // Every changed file is a repository patch: express it as a bun patch per name@version.
    const patches = new Map<string, Buffer>();
    const patchedDependencies: Record<string, string> = {};
    for (const [id, { staged: patchedRoot, installed: originalRoot, files }] of [...changed].sort(([a], [b]) => a.localeCompare(b))) {
      const at = id.lastIndexOf('@'), name = id.slice(0, at), version = id.slice(at + 1);
      const diffRoot = mkdtempSync(path.join(tmpdir(), 'xpod-dependency-form-diff-'));
      cleanup.push(diffRoot);
      for (const file of files.sort()) {
        for (const [side, source] of [['a', originalRoot], ['b', patchedRoot]] as const) {
          mkdirSync(path.dirname(path.join(diffRoot, side, file)), { recursive: true });
          copyFileSync(path.join(source, file), path.join(diffRoot, side, file));
        }
      }
      const diff = spawnSync('git', ['diff', '--no-index', '--no-prefix', '--binary', '--no-color', 'a', 'b'], { cwd: diffRoot, encoding: 'buffer', maxBuffer: 64 * 1024 * 1024 });
      if (diff.status !== 1 || !diff.stdout.length) throw new Error(`could not express the patch of ${id}`);
      const fileName = patchFileName(name, version);
      patches.set(fileName, diff.stdout);
      if (process.env.DEPENDENCY_FORM_DEBUG) console.error(`[dependency-form] ${id}: ${files.join(', ')}`);
      patchedDependencies[id] = `${PATCHES}/${fileName}`;
    }
    if (patches.size) project.patchedDependencies = patchedDependencies;
    rmSync(pristine, { recursive: true, force: true });

    // The published description must reproduce the staged closure exactly.
    const lock = lockOf(project, patches);
    const description = Buffer.from(JSON.stringify(project, null, 2));
    const verified = install({ ...embedded, 'package.json': description, [LOCKFILE]: lock }, patches, cleanup);
    assertRuntimePackages(verified, runtimePackages);
    const remaining = compareClosures(staged, closureOf(verified, rootNames));
    if (remaining.size) throw new Error(`install does not reproduce ${[...remaining.keys()].join(', ')}`);

    // Publish the module's own files plus the description that installs the rest.
    rmSync(path.join(root, 'node_modules'), { recursive: true });
    writeFileSync(path.join(root, LOCKFILE), lock);
    if (patches.size) mkdirSync(path.join(root, PATCHES));
    for (const [name, bytes] of patches) writeFileSync(path.join(root, PATCHES, name), bytes);
    const added = [LOCKFILE, ...Object.keys(embedded), ...[...patches.keys()].map(name => `${PATCHES}/${name}`)];
    module.files = [
      ...module.files.filter((file: { path: string }) => !file.path.startsWith('node_modules/')),
      ...added.map(file => { const bytes = readFileSync(path.join(root, file)); return { path: file, sha256: sha256(bytes), size: bytes.length, mode: 0o644 }; }),
    ].sort((a: { path: string }, b: { path: string }) => a.path.localeCompare(b.path));
    module.install = { lockfile: LOCKFILE };
    // Native code arrives through dependencies the installer selects per host, or as a
    // per-platform copy under platforms/<platform>-<arch>/ (merge-platform-packages.ts).
    if (moduleIsCrossPlatform(module.id)) {
      const native = module.files.find((file: { path: string }) => !/^platforms\/(?:darwin|linux)-(?:arm64|x64)\//u.test(file.path)
        && isNative(readFileSync(path.join(root, file.path))));
      if (native) throw new Error(`cross-platform module carries native code in its own files: ${native.path}`);
      module.platform = MODULE_ANY_PLATFORM;
      module.arch = MODULE_ANY_PLATFORM;
    }
    Object.assign(manifest, { dependencies, resolutions: project.resolutions, ...(patches.size ? { patchedDependencies } : {}) });
    writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
    const members = ['package.json', ...module.files.map((file: { path: string }) => file.path)].map(file => `package/${file}`);
    for (const file of regularFiles(root)) if (!members.includes(`package/${file}`)) throw new Error(`unbound package file: ${file}`);
    await createTar({ gzip: true, file: output, cwd: work, portable: true, noDirRecurse: true, mtime: RELEASE_TAR_MTIME }, members);
    for (const file of module.files) if (lstatSync(path.join(root, file.path)).size !== file.size) throw new Error(`inventory drift: ${file.path}`);
    return { dependencies: Object.keys(dependencies).length, patched: Object.keys(patchedDependencies), files: module.files.length };
  } finally {
    for (const directory of cleanup) rmSync(directory, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  const [input, output, flag, directory, ...rest] = process.argv.slice(2);
  if (!input || !output || flag !== '--directory' || !directory || rest.length) {
    console.error('usage: dependency-form.ts <in.tgz> <out.tgz> --directory <packages/xpod-…>');
    process.exit(64);
  }
  console.log(JSON.stringify(await toDependencyForm(path.resolve(input), path.resolve(output), directory)));
}
