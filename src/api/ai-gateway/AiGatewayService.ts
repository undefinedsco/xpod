import { gatewayInvocationHeaders, type GatewayInvocationMetadata } from './InvocationMetadata';
import { createHash } from 'node:crypto';
import { getLoggerFor } from 'global-logger-factory';
import { retryAfterDelayMs } from '../../util/retry-after';
import { GatewayProtocolError, normalizeGatewayError } from './errors';
import { offeringDispatchDeclaration } from './providers/OfferingAuthorization';
import { XPOD_VERSION } from '../../runtime/version';
import { localExecutionProofInput, type LocalExecutionGrant, type LocalExecutionProofInput } from './auth/LocalExecutionProof';
import type { AuthContext } from '../auth/AuthContext';
import type { AiCredential } from '../../ai/service/types';
import type { RdfSearchAiConfig } from '../service/RdfSearchIndexingService';
import { getWebId } from '../auth/AuthContext';
import type { DeploymentBuiltinConnection } from './builtin/DeploymentBuiltinConnection';
import { DEPLOYMENT_BUILTIN_CONNECTION_ID } from './builtin/DeploymentBuiltinConnection';
import { isPodAccessFailure } from './pod/OwnerPodAccess';
import type { CredentialVault } from './credentials/CredentialVault';
import type { EncryptedCredentialSecret } from './credentials/KeyWrapper';
import { executionHostConnectionAdmitted, type ExecutionHostConnection } from './credentials/ExecutionHostConnection';
import { decodePlaintextCredential } from './credentials/PlaintextCredentialPayload';
import { gatewayModelIdentity } from './models/GatewayModelProjection';
import { ChatCompletionsFrontend, MessagesFrontend, ResponsesFrontend } from './protocol';
import { mapGatewayFinishReasonToChat, mapGatewayTerminalToResponses } from './types';
import { classifyProviderStatus, normalizeRuntimeBaseUrl, type ProviderRuntimeCredential } from './providers/ProviderRuntimeAdapter';
import { ProviderHttpTransport } from '../service/provider-http-transport';
import {
  readBoundedResponseBytes,
  safeAudioUpstreamError,
  type SpeechRequest,
} from './audio';
import {
  createDefaultAudioUpstreamAdapterRegistry,
  type AudioUpstreamAdapterRegistry,
  type AudioUpstreamHttpRequest,
} from './audio-adapters';
import {
  buildDecisionEndpointUrl,
  deriveDecisionWireFormat,
  MAX_DECISION_RESPONSE_BYTES,
  parseDecisionUpstreamResponse,
  serializeDecisionUpstreamBody,
  type DecisionRequest,
  type DecisionResponse,
  type DecisionWireFormat,
} from './decisions';
import type { ProviderDescriptor, ProviderRegistry } from './providers/ProviderRegistry';
import { normalizeProviderId } from './providers/ProviderRegistry';
import {
  mergeRuntimeCredential,
  offeringRuntimeCredential,
  resolveDispatchOffering,
} from './routing/CredentialRoutingScope';
import type { ProviderRuntimeRegistry } from './providers/ProviderRuntimeRegistry';
import {
  callerIdentityAuthorization,
  unionGatewayModelLists,
  type CloudGatewayModelsClient,
} from './CloudGatewayModelsClient';
import { resolvePublishedModelDescriptor, type GatewayCredentialCandidate, type GatewayModelProjection, type ModelRouter, type ModelRouteResult } from './routing/ModelRouter';
import { WorkloadAdmissionUnavailable, type WorkloadAdmission } from './routing/WorkloadAdmission';
import { TierCircuitBreaker, tierCircuitKey } from './routing/TierCircuitBreaker';
import {
  costFreeBlockedError,
  DEFAULT_PRIVACY_BOUNDARY,
  DEFAULT_ROUTING_POLICY,
  isRetryableTierFault,
  planTierCandidates,
  privacyBoundaryError,
  type TierCandidate,
  type TieredRoutingContext,
} from './routing/TieredModelRouter';
import {
  isModelGatewayAdvertisementFresh,
  isVerifiedCloudTier1Route,
  type EdgeNodeModelCapabilityAdvertisement,
  type ModelGatewayModality,
  type ModelIsolationMode,
  type ModelRuntimeLicenseClass,
} from '../../edge/model-gateway/types';
import type { AccessRoute } from '../../edge/reachability/types';
import { GATEWAY_CREDENTIAL_SELECTION_FIELDS } from './types';
import type {
  GatewayDecisionProtocol,
  GatewayEvent,
  GatewayModelProtocol,
  GatewayProtocol,
  GatewayProtocolFrontend,
  GatewayRequest,
  GatewayUsage,
} from './types';

export interface StoredGatewayCredential extends GatewayCredentialCandidate {
  /** Provided by the owning host, never copied from a Pod row or request field. */
  executionHostConnection?: ExecutionHostConnection;
  encryptedSecret?: EncryptedCredentialSecret;
  storageMode?: string;
  secretPayload?: string;
  version?: number;
  /**
   * Stored session expiry. Lets the gateway ask the credential lifecycle to renew an expired
   * OAuth session before it is used, without an extra read of the credential row.
   */
  expiresAt?: Date;
}

/** Index retries retain the exact connection and model authorized before their first write. */
export interface IndexGatewayBinding {
  provider: string;
  model: string;
  credentialId: string;
  credentialIri: string;
}

/**
 * Why the runtime asked for a renewal. `expired` is the proactive path (the stored session is
 * already past its expiry); `authentication_failed` is the reactive path (upstream just rejected
 * a credential the store still considered usable).
 */
export type GatewayCredentialRenewalReason = 'expired' | 'authentication_failed';

export interface GatewayCredentialRenewalRequest {
  webId: string;
  deployment: string;
  provider: string;
  credentialId: string;
  credentialIri: string;
  /**
   * Version the caller observed. A different row version means a concurrent caller already
   * renewed the credential, so the caller can retry with the freshly stored secret.
   */
  observedVersion?: number;
  reason: GatewayCredentialRenewalReason;
  auth?: AuthContext;
  signal?: AbortSignal;
}

export interface GatewayCredentialStore {
  listCredentials(input: {
    webId: string;
    deployment: string;
    auth?: AuthContext;
    /** Internal jobs only; the credential repository revalidates the Pod and task grant. */
    taskPodUrl?: string;
  }): Promise<StoredGatewayCredential[]>;
  recordSuccess?(input: GatewayCredentialHealthRecord): Promise<void>;
  recordFailure?(input: GatewayCredentialHealthRecord): Promise<void>;
  rewrapCredential?(input: {
    webId: string;
    deployment: string;
    credentialId: string;
    expectedVersion?: number;
    encryptedSecret: EncryptedCredentialSecret;
    auth?: AuthContext;
  }): Promise<boolean>;
  /**
   * Shared credential lifecycle hook. Renews the stored OAuth session (re-reading the declared
   * local session source or refreshing the stored refresh token) and reports whether the caller
   * may retry with the credential that is now stored. Absent or false leaves the existing
   * failure/failover behaviour untouched.
   */
  renewCredential?(input: GatewayCredentialRenewalRequest): Promise<boolean>;
}

export interface GatewayCredentialHealthRecord {
  webId: string;
  deployment: string;
  provider: string;
  credentialId: string;
  credentialIri: string;
  status?: number;
  errorCode?: string;
  failureCode?: string;
  occurredAt?: Date;
  rateLimitResetAt?: Date;
  expectedVersion?: number;
  auth?: AuthContext;
}

export interface AiGatewayServiceOptions {
  deployment: string;
  registry: ProviderRegistry;
  router: ModelRouter;
  credentials: GatewayCredentialStore;
  vault: CredentialVault;
  runtimes: ProviderRuntimeRegistry;
  transport?: ProviderHttpTransport;
  workloadAdmission?: WorkloadAdmission;
  frontends?: GatewayProtocolFrontend[];
  now?: () => Date;
  usageRecorder?: (input: GatewayUsageRecord) => Promise<void>;
  /** Local edition only: splice Cloud GET /v1/models using the caller's identity. */
  cloudModels?: CloudGatewayModelsClient;
  /** Cloud only: deployment-owned `linx` / `linx-lite` connection; needs no Pod access. */
  builtin?: DeploymentBuiltinConnection;
  /**
   * Verifies that a presented Solid client credential is one this deployment itself
   * sealed for the owner as a task-layer execution grant. Absent means no request can
   * prove an execution grant, which keeps every declared offering fail-closed.
   */
  executionGrants?: TaskExecutionGrantVerifier;
  /** Optional provider of Tier-1 home edge node advertisements & verified control-plane routes. */
  tierModelDirectory?: TierModelDirectory;
  /** Optional shared circuit breaker for Tier-1 `(nodeId, modality)` fault tracking. */
  tierCircuitBreaker?: TierCircuitBreaker;
  /** Optional Tier-1 executor used by the outer cross-tier orchestrator. */
  tier1Executor?: Tier1ModelExecutor;
  /** Optional pluggable registry for audio upstream protocol adapters (`openai`, `dashscope`, ...). */
  audioAdapters?: AudioUpstreamAdapterRegistry;
}

export interface TierModelDirectorySnapshot {
  advertisements: EdgeNodeModelCapabilityAdvertisement[];
  /** Control-plane-verified routes keyed by `nodeId` (mandatory for Cloud-mode Tier 1). */
  routesByNodeId?: ReadonlyMap<string, AccessRoute[]>;
}

export interface TierModelDirectory {
  listForPrincipal(input: {
    webId: string;
    deployment: string;
    auth?: AuthContext;
  }): Promise<TierModelDirectorySnapshot>;
}

export interface Tier1ExecutionTarget {
  nodeId: string;
  modelId: string;
  route?: AccessRoute;
  advertisement: EdgeNodeModelCapabilityAdvertisement;
  isolationMode?: ModelIsolationMode;
  licenseClass?: ModelRuntimeLicenseClass;
}

export interface Tier1ModelExecutor {
  executeChatStream?(input: {
    target: Tier1ExecutionTarget;
    auth: AuthContext;
    protocol: GatewayProtocol;
    request: GatewayRequest;
    body: unknown;
    signal?: AbortSignal;
    invocationMetadata?: GatewayInvocationMetadata;
  }): AsyncIterable<GatewayEvent>;
  completeChat?(input: {
    target: Tier1ExecutionTarget;
    auth: AuthContext;
    protocol: GatewayProtocol;
    request: GatewayRequest;
    body: unknown;
    signal?: AbortSignal;
    invocationMetadata?: GatewayInvocationMetadata;
  }): Promise<Record<string, unknown>>;
  transcribeAudio?(input: {
    target: Tier1ExecutionTarget;
    auth: AuthContext;
    model: string;
    file: File;
    fields: Array<[string, string]>;
    signal?: AbortSignal;
    invocationMetadata?: GatewayInvocationMetadata;
  }): Promise<{ status: number; contentType: string; body: Uint8Array; model: string }>;
  synthesizeSpeech?(input: {
    target: Tier1ExecutionTarget;
    auth: AuthContext;
    request: SpeechRequest;
    signal?: AbortSignal;
    invocationMetadata?: GatewayInvocationMetadata;
  }): Promise<{ status: number; contentType: string; response: Response; model: string }>;
}

/**
 * Proof that a request is spending an owner's key on behalf of a task this
 * deployment itself authorized.
 *
 * The implementation revalidates the deployed task-layer grant; it is not a second
 * key store and it adds no credential of its own.
 */
export interface TaskExecutionGrantVerifier {
  /**
   * `credentialRef` is the opaque, non-secret handle of the grant that matched, used
   * only to derive a stable upstream session. Return `undefined` when the presented
   * client credential is not this owner's current sealed execution grant.
   */
  verify(input: LocalExecutionProofInput & {
    clientId: string;
    clientSecret: string;
  }): Promise<LocalExecutionGrant | undefined>;
}

export interface GatewayUsageRecord {
  webId: string;
  apiKeyId?: string;
  gatewayKeyId?: string;
  clientId?: string;
  provider: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
}

export interface GatewayExecutionInput {
  auth: AuthContext;
  protocol: GatewayProtocol;
  body: unknown;
  signal?: AbortSignal;
  invocationMetadata?: GatewayInvocationMetadata;
  routing?: TieredRoutingContext;
}

export interface GatewayExecution {
  protocol: GatewayProtocol;
  frontend: GatewayProtocolFrontend;
  request: GatewayRequest;
  route: ModelRouteResult;
  events: AsyncIterable<GatewayEvent>;
  routingMeta?: {
    policy: TieredRoutingContext['policy'];
    tier: 'tier1' | 'tier2';
    fallback: boolean;
  };
}

export interface GatewayModelListItem extends GatewayModelProjection {}

export interface GatewayAcceptanceProvenance {
  webId: string;
  gatewayKeyId: string;
  gatewayKeyFingerprint: string;
  credentialIriHash: string;
  secretCellRefHash: string;
  providerId: string;
  providerRouteSource: 'pod-credential';
  xpodBaseUrl: string;
  generatedAt: string;
}

type GatewayKeySolidPrincipal = Extract<AuthContext, { type: 'solid' }> & {
  viaGatewayApiKey: true;
  gatewayKeyId?: string;
  gatewayKeyFingerprint: string;
  scopes?: string[];
};

