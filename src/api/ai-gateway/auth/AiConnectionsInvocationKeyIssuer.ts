import { createHash } from 'node:crypto';
import type { AgentActorTokenContext, AuthContext, SolidAuthContext, TaskCredentialBinding } from '../../auth/AuthContext';
import type { StoreContext } from '../../chatkit/store';
import type { AIConnectionInvocationConfig } from '../../../agents/types';
import {
  normalizeActorContext,
  normalizeTaskCredential,
  requireCanonicalOrigin,
  requireCanonicalWebId,
  type GatewayDeployment,
  type InvocationTokenCodec,
} from './InvocationTokenCodec';
import { normalizeVerifiedPodRoot } from '../pod/PodBaseUrlResolver';
import { LOCAL_EXECUTION_PROOF_SCOPE, type LocalExecutionGrant, type LocalExecutionProofInput } from './LocalExecutionProof';

const WORKER_INVOCATION_SCOPES = ['models:read', 'inference:write'];
const AUDIO_INVOCATION_SCOPES = ['inference:write'];
const SUPERAGENT_INVOCATION_SCOPES = ['models:read', 'inference:write', 'sparql:read', 'orchestrate:tasks'];

// ACP can remain in an interactive authentication wait for five minutes.
// Ten minutes covers that boundary plus the resumed turn while retaining a
// hard fifteen-minute ceiling for every stateless invocation token.
const DEFAULT_INVOCATION_KEY_TTL_MS = 10 * 60_000;
const MAX_INVOCATION_KEY_TTL_MS = 15 * 60_000;

export interface AiConnectionsInvocationKeyIssuerOptions {
  codec: InvocationTokenCodec;
  deployment: GatewayDeployment;
  baseUrl: string;
  audience?: string;
  issuer?: string;
  ttlMs?: number;
  reuseSafetyMarginMs?: number;
  maxCacheEntries?: number;
  now?: () => Date;
  /**
   * Resolve the owner's active Gateway model for this invocation.
   *
   * The task runtime reaches the Gateway through this key, so it must name a model the owner
   * actually selected; otherwise the runner falls back to a placeholder the Gateway cannot route.
   * The resolver reuses the same visible-model authority the Gateway serves at `/v1/models`.
   */
  resolveModel?: (input: { webId: string; auth: AuthContext }) => Promise<string | undefined>;
}

/**
 * Produces a short-lived stateless Gateway token at the trusted execution
 * boundary. Nothing is persisted; plaintext exists solely in process memory
 * and the returned invocation context.
 */
export class AiConnectionsInvocationKeyIssuer {
  private readonly codec: InvocationTokenCodec;
  private readonly deployment: GatewayDeployment;
  private readonly baseUrl: string;
  private readonly audience: string;
  private readonly issuer: string;
  private readonly ttlMs: number;
  private readonly reuseSafetyMarginMs: number;
  private readonly maxCacheEntries: number;
  private readonly now: () => Date;
  private readonly resolveModel?: (input: { webId: string; auth: AuthContext }) => Promise<string | undefined>;
  private readonly cache = new Map<string, CachedInvocation>();
  private readonly pending = new Map<string, Promise<CachedInvocation>>();

  public constructor(options: AiConnectionsInvocationKeyIssuerOptions) {
    this.codec = options.codec;
    this.deployment = options.deployment;
    this.baseUrl = requireBaseUrl(options.baseUrl);
    this.audience = requireCanonicalOrigin(options.audience ?? new URL(this.baseUrl).origin, 'audience');
    this.issuer = requireCanonicalOrigin(options.issuer ?? this.audience, 'issuer');
    this.ttlMs = normalizeTtl(options.ttlMs);
    this.reuseSafetyMarginMs = normalizeSafetyMargin(options.reuseSafetyMarginMs, this.ttlMs);
    this.maxCacheEntries = normalizeMaxCacheEntries(options.maxCacheEntries);
    this.now = options.now ?? (() => new Date());
    this.resolveModel = options.resolveModel;
  }

