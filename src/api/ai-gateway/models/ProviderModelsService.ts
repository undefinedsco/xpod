import { commonDiscoveredModelEvidence } from '@undefineds.co/ai-connections-runtime/model-evidence';
import type { GatewayDeployment } from '../auth/InvocationTokenCodec';
import type { AuthContext } from '../../auth/AuthContext';
import type { PodCredentialRepository } from '../connect';
import type { CredentialVault } from '../credentials/CredentialVault';
import {
  executionHostConnectionAdmitted, type ExecutionHostConnection, type ExecutionHostCredentialPool,
} from '../credentials/ExecutionHostConnection';
import { GatewayProtocolError } from '../errors';
import type { ProviderRegistry } from '../providers/ProviderRegistry';
import { normalizeProvider } from '../quota/ProviderQuotaAdapter';
import {
  type DiscoveredProviderModel,
  type ModelsCredentialRecord,
  type ProviderModelDiscoverySource,
  type ProviderModelsAdapter,
  ProviderModelsFetchError,
  ProviderModelsResponseError,
} from './ProviderModelsAdapter';

export interface ProviderModelDiscovery {
  complete?: boolean;
  provider: string;
  credential: string;
  models: DiscoveredProviderModel[];
  observedAt: string;
  source: string;
}

interface ProviderModelLookup {
  webId: string;
  deployment: GatewayDeployment;
  provider: string;
  offeringId?: string;
  credentialId?: string;
  credentialIri?: string;
  custody?: 'execution-host';
  auth?: AuthContext;
  signal?: AbortSignal;
}

interface DiscoveryConnection {
  reference: Pick<ProviderModelDiscoverySource, 'credential' | 'source' | 'offeringId' | 'custody'>;
  selectedModelIds: string[];
  discover(): Promise<DiscoveredProviderModel[]>;
}

export interface ProviderModelsServiceOptions {
  vault: CredentialVault;
  adapters: ProviderModelsAdapter[];
  providerRegistry?: ProviderRegistry;
  credentialRepository?: PodCredentialRepository;
  executionHostPool?: Pick<ExecutionHostCredentialPool, 'provider' | 'list' | 'resolve' | 'recognizes'>;
  credentials?: ModelsCredentialRecord[];
  now?: () => Date;
}

export class ProviderModelsService {
  private readonly vault: CredentialVault;
  private readonly adapters = new Map<string, ProviderModelsAdapter>();
  private readonly protocolHandlers = new Map<string, ProviderModelsAdapter>();
  private readonly providerRegistry?: ProviderRegistry;
  private readonly credentialRepository?: PodCredentialRepository;
  private readonly executionHostPool?: ProviderModelsServiceOptions['executionHostPool'];
  private readonly credentials: ModelsCredentialRecord[];
  private readonly now: () => Date;

  public constructor(options: ProviderModelsServiceOptions) {
    this.vault = options.vault;
    this.providerRegistry = options.providerRegistry;
    this.credentialRepository = options.credentialRepository;
    this.executionHostPool = options.executionHostPool;
    this.credentials = options.credentials ?? [];
    this.now = options.now ?? (() => new Date());
    for (const adapter of options.adapters) {
      if (adapter.provider) this.adapters.set(normalizeProvider(adapter.provider), adapter);
      if (adapter.protocol && !this.protocolHandlers.has(adapter.protocol)) {
        this.protocolHandlers.set(adapter.protocol, adapter);
      }
    }
  }

