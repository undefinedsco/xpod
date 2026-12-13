import { build } from 'esbuild';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { expect, it } from 'vitest';

it('binds the legacy host SDK when the shared client has no hoisted SDK peer', async () => {
  const base = path.resolve('.test-data/legacy-sdk-layout');
  await mkdir(base, { recursive: true });
  const root = await mkdtemp(path.join(base, 'owned-'));
  try {
    const modules = path.join(root, 'node_modules');
    const client = path.join(modules, '@undefineds.co/xpod-client');
    await mkdir(client, { recursive: true });
    await cp(path.resolve('packages/xpod-client/dist'), path.join(client, 'dist'), { recursive: true });
    await writeFile(path.join(client, 'package.json'), await readFile(path.resolve('packages/xpod-client/package.json')));
    const cli = path.join(modules, '@undefineds.co/xpod-cli');
    await mkdir(cli, { recursive: true });
    await cp(path.resolve('packages/xpod-cli/dist'), path.join(cli, 'dist'), { recursive: true });
    await writeFile(path.join(cli, 'package.json'), await readFile(path.resolve('packages/xpod-cli/package.json')));
    const host = path.join(modules, '@undefineds.co/xpod');
    const sdk = path.join(host, 'node_modules/@inrupt/solid-client-authn-node');
    await mkdir(sdk, { recursive: true });
    await writeFile(path.join(sdk, 'package.json'), JSON.stringify({ name: '@inrupt/solid-client-authn-node', main: 'index.cjs' }));
    // Minimal SDK protocol double; no network or user credentials are involved.
    await writeFile(path.join(sdk, 'index.cjs'), `exports.Session = class Session {
      info = { isLoggedIn: false };
      async login(options) { this.options = options; this.info.isLoggedIn = true; }
    };`);
    const entry = path.join(root, 'entry.ts');
    await writeFile(entry, `
      import ${JSON.stringify(path.resolve('src/cli/lib/configure-client-sdk.ts'))};
      import { Session, authenticate } from ${JSON.stringify(path.resolve('src/cli/lib/solid-auth.ts'))};
      import { getAuth } from ${JSON.stringify(path.resolve('src/cli/lib/auth-helper.ts'))};
      import { authCommand } from ${JSON.stringify(path.resolve('src/cli/commands/auth.ts'))};
      import { promptText } from ${JSON.stringify(path.resolve('src/cli/lib/prompt.ts'))};
      import { cliLauncher } from ${JSON.stringify(path.resolve('src/cli/lib/launcher.ts'))};
      import { ok } from ${JSON.stringify(path.resolve('src/cli/lib/output.ts'))};
      import { acquireModuleLibrary } from ${JSON.stringify(path.resolve('src/runtime/capability-library.ts'))};
      import * as hostApi from '@undefineds.co/xpod-cli/host';
      (async () => {
        if ('Session' in hostApi) throw new Error('SDK-free host API exported a Session value');
        if ([getAuth, promptText, cliLauncher, ok, acquireModuleLibrary].some(value => typeof value !== 'function') || !authCommand.command) {
          throw new Error('Programmatic host adapters did not load');
        }
        const auth = await authenticate('fixture-client', 'fixture-secret', 'https://issuer.example/');
        if (!(auth.session instanceof Session)) throw new Error('SDK class identity diverged');
        if (auth.session.options.clientId !== 'fixture-client') throw new Error('SDK loader was not used');
        console.log('legacy-host-sdk-ok');
      })().catch(error => { console.error(error); process.exitCode = 1; });
    `);
    // Keep this test's required .test-data location without inheriting the
    // repository's ambient node_modules when Node searches ancestor folders.
    const guard = path.join(root, 'isolate.cjs');
    await writeFile(guard, `
      const Module = require('node:module');
      const path = require('node:path');
      const resolve = Module._resolveFilename;
      Module._resolveFilename = function(request, ...args) {
        const filename = resolve.call(this, request, ...args);
        if (!Module.isBuiltin(filename) && path.relative(${JSON.stringify(root)}, filename).startsWith('..')) {
          const error = new Error('Cannot find module outside fixture');
          error.code = 'MODULE_NOT_FOUND';
          throw error;
        }
        return filename;
      };
    `);
    // Prove this fixture cannot accidentally pass through the optional peer loader.
    const peer = spawnSync(process.execPath, ['--require', guard, '-e', `require(${JSON.stringify(path.join(client, 'dist/peer.cjs'))}).loadPeerSdk()`],
      { cwd: root, encoding: 'utf8', env: { PATH: process.env.PATH }, timeout: 10_000 });
    expect(peer.status).not.toBe(0);
    expect(peer.stderr).toContain('Cannot find module');
    for (const [format, extension] of [['cjs', 'cjs'], ['esm', 'mjs']] as const) {
      const output = path.join(host, `entry.${extension}`);
      await build({ entryPoints: [entry], outfile: output, bundle: true, platform: 'node', format,
        external: ['@undefineds.co/xpod-client', '@undefineds.co/xpod-cli/host', '@inrupt/solid-client-authn-node'] });
      const result = spawnSync(process.execPath, ['--require', guard, output],
        { cwd: root, encoding: 'utf8', env: { PATH: process.env.PATH }, timeout: 10_000 });
      expect(result.stderr, format).toBe('');
      expect(result.status, format).toBe(0);
      expect(result.stdout, format).toContain('legacy-host-sdk-ok');
    }
  } finally { await rm(root, { recursive: true, force: true }); }
});
