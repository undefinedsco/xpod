#!/usr/bin/env bun
/**
 * Name the source repository in a packed module manifest (docs/module-publication-v2.md §3).
 *
 * npm refuses a provenance publish whose `repository.url` does not name the signing
 * repository. The repository is written into the packed `package.json` here instead of
 * the source manifests, which the existing producer recipes bind byte for byte.
 *
 * `devDependencies` are dropped from the packed manifest: npm never installs them for a
 * consumer, and a `workspace:*` entry there pins a sibling's exact version, so bumping
 * the CLI would otherwise change the published client bytes. Only these two fields
 * change; every other file keeps its bytes and mode. The stamped tarball is what the
 * package check, install check and publish then use.
 *
 * `--publishable` can clear `private` for other module archives. API previews stay
 * private because repository metadata does not verify release materials.
 *
 * Usage: bun scripts/module-release/stamp-repository.ts <in.tgz> <out.tgz> --directory <packages/xpod-…> [--publishable]
 */
import { chmodSync, lstatSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { c as createTar, t as listTar, x as extractTar } from 'tar';

export const RELEASE_REPOSITORY_URL = 'git+https://github.com/undefinedsco/xpod.git';
/**
 * Every re-packed release archive uses npm's fixed entry time, so the same files always
 * give the same bytes. The publish step compares an existing registry version by its
 * integrity; extraction-time mtimes would otherwise make an unchanged package differ.
 */
export const RELEASE_TAR_MTIME = new Date('1985-10-26T08:15:00.000Z');

export async function stampRepository(input: string, output: string, directory: string, { publishable = false } = {}): Promise<void> {
  if (!/^packages\/[a-z0-9-]+$/.test(directory)) throw new Error(`invalid package directory: ${directory}`);
  const work = realpathSync(mkdtempSync(path.join(tmpdir(), 'xpod-stamp-repository-')));
  try {
    // Keep the original member list and order: npm packs files only, no directory entries.
    const members = new Map<string, number>();
    await listTar({ file: input, onReadEntry: entry => {
      if (entry.type !== 'File') return;
      if (members.has(entry.path) || typeof entry.mode !== 'number') throw new Error('Invalid module archive file entry');
      members.set(entry.path, entry.mode & 0o777);
    } });
    if (!members.has('package/package.json')) throw new Error('Module archive is missing its package manifest');
    await extractTar({ file: input, cwd: work, strict: true });
    // Extraction inherits the process umask. Restore the archived rwx modes
    // before the filesystem is read to create the replacement archive.
    for (const [member, mode] of members) {
      const file = path.resolve(work, member);
      if (!file.startsWith(work + path.sep) || realpathSync(file) !== file || !lstatSync(file).isFile()) {
        throw new Error('Module archive file is outside the staging directory or is not regular');
      }
      chmodSync(file, mode);
    }
    const manifestPath = path.join(work, 'package', 'package.json');
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));

    if (publishable && (directory === 'packages/xpod-api' ||
        manifest.xpodModule?.id === 'api' ||
        (typeof manifest.name === 'string' && manifest.name.startsWith('@undefineds.co/xpod-api-')))) {
      throw new Error('API publication requires verified release materials; repository stamping cannot make an API archive public');
    }
    const existing = manifest.repository;
    if (existing !== undefined && JSON.stringify(existing) !== JSON.stringify({ type: 'git', url: RELEASE_REPOSITORY_URL, directory })) {
      throw new Error(`package already names a different repository: ${JSON.stringify(existing)}`);
    }
    manifest.repository = { type: 'git', url: RELEASE_REPOSITORY_URL, directory };
    delete manifest.devDependencies;
    if (publishable) manifest.private = false;
    writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
    // `portable` drops host uid/gid/uname so the archive does not depend on the runner.
    await createTar({ gzip: true, file: output, cwd: work, portable: true, noDirRecurse: true, mtime: RELEASE_TAR_MTIME }, [...members.keys()]);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  const [input, output, flag, directory, ...rest] = process.argv.slice(2);
  if (!input || !output || flag !== '--directory' || !directory || rest.some(arg => arg !== '--publishable')) {
    console.error('usage: stamp-repository.ts <in.tgz> <out.tgz> --directory <packages/xpod-…> [--publishable]');
    process.exit(64);
  }
  await stampRepository(path.resolve(input), path.resolve(output), directory, { publishable: rest.includes('--publishable') });
}
