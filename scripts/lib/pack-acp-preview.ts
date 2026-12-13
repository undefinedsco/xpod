import { createHash } from 'node:crypto';
import { chmodSync, copyFileSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { MODULE_VERSION_PATTERN, modulePackageName } from '../../packages/xpod-cli/src/module-catalog';
import { packPhysicalModule } from './physical-module-archive';
import { verifyNativeMaterialTarget } from './physical-module-native';

const PROGRAMS = {
  'claude-acp': 'claude-agent-acp',
  'codex-acp': 'codex-acp',
} as const;

type AcpPreviewModule = keyof typeof PROGRAMS;
const ENTRY = 'entry.mjs';

interface AcpPreview {
  output: string;
  packageVersion: string;
  adapterVersion: string;
  /** The exact adapter member from a separately reviewed upstream release. */
  adapter: { executable: string; sha256: string };
}

/** Build a private candidate from the reviewed adapter member alone. */
export function packAcpPreview(moduleId: AcpPreviewModule, input: AcpPreview) {
  const { output, packageVersion, adapterVersion, adapter } = input;
  const name = modulePackageName(moduleId, process.platform, process.arch);
  if (!name) throw new Error('Unsupported ACP preview target');
  if (!MODULE_VERSION_PATTERN.test(packageVersion) || !packageVersion.includes('-preview.') ||
      !MODULE_VERSION_PATTERN.test(adapterVersion) || !/^[a-f0-9]{64}$/u.test(adapter.sha256)) {
    throw new Error('Provide exact preview and adapter versions and the reviewed adapter SHA-256');
  }
  const program = PROGRAMS[moduleId];
  const relativeBinary = 'bin/' + program;
  const stat = lstatSync(adapter.executable);
  if (path.basename(adapter.executable) !== program || !stat.isFile() || stat.size > 256 * 1024 * 1024) {
    throw new Error('Expected the reviewed standalone ACP adapter member');
  }
  const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
  const reviewedBytes = readFileSync(adapter.executable);
  if (digest(reviewedBytes) !== adapter.sha256) throw new Error('Reviewed ACP member SHA-256 differs');
  verifyNativeMaterialTarget(reviewedBytes, process.platform + '-' + process.arch);
  const stage = path.join(path.resolve(output), 'package');
  mkdirSync(output, { mode: 0o700 });
  mkdirSync(path.join(stage, 'bin'), { recursive: true });
  const binary = path.join(stage, relativeBinary);
  copyFileSync(adapter.executable, binary);
  chmodSync(binary, 0o755);
  writeFileSync(path.join(stage, ENTRY), [
    "import { fileURLToPath } from 'node:url';",
    `export const adapterExecutable = fileURLToPath(new URL('./${relativeBinary}', import.meta.url));`,
    `export const adapterVersion = ${JSON.stringify(adapterVersion)};`,
    `export const packageVersion = ${JSON.stringify(packageVersion)};`,
    '',
  ].join('\n'));
  writeFileSync(path.join(stage, 'package.json'), JSON.stringify({ name, version: packageVersion, private: true, type: 'module' }));
  return packPhysicalModule(stage, path.join(output, moduleId + '.tgz'), {
    moduleId,
    entry: ENTRY,
    verifyArchiveMaterials() {
      if (digest(readFileSync(binary)) !== adapter.sha256) throw new Error('Staged ACP member differs from the reviewed digest');
    },
  });
}

export function runAcpPreviewPack(moduleId: AcpPreviewModule): void {
  const { values } = parseArgs({
    args: process.argv.slice(2),
    options: {
      output: { type: 'string' },
      'package-version': { type: 'string' },
      'adapter-version': { type: 'string' },
      adapter: { type: 'string' },
      sha256: { type: 'string' },
    },
  });
  const { output, 'package-version': packageVersion, 'adapter-version': adapterVersion, adapter, sha256 } = values;
  if (!output || !packageVersion || !adapterVersion || !adapter || !sha256) {
    throw new Error('Provide --output, --package-version, --adapter-version, --adapter and --sha256');
  }
  console.log(JSON.stringify(packAcpPreview(moduleId, { output, packageVersion, adapterVersion, adapter: { executable: adapter, sha256 } })));
}
