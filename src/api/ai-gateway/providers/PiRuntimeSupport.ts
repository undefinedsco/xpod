import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import type {
  AssistantMessage as PiAssistantMessage,
  AssistantMessageEvent as PiAssistantMessageEvent,
  Usage as PiUsage,
} from '@earendil-works/pi-ai';

import { gatewayInvocationHeaders, type GatewayInvocationMetadata } from '../InvocationMetadata';
import { GatewayProtocolError } from '../errors';
import type { GatewayEvent, GatewayUsage } from '../types';
import { PACKAGE_ROOT } from '../../../runtime/package-root';
import { selectProviderErrorCode } from '../../../util/provider-quota-codes';
import { readProviderRetryAfterHeader } from '../../../util/retry-after';
import {
  DEFAULT_PROVIDER_HTTP_TIMEOUT_MS,
  PROVIDER_ERROR_BODY_LIMIT_BYTES,
} from '../../service/provider-http-policy';
import { classifyProviderStatus } from './ProviderRuntimeAdapter';
import type { ProviderHttpTransport } from '../../service/provider-http-transport';
import {
  DEFAULT_INFERENCE_IDLE_MS,
  StreamLiveness,
} from '../StreamLiveness';

/*
 * Shared execution support for the P3 pi-ai transports. Xpod keeps the public
 * Gateway contracts and the ProviderHttpTransport boundary; pi owns the typed
 * request encoding and SSE parsing. Nothing here may introduce a second HTTP
 * policy or a hidden retry path.
 */

/**
 * Headers the upstream request needs. Everything else pi or the vendor SDK
 * contributes (identity, retry counters, ambient auth) is dropped.
 */
const FORWARDED_REQUEST_HEADERS = new Set([
  'content-type',
  'accept',
  'anthropic-version',
  'anthropic-beta',
]);

/** A real ESM `import()`: tsc keeps it, so CommonJS output can load ESM-only packages. */
export const nativeImport = new Function('specifier', 'return import(specifier)') as (
  specifier: string,
) => Promise<unknown>;

let packageRequire: NodeRequire | undefined;

/** Loader for embedders that host this CommonJS build without a dynamic-import callback. */
function packageRequireFromRoot(): NodeRequire {
  if (!packageRequire) {
    packageRequire = createRequire(pathToFileURL(path.join(PACKAGE_ROOT, 'package.json')));
  }
  return packageRequire;
}

const piSubpathLoads = {
  models: () => import('@earendil-works/pi-ai/models'),
  'api/anthropic-messages': () => import('@earendil-works/pi-ai/api/anthropic-messages'),
  'api/openai-completions': () => import('@earendil-works/pi-ai/api/openai-completions'),
  'api/openai-responses': () => import('@earendil-works/pi-ai/api/openai-responses'),
  'utils/transcript': () => import('@earendil-works/pi-ai/utils/transcript'),
  'utils/version': () => import('@earendil-works/pi-ai/utils/version'),
};
type PiSubpath = keyof typeof piSubpathLoads;
const piSubpathCache = new Map<PiSubpath, Promise<unknown>>();

/** Load one locked pi-ai subpath, falling back to the staged package file. */
export function loadPiSubpath(subpath: PiSubpath): Promise<unknown> {
  const cached = piSubpathCache.get(subpath);
  if (cached) return cached;
  const pending = importPiSubpath(subpath);
  piSubpathCache.set(subpath, pending);
  // Do not poison every later request with one transient module-load failure.
  pending.catch(() => {
    if (piSubpathCache.get(subpath) === pending) {
      piSubpathCache.delete(subpath);
    }
  });
  return pending;
}

