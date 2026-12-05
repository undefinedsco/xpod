import {
  booleanValue,
  extractExtension,
  extractText,
  type GatewayEvent,
  type GatewayEventSerializer,
  type GatewayMessage,
  type GatewayProtocolFrontend,
  type GatewayRequest,
  type GatewayStreamContext,
  type GatewayTerminalError,
  type GatewayUsage,
  mapGatewayUsageToAnthropic,
  normalizeContentParts,
  normalizeMessage,
  normalizeToolFromAnthropic,
  requireObject,
  stringOrUndefined,
  ToolArgumentTracker,
  unsupportedEvent,
  withGatewaySseEventName,
} from '../types';
import { GatewayProtocolError } from '../errors';

const MESSAGES_NORMALIZED_KEYS = [
  'model',
  'system',
  'messages',
  'tools',
  'stream',
  'max_tokens',
] as const;

const ANTHROPIC_STOP_REASONS = [
  'end_turn',
  'max_tokens',
  'stop_sequence',
  'tool_use',
  'pause_turn',
  'refusal',
] as const;

type AnthropicStopReason = typeof ANTHROPIC_STOP_REASONS[number];

export class MessagesFrontend implements GatewayProtocolFrontend {
  public readonly protocol = 'anthropic' as const;

  public parseRequest(body: unknown): GatewayRequest {
    const record = requireObject(body, 'Messages request');
    const thinking = record.thinking === undefined ? undefined : requireObject(record.thinking, 'Messages thinking');
    if (thinking && (typeof thinking.type !== 'string'
      || !['enabled', 'disabled', 'adaptive', 'between_tools'].includes(thinking.type))) {
      throw new GatewayProtocolError('Unsupported Messages thinking mode', {
        code: 'invalid_request', status: 400, details: { capability: 'thinking' },
      });
    }

    return {
      model: stringOrUndefined(record.model) ?? '',
      instructions: extractText(record.system),
      messages: Array.isArray(record.messages)
        ? record.messages.flatMap(normalizeAnthropicMessage)
        : [],
      tools: Array.isArray(record.tools)
        ? record.tools.map(normalizeToolFromAnthropic).filter((tool) => tool !== undefined)
        : [],
      reasoning: thinking?.type === 'enabled'
        ? {
            effort: thinking.budget_tokens === undefined ? undefined : String(thinking.budget_tokens),
          }
        : undefined,
      maxOutputTokens: numberOrUndefined(record.max_tokens),
      stream: booleanValue(record.stream),
      protocolExtensions: extractExtension(record, this.protocol, MESSAGES_NORMALIZED_KEYS),
    };
  }

  public createEventSerializer(context?: GatewayStreamContext): GatewayEventSerializer {
    return new MessagesEventSerializer(context?.model);
  }
}

function normalizeAnthropicMessage(message: unknown): GatewayMessage[] {
  if (!message || typeof message !== 'object' || Array.isArray(message)) return [];
  const record = message as Record<string, unknown>;
  const role = stringOrUndefined(record.role);
  const content = Array.isArray(record.content) ? record.content : undefined;
  if (!role || !content) {
    const normalized = normalizeMessage(message, 'anthropic');
    return normalized ? [normalized] : [];
  }

  const ordinaryContent = content.filter((part) => {
    if (!part || typeof part !== 'object') return true;
    const type = (part as Record<string, unknown>).type;
    return type !== 'tool_use' && type !== 'tool_result';
  });
  const messages: GatewayMessage[] = [];
  const normalizedContent = normalizeContentParts(ordinaryContent, 'anthropic');

  if (role === 'assistant') {
    const toolCalls = content.flatMap((part) => {
      if (!part || typeof part !== 'object') return [];
      const toolUse = part as Record<string, unknown>;
      if (toolUse.type !== 'tool_use') return [];
      const id = stringOrUndefined(toolUse.id);
      const name = stringOrUndefined(toolUse.name);
      if (!id || !name) return [];
      return [{
        id,
        type: 'function',
        function: {
          name,
          arguments: JSON.stringify(
            toolUse.input && typeof toolUse.input === 'object' ? toolUse.input : {},
          ),
        },
      }];
    });
    const signedContent = readSignedAssistantContent(content);
    messages.push({
      role: 'assistant',
      content: normalizedContent,
      ...(toolCalls.length > 0 || signedContent ? { protocolExtensions: {
        ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
        ...(signedContent ? { anthropic_signed_content: signedContent } : {}),
      } } : {}),
    });
    return messages;
  }

  if (role === 'user') {
    let ordinaryContentChunk: unknown[] = [];
    const flushOrdinaryContent = (): void => {
      const chunk = normalizeContentParts(ordinaryContentChunk, 'anthropic');
      if (chunk.length > 0) {
        messages.push({ role: 'user', content: chunk });
      }
      ordinaryContentChunk = [];
    };

    for (const part of content) {
      if (!part || typeof part !== 'object') {
        ordinaryContentChunk.push(part);
        continue;
      }
      const toolResult = part as Record<string, unknown>;
      if (toolResult.type !== 'tool_result') {
        ordinaryContentChunk.push(part);
        continue;
      }
      const callId = stringOrUndefined(toolResult.tool_use_id);
      if (!callId) continue;
      flushOrdinaryContent();
      messages.push({
        role: 'tool',
        toolCallId: callId,
        content: normalizeContentParts(toolResult.content, 'anthropic'),
        ...(typeof toolResult.is_error === 'boolean' ? { protocolExtensions: { is_error: toolResult.is_error } } : {}),
      });
    }
    flushOrdinaryContent();
    return messages;
  }

  if (normalizedContent.length > 0) {
    messages.push({ role: role as GatewayMessage['role'], content: normalizedContent });
  }
  return messages;
}

