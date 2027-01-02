import { isIP } from 'node:net';
import {
  buildAudioEndpointUrl,
  DEFAULT_AUDIO_TRANSCRIPTION_LIMIT_BYTES,
  MAX_TRANSCRIPTION_RESPONSE_BYTES,
  readBoundedResponseBytes,
  resolveSpeechContentType,
  safeAudioUpstreamError,
  serializeMultipartFormData,
  type SpeechRequest,
} from './audio';
import { GatewayProtocolError } from './errors';
import { gatewayInvocationHeaders, type GatewayInvocationMetadata } from './InvocationMetadata';
import { normalizeRuntimeBaseUrl } from './providers/ProviderRuntimeAdapter';

export type AudioUpstreamDialect = 'openai' | 'dashscope';

/** Upper bound for downloaded or inline synthesized speech audio bytes. */
export const MAX_SPEECH_AUDIO_RESPONSE_BYTES = 25 * 1024 * 1024;
const MAX_DASHSCOPE_TTS_JSON_BYTES = Math.ceil((MAX_SPEECH_AUDIO_RESPONSE_BYTES * 4) / 3) + 64 * 1024;
const MAX_AUDIO_DOWNLOAD_REDIRECTS = 2;

export const DASHSCOPE_DEFAULT_VOICE = 'Cherry';
const OPENAI_PRESET_VOICES = new Set([
  'alloy',
  'ash',
  'ballad',
  'coral',
  'echo',
  'fable',
  'nova',
  'onyx',
  'sage',
  'shimmer',
  'verse',
]);

const EXTENSION_MIME_TYPES: Readonly<Record<string, string>> = {
  '.aac': 'audio/aac',
  '.flac': 'audio/flac',
  '.m4a': 'audio/mp4',
  '.mp3': 'audio/mpeg',
  '.mp4': 'audio/mp4',
  '.mpeg': 'audio/mpeg',
  '.mpga': 'audio/mpeg',
  '.ogg': 'audio/ogg',
  '.opus': 'audio/opus',
  '.pcm': 'audio/pcm',
  '.wav': 'audio/wav',
  '.webm': 'audio/webm',
};

const AUDIO_REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

export interface AudioUpstreamDispatchOptions {
  apiBase: string;
  apiKey: string;
  model: string;
  providerId: string;
  proxy?: string;
  allowPrivateNetwork?: boolean;
  signal?: AbortSignal;
  invocationMetadata?: GatewayInvocationMetadata;
}

export interface AudioUpstreamTranscribeInput extends AudioUpstreamDispatchOptions {
  file: File;
  fields: Array<[string, string]>;
}

export interface AudioUpstreamTranscribeResult {
  status: number;
  contentType: string;
  body: Uint8Array;
}

export interface AudioUpstreamSynthesizeInput extends AudioUpstreamDispatchOptions {
  request: SpeechRequest;
}

export interface AudioUpstreamSynthesizeResult {
  status: number;
  contentType: string;
  response: Response;
}

/**
 * Minimal HTTP dispatch contract shared by `ProviderHttpTransport` (BYOK routes)
 * and `DeploymentBuiltinConnection` (`fetch`).
 */
export type AudioUpstreamHttpRequest = (input: {
  url: string;
  method: 'GET' | 'POST';
  headers: Record<string, string>;
  body?: BodyInit;
  proxy?: string;
  allowPrivateNetwork?: boolean;
  signal?: AbortSignal;
  redirect: 'manual' | 'error';
}) => Promise<Response>;

/**
 * Pluggable upstream protocol adapter for Xpod's OpenAI-compatible
 * `/v1/audio/transcriptions` and `/v1/audio/speech` endpoints.
 */
export interface AudioUpstreamAdapter {
  readonly dialect: AudioUpstreamDialect;
  /** Returns true when this adapter handles requests targeting `apiBase`. */
  matches(apiBase: string): boolean;
  transcribe(
    input: AudioUpstreamTranscribeInput,
    http: AudioUpstreamHttpRequest,
  ): Promise<AudioUpstreamTranscribeResult>;
  synthesize(
    input: AudioUpstreamSynthesizeInput,
    http: AudioUpstreamHttpRequest,
  ): Promise<AudioUpstreamSynthesizeResult>;
}