async function importPiSubpath(subpath: PiSubpath): Promise<unknown> {
  try {
    // Keep literal imports visible to the compiler and the packaged API graph.
    return await piSubpathLoads[subpath]();
  } catch {
    // Compiled Bun distributions may not resolve the bare package from their
    // extracted runtime. Load the staged file directly, never a fallback
    // package or another version.
    const stagedEntry = path.join(PACKAGE_ROOT, 'node_modules', '@earendil-works', 'pi-ai', 'dist', `${subpath}.js`);
    if (!fs.existsSync(stagedEntry)) {
      // tsc rewrites the literal import to require. An npm consumer can hoist
      // this import-only package above Xpod; let native ESM locate its export.
      return nativeImport('@earendil-works/pi-ai/' + subpath);
    }
    try {
      // Some CommonJS hosts (test runners, embedders) expose the CJS build
      // without a dynamic-import callback. Node's require(esm) loads the very
      // same staged file, so there is no second package copy.
      return packageRequireFromRoot()(stagedEntry);
    } catch {
      return nativeImport(pathToFileURL(stagedEntry).href);
    }
  }
}

export interface PiPolicyTransportContext {
  apiKey: string;
  signal?: AbortSignal;
  invocationMetadata?: GatewayInvocationMetadata;
  proxy?: string;
  allowPrivateNetwork: boolean;
}

export interface PiPolicyFetchOptions {
  transport: ProviderHttpTransport;
  provider: string;
  context: PiPolicyTransportContext;
  recordFailure: (error: unknown) => void;
  recordEmptyTerminator: () => void;
  transformSuccess?(response: Response): Response | Promise<Response>;
  /** Credential header style. Anthropic Messages authenticates with `x-api-key`. */
  authStyle?: 'bearer' | 'x-api-key';
  /** Map the vendor SDK's fixed request path onto the approved endpoint. */
  resolveUrl?(url: string): string;
  /**
   * Budget for the request/response headers and for each later gap. Headers keep the ordinary
   * provider deadline; inference activity gets its own window because reasoning and tool argument
   * gaps are legitimately slower than a whole request.
   */
  headerTimeoutMs?: number;
  /** Maximum gap between two semantic business events; defaults to the shared 60 s window. */
  inferenceIdleMs?: number;
}

export interface PiPolicyFetch {
  /** Fetch-shaped adapter over ProviderHttpTransport: same URL, credential, proxy and abort boundary. */
  fetch: typeof fetch;
  /**
   * Per-turn streaming liveness guard. It owns this attempt's deadline: headers, the first
   * business event and every later gap are bounded, but total duration is not. It is renewed only
   * from semantic output events and disposed by the adapter's `finally`.
   */
  liveness: StreamLiveness;
}

/**
 * A fetch-shaped adapter over ProviderHttpTransport.
 *
 * Direct Pi inference must survive a productive response longer than the ordinary 30 s provider
 * request deadline, so the raw request runs with `deadline: 'caller'` and this per-turn liveness
 * guard is the only deadline. Discovery/quota/non-inference callers keep the transport default.
 * One fetch call is one upstream attempt; nothing here retries or replays.
 */
