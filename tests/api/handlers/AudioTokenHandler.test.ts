import type { IncomingMessage } from 'node:http';
import { describe, expect, it, vi } from 'vitest';
import { ApiServer } from '../../../src/api/ApiServer';
import { AuthMiddleware } from '../../../src/api/middleware/AuthMiddleware';
import { MultiAuthenticator } from '../../../src/api/auth/MultiAuthenticator';
import type { Authenticator } from '../../../src/api/auth/Authenticator';
import { AiConnectionsInvocationKeyIssuer } from '../../../src/api/ai-gateway/auth/AiConnectionsInvocationKeyIssuer';
import { GatewayApiKeyAuthenticator } from '../../../src/api/ai-gateway/auth/GatewayApiKeyAuthenticator';
import { AesInvocationTokenCodec } from '../../../src/api/ai-gateway/auth/InvocationTokenCodec';
import { AiGatewayService } from '../../../src/api/ai-gateway/AiGatewayService';
import { DeploymentBuiltinConnection } from '../../../src/api/ai-gateway/builtin/DeploymentBuiltinConnection';
import { registerAiGatewayRoutes } from '../../../src/api/handlers/AiGatewayHandler';
import { registerAiGatewayManagementRoutes } from '../../../src/api/handlers/AiGatewayManagementHandler';
import { createDefaultProviderRegistry } from '../../../src/api/ai-gateway/providers/ProviderRegistry';
import { ProviderRuntimeRegistry } from '../../../src/api/ai-gateway/providers/ProviderRuntimeRegistry';
import { InMemorySessionAffinityStore } from '../../../src/api/ai-gateway/routing/InMemorySessionAffinityStore';
import { ModelRouter } from '../../../src/api/ai-gateway/routing/ModelRouter';

const ORIGIN = 'https://cloud.example';
const WEB_ID = 'https://id.example/alice/profile/card#me';
const POD_URL = 'https://pod.example/alice/';

function createAudioTokenServer(options: {
  builtin?: DeploymentBuiltinConnection;
  withMockDpop?: boolean;
}) {
  const codec = new AesInvocationTokenCodec({
    active: { kid: 'k1', secret: 'a'.repeat(64) },
  });
  const issuer = new AiConnectionsInvocationKeyIssuer({
    codec,
    deployment: 'cloud',
    baseUrl: `${ORIGIN}/v1`,
    audience: ORIGIN,
    issuer: ORIGIN,
  });
  const gatewayAuth = new GatewayApiKeyAuthenticator({
    deployment: 'cloud',
    invocationTokenCodec: codec,
    invocationTokenAudience: ORIGIN,
    invocationTokenIssuer: ORIGIN,
  });
  const dpopAuth: Authenticator = {
    canAuthenticate: (req: IncomingMessage) => req.headers.authorization === 'DPoP valid-alice-dpop',
    authenticate: async () => ({
      success: true,
      context: {
        type: 'solid',
        webId: WEB_ID,
        accountId: WEB_ID,
        authorizedPodUrl: POD_URL,
        accessToken: 'valid-alice-dpop',
      },
    }),
  };
  const authenticator = new MultiAuthenticator({
    authenticators: [
      ...(options.withMockDpop === false ? [] : [dpopAuth]),
      gatewayAuth,
    ],
  });

  const registry = createDefaultProviderRegistry();
  const router = new ModelRouter({
    registry,
    affinityStore: new InMemorySessionAffinityStore({ secret: 'audio-token-test' }),
    credentials: async () => [],
  });
  const service = new AiGatewayService({
    deployment: 'cloud',
    registry,
    router,
    credentials: { listCredentials: async () => [] },
    vault: { open: vi.fn(), seal: vi.fn(), rewrap: vi.fn() } as never,
    runtimes: new ProviderRuntimeRegistry({ registry }),
    builtin: options.builtin,
  });

  const server = new ApiServer({
    host: '127.0.0.1',
    port: 0,
    authMiddleware: new AuthMiddleware({ authenticator }),
  });
  registerAiGatewayManagementRoutes(server, {
    deployment: 'cloud',
    aiConnectionInvocationKeyIssuer: issuer,
    deploymentBuiltin: options.builtin,
  });
  registerAiGatewayRoutes(server, { service });

  const listen = async (): Promise<{ baseUrl: string; close: () => Promise<void> }> => {
    await server.start();
    const address = server.address();
    if (!address || typeof address === 'string') {
      throw new Error('Expected TCP address');
    }
    return {
      baseUrl: `http://127.0.0.1:${address.port}`,
      close: () => server.stop(),
    };
  };

  return { codec, gatewayAuth, issuer, listen };
}

