import { open, readdir, stat } from 'node:fs/promises';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { defaultAntigravityAppBrainRoots, defaultAntigravityCliBrainRoots, isPathInsideRoots } from '../continue.js';
import {
  asNonEmptyString,
  finalizeSession,
  normalizeIsoTimestamp,
  parseJsonLines,
  readBoundedJsonl,
  resolveDiscoveryCap,
  resolveHomeDir,
  resolveMaxFileBytes,
  scanSessionCandidates,
  type DiscoveredFile,
} from '../fs-utils.js';
import type {
  HostHarnessScanOptions,
  HostHarnessSessionMessage,
  HostHarnessSessionScanner,
  HostHarnessSessionSummary,
} from '../types.js';

const USER_REQUEST_RE = /<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/u;
const SKIPPED_TYPES = new Set(['SYSTEM_MESSAGE', 'CHECKPOINT', 'ERROR_MESSAGE', 'GENERIC']);
const HEAD_PRECHECK_BYTES = 64 * 1024;
const MAX_CANDIDATES_SAFETY_CAP = 1_000;
const ANTIGRAVITY_SUMMARIES_QUERY = "SELECT conversation_id, title FROM conversation_summaries WHERE title IS NOT NULL AND trim(title) != ''";
const BUN_SQLITE_SPECIFIER = 'bun:sqlite';
const NODE_SQLITE_SPECIFIER = 'node:sqlite';

interface SqliteLikeStatement {
  all(): unknown[];
}

interface SqliteLikeDatabase {
  prepare?(sql: string): SqliteLikeStatement;
  query?(sql: string): SqliteLikeStatement;
  close(): void;
}

type SqliteDatabaseCtor = new (
  filename: string,
  options?: Record<string, unknown>,
) => SqliteLikeDatabase;

function isBunRuntime(): boolean {
  return typeof (globalThis as { Bun?: unknown }).Bun !== 'undefined';
}

async function hasNonEmptyWal(dbPath: string): Promise<boolean> {
  try {
    const info = await stat(`${dbPath}-wal`);
    return info.isFile() && info.size > 0;
  } catch {
    return false;
  }
}

async function openReadOnlySqlite(dbPath: string): Promise<SqliteLikeDatabase | null> {
  if (isBunRuntime()) {
    try {
      const mod = await import(/* @vite-ignore */ BUN_SQLITE_SPECIFIER) as { Database?: SqliteDatabaseCtor };
      if (typeof mod.Database === 'function') {
        try {
          return new mod.Database(dbPath, { readonly: true });
        } catch {
          // WAL-mode DBs without an existing -shm sidecar can fail with SQLITE_CANTOPEN in read-only mode.
          if (await hasNonEmptyWal(dbPath)) {
            return null;
          }
          const immutableUrl = pathToFileURL(dbPath);
          immutableUrl.searchParams.set('immutable', '1');
          return new mod.Database(immutableUrl.toString(), { readonly: true });
        }
      }
    } catch {
      // Fall through to node:sqlite when bun:sqlite is unavailable or open fails.
    }
  }

  try {
    const mod = await import(/* @vite-ignore */ NODE_SQLITE_SPECIFIER) as { DatabaseSync?: SqliteDatabaseCtor };
    if (typeof mod.DatabaseSync === 'function') {
      return new mod.DatabaseSync(dbPath, { readOnly: true });
    }
  } catch {
    // Fail open when node:sqlite is unavailable or the DB cannot be opened.
  }
  return null;
}

async function loadAntigravityTitlesFromDb(dbPath: string, titleById: Map<string, string>): Promise<void> {
  try {
    const info = await stat(dbPath);
    if (!info.isFile() || info.size <= 0) return;
  } catch {
    return;
  }

  const db = await openReadOnlySqlite(dbPath);
  if (!db) return;
  try {
    const stmt = typeof db.prepare === 'function'
      ? db.prepare(ANTIGRAVITY_SUMMARIES_QUERY)
      : db.query?.(ANTIGRAVITY_SUMMARIES_QUERY);
    if (!stmt) return;
    const rows = stmt.all();
    for (const row of rows) {
      if (!row || typeof row !== 'object') continue;
      const typed = row as { conversation_id?: unknown; title?: unknown };
      const id = asNonEmptyString(typed.conversation_id);
      const title = asNonEmptyString(typed.title);
      if (id && title) {
        titleById.set(id, title);
      }
    }
  } catch {
    // Fail open on missing table, locked, or corrupt SQLite databases.
  } finally {
    try {
      db.close();
    } catch {
      // Ignore close errors on fail-open read-only handles.
    }
  }
}

