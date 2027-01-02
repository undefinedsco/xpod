import { randomBytes } from 'node:crypto';
import { chmod, copyFile, cp, lstat, mkdir, mkdtemp, realpath, rename, rm, stat } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';

const BUN_SQLITE_SPECIFIER = 'bun:sqlite';
const NODE_SQLITE_SPECIFIER = 'node:sqlite';
const SAFE_MIGRATION_SESSION_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/u;

export const ANTIGRAVITY_MIGRATION_NOTE =
  'Migrated Antigravity Desktop App session to AGY CLI preserving full history.';

export interface MigrateAntigravitySessionOptions {
  nativeSessionId: string;
  sourcePath: string;
  appBrainRoots: readonly string[];
  cliBrainRoots: readonly string[];
}

export interface MigrateAntigravitySessionResult {
  migrated: true;
  sourcePath: string;
  note: string;
}

interface SqliteStatement {
  all(...params: unknown[]): unknown[];
  get(...params: unknown[]): unknown;
  run(...params: unknown[]): unknown;
}

interface SqliteDatabase {
  prepare?(sql: string): SqliteStatement;
  query?(sql: string): SqliteStatement;
  exec?(sql: string): void;
  close(): void;
}

type SqliteCtor = new (
  filename: string,
  options?: Record<string, unknown>,
) => SqliteDatabase;

function isBunRuntime(): boolean {
  return typeof (globalThis as { Bun?: unknown }).Bun !== 'undefined';
}

function getStmt(db: SqliteDatabase, sql: string): SqliteStatement {
  if (typeof db.prepare === 'function') return db.prepare(sql);
  if (typeof db.query === 'function') return db.query(sql);
  throw new Error('SQLite handle does not expose prepare() or query()');
}

async function fileExistsAsRegularFile(filePath: string): Promise<boolean> {
  try {
    const info = await stat(filePath);
    return info.isFile();
  } catch {
    return false;
  }
}

async function dirExists(dirPath: string): Promise<boolean> {
  try {
    const info = await stat(dirPath);
    return info.isDirectory();
  } catch {
    return false;
  }
}

async function hasNonEmptyWal(dbPath: string): Promise<boolean> {
  try {
    const info = await stat(`${dbPath}-wal`);
    return info.isFile() && info.size > 0;
  } catch {
    return false;
  }
}

function isStrictSubpath(candidatePath: string, rootDir: string): boolean {
  const resolvedRoot = path.resolve(rootDir);
  const resolvedCandidate = path.resolve(candidatePath);
  const prefix = resolvedRoot.endsWith(path.sep) ? resolvedRoot : `${resolvedRoot}${path.sep}`;
  return resolvedCandidate.startsWith(prefix);
}

async function canonicalizeExistingOrResolved(target: string): Promise<string> {
  const resolved = path.resolve(target);
  try {
    return await realpath(resolved);
  } catch {
    return resolved;
  }
}

/**
 * Verify `targetPath` is not a symlink and, when it exists, resolves strictly
 * inside `rootDir` via `realpath()`. Returns `true` when the path exists and
 * matches `expectedKind`, `false` on `ENOENT`, and throws on symlinks or escapes.
 */
async function assertNotSymlinkAndContained(
  targetPath: string,
  rootDir: string,
  expectedKind: 'file' | 'dir',
): Promise<boolean> {
  let info;
  try {
    info = await lstat(targetPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return false;
    }
    throw error;
  }
  if (info.isSymbolicLink()) {
    throw new Error(`Invalid migration path: symlinks are not allowed (${path.basename(targetPath)})`);
  }
  if (expectedKind === 'file' ? !info.isFile() : !info.isDirectory()) {
    return false;
  }
  const realRoot = await canonicalizeExistingOrResolved(rootDir);
  const realTarget = await realpath(targetPath);
  if (!isStrictSubpath(realTarget, realRoot)) {
    throw new Error(`Invalid migration path: resolved target escapes allowed root (${path.basename(targetPath)})`);
  }
  return true;
}

