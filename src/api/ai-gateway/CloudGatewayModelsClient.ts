import { setTimeout as delay } from 'node:timers/promises';
import { gatewayInvocationHeaders, type GatewayInvocationMetadata } from './InvocationMetadata';
import { getLoggerFor } from 'global-logger-factory';
import type { AuthContext } from '../auth/AuthContext';
import { GatewayProtocolError } from './errors';
import type { GatewayEvent, GatewayProtocol } from './types';
import type { GatewayModelProjection } from './routing/ModelRouter';
import { gatewayModelIdentity, parseGatewayModelList } from './models/GatewayModelProjection';
import { parseSseStream, type ProviderSseEvent } from '../service/provider-http-transport';
import {
  parseAnthropicMessagesSse,
  parseCompatibleChatSse,
  parseOpenAiResponsesSse,
} from './providers/ProviderRuntimeAdapter';
import { retryAfterDelayMs } from '../../util/retry-after';
import {
  DEFAULT_INFERENCE_IDLE_MS,
  StreamLiveness,
  callerAbortReason,
  streamWithLiveness,
} from './StreamLiveness';

const DEFAULT_TIMEOUT_MS = 3_000;
const INFERENCE_TIMEOUT_MS = DEFAULT_INFERENCE_IDLE_MS;
/** A supplier that is briefly unavailable must not fail the owner's chat or task. */
const UNAVAILABLE_RETRY_MS = [ 500, 2_000, 5_000 ] as const;

const PROTOCOL_PATH: Record<GatewayProtocol, string> = {
  chatCompletions: '/v1/chat/completions',
  responses: '/v1/responses',
  anthropic: '/v1/messages',
};

/** Keep the pre-extraction Cloud timeout contract: 502 before headers, 504 during the stream. */
function livenessTimeoutError(liveness: StreamLiveness): GatewayProtocolError {
  if (liveness.timedOutPhase === 'response') {
    return new GatewayProtocolError('Cloud inference is unreachable', {
      code: 'provider_error',
      status: 502,
    });
  }
  return new GatewayProtocolError('Cloud stream timed out waiting for upstream activity', {
    code: 'provider_error',
    status: 504,
  });
}

async function cancelResponseBody(response: Response | undefined): Promise<void> {
  try {
    await response?.body?.cancel();
  } catch {
    // Already errored, locked or closed by the parser (or by the transport after an abort).
  }
}

export interface CloudGatewayModelsClientOptions {
  cloudGatewayOrigin: string;
  /**
   * Upstream API base that already carries its version prefix (for example `http://ai-gateway/v1`).
   * When set, `/v1/...` paths are resolved beneath it instead of the origin root.
   */
  apiBaseUrl?: string;
  /** Overrides how the upstream is authenticated; defaults to forwarding the caller's Solid Bearer token. */
  authorize?: (auth: AuthContext) => string | undefined;
  /** Last-moment request body rewrite (model mapping, end-user attribution). */
  rewriteBody?: (body: unknown, auth: AuthContext) => unknown;
  /**
   * This client authenticates with a deployment-held secret instead of the caller's forwarded
   * identity. Such a client must never surface upstream text (it can echo the key) and must not
   * follow redirects with the Authorization header: `redirect: 'error'` keeps the secret on the
   * configured origin.
   */
  deploymentOwned?: boolean;
  fetch?: typeof fetch;
  timeoutMs?: number;
  inferenceTimeoutMs?: number;
  /** Pauses before a deployment-owned request is sent again after HTTP 503. */
  unavailableRetryMs?: readonly number[];
}

/**
 * Local `/v1/models` splices Cloud's `/v1/models` by forwarding the caller's
 * Solid identity. Local inference without a usable Pod credential uses the
 * same identity on Cloud `/v1/chat/completions` (and sibling protocol
 * routes). Cloud recognizes that identity; this client never writes Cloud
 * rows into the Pod and never sends provider keys or local client secrets.
 */
