import type { ServerResponse } from 'node:http';
import { getLoggerFor } from 'global-logger-factory';
import type { ApiServer } from '../ApiServer';
import type { AuthenticatedRequest } from '../middleware/AuthMiddleware';
import { readBoundedJsonBody } from '../http/readBoundedJsonBody';
import { readBoundedBuffer } from '../http/readBoundedBuffer';
import { GatewayProtocolError, normalizeGatewayError } from '../ai-gateway/errors';
import type { AiGatewayService } from '../ai-gateway/AiGatewayService';
import {
  applyConciseVoiceStyle,
  CONCISE_VOICE_HEADER,
  DEFAULT_AUDIO_SPEECH_JSON_LIMIT_BYTES,
  DEFAULT_AUDIO_TRANSCRIPTION_LIMIT_BYTES,
  parseSpeechRequest,
  parseTranscriptionMultipart,
} from '../ai-gateway/audio';
import {
  DEFAULT_DECISION_BODY_LIMIT_BYTES,
  parseDecisionRequest,
  serializeDecisionResponse,
} from '../ai-gateway/decisions';
import { LOCAL_EXECUTION_PROOF_HEADER } from '../ai-gateway/auth/LocalExecutionProof';
import { readGatewayInvocationMetadata } from '../ai-gateway/InvocationMetadata';
import {
  parseTieredRoutingHeaders,
  type RoutingPolicyId,
} from '../ai-gateway/routing/TieredModelRouter';
import { retryAfterHeaderValue } from '../../util/retry-after';
import {
  hashTaskModelDiagnosticSession,
  selectTaskModelDiagnosticReceipt,
  TASK_GATEWAY_DIAGNOSTIC_CODES,
  type TaskGatewayDiagnosticReceipt,
} from '../../util/task-model-diagnostics';
import type {
  GatewayEvent,
  GatewayEventSerializer,
  GatewayProtocol,
  GatewayProtocolFrontend,
  GatewayStreamContext,
  GatewayUsage,
} from '../ai-gateway/types';
import { gatewaySseEventName } from '../ai-gateway/types';

export interface AiGatewayHandlerOptions {
  service: AiGatewayService;
  jsonBodyLimitBytes?: number;
  audioTranscriptionBodyLimitBytes?: number;
  audioSpeechBodyLimitBytes?: number;
  acceptanceEndpointsEnabled?: boolean;
}

const DEFAULT_JSON_BODY_LIMIT_BYTES = 2 * 1024 * 1024;

/**
 * What a finished inference is allowed to leave in the logs: routing and cost
 * metadata only. Prompt, completion and credential material must never be
 * logged, so this summary deliberately carries no message content.
 */
interface InferenceLogSummary {
  protocol: GatewayProtocol;
  model?: string;
  stream: boolean;
  startedAt: number;
  outcome: 'completed' | 'failed' | 'disconnected';
  events?: number;
  finishReason?: string;
  usage?: GatewayUsage;
  routingPolicy?: RoutingPolicyId;
  tier?: 'tier1' | 'tier2';
  fallback?: boolean;
}

interface InferenceStreamOutcome {
  events: number;
  outcome: InferenceLogSummary['outcome'];
  finishReason?: string;
  usage?: GatewayUsage;
  failure?: TaskGatewayFailure;
}

type TaskGatewayFailure = Pick<TaskGatewayDiagnosticReceipt, 'code' | 'underlyingErrorStatus'>;
const TASK_GATEWAY_CODES = new Set<TaskGatewayFailure['code']>(TASK_GATEWAY_DIAGNOSTIC_CODES);

export function registerAiGatewayRoutes(
  server: ApiServer,
  options: AiGatewayHandlerOptions,
): void {
  const handler = new AiGatewayHandler(options);
  server.post('/v1/responses', (request, response) => handler.handleInference(request, response, 'responses'));
  server.post('/v1/messages', (request, response) => handler.handleInference(request, response, 'anthropic'));
  server.post('/v1/chat/completions', (request, response) => handler.handleInference(request, response, 'chatCompletions'));
  server.post('/v1/decisions', (request, response) => handler.handleDecision(request, response));
  server.post('/v1/audio/transcriptions', (request, response) => handler.handleAudioTranscription(request, response));
  server.post('/v1/audio/speech', (request, response) => handler.handleAudioSpeech(request, response));
  server.get('/v1/models', (request, response) => handler.handleModels(request, response));
  if (options.acceptanceEndpointsEnabled === true) {
    server.get('/v1/xpod/acceptance/provenance', (request, response) => handler.handleAcceptanceProvenance(request, response));
  }
}

