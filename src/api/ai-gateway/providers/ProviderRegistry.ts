import type { GatewayModelProtocol, GatewayProtocol } from '../types';
import { DEFAULT_EMBEDDING_MODEL_ID } from '../../../ai/service/defaultEmbeddingProfile';
import {
  API_KEY_METHOD,
  CUSTOM_DEFAULT_OFFERINGS,
  OPENCODE_GO_USAGE_URL,
  DEFAULT_PROVIDER_OFFERINGS,
  PROVIDER_OFFERINGS,
  PROVIDER_LABELS,
} from '@undefineds.co/ai-connections-runtime/provider-catalog';
import type { AiConnectionsProvider, AiProviderAuthorizationMethod, AiProviderOffering } from '@undefineds.co/ai-connections-runtime/client';
import {
  SUBSCRIPTION_AUTHORIZATION_BINDINGS,
  admittedSubscriptionMethods,
  evaluateSubscriptionAdmission,
  offeringDispatchFor,
  subscriptionAdmissionDeclaration,
  subscriptionAdmissionFor,
  subscriptionAuthorizationMethods,
  type OfferingAdmissionDecision,
  type OfferingAuthorizationMethod,
  type OfferingAuthorizationMethodId,
  type OfferingDispatchDecision,
  type OfferingDispatchEvidence,
  type SubscriptionDeployment,
  type SubscriptionWorkload,
} from './OfferingAuthorization';

// The declared subscription entries, in product order. Kept next to the
// projection so an undeclared binding (an existing, independent path) can only
// ever re-publish entries the declaration vocabulary already defines.
const SUBSCRIPTION_DISPLAY_METHODS: readonly OfferingAuthorizationMethodId[] = [
  'browser-oauth',
  'device-code',
  'local-session-import',
];

export type ProviderId = 'openai' | 'anthropic' | 'kimi' | 'bailian' | 'deepseek' | string;
export type ProviderProductId = 'openai' | 'anthropic' | 'kimi' | 'bailian' | 'deepseek' | string;
export type ProviderAuthMode = 'browserAssistedApiKey' | 'authorizationCodeOAuth' | 'deviceCodeOAuth' | 'apiKey' | 'local' | 'connectUnsupported';
export type ProviderConnectMode = 'browserAssistedApiKey' | 'authorizationCodeOAuth' | 'deviceCodeOAuth' | 'connectUnsupported';
export type OfferingAuthMode = 'oauth' | 'deviceCode' | 'apiKey' | 'local';
export type ProviderOfferingKind =
  | 'oauth-subscription'
  | 'api-platform'
  | 'token-plan'
  | 'local';
export type ProviderOfferingLifecycle = 'active' | 'legacy' | 'unavailable';

export type ProviderAuthCapabilityProtocol =
  | 'api-key'
  | 'subscription-key'
  | 'local-none'
  | 'oauth-device-code'
  | 'oauth-authorization-code';

export interface ProviderAuthCapabilityDescriptor {
  protocol: ProviderAuthCapabilityProtocol;
}

export type ProviderUpstreamCapability = 'models' | 'inference' | 'quota' | 'balance';

export interface ProviderUpstreamCapabilityDescriptor {
  capability: ProviderUpstreamCapability;
  protocol: string;
  options?: Record<string, unknown>;
}

export interface ProviderOfferingEndpointDescriptor {
  protocol: GatewayProtocol;
  baseUrl: string;
  region?: string;
  supportsDeveloperMessages?: boolean;
}

export type ProviderModelDiscoveryStrategy = 'openaiCompatible' | 'anthropic' | 'unsupported';
export type ProviderQuotaStrategy = 'providerApi' | 'subscription' | 'console' | 'unsupported';

export interface ProviderOfferingModelDiscoveryDescriptor {
  strategy: ProviderModelDiscoveryStrategy;
  path: string;
  baseUrl?: string;
  endpointProtocol: GatewayProtocol;
}

export interface ProviderOfferingQuotaDescriptor {
  strategy: ProviderQuotaStrategy;
  url: string;
}

export interface ProviderOfferingDescriptor {
  id: string;
  credentialMigrationFrom?: string[];
  runtimeProviderIds: string[];
  label: string;
  productLabel: string;
  kind: ProviderOfferingKind;
  authModes: OfferingAuthMode[];
  auth: ProviderAuthCapabilityDescriptor[];
  upstream: ProviderUpstreamCapabilityDescriptor[];
  endpoints: ProviderOfferingEndpointDescriptor[];
  credentialPrefixHints: string[];
  consoleUrl: string;
  subscriptionUrl: string;
  modelDiscovery: ProviderOfferingModelDiscoveryDescriptor;
  quota: ProviderOfferingQuotaDescriptor;
  usagePolicyUrl: string;
  workloads?: AiProviderOffering['workloads'];
  region: string;
  lifecycle: ProviderOfferingLifecycle;
  oauthIntegrationId?: string;
  authorizationMethods?: OfferingAuthorizationMethod[];
  /**
   * Program-side subscription admission for this offering in this deployment.
   * Present only where the build ships a declaration; absent means the offering
   * is not a subscription admission path at all (ordinary API keys, local
   * services, custom endpoints). Consumers gate on `status`, never re-derive it.
   */
  admission?: OfferingAdmissionDecision;
}

export interface ProviderProductDescriptor {
  id: ProviderProductId;
  label: string;
  offerings: ProviderOfferingDescriptor[];
}

export interface ProviderConnectCapability {
  mode: ProviderConnectMode;
  label: string;
  apiKeyManagementSupported: boolean;
  configured?: boolean;
  experimental?: boolean;
  requiresAuthenticatedManagementApi?: boolean;
  publicCallbackSupported?: boolean;
  remoteRevocationSupported?: boolean;
  notes?: string[];
}

export interface ProviderCapabilities {
  toolCalls?: boolean;
  parallelToolCalls?: boolean;
  reasoningEffort?: boolean;
  imageInput?: boolean;
  promptCaching?: boolean;
  /**
   * Catalog marker for embedding models. This provider catalog is the single
   * authority for the embedding models a deployment provides, so a model only
   * becomes embeddable by being registered here (or merged from models.dev with
   * this capability already set). User-declared custom models cannot add it.
   */
  embedding?: boolean;
  /**
   * Curated fast-tier marker.
   *
   * Neither this catalog nor models.dev carries latency data, so "fast" is a
   * published judgement about a model's tier rather than a measurement. It is
   * surfaced to clients as the `fast` capability token.
   */
  fast?: boolean;
  audioTranscriptions?: boolean;
  audioSpeech?: boolean;
  /**
   * Catalog marker for decision/systemone models served via `POST /v1/decisions`.
   */
  decision?: boolean;
}

/**
 * One row per managed provider: every vocabulary that names it.
 *
 * Pod AI config, credentials and the default embedding profile name providers in
 * their own vocabulary (`dashscope`, `qwen`, `moonshot`, ...), while the gateway
 * catalog names the product (`bailian`, `kimi`, ...), and the catalogs we
 * project from name it again (`qwen`, `alibaba-cn`, `moonshotai`, `zhipuai`).
 * Keeping all of that in one block means every model-policy check compares
 * against one provider identity instead of each caller inventing its own
 * aliases, and adding a provider cannot leave one of the parallel translations
 * behind.
 */
