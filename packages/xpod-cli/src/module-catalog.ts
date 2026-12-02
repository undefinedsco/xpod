/** Program capabilities, never user Pod data. One registration per capability. */
export const MODULE_CATALOG = [
  { id: 'css', kind: 'executable', commands: ['css'], packagePrefix: '@undefineds.co/xpod-css' },
  { id: 'api', kind: 'executable', commands: ['api'], packagePrefix: '@undefineds.co/xpod-api' },
  { id: 'pi-durable', kind: 'library', commands: [], packagePrefix: '@undefineds.co/xpod-pi-durable' },
  { id: 'afs', kind: 'executable', commands: ['afs', 'agent-fs'], packagePrefix: '@undefineds.co/xpod-afs' },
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
/** A registry copy may carry every file except package.json in this one uncompressed inner archive. */
export const MODULE_PAYLOAD_PATH = 'payload.tar';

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

export function modulePackageName(input: string, platform: string, arch: string): string | undefined {
  const definition = moduleDefinition(input);
  const target = moduleTarget(platform, arch);
  return definition && target ? `${definition.packagePrefix}-${target.platform}-${target.arch}` : undefined;
}

export function moduleDefinition(input: string) {
  return MODULE_CATALOG.find(row => row.id === input || (row.commands as readonly string[]).includes(input));
}
