import { createHash } from 'node:crypto';

import type { GatewayDecisionProtocol, GatewayProtocol } from '../types';
import {
  normalizeRuntimeBaseUrl,
  type ProviderRuntimeCredential,
} from '../providers/ProviderRuntimeAdapter';
import {
  credentialOfferingBoundary,
  normalizeProviderId,
  offeringAcceptsAuthMode,
  type ProviderAuthMode,
  type ProviderDescriptor,
  type ProviderOfferingDescriptor,
  type ProviderProductDescriptor,
} from '../providers/ProviderRegistry';

/**
 * What routing can prove about one connection's billing/authority boundary.
 *
 * - `unmodeled`: the catalog has no product for this provider, so there is no
 *   offering axis; the endpoint identity alone decides interchangeability.
 * - `unresolved`: a modeled product whose offering (or effective endpoint)
 *   cannot be proven. Callers must fail closed: never rotate onto, or fail over
 *   to, a connection whose boundary is only a guess.
 * - `scope`: one canonical opaque scope string. Two connections may stand in
 *   for each other only when their scopes are equal.
 */
export type CredentialRoutingBoundary =
  | { kind: 'unmodeled' }
  | { kind: 'unresolved'; facet: 'offering' | 'endpoint' }
  | { kind: 'scope'; scope: string };

export interface CredentialRoutingCredential {
  provider: string;
  authMode: ProviderAuthMode;
  offeringId?: string | undefined;
  metadata?: Record<string, unknown> | undefined;
  /** Stored explicit runtime configuration; wins over everything in metadata. */
  runtimeCredential?: ProviderRuntimeCredential | undefined;
}

/**
 * The runtime configuration a stored credential carries in its metadata.
 *
 * Pod metadata may nest a runtime configuration and also repeat a few fields at
 * the top level. The top-level field is the later write, so it overrides the
 * nested value; that precedence is the same one the provider runtime sees.
 */
export function runtimeCredentialFromMetadata(
  metadata: Record<string, unknown> | undefined,
): ProviderRuntimeCredential | undefined {
  const runtime = metadata?.runtimeCredential;
  const runtimeCredential = runtime && typeof runtime === 'object' && !Array.isArray(runtime)
    ? runtime as ProviderRuntimeCredential
    : {};
  const credential: ProviderRuntimeCredential = {
    ...runtimeCredential,
    ...stringMetadataFields(metadata, ['baseUrl', 'keyType', 'proxy', 'region', 'workspaceId']),
  };
  const compatibility = stringMetadata(metadata, 'compatibility');
  if (compatibility === 'auto' || compatibility === 'openai' || compatibility === 'anthropic') {
    credential.compatibility = compatibility;
  }
  if (!credential.proxy) {
    const proxyUrl = stringMetadata(metadata, 'proxyUrl');
    if (proxyUrl) credential.proxy = proxyUrl;
  }
  return Object.keys(credential).length > 0 ? credential : undefined;
}

/**
 * The runtime configuration that is actually dispatched, in the existing
 * precedence order: the offering's declared endpoint first, then the Pod's
 * metadata, then the stored explicit runtime credential.
 */
export function mergeRuntimeCredential(input: {
  metadata?: Record<string, unknown> | undefined;
  stored?: ProviderRuntimeCredential | undefined;
  offering?: ProviderRuntimeCredential | undefined;
}): ProviderRuntimeCredential | undefined {
  const metadataCredential = runtimeCredentialFromMetadata(input.metadata);
  const configured = !metadataCredential
    ? input.stored
    : !input.stored
      ? metadataCredential
      : {
          ...metadataCredential,
          ...input.stored,
        };
  const offeringCredential = input.offering;
  return !configured
    ? offeringCredential
    : !offeringCredential
      ? configured
      : {
          ...offeringCredential,
          ...configured,
        };
}

