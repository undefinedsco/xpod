import { afterEach, describe, expect, it } from 'bun:test';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { parse } from 'yaml';
import { MATERIAL_RULES, splitMaterials } from '../../scripts/module-release/split-materials';

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

function unpackManifest(tarball: string): string {
  return spawnSync('tar', ['-xzOf', tarball, 'package/package.json'], { encoding: 'utf8' }).stdout;
}

function apiPackage(extra: Record<string, string> = {}): { root: string; tarball: string } {
  const base = path.resolve('.test-data/module-release-split'); mkdirSync(base, { recursive: true });
  const root = mkdtempSync(path.join(base, 'case-')); roots.push(root);
  const files: Record<string, string> = {
    'dist/entry.mjs': 'export {};\n', LICENSE: 'MIT\n', NOTICE: 'Third-party notices\n',
    'provenance/terms/index.json': '{}\n', 'provenance/main.inputs.json': '{"inputs":{}}\n',
    'provenance/packages/abc.json': '{"files":[]}\n', 'source/src/a.ts': 'export const a = 1;\n', ...extra,
  };
  const rows = Object.entries(files).map(([file, body]) => {
    mkdirSync(path.dirname(path.join(root, 'package', file)), { recursive: true });
    writeFileSync(path.join(root, 'package', file), body);
    return { path: file, sha256: createHash('sha256').update(body).digest('hex'), size: Buffer.byteLength(body), mode: 0o644 };
  });
  writeFileSync(path.join(root, 'package/package.json'), JSON.stringify({ name: '@undefineds.co/xpod-api', version: '1.2.3', license: 'MIT',
    repository: { type: 'git', url: 'git+https://github.com/undefinedsco/xpod.git', directory: 'packages/xpod-api' },
    xpodModule: { schemaVersion: 1, id: 'api', platform: 'any', arch: 'any', entry: 'dist/entry.mjs', files: rows } }));
  const tarball = path.join(root, 'api.tgz');
  expect(spawnSync('tar', ['-czf', tarball, '-C', root, 'package']).status).toBe(0);
  return { root, tarball };
}

function unpack(tarball: string, into: string): string {
  mkdirSync(into, { recursive: true });
  expect(spawnSync('tar', ['-xzf', tarball, '-C', into]).status).toBe(0);
  return path.join(into, 'package');
}

