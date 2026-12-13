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
  mapGatewayFinishReasonToChat,
  mapGatewayUsageToChatCompletions,
  normalizeMessage,
  normalizeToolFromChat,
  requireObject,
  stringOrUndefined,
  ToolArgumentTracker,
  unsupportedEvent,
} from '../types';

const CHAT_COMPLETIONS_NORMALIZED_KEYS = [
  'model',
  'messages',
  'tools',
  'reasoning_effort',
  'max_tokens',
  'max_completion_tokens',
  'stream',
  'stream_options',
] as const;

export class ChatCompletionsFrontend implements GatewayProtocolFrontend {
  public readonly protocol = 'chatCompletions' as const;

  public parseRequest(body: unknown): GatewayRequest {
    const record = requireObject(body, 'Chat Completions request');
    const normalizedMessages = Array.isArray(record.messages)
      ? record.messages.map(normalizeChatMessage).filter((message) => message !== undefined)
      : [];
    const instructions = normalizedMessages
      .filter((message) => message.role === 'system' || message.role === 'developer')
      .map((message) => extractText(message.content.map((part) => part.type === 'text' ? { text: part.text } : undefined)))
      .filter((item): item is string => !!item)
      .join('\n');
    const messages = normalizedMessages
      .filter((message): message is GatewayMessage => message.role !== 'system' && message.role !== 'developer');

    const streamOptions = record.stream_options && typeof record.stream_options === 'object'
      ? record.stream_options as Record<string, unknown>
      : undefined;

    return {
      model: stringOrUndefined(record.model) ?? '',
      instructions: instructions || undefined,
      messages,
      tools: Array.isArray(record.tools)
        ? record.tools.map(normalizeToolFromChat).filter((tool) => tool !== undefined)
        : [],
      reasoning: record.reasoning_effort === undefined
        ? undefined
        : { effort: String(record.reasoning_effort) },
      maxOutputTokens: numberOrUndefined(record.max_completion_tokens) ?? numberOrUndefined(record.max_tokens),
      stream: booleanValue(record.stream),
      includeUsage: streamOptions?.include_usage === true,
      protocolExtensions: extractExtension(record, this.protocol, CHAT_COMPLETIONS_NORMALIZED_KEYS),
    };
  }

  public createEventSerializer(context?: GatewayStreamContext): GatewayEventSerializer {
    return new ChatCompletionsEventSerializer(context?.model, context?.includeUsage === true);
  }
}

function normalizeChatMessage(message: unknown): GatewayMessage | undefined {
  const normalized = normalizeMessage(message, 'chatCompletions');
  if (!normalized || normalized.role !== 'assistant' || !message || typeof message !== 'object') {
    return normalized;
  }
  const toolCalls = Array.isArray((message as Record<string, unknown>).tool_calls)
    ? (message as Record<string, unknown>).tool_calls as unknown[]
    : [];
  const normalizedToolCalls = toolCalls.flatMap((value) => {
    if (!value || typeof value !== 'object') return [];
    const toolCall = value as Record<string, unknown>;
    const fn = toolCall.function;
    if (!fn || typeof fn !== 'object') return [];
    const functionCall = fn as Record<string, unknown>;
    const id = stringOrUndefined(toolCall.id);
    const name = stringOrUndefined(functionCall.name);
    if (!id || !name) return [];
    return [{
      id,
      type: 'function',
      function: {
        name,
        arguments: stringOrUndefined(functionCall.arguments) ?? '{}',
      },
    }];
  });
  return normalizedToolCalls.length > 0
    ? {
        ...normalized,
        content: normalized.content.every((part) => part.type === 'text' && part.text === '')
          ? []
          : normalized.content,
        protocolExtensions: { tool_calls: normalizedToolCalls },
      }
    : normalized;
}