  public async issue(context: StoreContext): Promise<AIConnectionInvocationConfig> {
    const rawAuth = context.auth as AuthContext | undefined;
    const taskCredential = resolveContextTaskCredential(rawAuth, context);
    const actor = resolveContextActor(context);
    const auth = requireTrustedSolidAuth(rawAuth, taskCredential);
    const model = await this.resolveOwnerModel(auth);
    if (taskCredential) {
      if (actor?.agentRole === 'superagent') {
        return this.issueScoped(auth, SUPERAGENT_INVOCATION_SCOPES, model, taskCredential, actor);
      }
      return this.issueScoped(auth, WORKER_INVOCATION_SCOPES, model, taskCredential, actor);
    }
    if (auth.viaApiKey === true && auth.clientId && auth.clientSecret) {
      return {
        baseUrl: this.baseUrl,
        apiKey: encodeClientCredentialsApiKey(auth.clientId, auth.clientSecret),
        ...(model ? { model } : {}),
      };
    }
    return this.issueScoped(auth, WORKER_INVOCATION_SCOPES, model);
  }

  /** The installed device has already re-leased its exact task grant and bound the Pod. */
  public async issueForLocalExecution(context: StoreContext, grant: LocalExecutionGrant,
    sessionId: string): Promise<AIConnectionInvocationConfig> {
    const auth = requireTrustedSolidAuth(context.auth as AuthContext | undefined);
    if (
      this.deployment !== 'local'
      || !auth.viaApiKey
      || !auth.clientId
      || !auth.clientSecret
      || !auth.authorizedPodUrl
      || !sessionId
    ) {
      throw new Error('Local execution proof requires the authorized Pod and session');
    }
    const model = await this.resolveOwnerModel(auth);
    const issuedAt = this.now();
    const localExecutionProof = this.codec.encode({
      deployment: this.deployment,
      issuer: this.issuer,
      audience: this.audience,
      webId: auth.webId,
      podUrl: auth.authorizedPodUrl,
      scopes: [LOCAL_EXECUTION_PROOF_SCOPE],
      issuedAt,
      expiresAt: new Date(issuedAt.getTime() + this.ttlMs),
      jti: executionGrantBinding(grant, sessionId),
    });
    return {
      baseUrl: this.baseUrl,
      apiKey: encodeClientCredentialsApiKey(auth.clientId, auth.clientSecret),
      ...(model ? { model } : {}),
      localExecutionProof,
    };
  }

  public verifiesLocalExecution(input: LocalExecutionProofInput & LocalExecutionGrant): boolean {
    if (this.deployment !== 'local') return false;
    const claims = this.codec.decode(input.proof);
    if (!claims) return false;
    const now = this.now().getTime();
    try {
      return claims.deployment === this.deployment && claims.issuer === this.issuer &&
        claims.audience === this.audience && claims.webId === input.webId &&
        claims.podUrl === normalizeVerifiedPodRoot(input.podUrl) &&
        claims.scopes.length === 1 && claims.scopes[0] === LOCAL_EXECUTION_PROOF_SCOPE &&
        claims.issuedAt.getTime() <= now && claims.expiresAt.getTime() > now &&
        claims.jti === executionGrantBinding(input, input.sessionId);
    } catch {
      return false;
    }
  }

  public async issueClientConfiguration(context: StoreContext): Promise<AIConnectionInvocationConfig> {
    const auth = requireInteractiveSolidAuth(context.auth as AuthContext | undefined, context);
    return this.issueScoped(auth, ['client-config:read', 'client-config:write']);
  }

  /**
   * Issues a stateless short-lived audio-only invocation token (`scopes: ['inference:write']`)
   * for native voice bridges (`POST /v1/audio/transcriptions` and `POST /v1/audio/speech`).
   * Only an interactive Solid DPoP caller may mint one; existing invocation tokens are rejected.
   */
  public async issueAudioInvocation(context: StoreContext): Promise<AIConnectionInvocationConfig> {
    const auth = requireInteractiveSolidAuth(context.auth as AuthContext | undefined, context);
    return this.issueScoped(auth, AUDIO_INVOCATION_SCOPES);
  }

