import { NativeLoginOwnerReviewRequiredError } from './NativeLoginSession';
import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, linkSync, writeFileSync } from 'node:fs';
import { lstat, mkdir, mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import { codexHome } from './CodexRunConfiguration';
import { LocalStorageLock } from './PiDurableStorageLock';

/** Only the host may publish a login, after the pinned client's same-home status succeeds. */
export interface CodexLoginTransaction {
  readonly home: string;
  readonly workdir: string;
  commitVerified(signal: AbortSignal): void;
  close(): Promise<void>;
}

/**
 * Device login deletes auth.json before authenticating. Give it a fresh private
 * home, never the live account store. The OS lock serializes managed replacements;
 * existing authorization is never replaced, even by a verified new login.
 */
export async function beginCodexLogin(storageRoot: string, loginDir: string): Promise<CodexLoginTransaction> {
  // Keep the guard outside directories writable by an ACP process.
  const lockDirectory = path.join(storageRoot, 'login-locks', createHash('sha256').update(loginDir).digest('hex'));
  await mkdir(lockDirectory, { recursive: true, mode: 0o700 });
  const guard = await lstat(lockDirectory);
  if (!guard.isDirectory() || (guard.mode & 0o077) !== 0) throw new Error('The Codex login guard is not private');
  const lock = await LocalStorageLock.acquire(lockDirectory);
  let directory: string | undefined;
  try {
    const target = path.join(loginDir, 'auth.json');
    const hadExistingLogin = credential(target) !== undefined;
    directory = await mkdtemp(path.join(storageRoot, 'login-'));
    const home = path.join(directory, 'home');
    const workdir = path.join(directory, 'work');
    await Promise.all([home, workdir].map(entry => mkdir(entry, { mode: 0o700 })));
    const pending = path.join(directory, 'verified-auth.json');
    let committed = false;
    let closing: Promise<void> | undefined;
    return {
      home, workdir,
      commitVerified(signal) {
        if (committed || closing) throw new Error('The Codex login transaction is no longer open');
        signal.throwIfAborted();
        const candidate = credential(path.join(codexHome(home), 'auth.json'));
        if (!candidate) throw new Error('The verified Codex login file is missing');
        if (hadExistingLogin) throw new NativeLoginOwnerReviewRequiredError();
        // No asynchronous boundary between the final cancellation check and the
        // atomic create: link fails with EEXIST if any writer created the target.
        // Never unlink or replace a shared credential, including a concurrent refresh.
        writeFileSync(pending, candidate.bytes, { mode: 0o600, flag: 'wx' });
        signal.throwIfAborted();
        try { linkSync(pending, target); } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new NativeLoginOwnerReviewRequiredError();
          throw error;
        }
        committed = true;
      },
      close() {
        return closing ??= rm(directory!, { recursive: true, force: true }).finally(() => lock.release());
      },
    };
  } catch (error) {
    try {
      if (directory) await rm(directory, { recursive: true, force: true });
    } finally {
      await lock.release();
    }
    throw error;
  }
}

/** Read no links, devices or public files, and never include credential bytes in an error. */
function credential(file: string): { bytes: Buffer } | undefined {
  let fd: number;
  try {
    if (!lstatSync(file).isFile()) throw new Error('The Codex login entry is not a regular file');
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw new Error('The Codex login file could not be safely opened');
  }
  try {
    const stat = fstatSync(fd, { bigint: true });
    if (!stat.isFile() || (stat.mode & 0o077n) !== 0n || stat.nlink !== 1n || stat.size > 1024n * 1024n) {
      throw new Error('The Codex login file is not a private regular file');
    }
    const bytes = readFileSync(fd);
    return { bytes };
  } finally {
    closeSync(fd);
  }
}
