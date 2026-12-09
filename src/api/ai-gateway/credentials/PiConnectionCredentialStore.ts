/**
 * Pi's standard `CredentialStore` bound to exactly one Xpod AI connection.
 *
 * pi-ai keys credentials by its own provider id and keeps one credential per
 * provider, so a shared store would let two accounts of the same provider
 * overwrite each other. Every instance of this class therefore represents one
 * already-created connection: the verified owner WebID, the verified Pod
 * storage root, the deployment, the exact credential resource and the
 * provider/runtime registration are fixed at construction. `read`, `list`,
 * `modify` and `delete` never consult another row, another provider or the
 * ambient environment.
 *
 * Pi refreshes OAuth tokens inside `modify`. The Pod reservation is acquired
 * before invoking the callback and is cleared by the versioned commit, or
 * explicitly released if the callback confirms that no write is needed.
 */
import type {
  ApiKeyCredential,
  AuthOperationOptions,
  Credential,
  CredentialInfo,
  CredentialStore,
  OAuthCredential,
  ProviderEnv,
} from '@earendil-works/pi-ai';
import { credentialResource } from '@undefineds.co/models';

import type { AuthContext } from '../../auth/AuthContext';
import { hasSolidClientCredentialsAuthority } from '../../auth/AuthContext';
import { isCallerOwnPodBearer } from '../auth/CallerPodAccess';
import type { GatewayDeployment } from '../auth/InvocationTokenCodec';
import type { CredentialVault, ProviderSecret } from './CredentialVault';
import {
  decodePlaintextAiCredentialSecret,
  parseCredentialEnvelope,
} from '../../../ai/service/AiCredentialSecret';
import type { ConnectCredentialRecord, OAuthRefreshClaimTarget, PodCredentialRepository } from '../connect';
import { createStoredOAuthRefreshClaim } from './StoredOAuthRefresh';

/** Failure categories of a per-connection credential view. */
export type PiCredentialStoreErrorCode =
  /** The binding itself is not canonical/consistent. */
  | 'invalid_binding'
  /** The pi provider id is not one this bound view answers. */
  | 'provider_not_bound'
  /** The deployment, offering lifecycle, offering kind or auth mode is not usable. */
  | 'unsupported_mode'
  /** The owner/service authority for a write could not be proven. */
  | 'ownership_unverified'
  /** The bound connection row does not exist (stale view), so nothing may be written. */
  | 'connection_missing'
  /** The row exists but is not the bound connection (owner, provider, deployment, IRI, mode). */
  | 'connection_mismatch'
  /** The connection is revoked or explicitly disabled. */
  | 'connection_inactive'
  /** The stored secret could not be decoded; it must never be treated as "missing". */
  | 'secret_unreadable'
  /** A credential returned by the Pi callback is structurally unusable. */
  | 'credential_invalid'
  /** A credential type that does not match the bound connection's auth mode. */
  | 'credential_type_mismatch'
  /** The row has no version, so a version-guarded write is impossible. */
  | 'credential_version_missing'
  | 'credential_refresh_pending'
  /** Another writer changed or removed the row before this write committed. */
  | 'credential_commit_conflict';

export class PiCredentialStoreError extends Error {
  public constructor(
    public readonly code: PiCredentialStoreErrorCode,
    message: string,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = 'PiCredentialStoreError';
  }
}

/**
 * The provider/offering registration surface this view needs. `ProviderRegistry`
 * satisfies it structurally; keeping it narrow lets callers inject the catalog
 * authority they already resolved instead of constructing a second registry.
 */
export interface PiProviderRegistration {
  isProvidedInDeployment(provider: string, deployment: string): boolean;
  getProduct(product: string):
    | { offerings: readonly PiOfferingRegistration[] }
    | undefined;
}

export interface PiOfferingRegistration {
  id: string;
  kind: string;
  lifecycle: string;
  authModes: readonly string[];
}

/**
 * The verified identity/storage/connection binding for one view.
 *
 * The caller resolves it once (authenticated request, Pod repository lookup,
 * connection row) and must not reuse it for another owner, Pod or connection.
 */
export interface PiConnectionCredentialBinding {
  /** Verified owner WebID. */
  webId: string;
  /** Verified Pod storage root this connection is stored in. */
  podBaseUrl: string;
  deployment: GatewayDeployment;
  /** Exact existing credential resource id (`credentials.ttl#…` form). */
  credentialId: string;
  /** Canonical credential resource IRI inside `podBaseUrl`. */
  credentialIri: string;
  /** Xpod provider id that owns the connection. */
  provider: string;
  /** pi runtime provider id(s) answered by this view, e.g. `openai`. */
  runtimeProviderIds: readonly string[];
  /** Offering the connection was created through, when known. */
  offeringId?: string;
  authMode: 'apiKey' | 'deviceCodeOAuth' | 'local';
}

