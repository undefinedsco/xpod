import type {
  AnthropicOptions,
  AssistantMessage as PiAssistantMessage,
  AssistantMessageEvent as PiAssistantMessageEvent,
  Context as PiContextInput,
  Message as PiMessage,
  Model,
  StreamFunction,
  ToolCall as PiToolCall,
  TranscriptContext,
  Usage as PiUsage,
} from '@earendil-works/pi-ai';

import { GatewayProtocolError } from '../errors';
import { streamWithLiveness } from '../StreamLiveness';
import type { GatewayContentPart, GatewayEvent, GatewayMessage, GatewayRequest, GatewayUsage } from '../types';
import {
  BaseProviderRuntimeAdapter,
  anthropicStreamErrorStatus,
  classifyProviderStatus,
  objectField,
  providerStreamError,
  toAnthropicBody,
  type ProviderRuntimeAdapterOptions,
  type ProviderRuntimeExecuteInput,
} from './ProviderRuntimeAdapter';
import {
  abortError,
  createPiPolicyFetch,
  loadPiSubpath,
  mapPiAssistantEvents,
  observePiSseFrames,
  piInferenceTimeoutError,
  type PiPolicyTransportContext,
  type PiSseFrame,
} from './PiRuntimeSupport';

/*
 * P3 Anthropic Messages API-key transport. pi-ai owns the Anthropic SDK
 * client and the Messages SSE state machine; Xpod keeps the public Gateway
 * contract, the approved endpoint, and the ProviderHttpTransport boundary.
 *
 * The Messages transcript is bridged through the Gateway serializer in
 * `onPayload`: pi's transcript type cannot express URL image sources or a
 * tool_result per tool message, and it rewrites `input_schema` root keywords.
 * The bridge keeps the wire shape the public contract already promised while
 * pi still performs the request, the streaming parse, and event mapping.
 */

type PiAnthropicModel = Model<'anthropic-messages'>;

interface PiAnthropicMessagesModule {
  stream: StreamFunction<'anthropic-messages', AnthropicOptions>;
}

interface PiTranscriptModule {
  normalizeContext(context: PiContextInput): TranscriptContext;
}

interface PiAnthropicModules {
  stream: PiAnthropicMessagesModule['stream'];
  normalizeContext: PiTranscriptModule['normalizeContext'];
}

let piModulesPromise: Promise<PiAnthropicModules> | undefined;

function loadPiModules(): Promise<PiAnthropicModules> {
  if (!piModulesPromise) {
    const pending = importPiModules();
    piModulesPromise = pending;
    // Do not poison every later request with one transient module-load failure.
    pending.catch(() => {
      if (piModulesPromise === pending) {
        piModulesPromise = undefined;
      }
    });
  }
  return piModulesPromise;
}

async function importPiModules(): Promise<PiAnthropicModules> {
  const [messages, transcript] = await Promise.all([
    loadPiSubpath('api/anthropic-messages'),
    loadPiSubpath('utils/transcript'),
  ]);
  const stream = (messages as Partial<PiAnthropicMessagesModule>).stream;
  const normalizeContext = (transcript as Partial<PiTranscriptModule>).normalizeContext;
  if (typeof stream !== 'function' || typeof normalizeContext !== 'function') {
    throw new Error('pi_ai_anthropic_messages_unavailable');
  }
  return { stream, normalizeContext };
}

const ANTHROPIC_BASE_URL = 'https://api.anthropic.com/v1';
const ANTHROPIC_CONTEXT_WINDOW = 200_000;
const PI_ZERO_USAGE: PiUsage = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

export interface PiAnthropicMessagesRuntimeAdapterOptions extends ProviderRuntimeAdapterOptions {
  provider?: string;
  defaultBaseUrl?: string;
  safeBaseUrls?: string[];
  allowCredentialBaseUrl?: boolean;
  /** Bounded wait for upstream response headers; defaults to the ordinary provider deadline. */
  headerTimeoutMs?: number;
  /** Maximum gap between two semantic business events; defaults to the shared inference window. */
  inferenceIdleMs?: number;
}

export class PiAnthropicMessagesRuntimeAdapter extends BaseProviderRuntimeAdapter {
  public readonly provider: string;
  private readonly defaultBaseUrl: string;
  private readonly safeBaseUrls: string[];
  private readonly allowCredentialBaseUrl: boolean;
  private readonly headerTimeoutMs?: number;
  private readonly inferenceIdleMs?: number;

