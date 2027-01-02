import { open } from 'node:fs/promises';
import { constants } from 'node:fs';
import { createHash } from 'node:crypto';
import { sanitizeText } from '../redaction.js';
import { extractTextFromContent } from '../fs-utils.js';
import type { HostHarnessSessionMessage } from '../types.js';
import { classifyActivityKind, buildActivityLabel, isToolOutputError, extractActivityDetail, sanitizeMessageActivities } from './activity-utils.js';
export interface CodexPageRequest {
  filePath: string;
  deviceId: string;
  sessionId: string;
  page: {
    mode: 'latest' | 'before' | 'after';
    cursor?: string;
  };
  limit: number;
  maxBytes: number;
  metaLength?: number;
}
export interface CodexHistoryPage {
  messages: HostHarnessSessionMessage[];
  pageInfo: {
    version: 1;
    oldestCursor: string | null;
    newestCursor: string | null;
    hasOlder: boolean;
    hasNewer: boolean;
    uncertainMirrors?: boolean;
  };
}
class HistoryError extends Error {
  readonly code: string;
  constructor(code: string) { super(code); this.name = 'CodexHistoryError'; this.code = code; }
}
type Cursor = {
  v: 1;
  sid: string;
  generation: string;
  pos: number;
  extent: number;
  prefixSize: number;
  prefix: string;
  anchor: string;
  seen: boolean;
  edge: 'oldest' | 'newest' | 'empty';
  mark?: {
    kind: 'response' | 'event';
    start: number;
    end: number;
    turn?: string;
  };
};
const hash = (x: string | Buffer) => createHash('sha256').update(x).digest('hex');
const encode = (c: Cursor) => Buffer.from(JSON.stringify(c)).toString('base64url');
const validInt = (n: unknown): n is number => Number.isSafeInteger(n) && (n as number) >= 0;
const injected = /^(?:<(?:environment_context|permissions instructions|INSTRUCTIONS|system-reminder|AGENTS\.md|collaboration_mode|user_instructions)\b|#\s+AGENTS\.md\s+instructions\b)/iu;
const recordObject = (x: unknown): x is Record<string, any> => typeof x === 'object' && x !== null && !Array.isArray(x);
// Bounded file windows; offsets are UTF-8 byte offsets, never array ordinals.
export async function readCodexHistoryPage(request: CodexPageRequest): Promise<CodexHistoryPage> {
  const { filePath, deviceId, sessionId, page, limit, maxBytes } = request;
  if (!deviceId || !sessionId || !Number.isSafeInteger(limit) || limit < 1 || limit > 200 || !Number.isSafeInteger(maxBytes) || maxBytes < 1024 || maxBytes > 16 * 1024 * 1024)
    throw new HistoryError('invalid_request');
  if (!['latest', 'before', 'after'].includes(page.mode) || (page.mode === 'latest' ? !!page.cursor : !page.cursor))
    throw new HistoryError('invalid_cursor');
  const fd = await open(filePath, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const stat = await fd.stat();
    if (!stat.isFile() || !Number.isSafeInteger(stat.size))
      throw new HistoryError('invalid_file');
    const size = stat.size;
    const read = async (start: number, length: number) => {
      const b = Buffer.alloc(length);
      const { bytesRead } = await fd.read(b, 0, length, start);
      if (bytesRead !== length)
        throw new HistoryError('file_changed');
      return b;
    };
    const sid = hash(JSON.stringify([deviceId, sessionId]));
    const generation = hash(JSON.stringify([stat.dev, stat.ino, stat.birthtimeMs]));
    const anchored = (bytes: Buffer) => hash(JSON.stringify([sid, generation, bytes.toString('base64')]));
    const digestAt = async (end: number) => anchored(await read(Math.max(0, end - 256), Math.min(256, end)));
    const metaLimit = request.metaLength === undefined ? 256 * 1024 : request.metaLength;
    if (!validInt(metaLimit) || metaLimit < 1 || metaLimit > 256 * 1024)
      throw new HistoryError('invalid_request');
    let header = Buffer.alloc(0);
    let firstLf = -1;
    while (header.length < Math.min(size, metaLimit) && firstLf < 0) {
      const count = Math.min(65536, metaLimit - header.length, size - header.length);
      header = Buffer.concat([header, await read(header.length, count)]);
      firstLf = header.indexOf(10);
    }
    if (firstLf < 0)
      throw new HistoryError('session_identity_unproven');
    let first: unknown;
    try {
      first = JSON.parse(header.subarray(0, firstLf).toString('utf8'));
    }
    catch {
      throw new HistoryError('session_identity_unproven');
    }
    if (!recordObject(first) || first.type !== 'session_meta' || !recordObject(first.payload) || (first.payload.id ?? first.payload.session_id) !== sessionId || (first.payload.id && first.payload.session_id && first.payload.id !== first.payload.session_id))
      throw new HistoryError('session_identity_unproven');
    let c: Cursor | undefined;
    if (page.cursor) {
      try {
        if (page.cursor.length > 4096 || Buffer.from(page.cursor, 'base64url').toString('base64url') !== page.cursor)
          throw Error();
        c = JSON.parse(Buffer.from(page.cursor, 'base64url').toString('utf8'));
      }
      catch {
        throw new HistoryError('invalid_cursor');
      }
      if (!c || c.v !== 1 || c.sid !== sid || c.generation !== generation || !validInt(c.pos) || !validInt(c.extent) || !validInt(c.prefixSize) || c.prefixSize > 4096 || c.pos > c.extent || c.extent > size || c.prefixSize > c.extent || typeof c.prefix !== 'string' || typeof c.anchor !== 'string' || typeof c.seen !== 'boolean' || (page.mode === 'before' ? c.edge !== 'oldest' : (c.edge !== 'newest' && c.edge !== 'empty')))
        throw new HistoryError('cursor_expired');
      if (anchored(await read(0, c.prefixSize)) !== c.prefix || await digestAt(c.pos) !== c.anchor || (c.pos > 0 && (await read(c.pos - 1, 1))[0] !== 10))
        throw new HistoryError('cursor_expired');
    }
    const extent = page.mode === 'before' ? c!.extent : size;
    const boundary = page.mode === 'latest' ? extent : c!.pos;
    const start = page.mode === 'after' ? boundary : Math.max(0, boundary - maxBytes);
    const end = page.mode === 'after' ? Math.min(size, boundary + maxBytes) : boundary;
    const data = await read(start, end - start);
    let from = 0, to = data.length;
    if (start > 0 && page.mode !== 'after') {
      const n = data.indexOf(10);
      if (n < 0)
        throw new HistoryError('line_exceeds_budget');
      from = n + 1;
    }
    if (data.length > 0) {
      const n = data.lastIndexOf(10);
      if (n < 0) {
        if (page.mode === 'after' && end === size && data.length < maxBytes)
          return { messages: [], pageInfo: { version: 1, oldestCursor: null, newestCursor: page.cursor!, hasOlder: c!.seen, hasNewer: false } };
        if (start === 0 && end === size) {
          const prefixSize = Math.min(4096, size);
          const empty = encode({ v: 1, sid, generation, pos: 0, extent: size, prefixSize, prefix: anchored(await read(0, prefixSize)), anchor: await digestAt(0), seen: false, edge: 'empty' });
          return { messages: [], pageInfo: { version: 1, oldestCursor: null, newestCursor: page.cursor ?? empty, hasOlder: false, hasNewer: false } };
        }
        throw new HistoryError('line_exceeds_budget');
      }
      to = n + 1;
    }
    type Candidate = {
      start: number;
      end: number;
      recordStart: number;
      recordEnd: number;
      message: HostHarnessSessionMessage;
      kind: 'response' | 'event' | 'call' | 'output';
      id?: string;
      turn?: string;
      bodyHash?: string;
      failed?: boolean;
      success?: boolean;
      detail?: string;
    };
    let candidates: Candidate[] = [];
    const backward = page.mode !== 'after';
    let cursor = backward ? to : from;
    let currentTurn: string | undefined = !backward ? c?.mark?.turn : undefined;
    let segmentStart = 0;
    while (backward ? cursor > from : cursor < to) {
      let i: number, j: number;
      if (backward) {
        j = cursor - 1;
        const n = data.lastIndexOf(10, j - 1);
        i = Math.max(from, n + 1);
        cursor = i;
      }
      else {
        i = cursor;
        j = data.indexOf(10, i);
        if (j < 0 || j >= to)
          break;
        cursor = j + 1;
      }
      const offset = start + i, finish = start + j + 1;
      let row: unknown;
      try {
        row = JSON.parse(data.subarray(i, j).toString('utf8'));
      }
      catch {
        throw new HistoryError('invalid_jsonl');
      }
      ;
      if (!recordObject(row) || !recordObject(row.payload))
        continue;
      const p = row.payload;
      const turnValue = typeof p.turn_id === 'string' && p.turn_id ? `i:${hash(p.turn_id)}` : row.type === 'event_msg' && p.type === 'task_started' ? `o:${hash(`turn:${offset}`)}` : undefined;
      if (row.type === 'event_msg' && (p.type === 'task_started' || p.type === 'task_complete')) {
        if (backward) {
          if (turnValue) {
            for (let k = segmentStart; k < candidates.length; k++)
              candidates[k]!.turn ??= turnValue;
          }
          currentTurn = p.type === 'task_complete' ? turnValue : undefined;
          segmentStart = candidates.length;
        }
        else
          currentTurn = p.type === 'task_started' ? turnValue : undefined;
        continue;
      }
      if (row.type === 'turn_context' && turnValue) {
        currentTurn = turnValue;
        if (backward)
          for (let k = segmentStart; k < candidates.length; k++)
            candidates[k]!.turn ??= turnValue;
        continue;
      }
      let role: 'user' | 'assistant' | undefined, content = '';
      let kind: Candidate['kind'] = 'response';
      if (row.type === 'response_item' && p.type === 'message' && (p.role === 'user' || p.role === 'assistant')) {
        role = p.role;
        if (role === 'user') {
          const blocks = typeof p.content === 'string' ? [p.content] : Array.isArray(p.content) ? p.content : [];
          content = blocks.map((x: unknown) => extractTextFromContent([x])).filter((x: string) => x && !injected.test(x.trim())).join('\n\n');
        }
        else
          content = extractTextFromContent(p.content, new Set(['output_text', 'text']));
      }
      else if (row.type === 'event_msg' && ['user_message', 'agent_message'].includes(p.type)) {
        kind = 'event';
        role = p.type === 'user_message' ? 'user' : 'assistant';
        content = typeof p.message === 'string' ? p.message : typeof p.text === 'string' ? p.text : extractTextFromContent(p.content);
        if (role === 'user' && injected.test(content.trim()))
          content = '';
      }
      else if (row.type === 'response_item' && ['function_call', 'function_call_output', 'custom_tool_call', 'custom_tool_call_output'].includes(p.type)) {
        const callId = typeof p.call_id === 'string' && p.call_id.trim() ? p.call_id : undefined;
        if (!callId)
          throw new HistoryError('tool_identity_unproven');
        kind = p.type.endsWith('_output') ? 'output' : 'call';
        const name = kind === 'call' && typeof p.name === 'string' ? p.name : 'tool';
        const activityKind = classifyActivityKind(name);
        const label = kind === 'call' ? buildActivityLabel(name, p.type === 'custom_tool_call' ? p.input : p.arguments) : 'Tool result';
        const activities = sanitizeMessageActivities([{ id: callId, kind: activityKind, toolName: name, label }]);
        if (!activities)
          throw new HistoryError('tool_identity_unproven');
        candidates.push({ start: offset, end: finish, recordStart: offset, recordEnd: finish, kind, id: callId, failed: kind === 'output' ? isToolOutputError(p.output) : undefined, success: kind === 'output' && recordObject(p.output) ? (p.output.is_error === false || p.output.isError === false || p.output.exit_code === 0 || p.output.exitCode === 0) : false, detail: kind === 'output' ? extractActivityDetail(p.output, isToolOutputError(p.output)) : undefined, message: { key: `resp:tool:${offset}`, role: 'assistant', content: '', createdAt: typeof row.timestamp === 'string' ? row.timestamp : '1970-01-01T00:00:00.000Z', senderName: 'Codex', activities } });
        if (candidates.length > limit * 2 + 2)
          break;
        continue;
      }
      if (!role || !content.trim())
        continue;
      const bodyHash = hash(role + '\0' + content.trim());
      content = sanitizeText(content, 4000).trim();
      if (!content)
        continue;
      candidates.push({ start: offset, end: finish, recordStart: offset, recordEnd: finish, kind, id: typeof p.id === 'string' ? p.id : undefined, turn: turnValue ?? currentTurn, bodyHash, message: { key: kind === 'response' ? `resp:${role}:${offset}` : `evt:${role}:${offset}`, role, content, createdAt: typeof row.timestamp === 'string' ? row.timestamp : '1970-01-01T00:00:00.000Z', senderName: role === 'user' ? 'User' : 'Codex' } });
      if (candidates.length > limit * 2 + 2)
        break;
    }
    if (backward)
      candidates.reverse();
    let uncertainMirrors = false;
    const grouped: Candidate[] = [];
    for (let i = 0; i < candidates.length; i++) {
      const a = candidates[i]!, b = candidates[i + 1];
      if (b && ((a.kind === 'event' && b.kind === 'response') || (a.kind === 'response' && b.kind === 'event')) && a.message.role === b.message.role && a.bodyHash === b.bodyHash) {
        const sameId = !!(a.id && b.id && a.id === b.id && (!a.turn || !b.turn || a.turn === b.turn));
        const sameTurn = !!(a.turn && b.turn && a.turn === b.turn);
        const matching = candidates.filter(x => x.turn === a.turn && x.message.role === a.message.role && x.bodyHash === a.bodyHash && (x.kind === 'event' || x.kind === 'response'));
        if (!sameId && !(sameTurn && matching.filter(x => x.kind === 'event').length === matching.filter(x => x.kind === 'response').length)) {
          if (!a.turn || !b.turn || sameTurn)
            uncertainMirrors = true;
          grouped.push(a);
          continue;
        }
        const canonical = a.kind === 'response' ? a : b;
        grouped.push({ ...canonical, start: a.start, end: b.end });
        i++;
        continue;
      }
      if (b && a.kind === 'call' && b.kind === 'output' && a.id === b.id) {
        const activity = a.message.activities![0]!;
        grouped.push({ ...a, end: b.end, message: { ...a.message, activities: [{ ...activity, ...(b.failed ? { status: 'failed' as const } : b.success ? { status: 'completed' as const } : {}), ...(b.detail ? { detail: b.detail } : {}) }] } });
        i++;
        continue;
      }
      grouped.push(a);
    }
    candidates = grouped;
    for (let i = 0; i < candidates.length; i++) {
      const a = candidates[i]!;
      for (let j = i + 1; j < candidates.length; j++) {
        const b = candidates[j]!;
        if (((a.kind === 'event' && b.kind === 'response') || (a.kind === 'response' && b.kind === 'event')) && a.message.role === b.message.role && a.bodyHash === b.bodyHash && (!a.turn || !b.turn || a.turn === b.turn))
          uncertainMirrors = true;
      }
    }
    if (page.mode === 'after' && c?.mark && candidates.length) {
      const m = c.mark;
      if (!validInt(m.start) || !validInt(m.end) || m.start >= m.end || m.end > c.pos || m.end - m.start > maxBytes || !['response', 'event'].includes(m.kind))
        throw new HistoryError('invalid_cursor');
      let previous: unknown;
      try {
        previous = JSON.parse((await read(m.start, m.end - m.start)).toString('utf8'));
      }
      catch {
        throw new HistoryError('cursor_expired');
      }
      if (!recordObject(previous) || !recordObject(previous.payload))
        throw new HistoryError('cursor_expired');
      const p = previous.payload;
      let priorRole: string | undefined;
      let priorContent = '';
      if (m.kind === 'response' && previous.type === 'response_item' && p.type === 'message' && (p.role === 'user' || p.role === 'assistant')) {
        priorRole = p.role;
        if (priorRole === 'user') {
          const blocks = typeof p.content === 'string' ? [p.content] : Array.isArray(p.content) ? p.content : [];
          priorContent = blocks.map((x: unknown) => extractTextFromContent([x])).filter((x: string) => x && !injected.test(x.trim())).join('\n\n');
        }
        else
          priorContent = extractTextFromContent(p.content, new Set(['output_text', 'text']));
      }
      else if (m.kind === 'event' && previous.type === 'event_msg' && ['user_message', 'agent_message'].includes(p.type)) {
        priorRole = p.type === 'user_message' ? 'user' : 'assistant';
        priorContent = typeof p.message === 'string' ? p.message : typeof p.text === 'string' ? p.text : extractTextFromContent(p.content);
      }
      if (!priorRole || !priorContent.trim())
        throw new HistoryError('cursor_expired');
      const priorHash = hash(priorRole + '\0' + priorContent.trim());
      for (let i = 0; i < candidates.length; i++) {
        const next = candidates[i]!;
        const opposite = (m.kind === 'response' && next.kind === 'event') || (m.kind === 'event' && next.kind === 'response');
        if (!opposite || priorHash !== next.bodyHash)
          continue;
        const sameIdentity = (next.id && typeof p.id === 'string' && next.id === p.id && (!m.turn || !next.turn || m.turn === next.turn)) || (!next.id && next.turn && m.turn === next.turn);
        if (sameIdentity) {
          candidates.splice(i, 1);
          break;
        }
        if (!m.turn || !next.turn || m.turn === next.turn || (m.turn.startsWith('o:') && next.turn.startsWith('i:')))
          uncertainMirrors = true;
      }
    }
    const selected = backward ? candidates.slice(-limit) : candidates.slice(0, limit);
    const extra = candidates.length > limit;
    const unscanned = backward ? start > 0 : end < size;
    if (!extra && unscanned && selected.length === 0)
      throw new HistoryError('scan_budget_exceeded');
    const prefixSize = c?.prefixSize ?? Math.min(4096, size);
    const prefix = c?.prefix ?? anchored(await read(0, prefixSize));
    const token = async (pos: number, edge: 'oldest' | 'newest' | 'empty', item?: Candidate) => encode({ v: 1, sid, generation, pos, extent, prefixSize, prefix, anchor: await digestAt(pos), seen: !!item || !!c?.seen, edge, ...(item && (item.kind === 'event' || item.kind === 'response') && item.bodyHash ? { mark: { kind: item.kind, start: item.recordStart, end: item.recordEnd, ...(item.turn ? { turn: item.turn } : {}) } } : {}) });
    const oldest = selected.length ? await token(selected[0]!.start, 'oldest') : null;
    const newest = selected.length ? await token(selected.at(-1)!.end, 'newest', selected.at(-1)) : page.cursor ?? await token(start + to, 'empty');
    const afterStat = await fd.stat();
    if (afterStat.dev !== stat.dev || afterStat.ino !== stat.ino || afterStat.size < size)
      throw new HistoryError('file_changed');
    return { messages: selected.map(x => x.message), pageInfo: { version: 1, oldestCursor: oldest, newestCursor: newest, hasOlder: backward ? (extra || unscanned) : !!c?.seen, hasNewer: backward ? page.mode === 'before' : (extra || unscanned), ...(uncertainMirrors ? { uncertainMirrors: true } : {}) } };
  }
  finally {
    await fd.close();
  }
}