/**
 * Default generic adapter speaking standard OpenAI Audio API:
 * multipart `POST <base>/audio/transcriptions` and JSON `POST <base>/audio/speech`.
 */
export class OpenAiAudioUpstreamAdapter implements AudioUpstreamAdapter {
  public readonly dialect: AudioUpstreamDialect = 'openai';

  public matches(): boolean {
    return true;
  }

  public async transcribe(
    input: AudioUpstreamTranscribeInput,
    http: AudioUpstreamHttpRequest,
  ): Promise<AudioUpstreamTranscribeResult> {
    const multipart = await serializeMultipartFormData({
      file: input.file,
      model: input.model,
      fields: input.fields,
    });
    const headers: Record<string, string> = {
      ...gatewayInvocationHeaders(input.invocationMetadata),
      'content-type': multipart.contentType,
      ...(input.apiKey ? { authorization: `Bearer ${input.apiKey}` } : {}),
    };
    const response = await http({
      url: buildAudioEndpointUrl(input.apiBase, '/audio/transcriptions'),
      method: 'POST',
      headers,
      body: multipart.body,
      proxy: input.proxy,
      allowPrivateNetwork: input.allowPrivateNetwork,
      signal: input.signal,
      redirect: 'manual',
    });
    if (!response.ok) {
      throw await safeAudioUpstreamError(response, input.apiKey, input.providerId);
    }
    const body = await readBoundedResponseBytes(response, MAX_TRANSCRIPTION_RESPONSE_BYTES, { failOnTruncate: true });
    return {
      status: response.status,
      contentType: response.headers.get('content-type') ?? 'application/json',
      body,
    };
  }

  public async synthesize(
    input: AudioUpstreamSynthesizeInput,
    http: AudioUpstreamHttpRequest,
  ): Promise<AudioUpstreamSynthesizeResult> {
    const headers: Record<string, string> = {
      ...gatewayInvocationHeaders(input.invocationMetadata),
      'content-type': 'application/json',
      ...(input.apiKey ? { authorization: `Bearer ${input.apiKey}` } : {}),
    };
    const response = await http({
      url: buildAudioEndpointUrl(input.apiBase, '/audio/speech'),
      method: 'POST',
      headers,
      body: JSON.stringify({ ...input.request, model: input.model }),
      proxy: input.proxy,
      allowPrivateNetwork: input.allowPrivateNetwork,
      signal: input.signal,
      redirect: 'manual',
    });
    if (!response.ok) {
      throw await safeAudioUpstreamError(response, input.apiKey, input.providerId);
    }
    return {
      status: response.status,
      contentType: resolveSpeechContentType(response.headers.get('content-type'), input.request.response_format),
      response,
    };
  }
}

/**
 * Alibaba Bailian / DashScope adapter translating standard OpenAI audio calls into:
 * - STT: `POST <compatibleBase>/chat/completions` (`input_audio` data URI + `asr_options`)
 * - TTS: `POST <dashscopeOrigin>/api/v1/services/aigc/multimodal-generation/generation`
 */
export class DashScopeAudioUpstreamAdapter implements AudioUpstreamAdapter {
  public readonly dialect: AudioUpstreamDialect = 'dashscope';

  public matches(apiBase: string): boolean {
    const parsed = tryParseUrl(apiBase);
    return parsed ? isDashScopeApiHostname(parsed.hostname) : false;
  }

