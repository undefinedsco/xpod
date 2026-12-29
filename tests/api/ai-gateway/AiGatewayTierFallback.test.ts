import { describe, expect, it, vi } from 'vitest';
import {
  AiGatewayService,
  type GatewayCredentialStore,
  type StoredGatewayCredential,
  type Tier1ModelExecutor,
  type TierModelDirectory,
} from '../../../src/api/ai-gateway/AiGatewayService';
import { encodePlaintextCredential } from '../../../src/api/ai-gateway/credentials/PlaintextCredentialPayload';
import { GatewayProtocolError } from '../../../src/api/ai-gateway/errors';
import { createDefaultProviderRegistry } from '../../../src/api/ai-gateway/providers/ProviderRegistry';
import { ProviderRuntimeRegistry } from '../../../src/api/ai-gateway/providers/ProviderRuntimeRegistry';
import { InMemorySessionAffinityStore } from '../../../src/api/ai-gateway/routing/InMemorySessionAffinityStore';
import { ModelRouter } from '../../../src/api/ai-gateway/routing/ModelRouter';
import { TierCircuitBreaker } from '../../../src/api/ai-gateway/routing/TierCircuitBreaker';
import type { GatewayEvent } from '../../../src/api/ai-gateway/types';
import type { ProviderHttpTransport } from '../../../src/api/service/provider-http-transport';
import type { EdgeNodeModelCapabilityAdvertisement } from '../../../src/edge/model-gateway/types';
import type { AccessRoute } from '../../../src/edge/reachability/types';

const WEB_ID = 'https://id.example/alice/profile/card#me';
const AUTH = { type: 'solid' as const, webId: WEB_ID };
const NOW = new Date('2026-12-28T06:00:00.000Z');

function makeAd(overrides: Partial<EdgeNodeModelCapabilityAdvertisement> = {}): EdgeNodeModelCapabilityAdvertisement {
  return {
    schemaVersion: '1',
    tier: 'tier1',
    nodeId: 'home-node-1',
    online: true,
    reportedAt: NOW.toISOString(),
    ttlSeconds: 90,
    health: { status: 'healthy', latencyMs: 12, lastCheckedAt: NOW.toISOString() },
    models: [
      { id: 'gpt-4o-mini', modalities: ['chat'], protocols: ['chatCompletions'], isolationMode: 'external-http-sidecar' },
      { id: 'whisper-1', modalities: ['stt'], protocols: ['audioTranscriptions'], isolationMode: 'external-http-sidecar', licenseClass: 'copyleft-sidecar-only' },
      { id: 'tts-1', modalities: ['tts'], protocols: ['audioSpeech'], isolationMode: 'external-http-sidecar' },
    ],
    routeIds: ['verified-tunnel'],
    ...overrides,
  };
}

function makeVerifiedRoute(overrides: Partial<AccessRoute> = {}): AccessRoute {
  return {
    id: 'verified-tunnel',
    nodeId: 'home-node-1',
    canonicalUrl: 'https://home.pods.example/',
    kind: 'user-tunnel',
    targetUrl: 'https://tunnel.pods.example/',
    priority: 20,
    requiresManagedClient: false,
    visibility: 'authorized-client',
    health: 'healthy',
    ...overrides,
  };
}