export interface ManagedProviderVocabulary {
  /** Canonical gateway catalog provider id. */
  readonly id: string;
  /**
   * Runtime vocabularies that resolve to `id`. The id itself is always an
   * accepted spelling and does not need to be repeated here.
   */
  readonly runtimeIds: readonly string[];
  /**
   * Slug of the same provider in the bundled `@undefineds.co/models` discovery
   * catalog. Defaults to `id` when the two agree.
   */
  readonly discoverySlug?: string;
  /** Provider id in models.dev. Absent when models.dev does not carry the provider. */
  readonly modelsDevId?: string;
}

export const MANAGED_PROVIDER_VOCABULARY: readonly ManagedProviderVocabulary[] = [
  { id: 'openai', runtimeIds: [ 'codex' ], modelsDevId: 'openai' },
  { id: 'anthropic', runtimeIds: [ 'claude' ], modelsDevId: 'anthropic' },
  { id: 'kimi', runtimeIds: [ 'moonshot', 'moonshotai' ], discoverySlug: 'moonshot', modelsDevId: 'moonshotai' },
  {
    id: 'bailian',
    runtimeIds: [ 'dashscope', 'dashscope-cn', 'dashscope-intl', 'qwen', 'alibaba' ],
    discoverySlug: 'qwen',
    modelsDevId: 'alibaba-cn',
  },
  { id: 'deepseek', runtimeIds: [], modelsDevId: 'deepseek' },
  { id: 'zhipu', runtimeIds: [ 'zhipuai', 'bigmodel', 'glm' ], modelsDevId: 'zhipuai' },
  { id: 'ollama', runtimeIds: [] },
];

/**
 * Runtime vocabulary to canonical provider id, derived from
 * `MANAGED_PROVIDER_VOCABULARY`.
 *
 * `ProviderRegistry.resolveManagedProviderId` is the translation entry point:
 * it validates the canonical id against the registered catalog, which a raw
 * table lookup cannot do.
 */
export const MANAGED_PROVIDER_ALIASES: Record<string, string> = Object.fromEntries(
  MANAGED_PROVIDER_VOCABULARY.flatMap((provider) =>
    [ provider.id, ...provider.runtimeIds ].map((runtimeId) => [ runtimeId, provider.id ])),
);

/** Discovery-catalog slug of a gateway catalog provider id (identity when undeclared). */
export function discoveryProviderSlug(providerId: string): string {
  return managedProviderVocabulary(providerId)?.discoverySlug ?? providerId;
}

/** models.dev provider ids keyed by gateway catalog provider id, derived from the vocabulary block. */
export const XPOD_PROVIDER_TO_MODELS_DEV: Record<string, string> = Object.fromEntries(
  MANAGED_PROVIDER_VOCABULARY.flatMap((provider) =>
    provider.modelsDevId ? [[ provider.id, provider.modelsDevId ]] : []),
);

function managedProviderVocabulary(providerId: string): ManagedProviderVocabulary | undefined {
  const canonical = MANAGED_PROVIDER_ALIASES[normalizeProviderId(providerId)] ?? normalizeProviderId(providerId);
  return MANAGED_PROVIDER_VOCABULARY.find((provider) => provider.id === canonical);
}

export interface ProviderModelDescriptor {
  id: string;
  aliases?: string[];
  contextWindow?: number;
  inputModalities?: string[];
  capabilities?: ProviderCapabilities;
  protocols?: GatewayModelProtocol[];
  metadata?: Record<string, unknown>;
}

export interface ProviderDescriptor {
  /** Trusted operator declaration; never read from a user's Pod. */
  deploymentManaged?: boolean;
  runtimeProtocol?: 'openai-compatible';
  id: ProviderId;
  label: string;
  authModes: ProviderAuthMode[];
  connect?: ProviderConnectCapability;
  protocols: GatewayProtocol[];
  defaultBaseUrl: string;
  safeBaseUrls: string[];
  capabilities: ProviderCapabilities;
  models: ProviderModelDescriptor[];
}

export interface ModelAliasTarget {
  provider: ProviderId;
  model: string;
}

export interface ProviderRegistryOptions {
  aliases?: Record<string, ModelAliasTarget>;
  connect?: Partial<Record<string, Partial<ProviderConnectCapability>>>;
  products?: ProviderProductDescriptor[];
  deploymentBaseUrls?: Readonly<Partial<Record<string, string>>>;
}

const RESERVED_DISCOVERY_METADATA_KEYS = new Set([
  'baseUrl',
  'base_url',
  'endpoint',
  'providerEndpoint',
  'provider_endpoint',
  'url',
]);

export class ProviderRegistry {
  private readonly providers = new Map<string, ProviderDescriptor>();
  private readonly aliases = new Map<string, ModelAliasTarget>();
  private readonly deploymentEndpoints = new Map<string, { defaultBaseUrl: string; baseUrl: string }>();
  private readonly products = new Map<string, ProviderProductDescriptor>();
  private readonly productByRuntimeProvider = new Map<string, ProviderProductDescriptor>();

  public constructor(providers: ProviderDescriptor[], options: ProviderRegistryOptions = {}) {
    for (const descriptor of providers) {
      const id = normalizeProviderId(descriptor.id);
      const baseUrl = options.deploymentBaseUrls?.[id];
      if (baseUrl) {
        this.deploymentEndpoints.set(id, { defaultBaseUrl: descriptor.defaultBaseUrl, baseUrl });
      }
      const provider = baseUrl ? { ...descriptor, defaultBaseUrl: baseUrl, safeBaseUrls: [baseUrl] } : descriptor;
      const connectOverride = options.connect?.[id];
      this.register(connectOverride && provider.connect ? {
        ...provider,
        connect: {
          ...provider.connect,
          ...connectOverride,
          notes: [
            ...provider.connect.notes ?? [],
            ...connectOverride.notes ?? [],
          ],
        },
      } : provider);
    }
    for (const product of options.products ?? DEFAULT_PROVIDER_PRODUCT_DESCRIPTORS) {
      const normalizedProduct = freezeProviderProductDescriptor(product);
      validateProviderProductDescriptor(normalizedProduct);
      this.products.set(normalizeProviderId(normalizedProduct.id), normalizedProduct);
      for (const offering of normalizedProduct.offerings) {
        for (const runtimeProviderId of offering.runtimeProviderIds) {
          this.productByRuntimeProvider.set(normalizeProviderId(runtimeProviderId), normalizedProduct);
        }
      }
    }
    for (const [alias, target] of Object.entries(options.aliases ?? {})) {
      this.aliases.set(normalizeKey(alias), {
        provider: normalizeProviderId(target.provider),
        model: target.model,
      });
    }
  }

  public register(provider: ProviderDescriptor): void {
    const normalized = normalizeProviderId(provider.id);
    this.providers.set(normalized, freezeProviderDescriptor({
      ...provider,
      id: normalized,
      authModes: Array.from(new Set(provider.authModes)),
      protocols: Array.from(new Set(provider.protocols)),
      safeBaseUrls: Array.from(new Set(provider.safeBaseUrls)),
      models: provider.models.map((model) => normalizeModelDescriptor(model, provider)),
    }));
  }

  public getProvider(provider: string): ProviderDescriptor | undefined {
    return this.providers.get(normalizeProviderId(provider));
  }

  public requireProvider(provider: string): ProviderDescriptor {
    const descriptor = this.getProvider(provider);
    if (!descriptor) {
      throw new Error(`Unknown AI provider "${provider}"`);
    }
    return descriptor;
  }

  public listProviders(): ProviderDescriptor[] {
    return Array.from(this.providers.values());
  }

