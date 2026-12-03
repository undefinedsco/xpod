import type {
  AssistantMessageEvent as PiAssistantMessageEvent,
  Context as PiContextInput,
  Message as PiMessage,
  Model,
  OpenAIResponsesOptions,
  StreamFunction,
  TranscriptContext,
} from '@earendil-works/pi-ai';

import { selectProviderErrorCode } from '../../../util/provider-quota-codes';
import { GatewayProtocolError } from '../errors';
import { streamWithLiveness } from '../StreamLiveness';
import type { GatewayEvent, GatewayMessage, GatewayRequest } from '../types';
import { toChatGptPlanResponsesBody } from '../protocol/ChatGptPlanResponsesRequest';
import {
  BaseProviderRuntimeAdapter,
  classifyProviderStatus,
  normalizeRuntimeBaseUrl,
  objectField,
  stringField,
  toResponsesBody,
  type ProviderRuntimeAdapterOptions,
  type ProviderRuntimeExecuteInput,
} from './ProviderRuntimeAdapter';
import {
  createPiPolicyFetch,
  loadPiSubpath,
  mapPiAssistantEvents,
  piInferenceTimeoutError,
  piUsageToGateway,
  type PiPolicyTransportContext,
} from './PiRuntimeSupport';

/*
 * P3 OpenAI Responses transport. pi-ai owns the typed request encoding
 * and the SSE state machine; Xpod keeps its public Gateway contract and its
 * ProviderHttpTransport network boundary.
 *
 * The public Responses surface accepts a few fields that the Pi transcript
 * schema cannot express (previous_response_id, arbitrary protocol extensions,
 * remote image URLs with an explicit detail, and replayed assistant/tool
 * items). Those requests are bridged in `onPayload` from the existing Gateway
 * serializer, which stays the single source of truth for those wire shapes.
 * Ordinary user text turns are encoded by Pi itself.
 *
 * The `chatgpt-plan-responses` server policy is a separate, explicitly chosen
 * branch for the documented ChatGPT-plan HTTP contract: the public Responses
 * endpoint, `store: false`, `stream: true`, full `input`, and only the fields
 * that contract supports. It is never selected from request content, credential
 * metadata, a base URL, a token shape, or a proxy; the ordinary path is
 * unchanged when the policy is absent.
 */

type PiResponsesModel = Model<'openai-responses'>;

interface PiTranscriptModule {
  normalizeContext(context: PiContextInput): TranscriptContext;
}

interface PiOpenAiResponsesModule {
  stream: StreamFunction<'openai-responses', OpenAIResponsesOptions>;
}

interface PiResponsesModules {
  stream: PiOpenAiResponsesModule['stream'];
  normalizeContext: PiTranscriptModule['normalizeContext'];
}

let piModulesPromise: Promise<PiResponsesModules> | undefined;