export class AiGatewayService {
  private readonly logger = getLoggerFor(this);
  private readonly deployment: string;
  private readonly registry: ProviderRegistry;
  private readonly router: ModelRouter;
  private readonly credentials: GatewayCredentialStore;
  private readonly vault: CredentialVault;
  private readonly runtimes: ProviderRuntimeRegistry;
  private readonly transport: ProviderHttpTransport;
  private readonly frontends = new Map<GatewayProtocol, GatewayProtocolFrontend>();
  private readonly now: () => Date;
  private readonly usageRecorder?: (input: GatewayUsageRecord) => Promise<void>;
  private readonly cloudModels?: CloudGatewayModelsClient;
  private readonly builtin?: DeploymentBuiltinConnection;
  private readonly workloadAdmission?: WorkloadAdmission;
  private readonly executionGrants?: TaskExecutionGrantVerifier;
  private readonly tierModelDirectory?: TierModelDirectory;
  private readonly tierCircuitBreaker: TierCircuitBreaker;
  private readonly tier1Executor?: Tier1ModelExecutor;
  private readonly audioAdapters: AudioUpstreamAdapterRegistry;

  public constructor(options: AiGatewayServiceOptions) {
    this.workloadAdmission = options.workloadAdmission;
    this.deployment = options.deployment;
    this.registry = options.registry;
    this.router = options.router;
    this.credentials = options.credentials;
    this.vault = options.vault;
    this.runtimes = options.runtimes;
    this.transport = options.transport ?? new ProviderHttpTransport();
    this.now = options.now ?? (() => new Date());
    this.usageRecorder = options.usageRecorder;
    this.cloudModels = options.cloudModels;
    this.builtin = options.builtin;
    this.executionGrants = options.executionGrants;
    this.tierModelDirectory = options.tierModelDirectory;
    this.tierCircuitBreaker = options.tierCircuitBreaker ?? new TierCircuitBreaker({ now: () => this.now().getTime() });
    this.tier1Executor = options.tier1Executor;
    this.audioAdapters = options.audioAdapters ?? createDefaultAudioUpstreamAdapterRegistry();
    for (const frontend of options.frontends ?? [
      new ResponsesFrontend(),
      new MessagesFrontend(),
      new ChatCompletionsFrontend(),
    ]) {
      this.frontends.set(frontend.protocol, frontend);
    }
  }

  public frontend(protocol: GatewayProtocol): GatewayProtocolFrontend {
    const frontend = this.frontends.get(protocol);
    if (!frontend) {
      throw new GatewayProtocolError('Unsupported gateway protocol', {
        code: 'invalid_request',
        status: 400,
        details: { protocol },
      });
    }
    return frontend;
  }

  /** Only persisted server work may resolve provider credentials using an owner task grant. */
  public async resolveIndexEmbedding(
    owner: { webId: string; podUrl: string },
    target: { provider: string; model: string },
    bound?: IndexGatewayBinding,
  ): Promise<{ config: RdfSearchAiConfig; binding: IndexGatewayBinding } | undefined> {
    const scope = { webId: owner.webId, deployment: this.deployment, taskPodUrl: owner.podUrl };
    const credentials = await this.credentials.listCredentials(scope);
    const route = await this.router.routeForIndex({
      ...scope,
      provider: bound?.provider ?? target.provider,
      model: bound?.model ?? target.model,
      explicitCredentialId: bound?.credentialId,
      explicitCredentialIri: bound?.credentialIri,
    }, credentials);
    if (!route) return undefined;
    const credential = credentials.find((row) => row === route.credential);
    if (!credential) return undefined;
    let apiKey: string;
    try {
      apiKey = await this.openApiKey(owner, { provider: this.registry.requireProvider(route.provider) }, credential);
    } catch (error) {
      if (error instanceof GatewayProtocolError && error.code === 'credential_unavailable') return undefined;
      throw error;
    }
    const binding = {
      provider: route.provider, model: route.model,
      credentialId: credential.id, credentialIri: credential.credentialIri,
    };
    return {
      binding,
      config: {
        providerId: route.provider, baseUrl: route.baseUrl, embeddingModel: route.model,
        apiKey, credentialId: credential.id,
      },
    };
  }

  public async runIndexRequest<T>(
    webId: string, binding: IndexGatewayBinding, execute: (signal: AbortSignal) => Promise<T>,
  ): Promise<{ value: T } | undefined> {
    return this.workloadAdmission?.runIndex({
      deployment: this.deployment, webId, credentialIri: binding.credentialIri,
    }, execute);
  }

  public async executePodEmbedding<T>(
    auth: AuthContext,
    model: string,
    execute: (credential: AiCredential, model: string, signal?: AbortSignal) => Promise<T>,
  ): Promise<T> {
    this.requireScope(auth, 'inference:write');
    const principal = this.requirePrincipal(auth);
    const route = await this.router.route({
      webId: principal.webId,
      deployment: this.deployment,
      auth,
      model,
      embedding: true,
      protocol: 'chatCompletions',
    });
    const stored = route.credential as StoredGatewayCredential;
    await this.assertCredentialAdmitted(route, stored, auth);
    const runtime = this.runtimeCredentialFor(route, stored, 'chatCompletions');
    const credential: AiCredential = {
      provider: route.provider.id,
      apiKey: await this.openApiKey(principal, route, stored, auth),
      baseUrl: runtime?.baseUrl,
      proxyUrl: runtime?.proxy,
    };
    return this.runInteractiveEmbedding({
      webId: principal.webId, provider: credential.provider, credentialIri: stored.credentialIri,
    }, (signal) => execute(credential, route.model, signal));
  }

  public async runInteractiveEmbedding<T>(
    input: { webId: string; provider: string; credentialIri?: string },
    execute: (signal?: AbortSignal) => Promise<T>,
  ): Promise<T> {
    if (!this.workloadAdmission || !this.sharesIndexCapacity(input.provider)) return execute();
    if (!input.credentialIri) throw new WorkloadAdmissionUnavailable();
    const lease = await this.workloadAdmission.enterInteractive({
      deployment: this.deployment, webId: input.webId, credentialIri: input.credentialIri,
    });
    try {
      const result = await execute(lease.signal);
      lease.signal.throwIfAborted();
      return result;
    } catch (error) {
      if (lease.signal.reason instanceof WorkloadAdmissionUnavailable) throw lease.signal.reason;
      throw error;
    } finally {
      await lease.release();
    }
  }

  private sharesIndexCapacity(provider: string): boolean {
    const canonical = this.registry.resolveManagedProviderId(provider) ?? provider;
    return this.registry.getProduct(canonical)?.offerings.some((offering) => offering.workloads?.includes('index')) ?? false;
  }

  public async execute(input: GatewayExecutionInput): Promise<GatewayExecution> {
    this.requireScope(input.auth, 'inference:write');
    const principal = this.requirePrincipal(input.auth);
    const frontend = this.frontend(input.protocol);
    const request = frontend.parseRequest(input.body);
    validateGatewayRequest(request, input.protocol);

    const explicitCredentialId = explicitCredentialIdFor(request);
    if (!explicitCredentialId && (this.tierModelDirectory || input.routing)) {
      const routing = input.routing ?? {
        policy: DEFAULT_ROUTING_POLICY,
        privacy: DEFAULT_PRIVACY_BOUNDARY,
      };
      const snapshot = await this.loadTierDirectorySnapshot(principal.webId, input.auth);
      const builtinHandles = this.builtinHandles(input.protocol, request);
      const plan = planTierCandidates({
        policy: routing.policy,
        privacy: routing.privacy,
        modality: 'chat',
        requestedModel: request.model,
        deployment: this.deployment,
        advertisements: snapshot.advertisements,
        availableRoutesByNodeId: snapshot.routesByNodeId,
        circuitBreaker: this.tierCircuitBreaker,
        now: this.now(),
        tier2: { available: true, freeOrBuiltin: builtinHandles },
      });
      const executableCandidates = plan.candidates.filter((candidate) =>
        candidate.tier === 'tier2'
        || (candidate.tier === 'tier1' && Boolean(this.tier1Executor?.executeChatStream)));

      if (executableCandidates.length === 0) {
        if (routing.privacy === 'local-only') {
          throw privacyBoundaryError('chat');
        }
        if (routing.policy === 'cost-free') {
          throw costFreeBlockedError('chat');
        }
      } else {
        const hasTier1Candidate = executableCandidates.some((candidate) => candidate.tier === 'tier1');
        if (hasTier1Candidate) {
          const firstCandidate = executableCandidates[0]!;
          const routingMeta = {
            policy: routing.policy,
            tier: firstCandidate.tier === 'tier1' ? 'tier1' as const : 'tier2' as const,
            fallback: false,
          };
          const initialRoute = firstCandidate.tier === 'tier1'
            ? this.tier1Route(firstCandidate)
            : this.tier2PlaceholderRoute(request.model);
          return {
            protocol: input.protocol,
            frontend,
            request,
            route: initialRoute,
            routingMeta,
            events: this.executeAcrossTiersStream({
              candidates: executableCandidates,
              routing,
              input,
              principal,
              frontend,
              request,
              routingMeta,
            }),
          };
        }
        // Only Tier 2 remains (privacy is guaranteed default; cost-free already verified builtin).
      }
    }

    return this.executeTier2(input, principal, frontend, request);
  }

  private async executeTier2(
    input: GatewayExecutionInput,
    principal: { webId: string },
    frontend: GatewayProtocolFrontend,
    request: GatewayRequest,
  ): Promise<GatewayExecution> {
    if (this.builtinHandles(input.protocol, request)) {
      return {
        protocol: input.protocol,
        frontend,
        request,
        route: this.builtinRoute(request.model),
        events: this.builtin!.executeStream({
          auth: input.auth,
          protocol: input.protocol,
          body: input.body,
          signal: input.signal,
          invocationMetadata: input.invocationMetadata,
        }),
      };
    }
    let route: ModelRouteResult;
    try {
      route = await this.router.route({
        webId: principal.webId,
        deployment: this.deployment,
        auth: input.auth,
        model: request.model,
        conversationId: conversationIdFor(request),
        explicitCredentialId: explicitCredentialIdFor(request),
        protocol: input.protocol,
        signal: input.signal,
      });
    } catch (error) {
      if (!this.canForwardInferenceToCloud(error, input.auth, request, input.routing)) {
        throw error;
      }
      return {
        protocol: input.protocol,
        frontend,
        request,
        route: this.cloudIdentityRoute(request.model),
        events: this.cloudModels!.executeStream({
          auth: input.auth,
          protocol: input.protocol,
          body: input.body,
          signal: input.signal,
          invocationMetadata: input.invocationMetadata,
        }),
      };
    }
    assertRoutedModelCapabilities(request, route);
    request.model = route.model;
    return {
      protocol: input.protocol,
      frontend,
      request,
      route,
      events: this.executeWithCredentialFailover({
        principal,
        auth: input.auth,
        protocol: input.protocol,
        request,
        route,
        signal: input.signal,
        invocationMetadata: input.invocationMetadata,
      }),
    };
  }

  private async *executeAcrossTiersStream(params: {
    candidates: readonly TierCandidate[];
    routing: TieredRoutingContext;
    input: GatewayExecutionInput;
    principal: { webId: string };
    frontend: GatewayProtocolFrontend;
    request: GatewayRequest;
    routingMeta: { policy: TieredRoutingContext['policy']; tier: 'tier1' | 'tier2'; fallback: boolean };
  }): AsyncIterable<GatewayEvent> {
    const { candidates, routing, input, principal, frontend, request, routingMeta } = params;
    let firstClientEventEmitted = false;
    let lastError: unknown;
    let attempts = 0;

    for (const candidate of candidates) {
      if (input.signal?.aborted) {
        throw abortError();
      }
      if (candidate.tier === 'tier1') {
        const target = toTier1Target(candidate);
        if (!target || !this.tier1Executor?.executeChatStream) {
          continue;
        }
        const circuitKey = tierCircuitKey(target.nodeId, 'chat');
        if (!this.tierCircuitBreaker.canAttempt(circuitKey)) {
          continue;
        }
        const isFallback = attempts > 0;
        attempts += 1;
        let succeeded = false;
        let failed = false;
        try {
          routingMeta.tier = 'tier1';
          routingMeta.fallback = isFallback;
          const upstream = this.tier1Executor.executeChatStream({
            target,
            auth: input.auth,
            protocol: input.protocol,
            request,
            body: input.body,
            signal: input.signal,
            invocationMetadata: input.invocationMetadata,
          });
          for await (const event of upstream) {
            if (input.signal?.aborted) {
              throw abortError();
            }
            if (!firstClientEventEmitted) {
              firstClientEventEmitted = true;
            }
            yield event;
          }
          succeeded = true;
          this.tierCircuitBreaker.recordSuccess(circuitKey);
          return;
        } catch (error) {
          failed = true;
          if (input.signal?.aborted) {
            this.tierCircuitBreaker.recordFailure(circuitKey, { aborted: true });
            throw abortError();
          }
          const retryable = isRetryableTierFault(error, input.signal);
          if (retryable) {
            this.tierCircuitBreaker.recordFailure(circuitKey);
          } else {
            this.tierCircuitBreaker.releaseProbe(circuitKey);
          }
          // Never retry or fall back once a single client event has been emitted.
          if (firstClientEventEmitted || !retryable) {
            throw error;
          }
          lastError = error;
          this.logger.warn(
            `Tier 1 chat attempt failed on node=${target.nodeId}; evaluating next tier candidate`,
          );
        } finally {
          if (!succeeded && !failed) {
            this.tierCircuitBreaker.releaseProbe(circuitKey);
          }
        }
        continue;
      }

      // tier === 'tier2'
      if (routing.privacy === 'local-only') {
        continue;
      }
      const isFallback = attempts > 0;
      attempts += 1;
      try {
        routingMeta.tier = 'tier2';
        routingMeta.fallback = isFallback;
        const execution = await this.executeTier2(input, principal, frontend, request);
        for await (const event of execution.events) {
          if (input.signal?.aborted) {
            throw abortError();
          }
          if (!firstClientEventEmitted) {
            firstClientEventEmitted = true;
          }
          yield event;
        }
        return;
      } catch (error) {
        if (input.signal?.aborted) {
          throw abortError();
        }
        const retryable = isRetryableTierFault(error, input.signal);
        if (firstClientEventEmitted || !retryable) {
          throw error;
        }
        lastError = error;
      }
    }

    if (routing.privacy === 'local-only') {
      throw privacyBoundaryError('chat');
    }
    if (routing.policy === 'cost-free') {
      throw costFreeBlockedError('chat');
    }
    throw lastError ?? new GatewayProtocolError('No model tier available', {
      code: 'no_model_available',
      status: 503,
    });
  }