  /**
   * Resolve a runtime provider vocabulary entry to the catalog provider that
   * owns it. Unknown providers stay unresolved so a deployment can never treat
   * a Pod-invented provider id as a catalog provider.
   */
  public resolveManagedProviderId(provider: string): string | undefined {
    const normalized = normalizeProviderId(provider);
    if (!normalized) {
      return undefined;
    }
    const canonical = MANAGED_PROVIDER_ALIASES[normalized] ?? normalized;
    return this.providers.has(canonical) ? canonical : undefined;
  }

  /**
   * Whether this deployment offers the provider at all.
   *
   * Cloud only offers the operator-designated providers with the endpoints the
   * catalog names: a self-hosted `custom` endpoint or a local-daemon provider
   * such as Ollama is a Local-only capability, because there the user owns the
   * endpoint.
   */
  public isProvidedInDeployment(provider: string, deployment: string): boolean {
    if (deployment !== 'cloud') {
      return true;
    }
    const providerId = normalizeProviderId(provider);
    if (!providerId || providerId === 'custom') {
      return false;
    }
    if (!this.providers.has(providerId)) {
      return false;
    }
    if (this.providers.get(providerId)?.deploymentManaged) return true;
    return this.products.get(providerId)?.offerings.some((offering) => offering.kind !== 'local') === true;
  }

  public listProvidedProviders(deployment: string): ProviderDescriptor[] {
    return this.listProviders().filter((provider) => this.isProvidedInDeployment(provider.id, deployment));
  }

  /**
   * Embedding models this catalog provides for a provider. This is the authority
   * for embedding model policy; anything absent is not provided by the gateway.
   */
  public listManagedEmbeddingModels(provider: string): ProviderModelDescriptor[] {
    const providerId = this.resolveManagedProviderId(provider);
    const descriptor = providerId ? this.providers.get(providerId) : undefined;
    if (!descriptor) {
      return [];
    }
    return descriptor.models.filter((model) => model.capabilities?.embedding === true);
  }

  public isManagedEmbeddingModel(provider: string, modelId: string): boolean {
    const model = normalizeKey(modelId);
    if (!model) {
      return false;
    }
    return this.listManagedEmbeddingModels(provider).some((candidate) =>
      normalizeKey(candidate.id) === model
      || (candidate.aliases ?? []).some((alias) => normalizeKey(alias) === model));
  }

  /** A deployment can replace the catalog default for its standard API offering. */
  public resolveOfferingBaseUrl(
    provider: string,
    offering: ProviderOfferingDescriptor,
    endpoint: ProviderOfferingEndpointDescriptor,
  ): string {
    const override = this.deploymentEndpoints.get(normalizeProviderId(provider));
    return offering.kind === 'api-platform' && endpoint.baseUrl === override?.defaultBaseUrl
      ? override.baseUrl
      : endpoint.baseUrl;
  }

  public getProduct(product: string): ProviderProductDescriptor | undefined {
    const normalized = normalizeProviderId(product);
    return this.products.get(normalized) ?? this.productByRuntimeProvider.get(normalized);
  }

  public requireProduct(product: string): ProviderProductDescriptor {
    const descriptor = this.getProduct(product);
    if (!descriptor) {
      throw new Error(`Unknown AI provider product "${product}"`);
    }
    return descriptor;
  }

  public listProducts(): ProviderProductDescriptor[] {
    return Array.from(this.products.values());
  }

  public getOffering(product: string, offeringId: string): ProviderOfferingDescriptor | undefined {
    return this.getProduct(product)?.offerings.find((offering) => offering.id === offeringId);
  }

  public requireOffering(product: string, offeringId: string): ProviderOfferingDescriptor {
    const offering = this.getOffering(product, offeringId);
    if (!offering) throw new Error(`Unknown AI provider offering "${product}/${offeringId}"`);
    return offering;
  }

  /**
   * Subscription admission that applies to a stored credential.
   *
   * The credential names its offering when it was created through Connect;
   * older rows may not, so the auth mode picks the offering kind the same way
   * the runtime credential resolution does. Only offerings that ship an
   * admission declaration are returned - ordinary API keys and local services
   * have no subscription admission to consult.
   */
  public admissionForCredential(input: {
    provider: string;
    authMode: ProviderAuthMode;
    offeringId?: string;
    deployment: SubscriptionDeployment;
    workload?: SubscriptionWorkload;
  }): { offering: ProviderOfferingDescriptor; decision: OfferingAdmissionDecision } | undefined {
    const product = this.getProduct(input.provider);
    if (!product) return undefined;
    const declaredOfferingId = input.offeringId?.trim();
    const declared = declaredOfferingId
      ? product.offerings.find((offering) => normalizeKey(offering.id) === normalizeKey(declaredOfferingId))
      : undefined;
    const matchesAuthMode = (offering: ProviderOfferingDescriptor): boolean => {
      if (input.authMode === 'apiKey') return offering.authModes.includes('apiKey');
      if (input.authMode === 'local' || input.authMode === 'connectUnsupported') {
        return offering.authModes.includes('local');
      }
      // A stored session may predate the offering rename, so an OAuth credential
      // also matches an offering that publishes a device/OAuth entry.
      return offering.kind === 'oauth-subscription'
        || offering.authModes.includes('oauth')
        || offering.authModes.includes('deviceCode');
    };
    // A stored subscription record names its offering. Judge that offering's
    // declaration directly: an admission decision belongs to the offering, so a
    // legacy or inconsistent auth mode must not redirect the check to some other
    // offering that happens to accept the mode.
    const declaredAdmission = declared
      && subscriptionAdmissionDeclaration(product.id, declared.id) !== undefined
      ? declared
      : undefined;
    const offering = declaredAdmission
      ?? (declared && matchesAuthMode(declared)
        ? declared
        : product.offerings.find((candidate) =>
          matchesAuthMode(candidate)
          && subscriptionAdmissionDeclaration(product.id, candidate.id) !== undefined));
    if (!offering) return undefined;
    const decision = subscriptionAdmissionFor({
      provider: product.id,
      offeringId: offering.id,
      deployment: input.deployment,
      ...(input.workload ? { workload: input.workload } : {}),
    });
    return decision ? { offering, decision } : undefined;
  }

  /**
   * Program-side dispatch requirement for a stored credential's offering.
   *
   * This is a narrower question than subscription admission: the offering is an
   * ordinary API key path, and the declaration only says where that key may be
   * spent. `undefined` means the build ships no requirement for the offering.
   */
  public dispatchForCredential(input: {
    provider: string;
    offeringId?: string;
    deployment: SubscriptionDeployment;
    evidence?: OfferingDispatchEvidence;
  }): OfferingDispatchDecision | undefined {
    return offeringDispatchFor({
      provider: input.provider,
      offeringId: input.offeringId,
      deployment: input.deployment,
      ...(input.evidence ? { evidence: input.evidence } : {}),
    });
  }

  public resolveAlias(model: string): ModelAliasTarget | undefined {
    return this.aliases.get(normalizeKey(model));
  }

  /**
   * Catalog descriptor for one model of one provider, matched by id or alias.
   *
   * Provider vocabularies differ between the Pod configuration and the catalog,
   * so the runtime id is resolved through the same alias table the model-policy
   * checks use. An unknown provider stays unresolved rather than falling back to
   * another provider's catalog entry.
   */
  public getModelDescriptor(provider: string, modelId: string): ProviderModelDescriptor | undefined {
    const providerId = this.resolveManagedProviderId(provider);
    const descriptor = providerId ? this.providers.get(providerId) : undefined;
    const normalizedModel = normalizeKey(modelId);
    if (!descriptor || !normalizedModel) {
      return undefined;
    }
    return descriptor.models.find((candidate) =>
      normalizeKey(candidate.id) === normalizedModel
      || (candidate.aliases ?? []).some((alias) => normalizeKey(alias) === normalizedModel));
  }