/**
 * The offering whose declared endpoint a dispatch resolves against.
 *
 * This reproduces the historical selection order exactly (declared, standard
 * for the auth mode, unique runtime match, product id, any runtime match), so
 * the endpoint a connection is scoped by is the endpoint it would be sent to.
 * The strict `credentialOfferingBoundary` still decides whether that offering is
 * provably its *billing* scope; dispatch may resolve an offering for a row whose
 * billing scope stays unresolved, and such a row never pools.
 */
export function resolveDispatchOffering(
  product: ProviderProductDescriptor | undefined,
  credential: Pick<CredentialRoutingCredential, 'provider' | 'authMode' | 'offeringId'>,
): { offering?: ProviderOfferingDescriptor; incompatibleOffering: boolean } {
  if (!product) return { incompatibleOffering: false };
  const credentialProviderId = normalizeProviderId(credential.provider);
  const explicitOffering = credential.offeringId
    ? product.offerings.find((candidate) =>
      normalizeProviderId(candidate.id) === normalizeProviderId(credential.offeringId!))
    : undefined;
  if (credential.offeringId && (!explicitOffering || !offeringAcceptsAuthMode(explicitOffering, credential.authMode))) {
    return { incompatibleOffering: true };
  }
  const standardOffering = credentialProviderId === normalizeProviderId(product.id)
    ? product.offerings.find((candidate) =>
      candidate.kind === (credential.authMode === 'apiKey' || credential.authMode === 'browserAssistedApiKey'
        ? 'api-platform'
        : credential.authMode === 'local' || credential.authMode === 'connectUnsupported'
          ? 'local'
          : 'oauth-subscription')
      && offeringAcceptsAuthMode(candidate, credential.authMode))
    : undefined;
  const offering = explicitOffering
    ?? standardOffering
    ?? product.offerings.find((candidate) =>
      offeringAcceptsAuthMode(candidate, credential.authMode)
      && candidate.runtimeProviderIds.some((runtimeProviderId) =>
        normalizeProviderId(runtimeProviderId) === credentialProviderId))
    ?? product.offerings.find((candidate) =>
      offeringAcceptsAuthMode(candidate, credential.authMode)
      && normalizeProviderId(product.id) === credentialProviderId)
    ?? product.offerings.find((candidate) =>
      candidate.runtimeProviderIds.some((runtimeProviderId) =>
        normalizeProviderId(runtimeProviderId) === credentialProviderId));
  return { offering, incompatibleOffering: false };
}

/**
 * The runtime credential an offering contributes for one protocol: its declared
 * endpoint plus the key type that endpoint implies.
 */
export function offeringRuntimeCredential(
  offering: ProviderOfferingDescriptor | undefined,
  protocol: GatewayProtocol | GatewayDecisionProtocol,
): ProviderRuntimeCredential | undefined {
  if (protocol === 'decisions') {
    const decisionCapability = offering?.upstream.find(
      (candidate) => candidate.capability === 'inference' && candidate.protocol === 'decisions',
    );
    const baseUrl = typeof decisionCapability?.options?.baseUrl === 'string'
      ? decisionCapability.options.baseUrl
      : undefined;
    if (!baseUrl) {
      return undefined;
    }
    const wireFormat = decisionCapability?.options?.wireFormat;
    return {
      baseUrl,
      ...(wireFormat === 'decisions' || wireFormat === 'systemone'
        ? { metadata: { wireFormat } }
        : {}),
    };
  }
  const isLegacyCodingPlan = offering?.id === 'coding-plan';
  const endpointProtocol = isLegacyCodingPlan ? 'anthropic' : protocol;
  const endpoint = offering?.endpoints.find((candidate) => candidate.protocol === endpointProtocol);
  if (!endpoint) {
    return undefined;
  }
  return {
    baseUrl: endpoint.baseUrl,
    // Messages endpoints carry their protocol even when a Pod only stores
    // the offering ID. Explicit compatibility still wins during the merge.
    ...(endpoint.protocol === 'anthropic' ? { compatibility: 'anthropic' } : {}),
    ...(endpoint.region ? { region: endpoint.region } : {}),
    ...(endpoint.supportsDeveloperMessages !== undefined
      ? { supportsDeveloperMessages: endpoint.supportsDeveloperMessages }
      : {}),
    ...(isLegacyCodingPlan ? { keyType: 'codingPlan' } : {}),
    ...(offering?.kind === 'token-plan' && !isLegacyCodingPlan ? { keyType: 'tokenPlan' } : {}),
  };
}

