import { canChangeCredentialOffering, credentialMigrationEndpoint, isCredentialMigrationEndpoint } from '@undefineds.co/ai-connections-runtime/provider-catalog';
import type { AiConnectionsProvider } from '@undefineds.co/ai-connections-runtime/client';
import { listPodConnectionModelSelections } from '../../../shared/pod-connection-model-selections';
import type { GatewayCredentialHealthRecord } from '../AiGatewayService';
import {
  createHash,
  createHmac,
  randomBytes as nodeRandomBytes,
  randomUUID as nodeRandomUUID,
  timingSafeEqual,
} from 'node:crypto';
import { alias, drizzle, eq, resolvePodBaseUrl } from '@undefineds.co/drizzle-solid';
import {
  AI_MODEL_CLASS,
  aiModelSchema,
  aiModelResource,
  aiProviderResource,
  aiRuntimeRepository,
  credentialResource,
} from '@undefineds.co/models';
import type { EncryptedCredentialSecret } from '../credentials/KeyWrapper';
import type { CredentialVault, GatewayPrincipal, ProviderSecret } from '../credentials/CredentialVault';
import type { ExecutionHostCredentialPool } from '../credentials/ExecutionHostConnection';
import { createStoredOAuthRefreshClaim } from '../credentials/StoredOAuthRefresh';
import { PiCredentialLockRegistry } from '../credentials/PiConnectionCredentialStore';
import { GatewayProtocolError } from '../errors';
import type { GatewayDeployment } from '../auth/InvocationTokenCodec';
import {
  DEFAULT_PROVIDER_DESCRIPTORS,
  DEFAULT_PROVIDER_PRODUCT_DESCRIPTORS,
  type ProviderOfferingEndpointDescriptor,
  type ProviderCapabilities,
  type ProviderRegistry,
} from '../providers/ProviderRegistry';
import {
  subscriptionAdmissionFor,
  subscriptionAuthorizationBinding,
  subscriptionSessionImportAdmitted,
  type OfferingAuthorizationMethod,
} from '../providers/OfferingAuthorization';
import type { AuthContext } from '../../auth/AuthContext';
import { resourceLiteral, updateConditionalResource } from '../../runs/ConditionalResourceDocument';
import {
  podAccessError,
  taskCredentialFromInvocationAuth,
  type PodAccessFetchProvider,
} from '../pod/OwnerPodAccess';
import { normalizeVerifiedPodRoot, resolveOwnerPodBaseUrl, type PodBaseUrlResolver } from '../pod/PodBaseUrlResolver';
import { isCollectionQueryUnsupported } from '../pod/collection-query';
import { OAuthConnectCredentialStore } from './OAuthConnectAdapter';
import type { AuthorizationCodeCallbackReceiver } from './LoopbackAuthorizationCallbackReceiver';
import type { ProviderHttpTransport } from '../../service/provider-http-transport';
import type {
  AuthorizationCodeOAuthIntegration,
  DeviceCodeOAuthIntegration,
  DeviceCodeProtocolDescriptor,
  OAuthConnectMode,
  OAuthIntegration,
} from './DeviceCodeProtocol';
import type {
  LocalSessionImportAdapter,
  LocalSessionImportResult,
} from './FileSessionImportAdapter';
import { normalizeProviderProxyUrl, redactProviderProxyUrl } from '../../service/provider-http-transport';
import { Parser as N3Parser, type Quad as N3Quad } from 'n3';
export { OAuthConnectCredentialStore } from './OAuthConnectAdapter';
export {
  OAuthIntegrationRegistry,
  requireTrustedOAuthIntegration,
  type AuthorizationCodeOAuthIntegration,
  type DeviceCodeOAuthIntegration,
  type DeviceCodeProtocolDescriptor,
  type OAuthConnectMode,
  type OAuthIntegration,
} from './OAuthIntegrationRegistry';
export {
  FileSessionImportAdapter,
  type LocalSessionImportAdapter,
  type LocalSessionImportInput,
  type LocalSessionImportResult,
} from './FileSessionImportAdapter';
export type { SessionImportProfile } from './SessionImportProfiles';
export {
  LoopbackAuthorizationCallbackReceiver,
  type AuthorizationCodeCallbackReceiver,
} from './LoopbackAuthorizationCallbackReceiver';

const CREDENTIAL_COLLECTION_QUERY_UNSUPPORTED = 'credential_collection_query_unsupported';
const credentialUpdateLocks = new Map<string, Promise<void>>();
/**
 * Serializes on-demand session renewals per (webId, credential) so concurrent in-flight requests
 * coalesce into a single provider refresh. Separate from `credentialUpdateLocks` because the
 * renewal body persists through the CAS update path, which takes that lock itself.
 */
const credentialRenewalLocks = new PiCredentialLockRegistry();

export type ConnectMode = 'browserAssistedApiKey' | OAuthConnectMode | 'connectUnsupported';
export type ConnectAttemptStatus =
  | 'pending'
  | 'authorization_pending'
  | 'slow_down'
  | 'completed'
  | 'expired'
  | 'denied'
  | 'cancelled'
  | 'unsupported';

export interface ConnectBeginInput {
  webId: string;
  deployment: GatewayDeployment;
  provider: string;
  offeringId?: string;
  authorizationMethodId?: string;
  requestedMode: ConnectMode;
  expectedCredentialVersion?: number;
  /** A host-local registration selected explicitly for browser reauthorization. */
  reauthorizeCredentialId?: string;
  auth?: AuthContext;
}

export interface ConnectBeginResult {
  mode: ConnectMode;
  status: ConnectAttemptStatus;
  provider: string;
  offeringId?: string;
  deployment: GatewayDeployment;
  attemptId?: string;
  state?: string;
  signature?: string;
  expiresAt?: string;
  authorizationUrl?: string;
  pkceChallenge?: string;
  deviceCode?: string;
  userCode?: string;
  verificationUri?: string;
  verificationUriComplete?: string;
  intervalSeconds?: number;
  apiKeyManagementSupported?: boolean;
  credentialId?: string;
  oauthCredential?: OneTimeOAuthCredential;
  message?: string;
}

export interface OneTimeOAuthCredential {
  accessToken: string;
  refreshToken: string;
  expiresAt?: string;
  scope?: string;
  idToken?: string;
  accountSubject?: string;
  accountLabel?: string;
  accountId?: string;
  offeringId?: string;
  authorizationMethodId?: string;
  expectedVersion?: number;
}

export interface CompleteApiKeyInput {
  webId: string;
  deployment: GatewayDeployment;
  provider: string;
  offeringId?: string;
  attemptId: string;
  state: string;
  signature: string;
  apiKey: string;
  accountLabel?: string;
  baseUrl?: string;
  auth?: AuthContext;
}

export interface PollDeviceInput {
  webId: string;
  deployment: GatewayDeployment;
  provider: string;
  offeringId?: string;
  mode?: OAuthConnectMode;
  attemptId: string;
  state: string;
  signature: string;
  auth?: AuthContext;
}

export interface RefreshInput {
  webId: string;
  deployment: GatewayDeployment;
  provider: string;
  offeringId?: string;
  mode?: OAuthConnectMode;
  credentialId?: string;
  auth?: AuthContext;
}

type ManagedRefreshInput = RefreshInput & { refreshClaimId?: string };

export interface CallerOwnedOAuthRefreshInput extends RefreshInput {
  signal?: AbortSignal;
  credentialId: string;
  refreshToken: string;
  expectedVersion: number;
  authorizationMethodId?: string;
}

export interface DisconnectInput {
  webId: string;
  deployment: GatewayDeployment;
  provider: string;
  offeringId?: string;
  credentialId?: string;
  auth?: AuthContext;
}

export interface ConnectCredentialRecord {
  id: string;
  credentialIri: string;
  webId: string;
  provider: string;
  deployment: GatewayDeployment;
  authMode: 'apiKey' | 'deviceCodeOAuth' | 'local';
  encryptedSecret: EncryptedCredentialSecret;
  status: 'active' | 'revoked';
  accountLabel?: string;
  expiresAt?: Date;
  scopes?: string[];
  expectedVersion?: number;
  version?: number;
  reauthRequired?: boolean;
  offeringId?: string;
  proxyUrl?: string;
  priority?: number;
  enabled?: boolean;
  health?: 'healthy' | 'reauthRequired' | 'disabled' | 'error' | 'invalid' | 'unknown';
  failCount?: number;
  rateLimitResetAt?: Date;
  lastFailureCode?: string;
  lastFailureAt?: Date;
  lastUsedAt?: Date;
  selectedModels?: AiGatewayModelSummary[];
  scopedModelSelection?: true;
  metadata?: Record<string, unknown>;
}

export type CreateConnectCredentialRecord = Omit<ConnectCredentialRecord, 'id'> & { id?: string };

export interface ProviderCredentialQuery {
  webId: string;
  provider: string;
  deployment: GatewayDeployment;
  auth?: AuthContext;
}

export type OAuthRefreshClaimTarget = ProviderCredentialQuery & {
  credentialId: string;
  credentialIri: string;
  expectedVersion: number;
  claimId: string;
  tokenFingerprint: string;
  expectedCiphertext: string;
};

type OAuthRefreshClaimRelease = Omit<OAuthRefreshClaimTarget, 'tokenFingerprint' | 'expectedCiphertext'>;
type OAuthRefreshMutation =
  | { kind: 'begin'; id: string; tokenFingerprint: string; expectedCiphertext: string }
  | { kind: 'finish' | 'release'; id: string };

const OAUTH_REFRESH_CLAIM = 'xpodOAuthRefreshClaim';

export interface PodCredentialRepository {
  /** Reserve the stored token before initiating a provider refresh. */
  claimOAuthRefresh?(input: OAuthRefreshClaimTarget): Promise<boolean>;
  /** Release a confirmed no-op or a reservation cancelled before provider execution. */
  releaseOAuthRefresh?(input: OAuthRefreshClaimRelease): Promise<boolean>;
  listProviderCredentials(input: ProviderCredentialQuery): Promise<ConnectCredentialRecord[]>;
  getCredentialById(input: ProviderCredentialQuery & {
    credentialId: string;
    keyVersion?: number;
  }): Promise<ConnectCredentialRecord | undefined>;
  createCredential(
    record: CreateConnectCredentialRecord,
    context?: { auth?: AuthContext },
  ): Promise<ConnectCredentialRecord>;
  updateCredential(input: ProviderCredentialQuery & {
    credentialId: string;
    keyVersion?: number;
    expectedVersion?: number;
    refreshClaimId?: string;
    patch: Partial<ConnectCredentialRecord>;
  }): Promise<ConnectCredentialRecord | undefined>;
  revokeCredential(input: ProviderCredentialQuery & {
    credentialId: string;
    keyVersion?: number;
    expectedVersion?: number;
  }): Promise<ConnectCredentialRecord | undefined>;
  getCredential?(input: {
    webId: string;
    provider: string;
    deployment: GatewayDeployment;
    auth?: AuthContext;
  }): Promise<ConnectCredentialRecord | undefined>;
  getActiveCredential(input: {
    webId: string;
    provider: string;
    deployment: GatewayDeployment;
    auth?: AuthContext;
  }): Promise<ConnectCredentialRecord | undefined>;
  upsertConnectedCredential(
    record: ConnectCredentialRecord,
    context?: { auth?: AuthContext },
  ): Promise<ConnectCredentialRecord>;
  rewrapCredential?(input: {
    webId: string;
    deployment: GatewayDeployment;
    credentialId: string;
    keyVersion?: number;
    expectedVersion?: number;
    encryptedSecret: EncryptedCredentialSecret;
    auth?: AuthContext;
  }): Promise<boolean>;
  markReauthRequired(input: {
    webId: string;
    provider: string;
    deployment: GatewayDeployment;
    reason: string;
    /**
     * Selects the exact credential row. Callers that know which credential failed must pass it so
     * an invalid_grant on one credential can never mark a sibling credential of the same provider.
     */
    credentialId?: string;
    expectedVersion?: number;
    auth?: AuthContext;
  }): Promise<ConnectCredentialRecord | undefined>;
  disconnect(input: DisconnectInput): Promise<ConnectCredentialRecord | undefined>;
}

type ConnectedCredentialDb = {
  listConnectionModelSelections?(): Promise<ReadonlyMap<string, readonly string[]>>;
  init?: (...resources: unknown[]) => Promise<void>;
  resolveResourceIri?(resource: typeof credentialResource, target: string): string;
  insert(resource: typeof credentialResource): {
    values(value: unknown): { execute(): Promise<unknown[]>; toSPARQL?(): { query: string } };
  };
  select(): {
    from(resource: typeof credentialResource | typeof aiProviderResource | typeof aiModelResource): {
      execute?(): Promise<Record<string, unknown>[]>;
      where(condition: unknown): { execute(): Promise<Record<string, unknown>[]> };
    };
  };
  findById<TRow>(
    resource: typeof credentialResource | typeof aiProviderResource | typeof aiModelResource,
    id: string,
  ): Promise<TRow | null>;
  findByIri?<TRow>(
    resource: typeof credentialResource | typeof aiProviderResource | typeof aiModelResource,
    iri: string,
  ): Promise<TRow | null>;
  updateById<TRow>(resource: typeof credentialResource, id: string, patch: unknown): Promise<TRow | null>;
  update(resource: typeof credentialResource): {
    set(patch: unknown): {
      where(condition: unknown): {
        returning(): { execute(): Promise<Record<string, unknown>[]> };
      };
    };
  };
};

export interface PodConnectedCredentialRepositoryOptions {
  podAccess?: PodAccessFetchProvider;
  podBaseUrlResolver?: PodBaseUrlResolver;
  providerIds?: string[];
  dbFactory?: (input: {
    owner: string;
    auth?: AuthContext;
    fetch: typeof fetch;
    podUrl: string;
    credential?: typeof credentialResource;
    aiProvider?: typeof aiProviderResource;
    aiModel?: typeof aiModelResource;
  }) => Promise<ConnectedCredentialDb>;
}

export class PodConnectedCredentialRepository implements PodCredentialRepository {
  public readonly claimOAuthRefresh?: PodCredentialRepository['claimOAuthRefresh'];
  public readonly releaseOAuthRefresh?: PodCredentialRepository['releaseOAuthRefresh'];
  private readonly dbFactory: NonNullable<PodConnectedCredentialRepositoryOptions['dbFactory']>;
  private readonly usesDefaultPodAdapter: boolean;
  private readonly podAccess?: PodAccessFetchProvider;
  private readonly podBaseUrlResolver?: PodBaseUrlResolver;
  private readonly providerIds: string[];
  private readonly credentialTemplate: typeof credentialResource;
  private readonly aiProviderTemplate: typeof aiProviderResource;

  public constructor(options: PodConnectedCredentialRepositoryOptions = {}) {
    this.podAccess = options.podAccess;
    this.podBaseUrlResolver = options.podBaseUrlResolver;
    this.providerIds = options.providerIds
      ?? DEFAULT_PROVIDER_DESCRIPTORS.map((provider) => provider.id);
    this.dbFactory = options.dbFactory ?? createDefaultConnectedCredentialDb;
    this.usesDefaultPodAdapter = options.dbFactory === undefined;
    if (this.usesDefaultPodAdapter) {
      this.claimOAuthRefresh = input => this.writeOAuthRefreshClaim(input, {
        kind: 'begin', id: input.claimId, tokenFingerprint: input.tokenFingerprint,
        expectedCiphertext: input.expectedCiphertext,
      });
      this.releaseOAuthRefresh = input => this.writeOAuthRefreshClaim(input, { kind: 'release', id: input.claimId });
    }
    this.credentialTemplate = alias(credentialResource, 'credentialTemplate');
    this.aiProviderTemplate = alias(aiProviderResource, 'aiProviderTemplate');
  }

  public async recordSuccess(input: GatewayCredentialHealthRecord): Promise<void> {
    await this.recordHealth(input, true);
  }

  public async recordFailure(input: GatewayCredentialHealthRecord): Promise<void> {
    await this.recordHealth(input, false);
  }

  private async recordHealth(input: GatewayCredentialHealthRecord, success: boolean): Promise<void> {
    const pod = await this.dbForOwner(input.webId, input.auth);
    const { db, credential } = pod;
    const key = JSON.stringify([input.webId, input.credentialId]);
    const previous = credentialUpdateLocks.get(key) ?? Promise.resolve();
    let release!: () => void;
    const pending = new Promise<void>((resolve) => { release = resolve; });
    credentialUpdateLocks.set(key, pending);
    await previous;
    try {
      const row = await db.findById<Record<string, unknown>>(credential, input.credentialId);
      if (!row) return;
      const current = recordFromCredentialRow(row);
      // A late request for an old secret must not invalidate its replacement.
      if (current.webId !== input.webId || current.credentialIri !== input.credentialIri
        || current.status !== 'active'
        || (input.expectedVersion !== undefined && input.expectedVersion !== current.version)) return;
      const occurredAt = input.occurredAt ?? new Date();
      if (Math.max(current.lastFailureAt?.getTime() ?? 0, current.lastUsedAt?.getTime() ?? 0) > occurredAt.getTime()) return;
      const classifications = ['authentication', 'login_expired', 'quota_exhausted', 'authorization', 'rate_limited', 'upstream_unavailable', 'provider_error'];
      const suppliedCode = input.failureCode ?? 'provider_error';
      const failureCode = suppliedCode === 'authentication' && current.authMode === 'deviceCodeOAuth'
        ? 'login_expired' : classifications.includes(suppliedCode) ? suppliedCode : 'provider_error';
      const authenticationFailed = failureCode === 'authentication' || failureCode === 'login_expired';
      const health = success ? 'healthy' : authenticationFailed
        ? current.authMode === 'deviceCodeOAuth' ? 'reauthRequired' : 'invalid'
        : current.health ?? 'healthy';
      const patch = {
        failCount: success ? 0 : (current.failCount ?? 0) + 1,
        lastFailureCode: success ? null : failureCode,
        lastFailureAt: success ? null : occurredAt,
        rateLimitResetAt: !success && failureCode === 'rate_limited' ? input.rateLimitResetAt ?? null : null,
        ...(success ? { lastUsedAt: occurredAt, reauthRequired: false } :
          failureCode === 'login_expired' ? { reauthRequired: true } : {}),
        metadata: { ...current.metadata, health },
      };
      if (this.usesDefaultPodAdapter) {
        await updateByCredentialIdAndVersion({
          owner: input.webId,
          db,
          credential,
          verifiedPod: pod,
          credentialId: input.credentialId,
          credentialIri: current.credentialIri,
          expectedVersion: String(current.version ?? 0),
          healthObservedAt: occurredAt,
          patch,
        });
      } else {
        await db.updateById(credential, input.credentialId, patch);
      }
    } finally {
      release();
      if (credentialUpdateLocks.get(key) === pending) credentialUpdateLocks.delete(key);
    }
  }

  public async getCredential(input: {
    webId: string;
    provider: string;
    deployment: GatewayDeployment;
    auth?: AuthContext;
  }): Promise<ConnectCredentialRecord | undefined> {
    const rows = await this.listProviderCredentials(input);
    const requestedId = aiRuntimeRepository.credentialId(input);
    const byId = rows.find((row) => row.id === requestedId);
    if (byId) {
      return byId;
    }
    return rows[0];
  }

  public async getActiveCredential(input: {
    webId: string;
    provider: string;
    deployment: GatewayDeployment;
    auth?: AuthContext;
  }): Promise<ConnectCredentialRecord | undefined> {
    const rows = await this.listProviderCredentials(input);
    return rows
      .filter((row) => row.status === 'active')
      .filter((row) => !row.reauthRequired)
      .at(0);
  }

  public async listCredentials(input: {
    webId: string;
    deployment: GatewayDeployment;
    auth?: AuthContext;
    taskPodUrl?: string;
  }): Promise<Array<{
    id: string;
    credentialIri: string;
    provider: string;
    authMode: 'apiKey' | 'deviceCodeOAuth' | 'local';
    enabled: boolean;
    accountLabel?: string;
    priority?: number;
    models?: string[];
    /** Display names the Pod recorded for `models`, keyed by model id. */
    modelNames?: Record<string, string>;
    embeddingModels?: string[];
    customModels?: CustomProviderModel[];
    defaultModel?: string;
    health?: 'healthy' | 'reauthRequired' | 'disabled' | 'error' | 'invalid' | 'unknown';
    quota?: { status: 'available' | 'unsupported' | 'exhausted' | 'error' };
    cooldownUntil?: Date;
    encryptedSecret: EncryptedCredentialSecret;
    version?: number;
    expiresAt?: Date;
    runtimeCredential?: Record<string, unknown>;
    metadata?: Record<string, unknown>;
  }>> {
    const { db, credential, aiProvider, aiModel, fetch: podFetch, podUrl } =
      await this.dbForOwner(input.webId, input.auth, input.taskPodUrl);
    const rows = parseCredentialRows(await this.selectCredentialRows(db, credential));
    const enabledProviderIds = new Set(this.providerIds.map(normalizeProvider));
    const filtered = rows
      .filter((record) => record.status === 'active')
      .filter((record) => normalizeProvider(record.provider) !== '')
      .filter((record) => providerAllowedByConfiguredIds(record.provider, enabledProviderIds));
    const hydrated = await this.withSelectedModels(db, aiProvider, aiModel, filtered, input.webId, podUrl, podFetch);
    return hydrated
      .sort(compareCredentialRecords)
      .map((record) => {
        const selectedModelIds = record.selectedModels?.map((model) => model.id);
        const customModels = customModelsFromMetadata(record.metadata);
        const configuredDefault = defaultModelFromMetadata(record.metadata);
        const offeringId = record.offeringId ?? (metadataFromRowValue(record.metadata)?.offeringId ?? undefined);
        return {
          id: record.id,
          credentialIri: record.credentialIri,
          provider: runtimeProviderId(record.provider),
          authMode: record.authMode,
          enabled: record.enabled === false ? false : !record.reauthRequired,
          accountLabel: record.accountLabel,
          models: selectedModelIds ?? modelsFromMetadata(record.metadata),
          // The Pod also stores the name discovery gave each picked model. The
          // published model list renders the same name-over-id line as the
          // settings pages, so carry the names instead of dropping them here.
          modelNames: modelNamesFromSelectedModels(record.selectedModels),
          embeddingModels: record.selectedModels?.filter((model) => model.embedding).map((model) => model.id),
          customModels: record.scopedModelSelection
            ? customModels.filter(model => selectedModelIds?.includes(model.id)) : customModels,
          defaultModel: !record.scopedModelSelection || (configuredDefault && selectedModelIds?.includes(configuredDefault))
            ? configuredDefault : undefined,
          priority: record.priority ?? 100,
          health: record.health ?? (record.reauthRequired ? 'reauthRequired' : 'healthy'),
          quota: { status: record.lastFailureCode === 'quota_exhausted' ? 'exhausted' : 'available' },
          cooldownUntil: record.rateLimitResetAt,
          encryptedSecret: record.encryptedSecret,
          version: record.version,
          expiresAt: record.expiresAt,
          runtimeCredential: runtimeCredentialFromMetadata({ ...record.metadata, offeringId }),
          metadata: {
            ...record.metadata,
            models: selectedModelIds ?? modelsFromMetadata(record.metadata),
            offeringId,
            priority: record.priority ?? 100,
            enabled: record.enabled ?? !record.reauthRequired,
            health: record.health ?? (record.reauthRequired ? 'reauthRequired' : 'healthy'),
          },
        };
      });
  }

  /** A host-owned credential does not require a Pod credential row to read the owner's model choices. */
  public async listSelectedOfferingModels(input: {
    webId: string;
    provider: string;
    offeringId: string;
    /** Only a verified execution-host connection can supply this reference. */
    connectionRef?: string;
    auth?: AuthContext;
  }): Promise<AiGatewayModelSummary[]> {
    const { db, aiProvider, aiModel, podUrl, fetch: podFetch } = await this.dbForOwner(input.webId, input.auth);
    const scoped = input.connectionRef === undefined
      ? undefined : (await db.listConnectionModelSelections?.())?.get(input.connectionRef);
    const selected = scoped === undefined
      ? (await this.readSelectedModelsByProduct(db, aiProvider, aiModel, [input.provider], podUrl, podFetch))
        .byProduct.get(productProviderId(input.provider)) ?? []
      : await readScopedModels({
        db, aiModel, models: scoped, provider: input.provider, podBaseUrl: podUrl,
        modelRows: scoped.length ? (await selectResourceRowsBestEffort(db, aiModel)).rows : [],
      });
    return selected.filter((model) => !model.offeringId || model.offeringId === input.offeringId);
  }

  public async listProviderCredentials(input: ProviderCredentialQuery): Promise<ConnectCredentialRecord[]> {
    return this.findCredentialRows({
      ...input,
      includeRevoked: true,
    });
  }

  public async getCredentialById(input: ProviderCredentialQuery & {
    credentialId: string;
    keyVersion?: number;
  }): Promise<ConnectCredentialRecord | undefined> {
    const rows = await this.findCredentialRows({
      ...input,
      includeRevoked: true,
    });
    const requestedVersion = input.keyVersion;
    return rows
      .filter((row) => row.id === input.credentialId)
      .find((row) => requestedVersion === undefined || row.version === requestedVersion);
  }

  public async createCredential(
    record: CreateConnectCredentialRecord,
    context?: { auth?: AuthContext },
  ): Promise<ConnectCredentialRecord> {
    const inferredCredentialKey = credentialKeyFromCanonicalIri(record.webId, record.credentialIri);
    if (!record.id && !inferredCredentialKey) {
      throw new Error('credential_iri_not_canonical');
    }
    const credentialId = credentialResource.buildId({
      id: record.id || inferredCredentialKey!,
    });
    const expectedCredentialIri = credentialResource.buildIri(record.webId, { id: credentialId });
    if (new URL(expectedCredentialIri).href !== new URL(record.credentialIri).href) {
      throw new Error('credential_id_iri_mismatch');
    }
    const { db, credential } = await this.dbForOwner(record.webId, context?.auth);
    const withDefaults = {
      ...record,
      id: credentialId,
      version: Math.max(record.version ?? 0, 1),
    };
    const row = credentialRowFromRecord(withDefaults);
    await db.insert(credential).values(row).execute();
    return recordFromCredentialRow(row);
  }

