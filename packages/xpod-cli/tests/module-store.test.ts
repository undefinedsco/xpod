import { afterEach, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { chmod, link, lstat, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { c as packTar, x as extractTar, Header } from 'tar';
import { gzipSync } from 'node:zlib';
import { ModuleStore, moduleRegistry, type AdmittedModule, type ModuleManifest } from '../src/module-store';
import { acquireModuleLibrary, acquireModuleLibraryFirstUse } from '../src/module-library';
import { MODULE_CATALOG, modulePackageName, moduleTarget } from '../src/module-catalog';
import { withModuleOwnedLock } from '../src/module-owned-lock';

const roots: string[] = [];
// Explicit fixtures follow the real host target the offline default store resolves.
const hostTarget = moduleTarget(process.platform, process.arch)!;
const hostDir = `${hostTarget.platform}-${hostTarget.arch}`;
const hostPackageName = (id: string) => modulePackageName(id, hostTarget.platform, hostTarget.arch)!;
// A supported target that is genuinely NOT this host, for incompatibility cases.
const foreignPlatform = hostTarget.platform === 'linux' ? 'darwin' : 'linux';
const coreSource = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../src');
afterEach(async () => { await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true }))); });
async function fixture(options: { version?: string; api?: number; link?: boolean; drift?: boolean; wrongPlatform?: boolean; source?: string;
  id?: 'afs' | 'api' | 'css' | 'claude-acp' | 'claude-acp'; platform?: string; arch?: string; manifestPlatform?: string; dependencies?: boolean;
  inventoryCase?: 'many' | 'late-tamper' | 'duplicate' | 'extra'; archiveMtime?: Date; blockedParent?: boolean; beforeArchive?: (storeRoot: string) => Promise<void> } = {}) {
  const base = path.resolve('.test-data/cli-modules'); await mkdir(base, { recursive: true });
  const root = await mkdtemp(path.join(base, 'case-')); roots.push(root);
  const packageRoot = path.join(root, 'input/package'); await mkdir(path.join(packageRoot, 'dist'), { recursive: true });
  const source = options.source ?? 'process.exit(Number(process.argv[2] ?? 0));\n'; const version = options.version ?? '0.1.0';
  const id = options.id ?? 'afs';
  const platform = options.platform ?? hostTarget.platform; const arch = options.arch ?? hostTarget.arch;
  const packageName = modulePackageName(id, platform, arch)!;
  const manifest: ModuleManifest = { schemaVersion: 1, id, cliApiVersion: options.api ?? 1,
    platform: options.manifestPlatform ?? (options.wrongPlatform ? foreignPlatform : platform), arch: options.manifestPlatform ?? arch, entry: 'dist/entry.mjs',
    files: [{ path: 'dist/entry.mjs', sha256: createHash('sha256').update(options.drift ? 'different' : source).digest('hex'), size: Buffer.byteLength(source), mode: 0o644 }] };
  await writeFile(path.join(packageRoot, 'dist/entry.mjs'), source); await chmod(path.join(packageRoot, 'dist/entry.mjs'), 0o644);
  if (options.inventoryCase) {
    for (let index = 0; index < 12; index++) {
      const relative = `dist/file-${index}.txt`; const contents = `inventory-${index}`;
      await writeFile(path.join(packageRoot, relative), contents);
      await chmod(path.join(packageRoot, relative), 0o644);
      manifest.files.push({ path: relative, sha256: createHash('sha256').update(contents).digest('hex'), size: Buffer.byteLength(contents), mode: 0o644 });
    }
    if (options.inventoryCase === 'late-tamper') await writeFile(path.join(packageRoot, 'dist/file-11.txt'), 'inventory-XX');
    if (options.inventoryCase === 'duplicate') manifest.files.push({ ...manifest.files[12] });
    if (options.inventoryCase === 'extra') await writeFile(path.join(packageRoot, 'dist/undeclared.txt'), 'unbound');
  }
  const dependencies = options.dependencies ? await withLocalDependency(packageRoot, manifest, packageName, version) : undefined;
  await writeFile(path.join(packageRoot, 'package.json'), JSON.stringify({ name: packageName, version, ...(dependencies ? { dependencies } : {}),
    xpodModule: manifest, scripts: { postinstall: 'exit 99' } }));
  if (options.link) await symlink('/etc/passwd', path.join(packageRoot, 'escape'));
  const tarball = path.join(root, 'module.tgz'); await packTar({ gzip: true, file: tarball, cwd: path.dirname(packageRoot), mtime: options.archiveMtime }, ['package']);
  if (options.blockedParent) {
    const chunks: Buffer[] = [];
    for (const [name, body] of [['package/package.json', await readFile(path.join(packageRoot, 'package.json'))],
      ['package/dist', Buffer.from('parent is a file')], ['package/dist/entry.mjs', Buffer.from(source)]] as const) {
      const header = new Header({ path: name, type: 'File', mode: 0o644, size: body.length }); header.encode();
      chunks.push(header.block!, body, Buffer.alloc((512 - body.length % 512) % 512));
    }
    chunks.push(Buffer.alloc(1024)); await writeFile(tarball, gzipSync(Buffer.concat(chunks)));
  }
  const bytes = await readFile(tarball); const integrity = `sha512-${createHash('sha512').update(bytes).digest('base64')}`;
  let downloads = 0; let corrupt = false; let denied = false; let requests = 0;
  const request = (async (input: string | URL | Request) => {
    requests++;
    if (denied) return new Response('', { status: 404 });
    if (String(input).endsWith('.tgz')) { await options.beforeArchive?.(path.join(root, 'store')); downloads++; return new Response(corrupt ? Buffer.from('changed') : bytes); }
    return Response.json({ name: packageName, version, dist: { integrity, tarball: `https://registry.npmjs.org/${id}.tgz` } });
  }) as typeof fetch;
  const store = new ModuleStore({ root: path.join(root, 'store'), platform, arch, fetch: request });
  return { root, store, tarball, integrity, request,
    get downloads() { return downloads; }, get requests() { return requests; },
    corrupt: () => { corrupt = true; }, deny: () => { denied = true; } };
}

test('installs universal CSS without replacing the platform CSS selection of an older CLI', async () => {
  const f = await fixture({ id: 'css', manifestPlatform: 'any' });
  const legacyRoot = path.join(f.root, 'store', 'css', hostDir);
  await mkdir(legacyRoot, { recursive: true, mode: 0o700 });
  const legacyPointer = path.join(legacyRoot, 'current.json');
  const legacySelection = JSON.stringify({ id: 'css', package: `${hostPackageName('css')}-${hostDir}`, version: '0.1.0' });
  await writeFile(legacyPointer, legacySelection);
  expect(await f.store.current('css')).toBeUndefined();
  expect(await f.store.install('css')).toMatchObject({ package: hostPackageName('css'), version: '0.1.0' });
  expect(await f.store.current('css')).toMatchObject({ package: hostPackageName('css') });
  expect(await readFile(legacyPointer, 'utf8')).toBe(legacySelection);
});

/**
 * Declare one dependency shipped inside the package (no registry needed) and the
 * lockfile bun writes for it, the way module-release publishes install-time dependencies.
 */
async function withLocalDependency(packageRoot: string, manifest: ModuleManifest, name: string, version: string) {
  const files: Record<string, string> = {
    'vendor/local-dep/package.json': JSON.stringify({ name: 'local-dep', version: '1.0.0', main: 'index.js', bin: { 'local-dep': 'index.js' } }),
    'vendor/local-dep/index.js': 'module.exports = 41;\n',
  };
  for (const [relative, contents] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(packageRoot, relative)), { recursive: true });
    await writeFile(path.join(packageRoot, relative), contents); await chmod(path.join(packageRoot, relative), 0o644);
    manifest.files.push({ path: relative, sha256: createHash('sha256').update(contents).digest('hex'), size: Buffer.byteLength(contents), mode: 0o644 });
  }
  const dependencies = { 'local-dep': 'file:./vendor/local-dep' };
  await writeFile(path.join(packageRoot, 'package.json'), JSON.stringify({ name, version, dependencies }));
  expect(spawnSync('bun', ['install', '--lockfile-only', '--ignore-scripts'], { cwd: packageRoot, encoding: 'utf8' }).status).toBe(0);
  const lock = await readFile(path.join(packageRoot, 'bun.lock')); await chmod(path.join(packageRoot, 'bun.lock'), 0o644);
  manifest.files.push({ path: 'bun.lock', sha256: createHash('sha256').update(lock).digest('hex'), size: lock.length, mode: 0o644 });
  manifest.install = { lockfile: 'bun.lock' };
  return dependencies;
}

for (const runtime of ['bun', 'node']) test(`${runtime}: extraction failure closes writes before staging cleanup and preserves the original error`, async () => {
  const f = await fixture({ blockedParent: true });
  const script = path.join(f.root, 'probe.ts'); const payload = path.join(f.root, 'probe.mjs');
  await writeFile(script, `
import {createRequire} from 'node:module';globalThis.require=createRequire(import.meta.url);
const {readFile,readdir}=await import('node:fs/promises');
const {ModuleStore}=await import(${JSON.stringify(path.join(coreSource, 'module-store.ts'))});
const bytes=await readFile(${JSON.stringify(f.tarball)});
const store=new ModuleStore({root:${JSON.stringify(path.join(f.root, 'probe-store'))},platform:${JSON.stringify(hostTarget.platform)},arch:${JSON.stringify(hostTarget.arch)},fetch:async input=>String(input).endsWith('.tgz')?new Response(bytes):Response.json({name:${JSON.stringify(hostPackageName('afs'))},version:'0.1.0',dist:{integrity:${JSON.stringify(f.integrity)},tarball:'https://registry.npmjs.org/afs.tgz'}})});
let code;try {await store.install('afs');}catch(error){code=error.code;}
const directory=store.root+'/afs/${hostDir}';const immediate=await readdir(directory);
await new Promise(resolve=>setTimeout(resolve,300));
console.log(JSON.stringify({code,immediate,later:await readdir(directory),current:await store.current('afs')??null}));
`);
  const built = spawnSync('bun', ['build', '--target=node', '--format=esm', '--outfile', payload, script], { encoding: 'utf8' });
  expect(built.status).toBe(0);
  const result = spawnSync(runtime, [payload], { encoding: 'utf8' });
  expect(result.status).toBe(0); expect(result.signal).toBeNull();
  expect(JSON.parse(result.stdout)).toEqual({ code: 'ENOTDIR', immediate: [], later: [], current: null });
});

test('a staging cleanup failure preserves the primary installation error', async () => {
  if (process.getuid?.() === 0) return; // A privileged user bypasses the deterministic filesystem permission fault.
  let protectedDirectory = '';
  const f = await fixture({ drift: true, beforeArchive: async storeRoot => {
    const parent = path.join(storeRoot, 'afs', hostDir);
    const stage = (await readdir(parent)).find(name => name.startsWith('.install-'))!;
    protectedDirectory = path.join(parent, stage, 'protected');
    await mkdir(protectedDirectory); await writeFile(path.join(protectedDirectory, 'file'), 'cleanup denied');
    await chmod(protectedDirectory, 0o500);
  } });
  try {
    const failure = await f.store.install('afs').then(() => undefined, error => error);
    expect(failure instanceof AggregateError).toBe(true);
    expect(failure.errors[0].code).toBe('module_file_changed');
    expect(['EACCES', 'EPERM', 'ENOTEMPTY']).toContain(failure.errors[1].code);
    expect(failure.message).toContain('Installed module contents changed');
    expect(await f.store.current('afs')).toBeUndefined();
  } finally { if (protectedDirectory) await chmod(protectedDirectory, 0o700); }
});

