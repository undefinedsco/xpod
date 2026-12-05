import { initializeBrowserSparql } from './initializeBrowserSparql';
import { InMemoryStorage, Session } from '@inrupt/solid-client-authn-browser';
import { SOLID_CLIENT_AUTHN_KEY_PREFIX, type IStorage } from '@inrupt/solid-client-authn-core';
import { createSolidAccessRouteFetch, type AccessRoute } from '@undefineds.co/solid-sdk/access-route';
import {
  createPodRuntime,
  createSolidSessionRuntime,
  type OpenPodRuntime,
  type PodRuntime,
  type SolidSessionAdapter,
  type SolidLocalRoute,
  type SolidSessionRuntime,
  type SolidSessionSnapshot,
  type StorageBinding,
  normalizeWebIdLoginTransaction,
  resolveSolidLocalRouteUrl,
  type WebIdLoginTransaction,
} from '@undefineds.co/solid-sdk';
import { drizzle, type SolidDatabase } from '@undefineds.co/drizzle-solid';
import { aiProviderResource, credentialResource } from '@undefineds.co/models';
import type { AiClientConfigurationCapability } from '@undefineds.co/extension-sdk/web';
import { createContext, useContext } from 'react';
import { ensureTrailingSlash, fetchProfileStorageUrls } from '../utils/provision-scope';
import { assertXpodLoginRoute, normalizeXpodReturnTo } from '../auth/xpod-login-route';
import { normalizeAdvertisedAccessRoutes, provisionLocalPodRoutes, type XpodProvisionRouteStatus } from './xpod-local-route';

export const XPOD_LAST_OIDC_ISSUER_STORAGE_KEY = 'xpod.solid.lastOidcIssuer';
/** Legacy host key retained only for cleanup of older installations. */
export const XPOD_SOLID_SESSION_ID_STORAGE_KEY = 'xpod.solid.sessionId';
export const XPOD_INRUPT_STORAGE_KEY_PREFIX = 'xpod.inrupt.';
type XpodInruptStorageNamespace = 'secure' | 'insecure';

export type XpodSolidRuntimeState =
  | { status: 'loading'; webId?: undefined; podUrl?: undefined; issuer?: string; error?: undefined }
  | { status: 'anonymous'; webId?: undefined; podUrl?: undefined; issuer?: string; error?: undefined }
  | { status: 'authenticated'; webId: string; podUrl?: string; issuer?: string; error?: undefined }
  | { status: 'expired'; webId?: string; podUrl?: string; issuer?: string; error?: undefined }
  | { status: 'error'; webId?: string; podUrl?: string; issuer?: string; error: Error };

export interface XpodSolidRuntimeValue {
  readonly session: SolidSessionRuntime;
  readonly pod: PodRuntime<SolidDatabase>;
  readonly fetch: typeof fetch;
  /** Route transport for explicit credentials; never adds session authorization. */
  readonly transportFetch?: typeof fetch;
  readonly state: XpodSolidRuntimeState;
  readonly webId?: string;
  readonly podUrl?: string;
  readonly issuer?: string;
  readonly currentPod?: OpenPodRuntime<SolidDatabase>;
  readonly selectedStorage?: StorageBinding;
  /**
   * Pod open/binding failure scoped to the authenticated WebID. Kept out of
   * `state` on purpose: a Pod failure must not be misread as a WebID login
   * failure, so boundaries retry Pod opening instead of a full OIDC login.
   */
  readonly podError?: { readonly webId: string; readonly error: Error };
  /** Re-runs the Pod open effect after a `podError`. */
  retryPodOpen?(): void;
  readonly aiClientConfiguration?: Pick<AiClientConfigurationCapability, 'available' | 'authority' | 'manualInstructions'>;
  /**
   * Authorization for an API request that must open this user's Pod.
   *
   * The API cannot spend the session's DPoP token, so a Pod-backed call carries a client
   * credential of this browser session instead: created on first use, kept in memory, revoked
   * when the session ends. `undefined` means no credential could be prepared, and the caller has
   * to report the missing Pod access rather than fall back to a stored key.
   */
  requestPodAuthorization?(): Promise<string | undefined>;
  /**
   * The `sk-` wrapper behind {@link requestPodAuthorization}, for the single request that hands
   * the task layer its own copy of the credential.
   */
  requestPodApiKey?(): Promise<string | undefined>;
  /**
   * See {@link XpodSolidRuntimeCore.resolveLocalUrl}. Optional so a caller that
   * only needs the session state can still build a value; an absent resolver
   * means "no rewrite", which is today's behaviour.
   */
  readonly resolveLocalUrl?: (url: string) => string;
  login(transaction: WebIdLoginTransaction): Promise<void>;
  logout(): Promise<void>;
}