export interface PiConnectionOwnershipInput {
  webId: string;
  podBaseUrl: string;
  deployment: GatewayDeployment;
  provider: string;
  credentialId: string;
  credentialIri: string;
  auth?: AuthContext;
}

/**
 * Proves that the caller may write this exact connection.
 *
 * Required when the request is carried by a service principal (invocation
 * token / gateway access key), because such a bearer proves the deployment's
 * access, not the owner's. Returning `false` or throwing vetoes the write
 * before pi's refresh callback runs.
 */
export type PiConnectionOwnershipVerifier = (
  input: PiConnectionOwnershipInput,
) => boolean | void | Promise<boolean | void>;

export interface PiConnectionCredentialStoreOptions {
  binding: PiConnectionCredentialBinding;
  /** Existing connection repository; it owns Pod permission and storage authority. */
  credentialRepository: PodCredentialRepository;
  /** Decodes/seals the connection secret exactly like the Gateway does. */
  vault: CredentialVault;
  /** Catalog/deployment authority. Absent means the caller already validated the binding. */
  providerRegistry?: PiProviderRegistration;
  /** Authenticated principal used for repository reads/writes, when one exists. */
  auth?: AuthContext;
  /** Extra write-authority proof for service principals. */
  verifyOwnership?: PiConnectionOwnershipVerifier;
  /** Shared in-process lock registry; two views of one connection must share it. */
  locks?: PiCredentialLockRegistry;
}

/** Sentinel tail for a key with no queued work; never resolves to a real task. */
const IDLE_TAIL: Promise<void> = Promise.resolve();

/** Serializes work per identity + provider + credential resource within one process. */
export class PiCredentialLockRegistry {
  private readonly tails = new Map<string, Promise<void>>();

  /**
   * Runs `task` after every earlier task for `key` settled. Aborting while
   * waiting never runs `task` and keeps queue order intact.
   */
  public async run<T>(
    key: string,
    signal: AbortSignal | undefined,
    task: () => Promise<T>,
  ): Promise<T> {
    signal?.throwIfAborted();
    const previous = this.tails.get(key) ?? IDLE_TAIL;
    let release!: () => void;
    const own = new Promise<void>((resolve) => { release = resolve; });
    // The tail next callers await is "predecessor settled, then this task done".
    const tail = previous.then(() => own, () => own);
    this.tails.set(key, tail);
    let started = false;
    try {
      await waitFor(previous.catch(() => undefined), signal);
      started = true;
      return await task();
    } finally {
      release();
      if (this.tails.get(key) === tail) {
        if (started || previous === IDLE_TAIL) {
          this.tails.delete(key);
        } else {
          // An aborted waiter never ran, but its predecessor may still be
          // running. Leave that predecessor as the tail so the next caller
          // keeps waiting behind it instead of running concurrently.
          this.tails.set(key, previous);
        }
      }
    }
  }

  /** Number of queued/running keys, for diagnostics and tests. */
  public get size(): number {
    return this.tails.size;
  }
}

const DEFAULT_LOCKS = new PiCredentialLockRegistry();

const OAUTH_SECRET_TYPE = 'deviceCodeOAuth';
const API_KEY_SECRET_TYPE = 'apiKey';

/** Secret fields with a canonical Pi/Xpod meaning; everything else is opaque. */
const RESERVED_SECRET_FIELDS = new Set([
  'type',
  'access',
  'refresh',
  'expires',
  'accessToken',
  'refreshToken',
  'expiresAt',
  'apiKey',
  'env',
]);

export class PiConnectionCredentialStore implements CredentialStore {
  public readonly binding: Readonly<PiConnectionCredentialBinding>;
  public readonly lockKey: string;

  private readonly repository: PodCredentialRepository;
  private readonly vault: CredentialVault;
  private readonly providerRegistry?: PiProviderRegistration;
  private readonly auth?: AuthContext;
  private readonly verifyOwnership?: PiConnectionOwnershipVerifier;
  private readonly locks: PiCredentialLockRegistry;
  private readonly runtimeProviderIds: ReadonlySet<string>;
  private readonly credentialId: string;
  private readonly credentialIri: string;
  private readonly unsupportedReason?: string;

  public constructor(options: PiConnectionCredentialStoreOptions) {
    const binding = normalizeBinding(options.binding);
    this.binding = binding;
    this.repository = options.credentialRepository;
    this.vault = options.vault;
    this.providerRegistry = options.providerRegistry;
    this.auth = options.auth;
    this.verifyOwnership = options.verifyOwnership;
    this.locks = options.locks ?? DEFAULT_LOCKS;
    this.runtimeProviderIds = new Set(binding.runtimeProviderIds);
    this.credentialId = credentialResource.buildId({ id: binding.credentialId });
    this.credentialIri = binding.credentialIri;
    this.lockKey = JSON.stringify([binding.webId, binding.provider, this.credentialIri]);
    this.unsupportedReason = unsupportedModeReason(binding, options.providerRegistry);
  }

