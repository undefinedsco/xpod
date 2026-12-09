#!/usr/bin/env bun
/**
 * Read or set the CLI and client versions everywhere a release depends on them
 * (docs/module-publication-v2.md §10.7 P11). check-cli-publication installs from
 * packages/xpod-cli/publication.bun.lock with --frozen-lockfile, so a version left behind
 * there fails CI as an opaque publication phase.
 *
 *   bun scripts/sync-cli-version.ts                          print every location
 *   bun scripts/sync-cli-version.ts --cli 0.1.0-preview.8    set the CLI everywhere
 *   bun scripts/sync-cli-version.ts --client 0.1.0-preview.7 set the client everywhere
 */
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

export type CliPackage = 'xpod-cli' | 'xpod-client';
export interface VersionLocation { file: string; version: string | undefined }

const LOCKS = ['bun.lock', 'packages/xpod-cli/publication.bun.lock'];
const EXACT = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/u;

/** Workspace entry `"packages/<name>": { "name": …, "version": "<v>"` inside a Bun text lock. */
function lockPattern(name: CliPackage): RegExp {
  return new RegExp(`("packages/${name}": \\{\\s*"name": "@undefineds\\.co/${name}",\\s*"version": ")([^"]+)(")`, 'u');
}

const extra: Record<CliPackage, { file: string; pattern: RegExp }[]> = {
  'xpod-cli': [
    { file: 'packages/xpod-cli/src/manifest.ts', pattern: /(export const XPOD_CLI_VERSION = ')([^']+)(')/u },
    { file: 'packages/xpod-cli/README.md', pattern: /(candidate version\s*`)([^`]+)(`)/u },
  ],
  'xpod-client': [],
};

function locations(name: CliPackage) {
  return [
    { file: `packages/${name}/package.json`, pattern: /("version": ")([^"]+)(")/u },
    ...LOCKS.map(file => ({ file, pattern: lockPattern(name) })),
    ...extra[name],
  ];
}

export function readVersions(root: string, name: CliPackage): VersionLocation[] {
  return locations(name).map(({ file, pattern }) => ({ file, version: readFileSync(path.join(root, file), 'utf8').match(pattern)?.[2] }));
}

export function setVersion(root: string, name: CliPackage, version: string): void {
  if (!EXACT.test(version)) throw new Error(`exact version required, got ${version}`);
  for (const { file, pattern } of locations(name)) {
    const target = path.join(root, file);
    const text = readFileSync(target, 'utf8');
    if (!pattern.test(text)) throw new Error(`${file} has no ${name} version to set`);
    writeFileSync(target, text.replace(pattern, `$1${version}$3`));
  }
}

if (import.meta.main) {
  const root = path.resolve(import.meta.dir, '..');
  const args = process.argv.slice(2);
  const value = (flag: string) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined);
  const updates: [CliPackage, string | undefined][] = [['xpod-cli', value('--cli')], ['xpod-client', value('--client')]];
  for (const [name, version] of updates) if (version) setVersion(root, name, version);
  for (const [name] of updates) {
    for (const row of readVersions(root, name)) console.log(`${name}\t${row.version ?? 'MISSING'}\t${row.file}`);
  }
}