  public findModel(model: string): Array<{ provider: ProviderDescriptor; model: ProviderModelDescriptor }> {
    const normalizedModel = normalizeKey(model);
    const matches: Array<{ provider: ProviderDescriptor; model: ProviderModelDescriptor }> = [];
    for (const provider of this.providers.values()) {
      const found = provider.models.find((candidate) =>
        normalizeKey(candidate.id) === normalizedModel
        || (candidate.aliases ?? []).some((alias) => normalizeKey(alias) === normalizedModel));
      if (found) {
        matches.push({ provider, model: found });
      }
    }
    return matches;
  }

  public mergeDiscoveredModels(providerId: string, models: ProviderModelDescriptor[]): void {
    const provider = this.requireProvider(providerId);
    const byModel = new Map(provider.models.map((model) => [ normalizeKey(model.id), model ]));
    for (const discovered of models) {
      const normalizedDiscovered = normalizeModelDescriptor(discovered, provider);
      const key = normalizeKey(normalizedDiscovered.id);
      const existing = byModel.get(key);
      byModel.set(key, existing ? mergeModelDescriptor(existing, normalizedDiscovered, provider) : normalizedDiscovered);
    }
    this.providers.set(normalizeProviderId(provider.id), freezeProviderDescriptor({
      ...provider,
      models: Array.from(byModel.values()),
    }));
  }
}

export function createDefaultProviderRegistry(options: ProviderRegistryOptions = {}): ProviderRegistry {
  return new ProviderRegistry(DEFAULT_PROVIDER_DESCRIPTORS, options);
}

/**
 * An offering's own connect entry, narrowed to the server's descriptor type.
 * The catalog owns the declaration (id, mode, label); this deployment only says
 * whether the offering it belongs to is usable at all, the same way the derived
 * api-key entry does.
 */
function catalogAuthorizationMethod(
  method: AiProviderAuthorizationMethod,
  offeringLifecycle: AiProviderOffering['lifecycle'],
): OfferingAuthorizationMethod {
  const connectMode = method.connectMode === 'browserAssistedApiKey'
    || method.connectMode === 'deviceCodeOAuth'
    || method.connectMode === 'authorizationCodeOAuth'
    ? method.connectMode
    : undefined;
  return {
    id: method.id,
    authMode: method.authMode,
    ...(connectMode ? { connectMode } : {}),
    label: method.label,
    lifecycle: offeringLifecycle === 'unavailable' ? 'unavailable' : method.lifecycle ?? 'active',
    ...(method.reason ? { reason: method.reason } : {}),
  };
}

export function providerProductsForDeployment(deployment: 'local' | 'cloud'): ProviderProductDescriptor[] {
  return DEFAULT_PROVIDER_PRODUCT_DESCRIPTORS.map((product) => ({
    ...product,
    offerings: product.offerings.map((offering) => {
      const binding = SUBSCRIPTION_AUTHORIZATION_BINDINGS.find((candidate) =>
        candidate.provider === product.id && candidate.offeringId === offering.id);
      const admission: OfferingAdmissionDecision | undefined = binding?.admission
        ? evaluateSubscriptionAdmission(binding.admission, { deployment })
        : undefined;
      const authorizationMethods: OfferingAuthorizationMethod[] = [];
      if (offering.authModes.includes('apiKey')) {
        authorizationMethods.push(catalogAuthorizationMethod(API_KEY_METHOD, offering.lifecycle));
      }
      if (binding) {
        authorizationMethods.push(...subscriptionAuthorizationMethods(deployment, binding, admission));
      } else if (offering.kind === 'local') {
        authorizationMethods.push({
          id: 'local-service', authMode: 'local',
          lifecycle: offering.lifecycle === 'unavailable' ? 'unavailable' : 'active',
        });
      }
      // An oauth/deviceCode mode with no integration binding is a capability this
      // build has not implemented, and it is omitted rather than published as a
      // disabled entry: a button that cannot be pressed together with an internal
      // reason is noise, and the offering's own lifecycle already says it is not
      // available here. Entries that are merely unavailable in this deployment
      // (cloud without a local callback, cloud without session import) come from
      // the binding above and keep their place and their reason.
      //
      // The catalog's own connect entries, such as the browser-assisted console
      // login, supplement the derived ones instead of replacing them.
      for (const declared of offering.authorizationMethods ?? []) {
        if (authorizationMethods.some((method) => method.id === declared.id)) continue;
        authorizationMethods.push(catalogAuthorizationMethod(declared, offering.lifecycle));
      }
      // A declaration decides usability; a binding without one is an existing
      // path this build does not re-adjudicate, so it keeps its catalog behavior.
      const blocked = admission?.status === 'unavailable';
      const admitted = !blocked;
      // Entries an admitted registration may start. While the declaration is
      // unavailable this is empty: the display entries stay, but the offering
      // publishes no authorization surface that could be mistaken for a usable
      // method.
      const admittedMethods = !binding
        ? new Set<OfferingAuthorizationMethodId>()
        : binding.admission
          ? (admitted ? new Set(admittedSubscriptionMethods(binding, deployment)) : new Set<OfferingAuthorizationMethodId>())
          // No declaration is an existing path this build does not re-adjudicate
          // (Kimi's Token Plan): the entries it already publishes stay usable.
          : new Set(SUBSCRIPTION_DISPLAY_METHODS.filter((id) =>
            authorizationMethods.some((method) => method.id === id && method.lifecycle === 'active')));
      const exposesConnect = authorizationMethods.some((method) =>
        method.connectMode !== undefined
        && method.lifecycle === 'active'
        && admittedMethods.has(method.id as OfferingAuthorizationMethodId));
      return {
        ...offering,
        // An unavailable declaration keeps the entries (each carries the reason)
        // so the product can say what is missing, but publishes no active auth
        // mode, no integration to start, and no lifecycle that reads as ready.
        ...(binding ? {
          lifecycle: blocked ? 'unavailable' as const : 'active' as const,
          ...(admitted && binding.integrationId && exposesConnect ? { oauthIntegrationId: binding.integrationId } : {}),
          ...(admission ? { admission } : {}),
          authModes: blocked
            ? [...new Set<OfferingAuthMode>(offering.authModes.filter((mode) => mode !== 'local'))]
            : [...new Set<OfferingAuthMode>([
              ...offering.authModes.filter((mode) => mode !== 'local'),
              ...authorizationMethods.filter((method) => method.lifecycle === 'active').map((method) => method.authMode),
              // Local custody is a registered method, not a deployment default: an
              // admitted offering publishes it only when its declaration actually
              // registers `local-session-import`.
              ...(deployment === 'local' && admittedMethods.has('local-session-import') ? ['local' as const] : []),
            ])],
          auth: blocked
            ? offering.auth.filter((capability) => capability.protocol !== 'local-none')
            : [...offering.auth.filter((capability) => capability.protocol !== 'local-none' && capability.protocol !== 'oauth-device-code'),
              ...(authorizationMethods.some((method) => method.id === 'device-code' && method.lifecycle === 'active' && admittedMethods.has('device-code'))
                ? [{ protocol: 'oauth-device-code' as const }] : []),
              ...(authorizationMethods.some((method) => method.connectMode === 'authorizationCodeOAuth' && method.lifecycle === 'active' && admittedMethods.has('browser-oauth'))
                ? [{ protocol: 'oauth-authorization-code' as const }] : [])],
        } : {}),
        authorizationMethods,
      };
    }),
  }));
}

