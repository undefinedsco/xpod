import { createHash } from 'node:crypto';

import { GatewayProtocolError } from '../errors';
import { customModelsFromMetadata, type CustomProviderModel } from '../connect';
import { inferProviderModelType } from '../models/ProviderModelType';
import {
  normalizeProviderId,
  type ProviderAuthMode,
  type ProviderCapabilities,
  type ProviderDescriptor,
  type ProviderModelDescriptor,
  type ProviderRegistry,
} from '../providers/ProviderRegistry';
import { lookupModelsDevModelDescriptor } from '../providers/ModelsDevCatalog';
import type { ProviderRuntimeCredential } from '../providers/ProviderRuntimeAdapter';
import {
  RotationCursorUnavailableError,
  type SessionAffinityStore,
} from './SessionAffinityStore';
import type { OfferingDispatchDecision } from '../providers/OfferingAuthorization';
import {
  credentialRoutingScope,
  mergeRuntimeCredential,
  offeringRuntimeCredential,
  resolveDispatchOffering,
  sameCredentialRoutingScope,
  type CredentialRoutingBoundary,
} from './CredentialRoutingScope';
import type { AuthContext } from '../../auth/AuthContext';
import type { GatewayAudioProtocol, GatewayDecisionProtocol, GatewayModelProtocol, GatewayProtocol } from '../types';
import { gatewayModelIdentity } from '../models/GatewayModelProjection';
import { EmbeddingModelPolicy } from '../../../ai/service/EmbeddingModelPolicy';

export type GatewayCredentialHealth = 'healthy' | 'reauthRequired' | 'disabled' | 'error' | 'invalid' | 'unknown';
export type GatewayQuotaStatus = 'available' | 'unsupported' | 'exhausted' | 'error';
export type ModelRouteSource =
  | 'alias'
  | 'explicit-provider'
  | 'exact-model'
  | 'default-provider'
  | 'default-model';

export interface GatewayCredentialCandidate {
  /** Deployment-owned credentials stay separate from the user's Pod. */
  source?: 'platform';
  id: string;
  credentialIri: string;
  provider: string;
  authMode: ProviderAuthMode;
  enabled: boolean;
  priority?: number;
  models?: string[];
  /** Display names the Pod recorded for `models`, keyed by model id. */
  modelNames?: Record<string, string>;
  embeddingModels?: string[];
  /** Validated public model metadata supplied by the deployment-owned gateway. */
  modelProjections?: GatewayModelProjection[];
  customModels?: CustomProviderModel[];
  defaultModel?: string;
  health?: GatewayCredentialHealth;
  quota?: {
    status: GatewayQuotaStatus;
  };
  cooldownUntil?: Date;
  metadata?: Record<string, unknown>;
  /**
   * Stored explicit runtime configuration (Pod record). It wins over the
   * metadata-supplied runtime fields, exactly as it does at dispatch time.
   */
  runtimeCredential?: ProviderRuntimeCredential;
}

export interface ModelRouterCredentialLookupInput {
  webId: string;
  deployment: string;
  auth?: AuthContext;
  explicitCredentialId?: string;
  signal?: AbortSignal;
}

export interface ModelRouterOptions {
  registry: ProviderRegistry;
  affinityStore: SessionAffinityStore;
  credentials(input: ModelRouterCredentialLookupInput): Promise<GatewayCredentialCandidate[]>;
  selectionRepository?: GatewayModelSelectionRepository;
  defaultProvider?: string;
  defaultModel?: string;
  /** Deployment policy for embedding models; defaults to allow-all (Local). */
  embeddingModelPolicy?: EmbeddingModelPolicy;
  now?: () => Date;
  /**
   * Program-side dispatch evidence for offerings that declare one. Routing asks this
   * before any credential is opened, so a generic request cannot select a declared
   * offering on the strength of its key, label, prompt or model name alone.
   */
  dispatchEvidence?: DispatchEvidenceProvider;
}

/**
 * Proves that this request is spending an owner's key through an entry point whose
 * authority the deployment itself established (the sealed task-layer grant).
 *
 * Absent, unavailable or `false` all mean "no evidence", which is how the offering's
 * dispatch requirement stays fail-closed.
 */
export interface DispatchEvidenceProvider {
  verify(input: { webId: string; auth?: AuthContext }): Promise<boolean>;
}

export interface GatewayModelSelection {
  provider: string;
  models: Array<string | {
    id: string;
    modelType?: string;
    status?: 'active' | 'inactive';
    displayName?: string;
  }>;
  version?: string;
  defaultModel?: string;
}

export interface GatewayModelSelectionRepository {
  listActiveSelections(input: {
    webId: string;
    auth?: AuthContext;
  }): Promise<GatewayModelSelection[]>;
}

export interface GatewayModelRoutingSummary {
  tier: 'tier0' | 'tier1' | 'tier2';
  online: boolean;
  health?: 'healthy' | 'degraded' | 'offline' | 'unknown';
  latency_ms?: number;
  node_id?: string;
  isolation_mode?: 'in-process' | 'external-http-sidecar' | 'remote-api';
}

export interface GatewayModelProjection {
  id: string;
  object: 'model';
  owned_by: string;
  context_window?: number;
  capabilities?: ProviderCapabilities;
  protocols?: GatewayModelProtocol[];
  custom?: boolean;
  display_name?: string;
  modalities?: {
    input?: string[];
    output?: string[];
  };
  custom_capabilities?: string[];
  /** Server-issued request id when the raw model id alone is ambiguous. */
  xpod_route_id?: string;
  /** Optional runtime tier summary for client-side Tier 0/1/2 selection and display. */
  xpod_routing?: GatewayModelRoutingSummary;
}

export interface ModelRouterVisibleModelsInput {
  webId: string;
  deployment: string;
  auth?: AuthContext;
}

export interface ModelRouteInput {
  webId: string;
  deployment: string;
  auth?: AuthContext;
  signal?: AbortSignal;
  model?: string;
  embedding?: boolean;
  conversationId?: string;
  explicitCredentialId?: string;
  rawPrompt?: string;
  /**
   * Protocol the caller will dispatch with. Endpoint scope is resolved for this
   * protocol, because one offering may declare a different endpoint per
   * protocol (Messages vs Chat vs Responses). Omitted by callers that resolve a
   * connection without dispatching; those get the conservative all-protocol
   * identity instead of being narrowed to Chat.
   */
  protocol?: GatewayProtocol | GatewayDecisionProtocol;
  /**
   * In-flight replacement only: the credential whose transient failure is being
   * retried. The replacement must bill through the same program-declared
   * offering, otherwise the retry would silently enable a different billing
   * contract. Omitted for every independent (new) request.
   */
  preserveOfferingOf?: GatewayCredentialCandidate;
}

export interface IndexModelRouteInput extends ModelRouterCredentialLookupInput {
  provider: string;
  model: string;
  /** Persist the selected connection for the job so a paused batch cannot change billing accounts. */
  explicitCredentialId?: string;
  explicitCredentialIri?: string;
}

export interface IndexModelRoute {
  provider: string;
  model: string;
  credential: GatewayCredentialCandidate;
  baseUrl: string;
}

export interface ModelRouteFailoverState {
  allowedBeforeFirstEvent: boolean;
  committed: boolean;
  clientEventEmitted: boolean;
}

export interface ModelRouteResult {
  provider: ProviderDescriptor;
  model: string;
  credential: GatewayCredentialCandidate;
  source: ModelRouteSource;
  affinityKey?: string;
  failover: ModelRouteFailoverState;
}

interface ResolvedModelTarget {
  providerId: string;
  model: string;
  source: ModelRouteSource;
}

