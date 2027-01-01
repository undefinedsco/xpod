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

const INJECTED_USER_BLOCK_RE = /^(?:<(?:environment_context|permissions instructions|INSTRUCTIONS|system-reminder|AGENTS\.md|collaboration_mode|user_instructions)\b|#\s+AGENTS\.md\s+instructions\b)/iu;
const MAX_SESSION_INDEX_BYTES = 4 * 1024 * 1024;

async function loadCodexTitleIndex(homeDir: string): Promise<Map<string, string>> {
  const indexPath = path.join(homeDir, '.codex', 'session_index.jsonl');
  const { headText, tailText } = await readBoundedJsonl(indexPath, MAX_SESSION_INDEX_BYTES);
  const titles = new Map<string, string>();
  for (const record of [...parseJsonLines(headText), ...parseJsonLines(tailText)]) {
    const id = asNonEmptyString(record.id);
    const title = asNonEmptyString(record.thread_name);
    if (id && title) {
      titles.set(id, title);
    }
  }
  return titles;
}

function extractCodexUserText(content: unknown): string {
  if (typeof content === 'string') {
    const trimmed = content.trim();
    return INJECTED_USER_BLOCK_RE.test(trimmed) ? '' : trimmed;
  }
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const block of content) {
    const text = extractTextFromContent([block]);
    if (!text || INJECTED_USER_BLOCK_RE.test(text)) continue;
    parts.push(text);
  }
  return parts.join('\n\n').trim();
}

export class CodexSessionScanner implements HostHarnessSessionScanner {
  readonly id = 'codex';
  readonly displayName = 'Codex';
  readonly resumable = true;
  readonly executorId = 'codex-acp';

