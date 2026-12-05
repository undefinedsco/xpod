import { afterAll, describe, expect, it } from 'bun:test';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { copyFileSync, chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { checkPackage, nativeServesTarget } from '../../scripts/module-release/check-package';
import { checkPiDurableReleaseSet } from '../../scripts/module-release/check-pi-durable-set';
import { piDurableProductTargets } from '../../scripts/pi-durable/product-targets';
import { writePhysicalModuleArchive } from '../../scripts/lib/physical-module-archive';
import { preparePiDurableRelease } from '../../scripts/module-release/prepare-pi-durable';
import { PI_DURABLE_ESBUILD_SOURCE, PI_DURABLE_ESBUILD_SOURCE_FILES, PI_DURABLE_ESBUILD_VERSION } from '../../scripts/pi-durable/esbuild-compiler-originals';

const base = path.resolve('.test-data/module-release-check');
mkdirSync(base, { recursive: true });
afterAll(() => rmSync(base, { recursive: true, force: true }));

function mach(arm = false) { const b = Buffer.alloc(32); b.writeUInt32LE(0xfeedfacf, 0); b.writeUInt32LE(arm ? 0x0100000c : 0x01000007, 4); b.writeUInt32LE(2, 12); return b; }
function elf() { const b = Buffer.alloc(64); b.set([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1]); b.writeUInt16LE(2, 16); b.writeUInt32LE(1, 20); b.writeUInt16LE(62, 18); b.writeUInt16LE(64, 52); return b; }
function fat() { const b = Buffer.alloc(112); b.writeUInt32BE(0xcafebabe, 0); b.writeUInt32BE(2, 4); for (let i = 0; i < 2; i++) { const at = 8 + i * 20; b.writeUInt32BE(i ? 0x0100000c : 0x01000007, at); b.writeUInt32BE(48 + i * 32, at + 8); b.writeUInt32BE(32, at + 12); mach(Boolean(i)).copy(b, 48 + i * 32); } return b; }

/** Pack a module tarball whose xpodModule inventory describes exactly `files` unless told otherwise. */
function pack(files: Record<string, string | Buffer>, options: { name?: string; module?: 'api' | 'pi-durable'; skipInventory?: string; repository?: unknown } = {}) {
  const dir = mkdtempSync(path.join(base, 'pkg-'));
  const root = path.join(dir, 'package');
  const rows = [];
  for (const [file, content] of Object.entries(files)) {
    const target = path.join(root, file);
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, content);
    chmodSync(target, 0o644);
    const bytes = Buffer.isBuffer(content) ? content : Buffer.from(content);
    if (file !== options.skipInventory) rows.push({ path: file, sha256: createHash('sha256').update(bytes).digest('hex'), size: bytes.length, mode: 0o644 });
  }
  writeFileSync(path.join(root, 'package.json'), JSON.stringify({
    name: options.name ?? '@undefineds.co/xpod-api', version: '1.2.3',
    repository: 'repository' in options ? options.repository : { type: 'git', url: 'git+https://github.com/undefinedsco/xpod.git', directory: 'packages/xpod-api' },
    xpodModule: { schemaVersion: 1, id: options.module ?? 'api', cliApiVersion: 1, platform: 'darwin', arch: 'arm64', entry: options.module === 'pi-durable' ? 'entry.mjs' : 'dist/entry.mjs', files: rows },
  }));
  const tarball = path.join(dir, 'module.tgz');
  if (options.module === 'pi-durable') writePhysicalModuleArchive(root, tarball);
  else expect(spawnSync('tar', ['-czf', tarball, '-C', dir, 'package']).status).toBe(0);
  return { tarball, out: path.join(dir, 'out') };
}

const dependency = (license: string) => JSON.stringify({ name: 'dep', version: '1.0.0', license });