export class AiGatewayHandler {
  private readonly logger = getLoggerFor(this);
  private readonly service: AiGatewayService;
  private readonly jsonBodyLimitBytes: number;
  private readonly audioTranscriptionBodyLimitBytes: number;
  private readonly audioSpeechBodyLimitBytes: number;

  public constructor(options: AiGatewayHandlerOptions) {
    this.service = options.service;
    this.jsonBodyLimitBytes = options.jsonBodyLimitBytes ?? DEFAULT_JSON_BODY_LIMIT_BYTES;
    this.audioTranscriptionBodyLimitBytes = options.audioTranscriptionBodyLimitBytes ?? DEFAULT_AUDIO_TRANSCRIPTION_LIMIT_BYTES;
    this.audioSpeechBodyLimitBytes = options.audioSpeechBodyLimitBytes ?? DEFAULT_AUDIO_SPEECH_JSON_LIMIT_BYTES;
  }

  public async handleInference(
    request: AuthenticatedRequest,
    response: ServerResponse,
    protocol: GatewayProtocol,
  ): Promise<void> {
    const startedAt = Date.now();
    // Observation only: preserve the existing body/header validation ordering.
    let correlationHash: string | undefined;
    try {
      correlationHash = hashTaskModelDiagnosticSession(readGatewayInvocationMetadata(request.headers, request.rawHeaders).sessionId);
    } catch { /* Invalid invocation metadata is rejected by the existing path. */ }
    const bodyResult = await readBoundedJsonBody(request, { limitBytes: this.jsonBodyLimitBytes });
    if (!bodyResult.ok) {
      const error = new GatewayProtocolError(bodyResult.error, {
        code: 'invalid_request',
        status: bodyResult.status,
      });
      this.sendGatewayError(response, error);
      this.logTaskGatewayFailure(correlationHash, response, protocol, startedAt, false, taskGatewayFailure(error));
      return;
    }

    const model = readRequestedModel(bodyResult.value);
    const controller = new AbortController();
    const abort = (): void => controller.abort();
    response.once('close', abort);

    try {
      const metadata = readGatewayInvocationMetadata(request.headers, request.rawHeaders);
      const routing = parseTieredRoutingHeaders(request.headers, request.rawHeaders);
      const proof = request.headers[LOCAL_EXECUTION_PROOF_HEADER];
      const provesExecution = request.auth?.type === 'solid' && typeof proof === 'string' && metadata.sessionId;
      const auth = provesExecution
        ? { ...request.auth!, localExecutionProof: proof, localExecutionSession: metadata.sessionId }
        : request.auth;
      const invocationMetadata = provesExecution ? { userAgent: metadata.userAgent } : metadata;
      const requestBody = protocol === 'chatCompletions'
        ? applyConciseVoiceStyle(bodyResult.value, request.headers[CONCISE_VOICE_HEADER])
        : bodyResult.value;
      const stream = isStreamRequest(requestBody);
      if (!stream) {
        const result = await this.service.complete({
          auth: auth!,
          protocol,
          body: requestBody,
          signal: controller.signal,
          invocationMetadata,
          ...(routing ? { routing } : {}),
        });
        sendJson(response, 200, result);
        this.logInference({
          protocol,
          model: readResultModel(result) ?? model,
          stream: false,
          startedAt,
          outcome: 'completed',
          finishReason: readResultFinishReason(result),
          usage: readResultUsage(result),
          routingPolicy: routing?.policy,
        });
        return;
      }

      const execution = await this.service.execute({
        auth: auth!,
        protocol,
        body: requestBody,
        signal: controller.signal,
        invocationMetadata,
        ...(routing ? { routing } : {}),
      });
      // The stream envelope reports the publicly resolved model, never the
      // caller-supplied alias used for routing. `request.model` is the resolved
      // value too, and covers lightweight handler fixtures without a full route.
      const outcome = await this.sendEventStream(response, execution.frontend, execution.events, {
        model: execution.route?.model ?? execution.request?.model,
        includeUsage: execution.request?.includeUsage === true,
      });
      this.logInference({
        protocol,
        model,
        stream: true,
        startedAt,
        routingPolicy: execution.routingMeta?.policy ?? routing?.policy,
        tier: execution.routingMeta?.tier,
        fallback: execution.routingMeta?.fallback,
        ...outcome,
      });
      if (outcome.failure) {
        this.logTaskGatewayFailure(correlationHash, response, protocol, startedAt, true, outcome.failure);
      }
    } catch (error) {
      if (controller.signal.aborted || response.destroyed) {
        return;
      }
      if (response.headersSent) {
        try {
          await this.writeTerminalStreamError(response, error);
        } finally {
          this.logTaskGatewayFailure(correlationHash, response, protocol, startedAt, isStreamRequest(bodyResult.value), taskGatewayFailure(error));
        }
        return;
      }
      this.sendGatewayError(response, error);
      this.logTaskGatewayFailure(correlationHash, response, protocol, startedAt, false, taskGatewayFailure(error));
    } finally {
      response.off('close', abort);
    }
  }