  public async list(input: ProviderModelLookup): Promise<ProviderModelDiscovery> {
    const provider = normalizeProvider(input.provider);
    const credentialReference = input.credentialId ?? input.credentialIri;
    const reserved = credentialReference && this.executionHostPool?.recognizes(credentialReference);
    if (credentialReference && (reserved || input.custody)) {
      const connection = reserved && await this.executionHostPool?.resolve({
        webId: input.webId, deployment: input.deployment, auth: input.auth, credentialId: credentialReference,
      });
      if (!connection || connection.id !== credentialReference || (input.credentialIri && input.credentialIri !== connection.id)
        || !this.hostConnectionEligible(connection, { ...input, provider })) {
        throw new Error('models_credential_not_found');
      }
      return {
        provider,
        credential: connection.id,
        models: (await connection.discoverModels(input.signal)).map((model) => ({
          ...model,
          metadata: { sources: [{
            ...hostDiscoveryReference(provider, connection.offeringId, connection.id), status: 'available',
            evidence: { capabilities: model.capabilities, modelType: model.modelType },
          }] },
        })),
        observedAt: this.now().toISOString(),
        source: discoverySource(provider, connection.offeringId),
      };
    }
    if (input.credentialIri && this.executionHostPool?.recognizes(input.credentialIri)) {
      throw new Error('models_credential_not_found');
    }
    if (!this.providerRegistry && !this.adapters.has(provider)) {
      throw new Error(`models_adapter_not_found:${provider}`);
    }
    if (!credentialReference && (this.credentialRepository || this.executionHostPool?.provider === provider || input.custody)) {
      return this.listAcrossCredentials({
        ...input,
        provider,
      });
    }
    const credential = await this.resolveCredential({
      webId: input.webId,
      deployment: input.deployment,
      provider,
      credentialId: input.credentialId,
      credentialIri: input.credentialIri,
      auth: input.auth,
    });
    this.assertCredentialAdmitted(provider, credential);
    const secret = await this.vault.open(
      { webId: input.webId },
      credential.credentialIri,
      provider,
      credential.encryptedSecret,
    );
    const models = await this.fetchModels(provider, credential, secret, input.signal);
    return {
      provider,
      credential: credential.credentialIri,
      models,
      observedAt: this.now().toISOString(),
      source: discoverySource(provider, credential.offeringId),
    };
  }

  public async listFromSecret(input: {
    webId: string;
    provider: string;
    offeringId?: string;
    credentialId: string;
    authMode?: ModelsCredentialRecord['authMode'];
    secret?: Record<string, unknown>;
    apiKey?: string;
    baseUrl?: string;
    proxyUrl?: string;
    compatibility?: 'auto' | 'openai' | 'anthropic';
    signal?: AbortSignal;
  }): Promise<ProviderModelDiscovery> {
    const provider = normalizeProvider(input.provider);
    if (this.executionHostPool?.recognizes(input.credentialId)) {
      throw new Error('models_credential_not_found');
    }
    if (!this.providerRegistry && !this.adapters.has(provider)) {
      throw new Error(`models_adapter_not_found:${provider}`);
    }
    const credential: ModelsCredentialRecord = {
        id: input.credentialId,
        credentialIri: input.credentialId,
        webId: input.webId,
        deployment: 'local',
        provider,
        offeringId: input.offeringId,
        authMode: input.authMode ?? 'apiKey',
        status: 'active',
        reauthRequired: false,
        encryptedSecret: {} as never,
        baseUrl: input.baseUrl,
        proxyUrl: input.proxyUrl,
        metadata: input.compatibility ? { compatibility: input.compatibility } : undefined,
      };
    // The caller already holds this secret, but an unadmitted subscription's
    // token still must not be spent on a model endpoint.
    this.assertCredentialAdmitted(provider, credential);
    const models = await this.fetchModels(
      provider,
      credential,
      normalizeCallerSuppliedModelsSecret(input),
      input.signal,
    );
    return {
      provider,
      credential: input.credentialId,
      models,
      observedAt: this.now().toISOString(),
      source: discoverySource(provider, input.offeringId),
    };
  }

