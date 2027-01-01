import { describe, expect, it, vi } from 'vitest';
import type { AuthContext } from '../../../src/api/auth/AuthContext';
import { AiGatewayService, type GatewayCredentialStore, type StoredGatewayCredential } from '../../../src/api/ai-gateway/AiGatewayService';
import { DEFAULT_AUDIO_TRANSCRIPTION_LIMIT_BYTES } from '../../../src/api/ai-gateway/audio';
import {
  AudioUpstreamAdapterRegistry,
  createDefaultAudioUpstreamAdapterRegistry,
  DashScopeAudioUpstreamAdapter,
  deriveAudioUpstreamDialect,
  deriveDashScopeOrigin,
  isAllowedDashScopeAudioDownloadHost,
  mapDashScopeVoice,
  MAX_SPEECH_AUDIO_RESPONSE_BYTES,
  OpenAiAudioUpstreamAdapter,
} from '../../../src/api/ai-gateway/audio-adapters';
import {
  DEPLOYMENT_BUILTIN_CONNECTION_ID,
  DEPLOYMENT_BUILTIN_STT_MODEL_ID,
  DEPLOYMENT_BUILTIN_TTS_MODEL_ID,
  DeploymentBuiltinConnection,
  resolveDeploymentBuiltinConfig,
  resolveDeploymentBuiltinSttConfig,
  resolveDeploymentBuiltinTtsConfig,
} from '../../../src/api/ai-gateway/builtin/DeploymentBuiltinConnection';
import { encodePlaintextCredential } from '../../../src/api/ai-gateway/credentials/PlaintextCredentialPayload';
import { createDefaultProviderRegistry } from '../../../src/api/ai-gateway/providers/ProviderRegistry';
import { ProviderRuntimeRegistry } from '../../../src/api/ai-gateway/providers/ProviderRuntimeRegistry';
import { InMemorySessionAffinityStore } from '../../../src/api/ai-gateway/routing/InMemorySessionAffinityStore';
import { ModelRouter } from '../../../src/api/ai-gateway/routing/ModelRouter';
import { createAssistantJudgeModels, createDecisionJudgeModels } from '../../../src/api/runs/AssistantJudgeModels';
import type { ProviderHttpTransport } from '../../../src/api/service/provider-http-transport';

const WEB_ID = 'https://id.example/alice/profile/card#me';
const DPOP_AUTH: AuthContext = {
  type: 'solid',
  webId: WEB_ID,
  accountId: WEB_ID,
  accessToken: 'dpop-token',
};
const SYNTHETIC_KEY = 'sk-synthetic-audio-adapter-secret-xyz';

function wavBytes(): Uint8Array {
  // Minimal RIFF....WAVE header
  return new Uint8Array([
    0x52, 0x49, 0x46, 0x46, 0x24, 0x00, 0x00, 0x00,
    0x57, 0x41, 0x56, 0x45, 0x66, 0x6d, 0x74, 0x20,
  ]);
}

function mp3Bytes(): Uint8Array {
  // Minimal ID3 header
  return new Uint8Array([0x49, 0x44, 0x33, 0x03, 0x00, 0x00, 0x00, 0x00]);
}

function makeServiceHarness(options: {
  deployment?: 'local' | 'cloud';
  builtin?: DeploymentBuiltinConnection;
  credentials?: StoredGatewayCredential[];
  transportRequest?: (input: unknown) => Promise<Response>;
}) {
  const deployment = options.deployment ?? 'cloud';
  const registry = createDefaultProviderRegistry();
  const credentials = options.credentials ?? [];
  const credentialStore: GatewayCredentialStore = {
    listCredentials: vi.fn(async () => credentials),
    recordSuccess: vi.fn(async () => undefined),
    recordFailure: vi.fn(async () => undefined),
  };
  const router = new ModelRouter({
    registry,
    affinityStore: new InMemorySessionAffinityStore({ secret: 'audio-adapter-test-secret' }),
    credentials: (input) => credentialStore.listCredentials(input),
  });
  const transportRequest = vi.fn(options.transportRequest ?? (async () => new Response('{}', { status: 500 })));
  const transport = { request: transportRequest } as unknown as ProviderHttpTransport;
  const service = new AiGatewayService({
    deployment,
    registry,
    router,
    credentials: credentialStore,
    vault: { open: vi.fn(), seal: vi.fn(), rewrap: vi.fn() } as never,
    runtimes: new ProviderRuntimeRegistry({ registry, transport }),
    transport,
    builtin: options.builtin,
  });
  return { service, transportRequest, credentialStore, router };
}

