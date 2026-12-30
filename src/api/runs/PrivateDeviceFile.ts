import { constants } from 'node:fs';
import { lstat, open, rename, rm } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import path from 'node:path';

/**
 * Owner-private files kept in a device storage directory (the native ACP review,
 * the work-copy repository registry). Reading refuses anything another user or
 * a link could have planted; writing replaces the file in one step.
 */
export async function readPrivateDeviceFile(storageRoot: string, name: string, sizeLimit: number): Promise<Buffer | undefined> {
  const currentUid = process.getuid?.();
  if (currentUid === undefined || !constants.O_NOFOLLOW) return undefined;
  const filename = path.join(storageRoot, name);
  try {
    const directory = await lstat(storageRoot);
    if (!directory.isDirectory()) throw new Error('Native ACP review directory must be private');
    const handle = await open(filename, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = await handle.stat();
      if (directory.uid !== currentUid || (directory.mode & 0o077) !== 0 ||
          !stat.isFile() || stat.uid !== currentUid || stat.nlink !== 1 || (stat.mode & 0o077) !== 0 ||
          stat.size === 0 || stat.size > sizeLimit) throw new Error('Native ACP review file must be private');
      const buffer = Buffer.alloc(sizeLimit + 1);
      const { bytesRead } = await handle.read(buffer);
      if (bytesRead !== stat.size) throw new Error('Native ACP review changed during read');
      return buffer.subarray(0, bytesRead);
    } finally {
      await handle.close();
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

/** Replace the file in one step, so a running reader sees either the old content or the new one. */
export async function writePrivateDeviceFile(filename: string, raw: Buffer): Promise<void> {
  const temporary = `${filename}.${randomUUID()}.tmp`;
  try {
    const handle = await open(temporary, 'wx', 0o600);
    try {
      await handle.writeFile(raw);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(temporary, filename);
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
}
