import path from 'node:path';
import type { AcpPermissionRequest } from '../chatkit/runtime/AcpAgentRuntime';
import {
  analyzeToolCallScope, locateInWorkspace, ROUTINE_WORKSPACE_OPERATIONS, type RoutineWorkspaceRoots, type ToolCallLimit,
} from './RoutineWorkspaceApprovals';

/**
 * What an executor asks for, in full, for its owner on the execution device.
 *
 * This is private device data: commands, paths, diffs and the executor's own
 * words. It is kept in the device's private storage while the request is open
 * and is served only to the owner's local session. The Pod's approval record
 * keeps fixed wording only; what was decided on is kept next to it, without
 * secrets, as `DecisionMaterial`.
 */
export interface ApprovalDetail {
  /** The ACP tool kind and title the executor reported. */
  operation: { kind?: string; title?: string };
  command?: {
    line: string;
    truncated?: true;
    /** Relative to the workspace when inside it, absolute otherwise. */
    cwd?: string;
    cwdOutside?: boolean;
  };
  /** Named locations: relative to the workspace when inside it, absolute and marked otherwise. */
  files: Array<{ path: string; outside: boolean }>;
  filesTruncated?: boolean;
  changes: ApprovalChange[];
  changesTruncated?: boolean;
  /** The executor's own explanation. Unverified. */
  reason?: string;
  scope: {
    /** `unknown` when the request carried no workspace binding. */
    workspace: 'inside' | 'outside' | 'unknown';
    limits: ToolCallLimit[];
  };
  /** The executor runs inside a probe-certified OS sandbox. */
  outerSandbox: boolean;
}

export type ApprovalChange =
  | { path?: string; outside?: boolean; diff: string; truncated?: { totalLines: number } }
  | { path?: string; outside?: boolean; text: string; truncated?: { totalBytes: number } };

export const APPROVAL_DETAIL_LIMITS = {
  diffFileBytes: 16 * 1024,
  diffFileLines: 200,
  diffTotalBytes: 64 * 1024,
  textBytes: 2 * 1024,
  reasonChars: 500,
  commandChars: 16 * 1024,
  titleChars: 512,
  files: 100,
  diffContextLines: 3,
} as const;

/** Argument keys whose value is the executor's own explanation, in order of preference. */
const REASON_FIELDS = [ 'description', 'reason', 'justification' ] as const;

const L = APPROVAL_DETAIL_LIMITS;
const P = ROUTINE_WORKSPACE_OPERATIONS;

export function buildApprovalDetail(request: AcpPermissionRequest): ApprovalDetail {
  const toolCall = isRecord(request.toolCall) ? request.toolCall : {};
  const input = isRecord(toolCall.rawInput) ? toolCall.rawInput : {};
  const roots = request.workspaceRoots;
  const place = (value: string, cwd?: string) => locate(roots, value, cwd);

  const kind = typeof toolCall.kind === 'string' ? clip(toolCall.kind, L.titleChars) : undefined;
  const title = typeof toolCall.title === 'string' ? clip(toolCall.title, L.titleChars) : undefined;

  const line = commandLine(input);
  const cwdValue = firstString(input, P.cwdFields);
  const cwdPlace = cwdValue !== undefined ? place(cwdValue) : undefined;
  const command = line === undefined ? undefined : {
    line: clip(line, L.commandChars), ...(line.length > L.commandChars && { truncated: true as const }),
    ...(cwdPlace && { cwd: cwdPlace.path, ...(cwdPlace.outside && { cwdOutside: true }) }),
  };

  const changes = toolChanges(toolCall, place);
  const named = [
    ...Object.entries(input).filter(([ key ]) => P.pathKey.test(key) && !(P.cwdFields as readonly string[]).includes(key))
      .flatMap(([ , value ]) => (Array.isArray(value) ? value : [ value ])),
    ...(Array.isArray(toolCall.locations) ? toolCall.locations.map(item => (isRecord(item) ? item.path : undefined)) : []),
    ...changes.paths,
  ].filter((value): value is string => typeof value === 'string' && value.length > 0);
  const seen = new Set<string>();
  const files = named.map(value => place(value)).filter(file => !seen.has(file.path) && Boolean(seen.add(file.path)));

  const analysis = roots ? analyzeToolCallScope(request.toolCall, roots) : undefined;
  const outside = Boolean(cwdPlace?.outside) || files.some(file => file.outside) ||
    Boolean(analysis?.limits.some(limit => limit === 'outside-workspace' || limit === 'link-escape'));
  const reason = executorReason(input, request.recentAgentText);

  return {
    operation: { ...(kind && { kind }), ...(title && { title }) },
    ...(command && { command }),
    files: files.slice(0, L.files),
    ...(files.length > L.files && { filesTruncated: true }),
    changes: changes.items,
    ...(changes.truncated && { changesTruncated: true }),
    ...(reason && { reason }),
    scope: { workspace: roots ? (outside ? 'outside' : 'inside') : 'unknown', limits: [ ...analysis?.limits ?? [] ] },
    outerSandbox: request.outerSandbox === true,
  };
}

function locate(roots: RoutineWorkspaceRoots | undefined, value: string, cwd?: string): { path: string; outside: boolean } {
  if (!roots) return { path: value, outside: false };
  try {
    const found = locateInWorkspace(roots, value, cwd ? path.resolve(roots.workspace, cwd) : roots.workspace);
    return found.outside ? { path: found.absolute, outside: true } : { path: found.relative!, outside: false };
  } catch {
    return { path: value, outside: true };
  }
}

