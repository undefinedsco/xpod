import { afterAll, describe, expect, it } from 'bun:test';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { packPayload } from '../../scripts/module-release/payload-pack';
import { ModuleStore } from '../../packages/xpod-cli/src/module-store';
import { MODULE_API_VERSION } from '../../packages/xpod-cli/src/module-catalog';

const base = path.resolve('.test-data/module-release-payload-pack');
mkdirSync(base, { recursive: true });
afterAll(() => rmSync(base, { recursive: true, force: true }));

const sha256 = (bytes: string | Buffer) => createHash('sha256').update(bytes).digest('hex');
const NAME = '@undefineds.co/xpod-afs-darwin-arm64';

/** A module tarball in the form the producers emit and the package check reads. */
function product(options: { undeclared?: boolean } = {}): { dir: string; tarball: string } {
  const dir = mkdtempSync(path.join(base, 'case-'));
  const files: Record<string, string> = { 'dist/entry.mjs': 'process.exit(Number(process.argv[2] ?? 0));\n' };
  for (let index = 0; index < 40; index++) files[`node_modules/dep-${index}/index.js`] = `module.exports = ${index};\n`;
  for (const [name, body] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(dir, 'package', name)), { recursive: true });
    writeFileSync(path.join(dir, 'package', name), body); chmodSync(path.join(dir, 'package', name), 0o644);
  }
  if (options.undeclared) writeFileSync(path.join(dir, 'package', 'dist/undeclared.txt'), 'unbound');
  const xpodModule = { schemaVersion: 1, id: 'afs', cliApiVersion: MODULE_API_VERSION, platform: 'darwin', arch: 'arm64', entry: 'dist/entry.mjs',
    files: Object.entries(files).map(([name, body]) => ({ path: name, sha256: sha256(body), size: Buffer.byteLength(body), mode: 0o644 })) };
  writeFileSync(path.join(dir, 'package', 'package.json'), JSON.stringify({ name: NAME, version: '0.1.0', xpodModule }));
  const tarball = path.join(dir, 'product.tgz');
  expect(spawnSync('tar', ['-czf', tarball, '-C', dir, 'package']).status).toBe(0);
  return { dir, tarball };
}

function members(tarball: string): string[] {
  return spawnSync('tar', ['-tzf', tarball], { encoding: 'utf8' }).stdout.trim().split('\n');
}

describe('module payload packing', () => {
  it('publishes two members that the CLI restores to the checked layout and runs', async () => {
    const { dir, tarball } = product();
    const output = path.join(dir, 'npm.tgz');
    const packed = await packPayload(tarball, output);
    expect(packed.files).toBe(41);
    expect(packed.payloadBytes > 0).toBe(true);
    expect(members(output)).toEqual(['package/package.json', 'package/payload.tar']);
    const bytes = readFileSync(output);
    const integrity = `sha512-${createHash('sha512').update(bytes).digest('base64')}`;
    const store = new ModuleStore({ root: path.join(dir, 'store'), platform: 'darwin', arch: 'arm64',
      fetch: (async (input: string | URL | Request) => String(input).endsWith('.tgz') ? new Response(bytes)
        : Response.json({ name: NAME, version: '0.1.0', dist: { integrity, tarball: 'https://registry.npmjs.org/afs.tgz' } })) as typeof fetch });
    expect(await store.run('afs', ['3'])).toBe(3);
    const installed = path.join(store.root, 'afs/darwin-arm64/0.1.0/package');
    expect(readFileSync(path.join(installed, 'node_modules/dep-39/index.js'), 'utf8')).toBe('module.exports = 39;\n');
    expect(spawnSync('ls', [installed], { encoding: 'utf8' }).stdout.trim().split('\n')).toEqual(['dist', 'node_modules', 'package.json']);
  });

  it('produces the same bytes for the same input', async () => {
    const { dir, tarball } = product();
    await packPayload(tarball, path.join(dir, 'a.tgz'));
    await packPayload(tarball, path.join(dir, 'b.tgz'));
    expect(sha256(readFileSync(path.join(dir, 'a.tgz')))).toBe(sha256(readFileSync(path.join(dir, 'b.tgz'))));
  });

  it('refuses a package whose files differ from its inventory', async () => {
    const { dir, tarball } = product({ undeclared: true });
    await expect(packPayload(tarball, path.join(dir, 'npm.tgz'))).rejects.toThrow('differ from the xpodModule inventory');
  });

  it('refuses to wrap a package twice', async () => {
    const { dir, tarball } = product();
    const once = path.join(dir, 'once.tgz');
    await packPayload(tarball, once);
    await expect(packPayload(once, path.join(dir, 'twice.tgz'))).rejects.toThrow('already carries a payload');
  });
});