  public async updateCredential(input: ProviderCredentialQuery & {
    credentialId: string;
    keyVersion?: number;
    expectedVersion?: number;
    refreshClaimId?: string;
    patch: Partial<ConnectCredentialRecord>;
  }): Promise<ConnectCredentialRecord | undefined> {
    const target = await this.getCredentialById(input);
    if (!target) {
      return undefined;
    }
    const context = await this.dbForOwner(input.webId, input.auth);
    const currentVersion = target.version ?? 0;
    const expectedVersion = input.expectedVersion ?? input.keyVersion;
    if (expectedVersion !== undefined && expectedVersion !== currentVersion) {
      throw new Error('credential_version_conflict');
    }
    const merged: ConnectCredentialRecord = {
      ...target,
      ...input.patch,
      id: input.credentialId,
      webId: input.webId,
      provider: target.provider,
      deployment: input.deployment,
      version: currentVersion + 1,
    };
    if (input.patch.health === 'healthy') {
      merged.lastFailureCode = undefined;
      merged.lastFailureAt = undefined;
      merged.rateLimitResetAt = undefined;
      merged.failCount = 0;
    }
    if (merged.status === 'revoked' && input.patch.enabled === undefined) {
      merged.enabled = false;
    }
    if (merged.status === 'revoked' && input.patch.health === undefined) {
      merged.health = 'disabled';
    } else if (merged.reauthRequired === true && input.patch.health === undefined) {
      merged.health = 'reauthRequired';
    }
    const row = credentialRowFromRecord({
      ...merged,
      health: merged.health ?? (merged.reauthRequired ? 'reauthRequired' : 'healthy'),
      enabled: merged.enabled ?? merged.status === 'active',
      priority: merged.priority ?? 100,
    });
    const expectedVersionString = String(expectedVersion ?? currentVersion);
    const updated = await updateByCredentialIdAndVersion({
      owner: input.webId,
      db: context.db,
      credential: context.credential,
      verifiedPod: this.usesDefaultPodAdapter ? context : undefined,
      credentialId: input.credentialId,
      credentialIri: target.credentialIri,
      expectedVersion: expectedVersionString,
      refreshClaim: input.refreshClaimId ? { kind: 'finish', id: input.refreshClaimId } : undefined,
      patch: row,
    });
    return updated ? recordFromCredentialRow(updated) : undefined;
  }

  public async revokeCredential(input: ProviderCredentialQuery & {
    credentialId: string;
    keyVersion?: number;
    expectedVersion?: number;
  }): Promise<ConnectCredentialRecord | undefined> {
    return this.updateCredential({
      webId: input.webId,
      provider: input.provider,
      deployment: input.deployment,
      credentialId: input.credentialId,
      keyVersion: input.keyVersion,
      expectedVersion: input.expectedVersion,
      patch: { status: 'revoked', enabled: false, health: 'disabled' },
      auth: input.auth,
    });
  }

  private async findCredentialRows(input: {
    webId: string;
    provider: string;
    deployment: GatewayDeployment;
    auth?: AuthContext;
    includeRevoked?: boolean;
  }): Promise<ConnectCredentialRecord[]> {
    const { db, credential, aiProvider, aiModel, fetch: podFetch } = await this.dbForOwner(input.webId, input.auth);
    const rows = await this.selectCredentialRows(db, credential);
    const providerIds = queryProviderIds(input.provider);
    const filtered = rows
      .flatMap(parseCredentialRow)
      .filter((record) => record.webId === input.webId)
      .filter((record) => providerMatchesQuery(record.provider, input.provider, providerIds))
      .filter((record) => input.includeRevoked || record.status === 'active');
    const podBaseUrl = await resolveOwnerPodBaseUrl(input.webId, this.podBaseUrlResolver, input.auth);
    return (await this.withSelectedModels(db, aiProvider, aiModel, filtered, input.webId, podBaseUrl, podFetch))
      .sort(compareCredentialRecords);
  }

  private async dbForOwnerRows(owner: string, auth?: AuthContext): Promise<ConnectCredentialRecord[]> {
    const { db, credential } = await this.dbForOwner(owner, auth);
    const rows = await this.selectCredentialRows(db, credential);
    return parseCredentialRows(rows);
  }

  private async selectCredentialRows(
    db: ConnectedCredentialDb,
    credential: typeof credentialResource,
  ): Promise<Record<string, unknown>[]> {
    try {
      return await db
        .select()
        .from(credential)
        .where(eq(credential.service, 'ai'))
        .execute();
    } catch (error) {
      if (isCollectionQueryUnsupported(error)) {
        throw new Error(CREDENTIAL_COLLECTION_QUERY_UNSUPPORTED);
      }
      throw error;
    }
  }

  public async upsertConnectedCredential(
    record: ConnectCredentialRecord,
    context?: { auth?: AuthContext },
  ): Promise<ConnectCredentialRecord> {
    const pod = await this.dbForOwner(record.webId, context?.auth);
    const { db, credential } = pod;
    const existing = await db.findById<Record<string, unknown>>(credential, record.id);
    const existingVersion = existing ? versionFromRow(existing) : 0;
    if (record.expectedVersion !== undefined && record.expectedVersion !== existingVersion) {
      throw new Error('credential_version_conflict');
    }
    const nextVersion = existingVersion + 1;
    const row = credentialRowFromRecord({
      ...record,
      version: nextVersion,
    });
    if (existing) {
      const updated = await updateByCredentialIdAndVersion({
        owner: record.webId,
        db,
        credential,
        verifiedPod: this.usesDefaultPodAdapter ? pod : undefined,
        credentialId: record.id,
        credentialIri: recordFromCredentialRow(existing).credentialIri,
        expectedVersion: String(existingVersion),
        patch: row,
      });
      if (!updated) throw new Error('credential_version_conflict');
      return recordFromCredentialRow(updated);
    }
    await db.insert(credential).values(row).execute();
    return recordFromCredentialRow(row);
  }

  public async rewrapCredential(input: {
    webId: string;
    deployment: GatewayDeployment;
    credentialId: string;
    expectedVersion?: number;
    encryptedSecret: EncryptedCredentialSecret;
    auth?: AuthContext;
  }): Promise<boolean> {
    const pod = await this.dbForOwner(input.webId, input.auth);
    const { db, credential } = pod;
    const existing = await db.findById<Record<string, unknown>>(credential, input.credentialId);
    if (!existing) {
      return false;
    }
    const current = recordFromCredentialRow(existing);
    if (current.webId !== input.webId) {
      return false;
    }
    const currentVersion = versionFromRow(existing);
    if (input.expectedVersion === undefined || currentVersion !== input.expectedVersion) {
      return false;
    }
    const updated = await updateByCredentialIdAndVersion({
      owner: input.webId,
      db,
      credential,
      verifiedPod: this.usesDefaultPodAdapter ? pod : undefined,
      credentialId: input.credentialId,
      credentialIri: current.credentialIri,
      expectedVersion: String(input.expectedVersion),
      patch: {
        encryptedSecret: JSON.stringify(input.encryptedSecret),
        wrappedDataKey: input.encryptedSecret.wrappedDek,
        encryptionAlgorithm: input.encryptedSecret.algorithm,
        keyVersion: String(currentVersion + 1),
      },
    });
    return updated !== null;
  }

  public async markReauthRequired(input: {
    webId: string;
    provider: string;
    deployment: GatewayDeployment;
    reason: string;
    credentialId?: string;
    expectedVersion?: number;
    auth?: AuthContext;
  }): Promise<ConnectCredentialRecord | undefined> {
    // An explicit credentialId pins the exact row; without it the previous single-active-credential
    // behaviour is preserved for callers that only know the provider.
    const current = input.credentialId
      ? await this.getCredentialById({ ...input, credentialId: input.credentialId })
      : await this.getActiveCredential(input);
    if (!current || current.status === 'revoked') {
      return undefined;
    }
    if (input.expectedVersion !== undefined && input.expectedVersion !== current.version) {
      throw new Error('credential_version_conflict');
    }
    return this.updateCredential({
      webId: input.webId,
      provider: input.provider,
      deployment: input.deployment,
      credentialId: current.id,
      expectedVersion: input.expectedVersion,
      patch: {
        reauthRequired: true,
        status: 'active',
      },
      auth: input.auth,
    });
  }

  private async writeOAuthRefreshClaim(input: OAuthRefreshClaimRelease, refreshClaim: OAuthRefreshMutation): Promise<boolean> {
    if (refreshClaim.kind === 'begin' && !/^[a-f0-9]{64}$/u.test(refreshClaim.tokenFingerprint)) {
      throw new Error('Invalid managed OAuth refresh fingerprint');
    }
    const pod = await this.dbForOwner(input.webId, input.auth);
    return Boolean(await updateByCredentialIdAndVersion({
      owner: input.webId,
      db: pod.db,
      credential: pod.credential,
      verifiedPod: pod,
      credentialId: input.credentialId,
      credentialIri: input.credentialIri,
      expectedVersion: String(input.expectedVersion),
      refreshClaim,
      patch: {},
    }));
  }

  public async disconnect(input: DisconnectInput): Promise<ConnectCredentialRecord | undefined> {
    const current = await this.getCredential(input);
    if (!current) {
      return undefined;
    }
    return this.revokeCredential({
      webId: input.webId,
      provider: input.provider,
      deployment: input.deployment,
      credentialId: current.id,
      expectedVersion: current.version,
      auth: input.auth,
    });
  }

  private async withSelectedModels(
    db: ConnectedCredentialDb,
    aiProvider: typeof aiProviderResource,
    aiModel: typeof aiModelResource,
    records: ConnectCredentialRecord[],
    owner: string,
    podBaseUrl: string,
    podFetch: typeof fetch,
  ): Promise<ConnectCredentialRecord[]> {
    if (records.length === 0) {
      return records;
    }
    const scopedSelections = await db.listConnectionModelSelections?.();
    const providerDefaults = records.filter(record => !scopedSelections?.has(record.credentialIri));
    const defaults = providerDefaults.length === 0 ? undefined : await this.readSelectedModelsByProduct(
      db, aiProvider, aiModel, providerDefaults.map(({ provider }) => provider), podBaseUrl, podFetch,
    );
    const scopedModelRows = scopedSelections?.size ? (await selectResourceRowsBestEffort(db, aiModel)).rows : [];
    const hydrated: ConnectCredentialRecord[] = [];
    for (const record of records) {
      const instanceId = customProviderInstanceCredentialId(record.provider);
      const scope = scopedSelections?.get(record.credentialIri);
      const legacySelection = instanceId
        ? defaults?.byCustomInstance.get(instanceId)
        : defaults?.byProduct.get(productProviderId(record.provider));
      const selected = scope === undefined ? legacySelection : await readScopedModels({
        db, aiModel, models: scope, provider: record.provider, podBaseUrl, modelRows: scopedModelRows,
      });
      if (selected === undefined) {
        hydrated.push(record);
        continue;
      }
      const offeringId = credentialOfferingId(record);
      const offeringSelected = selected.filter((model) => !model.offeringId || model.offeringId === offeringId);
      const instanceOfferingId = instanceId ? offeringId : undefined;
      hydrated.push({
        ...record,
        ...(scope === undefined ? {} : { scopedModelSelection: true }),
        selectedModels: offeringSelected.map((model) => (
          !model.offeringId && instanceOfferingId
            ? { ...model, offeringId: instanceOfferingId }
            : model
        )),
      });
    }
    return hydrated;
  }

  private async readSelectedModelsByProduct(
    db: ConnectedCredentialDb,
    aiProvider: typeof aiProviderResource,
    aiModel: typeof aiModelResource,
    providers: readonly string[],
    podBaseUrl: string,
    podFetch: typeof fetch,
  ): Promise<{
    byProduct: Map<string, AiGatewayModelSummary[] | undefined>;
    byCustomInstance: Map<string, AiGatewayModelSummary[]>;
  }> {
    const byProduct = new Map<string, AiGatewayModelSummary[] | undefined>();
    const byCustomInstance = new Map<string, AiGatewayModelSummary[]>();
    const productIds = [...new Set(providers.map(productProviderId))];
    const modelCollection = await selectResourceRowsBestEffort(db, aiModel);
    const providerCollection = await selectResourceRowsBestEffort(db, aiProvider);
    const queriedModelRows = modelCollection.rows;
    const queriedProviderRows = providerCollection.rows;
    // One remote drizzle-solid database owns one query engine. Keep product
    // hydration sequential so exact offering reads cannot overlap collection
    // reads on the same Pod connection.
    for (const productId of productIds) {
      const runtimeProviders = providers.filter((provider) => productProviderId(provider) === productId);
      const exactProviderRows = providerCollection.unsupported
        ? await findProviderRowsByReferences(
          db,
          aiProvider,
          podBaseUrl,
          [productId, ...runtimeProviders],
        )
        : [];
      const matchingProviderRows = queriedProviderRows.filter((row) => {
        const referencedProviderId = providerIdFromResourceReference(String(row.id ?? ''));
        return referencedProviderId !== undefined
          && productProviderId(referencedProviderId) === productId;
      });
      const providerRows = [...exactProviderRows, ...matchingProviderRows].filter(
        (row, index, all) => all.findIndex((candidate) => candidate.id === row.id) === index,
      );
      const selected = new Map<string, AiGatewayModelSummary>();
      for (const row of providerRows) {
        const rowModels = await selectedModelReferencesFromProviderRow(
          db,
          aiModel,
          row,
          productId,
          podBaseUrl,
          queriedModelRows,
        );
        const rowProvider = providerIdFromResourceReference(String(row.id ?? ''));
        const instanceId = rowProvider && customProviderInstanceCredentialId(rowProvider);
        // The product catalogue can show the union. Routing must keep the
        // models selected for a custom Provider instance on that connection.
        if (instanceId) byCustomInstance.set(instanceId, rowModels);
        for (const model of rowModels) {
          selected.set(model.resourceId ?? `${model.offeringId ?? ''}:${model.id}`, model);
        }
      }
      if (selected.size === 0) {
        for (const model of await selectedModelReferencesFromPodResource(podFetch, podBaseUrl, productId)) {
          selected.set(model.resourceId ?? `${model.offeringId ?? ''}:${model.id}`, model);
        }
      }
      // No rows means “no credential-level restriction”, not “this
      // credential supports zero models”. Pod-wide selection is enforced by
      // ModelRouter's selection repository.
      byProduct.set(productId, selected.size > 0 ? [...selected.values()] : undefined);
    }
    return { byProduct, byCustomInstance };
  }

  private async dbForOwner(owner: string, auth?: AuthContext, taskPodUrl?: string): Promise<{
    db: ConnectedCredentialDb;
    credential: typeof credentialResource;
    aiProvider: typeof aiProviderResource;
    aiModel: typeof aiModelResource;
    fetch: typeof fetch;
    podUrl: string;
  }> {
    const credential = alias(this.credentialTemplate, 'credential');
    if (taskPodUrl !== undefined && auth !== undefined) throw new Error('service_access_missing');
    const podUrl = taskPodUrl === undefined
      ? await resolveOwnerPodBaseUrl(owner, this.podBaseUrlResolver, auth)
      : await this.podBaseUrlResolver?.(owner, taskPodUrl);
    if (!podUrl || (taskPodUrl !== undefined && normalizeVerifiedPodRoot(podUrl) !== normalizeVerifiedPodRoot(taskPodUrl))) {
      throw new Error('service_access_missing');
    }
    const trustedFetch = await this.resolveTrustedFetch(owner, auth, podUrl, taskPodUrl !== undefined);
    const podBaseUrl = podUrl.replace(/\/$/u, '');
    const settingsSparqlEndpoint = `${podBaseUrl}/settings/-/sparql`;
    credential.setSparqlEndpoint(settingsSparqlEndpoint);
    const aiProvider = alias(this.aiProviderTemplate, 'aiProvider');
    aiProvider.setSparqlEndpoint(settingsSparqlEndpoint);
    const aiModel = aiModelSchema.table('aiModel', {
      base: '/settings/providers/',
      sparqlEndpoint: settingsSparqlEndpoint,
    });
    const db = await this.dbFactory({ owner, auth, fetch: trustedFetch, podUrl, credential, aiProvider, aiModel });
    await db.init?.(credential, aiProvider, aiModel);
    return { db, credential, aiProvider, aiModel, fetch: trustedFetch, podUrl };
  }

  private async resolveTrustedFetch(
    owner: string,
    auth: AuthContext | undefined,
    podBaseUrl: string,
    taskGrant = false,
  ): Promise<typeof fetch> {
    const taskCredential = taskCredentialFromInvocationAuth(owner, auth);
    const podFetch = await this.podAccess?.getPodFetch(owner, {
      ...(auth ? { auth } : {}),
      ...(taskCredential ? { taskCredential } : {}),
      podBaseUrl,
      ...(taskGrant ? { taskCredential: { ownerGrant: true } } : {}),
    });
    if (!podFetch) {
      throw new Error(podAccessError(owner, auth));
    }
    return this.wrapPodFetch(podFetch);
  }

  private wrapPodFetch(trustedFetch: typeof fetch): typeof fetch {
    return async (input, init) => {
      let response: Response;
      try {
        response = await trustedFetch(input, init);
      } catch (error) {
        const url = input instanceof Request ? input.url : String(input);
        const message = error instanceof Error ? error.message : String(error);
        throw new Error(`credential_pod_fetch_failed:${url}:${message}`, { cause: error });
      }
      if (response.status === 403) {
        throw new Error('service_access_missing');
      }
      return response;
    };
  }
}

export interface ProviderConnectAdapter {
  readonly provider: string;
  readonly offeringId?: string;
  readonly mode?: ConnectMode;
  readonly authorizationMethodId?: string;
  begin(input: ConnectBeginInput): Promise<ConnectBeginResult>;
  status?(input: PollDeviceInput): Promise<ConnectBeginResult>;
  completeApiKey?(input: CompleteApiKeyInput): Promise<ConnectBeginResult>;
  pollDevice?(input: PollDeviceInput): Promise<ConnectBeginResult>;
  refresh?(
    input: ManagedRefreshInput,
    current: ConnectCredentialRecord,
    secret: ProviderSecret,
  ): Promise<ConnectCredentialRecord | undefined>;
  refreshCallerOwned?(input: CallerOwnedOAuthRefreshInput): Promise<ConnectBeginResult>;
  disconnect?(input: DisconnectInput): Promise<ConnectCredentialRecord | undefined>;
  cancel?(input: PollDeviceInput): Promise<ConnectBeginResult>;
}

interface ConnectAttempt {
  id: string;
  provider: string;
  deployment: GatewayDeployment;
  webId: string;
  mode: ConnectMode;
  offeringId?: string;
  authorizationMethodId?: string;
  state: string;
  signature: string;
  expiresAt: Date;
  consumedAt?: Date;
  expectedCredentialVersion?: number;
  localAuthorizationScope?: string;
  completedCredentialId?: string;
  codeVerifier?: string;
  deviceCode?: string;
  userCode?: string;
  intervalSeconds?: number;
  currentPollIntervalSeconds?: number;
  nextPollAt?: Date;
  pollClaimedAt?: Date;
  lastPollStatus?: ConnectAttemptStatus;
  terminalStatus?: Extract<ConnectAttemptStatus, 'denied' | 'cancelled' | 'expired'>;
}

interface PollClaimResult {
  attempt: ConnectAttempt;
  claimed: boolean;
}

export class InMemoryConnectAttemptStore {
  private readonly attempts = new Map<string, ConnectAttempt>();
  private readonly maxAttempts = 1_000;

  public async create(attempt: ConnectAttempt): Promise<ConnectAttempt> {
    this.pruneExpired(new Date());
    this.attempts.set(attempt.id, cloneAttempt(attempt));
    this.pruneBounded();
    return cloneAttempt(attempt);
  }

  public async get(id: string, now?: Date): Promise<ConnectAttempt | undefined> {
    this.pruneExpired(now ?? new Date(), id);
    const attempt = this.attempts.get(id);
    if (attempt && now && attempt.expiresAt.getTime() <= now.getTime()) {
      this.attempts.delete(id);
    }
    return attempt ? cloneAttempt(attempt) : undefined;
  }

  public async consume(
    id: string,
    now: Date,
    terminalStatus?: Extract<ConnectAttemptStatus, 'denied' | 'cancelled' | 'expired'>,
    completedCredentialId?: string,
  ): Promise<ConnectAttempt> {
    this.pruneExpired(now, id);
    const attempt = this.attempts.get(id);
    if (!attempt) {
      throw new Error('Connect attempt not found');
    }
    if (attempt.consumedAt) {
      throw new Error('Connect attempt already consumed');
    }
    if (attempt.expiresAt.getTime() <= now.getTime()) {
      this.attempts.delete(id);
      throw new Error('Connect attempt expired');
    }
    attempt.consumedAt = new Date(now);
    attempt.terminalStatus = terminalStatus;
    attempt.completedCredentialId = completedCredentialId;
    return cloneAttempt(attempt);
  }

  public async claimPoll(id: string, now: Date): Promise<PollClaimResult> {
    this.pruneExpired(now, id);
    const attempt = this.attempts.get(id);
    if (!attempt) {
      throw new Error('Connect attempt not found');
    }
    if (attempt.consumedAt) {
      throw new Error('Connect attempt already consumed');
    }
    if (attempt.expiresAt.getTime() <= now.getTime()) {
      this.attempts.delete(id);
      throw new Error('Connect attempt expired');
    }
    if (attempt.nextPollAt && attempt.nextPollAt.getTime() > now.getTime()) {
      return { attempt: cloneAttempt(attempt), claimed: false };
    }
    if (attempt.pollClaimedAt) {
      return { attempt: cloneAttempt(attempt), claimed: false };
    }
    attempt.pollClaimedAt = new Date(now);
    return { attempt: cloneAttempt(attempt), claimed: true };
  }

  public async updatePollSchedule(
    id: string,
    patch: {
      intervalSeconds: number;
      nextPollAt: Date;
      lastPollStatus: ConnectAttemptStatus;
    },
  ): Promise<ConnectAttempt | undefined> {
    const attempt = this.attempts.get(id);
    if (!attempt || attempt.consumedAt) {
      return undefined;
    }
    attempt.intervalSeconds = patch.intervalSeconds;
    attempt.currentPollIntervalSeconds = patch.intervalSeconds;
    attempt.nextPollAt = new Date(patch.nextPollAt);
    attempt.lastPollStatus = patch.lastPollStatus;
    attempt.pollClaimedAt = undefined;
    return cloneAttempt(attempt);
  }

  public async releasePollClaim(id: string): Promise<void> {
    const attempt = this.attempts.get(id);
    if (attempt) {
      attempt.pollClaimedAt = undefined;
    }
  }

  private pruneExpired(now: Date, exceptId?: string): void {
    for (const [id, attempt] of this.attempts) {
      if (id !== exceptId && attempt.expiresAt.getTime() <= now.getTime()) {
        this.attempts.delete(id);
      }
    }
  }

  private pruneBounded(): void {
    while (this.attempts.size > this.maxAttempts) {
      const oldest = this.attempts.keys().next().value;
      if (typeof oldest !== 'string') {
        return;
      }
      this.attempts.delete(oldest);
    }
  }
}

export interface SignedConnectAttemptAdapterOptions {
  provider: string;
  attempts: InMemoryConnectAttemptStore;
  credentialRepository: PodCredentialRepository;
  vault: CredentialVault;
  deployment: GatewayDeployment;
  now?: () => Date;
  randomBytes?: (bytes: number) => Buffer;
  signingSecret: string;
}

abstract class SignedConnectAttemptAdapterBase {
  public readonly provider: string;
  protected readonly attempts: InMemoryConnectAttemptStore;
  protected readonly credentialRepository: PodCredentialRepository;
  protected readonly vault: CredentialVault;
  protected readonly deployment: GatewayDeployment;
  protected readonly now: () => Date;
  protected readonly randomBytes: (bytes: number) => Buffer;
  private readonly signingSecret: string;

  protected constructor(options: SignedConnectAttemptAdapterOptions) {
    this.provider = normalizeProvider(options.provider);
    this.attempts = options.attempts;
    this.credentialRepository = options.credentialRepository;
    this.vault = options.vault;
    this.deployment = options.deployment;
    this.now = options.now ?? (() => new Date());
    this.randomBytes = options.randomBytes ?? nodeRandomBytes;
    this.signingSecret = options.signingSecret;
  }

  protected async createAttempt(input: ConnectBeginInput, expiresAt: Date, extra: Partial<ConnectAttempt> = {}): Promise<ConnectAttempt> {
    const attemptWithoutSignature: Omit<ConnectAttempt, 'signature'> = {
      id: token(this.randomBytes),
      provider: this.provider,
      deployment: input.deployment,
      webId: input.webId,
      mode: input.requestedMode,
      offeringId: extra.offeringId ?? input.offeringId,
      authorizationMethodId: extra.authorizationMethodId ?? input.authorizationMethodId,
      state: token(this.randomBytes),
      expiresAt,
      expectedCredentialVersion: input.expectedCredentialVersion,
      ...extra,
    };
    const signature = signAttempt(attemptWithoutSignature, this.signingSecret);
    return this.attempts.create({ ...attemptWithoutSignature, signature });
  }

  protected async loadAttemptForStatus(input: PollDeviceInput, mode: ConnectMode): Promise<ConnectAttempt> {
    const attempt = await this.attempts.get(input.attemptId, this.now());
    if (!attempt) {
      throw new Error('Connect attempt not found');
    }
    if (attempt.webId !== input.webId) {
      throw new Error('Connect attempt is bound to a different WebID');
    }
    if (attempt.deployment !== input.deployment) {
      throw new Error('Connect attempt is bound to a different deployment');
    }
    if (attempt.provider !== normalizeProvider(input.provider)) {
      throw new Error('Connect attempt is bound to a different provider');
    }
    if (attempt.mode !== mode) {
      throw new Error('Connect attempt mode mismatch');
    }
    if (input.offeringId && attempt.offeringId !== input.offeringId) {
      throw new Error('Connect attempt is bound to a different offering');
    }
    if (attempt.state !== input.state) {
      throw new Error('Invalid Connect attempt state');
    }
    if (!signatureMatches(input.signature, signAttempt(attempt, this.signingSecret))) {
      throw new Error('Invalid Connect attempt signature');
    }
    return attempt;
  }

  protected async loadConsumableAttempt(input: PollDeviceInput, mode: ConnectMode): Promise<ConnectAttempt> {
    const attempt = await this.loadAttemptForStatus(input, mode);
    if (attempt.expiresAt.getTime() <= this.now().getTime()) {
      throw new Error('Connect attempt expired');
    }
    if (attempt.consumedAt) {
      throw new Error('Connect attempt already consumed');
    }
    return attempt;
  }

  protected statusForAttempt(attempt: ConnectAttempt): ConnectAttemptStatus {
    if (attempt.expiresAt.getTime() <= this.now().getTime()) {
      return 'expired';
    }
    if (attempt.terminalStatus) {
      return attempt.terminalStatus;
    }
    return attempt.consumedAt ? 'completed' : 'pending';
  }

  protected assertInput(input: ConnectBeginInput, mode: ConnectMode): void {
    if (normalizeProvider(input.provider) !== this.provider) {
      throw new Error('Connect provider mismatch');
    }
    if (input.deployment !== this.deployment) {
      throw new Error('Connect deployment mismatch');
    }
    if (input.requestedMode !== mode) {
      throw new Error('Unsupported Connect mode');
    }
    if (!input.webId) {
      throw new Error('Connect WebID is required');
    }
  }
}

