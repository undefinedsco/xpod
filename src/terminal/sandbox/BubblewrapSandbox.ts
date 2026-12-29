/**
 * Bubblewrap Sandbox (Linux)
 *
 * Uses Linux namespaces via bubblewrap for process isolation.
 */
import { spawn, spawnSync } from 'child_process';
import { existsSync, statSync } from 'fs';
import { getLoggerFor } from 'global-logger-factory';
import type { Sandbox, SandboxConfig, SandboxResult } from './types';

let bwrapAvailable: boolean | undefined;

export class BubblewrapSandbox implements Sandbox {
  protected readonly logger = getLoggerFor(this);

  private static readonly SYSTEM_PATHS = [
    '/usr',
    '/lib',
    '/lib64',
    '/bin',
    '/sbin',
    '/etc/resolv.conf',
    '/etc/hosts',
    '/etc/passwd',
    '/etc/group',
    '/etc/ssl',
    '/etc/ca-certificates',
  ];

  private static readonly PROBE_TIMEOUT_MS = 3_000;

  private static readonly PROBE_ARGS = [
    '--unshare-user',
    '--unshare-pid',
    '--unshare-uts',
    '--unshare-ipc',
    '--unshare-cgroup-try',
    '--ro-bind',
    '/',
    '/',
    '/bin/true',
  ] as const;

  public isAvailable(): boolean {
    if (bwrapAvailable === undefined) {
      bwrapAvailable = this.probeAvailability();
    }
    return bwrapAvailable;
  }

  private probeAvailability(): boolean {
    try {
      const result = spawnSync('bwrap', [...BubblewrapSandbox.PROBE_ARGS], {
        stdio: ['ignore', 'ignore', 'pipe'],
        encoding: 'utf8',
        timeout: BubblewrapSandbox.PROBE_TIMEOUT_MS,
      });

      if (result && !result.error && result.status === 0) {
        return true;
      }

      const detail = result?.error?.message
        ?? (typeof result?.stderr === 'string' ? result.stderr.trim() : '')
        ?? '';
      const suffix = detail ? `: ${detail}` : '';
      this.logger.warn(
        `bubblewrap namespace probe failed (status=${result?.status ?? 'null'}, signal=${result?.signal ?? 'null'})${suffix}`,
      );
      return false;
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      this.logger.warn(`bubblewrap namespace probe threw: ${message}`);
      return false;
    }
  }

  public launch(config: SandboxConfig): SandboxResult {
    const args = this.buildArgs(config);

    this.logger.info(`Launching bubblewrap sandbox: ${config.command}`);

    const childProcess = spawn('bwrap', args, {
      env: {
        ...config.env,
        TERM: 'xterm-256color',
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    return {
      process: childProcess,
      sandboxed: true,
      technology: 'bubblewrap',
    };
  }

  private buildArgs(config: SandboxConfig): string[] {
    const args: string[] = [];

    // Unshare namespaces for isolation
    args.push('--unshare-user');
    args.push('--unshare-pid');
    args.push('--unshare-uts');
    args.push('--unshare-ipc');
    args.push('--unshare-cgroup-try');

    if (config.isolateNetwork) {
      args.push('--unshare-net');
    }

    args.push('--die-with-parent');

    // Mount essential system paths as read-only
    for (const path of BubblewrapSandbox.SYSTEM_PATHS) {
      if (existsSync(path)) {
        args.push('--ro-bind', path, path);
      }
    }

    // Mount /dev, /proc, /tmp
    args.push('--dev', '/dev');
    args.push('--proc', '/proc');
    args.push('--tmpfs', '/tmp');
    args.push('--tmpfs', '/home');

    // Additional read-only paths
    if (config.readonlyPaths) {
      for (const path of config.readonlyPaths) {
        if (existsSync(path)) {
          args.push('--ro-bind', path, path);
        }
      }
    }

    // Mount the working directory (read-only when readOnlyWorkdir is enabled)
    args.push(config.readOnlyWorkdir === true ? '--ro-bind' : '--bind', config.workdir, config.workdir);
    args.push('--chdir', config.workdir);

    // Mask sensitive host paths with an empty read-only tmpfs (directories) or /dev/null (files)
    if (config.denyReadPaths) {
      const normalizedWorkdir = config.workdir.replace(/\/+$/u, '') || '/';
      for (const denyPath of config.denyReadPaths) {
        if (!denyPath || !existsSync(denyPath)) {
          continue;
        }
        const normalizedDeny = denyPath.replace(/\/+$/u, '') || '/';
        if (
          normalizedWorkdir === normalizedDeny
          || normalizedWorkdir.startsWith(`${normalizedDeny}/`)
        ) {
          continue;
        }
        let isDirectory = true;
        try {
          isDirectory = typeof statSync === 'function' ? statSync(normalizedDeny).isDirectory() : true;
        } catch {
          continue;
        }
        if (isDirectory) {
          args.push('--tmpfs', normalizedDeny, '--remount-ro', normalizedDeny);
        } else {
          args.push('--ro-bind', '/dev/null', normalizedDeny);
        }
      }
    }

    // Environment variables
    for (const [key, value] of Object.entries(config.env)) {
      args.push('--setenv', key, value);
    }
    args.push('--setenv', 'TERM', 'xterm-256color');

    // Command
    args.push(config.command);
    args.push(...config.args);

    return args;
  }
}