export class CloudGatewayModelsClient {
  private readonly logger = getLoggerFor(this);
  public readonly modelsUrl: string;
  private readonly origin: string;
  private readonly apiBase?: string;
  private readonly authorize: (auth: AuthContext) => string | undefined;
  private readonly rewriteBody?: (body: unknown, auth: AuthContext) => unknown;
  private readonly deploymentOwned: boolean;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  private readonly inferenceTimeoutMs: number;
  private readonly unavailableRetryMs: readonly number[];

  public constructor(options: CloudGatewayModelsClientOptions) {
    this.origin = `${options.cloudGatewayOrigin.replace(/\/+$/u, '')}/`;
    this.apiBase = options.apiBaseUrl ? `${options.apiBaseUrl.replace(/\/+$/u, '')}/` : undefined;
    this.authorize = options.authorize ?? callerIdentityAuthorization;
    this.rewriteBody = options.rewriteBody;
    this.deploymentOwned = options.deploymentOwned === true;
    this.modelsUrl = this.upstreamUrl('/v1/models');
    this.fetchImpl = options.fetch ?? fetch;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.inferenceTimeoutMs = options.inferenceTimeoutMs ?? INFERENCE_TIMEOUT_MS;
    // The forwarded-identity client reaches a Gateway that already does this for its own upstream.
    this.unavailableRetryMs = this.deploymentOwned ? options.unavailableRetryMs ?? UNAVAILABLE_RETRY_MS : [];
  }