  private async listAcrossCredentials(input: ProviderModelLookup): Promise<ProviderModelDiscovery> {
    input.signal?.throwIfAborted();
    const groups = await Promise.allSettled([
      input.custody === 'execution-host' ? [] : this.podDiscoveryConnections(input),
      this.hostDiscoveryConnections(input),
    ]);
    const connections = groups.flatMap((group) => group.status === 'fulfilled' ? group.value : []);
    const failedLoad = groups.find((group): group is PromiseRejectedResult => group.status === 'rejected');
    if (connections.length === 0) throw failedLoad?.reason ?? new Error('models_credential_not_found');

    const settled = await Promise.allSettled(connections.map((connection) => connection.discover()));
    input.signal?.throwIfAborted();
    const merged = new Map<string, DiscoveredProviderModel>();
    const successful = settled.findIndex((result) => result.status === 'fulfilled');
    const failed = settled.find((result): result is PromiseRejectedResult => result.status === 'rejected');
    settled.forEach((result, index) => {
      if (result.status === 'rejected') return;
      const { reference } = connections[index];
      for (const model of result.value) {
        const existing = merged.get(model.id);
        const source: ProviderModelDiscoverySource = {
          ...reference, status: 'available',
          evidence: { capabilities: model.capabilities, modelType: model.modelType },
        };
        merged.set(model.id, {
          ...model,
          ...(existing ? commonDiscoveredModelEvidence(existing, model) : {}),
          displayName: existing?.displayName ?? model.displayName,
          availability: 'available',
          metadata: { sources: appendUniqueSource(existing?.metadata?.sources ?? [], source) },
        });
      }
    });

    const source = `${input.provider}:/models`;
    connections.forEach(({ reference, selectedModelIds }, index) => {
      const result = settled[index];
      const missing: ProviderModelDiscoverySource = {
        ...reference,
        ...(reference.custody ? {} : { source }),
        ...(result.status === 'rejected'
          ? { status: 'error', error: safeDiscoveryError(result.reason) }
          : { status: 'unavailable' }),
      };
      const returned = result.status === 'fulfilled' ? new Set(result.value.map((model) => model.id)) : new Set();
      for (const id of selectedModelIds) {
        if (returned.has(id)) continue;
        const existing = merged.get(id);
        merged.set(id, {
          ...(existing ?? { id, availability: 'unavailable' }),
          metadata: { sources: appendUniqueSource(existing?.metadata?.sources ?? [], missing) },
        });
      }
    });

    const models = Array.from(merged.values());
    if (successful < 0 && models.length === 0 && (failed || failedLoad)) {
      throw failed?.reason ?? failedLoad?.reason;
    }
    return {
      provider: input.provider,
      credential: connections[successful < 0 ? 0 : successful].reference.credential,
      models,
      observedAt: this.now().toISOString(),
      source,
      ...(failed || failedLoad ? { complete: false } : {}),
    };
  }

  private async podDiscoveryConnections(input: ProviderModelLookup): Promise<DiscoveryConnection[]> {
    const rows = await this.credentialRepository?.listProviderCredentials({
      webId: input.webId, deployment: input.deployment, provider: input.provider, auth: input.auth,
    }) ?? [];
    return rows.filter((row) => isEligibleCredential(row)
      && !this.executionHostPool?.recognizes(row.id)
      && (!input.offeringId || row.offeringId === input.offeringId)
      && this.admissionAllows(input.provider, row)).map((row) => ({
      reference: { credential: row.credentialIri, source: discoverySource(input.provider, row.offeringId) },
      selectedModelIds: row.scopedModelSelection
        ? (row.selectedModels ?? []).map(model => model.id)
        : selectedModelIdsFromMetadata(row.metadata),
      discover: async () => {
        const secret = await this.vault.open({ webId: input.webId }, row.credentialIri, input.provider, row.encryptedSecret);
        return this.fetchModels(input.provider, row, secret, input.signal);
      },
    }));
  }

  private async hostDiscoveryConnections(input: ProviderModelLookup): Promise<DiscoveryConnection[]> {
    const pool = this.executionHostPool;
    if (!pool || pool.provider !== input.provider || input.deployment !== 'local') return [];
    const rows = await pool.list(input);
    return rows.filter((row) => row.enabled && (!input.offeringId || row.offeringId === input.offeringId))
      .map((row) => ({
        reference: hostDiscoveryReference(input.provider, row.offeringId, row.id),
        selectedModelIds: [],
        discover: async () => {
          const connection = await pool.resolve({ ...input, credentialId: row.id });
          if (connection?.id !== row.id || connection.offeringId !== row.offeringId
            || !this.hostConnectionEligible(connection, input)) {
            throw new Error('models_credential_not_found');
          }
          return connection.discoverModels(input.signal);
        },
      }));
  }