  /**
   * Reads only the bound connection. Asking for a provider this view does not
   * answer rejects instead of resolving `undefined`: pi treats "no stored
   * credential" as permission to consult ambient env/config, and this view
   * must never hand a different provider the owner's connection or a silent
   * fallback. A missing/inactive bound connection likewise rejects.
   */
  public async read(
    providerId: string,
    options?: AuthOperationOptions,
  ): Promise<Credential | undefined> {
    options?.signal?.throwIfAborted();
    if (!this.answersFor(providerId)) {
      throw new PiCredentialStoreError(
        'provider_not_bound',
        `Credential view for "${this.binding.provider}" does not answer pi provider "${providerId}"`,
      );
    }
    this.assertSupportedMode();
    const row = await this.loadRow(options?.signal);
    this.assertRowOfferingSupported(row);
    return decodeConnectionCredential(row, this.vault);
  }

  /**
   * Metadata for the bound connection only; never resolves a secret and never
   * executes a command. A mode that cannot produce a pi credential has no
   * allowed metadata, so it lists nothing without touching the repository.
   */
  public async list(options?: AuthOperationOptions): Promise<readonly CredentialInfo[]> {
    options?.signal?.throwIfAborted();
    if (this.unsupportedReason) {
      return [];
    }
    const row = await this.repository.getCredentialById({
      webId: this.binding.webId,
      provider: this.binding.provider,
      deployment: this.binding.deployment,
      credentialId: this.credentialId,
      auth: this.auth,
    });
    if (!row || !isUsable(row)) {
      return [];
    }
    this.assertRowMatches(row, { requireVersion: false });
    this.assertRowOfferingSupported(row);
    const type = credentialType(bindingAuthMode(row));
    return this.binding.runtimeProviderIds.map((providerId) => ({ providerId, type }));
  }

  /**
   * A callback that confirms a no-op releases its OAuth reservation. If the
   * callback or commit fails after it starts, the reservation remains because
   * the provider may already have rotated the token.
   */
  public async modify(
    providerId: string,
    fn: (current: Credential | undefined) => Promise<Credential | undefined>,
    options?: AuthOperationOptions,
  ): Promise<Credential | undefined> {
    if (!this.answersFor(providerId)) {
      throw new PiCredentialStoreError(
        'provider_not_bound',
        `Credential view for "${this.binding.provider}" does not answer pi provider "${providerId}"`,
      );
    }
    this.assertSupportedMode();
    return this.locks.run(this.lockKey, options?.signal, async () => {
      await this.assertWriteAuthority();
      const row = await this.loadRow(options?.signal);
      this.assertRowOfferingSupported(row);
      const currentSecret = await decodeConnectionSecret(row, this.vault);
      const current = toPiCredential(currentSecret, bindingAuthMode(row), row);
      const claim = current.type === 'oauth' ? await this.reserveRefresh(row, current.refresh) : undefined;
      if (options?.signal?.aborted) {
        if (claim) await this.repository.releaseOAuthRefresh!(claim).catch(() => undefined);
        options.signal.throwIfAborted();
      }

      let callbackWasNoOp = false;
      try {
        const next = await fn(current);
        if (next === undefined) {
          callbackWasNoOp = true;
          if (claim && !await this.repository.releaseOAuthRefresh!(claim)) return this.read(providerId);
          return current;
        }
        const nextSecret = fromPiCredential(next, currentSecret, bindingAuthMode(row));
        const committed = await this.commit(row, nextSecret, next, claim?.claimId);
        return toPiCredential(nextSecret, bindingAuthMode(committed), committed);
      } catch (error) {
        if (claim && !callbackWasNoOp) {
          await this.repository.markReauthRequired({
            webId: claim.webId, provider: claim.provider, deployment: claim.deployment, auth: claim.auth,
            credentialId: claim.credentialId, expectedVersion: claim.expectedVersion,
            reason: 'refresh_outcome_unknown',
          }).catch(() => undefined);
        }
        throw error;
      }
    });
  }

  /**
   * Explicit logout: revokes the exact bound connection. It never clears a
   * cache and never migrates; an already revoked row is left as is.
   */
  public async delete(providerId: string, options?: AuthOperationOptions): Promise<void> {
    if (!this.answersFor(providerId)) {
      throw new PiCredentialStoreError(
        'provider_not_bound',
        `Credential view for "${this.binding.provider}" does not answer pi provider "${providerId}"`,
      );
    }
    this.assertSupportedMode();
    await this.locks.run(this.lockKey, options?.signal, async () => {
      await this.assertWriteAuthority();
      // Deletion is about the exact resource, so a revoked row is a completed
      // request rather than an inactive connection to reject.
      const row = await this.readBoundRow();
      this.assertRowOfferingSupported(row);
      if (row.status === 'revoked') {
        return;
      }
      const revoked = await this.repository.revokeCredential({
        webId: this.binding.webId,
        provider: this.binding.provider,
        deployment: this.binding.deployment,
        credentialId: this.credentialId,
        expectedVersion: requiredVersion(row),
        auth: this.auth,
      });
      if (!revoked) {
        throw new PiCredentialStoreError(
          'credential_commit_conflict',
          `Connection ${this.credentialIri} changed before it could be revoked`,
        );
      }
    });
  }