function createServiceHarness(options: {
  deployment?: 'local' | 'cloud';
  advertisements?: EdgeNodeModelCapabilityAdvertisement[];
  routes?: AccessRoute[];
  tier1Executor?: Tier1ModelExecutor;
  tier2Stream?: () => AsyncIterable<GatewayEvent>;
  tier2AudioTransport?: (req: unknown) => Promise<Response>;
  credentials?: StoredGatewayCredential[];
  cloudModels?: any;
  builtin?: any;
} = {}) {
  const deployment = options.deployment ?? 'cloud';
  const registry = createDefaultProviderRegistry();
  const credentials: StoredGatewayCredential[] = options.credentials ?? [{
    id: 'cred-openai',
    credentialIri: 'https://pod.example/settings/credentials.ttl#cred-openai',
    provider: 'openai',
    authMode: 'apiKey',
    enabled: true,
    storageMode: 'plaintext-v1',
    secretPayload: encodePlaintextCredential({ type: 'apiKey', apiKey: 'sk-tier2-synthetic' }),
  }];
  const credentialStore: GatewayCredentialStore = {
    listCredentials: vi.fn(async () => credentials),
    recordSuccess: vi.fn(async () => undefined),
    recordFailure: vi.fn(async () => undefined),
  };
  const router = new ModelRouter({
    registry,
    affinityStore: new InMemorySessionAffinityStore({ secret: 'tier-fallback-test' }),
    credentials: (input) => credentialStore.listCredentials(input),
  });
  const transportRequest = vi.fn(options.tier2AudioTransport ?? (async () => new Response(JSON.stringify({ text: 'tier2-transcript' }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  })));
  const transport = { request: transportRequest } as unknown as ProviderHttpTransport;
  const runtimes = new ProviderRuntimeRegistry({ registry, transport });
  const tier2Execute = vi.fn(options.tier2Stream ?? (async function* () {
    yield { type: 'response.started' as const, id: 'resp_tier2' };
    yield { type: 'text.delta' as const, text: 'from-tier2' };
    yield { type: 'response.completed' as const, finishReason: 'stop' };
  }));
  if (options.tier2Stream) {
    vi.spyOn(runtimes, 'get').mockReturnValue({
      execute: tier2Execute,
    } as any);
  } else {
    vi.spyOn(runtimes, 'get').mockReturnValue({
      execute: tier2Execute,
    } as any);
  }
  const routesMap = new Map<string, AccessRoute[]>([
    ['home-node-1', options.routes ?? [makeVerifiedRoute()]],
  ]);
  const tierModelDirectory: TierModelDirectory = {
    listForPrincipal: vi.fn(async () => ({
      advertisements: options.advertisements ?? [makeAd()],
      routesByNodeId: routesMap,
    })),
  };
  const tierCircuitBreaker = new TierCircuitBreaker({
    failureThreshold: 3,
    baseCooldownMs: 30_000,
    now: () => NOW.getTime(),
  });
  const service = new AiGatewayService({
    deployment,
    registry,
    router,
    credentials: credentialStore,
    vault: { open: vi.fn(), seal: vi.fn(), rewrap: vi.fn() } as never,
    runtimes,
    transport,
    now: () => NOW,
    tierModelDirectory,
    tierCircuitBreaker,
    tier1Executor: options.tier1Executor,
    cloudModels: options.cloudModels,
    builtin: options.builtin,
  });
  return { service, tier2Execute, transportRequest, tierCircuitBreaker };
}

async function collectEvents(events: AsyncIterable<GatewayEvent>): Promise<GatewayEvent[]> {
  const out: GatewayEvent[] = [];
  for await (const event of events) {
    out.push(event);
  }
  return out;
}