  private hostConnectionEligible(connection: ExecutionHostConnection, input: ProviderModelLookup): boolean {
    return connection.provider === input.provider
      && connection.enabled
      && (!input.offeringId || input.offeringId === connection.offeringId)
      && executionHostConnectionAdmitted(this.providerRegistry, connection, input.deployment);
  }

  /**
   * Subscription admission for a stored credential. Offerings without a
   * declaration (API keys, local services, custom endpoints) are untouched;
   * an unadmitted subscription fails closed before any network call.
   */
  private admissionAllows(provider: string, credential: ModelsCredentialRecord): boolean {
    const decision = this.providerRegistry?.admissionForCredential({
      provider,
      authMode: credential.authMode,
      offeringId: credential.offeringId,
      deployment: credential.deployment === 'cloud' ? 'cloud' : 'local',
    })?.decision;
    return !decision || decision.status === 'admitted';
  }

  private assertCredentialAdmitted(provider: string, credential: ModelsCredentialRecord): void {
    if (!this.admissionAllows(provider, credential)) {
      throw new Error('models_credential_not_found');
    }
  }

  private findAdapter(provider: string, credential: ModelsCredentialRecord): ProviderModelsAdapter {
    if (provider === 'custom') {
      const protocol = customModelsProtocol(credential);
      const handler = this.protocolHandlers.get(protocol);
      if (!handler) throw new Error(`models_protocol_handler_not_found:${protocol}`);
      return handler;
    }
    if (this.providerRegistry && credential.offeringId) {
      const offering = this.providerRegistry.requireOffering(provider, credential.offeringId);
      const capability = offering.upstream.find((candidate) => candidate.capability === 'models');
      if (!capability) throw new Error(`models_capability_not_found:${provider}/${credential.offeringId}`);
      const handler = this.protocolHandlers.get(capability.protocol);
      if (!handler) throw new Error(`models_protocol_handler_not_found:${capability.protocol}`);
      return handler;
    }
    const adapter = this.adapters.get(provider);
    if (!adapter) throw new Error(`models_adapter_not_found:${provider}`);
    return adapter;
  }