  public async handleDecision(
    request: AuthenticatedRequest,
    response: ServerResponse,
  ): Promise<void> {
    const startedAt = Date.now();
    const bodyResult = await readBoundedJsonBody(request, { limitBytes: Math.min(this.jsonBodyLimitBytes, DEFAULT_DECISION_BODY_LIMIT_BYTES) });
    if (!bodyResult.ok) {
      this.sendGatewayError(response, new GatewayProtocolError(bodyResult.error, {
        code: 'invalid_request',
        status: bodyResult.status,
      }));
      return;
    }

    const controller = new AbortController();
    const abort = (): void => controller.abort();
    response.once('close', abort);

    try {
      const decisionRequest = parseDecisionRequest(bodyResult.value);
      const invocationMetadata = readGatewayInvocationMetadata(request.headers, request.rawHeaders);
      const routing = parseTieredRoutingHeaders(request.headers, request.rawHeaders);
      const result = await this.service.executeDecision({
        auth: request.auth!,
        request: decisionRequest,
        signal: controller.signal,
        invocationMetadata,
        ...(routing ? { routing } : {}),
      });
      sendJson(response, 200, serializeDecisionResponse(result));
      this.logger.info(
        `AI Gateway decision model=${result.model} questions=${decisionRequest.questions.length} outcome=completed inputTokens=${result.usage.input_tokens} durationMs=${Date.now() - startedAt}${routing ? ` routingPolicy=${routing.policy}` : ''}`,
      );
    } catch (error) {
      if (controller.signal.aborted || response.destroyed) {
        return;
      }
      this.sendGatewayError(response, error);
    } finally {
      response.off('close', abort);
    }
  }

  public async handleAudioTranscription(
    request: AuthenticatedRequest,
    response: ServerResponse,
  ): Promise<void> {
    const startedAt = Date.now();
    const bodyResult = await readBoundedBuffer(request, { limitBytes: this.audioTranscriptionBodyLimitBytes });
    if (!bodyResult.ok) {
      this.sendGatewayError(response, new GatewayProtocolError(bodyResult.error, {
        code: 'invalid_request',
        status: bodyResult.status,
      }));
      return;
    }

    const controller = new AbortController();
    const abort = (): void => controller.abort();
    response.once('close', abort);

    try {
      const parsed = await parseTranscriptionMultipart(bodyResult.value, headerString(request.headers['content-type']));
      const invocationMetadata = readGatewayInvocationMetadata(request.headers, request.rawHeaders);
      const routing = parseTieredRoutingHeaders(request.headers, request.rawHeaders);
      const result = await this.service.transcribeAudio({
        auth: request.auth!,
        model: parsed.model,
        file: parsed.file,
        fields: parsed.fields,
        signal: controller.signal,
        invocationMetadata,
        ...(routing ? { routing } : {}),
      });
      response.statusCode = result.status;
      response.setHeader('Content-Type', result.contentType);
      response.setHeader('Cache-Control', 'no-store');
      response.end(Buffer.from(result.body));
      this.logger.info(
        `AI Gateway audio transcription model=${result.model} status=${result.status} bytes=${result.body.byteLength} durationMs=${Date.now() - startedAt}`,
      );
    } catch (error) {
      if (controller.signal.aborted || response.destroyed) {
        return;
      }
      this.sendGatewayError(response, error);
    } finally {
      response.off('close', abort);
    }
  }

