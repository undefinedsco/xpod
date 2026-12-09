import { normalizeVerifiedPodRoot } from '../pod/PodBaseUrlResolver';
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import type { AgentActorTokenContext, TaskCredentialBinding } from '../../auth/AuthContext';

const PREFIX = 'xpod_inv_v1';
const AAD_CONTEXT = 'xpod:gateway:internal-invocation:v1';
const NONCE_BYTES = 12;
const KEY_BYTES = 32;
const MAX_TOKEN_LENGTH = 8_192;
const MAX_CIPHERTEXT_BYTES = 4_096;
const MAX_TTL_MS = 15 * 60_000;
const MAX_SCOPES = 8;
const MAX_TASK_CREDENTIAL_REF_LENGTH = 256;
const MAX_ACTOR_ID_LENGTH = 512;
const REQUIRED_PAYLOAD_KEYS = ['aud', 'deployment', 'exp', 'iat', 'iss', 'jti', 'kid', 'scopes', 'v', 'webId'] as const;
const OPTIONAL_PAYLOAD_KEYS = new Set(['actor', 'podUrl', 'taskCredential']);
const REQUIRED_PAYLOAD_KEY_SET = new Set<string>(REQUIRED_PAYLOAD_KEYS);

export interface InvocationTokenClaims {
  version: 1;
  kid: string;
  deployment: GatewayDeployment;
  audience: string;
  issuer: string;
  webId: string;
  /** Signed canonical storage binding; absent only on legacy unbound invocations. */
  podUrl?: string;
  scopes: string[];
  issuedAt: Date;
  expiresAt: Date;
  jti: string;
  taskCredential?: TaskCredentialBinding;
  actor?: AgentActorTokenContext;
}

export type GatewayDeployment = 'cloud' | 'local';

export interface InvocationTokenSecret {
  kid: string;
  secret: string;
}

export interface InvocationTokenInput {
  deployment: GatewayDeployment;
  audience: string;
  issuer: string;
  webId: string;
  /** Signed canonical storage binding; absent only on legacy unbound invocations. */
  podUrl?: string;
  scopes: string[];
  issuedAt: Date;
  expiresAt: Date;
  jti?: string;
  taskCredential?: TaskCredentialBinding;
  actor?: AgentActorTokenContext;
}

export interface InvocationTokenCodec {
  encode(input: InvocationTokenInput): string;
  decode(token: string): InvocationTokenClaims | undefined;
}

export interface AesInvocationTokenCodecOptions {
  active: InvocationTokenSecret;
  previous?: InvocationTokenSecret[];
}

export class AesInvocationTokenCodec implements InvocationTokenCodec {
  private readonly active: { kid: string; key: Buffer };
  private readonly ring = new Map<string, Buffer>();

  public constructor(options: AesInvocationTokenCodecOptions) {
    this.active = normalizeSecret(options.active);
    this.ring.set(this.active.kid, this.active.key);
    for (const previous of options.previous ?? []) {
      const normalized = normalizeSecret(previous);
      if (this.ring.has(normalized.kid)) {
        throw new Error(`Duplicate invocation token key id: ${normalized.kid}`);
      }
      this.ring.set(normalized.kid, normalized.key);
    }
  }

  public encode(input: InvocationTokenInput): string {
    const webId = requireCanonicalWebId(input.webId);
    const audience = requireCanonicalOrigin(input.audience, 'audience');
    const issuer = requireCanonicalOrigin(input.issuer, 'issuer');
    const scopes = requireScopes(input.scopes);
    const issuedAt = requireTimestamp(input.issuedAt, 'issuedAt');
    const expiresAt = requireTimestamp(input.expiresAt, 'expiresAt');
    if (expiresAt <= issuedAt || expiresAt - issuedAt > MAX_TTL_MS) {
      throw new Error(`Invocation token TTL must be between 1 and ${MAX_TTL_MS} milliseconds`);
    }
    const taskCredential = input.taskCredential !== undefined
      ? normalizeTaskCredential(input.taskCredential)
      : undefined;
    const actor = input.actor !== undefined
      ? normalizeActorContext(input.actor)
      : undefined;
    const payload = {
      v: 1,
      kid: this.active.kid,
      deployment: input.deployment,
      aud: audience,
      iss: issuer,
      webId,
      ...(input.podUrl !== undefined ? { podUrl: normalizeVerifiedPodRoot(input.podUrl) } : {}),
      scopes,
      iat: issuedAt,
      exp: expiresAt,
      jti: input.jti ?? randomBytes(18).toString('base64url'),
      ...(taskCredential ? { taskCredential } : {}),
      ...(actor ? { actor } : {}),
    };
    const nonce = randomBytes(NONCE_BYTES);
    const aad = Buffer.from(`${AAD_CONTEXT}.${this.active.kid}`);
    const cipher = createCipheriv('aes-256-gcm', this.active.key, nonce);
    cipher.setAAD(aad);
    const ciphertext = Buffer.concat([
      cipher.update(JSON.stringify(payload), 'utf8'),
      cipher.final(),
    ]);
    const tag = cipher.getAuthTag();
    return [
      PREFIX,
      this.active.kid,
      nonce.toString('base64url'),
      ciphertext.toString('base64url'),
      tag.toString('base64url'),
    ].join('.');
  }

