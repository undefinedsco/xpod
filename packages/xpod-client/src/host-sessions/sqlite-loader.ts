const BUN_SQLITE_SPECIFIER = 'bun:sqlite';
const NODE_SQLITE_SPECIFIER = 'node:sqlite';

export interface SqliteLikeStatement {
  all(...params: unknown[]): unknown[];
  get(...params: unknown[]): unknown;
  run(...params: unknown[]): unknown;
}

export interface SqliteLikeDatabase {
  prepare?(sql: string): SqliteLikeStatement;
  query?(sql: string): SqliteLikeStatement;
  exec?(sql: string): void;
  close(): void;
}

type SqliteDatabaseCtor = new (
  filename: string,
  options?: Record<string, unknown>,
) => SqliteLikeDatabase;

function isBunRuntime(): boolean {
  return typeof (globalThis as { Bun?: unknown }).Bun !== 'undefined';
}

/**
 * Shared optional SQLite loader for host-session modules.
 *
 * IMPORTANT: Keep `BUN_SQLITE_SPECIFIER` and `NODE_SQLITE_SPECIFIER` declared
 * once in this module so `packages/xpod-api/scripts/bundle-runtime.ts`
 * (`adaptXpodClientSqlite`) can literalize both optional imports cleanly.
 */
export async function openSqliteDatabase(
  filename: string,
  options: { readonly: boolean },
): Promise<SqliteLikeDatabase | null> {
  if (isBunRuntime()) {
    try {
      const mod = await import(/* @vite-ignore */ BUN_SQLITE_SPECIFIER) as { Database?: SqliteDatabaseCtor };
      if (typeof mod.Database === 'function') {
        return new mod.Database(filename, options.readonly ? { readonly: true } : {});
      }
    } catch {
      // Fall through to node:sqlite when bun:sqlite fails or is unavailable.
    }
  }
  try {
    const mod = await import(/* @vite-ignore */ NODE_SQLITE_SPECIFIER) as { DatabaseSync?: SqliteDatabaseCtor };
    if (typeof mod.DatabaseSync === 'function') {
      return new mod.DatabaseSync(filename, options.readonly ? { readOnly: true } : {});
    }
  } catch {
    // Caller decides whether null is fatal.
  }
  return null;
}