  public async handleAudioSpeech(
    request: AuthenticatedRequest,
    response: ServerResponse,
  ): Promise<void> {
    const startedAt = Date.now();
    const bodyResult = await readBoundedJsonBody(request, { limitBytes: this.audioSpeechBodyLimitBytes });
    if (!bodyResult.ok) {
      this.sendGatewayError(response, new GatewayProtocolError(bodyResult.error, {
        code: 'invalid_request',
        status: bodyResult.status,
      }));
      return;
    }

    const controller = new AbortController();
    const abort = (): void => controller.abort();
    response.once('close', abort);

    try {
      const speechRequest = parseSpeechRequest(bodyResult.value);
      const invocationMetadata = readGatewayInvocationMetadata(request.headers, request.rawHeaders);
      const routing = parseTieredRoutingHeaders(request.headers, request.rawHeaders);
      const result = await this.service.synthesizeSpeech({
        auth: request.auth!,
        request: speechRequest,
        signal: controller.signal,
        invocationMetadata,
        ...(routing ? { routing } : {}),
      });
      const bytes = await streamResponseBody(response, result.response, controller.signal, {
        status: result.status,
        contentType: result.contentType,
      });
      this.logger.info(
        `AI Gateway audio speech model=${result.model} status=${result.status} bytes=${bytes} durationMs=${Date.now() - startedAt}`,
      );
    } catch (error) {
      if (controller.signal.aborted || response.destroyed) {
        return;
      }
      if (response.headersSent) {
        if (typeof response.destroy === 'function') {
          response.destroy(error instanceof Error ? error : undefined);
        }
        return;
      }
      this.sendGatewayError(response, error);
    } finally {
      response.off('close', abort);
    }
  }

  public async handleModels(
    request: AuthenticatedRequest,
    response: ServerResponse,
  ): Promise<void> {
    try {
      const models = await this.service.listModels(request.auth!);
      sendJson(response, 200, {
        object: 'list',
        data: models,
      });
    } catch (error) {
      this.sendGatewayError(response, error);
    }
  }

  public async handleAcceptanceProvenance(
    request: AuthenticatedRequest,
    response: ServerResponse,
  ): Promise<void> {
    try {
      if (request.auth?.type !== 'solid') {
        throw new GatewayProtocolError('Acceptance provenance requires a Solid user principal', {
          code: 'invalid_request',
          status: 403,
        });
      }
      const url = new URL(request.url ?? '/', `http://${request.headers.host ?? 'localhost'}`);
      const model = url.searchParams.get('model')?.trim();
      if (!model) {
        throw new GatewayProtocolError('model is required', {
          code: 'invalid_request',
          status: 400,
        });
      }
      sendJson(response, 200, await this.service.acceptanceProvenance({
        auth: request.auth,
        model,
        xpodBaseUrl: `${headerString(request.headers['x-forwarded-proto']) || url.protocol.replace(':', '')}://${url.host}`,
      }));
    } catch (error) {
      this.sendGatewayError(response, error);
    }
  }