  private answersFor(providerId: string): boolean {
    return this.runtimeProviderIds.has(normalizeProviderId(providerId));
  }

  private assertSupportedMode(): void {
    if (this.unsupportedReason) {
      throw new PiCredentialStoreError('unsupported_mode', this.unsupportedReason);
    }
  }

  /**
   * Proves the request may write this owner's connection. A caller's own Pod
   * bearer/client credential proves it directly; a deployment service principal
   * needs the explicit verifier, because its token proves deployment access,
   * not the owner's.
   */
  private async assertWriteAuthority(): Promise<void> {
    if (this.verifyOwnership) {
      const accepted = await this.verifyOwnership({
        webId: this.binding.webId,
        podBaseUrl: this.binding.podBaseUrl,
        deployment: this.binding.deployment,
        provider: this.binding.provider,
        credentialId: this.credentialId,
        credentialIri: this.credentialIri,
        auth: this.auth,
      });
      if (accepted === false) {
        throw new PiCredentialStoreError(
          'ownership_unverified',
          `Ownership of ${this.credentialIri} was not verified`,
        );
      }
      return;
    }
    if (this.auth !== undefined
      && (hasSolidClientCredentialsAuthority(this.auth)
        || isCallerOwnPodBearer(this.binding.webId, this.auth))) {
      return;
    }
    // No caller, or a deployment service principal: this view cannot tell the
    // owner's authorization apart from the deployment's own access. The caller
    // must supply the proof (for example the task grant P3 resolves) instead.
    throw new PiCredentialStoreError(
      'ownership_unverified',
      `No verifier proves that ${this.binding.webId} owns ${this.credentialIri}`,
    );
  }

  private async loadRow(signal: AbortSignal | undefined): Promise<ConnectCredentialRecord> {
    const row = await this.readBoundRow(signal);
    this.assertRowMatches(row, { requireVersion: true });
    if (!isUsable(row)) {
      throw new PiCredentialStoreError(
        'connection_inactive',
        `Connection ${this.credentialIri} is ${row.status === 'revoked' ? 'revoked' : 'disabled'}`,
      );
    }
    return row;
  }

  /** Reads the exact bound resource and rejects anything that is not that row. */
  private async readBoundRow(signal?: AbortSignal): Promise<ConnectCredentialRecord> {
    signal?.throwIfAborted();
    const row = await this.repository.getCredentialById({
      webId: this.binding.webId,
      provider: this.binding.provider,
      deployment: this.binding.deployment,
      credentialId: this.credentialId,
      auth: this.auth,
    });
    if (!row) {
      throw new PiCredentialStoreError(
        'connection_missing',
        `Connection ${this.credentialIri} no longer exists`,
      );
    }
    this.assertRowMatches(row, { requireVersion: false });
    return row;
  }

  private assertRowMatches(
    row: ConnectCredentialRecord,
    options: { requireVersion: boolean },
  ): void {
    const mismatches: string[] = [];
    if (row.webId !== this.binding.webId) mismatches.push('webId');
    if (normalizeProviderId(row.provider) !== this.binding.provider) mismatches.push('provider');
    if (row.deployment !== this.binding.deployment) mismatches.push('deployment');
    if (row.credentialIri !== this.credentialIri) mismatches.push('credentialIri');
    if (credentialResource.buildId({ id: row.id }) !== this.credentialId) mismatches.push('id');
    if (bindingAuthMode(row) !== this.binding.authMode) mismatches.push('authMode');
    if (options.requireVersion && !isVersion(row.version)) mismatches.push('version');
    if (mismatches.length > 0) {
      throw new PiCredentialStoreError(
        'connection_mismatch',
        `Connection row does not match the verified binding (${mismatches.join(', ')})`,
      );
    }
  }

  /**
   * Applies the offering rules to the row itself as well as the binding. The
   * connection knows which offering it belongs to, so a caller that did not
   * name one cannot bypass a retired offering or a Cloud-incompatible one.
   */
  private assertRowOfferingSupported(row: ConnectCredentialRecord): void {
    const offeringId = this.binding.offeringId ?? row.offeringId ?? stringMetadata(row.metadata, 'offeringId');
    if (!offeringId) {
      return;
    }
    const offering = this.providerRegistry?.getProduct(this.binding.provider)?.offerings
      .find((candidate) => candidate.id === offeringId);
    if (offering === undefined) {
      if (!this.providerRegistry) {
        return;
      }
      throw new PiCredentialStoreError(
        'unsupported_mode',
        `Offering "${offeringId}" is not registered for provider "${this.binding.provider}"`,
      );
    }
    const reason = offeringModeReason(offering, offeringId, this.binding);
    if (reason) {
      throw new PiCredentialStoreError('unsupported_mode', reason);
    }
  }

