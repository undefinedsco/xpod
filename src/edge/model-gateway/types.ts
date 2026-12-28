import { isIP } from 'node:net';
import { isPublicIpAddress } from '../ProbeTargetGuard';
import { isHttpTarget, routeUnusableReason } from '../reachability/RouteValidation';
import type { AccessRoute, AccessRouteKind } from '../reachability/types';

export type ModelGatewayTier = 'tier0' | 'tier1' | 'tier2';

export type ModelGatewayModality =
  | 'chat'
  | 'stt'
  | 'tts'
  | 'embedding'
  | 'decision';

export type ModelRuntimeLicenseClass =
  | 'permissive'
  | 'proprietary-remote'
  | 'copyleft-sidecar-only';

export type ModelIsolationMode =
  | 'in-process'
  | 'external-http-sidecar'
  | 'remote-api';

export type ModelHealthStatus =
  | 'healthy'
  | 'degraded'
  | 'offline'
  | 'unknown';

export type ModelCircuitState = 'closed' | 'open' | 'half-open';

export type AdvertisedModelProtocol =
  | 'chatCompletions'
  | 'responses'
  | 'anthropic'
  | 'audioTranscriptions'
  | 'audioSpeech';

export interface ModelNodeHealthSnapshot {
  status: ModelHealthStatus;
  latencyMs?: number;
  lastCheckedAt: string;
  circuitState?: ModelCircuitState;
  errorCode?: string;
}

export interface AdvertisedModelEntry {
  id: string;
  modalities: ModelGatewayModality[];
  protocols?: AdvertisedModelProtocol[];
  embeddingDimensions?: number;
  contextWindow?: number;
  licenseClass?: ModelRuntimeLicenseClass;
  isolationMode?: ModelIsolationMode;
  health?: ModelNodeHealthSnapshot;
}

export interface EdgeNodeModelCapabilityAdvertisement {
  schemaVersion: '1';
  tier: 'tier1';
  nodeId: string;
  online: boolean;
  reportedAt: string;
  ttlSeconds: number;
  health: ModelNodeHealthSnapshot;
  models: AdvertisedModelEntry[];
  routeIds?: string[];
}

export type ValidateModelGatewayAdvertisementResult =
  | { ok: true; value: EdgeNodeModelCapabilityAdvertisement }
  | { ok: false; reason: string };

export const MODEL_GATEWAY_SCHEMA_VERSION = '1';
export const DEFAULT_MODEL_GATEWAY_TTL_SECONDS = 90;
export const MIN_MODEL_GATEWAY_TTL_SECONDS = 15;
export const MAX_MODEL_GATEWAY_TTL_SECONDS = 300;
export const MAX_ADVERTISED_MODELS = 64;
export const MAX_ADVERTISEMENT_BYTES = 32 * 1024;
export const MAX_ROUTE_IDS = 16;
export const MAX_MODEL_ID_LENGTH = 128;
export const MAX_ROUTE_ID_LENGTH = 128;
export const MAX_HEALTH_LATENCY_MS = 600_000;

const MODALITIES = new Set<string>(['chat', 'stt', 'tts', 'embedding', 'decision']);
const PROTOCOLS = new Set<string>([
  'chatCompletions',
  'responses',
  'anthropic',
  'audioTranscriptions',
  'audioSpeech',
]);
const LICENSE_CLASSES = new Set<string>(['permissive', 'proprietary-remote', 'copyleft-sidecar-only']);
const ISOLATION_MODES = new Set<string>(['in-process', 'external-http-sidecar', 'remote-api']);
const HEALTH_STATUSES = new Set<string>(['healthy', 'degraded', 'offline', 'unknown']);
const CIRCUIT_STATES = new Set<string>(['closed', 'open', 'half-open']);

const SAFE_ERROR_CODE_PATTERN = /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/u;
const SAFE_ROUTE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/u;
const CONTROL_CHAR_PATTERN = /[\x00-\x1f\x7f]/u;

const FORBIDDEN_SECRET_KEYS = new Set<string>([
  'apiKey',
  'api_key',
  'token',
  'accessToken',
  'access_token',
  'authorization',
  'secret',
  'password',
  'credential',
  'privateKey',
  'private_key',
]);

const VERIFIED_CLOUD_TIER1_ROUTE_KINDS = new Set<AccessRouteKind>([
  'public-direct',
  'user-tunnel',
  'xpod-relay',
]);

/**
 * Validates and normalizes an edge node's `modelGateway` heartbeat advertisement.
 *
 * Security invariants:
 * - Binds `nodeId` to the control-plane authenticated identity (rejects mismatches).
 * - Overwrites `reportedAt` with the server clock so nodes cannot forge freshness.
 * - Strictly whitelists fields and enforces byte/count bounds.
 * - Rejects raw secrets, URLs, and IP literals in `routeIds`.
 */
