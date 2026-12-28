import type { IncomingHttpHeaders } from 'node:http';
import {
  isModelGatewayAdvertisementFresh,
  isVerifiedCloudTier1Route,
  type AdvertisedModelEntry,
  type EdgeNodeModelCapabilityAdvertisement,
  type ModelGatewayModality,
  type ModelGatewayTier,
  type ModelHealthStatus,
  type ModelIsolationMode,
  type ModelRuntimeLicenseClass,
} from '../../../edge/model-gateway/types';
import type { AccessRoute } from '../../../edge/reachability/types';
import { GatewayProtocolError } from '../errors';
import { StreamTimeoutSignal, type StreamLivenessWindows } from '../StreamLiveness';
import { tierCircuitKey, type TierCircuitBreaker } from './TierCircuitBreaker';

export type RoutingPolicyId =
  | 'local-first'
  | 'home-first'
  | 'quality-first'
  | 'cost-free';

export type ModelPrivacyBoundary =
  | 'default'
  | 'local-only';

export interface TieredRoutingContext {
  policy: RoutingPolicyId;
  privacy: ModelPrivacyBoundary;
}

export const ROUTING_POLICY_HEADER = 'x-xpod-routing-policy';
export const PRIVACY_BOUNDARY_HEADER = 'x-xpod-privacy-boundary';

export const ROUTING_POLICY_IDS: readonly RoutingPolicyId[] = [
  'local-first',
  'home-first',
  'quality-first',
  'cost-free',
];

export const PRIVACY_BOUNDARIES: readonly ModelPrivacyBoundary[] = [
  'default',
  'local-only',
];

export const DEFAULT_ROUTING_POLICY: RoutingPolicyId = 'home-first';
export const DEFAULT_PRIVACY_BOUNDARY: ModelPrivacyBoundary = 'default';

const ROUTING_POLICY_SET = new Set<string>(ROUTING_POLICY_IDS);
const PRIVACY_BOUNDARY_SET = new Set<string>(PRIVACY_BOUNDARIES);

/** Declarative tier attempt order per policy; zero provider-identity branching. */
export const POLICY_TIER_ORDER: Readonly<Record<RoutingPolicyId, readonly ModelGatewayTier[]>> = {
  'local-first': ['tier0', 'tier1', 'tier2'],
  'home-first': ['tier1', 'tier0', 'tier2'],
  'quality-first': ['tier2', 'tier1', 'tier0'],
  'cost-free': ['tier0', 'tier1', 'tier2'],
};

/** Default staged timeout budgets aligned with the Personal 3-Tier Model Gateway spec. */
export const TIER_LIVENESS_WINDOWS: Readonly<{
  tier1LanP2p: StreamLivenessWindows;
  tier1Tunnel: StreamLivenessWindows;
  tier1Audio: { responseMs: number; totalMs: number };
  tier2Cloud: StreamLivenessWindows;
}> = {
  tier1LanP2p: { responseMs: 1_500, eventMs: 5_000, activityMs: 30_000 },
  tier1Tunnel: { responseMs: 3_000, eventMs: 10_000, activityMs: 45_000 },
  tier1Audio: { responseMs: 3_000, totalMs: 30_000 },
  tier2Cloud: { responseMs: 10_000, eventMs: 30_000, activityMs: 60_000 },
};

const RETRYABLE_NETWORK_ERROR_CODES = new Set<string>([
  'ECONNREFUSED',
  'ECONNRESET',
  'ETIMEDOUT',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'EPIPE',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_SOCKET',
]);

const RETRYABLE_HTTP_STATUSES = new Set<number>([408, 502, 503, 504]);
const NON_RETRYABLE_HTTP_STATUSES = new Set<number>([400, 401, 403, 404, 413, 415, 422, 429]);

export interface TierCandidate {
  tier: ModelGatewayTier;
  kind: 'on-device' | 'local-edge' | 'tier2-gateway';
  nodeId?: string;
  modelId?: string;
  advertisement?: EdgeNodeModelCapabilityAdvertisement;
  route?: AccessRoute;
  freeOrBuiltin?: boolean;
  embeddingDimensions?: number;
  isolationMode?: ModelIsolationMode;
  licenseClass?: ModelRuntimeLicenseClass;
  health?: ModelHealthStatus;
  latencyMs?: number;
}

export interface TierPlanInput {
  policy?: RoutingPolicyId;
  privacy?: ModelPrivacyBoundary;
  modality: ModelGatewayModality;
  requestedModel?: string;
  explicitCredentialId?: string;
  deployment: string;
  advertisements?: readonly EdgeNodeModelCapabilityAdvertisement[];
  /** Control-plane-verified routes keyed by `nodeId` (mandatory for Cloud-mode Tier 1). */
  availableRoutesByNodeId?: ReadonlyMap<string, readonly AccessRoute[]>;
  circuitBreaker?: TierCircuitBreaker;
  now?: Date;
  /** When true (index writes), forbids cross-model or cross-dimension silent fallback. */
  isIndexEmbedding?: boolean;
  requiredEmbeddingDimensions?: number;
  tier0Available?: boolean;
  tier2?: {
    available: boolean;
    freeOrBuiltin?: boolean;
    embeddingDimensions?: number;
    modelId?: string;
  };
}

