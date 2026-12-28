import type { GatewayModelProjection, GatewayModelRoutingSummary } from '../routing/ModelRouter';
import type { GatewayModelProtocol } from '../types';

export interface GatewayModelProjectionOptions {
  /** An operator-owned catalog cannot delegate ownership to its upstream payload. */
  ownerOverride?: string;
  fallbackOwner?: string;
}

const CAPABILITY_KEYS = [
  'toolCalls', 'parallelToolCalls', 'reasoningEffort', 'imageInput',
  'promptCaching', 'embedding', 'fast', 'audioTranscriptions', 'audioSpeech',
] as const;
const PROTOCOLS = new Set<string>([
  'chatCompletions', 'responses', 'anthropic', 'audioTranscriptions', 'audioSpeech',
]);
const ROUTING_TIERS = new Set<string>(['tier0', 'tier1', 'tier2']);
const ROUTING_HEALTH = new Set<string>(['healthy', 'degraded', 'offline', 'unknown']);
const ROUTING_ISOLATION_MODES = new Set<string>(['in-process', 'external-http-sidecar', 'remote-api']);

export function gatewayModelIdentity(model: Pick<GatewayModelProjection, 'id' | 'owned_by'>): string {
  return JSON.stringify([model.owned_by, model.id]);
}

/** Projects the public /v1/models contract; raw upstream objects never escape. */
export function parseGatewayModelList(payload: unknown, options: GatewayModelProjectionOptions = {}): GatewayModelProjection[] {
  const record = objectRecord(payload);
  const data = record?.data;
  if (!Array.isArray(data)) return [];
  const models: GatewayModelProjection[] = [];
  const seen = new Set<string>();
  for (const item of data) {
    const model = projectGatewayModel(item, options);
    if (!model) continue;
    const key = gatewayModelIdentity(model);
    if (seen.has(key)) continue;
    seen.add(key);
    models.push(model);
  }
  return models;
}

export function projectGatewayModel(item: unknown, options: GatewayModelProjectionOptions = {}): GatewayModelProjection | undefined {
  const record = objectRecord(item);
  const id = stringValue(record?.id);
  if (!record || !id) return undefined;
  const projection: GatewayModelProjection = {
    id,
    object: 'model',
    owned_by: options.ownerOverride ?? stringValue(record.owned_by) ?? options.fallbackOwner ?? 'cloud',
  };
  if (typeof record.context_window === 'number' && Number.isFinite(record.context_window) && record.context_window > 0) {
    projection.context_window = record.context_window;
  }
  const capabilities = objectRecord(record.capabilities);
  if (capabilities) {
    const filtered = Object.fromEntries(CAPABILITY_KEYS.flatMap((key) =>
      typeof capabilities[key] === 'boolean' ? [[key, capabilities[key]]] : []));
    if (Object.keys(filtered).length) projection.capabilities = filtered;
  }
  if (Array.isArray(record.protocols)) {
    projection.protocols = record.protocols.filter((value): value is GatewayModelProtocol =>
      typeof value === 'string' && PROTOCOLS.has(value));
  }
  if (record.custom === true) projection.custom = true;
  const displayName = stringValue(record.display_name);
  if (displayName) projection.display_name = displayName;
  const modalities = objectRecord(record.modalities);
  if (modalities) {
    const input = stringArray(modalities.input);
    const output = stringArray(modalities.output);
    if (input || output) projection.modalities = { ...(input ? { input } : {}), ...(output ? { output } : {}) };
  }
  const customCapabilities = stringArray(record.custom_capabilities);
  if (customCapabilities) projection.custom_capabilities = customCapabilities;
  const routing = projectRoutingSummary(record.xpod_routing);
  if (routing) projection.xpod_routing = routing;
  return projection;
}

function projectRoutingSummary(value: unknown): GatewayModelRoutingSummary | undefined {
  const record = objectRecord(value);
  if (!record) return undefined;
  if (typeof record.tier !== 'string' || !ROUTING_TIERS.has(record.tier)) return undefined;
  if (typeof record.online !== 'boolean') return undefined;
  const summary: GatewayModelRoutingSummary = {
    tier: record.tier as GatewayModelRoutingSummary['tier'],
    online: record.online,
  };
  if (typeof record.health === 'string' && ROUTING_HEALTH.has(record.health)) {
    summary.health = record.health as GatewayModelRoutingSummary['health'];
  }
  if (typeof record.latency_ms === 'number' && Number.isFinite(record.latency_ms) && record.latency_ms >= 0) {
    summary.latency_ms = record.latency_ms;
  }
  const nodeId = stringValue(record.node_id);
  if (nodeId) {
    summary.node_id = nodeId;
  }
  if (typeof record.isolation_mode === 'string' && ROUTING_ISOLATION_MODES.has(record.isolation_mode)) {
    summary.isolation_mode = record.isolation_mode as GatewayModelRoutingSummary['isolation_mode'];
  }
  return summary;
}

function objectRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}
function stringValue(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}
function stringArray(value: unknown): string[] | undefined {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : undefined;
}