interface VisibleModelTarget extends ResolvedModelTarget {
  projection: GatewayModelProjection;
  selectionDefault: boolean;
}

export class ModelRouter {
  private readonly registry: ProviderRegistry;
  private readonly affinityStore: SessionAffinityStore;
  private readonly credentials: ModelRouterOptions['credentials'];
  private readonly selectionRepository?: GatewayModelSelectionRepository;
  private readonly defaultProvider?: string;
  private readonly defaultModel?: string;
  private readonly embeddingModelPolicy: EmbeddingModelPolicy;
  private readonly now: () => Date;
  private readonly dispatchEvidence?: DispatchEvidenceProvider;

  public constructor(options: ModelRouterOptions) {
    this.registry = options.registry;
    this.affinityStore = options.affinityStore;
    this.credentials = options.credentials;
    this.selectionRepository = options.selectionRepository;
    this.defaultProvider = options.defaultProvider ? normalizeProviderId(options.defaultProvider) : undefined;
    this.defaultModel = options.defaultModel;
    this.embeddingModelPolicy = options.embeddingModelPolicy ?? EmbeddingModelPolicy.allowAll();
    this.now = options.now ?? (() => new Date());
    this.dispatchEvidence = options.dispatchEvidence;
  }

  public async route(
    input: ModelRouteInput,
    excludeCredentialIds: ReadonlySet<string> = new Set(),
  ): Promise<ModelRouteResult> {
    const candidates = await this.credentials({
      webId: input.webId,
      deployment: input.deployment,
      auth: input.auth,
      explicitCredentialId: input.explicitCredentialId,
      signal: input.signal,
    });
    const visibleTargets = await this.visibleTargets(input, candidates);
    const target = input.embedding
      ? await this.resolveEmbeddingTarget(input, candidates, visibleTargets)
      : visibleTargets
        ? this.resolveSelectedTarget(input, visibleTargets)
        : this.resolveTarget(input, candidates);
    const provider = this.registry.requireProvider(target.providerId);
    // A replacement for a transient failure must stay inside the failed
    // credential's billing/authority scope. Resolved once, then filtered here
    // before affinity lookup and any rotation-slot consumption, so an illegal
    // alternate is never written as the pinned route either.
    const replacement = input.preserveOfferingOf;
    const replacementScope = replacement === undefined
      ? undefined
      : this.routingScopeFor(replacement, input.protocol);
    const providerCandidates = candidates
      .filter((candidate) => this.credentialMatchesProvider(candidate, provider.id))
      .filter((candidate) => !excludeCredentialIds.has(candidate.id) && !excludeCredentialIds.has(candidate.credentialIri))
      .filter((candidate) => replacement === undefined
        || this.mayReplace(replacement, replacementScope!, candidate, input.protocol));
    const selected = input.explicitCredentialId
      ? await this.selectExplicitCredential(input, providerCandidates, input.explicitCredentialId, target.model)
      : await this.selectCredential(input, providerCandidates, target);

    if (!selected) {
      // When the only candidates were excluded by subscription admission, say
      // which offering and which piece of evidence is missing instead of the
      // generic "no usable credential": the user can then act on it.
      const blocked = this.admissionBlockDetail(providerCandidates, input.deployment)
        ?? await this.dispatchBlockDetail(providerCandidates, input);
      throw new GatewayProtocolError(
        blocked ? 'Subscription offering is not admitted for this deployment' : 'No usable credential is available for the requested model',
        {
          code: 'credential_unavailable',
          status: 403,
          details: {
            provider: provider.id,
            model: target.model,
            ...(blocked ?? {}),
          },
        },
      );
    }

    if (input.conversationId && !input.explicitCredentialId) {
      await this.affinityStore.set({
        deployment: input.deployment,
        webId: input.webId,
        conversationId: input.conversationId,
        provider: provider.id,
        credentialId: selected.id,
      });
    }

    return {
      provider,
      model: target.model,
      credential: selected,
      source: target.source,
      affinityKey: input.conversationId ? this.affinityStore.affinityKey({
        deployment: input.deployment,
        webId: input.webId,
        conversationId: input.conversationId,
        provider: provider.id,
      }) : undefined,
      failover: {
        allowedBeforeFirstEvent: !input.explicitCredentialId,
        committed: false,
        clientEventEmitted: false,
      },
    };
  }

  /** Internal index workloads use a specific embedding setup and never switch to a different model. */
  public async routeForIndex(
    input: IndexModelRouteInput,
    candidates?: readonly GatewayCredentialCandidate[],
  ): Promise<IndexModelRoute | undefined> {
    const product = this.registry.getProduct(this.registry.resolveManagedProviderId(input.provider) ?? input.provider);
    if (!product || !this.embeddingModelPolicy.isAllowed({ provider: product.id, model: input.model }) ||
        !this.registry.listManagedEmbeddingModels(product.id).some((model) => model.id === input.model)) {
      return undefined;
    }
    const endpoints = new Map<GatewayCredentialCandidate, string>();
    const eligible = (candidates ?? await this.credentials(input)).filter((candidate) => {
      if (!this.credentialMatchesProvider(candidate, product.id) ||
          (input.explicitCredentialId && candidate.id !== input.explicitCredentialId) ||
          (input.explicitCredentialIri && candidate.credentialIri !== input.explicitCredentialIri)) return false;
      const requested = stringMetadata(candidate.metadata, 'offeringId');
      const offering = requested !== undefined
        ? product.offerings.find(({ id }) => id === requested)
        : product.offerings.find(({ kind, runtimeProviderIds }) =>
          kind === 'api-platform' && runtimeProviderIds.includes(normalizeProviderId(candidate.provider)));
      const endpoint = offering?.endpoints.find(({ protocol }) => protocol === 'chatCompletions');
      if (!offering || !endpoint || offering.lifecycle !== 'active' || !offering.workloads?.includes('index') ||
          candidate.authMode !== 'apiKey' || !offering.authModes.includes('apiKey')) return false;
      endpoints.set(candidate, this.registry.resolveOfferingBaseUrl(product.id, offering, endpoint));
      return true;
    });
    const credential = await this.selectCredential(input, eligible, {
      providerId: product.id, model: input.model, source: 'explicit-provider',
    }, !input.explicitCredentialId && !input.explicitCredentialIri);
    const baseUrl = credential && endpoints.get(credential);
    return credential && baseUrl ? { credential, provider: product.id, model: input.model, baseUrl } : undefined;
  }

  public markClientEventEmitted(route: ModelRouteResult): ModelRouteFailoverState {
    route.failover.clientEventEmitted = true;
    route.failover.committed = true;
    route.failover.allowedBeforeFirstEvent = false;
    return { ...route.failover };
  }

  public canFailOver(route: ModelRouteResult): boolean {
    return route.failover.allowedBeforeFirstEvent
      && !route.failover.committed
      && !route.failover.clientEventEmitted;
  }

  /**
   * Records a volatile rate-limit cooldown for one concrete connection. The
   * canonical credential IRI is the identity, so a 429 against
   * `first-pod/...#first` cannot suppress the healthy `second-pod/...#first`.
   * The durable Pod-scoped `rateLimitResetAt` keeps protecting the exact
   * connection across restarts; this process cache only short-circuits failover
   * within the current run.
   */
  public async recordCooldown(input: {
    webId: string;
    deployment: string;
    credentialId: string;
    credentialIri: string;
    until: Date;
  }): Promise<void> {
    await this.affinityStore.setCooldown(input);
  }

