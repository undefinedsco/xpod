import * as path from 'node:path';
import { redactSecrets } from '../redaction.js';
import type { HostHarnessActivityKind, HostHarnessMessageActivity } from '../types.js';

export const MAX_MESSAGE_ACTIVITIES = 32;
export const MAX_ACTIVITY_ID_CHARS = 128;
export const MAX_ACTIVITY_TOOL_NAME_CHARS = 80;
export const MAX_ACTIVITY_LABEL_CHARS = 160;
export const MAX_ACTIVITY_DETAIL_CHARS = 320;
const MAX_PREVIEW_CHARS = 240;
const MAX_PARSED_INPUT_CHARS = 64 * 1024;

const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/gu;
const VALID_ACTIVITY_KINDS = new Set<HostHarnessActivityKind>([
  'command',
  'read',
  'edit',
  'search',
  'tool',
  'subagent',
]);
const VALID_ACTIVITY_STATUSES = new Set<NonNullable<HostHarnessMessageActivity['status']>>([
  'running',
  'completed',
  'failed',
]);

const COMMAND_TOOLS = new Set(['bash', 'exec_command', 'shell', 'run_command']);
const READ_TOOLS = new Set(['read', 'read_file', 'view_file']);
const EDIT_TOOLS = new Set(['edit', 'write', 'multiedit', 'apply_patch', 'write_file', 'edit_file']);
const SEARCH_TOOLS = new Set(['grep', 'glob', 'search', 'websearch', 'webfetch']);
const SUBAGENT_TOOLS = new Set(['agent', 'task', 'invoke_subagent']);

const FILE_PATH_KEYS = [
  'file_path',
  'filePath',
  'path',
  'target_file',
  'targetFile',
  'Path',
  'TargetFile',
  'AbsolutePath',
] as const;

const COMMAND_KEYS = ['command', 'cmd', 'CommandLine', 'script'] as const;
const SEARCH_KEYS = ['pattern', 'query', 'Query', 'glob', 'url', 'Url'] as const;
const SUBAGENT_KEYS = ['description', 'Role', 'role', 'toolSummary', 'prompt', 'Prompt', 'subagent_type'] as const;
const PATCH_FILE_RE = /^\*\*\*\s+(?:Update|Add|Delete)\s+File:\s+(.+)$/mu;
const EXIT_SUMMARY_LINE_RE = /(?:exit(?:ed)?(?:\s+with)?\s+code\s+-?\d+|exit_code\s*[:=]\s*-?\d+|\b(?:pass(?:ed)?|fail(?:ed)?)\b|\b\d+\s+(?:pass|passed|fail|failed|error|errors|tests?)\b|\b(?:error|exception|fatal|timeout|timed out)\b)/iu;
const NONZERO_EXIT_RE = /(?:exit(?:ed)?(?:\s+with)?\s+code\s+(?!0\b)-?\d+|exit_code["']?\s*[:=]\s*(?!0\b)-?\d+)/iu;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function cleanSingleLine(raw: string, maxChars: number): string {
  const withoutControls = raw.replace(CONTROL_CHARS_RE, ' ');
  const collapsed = withoutControls.replace(/\s+/gu, ' ').trim();
  const redacted = redactSecrets(collapsed);
  if (redacted.length <= maxChars) return redacted;
  if (maxChars <= 1) return redacted.slice(0, maxChars);
  return `${redacted.slice(0, maxChars - 1)}…`;
}

function cleanBoundedText(raw: string, maxChars: number): string {
  return cleanSingleLine(raw, maxChars);
}

function parseInputObject(input: unknown): Record<string, unknown> | string | undefined {
  if (isPlainRecord(input)) return input;
  if (typeof input === 'string') {
    const trimmed = input.trim();
    if (!trimmed) return undefined;
    if (trimmed.length <= MAX_PARSED_INPUT_CHARS && trimmed.startsWith('{') && trimmed.endsWith('}')) {
      try {
        const parsed: unknown = JSON.parse(trimmed);
        if (isPlainRecord(parsed)) return parsed;
      } catch {
        // Fall back to bounded string inspection.
      }
    }
    return trimmed;
  }
  return undefined;
}

function pickFirstString(record: Record<string, unknown>, keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const val = record[key];
    if (typeof val === 'string' && val.trim()) {
      return val.trim();
    }
  }
  return undefined;
}

function toBaseName(filePath: string): string {
  const trimmed = filePath.trim();
  if (!trimmed) return '';
  const normalized = trimmed.replace(/\\/gu, '/');
  return path.posix.basename(normalized) || trimmed;
}

