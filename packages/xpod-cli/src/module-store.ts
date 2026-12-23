import { createHash, timingSafeEqual } from 'node:crypto';
import { constants as fsConstants, createReadStream } from 'node:fs';
import { spawn } from 'node:child_process';
import { constants, homedir } from 'node:os';
import path from 'node:path';
import { access, chmod, copyFile, lstat, mkdir, mkdtemp, open, readFile, readdir, readlink, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { t as listTar, x as extractTar } from 'tar';
import { CliCommandError } from './lib/output';
import {
  MODULE_ANY_PLATFORM, MODULE_API_VERSION, MODULE_DEPENDENCY_INSTALL_ARGS, MODULE_VERSION_PATTERN as VERSION,
  moduleDefinition, moduleIsCrossPlatform, modulePackageName, moduleTarget,
  type ModuleId,
} from './module-catalog';
import { createModuleInstallDiagnostics, type ModuleInstallDiagnosticObserver,
  type ModuleInstallDiagnostics } from './module-install-diagnostics';
import { checkInventoryFiles } from './module-inventory-workers';
import { withModuleOwnedLock, type ModuleLockMode } from './module-owned-lock';

const DEFAULT_REGISTRY = 'https://registry.npmjs.org';

/**
 * The registry modules come from: npm's own `registry` setting (which Bun also reads
 * for the dependency install), else npmjs. A mirror or a release-candidate registry
 * therefore needs no Xpod setting. Plain http is accepted only on loopback.
 */
export function moduleRegistry(env: NodeJS.ProcessEnv = process.env): string {
  const configured = env.NPM_CONFIG_REGISTRY || env.npm_config_registry;
  if (!configured) return DEFAULT_REGISTRY;
  let url: URL;
  try { url = new URL(configured); } catch { throw error('module_registry_invalid', 'The npm registry setting is not a URL.'); }
  const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
  if (!(url.protocol === 'https:' || (url.protocol === 'http:' && loopback)) || url.username || url.password || url.search || url.hash) {
    throw error('module_registry_invalid', 'The npm registry must be https (http only on loopback) without credentials.');
  }
  return url.href.replace(/\/+$/, '');
}
/** Prefix for a seed import identity: the packaged package.json digest. */
const SEED_INTEGRITY_PREFIX = 'seed-package-sha256-';
/** Fixed global file-copy fanout for seed staging. Not user-configurable. */
const SEED_COPY_CONCURRENCY = 8;
const safePath = (name: unknown): name is string => typeof name === 'string' && name.length > 0 && !name.includes('\\') && !path.isAbsolute(name)
  && name.split('/').every(part => part && part !== '.' && part !== '..');
const error = (code: string, message: string) => new CliCommandError(code, message);
/** Bounds of a registry archive. */
const ARCHIVE_ENTRY_LIMIT = 50_000;
const ARCHIVE_EXPANDED_LIMIT = 2 * 1024 * 1024 * 1024;
async function archiveMembersSafe(file: string, accept: (name: string) => boolean): Promise<boolean> {
  let expanded = 0; let entries = 0; let safe = true;
  await listTar({ file, strict: true, onReadEntry: entry => {
    const name = entry.path.replace(/\/$/, '');
    if (!safePath(name) || !accept(name) || !['File', 'Directory'].includes(entry.type)
      || ++entries > ARCHIVE_ENTRY_LIMIT || (expanded += entry.size) > ARCHIVE_EXPANDED_LIMIT) safe = false;
  } });
  return safe;
}
/** A host-built package matches its host; a cross-platform module may declare `any`. */
function platformMatches(manifest: ModuleManifest, host: { id: string; platform: string; arch: string }): boolean {
  if (manifest.platform === host.platform && manifest.arch === host.arch) return true;
  return moduleIsCrossPlatform(host.id) && manifest.platform === MODULE_ANY_PLATFORM && manifest.arch === MODULE_ANY_PLATFORM;
}
/** The dependency installer: this process when it is Bun, otherwise Bun on PATH. */
async function bunExecutable(): Promise<string> {
  if (process.versions.bun) return process.execPath;
  for (const directory of (process.env.PATH ?? '').split(path.delimiter)) {
    if (!directory || !path.isAbsolute(directory)) continue;
    const candidate = path.join(directory, 'bun');
    try { await access(candidate, fsConstants.X_OK); return await realpath(candidate); } catch { /* next */ }
  }
  throw error('module_installer_missing', 'Installing this module needs Bun (https://bun.sh).');
}
/**
 * When running from a Bun compiled standalone binary, spawning `process.execPath`
 * re-enters the bundled CLI entrypoint unless `BUN_BE_BUN=1` is set in the child env.
 */
export function embeddedBunChildEnv(baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return process.versions.bun ? { ...baseEnv, BUN_BE_BUN: '1' } : baseEnv;
}

async function installDependencies(packageDirectory: string): Promise<void> {
  const executable = await bunExecutable();
  await new Promise<void>((resolve, reject) => {
    const child = spawn(executable, [...MODULE_DEPENDENCY_INSTALL_ARGS], { cwd: packageDirectory, env: embeddedBunChildEnv(process.env), stdio: ['ignore', 'ignore', 'pipe'] });
    let tail = '';
    child.stderr.on('data', (chunk: Buffer) => { tail = (tail + chunk.toString()).slice(-4096); });
    const timer = setTimeout(() => child.kill('SIGKILL'), 15 * 60_000);
    child.once('error', cause => { clearTimeout(timer); reject(cause); });
    child.once('close', (code, signal) => {
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject(error('module_dependencies_failed', `Module dependency installation failed (${signal ?? code}): ${tail.trim().split('\n').slice(-3).join(' ')}`));
    });
  });
}
/** Record every installed dependency file and the installer's bin links; links must stay inside the package. */
async function dependencyInventory(directory: string): Promise<DependencyInventory> {
  const packageDirectory = path.join(directory, 'package');
  const inventory: DependencyInventory = { schemaVersion: 1, files: [], links: [] };
  const visit = async (relative: string): Promise<void> => {
    for (const entry of await readdir(path.join(packageDirectory, relative), { withFileTypes: true })) {
      const name = `${relative}/${entry.name}`; const absolute = path.join(packageDirectory, name);
      if (entry.isSymbolicLink()) {
        inventory.links.push({ path: name, target: await readlink(absolute) });
      } else if (entry.isDirectory()) await visit(name);
      else if (entry.isFile()) {
        const stat = await lstat(absolute);
        inventory.files.push({ path: name, sha256: await fileDigest(absolute), size: stat.size, mode: stat.mode & 0o777 });
      } else throw error('module_dependencies_invalid', 'Installed dependencies contain an unsupported entry.');
    }
  };
  await visit(DEPENDENCY_ROOT);
  for (const link of inventory.links) await assertContainedLink(packageDirectory, link);
  inventory.files.sort((a, b) => a.path.localeCompare(b.path)); inventory.links.sort((a, b) => a.path.localeCompare(b.path));
  return inventory;
}
async function assertContainedLink(packageDirectory: string, link: { path: string; target: string }): Promise<void> {
  if (!BIN_LINK.test(link.path) || path.isAbsolute(link.target)) throw error('module_link_rejected', 'Module artifacts cannot contain links.');
  const resolved = await realpath(path.join(packageDirectory, link.path)).catch(() => '');
  const base = await realpath(packageDirectory);
  if (!resolved.startsWith(base + path.sep) || !(await lstat(resolved)).isFile()) throw error('module_link_rejected', 'Module artifacts cannot contain links.');
}
async function fileDigest(filename: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(filename)) hash.update(chunk);
  return hash.digest('hex');
}
export interface ModuleManifest {
  schemaVersion: 1; id: ModuleId; cliApiVersion: number; platform: string; arch: string; entry: string;
  files: { path: string; sha256: string; size: number; mode: number }[];
  /** Present when dependencies are installed from the shipped lockfile (docs/module-publication-v2.md §10). */
  install?: { lockfile: string };
}
/** Local record of an installed dependency tree: every file, plus the bin links the installer creates. */
interface DependencyInventory {
  schemaVersion: 1;
  files: { path: string; sha256: string; size: number; mode: number }[];
  links: { path: string; target: string }[];
}
/** Lives beside `package/`, so it is never part of the published inventory. */
const DEPENDENCY_INVENTORY = '.xpod-dependencies.json';
const DEPENDENCY_ROOT = 'node_modules';
const BIN_LINK = /^(?:node_modules\/(?:@[^/]+\/)?[^/]+\/)*node_modules\/\.bin\/[^/]+$/u;
export interface InstalledModule {
  id: ModuleId; package: string; version: string;
  /**
   * Identity of where these bytes came from, never a claim we cannot support:
   * `sha512-…` = the producer archive integrity (registry install), or
   * `seed-package-sha256-…` = the sha256 of the packaged `package.json` whose
   * `xpodModule` inventory binds every file (seed import). Both are computed
   * from bytes we actually read.
   */
  integrity: string;
  platform: string; arch: string;
  /** sha256 of the installed `package.json`; always the authority for verify(). */
  manifestSha256: string;
  /** sha256 of the local dependency inventory, for modules that install dependencies. */
  dependencyInventorySha256?: string;
}
export interface StoreOptions {
  root?: string; platform?: string; arch?: string; fetch?: typeof fetch;
  /** Registry base URL; defaults to `moduleRegistry()`. */
  registry?: string;
  /** Read-only seed of packaged module artifacts shipped beside the runtime. */
  seed?: string;
  /** Packaged runtime: capabilities must already be present in `root`. */
  offline?: boolean;
}
export interface AdmittedModule {
  readonly installed: InstalledModule;
  readonly entry: string;
  readonly cwd: string;
}