  public async listVisibleModels(input: ModelRouterVisibleModelsInput): Promise<GatewayModelProjection[]> {
    const candidates = await this.credentials({
      webId: input.webId,
      deployment: input.deployment,
      auth: input.auth,
    });
    const selectedTargets = await this.visibleTargets(input, candidates);
    if (selectedTargets) {
      return selectedTargets.map((target) => target.projection);
    }
    return this.credentialVisibleModels(candidates, input.deployment);
  }

  private async visibleTargets(
    input: ModelRouteInput | ModelRouterVisibleModelsInput,
    candidates: GatewayCredentialCandidate[],
  ): Promise<VisibleModelTarget[] | undefined> {
    if (!this.selectionRepository) {
      return undefined;
    }
    const selections = await this.selectionRepository.listActiveSelections({
      webId: input.webId,
      auth: input.auth,
    });
    const selectionByProvider = new Map<string, GatewayModelSelection>();
    for (const selection of selections) {
      const providerId = normalizeProviderId(selection.provider);
      if (!selectionByProvider.has(providerId)) {
        selectionByProvider.set(providerId, selection);
      }
    }

    const targets: VisibleModelTarget[] = [];
    for (const provider of this.orderedProviders(candidates, input.deployment)) {
      const providerId = normalizeProviderId(provider.id);
      const selection = selectionByProvider.get(providerId);
      if (!selection) {
        continue;
      }
      const providerCandidates = candidates
        .filter((candidate) => this.isCredentialModelVisible(candidate, input.deployment))
        .filter((candidate) => this.credentialMatchesProvider(candidate, providerId));
      const customModelsById = collectCustomModelsById(providerCandidates);
      const seen = new Set<string>();
      const activeModels = selection.models
        .map((selected) => typeof selected === 'string' ? { id: selected } : selected)
        .filter((model) => model.status !== 'inactive');
      for (const selected of activeModels) {
        const model = modelIdentity(selected.id);
        const modelKey = model.toLowerCase();
        if (!model || seen.has(modelKey)) {
          continue;
        }
        seen.add(modelKey);
        if (!await this.hasUsableCredential(input, candidates, providerId, model)) {
          continue;
        }
        targets.push({
          providerId,
          model,
          source: 'exact-model',
          selectionDefault: Boolean(selection.defaultModel && sameModel(selection.defaultModel, selected.id)),
          projection: modelProjection(provider, model, selected.displayName, customModelsById.get(modelKey)),
        });
      }
    }
    const seen = new Set(targets.map((target) => gatewayModelIdentity(target.projection)));
    const platformCandidates = candidates.filter((candidate) => candidate.source === 'platform');
    for (const projection of this.credentialVisibleModels(platformCandidates, input.deployment)) {
      const identity = gatewayModelIdentity(projection);
      if (!seen.has(identity)) {
        seen.add(identity);
        targets.push({
          providerId: projection.owned_by,
          model: projection.id,
          source: 'exact-model',
          selectionDefault: platformCandidates.some((candidate) =>
            candidate.provider === projection.owned_by && candidate.defaultModel === projection.id),
          projection,
        });
      }
    }
    return targets;
  }

  private async resolveEmbeddingTarget(
    input: ModelRouteInput,
    candidates: GatewayCredentialCandidate[],
    visibleTargets?: VisibleModelTarget[],
  ): Promise<ResolvedModelTarget> {
    const model = input.model?.trim();
    if (!model) throw noModelAvailableError();
    const targets = visibleTargets ?? this.credentialVisibleModels(candidates, input.deployment).map((projection) => ({
      providerId: projection.owned_by,
      model: projection.id,
      source: 'exact-model' as const,
      selectionDefault: false,
      projection,
    }));
    const eligible: VisibleModelTarget[] = [];
    for (const target of targets) {
      if (await this.hasUsableCredential(input, candidates, target.providerId, target.model)) {
        eligible.push(target);
      }
    }
    return this.resolveSelectedTarget(input, eligible);
  }

  private canEmbed(candidate: GatewayCredentialCandidate, model: string): boolean {
    const { authMode } = candidate;
    if (candidate.source === 'platform'
      || (authMode !== 'apiKey' && authMode !== 'browserAssistedApiKey' && authMode !== 'local')) return false;
    const provider = this.routeProviderIdForCredential(candidate);
    if (!this.embeddingModelPolicy.isAllowed({ provider, model })) return false;
    const product = this.registry.getProduct(provider) ?? this.registry.getProduct(candidate.provider);
    const dispatch = resolveDispatchOffering(product, {
      ...candidate,
      offeringId: stringMetadata(candidate.metadata, 'offeringId'),
    });
    const offering = dispatch.offering;
    if (dispatch.incompatibleOffering || (offering && (
      (offering.kind !== 'api-platform' && offering.kind !== 'local')
      || !offering.endpoints.some((endpoint) => endpoint.protocol === 'chatCompletions')
    ))) return false;
    const runtime = mergeRuntimeCredential({
      metadata: candidate.metadata,
      stored: candidate.runtimeCredential,
      offering: offeringRuntimeCredential(offering, 'chatCompletions'),
    });
    if (runtime?.compatibility === 'anthropic') return false;
    if (candidate.embeddingModels?.includes(model)
      || this.registry.listManagedEmbeddingModels(provider).some((item) => item.id === model)) return true;
    const customModels = candidate.customModels ?? customModelsFromMetadata(candidate.metadata);
    if (customModels.some((item) => item.id === model && item.capabilities?.includes('embedding'))) return true;
    return candidate.models?.includes(model) === true && inferProviderModelType({}, model) === 'embedding';
  }

  private async hasUsableCredential(
    input: ModelRouteInput | ModelRouterVisibleModelsInput,
    candidates: GatewayCredentialCandidate[],
    providerId: string,
    model: string,
  ): Promise<boolean> {
    for (const candidate of candidates) {
      if (!this.credentialMatchesProvider(candidate, providerId)) {
        continue;
      }
      if (await this.isCredentialUsable(input, candidate, model)) {
        return true;
      }
    }
    return false;
  }

  private resolveTarget(
    input: ModelRouteInput,
    candidates: GatewayCredentialCandidate[],
  ): ResolvedModelTarget {
    const requestedModel = input.model?.trim();
    if (requestedModel) {
      // Published ids are opaque upstream identifiers, including slashes and
      // names that also happen to be configured aliases.
      const published = this.credentialVisibleModels(candidates, input.deployment).find((model) => model.id === requestedModel);
      if (published) {
        return { providerId: published.owned_by, model: published.id, source: 'exact-model' };
      }
      const alias = this.registry.resolveAlias(requestedModel);
      if (alias) {
        return {
          providerId: normalizeProviderId(alias.provider),
          model: alias.model,
          source: 'alias',
        };
      }

      const explicit = this.parseExplicitProviderModel(requestedModel);
      if (explicit && !this.registry.getProvider(explicit.providerId)) {
        throw new GatewayProtocolError('Unknown provider in explicit model route', {
          code: 'invalid_request',
          status: 400,
          details: {
            provider: explicit.providerId,
            model: explicit.model,
          },
        });
      }
      if (explicit) {
        return {
          ...explicit,
          source: 'explicit-provider',
        };
      }

      const exact = this.findExactModelTarget(requestedModel, candidates, input.deployment);
      if (exact) {
        return exact;
      }
    }

    const defaultProviderTarget = this.findDefaultProviderTarget(requestedModel, candidates);
    if (defaultProviderTarget) {
      return defaultProviderTarget;
    }

    const defaultModelTarget = this.findDefaultModelTarget(candidates);
    if (defaultModelTarget) {
      return defaultModelTarget;
    }

    throw new GatewayProtocolError('Unable to resolve model route', {
      code: 'invalid_request',
      status: 400,
      details: { model: input.model },
    });
  }