test('first use installs once, pins the version, relays exit status and never executes postinstall', async () => {
  const f = await fixture(); expect(await f.store.current('afs')).toBeUndefined();
  expect(await f.store.run('afs', ['7'])).toBe(7); expect(f.downloads).toBe(1);
  expect(await f.store.run('agent-fs', ['0'])).toBe(0); expect(f.downloads).toBe(1);
  expect((await f.store.current('afs'))?.version).toBe('0.1.0');
  expect((await readdir(path.join(f.store.root, 'afs', hostDir))).some(name => name.startsWith('.install-'))).toBe(false);
});
const dependencySource = "import value from 'local-dep';\nprocess.exit(value + Number(process.argv[2] ?? 0));\n";
test('declared dependencies install from the shipped lockfile without scripts and run', async () => {
  const f = await fixture({ dependencies: true, source: dependencySource });
  expect(await f.store.run('afs', ['1'])).toBe(42);
  const row = (await f.store.current('afs'))!;
  expect(/^[a-f0-9]{64}$/.test(row.dependencyInventorySha256 ?? "")).toBe(true);
  const installed = path.join(f.store.root, 'afs', hostDir, row.version);
  expect(JSON.parse(await readFile(path.join(installed, '.xpod-dependencies.json'), 'utf8')).files.map((file: { path: string }) => file.path))
    .toContain('node_modules/local-dep/index.js');
});
test('the npm registry setting chooses where modules come from, and only that origin serves the archive', async () => {
  expect(moduleRegistry({})).toBe('https://registry.npmjs.org');
  expect(moduleRegistry({ NPM_CONFIG_REGISTRY: 'https://registry.npmmirror.com/' })).toBe('https://registry.npmmirror.com');
  expect(moduleRegistry({ npm_config_registry: 'http://127.0.0.1:4873/' })).toBe('http://127.0.0.1:4873');
  for (const value of ['http://registry.example.com', 'https://user:secret@registry.example.com', 'not a url', 'https://registry.example.com/?x=1']) {
    expect(() => moduleRegistry({ NPM_CONFIG_REGISTRY: value })).toThrow();
  }
  const f = await fixture();
  const bytes = await readFile(f.tarball);
  const requested: string[] = [];
  const serve = (tarball: string) => (async (input: string | URL | Request) => {
    const url = String(input); requested.push(url);
    if (url.endsWith('.tgz')) return new Response(bytes);
    return Response.json({ name: modulePackageName('afs', hostTarget.platform, hostTarget.arch), version: '0.1.0', dist: { integrity: f.integrity, tarball } });
  }) as typeof fetch;
  const registry = 'http://127.0.0.1:4873';
  const local = new ModuleStore({ root: path.join(f.root, 'local-store'), platform: hostTarget.platform, arch: hostTarget.arch, registry,
    fetch: serve(`${registry}/afs/-/afs-0.1.0.tgz`) });
  expect((await local.install('afs')).version).toBe('0.1.0');
  expect(requested.every(url => url.startsWith(registry + '/'))).toBe(true);
  const elsewhere = new ModuleStore({ root: path.join(f.root, 'elsewhere-store'), platform: hostTarget.platform, arch: hostTarget.arch, registry,
    fetch: serve('https://registry.npmjs.org/afs.tgz') });
  expect((await elsewhere.install('afs').then(() => undefined, error => error))?.code).toBe('module_origin_invalid');
});
test('a changed installed dependency is refused at the next start', async () => {
  const f = await fixture({ dependencies: true, source: dependencySource });
  const row = await f.store.install('afs');
  await writeFile(path.join(f.store.root, 'afs', hostDir, row.version, 'package/node_modules/local-dep/index.js'), 'module.exports = 0;\n');
  expect((await f.store.current('afs').then(() => undefined, error => error))?.code).toBe('module_dependencies_changed');
});
test('only the installer\'s recorded bin links are accepted among dependencies', async () => {
  const f = await fixture({ dependencies: true, source: dependencySource });
  const row = await f.store.install('afs');
  const packageDirectory = path.join(f.store.root, 'afs', hostDir, row.version, 'package');
  expect((await lstat(path.join(packageDirectory, 'node_modules/.bin/local-dep'))).isSymbolicLink()).toBe(true);
  await symlink('../dist/entry.mjs', path.join(packageDirectory, 'node_modules/sneaky'));
  expect((await f.store.current('afs').then(() => undefined, error => error))?.code).toBe('module_link_rejected');
});
test('only a cross-platform module may declare the any platform', async () => {
  const shared = await fixture({ id: 'api', manifestPlatform: 'any' });
  expect((await shared.store.install('api')).package).toBe('@undefineds.co/xpod-api');
  const hostOnly = await fixture({ id: 'claude-acp', manifestPlatform: 'any' });
  expect((await hostOnly.store.install('claude-acp').then(() => undefined, error => error))?.code).toBe('module_contract_invalid');
});
test('archive integrity failure leaves no selection or partial install', async () => {
  const f = await fixture(); f.corrupt();
  expect(await f.store.install('afs').then(() => null, cause => cause.code)).toBe('module_integrity_failed');
  expect(await f.store.current('afs')).toBeUndefined();
  expect(await readdir(path.join(f.store.root, 'afs', hostDir))).toEqual([]);
});
test('admitted entry remains locked until the consuming lifecycle completes', async () => {
  const f = await fixture();
  await f.store.withAdmittedModules(['agent-fs'], async modules => {
    expect(modules[0].installed.id).toBe('afs');
    expect(await readFile(modules[0].entry, 'utf8')).toContain('process.exit');
    expect(path.dirname(path.dirname(modules[0].entry))).toBe(modules[0].cwd);
    expect(await f.store.remove('afs').then(() => null, cause => cause.code)).toBe('module_busy');
  });
  await f.store.remove('afs');
  expect(await f.store.current('afs')).toBeUndefined();
});
test('admission rejects duplicate aliases before installation and checks installed bytes', async () => {
  const f = await fixture();
  await expect(f.store.withAdmittedModules(['afs', 'agent-fs'], async () => {})).rejects.toThrow();
  expect(f.downloads).toBe(0);
  await f.store.install('afs');
  await writeFile(path.join(f.store.root, `afs/${hostDir}/0.1.0/package/dist/entry.mjs`), 'changed');
  let consumed = false;
  await expect(f.store.withAdmittedModules(['afs'], async () => { consumed = true; })).rejects.toThrow();
  expect(consumed).toBe(false);
});
test('incompatible API/platform and missing or changed file inventories cannot activate', async () => {
  for (const options of [{ api: 2 }, { wrongPlatform: true }, { drift: true }]) {
    const f = await fixture(options); await expect(f.store.install('afs')).rejects.toThrow();
    expect(await f.store.current('afs')).toBeUndefined();
  }
});
test('links cannot escape extraction even when the tarball SRI is valid', async () => {
  const f = await fixture({ link: true }); expect(await f.store.install('afs').then(() => null, cause => cause.code)).toBe('module_archive_invalid');
  expect(await f.store.current('afs')).toBeUndefined();
});
test('installed bytes are checked before executing and no reinstall fallback hides corruption', async () => {
  const f = await fixture(); await f.store.install('afs');
  await writeFile(path.join(f.store.root, `afs/${hostDir}/0.1.0/package/dist/entry.mjs`), 'process.exit(0);');
  expect(await f.store.run('afs', []).then(() => null, cause => cause.code)).toBe('module_file_changed'); expect(f.downloads).toBe(1);
});
test('unavailable updates preserve the successful current version; removal only deletes modules', async () => {
  const f = await fixture(); await f.store.install('afs'); f.deny();
  expect(await f.store.install('afs', '0.2.0').then(() => null, cause => cause.code)).toBe('module_unavailable');
  expect((await f.store.current('afs'))?.version).toBe('0.1.0');
  const data = path.join(f.root, 'user-data'); await writeFile(data, 'pending');
  await f.store.remove('afs'); expect(await f.store.current('afs')).toBeUndefined(); expect(await readFile(data, 'utf8')).toBe('pending');
});
test('unknown modules, version paths, unsupported targets and active locks fail clearly', async () => {
  const f = await fixture(); expect(await f.store.install('../afs').then(() => null, cause => cause.code)).toBe('module_unknown');
  expect(await f.store.install('afs', '../version').then(() => null, cause => cause.code)).toBe('module_version_invalid');
  await mkdir(f.store.root, { recursive: true, mode: 0o700 }); await mkdir(path.join(f.store.root, `afs-${hostDir}.lock`));
  expect(await f.store.install('afs').then(() => null, cause => cause.code)).toBe('module_busy');
  expect(await new ModuleStore({ root: f.store.root, platform: 'win32' }).install('afs').then(() => null, cause => cause.code)).toBe('module_platform_unsupported');
  expect(new Set(MODULE_CATALOG.flatMap(row => [...row.commands])).size).toBe(4);
});

test('a running module admits another run but no install or removal', async () => {
  const f = await fixture({ source: "import { existsSync, writeFileSync } from 'node:fs';\nconst [ ready, release ] = process.argv.slice(2);\nif (ready) { writeFileSync(ready, ''); while (!existsSync(release)) await new Promise(resolve => setTimeout(resolve, 10)); }\n" });
  await f.store.install('afs');
  const ready = path.join(f.root, 'ready'); const release = path.join(f.root, 'release');
  const running = f.store.run('afs', [ready, release]);
  try {
    while (!await lstat(ready).catch(() => undefined)) await new Promise(resolve => setTimeout(resolve, 10));
    expect(await f.store.run('afs', [])).toBe(0);
    expect(await f.store.withAdmittedModules(['afs'], async () => 'started')).toBe('started');
    expect(await f.store.remove('afs').then(() => null, cause => cause.code)).toBe('module_busy');
    expect(await f.store.install('afs').then(() => null, cause => cause.code)).toBe('module_busy');
  } finally { await writeFile(release, ''); await running; }
  expect(await running).toBe(0);
  await f.store.remove('afs');
  expect(await f.store.current('afs')).toBeUndefined();
});
test('signal termination relays the conventional exit status and releases the module lock', async () => {
  const f = await fixture({ source: "process.kill(process.pid, 'SIGTERM');\n" });
  expect(await f.store.run('afs', [])).toBe(143);
  await f.store.remove('afs');
  expect(await f.store.current('afs')).toBeUndefined();
});

test('signal and successful execution clean up forwarding listeners', async () => {
  const counts = ['SIGINT', 'SIGTERM'].map(signal => process.listenerCount(signal));
  for (const source of ["process.kill(process.pid, 'SIGINT');", 'process.exit(19);']) {
    const f = await fixture({ source });
    expect(await f.store.run('afs', [])).toBe(source.includes('SIGINT') ? 130 : 19);
    expect(['SIGINT', 'SIGTERM'].map(signal => process.listenerCount(signal))).toEqual(counts);
    await f.store.remove('afs');
  }
});

test('successful module close preserves an intentionally detached long-lived daemon', async () => {
  const f = await fixture({ source: "import { spawn } from 'node:child_process'; import { writeFile } from 'node:fs/promises'; const daemon = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {detached:true,stdio:'ignore'}); daemon.unref(); await writeFile(process.argv[2], String(daemon.pid));" });
  const filename = path.join(f.root, 'daemon.pid'); let pid: number | undefined;
  try {
    expect(await f.store.run('afs', [filename])).toBe(0); pid = Number(await readFile(filename, 'utf8'));
    expect(() => process.kill(pid!, 0)).not.toThrow();
    await f.store.remove('afs'); expect(() => process.kill(pid!, 0)).not.toThrow();
  } finally { if (pid) { try { process.kill(pid, 'SIGKILL'); } catch {} } }
});

