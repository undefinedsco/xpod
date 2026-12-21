import { requestClientCredentialsToken, authenticatedFetch, type SolidTokenResult } from './solid-auth.js';
import { explainConnectionFailure, isNetworkFailure } from './storage-reachability.js';
import {
  getClientCredentials,
  getOAuthCredentials,
  loadCredentials,
  type StoredCredentials,
} from './credentials-store.js';
import { getOidcAccessToken, TOKEN_EXPIRY_SKEW_MS } from './oidc-auth.js';
import { CliCommandError } from './errors.js';

interface ClientTokenState {
  key: string;
  token?: SolidTokenResult;
  pending?: Promise<SolidTokenResult | null>;
}

// A long-lived mount reuses only its current credential generation, in memory.
let clientTokenState: ClientTokenState | undefined;

function clientTokenKey(credentials: StoredCredentials, baseUrl: string): string | undefined {
  const client = getClientCredentials(credentials);
  return client ? JSON.stringify([
    baseUrl, normalizeBaseUrl(credentials.url), credentials.webId, credentials.authType,
    client.clientId, client.clientSecret,
  ]) : undefined;
}

function isReusableClientToken(token: SolidTokenResult | undefined): token is SolidTokenResult {
  const expiresAt = token?.expiresAt.getTime();
  return expiresAt !== undefined && Number.isFinite(expiresAt) && expiresAt > Date.now() + TOKEN_EXPIRY_SKEW_MS;
}

async function getClientToken(
  credentials: StoredCredentials,
  baseUrl: string,
  forceRefresh = false,
): Promise<SolidTokenResult | null> {
  const client = getClientCredentials(credentials)!;
  const key = clientTokenKey(credentials, baseUrl)!;
  if (clientTokenState?.key !== key || (forceRefresh && clientTokenState.token)) {
    clientTokenState = { key };
  }
  const state = clientTokenState!;
  if (!forceRefresh && isReusableClientToken(state.token)) { return state.token; }
  if (state.pending) { return state.pending; }

  // Late 401s for an earlier token must not discard an exchange already in flight.
  state.token = undefined;
  state.pending = (async () => {
    const outcome = await requestClientCredentialsToken(client.clientId, client.clientSecret, baseUrl);
    if (outcome.status === 'unreachable') {
      if (clientTokenState === state) { clientTokenState = undefined; }
      throw await explainConnectionFailure(baseUrl, { cause: outcome.cause });
    }
    const token = outcome.status === 'ok' ? outcome.token : null;
    const current = loadCredentials();
    if (clientTokenState !== state || !current || clientTokenKey(current, baseUrl) !== key) {
      if (clientTokenState === state) { clientTokenState = undefined; }
      throw new CliCommandError('auth_changed', 'Credentials changed while authenticating. Retry with the current login.', 2);
    }
    if (isReusableClientToken(token ?? undefined)) { state.token = token!; }
    return token;
  })();
  try { return await state.pending; }
  finally { state.pending = undefined; }
}

export interface CliAuthContext {
  baseUrl: string;
  webId: string;
  podRoot: string;
  baseIri: string;
  accessToken: string;
  credentials: StoredCredentials;
}

export interface AuthStatus {
  authenticated: boolean;
  authType?: string;
  baseUrl?: string;
  webId?: string;
  podRoot?: string;
}

export function normalizeBaseUrl(url: string): string {
  return url.endsWith('/') ? url : `${url}/`;
}

export function resolvePodRootFromWebId(webId: string): string {
  const webIdUrl = new URL(webId);
  const path = webIdUrl.pathname;
  const profileSuffix = '/profile/card';
  if (path.endsWith(profileSuffix)) {
    const podPath = path.slice(0, -profileSuffix.length);
    return `${webIdUrl.origin}${podPath.endsWith('/') ? podPath : `${podPath}/`}`;
  }

  const pathParts = path.split('/').filter(Boolean);
  if (pathParts.length > 0) {
    return `${webIdUrl.origin}/${pathParts[0]}/`;
  }
  return `${webIdUrl.origin}/`;
}

export function parsePimStorageFromProfile(turtle: string, webId: string): string | undefined {
  const baseUrl = webId.split('#')[0] || webId;
  const patterns = [
    /<http:\/\/www\.w3\.org\/ns\/pim\/space#storage>\s*<([^>]+)>/iu,
    /\b(?:pim|space):storage\s*<([^>]+)>/iu,
  ];
  for (const pattern of patterns) {
    const match = turtle.match(pattern);
    if (!match?.[1]) continue;
    try {
      const resolved = new URL(match[1].trim(), baseUrl);
      if (resolved.protocol === 'http:' || resolved.protocol === 'https:') {
        return normalizeBaseUrl(resolved.toString());
      }
    } catch {
      continue;
    }
  }
  return undefined;
}

