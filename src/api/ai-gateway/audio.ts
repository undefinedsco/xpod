import { randomBytes } from 'node:crypto';
import { selectProviderErrorCode } from '../../util/provider-quota-codes';
import { readProviderRetryAfterHeader } from '../../util/retry-after';
import { PROVIDER_ERROR_BODY_LIMIT_BYTES } from '../service/provider-http-policy';
import { GatewayProtocolError } from './errors';
import {
  classifyProviderStatus,
  normalizeRuntimeBaseUrl,
  redactSecret,
} from './providers/ProviderRuntimeAdapter';

export const DEFAULT_AUDIO_TRANSCRIPTION_LIMIT_BYTES = 25 * 1024 * 1024;
export const DEFAULT_AUDIO_SPEECH_JSON_LIMIT_BYTES = 64 * 1024;
export const MAX_TRANSCRIPTION_RESPONSE_BYTES = 10 * 1024 * 1024;
export const MAX_SPEECH_INPUT_CHARS = 4096;

export const CONCISE_VOICE_HEADER = 'x-xpod-response-style';
export const CONCISE_VOICE_STYLE = 'concise-voice';
export const CONCISE_VOICE_DEFAULT_MAX_TOKENS = 256;
export const CONCISE_VOICE_SYSTEM_INSTRUCTION =
  'Respond concisely in natural spoken language suitable for text-to-speech. '
  + 'Keep answers brief (1-3 short sentences), avoid markdown, bullet lists, tables, code blocks, URLs, and emojis.';

const SPEECH_FORMAT_CONTENT_TYPES: Readonly<Record<string, string>> = {
  mp3: 'audio/mpeg',
  opus: 'audio/opus',
  aac: 'audio/aac',
  flac: 'audio/flac',
  wav: 'audio/wav',
  pcm: 'audio/pcm',
};

const OPTIONAL_TRANSCRIPTION_FIELDS = [
  'language',
  'prompt',
  'response_format',
  'temperature',
  'timestamp_granularities[]',
  'timestamp_granularities',
] as const;

export interface ParsedTranscriptionRequest {
  model: string;
  file: File;
  fields: Array<[string, string]>;
}

export interface SerializedMultipartBody {
  body: Uint8Array;
  contentType: string;
}

export interface SpeechRequest {
  model: string;
  input: string;
  voice?: string;
  response_format?: string;
  speed?: number;
  instructions?: string;
}

/**
 * Resolves an OpenAI-compatible audio endpoint URL beneath `baseUrl`,
 * avoiding duplicate `/v1` segments whether `baseUrl` is an origin, ends with
 * `/v1`, or ends with `/v1/`.
 */
export function buildAudioEndpointUrl(
  baseUrl: string,
  path: '/audio/transcriptions' | '/audio/speech',
): string {
  return `${normalizeRuntimeBaseUrl(baseUrl)}${path}`;
}

/**
 * Serializes a transcription upload directly into RFC 7578 multipart/form-data
 * bytes with an explicit boundary header.
 *
 * Passing a `FormData` object directly to `ProviderHttpTransport` breaks on Bun
 * because Bun uses `undici`'s `fetch`, which stringifies native Bun `FormData`
 * instances as `"[object FormData]"`. Explicit bytes work identically on both
 * Bun and Node.
 */
export async function serializeMultipartFormData(input: {
  file: File;
  model: string;
  fields: Array<[string, string]>;
}): Promise<SerializedMultipartBody> {
  const boundary = `----XpodAudio${randomBytes(16).toString('hex')}`;
  const encoder = new TextEncoder();
  const chunks: Uint8Array[] = [];

  const pushTextField = (name: string, value: string): void => {
    const safeName = sanitizeHeaderToken(name);
    chunks.push(
      encoder.encode(
        `--${boundary}\r\n`
        + `Content-Disposition: form-data; name="${safeName}"\r\n\r\n`
        + `${value}\r\n`,
      ),
    );
  };

  pushTextField('model', input.model);
  for (const [name, value] of input.fields) {
    pushTextField(name, value);
  }

  const filename = sanitizeHeaderToken(input.file.name.trim() || 'audio');
  const mimeType = sanitizeMimeType(input.file.type);
  const fileBytes = new Uint8Array(await input.file.arrayBuffer());
  chunks.push(
    encoder.encode(
      `--${boundary}\r\n`
      + `Content-Disposition: form-data; name="file"; filename="${filename}"\r\n`
      + `Content-Type: ${mimeType}\r\n\r\n`,
    ),
  );
  chunks.push(fileBytes);
  chunks.push(encoder.encode(`\r\n--${boundary}--\r\n`));

  const totalLength = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
  const body = new Uint8Array(totalLength);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }

  return {
    body,
    contentType: `multipart/form-data; boundary=${boundary}`,
  };
}