  private upstreamUrl(path: string): string {
    return this.apiBase
      ? new URL(path.replace(/^\/v1\//u, ''), this.apiBase).href
      : new URL(path, this.origin).href;
  }

  public async listModels(auth: AuthContext): Promise<GatewayModelProjection[]> {
    const authorization = this.authorize(auth);
    if (!authorization) {
      return [];
    }

    try {
      const response = await this.fetchImpl(this.modelsUrl, {
        method: 'GET',
        headers: {
          accept: 'application/json',
          authorization,
        },
        signal: AbortSignal.timeout(this.timeoutMs),
        ...(this.deploymentOwned ? { redirect: 'error' as const } : {}),
      });
      if (!response.ok) {
        this.logger.warn(`Cloud /v1/models returned ${response.status}; keeping local models only`);
        await response.arrayBuffer().catch(() => undefined);
        return [];
      }
      return parseGatewayModelList(await response.json(), { fallbackOwner: 'cloud' });
    } catch (error) {
      this.logger.warn(`Cloud /v1/models unreachable; keeping local models only: ${safeFailureCode(error)}`);
      return [];
    }
  }

  public async completeJson(input: {
    auth: AuthContext;
    protocol: GatewayProtocol;
    body: unknown;
    signal?: AbortSignal;
    invocationMetadata?: GatewayInvocationMetadata;
  }): Promise<Record<string, unknown>> {
    const response = await this.inferenceResponse({
      ...input,
      stream: false,
      accept: 'application/json',
    });
    const payload = await readJsonObject(response, this.deploymentOwned);
    if (!response.ok) {
      throw cloudInferenceError(
        response.status,
        payload,
        this.deploymentOwned,
        trustedRetryAfter(response),
      );
    }
    if (!payload) {
      // Only a deployment-owned upstream gets here: a 2xx body that is not a JSON object is a
      // protocol failure, never a successful empty answer. The raw text is never surfaced.
      throw new GatewayProtocolError('Deployment model inference failed', {
        code: 'provider_error',
        status: 502,
      });
    }
    return payload;
  }

  public async *executeStream(input: {
    auth: AuthContext;
    protocol: GatewayProtocol;
    body: unknown;
    signal?: AbortSignal;
    invocationMetadata?: GatewayInvocationMetadata;
  }): AsyncIterable<GatewayEvent> {
    const liveness = new StreamLiveness(this.inferenceTimeoutMs, input.signal);
    let response: Response | undefined;
    let completed = false;
    let upstreamError = false;
    try {
      response = await this.inferenceResponse({
        ...input,
        stream: true,
        accept: 'text/event-stream',
        liveness,
      });
      liveness.responseReceived();
      if (!response.ok) {
        // The upstream status and (for the forwarded-identity client) its error text are the
        // meaningful failure; a slow or truncated error body must not replace them with a timeout.
        upstreamError = true;
        const payload = await readJsonObject(response, this.deploymentOwned).catch(() => undefined);
        throw cloudInferenceError(
          response.status,
          payload,
          this.deploymentOwned,
          trustedRetryAfter(response),
        );
      }
      const events = this.protocolStream(response, input.protocol, input.auth);
      yield* streamWithLiveness(events, liveness);
      completed = true;
    } catch (error) {
      if (input.signal?.aborted) {
        throw callerAbortReason(input.signal);
      }
      if (upstreamError) {
        throw error;
      }
      if (liveness.expired) {
        const timeout = livenessTimeoutError(liveness);
        // A deployment-owned failure stays opaque and key-free; only its status is tightened.
        if (this.deploymentOwned) {
          throw new GatewayProtocolError('Deployment model stream failed', {
            code: 'provider_error',
            status: timeout.status,
          });
        }
        throw timeout;
      }
      throw error;
    } finally {
      liveness.dispose();
      if (!completed) {
        await cancelResponseBody(response);
      }
    }
  }

  /**
   * Both handoff paths decode the canonical upstream protocols with the same strict parsers used
   * by Provider runtimes. A real Responses/Messages transcript (`response.output_text.delta`,
   * tools, usage, `response.completed`/`message_stop`) and a full compatible Chat transcript
   * (reasoning, tools, finish chunk, usage-only chunk, `[DONE]`) therefore mean the same thing
   * whether the request is forwarded with the caller identity or authenticated by the deployment.
   *
   * Every deployment-owned reader/protocol failure is replaced with an opaque Gateway error: a
   * malformed frame or upstream error can quote the deployment key, and neither its message,
   * stack, cause nor details may leave this method. The forwarded-identity client keeps the
   * upstream message, which the Cloud gateway wrote for this caller.
   */
  private async *protocolStream(
    response: Response,
    protocol: GatewayProtocol,
    auth: AuthContext,
  ): AsyncIterable<GatewayEvent> {
    if (!response.body) {
      throw streamEndedError(this.deploymentOwned, 'before emitting any gateway event');
    }
    const secret = this.deploymentOwned
      ? this.authorize(auth)?.replace(/^Bearer\s+/iu, '')
      : undefined;
    let decoder: AsyncIterable<GatewayEvent>;
    try {
      const events = parseSseStream(response.body);
      decoder = protocol === 'responses'
        ? parseOpenAiResponsesSse(events, secret)
        : protocol === 'chatCompletions'
          ? chatProtocolEvents(events, secret, {
            fallbackId: this.deploymentOwned ? 'deployment' : 'cloud',
            deriveId: !this.deploymentOwned,
          })
          : parseAnthropicMessagesSse(events, secret);
    } catch (error) {
      throw this.deploymentOwned ? opaqueDeploymentStreamError(error) : error;
    }
    let started = false;
    let completed = false;
    try {
      for await (const event of decoder) {
        if (event.type === 'response.started') {
          started = true;
        } else if (!started) {
          // Compatible transcripts may omit the assistant role (Chat) or the opening frame
          // (Messages) that the shared decoders use to announce a response. Keep the existing
          // envelope without inventing text.
          started = true;
          yield { type: 'response.started', id: this.deploymentOwned ? 'deployment' : 'cloud' };
        }
        if (event.type === 'response.completed') {
          completed = true;
        }
        yield event;
      }
    } catch (error) {
      throw this.deploymentOwned ? opaqueDeploymentStreamError(error) : error;
    }
    if (!completed) {
      throw streamEndedError(
        this.deploymentOwned,
        started ? 'before completion' : 'before emitting any gateway event',
      );
    }
  }

  private async inferenceResponse(input: {
    auth: AuthContext;
    protocol: GatewayProtocol;
    body: unknown;
    stream: boolean;
    accept: string;
    signal?: AbortSignal;
    invocationMetadata?: GatewayInvocationMetadata;
    /** Streaming liveness guard; absent for the non-streaming JSON contract. */
    liveness?: StreamLiveness;
  }): Promise<Response> {
    const authorization = this.authorize(input.auth);
    if (!authorization) {
      throw new GatewayProtocolError('Cloud inference requires a forwardable Solid Bearer identity', {
        code: 'credential_unavailable',
        status: 403,
      });
    }
    const timeout = input.liveness ? undefined : AbortSignal.timeout(this.inferenceTimeoutMs);
    const linked = input.liveness
      ? input.liveness.signal
      : input.signal && timeout
        ? AbortSignal.any([input.signal, timeout])
        : input.signal ?? timeout;
    const url = this.upstreamUrl(PROTOCOL_PATH[input.protocol]);
    const rewritten = this.rewriteBody ? this.rewriteBody(input.body, input.auth) : input.body;
    const body = withStreamFlag(rewritten, input.stream);
    try {
      for (let attempt = 0; ; attempt += 1) {
        const response = await this.fetchImpl(url, {
          method: 'POST',
          headers: {
            ...gatewayInvocationHeaders(input.invocationMetadata),
            accept: input.accept,
            authorization,
            'content-type': 'application/json',
          },
          body: JSON.stringify(body),
          signal: linked,
          ...(this.deploymentOwned ? { redirect: 'error' as const } : {}),
        });
        // 503 says the request was not taken on, so nothing was generated and sending it again is safe.
        if (response.status !== 503 || attempt >= this.unavailableRetryMs.length) {
          return response;
        }
        await cancelResponseBody(response);
        this.logger.info(`Deployment model is unavailable; asking again (${attempt + 1}/${this.unavailableRetryMs.length})`);
        await delay(this.unavailableRetryMs[attempt], undefined, { signal: linked });
      }
    } catch (error) {
      if (input.signal?.aborted) {
        throw callerAbortReason(input.signal);
      }
      if (input.liveness?.expired) {
        throw livenessTimeoutError(input.liveness);
      }
      this.logger.warn(`Cloud ${PROTOCOL_PATH[input.protocol]} unreachable: ${safeFailureCode(error)}`);
      throw new GatewayProtocolError('Cloud inference is unreachable', {
        code: 'provider_error',
        status: 502,
        // A raw fetch error can carry the request URL, headers or response text. A
        // deployment-owned client never retains it; the forwarded-identity contract keeps it.
        ...(this.deploymentOwned ? {} : { cause: error }),
      });
    }
  }
}

export function resolveCloudModelsGatewayOrigin(input: {
  edition: string;
  oidcIssuer?: string;
  solidBaseUrl?: string;
  publicUrl?: string;
}): string | undefined {
  if (input.edition !== 'local') {
    return undefined;
  }
  const issuer = input.oidcIssuer?.trim();
  if (!issuer) {
    return undefined;
  }
  const origin = originOf(issuer);
  if (!origin) {
    return undefined;
  }
  const localOrigins = new Set(
    [input.solidBaseUrl, input.publicUrl]
      .map((value) => originOf(value))
      .filter((value): value is string => Boolean(value)),
  );
  if (localOrigins.has(origin)) {
    return undefined;
  }
  return origin;
}

export function unionGatewayModelLists(
  local: readonly GatewayModelProjection[],
  cloud: readonly GatewayModelProjection[],
): GatewayModelProjection[] {
  const seen = new Set<string>();
  const merged: GatewayModelProjection[] = [];
  for (const model of [...local, ...cloud]) {
    const key = gatewayModelIdentity(model);
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    merged.push(model);
  }
  return merged;
}

export function callerIdentityAuthorization(auth: AuthContext): string | undefined {
  if (auth.type !== 'solid') {
    return undefined;
  }
  if (auth.tokenType === 'DPoP' || typeof auth.dpopProof === 'string') {
    return undefined;
  }
  const accessToken = auth.accessToken?.trim();
  if (!accessToken) {
    return undefined;
  }
  return `Bearer ${accessToken}`;
}

function withStreamFlag(body: unknown, stream: boolean): unknown {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return body;
  }
  return { ...(body as Record<string, unknown>), stream };
}

async function readJsonObject(
  response: Response,
  strict = false,
): Promise<Record<string, unknown> | undefined> {
  const payload = await response.json().catch(() => undefined);
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return strict ? undefined : {};
  }
  return payload as Record<string, unknown>;
}

