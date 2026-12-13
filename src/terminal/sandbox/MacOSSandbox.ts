/**
 * macOS Sandbox (sandbox-exec / Seatbelt)
 *
 * Uses macOS sandbox-exec with Seatbelt profiles for process isolation.
 */
import { spawn, execSync } from 'child_process';
import { existsSync, realpathSync, statSync, writeFileSync, unlinkSync } from 'fs';
import { tmpdir } from 'os';
import { join, resolve } from 'path';
import { randomUUID } from 'crypto';
import { getLoggerFor } from 'global-logger-factory';
import type { Sandbox, SandboxConfig, SandboxResult } from './types';

let sandboxExecAvailable: boolean | undefined;

export class MacOSSandbox implements Sandbox {
  protected readonly logger = getLoggerFor(this);

  public isAvailable(): boolean {
    if (sandboxExecAvailable === undefined) {
      try {
        // Check if we're on macOS and sandbox-exec exists
        if (process.platform !== 'darwin') {
          sandboxExecAvailable = false;
        } else {
          execSync('which sandbox-exec', { stdio: 'ignore' });
          sandboxExecAvailable = true;
        }
      } catch {
        sandboxExecAvailable = false;
      }
    }
    return sandboxExecAvailable;
  }

  public launch(config: SandboxConfig): SandboxResult {
    const profilePath = this.createProfile(config);

    this.logger.info(`Launching macOS sandbox: ${config.command}`);

    const childProcess = spawn('sandbox-exec', ['-f', profilePath, config.command, ...config.args], {
      cwd: config.workdir,
      env: {
        TERM: 'xterm-256color',
        ...config.env,
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    // Clean up profile after process exits
    childProcess.on('exit', () => {
      try {
        unlinkSync(profilePath);
      } catch {
        // Ignore cleanup errors
      }
    });

    return {
      process: childProcess,
      sandboxed: true,
      technology: 'sandbox-exec',
    };
  }

  /**
   * Create a Seatbelt profile for the sandbox.
   *
   * Strategy: Allow most operations by default, then deny writes outside workdir.
   * This is more robust than deny-by-default which breaks many macOS subsystems.
   *
   * Profile:
   * - Allow default (reading, processes, etc.)
   * - Deny writes to root filesystem
   * - Allow writes only to: workdir, temp dirs, var/folders
   * - Optionally deny network
   */
  private createProfile(config: SandboxConfig): string {
    const profileId = randomUUID().replace(/-/g, '').slice(0, 8);
    const profilePath = join(tmpdir(), `xpod-sandbox-${profileId}.sb`);

    const tmpDir = tmpdir();
    const rules: string[] = [
      '(version 1)',
      '',
      '; Allow most operations by default (macOS needs many subsystems)',
      '(allow default)',
      '',
      '; Deny writes to the entire filesystem by default',
      '(deny file-write* (subpath "/"))',
      '',
    ];

    if (config.readOnlyWorkdir !== true) {
      rules.push('; Allow writes to workdir');
      for (const workdirVariant of expandMacOSPathVariants(config.workdir)) {
        rules.push(`(allow file-write* (subpath "${escapeSeatbeltPath(workdirVariant)}"))`);
      }
      rules.push('');
    }

    rules.push(
      '; Allow writes to temp directories',
      '(allow file-write* (subpath "/private/tmp"))',
      '(allow file-write* (subpath "/tmp"))',
      `(allow file-write* (subpath "${escapeSeatbeltPath(tmpDir)}"))`,
      '(allow file-write* (subpath "/var/folders"))',
      '(allow file-write* (subpath "/private/var/folders"))',
    );

    if (config.readOnlyWorkdir === true) {
      rules.push('');
      rules.push('; Enforce read-only workdir even when workdir resides under a temp directory');
      for (const workdirVariant of expandMacOSPathVariants(config.workdir)) {
        rules.push(`(deny file-write* (subpath "${escapeSeatbeltPath(workdirVariant)}"))`);
      }
    }

    if (config.denyReadPaths && config.denyReadPaths.length > 0) {
      rules.push('');
      rules.push('; Deny reads to sensitive host paths');
      const seenDeny = new Set<string>();
      for (const rawPath of config.denyReadPaths) {
        if (!rawPath || typeof rawPath !== 'string') {
          continue;
        }
        for (const variant of expandMacOSPathVariants(rawPath)) {
          if (seenDeny.has(variant)) {
            continue;
          }
          seenDeny.add(variant);
          rules.push(`(deny file-read* (subpath "${escapeSeatbeltPath(variant)}"))`);
        }
      }
    }

    // Network isolation
    if (config.isolateNetwork) {
      rules.push('');
      rules.push('; Deny network access');
      rules.push('(deny network*)');
    }

    // Additional read-only paths (already readable by default; deny writes if inside writable temp dirs)
    if (config.readonlyPaths && config.readonlyPaths.length > 0) {
      rules.push('');
      rules.push('; Additional read-only paths');
      const seenReadOnly = new Set<string>();
      for (const p of config.readonlyPaths) {
        if (!p || typeof p !== 'string') {
          continue;
        }
        rules.push(`; readonly: ${p.replace(/[\r\n\0]/gu, '')}`);
        if (isPathUnderTempDir(p, tmpDir) && !isLikelySocketPath(p)) {
          for (const variant of expandMacOSPathVariants(p)) {
            if (seenReadOnly.has(variant)) {
              continue;
            }
            seenReadOnly.add(variant);
            rules.push(`(deny file-write* (subpath "${escapeSeatbeltPath(variant)}"))`);
          }
        }
      }
    }

    const profile = rules.join('\n');
    writeFileSync(profilePath, profile);

    this.logger.debug(`Created sandbox profile: ${profilePath}`);
    return profilePath;
  }
}

function escapeSeatbeltPath(rawPath: string): string {
  if (/[\0\r\n]/u.test(rawPath)) {
    throw new Error(`Invalid Seatbelt sandbox path containing control characters: ${JSON.stringify(rawPath)}`);
  }
  return rawPath.replace(/\\/gu, '\\\\').replace(/"/gu, '\\"');
}

function addMacOSPathVariants(targetPath: string, variants: Set<string>): void {
  const normalized = targetPath.replace(/\/+$/u, '') || '/';
  variants.add(normalized);
  if (normalized === '/tmp' || normalized.startsWith('/tmp/')) {
    variants.add(`/private${normalized}`);
  } else if (normalized === '/private/tmp' || normalized.startsWith('/private/tmp/')) {
    variants.add(normalized.slice('/private'.length));
  } else if (normalized === '/var' || normalized.startsWith('/var/')) {
    variants.add(`/private${normalized}`);
  } else if (normalized === '/private/var' || normalized.startsWith('/private/var/')) {
    variants.add(normalized.slice('/private'.length));
  }
}

function isPathUnderTempDir(rawPath: string, tmpDir: string): boolean {
  if (/[\0\r\n]/u.test(rawPath)) {
    return false;
  }
  const pathVariants = expandMacOSPathVariants(rawPath);
  const tempRoots = new Set<string>([
    '/tmp',
    '/private/tmp',
    '/var/folders',
    '/private/var/folders',
    ...expandMacOSPathVariants(tmpDir),
  ]);
  for (const variant of pathVariants) {
    for (const root of tempRoots) {
      if (variant === root || variant.startsWith(`${root}/`)) {
        return true;
      }
    }
  }
  return false;
}

function isLikelySocketPath(rawPath: string): boolean {
  if (rawPath.endsWith('.sock')) {
    return true;
  }
  try {
    if (typeof existsSync === 'function' && existsSync(rawPath) && typeof statSync === 'function') {
      const stats = statSync(rawPath);
      return typeof stats.isSocket === 'function' && stats.isSocket();
    }
  } catch {
    // Ignore stat errors; enforce read-only by default.
  }
  return false;
}

function expandMacOSPathVariants(rawPath: string): string[] {
  const variants = new Set<string>();
  if (/[\0\r\n]/u.test(rawPath)) {
    variants.add(rawPath);
    return Array.from(variants);
  }
  const resolved = resolve(rawPath);
  addMacOSPathVariants(resolved, variants);
  try {
    if (typeof existsSync === 'function' && existsSync(resolved) && typeof realpathSync === 'function') {
      const real = realpathSync(resolved);
      if (real && real !== resolved) {
        addMacOSPathVariants(real, variants);
      }
    }
  } catch {
    // Ignore transient/inaccessible paths; logical path variants remain protected.
  }
  return Array.from(variants);
}