  private resolveSelectedTarget(
    input: ModelRouteInput,
    visibleTargets: VisibleModelTarget[],
  ): ResolvedModelTarget {
    const requestedModel = input.model?.trim();
    if (requestedModel) {
      const publishedMatches = visibleTargets.filter((target) => target.projection.id === requestedModel);
      const published = publishedMatches.find((target) => target.selectionDefault) ?? publishedMatches[0];
      if (published) {
        return { providerId: published.providerId, model: published.model, source: 'exact-model' };
      }
      const alias = this.registry.resolveAlias(requestedModel);
      if (alias) {
        const visible = visibleTargets.find((target) =>
          target.providerId === normalizeProviderId(alias.provider)
          && this.visibleTargetMatches(target, alias.model));
        if (!visible) throw modelNotAvailableError(requestedModel);
        return {
          providerId: normalizeProviderId(alias.provider),
          model: visible.model,
          source: 'alias',
        };
      }

      const explicit = this.parseExplicitProviderModel(requestedModel);
      if (explicit && !this.registry.getProvider(explicit.providerId)) {
        throw new GatewayProtocolError('Unknown provider in explicit model route', {
          code: 'invalid_request',
          status: 400,
          details: {
            provider: explicit.providerId,
            model: explicit.model,
          },
        });
      }
      if (explicit) {
        const visible = visibleTargets.find((target) =>
          target.providerId === explicit.providerId
          && this.visibleTargetMatches(target, explicit.model));
        if (!visible) throw modelNotAvailableError(requestedModel);
        return {
          providerId: explicit.providerId,
          model: visible.model,
          source: 'explicit-provider',
        };
      }

      const exactMatches = visibleTargets.filter((target) => this.visibleTargetMatches(target, requestedModel));
      const exact = exactMatches.find((target) => target.selectionDefault) ?? exactMatches[0];
      if (exact) {
        return {
          providerId: exact.providerId,
          model: exact.model,
          source: 'exact-model',
        };
      }
      throw modelNotAvailableError(requestedModel);
    }

    const defaultProviderTarget = this.findSelectedDefaultProviderTarget(requestedModel, visibleTargets);
    if (defaultProviderTarget) {
      return defaultProviderTarget;
    }

    const defaultModelTarget = this.findSelectedDefaultModelTarget(visibleTargets);
    if (defaultModelTarget) {
      return defaultModelTarget;
    }

    throw noModelAvailableError();
  }

  private visibleTargetMatches(target: VisibleModelTarget, requestedModel: string): boolean {
    if (sameModel(target.model, requestedModel)) {
      return true;
    }
    const descriptor = this.registry.getProvider(target.providerId)?.models.find((model) => sameModel(model.id, target.model));
    return Boolean(descriptor?.aliases?.some((alias) => sameModel(alias, requestedModel)));
  }

  private findSelectedDefaultProviderTarget(
    requestedModel: string | undefined,
    visibleTargets: VisibleModelTarget[],
  ): ResolvedModelTarget | undefined {
    if (!this.defaultProvider || requestedModel) {
      return undefined;
    }
    const providerTargets = visibleTargets.filter((target) => target.providerId === this.defaultProvider);
    const preferredModel = this.defaultModel
      ?? providerTargets.find((target) => target.selectionDefault)?.model;
    const target = preferredModel
      ? providerTargets.find((item) => sameModel(item.model, preferredModel))
      : providerTargets[0];
    if (!target) {
      return undefined;
    }
    return {
      providerId: this.defaultProvider,
      model: target.model,
      source: this.defaultModel || target.selectionDefault ? 'default-model' : 'default-provider',
    };
  }

  private findSelectedDefaultModelTarget(
    visibleTargets: VisibleModelTarget[],
  ): ResolvedModelTarget | undefined {
    const selectionDefault = visibleTargets.find((target) => target.selectionDefault);
    if (selectionDefault) {
      return {
        providerId: selectionDefault.providerId,
        model: selectionDefault.model,
        source: 'default-model',
      };
    }
    return visibleTargets[0]
      ? {
        providerId: visibleTargets[0].providerId,
        model: visibleTargets[0].model,
        source: 'default-model',
      }
      : undefined;
  }

  private parseExplicitProviderModel(model: string): { providerId: string; model: string } | undefined {
    const slash = model.indexOf('/');
    if (slash <= 0 || slash === model.length - 1) {
      return undefined;
    }
    return {
      providerId: normalizeProviderId(model.slice(0, slash)),
      model: model.slice(slash + 1),
    };
  }

  private findExactModelTarget(
    model: string,
    candidates: GatewayCredentialCandidate[],
    deployment: string,
  ): ResolvedModelTarget | undefined {
    const modelPreference = (candidate: GatewayCredentialCandidate, modelId: string): number =>
      this.isCredentialModelVisible(candidate, deployment) && credentialSupportsModel(candidate, modelId)
        ? (candidate.source === 'platform' ? 1 : 2) : 0;
    const orderedCandidates = [...candidates].sort((left, right) => modelPreference(right, model) - modelPreference(left, model));
    const providerPreference = (providerId: string, modelId: string): number => Math.max(0, ...orderedCandidates
      .filter((candidate) => this.credentialMatchesProvider(candidate, providerId))
      .map((candidate) => modelPreference(candidate, modelId)));
    const registryMatches = this.registry.findModel(model).sort((left, right) =>
      providerPreference(right.provider.id, right.model.id) - providerPreference(left.provider.id, left.model.id));
    if (registryMatches.length > 0) {
      const candidateMatch = registryMatches.find((match) =>
        candidates.some((candidate) =>
          this.isCredentialModelVisible(candidate, deployment)
          && this.credentialMatchesProvider(candidate, match.provider.id)
          && credentialSupportsModel(candidate, match.model.id)));
      // A compatible endpoint can explicitly offer a catalog model without
      // belonging to its original provider. Unrestricted credentials alone do
      // not establish that cross-provider route.
      if (!candidateMatch) {
        const declaredCandidate = orderedCandidates.find((candidate) =>
          this.isCredentialModelVisible(candidate, deployment) && candidate.models !== undefined && credentialSupportsModel(candidate, model));
        if (declaredCandidate) {
          return {
            providerId: this.routeProviderIdForCredential(declaredCandidate),
            model,
            source: 'exact-model',
          };
        }
      }
      const match = candidateMatch ?? registryMatches[0];
      return {
        providerId: normalizeProviderId(match.provider.id),
        model: match.model.id,
        source: 'exact-model',
      };
    }

    const candidate = orderedCandidates.find((item) => this.isCredentialModelVisible(item, deployment) && credentialSupportsModel(item, model));
    if (candidate) {
      return {
        providerId: this.routeProviderIdForCredential(candidate),
        model,
        source: 'exact-model',
      };
    }
    return undefined;
  }

  private findDefaultProviderTarget(
    requestedModel: string | undefined,
    candidates: GatewayCredentialCandidate[],
  ): ResolvedModelTarget | undefined {
    if (!this.defaultProvider || requestedModel) {
      return undefined;
    }
    const credential = candidates.find((item) => this.credentialMatchesProvider(item, this.defaultProvider!));
    const model = this.defaultModel
      ?? credential?.defaultModel
      ?? credential?.models?.[0]
      ?? this.registry.requireProvider(this.defaultProvider).models[0]?.id;
    if (!model) {
      return undefined;
    }
    return {
      providerId: this.defaultProvider,
      model,
      source: this.defaultModel ? 'default-model' : 'default-provider',
    };
  }

