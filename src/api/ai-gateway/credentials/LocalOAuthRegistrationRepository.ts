import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, closeSync, constants, lstatSync, mkdirSync, openSync } from 'node:fs';
import path from 'node:path';

import { getSqliteRuntime, type SqliteDatabase } from '../../../storage/SqliteRuntime';
import { normalizeVerifiedPodRoot } from '../pod/normalizeVerifiedPodRoot';
import type { CredentialVault, GatewayPrincipal, ProviderSecret } from './CredentialVault';
import type { EncryptedCredentialSecret } from './KeyWrapper';

/**
 * Protected, host-local OAuth registrations for the local open-source Sign in
 * with ChatGPT flow.
 *
 * The owning caller supplies the verified owner WebID, the canonical Pod root
 * and the installation storage root. This repository never reads a Pod, opens
 * a browser, performs network I/O, logs token material or decides product
 * policy. It keeps one SQLite database below an owner-only directory and seals
 * every token set with the injected {@link CredentialVault}.
 *
 * A registration's identity is `(issuer, validated subject, issued client ID)`
 * scoped to this owner, Pod and installation host. Email is display metadata
 * only. `dynamic_agent_client` is the registration entrypoint, never a saved
 * client identity.
 */

export const LOCAL_OAUTH_PROVIDER = 'openai';
export const LOCAL_OAUTH_STORAGE_DIRECTORY = 'local-oauth-registrations';
export const LOCAL_OAUTH_DATABASE_FILE = 'oauth-registrations.sqlite';
const REGISTRATION_ID_PREFIX = 'loreg_';

/** Reserve the host reference format before any Pod fallback or credential lookup. */
export function isLocalOAuthRegistrationId(value: string): boolean {
  return value.startsWith(REGISTRATION_ID_PREFIX) && /^[A-Za-z0-9_-]{32}$/u.test(value.slice(REGISTRATION_ID_PREFIX.length));
}

const SECRET_TYPE = 'siwcOAuth';
const HOST_ID_PATTERN = /^urn:uuid:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
const DYNAMIC_CLIENT_ID = 'dynamic_agent_client';

export type LocalOAuthRegistrationErrorCode =
  | 'invalid_scope'
  | 'invalid_registration'
  | 'dynamic_client_id_rejected'
  | 'authorization_expired'
  | 'registration_conflict'
  | 'credential_persist_failed'
  | 'stored_registration_invalid'
  | 'stored_credential_unreadable'
  | 'stored_credential_inconsistent';

export class LocalOAuthRegistrationError extends Error {
  public constructor(
    public readonly code: LocalOAuthRegistrationErrorCode,
    message: string,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = 'LocalOAuthRegistrationError';
  }
}

/** The verified identity and installation storage this repository may touch. */
export interface LocalOAuthRegistrationScope {
  /** Verified owner WebID. */
  webId: string;
  /** Canonical Pod root this registration belongs to. */
  podRoot: string;
  /** Trusted installation storage root; the repository creates a private child directory. */
  storageDirectory: string;
}

export interface LocalOAuthRegistrationRepositoryOptions {
  scope: LocalOAuthRegistrationScope;
  /** Existing credential encryption boundary. The repository never invents its own. */
  vault: Pick<CredentialVault, 'seal' | 'open'>;
  now?: () => Date;
}

export interface LocalOAuthRegistrationInput {
  /** The signed browser attempt must still be current when the sealed row is written. */
  authorizationExpiresAt: Date;
  /** Omit for a new registration. Reauthorization uses the revision captured at begin. */
  expectedRevision?: number;
  /** Verified ID-token issuer. */
  issuer: string;
  /** Verified ID-token subject. Never an email address. */
  subject: string;
  /** Issued client ID returned by the authorization callback. Never the dynamic sentinel. */
  clientId: string;
  /** Display metadata only; never part of the registration identity. */
  email?: string;
  /** Optional stable display label chosen by the caller. */
  accountLabel?: string;
  accessToken: string;
  refreshToken?: string;
  idToken: string;
  tokenType?: string;
  /** Access-token expiry. Required; never inferred from the access token. */
  expiresAt: string;
  /** Refresh-token expiry when the token response supplies one. */
  refreshExpiresAt?: string;
  /** Earliest refresh time when the token response supplies one. */
  earliestRefreshAt?: string;
  /** Granted scopes exactly as returned by the token response. */
  grantedScopes: readonly string[];
  /** Policy scope whose presence makes this registration locally eligible for inference. */
  inferenceGrant?: string;
  /** Receipt time. Defaults to the repository clock. */
  savedAt?: string;
}

/** The replacement token set returned by one successful refresh exchange. */
export interface LocalOAuthRenewalTokens {
  accessToken: string;
  /** A successful rotating exchange must return its replacement refresh token. */
  refreshToken: string;
  /** A replacement ID token when the token response supplies one. */
  idToken?: string;
  tokenType?: string;
  expiresAt: string;
  refreshExpiresAt?: string;
  earliestRefreshAt?: string;
  grantedScopes: readonly string[];
  inferenceGrant?: string;
  savedAt?: string;
}

export interface LocalOAuthRegistrationSummary {
  registrationId: string;
  issuer: string;
  subject: string;
  clientId: string;
  email?: string;
  accountLabel?: string;
  status: 'active' | 'revoked';
  reauthRequired: boolean;
  inferenceEligible: boolean;
  grantedScopes: string[];
  expiresAt: string;
  refreshExpiresAt?: string;
  earliestRefreshAt?: string;
  savedAt: string;
  updatedAt: string;
  revision: number;
  /** A refresh exchange is currently claimed by one writer. */
  renewalPending: boolean;
  /** A stored refresh token exists, is not expired/revoked, and no claim is pending. */
  renewable: boolean;
}

/** A decrypted credential returned only to internal runtime callers. */
export interface LocalOAuthEligibleCredential {
  registration: LocalOAuthRegistrationSummary;
  accessToken: string;
  refreshToken?: string;
  idToken: string;
  tokenType?: string;
  expiresAt: string;
  grantedScopes: string[];
}

export type LocalOAuthOpenOutcome =
  | { status: 'opened'; credential: LocalOAuthEligibleCredential }
  | { status: 'stale' }
  | { status: 'not_found' }
  | { status: 'revoked' }
  | { status: 'reauth_required' }
  | { status: 'inference_not_eligible' }
  | { status: 'expired' };

export type LocalOAuthRenewalAbandonReason =
  | 'already_reauth_required'
  | 'refresh_token_missing'
  | 'refresh_expired'
  | 'refresh_metadata_invalid'
  | 'stored_credential_unreadable'
  | 'exchange_failed'
  | 'exchange_invalid'
  | 'exchange_storage_failed';