  public async complete(input: GatewayExecutionInput): Promise<Record<string, unknown>> {
    this.requireScope(input.auth, 'inference:write');
    const principal = this.requirePrincipal(input.auth);
    const frontend = this.frontend(input.protocol);
    const request = frontend.parseRequest(input.body);
    validateGatewayRequest(request, input.protocol);

    const explicitCredentialId = explicitCredentialIdFor(request);
    if (!explicitCredentialId && (this.tierModelDirectory || input.routing)) {
      const routing = input.routing ?? {
        policy: DEFAULT_ROUTING_POLICY,
        privacy: DEFAULT_PRIVACY_BOUNDARY,
      };
      const snapshot = await this.loadTierDirectorySnapshot(principal.webId, input.auth);
      const builtinHandles = this.builtinHandles(input.protocol, request);
      const plan = planTierCandidates({
        policy: routing.policy,
        privacy: routing.privacy,
        modality: 'chat',
        requestedModel: request.model,
        deployment: this.deployment,
        advertisements: snapshot.advertisements,
        availableRoutesByNodeId: snapshot.routesByNodeId,
        circuitBreaker: this.tierCircuitBreaker,
        now: this.now(),
        tier2: { available: true, freeOrBuiltin: builtinHandles },
      });
      const executableCandidates = plan.candidates.filter((candidate) =>
        candidate.tier === 'tier2'
        || (candidate.tier === 'tier1' && Boolean(this.tier1Executor?.completeChat || this.tier1Executor?.executeChatStream)));

      if (executableCandidates.length === 0) {
        if (routing.privacy === 'local-only') {
          throw privacyBoundaryError('chat');
        }
        if (routing.policy === 'cost-free') {
          throw costFreeBlockedError('chat');
        }
      } else if (executableCandidates.some((candidate) => candidate.tier === 'tier1')) {
        let lastError: unknown;
        for (const candidate of executableCandidates) {
          if (input.signal?.aborted) {
            throw abortError();
          }
          if (candidate.tier === 'tier1') {
            const target = toTier1Target(candidate);
            if (!target) {
              continue;
            }
            const circuitKey = tierCircuitKey(target.nodeId, 'chat');
            if (!this.tierCircuitBreaker.canAttempt(circuitKey)) {
              continue;
            }
            let settled = false;
            try {
              const result = this.tier1Executor?.completeChat
                ? await this.tier1Executor.completeChat({
                    target,
                    auth: input.auth,
                    protocol: input.protocol,
                    request,
                    body: input.body,
                    signal: input.signal,
                    invocationMetadata: input.invocationMetadata,
                  })
                : await this.aggregateTier1Stream(target, input, request);
              settled = true;
              this.tierCircuitBreaker.recordSuccess(circuitKey);
              return result;
            } catch (error) {
              settled = true;
              if (input.signal?.aborted) {
                this.tierCircuitBreaker.recordFailure(circuitKey, { aborted: true });
                throw abortError();
              }
              if (isRetryableTierFault(error, input.signal)) {
                this.tierCircuitBreaker.recordFailure(circuitKey);
                lastError = error;
                continue;
              }
              this.tierCircuitBreaker.releaseProbe(circuitKey);
              throw error;
            } finally {
              if (!settled) {
                this.tierCircuitBreaker.releaseProbe(circuitKey);
              }
            }
          }

          if (routing.privacy === 'local-only') {
            continue;
          }
          try {
            return await this.completeTier2(input, principal, request);
          } catch (error) {
            if (input.signal?.aborted) {
              throw abortError();
            }
            if (isRetryableTierFault(error, input.signal)) {
              lastError = error;
              continue;
            }
            throw error;
          }
        }
        if (routing.privacy === 'local-only') {
          throw privacyBoundaryError('chat');
        }
        if (routing.policy === 'cost-free') {
          throw costFreeBlockedError('chat');
        }
        throw lastError ?? new GatewayProtocolError('No model tier available', {
          code: 'no_model_available',
          status: 503,
        });
      }
    }

    return this.completeTier2(input, principal, request);
  }

  private async aggregateTier1Stream(
    target: Tier1ExecutionTarget,
    input: GatewayExecutionInput,
    request: GatewayRequest,
  ): Promise<Record<string, unknown>> {
    const events: GatewayEvent[] = [];
    for await (const event of this.tier1Executor!.executeChatStream!({
      target,
      auth: input.auth,
      protocol: input.protocol,
      request,
      body: input.body,
      signal: input.signal,
      invocationMetadata: input.invocationMetadata,
    })) {
      events.push(event);
    }
    return aggregateEvents(input.protocol, target.modelId, events, this.now());
  }

  private async completeTier2(
    input: GatewayExecutionInput,
    principal: { webId: string },
    request: GatewayRequest,
  ): Promise<Record<string, unknown>> {
    if (this.builtinHandles(input.protocol, request)) {
      return this.builtin!.completeJson({
        auth: input.auth,
        protocol: input.protocol,
        body: input.body,
        signal: input.signal,
        invocationMetadata: input.invocationMetadata,
      });
    }
    let route: ModelRouteResult;
    try {
      route = await this.router.route({
        webId: principal.webId,
        deployment: this.deployment,
        auth: input.auth,
        model: request.model,
        conversationId: conversationIdFor(request),
        explicitCredentialId: explicitCredentialIdFor(request),
        protocol: input.protocol,
        signal: input.signal,
      });
    } catch (error) {
      if (!this.canForwardInferenceToCloud(error, input.auth, request, input.routing)) {
        throw error;
      }
      return this.cloudModels!.completeJson({
        auth: input.auth,
        protocol: input.protocol,
        body: input.body,
        signal: input.signal,
        invocationMetadata: input.invocationMetadata,
      });
    }
    assertRoutedModelCapabilities(request, route);
    request.model = route.model;
    const events: GatewayEvent[] = [];
    for await (const event of this.executeWithCredentialFailover({
      principal,
      auth: input.auth,
      protocol: input.protocol,
      request,
      route,
      signal: input.signal,
      invocationMetadata: input.invocationMetadata,
    })) {
      events.push(event);
    }
    return aggregateEvents(input.protocol, request.model, events, this.now());
  }

  public async executeDecision(input: {
    auth: AuthContext;
    request: DecisionRequest;
    signal?: AbortSignal;
    invocationMetadata?: GatewayInvocationMetadata;
    routing?: TieredRoutingContext;
  }): Promise<DecisionResponse> {
    this.requireScope(input.auth, 'inference:write');
    const principal = this.requirePrincipal(input.auth);

    if (input.routing?.privacy === 'local-only') {
      throw privacyBoundaryError('decision');
    }

    if (!input.request.explicitCredentialId && this.builtin?.ownsDecision(input.request.model)) {
      return this.builtin.executeDecision({
        auth: input.auth,
        request: input.request,
        signal: input.signal,
        invocationMetadata: input.invocationMetadata,
      });
    }

    if (input.routing?.policy === 'cost-free') {
      throw costFreeBlockedError('decision');
    }

    let route = await this.router.route({
      webId: principal.webId,
      deployment: this.deployment,
      auth: input.auth,
      model: input.request.model,
      explicitCredentialId: input.request.explicitCredentialId,
      protocol: 'decisions',
      signal: input.signal,
    });
    const attempted = new Set<string>();
    const renewalAttempted = new Set<string>();

    for (;;) {
      if (input.signal?.aborted) throw abortError();
      attempted.add(route.credential.id);
      let credential = route.credential as StoredGatewayCredential;
      try {
        const executionGrant = await this.assertCredentialAdmitted(route, credential, input.auth);
        if (!credential.executionHostConnection
          && await this.renewCredentialIfExpired(principal, credential, input.auth, renewalAttempted, input.signal)) {
          route = await this.applyRenewedCredential(principal, input.auth, route, credential);
          credential = route.credential as StoredGatewayCredential;
        }
        if (input.signal?.aborted) throw abortError();
        if (credential.executionHostConnection) {
          throw new GatewayProtocolError('The selected execution-host connection is unavailable for decision endpoints', {
            code: 'credential_unavailable',
            status: 403,
          });
        }
        const { endpointUrl, wireFormat, proxy, allowPrivateNetwork } = this.resolveDecisionEndpoint(route, credential);
        const apiKey = await this.openApiKey(principal, route, credential, input.auth);
        const invocationMetadata = this.dispatchInvocationMetadata(route, credential, executionGrant) ?? input.invocationMetadata;
        const headers: Record<string, string> = {
          ...gatewayInvocationHeaders(invocationMetadata),
          accept: 'application/json',
          'content-type': 'application/json',
          ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
        };
        const upstreamBody = serializeDecisionUpstreamBody(input.request, wireFormat, route.model);
        const response = await this.transport.request({
          url: endpointUrl,
          method: 'POST',
          headers,
          body: JSON.stringify(upstreamBody),
          proxy,
          allowPrivateNetwork,
          signal: input.signal,
          redirect: 'manual',
        });
        if (!response.ok) {
          throw await safeAudioUpstreamError(response, apiKey, route.provider.id);
        }
        const rawBytes = await readBoundedResponseBytes(response, MAX_DECISION_RESPONSE_BYTES, {
          failOnTruncate: true,
          errorMessage: 'Decision provider response exceeded maximum allowed size',
        });
        let payload: unknown;
        try {
          payload = JSON.parse(new TextDecoder().decode(rawBytes));
        } catch {
          throw new GatewayProtocolError('Decision provider returned invalid JSON', {
            code: 'provider_error',
            status: 502,
            details: { provider: route.provider.id },
          });
        }
        const decision = parseDecisionUpstreamResponse(payload, input.request, { model: route.model });
        if (!credential.executionHostConnection) {
          await this.credentials.recordSuccess?.({
            ...healthRecord(principal.webId, this.deployment, route),
            auth: input.auth,
            occurredAt: this.now(),
          }).catch(() => this.logger.warn('Could not persist credential health after a successful decision request.'));
        }
        await this.recordUsage(principal.webId, input.auth, route, {
          inputTokens: decision.usage.input_tokens,
          outputTokens: decision.usage.output_tokens,
          totalTokens: decision.usage.total_tokens,
        });
        return decision;
      } catch (error) {
        if (input.signal?.aborted) throw abortError();
        const renewed = !credential.executionHostConnection
          && isCredentialAuthenticationFailure(error)
          && await this.tryRenewCredential(
            principal,
            credential,
            input.auth,
            'authentication_failed',
            renewalAttempted,
            input.signal,
          );
        if (renewed) {
          const fresh = await this.reloadCredential(principal, input.auth, credential);
          if (input.signal?.aborted) throw abortError();
          if (fresh) {
            route = { ...route, credential: fresh };
            continue;
          }
        }
        await this.recordRouteFailure(principal.webId, route, error, input.auth);
        if (this.router.canFailOver(route) && isCredentialFailoverError(error)) {
          const nextRoute = await this.findFailoverRoute(
            principal.webId,
            input.auth,
            'decisions',
            { explicitCredentialId: input.request.explicitCredentialId },
            route,
            attempted,
          );
          if (nextRoute) {
            route = nextRoute;
            continue;
          }
        }
        throw error;
      }
    }
  }

