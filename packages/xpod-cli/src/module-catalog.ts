/** Program capabilities, never user Pod data. One registration per capability. */
export const MODULE_CATALOG = [
  { id: 'css', kind: 'executable', commands: ['css'], packagePrefix: '@undefineds.co/xpod-css', crossPlatform: true, storeDirectory: 'css-universal' },
  // Cross-platform: one package whose dependencies the installer resolves per host.
  { id: 'api', kind: 'executable', commands: ['api'], packagePrefix: '@undefineds.co/xpod-api', crossPlatform: true },
  // The Pi durable device library now ships inside the API and is never installed on its
  // own. This row remains only for the historical admission records until S6 removes them.
  { id: 'pi-durable', kind: 'library', commands: [], packagePrefix: '@undefineds.co/xpod-pi-durable' },
  // One package for every platform: its native helper ships per platform under platforms/<platform>-<arch>/.
  { id: 'afs', kind: 'executable', commands: ['afs', 'agent-fs'], packagePrefix: '@undefineds.co/xpod-afs', crossPlatform: true },
  // Optional ACP adapter artifact: library only, no command or default service,
  // and never auto-provisioned. A generic verified library first-use path loads
  // its adapter descriptor when a consumer explicitly asks for it.
  { id: 'claude-acp', kind: 'library', commands: [], packagePrefix: '@undefineds.co/xpod-claude-acp', previewOnly: true },
  { id: 'codex-acp', kind: 'library', commands: [], packagePrefix: '@undefineds.co/xpod-codex-acp', previewOnly: true },
] as const;
// The existing independent executable publication workflow accepts only these roles.
export const EXECUTABLE_MODULE_CATALOG = MODULE_CATALOG.filter(row => row.kind === 'executable');
type PublicationModule = Exclude<typeof MODULE_CATALOG[number], { readonly previewOnly: true }>;
export const PUBLICATION_MODULE_CATALOG = MODULE_CATALOG.filter(
  (row): row is PublicationModule => !('previewOnly' in row),
);
export type ExecutableModuleId = typeof EXECUTABLE_MODULE_CATALOG[number]['id'];
export type ModuleId = typeof MODULE_CATALOG[number]['id'];
export type PublicationModuleId = typeof PUBLICATION_MODULE_CATALOG[number]['id'];
/**
 * Capabilities a NORMAL `xpod start` binds when the user selects none.
 *
 * This is the ONE shared declaration: the CLI default and the packaged desktop
 * build both read it, so the shipped seed can never drift from what start admits.
 */
export const DEFAULT_SERVICE_MODULES = ['css', 'api'] as const satisfies readonly ModuleId[];
export const MODULE_API_VERSION = 1;
/** Exact version syntax accepted in module registry requests and install paths. */
export const MODULE_VERSION_PATTERN = /^\d+\.\d+\.\d+(?:-[A-Za-z0-9]+(?:[.-][A-Za-z0-9]+)*)?$/u;
/** Platform marker of a cross-platform package whose own files carry no native code. */
export const MODULE_ANY_PLATFORM = 'any';
/**
 * The one dependency install for a package that declares `xpodModule.install`: the
 * shipped lockfile is authoritative, no lifecycle script runs, files are copied or
 * cloned (never linked to a shared cache) and the hoisted layout is fixed. Release tooling proves
 * this exact command reproduces the tested closure before publishing.
 */
export const MODULE_DEPENDENCY_INSTALL_ARGS = [
  'install', '--frozen-lockfile', '--ignore-scripts', '--production',
  process.platform === 'darwin' ? '--backend=clonefile' : '--backend=copyfile',
  '--linker=hoisted',
] as const;

/** Supported artifact targets, shared by installation and release tooling. */
export const MODULE_TARGETS = [
  { platform: 'darwin', arch: 'arm64' },
  { platform: 'darwin', arch: 'x64' },
  { platform: 'linux', arch: 'arm64' },
  { platform: 'linux', arch: 'x64' },
] as const;
export type ModuleTarget = typeof MODULE_TARGETS[number];

export function moduleTarget(platform: string, arch: string): ModuleTarget | undefined {
  return MODULE_TARGETS.find(target => target.platform === platform && target.arch === arch);
}

export function moduleIsCrossPlatform(input: string): boolean {
  const definition = moduleDefinition(input);
  return Boolean(definition && 'crossPlatform' in definition && definition.crossPlatform);
}

export function modulePackageName(input: string, platform: string, arch: string): string | undefined {
  const definition = moduleDefinition(input);
  const target = moduleTarget(platform, arch);
  if (!definition || !target) return undefined;
  return moduleIsCrossPlatform(definition.id) ? definition.packagePrefix : `${definition.packagePrefix}-${target.platform}-${target.arch}`;
}

export function moduleDefinition(input: string) {
  return MODULE_CATALOG.find(row => row.id === input || (row.commands as readonly string[]).includes(input));
}
