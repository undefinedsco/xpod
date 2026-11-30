import {
  matchesPlatformModelRole,
  parseBuiltinProviderDirectory,
  PLATFORM_MODEL_ROLES,
} from '@undefineds.co/ai-connections/client';
import type {
  AiBuiltinProviderSummary,
  AiGatewayCatalogModel,
} from '@undefineds.co/ai-connections/client';

/**
 * The managed platform-model host adapter (V06 / architecture §9.3).
 *
 * A Local deployment authenticates the owner through the configured Cloud
 * identity, but its own Gateway cannot spend that session: the Solid token is
 * DPoP-bound to the Local origin, and replaying the captured proof at Cloud is
 * both impossible (the private key never leaves this browser) and forbidden.
 *
 * The sanctioned route is therefore a request the browser signs *for Cloud*:
 * the live Solid SDK session builds a fresh proof whose `htu` is the configured
 * hosted URL, and only the canonical platform endpoints are addressed. Nothing
 * here copies, strips or exchanges a credential, and nothing here invents an
 * origin: the authority is the pair this Local runtime already verified through
 * its own `/provision/status` (`oidcIssuer` + `cloudUrl`), checked to belong to
 * one tenant and to differ from this deployment's own origins.
 *
 * When that authority is absent, malformed or contradicted, no request is made
 * and callers get a typed local failure instead of a silent fallback.
 */

/** The one Cloud identity origin implied by the Local default issuer (mirrors `src/runtime/oidc-issuer.ts`). */
const OFFICIAL_CLOUD_IDENTITY_ORIGIN = 'https://id.undefineds.co';
/** The Cloud API origin belonging to {@link OFFICIAL_CLOUD_IDENTITY_ORIGIN}. */
const OFFICIAL_CLOUD_API_ORIGIN = 'https://api.undefineds.co';

/** The platform inference endpoint this adapter serves. */
const HOSTED_CHAT_PATH = '/v1/chat/completions';
/** The platform directory endpoint this adapter serves. */
const HOSTED_MODELS_PATH = '/v1/models';
/**
 * The deployment's declared read-only provider directory.
 *
 * This is the one endpoint that distinguishes what the deployment runs from what
 * the user connected: `builtin: true` + `readOnly: true` rows are the platform's
 * own models, and every other row is somebody's Pod-backed connection. Only the
 * declared part is read here, so a hosted read can never turn into a second
 * management surface for the user's Cloud connections.
 */
const HOSTED_PROVIDERS_PATH = '/api/ai/providers';
/** Same budget the deployment platform catalog uses (`docs/platform-gateway-models.md`). */
const HOSTED_DIRECTORY_TIMEOUT_MS = 5_000;
/**
 * Body keys that select a Pod credential. They are the server's explicit
 * "personal model" route, so a request carrying one is never hosted.
 */
const CREDENTIAL_BODY_KEYS = [
  'credential',
  'credential_id',
  'credentialId',
  'xpod_credential_id',
  'xpodCredentialId',
  'apiKey',
  'api_key',
] as const;

export type HostedPlatformFailureCode =
  | 'no_verified_authority'
  | 'untrusted_authority'
  | 'stale_owner'
  | 'redirected'
  | 'invalid_response'
  | 'invalid_request'
  | 'platform_request_failed';

export class HostedPlatformRouteError extends Error {
  public readonly code: HostedPlatformFailureCode;

  public constructor(code: HostedPlatformFailureCode, message: string) {
    super(message);
    this.code = code;
    this.name = 'HostedPlatformRouteError';
  }
}

export type HostedPlatformUnavailableReason =
  | 'not_managed'
  | 'missing_issuer'
  | 'missing_cloud_url'
  | 'missing_owner'
  /**
   * This node's own `/provision/status` could not be read, so whether it is
   * Cloud-paired at all is unknown. It is not `not_managed`: guessing that would
   * quietly send platform ids to the Local Gateway, which cannot sign for them.
   */
  | 'unverified_pairing';

export type HostedPlatformRejectionReason =
  | 'untrusted_issuer'
  | 'untrusted_cloud_url'
  | 'tenant_mismatch'
  | 'insecure_authority'
  | 'local_authority';

/**
 * The single trusted hosted authority for this session.
 *
 * `apiOrigin` is an origin, never a caller-supplied URL: the adapter appends
 * only the two canonical paths above, so no caller can redirect the session's
 * signature somewhere else.
 */
export interface HostedPlatformAuthority {
  readonly webId: string;
  /** Canonical issuer (trailing slash), exactly the identity that signed in. */
  readonly issuer: string;
  /** The configured Cloud API origin, as verified through `/provision/status`. */
  readonly apiOrigin: string;
}

