import {
  booleanValue,
  extractExtension,
  type GatewayEvent,
  type GatewayEventSerializer,
  type GatewayProtocolFrontend,
  type GatewayRequest,
  type GatewayStreamContext,
  mapGatewayTerminalToResponses,
  mapGatewayUsageToOpenAi,
  normalizeContentParts,
  normalizeMessage,
  normalizeToolFromResponses,
  requireObject,
  stringOrUndefined,
  ToolArgumentTracker,
  unsupportedEvent,
} from '../types';
import { GatewayProtocolError } from '../errors';

const RESPONSES_WIRE_FIELDS = [
  'instructions',
  'input',
  'tools',
  'reasoning',
  'max_output_tokens',
  'previous_response_id',
] as const;

const RESPONSES_NORMALIZED_KEYS = ['model', ...RESPONSES_WIRE_FIELDS, 'stream'] as const;

type ResponsesWireFields = Readonly<Partial<Record<(typeof RESPONSES_WIRE_FIELDS)[number], unknown>>>;
const wireFieldsByRequest = new WeakMap<GatewayRequest, ResponsesWireFields>();

/** Original fields that can lose information during normalization. Validate them before encoding for a stricter runtime. */
export function responsesWireFields(request: GatewayRequest): ResponsesWireFields | undefined {
  return wireFieldsByRequest.get(request);
}

export class ResponsesFrontend implements GatewayProtocolFrontend {
  public readonly protocol = 'responses' as const;

  public parseRequest(body: unknown): GatewayRequest {
    const record = requireObject(body, 'Responses request');
    const input = record.input;
    const inputContent = normalizeContentParts(input, this.protocol);
    const messages = Array.isArray(input)
      ? input.map(normalizeResponsesInputItem).filter((message) => message !== undefined)
      : inputContent.length > 0
        ? [{ role: 'user' as const, content: inputContent }]
        : [];
    const reasoning = record.reasoning && typeof record.reasoning === 'object'
      ? record.reasoning as Record<string, unknown>
      : undefined;

    const request: GatewayRequest = {
      model: stringOrUndefined(record.model) ?? '',
      instructions: stringOrUndefined(record.instructions),
      messages,
      tools: Array.isArray(record.tools)
        ? record.tools.map(normalizeToolFromResponses).filter((tool) => tool !== undefined)
        : [],
      reasoning: reasoning
        ? {
            effort: stringOrUndefined(reasoning.effort),
            exposeSummary: reasoning.summary !== undefined && reasoning.summary !== false,
          }
        : undefined,
      maxOutputTokens: numberOrUndefined(record.max_output_tokens),
      previousResponseId: stringOrUndefined(record.previous_response_id),
      stream: booleanValue(record.stream),
      protocolExtensions: extractExtension(record, this.protocol, RESPONSES_NORMALIZED_KEYS),
    };
    wireFieldsByRequest.set(request, Object.freeze(Object.fromEntries(RESPONSES_WIRE_FIELDS
      .filter((key) => Object.prototype.hasOwnProperty.call(record, key))
      .map((key) => [key, record[key]]))));
    return request;
  }

  public createEventSerializer(context?: GatewayStreamContext): GatewayEventSerializer {
    return new ResponsesEventSerializer(context?.model);
  }
}

function normalizeResponsesInputItem(message: unknown) {
  if (!message || typeof message !== 'object' || Array.isArray(message)) {
    return undefined;
  }
  const record = message as Record<string, unknown>;
  if (record.type === 'function_call') {
    const callId = stringOrUndefined(record.call_id) ?? stringOrUndefined(record.id);
    const name = stringOrUndefined(record.name);
    if (!callId || !name) return undefined;
    return {
      role: 'assistant' as const,
      content: [],
      protocolExtensions: {
        tool_calls: [{
          id: callId,
          type: 'function',
          function: {
            name,
            arguments: stringOrUndefined(record.arguments) ?? '{}',
          },
        }],
      },
    };
  }
  if (record.type === 'function_call_output') {
    const callId = stringOrUndefined(record.call_id);
    if (!callId) return undefined;
    return {
      role: 'tool' as const,
      content: normalizeContentParts(record.output, 'responses'),
      toolCallId: callId,
    };
  }
  return normalizeMessage(message, 'responses');
}

function numberOrUndefined(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}


