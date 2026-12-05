import { expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { t as listTar, x as extractTar } from 'tar';
import { requiredServiceCapabilities } from '../../../desktop/scripts/stage-runtime';
import { acquireModuleLibrary, acquireModuleLibraryFirstUse } from '../src/module-library';
import { modulePackageName } from '../src/module-catalog';
import { ModuleStore, type ModuleManifest } from '../src/module-store';
import { moduleStoreContext } from '../src/module-store-context';
import { runCli } from '../src/core';

/**
 * The desktop's REAL packaged environment, a REAL previously built pi-durable
 * archive, and a fake transport injected through ModuleStore's existing fetch
 * option. Nothing here reads or writes the installed app, credentials or the
 * npm registry; the archive is the same artifact the packaged acceptance used.
 */
const repoRoot = path.resolve(import.meta.dir, '../../..');
// Physical proof is opt-in: the archive is a separately built native artifact
// under ignored .test-data, so a clean checkout must not fail merely because it
// is absent. When a caller explicitly names an archive, absence or an invalid
// artifact is a hard failure and every physical case runs.
const archivePath = process.env.XPOD_PI_DURABLE_ARCHIVE;
const target = `${process.platform}-${process.arch}`;
const version = '0.0.0-preview.1';
const expectedPiDurableSdkVersion = '1.7.0';
const base = path.resolve('.test-data/cli-modules');
// Run the desktop helper's REAL module and print the environment it returns.
// A dynamic path keeps the Electron-only desktop program out of this package's
// TypeScript program while still executing the actual function under test.
const desktopRuntime = path.resolve(repoRoot, 'desktop/src/runtime-manager.ts');
const packagedModuleEnvironment = (input: { packaged: boolean; ownedDataRoot?: string; resourcesPath?: string }): Record<string, string> => {
  const script = 'const m = await import(process.argv[1]); process.stdout.write(JSON.stringify(m.packagedModuleEnvironment(JSON.parse(process.argv[2]))));';
  const result = spawnSync(process.execPath, ['-e', script, desktopRuntime, JSON.stringify(input)], { encoding: 'utf8', timeout: 30_000 });
  if (result.error || result.status !== 0) throw new Error(`Desktop packaged environment failed: ${result.error ?? result.stderr}`);
  return JSON.parse(result.stdout) as Record<string, string>;
};

/** Reject an explicitly requested artifact before any physical case can pass. */
async function validatePhysicalArchive(filename: string): Promise<void> {
  const info = await stat(filename).catch(() => undefined);
  if (!info?.isFile()) throw new Error(`XPOD_PI_DURABLE_ARCHIVE is not a readable file: ${filename}`);
  const expectedName = modulePackageName('pi-durable', process.platform, process.arch);
  if (!expectedName) throw new Error('XPOD_PI_DURABLE_ARCHIVE target is unsupported');
  const names = new Set<string>();
  try {
    await listTar({ file: filename, strict: true, onReadEntry: entry => {
      const name = entry.path.replace(/\/$/, '');
      if (!(name === 'package' || name.startsWith('package/'))) {
        throw new Error('XPOD_PI_DURABLE_ARCHIVE has an unsafe member: ' + name);
      }
      if (names.has(name)) throw new Error('XPOD_PI_DURABLE_ARCHIVE has a duplicate member: ' + name);
      names.add(name);
    } });
  } catch (cause) {
    throw new Error(`XPOD_PI_DURABLE_ARCHIVE is not a valid module archive: ${cause instanceof Error ? cause.message : String(cause)}`);
  }
  await mkdir(base, { recursive: true });
  const scratch = await mkdtemp(path.join(base, 'physical-archive-check-'));
  try {
    await extractTar({ file: filename, cwd: scratch }).catch(cause => {
      throw new Error(`XPOD_PI_DURABLE_ARCHIVE is not a valid module archive: ${cause instanceof Error ? cause.message : String(cause)}`);
    });
    const pkg = JSON.parse(await readFile(path.join(scratch, 'package/package.json'), 'utf8')) as {
      name?: unknown; version?: unknown; xpodModule?: Partial<ModuleManifest>;
    };
    const manifest = pkg.xpodModule;
    if (pkg.name !== expectedName || typeof pkg.version !== 'string' || !manifest
      || manifest.schemaVersion !== 1 || manifest.id !== 'pi-durable'
      || manifest.platform !== process.platform || manifest.arch !== process.arch) {
      throw new Error('XPOD_PI_DURABLE_ARCHIVE is not a valid pi-durable module artifact');
    }
    const entry = manifest.entry;
    const files = manifest.files;
    if (typeof entry !== 'string' || !Array.isArray(files)
      || !files.some(file => file && file.path === entry)
      || !names.has(`package/${entry}`)) {
      throw new Error('XPOD_PI_DURABLE_ARCHIVE entry is not bound by its inventory');
    }
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

if (archivePath) await validatePhysicalArchive(archivePath);

/** Register the physical cases only when an actual archive was requested. */
function physicalTest(name: string, body: () => Promise<void>, timeout?: number): void {
  if (archivePath) test(name, body, timeout);
}
const physicalArchive = (): string => {
  if (!archivePath) throw new Error('XPOD_PI_DURABLE_ARCHIVE was not provided');
  return archivePath;
};

physicalTest('desktop packaged context admits an explicit optional library without a bundle seed and loads it offline', async () => {
  const archive = await readFile(physicalArchive());
  const name = modulePackageName('pi-durable', process.platform, process.arch)!;
  const fixture = await desktopFixture();
  try {
    expect(requiredServiceCapabilities()).toEqual(['css', 'api']);
    const transport = fakeRegistry(archive, name, version);
    const store = new ModuleStore({ ...fixture.context, fetch: transport.fetch });
    const installed = await store.install('pi-durable', version);
    expect(installed.version).toBe(version);
    expect((await store.current('pi-durable'))?.version).toBe(version);
    expect(transport.calls).toEqual([
      `https://registry.npmjs.org/${encodeURIComponent(name)}/${version}`,
      transport.tarball,
    ]);

    // The default acquisition path must reuse that verified current record. The
    // offline store never consults its transport, so a global tripwire proves the
    // load makes no registry request at all.
    const tripwire = tripwireFetch();
    try {
      const lease = await acquireModuleLibrary('pi-durable', value => value as { sdkVersion?: string; openPiDurableDevice?: unknown });
      try {
        expect(lease.library.sdkVersion).toBe(expectedPiDurableSdkVersion);
        expect(typeof lease.library.openPiDurableDevice).toBe('function');
      } finally {
        await lease.close();
      }
    } finally {
      tripwire.restore();
    }
    expect(tripwire.calls).toBe(0);
    // The record remains in the OWNED root, not in $HOME or the bundle seed.
    expect(fixture.context.root?.startsWith(fixture.temporary)).toBe(true);
    expect(await readFile(path.join(fixture.context.root!, 'pi-durable', target, 'current.json'), 'utf8')).toContain(version);
  } finally {
    await fixture.restore();
  }
});

physicalTest('a live optional library lease prevents mutation until close', async () => {
  const archive = await readFile(physicalArchive());
  const name = modulePackageName('pi-durable', process.platform, process.arch)!;
  const fixture = await desktopFixture();
  try {
    const transport = fakeRegistry(archive, name, version);
    const installer = new ModuleStore({ ...fixture.context, fetch: transport.fetch });
    await installer.install('pi-durable', version);
    const lease = await acquireModuleLibrary('pi-durable', value => value);
    try {
      const observer = new ModuleStore({ ...fixture.context, fetch: transport.fetch });
      expect(await observer.remove('pi-durable').then(() => null, cause => (cause as { code?: string }).code)).toBe('module_busy');
      // An explicit reinstall is the other mutation and must also wait for the
      // live lease; it fails on the lock before its first registry request.
      expect(await observer.install('pi-durable', version).then(() => null, cause => (cause as { code?: string }).code)).toBe('module_busy');
      expect(transport.calls).toHaveLength(2);
    } finally {
      await lease.close();
    }
    const observer = new ModuleStore({ ...fixture.context, fetch: transport.fetch });
    await observer.remove('pi-durable');
    expect(await observer.current('pi-durable')).toBeUndefined();
  } finally {
    await fixture.restore();
  }
});

physicalTest('missing and corrupted optional current records fail closed offline without a seed fallback', async () => {
  const archive = await readFile(physicalArchive());
  const name = modulePackageName('pi-durable', process.platform, process.arch)!;
  const missing = await desktopFixture();
  try {
    const tripwire = tripwireFetch();
    try {
      const failure = await acquireModuleLibrary('pi-durable', value => value)
        .then(() => null, cause => cause as { code?: string });
      expect(failure?.code).toBe('module_not_staged');
    } finally {
      tripwire.restore();
    }
    expect(tripwire.calls).toBe(0);
  } finally {
    await missing.restore();
  }

  const corrupted = await desktopFixture();
  try {
    const transport = fakeRegistry(archive, name, version);
    const store = new ModuleStore({ ...corrupted.context, fetch: transport.fetch });
    await store.install('pi-durable', version);
    const entry = path.join(corrupted.context.root!, 'pi-durable', target, version, 'package/entry.mjs');
    await chmod(entry, 0o644);
    await writeFile(entry, "export const sdkVersion = 'changed';\n");
    const tripwire = tripwireFetch();
    try {
      const failure = await acquireModuleLibrary('pi-durable', value => value)
        .then(() => null, cause => cause as { code?: string });
      expect(failure?.code).toBe('module_file_changed');
    } finally {
      tripwire.restore();
    }
    expect(tripwire.calls).toBe(0);
  } finally {
    await corrupted.restore();
  }
});

physicalTest('an actual bundle seed keeps precedence and never hides ambiguous or corrupt optional state', async () => {
  const archive = await readFile(physicalArchive());
  const name = modulePackageName('pi-durable', process.platform, process.arch)!;
  const fixture = await desktopFixture();
  try {
    const transport = fakeRegistry(archive, name, version);
    const store = new ModuleStore({ ...fixture.context, fetch: transport.fetch });
    await store.install('pi-durable', version);

    // A present seed wins over the provisioned current record.
    const seeded = '0.0.0-preview.2';
    await writeLibrarySeed(physicalArchive(), fixture.context.seed!, seeded);
    const lease = await acquireModuleLibrary('pi-durable', value => value);
    try {
      expect((await store.current('pi-durable'))?.version).toBe(seeded);
    } finally {
      await lease.close();
    }

    // A second version directory is ambiguous, not a reason to silently reuse
    // the valid current record.
    await writeLibrarySeed(physicalArchive(), fixture.context.seed!, '0.0.0-preview.3');
    const ambiguous = await acquireModuleLibrary('pi-durable', value => value)
      .then(() => null, cause => cause as { code?: string });
    expect(ambiguous?.code).toBe('module_seed_ambiguous');

    // A corrupt seed is reported, and the previous current pointer is untouched.
    const corrupt = await desktopFixture();
    try {
      const corruptTransport = fakeRegistry(archive, name, version);
      const corruptStore = new ModuleStore({ ...corrupt.context, fetch: corruptTransport.fetch });
      await corruptStore.install('pi-durable', version);
      await writeLibrarySeed(physicalArchive(), corrupt.context.seed!, version, "export const sdkVersion = 'changed';\n");
      const failure = await acquireModuleLibrary('pi-durable', value => value)
        .then(() => null, cause => cause as { code?: string });
      expect(failure?.code).toBe('module_file_changed');
      expect((await corruptStore.current('pi-durable'))?.version).toBe(version);
    } finally {
      await corrupt.restore();
    }
  } finally {
    await fixture.restore();
  }
});

physicalTest('bundle-pinned executables still require their seed even when a valid current record exists', async () => {
  const fixture = await desktopFixture();
  try {
    const cssVersion = '0.1.0';
    await writeExecutableSeed(fixture.context.seed!, 'css', cssVersion);
    const store = new ModuleStore(fixture.context);
    expect(await store.run('css', [])).toBe(0);
    expect((await store.current('css'))?.version).toBe(cssVersion);

    // Remove the bundle seed: the owned current record is still valid, but an
    // executable capability must remain bundle-pinned rather than become an
    // optional-library-style fallback.
    await rm(path.join(fixture.context.seed!, 'css'), { recursive: true, force: true });
    const failure = await store.run('css', []).then(() => null, cause => cause as { code?: string });
    expect(failure?.code).toBe('module_not_staged');
    expect((await store.current('css'))?.version).toBe(cssVersion);
  } finally {
    await fixture.restore();
  }
});

physicalTest('explicit module install stays a generic CLI operation with a clear result', async () => {
  const archive = await readFile(physicalArchive());
  const name = modulePackageName('pi-durable', process.platform, process.arch)!;
  const fixture = await desktopFixture();
  const logs: string[] = [];
  const originalLog = console.log;
  try {
    const transport = fakeRegistry(archive, name, version);
    const store = new ModuleStore({ root: path.join(fixture.temporary, 'online-modules'), fetch: transport.fetch });
    console.log = (...values: unknown[]) => { logs.push(values.map(String).join(' ')); };
    await runCli(['module', 'install', 'pi-durable', '--version', version], store);
    expect(transport.calls).toHaveLength(2);
    const result = JSON.parse(logs.join('\n')) as { ok?: unknown; code?: unknown; data?: { id?: unknown; version?: unknown } };
    expect(result.ok).toBe(true);
    expect(result.code).toBe('ok');
    expect(result.data).toMatchObject({ id: 'pi-durable', version });
    expect((await store.current('pi-durable'))?.version).toBe(version);
  } finally {
    console.log = originalLog;
    await fixture.restore();
  }
});

interface DesktopFixture {
  temporary: string;
  context: { root?: string; seed?: string; offline?: boolean };
  restore(): Promise<void>;
}

/** Use the SAME packaged environment helper the desktop runtime child receives. */
async function desktopFixture(): Promise<DesktopFixture> {
  await mkdir(base, { recursive: true });
  const temporary = await mkdtemp(path.join(base, 'desktop-optional-'));
  const environment = packagedModuleEnvironment({
    packaged: true,
    ownedDataRoot: path.join(temporary, 'user-data'),
    resourcesPath: path.join(temporary, 'bundle'),
  });
  const keys = ['XPOD_MODULES_ROOT', 'XPOD_MODULES_SEED', 'XPOD_MODULES_OFFLINE'] as const;
  const previous = keys.map(key => process.env[key]);
  Object.assign(process.env, environment);
  await mkdir(environment.XPOD_MODULES_SEED!, { recursive: true });
  const context = moduleStoreContext();
  return {
    temporary,
    context,
    async restore() {
      keys.forEach((key, index) => {
        if (previous[index] === undefined) delete process.env[key]; else process.env[key] = previous[index];
      });
      await rm(temporary, { recursive: true, force: true });
    },
  };
}

function fakeRegistry(archive: Buffer, name: string, release: string) {
  const calls: string[] = [];
  const metadata = `https://registry.npmjs.org/${encodeURIComponent(name)}/${release}`;
  const tarball = `https://registry.npmjs.org/${encodeURIComponent(name)}.tgz`;
  const integrity = `sha512-${createHash('sha512').update(archive).digest('base64')}`;
  const request = (async (input: string | URL | Request) => {
    const url = input instanceof Request ? input.url : String(input);
    calls.push(url);
    if (url === metadata) return Response.json({ name, version: release, dist: { integrity, tarball } });
    if (url === tarball) return new Response(archive);
    throw new Error('Unexpected registry URL: ' + url);
  }) as typeof fetch;
  return { calls, tarball, fetch: request };
}

function tripwireFetch() {
  const original = globalThis.fetch;
  const state = { calls: 0, restore: () => { globalThis.fetch = original; } };
  globalThis.fetch = (async (input: string | URL | Request) => {
    state.calls++;
    throw new Error('Offline admission attempted network access: ' + String(input));
  }) as typeof fetch;
  return state;
}

async function writeLibrarySeed(archiveFile: string, seed: string, release: string, entrySource?: string): Promise<void> {
  const directory = path.join(seed, 'pi-durable', target, release);
  await mkdir(directory, { recursive: true });
  await extractTar({ file: archiveFile, cwd: directory });
  const manifestPath = path.join(directory, 'package/package.json');
  const pkg = JSON.parse(await readFile(manifestPath, 'utf8')) as { version?: string };
  pkg.version = release;
  await writeFile(manifestPath, JSON.stringify(pkg));
  if (entrySource !== undefined) {
    const entry = path.join(directory, 'package/entry.mjs');
    await chmod(entry, 0o644);
    await writeFile(entry, entrySource);
  }
}

async function writeExecutableSeed(seed: string, id: 'css', release: string): Promise<void> {
  const directory = path.join(seed, id, target, release, 'package');
  await mkdir(directory, { recursive: true });
  const source = 'process.exit(0);\n';
  await writeFile(path.join(directory, 'entry.mjs'), source);
  await chmod(path.join(directory, 'entry.mjs'), 0o644);
  const name = modulePackageName(id, process.platform, process.arch)!;
  const manifest: ModuleManifest = { schemaVersion: 1, id, cliApiVersion: 1, platform: process.platform, arch: process.arch,
    entry: 'entry.mjs', files: [{ path: 'entry.mjs', sha256: createHash('sha256').update(source).digest('hex'),
      size: Buffer.byteLength(source), mode: 0o644 }] };
  await writeFile(path.join(directory, 'package.json'), JSON.stringify({ name, version: release, xpodModule: manifest }));
}


physicalTest('opt-in first use provisions the absent optional library once, then keeps offline acquisition at zero network', async () => {
  const archive = await readFile(physicalArchive());
  const name = modulePackageName('pi-durable', process.platform, process.arch)!;
  const fixture = await desktopFixture();
  try {
    const transport = fakeRegistry(archive, name, version);
    // The REQUIRED services and the seed remain exactly the real desktop shape:
    // the seed is empty here because the production seed only carries CSS/API.
    const before = transport.calls.length;
    const lease = await acquireModuleLibraryFirstUse('pi-durable', value =>
      value as { sdkVersion?: string; openPiDurableDevice?: unknown }, {
      root: fixture.context.root!, version, fetch: transport.fetch,
    });
    try {
      expect(lease.library.sdkVersion).toBe(expectedPiDurableSdkVersion);
      expect(typeof lease.library.openPiDurableDevice).toBe('function');
      // One metadata request plus one archive request, on the SAME owned root.
      expect(transport.calls.slice(before)).toHaveLength(2);
      const installed = await new ModuleStore(fixture.context).current('pi-durable');
      expect(installed?.version).toBe(version);
      expect(installed?.integrity.startsWith('sha512-')).toBe(true);
      // The verified admission holds the lifecycle lock for its lifetime.
      expect(await new ModuleStore(fixture.context).remove('pi-durable')
        .then(() => null, cause => (cause as { code?: string }).code)).toBe('module_busy');
    } finally { await lease.close(); }

    const requestsAfterProvision = transport.calls.length;
    const tripwire = tripwireFetch();
    try {
      // A later verified open is the untouched strict-offline path: zero network.
      const reopened = await acquireModuleLibrary('pi-durable', value =>
        value as { sdkVersion?: string; openPiDurableDevice?: unknown });
      try {
        expect(reopened.library.sdkVersion).toBe(expectedPiDurableSdkVersion);
        expect(typeof reopened.library.openPiDurableDevice).toBe('function');
      } finally { await reopened.close(); }
    } finally { tripwire.restore(); }
    expect(tripwire.calls).toBe(0);
    // First-use after a success does not fetch a second copy either.
    const tripwireAgain = tripwireFetch();
    try {
      const repeated = await acquireModuleLibraryFirstUse('pi-durable', value => value as { sdkVersion?: string }, {
        root: fixture.context.root!, version,
        fetch: (async () => { throw new Error('First use fetched a second copy'); }) as typeof fetch,
      });
      try { expect(repeated.library.sdkVersion).toBe(expectedPiDurableSdkVersion); } finally { await repeated.close(); }
    } finally { tripwireAgain.restore(); }
    expect(tripwireAgain.calls).toBe(0);
    expect(transport.calls.length).toBe(requestsAfterProvision);
  } finally {
    await fixture.restore();
  }
});

physicalTest('opt-in first use retries a failed install and rejects corrupt or incompatible state without replacement', async () => {
  const archive = await readFile(physicalArchive());
  const name = modulePackageName('pi-durable', process.platform, process.arch)!;
  const fixture = await desktopFixture();
  try {
    const transport = fakeRegistry(archive, name, version);
    let denials = 1;
    const flaky = (async (input: string | URL | Request) => {
      const url = input instanceof Request ? input.url : String(input);
      if (denials > 0 && url !== transport.tarball) {
        denials -= 1;
        return new Response(null, { status: 503 });
      }
      return transport.fetch(input);
    }) as typeof fetch;
    const failure = await acquireModuleLibraryFirstUse('pi-durable', value => value, {
      root: fixture.context.root!, version, fetch: flaky,
    }).then(() => null, cause => cause as { code?: string });
    expect(failure?.code).toBe('module_unavailable');
    expect(await new ModuleStore(fixture.context).current('pi-durable')).toBeUndefined();

    // A retry succeeds; the same verified record then cannot be silently replaced
    // and an incompatible module is rejected instead of downgraded.
    const retried = await acquireModuleLibraryFirstUse('pi-durable', value => value as { sdkVersion?: string }, {
      root: fixture.context.root!, version, fetch: transport.fetch,
    });
    try { expect(retried.library.sdkVersion).toBe(expectedPiDurableSdkVersion); } finally { await retried.close(); }
    const requestsAfterSuccess = transport.calls.length;

    const incompatible = await acquireModuleLibraryFirstUse('pi-durable', value => {
      if ((value as { sdkVersion?: string }).sdkVersion !== '9.9.9') throw new Error('Incompatible Pi durable device module');
      return value;
    }, { root: fixture.context.root!, version, fetch: transport.fetch })
      .then(() => null, cause => cause as Error);
    expect(String(incompatible)).toContain('Incompatible Pi durable device module');
    expect(transport.calls.length).toBe(requestsAfterSuccess);

    // Corrupting the verified current record must keep its error and trigger no
    // replacement download.
    const current = await new ModuleStore(fixture.context).current('pi-durable');
    expect(current).toBeDefined();
    const entry = path.join(fixture.context.root!, 'pi-durable', target, version, 'package/entry.mjs');
    await chmod(entry, 0o644);
    await writeFile(entry, "export const sdkVersion = 'changed';\n");
    const corrupt = await acquireModuleLibraryFirstUse('pi-durable', value => value, {
      root: fixture.context.root!, version, fetch: transport.fetch,
    }).then(() => null, cause => cause as { code?: string });
    expect(corrupt?.code).toBe('module_file_changed');
    expect(transport.calls.length).toBe(requestsAfterSuccess);
  } finally {
    await fixture.restore();
  }
});

physicalTest('opt-in first use shares one physical admission across distinct consumer validators', async () => {
  const archive = await readFile(physicalArchive());
  const name = modulePackageName('pi-durable', process.platform, process.arch)!;
  const fixture = await desktopFixture();
  try {
    const transport = fakeRegistry(archive, name, version);
    const before = transport.calls.length;
    const validate = (value: unknown) => {
      const exports = value as { sdkVersion?: string; openPiDurableDevice?: unknown };
      if (exports.sdkVersion !== expectedPiDurableSdkVersion || typeof exports.openPiDurableDevice !== 'function') {
        throw new Error('Incompatible Pi durable device module');
      }
      return exports;
    };
    const [device, versionOnly] = await Promise.all([
      acquireModuleLibraryFirstUse('pi-durable', validate, {
        root: fixture.context.root!, version, fetch: transport.fetch,
      }),
      // A DIFFERENT consumer project selects only what it needs from the same
      // verified exports; it must not receive the first consumer's result.
      acquireModuleLibraryFirstUse('pi-durable', value => {
        const exports = validate(value);
        return { sdkVersion: exports.sdkVersion };
      }, { root: fixture.context.root!, version, fetch: transport.fetch }),
    ]);
    try {
      // Two consumers, one metadata + archive pair and two independent results.
      expect(transport.calls.slice(before)).toHaveLength(2);
      expect(device.library.sdkVersion).toBe(expectedPiDurableSdkVersion);
      expect(typeof device.library.openPiDurableDevice).toBe('function');
      expect(versionOnly.library).toEqual({ sdkVersion: expectedPiDurableSdkVersion });
    } finally {
      await device.close();
      await versionOnly.close();
    }
  } finally {
    await fixture.restore();
  }
});
