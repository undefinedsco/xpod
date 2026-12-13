import { stageBundledBun } from './bun-runtime-material';
import { createHash, randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_SERVICE_MODULES, MODULE_ANY_PLATFORM, MODULE_API_VERSION, MODULE_CATALOG, moduleIsCrossPlatform, modulePackageName } from '../../packages/xpod-cli/src/module-catalog';

const require = createRequire(import.meta.url);
const { EMBEDDED_SOURCE_RELATIVE_PATH, EMBEDDED_SOURCE_MANIFEST_RELATIVE_PATH } = require('../../scripts/platform-binaries.cjs') as {
  EMBEDDED_SOURCE_RELATIVE_PATH: string; EMBEDDED_SOURCE_MANIFEST_RELATIVE_PATH: string;
};

/** What the shared native platform producer measured for this candidate. */
export interface NativePlatformStage {
  /** Scratch stage directory owned by the producer; never the promoted runtime. */
  readonly stageDir: string;
  /** Producer-written measured budget document. */
  readonly publicationBudgetPath: string;
}

/** Shared platform producer for the measured pack and verified embedded Source. */
export type NativePlatformProducer = (stageDir: string) => Promise<NativePlatformStage>;

/** One packaged capability artifact produced by the existing CSS/API producers. */
export interface PackagedCapability {
  /** Module id from the single shared catalog (`css` or `api`). */
  id: 'css' | 'api';
  /** Directory holding `package/package.json` with a verified `xpodModule`. */
  packageRoot: string;
  version: string;
}
/** Produces the capabilities to ship beside the runtime, using existing producers. */
export type CapabilityProducer = (stageDir: string) => Promise<PackagedCapability[]>;

/** `build-platform-package.cjs` writes its measured evidence beside the stage directory. */
function measuredEvidencePaths(stageDir: string): { pack: string; budget: string } {
  return { pack: `${stageDir}-pack.json`, budget: `${stageDir}-pack-budget.json` };
}

const defaultNativePlatformProducer: NativePlatformProducer = async (stageDir) => {
  const { buildPlatformPackage } = require('../../scripts/build-platform-package.cjs') as {
    buildPlatformPackage: (targetRef: string, options: { stageDir: string }) => Promise<NativePlatformStage>;
  };
  return buildPlatformPackage('current', { stageDir });
};

/** Build the host-specific dependency closure for the desktop's offline CSS seed. */
function capabilityProducer(repoRoot: string): CapabilityProducer {
  return async (stageDir) => {
    mkdirSync(stageDir, { recursive: true, mode: 0o700 });
    const produced: PackagedCapability[] = [];
    const runStep = (label: string, command: string[], cwd: string): string => {
      const result = spawnSync(command[0]!, command.slice(1), { cwd, encoding: 'utf8' });
      if (result.status !== 0) {
        throw new Error(`${label} failed: ${(result.stderr || result.stdout || '').trim().slice(0, 500)}`);
      }
      return result.stdout ?? '';
    };

    for (const id of seededServiceCapabilities()) {
      const scratch = path.join(stageDir, id);
      mkdirSync(scratch, { recursive: true, mode: 0o700 });
      const packageRoot = path.join(scratch, 'package');
      const archive = path.join(scratch, 'product.tgz');

      if (id === 'css') {
        const version = JSON.parse(readFileSync(path.join(repoRoot, 'packages', 'xpod-css', 'package.json'), 'utf8')).version;
        if (typeof version !== 'string') throw new Error('CSS producer has no declared module version');
        await cssCapability({ repoRoot, packageRoot, archive, version,
          run: (label, argv, cwd) => { runStep(label, argv, cwd); } });
      } else {
        throw new Error(`No packaged producer for seeded capability ${id}`);
      }
      const manifestBytes = readFileSync(path.join(packageRoot, 'package.json'));
      const manifest = JSON.parse(manifestBytes.toString()) as { version?: string; xpodModule?: unknown };
      if (!manifest.xpodModule) throw new Error(`Packaged capability ${id} was not packed into a module product`);
      if (!manifest.version) throw new Error(`Packaged capability ${id} has no version`);
      produced.push({ id, packageRoot, version: manifest.version });
    }
    return produced;
  };
}

export async function cssCapability(input: {
  repoRoot: string; packageRoot: string; archive: string; version: string;
  run: (label: string, argv: string[], cwd: string) => void;
}): Promise<void> {
  input.run('css build-package', ['bun', 'scripts/build-package.ts', '--out', input.packageRoot,
    '--publication', 'preview', '--version', input.version, '--archive', input.archive],
  path.join(input.repoRoot, 'packages', 'xpod-css'));
}

