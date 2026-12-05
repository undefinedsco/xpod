import type {
  AssistantMessage as PiAssistantMessage,
  AssistantMessageEvent as PiAssistantMessageEvent,
  Context as PiContextInput,
  Message as PiMessage,
  Model,
  OpenAICompletionsOptions,
  StreamFunction,
  Tool as PiTool,
  ToolCall as PiToolCall,
  TranscriptContext,
  Usage as PiUsage,
} from '@earendil-works/pi-ai';

import { isQuotaExhaustedProviderCode, selectProviderErrorCode } from '../../../util/provider-quota-codes';
import { GatewayProtocolError } from '../errors';
import { streamWithLiveness } from '../StreamLiveness';
import {
  type GatewayContentPart,
  type GatewayEvent,
  type GatewayMessage,
  type GatewayRequest,
  type GatewayTool,
} from '../types';
import {
  BaseProviderRuntimeAdapter,
  classifyProviderStatus,
  mergeAssistantToolMessages,
  toChatCompletionsBody,
  type CompatibleChatAdapterOptions,
  type ProviderRuntimeAdapterOptions,
  type ProviderRuntimeExecuteInput,
} from './ProviderRuntimeAdapter';
import type { ProviderDescriptor, ProviderModelDescriptor } from './ProviderRegistry';
import {
  abortError,
  createPiPolicyFetch,
  loadPiSubpath,
  mapPiAssistantEvents,
  observePiSseFrames,
  piFinishReason,
  piProviderErrorCode,
  piInferenceTimeoutError,
  piUsageToGateway,
  type PiPolicyTransportContext,
  type PiSseFrame,
} from './PiRuntimeSupport';

/*
 * First executable P3 Chat path: Xpod keeps the public Gateway contracts while
 * pi-ai owns OpenAI Completions encoding and SSE parsing. The only
 * outbound network boundary is ProviderHttpTransport, injected into pi per
 * request. No global fetch, ambient provider environment, or SDK retries are
 * used.
 */

type PiModel = Model<'openai-completions'>;
type PiContentBlock = PiAssistantMessage['content'][number];
type PiReasoningEffort = NonNullable<OpenAICompletionsOptions['reasoningEffort']>;

interface PiTranscriptModule {
  normalizeContext(context: PiContextInput): TranscriptContext;
}

interface PiOpenAiCompletionsModule {
  stream: StreamFunction<'openai-completions', OpenAICompletionsOptions>;
}

interface PiModules {
  stream: PiOpenAiCompletionsModule['stream'];
  normalizeContext: PiTranscriptModule['normalizeContext'];
}

const PI_ZERO_USAGE: PiUsage = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

const PI_REASONING_LEVELS: ReadonlySet<string> = new Set<PiReasoningEffort>([
  'minimal', 'low', 'medium', 'high', 'xhigh', 'max',
]);

function isPiReasoningEffort(value: string): value is PiReasoningEffort {
  return PI_REASONING_LEVELS.has(value);
}
let piModulesPromise: Promise<PiModules> | undefined;