function loadPiModules(): Promise<PiResponsesModules> {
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

async function importPiModules(): Promise<PiResponsesModules> {
  const [responses, transcript] = await Promise.all([
    loadPiSubpath('api/openai-responses'),
    loadPiSubpath('utils/transcript'),
  ]);
  const stream = (responses as Partial<PiOpenAiResponsesModule>).stream;
  const normalizeContext = (transcript as Partial<PiTranscriptModule>).normalizeContext;
  if (typeof stream !== 'function' || typeof normalizeContext !== 'function') {
    throw new Error('pi_ai_openai_responses_unavailable');
  }
  return { stream, normalizeContext };
}

const OPENAI_BASE_URL = 'https://api.openai.com/v1';

export interface PiOpenAiResponsesRuntimeAdapterOptions extends ProviderRuntimeAdapterOptions {
  defaultBaseUrl?: string;
  safeBaseUrls?: string[];
  /** Bounded wait for upstream response headers; defaults to the ordinary provider deadline. */
  headerTimeoutMs?: number;
  /** Maximum gap between two semantic business events; defaults to the shared inference window. */
  inferenceIdleMs?: number;
}

export class PiOpenAiResponsesRuntimeAdapter extends BaseProviderRuntimeAdapter {
  public readonly provider = 'openai';
  private readonly defaultBaseUrl: string;
  private readonly safeBaseUrls: string[];
  private readonly headerTimeoutMs?: number;
  private readonly inferenceIdleMs?: number;

  public constructor(options: PiOpenAiResponsesRuntimeAdapterOptions = {}) {
    super(options);
    this.defaultBaseUrl = options.defaultBaseUrl ?? OPENAI_BASE_URL;
    this.safeBaseUrls = options.safeBaseUrls ?? [OPENAI_BASE_URL];
    this.headerTimeoutMs = options.headerTimeoutMs;
    this.inferenceIdleMs = options.inferenceIdleMs;
  }

  public async *execute(input: ProviderRuntimeExecuteInput): AsyncIterable<GatewayEvent> {
    const request = input.request;
    const trustedPlan = input.serverPolicy === 'chatgpt-plan-responses';
    // Validate the whole trusted-plan request before loading the runtime or
    // opening any transport. Unsupported semantics must fail closed here, not
    // after a partial upstream attempt.
    const planBody = trustedPlan ? toChatGptPlanResponsesBody(request) : undefined;
    const baseUrl = trustedPlan
      ? this.resolveChatGptPlanBaseUrl(input.credential?.baseUrl)
      : this.resolveBaseUrl({
          configuredBaseUrl: input.credential?.baseUrl,
          defaultBaseUrl: this.defaultBaseUrl,
          safeBaseUrls: this.safeBaseUrls,
        });
    let modules: PiResponsesModules;
    try {
      modules = await loadPiModules();
    } catch (error) {
      throw new GatewayProtocolError('pi openai-responses runtime is unavailable', {
        code: 'internal_error',
        status: 500,
        details: { provider: this.provider, capability: 'piRuntime' },
        cause: error,
      });
    }

    // Requests whose wire shape Pi cannot reproduce faithfully are serialized by
    // the existing Gateway contract instead of a second bespoke encoder. The
    // trusted-plan branch replaces the entire payload, so it only needs a
    // harmless transcript to reach the request stage.
    const bridgeInput = requiresResponsesInputBridge(request);
    const context = modules.normalizeContext(
      trustedPlan ? toChatGptPlanPiContext(request) : this.toPiContext(request, bridgeInput),
    );
    const model = this.toPiModel(request, baseUrl);

    const requestController = new AbortController();
    const forwardAbort = () => requestController.abort(input.signal?.reason);
    if (input.signal?.aborted) {
      forwardAbort();
    } else {
      input.signal?.addEventListener('abort', forwardAbort, { once: true });
    }

    let transportFailure: unknown;
    let emptyTerminator = false;
    let responseId: string | undefined;
    let finishReason: string | undefined;
    let failedProviderCode: string | undefined;
    let sawUsage = false;
    // The legacy Responses parser forwarded text/reasoning deltas even when the
    // provider skipped the corresponding output_item.added frame. Pi only maps
    // deltas into a slot it has seen declared, so recover exactly those orphans.
    const textSlots = new Set<number>();
    const reasoningSlots = new Set<number>();
    // Pi collapses Responses output indexes into its own content indexes. Mirror
    // that order so refusal suppression and summary boundaries stay per item.
    const contentIndexByOutput = new Map<number, number>();
    const planToolDetails = new Map<string, { namespace?: string; responseItemId?: string }>();
    let nextContentIndex = 0;
    const refusalContentIndices = new Set<number>();
    const pendingReasoningContentIndices = new Set<number>();
    const rawReasoningContentIndices = new Set<number>();
    let supplemental: GatewayEvent[] = [];
    const contentIndex = (outputIndex: number | undefined): number | undefined =>
      outputIndex === undefined ? undefined : contentIndexByOutput.get(outputIndex);

    const transportContext: PiPolicyTransportContext = {
      apiKey: input.apiKey,
      signal: input.signal,
      invocationMetadata: input.invocationMetadata,
      proxy: input.credential?.proxy,
      // The legacy Responses route never enabled private-network access.
      allowPrivateNetwork: false,
    };
    const { fetch: policyFetch, liveness } = createPiPolicyFetch({
      transport: this.transport,
      provider: this.provider,
      context: transportContext,
      headerTimeoutMs: this.headerTimeoutMs,
      inferenceIdleMs: this.inferenceIdleMs,
      recordFailure: (error) => { transportFailure = error; },
      recordEmptyTerminator: () => { emptyTerminator = true; },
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
        onPayload: (payload: unknown) => {
          if (trustedPlan && planBody) {
            // The trusted-plan body is complete and authoritative; Pi only
            // contributes the request that this replacement rides on.
            return { ...planBody };
          }
          const built = payload && typeof payload === 'object' && !Array.isArray(payload)
            ? payload as Record<string, unknown>
            : {};
          // `toResponsesBody` is the authoritative public Responses contract:
          // extension fields first, normalized fields last. For ordinary text
          // turns Pi keeps ownership of `input`; fields Pi cannot express
          // (instructions, reasoning, previous_response_id, exact token limits,
          // extra Responses extensions) come from the Gateway serializer so no
          // supported extension is silently dropped.
          const wire = toResponsesBody(request);
          const body: Record<string, unknown> = {
            ...built,
            ...wire,
            input: bridgeInput ? wire.input : stripInstructionItem(built.input, request.instructions),
          };
          // Pi always sends store:false. The public Responses contract only sends
          // it when the caller supplied it (as a protocol extension).
          if (!Object.prototype.hasOwnProperty.call(wire, 'store')) {
            delete body.store;
          }
          for (const key of Object.keys(body)) {
            if (body[key] === undefined) delete body[key];
          }
          return body;
        },
        onProviderStreamEvent: (data: unknown) => {
          if (!data || typeof data !== 'object') return;
          const event = data as Record<string, unknown>;
          const type = stringField(event, 'type');
          if (type === 'response.created' || type === 'response.in_progress') {
            const id = stringField(objectField(event, 'response'), 'id');
            if (id) {
              responseId = id;
              // The legacy Responses path announced the response as soon as the
              // provider created it, including turns that later fail before any
              // content arrives.
              supplemental.push({ type: 'response.started', id });
            }
            return;
          }
          if (type === 'response.output_item.added' || type === 'response.output_item.done') {
            const outputIndex = typeof event.output_index === 'number' ? event.output_index : undefined;
            if (outputIndex === undefined) return;
            const item = objectField(event, 'item');
            const itemType = stringField(item, 'type');
            const added = type === 'response.output_item.added';
            if (trustedPlan && itemType === 'function_call') {
              const callId = stringField(item, 'call_id');
              if (callId && !planToolDetails.has(callId)) {
                planToolDetails.set(callId, {
                  namespace: stringField(item, 'namespace'),
                  responseItemId: stringField(item, 'id'),
                });
              }
            }
            // Pi creates one content block for each of these item types, in the
            // order the provider declares them. A `done` frame without its
            // `added` counterpart also creates one.
            if ((itemType === 'message'
              || itemType === 'reasoning'
              || itemType === 'function_call'
              || itemType === 'custom_tool_call')
              && !contentIndexByOutput.has(outputIndex)) {
              contentIndexByOutput.set(outputIndex, nextContentIndex++);
            }
            if (added) {
              if (itemType === 'message') textSlots.add(outputIndex);
              else if (itemType === 'reasoning') reasoningSlots.add(outputIndex);
            } else {
              if (itemType === 'message') textSlots.delete(outputIndex);
              else if (itemType === 'reasoning') reasoningSlots.delete(outputIndex);
              const index = contentIndex(outputIndex);
              if (index !== undefined) {
                refusalContentIndices.delete(index);
                rawReasoningContentIndices.delete(index);
                pendingReasoningContentIndices.delete(index);
              }
            }
            return;
          }
          if (type === 'response.refusal.delta') {
            const index = contentIndex(typeof event.output_index === 'number' ? event.output_index : undefined);
            // The legacy Responses parser never projected refusals; do not let
            // pi turn them into ordinary assistant text.
            if (index !== undefined) refusalContentIndices.add(index);
            return;
          }
          if (type === 'response.output_text.delta') {
            const outputIndex = typeof event.output_index === 'number' ? event.output_index : undefined;
            const delta = stringField(event, 'delta');
            const index = contentIndex(outputIndex);
            if (index !== undefined) refusalContentIndices.delete(index);
            if (delta && (outputIndex === undefined || !textSlots.has(outputIndex))) {
              supplemental.push({ type: 'text.delta', text: delta });
            }
            return;
          }
          if (type === 'response.reasoning_summary_text.delta' || type === 'response.reasoning_text.delta') {
            const outputIndex = typeof event.output_index === 'number' ? event.output_index : undefined;
            // Real reasoning text follows any boundary pi inserted for the
            // previous summary part; a stale marker must never swallow it.
            const index = contentIndex(outputIndex);
            if (index !== undefined) {
              pendingReasoningContentIndices.delete(index);
              // The legacy Responses parser only projected summary text. Raw
              // reasoning text stays unexposed.
              if (type === 'response.reasoning_text.delta') rawReasoningContentIndices.add(index);
              else rawReasoningContentIndices.delete(index);
            }
            const delta = stringField(event, 'delta');
            if (type === 'response.reasoning_summary_text.delta'
              && delta
              && (outputIndex === undefined || !reasoningSlots.has(outputIndex))) {
              supplemental.push({ type: 'reasoning.delta', text: delta });
            }
            return;
          }
          if (type === 'response.failed' || type === 'response.error') {
            const error = objectField(objectField(event, 'response'), 'error');
            failedProviderCode = selectProviderErrorCode(stringField(error, 'code'), stringField(error, 'type'));
            return;
          }
          if (type === 'error') {
            const error = objectField(event, 'error');
            failedProviderCode = selectProviderErrorCode(
              stringField(event, 'code'), stringField(error, 'code'), stringField(error, 'type'),
            );
            return;
          }
          if (type === 'response.completed' || type === 'response.incomplete') {
            const response = objectField(event, 'response');
            const id = stringField(response, 'id');
            if (id) responseId = id;
            if (Object.keys(objectField(response, 'usage')).length > 0) sawUsage = true;
            // Keep the raw provider status; Pi folds incomplete responses into
            // `incomplete.max_output_tokens` and Gateway callers expect `incomplete`.
            const raw = stringField(response, 'finish_reason') ?? stringField(response, 'status');
            if (raw) finishReason = raw;
            return;
          }
          if (type === 'response.reasoning_summary_part.done') {
            const index = contentIndex(typeof event.output_index === 'number' ? event.output_index : undefined);
            if (index !== undefined) {
              pendingReasoningContentIndices.add(index);
              rawReasoningContentIndices.delete(index);
            }
            return;
          }
        },
      });

      const gatewayEvents = mapPiAssistantEvents(events as AsyncIterable<PiAssistantMessageEvent>, {
        provider: this.provider,
        apiKey: input.apiKey,
        signal: input.signal,
        getTransportFailure: () => transportFailure,
        sawEmptyTerminator: () => emptyTerminator,
        onTransportFailure: (failure) => this.handleTransportError(failure, input.apiKey),
        toolCallId: normalizePiToolCallId,
        // The legacy Responses usage projection never invented a total, but it
        // did report an explicit all-zero usage object.
        usage: (usage) => piUsageToGateway(usage, { synthesizeTotal: false })
          ?? (sawUsage ? { inputTokens: 0, outputTokens: 0, totalTokens: 0 } : undefined),
        // A response id is announced only when the provider actually supplied
        // one, never as a synthetic Gateway identifier.
        emitSyntheticStart: false,
        streamFailure: () => new GatewayProtocolError('Provider stream failed', {
          code: 'provider_error',
          status: 502,
          details: {
            provider: this.provider,
            providerStatusCode: 502,
            classification: classifyProviderStatus(502, failedProviderCode),
          },
        }),
        takeSupplemental: () => {
          const events = supplemental;
          supplemental = [];
          return events;
        },
        knownResponseId: () => responseId,
        knownFinishReason: () => finishReason,
        isSyntheticReasoningBoundary: (delta, index) => {
          // Pi turns `response.reasoning_summary_part.done` into a synthetic
          // "\n\n" delta; the public Gateway stream never carried it.
          return delta === '\n\n' && pendingReasoningContentIndices.delete(index);
        },
        shouldSuppressTextDelta: (index) => refusalContentIndices.has(index),
        shouldSuppressReasoningDelta: (index) => rawReasoningContentIndices.has(index),
      });
      for await (const event of streamWithLiveness(gatewayEvents, liveness)) {
        const details = event.type === 'tool.started' ? planToolDetails.get(event.callId) : undefined;
        yield details ? { ...event, ...details } : event;
      }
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
      // Never attach pi's normalized error as a cause: it may embed the raw
      // provider payload or credential material.
      throw new GatewayProtocolError('Provider stream failed', {
        code: 'provider_error',
        status: 502,
        details: {
          provider: this.provider,
          providerStatusCode: 502,
          classification: classifyProviderStatus(502),
        },
      });
    } finally {
      input.signal?.removeEventListener('abort', forwardAbort);
      // Drop the inference timer and caller listener on every exit path.
      liveness.dispose();
      // A consumer that stops early must cancel the upstream stream and its
      // transport dispatcher, not leave it running in the background.
      requestController.abort();
    }
  }

  private toPiContext(request: GatewayRequest, bridgeInput: boolean): PiContextInput {
    if (bridgeInput) {
      // The payload input is replaced by the Gateway serializer, so Pi only
      // needs a harmless transcript to reach the request stage.
      return {
        messages: request.messages
          .filter((message) => message.role === 'user')
          .map(toPiMessage),
      };
    }
    return {
      ...(request.instructions ? { systemPrompt: request.instructions } : {}),
      messages: request.messages.map(toPiMessage),
    };
  }

  private toPiModel(request: GatewayRequest, baseUrl: string): PiResponsesModel {
    return {
      id: request.model,
      name: request.model,
      api: 'openai-responses',
      provider: this.provider,
      baseUrl,
      // Gateway supplies the exact reasoning/include/extension fields; Pi must
      // not add a second reasoning policy on top of the public contract.
      reasoning: false,
      contextWindow: 128_000,
      maxTokens: request.maxOutputTokens ?? this.maxOutputTokensDefault,
      input: ['text', 'image'],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      compat: {
        supportsDeveloperRole: false,
        supportsMidConvoSystemMessages: false,
        supportsStrictMode: false,
        supportsAdditionalTools: false,
        supportsToolSearch: false,
        supportsMaxOutputTokens: false,
        supportsMidConvoEffort: false,
        promptCacheKeyMode: 'disabled',
        supportsLongCacheRetention: false,
      },
    };
  }

  /**
   * The trusted plan target is fixed. A credential may repeat the canonical
   * base URL (with or without the `/v1` suffix and a trailing slash), but any
   * other origin is a request to change where the plan grant is sent and is
   * rejected before the transport opens.
   */
  private resolveChatGptPlanBaseUrl(configuredBaseUrl: string | undefined): string {
    const canonical = OPENAI_BASE_URL;
    if (configuredBaseUrl === undefined) {
      return canonical;
    }
    let configured: string;
    try {
      configured = normalizeRuntimeBaseUrl(configuredBaseUrl);
    } catch {
      configured = '';
    }
    if (configured !== canonical) {
      throw new GatewayProtocolError(
        'ChatGPT plan Responses requests must use the public https://api.openai.com/v1 endpoint',
        {
          code: 'invalid_request',
          status: 400,
          details: {
            provider: this.provider,
            policy: 'chatgpt-plan-responses',
            parameter: 'baseUrl',
          },
        },
      );
    }
    return canonical;
  }
}