async function loadAntigravityTitleIndex(homeDir: string): Promise<Map<string, string>> {
  const titleById = new Map<string, string>();
  // Load app DB first, then CLI DB so CLI wins on shared IDs (matching brain-dir precedence).
  const dbPaths = [
    path.join(homeDir, '.gemini', 'antigravity', 'conversation_summaries.db'),
    path.join(homeDir, '.gemini', 'antigravity-cli', 'conversation_summaries.db'),
  ];
  for (const dbPath of dbPaths) {
    await loadAntigravityTitlesFromDb(dbPath, titleById);
  }
  return titleById;
}

function isUserTranscriptRecord(record: Record<string, unknown>): boolean {
  return record.type === 'USER_INPUT' || record.source === 'USER_EXPLICIT';
}

async function isLikelySubagentTranscript(filePath: string, fileSize: number): Promise<boolean> {
  if (fileSize <= 0) return true;
  const maxRead = HEAD_PRECHECK_BYTES + 1;
  const buf = Buffer.allocUnsafe(maxRead);
  let handle;
  try {
    handle = await open(filePath, 'r');
    let totalRead = 0;
    while (totalRead < maxRead) {
      const { bytesRead } = await handle.read(buf, totalRead, maxRead - totalRead, totalRead);
      if (bytesRead <= 0) break;
      totalRead += bytesRead;
    }
    if (totalRead <= 0) return true;
    // Fail open if the file extends past the precheck window (including if it grew after stat()).
    if (totalRead > HEAD_PRECHECK_BYTES) return false;
    const text = buf.subarray(0, totalRead).toString('utf8');
    // Fail open if the last line lacks a trailing newline (may be mid-write); parseFile will decide.
    if (!text.endsWith('\n')) return false;
    const records = parseJsonLines(text);
    if (records.length === 0) return false;
    const first = records[0]!;
    if (first.step_index !== 0 || first.source !== 'SYSTEM' || first.type !== 'SYSTEM_MESSAGE') {
      return false;
    }
    return !records.some(isUserTranscriptRecord);
  } catch {
    return false;
  } finally {
    await handle?.close();
  }
}

function extractUserRequest(raw: string): string {
  const match = raw.match(USER_REQUEST_RE);
  if (match && match[1]) {
    return match[1].trim();
  }
  if (raw.trim().startsWith('<')) return '';
  return raw.trim();
}

export class AntigravitySessionScanner implements HostHarnessSessionScanner {
  readonly id = 'antigravity';
  readonly displayName = 'Antigravity';
  readonly resumable = true;
  readonly executorId = 'agy-acp';

  async scan(options: HostHarnessScanOptions): Promise<HostHarnessSessionSummary[]> {
    const homeDir = resolveHomeDir(options);
    const cliBrainRoots = defaultAntigravityCliBrainRoots(homeDir);
    const appBrainRoots = defaultAntigravityAppBrainRoots(homeDir);
    const brainDirs = [
      ...cliBrainRoots,
      ...appBrainRoots,
    ];
    const titleById = await loadAntigravityTitleIndex(homeDir);

    const candidates: Array<DiscoveredFile & { sessionId: string }> = [];
    const seenSessionIds = new Set<string>();
    for (const brainDir of brainDirs) {
      let entries;
      try {
        entries = await readdir(brainDir, { withFileTypes: true });
      } catch {
        continue;
      }

      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        if (seenSessionIds.has(entry.name)) continue;
        const transcriptPath = path.join(brainDir, entry.name, '.system_generated', 'logs', 'transcript.jsonl');
        try {
          const info = await stat(transcriptPath);
          if (info.isFile() && info.size > 0) {
            seenSessionIds.add(entry.name);
            candidates.push({
              path: transcriptPath,
              mtimeMs: info.mtimeMs,
              size: info.size,
              sessionId: entry.name,
            });
          }
        } catch {
          // Brain dir may lack a transcript.jsonl.
        }
      }
    }