export function classifyActivityKind(toolName: string): HostHarnessActivityKind {
  const normalized = toolName.trim().toLowerCase();
  if (!normalized) return 'tool';
  if (COMMAND_TOOLS.has(normalized)) return 'command';
  if (READ_TOOLS.has(normalized)) return 'read';
  if (EDIT_TOOLS.has(normalized)) return 'edit';
  if (SEARCH_TOOLS.has(normalized)) return 'search';
  if (SUBAGENT_TOOLS.has(normalized)) return 'subagent';
  return 'tool';
}

export function buildActivityLabel(toolName: string, input: unknown): string {
  const cleanToolName = cleanSingleLine(toolName || 'tool', MAX_ACTIVITY_TOOL_NAME_CHARS) || 'tool';
  const kind = classifyActivityKind(cleanToolName);
  const parsed = parseInputObject(input);

  if (typeof parsed === 'string') {
    const patchMatch = parsed.match(PATCH_FILE_RE);
    if (patchMatch?.[1]) {
      const target = toBaseName(patchMatch[1]);
      if (target) return cleanSingleLine(`${cleanToolName} ${target}`, MAX_ACTIVITY_LABEL_CHARS);
    }
    if (kind === 'command') {
      const firstLine = parsed.split(/\r?\n/u).find((line) => line.trim()) ?? parsed;
      return cleanSingleLine(firstLine, MAX_ACTIVITY_LABEL_CHARS) || cleanToolName;
    }
    return cleanSingleLine(parsed, MAX_ACTIVITY_LABEL_CHARS) || cleanToolName;
  }

  if (parsed) {
    if (kind === 'read' || kind === 'edit') {
      const filePath = pickFirstString(parsed, FILE_PATH_KEYS);
      if (filePath) {
        return cleanSingleLine(`${cleanToolName} ${toBaseName(filePath)}`, MAX_ACTIVITY_LABEL_CHARS);
      }
      const patch = typeof parsed.patch === 'string' ? parsed.patch : typeof parsed.input === 'string' ? parsed.input : undefined;
      const patchMatch = patch?.match(PATCH_FILE_RE);
      if (patchMatch?.[1]) {
        return cleanSingleLine(`${cleanToolName} ${toBaseName(patchMatch[1])}`, MAX_ACTIVITY_LABEL_CHARS);
      }
    }

    if (kind === 'command') {
      const cmd = pickFirstString(parsed, COMMAND_KEYS);
      if (cmd) {
        const firstLine = cmd.split(/\r?\n/u).find((line) => line.trim()) ?? cmd;
        return cleanSingleLine(firstLine, MAX_ACTIVITY_LABEL_CHARS) || cleanToolName;
      }
    }

    if (kind === 'search') {
      const pattern = pickFirstString(parsed, SEARCH_KEYS);
      if (pattern) {
        return cleanSingleLine(`${cleanToolName} ${pattern}`, MAX_ACTIVITY_LABEL_CHARS);
      }
    }

    if (kind === 'subagent') {
      const desc = pickFirstString(parsed, SUBAGENT_KEYS);
      if (desc) {
        return cleanSingleLine(`${cleanToolName}: ${desc}`, MAX_ACTIVITY_LABEL_CHARS);
      }
    }

    const summary = pickFirstString(parsed, ['toolSummary', 'description', 'title', 'name']);
    if (summary) {
      return cleanSingleLine(`${cleanToolName}: ${summary}`, MAX_ACTIVITY_LABEL_CHARS);
    }

    const fallbackPath = pickFirstString(parsed, FILE_PATH_KEYS);
    if (fallbackPath) {
      return cleanSingleLine(`${cleanToolName} ${toBaseName(fallbackPath)}`, MAX_ACTIVITY_LABEL_CHARS);
    }

    const fallbackCmd = pickFirstString(parsed, COMMAND_KEYS);
    if (fallbackCmd) {
      const firstLine = fallbackCmd.split(/\r?\n/u).find((line) => line.trim()) ?? fallbackCmd;
      return cleanSingleLine(`${cleanToolName}: ${firstLine}`, MAX_ACTIVITY_LABEL_CHARS);
    }
  }

  return cleanSingleLine(cleanToolName, MAX_ACTIVITY_LABEL_CHARS) || 'tool';
}

function extractRawOutputText(output: unknown): string {
  if (typeof output === 'string') return output;
  if (Array.isArray(output)) {
    const parts: string[] = [];
    for (const block of output) {
      if (typeof block === 'string' && block.trim()) {
        parts.push(block.trim());
      } else if (isPlainRecord(block) && typeof block.text === 'string' && block.text.trim()) {
        parts.push(block.text.trim());
      }
    }
    return parts.join('\n');
  }
  if (isPlainRecord(output)) {
    if (typeof output.output === 'string') return output.output;
    if (typeof output.text === 'string') return output.text;
    if (typeof output.error === 'string') return output.error;
    if (Array.isArray(output.content)) return extractRawOutputText(output.content);
  }
  return '';
}