  public constructor(options: PiAnthropicMessagesRuntimeAdapterOptions = {}) {
    super(options);
    this.provider = options.provider ?? 'anthropic';
    this.defaultBaseUrl = options.defaultBaseUrl ?? ANTHROPIC_BASE_URL;
    this.safeBaseUrls = options.safeBaseUrls ?? [ANTHROPIC_BASE_URL];
    this.allowCredentialBaseUrl = options.allowCredentialBaseUrl ?? false;
    this.headerTimeoutMs = options.headerTimeoutMs;
    this.inferenceIdleMs = options.inferenceIdleMs;
  }

  public async *execute(input: ProviderRuntimeExecuteInput): AsyncIterable<GatewayEvent> {
    const request = input.request;
    // A scoped request credential is the only auth source. Never let a blank
    // value fall through to the SDK's process environment chain.
    if (!input.apiKey.trim()) {
      throw new GatewayProtocolError('Anthropic Messages requires a scoped API key', {
        code: 'credential_unavailable',
        status: 401,
        details: { provider: this.provider, capability: 'apiKey' },
      });
    }
    const baseUrl = this.resolveBaseUrl({
      configuredBaseUrl: input.credential?.baseUrl,
      defaultBaseUrl: this.defaultBaseUrl,
      safeBaseUrls: this.safeBaseUrls,
      allowCredentialBaseUrl: this.allowCredentialBaseUrl,
    });

    let modules: PiAnthropicModules;
    try {
      modules = await loadPiModules();
    } catch (error) {
      throw new GatewayProtocolError('pi anthropic-messages runtime is unavailable', {
        code: 'internal_error',
        status: 500,
        details: { provider: this.provider, capability: 'piRuntime' },
        cause: error,
      });
    }

    // The Gateway serializer is the authoritative public Messages contract. It
    // also validates replayed tool arguments before any upstream attempt.
    const body = toAnthropicBody(request, { maxOutputTokensDefault: this.maxOutputTokensDefault });
    // The SDK always appends `/v1/messages?beta=true`; the transport target is
    // the approved endpoint, without an implicit beta query.
    const endpoint = `${baseUrl}/messages`;
    const context = modules.normalizeContext(this.toPiContext(request));
    const model = this.toPiModel(request, baseUrl, body);

    const requestController = new AbortController();
    const forwardAbort = () => requestController.abort(input.signal?.reason);
    if (input.signal?.aborted) {
      forwardAbort();
    } else {
      input.signal?.addEventListener('abort', forwardAbort, { once: true });
    }

    let transportFailure: unknown;
    let emptyTerminator = false;
    let streamErrorPayload: Record<string, unknown> | undefined;
    const transportContext: PiPolicyTransportContext = {
      apiKey: input.apiKey,
      signal: input.signal,
      invocationMetadata: input.invocationMetadata,
      proxy: input.credential?.proxy,
      allowPrivateNetwork: input.credential?.allowPrivateNetwork === true,
    };
    const { fetch: policyFetch, liveness } = createPiPolicyFetch({
      transport: this.transport,
      provider: this.provider,
      context: transportContext,
      headerTimeoutMs: this.headerTimeoutMs,
      inferenceIdleMs: this.inferenceIdleMs,
      authStyle: 'x-api-key',
      resolveUrl: () => endpoint,
      recordFailure: (error) => { transportFailure = error; },
      recordEmptyTerminator: () => { emptyTerminator = true; },
      transformSuccess: (response) => observeAnthropicStreamError(
        response,
        requestController.signal,
        (payload) => { streamErrorPayload ??= payload; },
      ),
    });

    try {
      const events = modules.stream(model, context, {
        apiKey: input.apiKey,
        fetch: policyFetch,
        signal: requestController.signal,
        // Two layers must never retry: Xpod owns the attempt budget.
        maxRetries: 0,
        // Do not read PI_CACHE_RETENTION or attach cache_control markers.
        cacheRetention: 'none',
        // The bridged payload owns every request field, including `thinking`.
        onPayload: () => body,
      });

      yield* streamWithLiveness(mapPiAssistantEvents(events as AsyncIterable<PiAssistantMessageEvent>, {
        provider: this.provider,
        apiKey: input.apiKey,
        signal: input.signal,
        getTransportFailure: () => transportFailure,
        sawEmptyTerminator: () => emptyTerminator,
        onTransportFailure: (failure) => this.handleTransportError(failure, input.apiKey),
        // The legacy Messages path announced a response only when the provider
        // supplied an id, and it reported the provider-native stop reason.
        emitSyntheticStart: false,
        reasoningSignatureProvider: 'anthropic',
        usage: anthropicUsage,
        streamFailure: () => this.streamFailure(streamErrorPayload, input.apiKey),
      }), liveness);
    } catch (error) {
      if (input.signal?.aborted) {
        throw abortError();
      }
      if (transportFailure !== undefined) {
        // A concrete upstream status (with its Retry-After) always outranks a coincident
        // liveness expiry: the provider answered, so do not rewrite it as a timeout.
        if (transportFailure instanceof GatewayProtocolError) {
          throw transportFailure;
        }
        this.handleTransportError(transportFailure, input.apiKey);
      }
      // The inference guard owns the deadline after the headers; report its expiry as the
      // bounded upstream stall it is instead of a generic provider failure.
      if (liveness.expired) {
        throw piInferenceTimeoutError(this.provider, liveness);
      }
      if (error instanceof GatewayProtocolError) {
        throw error;
      }
      // Never attach pi's normalized error: it may embed the provider payload or
      // credential material.
      throw this.streamFailure(streamErrorPayload, input.apiKey);
    } finally {
      input.signal?.removeEventListener('abort', forwardAbort);
      // Drop the inference timer and caller listener on every exit path.
      liveness.dispose();
      // A consumer that stops early must cancel the upstream stream and its
      // transport dispatcher, not leave it running in the background.
      requestController.abort();
    }
  }