export interface BrowserAssistedApiKeyConnectAdapterOptions extends SignedConnectAttemptAdapterOptions {
  consoleUrl: string | ((input: ConnectBeginInput) => string);
}

export class BrowserAssistedApiKeyConnectAdapter extends SignedConnectAttemptAdapterBase implements ProviderConnectAdapter {
  public readonly mode: ConnectMode = 'browserAssistedApiKey';
  private readonly consoleUrl: BrowserAssistedApiKeyConnectAdapterOptions['consoleUrl'];

  public constructor(options: BrowserAssistedApiKeyConnectAdapterOptions) {
    super(options);
    this.consoleUrl = options.consoleUrl;
  }

  public async begin(input: ConnectBeginInput): Promise<ConnectBeginResult> {
    this.assertInput(input, 'browserAssistedApiKey');
    const url = new URL(typeof this.consoleUrl === 'function' ? this.consoleUrl(input) : this.consoleUrl);
    const now = this.now();
    const expiresAt = new Date(now.getTime() + 5 * 60 * 1000);
    const attempt = await this.createAttempt(input, expiresAt);
    url.searchParams.set('xpod_connect_attempt', attempt.id);
    url.searchParams.set('xpod_provider', this.provider);

    return {
      mode: 'browserAssistedApiKey',
      status: 'pending',
      provider: this.provider,
      offeringId: attempt.offeringId,
      deployment: this.deployment,
      attemptId: attempt.id,
      state: attempt.state,
      signature: attempt.signature,
      expiresAt: expiresAt.toISOString(),
      authorizationUrl: url.toString(),
    };
  }

  public async completeApiKey(input: CompleteApiKeyInput): Promise<ConnectBeginResult> {
    if (!input.apiKey.trim()) {
      throw new Error('API key is required');
    }
    const attempt = await this.loadConsumableAttempt(input, 'browserAssistedApiKey');
    const consumed = await this.attempts.consume(input.attemptId, this.now());
    const credentialIri = aiRuntimeRepository.credentialIri(input.webId, {
      deployment: input.deployment,
      provider: this.provider,
    });
    const encryptedSecret = await this.vault.seal(
      principal(input.webId),
      credentialIri,
      this.provider,
      { type: 'apiKey', apiKey: input.apiKey },
    );
    const metadata = metadataWithoutUndefined({
      offeringId: attempt.offeringId,
      baseUrl: input.baseUrl,
      health: 'unknown',
    });
    const record = await this.credentialRepository.upsertConnectedCredential({
      id: aiRuntimeRepository.credentialId({ deployment: input.deployment, provider: this.provider }),
      credentialIri,
      webId: input.webId,
      provider: this.provider,
      deployment: input.deployment,
      authMode: 'apiKey',
      encryptedSecret,
      status: 'active',
      accountLabel: input.accountLabel,
      expectedVersion: consumed.expectedCredentialVersion,
      offeringId: attempt.offeringId,
      health: 'unknown',
      metadata: Object.keys(metadata).length > 0 ? metadata : undefined,
    }, { auth: input.auth });

    return {
      mode: 'browserAssistedApiKey',
      status: 'completed',
      provider: this.provider,
      offeringId: attempt.offeringId,
      deployment: input.deployment,
      attemptId: attempt.id,
      credentialId: record.id,
    };
  }

  public async status(input: PollDeviceInput): Promise<ConnectBeginResult> {
    const attempt = await this.loadAttemptForStatus(input, 'browserAssistedApiKey');
    return {
      mode: attempt.mode,
      status: this.statusForAttempt(attempt),
      provider: this.provider,
      offeringId: attempt.offeringId,
      deployment: input.deployment,
      attemptId: attempt.id,
      expiresAt: attempt.expiresAt.toISOString(),
    };
  }

  public async disconnect(input: DisconnectInput): Promise<ConnectCredentialRecord | undefined> {
    return this.credentialRepository.disconnect({
      webId: input.webId,
      provider: this.provider,
      deployment: input.deployment,
      credentialId: input.credentialId,
      auth: input.auth,
    });
  }
}

export interface DeviceCodeConnectAdapterOptions extends Omit<SignedConnectAttemptAdapterOptions, 'provider'> {
  fetch?: typeof fetch;
  integration: DeviceCodeOAuthIntegration;
  requestTimeoutMs?: number;
}

export class DeviceCodeConnectAdapter extends SignedConnectAttemptAdapterBase {
  public readonly offeringId: string;
  public readonly mode: ConnectMode = 'deviceCodeOAuth';
  public readonly authorizationMethodId = 'device-code';
  private readonly fetchImpl: typeof fetch;
  private readonly integration: OAuthIntegration;
  private readonly clientId: string;
  private readonly protocol: DeviceCodeProtocolDescriptor;
  private readonly oauthCredentials: OAuthConnectCredentialStore;
  private readonly requestTimeoutMs: number;

  public constructor(options: DeviceCodeConnectAdapterOptions) {
    super({
      ...options,
      provider: options.integration.provider,
    });
    this.integration = options.integration;
    this.offeringId = options.integration.offeringId;
    this.fetchImpl = options.fetch ?? fetch;
    this.clientId = options.integration.clientId;
    this.protocol = options.integration.protocol;
    this.requestTimeoutMs = options.requestTimeoutMs ?? 10_000;
    this.oauthCredentials = new OAuthConnectCredentialStore({
      provider: this.provider,
      offeringId: this.offeringId,
      deployment: options.deployment,
      credentialRepository: options.credentialRepository,
      vault: options.vault,
    });
    assertTrustedEndpoint(this.protocol.begin);
    assertTrustedEndpoint(this.protocol.poll);
    if (this.protocol.tokenExchange) {
      assertTrustedEndpoint(this.protocol.tokenExchange);
    }
    if (this.protocol.refresh) {
      assertTrustedEndpoint(this.protocol.refresh);
    }
  }

  public async begin(input: ConnectBeginInput): Promise<ConnectBeginResult> {
    this.assertInput(input, 'deviceCodeOAuth');
    this.assertOfferingInput(input.offeringId);
    this.assertAuthorizationMethodInput(input.authorizationMethodId);
    const now = this.now();
    const usesPkce = this.protocol.begin.codec === 'oauthDeviceCodePkce' || this.protocol.poll.codec === 'oauthDeviceCodePkce';
    const verifier = usesPkce ? token(this.randomBytes) : undefined;
    const challenge = verifier ? codeChallenge(verifier) : undefined;
    const response = await this.fetchImpl(this.protocol.begin.endpoint, this.providerRequest({
      method: 'POST',
      ...deviceCodeBeginRequest(this.protocol, this.clientId, challenge),
    }));
    const body = await safeJson(response);
    if (!response.ok) {
      throw new Error(`Device authorization failed: ${safeProviderError(body)}`);
    }
    const deviceCode = requireProtocolStringField(body, this.protocol.begin.deviceCodeField ?? ['device_code', 'device_auth_id']);
    const userCode = requireProtocolStringField(body, this.protocol.begin.userCodeField ?? ['user_code', 'usercode']);
    if (
      !stringFrom(body[this.protocol.begin.verificationUriCompleteField ?? 'verification_uri_complete'])
      && !stringFrom(body[this.protocol.begin.verificationUriField ?? 'verification_uri'])
      && !this.protocol.defaultVerificationUri
    ) {
      throw new Error('Provider response missing required field: verification_uri_complete');
    }
    const verificationUri = verifiedVerificationUri(body, this.protocol);
    const expiresAt = deviceCodeExpiresAt(body, this.protocol, now);
    const intervalSeconds = numberFrom(
      body[this.protocol.begin.intervalField ?? 'interval'],
      this.protocol.begin.defaultIntervalSeconds ?? 5,
    );
    const attempt = await this.createAttempt(input, expiresAt, {
      mode: 'deviceCodeOAuth',
      offeringId: this.offeringId,
      authorizationMethodId: this.authorizationMethodId,
      codeVerifier: verifier,
      deviceCode,
      userCode,
      intervalSeconds,
      currentPollIntervalSeconds: intervalSeconds,
      nextPollAt: new Date(now.getTime() + intervalSeconds * 1000),
    });
    return {
      mode: 'deviceCodeOAuth',
      status: 'pending',
      provider: this.provider,
      offeringId: this.offeringId,
      deployment: input.deployment,
      attemptId: attempt.id,
      state: attempt.state,
      signature: attempt.signature,
      expiresAt: attempt.expiresAt.toISOString(),
      pkceChallenge: challenge,
      userCode,
      verificationUri: verificationUri.verificationUri,
      verificationUriComplete: verificationUri.verificationUriComplete,
      intervalSeconds: attempt.intervalSeconds,
    };
  }

  public async pollDevice(input: PollDeviceInput): Promise<ConnectBeginResult> {
    const attempt = await this.loadConsumableAttempt(input, 'deviceCodeOAuth');
    this.assertAttemptOffering(attempt);
    const now = this.nowForConsume();
    const claim = await this.attempts.claimPoll(input.attemptId, now);
    if (!claim.claimed) {
      return pendingResult(
        input,
        claim.attempt.lastPollStatus === 'slow_down' ? 'slow_down' : 'authorization_pending',
        claim.attempt.currentPollIntervalSeconds ?? claim.attempt.intervalSeconds,
      );
    }
    try {
      const response = await this.fetchImpl(this.protocol.poll.endpoint, this.providerRequest({
        method: 'POST',
        ...deviceCodePollRequest(this.protocol, this.clientId, attempt),
      }));
      const body = await safeJson(response);
      if (!response.ok) {
        const pendingStatus = this.pendingPollStatus(response, body);
        if (pendingStatus) {
          const intervalSeconds = pendingStatus === 'slow_down'
            ? (attempt.currentPollIntervalSeconds ?? attempt.intervalSeconds ?? 5) + 5
            : (attempt.currentPollIntervalSeconds ?? attempt.intervalSeconds ?? 5);
          await this.attempts.updatePollSchedule(input.attemptId, {
            intervalSeconds,
            nextPollAt: new Date(now.getTime() + intervalSeconds * 1000),
            lastPollStatus: pendingStatus,
          });
          return pendingResult(input, pendingStatus, intervalSeconds, this.provider, this.offeringId);
        }
        if (body.error === 'expired_token') {
          await this.attempts.consume(input.attemptId, this.nowForConsume(), 'expired');
          return pendingResult(input, 'expired', undefined, this.provider, this.offeringId);
        }
        if (body.error === 'access_denied') {
          await this.attempts.consume(input.attemptId, this.nowForConsume(), 'denied');
          return pendingResult(input, 'denied', undefined, this.provider, this.offeringId);
        }
        throw new Error(`Device token failed: ${safeProviderError(body)}`);
      }
      const tokenBody = await this.resolveTokenBody(body, attempt);
      await this.attempts.consume(input.attemptId, this.nowForConsume());
      requireStringField(tokenBody, 'access_token');
      requireStringField(tokenBody, 'refresh_token');
      return {
        mode: 'deviceCodeOAuth',
        status: 'completed',
        provider: this.provider,
        offeringId: this.offeringId,
        deployment: input.deployment,
        attemptId: input.attemptId,
        oauthCredential: oneTimeOAuthCredential(tokenBody, this.now(), attempt.expectedCredentialVersion, this.integration, undefined, this.authorizationMethodId),
      };
    } catch (error) {
      await this.attempts.releasePollClaim(input.attemptId);
      throw error;
    }
  }

  private pendingPollStatus(response: Response, body: Record<string, unknown>): 'authorization_pending' | 'slow_down' | undefined {
    if (body.error === 'authorization_pending' || body.error === 'slow_down') {
      return body.error;
    }
    return this.protocol.poll.pendingHttpStatuses?.includes(response.status) ? 'authorization_pending' : undefined;
  }

  public async status(input: PollDeviceInput): Promise<ConnectBeginResult> {
    const attempt = await this.loadAttemptForStatus(input, 'deviceCodeOAuth');
    this.assertAttemptOffering(attempt);
    return {
      mode: 'deviceCodeOAuth',
      status: this.statusForAttempt(attempt),
      provider: this.provider,
      offeringId: this.offeringId,
      deployment: input.deployment,
      attemptId: attempt.id,
      expiresAt: attempt.expiresAt.toISOString(),
      intervalSeconds: attempt.currentPollIntervalSeconds ?? attempt.intervalSeconds,
    };
  }

  public async cancel(input: PollDeviceInput): Promise<ConnectBeginResult> {
    const attempt = await this.loadConsumableAttempt(input, 'deviceCodeOAuth');
    this.assertAttemptOffering(attempt);
    await this.attempts.consume(input.attemptId, this.nowForConsume(), 'cancelled');
    return pendingResult(input, 'cancelled', undefined, this.provider, this.offeringId);
  }

  public async refresh(
    input: ManagedRefreshInput,
    current: ConnectCredentialRecord,
    secret: ProviderSecret,
  ): Promise<ConnectCredentialRecord | undefined> {
    this.assertStoredOffering(current);
    const refreshToken = stringFrom(secret.refreshToken);
    if (!refreshToken) {
      return this.credentialRepository.markReauthRequired({
        webId: input.webId,
        provider: this.provider,
        deployment: input.deployment,
        reason: 'missing_refresh_token',
        credentialId: current.id,
        expectedVersion: current.version,
        auth: input.auth,
      });
    }
    const refresh = this.protocol.refresh ?? this.protocol.poll;
    const refreshResult = await executeOAuthRefreshRequest(
      this.fetchImpl,
      (init) => this.providerRequest(init),
      refresh,
      this.clientId,
      refreshToken,
    );
    const body = refreshResult.body;
    if (!refreshResult.ok) {
      return this.credentialRepository.markReauthRequired({
        webId: input.webId,
        provider: this.provider,
        deployment: input.deployment,
        reason: safeProviderError(body),
        credentialId: current.id,
        expectedVersion: current.version,
        auth: input.auth,
      });
    }
    requireStringField(body, 'access_token');
    return this.updateOAuthCredential(input, body, current, secret);
  }

  public async refreshCallerOwned(input: CallerOwnedOAuthRefreshInput): Promise<ConnectBeginResult> {
    this.assertOfferingInput(input.offeringId);
    if (!input.refreshToken.trim()) throw new Error('oauth_refresh_token_required');
    const refresh = this.protocol.refresh ?? this.protocol.poll;
    const refreshResult = await executeOAuthRefreshRequest(
      this.fetchImpl,
      (init) => this.providerRequest(init),
      refresh,
      this.clientId,
      input.refreshToken,
      input.signal,
    );
    const body = refreshResult.body;
    if (!refreshResult.ok) {
      throw new Error(`OAuth refresh failed: ${safeProviderError(body)}`);
    }
    return {
      mode: 'deviceCodeOAuth',
      status: 'completed',
      provider: this.provider,
      offeringId: this.offeringId,
      deployment: input.deployment,
      credentialId: input.credentialId,
      oauthCredential: oneTimeOAuthCredential(body, this.now(), input.expectedVersion, this.integration, input.refreshToken, this.authorizationMethodId),
    };
  }

  public async disconnect(input: DisconnectInput): Promise<ConnectCredentialRecord | undefined> {
    this.assertOfferingInput(input.offeringId);
    const current = await this.findOAuthCredential(input);
    if (!current) {
      throw new Error('oauth_credential_not_found');
    }
    return this.credentialRepository.revokeCredential({
      webId: input.webId,
      provider: this.provider,
      deployment: input.deployment,
      credentialId: current.id,
      expectedVersion: current.version,
      auth: input.auth,
    });
  }

  private nowForConsume(): Date {
    return this.now();
  }

  private async updateOAuthCredential(
    input: ManagedRefreshInput,
    body: Record<string, unknown>,
    current: ConnectCredentialRecord,
    currentSecret: ProviderSecret,
  ): Promise<ConnectCredentialRecord | undefined> {
    const expiresAt = expiresAtFrom(body.expires_in, this.now());
    const nextIdToken = stringFrom(body.id_token) || stringFrom(currentSecret.idToken);
    const secret: ProviderSecret = {
      type: 'deviceCodeOAuth',
      accessToken: stringFrom(body.access_token),
      refreshToken: stringFrom(body.refresh_token) || stringFrom(currentSecret.refreshToken),
      expiresAt: expiresAt?.toISOString(),
      scope: stringFrom(body.scope),
      idToken: nextIdToken,
      accountId: stringFrom(body.account_id)
        || jwtClaim(nextIdToken, this.protocol.accountIdClaim)
        || stringFrom(currentSecret.accountId),
    };
    return this.oauthCredentials.updateOAuthCredential({
      current,
      webId: input.webId,
      deployment: input.deployment,
      secret,
      expiresAt,
      auth: input.auth,
      refreshClaimId: input.refreshClaimId,
      metadata: {
        authoritativeSubject: decodeJwtSubject(nextIdToken),
      },
    });
  }

  private async findOAuthCredential(input: {
    webId: string;
    deployment: GatewayDeployment;
    credentialId?: string;
    offeringId?: string;
    auth?: AuthContext;
  }): Promise<ConnectCredentialRecord | undefined> {
    const credentials = input.credentialId
      ? [
        await this.credentialRepository.getCredentialById({
          webId: input.webId,
          provider: this.provider,
          deployment: input.deployment,
          credentialId: input.credentialId,
          auth: input.auth,
        }),
      ]
      : await this.credentialRepository.listProviderCredentials({
        webId: input.webId,
        provider: this.provider,
        deployment: input.deployment,
        auth: input.auth,
      });
    return credentials.find((credential) => credential && this.isProviderOAuthCredential(credential));
  }

  private async resolveTokenBody(body: Record<string, unknown>, attempt: ConnectAttempt): Promise<Record<string, unknown>> {
    if (this.protocol.tokenExchange?.codec !== 'authorizationCodeForm') {
      return body;
    }
    const code = requireProtocolStringField(body, this.protocol.tokenExchange.codeField ?? ['code', 'authorization_code']);
    const codeVerifier = stringFrom(body[this.protocol.tokenExchange.codeVerifierField ?? 'code_verifier']) || attempt.codeVerifier;
    if (!codeVerifier) {
      throw new Error('Provider response missing required field: code_verifier');
    }
    const response = await this.fetchImpl(this.protocol.tokenExchange.endpoint, this.providerRequest({
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        code_verifier: codeVerifier,
        client_id: this.clientId,
        ...(this.protocol.tokenExchange.redirectUri ? { redirect_uri: this.protocol.tokenExchange.redirectUri } : {}),
      }),
    }));
    const tokenBody = await safeJson(response);
    if (!response.ok) {
      throw new Error(`Device token exchange failed: ${safeProviderError(tokenBody)}`);
    }
    return tokenBody;
  }

  private providerRequest(init: RequestInit): RequestInit {
    return {
      ...init,
      redirect: 'error',
      signal: requestTimeoutSignal(this.requestTimeoutMs, init.signal),
    };
  }

  private assertOfferingInput(offeringId: string | undefined): void {
    if (offeringId && normalizeProvider(offeringId) !== normalizeProvider(this.offeringId)) {
      throw new Error('Connect offering mismatch');
    }
  }

  private assertAuthorizationMethodInput(authorizationMethodId: string | undefined): void {
    if (authorizationMethodId && normalizeProvider(authorizationMethodId) !== this.authorizationMethodId) {
      throw new Error('Connect authorization method mismatch');
    }
  }

  private assertAttemptOffering(attempt: ConnectAttempt): void {
    if (attempt.offeringId !== this.offeringId) {
      throw new Error('Connect attempt is bound to a different offering');
    }
    if (attempt.authorizationMethodId !== this.authorizationMethodId) {
      throw new Error('Connect attempt authorization method mismatch');
    }
  }

  private assertStoredOffering(current: ConnectCredentialRecord): void {
    const metadata = metadataFromRowValue(current.metadata) ?? {};
    if ((current.offeringId ?? stringMetadata(metadata, 'offeringId')) !== this.offeringId) {
      throw new Error('oauth_credential_not_found');
    }
  }

  private isProviderOAuthCredential(credential: ConnectCredentialRecord | undefined): credential is ConnectCredentialRecord {
    if (!credential) return false;
    const metadata = metadataFromRowValue(credential.metadata) ?? {};
    return credential.provider === this.provider
      && isOAuthProviderCredential(credential)
      && (credential.offeringId ?? stringMetadata(metadata, 'offeringId')) === this.offeringId;
  }
}


export interface AuthorizationCodeConnectAdapterOptions extends Omit<SignedConnectAttemptAdapterOptions, 'provider'> {
  fetch?: typeof fetch;
  integration: AuthorizationCodeOAuthIntegration;
  callbackReceiver: AuthorizationCodeCallbackReceiver;
  requestTimeoutMs?: number;
  localSession?: LocalAuthorizationCodeSession;
}

/** An explicitly composed OAuth integration that keeps the completed session on this host. */
type LocalAuthorizationCodeClient =
  | { id: string; mode: 'registration' }
  | { id: string; mode: 'reauthorization'; subject: string; expectedRevision: number };

export interface LocalAuthorizationCodeSession {
  transport: ProviderHttpTransport;
  /** Resolve the same verified host, account and Pod binding for every attempt operation. */
  authorize(input: ConnectBeginInput | PollDeviceInput): Promise<string>;
  prepare(input: ConnectBeginInput, scope: string): Promise<{
    client: LocalAuthorizationCodeClient;
    authorizationParameters: Readonly<Record<string, string>>;
    resource: string;
  }>;
  /** Validate the token response and atomically persist, returning only the opaque local id. */
  complete(input: {
    request: PollDeviceInput;
    scope: string;
    client: LocalAuthorizationCodeClient;
    clientId: string;
    nonce: string;
    expiresAt: Date;
    tokenResponse: Record<string, unknown>;
  }): Promise<string>;
}

interface AuthorizationCodeCallbackContext {
  redirectUri: string;
  close(): void;
  expiresTimer: ReturnType<typeof setTimeout>;
  authorizationCode?: string;
  error?: string;
  issuedClientId?: string;
  local?: Awaited<ReturnType<LocalAuthorizationCodeSession['prepare']>> & { scope: string; nonce: string };
}

export class AuthorizationCodeConnectAdapter extends SignedConnectAttemptAdapterBase {
  public readonly offeringId: string;
  public readonly mode: ConnectMode = 'authorizationCodeOAuth';
  public readonly authorizationMethodId = 'browser-oauth';
  private readonly fetchImpl: typeof fetch;
  private readonly integration: AuthorizationCodeOAuthIntegration;
  private readonly clientId: string;
  private readonly callbackReceiver: AuthorizationCodeCallbackReceiver;
  private readonly oauthCredentials: OAuthConnectCredentialStore;
  private readonly requestTimeoutMs: number;
  private readonly localSession?: LocalAuthorizationCodeSession;
  private readonly callbacks = new Map<string, AuthorizationCodeCallbackContext>();

  public constructor(options: AuthorizationCodeConnectAdapterOptions) {
    super({
      ...options,
      provider: options.integration.provider,
    });
    this.integration = options.integration;
    this.offeringId = options.integration.offeringId;
    this.fetchImpl = options.fetch ?? fetch;
    this.clientId = options.integration.clientId;
    this.callbackReceiver = options.callbackReceiver;
    this.requestTimeoutMs = options.requestTimeoutMs ?? 10_000;
    this.localSession = options.localSession;
    this.oauthCredentials = new OAuthConnectCredentialStore({
      provider: this.provider,
      offeringId: this.offeringId,
      deployment: options.deployment,
      credentialRepository: options.credentialRepository,
      vault: options.vault,
    });
    assertTrustedEndpoint(this.integration.protocol.authorization);
    assertTrustedEndpoint(this.integration.protocol.token);
    if (this.integration.protocol.refresh) {
      assertTrustedEndpoint(this.integration.protocol.refresh);
    }
  }

  public async begin(input: ConnectBeginInput): Promise<ConnectBeginResult> {
    this.assertInput(input, 'authorizationCodeOAuth');
    this.assertOfferingInput(input.offeringId);
    this.assertAuthorizationMethodInput(input.authorizationMethodId);
    const scope = this.localSession ? await this.localScope(input) : undefined;
    const local = this.localSession && scope ? {
      scope,
      ...await this.localSession.prepare(input, scope),
      nonce: token(this.randomBytes),
    } : undefined;
    const now = this.now();
    const expiresAt = new Date(now.getTime() + 15 * 60 * 1000);
    const verifier = token(this.randomBytes);
    const challenge = codeChallenge(verifier);
    const attempt = await this.createAttempt(input, expiresAt, {
      mode: 'authorizationCodeOAuth',
      offeringId: this.offeringId,
      authorizationMethodId: this.authorizationMethodId,
      codeVerifier: verifier,
      localAuthorizationScope: local?.scope,
    });
    let registration: Awaited<ReturnType<AuthorizationCodeCallbackReceiver['register']>> | undefined;
    try {
      registration = await this.callbackReceiver.register({
        redirectUris: this.integration.protocol.authorization.redirectUris,
        state: attempt.state,
        expiresAt,
        onCallback: async (result) => {
          const context = this.callbacks.get(attempt.id);
          if (!context) return;
          context.authorizationCode = result.code;
          context.error = result.error;
          context.issuedClientId = result.issuedClientId;
        },
      });
      if (!this.integration.protocol.authorization.redirectUris.includes(registration.redirectUri)) {
        registration.close();
        await this.attempts.consume(attempt.id, this.now(), 'cancelled');
        throw new Error('Authorization callback redirect URI is not allowlisted');
      }
      const expiresTimer = setTimeout(() => this.closeCallback(attempt.id), Math.max(0, expiresAt.getTime() - this.now().getTime()));
      expiresTimer.unref();
      this.callbacks.set(attempt.id, {
        redirectUri: registration.redirectUri,
        close: registration.close,
        expiresTimer,
        local,
      });
    } catch (error) {
      registration?.close();
      this.callbacks.delete(attempt.id);
      try {
        await this.attempts.consume(attempt.id, this.now(), 'cancelled');
      } catch {
        // Attempt cleanup is best-effort when registration fails after expiry.
      }
      throw error;
    }

    return {
      mode: 'authorizationCodeOAuth',
      status: 'pending',
      provider: this.provider,
      offeringId: this.offeringId,
      deployment: input.deployment,
      attemptId: attempt.id,
      state: attempt.state,
      signature: attempt.signature,
      expiresAt: attempt.expiresAt.toISOString(),
      pkceChallenge: challenge,
      authorizationUrl: this.authorizationUrl(attempt, challenge, registration.redirectUri, local),
    };
  }

