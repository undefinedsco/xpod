import { expect, test } from 'bun:test';
import {
  DEFAULT_SERVICE_MODULES, EXECUTABLE_MODULE_CATALOG, MODULE_CATALOG, MODULE_TARGETS, PUBLICATION_MODULE_CATALOG, moduleDefinition,
  moduleIsCrossPlatform, modulePackageName, moduleTarget,
} from '../src/module-catalog';

test('every declared module and target resolves one canonical package', () => {
  const names = new Set<string>();
  for (const module of MODULE_CATALOG) {
    for (const target of MODULE_TARGETS) {
      expect(moduleTarget(target.platform, target.arch)).toBe(target);
      const name = modulePackageName(module.id, target.platform, target.arch);
      // A cross-platform module publishes one package; every other module one per target.
      expect(name).toBe(moduleIsCrossPlatform(module.id) ? module.packagePrefix : `${module.packagePrefix}-${target.platform}-${target.arch}`);
      names.add(name!);
      for (const alias of module.commands) expect(modulePackageName(alias, target.platform, target.arch)).toBe(name);
    }
  }
  // The API and Pi Durable carry no native code in their own files.
  const crossPlatform = MODULE_CATALOG.filter(module => moduleIsCrossPlatform(module.id)).map(module => module.id);
  expect(crossPlatform).toEqual(['api', 'pi-durable']);
  expect(names.size).toBe((MODULE_CATALOG.length - crossPlatform.length) * MODULE_TARGETS.length + crossPlatform.length);
});

test('optional ACP adapters each resolve as a library capability and expose no command', () => {
  expect(MODULE_CATALOG.map(({ id, kind, commands, packagePrefix }) => ({ id, kind, commands, packagePrefix }))).toEqual([
    { id: 'css', kind: 'executable', commands: ['css'], packagePrefix: '@undefineds.co/xpod-css' },
    { id: 'api', kind: 'executable', commands: ['api'], packagePrefix: '@undefineds.co/xpod-api' },
    { id: 'pi-durable', kind: 'library', commands: [], packagePrefix: '@undefineds.co/xpod-pi-durable' },
    { id: 'afs', kind: 'executable', commands: ['afs', 'agent-fs'], packagePrefix: '@undefineds.co/xpod-afs' },
    { id: 'claude-acp', kind: 'library', commands: [], packagePrefix: '@undefineds.co/xpod-claude-acp' },
    { id: 'codex-acp', kind: 'library', commands: [], packagePrefix: '@undefineds.co/xpod-codex-acp' },
  ]);
  // The adapter artifact id is not a CLI command alias, so only the library
  // first-use path (not command dispatch) can admit it.
  expect(moduleDefinition('claude')).toBeUndefined();
  expect(moduleDefinition('codex')).toBeUndefined();
  expect(MODULE_CATALOG.flatMap(row => [...row.commands])).toEqual(['css', 'api', 'afs', 'agent-fs']);
  for (const id of ['claude-acp', 'codex-acp'] as const) {
    expect(moduleDefinition(id)).toEqual({
      id, kind: 'library', commands: [], packagePrefix: `@undefineds.co/xpod-${id}`, previewOnly: true,
    });
    for (const target of MODULE_TARGETS) {
      expect(modulePackageName(id, target.platform, target.arch))
        .toBe(`@undefineds.co/xpod-${id}-${target.platform}-${target.arch}`);
    }
  }
});

test('optional ACP adapters stay out of seed defaults and publication', () => {
  expect(DEFAULT_SERVICE_MODULES).toEqual(['css', 'api']);
  expect(EXECUTABLE_MODULE_CATALOG.map(({ id, kind, commands, packagePrefix }) => ({ id, kind, commands, packagePrefix }))).toEqual([
    { id: 'css', kind: 'executable', commands: ['css'], packagePrefix: '@undefineds.co/xpod-css' },
    { id: 'api', kind: 'executable', commands: ['api'], packagePrefix: '@undefineds.co/xpod-api' },
    { id: 'afs', kind: 'executable', commands: ['afs', 'agent-fs'], packagePrefix: '@undefineds.co/xpod-afs' },
  ]);
  expect(PUBLICATION_MODULE_CATALOG.map(row => row.id)).toEqual(['css', 'api', 'pi-durable', 'afs']);
});

test('unsupported identities never produce installable package names', () => {
  for (const [platform, arch] of [['win32', 'x64'], ['linux', 'ia32'], ['darwin', '../arm64'], ['', 'arm64']]) {
    expect(moduleTarget(platform, arch)).toBeUndefined();
    expect(modulePackageName('afs', platform, arch)).toBeUndefined();
  }
  expect(modulePackageName('unknown', 'linux', 'x64')).toBeUndefined();
});