describe('AudioUpstreamAdapterRegistry & dialect derivation', () => {
  it('auto-selects dashscope for official Alibaba Bailian hosts and falls back to openai', () => {
    const registry = createDefaultAudioUpstreamAdapterRegistry();
    expect(deriveAudioUpstreamDialect('https://dashscope.aliyuncs.com/compatible-mode/v1')).toBe('dashscope');
    expect(deriveAudioUpstreamDialect('https://dashscope-intl.aliyuncs.com/compatible-mode/v1')).toBe('dashscope');
    expect(deriveAudioUpstreamDialect('https://ws123.cn-beijing.maas.aliyuncs.com/compatible-mode/v1')).toBe('dashscope');
    expect(deriveAudioUpstreamDialect('https://api.openai.com/v1')).toBe('openai');
    expect(deriveAudioUpstreamDialect('https://dashscope.evil.example/compatible-mode/v1')).toBe('openai');

    expect(registry.resolve('https://dashscope.aliyuncs.com/compatible-mode/v1').dialect).toBe('dashscope');
    expect(registry.resolve('https://ws123.cn-beijing.maas.aliyuncs.com/compatible-mode/v1').dialect).toBe('dashscope');
    expect(registry.resolve('https://api.groq.com/openai/v1').dialect).toBe('openai');
    expect(registry.resolve('https://proxy.example/v1', 'dashscope').dialect).toBe('dashscope');
    expect(() => registry.resolve('https://api.openai.com/v1', 'unknown' as never)).toThrow(/Unsupported audio upstream dialect/u);
  });

  it('supports registering custom adapters without touching callers', () => {
    const registry = new AudioUpstreamAdapterRegistry();
    const custom = new OpenAiAudioUpstreamAdapter();
    registry.register(custom);
    expect(registry.get('openai')).toBe(custom);
    expect(registry.resolve('https://api.example/v1')).toBe(custom);
  });
});

describe('OpenAiAudioUpstreamAdapter', () => {
  it('sends standard multipart STT requests and redacts upstream error secrets', async () => {
    const adapter = new OpenAiAudioUpstreamAdapter();
    const http = vi.fn(async (req) => {
      expect(req.url).toBe('https://api.openai.com/v1/audio/transcriptions');
      expect(req.method).toBe('POST');
      expect(req.headers.authorization).toBe(`Bearer ${SYNTHETIC_KEY}`);
      expect(req.headers['content-type']).toMatch(/^multipart\/form-data; boundary=/u);
      expect(req.redirect).toBe('manual');
      const bodyText = new TextDecoder().decode(req.body as Uint8Array);
      expect(bodyText).toContain('name="model"\r\n\r\nwhisper-large-v3-turbo');
      expect(bodyText).toContain('name="language"\r\n\r\nen');
      expect(bodyText).toContain('filename="clip.wav"');
      return Response.json({ text: 'hello from openai' });
    });

    const result = await adapter.transcribe({
      apiBase: 'https://api.openai.com/v1',
      apiKey: SYNTHETIC_KEY,
      model: 'whisper-large-v3-turbo',
      providerId: 'openai',
      file: new File([wavBytes()], 'clip.wav', { type: 'audio/wav' }),
      fields: [['language', 'en']],
    }, http);

    expect(result.status).toBe(200);
    expect(result.contentType).toBe('application/json');
    expect(JSON.parse(new TextDecoder().decode(result.body))).toEqual({ text: 'hello from openai' });

    const failingHttp = vi.fn(async () => new Response(JSON.stringify({
      error: { message: `Invalid key ${SYNTHETIC_KEY}` },
    }), { status: 401 }));
    await expect(adapter.transcribe({
      apiBase: 'https://api.openai.com/v1',
      apiKey: SYNTHETIC_KEY,
      model: 'whisper-1',
      providerId: 'openai',
      file: new File([wavBytes()], 'clip.wav', { type: 'audio/wav' }),
      fields: [],
    }, failingHttp)).rejects.toMatchObject({
      code: 'provider_error',
      status: 401,
    });
    try {
      await adapter.transcribe({
        apiBase: 'https://api.openai.com/v1',
        apiKey: SYNTHETIC_KEY,
        model: 'whisper-1',
        providerId: 'openai',
        file: new File([wavBytes()], 'clip.wav', { type: 'audio/wav' }),
        fields: [],
      }, failingHttp);
    } catch (error) {
      expect(String(error)).not.toContain(SYNTHETIC_KEY);
    }
  });

  it('sends standard JSON TTS requests and returns binary audio stream metadata', async () => {
    const adapter = new OpenAiAudioUpstreamAdapter();
    const audio = mp3Bytes();
    const http = vi.fn(async (req) => {
      expect(req.url).toBe('https://api.openai.com/v1/audio/speech');
      expect(req.method).toBe('POST');
      expect(req.headers['content-type']).toBe('application/json');
      expect(JSON.parse(String(req.body))).toEqual({
        model: 'gpt-4o-mini-tts',
        input: 'hi there',
        voice: 'alloy',
        response_format: 'mp3',
      });
      return new Response(audio, { status: 200, headers: { 'content-type': 'audio/mpeg' } });
    });

    const result = await adapter.synthesize({
      apiBase: 'https://api.openai.com/v1',
      apiKey: SYNTHETIC_KEY,
      model: 'gpt-4o-mini-tts',
      providerId: 'openai',
      request: { model: 'linx-tts', input: 'hi there', voice: 'alloy', response_format: 'mp3' },
    }, http);

    expect(result.status).toBe(200);
    expect(result.contentType).toBe('audio/mpeg');
    expect(new Uint8Array(await result.response.arrayBuffer())).toEqual(audio);
  });
});