  public async pollDevice(input: PollDeviceInput): Promise<ConnectBeginResult> {
    const attempt = await this.loadAuthorizationAttempt(input, true);
    this.assertAttemptOffering(attempt);
    const context = this.callbacks.get(input.attemptId);
    if (!context) {
      throw new Error('Authorization callback listener not found');
    }
    await this.assertLocalAttempt(input, attempt);
    if (context.error) {
      this.closeCallback(input.attemptId);
      await this.attempts.consume(input.attemptId, this.now(), 'denied');
      return oauthPendingResult(input, 'denied', this.provider, this.offeringId, 'authorizationCodeOAuth');
    }
    if (!context.authorizationCode) {
      return oauthPendingResult(input, 'authorization_pending', this.provider, this.offeringId, 'authorizationCodeOAuth');
    }
    const now = this.now();
    const claim = await this.attempts.claimPoll(input.attemptId, now);
    if (!claim.claimed) {
      return oauthPendingResult(input, 'authorization_pending', this.provider, this.offeringId, 'authorizationCodeOAuth');
    }
    try {
      const exchangeClientId = context.local
        ? authorizationExchangeClientId(context.local.client, context.issuedClientId)
        : this.clientId;
      const body = await this.exchangeAuthorizationCode(context.authorizationCode, attempt.codeVerifier, context, exchangeClientId);
      if (this.localSession && this.now().getTime() >= attempt.expiresAt.getTime()) {
        throw new Error('Connect attempt expired');
      }
      const credential = this.localSession && context.local
        ? { credentialId: await this.localSession.complete({
            request: input,
            scope: context.local.scope,
            client: context.local.client,
            clientId: exchangeClientId,
            nonce: context.local.nonce,
            expiresAt: attempt.expiresAt,
            tokenResponse: body,
          }) }
        : { oauthCredential: oneTimeOAuthCredential(
            body,
            this.now(),
            attempt.expectedCredentialVersion,
            this.integration,
            undefined,
            this.authorizationMethodId,
          ) };
      await this.attempts.consume(input.attemptId, this.now(), undefined, credential.credentialId);
      this.closeCallback(input.attemptId);
      return {
        mode: 'authorizationCodeOAuth',
        status: 'completed',
        provider: this.provider,
        offeringId: this.offeringId,
        deployment: input.deployment,
        attemptId: input.attemptId,
        ...credential,
      };
    } catch (error) {
      this.closeCallback(input.attemptId);
      try {
        await this.attempts.consume(input.attemptId, this.now(), 'denied');
      } catch {
        await this.attempts.releasePollClaim(input.attemptId);
      }
      throw error;
    }
  }

  public async status(input: PollDeviceInput): Promise<ConnectBeginResult> {
    const attempt = await this.loadAuthorizationAttempt(input, false);
    this.assertAttemptOffering(attempt);
    await this.assertLocalAttempt(input, attempt);
    return {
      mode: 'authorizationCodeOAuth',
      status: this.statusForAttempt(attempt),
      provider: this.provider,
      offeringId: this.offeringId,
      deployment: input.deployment,
      attemptId: attempt.id,
      expiresAt: attempt.expiresAt.toISOString(),
      ...(attempt.completedCredentialId ? { credentialId: attempt.completedCredentialId } : {}),
    };
  }

  public async cancel(input: PollDeviceInput): Promise<ConnectBeginResult> {
    const attempt = await this.loadAuthorizationAttempt(input, true);
    this.assertAttemptOffering(attempt);
    await this.assertLocalAttempt(input, attempt);
    if (this.localSession && !(await this.attempts.claimPoll(input.attemptId, this.now())).claimed) {
      return oauthPendingResult(input, 'authorization_pending', this.provider, this.offeringId, 'authorizationCodeOAuth');
    }
    this.closeCallback(input.attemptId);
    await this.attempts.consume(input.attemptId, this.now(), 'cancelled');
    return oauthPendingResult(input, 'cancelled', this.provider, this.offeringId, 'authorizationCodeOAuth');
  }

  public async refreshCallerOwned(input: CallerOwnedOAuthRefreshInput): Promise<ConnectBeginResult> {
    if (this.localSession) throw new Error('Local authorization must be renewed on its host');
    this.assertOfferingInput(input.offeringId);
    if (input.authorizationMethodId) {
      this.assertAuthorizationMethodInput(input.authorizationMethodId);
    }
    if (!input.refreshToken.trim()) throw new Error('oauth_refresh_token_required');
    const refresh = this.integration.protocol.refresh ?? this.integration.protocol.token;
    const refreshResult = await executeOAuthRefreshRequest(
      this.fetchImpl,
      (init) => this.providerRequest(init),
      refresh,
      this.clientId,
      input.refreshToken,
      input.signal,
    );
    const body = refreshResult.body;
    if (!refreshResult.ok) {
      throw new Error(`OAuth refresh failed: ${safeProviderError(body)}`);
    }
    return {
      mode: 'authorizationCodeOAuth',
      status: 'completed',
      provider: this.provider,
      offeringId: this.offeringId,
      deployment: input.deployment,
      credentialId: input.credentialId,
      oauthCredential: oneTimeOAuthCredential(
        body,
        this.now(),
        input.expectedVersion,
        this.integration,
        input.refreshToken,
        this.authorizationMethodId,
      ),
    };
  }

  public async refresh(
    input: ManagedRefreshInput,
    current: ConnectCredentialRecord,
    secret: ProviderSecret,
  ): Promise<ConnectCredentialRecord | undefined> {
    if (this.localSession) throw new Error('Local authorization must be renewed on its host');
    this.assertStoredOffering(current);
    const refreshToken = stringFrom(secret.refreshToken);
    if (!refreshToken) {
      return this.credentialRepository.markReauthRequired({
        webId: input.webId,
        provider: this.provider,
        deployment: input.deployment,
        reason: 'missing_refresh_token',
        credentialId: current.id,
        expectedVersion: current.version,
        auth: input.auth,
      });
    }
    const refresh = this.integration.protocol.refresh ?? this.integration.protocol.token;
    const refreshResult = await executeOAuthRefreshRequest(
      this.fetchImpl,
      (init) => this.providerRequest(init),
      refresh,
      this.clientId,
      refreshToken,
    );
    const body = refreshResult.body;
    if (!refreshResult.ok) {
      return this.credentialRepository.markReauthRequired({
        webId: input.webId,
        provider: this.provider,
        deployment: input.deployment,
        reason: safeProviderError(body),
        credentialId: current.id,
        expectedVersion: current.version,
        auth: input.auth,
      });
    }
    requireStringField(body, 'access_token');
    return this.updateOAuthCredential(input, body, current, secret);
  }

  public async disconnect(input: DisconnectInput): Promise<ConnectCredentialRecord | undefined> {
    if (this.localSession) throw new Error('Local authorization must be revoked on its host');
    this.assertOfferingInput(input.offeringId);
    const current = await this.findOAuthCredential(input);
    if (!current) {
      throw new Error('oauth_credential_not_found');
    }
    return this.credentialRepository.revokeCredential({
      webId: input.webId,
      provider: this.provider,
      deployment: input.deployment,
      credentialId: current.id,
      expectedVersion: current.version,
      auth: input.auth,
    });
  }

  private async localScope(input: ConnectBeginInput | PollDeviceInput): Promise<string> {
    if (!this.localSession || input.deployment !== 'local') throw new Error('Local authorization scope required');
    const scope = await this.localSession.authorize(input);
    if (!scope) throw new Error('Local authorization scope required');
    return scope;
  }

  private async assertLocalAttempt(input: PollDeviceInput, attempt: ConnectAttempt): Promise<void> {
    if (!this.localSession) return;
    if (await this.localScope(input) !== attempt.localAuthorizationScope) {
      throw new GatewayProtocolError('Local authorization scope mismatch', { code: 'service_access_missing', status: 403 });
    }
  }

  private authorizationUrl(
    attempt: ConnectAttempt, challenge: string, redirectUri: string, local?: AuthorizationCodeCallbackContext['local'],
  ): string {
    const url = new URL(this.integration.protocol.authorization.endpoint);
    url.searchParams.set('response_type', this.integration.protocol.authorization.responseType ?? 'code');
    url.searchParams.set('client_id', this.clientId);
    url.searchParams.set('redirect_uri', redirectUri);
    url.searchParams.set('state', attempt.state);
    url.searchParams.set('code_challenge', challenge);
    url.searchParams.set('code_challenge_method', this.integration.protocol.authorization.codeChallengeMethod ?? 'S256');
    const scopes = this.integration.protocol.authorization.scopes ?? [];
    if (scopes.length > 0) {
      url.searchParams.set('scope', scopes.join(' '));
    }
    for (const [key, value] of Object.entries(this.integration.protocol.authorization.extraParams ?? {})) {
      url.searchParams.set(key, value);
    }
    if (local) {
      for (const [key, value] of Object.entries(local.authorizationParameters)) {
        if (!url.searchParams.has(key)) url.searchParams.set(key, value);
      }
      url.searchParams.set('client_id', local.client.id);
      url.searchParams.set('nonce', local.nonce);
      url.searchParams.set('resource', local.resource);
    }
    return url.toString();
  }

  private async exchangeAuthorizationCode(
    code: string,
    codeVerifier: string | undefined,
    context: AuthorizationCodeCallbackContext,
    clientId: string,
  ): Promise<Record<string, unknown>> {
    if (!codeVerifier) {
      throw new Error('Authorization code verifier is missing');
    }
    const endpoint = this.integration.protocol.token.endpoint;
    const init = {
      method: 'POST' as const,
      headers: withProtocolHeaders({ 'Content-Type': 'application/x-www-form-urlencoded' }, this.integration.protocol.token.headers),
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        code_verifier: codeVerifier,
        client_id: clientId,
        redirect_uri: context.redirectUri,
        ...(context.local ? { resource: context.local.resource } : {}),
      }),
    };
    const response = this.localSession
      ? await this.localSession.transport.request({
          ...init, url: endpoint, timeoutMs: this.requestTimeoutMs, redirect: 'error',
        })
      : await this.fetchImpl(endpoint, this.providerRequest(init));
    const body = await safeJson(response);
    if (!response.ok) {
      if (this.localSession) {
        throw new Error(body.error === 'invalid_grant'
          ? 'Authorization code expired or was rejected'
          : 'Authorization code token exchange failed');
      }
      throw new Error(`Authorization code token exchange failed: ${safeProviderError(body)}`);
    }
    return body;
  }

  private async updateOAuthCredential(
    input: ManagedRefreshInput,
    body: Record<string, unknown>,
    current: ConnectCredentialRecord,
    currentSecret: ProviderSecret,
  ): Promise<ConnectCredentialRecord | undefined> {
    const expiresAt = expiresAtFrom(body.expires_in, this.now());
    const nextIdToken = stringFrom(body.id_token) || stringFrom(currentSecret.idToken);
    const secret: ProviderSecret = {
      type: 'deviceCodeOAuth',
      accessToken: stringFrom(body.access_token),
      refreshToken: stringFrom(body.refresh_token) || stringFrom(currentSecret.refreshToken),
      expiresAt: expiresAt?.toISOString(),
      scope: stringFrom(body.scope),
      idToken: nextIdToken,
      accountId: stringFrom(body.account_id)
        || jwtClaim(nextIdToken, this.integration.protocol.accountIdClaim)
        || stringFrom(currentSecret.accountId),
    };
    return this.oauthCredentials.updateOAuthCredential({
      current,
      webId: input.webId,
      deployment: input.deployment,
      secret,
      expiresAt,
      auth: input.auth,
      refreshClaimId: input.refreshClaimId,
      metadata: {
        authoritativeSubject: decodeJwtSubject(nextIdToken),
        authorizationMethodId: this.authorizationMethodId,
      },
    });
  }

  private async findOAuthCredential(input: {
    webId: string;
    deployment: GatewayDeployment;
    credentialId?: string;
    offeringId?: string;
    auth?: AuthContext;
  }): Promise<ConnectCredentialRecord | undefined> {
    const credentials = input.credentialId
      ? [
        await this.credentialRepository.getCredentialById({
          webId: input.webId,
          provider: this.provider,
          deployment: input.deployment,
          credentialId: input.credentialId,
          auth: input.auth,
        }),
      ]
      : await this.credentialRepository.listProviderCredentials({
        webId: input.webId,
        provider: this.provider,
        deployment: input.deployment,
        auth: input.auth,
      });
    return credentials.find((credential) => credential && this.isProviderOAuthCredential(credential));
  }

  private providerRequest(init: RequestInit): RequestInit {
    return {
      ...init,
      redirect: 'error',
      signal: requestTimeoutSignal(this.requestTimeoutMs, init.signal),
    };
  }

  private assertOfferingInput(offeringId: string | undefined): void {
    if (offeringId && normalizeProvider(offeringId) !== normalizeProvider(this.offeringId)) {
      throw new Error('Connect offering mismatch');
    }
  }

  private assertAuthorizationMethodInput(authorizationMethodId: string | undefined): void {
    if (authorizationMethodId && normalizeProvider(authorizationMethodId) !== this.authorizationMethodId) {
      throw new Error('Connect authorization method mismatch');
    }
  }

  private assertAttemptOffering(attempt: ConnectAttempt): void {
    if (attempt.offeringId !== this.offeringId) {
      throw new Error('Connect attempt is bound to a different offering');
    }
    if (attempt.authorizationMethodId !== this.authorizationMethodId) {
      throw new Error('Connect attempt authorization method mismatch');
    }
  }

  private assertStoredOffering(current: ConnectCredentialRecord): void {
    const metadata = metadataFromRowValue(current.metadata) ?? {};
    if ((current.offeringId ?? stringMetadata(metadata, 'offeringId')) !== this.offeringId) {
      throw new Error('oauth_credential_not_found');
    }
  }

  private isProviderOAuthCredential(credential: ConnectCredentialRecord | undefined): credential is ConnectCredentialRecord {
    if (!credential) return false;
    const metadata = metadataFromRowValue(credential.metadata) ?? {};
    return credential.provider === this.provider
      && isOAuthProviderCredential(credential)
      && (credential.offeringId ?? stringMetadata(metadata, 'offeringId')) === this.offeringId;
  }

  private async loadAuthorizationAttempt(input: PollDeviceInput, consumable: true): Promise<ConnectAttempt>;
  private async loadAuthorizationAttempt(input: PollDeviceInput, consumable: false): Promise<ConnectAttempt>;
  private async loadAuthorizationAttempt(input: PollDeviceInput, consumable: boolean): Promise<ConnectAttempt> {
    try {
      return consumable
        ? await this.loadConsumableAttempt(input, 'authorizationCodeOAuth')
        : await this.loadAttemptForStatus(input, 'authorizationCodeOAuth');
    } catch (error) {
      if (isTerminalAttemptError(error)) {
        this.closeCallback(input.attemptId);
      }
      throw error;
    }
  }

  private closeCallback(attemptId: string): void {
    const context = this.callbacks.get(attemptId);
    if (!context) return;
    clearTimeout(context.expiresTimer);
    context.close();
    this.callbacks.delete(attemptId);
  }
}

export class DeepSeekConnectAdapter implements ProviderConnectAdapter {
  public readonly provider = 'deepseek';

  public async begin(input: ConnectBeginInput): Promise<ConnectBeginResult> {
    if (normalizeProvider(input.provider) !== this.provider) {
      throw new Error('Connect provider mismatch');
    }
    return {
      mode: input.requestedMode,
      status: 'unsupported',
      provider: 'deepseek',
      deployment: input.deployment,
      apiKeyManagementSupported: true,
      message: 'DeepSeek does not expose a supported third-party browser Connect flow; use authenticated API key management.',
    };
  }
}

export interface ProviderConnectServiceOptions {
  registry: ProviderRegistry;
  adapters: ProviderConnectAdapter[];
  localSessionImporters?: LocalSessionImportAdapter[];
  credentialRepository?: PodCredentialRepository;
  executionHostCredentialPools?: ExecutionHostCredentialPool[];
  vault?: CredentialVault;
}

export interface ProviderConnectionSummary {
  provider: string;
  status: 'connected' | 'disconnected' | 'reauthRequired';
  authMode?: 'apiKey' | 'deviceCodeOAuth' | 'local';
  accountLabel?: string;
  baseUrl?: string;
  proxyUrl?: string;
  expiresAt?: string;
  reauthRequired?: boolean;
  credentialIri?: string;
  version?: number;
  connect: {
    modes: string[];
    configured: boolean;
    message?: string;
  };
}

export interface AiProviderCredentialSummary {
  id: string;
  provider: string;
  offeringId: string;
  authMode: 'oauth' | 'deviceCode' | 'apiKey' | 'local';
  label?: string;
  enabled: boolean;
  priority: number;
  health: 'healthy' | 'expired' | 'invalid' | 'unknown';
  maskedHint?: string;
  baseUrl?: string;
  proxyUrl?: string;
  expiresAt?: string;
  lastFailureCode?: string;
  lastFailureAt?: string;
  rateLimitResetAt?: string;
  failCount?: number;
  version: number;
  quota?: unknown;
  custody?: 'execution-host';
  /** Nonsecret execution-host identity of the selected connection; absent when not resolved. */
  modelSelectionRef?: string;
  actions?: ReadonlyArray<'test' | 'revoke' | 'reauthorize'>;
}

export interface AiGatewayModelSummary {
  id: string;
  embedding?: boolean;
  provider: string;
  offeringId?: string;
  resourceId?: string;
  displayName?: string;
  custom?: boolean;
  inputModalities?: string[];
  outputModalities?: string[];
  /** Custom models declare their own tokens; catalog models carry the object flags. */
  capabilities?: string[] | ProviderCapabilities;
  /** Token list the client reads first, so custom declarations survive normalisation. */
  custom_capabilities?: string[];
  modalities?: { input?: string[]; output?: string[] };
}

export interface AiProviderPoolSummary {
  id: string;
  name: string;
  status: 'unconfigured' | 'configured' | 'available' | 'attention' | 'unavailable';
  offerings: Array<{
    id: string;
    label: string;
    kind?: string;
    lifecycle: 'active' | 'legacy' | 'unavailable';
    authModes?: string[];
    authorizationMethods?: OfferingAuthorizationMethod[];
    runtimeProviderIds?: string[];
    productLabel: string;
    credentialPrefixHints: string[];
    consoleUrl: string;
    subscriptionUrl: string;
    endpoints: Array<{ protocol: string; baseUrl: string; region?: string }>;
    modelDiscovery: { strategy: string; path: string; endpointProtocol: string };
    quota: { strategy: string; url: string };
    usagePolicyUrl: string;
    region: string;
  }>;
  credentials: AiProviderCredentialSummary[];
  selectedModels: AiGatewayModelSummary[];
}

export interface ProviderOfferingAuthorizationMethodsSummary {
  provider: string;
  offeringId: string;
  authorizationMethods: OfferingAuthorizationMethod[];
  endpoints?: ProviderOfferingEndpointDescriptor[];
}

export interface ProviderCredentialTestModelsService {
  list(input: {
    webId: string;
    deployment: GatewayDeployment;
    provider: string;
    credentialId?: string;
    credentialIri?: string;
    auth?: AuthContext;
  }): Promise<{
    models: Array<{
      id: string;
      displayName?: string;
      capabilities?: string[];
    }>;
    observedAt: string;
  }>;
}

export class ProviderConnectService {
  /** Cloud settings only manage providers this deployment provides. */
  private requireProvidedProvider(deployment: GatewayDeployment, provider: string): void {
    if (!this.registry.isProvidedInDeployment(provider, deployment)) {
      throw new Error('provider_not_available_in_deployment');
    }
  }

  /**
   * Cloud owns the endpoint: a caller may not point a provided provider at its
   * own base URL or proxy. Supplying the provided endpoint verbatim (what the
   * applet does when it fills the offering default) stays valid.
   */
  private assertEndpointIsProvided(input: {
    deployment: GatewayDeployment;
    provider: string;
    baseUrl?: string;
    proxyUrl?: string;
  }): void {
    if (input.deployment !== 'cloud') {
      return;
    }
    const proxyUrl = input.proxyUrl?.trim();
    if (proxyUrl) {
      throw new Error('provider_endpoint_not_configurable_in_cloud');
    }
    const baseUrl = input.baseUrl?.trim();
    if (!baseUrl) {
      return;
    }
    const provided = new Set(this.providedEndpoints(input.provider));
    if (!provided.has(normalizeEndpoint(baseUrl))) {
      throw new Error('provider_endpoint_not_configurable_in_cloud');
    }
  }

  private providedEndpoints(provider: string): string[] {
    const descriptor = this.registry.getProvider(normalizeProvider(provider));
    const product = this.registry.getProduct(normalizeProvider(provider));
    return [
      descriptor?.defaultBaseUrl,
      ...(product?.offerings.flatMap((offering) => offering.endpoints.map((endpoint) => endpoint.baseUrl)) ?? []),
    ].filter((value): value is string => Boolean(value));
  }

  private static readonly localImportLocks = new Map<string, Promise<void>>();
  private readonly registry: ProviderRegistry;
  private readonly credentialRepository?: PodCredentialRepository;
  private readonly executionHostCredentialPools: readonly ExecutionHostCredentialPool[];
  private readonly vault?: CredentialVault;
  private readonly adapters = new Map<string, ProviderConnectAdapter>();
  private readonly localSessionImporters = new Map<string, LocalSessionImportAdapter>();

  public constructor(options: ProviderConnectServiceOptions) {
    this.registry = options.registry;
    this.credentialRepository = options.credentialRepository;
    this.executionHostCredentialPools = options.executionHostCredentialPools ?? [];
    this.vault = options.vault;
    for (const adapter of options.adapters) {
      this.adapters.set(connectAdapterKey(adapter.provider, adapter.offeringId, adapter.mode), adapter);
    }
    for (const importer of options.localSessionImporters ?? []) {
      this.localSessionImporters.set(localSessionImporterKey(importer.provider, importer.offeringId), importer);
    }
  }

  public async begin(input: ConnectBeginInput): Promise<ConnectBeginResult> {
    const descriptor = this.registry.requireProvider(input.provider);
    const offeringId = this.requireConnectOffering(input.provider, input.offeringId, input.requestedMode);
    // Refuse to start an authorization for an offering this build is not admitted
    // to use. Nothing is created or sent when the declaration is unavailable.
    this.assertOfferingAdmitted(input.deployment, input.provider, offeringId);
    if (descriptor.connect?.mode !== input.requestedMode && !this.offeringSupportsConnectMode(input.provider, offeringId, input.requestedMode)) {
      throw new Error('Requested Connect mode does not match provider capability');
    }
    if (descriptor.connect?.configured === false) {
      const message = descriptor.connect.notes?.includes('auth_not_available')
        ? 'auth_not_available'
        : descriptor.connect.notes?.join(' ');
      return {
        mode: descriptor.connect.mode,
        status: 'unsupported',
        provider: normalizeProvider(input.provider),
        offeringId,
        deployment: input.deployment,
        apiKeyManagementSupported: descriptor.connect.apiKeyManagementSupported,
        message,
      };
    }
    this.requireProvidedProvider(input.deployment, input.provider);
    return await this.requireAdapter(input.provider, offeringId, input.requestedMode).begin({
      ...input,
      offeringId,
    });
  }

  public getAuthorizationMethods(): ProviderOfferingAuthorizationMethodsSummary[] {
    return this.registry.listProducts().flatMap((product) => product.offerings.map((offering) => {
      const authorizationMethods = (offering.authorizationMethods ?? []).map((method) => {
        const unavailableReason = this.authorizationMethodUnavailableReason(product.id, offering.id, method);
        const hostOwned = !unavailableReason && method.connectMode === 'authorizationCodeOAuth'
          && this.executionHostCredentialPools.some((pool) =>
            pool.provider === product.id && pool.offeringId === offering.id);
        return metadataWithoutUndefined({
          ...method,
          lifecycle: unavailableReason ? 'unavailable' : method.lifecycle,
          reason: unavailableReason ?? method.reason,
          ...(hostOwned ? { custody: 'execution-host' } : {}),
        }) as unknown as OfferingAuthorizationMethod;
      });
      return {
        provider: product.id,
        offeringId: offering.id,
        authorizationMethods,
        ...(product.id === 'custom' ? {} : {
          endpoints: offering.endpoints.map((endpoint) => ({ ...endpoint })),
        }),
      };
    }));
  }

  public async listProviders(input: {
    webId: string;
    deployment: GatewayDeployment;
    auth?: AuthContext;
  }): Promise<ProviderConnectionSummary[]> {
    // Cloud settings only offer the providers this deployment provides, with the
    // endpoints the catalog names; self-hosted and local-daemon providers are
    // Local-only.
    return Promise.all(this.registry.listProvidedProviders(input.deployment).map(async (descriptor) => {
      const credential = this.credentialRepository?.getCredential
        ? await this.credentialRepository.getCredential({
          ...input,
          provider: descriptor.id,
        })
        : await this.credentialRepository?.getActiveCredential({
          ...input,
          provider: descriptor.id,
        });
      const active = credential?.status === 'active';
      const reauthRequired = active && credential.reauthRequired === true;
      const metadata = metadataFromRowValue(credential?.metadata) ?? {};
      const modes = Array.from(new Set([
        ...descriptor.authModes.filter((mode) => mode !== 'connectUnsupported'),
        ...(descriptor.connect?.apiKeyManagementSupported ? ['apiKey'] : []),
      ]));
      return {
        provider: descriptor.id,
        status: reauthRequired
          ? 'reauthRequired' as const
          : active
            ? 'connected' as const
            : 'disconnected' as const,
        authMode: active ? credential.authMode : undefined,
        accountLabel: active ? credential.accountLabel : undefined,
        baseUrl: active ? stringMetadata(metadata, 'baseUrl') : undefined,
        proxyUrl: active ? redactProviderProxyUrl(stringMetadata(metadata, 'proxyUrl')) : undefined,
        expiresAt: active ? credential.expiresAt?.toISOString() : undefined,
        reauthRequired: reauthRequired || undefined,
        credentialIri: active ? credential.credentialIri : undefined,
        version: active ? credential.version : undefined,
        connect: {
          modes,
          configured: descriptor.connect?.configured !== false,
          message: descriptor.connect?.notes?.join(' ') || undefined,
        },
      };
    }));
  }

  public async listProviderCredentialPools(input: {
    webId: string;
    deployment: GatewayDeployment;
    auth?: AuthContext;
    custody?: 'execution-host';
  }): Promise<AiProviderPoolSummary[]> {
    const providedProducts = this.registry.listProducts()
      .filter((product) => this.registry.isProvidedInDeployment(product.id, input.deployment))
      .filter((product) => !input.custody
        || this.executionHostCredentialPools.some((pool) => pool.provider === product.id));
    return Promise.all(providedProducts.map(async (product) => {
      const runtimeProviders = new Set(product.offerings.flatMap((offering) => offering.runtimeProviderIds));
      const [podRows, hostRows] = await Promise.all([
        input.custody ? [] : Promise.all([...runtimeProviders].map((provider) =>
          this.credentialRepository?.listProviderCredentials({ ...input, provider }) ?? [])),
        Promise.all(this.executionHostCredentialPools.filter((pool) => pool.provider === product.id)
          .map((pool) => pool.list(input))),
      ]);
      const credentials = podRows.flat().filter((row) => !this.executionHostCredentialPoolFor(row.id));
      const publicCredentials = [...credentials.map(publicPoolCredentialSummary), ...hostRows.flat()];
      return {
        id: product.id,
        name: product.label,
        status: aggregateProviderPoolStatus(publicCredentials),
        offerings: product.offerings.map(publicOfferingSummary),
        credentials: publicCredentials,
        selectedModels: selectedModelsFromCredentials(credentials, this.registry),
      };
    }));
  }