function loadPiModules(): Promise<PiModules> {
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

async function importPiModules(): Promise<PiModules> {
  const [completions, transcript] = await Promise.all([
    loadPiSubpath('api/openai-completions'),
    loadPiSubpath('utils/transcript'),
  ]);
  const stream = (completions as Partial<PiOpenAiCompletionsModule>).stream;
  const normalizeContext = (transcript as Partial<PiTranscriptModule>).normalizeContext;
  if (typeof stream !== 'function' || typeof normalizeContext !== 'function') {
    throw new Error('pi_ai_openai_completions_unavailable');
  }
  return { stream, normalizeContext };
}

export interface PiCompatibleChatRuntimeAdapterOptions extends CompatibleChatAdapterOptions {
  /** OpenAI-compatible extension fields absent from the Pi transcript schema. */
  preserveCompatibleMessageFields?: boolean;
  /** Bounded wait for upstream response headers; defaults to the ordinary provider deadline. */
  headerTimeoutMs?: number;
  /** Maximum gap between two semantic business events; defaults to the shared inference window. */
  inferenceIdleMs?: number;
}

export class PiCompatibleChatRuntimeAdapter extends BaseProviderRuntimeAdapter {
  public readonly provider: string;
  private readonly defaultBaseUrl: string;
  private readonly safeBaseUrls: string[];
  private readonly allowCredentialBaseUrl: boolean;
  private readonly allowPrivateNetwork: boolean;
  private readonly descriptor?: ProviderDescriptor;
  private readonly supportsImages: boolean;
  private readonly preserveCompatibleMessageFields: boolean;
  private readonly supportsDeveloperMessages: boolean;
  private readonly resolveModel?: ProviderRuntimeAdapterOptions['resolveModel'];
  private readonly headerTimeoutMs?: number;
  private readonly inferenceIdleMs?: number;
  private readonly adapterOptions: Pick<CompatibleChatAdapterOptions,
    'reasoningEffortMapper' | 'fallbackReasoningBody' | 'preserveReasoningContent' | 'chatBodyTransform' | 'allowToolChoiceRequired'>;

  public constructor(options: PiCompatibleChatRuntimeAdapterOptions) {
    super(options);
    this.provider = options.provider;
    this.defaultBaseUrl = options.defaultBaseUrl;
    this.safeBaseUrls = options.safeBaseUrls;
    this.allowCredentialBaseUrl = options.allowCredentialBaseUrl ?? false;
    this.allowPrivateNetwork = options.allowPrivateNetwork ?? false;
    this.descriptor = options.descriptor;
    this.supportsImages = options.supportsImages ?? options.descriptor?.capabilities.imageInput ?? true;
    this.preserveCompatibleMessageFields = options.preserveCompatibleMessageFields ?? false;
    this.supportsDeveloperMessages = options.supportsDeveloperMessages ?? false;
    this.resolveModel = options.resolveModel;
    this.headerTimeoutMs = options.headerTimeoutMs;
    this.inferenceIdleMs = options.inferenceIdleMs;
    this.adapterOptions = options;
  }

  public async *execute(input: ProviderRuntimeExecuteInput): AsyncIterable<GatewayEvent> {
    const request = this.toCompatibleRequest(input);
    this.validateRequest(request);
    const usesWireMessageFields = this.preserveCompatibleMessageFields &&
      requiresCompatibleMessageFields(request, this.adapterOptions.preserveReasoningContent);
    const baseUrl = this.resolveBaseUrl({
      configuredBaseUrl: input.credential?.baseUrl,
      defaultBaseUrl: this.defaultBaseUrl,
      safeBaseUrls: this.safeBaseUrls,
      allowCredentialBaseUrl: this.allowCredentialBaseUrl,
    });
    const registeredModel = this.findRegisteredModel(request.model);
    const reasoningEffort = this.resolveReasoningEffort(request, registeredModel);
    const model = this.toPiModel(request, baseUrl, reasoningEffort !== undefined, registeredModel);
    const contextInput = usesWireMessageFields
      ? this.toPiContext({ ...request, messages: [] })
      : this.toPiContext(request);
    const compatibleMessages = usesWireMessageFields
      ? toChatCompletionsBody(request, { preserveReasoningContent: this.adapterOptions.preserveReasoningContent }).messages
      : undefined;
    const reasoningBody = request.reasoning?.effort
      ? this.adapterOptions.fallbackReasoningBody?.(request.reasoning.effort, request, registeredModel)
      : undefined;
    let modules: PiModules;
    try {
      modules = await loadPiModules();
    } catch (error) {
      throw new GatewayProtocolError('pi openai-completions runtime is unavailable', {
        code: 'internal_error',
        status: 500,
        details: { provider: this.provider, capability: 'piRuntime' },
        cause: error,
      });
    }
    // pi's streaming entry point resolves a TranscriptContext: the system prompt
    // and tool declarations must be folded into the leading system message here,
    // or they are silently dropped before encoding.
    const context = modules.normalizeContext(contextInput);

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
    const contextForRequest: PiPolicyTransportContext = {
      apiKey: input.apiKey,
      signal: input.signal,
      invocationMetadata: input.invocationMetadata,
      proxy: input.credential?.proxy,
      allowPrivateNetwork: this.allowPrivateNetwork || input.credential?.allowPrivateNetwork === true,
    };
    const { fetch: policyFetch, liveness } = createPiPolicyFetch({
      transport: this.transport,
      provider: this.provider,
      context: contextForRequest,
      headerTimeoutMs: this.headerTimeoutMs,
      inferenceIdleMs: this.inferenceIdleMs,
      recordFailure: (error) => { transportFailure = error; },
      recordEmptyTerminator: () => { emptyTerminator = true; },
      transformSuccess: response => {
        // Some compatible providers return valid JSON even with stream requested.
        const type = responseMediaType(response);
        if (type === 'application/json' || type.endsWith('+json')) {
          return this.bridgeNonStreamingCompletion(response);
        }
        // Preserve a structured in-band `data.error` frame; pi's SDK normalizes
        // it and would otherwise leave only a generic 502. The stream bytes and
        // pi's own parser are untouched.
        return observePiSseFrames(
          response,
          requestController.signal,
          (frame) => parseCompatibleChatErrorFrame(frame),
          (payload) => { streamErrorPayload ??= payload; },
        );
      },
    });

    try {
      const events = modules.stream(model, context, {
        // Pi requires a key-shaped value for the OpenAI client. The policy
        // transport alone decides which Authorization header goes upstream.
        apiKey: input.apiKey || 'xpod-keyless-local-connection',
        fetch: policyFetch,
        signal: requestController.signal,
        // Two layers must never retry: Xpod owns the attempt budget.
        maxRetries: 0,
        cacheRetention: 'none',
        ...(request.maxOutputTokens !== undefined ? { maxTokens: request.maxOutputTokens } : {}),
        ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
        onPayload: (payload: unknown) => {
          const built = payload && typeof payload === 'object' && !Array.isArray(payload)
            ? payload as Record<string, unknown>
            : {};
          const extensions = request.protocolExtensions.chatCompletions ?? {};
          // Same precedence as the legacy compatible adapter: extensions first,
          // normalized body fields last. Pi already set stream: true.
          const body = {
            ...extensions,
            ...reasoningBody,
            ...built,
            ...(reasoningEffort === undefined ? {} : { reasoning_effort: reasoningEffort }),
            ...(compatibleMessages === undefined ? {} : { messages: compatibleMessages }),
            stream: true,
          };
          return this.adapterOptions.chatBodyTransform?.(body, { ...input, request }) ?? body;
        },
      });
      yield* streamWithLiveness(mapPiAssistantEvents(events, {
        provider: this.provider,
        apiKey: input.apiKey,
        signal: input.signal,
        getTransportFailure: () => transportFailure,
        sawEmptyTerminator: () => emptyTerminator,
        onTransportFailure: (failure) => this.handleTransportError(failure, input.apiKey),
        streamFailure: () => this.streamFailure(streamErrorPayload, input.apiKey),
        // Chat previously synthesized its own id when the provider omitted one.
        syntheticIdPrefix: 'chatcmpl_',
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
      if (streamErrorPayload !== undefined) {
        throw this.streamFailure(streamErrorPayload, input.apiKey);
      }
      this.handleTransportError(error, input.apiKey);
    } finally {
      input.signal?.removeEventListener('abort', forwardAbort);
      // Drop the inference timer and caller listener on every exit path.
      liveness.dispose();
      // A consumer that stops early must cancel the upstream stream and its
      // transport dispatcher, not leave it running in the background.
      requestController.abort();
    }
  }

  /** Adapt a successful ChatCompletion JSON envelope for pi's SSE decoder. */
  private async bridgeNonStreamingCompletion(response: Response): Promise<Response> {
    const body = await response.text();
    let payload: unknown;
    try {
      payload = JSON.parse(body);
    } catch {
      throw this.providerCompletionError(response.status, 'Provider returned an invalid JSON completion');
    }
    if (isRecord(payload) && payload.error) {
      throw this.providerCompletionError(response.status, 'Provider returned an error completion', piProviderErrorCode(body));
    }
    const choice = isRecord(payload) && Array.isArray(payload.choices) ? payload.choices[0] : undefined;
    const finish = isRecord(choice) ? stringValue(choice.finish_reason) : undefined;
    if (!isRecord(payload) || !isRecord(choice) || !isRecord(choice.message) || !finish) {
      throw this.providerCompletionError(response.status, 'Provider returned an incomplete JSON completion');
    }

    const assistant = choice.message;
    const toolCalls = Array.isArray(assistant.tool_calls) ? assistant.tool_calls.map((call: unknown, index) => {
      if (!isRecord(call) || !stringValue(call.id) || !isRecord(call.function) ||
          !stringValue(call.function.name) || typeof call.function.arguments !== 'string') {
        throw this.providerCompletionError(response.status, 'Provider returned an invalid tool call');
      }
      return { ...call, index };
    }) : undefined;
    const content = Array.isArray(assistant.content)
      ? assistant.content.map((part: unknown) => isRecord(part) ? stringValue(part.text) ?? '' : '').join('')
      : assistant.content;
    const chunk = {
      ...payload,
      object: 'chat.completion.chunk',
      choices: [{
        index: 0,
        delta: { ...assistant, role: 'assistant', content, tool_calls: toolCalls },
        finish_reason: finish,
      }],
    };
    return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
      status: response.status,
      statusText: response.statusText,
      headers: { 'content-type': 'text/event-stream' },
    });
  }

  /**
   * Normalize a structured in-band `data.error` frame. The upstream HTTP
   * envelope is still 200 with a live stream, so this remains a provider stream
   * failure (502) rather than an HTTP 429. Only stable structured fields are
   * read: the provider prose and key never reach the message or details.
   */
  private streamFailure(
    payload: Record<string, unknown> | undefined,
    secret: string | undefined,
  ): GatewayProtocolError {
    if (!payload) {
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
    const error = isRecord(payload.error) ? payload.error : {};
    const errorCode = stringValue(error.code);
    const errorType = stringValue(error.type);
    const code = selectProviderErrorCode(errorCode, errorType);
    const explicitStatus = explicitProviderStatus(error) ?? explicitProviderStatus(payload);
    // A known stable limit code carries its verified classification even when
    // the frame also repeats a hint status. Otherwise only an explicit numeric
    // status may refine the generic provider_stream failure.
    const classification = isKnownProviderLimitCode(code)
      ? classifyProviderStatus(429, code)
      : explicitStatus !== undefined
        ? classifyProviderStatus(explicitStatus, code)
        : classifyProviderStatus(502);
    const providerErrorCode = safeProviderCode(errorCode, secret);
    const providerErrorType = safeProviderCode(errorType, secret);
    return new GatewayProtocolError('Provider stream failed', {
      code: 'provider_error',
      status: 502,
      details: {
        provider: this.provider,
        // The upstream SSE response was HTTP 200; an explicit provider status
        // is preserved as a diagnostic only.
        providerStatusCode: explicitStatus ?? 200,
        classification,
        ...(providerErrorCode ? { providerErrorCode } : {}),
        ...(providerErrorType ? { providerErrorType } : {}),
      },
    });
  }

  private providerCompletionError(providerStatusCode: number, message: string, code?: string): GatewayProtocolError {
    return new GatewayProtocolError(message, {
      code: 'provider_error',
      status: 502,
      details: {
        provider: this.provider,
        providerStatusCode,
        classification: classifyProviderStatus(502, code),
      },
    });
  }

  private toCompatibleRequest(input: ProviderRuntimeExecuteInput): GatewayRequest {
    const allowsDeveloper = input.credential?.supportsDeveloperMessages ?? this.supportsDeveloperMessages;
    if (allowsDeveloper || !input.request.messages.some(message => message.role === 'developer')) {
      return input.request;
    }
    return {
      ...input.request,
      messages: input.request.messages.map(message => message.role === 'developer'
        ? { ...message, role: 'system' as const }
        : message),
    };
  }

  private validateRequest(request: GatewayRequest): void {
    if (this.adapterOptions.allowToolChoiceRequired === false && request.protocolExtensions.chatCompletions?.tool_choice === 'required') {
      throw new GatewayProtocolError(`${this.provider} does not support required tool_choice`, {
        code: 'invalid_request',
        status: 400,
        details: { provider: this.provider, capability: 'tool_choice.required' },
      });
    }
    for (const message of request.messages) {
      for (const part of message.content) {
        if (part.type !== 'image') {
          continue;
        }
        if (!this.supportsImages || message.role !== 'user') {
          throw new GatewayProtocolError(`${this.provider} does not support image input through this gateway`, {
            code: 'invalid_request',
            status: 400,
            details: { provider: this.provider, capability: 'imageInput' },
          });
        }
        const supported = part.imageUrl
          ? imageData({ ...part, data: undefined }) ||
              (this.preserveCompatibleMessageFields && isHttpImageUrl(part.imageUrl))
          : imageData(part);
        if (!supported) {
          throw new GatewayProtocolError(`${this.provider} requires base64 image data through this gateway`, {
            code: 'invalid_request',
            status: 400,
            details: { provider: this.provider, capability: 'imageUrlInput' },
          });
        }
      }
    }
  }

  private findRegisteredModel(model: string): ProviderModelDescriptor | undefined {
    if (this.resolveModel) {
      return this.resolveModel(this.provider, model);
    }
    return this.descriptor?.models.find((candidate) => candidate.id === model);
  }

  private resolveReasoningEffort(
    request: GatewayRequest,
    model: ProviderModelDescriptor | undefined,
  ): PiReasoningEffort | undefined {
    const effort = request.reasoning?.effort;
    if (!effort) {
      return undefined;
    }
    if (this.adapterOptions.reasoningEffortMapper) {
      const mapped = this.adapterOptions.reasoningEffortMapper(effort, request, model);
      if (mapped === undefined) {
        return undefined;
      }
      if (!isPiReasoningEffort(mapped)) {
        throw invalidReasoningEffort(this.provider, request.model, mapped);
      }
      return mapped;
    }
    if (model?.capabilities?.reasoningEffort === false) {
      throw new GatewayProtocolError(`${this.provider} reasoning effort is not registered for this model`, {
        code: 'invalid_request',
        status: 400,
        details: { provider: this.provider, model: request.model, effort, capability: 'reasoningEffort' },
      });
    }
    if (effort === 'none' || effort === 'off') {
      return undefined;
    }
    if (!isPiReasoningEffort(effort)) {
      throw invalidReasoningEffort(this.provider, request.model, effort);
    }
    return effort;
  }

  private toPiModel(
    request: GatewayRequest,
    baseUrl: string,
    reasoning: boolean,
    registeredModel: ProviderModelDescriptor | undefined,
  ): PiModel {
    const maxTokens = request.maxOutputTokens ?? this.maxOutputTokensDefault;
    const input: PiModel['input'] = ['text'];
    if (this.supportsImages) {
      input.push('image');
    }
    return {
      id: request.model,
      name: request.model,
      api: 'openai-completions',
      provider: this.provider,
      baseUrl,
      reasoning,
      contextWindow: registeredModel?.contextWindow ?? 128_000,
      maxTokens,
      input,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      compat: {
        // Xpod sends the conservative Catalog-compatible shape; pi may not
        // enable provider-specific fields the route did not declare.
        supportsStore: false,
        supportsDeveloperRole: false,
        supportsUsageInStreaming: true,
        supportsFinishReason: true,
        maxTokensField: 'max_tokens',
        supportsStrictMode: false,
        requiresToolResultName: !this.preserveCompatibleMessageFields,
      },
    };
  }

  private toPiContext(request: GatewayRequest): PiContextInput {
    const toolNames = new Map<string, string>();
    for (const message of request.messages) {
      const toolCalls = message.protocolExtensions?.tool_calls;
      if (!Array.isArray(toolCalls)) {
        continue;
      }
      for (const value of toolCalls) {
        if (!value || typeof value !== 'object') continue;
        const call = value as Record<string, unknown>;
        const id = stringValue(call.id);
        const fn = call.function && typeof call.function === 'object'
          ? call.function as Record<string, unknown>
          : undefined;
        const name = stringValue(fn?.name);
        if (id && name) {
          toolNames.set(id, name);
        }
      }
    }
    return {
      ...(request.instructions ? { systemPrompt: request.instructions } : {}),
      messages: mergeAssistantToolMessages(request.messages).map(message => this.toPiMessage(message, toolNames)),
      ...(request.tools.length > 0 ? { tools: request.tools.map(toPiTool) } : {}),
    };
  }

  private toPiMessage(message: GatewayMessage, toolNames: Map<string, string>): PiMessage {
    if (message.role === 'system' || message.role === 'developer') {
      // pi's Chat transcript has no distinct developer role. It folds all
      // system/developer instructions into the leading prompt before encoding.
      return {
        role: 'system',
        content: textContent(message.content),
        timestamp: 0,
      };
    }
    if (message.role === 'tool') {
      if (!message.toolCallId) {
        throw new GatewayProtocolError('Tool messages require tool_call_id', {
          code: 'invalid_request',
          status: 400,
          details: { provider: this.provider, capability: 'toolResult' },
        });
      }
      return {
        role: 'toolResult',
        toolCallId: message.toolCallId,
        toolName: message.name ?? toolNames.get(message.toolCallId) ?? '',
        content: [{ type: 'text', text: textContent(message.content) }],
        isError: false,
        timestamp: 0,
      };
    }
    if (message.role === 'user') {
      return {
        role: 'user',
        content: this.toPiUserContent(message.content),
        timestamp: 0,
      };
    }
    return this.toPiAssistantMessage(message);
  }

  private toPiAssistantMessage(message: GatewayMessage): PiMessage {
    const content: PiContentBlock[] = [];
    for (const part of message.content) {
      if (part.type !== 'text') {
        throw new GatewayProtocolError(`${this.provider} does not support image assistant history`, {
          code: 'invalid_request',
          status: 400,
          details: { provider: this.provider, capability: 'imageInput' },
        });
      }
      if (part.text) {
        content.push({ type: 'text', text: part.text });
      }
    }
    const reasoning = message.protocolExtensions?.reasoning_content;
    if (typeof reasoning === 'string' && reasoning) {
      content.push({ type: 'thinking', thinking: reasoning, thinkingSignature: 'reasoning_content' });
    }
    const toolCalls = message.protocolExtensions?.tool_calls;
    if (Array.isArray(toolCalls)) {
      for (const value of toolCalls) {
        const call = toPiToolCall(value);
        if (call) {
          content.push(call);
        }
      }
    }
    return {
      role: 'assistant',
      content,
      api: 'openai-completions',
      provider: this.provider,
      model: '',
      usage: PI_ZERO_USAGE,
      stopReason: content.some((block) => block.type === 'toolCall') ? 'toolUse' : 'stop',
      timestamp: 0,
    };
  }

  private toPiUserContent(
    content: GatewayContentPart[],
  ): string | Array<{ type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string }> {
    if (content.every((part) => part.type === 'text')) {
      return content.map((part) => part.type === 'text' ? part.text : '').join('\n');
    }
    return content.map((part) => {
      if (part.type === 'text') {
        return { type: 'text' as const, text: part.text };
      }
      const inline = imageData(part);
      if (!inline) {
        throw new GatewayProtocolError(`${this.provider} requires base64 image data through this gateway`, {
          code: 'invalid_request',
          status: 400,
          details: { provider: this.provider, capability: 'imageUrlInput' },
        });
      }
      return { type: 'image' as const, data: inline.data, mimeType: inline.mediaType };
    });
  }

}

function invalidReasoningEffort(provider: string, model: string, effort: string): GatewayProtocolError {
  return new GatewayProtocolError(`${provider} reasoning effort is not supported by the pi Chat adapter`, {
    code: 'invalid_request',
    status: 400,
    details: {
      provider,
      model,
      effort,
      capability: 'reasoningEffort',
    },
  });
}

function toPiTool(tool: GatewayTool): PiTool {
  return {
    name: tool.name,
    description: tool.description ?? '',
    parameters: tool.inputSchema ?? { type: 'object' },
  };
}

function toPiToolCall(value: unknown): PiToolCall | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const call = value as Record<string, unknown>;
  const fn = call.function && typeof call.function === 'object'
    ? call.function as Record<string, unknown>
    : undefined;
  const id = stringValue(call.id);
  const name = stringValue(fn?.name);
  if (!id || !name) return undefined;
  const rawArguments = fn?.arguments;
  let args: unknown = {};
  if (typeof rawArguments === 'string' && rawArguments.trim()) {
    try {
      args = JSON.parse(rawArguments);
    } catch {
      throw new GatewayProtocolError('Tool replay arguments must be valid JSON object strings', {
        code: 'invalid_tool_arguments',
        status: 400,
        details: { capability: 'toolReplay', callId: id, toolName: name },
      });
    }
  }
  if (!args || typeof args !== 'object' || Array.isArray(args)) {
    throw new GatewayProtocolError('Tool replay arguments must be JSON objects', {
      code: 'invalid_tool_arguments',
      status: 400,
      details: { capability: 'toolReplay', callId: id, toolName: name },
    });
  }
  return {
    type: 'toolCall',
    id,
    name,
    arguments: args as PiToolCall['arguments'],
  };
}

function imageData(part: Extract<GatewayContentPart, { type: 'image' }>): { data: string; mediaType: string } | undefined {
  if (part.data) {
    return { data: part.data, mediaType: part.mediaType ?? 'image/png' };
  }
  if (!part.imageUrl) {
    return undefined;
  }
  const match = /^data:([^;,]+)?(;base64)?,(.*)$/su.exec(part.imageUrl);
  if (!match?.[2] || !match[3]) {
    return undefined;
  }
  return { data: match[3], mediaType: match[1] ?? part.mediaType ?? 'image/png' };
}

function isHttpImageUrl(value: string | undefined): boolean {
  if (!value || !URL.canParse(value)) return false;
  const url = new URL(value);
  return (url.protocol === 'https:' || url.protocol === 'http:') && !url.username && !url.password;
}

function requiresCompatibleMessageFields(request: GatewayRequest, preserveReasoningContent?: boolean): boolean {
  return request.messages.some((message, index) =>
    message.role === 'developer' || Boolean(message.name) ||
    (message.role === 'system' && (index !== 0 || Boolean(request.instructions))) ||
    (message.role === 'assistant' && Array.isArray(message.protocolExtensions?.tool_calls) && !textContent(message.content)) ||
    (preserveReasoningContent && typeof message.protocolExtensions?.reasoning_content === 'string') ||
    message.content.some(part => part.type === 'image' && (part.detail !== undefined || isHttpImageUrl(part.imageUrl))));
}

function textContent(content: GatewayContentPart[]): string {
  return content.map((part) => part.type === 'text' ? part.text : '').join('\n');
}

function responseMediaType(response: Response): string {
  return (response.headers.get('content-type') ?? '').split(';')[0]?.trim().toLowerCase() ?? '';
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function stringValue(value: unknown): string | undefined {
  return typeof value === 'string' && value ? value : undefined;
}

/**
 * Known structured rate-limit codes. Quota/billing codes come from the shared
 * gateway rule, so an official billing code keeps the same explicit
 * classification as the HTTP classifier. Inference is limited to these stable
 * fields; arbitrary error prose or an unknown code keeps the generic failure.
 */
const COMPATIBLE_CHAT_RATE_LIMIT_CODES: ReadonlySet<string> = new Set([
  'rate_limit_exceeded',
  'rate_limit_error',
]);

function isKnownProviderLimitCode(code: string | undefined): code is string {
  return code !== undefined
    && (COMPATIBLE_CHAT_RATE_LIMIT_CODES.has(code) || isQuotaExhaustedProviderCode(code));
}

/** Parse only a complete `data` frame carrying an actionable structured error. */
function parseCompatibleChatErrorFrame(frame: PiSseFrame): Record<string, unknown> | undefined {
  if (frame.event !== undefined && frame.event.trim() !== 'error') return undefined;
  if (!frame.data) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(frame.data);
  } catch {
    return undefined;
  }
  if (!isRecord(parsed) || parsed.error === undefined || parsed.error === null) {
    return undefined;
  }
  // An array or primitive error is not a structured provider error envelope.
  if (!isRecord(parsed.error) && typeof parsed.error !== 'string') return undefined;
  // A frame with no known limit code and no explicit status carries nothing the
  // generic failure does not already say; leaving it uncaptured keeps that
  // failure byte-for-byte identical to the pre-existing behavior.
  const error = isRecord(parsed.error) ? parsed.error : {};
  const code = stringValue(error.code) ?? stringValue(error.type);
  if (isKnownProviderLimitCode(code)) return parsed;
  if (explicitProviderStatus(error) !== undefined || explicitProviderStatus(parsed) !== undefined) return parsed;
  return undefined;
}

/** Only an explicit numeric HTTP status supported by the registered protocol. */
function explicitProviderStatus(record: Record<string, unknown>): number | undefined {
  const value = record.status ?? record.status_code ?? record.statusCode;
  return typeof value === 'number' && Number.isInteger(value) && value >= 400 && value <= 599
    ? value
    : undefined;
}

/**
 * A provider code is only diagnostic metadata: bounded to a stable token shape
 * and dropped entirely if the credential ever appears inside it.
 */
function safeProviderCode(value: string | undefined, secret: string | undefined): string | undefined {
  if (value === undefined || value.length > 64 || !/^[a-zA-Z0-9_.-]+$/u.test(value)) return undefined;
  return secret && value.includes(secret) ? undefined : value;
}
