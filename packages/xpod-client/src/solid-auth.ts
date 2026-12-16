import { loadSolidAuthnSdk } from './sdk.js';
import { CliCommandError } from './errors.js';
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

async function fetchTokenResponse(url: string, init?: RequestInit): Promise<Response> {
  let response: Response;
  try {
    response = await fetch(url, init);
  } catch {
    // A failed connection says nothing about the stored credentials. Keep the
    // CLI's transport code so background callers can retry without re-login.
    throw new CliCommandError('transport', 'Unable to reach the authentication service. Retry when connectivity is restored.');
  }
  if (response.status === 408 || response.status === 429 || response.status >= 500) {
    throw new CliCommandError('transport', `Authentication service temporarily unavailable (HTTP ${response.status}). Retry later.`);
  }
  return response;
}

async function readTokenResponse(response: Response): Promise<unknown> {
  let text: string;
  try {
    text = await response.text();
  } catch {
    throw new CliCommandError('transport', 'Authentication response was interrupted. Retry when connectivity is restored.');
  }
  return JSON.parse(text);
}

/**
 * Returns null for rejected credentials or invalid protocol responses.
 * @throws CliCommandError with code `transport` when the service is unreachable
 * or temporarily unavailable; callers must not treat this as a revoked login.
 * @deprecated Use authenticate() instead.
 */
export async function getAccessToken(
  clientId: string,
  clientSecret: string,
  baseUrl: string,
): Promise<SolidTokenResult | null> {
  try {
    const base = baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`;
    const res = await fetchTokenResponse(`${base}.well-known/openid-configuration`);
    if (!res.ok) return null;
    const config = (await readTokenResponse(res)) as { token_endpoint?: string };
    if (!config.token_endpoint) return null;

    const tokenRes = await fetchTokenResponse(config.token_endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'client_credentials',
        client_id: clientId,
        client_secret: clientSecret,
      }).toString(),
    });

    if (!tokenRes.ok) return null;
    const data = (await readTokenResponse(tokenRes)) as { access_token?: string; expires_in?: unknown };
    if (!data.access_token) return null;

    const expiresIn = typeof data.expires_in === 'number' && Number.isFinite(data.expires_in) && data.expires_in > 0
      ? data.expires_in : 0;

    return {
      accessToken: data.access_token,
      tokenType: 'Bearer',
      // An unadvertised lifetime permits this request, but never token reuse.
      expiresAt: new Date(Date.now() + expiresIn * 1000),
    };
  } catch (error) {
    if (error instanceof CliCommandError) throw error;
    return null;
  }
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