/**
 * Parses and validates an incoming `POST /v1/audio/transcriptions` multipart
 * upload while preserving exact binary bytes, filename, and MIME type.
 */
export async function parseTranscriptionMultipart(
  buffer: Buffer,
  contentType: string,
): Promise<ParsedTranscriptionRequest> {
  if (!contentType || !contentType.toLowerCase().startsWith('multipart/form-data')) {
    throw new GatewayProtocolError('Content-Type must be multipart/form-data', {
      code: 'invalid_request',
      status: 400,
    });
  }

  let formData: FormData;
  try {
    // Pass a zero-copy Uint8Array view backed by `buffer` instead of cloning.
    const view = new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
    const request = new Request('http://localhost/v1/audio/transcriptions', {
      method: 'POST',
      headers: { 'content-type': contentType },
      body: view,
    });
    formData = await request.formData();
  } catch {
    throw new GatewayProtocolError('Invalid multipart/form-data payload', {
      code: 'invalid_request',
      status: 400,
    });
  }

  const rawModel = formData.get('model');
  const model = typeof rawModel === 'string' ? rawModel.trim() : '';
  if (!model) {
    throw new GatewayProtocolError('model is required', {
      code: 'invalid_request',
      status: 400,
      details: { field: 'model' },
    });
  }

  const rawFile = formData.get('file');
  if (!(rawFile instanceof Blob) || rawFile.size === 0) {
    throw new GatewayProtocolError('file is required and must be non-empty', {
      code: 'invalid_request',
      status: 400,
      details: { field: 'file' },
    });
  }

  const filename = rawFile instanceof File && rawFile.name.trim() ? rawFile.name : 'audio';
  const fileType = rawFile.type && rawFile.type.trim() ? rawFile.type : 'application/octet-stream';
  const fileBytes = new Uint8Array(await rawFile.arrayBuffer());
  const file = new File([fileBytes], filename, { type: fileType });

  const fields: Array<[string, string]> = [];
  for (const fieldName of OPTIONAL_TRANSCRIPTION_FIELDS) {
    for (const value of formData.getAll(fieldName)) {
      if (typeof value === 'string' && value.trim()) {
        fields.push([fieldName, value]);
      }
    }
  }

  return { model, file, fields };
}

/**
 * Validates an incoming `POST /v1/audio/speech` JSON payload.
 */