  private async reserveRefresh(row: ConnectCredentialRecord, refreshToken: string): Promise<OAuthRefreshClaimTarget> {
    if (!this.repository.claimOAuthRefresh || !this.repository.releaseOAuthRefresh) {
      throw new PiCredentialStoreError('unsupported_mode', 'OAuth renewal requires coordinated credential storage');
    }
    requiredVersion(row);
    const claim = createStoredOAuthRefreshClaim({
      webId: this.binding.webId, provider: this.binding.provider, deployment: this.binding.deployment, auth: this.auth,
    }, row, refreshToken);
    if (!await this.repository.claimOAuthRefresh(claim)) {
      throw new PiCredentialStoreError('credential_refresh_pending', 'OAuth renewal is claimed or requires re-authorization');
    }
    return claim;
  }

  private async commit(
    row: ConnectCredentialRecord,
    secret: ProviderSecret,
    credential: Credential,
    refreshClaimId?: string,
  ): Promise<ConnectCredentialRecord> {
    const encryptedSecret = await this.vault.seal(
      { webId: this.binding.webId },
      this.credentialIri,
      this.binding.provider,
      secret,
    );
    const expiresAt = credential.type === 'oauth' ? new Date(credential.expires) : undefined;
    let updated: ConnectCredentialRecord | undefined;
    try {
      updated = await this.repository.updateCredential({
        webId: this.binding.webId,
        provider: this.binding.provider,
        deployment: this.binding.deployment,
        credentialId: this.credentialId,
        expectedVersion: requiredVersion(row),
        refreshClaimId,
        auth: this.auth,
        patch: {
          encryptedSecret,
          ...(expiresAt ? { expiresAt } : {}),
          status: 'active',
          reauthRequired: false,
          enabled: true,
          health: 'healthy',
          metadata: {
            ...(row.metadata ?? {}),
            ...(this.binding.offeringId ? { offeringId: this.binding.offeringId } : {}),
            enabled: true,
            health: 'healthy',
          },
        },
      });
    } catch (error) {
      if (error instanceof Error && error.message === 'credential_version_conflict') {
        throw new PiCredentialStoreError(
          'credential_commit_conflict',
          `Connection ${this.credentialIri} was updated before this write committed`,
          { cause: error },
        );
      }
      throw error;
    }
    if (!updated) {
      throw new PiCredentialStoreError(
        'credential_commit_conflict',
        `Connection ${this.credentialIri} was updated before this write committed`,
      );
    }
    if (updated.webId !== this.binding.webId
      || updated.credentialIri !== this.credentialIri
      || normalizeProviderId(updated.provider) !== this.binding.provider) {
      throw new PiCredentialStoreError(
        'connection_mismatch',
        `Connection ${this.credentialIri} was written under a different identity`,
      );
    }
    return updated;
  }
}

/**
 * Builds the binding for one stored connection.
 *
 * The caller supplies the owner's verified Pod root and the runtime provider
 * ids the registration answers; everything else comes from the connection
 * row, and any disagreement between the row's owner, resource id/IRI,
 * deployment and provider is rejected rather than papered over.
 */
export function createPiConnectionBinding(input: {
  record: Pick<
    ConnectCredentialRecord,
    | 'id'
    | 'credentialIri'
    | 'webId'
    | 'provider'
    | 'deployment'
    | 'authMode'
    | 'offeringId'
    | 'metadata'
    | 'encryptedSecret'
  >;
  podBaseUrl: string;
  runtimeProviderIds: readonly string[];
  offeringId?: string;
}): PiConnectionCredentialBinding {
  const { record } = input;
  const expectedId = credentialResource.buildId({ id: record.id });
  if (expectedId !== record.id) {
    throw invalidBinding(
      `Connection row id "${record.id}" is not the canonical resource id "${expectedId}"`,
    );
  }
  if (record.webId !== record.encryptedSecret?.webId) {
    throw invalidBinding('Connection row WebID does not match the secret envelope WebID');
  }
  const offeringId = input.offeringId
    ?? record.offeringId
    ?? stringMetadata(record.metadata, 'offeringId');
  return normalizeBinding({
    webId: record.webId,
    podBaseUrl: input.podBaseUrl,
    deployment: record.deployment,
    credentialId: record.id,
    credentialIri: record.credentialIri,
    provider: record.provider,
    runtimeProviderIds: input.runtimeProviderIds,
    ...(offeringId ? { offeringId } : {}),
    authMode: record.authMode,
  });
}