  private findDefaultModelTarget(candidates: GatewayCredentialCandidate[]): ResolvedModelTarget | undefined {
    for (const candidate of candidates) {
      const model = candidate.defaultModel ?? candidate.models?.[0];
      if (model) {
        const providerId = this.routeProviderIdForCredential(candidate);
        return {
          providerId,
          model,
          source: 'default-model',
        };
      }
    }
    for (const provider of this.registry.listProviders()) {
      const model = provider.models[0]?.id;
      if (model && candidates.some((candidate) => normalizeProviderId(candidate.provider) === normalizeProviderId(provider.id))) {
        return {
          providerId: normalizeProviderId(provider.id),
          model,
          source: 'default-model',
        };
      }
    }
    return undefined;
  }

  /**
   * The dispatch declaration that would refuse this request, if any.
   *
   * Kept separate from `admissionBlocks` because the two questions differ: subscription
   * admission is decided from the catalog and a stored row, while dispatch evidence has
   * to be verified per request. Both are asked before a credential is used.
   */
  private async dispatchBlock(
    candidate: GatewayCredentialCandidate,
    deployment: string,
    auth: AuthContext | undefined,
    webId: string,
  ): Promise<OfferingDispatchDecision | undefined> {
    const decision = this.registry.dispatchForCredential({
      provider: this.routeProviderIdForCredential(candidate),
      offeringId: stringMetadata(candidate.metadata, 'offeringId'),
      deployment: deployment === 'cloud' ? 'cloud' : 'local',
    });
    if (!decision || decision.status === 'admitted') return undefined;
    // A deployment rule is not something a request can prove its way past: only the
    // grant requirement is satisfiable, and only by verified server-owned evidence.
    if (decision.code !== 'execution_grant_unverified') return decision;
    const verified = this.dispatchEvidence
      ? await this.dispatchEvidence.verify({ webId, auth }).catch(() => false)
      : false;
    return verified ? undefined : decision;
  }

  /** Which declared dispatch requirement refused these candidates, for the 403 detail. */
  private async dispatchBlockDetail(
    candidates: GatewayCredentialCandidate[],
    input: ModelRouteInput | ModelRouterVisibleModelsInput,
  ): Promise<{ offeringId: string; reason: string; message?: string } | undefined> {
    for (const candidate of candidates) {
      if (candidate.source === 'platform') continue;
      const decision = await this.dispatchBlock(candidate, input.deployment, input.auth, input.webId);
      if (!decision) continue;
      return {
        offeringId: stringMetadata(candidate.metadata, 'offeringId') ?? '',
        reason: decision.code,
        ...(decision.reason ? { message: decision.reason } : {}),
      };
    }
    return undefined;
  }

  private async selectExplicitCredential(
    input: ModelRouteInput,
    candidates: GatewayCredentialCandidate[],
    credentialId: string,
    model: string,
  ): Promise<GatewayCredentialCandidate> {
    const selected = candidates.find((candidate) => candidate.id === credentialId || candidate.credentialIri === credentialId);
    if (!selected || !await this.isCredentialUsable(input, selected, model)) {
      // Naming a credential explicitly does not bypass admission: report the same
      // missing evidence instead of a generic "not available", so a stored CLI
      // session is explained rather than silently skipped.
      const blocked = selected
        ? this.admissionBlocks(selected, input.deployment)
          ? this.admissionBlockDetail([selected], input.deployment)
          : await this.dispatchBlockDetail([selected], input)
        : undefined;
      throw new GatewayProtocolError('Requested credential is not available for this model', {
        code: 'credential_unavailable',
        status: 403,
        details: { credentialId, ...(blocked ?? {}) },
      });
    }
    return selected;
  }

  private async selectCredential(
    input: ModelRouteInput,
    candidates: GatewayCredentialCandidate[],
    target: ResolvedModelTarget,
    rotate = true,
  ): Promise<GatewayCredentialCandidate | undefined> {
    const usable: GatewayCredentialCandidate[] = [];
    for (const candidate of candidates) {
      if (await this.isCredentialUsable(input, candidate, target.model)) {
        usable.push(candidate);
      }
    }
    usable.sort(compareCredentialPriority);

    if (input.conversationId) {
      const affinity = await this.affinityStore.get({
        deployment: input.deployment,
        webId: input.webId,
        conversationId: input.conversationId,
        provider: target.providerId,
      });
      const existing = affinity
        ? usable.find((candidate) => candidate.id === affinity.credentialId)
        : undefined;
      if (existing) {
        return existing;
      }
      const bound = affinity && candidates.find(candidate => candidate.id === affinity.credentialId);
      if (bound?.enabled && bound.quota?.status === 'exhausted' && credentialSupportsModel(bound, target.model)) {
        // A later request in the same conversation must preserve the hard
        // quota decision, even though the exhausted row is no longer eligible.
        throw new GatewayProtocolError('The connection bound to this conversation has exhausted its quota', {
          code: 'provider_error', status: 429,
          details: { provider: target.providerId, model: target.model, classification: 'quota_exhausted' },
        });
      }
    }

    // An index job or an explicit pin is bound to a credential and must not
    // rotate away from it.
    if (!rotate) {
      return usable[0];
    }

    return this.selectEqualPriorityCredential(input, usable, target, input.protocol);
  }

  /**
   * Equal-priority connections rotate through one cursor scoped to the owner,
   * resolved provider and canonical eligible pool. A lower-priority connection
   * is never used while a best-priority connection is eligible. The cursor is
   * read only after affinity and explicit pinning have had their chance, so an
   * existing conversation does not consume rotation slots.
   *
   * Rotation is limited to the routing scope of the first candidate the
   * established sort already chose - the same scope transient-failure
   * replacement uses. An included token plan and a metered API platform can
   * share a model, a runtime provider id and even a base URL, but they are
   * different offerings; alternating them would silently switch who bills the
   * request. The anchor is the pre-existing sorted winner, so preference and
   * priority order are untouched - only the set of legal alternates narrows to
   * its own scope.
   */
  private async selectEqualPriorityCredential(
    input: ModelRouterCredentialLookupInput,
    usable: GatewayCredentialCandidate[],
    target: ResolvedModelTarget,
    protocol: GatewayProtocol | GatewayDecisionProtocol | undefined,
  ): Promise<GatewayCredentialCandidate | undefined> {
    if (usable.length === 0) {
      return undefined;
    }
    const bestPriority = usable[0].priority ?? 100;
    const bestPriorityGroup = usable.filter((candidate) => (candidate.priority ?? 100) === bestPriority);
    const group = this.equalPriorityRotationGroup(bestPriorityGroup, protocol);
    // No rotation decision to make, and no cursor state to grow.
    if (group.length === 1) {
      return group[0];
    }
    const advance = this.affinityStore.nextRotationSlot?.bind(this.affinityStore);
    if (!advance) {
      throw new GatewayProtocolError(
        'AI gateway affinity store cannot coordinate equal-priority connection rotation',
        { code: 'provider_error', status: 503 },
      );
    }
    // One cursor per owner/provider/pool. Scoping by the canonical eligible
    // group prevents a model with a different permission-matched pool from
    // consuming this pool's turns, without storing arbitrary model names.
    let slot: number;
    try {
      slot = await advance({
        deployment: input.deployment,
        webId: input.webId,
        provider: target.providerId,
        pool: rotationPoolFingerprint(bestPriority, group, protocol),
      });
    } catch (error) {
      // Only the typed coordination failure is translated; a Redis/network
      // failure keeps its original identity instead of being swallowed.
      if (error instanceof RotationCursorUnavailableError) {
        throw new GatewayProtocolError(error.message, {
          code: 'provider_error',
          status: 503,
          cause: error,
        });
      }
      throw error;
    }
    return group[slot % group.length];
  }

