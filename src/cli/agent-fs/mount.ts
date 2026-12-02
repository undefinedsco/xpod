import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';

/** Fixed AgentFS upstream revision the prototype helper must be built against. */
export const AGENTFS_UPSTREAM = {
  repository: 'https://github.com/tursodatabase/agentfs',
  commit: '0a014ebd4918615baff589ed17486e557e7c6a23',
  sdkCrate: 'sdk/rust',
  cliCrate: 'cli',
} as const;

export interface MountPrerequisites {
  platform: string;
  helperPath?: string;
  helperPresent: boolean;
  /** Prerequisite-shell binary used for diagnostics only; never a mount. */
  checkBinaryPath?: string;
  fuseAvailable: boolean;
  nfsMountAvailable: boolean;
  upstream: typeof AGENTFS_UPSTREAM;
  blockers: string[];
}

function firstExisting(candidates: (string | undefined)[]): string | undefined {
  for (const candidate of candidates) {
    if (!candidate) {
      continue;
    }
    try {
      if (statSync(candidate).isFile()) {
        return candidate;
      }
    } catch {
      continue;
    }
  }
  return undefined;
}

/** The real mount helper. Absent until the AgentFS-linked build exists. */
export function resolveHelperPath(repoRoot: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  if (process.argv[1]?.startsWith('/$bunfs/')) {
    return firstExisting([ env.XPOD_AGENTFS_HELPER, path.join(path.dirname(process.execPath), '..', 'helper', 'agentfs-pod') ]);
  }
  return firstExisting([
    env.XPOD_AGENTFS_HELPER,
    path.join(repoRoot, 'tools/agentfs-pod/target/release/agentfs-pod'),
    path.join(repoRoot, 'tools/agentfs-pod/target/debug/agentfs-pod'),
  ]);
}

/** Diagnostic-only prerequisite shell; deliberately a different binary name. */
export function resolveCheckBinaryPath(repoRoot: string): string | undefined {
  return firstExisting([
    path.join(repoRoot, 'tools/agentfs-pod/target/release/agentfs-pod-check'),
    path.join(repoRoot, 'tools/agentfs-pod/target/debug/agentfs-pod-check'),
  ]);
}

function detectFuse(platform: string): boolean {
  if (platform === 'darwin') {
    return existsSync('/Library/Filesystems/macfuse.fs') ||
      existsSync('/usr/local/lib/libfuse.dylib') ||
      existsSync('/opt/homebrew/lib/libfuse.dylib');
  }
  if (platform === 'linux') {
    return existsSync('/dev/fuse');
  }
  return false;
}

export type MountBackendKind = 'nfs' | 'fuse';

export function defaultBackend(platform: string = process.platform): MountBackendKind {
  return platform === 'linux' ? 'fuse' : 'nfs';
}

export function describePrerequisites(
  repoRoot: string,
  env: NodeJS.ProcessEnv = process.env,
  backend: MountBackendKind = defaultBackend(),
): MountPrerequisites {
  const platform = process.platform;
  const helperPath = resolveHelperPath(repoRoot, env);
  const fuseAvailable = detectFuse(platform);
  const nfsMountAvailable = existsSync('/sbin/mount_nfs') || existsSync('/usr/sbin/mount.nfs');
  const blockers: string[] = [];
  if (!helperPath) {
    blockers.push(
      `AgentFS Pod helper not built. Build tools/agentfs-pod against ${AGENTFS_UPSTREAM.repository}@${AGENTFS_UPSTREAM.commit}.`,
    );
  }
  // NFS uses a userspace server; it does not require FUSE or a system nfsd.
  if (backend === 'fuse' && !fuseAvailable) {
    blockers.push('FUSE kernel driver / /dev/fuse is not available on this host.');
  }
  if (backend === 'nfs' && !nfsMountAvailable) {
    blockers.push('NFS mount utility (/sbin/mount_nfs or /usr/sbin/mount.nfs) is not available on this host.');
  }
  return {
    platform,
    helperPath,
    helperPresent: Boolean(helperPath),
    checkBinaryPath: resolveCheckBinaryPath(repoRoot),
    fuseAvailable,
    nfsMountAvailable,
    upstream: AGENTFS_UPSTREAM,
    blockers,
  };
}