async function waitForFile(filename: string): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    try { await readFile(filename); return; } catch (cause) { if ((cause as NodeJS.ErrnoException).code !== 'ENOENT') throw cause; }
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  throw new Error(`Process did not publish readiness: ${filename}`);
}
function parseReadyPid(value: string): number {
  if (!/^[1-9]\d*$/.test(value) || !Number.isSafeInteger(Number(value))) throw new Error('Invalid readiness PID');
  return Number(value);
}
test('readiness PID rejects incomplete, zero, negative and unsafe identities', () => {
  for (const value of ['', '0', '-1', '1\n', 'NaN', '9007199254740992']) {
    expect(() => parseReadyPid(value)).toThrow('Invalid readiness PID');
  }
  expect(parseReadyPid('123')).toBe(123);
});
function childClosure(child: ChildProcess): Promise<{ code: number | null; signal: string | null }> {
  return new Promise((resolve, reject) => { child.once('error', reject); child.once('close', (code, signal) => resolve({ code, signal })); });
}
function safeErrorCode(cause: unknown): string {
  const code = (cause as NodeJS.ErrnoException | undefined)?.code;
  return typeof code === 'string' && /^[A-Z0-9_]+$/.test(code) ? code : 'UNKNOWN';
}
function linuxProcessIdentity(pid: number) {
  if (process.platform !== 'linux') {
    const result = spawnSync('ps', ['-o', 'lstart=', '-p', String(pid)], { encoding: 'utf8', timeout: 5_000 });
    const birth = result.stdout.trim();
    return result.status === 0 && /^[A-Za-z0-9 :]+$/.test(birth)
      ? { birth } : { errorCode: 'IDENTITY_UNAVAILABLE' };
  }
  try {
    // comm can contain spaces and parentheses; fields after its final ')' start at state.
    const raw = readFileSync(`/proc/${pid}/stat`, 'utf8');
    const fields = raw.slice(raw.lastIndexOf(')') + 2).trim().split(/\s+/);
    if (!/^[A-Za-z]$/.test(fields[0] ?? '') || !/^\d+$/.test(fields[1] ?? '')
      || !/^\d+$/.test(fields[19] ?? '')) return { errorCode: 'INVALID_STAT' };
    return { state: fields[0], ppid: Number(fields[1]), birth: fields[19] };
  } catch (cause) { return { errorCode: safeErrorCode(cause) }; }
}
function independentNodePresence(pid: number) {
  const observer = spawnSync('node', ['-e',
    "try { process.kill(Number(process.argv[1]), 0); process.stdout.write('PRESENT'); } catch (e) { process.stdout.write(typeof e.code === 'string' && /^[A-Z0-9_]+$/.test(e.code) ? e.code : 'UNKNOWN'); }",
    String(pid)], { encoding: 'utf8', timeout: 5_000 });
  return {
    exit: observer.status,
    errorCode: observer.error ? safeErrorCode(observer.error)
      : /^[A-Z0-9_]+$/.test(observer.stdout) ? observer.stdout : 'INVALID_OBSERVER_RESULT',
  };
}
function bundle(entry: string, outfile: string): string {
  const result = spawnSync('bun', ['build', entry, '--target=node', '--outfile', outfile], { encoding: 'utf8' });
  if (result.error || result.status !== 0) throw new Error(`Fixture bundle failed: ${result.error ?? result.stderr}`);
  return outfile;
}

test('SQLite lock rejects unsafe and legacy files and recovers empty creation after a crash', async () => {
  const f = await fixture(); const lock = path.join(f.root, 'operation.lock');
  await writeFile(`${lock}.sqlite`, '', { mode: 0o600 });
  expect(await withModuleOwnedLock(lock, async () => 17)).toBe(17);
  await withModuleOwnedLock(lock, async () => {
    await expect(withModuleOwnedLock(lock, async () => 1)).rejects.toMatchObject({ code: 'module_busy' });
  });
  await chmod(`${lock}.sqlite`, 0o644);
  await expect(withModuleOwnedLock(lock, async () => 1)).rejects.toMatchObject({ code: 'module_lock_invalid' });
  await rm(`${lock}.sqlite`); await symlink(path.join(f.root, 'unrelated'), `${lock}.sqlite`);
  await expect(withModuleOwnedLock(lock, async () => 1)).rejects.toMatchObject({ code: 'module_lock_invalid' });
  await rm(`${lock}.sqlite`); await mkdir(lock);
  await expect(withModuleOwnedLock(lock, async () => 1)).rejects.toMatchObject({ code: 'module_busy' });
});

test('SQLite fixed-inode lock requires a private owned store and rejects linked files', async () => {
  const f = await fixture(); const directory = path.join(f.root, 'lock-store'); await mkdir(directory, { mode: 0o700 });
  const lock = path.join(directory, 'operation.lock');
  await chmod(directory, 0o777);
  await expect(withModuleOwnedLock(lock, async () => 1)).rejects.toMatchObject({ code: 'module_lock_invalid' });
  await chmod(directory, 0o700);
  const alias = path.join(f.root, 'store-alias'); await symlink(directory, alias);
  await expect(withModuleOwnedLock(path.join(alias, 'operation.lock'), async () => 1)).rejects.toMatchObject({ code: 'module_lock_invalid' });
  await writeFile(`${lock}.sqlite`, '', { mode: 0o600 }); await link(`${lock}.sqlite`, path.join(directory, 'other-name'));
  await expect(withModuleOwnedLock(lock, async () => 1)).rejects.toMatchObject({ code: 'module_lock_invalid' });
});

for (const runtime of ['bun', 'node']) {
  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    test(`${runtime}: forwards ${signal}, waits for close, cleans listeners and releases lock`, async () => {
      const f = await fixture({ source: "import { writeFile, rename } from 'node:fs/promises'; const pending=process.argv[2]+'.tmp'; await writeFile(pending, String(process.pid)); await rename(pending,process.argv[2]); setInterval(() => {}, 1000);" });
      await f.store.install('afs');
      const bundled = bundle(path.join(coreSource, 'module-store.ts'), path.join(f.root, 'module-store.mjs'));
      const ready = path.join(f.root, 'child.ready'); const result = path.join(f.root, 'result.json');
      const script = path.join(f.root, 'runner.mjs');
      await writeFile(script, `import { ModuleStore } from ${JSON.stringify(bundled)};
import { writeFile } from 'node:fs/promises';
const before = ['SIGINT','SIGTERM'].map(s => process.listenerCount(s));
const status = await new ModuleStore({root:process.argv[2],platform:${JSON.stringify(hostTarget.platform)},arch:${JSON.stringify(hostTarget.arch)}}).run('afs',[process.argv[3]]);
await writeFile(process.argv[4], JSON.stringify({status,before,after:['SIGINT','SIGTERM'].map(s => process.listenerCount(s))}));
process.exitCode=status;
`);
      const child = spawn(runtime, [script, f.store.root, ready, result], { stdio: 'ignore' }); const closed = childClosure(child);
      let modulePid: number | undefined;
      let readyIdentity: ReturnType<typeof linuxProcessIdentity> | undefined;
      try {
        await waitForFile(ready); modulePid = parseReadyPid(await readFile(ready, 'utf8'));
        readyIdentity = linuxProcessIdentity(modulePid);
        child.kill(signal); expect((await closed).code).toBe(signal === 'SIGINT' ? 130 : 143);
        const closedIdentity = linuxProcessIdentity(modulePid);
        const nodeObserver = independentNodePresence(modulePid);
        const receipt = JSON.parse(await readFile(result, 'utf8')); expect(receipt.after).toEqual(receipt.before);
        let localObserver = 'PRESENT';
        try { process.kill(modulePid, 0); } catch (cause) { localObserver = safeErrorCode(cause); }
        if (localObserver !== 'ESRCH') {
          console.error(JSON.stringify({ diagnostic: 'module_signal_pid_presence', pid: modulePid,
            readyIdentity, closedIdentity, nodeObserver, localObserver }));
        }
        expect(() => process.kill(modulePid!, 0)).toThrow();
        await f.store.remove('afs'); expect(await f.store.current('afs')).toBeUndefined();
      } finally {
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
        if (modulePid && readyIdentity?.birth
          && linuxProcessIdentity(modulePid).birth === readyIdentity.birth) {
          try { process.kill(modulePid, 'SIGKILL'); } catch {}
        }
        await closed;
      }
    }, 30_000);
  }
  test(`${runtime}: SIGKILL recovery and two contenders never steal a live lock`, async () => {
    const f = await fixture();
    const bundled = bundle(path.join(coreSource, 'module-owned-lock.ts'), path.join(f.root, 'module-owned-lock.mjs'));
    const script = path.join(f.root, 'owner.mjs');
    await writeFile(script, `import { withModuleOwnedLock } from ${JSON.stringify(bundled)};
import { writeFile, access } from 'node:fs/promises';
try { await withModuleOwnedLock(process.argv[2], async () => {
  await writeFile(process.argv[3], String(process.pid));
  while (true) { try { await access(process.argv[4]); break; } catch {} await new Promise(r => setTimeout(r, 10)); }
}); } catch (e) { if (e.code === 'module_busy') process.exit(23); throw e; }
`);
    const lock = path.join(f.root, 'contested.lock');
    const children: ChildProcess[] = []; const closures: Promise<{ code: number | null; signal: string | null }>[] = [];
    const start = (name: string, executable = runtime) => {
      const child = spawn(executable, [script, lock, path.join(f.root, `${name}.ready`), path.join(f.root, `${name}.release`)], { stdio: 'ignore' });
      children.push(child); const closed = childClosure(child); closures.push(closed); return { child, closed };
    };
    try {
      const first = start('first'); await waitForFile(path.join(f.root, 'first.ready'));
      const otherRuntime = runtime === 'node' ? 'bun' : 'node';
      expect((await start('busy', otherRuntime).closed).code).toBe(23);
      first.child.kill('SIGKILL'); expect((await first.closed).signal).toBe('SIGKILL');
      const contenders = [start('a'), start('b', otherRuntime)];
      const loser = await Promise.race(contenders.map(async (row, index) => ({ index, result: await row.closed })));
      expect(loser.result.code).toBe(23);
      const winner = loser.index === 0 ? 'b' : 'a'; await waitForFile(path.join(f.root, `${winner}.ready`));
      expect((await start('late').closed).code).toBe(23);
      await writeFile(path.join(f.root, `${winner}.release`), 'release');
      expect((await contenders[1 - loser.index].closed).code).toBe(0);
      expect(await withModuleOwnedLock(lock, async () => 'released')).toBe('released');
      expect((await readdir(f.root)).filter(name => name.startsWith('contested.lock'))).toEqual(['contested.lock.sqlite']);
    } finally { for (const child of children) { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); } await Promise.allSettled(closures); }
  }, 30_000);
}