function readSignedAssistantContent(content: unknown[]): Record<string, unknown>[] | undefined {
  const hasSignedThinking = content.some(part => part && typeof part === 'object'
    && ['thinking', 'redacted_thinking'].includes((part as { type?: string }).type ?? ''));
  if (!hasSignedThinking) return undefined;

  // Native signed blocks must go back unchanged and in their original order.
  return content.map(part => {
    const block = requireObject(part, 'Messages signed assistant block');
    if (
      (block.type === 'thinking' && typeof block.thinking === 'string' && typeof block.signature === 'string')
      || (block.type === 'redacted_thinking' && typeof block.data === 'string')
      || (block.type === 'text' && typeof block.text === 'string')
      || (block.type === 'tool_use' && typeof block.id === 'string' && typeof block.name === 'string'
        && block.input && typeof block.input === 'object' && !Array.isArray(block.input))
    ) return block;
    throw new GatewayProtocolError('Unsupported block in Messages signed assistant content', {
      code: 'invalid_request', status: 400, details: { capability: 'signedThinking' },
    });
  });
}

function numberOrUndefined(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

/**
 * Messages owns a named SSE frame lifecycle: message_start, one start/delta/stop
 * sequence per content block, one terminal message_delta carrying the public
 * stop reason and exact usage, then message_stop. Block indexes are allocated
 * here, so text, thinking and every distinct tool call occupy disjoint
 * positions even when provider events interleave.
 */
class MessagesEventSerializer implements GatewayEventSerializer {
  /**
   * Anthropic clients terminate on message_stop. The OpenAI-only `[DONE]`
   * sentinel is not a Messages frame and must not follow it.
   */
  public readonly doneMarker = false;

  private readonly toolArguments = new ToolArgumentTracker();
  private readonly toolBlocks = new Map<string, number>();
  private readonly model: string;
  private messageId = 'msg_0';
  private messageStarted = false;
  private finished = false;
  private nextBlockIndex = 0;
  private textBlock: number | undefined;
  private activeThinking: { key: string; index: number } | undefined;
  private usage: GatewayUsage | undefined;

  public constructor(model: string | undefined) {
    this.model = typeof model === 'string' && model.trim() ? model.trim() : 'unknown';
  }

  public serializeEvent(event: GatewayEvent): Record<string, unknown> | Record<string, unknown>[] {
    if (event.type === 'response.started') {
      if (this.messageStarted && !this.finished) {
        // A duplicate start mid-message would violate the Messages event order
        // the SDK enforces; the first envelope is authoritative.
        return [];
      }
      this.reset();
      this.messageStarted = true;
      this.messageId = event.id.trim() || 'msg_0';
      return this.messageStart();
    }

    if (this.finished) {
      // A late provider event cannot reopen a terminated message. Usage after
      // the terminal message_delta would fabricate a second usage record, and
      // `ping` is the only Messages record that carries no message state.
      return event.type === 'usage' ? [] : this.named({ type: 'ping' }, 'ping');
    }

    switch (event.type) {
      case 'text.delta':
        return this.textDelta(event.text);
      case 'reasoning.delta':
        return this.thinkingDelta(event.text, event.blockIndex);
      case 'reasoning.signature':
        return this.thinkingSignature(event.signature, event.blockIndex);
      case 'tool.started':
        return this.toolStarted(event.callId, event.name);
      case 'tool.arguments.delta':
        return this.toolArgumentsDelta(event.callId, event.delta);
      case 'tool.completed':
        return this.toolCompleted(event.callId);
      case 'usage':
        this.usage = event.usage;
        // Messages reports usage on the terminal message_delta, never standalone.
        return [];
      case 'response.completed':
        return this.complete(event.finishReason);
      default:
        return unsupportedEvent(event);
    }
  }

  public serializeError(error: GatewayTerminalError): Record<string, unknown> {
    return this.named({
      type: 'error',
      error: {
        type: anthropicErrorType(error.status),
        message: boundedErrorMessage(error.message),
      },
    }, 'error');
  }

  private messageStart(): Record<string, unknown> {
    return this.named({
      type: 'message_start',
      message: {
        id: this.messageId,
        type: 'message',
        role: 'assistant',
        model: this.model,
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 0, output_tokens: 0 },
      },
    }, 'message_start');
  }

  private ensureStarted(frames: Record<string, unknown>[]): void {
    if (this.messageStarted) return;
    this.messageStarted = true;
    frames.push(this.messageStart());
  }

  private textDelta(text: string): Record<string, unknown>[] {
    const frames: Record<string, unknown>[] = [];
    this.ensureStarted(frames);
    if (this.textBlock === undefined) {
      frames.push(...this.closeThinkingBlock());
      this.textBlock = this.nextBlockIndex++;
      frames.push(this.named({
        type: 'content_block_start',
        index: this.textBlock,
        content_block: { type: 'text', text: '' },
      }, 'content_block_start'));
    }
    frames.push(this.named({
      type: 'content_block_delta',
      index: this.textBlock,
      delta: { type: 'text_delta', text },
    }, 'content_block_delta'));
    return frames;
  }

  private thinkingDelta(thinking: string, blockIndex?: number): Record<string, unknown>[] {
    const frames: Record<string, unknown>[] = [];
    this.ensureStarted(frames);
    const index = this.ensureThinkingBlock(frames, blockIndex);
    frames.push(this.named({
      type: 'content_block_delta',
      index,
      delta: { type: 'thinking_delta', thinking },
    }, 'content_block_delta'));
    return frames;
  }

  private thinkingSignature(signature: string, blockIndex?: number): Record<string, unknown>[] {
    const frames: Record<string, unknown>[] = [];
    this.ensureStarted(frames);
    const index = this.ensureThinkingBlock(frames, blockIndex);
    frames.push(this.named({
      type: 'content_block_delta',
      index,
      delta: { type: 'signature_delta', signature },
    }, 'content_block_delta'));
    return frames;
  }

  /**
   * Normalized thinking events carry the provider's native block identity when
   * the runtime exposes one. Consecutive independently signed thinking blocks
   * therefore open their own Messages content block instead of sharing index 0.
   * Events without identity keep the original single-block behavior.
   */
  private ensureThinkingBlock(frames: Record<string, unknown>[], blockIndex: number | undefined): number {
    // No identity is the legacy contract: keep extending the open thinking
    // block rather than inventing a boundary from event order.
    if (blockIndex === undefined && this.activeThinking) return this.activeThinking.index;
    const key = blockIndex === undefined ? '' : String(blockIndex);
    if (this.activeThinking?.key === key) return this.activeThinking.index;
    frames.push(...this.closeTextBlock());
    frames.push(...this.closeThinkingBlock());
    const index = this.nextBlockIndex++;
    this.activeThinking = { key, index };
    frames.push(this.named({
      type: 'content_block_start',
      index,
      content_block: { type: 'thinking', thinking: '', signature: '' },
    }, 'content_block_start'));
    return index;
  }

  private toolStarted(callId: string, name: string): Record<string, unknown>[] {
    const frames: Record<string, unknown>[] = [];
    this.ensureStarted(frames);
    frames.push(...this.closeNarrative());
    // The tracker validates completed argument JSON; block indexes are owned by
    // this serializer, so a tool call never collides with a narrative block.
    this.toolArguments.start(callId);
    const index = this.nextBlockIndex++;
    this.toolBlocks.set(callId, index);
    frames.push(this.named({
      type: 'content_block_start',
      index,
      content_block: { type: 'tool_use', id: callId, name, input: {} },
    }, 'content_block_start'));
    return frames;
  }

  private toolArgumentsDelta(callId: string, delta: string): Record<string, unknown>[] {
    const frames: Record<string, unknown>[] = [];
    this.ensureStarted(frames);
    this.toolArguments.append(callId, delta);
    frames.push(this.named({
      type: 'content_block_delta',
      index: this.requireToolBlock(callId),
      delta: { type: 'input_json_delta', partial_json: delta },
    }, 'content_block_delta'));
    return frames;
  }

  private toolCompleted(callId: string): Record<string, unknown>[] {
    const frames: Record<string, unknown>[] = [];
    this.ensureStarted(frames);
    const index = this.requireToolBlock(callId);
    this.toolArguments.complete(callId);
    this.toolBlocks.delete(callId);
    frames.push(this.named({ type: 'content_block_stop', index }, 'content_block_stop'));
    return frames;
  }

  private complete(finishReason: string): Record<string, unknown>[] {
    const frames: Record<string, unknown>[] = [];
    this.ensureStarted(frames);
    frames.push(...this.closeNarrative());
    for (const [callId, index] of [...this.toolBlocks]) {
      // A provider may end on an unclosed tool block. Validate its accumulated
      // arguments here so incomplete JSON cannot be reported as a finished call.
      this.toolArguments.complete(callId);
      this.toolBlocks.delete(callId);
      frames.push(this.named({ type: 'content_block_stop', index }, 'content_block_stop'));
    }
    frames.push(this.named({
      type: 'message_delta',
      delta: { stop_reason: mapAnthropicStopReason(finishReason), stop_sequence: null },
      usage: this.terminalUsage(),
    }, 'message_delta'));
    frames.push(this.named({ type: 'message_stop' }, 'message_stop'));
    this.finished = true;
    return frames;
  }

  private terminalUsage(): Record<string, unknown> {
    const mapped = mapGatewayUsageToAnthropic(this.usage ?? {});
    const usage: Record<string, unknown> = {
      input_tokens: typeof mapped.input_tokens === 'number' ? mapped.input_tokens : 0,
      output_tokens: typeof mapped.output_tokens === 'number' ? mapped.output_tokens : 0,
    };
    if (typeof mapped.cache_read_input_tokens === 'number') {
      usage.cache_read_input_tokens = mapped.cache_read_input_tokens;
    }
    if (typeof mapped.cache_creation_input_tokens === 'number') {
      usage.cache_creation_input_tokens = mapped.cache_creation_input_tokens;
    }
    return usage;
  }

  private closeNarrative(): Record<string, unknown>[] {
    return [...this.closeTextBlock(), ...this.closeThinkingBlock()];
  }

  private closeTextBlock(): Record<string, unknown>[] {
    if (this.textBlock === undefined) return [];
    const index = this.textBlock;
    this.textBlock = undefined;
    return [this.named({ type: 'content_block_stop', index }, 'content_block_stop')];
  }

  private closeThinkingBlock(): Record<string, unknown>[] {
    if (this.activeThinking === undefined) return [];
    const index = this.activeThinking.index;
    this.activeThinking = undefined;
    return [this.named({ type: 'content_block_stop', index }, 'content_block_stop')];
  }

  private requireToolBlock(callId: string): number {
    const index = this.toolBlocks.get(callId);
    if (index === undefined) {
      throw new GatewayProtocolError('Tool event received before tool start', {
        code: 'invalid_tool_arguments',
        status: 400,
        details: { callId },
      });
    }
    return index;
  }

  private named(value: Record<string, unknown>, eventName: string): Record<string, unknown> {
    return withGatewaySseEventName(value, eventName);
  }

  private reset(): void {
    this.toolArguments.reset();
    this.toolBlocks.clear();
    this.messageId = 'msg_0';
    this.messageStarted = false;
    this.finished = false;
    this.nextBlockIndex = 0;
    this.textBlock = undefined;
    this.activeThinking = undefined;
    this.usage = undefined;
  }
}

