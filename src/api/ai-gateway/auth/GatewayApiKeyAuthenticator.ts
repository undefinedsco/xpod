import type { IncomingMessage } from 'node:http';
import { createHash } from 'node:crypto';
import type { Authenticator, AuthResult } from '../../auth/Authenticator';
import type { AuthContext, SolidAuthContext } from '../../auth/AuthContext';
import {
  type GatewayDeployment,
  hashGatewayApiKeySecret,
  parseGatewayApiKey,
  verifyGatewayApiKeySecret,
} from './GatewayApiKey';
import type { InvocationTokenClaims, InvocationTokenCodec } from './InvocationTokenCodec';
import { requireCanonicalOrigin } from './InvocationTokenCodec';

export interface GatewayAccessKeyRecord {
  id: string;
  /** CSS credentials are saved configuration, never legacy Gateway authentication records. */
  kind?: 'client-credentials';
  credentialResource?: string;
  owner: string;
  secretHash: string;
  deployment: GatewayDeployment;
  scopes: string[];
  createdAt: Date;
  expiresAt?: Date;
  lastUsedAt?: Date;
  disabledAt?: Date;
  revokedAt?: Date;
  name?: string;
  plaintext?: string;
  /** CSS/OIDC client id of an issued credential; an external runtime identifier. */
  clientCredentialId?: string;
  status?: string;
  appliedTo?: string;
  appliedOn?: string;
  appliedAt?: Date;
}

export const LEGACY_GATEWAY_KEY_AUTHENTICATION = 'legacy-gateway-key-authentication';
export type GatewayAccessKeyRepositoryInternalAccessReason =
  | typeof LEGACY_GATEWAY_KEY_AUTHENTICATION
  | 'gateway-key-verifier';

export interface GatewayAccessKeyRepositoryContext {
  auth?: AuthContext;
  /** Set when the gateway itself is verifying a key, rather than serving an owner request. */
  gatewayKeyVerification?: {
    reason: GatewayAccessKeyRepositoryInternalAccessReason;
  };
}

export interface GatewayAccessKeyRepository {
  createKeyId?(owner: string, deployment: GatewayDeployment): string;
  create(record: GatewayAccessKeyRecord, context?: GatewayAccessKeyRepositoryContext): Promise<GatewayAccessKeyRecord>;
  findById(id: string, context?: GatewayAccessKeyRepositoryContext): Promise<GatewayAccessKeyRecord | undefined>;
  listByOwner(owner: string, context?: GatewayAccessKeyRepositoryContext): Promise<GatewayAccessKeyRecord[]>;
  setEnabled(id: string, enabled: boolean, changedAt: Date, context?: GatewayAccessKeyRepositoryContext): Promise<GatewayAccessKeyRecord | undefined>;
  revoke(id: string, revokedAt: Date, context?: GatewayAccessKeyRepositoryContext): Promise<GatewayAccessKeyRecord | undefined>;
  delete(id: string, context?: GatewayAccessKeyRepositoryContext): Promise<boolean>;
  revealPlaintext(id: string, context?: GatewayAccessKeyRepositoryContext): Promise<string | undefined>;
  touchLastUsed(id: string, lastUsedAt: Date, context?: GatewayAccessKeyRepositoryContext): Promise<void>;
}

export interface GatewayApiKeyAuthenticatorOptions {
  repository?: GatewayAccessKeyRepository;
  deployment: GatewayDeployment;
  requiredScopes?: string[];
  invocationTokenCodec?: InvocationTokenCodec;
  invocationTokenAudience?: string;
  invocationTokenIssuer?: string;
  now?: () => Date;
  maxClockSkewMs?: number;
}