export function isToolOutputError(output: unknown, explicitIsError?: boolean): boolean {
  if (explicitIsError === true) return true;
  if (explicitIsError === false) return false;
  if (isPlainRecord(output)) {
    if (output.is_error === true || output.isError === true) return true;
    if (output.is_error === false || output.isError === false) return false;
    const directExit = output.exit_code ?? output.exitCode;
    if (typeof directExit === 'number' && directExit !== 0) return true;
    if (isPlainRecord(output.metadata)) {
      const metaExit = output.metadata.exit_code ?? output.metadata.exitCode;
      if (typeof metaExit === 'number' && metaExit !== 0) return true;
    }
  }
  const text = extractRawOutputText(output);
  if (!text) return false;
  return NONZERO_EXIT_RE.test(text);
}

export function extractActivityDetail(
  output: unknown,
  isError?: boolean,
  kind?: HostHarnessActivityKind,
): string | undefined {
  if (!isError && kind === 'read') return undefined;
  const raw = extractRawOutputText(output);
  if (!raw.trim()) return undefined;
  const lines = raw
    .split(/\r?\n/u)
    .map((line) => line.replace(CONTROL_CHARS_RE, ' ').trim())
    .filter(Boolean);
  if (lines.length === 0) return undefined;

  if (isError) {
    const exitLine = lines.find((line) => NONZERO_EXIT_RE.test(line));
    const errorLine = exitLine ?? lines.find((line) => EXIT_SUMMARY_LINE_RE.test(line)) ?? lines[0]!;
    return cleanBoundedText(errorLine, MAX_ACTIVITY_DETAIL_CHARS) || undefined;
  }

  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i]!;
    if (EXIT_SUMMARY_LINE_RE.test(line)) {
      return cleanBoundedText(line, MAX_ACTIVITY_DETAIL_CHARS) || undefined;
    }
  }
  return undefined;
}

export function sanitizeMessageActivities(raw: unknown): HostHarnessMessageActivity[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  const sanitized: HostHarnessMessageActivity[] = [];

  for (const item of raw) {
    if (sanitized.length >= MAX_MESSAGE_ACTIVITIES) break;
    if (!isPlainRecord(item)) continue;

    const rawId = typeof item.id === 'string' ? item.id : '';
    const id = cleanSingleLine(rawId, MAX_ACTIVITY_ID_CHARS);
    const rawToolName = typeof item.toolName === 'string' ? item.toolName : '';
    const toolName = cleanSingleLine(rawToolName, MAX_ACTIVITY_TOOL_NAME_CHARS) || 'tool';
    const rawKind = typeof item.kind === 'string' ? item.kind : '';
    const kind: HostHarnessActivityKind = VALID_ACTIVITY_KINDS.has(rawKind as HostHarnessActivityKind)
      ? (rawKind as HostHarnessActivityKind)
      : classifyActivityKind(toolName);
    const rawLabel = typeof item.label === 'string' ? item.label : '';
    const label = cleanSingleLine(rawLabel, MAX_ACTIVITY_LABEL_CHARS) || toolName;
    if (!id || !label) continue;

    const rawDetail = typeof item.detail === 'string' ? item.detail : undefined;
    const detail = rawDetail ? cleanBoundedText(rawDetail, MAX_ACTIVITY_DETAIL_CHARS) || undefined : undefined;
    const rawStatus = typeof item.status === 'string' ? item.status : undefined;
    const status = rawStatus && VALID_ACTIVITY_STATUSES.has(rawStatus as NonNullable<HostHarnessMessageActivity['status']>)
      ? (rawStatus as NonNullable<HostHarnessMessageActivity['status']>)
      : undefined;

    sanitized.push({
      id,
      kind,
      toolName,
      label,
      ...(detail ? { detail } : {}),
      ...(status ? { status } : {}),
    });
  }

  return sanitized.length > 0 ? sanitized : undefined;
}

export function summarizeActivitiesForPreview(
  activities: readonly HostHarnessMessageActivity[] | undefined,
  maxChars = MAX_PREVIEW_CHARS,
): string | undefined {
  if (!activities || activities.length === 0) return undefined;
  const first = activities[0]!;
  const base = activities.length === 1
    ? first.label
    : `${first.label} (+${activities.length - 1} more)`;
  return cleanSingleLine(base, maxChars) || undefined;
}