  private async sendEventStream(
    response: ServerResponse,
    frontend: GatewayProtocolFrontend,
    events: AsyncIterable<GatewayEvent>,
    context?: GatewayStreamContext,
  ): Promise<InferenceStreamOutcome> {
    const iterator = events[Symbol.asyncIterator]();
    const outcome: InferenceStreamOutcome = { events: 0, outcome: 'completed' };
    let disconnected = false;
    let iteratorReturned = false;
    const returnIterator = async(): Promise<void> => {
      if (!iteratorReturned) {
        iteratorReturned = true;
        await iterator.return?.();
      }
    };
    const onClose = (): void => {
      disconnected = true;
      void returnIterator();
    };
    response.once('close', onClose);
    let first: IteratorResult<GatewayEvent>;
    try {
      first = await iterator.next();
    } catch (error) {
      await returnIterator();
      response.off('close', onClose);
      throw error;
    }
    if (first.done) {
      await returnIterator();
      response.off('close', onClose);
      throw new GatewayProtocolError('Provider stream ended before emitting any gateway event', {
        code: 'provider_error',
        status: 502,
      });
    }

    response.statusCode = 200;
    response.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    response.setHeader('Cache-Control', 'no-cache, no-transform');
    response.setHeader('Connection', 'keep-alive');
    const serializer = frontend.createEventSerializer(context);
    try {
      trackGatewayEvent(outcome, first.value);
      await writeSerializedEvents(response, serializer.serializeEvent(first.value));
      for (;;) {
        const next = await iterator.next();
        if (next.done) {
          break;
        }
        trackGatewayEvent(outcome, next.value);
        await writeSerializedEvents(response, serializer.serializeEvent(next.value));
      }
      if (serializer.doneMarker !== false) {
        await writeWithBackpressure(response, 'data: [DONE]\n\n');
      }
    } catch (error) {
      outcome.outcome = disconnected ? 'disconnected' : 'failed';
      outcome.failure = taskGatewayFailure(error);
      await returnIterator();
      if (!disconnected) {
        await this.writeTerminalStreamError(response, error, serializer);
      }
    } finally {
      response.off('close', onClose);
      if (!disconnected && !response.writableEnded) {
        response.end();
      }
    }
    if (disconnected) {
      outcome.outcome = 'disconnected';
      outcome.failure ??= taskGatewayFailure(undefined);
    }
    return outcome;
  }

  private logTaskGatewayFailure(
    correlationHash: string | undefined,
    response: ServerResponse,
    protocol: GatewayProtocol,
    startedAt: number,
    streamOpen: boolean,
    failure: TaskGatewayFailure,
  ): void {
    if (!correlationHash || !diagnosticHTTPStatus(response.statusCode)) return;
    const route: TaskGatewayDiagnosticReceipt['route'] = protocol === 'chatCompletions' ? 'chat_completions'
      : protocol === 'responses' ? 'responses' : 'anthropic_messages';
    try {
      const receipt = selectTaskModelDiagnosticReceipt({
        event: 'xpod.task-gateway-diagnostic', schemaVersion: 1, scope: 'session', correlationHash, route,
        callerHTTPstatus: response.statusCode, ...failure, streamOpen,
        durationMs: Math.min(2_147_483_647, Math.max(0, Math.floor(Date.now() - startedAt))),
      } satisfies TaskGatewayDiagnosticReceipt);
      if (receipt) this.logger.error(JSON.stringify(receipt));
    } catch { /* An observational receipt must not alter the response or cleanup. */ }
  }

  private logInference(summary: InferenceLogSummary): void {
    const fields = [
      `protocol=${summary.protocol}`,
      `model=${summary.model ?? 'unresolved'}`,
      `stream=${summary.stream}`,
      `outcome=${summary.outcome}`,
      `durationMs=${Date.now() - summary.startedAt}`,
    ];
    if (summary.events !== undefined) {
      fields.push(`events=${summary.events}`);
    }
    if (summary.finishReason) {
      fields.push(`finishReason=${summary.finishReason}`);
    }
    const usage = formatUsage(summary.usage);
    if (usage) {
      fields.push(`usage=${usage}`);
    }
    if (summary.routingPolicy) {
      fields.push(`routingPolicy=${summary.routingPolicy}`);
    }
    if (summary.tier) {
      fields.push(`tier=${summary.tier}`);
    }
    if (summary.fallback !== undefined) {
      fields.push(`fallback=${summary.fallback}`);
    }
    this.logger.info(`AI Gateway inference ${fields.join(' ')}`);
  }

  private async writeTerminalStreamError(
    response: ServerResponse,
    error: unknown,
    serializer?: GatewayEventSerializer,
  ): Promise<void> {
    const payload = normalizeGatewayError(error);
    if (serializer?.serializeError) {
      // A protocol with a native terminal error record (Messages `error`) uses
      // only protocol-owned fields; no provider body is copied into the frame.
      const serialized = serializer.serializeError({
        code: payload.error.code,
        message: payload.error.message,
        status: payload.error.status,
        ...(payload.error.details ? { details: payload.error.details } : {}),
      });
      await writeSerializedEvents(response, serialized);
      if (serializer.doneMarker !== false) {
        await writeWithBackpressure(response, 'data: [DONE]\n\n');
      }
    } else {
      await writeWithBackpressure(response, `data: ${JSON.stringify({ error: payload.error })}\n\n`);
      await writeWithBackpressure(response, 'data: [DONE]\n\n');
    }
    if (!response.writableEnded) {
      response.end();
    }
  }

