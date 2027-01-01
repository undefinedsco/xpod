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
  HostHarnessMessageActivity,
  HostHarnessScanOptions,
  HostHarnessSessionMessage,
  HostHarnessSessionScanner,
  HostHarnessSessionSummary,
} from '../types.js';
import {
  buildActivityLabel,
  classifyActivityKind,
  extractActivityDetail,
  isToolOutputError,
} from './activity-utils.js';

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
    const activityById = new Map<string, HostHarnessMessageActivity>();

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

      if (role === 'toolResult' || role === 'tool') {
        const toolCallId = asNonEmptyString(candidate.toolCallId) ?? asNonEmptyString(candidate.tool_use_id);
        if (toolCallId) {
          const activity = activityById.get(toolCallId);
          if (activity) {
            const explicitIsError = typeof candidate.isError === 'boolean'
              ? candidate.isError
              : (typeof candidate.is_error === 'boolean' ? candidate.is_error : undefined);
            const failed = isToolOutputError(candidate.content, explicitIsError);
            activity.status = failed ? 'failed' : 'completed';
            const detail = extractActivityDetail(candidate.content, failed, activity.kind);
            if (detail) activity.detail = detail;
          }
        }
        continue;
      }

      if (role !== 'user' && role !== 'assistant') continue;

      if (role === 'user' && Array.isArray(candidate.content)) {
        for (const block of candidate.content) {
          if (!isRecord(block) || block.type !== 'tool_result') continue;
          const toolUseId = asNonEmptyString(block.tool_use_id) ?? asNonEmptyString(block.toolCallId);
          if (!toolUseId) continue;
          const activity = activityById.get(toolUseId);
          if (!activity) continue;
          const explicitIsError = typeof block.is_error === 'boolean'
            ? block.is_error
            : (typeof block.isError === 'boolean' ? block.isError : undefined);
          const failed = isToolOutputError(block.content, explicitIsError);
          activity.status = failed ? 'failed' : 'completed';
          const detail = extractActivityDetail(block.content, failed, activity.kind);
          if (detail) activity.detail = detail;
        }
      }

      const candidateModel = asNonEmptyString(candidate.model);
      if (candidateModel) model = candidateModel;

      const key = asNonEmptyString(record.id) ?? asNonEmptyString(candidate.id) ?? `${role}:${i}`;
      if (seenKeys.has(key)) continue;

      const content = extractTextFromContent(candidate.content, new Set(['text']));
      const activities: HostHarnessMessageActivity[] = [];
      if (role === 'assistant' && Array.isArray(candidate.content)) {
        for (let bIdx = 0; bIdx < candidate.content.length; bIdx += 1) {
          const block = candidate.content[bIdx];
          if (!isRecord(block) || (block.type !== 'toolCall' && block.type !== 'tool_use')) continue;
          const toolName = asNonEmptyString(block.name) ?? 'tool';
          const explicitId = asNonEmptyString(block.id);
          const rawId = explicitId ?? `${asNonEmptyString(record.id) ?? asNonEmptyString(candidate.id) ?? i}:tool:${bIdx}`;
          const input = block.type === 'toolCall' ? (block.arguments ?? block.input) : (block.input ?? block.arguments);
          const activity: HostHarnessMessageActivity = {
            id: rawId,
            kind: classifyActivityKind(toolName),
            toolName,
            label: buildActivityLabel(toolName, input),
            status: 'running',
          };
          activities.push(activity);
          if (explicitId) {
            activityById.set(explicitId, activity);
          }
        }
      }

      if (!content && activities.length === 0) continue;
      seenKeys.add(key);

      messages.push({
        key,
        role,
        content,
        createdAt: normalizedTs ?? fallbackIso,
        senderName: role === 'user' ? 'User' : this.displayName,
        ...(activities.length > 0 ? { activities } : {}),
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
