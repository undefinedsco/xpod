import * as path from 'node:path';
import {
  asNonEmptyString,
  extractTextFromContent,
  finalizeSession,
  isRecord,
  listFilesByMtime,
  matchesCwdFilter,
  normalizeIsoTimestamp,
  readJsonFileSafe,
  resolveDiscoveryCap,
  resolveHomeDir,
  resolveMaxMessages,
  resolveScanLimit,
} from '../fs-utils.js';
import type {
  HostHarnessScanOptions,
  HostHarnessSessionMessage,
  HostHarnessSessionScanner,
  HostHarnessSessionSummary,
} from '../types.js';

export class OpenCodeSessionScanner implements HostHarnessSessionScanner {
  readonly id = 'opencode';
  readonly displayName = 'OpenCode';
  readonly resumable = false;

  async scan(options: HostHarnessScanOptions): Promise<HostHarnessSessionSummary[]> {
    const storageRoot = path.join(resolveHomeDir(options), '.local', 'share', 'opencode', 'storage');
    const sessionRoot = path.join(storageRoot, 'session');
    const files = await listFilesByMtime(
      sessionRoot,
      (_filePath, fileName) => fileName.endsWith('.json'),
      { maxDepth: 2, maxResults: resolveDiscoveryCap(options) },
    );
    if (files.length === 0) return [];

    const limit = resolveScanLimit(options);
    const results: HostHarnessSessionSummary[] = [];

    for (const file of files) {
      if (results.length >= limit) break;
      const summary = await this.parseSessionFile(storageRoot, file.path, file.mtimeMs, options);
      if (!summary) continue;
      if (!matchesCwdFilter(summary.cwd, options.cwd)) continue;
      results.push(summary);
    }

    return results;
  }

  private async parseSessionFile(
    storageRoot: string,
    filePath: string,
    fileMtimeMs: number,
    options: HostHarnessScanOptions,
  ): Promise<HostHarnessSessionSummary | null> {
    const data = await readJsonFileSafe(filePath);
    if (!data) return null;

    const nativeSessionId = asNonEmptyString(data.id)
      ?? asNonEmptyString(data.sessionID)
      ?? path.basename(filePath, '.json');
    const cwd = asNonEmptyString(data.directory) ?? asNonEmptyString(data.cwd);
    const title = asNonEmptyString(data.title);
    const fallbackIso = new Date(fileMtimeMs).toISOString();
    const timeObj = isRecord(data.time) ? data.time : undefined;
    const createdAt = normalizeIsoTimestamp(timeObj?.created ?? data.createdAt, fallbackIso);
    const updatedAt = normalizeIsoTimestamp(timeObj?.updated ?? data.updatedAt, createdAt);
    const model = asNonEmptyString(data.model)
      ?? (isRecord(data.model) ? asNonEmptyString(data.model.id) : undefined);

    const { messages, truncated } = await this.loadMessages(storageRoot, nativeSessionId, fallbackIso, resolveMaxMessages(options));
    if (messages.length === 0 && !truncated) return null;
    if (!truncated && !messages.some((message) => message.role === 'user')) return null;

    return finalizeSession({
      harnessId: this.id,
      harnessName: this.displayName,
      nativeSessionId,
      title,
      cwd,
      model,
      sourcePath: filePath,
      resumable: this.resumable,
      canTakeover: false,
      canFork: true,
      createdAt,
      updatedAt,
      messages,
      fileMtimeMs,
    }, options);
  }

  private async loadMessages(
    storageRoot: string,
    sessionId: string,
    fallbackIso: string,
    maxMessages: number,
  ): Promise<{ messages: HostHarnessSessionMessage[]; truncated: boolean }> {
    const messageDir = path.join(storageRoot, 'message', sessionId);
    const messageCap = Math.max(maxMessages, 40);
    const discovered = await listFilesByMtime(
      messageDir,
      (_filePath, fileName) => fileName.endsWith('.json'),
      { maxDepth: 1, maxResults: messageCap + 1 },
    );
    if (discovered.length === 0) return { messages: [], truncated: false };
    const truncated = discovered.length > messageCap;
    const files = truncated ? discovered.slice(0, messageCap) : discovered;

    // listFilesByMtime returns newest first; sort ascending for chronological order.
    const ordered = [...files].reverse();
    const messages: HostHarnessSessionMessage[] = [];

    for (const file of ordered) {
      const record = await readJsonFileSafe(file.path);
      if (!record) continue;
      const rawRole = asNonEmptyString(record.role);
      if (rawRole !== 'user' && rawRole !== 'assistant' && rawRole !== 'system') continue;

      const content = extractTextFromContent(record.content)
        || extractTextFromContent(record.parts)
        || asNonEmptyString(record.text)
        || '';
      if (!content) continue;

      const timeObj = isRecord(record.time) ? record.time : undefined;
      const createdAt = normalizeIsoTimestamp(timeObj?.created ?? record.createdAt, fallbackIso);
      const key = asNonEmptyString(record.id) ?? path.basename(file.path, '.json');
      messages.push({
        key,
        role: rawRole,
        content,
        createdAt,
        senderName: rawRole === 'user' ? 'User' : this.displayName,
      });
    }

    return { messages, truncated };
  }
}