export type TierBlockReason =
  | 'privacy_boundary_blocked_cloud_fallback'
  | 'cost_free_no_free_tier'
  | 'explicit_credential_only';

export interface TierPlanResult {
  policy: RoutingPolicyId;
  privacy: ModelPrivacyBoundary;
  candidates: TierCandidate[];
  blockedReason?: TierBlockReason;
}

/**
 * Parses and strictly validates optional `X-Xpod-Routing-Policy` and
 * `X-Xpod-Privacy-Boundary` headers. Unknown or repeated values fail fast with 400.
 */
export function parseTieredRoutingHeaders(
  headers: IncomingHttpHeaders,
  rawHeaders: readonly string[] = [],
): TieredRoutingContext | undefined {
  const rawPolicy = readSingleHeader(headers, rawHeaders, ROUTING_POLICY_HEADER);
  const rawPrivacy = readSingleHeader(headers, rawHeaders, PRIVACY_BOUNDARY_HEADER);

  if (rawPolicy === undefined && rawPrivacy === undefined) {
    return undefined;
  }

  let policy: RoutingPolicyId = DEFAULT_ROUTING_POLICY;
  if (rawPolicy !== undefined) {
    const normalized = rawPolicy.trim().toLowerCase();
    if (!ROUTING_POLICY_SET.has(normalized)) {
      throw new GatewayProtocolError(`Invalid ${ROUTING_POLICY_HEADER} value`, {
        code: 'invalid_request',
        status: 400,
        details: { header: ROUTING_POLICY_HEADER, allowed: [...ROUTING_POLICY_IDS] },
      });
    }
    policy = normalized as RoutingPolicyId;
  }

  let privacy: ModelPrivacyBoundary = DEFAULT_PRIVACY_BOUNDARY;
  if (rawPrivacy !== undefined) {
    const normalized = rawPrivacy.trim().toLowerCase();
    if (!PRIVACY_BOUNDARY_SET.has(normalized)) {
      throw new GatewayProtocolError(`Invalid ${PRIVACY_BOUNDARY_HEADER} value`, {
        code: 'invalid_request',
        status: 400,
        details: { header: PRIVACY_BOUNDARY_HEADER, allowed: [...PRIVACY_BOUNDARIES] },
      });
    }
    privacy = normalized as ModelPrivacyBoundary;
  }

  return { policy, privacy };
}

/**
 * Pure declarative planner producing an ordered list of eligible tier candidates.
 *
 * Enforces:
 * - Policy ordering (`local-first`, `home-first`, `quality-first`, `cost-free`).
 * - Hard `local-only` privacy gate (never includes `tier2`).
 * - Explicit credential pin (disables cross-tier fallback).
 * - Cloud SSRF guard (Tier 1 only allowed via verified control-plane/tunnel `AccessRoute`).
 * - Heartbeat freshness TTL and circuit-breaker health filtering.
 * - Embedding dimension safety (never mixes incompatible vector dimensions).
 */
export function planTierCandidates(input: TierPlanInput): TierPlanResult {
  const policy = input.policy ?? DEFAULT_ROUTING_POLICY;
  const privacy = input.privacy ?? DEFAULT_PRIVACY_BOUNDARY;
  const now = input.now ?? new Date();

  if (input.explicitCredentialId) {
    return {
      policy,
      privacy,
      candidates: [],
      blockedReason: 'explicit_credential_only',
    };
  }

  const order = POLICY_TIER_ORDER[policy];
  const candidates: TierCandidate[] = [];
  let tier2BlockedByPrivacy = false;
  let tier2BlockedByCostFree = false;

  for (const tier of order) {
    if (tier === 'tier0') {
      if (input.tier0Available) {
        candidates.push({ tier: 'tier0', kind: 'on-device' });
      }
      continue;
    }

    if (tier === 'tier1') {
      const tier1Candidates = selectTier1Candidates(input, now);
      candidates.push(...tier1Candidates);
      continue;
    }

    // tier === 'tier2'
    if (privacy === 'local-only') {
      tier2BlockedByPrivacy = true;
      continue;
    }
    if (!input.tier2?.available) {
      continue;
    }
    if (policy === 'cost-free' && input.tier2.freeOrBuiltin !== true) {
      tier2BlockedByCostFree = true;
      continue;
    }
    if (input.modality === 'embedding' && !isEmbeddingCompatible(
      input.tier2.embeddingDimensions,
      input.tier2.modelId,
      input,
    )) {
      continue;
    }
    candidates.push({
      tier: 'tier2',
      kind: 'tier2-gateway',
      freeOrBuiltin: input.tier2.freeOrBuiltin,
      embeddingDimensions: input.tier2.embeddingDimensions,
      modelId: input.tier2.modelId,
    });
  }

  let blockedReason: TierBlockReason | undefined;
  if (candidates.length === 0) {
    if (privacy === 'local-only' && tier2BlockedByPrivacy) {
      blockedReason = 'privacy_boundary_blocked_cloud_fallback';
    } else if (policy === 'cost-free' && tier2BlockedByCostFree) {
      blockedReason = 'cost_free_no_free_tier';
    }
  }

  return {
    policy,
    privacy,
    candidates,
    ...(blockedReason ? { blockedReason } : {}),
  };
}

