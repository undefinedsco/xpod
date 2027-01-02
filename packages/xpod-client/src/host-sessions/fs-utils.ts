import { open, readdir, readFile, stat } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { sanitizeSingleLine, sanitizeText } from './redaction.js';
import { sanitizeMessageActivities, summarizeActivitiesForPreview } from './scanners/activity-utils.js';
import {
  ACTIVE_SESSION_WINDOW_MS,
  DEFAULT_MAX_FILE_BYTES,
  DEFAULT_MAX_MESSAGES,
  DEFAULT_MAX_MESSAGE_CHARS,
  DEFAULT_PER_HARNESS_SCAN_LIMIT,
  DEFAULT_SCAN_LIMIT,
  type HostHarnessScanOptions,
  type HostHarnessSessionMessage,
  type HostHarnessSessionStatus,
  type HostHarnessSessionSummary,
} from './types.js';

export interface DiscoveredFile {
  path: string;
  mtimeMs: number;
  size: number;
}

const HEAD_SAMPLE_BYTES = 64 * 1024;
const DEFAULT_MAX_WALK_DEPTH = 6;
const DEFAULT_DISCOVERY_MULTIPLIER = 4;
const MIN_DISCOVERY_CANDIDATES = 40;
export const MAX_TARGET_DISCOVERY_CANDIDATES = 10_000;

export function resolveHomeDir(options: HostHarnessScanOptions): string {
  return options.homeDir?.trim() || os.homedir();
}

export function resolveScanLimit(options: HostHarnessScanOptions): number {
  const value = options.limit;
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return Math.min(Math.floor(value), 200);
  }
  return DEFAULT_SCAN_LIMIT;
}

export function resolvePerHarnessScanLimit(options: HostHarnessScanOptions): number {
  const value = options.perHarnessLimit;
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return Math.min(Math.floor(value), 200);
  }
  return DEFAULT_PER_HARNESS_SCAN_LIMIT;
}

export function resolveMaxMessages(options: HostHarnessScanOptions): number {
  const value = options.maxMessages;
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return Math.min(Math.floor(value), 200);
  }
  return DEFAULT_MAX_MESSAGES;
}

export function resolveMaxMessageChars(options: HostHarnessScanOptions): number {
  const value = options.maxMessageChars;
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return Math.min(Math.floor(value), 16_000);
  }
  return DEFAULT_MAX_MESSAGE_CHARS;
}

export function resolveMaxFileBytes(options: HostHarnessScanOptions): number {
  const value = options.maxFileBytes;
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return Math.floor(value);
  }
  return DEFAULT_MAX_FILE_BYTES;
}

export function resolveDiscoveryCap(options: HostHarnessScanOptions): number {
  if (options.nativeSessionId?.trim()) {
    return MAX_TARGET_DISCOVERY_CANDIDATES;
  }
  // Read extra candidates when filtering by cwd or skipping empty/meta-only logs.
  const limit = resolveScanLimit(options);
  const multiplier = options.cwd ? 10 : DEFAULT_DISCOVERY_MULTIPLIER;
  return Math.max(MIN_DISCOVERY_CANDIDATES, limit * multiplier);
}

export interface ScanSessionCandidatesHandlers<TCandidate> {
  matchesHint?: (candidate: TCandidate, targetSessionId: string) => boolean;
  parse: (candidate: TCandidate) => Promise<HostHarnessSessionSummary | null>;
}

/**
 * Shared candidate scanning engine for all host-session scanners.
 * When `options.nativeSessionId` is provided, hint-matched candidates are tried
 * first and scanning continues until an exact match is found (never truncated
 * by `options.limit`). Otherwise, candidates are parsed in order up to
 * `resolveScanLimit(options)`.
 */