  public async transcribe(
    input: AudioUpstreamTranscribeInput,
    http: AudioUpstreamHttpRequest,
  ): Promise<AudioUpstreamTranscribeResult> {
    if (input.file.size > DEFAULT_AUDIO_TRANSCRIPTION_LIMIT_BYTES) {
      throw new GatewayProtocolError('Audio file exceeds maximum allowed size', {
        code: 'invalid_request',
        status: 413,
        details: { maxBytes: DEFAULT_AUDIO_TRANSCRIPTION_LIMIT_BYTES },
      });
    }
    const fileBytes = new Uint8Array(await input.file.arrayBuffer());
    if (fileBytes.byteLength > DEFAULT_AUDIO_TRANSCRIPTION_LIMIT_BYTES) {
      throw new GatewayProtocolError('Audio file exceeds maximum allowed size', {
        code: 'invalid_request',
        status: 413,
        details: { maxBytes: DEFAULT_AUDIO_TRANSCRIPTION_LIMIT_BYTES },
      });
    }

    const mimeType = resolveAudioInputMimeType(input.file.type, input.file.name);
    const dataUri = `data:${mimeType};base64,${Buffer.from(fileBytes).toString('base64')}`;
    const language = findFieldValue(input.fields, 'language');
    const responseFormat = findFieldValue(input.fields, 'response_format')?.toLowerCase();

    const asrOptions: Record<string, unknown> = { enable_itn: true };
    if (language) {
      asrOptions.language = language;
    }

    const url = buildDashScopeChatCompletionsUrl(input.apiBase, input.allowPrivateNetwork);
    const headers: Record<string, string> = {
      ...gatewayInvocationHeaders(input.invocationMetadata),
      accept: 'application/json',
      'content-type': 'application/json',
      ...(input.apiKey ? { authorization: `Bearer ${input.apiKey}` } : {}),
    };
    const response = await http({
      url,
      method: 'POST',
      headers,
      body: JSON.stringify({
        model: input.model,
        messages: [
          {
            role: 'user',
            content: [
              {
                type: 'input_audio',
                input_audio: { data: dataUri },
              },
            ],
          },
        ],
        stream: false,
        asr_options: asrOptions,
      }),
      proxy: input.proxy,
      allowPrivateNetwork: input.allowPrivateNetwork,
      signal: input.signal,
      redirect: 'manual',
    });

    if (!response.ok) {
      throw await safeAudioUpstreamError(response, input.apiKey, input.providerId);
    }

    const rawBytes = await readBoundedResponseBytes(response, MAX_TRANSCRIPTION_RESPONSE_BYTES, { failOnTruncate: true });
    const text = extractDashScopeTranscriptionText(rawBytes, input.providerId);
    const encoder = new TextEncoder();
    if (responseFormat === 'text') {
      return {
        status: 200,
        contentType: 'text/plain; charset=utf-8',
        body: encoder.encode(text),
      };
    }
    return {
      status: 200,
      contentType: 'application/json',
      body: encoder.encode(JSON.stringify({ text })),
    };
  }

  public async synthesize(
    input: AudioUpstreamSynthesizeInput,
    http: AudioUpstreamHttpRequest,
  ): Promise<AudioUpstreamSynthesizeResult> {
    const origin = deriveDashScopeOrigin(input.apiBase, input.allowPrivateNetwork);
    const url = `${origin}/api/v1/services/aigc/multimodal-generation/generation`;
    const voice = mapDashScopeVoice(input.request.voice);
    const headers: Record<string, string> = {
      ...gatewayInvocationHeaders(input.invocationMetadata),
      accept: 'application/json',
      'content-type': 'application/json',
      ...(input.apiKey ? { authorization: `Bearer ${input.apiKey}` } : {}),
    };
    const response = await http({
      url,
      method: 'POST',
      headers,
      body: JSON.stringify({
        model: input.model,
        input: {
          text: input.request.input,
          voice,
        },
        parameters: {
          language_type: 'Auto',
        },
      }),
      proxy: input.proxy,
      allowPrivateNetwork: input.allowPrivateNetwork,
      signal: input.signal,
      redirect: 'manual',
    });

    if (!response.ok) {
      throw await safeAudioUpstreamError(response, input.apiKey, input.providerId);
    }

    const rawBytes = await readBoundedResponseBytes(response, MAX_DASHSCOPE_TTS_JSON_BYTES, {
      failOnTruncate: true,
      errorMessage: 'Provider audio response exceeded maximum allowed size',
    });
    const payload = parseJsonRecord(rawBytes, input.providerId, 'Provider audio synthesis returned malformed JSON');
    const output = asRecord(payload.output);
    const audio = asRecord(output?.audio);

    const inlineData = nonEmptyString(audio?.data);
    if (inlineData) {
      const { bytes, contentType } = decodeInlineDashScopeAudio(inlineData, input.request.response_format, input.providerId);
      return {
        status: 200,
        contentType,
        response: new Response(bytes, { status: 200, headers: { 'content-type': contentType } }),
      };
    }

    const audioUrl = nonEmptyString(audio?.url);
    if (audioUrl) {
      const { bytes, contentType } = await downloadDashScopeAudioUrl(audioUrl, {
        http,
        providerId: input.providerId,
        proxy: input.proxy,
        allowPrivateNetwork: input.allowPrivateNetwork,
        signal: input.signal,
        requestedFormat: input.request.response_format,
      });
      return {
        status: 200,
        contentType,
        response: new Response(bytes, { status: 200, headers: { 'content-type': contentType } }),
      };
    }

    throw new GatewayProtocolError('Provider audio synthesis response did not include audio output', {
      code: 'provider_error',
      status: 502,
      details: { provider: input.providerId },
    });
  }
}