test('diagnostics: successful phases are ordered, bounded and do not disclose paths', async () => {
  const events: import('../src/module-install-diagnostics').ModuleInstallDiagnostic[] = [];
  let archiveChecks = 0;
  const f = await fixture({ beforeArchive: async () => {
    if (archiveChecks++ > 0) return;
    expect(events.slice(0, 2).map(event => [event.phase, event.state])).toEqual([['lock-acquire', 'started'], ['lock-acquire', 'completed']]);
    expect(events[events.length - 1].phase).toBe('archive-download-hash');
    expect(events[events.length - 1].state).toBe('started');
  } });
  const installed = await f.store.install('afs', '0.1.0', event => events.push(event));
  expect(installed.version).toBe('0.1.0');
  const phases = ['lock-acquire', 'metadata', 'archive-download-hash', 'archive-scan', 'archive-extract', 'manifest-modes',
    'verify-manifest', 'verify-files', 'verify-walk', 'publish', 'cleanup'];
  expect(events.filter(event => event.state === 'started').map(event => event.phase)).toEqual(phases);
  expect(events.map(event => event.state)).toEqual(phases.flatMap(() => ['started', 'completed']));
  expect(events.length).toBe(22);
  for (let index = 0; index < events.length; index++) {
    const event = events[index];
    expect(event.kind).toBe('module-install-phase');
    expect(event.elapsedMs >= (events[index - 1]?.elapsedMs ?? 0)).toBe(true);
    expect(Object.keys(event).sort()).toEqual((event.state === 'started' ? ['kind', 'phase', 'state', 'elapsedMs'] : ['kind', 'phase', 'state', 'elapsedMs', 'durationMs']).sort());
  }
  expect(JSON.stringify(events).includes(f.root)).toBe(false);
  expect(JSON.stringify(events).includes('registry.npmjs.org')).toBe(false);
  const again: typeof events = []; await f.store.install('afs', '0.1.0', event => again.push(event));
  expect(again.filter(event => event.phase === 'verify-manifest' && event.state === 'completed').length).toBe(2);
});
test('diagnostics: observer failures never alter successful install or original failure', async () => {
  const f = await fixture();
  expect((await f.store.install('afs', '0.1.0', () => { throw new Error('observer private data'); })).version).toBe('0.1.0');
  f.corrupt(); const events: import('../src/module-install-diagnostics').ModuleInstallDiagnostic[] = [];
  const failure = await f.store.install('afs', '0.1.0', event => { events.push(event); throw new Error('observer'); }).catch(error => error);
  expect(failure.code).toBe('module_integrity_failed');
  expect(events.filter(event => event.state === 'failed').map(event => event.phase)).toEqual(['archive-download-hash']);
  expect(events.slice(-2).map(event => [event.phase, event.state])).toEqual([['cleanup', 'started'], ['cleanup', 'completed']]);
});
test('diagnostics: lock acquisition completes before metadata work and failures mark only acquisition', async () => {
  const f = await fixture(); await mkdir(f.store.root, { recursive: true, mode: 0o700 });
  await writeFile(path.join(f.store.root, `afs-${hostDir}.lock`), 'legacy busy lock');
  const events: import('../src/module-install-diagnostics').ModuleInstallDiagnostic[] = [];
  const failure = await f.store.install('afs', '0.1.0', event => events.push(event)).catch(error => error);
  expect(failure.code).toBe('module_busy');
  expect(events.map(event => [event.phase, event.state])).toEqual([['lock-acquire', 'started'], ['lock-acquire', 'failed']]);
});


test('bounded inventory verification covers files beyond the first worker batch and retains the exact walk', async () => {
  const valid = await fixture({ inventoryCase: 'many' });
  await valid.store.install('afs');
  expect((await valid.store.current('afs'))?.version).toBe('0.1.0');
  const lastFile = path.join(valid.store.root, `afs/${hostDir}/0.1.0/package/dist/file-11.txt`);
  await chmod(lastFile, 0o755);
  expect(await valid.store.current('afs').then(() => null, cause => cause.code)).toBe('module_file_changed');
  await chmod(lastFile, 0o644);
  await rm(lastFile);
  expect(await valid.store.current('afs').then(() => null, cause => cause.code)).toBe('ENOENT');
  for (const [inventoryCase, code] of [['late-tamper', 'module_file_changed'], ['duplicate', 'module_inventory_invalid'],
    ['extra', 'module_inventory_invalid']] as const) {
    const f = await fixture({ inventoryCase });
    expect(await f.store.install('afs').then(() => null, cause => cause.code)).toBe(code);
    expect(await f.store.current('afs')).toBeUndefined();
    expect(await readdir(path.join(f.store.root, 'afs', hostDir))).toEqual([]);
  }
});


test('installation skips historical archive mtime restoration while retaining content, mode and exact inventory checks', async () => {
  const historical = new Date('2001-01-01T00:00:00Z');
  const f = await fixture({ archiveMtime: historical });
  const control = path.join(f.root, 'mtime-control'); await mkdir(control);
  await extractTar({ file: f.tarball, cwd: control, strict: true, noChmod: false, sync: true });
  const relative = 'package/dist/entry.mjs';
  expect((await lstat(path.join(control, relative))).mtimeMs).toBe(historical.getTime());
  const originalUmask = process.umask(0o077);
  try { await f.store.install('afs'); } finally { process.umask(originalUmask); }
  const installed = path.join(f.store.root, `afs/${hostDir}/0.1.0`);
  const filename = path.join(installed, relative); const stat = await lstat(filename);
  expect(stat.mtimeMs).not.toBe(historical.getTime());
  expect(stat.mode & 0o7777).toBe(0o644);
  expect(await readFile(filename)).toEqual(await readFile(path.join(control, relative)));
  expect((await f.store.current('afs'))?.version).toBe('0.1.0');
  await chmod(filename, 0o755);
  expect(await f.store.current('afs').then(() => null, cause => cause.code)).toBe('module_file_changed');
  await chmod(filename, 0o644);
  const extra = path.join(installed, 'package/undeclared'); await writeFile(extra, 'extra');
  expect(await f.store.current('afs').then(() => null, cause => cause.code)).toBe('module_inventory_invalid');
  await rm(extra);
  const source = await readFile(filename, 'utf8'); await writeFile(filename, source.replace('process.exit', 'process.exiT'));
  expect(await f.store.current('afs').then(() => null, cause => cause.code)).toBe('module_file_changed');
});


/** Seed a read-only module tree exactly as the desktop build stages it. */
async function seedFixture() {
  const base = path.resolve('.test-data/cli-modules'); await mkdir(base, { recursive: true });
  const root = await mkdtemp(path.join(base, 'seed-')); roots.push(root);
  const seed = path.join(root, 'bundle', 'modules'); const store = path.join(root, 'owned', 'modules');
  const version = '0.1.0'; const source = 'process.exit(0);\n';
  const dir = path.join(seed, 'afs', hostDir, version, 'package');
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, 'entry.mjs'), source);
  await chmod(path.join(dir, 'entry.mjs'), 0o644);
  const manifest: ModuleManifest = { schemaVersion: 1, id: 'afs', cliApiVersion: 1, platform: hostTarget.platform, arch: hostTarget.arch,
    entry: 'entry.mjs', files: [{ path: 'entry.mjs', sha256: createHash('sha256').update(source).digest('hex'),
      size: Buffer.byteLength(source), mode: 0o644 }] };
  await writeFile(path.join(dir, 'package.json'), JSON.stringify({ name: hostPackageName('afs'),
    version, xpodModule: manifest }));
  return { root, seed, store, version };
}

test('a packaged store installs only what its seed pins, at that exact version, from the registry', async () => {
  const f = await fixture({ id: 'api' });
  const seed = path.join(f.root, 'bundle', 'modules'); await mkdir(seed, { recursive: true });
  const packaged = (name: string) => new ModuleStore({ root: path.join(f.root, name), seed, offline: true,
    platform: hostTarget.platform, arch: hostTarget.arch, fetch: f.request });
  // Without a pin the packaged store never reaches the registry.
  expect((await packaged('unpinned').withAdmittedModules(['api'], async () => 0).then(() => undefined, error => error))?.code).toBe('module_not_staged');
  expect(f.requests).toBe(0);
  await writeFile(path.join(seed, 'pins.json'), JSON.stringify({ modules: { api: '0.1.0' } }));
  const store = packaged('pinned');
  expect(await store.withAdmittedModules(['api'], async modules => modules[0]!.installed.version)).toBe('0.1.0');
  expect(f.downloads).toBe(1);
  // The pinned version stays installed; a later start does not download again.
  expect(await store.withAdmittedModules(['api'], async modules => modules[0]!.installed.version)).toBe('0.1.0');
  expect(f.downloads).toBe(1);
  // Other modules remain seed-only.
  expect((await store.withAdmittedModules(['afs'], async () => 0).then(() => undefined, error => error))?.code).toBe('module_not_staged');
  await writeFile(path.join(seed, 'pins.json'), JSON.stringify({ modules: { api: 'latest' } }));
  expect((await packaged('invalid').withAdmittedModules(['api'], async () => 0).then(() => undefined, error => error))?.code).toBe('module_seed_invalid');
});

test('an owned store imports a packaged capability from a READ-ONLY seed', async () => {
  const f = await seedFixture();
  // Prove the bundle stays read-only: make the seed tree unwritable.
  const { chmodSync } = await import('node:fs');
  const freeze = (dir: string): void => {
    for (const entry of require('node:fs').readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) freeze(full); else chmodSync(full, 0o444);
    }
  };
  freeze(f.seed);
  try {
    const store = new ModuleStore({ root: f.store, seed: f.seed, offline: true, platform: hostTarget.platform, arch: hostTarget.arch });
    let admitted: readonly unknown[] = [];
    await store.withAdmittedModules(['afs'], async modules => { admitted = modules; });
    expect(admitted.length).toBe(1);
    // The import landed in the OWNED store, not in the bundle.
    expect(await store.current('afs')).toBeDefined();
    expect(store.root).toBe(path.resolve(f.store));
  } finally {
    const relax = (dir: string): void => {
      for (const entry of require('node:fs').readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) relax(full); else chmodSync(full, 0o644);
      }
    };
    relax(f.seed);
  }
});

test('an offline store fails closed when the seed lacks the capability', async () => {
  const f = await seedFixture();
  const empty = path.join(f.root, 'bundle-empty', 'modules'); await mkdir(empty, { recursive: true });
  const store = new ModuleStore({ root: f.store, seed: empty, offline: true, platform: hostTarget.platform, arch: hostTarget.arch });
  const failure = await store.withAdmittedModules(['afs'], async () => {})
    .then(() => undefined, error => error as { message?: string });
  expect(String(failure?.message)).toContain('not staged');
});

test('seed staging preserves every manifest mode exactly, including files that start 0600', async () => {
  const f = await seedFixture();
  // A second manifest file with the other allowed mode proves the staging pass is
  // driven by the manifest, not by a hardcoded 0600/0644.
  const executable = '#!/bin/sh\nexit 0\n';
  const packageDir = path.join(f.seed, 'afs', hostDir, f.version, 'package');
  await writeFile(path.join(packageDir, 'run.sh'), executable);
  await chmod(path.join(packageDir, 'run.sh'), 0o600);
  const manifestPath = path.join(packageDir, 'package.json');
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8')) as { xpodModule: ModuleManifest };
  manifest.xpodModule.files.push({ path: 'run.sh',
    sha256: createHash('sha256').update(executable).digest('hex'),
    size: Buffer.byteLength(executable), mode: 0o755 });
  await writeFile(manifestPath, JSON.stringify(manifest));

  const store = new ModuleStore({ root: f.store, seed: f.seed, offline: true, platform: hostTarget.platform, arch: hostTarget.arch });
  // Use the admitted module's OWN cwd: a seed import is published under the
  // packaged tree, so the location comes from the store, never from a guess.
  const admitted = await store.withAdmittedModules(['afs'], async modules => modules[0]!);
  const installed = admitted.cwd;
  // The FINAL modes are exactly the manifest's, including the file that started
  // life as 0600 in the seed.
  expect((await lstat(path.join(installed, 'entry.mjs'))).mode & 0o777).toBe(0o644);
  expect((await lstat(path.join(installed, 'run.sh'))).mode & 0o777).toBe(0o755);
  // A later admission re-verifies the same published modes.
  await store.withAdmittedModules(['afs'], async () => {});
  expect((await lstat(path.join(installed, 'run.sh'))).mode & 0o777).toBe(0o755);
});

