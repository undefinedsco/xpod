import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  LocalOAuthRegistrationError,
  LocalOAuthRegistrationRepository,
  localOAuthRegistrationDatabasePath,
  type LocalOAuthRegistrationInput,
} from '../../../src/api/ai-gateway/credentials/LocalOAuthRegistrationRepository';
import { SecretCellCredentialVault } from '../../../src/api/ai-gateway/credentials/SecretCellCredentialVault';
import type { CredentialVault } from '../../../src/api/ai-gateway/credentials/CredentialVault';
import { PlaintextCredentialVault } from '../../../src/api/ai-gateway/credentials/PlaintextCredentialVault';
import {
  DeploymentRootKeyProvider,
  SecretCellVault,
} from '../../../src/security/secret-cell';

const TEST_ROOT = join(process.cwd(), '.test-data', 'pi-siwc-local-credentials');
const OWNER_A = 'https://id.example.test/alice/profile/card#me';
const OWNER_B = 'https://id.example.test/bob/profile/card#me';
const POD_A = 'https://pod.example.test/alice/';
const POD_B = 'https://pod.example.test/bob/';
const ISSUER = 'https://auth.openai.com';
const SUBJECT = 'subject-alice';
const CLIENT_ID = 'oaiapp_alice';
const INFERENCE_SCOPE = 'chatgpt.tokens.use.direct';
const SCOPES = [ 'openid', 'profile', 'email', 'offline_access', 'resource.invoke', INFERENCE_SCOPE ];
const SAVED_AT = '2026-11-28T10:00:00.000Z';
const EXPIRES_AT = '2026-11-28T11:00:00.000Z';
const REFRESH_EXPIRES_AT = '2026-12-28T10:00:00.000Z';

function vault(): SecretCellCredentialVault {
  return new SecretCellCredentialVault({
    vault: new SecretCellVault({
      rootKeys: new DeploymentRootKeyProvider({
        activeKeyId: 'root-test',
        keys: { 'root-test': new Uint8Array(32).fill(7) },
      }),
    }),
  });
}

function registration(overrides: Partial<LocalOAuthRegistrationInput> = {}): LocalOAuthRegistrationInput {
  return {
    issuer: ISSUER,
    subject: SUBJECT,
    clientId: CLIENT_ID,
    email: 'alice@example.com',
    accessToken: 'access-token-1',
    refreshToken: 'refresh-token-1',
    idToken: 'id-token-1',
    tokenType: 'Bearer',
    expiresAt: EXPIRES_AT,
    authorizationExpiresAt: new Date(EXPIRES_AT),
    refreshExpiresAt: REFRESH_EXPIRES_AT,
    grantedScopes: SCOPES,
    inferenceGrant: INFERENCE_SCOPE,
    savedAt: SAVED_AT,
    ...overrides,
  };
}

function renewal(overrides: Record<string, unknown> = {}) {
  return {
    accessToken: 'access-token-2',
    refreshToken: 'refresh-token-2',
    expiresAt: '2026-11-28T12:00:00.000Z',
    grantedScopes: SCOPES,
    savedAt: '2026-11-28T11:00:00.000Z',
    ...overrides,
  };
}

