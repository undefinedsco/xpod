import * as path from 'node:path';
import {
  asNonEmptyString,
  extractTextFromContent,
  finalizeSession,
  isRecord,
  listFilesByMtime,
  matchesCwdFilter,
  normalizeIsoTimestamp,
  parseJsonLines,
  readBoundedJsonl,
  resolveDiscoveryCap,
  resolveHomeDir,
  resolveMaxFileBytes,
  resolveScanLimit,
} from '../fs-utils.js';
import type {
  HostHarnessScanOptions,
  HostHarnessSessionMessage,
  HostHarnessSessionScanner,
  HostHarnessSessionSummary,
} from '../types.js';

export class PiSessionScanner implements HostHarnessSessionScanner {
  readonly id = 'pi';
  readonly displayName = 'Pi';
  readonly resumable = true;
  readonly executorId = 'pi';

  async scan(options: HostHarnessScanOptions): Promise<HostHarnessSessionSummary[]> {
    const sessionsDir = path.join(resolveHomeDir(options), '.pi', 'agent', 'sessions');
    const files = await listFilesByMtime(
      sessionsDir,
      (_filePath, fileName) => fileName.endsWith('.jsonl'),
      { maxDepth: 6, maxResults: resolveDiscoveryCap(options) },
    );
    if (files.length === 0) return [];

    const limit = resolveScanLimit(options);
    const maxBytes = resolveMaxFileBytes(options);
    const results: HostHarnessSessionSummary[] = [];

    for (const file of files) {
      if (results.length >= limit) break;
      const summary = await this.parseFile(file.path, file.mtimeMs, maxBytes, options);
      if (!summary) continue;
      if (!matchesCwdFilter(summary.cwd, options.cwd)) continue;
      results.push(summary);
    }

    return results;
  }

  private async parseFile(
    filePath: string,
    fileMtimeMs: number,
    maxBytes: number,
    options: HostHarnessScanOptions,
  ): Promise<HostHarnessSessionSummary | null> {
    const { headText, tailText } = await readBoundedJsonl(filePath, maxBytes);
    const records = [...parseJsonLines(headText), ...parseJsonLines(tailText)];
    if (records.length === 0) return null;

    const fallbackId = path.basename(filePath, '.jsonl');
    const fallbackIso = new Date(fileMtimeMs).toISOString();
    let nativeSessionId = fallbackId;
    let cwd: string | undefined;
    let gitBranch: string | undefined;
    let model: string | undefined;
    let title: string | undefined;
    let createdAt: string | undefined;
    let updatedAt: string | undefined;
    const messages: HostHarnessSessionMessage[] = [];
    const seenKeys = new Set<string>();

    for (let i = 0; i < records.length; i += 1) {
      const record = records[i]!;
      const recordType = asNonEmptyString(record.type);
      const recordTs = asNonEmptyString(record.timestamp);
      const normalizedTs = recordTs ? normalizeIsoTimestamp(recordTs, fallbackIso) : undefined;
      if (normalizedTs) {
        if (!createdAt) createdAt = normalizedTs;
        updatedAt = normalizedTs;
      }

      if (recordType === 'session') {
        const sid = asNonEmptyString(record.id) ?? asNonEmptyString(record.sessionId);
        if (sid) nativeSessionId = sid;
        const headerCwd = asNonEmptyString(record.cwd);
        if (headerCwd) cwd = headerCwd;
        const headerBranch = asNonEmptyString(record.gitBranch);
        if (headerBranch) gitBranch = headerBranch;
        const headerModel = asNonEmptyString(record.model);
        if (headerModel) model = headerModel;
        const headerTitle = asNonEmptyString(record.title) ?? asNonEmptyString(record.name);
        if (headerTitle) title = headerTitle;
        continue;
      }

      if (recordType === 'model_change') {
        const nextModel = asNonEmptyString(record.modelId) ?? asNonEmptyString(record.model);
        if (nextModel) model = nextModel;
        continue;
      }

      if (recordType === 'session_info') {
        const infoName = asNonEmptyString(record.name) ?? asNonEmptyString(record.title);
        if (infoName) title = infoName;
        continue;
      }

      const candidate = recordType === 'message' && isRecord(record.message)
        ? record.message
        : record;
      const role = asNonEmptyString(candidate.role);
      if (role !== 'user' && role !== 'assistant') continue;

      const candidateModel = asNonEmptyString(candidate.model);
      if (candidateModel) model = candidateModel;

      const content = extractTextFromContent(candidate.content, new Set(['text']));
      if (!content) continue;

      const key = asNonEmptyString(record.id) ?? asNonEmptyString(candidate.id) ?? `${role}:${i}`;
      if (seenKeys.has(key)) continue;
      seenKeys.add(key);

      messages.push({
        key,
        role,
        content,
        createdAt: normalizedTs ?? fallbackIso,
        senderName: role === 'user' ? 'User' : this.displayName,
      });
    }

    if (!messages.some((message) => message.role === 'user')) return null;

    return finalizeSession({
      harnessId: this.id,
      harnessName: this.displayName,
      nativeSessionId,
      title,
      cwd,
      gitBranch,
      model,
      sourcePath: filePath,
      resumable: this.resumable,
      canTakeover: true,
      canFork: true,
      executorId: this.executorId,
      createdAt,
      updatedAt,
      messages,
      fileMtimeMs,
    }, options);
  }
}