export interface XpodSolidRuntimeCore {
  readonly session: SolidSessionRuntime;
  readonly pod: PodRuntime<SolidDatabase>;
  readonly storage: XpodSolidRuntimeStoragePolicy;
  /** Canonical route selection without attaching or replacing authorization. */
  readonly transportFetch?: typeof fetch;
  getIssuer(): string | undefined;
  /** Reuse the trusted authority preflight before the first Pod read. */
  getProvisionRouteStatus?(): XpodProvisionRouteStatus | undefined;
  getExpectedIssuer?(): string | undefined;
  setIssuer(issuer: string | undefined): void;
  /**
   * Ranked access routes for the current Pod, best first. The session transport
   * probes them and sends canonical requests over the best one that answers, so
   * a path that is down or unreachable from here is not a dead end.
   */
  setLocalPodRoutes(routes: readonly AccessRoute[] | undefined): void;
  /**
   * Register how the transport re-discovers routes after the one it was using
   * stops working, so a path that comes back — a tunnel the user just started, a
   * LAN address that changed — is picked up without reloading the app.
   *
   * The owner of route discovery (`XpodSolidRuntimeProvider`) registers this;
   * the runtime itself has no way to ask a node for its current access points.
   * Optional so a value that only serves tests or another host need not have one.
   */
  setLocalPodRoutesRefresh?(refresh: (() => Promise<void>) | undefined): void;
  /**
   * Rewrites a canonical Xpod URL to the equivalent URL exposed by the best route
   * `setLocalPodRoutes` stored. A URL no route covers is returned unchanged, and
   * an already-local URL stays local, so a caller that cannot tell the two apart
   * may resolve unconditionally.
   *
   * Use this where a request does not travel through the session's fetch
   * transport: the transport routes itself, a raw `WebSocket` cannot.
   */
  resolveLocalUrl(url: string): string;
}

export interface XpodSolidRuntimeStoragePolicy {
  /** SDK redirect records, including PKCE; authenticated tokens remain in SDK memory. */
  oidcSession?: Storage;
  /** Public same-origin OIDC issuer hint used to reject foreign restored sessions. */
  issuer?: Storage;
  /** Public selected WebID + Pod storage binding. */
  selectedStorage?: Storage;
}

export interface CreateXpodSolidRuntimeOptions {
  /** The session signs canonical URLs, then sends them through this transport. */
  sessionFactory?: (options: { fetch: typeof globalThis.fetch }) => SolidSessionAdapter;
  storage?: Partial<XpodSolidRuntimeStoragePolicy>;
}

export const XpodSolidRuntimeContext = createContext<XpodSolidRuntimeValue | null>(null);

export function snapshotToState(
  snapshot: SolidSessionSnapshot,
  currentPod?: OpenPodRuntime<SolidDatabase>,
  issuer?: string,
): XpodSolidRuntimeState {
  if (snapshot.status === 'initializing') {
    return { status: 'loading', issuer };
  }
  if (snapshot.status === 'anonymous') {
    return { status: 'anonymous', issuer };
  }
  if (snapshot.status === 'expired') {
    return { status: 'expired', webId: snapshot.webId, issuer };
  }
  if (snapshot.status === 'error') {
    return {
      status: 'error',
      webId: snapshot.webId,
      error: snapshot.error,
      podUrl: currentPod?.podUrl,
      issuer,
    };
  }
  return {
    status: 'authenticated',
    webId: snapshot.webId!,
    podUrl: currentPod?.podUrl,
    issuer,
  };
}

