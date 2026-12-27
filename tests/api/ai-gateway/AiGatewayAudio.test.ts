import { createServer as createHttpServer } from 'node:http';
import { PassThrough } from 'node:stream';
import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';

import { ApiServer } from '../../../src/api/ApiServer';
import { AuthMiddleware, type AuthenticatedRequest } from '../../../src/api/middleware/AuthMiddleware';
import { MultiAuthenticator } from '../../../src/api/auth/MultiAuthenticator';
import { GatewayApiKeyAuthenticator } from '../../../src/api/ai-gateway/auth/GatewayApiKeyAuthenticator';
import { AesInvocationTokenCodec } from '../../../src/api/ai-gateway/auth/InvocationTokenCodec';
import { AiGatewayService, type GatewayCredentialStore, type StoredGatewayCredential } from '../../../src/api/ai-gateway/AiGatewayService';
import {
  applyConciseVoiceStyle,
  buildAudioEndpointUrl,
  CONCISE_VOICE_DEFAULT_MAX_TOKENS,
  CONCISE_VOICE_SYSTEM_INSTRUCTION,
  MAX_TRANSCRIPTION_RESPONSE_BYTES,
  resolveSpeechContentType,
  safeAudioUpstreamError,
} from '../../../src/api/ai-gateway/audio';
import { readBoundedBuffer } from '../../../src/api/http/readBoundedBuffer';
import * as OfferingAuthorization from '../../../src/api/ai-gateway/providers/OfferingAuthorization';
import { encodePlaintextCredential } from '../../../src/api/ai-gateway/credentials/PlaintextCredentialPayload';
import { createDefaultProviderRegistry } from '../../../src/api/ai-gateway/providers/ProviderRegistry';
import { ProviderRuntimeRegistry } from '../../../src/api/ai-gateway/providers/ProviderRuntimeRegistry';
import { InMemorySessionAffinityStore } from '../../../src/api/ai-gateway/routing/InMemorySessionAffinityStore';
import { ModelRouter, type GatewayModelSelectionRepository } from '../../../src/api/ai-gateway/routing/ModelRouter';
import { registerAiGatewayRoutes, type AiGatewayHandlerOptions } from '../../../src/api/handlers/AiGatewayHandler';
import { ProviderHttpTransport } from '../../../src/api/service/provider-http-transport';

const WEB_ID = 'https://id.example/alice/profile/card#me';
const SYNTHETIC_API_KEY = 'sk-test-synthetic-audio-secret-do-not-leak';
const ORIGIN = 'http://127.0.0.1:3000';

function makeCredential(overrides: Partial<StoredGatewayCredential> = {}): StoredGatewayCredential {
  return {
    id: 'cred-1',
    credentialIri: 'https://pod.example/settings/credentials.ttl#cred-1',
    provider: 'openai',
    authMode: 'apiKey',
    enabled: true,
    storageMode: 'plaintext-v1',
    secretPayload: encodePlaintextCredential({ type: 'apiKey', apiKey: SYNTHETIC_API_KEY }),
    ...overrides,
  };
}

function createHarness(options: {
  deployment?: 'local' | 'cloud';
  credentials?: StoredGatewayCredential[];
  selectionRepository?: GatewayModelSelectionRepository;
  transportRequest?: (options: unknown) => Promise<Response>;
  handlerOptions?: Partial<AiGatewayHandlerOptions>;
} = {}) {
  const deployment = options.deployment ?? 'local';
  const credentials = options.credentials ?? [makeCredential()];
  const registry = createDefaultProviderRegistry();
  const affinityStore = new InMemorySessionAffinityStore({ secret: 'audio-test-secret' });
  const recordSuccess = vi.fn(async () => undefined);
  const recordFailure = vi.fn(async () => undefined);
  const credentialStore: GatewayCredentialStore = {
    listCredentials: vi.fn(async () => credentials),
    recordSuccess,
    recordFailure,
  };
  const router = new ModelRouter({
    registry,
    affinityStore,
    credentials: (input) => credentialStore.listCredentials(input),
    selectionRepository: options.selectionRepository,
  });
  const transportRequest = vi.fn(options.transportRequest ?? (async () => new Response(JSON.stringify({ text: 'hello world' }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  })));
  const transport = { request: transportRequest } as unknown as ProviderHttpTransport;
  const service = new AiGatewayService({
    deployment,
    registry,
    router,
    credentials: credentialStore,
    vault: {
      open: vi.fn(),
      seal: vi.fn(),
      rewrap: vi.fn(),
    } as never,
    runtimes: new ProviderRuntimeRegistry({ registry, transport }),
    transport,
  });
  return {
    service,
    registry,
    transportRequest,
    recordSuccess,
    recordFailure,
    handlerOptions: {
      service,
      ...options.handlerOptions,
    },
  };
}

function mockRequest(input: {
  method: string;
  url: string;
  body?: Buffer | string;
  headers?: Record<string, string>;
  auth?: AuthenticatedRequest['auth'];
}): AuthenticatedRequest {
  const req = new PassThrough() as PassThrough & AuthenticatedRequest;
  req.method = input.method;
  req.url = input.url;
  req.headers = { host: 'localhost', ...input.headers };
  req.auth = input.auth;
  if (input.body !== undefined) {
    req.end(input.body);
  } else {
    req.end();
  }
  return req;
}

function mockResponse() {
  const emitter = new EventEmitter();
  const rawChunks: Buffer[] = [];
  const res = Object.assign(emitter, {
    statusCode: 0,
    headers: {} as Record<string, string>,
    headersSent: false,
    writableEnded: false,
    destroyed: false,
    destroyError: undefined as Error | undefined,
    setHeader(name: string, value: string) {
      res.headers[name.toLowerCase()] = value;
    },
    write(chunk: Buffer | string) {
      res.headersSent = true;
      rawChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      return true;
    },
    end(payload?: Buffer | string) {
      if (payload !== undefined) {
        res.write(payload);
      }
      res.headersSent = true;
      res.writableEnded = true;
      res.emit('finish');
      res.emit('close');
    },
    destroy(error?: Error) {
      res.destroyed = true;
      res.destroyError = error;
      res.emit('close');
    },
    buffer(): Buffer {
      return Buffer.concat(rawChunks);
    },
    text(): string {
      return Buffer.concat(rawChunks).toString('utf8');
    },
    json(): unknown {
      return JSON.parse(res.text());
    },
  });
  return res;
}