  public async createApiKeyCredential(input: {
    webId: string;
    deployment: GatewayDeployment;
    provider: string;
    offeringId?: string;
    apiKey: string;
    label?: string;
    baseUrl?: string;
    proxyUrl?: string;
    priority?: number;
    auth?: AuthContext;
  }): Promise<AiProviderCredentialSummary> {
    if (!this.credentialRepository || !this.vault) {
      throw new Error('credential_pool_not_configured');
    }
    this.requireProvidedProvider(input.deployment, input.provider);
    this.assertEndpointIsProvided({
      deployment: input.deployment,
      provider: input.provider,
      baseUrl: input.baseUrl,
      proxyUrl: input.proxyUrl,
    });
    const provider = normalizeProvider(input.provider);
    const offeringId = requireApiKeyOffering(provider, input.offeringId);
    const proxyUrl = normalizeProviderProxyUrl(input.proxyUrl);
    const { credentialId, credentialIri } = createPoolCredentialLocator(
      input.webId,
      input.deployment,
      provider,
    );
    const encryptedSecret = await this.vault.seal(
      { webId: input.webId },
      credentialIri,
      provider,
      { type: 'apiKey', apiKey: input.apiKey },
    );
    const created = await this.credentialRepository.createCredential({
      id: credentialId,
      credentialIri,
      webId: input.webId,
      provider,
      deployment: input.deployment,
      authMode: 'apiKey',
      encryptedSecret,
      status: 'active',
      accountLabel: input.label,
      offeringId,
      proxyUrl,
      priority: input.priority ?? 100,
      enabled: true,
      health: 'unknown',
      metadata: metadataWithoutUndefined({
        offeringId,
        priority: input.priority ?? 100,
        enabled: true,
        health: 'unknown',
        baseUrl: input.baseUrl,
        proxyUrl,
        maskedHint: maskApiKey(input.apiKey),
      }),
    }, { auth: input.auth });
    return publicPoolCredentialSummary(created);
  }

  public async createLocalCredential(input: {
    webId: string;
    deployment: GatewayDeployment;
    provider: string;
    offeringId?: string;
    label?: string;
    baseUrl?: string;
    priority?: number;
    auth?: AuthContext;
  }): Promise<AiProviderCredentialSummary> {
    if (!this.credentialRepository || !this.vault) throw new Error('credential_pool_not_configured');
    this.requireProvidedProvider(input.deployment, input.provider);
    this.assertEndpointIsProvided({
      deployment: input.deployment,
      provider: input.provider,
      baseUrl: input.baseUrl,
    });
    // The admission check precedes the local-compatibility check below so the
    // caller learns which evidence is missing, not merely that the offering no
    // longer publishes a local mode. Nothing is created and no host file is read.
    this.assertOfferingAdmitted(input.deployment, input.provider, input.offeringId);
    // Import custody is a separate boundary from inference admission: even a
    // later-approved registration cannot adopt another product's session file
    // when the declaration keeps tokens in Xpod's own credential store.
    this.assertSessionImportRegistered(input.deployment, input.provider, input.offeringId);
    const key = JSON.stringify([input.webId, input.deployment, normalizeProvider(input.provider),
      this.requireLocalOffering(normalizeProvider(input.provider), input.offeringId)]);
    const previous = ProviderConnectService.localImportLocks.get(key) ?? Promise.resolve();
    let release!: () => void;
    const pending = new Promise<void>((resolve) => { release = resolve; });
    ProviderConnectService.localImportLocks.set(key, pending);
    await previous;
    try {
      return await this.importLocalCredential(input);
    } finally {
      release();
      if (ProviderConnectService.localImportLocks.get(key) === pending) {
        ProviderConnectService.localImportLocks.delete(key);
      }
    }
  }

  private async importLocalCredential(
    input: Parameters<ProviderConnectService['createLocalCredential']>[0],
  ): Promise<AiProviderCredentialSummary> {
    if (!this.credentialRepository || !this.vault) throw new Error('credential_pool_not_configured');
    const provider = normalizeProvider(input.provider);
    // Nothing is read from a host client and nothing is refreshed here either: the
    // public entry already refused an unadmitted offering before taking the import
    // lock, so a host session cannot be adopted into a session Xpod may not use.
    const offeringId = this.requireLocalOffering(provider, input.offeringId);
    const importer = this.localSessionImporters.get(localSessionImporterKey(provider, offeringId));
    const offering = this.registry.getOffering(provider, offeringId);
    if (offering?.kind === 'oauth-subscription' && !importer) {
      throw new GatewayProtocolError('Local subscription session import is unavailable', {
        code: 'invalid_request',
        status: 400,
        details: { provider, offeringId },
      });
    }
    const imported = await importer?.importSession({ deployment: input.deployment });
    if (imported) {
      const candidates = (await this.credentialRepository.listProviderCredentials({ ...input, provider }))
        .sort((left, right) => (right.expiresAt?.getTime() ?? 0) - (left.expiresAt?.getTime() ?? 0)
          || (right.version ?? 0) - (left.version ?? 0));
      let refreshFailure: Error | undefined;
      for (const existing of candidates) {
        if (existing.status !== 'active' || existing.offeringId !== offeringId) continue;
        let secret: ProviderSecret;
        try {
          secret = await this.vault.open({ webId: input.webId }, existing.credentialIri, provider, existing.encryptedSecret);
        } catch {
          // An unreadable credential cannot establish session identity.
          continue;
        }
        if (!sameImportedSession(provider, secret, imported.secret)) continue;
        const importedExpired = (dateFrom(imported.secret.expiresAt)?.getTime() ?? Infinity) <= Date.now();
        const existingExpiresAt = dateFrom(secret.expiresAt)?.getTime() ?? existing.expiresAt?.getTime() ?? 0;
        const existingIsNewer = existingExpiresAt > (dateFrom(imported.secret.expiresAt)?.getTime() ?? 0);
        const isPreviousImport = typeof secret.importedSessionFingerprint === 'string'
          && secret.importedSessionFingerprint === importedSessionFingerprint(imported.secret);
        let nextSecret: ProviderSecret;
        try {
          nextSecret = await this.refreshImportedSecret(
            importedExpired && (existingIsNewer || isPreviousImport) ? secret : imported.secret,
            { ...input, provider, offeringId, credentialId: existing.id, expectedVersion: existing.version ?? 0 },
          );
        } catch (error) {
          if (!(error instanceof Error) || error.message !== 'local_session_reauth_required') throw error;
          refreshFailure = error;
          continue;
        }
        nextSecret.importedSessionFingerprint = importedSessionFingerprint(imported.secret);
        const health = existing.enabled === false ? 'disabled' : 'healthy';
        const updated = await this.credentialRepository.updateCredential({
          ...input,
          provider,
          credentialId: existing.id,
          expectedVersion: existing.version,
          patch: {
            encryptedSecret: await this.vault.seal(
              { webId: input.webId }, existing.credentialIri, provider, nextSecret,
            ),
            authMode: imported.credentialAuthMode ?? 'local',
            expiresAt: dateFrom(nextSecret.expiresAt),
            scopes: scopeListFromSecret(nextSecret),
            reauthRequired: false,
            health,
            metadata: metadataWithoutUndefined({
              ...imported.metadata,
              ...existing.metadata,
              offeringId,
              accountId: nextSecret.accountId,
              authoritativeSubject: nextSecret.accountSubject,
              health,
            }),
          },
        });
        if (!updated) throw new Error('credential_version_conflict');
        return publicPoolCredentialSummary(updated);
      }
      if (refreshFailure) throw refreshFailure;
    }
    const { credentialId, credentialIri } = createPoolCredentialLocator(
      input.webId,
      input.deployment,
      provider,
    );
    const nextSecret = imported
      ? await this.refreshImportedSecret(imported.secret, {
          ...input, provider, offeringId, credentialId, expectedVersion: 0,
        })
      : { type: 'local' };
    if (imported) nextSecret.importedSessionFingerprint = importedSessionFingerprint(imported.secret);
    const encryptedSecret = await this.vault.seal(
      { webId: input.webId },
      credentialIri,
      provider,
      nextSecret,
    );
    const created = await this.credentialRepository.createCredential({
      id: credentialId,
      credentialIri,
      webId: input.webId,
      provider,
      deployment: input.deployment,
      authMode: imported?.credentialAuthMode ?? 'local',
      encryptedSecret,
      status: 'active',
      accountLabel: imported?.accountLabel ?? input.label ?? 'Local',
      offeringId,
      priority: input.priority ?? 100,
      enabled: true,
      health: 'healthy',
      expiresAt: dateFrom(nextSecret.expiresAt),
      scopes: scopeListFromSecret(nextSecret),
      metadata: metadataWithoutUndefined({
        ...imported?.metadata,
        accountId: nextSecret.accountId,
        authoritativeSubject: nextSecret.accountSubject,
        offeringId,
        priority: input.priority ?? 100,
        enabled: true,
        health: 'healthy',
        baseUrl: input.baseUrl,
      }),
    }, { auth: input.auth });
    return publicPoolCredentialSummary(created);
  }

  private async refreshImportedSecret(
    secret: ProviderSecret,
    input: Omit<CallerOwnedOAuthRefreshInput, 'refreshToken'>,
  ): Promise<ProviderSecret> {
    if ((dateFrom(secret.expiresAt)?.getTime() ?? Infinity) > Date.now()) {
      return { ...secret, ...metadataWithoutUndefined({ ...kimiAccountIdentityHint(input.provider, secret.accessToken) }) };
    }
    return this.refreshCallerOwnedSecret(secret, input);
  }

  /**
   * Exchanges the stored refresh token for a live session. Shared by import-time and use-time
   * renewal; typed reauth failures stay distinguishable so callers can mark the credential.
   */
  private async refreshCallerOwnedSecret(
    secret: ProviderSecret,
    input: Omit<CallerOwnedOAuthRefreshInput, 'refreshToken'>,
  ): Promise<ProviderSecret> {
    if (typeof secret.refreshToken !== 'string' || !secret.refreshToken) {
      throw new Error('local_session_missing_refresh_token');
    }
    let refreshed: ConnectBeginResult;
    try {
      refreshed = await this.refreshCallerOwned({ ...input, refreshToken: secret.refreshToken });
    } catch (error) {
      const message = error instanceof Error ? error.message : '';
      throw new Error(/^OAuth refresh failed: (?:invalid_grant|invalid_token)$/u.test(message)
        ? 'local_session_reauth_required' : 'local_session_refresh_failed');
    }
    if (refreshed.status !== 'completed' || !refreshed.oauthCredential?.accessToken) {
      throw new Error('local_session_refresh_failed');
    }
    const result = { ...secret, ...metadataWithoutUndefined({ ...refreshed.oauthCredential }) };
    if ((dateFrom(result.expiresAt)?.getTime() ?? Infinity) <= Date.now()) {
      throw new Error('local_session_refresh_failed');
    }
    return { ...result, ...metadataWithoutUndefined({ ...kimiAccountIdentityHint(input.provider, result.accessToken) }) };
  }

  /**
   * Shared credential lifecycle recovery, called by the inference path when a stored OAuth session
   * is expired or was just rejected upstream.
   *
   * Renewal re-reads the credential row inside a per-credential lock (concurrent callers
   * coalesce), prefers the declared local session source when the live file still belongs to the
   * same subscriber, falls back to the stored refresh token, and persists to the SAME row through
   * the existing CAS update so user settings survive. API keys and local providers keep the
   * existing path: they report "not renewable" instead of being special-cased by provider id.
   *
   * Returns whether a retry with the now-stored credential is worthwhile.
   */
  public async renewCredential(input: {
    webId: string;
    deployment: GatewayDeployment;
    provider: string;
    credentialId: string;
    observedVersion?: number;
    reason: 'expired' | 'authentication_failed';
    auth?: AuthContext;
    signal?: AbortSignal;
  }): Promise<boolean> {
    input.signal?.throwIfAborted();
    if (!this.credentialRepository || !this.vault) return false;
    const provider = normalizeProvider(input.provider);
    return credentialRenewalLocks.run(JSON.stringify([input.webId, input.credentialId]), input.signal, async () => {
      input.signal?.throwIfAborted();
      const current = await this.credentialRepository!.getCredentialById({
        webId: input.webId,
        provider,
        deployment: input.deployment,
        credentialId: input.credentialId,
        auth: input.auth,
      });
      input.signal?.throwIfAborted();
      // A revoked or deliberately disabled credential must not be renewed back into service.
      if (!current || current.status !== 'active' || current.enabled === false || current.reauthRequired) return false;
      if (current.authMode !== 'deviceCodeOAuth') return false;
      // An offering this build is not admitted to use is never refreshed, so a
      // stored CLI session cannot be kept alive into a paid inference call.
      // A row written before offering metadata existed still resolves to the
      // offering its auth mode belongs to, so the retirement check is not
      // skipped for it.
      this.assertOfferingAdmitted(
        input.deployment,
        provider,
        credentialOfferingId(current) ?? defaultOfferingFor(provider, current.authMode),
      );
      const secret = await this.vault!.open(
        { webId: input.webId },
        current.credentialIri,
        provider,
        current.encryptedSecret,
      );
      input.signal?.throwIfAborted();
      const valid = (dateFrom(secret.expiresAt)?.getTime() ?? Infinity) > Date.now();
      const versionChanged = input.observedVersion !== undefined && current.version !== input.observedVersion;
      if (valid) {
        // A concurrent caller already renewed this exact row: tell the caller to reload and retry.
        if (versionChanged) return true;
        // Nothing to renew for a session that is genuinely still valid.
        if (input.reason === 'expired') return false;
        // `authentication_failed` with a still-"valid" token: fall through and refresh it.
      }
      const offeringId = current.offeringId ?? defaultOfferingFor(provider, current.authMode);
      // Live-file adoption is reserved for credentials proven imported by the existing fingerprint
      // contract. A separately device-authorized grant must use its own refresh token instead of
      // silently inheriting whatever session the host CLI currently holds.
      const imported = typeof secret.importedSessionFingerprint === 'string';
      let next = imported
        ? await this.adoptLiveImportedSession({
            provider,
            offeringId,
            stored: secret,
            storedScopes: current.scopes,
            deployment: input.deployment,
            rejectUnchangedAccessToken: input.reason === 'authentication_failed',
          })
        : undefined;
      input.signal?.throwIfAborted();
      let refreshClaimId: string | undefined;
      if (!next) {
        const query = {
          webId: input.webId, provider, deployment: input.deployment, auth: input.auth,
        };
        const reservation = await this.reserveOAuthRefresh(query, current, secret);
        if (input.signal?.aborted) {
          if (reservation?.claim) {
            await this.credentialRepository!.releaseOAuthRefresh?.(reservation.claim).catch(() => undefined);
          }
          input.signal.throwIfAborted();
        }
        if (!reservation) return false;
        refreshClaimId = reservation.claim?.claimId;
        try {
          next = await this.refreshCallerOwnedSecret(secret, {
            webId: input.webId,
            deployment: input.deployment,
            provider,
            offeringId,
            credentialId: current.id,
            expectedVersion: current.version ?? 0,
            auth: input.auth,
            ...(input.signal ? { signal: input.signal } : {}),
          });
        } catch (error) {
          if (!(error instanceof Error) || error.message !== 'local_session_reauth_required') {
            if (refreshClaimId) await this.flagUnsettledRefresh(query, current);
            input.signal?.throwIfAborted();
            return false;
          }
          await this.credentialRepository!.markReauthRequired({
            webId: input.webId,
            provider,
            deployment: input.deployment,
            reason: 'invalid_grant',
            credentialId: current.id,
            expectedVersion: current.version,
            auth: input.auth,
          });
          input.signal?.throwIfAborted();
          throw new GatewayProtocolError('Provider session requires re-authorization', {
            code: 'credential_unavailable',
            status: 401,
            details: { provider, credentialId: current.id, reauthRequired: true },
          });
        }
      }
      // The provider may already have rotated the token. Persist the returned
      // result even if the inference caller has since disconnected.
      const stillRejected = input.reason === 'authentication_failed' && next.accessToken === secret.accessToken;
      if (stillRejected && !refreshClaimId) return false;
      const health = stillRejected ? 'reauthRequired' : current.health === 'disabled' ? 'disabled' : 'healthy';
      try {
        const updated = await this.credentialRepository!.updateCredential({
          webId: input.webId,
          provider,
          deployment: input.deployment,
          credentialId: current.id,
          expectedVersion: current.version,
          refreshClaimId,
          auth: input.auth,
          patch: {
            encryptedSecret: await this.vault!.seal(
              { webId: input.webId }, current.credentialIri, provider, next,
            ),
            expiresAt: dateFrom(next.expiresAt),
            scopes: scopeListFromSecret(next),
            reauthRequired: stillRejected,
            health,
            metadata: metadataWithoutUndefined({
              ...current.metadata,
              accountId: next.accountId,
              authoritativeSubject: next.accountSubject,
              offeringId,
              health,
            }),
          },
        });
        if (!updated && refreshClaimId) await this.flagUnsettledRefresh(input, current);
        return Boolean(updated) && !stillRejected;
      } catch (error) {
        if (refreshClaimId) await this.flagUnsettledRefresh(input, current);
        throw error;
      }
    });
  }

  /**
   * On-demand re-read of the declared local session source for an imported credential: the CLI
   * that owns the file may have rotated it since import. The live session is adopted only when it
   * is unexpired, still belongs to the same subscriber, and does not narrow the granted scopes the
   * stored credential relies on.
   */
  private async adoptLiveImportedSession(input: {
    provider: string;
    offeringId?: string;
    stored: ProviderSecret;
    storedScopes?: string[];
    deployment: GatewayDeployment;
    rejectUnchangedAccessToken?: boolean;
  }): Promise<ProviderSecret | undefined> {
    if (!input.offeringId) return undefined;
    const binding = subscriptionAuthorizationBinding(input.provider, input.offeringId);
    if (binding?.admission
      && !subscriptionSessionImportAdmitted(binding, input.deployment === 'cloud' ? 'cloud' : 'local')) {
      // A registered importer is not sufficient: the declaration's custody
      // boundary decides, so an unregistered host file is never re-read even if
      // an alternative composition installed an adapter for it.
      return undefined;
    }
    const importer = this.localSessionImporters.get(localSessionImporterKey(input.provider, input.offeringId));
    if (!importer) return undefined;
    let imported: LocalSessionImportResult;
    try {
      imported = await importer.importSession({ deployment: input.deployment });
    } catch {
      // A missing or unreadable live file must not block the stored refresh token.
      return undefined;
    }
    if ((dateFrom(imported.secret.expiresAt)?.getTime() ?? 0) <= Date.now()) return undefined;
    // Re-reading a file that still holds the token the provider just rejected is not a renewal;
    // the caller must fall back to the declared refresh token instead.
    if (input.rejectUnchangedAccessToken && imported.secret.accessToken === input.stored.accessToken) {
      return undefined;
    }
    if (!sameImportedSession(input.provider, input.stored, imported.secret)) return undefined;
    const liveScopes = scopeListFromSecret(imported.secret);
    if (input.storedScopes?.length
      && !input.storedScopes.every((scope) => liveScopes?.includes(scope))) return undefined;
    return {
      ...imported.secret,
      importedSessionFingerprint: importedSessionFingerprint(imported.secret),
    };
  }

  public async updateCredential(input: ProviderCredentialQuery & {
    credentialId: string;
    expectedVersion: number;
    patch: {
      offeringId?: string;
      apiKey?: string;
      label?: string;
      enabled?: boolean;
      priority?: number;
      baseUrl?: string;
      proxyUrl?: string;
    };
  }): Promise<AiProviderCredentialSummary | undefined> {
    this.requireProvidedProvider(input.deployment, input.provider);
    const host = this.executionHostCredentialPoolFor(input.credentialId);
    if (host) {
      if (host.provider !== normalizeProvider(input.provider) || !await host.resolve(input)) return undefined;
      throw new GatewayProtocolError('This connection does not support those settings', {
        code: 'invalid_request', status: 400,
      });
    }
    this.assertEndpointIsProvided({
      deployment: input.deployment,
      provider: input.provider,
      baseUrl: input.patch.baseUrl,
      proxyUrl: input.patch.proxyUrl,
    });
    if (!this.credentialRepository) {
      throw new Error('credential_pool_not_configured');
    }
    const existing = await this.credentialRepository.getCredentialById(input);
    if (!existing) return undefined;
    if (input.expectedVersion !== (existing.version ?? 0)) throw new Error('credential_version_conflict');
    if (input.patch.offeringId !== undefined && existing.authMode !== 'apiKey') {
      throw new Error('credential_auth_mode_mismatch');
    }
    const offeringId = input.patch.offeringId === undefined ? undefined
      : requireApiKeyOffering(input.provider, input.patch.offeringId);
    const provider = normalizeProvider(input.provider) as AiConnectionsProvider;
    const previousOfferingId = credentialOfferingId(existing) ?? '';
    if (offeringId && !canChangeCredentialOffering(provider, previousOfferingId, offeringId)) {
      throw new GatewayProtocolError('Credential offering transition is not declared', { code: 'invalid_request', status: 400 });
    }
    // A declared transition carries the stored secret to the target's authority. It is
    // only allowed when the credential already addresses exactly that authority and
    // path, and when the request does not move it somewhere else in the same edit.
    const migrationEndpoint = offeringId && offeringId !== previousOfferingId
      ? credentialMigrationEndpoint(provider, previousOfferingId, offeringId)
      : undefined;
    if (migrationEndpoint && !isCredentialMigrationEndpoint(
      input.patch.baseUrl ?? stringMetadata(metadataFromRowValue(existing.metadata) ?? {}, 'baseUrl'),
      migrationEndpoint,
    )) {
      throw new GatewayProtocolError('Credential endpoint does not match the declared offering endpoint', {
        code: 'invalid_request',
        status: 400,
      });
    }
    const replacingKey = Object.prototype.hasOwnProperty.call(input.patch, 'apiKey');
    let replacement: Partial<ConnectCredentialRecord> = {};
    if (replacingKey) {
      if (typeof input.patch.apiKey !== 'string' || !input.patch.apiKey.trim()) throw new Error('invalid_api_key');
      if (existing.authMode !== 'apiKey') throw new Error('credential_auth_mode_mismatch');
      if (!this.vault) throw new Error('credential_pool_not_configured');
      replacement = {
        encryptedSecret: await this.vault.seal({ webId: input.webId }, existing.credentialIri, existing.provider,
          { type: 'apiKey', apiKey: input.patch.apiKey.trim() }),
        reauthRequired: false, failCount: 0, lastFailureCode: undefined,
        lastFailureAt: undefined, rateLimitResetAt: undefined,
        health: (input.patch.enabled ?? existing.enabled) === false ? 'disabled' : 'unknown',
      };
    }
    const metadata = metadataFromRowValue(existing.metadata) ?? {};
    const updated = await this.credentialRepository.updateCredential({
      ...input,
      patch: { ...metadataWithoutUndefined({
        offeringId,
        accountLabel: input.patch.label,
        enabled: input.patch.enabled,
        priority: input.patch.priority,
        proxyUrl: input.patch.proxyUrl === undefined
          ? undefined
          : normalizeProviderProxyUrl(input.patch.proxyUrl),
        health: input.patch.enabled === false ? 'disabled' : undefined,
        metadata: metadataWithoutUndefined({
          ...metadata,
          ...(offeringId ? { offeringId } : {}),
          baseUrl: input.patch.baseUrl ?? metadata.baseUrl,
          proxyUrl: input.patch.proxyUrl === undefined
            ? metadata.proxyUrl
            : normalizeProviderProxyUrl(input.patch.proxyUrl),
          priority: input.patch.priority ?? metadata.priority,
          enabled: input.patch.enabled ?? metadata.enabled,
          health: replacingKey ? replacement.health : input.patch.enabled === false ? 'disabled' : metadata.health,
          ...(replacingKey ? { maskedHint: maskApiKey(input.patch.apiKey!.trim()) } : {}),
        }),
      }), ...replacement },
    });
    return updated ? publicPoolCredentialSummary(updated) : undefined;
  }

  public async revokeCredential(input: ProviderCredentialQuery & {
    credentialId: string;
  }): Promise<AiProviderCredentialSummary | undefined> {
    const host = this.executionHostCredentialPoolFor(input.credentialId);
    if (host) {
      return host.provider === normalizeProvider(input.provider) ? host.revoke(input) : undefined;
    }
    if (!this.credentialRepository) {
      throw new Error('credential_pool_not_configured');
    }
    const revoked = await this.credentialRepository.revokeCredential(input);
    return revoked ? publicPoolCredentialSummary(revoked) : undefined;
  }

  public async testCredential(input: ProviderCredentialQuery & {
    credentialId?: string;
    apiKey?: string;
    modelsService?: ProviderCredentialTestModelsService;
  }): Promise<{
    status: 'ok';
    checkedAt: string;
    models: Array<{ id: string; displayName?: string; capabilities?: string[] }>;
  }> {
    if (input.apiKey) {
      throw new Error('credential_test_requires_credential_id');
    }
    if (!input.credentialId) {
      throw new Error('credential_not_found');
    }
    if (!input.modelsService) {
      throw new Error('models_probe_not_configured');
    }
    const host = this.executionHostCredentialPoolFor(input.credentialId);
    if (host) {
      if (host.provider !== normalizeProvider(input.provider)
        || !(await host.resolve({ ...input, credentialId: input.credentialId }))?.enabled) {
        throw new Error('credential_not_found');
      }
      return providerCredentialTestResult(await input.modelsService.list({
        webId: input.webId, deployment: input.deployment, provider: input.provider,
        auth: input.auth, credentialId: input.credentialId,
      }));
    }
    if (!this.credentialRepository) {
      throw new Error('credential_pool_not_configured');
    }
    const credential = await this.credentialRepository.getCredentialById({
      ...input,
      credentialId: input.credentialId,
    });
    if (!credential) {
      throw new Error('credential_not_found');
    }
    let result: Awaited<ReturnType<ProviderCredentialTestModelsService['list']>>;
    try {
      result = await input.modelsService.list({
        webId: input.webId,
        deployment: input.deployment,
        provider: input.provider,
        credentialIri: credential.credentialIri,
        ...(input.auth ? { auth: input.auth } : {}),
      });
    } catch (error) {
      await this.markCredentialHealth({ ...input, credentialId: input.credentialId }, credential, 'invalid');
      throw error;
    }
    await this.markCredentialHealth({ ...input, credentialId: input.credentialId }, credential, 'healthy');
    return providerCredentialTestResult(result);
  }