function validateMigrationSessionId(raw: string): string {
  if (typeof raw !== 'string') {
    throw new Error('Invalid nativeSessionId: must be a string');
  }
  const value = raw.trim();
  if (!value) {
    throw new Error('Invalid nativeSessionId: must be non-empty');
  }
  if (value.startsWith('-')) {
    throw new Error('Invalid nativeSessionId: must not start with "-"');
  }
  if (value.includes('..') || value.includes('/') || value.includes('\\') || path.basename(value) !== value) {
    throw new Error('Invalid nativeSessionId: path traversal is not allowed');
  }
  if (!SAFE_MIGRATION_SESSION_ID_RE.test(value)) {
    throw new Error('Invalid nativeSessionId: contains disallowed characters');
  }
  return value;
}

async function openSqliteDatabase(
  filename: string,
  options: { readonly: boolean },
): Promise<SqliteDatabase | null> {
  if (isBunRuntime()) {
    try {
      const mod = await import(/* @vite-ignore */ BUN_SQLITE_SPECIFIER) as { Database?: SqliteCtor };
      if (typeof mod.Database === 'function') {
        return new mod.Database(filename, options.readonly ? { readonly: true } : {});
      }
    } catch {
      // Fall through to node:sqlite when bun:sqlite fails or is unavailable.
    }
  }
  try {
    const mod = await import(/* @vite-ignore */ NODE_SQLITE_SPECIFIER) as { DatabaseSync?: SqliteCtor };
    if (typeof mod.DatabaseSync === 'function') {
      return new mod.DatabaseSync(filename, options.readonly ? { readOnly: true } : {});
    }
  } catch {
    // Caller decides whether null is fatal.
  }
  return null;
}