export type LocalOAuthRenewalOutcome =
  | { status: 'renewed'; registration: LocalOAuthRegistrationSummary }
  | { status: 'not_found' }
  | { status: 'revoked' }
  | { status: 'renewal_pending' }
  | { status: 'renewal_deferred'; earliestRefreshAt: string }
  | { status: 'stale'; currentRevision: number }
  | { status: 'reauth_required'; reason: LocalOAuthRenewalAbandonReason };

export interface LocalOAuthRenewalInput {
  registrationId: string;
  /** Pin the revision the caller observed. A newer revision loses without exchanging. */
  expectedRevision?: number;
  /**
   * The only exchange owner for the claimed token. The repository claims with
   * SQL/CAS first and never invokes this callback when another writer owns the
   * claim. It receives the current refresh token and must return its replacement.
   */
  exchange: (refreshToken: string) => Promise<LocalOAuthRenewalTokens>;
}

export type LocalOAuthRevokeOutcome =
  | { status: 'revoked'; registration: LocalOAuthRegistrationSummary }
  | { status: 'stale'; currentRevision: number }
  | { status: 'not_found' };

export interface LocalOAuthRevokeInput {
  registrationId: string;
  expectedRevision?: number;
}

export type LocalOAuthRegistrationSelector =
  | { registrationId: string }
  | { issuer: string; subject: string; clientId: string };

interface RegistrationRow {
  id: string;
  scope_key: string;
  host_id: string;
  owner_web_id: string;
  pod_root: string;
  issuer: string;
  subject: string;
  client_id: string;
  email: string | null;
  account_label: string | null;
  status: 'active' | 'revoked';
  reauth_required: number;
  inference_eligible: number;
  inference_grant: string | null;
  expires_at: string;
  refresh_expires_at: string | null;
  earliest_refresh_at: string | null;
  granted_scopes: string;
  token_type: string | null;
  encrypted_secret: string;
  has_refresh_token: number;
  claim_id: string | null;
  claim_version: number | null;
  revision: number;
  saved_at: string;
  created_at: string;
  updated_at: string;
}

interface StoredLocalOAuthSecret {
  type: typeof SECRET_TYPE;
  issuer: string;
  subject: string;
  clientId: string;
  accessToken: string;
  refreshToken?: string;
  idToken: string;
  tokenType?: string;
  expiresAt: string;
  refreshExpiresAt?: string;
  earliestRefreshAt?: string;
  grantedScopes: string[];
  inferenceGrant?: string;
  inferenceEligible: boolean;
}

interface NormalizedTokenMaterial {
  accessToken: string;
  refreshToken?: string;
  idToken: string;
  tokenType?: string;
  expiresAt: string;
  refreshExpiresAt?: string;
  earliestRefreshAt?: string;
  grantedScopes: string[];
  inferenceGrant?: string;
  inferenceEligible: boolean;
  savedAt: string;
}

interface NormalizedIdentity {
  issuer: string;
  subject: string;
  clientId: string;
  email?: string;
  accountLabel?: string;
}

const REGISTRATION_COLUMNS = [
  'id', 'scope_key', 'host_id', 'owner_web_id', 'pod_root', 'issuer', 'subject', 'client_id',
  'email', 'account_label', 'status', 'reauth_required', 'inference_eligible', 'inference_grant',
  'expires_at', 'refresh_expires_at', 'earliest_refresh_at', 'granted_scopes', 'token_type',
  'has_refresh_token', 'claim_id', 'claim_version', 'revision', 'saved_at',
  'created_at', 'updated_at',
];

/** Status/list reads cannot even load the sealed blob, by construction. */
const LIST_COLUMNS = REGISTRATION_COLUMNS.join(', ');
const SECRET_COLUMNS = [ ...REGISTRATION_COLUMNS, 'encrypted_secret' ].join(', ');

/**
 * One installation-scoped store. Constructing a second repository over the same
 * directory opens a second SQLite connection; the database, not this instance,
 * owns the claim.
 */
export class LocalOAuthRegistrationRepository {
  public readonly databasePath: string;

  private readonly db: SqliteDatabase;
  private readonly vault: Pick<CredentialVault, 'seal' | 'open'>;
  private readonly clock: () => Date;
  private readonly webId: string;
  private readonly podRoot: string;
  private readonly scopeKey: string;
  private readonly hostId: string;
  private closed = false;

  public constructor(options: LocalOAuthRegistrationRepositoryOptions) {
    const scope = normalizeScope(options.scope);
    this.webId = scope.webId;
    this.podRoot = scope.podRoot;
    this.scopeKey = JSON.stringify([scope.webId, scope.podRoot]);
    this.vault = options.vault;
    this.clock = options.now ?? (() => new Date());
    this.databasePath = localOAuthRegistrationDatabasePath(scope.storageDirectory);

    const directory = privateDirectory(path.dirname(this.databasePath));
    const file = this.databasePath;
    // Pre-create every SQLite sidecar with owner-only permissions so the WAL
    // and shared-memory files never inherit the process umask.
    for (const candidate of [file, `${file}-wal`, `${file}-shm`]) {
      ensureOwnerOnlyFile(candidate);
    }

    let db: SqliteDatabase | undefined;
    try {
      db = getSqliteRuntime().openDatabase(file);
      db.pragma('busy_timeout = 5000');
      db.pragma('journal_mode = WAL');
      db.pragma('synchronous = FULL');
      this.db = db;
      this.createSchema();
      this.hostId = this.readOrCreateHostId();
      for (const candidate of [file, `${file}-wal`, `${file}-shm`]) {
        ensureOwnerOnlyFile(candidate);
      }
    } catch (error) {
      try {
        db?.close();
      } catch {
        // Closing a partially initialized handle is best effort.
      }
      throw error;
    }
  }

  /** Stable `ext_agent_host_id` of this installation store. */
  public getHostId(): string {
    this.assertOpen();
    return this.hostId;
  }

  /** Redacted registrations for exactly this owner/Pod. No token material is read. */
  public list(): LocalOAuthRegistrationSummary[] {
    this.assertOpen();
    const rows = this.db.prepare<Omit<RegistrationRow, 'encrypted_secret'>>(`
      SELECT ${LIST_COLUMNS} FROM oauth_registration
      WHERE scope_key = ?
      ORDER BY created_at ASC, id ASC
    `).all(this.scopeKey);
    return rows.map(row => this.summary(this.parseRow({ ...row, encrypted_secret: '' })));
  }