  private executionHostCredentialPoolFor(credentialId: string): ExecutionHostCredentialPool | undefined {
    return this.executionHostCredentialPools.find((pool) => pool.recognizes(credentialId));
  }

  private async markCredentialHealth(
    input: ProviderCredentialQuery & { credentialId: string },
    credential: ConnectCredentialRecord,
    health: 'healthy' | 'invalid',
  ): Promise<void> {
    const metadata = metadataFromRowValue(credential.metadata) ?? {};
    await this.credentialRepository?.updateCredential({
      ...input,
      credentialId: credential.id,
      expectedVersion: credential.version,
      patch: {
        health,
        metadata: metadataWithoutUndefined({
          ...metadata,
          health,
        }),
      },
    });
  }

  private requireLocalOffering(provider: string, offeringId: string | undefined): string {
    const resolvedOfferingId = offeringId ?? defaultOfferingFor(provider, 'local');
    const offering = resolvedOfferingId
      ? this.registry.getOffering(provider, resolvedOfferingId)
      : undefined;
    if (!resolvedOfferingId || !offering?.authModes.includes('local') || offering.lifecycle === 'unavailable') {
      throw new GatewayProtocolError('Provider offering is not compatible with local credentials', {
        code: 'invalid_request',
        status: 400,
        details: { provider, ...(offeringId ? { offeringId } : {}) },
      });
    }
    return offering.id;
  }

  public completeApiKey(input: CompleteApiKeyInput): Promise<ConnectBeginResult> {
    this.requireProvidedProvider(input.deployment, input.provider);
    this.assertEndpointIsProvided({
      deployment: input.deployment,
      provider: input.provider,
      baseUrl: input.baseUrl,
    });
    const adapter = this.requireAdapter(input.provider, input.offeringId, 'browserAssistedApiKey');
    if (!adapter.completeApiKey) {
      throw new Error('Provider does not support API key Connect completion');
    }
    return adapter.completeApiKey(input);
  }

  public async pollDevice(input: PollDeviceInput): Promise<ConnectBeginResult> {
    if (input.mode) {
      const adapter = this.requireAdapter(input.provider, input.offeringId, input.mode);
      if (!adapter.pollDevice) {
        throw new Error('Provider does not support OAuth polling');
      }
      return adapter.pollDevice(input);
    }
    return this.runAttemptOperation(input, 'pollDevice', 'Provider does not support OAuth polling');
  }

  public async status(input: PollDeviceInput): Promise<ConnectBeginResult> {
    const adapter = await this.requireAdapterForAttemptStatus(input);
    if (!adapter.status) {
      throw new Error('Provider does not support Connect status');
    }
    return adapter.status(input);
  }

  public refresh(input: RefreshInput): Promise<ConnectCredentialRecord | undefined> {
    return this.refreshWithRetry(input, 2);
  }

  public async refreshCallerOwned(input: CallerOwnedOAuthRefreshInput): Promise<ConnectBeginResult> {
    this.assertOfferingAdmitted(input.deployment, input.provider, input.offeringId);
    const adapter = this.requireOAuthRefreshAdapter(input, 'refreshCallerOwned');
    if (!adapter.refreshCallerOwned) {
      throw new Error('Provider does not support caller-owned OAuth refresh');
    }
    return adapter.refreshCallerOwned(input);
  }

  private async refreshWithRetry(
    input: RefreshInput,
    remainingAttempts: number,
  ): Promise<ConnectCredentialRecord | undefined> {
    if (!this.credentialRepository || !this.vault) {
      throw new Error('CredentialVault and PodCredentialRepository are required for provider refresh');
    }
    const current = await this.getRefreshCredential(input);
    if (!current) {
      throw new Error('oauth_credential_not_found');
    }
    this.assertOfferingAdmitted(
      input.deployment,
      normalizeProvider(input.provider),
      credentialOfferingId(current) ?? defaultOfferingFor(normalizeProvider(input.provider), current.authMode),
    );
    const adapter = this.requireOAuthRefreshAdapter(input, 'refresh', current);
    if (!adapter.refresh) {
      throw new Error('Provider does not support refresh');
    }
    const secret = await this.vault.open(
      { webId: input.webId },
      current.credentialIri,
      normalizeProvider(input.provider),
      current.encryptedSecret,
    );
    const reservation = await this.reserveOAuthRefresh(input, current, secret);
    if (!reservation) {
      const latest = await this.getRefreshCredential(input);
      if (latest && latest.version !== current.version && !latest.reauthRequired) return latest;
      throw new GatewayProtocolError('Provider refresh is already claimed or requires re-authorization', {
        code: 'credential_unavailable', status: 409,
      });
    }
    const refreshClaimId = reservation.claim?.claimId;
    try {
      const refreshed = await adapter.refresh({ ...input, refreshClaimId }, current, secret);
      if (!refreshed && refreshClaimId) await this.flagUnsettledRefresh(input, current);
      return refreshed;
    } catch (error) {
      if (refreshClaimId) {
        await this.flagUnsettledRefresh(input, current);
      } else if (remainingAttempts > 0 && isVersionConflict(error)) {
        const latest = await this.getRefreshCredential(input);
        if (latest && latest.version !== current.version && !latest.reauthRequired) {
          return latest;
        }
        return this.refreshWithRetry(input, remainingAttempts - 1);
      }
      throw error;
    }
  }

  private async reserveOAuthRefresh(
    input: ProviderCredentialQuery,
    current: ConnectCredentialRecord,
    secret: ProviderSecret,
  ): Promise<{ claim?: OAuthRefreshClaimTarget } | undefined> {
    const refreshToken = stringFrom(secret.refreshToken);
    if (!this.credentialRepository?.claimOAuthRefresh || !refreshToken) return {};
    const claim = createStoredOAuthRefreshClaim(input, current, refreshToken);
    return await this.credentialRepository.claimOAuthRefresh(claim) ? { claim } : undefined;
  }

  private async flagUnsettledRefresh(input: ProviderCredentialQuery, current: ConnectCredentialRecord): Promise<void> {
    await this.credentialRepository?.markReauthRequired({
      ...input,
      credentialId: current.id,
      expectedVersion: current.version,
      reason: 'refresh_outcome_unknown',
    }).catch(() => undefined);
  }

  public async disconnect(input: DisconnectInput): Promise<ConnectCredentialRecord | undefined> {
    const adapter = await this.requireAdapterForDisconnect(input);
    if (!adapter.disconnect) {
      throw new Error('Provider does not support disconnect');
    }
    return adapter.disconnect({
      ...input,
      offeringId: input.offeringId ?? adapter.offeringId,
    });
  }

  public async cancel(input: PollDeviceInput): Promise<ConnectBeginResult> {
    if (input.mode) {
      const adapter = this.requireAdapter(input.provider, input.offeringId, input.mode);
      if (!adapter.cancel) {
        throw new Error('Provider does not support Connect cancellation');
      }
      return adapter.cancel(input);
    }
    return this.runAttemptOperation(input, 'cancel', 'Provider does not support Connect cancellation');
  }

  private async runAttemptOperation(
    input: PollDeviceInput,
    operation: 'pollDevice' | 'cancel',
    unsupportedMessage: string,
  ): Promise<ConnectBeginResult> {
    const candidates = this.findAdapterCandidates(input.provider, input.offeringId).filter((adapter) => adapter[operation]);
    let deferredError: unknown;
    for (const adapter of candidates) {
      try {
        return await adapter[operation]!(input);
      } catch (error) {
        if (!isAttemptBindingError(error)) {
          throw error;
        }
        deferredError ??= error;
      }
    }
    if (deferredError) throw deferredError;
    throw new Error(unsupportedMessage);
  }

  private requireOAuthRefreshAdapter(
    input: RefreshInput & { authorizationMethodId?: string },
    operation: 'refresh' | 'refreshCallerOwned',
    current?: ConnectCredentialRecord,
  ): ProviderConnectAdapter {
    if (input.mode) {
      return this.requireAdapter(input.provider, input.offeringId, input.mode);
    }
    const authorizationMethodId = input.authorizationMethodId ?? credentialAuthorizationMethodId(current);
    if (authorizationMethodId) {
      const adapter = this.findAdapterCandidates(input.provider, input.offeringId)
        .find((candidate) => candidate[operation] && candidate.authorizationMethodId === authorizationMethodId);
      if (adapter) return adapter;
    }
    if (operation === 'refreshCallerOwned' || current?.authMode === 'deviceCodeOAuth') {
      return this.requireAdapter(input.provider, input.offeringId ?? credentialOfferingId(current), 'deviceCodeOAuth');
    }
    const candidates = this.findAdapterCandidates(input.provider, input.offeringId)
      .filter((adapter) => adapter[operation] && (adapter.mode === 'deviceCodeOAuth' || adapter.mode === 'authorizationCodeOAuth'));
    if (candidates.length === 1) {
      return candidates[0];
    }
    return this.requireAdapter(input.provider, input.offeringId, 'deviceCodeOAuth');
  }

  private async getRefreshCredential(input: RefreshInput): Promise<ConnectCredentialRecord | undefined> {
    if (!this.credentialRepository) {
      return undefined;
    }
    const credential = input.credentialId
      ? await this.credentialRepository.getCredentialById({
        ...input,
        credentialId: input.credentialId,
      })
      : (await this.credentialRepository.listProviderCredentials(input))
        .find((record) => isOAuthProviderCredential(record, input.offeringId));
    return credential && isOAuthProviderCredential(credential, input.offeringId) ? credential : undefined;
  }

  private requireAdapter(provider: string, offeringId?: string, mode?: ConnectMode): ProviderConnectAdapter {
    const adapter = this.findAdapter(provider, offeringId, mode);
    if (!adapter) {
      throw new Error(`No Connect adapter registered for ${provider}`);
    }
    return adapter;
  }

  private async requireAdapterForAttemptStatus(input: PollDeviceInput): Promise<ProviderConnectAdapter> {
    const candidates = this.findAdapterCandidates(input.provider, input.offeringId).filter((adapter) => adapter.status);
    let deferredError: unknown;
    for (const adapter of candidates) {
      try {
        await adapter.status!(input);
        return adapter;
      } catch (error) {
        if (!isAttemptBindingError(error)) {
          throw error;
        }
        deferredError ??= error;
      }
    }
    if (deferredError) throw deferredError;
    throw new Error(`No Connect adapter registered for ${input.provider}`);
  }

  private async requireAdapterForDisconnect(input: DisconnectInput): Promise<ProviderConnectAdapter> {
    if (input.credentialId && this.credentialRepository) {
      const credential = await this.credentialRepository.getCredentialById({
        webId: input.webId,
        provider: normalizeProvider(input.provider),
        deployment: input.deployment,
        credentialId: input.credentialId,
        auth: input.auth,
      });
      if (credential) {
        const mode = credential.authMode === 'apiKey'
          ? 'browserAssistedApiKey'
          : credential.authMode === 'deviceCodeOAuth'
            ? 'deviceCodeOAuth'
            : undefined;
        return this.requireAdapter(input.provider, input.offeringId ?? credentialOfferingId(credential), mode);
      }
    }
    return this.requireAdapter(input.provider, input.offeringId);
  }

  private findAdapter(provider: string, offeringId?: string, mode?: ConnectMode): ProviderConnectAdapter | undefined {
    const exact = this.adapters.get(connectAdapterKey(provider, offeringId, mode));
    if (exact) return exact;
    const candidates = this.findAdapterCandidates(provider, offeringId, mode);
    return candidates.length === 1 ? candidates[0] : undefined;
  }

  private findAdapterCandidates(provider: string, offeringId?: string, mode?: ConnectMode): ProviderConnectAdapter[] {
    const normalizedProvider = normalizeProvider(provider);
    const normalizedOffering = offeringId ? normalizeProvider(offeringId) : undefined;
    return [...this.adapters.values()].filter((adapter) => {
      if (normalizeProvider(adapter.provider) !== normalizedProvider) return false;
      if (mode && adapter.mode && adapter.mode !== mode) return false;
      if ((mode === 'deviceCodeOAuth' || mode === 'authorizationCodeOAuth') && !adapter.mode) return false;
      if (!normalizedOffering) return true;
      if (normalizeProvider(adapter.offeringId ?? '') === normalizedOffering) return true;
      return !adapter.offeringId
        && (!adapter.mode || adapter.mode === 'browserAssistedApiKey')
        && (mode === undefined || mode === 'browserAssistedApiKey');
    });
  }

  private requireConnectOffering(provider: string, offeringId: string | undefined, mode: ConnectMode): string | undefined {
    if (offeringId) return offeringId;
    const product = this.registry.getProduct(provider);
    const candidates = product?.offerings.filter((offering) => this.offeringSupportsConnectMode(provider, offering.id, mode)) ?? [];
    return candidates.length === 1 ? candidates[0].id : undefined;
  }

  private offeringSupportsConnectMode(provider: string, offeringId: string | undefined, mode: ConnectMode): boolean {
    if (!offeringId) return false;
    const offering = this.registry.getOffering(provider, offeringId);
    return Boolean(offering?.authorizationMethods?.some((method) =>
      method.connectMode === mode && method.lifecycle === 'active'));
  }

  /**
   * Program-side subscription admission, applied at every entry point that could
   * create, refresh, or import a session. Offerings without a declaration are
   * ordinary API-key/local paths and keep their existing behavior.
   */
  private assertOfferingAdmitted(
    deployment: GatewayDeployment,
    provider: string,
    offeringId: string | undefined,
    workload?: 'interactive' | 'index',
  ): void {
    if (!offeringId) return;
    const decision = subscriptionAdmissionFor({
      provider,
      offeringId,
      deployment: deployment === 'cloud' ? 'cloud' : 'local',
      ...(workload ? { workload } : {}),
    });
    if (!decision || decision.status === 'admitted') return;
    throw new GatewayProtocolError(
      decision.reason ?? 'Subscription offering is not admitted',
      {
        code: 'invalid_request',
        status: 403,
        details: {
          provider: normalizeProvider(provider),
          offeringId,
          reason: decision.code,
        },
      },
    );
  }

  /**
   * Whether an offering's declaration allows adopting a host client's session
   * file. Offerings without a declaration are existing, independently supported
   * import paths (Kimi's Token Plan) and keep their behavior; a declared offering
   * must explicitly register `local-session-import` under host custody, so a
   * future inference grant alone never turns host import on.
   */
  private assertSessionImportRegistered(
    deployment: GatewayDeployment,
    provider: string,
    offeringId: string | undefined,
  ): void {
    const resolvedOfferingId = offeringId ?? defaultOfferingFor(provider, 'local');
    if (!resolvedOfferingId) return;
    const binding = subscriptionAuthorizationBinding(provider, resolvedOfferingId);
    if (!binding?.admission) return;
    if (subscriptionSessionImportAdmitted(binding, deployment === 'cloud' ? 'cloud' : 'local')) return;
    throw new GatewayProtocolError(
      'Local session import is not part of this offering\'s token custody',
      {
        code: 'invalid_request',
        status: 403,
        details: {
          provider: normalizeProvider(provider),
          offeringId: resolvedOfferingId,
          reason: 'host_session_custody_unavailable',
        },
      },
    );
  }

  private authorizationMethodUnavailableReason(
    provider: string,
    offeringId: string,
    method: OfferingAuthorizationMethod,
  ): string | undefined {
    if (method.lifecycle === 'unavailable') {
      return method.reason ?? 'authorization_method_unavailable';
    }
    if (method.connectMode && !this.findAdapter(provider, offeringId, method.connectMode)) {
      return 'authorization_adapter_unavailable';
    }
    if (method.id === 'local-session-import' && !this.localSessionImporters.has(localSessionImporterKey(provider, offeringId))) {
      return 'local_session_importer_unavailable';
    }
    return undefined;
  }
}

function token(randomBytes: (bytes: number) => Buffer): string {
  return randomBytes(32).toString('base64url');
}

function publicOfferingSummary(offering: {
  id: string;
  label: string;
  kind?: string;
  lifecycle: 'active' | 'legacy' | 'unavailable';
  authModes?: string[];
  authorizationMethods?: OfferingAuthorizationMethod[];
  runtimeProviderIds?: string[];
  productLabel: string;
  credentialPrefixHints: string[];
  consoleUrl: string;
  subscriptionUrl: string;
  endpoints: Array<{ protocol: string; baseUrl: string; region?: string }>;
  modelDiscovery: { strategy: string; path: string; endpointProtocol: string };
  quota: { strategy: string; url: string };
  usagePolicyUrl: string;
  region: string;
}): AiProviderPoolSummary['offerings'][number] {
  return metadataWithoutUndefined({
    id: offering.id,
    label: offering.label,
    kind: offering.kind,
    lifecycle: offering.lifecycle,
    authModes: offering.authModes,
    authorizationMethods: offering.authorizationMethods,
    runtimeProviderIds: offering.runtimeProviderIds,
    productLabel: offering.productLabel,
    credentialPrefixHints: offering.credentialPrefixHints,
    consoleUrl: offering.consoleUrl,
    subscriptionUrl: offering.subscriptionUrl,
    endpoints: offering.endpoints,
    modelDiscovery: offering.modelDiscovery,
    quota: offering.quota,
    usagePolicyUrl: offering.usagePolicyUrl,
    region: offering.region,
  }) as AiProviderPoolSummary['offerings'][number];
}

function publicPoolCredentialSummary(record: ConnectCredentialRecord): AiProviderCredentialSummary {
  const metadata = metadataFromRowValue(record.metadata) ?? {};
  return metadataWithoutUndefined({
    id: record.id,
    provider: normalizeProvider(record.provider),
    offeringId: record.offeringId ?? stringMetadata(metadata, 'offeringId') ?? defaultOfferingFor(record.provider, record.authMode) ?? 'api-platform',
    authMode: publicAuthMode(record.authMode),
    label: record.accountLabel,
    enabled: record.enabled ?? booleanMetadata(metadata, 'enabled') ?? record.status === 'active',
    priority: record.priority ?? numberMetadata(metadata, 'priority') ?? 100,
    health: publicCredentialHealth(record),
    maskedHint: stringMetadata(metadata, 'maskedHint'),
    baseUrl: stringMetadata(metadata, 'baseUrl'),
    proxyUrl: redactProviderProxyUrl(record.proxyUrl ?? stringMetadata(metadata, 'proxyUrl')),
    expiresAt: record.expiresAt?.toISOString(),
    lastFailureCode: record.lastFailureCode,
    lastFailureAt: record.lastFailureAt?.toISOString(),
    rateLimitResetAt: record.rateLimitResetAt?.toISOString(),
    failCount: record.failCount,
    version: record.version ?? 0,
    quota: metadata.quota ?? metadata.quotaStatus,
  }) as unknown as AiProviderCredentialSummary;
}

function providerCredentialTestResult(result: Awaited<ReturnType<ProviderCredentialTestModelsService['list']>>) {
  return {
    status: 'ok' as const,
    checkedAt: result.observedAt,
    models: result.models.map((model) => ({
      id: model.id,
      ...(model.displayName ? { displayName: model.displayName } : {}),
      ...(model.capabilities ? { capabilities: model.capabilities } : {}),
    })),
  };
}

function publicAuthMode(authMode: ConnectCredentialRecord['authMode']): AiProviderCredentialSummary['authMode'] {
  return authMode === 'deviceCodeOAuth' ? 'deviceCode' : authMode;
}

function isOAuthProviderCredential(record: ConnectCredentialRecord, offeringId?: string): boolean {
  return record.status === 'active'
    && record.authMode === 'deviceCodeOAuth'
    && (!offeringId || credentialOfferingId(record) === offeringId);
}

function credentialOfferingId(record: ConnectCredentialRecord | undefined): string | undefined {
  if (!record) return undefined;
  const metadata = metadataFromRowValue(record.metadata) ?? {};
  return record.offeringId ?? stringMetadata(metadata, 'offeringId');
}

function credentialAuthorizationMethodId(record: ConnectCredentialRecord | undefined): string | undefined {
  if (!record) return undefined;
  const metadata = metadataFromRowValue(record.metadata) ?? {};
  return stringMetadata(metadata, 'authorizationMethodId');
}

function publicCredentialHealth(record: ConnectCredentialRecord): AiProviderCredentialSummary['health'] {
  const metadata = metadataFromRowValue(record.metadata) ?? {};
  const health = record.health ?? stringMetadata(metadata, 'health');
  if (record.reauthRequired || health === 'reauthRequired') {
    return 'expired';
  }
  if (health === 'healthy') {
    return 'healthy';
  }
  if (health === 'error' || health === 'invalid') {
    return 'invalid';
  }
  if (health === 'unknown') {
    return 'unknown';
  }
  if (record.status === 'revoked' || health === 'disabled') {
    return 'unknown';
  }
  return record.status === 'active' ? 'healthy' : 'unknown';
}

function aggregateProviderPoolStatus(credentials: AiProviderCredentialSummary[]): AiProviderPoolSummary['status'] {
  if (credentials.length === 0) {
    return 'unconfigured';
  }
  if (credentials.some((credential) => credential.enabled && credential.health === 'healthy')) {
    return 'available';
  }
  if (credentials.some((credential) => credential.health === 'expired' || credential.health === 'invalid')) {
    return 'attention';
  }
  return 'configured';
}

/**
 * Display names of the models a credential picked, keyed by model id.
 *
 * A model may be listed once per credential, so the first name the Pod stored
 * for an id wins; a model without a stored name is simply absent and the caller
 * falls back to the catalog.
 */
function modelNamesFromSelectedModels(
  selectedModels: AiGatewayModelSummary[] | undefined,
): Record<string, string> | undefined {
  if (!selectedModels?.length) {
    return undefined;
  }
  const names: Record<string, string> = {};
  for (const model of selectedModels) {
    const name = model.displayName?.trim();
    if (name && names[model.id] === undefined) {
      names[model.id] = name;
    }
  }
  return Object.keys(names).length > 0 ? names : undefined;
}

function selectedModelsFromCredentials(
  credentials: ConnectCredentialRecord[],
  registry: ProviderRegistry,
): AiGatewayModelSummary[] {
  const selected = new Map<string, AiGatewayModelSummary>();
  for (const credential of credentials) {
    if (credential.status !== 'active') {
      continue;
    }
    const metadata = metadataFromRowValue(credential.metadata);
    const provider = normalizeProvider(credential.provider);
    const models: AiGatewayModelSummary[] = (credential.selectedModels
      ?? modelIdsFromMetadata(metadata).map((id) => ({ id, provider })))
      .map((model) => withCatalogCapabilities(model, provider, registry));
    for (const model of models) {
      const publicModel = { ...model, provider: productProviderId(provider) };
      selected.set(
        publicModel.resourceId
          ?? `${publicModel.provider}:${publicModel.offeringId ?? ''}:${publicModel.id}`,
        publicModel,
      );
    }
    for (const custom of customModelsFromMetadata(metadata)) {
      selected.set(`${provider}:${custom.id}`, metadataWithoutUndefined({
        id: custom.id,
        provider,
        displayName: custom.displayName,
        custom: true,
        inputModalities: custom.inputModalities,
        outputModalities: custom.outputModalities,
        // The client reads `custom_capabilities` before the catalog flag object,
        // so a custom model's own tokens survive normalisation.
        custom_capabilities: custom.capabilities,
      }) as unknown as AiGatewayModelSummary);
    }
  }
  return [...selected.values()];
}

/**
 * Fill a selected model's capability evidence from the provider catalog.
 *
 * A credential stores only the model ids a user picked, so the summary carried
 * no capabilities and the model list had nothing to render next to the names.
 * Custom models are left alone: they declare their own capabilities, and the
 * catalog has no authority over a user-defined id.
 */
function withCatalogCapabilities(
  model: AiGatewayModelSummary,
  provider: string,
  registry: ProviderRegistry,
): AiGatewayModelSummary {
  const descriptor = registry.getModelDescriptor(provider, model.id);
  if (!descriptor) {
    return model;
  }
  const displayName = model.displayName
    ?? (typeof descriptor.metadata?.name === 'string' ? descriptor.metadata.name : undefined);
  return {
    ...model,
    ...(displayName ? { displayName } : {}),
    ...(descriptor.capabilities ? { capabilities: descriptor.capabilities } : {}),
    ...(descriptor.inputModalities
      ? { modalities: { input: descriptor.inputModalities } }
      : {}),
  };
}

function localSessionImporterKey(provider: string, offeringId: string): string {
  return `${normalizeProvider(provider)}:${normalizeProvider(offeringId)}`;
}

function modelIdsFromMetadata(metadata: Record<string, unknown> | undefined): string[] {
  const ids = new Set<string>();
  const models = modelsFromMetadata(metadata) ?? [];
  for (const model of models) {
    ids.add(model);
  }
  const defaultModel = defaultModelFromMetadata(metadata);
  if (defaultModel) {
    ids.add(defaultModel);
  }
  return [...ids];
}

function importedSessionFingerprint(secret: ProviderSecret): string | undefined {
  if (typeof secret.accessToken !== 'string' || !secret.accessToken) return undefined;
  return createHash('sha256').update(JSON.stringify([
    secret.accountId, secret.accountSubject, secret.accessToken, secret.refreshToken,
  ])).digest('hex');
}

function kimiAccountIdentityHint(
  provider: string | undefined,
  accessToken: unknown,
): Pick<OneTimeOAuthCredential, 'accountId' | 'accountSubject'> | undefined {
  if (provider !== 'kimi' || typeof accessToken !== 'string' || jwtClaim(accessToken, 'iss') !== 'kimi-auth') {
    return undefined;
  }
  // These unverified claims are comparison hints within an already authorized owner's
  // credential pool. They must never authenticate a caller or grant Pod access.
  const accountId = jwtClaim(accessToken, 'user_id');
  const accountSubject = jwtClaim(accessToken, 'sub');
  return {
    accountId: accountId ? `kimi-auth:${accountId}` : undefined,
    accountSubject: accountSubject ? `kimi-auth:${accountSubject}` : undefined,
  };
}