function escapeSqlLiteral(value: string): string {
  return value.replace(/'/gu, "''");
}

function quoteSqlIdentifier(identifier: string): string {
  return `"${identifier.replace(/"/gu, '""')}"`;
}

/**
 * Snapshot a SQLite database into `tmpDestPath` without ever modifying or
 * creating sidecar files in the source directory.
 *
 * When a non-empty `-wal` sidecar exists, we first try opening the source
 * strictly read-only and running `VACUUM INTO`. On WAL databases that lack an
 * existing `-shm` file, SQLite rejects read-only opens with `SQLITE_CANTOPEN`;
 * in that case we copy `.db` + `.db-wal` (+ `.db-shm` if present) into a
 * private temp directory and run `VACUUM INTO` from the isolated copy.
 */
async function snapshotSqliteDbReadOnly(srcDbPath: string, tmpDestPath: string): Promise<void> {
  const walPresent = await hasNonEmptyWal(srcDbPath);
  if (!walPresent) {
    await copyFile(srcDbPath, tmpDestPath);
    return;
  }

  const vacuumSql = `VACUUM INTO '${escapeSqlLiteral(tmpDestPath)}'`;
  const shmPresent = await fileExistsAsRegularFile(`${srcDbPath}-shm`);

  // Only attempt direct read-only VACUUM INTO when -shm already exists so SQLite
  // never tries to create sidecar files inside the read-only App directory.
  if (shmPresent) {
    const directDb = await openSqliteDatabase(srcDbPath, { readonly: true });
    if (directDb) {
      try {
        if (typeof directDb.exec === 'function') {
          directDb.exec(vacuumSql);
        } else {
          getStmt(directDb, vacuumSql).run();
        }
        return;
      } catch {
        // Fall through to isolated temp-copy snapshot on SQLITE_IOERR_VNODE / SQLITE_CANTOPEN.
      } finally {
        try {
          directDb.close();
        } catch {
          // Ignore close errors on read-only handles.
        }
      }
    }
  }

  // Fallback for WAL-mode DBs without an existing -shm sidecar in a read-only source dir.
  const tempDir = await mkdtemp(path.join(os.tmpdir(), 'xpod-agy-wal-'));
  try {
    const tempCopyBase = path.join(tempDir, 'source.db');
    await copyFile(srcDbPath, tempCopyBase);
    await copyFile(`${srcDbPath}-wal`, `${tempCopyBase}-wal`);
    if (shmPresent) {
      await copyFile(`${srcDbPath}-shm`, `${tempCopyBase}-shm`);
    }
    await rm(tmpDestPath, { force: true }).catch(() => undefined);
    const copyDb = await openSqliteDatabase(tempCopyBase, { readonly: false });
    if (!copyDb) {
      throw new Error('Unable to open SQLite engine to snapshot WAL conversation database');
    }
    try {
      if (typeof copyDb.exec === 'function') {
        copyDb.exec(vacuumSql);
      } else {
        getStmt(copyDb, vacuumSql).run();
      }
    } finally {
      try {
        copyDb.close();
      } catch {
        // Ignore close errors on temp snapshot copy.
      }
    }
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
}

async function openAppSummaryDbReadOnly(
  appSummaryDbPath: string,
): Promise<{ db: SqliteDatabase; cleanup: () => Promise<void> } | null> {
  const walPresent = await hasNonEmptyWal(appSummaryDbPath);
  const shmPresent = await fileExistsAsRegularFile(`${appSummaryDbPath}-shm`);

  const openIsolatedWalCopy = async (): Promise<{ db: SqliteDatabase; cleanup: () => Promise<void> } | null> => {
    const tempDir = await mkdtemp(path.join(os.tmpdir(), 'xpod-agy-summary-'));
    const tempCopyBase = path.join(tempDir, 'conversation_summaries.db');
    try {
      await copyFile(appSummaryDbPath, tempCopyBase);
      await copyFile(`${appSummaryDbPath}-wal`, `${tempCopyBase}-wal`);
      if (shmPresent) {
        await copyFile(`${appSummaryDbPath}-shm`, `${tempCopyBase}-shm`);
      }
      const copyDb = await openSqliteDatabase(tempCopyBase, { readonly: false });
      if (copyDb) {
        return {
          db: copyDb,
          cleanup: async () => {
            await rm(tempDir, { recursive: true, force: true });
          },
        };
      }
    } catch {
      // Fall through to cleanup and return null.
    }
    await rm(tempDir, { recursive: true, force: true });
    return null;
  };

  // Never open a WAL-mode DB without an existing -shm directly, or SQLite may
  // attempt to create -shm inside the read-only App directory.
  if (walPresent && !shmPresent) {
    return openIsolatedWalCopy();
  }

  const direct = await openSqliteDatabase(appSummaryDbPath, { readonly: true });
  if (direct) {
    return { db: direct, cleanup: async () => undefined };
  }

  if (walPresent) {
    return openIsolatedWalCopy();
  }

  const immutableUrl = pathToFileURL(appSummaryDbPath);
  immutableUrl.searchParams.set('mode', 'ro');
  immutableUrl.searchParams.set('immutable', '1');
  const immutable = await openSqliteDatabase(immutableUrl.toString(), { readonly: true });
  if (!immutable) return null;
  return { db: immutable, cleanup: async () => undefined };
}

function readTableColumns(db: SqliteDatabase, tableName: string): string[] {
  const rows = getStmt(db, `PRAGMA table_info(${quoteSqlIdentifier(tableName)})`).all();
  const cols: string[] = [];
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    const name = (row as { name?: unknown }).name;
    if (typeof name === 'string' && name.trim()) {
      cols.push(name);
    }
  }
  return cols;
}

/**
 * Best-effort copy of the conversation's summary row from the Desktop App
 * `conversation_summaries.db` (strictly read-only) into the CLI DB across the
 * intersection of columns, forcing `app_data_dir = 'antigravity-cli'`.
 */
async function ensureSummaryRow(
  appRoot: string,
  cliRoot: string,
  sessionId: string,
): Promise<void> {
  const appSummaryDb = path.join(appRoot, 'conversation_summaries.db');
  const cliSummaryDb = path.join(cliRoot, 'conversation_summaries.db');
  if (!isStrictSubpath(appSummaryDb, appRoot) || !isStrictSubpath(cliSummaryDb, cliRoot)) {
    return;
  }
  let appExists = false;
  let cliExists = false;
  try {
    appExists = await assertNotSymlinkAndContained(appSummaryDb, appRoot, 'file');
    cliExists = await assertNotSymlinkAndContained(cliSummaryDb, cliRoot, 'file');
    if (appExists) {
      await assertNotSymlinkAndContained(`${appSummaryDb}-wal`, appRoot, 'file');
      await assertNotSymlinkAndContained(`${appSummaryDb}-shm`, appRoot, 'file');
    }
  } catch {
    // Summary DB sync is strictly best-effort; refuse symlinks/escapes quietly.
    return;
  }
  if (!appExists || !cliExists) {
    return;
  }

  const appHandle = await openAppSummaryDbReadOnly(appSummaryDb);
  if (!appHandle) return;

  let cliDb: SqliteDatabase | null = null;
  try {
    const appCols = readTableColumns(appHandle.db, 'conversation_summaries');
    if (!appCols.includes('conversation_id')) return;

    const row = getStmt(
      appHandle.db,
      'SELECT * FROM conversation_summaries WHERE conversation_id = ? LIMIT 1',
    ).get(sessionId);
    if (!row || typeof row !== 'object') return;
    const record = row as Record<string, unknown>;

    cliDb = await openSqliteDatabase(cliSummaryDb, { readonly: false });
    if (!cliDb) return;

    const cliCols = new Set(readTableColumns(cliDb, 'conversation_summaries'));
    const commonCols = appCols.filter((col) => cliCols.has(col));
    if (!commonCols.includes('conversation_id')) return;

    const colSql = commonCols.map(quoteSqlIdentifier).join(', ');
    const placeholders = commonCols.map(() => '?').join(', ');
    const values = commonCols.map((col) => {
      if (col === 'app_data_dir') return 'antigravity-cli';
      return record[col] ?? null;
    });

    getStmt(
      cliDb,
      `INSERT OR IGNORE INTO conversation_summaries (${colSql}) VALUES (${placeholders})`,
    ).run(...values);
  } catch {
    // Summary DB sync is strictly best-effort so missing tables/locks never block migration.
  } finally {
    if (cliDb) {
      try {
        cliDb.close();
      } catch {
        // Ignore close errors.
      }
    }
    try {
      appHandle.db.close();
    } catch {
      // Ignore close errors.
    }
    await appHandle.cleanup();
  }
}

async function resolveMatchingRoots(
  sourcePath: string,
  appBrainRoots: readonly string[],
  cliBrainRoots: readonly string[],
): Promise<{
  appBrainRoot: string;
  cliBrainRoot: string;
  appRoot: string;
  cliRoot: string;
  configuredCliBrainRoot: string;
}> {
  const canonicalSource = await canonicalizeExistingOrResolved(sourcePath);
  let matchedIndex = -1;
  let matchedCanonicalAppBrainRoot = '';
  for (let i = 0; i < appBrainRoots.length; i += 1) {
    const candidateRoot = appBrainRoots[i];
    if (!candidateRoot) continue;
    const canonicalRoot = await canonicalizeExistingOrResolved(candidateRoot);
    if (isStrictSubpath(canonicalSource, canonicalRoot)) {
      matchedIndex = i;
      matchedCanonicalAppBrainRoot = canonicalRoot;
      break;
    }
  }
  if (matchedIndex === -1) {
    throw new Error('Antigravity session sourcePath is outside the configured Desktop App brain roots');
  }
  const matchedCliBrainRoot = cliBrainRoots[matchedIndex] ?? cliBrainRoots[0];
  if (!matchedCliBrainRoot) {
    throw new Error('No Antigravity CLI brain root configured for session migration');
  }
  const configuredCliBrainRoot = path.resolve(matchedCliBrainRoot);
  const cliBrainRoot = await canonicalizeExistingOrResolved(matchedCliBrainRoot);
  return {
    appBrainRoot: matchedCanonicalAppBrainRoot,
    cliBrainRoot,
    appRoot: path.dirname(matchedCanonicalAppBrainRoot),
    cliRoot: path.dirname(cliBrainRoot),
    configuredCliBrainRoot,
  };
}

/**
 * Migrate an Antigravity Desktop App session into `~/.gemini/antigravity-cli/`
 * preserving its full SQLite conversation history, brain transcript directory,
 * optional annotations file, and best-effort `conversation_summaries.db` row.
 *
 * SAFETY: Strictly READ-ONLY against `appRoot` (`~/.gemini/antigravity/`).
 * Never modifies, moves, deletes, or creates sidecar files inside `appRoot`.
 */
export async function migrateAntigravityAppSessionToCli(
  options: MigrateAntigravitySessionOptions,
): Promise<MigrateAntigravitySessionResult> {
  const sessionId = validateMigrationSessionId(options.nativeSessionId);
  const { appBrainRoot, cliBrainRoot, appRoot, cliRoot, configuredCliBrainRoot } = await resolveMatchingRoots(
    options.sourcePath,
    options.appBrainRoots,
    options.cliBrainRoots,
  );

  const srcDbPath = path.join(appRoot, 'conversations', `${sessionId}.db`);
  const cliConversationsDir = path.join(cliRoot, 'conversations');
  const dstDbPath = path.join(cliConversationsDir, `${sessionId}.db`);

  const srcBrainDir = path.join(appBrainRoot, sessionId);
  const dstBrainDir = path.join(cliBrainRoot, sessionId);
  const cliTranscriptPath = path.join(dstBrainDir, '.system_generated', 'logs', 'transcript.jsonl');
  const returnedTranscriptPath = path.join(configuredCliBrainRoot, sessionId, '.system_generated', 'logs', 'transcript.jsonl');

  const srcAnnotationPath = path.join(appRoot, 'annotations', `${sessionId}.pbtxt`);
  const cliAnnotationsDir = path.join(cliRoot, 'annotations');
  const dstAnnotationPath = path.join(cliAnnotationsDir, `${sessionId}.pbtxt`);

  // Defense-in-depth containment checks on every source and destination path.
  if (
    !isStrictSubpath(srcDbPath, appRoot)
    || !isStrictSubpath(srcBrainDir, appRoot)
    || !isStrictSubpath(srcAnnotationPath, appRoot)
    || !isStrictSubpath(dstDbPath, cliRoot)
    || !isStrictSubpath(dstBrainDir, cliRoot)
    || !isStrictSubpath(cliTranscriptPath, cliRoot)
    || !isStrictSubpath(dstAnnotationPath, cliRoot)
  ) {
    throw new Error('Invalid nativeSessionId: resolved migration path escapes allowed root');
  }

  // Reject symlinks and verify realpath containment on source and destination entries.
  const dstDbExists = await assertNotSymlinkAndContained(dstDbPath, cliRoot, 'file');
  const dstBrainExists = await assertNotSymlinkAndContained(dstBrainDir, cliRoot, 'dir');
  const cliTranscriptExists = dstBrainExists
    ? await assertNotSymlinkAndContained(cliTranscriptPath, cliRoot, 'file')
    : false;
  const dstAnnotationExists = await assertNotSymlinkAndContained(dstAnnotationPath, cliRoot, 'file');

  // Idempotent fast path when both DB and brain transcript already exist in CLI root.
  if (dstDbExists && cliTranscriptExists) {
    await ensureSummaryRow(appRoot, cliRoot, sessionId);
    return {
      migrated: true,
      sourcePath: returnedTranscriptPath,
      note: ANTIGRAVITY_MIGRATION_NOTE,
    };
  }

  // Pre-validate all source entries (no symlinks, strict realpath containment) before writing anything.
  const srcDbExists = !dstDbExists
    ? await assertNotSymlinkAndContained(srcDbPath, appRoot, 'file')
    : false;
  if (!dstDbExists) {
    if (!srcDbExists) {
      throw new Error(`Antigravity Desktop App conversation database not found for session "${sessionId}"`);
    }
    await assertNotSymlinkAndContained(`${srcDbPath}-wal`, appRoot, 'file');
    await assertNotSymlinkAndContained(`${srcDbPath}-shm`, appRoot, 'file');
  }
  const srcBrainExists = !cliTranscriptExists
    ? await assertNotSymlinkAndContained(srcBrainDir, appRoot, 'dir')
    : false;
  if (!cliTranscriptExists && !srcBrainExists) {
    throw new Error(`Antigravity Desktop App brain directory not found for session "${sessionId}"`);
  }
  const srcAnnotationExists = !dstAnnotationExists
    ? await assertNotSymlinkAndContained(srcAnnotationPath, appRoot, 'file')
    : false;

  const nonce = randomBytes(6).toString('hex');

  // 1. Copy conversations/<id>.db atomically with mode 0600 (WAL-safe, read-only on App root).
  if (!dstDbExists) {
    await mkdir(cliConversationsDir, { recursive: true, mode: 0o700 });
    const tmpDbPath = path.join(cliConversationsDir, `.${sessionId}.${nonce}.db.tmp`);
    try {
      await snapshotSqliteDbReadOnly(srcDbPath, tmpDbPath);
      await chmod(tmpDbPath, 0o600);
      await rename(tmpDbPath, dstDbPath);
    } catch (error) {
      await rm(tmpDbPath, { force: true }).catch(() => undefined);
      throw error;
    }
  }

  // 2. Recursively copy brain/<id>/ via temp dir + atomic rename (never follow symlinks).
  if (!cliTranscriptExists) {
    await mkdir(cliBrainRoot, { recursive: true, mode: 0o700 });
    const tmpBrainDir = path.join(cliBrainRoot, `.${sessionId}.${nonce}.tmp`);
    try {
      await cp(srcBrainDir, tmpBrainDir, {
        recursive: true,
        preserveTimestamps: true,
        dereference: false,
        force: true,
      });
      if (dstBrainExists) {
        await rm(dstBrainDir, { recursive: true, force: true });
      }
      await rename(tmpBrainDir, dstBrainDir);
    } catch (error) {
      await rm(tmpBrainDir, { recursive: true, force: true }).catch(() => undefined);
      throw error;
    }
  }

  // 3. Copy annotations/<id>.pbtxt if present and not yet copied.
  if (!dstAnnotationExists && srcAnnotationExists) {
    await mkdir(cliAnnotationsDir, { recursive: true, mode: 0o700 });
    const tmpAnnotationPath = path.join(cliAnnotationsDir, `.${sessionId}.${nonce}.pbtxt.tmp`);
    try {
      await copyFile(srcAnnotationPath, tmpAnnotationPath);
      await chmod(tmpAnnotationPath, 0o600);
      await rename(tmpAnnotationPath, dstAnnotationPath);
    } catch (error) {
      await rm(tmpAnnotationPath, { force: true }).catch(() => undefined);
      throw error;
    }
  }

  // 4. Best-effort insert (non-clobbering) of conversation_summaries.db row with app_data_dir = 'antigravity-cli'.
  await ensureSummaryRow(appRoot, cliRoot, sessionId);

  return {
    migrated: true,
    sourcePath: returnedTranscriptPath,
    note: ANTIGRAVITY_MIGRATION_NOTE,
  };
}