/**
 * Single registry for pluggable audio upstream protocol adapters.
 */
export class AudioUpstreamAdapterRegistry {
  private readonly adapters = new Map<AudioUpstreamDialect, AudioUpstreamAdapter>();
  private readonly ordered: AudioUpstreamAdapter[] = [];

  public register(adapter: AudioUpstreamAdapter): this {
    this.adapters.set(adapter.dialect, adapter);
    const existingIndex = this.ordered.findIndex((item) => item.dialect === adapter.dialect);
    if (existingIndex >= 0) {
      this.ordered[existingIndex] = adapter;
    } else {
      this.ordered.push(adapter);
    }
    return this;
  }

  public get(dialect: AudioUpstreamDialect): AudioUpstreamAdapter | undefined {
    return this.adapters.get(dialect);
  }

  public resolve(apiBase: string, explicitDialect?: AudioUpstreamDialect): AudioUpstreamAdapter {
    if (explicitDialect) {
      const explicit = this.adapters.get(explicitDialect);
      if (!explicit) {
        throw new GatewayProtocolError(`Unsupported audio upstream dialect: ${explicitDialect}`, {
          code: 'invalid_request',
          status: 400,
        });
      }
      return explicit;
    }
    // Check specialized adapters before the generic 'openai' fallback.
    for (const adapter of this.ordered) {
      if (adapter.dialect !== 'openai' && adapter.matches(apiBase)) {
        return adapter;
      }
    }
    const fallback = this.adapters.get('openai');
    if (!fallback) {
      throw new GatewayProtocolError('No default audio upstream adapter registered', {
        code: 'provider_error',
        status: 500,
      });
    }
    return fallback;
  }
}

export function createDefaultAudioUpstreamAdapterRegistry(): AudioUpstreamAdapterRegistry {
  return new AudioUpstreamAdapterRegistry()
    .register(new DashScopeAudioUpstreamAdapter())
    .register(new OpenAiAudioUpstreamAdapter());
}

/**
 * Derives the audio upstream dialect (`openai` or `dashscope`) from `apiBase`
 * unless explicitly specified.
 */
export function deriveAudioUpstreamDialect(
  apiBase: string,
  explicit?: AudioUpstreamDialect,
): AudioUpstreamDialect {
  if (explicit === 'openai' || explicit === 'dashscope') {
    return explicit;
  }
  const parsed = tryParseUrl(apiBase);
  return parsed && isDashScopeApiHostname(parsed.hostname) ? 'dashscope' : 'openai';
}

/**
 * Derives the DashScope API origin (`https://<host>`) from a compatible-mode or API base URL.
 * Rejects non-HTTPS schemes and embedded credentials unless `allowPrivateNetwork` is true
 * for loopback test endpoints.
 */
export function deriveDashScopeOrigin(apiBase: string, allowPrivateNetwork = false): string {
  const parsed = validateDashScopeBaseUrl(apiBase, allowPrivateNetwork);
  return parsed.origin;
}

/**
 * Maps common OpenAI preset voice names (or an omitted voice) to DashScope's default
 * voice (`Cherry`), while passing native DashScope voice names through unchanged.
 */
export function mapDashScopeVoice(voice: string | undefined): string {
  const trimmed = voice?.trim();
  if (!trimmed || OPENAI_PRESET_VOICES.has(trimmed.toLowerCase())) {
    return DASHSCOPE_DEFAULT_VOICE;
  }
  return trimmed;
}

/**
 * Returns true when `hostname` is an allowlisted Alibaba DashScope OSS/result download host.
 */