/**
 * The canonical billing/authority boundary of one connection.
 *
 * Both initial equal-priority rotation and transient-failure replacement use
 * this function, so there is exactly one definition of "these two connections
 * may stand in for each other": the same provable catalog offering **and** the
 * same effective authorized upstream destination. The endpoint is derived from
 * the runtime configuration the dispatcher would actually use for `protocol`,
 * including the stored explicit runtime credential, not merely
 * `metadata.baseUrl`. Passing the protocol the request will actually dispatch is
 * required: one offering can declare a different endpoint per protocol (Messages
 * vs Chat vs Responses), and an override equal to another protocol's endpoint
 * must not look interchangeable. A URL, credential, or proxy value never appears
 * in the result - the endpoint facet is an opaque digest - so the scope is safe
 * to use in cache/rotation keys.
 *
 * `protocol` is optional only for callers that resolve a connection without
 * dispatching it (provenance, model visibility). Those callers get the
 * conservative all-protocol identity: the whole declared endpoint set plus any
 * explicit override, so an override that would change just one protocol can
 * never be treated as equivalent. They are never narrowed to Chat.
 */
export function credentialRoutingScope(input: {
  product: ProviderProductDescriptor | undefined;
  provider: ProviderDescriptor | undefined;
  credential: CredentialRoutingCredential;
  /** Protocol the caller will dispatch with; omitted means "any protocol". */
  protocol?: GatewayProtocol | GatewayDecisionProtocol | undefined;
}): CredentialRoutingBoundary {
  const { product, provider, credential } = input;
  const boundary = credentialOfferingBoundary(product, {
    provider: credential.provider,
    authMode: credential.authMode,
    offeringId: credential.offeringId,
  });

  if (boundary.kind === 'unresolved') {
    // A modeled product whose offering is contradictory or ambiguous has no
    // billing scope to preserve; the endpoint cannot repair that.
    return { kind: 'unresolved', facet: 'offering' };
  }
  const dispatch = resolveDispatchOffering(product, credential);
  const endpoint = effectiveEndpointIdentity({
    credential,
    provider,
    offering: dispatch.offering,
    protocol: input.protocol,
  });
  if (!endpoint) {
    return { kind: 'unresolved', facet: 'endpoint' };
  }
  if (boundary.kind === 'unmodeled') {
    // No catalog axis: only the destination itself can prove interchangeability.
    return { kind: 'scope', scope: `unmodeled:${endpoint}` };
  }
  return { kind: 'scope', scope: `${boundary.scope}|${endpoint}` };
}

/** Whether two connections may replace/rotate with each other. */
export function sameCredentialRoutingScope(
  left: CredentialRoutingBoundary,
  right: CredentialRoutingBoundary,
): boolean {
  return left.kind === 'scope' && right.kind === 'scope' && left.scope === right.scope;
}

/**
 * The effective authorized destination for the protocol the caller will
 * dispatch.
 *
 * With a known protocol the identity is the one endpoint the adapter would use:
 * the stored/nested/top-level override when present, otherwise the offering
 * endpoint for *that* protocol (via the same `offeringRuntimeCredential` the
 * dispatcher calls, so the legacy Coding Plan Messages endpoint and every other
 * provider-specific endpoint rule stay shared). A connection with neither is
 * marked as "adapter default" rather than guessed as the provider URL, because
 * that default is identical for two connections of the same offering and
 * therefore still interchangeable - while an override can never collide with it.
 *
 * Without a known protocol there is no single dispatch destination to prove, so
 * the identity is the whole declared endpoint set plus any explicit override.
 * That is conservative by construction: an override equal to one protocol's
 * endpoint cannot masquerade as interchangeability with a peer that has no
 * override, while two peers of the same offering still match.
 */
