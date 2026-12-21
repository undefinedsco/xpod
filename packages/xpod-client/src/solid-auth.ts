import { loadSolidAuthnSdk } from './sdk.js';
/**
 * Solid OIDC authentication helpers for CLI.
 *
 * Two auth channels:
 * 1. Session (via @inrupt/solid-client-authn-node) — for Pod operations (drizzle-solid)
 * 2. CSS client credentials wrapper (sk-xxx format) — for xpod API calls (LLM proxy, etc.)
 *
 * The wrapper is derived from client_id:client_secret and used by xpod's
 * ClientCredentialsAuthenticator to authenticate API requests.
 */

import type { Session } from '@inrupt/solid-client-authn-node';

export type { Session } from '@inrupt/solid-client-authn-node';

export interface PodAuth {
  session: Session;   // For Pod operations (drizzle-solid)
  apiKey: string;     // For xpod API calls (sk-base64(client_id:client_secret) format)
}

/**
 * Authenticate with the Pod server.
 *
 * Returns both a Session (for Pod CRUD) and a client credentials wrapper (for xpod API).
 */
export async function authenticate(
  clientId: string,
  clientSecret: string,
  oidcIssuer: string,
): Promise<PodAuth> {
  // 1. Create Session for Pod operations
  const { Session } = await loadSolidAuthnSdk();
  const session = new Session();
  await session.login({
    clientId,
    clientSecret,
    oidcIssuer,
    tokenType: 'Bearer',
  });

  if (!session.info.isLoggedIn) {
    throw new Error('Failed to authenticate with Pod');
  }

  // 2. Generate OpenAI-compatible credentials wrapper for xpod API calls.
  // Format: sk-base64(client_id:client_secret)
  const credentials = `${clientId}:${clientSecret}`;
  const base64 = Buffer.from(credentials, 'utf-8').toString('base64');
  const apiKey = `sk-${base64}`;

  return { session, apiKey };
}

// ============================================================================
// Legacy API — used by subcommands (backup, config) not yet migrated
// ============================================================================

export interface SolidTokenResult {
  accessToken: string;
  tokenType: string;
  expiresAt: Date;
}

export type ClientTokenOutcome =
  | { status: 'ok'; token: SolidTokenResult }
  /** The server answered and refused: the credentials are wrong or revoked. */
  | { status: 'rejected' }
  /** No usable answer (network error or 5xx): says nothing about the credentials. */
  | { status: 'unreachable'; cause?: unknown };

/** Client-credentials exchange that keeps "refused" apart from "could not ask". */
export async function requestClientCredentialsToken(
  clientId: string,
  clientSecret: string,
  baseUrl: string,
): Promise<ClientTokenOutcome> {
  try {
    const base = baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`;
    const res = await fetch(`${base}.well-known/openid-configuration`);
    if (res.status >= 500) return { status: 'unreachable' };
    if (!res.ok) return { status: 'rejected' };
    const config = (await res.json()) as { token_endpoint?: string };
    if (!config.token_endpoint) return { status: 'rejected' };

    const tokenRes = await fetch(config.token_endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'client_credentials',
        client_id: clientId,
        client_secret: clientSecret,
      }).toString(),
    });

    if (tokenRes.status >= 500) return { status: 'unreachable' };
    if (!tokenRes.ok) return { status: 'rejected' };
    const data = (await tokenRes.json()) as { access_token?: string; expires_in?: unknown };
    if (!data.access_token) return { status: 'rejected' };

    const expiresIn = typeof data.expires_in === 'number' && Number.isFinite(data.expires_in) && data.expires_in > 0
      ? data.expires_in : 0;

    return {
      status: 'ok',
      token: {
        accessToken: data.access_token,
        tokenType: 'Bearer',
        // An unadvertised lifetime permits this request, but never token reuse.
        expiresAt: new Date(Date.now() + expiresIn * 1000),
      },
    };
  } catch (cause) {
    return { status: 'unreachable', cause };
  }
}

/** @deprecated Use authenticate() instead. */
export async function getAccessToken(
  clientId: string,
  clientSecret: string,
  baseUrl: string,
): Promise<SolidTokenResult | null> {
  const outcome = await requestClientCredentialsToken(clientId, clientSecret, baseUrl);
  return outcome.status === 'ok' ? outcome.token : null;
}

/** @deprecated Use session.fetch() from authenticate() instead. */
export async function authenticatedFetch(
  url: string,
  token: string,
  init?: RequestInit,
): Promise<Response> {
  const headers = new Headers(init?.headers);
  headers.set('Authorization', `Bearer ${token}`);
  return fetch(url, { ...init, headers });
}