function normalizeBinding(binding: PiConnectionCredentialBinding): Readonly<PiConnectionCredentialBinding> {
  const webId = canonicalWebId(binding.webId);
  const podBaseUrl = canonicalPodBaseUrl(binding.podBaseUrl);
  const provider = normalizeProviderId(binding.provider);
  if (provider === '') {
    throw invalidBinding('provider must not be empty');
  }
  if (binding.deployment !== 'cloud' && binding.deployment !== 'local') {
    throw invalidBinding('deployment must be "cloud" or "local"');
  }
  if (binding.authMode !== 'apiKey' && binding.authMode !== 'deviceCodeOAuth' && binding.authMode !== 'local') {
    throw invalidBinding('authMode must be apiKey, deviceCodeOAuth or local');
  }
  const credentialId = credentialResource.buildId({ id: binding.credentialId });
  const expectedIri = credentialResource.buildIri(podBaseUrl, { id: credentialId });
  if (expectedIri !== binding.credentialIri) {
    throw invalidBinding(
      `credentialIri must be the canonical resource IRI ${expectedIri}`,
    );
  }
  const runtimeProviderIds = [...new Set(binding.runtimeProviderIds.map(normalizeProviderId))];
  if (runtimeProviderIds.length === 0 || runtimeProviderIds.some((id) => id === '')) {
    throw invalidBinding('runtimeProviderIds must contain at least one provider id');
  }
  // A product may run a connection under runtime ids that differ from the Pod
  // provider id (Bailian token plans answer `bailian-token-plan`), so the list
  // is authoritative on its own and must not be forced to contain `provider`.
  return Object.freeze({
    webId,
    podBaseUrl,
    deployment: binding.deployment,
    credentialId,
    credentialIri: expectedIri,
    provider,
    runtimeProviderIds: Object.freeze(runtimeProviderIds),
    ...(binding.offeringId ? { offeringId: binding.offeringId } : {}),
    authMode: binding.authMode,
  });
}

function canonicalWebId(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw invalidBinding('webId must be a canonical HTTP(S) URL');
  }
  if ((url.protocol !== 'https:' && url.protocol !== 'http:')
    || url.username !== '' || url.password !== ''
    || url.href !== value) {
    throw invalidBinding('webId must be a canonical HTTP(S) URL');
  }
  return url.href;
}

function canonicalPodBaseUrl(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw invalidBinding('podBaseUrl must be a canonical HTTP(S) Pod root');
  }
  const normalized = value.endsWith('/') ? value : `${value}/`;
  if ((url.protocol !== 'https:' && url.protocol !== 'http:')
    || url.username !== '' || url.password !== ''
    || value !== value.trim()
    || /[\s\\?#]/u.test(value)
    || url.href !== normalized) {
    throw invalidBinding('podBaseUrl must be a canonical HTTP(S) Pod root');
  }
  return normalized;
}

function invalidBinding(message: string): PiCredentialStoreError {
  return new PiCredentialStoreError('invalid_binding', message);
}

/**
 * Explains why this connection cannot back a pi credential. `undefined` means
 * the deployment and catalog registrations accept it.
 */
function unsupportedModeReason(
  binding: Readonly<PiConnectionCredentialBinding>,
  registry: PiProviderRegistration | undefined,
): string | undefined {
  if (binding.authMode === 'local') {
    // A local connection carries no token; pi must not fabricate one, and a
    // write would have nothing legitimate to persist.
    return `Connection ${binding.credentialIri} uses local auth, which has no pi credential`;
  }
  if (!registry) {
    return undefined;
  }
  if (!registry.isProvidedInDeployment(binding.provider, binding.deployment)) {
    return `Provider "${binding.provider}" is not provided in the ${binding.deployment} deployment`;
  }
  if (!binding.offeringId) {
    return undefined;
  }
  const offering = registry.getProduct(binding.provider)?.offerings
    .find((candidate) => candidate.id === binding.offeringId);
  if (!offering) {
    return `Offering "${binding.offeringId}" is not registered for provider "${binding.provider}"`;
  }
  return offeringModeReason(offering, binding.offeringId, binding);
}

/** Shared offering rules, applied to both the binding and the stored row. */
function offeringModeReason(
  offering: PiOfferingRegistration,
  offeringId: string,
  binding: Pick<PiConnectionCredentialBinding, 'provider' | 'deployment' | 'authMode'>,
): string | undefined {
  if (offering.lifecycle !== 'active') {
    return `Offering "${binding.provider}/${offeringId}" is ${offering.lifecycle}`;
  }
  if (offering.kind === 'local' && binding.deployment === 'cloud') {
    return `Offering "${binding.provider}/${offeringId}" is local-only`;
  }
  const accepted = binding.authMode === 'deviceCodeOAuth'
    ? ['oauth', 'deviceCode']
    : ['apiKey'];
  if (!accepted.some((mode) => offering.authModes.includes(mode))) {
    return `Offering "${binding.provider}/${offeringId}" does not accept ${binding.authMode}`;
  }
  return undefined;
}

function stringMetadata(metadata: Record<string, unknown> | undefined, key: string): string | undefined {
  const value = metadata?.[key];
  return typeof value === 'string' && value.trim() !== '' ? value : undefined;
}

function normalizeProviderId(provider: string): string {
  return provider.trim().toLowerCase();
}