export function parseSpeechRequest(body: unknown): SpeechRequest {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new GatewayProtocolError('Speech request body must be a JSON object', {
      code: 'invalid_request',
      status: 400,
    });
  }
  const record = body as Record<string, unknown>;
  const model = typeof record.model === 'string' ? record.model.trim() : '';
  if (!model) {
    throw new GatewayProtocolError('model is required', {
      code: 'invalid_request',
      status: 400,
      details: { field: 'model' },
    });
  }
  if (typeof record.input !== 'string' || !record.input.trim()) {
    throw new GatewayProtocolError('input is required', {
      code: 'invalid_request',
      status: 400,
      details: { field: 'input' },
    });
  }
  if (record.input.length > MAX_SPEECH_INPUT_CHARS) {
    throw new GatewayProtocolError(`input exceeds maximum length of ${MAX_SPEECH_INPUT_CHARS} characters`, {
      code: 'invalid_request',
      status: 400,
      details: { field: 'input', maxLength: MAX_SPEECH_INPUT_CHARS },
    });
  }

  const request: SpeechRequest = {
    model,
    input: record.input,
  };

  if (record.voice !== undefined) {
    if (typeof record.voice !== 'string' || !record.voice.trim()) {
      throw new GatewayProtocolError('voice must be a non-empty string', {
        code: 'invalid_request',
        status: 400,
        details: { field: 'voice' },
      });
    }
    request.voice = record.voice.trim();
  }

  if (record.response_format !== undefined) {
    const format = typeof record.response_format === 'string'
      ? record.response_format.trim().toLowerCase()
      : '';
    if (!format || !(format in SPEECH_FORMAT_CONTENT_TYPES)) {
      throw new GatewayProtocolError('Unsupported response_format', {
        code: 'invalid_request',
        status: 400,
        details: {
          field: 'response_format',
          allowed: Object.keys(SPEECH_FORMAT_CONTENT_TYPES),
        },
      });
    }
    request.response_format = format;
  }

  if (record.speed !== undefined) {
    if (typeof record.speed !== 'number' || !Number.isFinite(record.speed) || record.speed < 0.25 || record.speed > 4.0) {
      throw new GatewayProtocolError('speed must be a number between 0.25 and 4.0', {
        code: 'invalid_request',
        status: 400,
        details: { field: 'speed' },
      });
    }
    request.speed = record.speed;
  }

  if (record.instructions !== undefined) {
    if (typeof record.instructions !== 'string') {
      throw new GatewayProtocolError('instructions must be a string', {
        code: 'invalid_request',
        status: 400,
        details: { field: 'instructions' },
      });
    }
    if (record.instructions.trim()) {
      request.instructions = record.instructions;
    }
  }

  return request;
}

/**
 * Selects an accurate audio MIME type for a speech response, preferring an
 * explicit upstream `audio/*` header and falling back to `requestedFormat`.
 */
export function resolveSpeechContentType(
  upstreamContentType: string | null,
  requestedFormat?: string,
): string {
  const normalized = upstreamContentType?.trim();
  if (normalized) {
    const mediaType = normalized.split(';', 1)[0]!.trim().toLowerCase();
    if (mediaType.startsWith('audio/')) {
      return normalized;
    }
  }
  const format = requestedFormat?.trim().toLowerCase();
  if (format && format in SPEECH_FORMAT_CONTENT_TYPES) {
    return SPEECH_FORMAT_CONTENT_TYPES[format]!;
  }
  return 'audio/mpeg';
}

/**
 * Applies optional spoken-style shaping for Chat Completions requests that
 * send `X-Xpod-Response-Style: concise-voice`. Non-voice requests return the
 * exact original object untouched.
 */
export function applyConciseVoiceStyle(
  body: unknown,
  headerValue: string | string[] | undefined,
): unknown {
  const raw = Array.isArray(headerValue) ? headerValue[0] : headerValue;
  if (typeof raw !== 'string' || raw.trim().toLowerCase() !== CONCISE_VOICE_STYLE) {
    return body;
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return body;
  }
  const record = body as Record<string, unknown>;
  const messages = Array.isArray(record.messages) ? [...record.messages] : [];
  const hasVoiceInstruction = messages.some((message) =>
    message
    && typeof message === 'object'
    && (message as { role?: unknown }).role === 'system'
    && (message as { content?: unknown }).content === CONCISE_VOICE_SYSTEM_INSTRUCTION);

  const shaped: Record<string, unknown> = {
    ...record,
    messages: hasVoiceInstruction
      ? messages
      : [{ role: 'system', content: CONCISE_VOICE_SYSTEM_INSTRUCTION }, ...messages],
  };

  const hasExplicitTokenLimit =
    isPositiveFiniteNumber(record.max_tokens)
    || isPositiveFiniteNumber(record.max_completion_tokens);
  if (!hasExplicitTokenLimit) {
    shaped.max_tokens = CONCISE_VOICE_DEFAULT_MAX_TOKENS;
  }
  return shaped;
}

