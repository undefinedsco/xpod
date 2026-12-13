import * as path from 'node:path';
import { promises as fs } from 'node:fs';
import {
  createSqliteRuntime,
  type SqliteDatabase,
} from '@undefineds.co/xpod-afs/sqlite/SqliteRuntime';

/**
 * Single-writer guard of one local pi-durable storage directory.
 *
 * The guard is a dedicated SQLite file (`guard.sqlite`) next to, but separate
 * from, the runtime database (`runtime.sqlite`). The owner opens it through the
 * repository SQLite runtime and holds `BEGIN EXCLUSIVE` for its whole lifetime.
 * SQLite implements that with the operating system's file locks, so:
 *
 * - a second process - Node or Bun, same file format - fails its own
 *   `BEGIN EXCLUSIVE` with `SQLITE_BUSY` and must not open the runtime database
 *   read-write;
 * - the lock is released by the OS when the owner exits, also when it is
 *   killed, so takeover needs no PID liveness probe, heartbeat, or timeout;
 * - there is no timed eviction: a live owner cannot be displaced by age.
 *
 * The guard file itself is never deleted. It only ever contains uncommitted
 * guard state (the transaction is rolled back on release), so no stale owner
 * record can be trusted or needs recovery logic.
 */

/** Raised when another live process (or connection) owns the storage. */
export class LocalStorageLockBusyError extends Error {
  readonly code = 'PI_DURABLE_STORAGE_BUSY';

  constructor(readonly guardPath: string) {
    super(`pi-durable storage is already owned by another writer process: ${guardPath}`);
    this.name = 'LocalStorageLockBusyError';
  }
}

/** File name of the guard database inside an owned storage directory. */
export const PI_DURABLE_GUARD_FILE = 'guard.sqlite';

export class LocalStorageLock {
  private released = false;

  private constructor(
    readonly guardPath: string,
    private readonly database: SqliteDatabase,
  ) {}

  /**
   * Take the exclusive writer lock of `storageDir`.
   *
   * Acquisition is one non-blocking `BEGIN EXCLUSIVE`: a competing owner makes
   * it fail immediately instead of waiting for a timeout or evicting the owner.
   * Any other failure closes the guard connection before it propagates, so a
   * failed open never leaks a lock handle.
   */
  static async acquire(storageDir: string): Promise<LocalStorageLock> {
    await fs.mkdir(storageDir, { recursive: true });
    const guardPath = path.join(storageDir, PI_DURABLE_GUARD_FILE);
    const runtime = createSqliteRuntime();
    let database: SqliteDatabase | undefined;
    try {
      database = runtime.openDatabase(guardPath);
      // Fail closed: never wait for a competing writer to finish.
      database.exec('PRAGMA busy_timeout = 0');
      database.exec('BEGIN EXCLUSIVE');
    } catch (error) {
      closeGuard(database);
      if (isBusyError(error)) {
        throw new LocalStorageLockBusyError(guardPath);
      }
      throw error;
    }
    return new LocalStorageLock(guardPath, database);
  }

  /** Roll back the exclusive transaction and close the guard connection. */
  async release(): Promise<void> {
    if (this.released) {
      return;
    }
    this.released = true;
    rollbackAndClose(this.database);
  }

  /** True until `release()` ran; the OS still owns the lock until then. */
  isHeld(): boolean {
    return !this.released;
  }
}

/** Contention selects a read-only session. Other storage failures still propagate. */
export async function tryAcquirePiDurableWriter(storageDir: string): Promise<LocalStorageLock | undefined> {
  try {
    return await LocalStorageLock.acquire(storageDir);
  } catch (error) {
    if (error instanceof LocalStorageLockBusyError) return undefined;
    throw error;
  }
}

function rollbackAndClose(database: SqliteDatabase): void {
  try {
    database.exec('ROLLBACK');
  } catch {
    // The transaction may already be gone (failed open, or the connection was
    // closed under us); closing the handle is still required.
  }
  try {
    database.close();
  } catch {
    // Process exit releases the OS lock even if the explicit close fails.
  }
}

function closeGuard(database: SqliteDatabase | undefined): void {
  if (database) {
    rollbackAndClose(database);
  }
}

/** Detect SQLite's busy/locked errors across the Node and Bun backends. */
function isBusyError(error: unknown): boolean {
  if (!error || typeof error !== 'object') {
    return false;
  }
  const candidate = error as {
    readonly code?: unknown;
    readonly errcode?: unknown;
    readonly errno?: unknown;
    readonly message?: unknown;
  };
  if (candidate.code === 'SQLITE_BUSY' || candidate.code === 'SQLITE_LOCKED') {
    return true;
  }
  if (candidate.errcode === 5 || candidate.errno === 5) {
    return true;
  }
  return typeof candidate.message === 'string'
    && /database (?:table )?is locked/i.test(candidate.message);
}