  /**
   * Persist only the new identity or the exact revision selected at authorization.
   * The deadline and revision are checked in the transaction after sealing.
   */
  public async register(input: LocalOAuthRegistrationInput): Promise<LocalOAuthRegistrationSummary> {
    this.assertOpen();
    const deadline = input.authorizationExpiresAt instanceof Date ? input.authorizationExpiresAt.getTime() : NaN;
    if (!Number.isFinite(deadline)) {
      throw new LocalOAuthRegistrationError('invalid_registration', 'The authorization deadline is invalid');
    }
    const expectedRevision = optionalRevision(input.expectedRevision);
    const identity = normalizeIdentity(input);
    const material = normalizeTokenMaterial(input, this.now(), undefined);
    const id = this.registrationId(identity);
    const encryptedSecret = await this.sealSecret(id, identity, material);

    this.assertOpen();
    const row = this.transaction(() => {
      const commitTime = this.now();
      if (commitTime.getTime() >= deadline || commitTime.getTime() >= Date.parse(material.expiresAt)) {
        throw new LocalOAuthRegistrationError('authorization_expired', 'The local OAuth authorization expired');
      }
      const existing = this.db.prepare<{ revision: number }>(
        'SELECT revision FROM oauth_registration WHERE id = ? AND scope_key = ? AND host_id = ?',
      ).get(id, this.scopeKey, this.hostId);
      if (existing?.revision !== expectedRevision) {
        throw new LocalOAuthRegistrationError('registration_conflict', 'The local OAuth registration changed during authorization');
      }
      const now = commitTime.toISOString();
      this.db.prepare(`
        INSERT INTO oauth_registration (
          id, scope_key, host_id, owner_web_id, pod_root, issuer, subject, client_id,
          email, account_label, status, reauth_required, inference_eligible, inference_grant,
          expires_at, refresh_expires_at, earliest_refresh_at, granted_scopes, token_type,
          encrypted_secret, has_refresh_token, claim_id, claim_version, revision, saved_at,
          created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, 1, ?, ?, ?)
        ON CONFLICT (id) DO UPDATE SET
          status = 'active', reauth_required = 0,
          inference_eligible = excluded.inference_eligible, inference_grant = excluded.inference_grant,
          expires_at = excluded.expires_at, refresh_expires_at = excluded.refresh_expires_at,
          earliest_refresh_at = excluded.earliest_refresh_at,
          granted_scopes = excluded.granted_scopes, token_type = excluded.token_type,
          encrypted_secret = excluded.encrypted_secret,
          has_refresh_token = excluded.has_refresh_token,
          claim_id = NULL, claim_version = NULL,
          revision = oauth_registration.revision + 1,
          saved_at = excluded.saved_at, updated_at = excluded.updated_at
        WHERE oauth_registration.scope_key = excluded.scope_key
          AND oauth_registration.host_id = excluded.host_id
      `).run(
        id, this.scopeKey, this.hostId, this.webId, this.podRoot,
        identity.issuer, identity.subject, identity.clientId,
        identity.email ?? null, identity.accountLabel ?? null,
        material.inferenceEligible ? 1 : 0, material.inferenceGrant ?? null,
        material.expiresAt, material.refreshExpiresAt ?? null, material.earliestRefreshAt ?? null,
        JSON.stringify(material.grantedScopes), material.tokenType ?? null, encryptedSecret,
        material.refreshToken ? 1 : 0,
        material.savedAt, now, now,
      );
      return this.requireRow({ registrationId: id });
    });
    return this.summary(row);
  }

  /**
   * Open one decrypted credential for an internal runtime caller. This is the
   * only method that returns tokens; `list()` never reads the sealed value and
   * no DTO, admin or status path may call this. A registration without an
   * explicit inference grant stays unreadable here even if it is active.
   */
  public async openEligibleCredential(
    selector: LocalOAuthRegistrationSelector,
  ): Promise<LocalOAuthOpenOutcome> {
    this.assertOpen();
    const row = this.findRow(selector);
    if (!row) return { status: 'not_found' };
    if (row.status === 'revoked') return { status: 'revoked' };
    if (row.reauth_required === 1) return { status: 'reauth_required' };
    if (row.inference_eligible !== 1 || !row.inference_grant) {
      return { status: 'inference_not_eligible' };
    }
    if (Date.parse(row.expires_at) <= this.now().getTime()) return { status: 'expired' };

    const secret = await this.openSecret(row);
    this.assertOpen();
    const current = this.db.prepare<Pick<RegistrationRow, 'revision' | 'status' | 'reauth_required'>>(
      'SELECT revision, status, reauth_required FROM oauth_registration WHERE id = ? AND scope_key = ? AND host_id = ?',
    ).get(row.id, this.scopeKey, this.hostId);
    if (!current) return { status: 'not_found' };
    if (current.status === 'revoked') return { status: 'revoked' };
    if (current.revision !== row.revision || current.reauth_required !== row.reauth_required) return { status: 'stale' };
    if (Date.parse(row.expires_at) <= this.now().getTime()) return { status: 'expired' };
    if (!secret.inferenceEligible || !secret.inferenceGrant
      || !secret.grantedScopes.includes(secret.inferenceGrant)) {
      throw new LocalOAuthRegistrationError(
        'stored_credential_inconsistent',
        'The sealed credential does not prove the stored inference grant',
      );
    }
    return {
      status: 'opened',
      credential: {
        registration: this.summary(row),
        accessToken: secret.accessToken,
        ...(secret.refreshToken ? { refreshToken: secret.refreshToken } : {}),
        idToken: secret.idToken,
        ...(secret.tokenType ? { tokenType: secret.tokenType } : {}),
        expiresAt: row.expires_at,
        grantedScopes: [...secret.grantedScopes],
      },
    };
  }

