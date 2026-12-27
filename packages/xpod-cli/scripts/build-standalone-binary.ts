import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import canonicalHostSources from './canonical-host-sources.json';
import { bunBundleEnvironment } from '../src/native-target';

export const STANDALONE_TARGETS = {
  'darwin-arm64': 'bun-darwin-arm64',
  'darwin-x64': 'bun-darwin-x64',
  'linux-x64': 'bun-linux-x64',
  'linux-arm64': 'bun-linux-arm64',
} as const;

export type StandaloneTargetId = keyof typeof STANDALONE_TARGETS;

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const repoRoot = path.resolve(packageRoot, '../..');
const clientRoot = path.resolve(repoRoot, 'packages/xpod-client');
const hostSources = new Set(canonicalHostSources.map(file => path.resolve(repoRoot, 'src', file)));

function parseArgs(argv: readonly string[]): { targets: StandaloneTargetId[]; outDir: string } {
  let outDir = path.join(repoRoot, '.test-data/cli-standalone');
  let targetArg = 'host';
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--outdir' && argv[i + 1]) {
      outDir = path.resolve(argv[++i]);
    } else if (arg.startsWith('--outdir=')) {
      outDir = path.resolve(arg.slice('--outdir='.length));
    } else if (arg === '--target' && argv[i + 1]) {
      targetArg = argv[++i];
    } else if (arg.startsWith('--target=')) {
      targetArg = arg.slice('--target='.length);
    } else if (arg === '--all') {
      targetArg = 'all';
    } else {
      throw new Error(`Unsupported argument: ${arg}`);
    }
  }

  let targets: StandaloneTargetId[];
  if (targetArg === 'all') {
    targets = Object.keys(STANDALONE_TARGETS) as StandaloneTargetId[];
  } else if (targetArg === 'host') {
    const hostId = `${process.platform}-${process.arch}` as StandaloneTargetId;
    if (!(hostId in STANDALONE_TARGETS)) {
      throw new Error(`Unsupported host target: ${hostId}`);
    }
    targets = [hostId];
  } else {
    targets = targetArg.split(',').map(item => item.trim()).filter(Boolean).map(item => {
      if (!(item in STANDALONE_TARGETS)) {
        throw new Error(`Unsupported target: ${item}. Expected one of: ${Object.keys(STANDALONE_TARGETS).join(', ')}`);
      }
      return item as StandaloneTargetId;
    });
    if (targets.length === 0) throw new Error('At least one target is required');
  }

  return { targets, outDir };
}

function assertCleanCliMetafile(metafilePath: string): number {
  const parsed = JSON.parse(readFileSync(metafilePath, 'utf8')) as { inputs?: Record<string, unknown> };
  const inputs = Object.keys(parsed.inputs ?? {});
  if (inputs.length === 0) throw new Error('Standalone CLI metafile recorded zero inputs');

  for (const file of inputs) {
    if (file.startsWith('node:') || file.startsWith('bun:')) continue;
    const absolute = path.resolve(packageRoot, file);
    const relativeToPkg = path.relative(packageRoot, absolute).replaceAll(path.sep, '/');
    const relativeToClient = path.relative(clientRoot, absolute).replaceAll(path.sep, '/');
    const inNodeModules = relativeToPkg.includes('node_modules/');
    const inClientDist = !relativeToClient.startsWith('..') && (relativeToClient.startsWith('dist/') || relativeToClient.startsWith('src/'));
    const inCliSrc = /^(?:src\/(?:npm-entry|client|core|module-[^/]+|manifest)\.ts|src\/(?:lib|commands)\/[^/]+\.ts|src\/lib\/host-sessions\/(?:[^/]+|scanners\/[^/]+)\.ts)$/.test(relativeToPkg);

    if (!inNodeModules && !inClientDist && !hostSources.has(absolute) && !inCliSrc) {
      throw new Error(`Standalone CLI unexpectedly depends on non-CLI source: ${relativeToPkg}`);
    }
    if (/node_modules\/(?:@solid\/community-server|inngest(?:-cli)?\/|@undefineds\.co\/xpod-(?:css|api|afs))/.test(file)) {
      throw new Error(`Standalone CLI unexpectedly bundled server/runtime payload: ${file}`);
    }
  }
  return inputs.length;
}

function sha256File(filePath: string): string {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex');
}

function main() {
  const { targets, outDir } = parseArgs(process.argv.slice(2));
  const version = JSON.parse(readFileSync(path.join(packageRoot, 'package.json'), 'utf8')).version as string;
  const configured = readFileSync(path.join(packageRoot, 'src/manifest.ts'), 'utf8')
    .match(/XPOD_CLI_VERSION = '([^']+)'/)?.[1];
  if (version !== configured) throw new Error('CLI manifest/package version mismatch');

  mkdirSync(outDir, { recursive: true });
  const entry = path.join(packageRoot, 'src/npm-entry.ts');
  const metafile = path.join(outDir, '.metafile.json');

  // Verify the pure JS closure once before compiling native targets.
  const dryCheck = spawnSync(
    'bun',
    ['build', '--target=bun', `--metafile=${metafile}`, '--outfile', path.join(outDir, '.dry-check.js'), entry],
    { cwd: packageRoot, stdio: 'inherit', env: bunBundleEnvironment(process.env) },
  );
  if (dryCheck.status !== 0) throw new Error('Standalone CLI closure check failed');
  const inputCount = assertCleanCliMetafile(metafile);
  rmSync(metafile, { force: true });
  rmSync(path.join(outDir, '.dry-check.js'), { force: true });

  const checksumLines: string[] = [];
  const artifacts: Array<{ target: StandaloneTargetId; file: string; bytes: number; sha256: string }> = [];

  for (const target of targets) {
    const bunTarget = STANDALONE_TARGETS[target];
    const filename = `xpod-${target}`;
    const outfile = path.join(outDir, filename);
    const compile = spawnSync(
      'bun',
      ['build', '--compile', `--target=${bunTarget}`, entry, '--outfile', outfile],
      { cwd: packageRoot, stdio: 'inherit', env: bunBundleEnvironment(process.env) },
    );
    if (compile.status !== 0) {
      throw new Error(`Standalone CLI compile failed for ${target}`);
    }
    chmodSync(outfile, 0o755);
    const sha256 = sha256File(outfile);
    const bytes = statSync(outfile).size;
    checksumLines.push(`${sha256}  ${filename}`);
    artifacts.push({ target, file: filename, bytes, sha256 });
    console.log(`Standalone CLI ${version} ${filename}: ${(bytes / (1024 * 1024)).toFixed(1)} MiB (${inputCount} inputs, no CSS/API/AFS payload)`);
  }

  writeFileSync(path.join(outDir, 'SHA256SUMS.txt'), `${checksumLines.join('\n')}\n`, 'utf8');
  writeFileSync(
    path.join(outDir, 'manifest.json'),
    `${JSON.stringify({ version, generatedAt: new Date().toISOString(), inputCount, artifacts }, null, 2)}\n`,
    'utf8',
  );
}

main();