export async function discoverPodUrlFromWebId({
  webId,
  fetch,
}: {
  webId: string;
  fetch: typeof globalThis.fetch;
}): Promise<string> {
  const storageUrls = await fetchProfileStorageUrls(fetch, webId);
  if (storageUrls.length !== 1) {
    throw new Error(storageUrls.length === 0
      ? 'WebID profile does not declare a Solid storage URL'
      : 'WebID profile declares multiple Solid storage URLs; choose an explicit storage');
  }
  return ensureTrailingSlash(new URL(storageUrls.at(0)!).toString());
}

export function createXpodSolidRuntimeValue(
  options: CreateXpodSolidRuntimeOptions = {},
): XpodSolidRuntimeCore {
  initializeBrowserSparql();
  const storage = createXpodSolidRuntimeStoragePolicy(options.storage);
  let localRoutes: readonly AccessRoute[] = [];
  let provisionRouteStatus: XpodProvisionRouteStatus | undefined;
  // Route discovery belongs to whoever knows how to ask this node for its access
  // points; the transport only calls it when the path it was using stops working.
  let refreshLocalPodRoutes: (() => Promise<void>) | undefined;
  const transport = createSolidAccessRouteFetch({
    fetch: globalThis.fetch,
    routes: () => localRoutes,
    refreshRoutes: async () => {
      await refreshLocalPodRoutes?.();
    },
    // This page runs on the runtime's own host whenever it can use a loopback
    // route; the routes themselves say so, and a remote page has none.
    allowLocalOnlyRoutes: true,
    managedClient: true,
  });
  // Route below Inrupt's signer, never around Session.fetch: changing the URL
  // before signing binds the proof to the dev proxy rather than the Pod.
  const sessionAdapter = options.sessionFactory?.({ fetch: transport })
    ?? createInruptSession(storage.oidcSession, transport);
  let lastIssuer = readStoredOidcIssuer(storage.issuer);
  let expectedIssuer: string | undefined;
  let identityEpoch = 0;
  const sessionRuntime = createSolidSessionRuntime({ session: {
    get info() { return sessionAdapter.info; },
    events: sessionAdapter.events,
    fetch: (input, init) => init === undefined ? sessionAdapter.fetch(input) : sessionAdapter.fetch(input, init),
    login: (input) => {
      identityEpoch += 1;
      return sessionAdapter.login(input);
    },
    logout: (input) => {
      identityEpoch += 1;
      return sessionAdapter.logout(input);
    },
    handleIncomingRedirect: async (input) => {
      const epoch = ++identityEpoch;
      const origin = typeof window === 'undefined' ? 'http://localhost' : window.location.origin;
      const context = await resolveXpodLoginContext(origin, globalThis.fetch);
      if (epoch !== identityEpoch) throw new Error('Solid session changed during authority discovery');
      expectedIssuer = context.oidcIssuer;
      if (!expectedIssuer) throw new Error('暂时无法确认本机登录信息，请稍后重试。');
      // The SDK may read the WebID before the Provider opens its Pod. Install
      // the node's trusted routes from this same authority preflight first.
      provisionRouteStatus = context.provisionRouteStatus;
      localRoutes = provisionRouteStatus
        ? provisionLocalPodRoutes(provisionRouteStatus.storageRoot, provisionRouteStatus)
        : [];
      if (typeof input !== 'string' && input?.restorePreviousSession) {
        const url = new URL(input.url ?? window.location.href);
        // A callback must still run the SDK's state/PKCE/token validation.
        // Only silent restoration may be suppressed by stale authority metadata.
        if (!url.searchParams.has('code') || !url.searchParams.has('state')) {
          return sessionAdapter.handleIncomingRedirect({
            ...input,
            restorePreviousSession: readActiveRestoreIssuer(storage.oidcSession) === expectedIssuer,
          });
        }
      }
      return sessionAdapter.handleIncomingRedirect(input);
    },
  } });
  const session: SolidSessionRuntime = {
    ...sessionRuntime,
    dispose: () => {
      identityEpoch += 1;
      sessionRuntime.dispose();
    },
  };
  const pod = createPodRuntime<SolidDatabase>({
    adapter: {
      // Pod discovery belongs to the Solid/WebID SDK boundary. The CSS Account
      // session is deliberately not consulted here.
      discoverPod: discoverPodUrlFromWebId,
      openDatabase: ({ podUrl, fetch }) => drizzle({
        get info() {
          return sessionAdapter.info
        },
        fetch,
      }, {
        podUrl,
        schema: {
          aiProvider: aiProviderResource,
          credential: credentialResource,
        },
        autoConnect: false,
        resourcePreparation: 'off',
      }) as unknown as SolidDatabase,
      hydrateCollections: () => undefined,
    },
  });

  return {
    session,
    pod,
    storage,
    transportFetch: transport,
    getIssuer: () => readIssuerFromSessionInfo(sessionAdapter.info) ?? lastIssuer ?? readStoredOidcIssuer(storage.issuer),
    getProvisionRouteStatus: () => provisionRouteStatus,
    getExpectedIssuer: () => expectedIssuer,
    setIssuer: (issuer) => {
      const normalized = normalizeXpodOidcIssuer(issuer);
      lastIssuer = normalized;
      if (normalized) {
        writeStoredOidcIssuer(normalized, storage.issuer);
      }
    },
    setLocalPodRoutes: (routes) => {
      // The routes were built for this Pod by a caller that knows it is hosted by
      // the current Xpod; service API prefixes and other Pods stay untouched.
      localRoutes = routes ? [...routes] : [];
      if (routes === undefined) provisionRouteStatus = undefined;
    },
    setLocalPodRoutesRefresh: (refresh) => {
      refreshLocalPodRoutes = refresh;
    },
    resolveLocalUrl: (url) => resolveSolidLocalRouteUrl(url, localRoutes.map(toLocalRoute))?.href ?? url,
  };
}

