import { afterEach, describe, expect, it } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { c as packTar } from 'tar';
import { mergePlatformPackages } from '../../scripts/module-release/merge-platform-packages';

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

function scratch(): string {
  const base = path.resolve('.test-data/module-release-merge'); mkdirSync(base, { recursive: true });
  const root = mkdtempSync(path.join(base, 'case-')); roots.push(root); return root;
}

/** A per-platform AFS product as the producer writes it. */
async function platformPackage(root: string, target: string, overrides: Record<string, string> = {}, mtime = new Date('2026-01-01')): Promise<string> {
  const dir = path.join(root, target);
  const write = (name: string, body: string) => { mkdirSync(path.dirname(path.join(dir, 'package', name)), { recursive: true }); writeFileSync(path.join(dir, 'package', name), body); };
  const sources = path.join(dir, 'src-archive'); mkdirSync(path.join(sources, 'native-source'), { recursive: true });
  writeFileSync(path.join(sources, 'native-source/lib.rs'), 'fn main() {}\n');
  const files: Record<string, string> = {
    'dist/entry.mjs': 'export {};\n',
    'helper/agentfs-pod': `helper for ${target}\n`,
    'provenance/native-reuse.json': JSON.stringify({ target }),
    [`licenses/native/collection/${target}.json`]: JSON.stringify({ target }),
    'licenses/native/collection/objects/shared.txt': 'MIT\n',
    ...overrides,
  };
  for (const [name, body] of Object.entries(files)) write(name, body);
  mkdirSync(path.join(dir, 'package/sources'), { recursive: true });
  await packTar({ gzip: true, file: path.join(dir, 'package/sources/native-source.tar.gz'), cwd: sources, mtime }, ['native-source']);
  write('package.json', JSON.stringify({ name: `@undefineds.co/xpod-afs-${target}`, version: '0.1.0',
    xpodModule: { schemaVersion: 1, id: 'afs', cliApiVersion: 1, platform: target.split('-')[0], arch: target.split('-')[1], entry: 'dist/entry.mjs', files: [] } }));
  const tarball = path.join(root, `${target}.tgz`);
  await packTar({ gzip: true, file: tarball, cwd: dir }, ['package']);
  return tarball;
}

function unpack(tarball: string, root: string): string {
  const out = path.join(root, 'out'); mkdirSync(out);
  expect(spawnSync('tar', ['-xzf', tarball, '-C', out]).status).toBe(0);
  return path.join(out, 'package');
}

describe('merging platform packages into one cross-platform package', () => {
  it('moves native material per platform, keeps shared files once and rewrites the manifest', async () => {
    const root = scratch();
    const packages = [
      { target: 'darwin-arm64', tarball: await platformPackage(root, 'darwin-arm64', {}, new Date('2026-01-01')) },
      { target: 'linux-x64', tarball: await platformPackage(root, 'linux-x64', { 'licenses/native/LICENSE-extra.txt': 'Apache-2.0\n' }, new Date('2026-02-02')) },
    ];
    const out = path.join(root, 'merged.tgz');
    const result = await mergePlatformPackages('afs', packages, out);
    const merged = unpack(out, root);
    expect(readFileSync(path.join(merged, 'platforms/darwin-arm64/helper/agentfs-pod'), 'utf8')).toBe('helper for darwin-arm64\n');
    expect(readFileSync(path.join(merged, 'platforms/linux-x64/provenance/native-reuse.json'), 'utf8')).toBe(JSON.stringify({ target: 'linux-x64' }));
    // Union: platform-named collections and texts that only some platforms carry.
    expect(readFileSync(path.join(merged, 'licenses/native/collection/darwin-arm64.json'), 'utf8')).toBe(JSON.stringify({ target: 'darwin-arm64' }));
    expect(readFileSync(path.join(merged, 'licenses/native/LICENSE-extra.txt'), 'utf8')).toBe('Apache-2.0\n');
    expect(readFileSync(path.join(merged, 'dist/entry.mjs'), 'utf8')).toBe('export {};\n');
    const manifest = JSON.parse(readFileSync(path.join(merged, 'package.json'), 'utf8'));
    expect(manifest.name).toBe('@undefineds.co/xpod-afs');
    expect([manifest.xpodModule.platform, manifest.xpodModule.arch]).toEqual(['any', 'any']);
    const inventory = new Map(manifest.xpodModule.files.map((row: { path: string; mode: number }) => [row.path, row.mode]));
    expect(inventory.get('platforms/linux-x64/helper/agentfs-pod')).toBe(0o755);
    expect(inventory.has('sources/native-source.tar.gz')).toBe(true);
    expect(inventory.has('helper/agentfs-pod')).toBe(false);
    expect(result.perPlatform).toBe(4);
  });

  it('refuses a shared file that differs between platforms', async () => {
    const root = scratch();
    const packages = [
      { target: 'darwin-arm64', tarball: await platformPackage(root, 'darwin-arm64') },
      { target: 'linux-x64', tarball: await platformPackage(root, 'linux-x64', { 'dist/entry.mjs': 'export const host = "linux";\n' }) },
    ];
    await expect(mergePlatformPackages('afs', packages, path.join(root, 'merged.tgz'))).rejects.toThrow('dist/entry.mjs differs');
  });

  it('refuses source archives whose contents differ', async () => {
    const root = scratch();
    const darwin = await platformPackage(root, 'darwin-arm64');
    const linuxRoot = path.join(root, 'linux'); mkdirSync(linuxRoot);
    const linux = await platformPackage(linuxRoot, 'linux-x64');
    // Replace the linux archive with one whose file differs.
    const replaced = path.join(root, 'replaced'); mkdirSync(path.join(replaced, 'package'), { recursive: true });
    expect(spawnSync('tar', ['-xzf', linux, '-C', replaced]).status).toBe(0);
    const sources = path.join(root, 'other-src'); mkdirSync(path.join(sources, 'native-source'), { recursive: true });
    writeFileSync(path.join(sources, 'native-source/lib.rs'), 'fn main() { changed() }\n');
    await packTar({ gzip: true, file: path.join(replaced, 'package/sources/native-source.tar.gz'), cwd: sources }, ['native-source']);
    const tarball = path.join(root, 'linux-changed.tgz');
    await packTar({ gzip: true, file: tarball, cwd: replaced }, ['package']);
    await expect(mergePlatformPackages('afs', [{ target: 'darwin-arm64', tarball: darwin }, { target: 'linux-x64', tarball }], path.join(root, 'merged.tgz')))
      .rejects.toThrow('sources/native-source.tar.gz contents differ');
  });
});