test('a second admission reuses the already imported module', async () => {
  const f = await seedFixture();
  const store = new ModuleStore({ root: f.store, seed: f.seed, offline: true, platform: hostTarget.platform, arch: hostTarget.arch });
  await store.withAdmittedModules(['afs'], async () => {});
  const first = await store.current('afs');
  await store.withAdmittedModules(['afs'], async () => {});
  expect(await store.current('afs')).toEqual(first!);
});

test('store options are per-instance and never read a process-wide snapshot', async () => {
  const f = await seedFixture();
  const previous = process.env.XPOD_MODULES_OFFLINE;
  process.env.XPOD_MODULES_OFFLINE = '1';
  try {
    // An explicit non-offline store must still be able to use its own root even
    // while the environment carries an unrelated flag.
    const store = new ModuleStore({ root: f.store, platform: hostTarget.platform, arch: hostTarget.arch });
    expect(store.root).toBe(path.resolve(f.store));
  } finally {
    if (previous === undefined) delete process.env.XPOD_MODULES_OFFLINE;
    else process.env.XPOD_MODULES_OFFLINE = previous;
  }
});


/** Write one seed version directory with a real xpodModule manifest. */
async function writeSeedVersion(seed: string, version: string, source: string, id: 'afs' | 'api' | 'claude-acp' = 'afs'): Promise<void> {
  const dir = path.join(seed, id, hostDir, version, 'package');
  await mkdir(dir, { recursive: true });
  const name = hostPackageName(id);
  await writeFile(path.join(dir, 'entry.mjs'), source);
  await chmod(path.join(dir, 'entry.mjs'), 0o644);
  const manifest: ModuleManifest = { schemaVersion: 1, id, cliApiVersion: 1, platform: hostTarget.platform, arch: hostTarget.arch,
    entry: 'entry.mjs', files: [{ path: 'entry.mjs', sha256: createHash('sha256').update(source).digest('hex'),
      size: Buffer.byteLength(source), mode: 0o644 }] };
  await writeFile(path.join(dir, 'package.json'), JSON.stringify({ name, version, xpodModule: manifest }));
}

test('a seed with more than one version directory is rejected as ambiguous', async () => {
  const f = await seedFixture();
  await writeSeedVersion(f.seed, '0.1.0-preview.9', 'process.exit(0);\n');
  await writeSeedVersion(f.seed, '0.1.0-preview.10', 'process.exit(0);\n');
  const store = new ModuleStore({ root: f.store, seed: f.seed, offline: true, platform: hostTarget.platform, arch: hostTarget.arch });
  const failure = await store.withAdmittedModules(['afs'], async () => {})
    .then(() => null, cause => cause as { code?: string });
  expect(failure?.code).toBe('module_seed_ambiguous');
});

test('an updated same-version seed re-imports instead of reusing stale bytes', async () => {
  const f = await seedFixture();
  const store = new ModuleStore({ root: f.store, seed: f.seed, offline: true, platform: hostTarget.platform, arch: hostTarget.arch });
  const oldEntry = await store.withAdmittedModules(['afs'], async modules => modules[0]!.entry);
  const first = await store.current('afs');
  // Same declared version, different packaged bytes: the seed is the authority.
  await writeSeedVersion(f.seed, f.version, 'process.exit(7);\n');
  const newEntry = await store.withAdmittedModules(['afs'], async modules => modules[0]!.entry);
  const second = await store.current('afs');
  expect(second?.version).toBe(first?.version);
  expect(second?.manifestSha256).not.toBe(first?.manifestSha256);
  expect(second?.integrity.startsWith('seed-package-sha256-')).toBe(true);
  expect(newEntry).not.toBe(oldEntry);
  expect(await readFile(oldEntry, 'utf8')).toBe('process.exit(0);\n');
  expect(await readFile(newEntry, 'utf8')).toBe('process.exit(7);\n');
});

test('a failed seed publication preserves the prior selection and its executable', async () => {
  const f = await seedFixture();
  const options = { root: f.store, seed: f.seed, offline: true, platform: hostTarget.platform, arch: hostTarget.arch };
  const store = new ModuleStore(options);
  const oldEntry = await store.withAdmittedModules(['afs'], async modules => modules[0]!.entry);
  const previous = await store.current('afs');
  await writeSeedVersion(f.seed, f.version, 'process.exit(7);\n');
  const script = path.join(f.root, 'publication-fault.ts');
  await writeFile(script, `
import { mock } from 'bun:test';
const original = { ...await import('node:fs/promises') };
mock.module('node:fs/promises', () => ({ ...original, rename: async (from, to) => {
  if (String(from).includes('/.seed-')) throw Object.assign(new Error('publication fault'), { code: 'EIO' });
  return original.rename(from, to);
} }));
const { ModuleStore } = await import(${JSON.stringify(path.join(coreSource, 'module-store.ts'))});
const store = new ModuleStore(${JSON.stringify(options)});
let code;
try { await store.withAdmittedModules(['afs'], async () => {}); } catch (error) { code = error.code; }
console.log(JSON.stringify({ code, current: await store.current('afs') }));
`);
  const result = spawnSync('bun', [script], { encoding: 'utf8' });
  expect(result.status).toBe(0);
  expect(JSON.parse(result.stdout)).toEqual({ code: 'EIO', current: previous });
  expect(await readFile(oldEntry, 'utf8')).toBe('process.exit(0);\n');
});

test('a copy failure in the bounded staging pool drains every started copy and never publishes', async () => {
  const f = await seedFixture();
  const options = { root: f.store, seed: f.seed, offline: true, platform: hostTarget.platform, arch: hostTarget.arch };
  // Several extra files so more than one pool worker is guaranteed to start.
  const packageDir = path.join(f.seed, 'afs', hostDir, f.version, 'package');
  const manifestPath = path.join(packageDir, 'package.json');
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8')) as { xpodModule: ModuleManifest };
  for (let index = 0; index < 16; index += 1) {
    const name = `extra-${index}.mjs`; const body = `// ${index}\n`;
    await writeFile(path.join(packageDir, name), body);
    manifest.xpodModule.files.push({ path: name,
      sha256: createHash('sha256').update(body).digest('hex'), size: Buffer.byteLength(body), mode: 0o644 });
  }
  await writeFile(manifestPath, JSON.stringify(manifest));
  const script = path.join(f.root, 'copy-fault.ts');
  await writeFile(script, `
import { mock } from 'bun:test';
const original = { ...await import('node:fs/promises') };
let started = 0; let active = 0; let peak = 0;
mock.module('node:fs/promises', () => ({ ...original, copyFile: async (from, to, flags) => {
  // Capture THIS copy's index at entry: reading the shared counter after an await
  // would race the other workers and never select a fixed failing index.
  const index = ++started; active += 1; peak = Math.max(peak, active);
  try {
    // Every copy parks briefly, so at least one is still IN FLIGHT when the
    // failure is raised. A fail-fast regression that released the lock while a
    // copy was live would then be observable in "activeAtRejection".
    await new Promise(resolve => setTimeout(resolve, 5));
    if (index === 3) throw Object.assign(new Error('copy fault'), { code: 'EIO' });
    return await original.copyFile(from, to, flags);
  } finally { active -= 1; }
} }));
const { ModuleStore } = await import(${JSON.stringify(path.join(coreSource, 'module-store.ts'))});
const store = new ModuleStore(${JSON.stringify(options)});
let code; let activeAtRejection = -1;
try { await store.withAdmittedModules(['afs'], async () => {}); }
catch (error) { code = error.code; activeAtRejection = active; }
const current = await store.current('afs');
// The published root for a SEED import is packaged/<manifestSha>/<id>/<platform>/:
// read the REAL location, never a guessed legacy one.
const manifestSha = ${JSON.stringify(createHash('sha256').update(JSON.stringify(manifest)).digest('hex'))};
const publishedRoot = ${JSON.stringify(path.join(f.store, 'packaged'))} + '/' + manifestSha + '/afs/${hostDir}';
const entries = await original.readdir(publishedRoot);
const leftovers = entries.filter(name => name.startsWith('.seed-'));
const publishedVersionTree = entries.includes(${JSON.stringify(f.version)});
// Lock must be immediately reusable: a task still copying would hold it.
let second;
try { await store.withAdmittedModules(['afs'], async () => {}); second = 'admitted'; }
catch (error) { second = error.code; }
console.log(JSON.stringify({ code, current: current ?? null, entries, leftovers, publishedVersionTree,
  activeAtRejection, peak, second, manifestSha, publishedRoot }));
`);
  const result = spawnSync('bun', [script], { encoding: 'utf8' });
  if (result.status !== 0) throw new Error(`fault child exited ${result.status}: ${result.stderr}`);
  const observed = JSON.parse(result.stdout) as { code?: string; current: unknown; entries: string[];
    leftovers: string[]; publishedVersionTree: boolean; activeAtRejection: number; peak: number;
    second: string; manifestSha: string };
  // The injected error surfaces unchanged and nothing was published.
  expect(observed.code).toBe('EIO');
  expect(observed.current).toBeNull();
  // The REAL published root is packaged/<manifestSha>/... and it holds no module
  // and no leftover .seed-* stage: cleanup did not race an in-flight copy.
  expect(/^[a-f0-9]{64}$/u.test(observed.manifestSha)).toBe(true);
  // `parent` (packaged/<sha>/afs/darwin-arm64) may legitimately be pre-created
  // before staging; what must NOT exist is the published VERSION tree itself.
  expect(observed.publishedVersionTree).toBe(false);
  expect(observed.leftovers).toEqual([]);
  // At least one copy was genuinely in flight at rejection, and every started
  // copy had settled by the time the rejection surfaced (active == 0).
  expect(observed.peak).toBeGreaterThan(1);
  expect(observed.activeAtRejection).toBe(0);
  // The lock is free enough for a clean retry.
  expect(observed.second).toBe('admitted');
});

test('an upgraded seed version replaces the older selection without partial reuse', async () => {
  const f = await seedFixture();
  const first = new ModuleStore({ root: f.store, seed: f.seed, offline: true, platform: hostTarget.platform, arch: hostTarget.arch });
  const oldEntry = await first.withAdmittedModules(['afs'], async modules => modules[0]!.entry);
  expect((await first.current('afs'))?.version).toBe(f.version);
  // A new bundle carries exactly one newer version.
  await rm(path.join(f.seed, 'afs', hostDir, f.version), { recursive: true, force: true });
  await writeSeedVersion(f.seed, '0.2.0', 'process.exit(0);\n');
  const upgraded = new ModuleStore({ root: f.store, seed: f.seed, offline: true, platform: hostTarget.platform, arch: hostTarget.arch });
  await upgraded.withAdmittedModules(['afs'], async () => {});
  const current = await upgraded.current('afs');
  expect(current?.version).toBe('0.2.0');
  // The old bytes are untouched on disk but are no longer the selection.
  expect(await readFile(oldEntry, 'utf8'))
    .toBe('process.exit(0);\n');
});