  /**
   * The legal equal-priority rotation group, anchored on the candidate the
   * established sort already preferred.
   *
   * The group is exactly the anchor's routing scope: the same provable catalog
   * offering and the same effective authorized upstream destination. An
   * unprovable boundary rotates alone rather than being guessed into a pool,
   * while a provider the catalog does not model is compared by its destination
   * alone so existing deployment-specific routes keep alternating.
   */
  private equalPriorityRotationGroup(
    bestPriorityGroup: GatewayCredentialCandidate[],
    protocol: GatewayProtocol | GatewayDecisionProtocol | undefined,
  ): GatewayCredentialCandidate[] {
    const anchor = bestPriorityGroup[0];
    const anchorScope = this.routingScopeFor(anchor, protocol);
    if (anchorScope.kind !== 'scope') {
      return [anchor];
    }
    return bestPriorityGroup.filter((candidate) =>
      sameCredentialRoutingScope(this.routingScopeFor(candidate, protocol), anchorScope));
  }

  private async isCredentialUsable(
    input: ModelRouteInput,
    candidate: GatewayCredentialCandidate,
    model: string,
  ): Promise<boolean> {
    if (!this.isCredentialEligible(candidate, input.deployment)) {
      return false;
    }
    if (await this.dispatchBlock(candidate, input.deployment, input.auth, input.webId)) {
      return false;
    }
    const cooldownUntil = await this.effectiveCooldownUntil(input, candidate);
    if (cooldownUntil && cooldownUntil.getTime() > this.now().getTime()) {
      return false;
    }
    return credentialSupportsModel(candidate, model) && (!input.embedding || this.canEmbed(candidate, model));
  }

  /**
   * Whether a credential candidate is currently eligible on its own availability signals:
   * enabled, healthy and not quota-exhausted. Routing, model visibility and the gateway's
   * post-renewal reload share this predicate so a row disabled or marked reauth-required between
   * a credential lifecycle write and its next use is never handed to the provider runtime.
   */
  public isCredentialEligible(candidate: GatewayCredentialCandidate, deployment: string): boolean {
    const provider = this.registry.getProvider(this.routeProviderIdForCredential(candidate));
    return (!provider?.deploymentManaged || candidate.source === 'platform')
      && candidate.enabled
      && (!candidate.health || candidate.health === 'healthy')
      && candidate.quota?.status !== 'exhausted'
      && !this.admissionBlocks(candidate, deployment);
  }

  /**
   * Subscription admission is a program-side declaration, not a stored signal: a
   * credential for an offering whose declaration is not admitted here cannot be
   * selected, listed, refreshed or dispatched for this workload, however it was
   * obtained. Offerings without a declaration (ordinary API keys, local services,
   * custom endpoints) are untouched.
   */
  private admissionBlockDetail(
    candidates: GatewayCredentialCandidate[],
    deployment: string,
  ): { offeringId: string; reason: string; message?: string } | undefined {
    for (const candidate of candidates) {
      if (candidate.source === 'platform') continue;
      const admission = this.registry.admissionForCredential({
        provider: this.routeProviderIdForCredential(candidate),
        authMode: candidate.authMode,
        offeringId: stringMetadata(candidate.metadata, 'offeringId'),
        deployment: deployment === 'cloud' ? 'cloud' : 'local',
      });
      if (admission?.decision.status !== 'unavailable') continue;
      return {
        offeringId: admission.offering.id,
        reason: admission.decision.code,
        ...(admission.decision.reason ? { message: admission.decision.reason } : {}),
      };
    }
    return undefined;
  }

  private admissionBlocks(candidate: GatewayCredentialCandidate, deployment: string): boolean {
    // Deployment-owned credentials are operator-managed and not subscription sessions.
    if (candidate.source === 'platform') return false;
    const decision = this.registry.admissionForCredential({
      provider: this.routeProviderIdForCredential(candidate),
      authMode: candidate.authMode,
      offeringId: stringMetadata(candidate.metadata, 'offeringId'),
      deployment: deployment === 'cloud' ? 'cloud' : 'local',
    })?.decision;
    return decision?.status === 'unavailable';
  }

  private async effectiveCooldownUntil(
    input: ModelRouteInput,
    candidate: GatewayCredentialCandidate,
  ): Promise<Date | undefined> {
    const storedCooldown = await this.affinityStore.getCooldown({
      deployment: input.deployment,
      webId: input.webId,
      credentialId: candidate.id,
      credentialIri: candidate.credentialIri,
    });
    const futureCooldowns = [ candidate.cooldownUntil, storedCooldown ]
      .filter((value): value is Date => value instanceof Date && Number.isFinite(value.getTime()));
    if (futureCooldowns.length === 0) {
      return undefined;
    }
    return futureCooldowns.reduce((latest, value) =>
      value.getTime() > latest.getTime() ? value : latest);
  }

  private credentialMatchesProvider(candidate: GatewayCredentialCandidate, providerId: string): boolean {
    const normalizedProviderId = normalizeProviderId(providerId);
    if (this.registry.getProvider(normalizedProviderId)?.deploymentManaged && candidate.source !== 'platform') {
      return false;
    }
    const candidateProviderId = normalizeProviderId(candidate.provider);
    if (candidateProviderId === normalizedProviderId) {
      return true;
    }
    const product = this.registry.getProduct(normalizedProviderId);
    if (!product || normalizeProviderId(product.id) !== normalizedProviderId) {
      return false;
    }
    const offeringId = stringMetadata(candidate.metadata, 'offeringId');
    const offerings = offeringId
      ? product.offerings.filter((offering) => normalizeProviderId(offering.id) === normalizeProviderId(offeringId))
      : product.offerings;
    return offerings.some((offering) =>
      offering.runtimeProviderIds.some((runtimeProviderId) =>
        normalizeProviderId(runtimeProviderId) === candidateProviderId));
  }

  private routeProviderIdForCredential(candidate: GatewayCredentialCandidate): string {
    const providerId = normalizeProviderId(candidate.provider);
    const product = this.registry.getProduct(providerId);
    if (product) {
      return normalizeProviderId(product.id);
    }
    return providerId;
  }

  /**
   * Whether `candidate` may replace `failed` after a transient failure without
   * silently changing who bills the request or which upstream authority serves
   * it.
   *
   * Billing scope and effective destination come from one shared resolver, the
   * same one that groups equal-priority rotation. Deployment-managed platform
   * capacity is operator-owned rather than a caller's billing contract, so it is
   * judged as its own scope and never pooled with a Pod credential. When the
   * catalog models this product but cannot prove either side's scope, no
   * replacement is legal and the caller keeps the original error.
   */
  private mayReplace(
    failed: GatewayCredentialCandidate,
    failedBoundary: CredentialRoutingBoundary,
    candidate: GatewayCredentialCandidate,
    protocol: GatewayProtocol | GatewayDecisionProtocol | undefined,
  ): boolean {
    if (candidate.source === 'platform' || failed.source === 'platform') {
      // Operator-owned capacity is not a caller's billing contract and may be a
      // different account, so only the same connection is interchangeable. A Pod
      // credential never replaces it, and it never replaces a Pod credential.
      return candidate.source === 'platform'
        && failed.source === 'platform'
        && candidate.credentialIri === failed.credentialIri;
    }
    return sameCredentialRoutingScope(this.routingScopeFor(candidate, protocol), failedBoundary);
  }

