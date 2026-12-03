import { describe, expect, it, vi } from 'vitest';
import {
  createFauxCore,
  createModels,
  createProvider,
  fauxAssistantMessage,
  fauxProvider,
  ModelsError,
  type Credential,
  type CredentialStore,
  type OAuthCredential,
  type OAuthAuth,
} from '@earendil-works/pi-ai';

import {
  PiConnectionCredentialStore,
  PiCredentialLockRegistry,
  PiCredentialStoreError,
  createPiConnectionBinding,
  fromPiCredential,
  toPiCredential,
  type PiConnectionCredentialBinding,
  type PiOfferingRegistration,
  type PiProviderRegistration,
} from '../../../src/api/ai-gateway/credentials/PiConnectionCredentialStore';
import { PlaintextCredentialVault } from '../../../src/api/ai-gateway/credentials/PlaintextCredentialVault';
import type { ProviderSecret } from '../../../src/api/ai-gateway/credentials/CredentialVault';
import type {
  ConnectCredentialRecord,
  OAuthRefreshClaimTarget,
  PodCredentialRepository,
} from '../../../src/api/ai-gateway/connect';
import { createDefaultProviderRegistry } from '../../../src/api/ai-gateway/providers/ProviderRegistry';
import type { AuthContext } from '../../../src/api/auth/AuthContext';

const WEB_ID = 'https://id.example/alice/profile/card#me';
const OTHER_WEB_ID = 'https://id.example/bob/profile/card#me';
const POD = 'https://pod.example/alice/';
const OTHER_POD = 'https://pod.example/bob/';
const PROVIDER = 'openai';
const RUNTIME_PROVIDER = 'openai';

const CONNECTION_A_ID = `credentials.ttl#local-${PROVIDER}-connection-a`;

const OWNER_AUTH: AuthContext = {
  type: 'solid',
  webId: WEB_ID,
  accessToken: 'caller-own-token',
  tokenType: 'Bearer',
};

const GATEWAY_AUTH: AuthContext = {
  type: 'solid',
  webId: WEB_ID,
  viaGatewayApiKey: true,
  internalInvocation: true,
  tokenType: 'Bearer',
};

function binding(overrides: Partial<PiConnectionCredentialBinding> = {}): PiConnectionCredentialBinding {
  return {
    webId: WEB_ID,
    podBaseUrl: POD,
    deployment: 'local',
    credentialId: CONNECTION_A_ID,
    credentialIri: `${POD}settings/credentials.ttl#local-${PROVIDER}-connection-a`,
    provider: PROVIDER,
    runtimeProviderIds: [RUNTIME_PROVIDER],
    authMode: 'deviceCodeOAuth',
    ...overrides,
  };
}

interface StoredRow extends ConnectCredentialRecord {
  version: number;
}

/**
 * In-memory stand-in for `PodConnectedCredentialRepository`: versioned rows,
 * explicit conflict errors and hooks that let a test interleave a revoke or a
 * competing write with an in-flight `modify`.
 */
class RecordingRepository implements PodCredentialRepository {
  public readonly rows = new Map<string, StoredRow>();
  private readonly refreshClaims = new Map<string, OAuthRefreshClaimTarget>();
  public readonly updateCalls: Array<{ credentialId: string; expectedVersion?: number; patch: Partial<ConnectCredentialRecord> }> = [];
  public readonly revokeCalls: Array<{ credentialId: string; expectedVersion?: number }> = [];
  public beforeUpdate?: (row: StoredRow) => Promise<void> | void;
  public beforeGet?: (row: StoredRow | undefined) => Promise<void> | void;
  public failNextUpdate?: Error;

  public put(record: ConnectCredentialRecord & { version?: number }): StoredRow {
    const stored: StoredRow = { ...structuredClone(record), version: record.version ?? 1 };
    this.rows.set(stored.id, stored);
    return stored;
  }

  public row(id: string): StoredRow {
    const stored = this.rows.get(id);
    if (!stored) throw new Error(`missing row ${id}`);
    return stored;
  }

  public async getCredentialById(input: {
    webId: string;
    provider: string;
    deployment: 'cloud' | 'local';
    credentialId: string;
  }): Promise<ConnectCredentialRecord | undefined> {
    const found = this.rows.get(input.credentialId);
    await this.beforeGet?.(found);
    return found ? structuredClone(found) : undefined;
  }

  public async listProviderCredentials(input: {
    webId: string;
    provider: string;
    deployment: 'cloud' | 'local';
  }): Promise<ConnectCredentialRecord[]> {
    return [...this.rows.values()]
      .filter((row) => row.webId === input.webId
        && row.provider === input.provider
        && row.deployment === input.deployment)
      .map((row) => structuredClone(row));
  }

  public async getActiveCredential(input: {
    webId: string;
    provider: string;
    deployment: 'cloud' | 'local';
  }): Promise<ConnectCredentialRecord | undefined> {
    return (await this.listProviderCredentials(input)).find((row) => row.status === 'active');
  }

  public async createCredential(record: Omit<ConnectCredentialRecord, 'id'> & { id?: string }): Promise<ConnectCredentialRecord> {
    const id = record.id ?? `credential-${this.rows.size + 1}`;
    return this.put({ ...record, id } as ConnectCredentialRecord);
  }

  public async upsertConnectedCredential(record: ConnectCredentialRecord): Promise<ConnectCredentialRecord> {
    return this.put(record);
  }

  public async claimOAuthRefresh(input: OAuthRefreshClaimTarget): Promise<boolean> {
    const row = this.rows.get(input.credentialId);
    if (!row || row.webId !== input.webId || row.version !== input.expectedVersion ||
      row.status !== 'active' || row.enabled === false || row.reauthRequired ||
      row.encryptedSecret.ciphertext !== input.expectedCiphertext ||
      [...this.refreshClaims.values()].some(claim =>
        claim.credentialId === input.credentialId && claim.tokenFingerprint === input.tokenFingerprint)) {
      return false;
    }
    this.refreshClaims.set(input.claimId, input);
    return true;
  }

  public async releaseOAuthRefresh(input: Parameters<NonNullable<PodCredentialRepository['releaseOAuthRefresh']>>[0]): Promise<boolean> {
    const row = this.rows.get(input.credentialId);
    if (!row || row.version !== input.expectedVersion || !this.holdsRefreshClaim(input.claimId, row)) return false;
    return this.refreshClaims.delete(input.claimId);
  }

