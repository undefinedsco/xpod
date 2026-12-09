#!/usr/bin/env bun
/**
 * Merge per-platform builds of one module into a single cross-platform package
 * (docs/module-publication-v2.md §10.2). Each platform is still built and checked on its
 * own runner; this step only combines the finished packages, and refuses anything it
 * cannot prove is shared.
 *
 *   per-platform   native material, moved to `platforms/<platform>-<arch>/<path>`
 *   union          files that exist on some platforms; equal bytes wherever they recur
 *   same content   archives whose bytes vary with the archiver but whose entries match
 *   everything else  must be byte-identical on every platform
 *
 * The manifest becomes the module's cross-platform package (`xpodModule` platform/arch
 * `any`) with an inventory recomputed from the merged tree.
 *
 * Usage: bun scripts/module-release/merge-platform-packages.ts --module <id> --out <merged.tgz>
 *          --package <platform-arch>=<package.tgz> [--package …]
 */
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { c as createTar } from 'tar';
import { MODULE_ANY_PLATFORM, moduleDefinition, moduleIsCrossPlatform } from '../../packages/xpod-cli/src/module-catalog';
import { RELEASE_TAR_MTIME } from './stamp-repository';

/** What varies per platform, per module. Data, not branches: a new module adds a row. */
export const PLATFORM_MERGE_RULES: Record<string, { perPlatform: RegExp[]; union: RegExp[]; sameContentArchives: string[]; executables: RegExp[] }> = {
  afs: {
    perPlatform: [/^helper\//u, /^provenance\/native-(?:reuse|build\.receipt)\.json$/u, /^sources\/native-source-build\.json$/u,
      /^licenses\/native\/collection\/provenance\.json$/u],
    union: [/^licenses\/native\//u],
    sameContentArchives: ['sources/native-source.tar.gz', 'sources/module-source.tar.gz'],
    executables: [/\/helper\/agentfs-pod$/u],
  },
};

const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

function files(root: string, relative = ''): string[] {
  const found: string[] = [];
  for (const entry of readdirSync(path.join(root, relative), { withFileTypes: true })) {
    const name = relative ? `${relative}/${entry.name}` : entry.name;
    if (entry.isDirectory()) found.push(...files(root, name));
    else if (entry.isFile()) found.push(name);
    else throw new Error(`non-regular entry in package: ${name}`);
  }
  return found.sort();
}

/** Entries of a gzip tar as path -> sha256 (directories as "dir"), independent of archive metadata. */
function archiveEntries(file: string, scratch: string): Map<string, string> {
  const directory = mkdtempSync(path.join(scratch, 'archive-'));
  const result = spawnSync('tar', ['-xzf', file, '-C', directory], { encoding: 'utf8' });
  if (result.status !== 0) throw new Error(`cannot read archive ${file}: ${result.stderr}`);
  return new Map(files(directory).map(name => [name, sha256(readFileSync(path.join(directory, name)))]));
}

function sameEntries(left: Map<string, string>, right: Map<string, string>): boolean {
  return left.size === right.size && [...left].every(([name, digest]) => right.get(name) === digest);
}

export async function mergePlatformPackages(module: string, packages: { target: string; tarball: string }[], out: string): Promise<{ files: number; perPlatform: number }> {
  const rules = PLATFORM_MERGE_RULES[module];
  if (!rules) throw new Error(`no platform merge rules for module ${module}`);
  if (!moduleIsCrossPlatform(module)) throw new Error(`module ${module} is not declared cross-platform`);
  if (packages.length < 2 || new Set(packages.map(row => row.target)).size !== packages.length) throw new Error('two or more distinct platform packages required');
  const scratch = mkdtempSync(path.join(tmpdir(), 'xpod-merge-platform-'));
  try {
    const trees = packages.map(({ target, tarball }) => {
      if (!/^(darwin|linux)-(arm64|x64)$/u.test(target)) throw new Error(`invalid platform ${target}`);
      const root = mkdtempSync(path.join(scratch, `${target}-`));
      const result = spawnSync('tar', ['-xzf', tarball, '-C', root], { encoding: 'utf8' });
      if (result.status !== 0) throw new Error(`cannot unpack ${tarball}: ${result.stderr}`);
      const packageRoot = path.join(root, 'package');
      return { target, root: packageRoot, files: new Set(files(packageRoot)) };
    });
    const merged = path.join(scratch, 'merged', 'package');
    mkdirSync(merged, { recursive: true });
    const write = (name: string, source: string) => {
      mkdirSync(path.dirname(path.join(merged, name)), { recursive: true });
      copyFileSync(source, path.join(merged, name));
    };
    const read = (tree: { root: string }, name: string) => readFileSync(path.join(tree.root, name));
    const all = [...new Set(trees.flatMap(tree => [...tree.files]))].sort().filter(name => name !== 'package.json');
    let perPlatform = 0;
    for (const name of all) {
      const holders = trees.filter(tree => tree.files.has(name));
      if (rules.perPlatform.some(pattern => pattern.test(name))) {
        for (const tree of holders) { write(`platforms/${tree.target}/${name}`, path.join(tree.root, name)); perPlatform++; }
        continue;
      }
      if (rules.sameContentArchives.includes(name)) {
        if (holders.length !== trees.length) throw new Error(`${name} is missing on some platforms`);
        const first = archiveEntries(path.join(holders[0].root, name), scratch);
        for (const tree of holders.slice(1)) {
          if (!sameEntries(first, archiveEntries(path.join(tree.root, name), scratch))) throw new Error(`${name} contents differ between ${holders[0].target} and ${tree.target}`);
        }
        write(name, path.join(holders[0].root, name));
        continue;
      }
      if (holders.length !== trees.length && !rules.union.some(pattern => pattern.test(name))) {
        throw new Error(`${name} exists only on ${holders.map(tree => tree.target).join(', ')}`);
      }
      const digest = sha256(read(holders[0], name));
      for (const tree of holders.slice(1)) {
        if (sha256(read(tree, name)) !== digest) throw new Error(`${name} differs between ${holders[0].target} and ${tree.target}`);
      }
      write(name, path.join(holders[0].root, name));
    }

    const manifest = JSON.parse(read(trees[0], 'package.json').toString('utf8'));
    for (const tree of trees.slice(1)) {
      const other = JSON.parse(read(tree, 'package.json').toString('utf8'));
      if (other.version !== manifest.version || other.xpodModule?.entry !== manifest.xpodModule?.entry) throw new Error(`manifest version or entry differs on ${tree.target}`);
    }
    const inventory = files(merged).map(name => {
      const bytes = readFileSync(path.join(merged, name));
      const mode = rules.executables.some(pattern => pattern.test(name)) ? 0o755 : 0o644;
      chmodSync(path.join(merged, name), mode);
      return { path: name, sha256: sha256(bytes), size: bytes.length, mode };
    });
    // A cross-platform module publishes one package, named by its catalog prefix.
    manifest.name = moduleDefinition(module)!.packagePrefix;
    manifest.xpodModule = { ...manifest.xpodModule, platform: MODULE_ANY_PLATFORM, arch: MODULE_ANY_PLATFORM, files: inventory };
    writeFileSync(path.join(merged, 'package.json'), JSON.stringify(manifest, null, 2) + '\n');
    mkdirSync(path.dirname(path.resolve(out)), { recursive: true });
    await createTar({ gzip: true, file: out, cwd: path.dirname(merged), portable: true, mtime: RELEASE_TAR_MTIME }, ['package']);
    return { files: inventory.length, perPlatform };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const values = (flag: string) => args.flatMap((value, index) => (args[index - 1] === flag ? [value] : []));
  const module = values('--module')[0], out = values('--out')[0];
  const packages = values('--package').map(spec => { const at = spec.indexOf('='); return { target: spec.slice(0, at), tarball: path.resolve(spec.slice(at + 1)) }; });
  if (!module || !out || packages.length < 2) {
    console.error('usage: merge-platform-packages.ts --module <id> --out <merged.tgz> --package <platform-arch>=<package.tgz> [--package …]');
    process.exit(2);
  }
  console.log(JSON.stringify(await mergePlatformPackages(module, packages, path.resolve(out))));
}