export type HostedPlatformResolution =
  | { readonly status: 'ready'; readonly authority: HostedPlatformAuthority }
  | { readonly status: 'unavailable'; readonly reason: HostedPlatformUnavailableReason }
  | { readonly status: 'rejected'; readonly reason: HostedPlatformRejectionReason };

export interface ResolveHostedPlatformAuthorityInput {
  readonly webId?: string;
  /** Issuer the live session was validated against, from the runtime. */
  readonly issuer?: string;
  /**
   * Issuer this node reports as configured. It must agree with the live
   * session's issuer: two different identity origins in one pairing are a
   * tenant contradiction, not a hosted authority.
   */
  readonly configuredIssuer?: string;
  /** `cloudUrl` this Local runtime reported from its own `/provision/status`. */
  readonly cloudUrl?: string;
  /** True only when the runtime reported a managed (Cloud-paired) deployment. */
  readonly managed?: boolean;
  /** This page's origin and the opened Pod origin: never a hosted authority. */
  readonly pageOrigin?: string;
  readonly podUrl?: string;
}

/**
 * Resolve and validate the hosted authority, or state exactly why there is none.
 *
 * The tenant check is what makes this "the configured authority" rather than
 * "whatever the status body says": a Cloud API origin is only accepted when it
 * is the one implied by the verified identity origin.
 */
export function resolveHostedPlatformAuthority(
  input: ResolveHostedPlatformAuthorityInput,
): HostedPlatformResolution {
  if (input.managed !== true) {
    return { status: 'unavailable', reason: 'not_managed' };
  }
  const issuer = normalizeIssuer(input.issuer);
  if (!issuer) {
    return input.issuer === undefined
      ? { status: 'unavailable', reason: 'missing_issuer' }
      : { status: 'rejected', reason: 'untrusted_issuer' };
  }
  if (input.configuredIssuer !== undefined) {
    const configured = normalizeIssuer(input.configuredIssuer);
    if (!configured) {
      return { status: 'rejected', reason: 'untrusted_issuer' };
    }
    if (configured !== issuer) {
      return { status: 'rejected', reason: 'tenant_mismatch' };
    }
  }
  if (input.cloudUrl === undefined || input.cloudUrl.trim() === '') {
    return { status: 'unavailable', reason: 'missing_cloud_url' };
  }
  const cloud = normalizeAuthorityOrigin(input.cloudUrl);
  if (!cloud) {
    return { status: 'rejected', reason: 'untrusted_cloud_url' };
  }
  if (cloud.origin !== hostedApiOriginForIssuer(issuer)) {
    return { status: 'rejected', reason: 'tenant_mismatch' };
  }
  if (cloud.protocol !== 'https:' && !isLoopbackHostname(cloud.hostname)) {
    return { status: 'rejected', reason: 'insecure_authority' };
  }
  const ownOrigins = [originOf(input.pageOrigin), originOf(input.podUrl)].filter(Boolean);
  if (ownOrigins.includes(cloud.origin)) {
    return { status: 'rejected', reason: 'local_authority' };
  }
  if (!isHttpResource(input.webId)) {
    return { status: 'unavailable', reason: 'missing_owner' };
  }
  return {
    status: 'ready',
    authority: { webId: input.webId, issuer, apiOrigin: cloud.origin },
  };
}

/** The Cloud API origin implied by an identity origin (the server's own rule). */
export function hostedApiOriginForIssuer(issuer: string): string {
  const origin = new URL(issuer).origin;
  return origin === OFFICIAL_CLOUD_IDENTITY_ORIGIN ? OFFICIAL_CLOUD_API_ORIGIN : origin;
}

/** The live owner facts this adapter is allowed to rely on. */
export interface HostedPlatformOwner {
  readonly webId?: string;
  readonly issuer?: string;
  /**
   * Identity of the live session snapshot (`session.getSnapshot()`), when the
   * host can supply one. The SDK publishes a new snapshot for every new
   * authentication, including a same-owner re-authentication, so comparing
   * identity is how a response stays bound to the exact authentication
   * generation that requested it. A host without one keeps the owner check.
   */
  readonly sessionSnapshot?: unknown;
}

/** The live session facts this adapter is allowed to rely on. */
export interface HostedPlatformSession {
  /**
   * The SDK's revocable capability for `authority.webId`. It signs the URL it
   * is given, so the request must already be the canonical hosted URL.
   */
  readonly authorizedFetch: typeof fetch;
  /** Re-read the live owner, so a replaced session can never adopt a response. */
  currentOwner(): HostedPlatformOwner;
}