export async function scanSessionCandidates<TCandidate>(
  candidates: readonly TCandidate[],
  options: HostHarnessScanOptions,
  handlers: ScanSessionCandidatesHandlers<TCandidate>,
): Promise<HostHarnessSessionSummary[]> {
  const targetSessionId = options.nativeSessionId?.trim() || undefined;
  if (targetSessionId) {
    const prioritized: TCandidate[] = [];
    const fallback: TCandidate[] = [];
    if (handlers.matchesHint) {
      for (const candidate of candidates) {
        if (handlers.matchesHint(candidate, targetSessionId)) {
          prioritized.push(candidate);
        } else {
          fallback.push(candidate);
        }
      }
    } else {
      fallback.push(...candidates);
    }

    for (const candidate of [...prioritized, ...fallback]) {
      const summary = await handlers.parse(candidate);
      if (!summary || summary.nativeSessionId !== targetSessionId) continue;
      if (!matchesCwdFilter(summary.cwd, options.cwd)) continue;
      return [summary];
    }
    return [];
  }

  const limit = resolveScanLimit(options);
  const results: HostHarnessSessionSummary[] = [];
  for (const candidate of candidates) {
    if (results.length >= limit) break;
    const summary = await handlers.parse(candidate);
    if (!summary) continue;
    if (!matchesCwdFilter(summary.cwd, options.cwd)) continue;
    results.push(summary);
  }
  return results;
}

/**
 * Recursively discovers matching files sorted descending by mtimeMs.
 * Missing directories and unreadable entries are skipped silently.
 */
export async function listFilesByMtime(
  rootDir: string,
  matches: (filePath: string, fileName: string) => boolean,
  options: { maxDepth?: number; maxResults?: number } = {},
): Promise<DiscoveredFile[]> {
  const maxDepth = options.maxDepth ?? DEFAULT_MAX_WALK_DEPTH;
  const results: DiscoveredFile[] = [];

  async function walk(dir: string, depth: number): Promise<void> {
    if (depth > maxDepth) return;
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(fullPath, depth + 1);
      } else if (entry.isFile() && matches(fullPath, entry.name)) {
        try {
          const info = await stat(fullPath);
          results.push({ path: fullPath, mtimeMs: info.mtimeMs, size: info.size });
        } catch {
          // File disappeared or is unreadable; ignore.
        }
      }
    }
  }

  await walk(rootDir, 0);
  results.sort((a, b) => b.mtimeMs - a.mtimeMs);
  if (typeof options.maxResults === 'number' && options.maxResults > 0) {
    return results.slice(0, options.maxResults);
  }
  return results;
}

/**
 * Reads bounded UTF-8 head and tail chunks from a JSONL file so huge logs
 * never exhaust memory while still preserving initial session metadata.
 */
export async function readBoundedJsonl(
  filePath: string,
  maxBytes = DEFAULT_MAX_FILE_BYTES,
): Promise<{ headText: string; tailText: string; truncated: boolean }> {
  let fileSize = 0;
  try {
    const info = await stat(filePath);
    fileSize = info.size;
  } catch {
    return { headText: '', tailText: '', truncated: false };
  }
  if (fileSize === 0) {
    return { headText: '', tailText: '', truncated: false };
  }
  if (fileSize <= maxBytes) {
    try {
      const text = await readFile(filePath, 'utf8');
      return { headText: '', tailText: text, truncated: false };
    } catch {
      return { headText: '', tailText: '', truncated: false };
    }
  }

  const headLen = Math.min(HEAD_SAMPLE_BYTES, Math.floor(maxBytes / 4));
  const tailLen = Math.max(1024, maxBytes - headLen);
  const handle = await open(filePath, 'r');
  try {
    const headBuf = Buffer.allocUnsafe(headLen);
    const headRead = await handle.read(headBuf, 0, headLen, 0);
    const rawHead = headBuf.subarray(0, headRead.bytesRead).toString('utf8');
    const lastHeadNl = rawHead.lastIndexOf('\n');
    const headText = lastHeadNl >= 0 ? rawHead.slice(0, lastHeadNl) : rawHead;

    const tailOffset = Math.max(0, fileSize - tailLen);
    const tailBuf = Buffer.allocUnsafe(tailLen);
    const tailRead = await handle.read(tailBuf, 0, tailLen, tailOffset);
    let tailText = tailBuf.subarray(0, tailRead.bytesRead).toString('utf8');
    if (tailOffset > 0) {
      const firstNl = tailText.indexOf('\n');
      tailText = firstNl >= 0 ? tailText.slice(firstNl + 1) : '';
    }
    return { headText, tailText, truncated: true };
  } finally {
    await handle.close();
  }
}

