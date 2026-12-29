import { expect, test } from 'bun:test';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { runCli } from '../src/core';
import { probeLocalRunnerHarnesses, readRunnerStatus } from '../src/commands/runner';
import type { ModuleStore } from '../src/module-store';

async function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const parent = path.resolve('.test-data/cli-runner');
  await mkdir(parent, { recursive: true });
  const dir = await mkdtemp(path.join(parent, 'case-'));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function captureOutput<T>(fn: () => Promise<T>): Promise<{ result: T; stdout: string }> {
  const chunks: string[] = [];
  const originalWrite = process.stdout.write.bind(process.stdout);
  const originalLog = console.log;
  process.stdout.write = ((chunk: string | Uint8Array) => {
    chunks.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
    return true;
  }) as typeof process.stdout.write;
  console.log = (...args: unknown[]) => {
    chunks.push(args.map(String).join(' ') + '\n');
  };
  try {
    const result = await fn();
    return { result, stdout: chunks.join('') };
  } finally {
    process.stdout.write = originalWrite;
    console.log = originalLog;
  }
}

function fakeStore(calls: Array<{ id: string; args: string[] }>, exitCode = 0): ModuleStore {
  return {
    run: async (id: string, args: string[]) => {
      calls.push({ id, args });
      return exitCode;
    },
    current: async () => undefined,
    install: async () => { throw new Error('unexpected install'); },
    remove: async () => undefined,
  } as unknown as ModuleStore;
}

test('xpod runner --help and xpod runner start --help work without installing any modules', async () => {
  // CLI help exits the process. Run the real entry point in a child so Bun can finish the suite.
  const help = (args: string[]) => {
    const core = fileURLToPath(new URL('../src/core.ts', import.meta.url));
    const child = spawnSync(process.execPath, ['-e', `
      import { runCli } from ${JSON.stringify(core)};
      const store = new Proxy({}, { get(_, key) { throw new Error('Unexpected module access: ' + String(key)); } });
      await runCli(${JSON.stringify(args)}, store);
    `], { encoding: 'utf8', timeout: 10_000 });
    expect(child.status, child.error?.message ?? child.stderr).toBe(0);
    return child;
  };

  const rootHelp = help(['runner', '--help']);
  expect(rootHelp.stdout).toContain('runner start');
  expect(rootHelp.stdout).toContain('runner status');

  const startHelp = help(['runner', 'start', '--help']);
  expect(startHelp.stdout).toContain('--cloud');
  expect(startHelp.stdout).toContain('--data');
  expect(startHelp.stdout).toContain('--device-id');
  expect(startHelp.stdout).toContain('--foreground');
  expect(startHelp.stdout).toContain('--json');
});

test('xpod runner status --json detects local ACP CLIs and reports status without css module or xpod start', async () => {
  await withTempDir(async dir => {
    const binDir = path.join(dir, 'bin');
    const dataDir = path.join(dir, 'runner-data');
    await mkdir(binDir, { recursive: true });
    await mkdir(dataDir, { recursive: true });
    await writeFile(path.join(dataDir, '.device-id'), 'device-cli-test-1\n');
    await writeFile(path.join(dataDir, 'runner.json'), JSON.stringify({
      active: true,
      pid: process.pid,
      deviceId: 'device-cli-test-1',
      cloudUrl: 'https://id.undefineds.cn',
      pairingActive: true,
      startedAt: '2026-12-25T00:00:00.000Z',
      updatedAt: '2026-12-25T00:01:00.000Z',
    }));

    for (const cli of ['agy', 'codex', 'dsh']) {
      const target = path.join(binDir, cli);
      await writeFile(target, '#!/bin/sh\nexit 0\n');
      await chmod(target, 0o755);
    }

    const previousPath = process.env.PATH;
    process.env.PATH = binDir;
    try {
      const calls: Array<{ id: string; args: string[] }> = [];
      const { stdout } = await captureOutput(() => runCli(['runner', 'status', '--data', dataDir, '--json'], fakeStore(calls)));
      expect(calls).toEqual([]);
      const envelope = JSON.parse(stdout);
      expect(envelope.ok).toBe(true);
      expect(envelope.code).toBe('runner_status');
      const parsed = envelope.data;
      expect(parsed.mode).toBe('runner');
      expect(parsed.active).toBe(true);
      expect(parsed.pid).toBe(process.pid);
      expect(parsed.deviceId).toBe('device-cli-test-1');
      expect(parsed.dataDir).toBe(path.resolve(dataDir));
      expect(parsed.cloudUrl).toBe('https://id.undefineds.cn');
      expect(parsed.cssRequired).toBe(false);
      expect(parsed.cssStarted).toBe(false);
      expect(parsed.localPodStorage).toBe(false);
      expect(parsed.pairingActive).toBe(true);

      const harnesses = new Map<string, { detected: boolean; executable?: string }>(
        parsed.harnesses.map((h: { id: string; detected: boolean; executable?: string }) => [h.id, h]),
      );
      expect(harnesses.get('pi')?.detected).toBe(true);
      expect(harnesses.get('agy')?.detected).toBe(true);
      expect(harnesses.get('codex')?.detected).toBe(true);
      expect(harnesses.get('dsh')?.detected).toBe(true);
      expect(harnesses.get('claude')?.detected).toBe(false);
      expect(harnesses.get('codebuddy')?.detected).toBe(false);
    } finally {
      process.env.PATH = previousPath;
    }

    // Also verifies readRunnerStatus on a directory that has never run xpod start.
    const untouched = readRunnerStatus(path.join(dir, 'never-initialized'), { pathEnv: '' });
    expect(untouched.active).toBe(false);
    expect(untouched.cssRequired).toBe(false);
    expect(untouched.cssStarted).toBe(false);
    expect(untouched.deviceId).toBeNull();
    expect(probeLocalRunnerHarnesses('')).toHaveLength(6);
  });
});

test('xpod runner start requests ONLY the api module and NEVER css or afs', async () => {
  await withTempDir(async dir => {
    const calls: Array<{ id: string; args: string[] }> = [];
    const store = fakeStore(calls);
    const dataDir = path.join(dir, 'runner-state');

    await runCli([
      'runner', 'start',
      '--cloud', 'https://id.undefineds.cn',
      '--data', dataDir,
      '--device-id', 'my-mac-mini',
      '--port', '0',
      '--foreground',
      '--json',
    ], store);

    expect(calls).toHaveLength(1);
    expect(calls[0].id).toBe('api');
    expect(calls.some(call => call.id === 'css')).toBe(false);
    expect(calls.some(call => call.id === 'afs')).toBe(false);
    expect(calls[0].args).toEqual([
      'headless-runner',
      '--cloud', 'https://id.undefineds.cn',
      '--data', path.resolve(dataDir),
      '--device-id', 'my-mac-mini',
      '--port', '0',
      '--foreground',
      '--json',
    ]);

    calls.length = 0;
    await runCli([
      'runner', 'start',
      '--cloud', 'https://id.undefineds.cn',
      '--data', dataDir,
      '--no-sync-sessions',
    ], store);
    expect(calls).toHaveLength(1);
    expect(calls[0].args).toContain('--no-sync-sessions');
  });
});