export function createPiPolicyFetch(options: PiPolicyFetchOptions): PiPolicyFetch {
  const { context, provider, transport } = options;
  const liveness = new StreamLiveness(
    {
      responseMs: options.headerTimeoutMs ?? DEFAULT_PROVIDER_HTTP_TIMEOUT_MS,
      eventMs: options.inferenceIdleMs ?? DEFAULT_INFERENCE_IDLE_MS,
      activityMs: options.inferenceIdleMs ?? DEFAULT_INFERENCE_IDLE_MS,
    },
    context.signal,
  );
  const fetchImpl = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const requestedUrl = typeof input === 'string'
      ? input
      : input instanceof URL
        ? input.href
        : input.url;
    const url = options.resolveUrl ? options.resolveUrl(requestedUrl) : requestedUrl;
    // Drop ambient SDK/env headers. Only the authorization/body headers this
    // request needs, plus declared invocation metadata, cross the boundary.
    const headers = new Headers();
    new Headers(init?.headers).forEach((value, name) => {
      if (FORWARDED_REQUEST_HEADERS.has(name.toLowerCase())) {
        headers.set(name, value);
      }
    });
    if (context.apiKey) {
      if (options.authStyle === 'x-api-key') headers.set('x-api-key', context.apiKey);
      else headers.set('Authorization', `Bearer ${context.apiKey}`);
    }
    const invocation = gatewayInvocationHeaders(context.invocationMetadata);
    for (const [name, value] of Object.entries(invocation)) {
      headers.set(name, value);
    }
    let handedOff = false;
    let upstreamError = false;
    try {
      const response = await transport.request({
        url,
        method: init?.method ?? 'POST',
        headers,
        body: init?.body as BodyInit | null | undefined,
        // `init.signal` is the per-turn controller, which already forwards the caller's
        // cancellation; the liveness guard carries both and preserves the caller's reason.
        signal: init?.signal
          ? AbortSignal.any([init.signal, liveness.signal])
          : liveness.signal,
        deadline: 'caller',
        proxy: context.proxy,
        allowPrivateNetwork: context.allowPrivateNetwork,
      });
      // Headers arrived: the first business event gets its own bounded window.
      liveness.responseReceived();
      if (!response.ok) {
        // `request()` returns the raw response (only postSse/postStream throw),
        // so status must be captured here before pi normalizes the failure.
        // Read a bounded prefix only to salvage the stable error code; the body
        // itself is discarded and never reaches diagnostics. A stalled error body
        // must not replace the provider status or Retry-After with a timeout.
        upstreamError = true;
        let body = '';
        try {
          body = await readBoundedResponseText(response, PROVIDER_ERROR_BODY_LIMIT_BYTES);
        } catch {
          // Keep the HTTP envelope; the inspected prefix is best-effort only.
        }
        throw piResponseError(provider, response.status, response.headers, body);
      }
      const adapted = options.transformSuccess ? await options.transformSuccess(response) : response;
      handedOff = true;
      return observeEmptyTerminator(adapted, options.recordEmptyTerminator);
    } catch (error) {
      if (upstreamError && error instanceof GatewayProtocolError) {
        options.recordFailure(error);
        throw error;
      }
      if (liveness.expired) {
        const timeout = piInferenceTimeoutError(provider, liveness);
        options.recordFailure(timeout);
        throw timeout;
      }
      // A transport-level throw still owns the real status and Retry-After.
      const mapped = error instanceof GatewayProtocolError
        ? error
        : piStatusError(provider, error);
      options.recordFailure(mapped ?? error);
      throw mapped ?? error;
    } finally {
      // A successful handoff is disposed by the adapter when the stream terminates; every
      // failure path must drop the timer and caller listener here.
      if (!handedOff) liveness.dispose();
    }
  }) as typeof fetch;
  return { fetch: fetchImpl, liveness };
}

/** Map an expired liveness window onto the existing provider failure contract. */
export function piInferenceTimeoutError(provider: string, liveness: StreamLiveness): GatewayProtocolError {
  const details = {
    provider,
    providerStatusCode: liveness.timedOutPhase === 'response' ? 502 : 504,
    classification: classifyProviderStatus(502),
    timeoutPhase: liveness.timedOutPhase ?? liveness.phase,
  };
  if (liveness.timedOutPhase === 'response') {
    return new GatewayProtocolError('Provider request timed out before response headers', {
      code: 'provider_error',
      status: 502,
      details,
    });
  }
  return new GatewayProtocolError('Provider stream timed out waiting for upstream activity', {
    code: 'provider_error',
    status: 504,
    details,
  });
}

export function piStatusError(provider: string, error: unknown): GatewayProtocolError | undefined {
  const status = typeof (error as { status?: unknown })?.status === 'number'
    ? (error as { status: number }).status
    : undefined;
  if (status === undefined) {
    return undefined;
  }
  const body = typeof (error as { body?: unknown })?.body === 'string'
    ? (error as { body: string }).body
    : undefined;
  return piResponseError(provider, status, (error as { headers?: Headers }).headers, body);
}