  private resolveDecisionEndpoint(
    route: ModelRouteResult,
    credential: StoredGatewayCredential,
  ): {
    endpointUrl: string;
    wireFormat: DecisionWireFormat;
    proxy?: string;
    allowPrivateNetwork: boolean;
  } {
    const offering = this.offeringFor(route, credential);
    const offeringDecision = offeringRuntimeCredential(offering, 'decisions');
    const merged = mergeRuntimeCredential({
      metadata: credential.metadata,
      stored: credential.runtimeCredential,
      offering: offeringDecision,
    });
    const declaredWireFormat = offeringDecision?.metadata?.wireFormat === 'decisions'
      || offeringDecision?.metadata?.wireFormat === 'systemone'
      ? offeringDecision.metadata.wireFormat
      : undefined;
    const allowCredentialBaseUrl = this.deployment === 'local';
    // Prefer the catalog offering's declared decisions endpoint so a stored
    // chat/anthropic baseUrl on the same credential cannot redirect decisions.
    const configuredBaseUrl = offeringDecision?.baseUrl ?? merged?.baseUrl;
    let baseUrl: string;
    if (allowCredentialBaseUrl && configuredBaseUrl) {
      baseUrl = normalizeRuntimeBaseUrl(configuredBaseUrl);
    } else {
      const candidate = normalizeRuntimeBaseUrl(configuredBaseUrl ?? route.provider.defaultBaseUrl);
      const allowedUrls = new Set<string>();
      for (const safe of [
        ...route.provider.safeBaseUrls,
        ...(offeringDecision?.baseUrl ? [offeringDecision.baseUrl] : []),
      ]) {
        try {
          allowedUrls.add(normalizeRuntimeBaseUrl(safe));
        } catch {
          // Ignore malformed catalog entries.
        }
      }
      if (!allowedUrls.has(candidate)) {
        throw new GatewayProtocolError('Configured provider endpoint is not allowed', {
          code: 'invalid_request',
          status: 400,
          details: { provider: route.provider.id },
        });
      }
      baseUrl = candidate;
    }
    const wireFormat = deriveDecisionWireFormat(baseUrl, declaredWireFormat);
    return {
      endpointUrl: buildDecisionEndpointUrl(baseUrl, wireFormat),
      wireFormat,
      proxy: merged?.proxy,
      allowPrivateNetwork: allowCredentialBaseUrl,
    };
  }

  public async transcribeAudio(input: {
    auth: AuthContext;
    model: string;
    file: File;
    fields: Array<[string, string]>;
    signal?: AbortSignal;
    invocationMetadata?: GatewayInvocationMetadata;
    routing?: TieredRoutingContext;
  }): Promise<{ status: number; contentType: string; body: Uint8Array; model: string }> {
    this.requireScope(input.auth, 'inference:write');
    const principal = this.requirePrincipal(input.auth);

    if (this.tierModelDirectory || input.routing) {
      return this.executeAudioAcrossTiers({
        modality: 'stt',
        model: input.model,
        auth: input.auth,
        principal,
        signal: input.signal,
        routing: input.routing,
        runTier1: this.tier1Executor?.transcribeAudio
          ? (target) => this.tier1Executor!.transcribeAudio!({
              target,
              auth: input.auth,
              model: input.model,
              file: input.file,
              fields: input.fields,
              signal: input.signal,
              invocationMetadata: input.invocationMetadata,
            })
          : undefined,
        runTier2: () => this.transcribeAudioTier2(input),
      });
    }
    return this.transcribeAudioTier2(input);
  }

  private async transcribeAudioTier2(input: {
    auth: AuthContext;
    model: string;
    file: File;
    fields: Array<[string, string]>;
    signal?: AbortSignal;
    invocationMetadata?: GatewayInvocationMetadata;
  }): Promise<{ status: number; contentType: string; body: Uint8Array; model: string }> {
    if (this.builtin?.ownsStt(input.model)) {
      return this.builtin.transcribeAudio({
        auth: input.auth,
        file: input.file,
        fields: input.fields,
        signal: input.signal,
        invocationMetadata: input.invocationMetadata,
      });
    }
    const target = await this.resolveAudioTarget({
      auth: input.auth,
      model: input.model,
      signal: input.signal,
      invocationMetadata: input.invocationMetadata,
    });
    const adapter = this.audioAdapters.resolve(target.baseUrl);
    let result: { status: number; contentType: string; body: Uint8Array };
    try {
      result = await adapter.transcribe(
        {
          apiBase: target.baseUrl,
          apiKey: target.apiKey,
          model: target.route.model,
          providerId: target.route.provider.id,
          proxy: target.proxy,
          allowPrivateNetwork: target.allowPrivateNetwork,
          file: input.file,
          fields: input.fields,
          signal: input.signal,
          invocationMetadata: target.invocationMetadata,
        },
        this.audioHttpRequest(),
      );
    } catch (error) {
      if (input.signal?.aborted) {
        throw abortError();
      }
      const gatewayError = error instanceof GatewayProtocolError
        ? error
        : new GatewayProtocolError('Provider audio request failed', {
            code: 'provider_error',
            status: 502,
            details: { provider: target.route.provider.id },
          });
      await this.recordRouteFailure(target.principal.webId, target.route, gatewayError, input.auth);
      throw gatewayError;
    }
    await this.recordAudioSuccess(target, input.auth);
    return {
      status: result.status,
      contentType: result.contentType,
      body: result.body,
      model: target.route.model,
    };
  }

  public async synthesizeSpeech(input: {
    auth: AuthContext;
    request: SpeechRequest;
    signal?: AbortSignal;
    invocationMetadata?: GatewayInvocationMetadata;
    routing?: TieredRoutingContext;
  }): Promise<{ status: number; contentType: string; response: Response; model: string }> {
    this.requireScope(input.auth, 'inference:write');
    const principal = this.requirePrincipal(input.auth);

    if (this.tierModelDirectory || input.routing) {
      return this.executeAudioAcrossTiers({
        modality: 'tts',
        model: input.request.model,
        auth: input.auth,
        principal,
        signal: input.signal,
        routing: input.routing,
        runTier1: this.tier1Executor?.synthesizeSpeech
          ? (target) => this.tier1Executor!.synthesizeSpeech!({
              target,
              auth: input.auth,
              request: input.request,
              signal: input.signal,
              invocationMetadata: input.invocationMetadata,
            })
          : undefined,
        runTier2: () => this.synthesizeSpeechTier2(input),
      });
    }
    return this.synthesizeSpeechTier2(input);
  }

  private async synthesizeSpeechTier2(input: {
    auth: AuthContext;
    request: SpeechRequest;
    signal?: AbortSignal;
    invocationMetadata?: GatewayInvocationMetadata;
  }): Promise<{ status: number; contentType: string; response: Response; model: string }> {
    if (this.builtin?.ownsTts(input.request.model)) {
      return this.builtin.synthesizeSpeech({
        auth: input.auth,
        request: input.request,
        signal: input.signal,
        invocationMetadata: input.invocationMetadata,
      });
    }
    const target = await this.resolveAudioTarget({
      auth: input.auth,
      model: input.request.model,
      signal: input.signal,
      invocationMetadata: input.invocationMetadata,
    });
    const adapter = this.audioAdapters.resolve(target.baseUrl);
    let result: { status: number; contentType: string; response: Response };
    try {
      result = await adapter.synthesize(
        {
          apiBase: target.baseUrl,
          apiKey: target.apiKey,
          model: target.route.model,
          providerId: target.route.provider.id,
          proxy: target.proxy,
          allowPrivateNetwork: target.allowPrivateNetwork,
          request: input.request,
          signal: input.signal,
          invocationMetadata: target.invocationMetadata,
        },
        this.audioHttpRequest(),
      );
    } catch (error) {
      if (input.signal?.aborted) {
        throw abortError();
      }
      const gatewayError = error instanceof GatewayProtocolError
        ? error
        : new GatewayProtocolError('Provider audio request failed', {
            code: 'provider_error',
            status: 502,
            details: { provider: target.route.provider.id },
          });
      await this.recordRouteFailure(target.principal.webId, target.route, gatewayError, input.auth);
      throw gatewayError;
    }
    await this.recordAudioSuccess(target, input.auth);
    return {
      status: result.status,
      contentType: result.contentType,
      response: result.response,
      model: target.route.model,
    };
  }

  private async executeAudioAcrossTiers<T>(params: {
    modality: Extract<ModelGatewayModality, 'stt' | 'tts'>;
    model: string;
    auth: AuthContext;
    principal: { webId: string };
    signal?: AbortSignal;
    routing?: TieredRoutingContext;
    runTier1?: (target: Tier1ExecutionTarget) => Promise<T>;
    runTier2: () => Promise<T>;
  }): Promise<T> {
    const routing = params.routing ?? {
      policy: DEFAULT_ROUTING_POLICY,
      privacy: DEFAULT_PRIVACY_BOUNDARY,
    };
    const snapshot = await this.loadTierDirectorySnapshot(params.principal.webId, params.auth);
    const tier2FreeOrBuiltin = params.modality === 'stt'
      ? Boolean(this.builtin?.ownsStt(params.model))
      : Boolean(this.builtin?.ownsTts(params.model));
    const plan = planTierCandidates({
      policy: routing.policy,
      privacy: routing.privacy,
      modality: params.modality,
      requestedModel: params.model,
      deployment: this.deployment,
      advertisements: snapshot.advertisements,
      availableRoutesByNodeId: snapshot.routesByNodeId,
      circuitBreaker: this.tierCircuitBreaker,
      now: this.now(),
      tier2: { available: true, freeOrBuiltin: tier2FreeOrBuiltin },
    });
    const executableCandidates = plan.candidates.filter((candidate) =>
      candidate.tier === 'tier2'
      || (candidate.tier === 'tier1' && Boolean(params.runTier1)));

    if (executableCandidates.length === 0) {
      if (routing.privacy === 'local-only') {
        throw privacyBoundaryError(params.modality);
      }
      if (routing.policy === 'cost-free') {
        throw costFreeBlockedError(params.modality);
      }
      return params.runTier2();
    }

    let lastError: unknown;
    for (const candidate of executableCandidates) {
      if (params.signal?.aborted) {
        throw abortError();
      }
      if (candidate.tier === 'tier1') {
        const target = toTier1Target(candidate);
        if (!target || !params.runTier1) {
          continue;
        }
        const circuitKey = tierCircuitKey(target.nodeId, params.modality);
        if (!this.tierCircuitBreaker.canAttempt(circuitKey)) {
          continue;
        }
        let settled = false;
        try {
          const result = await params.runTier1(target);
          settled = true;
          this.tierCircuitBreaker.recordSuccess(circuitKey);
          return result;
        } catch (error) {
          settled = true;
          if (params.signal?.aborted) {
            this.tierCircuitBreaker.recordFailure(circuitKey, { aborted: true });
            throw abortError();
          }
          if (isRetryableTierFault(error, params.signal)) {
            this.tierCircuitBreaker.recordFailure(circuitKey);
            lastError = error;
            this.logger.warn(
              `Tier 1 ${params.modality} failed on node=${target.nodeId}; evaluating next tier candidate`,
            );
            continue;
          }
          this.tierCircuitBreaker.releaseProbe(circuitKey);
          throw error;
        } finally {
          if (!settled) {
            this.tierCircuitBreaker.releaseProbe(circuitKey);
          }
        }
      }

      if (routing.privacy === 'local-only') {
        continue;
      }
      try {
        return await params.runTier2();
      } catch (error) {
        if (params.signal?.aborted) {
          throw abortError();
        }
        if (isRetryableTierFault(error, params.signal)) {
          lastError = error;
          continue;
        }
        throw error;
      }
    }

    if (routing.privacy === 'local-only') {
      throw privacyBoundaryError(params.modality);
    }
    if (routing.policy === 'cost-free') {
      throw costFreeBlockedError(params.modality);
    }
    throw lastError ?? new GatewayProtocolError('No model tier available', {
      code: 'no_model_available',
      status: 503,
    });
  }

