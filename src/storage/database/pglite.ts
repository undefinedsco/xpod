import type { PGlite } from '@electric-sql/pglite';

/**
 * PGlite is an in-process PostgreSQL for tests and local benchmarks. No shipped
 * profile selects driver 'pglite' (Cloud uses 'pg', Local/Standalone use SQLite),
 * so the package is a dev dependency and production code never loads it. Test
 * and tool entrypoints register the constructor once.
 */
export type PgliteFactory = (dataDir?: string) => PGlite;

let factory: PgliteFactory | undefined;

export function registerPgliteFactory(next: PgliteFactory): void {
  factory = next;
}

export async function openPglite(dataDir?: string): Promise<PGlite> {
  if (!factory) {
    throw new Error("Driver 'pglite' is for tests and local tools only; configure driver 'pg' with a connection string");
  }
  const db = factory(dataDir);
  await db.waitReady;
  return db;
}