  private streamFailure(
    payload: Record<string, unknown> | undefined,
    apiKey: string,
  ): GatewayProtocolError {
    if (payload) {
      return providerStreamError(payload, anthropicStreamErrorStatus(payload), apiKey, this.provider);
    }
    return new GatewayProtocolError('Provider stream failed', {
      code: 'provider_error',
      status: 502,
      details: {
        provider: this.provider,
        providerStatusCode: 502,
        classification: classifyProviderStatus(502),
      },
    });
  }

  private toPiModel(
    request: GatewayRequest,
    baseUrl: string,
    body: Record<string, unknown>,
  ): PiAnthropicModel {
    const thinkingType = objectField(body, 'thinking').type;
    return {
      id: request.model,
      name: request.model,
      api: 'anthropic-messages',
      provider: this.provider,
      baseUrl,
      reasoning: Boolean(thinkingType && thinkingType !== 'disabled'),
      contextWindow: ANTHROPIC_CONTEXT_WINDOW,
      maxTokens: typeof body.max_tokens === 'number' ? body.max_tokens : this.maxOutputTokensDefault,
      input: ['text', 'image'],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      // pi must not add cache markers, session affinity, or server-side thread
      // state: the approved wire contract is one stateless Messages request.
      compat: {
        supportsLongCacheRetention: false,
        sendSessionAffinityHeaders: false,
        supportsMidConvoSystemMessages: false,
        supportsMessageThreads: false,
      },
    };
  }

  private toPiContext(request: GatewayRequest): PiContextInput {
    const toolNames = new Map<string, string>();
    for (const message of request.messages) {
      const toolCalls = message.protocolExtensions?.tool_calls;
      if (!Array.isArray(toolCalls)) continue;
      for (const value of toolCalls) {
        if (!value || typeof value !== 'object') continue;
        const call = value as Record<string, unknown>;
        const fn = call.function && typeof call.function === 'object'
          ? call.function as Record<string, unknown>
          : undefined;
        const id = typeof call.id === 'string' ? call.id : undefined;
        const name = typeof fn?.name === 'string' ? fn.name : undefined;
        if (id && name) toolNames.set(id, name);
      }
    }
    return {
      ...(request.instructions ? { systemPrompt: request.instructions } : {}),
      messages: request.messages.map((message) => this.toPiMessage(message, toolNames)),
      ...(request.tools.length > 0
        ? {
            tools: request.tools.map((tool) => ({
              name: tool.name,
              description: tool.description ?? '',
              parameters: tool.inputSchema ?? { type: 'object' },
            })),
          }
        : {}),
    };
  }

