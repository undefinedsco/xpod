import { createHash, createHmac } from 'node:crypto';
import type { WorkloadAdmission } from './WorkloadAdmission';

export interface SessionAffinityIdentity {
  deployment: string;
  webId: string;
  conversationId: string;
  provider: string;
}

export interface SessionAffinityEntry extends SessionAffinityIdentity {
  credentialId: string;
  expiresAt?: Date;
}

/**
 * Volatile cooldown identity for one concrete connection. `credentialIri` is
 * the canonical absolute data-layer resource IRI, not the document-relative
 * id: every Pod stores `settings/credentials.ttl#first`, so the relative id
 * alone would cool the same-named connection in an unrelated Pod. The owner
 * and deployment boundary stays alongside it.
 */
export interface CredentialCooldownIdentity {
  deployment: string;
  webId: string;
  credentialId: string;
  /** Canonical absolute credential IRI; the authoritative connection identity. */
  credentialIri: string;
}

/**
 * One rotation cursor per owner/provider/eligible-pool boundary. The resolved
 * model is deliberately absent: model ids (including Pod-defined custom ids)
 * must not create storage keys, while two models that resolve to the same
 * equal-priority eligible pool share that pool's cursor.
 */
export interface CredentialRotationIdentity {
  deployment: string;
  webId: string;
  provider: string;
  /**
   * Opaque fingerprint of the canonical eligible equal-priority pool. Omitted
   * only by direct store callers that reserve the base owner/provider cursor.
   */
  pool?: string;
}

export interface SessionAffinityStore {
  readonly workloadAdmission?: WorkloadAdmission;
  affinityKey(input: SessionAffinityIdentity): string;
  cooldownKey(input: CredentialCooldownIdentity): string;
  rotationKey?(input: CredentialRotationIdentity): string;
  get(input: SessionAffinityIdentity): Promise<SessionAffinityEntry | undefined>;
  set(input: SessionAffinityEntry): Promise<void>;
  delete(input: SessionAffinityIdentity): Promise<void>;
  getCooldown(input: CredentialCooldownIdentity): Promise<Date | undefined>;
  setCooldown(input: CredentialCooldownIdentity & { until: Date }): Promise<void>;
  /**
   * Atomically advances the owner/provider rotation cursor and returns the
   * zero-based slot reserved for this caller. Optional so persisted/custom
   * stores written before rotation still satisfy the interface; routing among
   * multiple equal-priority connections fails predictably when it is absent.
   */
  nextRotationSlot?(input: CredentialRotationIdentity): Promise<number>;
}

export interface SessionAffinityKeyDeriver {
  hashWebId(webId: string): string;
  hashConversationId(conversationId: string): string;
  hashCredentialId(credentialId: string): string;
}

/** The configured store cannot advance the shared cursor atomically. */
export class RotationCursorUnavailableError extends Error {
  public constructor(message = 'AI gateway rotation cursor requires atomic coordination support') {
    super(message);
    this.name = 'RotationCursorUnavailableError';
  }
}

export interface HmacSessionAffinityKeyDeriverOptions {
  secret: string | Uint8Array;
}

export class HmacSessionAffinityKeyDeriver implements SessionAffinityKeyDeriver {
  private readonly secret: Buffer;

  public constructor(options: HmacSessionAffinityKeyDeriverOptions) {
    this.secret = Buffer.isBuffer(options.secret)
      ? Buffer.from(options.secret)
      : Buffer.from(options.secret);
    if (this.secret.byteLength < 16) {
      throw new Error('Session affinity key derivation secret must contain at least 128-bit entropy');
    }
  }

  public hashWebId(webId: string): string {
    return `web_${this.hmac(webId)}`;
  }

  public hashConversationId(conversationId: string): string {
    return `conv_${this.hmac(conversationId)}`;
  }

  public hashCredentialId(credentialId: string): string {
    return `cred_${this.hmac(credentialId)}`;
  }

  private hmac(value: string): string {
    return createHmac('sha256', this.secret).update(value, 'utf8').digest('hex');
  }
}

export function createSessionAffinityKeyDeriver(input: {
  secret?: string | Uint8Array;
  keyDeriver?: SessionAffinityKeyDeriver;
}): SessionAffinityKeyDeriver {
  if (input.keyDeriver) {
    return input.keyDeriver;
  }
  if (!input.secret) {
    throw new Error('Session affinity key derivation requires a deployment secret');
  }
  return new HmacSessionAffinityKeyDeriver({ secret: input.secret });
}

export function affinityStorageKey(input: SessionAffinityIdentity, keyDeriver: SessionAffinityKeyDeriver): string {
  return [
    'ai-gateway',
    'affinity',
    safeKeySegment(input.deployment),
    keyDeriver.hashWebId(input.webId),
    safeKeySegment(input.provider),
    keyDeriver.hashConversationId(input.conversationId),
  ].join(':');
}

/**
 * Volatile cooldown keys are scoped by the canonical absolute credential IRI.
 * The relative id is never part of the key: it is only unique inside one Pod,
 * and using it would make a 429 in one Pod suppress a healthy same-named
 * connection in another Pod under the same owner.
 *
 * `hashCredentialId` derives the opaque `cred_<digest>` segment from whatever
 * identity it is given, so it is fed the canonical IRI here. Only the
 * deployment and owner hash stay alongside it; no raw IRI reaches the store,
 * and pre-existing relative-id entries simply stop matching (they are
 * volatile and expire on their own, never applied across Pod authorities).
 */
export function cooldownStorageKey(input: CredentialCooldownIdentity, keyDeriver: SessionAffinityKeyDeriver): string {
  // `credentialIri` is required by the type; the runtime guard keeps a stale
  // caller from silently falling back to the relative id that caused the
  // cross-Pod leak. Callers must pass the canonical data-layer IRI.
  const credentialIri = typeof input.credentialIri === 'string' ? input.credentialIri.trim() : '';
  if (credentialIri === '') {
    throw new Error('Credential cooldown identity requires a canonical credential IRI');
  }
  return [
    'ai-gateway',
    'cooldown',
    safeKeySegment(input.deployment),
    keyDeriver.hashWebId(input.webId),
    keyDeriver.hashCredentialId(credentialIri),
  ].join(':');
}

/**
 * The rotation slot is an opaque deterministic digest over the
 * deployment/owner/provider boundary. It intentionally does not depend on the
 * process-local affinity secret: Cloud replicas each generate a different
 * secret, and they must all advance the same Redis cursor. This follows the
 * same stable-digest precedent as workload admission coordination.
 */
export function rotationStorageKey(input: CredentialRotationIdentity): string {
  const scope = createHash('sha256').update(JSON.stringify([
    input.deployment,
    input.webId,
    normalizeRotationProvider(input.provider),
    input.pool ?? 'base',
  ])).digest('hex');
  return [
    'ai-gateway',
    'rotation',
    safeKeySegment(input.deployment),
    `slot_${scope}`,
  ].join(':');
}

export function isExpired(date: Date | undefined, now: Date): boolean {
  return Boolean(date && date.getTime() <= now.getTime());
}

function safeKeySegment(value: string): string {
  return value.trim().toLowerCase().replace(/[^a-z0-9._-]+/gu, '_');
}

function normalizeRotationProvider(provider: string): string {
  return provider.trim().toLowerCase();
}