/**
 * Capabilities this build MUST provide: the SAME declaration `xpod start` binds by
 * default. A normal packaged desktop seeds or pins every one of them; there is no
 * opt-in descriptor flag and no way to build a desktop missing its own defaults.
 */
export function requiredServiceCapabilities(): ('css' | 'api')[] {
  const ids: ('css' | 'api')[] = [];
  for (const value of DEFAULT_SERVICE_MODULES) {
    const definition = MODULE_CATALOG.find(row => row.id === value);
    if (!definition || (definition.id !== 'css' && definition.id !== 'api')) {
      throw new Error(`Default service capability is not a service module: ${String(value)}`);
    }
    if (ids.includes(definition.id)) throw new Error(`Duplicate default service capability: ${definition.id}`);
    ids.push(definition.id);
  }
  if (!ids.length) throw new Error('A packaged desktop must declare its default service capabilities');
  return ids;
}

/** CSS is seeded so the local Pod can start before an API download. */
export function seededServiceCapabilities(): ('css' | 'api')[] {
  return requiredServiceCapabilities().filter(id => id === 'css');
}

/**
 * Default services the desktop installs on first use instead of carrying them: the
 * cross-platform ones (the API), pinned to the version this source declares
 * (docs/module-publication-v2.md §7 S5). The runtime takes them from npm's registry
 * setting; a release candidate points it at a registry serving its own build.
 */
export function pinnedServiceCapabilities(repoRoot: string): Record<string, string> {
  const pins: Record<string, string> = {};
  for (const id of requiredServiceCapabilities().filter(id => !seededServiceCapabilities().includes(id))) {
    const version = JSON.parse(readFileSync(path.join(repoRoot, 'packages', `xpod-${id}`, 'package.json'), 'utf8')).version;
    if (typeof version !== 'string' || !version) throw new Error(`Pinned capability ${id} has no declared version`);
    pins[id] = version;
  }
  return pins;
}

/**
 * Materialize the packaged capability SEED the runtime imports from.
 *
 * The seed is written into the build output (which becomes the read-only bundle
 * tree) as `<runtime>/modules/<id>/<platform>-<arch>/<version>/package/...`, the
 * EXACT layout ModuleStore already reads. Every capability is validated against
 * the single shared catalog and its own `xpodModule` inventory here, so the
 * bundle can never ship a capability the runtime would reject later.
 */
export function materializeCapabilitySeed(runtimeRoot: string, capabilities: readonly PackagedCapability[]): string[] {
  const target = `${process.platform}-${process.arch}`;
  const seen = new Set<string>();
  const staged: string[] = [];
  for (const capability of capabilities) {
    const definition = MODULE_CATALOG.find(row => row.id === capability.id);
    if (!definition) throw new Error(`Unknown packaged capability: ${capability.id}`);
    if (seen.has(capability.id)) throw new Error(`Duplicate packaged capability: ${capability.id}`);
    seen.add(capability.id);
    const expectedName = modulePackageName(capability.id, process.platform, process.arch);
    if (!expectedName) throw new Error(`Unsupported packaged capability target for ${capability.id}`);
    const manifestBytes = readFileSync(path.join(capability.packageRoot, 'package.json'));
    const manifest = JSON.parse(manifestBytes.toString()) as {
      name?: string; version?: string; xpodModule?: { schemaVersion?: number; id?: string; cliApiVersion?: number;
        platform?: string; arch?: string; entry?: string; files?: { path: string; sha256: string; size: number; mode: number }[] };
    };
    const moduleManifest = manifest.xpodModule;
    // A cross-platform module (the API) declares `any`; every other one this host.
    const [platform, arch] = moduleIsCrossPlatform(capability.id)
      ? [MODULE_ANY_PLATFORM, MODULE_ANY_PLATFORM] : [process.platform, process.arch];
    if (manifest.name !== expectedName || manifest.version !== capability.version || !moduleManifest
      || moduleManifest.schemaVersion !== 1 || moduleManifest.id !== capability.id
      || moduleManifest.cliApiVersion !== MODULE_API_VERSION
      || moduleManifest.platform !== platform || moduleManifest.arch !== arch
      || !moduleManifest.entry || !Array.isArray(moduleManifest.files) || !moduleManifest.files.length) {
      throw new Error(`Packaged capability ${capability.id} does not satisfy the shared module contract`);
    }
    for (const file of moduleManifest.files) {
      const absolute = path.join(capability.packageRoot, file.path);
      const bytes = readFileSync(absolute);
      if (bytes.length !== file.size || createHash('sha256').update(bytes).digest('hex') !== file.sha256) {
        throw new Error(`Packaged capability ${capability.id} file differs from its own inventory: ${file.path}`);
      }
      if (![0o644, 0o755].includes(file.mode)) throw new Error(`Packaged capability ${capability.id} has an invalid file mode`);
    }
    const destination = path.join(runtimeRoot, 'modules', capability.id, target, capability.version, 'package');
    mkdirSync(destination, { recursive: true, mode: 0o700 });
    for (const file of moduleManifest.files) {
      const target_ = path.join(destination, file.path);
      mkdirSync(path.dirname(target_), { recursive: true, mode: 0o700 });
      writeFileSync(target_, readFileSync(path.join(capability.packageRoot, file.path)), { mode: file.mode, flag: 'wx' });
      chmodSync(target_, file.mode);
    }
    // The manifest is written last and exactly as verified above.
    writeFileSync(path.join(destination, 'package.json'), manifestBytes, { mode: 0o644, flag: 'wx' });
    staged.push(capability.id);
  }
  return staged;
}

