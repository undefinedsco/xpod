import { afterAll, describe, expect, it } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { t as listTar } from 'tar';
import { RELEASE_REPOSITORY_URL, stampRepository } from '../../scripts/module-release/stamp-repository';

const base = path.resolve('.test-data/module-release-stamp');
mkdirSync(base, { recursive: true });
afterAll(() => rmSync(base, { recursive: true, force: true }));

function pack(manifest: object): string {
  const dir = mkdtempSync(path.join(base, 'pkg-'));
  mkdirSync(path.join(dir, 'package', 'bin'), { recursive: true });
  writeFileSync(path.join(dir, 'package', 'package.json'), JSON.stringify(manifest));
  writeFileSync(path.join(dir, 'package', 'bin', 'tool'), '#!/bin/sh\necho ok\n');
  chmodSync(path.join(dir, 'package', 'bin', 'tool'), 0o755);
  const tarball = path.join(dir, 'in.tgz');
  expect(spawnSync('tar', ['-czf', tarball, '-C', dir, 'package/package.json', 'package/bin/tool']).status).toBe(0);
  return tarball;
}

const read = (tarball: string, member: string) => spawnSync('tar', ['-xzOf', tarball, member], { encoding: 'utf8' }).stdout;

describe('module release repository stamp', () => {
  it('preserves archived file permissions under a private umask', async () => {
    const input = pack({ name: '@undefineds.co/xpod-api-linux-x64', version: '1.0.0', private: true });
    const output = path.join(path.dirname(input), 'stamped.tgz');
    const script = path.resolve(import.meta.dir, '../../scripts/module-release/stamp-repository.ts');
    const result = spawnSync('sh', ['-c', 'umask 077; exec "$@"', 'sh', process.execPath, script,
      input, output, '--directory', 'packages/xpod-api'], { encoding: 'utf8' });
    expect(result.status).toBe(0);
    const executableMode = async (file: string) => {
      let mode: number | undefined;
      await listTar({ file, onReadEntry: entry => {
        if (entry.path === 'package/bin/tool') mode = entry.mode;
      } });
      return mode;
    };
    expect(await executableMode(input)).toBe(0o755);
    expect(await executableMode(output)).toBe(0o755);
  });

  it('adds the repository to the packed manifest and keeps every other member', async () => {
    const input = pack({ name: '@undefineds.co/xpod-cli', version: '1.0.0' });
    const output = path.join(path.dirname(input), 'out.tgz');
    await stampRepository(input, output, 'packages/xpod-cli');
    expect(JSON.parse(read(output, 'package/package.json')).repository).toEqual({ type: 'git', url: RELEASE_REPOSITORY_URL, directory: 'packages/xpod-cli' });
    expect(read(output, 'package/bin/tool')).toBe('#!/bin/sh\necho ok\n');
    expect(spawnSync('tar', ['-tzf', output], { encoding: 'utf8' }).stdout.trim().split('\n')).toEqual(['package/package.json', 'package/bin/tool']);
  });

  it('drops devDependencies so a sibling version bump does not change the published bytes', async () => {
    const input = pack({ name: '@undefineds.co/xpod-client', version: '1.0.0', peerDependencies: { a: '^1' }, devDependencies: { '@undefineds.co/xpod-cli': '0.1.0-preview.5' } });
    const output = path.join(path.dirname(input), 'out.tgz');
    await stampRepository(input, output, 'packages/xpod-client');
    const manifest = JSON.parse(read(output, 'package/package.json'));
    expect(manifest.devDependencies).toBeUndefined();
    expect(manifest.peerDependencies).toEqual({ a: '^1' });
  });

  it('gives the same bytes for the same package however late it is re-packed', async () => {
    const input = pack({ name: '@undefineds.co/xpod-client', version: '1.0.0' });
    const first = path.join(path.dirname(input), 'first.tgz');
    const second = path.join(path.dirname(input), 'second.tgz');
    await stampRepository(input, first, 'packages/xpod-client');
    // Extraction stamps the current time; a later run must still produce identical bytes.
    await new Promise(resolve => setTimeout(resolve, 1100));
    await stampRepository(input, second, 'packages/xpod-client');
    expect(readFileSync(second).equals(readFileSync(first))).toBe(true);
  });

  it('refuses a package that already names another repository', async () => {
    const input = pack({ name: '@undefineds.co/xpod-cli', version: '1.0.0', repository: 'https://github.com/someone/fork' });
    await expect(stampRepository(input, path.join(path.dirname(input), 'out.tgz'), 'packages/xpod-cli')).rejects.toThrow('already names a different repository');
  });

  it('keeps API archives private and refuses promotion even with a different repository directory', async () => {
    const input = pack({ name: '@undefineds.co/xpod-api-linux-x64', version: '1.0.0', private: true });
    const kept = path.join(path.dirname(input), 'kept.tgz');
    const output = path.join(path.dirname(input), 'publishable.tgz');
    await stampRepository(input, kept, 'packages/xpod-api');
    expect(JSON.parse(read(kept, 'package/package.json')).private).toBe(true);
    for (const directory of ['packages/xpod-api', 'packages/xpod-cli']) {
      await expect(stampRepository(input, output, directory, { publishable: true })).rejects
        .toThrow('API publication requires verified release materials');
      expect(existsSync(output)).toBe(false);
    }
  });

  it('preserves the CLI and client publication option', async () => {
    for (const role of ['cli', 'client']) {
      const input = pack({ name: `@undefineds.co/xpod-${role}`, version: '1.0.0', private: true });
      const output = path.join(path.dirname(input), 'publishable.tgz');
      await stampRepository(input, output, `packages/xpod-${role}`, { publishable: true });
      expect(JSON.parse(read(output, 'package/package.json')).private).toBe(false);
      expect(read(output, 'package/bin/tool')).toBe('#!/bin/sh\necho ok\n');
    }
  });
});
