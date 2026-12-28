import { describe, expect, it } from 'vitest';
import {
  isModelGatewayAdvertisementFresh,
  isVerifiedCloudTier1Route,
  validateModelGatewayAdvertisement,
  type EdgeNodeModelCapabilityAdvertisement,
} from '../../../src/edge/model-gateway/types';
import type { AccessRoute } from '../../../src/edge/reachability/types';
import { GatewayProtocolError } from '../../../src/api/ai-gateway/errors';
import { StreamTimeoutSignal } from '../../../src/api/ai-gateway/StreamLiveness';
import { TierCircuitBreaker, tierCircuitKey } from '../../../src/api/ai-gateway/routing/TierCircuitBreaker';
import {
  isRetryableTierFault,
  parseTieredRoutingHeaders,
  planTierCandidates,
} from '../../../src/api/ai-gateway/routing/TieredModelRouter';

const NOW = new Date('2026-12-28T06:00:00.000Z');

function makeAd(overrides: Partial<EdgeNodeModelCapabilityAdvertisement> = {}): EdgeNodeModelCapabilityAdvertisement {
  return {
    schemaVersion: '1',
    tier: 'tier1',
    nodeId: 'home-macmini',
    online: true,
    reportedAt: NOW.toISOString(),
    ttlSeconds: 90,
    health: {
      status: 'healthy',
      latencyMs: 18,
      lastCheckedAt: NOW.toISOString(),
    },
    models: [
      {
        id: 'qwen2.5-7b',
        modalities: ['chat', 'decision'],
        protocols: ['chatCompletions'],
        licenseClass: 'permissive',
        isolationMode: 'external-http-sidecar',
      },
      {
        id: 'whisper-small',
        modalities: ['stt'],
        protocols: ['audioTranscriptions'],
        licenseClass: 'copyleft-sidecar-only',
        isolationMode: 'external-http-sidecar',
      },
    ],
    routeIds: ['tunnel-main'],
    ...overrides,
  };
}

function makeRoute(overrides: Partial<AccessRoute> = {}): AccessRoute {
  return {
    id: 'tunnel-main',
    nodeId: 'home-macmini',
    canonicalUrl: 'https://home.pods.example/',
    kind: 'user-tunnel',
    targetUrl: 'https://tunnel.pods.example/',
    priority: 30,
    requiresManagedClient: false,
    visibility: 'authorized-client',
    health: 'healthy',
    ...overrides,
  };
}