function catalogOffering(
  input: Omit<ProviderOfferingDescriptor,
    'credentialPrefixHints' | 'consoleUrl' | 'subscriptionUrl' |
    'auth' | 'upstream' | 'modelDiscovery' | 'quota' | 'usagePolicyUrl' | 'region' | 'lifecycle'> &
  Partial<Pick<ProviderOfferingDescriptor,
    'auth' | 'upstream' | 'credentialPrefixHints' | 'consoleUrl' | 'subscriptionUrl' |
    'modelDiscovery' | 'quota' | 'usagePolicyUrl' | 'region' | 'lifecycle'>>,
): ProviderOfferingDescriptor {
  const consoleUrl = input.consoleUrl ?? input.subscriptionUrl;
  if (!consoleUrl) throw new Error(`Provider offering "${input.id}" requires a console URL`);
  const modelDiscovery = input.modelDiscovery ?? {
    strategy: 'openaiCompatible' as const,
    path: '/models',
    endpointProtocol: input.endpoints[0]?.protocol ?? 'chatCompletions',
  };
  const quota = input.quota ?? { strategy: 'console' as const, url: consoleUrl };
  return {
    ...input,
    credentialPrefixHints: input.credentialPrefixHints ?? [],
    consoleUrl,
    subscriptionUrl: input.subscriptionUrl ?? consoleUrl,
    auth: input.auth ?? defaultAuthCapabilities(input.kind, input.authModes),
    upstream: input.upstream ?? defaultUpstreamCapabilities(input.endpoints, modelDiscovery, quota),
    modelDiscovery,
    quota,
    usagePolicyUrl: input.usagePolicyUrl ?? consoleUrl,
    region: input.region ?? 'global',
    lifecycle: input.lifecycle ?? 'active',
  };
}

function defaultAuthCapabilities(
  kind: ProviderOfferingKind,
  authModes: OfferingAuthMode[],
): ProviderAuthCapabilityDescriptor[] {
  return authModes.map((mode) => ({
    protocol: mode === 'local'
      ? 'local-none'
      : mode === 'oauth' || mode === 'deviceCode'
      ? 'oauth-device-code'
      : kind === 'token-plan'
        ? 'subscription-key'
        : 'api-key',
  }));
}

function defaultUpstreamCapabilities(
  endpoints: ProviderOfferingEndpointDescriptor[],
  modelDiscovery: ProviderOfferingModelDiscoveryDescriptor,
  quota: ProviderOfferingQuotaDescriptor,
): ProviderUpstreamCapabilityDescriptor[] {
  const capabilities: ProviderUpstreamCapabilityDescriptor[] = [
    {
      capability: 'models',
      protocol: modelDiscovery.strategy === 'anthropic' ? 'anthropic-models' : 'openai-models',
      options: { path: modelDiscovery.path, endpointProtocol: modelDiscovery.endpointProtocol },
    },
    ...endpoints.map((endpoint) => ({
      capability: 'inference' as const,
      protocol: endpoint.protocol,
      options: { baseUrl: endpoint.baseUrl },
    })),
  ];
  if (quota.strategy === 'subscription') {
    capabilities.push({ capability: 'quota', protocol: 'unsupported-quota' });
  } else if (quota.strategy === 'providerApi') {
    capabilities.push({ capability: 'balance', protocol: 'unsupported-quota' });
  } else {
    capabilities.push({ capability: 'balance', protocol: 'unsupported-quota' });
  }
  return capabilities;
}