  /**
   * Claim, exchange and atomically complete one rotating refresh token.
   *
   * The claim is committed before the callback runs, so exactly one process
   * owns the exchange. Completion is conditional on the same claim and the
   * revision recorded when it was claimed: a revoke, a newer registration or a
   * newer completed renewal wins and this result is discarded. An exchange
   * with an unknown outcome is never retried and leaves the registration
   * requiring reauthorization.
   */
  public async renew(input: LocalOAuthRenewalInput): Promise<LocalOAuthRenewalOutcome> {
    this.assertOpen();
    const registrationId = requireRegistrationId(input.registrationId);
    const expectedRevision = optionalRevision(input.expectedRevision);
    if (typeof input.exchange !== 'function') {
      throw new LocalOAuthRegistrationError('invalid_registration', 'A refresh exchange function is required');
    }

    const claimId = randomUUID();
    const claimed = this.claim(registrationId, claimId, expectedRevision);
    if (!claimed) {
      return this.classifyClaimFailure(registrationId, expectedRevision);
    }
    const claim = { claimId, revision: claimed.revision };

    const row = this.findRow({ registrationId });
    if (!row || row.claim_id !== claim.claimId) {
      return this.classifyCompletionFailure(registrationId);
    }
    if (row.status === 'revoked') return { status: 'revoked' };
    if (row.reauth_required === 1) {
      return this.abandonClaim(row, claim, 'already_reauth_required');
    }

    let secret: StoredLocalOAuthSecret;
    try {
      secret = await this.openSecret(row);
    } catch {
      return this.abandonClaim(row, claim, 'stored_credential_unreadable');
    }
    if (!secret.refreshToken) {
      return this.abandonClaim(row, claim, 'refresh_token_missing');
    }
    if (row.refresh_expires_at !== null) {
      const refreshExpiry = Date.parse(row.refresh_expires_at);
      if (!Number.isFinite(refreshExpiry)) {
        return this.abandonClaim(row, claim, 'refresh_metadata_invalid');
      }
      if (refreshExpiry <= this.now().getTime()) {
        return this.abandonClaim(row, claim, 'refresh_expired');
      }
    }

    // Re-read after the async vault open: a simultaneous local revoke or newer
    // registration must stop the exchange before it starts.
    const current = this.findRow({ registrationId });
    if (!current || current.claim_id !== claim.claimId || current.revision !== claim.revision) {
      return this.classifyCompletionFailure(registrationId);
    }
    if (current.status === 'revoked') return { status: 'revoked' };

    let renewal: LocalOAuthRenewalTokens;
    try {
      renewal = await input.exchange(secret.refreshToken);
    } catch {
      return this.abandonClaim(current, claim, 'exchange_failed');
    }

    if (typeof renewal.refreshToken !== 'string' || !renewal.refreshToken.trim()) {
      // A rotating exchange that returns no replacement token cannot be
      // completed: the previous refresh token may already be consumed.
      return this.abandonClaim(current, claim, 'exchange_invalid');
    }
    let material: NormalizedTokenMaterial;
    try {
      material = normalizeTokenMaterial({
        ...renewal,
        // The rotating exchange replaces the refresh token, so a previous
        // refresh expiry no longer describes what is stored; only an expiry the
        // exchange reports may be persisted. The program-side grant name is a
        // declaration rather than token metadata, so an omitted name is retained,
        // while eligibility still follows only the scopes granted now.
        inferenceGrant: renewal.inferenceGrant ?? secret.inferenceGrant,
      }, this.now(), secret.idToken);
    } catch {
      return this.abandonClaim(current, claim, 'exchange_invalid');
    }

    let encryptedSecret: string;
    try {
      encryptedSecret = await this.sealSecret(registrationId, {
        issuer: current.issuer,
        subject: current.subject,
        clientId: current.client_id,
      }, material);
    } catch {
      return this.abandonClaim(current, claim, 'exchange_storage_failed');
    }

    const completed = this.complete(current, claim, material, encryptedSecret);
    if (!completed) {
      return this.classifyCompletionFailure(registrationId);
    }
    const updated = this.requireRow({ registrationId });
    return { status: 'renewed', registration: this.summary(updated) };
  }

  /** Revoke locally and clear the sealed token material, retaining the account/client mapping. */
  public revoke(input: LocalOAuthRevokeInput): LocalOAuthRevokeOutcome {
    this.assertOpen();
    const registrationId = requireRegistrationId(input.registrationId);
    const expectedRevision = optionalRevision(input.expectedRevision);
    const row = this.findRow({ registrationId });
    if (!row) return { status: 'not_found' };
    if (expectedRevision !== undefined && row.revision !== expectedRevision) {
      return { status: 'stale', currentRevision: row.revision };
    }
    if (row.status === 'revoked') {
      return { status: 'revoked', registration: this.summary(row) };
    }

    const updated = this.db.prepare(`
      UPDATE oauth_registration SET
        status = 'revoked', reauth_required = 1, inference_eligible = 0,
        encrypted_secret = '', has_refresh_token = 0,
        claim_id = NULL, claim_version = NULL, revision = revision + 1, updated_at = ?
      WHERE id = ? AND scope_key = ? AND status = 'active' AND revision = ?
    `).run(this.nowIso(), registrationId, this.scopeKey, row.revision).changes > 0;
    if (!updated) {
      const current = this.findRow({ registrationId });
      if (!current) return { status: 'not_found' };
      if (current.status === 'revoked') {
        return { status: 'revoked', registration: this.summary(current) };
      }
      return { status: 'stale', currentRevision: current.revision };
    }
    return { status: 'revoked', registration: this.summary(this.requireRow({ registrationId })) };
  }

  public close(): void {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
  }

