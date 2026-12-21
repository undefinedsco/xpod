/**
 * Bubblewrap Sandbox (Linux)
 *
 * Uses Linux namespaces via bubblewrap for process isolation.
 */
import { spawn, execSync } from 'child_process';
import { existsSync, mkdtempSync, rmSync, statSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { getLoggerFor } from 'global-logger-factory';
import { withResourceLimits, type Sandbox, type SandboxConfig, type SandboxResult } from './types';

const PROBE_TIMEOUT_MS = 10_000;

/**
 * Interfaces listed in `/proc/net/dev`. A fresh network namespace has only
 * `lo`; any other interface means the host network is still reachable.
 */
export function parseProcNetDevInterfaces(text: string): string[] {
  return text.split('\n').slice(2).map(line => line.split(':')[0]?.trim() ?? '').filter(Boolean);
}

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

  public isAvailable(): boolean {
    if (bwrapAvailable === undefined) {
      try {
        execSync('which bwrap', { stdio: 'ignore' });
        bwrapAvailable = true;
      } catch {
        bwrapAvailable = false;
      }
    }
    return bwrapAvailable;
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

  /**
   * Run `cat /proc/net/dev` through the exact argument builder used for Runs
   * with `isolateNetwork` set. Isolation is proven only when bubblewrap starts,
   * exits cleanly and the namespace lists no interface besides loopback.
   */
  public async probeNetworkIsolation(): Promise<boolean> {
    if (!this.isAvailable()) return false;
    const workdir = mkdtempSync(join(tmpdir(), 'xpod-netns-probe-'));
    try {
      const args = this.buildArgs({ workdir, command: '/bin/cat', args: ['/proc/net/dev'], env: {}, isolateNetwork: true });
      const output = await new Promise<string | undefined>((resolve) => {
        const child = spawn('bwrap', args, { stdio: ['ignore', 'pipe', 'ignore'] });
        const chunks: Buffer[] = [];
        const timer = setTimeout(() => { child.kill('SIGKILL'); resolve(undefined); }, PROBE_TIMEOUT_MS);
        child.stdout?.on('data', (chunk: Buffer) => chunks.push(chunk));
        child.on('error', () => { clearTimeout(timer); resolve(undefined); });
        child.on('close', (code) => {
          clearTimeout(timer);
          resolve(code === 0 ? Buffer.concat(chunks).toString('utf8') : undefined);
        });
      });
      const interfaces = output === undefined ? undefined : parseProcNetDevInterfaces(output);
      const isolated = Boolean(interfaces && interfaces.every(name => name === 'lo'));
      if (!isolated) this.logger.warn('Bubblewrap network isolation could not be proven on this host');
      return isolated;
    } finally {
      rmSync(workdir, { recursive: true, force: true });
    }
  }

  private buildArgs(config: SandboxConfig): string[] {
    const args: string[] = [];

    // Unshare namespaces for isolation
    args.push('--unshare-user');
    args.push('--unshare-pid');
    args.push('--unshare-uts');
    args.push('--unshare-ipc');
    args.push('--unshare-cgroup');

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

    // Command, with its resource ceilings set inside the namespace first
    const launched = withResourceLimits(config.command, config.args, config.limits, { memory: true });
    args.push(launched.command);
    args.push(...launched.args);

    return args;
  }
}