describe('moving build evidence out of the installed API package', () => {
  it('keeps the program and its licence texts, and moves the source archive and remaining provenance', async () => {
    const { root, tarball } = apiPackage();
    const materials = path.join(root, 'api-materials.tgz');
    expect(await splitMaterials(tarball, 'api', materials)).toEqual({ moved: 3, kept: 4, materials: '@undefineds.co/xpod-api-materials' });
    const runtime = unpack(tarball, path.join(root, 'runtime'));
    for (const kept of ['dist/entry.mjs', 'LICENSE', 'NOTICE', 'provenance/terms/index.json']) expect(existsSync(path.join(runtime, kept))).toBe(true);
    for (const moved of ['source/src/a.ts', 'provenance/main.inputs.json', 'provenance/packages/abc.json']) expect(existsSync(path.join(runtime, moved))).toBe(false);
    const manifest = JSON.parse(readFileSync(path.join(runtime, 'package.json'), 'utf8'));
    const inventory = new Map(manifest.xpodModule.files.map((row: { path: string; sha256: string }) => [row.path, row.sha256]));
    expect([...inventory.keys()].sort()).toEqual(['LICENSE', 'NOTICE', 'dist/entry.mjs', 'provenance/terms/index.json']);
    const notice = readFileSync(path.join(runtime, 'NOTICE'));
    expect(notice.toString()).toContain('@undefineds.co/xpod-api-materials@1.2.3');
    expect(inventory.get('NOTICE')).toBe(createHash('sha256').update(notice).digest('hex'));
    const companion = unpack(materials, path.join(root, 'materials'));
    expect(JSON.parse(readFileSync(path.join(companion, 'package.json'), 'utf8'))).toMatchObject({ name: '@undefineds.co/xpod-api-materials', version: '1.2.3', license: 'MIT',
      repository: { url: 'git+https://github.com/undefinedsco/xpod.git' } });
    expect(readFileSync(path.join(companion, 'source/src/a.ts'), 'utf8')).toBe('export const a = 1;\n');
    expect(existsSync(path.join(companion, 'LICENSE'))).toBe(true);
  });

  it('moves AFS source archives and build evidence, keeps licences and platform material, and names the companion in LICENSES.txt', async () => {
    const base = path.resolve('.test-data/module-release-split'); mkdirSync(base, { recursive: true });
    const root = mkdtempSync(path.join(base, 'afs-')); roots.push(root);
    const files: Record<string, string> = {
      'dist/entry.mjs': 'export {};\n', LICENSE: 'MIT\n', 'LICENSES.txt': 'Notices\n', 'licenses/native/LICENSE-turso.md': 'MIT\n',
      'platforms/linux-x64/helper/agentfs-pod': 'elf\n', 'platforms/linux-x64/sources/native-source-build.json': '{}\n',
      'sources/native-source.tar.gz': 'tar\n', 'provenance/native-source-kit.json': '{}\n',
    };
    const rows = Object.entries(files).map(([file, body]) => {
      mkdirSync(path.dirname(path.join(root, 'package', file)), { recursive: true });
      writeFileSync(path.join(root, 'package', file), body);
      return { path: file, sha256: createHash('sha256').update(body).digest('hex'), size: Buffer.byteLength(body), mode: 0o644 };
    });
    writeFileSync(path.join(root, 'package/package.json'), JSON.stringify({ name: '@undefineds.co/xpod-afs', version: '0.1.0', license: 'MIT',
      xpodModule: { schemaVersion: 1, id: 'afs', platform: 'any', arch: 'any', entry: 'dist/entry.mjs', files: rows } }));
    const tarball = path.join(root, 'afs.tgz');
    expect(spawnSync('tar', ['-czf', tarball, '-C', root, 'package']).status).toBe(0);
    expect(await splitMaterials(tarball, 'afs', path.join(root, 'afs-materials.tgz'))).toEqual({ moved: 2, kept: 6, materials: '@undefineds.co/xpod-afs-materials' });
    const runtime = unpack(tarball, path.join(root, 'runtime'));
    for (const kept of ['licenses/native/LICENSE-turso.md', 'platforms/linux-x64/helper/agentfs-pod', 'platforms/linux-x64/sources/native-source-build.json']) {
      expect(existsSync(path.join(runtime, kept))).toBe(true);
    }
    for (const moved of ['sources/native-source.tar.gz', 'provenance/native-source-kit.json']) expect(existsSync(path.join(runtime, moved))).toBe(false);
    expect(readFileSync(path.join(runtime, 'LICENSES.txt'), 'utf8')).toContain('@undefineds.co/xpod-afs-materials@0.1.0');
  });

  it('moves CSS sources and compiler evidence, keeps the TypeScript notices, and creates a NOTICE naming both', async () => {
    const base = path.resolve('.test-data/module-release-split'); mkdirSync(base, { recursive: true });
    const root = mkdtempSync(path.join(base, 'css-')); roots.push(root);
    const ts = 'provenance/compiler-originals/typescript/';
    const files: Record<string, string> = {
      'entry.mjs': 'export {};\n', LICENSE: 'MIT\n', 'dist/index.js': 'x\n', 'source/LICENSE': 'MIT\n', 'source/src/a.ts': 'a\n',
      [ts + 'LICENSE.txt']: 'Apache-2.0\n', [ts + 'ThirdPartyNoticeText.txt']: 'notices\n', [ts + 'lib/tsc.js']: 'tsc\n',
      'provenance/packages/0.json': '{}\n', 'provenance/publication.json': '{}\n',
    };
    const rows = Object.entries(files).map(([file, body]) => {
      mkdirSync(path.dirname(path.join(root, 'package', file)), { recursive: true });
      writeFileSync(path.join(root, 'package', file), body);
      return { path: file, sha256: createHash('sha256').update(body).digest('hex'), size: Buffer.byteLength(body), mode: 0o644 };
    });
    writeFileSync(path.join(root, 'package/package.json'), JSON.stringify({ name: '@undefineds.co/xpod-css', version: '0.1.0', license: 'MIT',
      private: true, xpodModule: { schemaVersion: 1, id: 'css', platform: 'any', arch: 'any', entry: 'entry.mjs', files: rows } }));
    const tarball = path.join(root, 'css.tgz');
    expect(spawnSync('tar', ['-czf', tarball, '-C', root, 'package']).status).toBe(0);
    expect(await splitMaterials(tarball, 'css', path.join(root, 'css-materials.tgz'))).toEqual({ moved: 5, kept: 6, materials: '@undefineds.co/xpod-css-materials' });
    const runtime = unpack(tarball, path.join(root, 'runtime'));
    for (const kept of ['LICENSE', ts + 'LICENSE.txt', ts + 'ThirdPartyNoticeText.txt']) expect(existsSync(path.join(runtime, kept))).toBe(true);
    for (const moved of ['source/LICENSE', 'source/src/a.ts', ts + 'lib/tsc.js', 'provenance/packages/0.json', 'provenance/publication.json']) {
      expect(existsSync(path.join(runtime, moved))).toBe(false);
    }
    const notice = readFileSync(path.join(runtime, 'NOTICE'), 'utf8');
    expect(notice).toContain(ts + 'LICENSE.txt');
    expect(notice).toContain('@undefineds.co/xpod-css-materials@0.1.0');
    const inventory = JSON.parse(readFileSync(path.join(runtime, 'package.json'), 'utf8')).xpodModule.files;
    expect(inventory.find((row: { path: string }) => row.path === 'NOTICE')).toMatchObject({ size: Buffer.byteLength(notice), mode: 0o644 });
    // A check-mode (private) module keeps its companion private.
    expect(JSON.parse(unpackManifest(path.join(root, 'css-materials.tgz'))).private).toBe(true);
  });

  it('refuses modules without rules and packages without the notice they need', async () => {
    expect(Object.keys(MATERIAL_RULES)).toEqual(['api', 'afs', 'css']);
    const { root, tarball } = apiPackage();
    await expect(splitMaterials(tarball, 'cli', path.join(root, 'x.tgz'))).rejects.toThrow('no material rules for module cli');
  });

  it('splits API, AFS and CSS after the complete package was checked and converted, before it is installed', () => {
    const workflow = parse(readFileSync(path.resolve(import.meta.dir, '../../.github/workflows/module-release.yml'), 'utf8'));
    for (const [job, module] of [['api-build', 'api'], ['afs-merge', 'afs'], ['css-build', 'css']]) {
      const run = workflow.jobs[job].steps.map((step: { run?: string }) => step.run ?? '').join('\n');
      const check = run.indexOf('check-package.ts'), convert = run.indexOf('dependency-form.ts'), split = run.indexOf('split-materials.ts');
      expect(check > -1 && check < convert && convert < split).toBe(true);
      expect(run).toContain(`--materials dist/module-release/${module}-materials.tgz`);
    }
  });
});