export interface HostedPlatformModelsOptions {
  readonly authority: HostedPlatformAuthority;
  readonly session: HostedPlatformSession;
  readonly directoryTimeoutMs?: number;
}

export interface HostedPlatformModels {
  /** Diagnostics only: the verified API origin, never a credential. */
  readonly origin: string;
  readonly webId: string;
  /** The deployment's platform directory, exactly as Cloud publishes it. */
  listCatalog(options?: { readonly signal?: AbortSignal }): Promise<AiGatewayCatalogModel[]>;
  /**
   * The deployment's own declared models, read from the same canonical Cloud
   * directory the settings surface uses.
   *
   * Only rows the deployment declares about itself are returned: the parser
   * drops anything without `builtin: true` + `readOnly: true`, and drops a row
   * that carries credentials or offerings, so a hosted read cannot become a
   * management surface for the user's Cloud connections.
   */
  listBuiltinProviders(options?: { readonly signal?: AbortSignal }): Promise<AiBuiltinProviderSummary[]>;
  /**
   * One platform inference call, signed for the hosted origin. Returns the
   * upstream response untouched so streaming and cancellation stay the
   * caller's.
   */
  chat(
    body: Record<string, unknown>,
    options?: { readonly signal?: AbortSignal },
  ): Promise<Response>;
}