export function piResponseError(provider: string, status: number, headers?: Headers, body?: string): GatewayProtocolError {
  const retryAfter = readProviderRetryAfterHeader(headers);
  return new GatewayProtocolError(`Provider request failed with status ${status}`, {
    code: 'provider_error',
    status,
    details: {
      provider,
      providerStatusCode: status,
      classification: classifyProviderStatus(status, piProviderErrorCode(body)),
      ...(retryAfter ? { retryAfter } : {}),
    },
  });
}

export interface PiEventMappingContext {
  provider: string;
  apiKey: string;
  signal?: AbortSignal;
  getTransportFailure: () => unknown;
  sawEmptyTerminator: () => boolean;
  /** Map a transport failure that was not already normalized by the policy fetch. */
  onTransportFailure: (failure: unknown) => never;
  /** Prefix of the synthetic response id used when the provider sent none. */
  syntheticIdPrefix?: string;
  /** Emit a synthetic response.started when the provider stream carried no id. */
  emitSyntheticStart?: boolean;
  /** Normalize a Pi tool id (Responses combines `call_id|item_id`). Identity by default. */
  toolCallId?: (id: string) => string;
  /** Pre-normalized Gateway events observed on the raw provider stream that pi skips. */
  takeSupplemental?: () => GatewayEvent[];
  /** Raw response id observed before pi exposes it on a partial message. */
  knownResponseId?: () => string | undefined;
  /** Raw terminal finish reason, which pi folds into its own stop-reason form. */
  knownFinishReason?: () => string | undefined;
  /** Consume one synthetic reasoning boundary that pi emits for a summary part end. */
  isSyntheticReasoningBoundary?: (delta: string, contentIndex: number) => boolean;
  /** Drop a text delta pi produced from a Responses refusal, which Gateway never exposed. */
  shouldSuppressTextDelta?: (contentIndex: number) => boolean;
  /** Drop raw reasoning text; the public Gateway contract only carries summaries. */
  shouldSuppressReasoningDelta?: (contentIndex: number) => boolean;
  /**
   * Provider name for `reasoning.signature` events. When set, a completed
   * thinking block with a signature emits the signature the provider streamed.
   */
  reasoningSignatureProvider?: string;
  /** Gateway usage projection; Responses preserves an omitted total, Chat synthesizes one. */
  usage?: (usage: PiUsage | undefined) => GatewayUsage | undefined;
  /** Opaque provider-stream failure for this transport (never includes the raw payload). */
  streamFailure?: () => GatewayProtocolError;
}

/**
 * Map pi's typed assistant events onto the public Gateway event stream. This is
 * the single event-mapping policy for every P3 pi transport; adapters only
 * supply id normalization and supplemental raw-event recovery.
 */