  public decode(token: string): InvocationTokenClaims | undefined {
    if (token.length > MAX_TOKEN_LENGTH) {
      return undefined;
    }
    const parts = token.split('.');
    if (parts.length !== 5 || parts[0] !== PREFIX) {
      return undefined;
    }
    const kid = parts[1];
    const key = this.ring.get(kid);
    if (
      !key
      || !parts.slice(1).every((part) => /^[A-Za-z0-9_-]+$/u.test(part))
    ) {
      return undefined;
    }
    try {
      const nonce = decodeCanonicalBase64Url(parts[2]);
      const ciphertext = decodeCanonicalBase64Url(parts[3]);
      const tag = decodeCanonicalBase64Url(parts[4]);
      if (!nonce || !ciphertext || !tag) {
        return undefined;
      }
      if (
        nonce.length !== NONCE_BYTES
        || ciphertext.length === 0
        || ciphertext.length > MAX_CIPHERTEXT_BYTES
        || tag.length !== 16
      ) {
        return undefined;
      }
      const decipher = createDecipheriv('aes-256-gcm', key, nonce);
      decipher.setAAD(Buffer.from(`${AAD_CONTEXT}.${kid}`));
      decipher.setAuthTag(tag);
      const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
      const parsed = JSON.parse(plaintext.toString('utf8')) as Record<string, unknown>;
      const keys = Object.keys(parsed);
      const hasAllRequiredKeys = REQUIRED_PAYLOAD_KEYS.every((k) => Object.prototype.hasOwnProperty.call(parsed, k));
      const hasOnlyAllowedKeys = keys.every((k) => REQUIRED_PAYLOAD_KEY_SET.has(k) || OPTIONAL_PAYLOAD_KEYS.has(k));
      const hasTaskCredential = Object.prototype.hasOwnProperty.call(parsed, 'taskCredential');
      const hasActor = Object.prototype.hasOwnProperty.call(parsed, 'actor');
      if (
        !hasAllRequiredKeys
        || !hasOnlyAllowedKeys
        || parsed.v !== 1
        || parsed.kid !== kid
        || (parsed.deployment !== 'local' && parsed.deployment !== 'cloud')
        || typeof parsed.aud !== 'string'
        || typeof parsed.iss !== 'string'
        || typeof parsed.webId !== 'string'
        || (parsed.podUrl !== undefined && typeof parsed.podUrl !== 'string')
        || !Array.isArray(parsed.scopes)
        || typeof parsed.iat !== 'number'
        || typeof parsed.exp !== 'number'
        || typeof parsed.jti !== 'string'
        || !/^[A-Za-z0-9_-]{16,128}$/u.test(parsed.jti)
      ) {
        return undefined;
      }
      const audience = requireCanonicalOrigin(parsed.aud, 'audience');
      const issuer = requireCanonicalOrigin(parsed.iss, 'issuer');
      const webId = requireCanonicalWebId(parsed.webId);
      const podUrl = parsed.podUrl === undefined ? undefined : normalizeVerifiedPodRoot(parsed.podUrl as string);
      const scopes = requireScopes(parsed.scopes);
      const issuedAt = requireEpoch(parsed.iat);
      const expiresAt = requireEpoch(parsed.exp);
      if (expiresAt <= issuedAt || expiresAt - issuedAt > MAX_TTL_MS) {
        return undefined;
      }
      const taskCredential = hasTaskCredential
        ? normalizeTaskCredential(parsed.taskCredential)
        : undefined;
      const actor = hasActor
        ? normalizeActorContext(parsed.actor)
        : undefined;
      return {
        version: 1,
        kid,
        deployment: parsed.deployment,
        audience,
        issuer,
        webId,
        ...(podUrl ? { podUrl } : {}),
        scopes,
        issuedAt: new Date(issuedAt),
        expiresAt: new Date(expiresAt),
        jti: parsed.jti,
        ...(taskCredential ? { taskCredential } : {}),
        ...(actor ? { actor } : {}),
      };
    } catch {
      return undefined;
    }
  }
}

export function requireCanonicalOrigin(value: string, name = 'origin'): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`Invocation token ${name} must be a canonical HTTP(S) origin`);
  }
  if (
    (url.protocol !== 'https:' && url.protocol !== 'http:')
    || url.username
    || url.password
    || url.pathname !== '/'
    || url.search
    || url.hash
    || url.origin !== value
  ) {
    throw new Error(`Invocation token ${name} must be a canonical HTTP(S) origin`);
  }
  return url.origin;
}