async function serializeMultipart(parts: {
  model?: string;
  file?: { bytes: Uint8Array; filename: string; contentType: string };
  fields?: Record<string, string>;
}): Promise<{ body: Buffer; contentType: string }> {
  const form = new FormData();
  if (parts.model !== undefined) {
    form.append('model', parts.model);
  }
  if (parts.file) {
    form.append('file', new File([Buffer.from(parts.file.bytes)], parts.file.filename, { type: parts.file.contentType }));
  }
  for (const [key, value] of Object.entries(parts.fields ?? {})) {
    form.append(key, value);
  }
  const req = new Request('http://localhost/upload', { method: 'POST', body: form });
  const contentType = req.headers.get('content-type')!;
  const body = Buffer.from(await req.arrayBuffer());
  return { body, contentType };
}

function createHandlerServer(harness: ReturnType<typeof createHarness>) {
  const routes = new Map<string, (req: AuthenticatedRequest, res: never) => Promise<void>>();
  const server = {
    get: (path: string, handler: (req: AuthenticatedRequest, res: never) => Promise<void>) => routes.set(`GET ${path}`, handler),
    post: (path: string, handler: (req: AuthenticatedRequest, res: never) => Promise<void>) => routes.set(`POST ${path}`, handler),
  };
  registerAiGatewayRoutes(server as never, harness.handlerOptions);
  return {
    async invoke(method: string, url: string, req: AuthenticatedRequest, res: ReturnType<typeof mockResponse>) {
      const handler = routes.get(`${method} ${url}`);
      if (!handler) throw new Error(`No route registered for ${method} ${url}`);
      await handler(req, res as never);
    },
  };
}

const SOLID_AUTH: AuthenticatedRequest['auth'] = {
  type: 'solid',
  webId: WEB_ID,
  scopes: ['models:read', 'inference:write'],
};

describe('AI Gateway audio helpers', () => {
  it('builds audio URLs without duplicating /v1 segments', () => {
    expect(buildAudioEndpointUrl('https://api.example', '/audio/transcriptions')).toBe('https://api.example/v1/audio/transcriptions');
    expect(buildAudioEndpointUrl('https://api.example/', '/audio/speech')).toBe('https://api.example/v1/audio/speech');
    expect(buildAudioEndpointUrl('https://api.example/v1', '/audio/transcriptions')).toBe('https://api.example/v1/audio/transcriptions');
    expect(buildAudioEndpointUrl('https://api.example/v1/', '/audio/speech')).toBe('https://api.example/v1/audio/speech');
    expect(buildAudioEndpointUrl('http://127.0.0.1:8080/proxy/v1/', '/audio/speech')).toBe('http://127.0.0.1:8080/proxy/v1/audio/speech');
  });

  it('resolves accurate audio MIME types with upstream audio/* precedence', () => {
    expect(resolveSpeechContentType('audio/wav; charset=binary', 'mp3')).toBe('audio/wav; charset=binary');
    expect(resolveSpeechContentType('application/octet-stream', 'mp3')).toBe('audio/mpeg');
    expect(resolveSpeechContentType(null, 'opus')).toBe('audio/opus');
    expect(resolveSpeechContentType(null, 'aac')).toBe('audio/aac');
    expect(resolveSpeechContentType(null, 'flac')).toBe('audio/flac');
    expect(resolveSpeechContentType(null, 'wav')).toBe('audio/wav');
    expect(resolveSpeechContentType(null, 'pcm')).toBe('audio/pcm');
    expect(resolveSpeechContentType(null, undefined)).toBe('audio/mpeg');
  });

  it('shapes concise-voice Chat Completions requests without altering normal requests', () => {
    const original = {
      model: 'gpt-4.1',
      messages: [{ role: 'user', content: 'What time is it?' }],
    };
    expect(applyConciseVoiceStyle(original, undefined)).toBe(original);
    expect(applyConciseVoiceStyle(original, 'default')).toBe(original);

    const shaped = applyConciseVoiceStyle(original, 'concise-voice') as Record<string, unknown>;
    expect(shaped).not.toBe(original);
    expect(original.messages).toHaveLength(1);
    expect(shaped.max_tokens).toBe(CONCISE_VOICE_DEFAULT_MAX_TOKENS);
    expect(shaped.messages).toEqual([
      { role: 'system', content: CONCISE_VOICE_SYSTEM_INSTRUCTION },
      { role: 'user', content: 'What time is it?' },
    ]);

    // Does not duplicate instruction on repeated shaping.
    const shapedAgain = applyConciseVoiceStyle(shaped, 'CONCISE-VOICE') as Record<string, unknown>;
    expect((shapedAgain.messages as unknown[])).toHaveLength(2);

    // Respects explicit caller max_tokens / max_completion_tokens.
    const withMaxTokens = applyConciseVoiceStyle({ ...original, max_tokens: 96 }, 'concise-voice') as Record<string, unknown>;
    expect(withMaxTokens.max_tokens).toBe(96);
    const withMaxCompletion = applyConciseVoiceStyle({ ...original, max_completion_tokens: 128 }, 'concise-voice') as Record<string, unknown>;
    expect(withMaxCompletion.max_tokens).toBeUndefined();
    expect(withMaxCompletion.max_completion_tokens).toBe(128);
  });
});

