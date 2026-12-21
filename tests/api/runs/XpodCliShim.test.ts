import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { bundledXpodCli, ensureXpodCliShim, xpodCliShimReadonlyPaths } from '../../../src/api/runs/XpodCliShim';
import { PACKAGE_ROOT } from '../../../src/runtime/package-root';

const hostModule = path.join(PACKAGE_ROOT, 'src', 'api', 'container', 'common.ts');

describe.skipIf(process.platform === 'win32')('xpod CLI shim', () => {
  let temporary: string;

  beforeEach(() => {
    temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'xpod-cli-shim-test-'));
    // os.tmpdir() follows TMPDIR, so the real shim directory is never touched.
    vi.stubEnv('TMPDIR', temporary);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    fs.rmSync(temporary, { recursive: true, force: true });
  });

  it('writes an executable command that others cannot change', () => {
    const shim = ensureXpodCliShim(hostModule)!;
    expect(path.dirname(shim.binDir)).toBe(temporary);
    expect(shim.shimPath).toBe(path.join(shim.binDir, 'xpod'));
    const mode = fs.statSync(shim.shimPath).mode;
    expect(mode & 0o111).toBe(0o111);
    expect(mode & 0o022).toBe(0);
    expect(fs.statSync(shim.binDir).mode & 0o022).toBe(0);
    expect(fs.readdirSync(shim.binDir)).toEqual([ 'xpod' ]);
    expect(fs.readFileSync(shim.shimPath, 'utf8')).toContain(`'${shim.cliEntry}' "$@"`);
  });

  it('reuses the command on the second call and repairs a changed one', () => {
    const first = ensureXpodCliShim(hostModule)!;
    const { ino } = fs.statSync(first.shimPath);
    const script = fs.readFileSync(first.shimPath, 'utf8');
    expect(ensureXpodCliShim(hostModule)).toEqual(first);
    expect(fs.statSync(first.shimPath).ino).toBe(ino);

    fs.writeFileSync(first.shimPath, '#!/bin/sh\nexit 1\n');
    ensureXpodCliShim(hostModule);
    expect(fs.readFileSync(first.shimPath, 'utf8')).toBe(script);
  });

  it('exposes the command directory and the CLI tree', () => {
    const shim = ensureXpodCliShim(hostModule)!;
    const cliRoot = path.join(PACKAGE_ROOT, path.relative(PACKAGE_ROOT, shim.cliEntry!).split(path.sep)[0]!);
    expect([ 'src', 'dist' ]).toContain(path.basename(cliRoot));
    const paths = xpodCliShimReadonlyPaths(shim);
    expect(paths).toEqual(expect.arrayContaining([ shim.binDir, cliRoot ]));
    expect(paths).not.toContain(PACKAGE_ROOT);
  });

  it('never exposes the checkout to a native executor', () => {
    vi.stubEnv('XPOD_BUN_SINGLE_RUNTIME', '1');
    const cli = bundledXpodCli()!;
    expect(path.dirname(cli.binDir)).toBe(temporary);
    const expected = /^\/(?:usr|bin|sbin|lib|lib64)\//u.test(process.execPath) ? [ cli.binDir ] : [ cli.binDir, process.execPath ];
    expect(cli.readOnlyPaths).toEqual(expected);
    expect(cli.readOnlyPaths.filter(entry => entry.startsWith(PACKAGE_ROOT))).toEqual([]);
  });

  it('refuses a directory that others can write to', () => {
    const { binDir } = ensureXpodCliShim(hostModule)!;
    fs.rmSync(path.join(binDir, 'xpod'));
    fs.chmodSync(binDir, 0o775);
    expect(() => ensureXpodCliShim(hostModule)).toThrow('group/world-writable');
    expect(fs.readdirSync(binDir)).toEqual([]);
  });

  it('refuses a cached command once its directory becomes writable', () => {
    const { binDir } = ensureXpodCliShim(hostModule)!;
    fs.chmodSync(binDir, 0o777);
    expect(() => ensureXpodCliShim(hostModule)).toThrow('Refusing to use group/world-writable xpod CLI shim directory');
  });
});
