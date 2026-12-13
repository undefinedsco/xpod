/**
 * Display-only reduction of a negotiated ACP `session/load` replay.
 *
 * The native agent is the sole owner of durable session history. Xpod never
 * stores a second copy: the reducer below keeps one bounded, in-memory
 * snapshot for the duration of a single read and hands back frozen display
 * items. Nothing in this module writes SQLite, files, a cache, the Pod or a
 * ChatKit Thread/Message.
 *
 * Only benign conversation text (user and assistant) and bounded tool labels
 * are displayable. Raw reasoning/thoughts, tool arguments, tool output, file
 * locations, commands, usage and permission payloads are ignored entirely, so
 * a replay can never be re-executed or shown as private content.
 */

import type { AgentRuntimeFailureReason } from './AgentRuntimeTypes';

/** Display-only historical item. No variant is executable. */
export type AcpSessionHistoryItem =
  | {
    readonly kind: 'user_text';
    readonly text: string;
  }
  | {
    readonly kind: 'agent_text';
    readonly text: string;
  }
  | {
    readonly kind: 'tool';
    /** Opaque ACP tool call id; display correlation only. */
    readonly toolCallId: string;
    readonly title?: string;
    readonly toolKind?: string;
    readonly status?: string;
  };

/**
 * Result of an explicit history read.
 *
 * - `complete`: the client replayed the whole session.
 * - `truncated`: the client replayed the session but the display bound dropped
 *   the remainder.
 * - `unsupported`: the negotiated capability has no replayed history (for
 *   example `session/resume` only).
 * - `missing`: no exact live native binding exists for this attempt.
 * - `unavailable`: the binding exists but the client could not replay it (for
 *   example the session was deleted) or the read was interrupted.
 *
 * Only `complete` and `truncated` carry items; every other status has none.
 *
 * `failureReason` is the allowlisted typed cause already persisted for this
 * exact accepted Run attempt. It is a historical fact about that attempt, not
 * the current vendor account status, and it is absent unless the exact attempt
 * failed for that typed reason.
 */
export interface AcpSessionHistoryReadResult {
  readonly status: 'complete' | 'truncated' | 'unsupported' | 'missing' | 'unavailable';
  readonly items: readonly AcpSessionHistoryItem[];
  readonly reason?: string;
  readonly failureReason?: AgentRuntimeFailureReason;
}

export interface AcpSessionHistoryLimits {
  /** Hard cap on admitted items for one read. */
  maxItems: number;
  /** Hard cap on estimated JSON bytes for one read. */
  maxBytes: number;
  /** Per-message text cap; longer text is cut and the result marked truncated. */
  maxTextBytes: number;
}

export const ACP_SESSION_HISTORY_LIMITS: Readonly<AcpSessionHistoryLimits> = Object.freeze({
  maxItems: 512,
  maxBytes: 512 * 1024,
  maxTextBytes: 32 * 1024,
});

type MutableTextItem = { kind: 'user_text' | 'agent_text'; text: string; cut: boolean; messageId?: string };

const MAX_TOOL_ID_LENGTH = 256;
const MAX_TOOL_LABEL_LENGTH = 256;
const MAX_TOOL_KIND_LENGTH = 64;
const MAX_TOOL_STATUS_LENGTH = 64;
export const acpHistoryToolStatuses: ReadonlySet<string> = new Set(['pending', 'in_progress', 'completed', 'failed']);

/**
 * One negotiated `session/load` replay.
 *
 * The reducer is created before the load request is written, so no replayed
 * notification can race it. It is sealed by `complete()`/`fail()`; anything
 * arriving afterwards is dropped. Updates for another session id, or of a kind
 * that is not displayable history, are ignored.
 */
export class AcpSessionHistoryReplay {
  private readonly limits: AcpSessionHistoryLimits;
  private readonly messageIds = new Set<string>();
  private readonly toolIndexes = new Map<string, number>();
  private readonly items: Array<MutableTextItem | Extract<AcpSessionHistoryItem, { kind: 'tool' }>> = [];
  private bytes = 0;
  private sealed = false;
  private truncated = false;
  private failed = false;

  public constructor(
    private readonly sessionId: string,
    options: { limits?: Partial<AcpSessionHistoryLimits> } = {},
  ) {
    this.limits = { ...ACP_SESSION_HISTORY_LIMITS, ...options.limits };
  }

  /**
   * True when a live `session/update` repeats a message already delivered as
   * history. The live turn drops it instead of re-projecting history as new
   * assistant output.
   */
  public isReplayedLiveUpdate(update: unknown): boolean {
    if (!update || typeof update !== 'object' || Array.isArray(update)) return false;
    const messageId = (update as Record<string, unknown>).messageId;
    return typeof messageId === 'string' && this.messageIds.has(messageId);
  }

