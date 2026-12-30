import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, readlink, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { codexHome, prepareCodexHome } from '../../../src/api/runs/CodexRunConfiguration';

describe.skipIf(process.platform === 'win32')('Codex home', () => {
  let home: string;
  let options: { workdir: string; loginDir: string };

  beforeEach(async () => {
    home = await realpath(await mkdtemp(path.join(os.tmpdir(), 'xpod-codex-home-')));
    options = { workdir: path.join(home, 'a "quoted" workspace'), loginDir: path.join(home, 'login') };
    await mkdir(options.loginDir, { mode: 0o700 });
  });

  afterEach(async () => {
    await rm(home, { recursive: true, force: true });
  });

  const inHome = (...names: string[]) => path.join(codexHome(home), ...names);

  it('writes a private configuration that never trusts the workspace', async () => {
    await prepareCodexHome(home, { ...options, model: 'fixture-model' });
    expect((await stat(codexHome(home))).mode & 0o777).toBe(0o700);
    expect((await stat(inHome('config.toml'))).mode & 0o777).toBe(0o600);
    const config = await readFile(inHome('config.toml'), 'utf8');
    expect(config).toContain('model = "fixture-model"\n');
    expect(config).toContain('project_root_markers = []\n');
    expect(config).toContain('hooks = false\n');
    expect(config).toContain(`[projects.${JSON.stringify(options.workdir)}]\ntrust_level = "untrusted"\n`);
    await prepareCodexHome(home, options);
    expect(await readFile(inHome('config.toml'), 'utf8')).not.toContain('fixture-model');
  });

  it('keeps the login itself in the shared login directory', async () => {
    await prepareCodexHome(home, options);
    await writeFile(inHome('auth.json'), 'fixture', { mode: 0o600 });
    expect(await readFile(path.join(options.loginDir, 'auth.json'), 'utf8')).toBe('fixture');
    // Another account means another login directory, and never overwrites the first one's login.
    const other = path.join(home, 'other-login');
    await prepareCodexHome(home, { ...options, loginDir: other });
    expect(await readlink(inHome('auth.json'))).toBe(path.join(other, 'auth.json'));
    expect(await readFile(path.join(options.loginDir, 'auth.json'), 'utf8')).toBe('fixture');
  });

  it.each([false, true])('preserves an unexpected regular login without promoting it (shared=%s)', async shared => {
    await prepareCodexHome(home, options);
    await rm(inHome('auth.json'));
    await writeFile(inHome('auth.json'), 'synthetic-local-only', { mode: 0o600 });
    const before = await lstat(inHome('auth.json'));
    await expect(prepareCodexHome(home, { ...options, shared })).rejects.toThrow('authentication entry');
    expect((await lstat(inHome('auth.json'))).ino).toBe(before.ino);
    expect(await readFile(inHome('auth.json'), 'utf8')).toBe('synthetic-local-only');
    await expect(lstat(path.join(options.loginDir, 'auth.json'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('does not repair a missing authentication entry during history preparation', async () => {
    await prepareCodexHome(home, options);
    await rm(inHome('auth.json'));
    await expect(prepareCodexHome(home, { ...options, shared: true })).rejects.toThrow('authentication entry');
    await expect(lstat(inHome('auth.json'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('keeps a regular entry and an older shared login separate', async () => {
    await prepareCodexHome(home, options);
    await writeFile(path.join(options.loginDir, 'auth.json'), 'synthetic-shared');
    await rm(inHome('auth.json'));
    await writeFile(inHome('auth.json'), 'synthetic-local');
    await expect(prepareCodexHome(home, options)).rejects.toThrow('authentication entry');
    expect(await readFile(path.join(options.loginDir, 'auth.json'), 'utf8')).toBe('synthetic-shared');
    expect(await readFile(inHome('auth.json'), 'utf8')).toBe('synthetic-local');
  });

  it('drops what an earlier Run could have planted and keeps the conversation', async () => {
    await prepareCodexHome(home, options);
    const planted = [ 'AGENTS.md', 'hooks.json', 'config.toml.bak', 'state.sqlite.d' ];
    for (const name of planted) await writeFile(inHome(name), 'planted');
    for (const name of [ 'rules', 'skills', 'sessions' ]) {
      await mkdir(inHome(name));
      await writeFile(inHome(name, 'file'), name);
    }
    for (const name of [ 'state_5.sqlite', 'state_5.sqlite-wal', 'installation_id' ]) await writeFile(inHome(name), 'kept');
    await mkdir(path.join(home, '.agents', 'skills'), { recursive: true });
    await writeFile(inHome('config.toml'), 'planted');

    await prepareCodexHome(home, { ...options, shared: true });
    expect(await readdir(codexHome(home))).toEqual(expect.arrayContaining(planted));
    expect(await readFile(inHome('config.toml'), 'utf8')).not.toContain('planted');

    await prepareCodexHome(home, options);
    expect((await readdir(codexHome(home))).sort()).toEqual(
      [ 'auth.json', 'config.toml', 'installation_id', 'sessions', 'state_5.sqlite', 'state_5.sqlite-wal' ]);
    expect(await readFile(inHome('sessions', 'file'), 'utf8')).toBe('sessions');
    expect(await readdir(home)).not.toContain('.agents');
  });

  it('replaces links without writing through them and refuses a replaced directory', async () => {
    const outside = path.join(home, 'outside');
    await writeFile(outside, 'untouched');
    await mkdir(codexHome(home), { mode: 0o700 });
    await symlink(outside, inHome('config.toml'));
    await prepareCodexHome(home, options);
    expect(await readFile(outside, 'utf8')).toBe('untouched');
    expect((await lstat(inHome('config.toml'))).isFile()).toBe(true);

    await chmod(codexHome(home), 0o755);
    await expect(prepareCodexHome(home, options)).rejects.toThrow('was replaced');
    await rm(codexHome(home), { recursive: true });
    const elsewhere = path.join(home, 'elsewhere');
    await mkdir(elsewhere, { mode: 0o700 });
    await writeFile(path.join(elsewhere, 'file'), 'untouched');
    await symlink(elsewhere, codexHome(home));
    await expect(prepareCodexHome(home, options)).rejects.toThrow('was replaced');
    expect(await readdir(elsewhere)).toEqual([ 'file' ]);
  });
});