export function validateModelGatewayAdvertisement(
  input: unknown,
  options: { nodeId: string; now?: Date },
): ValidateModelGatewayAdvertisementResult {
  const now = options.now ?? new Date();
  if (!isPlainObject(input)) {
    return { ok: false, reason: 'modelGateway must be a JSON object' };
  }

  let serializedBytes: number;
  try {
    serializedBytes = Buffer.byteLength(JSON.stringify(input), 'utf8');
  } catch {
    return { ok: false, reason: 'modelGateway is not JSON-serializable' };
  }
  if (serializedBytes > MAX_ADVERTISEMENT_BYTES) {
    return { ok: false, reason: `modelGateway exceeds ${MAX_ADVERTISEMENT_BYTES} byte limit` };
  }

  for (const key of Object.keys(input)) {
    if (FORBIDDEN_SECRET_KEYS.has(key)) {
      return { ok: false, reason: `modelGateway must not include forbidden field "${key}"` };
    }
  }

  if (input.schemaVersion !== MODEL_GATEWAY_SCHEMA_VERSION) {
    return { ok: false, reason: `Unsupported modelGateway schemaVersion` };
  }
  if (input.tier !== 'tier1') {
    return { ok: false, reason: 'Edge node advertisement tier must be "tier1"' };
  }
  if (input.nodeId !== undefined && input.nodeId !== options.nodeId) {
    return { ok: false, reason: 'modelGateway nodeId does not match authenticated node' };
  }
  if (typeof input.online !== 'boolean') {
    return { ok: false, reason: 'modelGateway online must be a boolean' };
  }

  const ttlSeconds = normalizeTtlSeconds(input.ttlSeconds);
  if (ttlSeconds === undefined) {
    return { ok: false, reason: 'modelGateway ttlSeconds must be a positive integer' };
  }

  const health = validateHealthSnapshot(input.health, now);
  if (!health.ok) {
    return { ok: false, reason: `Invalid modelGateway.health: ${health.reason}` };
  }

  if (!Array.isArray(input.models)) {
    return { ok: false, reason: 'modelGateway models must be an array' };
  }
  if (input.models.length > MAX_ADVERTISED_MODELS) {
    return { ok: false, reason: `modelGateway models exceeds ${MAX_ADVERTISED_MODELS} entries` };
  }

  const models: AdvertisedModelEntry[] = [];
  const seenIds = new Set<string>();
  for (let index = 0; index < input.models.length; index += 1) {
    const validated = validateAdvertisedModel(input.models[index], now);
    if (!validated.ok) {
      return { ok: false, reason: `Invalid modelGateway.models[${index}]: ${validated.reason}` };
    }
    if (seenIds.has(validated.value.id)) {
      continue;
    }
    seenIds.add(validated.value.id);
    models.push(validated.value);
  }

  let routeIds: string[] | undefined;
  if (input.routeIds !== undefined) {
    const validatedRouteIds = validateRouteIds(input.routeIds);
    if (!validatedRouteIds.ok) {
      return { ok: false, reason: validatedRouteIds.reason };
    }
    routeIds = validatedRouteIds.value;
  }

  const value: EdgeNodeModelCapabilityAdvertisement = {
    schemaVersion: MODEL_GATEWAY_SCHEMA_VERSION,
    tier: 'tier1',
    nodeId: options.nodeId,
    online: input.online,
    reportedAt: now.toISOString(),
    ttlSeconds,
    health: health.value,
    models,
    ...(routeIds && routeIds.length > 0 ? { routeIds } : {}),
  };
  return { ok: true, value };
}

/** True when an advertisement reports online and has not exceeded its heartbeat TTL. */
export function isModelGatewayAdvertisementFresh(
  ad: EdgeNodeModelCapabilityAdvertisement,
  now: Date = new Date(),
): boolean {
  if (!ad.online) {
    return false;
  }
  const reportedMs = Date.parse(ad.reportedAt);
  if (!Number.isFinite(reportedMs)) {
    return false;
  }
  const ttlMs = Math.max(MIN_MODEL_GATEWAY_TTL_SECONDS, Math.min(MAX_MODEL_GATEWAY_TTL_SECONDS, ad.ttlSeconds)) * 1000;
  return (now.getTime() - reportedMs) <= ttlMs;
}

/**
 * SSRF guard for Cloud-mode Tier 1 reachability: Cloud may only reach a home edge node
 * through a control-plane-verified public/tunnel/relay route, never via loopback, LAN, or
 * arbitrary private/link-local IP addresses.
 */