  /**
   * Admit one agent -> client notification. Only `session/update` frames for
   * this exact session become display history.
   */
  public accept(method: string, params: unknown): void {
    if (this.sealed || this.failed || method !== 'session/update') return;
    if (!params || typeof params !== 'object' || Array.isArray(params)) return;
    const frame = params as { sessionId?: unknown; update?: unknown };
    if (frame.sessionId !== this.sessionId) return;
    const update = frame.update;
    if (!update || typeof update !== 'object' || Array.isArray(update)) return;
    const value = update as Record<string, unknown>;
    const kind = value.sessionUpdate;
    if (kind === 'user_message_chunk' || kind === 'agent_message_chunk') {
      this.acceptText(kind === 'user_message_chunk' ? 'user_text' : 'agent_text', value);
      return;
    }
    if (kind === 'tool_call') this.acceptTool(value);
    if (kind === 'tool_call_update') this.updateToolStatus(value);
    // Thoughts, plans, command/mode/config/usage updates and anything unknown
    // are deliberately not display history for the generic reader.
  }

  /** The negotiated load completed; seals the bounded snapshot. */
  public complete(): void {
    if (this.sealed || this.failed) return;
    this.sealed = true;
  }

  /**
   * Seal a live turn's replay without retaining its display text.
   *
   * A live turn only needs the replayed message ids, so it can keep dropping a
   * late copy of an already displayed message from the live stream. The text is
   * dropped here instead of living for the rest of the turn.
   */
  public sealForLiveTurn(): void {
    if (this.failed) return;
    this.sealed = true;
    this.items.length = 0;
    this.bytes = 0;
    this.truncated = false;
  }

  /** The negotiated load failed; every partial item is discarded. */
  public fail(): void {
    if (this.failed) return;
    this.failed = true;
    this.items.length = 0;
    this.bytes = 0;
  }

  /** Frozen display snapshot. Items exist only for a completed/truncated replay. */
  public snapshot(): {
    readonly status: 'collecting' | 'complete' | 'truncated' | 'failed';
    readonly items: readonly AcpSessionHistoryItem[];
  } {
    if (this.failed) return Object.freeze({ status: 'failed' as const, items: Object.freeze([]) });
    if (!this.sealed) return Object.freeze({ status: 'collecting' as const, items: Object.freeze([]) });
    const items = this.items.map((item): AcpSessionHistoryItem => Object.freeze(
      item.kind === 'tool'
        ? {
          kind: 'tool', toolCallId: item.toolCallId,
          ...(item.title ? { title: item.title } : {}),
          ...(item.toolKind ? { toolKind: item.toolKind } : {}),
          ...(item.status ? { status: item.status } : {}),
        }
        : { kind: item.kind, text: item.text },
    ));
    return Object.freeze({
      status: this.truncated ? 'truncated' as const : 'complete' as const,
      items: Object.freeze(items),
    });
  }

  private acceptText(kind: 'user_text' | 'agent_text', value: Record<string, unknown>): void {
    const text = contentText(value.content);
    if (!text) return;
    const messageId = typeof value.messageId === 'string' && value.messageId.length <= 512
      ? value.messageId
      : undefined;
    if (messageId && this.messageIds.size < this.limits.maxItems) this.messageIds.add(messageId);
    // Agents may split one message into chunks or emit consecutive messages
    // from one speaker. Preserve the boundary when the agent supplies an id.
    const previous = this.items[this.items.length - 1];
    if (previous && previous.kind === kind && previous.messageId === messageId) {
      this.appendText(previous, text);
      return;
    }
    if (!this.admit(estimateItemBytes({ kind, text: '' }))) return;
    const item: MutableTextItem = { kind, text: '', cut: false, messageId };
    this.items.push(item);
    this.appendText(item, text);
  }

  private appendText(item: MutableTextItem, text: string): void {
    if (item.cut) return;
    const remaining = this.limits.maxTextBytes - Buffer.byteLength(item.text, 'utf8');
    if (remaining <= 0) {
      item.cut = true;
      this.truncated = true;
      return;
    }
    const piece = truncateUtf8(text, remaining);
    // Escaped control characters may cost more than one byte in the JSON
    // response. Charge every chunk, including additions to an existing item.
    const bytes = Buffer.byteLength(JSON.stringify(piece.text), 'utf8') - 2;
    const available = this.limits.maxBytes - this.bytes;
    if (bytes > available) {
      let used = 0;
      let end = 0;
      for (const character of piece.text) {
        const cost = Buffer.byteLength(JSON.stringify(character), 'utf8') - 2;
        if (used + cost > available) break;
        used += cost;
        end += character.length;
      }
      item.text += piece.text.slice(0, end);
      this.bytes += used;
      item.cut = true;
      this.truncated = true;
      return;
    }
    this.bytes += bytes;
    if (piece.cut) this.truncated = true;
    item.text += piece.text;
    if (piece.cut) item.cut = true;
  }