  private holdsRefreshClaim(claimId: string, row: StoredRow): boolean {
    const claim = this.refreshClaims.get(claimId);
    return claim?.credentialId === row.id && claim.webId === row.webId
      && row.status === 'active' && row.enabled !== false
      && claim.expectedCiphertext === row.encryptedSecret.ciphertext;
  }

  public async updateCredential(input: {
    webId: string;
    provider: string;
    deployment: 'cloud' | 'local';
    credentialId: string;
    expectedVersion?: number;
    refreshClaimId?: string;
    patch: Partial<ConnectCredentialRecord>;
  }): Promise<ConnectCredentialRecord | undefined> {
    this.updateCalls.push({
      credentialId: input.credentialId,
      expectedVersion: input.expectedVersion,
      patch: input.patch,
    });
    if (this.failNextUpdate) {
      const error = this.failNextUpdate;
      this.failNextUpdate = undefined;
      throw error;
    }
    const row = this.rows.get(input.credentialId);
    if (!row) return undefined;
    await this.beforeUpdate?.(row);
    if (input.expectedVersion !== undefined && input.expectedVersion !== row.version) {
      throw new Error('credential_version_conflict');
    }
    if (input.refreshClaimId) {
      if (!this.holdsRefreshClaim(input.refreshClaimId, row)) throw new Error('credential_version_conflict');
      this.refreshClaims.delete(input.refreshClaimId);
    }
    Object.assign(row, input.patch, { version: row.version + 1 });
    return structuredClone(row);
  }

  public async revokeCredential(input: {
    webId: string;
    provider: string;
    deployment: 'cloud' | 'local';
    credentialId: string;
    expectedVersion?: number;
  }): Promise<ConnectCredentialRecord | undefined> {
    this.revokeCalls.push({ credentialId: input.credentialId, expectedVersion: input.expectedVersion });
    return this.updateCredential({
      ...input,
      patch: { status: 'revoked', enabled: false, health: 'disabled' },
    });
  }

  public async markReauthRequired(input: {
    webId: string;
    provider: string;
    deployment: 'cloud' | 'local';
    reason: string;
    credentialId?: string;
    expectedVersion?: number;
  }): Promise<ConnectCredentialRecord | undefined> {
    const row = input.credentialId ? this.rows.get(input.credentialId) : undefined;
    if (!row || row.status === 'revoked') return undefined;
    if (input.expectedVersion !== undefined && input.expectedVersion !== row.version) {
      throw new Error('credential_version_conflict');
    }
    row.reauthRequired = true;
    row.health = 'reauthRequired';
    return structuredClone(row);
  }

  public async disconnect(input: {
    webId: string;
    provider: string;
    deployment: 'cloud' | 'local';
  }): Promise<ConnectCredentialRecord | undefined> {
    const row = [...this.rows.values()].find((candidate) =>
      candidate.webId === input.webId
      && candidate.provider === input.provider
      && candidate.deployment === input.deployment);
    if (!row) return undefined;
    row.status = 'revoked';
    return structuredClone(row);
  }
}

const vault = new PlaintextCredentialVault();

async function rowFor(
  options: {
    webId?: string;
    podBaseUrl?: string;
    deployment?: 'cloud' | 'local';
    provider?: string;
    authMode?: 'apiKey' | 'deviceCodeOAuth' | 'local';
    secret?: ProviderSecret;
    version?: number;
    status?: 'active' | 'revoked';
    reauthRequired?: boolean;
    enabled?: boolean;
    health?: ConnectCredentialRecord['health'];
    idSuffix?: string;
    offeringId?: string;
  } = {},
): Promise<ConnectCredentialRecord> {
  const webId = options.webId ?? WEB_ID;
  const podBaseUrl = options.podBaseUrl ?? POD;
  const deployment = options.deployment ?? 'local';
  const provider = options.provider ?? PROVIDER;
  const authMode = options.authMode ?? 'deviceCodeOAuth';
  // `ConnectCredentialRecord.id` is the credential resource id the shared
  // model builds (`credentials.ttl#<key>`), exactly what the repository stores.
  const id = `credentials.ttl#${deployment}-${provider}-${options.idSuffix ?? 'connection-a'}`;
  const credentialIri = `${podBaseUrl}settings/credentials.ttl#${id.slice('credentials.ttl#'.length)}`;
  const secret = options.secret ?? oauthSecret();
  return {
    id,
    credentialIri,
    webId,
    provider,
    deployment,
    authMode,
    status: options.status ?? 'active',
    encryptedSecret: await vault.seal({ webId }, credentialIri, provider, secret),
    accountLabel: 'Alice',
    version: options.version ?? 1,
    reauthRequired: options.reauthRequired ?? false,
    enabled: options.enabled ?? true,
    health: options.health ?? 'healthy',
    // A stored connection names the offering it was created through; the
    // default follows its auth mode so a fixture never claims an OAuth
    // offering on an API-key row.
    metadata: {
      offeringId: options.offeringId
        ?? (authMode === 'apiKey' ? 'api-platform' : 'official-subscription'),
    },
  };
}

function oauthSecret(overrides: ProviderSecret = {}): ProviderSecret {
  return {
    type: 'deviceCodeOAuth',
    accessToken: 'access-old',
    refreshToken: 'refresh-old',
    expiresAt: new Date(1_000).toISOString(),
    scope: 'openid profile',
    idToken: 'header.payload.signature',
    accountId: 'acct-1',
    ...overrides,
  };
}

const OAUTH_OFFERING: PiOfferingRegistration = {
  id: 'official-subscription',
  kind: 'oauth-subscription',
  lifecycle: 'active',
  authModes: ['oauth', 'local'],
};

const API_KEY_OFFERING: PiOfferingRegistration = {
  id: 'api-platform',
  kind: 'api-platform',
  lifecycle: 'active',
  authModes: ['apiKey'],
};

function registration(
  offerings: PiOfferingRegistration[] = [OAUTH_OFFERING, API_KEY_OFFERING],
  deploymentAllowed = true,
): PiProviderRegistration {
  return {
    isProvidedInDeployment: () => deploymentAllowed,
    getProduct: () => ({ offerings }),
  };
}