/** The route set is ranked; the URL rewriter only needs each route's two bases. */
function toLocalRoute(route: AccessRoute): SolidLocalRoute {
  return { canonicalBaseUrl: route.canonicalUrl, localBaseUrl: route.targetUrl };
}

function createInruptSession(
  oidcSessionStorage = getOptionalPersistentStorage(),
  transport = globalThis.fetch,
): SolidSessionAdapter {
  // Inrupt 3.1.1 clears standard browser OIDC keys globally on login. Keep
  // redirect records outside that sweep so another page's login survives.
  // The SDK still owns session IDs, state, PKCE and callback validation.
  return new Session({
    fetch: transport,
    ...(oidcSessionStorage ? {
      // Both stores must be supplied: this SDK ignores a single-store override.
      secureStorage: new InMemoryStorage(),
      insecureStorage: toInruptStorage(oidcSessionStorage, 'insecure'),
    } : {}),
  });
}

export function toInruptStorage(
  storage: Storage,
  namespace?: XpodInruptStorageNamespace,
): IStorage {
  const storageKey = (key: string): string => namespace ? inruptStorageKey(namespace, key) : key;
  return {
    get: async (key) => storage.getItem(storageKey(key)) ?? undefined,
    set: async (key, value) => { storage.setItem(storageKey(key), value); },
    delete: async (key) => { storage.removeItem(storageKey(key)); },
  };
}

function inruptStorageKey(namespace: XpodInruptStorageNamespace, key: string): string {
  return `${XPOD_INRUPT_STORAGE_KEY_PREFIX}${namespace}:${key}`;
}

/** Inspect only the issuer of the SDK's selected restore record, never a matching bystander. */
function readActiveRestoreIssuer(storage?: Storage): string | undefined {
  try {
    // Inrupt owns this global pointer even when its record storage is namespaced.
    const id = getOptionalPersistentStorage()?.getItem(`${SOLID_CLIENT_AUTHN_KEY_PREFIX}currentSession`);
    if (!id) return undefined;
    const record = storage?.getItem(inruptStorageKey('insecure', `solidClientAuthenticationUser:${id}`));
    if (!record) return undefined;
    return normalizeXpodOidcIssuer((JSON.parse(record) as { issuer?: unknown }).issuer);
  } catch {
    return undefined;
  }
}

let defaultRuntime: XpodSolidRuntimeCore | undefined;

export function getXpodSolidRuntimeValue(): XpodSolidRuntimeCore {
  defaultRuntime ??= createXpodSolidRuntimeValue();
  return defaultRuntime;
}

export async function resolveXpodLoginIssuer(
  fallbackIssuer: string,
  fetchImpl: typeof fetch,
): Promise<string | undefined> {
  return (await resolveXpodLoginContext(fallbackIssuer, fetchImpl)).oidcIssuer;
}