describe('DashScopeAudioUpstreamAdapter helpers', () => {
  it('derives DashScope origins cleanly and rejects insecure or credentialed URLs', () => {
    expect(deriveDashScopeOrigin('https://dashscope.aliyuncs.com/compatible-mode/v1')).toBe('https://dashscope.aliyuncs.com');
    expect(deriveDashScopeOrigin('https://ws-abc.cn-beijing.maas.aliyuncs.com/compatible-mode/v1')).toBe('https://ws-abc.cn-beijing.maas.aliyuncs.com');
    expect(deriveDashScopeOrigin('https://dashscope-intl.aliyuncs.com/compatible-mode/v1')).toBe('https://dashscope-intl.aliyuncs.com');
    expect(() => deriveDashScopeOrigin('http://dashscope.aliyuncs.com/compatible-mode/v1')).toThrow(/HTTPS/u);
    expect(() => deriveDashScopeOrigin('https://user:pass@dashscope.aliyuncs.com/compatible-mode/v1')).toThrow(/Invalid/u);
    expect(deriveDashScopeOrigin('http://127.0.0.1:8080/compatible-mode/v1', true)).toBe('http://127.0.0.1:8080');
    expect(() => deriveDashScopeOrigin('http://127.0.0.1:8080/compatible-mode/v1', false)).toThrow(/HTTPS/u);
  });

  it('maps OpenAI preset voices to Cherry and preserves native DashScope voices', () => {
    for (const preset of [undefined, '', 'alloy', 'Echo', 'fable', 'onyx', 'nova', 'shimmer']) {
      expect(mapDashScopeVoice(preset)).toBe('Cherry');
    }
    expect(mapDashScopeVoice('Ethan')).toBe('Ethan');
    expect(mapDashScopeVoice('Serena')).toBe('Serena');
  });

  it('strictly allowlists only *.aliyuncs.com OSS download hosts', () => {
    expect(isAllowedDashScopeAudioDownloadHost('dashscope-result-bj.oss-cn-beijing.aliyuncs.com')).toBe(true);
    expect(isAllowedDashScopeAudioDownloadHost('foo.aliyuncs.com.')).toBe(true);
    expect(isAllowedDashScopeAudioDownloadHost('aliyuncs.com')).toBe(false);
    expect(isAllowedDashScopeAudioDownloadHost('aliyuncs.com.evil.example')).toBe(false);
    expect(isAllowedDashScopeAudioDownloadHost('127.0.0.1')).toBe(false);
    expect(isAllowedDashScopeAudioDownloadHost('::1')).toBe(false);
    expect(isAllowedDashScopeAudioDownloadHost('evil.example')).toBe(false);
  });
});