export function createHostedPlatformModels({
  authority,
  session,
  directoryTimeoutMs = HOSTED_DIRECTORY_TIMEOUT_MS,
}: HostedPlatformModelsOptions): HostedPlatformModels {
  const ownsAuthority = (owner: HostedPlatformOwner): boolean => owner.webId === authority.webId
    && normalizeIssuer(owner.issuer) === authority.issuer;
  const assertOwner = (): HostedPlatformOwner => {
    const owner = session.currentOwner();
    if (!ownsAuthority(owner)) throw staleOwnerError();
    return owner;
  };
  /**
   * The session that requested the response is still the one running.
   *
   * Owner identity alone is not enough: the SDK publishes a NEW snapshot for a
   * same-WebID re-authentication (its `authenticationGeneration` advances), so
   * response bytes minted for the previous generation must not be delivered to
   * the new one. When the host supplies the snapshot, identity is compared;
   * without one, the verified owner comparison remains the boundary.
   */
  const isCurrentSession = (captured: HostedPlatformOwner): boolean => {
    const current = session.currentOwner();
    if (current.webId !== captured.webId || normalizeIssuer(current.issuer) !== normalizeIssuer(captured.issuer)) {
      return false;
    }
    return captured.sessionSnapshot === undefined
      ? true
      : current.sessionSnapshot !== undefined && current.sessionSnapshot === captured.sessionSnapshot;
  };

  const send = async (
    path: string,
    init: { method: 'GET' | 'POST'; body?: string; signal?: AbortSignal; timeoutMs?: number },
  ): Promise<{ response: Response; owner: HostedPlatformOwner }> => {
    const owner = assertOwner();
    const url = `${authority.apiOrigin}${path}`;
    const signal = combineSignals(
      init.signal,
      init.timeoutMs ? AbortSignal.timeout(init.timeoutMs) : undefined,
    );
    let response: Response;
    try {
      // The session fetch adds the Authorization/DPoP pair bound to THIS URL.
      // No caller header is forwarded: not an upstream Authorization, not a
      // Pod URL header, not a redirect override.
      response = await session.authorizedFetch(url, {
        method: init.method,
        credentials: 'omit',
        mode: 'cors',
        redirect: 'error',
        cache: 'no-store',
        headers: {
          accept: 'application/json',
          ...(init.body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        ...(init.body === undefined ? {} : { body: init.body }),
        ...(signal ? { signal } : {}),
      });
    } catch (error) {
      if (error instanceof HostedPlatformRouteError) throw error;
      if (isAbortLike(error)) throw error;
      throw new HostedPlatformRouteError('platform_request_failed', '云端平台模型请求失败。');
    }
    try {
      assertHostedResponse(response, authority.apiOrigin);
      if (!isCurrentSession(owner)) throw staleOwnerError();
      return { response, owner };
    } catch (error) {
      void response.body?.cancel().catch(() => undefined);
      throw error;
    }
  };

  return {
    origin: authority.apiOrigin,
    webId: authority.webId,

    async listCatalog(options = {}) {
      const { response, owner } = await send(HOSTED_MODELS_PATH, {
        method: 'GET',
        signal: options.signal,
        timeoutMs: directoryTimeoutMs,
      });
      if (!response.ok) {
        await response.arrayBuffer().catch(() => undefined);
        throw new HostedPlatformRouteError('platform_request_failed', '云端平台模型目录读取失败。');
      }
      const payload = await readJson(response);
      // A session can be replaced while the headers are already known and the
      // JSON is still arriving. This directory belongs to the session that asked
      // for it, so a replaced one must not adopt it.
      if (!isCurrentSession(owner)) throw staleOwnerError();
      const models = parseHostedCatalog(payload);
      if (!models) {
        throw new HostedPlatformRouteError('invalid_response', '云端平台模型目录返回了无效响应。');
      }
      return models;
    },

    async listBuiltinProviders(options = {}) {
      const { response, owner } = await send(HOSTED_PROVIDERS_PATH, {
        method: 'GET',
        signal: options.signal,
        timeoutMs: directoryTimeoutMs,
      });
      if (!response.ok) {
        await response.arrayBuffer().catch(() => undefined);
        throw new HostedPlatformRouteError('platform_request_failed', '云端平台模型目录读取失败。');
      }
      const payload = await readJson(response);
      // Same rule as the catalogue: a directory fetched for one session
      // generation is never adopted by the next one.
      if (!isCurrentSession(owner)) throw staleOwnerError();
      // The shared contract owns the declaration rule (builtin + readOnly, no
      // credentials/offerings, own-deployment model owner). `undefined` is the
      // envelope that is not a directory at all - a failure here, not "none".
      const providers = parseBuiltinProviderDirectory(payload);
      if (!providers) {
        throw new HostedPlatformRouteError('invalid_response', '云端平台模型目录返回了无效响应。');
      }
      return providers;
    },

    async chat(body, options = {}) {
      const model = platformWireModelId(typeof body.model === 'string' ? body.model : '');
      if (!model) {
        throw new HostedPlatformRouteError('invalid_request', '该请求不是可托管的平台模型请求。');
      }
      if (CREDENTIAL_BODY_KEYS.some((key) => key in body)) {
        throw new HostedPlatformRouteError('invalid_request', '显式凭据请求必须走本地模型路由。');
      }
      const { response, owner } = await send(HOSTED_CHAT_PATH, {
        method: 'POST',
        // Cloud's builtin connection only accepts the bare id the shared role
        // contract publishes; `undefineds/linx` and `xpod-builtin/linx` are
        // spellings of that same program model.
        body: JSON.stringify({ ...body, model }),
        signal: options.signal,
      });
      return bindResponseToSession(response, () => isCurrentSession(owner));
    },
  };
}

function staleOwnerError(): HostedPlatformRouteError {
  return new HostedPlatformRouteError('stale_owner', 'Solid 会话已改变，请重新登录后再试。');
}

/**
 * Keep the response bound to the session generation that requested it.
 *
 * Headers arrive before the body, so an ended session can still be holding an
 * open stream; without this the caller would read the new owner's bytes under
 * the old owner's request. The wrapper is a pass-through: same status, headers
 * and bytes, the upstream reader's own pacing is kept as backpressure, and a
 * caller cancellation is forwarded to it. No request is replayed and no
 * replacement call is made - the only new outcome is an abort for bytes the
 * caller is no longer entitled to.
 */
function bindResponseToSession(response: Response, isCurrent: () => boolean): Response {
  const upstream = response.body;
  // A bodyless response (204, HEAD) has no later bytes to inherit.
  if (!upstream) return response;
  const reader = upstream.getReader();
  const guarded = new ReadableStream<Uint8Array>({
    async pull(controller) {
      // Checked before waiting, so a session that already ended is never asked
      // for another byte.
      if (!isCurrent()) {
        void reader.cancel().catch(() => undefined);
        controller.error(staleSessionAbort());
        return;
      }
      let chunk: ReadableStreamReadResult<Uint8Array>;
      try {
        chunk = await reader.read();
      } catch (error) {
        controller.error(error);
        return;
      }
      if (!isCurrent()) {
        // The session ended while this chunk was in flight: discard it instead
        // of handing it to the caller.
        void reader.cancel().catch(() => undefined);
        controller.error(staleSessionAbort());
        return;
      }
      if (chunk.done) {
        controller.close();
        return;
      }
      controller.enqueue(chunk.value);
    },
    async cancel(reason) {
      await reader.cancel(reason);
    },
  }, { highWaterMark: 0 });
  const bound = new Response(guarded, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
  // The response is the same one that was already verified; carrying its URL and
  // redirect facts keeps callers that inspect them on the original result.
  retainResponseFacts(bound, response);
  return bound;
}

/**
 * The SDK's own cancellation shape for an ended session
 * (`createAuthenticatedFetch`), so existing consumers handle it unchanged.
 */
function staleSessionAbort(): Error {
  const error = new Error('Authenticated session is no longer current');
  error.name = 'AbortError';
  return error;
}

/** Copy `url` / `type` / `redirected`, which a synthesized Response lacks. */
function retainResponseFacts(target: Response, source: Response): void {
  for (const key of ['url', 'type', 'redirected'] as const) {
    try {
      Object.defineProperty(target, key, { value: source[key], configurable: true, enumerable: false });
    } catch {
      // A platform whose Response refuses the override keeps the plain wrapper;
      // status, headers and bytes are already preserved.
    }
  }
}

/**
 * The deployment provider that advertises the platform models. A client that
 * follows a provider/model reference (`xpod-builtin/linx`) is naming the same
 * program model as the bare id; the deployment's own `canonicalModel` strips
 * exactly this prefix, so it is a spelling of the platform id, not a second
 * model.
 */
const DEPLOYMENT_BUILTIN_PROVIDER = 'xpod-builtin';

/** The platform routing ids the hosted inference route accepts. */
export function isPlatformModelId(modelId: string): boolean {
  return platformWireModelId(modelId) !== undefined;
}

/**
 * The single public wire id for a platform model, or `undefined` when the id is
 * not one the deployment's program models name.
 *
 * The shared role contract publishes the bare id and reserves its own
 * `undefineds/<id>` protocol namespace to it; the deployment advertises the same
 * models under `xpod-builtin/<id>`, which its server-side `canonicalModel`
 * accepts and reduces to the bare id. Cloud's builtin connection only accepts
 * the bare id, so all three spellings are reduced here to the one wire id the
 * shared contract publishes. Everything else - a personal model, another
 * provider's namespace, an undeclared id - stays untouched by returning
 * `undefined`, so callers keep the Local Gateway's own answer.
 */
export function platformWireModelId(modelId: string): string | undefined {
  const trimmed = modelId.trim();
  if (!trimmed) return undefined;
  const roles = Object.keys(PLATFORM_MODEL_ROLES) as Array<keyof typeof PLATFORM_MODEL_ROLES>;
  const declared = (value: string): string | undefined => {
    const normalized = value.trim().toLowerCase();
    const role = roles.find((candidate) => normalized === PLATFORM_MODEL_ROLES[candidate].id);
    // The declared id is the wire id Cloud matches case-sensitively, so a
    // differently-cased spelling is normalized to it rather than forwarded.
    return role ? PLATFORM_MODEL_ROLES[role].id : undefined;
  };
  if (trimmed.toLowerCase().startsWith(`${DEPLOYMENT_BUILTIN_PROVIDER}/`)) {
    // The deployment's own server strips exactly this prefix once and accepts
    // only a declared id behind it. `xpod-builtin/other/linx` is another
    // reference, so it is left alone rather than sent as something Cloud will
    // refuse.
    return declared(trimmed.slice(DEPLOYMENT_BUILTIN_PROVIDER.length + 1));
  }
  // The shared role contract owns which spellings are reserved for the bare wire
  // id: the bare id itself and its `undefineds/<id>` protocol namespace. Every
  // other namespace names somebody else's model and stays with the caller.
  const role = roles.find((candidate) => matchesPlatformModelRole(trimmed, candidate));
  return role ? PLATFORM_MODEL_ROLES[role].id : undefined;
}

/**
 * Route ordinary `/v1/chat/completions` calls for the platform routing ids to
 * the hosted authority.
 *
 * This is the smallest hook that makes the existing product caller work: a
 * Local page (Pod settings, the AI-config readiness test) posts to its own
 * origin, and the server there cannot spend a DPoP proof. Only a POST to the
 * exact canonical path with a platform model id and no explicit credential is
 * handled here; every other request - Pod traffic, provider management, personal
 * models, `/v1/models`, `/v1/responses`, `/v1/embeddings` - reaches the local
 * Gateway unchanged, so its own result and failure stay authoritative.
 *
 * A managed host whose authority is absent or contradicted throws its exact
 * local failure instead of sending the platform call to the Local Gateway: that
 * request could only end in the same refusal, and reporting its answer would
 * claim a route this session does not have.
 */
export function withHostedPlatformInference(
  fetchImpl: typeof fetch,
  binding: () => HostedPlatformBinding | undefined,
  options: { readonly localOrigin: string },
): typeof fetch {
  const routed = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const body = hostedChatBody(input, init, options.localOrigin);
    if (!body) {
      return init === undefined ? fetchImpl(input) : fetchImpl(input, init);
    }
    const current = binding();
    if (current?.status === 'ready') {
      return await current.models.chat(body, { signal: init?.signal ?? undefined });
    }
    const failure = hostedPlatformFailure(current);
    if (failure) throw failure;
    return init === undefined ? fetchImpl(input) : fetchImpl(input, init);
  }) as typeof fetch;
  // The returned function is the session's product fetch, so it is also the
  // natural key for its hosted directory: one construction registers both, and
  // a consumer that only received the fetch can never observe the two
  // behaviours out of step.
  registerHostedPlatformModels(routed, binding);
  return routed;
}

/**
 * What the host verified about this session's hosted route.
 *
 * A managed deployment with a contradicted authority is not "no platform
 * models": it is a route that must fail locally instead of quietly asking the
 * Local Gateway (which cannot spend the session) and reporting its empty answer.
 */
export type HostedPlatformBinding =
  | { readonly status: 'ready'; readonly models: HostedPlatformModels }
  | { readonly status: 'unavailable'; readonly reason: HostedPlatformUnavailableReason }
  | { readonly status: 'rejected'; readonly reason: HostedPlatformRejectionReason };

export function hostedPlatformBinding(
  resolution: HostedPlatformResolution,
  models: HostedPlatformModels | undefined,
): HostedPlatformBinding {
  if (resolution.status === 'ready' && models) {
    return { status: 'ready', models };
  }
  return resolution.status === 'rejected'
    ? { status: 'rejected', reason: resolution.reason }
    : { status: 'unavailable', reason: resolution.status === 'ready' ? 'missing_owner' : resolution.reason };
}

/**
 * The exact local failure for a binding that has a hosted route but cannot use
 * it, or `undefined` when there is nothing to restrict.
 *
 * `not_managed` is the ordinary unmanaged Local deployment: platform models are
 * simply not part of this host, and the local catalogue stays authoritative.
 */
export function hostedPlatformFailure(
  binding: HostedPlatformBinding | undefined,
): HostedPlatformRouteError | undefined {
  if (!binding || binding.status === 'ready') return undefined;
  if (binding.status === 'unavailable' && binding.reason === 'not_managed') return undefined;
  return new HostedPlatformRouteError(
    binding.status === 'rejected' ? 'untrusted_authority' : 'no_verified_authority',
    hostedPlatformFailureMessage(binding),
  );
}

function hostedPlatformFailureMessage(
  binding: Exclude<HostedPlatformBinding, { status: 'ready' }>,
): string {
  if (binding.status === 'rejected') {
    switch (binding.reason) {
      case 'untrusted_issuer':
        return '当前登录身份不属于受信任的 Cloud 身份源，已拒绝平台模型请求。';
      case 'untrusted_cloud_url':
        return '本机报告的 Cloud API 地址无效，已拒绝平台模型请求。';
      case 'tenant_mismatch':
        return '本机报告的 Cloud API 地址与登录身份不属于同一租户，已拒绝平台模型请求。';
      case 'insecure_authority':
        return 'Cloud API 地址必须使用 HTTPS，已拒绝平台模型请求。';
      case 'local_authority':
        return 'Cloud API 地址指向本机，已拒绝平台模型请求。';
    }
  }
  switch (binding.reason) {
    case 'missing_issuer':
      return '当前部署没有可验证的 Cloud 身份，无法使用平台模型。';
    case 'missing_cloud_url':
      return '当前部署没有配置 Cloud API 地址，无法使用平台模型。';
    case 'missing_owner':
      return '当前会话没有可验证的 WebID，无法使用平台模型。';
    case 'unverified_pairing':
      return '暂时无法确认本机的 Cloud 托管配置，已暂停平台模型请求。';
    case 'not_managed':
      return '当前部署未托管平台模型。';
  }
}

/**
 * Session-fetch capability registry.
 *
 * A host registers the verified binding against the exact fetch function it
 * hands to callers. Consumers that only receive that fetch (the AI Connection
 * client factory, whose published input shape must stay unchanged) can then
 * read the platform directory without threading a second capability around.
 *
 * The value registered is a reader, not a snapshot: the fetch function and the
 * session it belongs to outlive the authority preflight, and a directory read
 * must observe the binding of the session it actually runs in. A WeakMap keyed
 * by the function keeps one entry per live session and drops it with the
 * function.
 */
const hostedPlatformCapabilities = new WeakMap<object, () => HostedPlatformBinding | undefined>();

export function registerHostedPlatformModels(
  fetchImpl: typeof fetch,
  read: () => HostedPlatformBinding | undefined,
): void {
  hostedPlatformCapabilities.set(fetchImpl, read);
}

export function lookupHostedPlatformBinding(
  fetchImpl: typeof fetch,
): HostedPlatformBinding | undefined {
  return hostedPlatformCapabilities.get(fetchImpl)?.();
}

/**
 * Overlay the platform directory onto an AI Connection client.
 *
 * `listGatewayCatalogModels` is the contract's deployment/routing directory, so
 * it reads the hosted authority when one exists. `listModels`, the Pod catalog
 * and the built-in provider listing are untouched: a platform failure must not
 * masquerade as (or take down) the personal catalogue.
 *
 * The binding is resolved when the call is made, not when the client is built:
 * a client is created from a pod or session effect that can run before the
 * authority preflight settles, and a directory read must see the binding that
 * belongs to the session it is actually running in.
 */
export function withHostedPlatformCatalog<T extends {
  listGatewayCatalogModels?(): Promise<AiGatewayCatalogModel[]>;
}>(
  client: T,
  resolve: () => HostedPlatformBinding | undefined,
): T {
  const base = client.listGatewayCatalogModels;
  if (!base) return client;
  return {
    ...client,
    listGatewayCatalogModels: async () => {
      const binding = resolve();
      if (binding?.status === 'ready') return await binding.models.listCatalog();
      const failure = hostedPlatformFailure(binding);
      // No binding at all, or an unmanaged host, keeps the Gateway's own
      // answer authoritative: there is no hosted route to fail for.
      if (!failure) return await base.call(client);
      throw failure;
    },
  };
}

/**
 * Overlay the deployment's declared read-only providers onto an AI Connection
 * client.
 *
 * The applet reads this directory to render the platform's own models next to
 * the user's connections. On a Cloud-paired Local deployment the Local Gateway
 * cannot answer for the platform (`{ data: [] }`), so the declared rows are read
 * from the verified Cloud authority with this session's own signature.
 *
 * Only `listBuiltinProviders` is replaced. `listProviders`, `listModels`, the
 * Gateway routing directory, the Pod store and every management call keep their
 * local answer, so a hosted directory failure can neither hide the personal
 * catalogue nor expose a managed operation through the Cloud origin.
 *
 * The binding is resolved per call, not at construction: the client is built
 * from a Pod/session effect that may run before the pairing preflight settles,
 * and a directory read must belong to the session it actually runs in.
 */
export function withHostedPlatformBuiltinDirectory<T extends {
  readonly podBaseUrl: string;
  listBuiltinProviders?(): Promise<AiBuiltinProviderSummary[]>;
}>(
  client: T,
  resolve: () => HostedPlatformBinding | undefined,
): T {
  const base = client.listBuiltinProviders;
  // A client that does not offer the directory at all stays exactly as it is:
  // the page renders its "unsupported" state instead of an invented empty list.
  if (!base) return client;
  const decorated: Record<string, unknown> = {
    ...client,
    listBuiltinProviders: async () => {
      const binding = resolve();
      if (binding?.status === 'ready') return await binding.models.listBuiltinProviders();
      const failure = hostedPlatformFailure(binding);
      // Unmanaged and unbound hosts keep the Gateway's own answer: there is no
      // hosted route to fail for, and a standalone deployment is not an error.
      if (!failure) return await base.call(client);
      throw failure;
    },
  };
  // A spread copy turns the client's immutable Pod binding into a writable data
  // property. Re-pin it, so a decorated client can never be re-pointed at
  // another Pod by a later assignment.
  const boundPod = client.podBaseUrl;
  Object.defineProperty(decorated, 'podBaseUrl', {
    get: () => boundPod, enumerable: true, configurable: false,
  });
  return decorated as T;
}

function hostedChatBody(
  input: RequestInfo | URL,
  init: RequestInit | undefined,
  localOrigin: string,
): Record<string, unknown> | undefined {
  const method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase();
  if (method !== 'POST') return undefined;
  let url: URL;
  try {
    url = new URL(input instanceof Request ? input.url : String(input), localOrigin);
  } catch {
    return undefined;
  }
  if (url.origin !== localOrigin || url.pathname !== HOSTED_CHAT_PATH || url.search !== '') {
    return undefined;
  }
  // A caller that supplies its own authorization is deliberately not the
  // session route; rewriting it would replace the credential it chose.
  if (hasAuthorization(init, input)) return undefined;
  const raw = init?.body;
  if (typeof raw !== 'string') return undefined;
  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) return undefined;
  const record = body as Record<string, unknown>;
  if (typeof record.model !== 'string' || !isPlatformModelId(record.model)) return undefined;
  if (CREDENTIAL_BODY_KEYS.some((key) => key in record)) return undefined;
  return record;
}