  private acceptTool(value: Record<string, unknown>): void {
    const toolCallId = value.toolCallId;
    if (typeof toolCallId !== 'string' || !toolCallId || this.toolIndexes.has(toolCallId)) return;
    if (Buffer.byteLength(toolCallId) > MAX_TOOL_ID_LENGTH) {
      this.truncated = true;
      return;
    }
    // Deliberately omit rawInput/rawOutput/content/locations: display history
    // never carries tool arguments, results or file paths.
    const item: Extract<AcpSessionHistoryItem, { kind: 'tool' }> = {
      kind: 'tool',
      toolCallId,
      ...(typeof value.title === 'string' ? { title: truncateUtf8(value.title, MAX_TOOL_LABEL_LENGTH).text } : {}),
      ...(typeof value.kind === 'string' ? { toolKind: truncateUtf8(value.kind, MAX_TOOL_KIND_LENGTH).text } : {}),
      ...(typeof value.status === 'string' ? { status: truncateUtf8(value.status, MAX_TOOL_STATUS_LENGTH).text } : {}),
    };
    if (!this.admit(estimateItemBytes(item))) return;
    this.toolIndexes.set(toolCallId, this.items.length);
    this.items.push(item);
  }

  private updateToolStatus({ toolCallId, status }: Record<string, unknown>): void {
    if (typeof toolCallId !== 'string' || typeof status !== 'string' || !acpHistoryToolStatuses.has(status)) return;
    const index = this.toolIndexes.get(toolCallId);
    if (index === undefined) return;
    const previous = this.items[index];
    if (previous.kind !== 'tool' || previous.status === status) return;
    const next = { ...previous, status };
    const difference = estimateItemBytes(next) - estimateItemBytes(previous);
    if (this.bytes + difference > this.limits.maxBytes) {
      this.truncated = true;
      return;
    }
    this.items[index] = next;
    this.bytes += difference;
  }

  private admit(bytes: number): boolean {
    if (this.items.length >= this.limits.maxItems || this.bytes + bytes > this.limits.maxBytes) {
      this.truncated = true;
      return false;
    }
    this.bytes += bytes;
    return true;
  }
}

/**
 * Extract live assistant text exactly like the runtime's previous helper.
 *
 * Legacy agents may omit `sessionUpdate`; official agents send
 * `agent_message_chunk`. Replay-only kinds (`user_message_chunk`,
 * `agent_thought_chunk`) never become live assistant text.
 */
export function acpAgentMessageText(update: any): string | undefined {
  if (!update) return undefined;
  if (typeof update === 'string') return update;

  if (typeof update.sessionUpdate === 'string' && update.sessionUpdate !== 'agent_message_chunk') {
    return undefined;
  }
  const officialContent = update.content;
  if (officialContent && typeof officialContent === 'object' && officialContent.type === 'text') {
    if (typeof officialContent.text === 'string') return officialContent.text;
  }

  if (typeof update.delta === 'string') return update.delta;
  if (typeof update.text === 'string') return update.text;

  const content = update.content?.content ?? update.content;
  if (typeof content === 'string') return content;
  if (content && typeof content === 'object') {
    if (typeof content.text === 'string') return content.text;
    if (Array.isArray(content)) {
      const parts = content
        .map((part: any) => (part && typeof part === 'object' ? part.text : undefined))
        .filter((text: any) => typeof text === 'string');
      if (parts.length) return parts.join('');
    }
  }

  const message = update.message ?? update.item ?? update.assistant_message;
  if (message && typeof message === 'object') {
    const msgContent = message.content?.content ?? message.content;
    if (typeof msgContent === 'string') return msgContent;
    if (Array.isArray(msgContent)) {
      const parts = msgContent
        .map((part: any) => {
          if (!part || typeof part !== 'object') return undefined;
          if (typeof part.text === 'string') return part.text;
          if (typeof part.delta === 'string') return part.delta;
          return undefined;
        })
        .filter((text: any) => typeof text === 'string');
      if (parts.length) return parts.join('');
    }
  }

  return undefined;
}

/** Text carried by a replay content chunk, if it is plain text. */
function contentText(content: unknown): string | undefined {
  if (typeof content === 'string') return content;
  if (!content || typeof content !== 'object' || Array.isArray(content)) return undefined;
  const value = content as Record<string, unknown>;
  return value.type === 'text' && typeof value.text === 'string' ? value.text : undefined;
}

/** Cut a UTF-8 string without splitting a code point. */
function truncateUtf8(text: string, maxBytes: number): { text: string; cut: boolean } {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return { text, cut: false };
  const raw = Buffer.from(text, 'utf8');
  let end = Math.max(0, maxBytes);
  while (end > 0 && (raw[end] & 0xc0) === 0x80) end--;
  return { text: raw.toString('utf8', 0, end), cut: true };
}

function estimateItemBytes(item: AcpSessionHistoryItem): number {
  return Buffer.byteLength(JSON.stringify(item), 'utf8');
}
