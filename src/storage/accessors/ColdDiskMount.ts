import { open, readFile, realpath } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { constants } from 'node:fs';
import { isAbsolute } from 'node:path';
import { ColdStorageUnavailableError } from './ColdFileObjects';

export class ColdDiskMountUnavailableError extends ColdStorageUnavailableError {}

function decodeMountPath(path: string): string {
  return path.replace(/\\([0-7]{3})/gu, (_, octal: string) => String.fromCharCode(Number.parseInt(octal, 8)));
}

export function findColdDiskMountId(mountInfo: string, mountPath: string): string | undefined {
  const matches = mountInfo.split('\n').filter((line) => {
    const fields = line.split(' ');
    return fields.length > 5 && decodeMountPath(fields[4]) === mountPath;
  });
  // Reject ambiguous stacked mounts.
  return matches.length === 1 ? matches[0].split(' ')[0] : undefined;
}

/**
 * Pin the Linux mount for the duration of an operation. Resolving relative
 * paths via the returned descriptor prevents a detach from redirecting writes
 * into the directory underneath the mount.
 */
export async function openColdDiskMount(mountPath: string): Promise<FileHandle> {
  try {
    return await openVerifiedMount(mountPath);
  } catch {
    throw new ColdDiskMountUnavailableError('Cold storage mount is unavailable');
  }
}

async function openVerifiedMount(mountPath: string): Promise<FileHandle> {
  if (!isAbsolute(mountPath) || mountPath === '/' || await realpath(mountPath) !== mountPath) {
    throw new Error('Cold storage requires a canonical, dedicated mount point');
  }
  const mountId = findColdDiskMountId(await readFile('/proc/self/mountinfo', 'utf8'), mountPath);
  if (!mountId) throw new Error('Cold storage mount is unavailable');

  const root = await open(mountPath, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    const descriptor = await readFile(`/proc/self/fdinfo/${root.fd}`, 'utf8');
    if (/^mnt_id:\s*(\d+)$/mu.exec(descriptor)?.[1] !== mountId) {
      throw new Error('Cold storage mount changed while opening it');
    }
    return root;
  } catch (error) {
    await root.close();
    throw error;
  }
}