export async function* mapPiAssistantEvents(
  events: AsyncIterable<PiAssistantMessageEvent>,
  context: PiEventMappingContext,
): AsyncIterable<GatewayEvent> {
  const syntheticId = `${context.syntheticIdPrefix ?? 'pi_'}${Date.now().toString(36)}`;
  let started = false;
  let latestPartial: PiAssistantMessage | undefined;
  const toolStates = new Map<number, {
    id?: string;
    name?: string;
    started: boolean;
    pending: string[];
  }>();
  const normalizeCallId = context.toolCallId ?? ((id: string) => id);

  const startEvents = function* (partial?: PiAssistantMessage): Iterable<GatewayEvent> {
    if (started) return;
    if (context.emitSyntheticStart === false && !partial?.responseId && !context.knownResponseId?.()) return;
    started = true;
    yield {
      type: 'response.started',
      id: partial?.responseId ?? context.knownResponseId?.() ?? syntheticId,
    };
  };

  const flushSupplemental = function* (): Iterable<GatewayEvent> {
    for (const event of context.takeSupplemental?.() ?? []) {
      if (event.type === 'response.started') {
        if (started) continue;
        started = true;
        yield event;
        continue;
      }
      yield* startEvents(latestPartial);
      yield event;
    }
  };

  const toolState = (contentIndex: number) => {
    let state = toolStates.get(contentIndex);
    if (!state) {
      state = { started: false, pending: [] };
      toolStates.set(contentIndex, state);
    }
    return state;
  };

  const syncToolBlock = (
    state: { id?: string; name?: string },
    partial: PiAssistantMessage,
    contentIndex: number,
  ) => {
    const block = partial.content[contentIndex];
    if (!block || block.type !== 'toolCall') return;
    if (!state.id && block.id) state.id = normalizeCallId(block.id);
    if (!state.name && block.name) state.name = block.name;
  };

  const mapEvent = function* (event: PiAssistantMessageEvent): Iterable<GatewayEvent> {
    if (event.type === 'text_delta') {
      if (!event.delta) return;
      if (context.shouldSuppressTextDelta?.(event.contentIndex)) return;
      yield* startEvents(event.partial);
      yield { type: 'text.delta', text: event.delta };
      return;
    }
    if (event.type === 'thinking_delta') {
      if (!event.delta) return;
      if (context.shouldSuppressReasoningDelta?.(event.contentIndex)) return;
      if (context.isSyntheticReasoningBoundary?.(event.delta, event.contentIndex)) return;
      yield* startEvents(event.partial);
      // Pi assigns each provider content block its own stable `contentIndex`.
      // Carry it through the normalized boundary so a protocol serializer can
      // keep consecutive native thinking blocks distinct instead of merging
      // them by event type. It is additive: no delta text is interpreted.
      yield { type: 'reasoning.delta', text: event.delta, blockIndex: event.contentIndex };
      return;
    }
    if (event.type === 'thinking_end') {
      // pi folds streaming signature deltas into the finished thinking block;
      // Gateway exposes the signature as its own event for replay continuity.
      const provider = context.reasoningSignatureProvider;
      if (!provider) return;
      const block = event.partial.content[event.contentIndex];
      const signature = block?.type === 'thinking' ? block.thinkingSignature : undefined;
      if (!signature) return;
      yield* startEvents(event.partial);
      yield { type: 'reasoning.signature', provider, signature, blockIndex: event.contentIndex };
      return;
    }
    if (event.type === 'toolcall_start') {
      const state = toolState(event.contentIndex);
      syncToolBlock(state, event.partial, event.contentIndex);
      // Announce as soon as both fields are known; argument deltas may already
      // be buffered if the provider declared them later.
      if (state.id && state.name) {
        yield* startEvents(event.partial);
        yield { type: 'tool.started', callId: state.id, name: state.name };
        state.started = true;
        for (const delta of state.pending) {
          yield { type: 'tool.arguments.delta', callId: state.id, delta };
        }
        state.pending = [];
      }
      return;
    }
    if (event.type === 'toolcall_delta') {
      const state = toolState(event.contentIndex);
      syncToolBlock(state, event.partial, event.contentIndex);
      if (event.delta) {
        state.pending.push(event.delta);
      }
      if (!state.started && state.id && state.name) {
        yield* startEvents(event.partial);
        yield { type: 'tool.started', callId: state.id, name: state.name };
        state.started = true;
        for (const delta of state.pending) {
          yield { type: 'tool.arguments.delta', callId: state.id, delta };
        }
        state.pending = [];
        return;
      }
      // A call id/name can arrive after the first argument fragments, so keep
      // buffering until the call is announced; afterwards forward immediately.
      if (state.started && state.pending.length > 0) {
        for (const delta of state.pending) {
          yield { type: 'tool.arguments.delta', callId: state.id!, delta };
        }
        state.pending = [];
      }
      return;
    }
    if (event.type === 'toolcall_end') {
      const state = toolState(event.contentIndex);
      if (!state.id && event.toolCall.id) state.id = normalizeCallId(event.toolCall.id);
      if (!state.name && event.toolCall.name) state.name = event.toolCall.name;
      if (!state.id) {
        state.id = `call_${event.contentIndex}`;
      }
      if (!state.name) {
        throw new GatewayProtocolError('Provider returned a tool call without a name', {
          code: 'provider_error',
          status: 502,
          details: { provider: context.provider, capability: 'toolCall' },
        });
      }
      if (!state.started) {
        yield* startEvents(event.partial);
        yield { type: 'tool.started', callId: state.id, name: state.name };
        state.started = true;
        for (const delta of state.pending) {
          yield { type: 'tool.arguments.delta', callId: state.id, delta };
        }
        state.pending = [];
      }
      if (event.toolCall.argumentsError) {
        throw new GatewayProtocolError('Provider returned malformed tool arguments', {
          code: 'invalid_tool_arguments',
          status: 400,
          details: { provider: context.provider, callId: state.id },
        });
      }
      yield { type: 'tool.completed', callId: state.id };
      return;
    }
    if (event.type === 'done') {
      yield* flushSupplemental();
      yield* startEvents(event.message);
      const usage = (context.usage ?? piUsageToGateway)(event.message.usage);
      if (usage) {
        yield { type: 'usage', usage };
      }
      yield {
        type: 'response.completed',
        finishReason: context.knownFinishReason?.() ?? piFinishReason(event.message),
      };
      return;
    }
    if (event.type === 'error') {
      if (context.signal?.aborted) {
        throw abortError();
      }
      const failure = context.getTransportFailure();
      if (failure !== undefined) {
        if (failure instanceof GatewayProtocolError) {
          throw failure;
        }
        return context.onTransportFailure(failure);
      }
      if (!started && context.sawEmptyTerminator()) return;
      // Never surface pi's normalized message: it may contain the provider's
      // raw body or credential material.
      throw context.streamFailure?.() ?? new GatewayProtocolError('Provider stream failed', {
        code: 'provider_error',
        status: 502,
        details: {
          provider: context.provider,
          providerStatusCode: 502,
          classification: classifyProviderStatus(502),
        },
      });
    }
    // start/text_start/text_end/thinking_start/thinking_end carry no public
    // Gateway event; their deltas above are authoritative.
  };

  try {
    for await (const event of events) {
      if ('partial' in event && event.partial) {
        latestPartial = event.partial;
      }
      yield* flushSupplemental();
      yield* mapEvent(event);
    }
  } catch (error) {
    if (context.signal?.aborted) {
      throw error;
    }
    // Raw deltas pi skipped (for example an undeclared output slot before a
    // terminal failure) are still part of the public stream up to the error.
    yield* flushSupplemental();
    throw error;
  }
  yield* flushSupplemental();
  if (context.signal?.aborted) {
    throw abortError();
  }
}