/**
 * Upstream failure as the gateway reports it.
 *
 * The forwarded-identity client keeps the upstream message (the Cloud gateway wrote it for this
 * caller). A deployment-owned client must not: an ai-gateway/LiteLLM error routinely quotes the
 * submitted key or request, and that text would reach logs and the browser. For that client only a
 * status-derived message and a whitelisted machine code survive.
 */
function cloudInferenceError(
  status: number,
  payload: Record<string, unknown> | undefined,
  deploymentOwned = false,
  retryAfter?: string,
): GatewayProtocolError {
  const error = payload?.error;
  const record = error && typeof error === 'object' && !Array.isArray(error)
    ? error as Record<string, unknown>
    : undefined;
  const details = retryAfter ? { retryAfter } : undefined;
  if (deploymentOwned) {
    const code = record?.code === 'model_not_available' || record?.code === 'credential_unavailable' || record?.code === 'invalid_request'
      ? record.code
      : 'provider_error';
    const upstreamStatus = typeof record?.status === 'number'
      && Number.isInteger(record.status) && record.status >= 400 && record.status <= 599
      ? record.status
      : status;
    return new GatewayProtocolError('Deployment model inference failed', {
      code,
      status: upstreamStatus,
      ...(details ? { details } : {}),
    });
  }
  const message = typeof record?.message === 'string' && record.message.trim()
    ? record.message.trim()
    : `Cloud inference failed with HTTP ${status}`;
  const code = record?.code === 'model_not_available' || record?.code === 'credential_unavailable' || record?.code === 'invalid_request'
    ? record.code
    : 'provider_error';
  return new GatewayProtocolError(message, {
    code,
    status: typeof record?.status === 'number' ? record.status : status,
    ...(details ? { details } : {}),
  });
}