export function isVerifiedCloudTier1Route(route: AccessRoute, now: Date = new Date()): boolean {
  if (!VERIFIED_CLOUD_TIER1_ROUTE_KINDS.has(route.kind)) {
    return false;
  }
  if (route.health === 'unreachable') {
    return false;
  }
  if (routeUnusableReason(route, { now, remoteClient: true }) !== undefined) {
    return false;
  }
  if (!isHttpTarget(route.targetUrl)) {
    return false;
  }
  let parsed: URL;
  try {
    parsed = new URL(route.targetUrl);
  } catch {
    return false;
  }
  const hostname = parsed.hostname.toLowerCase().replace(/^\[|\]$/gu, '');
  if (!hostname || hostname === 'localhost' || hostname.endsWith('.localhost') || hostname.endsWith('.local')) {
    return false;
  }
  if (isIP(hostname) !== 0) {
    return isPublicIpAddress(hostname);
  }
  return true;
}

function validateHealthSnapshot(
  input: unknown,
  now: Date,
): { ok: true; value: ModelNodeHealthSnapshot } | { ok: false; reason: string } {
  if (!isPlainObject(input)) {
    return { ok: false, reason: 'must be a JSON object' };
  }
  if (typeof input.status !== 'string' || !HEALTH_STATUSES.has(input.status)) {
    return { ok: false, reason: 'status must be healthy, degraded, offline, or unknown' };
  }

  let latencyMs: number | undefined;
  if (input.latencyMs !== undefined) {
    if (
      typeof input.latencyMs !== 'number'
      || !Number.isFinite(input.latencyMs)
      || input.latencyMs < 0
      || input.latencyMs > MAX_HEALTH_LATENCY_MS
    ) {
      return { ok: false, reason: `latencyMs must be between 0 and ${MAX_HEALTH_LATENCY_MS}` };
    }
    latencyMs = input.latencyMs;
  }

  let circuitState: ModelCircuitState | undefined;
  if (input.circuitState !== undefined) {
    if (typeof input.circuitState !== 'string' || !CIRCUIT_STATES.has(input.circuitState)) {
      return { ok: false, reason: 'circuitState must be closed, open, or half-open' };
    }
    circuitState = input.circuitState as ModelCircuitState;
  }

  let errorCode: string | undefined;
  if (input.errorCode !== undefined) {
    if (typeof input.errorCode !== 'string' || !SAFE_ERROR_CODE_PATTERN.test(input.errorCode)) {
      return { ok: false, reason: 'errorCode must be a bounded safe identifier' };
    }
    errorCode = input.errorCode;
  }

  // Never trust a node-supplied timestamp in the future to extend freshness.
  let lastCheckedAt = now.toISOString();
  if (typeof input.lastCheckedAt === 'string') {
    const parsedMs = Date.parse(input.lastCheckedAt);
    if (Number.isFinite(parsedMs) && parsedMs <= now.getTime()) {
      lastCheckedAt = new Date(parsedMs).toISOString();
    }
  }

  return {
    ok: true,
    value: {
      status: input.status as ModelHealthStatus,
      lastCheckedAt,
      ...(latencyMs !== undefined ? { latencyMs } : {}),
      ...(circuitState !== undefined ? { circuitState } : {}),
      ...(errorCode !== undefined ? { errorCode } : {}),
    },
  };
}