function effectiveEndpointIdentity(input: {
  credential: CredentialRoutingCredential;
  provider: ProviderDescriptor | undefined;
  offering: ProviderOfferingDescriptor | undefined;
  protocol: GatewayProtocol | GatewayDecisionProtocol | undefined;
}): string | undefined {
  const offeringCredential = input.offering && input.protocol
    ? offeringRuntimeCredential(input.offering, input.protocol)
    : undefined;
  const merged = mergeRuntimeCredential({
    metadata: input.credential.metadata,
    stored: input.credential.runtimeCredential,
    offering: offeringCredential,
  });
  const configuredBaseUrl = merged?.baseUrl ? normalizeEndpoint(merged.baseUrl) : undefined;
  if (merged?.baseUrl && configuredBaseUrl === undefined) {
    return undefined;
  }
  const capability = {
    region: merged?.region,
    workspaceId: merged?.workspaceId,
    // The key type selects the adapter's credential/endpoint contract (Bailian
    // dispatches a different endpoint family for a coding plan). A pinned value
    // is part of the effective capability, so it cannot be pooled across.
    keyType: merged?.keyType,
    supportsDeveloperMessages: merged?.supportsDeveloperMessages,
    // Custom connections dispatch through a protocol-compatible adapter; a
    // pinned compatibility is a different capability even at the same URL.
    compatibility: merged?.compatibility === 'anthropic' || merged?.compatibility === 'openai'
      ? merged.compatibility
      : 'auto',
  };
  const providerDefault = input.provider ? normalizeEndpoint(input.provider.defaultBaseUrl) : undefined;
  if (input.protocol) {
    // `mergeRuntimeCredential` already layered the protocol's offering endpoint
    // under the metadata/stored overrides, so this is the exact dispatch base.
    if (configuredBaseUrl) {
      return digest({ baseUrl: configuredBaseUrl, ...capability });
    }
    // No override and no declared endpoint for this protocol. A modeled offering
    // dispatches its own adapter default, which two connections of that offering
    // share; an unmodeled provider dispatches its registered provider default.
    const adapterDefault = providerDefault
      ?? (input.offering ? `offering:${input.offering.id}` : undefined);
    return adapterDefault ? digest({ adapterDefault, ...capability }) : undefined;
  }
  const declared = (input.offering?.endpoints ?? [])
    .map((endpoint) => normalizeEndpoint(endpoint.baseUrl))
    .filter((endpoint): endpoint is string => endpoint !== undefined)
    .sort();
  if (!configuredBaseUrl && declared.length === 0 && !providerDefault) {
    return undefined;
  }
  return digest({
    // `null` means "no explicit override": dispatch then picks a protocol endpoint.
    baseUrl: configuredBaseUrl ?? null,
    endpoints: declared,
    providerDefault,
    ...capability,
  });
}

function normalizeEndpoint(value: string): string | undefined {
  try {
    return normalizeRuntimeBaseUrl(value);
  } catch {
    return undefined;
  }
}

function digest(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

function stringMetadata(metadata: Record<string, unknown> | undefined, key: string): string | undefined {
  const value = metadata?.[key];
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function stringMetadataFields(
  metadata: Record<string, unknown> | undefined,
  keys: Array<'baseUrl' | 'keyType' | 'proxy' | 'region' | 'workspaceId'>,
): ProviderRuntimeCredential {
  const result: ProviderRuntimeCredential = {};
  for (const key of keys) {
    const value = stringMetadata(metadata, key);
    if (value) {
      result[key] = value;
    }
  }
  return result;
}