  private sendGatewayError(response: ServerResponse, error: unknown): void {
    const payload = normalizeGatewayError(error);
    this.logger.warn(`AI Gateway request failed: ${payload.error.code}: ${payload.error.message}`);
    // Headers are only writable before the response starts: an already-open SSE stream keeps
    // its existing terminal-error classification and never gains a late Retry-After. A malformed
    // structured hint is dropped rather than coerced into header bytes.
    if (!response.headersSent) {
      const retryAfter = retryAfterHeaderValue(payload.error.details?.retryAfter);
      if (retryAfter !== undefined) {
        response.setHeader('Retry-After', retryAfter);
      }
    }
    sendJson(response, payload.error.status, {
      error: {
        code: payload.error.code,
        message: payload.error.message,
        ...(payload.error.details ? { details: payload.error.details } : {}),
      },
    });
  }
}

function diagnosticHTTPStatus(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value >= 100 && value <= 599 ? value : undefined;
}

function taskGatewayFailure(error: unknown): TaskGatewayFailure {
  const code = normalizeGatewayError(error).error.code;
  const source = error && typeof error === 'object' ? error as { status?: unknown; cause?: unknown } : undefined;
  const cause = source?.cause && typeof source.cause === 'object' ? source.cause as { status?: unknown } : undefined;
  const underlyingErrorStatus = diagnosticHTTPStatus(cause?.status) ?? diagnosticHTTPStatus(source?.status);
  return {
    code: TASK_GATEWAY_CODES.has(code) ? code : 'internal_error',
    ...(underlyingErrorStatus !== undefined ? { underlyingErrorStatus } : {}),
  };
}

async function writeSerializedEvents(
  response: ServerResponse,
  serialized: Record<string, unknown> | Record<string, unknown>[],
): Promise<void> {
  for (const event of Array.isArray(serialized) ? serialized : [serialized]) {
    // Only a protocol serializer can attach a bounded event name. Classic
    // Chat/Responses payloads carry none and keep their data-only framing.
    const eventName = gatewaySseEventName(event);
    const prefix = eventName ? `event: ${eventName}\n` : '';
    await writeWithBackpressure(response, `${prefix}data: ${JSON.stringify(event)}\n\n`);
  }
}

async function streamResponseBody(
  response: ServerResponse,
  upstream: Response,
  signal: AbortSignal,
  headers: { status: number; contentType: string },
): Promise<number> {
  const applyHeaders = (): void => {
    response.statusCode = headers.status;
    response.setHeader('Content-Type', headers.contentType);
    response.setHeader('Cache-Control', 'no-store');
  };
  if (!upstream.body) {
    const bytes = new Uint8Array(await upstream.arrayBuffer());
    if (signal.aborted || response.destroyed) {
      return 0;
    }
    applyHeaders();
    if (!response.writableEnded) {
      response.end(Buffer.from(bytes));
    }
    return bytes.byteLength;
  }
  const reader = upstream.body.getReader();
  let totalBytes = 0;
  let completed = false;
  let headersApplied = false;
  let firstChunk: Uint8Array | undefined;
  try {
    // Wait for the first non-empty chunk (or clean EOF) before committing HTTP 200
    // headers so an immediate upstream read failure can still return a 502 error.
    for (;;) {
      if (signal.aborted || response.destroyed) {
        return 0;
      }
      const { done, value } = await reader.read();
      if (done) {
        completed = true;
        break;
      }
      if (value && value.byteLength > 0) {
        firstChunk = value;
        break;
      }
    }
    if (signal.aborted || response.destroyed) {
      return 0;
    }
    applyHeaders();
    headersApplied = true;
    if (firstChunk) {
      totalBytes += firstChunk.byteLength;
      await writeWithBackpressure(response, Buffer.from(firstChunk));
    }
    if (!completed) {
      for (;;) {
        if (signal.aborted || response.destroyed) {
          break;
        }
        const { done, value } = await reader.read();
        if (done) {
          completed = true;
          break;
        }
        if (value && value.byteLength > 0) {
          totalBytes += value.byteLength;
          await writeWithBackpressure(response, Buffer.from(value));
        }
      }
    }
  } catch (error) {
    if (!headersApplied) {
      throw new GatewayProtocolError('Provider audio stream failed', {
        code: 'provider_error',
        status: 502,
        cause: error,
      });
    }
    throw error;
  } finally {
    if (!completed) {
      await reader.cancel().catch(() => undefined);
    }
    reader.releaseLock();
    if (completed && headersApplied && !response.destroyed && !response.writableEnded) {
      response.end();
    }
  }
  return totalBytes;
}