  private toPiMessage(message: GatewayMessage, toolNames: Map<string, string>): PiMessage {
    if (message.role === 'system' || message.role === 'developer') {
      return { role: 'system', content: contentToText(message.content), timestamp: 0 };
    }
    if (message.role === 'tool') {
      const content = piUserContent(message.content);
      return {
        role: 'toolResult',
        toolCallId: message.toolCallId ?? '',
        toolName: message.name ?? toolNames.get(message.toolCallId ?? '') ?? '',
        content: typeof content === 'string' ? [{ type: 'text', text: content }] : content,
        isError: message.protocolExtensions?.is_error === true,
        timestamp: 0,
      };
    }
    if (message.role === 'user') {
      return { role: 'user', content: piUserContent(message.content), timestamp: 0 };
    }
    const content: PiAssistantMessage['content'] = [
        ...message.content.flatMap((part) => part.type === 'text' && part.text
          ? [{ type: 'text' as const, text: part.text }]
          : []),
        ...assistantToolCalls(message),
    ];
    return {
      role: 'assistant',
      content,
      api: 'anthropic-messages',
      provider: this.provider,
      model: '',
      usage: PI_ZERO_USAGE,
      stopReason: 'stop',
      timestamp: 0,
    };
  }
}

/** Pi's transcript type has no URL image source; the bridge replaces this block. */
function piUserContent(
  content: GatewayContentPart[],
): string | Array<{ type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string }> {
  return content.map((part) => part.type === 'text'
    ? { type: 'text' as const, text: part.text }
    : {
        type: 'image' as const,
        data: part.data ?? '',
        mimeType: part.mediaType ?? 'image/png',
      });
}

function assistantToolCalls(message: GatewayMessage): PiToolCall[] {
  const calls = message.protocolExtensions?.tool_calls;
  if (!Array.isArray(calls)) return [];
  return calls.flatMap((value) => {
    if (!value || typeof value !== 'object') return [];
    const call = value as Record<string, unknown>;
    const fn = call.function && typeof call.function === 'object'
      ? call.function as Record<string, unknown>
      : undefined;
    const id = typeof call.id === 'string' ? call.id : undefined;
    const name = typeof fn?.name === 'string' ? fn.name : undefined;
    if (!id || !name) return [];
    // `toAnthropicBody` already rejected malformed replay arguments, so this
    // parse only shapes the transcript pi needs to build its request.
    let parsed: unknown = {};
    if (typeof fn?.arguments === 'string' && fn.arguments.trim()) {
      try {
        parsed = JSON.parse(fn.arguments);
      } catch {
        parsed = {};
      }
    }
    return [{
      type: 'toolCall' as const,
      id,
      name,
      // `toAnthropicBody` already validated this is a JSON object.
      arguments: parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? parsed as PiToolCall['arguments']
        : {},
    }];
  });
}

function contentToText(content: GatewayContentPart[]): string {
  return content
    .filter((part): part is Extract<GatewayContentPart, { type: 'text' }> => part.type === 'text')
    .map((part) => part.text)
    .join('\n');
}

/**
 * Capture the first parseable `event: error` payload while leaving the stream
 * untouched for pi. Pi drops the SSE record's `data` into its error message, so
 * the payload is the only way to preserve the provider's error type and status.
 * A frame is only inspected after its blank-line terminator, so a data line
 * split across chunks cannot be latched as a malformed first error.
 */
function observeAnthropicStreamError(
  response: Response,
  signal: AbortSignal | undefined,
  onError: (payload: Record<string, unknown>) => void,
): Response {
  return observePiSseFrames(
    response,
    signal,
    (frame) => parseAnthropicErrorFrame(frame),
    onError,
  );
}

/** Parse a complete `event: error` frame's JSON payload, if it is one. */
function parseAnthropicErrorFrame(frame: PiSseFrame): Record<string, unknown> | undefined {
  if (frame.event?.trim() !== 'error' || !frame.data) return undefined;
  try {
    const parsed: unknown = JSON.parse(frame.data);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : undefined;
  } catch {
    // A malformed complete frame is skipped; a later frame may be valid.
    return undefined;
  }
}

/** The legacy Messages usage projection, without a synthesized provider total. */
function anthropicUsage(usage: PiUsage | undefined): GatewayUsage | undefined {
  if (!usage) return undefined;
  const mapped: GatewayUsage = {
    ...(usage.input > 0 ? { inputTokens: usage.input } : {}),
    ...(usage.output > 0 ? { outputTokens: usage.output } : {}),
    ...(usage.cacheRead > 0 ? { cacheReadTokens: usage.cacheRead } : {}),
    ...(usage.cacheWrite > 0 ? { cacheWriteTokens: usage.cacheWrite } : {}),
  };
  return Object.keys(mapped).length > 0 ? mapped : undefined;
}