export async function readJsonFileSafe<T = Record<string, unknown>>(filePath: string, maxBytes = 512 * 1024): Promise<T | null> {
  try {
    const info = await stat(filePath);
    if (!info.isFile() || info.size === 0 || info.size > maxBytes) return null;
    const raw = await readFile(filePath, 'utf8');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed as T : null;
  } catch {
    return null;
  }
}

export function parseJsonLines(text: string): Record<string, unknown>[] {
  if (!text) return [];
  const records: Record<string, unknown>[] = [];
  const lines = text.split(/\r?\n/u);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        records.push(parsed as Record<string, unknown>);
      }
    } catch {
      // Skip malformed JSONL lines gracefully.
    }
  }
  return records;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

export function asNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export function normalizeIsoTimestamp(value: unknown, fallbackIso: string): string {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed) {
      const parsed = Date.parse(trimmed);
      if (!Number.isNaN(parsed)) {
        return new Date(parsed).toISOString();
      }
    }
  } else if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    // Distinguish Unix seconds from milliseconds.
    const ms = value < 1e12 ? value * 1000 : value;
    const date = new Date(ms);
    if (!Number.isNaN(date.getTime())) {
      return date.toISOString();
    }
  }
  return fallbackIso;
}

export function matchesCwdFilter(sessionCwd: string | undefined, filterCwd: string | undefined): boolean {
  if (!filterCwd?.trim()) return true;
  if (!sessionCwd?.trim()) return false;
  const target = path.resolve(filterCwd.trim());
  const actual = path.resolve(sessionCwd.trim());
  if (actual === target) return true;
  const prefix = target.endsWith(path.sep) ? target : `${target}${path.sep}`;
  return actual.startsWith(prefix);
}

export function extractTextFromContent(
  content: unknown,
  allowedBlockTypes: ReadonlySet<string> = new Set(['text', 'input_text', 'output_text']),
): string {
  if (typeof content === 'string') return content.trim();
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const block of content) {
    if (typeof block === 'string') {
      const trimmed = block.trim();
      if (trimmed) parts.push(trimmed);
      continue;
    }
    if (!isRecord(block)) continue;
    const blockType = typeof block.type === 'string' ? block.type : undefined;
    if (blockType && !allowedBlockTypes.has(blockType)) continue;
    const text = typeof block.text === 'string' ? block.text.trim() : '';
    if (text) parts.push(text);
  }
  return parts.join('\n\n').trim();
}

export function deriveSessionStatus(updatedAtIso: string, nowMs = Date.now()): HostHarnessSessionStatus {
  const updatedMs = Date.parse(updatedAtIso);
  if (!Number.isNaN(updatedMs) && nowMs - updatedMs <= ACTIVE_SESSION_WINDOW_MS) {
    return 'active';
  }
  return 'completed';
}

const BOILERPLATE_TITLE_RE = /^(?:This session is being continued from a previous conversation\b|Continuing from synced Pod session context\b)/iu;

export function deriveSessionTitle(
  messages: readonly HostHarnessSessionMessage[],
  cwd: string | undefined,
  harnessName: string,
  nativeSessionId: string,
): string {
  const firstUser = messages.find((message) => {
    if (message.role !== 'user') return false;
    const trimmed = message.content.trim();
    return trimmed.length > 0 && !BOILERPLATE_TITLE_RE.test(trimmed);
  });
  if (firstUser) {
    const firstLine = firstUser.content.split(/\r?\n/u).find((line) => line.trim().length > 0) ?? firstUser.content;
    return sanitizeSingleLine(firstLine, 100);
  }
  if (cwd?.trim()) {
    return sanitizeSingleLine(`${harnessName}: ${path.basename(cwd.trim())}`, 100);
  }
  return sanitizeSingleLine(`${harnessName}: ${nativeSessionId.slice(0, 12)}`, 100);
}