async function writeWithBackpressure(response: ServerResponse, chunk: string | Buffer): Promise<void> {
  if (response.destroyed || response.writableEnded) {
    throw new Error('Response stream closed');
  }
  if (response.write(chunk)) {
    return;
  }
  await new Promise<void>((resolve, reject) => {
    const onDrain = (): void => {
      cleanup();
      resolve();
    };
    const onClose = (): void => {
      cleanup();
      reject(new Error('Response stream closed'));
    };
    const cleanup = (): void => {
      response.off('drain', onDrain);
      response.off('close', onClose);
    };
    response.once('drain', onDrain);
    response.once('close', onClose);
  });
}

function isStreamRequest(body: unknown): boolean {
  return Boolean(body && typeof body === 'object' && !Array.isArray(body) && (body as { stream?: unknown }).stream === true);
}

function trackGatewayEvent(outcome: InferenceStreamOutcome, event: GatewayEvent): void {
  outcome.events += 1;
  if (event.type === 'usage') {
    outcome.usage = event.usage;
  } else if (event.type === 'response.completed') {
    outcome.finishReason = event.finishReason;
  }
}

function readRequestedModel(body: unknown): string | undefined {
  return readNonEmptyString(asRecord(body)?.model);
}

function readResultModel(result: unknown): string | undefined {
  return readNonEmptyString(asRecord(result)?.model);
}

function readResultFinishReason(result: unknown): string | undefined {
  const choices = asRecord(result)?.choices;
  if (!Array.isArray(choices) || choices.length === 0) {
    return undefined;
  }
  return readNonEmptyString(asRecord(choices[0])?.finish_reason);
}

/** Accepts both the gateway's camelCase usage and the OpenAI snake_case shape. */
function readResultUsage(result: unknown): GatewayUsage | undefined {
  const usage = asRecord(asRecord(result)?.usage);
  if (!usage) {
    return undefined;
  }
  const pick = (...keys: string[]): number | undefined => {
    for (const key of keys) {
      const raw = usage[key];
      if (typeof raw === 'number') {
        return raw;
      }
    }
    return undefined;
  };
  const parsed: GatewayUsage = {
    inputTokens: pick('inputTokens', 'prompt_tokens'),
    outputTokens: pick('outputTokens', 'completion_tokens'),
    totalTokens: pick('totalTokens', 'total_tokens'),
    cacheReadTokens: pick('cacheReadTokens', 'cache_read_tokens'),
    cacheWriteTokens: pick('cacheWriteTokens', 'cache_write_tokens'),
  };
  return Object.values(parsed).some((value) => value !== undefined) ? parsed : undefined;
}

function formatUsage(usage: GatewayUsage | undefined): string | undefined {
  if (!usage) {
    return undefined;
  }
  const parts: string[] = [];
  for (const [label, value] of [
    ['input', usage.inputTokens],
    ['output', usage.outputTokens],
    ['total', usage.totalTokens],
    ['cacheRead', usage.cacheReadTokens],
    ['cacheWrite', usage.cacheWriteTokens],
  ] as const) {
    if (typeof value === 'number') {
      parts.push(`${label}:${value}`);
    }
  }
  return parts.length > 0 ? parts.join(',') : undefined;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function readNonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value : undefined;
}

function headerString(value: string | string[] | undefined): string {
  return Array.isArray(value) ? value[0] ?? '' : value ?? '';
}

function sendJson(response: ServerResponse, status: number, data: unknown): void {
  response.statusCode = status;
  response.setHeader('Content-Type', 'application/json');
  response.end(JSON.stringify(data));
}