function store(
  repository: RecordingRepository,
  options: {
    binding?: Partial<PiConnectionCredentialBinding>;
    auth?: AuthContext | null;
    providerRegistry?: PiProviderRegistration;
    verifyOwnership?: (input: unknown) => boolean | void | Promise<boolean | void>;
    locks?: PiCredentialLockRegistry;
  } = {},
): PiConnectionCredentialStore {
  return new PiConnectionCredentialStore({
    binding: binding(options.binding),
    credentialRepository: repository,
    vault,
    auth: options.auth === null ? undefined : options.auth ?? OWNER_AUTH,
    providerRegistry: options.providerRegistry ?? registration(),
    ...(options.verifyOwnership ? { verifyOwnership: options.verifyOwnership as never } : {}),
    ...(options.locks ? { locks: options.locks } : {}),
  });
}

async function repositoryWith(record: ConnectCredentialRecord): Promise<RecordingRepository> {
  const repository = new RecordingRepository();
  repository.put(record);
  return repository;
}

describe('PiConnectionCredentialStore binding', () => {
  it('rejects a binding whose IRI is not the canonical resource IRI for the Pod', () => {
    expect(() => new PiConnectionCredentialStore({
      binding: binding({ credentialIri: `${POD}settings/credentials.ttl#someone-else` }),
      credentialRepository: new RecordingRepository(),
      vault,
    })).toThrow(/canonical resource IRI/u);
  });

  it('rejects a non-canonical WebID or Pod root', () => {
    expect(() => store(new RecordingRepository(), { binding: { webId: 'https://ID.example/alice/profile/card#me' } }))
      .toThrow(PiCredentialStoreError);
    expect(() => store(new RecordingRepository(), { binding: { podBaseUrl: `${POD}?x=1` } }))
      .toThrow(/canonical HTTP\(S\) Pod root/u);
  });

  it('does not answer another pi provider id', async () => {
    const repository = await repositoryWith(await rowFor());
    const view = store(repository);
    // Fail closed: "no credential" would let pi consult ambient env for a
    // provider this view was never bound to.
    await expect(view.read('anthropic')).rejects.toMatchObject({ code: 'provider_not_bound' });
    await expect(view.read('OpenAI')).resolves.toMatchObject({ type: 'oauth', access: 'access-old' });
    await expect(view.modify('anthropic', async () => undefined)).rejects.toMatchObject({ code: 'provider_not_bound' });
  });
});

describe('PiConnectionCredentialStore read/list', () => {
  it('maps the OAuth secret without synthesizing or reading ambient state', async () => {
    const repository = await repositoryWith(await rowFor());
    const view = store(repository);
    await expect(view.read(RUNTIME_PROVIDER)).resolves.toEqual({
      type: 'oauth',
      access: 'access-old',
      refresh: 'refresh-old',
      expires: 1_000,
      scope: 'openid profile',
      idToken: 'header.payload.signature',
      accountId: 'acct-1',
    });
  });

  it('maps an API-key secret', async () => {
    const repository = await repositoryWith(await rowFor({
      authMode: 'apiKey',
      secret: { type: 'apiKey', apiKey: 'sk-test' },
    }));
    const view = store(repository, { binding: { authMode: 'apiKey' } });
    await expect(view.read(RUNTIME_PROVIDER)).resolves.toEqual({ type: 'api_key', key: 'sk-test' });
  });

  it('distinguishes a missing connection (error) from an absent provider (undefined)', async () => {
    const view = store(new RecordingRepository());
    await expect(view.read(RUNTIME_PROVIDER)).rejects.toMatchObject({ code: 'connection_missing' });
  });

  it('reports an unreadable secret instead of pretending the connection is missing', async () => {
    const record = await rowFor();
    record.encryptedSecret = { ...record.encryptedSecret, algorithm: 'AES-256-GCM' };
    const repository = await repositoryWith(record);
    const view = store(repository);
    await expect(view.read(RUNTIME_PROVIDER)).rejects.toMatchObject({ code: 'secret_unreadable' });
  });

  it('lists metadata only for a usable connection and hides secrets', async () => {
    const repository = await repositoryWith(await rowFor());
    const view = store(repository);
    const listed = await view.list();
    expect(listed).toEqual([{ providerId: RUNTIME_PROVIDER, type: 'oauth' }]);
    expect(JSON.stringify(listed)).not.toContain('access-old');
    expect(JSON.stringify(listed)).not.toContain('sk-');
  });

  it('keeps a re-login record visible and blocks renewal until the owner reconnects', async () => {
    const repository = await repositoryWith(await rowFor({ reauthRequired: true, health: 'reauthRequired' }));
    const view = store(repository);
    await expect(view.list()).resolves.toEqual([{ providerId: RUNTIME_PROVIDER, type: 'oauth' }]);
    await expect(view.read(RUNTIME_PROVIDER)).resolves.toMatchObject({ type: 'oauth', access: 'access-old' });

    await expect(view.modify(RUNTIME_PROVIDER, async () => {
      throw new Error('credential in re-login state must not be refreshed');
    })).rejects.toMatchObject({ code: 'credential_refresh_pending' });
    expect(repository.row(CONNECTION_A_ID).reauthRequired).toBe(true);
  });

  it('lists nothing and refuses to read a revoked or disabled connection', async () => {
    for (const state of [
      { status: 'revoked' as const, enabled: false, health: 'disabled' as const },
      { status: 'active' as const, enabled: false, health: 'disabled' as const },
    ]) {
      const repository = await repositoryWith(await rowFor(state));
      const view = store(repository);
      await expect(view.list()).resolves.toEqual([]);
      await expect(view.read(RUNTIME_PROVIDER)).rejects.toMatchObject({ code: 'connection_inactive' });
    }
  });

  it('rejects a row that does not match the bound resource', async () => {
    const record = await rowFor();
    const repository = await repositoryWith(record);
    const other = store(repository, {
      binding: {
        credentialId: record.id.replace('connection-a', 'connection-b'),
        credentialIri: record.credentialIri.replace('connection-a', 'connection-b'),
      },
    });
    await expect(other.read(RUNTIME_PROVIDER)).rejects.toMatchObject({ code: 'connection_missing' });
  });
});

