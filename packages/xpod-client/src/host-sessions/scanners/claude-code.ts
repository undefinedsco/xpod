import * as path from 'node:path';
import {
  claudeBridgeIdMatchesSourcePath,
  isClaudeRemoteControlBridgeSource,
  readClaudeSessionRegistryEntries,
} from '../continue.js';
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
  HostHarnessMessageActivity,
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

const SKIPPED_TYPES = new Set([
  'queue-operation',
  'attachment',
  'last-prompt',
  'atis-latch',
  'system',
  'summary',
  'custom-title',
  'file-history-snapshot',
]);

const INTERNAL_HARNESS_XML_BLOCK_RE = /<(task-notification|system-reminder)(?:\s[^>]*)?>[\s\S]*?<\/\1>/giu;
const ORPHAN_HARNESS_XML_TAG_RE = /<\/?(?:task-notification|system-reminder)(?:\s[^>]*)?>/giu;

function stripInternalHarnessTags(text: string): string {
  if (!text) return '';
  return text
    .replace(INTERNAL_HARNESS_XML_BLOCK_RE, '')
    .replace(ORPHAN_HARNESS_XML_TAG_RE, '')
    .trim();
}

export class ClaudeCodeSessionScanner implements HostHarnessSessionScanner {
  readonly id = 'claude-code';
  readonly displayName = 'Claude Code';
  readonly resumable = true;
  readonly executorId = 'claude-acp';