export function piFinishReason(message: PiAssistantMessage): string {
  if (message.rawStopReason) {
    return message.rawStopReason;
  }
  if (message.stopReason === 'toolUse') return 'tool_calls';
  if (message.stopReason === 'length') return 'length';
  return 'stop';
}

export function piUsageToGateway(
  usage: PiUsage | undefined,
  options: { synthesizeTotal?: boolean } = {},
): GatewayUsage | undefined {
  if (!usage) return undefined;
  const cacheRead = numberValue(usage.cacheRead);
  const cacheWrite = numberValue(usage.cacheWrite);
  // pi reports prompt tokens excluding cache hits/writes; the Gateway contract
  // (and OpenAI wire format) counts them inside input tokens.
  const inputTokens = numberValue(usage.input) + cacheRead + cacheWrite;
  const outputTokens = numberValue(usage.output);
  const totalTokens = numberValue(usage.totalTokens)
    || (options.synthesizeTotal === false ? 0 : inputTokens + outputTokens);
  if (inputTokens === 0 && outputTokens === 0 && totalTokens === 0) {
    return undefined;
  }
  return {
    inputTokens,
    outputTokens,
    ...(totalTokens > 0 ? { totalTokens } : {}),
    ...(cacheRead > 0 ? { cacheReadTokens: cacheRead } : {}),
    ...(cacheWrite > 0 ? { cacheWriteTokens: cacheWrite } : {}),
  };
}