  private createSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS oauth_local_host (
        singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
        host_id TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS oauth_registration (
        id TEXT PRIMARY KEY,
        scope_key TEXT NOT NULL,
        host_id TEXT NOT NULL,
        owner_web_id TEXT NOT NULL,
        pod_root TEXT NOT NULL,
        issuer TEXT NOT NULL,
        subject TEXT NOT NULL,
        client_id TEXT NOT NULL,
        email TEXT,
        account_label TEXT,
        status TEXT NOT NULL CHECK (status IN ('active', 'revoked')),
        reauth_required INTEGER NOT NULL CHECK (reauth_required IN (0, 1)),
        inference_eligible INTEGER NOT NULL CHECK (inference_eligible IN (0, 1)),
        inference_grant TEXT,
        expires_at TEXT NOT NULL,
        refresh_expires_at TEXT,
        earliest_refresh_at TEXT,
        granted_scopes TEXT NOT NULL,
        token_type TEXT,
        encrypted_secret TEXT NOT NULL,
        has_refresh_token INTEGER NOT NULL CHECK (has_refresh_token IN (0, 1)),
        claim_id TEXT,
        claim_version INTEGER,
        revision INTEGER NOT NULL CHECK (revision > 0),
        saved_at TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE (scope_key, host_id, issuer, subject, client_id)
      );
      CREATE INDEX IF NOT EXISTS oauth_registration_scope
        ON oauth_registration (scope_key, created_at);
    `);
  }

  private readOrCreateHostId(): string {
    const existing = this.db.prepare<{ host_id: string }>(
      'SELECT host_id FROM oauth_local_host WHERE singleton = 1',
    ).get();
    if (existing) {
      return requireHostId(existing.host_id);
    }
    const generated = `urn:uuid:${randomUUID()}`;
    this.transaction(() => {
      this.db.prepare(
        'INSERT OR IGNORE INTO oauth_local_host (singleton, host_id, created_at) VALUES (1, ?, ?)',
      ).run(generated, this.nowIso());
    });
    const row = this.db.prepare<{ host_id: string }>(
      'SELECT host_id FROM oauth_local_host WHERE singleton = 1',
    ).get();
    if (!row) {
      throw new LocalOAuthRegistrationError(
        'invalid_scope',
        'The local OAuth host identity could not be persisted in its private store',
      );
    }
    return requireHostId(row.host_id);
  }

  private registrationId(identity: NormalizedIdentity): string {
    const digest = createHash('sha256')
      .update(JSON.stringify([
        this.scopeKey, this.hostId, identity.issuer, identity.subject, identity.clientId,
      ]))
      .digest('base64url')
      .slice(0, 32);
    return `${REGISTRATION_ID_PREFIX}${digest}`;
  }

  private credentialIri(registrationId: string): string {
    return `urn:xpod:siwc-oauth:${registrationId}`;
  }

  private async sealSecret(
    registrationId: string,
    identity: Pick<NormalizedIdentity, 'issuer' | 'subject' | 'clientId'>,
    material: NormalizedTokenMaterial,
  ): Promise<string> {
    const principal: GatewayPrincipal = { webId: this.webId };
    const secret: ProviderSecret = {
      type: SECRET_TYPE,
      issuer: identity.issuer,
      subject: identity.subject,
      clientId: identity.clientId,
      accessToken: material.accessToken,
      ...(material.refreshToken ? { refreshToken: material.refreshToken } : {}),
      idToken: material.idToken,
      ...(material.tokenType ? { tokenType: material.tokenType } : {}),
      expiresAt: material.expiresAt,
      ...(material.refreshExpiresAt ? { refreshExpiresAt: material.refreshExpiresAt } : {}),
      ...(material.earliestRefreshAt ? { earliestRefreshAt: material.earliestRefreshAt } : {}),
      grantedScopes: [...material.grantedScopes],
      ...(material.inferenceGrant ? { inferenceGrant: material.inferenceGrant } : {}),
      inferenceEligible: material.inferenceEligible,
    };
    try {
      const encrypted = await this.vault.seal(
        principal,
        this.credentialIri(registrationId),
        LOCAL_OAUTH_PROVIDER,
        secret,
      );
      if (encrypted.algorithm !== 'AES-256-GCM') {
        throw new LocalOAuthRegistrationError('credential_persist_failed', 'Local OAuth credentials must be encrypted');
      }
      return JSON.stringify(encrypted);
    } catch (error) {
      if (error instanceof LocalOAuthRegistrationError) throw error;
      throw new LocalOAuthRegistrationError(
        'credential_persist_failed',
        'The local OAuth credential could not be sealed',
        { cause: error },
      );
    }
  }

  private async openSecret(row: RegistrationRow): Promise<StoredLocalOAuthSecret> {
    if (!row.encrypted_secret) {
      throw new LocalOAuthRegistrationError(
        'stored_credential_unreadable',
        'The local OAuth registration has no readable credential',
      );
    }
    let encrypted: EncryptedCredentialSecret;
    try {
      const parsed: unknown = JSON.parse(row.encrypted_secret);
      if (!isRecord(parsed) || parsed.algorithm !== 'AES-256-GCM'
        || typeof parsed.ciphertext !== 'string' || !parsed.ciphertext) {
        throw new Error('invalid encrypted credential envelope');
      }
      encrypted = parsed as unknown as EncryptedCredentialSecret;
    } catch (error) {
      throw new LocalOAuthRegistrationError(
        'stored_credential_unreadable',
        'The local OAuth credential envelope is invalid',
        { cause: error },
      );
    }

    let secret: ProviderSecret;
    try {
      secret = await this.vault.open(
        { webId: this.webId },
        this.credentialIri(row.id),
        LOCAL_OAUTH_PROVIDER,
        encrypted,
      );
    } catch (error) {
      throw new LocalOAuthRegistrationError(
        'stored_credential_unreadable',
        'The local OAuth credential could not be opened',
        { cause: error },
      );
    }
    return assertStoredSecret(secret, row);
  }

  private claim(
    registrationId: string,
    claimId: string,
    expectedRevision: number | undefined,
  ): { revision: number } | undefined {
    return this.transaction(() => {
      const row = this.findRow({ registrationId });
      if (!row || row.status !== 'active' || row.reauth_required === 1 || row.claim_id !== null) {
        return undefined;
      }
      if ((expectedRevision !== undefined && row.revision !== expectedRevision)
        || (row.earliest_refresh_at !== null && Date.parse(row.earliest_refresh_at) > this.now().getTime())) {
        return undefined;
      }
      const changed = this.db.prepare(`
        UPDATE oauth_registration SET claim_id = ?, claim_version = revision, updated_at = ?
        WHERE id = ? AND scope_key = ? AND status = 'active' AND reauth_required = 0
          AND claim_id IS NULL AND revision = ?
      `).run(claimId, this.nowIso(), registrationId, this.scopeKey, row.revision).changes > 0;
      return changed ? { revision: row.revision } : undefined;
    });
  }

  private complete(
    row: RegistrationRow,
    claim: { claimId: string; revision: number },
    material: NormalizedTokenMaterial,
    encryptedSecret: string,
  ): boolean {
    return this.transaction(() => this.db.prepare(`
      UPDATE oauth_registration SET
        encrypted_secret = ?, has_refresh_token = ?, expires_at = ?, refresh_expires_at = ?,
        earliest_refresh_at = ?, granted_scopes = ?, inference_eligible = ?, inference_grant = ?,
        token_type = ?, saved_at = ?, updated_at = ?, reauth_required = 0,
        claim_id = NULL, claim_version = NULL, revision = revision + 1
      WHERE id = ? AND scope_key = ? AND status = 'active' AND reauth_required = 0
        AND claim_id = ? AND claim_version = ? AND revision = ?
    `).run(
      encryptedSecret, material.refreshToken ? 1 : 0,
      material.expiresAt, material.refreshExpiresAt ?? null, material.earliestRefreshAt ?? null,
      JSON.stringify(material.grantedScopes), material.inferenceEligible ? 1 : 0,
      material.inferenceGrant ?? null, material.tokenType ?? null, material.savedAt, this.nowIso(),
      row.id, this.scopeKey, claim.claimId, claim.revision, claim.revision,
    ).changes > 0);
  }

  private abandonClaim(
    row: RegistrationRow,
    claim: { claimId: string; revision: number },
    reason: LocalOAuthRenewalAbandonReason,
  ): LocalOAuthRenewalOutcome {
    const abandoned = this.transaction(() => this.db.prepare(`
      UPDATE oauth_registration SET
        reauth_required = 1, claim_id = NULL, claim_version = NULL,
        revision = revision + 1, updated_at = ?
      WHERE id = ? AND scope_key = ? AND status = 'active'
        AND claim_id = ? AND claim_version = ? AND revision = ?
    `).run(
      this.nowIso(), row.id, this.scopeKey, claim.claimId, claim.revision, claim.revision,
    ).changes > 0);
    return abandoned ? { status: 'reauth_required', reason } : this.classifyCompletionFailure(row.id);
  }

  private classifyClaimFailure(
    registrationId: string,
    expectedRevision: number | undefined,
  ): LocalOAuthRenewalOutcome {
    const row = this.findRow({ registrationId });
    if (!row) return { status: 'not_found' };
    if (row.status === 'revoked') return { status: 'revoked' };
    if (row.claim_id !== null) return { status: 'renewal_pending' };
    if (expectedRevision !== undefined && row.revision !== expectedRevision) {
      return { status: 'stale', currentRevision: row.revision };
    }
    if (row.reauth_required === 1) {
      return { status: 'reauth_required', reason: 'already_reauth_required' };
    }
    if (row.earliest_refresh_at !== null && Date.parse(row.earliest_refresh_at) > this.now().getTime()) {
      return { status: 'renewal_deferred', earliestRefreshAt: row.earliest_refresh_at };
    }
    return { status: 'renewal_pending' };
  }

  private classifyCompletionFailure(registrationId: string): LocalOAuthRenewalOutcome {
    const row = this.findRow({ registrationId });
    if (!row) return { status: 'not_found' };
    if (row.status === 'revoked') return { status: 'revoked' };
    if (row.reauth_required === 1) {
      return { status: 'reauth_required', reason: 'already_reauth_required' };
    }
    return { status: 'stale', currentRevision: row.revision };
  }

  private findRow(selector: LocalOAuthRegistrationSelector): RegistrationRow | undefined {
    if ('registrationId' in selector) {
      const registrationId = requireRegistrationId(selector.registrationId);
      const row = this.db.prepare<RegistrationRow>(`
        SELECT ${SECRET_COLUMNS} FROM oauth_registration WHERE id = ? AND scope_key = ?
      `).get(registrationId, this.scopeKey);
      return row ? this.parseRow(row) : undefined;
    }
    const identity = normalizeIdentity(selector);
    const row = this.db.prepare<RegistrationRow>(`
      SELECT ${SECRET_COLUMNS} FROM oauth_registration
      WHERE scope_key = ? AND host_id = ? AND issuer = ? AND subject = ? AND client_id = ?
    `).get(this.scopeKey, this.hostId, identity.issuer, identity.subject, identity.clientId);
    return row ? this.parseRow(row) : undefined;
  }

  private requireRow(selector: LocalOAuthRegistrationSelector): RegistrationRow {
    const row = this.findRow(selector);
    if (!row) {
      throw new LocalOAuthRegistrationError(
        'stored_registration_invalid',
        'The local OAuth registration disappeared after it was written',
      );
    }
    return row;
  }

  private parseRow(row: RegistrationRow): RegistrationRow {
    if (row.scope_key !== this.scopeKey || row.host_id !== this.hostId
      || row.owner_web_id !== this.webId || row.pod_root !== this.podRoot) {
      throw corruptRegistration();
    }
    if (row.status !== 'active' && row.status !== 'revoked') throw corruptRegistration();
    if (!isFlag(row.reauth_required) || !isFlag(row.inference_eligible)
      || !isFlag(row.has_refresh_token)) {
      throw corruptRegistration();
    }
    if (!isPositiveInteger(row.revision)) throw corruptRegistration();
    if ((row.claim_id === null) !== (row.claim_version === null)) throw corruptRegistration();
    if (row.claim_id !== null && !isPositiveInteger(row.claim_version)) throw corruptRegistration();
    for (const [value, label] of [
      [row.id, 'id'], [row.issuer, 'issuer'], [row.subject, 'subject'], [row.client_id, 'clientId'],
      [row.expires_at, 'expiresAt'], [row.saved_at, 'savedAt'], [row.created_at, 'createdAt'],
      [row.updated_at, 'updatedAt'],
    ] as const) {
      if (typeof value !== 'string' || value.length === 0) throw corruptRegistration();
    }
    if (!isValidDate(row.expires_at) || !isValidDate(row.saved_at)
      || !isValidDate(row.created_at) || !isValidDate(row.updated_at)) {
      throw corruptRegistration();
    }
    if (row.refresh_expires_at !== null && !isValidDate(row.refresh_expires_at)) {
      throw corruptRegistration();
    }
    if (row.earliest_refresh_at !== null && !isValidDate(row.earliest_refresh_at)) {
      throw corruptRegistration();
    }
    if (row.inference_grant !== null
      && (typeof row.inference_grant !== 'string' || !row.inference_grant)) {
      throw corruptRegistration();
    }
    if (row.email !== null && (typeof row.email !== 'string' || !row.email)) throw corruptRegistration();
    if (row.account_label !== null
      && (typeof row.account_label !== 'string' || !row.account_label)) {
      throw corruptRegistration();
    }
    if (row.token_type !== null && (typeof row.token_type !== 'string' || !row.token_type)) {
      throw corruptRegistration();
    }
    if (typeof row.encrypted_secret !== 'string') throw corruptRegistration();
    let scopes: string[];
    try {
      const parsed: unknown = JSON.parse(row.granted_scopes);
      scopes = normalizeScopes(parsed);
    } catch {
      throw corruptRegistration();
    }
    const identity: NormalizedIdentity = {
      issuer: row.issuer, subject: row.subject, clientId: row.client_id,
      ...(row.email ? { email: row.email } : {}),
      ...(row.account_label ? { accountLabel: row.account_label } : {}),
    };
    if (row.id !== this.registrationId(identity)) throw corruptRegistration();
    return { ...row, granted_scopes: JSON.stringify(scopes) };
  }

  private summary(row: RegistrationRow): LocalOAuthRegistrationSummary {
    const refreshExpiresAt = row.refresh_expires_at ?? undefined;
    return {
      registrationId: row.id,
      issuer: row.issuer,
      subject: row.subject,
      clientId: row.client_id,
      ...(row.email ? { email: row.email } : {}),
      ...(row.account_label ? { accountLabel: row.account_label } : {}),
      status: row.status,
      reauthRequired: row.reauth_required === 1,
      inferenceEligible: row.inference_eligible === 1,
      grantedScopes: JSON.parse(row.granted_scopes) as string[],
      expiresAt: row.expires_at,
      ...(refreshExpiresAt ? { refreshExpiresAt } : {}),
      ...(row.earliest_refresh_at ? { earliestRefreshAt: row.earliest_refresh_at } : {}),
      savedAt: row.saved_at,
      updatedAt: row.updated_at,
      revision: row.revision,
      renewalPending: row.claim_id !== null,
      renewable: row.status === 'active' && row.reauth_required === 0 && row.has_refresh_token === 1
        && row.claim_id === null
        && (refreshExpiresAt === undefined || Date.parse(refreshExpiresAt) > this.now().getTime()),
    };
  }

  private transaction<T>(operation: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = operation();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // The transaction may already have been closed by SQLite on failure.
      }
      throw error;
    }
  }

  private now(): Date {
    const value = this.clock();
    const date = value instanceof Date ? value : new Date(value);
    if (!Number.isFinite(date.getTime())) {
      throw new LocalOAuthRegistrationError('invalid_scope', 'The local OAuth clock is invalid');
    }
    return date;
  }

  private nowIso(): string {
    return this.now().toISOString();
  }

  private assertOpen(): void {
    if (this.closed) {
      throw new LocalOAuthRegistrationError('invalid_scope', 'The local OAuth repository is closed');
    }
  }
}

export function localOAuthRegistrationDatabasePath(storageDirectory: string): string {
  return path.join(
    path.resolve(requireStorageDirectory(storageDirectory)),
    LOCAL_OAUTH_STORAGE_DIRECTORY,
    LOCAL_OAUTH_DATABASE_FILE,
  );
}

function normalizeScope(scope: LocalOAuthRegistrationScope): {
  webId: string;
  podRoot: string;
  storageDirectory: string;
} {
  if (!scope || typeof scope !== 'object') {
    throw new LocalOAuthRegistrationError('invalid_scope', 'A local OAuth scope is required');
  }
  const webId = requireWebId(scope.webId);
  let podRoot: string;
  try {
    podRoot = normalizeVerifiedPodRoot(scope.podRoot);
  } catch (error) {
    throw new LocalOAuthRegistrationError(
      'invalid_scope',
      'A canonical verified Pod root is required',
      { cause: error },
    );
  }
  return { webId, podRoot, storageDirectory: requireStorageDirectory(scope.storageDirectory) };
}

function requireWebId(value: unknown): string {
  if (typeof value !== 'string' || value !== value.trim() || !value
    || /[\u0000-\u0020\u007f]/u.test(value)) {
    throw new LocalOAuthRegistrationError('invalid_scope', 'A verified owner WebID is required');
  }
  let url: URL;
  try {
    url = new URL(value);
  } catch (error) {
    throw new LocalOAuthRegistrationError('invalid_scope', 'A verified owner WebID is required', { cause: error });
  }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
    throw new LocalOAuthRegistrationError('invalid_scope', 'A verified owner WebID is required');
  }
  return value;
}

function requireStorageDirectory(value: unknown): string {
  if (typeof value !== 'string' || !value || value !== value.trim()) {
    throw new LocalOAuthRegistrationError(
      'invalid_scope',
      'A trusted installation storage directory is required',
    );
  }
  return path.resolve(value);
}

function normalizeIdentity(input: {
  issuer: unknown;
  subject: unknown;
  clientId: unknown;
  email?: unknown;
  accountLabel?: unknown;
}): NormalizedIdentity {
  const issuer = requireOpaque(input.issuer, 'issuer');
  let issuerUrl: URL;
  try {
    issuerUrl = new URL(issuer);
  } catch (error) {
    throw new LocalOAuthRegistrationError(
      'invalid_registration',
      'The registration issuer is invalid',
      { cause: error },
    );
  }
  if (!['http:', 'https:'].includes(issuerUrl.protocol) || issuerUrl.username || issuerUrl.password
    || issuerUrl.search || issuerUrl.hash) {
    throw new LocalOAuthRegistrationError('invalid_registration', 'The registration issuer is invalid');
  }
  const subject = requireOpaque(input.subject, 'subject');
  const clientId = requireOpaque(input.clientId, 'issued client ID');
  if (clientId === DYNAMIC_CLIENT_ID) {
    throw new LocalOAuthRegistrationError(
      'dynamic_client_id_rejected',
      'The dynamic registration sentinel cannot be saved as an issued client ID',
    );
  }
  const email = input.email === undefined ? undefined : optionalLabel(input.email, 'email');
  const accountLabel = input.accountLabel === undefined
    ? undefined
    : optionalLabel(input.accountLabel, 'account label');
  return {
    issuer, subject, clientId,
    ...(email ? { email } : {}),
    ...(accountLabel ? { accountLabel } : {}),
  };
}

function normalizeTokenMaterial(
  input: {
    accessToken: unknown;
    refreshToken?: unknown;
    idToken?: unknown;
    tokenType?: unknown;
    expiresAt: unknown;
    refreshExpiresAt?: unknown;
    earliestRefreshAt?: unknown;
    grantedScopes: unknown;
    inferenceGrant?: unknown;
    savedAt?: unknown;
  },
  now: Date,
  fallbackIdToken: string | undefined,
): NormalizedTokenMaterial {
  const accessToken = requireOpaque(input.accessToken, 'access token');
  const refreshToken = input.refreshToken === undefined
    ? undefined
    : requireOpaque(input.refreshToken, 'refresh token');
  const idToken = input.idToken === undefined
    ? fallbackIdToken
    : requireOpaque(input.idToken, 'ID token');
  if (!idToken) {
    throw new LocalOAuthRegistrationError('invalid_registration', 'A verified ID token is required');
  }
  const tokenType = input.tokenType === undefined
    ? undefined
    : requireOpaque(input.tokenType, 'token type');
  const savedAt = normalizeDate(input.savedAt ?? now.toISOString(), 'saved time');
  const expiresAt = normalizeDate(input.expiresAt, 'access token expiry');
  if (Date.parse(expiresAt) <= Date.parse(savedAt)) {
    throw new LocalOAuthRegistrationError(
      'invalid_registration',
      'The access token expiry must be after the token receipt time',
    );
  }
  const refreshExpiresAt = input.refreshExpiresAt === undefined
    ? undefined
    : normalizeDate(input.refreshExpiresAt, 'refresh token expiry');
  const earliestRefreshAt = input.earliestRefreshAt === undefined
    ? undefined
    : normalizeDate(input.earliestRefreshAt, 'earliest refresh time');
  if (refreshExpiresAt !== undefined) {
    if (!refreshToken) {
      throw new LocalOAuthRegistrationError(
        'invalid_registration',
        'Refresh token expiry requires a stored refresh token',
      );
    }
    if (Date.parse(refreshExpiresAt) <= Date.parse(savedAt)) {
      throw new LocalOAuthRegistrationError(
        'invalid_registration',
        'A refresh token that already expired at receipt cannot be stored as renewable',
      );
    }
  }
  if (earliestRefreshAt !== undefined) {
    if (!refreshToken) {
      throw new LocalOAuthRegistrationError(
        'invalid_registration',
        'An earliest refresh time requires a stored refresh token',
      );
    }
    if (refreshExpiresAt !== undefined && Date.parse(earliestRefreshAt) > Date.parse(refreshExpiresAt)) {
      throw new LocalOAuthRegistrationError(
        'invalid_registration',
        'The earliest refresh time cannot be after the refresh token expiry',
      );
    }
  }
  const grantedScopes = normalizeScopes(input.grantedScopes);
  const rawInferenceGrant = input.inferenceGrant;
  const inferenceGrant = rawInferenceGrant === undefined
    ? undefined
    : requireOpaque(rawInferenceGrant, 'inference grant');
  return {
    accessToken,
    ...(refreshToken ? { refreshToken } : {}),
    idToken,
    ...(tokenType ? { tokenType } : {}),
    expiresAt,
    ...(refreshExpiresAt ? { refreshExpiresAt } : {}),
    ...(earliestRefreshAt ? { earliestRefreshAt } : {}),
    grantedScopes,
    ...(inferenceGrant ? { inferenceGrant } : {}),
    inferenceEligible: inferenceGrant !== undefined && grantedScopes.includes(inferenceGrant),
    savedAt,
  };
}

function normalizeScopes(value: unknown): string[] {
  if (!Array.isArray(value)) {
    throw new LocalOAuthRegistrationError('invalid_registration', 'Granted scopes must be an explicit list');
  }
  const scopes: string[] = [];
  const seen = new Set<string>();
  for (const entry of value) {
    const scope = requireOpaque(entry, 'granted scope');
    if (seen.has(scope)) continue;
    seen.add(scope);
    scopes.push(scope);
  }
  return scopes;
}

function assertStoredSecret(secret: ProviderSecret, row: RegistrationRow): StoredLocalOAuthSecret {
  if (!isRecord(secret) || secret.type !== SECRET_TYPE) throw inconsistentCredential();
  const issuer = typeof secret.issuer === 'string' ? secret.issuer : undefined;
  const subject = typeof secret.subject === 'string' ? secret.subject : undefined;
  const clientId = typeof secret.clientId === 'string' ? secret.clientId : undefined;
  const accessToken = typeof secret.accessToken === 'string' ? secret.accessToken : undefined;
  const refreshToken = secret.refreshToken === undefined
    ? undefined
    : typeof secret.refreshToken === 'string' ? secret.refreshToken : undefined;
  const idToken = typeof secret.idToken === 'string' ? secret.idToken : undefined;
  const tokenType = secret.tokenType === undefined
    ? undefined
    : typeof secret.tokenType === 'string' ? secret.tokenType : undefined;
  const expiresAt = typeof secret.expiresAt === 'string' ? secret.expiresAt : undefined;
  const refreshExpiresAt = secret.refreshExpiresAt === undefined
    ? undefined
    : typeof secret.refreshExpiresAt === 'string' ? secret.refreshExpiresAt : undefined;
  const earliestRefreshAt = secret.earliestRefreshAt === undefined
    ? undefined
    : typeof secret.earliestRefreshAt === 'string' ? secret.earliestRefreshAt : undefined;
  const inferenceGrant = secret.inferenceGrant === undefined
    ? undefined
    : typeof secret.inferenceGrant === 'string' ? secret.inferenceGrant : undefined;
  let grantedScopes: string[];
  try {
    grantedScopes = normalizeScopes(secret.grantedScopes);
  } catch {
    throw inconsistentCredential();
  }

  if (!issuer || !subject || !clientId || !accessToken || !idToken || !expiresAt) {
    throw inconsistentCredential();
  }
  if (secret.inferenceEligible !== (row.inference_eligible === 1)) throw inconsistentCredential();
  if (issuer !== row.issuer || subject !== row.subject || clientId !== row.client_id) {
    throw inconsistentCredential();
  }
  if (expiresAt !== row.expires_at
    || refreshExpiresAt !== (row.refresh_expires_at ?? undefined)
    || earliestRefreshAt !== (row.earliest_refresh_at ?? undefined)
    || tokenType !== (row.token_type ?? undefined)
    || inferenceGrant !== (row.inference_grant ?? undefined)
    || !sameStrings(grantedScopes, JSON.parse(row.granted_scopes) as string[])
    || Boolean(refreshToken) !== (row.has_refresh_token === 1)) {
    throw inconsistentCredential();
  }
  return {
    type: SECRET_TYPE,
    issuer,
    subject,
    clientId,
    accessToken,
    ...(refreshToken ? { refreshToken } : {}),
    idToken,
    ...(tokenType ? { tokenType } : {}),
    expiresAt,
    ...(refreshExpiresAt ? { refreshExpiresAt } : {}),
    ...(earliestRefreshAt ? { earliestRefreshAt } : {}),
    grantedScopes,
    ...(inferenceGrant ? { inferenceGrant } : {}),
    inferenceEligible: row.inference_eligible === 1,
  };
}

function privateDirectory(directory: string): string {
  try {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const stat = lstatSync(directory);
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw new Error('not a regular directory');
    }
    if (process.platform !== 'win32' && (stat.mode & 0o077) !== 0) {
      chmodSync(directory, 0o700);
    }
  } catch (error) {
    throw new LocalOAuthRegistrationError(
      'invalid_scope',
      'The local OAuth database requires an owner-only directory',
      { cause: error },
    );
  }
  return directory;
}

function ensureOwnerOnlyFile(file: string): void {
  try {
    // O_NOFOLLOW makes the symlink check atomic with creation/opening. An
    // existing SQLite WAL/SHM file is reused with the mode set here.
    const flags = constants.O_CREAT | constants.O_APPEND | constants.O_WRONLY
      | (typeof constants.O_NOFOLLOW === 'number' ? constants.O_NOFOLLOW : 0);
    closeSync(openSync(file, flags, 0o600));
    if (process.platform === 'win32') return;
    const stat = lstatSync(file);
    if (stat.isSymbolicLink() || !stat.isFile()) {
      throw new Error('not a regular file');
    }
    if ((stat.mode & 0o077) !== 0) chmodSync(file, 0o600);
  } catch (error) {
    throw new LocalOAuthRegistrationError(
      'invalid_scope',
      'The local OAuth database requires owner-only permissions',
      { cause: error },
    );
  }
}

function requireHostId(value: unknown): string {
  if (typeof value !== 'string' || !HOST_ID_PATTERN.test(value)) {
    throw new LocalOAuthRegistrationError(
      'invalid_scope',
      'The local OAuth host identity is invalid',
    );
  }
  return value;
}

function requireRegistrationId(value: unknown): string {
  if (typeof value !== 'string' || !value || value !== value.trim()
    || /[\u0000-\u0020\u007f]/u.test(value)) {
    throw new LocalOAuthRegistrationError('invalid_registration', 'A local registration ID is required');
  }
  return value;
}

function requireOpaque(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.length === 0 || value !== value.trim()
    || /[\u0000-\u0020\u007f]/u.test(value)) {
    throw new LocalOAuthRegistrationError('invalid_registration', `The ${label} is invalid`);
  }
  return value;
}

function optionalLabel(value: unknown, label: string): string {
  if (typeof value !== 'string' || !value || value !== value.trim()
    || /[\u0000-\u001f\u007f]/u.test(value)) {
    throw new LocalOAuthRegistrationError('invalid_registration', `The ${label} is invalid`);
  }
  return value;
}

function optionalRevision(value: unknown): number | undefined {
  if (value === undefined) return undefined;
  if (!isPositiveInteger(value)) {
    throw new LocalOAuthRegistrationError('invalid_registration', 'The expected revision is invalid');
  }
  return value;
}

function normalizeDate(value: unknown, label: string): string {
  if (typeof value !== 'string' || !value || value !== value.trim()) {
    throw new LocalOAuthRegistrationError('invalid_registration', `The ${label} is invalid`);
  }
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) {
    throw new LocalOAuthRegistrationError('invalid_registration', `The ${label} is invalid`);
  }
  return date.toISOString();
}

function isValidDate(value: string): boolean {
  return Number.isFinite(Date.parse(value));
}

function isFlag(value: unknown): value is 0 | 1 {
  return value === 0 || value === 1;
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function sameStrings(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function corruptRegistration(): LocalOAuthRegistrationError {
  return new LocalOAuthRegistrationError(
    'stored_registration_invalid',
    'The local OAuth registration row is invalid',
  );
}

function inconsistentCredential(): LocalOAuthRegistrationError {
  return new LocalOAuthRegistrationError(
    'stored_credential_inconsistent',
    'The sealed local OAuth credential does not match its registration metadata',
  );
}
