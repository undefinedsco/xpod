/**
 * Sandbox Types for Terminal Sidecar
 *
 * Common interface for cross-platform sandboxing.
 */
import { ChildProcess } from 'child_process';

export interface SandboxConfig {
  /** Working directory to allow access (user must have acl:Control) */
  workdir: string;
  /** Command to execute inside sandbox */
  command: string;
  /** Command arguments */
  args: string[];
  /** Environment variables */
  env: Record<string, string>;
  /** Whether to isolate network (default: false) */
  isolateNetwork?: boolean;
  /** Additional read-only paths */
  readonlyPaths?: string[];
  /** Restrict working directory to read-only access (default: false) */
  readOnlyWorkdir?: boolean;
  /** Host paths that must be unreadable from inside the sandbox */
  denyReadPaths?: string[];
  /**
   * Unix sockets that stay reachable when `isolateNetwork` is set. Bubblewrap
   * reaches a bind-mounted socket without a network namespace; Seatbelt needs
   * an explicit allowance because `network*` also covers Unix sockets.
   */
  allowUnixSockets?: string[];
  /** Per-process ceilings applied inside the sandbox before the command starts. */
  limits?: SandboxResourceLimits;
}

/**
 * Kernel resource limits for one sandboxed process tree.
 *
 * Wall-clock time is not an rlimit; the launcher's owner enforces it by
 * killing the process. `memoryBytes` (RLIMIT_DATA) is applied where the
 * platform supports it (Linux); macOS rejects it and keeps CPU/file limits.
 */
export interface SandboxResourceLimits {
  cpuSeconds?: number;
  memoryBytes?: number;
  /** Largest single file the process may write (RLIMIT_FSIZE). */
  fileSizeBytes?: number;
}

/**
 * Wrap a command so the given limits are set by `/bin/sh` and then the
 * command replaces the shell. A limit the kernel refuses aborts the launch
 * instead of running unbounded.
 */
export function withResourceLimits(
  command: string,
  args: string[],
  limits: SandboxResourceLimits | undefined,
  options: { memory: boolean },
): { command: string; args: string[] } {
  const steps: string[] = [];
  const positive = (value: number | undefined): value is number =>
    typeof value === 'number' && Number.isFinite(value) && value > 0;
  if (positive(limits?.cpuSeconds)) steps.push(`ulimit -t ${Math.ceil(limits.cpuSeconds)}`);
  // POSIX sh counts -f in 512-byte blocks.
  if (positive(limits?.fileSizeBytes)) steps.push(`ulimit -f ${Math.ceil(limits.fileSizeBytes / 512)}`);
  if (options.memory && positive(limits?.memoryBytes)) steps.push(`ulimit -d ${Math.ceil(limits.memoryBytes / 1024)}`);
  if (steps.length === 0) return { command, args };
  return { command: '/bin/sh', args: ['-c', `${steps.join(' && ')} && exec "$0" "$@"`, command, ...args] };
}

export interface SandboxResult {
  /** The spawned child process */
  process: ChildProcess;
  /** Whether the process is running in a sandbox */
  sandboxed: boolean;
  /** The sandbox technology used */
  technology: 'bubblewrap' | 'sandbox-exec' | 'none';
}

export interface Sandbox {
  /**
   * Check if this sandbox technology is available on the current system.
   */
  isAvailable(): boolean;

  /**
   * Launch a sandboxed process.
   */
  launch(config: SandboxConfig): SandboxResult;

  /**
   * Prove that `isolateNetwork` actually isolates on this host by running a
   * real sandboxed check. `false` is the only answer when it cannot be shown.
   */
  probeNetworkIsolation?(): Promise<boolean>;
}