export class MountUnavailableError extends Error {
  public constructor(public readonly prerequisites: MountPrerequisites) {
    super(`AgentFS Pod mount is not available: ${prerequisites.blockers.join(' ')}`);
    this.name = 'MountUnavailableError';
  }
}

/**
 * Fails loudly instead of pretending a mount exists. A "successful mount"
 * claim requires an actual OS mount performed by the helper; if the helper or
 * selected mount backend is missing, this prototype must not fabricate it.
 */
export function assertMountable(prerequisites: MountPrerequisites): void {
  if (prerequisites.blockers.length > 0) {
    throw new MountUnavailableError(prerequisites);
  }
}

function normalizeMountPath(raw: string): string {
  const trimmed = raw.replace(/\/+$/, '');
  return trimmed.length === 0 ? '/' : trimmed;
}

function candidateMountPaths(mountpoint: string): string[] {
  const candidates: string[] = [];
  const push = (value: string): void => {
    const norm = normalizeMountPath(value);
    if (!candidates.includes(norm)) {
      candidates.push(norm);
    }
  };
  push(path.resolve(mountpoint));
  const parent = path.dirname(path.resolve(mountpoint));
  const name = path.basename(path.resolve(mountpoint));
  try {
    push(path.join(realpathSync(parent), name));
  } catch {
    // Parent may not exist yet.
  }
  for (const entry of [ ...candidates ]) {
    if (entry.startsWith('/tmp/') || entry.startsWith('/var/') || entry.startsWith('/etc/')) {
      push(`/private${entry}`);
    } else if (entry.startsWith('/private/')) {
      push(entry.slice('/private'.length));
    }
  }
  return candidates;
}

/**
 * Non-blocking check against the kernel mount table so we never call `stat()`
 * on a potentially stalled mountpoint.
 */
export function isMountpointMounted(mountpoint: string, platform: string = process.platform): boolean {
  const candidates = candidateMountPaths(mountpoint);
  if (platform === 'linux') {
    try {
      const content = readFileSync('/proc/self/mountinfo', 'utf8');
      for (const line of content.split('\n')) {
        const fields = line.split(/\s+/);
        const target = fields[4];
        if (!target) {
          continue;
        }
        const unescaped = target
          .replace(/\\040/g, ' ')
          .replace(/\\011/g, '\t')
          .replace(/\\012/g, '\n')
          .replace(/\\134/g, '\\');
        if (candidates.includes(normalizeMountPath(unescaped))) {
          return true;
        }
      }
    } catch {
      return false;
    }
    return false;
  }
  if (platform === 'darwin') {
    const result = spawnSync('/sbin/mount', [], { encoding: 'utf8', timeout: 3000 });
    if (result.status !== 0 || !result.stdout) {
      return false;
    }
    for (const line of result.stdout.split('\n')) {
      const onIndex = line.indexOf(' on ');
      const parenIndex = line.lastIndexOf(' (');
      if (onIndex === -1 || parenIndex <= onIndex + 4) {
        continue;
      }
      const target = normalizeMountPath(line.slice(onIndex + 4, parenIndex));
      if (candidates.includes(target)) {
        return true;
      }
    }
    return false;
  }
  return false;
}

export interface FailedMountCleanupOptions {
  /** Whether the target path was already mounted before this mount attempt began. */
  mountedBeforeAttempt: boolean;
  /** Checks whether the target path is currently mounted in the kernel. */
  isCurrentlyMounted: () => boolean;
  /** Unmounts a mount created during this failed attempt. */
  unmount: () => Promise<void>;
  /** Stops the auth proxy after any rollback unmount completes. */
  stopProxy: () => void;
}

/**
 * Roll back a failed `mount` invocation without disturbing a pre-existing
 * healthy mount on the same directory, and always unmounting a newly-created
 * partial mount BEFORE stopping the auth proxy.
 */
export async function cleanupFailedMountAttempt(
  options: FailedMountCleanupOptions,
): Promise<{ unmounted: boolean }> {
  let unmounted = false;
  if (!options.mountedBeforeAttempt && options.isCurrentlyMounted()) {
    try {
      await options.unmount();
      unmounted = true;
    } catch {
      // Best-effort rollback before stopping the proxy.
    }
  }
  options.stopProxy();
  return { unmounted };
}