/**
 * Classifies whether a failure from one tier is allowed to trigger outer cross-tier
 * fallback before the first client event/byte is emitted.
 *
 * Returns true ONLY for transient tier faults:
 * - timeout / `502` / `503` / `504` / `408`
 * - connection / unreachable network errors
 *
 * Returns false for:
 * - caller cancellations (`AbortSignal.aborted` / `AbortError`)
 * - client/auth/validation errors (`400`, `401`, `403`, `404`, `413`, `415`, `422`)
 * - rate limits (`429`) — preserved for inner `executeWithCredentialFailover()` semantics
 */
export function isRetryableTierFault(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) {
    return false;
  }
  if (!error || typeof error !== 'object') {
    return false;
  }
  const err = error as { name?: unknown; code?: unknown; status?: unknown; cause?: unknown };
  if (err.name === 'AbortError') {
    return false;
  }
  if (error instanceof GatewayProtocolError) {
    if (error.code !== 'provider_error') {
      return false;
    }
    if (NON_RETRYABLE_HTTP_STATUSES.has(error.status)) {
      return false;
    }
    if (RETRYABLE_HTTP_STATUSES.has(error.status)) {
      return true;
    }
    const classification = typeof error.details?.classification === 'string'
      ? error.details.classification
      : undefined;
    return classification === 'upstream_unavailable' || classification === 'timeout';
  }
  if (error instanceof StreamTimeoutSignal || err.name === 'TimeoutError') {
    return true;
  }
  if (typeof err.status === 'number') {
    if (NON_RETRYABLE_HTTP_STATUSES.has(err.status)) {
      return false;
    }
    if (RETRYABLE_HTTP_STATUSES.has(err.status)) {
      return true;
    }
  }
  if (typeof err.code === 'string' && RETRYABLE_NETWORK_ERROR_CODES.has(err.code)) {
    return true;
  }
  const cause = err.cause && typeof err.cause === 'object'
    ? err.cause as { code?: unknown; name?: unknown }
    : undefined;
  if (cause?.name === 'TimeoutError') {
    return true;
  }
  if (typeof cause?.code === 'string' && RETRYABLE_NETWORK_ERROR_CODES.has(cause.code)) {
    return true;
  }
  return false;
}

export function privacyBoundaryError(modality?: ModelGatewayModality): GatewayProtocolError {
  return new GatewayProtocolError('Cloud fallback is blocked by local-only privacy boundary', {
    code: 'provider_error',
    status: 503,
    details: {
      reason: 'privacy_boundary_blocked_cloud_fallback',
      ...(modality ? { modality } : {}),
    },
  });
}

export function costFreeBlockedError(modality?: ModelGatewayModality): GatewayProtocolError {
  return new GatewayProtocolError('No free or local model tier is available for cost-free policy', {
    code: 'provider_error',
    status: 503,
    details: {
      reason: 'cost_free_no_free_tier',
      ...(modality ? { modality } : {}),
    },
  });
}

