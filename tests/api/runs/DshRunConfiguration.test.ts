import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DSH_MODEL_CREDENTIAL, prepareDshRun } from '../../../src/api/runs/DshRunConfiguration';

const access = { baseUrl: 'http://127.0.0.1:41001/v1', token: 'fake-run-token-one', model: 'deepseek-fake' };

describe('DSH Run configuration', () => {
  let home: string;

  beforeEach(async () => {
    home = await mkdtemp(path.join(os.tmpdir(), 'xpod-dsh-run-'));
  });

  afterEach(async () => {
    await rm(home, { recursive: true, force: true });
  });

  async function homeFiles(): Promise<Array<{ file: string; content: string }>> {
    const entries = await readdir(home, { recursive: true, withFileTypes: true });
    return Promise.all(entries.filter(entry => entry.isFile()).map(async (entry) => {
      const file = path.join(entry.parentPath, entry.name);
      return { file, content: await readFile(file, 'utf8') };
    }));
  }

  async function patchConfig(id: string): Promise<Record<string, any>> {
    const patch = JSON.parse(await readFile(path.join(home, '.dsh', 'cordis.patch.yml'), 'utf8')) as Array<{ id: string; config: object }>;
    const matches = patch.filter(entry => entry.id === id);
    expect(matches).toHaveLength(1);
    return matches[0]!.config;
  }

  const files = [ '.credentials.yaml', 'cordis.patch.yml' ];

  it.skipIf(process.platform === 'win32')('keeps the directory and files private', async () => {
    await prepareDshRun(home, access);
    expect((await stat(path.join(home, '.dsh'))).mode & 0o777).toBe(0o700);
    for (const file of files) expect((await stat(path.join(home, '.dsh', file))).mode & 0o777).toBe(0o600);
  });

  it.skipIf(process.platform === 'win32').each(files)('replaces a link left at %s without writing through it', async (file) => {
    const outside = path.join(home, 'outside');
    await writeFile(outside, 'untouched');
    await mkdir(path.join(home, '.dsh'), { mode: 0o700 });
    await symlink(outside, path.join(home, '.dsh', file));
    await prepareDshRun(home, access);
    expect(await readFile(outside, 'utf8')).toBe('untouched');
    expect((await lstat(path.join(home, '.dsh', file))).isFile()).toBe(true);
  });

  it.skipIf(process.platform === 'win32')('refuses a directory an earlier Run opened up or replaced with a link', async () => {
    const directory = path.join(home, '.dsh');
    await mkdir(directory);
    await chmod(directory, 0o755);
    await expect(prepareDshRun(home, access)).rejects.toThrow('was replaced');

    await rm(directory, { recursive: true });
    const outside = path.join(home, 'outside');
    await mkdir(outside, { mode: 0o700 });
    await symlink(outside, directory);
    await expect(prepareDshRun(home, access)).rejects.toThrow('was replaced');
    expect(await homeFiles()).toEqual([]);
  });

  it('hands over the token only through the DSH credential file', async () => {
    expect(await prepareDshRun(home, access)).toEqual({ DSH_HOME: path.join(home, '.dsh') });
    const credentials = JSON.parse(await readFile(path.join(home, '.dsh', '.credentials.yaml'), 'utf8'));
    expect(credentials).toEqual({ version: 1, refs: { [DSH_MODEL_CREDENTIAL]: access.token } });
    const holders = (await homeFiles()).filter(({ content }) => content.includes(access.token));
    expect(holders.map(({ file }) => file)).toEqual([ path.join(home, '.dsh', '.credentials.yaml') ]);
  });

  it('configures the relay as the only provider', async () => {
    await prepareDshRun(home, access);
    const { providers } = await patchConfig('llm-pi-ai');
    expect(Object.keys(providers)).toEqual([ 'xpod' ]);
    expect(providers.xpod).toMatchObject({ baseURL: access.baseUrl, apiKeyEnv: DSH_MODEL_CREDENTIAL });
    expect(providers.xpod.models.map((model: { id: string }) => model.id)).toEqual([ access.model ]);
    for (const id of [ 'agent-default-model', 'acp' ]) {
      expect(await patchConfig(id)).toEqual({ provider: 'xpod', model: access.model });
    }
  });

  it('offers only a read-only preset that asks for approval', async () => {
    await prepareDshRun(home, access);
    expect(await patchConfig('permission')).toEqual({
      presets: { 'read-only': { sandbox: 'read-only', approval: 'ask' } },
      defaultPreset: 'read-only',
    });
  });

  it('replaces the previous Run address and model', async () => {
    await prepareDshRun(home, access);
    const next = { baseUrl: 'http://127.0.0.1:41002/v1', token: 'fake-run-token-two', model: 'other-fake' };
    await prepareDshRun(home, next);
    const written = await homeFiles();
    expect(written.map(({ file }) => path.basename(file)).sort()).toEqual(files);
    const content = written.map(file => file.content).join('');
    for (const current of Object.values(next)) expect(content).toContain(current);
    for (const stale of Object.values(access)) expect(content).not.toContain(stale);
  });
});