function sameImportedSession(provider: string, existing: ProviderSecret, imported: ProviderSecret): boolean {
  const identityFields = ['accountId', 'accountSubject'] as const;
  const hasValue = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0;
  if (provider === 'kimi') {
    const existingIssuer = jwtClaim(stringFrom(existing.accessToken), 'iss');
    const importedIssuer = jwtClaim(stringFrom(imported.accessToken), 'iss');
    if (existingIssuer && importedIssuer && existingIssuer !== importedIssuer) return false;
  }
  // A shared token must not override an explicit account identity conflict.
  if (identityFields.some((field) => hasValue(existing[field]) && hasValue(imported[field])
    && existing[field] !== imported[field])) return false;
  const existingIdentity = kimiAccountIdentityHint(provider, existing.accessToken);
  const importedIdentity = kimiAccountIdentityHint(provider, imported.accessToken);
  if (existingIdentity && importedIdentity) {
    if (identityFields.some((field) => hasValue(existingIdentity[field]) && hasValue(importedIdentity[field])
      && existingIdentity[field] !== importedIdentity[field])) return false;
    if (identityFields.some((field) => hasValue(existingIdentity[field])
      && existingIdentity[field] === importedIdentity[field])) return true;
  }
  if (existing.importedSessionFingerprint === importedSessionFingerprint(imported)
    && typeof existing.importedSessionFingerprint === 'string') return true;
  return [...identityFields, 'accessToken', 'refreshToken'].some((field) =>
    hasValue(existing[field]) && existing[field] === imported[field]);
}

function createPoolCredentialLocator(
  webId: string,
  deployment: GatewayDeployment,
  provider: string,
): { credentialId: string; credentialIri: string } {
  const key = `${deployment}-${provider}-${nodeRandomUUID()}`;
  return {
    credentialId: credentialResource.buildId({ id: key }),
    credentialIri: credentialResource.buildIri(webId, { id: key }),
  };
}

function credentialKeyFromCanonicalIri(webId: string, credentialIri: string): string | undefined {
  try {
    const parsed = new URL(credentialIri);
    const key = decodeURIComponent(parsed.hash.slice(1));
    if (!key) {
      return undefined;
    }
    const canonicalIri = credentialResource.buildIri(webId, { id: key });
    return new URL(canonicalIri).href === parsed.href ? key : undefined;
  } catch {
    return undefined;
  }
}

function maskApiKey(apiKey: string): string | undefined {
  const trimmed = apiKey.trim();
  if (!trimmed) {
    return undefined;
  }
  const prefix = trimmed.slice(0, Math.min(3, trimmed.length));
  const suffix = trimmed.slice(-Math.min(4, trimmed.length));
  return `${prefix}...${suffix}`;
}

function metadataWithoutUndefined(input: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(input).filter(([, value]) => value !== undefined));
}

function stringMetadata(metadata: Record<string, unknown>, key: string): string | undefined {
  const value = metadata[key];
  return typeof value === 'string' && value.trim() ? value : undefined;
}

function numberMetadata(metadata: Record<string, unknown>, key: string): number | undefined {
  const value = metadata[key];
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function booleanMetadata(metadata: Record<string, unknown>, key: string): boolean | undefined {
  const value = metadata[key];
  return typeof value === 'boolean' ? value : undefined;
}

function createDefaultConnectedCredentialDb(input: {
  owner: string;
  auth?: AuthContext;
  fetch: typeof fetch;
  podUrl: string;
  credential?: typeof credentialResource;
  aiProvider?: typeof aiProviderResource;
  aiModel?: typeof aiModelResource;
}): Promise<ConnectedCredentialDb> {
  const credential = input.credential ?? credentialResource;
  const aiProvider = input.aiProvider ?? aiProviderResource;
  const aiModel = input.aiModel ?? aiModelResource;
  const podUrl = input.podUrl;
  const database = drizzle(
    {
      fetch: input.fetch,
      info: { webId: input.owner, podUrl, isLoggedIn: true },
    } as any,
    {
      schema: {
        credential,
        aiProvider,
        aiModel,
      },
      podUrl,
    },
  );
  return Promise.resolve(Object.assign(database, {
    listConnectionModelSelections: () => listPodConnectionModelSelections(database, podUrl),
  }) as unknown as ConnectedCredentialDb);
}

function credentialRowFromRecord(record: ConnectCredentialRecord): Record<string, unknown> {
  const metadata = metadataFromRowValue(record.metadata) ?? {};
  const normalizedProvider = normalizeProvider(record.provider);
  const offeringId = record.offeringId ?? stringMetadata(metadata, 'offeringId')
    ?? defaultOfferingFor(normalizedProvider, record.authMode);
  // MIGRATION WINDOW: the offering is the credential's own `udfs:offeringId`
  // attribute; the `metadata` copy stays for readers built before that column
  // existed and goes away with the migration.
  metadata.offeringId = offeringId;
  metadata.priority = record.priority ?? metadata.priority ?? 100;
  metadata.enabled = record.enabled ?? metadata.enabled ?? record.status === 'active';
  if (record.health !== undefined) {
    metadata.health = record.health;
  } else {
    metadata.health = rowHealthFromMetadata({ metadata })
      ?? (record.reauthRequired === true ? 'reauthRequired' : 'healthy');
  }
  if (record.proxyUrl !== undefined) {
    metadata.proxyUrl = normalizeProviderProxyUrl(record.proxyUrl);
  }
  return {
    id: record.id,
    owner: record.webId,
    // The provider relation names the provider, never the offering: every
    // offering's rows live in `providers/<provider>.ttl`.
    provider: aiProviderResource.buildId({ id: normalizedProvider }),
    service: 'ai',
    authMode: record.authMode,
    offeringId,
    status: record.status,
    encryptedSecret: JSON.stringify(record.encryptedSecret),
    wrappedDataKey: record.encryptedSecret.wrappedDek,
    encryptionAlgorithm: record.encryptedSecret.algorithm,
    keyVersion: String(record.version ?? 1),
    scopes: record.scopes ?? [],
    expiresAt: record.expiresAt,
    accountLabel: record.accountLabel,
    label: record.accountLabel,
    reauthRequired: record.reauthRequired ?? false,
    failCount: record.failCount ?? 0,
    rateLimitResetAt: record.rateLimitResetAt ?? null,
    lastFailureCode: record.lastFailureCode ?? null,
    lastFailureAt: record.lastFailureAt ?? null,
    lastUsedAt: record.lastUsedAt,
    proxyUrl: normalizeProviderProxyUrl(record.proxyUrl ?? stringMetadata(metadata, 'proxyUrl')),
    lastRefreshAt: new Date(),
    metadata,
  };
}

function recordFromCredentialRow(row: Record<string, unknown>): ConnectCredentialRecord {
  const encrypted = parseEncryptedSecret(row.encryptedSecret);
  const id = stringFrom(row.id);
  const provider = providerFromRelation(stringFrom(row.provider))
    || providerFromCredentialId(id);
  const deployment = deploymentFromCredentialId(id);
  const webId = encrypted.webId;
  const status = stringFrom(row.status) === 'revoked' ? 'revoked' : 'active';
  const reauthRequired = row.reauthRequired === true || row.reauthRequired === 'true';
  const rowAuthMode = stringFrom(row.authMode);
  const authMode = rowAuthMode === 'deviceCodeOAuth' || rowAuthMode === 'local' ? rowAuthMode : 'apiKey';
  const { [OAUTH_REFRESH_CLAIM]: _claim, ...rowMetadata } = metadataFromRow(row) ?? {};
  const metadata = {
    ...rowMetadata,
    ...(typeof rowMetadata.baseUrl === 'string' || typeof row.baseUrl !== 'string'
      ? {}
      : { baseUrl: row.baseUrl }),
    ...(typeof rowMetadata.proxyUrl === 'string' || typeof row.proxyUrl !== 'string'
      ? {}
      : { proxyUrl: row.proxyUrl }),
  };
  return {
    id,
    credentialIri: encrypted.credentialIri,
    webId,
    provider,
    deployment,
    authMode,
    encryptedSecret: encrypted,
    status,
    accountLabel: stringFrom(row.accountLabel) || stringFrom(row.label) || undefined,
    expiresAt: dateFrom(row.expiresAt),
    failCount: typeof row.failCount === 'number' ? row.failCount : 0,
    rateLimitResetAt: dateFrom(row.rateLimitResetAt),
    lastFailureCode: stringFrom(row.lastFailureCode) || undefined,
    lastFailureAt: dateFrom(row.lastFailureAt),
    lastUsedAt: dateFrom(row.lastUsedAt),
    scopes: Array.isArray(row.scopes) ? row.scopes.map(String) : undefined,
    version: versionFromRow(row),
    reauthRequired,
    proxyUrl: normalizeProviderProxyUrl(stringFrom(row.proxyUrl) ?? stringMetadata(metadata, 'proxyUrl')),
    metadata,
    priority: rowPriorityFromMetadata(row) ?? 100,
    // The credential's own attribute wins. The metadata copy and the default
    // only cover rows written before `udfs:offeringId` existed; the migration
    // backfills them.
    offeringId: stringMetadata(row, 'offeringId')
      ?? rowOfferingIdFromMetadata(row)
      ?? defaultOfferingFor(provider, authMode),
    enabled: rowEnabledFromMetadata(row) ?? status === 'active',
    health: rowHealthFromMetadata(row) ?? (reauthRequired ? 'reauthRequired' : 'healthy'),
  };
}

function compareCredentialRecords(left: ConnectCredentialRecord, right: ConnectCredentialRecord): number {
  return (left.priority ?? 100) - (right.priority ?? 100)
    || (right.version ?? 0) - (left.version ?? 0)
    || left.id.localeCompare(right.id);
}

function metadataFromRowValue(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return undefined;
  }
  return value as Record<string, unknown>;
}

function rowOfferingIdFromMetadata(row: Record<string, unknown>): string | undefined {
  const metadata = metadataFromRow(row);
  const value = metadata?.offeringId;
  return typeof value === 'string' && value.trim() ? value : undefined;
}

function rowPriorityFromMetadata(row: Record<string, unknown>): number | undefined {
  const metadata = metadataFromRow(row);
  const value = metadata?.priority;
  return typeof value === 'number' && Number.isFinite(value) ? value
    : typeof value === 'string' && Number.isFinite(Number(value))
      ? Number(value)
      : undefined;
}

function rowEnabledFromMetadata(row: Record<string, unknown>): boolean | undefined {
  const metadata = metadataFromRow(row);
  const value = metadata?.enabled;
  if (typeof value === 'boolean') {
    return value;
  }
  if (typeof value === 'string') {
    if (value === 'true') {
      return true;
    }
    if (value === 'false') {
      return false;
    }
  }
  return undefined;
}

function rowHealthFromMetadata(row: Record<string, unknown>): 'healthy' | 'reauthRequired' | 'disabled' | 'error' | 'invalid' | 'unknown' | undefined {
  const metadata = metadataFromRow(row);
  const value = metadata?.health;
  return value === 'healthy'
    || value === 'disabled'
    || value === 'error'
    || value === 'invalid'
    || value === 'unknown'
    || value === 'reauthRequired'
    ? value
    : undefined;
}

function providerFromRelation(value: string): string | undefined {
  if (!value) {
    return undefined;
  }
  const withoutFragment = value.split('#', 1)[0] ?? value;
  const fileName = withoutFragment.split('/').filter(Boolean).at(-1) ?? withoutFragment;
  const provider = fileName.replace(/\.ttl$/u, '');
  return provider ? normalizeProvider(provider) : undefined;
}

function isPodResourceNotFound(error: unknown): boolean {
  if (!(error instanceof Error)) {
    return false;
  }
  return /\b404\b|not found/i.test(error.message);
}

async function selectResourceRowsBestEffort(
  db: ConnectedCredentialDb,
  resource: typeof aiProviderResource | typeof aiModelResource,
): Promise<{ rows: Record<string, unknown>[]; unsupported: boolean }> {
  try {
    const query = db.select().from(resource);
    if (!query.execute) {
      return { rows: [], unsupported: true };
    }
    return {
      rows: await query.execute(),
      unsupported: false,
    };
  } catch (error) {
    if (isCollectionQueryUnsupported(error)) {
      return { rows: [], unsupported: true };
    }
    throw error;
  }
}

async function findProviderRowsByReferences(
  db: ConnectedCredentialDb,
  aiProvider: typeof aiProviderResource,
  podBaseUrl: string,
  references: readonly string[],
): Promise<Record<string, unknown>[]> {
  const providerIds = [...new Set(references
    .map(providerResourceIdFromReference)
    .filter((providerId) => customProviderInstanceCredentialId(providerId) === undefined))];
  const rows: Record<string, unknown>[] = [];
  for (const providerId of providerIds) {
    const documentId = aiProviderResource.buildId({ id: providerId });
    const idCandidates = documentId.includes('#')
      ? [documentId]
      : [documentId, `${documentId}#this`];
    let row: Record<string, unknown> | null = null;
    for (const candidate of idCandidates) {
      try {
        row = await db.findById<Record<string, unknown>>(aiProvider, candidate);
      } catch (error) {
        if (!isPodResourceNotFound(error)) {
          throw error;
        }
      }
      if (row) break;
    }
    if (!row && db.findByIri) {
      for (const candidate of idCandidates.map((id) => aiProviderResource.buildIri(podBaseUrl, { id }))) {
        try {
          row = await db.findByIri<Record<string, unknown>>(aiProvider, candidate);
        } catch (error) {
          if (!isPodResourceNotFound(error)) {
            throw error;
          }
        }
        if (row) break;
      }
    }
    if (row) rows.push(row);
  }
  return rows;
}

function providerResourceIdFromReference(value: string): string {
  const withoutFragment = value.split('#', 1)[0] ?? value;
  const fileName = withoutFragment.slice(withoutFragment.lastIndexOf('/') + 1);
  const documentId = fileName.endsWith('.ttl') ? fileName : `${fileName}.ttl`;
  const fragmentIndex = value.indexOf('#');
  return fragmentIndex < 0 ? documentId : `${documentId}${value.slice(fragmentIndex)}`;
}

function metadataFromRow(row: Record<string, unknown>): Record<string, unknown> | undefined {
  const value = row.metadata;
  if (!value) {
    return undefined;
  }
  if (typeof value === 'object' && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? parsed as Record<string, unknown>
        : undefined;
    } catch {
      return undefined;
    }
  }
  return undefined;
}

export interface CustomProviderModel {
  id: string;
  displayName?: string;
  inputModalities?: string[];
  outputModalities?: string[];
  capabilities?: string[];
}

export function customModelsFromMetadata(metadata: Record<string, unknown> | undefined): CustomProviderModel[] {
  const value = metadata?.customModels;
  if (!Array.isArray(value)) {
    return [];
  }
  const models: CustomProviderModel[] = [];
  for (const item of value) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      continue;
    }
    const record = item as Record<string, unknown>;
    if (typeof record.id !== 'string' || !record.id.trim()) {
      continue;
    }
    const displayName = typeof record.displayName === 'string' && record.displayName.trim()
      ? record.displayName
      : undefined;
    const inputModalities = stringList(record.inputModalities);
    const outputModalities = stringList(record.outputModalities);
    const capabilities = stringList(record.capabilities);
    models.push({
      id: record.id,
      ...(displayName ? { displayName } : {}),
      ...(inputModalities.length > 0 ? { inputModalities } : {}),
      ...(outputModalities.length > 0 ? { outputModalities } : {}),
      ...(capabilities.length > 0 ? { capabilities } : {}),
    });
  }
  return models;
}

function stringList(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return [...new Set(value.filter((item): item is string => typeof item === 'string' && Boolean(item.trim())))];
}

function modelsFromMetadata(metadata: Record<string, unknown> | undefined): string[] | undefined {
  const value = metadata?.models;
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : undefined;
}

async function readScopedModels(input: {
  db: ConnectedCredentialDb;
  aiModel: typeof aiModelResource;
  models: readonly string[];
  provider: string;
  podBaseUrl: string;
  modelRows: readonly Record<string, unknown>[];
}): Promise<AiGatewayModelSummary[]> {
  const { db, aiModel, models, provider, podBaseUrl, modelRows } = input;
  const product = productProviderId(provider);
  const instance = customProviderInstanceCredentialId(provider);
  const selected: AiGatewayModelSummary[] = [];
  for (const ref of models) {
    const row = await findActiveModelRow(db, aiModel, ref, podBaseUrl, modelRows);
    if (typeof row?.isProvidedBy !== 'string') continue;
    const providerReference = row.isProvidedBy.includes('#') ? row.isProvidedBy : `${row.isProvidedBy}#this`;
    const localProvider = localModelResourceId(providerReference, podBaseUrl);
    if (!localProvider) continue;
    const relation = providerIdFromResourceReference(localProvider);
    if (!relation) continue;
    if (productProviderId(relation) !== product) continue;
    if (instance && customProviderInstanceCredentialId(relation) !== instance) continue;
    selected.push(modelSummaryFromResourceReference(ref, product, row));
  }
  return selected;
}

async function selectedModelReferencesFromProviderRow(
  db: ConnectedCredentialDb,
  aiModel: typeof aiModelResource,
  row: Record<string, unknown>,
  provider: string,
  podBaseUrl: string,
  modelRows: readonly Record<string, unknown>[],
): Promise<AiGatewayModelSummary[]> {
  const raw = row?.hasModel;
  const values = Array.isArray(raw) ? raw : typeof raw === 'string' ? [raw] : [];
  const resourceIds = [...new Set(values.filter((value): value is string =>
    typeof value === 'string' && Boolean(value.trim())))];
  const models: AiGatewayModelSummary[] = [];
  for (const resourceId of resourceIds) {
    const row = await findActiveModelRow(db, aiModel, resourceId, podBaseUrl, modelRows);
    if (!row) {
      continue;
    }
    models.push(modelSummaryFromResourceReference(resourceId, provider, row));
  }
  return models;
}