/** The upstream's `Retry-After` is trusted only when it parses as delay-seconds or an HTTP date. */
function trustedRetryAfter(response: Response): string | undefined {
  const value = response.headers.get('retry-after')?.trim();
  return value && retryAfterDelayMs(value) !== undefined ? value : undefined;
}

/** Truncation/empty-stream failure, opaque for the deployment-owned client. */
function streamEndedError(deploymentOwned: boolean, detail: string): GatewayProtocolError {
  return new GatewayProtocolError(
    deploymentOwned ? 'Deployment model stream failed' : `Cloud stream ended ${detail}`,
    { code: 'provider_error', status: 502 },
  );
}

/**
 * Canonical Chat completion ordering and trace identity.
 *
 * A standard Chat transcript sends the `finish_reason` chunk first, then an optional usage-only
 * chunk, then `[DONE]`. The shared decoder announces completion at the finish chunk, so consuming
 * it eagerly would drop the trailing usage. Hold completion until the decoder is exhausted, and
 * yield every later metadata event first. The shared decoder also announces the response only on
 * an assistant-role delta; compatible providers may omit it, so supply the upstream `id` as the
 * envelope instead of inventing text.
 */
async function* chatProtocolEvents(
  events: AsyncIterable<ProviderSseEvent>,
  secret: string | undefined,
  envelope: { fallbackId: string; deriveId: boolean },
): AsyncIterable<GatewayEvent> {
  let upstreamId: string | undefined;
  let sawDone = false;
  const tapped = async function*(): AsyncIterable<ProviderSseEvent> {
    for await (const event of events) {
      if (event.data === '[DONE]') {
        // `[DONE]` is the canonical Chat terminator, not a payload. End the decoder here so a
        // provider that keeps the socket open cannot hang the completion, and so the SSE reader
        // closes/cancels its body as soon as the answer is finished.
        sawDone = true;
        return;
      }
      if (envelope.deriveId && !upstreamId) {
        try {
          const parsed = JSON.parse(event.data) as { id?: unknown };
          if (typeof parsed?.id === 'string' && parsed.id.trim()) {
            upstreamId = parsed.id.trim();
          }
        } catch {
          // The canonical decoder ignores malformed frames and so does the id tap.
        }
      }
      yield event;
    }
  };
  let started = false;
  let completion: GatewayEvent | undefined;
  for await (const event of parseCompatibleChatSse(tapped(), secret)) {
    if (event.type === 'response.started') {
      // A new response identity closes the previous one; its trailing usage has already been
      // emitted by the canonical decoder above.
      if (completion) {
        yield completion;
        completion = undefined;
        started = false;
      }
      started = true;
      yield event;
    } else if (event.type === 'response.completed') {
      completion = event;
      started = true;
    } else {
      if (!started) {
        started = true;
        yield { type: 'response.started', id: upstreamId ?? envelope.fallbackId };
      }
      yield event;
      if (completion) {
        // The trailing metadata (normally a usage-only chunk) is now captured. Emit it before the
        // terminal event and finish here instead of waiting for `[DONE]` or for the socket to
        // close, either of which a provider may delay.
        yield completion;
        return;
      }
    }
  }
  if (completion) {
    if (!started) {
      yield { type: 'response.started', id: upstreamId ?? envelope.fallbackId };
    }
    yield completion;
  } else if (sawDone && started) {
    // `[DONE]` is an explicit terminal marker: a provider may omit the finish chunk. Its absence
    // is not truncation, so complete with the canonical default instead of failing the stream.
    yield { type: 'response.completed', finishReason: 'stop' };
  }
}

