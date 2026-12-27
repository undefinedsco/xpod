import { randomUUID } from 'node:crypto';
import { constants, createWriteStream } from 'node:fs';
import { open, rename, unlink } from 'node:fs/promises';
import type { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { coldFileObjectKey, type ColdFileObjects } from './ColdFileObjects';
import { openColdDiskMount } from './ColdDiskMount';

/**
 * A private object directory on a mounted disk. Callers publish the returned
 * version in resource metadata only after the object is durable.
 */
export class ColdDiskObjects implements ColdFileObjects {
  public constructor(private readonly mountPath: string) {}

  public async put(resource: string, body: Readable): Promise<string> {
    const version = randomUUID();
    const mount = await openColdDiskMount(this.mountPath);
    const temporary = `/proc/self/fd/${mount.fd}/.pending-${version}`;
    try {
      await pipeline(body, createWriteStream(temporary, { flags: 'wx', mode: 0o600 }));
      const output = await open(temporary, constants.O_RDWR | constants.O_NOFOLLOW);
      try {
        await output.sync();
      } finally {
        await output.close();
      }
      // Publish within the same directory. SMB shares need not support hard links.
      // The private directory and random per-upload version keep target names disjoint.
      await rename(temporary, this.objectPath(mount.fd, resource, version));
      await mount.sync();
      return version;
    } finally {
      try {
        await unlink(temporary).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== 'ENOENT') throw error;
        });
      } finally {
        await mount.close();
      }
    }
  }

  public async get(resource: string, version: string): Promise<Readable> {
    const mount = await openColdDiskMount(this.mountPath);
    try {
      const input = await open(
        this.objectPath(mount.fd, resource, version),
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
      );
      try {
        if (!(await input.stat()).isFile()) throw new Error('Cold storage object is not a regular file');
        return input.createReadStream();
      } catch (error) {
        await input.close();
        throw error;
      }
    } finally {
      await mount.close();
    }
  }

  public async delete(resource: string, version: string): Promise<void> {
    const mount = await openColdDiskMount(this.mountPath);
    try {
      await unlink(this.objectPath(mount.fd, resource, version)).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') throw error;
      });
      await mount.sync();
    } finally {
      await mount.close();
    }
  }

  private objectPath(mountFd: number, resource: string, version: string): string {
    return `/proc/self/fd/${mountFd}/${coldFileObjectKey(resource, version)}`;
  }
}