describe('DashScopeAudioUpstreamAdapter STT (qwen3-asr-flash)', () => {
  it('translates multipart audio into official chat/completions input_audio data URI payload', async () => {
    const adapter = new DashScopeAudioUpstreamAdapter();
    const audio = wavBytes();
    const expectedB64 = Buffer.from(audio).toString('base64');

    const http = vi.fn(async (req) => {
      expect(req.url).toBe('https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions');
      expect(req.method).toBe('POST');
      expect(req.headers.authorization).toBe(`Bearer ${SYNTHETIC_KEY}`);
      expect(req.redirect).toBe('manual');
      expect(JSON.parse(String(req.body))).toEqual({
        model: 'qwen3-asr-flash',
        messages: [
          {
            role: 'user',
            content: [
              {
                type: 'input_audio',
                input_audio: { data: `data:audio/webm;base64,${expectedB64}` },
              },
            ],
          },
        ],
        stream: false,
        asr_options: { enable_itn: true, language: 'zh' },
      });
      return Response.json({
        choices: [{ message: { role: 'assistant', content: '你好世界' } }],
      });
    });

    const result = await adapter.transcribe({
      apiBase: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
      apiKey: SYNTHETIC_KEY,
      model: 'qwen3-asr-flash',
      providerId: 'bailian',
      file: new File([audio], 'voice.webm', { type: 'audio/webm;codecs=opus' }),
      fields: [['language', 'zh']],
    }, http);

    expect(result.status).toBe(200);
    expect(result.contentType).toBe('application/json');
    expect(JSON.parse(new TextDecoder().decode(result.body))).toEqual({ text: '你好世界' });
  });

  it('supports content arrays, response_format=text, empty transcripts, and /api/v1 base rewriting', async () => {
    const adapter = new DashScopeAudioUpstreamAdapter();
    const http = vi.fn(async (req) => {
      expect(req.url).toBe('https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions');
      return Response.json({
        choices: [{ message: { content: [{ type: 'text', text: 'hello ' }, { type: 'text', text: 'bailian' }] } }],
      });
    });
    const textResult = await adapter.transcribe({
      apiBase: 'https://dashscope.aliyuncs.com/api/v1',
      apiKey: SYNTHETIC_KEY,
      model: 'qwen3-asr-flash',
      providerId: 'bailian',
      file: new File([wavBytes()], 'note.mp3', { type: 'application/octet-stream' }),
      fields: [['response_format', 'text']],
    }, http);
    expect(textResult.contentType).toBe('text/plain; charset=utf-8');
    expect(new TextDecoder().decode(textResult.body)).toBe('hello bailian');
    expect(JSON.parse(String(http.mock.calls[0]![0].body)).messages[0].content[0].input_audio.data)
      .toMatch(/^data:audio\/mpeg;base64,/u);

    const emptyHttp = vi.fn(async () => Response.json({ choices: [{ message: { content: '' } }] }));
    const emptyResult = await adapter.transcribe({
      apiBase: 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1',
      apiKey: SYNTHETIC_KEY,
      model: 'qwen3-asr-flash',
      providerId: 'bailian',
      file: new File([wavBytes()], 'silence.wav', { type: 'audio/wav' }),
      fields: [],
    }, emptyHttp);
    expect(JSON.parse(new TextDecoder().decode(emptyResult.body))).toEqual({ text: '' });
  });

  it('normalizes non-canonical audio MIME aliases (e.g. Bun audio/x-wav) for DashScope STT', async () => {
    const adapter = new DashScopeAudioUpstreamAdapter();
    const audio = wavBytes();
    const expectedB64 = Buffer.from(audio).toString('base64');
    const cases: Array<[string, string, string]> = [
      ['audio/x-wav', 'clip.wav', 'audio/wav'],
      ['audio/wave', 'clip.wav', 'audio/wav'],
      ['audio/vnd.wave', 'clip.wav', 'audio/wav'],
      ['audio/mp3', 'clip.mp3', 'audio/mpeg'],
      ['audio/x-mpeg', 'clip.mp3', 'audio/mpeg'],
      ['audio/x-m4a', 'clip.m4a', 'audio/mp4'],
    ];
    for (const [rawType, filename, canonicalType] of cases) {
      const http = vi.fn(async (req) => {
        expect(JSON.parse(String(req.body)).messages[0].content[0].input_audio.data)
          .toBe(`data:${canonicalType};base64,${expectedB64}`);
        return Response.json({ choices: [{ message: { content: 'ok' } }] });
      });
      const result = await adapter.transcribe({
        apiBase: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
        apiKey: SYNTHETIC_KEY,
        model: 'qwen3-asr-flash',
        providerId: 'bailian',
        file: new File([audio], filename, { type: rawType }),
        fields: [],
      }, http);
      expect(result.status).toBe(200);
      expect(http).toHaveBeenCalledTimes(1);
    }
  });

  it('rejects oversized uploads with 413 and redacts API keys on error responses', async () => {
    const adapter = new DashScopeAudioUpstreamAdapter();
    const oversized = {
      size: DEFAULT_AUDIO_TRANSCRIPTION_LIMIT_BYTES + 1,
      type: 'audio/wav',
      name: 'big.wav',
      arrayBuffer: async () => new ArrayBuffer(0),
    } as unknown as File;
    const http = vi.fn();
    await expect(adapter.transcribe({
      apiBase: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
      apiKey: SYNTHETIC_KEY,
      model: 'qwen3-asr-flash',
      providerId: 'bailian',
      file: oversized,
      fields: [],
    }, http)).rejects.toMatchObject({ status: 413 });
    expect(http).not.toHaveBeenCalled();

    const errorHttp = vi.fn(async () => new Response(JSON.stringify({
      error: { message: `Unauthorized Bearer ${SYNTHETIC_KEY}` },
    }), { status: 401 }));
    await expect(adapter.transcribe({
      apiBase: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
      apiKey: SYNTHETIC_KEY,
      model: 'qwen3-asr-flash',
      providerId: 'bailian',
      file: new File([wavBytes()], 'clip.wav', { type: 'audio/wav' }),
      fields: [],
    }, errorHttp)).rejects.toSatisfy((error: unknown) => error instanceof Error && !error.message.includes(SYNTHETIC_KEY));

    const badJsonHttp = vi.fn(async () => Response.json({ choices: [] }));
    await expect(adapter.transcribe({
      apiBase: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
      apiKey: SYNTHETIC_KEY,
      model: 'qwen3-asr-flash',
      providerId: 'bailian',
      file: new File([wavBytes()], 'clip.wav', { type: 'audio/wav' }),
      fields: [],
    }, badJsonHttp)).rejects.toMatchObject({ code: 'provider_error', status: 502 });
  });
});