function numberOrUndefined(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

/**
 * Canonical Chat Completions chunk stream. Every frame is a complete
 * `chat.completion.chunk` envelope, including the usage-only frame, because the
 * official SDK reads `chunk.choices` unconditionally. Choice and tool indexes
 * are numeric and stable; terminal reasons are the public enum only.
 */
class ChatCompletionsEventSerializer implements GatewayEventSerializer {
  private readonly toolArguments = new ToolArgumentTracker();
  private readonly model: string;
  private readonly includeUsage: boolean;
  private responseId = 'chatcmpl_0';
  private created = Math.floor(Date.now() / 1000);
  private started = false;
  private usage: Record<string, unknown> | undefined;

  public constructor(model: string | undefined, includeUsage: boolean) {
    this.model = typeof model === 'string' && model.trim() ? model.trim() : 'unknown';
    this.includeUsage = includeUsage;
  }

  public serializeEvent(event: GatewayEvent): Record<string, unknown> | Record<string, unknown>[] {
    switch (event.type) {
      case 'response.started':
        this.reset();
        this.responseId = event.id.trim() || 'chatcmpl_0';
        this.started = true;
        return this.chunk({ delta: { role: 'assistant' } });
      case 'text.delta':
        return [...this.ensureStarted(), this.chunk({ delta: { content: event.text } })];
      case 'reasoning.delta':
        return [...this.ensureStarted(), this.chunk({ delta: { reasoning_content: event.text } })];
      case 'reasoning.signature':
        return [...this.ensureStarted(), this.chunk({ delta: { reasoning_signature: event.signature } })];
      case 'tool.started': {
        const frames = this.ensureStarted();
        const index = this.toolArguments.start(event.callId);
        frames.push(this.chunk({
          delta: {
            tool_calls: [{
              index,
              id: event.callId,
              type: 'function',
              function: { name: event.name, arguments: '' },
            }],
          },
        }));
        return frames;
      }
      case 'tool.arguments.delta': {
        const frames = this.ensureStarted();
        const index = this.toolArguments.append(event.callId, event.delta);
        frames.push(this.chunk({
          delta: {
            tool_calls: [{
              index,
              function: { arguments: event.delta },
            }],
          },
        }));
        return frames;
      }
      case 'tool.completed':
        this.toolArguments.complete(event.callId);
        // The arguments already streamed; no extra empty frame is required.
        return [];
      case 'usage':
        this.usage = mapGatewayUsageToChatCompletions(event.usage);
        // Usage is reported on the trailing metrics frame, after the finish
        // chunk, exactly once and only when the caller asked for it.
        return [];
      case 'response.completed':
        return this.complete(event.finishReason);
      default:
        return unsupportedEvent(event);
    }
  }

  private complete(finishReason: string): Record<string, unknown>[] {
    // A terminal-only stream still needs the assistant role and a public finish
    // reason, otherwise the official accumulator rejects the completion.
    const frames = this.ensureStarted();
    const publicFinishReason = mapGatewayFinishReasonToChat(finishReason);
    this.toolArguments.reset();
    frames.push(this.chunk({ delta: {}, finishReason: publicFinishReason }));
    if (this.includeUsage) {
      // The usage-only chunk is part of the canonical contract only when the
      // caller opted in; it still carries a valid (empty) choice list.
      frames.push(this.usageChunk());
    }
    return frames;
  }

  private ensureStarted(): Record<string, unknown>[] {
    if (this.started) return [];
    this.started = true;
    return [this.chunk({ delta: { role: 'assistant' } })];
  }

  private usageChunk(): Record<string, unknown> {
    return {
      id: this.responseId,
      object: 'chat.completion.chunk',
      created: this.created,
      model: this.model,
      choices: [],
      usage: this.usage ?? mapGatewayUsageToChatCompletions({}),
    };
  }

  private chunk(choice: {
    delta: Record<string, unknown>;
    finishReason?: string;
  }): Record<string, unknown> {
    return {
      id: this.responseId,
      object: 'chat.completion.chunk',
      created: this.created,
      model: this.model,
      choices: [{
        index: 0,
        delta: choice.delta,
        logprobs: null,
        finish_reason: choice.finishReason ?? null,
      }],
    };
  }

  private reset(): void {
    this.toolArguments.reset();
    this.responseId = 'chatcmpl_0';
    this.created = Math.floor(Date.now() / 1000);
    this.started = false;
    this.usage = undefined;
  }
}