/**
 * Canonical Responses event stream.
 *
 * Every item announces a stable `item_id` and `output_index` before any event
 * that references it, reasoning summary text has a `summary_index` backed by an
 * added summary part, and the terminal lifecycle event carries the complete
 * accumulated output plus usage. A native output limit becomes
 * `response.incomplete` with `max_output_tokens`; it is never reported as a
 * completed response.
 */
class ResponsesEventSerializer implements GatewayEventSerializer {
  private readonly toolArguments = new ToolArgumentTracker();
  private readonly items = new Map<number, SerializedItem>();
  private readonly reasoningBlocks = new Map<string, number>();
  private responseId = 'response';
  private createdAt = Math.floor(Date.now() / 1000);
  private nextOutputIndex = 0;
  private created = false;
  private usage: Record<string, unknown> | undefined;
  private openNarrative: SerializedItem | undefined;
  private readonly model: string;

  public constructor(model: string | undefined) {
    this.model = typeof model === 'string' && model.trim() ? model.trim() : 'unknown';
  }

  public serializeEvent(event: GatewayEvent): Record<string, unknown> | Record<string, unknown>[] {
    switch (event.type) {
      case 'response.started':
        if (this.created) {
          // The first identity and lifecycle envelope are authoritative; a
          // duplicate start mid-response would change the SDK's response id.
          return [];
        }
        this.reset();
        this.responseId = event.id.trim() || 'response';
        this.created = true;
        return [this.createdEvent()];
      case 'text.delta':
        return this.textDelta(event.text);
      case 'reasoning.delta':
        return this.reasoningDelta(event.text, event.blockIndex);
      case 'reasoning.signature':
        return this.reasoningSignature(event.signature, event.blockIndex);
      case 'tool.started':
        return this.toolStarted(event);
      case 'tool.arguments.delta':
        return this.toolArgumentsDelta(event.callId, event.delta);
      case 'tool.completed':
        return this.toolCompleted(event.callId);
      case 'usage':
        this.usage = mapGatewayUsageToOpenAi(event.usage);
        // Responses reports accounting in the terminal lifecycle object only;
        // a standalone `response.usage` frame is not part of the event schema.
        return [];
      case 'response.completed':
        return this.complete(event.finishReason);
      default:
        return unsupportedEvent(event);
    }
  }

  private textDelta(text: string): Record<string, unknown>[] {
    const frames = this.ensureCreated();
    let item = this.openNarrative;
    if (!item || item.kind !== 'message') {
      frames.push(...this.closeNarrative());
      const message: MessageItem = {
        kind: 'message',
        id: `msg_${this.nextOutputIndex}`,
        outputIndex: this.nextOutputIndex++,
        text: '',
        partOpen: false,
      };
      this.items.set(message.outputIndex, message);
      this.openNarrative = message;
      item = message;
      frames.push({
        type: 'response.output_item.added',
        output_index: message.outputIndex,
        item: {
          id: message.id,
          type: 'message',
          role: 'assistant',
          status: 'in_progress',
          content: [],
        },
      });
      frames.push({
        type: 'response.content_part.added',
        item_id: message.id,
        output_index: message.outputIndex,
        content_index: 0,
        part: { type: 'output_text', text: '', annotations: [] },
      });
      message.partOpen = true;
    }
    const message = item as MessageItem;
    message.text += text;
    frames.push({
      type: 'response.output_text.delta',
      item_id: message.id,
      output_index: message.outputIndex,
      content_index: 0,
      delta: text,
    });
    return frames;
  }

  private reasoningDelta(text: string, blockIndex: number | undefined): Record<string, unknown>[] {
    const frames = this.ensureCreated();
    const key = blockIndex === undefined ? 'single' : `block:${blockIndex}`;
    const existing = this.reasoningBlocks.get(key);
    let item = existing === undefined ? undefined : this.items.get(existing);
    if (!item || item.kind !== 'reasoning') {
      frames.push(...this.closeNarrative());
      const reasoning: ReasoningItem = {
        kind: 'reasoning',
        id: `rs_${this.nextOutputIndex}`,
        outputIndex: this.nextOutputIndex++,
        text: '',
        signature: undefined,
        summaryOpen: false,
      };
      this.items.set(reasoning.outputIndex, reasoning);
      this.reasoningBlocks.set(key, reasoning.outputIndex);
      this.openNarrative = reasoning;
      item = reasoning;
      frames.push({
        type: 'response.output_item.added',
        output_index: reasoning.outputIndex,
        item: { id: reasoning.id, type: 'reasoning', status: 'in_progress', summary: [] },
      });
      frames.push({
        type: 'response.reasoning_summary_part.added',
        item_id: reasoning.id,
        output_index: reasoning.outputIndex,
        summary_index: 0,
        part: { type: 'summary_text', text: '' },
      });
      reasoning.summaryOpen = true;
    }
    const reasoning = item as ReasoningItem;
    reasoning.text += text;
    frames.push({
      type: 'response.reasoning_summary_text.delta',
      item_id: reasoning.id,
      output_index: reasoning.outputIndex,
      summary_index: 0,
      delta: text,
    });
    return frames;
  }