  async scan(options: HostHarnessScanOptions): Promise<HostHarnessSessionSummary[]> {
    const homeDir = resolveHomeDir(options);
    const sessionsDir = path.join(homeDir, '.codex', 'sessions');
    const [files, titleById] = await Promise.all([
      listFilesByMtime(
        sessionsDir,
        (_filePath, fileName) => fileName.startsWith('rollout-') && fileName.endsWith('.jsonl'),
        { maxDepth: 6, maxResults: resolveDiscoveryCap(options) },
      ),
      loadCodexTitleIndex(homeDir),
    ]);

    const limit = resolveScanLimit(options);
    const maxBytes = resolveMaxFileBytes(options);
    const targetSessionId = options.nativeSessionId?.trim() || undefined;
    const results: HostHarnessSessionSummary[] = [];

    if (targetSessionId) {
      const prioritized = files.filter((file) => path.basename(file.path).includes(targetSessionId));
      const fallback = files.filter((file) => !path.basename(file.path).includes(targetSessionId));
      for (const file of [...prioritized, ...fallback]) {
        const summary = await this.parseFile(file.path, file.mtimeMs, maxBytes, options, titleById);
        if (!summary || summary.nativeSessionId !== targetSessionId) continue;
        if (!matchesCwdFilter(summary.cwd, options.cwd)) continue;
        return [summary];
      }
      return [];
    }

    for (const file of files) {
      if (results.length >= limit) break;
      const summary = await this.parseFile(file.path, file.mtimeMs, maxBytes, options, titleById);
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
    titleById: ReadonlyMap<string, string>,
  ): Promise<HostHarnessSessionSummary | null> {
    const { headText, tailText } = await readBoundedJsonl(filePath, maxBytes);
    const records = [...parseJsonLines(headText), ...parseJsonLines(tailText)];
    if (records.length === 0) return null;

    const fallbackId = path.basename(filePath, '.jsonl').replace(/^rollout-/u, '');
    const fallbackIso = new Date(fileMtimeMs).toISOString();
    let nativeSessionId = fallbackId;
    let cwd: string | undefined;
    let gitBranch: string | undefined;
    let model: string | undefined;
    let createdAt: string | undefined;
    let updatedAt: string | undefined;
    const responseMessages: HostHarnessSessionMessage[] = [];
    const eventMessages: HostHarnessSessionMessage[] = [];
    const seenResponseKeys = new Set<string>();
    const seenEventKeys = new Set<string>();
    const activityByCallId = new Map<string, HostHarnessMessageActivity>();

    for (let i = 0; i < records.length; i += 1) {
      const record = records[i]!;
      const recordType = asNonEmptyString(record.type);
      const recordTs = asNonEmptyString(record.timestamp);
      const normalizedTs = recordTs ? normalizeIsoTimestamp(recordTs, fallbackIso) : undefined;
      if (normalizedTs) {
        if (!createdAt) createdAt = normalizedTs;
        updatedAt = normalizedTs;
      }

      const payload = isRecord(record.payload) ? record.payload : undefined;
      if (!payload) continue;

      if (recordType === 'session_meta') {
        const metaId = asNonEmptyString(payload.id) ?? asNonEmptyString(payload.session_id);
        if (metaId) nativeSessionId = metaId;
        const metaCwd = asNonEmptyString(payload.cwd);
        if (metaCwd) cwd = metaCwd;
        const metaModel = asNonEmptyString(payload.model);
        if (metaModel) model = metaModel;
        const metaTs = asNonEmptyString(payload.timestamp);
        if (metaTs) createdAt = normalizeIsoTimestamp(metaTs, createdAt ?? fallbackIso);
        if (isRecord(payload.git)) {
          const branch = asNonEmptyString(payload.git.branch);
          if (branch) gitBranch = branch;
        }
        continue;
      }

      if (recordType === 'turn_context') {
        const turnModel = asNonEmptyString(payload.model);
        if (turnModel) model = turnModel;
        const turnCwd = asNonEmptyString(payload.cwd);
        if (turnCwd) cwd = turnCwd;
        continue;
      }

      if (recordType === 'response_item' && (payload.type === 'function_call' || payload.type === 'custom_tool_call')) {
        const callId = asNonEmptyString(payload.call_id) ?? asNonEmptyString(payload.id) ?? `call:${record.ordinal ?? i}`;
        const toolName = asNonEmptyString(payload.name) ?? 'tool';
        const input = payload.type === 'custom_tool_call' ? payload.input : payload.arguments;
        const key = asNonEmptyString(payload.id) ?? `resp:tool:${callId}:${record.ordinal ?? i}`;
        if (seenResponseKeys.has(key)) continue;
        seenResponseKeys.add(key);

        const activity: HostHarnessMessageActivity = {
          id: callId,
          kind: classifyActivityKind(toolName),
          toolName,
          label: buildActivityLabel(toolName, input),
          status: 'running',
        };
        if (asNonEmptyString(payload.call_id)) {
          activityByCallId.set(callId, activity);
        }
        responseMessages.push({
          key,
          role: 'assistant',
          content: '',
          createdAt: normalizedTs ?? fallbackIso,
          senderName: this.displayName,
          activities: [activity],
        });
        continue;
      }

      if (recordType === 'response_item' && (payload.type === 'function_call_output' || payload.type === 'custom_tool_call_output')) {
        const callId = asNonEmptyString(payload.call_id);
        if (!callId) continue;
        const activity = activityByCallId.get(callId);
        if (!activity) continue;
        const failed = isToolOutputError(payload.output);
        activity.status = failed ? 'failed' : 'completed';
        const detail = extractActivityDetail(payload.output, failed, activity.kind);
        if (detail) activity.detail = detail;
        continue;
      }

      if (recordType === 'response_item' && payload.type === 'message') {
        const role = payload.role;
        if (role !== 'user' && role !== 'assistant') continue;
        const content = role === 'user'
          ? extractCodexUserText(payload.content)
          : extractTextFromContent(payload.content, new Set(['output_text', 'text']));
        if (!content) continue;
        const key = asNonEmptyString(payload.id) ?? `resp:${role}:${record.ordinal ?? i}`;
        if (seenResponseKeys.has(key)) continue;
        seenResponseKeys.add(key);
        responseMessages.push({
          key,
          role,
          content,
          createdAt: normalizedTs ?? fallbackIso,
          senderName: role === 'user' ? 'User' : this.displayName,
        });
        continue;
      }

      if (recordType === 'event_msg') {
        const eventType = asNonEmptyString(payload.type);
        if (eventType !== 'user_message' && eventType !== 'agent_message') continue;
        const role = eventType === 'user_message' ? 'user' : 'assistant';
        const content = role === 'user'
          ? extractCodexUserText(asNonEmptyString(payload.message)
            ?? asNonEmptyString(payload.text)
            ?? payload.content)
          : (asNonEmptyString(payload.message)
            ?? asNonEmptyString(payload.text)
            ?? extractTextFromContent(payload.content));
        if (!content) continue;
        const key = asNonEmptyString(payload.id) ?? `evt:${role}:${record.ordinal ?? i}`;
        if (seenEventKeys.has(key)) continue;
        seenEventKeys.add(key);
        eventMessages.push({
          key,
          role,
          content,
          createdAt: normalizedTs ?? fallbackIso,
          senderName: role === 'user' ? 'User' : this.displayName,
        });
      }
    }

    // Prefer response_item messages when present with at least one user turn to avoid duplicating event_msg mirrors
    // without dropping event-only sessions that only carry response_item tool calls.
    const messages = responseMessages.some((message) => message.role === 'user') ? responseMessages : eventMessages;
    if (!messages.some((message) => message.role === 'user')) return null;

    return finalizeSession({
      harnessId: this.id,
      harnessName: this.displayName,
      nativeSessionId,
      title: titleById.get(nativeSessionId),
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