const INVALID_GATEWAY_API_KEY = 'Invalid gateway API key';
export const DEFAULT_GATEWAY_API_KEY_SCOPES = ['models:read', 'inference:write'] as const;
const TASK_INVOCATION_ALLOWED_SCOPES = new Set<string>([
  ...DEFAULT_GATEWAY_API_KEY_SCOPES,
  'sparql:read',
  'orchestrate:tasks',
]);
const RESERVED_NON_POD_PREFIXES = [
  '/api',
  '/v1',
  '/provision',
  '/_matrix',
  '/service',
  '/.well-known',
] as const;
const RESERVED_NON_POD_EXACT_OR_PREFIX_PATHS = [
  '/health',
  '/ready',
  '/auth/callback',
] as const;
const TASK_CONTROL_POD_PATH_PATTERN = /(?:^|\/)\.data\/task\/index\.ttl$/u;
const REPORT_CONTROL_POD_PATH_PATTERN = /(?:^|\/)\.data\/(?:[a-zA-Z0-9._-]+\/)*reports\.ttl$/u;

export class GatewayApiKeyAuthenticator implements Authenticator {
  private readonly repository?: GatewayAccessKeyRepository;
  private readonly deployment: GatewayDeployment;
  private readonly requiredScopes: string[];
  private readonly invocationTokenCodec?: InvocationTokenCodec;
  private readonly invocationTokenAudience?: string;
  private readonly invocationTokenIssuer?: string;
  private readonly now: () => Date;
  private readonly maxClockSkewMs: number;
  private readonly dummyHash: Promise<string>;

  public constructor(options: GatewayApiKeyAuthenticatorOptions) {
    this.repository = options.repository;
    this.deployment = options.deployment;
    this.requiredScopes = options.requiredScopes ?? [...DEFAULT_GATEWAY_API_KEY_SCOPES];
    this.invocationTokenCodec = options.invocationTokenCodec;
    this.invocationTokenAudience = options.invocationTokenAudience
      ? requireCanonicalOrigin(options.invocationTokenAudience, 'audience')
      : undefined;
    this.invocationTokenIssuer = options.invocationTokenIssuer
      ? requireCanonicalOrigin(options.invocationTokenIssuer, 'issuer')
      : this.invocationTokenAudience;
    this.now = options.now ?? (() => new Date());
    this.maxClockSkewMs = options.maxClockSkewMs ?? 5_000;
    if (!Number.isSafeInteger(this.maxClockSkewMs) || this.maxClockSkewMs < 0 || this.maxClockSkewMs > 30_000) {
      throw new Error('Gateway invocation token clock skew must be between 0 and 30000 milliseconds');
    }
    this.dummyHash = hashGatewayApiKeySecret('xpod-gateway-missing-key-dummy-secret');
  }

  public canAuthenticate(request: IncomingMessage): boolean {
    const bearer = this.readBearer(request);
    return Boolean(
      bearer
      && (bearer.startsWith('xpod_inv_v1.') || parseGatewayApiKey(bearer)),
    );
  }

  public async authenticate(request: IncomingMessage): Promise<AuthResult> {
    const bearer = this.readBearer(request);
    if (bearer?.startsWith('xpod_inv_v1.')) {
      return this.authenticateInvocationToken(bearer, request);
    }
    const parsed = bearer ? parseGatewayApiKey(bearer) : undefined;
    if (!parsed) {
      return { success: false, error: INVALID_GATEWAY_API_KEY };
    }
    if (!this.repository) {
      return infrastructureError(new Error('Gateway API key repository is not configured'));
    }
    const repositoryContext: GatewayAccessKeyRepositoryContext = {
      gatewayKeyVerification: { reason: 'gateway-key-verifier' },
    };
    let record: GatewayAccessKeyRecord | undefined;
    try {
      record = await this.repository.findById(parsed.keyId, repositoryContext);
    } catch (cause) {
      return infrastructureError(cause);
    }
    if (!record || record.kind === 'client-credentials') {
      await verifyGatewayApiKeySecret(parsed.secret, await this.dummyHash);
      return invalidGatewayApiKey();
    }

    const secretMatches = await verifyGatewayApiKeySecret(parsed.secret, record.secretHash);
    if (
      !secretMatches
      || parsed.deployment !== this.deployment
      || record.deployment !== this.deployment
      || record.revokedAt
      || record.disabledAt
      || isExpired(record, this.now())
      || !hasRequiredScopes(record.scopes, this.requiredScopes)
    ) {
      return invalidGatewayApiKey();
    }

    const lastUsedAt = this.now();
    try {
      await this.repository.touchLastUsed(record.id, lastUsedAt, repositoryContext);
    } catch (cause) {
      return infrastructureError(cause);
    }

    const context = {
      type: 'solid',
      webId: record.owner,
      accountId: record.owner,
      viaGatewayApiKey: true,
      gatewayRuntimeAccess: true,
      gatewayKeyId: record.id,
      gatewayKeyFingerprint: fingerprintGatewayBearer(bearer!),
      scopes: record.scopes,
      tokenType: 'Bearer',
    } as SolidAuthContext & {
      viaGatewayApiKey: true;
      gatewayRuntimeAccess: true;
      gatewayKeyId: string;
      gatewayKeyFingerprint: string;
      scopes: string[];
    };
    return { success: true, context };
  }