describe('protected host-local Sign in with ChatGPT registration repository', () => {
  let root: string;
  let repositories: LocalOAuthRegistrationRepository[];

  beforeEach(() => {
    mkdirSync(TEST_ROOT, { recursive: true });
    root = mkdtempSync(join(TEST_ROOT, 'case-'));
    repositories = [];
  });

  afterEach(() => {
    for (const repository of repositories) repository.close();
    rmSync(root, { recursive: true, force: true });
  });

  function open(scope: {
    webId?: string;
    podRoot?: string;
    storageDirectory?: string;
    now?: () => Date;
    vault?: Pick<CredentialVault, 'seal' | 'open'>;
  } = {}): LocalOAuthRegistrationRepository {
    const repository = new LocalOAuthRegistrationRepository({
      scope: {
        webId: scope.webId ?? OWNER_A,
        podRoot: scope.podRoot ?? POD_A,
        storageDirectory: scope.storageDirectory ?? join(root, 'installation'),
      },
      vault: scope.vault ?? vault(),
      now: scope.now ?? (() => new Date(SAVED_AT)),
    });
    repositories.push(repository);
    return repository;
  }

  it('keeps an owner-only database and a stable host identity across reopen', async() => {
    const repository = open();
    const hostId = repository.getHostId();
    expect(hostId).toMatch(/^urn:uuid:[0-9a-f-]{36}$/u);
    await repository.register(registration());

    expect(statSync(join(root, 'installation', 'local-oauth-registrations')).mode & 0o077).toBe(0);
    expect(statSync(repository.databasePath).mode & 0o077).toBe(0);
    // Neither plaintext token appears anywhere in the on-disk database.
    const bytes = readFileSync(repository.databasePath).toString('latin1');
    expect(bytes).not.toContain('access-token-1');
    expect(bytes).not.toContain('refresh-token-1');
    expect(bytes).not.toContain('id-token-1');

    repository.close();
    repositories = repositories.filter(candidate => candidate !== repository);

    const reopened = open();
    expect(reopened.getHostId()).toBe(hostId);
    expect(reopened.databasePath).toBe(localOAuthRegistrationDatabasePath(join(root, 'installation')));
    expect(reopened.list()).toHaveLength(1);

    // A different installation store is a different host, never the same ID.
    const otherInstallation = open({ storageDirectory: join(root, 'other-installation') });
    expect(otherInstallation.getHostId()).not.toBe(hostId);
  });

  it('refuses a configuration that would persist plaintext in the local OAuth store', async() => {
    const repository = open({ vault: new PlaintextCredentialVault() });
    await expect(repository.register(registration())).rejects.toMatchObject({ code: 'credential_persist_failed' });
    expect(repository.list()).toEqual([]);
  });

  it('isolates registrations by owner and Pod while keeping one stable host', async() => {
    const alice = open();
    const bob = open({ webId: OWNER_B, podRoot: POD_B });
    const aliceOtherPod = open({ podRoot: 'https://pod.example.test/alice-secondary/' });

    const aliceRecord = await alice.register(registration());
    const bobRecord = await bob.register(registration());
    const otherPodRecord = await aliceOtherPod.register(registration());

    expect(alice.getHostId()).toBe(bob.getHostId());
    expect(aliceRecord.registrationId).not.toBe(bobRecord.registrationId);
    expect(aliceRecord.registrationId).not.toBe(otherPodRecord.registrationId);
    expect(alice.list().map(entry => entry.registrationId)).toEqual([ aliceRecord.registrationId ]);
    expect(bob.list().map(entry => entry.registrationId)).toEqual([ bobRecord.registrationId ]);
    expect(aliceOtherPod.list().map(entry => entry.registrationId)).toEqual([ otherPodRecord.registrationId ]);

    // A registration is never readable through another owner's or Pod's handle.
    await expect(alice.openEligibleCredential({ registrationId: bobRecord.registrationId }))
      .resolves.toEqual({ status: 'not_found' });
    await expect(bob.openEligibleCredential({ registrationId: bobRecord.registrationId }))
      .resolves.toMatchObject({ status: 'opened' });
  });

  it('keeps two registrations with the same email distinct and lists without tokens', async() => {
    const repository = open();
    const first = await repository.register(registration());
    const second = await repository.register(registration({
      subject: 'subject-alice-work',
      clientId: 'oaiapp_alice_work',
      accessToken: 'access-token-work',
      refreshToken: 'refresh-token-work',
      idToken: 'id-token-work',
    }));

    expect(first.email).toBe(second.email);
    expect(first.registrationId).not.toBe(second.registrationId);
    expect(repository.list().map(entry => entry.clientId).sort())
      .toEqual([ CLIENT_ID, 'oaiapp_alice_work' ].sort());
    // `list()` is a redacted DTO surface: no serialized token material at all.
    const serialized = JSON.stringify(repository.list());
    for (const secret of [ 'access-token-1', 'refresh-token-1', 'id-token-1',
      'access-token-work', 'refresh-token-work', 'id-token-work' ]) {
      expect(serialized).not.toContain(secret);
    }
    expect(serialized).not.toContain('encrypted');
  });

  it('rejects the dynamic registration sentinel as an issued client ID', async() => {
    const repository = open();
    await expect(repository.register(registration({ clientId: 'dynamic_agent_client' })))
      .rejects.toMatchObject({ code: 'dynamic_client_id_rejected' });
    expect(repository.list()).toEqual([]);
  });

  it('does not infer inference entitlement from a missing grant or from refresh metadata', async() => {
    const repository = open();
    const identityOnly = await repository.register(registration({
      inferenceGrant: undefined,
    }));
    expect(identityOnly.inferenceEligible).toBe(false);
    await expect(repository.openEligibleCredential({ registrationId: identityOnly.registrationId }))
      .resolves.toEqual({ status: 'inference_not_eligible' });

    // Stored expiry metadata is explicit, never derived to make a record eligible.
    await expect(repository.register(registration({ expiresAt: undefined as unknown as string })))
      .rejects.toBeInstanceOf(LocalOAuthRegistrationError);
    // Metadata must be coherent: a refresh token that already expired at
    // receipt, or refresh metadata without a refresh token, is rejected instead
    // of being stored as renewable.
    await expect(repository.register(registration({
      refreshExpiresAt: '2026-11-28T09:00:00.000Z',
    }))).rejects.toMatchObject({ code: 'invalid_registration' });
    await expect(repository.register(registration({
      refreshToken: undefined,
      refreshExpiresAt: REFRESH_EXPIRES_AT,
    }))).rejects.toMatchObject({ code: 'invalid_registration' });
  });

  it('claims a rotating refresh once across distinct concurrent handles', async() => {
    const first = open();
    const record = await first.register(registration());
    first.close();
    repositories = repositories.filter(candidate => candidate !== first);

    const left = open();
    const right = open();
    const leftExchange = deferred<string>();
    const started = deferred<void>();
    let rightExchanges = 0;

    const leftRenewal = left.renew({
      registrationId: record.registrationId,
      exchange: async(refreshToken) => {
        started.resolve();
        expect(refreshToken).toBe('refresh-token-1');
        await leftExchange.promise;
        return renewal();
      },
    });
    await started.promise;

    const rightRenewal = await right.renew({
      registrationId: record.registrationId,
      exchange: async() => {
        rightExchanges += 1;
        return renewal({ accessToken: 'access-token-right' });
      },
    });
    expect(rightRenewal).toEqual({ status: 'renewal_pending' });
    expect(rightExchanges).toBe(0);

    leftExchange.resolve();
    await expect(leftRenewal).resolves.toMatchObject({ status: 'renewed' });
    const opened = await right.openEligibleCredential({ registrationId: record.registrationId });
    expect(opened).toMatchObject({ status: 'opened', credential: { accessToken: 'access-token-2' } });
  });

  it('leaves the rotating token unclaimed until the issuer allows refresh', async() => {
    let now = new Date(SAVED_AT);
    const repository = open({ now: () => now });
    const earliest = new Date(now.getTime() + 60_000);
    const record = await repository.register(registration({ earliestRefreshAt: earliest.toISOString() }));
    let exchanges = 0;
    const refresh = {
      registrationId: record.registrationId,
      expectedRevision: record.revision,
      async exchange() {
        exchanges++;
        return renewal({ savedAt: now.toISOString() });
      },
    };
    await expect(repository.renew(refresh)).resolves.toEqual({
      status: 'renewal_deferred', earliestRefreshAt: earliest.toISOString(),
    });
    expect(exchanges).toBe(0);
    expect(repository.list()[0]).toMatchObject({ revision: record.revision, renewalPending: false });
    now = earliest;
    await expect(repository.renew(refresh)).resolves.toMatchObject({
      status: 'renewed', registration: { revision: record.revision + 1 },
    });
    expect(exchanges).toBe(1);
  });

  it('loses a claimed refresh when the registration is revoked before completion', async() => {
    const repository = open();
    const record = await repository.register(registration());
    const exchange = deferred<string>();
    const started = deferred<void>();

    const pendingRenewal = repository.renew({
      registrationId: record.registrationId,
      exchange: async() => {
        started.resolve();
        await exchange.promise;
        return renewal();
      },
    });
    await started.promise;
    expect(repository.list()[0]).toMatchObject({ renewalPending: true, renewable: false });

    const revoked = repository.revoke({ registrationId: record.registrationId });
    expect(revoked).toMatchObject({ status: 'revoked' });
    expect(revoked.status === 'revoked' && revoked.registration).toMatchObject({
      status: 'revoked',
      reauthRequired: true,
      inferenceEligible: false,
      renewalPending: false,
      renewable: false,
    });

    exchange.resolve();
    await expect(pendingRenewal).resolves.toEqual({ status: 'revoked' });
    // The stale result cannot resurrect the revoked row.
    const listed = repository.list()[0];
    expect(listed.status).toBe('revoked');
    expect(listed.inferenceEligible).toBe(false);
    await expect(repository.openEligibleCredential({ registrationId: record.registrationId }))
      .resolves.toEqual({ status: 'revoked' });
  });

  it('loses a claim to a newer registration revision without overwriting it', async() => {
    const repository = open();
    const record = await repository.register(registration());
    const exchange = deferred<string>();
    const started = deferred<void>();

    const pendingRenewal = repository.renew({
      registrationId: record.registrationId,
      exchange: async() => {
        started.resolve();
        await exchange.promise;
        return renewal();
      },
    });
    await started.promise;

    const replacement = await repository.register(registration({
      expectedRevision: record.revision,
      accessToken: 'access-token-newer',
      refreshToken: 'refresh-token-newer',
      idToken: 'id-token-newer',
      savedAt: '2026-11-28T10:30:00.000Z',
    }));
    expect(replacement.revision).toBeGreaterThan(record.revision);

    exchange.resolve();
    await expect(pendingRenewal).resolves.toEqual({
      status: 'stale',
      currentRevision: replacement.revision,
    });
    const opened = await repository.openEligibleCredential({ registrationId: record.registrationId });
    expect(opened).toMatchObject({ status: 'opened', credential: { accessToken: 'access-token-newer' } });
  });

  it('never restores a grant revoked while reauthorization is sealing its tokens', async() => {
    const held = deferred<void>();
    const sealing = deferred<void>();
    const actual = vault();
    const repository = open({
      vault: {
        async seal(...args) {
          if (args[3].accessToken === 'replacement-while-revoking') {
            sealing.resolve();
            await held.promise;
          }
          return actual.seal(...args);
        },
        open: actual.open.bind(actual),
      },
    });
    const original = await repository.register(registration());
    const pending = repository.register(registration({
      expectedRevision: original.revision,
      accessToken: 'replacement-while-revoking',
    }));
    await sealing.promise;
    expect(open().revoke({ registrationId: original.registrationId })).toMatchObject({ status: 'revoked' });
    held.resolve();

    await expect(pending).rejects.toMatchObject({ code: 'registration_conflict' });
    expect(repository.list()).toMatchObject([{ status: 'revoked', inferenceEligible: false, revision: original.revision + 1 }]);
  });

  it('does not return a secret after its row is revoked during decryption', async() => {
    const held = deferred<void>();
    const decrypting = deferred<void>();
    const actual = vault();
    const repository = open({
      vault: {
        seal: actual.seal.bind(actual),
        async open(...args) {
          decrypting.resolve();
          await held.promise;
          return actual.open(...args);
        },
      },
    });
    const original = await repository.register(registration());
    const pending = repository.openEligibleCredential({ registrationId: original.registrationId });
    await decrypting.promise;
    expect(open().revoke({ registrationId: original.registrationId })).toMatchObject({ status: 'revoked' });
    held.resolve();

    await expect(pending).resolves.toEqual({ status: 'revoked' });
  });

  it('checks the authorization expiry again immediately before the SQLite write', async() => {
    const held = deferred<void>();
    const sealing = deferred<void>();
    const actual = vault();
    let now = new Date(SAVED_AT);
    const deadline = new Date(now.getTime() + 1_000);
    const repository = open({
      now: () => now,
      vault: {
        async seal(...args) {
          sealing.resolve();
          await held.promise;
          return actual.seal(...args);
        },
        open: actual.open.bind(actual),
      },
    });
    const pending = repository.register(registration({ authorizationExpiresAt: deadline }));
    await sealing.promise;
    now = new Date(deadline.getTime() + 1);
    held.resolve();

    await expect(pending).rejects.toMatchObject({ code: 'authorization_expired' });
    expect(repository.list()).toEqual([]);
  });

  it('allows only one concurrent reauthorization at a captured revision', async() => {
    const first = open();
    const second = open();
    const original = await first.register(registration());
    await expect(second.register(registration())).rejects.toMatchObject({ code: 'registration_conflict' });
    const results = await Promise.allSettled([
      first.register(registration({ expectedRevision: original.revision, accessToken: 'first-replacement' })),
      second.register(registration({ expectedRevision: original.revision, accessToken: 'second-replacement' })),
    ]);
    expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    expect(results.find(result => result.status === 'rejected')).toMatchObject({
      reason: { code: 'registration_conflict' },
    });
    expect(first.list()).toMatchObject([{ status: 'active', revision: original.revision + 1 }]);
  });

  it('treats an unknown rotating exchange outcome as requiring reauthorization, never a retry', async() => {
    const repository = open();
    const record = await repository.register(registration());
    let exchanges = 0;

    const failed = await repository.renew({
      registrationId: record.registrationId,
      exchange: async() => {
        exchanges += 1;
        throw new Error('network response lost after the request was sent');
      },
    });
    expect(failed).toEqual({ status: 'reauth_required', reason: 'exchange_failed' });
    expect(repository.list()[0]).toMatchObject({
      reauthRequired: true,
      renewable: false,
      renewalPending: false,
    });
    await expect(repository.openEligibleCredential({ registrationId: record.registrationId }))
      .resolves.toEqual({ status: 'reauth_required' });

    // The unknown outcome is never repeated automatically: only an explicit
    // re-registration restores the registration.
    const retried = await repository.renew({
      registrationId: record.registrationId,
      exchange: async() => {
        exchanges += 1;
        return renewal();
      },
    });
    expect(retried).toEqual({ status: 'reauth_required', reason: 'already_reauth_required' });
    expect(exchanges).toBe(1);
  });

  it('re-derives local eligibility from the renewal scopes instead of inferring it', async() => {
    const repository = open();
    const record = await repository.register(registration());
    const renewed = await repository.renew({
      registrationId: record.registrationId,
      exchange: async() => renewal({
        // The exchange no longer returns the plan scope: identity is renewed,
        // but inference must stay unavailable without a new grant.
        grantedScopes: [ 'openid', 'profile', 'email', 'offline_access', 'resource.invoke' ],
        // A caller cannot keep eligibility by naming the missing grant.
        inferenceGrant: INFERENCE_SCOPE,
      }),
    });
    expect(renewed).toMatchObject({
      status: 'renewed',
      registration: { inferenceEligible: false, grantedScopes: [ 'openid', 'profile', 'email', 'offline_access', 'resource.invoke' ] },
    });
    await expect(repository.openEligibleCredential({ registrationId: record.registrationId }))
      .resolves.toEqual({ status: 'inference_not_eligible' });
    // The renewed refresh token is stored, so a later valid grant can be
    // re-registered without losing the account/client mapping.
    expect(repository.list()[0]).toMatchObject({ renewable: true, reauthRequired: false });
  });

  it('rejects a pinned revision that a newer renewal already replaced', async() => {
    const repository = open();
    const record = await repository.register(registration());
    const renewed = await repository.renew({
      registrationId: record.registrationId,
      expectedRevision: record.revision,
      exchange: async() => renewal(),
    });
    expect(renewed.status).toBe('renewed');

    let exchanged = 0;
    await expect(repository.renew({
      registrationId: record.registrationId,
      expectedRevision: record.revision,
      exchange: async() => {
        exchanged += 1;
        return renewal();
      },
    })).resolves.toEqual({ status: 'stale', currentRevision: record.revision + 1 });
    expect(exchanged).toBe(0);
  });
});

function deferred<T>(): { promise: Promise<T>; resolve(value?: T): void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(settle => { resolve = settle; });
  return {
    promise,
    resolve(value?: T) { resolve(value as T); },
  };
}