describe('POST /v1/audio/transcriptions', () => {
  it('forwards multipart fields and exact file bytes to upstream and returns JSON', async () => {
    const fileBytes = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x00, 0xff, 0x10, 0x20]);
    const harness = createHarness({
      credentials: [makeCredential({
        provider: 'custom',
        metadata: {
          baseUrl: 'http://127.0.0.1:8080/v1/',
          proxyUrl: 'http://127.0.0.1:7890',
          customModels: [{ id: 'my-whisper-v3', capabilities: ['stt'] }],
        },
        models: ['my-whisper-v3'],
      })],
    });
    const server = createHandlerServer(harness);
    const multipart = await serializeMultipart({
      model: 'custom/my-whisper-v3',
      file: { bytes: fileBytes, filename: 'clip.wav', contentType: 'audio/wav' },
      fields: {
        language: 'zh',
        prompt: 'technical terms',
        response_format: 'json',
        temperature: '0.2',
      },
    });
    const req = mockRequest({
      method: 'POST',
      url: '/v1/audio/transcriptions',
      headers: { 'content-type': multipart.contentType },
      body: multipart.body,
      auth: SOLID_AUTH,
    });
    const res = mockResponse();

    await server.invoke('POST', '/v1/audio/transcriptions', req, res);

    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toBe('application/json');
    expect(res.json()).toEqual({ text: 'hello world' });
    expect(harness.recordSuccess).toHaveBeenCalledTimes(1);

    expect(harness.transportRequest).toHaveBeenCalledTimes(1);
    const call = harness.transportRequest.mock.calls[0]![0] as {
      url: string;
      method: string;
      headers: Record<string, string>;
      body: Uint8Array;
      proxy?: string;
      allowPrivateNetwork?: boolean;
    };
    expect(call.url).toBe('http://127.0.0.1:8080/v1/audio/transcriptions');
    expect(call.method).toBe('POST');
    expect(call.proxy).toBe('http://127.0.0.1:7890');
    expect(call.allowPrivateNetwork).toBe(true);
    expect(call.headers.authorization).toBe(`Bearer ${SYNTHETIC_API_KEY}`);
    expect(call.headers['content-type']).toMatch(/^multipart\/form-data; boundary=/u);
    expect(call.body).toBeInstanceOf(Uint8Array);
    const parsedForm = await new Request('http://localhost/check', {
      method: 'POST',
      headers: { 'content-type': call.headers['content-type'] },
      body: call.body,
    }).formData();
    expect(parsedForm.get('model')).toBe('my-whisper-v3');
    expect(parsedForm.get('language')).toBe('zh');
    expect(parsedForm.get('prompt')).toBe('technical terms');
    expect(parsedForm.get('response_format')).toBe('json');
    expect(parsedForm.get('temperature')).toBe('0.2');
    const forwardedFile = parsedForm.get('file') as File;
    expect(forwardedFile.name).toBe('clip.wav');
    expect(forwardedFile.type).toBe('audio/wav');
    expect(new Uint8Array(await forwardedFile.arrayBuffer())).toEqual(fileBytes);
  });

  it('preserves text/plain transcription responses', async () => {
    const harness = createHarness({
      transportRequest: vi.fn(async () => new Response('plain transcript line\n', {
        status: 200,
        headers: { 'content-type': 'text/plain; charset=utf-8' },
      })),
    });
    const server = createHandlerServer(harness);
    const multipart = await serializeMultipart({
      model: 'openai/whisper-1',
      file: { bytes: new Uint8Array([1, 2, 3, 4]), filename: 'sample.mp3', contentType: 'audio/mpeg' },
      fields: { response_format: 'text' },
    });
    const res = mockResponse();
    await server.invoke('POST', '/v1/audio/transcriptions', mockRequest({
      method: 'POST',
      url: '/v1/audio/transcriptions',
      headers: { 'content-type': multipart.contentType },
      body: multipart.body,
      auth: SOLID_AUTH,
    }), res);

    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toBe('text/plain; charset=utf-8');
    expect(res.text()).toBe('plain transcript line\n');
  });

  it('rejects missing fields, invalid content-type, and oversized bodies', async () => {
    const harness = createHarness({ handlerOptions: { audioTranscriptionBodyLimitBytes: 1024 } });
    const server = createHandlerServer(harness);

    // Non-multipart content-type -> 400
    const badTypeRes = mockResponse();
    await server.invoke('POST', '/v1/audio/transcriptions', mockRequest({
      method: 'POST',
      url: '/v1/audio/transcriptions',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'whisper-1' }),
      auth: SOLID_AUTH,
    }), badTypeRes);
    expect(badTypeRes.statusCode).toBe(400);

    // Missing file -> 400
    const noFile = await serializeMultipart({ model: 'whisper-1' });
    const noFileRes = mockResponse();
    await server.invoke('POST', '/v1/audio/transcriptions', mockRequest({
      method: 'POST',
      url: '/v1/audio/transcriptions',
      headers: { 'content-type': noFile.contentType },
      body: noFile.body,
      auth: SOLID_AUTH,
    }), noFileRes);
    expect(noFileRes.statusCode).toBe(400);

    // Missing model -> 400
    const noModel = await serializeMultipart({
      file: { bytes: new Uint8Array([1, 2, 3]), filename: 'a.wav', contentType: 'audio/wav' },
    });
    const noModelRes = mockResponse();
    await server.invoke('POST', '/v1/audio/transcriptions', mockRequest({
      method: 'POST',
      url: '/v1/audio/transcriptions',
      headers: { 'content-type': noModel.contentType },
      body: noModel.body,
      auth: SOLID_AUTH,
    }), noModelRes);
    expect(noModelRes.statusCode).toBe(400);

    // Oversized body -> 413 (stream limit)
    const tooLargeRes = mockResponse();
    await server.invoke('POST', '/v1/audio/transcriptions', mockRequest({
      method: 'POST',
      url: '/v1/audio/transcriptions',
      headers: { 'content-type': 'multipart/form-data; boundary=abc' },
      body: Buffer.alloc(2048, 0x41),
      auth: SOLID_AUTH,
    }), tooLargeRes);
    expect(tooLargeRes.statusCode).toBe(413);

    // Oversized Content-Length header -> 413
    const declaredLargeRes = mockResponse();
    await server.invoke('POST', '/v1/audio/transcriptions', mockRequest({
      method: 'POST',
      url: '/v1/audio/transcriptions',
      headers: { 'content-type': 'multipart/form-data; boundary=abc', 'content-length': '999999' },
      body: Buffer.from('tiny'),
      auth: SOLID_AUTH,
    }), declaredLargeRes);
    expect(declaredLargeRes.statusCode).toBe(413);
    expect(harness.transportRequest).not.toHaveBeenCalled();
  });

  it('redacts secrets from upstream error responses and preserves Retry-After', async () => {
    const harness = createHarness({
      transportRequest: vi.fn(async () => new Response(JSON.stringify({
        error: {
          message: `Invalid token ${SYNTHETIC_API_KEY} with header Bearer another-secret-token`,
          type: 'invalid_request_error',
        },
      }), {
        status: 429,
        headers: {
          'content-type': 'application/json',
          'retry-after': '12',
        },
      })),
    });
    const server = createHandlerServer(harness);
    const multipart = await serializeMultipart({
      model: 'openai/whisper-1',
      file: { bytes: new Uint8Array([1, 2, 3, 4]), filename: 'a.wav', contentType: 'audio/wav' },
    });
    const res = mockResponse();
    await server.invoke('POST', '/v1/audio/transcriptions', mockRequest({
      method: 'POST',
      url: '/v1/audio/transcriptions',
      headers: { 'content-type': multipart.contentType },
      body: multipart.body,
      auth: SOLID_AUTH,
    }), res);

    expect(res.statusCode).toBe(429);
    expect(res.headers['retry-after']).toBe('12');
    expect(res.text()).not.toContain(SYNTHETIC_API_KEY);
    expect(res.text()).not.toContain('another-secret-token');
    expect(res.text()).toContain('[REDACTED]');
    expect(harness.recordFailure).toHaveBeenCalledTimes(1);
  });

  it('rejects Anthropic-only credentials and untrusted cloud baseUrl overrides', async () => {
    const anthropicHarness = createHarness({
      credentials: [makeCredential({
        provider: 'custom',
        metadata: { baseUrl: 'https://api.example/v1', compatibility: 'anthropic' },
        models: ['whisper-1'],
      })],
    });
    const anthropicServer = createHandlerServer(anthropicHarness);
    const multipart = await serializeMultipart({
      model: 'custom/whisper-1',
      file: { bytes: new Uint8Array([1, 2, 3]), filename: 'a.wav', contentType: 'audio/wav' },
    });
    const anthropicRes = mockResponse();
    await anthropicServer.invoke('POST', '/v1/audio/transcriptions', mockRequest({
      method: 'POST',
      url: '/v1/audio/transcriptions',
      headers: { 'content-type': multipart.contentType },
      body: multipart.body,
      auth: SOLID_AUTH,
    }), anthropicRes);
    expect(anthropicRes.statusCode).toBe(400);

    const cloudHarness = createHarness({
      deployment: 'cloud',
      credentials: [makeCredential({
        provider: 'openai',
        metadata: { baseUrl: 'https://evil.example/v1' },
      })],
    });
    const cloudServer = createHandlerServer(cloudHarness);
    const cloudMultipart = await serializeMultipart({
      model: 'openai/whisper-1',
      file: { bytes: new Uint8Array([1, 2, 3]), filename: 'a.wav', contentType: 'audio/wav' },
    });
    const cloudRes = mockResponse();
    await cloudServer.invoke('POST', '/v1/audio/transcriptions', mockRequest({
      method: 'POST',
      url: '/v1/audio/transcriptions',
      headers: { 'content-type': cloudMultipart.contentType },
      body: cloudMultipart.body,
      auth: SOLID_AUTH,
    }), cloudRes);
    expect(cloudRes.statusCode).toBe(400);
    expect(cloudHarness.transportRequest).not.toHaveBeenCalled();

    // Native Anthropic provider (no OpenAI-compatible protocol) -> 400
    const nativeAnthropicHarness = createHarness({
      credentials: [makeCredential({
        provider: 'anthropic',
        models: ['whisper-1'],
      })],
    });
    const nativeAnthropicServer = createHandlerServer(nativeAnthropicHarness);
    const nativeAnthropicMultipart = await serializeMultipart({
      model: 'anthropic/whisper-1',
      file: { bytes: new Uint8Array([1, 2, 3]), filename: 'a.wav', contentType: 'audio/wav' },
    });
    const nativeAnthropicRes = mockResponse();
    await nativeAnthropicServer.invoke('POST', '/v1/audio/transcriptions', mockRequest({
      method: 'POST',
      url: '/v1/audio/transcriptions',
      headers: { 'content-type': nativeAnthropicMultipart.contentType },
      body: nativeAnthropicMultipart.body,
      auth: SOLID_AUTH,
    }), nativeAnthropicRes);
    expect(nativeAnthropicRes.statusCode).toBe(400);
    expect(nativeAnthropicHarness.transportRequest).not.toHaveBeenCalled();
  });

  it('bounds oversized upstream transcription responses, redacts JSON-escaped secrets, and handles client abort', async () => {
    // 1. Oversized upstream transcription response -> 502
    const oversizedHarness = createHarness({
      transportRequest: async () => new Response(new Uint8Array(MAX_TRANSCRIPTION_RESPONSE_BYTES + 128), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    });
    const oversizedServer = createHandlerServer(oversizedHarness);
    const multipart = await serializeMultipart({
      model: 'openai/whisper-1',
      file: { bytes: new Uint8Array([1, 2, 3]), filename: 'a.wav', contentType: 'audio/wav' },
    });
    const oversizedRes = mockResponse();
    await oversizedServer.invoke('POST', '/v1/audio/transcriptions', mockRequest({
      method: 'POST',
      url: '/v1/audio/transcriptions',
      headers: { 'content-type': multipart.contentType },
      body: multipart.body,
      auth: SOLID_AUTH,
    }), oversizedRes);
    expect(oversizedRes.statusCode).toBe(502);
    expect(oversizedHarness.recordFailure).toHaveBeenCalledTimes(1);

    // 2. JSON-escaped secret containing quotes/backslashes is redacted after JSON.parse
    const escapedSecret = 'sk-test-"quoted"\\slash-secret';
    const upstreamError = new Response(JSON.stringify({
      error: { message: `rejected key ${escapedSecret}` },
    }), { status: 401, headers: { 'content-type': 'application/json' } });
    const shapedError = await safeAudioUpstreamError(upstreamError, escapedSecret, 'openai');
    expect(shapedError.message).not.toContain(escapedSecret);
    expect(shapedError.message).toContain('[REDACTED]');

    // 3. readBoundedBuffer rejects cleanly on premature abort instead of hanging
    const abortedStream = new PassThrough() as PassThrough & AuthenticatedRequest;
    abortedStream.headers = {};
    const pending = readBoundedBuffer(abortedStream, { limitBytes: 1024 });
    abortedStream.write(Buffer.from('partial'));
    abortedStream.emit('aborted');
    await expect(pending).rejects.toThrow(/aborted/i);
  });

  it('replaces caller invocation headers with dispatchInvocationMetadata when declared', async () => {
    const spy = vi.spyOn(OfferingAuthorization, 'offeringDispatchDeclaration').mockReturnValue({
      upstreamIdentity: { client: 'XpodDeclaredTest' },
    } as never);
    try {
      const harness = createHarness({
        credentials: [makeCredential({
          provider: 'openai',
          metadata: { offeringId: 'api-platform' },
        })],
      });
      const server = createHandlerServer(harness);
      const multipart = await serializeMultipart({
        model: 'openai/whisper-1',
        file: { bytes: new Uint8Array([1, 2, 3]), filename: 'a.wav', contentType: 'audio/wav' },
      });
      const res = mockResponse();
      await server.invoke('POST', '/v1/audio/transcriptions', mockRequest({
        method: 'POST',
        url: '/v1/audio/transcriptions',
        headers: {
          'content-type': multipart.contentType,
          'user-agent': 'CallerSpoofedAgent/9.9',
          'x-opencode-session': 'caller-session-should-drop',
        },
        body: multipart.body,
        auth: SOLID_AUTH,
      }), res);
      expect(res.statusCode).toBe(200);
      const call = harness.transportRequest.mock.calls[0]![0] as { headers: Record<string, string> };
      expect(call.headers['user-agent']).toMatch(/^XpodDeclaredTest\//u);
      expect(call.headers['user-agent']).not.toContain('CallerSpoofedAgent');
      expect(call.headers['x-opencode-session']).toBeUndefined();
    } finally {
      spy.mockRestore();
    }
  });

  it('rejects execution-host connections for audio endpoints', async () => {
    const harness = createHarness({
      credentials: [makeCredential({
        provider: 'openai',
        executionHostConnection: {
          id: 'cred-1',
          provider: 'openai',
          authMode: 'apiKey',
          offeringId: 'api-platform',
          enabled: true,
          openAccess: vi.fn(),
        } as never,
      })],
    });
    const server = createHandlerServer(harness);
    const multipart = await serializeMultipart({
      model: 'openai/whisper-1',
      file: { bytes: new Uint8Array([1, 2, 3]), filename: 'a.wav', contentType: 'audio/wav' },
    });
    const res = mockResponse();
    await server.invoke('POST', '/v1/audio/transcriptions', mockRequest({
      method: 'POST',
      url: '/v1/audio/transcriptions',
      headers: { 'content-type': multipart.contentType },
      body: multipart.body,
      auth: SOLID_AUTH,
    }), res);
    expect(res.statusCode).toBe(403);
    expect(harness.transportRequest).not.toHaveBeenCalled();
  });
});

