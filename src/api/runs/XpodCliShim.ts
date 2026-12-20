import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { PACKAGE_ROOT } from '../../runtime/package-root';

export interface XpodCliShim {
  binDir: string;
  shimPath: string;
  execPath: string;
  cliEntry?: string;
}

const cachedCliShims = new Map<string, XpodCliShim>();

/** Self-contained CLI built by `scripts/build-agent-cli.ts`. It imports nothing outside Node built-ins. */
const AGENT_CLI_BUNDLE = path.join(PACKAGE_ROOT, 'dist', 'agent-cli', 'xpod.mjs');

/**
 * The `xpod` command for an OS sandbox that only reads what is mounted: the
 * shim, the bundle and the interpreter, never the Xpod checkout. The bundle's
 * own directory is mounted because Bun lists it before loading an entry file.
 */
export function bundledXpodCli(): { binDir: string; readOnlyPaths: string[] } | undefined {
  const shim = /^xpod(?:\.exe)?$/iu.test(path.basename(process.execPath)) || process.env.XPOD_BUN_SINGLE_RUNTIME === '1'
    ? writeXpodCliShim({ execPath: process.execPath, execArgs: [] })
    : fs.existsSync(AGENT_CLI_BUNDLE)
      ? writeXpodCliShim({ execPath: process.execPath, execArgs: [ AGENT_CLI_BUNDLE ], cliEntry: AGENT_CLI_BUNDLE })
      : undefined;
  return shim && {
    binDir: shim.binDir,
    readOnlyPaths: [ shim.binDir, ...(shim.cliEntry ? [ path.dirname(shim.cliEntry) ] : []),
      ...(isStandardSystemBinaryPath(shim.execPath) ? [] : [ shim.execPath ]) ],
  };
}

/** Create (or reuse) the trusted `xpod` command exposed read-only to a Pi SuperAgent sandbox. */
export function ensureXpodCliShim(hostModulePath: string): XpodCliShim | undefined {
  const resolved = resolveXpodCliShimTarget(hostModulePath);
  return resolved && writeXpodCliShim(resolved);
}

function writeXpodCliShim(resolved: { execPath: string; execArgs: string[]; cliEntry?: string }): XpodCliShim {
  const script = [
    '#!/bin/sh',
    `exec ${[resolved.execPath, ...resolved.execArgs].map(quotePosixShellArg).join(' ')} "$@"`,
    '',
  ].join('\n');
  const cacheKey = script;

  const hash = crypto.createHash('sha256').update(script).digest('hex').slice(0, 16);
  const binDir = path.join(os.tmpdir(), `xpod-cli-shim-${hash}`);
  const shimPath = path.join(binDir, 'xpod');

  fs.mkdirSync(binDir, { recursive: true, mode: 0o755 });
  const dirStat = fs.lstatSync(binDir);
  if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) {
    throw new Error(`Refusing to write xpod CLI shim into non-directory path: ${binDir}`);
  }
  if (typeof process.getuid === 'function' && dirStat.uid !== process.getuid()) {
    throw new Error(`Refusing to use xpod CLI shim directory not owned by current user: ${binDir}`);
  }
  if ((dirStat.mode & 0o022) !== 0) {
    throw new Error(`Refusing to use group/world-writable xpod CLI shim directory: ${binDir}`);
  }

  const cached = cachedCliShims.get(cacheKey);
  if (cached && isValidCliShimFile(cached.shimPath, script)) {
    return cached;
  }

  if (!isValidCliShimFile(shimPath, script)) {
    const tempPath = path.join(binDir, `.xpod.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`);
    try {
      fs.writeFileSync(tempPath, script, { encoding: 'utf8', mode: 0o755, flag: 'wx' });
      fs.chmodSync(tempPath, 0o755);
      fs.renameSync(tempPath, shimPath);
    } catch (error) {
      try {
        fs.rmSync(tempPath, { force: true });
      } catch {
        // Best-effort cleanup of temp shim file.
      }
      throw error;
    }
  }

  const shim: XpodCliShim = {
    binDir,
    shimPath,
    execPath: resolved.execPath,
    ...(resolved.cliEntry ? { cliEntry: resolved.cliEntry } : {}),
  };
  cachedCliShims.set(cacheKey, shim);
  return shim;
}