  private async resolveAudioTarget(input: {
    auth: AuthContext;
    model: string;
    signal?: AbortSignal;
    invocationMetadata?: GatewayInvocationMetadata;
  }): Promise<{
    principal: { webId: string };
    route: ModelRouteResult;
    credential: StoredGatewayCredential;
    apiKey: string;
    baseUrl: string;
    proxy?: string;
    allowPrivateNetwork: boolean;
    invocationMetadata?: GatewayInvocationMetadata;
  }> {
    this.requireScope(input.auth, 'inference:write');
    const principal = this.requirePrincipal(input.auth);
    let route = await this.router.route({
      webId: principal.webId,
      deployment: this.deployment,
      auth: input.auth,
      model: input.model,
      signal: input.signal,
    });
    let credential = route.credential as StoredGatewayCredential;
    const executionGrant = await this.assertCredentialAdmitted(route, credential, input.auth);
    const renewalAttempted = new Set<string>();
    if (!credential.executionHostConnection
      && await this.renewCredentialIfExpired(principal, credential, input.auth, renewalAttempted, input.signal)) {
      route = await this.applyRenewedCredential(principal, input.auth, route, credential);
      credential = route.credential as StoredGatewayCredential;
    }
    if (credential.executionHostConnection) {
      throw new GatewayProtocolError('The selected execution-host connection is unavailable for audio endpoints', {
        code: 'credential_unavailable',
        status: 403,
      });
    }
    const offering = this.offeringFor(route, credential);
    const merged = mergeRuntimeCredential({
      metadata: credential.metadata,
      stored: credential.runtimeCredential,
      offering: offeringRuntimeCredential(offering, 'chatCompletions')
        ?? offeringRuntimeCredential(offering, 'responses'),
    });
    const supportsOpenAiProtocol = route.provider.protocols.includes('chatCompletions')
      || route.provider.protocols.includes('responses');
    const offeringSupportsOpenAi = !offering
      || offering.endpoints.length === 0
      || offering.endpoints.some((endpoint) => endpoint.protocol === 'chatCompletions' || endpoint.protocol === 'responses');
    if (!supportsOpenAiProtocol || !offeringSupportsOpenAi || merged?.compatibility === 'anthropic') {
      throw new GatewayProtocolError('The selected credential does not support OpenAI-compatible audio endpoints', {
        code: 'invalid_request',
        status: 400,
        details: { provider: route.provider.id, model: route.model },
      });
    }
    const allowCredentialBaseUrl = this.deployment === 'local';
    const configuredBaseUrl = merged?.baseUrl;
    let baseUrl: string;
    if (allowCredentialBaseUrl && configuredBaseUrl) {
      baseUrl = normalizeRuntimeBaseUrl(configuredBaseUrl);
    } else {
      const candidate = normalizeRuntimeBaseUrl(configuredBaseUrl ?? route.provider.defaultBaseUrl);
      const safeBaseUrls = route.provider.safeBaseUrls.map((url) => {
        try {
          return normalizeRuntimeBaseUrl(url);
        } catch {
          return undefined;
        }
      });
      if (!safeBaseUrls.includes(candidate)) {
        throw new GatewayProtocolError('Configured provider endpoint is not allowed', {
          code: 'invalid_request',
          status: 400,
          details: { provider: route.provider.id },
        });
      }
      baseUrl = candidate;
    }
    const apiKey = await this.openApiKey(principal, route, credential, input.auth);
    const invocationMetadata = this.dispatchInvocationMetadata(route, credential, executionGrant) ?? input.invocationMetadata;
    return {
      principal,
      route,
      credential,
      apiKey,
      baseUrl,
      proxy: merged?.proxy,
      allowPrivateNetwork: allowCredentialBaseUrl,
      invocationMetadata,
    };
  }

  private audioHttpRequest(): AudioUpstreamHttpRequest {
    return (input) => this.transport.request({
      url: input.url,
      method: input.method,
      headers: input.headers,
      ...(input.body !== undefined ? { body: input.body } : {}),
      proxy: input.proxy,
      allowPrivateNetwork: input.allowPrivateNetwork,
      signal: input.signal,
      redirect: input.redirect,
    });
  }

  private async recordAudioSuccess(
    target: {
      principal: { webId: string };
      route: ModelRouteResult;
      credential: StoredGatewayCredential;
    },
    auth: AuthContext,
  ): Promise<void> {
    if (!target.credential.executionHostConnection) {
      await this.credentials.recordSuccess?.({
        ...healthRecord(target.principal.webId, this.deployment, target.route),
        auth,
        occurredAt: this.now(),
      }).catch(() => this.logger.warn('Could not persist credential health after a successful audio request.'));
    }
  }

  public async listModels(auth: AuthContext): Promise<GatewayModelListItem[]> {
    this.requireScope(auth, 'models:read');
    const principal = this.requirePrincipal(auth);
    const builtin = this.builtin?.listModels() ?? [];
    const [local, cloud, tierSnapshot] = await Promise.all([
      this.router.listVisibleModels({
        webId: principal.webId,
        deployment: this.deployment,
        auth,
      }).then((models) => ({ ok: true as const, models }), (error: unknown) => ({ ok: false as const, error })),
      this.cloudModels?.listModels(auth) ?? [],
      this.tierModelDirectory ? this.loadTierDirectorySnapshot(principal.webId, auth) : Promise.resolve(undefined),
    ]);
    const localModels = local.ok ? local.models : [];
    const tier1Models = tierSnapshot ? this.projectTier1Models(tierSnapshot) : [];
    const models = unionGatewayModelLists([...tier1Models, ...builtin, ...localModels], cloud);
    if (!local.ok) {
      if (models.length === 0 && !this.builtin) {
        throw local.error;
      }
      this.logger.warn(`Pod-backed models unavailable; serving the available platform directory: ${safePodFailureCode(local.error)}`);
    }
    return this.qualifyModelList(models, builtin, localModels);
  }

  private async loadTierDirectorySnapshot(webId: string, auth: AuthContext): Promise<TierModelDirectorySnapshot> {
    if (!this.tierModelDirectory) {
      return { advertisements: [] };
    }
    try {
      return await this.tierModelDirectory.listForPrincipal({
        webId,
        deployment: this.deployment,
        auth,
      });
    } catch {
      this.logger.warn('Tier 1 edge node capability directory unavailable; continuing without edge advertisements.');
      return { advertisements: [] };
    }
  }

  private projectTier1Models(snapshot: TierModelDirectorySnapshot): GatewayModelProjection[] {
    const now = this.now();
    const isCloud = this.deployment === 'cloud';
    const projected: GatewayModelProjection[] = [];
    for (const ad of snapshot.advertisements) {
      if (!isModelGatewayAdvertisementFresh(ad, now)) {
        continue;
      }
      if (isCloud) {
        const routes = snapshot.routesByNodeId?.get(ad.nodeId) ?? [];
        const allowedIds = ad.routeIds && ad.routeIds.length > 0 ? new Set(ad.routeIds) : undefined;
        const hasVerifiedRoute = routes.some((route) =>
          (!allowedIds || allowedIds.has(route.id)) && isVerifiedCloudTier1Route(route, now));
        if (!hasVerifiedRoute) {
          continue;
        }
      }
      for (const model of ad.models) {
        const health = model.health?.status ?? ad.health.status;
        const latencyMs = model.health?.latencyMs ?? ad.health.latencyMs;
        const capabilities = {
          ...(model.modalities.includes('stt') ? { audioTranscriptions: true } : {}),
          ...(model.modalities.includes('tts') ? { audioSpeech: true } : {}),
          ...(model.modalities.includes('embedding') ? { embedding: true } : {}),
        };
        projected.push({
          id: model.id,
          object: 'model',
          owned_by: `node:${ad.nodeId}`,
          ...(model.contextWindow !== undefined ? { context_window: model.contextWindow } : {}),
          ...(Object.keys(capabilities).length > 0 ? { capabilities } : {}),
          ...(model.protocols && model.protocols.length > 0 ? { protocols: model.protocols as GatewayModelProtocol[] } : {}),
          xpod_routing: {
            tier: 'tier1',
            online: ad.online,
            health,
            ...(latencyMs !== undefined ? { latency_ms: latencyMs } : {}),
            node_id: ad.nodeId,
            ...(model.isolationMode ? { isolation_mode: model.isolationMode } : {}),
          },
        });
      }
    }
    return projected;
  }

  private qualifyModelList(
    models: GatewayModelListItem[],
    builtin: readonly GatewayModelProjection[],
    local: readonly GatewayModelProjection[],
  ): GatewayModelListItem[] {
    const names = new Set<string>();
    const ambiguous = new Set<string>();
    for (const { id } of models) {
      if (names.has(id)) ambiguous.add(id);
      names.add(id);
    }
    if (ambiguous.size === 0) return models;
    const builtinIds = new Set(builtin.map(gatewayModelIdentity));
    const localIds = new Set(local.map(gatewayModelIdentity));
    return models.map(model => {
      if (!ambiguous.has(model.id) || model.owned_by.includes('/')) return model;
      const routeId = `${model.owned_by}/${model.id}`;
      // An existing opaque model ID or alias retains precedence over a qualified route.
      if (names.has(routeId) || this.registry.resolveAlias(routeId)) return model;
      const key = gatewayModelIdentity(model);
      const canonicalBuiltin = this.builtin?.canonicalModel(routeId)
        ?? this.builtin?.canonicalDecisionModel(routeId)
        ?? this.builtin?.canonicalSttModel(routeId)
        ?? this.builtin?.canonicalTtsModel(routeId);
      if (builtinIds.has(key) && canonicalBuiltin === model.id) {
        return { ...model, xpod_route_id: routeId };
      }
      const ownsBuiltin = Boolean(
        this.builtin?.owns(routeId)
        || this.builtin?.ownsDecision(routeId)
        || this.builtin?.ownsStt(routeId)
        || this.builtin?.ownsTts(routeId),
      );
      return localIds.has(key)
        && this.registry.getProvider(model.owned_by)?.id === model.owned_by
        && !ownsBuiltin
        ? { ...model, xpod_route_id: routeId }
        : model;
    });
  }

  public async acceptanceProvenance(input: {
    auth: AuthContext;
    model: string;
    xpodBaseUrl: string;
  }): Promise<GatewayAcceptanceProvenance> {
    this.requireScope(input.auth, 'acceptance:read');
    const principal = this.requirePrincipal(input.auth);
    if (!isGatewayKeySolidPrincipal(input.auth)) {
      throw new GatewayProtocolError('Acceptance provenance requires a Gateway API key principal', {
        code: 'invalid_request',
        status: 403,
      });
    }
    let route: ModelRouteResult;
    try {
      route = await this.router.route({
        webId: principal.webId,
        deployment: this.deployment,
        auth: input.auth,
        model: input.model,
      });
    } catch (error) {
      if (error instanceof GatewayProtocolError && error.code === 'credential_unavailable') {
        throw new GatewayProtocolError('Acceptance provenance credential route was not resolved', {
          code: 'credential_unavailable',
          status: 404,
          details: error.details,
        });
      }
      throw error;
    }
    if (route.model !== requestedRouteModel(input.model)) {
      throw new GatewayProtocolError('Acceptance provenance credential route was not resolved', {
        code: 'credential_unavailable',
        status: 404,
        details: { model: input.model },
      });
    }
    const credential = route.credential as StoredGatewayCredential;
    return {
      webId: principal.webId,
      gatewayKeyId: input.auth.gatewayKeyId ?? 'unknown',
      gatewayKeyFingerprint: input.auth.gatewayKeyFingerprint,
      credentialIriHash: hashProvenanceValue(credential.credentialIri),
      secretCellRefHash: hashProvenanceValue(
        credential.encryptedSecret?.credentialIri ?? credential.credentialIri,
      ),
      providerId: route.provider.id,
      providerRouteSource: 'pod-credential',
      xpodBaseUrl: input.xpodBaseUrl,
      generatedAt: this.now().toISOString(),
    };
  }

  private async *executeWithCredentialFailover(input: {
    principal: { webId: string };
    protocol: GatewayProtocol;
    request: GatewayRequest;
    route: ModelRouteResult;
    auth: AuthContext;
    signal?: AbortSignal;
    invocationMetadata?: GatewayInvocationMetadata;
  }): AsyncIterable<GatewayEvent> {
    let route = input.route;
    let firstClientEventEmitted = false;
    const attempted = new Set<string>();
    // A single request may renew a given credential at most once, so a credential the provider
    // keeps rejecting cannot turn into a refresh loop.
    const renewalAttempted = new Set<string>();

    for (;;) {
      // A request that is already cancelled must not start a renewal or another upstream attempt.
      if (input.signal?.aborted) throw abortError();
      attempted.add(route.credential.id);
      let credential = route.credential as StoredGatewayCredential;
      try {
        let finalUsage: GatewayUsage | undefined;
        // A stored subscription session is admitted before any renewal or upstream call:
        // a login that only proved identity must not be refreshed into a paid session.
        const executionGrant = await this.assertCredentialAdmitted(route, credential, input.auth);
        if (!credential.executionHostConnection
          && await this.renewCredentialIfExpired(input.principal, credential, input.auth, renewalAttempted, input.signal)) {
          // The stored secret was replaced; reload the same row so the provider call below opens the
          // renewed token instead of the stale route snapshot.
          route = await this.applyRenewedCredential(input.principal, input.auth, route, credential);
          credential = route.credential as StoredGatewayCredential;
        }
        if (input.signal?.aborted) throw abortError();
        const connection = credential.executionHostConnection;
        if (connection && (
          !connection.enabled || connection.id !== credential.id
          || connection.provider !== route.provider.id || connection.authMode !== credential.authMode
          || connection.offeringId !== stringMetadata(credential.metadata, 'offeringId')
          || !executionHostConnectionAdmitted(this.registry, connection, this.deployment)
          || explicitCredentialIdFor(input.request) !== connection.id
        )) {
          throw new GatewayProtocolError('The selected execution-host connection is unavailable', {
            code: 'credential_unavailable', status: 403,
          });
        }
        const hostAccess = await connection?.openAccess(input.signal);
        const apiKey = hostAccess?.accessToken ?? await this.openApiKey(input.principal, route, credential, input.auth);
        const adapter = this.runtimes.get(route.provider.id);
        const lease = this.sharesIndexCapacity(route.provider.id) ? await this.workloadAdmission?.enterInteractive({
          deployment: this.deployment, webId: input.principal.webId, credentialIri: credential.credentialIri,
        }, input.signal) : undefined;
        try {
          const signal = lease?.signal ?? input.signal;
          signal?.throwIfAborted();
          const upstream = adapter.execute({
            request: input.request,
            apiKey,
            credential: hostAccess ? undefined : this.runtimeCredentialFor(route, credential, input.protocol),
            ...(hostAccess ? { serverPolicy: hostAccess.serverPolicy } : {}),
            signal,
            // A declared offering presents its own truthful program identity: the
            // caller's user-agent/session headers are replaced, never forwarded.
            invocationMetadata: this.dispatchInvocationMetadata(route, credential, executionGrant) ?? input.invocationMetadata,
          });
          for await (const event of upstream) {
            signal?.throwIfAborted();
            if (event.type === 'usage') {
              finalUsage = event.usage;
            }
            if (!firstClientEventEmitted) {
              firstClientEventEmitted = true;
              this.router.markClientEventEmitted(route);
            }
            yield event;
          }
          signal?.throwIfAborted();
        } catch (error) {
          if (lease?.signal.reason instanceof WorkloadAdmissionUnavailable) throw lease.signal.reason;
          throw error;
        } finally {
          await lease?.release();
        }
        if (!connection) {
          await this.credentials.recordSuccess?.({
            ...healthRecord(input.principal.webId, this.deployment, route), auth: input.auth, occurredAt: this.now(),
          }).catch(() => this.logger.warn('Could not persist credential health after a successful request.'));
        }
        await this.recordUsage(input.principal.webId, input.auth, route, finalUsage);
        return;
      } catch (error) {
        // A cancelled request must not renew, record health, or issue another provider request.
        if (input.signal?.aborted) throw abortError();
        if (error instanceof WorkloadAdmissionUnavailable) {
          throw new GatewayProtocolError(error.message, { code: 'provider_error', status: 503 });
        }
        // Renew before recording health: a recoverable rejection must not be recorded as a
        // credential failure that disables the session.
        const renewed = !credential.executionHostConnection && !firstClientEventEmitted
          && isCredentialAuthenticationFailure(error)
          && await this.tryRenewCredential(
            input.principal,
            credential,
            input.auth,
            'authentication_failed',
            renewalAttempted,
            input.signal,
          );
        if (renewed) {
          const fresh = await this.reloadCredential(input.principal, input.auth, credential);
          if (input.signal?.aborted) throw abortError();
          // Only retry once the renewed row is observable; retrying with the stale secret would
          // repeat the exact request the provider just rejected.
          if (fresh) {
            route = { ...route, credential: fresh };
            continue;
          }
        }
        await this.recordRouteFailure(input.principal.webId, route, error, input.auth);
        if (!firstClientEventEmitted && this.router.canFailOver(route) && isCredentialFailoverError(error)) {
          const nextRoute = await this.findFailoverRoute(
            input.principal.webId, input.auth, input.protocol, input.request, route, attempted);
          if (nextRoute) {
            route = nextRoute;
            continue;
          }
        }
        throw error;
      }
    }
  }