async function selectedModelReferencesFromPodResource(
  podFetch: typeof fetch,
  podBaseUrl: string,
  provider: string,
): Promise<AiGatewayModelSummary[]> {
  const compactId = aiProviderResource.buildId({ id: provider });
  const resourceIri = aiProviderResource.buildIri(podBaseUrl, { id: compactId });
  const resourceUrl = resourceIri.split('#', 1)[0] ?? resourceIri;
  let response: Response;
  try {
    response = await podFetch(resourceUrl, { headers: { accept: 'text/turtle' } });
  } catch {
    return [];
  }
  if (!response.ok) return [];
  let quads: N3Quad[];
  try {
    const turtle = await response.text();
    quads = new N3Parser({ baseIRI: resourceUrl }).parse(turtle);
  } catch {
    return [];
  }
  const legacyResourceIds = quads
    .filter((quad) => /(?:#|\/)hasModel$/u.test(quad.predicate.value))
    .map((quad) => quad.object.value)
    .filter(Boolean);
  const canonicalProviderIri = resourceUrl.replace(/#.*$/u, '');
  const canonicalResourceIds = quads
    .filter((quad) => (
      /(?:#|\/)isProvidedBy$/u.test(quad.predicate.value)
      && quad.object.value.replace(/#.*$/u, '') === canonicalProviderIri
    ))
    .map((quad) => quad.subject.value)
    .filter(Boolean);
  const resourceIds = [...new Set([...legacyResourceIds, ...canonicalResourceIds])];
  return resourceIds
    .filter((resourceId) => parsedModelStatus(quads, resourceId) === 'active')
    .map((resourceId) => modelSummaryFromResourceReference(resourceId, provider));
}

async function findActiveModelRow(
  db: ConnectedCredentialDb,
  aiModel: typeof aiModelResource,
  resourceId: string,
  podBaseUrl: string,
  modelRows: readonly Record<string, unknown>[],
): Promise<Record<string, unknown> | undefined> {
  const localId = localModelResourceId(resourceId, podBaseUrl);
  if (!localId) {
    return undefined;
  }
  const candidateIds = [localId];
  try {
    const decodedLocalId = decodeURIComponent(localId);
    if (decodedLocalId !== localId) candidateIds.push(decodedLocalId);
  } catch {
    // The validated local ID may still contain a malformed escape. The exact
    // candidate remains safe to try without suppressing the IRI fallback.
  }
  const candidateIdSet = new Set([resourceId, ...candidateIds]);
  const collectionMatches = modelRows.filter((row) => candidateIdSet.has(String(row.id ?? '')));
  if (collectionMatches.length > 0) {
    return collectionMatches.find((row) => row.status === 'active');
  }
  for (const candidateId of candidateIds) {
    try {
      const row = await db.findById<Record<string, unknown>>(aiModel, candidateId);
      if (row?.status === 'active') {
        return row;
      }
    } catch {
      // drizzle-solid can reject one serialization while accepting another
      // canonical representation of the same compound resource ID.
    }
  }
  try {
    const row = await db.findByIri?.<Record<string, unknown>>(aiModel, resourceId) ?? null;
    return row?.status === 'active' ? row : undefined;
  } catch {
    return undefined;
  }
}

function localModelResourceId(value: string, podBaseUrl: string): string | undefined {
  try {
    const podRoot = new URL(`${podBaseUrl.replace(/\/$/u, '')}/`);
    const providerDirectory = new URL('settings/providers/', podRoot);
    const resource = new URL(value, providerDirectory);
    const document = resource.pathname.slice(resource.pathname.lastIndexOf('/') + 1);
    if (
      (resource.protocol !== 'http:' && resource.protocol !== 'https:')
      || resource.origin !== providerDirectory.origin
      || resource.username
      || resource.password
      || resource.search
      || resource.pathname.slice(0, resource.pathname.lastIndexOf('/') + 1) !== providerDirectory.pathname
      || !/^(?:[a-z0-9._-]|%23)+\.ttl$/iu.test(document)
      || resource.hash.length < 2
    ) {
      return undefined;
    }
    return `${document}${resource.hash}`;
  } catch {
    return undefined;
  }
}

function modelSummaryFromResourceReference(
  resourceId: string,
  provider: string,
  row?: Record<string, unknown>,
): AiGatewayModelSummary {
  return metadataWithoutUndefined({
    id: modelIdFromResourceReference(resourceId),
    embedding: Array.isArray(row?.rdfType) && row.rdfType.includes(AI_MODEL_CLASS.embedding) ? true : undefined,
    provider,
    offeringId: offeringIdFromProviderReference(resourceId, provider),
    resourceId,
    displayName: typeof row?.displayName === 'string' && row.displayName ? row.displayName : undefined,
  }) as unknown as AiGatewayModelSummary;
}

function parsedModelStatus(
  quads: readonly N3Quad[],
  resourceId: string,
): string | undefined {
  const match = quads.find((quad) => (
    quad.subject.value === resourceId
    && /(?:#|\/)status$/u.test(quad.predicate.value)
  ));
  return match?.object.value;
}

function modelIdFromResourceReference(value: string): string {
  const fragment = value.includes('#') ? value.slice(value.lastIndexOf('#') + 1) : value;
  try {
    return decodeURIComponent(fragment);
  } catch {
    return fragment;
  }
}

function providerIdFromResourceReference(value: string): string | undefined {
  const withoutFragment = value.split('#', 1)[0] ?? value;
  const fileName = withoutFragment.slice(withoutFragment.lastIndexOf('/') + 1);
  if (!fileName.endsWith('.ttl')) return undefined;
  try {
    return decodeURIComponent(fileName.slice(0, -4));
  } catch {
    return fileName.slice(0, -4);
  }
}

function productProviderId(provider: string): string {
  const normalized = normalizeProvider(provider);
  return customProviderProductId(normalized)
    ?? normalizeProvider(providerProductFor(normalized)?.id ?? normalized);
}

/**
 * MIGRATION WINDOW ONLY: the offering an old model reference encoded in its
 * document name (`providers/openai-official-subscription.ttl#gpt-6-astra`).
 *
 * A model's document is its provider's, so a reference written now carries no
 * offering and this returns `undefined`. It stays only until the migration has
 * normalised the model rows and `hasModel` references already in Pods; a
 * credential's offering is read from the credential itself.
 */
function offeringIdFromProviderReference(value: string, provider: string): string | undefined {
  if (customProviderInstanceCredentialId(value)) {
    return undefined;
  }
  const withoutFragment = value.split('#', 1)[0] ?? value;
  const fileName = withoutFragment.split('/').filter(Boolean).at(-1) ?? withoutFragment;
  const key = fileName.replace(/\.ttl$/u, '');
  const productId = productProviderId(provider);
  if (!key || key === productId || !key.startsWith(`${productId}-`)) return undefined;
  const offeringId = key.slice(productId.length + 1);
  if (productId === 'bailian') {
    if (offeringId === 'token-plan-personal') return 'token-plan';
    if (offeringId === 'coding-plan-pro') return 'coding-plan';
  }
  return offeringId;
}

function defaultModelFromMetadata(metadata: Record<string, unknown> | undefined): string | undefined {
  const value = metadata?.defaultModel;
  return typeof value === 'string' ? value : undefined;
}

function normalizeEndpoint(value: string): string {
  const trimmed = value.trim();
  try {
    const url = new URL(trimmed);
    return `${url.origin}${url.pathname.replace(/\/+$/u, '')}`.toLowerCase();
  } catch {
    return trimmed.replace(/\/+$/u, '').toLowerCase();
  }
}

function runtimeCredentialFromMetadata(metadata: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
  const value = metadata?.runtimeCredential;
  const runtime = value && typeof value === 'object' && !Array.isArray(value)
    ? { ...(value as Record<string, unknown>) }
    : {};
  const proxyUrl = stringMetadata(metadata ?? {}, 'proxyUrl');
  if (proxyUrl && runtime.proxy === undefined) runtime.proxy = proxyUrl;
  const providerMetadata = metadataWithoutUndefined({
    offeringId: stringMetadata(metadata ?? {}, 'offeringId'),
    source: stringMetadata(metadata ?? {}, 'source'),
    accountId: stringMetadata(metadata ?? {}, 'accountId'),
  });
  if (Object.keys(providerMetadata).length > 0) {
    runtime.metadata = {
      ...providerMetadata,
      ...(runtime.metadata && typeof runtime.metadata === 'object' && !Array.isArray(runtime.metadata)
        ? runtime.metadata as Record<string, unknown>
        : {}),
    };
  }
  return Object.keys(runtime).length > 0 ? runtime : undefined;
}

function parseEncryptedSecret(value: unknown): EncryptedCredentialSecret {
  if (typeof value !== 'string' || !value.trim()) {
    throw new Error('Credential row is missing encrypted secret payload');
  }
  const parsed: unknown = JSON.parse(value);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Credential row encrypted secret payload is invalid');
  }
  return parsed as EncryptedCredentialSecret;
}

function parseCredentialRows(rows: Record<string, unknown>[]): ConnectCredentialRecord[] {
  return rows.flatMap(parseCredentialRow);
}

function parseCredentialRow(row: Record<string, unknown>): ConnectCredentialRecord[] {
  try {
    return [recordFromCredentialRow(row)];
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`Invalid credential row ${stringFrom(row.id) || '<unknown>'}: ${detail}`, {
      cause: error,
    });
  }
}

function versionFromRow(row: Record<string, unknown>): number {
  const value = row.keyVersion;
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value;
  }
  if (typeof value === 'string' && value.trim()) {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : 0;
  }
  return 0;
}

function providerFromCredentialId(id: string): string {
  const match = /\/([^/#]+)\.ttl#/u.exec(id);
  return match?.[1] ?? '';
}

function deploymentFromCredentialId(id: string): GatewayDeployment {
  return id.includes('#cloud-') ? 'cloud' : 'local';
}

function dateFrom(value: unknown): Date | undefined {
  if (value instanceof Date) {
    return value;
  }
  if (typeof value === 'string' || typeof value === 'number') {
    const parsed = new Date(value);
    return Number.isNaN(parsed.getTime()) ? undefined : parsed;
  }
  return undefined;
}

function authorizationExchangeClientId(
  client: LocalAuthorizationCodeClient,
  issuedClientId: string | undefined,
): string {
  if (client.mode === 'registration') {
    if (!issuedClientId || issuedClientId === client.id || !/^[A-Za-z0-9._~-]{1,256}$/u.test(issuedClientId)) {
      throw new Error('Authorization callback did not supply a valid issued client ID');
    }
    return issuedClientId;
  }
  if (issuedClientId !== undefined && issuedClientId !== client.id) {
    throw new Error('Authorization callback client ID does not match the selected registration');
  }
  return client.id;
}

function signAttempt(
  attempt: Pick<ConnectAttempt, 'id' | 'provider' | 'deployment' | 'webId' | 'mode' | 'state' | 'expiresAt' | 'offeringId' | 'authorizationMethodId' | 'localAuthorizationScope'>,
  secret: string,
): string {
  return createHmac('sha256', secret)
    .update(JSON.stringify({
      id: attempt.id,
      provider: attempt.provider,
      deployment: attempt.deployment,
      webId: attempt.webId,
      mode: attempt.mode,
      offeringId: attempt.offeringId,
      authorizationMethodId: attempt.authorizationMethodId,
      localAuthorizationScope: attempt.localAuthorizationScope,
      state: attempt.state,
      expiresAt: attempt.expiresAt.toISOString(),
    }))
    .digest('base64url');
}

function signatureMatches(actual: string, expected: string): boolean {
  const actualBuffer = Buffer.from(actual, 'utf8');
  const expectedBuffer = Buffer.from(expected, 'utf8');
  return actualBuffer.length === expectedBuffer.length && timingSafeEqual(actualBuffer, expectedBuffer);
}

function codeChallenge(verifier: string): string {
  return createHash('sha256').update(verifier).digest('base64url');
}

function principal(webId: string): GatewayPrincipal {
  return { webId };
}

function cloneAttempt(attempt: ConnectAttempt): ConnectAttempt {
  return {
    ...attempt,
    expiresAt: new Date(attempt.expiresAt),
    consumedAt: attempt.consumedAt ? new Date(attempt.consumedAt) : undefined,
    nextPollAt: attempt.nextPollAt ? new Date(attempt.nextPollAt) : undefined,
    pollClaimedAt: attempt.pollClaimedAt ? new Date(attempt.pollClaimedAt) : undefined,
  };
}

function normalizeProvider(provider: string): string {
  return provider.trim().toLowerCase();
}

function queryProviderIds(provider: string): Set<string> {
  const normalized = normalizeProvider(provider);
  if (normalized === 'custom') {
    return new Set(['custom', 'custom-openai-compatible', 'custom-anthropic-compatible']);
  }
  const product = providerProductFor(normalized);
  if (!product || normalizeProvider(product.id) !== normalized) {
    return new Set([normalized]);
  }
  return new Set([
    normalizeProvider(product.id),
    ...product.offerings.map((offering) => normalizeProvider(`${product.id}-${offering.id}`)),
    ...product.offerings.flatMap((offering) => offering.runtimeProviderIds.map(normalizeProvider)),
  ]);
}

function providerMatchesQuery(
  storedProvider: string,
  requestedProvider: string,
  queryIds: ReadonlySet<string> = queryProviderIds(requestedProvider),
): boolean {
  const normalizedStored = normalizeProvider(storedProvider);
  if (queryIds.has(normalizedStored)) {
    return true;
  }
  return normalizeProvider(requestedProvider) === 'custom'
    && customProviderProductId(normalizedStored) === 'custom';
}

function providerAllowedByConfiguredIds(provider: string, configuredProviderIds: ReadonlySet<string>): boolean {
  const normalized = normalizeProvider(provider);
  if (configuredProviderIds.has(normalized)) {
    return true;
  }
  if (customProviderProductId(normalized) === 'custom' && configuredProviderIds.has('custom')) {
    return true;
  }
  const product = providerProductFor(normalized);
  return product ? configuredProviderIds.has(normalizeProvider(product.id)) : false;
}

function providerProductFor(provider: string): typeof DEFAULT_PROVIDER_PRODUCT_DESCRIPTORS[number] | undefined {
  const normalized = normalizeProvider(provider);
  return DEFAULT_PROVIDER_PRODUCT_DESCRIPTORS.find((product) =>
    normalizeProvider(product.id) === normalized
    || product.offerings.some((offering) => (
      normalizeProvider(`${product.id}-${offering.id}`) === normalized
    ))
    || product.offerings.some((offering) =>
      offering.runtimeProviderIds.some((runtimeProviderId) => normalizeProvider(runtimeProviderId) === normalized)));
}

function runtimeProviderId(provider: string): string {
  const normalized = normalizeProvider(provider);
  const customProduct = customProviderProductId(normalized);
  if (customProduct) return customProduct;
  const explicitRuntimeProvider = DEFAULT_PROVIDER_PRODUCT_DESCRIPTORS.some((product) => (
    product.offerings.some((offering) => offering.runtimeProviderIds.some(
      (runtimeId) => normalizeProvider(runtimeId) === normalized,
    ))
  ));
  if (explicitRuntimeProvider) return normalized;
  const storageProduct = DEFAULT_PROVIDER_PRODUCT_DESCRIPTORS.find((product) => (
    product.offerings.some((offering) => (
      normalizeProvider(`${product.id}-${offering.id}`) === normalized
    ))
  ));
  return storageProduct ? normalizeProvider(storageProduct.id) : normalized;
}

function customProviderProductId(provider: string): 'custom' | undefined {
  return provider === 'custom'
    || provider === 'custom-openai-compatible'
    || provider === 'custom-anthropic-compatible'
    || customProviderInstanceCredentialId(provider) !== undefined
    ? 'custom'
    : undefined;
}

function customProviderInstanceCredentialId(provider: string): string | undefined {
  const normalized = normalizeProvider(provider);
  const fileName = normalized.slice(normalized.lastIndexOf('/') + 1);
  const withoutResourceFragment = fileName.endsWith('#this')
    ? fileName.slice(0, -'#this'.length)
    : fileName;
  const resourceKey = withoutResourceFragment.endsWith('.ttl')
    ? withoutResourceFragment.slice(0, -'.ttl'.length)
    : withoutResourceFragment;
  if (!resourceKey.startsWith('custom-instance-')) {
    return undefined;
  }
  const encodedCredentialId = resourceKey.slice('custom-instance-'.length);
  if (!encodedCredentialId) {
    return undefined;
  }
  let credentialId: string;
  try {
    credentialId = decodeURIComponent(encodedCredentialId);
  } catch {
    return undefined;
  }
  const [documentId, fragment] = credentialId.split('#', 2);
  return documentId?.endsWith('.ttl') && Boolean(fragment)
    ? credentialId
    : undefined;
}

async function safeJson(response: Response): Promise<Record<string, unknown>> {
  const text = await response.text();
  if (!text) {
    if (response.ok) {
      throw new Error('Provider returned an empty JSON response');
    }
    return {};
  }
  try {
    const parsed = JSON.parse(text);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      if (response.ok) {
        throw new Error('Provider returned a non-object JSON response');
      }
      return {};
    }
    return parsed as Record<string, unknown>;
  } catch {
    if (response.ok) {
      throw new Error('Provider returned invalid JSON');
    }
    return {};
  }
}

function stringFrom(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function numberFrom(value: unknown, fallback: number): number {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value;
  }
  if (typeof value === 'string' && value.trim()) {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : fallback;
  }
  return fallback;
}

function expiresAtFrom(expiresIn: unknown, now: Date): Date | undefined {
  if (typeof expiresIn !== 'number' || !Number.isFinite(expiresIn)) {
    return undefined;
  }
  return new Date(now.getTime() + expiresIn * 1000);
}

function oneTimeOAuthCredential(
  body: Record<string, unknown>,
  now: Date,
  expectedVersion?: number,
  integration?: OAuthIntegration,
  fallbackRefreshToken?: string,
  authorizationMethodId?: string,
): OneTimeOAuthCredential {
  requireStringField(body, 'access_token');
  const refreshToken = stringFrom(body.refresh_token) || fallbackRefreshToken;
  if (!refreshToken) {
    throw new Error('Provider response missing required field: refresh_token');
  }
  const identityHint = kimiAccountIdentityHint(integration?.provider, body.access_token);
  return {
    accessToken: stringFrom(body.access_token)!,
    refreshToken,
    expiresAt: expiresAtFrom(body.expires_in, now)?.toISOString(),
    scope: stringFrom(body.scope),
    idToken: stringFrom(body.id_token),
    accountSubject: identityHint?.accountSubject ?? decodeJwtSubject(stringFrom(body.id_token)),
    accountLabel: integration?.accountLabel,
    accountId: integration?.accountId
      ?? identityHint?.accountId
      ?? (stringFrom(body.account_id) || jwtClaim(stringFrom(body.id_token), integration?.protocol.accountIdClaim)),
    offeringId: integration?.offeringId,
    authorizationMethodId,
    expectedVersion,
  };
}

function safeProviderError(body: Record<string, unknown>): string {
  const error = body.error;
  const code = stringFrom(error && typeof error === 'object' && !Array.isArray(error)
    ? (error as Record<string, unknown>).code
    : error);
  return SAFE_PROVIDER_ERROR_CODES.has(code) ? code : 'provider_error';
}

const SAFE_PROVIDER_ERROR_CODES = new Set([
  'authorization_pending',
  'slow_down',
  'expired_token',
  'access_denied',
  'invalid_grant',
  'invalid_token',
  'invalid_client',
]);

function pendingResult(
  input: PollDeviceInput,
  status: ConnectAttemptStatus,
  intervalSeconds?: number,
  provider = normalizeProvider(input.provider),
  offeringId = input.offeringId,
): ConnectBeginResult {
  return oauthPendingResult(input, status, provider, offeringId, 'deviceCodeOAuth', intervalSeconds);
}

function oauthPendingResult(
  input: PollDeviceInput,
  status: ConnectAttemptStatus,
  provider: string,
  offeringId: string | undefined,
  mode: OAuthConnectMode,
  intervalSeconds?: number,
): ConnectBeginResult {
  return {
    mode,
    status,
    provider,
    offeringId,
    deployment: input.deployment,
    attemptId: input.attemptId,
    intervalSeconds,
  };
}

function connectAdapterKey(provider: string, offeringId?: string, mode?: ConnectMode): string {
  return `${normalizeProvider(provider)}:${normalizeProvider(offeringId ?? '')}:${mode ?? ''}`;
}

function isAttemptBindingError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return error.message === 'Connect attempt not found'
    || error.message.startsWith('Connect attempt is bound to a different ')
    || error.message === 'Connect attempt mode mismatch';
}

function isTerminalAttemptError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return error.message === 'Connect attempt not found'
    || error.message === 'Connect attempt expired'
    || error.message === 'Connect attempt already consumed';
}

function assertTrustedEndpoint(descriptor: { endpoint: string }): void {
  const url = new URL(descriptor.endpoint);
  if (
    url.protocol !== 'https:'
    || url.search
    || url.hash
    || url.username
    || url.password
  ) {
    throw new Error('Device Connect endpoint is not allowlisted');
  }
}

function deviceCodeBeginRequest(
  protocol: DeviceCodeProtocolDescriptor,
  clientId: string,
  challenge: string | undefined,
): Pick<RequestInit, 'headers' | 'body'> {
  if (protocol.begin.codec === 'oauthDeviceCodePkce' && !challenge) {
    throw new Error('Device authorization PKCE challenge is required');
  }
  if (protocol.begin.codec === 'oauthDeviceCode' || protocol.begin.codec === 'oauthDeviceCodePkce') {
    return {
      headers: withProtocolHeaders({ 'Content-Type': 'application/x-www-form-urlencoded' }, protocol.begin.headers),
      body: new URLSearchParams(metadataWithoutUndefined({
        client_id: clientId,
        code_challenge: protocol.begin.codec === 'oauthDeviceCodePkce' ? challenge : undefined,
        code_challenge_method: protocol.begin.codec === 'oauthDeviceCodePkce' ? 'S256' : undefined,
      }) as Record<string, string>),
    };
  }
  return {
    headers: withProtocolHeaders({ 'Content-Type': 'application/json' }, protocol.begin.headers),
    body: JSON.stringify({ client_id: clientId }),
  };
}

function deviceCodePollRequest(
  protocol: DeviceCodeProtocolDescriptor,
  clientId: string,
  attempt: Pick<ConnectAttempt, 'deviceCode' | 'userCode' | 'codeVerifier'>,
): Pick<RequestInit, 'headers' | 'body'> {
  if (protocol.poll.codec === 'oauthDeviceCode' || protocol.poll.codec === 'oauthDeviceCodePkce') {
    return {
      headers: withProtocolHeaders({ 'Content-Type': 'application/x-www-form-urlencoded' }, protocol.poll.headers),
      body: new URLSearchParams(metadataWithoutUndefined({
        grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
        device_code: attempt.deviceCode ?? '',
        client_id: clientId,
        code_verifier: protocol.poll.codec === 'oauthDeviceCodePkce' ? attempt.codeVerifier ?? '' : undefined,
      }) as Record<string, string>),
    };
  }
  return {
    headers: withProtocolHeaders({ 'Content-Type': 'application/json' }, protocol.poll.headers),
    body: JSON.stringify(metadataWithoutUndefined({
      [deviceCodePollField(protocol)]: attempt.deviceCode ?? '',
      user_code: attempt.userCode,
    })),
  };
}

function deviceCodePollField(protocol: DeviceCodeProtocolDescriptor): string {
  return protocol.poll.deviceCodeField
    ?? protocol.begin.deviceCodeField
    ?? (protocol.poll.codec === 'deviceCodeJson' ? 'device_auth_id' : 'device_code');
}

async function executeOAuthRefreshRequest(
  fetchImpl: typeof fetch,
  request: (init: RequestInit) => RequestInit,
  refresh: { endpoint: string; headers?: Record<string, string> },
  clientId: string,
  refreshToken: string,
  signal?: AbortSignal,
): Promise<{ ok: boolean; body: Record<string, unknown> }> {
  const response = await fetchImpl(refresh.endpoint, request({
    method: 'POST',
    signal,
    headers: withProtocolHeaders({ 'Content-Type': 'application/x-www-form-urlencoded' }, refresh.headers),
    body: new URLSearchParams(metadataWithoutUndefined({
      grant_type: 'refresh_token',
      refresh_token: refreshToken,
      client_id: clientId,
    }) as Record<string, string>),
  }));
  return { ok: response.ok, body: await safeJson(response) };
}

function withProtocolHeaders(
  base: Record<string, string>,
  extra: Record<string, string> | undefined,
): Record<string, string> {
  return { ...base, ...(extra ?? {}) };
}

function verifiedVerificationUri(
  body: Record<string, unknown>,
  protocol: DeviceCodeProtocolDescriptor,
): { verificationUri?: string; verificationUriComplete?: string } {
  const verificationUri = stringFrom(body[protocol.begin.verificationUriField ?? 'verification_uri'])
    || protocol.defaultVerificationUri;
  const verificationUriComplete = stringFrom(body[protocol.begin.verificationUriCompleteField ?? 'verification_uri_complete'])
    || verificationUri;
  const origins = protocol.verificationUriOrigins ?? [];
  for (const candidate of [verificationUri, verificationUriComplete]) {
    if (!candidate || origins.length === 0) continue;
    const url = new URL(candidate);
    if (!origins.includes(url.origin)) {
      throw new Error('Provider verification URI is not allowlisted');
    }
  }
  return { verificationUri, verificationUriComplete };
}

function deviceCodeExpiresAt(
  body: Record<string, unknown>,
  protocol: DeviceCodeProtocolDescriptor,
  now: Date,
): Date {
  const expiresAtField = protocol.begin.expiresAtField;
  const expiresAt = expiresAtField ? absoluteExpiresAtFrom(body[expiresAtField]) : undefined;
  if (expiresAt) return expiresAt;
  const expiresIn = numberFrom(
    body[protocol.begin.expiresInField ?? 'expires_in'],
    protocol.begin.defaultExpiresInSeconds ?? 300,
  );
  return new Date(now.getTime() + expiresIn * 1000);
}

function absoluteExpiresAtFrom(value: unknown): Date | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return new Date(value * 1000);
  }
  if (typeof value === 'string' && value.trim()) {
    const asNumber = Number(value);
    const parsed = Number.isFinite(asNumber) ? new Date(asNumber * 1000) : new Date(value);
    return Number.isNaN(parsed.getTime()) ? undefined : parsed;
  }
  return undefined;
}

function requireProtocolStringField(body: Record<string, unknown>, field: string | string[]): string {
  const fields = Array.isArray(field) ? field : [field];
  for (const candidate of fields) {
    const value = stringFrom(body[candidate]);
    if (value) return value;
  }
  throw new Error(`Provider response missing required field: ${fields[0]}`);
}

function requestTimeoutSignal(timeoutMs: number, signal?: AbortSignal | null): AbortSignal | undefined {
  const timeoutFactory = (AbortSignal as unknown as { timeout?: (milliseconds: number) => AbortSignal }).timeout;
  const timeout = typeof timeoutFactory === 'function' ? timeoutFactory(timeoutMs) : undefined;
  return signal && timeout ? AbortSignal.any([signal, timeout]) : signal ?? timeout;
}

function requireStringField(body: Record<string, unknown>, field: string): void {
  if (typeof body[field] !== 'string' || !(body[field] as string).trim()) {
    throw new Error(`Provider response missing required field: ${field}`);
  }
}

function isVersionConflict(error: unknown): boolean {
  return error instanceof Error && /version_conflict|credential_version_conflict/u.test(error.message);
}

function decodeJwtSubject(idToken: string): string | undefined {
  const payload = idToken.split('.')[1];
  if (!payload) {
    return undefined;
  }
  try {
    const decoded = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    return typeof decoded.sub === 'string' ? decoded.sub : undefined;
  } catch {
    return undefined;
  }
}

function jwtClaim(idToken: string, claim: string | string[] | undefined): string | undefined {
  if (!claim) return undefined;
  const payload = idToken.split('.')[1];
  if (!payload) return undefined;
  try {
    const decoded = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    const path = Array.isArray(claim) ? claim : [claim];
    let value: unknown = decoded;
    for (const segment of path) {
      if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
      value = (value as Record<string, unknown>)[segment];
    }
    return typeof value === 'string' && value.trim() ? value : undefined;
  } catch {
    return undefined;
  }
}

function scopeListFromSecret(secret: ProviderSecret | undefined): string[] | undefined {
  const scope = stringFrom(secret?.scope);
  if (!scope) return undefined;
  const scopes = scope.split(/\s+/u).map((value) => value.trim()).filter(Boolean);
  return scopes.length > 0 ? scopes : undefined;
}

function defaultOfferingFor(provider: string, authMode?: ConnectCredentialRecord['authMode']): string | undefined {
  const normalized = normalizeProvider(provider);
  const product = providerProductFor(normalized);
  if (!product) {
    return undefined;
  }
  if (normalized === normalizeProvider(product.id)) {
    const preferredKind = authMode === 'apiKey' ? 'api-platform' : authMode === 'local' ? 'local' : 'oauth-subscription';
    const standardOffering = product.offerings.find((offering) =>
      offering.kind === preferredKind && offeringMatchesAuthMode(offering.authModes, authMode));
    if (standardOffering) return standardOffering.id;
  }
  const runtimeOffering = product.offerings.find((offering) =>
    offering.runtimeProviderIds.some((runtimeProviderId) => normalizeProvider(runtimeProviderId) === normalized)
    && offeringMatchesAuthMode(offering.authModes, authMode));
  if (runtimeOffering) {
    return runtimeOffering.id;
  }
  return product.offerings.find((offering) => offeringMatchesAuthMode(offering.authModes, authMode))?.id
    ?? product.offerings.at(0)?.id;
}

function requireApiKeyOffering(provider: string, offeringId: string | undefined): string {
  const normalized = normalizeProvider(provider);
  const product = providerProductFor(normalized);
  const resolvedOfferingId = offeringId ?? defaultOfferingFor(normalized, 'apiKey');
  const offering = product?.offerings.find((candidate) =>
    normalizeProvider(candidate.id) === normalizeProvider(resolvedOfferingId ?? ''));
  if (!resolvedOfferingId || !offering || !offering.authModes.includes('apiKey')) {
    throw new GatewayProtocolError('Provider offering is not compatible with API key credentials', {
      code: 'invalid_request',
      status: 400,
      details: {
        provider: normalized,
        ...(offeringId ? { offeringId } : {}),
      },
    });
  }
  return offering.id;
}

function offeringMatchesAuthMode(
  offeringAuthModes: readonly string[],
  authMode: ConnectCredentialRecord['authMode'] | undefined,
): boolean {
  if (!authMode) {
    return true;
  }
  if (authMode === 'apiKey') {
    return offeringAuthModes.includes('apiKey');
  }
  if (authMode === 'local') return offeringAuthModes.includes('local');
  return offeringAuthModes.includes('oauth') || offeringAuthModes.includes('deviceCode');
}

async function updateByCredentialIdAndVersion(params: {
  owner: string;
  db: ConnectedCredentialDb;
  credential: typeof credentialResource;
  verifiedPod?: { fetch: typeof fetch; podUrl: string };
  credentialId: string;
  credentialIri: string;
  expectedVersion: string;
  refreshClaim?: OAuthRefreshMutation;
  healthObservedAt?: Date;
  patch: Record<string, unknown>;
}): Promise<Record<string, unknown> | null> {
  const { owner, db, credential, verifiedPod, credentialId, credentialIri, expectedVersion, refreshClaim, healthObservedAt, patch } = params;
  const { id: _id, '@id': _iri, ...values } = patch;
  if (verifiedPod) {
    const iri = db.resolveResourceIri?.(credential, credentialId);
    if (!iri || !iri.startsWith(normalizeVerifiedPodRoot(verifiedPod.podUrl))) {
      throw new Error('Credential exact write is outside the verified Pod');
    }
    return updateConditionalResource<Record<string, unknown> | null>({
      iri, fetch: verifiedPod.fetch, columns: credential.columns,
      explicitColumnsOnly: true, resourceName: 'Credential',
      serialize: data => {
        const statement = db.insert(credential).values({ ...data, id: credentialId }).toSPARQL?.();
        if (!statement) throw new Error('Credential exact write requires ORM serialization');
        return statement.query;
      },
      update: quads => {
        const read = (column: 'encryptedSecret' | 'keyVersion' | 'metadata' | 'status' | 'authMode' |
          'reauthRequired' | 'lastFailureAt' | 'lastUsedAt') =>
          resourceLiteral(quads, iri, credential.columns[column].options.predicate!);
        const storedVersion = read('keyVersion');
        const version = storedVersion === undefined ? 0 : Number(storedVersion);
        const stored = read('encryptedSecret');
        if (stored === undefined || storedVersion?.trim() === '' || !Number.isSafeInteger(version)
          || version < 0 || String(version) !== expectedVersion) {
          return { result: null };
        }
        let current: EncryptedCredentialSecret;
        try {
          current = parseEncryptedSecret(stored);
        } catch {
          throw new Error('Credential exact write requires a valid stored envelope');
        }
        if (current.webId !== owner || current.credentialIri !== credentialIri) return { result: null };
        const metadata = metadataFromRow({ metadata: read('metadata') }) ?? {};
        const pending = metadataFromRowValue(metadata[OAUTH_REFRESH_CLAIM]) ?? {};
        const status = read('status');
        const active = status === 'active' || status === undefined;
        if (refreshClaim?.kind === 'begin') {
          if (current.ciphertext !== refreshClaim.expectedCiphertext ||
            !active || read('authMode') !== 'deviceCodeOAuth' || metadata.enabled === false ||
            ['true', '1'].includes(read('reauthRequired') ?? '') ||
            Object.prototype.hasOwnProperty.call(pending, refreshClaim.tokenFingerprint)) return { result: null };
          return { result: {}, values: {
            metadata: {
              ...metadata,
              [OAUTH_REFRESH_CLAIM]: {
                ...pending,
                [refreshClaim.tokenFingerprint]: {
                  id: refreshClaim.id,
                  ciphertextDigest: createHash('sha256').update(current.ciphertext).digest('hex'),
                },
              },
            },
          } };
        }
        const completedToken = refreshClaim && Object.keys(pending).find(token =>
          metadataFromRowValue(pending[token])?.id === refreshClaim.id);
        if (refreshClaim) {
          const completed = completedToken ? metadataFromRowValue(pending[completedToken]) : undefined;
          if (!completed || !active || metadata.enabled === false ||
            completed.ciphertextDigest !== createHash('sha256').update(current.ciphertext).digest('hex')) {
            return { result: null };
          }
        }
        if (healthObservedAt && (!active ||
          Math.max(dateFrom(read('lastFailureAt'))?.getTime() ?? 0, dateFrom(read('lastUsedAt'))?.getTime() ?? 0) >
            healthObservedAt.getTime())) return { result: null };
        const { [OAUTH_REFRESH_CLAIM]: _supplied, ...nextMetadata } = metadataFromRowValue(values.metadata) ?? metadata;
        const remaining = { ...pending };
        if (completedToken) delete remaining[completedToken];
        if (Object.keys(remaining).length > 0) nextMetadata[OAUTH_REFRESH_CLAIM] = remaining;
        if (refreshClaim || values.metadata !== undefined) {
          return { result: { ...patch, id: credentialId }, values: { ...values, metadata: nextMetadata } };
        }
        return { result: { ...patch, id: credentialId }, values };
      },
    });
  }

  // Injected lightweight databases own their write semantics. Production uses
  // the verified HTTP document above and never takes this in-process route.
  const key = JSON.stringify([owner, credentialId]);
  const previous = credentialUpdateLocks.get(key) ?? Promise.resolve();
  let release!: () => void;
  const pending = new Promise<void>((resolve) => { release = resolve; });
  credentialUpdateLocks.set(key, pending);
  await previous;
  try {
    const current = await db.findById<Record<string, unknown>>(credential, credentialId);
    if (!current || String(versionFromRow(current)) !== expectedVersion) return null;
    return await db.updateById<Record<string, unknown>>(credential, credentialId, values);
  } finally {
    release();
    if (credentialUpdateLocks.get(key) === pending) credentialUpdateLocks.delete(key);
  }
}