/**
 * Converts a non-2xx upstream audio response into a safe `GatewayProtocolError`
 * that never leaks raw credentials or unbounded upstream bodies.
 */
export async function safeAudioUpstreamError(
  response: Response,
  secret: string,
  provider: string,
): Promise<GatewayProtocolError> {
  const status = response.status >= 400 && response.status <= 599 ? response.status : 502;
  const retryAfter = readProviderRetryAfterHeader(response.headers);
  const rawBody = await readBoundedText(response, PROVIDER_ERROR_BODY_LIMIT_BYTES);
  const redactedBody = redactAudioSecret(rawBody, secret);
  const { message, errorCode } = extractSafeErrorSummary(redactedBody, secret, status);

  return new GatewayProtocolError(message, {
    code: 'provider_error',
    status,
    details: {
      provider,
      providerStatusCode: status,
      classification: classifyProviderStatus(status, errorCode),
      ...(retryAfter ? { retryAfter } : {}),
    },
  });
}

/**
 * Reads an upstream response body up to `limitBytes`, aborting with a safe
 * `502 provider_error` if the upstream exceeds the cap.
 */
export async function readBoundedResponseBytes(
  response: Response,
  limitBytes: number,
  options: { failOnTruncate?: boolean; errorMessage?: string } = {},
): Promise<Uint8Array> {
  if (!response.body) {
    return new Uint8Array(0);
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let completed = false;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        completed = true;
        break;
      }
      if (total + value.byteLength > limitBytes) {
        if (options.failOnTruncate) {
          throw new GatewayProtocolError(options.errorMessage ?? 'Provider audio response exceeded maximum allowed size', {
            code: 'provider_error',
            status: 502,
          });
        }
        const remaining = limitBytes - total;
        if (remaining > 0) {
          chunks.push(value.slice(0, remaining));
          total += remaining;
        }
        break;
      }
      chunks.push(value);
      total += value.byteLength;
    }
  } finally {
    try {
      if (!completed) {
        await reader.cancel();
      }
    } finally {
      reader.releaseLock();
    }
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
}

function redactAudioSecret(value: string, secret: string): string {
  const stripped = secret ? redactSecret(value, secret) : value;
  return stripped.replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/giu, 'Bearer [REDACTED]');
}

function extractSafeErrorSummary(
  redactedBody: string,
  secret: string,
  status: number,
): { message: string; errorCode?: string } {
  const fallback = `Provider audio request failed with status ${status}`;
  if (!redactedBody.trim()) {
    return { message: fallback };
  }
  try {
    const parsed = JSON.parse(redactedBody) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { message: fallback };
    }
    const record = parsed as Record<string, unknown>;
    const errorObj = record.error && typeof record.error === 'object' && !Array.isArray(record.error)
      ? record.error as Record<string, unknown>
      : undefined;
    const rawMessage = typeof errorObj?.message === 'string'
      ? errorObj.message.trim()
      : typeof record.message === 'string'
        ? record.message.trim()
        : '';
    // Re-redact after JSON.parse so secrets containing JSON-escaped quotes/backslashes are stripped too.
    const message = rawMessage ? redactAudioSecret(rawMessage, secret).slice(0, 512) : fallback;
    const errorCode = selectProviderErrorCode(
      typeof errorObj?.code === 'string' ? errorObj.code : undefined,
      typeof errorObj?.type === 'string' ? errorObj.type : undefined,
    );
    return { message, errorCode };
  } catch {
    return { message: fallback };
  }
}

async function readBoundedText(response: Response, limitBytes: number): Promise<string> {
  const bytes = await readBoundedResponseBytes(response, limitBytes, { failOnTruncate: false });
  return new TextDecoder().decode(bytes);
}

function sanitizeHeaderToken(value: string): string {
  return value.replace(/[\r\n"\\]/gu, '_');
}

function sanitizeMimeType(value: string): string {
  const trimmed = value.trim().replace(/[\r\n]/gu, '');
  return /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+(?:\s*;\s*[^;\r\n]+)*$/iu.test(trimmed)
    ? trimmed
    : 'application/octet-stream';
}

function isPositiveFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}