describe('POST /v1/audio/speech', () => {
  it('streams raw binary audio bytes and accurate Content-Type from upstream', async () => {
    const audioBytes = new Uint8Array([0xff, 0xfb, 0x90, 0x64, 0x00, 0x01, 0x02, 0xfe]);
    const harness = createHarness({
      credentials: [makeCredential({
        provider: 'custom',
        metadata: { baseUrl: 'http://127.0.0.1:9000' },
        models: ['tts-1'],
      })],
      transportRequest: vi.fn(async () => new Response(audioBytes, {
        status: 200,
        headers: { 'content-type': 'audio/mpeg' },
      })),
    });
    const server = createHandlerServer(harness);
    const res = mockResponse();

    await server.invoke('POST', '/v1/audio/speech', mockRequest({
      method: 'POST',
      url: '/v1/audio/speech',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'custom/tts-1',
        input: 'Hello from Xpod voice gateway.',
        voice: 'alloy',
        response_format: 'mp3',
        speed: 1.25,
      }),
      auth: SOLID_AUTH,
    }), res);

    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toBe('audio/mpeg');
    expect(new Uint8Array(res.buffer())).toEqual(audioBytes);
    expect(harness.recordSuccess).toHaveBeenCalledTimes(1);

    const call = harness.transportRequest.mock.calls[0]![0] as {
      url: string;
      method: string;
      headers: Record<string, string>;
      body: string;
    };
    expect(call.url).toBe('http://127.0.0.1:9000/v1/audio/speech');
    expect(call.method).toBe('POST');
    expect(call.headers['content-type']).toBe('application/json');
    expect(call.headers.authorization).toBe(`Bearer ${SYNTHETIC_API_KEY}`);
    expect(JSON.parse(call.body)).toEqual({
      model: 'tts-1',
      input: 'Hello from Xpod voice gateway.',
      voice: 'alloy',
      response_format: 'mp3',
      speed: 1.25,
    });
  });

  it('validates speech fields, enforces JSON body size limit, and masks upstream secrets', async () => {
    const harness = createHarness({
      handlerOptions: { audioSpeechBodyLimitBytes: 128 },
      transportRequest: vi.fn(async () => new Response(JSON.stringify({
        error: { message: `bad key ${SYNTHETIC_API_KEY}` },
      }), { status: 401, headers: { 'content-type': 'application/json' } })),
    });
    const server = createHandlerServer(harness);

    for (const payload of [
      { input: 'hello' },
      { model: 'tts-1', input: '   ' },
      { model: 'tts-1', input: 'hi', response_format: 'ogg' },
      { model: 'tts-1', input: 'hi', speed: 10 },
    ]) {
      const res = mockResponse();
      await server.invoke('POST', '/v1/audio/speech', mockRequest({
        method: 'POST',
        url: '/v1/audio/speech',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
        auth: SOLID_AUTH,
      }), res);
      expect(res.statusCode).toBe(400);
    }

    const oversizedRes = mockResponse();
    await server.invoke('POST', '/v1/audio/speech', mockRequest({
      method: 'POST',
      url: '/v1/audio/speech',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'tts-1', input: 'a'.repeat(300) }),
      auth: SOLID_AUTH,
    }), oversizedRes);
    expect(oversizedRes.statusCode).toBe(413);

    const authErrRes = mockResponse();
    await server.invoke('POST', '/v1/audio/speech', mockRequest({
      method: 'POST',
      url: '/v1/audio/speech',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'openai/tts-1', input: 'hello' }),
      auth: SOLID_AUTH,
    }), authErrRes);
    expect(authErrRes.statusCode).toBe(401);
    expect(authErrRes.text()).not.toContain(SYNTHETIC_API_KEY);
    expect(authErrRes.text()).toContain('[REDACTED]');
  });

  it('enforces inference:write scope for audio routes', async () => {
    const harness = createHarness();
    const server = createHandlerServer(harness);
    const res = mockResponse();

    await server.invoke('POST', '/v1/audio/speech', mockRequest({
      method: 'POST',
      url: '/v1/audio/speech',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'openai/tts-1', input: 'hello' }),
      auth: { type: 'solid', webId: WEB_ID, scopes: ['models:read'] },
    }), res);

    expect(res.statusCode).toBe(403);
    expect(harness.transportRequest).not.toHaveBeenCalled();
  });

  it('returns 502 before first chunk, destroys response mid-stream error, and cancels reader on disconnect', async () => {
    // 1. Error before first chunk -> 502 JSON error (never 200 empty body)
    const preChunkHarness = createHarness({
      transportRequest: async () => new Response(new ReadableStream<Uint8Array>({
        start(controller) {
          controller.error(new Error('upstream failed before first byte'));
        },
      }), { status: 200, headers: { 'content-type': 'audio/mpeg' } }),
    });
    const preChunkServer = createHandlerServer(preChunkHarness);
    const preChunkRes = mockResponse();
    await preChunkServer.invoke('POST', '/v1/audio/speech', mockRequest({
      method: 'POST',
      url: '/v1/audio/speech',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'openai/tts-1', input: 'hello' }),
      auth: SOLID_AUTH,
    }), preChunkRes);
    expect(preChunkRes.statusCode).toBe(502);
    expect(preChunkRes.writableEnded).toBe(true);
    expect(preChunkRes.json()).toMatchObject({ error: { code: 'provider_error' } });

    // 2. Error mid-stream after first chunk -> destroy() (never clean end())
    const midStreamHarness = createHarness({
      transportRequest: async () => new Response(new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array([0x01, 0x02, 0x03]));
        },
        pull(controller) {
          controller.error(new Error('upstream reset mid-stream'));
        },
      }), { status: 200, headers: { 'content-type': 'audio/mpeg' } }),
    });
    const midStreamServer = createHandlerServer(midStreamHarness);
    const midStreamRes = mockResponse();
    await midStreamServer.invoke('POST', '/v1/audio/speech', mockRequest({
      method: 'POST',
      url: '/v1/audio/speech',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'openai/tts-1', input: 'hello' }),
      auth: SOLID_AUTH,
    }), midStreamRes);
    expect(midStreamRes.statusCode).toBe(200);
    expect(new Uint8Array(midStreamRes.buffer())).toEqual(new Uint8Array([0x01, 0x02, 0x03]));
    expect(midStreamRes.writableEnded).toBe(false);
    expect(midStreamRes.destroyed).toBe(true);

    // 3. Client disconnect cancels upstream reader cleanly
    let cancelled = false;
    let emitSecondChunk: (() => void) | undefined;
    const disconnectHarness = createHarness({
      transportRequest: async () => new Response(new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array([0xaa, 0xbb]));
          emitSecondChunk = () => controller.enqueue(new Uint8Array([0xcc]));
        },
        pull() {
          return new Promise<void>(() => {
            // Keep open until cancelled by client disconnect.
          });
        },
        cancel() {
          cancelled = true;
        },
      }), { status: 200, headers: { 'content-type': 'audio/mpeg' } }),
    });
    const disconnectServer = createHandlerServer(disconnectHarness);
    const disconnectRes = mockResponse();
    const pending = disconnectServer.invoke('POST', '/v1/audio/speech', mockRequest({
      method: 'POST',
      url: '/v1/audio/speech',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'openai/tts-1', input: 'hello' }),
      auth: SOLID_AUTH,
    }), disconnectRes);
    await new Promise((resolve) => setTimeout(resolve, 10));
    disconnectRes.destroyed = true;
    disconnectRes.emit('close');
    emitSecondChunk?.();
    await pending;
    expect(cancelled).toBe(true);
    expect(disconnectRes.writableEnded).toBe(false);
  });
});