test('a seed whose manifest names another capability is rejected', async () => {
  const f = await seedFixture();
  const dir = path.join(f.seed, 'afs', hostDir, f.version, 'package');
  const pkg = JSON.parse(await readFile(path.join(dir, 'package.json'), 'utf8'));
  pkg.name = hostPackageName('api');
  await writeFile(path.join(dir, 'package.json'), JSON.stringify(pkg));
  const store = new ModuleStore({ root: f.store, seed: f.seed, offline: true, platform: hostTarget.platform, arch: hostTarget.arch });
  const failure = await store.withAdmittedModules(['afs'], async () => {})
    .then(() => null, cause => cause as { code?: string });
  expect(failure?.code).toBe('module_seed_invalid');
});

test('an offline store never reaches the registry even with a working fetch', async () => {
  const f = await seedFixture();
  let calls = 0;
  const store = new ModuleStore({ root: f.store, seed: f.seed, offline: true, platform: hostTarget.platform, arch: hostTarget.arch,
    fetch: async () => { calls += 1; throw new Error('registry must not be contacted'); } });
  await store.withAdmittedModules(['afs'], async () => {});
  expect(calls).toBe(0);
});

test('the packaged store context is explicit, complete and per-call', async () => {
  const { moduleStoreContext } = await import('../src/core');
  // A normal developer CLI carries none of the three values.
  expect(moduleStoreContext({})).toEqual({});
  // A packaged runtime must supply the whole triple.
  expect(moduleStoreContext({ XPOD_MODULES_ROOT: '/owned/modules', XPOD_MODULES_SEED: '/bundle/modules',
    XPOD_MODULES_OFFLINE: '1' })).toEqual({ root: '/owned/modules', seed: '/bundle/modules', offline: true });
  // Half a context is refused rather than degrading to $HOME or the registry.
  expect(() => moduleStoreContext({ XPOD_MODULES_SEED: '/bundle/modules', XPOD_MODULES_OFFLINE: '1' }))
    .toThrow(/XPOD_MODULES_ROOT/);
  expect(() => moduleStoreContext({ XPOD_MODULES_ROOT: '/owned/modules', XPOD_MODULES_OFFLINE: '1' }))
    .toThrow(/XPOD_MODULES_SEED/);
  // Offline without the flag is refused: a packaged runtime must never fall back.
  expect(() => moduleStoreContext({ XPOD_MODULES_ROOT: '/owned/modules', XPOD_MODULES_SEED: '/bundle/modules' }))
    .toThrow(/XPOD_MODULES_OFFLINE/);
});

test('two stores built from different contexts never share state', async () => {
  const { moduleStoreContext } = await import('../src/core');
  const a = new ModuleStore({ ...moduleStoreContext({ XPOD_MODULES_ROOT: '/tmp/a', XPOD_MODULES_SEED: '/tmp/seed-a',
    XPOD_MODULES_OFFLINE: '1' }), platform: hostTarget.platform, arch: hostTarget.arch });
  const b = new ModuleStore({ ...moduleStoreContext({ XPOD_MODULES_ROOT: '/tmp/b', XPOD_MODULES_SEED: '/tmp/seed-b',
    XPOD_MODULES_OFFLINE: '1' }), platform: hostTarget.platform, arch: hostTarget.arch });
  expect(a.root).toBe(path.resolve('/tmp/a'));
  expect(b.root).toBe(path.resolve('/tmp/b'));
  expect(a.root).not.toBe(b.root);
});

test('offline admission preserves the requested callback order', async () => {
  const f = await seedFixture();
  await writeSeedVersion(f.seed, f.version, 'process.exit(0);\n', 'api');
  const store = new ModuleStore({ root: f.store, seed: f.seed, offline: true, platform: hostTarget.platform, arch: hostTarget.arch });
  const seen = await store.withAdmittedModules(['api', 'afs'], async modules => modules.map(row => row.installed.id));
  expect(seen).toEqual(['api', 'afs']);
});

test('a corrupted warm tree is rejected instead of being silently re-imported', async () => {
  const f = await seedFixture();
  const store = new ModuleStore({ root: f.store, seed: f.seed, offline: true, platform: hostTarget.platform, arch: hostTarget.arch });
  await store.withAdmittedModules(['afs'], async () => {});
  const current = await store.current('afs');
  const record = await readFile(path.join(store.root, `afs/${hostDir}/current.json`), 'utf8');
  const entry = path.join(store.root, 'packaged', current!.manifestSha256, 'afs', hostDir, f.version, 'package/entry.mjs');
  await writeFile(entry, 'process.exit(9);\n');
  const failure = await store.withAdmittedModules(['afs'], async () => {}).then(() => null, cause => cause as { code?: string });
  expect(failure?.code).toBe('module_file_changed');
  expect(await readFile(path.join(store.root, `afs/${hostDir}/current.json`), 'utf8')).toBe(record);
});

test('a second offline admission is refused while the first action runs, then succeeds', async () => {
  const f = await seedFixture();
  const store = new ModuleStore({ root: f.store, seed: f.seed, offline: true, platform: hostTarget.platform, arch: hostTarget.arch });
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let entered!: () => void;
  const firstEntered = new Promise<void>(resolve => { entered = resolve; });
  const first = store.withAdmittedModules(['afs'], async () => { entered(); await gate; });
  await firstEntered;
  let consumed = false;
  const second = await store.withAdmittedModules(['afs'], async () => { consumed = true; })
    .then(() => null, cause => cause as { code?: string });
  expect(consumed).toBe(false);
  expect(second?.code).toBe('module_busy');
  release(); await first;
  await store.withAdmittedModules(['afs'], async () => { consumed = true; });
  expect(consumed).toBe(true);
});

test('inverse two-module offline admissions fail fast without overlapping', async () => {
  const f = await seedFixture();
  await writeSeedVersion(f.seed, f.version, 'process.exit(0);\n', 'api');
  const store = new ModuleStore({ root: f.store, seed: f.seed, offline: true, platform: hostTarget.platform, arch: hostTarget.arch });
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let entered = false;
  const forward = store.withAdmittedModules(['api', 'afs'], async modules => {
    expect(modules.map(row => row.installed.id)).toEqual(['api', 'afs']);
    entered = true; await gate;
  });
  while (!entered) await new Promise(resolve => setTimeout(resolve, 5));
  // The inverse request must not enter a second action, and must fail fast on the
  // held module lock rather than waiting on the first action.
  const inverseFailure = await store.withAdmittedModules(['afs', 'api'], async () => {}).then(() => null, cause => cause as { code?: string });
  expect(inverseFailure?.code).toBe('module_busy');
  release(); await forward;
  const inverse = await store.withAdmittedModules(['afs', 'api'], async modules => modules.map(row => row.installed.id));
  expect(inverse).toEqual(['afs', 'api']);
});

/** Seed the Pi durable library in a read-only tree exactly as the desktop build stages it. */
async function librarySeedFixture(source = "export const sdkVersion = '1.6.0';\n") {
  const base = path.resolve('.test-data/cli-modules'); await mkdir(base, { recursive: true });
  const root = await mkdtemp(path.join(base, 'library-seed-')); roots.push(root);
  const seed = path.join(root, 'bundle', 'modules'); const store = path.join(root, 'owned', 'modules');
  const version = '0.0.0-preview.1';
  const dir = path.join(seed, 'claude-acp', hostDir, version, 'package');
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, 'entry.mjs'), source);
  await chmod(path.join(dir, 'entry.mjs'), 0o644);
  const manifest: ModuleManifest = { schemaVersion: 1, id: 'claude-acp', cliApiVersion: 1, platform: hostTarget.platform, arch: hostTarget.arch,
    entry: 'entry.mjs', files: [{ path: 'entry.mjs', sha256: createHash('sha256').update(source).digest('hex'),
      size: Buffer.byteLength(source), mode: 0o644 }] };
  await writeFile(path.join(dir, 'package.json'), JSON.stringify({ name: hostPackageName('claude-acp'),
    version, xpodModule: manifest }));
  return { root, seed, store, version, dir };
}

function withModuleEnvironment(environment: { root: string; seed: string; offline: string },
  action: () => Promise<void>): Promise<void> {
  const keys = ['XPOD_MODULES_ROOT', 'XPOD_MODULES_SEED', 'XPOD_MODULES_OFFLINE'] as const;
  const previous = keys.map(key => process.env[key]);
  process.env.XPOD_MODULES_ROOT = environment.root;
  process.env.XPOD_MODULES_SEED = environment.seed;
  process.env.XPOD_MODULES_OFFLINE = environment.offline;
  return action().finally(() => keys.forEach((key, index) => {
    if (previous[index] === undefined) delete process.env[key]; else process.env[key] = previous[index];
  }));
}

test('the default library store uses the complete canonical packaged context', async () => {
  const f = await librarySeedFixture();
  await withModuleEnvironment({ root: f.store, seed: f.seed, offline: '1' }, async () => {
    const lease = await acquireModuleLibrary('claude-acp', value => (value as { sdkVersion?: string }).sdkVersion);
    try { expect(lease.library).toBe('1.6.0'); }
    finally { await lease.close(); }
  });
  // The packaged import landed in the OWNED root, proving the seed option reached
  // ModuleStore; dropping it made this cold start fall back to the registry.
  expect(await readFile(path.join(f.store, `claude-acp/${hostDir}/current.json`), 'utf8')).toContain('seed-package-sha256-');
});

test('the plain CLI looks up libraries offline and explicitly provisions into the same root', async () => {
  const f = await fixture({ id: 'claude-acp', platform: process.platform, arch: process.arch, source: 'export const adapterVersion = "0.112.0";\n' });
  const script = path.join(f.root, 'plain-library.ts');
  await writeFile(script, `
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {homedir} from 'node:os';
import {acquireModuleLibrary, acquireModuleLibraryFirstUse} from ${JSON.stringify(path.join(coreSource, 'module-library.ts'))};
assert.equal(homedir(), ${JSON.stringify(f.root)});
globalThis.fetch = async () => { throw new Error('Passive library lookup attempted a registry request'); };
let requests = 0;
const id = 'claude-acp', version = '0.1.0', tarball = 'https://registry.npmjs.org/claude-acp.tgz';
const read = value => value.adapterVersion;
await assert.rejects(() => acquireModuleLibrary(id, read), { code: 'module_not_staged' });
const lease = await acquireModuleLibraryFirstUse(id, read, { version, fetch: async input => {
  requests++;
  if (String(input) === tarball) return new Response(await readFile(${JSON.stringify(f.tarball)}));
  return Response.json({ name: ${JSON.stringify(modulePackageName('claude-acp', process.platform, process.arch))}, version,
    dist: { integrity: ${JSON.stringify(f.integrity)}, tarball } });
} });
try { assert.equal(lease.library, '0.112.0'); } finally { await lease.close(); }
const reopened = await acquireModuleLibrary(id, read);
try { assert.equal(reopened.library, '0.112.0'); } finally { await reopened.close(); }
assert.equal(requests, 2);
`);
  const env = { ...process.env, HOME: f.root };
  for (const key of ['XPOD_MODULES_ROOT', 'XPOD_MODULES_SEED', 'XPOD_MODULES_OFFLINE']) Reflect.deleteProperty(env, key);
  const result = spawnSync('bun', ['--no-env-file', script], { env, encoding: 'utf8', timeout: 10_000 });
  expect(result.status, result.stderr).toBe(0);
});