  private async recordUsage(webId: string, auth: AuthContext, route: ModelRouteResult, usage: GatewayUsage | undefined): Promise<void> {
    if (!this.usageRecorder || !usage) {
      return;
    }
    const inputTokens = normalizeTokenCount(usage.inputTokens);
    const outputTokens = normalizeTokenCount(usage.outputTokens);
    const totalTokens = normalizeTokenCount(usage.totalTokens ?? inputTokens + outputTokens);
    if (totalTokens === 0) {
      return;
    }
    try {
      const gatewayKeyId = auth.type === 'solid' ? auth.gatewayKeyId : undefined;
      const clientId = auth.type === 'solid' ? auth.clientId : undefined;
      await this.usageRecorder({
        webId,
        apiKeyId: gatewayKeyId ?? clientId,
        gatewayKeyId,
        clientId,
        provider: route.provider.id,
        model: route.model,
        inputTokens,
        outputTokens,
        totalTokens,
      });
    } catch {
      // Usage accounting must not turn a completed upstream response into an inference failure.
    }
  }

  private async findFailoverRoute(
    webId: string,
    auth: AuthContext,
    protocol: GatewayProtocol | GatewayDecisionProtocol,
    request: Partial<Pick<GatewayRequest, 'previousResponseId' | 'protocolExtensions'>> & { explicitCredentialId?: string },
    failedRoute: ModelRouteResult,
    attempted: Set<string>,
  ): Promise<ModelRouteResult | undefined> {
    try {
      return await this.router.route({
        webId,
        deployment: this.deployment,
        auth,
        model: `${failedRoute.provider.id}/${failedRoute.model}`,
        conversationId: protocol === 'decisions' ? undefined : conversationIdFor(request as GatewayRequest),
        // The replacement is part of the same request, so it dispatches with the
        // same protocol: the endpoint scope is the endpoint this request would
        // actually reach, not another protocol's endpoint on the same offering.
        protocol,
        // Keep the replacement inside the failed connection's program-declared
        // offering and effective destination so a transient 429 cannot silently
        // move the call onto a different billing contract or authority.
        preserveOfferingOf: failedRoute.credential,
      }, attempted);
    } catch (error) {
      if (error instanceof GatewayProtocolError && error.code === 'credential_unavailable') {
        return undefined;
      }
      throw error;
    }
  }

  /**
   * Asks the shared credential lifecycle for a usable session whenever the stored one is already
   * past its expiry. Non-OAuth credentials and stores without a lifecycle hook are left alone.
   */
  private async renewCredentialIfExpired(
    principal: { webId: string },
    credential: StoredGatewayCredential,
    auth: AuthContext,
    renewalAttempted: Set<string>,
    signal?: AbortSignal,
  ): Promise<boolean> {
    const expiresAt = credential.expiresAt?.getTime();
    if (expiresAt === undefined || expiresAt > this.now().getTime()) {
      return false;
    }
    return this.tryRenewCredential(principal, credential, auth, 'expired', renewalAttempted, signal);
  }

  /**
   * Renews at most once per credential per request; returns whether a retry may proceed. A typed
   * reauthorization requirement is rethrown so the caller surfaces it instead of issuing another
   * provider request with a session that is already known to be invalid.
   */
  private async tryRenewCredential(
    principal: { webId: string },
    credential: StoredGatewayCredential,
    auth: AuthContext,
    reason: GatewayCredentialRenewalReason,
    renewalAttempted: Set<string>,
    signal?: AbortSignal,
  ): Promise<boolean> {
    if (signal?.aborted) throw abortError();
    const renew = this.credentials.renewCredential;
    if (!renew || credential.authMode !== 'deviceCodeOAuth' || renewalAttempted.has(credential.id)) {
      return false;
    }
    renewalAttempted.add(credential.id);
    try {
      const renewed = await renew.call(this.credentials, {
        webId: principal.webId,
        deployment: this.deployment,
        provider: credential.provider,
        credentialId: credential.id,
        credentialIri: credential.credentialIri,
        observedVersion: credential.version,
        reason,
        auth,
        signal,
      });
      if (signal?.aborted) throw abortError();
      return renewed;
    } catch (error) {
      if (signal?.aborted) throw abortError();
      if (isReauthRequiredError(error)) throw error;
      // Log a typed safe code only: a raw error message could carry upstream token/response text.
      this.logger.warn(
        `Credential renewal failed for provider ${credential.provider}: ${renewalFailureCode(error)}`,
      );
      return false;
    }
  }