    const targetSessionId = options.nativeSessionId?.trim() || undefined;
    candidates.sort((a, b) => {
      if (targetSessionId) {
        const aMatch = a.sessionId === targetSessionId ? 1 : 0;
        const bMatch = b.sessionId === targetSessionId ? 1 : 0;
        if (aMatch !== bMatch) return bMatch - aMatch;
      }
      return b.mtimeMs - a.mtimeMs;
    });
    const discoveryCap = resolveDiscoveryCap(options);
    const maxCandidates = Math.max(discoveryCap, Math.min(discoveryCap * 10, MAX_CANDIDATES_SAFETY_CAP));
    const capped = candidates.slice(0, maxCandidates);
    const maxBytes = resolveMaxFileBytes(options);

    return scanSessionCandidates(capped, options, {
      matchesHint: (candidate, id) => candidate.sessionId === id,
      parse: async (candidate) => {
        if (await isLikelySubagentTranscript(candidate.path, candidate.size)) {
          return null;
        }
        return this.parseFile(
          candidate.sessionId,
          candidate.path,
          candidate.mtimeMs,
          maxBytes,
          options,
          titleById,
          cliBrainRoots,
          appBrainRoots,
        );
      },
    });
  }

  private async parseFile(
    sessionId: string,
    filePath: string,
    fileMtimeMs: number,
    maxBytes: number,
    options: HostHarnessScanOptions,
    titleById: ReadonlyMap<string, string>,
    cliBrainRoots: readonly string[],
    appBrainRoots: readonly string[],
  ): Promise<HostHarnessSessionSummary | null> {
    const { headText, tailText } = await readBoundedJsonl(filePath, maxBytes);
    const records = [...parseJsonLines(headText), ...parseJsonLines(tailText)];
    if (records.length === 0) return null;

    const fallbackIso = new Date(fileMtimeMs).toISOString();
    let model: string | undefined;
    let createdAt: string | undefined;
    let updatedAt: string | undefined;
    const messages: HostHarnessSessionMessage[] = [];
    const seenKeys = new Set<string>();

    for (let i = 0; i < records.length; i += 1) {
      const record = records[i]!;
      const recordType = asNonEmptyString(record.type);
      const recordTs = asNonEmptyString(record.created_at) ?? asNonEmptyString(record.timestamp);
      const normalizedTs = recordTs ? normalizeIsoTimestamp(recordTs, fallbackIso) : undefined;
      if (normalizedTs) {
        if (!createdAt) createdAt = normalizedTs;
        updatedAt = normalizedTs;
      }

      const recordModel = asNonEmptyString(record.model);
      if (recordModel) model = recordModel;

      if (recordType && SKIPPED_TYPES.has(recordType)) continue;

      const rawContent = asNonEmptyString(record.content);
      if (!rawContent) continue;

      const stepKey = typeof record.step_index === 'number'
        ? `step:${record.step_index}`
        : `idx:${i}`;

      if (isUserTranscriptRecord(record)) {
        const text = extractUserRequest(rawContent);
        if (!text || seenKeys.has(stepKey)) continue;
        seenKeys.add(stepKey);
        messages.push({
          key: stepKey,
          role: 'user',
          content: text,
          createdAt: normalizedTs ?? fallbackIso,
          senderName: 'User',
        });
        continue;
      }

      if (recordType === 'PLANNER_RESPONSE') {
        if (seenKeys.has(stepKey)) continue;
        seenKeys.add(stepKey);
        messages.push({
          key: stepKey,
          role: 'assistant',
          content: rawContent,
          createdAt: normalizedTs ?? fallbackIso,
          senderName: this.displayName,
        });
      }
    }

    if (!messages.some((message) => message.role === 'user')) return null;

    const isAppOnly = isPathInsideRoots(filePath, appBrainRoots) && !isPathInsideRoots(filePath, cliBrainRoots);

    return finalizeSession({
      harnessId: this.id,
      harnessName: this.displayName,
      nativeSessionId: sessionId,
      title: titleById.get(sessionId),
      model,
      sourcePath: filePath,
      resumable: !isAppOnly,
      canTakeover: !isAppOnly,
      canFork: true,
      canMigrate: isAppOnly,
      executorId: this.executorId,
      createdAt,
      updatedAt,
      messages,
      fileMtimeMs,
    }, options);
  }
}