// The provider/offering catalog itself lives in @undefineds.co/ai-connections:
// it is content rather than schema, and it carries endpoints, console links and
// authorization actions that a property-definition package must not own. Only
// the runtime capability descriptors below stay server-side - they describe how
// Xpod talks to an upstream, which is behaviour rather than shared content.
//
// An offering whose declaration is unavailable publishes no runtime capability
// override at all: the catalog's generic route (which resolves the offering's
// own declared protocol and endpoint) is used instead, so no bespoke client
// endpoint or protocol handler is attached to a registration this build lacks.
const PROVIDER_UPSTREAM_OVERRIDES: Partial<Record<string, Record<string, ProviderUpstreamCapabilityDescriptor[]>>> = {
  openai: {
    'api-platform': [
      { capability: 'models', protocol: 'openai-models', options: { path: '/models', endpointProtocol: 'responses' } },
      { capability: 'inference', protocol: 'responses', options: { baseUrl: 'https://api.openai.com/v1' } },
      { capability: 'inference', protocol: 'chatCompletions', options: { baseUrl: 'https://api.openai.com/v1' } },
      { capability: 'inference', protocol: 'decisions', options: { baseUrl: 'https://api.openai.com/v1/decisions', wireFormat: 'decisions' } },
      { capability: 'balance', protocol: 'unsupported-quota' },
    ],
  },
  bailian: {
    'pay-as-you-go': [
      { capability: 'models', protocol: 'openai-models', options: { path: '/models', endpointProtocol: 'chatCompletions' } },
      { capability: 'inference', protocol: 'chatCompletions', options: { baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1' } },
      { capability: 'inference', protocol: 'anthropic', options: { baseUrl: 'https://dashscope.aliyuncs.com/apps/anthropic' } },
      { capability: 'inference', protocol: 'decisions', options: { baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1/systemone', wireFormat: 'systemone' } },
      { capability: 'balance', protocol: 'unsupported-quota' },
    ],
  },
  custom: {
    'opencode-go': [
      { capability: 'models', protocol: 'openai-models' },
      { capability: 'inference', protocol: 'chatCompletions' },
      { capability: 'quota', protocol: 'usage-percent-windows', options: {
        url: OPENCODE_GO_USAGE_URL,
        windows: { rolling: 'five-hour', weekly: 'weekly', monthly: 'monthly' },
        credentialAuthModes: ['apiKey'],
      } },
    ],
  },
  kimi: {
    'subscription-key': [
      { capability: 'models', protocol: 'openai-models', options: { path: '/models', endpointProtocol: 'chatCompletions' } },
      { capability: 'inference', protocol: 'chatCompletions', options: { baseUrl: 'https://api.kimi.com/coding/v1' } },
      { capability: 'inference', protocol: 'anthropic', options: { baseUrl: 'https://api.kimi.com/coding/' } },
      {
        capability: 'quota',
        protocol: 'rolling-quota-windows',
        options: { profile: 'kimi-code', credentialAuthModes: [ 'apiKey', 'deviceCodeOAuth' ] },
      },
    ],
    // MIGRATION WINDOW: Kimi credentials written before the offering rename name
    // the coding-plan quota by the generic subscription id, and only ever hold a
    // device-code token. The declaration owns both facts so the quota handler
    // never has to compare offering ids itself; delete this row once no stored
    // credential carries the old id.
    'official-subscription': [
      {
        capability: 'quota',
        protocol: 'rolling-quota-windows',
        options: { profile: 'kimi-code', credentialAuthModes: [ 'deviceCodeOAuth' ] },
      },
    ],
    'api-platform': [
      { capability: 'models', protocol: 'openai-models', options: { path: '/models', endpointProtocol: 'chatCompletions' } },
      { capability: 'inference', protocol: 'chatCompletions', options: { baseUrl: 'https://api.moonshot.ai/v1' } },
      { capability: 'balance', protocol: 'api-balance', options: { profile: 'moonshot' } },
    ],
  },
  deepseek: {
    'api-platform': [
      { capability: 'models', protocol: 'openai-models', options: { path: '/models', endpointProtocol: 'chatCompletions' } },
      { capability: 'inference', protocol: 'chatCompletions', options: { baseUrl: 'https://api.deepseek.com/v1' } },
      { capability: 'balance', protocol: 'api-balance', options: { profile: 'deepseek' } },
    ],
  },
};

/**
 * What the program catalog can prove about a credential's billing scope.
 *
 * - `unmodeled`: this deployment registers a provider the catalog does not
 *   model, so there is no offering axis to split on (deployment-specific and
 *   test providers keep their existing routes).
 * - `unresolved`: the catalog models the product, but the row's declared
 *   offering id is unknown/incompatible or the id-less row matches more than
 *   one offering. Guessing would merge two billings, so callers must fail closed.
 * - `offering`: the single declared offering, with a canonical
 *   `<product>/<offering>:<kind>` scope shared by every connection that bills
 *   through it.
 */
export type CredentialOfferingBoundary =
  | { kind: 'unmodeled' }
  | { kind: 'unresolved' }
  | { kind: 'offering'; scope: string };

/** Canonical `<product>/<offering>:<kind>` billing scope of one catalog offering. */
export function providerOfferingScope(
  product: ProviderProductDescriptor | ProviderProductId,
  offering: ProviderOfferingDescriptor,
): string {
  const productId = typeof product === 'string' ? product : product.id;
  return `${normalizeProviderId(productId)}/${normalizeProviderId(offering.id)}:${offering.kind}`;
}

/**
 * Resolves a credential's offering from the program catalog only.
 *
 * A stored `offeringId` is a pointer into the catalog, never a user-asserted
 * billing string: it is accepted only when that product declares it and the
 * offering accepts the credential's auth mode. An id-less row (older rows)
 * resolves through the same program defaults the runtime dispatch uses - the
 * product's standard offering for the auth mode - or, for a runtime provider id
 * belonging to exactly one offering, that offering. Anything else is ambiguous
 * and yields `undefined` so callers fail closed instead of guessing.
 */
export function resolveCredentialOffering(
  product: ProviderProductDescriptor | undefined,
  credential: {
    provider: string;
    authMode: ProviderAuthMode;
    offeringId?: string | undefined;
  },
): ProviderOfferingDescriptor | undefined {
  if (!product) return undefined;
  const runtimeProviderId = normalizeProviderId(credential.provider);
  const accepted = product.offerings.filter((offering) =>
    offeringAcceptsAuthMode(offering, credential.authMode));
  if (credential.offeringId) {
    return accepted.find((offering) =>
      normalizeProviderId(offering.id) === normalizeProviderId(credential.offeringId!));
  }
  // A row stored under the product id itself has no runtime-id ambiguity to
  // resolve; the program's standard offering for its auth mode is the same one
  // runtime dispatch resolves, including the ordinary API-key case.
  const standardKind: ProviderOfferingKind | undefined = credential.authMode === 'apiKey'
    || credential.authMode === 'browserAssistedApiKey'
    ? 'api-platform'
    : credential.authMode === 'local' || credential.authMode === 'connectUnsupported'
      ? 'local'
      : 'oauth-subscription';
  const standard = runtimeProviderId === normalizeProviderId(product.id)
    ? accepted.find((offering) => offering.kind === standardKind)
    : undefined;
  if (standard) return standard;
  const runtimeMatched = accepted.filter((offering) =>
    offering.runtimeProviderIds.some((id) => normalizeProviderId(id) === runtimeProviderId));
  return runtimeMatched.length === 1 ? runtimeMatched[0] : undefined;
}

/**
 * What the catalog proves about a credential's billing scope, keeping the
 * "no catalog axis" case distinct from the "catalog axis, but ambiguous" case.
 */
export function credentialOfferingBoundary(
  product: ProviderProductDescriptor | undefined,
  credential: {
    provider: string;
    authMode: ProviderAuthMode;
    offeringId?: string | undefined;
  },
): CredentialOfferingBoundary {
  if (!product) return { kind: 'unmodeled' };
  const offering = resolveCredentialOffering(product, credential);
  return offering
    ? { kind: 'offering', scope: providerOfferingScope(product, offering) }
    : { kind: 'unresolved' };
}

/**
 * Whether an offering serves a credential auth mode. Kept beside the catalog
 * resolver so the vendor mapping (an OAuth subscription also publishes `local`
 * for session import) has one implementation instead of one per caller.
 */
export function offeringAcceptsAuthMode(
  offering: ProviderOfferingDescriptor,
  authMode: ProviderAuthMode,
): boolean {
  if (authMode === 'apiKey' || authMode === 'browserAssistedApiKey') {
    return offering.authModes.includes('apiKey');
  }
  if (authMode === 'authorizationCodeOAuth') {
    return offering.authModes.includes('oauth') || offering.authModes.includes('deviceCode');
  }
  if (authMode === 'local' || authMode === 'connectUnsupported') {
    return offering.authModes.includes('local');
  }
  if (authMode === 'deviceCodeOAuth') {
    return offering.authModes.includes('oauth')
      || offering.authModes.includes('deviceCode')
      || (offering.kind === 'oauth-subscription' && offering.authModes.includes('local'));
  }
  return offering.authModes.includes('oauth') || offering.authModes.includes('deviceCode');
}

/**
 * Whether one declared upstream capability assigns a protocol+profile to a
 * product offering under the credential kind that would use it.
 *
 * `PROVIDER_UPSTREAM_OVERRIDES` is the axis's single authority for the
 * offering→capability mapping and `QuotaCapabilityRegistry` dispatches handlers
 * from the protocol+profile declared here. A handler that needs to know whether
 * an offering is its own asks the declaration instead of comparing offering id
 * literals in `supports()`, which would be a second copy of this table.
 *
 * A capability may narrow itself to the credential auth modes it serves
 * (`options.credentialAuthModes`); without that option every credential kind the
 * Offering publishes is served. When the declaration narrows the kinds and the
 * caller does not know the credential kind, the offering cannot be claimed.
 */
export function offeringDeclaresUpstreamCapability(
  product: string,
  offeringId: string | undefined,
  capability: { protocol: string; profile?: string },
  credentialAuthMode?: string,
): boolean {
  if (!offeringId) {
    return false;
  }
  const declared = PROVIDER_UPSTREAM_OVERRIDES[normalizeProviderId(product)]?.[offeringId];
  return declared?.some((candidate) => {
    if (candidate.protocol !== capability.protocol) {
      return false;
    }
    if (capability.profile !== undefined && candidate.options?.profile !== capability.profile) {
      return false;
    }
    const credentialAuthModes = candidate.options?.credentialAuthModes;
    if (!Array.isArray(credentialAuthModes)) {
      return true;
    }
    return credentialAuthMode !== undefined && credentialAuthModes.includes(credentialAuthMode);
  }) ?? false;
}

function offeringsForProduct(provider: string): AiProviderOffering[] {
  if (provider === 'custom') return CUSTOM_DEFAULT_OFFERINGS;
  return PROVIDER_OFFERINGS[provider as AiConnectionsProvider] ?? DEFAULT_PROVIDER_OFFERINGS;
}

/** Project capability-owned product content; only upstream implementation choices stay here. */
export const DEFAULT_PROVIDER_PRODUCT_DESCRIPTORS: ProviderProductDescriptor[] =
  Object.entries(PROVIDER_LABELS).map(([provider, label]) => ({
    id: provider,
    label,
    offerings: offeringsForProduct(provider).map((offering) => catalogOffering({
      ...offering,
      productLabel: offering.productLabel ?? label,
      runtimeProviderIds: offering.runtimeProviderIds ?? [provider],
      endpoints: (offering.endpoints ?? [])
        .map((endpoint) => ({ ...endpoint, protocol: toGatewayProtocol(endpoint.protocol) }))
        .filter((endpoint): endpoint is ProviderOfferingEndpointDescriptor => endpoint.protocol !== undefined),
      ...(PROVIDER_UPSTREAM_OVERRIDES[provider]?.[offering.id]
        ? { upstream: PROVIDER_UPSTREAM_OVERRIDES[provider]![offering.id]! }
        : {}),
    } as Parameters<typeof catalogOffering>[0])),
  }));

function toGatewayProtocol(value: string | undefined): GatewayProtocol | undefined {
  return value === 'responses' || value === 'anthropic' || value === 'chatCompletions'
    ? value
    : undefined;
}

export const DEFAULT_PROVIDER_DESCRIPTORS: ProviderDescriptor[] = [
  {
    id: 'openai',
    label: PROVIDER_LABELS.openai,
    authModes: ['browserAssistedApiKey', 'apiKey'],
    connect: {
      mode: 'browserAssistedApiKey',
      label: 'Open official OpenAI API key settings, then submit the key through Xpod management API',
      apiKeyManagementSupported: true,
      configured: true,
      requiresAuthenticatedManagementApi: true,
      publicCallbackSupported: false,
      notes: ['API keys use the official settings page; OAuth uses a trusted server-side client profile.'],
    },
    protocols: ['responses', 'chatCompletions'],
    defaultBaseUrl: 'https://api.openai.com/v1',
    safeBaseUrls: ['https://api.openai.com/v1'],
    capabilities: {
      toolCalls: true,
      parallelToolCalls: true,
      reasoningEffort: true,
      imageInput: true,
      promptCaching: true,
    },
    models: [
      { id: 'gpt-6-luna', capabilities: { toolCalls: true, reasoningEffort: true, imageInput: true, decision: true }, protocols: ['responses', 'chatCompletions', 'decisions'] },
      { id: 'gpt-5', contextWindow: 400_000, capabilities: { toolCalls: true, reasoningEffort: true, imageInput: true } },
      { id: 'gpt-4.1', capabilities: { toolCalls: true, imageInput: true } },
      embeddingModel('text-embedding-3-small', 1536),
      embeddingModel('text-embedding-3-large', 3072),
    ],
  },
  {
    id: 'anthropic',
    label: PROVIDER_LABELS.anthropic,
    authModes: ['browserAssistedApiKey', 'apiKey'],
    connect: {
      mode: 'browserAssistedApiKey',
      label: 'Open official Anthropic console keys, then submit the key through Xpod management API',
      apiKeyManagementSupported: true,
      configured: true,
      requiresAuthenticatedManagementApi: true,
      publicCallbackSupported: false,
      notes: ['Do not reuse Claude Code OAuth clients or scrape browser cookies.'],
    },
    protocols: ['anthropic'],
    defaultBaseUrl: 'https://api.anthropic.com/v1',
    safeBaseUrls: ['https://api.anthropic.com/v1'],
    capabilities: {
      toolCalls: true,
      reasoningEffort: true,
      imageInput: true,
      promptCaching: true,
    },
    models: [
      { id: 'claude-sonnet-4-5-20250929', aliases: ['claude-sonnet-4.5'], capabilities: { toolCalls: true, reasoningEffort: true, imageInput: true } },
    ],
  },
  {
    id: 'kimi',
    label: PROVIDER_LABELS.kimi,
    authModes: ['browserAssistedApiKey', 'apiKey'],
    connect: {
      mode: 'browserAssistedApiKey',
      label: 'Add a Kimi Token Plan or Moonshot API key',
      apiKeyManagementSupported: true,
      configured: true,
      requiresAuthenticatedManagementApi: true,
      publicCallbackSupported: false,
      notes: ['Device-code login is intentionally not offered; use a Token Plan or API Platform key.'],
    },
    protocols: ['chatCompletions'],
    defaultBaseUrl: 'https://api.moonshot.ai/v1',
    safeBaseUrls: ['https://api.moonshot.ai/v1'],
    capabilities: {
      toolCalls: true,
      imageInput: true,
    },
    models: [
      { id: 'kimi-k2', capabilities: { toolCalls: true } },
      { id: 'kimi-k3-thinking', capabilities: { toolCalls: true, reasoningEffort: true } },
    ],
  },
  {
    id: 'bailian',
    label: PROVIDER_LABELS.bailian,
    authModes: ['browserAssistedApiKey', 'apiKey'],
    connect: {
      mode: 'browserAssistedApiKey',
      label: 'Open official Bailian console keys, then submit the key through Xpod management API',
      apiKeyManagementSupported: true,
      configured: true,
      requiresAuthenticatedManagementApi: true,
      publicCallbackSupported: false,
      notes: ['Bailian browser Connect is API-key assisted unless an official third-party OAuth flow is available.'],
    },
    protocols: ['anthropic', 'chatCompletions'],
    defaultBaseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    safeBaseUrls: [
      'https://dashscope.aliyuncs.com/compatible-mode/v1',
      'https://dashscope.aliyuncs.com/api/v1',
    ],
    capabilities: {
      toolCalls: true,
      parallelToolCalls: true,
      reasoningEffort: true,
      imageInput: true,
    },
    models: [
      { id: 'qwen-max', capabilities: { toolCalls: true, imageInput: true } },
      { id: 'qwen-coder-plus', capabilities: { toolCalls: true } },
      { id: 'decision-model-stable', capabilities: { decision: true }, protocols: ['decisions'], metadata: { modelType: 'decision' } },
      // The DashScope-compatible endpoint the default embedding profile uses.
      embeddingModel(DEFAULT_EMBEDDING_MODEL_ID, 1024),
    ],
  },
  {
    id: 'deepseek',
    label: PROVIDER_LABELS.deepseek,
    authModes: ['browserAssistedApiKey', 'apiKey'],
    connect: {
      mode: 'browserAssistedApiKey',
      label: 'Open official DeepSeek API key settings, then submit the key through Xpod management API',
      apiKeyManagementSupported: true,
      configured: true,
      requiresAuthenticatedManagementApi: true,
      publicCallbackSupported: false,
      notes: ['DeepSeek browser Connect is API-key assisted; keys are submitted only through the authenticated management API.'],
    },
    protocols: ['chatCompletions'],
    defaultBaseUrl: 'https://api.deepseek.com/v1',
    safeBaseUrls: ['https://api.deepseek.com/v1'],
    capabilities: {
      toolCalls: true,
    },
    models: [
      { id: 'deepseek-chat', capabilities: { toolCalls: true } },
      { id: 'deepseek-reasoner', capabilities: { toolCalls: true, reasoningEffort: true } },
      { id: 'deepseek-flash', capabilities: { toolCalls: true, reasoningEffort: true } },
      // models.dev lists this model under the third-party aggregators that serve
      // it, not under the first-party DeepSeek entry, so the catalog seeds it
      // here. `fast` is a curated tier claim, not a measurement.
      {
        id: 'deepseek-v4.1-flash',
        contextWindow: 1_048_576,
        inputModalities: ['text', 'image'],
        capabilities: { toolCalls: true, reasoningEffort: true, imageInput: true, fast: true },
      },
      { id: 'deepseek-v4-flash', capabilities: { toolCalls: true, reasoningEffort: true } },
      { id: 'deepseek-v4-pro', capabilities: { toolCalls: true, reasoningEffort: true } },
    ],
  },
  {
    id: 'zhipu',
    label: PROVIDER_LABELS.zhipu,
    authModes: ['browserAssistedApiKey', 'apiKey'],
    connect: {
      mode: 'browserAssistedApiKey',
      label: 'Open official Zhipu API key settings, then submit the key through Xpod management API',
      apiKeyManagementSupported: true,
      configured: true,
      requiresAuthenticatedManagementApi: true,
      publicCallbackSupported: false,
    },
    protocols: ['chatCompletions'],
    defaultBaseUrl: 'https://open.bigmodel.cn/api/paas/v4',
    safeBaseUrls: [
      'https://open.bigmodel.cn/api/paas/v4',
      'https://open.bigmodel.cn/api/coding/paas/v4',
    ],
    capabilities: {
      toolCalls: true,
      reasoningEffort: true,
      imageInput: true,
    },
    models: [
      { id: 'glm-4.5', capabilities: { toolCalls: true, reasoningEffort: true } },
      { id: 'glm-4.5-air', capabilities: { toolCalls: true, reasoningEffort: true } },
      embeddingModel('embedding-2', 1024),
    ],
  },
  {
    id: 'ollama',
    label: PROVIDER_LABELS.ollama,
    authModes: ['connectUnsupported'],
    connect: {
      mode: 'connectUnsupported',
      label: 'Ollama runs locally and does not require a provider API-key Connect flow',
      apiKeyManagementSupported: false,
      configured: true,
      publicCallbackSupported: false,
    },
    protocols: ['chatCompletions'],
    defaultBaseUrl: 'http://localhost:11434/v1',
    safeBaseUrls: ['http://localhost:11434/v1'],
    capabilities: {
      toolCalls: true,
    },
    models: [
      embeddingModel('nomic-embed-text', 768),
    ],
  },
  {
    id: 'custom',
    label: PROVIDER_LABELS.custom,
    authModes: ['apiKey'],
    connect: {
      mode: 'browserAssistedApiKey',
      label: 'Add a user-owned OpenAI-compatible or Anthropic-compatible endpoint',
      apiKeyManagementSupported: true,
      configured: true,
      requiresAuthenticatedManagementApi: true,
      publicCallbackSupported: false,
    },
    protocols: ['chatCompletions', 'anthropic'],
    defaultBaseUrl: 'https://example.invalid/v1',
    safeBaseUrls: [],
    capabilities: {
      toolCalls: true,
      imageInput: true,
    },
    models: [],
  },
];

/**
 * Registers an embedding model in the provided catalog. Embedding models exist
 * here (not in the chat lists) so that provider/model capability and the
 * deployment embedding policy read from one source.
 */
function embeddingModel(id: string, dimension: number): ProviderModelDescriptor {
  return {
    id,
    capabilities: { embedding: true },
    metadata: { modelType: 'embedding', dimension },
  };
}

function mergeModelDescriptor(
  existing: ProviderModelDescriptor,
  discovered: ProviderModelDescriptor,
  provider: ProviderDescriptor,
): ProviderModelDescriptor {  return {
    ...existing,
    ...discovered,
    aliases: Array.from(new Set([ ...existing.aliases ?? [], ...discovered.aliases ?? [] ])),
    protocols: Array.from(new Set([ ...existing.protocols ?? [], ...discovered.protocols ?? provider.protocols ])),
    capabilities: {
      ...provider.capabilities,
      ...existing.capabilities,
      ...discovered.capabilities,
    },
    metadata: sanitizeDiscoveryMetadata({
      ...existing.metadata,
      ...discovered.metadata,
    }),
  };
}

function normalizeModelDescriptor(
  model: ProviderModelDescriptor,
  provider: ProviderDescriptor,
): ProviderModelDescriptor {
  return {
    ...model,
    protocols: Array.from(new Set(model.protocols ?? provider.protocols)),
    capabilities: {
      ...provider.capabilities,
      ...model.capabilities,
    },
    metadata: sanitizeDiscoveryMetadata(model.metadata ?? {}),
  };
}

function sanitizeDiscoveryMetadata(metadata: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(metadata).filter(([key]) => !RESERVED_DISCOVERY_METADATA_KEYS.has(key)),
  );
}

function freezeProviderDescriptor(provider: ProviderDescriptor): ProviderDescriptor {
  return {
    ...provider,
    authModes: [ ...provider.authModes ],
    connect: provider.connect ? {
      ...provider.connect,
      notes: provider.connect.notes ? [ ...provider.connect.notes ] : undefined,
    } : undefined,
    protocols: [ ...provider.protocols ],
    safeBaseUrls: [ ...provider.safeBaseUrls ],
    capabilities: { ...provider.capabilities },
    models: provider.models.map((model) => ({
      ...model,
      aliases: model.aliases ? [ ...model.aliases ] : undefined,
      protocols: model.protocols ? [ ...model.protocols ] : undefined,
      capabilities: model.capabilities ? { ...model.capabilities } : undefined,
      metadata: model.metadata ? { ...model.metadata } : undefined,
    })),
  };
}

function freezeProviderProductDescriptor(product: ProviderProductDescriptor): ProviderProductDescriptor {
  return {
    ...product,
    id: normalizeProviderId(product.id),
    offerings: product.offerings.map((offering) => ({
      ...offering,
      runtimeProviderIds: offering.runtimeProviderIds.map(normalizeProviderId),
      authModes: [ ...offering.authModes ],
      auth: offering.auth.map((capability) => ({ ...capability })),
      ...(offering.authorizationMethods ? {
        authorizationMethods: offering.authorizationMethods.map((method) => ({ ...method })),
      } : {}),
      upstream: offering.upstream.map((capability) => ({
        ...capability,
        options: capability.options ? { ...capability.options } : undefined,
      })),
      endpoints: offering.endpoints.map((endpoint) => ({ ...endpoint })),
      credentialPrefixHints: [ ...offering.credentialPrefixHints ],
      modelDiscovery: { ...offering.modelDiscovery },
      quota: { ...offering.quota },
      ...(offering.workloads ? { workloads: [...offering.workloads] } : {}),
    })),
  };
}

function validateProviderProductDescriptor(product: ProviderProductDescriptor): void {
  const offeringIds = new Set<string>();
  for (const offering of product.offerings) {
    if (offeringIds.has(offering.id)) {
      throw new Error(`Duplicate AI provider offering "${product.id}/${offering.id}"`);
    }
    offeringIds.add(offering.id);
    if (offering.auth.length === 0) {
      throw new Error(`AI provider offering "${product.id}/${offering.id}" requires auth capability`);
    }
    if (offering.upstream.length === 0) {
      throw new Error(`AI provider offering "${product.id}/${offering.id}" requires upstream capability`);
    }
    const authProtocols = new Set<string>();
    for (const capability of offering.auth) {
      if (!capability.protocol || authProtocols.has(capability.protocol)) {
        throw new Error(`Duplicate AI auth capability "${product.id}/${offering.id}/${capability.protocol}"`);
      }
      authProtocols.add(capability.protocol);
    }
    const upstreamProtocols = new Set<string>();
    for (const capability of offering.upstream) {
      const key = `${capability.capability}:${capability.protocol}`;
      if (!capability.protocol || upstreamProtocols.has(key)) {
        throw new Error(`Duplicate AI upstream capability "${product.id}/${offering.id}/${key}"`);
      }
      upstreamProtocols.add(key);
    }
  }
}

export function normalizeProviderId(provider: string): string {
  return provider.trim().toLowerCase();
}

function normalizeKey(value: string): string {
  return value.trim().toLowerCase();
}
