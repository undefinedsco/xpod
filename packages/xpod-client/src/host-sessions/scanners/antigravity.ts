import { open, readdir, stat } from 'node:fs/promises';
import * as path from 'node:path';
import { defaultAntigravityAppBrainRoots, defaultAntigravityCliBrainRoots } from '../continue.js';
import {
  asNonEmptyString,
  finalizeSession,
  matchesCwdFilter,
  normalizeIsoTimestamp,
  parseJsonLines,
  readBoundedJsonl,
  resolveDiscoveryCap,
  resolveHomeDir,
  resolveMaxFileBytes,
  resolveScanLimit,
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
    const brainDirs = [
      ...defaultAntigravityCliBrainRoots(homeDir),
      ...defaultAntigravityAppBrainRoots(homeDir),
    ];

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

    candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
    const discoveryCap = resolveDiscoveryCap(options);
    const maxCandidates = Math.max(discoveryCap, Math.min(discoveryCap * 10, MAX_CANDIDATES_SAFETY_CAP));
    const capped = candidates.slice(0, maxCandidates);
    const limit = resolveScanLimit(options);
    const maxBytes = resolveMaxFileBytes(options);
    const results: HostHarnessSessionSummary[] = [];

    for (const candidate of capped) {
      if (results.length >= limit) break;
      if (await isLikelySubagentTranscript(candidate.path, candidate.size)) continue;
      const summary = await this.parseFile(candidate.sessionId, candidate.path, candidate.mtimeMs, maxBytes, options);
      if (!summary) continue;
      if (!matchesCwdFilter(summary.cwd, options.cwd)) continue;
      results.push(summary);
    }

    return results;
  }

  private async parseFile(
    sessionId: string,
    filePath: string,
    fileMtimeMs: number,
    maxBytes: number,
    options: HostHarnessScanOptions,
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

    return finalizeSession({
      harnessId: this.id,
      harnessName: this.displayName,
      nativeSessionId: sessionId,
      model,
      sourcePath: filePath,
      resumable: this.resumable,
      executorId: this.executorId,
      createdAt,
      updatedAt,
      messages,
      fileMtimeMs,
    }, options);
  }
}