  private reasoningSignature(signature: string, blockIndex: number | undefined): Record<string, unknown>[] {
    const frames = this.ensureCreated();
    const key = blockIndex === undefined ? 'single' : `block:${blockIndex}`;
    const item = this.items.get(this.reasoningBlocks.get(key) ?? -1);
    if (item?.kind === 'reasoning' && !item.signature) {
      // The signature is opaque continuity material, not user-visible text. The
      // public Responses contract carries it on the finished reasoning item.
      item.signature = signature;
    }
    return frames;
  }

  private toolStarted(event: Extract<GatewayEvent, { type: 'tool.started' }>): Record<string, unknown>[] {
    const frames = this.ensureCreated();
    frames.push(...this.closeNarrative());
    const { callId, name, namespace, responseItemId } = event;
    this.toolArguments.start(callId);
    const outputIndex = this.nextOutputIndex++;
    const item: ToolItem = {
      kind: 'tool',
      id: responseItemId ?? `fc_${callId}`,
      outputIndex,
      callId,
      name,
      namespace,
      arguments: '',
    };
    this.items.set(outputIndex, item);
    frames.push({
      type: 'response.output_item.added',
      output_index: outputIndex,
      item: {
        id: item.id,
        type: 'function_call',
        call_id: callId,
        name,
        ...(namespace ? { namespace } : {}),
        arguments: '',
      },
    });
    return frames;
  }

  private toolArgumentsDelta(callId: string, delta: string): Record<string, unknown>[] {
    const frames = this.ensureCreated();
    this.toolArguments.append(callId, delta);
    const item = this.requireToolItem(callId);
    item.arguments += delta;
    frames.push({
      type: 'response.function_call_arguments.delta',
      item_id: item.id,
      output_index: item.outputIndex,
      delta,
    });
    return frames;
  }

  private toolCompleted(callId: string): Record<string, unknown>[] {
    const frames = this.ensureCreated();
    const item = this.requireToolItem(callId);
    this.toolArguments.complete(callId);
    item.closed = true;
    frames.push({
      type: 'response.function_call_arguments.done',
      item_id: item.id,
      output_index: item.outputIndex,
      name: item.name,
      arguments: item.arguments,
    });
    frames.push({
      type: 'response.output_item.done',
      output_index: item.outputIndex,
      item: this.toolItem(item),
    });
    return frames;
  }

  private complete(finishReason: string): Record<string, unknown>[] {
    const frames = this.ensureCreated();
    const terminal = mapGatewayTerminalToResponses(finishReason);
    // A narrative still open at truncation is partial, so its finished item
    // reports the same incomplete status as the enclosing response. Items that
    // closed earlier keep the status they were completed with.
    frames.push(...this.closeNarrative(
      terminal.status === 'incomplete' ? 'incomplete' : 'completed',
    ));
    for (const item of this.items.values()) {
      if (item.kind !== 'tool' || item.closed) continue;
      // A provider may end on an unclosed tool block; validate its accumulated
      // arguments so incomplete JSON is never reported as a finished call.
      this.toolArguments.complete(item.callId);
      item.closed = true;
      item.status = terminal.status === 'incomplete' ? 'incomplete' : 'completed';
      frames.push({
        type: 'response.function_call_arguments.done',
        item_id: item.id,
        output_index: item.outputIndex,
        name: item.name,
        arguments: item.arguments,
      });
      frames.push({
        type: 'response.output_item.done',
        output_index: item.outputIndex,
        item: this.toolItem(item),
      });
    }
    const response: Record<string, unknown> = {
      id: this.responseId,
      object: 'response',
      created_at: this.createdAt,
      status: terminal.status,
      model: this.model,
      output: this.finalOutput(),
      usage: this.usage ?? mapGatewayUsageToOpenAi({}),
      ...(terminal.incompleteReason
        ? { incomplete_details: { reason: terminal.incompleteReason } }
        : {}),
    };
    frames.push({
      type: terminal.status === 'incomplete' ? 'response.incomplete' : 'response.completed',
      response,
    });
    return frames;
  }