  /**
   * The one routing boundary for a connection: provable catalog offering plus
   * the effective authorized upstream destination. Never returns a URL or
   * credential; the endpoint facet is an opaque digest.
   */
  private routingScopeFor(
    candidate: GatewayCredentialCandidate,
    protocol: GatewayProtocol | GatewayDecisionProtocol | undefined,
  ): CredentialRoutingBoundary {
    const product = this.registry.getProduct(this.routeProviderIdForCredential(candidate))
      ?? this.registry.getProduct(candidate.provider);
    const provider = this.registry.getProvider(this.routeProviderIdForCredential(candidate))
      ?? this.registry.getProvider(candidate.provider);
    return credentialRoutingScope({
      product,
      provider,
      protocol,
      credential: {
        provider: candidate.provider,
        authMode: candidate.authMode,
        offeringId: stringMetadata(candidate.metadata, 'offeringId'),
        metadata: candidate.metadata,
        runtimeCredential: candidate.runtimeCredential,
      },
    });
  }

  private credentialVisibleModels(candidates: GatewayCredentialCandidate[], deployment: string): GatewayModelProjection[] {
    const models: GatewayModelProjection[] = [];
    for (const provider of this.orderedProviders(candidates, deployment)) {
      // Identity is scoped to the ordered provider: a raw id another owner also
      // publishes is a different model, while one provider still lists it once.
      const seen = new Set<string>();
      const providerId = normalizeProviderId(provider.id);
      const providerCandidates = candidates
        .filter((candidate) => this.isCredentialModelVisible(candidate, deployment))
        .filter((candidate) => this.credentialMatchesProvider(candidate, providerId));
      if (providerCandidates.length === 0) {
        continue;
      }
      const unrestricted = providerCandidates.some((candidate) => candidate.models === undefined);
      const selected = [
        ...(unrestricted ? provider.models.map((model) => model.id) : []),
        ...providerCandidates.flatMap((candidate) => candidate.models ?? []),
      ];
      const selectedNames = new Map<string, string>();
      for (const candidate of providerCandidates) {
        for (const [id, name] of Object.entries(candidate.modelNames ?? {})) {
          if (!selectedNames.has(id)) {
            selectedNames.set(id, name);
          }
        }
      }
      const platformProjections = new Map(providerCandidates
        .filter((candidate) => candidate.source === 'platform')
        .flatMap((candidate) => candidate.modelProjections ?? [])
        .map((projection) => [projection.id, projection] as const));
      const customModelsById = collectCustomModelsById(providerCandidates);
      for (const model of selected) {
        const platformProjection = platformProjections.get(model);
        const id = modelIdentity(model);
        const projection: GatewayModelProjection = platformProjection
          ? { ...structuredClone(platformProjection), id: model, object: 'model', owned_by: provider.id }
          : modelProjection(provider, model, selectedNames.get(id), customModelsById.get(id.toLowerCase()));
        if (seen.has(projection.id)) {
          continue;
        }
        seen.add(projection.id);
        models.push(projection);
      }
      const registryModelIds = new Set(provider.models.map((model) => modelIdentity(model.id).toLowerCase()));
      for (const credential of providerCandidates) {
        if (credential.models !== undefined && credential.models.length === 0) {
          continue;
        }
        const customModels = credential.customModels ?? customModelsFromMetadata(credential.metadata);
        for (const customModel of customModels) {
          const id = modelIdentity(customModel.id);
          const key = id.toLowerCase();
          if (!id || seen.has(key) || registryModelIds.has(key)) {
            continue;
          }
          seen.add(key);
          const customCapabilities = this.visibleCustomCapabilities(provider.id, id, customModel.capabilities);
          const audioProtocols = inferAudioProtocols(provider, id, undefined, customModel);
          const decisionModel = isDecisionModel(id, undefined, customModel);
          const protocols: GatewayModelProtocol[] = Array.from(new Set<GatewayModelProtocol>([
            ...audioProtocols,
            ...(decisionModel ? ['decisions' as const] : []),
          ]));
          models.push({
            id,
            object: 'model',
            owned_by: provider.id,
            custom: true,
            ...(customModel.displayName ? { display_name: customModel.displayName } : {}),
            ...(decisionModel ? { capabilities: { decision: true } } : {}),
            ...(protocols.length > 0 ? { protocols } : {}),
            ...((customModel.inputModalities?.length || customModel.outputModalities?.length)
              ? {
                  modalities: {
                    ...(customModel.inputModalities?.length ? { input: [...customModel.inputModalities] } : {}),
                    ...(customModel.outputModalities?.length ? { output: [...customModel.outputModalities] } : {}),
                  },
                }
              : {}),
            ...(customCapabilities.length ? { custom_capabilities: customCapabilities } : {}),
          });
        }
      }
    }
    return models;
  }

  private isCredentialModelVisible(candidate: GatewayCredentialCandidate, deployment: string): boolean {
    return this.isCredentialEligible(candidate, deployment)
      && (!candidate.cooldownUntil || candidate.cooldownUntil.getTime() <= this.now().getTime());
  }

  private orderedProviders(candidates: GatewayCredentialCandidate[], deployment: string): ProviderDescriptor[] {
    const hasPersonalCredential = (provider: ProviderDescriptor): boolean => candidates.some((candidate) =>
      candidate.source !== 'platform' && this.isCredentialModelVisible(candidate, deployment) && this.credentialMatchesProvider(candidate, provider.id));
    return this.registry.listProviders().sort((left, right) => Number(hasPersonalCredential(right)) - Number(hasPersonalCredential(left)));
  }

  /**
   * A Pod can declare any capability on a custom model. Embedding is the one
   * capability a deployment gates through its own catalog, so never advertise an
   * embedding model the catalog does not provide. Other declared capabilities
   * keep their existing behavior.
   */
  private visibleCustomCapabilities(
    providerId: string,
    modelId: string,
    capabilities: readonly string[] | undefined,
  ): string[] {
    if (!capabilities?.length) {
      return [];
    }
    return capabilities.filter((capability) =>
      capability.trim().toLowerCase() !== 'embedding'
      || this.embeddingModelPolicy.isAllowed({ provider: providerId, model: modelId }));
  }
}

function modelIdentity(value: string): string {
  const normalized = value.trim();
  const fragment = normalized.lastIndexOf('#');
  return fragment >= 0 ? normalized.slice(fragment + 1) : normalized;
}

function sameModel(left: string, right: string): boolean {
  return modelIdentity(left).toLowerCase() === modelIdentity(right).toLowerCase();
}

export function resolvePublishedModelDescriptor(provider: ProviderDescriptor, modelId: string): ProviderModelDescriptor | undefined {
  return provider.models.find(model => sameModel(model.id, modelId)
    || (model.aliases ?? []).some(alias => sameModel(alias, modelId)))
    ?? lookupModelsDevModelDescriptor(normalizeProviderId(provider.id), modelIdentity(modelId));
}

/**
 * One visible model as the OpenAI-shaped `/v1/models` entry.
 *
 * `display_name` is the same evidence the settings model list shows next to the
 * id: the name the Pod row carries from discovery, or the catalog's name for a
 * model the registry describes. Without it the published list can only be read
 * as raw ids while the provider pages show names for the very same models.
 */