function hasAuthorization(init: RequestInit | undefined, input: RequestInfo | URL): boolean {
  const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
  return headers.has('authorization') || headers.has('dpop');
}

function assertHostedResponse(response: Response, apiOrigin: string): void {
  if (response.type === 'opaqueredirect' || response.redirected === true) {
    throw new HostedPlatformRouteError('redirected', '云端平台模型地址返回了跨源跳转，已拒绝。');
  }
  if (!response.url) return;
  let origin: string;
  try {
    origin = new URL(response.url).origin;
  } catch {
    throw new HostedPlatformRouteError('invalid_response', '云端平台模型目录返回了无效响应。');
  }
  if (origin !== apiOrigin) {
    throw new HostedPlatformRouteError('redirected', '云端平台模型地址返回了跨源跳转，已拒绝。');
  }
}

function parseHostedCatalog(payload: unknown): AiGatewayCatalogModel[] | undefined {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return undefined;
  const data = (payload as { data?: unknown }).data;
  if (!Array.isArray(data)) return undefined;
  const models: AiGatewayCatalogModel[] = [];
  const seen = new Set<string>();
  const attributedIds = new Set<string>();
  for (const entry of data) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const row = entry as Record<string, unknown>;
    const id = typeof row.id === 'string' ? row.id.trim() : '';
    if (!id) continue;
    const displayName = firstString(row.displayName, row.display_name, row.name);
    const provider = firstString(row.provider, row.providerId, row.owned_by);
    const key = JSON.stringify([provider, id]);
    if (seen.has(key)) continue;
    seen.add(key);
    if (provider) attributedIds.add(id);
    const routeId = typeof row.xpod_route_id === 'string' && row.xpod_route_id ? row.xpod_route_id : undefined;
    models.push({
      id,
      ...(routeId ? { routeId } : {}),
      ...(displayName ? { displayName } : {}),
      ...(provider ? { provider } : {}),
    });
  }
  return models.filter(({ id, provider }) => provider || !attributedIds.has(id));
}