describe('/v1/models audio protocol projection', () => {
  it('surfaces audioTranscriptions and audioSpeech for speech-capable Pod models', async () => {
    const harness = createHarness({
      credentials: [
        makeCredential({
          provider: 'openai',
          models: ['gpt-4.1', 'whisper-1', 'gpt-4o-transcribe', 'tts-1', 'gpt-4o-mini-tts'],
        }),
        makeCredential({
          id: 'cred-anthropic',
          credentialIri: 'https://pod.example/settings/credentials.ttl#cred-anthropic',
          provider: 'anthropic',
          models: ['whisper-1'],
        }),
        makeCredential({
          id: 'cred-custom',
          credentialIri: 'https://pod.example/settings/credentials.ttl#cred-custom',
          provider: 'custom',
          metadata: {
            baseUrl: 'http://127.0.0.1:8080/v1',
            customModels: [
              { id: 'corp-voice-in', capabilities: ['stt'] },
              { id: 'corp-voice-out', capabilities: ['tts'] },
              { id: 'corp-omni-chat', inputModalities: ['text', 'audio'], outputModalities: ['text', 'audio'] },
              { id: 'whisper-text-only', inputModalities: ['text'], outputModalities: ['text'] },
            ],
          },
        }),
      ],
    });
    const server = createHandlerServer(harness);
    const res = mockResponse();
    await server.invoke('GET', '/v1/models', mockRequest({
      method: 'GET',
      url: '/v1/models',
      auth: SOLID_AUTH,
    }), res);

    expect(res.statusCode).toBe(200);
    const data = (res.json() as { data: Array<{ id: string; owned_by: string; protocols?: string[] }> }).data;
    const byKey = new Map(data.map((item) => [`${item.owned_by}/${item.id}`, item]));

    expect(byKey.get('openai/whisper-1')?.protocols).toContain('audioTranscriptions');
    expect(byKey.get('openai/gpt-4o-transcribe')?.protocols).toContain('audioTranscriptions');
    expect(byKey.get('openai/tts-1')?.protocols).toContain('audioSpeech');
    expect(byKey.get('openai/gpt-4o-mini-tts')?.protocols).toContain('audioSpeech');
    expect(byKey.get('anthropic/whisper-1')?.protocols).toBeUndefined();
    expect(byKey.get('custom/corp-voice-in')?.protocols).toEqual(['audioTranscriptions']);
    expect(byKey.get('custom/corp-voice-out')?.protocols).toEqual(['audioSpeech']);
    expect(byKey.get('custom/corp-omni-chat')?.protocols).toBeUndefined();
    expect(byKey.get('custom/whisper-text-only')?.protocols).toBeUndefined();
    expect(byKey.get('openai/gpt-4.1')?.protocols).not.toContain('audioTranscriptions');
    expect(byKey.get('openai/gpt-4.1')?.protocols).not.toContain('audioSpeech');
  });
});