/** Published Xpod code a sandboxed Xpod process needs to start. Never includes state or configuration. */
export function xpodRuntimeReadonlyPaths(hostModulePath: string): string[] {
  const paths = [
    path.join(PACKAGE_ROOT, path.extname(hostModulePath) === '.ts' ? 'src' : 'dist'),
    path.join(PACKAGE_ROOT, 'node_modules'),
    path.join(PACKAGE_ROOT, 'package.json'),
  ];
  // Workspace symlinks resolve outside node_modules. Expose only published code and metadata.
  const workspaceRoot = path.join(PACKAGE_ROOT, 'packages');
  if (fs.existsSync(workspaceRoot)) {
    for (const entry of fs.readdirSync(workspaceRoot, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        paths.push(path.join(workspaceRoot, entry.name, 'dist'), path.join(workspaceRoot, entry.name, 'package.json'));
      }
    }
  }
  return paths;
}

/** The shim itself plus the CLI entry tree and interpreter it executes. */
export function xpodCliShimReadonlyPaths(shim: XpodCliShim): string[] {
  const paths = [ shim.binDir ];
  if (shim.cliEntry) {
    const root = [ path.join(PACKAGE_ROOT, 'src'), path.join(PACKAGE_ROOT, 'dist') ]
      .find(candidate => shim.cliEntry!.startsWith(`${candidate}${path.sep}`));
    paths.push(root ?? shim.cliEntry);
  }
  if (!isStandardSystemBinaryPath(shim.execPath)) paths.push(shim.execPath);
  return paths;
}

function quotePosixShellArg(value: string): string {
  if (/[\0\r\n]/u.test(value)) {
    throw new Error(`Unsafe shell path containing control characters: ${JSON.stringify(value)}`);
  }
  return `'${value.replace(/'/gu, "'\\''")}'`;
}

function isStandardSystemBinaryPath(targetPath: string): boolean {
  const resolved = path.resolve(targetPath);
  return ['/usr/', '/bin/', '/sbin/', '/lib/', '/lib64/'].some((prefix) => resolved.startsWith(prefix));
}

function findExecutableOnPath(binaryName: string): string | undefined {
  const pathEnv = process.env.PATH ?? '';
  for (const dir of pathEnv.split(path.delimiter)) {
    const trimmed = dir.trim();
    if (!trimmed) {
      continue;
    }
    const candidate = path.join(trimmed, binaryName);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      if (fs.statSync(candidate).isFile()) {
        return candidate;
      }
    } catch {
      // Try next PATH entry.
    }
  }
  return undefined;
}

function resolveXpodCliShimTarget(
  workerPath: string,
): { execPath: string; execArgs: string[]; cliEntry?: string } | undefined {
  const isSingleBinary = process.env.XPOD_BUN_SINGLE_RUNTIME === '1'
    || /^xpod(?:\.exe)?$/iu.test(path.basename(process.execPath));
  if (isSingleBinary) {
    return { execPath: process.execPath, execArgs: [] };
  }

  const srcEntry = path.join(PACKAGE_ROOT, 'src', 'cli', 'index.ts');
  const distEntry = path.join(PACKAGE_ROOT, 'dist', 'cli', 'index.js');
  const workerIsTs = path.extname(workerPath) === '.ts';
  const currentIsBun = typeof (globalThis as { Bun?: unknown }).Bun !== 'undefined'
    || /^bun(?:\.exe)?$/iu.test(path.basename(process.execPath));

  if (currentIsBun) {
    const cliEntry = workerIsTs && fs.existsSync(srcEntry)
      ? srcEntry
      : fs.existsSync(distEntry)
        ? distEntry
        : fs.existsSync(srcEntry)
          ? srcEntry
          : undefined;
    if (!cliEntry) {
      return undefined;
    }
    return {
      execPath: process.execPath,
      execArgs: ['--no-env-file', cliEntry],
      cliEntry,
    };
  }

  if (fs.existsSync(distEntry)) {
    return {
      execPath: process.execPath,
      execArgs: [distEntry],
      cliEntry: distEntry,
    };
  }

  if (fs.existsSync(srcEntry)) {
    const bunPath = findExecutableOnPath('bun');
    if (bunPath) {
      return {
        execPath: bunPath,
        execArgs: ['--no-env-file', srcEntry],
        cliEntry: srcEntry,
      };
    }
  }

  return undefined;
}

function isValidCliShimFile(shimPath: string, expectedContent: string): boolean {
  try {
    const stat = fs.lstatSync(shimPath);
    if (
      !stat.isFile()
      || stat.isSymbolicLink()
      || (stat.mode & 0o111) === 0
      || (stat.mode & 0o022) !== 0
      || (typeof process.getuid === 'function' && stat.uid !== process.getuid())
    ) {
      return false;
    }
    return fs.readFileSync(shimPath, 'utf8') === expectedContent;
  } catch {
    return false;
  }
}