async function readJson(response: Response): Promise<unknown> {
  try {
    return await response.json();
  } catch {
    return undefined;
  }
}

function firstString(...values: unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return undefined;
}

function combineSignals(...signals: Array<AbortSignal | undefined>): AbortSignal | undefined {
  const active = signals.filter((signal): signal is AbortSignal => Boolean(signal));
  if (active.length === 0) return undefined;
  if (active.length === 1) return active[0];
  const controller = new AbortController();
  const abort = (signal: AbortSignal) => () => {
    if (!controller.signal.aborted) controller.abort(signal.reason);
  };
  for (const signal of active) {
    if (signal.aborted) {
      controller.abort(signal.reason);
      break;
    }
    signal.addEventListener('abort', abort(signal), { once: true });
  }
  return controller.signal;
}

function isAbortLike(error: unknown): boolean {
  return Boolean(error && typeof error === 'object'
    && ((error as { name?: unknown }).name === 'AbortError'
      || (error as { name?: unknown }).name === 'TimeoutError'));
}

/** A canonical issuer: an HTTP(S) URL with a trailing slash and no credentials. */
function normalizeIssuer(value: string | undefined): string | undefined {
  if (!value?.trim()) return undefined;
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    return undefined;
  }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    return undefined;
  }
  return `${url.origin}${url.pathname}${url.pathname.endsWith('/') ? '' : '/'}`;
}

/** Only a bare origin is a configured authority: no path, query or userinfo. */
function normalizeAuthorityOrigin(value: string): URL | undefined {
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return undefined;
  }
  if (!['http:', 'https:'].includes(url.protocol)
    || url.username || url.password || url.search || url.hash
    || (url.pathname !== '/' && url.pathname !== '')) {
    return undefined;
  }
  return url;
}

function originOf(value: string | undefined): string | undefined {
  if (!value) return undefined;
  try {
    return new URL(value).origin;
  } catch {
    return undefined;
  }
}

function isHttpResource(value: string | undefined): value is string {
  if (!value) return false;
  try {
    const url = new URL(value);
    return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password;
  } catch {
    return false;
  }
}

function isLoopbackHostname(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/gu, '');
  return host === 'localhost' || host === '::1' || /^127(?:\.\d{1,3}){3}$/u.test(host);
}