  private async fetchModels(
    provider: string,
    credential: ModelsCredentialRecord,
    secret: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<DiscoveredProviderModel[]> {
    if (provider === 'custom' && customCompatibility(credential) === 'auto') {
      const openai = this.protocolHandlers.get('openai-models');
      const anthropic = this.protocolHandlers.get('anthropic-models');
      if (!openai || !anthropic) throw new Error('models_protocol_handler_not_found:auto');
      try {
        return await openai.fetch({ credential, secret, signal });
      } catch (openaiError) {
        try {
          return await anthropic.fetch({ credential, secret, signal });
        } catch (anthropicError) {
          throw new ProviderModelsResponseError(
            `OpenAI compatible probe failed (${safeProtocolFailure(openaiError)}); `
            + `Anthropic compatible probe failed (${safeProtocolFailure(anthropicError)})`,
          );
        }
      }
    }
    return this.findAdapter(provider, credential).fetch({ credential, secret, signal });
  }

  private async resolveCredential(input: {
    webId: string;
    deployment: GatewayDeployment;
    provider: string;
    credentialId?: string;
    credentialIri?: string;
    auth?: AuthContext;
  }): Promise<ModelsCredentialRecord> {
    const matchesReference = (candidate: { id: string; credentialIri: string }) =>
      (!input.credentialId || candidate.id === input.credentialId)
      && (!input.credentialIri || candidate.credentialIri === input.credentialIri);
    const listed = this.credentials.find((candidate) =>
      candidate.webId === input.webId
      && candidate.deployment === input.deployment
      && normalizeProvider(candidate.provider) === input.provider
      && matchesReference(candidate));
    if (listed) {
      return listed;
    }

    if ((input.credentialId || input.credentialIri) && this.credentialRepository) {
      const exact = (await this.credentialRepository.listProviderCredentials({
        webId: input.webId,
        deployment: input.deployment,
        provider: input.provider,
        auth: input.auth,
      })).find((candidate) => matchesReference(candidate) && isEligibleCredential(candidate));
      if (exact) {
        return exact as ModelsCredentialRecord;
      }
      throw new Error('models_credential_not_found');
    }

    const active = await this.credentialRepository?.getActiveCredential({
      webId: input.webId,
      deployment: input.deployment,
      provider: input.provider,
      auth: input.auth,
    });
    if (active && matchesReference(active)) {
      return active as ModelsCredentialRecord;
    }
    throw new Error('models_credential_not_found');
  }
}

function safeProtocolFailure(error: unknown): string {
  if (error instanceof ProviderModelsFetchError) return `HTTP ${error.providerStatus}`;
  if (error instanceof ProviderModelsResponseError) return 'provider response rejected';
  return 'connection failed';
}

function normalizeCallerSuppliedModelsSecret(input: {
  authMode?: ModelsCredentialRecord['authMode'];
  secret?: Record<string, unknown>;
  apiKey?: string;
}): Record<string, unknown> {
  if (input.authMode === 'local') return { type: 'local' };
  if (input.authMode === 'deviceCodeOAuth') {
    const accessToken = input.secret?.accessToken;
    return typeof accessToken === 'string' && accessToken.trim()
      ? { type: 'oauth', accessToken }
      : { type: 'oauth' };
  }
  const apiKey = typeof input.secret?.apiKey === 'string' && input.secret.apiKey.trim()
    ? input.secret.apiKey
    : input.apiKey;
  return typeof apiKey === 'string' && apiKey.trim()
    ? { type: 'apiKey', apiKey }
    : { type: 'apiKey' };
}

function discoverySource(provider: string, offeringId?: string): string {
  return offeringId ? `${provider}:${offeringId}:/models` : `${provider}:/models`;
}

function customModelsProtocol(credential: ModelsCredentialRecord): string {
  const compatibility = customCompatibility(credential);
  if (compatibility === 'anthropic' || credential.offeringId === 'anthropic-compatible') {
    return 'anthropic-models';
  }
  return 'openai-models';
}

function customCompatibility(credential: ModelsCredentialRecord): 'auto' | 'openai' | 'anthropic' {
  const compatibility = credential.metadata?.compatibility;
  if (compatibility === 'auto' || compatibility === 'openai' || compatibility === 'anthropic') {
    return compatibility;
  }
  return credential.offeringId === 'anthropic-compatible' ? 'anthropic' : 'openai';
}

function isEligibleCredential(credential: ModelsCredentialRecord): boolean {
  return credential.status === 'active'
    && credential.enabled !== false
    && credential.reauthRequired !== true
    && credential.health !== 'disabled'
    && credential.health !== 'reauthRequired';
}

function selectedModelIdsFromMetadata(metadata: Record<string, unknown> | undefined): string[] {
  const ids = new Set<string>();
  const models = metadata?.models;
  if (Array.isArray(models)) {
    for (const model of models) {
      if (typeof model === 'string' && model.trim()) {
        ids.add(model.trim());
      }
    }
  }
  const defaultModel = metadata?.defaultModel;
  if (typeof defaultModel === 'string' && defaultModel.trim()) {
    ids.add(defaultModel.trim());
  }
  return Array.from(ids);
}

function safeDiscoveryError(error: unknown): string {
  if (error instanceof ProviderModelsFetchError) return error.message;
  if (error instanceof GatewayProtocolError) return `${error.code}:${error.status}`;
  return 'provider_model_discovery_failed';
}

function hostDiscoveryReference(provider: string, offeringId: string, credential: string): DiscoveryConnection['reference'] {
  return { credential, source: discoverySource(provider, offeringId), offeringId, custody: 'execution-host' };
}

function appendUniqueSource(
  sources: ProviderModelDiscoverySource[],
  source: ProviderModelDiscoverySource,
): ProviderModelDiscoverySource[] {
  if (
    source.status !== 'available'
    && sources.some((candidate) =>
      candidate.credential === source.credential
      && candidate.source === source.source
      && candidate.status === 'available')
  ) {
    return sources;
  }
  if (sources.some((candidate) =>
    candidate.credential === source.credential
    && candidate.source === source.source
    && candidate.status === source.status
    && candidate.error === source.error)) {
    return sources;
  }
  return [...sources, source];
}
