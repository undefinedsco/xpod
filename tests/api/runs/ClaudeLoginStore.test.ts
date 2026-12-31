import { lstat, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { claudeLoginStore, prepareClaudeLoginStore } from '../../../src/api/runs/ClaudeLoginStore';

let root: string;
let loginDir: string;

beforeEach(async () => {
  await mkdir('.test-data', { recursive: true });
  root = await mkdtemp(path.resolve('.test-data', 'claude-login-'));
  loginDir = path.join(root, 'login');
  await mkdir(loginDir, { mode: 0o700 });
});
afterEach(() => rm(root, { recursive: true, force: true }));

describe('the Claude login store', () => {
  it('keeps the lock Claude creates next to it inside the only directory the sandbox lets it write', () => {
    const lock = `${claudeLoginStore(loginDir)}.lock`;
    expect(path.dirname(lock)).toBe(loginDir);
  });

  it('moves in a login written before the store existed, once', async () => {
    await writeFile(path.join(loginDir, '.credentials.json'), 'earlier', { mode: 0o600 });
    await Promise.all([ prepareClaudeLoginStore(loginDir), prepareClaudeLoginStore(loginDir) ]);
    const file = path.join(claudeLoginStore(loginDir), '.credentials.json');
    expect(await readFile(file, 'utf8')).toBe('earlier');
    expect((await lstat(claudeLoginStore(loginDir))).mode & 0o777).toBe(0o700);
    expect(await readdir(loginDir)).toEqual([ 'claude' ]);
  });

  it('never replaces the current login with an earlier one', async () => {
    await prepareClaudeLoginStore(loginDir);
    const file = path.join(claudeLoginStore(loginDir), '.credentials.json');
    await writeFile(file, 'current', { mode: 0o600 });
    await writeFile(path.join(loginDir, '.credentials.json'), 'earlier', { mode: 0o600 });
    await prepareClaudeLoginStore(loginDir);
    expect(await readFile(file, 'utf8')).toBe('current');
  });

  it('refuses a link left where the store belongs', async () => {
    await mkdir(path.join(root, 'elsewhere'));
    await symlink(path.join(root, 'elsewhere'), claudeLoginStore(loginDir));
    await expect(prepareClaudeLoginStore(loginDir)).rejects.toThrow('was replaced');
  });
});