  /**
   * Re-reads the renewed row so the next attempt uses the new secret and its version. The reload
   * must land on the same credential identity and the row must still be currently eligible: a
   * concurrent disable, revoke or reauth between the lifecycle write and this read must not hand a
   * revoked session back to the provider. Returns undefined when the credential is no longer usable.
   */
  private async reloadCredential(
    principal: { webId: string },
    auth: AuthContext,
    expected: Pick<StoredGatewayCredential, 'id' | 'provider' | 'credentialIri'>,
  ): Promise<StoredGatewayCredential | undefined> {
    try {
      const credentials = await this.credentials.listCredentials({
        webId: principal.webId,
        deployment: this.deployment,
        auth,
      });
      const candidate = credentials.find((row) =>
        row.id === expected.id
        && row.credentialIri === expected.credentialIri
        && normalizeProviderId(row.provider) === normalizeProviderId(expected.provider));
      return candidate && this.router.isCredentialEligible(candidate, this.deployment) ? candidate : undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * Swaps the reloaded row into the route. Throws when the renewed row cannot be observed, because
   * retrying with the stale secret would repeat the request the provider just rejected.
   */
  private async applyRenewedCredential(
    principal: { webId: string },
    auth: AuthContext,
    route: ModelRouteResult,
    credential: StoredGatewayCredential,
  ): Promise<ModelRouteResult> {
    const fresh = await this.reloadCredential(principal, auth, credential);
    if (!fresh) {
      throw new GatewayProtocolError('Renewed credential could not be reloaded', {
        code: 'credential_unavailable',
        status: 401,
        details: { credentialId: credential.id },
      });
    }
    return { ...route, credential: fresh };
  }

  /**
   * Program-side subscription admission for the credential a route selected.
   *
   * Routing already filters on the same declaration, so reaching this point with
   * an unadmitted subscription means the row was selected by an older path or a
   * concurrent write. Either way the request fails closed before a token refresh
   * or an upstream call, with the declaration's actionable reason.
   */
  private async assertCredentialAdmitted(
    route: ModelRouteResult,
    credential: StoredGatewayCredential,
    auth?: AuthContext,
  ): Promise<VerifiedExecutionGrant | undefined> {
    const admission = this.registry.admissionForCredential({
      provider: route.provider.id,
      authMode: credential.authMode,
      offeringId: stringMetadata(credential.metadata, 'offeringId'),
      deployment: this.deployment === 'cloud' ? 'cloud' : 'local',
    });
    if (admission && admission.decision.status !== 'admitted') {
      throw new GatewayProtocolError('Subscription offering is not admitted for this deployment', {
        code: 'credential_unavailable',
        status: 403,
        details: {
          provider: route.provider.id,
          credentialId: credential.id,
          offeringId: admission.offering.id,
          reason: admission.decision.code,
          message: admission.decision.reason,
        },
      });
    }
    // A dispatch requirement is narrower than subscription admission: the key is an
    // ordinary API key, and this only narrows which Xpod entry point may spend it.
    // Evidence binds an active task grant to the device’s signed request proof.
    const dispatch = this.registry.dispatchForCredential({
      provider: route.provider.id,
      offeringId: stringMetadata(credential.metadata, 'offeringId'),
      deployment: this.deployment === 'cloud' ? 'cloud' : 'local',
    });
    if (!dispatch) return undefined;
    if (dispatch.status === 'admitted') return undefined;
    // Only the grant requirement is satisfiable: a deployment rule must fail here even
    // for a caller whose credential would otherwise verify as an owned grant.
    const grant = dispatch.code === 'execution_grant_unverified'
      ? await this.verifyExecutionGrant(auth)
      : undefined;
    if (!grant) {
      throw new GatewayProtocolError('Offering requires a verified server execution grant', {
        code: 'credential_unavailable',
        status: 403,
        details: {
          provider: route.provider.id,
          credentialId: credential.id,
          offeringId: stringMetadata(credential.metadata, 'offeringId'),
          reason: dispatch.code,
          message: dispatch.reason,
        },
      });
    }
    return grant;
  }

  /**
   * Require the device's signed proof and the matching active task grant.
   */
  private async verifyExecutionGrant(
    auth: AuthContext | undefined,
  ): Promise<VerifiedExecutionGrant | undefined> {
    const input = auth?.type === 'solid' && localExecutionProofInput(auth, auth.webId);
    if (!this.executionGrants || !input) return undefined;
    try {
      const grant = await this.executionGrants.verify(input);
      return grant && { ...grant, sessionId: input.sessionId };
    } catch {
      return undefined;
    }
  }

  /**
   * Per-invocation identity the Gateway is allowed to present upstream.
   *
   * For an offering with a dispatch declaration the program's own identity wins: the
   * product name and version come from this build, and the conversation session comes
   * from the verified execution grant. Anything the caller sent is dropped, so a
   * self-asserted client or session cannot reach the upstream at all. Every other
   * offering keeps forwarding exactly the headers it forwarded before.
   */
  private dispatchInvocationMetadata(
    route: ModelRouteResult,
    credential: StoredGatewayCredential,
    executionGrant: VerifiedExecutionGrant | undefined,
  ): GatewayInvocationMetadata | undefined {
    const offeringId = stringMetadata(credential.metadata, 'offeringId');
    const declaration = offeringDispatchDeclaration(route.provider.id, offeringId);
    if (!declaration) {
      return undefined;
    }
    const client = declaration.upstreamIdentity?.client ?? 'Xpod';
    return {
      userAgent: `${client}/${XPOD_VERSION}`,
      ...(executionGrant ? { sessionId: sessionForExecutionGrant(executionGrant) } : {}),
    };
  }

  private async openApiKey(
    principal: { webId: string },
    route: Pick<ModelRouteResult, 'provider'>,
    credential: StoredGatewayCredential,
    auth?: AuthContext,
  ): Promise<string> {
    if (credential.storageMode === 'plaintext-v1') {
      const secret = decodePlaintextCredential(credential);
      const apiKey = secret.apiKey ?? secret.accessToken ?? secret.token;
      if (typeof apiKey === 'string' && apiKey) return apiKey;
      throw new GatewayProtocolError('Credential secret does not contain a usable provider token', {
        code: 'credential_unavailable',
        status: 403,
      });
    }
    if (!credential.encryptedSecret) {
      throw new GatewayProtocolError('Credential secret is unavailable', {
        code: 'credential_unavailable',
        status: 403,
      });
    }
    const secret = await this.vault.open(
      principal,
      credential.credentialIri,
      credential.provider,
      credential.encryptedSecret,
    );
    if (auth && this.vault.needsRewrap?.(credential.encryptedSecret) && this.credentials.rewrapCredential) {
      const rewrapped = await this.vault.rewrap(principal, credential.encryptedSecret);
      await this.credentials.rewrapCredential({
        webId: principal.webId,
        deployment: this.deployment,
        credentialId: credential.id,
        expectedVersion: credential.version,
        encryptedSecret: rewrapped,
        auth,
      });
    }
    const apiKey = secret.apiKey ?? secret.accessToken ?? secret.token;
    if (typeof apiKey !== 'string' || !apiKey) {
      if (isLocalOfferingRoute(this.registry, route, credential)) {
        return '';
      }
      throw new GatewayProtocolError('Credential secret does not contain a usable provider token', {
        code: 'credential_unavailable',
        status: 403,
        details: { provider: route.provider.id, credentialId: credential.id },
      });
    }
    return apiKey;
  }

  private runtimeCredentialFor(
    route: ModelRouteResult,
    credential: StoredGatewayCredential,
    protocol: GatewayProtocol,
  ): ProviderRuntimeCredential | undefined {
    // The offering endpoint is the base layer; Pod metadata and the stored
    // runtime credential override it in that order. `mergeRuntimeCredential` is
    // the same precedence the routing scope bounds, so what is dispatched and
    // what is scoped can never drift apart.
    const merged = mergeRuntimeCredential({
      metadata: credential.metadata,
      stored: credential.runtimeCredential,
      offering: offeringRuntimeCredential(this.offeringFor(route, credential), protocol),
    });
    const allowPrivateNetwork = this.deployment === 'local';
    if (!merged && !allowPrivateNetwork) return undefined;
    return {
      ...(merged ?? {}),
      // This field is a runtime trust decision, never a Pod preference.
      allowPrivateNetwork,
    };
  }

  /**
   * The offering this credential dispatches through. This is the historical
   * dispatch order (declared offering, standard offering for the auth mode,
   * unique runtime match, product id, any runtime match), shared with the
   * routing scope so the endpoint a connection is bound to is the endpoint it
   * is actually sent to. A contradictory declaration still fails closed here,
   * exactly as before: dispatch never guesses past it.
   */
  private offeringFor(route: ModelRouteResult, credential: StoredGatewayCredential) {
    const product = this.registry.getProduct(route.provider.id) ?? this.registry.getProduct(credential.provider);
    if (!product) {
      return undefined;
    }
    const offeringId = stringMetadata(credential.metadata, 'offeringId');
    const dispatch = resolveDispatchOffering(product, {
      provider: credential.provider,
      authMode: credential.authMode,
      offeringId,
    });
    if (dispatch.incompatibleOffering) {
      throw new GatewayProtocolError('Credential offering is not compatible with credential auth mode', {
        code: 'credential_unavailable',
        status: 403,
        details: {
          provider: route.provider.id,
          credentialId: credential.id,
          offeringId,
          authMode: credential.authMode,
        },
      });
    }
    return dispatch.offering;
  }

  private async recordRouteFailure(
    webId: string,
    route: ModelRouteResult,
    error: unknown,
    auth: AuthContext,
  ): Promise<void> {
    const status = providerFailureStatus(error);
    const occurredAt = this.now();
    const normalized = normalizeGatewayError(error);
    const failureCode = stringMetadata(normalized.error.details, 'classification') ?? classifyProviderStatus(status ?? 502);
    const delay = retryAfterDelayMs(stringMetadata(normalized.error.details, 'retryAfter'), occurredAt.getTime());
    const rateLimitResetAt = failureCode === 'rate_limited' ? new Date(occurredAt.getTime() + (delay ?? 60_000)) : undefined;
    if (rateLimitResetAt) {
      await this.router.recordCooldown({
        webId,
        deployment: this.deployment,
        credentialId: route.credential.id,
        // The volatile cache is scoped by the canonical connection IRI. A 429
        // on one Pod's `...#first` must not cool another Pod's healthy
        // `...#first`; the durable Pod-scoped record stays authoritative.
        credentialIri: route.credential.credentialIri,
        until: rateLimitResetAt,
      });
    }
    if (!(route.credential as StoredGatewayCredential).executionHostConnection) {
      await this.credentials.recordFailure?.({
        ...healthRecord(webId, this.deployment, route),
        status,
        errorCode: normalized.error.code,
        failureCode, occurredAt, rateLimitResetAt, auth,
      }).catch(() => this.logger.warn('Could not persist credential health after a failed request.'));
    }
  }

  private canForwardInferenceToCloud(
    error: unknown,
    auth: AuthContext,
    request: GatewayRequest,
    routing?: TieredRoutingContext,
  ): boolean {
    if (routing?.privacy === 'local-only') {
      return false;
    }
    if (routing?.policy === 'cost-free') {
      return false;
    }
    if (!this.cloudModels) {
      return false;
    }
    if (explicitCredentialIdFor(request)) {
      return false;
    }
    if (!callerIdentityAuthorization(auth)) {
      return false;
    }
    if (!(error instanceof GatewayProtocolError)) {
      return false;
    }
    return error.code === 'credential_unavailable'
      || error.code === 'model_not_available'
      || error.code === 'no_model_available'
      || (error.code === 'invalid_request' && error.message === 'Unable to resolve model route');
  }

  /**
   * The deployment built-in publishes the OpenAI Chat and Responses protocols only. An explicit
   * credential id keeps the request on the Pod path, and a different protocol falls through so the
   * caller is not told an upstream protocol is available when it is not.
   */
  private builtinHandles(protocol: GatewayProtocol, request: GatewayRequest): boolean {
    return Boolean(this.builtin)
      && (protocol === 'chatCompletions' || protocol === 'responses')
      && this.builtin!.owns(request.model)
      && !explicitCredentialIdFor(request);
  }

  private builtinRoute(model: string | undefined): ModelRouteResult {
    // Route evidence carries the BARE canonical model: a client that followed
    // the advertised `xpod-builtin` provider namespace must not leak that
    // qualified form into the route or the upstream request.
    const requested = this.builtin!.canonicalModel(model) ?? model?.trim() ?? DEPLOYMENT_BUILTIN_CONNECTION_ID;
    const provider: ProviderDescriptor = {
      id: this.builtin!.id,
      label: this.builtin!.label,
      authModes: ['apiKey'],
      protocols: ['chatCompletions', 'responses'],
      defaultBaseUrl: '',
      safeBaseUrls: [],
      capabilities: {},
      models: [{ id: requested }],
    };
    return {
      provider,
      model: requested,
      credential: {
        id: 'deployment-builtin',
        credentialIri: 'deployment-builtin',
        provider: this.builtin!.id,
        authMode: 'apiKey',
        enabled: true,
      },
      source: 'exact-model',
      failover: { allowedBeforeFirstEvent: false, committed: true, clientEventEmitted: false },
    };
  }

  private tier1Route(candidate: TierCandidate): ModelRouteResult {
    const modelId = candidate.modelId ?? 'tier1';
    const nodeId = candidate.nodeId ?? 'edge';
    const provider: ProviderDescriptor = {
      id: `node:${nodeId}`,
      label: `Edge Node ${nodeId}`,
      authModes: ['local'],
      protocols: ['chatCompletions', 'responses', 'anthropic'],
      defaultBaseUrl: '',
      safeBaseUrls: [],
      capabilities: {},
      models: [{ id: modelId }],
    };
    return {
      provider,
      model: modelId,
      credential: {
        id: `tier1:${nodeId}`,
        credentialIri: `tier1:${nodeId}`,
        provider: provider.id,
        authMode: 'local',
        enabled: true,
      },
      source: 'exact-model',
      failover: { allowedBeforeFirstEvent: true, committed: false, clientEventEmitted: false },
    };
  }

  private tier2PlaceholderRoute(model: string | undefined): ModelRouteResult {
    const requested = model?.trim() || 'tier2';
    const provider: ProviderDescriptor = {
      id: 'tier2',
      label: 'Tier 2',
      authModes: ['apiKey'],
      protocols: ['chatCompletions', 'responses', 'anthropic'],
      defaultBaseUrl: '',
      safeBaseUrls: [],
      capabilities: {},
      models: [{ id: requested }],
    };
    return {
      provider,
      model: requested,
      credential: {
        id: 'tier2-gateway',
        credentialIri: 'tier2-gateway',
        provider: 'tier2',
        authMode: 'apiKey',
        enabled: true,
      },
      source: 'exact-model',
      failover: { allowedBeforeFirstEvent: true, committed: false, clientEventEmitted: false },
    };
  }

  private cloudIdentityRoute(model: string | undefined): ModelRouteResult {
    const requested = model?.trim() || 'cloud';
    const provider: ProviderDescriptor = {
      id: 'cloud',
      label: 'Cloud',
      authModes: ['apiKey'],
      protocols: ['chatCompletions', 'responses', 'anthropic'],
      defaultBaseUrl: this.cloudModels?.modelsUrl.replace(/\/v1\/models\/?$/u, '/') ?? 'https://id.undefineds.co/',
      safeBaseUrls: [],
      capabilities: {},
      models: [{ id: requested }],
    };
    return {
      provider,
      model: requested,
      credential: {
        id: 'cloud-identity',
        credentialIri: 'cloud-identity',
        provider: 'cloud',
        authMode: 'apiKey',
        enabled: true,
      },
      source: 'exact-model',
      failover: {
        allowedBeforeFirstEvent: false,
        committed: true,
        clientEventEmitted: false,
      },
    };
  }

  private requirePrincipal(auth: AuthContext): { webId: string } {
    const webId = getWebId(auth);
    if (!webId) {
      throw new GatewayProtocolError('Gateway requests require a Solid WebID principal', {
        code: 'invalid_request',
        status: 401,
      });
    }
    return { webId };
  }

  private requireScope(auth: AuthContext, scope: string): void {
    if (!hasGatewayScope(auth, scope)) {
      throw new GatewayProtocolError(`Missing required scope: ${scope}`, {
        code: 'invalid_request',
        status: 403,
        details: { scope },
      });
    }
  }
}

/** Log-safe classification of a Pod-backed listing failure: never its free-form message. */
function safePodFailureCode(error: unknown): string {
  if (error instanceof Error && isPodAccessFailure(error.message)) {
    return 'pod_access_unavailable';
  }
  const code = (error as { code?: unknown } | undefined)?.code;
  return typeof code === 'string' && /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/u.test(code)
    ? `pod_read_failed:${code}`
    : 'pod_read_failed';
}

function hasGatewayScope(auth: AuthContext, scope: string): boolean {
  if (auth.type === 'solid') {
    const scopes = (auth as Extract<AuthContext, { type: 'solid' }> & { scopes?: string[] }).scopes;
    return !scopes || scopes.includes(scope);
  }
  if (auth.type === 'service') {
    return auth.scopes.includes(scope);
  }
  return false;
}

function isGatewayKeySolidPrincipal(auth: AuthContext): auth is GatewayKeySolidPrincipal {
  const candidate = auth as Partial<GatewayKeySolidPrincipal>;
  return auth.type === 'solid'
    && candidate.viaGatewayApiKey === true
    && typeof candidate.gatewayKeyFingerprint === 'string'
    && candidate.gatewayKeyFingerprint.length > 0;
}

function hashProvenanceValue(value: string): string {
  return `sha256:${createHash('sha256').update(value).digest('hex')}`;
}

function requestedRouteModel(model: string): string {
  const slash = model.indexOf('/');
  return slash > 0 && slash < model.length - 1 ? model.slice(slash + 1) : model;
}

function validateGatewayRequest(request: GatewayRequest, protocol: GatewayProtocol): void {
  if (!request.model) {
    throw new GatewayProtocolError('model is required', {
      code: 'invalid_request',
      status: 400,
      details: { protocol, field: 'model' },
    });
  }
  if (request.messages.length === 0) {
    throw new GatewayProtocolError('messages or input are required', {
      code: 'invalid_request',
      status: 400,
      details: { protocol, field: protocol === 'responses' ? 'input' : 'messages' },
    });
  }
}

function assertRoutedModelCapabilities(request: GatewayRequest, route: ModelRouteResult): void {
  const { provider, model } = route;
  const modelCapability = resolvePublishedModelDescriptor(provider, model)?.capabilities?.toolCalls;
  if ((modelCapability ?? provider.capabilities.toolCalls) !== false) return;

  const usesTools = request.tools.length > 0 || request.messages.some(message =>
    message.role === 'tool' || (Array.isArray(message.protocolExtensions?.tool_calls) && message.protocolExtensions.tool_calls.length > 0),
  );
  if (usesTools) {
    throw new GatewayProtocolError('The selected model does not support tools', {
      code: 'invalid_request', status: 400,
      details: { provider: provider.id, model, capability: 'toolCalls' },
    });
  }
}

function conversationIdFor(request: GatewayRequest): string | undefined {
  const extensions = request.protocolExtensions.responses ?? request.protocolExtensions.chatCompletions ?? request.protocolExtensions.anthropic;
  return request.previousResponseId
    ?? stringExtension(extensions, 'conversation')
    ?? stringExtension(extensions, 'conversation_id')
    ?? stringExtension(extensions, 'thread_id');
}

function explicitCredentialIdFor(request: GatewayRequest): string | undefined {
  const extensions = request.protocolExtensions.responses ?? request.protocolExtensions.chatCompletions ?? request.protocolExtensions.anthropic;
  for (const field of GATEWAY_CREDENTIAL_SELECTION_FIELDS) {
    const value = stringExtension(extensions, field);
    if (value) return value;
  }
  return undefined;
}

function stringExtension(extensions: Record<string, unknown> | undefined, key: string): string | undefined {
  const value = extensions?.[key];
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function healthRecord(webId: string, deployment: string, route: ModelRouteResult): GatewayCredentialHealthRecord {
  return {
    webId,
    deployment,
    provider: route.provider.id,
    credentialId: route.credential.id,
    credentialIri: route.credential.credentialIri,
    expectedVersion: (route.credential as StoredGatewayCredential).version,
  };
}

/** Upstream status carried by a provider failure, if any. */
function providerFailureStatus(error: unknown): number | undefined {
  if (typeof (error as { status?: unknown })?.status === 'number') {
    return (error as { status: number }).status;
  }
  return error instanceof GatewayProtocolError ? error.status : undefined;
}

/** A cancelled request stops the failover loop without touching credential health. */
function abortError(): Error {
  const error = new Error('Request aborted');
  error.name = 'AbortError';
  return error;
}

/** A typed reauthorization requirement that must reach the caller instead of being swallowed. */
function isReauthRequiredError(error: unknown): boolean {
  return error instanceof GatewayProtocolError
    && error.details?.reauthRequired === true;
}

/** A task-layer grant this deployment sealed and the request proved it holds. */
interface VerifiedExecutionGrant extends LocalExecutionGrant {
  sessionId: string;
}

/**
 * Stable, opaque conversation identity for an execution grant.
 *
 * Derived, never stored: the same task at the same grant version always yields the
 * same upstream session, and the raw reference never leaves the server.
 */
function sessionForExecutionGrant(grant: VerifiedExecutionGrant): string {
  return createHash('sha256')
    .update(JSON.stringify(['xpod:execution-session:v1', grant.credentialRef, grant.version, grant.sessionId]))
    .digest('base64url');
}

/** Safe, non-secret renewal failure code for logs. */
function renewalFailureCode(error: unknown): string {
  return error instanceof GatewayProtocolError ? error.code : 'renewal_failed';
}

/** True when the failure is an upstream authentication rejection that a renewal could recover. */
function isCredentialAuthenticationFailure(error: unknown): boolean {
  const status = providerFailureStatus(error);
  if (status === undefined) {
    return false;
  }
  const classification = error instanceof GatewayProtocolError
    ? stringMetadata(error.details, 'classification')
    : undefined;
  return (classification ?? classifyProviderStatus(status)) === 'authentication';
}

function isCredentialFailoverError(error: unknown): boolean {
  if (!(error instanceof GatewayProtocolError)) {
    const normalized = normalizeGatewayError(error);
    return normalized.error.code === 'provider_error' && normalized.error.status === 429;
  }
  if (error.code !== 'provider_error') {
    return false;
  }
  const classification = stringMetadata(error.details, 'classification');
  return classification === 'rate_limited';
}

function isLocalOfferingRoute(
  registry: ProviderRegistry,
  route: Pick<ModelRouteResult, 'provider'>,
  credential: StoredGatewayCredential,
): boolean {
  const product = registry.getProduct(route.provider.id) ?? registry.getProduct(credential.provider);
  const offeringId = stringMetadata(credential.metadata, 'offeringId');
  const offering = offeringId
    ? product?.offerings.find((candidate) => normalizeProviderId(candidate.id) === normalizeProviderId(offeringId))
    : product?.offerings.find((candidate) =>
      candidate.kind === 'local'
      && candidate.runtimeProviderIds.some((runtimeProviderId) =>
        normalizeProviderId(runtimeProviderId) === normalizeProviderId(credential.provider)));
  return offering?.kind === 'local' && offering.authModes.includes('local');
}

function stringMetadata(metadata: Record<string, unknown> | undefined, key: string): string | undefined {
  const value = metadata?.[key];
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function aggregateEvents(
  protocol: GatewayProtocol,
  model: string,
  events: GatewayEvent[],
  now: Date,
): Record<string, unknown> {
  const state = collectEventState(events);
  if (protocol === 'responses') {
    const terminal = mapGatewayTerminalToResponses(state.finishReason ?? 'stop');
    // The public output item contracts require an identity and terminal status
    // on every item and an annotations array on every output text part.
    let outputIndex = 0;
    const reasoningIds = state.reasoningBlocks.map(() => `rs_${outputIndex++}`);
    const messageId = `msg_${outputIndex++}`;
    // Only the item that was still open when the provider hit its output limit
    // is partial; anything completed before it keeps its completed status.
    const truncated = terminal.status === 'incomplete';
    const messageStatus = truncated && state.openNarrative === 'message' ? 'incomplete' : 'completed';
    const lastReasoningStatus = truncated && state.openNarrative === 'reasoning' ? 'incomplete' : 'completed';
    return {
      id: state.id ?? `resp_${now.getTime()}`,
      object: 'response',
      created_at: Math.floor(now.getTime() / 1000),
      status: terminal.status,
      ...(terminal.incompleteReason
        ? { incomplete_details: { reason: terminal.incompleteReason } }
        : {}),
      model,
      output: [
        ...state.reasoningBlocks.map((block, index) => ({
          id: reasoningIds[index],
          type: 'reasoning',
          status: index === reasoningIds.length - 1 ? lastReasoningStatus : 'completed',
          summary: [{ type: 'summary_text', text: block.text }],
          ...(block.signature ? { encrypted_content: block.signature } : {}),
        })),
        {
          id: messageId,
          type: 'message',
          role: 'assistant',
          status: messageStatus,
          content: state.text ? [{ type: 'output_text', text: state.text, annotations: [] }] : [],
        },
        ...state.tools.map((tool) => ({
          id: tool.responseItemId ?? `fc_${tool.id}`,
          type: 'function_call',
          call_id: tool.id,
          name: tool.name,
          ...(tool.namespace ? { namespace: tool.namespace } : {}),
          arguments: tool.arguments,
          status: 'completed',
        })),
      ],
      usage: openAiUsage(state.usage),
    };
  }
  if (protocol === 'anthropic') {
    return {
      id: state.id ?? `msg_${now.getTime()}`,
      type: 'message',
      role: 'assistant',
      model,
      content: [
        // Each native provider thinking block keeps its own text and signature.
        ...state.reasoningBlocks.map((block) => ({
          type: 'thinking',
          thinking: block.text,
          ...(block.signature ? { signature: block.signature } : {}),
        })),
        ...(state.text ? [{ type: 'text', text: state.text }] : []),
        ...state.tools.map((tool) => ({
          type: 'tool_use',
          id: tool.id,
          name: tool.name,
          input: parseJsonOrString(tool.arguments),
        })),
      ],
      stop_reason: state.finishReason ?? 'end_turn',
      usage: anthropicUsage(state.usage),
    };
  }
  const firstSignature = state.reasoningBlocks.find((block) => block.signature)?.signature;
  return {
    id: state.id ?? `chatcmpl_${now.getTime()}`,
    object: 'chat.completion',
    created: Math.floor(now.getTime() / 1000),
    model,
    choices: [{
      index: 0,
      message: {
        role: 'assistant',
        content: state.text || null,
        ...(state.reasoning ? { reasoning_content: state.reasoning } : {}),
        ...(firstSignature ? { reasoning_signature: firstSignature } : {}),
        ...(state.tools.length > 0 ? {
          tool_calls: state.tools.map((tool) => ({
            id: tool.id,
            type: 'function',
            function: {
              name: tool.name,
              arguments: tool.arguments,
            },
          })),
        } : {}),
      },
      finish_reason: mapGatewayFinishReasonToChat(state.finishReason ?? 'stop'),
    }],
    usage: chatUsage(state.usage),
  };
}

interface CollectedToolCall {
  id: string;
  name: string;
  arguments: string;
  namespace?: string;
  responseItemId?: string;
}

function collectEventState(events: GatewayEvent[]): {
  id?: string;
  text: string;
  usage?: GatewayUsage;
  finishReason?: string;
  tools: CollectedToolCall[];
  reasoning: string;
  reasoningBlocks: Array<{ text: string; provider?: string; signature?: string }>;
  openNarrative?: 'message' | 'reasoning';
} {
  const tools = new Map<string, CollectedToolCall>();
  let id: string | undefined;
  let text = '';
  let reasoning = '';
  const reasoningBlocks = new Map<
    string,
    { text: string; provider?: string; signature?: string }
  >();
  const reasoningBlock = (blockIndex: number | undefined) => {
    // A normalized event may carry the provider's native block identity; events
    // without it keep the historical single reasoning block.
    const key = blockIndex === undefined ? 'single' : `block:${blockIndex}`;
    let block = reasoningBlocks.get(key);
    if (!block) {
      block = { text: '' };
      reasoningBlocks.set(key, block);
    }
    return block;
  };
  let usage: GatewayUsage | undefined;
  let finishReason: string | undefined;
  let openNarrative: 'message' | 'reasoning' | undefined;
  for (const event of events) {
    if (event.type === 'response.started') {
      id = event.id;
    } else if (event.type === 'text.delta') {
      text += event.text;
      openNarrative = 'message';
    } else if (event.type === 'reasoning.delta') {
      reasoning += event.text;
      reasoningBlock(event.blockIndex).text += event.text;
      openNarrative = 'reasoning';
    } else if (event.type === 'reasoning.signature') {
      const block = reasoningBlock(event.blockIndex);
      // The first signature for a block is authoritative; a provider must not
      // replace the signature bound to that block.
      if (!block.signature) {
        block.signature = event.signature;
        block.provider = event.provider;
      }
    } else if (event.type === 'tool.started') {
      // Starting a tool closes whichever narrative preceded it.
      openNarrative = undefined;
      tools.set(event.callId, {
        id: event.callId,
        name: event.name,
        arguments: '',
        namespace: event.namespace,
        responseItemId: event.responseItemId,
      });
    } else if (event.type === 'tool.arguments.delta') {
      const tool = tools.get(event.callId);
      if (tool) {
        tool.arguments += event.delta;
      }
    } else if (event.type === 'usage') {
      usage = event.usage;
    } else if (event.type === 'response.completed') {
      finishReason = event.finishReason;
    }
  }
  return {
    id,
    text,
    usage,
    finishReason,
    tools: Array.from(tools.values()),
    reasoning,
    reasoningBlocks: Array.from(reasoningBlocks.values()).filter((block) => block.text.length > 0),
    openNarrative,
  };
}

function chatUsage(usage: GatewayUsage | undefined): Record<string, number> {
  return {
    prompt_tokens: usage?.inputTokens ?? 0,
    completion_tokens: usage?.outputTokens ?? 0,
    total_tokens: usage?.totalTokens ?? ((usage?.inputTokens ?? 0) + (usage?.outputTokens ?? 0)),
  };
}

function openAiUsage(usage: GatewayUsage | undefined): Record<string, number> {
  return {
    input_tokens: usage?.inputTokens ?? 0,
    output_tokens: usage?.outputTokens ?? 0,
    total_tokens: usage?.totalTokens ?? ((usage?.inputTokens ?? 0) + (usage?.outputTokens ?? 0)),
  };
}

function anthropicUsage(usage: GatewayUsage | undefined): Record<string, number> {
  return {
    input_tokens: usage?.inputTokens ?? 0,
    output_tokens: usage?.outputTokens ?? 0,
    ...(usage?.cacheReadTokens !== undefined
      ? { cache_read_input_tokens: usage.cacheReadTokens }
      : {}),
    ...(usage?.cacheWriteTokens !== undefined
      ? { cache_creation_input_tokens: usage.cacheWriteTokens }
      : {}),
  };
}

function normalizeTokenCount(value: number | undefined): number {
  return Number.isFinite(value) && value !== undefined && value > 0 ? Math.floor(value) : 0;
}

function toTier1Target(candidate: TierCandidate): Tier1ExecutionTarget | undefined {
  if (!candidate.nodeId || !candidate.modelId || !candidate.advertisement) {
    return undefined;
  }
  return {
    nodeId: candidate.nodeId,
    modelId: candidate.modelId,
    ...(candidate.route ? { route: candidate.route } : {}),
    advertisement: candidate.advertisement,
    ...(candidate.isolationMode ? { isolationMode: candidate.isolationMode } : {}),
    ...(candidate.licenseClass ? { licenseClass: candidate.licenseClass } : {}),
  };
}

function parseJsonOrString(value: string): unknown {
  try {
    return JSON.parse(value || '{}');
  } catch {
    return value;
  }
}