  private async resolveOwnerModel(auth: SolidAuthContext): Promise<string | undefined> {
    if (!this.resolveModel) {
      return undefined;
    }
    try {
      const webId = requireCanonicalWebId(auth.webId);
      const model = await this.resolveModel({ webId, auth });
      return typeof model === 'string' && model.trim().length > 0 ? model.trim() : undefined;
    } catch {
      // A model-lookup failure must not block issuing the invocation key; the runner will then
      // surface the same provider error it would have without a model.
      return undefined;
    }
  }

  private async issueScoped(
    auth: SolidAuthContext,
    scopes: string[],
    model?: string,
    taskCredential?: TaskCredentialBinding,
    actor?: AgentActorTokenContext,
  ): Promise<AIConnectionInvocationConfig> {
    const webId = requireCanonicalWebId(auth.webId);
    const podUrl = auth.authorizedPodUrl;
    const cacheKey = buildInvocationCacheKey(webId, scopes, podUrl, taskCredential, actor);
    const now = this.now();
    const cached = this.cache.get(cacheKey);
    if (cached && cached.expiresAt.getTime() - now.getTime() >= this.reuseSafetyMarginMs) {
      return this.toInvocationConfig(cached, model);
    }
    let pending = this.pending.get(cacheKey);
    if (!pending) {
      pending = Promise.resolve().then(() => this.createInvocation(cacheKey, webId, scopes, now, podUrl, taskCredential, actor));
      this.pending.set(cacheKey, pending);
      const clearPending = (): void => {
        if (this.pending.get(cacheKey) === pending) {
          this.pending.delete(cacheKey);
        }
      };
      void pending.then(clearPending, clearPending);
    }
    const issued = await pending;

    return this.toInvocationConfig(issued, model);
  }

  private createInvocation(
    cacheKey: string,
    webId: string,
    scopes: string[],
    createdAt: Date,
    podUrl?: string,
    taskCredential?: TaskCredentialBinding,
    actor?: AgentActorTokenContext,
  ): CachedInvocation {
    this.pruneCache(createdAt);
    const expiresAt = new Date(createdAt.getTime() + this.ttlMs);
    const plaintext = this.codec.encode({
      deployment: this.deployment,
      audience: this.audience,
      issuer: this.issuer,
      webId,
      ...(podUrl ? { podUrl } : {}),
      scopes,
      issuedAt: createdAt,
      expiresAt,
      ...(taskCredential ? { taskCredential } : {}),
      ...(actor ? { actor } : {}),
    });
    const cached = { plaintext, expiresAt };
    this.cache.set(cacheKey, cached);
    return cached;
  }

  private toInvocationConfig(invocation: CachedInvocation, model?: string): AIConnectionInvocationConfig {
    return {
      baseUrl: this.baseUrl,
      apiKey: invocation.plaintext,
      expiresAt: invocation.expiresAt.toISOString(),
      ...(model ? { model } : {}),
    };
  }

  private pruneCache(now: Date): void {
    for (const [webId, cached] of this.cache) {
      if (cached.expiresAt.getTime() <= now.getTime()) {
        this.cache.delete(webId);
      }
    }
    while (this.cache.size >= this.maxCacheEntries) {
      const oldest = this.cache.keys().next().value as string | undefined;
      if (!oldest) {
        break;
      }
      this.cache.delete(oldest);
    }
  }
}

interface CachedInvocation {
  plaintext: string;
  expiresAt: Date;
}

function executionGrantBinding({ credentialRef, version }: LocalExecutionGrant, sessionId: string): string {
  return createHash('sha256').update(JSON.stringify([LOCAL_EXECUTION_PROOF_SCOPE, credentialRef, version, sessionId])).digest('base64url');
}

function requireTrustedSolidAuth(
  auth: AuthContext | undefined,
  taskCredential?: TaskCredentialBinding,
): SolidAuthContext {
  if (
    auth?.type !== 'solid'
    || typeof auth.webId !== 'string'
    || auth.webId.trim().length === 0
    || auth.viaGatewayApiKey === true
    || auth.internalInvocation === true
    || (auth.viaApiKey === true && !taskCredential && (!auth.clientId || !auth.clientSecret))
  ) {
    throw new Error('AI Connection invocation key requires an authenticated Solid WebID');
  }
  return auth;
}