test('cold offline library acquisition fails closed for missing and corrupted seeds', async () => {
  for (const condition of ['missing', 'corrupted'] as const) {
    const f = await librarySeedFixture();
    if (condition === 'missing') await rm(f.seed, { recursive: true, force: true });
    else await writeFile(path.join(f.dir, 'entry.mjs'), "export const sdkVersion = 'changed';\n");
    await withModuleEnvironment({ root: f.store, seed: f.seed, offline: '1' }, async () => {
      const failure = await acquireModuleLibrary('claude-acp', value => value)
        .then(() => null, cause => cause as { code?: string });
      expect(failure?.code).toBe(condition === 'missing' ? 'module_not_staged' : 'module_file_changed');
    });
  }
});

test('an injected library store keeps priority over the packaged environment', async () => {
  const base = path.resolve('.test-data/cli-modules'); await mkdir(base, { recursive: true });
  const root = await mkdtemp(path.join(base, 'library-injected-')); roots.push(root);
  const entry = path.join(root, 'entry.mjs'); await writeFile(entry, 'export const value = 1;\n');
  const calls: string[][] = [];
  const injected = {
    withAdmittedModules<T>(ids: readonly string[], action: (modules: readonly AdmittedModule[]) => Promise<T>): Promise<T> {
      calls.push([...ids]);
      return action([{ installed: { id: 'claude-acp', package: 'fixture', version: '0.0.0-preview.1',
        integrity: 'seed-package-sha256-' + '0'.repeat(64), platform: hostTarget.platform, arch: hostTarget.arch,
        manifestSha256: '0'.repeat(64) }, entry, cwd: root }]);
    },
  };
  // A half-specified environment is invalid for the default context: if it were
  // consulted for an explicit store, this acquisition would throw instead of using
  // the caller-injected store.
  await withModuleEnvironment({ root: path.join(root, 'unused'), seed: '', offline: '1' }, async () => {
    const lease = await acquireModuleLibrary('claude-acp', () => 'injected', injected);
    try { expect(lease.library).toBe('injected'); }
    finally { await lease.close(); }
  });
  expect(calls).toEqual([['claude-acp']]);
});

test('first use refuses a read-only injected store instead of reaching another store', async () => {
  const base = path.resolve('.test-data/cli-modules'); await mkdir(base, { recursive: true });
  const root = await mkdtemp(path.join(base, 'library-readonly-')); roots.push(root);
  const entry = path.join(root, 'entry.mjs'); await writeFile(entry, 'export const sdkVersion = "1.6.0";\n');
  // A load-only consumer's store: the exact read contract, nothing to provision.
  const readOnly = {
    withAdmittedModules<T>(_ids: readonly string[], action: (modules: readonly AdmittedModule[]) => Promise<T>): Promise<T> {
      return action([{ installed: { id: 'claude-acp', package: 'fixture', version: '0.0.0-preview.1',
        integrity: 'seed-package-sha256-' + '0'.repeat(64), platform: hostTarget.platform, arch: hostTarget.arch,
        manifestSha256: '0'.repeat(64) }, entry, cwd: root }]);
    },
  };
  const lease = await acquireModuleLibrary('claude-acp', () => 'read-only', readOnly);
  try { expect(lease.library).toBe('read-only'); } finally { await lease.close(); }
  let fetched = 0;
  const failure = await acquireModuleLibraryFirstUse('claude-acp', value => value, {
    store: readOnly, fetch: (async () => { fetched += 1; throw new Error('must not fetch'); }) as typeof fetch,
  }).then(() => null, cause => cause as Error);
  expect(String(failure)).toContain('requires a provisioning store');
  expect(fetched).toBe(0);
});

test('two distinct injected stores never share one cached first-use admission', async () => {
  const f = await fixture({ id: 'claude-acp', source: "export const sdkVersion = '1.6.0';\n" });
  const seed = path.join(f.root, 'bundle', 'modules'); await mkdir(seed, { recursive: true });
  const firstStore = new ModuleStore({ root: f.store.root, seed, offline: true, platform: hostTarget.platform, arch: hostTarget.arch,
    fetch: f.request });
  const secondStore = new ModuleStore({ root: f.store.root, seed, offline: true, platform: hostTarget.platform, arch: hostTarget.arch,
    fetch: f.request });
  let calls = 0;
  const one = await acquireModuleLibraryFirstUse('claude-acp', () => { calls += 1; return 'one'; }, {
    root: f.store.root, version: '0.1.0', store: firstStore,
  });
  try { expect(one.library).toBe('one'); } finally { await one.close(); }
  // The second store points at the same verified bytes but is a different
  // authority; it must perform its own admission rather than receive "one".
  const two = await acquireModuleLibraryFirstUse('claude-acp', () => { calls += 1; return 'two'; }, {
    root: f.store.root, version: '0.1.0', store: secondStore,
  });
  try { expect(two.library).toBe('two'); } finally { await two.close(); }
  expect(calls).toBe(2);
});

test('a default library lease keeps the module lifecycle lock until it closes', async () => {
  const f = await librarySeedFixture();
  const observer = new ModuleStore({ root: f.store, seed: f.seed, offline: true, platform: hostTarget.platform, arch: hostTarget.arch });
  await withModuleEnvironment({ root: f.store, seed: f.seed, offline: '1' }, async () => {
    const lease = await acquireModuleLibrary('claude-acp', value => value);
    try {
      expect(await observer.remove('claude-acp').then(() => null, cause => (cause as { code?: string }).code)).toBe('module_busy');
    } finally { await lease.close(); }
  });
  await observer.remove('claude-acp');
  expect(await observer.current('claude-acp')).toBeUndefined();
});

test('an explicitly provisioned optional library is admitted offline with an empty seed, no fetch and a live lease', async () => {
  const f = await fixture({ id: 'claude-acp', source: "export const sdkVersion = '1.6.0';\n" });
  const seed = path.join(f.root, 'bundle', 'modules'); await mkdir(seed, { recursive: true });
  // The normal explicit CLI install verifies the archive and publishes the
  // current record into the OWNED root through the existing fake transport.
  expect((await f.store.install('claude-acp', '0.1.0')).version).toBe('0.1.0');
  expect(f.requests).toBe(2);
  const requestsAfterInstall = f.requests;
  const observer = new ModuleStore({ root: f.store.root, seed, offline: true, platform: hostTarget.platform, arch: hostTarget.arch });
  const originalFetch = globalThis.fetch;
  let networkCalls = 0;
  globalThis.fetch = (async (input: string | URL | Request) => {
    networkCalls += 1;
    throw new Error('Offline acquisition attempted network access: ' + String(input));
  }) as typeof fetch;
  try {
    await withModuleEnvironment({ root: f.store.root, seed, offline: '1' }, async () => {
      // No library seed exists, so this proves the normal offline acquire found
      // the explicitly provisioned, fully verified current record instead.
      const lease = await acquireModuleLibrary('claude-acp', value => (value as { sdkVersion?: string }).sdkVersion);
      try {
        expect(lease.library).toBe('1.6.0');
        // The admission holds the real lifecycle lock for the lease lifetime.
        expect(await observer.remove('claude-acp').then(() => null, cause => (cause as { code?: string }).code)).toBe('module_busy');
        // An in-flight explicit install is the other mutation; it must fail on
        // the held lock before issuing any registry request.
        expect(await f.store.install('claude-acp', '0.1.0').then(() => null, cause => (cause as { code?: string }).code)).toBe('module_busy');
        expect(f.requests).toBe(requestsAfterInstall);
      } finally { await lease.close(); }
    });
  } finally {
    globalThis.fetch = originalFetch;
  }
  expect(networkCalls).toBe(0);
  await observer.remove('claude-acp');
  expect(await observer.current('claude-acp')).toBeUndefined();
});


test('first use stays strict offline: no provision, no fetch, unchanged absence and service seed protection', async () => {
  const f = await fixture({ id: 'claude-acp', source: "export const sdkVersion = '1.6.0';\n" });
  const seed = path.join(f.root, 'bundle', 'modules'); await mkdir(seed, { recursive: true });
  let networkCalls = 0;
  await withModuleEnvironment({ root: f.store.root, seed, offline: '1' }, async () => {
    // A normal load of an absent optional library is still module_not_staged.
    const normal = await acquireModuleLibrary('claude-acp', value => value)
      .then(() => null, cause => cause as { code?: string });
    expect(normal?.code).toBe('module_not_staged');
    // The required service remains bundle-pinned even with a valid owned record.
    expect(await f.store.install('claude-acp', '0.1.0')).toBeDefined();
    // The first-use entry must not be used for an executable capability.
    const notLibrary = await acquireModuleLibraryFirstUse('css', value => value, {
      root: f.store.root, version: '0.1.0',
      fetch: (async () => { networkCalls += 1; throw new Error('must not fetch'); }) as typeof fetch,
    }).then(() => null, cause => cause as Error);
    expect(String(notLibrary)).toContain('Expected a registered library module');
  });
  expect(networkCalls).toBe(0);
});

test.each([
  ['claude-acp', '1.6.0'],
  ['claude-acp', '0.112.0'],
] as const)('first use provisions %s on the packaged owned root, then reopens with zero network', async (id, version) => {
  const f = await fixture({ id, source: `export const runtimeVersion = ${JSON.stringify(version)};\n` });
  const readVersion = (value: unknown) => (value as { runtimeVersion: string }).runtimeVersion;
  const seed = path.join(f.root, 'bundle', 'modules'); await mkdir(seed, { recursive: true });
  await withModuleEnvironment({ root: f.store.root, seed, offline: '1' }, async () => {
    const before = f.requests;
    const missing = await acquireModuleLibrary(id, readVersion).then(() => null, cause => cause.code);
    expect(missing).toBe('module_not_staged');
    expect(f.requests).toBe(before);
    const lease = await acquireModuleLibraryFirstUse(id, readVersion, {
      root: f.store.root, version: '0.1.0', fetch: f.request,
    });
    try {
      expect(lease.library).toBe(version);
      // Exactly one metadata + one archive request; the post-install admission is
      // the same strict offline verifier and adds no request.
      expect(f.requests - before).toBe(2);
      // The lifecycle lock is held for the verified lease.
      expect(await f.store.remove(id).then(() => null, cause => (cause as { code?: string }).code)).toBe('module_busy');
    } finally { await lease.close(); }
  });
  const requestsAfterProvision = f.requests;
  await withModuleEnvironment({ root: f.store.root, seed, offline: '1' }, async () => {
    // Existing verified current record: strict offline load and first-use both use
    // zero network, and first-use does not fetch a second copy.
    const strict = await acquireModuleLibrary(id, readVersion);
    await strict.close();
    const tripwire = (async (input: string | URL | Request) => {
      throw new Error('Unexpected network during verified reuse: ' + String(input));
    }) as typeof fetch;
    const reopened = await acquireModuleLibraryFirstUse(id, readVersion, {
      root: f.store.root, version: '0.1.0', fetch: tripwire,
    });
    try { expect(reopened.library).toBe(version); } finally { await reopened.close(); }
  });
  expect(f.requests).toBe(requestsAfterProvision);
});

test('first use retries a failed install and never retries a verified success', async () => {
  const f = await fixture({ id: 'claude-acp', source: "export const sdkVersion = '1.6.0';\n" });
  const seed = path.join(f.root, 'bundle', 'modules'); await mkdir(seed, { recursive: true });
  const transport = f.request;
  await withModuleEnvironment({ root: f.store.root, seed, offline: '1' }, async () => {
    let denials = 1;
    const flaky = (async (input: string | URL | Request) => {
      if (denials > 0 && !String(input).endsWith('.tgz')) {
        denials -= 1;
        return new Response(null, { status: 503 });
      }
      return transport(input);
    }) as typeof fetch;
    const failure = await acquireModuleLibraryFirstUse('claude-acp', value => value, {
      root: f.store.root, version: '0.1.0', fetch: flaky,
    }).then(() => null, cause => cause as { code?: string });
    expect(failure?.code).toBe('module_unavailable');
    // Nothing was published by the failed attempt, so the retry can install.
    expect(await f.store.current('claude-acp')).toBeUndefined();
    const retried = await acquireModuleLibraryFirstUse('claude-acp', value => (value as { sdkVersion?: string }).sdkVersion, {
      root: f.store.root, version: '0.1.0', fetch: transport,
    });
    try { expect(retried.library).toBe('1.6.0'); } finally { await retried.close(); }
  });
});