  private ensureCreated(): Record<string, unknown>[] {
    if (this.created) return [];
    this.created = true;
    return [this.createdEvent()];
  }

  private createdEvent(): Record<string, unknown> {
    return {
      type: 'response.created',
      response: {
        id: this.responseId,
        object: 'response',
        created_at: this.createdAt,
        status: 'in_progress',
        model: this.model,
        output: [],
      },
    };
  }

  private closeNarrative(status: ItemStatus = 'completed'): Record<string, unknown>[] {
    const item = this.openNarrative;
    if (!item) return [];
    this.openNarrative = undefined;
    item.status = status;
    if (item.kind === 'message') {
      const frames: Record<string, unknown>[] = [];
      if (item.partOpen) {
        frames.push({
          type: 'response.content_part.done',
          item_id: item.id,
          output_index: item.outputIndex,
          content_index: 0,
          part: { type: 'output_text', text: item.text, annotations: [] },
        });
      }
      frames.push({
        type: 'response.output_item.done',
        output_index: item.outputIndex,
        item: this.messageItem(item),
      });
      return frames;
    }
    if (item.kind === 'reasoning') {
      const frames: Record<string, unknown>[] = [];
      if (item.summaryOpen) {
        frames.push({
          type: 'response.reasoning_summary_part.done',
          item_id: item.id,
          output_index: item.outputIndex,
          summary_index: 0,
          part: { type: 'summary_text', text: item.text },
        });
      }
      frames.push({
        type: 'response.output_item.done',
        output_index: item.outputIndex,
        item: this.reasoningItem(item),
      });
      return frames;
    }
    return [];
  }

  private finalOutput(): Record<string, unknown>[] {
    return [...this.items.values()]
      .sort((left, right) => left.outputIndex - right.outputIndex)
      .map((item) => {
        if (item.kind === 'message') return this.messageItem(item);
        if (item.kind === 'reasoning') return this.reasoningItem(item);
        return this.toolItem(item);
      });
  }

  private messageItem(item: MessageItem): Record<string, unknown> {
    // The SDK's ResponseOutputMessage requires an identity, a terminal status
    // and an annotations array on every output text part.
    return {
      id: item.id,
      type: 'message',
      role: 'assistant',
      status: item.status ?? 'completed',
      content: [{ type: 'output_text', text: item.text, annotations: [] }],
    };
  }

  private reasoningItem(item: ReasoningItem): Record<string, unknown> {
    return {
      id: item.id,
      type: 'reasoning',
      status: item.status ?? 'completed',
      summary: [{ type: 'summary_text', text: item.text }],
      ...(item.signature ? { encrypted_content: item.signature } : {}),
    };
  }

  private toolItem(item: ToolItem): Record<string, unknown> {
    return {
      id: item.id,
      type: 'function_call',
      call_id: item.callId,
      name: item.name,
      ...(item.namespace ? { namespace: item.namespace } : {}),
      arguments: item.arguments,
      status: item.status ?? 'completed',
    };
  }

  private requireToolItem(callId: string): ToolItem {
    for (const item of this.items.values()) {
      if (item.kind === 'tool' && item.callId === callId) return item;
    }
    throw new GatewayProtocolError(`Unknown tool call ${callId}`, {
      code: 'invalid_request',
      status: 500,
    });
  }

  private reset(): void {
    this.toolArguments.reset();
    this.items.clear();
    this.reasoningBlocks.clear();
    this.responseId = 'response';
    this.createdAt = Math.floor(Date.now() / 1000);
    this.nextOutputIndex = 0;
    this.created = false;
    this.usage = undefined;
    this.openNarrative = undefined;
  }
}

type ItemStatus = 'completed' | 'incomplete';

type SerializedItem = MessageItem | ReasoningItem | ToolItem;

interface MessageItem {
  kind: 'message';
  id: string;
  outputIndex: number;
  text: string;
  partOpen: boolean;
  status?: ItemStatus;
}

interface ReasoningItem {
  kind: 'reasoning';
  id: string;
  outputIndex: number;
  text: string;
  signature?: string;
  summaryOpen: boolean;
  status?: ItemStatus;
}

interface ToolItem {
  kind: 'tool';
  id: string;
  outputIndex: number;
  callId: string;
  name: string;
  namespace?: string;
  arguments: string;
  closed?: boolean;
  status?: ItemStatus;
}