/** The command as the executor gave it: a string, or an argument vector joined for display. */
function commandLine(input: Record<string, unknown>): string | undefined {
  for (const key of P.commandFields) {
    const value = input[key];
    if (typeof value === 'string') return value;
    if (Array.isArray(value) && value.length > 0 && value.every(word => typeof word === 'string')) {
      return (value as string[]).map(word => (/^[\w@%+=:,./-]+$/u.test(word) ? word : `'${word.replace(/'/gu, '\'\\\'\'')}'`)).join(' ');
    }
  }
  return undefined;
}

function executorReason(input: Record<string, unknown>, recentAgentText: string | undefined): string | undefined {
  for (const key of REASON_FIELDS) {
    const value = input[key];
    if (typeof value === 'string' && value.trim()) return clip(value.trim(), L.reasonChars);
  }
  const text = recentAgentText?.trim();
  return text ? clip(text, L.reasonChars) : undefined;
}

function toolChanges(toolCall: Record<string, unknown>, place: (value: string) => { path: string; outside: boolean }):
  { items: ApprovalChange[]; paths: string[]; truncated: boolean } {
  const items: ApprovalChange[] = [];
  const paths: string[] = [];
  let budget = L.diffTotalBytes;
  let truncated = false;
  const content = Array.isArray(toolCall.content) ? toolCall.content : [];
  for (const entry of content) {
    if (!isRecord(entry)) continue;
    if (entry.type === 'diff' && typeof entry.newText === 'string') {
      const target = typeof entry.path === 'string' && entry.path ? entry.path : undefined;
      if (target) paths.push(target);
      if (budget <= 0) {
        truncated = true;
        continue;
      }
      const where = target ? place(target) : undefined;
      const full = unifiedDiff(where?.path ?? 'file', typeof entry.oldText === 'string' ? entry.oldText : '', entry.newText);
      const text = clipBytes(full.slice(0, L.diffFileLines).join('\n'), Math.min(L.diffFileBytes, budget));
      budget -= Buffer.byteLength(text);
      items.push({
        ...(where && { path: where.path, ...(where.outside && { outside: true }) }),
        diff: text, ...(text !== full.join('\n') && { truncated: { totalLines: full.length } }),
      });
      continue;
    }
    const text = contentText(entry);
    if (text === undefined) continue;
    if (budget <= 0) {
      truncated = true;
      continue;
    }
    const shown = clipBytes(text, Math.min(L.textBytes, budget));
    budget -= Buffer.byteLength(shown);
    const totalBytes = Buffer.byteLength(text);
    items.push({ text: shown, ...(Buffer.byteLength(shown) < totalBytes && { truncated: { totalBytes } }) });
  }
  return { items, paths, truncated };
}

/** ACP `ToolCallContent` of type `content` holding a text block. */
function contentText(entry: Record<string, unknown>): string | undefined {
  if (entry.type !== 'content' || !isRecord(entry.content)) return undefined;
  const block = entry.content;
  return block.type === 'text' && typeof block.text === 'string' && block.text ? block.text : undefined;
}

/**
 * A unified diff of one changed region: the common leading and trailing lines
 * are context, the rest is replaced. Linear in the input, and exact for the
 * single-region edits a permission request usually carries.
 */
export function unifiedDiff(file: string, oldText: string, newText: string): string[] {
  const before = splitLines(oldText);
  const after = splitLines(newText);
  let start = 0;
  while (start < before.length && start < after.length && before[start] === after[start]) start += 1;
  let end = 0;
  while (end < before.length - start && end < after.length - start &&
    before[before.length - 1 - end] === after[after.length - 1 - end]) end += 1;
  const header = [ `--- a/${file}`, `+++ b/${file}` ];
  if (start === before.length && start === after.length) return header;
  const context = L.diffContextLines;
  const from = Math.max(0, start - context);
  const removed = before.slice(start, before.length - end);
  const added = after.slice(start, after.length - end);
  const trailing = before.slice(before.length - end, Math.min(before.length, before.length - end + context));
  const leading = before.slice(from, start);
  const oldCount = leading.length + removed.length + trailing.length;
  const newCount = leading.length + added.length + trailing.length;
  const range = (first: number, count: number) => `${count === 0 ? first : first + 1}${count === 1 ? '' : `,${count}`}`;
  return [
    ...header,
    `@@ -${range(from, oldCount)} +${range(from, newCount)} @@`,
    ...leading.map(line => ` ${line}`),
    ...removed.map(line => `-${line}`),
    ...added.map(line => `+${line}`),
    ...trailing.map(line => ` ${line}`),
  ];
}

function splitLines(text: string): string[] {
  if (text === '') return [];
  const lines = text.split('\n');
  if (lines.at(-1) === '') lines.pop();
  return lines;
}

function clip(value: string, chars: number): string {
  if (value.length <= chars) return value;
  const clipped = value.slice(0, chars);
  return /[\uD800-\uDBFF]$/u.test(clipped) ? clipped.slice(0, -1) : clipped;
}

function clipBytes(value: string, bytes: number): string {
  const buffer = Buffer.from(value);
  if (buffer.length <= bytes) return value;
  // Drop a partial UTF-8 sequence at the cut.
  return buffer.subarray(0, bytes).toString('utf8').replace(/�$/u, '');
}

function firstString(input: Record<string, unknown>, keys: readonly string[]): string | undefined {
  for (const key of keys) if (typeof input[key] === 'string') return input[key] as string;
  return undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