export function isAllowedDashScopeAudioDownloadHost(hostname: string): boolean {
  const host = hostname.trim().toLowerCase().replace(/\.$/u, '');
  if (!host || host === 'aliyuncs.com' || isIP(stripIpv6Brackets(host)) !== 0) {
    return false;
  }
  return host.endsWith('.aliyuncs.com');
}

function isDashScopeApiHostname(hostname: string): boolean {
  const host = hostname.trim().toLowerCase().replace(/\.$/u, '');
  if (host === 'dashscope.aliyuncs.com' || host === 'dashscope-intl.aliyuncs.com') {
    return true;
  }
  return /^dashscope(?:-[a-z0-9-]+)?\.aliyuncs\.com$/u.test(host)
    || /^[a-z0-9-]+\.[a-z0-9-]+\.maas\.aliyuncs\.com$/u.test(host)
    || /^[a-z0-9-]+\.maas\.aliyuncs\.com$/u.test(host);
}

function validateDashScopeBaseUrl(apiBase: string, allowPrivateNetwork: boolean): URL {
  const parsed = tryParseUrl(apiBase);
  if (!parsed || parsed.username || parsed.password) {
    throw new GatewayProtocolError('Invalid DashScope API base URL', {
      code: 'invalid_request',
      status: 400,
    });
  }
  if (parsed.protocol === 'https:') {
    return parsed;
  }
  if (allowPrivateNetwork && parsed.protocol === 'http:' && isLoopbackHostname(parsed.hostname)) {
    return parsed;
  }
  throw new GatewayProtocolError('DashScope API base URL must use HTTPS', {
    code: 'invalid_request',
    status: 400,
  });
}

function buildDashScopeChatCompletionsUrl(apiBase: string, allowPrivateNetwork = false): string {
  const parsed = validateDashScopeBaseUrl(apiBase, allowPrivateNetwork);
  const trimmedPath = parsed.pathname.replace(/\/+$/u, '');
  if (trimmedPath.endsWith('/chat/completions')) {
    return parsed.toString();
  }
  if (trimmedPath.includes('/compatible-mode/')) {
    return `${normalizeRuntimeBaseUrl(parsed.toString())}/chat/completions`;
  }
  if (!trimmedPath || trimmedPath === '/api/v1') {
    return `${parsed.origin}/compatible-mode/v1/chat/completions`;
  }
  return `${normalizeRuntimeBaseUrl(parsed.toString())}/chat/completions`;
}

function validateDashScopeAudioDownloadUrl(rawUrl: string, allowPrivateNetwork: boolean): {
  url: URL;
  allowPrivateNetwork: boolean;
} {
  const parsed = tryParseUrl(rawUrl);
  if (!parsed || parsed.username || parsed.password) {
    throw new GatewayProtocolError('Synthesized audio download URL is invalid', {
      code: 'provider_error',
      status: 502,
    });
  }
  const loopback = isLoopbackHostname(parsed.hostname);
  if (allowPrivateNetwork && loopback && (parsed.protocol === 'http:' || parsed.protocol === 'https:')) {
    return { url: parsed, allowPrivateNetwork: true };
  }
  if (parsed.protocol !== 'https:' || !isAllowedDashScopeAudioDownloadHost(parsed.hostname)) {
    throw new GatewayProtocolError('Synthesized audio download host is not allowed', {
      code: 'provider_error',
      status: 502,
    });
  }
  // Public OSS downloads never opt into private network access (guards against DNS rebinding).
  return { url: parsed, allowPrivateNetwork: false };
}