describe('module release package check', () => {
  it('compares the actual archive permissions with the inventory under a private umask', () => {
    const { tarball, out } = pack({ 'dist/entry.mjs': 'export {}' });
    const script = path.resolve(import.meta.dir, '../../scripts/module-release/check-package.ts');
    const result = spawnSync('sh', ['-c', 'umask 077; exec "$@"', 'sh', process.execPath, script,
      tarball, '--module', 'api', '--target', 'darwin-arm64', '--out', out], { encoding: 'utf8' });
    expect(JSON.parse(result.stdout).failures).toEqual([]);
    expect(result.status).toBe(0);
  });

  it('accepts an exact inventory with target natives and permissive licences', () => {
    const { tarball, out } = pack({ 'dist/entry.mjs': 'export {}', 'node_modules/dep/package.json': dependency('MIT'), 'bin/helper': mach(true) });
    const report = checkPackage(tarball, 'api', 'darwin-arm64', out);
    expect(report.failures).toEqual([]);
    expect(report.natives).toEqual([{ path: 'bin/helper', ok: true }]);
  });

  it('rejects a native file built for another platform', () => {
    const { tarball, out } = pack({ 'dist/entry.mjs': 'export {}', 'vendor/linux/rg': elf() });
    expect(checkPackage(tarball, 'api', 'darwin-arm64', out).failures).toContain('native file cannot load on darwin-arm64: vendor/linux/rg');
  });

  it('accepts a universal Mach-O only for a darwin target it carries', () => {
    expect(nativeServesTarget(fat(), 'darwin-arm64')).toBe(true);
    expect(nativeServesTarget(fat(), 'darwin-x64')).toBe(true);
    expect(nativeServesTarget(fat(), 'linux-arm64')).toBe(false);
    expect(nativeServesTarget(mach(), 'darwin-arm64')).toBe(false);
  });

  it('rejects a file missing from the xpodModule inventory', () => {
    const { tarball, out } = pack({ 'dist/entry.mjs': 'export {}', 'extra.js': 'x' }, { skipInventory: 'extra.js' });
    expect(checkPackage(tarball, 'api', 'darwin-arm64', out).failures).toContain('file missing from xpodModule inventory: extra.js');
  });

  it('rejects an unclassified licence and flags weak copyleft for a source offer', () => {
    const blocked = pack({ 'dist/entry.mjs': 'export {}', 'node_modules/dep/package.json': dependency('SEE LICENSE IN README.md') });
    expect(checkPackage(blocked.tarball, 'api', 'darwin-arm64', blocked.out).failures).toContain('licence not allowed: dep@1.0.0 (SEE LICENSE IN README.md)');
    const lgpl = pack({ 'dist/entry.mjs': 'export {}', 'node_modules/dep/package.json': dependency('LGPL-3.0-or-later') });
    const report = checkPackage(lgpl.tarball, 'api', 'darwin-arm64', lgpl.out);
    expect(report.failures).toEqual([]);
    expect(report.sourceOffer).toEqual([{ name: 'dep', version: '1.0.0', license: 'LGPL-3.0-or-later' }]);
  });

  it('includes bundled Pi Durable components in the licence gate and SBOM', async () => {
    const entry = 'export {}';
    const dependencyNotice = 'Example dependency notice';
    const sha256 = createHash('sha256').update(dependencyNotice).digest('hex');
    const compilerLicense = PI_DURABLE_ESBUILD_SOURCE_FILES.license;
    const dependencyRoot = 'node_modules/dep';
    const makeCandidate = (license: string, covered = true) => pack({
      'entry.mjs': entry,
      LICENSE: readFileSync('LICENSE'),
      ['licenses/objects/' + sha256 + '.txt']: dependencyNotice,
      ['licenses/objects/' + compilerLicense.sha256 + '.txt']: readFileSync(compilerLicense.path),
      'licenses/index.json': JSON.stringify({
        schemaVersion: 1,
        target: 'darwin-arm64',
        cliSha256: createHash('sha256').update(entry).digest('hex'),
        inputs: [{ packageRoot: dependencyRoot, bytesInOutput: 1 }],
        packages: covered ? [{ root: dependencyRoot, name: 'dep', version: '1.0.0', declaredLicense: license,
          noticeStatus: 'collected-candidates', files: [{ sourcePath: 'LICENSE', object: 'objects/' + sha256 + '.txt', sha256 }] }] : [],
        generated: { kind: 'esbuild', version: PI_DURABLE_ESBUILD_VERSION, sourceCommit: PI_DURABLE_ESBUILD_SOURCE,
          files: [{ sourcePath: 'esbuild-LICENSE.md', object: 'objects/' + compilerLicense.sha256 + '.txt', sha256: compilerLicense.sha256 }] },
      }),
    }, { name: '@undefineds.co/xpod-pi-durable-darwin-arm64', module: 'pi-durable', repository: undefined });

    for (const [license, covered, failure] of [
      ['MIT', true, undefined],
      ['UNLICENSED', true, 'licence not allowed: dep@1.0.0 (UNLICENSED)'],
      ['LGPL-3.0-or-later', true, 'Pi Durable release has dependencies that require a corresponding source offer'],
      ['MIT', false, 'Pi Durable emitted dependency missing from the notice index: node_modules/dep'],
    ] as const) {
      const { tarball, out } = makeCandidate(license, covered);
      const release = path.join(path.dirname(tarball), 'release.tgz');
      if (!covered) {
        await expect(preparePiDurableRelease(tarball, release)).rejects.toThrow(failure!);
        continue;
      }
      await preparePiDurableRelease(tarball, release);
      const report = checkPackage(release, 'pi-durable', 'darwin-arm64', out);
      expect(report.failures).toEqual(failure ? [failure] : []);
      if (covered) {
        const sbom = JSON.parse(readFileSync(path.join(out, 'sbom.cdx.json'), 'utf8'));
        expect(sbom.components.map((row: { name: string }) => row.name)).toEqual(['dep', 'esbuild']);
      }
    }
  });

  it('requires one Pi Durable archive per native target at one exact version', () => {
    const tarballs = piDurableProductTargets().map(({ target, name }) => {
      const { tarball } = pack({ 'entry.mjs': 'export {}' }, { name, module: 'pi-durable' });
      const release = path.join(path.dirname(tarball), `pi-durable-${target}.tgz`);
      copyFileSync(tarball, release);
      return release;
    });

    expect(() => checkPiDurableReleaseSet(tarballs, '1.2.3')).not.toThrow();
    expect(() => checkPiDurableReleaseSet(tarballs.slice(1), '1.2.3')).toThrow('Missing Pi Durable archives');
    expect(() => checkPiDurableReleaseSet([...tarballs, tarballs[0]!], '1.2.3')).toThrow('duplicate Pi Durable archive');
    expect(() => checkPiDurableReleaseSet(tarballs, '1.2.4')).toThrow('does not match');
  });

  it('rejects a package whose repository would fail the npm provenance check', () => {
    const missing = pack({ 'dist/entry.mjs': 'export {}' }, { repository: undefined });
    expect(checkPackage(missing.tarball, 'api', 'darwin-arm64', missing.out).failures).toContain('repository.url must name https://github.com/undefinedsco/xpod');
    const other = pack({ 'dist/entry.mjs': 'export {}' }, { repository: 'https://github.com/someone/fork' });
    expect(checkPackage(other.tarball, 'api', 'darwin-arm64', other.out).failures).toContain('repository.url must name https://github.com/undefinedsco/xpod');
  });

  it('rejects a package whose name does not match the module', () => {
    // The API is one cross-platform package; a per-target name is no longer its identity.
    const { tarball, out } = pack({ 'dist/entry.mjs': 'export {}' }, { name: '@undefineds.co/xpod-api-linux-x64' });
    expect(checkPackage(tarball, 'api', 'darwin-arm64', out).failures).toContain('package name @undefineds.co/xpod-api-linux-x64 is not @undefineds.co/xpod-api');
  });
});
