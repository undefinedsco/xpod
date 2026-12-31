import { lstat, mkdir, rename } from 'node:fs/promises';
import path from 'node:path';

const CREDENTIALS = '.credentials.json';

/**
 * The directory Claude keeps its login in, one level inside the login directory.
 *
 * Claude renews an expired login under a lock it creates next to this directory
 * (`<directory>.lock`). The sandbox only lets it write inside the login directory,
 * so the lock has to land there as well: with the login directory itself, the
 * first renewal was refused and the owner had to sign in again.
 */
export function claudeLoginStore(loginDir: string): string {
  return path.join(loginDir, 'claude');
}

/** Creates the store, and moves in a login written before it existed. */
export async function prepareClaudeLoginStore(loginDir: string): Promise<void> {
  const store = claudeLoginStore(loginDir);
  await mkdir(store, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'EEXIST') throw error;
  });
  // A Run can write here: never follow a link it left behind.
  const stat = await lstat(store);
  if (!stat.isDirectory() || (stat.mode & 0o077) !== 0) throw new Error('The private Claude login directory was replaced');
  const earlier = path.join(loginDir, CREDENTIALS);
  const current = path.join(store, CREDENTIALS);
  if (await exists(current) || !(await lstat(earlier).catch(() => undefined))?.isFile()) return;
  await rename(earlier, current).catch((error: NodeJS.ErrnoException) => {
    // Another start of the same login moved it first.
    if (error.code !== 'ENOENT') throw error;
  });
}

async function exists(file: string): Promise<boolean> {
  return lstat(file).then(() => true, (error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return false;
    throw error;
  });
}