async function downloadDashScopeAudioUrl(
  initialUrl: string,
  options: {
    http: AudioUpstreamHttpRequest;
    providerId: string;
    proxy?: string;
    allowPrivateNetwork?: boolean;
    signal?: AbortSignal;
    requestedFormat?: string;
  },
): Promise<{ bytes: Uint8Array; contentType: string }> {
  let currentRaw = initialUrl;
  for (let hop = 0; hop <= MAX_AUDIO_DOWNLOAD_REDIRECTS; hop += 1) {
    const validated = validateDashScopeAudioDownloadUrl(currentRaw, options.allowPrivateNetwork === true);
    // Explicitly send NO Authorization, cookie, or invocation metadata headers to OSS.
    const response = await options.http({
      url: validated.url.toString(),
      method: 'GET',
      headers: { accept: 'audio/*, application/octet-stream' },
      proxy: options.proxy,
      allowPrivateNetwork: validated.allowPrivateNetwork,
      signal: options.signal,
      redirect: 'manual',
    });

    if (AUDIO_REDIRECT_STATUSES.has(response.status)) {
      await response.body?.cancel().catch(() => undefined);
      const location = response.headers.get('location')?.trim();
      if (!location || hop === MAX_AUDIO_DOWNLOAD_REDIRECTS) {
        throw new GatewayProtocolError('Synthesized audio download redirect was rejected', {
          code: 'provider_error',
          status: 502,
          details: { provider: options.providerId },
        });
      }
      try {
        currentRaw = new URL(location, validated.url).toString();
      } catch {
        throw new GatewayProtocolError('Synthesized audio download redirect URL is invalid', {
          code: 'provider_error',
          status: 502,
          details: { provider: options.providerId },
        });
      }
      continue;
    }

    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      throw new GatewayProtocolError('Failed to download synthesized audio', {
        code: 'provider_error',
        status: 502,
        details: { provider: options.providerId, providerStatusCode: response.status },
      });
    }

    const bytes = await readBoundedResponseBytes(response, MAX_SPEECH_AUDIO_RESPONSE_BYTES, {
      failOnTruncate: true,
      errorMessage: 'Provider audio response exceeded maximum allowed size',
    });
    const contentType = detectAudioContentType({
      headerContentType: response.headers.get('content-type'),
      bytes,
      pathname: validated.url.pathname,
      requestedFormat: options.requestedFormat,
      fallback: 'audio/wav',
    });
    return { bytes, contentType };
  }

  throw new GatewayProtocolError('Synthesized audio download exceeded redirect limit', {
    code: 'provider_error',
    status: 502,
    details: { provider: options.providerId },
  });
}

function decodeInlineDashScopeAudio(
  raw: string,
  requestedFormat: string | undefined,
  providerId: string,
): { bytes: Uint8Array; contentType: string } {
  let declaredMime: string | null = null;
  let base64 = raw.trim();
  const dataUriMatch = /^data:([^;,]+);base64,([\s\S]*)$/iu.exec(base64);
  if (dataUriMatch) {
    declaredMime = dataUriMatch[1]!.trim();
    base64 = dataUriMatch[2]!.trim();
  }
  const compact = base64.replace(/\s+/gu, '');
  if (!compact || !/^[A-Za-z0-9+/]+=*$/u.test(compact)) {
    throw new GatewayProtocolError('Provider audio synthesis returned invalid base64 audio data', {
      code: 'provider_error',
      status: 502,
      details: { provider: providerId },
    });
  }
  const buffer = Buffer.from(compact, 'base64');
  if (buffer.byteLength === 0 || buffer.byteLength > MAX_SPEECH_AUDIO_RESPONSE_BYTES) {
    throw new GatewayProtocolError('Provider audio synthesis returned invalid audio payload size', {
      code: 'provider_error',
      status: 502,
      details: { provider: providerId },
    });
  }
  const bytes = new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
  const contentType = detectAudioContentType({
    headerContentType: declaredMime,
    bytes,
    requestedFormat,
    fallback: 'audio/wav',
  });
  return { bytes, contentType };
}

function extractDashScopeTranscriptionText(rawBytes: Uint8Array, providerId: string): string {
  const payload = parseJsonRecord(rawBytes, providerId, 'Provider audio transcription returned malformed JSON');
  const choices = Array.isArray(payload.choices) ? payload.choices : undefined;
  const firstChoice = choices && choices.length > 0 ? asRecord(choices[0]) : undefined;
  const message = asRecord(firstChoice?.message);
  const content = message?.content;

  if (typeof content === 'string') {
    return content;
  }
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const part of content) {
      if (typeof part === 'string') {
        parts.push(part);
        continue;
      }
      const record = asRecord(part);
      if (record && typeof record.text === 'string') {
        parts.push(record.text);
      }
    }
    return parts.join('');
  }
  throw new GatewayProtocolError('Provider audio transcription returned malformed response', {
    code: 'provider_error',
    status: 502,
    details: { provider: providerId },
  });
}