describe('DashScopeAudioUpstreamAdapter TTS (qwen3-tts-flash)', () => {
  it('calls multimodal-generation/generation and downloads output.audio.url WITHOUT Authorization header', async () => {
    const adapter = new DashScopeAudioUpstreamAdapter();
    const audio = wavBytes();
    const ossUrl = 'https://dashscope-result-bj.oss-cn-beijing.aliyuncs.com/1d/test.wav?OSSAccessKeyId=redacted';

    const http = vi.fn(async (req) => {
      if (req.method === 'POST') {
        expect(req.url).toBe('https://ws-123.cn-beijing.maas.aliyuncs.com/api/v1/services/aigc/multimodal-generation/generation');
        expect(req.headers.authorization).toBe(`Bearer ${SYNTHETIC_KEY}`);
        expect(JSON.parse(String(req.body))).toEqual({
          model: 'qwen3-tts-flash',
          input: { text: '你好', voice: 'Cherry' },
          parameters: { language_type: 'Auto' },
        });
        return Response.json({
          output: { audio: { url: ossUrl } },
        });
      }
      expect(req.method).toBe('GET');
      expect(req.url).toBe(ossUrl);
      expect(req.redirect).toBe('manual');
      expect(req.allowPrivateNetwork).toBe(false);
      // Verify DashScope API key is NEVER forwarded to OSS download URL!
      const headerKeys = Object.keys(req.headers).map((k) => k.toLowerCase());
      expect(headerKeys).not.toContain('authorization');
      expect(JSON.stringify(req.headers)).not.toContain(SYNTHETIC_KEY);
      return new Response(audio, { status: 200, headers: { 'content-type': 'application/octet-stream' } });
    });

    const result = await adapter.synthesize({
      apiBase: 'https://ws-123.cn-beijing.maas.aliyuncs.com/compatible-mode/v1',
      apiKey: SYNTHETIC_KEY,
      model: 'qwen3-tts-flash',
      providerId: 'bailian',
      request: { model: 'linx-tts', input: '你好', voice: 'alloy' },
      invocationMetadata: { sessionId: 'sess-123' },
    }, http);

    expect(http).toHaveBeenCalledTimes(2);
    expect(result.status).toBe(200);
    expect(result.contentType).toBe('audio/wav');
    expect(new Uint8Array(await result.response.arrayBuffer())).toEqual(audio);
  });

  it('supports inline base64 output.audio.data and preserves native voices', async () => {
    const adapter = new DashScopeAudioUpstreamAdapter();
    const audio = mp3Bytes();
    const http = vi.fn(async (req) => {
      expect(JSON.parse(String(req.body)).input.voice).toBe('Ethan');
      return Response.json({
        output: { audio: { data: Buffer.from(audio).toString('base64') } },
      });
    });

    const result = await adapter.synthesize({
      apiBase: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
      apiKey: SYNTHETIC_KEY,
      model: 'qwen3-tts-flash',
      providerId: 'bailian',
      request: { model: 'linx-tts', input: 'test', voice: 'Ethan' },
    }, http);

    expect(result.status).toBe(200);
    expect(result.contentType).toBe('audio/mpeg');
    expect(new Uint8Array(await result.response.arrayBuffer())).toEqual(audio);
  });

  it('rejects SSRF download hosts, HTTP URLs, and malicious redirects', async () => {
    const adapter = new DashScopeAudioUpstreamAdapter();
    const blockedUrls = [
      'http://dashscope-result-bj.oss-cn-beijing.aliyuncs.com/a.wav',
      'https://127.0.0.1/a.wav',
      'https://169.254.169.254/latest/meta-data',
      'https://evil.example/a.wav',
      'https://aliyuncs.com.evil.example/a.wav',
    ];
    for (const badUrl of blockedUrls) {
      const http = vi.fn(async (req) => {
        if (req.method === 'POST') {
          return Response.json({ output: { audio: { url: badUrl } } });
        }
        throw new Error(`Should never fetch blocked URL: ${badUrl}`);
      });
      await expect(adapter.synthesize({
        apiBase: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
        apiKey: SYNTHETIC_KEY,
        model: 'qwen3-tts-flash',
        providerId: 'bailian',
        request: { model: 'linx-tts', input: 'hello' },
      }, http), badUrl).rejects.toMatchObject({ code: 'provider_error', status: 502 });
      expect(http).toHaveBeenCalledTimes(1);
    }

    // Redirect from allowlisted OSS to disallowed host must be rejected.
    const redirectHttp = vi.fn(async (req) => {
      if (req.method === 'POST') {
        return Response.json({
          output: { audio: { url: 'https://dashscope-result-bj.oss-cn-beijing.aliyuncs.com/start.wav' } },
        });
      }
      return new Response(null, {
        status: 302,
        headers: { location: 'https://evil.example/steal' },
      });
    });
    await expect(adapter.synthesize({
      apiBase: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
      apiKey: SYNTHETIC_KEY,
      model: 'qwen3-tts-flash',
      providerId: 'bailian',
      request: { model: 'linx-tts', input: 'hello' },
    }, redirectHttp)).rejects.toMatchObject({ code: 'provider_error', status: 502 });
    expect(redirectHttp).toHaveBeenCalledTimes(2);
  });

  it('rejects oversized downloaded audio payloads', async () => {
    const adapter = new DashScopeAudioUpstreamAdapter();
    const oversized = new Uint8Array(MAX_SPEECH_AUDIO_RESPONSE_BYTES + 1024);
    const http = vi.fn(async (req) => {
      if (req.method === 'POST') {
        return Response.json({
          output: { audio: { url: 'https://dashscope-result-bj.oss-cn-beijing.aliyuncs.com/big.wav' } },
        });
      }
      return new Response(oversized, { status: 200, headers: { 'content-type': 'audio/wav' } });
    });
    await expect(adapter.synthesize({
      apiBase: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
      apiKey: SYNTHETIC_KEY,
      model: 'qwen3-tts-flash',
      providerId: 'bailian',
      request: { model: 'linx-tts', input: 'big' },
    }, http)).rejects.toMatchObject({ code: 'provider_error', status: 502 });
  });
});

