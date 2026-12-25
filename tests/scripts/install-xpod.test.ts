import { afterAll, describe, expect, it } from 'vitest';
import { createServer, type Server } from 'node:http';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

const REPO_ROOT = path.resolve(__dirname, '../..');
const TEST_ROOT = path.join(REPO_ROOT, '.test-data/install-xpod');
const INSTALLER = path.join(REPO_ROOT, 'scripts/install-xpod.sh');
const BUILDER = path.join(REPO_ROOT, 'packages/xpod-cli/scripts/build-standalone-binary.ts');

function runAsync(
  command: string,
  args: readonly string[],
  options: { cwd?: string; env?: NodeJS.ProcessEnv },
): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: options.env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', chunk => { stdout += String(chunk); });
    child.stderr.on('data', chunk => { stderr += String(chunk); });
    child.on('error', reject);
    child.on('close', status => resolve({ status, stdout, stderr }));
  });
}

async function startFixtureServer(dir: string, overrideChecksums?: string): Promise<{ server: Server; url: string }> {
  const server = createServer(async (req, res) => {
    const cleanPath = (req.url ?? '/').split('?')[0].replace(/^\/+/u, '');
    if (cleanPath.includes('..') || cleanPath.includes('/')) {
      res.writeHead(400);
      res.end('invalid path');
      return;
    }
    if (cleanPath === 'SHA256SUMS.txt' && overrideChecksums !== undefined) {
      res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
      res.end(overrideChecksums);
      return;
    }
    const target = path.join(dir, cleanPath);
    if (!existsSync(target)) {
      res.writeHead(404);
      res.end('not found');
      return;
    }
    const data = await readFile(target);
    res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': String(data.length) });
    res.end(data);
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Failed to bind fixture server');
  return { server, url: `http://127.0.0.1:${address.port}` };
}

afterAll(async () => {
  await rm(TEST_ROOT, { recursive: true, force: true });
});

describe('install-xpod.sh standalone CLI installer', () => {
  it('builds host standalone binary without server payload, verifies SHA-256, runs with zero Node/Bun on PATH, and rejects tampered checksums', async () => {
    await mkdir(TEST_ROOT, { recursive: true });
    const runDir = await mkdtemp(path.join(TEST_ROOT, 'case-'));
    const distDir = path.join(runDir, 'dist');
    const installDir = path.join(runDir, 'bin');
    const tamperedDir = path.join(runDir, 'bin-tampered');
    const fakeHome = path.join(runDir, 'home');
    await mkdir(fakeHome, { recursive: true });

    const build = await runAsync('bun', [BUILDER, '--target=host', `--outdir=${distDir}`], {
      cwd: REPO_ROOT,
      env: process.env,
    });
    expect(build.status, build.stderr || build.stdout).toBe(0);
    expect(build.stdout).toContain('no CSS/API/AFS payload');
    expect(existsSync(path.join(distDir, 'SHA256SUMS.txt'))).toBe(true);
    expect(existsSync(path.join(distDir, 'manifest.json'))).toBe(true);

    const { server, url } = await startFixtureServer(distDir);
    try {
      const install = await runAsync('/bin/sh', [INSTALLER], {
        cwd: runDir,
        env: {
          PATH: '/usr/bin:/bin',
          HOME: fakeHome,
          TMPDIR: runDir,
          XPOD_INSTALL_BASE_URL: url,
          XPOD_INSTALL_DIR: installDir,
        },
      });
      expect(install.status, install.stderr || install.stdout).toBe(0);
      expect(install.stdout).toContain('Verified SHA-256');
      expect(install.stdout).toContain('Installed xpod');

      const xpodBin = path.join(installDir, 'xpod');
      expect(existsSync(xpodBin)).toBe(true);

      // Run installed standalone binary with ZERO bun/node on PATH.
      const minimalEnv = { PATH: '/usr/bin:/bin', HOME: fakeHome };
      const version = await runAsync(xpodBin, ['--version'], { env: minimalEnv });
      expect(version.status, version.stderr).toBe(0);
      expect(version.stdout.trim()).toMatch(/^\d+\.\d+\.\d+/);

      const superagentHelp = await runAsync(xpodBin, ['superagent', '--help'], { env: minimalEnv });
      expect(superagentHelp.status, superagentHelp.stderr).toBe(0);
      expect(superagentHelp.stdout).toContain('handoff');
      expect(superagentHelp.stdout).toContain('ask');

      const modules = await runAsync(xpodBin, ['module', 'list'], { env: minimalEnv });
      expect(modules.status, modules.stderr).toBe(0);
      const parsed = JSON.parse(modules.stdout) as { ok: boolean; data: Array<{ id: string }> };
      expect(parsed.ok).toBe(true);
      expect(parsed.data.map(entry => entry.id)).toContain('css');
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()));
    }

    // Negative test: tampered SHA256SUMS.txt must fail closed without installing anything.
    const hostAsset = `xpod-${process.platform}-${process.arch}`;
    const tampered = await startFixtureServer(distDir, `${'0'.repeat(64)}  ${hostAsset}\n`);
    try {
      const failed = await runAsync('/bin/sh', [INSTALLER], {
        cwd: runDir,
        env: {
          PATH: '/usr/bin:/bin',
          HOME: fakeHome,
          TMPDIR: runDir,
          XPOD_INSTALL_BASE_URL: tampered.url,
          XPOD_INSTALL_DIR: tamperedDir,
        },
      });
      expect(failed.status).not.toBe(0);
      expect(failed.stderr).toContain('SHA-256 mismatch');
      expect(existsSync(path.join(tamperedDir, 'xpod'))).toBe(false);
    } finally {
      await new Promise<void>(resolve => tampered.server.close(() => resolve()));
    }
  }, 60_000);
  it('fails clearly when the default release does not exist and never falls back to another version', async () => {
    await mkdir(TEST_ROOT, { recursive: true });
    const runDir = await mkdtemp(path.join(TEST_ROOT, 'missing-'));
    const stubDir = path.join(runDir, 'stub');
    const installDir = path.join(runDir, 'bin');
    const fakeHome = path.join(runDir, 'home');
    const requestLog = path.join(runDir, 'requests.log');
    await mkdir(stubDir, { recursive: true });
    await mkdir(fakeHome, { recursive: true });
    // curl stand-in: records every requested URL and fails like `curl -f` on HTTP 404.
    await writeFile(path.join(stubDir, 'curl'), `#!/bin/sh\nfor a in "$@"; do case "$a" in http*) echo "$a" >> "${requestLog}";; esac; done\nexit 22\n`);
    await chmod(path.join(stubDir, 'curl'), 0o755);

    const failed = await runAsync('/bin/sh', [INSTALLER], {
      cwd: runDir,
      env: { PATH: `${stubDir}:/usr/bin:/bin`, HOME: fakeHome, TMPDIR: runDir, XPOD_INSTALL_DIR: installDir },
    });
    expect(failed.status).not.toBe(0);
    expect(failed.stderr).toContain('xpod install error');
    expect(failed.stderr).toContain('no other version is tried');
    expect(existsSync(path.join(installDir, 'xpod'))).toBe(false);

    const requested = (await readFile(requestLog, 'utf8')).trim().split('\n');
    const tags = new Set(requested.map(url => url.match(/\/releases\/download\/([^/]+)\//u)?.[1]));
    expect(tags.size).toBe(1);
    const [tag] = [...tags];
    expect(tag).toMatch(/^xpod-cli-\d+\.\d+\.\d+/u);
    expect(failed.stderr).toContain(String(tag));
  }, 30_000);

  it('supports --dry-run and validates XPOD_EXPECTED_SHA256 format without writing to disk', async () => {
    const sha = 'b'.repeat(64);
    const result = await runAsync('/bin/sh', [INSTALLER, '--dry-run'], {
      env: {
        ...process.env,
        XPOD_INSTALL_DIR: '/tmp/xpod-dry-run-bin',
        XPOD_EXPECTED_SHA256: sha,
      },
    });
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('dry-run: os=');
    expect(result.stdout).toContain('dry-run: install_path=/tmp/xpod-dry-run-bin/xpod');
    expect(result.stdout).toContain(`dry-run: expected_sha256=${sha}`);

    const badSha = await runAsync('/bin/sh', [INSTALLER, '--dry-run'], {
      env: { ...process.env, XPOD_EXPECTED_SHA256: 'BAD' },
    });
    expect(badSha.status).not.toBe(0);
    expect(badSha.stderr).toContain('XPOD_EXPECTED_SHA256');
  });
});