  async scan(options: HostHarnessScanOptions): Promise<HostHarnessSessionSummary[]> {
    const homeDir = resolveHomeDir(options);
    const configDir = path.join(homeDir, '.claude');
    const projectsDir = path.join(configDir, 'projects');
    const files = await listFilesByMtime(
      projectsDir,
      (filePath, fileName) =>
        fileName.endsWith('.jsonl')
        && !fileName.startsWith('agent-')
        && path.dirname(path.dirname(filePath)) === projectsDir,
      { maxDepth: 2, maxResults: resolveDiscoveryCap(options) },
    );
    let registryEntries: ReturnType<typeof readClaudeSessionRegistryEntries> = [];
    try {
      registryEntries = readClaudeSessionRegistryEntries({ configDir });
    } catch {
      registryEntries = [];
    }
    const remoteControlSessionIds = new Set<string>();
    const remoteControlBridgeIds = new Set<string>();
    for (const entry of registryEntries) {
      if (entry.ownerKind !== 'remote-control') continue;
      if (entry.sessionId) remoteControlSessionIds.add(entry.sessionId);
      if (entry.bridgeSessionId) remoteControlBridgeIds.add(entry.bridgeSessionId);
    }
    const isOwnedByRemoteControl = (sessionId: string, filePath: string): boolean => {
      if (isClaudeRemoteControlBridgeSource(filePath)) return true;
      if (remoteControlSessionIds.has(sessionId)) return true;
      for (const bridgeId of remoteControlBridgeIds) {
        if (claudeBridgeIdMatchesSourcePath(bridgeId, filePath)) {
          return true;
        }
      }
      return false;
    };

    const limit = resolveScanLimit(options);
    const maxBytes = resolveMaxFileBytes(options);
    const targetSessionId = options.nativeSessionId?.trim() || undefined;
    const results: HostHarnessSessionSummary[] = [];

    if (targetSessionId) {
      const targetFileName = `${targetSessionId}.jsonl`;
      const exactMatch = files.find((file) => path.basename(file.path) === targetFileName);
      if (exactMatch) {
        const summary = await this.parseFile(exactMatch.path, exactMatch.mtimeMs, maxBytes, options, isOwnedByRemoteControl);
        if (summary && summary.nativeSessionId === targetSessionId && matchesCwdFilter(summary.cwd, options.cwd)) {
          return [summary];
        }
      }
      for (const file of files) {
        if (file === exactMatch) continue;
        const summary = await this.parseFile(file.path, file.mtimeMs, maxBytes, options, isOwnedByRemoteControl);
        if (!summary || summary.nativeSessionId !== targetSessionId) continue;
        if (!matchesCwdFilter(summary.cwd, options.cwd)) continue;
        return [summary];
      }
      return [];
    }

    for (const file of files) {
      if (results.length >= limit) break;
      const summary = await this.parseFile(file.path, file.mtimeMs, maxBytes, options, isOwnedByRemoteControl);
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
    isOwnedByRemoteControl: (sessionId: string, filePath: string) => boolean,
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
    let createdAt: string | undefined;
    let updatedAt: string | undefined;
    let customTitle: string | undefined;
    let summaryTitle: string | undefined;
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

      const sid = asNonEmptyString(record.sessionId);
      if (sid) nativeSessionId = sid;
      const recordCwd = asNonEmptyString(record.cwd);
      if (recordCwd) cwd = recordCwd;
      const branch = asNonEmptyString(record.gitBranch);
      if (branch) gitBranch = branch;
      const requestedModel = asNonEmptyString(record.requestedModel);
      if (requestedModel) model = requestedModel;

      if (recordType === 'custom-title') {
        const value = asNonEmptyString(record.customTitle);
        if (value) customTitle = value;
        continue;
      }
      if (recordType === 'summary') {
        const value = asNonEmptyString(record.summary);
        if (value) summaryTitle = value;
        continue;
      }

      if (record.isMeta === true || record.isSidechain === true) continue;
      if (recordType && SKIPPED_TYPES.has(recordType)) continue;
      if (recordType !== 'user' && recordType !== 'assistant') continue;

      const message = isRecord(record.message) ? record.message : undefined;
      if (!message) continue;
      const messageModel = asNonEmptyString(message.model);
      if (messageModel) model = messageModel;

      const role = recordType;
      if (role === 'user' && Array.isArray(message.content)) {
        for (const block of message.content) {
          if (!isRecord(block) || block.type !== 'tool_result') continue;
          const toolUseId = asNonEmptyString(block.tool_use_id);
          if (!toolUseId) continue;
          const activity = activityById.get(toolUseId);
          if (!activity) continue;
          const explicitIsError = typeof block.is_error === 'boolean' ? block.is_error : undefined;
          const failed = isToolOutputError(block.content, explicitIsError);
          activity.status = failed ? 'failed' : 'completed';
          const detail = extractActivityDetail(block.content, failed, activity.kind);
          if (detail) activity.detail = detail;
        }
      }

      const rawKey = asNonEmptyString(record.uuid) ?? asNonEmptyString(message.id) ?? `${role}:${i}`;
      if (seenKeys.has(rawKey)) continue;

      const rawContent = extractTextFromContent(message.content, new Set(['text']));
      const content = role === 'user' ? stripInternalHarnessTags(rawContent) : rawContent;
      const activities: HostHarnessMessageActivity[] = [];
      if (role === 'assistant' && Array.isArray(message.content)) {
        for (let bIdx = 0; bIdx < message.content.length; bIdx += 1) {
          const block = message.content[bIdx];
          if (!isRecord(block) || block.type !== 'tool_use') continue;
          const toolName = asNonEmptyString(block.name) ?? 'tool';
          const explicitId = asNonEmptyString(block.id);
          const rawId = explicitId ?? `${asNonEmptyString(record.uuid) ?? asNonEmptyString(message.id) ?? i}:tool:${bIdx}`;
          const activity: HostHarnessMessageActivity = {
            id: rawId,
            kind: classifyActivityKind(toolName),
            toolName,
            label: buildActivityLabel(toolName, block.input),
            status: 'running',
          };
          activities.push(activity);
          if (explicitId) {
            activityById.set(explicitId, activity);
          }
        }
      }

      if (!content && activities.length === 0) continue;
      seenKeys.add(rawKey);

      messages.push({
        key: rawKey,
        role,
        content,
        createdAt: normalizedTs ?? fallbackIso,
        senderName: role === 'user' ? 'User' : this.displayName,
        ...(activities.length > 0 ? { activities } : {}),
      });
    }

    if (!messages.some((message) => message.role === 'user')) return null;

    const ownedByRemoteControl = isOwnedByRemoteControl(nativeSessionId, filePath);
    return finalizeSession({
      harnessId: this.id,
      harnessName: this.displayName,
      nativeSessionId,
      title: customTitle ?? summaryTitle,
      cwd,
      gitBranch,
      model,
      sourcePath: filePath,
      resumable: this.resumable && !ownedByRemoteControl,
      canTakeover: !ownedByRemoteControl,
      canFork: true,
      executorId: this.executorId,
      createdAt,
      updatedAt,
      messages,
      fileMtimeMs,
    }, options);
  }
}