describe('AiGatewayService outer Tier 1 -> Tier 2 fallback', () => {
  it('falls back from Tier 1 503/timeout/unreachable to Tier 2 before first event on chat stream', async () => {
    const tier1Stream = vi.fn(async function* () {
      throw new GatewayProtocolError('Tier 1 down', { code: 'provider_error', status: 503 });
    });
    const { service, tier2Execute } = createServiceHarness({
      tier1Executor: { executeChatStream: tier1Stream },
    });

    const execution = await service.execute({
      auth: AUTH,
      protocol: 'chatCompletions',
      body: { model: 'gpt-4o-mini', stream: true, messages: [{ role: 'user', content: 'hi' }] },
      routing: { policy: 'home-first', privacy: 'default' },
    });
    const events = await collectEvents(execution.events);

    expect(tier1Stream).toHaveBeenCalledTimes(1);
    expect(tier2Execute).toHaveBeenCalledTimes(1);
    expect(events.some((e) => e.type === 'text.delta' && e.text === 'from-tier2')).toBe(true);
    expect(execution.routingMeta).toMatchObject({ policy: 'home-first', tier: 'tier2', fallback: true });
  });

  it('does NOT retry or fall back mid-stream after firstClientEventEmitted', async () => {
    const tier1Stream = vi.fn(async function* (): AsyncIterable<GatewayEvent> {
      yield { type: 'text.delta', text: 'partial-' };
      throw new GatewayProtocolError('Tier 1 dropped', { code: 'provider_error', status: 503 });
    });
    const { service, tier2Execute } = createServiceHarness({
      tier1Executor: { executeChatStream: tier1Stream },
    });

    const execution = await service.execute({
      auth: AUTH,
      protocol: 'chatCompletions',
      body: { model: 'gpt-4o-mini', stream: true, messages: [{ role: 'user', content: 'hi' }] },
      routing: { policy: 'home-first', privacy: 'default' },
    });

    const received: GatewayEvent[] = [];
    await expect(async () => {
      for await (const event of execution.events) {
        received.push(event);
      }
    }).rejects.toThrow('Tier 1 dropped');

    expect(received).toEqual([{ type: 'text.delta', text: 'partial-' }]);
    expect(tier2Execute).not.toHaveBeenCalled();
  });

  it('fails fast on non-retryable 400/401/403 without falling back to Tier 2', async () => {
    for (const status of [400, 401, 403]) {
      const tier1Stream = vi.fn(async function* () {
        throw new GatewayProtocolError(`client ${status}`, { code: 'provider_error', status });
      });
      const { service, tier2Execute } = createServiceHarness({
        tier1Executor: { executeChatStream: tier1Stream },
      });
      const execution = await service.execute({
        auth: AUTH,
        protocol: 'chatCompletions',
        body: { model: 'gpt-4o-mini', stream: true, messages: [{ role: 'user', content: 'hi' }] },
        routing: { policy: 'home-first', privacy: 'default' },
      });
      await expect(collectEvents(execution.events)).rejects.toMatchObject({ status });
      expect(tier2Execute).not.toHaveBeenCalled();
    }
  });

  it('blocks Tier 2 fallback completely when privacy is local-only (chat, STT, TTS)', async () => {
    const tier1Executor: Tier1ModelExecutor = {
      executeChatStream: vi.fn(async function* () {
        throw Object.assign(new Error('ECONNREFUSED'), { code: 'ECONNREFUSED' });
      }),
      transcribeAudio: vi.fn(async () => {
        throw new GatewayProtocolError('Tier 1 STT down', { code: 'provider_error', status: 503 });
      }),
      synthesizeSpeech: vi.fn(async () => {
        throw new GatewayProtocolError('Tier 1 TTS timeout', { code: 'provider_error', status: 504 });
      }),
    };
    const { service, tier2Execute, transportRequest } = createServiceHarness({ tier1Executor });

    // Chat
    const execution = await service.execute({
      auth: AUTH,
      protocol: 'chatCompletions',
      body: { model: 'gpt-4o-mini', stream: true, messages: [{ role: 'user', content: 'secret' }] },
      routing: { policy: 'home-first', privacy: 'local-only' },
    });
    await expect(collectEvents(execution.events)).rejects.toMatchObject({
      status: 503,
      details: expect.objectContaining({ reason: 'privacy_boundary_blocked_cloud_fallback' }),
    });
    expect(tier2Execute).not.toHaveBeenCalled();

    // STT
    const file = new File([new Uint8Array([1, 2, 3])], 'voice.wav', { type: 'audio/wav' });
    await expect(service.transcribeAudio({
      auth: AUTH,
      model: 'whisper-1',
      file,
      fields: [],
      routing: { policy: 'home-first', privacy: 'local-only' },
    })).rejects.toMatchObject({
      status: 503,
      details: expect.objectContaining({ reason: 'privacy_boundary_blocked_cloud_fallback' }),
    });

    // TTS
    await expect(service.synthesizeSpeech({
      auth: AUTH,
      request: { model: 'tts-1', input: 'hello' },
      routing: { policy: 'home-first', privacy: 'local-only' },
    })).rejects.toMatchObject({
      status: 503,
      details: expect.objectContaining({ reason: 'privacy_boundary_blocked_cloud_fallback' }),
    });
    expect(transportRequest).not.toHaveBeenCalled();
  });

  it('falls back from Tier 1 to Tier 2 on retryable fault for /v1/audio/transcriptions and /v1/audio/speech', async () => {
    const tier1Executor: Tier1ModelExecutor = {
      transcribeAudio: vi.fn(async () => {
        throw new GatewayProtocolError('Tier 1 STT 502', { code: 'provider_error', status: 502 });
      }),
      synthesizeSpeech: vi.fn(async () => {
        throw Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
      }),
    };
    const { service, transportRequest } = createServiceHarness({
      tier1Executor,
      tier2AudioTransport: async (req: any) => {
        if (String(req.url).endsWith('/audio/speech')) {
          return new Response(new Uint8Array([0x01, 0x02]), {
            status: 200,
            headers: { 'content-type': 'audio/mpeg' },
          });
        }
        return new Response(JSON.stringify({ text: 'tier2-stt-ok' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      },
    });

    const stt = await service.transcribeAudio({
      auth: AUTH,
      model: 'whisper-1',
      file: new File([new Uint8Array([1, 2, 3])], 'a.wav', { type: 'audio/wav' }),
      fields: [],
      routing: { policy: 'home-first', privacy: 'default' },
    });
    expect(stt.status).toBe(200);
    expect(JSON.parse(new TextDecoder().decode(stt.body))).toEqual({ text: 'tier2-stt-ok' });

    const tts = await service.synthesizeSpeech({
      auth: AUTH,
      request: { model: 'tts-1', input: 'hello world' },
      routing: { policy: 'home-first', privacy: 'default' },
    });
    expect(tts.status).toBe(200);
    expect(tts.contentType).toBe('audio/mpeg');
    expect(transportRequest).toHaveBeenCalledTimes(2);
  });

  it('rejects arbitrary private baseUrl in Cloud mode even for audio Tier 2 fallback', async () => {
    const { service, transportRequest } = createServiceHarness({
      deployment: 'cloud',
      advertisements: [],
      credentials: [{
        id: 'cred-private',
        credentialIri: 'https://pod.example/settings/credentials.ttl#cred-private',
        provider: 'openai',
        authMode: 'apiKey',
        enabled: true,
        storageMode: 'plaintext-v1',
        metadata: { baseUrl: 'http://127.0.0.1:9999/v1' },
        secretPayload: encodePlaintextCredential({ type: 'apiKey', apiKey: 'sk-synth' }),
      }],
    });

    await expect(service.transcribeAudio({
      auth: AUTH,
      model: 'whisper-1',
      file: new File([new Uint8Array([1, 2, 3])], 'a.wav', { type: 'audio/wav' }),
      fields: [],
    })).rejects.toMatchObject({ status: 400, code: 'invalid_request' });
    expect(transportRequest).not.toHaveBeenCalled();
  });

  it('projects optional xpod_routing summary for online verified Tier 1 models on listModels', async () => {
    const { service } = createServiceHarness({
      deployment: 'cloud',
      advertisements: [makeAd()],
      routes: [makeVerifiedRoute()],
    });
    const models = await service.listModels(AUTH);
    const tier1Entry = models.find((m) => m.id === 'whisper-1' && m.owned_by === 'node:home-node-1');
    expect(tier1Entry).toMatchObject({
      id: 'whisper-1',
      object: 'model',
      owned_by: 'node:home-node-1',
      capabilities: { audioTranscriptions: true },
      xpod_routing: {
        tier: 'tier1',
        online: true,
        health: 'healthy',
        latency_ms: 12,
        node_id: 'home-node-1',
        isolation_mode: 'external-http-sidecar',
      },
    });
  });

  it('hides Tier 1 models from Cloud listModels when no verified public/tunnel route exists', async () => {
    const { service } = createServiceHarness({
      deployment: 'cloud',
      advertisements: [makeAd({ routeIds: ['lan-only'] })],
      routes: [makeVerifiedRoute({ id: 'lan-only', kind: 'lan', targetUrl: 'http://192.168.1.9:3000/' })],
    });
    const models = await service.listModels(AUTH);
    expect(models.some((m) => m.owned_by === 'node:home-node-1')).toBe(false);
  });

  it('falls back on non-streaming complete() and blocks paid BYOK under cost-free policy', async () => {
    const tier1Complete = vi.fn(async () => {
      throw new GatewayProtocolError('Tier 1 timeout', { code: 'provider_error', status: 504 });
    });
    const { service, tier2Execute } = createServiceHarness({
      tier1Executor: { completeChat: tier1Complete },
    });

    const ok = await service.complete({
      auth: AUTH,
      protocol: 'chatCompletions',
      body: { model: 'gpt-4o-mini', stream: false, messages: [{ role: 'user', content: 'hi' }] },
      routing: { policy: 'home-first', privacy: 'default' },
    });
    expect(tier1Complete).toHaveBeenCalledTimes(1);
    expect(tier2Execute).toHaveBeenCalledTimes(1);
    expect((ok as any).choices[0].message.content).toBe('from-tier2');

    tier2Execute.mockClear();
    await expect(service.complete({
      auth: AUTH,
      protocol: 'chatCompletions',
      body: { model: 'gpt-4o-mini', stream: false, messages: [{ role: 'user', content: 'hi' }] },
      routing: { policy: 'cost-free', privacy: 'default' },
    })).rejects.toMatchObject({
      status: 503,
      details: expect.objectContaining({ reason: 'cost_free_no_free_tier' }),
    });
    expect(tier2Execute).not.toHaveBeenCalled();
  });

  it('falls back from Tier 2 retryable fault to Tier 1 under quality-first policy', async () => {
    const tier1Stream = vi.fn(async function* (): AsyncIterable<GatewayEvent> {
      yield { type: 'response.started', id: 'resp_tier1' };
      yield { type: 'text.delta', text: 'from-tier1' };
      yield { type: 'response.completed', finishReason: 'stop' };
    });
    const { service, tier2Execute } = createServiceHarness({
      tier1Executor: { executeChatStream: tier1Stream },
      tier2Stream: async function* () {
        throw new GatewayProtocolError('Tier 2 overloaded', { code: 'provider_error', status: 503 });
      },
    });

    const execution = await service.execute({
      auth: AUTH,
      protocol: 'chatCompletions',
      body: { model: 'gpt-4o-mini', stream: true, messages: [{ role: 'user', content: 'hi' }] },
      routing: { policy: 'quality-first', privacy: 'default' },
    });
    const events = await collectEvents(execution.events);

    expect(tier2Execute).toHaveBeenCalledTimes(1);
    expect(tier1Stream).toHaveBeenCalledTimes(1);
    expect(events.some((e) => e.type === 'text.delta' && e.text === 'from-tier1')).toBe(true);
    expect(execution.routingMeta).toMatchObject({ policy: 'quality-first', tier: 'tier1', fallback: true });
  });

  it('bypasses Tier 1 when explicit credential_id is supplied', async () => {
    const tier1Stream = vi.fn(async function* (): AsyncIterable<GatewayEvent> {
      yield { type: 'text.delta', text: 'should-not-run' };
    });
    const { service, tier2Execute } = createServiceHarness({
      tier1Executor: { executeChatStream: tier1Stream },
    });

    const execution = await service.execute({
      auth: AUTH,
      protocol: 'chatCompletions',
      body: {
        model: 'gpt-4o-mini',
        credential_id: 'cred-openai',
        stream: true,
        messages: [{ role: 'user', content: 'hi' }],
      },
      routing: { policy: 'home-first', privacy: 'default' },
    });
    await collectEvents(execution.events);

    expect(tier1Stream).not.toHaveBeenCalled();
    expect(tier2Execute).toHaveBeenCalledTimes(1);
  });

  it('records consecutive Tier 1 retryable failures and trips the circuit breaker open', async () => {
    const tier1Stream = vi.fn(async function* () {
      throw new GatewayProtocolError('Tier 1 down', { code: 'provider_error', status: 503 });
    });
    const { service, tierCircuitBreaker } = createServiceHarness({
      tier1Executor: { executeChatStream: tier1Stream },
    });

    for (let i = 0; i < 4; i += 1) {
      const execution = await service.execute({
        auth: AUTH,
        protocol: 'chatCompletions',
        body: { model: 'gpt-4o-mini', stream: true, messages: [{ role: 'user', content: 'hi' }] },
        routing: { policy: 'home-first', privacy: 'default' },
      });
      await collectEvents(execution.events);
    }

    expect(tierCircuitBreaker.snapshot('home-node-1::chat').state).toBe('open');
    // 4th request must skip the open Tier 1 circuit immediately.
    expect(tier1Stream).toHaveBeenCalledTimes(3);
  });
});