/** Self-contained artifacts; installation never executes package lifecycle scripts. */
export class ModuleStore {
  public readonly root: string;
  private readonly platform: string;
  private readonly arch: string;
  private readonly request: typeof fetch;
  private readonly registry: string;
  /** Read-only packaged seed; import source only, never written to. */
  private readonly seed?: string;
  /** Offline runtime: never fall back to a registry download. */
  private readonly offline: boolean;
  public constructor(options: StoreOptions = {}) {
    // A packaged desktop passes its OWNED mutable root plus the read-only seed it
    // shipped with; nothing is ever written under the real HOME.
    this.root = path.resolve(options.root ?? path.join(homedir(), '.xpod', 'modules'));
    this.seed = options.seed === undefined ? undefined : path.resolve(options.seed);
    this.offline = options.offline === true;
    this.platform = options.platform ?? process.platform;
    this.arch = options.arch ?? process.arch;
    this.request = options.fetch ?? fetch;
    this.registry = options.registry ?? moduleRegistry();
  }
  private definition(id: string) {
    const row = moduleDefinition(id);
    if (!row) throw error('module_unknown', `Unknown module: ${id}`);
    if (!moduleTarget(this.platform, this.arch)) {
      throw error('module_platform_unsupported', 'Capability modules currently support macOS/Linux on arm64/x64.');
    }
    return row;
  }
  private directory(row: InstalledModule): string {
    const definition = this.definition(row.id);
    if (!VERSION.test(row.version) || row.package !== modulePackageName(definition.id, this.platform, this.arch)
      || row.platform !== this.platform || row.arch !== this.arch) throw error('module_binding_invalid', 'Installed module identity is invalid.');
    const seeded = row.integrity.startsWith(SEED_INTEGRITY_PREFIX);
    if (seeded && (!/^[a-f0-9]{64}$/.test(row.manifestSha256)
      || row.integrity !== `${SEED_INTEGRITY_PREFIX}${row.manifestSha256}`)) {
      throw error('module_binding_invalid', 'Packaged module identity is invalid.');
    }
    // Two bundles can carry different bytes with the same package version. Keep
    // both immutable trees; only their current pointer changes after admission.
    const root = seeded ? path.join(this.root, 'packaged', row.manifestSha256) : this.root;
    return path.join(this.moduleDirectory(root, definition), row.version);
  }
  private moduleDirectory(root: string, definition: NonNullable<ReturnType<typeof moduleDefinition>>): string {
    const name = 'storeDirectory' in definition ? definition.storeDirectory : definition.id;
    return path.join(root, name, `${this.platform}-${this.arch}`);
  }
  private pointer(id: ModuleId) { return path.join(this.moduleDirectory(this.root, this.definition(id)), 'current.json'); }
  /** `pending` checks a staged package whose declared dependencies are not installed yet. */
  private async verify(directory: string, row: InstalledModule, diagnostics = createModuleInstallDiagnostics(),
    dependencies: 'installed' | 'pending' = 'installed'): Promise<ModuleManifest> {
    const manifest = await diagnostics.run('verify-manifest', async () => {
      const source = await readFile(path.join(directory, 'package', 'package.json'));
      if (createHash('sha256').update(source).digest('hex') !== row.manifestSha256) throw error('module_manifest_changed', 'Installed module manifest changed.');
      const pkg = JSON.parse(source.toString()); const manifest: ModuleManifest = pkg.xpodModule;
      if (pkg.name !== row.package || pkg.version !== row.version || manifest?.schemaVersion !== 1
        || manifest.id !== row.id || manifest.cliApiVersion !== MODULE_API_VERSION || !platformMatches(manifest, row)
        || !safePath(manifest.entry) || !manifest.entry.endsWith('.mjs') || !Array.isArray(manifest.files) || !manifest.files.length) throw error('module_contract_invalid', 'Module is incompatible with this CLI or platform.');
      return manifest;
    });
    const names = new Set<string>();
    await diagnostics.run('verify-files', async () => {
      for (const file of manifest.files) {
        if (!file || !safePath(file.path) || file.path === 'package.json' || names.has(file.path) || !/^[a-f0-9]{64}$/.test(file.sha256)
          || !Number.isSafeInteger(file.size) || file.size < 0 || ![0o644, 0o755].includes(file.mode)) throw error('module_inventory_invalid', 'Module file inventory is invalid.');
        names.add(file.path);
      }
      if (!names.has(manifest.entry)) throw error('module_entry_unbound', 'Module entry is missing from its inventory.');
      if (manifest.install !== undefined && (!manifest.install || manifest.install.lockfile !== 'bun.lock' || !names.has(manifest.install.lockfile))) {
        throw error('module_inventory_invalid', 'Module dependency declaration is invalid.');
      }
      await checkInventoryFiles(manifest.files, async file => {
        const absolute = path.join(directory, 'package', file.path); const stat = await lstat(absolute);
        if (!stat.isFile() || stat.isSymbolicLink() || stat.size !== file.size || (stat.mode & 0o777) !== file.mode
          || await fileDigest(absolute) !== file.sha256) throw error('module_file_changed', 'Installed module contents changed.');
      });
    });
    const links = new Map<string, string>();
    if (manifest.install && dependencies === 'installed') await diagnostics.run('verify-dependencies', async () => {
      const bytes = await readFile(path.join(directory, DEPENDENCY_INVENTORY)).catch(() => undefined);
      if (!bytes || !row.dependencyInventorySha256 || createHash('sha256').update(bytes).digest('hex') !== row.dependencyInventorySha256) {
        throw error('module_dependencies_changed', 'Installed module dependencies changed.');
      }
      const inventory: DependencyInventory = JSON.parse(bytes.toString());
      if (inventory.schemaVersion !== 1 || !Array.isArray(inventory.files) || !Array.isArray(inventory.links)) throw error('module_dependencies_changed', 'Installed module dependencies changed.');
      for (const file of inventory.files) {
        if (!safePath(file.path) || !file.path.startsWith(`${DEPENDENCY_ROOT}/`) || names.has(file.path) || !/^[a-f0-9]{64}$/.test(file.sha256)) {
          throw error('module_dependencies_changed', 'Installed module dependencies changed.');
        }
        names.add(file.path);
      }
      await checkInventoryFiles(inventory.files, async file => {
        const absolute = path.join(directory, 'package', file.path); const stat = await lstat(absolute);
        if (!stat.isFile() || stat.size !== file.size || (stat.mode & 0o777) !== file.mode || await fileDigest(absolute) !== file.sha256) {
          throw error('module_dependencies_changed', 'Installed module dependencies changed.');
        }
      });
      for (const link of inventory.links) {
        if (!safePath(link.path) || await readlink(path.join(directory, 'package', link.path)).catch(() => undefined) !== link.target) {
          throw error('module_dependencies_changed', 'Installed module dependencies changed.');
        }
        await assertContainedLink(path.join(directory, 'package'), link);
        links.set(link.path, link.target);
      }
    });
    const visit = async (relative = ''): Promise<void> => {
      for (const entry of await readdir(path.join(directory, 'package', relative), { withFileTypes: true })) {
        const name = relative ? `${relative}/${entry.name}` : entry.name;
        if (entry.isSymbolicLink()) { if (links.has(name)) continue; throw error('module_link_rejected', 'Module artifacts cannot contain links.'); }
        if (entry.isDirectory()) await visit(name);
        else if (!entry.isFile() || (name !== 'package.json' && !names.has(name))) throw error('module_inventory_invalid', 'Module contains an unbound file.');
      }
    };
    await diagnostics.run('verify-walk', () => visit()); return manifest;
  }
  /**
   * The ONE strict pointer reader: JSON record, binding/id check, and the SAME
   * verifier as admission. Callers decide whether a lifecycle lock is held; the
   * returned manifest is scoped to that call and is never cached across unlock.
   */
  private async verifiedCurrent(id: string): Promise<{ row: InstalledModule; manifest: ModuleManifest } | undefined> {
    const definition = this.definition(id); let source;
    try { source = await readFile(this.pointer(definition.id), 'utf8'); }
    catch (cause) { if ((cause as NodeJS.ErrnoException).code === 'ENOENT') return; throw cause; }
    const row: InstalledModule = JSON.parse(source);
    if (row.id !== definition.id) throw error('module_binding_invalid', 'Module selection is invalid.');
    const manifest = await this.verify(this.directory(row), row);
    return { row, manifest };
  }
  public async current(id: string): Promise<InstalledModule | undefined> {
    return (await this.verifiedCurrent(id))?.row;
  }
  private async withLock<T>(id: ModuleId, mode: ModuleLockMode, action: () => Promise<T>): Promise<T> {
    await mkdir(this.root, { recursive: true, mode: 0o700 });
    const lock = path.join(this.root, `${id}-${this.platform}-${this.arch}.lock`);
    return withModuleOwnedLock(lock, action, mode);
  }
  public async install(id: string, version = 'latest', onDiagnostic?: ModuleInstallDiagnosticObserver): Promise<InstalledModule> {
    const diagnostics = createModuleInstallDiagnostics(onDiagnostic);
    const definition = this.definition(id);
    if (version !== 'latest' && !VERSION.test(version)) throw error('module_version_invalid', 'Use an exact module version or latest.');
    const lockFinished = diagnostics.start('lock-acquire');
    try { return await this.withLock(definition.id, 'change', async () => {
      lockFinished('completed');
      return this.installLocked(definition, version, diagnostics);
    }); } catch (cause) { lockFinished('failed'); throw cause; }
  }
  /**
   * Install ONLY when the owned root has no verified current record, with the
   * absence check and the installation under ONE already-held lifecycle lock.
   *
   * The explicit CLI `install` above remains an unconditional replacement. This
   * entry exists for authorized first use: two callers that both observed absence
   * cannot both download. The first commits inside the lock; the second either
   * verifies the committed record (created=false, zero requests) or, if it
   * overlaps the zero-wait lock, reports `module_busy` exactly like every other
   * concurrent lifecycle operation. A corrupt current record still fails closed
   * through the shared verifier and is never replaced.
   */
  public async installIfAbsent(id: string, version = 'latest', onDiagnostic?: ModuleInstallDiagnosticObserver): Promise<{ installed: InstalledModule; created: boolean }> {
    const diagnostics = createModuleInstallDiagnostics(onDiagnostic);
    const definition = this.definition(id);
    if (version !== 'latest' && !VERSION.test(version)) throw error('module_version_invalid', 'Use an exact module version or latest.');
    const lockFinished = diagnostics.start('lock-acquire');
    try { return await this.withLock(definition.id, 'change', async () => {
      lockFinished('completed');
      const existing = await this.verifiedCurrent(definition.id);
      if (existing) return { installed: existing.row, created: false };
      return { installed: await this.installLocked(definition, version, diagnostics), created: true };
    }); } catch (cause) { lockFinished('failed'); throw cause; }
  }
  /** The canonical install body; the caller already holds the module lock. */
  private async installLocked(definition: NonNullable<ReturnType<typeof moduleDefinition>>, version: string,
    diagnostics: ModuleInstallDiagnostics): Promise<InstalledModule> {
    const packageName = modulePackageName(definition.id, this.platform, this.arch)!;
    const metadata = await diagnostics.run('metadata', async () => {
      const response = await this.request(`${this.registry}/${encodeURIComponent(packageName)}/${version}`, { signal: AbortSignal.timeout(30_000), redirect: 'error' });
      if (!response.ok) throw error('module_unavailable', `Module ${definition.id} is unavailable (${response.status}).`);
      const metadata = await response.json() as { name: string; version: string; dist: { integrity: string; tarball: string } };
      if (metadata.name !== packageName || !VERSION.test(metadata.version) || (version !== 'latest' && metadata.version !== version)
        || !/^sha512-[A-Za-z0-9+/]{86}==$/.test(metadata.dist?.integrity || '')) throw error('module_metadata_invalid', 'Module registry identity or integrity is invalid.');
      const url = new URL(metadata.dist.tarball);
      if (url.origin !== new URL(this.registry).origin || url.username || url.password) throw error('module_origin_invalid', 'Module download must come from the configured npm registry.');
      return metadata;
    });
    const url = new URL(metadata.dist.tarball);
    const parent = this.moduleDirectory(this.root, definition); await mkdir(parent, { recursive: true, mode: 0o700 });
    const stage = await mkdtemp(path.join(parent, '.install-'));
    let primaryError: unknown;
    let failed = false;
    try {
      const tarball = path.join(stage, 'module.tgz');
      await diagnostics.run('archive-download-hash', async () => {
        const archive = await this.request(url, { signal: AbortSignal.timeout(120_000), redirect: 'error' });
        if (!archive.ok || !archive.body) throw error('module_download_failed', 'Module archive download failed.');
        const handle = await open(tarball, 'wx', 0o600);
        const hasher = createHash('sha512'); let size = 0;
        try {
          for await (const chunk of archive.body as unknown as AsyncIterable<Uint8Array>) {
            size += chunk.length; if (size > 512 * 1024 * 1024) throw error('module_archive_too_large', 'Module archive exceeds the supported size.');
            hasher.update(chunk); await handle.writeFile(chunk);
          }
        } finally { await handle.close(); }
        const digest = hasher.digest(); const expected = Buffer.from(metadata.dist.integrity.slice(7), 'base64');
        if (expected.length !== digest.length || !timingSafeEqual(digest, expected)) throw error('module_integrity_failed', 'Module archive integrity check failed.');
      });
      await diagnostics.run('archive-scan', async () => {
        if (!await archiveMembersSafe(tarball, name => name.split('/')[0] === 'package')) {
          throw error('module_archive_invalid', 'Module archive has unsafe or unsupported members.');
        }
      });
      // Installation precedes service startup. The public synchronous extractor
      // uses bounded reads and closes every write before returning or throwing.
      await diagnostics.run('archive-extract', () => extractTar({ file: tarball, cwd: stage, strict: true, noChmod: false, noMtime: true, sync: true }));
      await rm(tarball);
      // Registry copies may pack their files into one inner archive; restore the
      // published layout before the unchanged inventory verification binds them.
      const row = await diagnostics.run('manifest-modes', async () => {
        const source = await readFile(path.join(stage, 'package/package.json'));
        const row: InstalledModule = { id: definition.id, package: packageName, version: metadata.version, integrity: metadata.dist.integrity,
          platform: this.platform, arch: this.arch, manifestSha256: createHash('sha256').update(source).digest('hex') };
        // Normalize only declared file modes; never execute an installation script.
        const manifest: ModuleManifest = JSON.parse(source.toString()).xpodModule;
        if (Array.isArray(manifest?.files)) for (const file of manifest.files) {
          if (!file || !safePath(file.path) || ![0o644, 0o755].includes(file.mode)) throw error('module_inventory_invalid', 'Module file permissions are invalid.');
          await chmod(path.join(stage, 'package', file.path), file.mode);
        }
        return row;
      });
      const staged = await this.verify(stage, row, diagnostics, 'pending');
      if (staged.install) {
        await diagnostics.run('dependency-install', () => installDependencies(path.join(stage, 'package')));
        row.dependencyInventorySha256 = await diagnostics.run('dependency-inventory', async () => {
          const bytes = Buffer.from(JSON.stringify(await dependencyInventory(stage)));
          await writeFile(path.join(stage, DEPENDENCY_INVENTORY), bytes, { mode: 0o600 });
          return createHash('sha256').update(bytes).digest('hex');
        });
        await this.verify(stage, row, diagnostics);
      }
      const destination = this.directory(row);
      let destinationNeedsPublish = false;
      try { await lstat(destination); await this.verify(destination, row, diagnostics); }
      catch (cause) { if ((cause as NodeJS.ErrnoException).code !== 'ENOENT') throw cause; destinationNeedsPublish = true; }
      await diagnostics.run('publish', async () => {
        if (destinationNeedsPublish) await rename(stage, destination);
        const pending = `${this.pointer(definition.id)}.tmp`; await writeFile(pending, JSON.stringify(row), { mode: 0o600 }); await rename(pending, this.pointer(definition.id));
      });
      return row;
    } catch (cause) {
      failed = true; primaryError = cause; throw cause;
    } finally {
      try { await diagnostics.run('cleanup', () => rm(stage, { recursive: true, force: true })); }
      catch (cleanupError) {
        if (failed) throw new AggregateError([primaryError, cleanupError],
          `Module installation failed (${primaryError instanceof Error ? primaryError.message : String(primaryError)}); staging cleanup failed (${String(cleanupError)})`);
        throw cleanupError;
      }
    }
  }
  public async remove(id: string): Promise<void> {
    const definition = this.definition(id);
    await this.withLock(definition.id, 'change', async () => { await rm(path.dirname(this.pointer(definition.id)), { recursive: true, force: true }); });
  }
  /**
   * Resolve the ONE authoritative packaged artifact for a capability.
   *
   * The bundle must carry exactly one version directory per capability; more than
   * one is an ambiguous build (never "pick the newest"), and the version itself is
   * whatever the packaged manifest declares — we do not synthesise or compare it.
   */
  private async seedSource(id: ModuleId): Promise<{ from: string; version: string; manifestSha256: string } | undefined> {
    if (!this.seed) return undefined;
    const packageName = modulePackageName(id, this.platform, this.arch);
    if (!packageName) return undefined;
    const parent = path.join(this.seed, id, `${this.platform}-${this.arch}`);
    let versions: string[];
    try {
      versions = (await readdir(parent, { withFileTypes: true }))
        .filter(entry => entry.isDirectory() && VERSION.test(entry.name))
        .map(entry => entry.name);
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw cause;
    }
    if (!versions.length) return undefined;
    if (versions.length !== 1) throw error('module_seed_ambiguous', 'Packaged seed carries more than one version of a capability.');
    const version = versions[0]!;
    const from = path.join(parent, version);
    let manifestSource: Buffer;
    try { manifestSource = await readFile(path.join(from, 'package', 'package.json')); }
    catch (cause) { if ((cause as NodeJS.ErrnoException).code === 'ENOENT') throw error('module_seed_invalid', 'Packaged seed capability has no manifest.'); throw cause; }
    const pkg = JSON.parse(manifestSource.toString()) as { name?: unknown; version?: unknown; xpodModule?: ModuleManifest };
    const manifest = pkg.xpodModule;
    if (pkg.name !== packageName || pkg.version !== version || !manifest || manifest.id !== id
      || !platformMatches(manifest, { id, platform: this.platform, arch: this.arch })) {
      throw error('module_seed_invalid', 'Packaged seed manifest does not describe this capability.');
    }
    // Identity derived from bytes we read, not from a guess about provenance.
    return { from, version, manifestSha256: createHash('sha256').update(manifestSource).digest('hex') };
  }