function bindingAuthMode(row: ConnectCredentialRecord): 'apiKey' | 'deviceCodeOAuth' | 'local' {
  return row.authMode;
}

function credentialType(authMode: 'apiKey' | 'deviceCodeOAuth' | 'local'): Credential['type'] {
  if (authMode === 'deviceCodeOAuth') {
    return 'oauth';
  }
  if (authMode === 'apiKey') {
    return 'api_key';
  }
  throw new PiCredentialStoreError(
    'unsupported_mode',
    'A local connection has no pi credential type',
  );
}

/**
 * Whether the connection still exists as a live credential.
 *
 * Keep a connection requiring re-authorization visible for repair. The
 * repository rejects a new OAuth refresh claim until re-authorization.
 */
function isUsable(row: ConnectCredentialRecord): boolean {
  return row.status === 'active'
    && row.enabled !== false
    && row.health !== 'disabled';
}

function isVersion(value: number | undefined): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function requiredVersion(row: ConnectCredentialRecord): number {
  if (!isVersion(row.version)) {
    throw new PiCredentialStoreError(
      'credential_version_missing',
      `Connection ${row.credentialIri} has no version, so it cannot be written safely`,
    );
  }
  return row.version;
}

/**
 * Decodes the stored secret. Plaintext payloads go through the shared decoder;
 * a wrapped envelope is opened by the vault with errors preserved, because an
 * unreadable secret is a failure, not an absent credential.
 */
async function decodeConnectionSecret(
  row: ConnectCredentialRecord,
  vault: CredentialVault,
): Promise<ProviderSecret> {
  const plaintext = decodePlaintextAiCredentialSecret(row as unknown as Record<string, unknown>);
  if (plaintext) {
    return plaintext;
  }
  const envelope = parseCredentialEnvelope(row.encryptedSecret);
  if (!envelope) {
    throw new PiCredentialStoreError(
      'secret_unreadable',
      `Connection ${row.credentialIri} has no decryptable secret envelope`,
    );
  }
  try {
    return await vault.open(
      { webId: row.webId },
      row.credentialIri,
      row.provider,
      envelope as never,
    );
  } catch (error) {
    throw new PiCredentialStoreError(
      'secret_unreadable',
      `Connection ${row.credentialIri} secret could not be decrypted`,
      { cause: error },
    );
  }
}

async function decodeConnectionCredential(
  row: ConnectCredentialRecord,
  vault: CredentialVault,
): Promise<Credential> {
  return toPiCredential(await decodeConnectionSecret(row, vault), bindingAuthMode(row), row);
}

/**
 * Maps an Xpod connection secret to the pi credential shape. The stored secret
 * owns the provider: nothing is synthesized and no ambient value is filled in.
 */
export function toPiCredential(
  secret: ProviderSecret,
  authMode: 'apiKey' | 'deviceCodeOAuth' | 'local',
  row?: Pick<ConnectCredentialRecord, 'credentialIri'> & { expiresAt?: Date },
): Credential {
  const where = row ? ` for ${row.credentialIri}` : '';
  if (authMode === 'deviceCodeOAuth') {
    if (secret.type !== OAUTH_SECRET_TYPE && secret.type !== undefined) {
      throw invalidCredential(`OAuth connection secret has type "${String(secret.type)}"${where}`);
    }
    return oauthCredentialFromSecret(secret, where, row?.expiresAt);
  }
  if (authMode === 'apiKey') {
    if (secret.type !== API_KEY_SECRET_TYPE && secret.type !== undefined) {
      throw invalidCredential(`API-key connection secret has type "${String(secret.type)}"${where}`);
    }
    return apiKeyCredentialFromSecret(secret, where);
  }
  throw new PiCredentialStoreError(
    'unsupported_mode',
    `Connection${where} uses local auth, which has no pi credential`,
  );
}

function oauthCredentialFromSecret(
  secret: ProviderSecret,
  where: string,
  rowExpiresAt: Date | undefined,
): OAuthCredential {
  const access = requiredSecretString(secret.accessToken, 'accessToken', where, 'secret_unreadable');
  const refresh = requiredSecretString(secret.refreshToken, 'refreshToken', where, 'secret_unreadable');
  // The connection row's `expiresAt` is the same fact the secret carries; it
  // covers rows written before the secret gained the field. An import profile
  // that legitimately has no expiry is treated as already expired so pi
  // refreshes before the first request; that is a decision to refresh, not an
  // invented token.
  const expires = secret.expiresAt === undefined && rowExpiresAt === undefined
    ? 0
    : expiresFromSecret(secret.expiresAt ?? rowExpiresAt?.toISOString(), where);
  const credential: OAuthCredential = {
    type: 'oauth',
    access,
    refresh,
    expires,
  };
  for (const [key, value] of Object.entries(secret)) {
    if (RESERVED_SECRET_FIELDS.has(key) || value === undefined) {
      continue;
    }
    credential[key] = value;
  }
  return credential;
}