function mapAnthropicStopReason(finishReason: string): AnthropicStopReason {
  const normalized = finishReason.trim().toLowerCase();
  if (
    normalized === 'tool_calls'
    || normalized === 'function_call'
    || normalized === 'tooluse'
    || normalized === 'tool_use'
  ) {
    return 'tool_use';
  }
  if (
    normalized === 'stop'
    || normalized === 'completed'
    || normalized === 'end_turn'
    || normalized === 'endturn'
  ) {
    return 'end_turn';
  }
  if (normalized === 'length' || normalized === 'max_tokens') {
    return 'max_tokens';
  }
  if (normalized === 'content_filter' || normalized === 'refusal') {
    return 'refusal';
  }
  if (normalized === 'stop_sequence') {
    return 'stop_sequence';
  }
  if (normalized === 'pause_turn') {
    return 'pause_turn';
  }
  throw new GatewayProtocolError(`Unsupported stop reason for Messages: ${finishReason}`, {
    code: 'unsupported_protocol_event',
    status: 500,
    details: { protocol: 'anthropic' },
  });
}

function anthropicErrorType(status: number): string {
  if (status === 400) return 'invalid_request_error';
  if (status === 401) return 'authentication_error';
  if (status === 403) return 'permission_error';
  if (status === 404) return 'not_found_error';
  if (status === 413) return 'request_too_large';
  if (status === 429) return 'rate_limit_error';
  if (status === 503 || status === 529) return 'overloaded_error';
  return 'api_error';
}

function boundedErrorMessage(message: string): string {
  const visible = message.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/gu, ' ').trim();
  const fallback = visible || 'Provider stream failed';
  return fallback.length <= 512 ? fallback : `${fallback.slice(0, 509)}...`;
}