  private authenticateInvocationToken(token: string, request: IncomingMessage): AuthResult {
    const claims = this.invocationTokenCodec?.decode(token);
    if (!claims || !this.validInvocationClaims(claims, request)) {
      return invalidGatewayApiKey();
    }
    const context = {
      type: 'solid',
      webId: claims.webId,
      accountId: claims.webId,
      viaGatewayApiKey: true,
      internalInvocation: true,
      gatewayKeyId: claims.jti,
      gatewayKeyFingerprint: fingerprintGatewayBearer(token),
      scopes: claims.scopes,
      tokenType: 'Bearer',
      ...(claims.taskCredential ? { taskCredential: claims.taskCredential } : {}),
      ...(claims.actor ? { actor: claims.actor } : {}),
    } as SolidAuthContext & {
      viaGatewayApiKey: true;
      internalInvocation: true;
      gatewayKeyId: string;
      gatewayKeyFingerprint: string;
      scopes: string[];
    };
    return { success: true, context };
  }

  private validInvocationClaims(claims: InvocationTokenClaims, request: IncomingMessage): boolean {
    const now = this.now().getTime();
    if (
      claims.deployment !== this.deployment
      || (this.invocationTokenAudience && claims.audience !== this.invocationTokenAudience)
      || (this.invocationTokenIssuer && claims.issuer !== this.invocationTokenIssuer)
      || claims.issuedAt.getTime() > now + this.maxClockSkewMs
      || claims.expiresAt.getTime() <= now
      || !hasRequiredScopes(claims.scopes, this.requiredScopes)
    ) {
      return false;
    }
    if (claims.taskCredential !== undefined || claims.actor !== undefined) {
      return isAllowedTaskInvocationRequest(claims, request);
    }
    return true;
  }

  private readBearer(request: IncomingMessage): string | undefined {
    const authorization = request.headers.authorization;
    if (!authorization?.startsWith('Bearer ')) {
      return undefined;
    }
    return authorization.slice(7).trim();
  }
}

function fingerprintGatewayBearer(bearer: string): string {
  return `sha256:${createHash('sha256').update(bearer).digest('hex')}`;
}

function invalidGatewayApiKey(): AuthResult {
  return {
    success: false,
    error: INVALID_GATEWAY_API_KEY,
    category: 'invalid_credentials',
    statusCode: 401,
  };
}

function infrastructureError(cause: unknown): AuthResult {
  return {
    success: false,
    error: 'Gateway API key authentication unavailable',
    category: 'service_unavailable',
    statusCode: 503,
    cause,
  };
}

function isExpired(record: GatewayAccessKeyRecord, now: Date): boolean {
  return Boolean(record.expiresAt && record.expiresAt.getTime() <= now.getTime());
}

function hasRequiredScopes(scopes: string[], requiredScopes: string[]): boolean {
  return requiredScopes.every((scope) => scopes.includes(scope));
}

type TaskInvocationScope = 'models:read' | 'inference:write' | 'sparql:read' | 'orchestrate:tasks';