describe('DeploymentBuiltinConnection linx-stt & linx-tts', () => {
  it('resolves cloud-only STT/TTS configs with key fallbacks, dialect defaults, and audio-only deployments', () => {
    expect(resolveDeploymentBuiltinSttConfig('local', {
      DEFAULT_STT_API_BASE: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
      DEFAULT_STT_API_KEY: 'sk-stt',
    } as NodeJS.ProcessEnv)).toBeUndefined();
    expect(resolveDeploymentBuiltinTtsConfig('local', {
      DEFAULT_TTS_API_BASE: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
      DEFAULT_TTS_API_KEY: 'sk-tts',
    } as NodeJS.ProcessEnv)).toBeUndefined();

    // Audio-only deployment with fallback to DEFAULT_DECISION_API_KEY and auto-derived DashScope defaults.
    const audioOnly = resolveDeploymentBuiltinConfig('cloud', {
      DEFAULT_DECISION_API_KEY: 'sk-shared',
      DEFAULT_STT_API_BASE: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
      DEFAULT_TTS_API_BASE: 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1',
    } as NodeJS.ProcessEnv);
    expect(audioOnly).toEqual({
      modelMap: {},
      stt: {
        apiBase: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
        apiKey: 'sk-shared',
        model: 'qwen3-asr-flash',
        dialect: 'dashscope',
      },
      tts: {
        apiBase: 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1',
        apiKey: 'sk-shared',
        model: 'qwen3-tts-flash',
        dialect: 'dashscope',
      },
    });

    // OpenAI dialect defaults and TTS fallback to DEFAULT_STT_API_KEY.
    const openaiAudio = resolveDeploymentBuiltinConfig('cloud', {
      DEFAULT_STT_API_BASE: 'https://api.groq.com/openai/v1',
      DEFAULT_STT_API_KEY: 'sk-groq',
      DEFAULT_TTS_API_BASE: 'https://api.openai.com/v1',
    } as NodeJS.ProcessEnv);
    expect(openaiAudio?.stt?.model).toBe('whisper-large-v3-turbo');
    expect(openaiAudio?.stt?.dialect).toBe('openai');
    expect(openaiAudio?.tts?.model).toBe('gpt-4o-mini-tts');
    expect(openaiAudio?.tts?.apiKey).toBe('sk-groq');

    // Explicit DEFAULT_API_MODEL_MAP entries reuse DEFAULT_API_BASE / DEFAULT_API_KEY.
    const mapped = resolveDeploymentBuiltinConfig('cloud', {
      DEFAULT_API_BASE: 'https://ai.example/v1',
      DEFAULT_API_KEY: 'sk-main',
      DEFAULT_API_MODEL_MAP: JSON.stringify({
        'linx-stt': 'custom-whisper',
        'linx-tts': 'custom-tts',
      }),
    } as NodeJS.ProcessEnv);
    expect(mapped?.stt).toEqual({
      apiBase: 'https://ai.example/v1',
      apiKey: 'sk-main',
      model: 'custom-whisper',
      dialect: 'openai',
    });
    expect(mapped?.tts).toEqual({
      apiBase: 'https://ai.example/v1',
      apiKey: 'sk-main',
      model: 'custom-tts',
      dialect: 'openai',
    });
  });

  it('projects linx-stt/linx-tts in /v1/models, routes through builtin adapters, and isolates from chat/decision lists', async () => {
    const audio = wavBytes();
    const fetchImpl = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const target = String(url);
      if (target === 'https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions') {
        return Response.json({ choices: [{ message: { content: 'builtin transcript' } }] });
      }
      if (target === 'https://dashscope.aliyuncs.com/api/v1/services/aigc/multimodal-generation/generation') {
        return Response.json({ output: { audio: { data: Buffer.from(audio).toString('base64') } } });
      }
      throw new Error(`Unexpected fetch: ${target} ${init?.method}`);
    });
    const conn = new DeploymentBuiltinConnection({
      modelMap: {},
      stt: {
        apiBase: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
        apiKey: SYNTHETIC_KEY,
        model: 'qwen3-asr-flash',
        dialect: 'dashscope',
      },
      tts: {
        apiBase: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
        apiKey: SYNTHETIC_KEY,
        model: 'qwen3-tts-flash',
        dialect: 'dashscope',
      },
    }, { fetch: fetchImpl as never });

    // Never mixed into chat ids or owns()
    expect(conn.modelIds).toEqual([]);
    expect(conn.owns(DEPLOYMENT_BUILTIN_STT_MODEL_ID)).toBe(false);
    expect(conn.owns(DEPLOYMENT_BUILTIN_TTS_MODEL_ID)).toBe(false);
    expect(conn.ownsStt(DEPLOYMENT_BUILTIN_STT_MODEL_ID)).toBe(true);
    expect(conn.ownsStt(`${DEPLOYMENT_BUILTIN_CONNECTION_ID}/${DEPLOYMENT_BUILTIN_STT_MODEL_ID}`)).toBe(true);
    expect(conn.ownsTts(DEPLOYMENT_BUILTIN_TTS_MODEL_ID)).toBe(true);

    const { service, router } = makeServiceHarness({ builtin: conn });
    const listModels = await service.listModels(DPOP_AUTH);
    expect(listModels).toEqual([
      {
        id: 'linx-stt',
        object: 'model',
        owned_by: 'xpod-builtin',
        display_name: 'linx-stt',
        protocols: ['audioTranscriptions'],
        capabilities: { audioTranscriptions: true },
        custom_capabilities: ['speech_recognition'],
      },
      {
        id: 'linx-tts',
        object: 'model',
        owned_by: 'xpod-builtin',
        display_name: 'linx-tts',
        protocols: ['audioSpeech'],
        capabilities: { audioSpeech: true },
        custom_capabilities: ['speech_synthesis'],
      },
    ]);

    // cost-free allows builtin audio, local-only blocks it.
    const routeSpy = vi.spyOn(router, 'route');
    const stt = await service.transcribeAudio({
      auth: DPOP_AUTH,
      model: 'linx-stt',
      file: new File([audio], 'clip.wav', { type: 'audio/wav' }),
      fields: [],
      routing: { policy: 'cost-free', privacy: 'default' },
    });
    expect(stt.model).toBe('linx-stt');
    expect(JSON.parse(new TextDecoder().decode(stt.body))).toEqual({ text: 'builtin transcript' });

    const tts = await service.synthesizeSpeech({
      auth: DPOP_AUTH,
      request: { model: 'linx-tts', input: 'hello' },
      routing: { policy: 'cost-free', privacy: 'default' },
    });
    expect(tts.model).toBe('linx-tts');
    expect(tts.contentType).toBe('audio/wav');
    expect(new Uint8Array(await tts.response.arrayBuffer())).toEqual(audio);
    expect(routeSpy).not.toHaveBeenCalled();

    await expect(service.transcribeAudio({
      auth: DPOP_AUTH,
      model: 'linx-stt',
      file: new File([audio], 'clip.wav', { type: 'audio/wav' }),
      fields: [],
      routing: { policy: 'cost-free', privacy: 'local-only' },
    })).rejects.toMatchObject({ status: 503 });

    await expect(service.synthesizeSpeech({
      auth: DPOP_AUTH,
      request: { model: 'gpt-4o-mini-tts', input: 'blocked BYOK' },
      routing: { policy: 'cost-free', privacy: 'default' },
    })).rejects.toMatchObject({ status: 503 });

    // Isolation: AssistantJudgeModels and DecisionJudgeModels must never select linx-stt/linx-tts.
    const login = { podIri: 'https://pod.example/alice/', readCredential: () => ({ clientId: 'id', clientSecret: 'secret' }) };
    const listedPayload = {
      data: [
        { id: 'gpt-chat', owned_by: 'openai', protocols: ['chatCompletions'] },
        ...listModels,
      ],
    };
    const assistant = createAssistantJudgeModels({
      login,
      assistantModel: async () => undefined,
      fetch: (async () => Response.json(listedPayload)) as typeof fetch,
    });
    expect(await assistant.list(new AbortController().signal)).toEqual(['gpt-chat']);

    // Even if protocols were missing, xpod-builtin/linx-stt and linx-tts remain excluded.
    const assistantNoProtocols = createAssistantJudgeModels({
      login,
      assistantModel: async () => undefined,
      fetch: (async () => Response.json({
        data: [
          { id: 'linx-stt', owned_by: 'xpod-builtin' },
          { id: 'linx-tts', owned_by: 'xpod-builtin' },
          { id: 'gpt-chat', owned_by: 'openai' },
        ],
      })) as typeof fetch,
    });
    expect(await assistantNoProtocols.list(new AbortController().signal)).toEqual(['gpt-chat']);

    const decision = createDecisionJudgeModels({
      login,
      assistantModel: async () => 'gpt-chat',
      fetch: (async () => Response.json(listedPayload)) as typeof fetch,
    });
    expect(await decision.list(new AbortController().signal)).toEqual([{ model: 'gpt-chat', kind: 'chat' }]);
  });

  it('routes BYOK Bailian credentials through the DashScope adapter in cloud mode', async () => {
    const audio = wavBytes();
    const bailianCred: StoredGatewayCredential = {
      id: 'bailian-1',
      credentialIri: 'https://pod.example/settings/credentials.ttl#bailian-1',
      provider: 'bailian',
      authMode: 'apiKey',
      enabled: true,
      storageMode: 'plaintext-v1',
      secretPayload: encodePlaintextCredential({ type: 'apiKey', apiKey: SYNTHETIC_KEY }),
      models: ['qwen3-asr-flash', 'qwen3-tts-flash'],
    };
    const { service, transportRequest } = makeServiceHarness({
      deployment: 'cloud',
      credentials: [bailianCred],
      transportRequest: async (input) => {
        const req = input as { url: string; method: string };
        if (req.url === 'https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions') {
          return Response.json({ choices: [{ message: { content: 'byok asr text' } }] });
        }
        if (req.url === 'https://dashscope.aliyuncs.com/api/v1/services/aigc/multimodal-generation/generation') {
          return Response.json({
            output: { audio: { data: Buffer.from(audio).toString('base64') } },
          });
        }
        throw new Error(`Unexpected transport url: ${req.url}`);
      },
    });

    const stt = await service.transcribeAudio({
      auth: DPOP_AUTH,
      model: 'qwen3-asr-flash',
      file: new File([audio], 'hello.wav', { type: 'audio/wav' }),
      fields: [],
    });
    expect(JSON.parse(new TextDecoder().decode(stt.body))).toEqual({ text: 'byok asr text' });

    const tts = await service.synthesizeSpeech({
      auth: DPOP_AUTH,
      request: { model: 'qwen3-tts-flash', input: 'hello', voice: 'nova' },
    });
    expect(tts.contentType).toBe('audio/wav');
    expect(new Uint8Array(await tts.response.arrayBuffer())).toEqual(audio);
    expect(transportRequest).toHaveBeenCalledTimes(2);
  });

  it('disambiguates linx-stt/linx-tts collisions between xpod-builtin and BYOK providers', async () => {
    const conn = new DeploymentBuiltinConnection({
      modelMap: {},
      stt: {
        apiBase: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
        apiKey: SYNTHETIC_KEY,
        model: 'qwen3-asr-flash',
        dialect: 'dashscope',
      },
      tts: {
        apiBase: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
        apiKey: SYNTHETIC_KEY,
        model: 'qwen3-tts-flash',
        dialect: 'dashscope',
      },
    });
    const { service, router } = makeServiceHarness({ builtin: conn });
    vi.spyOn(router, 'listVisibleModels').mockResolvedValue([
      { id: 'linx-stt', object: 'model', owned_by: 'openai' },
      { id: 'linx-tts', object: 'model', owned_by: 'openai' },
    ]);

    const models = await service.listModels(DPOP_AUTH);
    expect(models.map((m) => `${m.id}:${m.owned_by}`)).toEqual([
      'linx-stt:xpod-builtin',
      'linx-tts:xpod-builtin',
      'linx-stt:openai',
      'linx-tts:openai',
    ]);
    expect(models.map((m) => m.xpod_route_id)).toEqual([
      'xpod-builtin/linx-stt',
      'xpod-builtin/linx-tts',
      'openai/linx-stt',
      'openai/linx-tts',
    ]);
  });
});