function decodeCanonicalBase64Url(value: string): Buffer | undefined {
  const decoded = Buffer.from(value, 'base64url');
  return decoded.toString('base64url') === value ? decoded : undefined;
}

function normalizeSecret(input: InvocationTokenSecret): { kid: string; key: Buffer } {
  const kid = input.kid.trim();
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u.test(kid)) {
    throw new Error('Invocation token key id is invalid');
  }
  if (!input.secret.trim()) {
    throw new Error('Invocation token secret is required');
  }
  return {
    kid,
    key: createHash('sha256')
      .update(`${AAD_CONTEXT}\0`, 'utf8')
      .update(input.secret, 'utf8')
      .digest()
      .subarray(0, KEY_BYTES),
  };
}

export function requireCanonicalWebId(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error('Invocation token WebID must be a canonical HTTP(S) URL');
  }
  if (
    (url.protocol !== 'https:' && url.protocol !== 'http:')
    || url.username
    || url.password
    || url.href !== value
  ) {
    throw new Error('Invocation token WebID must be a canonical HTTP(S) URL');
  }
  return url.href;
}

function requireScopes(value: unknown[]): string[] {
  if (
    value.length === 0
    || value.length > MAX_SCOPES
    || value.some((scope) => typeof scope !== 'string' || !/^[a-z][a-z0-9-]*:[a-z][a-z0-9-]*$/u.test(scope))
    || new Set(value).size !== value.length
  ) {
    throw new Error('Invocation token scopes are invalid');
  }
  return [...value] as string[];
}

function requireTimestamp(value: Date, name: string): number {
  const timestamp = value.getTime();
  if (!Number.isSafeInteger(timestamp) || timestamp < 0) {
    throw new Error(`Invocation token ${name} is invalid`);
  }
  return timestamp;
}

function requireEpoch(value: number): number {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error('Invocation token timestamp is invalid');
  }
  return value;
}

const ALLOWED_TASK_CREDENTIAL_KEYS = new Set(['credentialRef', 'version', 'ownerGrant']);

export function normalizeTaskCredential(value: unknown): TaskCredentialBinding {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error('Invocation token taskCredential is invalid');
  }
  const candidate = value as Record<string, unknown>;
  for (const key of Object.keys(candidate)) {
    if (!ALLOWED_TASK_CREDENTIAL_KEYS.has(key)) {
      throw new Error('Invocation token taskCredential is invalid');
    }
  }
  const { credentialRef, version, ownerGrant } = candidate;
  if (credentialRef !== undefined) {
    if (
      typeof credentialRef !== 'string'
      || credentialRef.length === 0
      || credentialRef.length > MAX_TASK_CREDENTIAL_REF_LENGTH
      || credentialRef.trim() !== credentialRef
      || /[\s\u0000-\u001f\u007f]/u.test(credentialRef)
      || ownerGrant !== undefined
    ) {
      throw new Error('Invocation token taskCredential is invalid');
    }
    if (version !== undefined) {
      if (typeof version !== 'number' || !Number.isSafeInteger(version) || version < 1) {
        throw new Error('Invocation token taskCredential is invalid');
      }
      return { credentialRef, version };
    }
    return { credentialRef };
  }
  if (ownerGrant === true && version === undefined) {
    return { ownerGrant: true };
  }
  throw new Error('Invocation token taskCredential is invalid');
}

const ALLOWED_ACTOR_KEYS = new Set(['agentRole', 'agentId', 'runId', 'threadId', 'taskId']);

function requireActorId(value: unknown, field: string): string {
  if (
    typeof value !== 'string'
    || value.length === 0
    || value.length > MAX_ACTOR_ID_LENGTH
    || value.trim() !== value
    || /[\u0000-\u001f\u007f]/u.test(value)
  ) {
    throw new Error(`Invocation token actor.${field} is invalid`);
  }
  return value;
}

export function normalizeActorContext(value: unknown): AgentActorTokenContext {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error('Invocation token actor is invalid');
  }
  const candidate = value as Record<string, unknown>;
  for (const key of Object.keys(candidate)) {
    if (!ALLOWED_ACTOR_KEYS.has(key)) {
      throw new Error('Invocation token actor is invalid');
    }
  }
  if (candidate.agentRole !== 'superagent' && candidate.agentRole !== 'worker') {
    throw new Error('Invocation token actor.agentRole must be "superagent" or "worker"');
  }
  const agentId = requireActorId(candidate.agentId, 'agentId');
  const runId = requireActorId(candidate.runId, 'runId');
  const threadId = requireActorId(candidate.threadId, 'threadId');
  const taskId = candidate.taskId !== undefined
    ? requireActorId(candidate.taskId, 'taskId')
    : undefined;
  return {
    agentRole: candidate.agentRole,
    agentId,
    runId,
    threadId,
    ...(taskId !== undefined ? { taskId } : {}),
  };
}