describe('X-Xpod-Response-Style concise-voice integration in AiGatewayHandler', () => {
  it('shapes /v1/chat/completions only when concise-voice header is set', async () => {
    const harness = createHarness();
    const completeSpy = vi.spyOn(harness.service, 'complete').mockResolvedValue({
      id: 'chatcmpl_1',
      object: 'chat.completion',
      created: 1,
      model: 'gpt-4.1',
      choices: [{ index: 0, message: { role: 'assistant', content: 'It is noon.' }, finish_reason: 'stop' }],
    });
    const server = createHandlerServer(harness);

    // Normal request stays untouched.
    const normalRes = mockResponse();
    await server.invoke('POST', '/v1/chat/completions', mockRequest({
      method: 'POST',
      url: '/v1/chat/completions',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'gpt-4.1', messages: [{ role: 'user', content: 'hi' }] }),
      auth: SOLID_AUTH,
    }), normalRes);
    expect(normalRes.statusCode).toBe(200);
    expect(completeSpy.mock.calls[0]![0].body).toEqual({
      model: 'gpt-4.1',
      messages: [{ role: 'user', content: 'hi' }],
    });

    // Concise-voice request injects system prompt and default max_tokens.
    const voiceRes = mockResponse();
    await server.invoke('POST', '/v1/chat/completions', mockRequest({
      method: 'POST',
      url: '/v1/chat/completions',
      headers: { 'content-type': 'application/json', 'x-xpod-response-style': 'concise-voice' },
      body: JSON.stringify({ model: 'gpt-4.1', messages: [{ role: 'user', content: 'hi' }] }),
      auth: SOLID_AUTH,
    }), voiceRes);
    expect(voiceRes.statusCode).toBe(200);
    expect(completeSpy.mock.calls[1]![0].body).toEqual({
      model: 'gpt-4.1',
      max_tokens: CONCISE_VOICE_DEFAULT_MAX_TOKENS,
      messages: [
        { role: 'system', content: CONCISE_VOICE_SYSTEM_INSTRUCTION },
        { role: 'user', content: 'hi' },
      ],
    });

    // Responses protocol is unaffected.
    const responsesRes = mockResponse();
    await server.invoke('POST', '/v1/responses', mockRequest({
      method: 'POST',
      url: '/v1/responses',
      headers: { 'content-type': 'application/json', 'x-xpod-response-style': 'concise-voice' },
      body: JSON.stringify({ model: 'gpt-4.1', input: 'hi' }),
      auth: SOLID_AUTH,
    }), responsesRes);
    expect(completeSpy.mock.calls[2]![0].body).toEqual({
      model: 'gpt-4.1',
      input: 'hi',
    });

    // Stream=true + existing system message preserves caller's system prompt and shapes stream request.
    const executeSpy = vi.spyOn(harness.service, 'execute').mockResolvedValue({
      protocol: 'chatCompletions',
      frontend: {
        protocol: 'chatCompletions',
        parseRequest: vi.fn(),
        createEventSerializer: () => ({
          serializeEvent: () => ({ id: 'c1', object: 'chat.completion.chunk', choices: [{ index: 0, delta: { content: 'ok' }, finish_reason: 'stop' }] }),
        }),
      },
      request: { model: 'gpt-4.1', messages: [], tools: [], stream: true, protocolExtensions: {} },
      route: { model: 'gpt-4.1' } as never,
      events: (async function* () {
        yield { type: 'text.delta' as const, text: 'ok' };
      })(),
    });
    const streamVoiceRes = mockResponse();
    await server.invoke('POST', '/v1/chat/completions', mockRequest({
      method: 'POST',
      url: '/v1/chat/completions',
      headers: { 'content-type': 'application/json', 'x-xpod-response-style': 'concise-voice' },
      body: JSON.stringify({
        model: 'gpt-4.1',
        stream: true,
        messages: [
          { role: 'system', content: 'You are a terse assistant.' },
          { role: 'user', content: 'status?' },
        ],
      }),
      auth: SOLID_AUTH,
    }), streamVoiceRes);
    expect(streamVoiceRes.statusCode).toBe(200);
    expect(executeSpy.mock.calls[0]![0].body).toEqual({
      model: 'gpt-4.1',
      stream: true,
      max_tokens: CONCISE_VOICE_DEFAULT_MAX_TOKENS,
      messages: [
        { role: 'system', content: CONCISE_VOICE_SYSTEM_INSTRUCTION },
        { role: 'system', content: 'You are a terse assistant.' },
        { role: 'user', content: 'status?' },
      ],
    });
  });
});