function originOf(value: string | undefined): string | undefined {
  if (!value?.trim()) {
    return undefined;
  }
  try {
    return new URL(value).origin;
  } catch {
    return undefined;
  }
}

/**
 * Error diagnostics safe for a log line: a machine code, never the free-form message. Fetch
 * failures carry request URLs and sometimes request text in `message`, and the deployment-owned
 * upstream also sees the Authorization header.
 */
const SAFE_FETCH_FAILURE_CODES = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'ENOTFOUND',
  'EAI_AGAIN',
  'ETIMEDOUT',
  'EPIPE',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
  'UND_ERR_SOCKET',
  'UND_ERR_CLOSED',
  'UND_ERR_ABORTED',
  'ERR_INVALID_URL',
  'CERT_HAS_EXPIRED',
  'ERR_TLS_CERT_ALTNAME_INVALID',
]);

/** Deployment-owned failure diagnostics: a known transport code, never arbitrary error text. */
function safeFailureCode(error: unknown): string {
  if (error instanceof Error && error.name === 'AbortError') {
    return 'aborted';
  }
  const code = (error as { code?: unknown } | undefined)?.code;
  if (typeof code === 'string' && SAFE_FETCH_FAILURE_CODES.has(code)) {
    return code;
  }
  if (error instanceof Error && error.name === 'TypeError') {
    return 'network_error';
  }
  return 'request_failed';
}

function opaqueDeploymentStreamError(error: unknown): never {
  const status = error instanceof GatewayProtocolError && error.status >= 400 && error.status <= 599
    ? error.status
    : 502;
  throw new GatewayProtocolError('Deployment model stream failed', {
    code: 'provider_error',
    status,
  });
}