describe('POST /api/ai/audio-token', () => {
  it('mints a narrow inference:write xpod_inv_v1.* token for Solid DPoP callers that works on /v1/audio/*', async () => {
    const audioBytes = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x24, 0x00, 0x00, 0x00, 0x57, 0x41, 0x56, 0x45]);
    const builtin = new DeploymentBuiltinConnection({
      modelMap: {},
      stt: {
        apiBase: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
        apiKey: 'sk-builtin-stt',
        model: 'qwen3-asr-flash',
        dialect: 'dashscope',
      },
      tts: {
        apiBase: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
        apiKey: 'sk-builtin-tts',
        model: 'qwen3-tts-flash',
        dialect: 'dashscope',
      },
    }, {
      fetch: (async (url: string | URL | Request) => {
        if (String(url).endsWith('/chat/completions')) {
          return Response.json({ choices: [{ message: { content: 'minted token works' } }] });
        }
        return Response.json({ output: { audio: { data: Buffer.from(audioBytes).toString('base64') } } });
      }) as typeof fetch,
    });

    const { codec, gatewayAuth, listen } = createAudioTokenServer({ builtin });
    const app = await listen();
    try {
      const mintRes = await fetch(`${app.baseUrl}/api/ai/audio-token`, {
        method: 'POST',
        headers: { authorization: 'DPoP valid-alice-dpop' },
      });
      expect(mintRes.status).toBe(200);
      expect(mintRes.headers.get('cache-control')).toBe('no-store');
      const body = await mintRes.json() as {
        token: string;
        expiresAt: string;
        baseUrl: string;
        defaultSttModel: string | null;
        defaultTtsModel: string | null;
      };
      expect(body.token).toMatch(/^xpod_inv_v1\./u);
      expect(body.baseUrl).toBe(`${ORIGIN}/v1`);
      expect(body.defaultSttModel).toBe('linx-stt');
      expect(body.defaultTtsModel).toBe('linx-tts');

      const claims = codec.decode(body.token);
      expect(claims?.scopes).toEqual(['inference:write']);
      expect(claims?.webId).toBe(WEB_ID);
      const ttlMs = claims!.expiresAt.getTime() - claims!.issuedAt.getTime();
      expect(ttlMs).toBeGreaterThan(0);
      expect(ttlMs).toBeLessThanOrEqual(15 * 60_000);

      // Works on POST /v1/audio/transcriptions
      const form = new FormData();
      form.append('model', 'linx-stt');
      form.append('file', new File([audioBytes], 'voice.wav', { type: 'audio/wav' }));
      const sttRes = await fetch(`${app.baseUrl}/v1/audio/transcriptions`, {
        method: 'POST',
        headers: { authorization: `Bearer ${body.token}` },
        body: form,
      });
      expect(sttRes.status).toBe(200);
      expect(await sttRes.json()).toEqual({ text: 'minted token works' });

      // Works on POST /v1/audio/speech
      const ttsRes = await fetch(`${app.baseUrl}/v1/audio/speech`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${body.token}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ model: 'linx-tts', input: 'hello world' }),
      });
      expect(ttsRes.status).toBe(200);
      expect(ttsRes.headers.get('content-type')).toBe('audio/wav');
      expect(new Uint8Array(await ttsRes.arrayBuffer())).toEqual(audioBytes);

      // Rejected on non-audio routes (cannot self-renew, read models, chat, Pod, SPARQL, or task control).
      for (const [method, path] of [
        ['POST', '/api/ai/audio-token'],
        ['GET', '/v1/models'],
        ['POST', '/v1/chat/completions'],
        ['POST', '/v1/responses'],
        ['POST', '/v1/messages'],
        ['POST', '/v1/decisions'],
        ['GET', '/alice/profile/card'],
        ['POST', '/alice/-/sparql'],
        ['POST', '/alice/.data/task/index.ttl'],
        ['POST', '/v1/audio/transcriptions/'],
      ] as const) {
        const authResult = await gatewayAuth.authenticate({
          method,
          url: path,
          headers: { authorization: `Bearer ${body.token}` },
        } as IncomingMessage);
        expect(authResult.success, `${method} ${path}`).toBe(false);
        expect(authResult.statusCode, `${method} ${path}`).toBe(401);
      }
    } finally {
      await app.close();
    }
  });

  it('returns null default audio models when builtin STT/TTS are not configured', async () => {
    const { listen } = createAudioTokenServer({ builtin: undefined });
    const app = await listen();
    try {
      const res = await fetch(`${app.baseUrl}/api/ai/audio-token`, {
        method: 'POST',
        headers: { authorization: 'DPoP valid-alice-dpop' },
      });
      expect(res.status).toBe(200);
      const body = await res.json() as { defaultSttModel: string | null; defaultTtsModel: string | null };
      expect(body.defaultSttModel).toBeNull();
      expect(body.defaultTtsModel).toBeNull();
    } finally {
      await app.close();
    }
  });

  it('rejects unauthenticated callers with 401 and existing invocation tokens with 403', async () => {
    const { codec, listen } = createAudioTokenServer({});
    const app = await listen();
    try {
      const unauth = await fetch(`${app.baseUrl}/api/ai/audio-token`, { method: 'POST' });
      expect(unauth.status).toBe(401);

      // Full xpod_inv_v1.* token (models:read + inference:write) authenticates via GatewayApiKeyAuthenticator
      // and must be explicitly rejected with 403 by the handler (no self-renewal).
      const now = new Date();
      const fullInvToken = codec.encode({
        deployment: 'cloud',
        audience: ORIGIN,
        issuer: ORIGIN,
        webId: WEB_ID,
        podUrl: POD_URL,
        scopes: ['models:read', 'inference:write'],
        issuedAt: now,
        expiresAt: new Date(now.getTime() + 5 * 60_000),
      });
      const renewRes = await fetch(`${app.baseUrl}/api/ai/audio-token`, {
        method: 'POST',
        headers: { authorization: `Bearer ${fullInvToken}` },
      });
      expect(renewRes.status).toBe(403);

      // Audio-only xpod_inv_v1.* token (inference:write) also cannot self-renew.
      const audioOnlyToken = codec.encode({
        deployment: 'cloud',
        audience: ORIGIN,
        issuer: ORIGIN,
        webId: WEB_ID,
        podUrl: POD_URL,
        scopes: ['inference:write'],
        issuedAt: now,
        expiresAt: new Date(now.getTime() + 5 * 60_000),
      });
      const audioRenewRes = await fetch(`${app.baseUrl}/api/ai/audio-token`, {
        method: 'POST',
        headers: { authorization: `Bearer ${audioOnlyToken}` },
      });
      expect([401, 403]).toContain(audioRenewRes.status);
    } finally {
      await app.close();
    }
  });
});