export interface FinalizeSessionInput {
  harnessId: string;
  harnessName: string;
  nativeSessionId: string;
  title?: string;
  cwd?: string;
  gitBranch?: string;
  model?: string;
  sourcePath: string;
  createdAt?: string;
  updatedAt?: string;
  status?: HostHarnessSessionStatus;
  resumable?: boolean;
  canTakeover?: boolean;
  canFork?: boolean;
  canMigrate?: boolean;
  executorId?: string;
  messages: HostHarnessSessionMessage[];
  fileMtimeMs: number;
}

export function finalizeSession(
  input: FinalizeSessionInput,
  options: HostHarnessScanOptions,
): HostHarnessSessionSummary {
  const mtimeIso = new Date(input.fileMtimeMs).toISOString();
  const maxChars = resolveMaxMessageChars(options);
  const maxMessages = resolveMaxMessages(options);
  const cleanedMessages = input.messages
    .map((message) => {
      const { activities: rawActivities, ...rest } = message;
      const activities = sanitizeMessageActivities(rawActivities);
      return {
        ...rest,
        content: sanitizeText(rest.content, maxChars).trim(),
        ...(activities ? { activities } : {}),
      };
    })
    .filter((message) => message.content.length > 0 || (message.activities !== undefined && message.activities.length > 0));

  const createdAt = input.createdAt ?? cleanedMessages[0]?.createdAt ?? mtimeIso;
  const updatedAt = input.updatedAt ?? cleanedMessages[cleanedMessages.length - 1]?.createdAt ?? mtimeIso;
  const title = input.title?.trim()
    ? sanitizeSingleLine(input.title, 160)
    : deriveSessionTitle(cleanedMessages, input.cwd, input.harnessName, input.nativeSessionId);
  let lastTextMessage: HostHarnessSessionMessage | undefined;
  let lastActivityMessage: HostHarnessSessionMessage | undefined;
  for (let i = cleanedMessages.length - 1; i >= 0; i -= 1) {
    const candidate = cleanedMessages[i]!;
    if (!lastTextMessage && candidate.content.length > 0) {
      lastTextMessage = candidate;
    }
    if (!lastActivityMessage && candidate.activities && candidate.activities.length > 0) {
      lastActivityMessage = candidate;
    }
    if (lastTextMessage && lastActivityMessage) break;
  }
  const lastMessagePreview = lastTextMessage
    ? sanitizeSingleLine(lastTextMessage.content, 240)
    : summarizeActivitiesForPreview(lastActivityMessage?.activities, 240);

  const summary: HostHarnessSessionSummary = {
    harnessId: input.harnessId,
    harnessName: input.harnessName,
    nativeSessionId: input.nativeSessionId,
    title,
    ...(input.cwd ? { cwd: input.cwd } : {}),
    ...(input.gitBranch ? { gitBranch: input.gitBranch } : {}),
    ...(input.model ? { model: input.model } : {}),
    sourcePath: input.sourcePath,
    status: input.status ?? deriveSessionStatus(updatedAt),
    resumable: input.resumable === true,
    ...(input.canTakeover !== undefined ? { canTakeover: input.canTakeover } : {}),
    ...(input.canFork !== undefined ? { canFork: input.canFork } : {}),
    ...(input.canMigrate !== undefined ? { canMigrate: input.canMigrate } : {}),
    ...(input.executorId ? { executorId: input.executorId } : {}),
    createdAt,
    updatedAt,
    messageCount: cleanedMessages.length,
    ...(lastMessagePreview ? { lastMessagePreview } : {}),
  };

  if (options.withMessages) {
    summary.messages = cleanedMessages.slice(-maxMessages);
  }
  return summary;
}