/**
 * Discovers the user's canonical Pod storage root by fetching their WebID profile
 * and reading `pim:storage` (falling back to URL derivation from the WebID).
 */
export async function discoverPodRootFromWebId(
  webId: string,
  options: { accessToken?: string; fetchImpl?: typeof fetch } = {},
): Promise<string> {
  const fetchFn = options.fetchImpl ?? fetch;
  try {
    const headers: Record<string, string> = { Accept: 'text/turtle, application/n-triples;q=0.8' };
    if (options.accessToken) {
      headers.Authorization = `Bearer ${options.accessToken}`;
    }
    const response = await fetchFn(webId.split('#')[0] || webId, {
      headers,
      signal: AbortSignal.timeout(5_000),
    });
    if (response.ok) {
      const text = await response.text();
      const storage = parsePimStorageFromProfile(text, webId);
      if (storage) {
        return storage;
      }
    }
  } catch {
    // Best-effort discovery; fall back to WebID origin heuristic.
  }
  return resolvePodRootFromWebId(webId);
}

export function getStoredAuthStatus(urlOverride?: string): AuthStatus {
  const credentials = loadCredentials();
  if (!credentials) {
    clientTokenState = undefined;
    return { authenticated: false };
  }

  const baseUrl = normalizeBaseUrl(urlOverride ?? credentials.url);
  const podRoot = credentials.podUrl
    ? normalizeBaseUrl(credentials.podUrl)
    : resolvePodRootFromWebId(credentials.webId);
  return {
    authenticated: true,
    authType: credentials.authType,
    baseUrl,
    webId: credentials.webId,
    podRoot,
  };
}

export async function requireAuthContext(options: {
  url?: string;
  json?: boolean;
  /**
   * Force a token refresh instead of reusing a still-valid cached token.
   * Used by the loopback bridge after an upstream 401; never on 403 (a 403 is
   * an authorization decision, not an expired session).
   */
  forceRefresh?: boolean;
} = {}): Promise<CliAuthContext> {
  const credentials = loadCredentials();
  if (!credentials) {
    clientTokenState = undefined;
    throw new CliCommandError(
      'auth_required',
      'Not signed in. Run `xpod login` first.',
      2,
    );
  }

  const baseUrl = normalizeBaseUrl(options.url ?? credentials.url);
  const clientCredentials = getClientCredentials(credentials);
  const oauthCredentials = getOAuthCredentials(credentials);
  let accessToken: string | null | undefined;
  if (clientCredentials) {
    accessToken = (await getClientToken(credentials, baseUrl, options.forceRefresh))?.accessToken;
  } else {
    clientTokenState = undefined;
    try {
      accessToken = oauthCredentials
        ? await getOidcAccessToken(credentials, { forceRefresh: options.forceRefresh }) : null;
    } catch (error) {
      // A refresh that could not reach the server says nothing about the session.
      if (isNetworkFailure(error)) {
        throw await explainConnectionFailure(baseUrl, { cause: error });
      }
      throw error;
    }
  }

  if (!accessToken) {
    throw new CliCommandError(
      'auth_failed',
      'Session expired or invalid. Run `xpod login` to sign in again.',
      2,
    );
  }

  const podRoot = credentials.podUrl
    ? normalizeBaseUrl(credentials.podUrl)
    : resolvePodRootFromWebId(credentials.webId);
  return {
    baseUrl,
    webId: credentials.webId,
    podRoot,
    baseIri: podRoot,
    accessToken,
    credentials,
  };
}

export async function authFetch(
  context: CliAuthContext,
  url: string,
  init?: RequestInit,
): Promise<Response> {
  let response: Response;
  try {
    response = await authenticatedFetch(url, context.accessToken, init);
  } catch (error) {
    if (isNetworkFailure(error)) {
      throw await explainConnectionFailure(url, { cause: error });
    }
    throw error;
  }
  if (response.status === 503) {
    // A 503 may come from a proxy standing in for a device that is gone; only a
    // name that does not resolve proves it. Otherwise the answer is passed through.
    const failure = await explainConnectionFailure(url);
    if (failure.code === 'storage_device_unreachable') {
      throw failure;
    }
  }
  if (response.status === 401 && clientTokenState?.token?.accessToken === context.accessToken &&
      clientTokenState.key === clientTokenKey(context.credentials, context.baseUrl)) {
    clientTokenState = undefined;
  }
  return response;
}