/** The plan payload is fully replaced, so Pi only needs a harmless transcript. */
function toChatGptPlanPiContext(request: GatewayRequest): PiContextInput {
  return {
    messages: request.messages
      .filter((message) => message.role === 'user')
      .map(toPiMessage),
  };
}

/**
 * Pi encodes plain text user turns faithfully. Anything else (assistant/tool
 * history, images with a URL or explicit detail) keeps the Gateway serializer,
 * which is the single source of truth for the public Responses wire shape.
 */
function requiresResponsesInputBridge(request: GatewayRequest): boolean {
  return request.messages.some((message) =>
    // Pi fabricates item ids and annotations for replayed assistant messages,
    // which changes Responses replay semantics; the Gateway serializer already
    // emits the exact supported wire shape.
    message.role !== 'user' ||
    message.name !== undefined ||
    Array.isArray(message.protocolExtensions?.tool_calls) ||
    message.content.length === 0 ||
    message.content.some((part) => part.type !== 'text'));
}

/** Plain user text is the transcript shape Pi encodes without extra fields. */
function toPiMessage(message: GatewayMessage): PiMessage {
  return {
    role: 'user',
    // Keep each text part distinct; Pi maps every block to its own input_text.
    content: message.content.map((part) => ({
      type: 'text' as const,
      text: part.type === 'text' ? part.text : '',
    })),
    timestamp: 0,
  };
}

/**
 * Pi folds the system prompt into the leading input item. The public Responses
 * contract keeps it in the top-level `instructions` field instead.
 */
function stripInstructionItem(input: unknown, instructions: string | undefined): unknown {
  if (!instructions || !Array.isArray(input)) {
    return input;
  }
  // Pi always folds `systemPrompt` into a single leading system item; the
  // public Responses contract carries it as top-level `instructions` instead.
  const first = input[0] as Record<string, unknown> | undefined;
  if (first && (first.role === 'system' || first.role === 'developer')) {
    return input.slice(1);
  }
  return input;
}

/** Responses combines Pi's call id with its item id (`call_1|fc_1`). Gateway exposes the call id. */
function normalizePiToolCallId(id: string): string {
  const separator = id.indexOf('|');
  if (separator < 0) return id;
  const callId = id.slice(0, separator);
  if (callId && callId !== 'undefined') return callId;
  const itemId = id.slice(separator + 1);
  return itemId && itemId !== 'undefined' ? itemId : id;
}

function abortError(): Error {
  const error = new Error('Request aborted');
  error.name = 'AbortError';
  return error;
}