/**
 * Install the normal public CLI and client packages; ModuleStore owns capabilities.
 *
 * Retain the verified embedded Source and measured package reports from the
 * shared platform producer. The Local runtime runs SPARQL in the CSS module.
 */
export async function stageDesktopRuntime(
  repoRoot: string,
  run = runCommand,
  runtimeInput?: string,
  produceNativePlatform: NativePlatformProducer = defaultNativePlatformProducer,
  /** Test seam; production always uses the canonical capability producers. */
  capabilityProducerOverride?: CapabilityProducer,
): Promise<void> {
  if (!runtimeInput) throw new Error('Desktop build requires an explicit --runtime-input descriptor');
  const desktop = path.join(repoRoot, 'desktop');
  const scratch = path.join(repoRoot, '.test-data', 'desktop-runtime');
  mkdirSync(scratch, { recursive: true });
  const temporary = mkdtempSync(path.join(scratch, 'stage-'));
  const install = path.join(temporary, 'runtime');
  const destination = path.join(desktop, 'runtime');
  const packReport = path.join(desktop, 'runtime-pack.json');
  const budgetReport = path.join(desktop, 'runtime-pack-budget.json');
  // Measured evidence becomes visible only after promotion succeeds, so a failed
  // build can never leave a success budget behind.
  const pending = { pack: `${packReport}.pending-${randomUUID()}`, budget: `${budgetReport}.pending-${randomUUID()}` };
  try {
    // SDK's normal cold build resolves the CLI-owned build-tools export.
    run(['bun', 'run', 'build:tools'], path.join(repoRoot, 'packages', 'xpod-cli'));
    const archives: Record<string, string> = {};
    for (const name of ['xpod-client', 'xpod-cli']) {
      const packageRoot = path.join(repoRoot, 'packages', name);
      const archiveDir = path.join(temporary, name);
      mkdirSync(archiveDir);
      run(['bun', 'run', 'build'], packageRoot);
      run(['bun', 'pm', 'pack', '--ignore-scripts', '--destination', archiveDir], packageRoot);
      const archivesFound = readdirSync(archiveDir).filter(file => file.endsWith('.tgz'));
      if (archivesFound.length !== 1) throw new Error(`Expected one packed ${name} artifact`);
      const metadata = JSON.parse(readFileSync(path.join(packageRoot, 'package.json'), 'utf8'));
      archives[metadata.name] = path.join(archiveDir, archivesFound[0]);
    }
    mkdirSync(install);
    stageBundledBun(repoRoot, install, path.resolve(runtimeInput));
    const dependencies = Object.fromEntries(Object.entries(archives).map(([name, archive]) => [name, `file:${archive}`]));
    writeFileSync(path.join(install, 'package.json'), JSON.stringify({ private: true, dependencies,
      overrides: { '@undefineds.co/xpod-client': dependencies['@undefineds.co/xpod-client'] } }));
    run(['bun', 'install', '--production', '--ignore-scripts'], install);
    const cli = path.join(install, 'node_modules', '@undefineds.co', 'xpod-cli', 'dist', 'xpod.mjs');
    if (!existsSync(cli)) throw new Error('Installed CLI entry is missing');

    // Native stage in its own scratch sibling: the producer removes and rebuilds
    // its stage directory, so it must never be the install directory above.
    const nativeStage = await produceNativePlatform(path.join(temporary, 'native-platform'));
    if (!existsSync(path.join(nativeStage.stageDir, EMBEDDED_SOURCE_MANIFEST_RELATIVE_PATH))) {
      throw new Error('Native platform stage is missing its corresponding Source');
    }
    cpSync(path.join(nativeStage.stageDir, EMBEDDED_SOURCE_RELATIVE_PATH), path.join(install, EMBEDDED_SOURCE_RELATIVE_PATH), { recursive: true });

    // Package the capabilities the Local runtime starts from. They are validated
    // against the single shared catalog + their own xpodModule inventory and
    // written as the READ-ONLY seed the runtime imports into an OWNED store.
    // A normal desktop build ALWAYS ships the capabilities `xpod start` binds by
    // default; failing to produce one fails the build instead of shipping a
    // desktop that cannot start.
    const required = seededServiceCapabilities();
    const produceCapabilities = capabilityProducerOverride
      ?? capabilityProducer(repoRoot);
    const capabilities = (await produceCapabilities(path.join(temporary, 'capabilities')))
      .filter(capability => required.includes(capability.id));
    const staged = materializeCapabilitySeed(install, capabilities);
    const missing = required.filter(id => !staged.includes(id));
    if (missing.length) throw new Error(`Default service capability was not packaged: ${missing.join(', ')}`);
    // The seed's pins.json is what ModuleStore reads for capabilities it does not carry.
    writeFileSync(path.join(install, 'modules', 'pins.json'), JSON.stringify({ modules: pinnedServiceCapabilities(repoRoot) }, null, 2) + '\n', { mode: 0o644, flag: 'wx' });

    // Retain the producer's own measured documents verbatim, staging them out of
    // sight until the runtime is actually promoted.
    const { pack: measuredPack, budget: declaredBudget } = measuredEvidencePaths(nativeStage.stageDir);
    // The producer's returned budget path must be its conventional measured
    // document, so this consumes the same bytes the producer itself reports.
    if (path.resolve(declaredBudget) !== path.resolve(nativeStage.publicationBudgetPath)) {
      throw new Error('Native platform producer reported an unexpected budget document');
    }
    for (const file of [measuredPack, nativeStage.publicationBudgetPath]) {
      if (!existsSync(file)) throw new Error(`Native platform producer is missing measured evidence: ${file}`);
    }
    writeFileSync(pending.pack, readFileSync(measuredPack));
    writeFileSync(pending.budget, readFileSync(nativeStage.publicationBudgetPath));

    // Installation metadata contains temporary local archive paths; runtime resolution uses node_modules.
    rmSync(path.join(install, 'package.json'));
    for (const lock of ['bun.lock', 'bun.lockb']) rmSync(path.join(install, lock), { force: true });
    promoteDesktopRuntime(install, destination);
    // Atomic publish of the measured evidence: both files appear only once the
    // runtime carrying the verified Source is in place.
    renameSync(pending.pack, packReport);
    renameSync(pending.budget, budgetReport);
  } finally {
    for (const file of [pending.pack, pending.budget]) rmSync(file, { force: true });
    rmSync(temporary, { recursive: true, force: true });
  }
}