describe('ApiServer + GatewayApiKeyAuthenticator end-to-end audio routing', () => {
  it('authenticates audio endpoints, exposes CORS header, and returns 401 without credentials', async () => {
    const codec = new AesInvocationTokenCodec({
      active: { kid: 'active', secret: 'audio-test-invocation-secret-key-0123456789' },
    });
    const now = new Date('2026-12-27T09:00:00.000Z');
    const token = codec.encode({
      jti: 'inv-audio-test-0001',
      deployment: 'local',
      audience: ORIGIN,
      issuer: ORIGIN,
      webId: WEB_ID,
      scopes: ['models:read', 'inference:write'],
      issuedAt: now,
      expiresAt: new Date(now.getTime() + 60_000),
    });
    const authenticator = new GatewayApiKeyAuthenticator({
      deployment: 'local',
      invocationTokenCodec: codec,
      invocationTokenAudience: ORIGIN,
      now: () => now,
    });
    const harness = createHarness({
      transportRequest: vi.fn(async () => new Response(new Uint8Array([1, 2, 3, 4]), {
        status: 200,
        headers: { 'content-type': 'audio/wav' },
      })),
    });
    const apiServer = new ApiServer({
      port: 0,
      host: '127.0.0.1',
      authMiddleware: new AuthMiddleware({
        authenticator: new MultiAuthenticator({ authenticators: [authenticator] }),
      }),
    });
    registerAiGatewayRoutes(apiServer, harness.handlerOptions);
    await apiServer.start();
    try {
      const address = apiServer.address();
      if (!address || typeof address === 'string') throw new Error('Expected TCP address');
      const base = `http://127.0.0.1:${address.port}`;

      // CORS preflight exposes X-Xpod-Response-Style
      const preflight = await fetch(`${base}/v1/chat/completions`, { method: 'OPTIONS' });
      expect(preflight.status).toBe(204);
      expect(preflight.headers.get('access-control-allow-headers')).toContain('X-Xpod-Response-Style');

      // Missing credentials -> 401
      const unauth = await fetch(`${base}/v1/audio/speech`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'openai/tts-1', input: 'hi' }),
      });
      expect(unauth.status).toBe(401);

      // Valid invocation token -> 200 binary audio
      const speech = await fetch(`${base}/v1/audio/speech`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ model: 'openai/tts-1', input: 'hi', response_format: 'wav' }),
      });
      expect(speech.status).toBe(200);
      expect(speech.headers.get('content-type')).toBe('audio/wav');
      expect(new Uint8Array(await speech.arrayBuffer())).toEqual(new Uint8Array([1, 2, 3, 4]));
    } finally {
      await apiServer.stop();
    }
  });

  it('forwards real multipart bytes and binary speech through unmocked ProviderHttpTransport (Bun + Node)', async () => {
    const expectedUploadBytes = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x00, 0xfe, 0x7f, 0x11]);
    const expectedSpeechBytes = new Uint8Array([0xff, 0xfb, 0x90, 0x64, 0xde, 0xad, 0xbe, 0xef]);
    let seenTranscriptionContentType = '';
    let seenTranscriptionModel: string | null = null;
    let seenTranscriptionLanguage: string | null = null;
    let seenTranscriptionFileName = '';
    let seenTranscriptionFileType = '';
    let seenTranscriptionFileBytes = new Uint8Array(0);
    let seenSpeechJson: unknown;

    const upstream = createHttpServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
      req.on('end', async () => {
        const rawBody = Buffer.concat(chunks);
        if (req.url === '/v1/audio/transcriptions' && req.method === 'POST') {
          seenTranscriptionContentType = req.headers['content-type'] ?? '';
          try {
            const form = await new Request('http://localhost/v1/audio/transcriptions', {
              method: 'POST',
              headers: { 'content-type': seenTranscriptionContentType },
              body: rawBody,
            }).formData();
            seenTranscriptionModel = form.get('model') as string | null;
            seenTranscriptionLanguage = form.get('language') as string | null;
            const file = form.get('file') as File;
            seenTranscriptionFileName = file.name;
            seenTranscriptionFileType = file.type;
            seenTranscriptionFileBytes = new Uint8Array(await file.arrayBuffer());
            res.statusCode = 200;
            res.setHeader('Content-Type', 'application/json');
            res.end(JSON.stringify({ text: 'loopback transcript ok' }));
          } catch (error) {
            res.statusCode = 400;
            res.setHeader('Content-Type', 'application/json');
            res.end(JSON.stringify({ error: { message: `bad multipart: ${String(error)}`, preview: rawBody.toString('utf8').slice(0, 64) } }));
          }
          return;
        }
        if (req.url === '/v1/audio/speech' && req.method === 'POST') {
          seenSpeechJson = JSON.parse(rawBody.toString('utf8'));
          res.statusCode = 200;
          res.setHeader('Content-Type', 'audio/mpeg');
          res.end(Buffer.from(expectedSpeechBytes));
          return;
        }
        res.statusCode = 404;
        res.end();
      });
    });

    await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
    const upstreamAddr = upstream.address();
    if (!upstreamAddr || typeof upstreamAddr === 'string') throw new Error('Expected TCP address');
    const upstreamOrigin = `http://127.0.0.1:${upstreamAddr.port}`;

    const realTransport = new ProviderHttpTransport({
      allowedPrivateOrigins: [upstreamOrigin],
    });
    const registry = createDefaultProviderRegistry();
    const affinityStore = new InMemorySessionAffinityStore({ secret: 'loopback-audio-secret' });
    const credentialStore: GatewayCredentialStore = {
      listCredentials: async () => [makeCredential({
        provider: 'custom',
        metadata: { baseUrl: `${upstreamOrigin}/v1` },
        models: ['my-stt', 'my-tts'],
      })],
    };
    const router = new ModelRouter({
      registry,
      affinityStore,
      credentials: (input) => credentialStore.listCredentials(input),
    });
    const service = new AiGatewayService({
      deployment: 'local',
      registry,
      router,
      credentials: credentialStore,
      vault: { open: vi.fn(), seal: vi.fn(), rewrap: vi.fn() } as never,
      runtimes: new ProviderRuntimeRegistry({ registry, transport: realTransport }),
      transport: realTransport,
    });
    const codec = new AesInvocationTokenCodec({
      active: { kid: 'active', secret: 'loopback-audio-invocation-secret-0123456789' },
    });
    const now = new Date('2026-12-27T09:00:00.000Z');
    const token = codec.encode({
      jti: 'inv-audio-loopback-0001',
      deployment: 'local',
      audience: ORIGIN,
      issuer: ORIGIN,
      webId: WEB_ID,
      scopes: ['models:read', 'inference:write'],
      issuedAt: now,
      expiresAt: new Date(now.getTime() + 60_000),
    });
    const apiServer = new ApiServer({
      port: 0,
      host: '127.0.0.1',
      authMiddleware: new AuthMiddleware({
        authenticator: new MultiAuthenticator({
          authenticators: [new GatewayApiKeyAuthenticator({
            deployment: 'local',
            invocationTokenCodec: codec,
            invocationTokenAudience: ORIGIN,
            now: () => now,
          })],
        }),
      }),
    });
    registerAiGatewayRoutes(apiServer, { service });
    await apiServer.start();
    try {
      const apiAddr = apiServer.address();
      if (!apiAddr || typeof apiAddr === 'string') throw new Error('Expected TCP address');
      const apiBase = `http://127.0.0.1:${apiAddr.port}`;

      const multipart = await serializeMultipart({
        model: 'custom/my-stt',
        file: { bytes: expectedUploadBytes, filename: 'real.wav', contentType: 'audio/wav' },
        fields: { language: 'en' },
      });
      const sttRes = await fetch(`${apiBase}/v1/audio/transcriptions`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': multipart.contentType,
        },
        body: multipart.body,
      });
      expect(sttRes.status).toBe(200);
      expect(await sttRes.json()).toEqual({ text: 'loopback transcript ok' });
      expect(seenTranscriptionContentType).toMatch(/^multipart\/form-data; boundary=/u);
      expect(seenTranscriptionModel).toBe('my-stt');
      expect(seenTranscriptionLanguage).toBe('en');
      expect(seenTranscriptionFileName).toBe('real.wav');
      expect(seenTranscriptionFileType).toBe('audio/wav');
      expect(seenTranscriptionFileBytes).toEqual(expectedUploadBytes);

      const ttsRes = await fetch(`${apiBase}/v1/audio/speech`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ model: 'custom/my-tts', input: 'hello loopback', response_format: 'mp3' }),
      });
      expect(ttsRes.status).toBe(200);
      expect(ttsRes.headers.get('content-type')).toBe('audio/mpeg');
      expect(new Uint8Array(await ttsRes.arrayBuffer())).toEqual(expectedSpeechBytes);
      expect(seenSpeechJson).toEqual({ model: 'my-tts', input: 'hello loopback', response_format: 'mp3' });
    } finally {
      await apiServer.stop();
      await new Promise<void>((resolve) => upstream.close(() => resolve()));
    }
  });
});