describe('PiConnectionCredentialStore isolation', () => {
  it('keeps two accounts of one provider independent', async () => {
    const accountA = await rowFor({ idSuffix: 'account-a', secret: oauthSecret({ accessToken: 'access-a', accountId: 'acct-a' }) });
    const accountB = await rowFor({ idSuffix: 'account-b', secret: oauthSecret({ accessToken: 'access-b', accountId: 'acct-b' }) });
    const repository = new RecordingRepository();
    repository.put(accountA);
    repository.put(accountB);

    const viewA = store(repository, {
      binding: { credentialId: accountA.id, credentialIri: accountA.credentialIri },
    });
    const viewB = store(repository, {
      binding: { credentialId: accountB.id, credentialIri: accountB.credentialIri },
    });

    await viewA.modify(RUNTIME_PROVIDER, async (current) => ({ ...(current as OAuthCredential), access: 'access-a-new' }));
    await expect(viewA.read(RUNTIME_PROVIDER)).resolves.toMatchObject({ access: 'access-a-new' });
    await expect(viewB.read(RUNTIME_PROVIDER)).resolves.toMatchObject({ access: 'access-b' });
    expect(repository.row(accountB.id).version).toBe(1);
  });

  it('refuses a row from another WebID even if its resource id matches', async () => {
    // A repository bug or a shared-id collision must not let Bob's row answer
    // Alice's view: the row is read, then rejected as a binding mismatch.
    const foreign = await rowFor({ webId: OTHER_WEB_ID, podBaseUrl: OTHER_POD });
    const repository = await repositoryWith(foreign);
    const view = store(repository);
    await expect(view.read(RUNTIME_PROVIDER)).rejects.toMatchObject({ code: 'connection_mismatch' });
    await expect(view.modify(RUNTIME_PROVIDER, async () => undefined))
      .rejects.toMatchObject({ code: 'connection_mismatch' });
    expect(repository.updateCalls).toHaveLength(0);
  });
});