function apiKeyCredentialFromSecret(secret: ProviderSecret, where: string): ApiKeyCredential {
  const key = requiredSecretString(secret.apiKey, 'apiKey', where, 'secret_unreadable');
  const credential: ApiKeyCredential = { type: 'api_key', key };
  const env = providerEnv(secret.env);
  if (env) {
    credential.env = env;
  }
  return credential;
}

/**
 * Maps a pi credential back to the Xpod secret. Opaque OAuth fields from the
 * current secret are kept first and overlaid by the callback's values, so a
 * provider that only returns rotated tokens cannot drop `accountId`, `scope`
 * or `idToken` that the connection needs.
 */
export function fromPiCredential(
  credential: Credential,
  currentSecret: ProviderSecret,
  authMode: 'apiKey' | 'deviceCodeOAuth' | 'local',
): ProviderSecret {
  if (authMode === 'deviceCodeOAuth') {
    if (credential.type !== 'oauth') {
      throw new PiCredentialStoreError(
        'credential_type_mismatch',
        'pi returned an API key for an OAuth connection',
      );
    }
    return oauthSecretFromCredential(credential, currentSecret);
  }
  if (authMode === 'apiKey') {
    if (credential.type !== 'api_key') {
      throw new PiCredentialStoreError(
        'credential_type_mismatch',
        'pi returned an OAuth credential for an API-key connection',
      );
    }
    return apiKeySecretFromCredential(credential, currentSecret);
  }
  throw new PiCredentialStoreError(
    'unsupported_mode',
    'A local connection has no pi credential to persist',
  );
}

function oauthSecretFromCredential(
  credential: OAuthCredential,
  currentSecret: ProviderSecret,
): ProviderSecret {
  const access = requiredSecretString(credential.access, 'access', 'credential', 'credential_invalid');
  const refresh = requiredSecretString(credential.refresh, 'refresh', 'credential', 'credential_invalid');
  if (typeof credential.expires !== 'number' || !Number.isFinite(credential.expires) || credential.expires <= 0) {
    throw invalidCredential('pi returned an OAuth credential without a valid expiry');
  }
  const secret: ProviderSecret = {
    ...opaqueFields(currentSecret),
    ...opaqueFields(credential),
    type: OAUTH_SECRET_TYPE,
    accessToken: access,
    refreshToken: refresh,
    expiresAt: new Date(credential.expires).toISOString(),
  };
  return withoutUndefined(secret);
}

function apiKeySecretFromCredential(
  credential: ApiKeyCredential,
  currentSecret: ProviderSecret,
): ProviderSecret {
  const key = requiredSecretString(credential.key, 'key', 'credential', 'credential_invalid');
  const env = providerEnv(credential.env) ?? providerEnv(currentSecret.env);
  return {
    // Keep provider-scoped fields this view does not interpret (for instance a
    // Cloudflare account id) when a login/rotation replaces only the key.
    ...opaqueFields(currentSecret),
    type: API_KEY_SECRET_TYPE,
    apiKey: key,
    ...(env ? { env } : {}),
  };
}

function opaqueFields(source: Record<string, unknown> | undefined): ProviderSecret {
  const fields: ProviderSecret = {};
  for (const [key, value] of Object.entries(source ?? {})) {
    if (!RESERVED_SECRET_FIELDS.has(key) && value !== undefined) {
      fields[key] = value;
    }
  }
  return fields;
}

function providerEnv(value: unknown): ProviderEnv | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return undefined;
  }
  const env: ProviderEnv = {};
  for (const [key, entry] of Object.entries(value)) {
    if (typeof entry === 'string') {
      env[key] = entry;
    }
  }
  return Object.keys(env).length > 0 ? env : undefined;
}

function withoutUndefined(secret: ProviderSecret): ProviderSecret {
  return Object.fromEntries(Object.entries(secret).filter(([, value]) => value !== undefined));
}

function expiresFromSecret(value: unknown, where: string): number {
  const iso = requiredSecretString(value, 'expiresAt', where, 'secret_unreadable');
  const expires = Date.parse(iso);
  if (!Number.isFinite(expires) || expires <= 0) {
    throw new PiCredentialStoreError(
      'secret_unreadable',
      `Connection secret${where} has an invalid expiresAt`,
    );
  }
  return expires;
}

function requiredSecretString(
  value: unknown,
  field: string,
  where: string,
  code: 'secret_unreadable' | 'credential_invalid',
): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new PiCredentialStoreError(
      code,
      `${field}${where} must be a non-empty string`,
    );
  }
  return value;
}

function invalidCredential(message: string): PiCredentialStoreError {
  return new PiCredentialStoreError('credential_invalid', message);
}

/** Resolves with `promise`, or rejects with the signal reason while waiting. */
function waitFor<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) {
    return promise;
  }
  signal.throwIfAborted();
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => {
      reject(signal.reason);
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      },
    );
  });
}