function requireInteractiveSolidAuth(auth: AuthContext | undefined, context: StoreContext): SolidAuthContext {
  if (
    auth?.type !== 'solid'
    || typeof auth.webId !== 'string'
    || auth.webId.trim().length === 0
    || auth.viaApiKey === true
    || auth.viaGatewayApiKey === true
    || auth.internalInvocation === true
    || auth.taskCredential !== undefined
    || auth.actor !== undefined
    || context.taskCredential !== undefined
    || context.actor !== undefined
  ) {
    throw new Error('AI Connection client configuration requires an authenticated interactive Solid WebID');
  }
  return auth;
}

function resolveContextActor(context: StoreContext): AgentActorTokenContext | undefined {
  if (context.actor === undefined) {
    return undefined;
  }
  return normalizeActorContext(context.actor);
}

function resolveContextTaskCredential(
  auth: AuthContext | undefined,
  context: StoreContext,
): TaskCredentialBinding | undefined {
  const fromAuth = auth?.type === 'solid' && auth.taskCredential !== undefined
    ? normalizeTaskCredential(auth.taskCredential)
    : undefined;
  const fromContext = context.taskCredential !== undefined
    ? normalizeTaskCredential(context.taskCredential)
    : undefined;
  if (fromAuth && fromContext && !sameTaskCredentialBinding(fromAuth, fromContext)) {
    throw new Error('AI Connection invocation taskCredential mismatch between auth and context');
  }
  return fromAuth ?? fromContext;
}

function sameTaskCredentialBinding(a: TaskCredentialBinding, b: TaskCredentialBinding): boolean {
  return a.credentialRef === b.credentialRef
    && a.version === b.version
    && a.ownerGrant === b.ownerGrant;
}

function buildInvocationCacheKey(
  webId: string,
  scopes: string[],
  podUrl?: string,
  taskCredential?: TaskCredentialBinding,
  actor?: AgentActorTokenContext,
): string {
  const scopeKey = scopes.join(' ');
  const parts = [webId, podUrl ?? '', scopeKey];
  if (taskCredential) {
    const credentialKey = taskCredential.credentialRef
      ? `ref:${taskCredential.credentialRef}\nv:${taskCredential.version ?? ''}`
      : 'ownerGrant:true';
    parts.push(credentialKey);
  }
  if (actor) {
    parts.push(
      `actor:${actor.agentRole}:${actor.agentId}:${actor.runId}:${actor.threadId}:${actor.taskId ?? ''}`,
    );
  }
  return parts.join('\n');
}

function encodeClientCredentialsApiKey(clientId: string, clientSecret: string): string {
  return `sk-${Buffer.from(`${clientId}:${clientSecret}`, 'utf8').toString('base64')}`;
}

function requireBaseUrl(value: string): string {
  const normalized = value.trim().replace(/\/+$/u, '');
  if (!normalized) {
    throw new Error('AI Connection invocation baseUrl is required');
  }
  return normalized;
}

function normalizeTtl(value: number | undefined): number {
  const ttlMs = value ?? DEFAULT_INVOCATION_KEY_TTL_MS;
  if (!Number.isFinite(ttlMs) || ttlMs <= 0 || ttlMs > MAX_INVOCATION_KEY_TTL_MS) {
    throw new Error(`AI Connection invocation key TTL must be between 1 and ${MAX_INVOCATION_KEY_TTL_MS} milliseconds`);
  }
  return ttlMs;
}

function normalizeSafetyMargin(value: number | undefined, ttlMs: number): number {
  const margin = value ?? 30_000;
  if (!Number.isFinite(margin) || margin < 0 || margin >= ttlMs) {
    throw new Error('AI Connection invocation key reuse safety margin must be non-negative and less than its TTL');
  }
  return margin;
}

function normalizeMaxCacheEntries(value: number | undefined): number {
  const entries = value ?? 1_024;
  if (!Number.isSafeInteger(entries) || entries <= 0 || entries > 100_000) {
    throw new Error('AI Connection invocation key cache size must be between 1 and 100000');
  }
  return entries;
}