test('first use rejects a corrupt current record or ambiguous seed without provision or replacement', async () => {
  const corrupt = await fixture({ id: 'claude-acp', source: "export const sdkVersion = '1.6.0';\n" });
  const corruptSeed = path.join(corrupt.root, 'bundle', 'modules'); await mkdir(corruptSeed, { recursive: true });
  const transport = corrupt.request;
  await corrupt.store.install('claude-acp', '0.1.0');
  await writeFile(path.join(corrupt.store.root, 'claude-acp', hostDir, '0.1.0', 'package/dist/entry.mjs'),
    "export const sdkVersion = 'changed';\n");
  const before = corrupt.requests;
  await withModuleEnvironment({ root: corrupt.store.root, seed: corruptSeed, offline: '1' }, async () => {
    const failure = await acquireModuleLibraryFirstUse('claude-acp', value => value, {
      root: corrupt.store.root, version: '0.1.0', fetch: transport,
    }).then(() => null, cause => cause as { code?: string });
    expect(failure?.code).toBe('module_file_changed');
  });
  expect(corrupt.requests).toBe(before);
  // The corrupt record was not replaced by a fresh copy.
  expect(await corrupt.store.current('claude-acp').then(() => null, cause => (cause as { code?: string }).code)).toBe('module_file_changed');

  const ambiguous = await librarySeedFixture();
  // The fixture already owns one version; a second version directory is ambiguous.
  await writeSeedVersion(ambiguous.seed, '0.1.0-preview.9', "export const sdkVersion = '1.6.0';\n", 'claude-acp');
  let ambiguousFetches = 0;
  await withModuleEnvironment({ root: ambiguous.store, seed: ambiguous.seed, offline: '1' }, async () => {
    const failure = await acquireModuleLibraryFirstUse('claude-acp', value => value, {
      root: ambiguous.store, version: '0.1.0',
      fetch: (async () => { ambiguousFetches += 1; throw new Error('must not fetch'); }) as typeof fetch,
    }).then(() => null, cause => cause as { code?: string });
    expect(failure?.code).toBe('module_seed_ambiguous');
  });
  expect(ambiguousFetches).toBe(0);
});

test('first use rejects an incompatible Pi module without downgrade, fallback or repeat download', async () => {
  const f = await fixture({ id: 'claude-acp', source: "export const sdkVersion = '0.0.1';\n" });
  const seed = path.join(f.root, 'bundle', 'modules'); await mkdir(seed, { recursive: true });
  const transport = f.request;
  const validate = (value: unknown) => {
    const version = (value as { sdkVersion?: string }).sdkVersion;
    if (version !== '1.6.0') throw new Error('Incompatible Pi durable device module');
    return version;
  };
  await withModuleEnvironment({ root: f.store.root, seed, offline: '1' }, async () => {
    const failure = await acquireModuleLibraryFirstUse('claude-acp', validate, {
      root: f.store.root, version: '0.1.0', fetch: transport,
    }).then(() => null, cause => cause as Error);
    expect(String(failure)).toContain('Incompatible Pi durable device module');
    const requestsAfterFailure = f.requests;
    expect(requestsAfterFailure).toBe(2);
    // The verified-but-incompatible record remains selected; a retry re-verifies it
    // and fails the same way without fetching a different version as a fallback.
    const retry = await acquireModuleLibraryFirstUse('claude-acp', validate, {
      root: f.store.root, version: '0.1.0', fetch: transport,
    }).then(() => null, cause => cause as Error);
    expect(String(retry)).toContain('Incompatible Pi durable device module');
    expect(f.requests).toBe(requestsAfterFailure);
    expect((await f.store.current('claude-acp'))?.version).toBe('0.1.0');
  });
});

test('concurrent first-use admissions share one verified lease and close only after every caller', async () => {
  const f = await fixture({ id: 'claude-acp', source: "export const sdkVersion = '1.6.0';\n" });
  const seed = path.join(f.root, 'bundle', 'modules'); await mkdir(seed, { recursive: true });
  const transport = f.request;
  await withModuleEnvironment({ root: f.store.root, seed, offline: '1' }, async () => {
    const before = f.requests;
    // Two consumers select DIFFERENT result shapes from the same verified module.
    // Sharing raw exports means neither receives the other's typed value.
    const [a, b] = await Promise.all([
      acquireModuleLibraryFirstUse('claude-acp', value => ({ shape: 'version' as const,
        version: (value as { sdkVersion?: string }).sdkVersion }), { root: f.store.root, version: '0.1.0', fetch: transport }),
      acquireModuleLibraryFirstUse('claude-acp', value => (value as { sdkVersion?: string }).sdkVersion, {
        root: f.store.root, version: '0.1.0', fetch: transport }),
    ]);
    expect(f.requests - before).toBe(2);
    expect(a.library).toEqual({ shape: 'version', version: '1.6.0' });
    expect(b.library).toBe('1.6.0');
    await a.close();
    // One live handle still holds the module lifecycle lock.
    expect(await f.store.remove('claude-acp').then(() => null, cause => (cause as { code?: string }).code)).toBe('module_busy');
    await b.close();
  });
  await f.store.remove('claude-acp');
  expect(await f.store.current('claude-acp')).toBeUndefined();
});

test('a rejecting concurrent first-use consumer releases only its own reference', async () => {
  const f = await fixture({ id: 'claude-acp', source: "export const sdkVersion = '1.6.0';\n" });
  const seed = path.join(f.root, 'bundle', 'modules'); await mkdir(seed, { recursive: true });
  const transport = f.request;
  await withModuleEnvironment({ root: f.store.root, seed, offline: '1' }, async () => {
    const before = f.requests;
    const valid = acquireModuleLibraryFirstUse('claude-acp', value => (value as { sdkVersion?: string }).sdkVersion, {
      root: f.store.root, version: '0.1.0', fetch: transport,
    });
    // Observe an early failure of the sibling admission so it cannot surface as an
    // unhandled rejection between tests; the assertion below still awaits it.
    void valid.catch(() => {});
    const rejecting = acquireModuleLibraryFirstUse('claude-acp', () => {
      throw new Error('Incompatible Pi durable device module');
    }, { root: f.store.root, version: '0.1.0', fetch: transport })
      .then(() => null, cause => cause as Error);
    expect(String(await rejecting)).toContain('Incompatible Pi durable device module');
    // The valid consumer still owns a usable, verified lease.
    const lease = await valid;
    try {
      expect(lease.library).toBe('1.6.0');
      // Only one metadata + archive pair was issued for the shared admission.
      expect(f.requests - before).toBe(2);
      // The rejected handle released its reference, so this one holds the lock.
      expect(await f.store.remove('claude-acp').then(() => null, cause => (cause as { code?: string }).code)).toBe('module_busy');
    } finally { await lease.close(); }
  });
  await f.store.remove('claude-acp');
  expect(await f.store.current('claude-acp')).toBeUndefined();
});

test('two processes that both observed absence never download a second copy', async () => {
  const f = await fixture({ id: 'claude-acp', source: "export const sdkVersion = '1.6.0';\n" });
  const seed = path.join(f.root, 'bundle', 'modules'); await mkdir(seed, { recursive: true });
  const counter = path.join(f.root, 'requests.json');
  await writeFile(counter, '0');
  const script = `import {readFile,writeFile} from 'node:fs/promises';
const count = async () => Number(await readFile(${JSON.stringify(counter)}, 'utf8'));
const bump = async () => { const n = await count() + 1; await writeFile(${JSON.stringify(counter)}, String(n)); return n; };
const { acquireModuleLibrary, acquireModuleLibraryFirstUse } = await import(${JSON.stringify(path.join(coreSource, 'module-library.ts'))});
const { ModuleStore } = await import(${JSON.stringify(path.join(coreSource, 'module-store.ts'))});
const { moduleStoreContext } = await import(${JSON.stringify(path.join(coreSource, 'module-store-context.ts'))});
const bytes = await readFile(${JSON.stringify(f.tarball)});
const store = new ModuleStore({ ...moduleStoreContext(), fetch: (async input => {
  await bump();
  return String(input).endsWith('.tgz') ? new Response(bytes) : Response.json({ name: ${JSON.stringify(hostPackageName('claude-acp'))},
    version: '0.1.0', dist: { integrity: ${JSON.stringify(f.integrity)}, tarball: 'https://registry.npmjs.org/pi-durable.tgz' } });
}) });
// Both processes observe genuine absence through the untouched strict verifier,
// without taking a lease: this is the pre-authorized "absent" decision.
const passive = await store.current('claude-acp').then(row => row ? 'present' : 'absent', cause => 'error:' + cause.code);
// Serialize the post-observe window: both are now past the absence check.
const ready = ${JSON.stringify(path.join(f.root, 'ready'))} + '-' + process.pid;
await writeFile(ready, '');
const {readdir} = await import('node:fs/promises');
while ((await readdir(${JSON.stringify(f.root)})).filter(name => name.startsWith('ready-')).length < 2) await new Promise(r => setTimeout(r, 10));
// Both are authorized first-use callers on the SAME owned root and version. The
// zero-wait lock makes the loser report module_busy; a retry after the winner
// closes must reuse the committed record with no additional registry request.
let outcome = '';
for (let attempt = 0; attempt < 100; attempt++) {
  const result = await acquireModuleLibraryFirstUse('claude-acp', value => value.sdkVersion, { root: store.root, version: '0.1.0', store })
    .then(async lease => { await lease.close(); return 'ok:' + lease.library; }, cause => 'error:' + cause.code);
  outcome = result;
  if (!result.endsWith('module_busy')) break;
  await new Promise(r => setTimeout(r, 20));
}
process.stdout.write(JSON.stringify({ passive, outcome, requests: await count() }));`;
  await writeFile(path.join(f.root, 'probe.mjs'), script);
  const run = () => new Promise<{ passive: string; outcome: string; requests: number }>((resolve, reject) => {
    const child = spawn('bun', [path.join(f.root, 'probe.mjs')], { env: {
      ...process.env, XPOD_MODULES_ROOT: f.store.root, XPOD_MODULES_SEED: seed, XPOD_MODULES_OFFLINE: '1',
    } });
    let out = ''; let err = '';
    child.stdout.on('data', chunk => { out += chunk; });
    child.stderr.on('data', chunk => { err += chunk; });
    child.once('close', code => code === 0 ? resolve(JSON.parse(out)) : reject(new Error(err || out)));
  });
  const [a, b] = await Promise.all([run(), run()]);
  // Both independently proved absence before either provisioned.
  expect([a.passive, b.passive]).toEqual(['absent', 'absent']);
  // Both eventually hold the SAME verified record, and the loser's retry adds no
  // registry request: exactly one metadata + one archive download in total.
  expect([a.outcome, b.outcome]).toEqual(['ok:1.6.0', 'ok:1.6.0']);
  expect([a.requests, b.requests]).toEqual([2, 2]);
  expect((await f.store.current('claude-acp'))?.version).toBe('0.1.0');
});