describe('TieredModelRouter & capability validation', () => {
  describe('policy ordering', () => {
    const ad = makeAd();
    const routes = new Map([['home-macmini', [makeRoute()]]]);

    it('orders local-first as tier0 -> tier1 -> tier2', () => {
      const plan = planTierCandidates({
        policy: 'local-first',
        modality: 'chat',
        deployment: 'local',
        tier0Available: true,
        advertisements: [ad],
        availableRoutesByNodeId: routes,
        tier2: { available: true, freeOrBuiltin: true },
        now: NOW,
      });
      expect(plan.candidates.map((c) => c.tier)).toEqual(['tier0', 'tier1', 'tier2']);
    });

    it('orders home-first as tier1 -> tier0 -> tier2', () => {
      const plan = planTierCandidates({
        policy: 'home-first',
        modality: 'chat',
        deployment: 'local',
        tier0Available: true,
        advertisements: [ad],
        availableRoutesByNodeId: routes,
        tier2: { available: true, freeOrBuiltin: true },
        now: NOW,
      });
      expect(plan.candidates.map((c) => c.tier)).toEqual(['tier1', 'tier0', 'tier2']);
    });

    it('orders quality-first as tier2 -> tier1 -> tier0', () => {
      const plan = planTierCandidates({
        policy: 'quality-first',
        modality: 'chat',
        deployment: 'local',
        tier0Available: true,
        advertisements: [ad],
        availableRoutesByNodeId: routes,
        tier2: { available: true, freeOrBuiltin: true },
        now: NOW,
      });
      expect(plan.candidates.map((c) => c.tier)).toEqual(['tier2', 'tier1', 'tier0']);
    });

    it('restricts cost-free to free/builtin tier2 and blocks paid BYOK', () => {
      const blocked = planTierCandidates({
        policy: 'cost-free',
        modality: 'chat',
        deployment: 'cloud',
        advertisements: [],
        tier2: { available: true, freeOrBuiltin: false },
        now: NOW,
      });
      expect(blocked.candidates).toEqual([]);
      expect(blocked.blockedReason).toBe('cost_free_no_free_tier');

      const allowed = planTierCandidates({
        policy: 'cost-free',
        modality: 'chat',
        deployment: 'cloud',
        advertisements: [],
        tier2: { available: true, freeOrBuiltin: true },
        now: NOW,
      });
      expect(allowed.candidates.map((c) => c.tier)).toEqual(['tier2']);
      expect(allowed.blockedReason).toBeUndefined();
    });
  });

  describe('hard privacy & explicit credential gates', () => {
    it('excludes tier2 when privacy is local-only and reports blockedReason', () => {
      const plan = planTierCandidates({
        policy: 'quality-first',
        privacy: 'local-only',
        modality: 'stt',
        deployment: 'cloud',
        advertisements: [],
        tier2: { available: true, freeOrBuiltin: true },
        now: NOW,
      });
      expect(plan.candidates).toEqual([]);
      expect(plan.blockedReason).toBe('privacy_boundary_blocked_cloud_fallback');
    });

    it('disables cross-tier fallback when explicitCredentialId is set', () => {
      const plan = planTierCandidates({
        policy: 'home-first',
        modality: 'chat',
        explicitCredentialId: 'cred-pin-1',
        deployment: 'local',
        advertisements: [makeAd()],
        tier2: { available: true },
        now: NOW,
      });
      expect(plan.candidates).toEqual([]);
      expect(plan.blockedReason).toBe('explicit_credential_only');
    });
  });

  describe('SSRF guard in Cloud mode', () => {
    it('rejects loopback, LAN, and private/metadata IP routes in Cloud mode', () => {
      const badRoutes: AccessRoute[] = [
        makeRoute({ id: 'loop', kind: 'loopback', targetUrl: 'http://127.0.0.1:3000/' }),
        makeRoute({ id: 'lan', kind: 'lan', targetUrl: 'http://192.168.1.5:3000/' }),
        makeRoute({ id: 'meta', kind: 'public-direct', targetUrl: 'http://169.254.169.254/latest/meta-data/' }),
        makeRoute({ id: 'priv', kind: 'user-tunnel', targetUrl: 'http://10.0.0.4:8080/' }),
        makeRoute({ id: 'localhost', kind: 'user-tunnel', targetUrl: 'http://localhost:8080/' }),
      ];
      for (const route of badRoutes) {
        expect(isVerifiedCloudTier1Route(route, NOW)).toBe(false);
      }
      expect(isVerifiedCloudTier1Route(makeRoute(), NOW)).toBe(true);
      expect(isVerifiedCloudTier1Route(makeRoute({ kind: 'xpod-relay', targetUrl: 'https://relay.pods.example/' }), NOW)).toBe(true);
    });

    it('drops Tier 1 candidates in Cloud mode without a verified tunnel/public route', () => {
      const ad = makeAd({ routeIds: ['lan-only'] });
      const routes = new Map([
        ['home-macmini', [makeRoute({ id: 'lan-only', kind: 'lan', targetUrl: 'http://192.168.1.20:3000/' })]],
      ]);
      const plan = planTierCandidates({
        policy: 'home-first',
        modality: 'chat',
        deployment: 'cloud',
        advertisements: [ad],
        availableRoutesByNodeId: routes,
        tier2: { available: true },
        now: NOW,
      });
      expect(plan.candidates.map((c) => c.tier)).toEqual(['tier2']);
    });
  });

  describe('freshness, circuit breaker & embedding safety', () => {
    it('skips stale advertisements and nodes with open circuits', () => {
      const stale = makeAd({
        nodeId: 'stale-node',
        reportedAt: new Date(NOW.getTime() - 91_000).toISOString(),
        ttlSeconds: 90,
      });
      expect(isModelGatewayAdvertisementFresh(stale, NOW)).toBe(false);

      const fresh = makeAd({ nodeId: 'fresh-node' });
      const breaker = new TierCircuitBreaker({ failureThreshold: 1, now: () => NOW.getTime() });
      breaker.recordFailure(tierCircuitKey('fresh-node', 'chat'));

      const plan = planTierCandidates({
        policy: 'home-first',
        modality: 'chat',
        deployment: 'local',
        advertisements: [stale, fresh],
        circuitBreaker: breaker,
        tier2: { available: true },
        now: NOW,
      });
      expect(plan.candidates.map((c) => c.tier)).toEqual(['tier2']);
    });

    it('blocks silent cross-dimension and cross-model fallback for index embeddings', () => {
      const ad = makeAd({
        models: [
          { id: 'bge-m3', modalities: ['embedding'], embeddingDimensions: 1024 },
        ],
      });
      const wrongDim = planTierCandidates({
        policy: 'home-first',
        modality: 'embedding',
        requestedModel: 'bge-m3',
        isIndexEmbedding: true,
        requiredEmbeddingDimensions: 1536,
        deployment: 'local',
        advertisements: [ad],
        tier2: { available: true, modelId: 'bge-m3', embeddingDimensions: 1536 },
        now: NOW,
      });
      expect(wrongDim.candidates.map((c) => c.tier)).toEqual(['tier2']);

      const wrongModel = planTierCandidates({
        policy: 'home-first',
        modality: 'embedding',
        requestedModel: 'text-embedding-3-small',
        isIndexEmbedding: true,
        requiredEmbeddingDimensions: 1024,
        deployment: 'local',
        advertisements: [ad],
        tier2: { available: false },
        now: NOW,
      });
      expect(wrongModel.candidates).toEqual([]);
    });
  });

  describe('header parsing & error classification', () => {
    it('parses valid headers and rejects invalid or repeated headers with 400', () => {
      expect(parseTieredRoutingHeaders({})).toBeUndefined();
      expect(parseTieredRoutingHeaders({
        'x-xpod-routing-policy': 'local-first',
        'x-xpod-privacy-boundary': 'local-only',
      })).toEqual({ policy: 'local-first', privacy: 'local-only' });

      expect(() => parseTieredRoutingHeaders({ 'x-xpod-routing-policy': 'turbo-yolo' }))
        .toThrow(GatewayProtocolError);
      expect(() => parseTieredRoutingHeaders({ 'x-xpod-privacy-boundary': 'maybe' }))
        .toThrow(GatewayProtocolError);
      expect(() => parseTieredRoutingHeaders(
        { 'x-xpod-routing-policy': 'home-first' },
        ['X-Xpod-Routing-Policy', 'home-first', 'x-xpod-routing-policy', 'quality-first'],
      )).toThrow(GatewayProtocolError);
    });

    it('classifies only retryable transient tier faults before first event', () => {
      expect(isRetryableTierFault(new GatewayProtocolError('bad gateway', { code: 'provider_error', status: 502 }))).toBe(true);
      expect(isRetryableTierFault(new GatewayProtocolError('unavailable', { code: 'provider_error', status: 503 }))).toBe(true);
      expect(isRetryableTierFault(new GatewayProtocolError('timeout', { code: 'provider_error', status: 504 }))).toBe(true);
      expect(isRetryableTierFault(new StreamTimeoutSignal('response'))).toBe(true);
      expect(isRetryableTierFault(Object.assign(new Error('refused'), { code: 'ECONNREFUSED' }))).toBe(true);

      // Non-retryable client, auth, validation, rate-limit (handled inside Tier 2), and aborts.
      expect(isRetryableTierFault(new GatewayProtocolError('bad', { code: 'provider_error', status: 400 }))).toBe(false);
      expect(isRetryableTierFault(new GatewayProtocolError('unauth', { code: 'provider_error', status: 401 }))).toBe(false);
      expect(isRetryableTierFault(new GatewayProtocolError('forbidden', { code: 'provider_error', status: 403 }))).toBe(false);
      expect(isRetryableTierFault(new GatewayProtocolError('not found', { code: 'provider_error', status: 404 }))).toBe(false);
      expect(isRetryableTierFault(new GatewayProtocolError('unprocessable', { code: 'provider_error', status: 422 }))).toBe(false);
      expect(isRetryableTierFault(new GatewayProtocolError('rate limited', { code: 'provider_error', status: 429 }))).toBe(false);
      expect(isRetryableTierFault(new GatewayProtocolError('invalid', { code: 'invalid_request', status: 400 }))).toBe(false);

      const aborted = new AbortController();
      aborted.abort();
      expect(isRetryableTierFault(new GatewayProtocolError('down', { code: 'provider_error', status: 503 }), aborted.signal)).toBe(false);
    });
  });

  describe('advertisement validation', () => {
    it('binds nodeId and server reportedAt, strips unknown keys, and rejects secrets/IPs/mismatches', () => {
      const valid = validateModelGatewayAdvertisement({
        ...makeAd(),
        reportedAt: '2099-01-01T00:00:00.000Z',
        extraField: 'dropped',
      }, { nodeId: 'home-macmini', now: NOW });
      expect(valid.ok).toBe(true);
      if (valid.ok) {
        expect(valid.value.reportedAt).toBe(NOW.toISOString());
        expect((valid.value as unknown as Record<string, unknown>).extraField).toBeUndefined();
      }

      expect(validateModelGatewayAdvertisement({ ...makeAd(), nodeId: 'victim' }, { nodeId: 'home-macmini', now: NOW }).ok).toBe(false);
      expect(validateModelGatewayAdvertisement({ ...makeAd(), apiKey: 'sk-leak' }, { nodeId: 'home-macmini', now: NOW }).ok).toBe(false);
      expect(validateModelGatewayAdvertisement({ ...makeAd(), routeIds: ['192.168.1.5'] }, { nodeId: 'home-macmini', now: NOW }).ok).toBe(false);
      expect(validateModelGatewayAdvertisement({ ...makeAd(), routeIds: ['http://10.0.0.1:8080'] }, { nodeId: 'home-macmini', now: NOW }).ok).toBe(false);
    });
  });
});