const AUDIO_MIME_TYPE_ALIASES: Readonly<Record<string, string>> = {
  'audio/x-wav': 'audio/wav',
  'audio/wave': 'audio/wav',
  'audio/vnd.wave': 'audio/wav',
  'audio/mp3': 'audio/mpeg',
  'audio/x-mpeg': 'audio/mpeg',
  'audio/x-m4a': 'audio/mp4',
};

function resolveAudioInputMimeType(rawType: string, filename: string): string {
  const mediaType = rawType.split(';', 1)[0]!.trim().toLowerCase();
  if (mediaType && mediaType !== 'application/octet-stream' && /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/u.test(mediaType)) {
    return AUDIO_MIME_TYPE_ALIASES[mediaType] ?? mediaType;
  }
  const ext = extractExtension(filename);
  return (ext && EXTENSION_MIME_TYPES[ext]) || 'audio/wav';
}

function detectAudioContentType(input: {
  headerContentType?: string | null;
  bytes: Uint8Array;
  pathname?: string;
  requestedFormat?: string;
  fallback: string;
}): string {
  const header = input.headerContentType?.trim();
  if (header) {
    const mediaType = header.split(';', 1)[0]!.trim().toLowerCase();
    if (mediaType.startsWith('audio/')) {
      return header;
    }
  }
  const sniffed = sniffAudioMimeType(input.bytes);
  if (sniffed) {
    return sniffed;
  }
  if (input.pathname) {
    const ext = extractExtension(input.pathname);
    if (ext && EXTENSION_MIME_TYPES[ext]) {
      return EXTENSION_MIME_TYPES[ext]!;
    }
  }
  if (input.requestedFormat) {
    return resolveSpeechContentType(null, input.requestedFormat);
  }
  return input.fallback;
}

function sniffAudioMimeType(bytes: Uint8Array): string | undefined {
  if (bytes.byteLength >= 12
    && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46
    && bytes[8] === 0x57 && bytes[9] === 0x41 && bytes[10] === 0x56 && bytes[11] === 0x45) {
    return 'audio/wav';
  }
  if (bytes.byteLength >= 4 && bytes[0] === 0x66 && bytes[1] === 0x4c && bytes[2] === 0x61 && bytes[3] === 0x43) {
    return 'audio/flac';
  }
  if (bytes.byteLength >= 4 && bytes[0] === 0x4f && bytes[1] === 0x67 && bytes[2] === 0x67 && bytes[3] === 0x53) {
    return 'audio/ogg';
  }
  if (bytes.byteLength >= 3 && bytes[0] === 0x49 && bytes[1] === 0x44 && bytes[2] === 0x33) {
    return 'audio/mpeg';
  }
  if (bytes.byteLength >= 2 && bytes[0] === 0xff && (bytes[1]! & 0xe0) === 0xe0) {
    return 'audio/mpeg';
  }
  return undefined;
}

function findFieldValue(fields: Array<[string, string]>, name: string): string | undefined {
  for (const [key, value] of fields) {
    if (key === name && value.trim()) {
      return value.trim();
    }
  }
  return undefined;
}

function parseJsonRecord(rawBytes: Uint8Array, providerId: string, message: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(new TextDecoder().decode(rawBytes));
    const record = asRecord(parsed);
    if (record) {
      return record;
    }
  } catch {
    // Fall through to safe error below.
  }
  throw new GatewayProtocolError(message, {
    code: 'provider_error',
    status: 502,
    details: { provider: providerId },
  });
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function extractExtension(value: string): string | undefined {
  const dot = value.lastIndexOf('.');
  if (dot < 0) return undefined;
  return value.slice(dot).toLowerCase();
}

function tryParseUrl(value: string): URL | undefined {
  try {
    return new URL(value.trim());
  } catch {
    return undefined;
  }
}

function stripIpv6Brackets(value: string): string {
  return value.startsWith('[') && value.endsWith(']') ? value.slice(1, -1) : value;
}

function isLoopbackHostname(hostname: string): boolean {
  const bare = stripIpv6Brackets(hostname.trim().toLowerCase());
  return bare === 'localhost' || bare === '127.0.0.1' || bare === '::1';
}