export function abortError(): Error {
  const error = new Error('Request aborted');
  error.name = 'AbortError';
  return error;
}

/** Only extract a stable provider error code; the body is never retained. */
export function piProviderErrorCode(body: string | undefined): string | undefined {
  if (!body) {
    return undefined;
  }
  try {
    const value = JSON.parse(body) as Record<string, unknown>;
    const error = value.error && typeof value.error === 'object'
      ? value.error as Record<string, unknown>
      : undefined;
    const codes = [error?.code, error?.type, value.code, value.type].map(code =>
      typeof code === 'string' && code.length <= 64 && /^[a-zA-Z0-9_.-]+$/u.test(code) ? code : undefined);
    return selectProviderErrorCode(...codes);
  } catch {
    return undefined;
  }
}

/** Observe the first SSE data record with a bounded prefix. The SDK still parses the original stream. */
function observeEmptyTerminator(response: Response, onEmpty: () => void): Response {
  if (!response.body) return response;
  const decoder = new TextDecoder();
  let prefix = '';
  let bytesInspected = 0;
  let inspected = false;
  const body = response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      if (!inspected) {
        const part = chunk.subarray(0, 4096 - bytesInspected);
        prefix += decoder.decode(part, { stream: true });
        bytesInspected += part.byteLength;
        const first = /(?:^|\n)data:[ \t]*([^\r\n]*)\r?\n/.exec(prefix);
        inspected = Boolean(first) || bytesInspected === 4096;
        if (first?.[1].trim() === '[DONE]') onEmpty();
        if (inspected) prefix = '';
      }
      controller.enqueue(chunk);
    },
  }));
  return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
}

/** A complete SSE record as the shared provider parser exposes it. */
export interface PiSseFrame {
  event?: string;
  data: string;
}

/** A line or frame larger than this is dropped before it can reach a predicate. */
export const PI_SSE_FRAME_LIMIT_CHARS = 64 * 1024;

/**
 * Observe complete, bounded SSE frames without changing the bytes pi parses.
 *
 * The predicate runs only after a blank-line terminator, so a data line split
 * across chunks cannot be mistaken for a complete frame. It returns a typed
 * value for the first match; later frames are ignored. CRLF/LF/CR lines and a
 * CRLF split across chunks are preserved; an oversized line/frame is dropped
 * before the predicate runs. This is a read-through stream, never a tee: the
 * caller's original chunk is enqueued unchanged and no queue or unbounded copy
 * is retained.
 */