interface TaskInvocationPermission {
  scope: TaskInvocationScope;
  requireSuperAgent?: boolean;
}

function isAllowedTaskInvocationRequest(claims: InvocationTokenClaims, request: IncomingMessage): boolean {
  const { scopes, actor } = claims;
  if (scopes.length === 0 || !scopes.every((scope) => TASK_INVOCATION_ALLOWED_SCOPES.has(scope))) {
    return false;
  }
  if (scopes.includes('orchestrate:tasks') && actor?.agentRole !== 'superagent') {
    return false;
  }
  const required = requiredTaskInvocationPermission(request);
  if (!required || !scopes.includes(required.scope)) {
    return false;
  }
  if (required.requireSuperAgent && actor?.agentRole !== 'superagent') {
    return false;
  }
  return true;
}

function requiredTaskInvocationPermission(request: IncomingMessage): TaskInvocationPermission | undefined {
  if (typeof request.url !== 'string' || !request.url.startsWith('/') || request.url.startsWith('//')) {
    return undefined;
  }
  if (typeof request.method !== 'string') {
    return undefined;
  }
  const method = request.method.toUpperCase();
  let pathname: string;
  try {
    const parsed = new URL(request.url, 'http://localhost');
    const rawPath = request.url.split('?', 1)[0];
    if (parsed.hash || parsed.pathname !== rawPath) {
      return undefined;
    }
    pathname = parsed.pathname;
  } catch {
    return undefined;
  }
  if (method === 'GET' && pathname === '/v1/models') {
    return { scope: 'models:read' };
  }
  if (
    method === 'POST'
    && (pathname === '/v1/chat/completions' || pathname === '/v1/responses' || pathname === '/v1/messages')
  ) {
    return { scope: 'inference:write' };
  }

  // Non-API Solid Pod paths only (no /api/*, /v1/*, /provision/*, /_matrix/*, /service/*, /.well-known/*).
  if (!isCandidateSolidPodPathname(pathname)) {
    return undefined;
  }

  if (method === 'POST' && pathname.endsWith('/-/sparql')) {
    return { scope: 'sparql:read' };
  }
  if (method === 'GET' || method === 'HEAD') {
    return { scope: 'sparql:read' };
  }
  if (
    (method === 'PUT' || method === 'PATCH')
    && (TASK_CONTROL_POD_PATH_PATTERN.test(pathname) || REPORT_CONTROL_POD_PATH_PATTERN.test(pathname))
  ) {
    return { scope: 'orchestrate:tasks', requireSuperAgent: true };
  }
  return undefined;
}

function isReservedNonPodPath(candidate: string): boolean {
  const lower = candidate.toLowerCase();
  for (const prefix of RESERVED_NON_POD_PREFIXES) {
    if (lower === prefix || lower.startsWith(`${prefix}/`)) {
      return true;
    }
  }
  for (const reserved of RESERVED_NON_POD_EXACT_OR_PREFIX_PATHS) {
    if (lower === reserved || lower.startsWith(`${reserved}/`)) {
      return true;
    }
  }
  return false;
}

function isCandidateSolidPodPathname(pathname: string): boolean {
  if (!pathname || pathname === '/' || pathname.includes('//') || pathname.includes('\\')) {
    return false;
  }
  if (/[\u0000-\u001f\u007f]/u.test(pathname)) {
    return false;
  }
  if (/%(?:2e|2f|5c|25|00|[01][0-9a-f]|7f)/iu.test(pathname)) {
    return false;
  }
  if (isReservedNonPodPath(pathname)) {
    return false;
  }
  if (pathname.split('/').some((seg) => seg === '.' || seg === '..')) {
    return false;
  }
  try {
    const decoded = decodeURIComponent(pathname);
    if (
      /[\u0000-\u001f\u007f\\]/u.test(decoded)
      || decoded.includes('//')
      || isReservedNonPodPath(decoded)
      || decoded.split('/').some((seg) => seg === '.' || seg === '..')
    ) {
      return false;
    }
  } catch {
    return false;
  }
  return true;
}