function selectTier1Candidates(input: TierPlanInput, now: Date): TierCandidate[] {
  const ads = input.advertisements;
  if (!ads || ads.length === 0) {
    return [];
  }
  const isCloud = input.deployment === 'cloud';
  const results: TierCandidate[] = [];

  for (const ad of ads) {
    if (!isModelGatewayAdvertisementFresh(ad, now)) {
      continue;
    }
    if (ad.health.status === 'offline') {
      continue;
    }
    const circuitKey = tierCircuitKey(ad.nodeId, input.modality);
    if (input.circuitBreaker && !input.circuitBreaker.isAvailable(circuitKey)) {
      continue;
    }

    const matchingModel = findMatchingModel(ad.models, input);
    if (!matchingModel) {
      continue;
    }
    const health = matchingModel.health?.status ?? ad.health.status;
    if (health === 'offline') {
      continue;
    }

    const selectedRoute = selectRouteForTier1(ad, input.availableRoutesByNodeId, isCloud, now);
    if (isCloud && !selectedRoute) {
      // Strict SSRF guard: Cloud may never dial a Tier 1 node without a verified tunnel/public route.
      continue;
    }

    results.push({
      tier: 'tier1',
      kind: 'local-edge',
      nodeId: ad.nodeId,
      modelId: matchingModel.id,
      advertisement: ad,
      ...(selectedRoute ? { route: selectedRoute } : {}),
      embeddingDimensions: matchingModel.embeddingDimensions,
      isolationMode: matchingModel.isolationMode,
      licenseClass: matchingModel.licenseClass,
      health,
      latencyMs: matchingModel.health?.latencyMs ?? ad.health.latencyMs,
    });
  }

  // Prefer healthy over degraded/unknown, then lower reported latency.
  return results.sort((left, right) => {
    const rankDiff = healthRank(left.health) - healthRank(right.health);
    if (rankDiff !== 0) {
      return rankDiff;
    }
    const leftLatency = left.latencyMs ?? Number.POSITIVE_INFINITY;
    const rightLatency = right.latencyMs ?? Number.POSITIVE_INFINITY;
    return leftLatency - rightLatency;
  });
}

function findMatchingModel(
  models: readonly AdvertisedModelEntry[],
  input: TierPlanInput,
): AdvertisedModelEntry | undefined {
  const requested = input.requestedModel?.trim();
  const candidates = models.filter((model) => {
    if (!model.modalities.includes(input.modality)) {
      return false;
    }
    if (input.modality === 'embedding' && !isEmbeddingCompatible(model.embeddingDimensions, model.id, input)) {
      return false;
    }
    return true;
  });
  if (candidates.length === 0) {
    return undefined;
  }
  if (requested) {
    const exact = candidates.find((model) => model.id === requested);
    if (exact) {
      return exact;
    }
    if (input.isIndexEmbedding) {
      // Index writes must never silently substitute a different model.
      return undefined;
    }
  }
  return candidates[0];
}

function isEmbeddingCompatible(
  candidateDimensions: number | undefined,
  candidateModelId: string | undefined,
  input: TierPlanInput,
): boolean {
  if (input.isIndexEmbedding) {
    if (input.requestedModel && candidateModelId !== input.requestedModel) {
      return false;
    }
    if (input.requiredEmbeddingDimensions === undefined || candidateDimensions !== input.requiredEmbeddingDimensions) {
      return false;
    }
    return true;
  }
  if (input.requiredEmbeddingDimensions !== undefined && candidateDimensions !== undefined) {
    return candidateDimensions === input.requiredEmbeddingDimensions;
  }
  return true;
}

function selectRouteForTier1(
  ad: EdgeNodeModelCapabilityAdvertisement,
  routesByNodeId: ReadonlyMap<string, readonly AccessRoute[]> | undefined,
  isCloud: boolean,
  now: Date,
): AccessRoute | undefined {
  const routes = routesByNodeId?.get(ad.nodeId);
  if (!routes || routes.length === 0) {
    return undefined;
  }
  const allowedIds = ad.routeIds && ad.routeIds.length > 0 ? new Set(ad.routeIds) : undefined;
  const eligible = routes.filter((route) => {
    if (allowedIds && !allowedIds.has(route.id)) {
      return false;
    }
    if (isCloud) {
      return isVerifiedCloudTier1Route(route, now);
    }
    return route.health !== 'unreachable';
  });
  return eligible.sort((left, right) => left.priority - right.priority)[0];
}

function healthRank(status: ModelHealthStatus | undefined): number {
  switch (status) {
    case 'healthy':
      return 0;
    case 'degraded':
      return 1;
    case 'unknown':
    case undefined:
      return 2;
    case 'offline':
      return 3;
  }
}

function readSingleHeader(
  headers: IncomingHttpHeaders,
  rawHeaders: readonly string[],
  headerName: string,
): string | undefined {
  const entries = Object.entries(headers).filter(([name]) => name.toLowerCase() === headerName);
  const wireCount = rawHeaders.filter((name, index) => index % 2 === 0 && name.toLowerCase() === headerName).length;
  if (entries.length > 1 || wireCount > 1) {
    throw new GatewayProtocolError(`Repeated ${headerName} header`, {
      code: 'invalid_request',
      status: 400,
      details: { header: headerName },
    });
  }
  if (entries.length === 0) {
    return undefined;
  }
  const value = entries[0][1];
  if (Array.isArray(value)) {
    throw new GatewayProtocolError(`Repeated ${headerName} header`, {
      code: 'invalid_request',
      status: 400,
      details: { header: headerName },
    });
  }
  if (typeof value !== 'string' || !value.trim()) {
    throw new GatewayProtocolError(`Invalid ${headerName} header`, {
      code: 'invalid_request',
      status: 400,
      details: { header: headerName },
    });
  }
  return value;
}