describe('PiConnectionCredentialStore modify', () => {
  it('writes the full payload, rotated token and expiry under the version it read', async () => {
    const repository = await repositoryWith(await rowFor());
    const view = store(repository);
    const committed = await view.modify(RUNTIME_PROVIDER, async (current) => ({
      ...(current as OAuthCredential),
      access: 'access-new',
      refresh: 'refresh-new',
      expires: 2_000,
    }));
    expect(committed).toMatchObject({ type: 'oauth', access: 'access-new', refresh: 'refresh-new', expires: 2_000 });
    const stored = repository.row(CONNECTION_A_ID);
    expect(stored.version).toBe(2);
    expect(stored.expiresAt?.toISOString()).toBe(new Date(2_000).toISOString());
    expect(repository.updateCalls[0].expectedVersion).toBe(1);
    const secret = await vault.open({ webId: WEB_ID }, stored.credentialIri, stored.provider, stored.encryptedSecret);
    expect(secret).toMatchObject({
      type: 'deviceCodeOAuth',
      accessToken: 'access-new',
      refreshToken: 'refresh-new',
      expiresAt: new Date(2_000).toISOString(),
      // Opaque fields the refresh did not return survive the round trip.
      scope: 'openid profile',
      idToken: 'header.payload.signature',
      accountId: 'acct-1',
    });
  });

  it('treats undefined as "leave unchanged" and resolves with the stored credential', async () => {
    const repository = await repositoryWith(await rowFor());
    const view = store(repository);
    await expect(view.modify(RUNTIME_PROVIDER, async () => undefined))
      .resolves.toMatchObject({ access: 'access-old' });
    expect(repository.updateCalls).toHaveLength(0);
    expect(repository.row(CONNECTION_A_ID).version).toBe(1);
    await expect(store(repository, { locks: new PiCredentialLockRegistry() })
      .modify(RUNTIME_PROVIDER, async () => undefined)).resolves.toMatchObject({ access: 'access-old' });
  });

  it('reserves the stored token across independent lock registries', async () => {
    const repository = await repositoryWith(await rowFor());
    const first = store(repository, { locks: new PiCredentialLockRegistry() });
    const second = store(repository, { locks: new PiCredentialLockRegistry() });
    let entered!: () => void;
    let release!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    const renewal = first.modify(RUNTIME_PROVIDER, async (current) => {
      entered();
      await gate;
      return { ...(current as OAuthCredential), refresh: 'refresh-rotated' };
    });
    await started;
    try {
      await expect(second.modify(RUNTIME_PROVIDER, async () => {
        throw new Error('second callback must not run');
      })).rejects.toMatchObject({ code: 'credential_refresh_pending' });
    } finally {
      release();
      await renewal;
    }
    expect(repository.updateCalls).toHaveLength(1);
    await expect(second.read(RUNTIME_PROVIDER)).resolves.toMatchObject({ refresh: 'refresh-rotated' });
  });

  it('releases a reservation cancelled before the OAuth exchange and permits an independent retry', async () => {
    const repository = await repositoryWith(await rowFor());
    const controller = new AbortController();
    const reason = new Error('caller cancelled after reservation');
    const claim = repository.claimOAuthRefresh.bind(repository);
    vi.spyOn(repository, 'claimOAuthRefresh').mockImplementationOnce(async (input) => {
      const reserved = await claim(input);
      expect(reserved).toBe(true);
      controller.abort(reason);
      return reserved;
    });
    const exchange = vi.fn();

    await expect(store(repository).modify(RUNTIME_PROVIDER, exchange, { signal: controller.signal }))
      .rejects.toBe(reason);
    expect(exchange).not.toHaveBeenCalled();
    expect(repository.row(CONNECTION_A_ID).version).toBe(1);

    const next = store(repository, { locks: new PiCredentialLockRegistry() });
    await expect(next.modify(RUNTIME_PROVIDER, async (current) => ({
      ...(current as OAuthCredential),
      access: 'access-after-cancellation',
      refresh: 'refresh-after-cancellation',
    }))).resolves.toMatchObject({
      access: 'access-after-cancellation',
      refresh: 'refresh-after-cancellation',
    });
    expect(repository.updateCalls).toHaveLength(1);
    expect(repository.row(CONNECTION_A_ID).version).toBe(2);
  });

  it('blocks an independent retry when cancellation interrupts an already-started OAuth exchange', async () => {
    const repository = await repositoryWith(await rowFor());
    const controller = new AbortController();
    const reason = new Error('caller cancelled while provider outcome was unknown');
    let entered!: () => void;
    const started = new Promise<void>((resolve) => { entered = resolve; });
    const operation = store(repository).modify(RUNTIME_PROVIDER, () => new Promise((_, reject) => {
      controller.signal.addEventListener('abort', () => reject(controller.signal.reason), { once: true });
      entered();
    }), { signal: controller.signal });

    await started;
    controller.abort(reason);
    await expect(operation).rejects.toBe(reason);
    expect(repository.updateCalls).toHaveLength(0);
    expect(repository.row(CONNECTION_A_ID)).toMatchObject({ version: 1, reauthRequired: true });

    const exchange = vi.fn();
    const next = store(repository, { locks: new PiCredentialLockRegistry() });
    await expect(next.modify(RUNTIME_PROVIDER, exchange))
      .rejects.toMatchObject({ code: 'credential_refresh_pending' });
    expect(exchange).not.toHaveBeenCalled();
  });

  it('retains a completed token rotation when the caller cancels during the exchange', async () => {
    const repository = await repositoryWith(await rowFor());
    const controller = new AbortController();

    await store(repository).modify(RUNTIME_PROVIDER, async (current) => {
      controller.abort(new Error('caller disconnected before receiving the provider response'));
      return {
        ...(current as OAuthCredential),
        access: 'access-returned-by-provider',
        refresh: 'refresh-returned-by-provider',
      };
    }, { signal: controller.signal });

    expect(repository.updateCalls).toHaveLength(1);
    expect(repository.row(CONNECTION_A_ID).version).toBe(2);
    await expect(store(repository, { locks: new PiCredentialLockRegistry() }).read(RUNTIME_PROVIDER))
      .resolves.toMatchObject({ access: 'access-returned-by-provider', refresh: 'refresh-returned-by-provider' });
  });

  it('blocks a new writer after the refresh outcome becomes unknown', async () => {
    const repository = await repositoryWith(await rowFor());
    await expect(store(repository).modify(RUNTIME_PROVIDER, async () => {
      throw new Error('provider response lost');
    })).rejects.toThrow('provider response lost');
    expect(repository.row(CONNECTION_A_ID).reauthRequired).toBe(true);
    await expect(store(repository, { locks: new PiCredentialLockRegistry() }).modify(RUNTIME_PROVIDER, async () => {
      throw new Error('second callback must not run');
    })).rejects.toMatchObject({ code: 'credential_refresh_pending' });
  });

  it('rejects a version conflict without overwriting the newer row', async () => {
    const repository = await repositoryWith(await rowFor());
    const view = store(repository);
    repository.beforeUpdate = (row) => {
      // A concurrent writer commits after our read and before our write.
      row.version += 1;
    };
    await expect(view.modify(RUNTIME_PROVIDER, async (current) => ({
      ...(current as OAuthCredential),
      access: 'stale-write',
    }))).rejects.toMatchObject({ code: 'credential_commit_conflict' });
    expect(repository.row(CONNECTION_A_ID).version).toBe(2);
  });

  it('propagates a failed commit and leaves no rotated secret behind', async () => {
    const repository = await repositoryWith(await rowFor());
    const view = store(repository);
    repository.failNextUpdate = new Error('pod_write_failed');
    await expect(view.modify(RUNTIME_PROVIDER, async (current) => ({
      ...(current as OAuthCredential),
      access: 'access-lost',
      refresh: 'refresh-rotated',
    }))).rejects.toThrow('pod_write_failed');
    const stored = repository.row(CONNECTION_A_ID);
    const secret = await vault.open({ webId: WEB_ID }, stored.credentialIri, stored.provider, stored.encryptedSecret);
    expect(secret).toMatchObject({ accessToken: 'access-old', refreshToken: 'refresh-old' });
    expect(stored.version).toBe(1);
  });

  it('does not commit after the connection is revoked during the callback', async () => {
    const repository = await repositoryWith(await rowFor());
    const view = store(repository);
    await expect(view.modify(RUNTIME_PROVIDER, async (current) => {
      // A concurrent revoke commits while pi's refresh is in flight.
      repository.row(CONNECTION_A_ID).status = 'revoked';
      repository.row(CONNECTION_A_ID).enabled = false;
      repository.row(CONNECTION_A_ID).version += 1;
      return { ...(current as OAuthCredential), access: 'after-revoke' };
    })).rejects.toMatchObject({ code: 'credential_commit_conflict' });
    expect(repository.row(CONNECTION_A_ID).status).toBe('revoked');
    const secret = await vault.open(
      { webId: WEB_ID },
      repository.row(CONNECTION_A_ID).credentialIri,
      PROVIDER,
      repository.row(CONNECTION_A_ID).encryptedSecret,
    );
    expect(secret.accessToken).toBe('access-old');
  });

  it('serializes a concurrent delete behind an in-flight modify', async () => {
    const repository = await repositoryWith(await rowFor());
    const view = store(repository);
    let releaseRefresh!: () => void;
    const refreshGate = new Promise<void>((resolve) => { releaseRefresh = resolve; });
    let deleteCompleted = false;

    const modification = view.modify(RUNTIME_PROVIDER, async (current) => {
      await refreshGate;
      return { ...(current as OAuthCredential), access: 'rotated' };
    });
    const deletion = view.delete(RUNTIME_PROVIDER).then(() => { deleteCompleted = true; });

    await new Promise((resolve) => setTimeout(resolve, 10));
    // The delete waits for the lock instead of revoking under the refresh.
    expect(deleteCompleted).toBe(false);
    expect(repository.revokeCalls).toHaveLength(0);

    releaseRefresh();
    await expect(modification).resolves.toMatchObject({ access: 'rotated' });
    await deletion;
    expect(repository.revokeCalls).toEqual([{ credentialId: CONNECTION_A_ID, expectedVersion: 2 }]);
    expect(repository.row(CONNECTION_A_ID)).toMatchObject({ status: 'revoked', version: 3 });
  });

  it('refuses to start a modification whose lock wait was aborted', async () => {
    const repository = await repositoryWith(await rowFor());
    const view = store(repository);
    let releaseRefresh!: () => void;
    const refreshGate = new Promise<void>((resolve) => { releaseRefresh = resolve; });

    const first = view.modify(RUNTIME_PROVIDER, async (current) => {
      await refreshGate;
      return { ...(current as OAuthCredential), access: 'first' };
    });
    const controller = new AbortController();
    let secondRan = false;
    const second = view.modify(RUNTIME_PROVIDER, async () => {
      secondRan = true;
      return undefined;
    }, { signal: controller.signal });

    controller.abort(new Error('caller_cancelled'));
    await expect(second).rejects.toThrow('caller_cancelled');
    expect(secondRan).toBe(false);
    releaseRefresh();
    await expect(first).resolves.toMatchObject({ access: 'first' });
  });

  it('keeps a third writer waiting behind the running one after a waiter aborts', async () => {
    const repository = await repositoryWith(await rowFor());
    const view = store(repository);
    let releaseRefresh!: () => void;
    const refreshGate = new Promise<void>((resolve) => { releaseRefresh = resolve; });
    const order: string[] = [];

    const first = view.modify(RUNTIME_PROVIDER, async (current) => {
      order.push('first:start');
      await refreshGate;
      order.push('first:end');
      return { ...(current as OAuthCredential), access: 'first' };
    });
    const controller = new AbortController();
    const aborted = view.modify(RUNTIME_PROVIDER, async () => {
      order.push('aborted:ran');
      return undefined;
    }, { signal: controller.signal });
    controller.abort(new Error('caller_cancelled'));
    await expect(aborted).rejects.toThrow('caller_cancelled');

    const third = view.modify(RUNTIME_PROVIDER, async (current) => {
      order.push('third:start');
      return { ...(current as OAuthCredential), access: 'third' };
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(order).toEqual(['first:start']);

    releaseRefresh();
    await first;
    await expect(third).resolves.toMatchObject({ access: 'third' });
    expect(order).toEqual(['first:start', 'first:end', 'third:start']);
    expect(repository.row(CONNECTION_A_ID).version).toBe(3);
  });

  it('refuses to write without proven ownership, before invoking the callback', async () => {
    const repository = await repositoryWith(await rowFor());
    let called = false;
    const callback = async (): Promise<undefined> => {
      called = true;
      return undefined;
    };

    const servicePrincipal = store(repository, { auth: GATEWAY_AUTH });
    await expect(servicePrincipal.modify(RUNTIME_PROVIDER, callback))
      .rejects.toMatchObject({ code: 'ownership_unverified' });

    // No caller attached at all: the view still cannot prove the owner, so a
    // background refresh must inject its own proof rather than borrow one.
    const anonymous = store(repository, { auth: null });
    await expect(anonymous.modify(RUNTIME_PROVIDER, callback))
      .rejects.toMatchObject({ code: 'ownership_unverified' });

    expect(called).toBe(false);
    expect(repository.updateCalls).toHaveLength(0);
  });

  it('accepts a service principal only when the injected verifier approves it', async () => {
    const repository = await repositoryWith(await rowFor());
    const verified = store(repository, {
      auth: GATEWAY_AUTH,
      verifyOwnership: () => true,
    });
    await expect(verified.modify(RUNTIME_PROVIDER, async (current) => ({
      ...(current as OAuthCredential),
      access: 'verified',
    }))).resolves.toMatchObject({ access: 'verified' });

    const rejected = store(repository, {
      auth: GATEWAY_AUTH,
      verifyOwnership: () => false,
    });
    await expect(rejected.modify(RUNTIME_PROVIDER, async () => undefined))
      .rejects.toMatchObject({ code: 'ownership_unverified' });
  });

  it('rejects a callback credential of the wrong type', async () => {
    const repository = await repositoryWith(await rowFor());
    const view = store(repository);
    await expect(view.modify(RUNTIME_PROVIDER, async () => ({ type: 'api_key', key: 'sk-x' })))
      .rejects.toMatchObject({ code: 'credential_type_mismatch' });
    expect(repository.updateCalls).toHaveLength(0);
  });
});

describe('PiConnectionCredentialStore unsupported modes', () => {
  it('fails local-auth connections without invoking the callback', async () => {
    const repository = await repositoryWith(await rowFor({ authMode: 'local', secret: { type: 'local' } }));
    const view = store(repository, { binding: { authMode: 'local' } });
    let called = false;
    await expect(view.read(RUNTIME_PROVIDER)).rejects.toMatchObject({ code: 'unsupported_mode' });
    await expect(view.list()).resolves.toEqual([]);
    await expect(view.modify(RUNTIME_PROVIDER, async () => {
      called = true;
      return undefined;
    })).rejects.toMatchObject({ code: 'unsupported_mode' });
    await expect(view.delete(RUNTIME_PROVIDER)).rejects.toMatchObject({ code: 'unsupported_mode' });
    expect(called).toBe(false);
    expect(repository.updateCalls).toHaveLength(0);
  });

  it('fails a Cloud deployment the real catalog does not provide', async () => {
    // `custom` is a Local-only capability: in Cloud the user does not own the
    // endpoint the credential would point at.
    const customRecord = await rowFor({
      deployment: 'cloud',
      podBaseUrl: 'https://storage.example/alice/',
      provider: 'custom',
      authMode: 'apiKey',
      secret: { type: 'apiKey', apiKey: 'sk-custom' },
      idSuffix: 'custom',
      offeringId: 'openai-compatible',
    });
    const customRepository = await repositoryWith(customRecord);
    const customView = store(customRepository, {
      binding: {
        deployment: 'cloud',
        podBaseUrl: 'https://storage.example/alice/',
        provider: 'custom',
        runtimeProviderIds: ['custom'],
        authMode: 'apiKey',
        credentialId: customRecord.id,
        credentialIri: customRecord.credentialIri,
      },
      providerRegistry: createDefaultProviderRegistry() as unknown as PiProviderRegistration,
    });
    await expect(customView.read('custom')).rejects.toMatchObject({ code: 'unsupported_mode' });
    await expect(customView.list()).resolves.toEqual([]);

    // The same provider stays usable in Local, where the endpoint is the user's.
    const localRecord = await rowFor({
      provider: 'custom',
      authMode: 'apiKey',
      secret: { type: 'apiKey', apiKey: 'sk-custom' },
      idSuffix: 'custom',
      offeringId: 'openai-compatible',
    });
    const localView = store(await repositoryWith(localRecord), {
      binding: {
        provider: 'custom',
        runtimeProviderIds: ['custom'],
        authMode: 'apiKey',
        credentialId: localRecord.id,
        credentialIri: localRecord.credentialIri,
      },
      providerRegistry: createDefaultProviderRegistry() as unknown as PiProviderRegistration,
    });
    await expect(localView.read('custom')).resolves.toMatchObject({ type: 'api_key', key: 'sk-custom' });
  });

  it('fails an offering the catalog retired', async () => {
    const repository = await repositoryWith(await rowFor());
    const retired = {
      isProvidedInDeployment: () => true,
      getProduct: () => ({
        offerings: [{
          id: 'official-subscription',
          kind: 'oauth-subscription',
          lifecycle: 'unavailable',
          authModes: ['oauth'],
        }],
      }),
    };
    const view = store(repository, {
      providerRegistry: retired,
      binding: { offeringId: 'official-subscription' },
    });
    await expect(view.read(RUNTIME_PROVIDER)).rejects.toMatchObject({ code: 'unsupported_mode' });
  });

  it('fails an offering that does not accept the connection auth mode', async () => {
    const repository = await repositoryWith(await rowFor());
    const apiOnly = registration([{
      id: 'official-subscription',
      kind: 'oauth-subscription',
      lifecycle: 'active',
      authModes: ['apiKey'],
    }]);
    const view = store(repository, {
      providerRegistry: apiOnly,
      binding: { offeringId: 'official-subscription' },
    });
    await expect(view.read(RUNTIME_PROVIDER)).rejects.toMatchObject({ code: 'unsupported_mode' });
  });
});

describe('PiConnectionCredentialStore delete', () => {
  it('revokes the exact connection with the version it read', async () => {
    const repository = await repositoryWith(await rowFor());
    const view = store(repository);
    await view.delete(RUNTIME_PROVIDER);
    expect(repository.revokeCalls).toEqual([{
      credentialId: CONNECTION_A_ID,
      expectedVersion: 1,
    }]);
    const stored = repository.row(CONNECTION_A_ID);
    expect(stored.status).toBe('revoked');
    expect(stored.enabled).toBe(false);
    await expect(view.read(RUNTIME_PROVIDER)).rejects.toMatchObject({ code: 'connection_inactive' });
  });

  it('is a no-op for an already revoked connection', async () => {
    const repository = await repositoryWith(await rowFor({ status: 'revoked', enabled: false, health: 'disabled' }));
    const view = store(repository);
    await view.delete(RUNTIME_PROVIDER);
    expect(repository.revokeCalls).toHaveLength(0);
  });

  it('fails an unsupported provider id instead of deleting something else', async () => {
    const repository = await repositoryWith(await rowFor());
    const view = store(repository);
    await expect(view.delete('anthropic')).rejects.toMatchObject({ code: 'provider_not_bound' });
    expect(repository.revokeCalls).toHaveLength(0);
  });
});

describe('PiConnectionCredentialStore through pi model auth', () => {
  function piProvider(oauth: OAuthAuth, id = RUNTIME_PROVIDER) {
    const faux = createFauxCore({ provider: id });
    return createProvider({
      id,
      name: 'Synthetic subscription',
      auth: { oauth },
      models: [{
        id: 'model-1',
        name: 'Model 1',
        api: faux.api,
        provider: id,
        baseUrl: 'https://upstream.example/v1',
        input: ['text'],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        reasoning: false,
        contextWindow: 1_000,
        maxTokens: 100,
      }],
      api: faux,
    });
  }

  it('refreshes once under concurrency and persists the rotated token', async () => {
    const repository = await repositoryWith(await rowFor({ secret: oauthSecret({ expiresAt: new Date(1_000).toISOString() }) }));
    const locks = new PiCredentialLockRegistry();
    const viewA = store(repository, { locks });
    const viewB = store(repository, { locks });

    let refreshCalls = 0;
    let releaseRefresh!: () => void;
    const refreshGate = new Promise<void>((resolve) => { releaseRefresh = resolve; });
    const oauth: OAuthAuth = {
      name: 'Synthetic subscription',
      async login() { throw new Error('not used'); },
      async refresh(credential) {
        refreshCalls += 1;
        await refreshGate;
        return { ...credential, access: 'access-refreshed', refresh: 'refresh-rotated', expires: Date.now() + 3_600_000 };
      },
      async toAuth(credential) {
        return { apiKey: credential.access };
      },
    };

    const provider = piProvider(oauth);
    const modelsA = createModels({ credentials: viewA as CredentialStore });
    modelsA.setProvider(provider);
    const modelsB = createModels({ credentials: viewB as CredentialStore });
    modelsB.setProvider(provider);

    const first = modelsA.getAuth(RUNTIME_PROVIDER);
    const second = modelsB.getAuth(RUNTIME_PROVIDER);
    // Let both calls reach the lock before the refresh is allowed to finish.
    await new Promise((resolve) => setTimeout(resolve, 10));
    releaseRefresh();

    await expect(first).resolves.toMatchObject({ auth: { apiKey: 'access-refreshed' } });
    await expect(second).resolves.toMatchObject({ auth: { apiKey: 'access-refreshed' } });
    expect(refreshCalls).toBe(1);
    expect(repository.updateCalls).toHaveLength(1);
    expect(repository.row(CONNECTION_A_ID).version).toBe(2);
  });

  it('surfaces a failed commit as a pi auth error, not a successful refresh', async () => {
    const repository = await repositoryWith(await rowFor());
    const view = store(repository);
    const oauth: OAuthAuth = {
      name: 'Synthetic subscription',
      async login() { throw new Error('not used'); },
      async refresh(credential) {
        return { ...credential, access: 'access-refreshed', refresh: 'refresh-rotated', expires: Date.now() + 3_600_000 };
      },
      async toAuth(credential) {
        return { apiKey: credential.access };
      },
    };
    const models = createModels({ credentials: view as CredentialStore });
    models.setProvider(piProvider(oauth));
    repository.failNextUpdate = new Error('pod_write_failed');

    const failure = await models.getAuth(RUNTIME_PROVIDER).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(ModelsError);
    expect((failure as ModelsError).code).toBe('auth');
    expect(repository.row(CONNECTION_A_ID).version).toBe(1);
  });

  it('resolves API-key auth from the stored connection only', async () => {
    const repository = await repositoryWith(await rowFor({
      authMode: 'apiKey',
      secret: { type: 'apiKey', apiKey: 'sk-stored' },
    }));
    const view = store(repository, { binding: { authMode: 'apiKey' } });
    const provider = createProvider({
      id: RUNTIME_PROVIDER,
      auth: {
        apiKey: {
          name: 'Synthetic key',
          async resolve({ credential }) {
            return credential?.key ? { auth: { apiKey: credential.key } } : undefined;
          },
        },
      },
      models: [],
      api: { stream: () => { throw new Error('not used'); }, streamSimple: () => { throw new Error('not used'); } },
    });
    const models = createModels({ credentials: view as CredentialStore });
    models.setProvider(provider);
    await expect(models.getAuth(RUNTIME_PROVIDER)).resolves.toMatchObject({ auth: { apiKey: 'sk-stored' } });

    const empty = createModels({ credentials: view as CredentialStore });
    empty.setProvider(provider);
    await view.delete(RUNTIME_PROVIDER);
    await expect(empty.getAuth(RUNTIME_PROVIDER)).rejects.toMatchObject({ code: 'auth' });
  });

  it('does not fall back to another provider env when this connection is inactive', async () => {
    const repository = await repositoryWith(await rowFor({ status: 'revoked', enabled: false, health: 'disabled' }));
    const view = store(repository);
    const provider = createProvider({
      id: RUNTIME_PROVIDER,
      auth: {
        apiKey: {
          name: 'Ambient fallback',
          async resolve() { return { auth: { apiKey: 'ambient-key' } }; },
        },
      },
      models: [],
      api: { stream: () => { throw new Error('not used'); }, streamSimple: () => { throw new Error('not used'); } },
    });
    const models = createModels({ credentials: view as CredentialStore });
    models.setProvider(provider);
    const result = await models.getAuth(RUNTIME_PROVIDER).catch((error: unknown) => error);
    expect(result).toBeInstanceOf(ModelsError);
    expect((result as ModelsError).code).toBe('auth');
  });
});

describe('createPiConnectionBinding', () => {
  it('derives the binding from a stored connection row', async () => {
    const record = await rowFor();
    const derived = createPiConnectionBinding({
      record,
      podBaseUrl: POD,
      runtimeProviderIds: [RUNTIME_PROVIDER],
    });
    expect(derived).toMatchObject({
      webId: WEB_ID,
      podBaseUrl: POD,
      deployment: 'local',
      credentialId: record.id,
      credentialIri: record.credentialIri,
      provider: PROVIDER,
      runtimeProviderIds: [RUNTIME_PROVIDER],
      authMode: 'deviceCodeOAuth',
      offeringId: 'official-subscription',
    });
    expect(Object.isFrozen(derived)).toBe(true);
  });

  it('rejects a row whose id or IRI is not canonical, or a deployment mismatch', async () => {
    const record = await rowFor();
    expect(() => createPiConnectionBinding({
      record: { ...record, id: 'local-openai-bare-key' },
      podBaseUrl: POD,
      runtimeProviderIds: [RUNTIME_PROVIDER],
    })).toThrow(/canonical resource id/u);

    expect(() => createPiConnectionBinding({
      record,
      podBaseUrl: OTHER_POD,
      runtimeProviderIds: [RUNTIME_PROVIDER],
    })).toThrow(/canonical resource IRI/u);
  });

  it('rejects a row whose WebID disagrees with its secret envelope', async () => {
    const record = await rowFor();
    expect(() => createPiConnectionBinding({
      record: { ...record, webId: OTHER_WEB_ID },
      podBaseUrl: POD,
      runtimeProviderIds: [RUNTIME_PROVIDER],
    })).toThrow(/does not match the secret envelope WebID/u);
  });

  it('lets the caller pin the runtime ids and offering the registration publishes', async () => {
    const record = await rowFor({ provider: 'bailian', authMode: 'apiKey', secret: { type: 'apiKey', apiKey: 'sk-b' } });
    const derived = createPiConnectionBinding({
      record,
      podBaseUrl: POD,
      runtimeProviderIds: ['bailian-token-plan'],
      offeringId: 'token-plan',
    });
    expect(derived.runtimeProviderIds).toEqual(['bailian-token-plan']);
    expect(derived.offeringId).toBe('token-plan');
  });
});

describe('pi credential mapping helpers', () => {
  it('keeps provider env values on an API-key credential', () => {
    const credential = toPiCredential({
      type: 'apiKey',
      apiKey: 'sk-cf',
      env: { CLOUDFLARE_ACCOUNT_ID: 'acct' },
    }, 'apiKey');
    expect(credential).toEqual({
      type: 'api_key',
      key: 'sk-cf',
      env: { CLOUDFLARE_ACCOUNT_ID: 'acct' },
    });
    expect(fromPiCredential(credential, { type: 'apiKey', apiKey: 'old', accountLabel: 'kept' }, 'apiKey'))
      .toEqual({ type: 'apiKey', apiKey: 'sk-cf', accountLabel: 'kept', env: { CLOUDFLARE_ACCOUNT_ID: 'acct' } });
  });

  it('round-trips opaque OAuth fields and converts the expiry', () => {
    const secret = oauthSecret();
    const credential = toPiCredential(secret, 'deviceCodeOAuth');
    expect(credential).toMatchObject({ type: 'oauth', expires: 1_000 });
    expect(fromPiCredential(credential, secret, 'deviceCodeOAuth')).toMatchObject({
      type: 'deviceCodeOAuth',
      accessToken: 'access-old',
      refreshToken: 'refresh-old',
      expiresAt: new Date(1_000).toISOString(),
      accountId: 'acct-1',
    });
  });

  it('treats a connection without any expiry as already expired, so pi refreshes it', () => {
    expect(toPiCredential({ type: 'deviceCodeOAuth', accessToken: 'a', refreshToken: 'r' }, 'deviceCodeOAuth'))
      .toMatchObject({ type: 'oauth', access: 'a', refresh: 'r', expires: 0 });
  });

  it('never treats an incomplete secret as a usable credential', () => {
    expect(() => toPiCredential({ type: 'deviceCodeOAuth', accessToken: 'a' }, 'deviceCodeOAuth'))
      .toThrow(PiCredentialStoreError);
    expect(() => toPiCredential({ type: 'deviceCodeOAuth', accessToken: 'a', refreshToken: 'r', expiresAt: 'soon' }, 'deviceCodeOAuth'))
      .toThrow(/expiresAt/u);
    expect(() => toPiCredential({ type: 'apiKey' }, 'apiKey')).toThrow(/apiKey/u);
  });

  it('refuses to persist a local connection or an ill-typed credential', () => {
    expect(() => fromPiCredential({ type: 'oauth', access: 'a', refresh: 'r', expires: 1 }, {}, 'local'))
      .toThrow(PiCredentialStoreError);
    expect(() => fromPiCredential({ type: 'api_key' }, {}, 'deviceCodeOAuth'))
      .toThrow(/API key for an OAuth connection/u);
  });

  it('keeps faux streaming available for the integration fixtures', async () => {
    const faux = fauxProvider();
    faux.setResponses([fauxAssistantMessage('hello')]);
    const models = createModels();
    models.setProvider(faux.provider);
    const message = await models.completeSimple(faux.getModel(), {
      messages: [{ role: 'user', content: 'hi', timestamp: Date.now() }],
    });
    expect(message.content).toEqual([{ type: 'text', text: 'hello' }]);
  });
});