/** Keep the previous runtime recoverable until promotion and cleanup succeed. */
export function promoteDesktopRuntime(install: string, destination: string, operations = {
  rename: renameSync,
  remove: (directory: string) => rmSync(directory, { recursive: true, force: true }),
}): void {
  const backup = `${destination}.previous-${randomUUID()}`;
  const hadPrevious = existsSync(destination);
  if (hadPrevious) operations.rename(destination, backup);
  try {
    operations.rename(install, destination);
  } catch (promotionError) {
    if (hadPrevious) {
      try {
        operations.rename(backup, destination);
      } catch (rollbackError) {
        throw new AggregateError([promotionError, rollbackError],
          `Runtime promotion and rollback failed; previous runtime retained at ${backup}`);
      }
    }
    throw promotionError;
  }
  if (hadPrevious) {
    try {
      operations.remove(backup);
    } catch (cleanupError) {
      throw new AggregateError([cleanupError], `Runtime promoted but previous runtime cleanup failed; recovery path: ${backup}`);
    }
  }
}

function runCommand(command: string[], cwd: string): void {
  const result = spawnSync(command[0], command.slice(1), { cwd, stdio: 'inherit' });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${command.join(' ')} exited ${result.status}`);
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  if (args.length !== 2 || args[0] !== '--runtime-input') throw new Error('Usage: stage-runtime.ts --runtime-input <descriptor.json>');
  await stageDesktopRuntime(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..'), runCommand, args[1]);
}
