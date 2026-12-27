import { readdir, stat } from 'node:fs/promises';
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
    const capped = candidates.slice(0, resolveDiscoveryCap(options));
    const limit = resolveScanLimit(options);
    const maxBytes = resolveMaxFileBytes(options);
    const results: HostHarnessSessionSummary[] = [];

    for (const candidate of capped) {
      if (results.length >= limit) break;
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

      if (recordType === 'USER_INPUT' || record.source === 'USER_EXPLICIT') {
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

    if (messages.length === 0) return null;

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