export interface XpodLoginContext {
  oidcIssuer?: string;
  provisionCode?: string;
  provisionRouteStatus?: XpodProvisionRouteStatus;
}

export function withXpodProvisionScope(authorizationUrl: string, provisionCode: string): string {
  const redirectUrl = new URL(authorizationUrl);
  if (provisionCode?.trim()) {
    redirectUrl.searchParams.set('provisionCode', provisionCode.trim());
  }
  return redirectUrl.toString();
}

export async function resolveXpodLoginContext(
  fallbackIssuer: string,
  fetchImpl: typeof fetch,
): Promise<XpodLoginContext> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout>;
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new Error('暂时无法确认本机登录信息，请稍后重试。'));
    }, 5_000);
  });
  try {
    const response = await Promise.race([fetchImpl('/provision/status', {
      headers: { Accept: 'application/json' },
      credentials: 'include',
      signal: controller.signal,
    }).catch(() => undefined), deadline]);
    // Only an explicit absence of managed provisioning permits an unscoped
    // login. Transient failures must not turn a Local login into a Cloud one.
    if (response?.status === 404) return { oidcIssuer: normalizeXpodOidcIssuer(fallbackIssuer) };
    const status = response?.ok
      ? await Promise.race([response.json().catch(() => undefined), deadline]) as {
        managed?: unknown; oidcIssuer?: unknown; cloudUrl?: unknown; provisionCode?: unknown; publicUrl?: unknown; routes?: unknown;
      } | undefined
      : undefined;
    const provisionedIssuer = normalizeXpodOidcIssuer(status?.oidcIssuer);
    const storageRoot = normalizeXpodOidcIssuer(status?.publicUrl);
    // `cloudUrl` is what the node itself reports as its paired Cloud API origin.
    // It is not trusted here: the hosted adapter re-derives the tenant from the
    // verified issuer before any request is made.
    const cloudUrl = normalizeXpodOidcIssuer(status?.cloudUrl);
    // `managed` is carried as the node stated it, including "absent": the
    // hosted adapter must not read a missing field as "unmanaged" and fall back
    // to a Gateway that cannot sign for the platform.
    const routeContext = storageRoot || cloudUrl ? { provisionRouteStatus: {
      ...(typeof status?.managed === 'boolean' ? { managed: status.managed } : {}),
      ...(storageRoot ? { storageRoot } : {}),
      oidcIssuer: provisionedIssuer,
      ...(cloudUrl ? { cloudUrl } : {}),
      routes: normalizeAdvertisedAccessRoutes(status?.routes),
    } } : {};
    if (status?.managed === false) {
      return { oidcIssuer: provisionedIssuer ?? normalizeXpodOidcIssuer(fallbackIssuer), ...routeContext };
    }
    const provisionCode = typeof status?.provisionCode === 'string' && status.provisionCode.trim()
      ? status.provisionCode.trim()
      : undefined;
    if (!provisionedIssuer || (status?.managed === true && !provisionCode)) {
      throw new Error('暂时无法确认本机登录信息，请稍后重试。');
    }
    return { oidcIssuer: provisionedIssuer, provisionCode, ...routeContext };
  } finally {
    clearTimeout(timer!);
  }
}

export function safeAuthError(error: Error): Error {
  if (error.name === 'SolidSessionPendingError') {
    const safe = new Error('上次登录尚未结束，请刷新页面后重新登录。');
    safe.name = error.name;
    return safe;
  }
  if (error.message === 'Solid session expired') {
    return error;
  }
  return new Error('Solid login failed. Please reconnect your Pod.');
}

export function normalizeXpodLoginTransaction(
  input: WebIdLoginTransaction,
  origin = typeof window === 'undefined' ? 'http://localhost' : window.location.origin,
): WebIdLoginTransaction {
  if (!input || typeof input !== 'object') {
    throw new TypeError('Xpod login requires a validated WebID transaction');
  }
  const normalized = normalizeWebIdLoginTransaction(input);
  const route = assertXpodLoginRoute(normalized.route, origin);
  const returnTo = normalizeXpodReturnTo(normalized.returnTo);
  return {
    ...normalized,
    route,
    authorizationSurface: 'redirect',
    discovery: 'strict',
    ...(returnTo === undefined ? {} : { returnTo }),
  };
}