function modelProjection(
  provider: ProviderDescriptor,
  modelId: string,
  displayName?: string,
  customModel?: CustomProviderModel,
): GatewayModelProjection {
  const id = modelIdentity(modelId);
  const descriptor = resolvePublishedModelDescriptor(provider, modelId);
  const name = displayName ?? customModel?.displayName ?? catalogDisplayName(descriptor);
  const audioProtocols = inferAudioProtocols(provider, id, descriptor, customModel);
  const decisionModel = isDecisionModel(id, descriptor, customModel);
  const combinedProtocols = Array.from(new Set<GatewayModelProtocol>([
    ...(descriptor?.protocols ?? []),
    ...audioProtocols,
    ...(decisionModel ? ['decisions' as const] : []),
  ]));
  const protocols: GatewayModelProtocol[] | undefined = combinedProtocols.length > 0
    ? combinedProtocols
    : descriptor?.protocols;
  const capabilities = decisionModel
    ? { ...(descriptor?.capabilities ?? {}), decision: true }
    : descriptor?.capabilities;
  return {
    id,
    object: 'model',
    owned_by: provider.id,
    ...(name ? { display_name: name } : {}),
    ...(descriptor?.contextWindow !== undefined ? { context_window: descriptor.contextWindow } : {}),
    ...(capabilities ? { capabilities } : {}),
    ...(protocols ? { protocols } : {}),
  };
}

const STT_CAPABILITY_TOKENS = new Set([
  'audiotranscriptions',
  'audiotranscription',
  'transcription',
  'transcriptions',
  'stt',
  'asr',
]);
const TTS_CAPABILITY_TOKENS = new Set([
  'audiospeech',
  'speech',
  'tts',
]);
const STT_MODEL_ID_PATTERN = /(?:^|[-_/])(?:whisper|transcribe|asr|stt)(?:$|[-_/])/iu;
const TTS_MODEL_ID_PATTERN = /(?:^|[-_/])(?:tts|speech)(?:$|[-_/])/iu;

function inferAudioProtocols(
  provider: ProviderDescriptor,
  modelId: string,
  descriptor?: ProviderModelDescriptor,
  customModel?: CustomProviderModel,
): GatewayAudioProtocol[] {
  const supportsOpenAiProtocol = provider.protocols.includes('chatCompletions')
    || provider.protocols.includes('responses');
  if (!supportsOpenAiProtocol) {
    return [];
  }
  const protocols = new Set<GatewayAudioProtocol>();
  const sttDisabled = descriptor?.capabilities?.audioTranscriptions === false;
  const ttsDisabled = descriptor?.capabilities?.audioSpeech === false;
  if (!sttDisabled && (descriptor?.capabilities?.audioTranscriptions || descriptor?.protocols?.includes('audioTranscriptions'))) {
    protocols.add('audioTranscriptions');
  }
  if (!ttsDisabled && (descriptor?.capabilities?.audioSpeech || descriptor?.protocols?.includes('audioSpeech'))) {
    protocols.add('audioSpeech');
  }
  for (const rawCapability of customModel?.capabilities ?? []) {
    const token = rawCapability.trim().toLowerCase().replace(/[_-]/gu, '');
    if (!sttDisabled && STT_CAPABILITY_TOKENS.has(token)) {
      protocols.add('audioTranscriptions');
    }
    if (!ttsDisabled && TTS_CAPABILITY_TOKENS.has(token)) {
      protocols.add('audioSpeech');
    }
  }
  const inputModalities = normalizeModalities(customModel?.inputModalities ?? descriptor?.inputModalities);
  const outputModalities = normalizeModalities(customModel?.outputModalities);
  if (!sttDisabled && inputModalities.has('audio') && !inputModalities.has('text')) {
    protocols.add('audioTranscriptions');
  }
  if (!ttsDisabled && outputModalities.has('audio') && !outputModalities.has('text')) {
    protocols.add('audioSpeech');
  }
  const textOnlyInput = inputModalities.has('text') && !inputModalities.has('audio');
  const textOnlyOutput = outputModalities.has('text') && !outputModalities.has('audio');
  if (!sttDisabled && !textOnlyInput && STT_MODEL_ID_PATTERN.test(modelId)) {
    protocols.add('audioTranscriptions');
  }
  if (!ttsDisabled && !textOnlyOutput && TTS_MODEL_ID_PATTERN.test(modelId)) {
    protocols.add('audioSpeech');
  }
  return Array.from(protocols);
}

function isDecisionModel(
  modelId: string,
  descriptor?: ProviderModelDescriptor,
  customModel?: CustomProviderModel,
): boolean {
  if (descriptor?.capabilities?.decision === true || descriptor?.protocols?.includes('decisions')) {
    return true;
  }
  if (customModel?.capabilities?.some((value) => value.trim().toLowerCase() === 'decision')) {
    return true;
  }
  return inferProviderModelType(descriptor?.metadata ?? {}, modelId) === 'decision';
}

function normalizeModalities(modalities: readonly string[] | undefined): Set<string> {
  return new Set((modalities ?? []).map((item) => item.trim().toLowerCase()).filter(Boolean));
}

function collectCustomModelsById(
  candidates: readonly GatewayCredentialCandidate[],
): Map<string, CustomProviderModel> {
  const byId = new Map<string, CustomProviderModel>();
  for (const candidate of candidates) {
    const customModels = candidate.customModels ?? customModelsFromMetadata(candidate.metadata);
    for (const customModel of customModels) {
      const key = modelIdentity(customModel.id).toLowerCase();
      if (key && !byId.has(key)) {
        byId.set(key, customModel);
      }
    }
  }
  return byId;
}

/** Discovery metadata names a model the same way the settings summary does. */
function catalogDisplayName(descriptor: ProviderModelDescriptor | undefined): string | undefined {
  const name = descriptor?.metadata?.name;
  return typeof name === 'string' && name.trim() ? name.trim() : undefined;
}

function modelNotAvailableError(model: string): GatewayProtocolError {
  return new GatewayProtocolError('Requested model is not available for this account', {
    code: 'model_not_available',
    status: 404,
    details: { model },
  });
}

function noModelAvailableError(): GatewayProtocolError {
  return new GatewayProtocolError('No model is available for this account', {
    code: 'no_model_available',
    status: 404,
  });
}

function credentialSupportsModel(candidate: GatewayCredentialCandidate, model: string): boolean {
  const models = candidate.models;
  if (models === undefined) {
    return true;
  }
  if (models.length === 0) {
    return false;
  }
  if (models.some((candidateModel) => candidateModel === model)) {
    return true;
  }
  const customModels = candidate.customModels ?? customModelsFromMetadata(candidate.metadata);
  return customModels.some((customModel) => customModel.id === model);
}

function compareCredentialPriority(
  left: GatewayCredentialCandidate,
  right: GatewayCredentialCandidate,
): number {
  // Locale-independent so every replica reserves the same slot order. The
  // canonical IRI only breaks ties: two Pods may hold connections with the
  // same document-relative id, and the absolute resource still distinguishes
  // them. Ordinary distinct-id ordering is unchanged.
  return (left.priority ?? 100) - (right.priority ?? 100)
    || compareText(left.id, right.id)
    || compareText(left.credentialIri, right.credentialIri);
}

/**
 * Stable, opaque identity for the canonical eligible equal-priority group.
 * Membership is the canonical absolute credential IRI, never the
 * document-relative id: every Pod stores `settings/credentials.ttl#first`, but
 * those are different resources and must not share a cursor. The group is
 * already sorted by priority, id and IRI, so the digest is independent of
 * requested model/Pod input order.
 */
function rotationPoolFingerprint(
  priority: number,
  group: readonly GatewayCredentialCandidate[],
  protocol: GatewayProtocol | GatewayDecisionProtocol | undefined,
): string {
  return createHash('sha256').update(JSON.stringify({
    priority,
    // One protocol's turns must not consume another protocol's cursor: the same
    // offering can expose different endpoint sets per protocol, so the eligible
    // group is protocol-specific even when its membership coincides today.
    protocol: protocol ?? 'any',
    connections: group.map((candidate) => candidate.credentialIri),
  })).digest('hex');
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function stringMetadata(metadata: Record<string, unknown> | undefined, key: string): string | undefined {
  const value = metadata?.[key];
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}