export function observePiSseFrames<T>(
  response: Response,
  signal: AbortSignal | undefined,
  match: (frame: PiSseFrame) => T | undefined,
  onMatch: (value: T) => void,
): Response {
  if (!response.body) return response;
  const source = response.body.getReader();
  const decoder = new TextDecoder();
  let line = '';
  let lineTooLong = false;
  let skipLineFeed = false;
  let frameEvent: string | undefined;
  let frameData: string[] = [];
  let frameChars = 0;
  let frameTooLong = false;
  let captured = false;
  let settled = false;
  let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
  // The caller's abort must terminate the body immediately. Waiting for the
  // pending read to settle would leave pi's parser blocked on a live stream.
  const fail = (error: unknown) => {
    if (settled) return;
    settled = true;
    signal?.removeEventListener('abort', onAbort);
    try {
      controller?.error(error);
    } catch {
      // The body was already closed by the consumer.
    }
  };
  const onAbort = () => {
    void source.cancel().catch(() => undefined);
    fail(abortError());
  };
  const resetFrame = () => {
    frameEvent = undefined;
    frameData = [];
    frameChars = 0;
    frameTooLong = false;
  };
  const dispatchFrame = () => {
    if (!captured && !frameTooLong && frameData.length > 0) {
      let value: T | undefined;
      try {
        value = match({ event: frameEvent, data: frameData.join('\n') });
      } catch {
        // A predicate must never turn an untrusted frame into a stream failure.
        value = undefined;
      }
      if (value !== undefined) {
        captured = true;
        onMatch(value);
      }
    }
    resetFrame();
  };
  const processLine = (text: string) => {
    if (lineTooLong) {
      // The line was already dropped. It still counts toward the frame bound,
      // and it is never a blank separator.
      frameTooLong = true;
      line = '';
      lineTooLong = false;
      return;
    }
    if (text.length === 0) {
      dispatchFrame();
      return;
    }
    if (text.startsWith(':')) return;
    frameChars += text.length + 1;
    if (frameChars > PI_SSE_FRAME_LIMIT_CHARS) {
      frameTooLong = true;
      frameData = [];
      frameEvent = undefined;
      return;
    }
    const separator = text.indexOf(':');
    const field = separator === -1 ? text : text.slice(0, separator);
    const value = separator === -1 ? '' : text.slice(separator + 1).replace(/^ /u, '');
    if (field === 'event') {
      frameEvent = value;
    } else if (field === 'data') {
      frameData.push(value);
    }
  };
  const consume = (text: string) => {
    for (const char of text) {
      if (skipLineFeed) {
        skipLineFeed = false;
        if (char === '\n') continue;
      }
      if (char === '\r') {
        processLine(line);
        line = '';
        lineTooLong = false;
        skipLineFeed = true;
      } else if (char === '\n') {
        processLine(line);
        line = '';
        lineTooLong = false;
      } else if (!lineTooLong) {
        line += char;
        if (line.length > PI_SSE_FRAME_LIMIT_CHARS) {
          line = '';
          lineTooLong = true;
        }
      }
    }
  };
  const flush = () => {
    // Match the shared provider parser: remaining line-terminated text at EOF
    // is the final event even without a trailing blank line.
    if (lineTooLong || line.length > 0) processLine(line);
    line = '';
    lineTooLong = false;
    skipLineFeed = false;
    dispatchFrame();
  };
  const body = new ReadableStream<Uint8Array>({
    start(streamController) {
      // Register here so an already-aborted signal can still fail this body
      // instead of leaving pi's reader pending forever.
      controller = streamController;
      if (signal?.aborted) onAbort();
      else signal?.addEventListener('abort', onAbort, { once: true });
    },
    async pull(streamController) {
      if (settled) return;
      let chunk: ReadableStreamReadResult<Uint8Array>;
      try {
        chunk = await source.read();
      } catch (error) {
        fail(signal?.aborted ? abortError() : error);
        return;
      }
      if (settled) return;
      if (chunk.done) {
        settled = true;
        signal?.removeEventListener('abort', onAbort);
        if (!captured) {
          const trailing = decoder.decode();
          if (trailing) consume(trailing);
          flush();
        }
        streamController.close();
        return;
      }
      if (!captured) {
        consume(decoder.decode(chunk.value, { stream: true }));
      }
      try {
        streamController.enqueue(chunk.value);
      } catch {
        // A concurrent abort already errored the body.
      }
    },
    cancel() {
      settled = true;
      signal?.removeEventListener('abort', onAbort);
      return source.cancel();
    },
  });
  return new Response(body, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}

async function readBoundedResponseText(response: Response, limitBytes: number): Promise<string> {
  if (!response.body) {
    return '';
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let completed = false;
  try {
    while (total < limitBytes) {
      const { done, value } = await reader.read();
      if (done) {
        completed = true;
        break;
      }
      const remaining = limitBytes - total;
      const chunk = value.byteLength > remaining ? value.slice(0, remaining) : value;
      chunks.push(chunk);
      total += chunk.byteLength;
      if (value.byteLength > remaining) break;
    }
  } finally {
    try {
      if (!completed) {
        await reader.cancel().catch(() => undefined);
      }
    } finally {
      reader.releaseLock();
    }
  }
  const output = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    output.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(output);
}

function numberValue(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}