export function useXpodSolidRuntimeContext(): XpodSolidRuntimeValue {
  const value = useContext(XpodSolidRuntimeContext);
  if (!value) {
    throw new Error('useXpodSolidRuntime must be used within XpodSolidRuntimeProvider');
  }
  return value;
}

function readIssuerFromSessionInfo(info: SolidSessionAdapter['info']): string | undefined {
  const issuer = (info as { issuer?: unknown; oidcIssuer?: unknown }).issuer
    ?? (info as { issuer?: unknown; oidcIssuer?: unknown }).oidcIssuer;
  return normalizeXpodOidcIssuer(issuer);
}

export function normalizeXpodOidcIssuer(value: unknown): string | undefined {
  if (typeof value !== 'string' || !value.trim()) {
    return undefined;
  }
  try {
    const url = new URL(value.trim());
    if (url.protocol !== 'https:' && url.protocol !== 'http:') {
      return undefined;
    }
    if (url.username || url.password || url.search || url.hash) {
      return undefined;
    }
    return url.toString();
  } catch {
    return undefined;
  }
}

export function isCurrentXpodSessionSnapshot(
  snapshot: SolidSessionSnapshot,
  issuer: string | undefined,
  expectedIssuer: string | undefined,
): boolean {
  if (snapshot.status !== 'authenticated') return true;
  // The OIDC issuer authenticates the WebID. Solid deliberately allows the
  // WebID and its storage to live on origins that differ from the IdP, so the
  // WebID host is not an authentication boundary. Compare the SDK-reported
  // issuer with the issuer selected before redirect instead.
  const normalizedIssuer = normalizeXpodOidcIssuer(issuer);
  const normalizedExpectedIssuer = normalizeXpodOidcIssuer(expectedIssuer);
  if (!normalizedIssuer || !normalizedExpectedIssuer || normalizedIssuer !== normalizedExpectedIssuer) {
    return false;
  }
  return isHttpResourceUrl(snapshot.webId);
}

function isHttpResourceUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return (url.protocol === 'https:' || url.protocol === 'http:')
      && !url.username
      && !url.password;
  } catch {
    return false;
  }
}

function readStoredOidcIssuer(storage = getOptionalPersistentStorage()): string | undefined {
  try {
    return normalizeXpodOidcIssuer(storage?.getItem(XPOD_LAST_OIDC_ISSUER_STORAGE_KEY));
  } catch {
    return undefined;
  }
}

/** Clear the host-only issuer hint after a verified WebID logout. */
export function clearStoredXpodOidcIssuer(storage?: Storage): void {
  try {
    storage?.removeItem(XPOD_LAST_OIDC_ISSUER_STORAGE_KEY);
    getOptionalPersistentStorage()?.removeItem(XPOD_LAST_OIDC_ISSUER_STORAGE_KEY);
    getOptionalSessionStorage()?.removeItem(XPOD_LAST_OIDC_ISSUER_STORAGE_KEY);
  } catch {
    // Browser storage can be unavailable in private or embedded contexts.
  }
}

function writeStoredOidcIssuer(issuer: string, storage = getOptionalPersistentStorage()): void {
  try {
    storage?.setItem(XPOD_LAST_OIDC_ISSUER_STORAGE_KEY, issuer);
  } catch {
    // Browser storage can be unavailable in private or embedded contexts.
  }
}

function createXpodSolidRuntimeStoragePolicy(
  storage: Partial<XpodSolidRuntimeStoragePolicy> = {},
): XpodSolidRuntimeStoragePolicy {
  const persistent = getOptionalPersistentStorage();
  return {
    oidcSession: storage.oidcSession ?? persistent,
    issuer: storage.issuer ?? persistent,
    selectedStorage: storage.selectedStorage ?? persistent,
  };
}

function getOptionalPersistentStorage(): Storage | undefined {
  try {
    if (typeof window !== 'undefined' && window.localStorage) return window.localStorage;
  } catch {
    // Browser storage can be unavailable in private or embedded contexts.
  }
  return undefined;
}

function getOptionalSessionStorage(): Storage | undefined {
  try {
    if (typeof window !== 'undefined' && window.sessionStorage) return window.sessionStorage;
  } catch {
    // Browser storage can be unavailable in private or embedded contexts.
  }
  return undefined;
}