  /**
   * The exact registry version a packaged seed pins for a capability it does not carry
   * (`<seed>/pins.json`, `{ "modules": { "<id>": "<version>" } }`). A packaged runtime
   * never resolves `latest`: a module is either in the seed or pinned to one version.
   */
  private async seedPin(id: ModuleId): Promise<string | undefined> {
    if (!this.seed) return undefined;
    let source: string;
    try { source = await readFile(path.join(this.seed, 'pins.json'), 'utf8'); }
    catch (cause) { if ((cause as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw cause; }
    const pins = (JSON.parse(source) as { modules?: Record<string, unknown> }).modules;
    const version = pins?.[id];
    if (version === undefined) return undefined;
    if (typeof version !== 'string' || !VERSION.test(version)) throw error('module_seed_invalid', 'Packaged seed pins an invalid module version.');
    if (await this.seedSource(id)) throw error('module_seed_ambiguous', 'Packaged seed both carries and pins a capability.');
    return version;
  }

  /**
   * Import ONE packaged capability while its real lifecycle lock is ALREADY held.
   *
   * Returns the verified manifest together with the row. That manifest is valid
   * only inside this lock callback: it is either the verifier's result for the
   * exact staged tree just renamed into place, or a fresh verification of an
   * existing destination. Callers must not return it across unlock.
   */
  private async seedAdmitLocked(id: ModuleId): Promise<{ row: InstalledModule; manifest: ModuleManifest } | undefined> {
    const source = await this.seedSource(id);
    if (!source) {
      // The packaged seed intentionally carries only the REQUIRED services. An
      // optional library explicitly provisioned into the OWNED root is still a
      // trusted current record: reuse the same strict pointer verifier and the
      // caller's lifecycle lock instead of treating absence from the bundle as
      // absence from the runtime. Executable services remain bundle-pinned, so
      // their current records never substitute for a missing seed. A present but
      // ambiguous/corrupt seed still throws above and is never hidden here.
      if (this.definition(id).kind !== 'library') return undefined;
      return this.verifiedCurrent(id);
    }
    const packageName = modulePackageName(id, this.platform, this.arch)!;
    const row: InstalledModule = {
      id, package: packageName, version: source.version, platform: this.platform, arch: this.arch,
      // Honest identity: the digest of the packaged manifest that binds the tree.
      integrity: `${SEED_INTEGRITY_PREFIX}${source.manifestSha256}`,
      manifestSha256: source.manifestSha256,
    };
    const destination = this.directory(row);
    // Keep the old strict read + SAME verify before deciding to replace: a
    // corrupted warm tree is reported, never silently healed by a re-import.
    const existing = await this.verifiedCurrent(id);
    if (existing && existing.row.version === row.version && existing.row.manifestSha256 === row.manifestSha256) return existing;
    const parent = path.dirname(destination);
    await mkdir(parent, { recursive: true, mode: 0o700 });
    const stage = await mkdtemp(path.join(parent, '.seed-'));
    let primaryError: unknown;
    let failed = false;
    try {
      const from = path.join(source.from, 'package');
      const staged = path.join(stage, 'package');
      await mkdir(staged, { recursive: true, mode: 0o700 });
      // Walk first, mutate second: the walk only validates member kinds and
      // records canonical work items, so directory creation always precedes the
      // files that live in them and no task can race a parent mkdir.
      const copied: { target: string; relative: string }[] = [];
      const directories: string[] = [];
      const files: { source: string; target: string; relative: string }[] = [];
      const walk = async (relative = ''): Promise<void> => {
        for (const entry of await readdir(path.join(from, relative), { withFileTypes: true })) {
          const name = relative ? `${relative}/${entry.name}` : entry.name;
          const target = path.join(staged, name);
          if (entry.isSymbolicLink()) throw error('module_link_rejected', 'Module artifacts cannot contain links.');
          if (entry.isDirectory()) { directories.push(target); await walk(name); }
          else if (entry.isFile()) files.push({ source: path.join(from, name), target, relative: name });
          else throw error('module_inventory_invalid', 'Module contains an unsupported member.');
        }
      };
      const copy = async (): Promise<void> => {
        await walk();
        for (const directory of directories) await mkdir(directory, { recursive: true, mode: 0o700 });
        // The SAME bounded fanout primitive that verifies inventory, at a higher
        // explicit bound. It is a single flat list, so the bound is global for the
        // module and cannot multiply with tree depth. A failure stops scheduling
        // and drains every started copy before the throw, so cleanup never races
        // one. The private mkdtemp stage is 0700, so a copy is only visible to its
        // owner. COPYFILE_FICLONE stays opportunistic (never FORCE) and EXCL keeps
        // the existing no-overwrite guarantee. No intermediate per-file chmod is
        // needed: the manifest's exact mode is applied once below and fully
        // verified against the same manifest.
        await checkInventoryFiles(files, async file => {
          await copyFile(file.source, file.target, fsConstants.COPYFILE_EXCL | fsConstants.COPYFILE_FICLONE);
          copied.push({ target: file.target, relative: file.relative });
        }, SEED_COPY_CONCURRENCY);
      };
      await copy();
      // Apply the manifest's declared modes BEFORE verify(): verify compares the
      // on-disk mode against the manifest, so correcting afterwards is too late.
      const pkg = JSON.parse(await readFile(path.join(stage, 'package', 'package.json'), 'utf8')) as { xpodModule?: ModuleManifest };
      const declared = pkg.xpodModule;
      if (!declared || !Array.isArray(declared.files)) throw error('module_inventory_invalid', 'Module manifest inventory is missing.');
      const modes = new Map<string, number>();
      for (const file of declared.files) {
        if (!file || !safePath(file.path) || ![0o644, 0o755].includes(file.mode) || modes.has(file.path)) {
          throw error('module_inventory_invalid', 'Module file permissions are invalid.');
        }
        modes.set(file.path, file.mode);
      }
      for (const entry of copied) {
        const mode = entry.relative === 'package.json' ? 0o644 : modes.get(entry.relative);
        if (mode === undefined) throw error('module_inventory_invalid', 'Module contains an unbound file.');
        await chmod(entry.target, mode);
      }
      // The SAME verifier as a registry install; no second validator.
      const stagedManifest = await this.verify(stage, row);
      // A prior import may have published these exact bytes before its pointer
      // write failed. Verify and reuse them; never delete an admitted tree. Only
      // when the destination is absent may the staged manifest be reused, because
      // the rename below puts exactly those verified bytes in place. It stays
      // scoped to this lock callback and is never cached.
      let manifest = stagedManifest;
      let publish = true;
      try { await lstat(destination); manifest = await this.verify(destination, row); publish = false; }
      catch (cause) { if ((cause as NodeJS.ErrnoException).code !== 'ENOENT') throw cause; }
      if (publish) await rename(stage, destination);
      await mkdir(path.dirname(this.pointer(id)), { recursive: true, mode: 0o700 });
      const pending = `${this.pointer(id)}.tmp`;
      await writeFile(pending, JSON.stringify(row), { mode: 0o600 });
      await rename(pending, this.pointer(id));
      return { row, manifest };
    } catch (cause) {
      failed = true; primaryError = cause; throw cause;
    } finally {
      // No private waiver: a cleanup failure is surfaced, and both errors are
      // retained exactly like a normal install.
      try { await rm(stage, { recursive: true, force: true }); }
      catch (cleanupError) {
        if (failed) throw new AggregateError([primaryError, cleanupError],
          `Module seed import failed (${primaryError instanceof Error ? primaryError.message : String(primaryError)}); staging cleanup failed (${String(cleanupError)})`);
        throw cleanupError;
      }
    }
  }

  /** Build the callback view; the verified manifest is only used here. */
  private admittedView(row: InstalledModule, manifest: ModuleManifest): AdmittedModule {
    const directory = this.directory(row);
    return Object.freeze({ installed: Object.freeze({ ...row }),
      entry: path.join(directory, 'package', manifest.entry), cwd: path.join(directory, 'package') });
  }

  /**
   * The ONE admission entry for `run()` and `withAdmittedModules()`.
   *
   * Locks are acquired in canonical ModuleId order so concurrent callers cannot
   * deadlock. The callback receives modules in the caller's REQUESTED order.
   * Offline: seed resolution, strict old-current verification, import, publish and
   * the action all happen while every real lifecycle lock is held. Online: the
   * registry two-stage flow is unchanged (self-locking current/install first,
   * never inside another module lock), then canonical locks plus the second
   * verification still required across the first stage's unlock window.
   */
  private async withAdmission<T>(requested: readonly { id: ModuleId }[], mode: ModuleLockMode, action: (modules: readonly AdmittedModule[]) => Promise<T>): Promise<T> {
    if (new Set(requested.map(row => row.id)).size !== requested.length) {
      throw error('module_selection_invalid', 'Select each module only once.');
    }
    const ordered = [...requested].sort((a, b) => a.id.localeCompare(b.id));
    const rows = new Map<ModuleId, InstalledModule>();
    if (!this.offline) {
      // Registry resolution is self-locking and MUST happen before any admission
      // lock: never current/install/download while another module lock is held.
      for (const definition of requested) {
        rows.set(definition.id, await this.current(definition.id) ?? await this.install(definition.id));
      }
    } else {
      // A packaged runtime installs only what its seed pins, at that exact version,
      // through the same registry flow (docs/module-publication-v2.md §7 S5).
      for (const definition of requested) {
        const version = await this.seedPin(definition.id);
        if (!version) continue;
        const current = await this.current(definition.id);
        rows.set(definition.id, current?.version === version ? current : await this.install(definition.id, version));
      }
    }
    const admitted = new Map<ModuleId, AdmittedModule>();
    const acquire = async (index: number): Promise<T> => {
      if (index === ordered.length) return action(requested.map(row => admitted.get(row.id)!));
      const id = ordered[index]!.id;
      return this.withLock(id, mode, async () => {
        if (this.offline && !rows.has(id)) {
          const result = await this.seedAdmitLocked(id);
          if (!result) throw error('module_not_staged', `Module ${id} is not staged for this offline runtime.`);
          admitted.set(id, this.admittedView(result.row, result.manifest));
        } else {
          const row = rows.get(id)!;
          const manifest = await this.verify(this.directory(row), row);
          admitted.set(id, this.admittedView(row, manifest));
        }
        return acquire(index + 1);
      });
    };
    return acquire(0);
  }

  public async withAdmittedModules<T>(ids: readonly string[], action: (modules: readonly AdmittedModule[]) => Promise<T>): Promise<T> {
    return this.withAdmission(ids.map(id => this.definition(id)), 'own', action);
  }
  public async run(id: string, args: string[]): Promise<number> {
    // Same admission entry as withAdmittedModules: offline binds to the packaged
    // seed, online to the current pointer or a registry install.
    const definition = this.definition(id);
    if (definition.kind !== 'executable') throw error('module_selection_invalid', 'This module is a library and cannot be run as a command.');
    // Commands of one module may overlap, such as `worker status` beside a running
    // worker. Offline admission can publish the seed, so it stays exclusive.
    return this.withAdmission([definition], this.offline ? 'change' : 'run', async modules => {
      const module = modules[0]!;
      return new Promise<number>((resolve, reject) => {
        const child = spawn(process.execPath, [module.entry, ...args], { stdio: 'inherit', env: embeddedBunChildEnv(process.env) });
        const interrupt = () => { child.kill('SIGINT'); };
        const terminate = () => { child.kill('SIGTERM'); };
        process.on('SIGINT', interrupt); process.on('SIGTERM', terminate);
        const cleanup = () => { process.off('SIGINT', interrupt); process.off('SIGTERM', terminate); };
        // A spawn error is followed by close too. Keep the operation and its lock
        // open until the direct child's handles have closed in either case.
        let spawnError: Error | undefined;
        child.once('error', cause => { spawnError = cause; });
        child.once('close', (code, signal) => {
          cleanup();
          if (spawnError) reject(spawnError);
          else resolve(code ?? (signal ? 128 + constants.signals[signal] : 1));
        });
      });
    });
  }
}