function validateAdvertisedModel(
  input: unknown,
  now: Date,
): { ok: true; value: AdvertisedModelEntry } | { ok: false; reason: string } {
  if (!isPlainObject(input)) {
    return { ok: false, reason: 'must be a JSON object' };
  }
  for (const key of Object.keys(input)) {
    if (FORBIDDEN_SECRET_KEYS.has(key)) {
      return { ok: false, reason: `must not include forbidden field "${key}"` };
    }
  }

  const id = typeof input.id === 'string' ? input.id.trim() : '';
  if (!id || id.length > MAX_MODEL_ID_LENGTH || CONTROL_CHAR_PATTERN.test(id)) {
    return { ok: false, reason: `id must be a non-empty string up to ${MAX_MODEL_ID_LENGTH} chars` };
  }

  if (!Array.isArray(input.modalities) || input.modalities.length === 0) {
    return { ok: false, reason: 'modalities must be a non-empty array' };
  }
  const modalities: ModelGatewayModality[] = [];
  for (const modality of input.modalities) {
    if (typeof modality !== 'string' || !MODALITIES.has(modality)) {
      return { ok: false, reason: `unsupported modality "${String(modality)}"` };
    }
    if (!modalities.includes(modality as ModelGatewayModality)) {
      modalities.push(modality as ModelGatewayModality);
    }
  }

  let protocols: AdvertisedModelProtocol[] | undefined;
  if (input.protocols !== undefined) {
    if (!Array.isArray(input.protocols)) {
      return { ok: false, reason: 'protocols must be an array' };
    }
    protocols = [];
    for (const protocol of input.protocols) {
      if (typeof protocol !== 'string' || !PROTOCOLS.has(protocol)) {
        return { ok: false, reason: `unsupported protocol "${String(protocol)}"` };
      }
      if (!protocols.includes(protocol as AdvertisedModelProtocol)) {
        protocols.push(protocol as AdvertisedModelProtocol);
      }
    }
  }

  let embeddingDimensions: number | undefined;
  if (input.embeddingDimensions !== undefined) {
    if (typeof input.embeddingDimensions !== 'number' || !Number.isInteger(input.embeddingDimensions) || input.embeddingDimensions <= 0) {
      return { ok: false, reason: 'embeddingDimensions must be a positive integer' };
    }
    embeddingDimensions = input.embeddingDimensions;
  }

  let contextWindow: number | undefined;
  if (input.contextWindow !== undefined) {
    if (typeof input.contextWindow !== 'number' || !Number.isInteger(input.contextWindow) || input.contextWindow <= 0) {
      return { ok: false, reason: 'contextWindow must be a positive integer' };
    }
    contextWindow = input.contextWindow;
  }

  let licenseClass: ModelRuntimeLicenseClass | undefined;
  if (input.licenseClass !== undefined) {
    if (typeof input.licenseClass !== 'string' || !LICENSE_CLASSES.has(input.licenseClass)) {
      return { ok: false, reason: 'licenseClass is invalid' };
    }
    licenseClass = input.licenseClass as ModelRuntimeLicenseClass;
  }

  let isolationMode: ModelIsolationMode | undefined;
  if (input.isolationMode !== undefined) {
    if (typeof input.isolationMode !== 'string' || !ISOLATION_MODES.has(input.isolationMode)) {
      return { ok: false, reason: 'isolationMode is invalid' };
    }
    isolationMode = input.isolationMode as ModelIsolationMode;
  }

  let health: ModelNodeHealthSnapshot | undefined;
  if (input.health !== undefined) {
    const validatedHealth = validateHealthSnapshot(input.health, now);
    if (!validatedHealth.ok) {
      return { ok: false, reason: `health ${validatedHealth.reason}` };
    }
    health = validatedHealth.value;
  }

  return {
    ok: true,
    value: {
      id,
      modalities,
      ...(protocols && protocols.length > 0 ? { protocols } : {}),
      ...(embeddingDimensions !== undefined ? { embeddingDimensions } : {}),
      ...(contextWindow !== undefined ? { contextWindow } : {}),
      ...(licenseClass !== undefined ? { licenseClass } : {}),
      ...(isolationMode !== undefined ? { isolationMode } : {}),
      ...(health !== undefined ? { health } : {}),
    },
  };
}

function validateRouteIds(
  input: unknown,
): { ok: true; value: string[] } | { ok: false; reason: string } {
  if (!Array.isArray(input)) {
    return { ok: false, reason: 'modelGateway routeIds must be an array' };
  }
  if (input.length > MAX_ROUTE_IDS) {
    return { ok: false, reason: `modelGateway routeIds exceeds ${MAX_ROUTE_IDS} entries` };
  }
  const result: string[] = [];
  for (const item of input) {
    if (typeof item !== 'string') {
      return { ok: false, reason: 'modelGateway routeIds entries must be strings' };
    }
    const trimmed = item.trim();
    if (!trimmed || trimmed.length > MAX_ROUTE_ID_LENGTH || !SAFE_ROUTE_ID_PATTERN.test(trimmed)) {
      return { ok: false, reason: 'modelGateway routeIds must contain only logical route identifiers' };
    }
    if (trimmed.includes('://') || isIP(trimmed.replace(/^\[|\]$/gu, '')) !== 0) {
      return { ok: false, reason: 'modelGateway routeIds must not contain URLs or raw IP addresses' };
    }
    if (!result.includes(trimmed)) {
      result.push(trimmed);
    }
  }
  return { ok: true, value: result };
}

function normalizeTtlSeconds(value: unknown): number | undefined {
  if (value === undefined) {
    return DEFAULT_MODEL_GATEWAY_TTL_SECONDS;
  }
  if (typeof value !== 'number' || !Number.isFinite(value) || !Number.isInteger(value) || value <= 0) {
    return undefined;
  }
  return Math.max(MIN_MODEL_GATEWAY_TTL_SECONDS, Math.min(MAX_MODEL_GATEWAY_TTL_SECONDS, value));
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}
