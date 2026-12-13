import { createLocalJWKSet, jwtVerify, type JSONWebKeySet } from 'jose';
import type { ProviderHttpTransport } from '../../service/provider-http-transport';

export const CHATGPT_PLAN_ISSUER = 'https://auth.openai.com';
export const CHATGPT_PLAN_RESOURCE = 'https://api.openai.com/v1';
export const CHATGPT_PLAN_SCOPE = 'chatgpt.tokens.use.direct';
export const CHATGPT_PLAN_TOKEN_ENDPOINT = `${CHATGPT_PLAN_ISSUER}/api/accounts/oauth/token`;
export const CHATGPT_PLAN_DYNAMIC_CLIENT = 'dynamic_agent_client';
export const CHATGPT_PLAN_PROVIDER = 'openai';
export const CHATGPT_PLAN_OFFERING = 'official-subscription';
export const CHATGPT_PLAN_INTEGRATION = 'openai-chatgpt-plan';

export function isIssuedChatGptClient(value: string): boolean {
  return value !== CHATGPT_PLAN_DYNAMIC_CLIENT && /^[A-Za-z0-9._~-]{1,256}$/u.test(value);
}

export function chatGptPlanTokens(body: Record<string, unknown>, now: Date) {
  const {
    access_token: accessToken, refresh_token: refreshToken, id_token: idToken,
    expires_in: lifetime, scope, earliest_refresh_at: earliest,
  } = body;
  const grantedScopes = isNonEmptyString(scope) ? scope.split(/\s+/u).filter(Boolean) : [];
  if (!isNonEmptyString(accessToken) || !isNonEmptyString(refreshToken)
    || (idToken !== undefined && !isNonEmptyString(idToken))
    || typeof lifetime !== 'number' || !Number.isFinite(lifetime) || lifetime <= 0 || grantedScopes.length === 0) {
    throw new Error('ChatGPT plan token response is incomplete');
  }
  const expiresAt = new Date(now.getTime() + lifetime * 1000);
  if (!Number.isFinite(expiresAt.getTime())) throw new Error('ChatGPT plan token expiry is invalid');
  const earliestRefreshAt = earliest === undefined ? undefined : parseRefreshTime(earliest);
  return { accessToken, refreshToken, idToken, expiresAt: expiresAt.toISOString(), grantedScopes, earliestRefreshAt };
}

function parseRefreshTime(value: unknown): string {
  const time = typeof value === 'number' ? value * 1000
    : typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T/u.test(value) ? Date.parse(value) : NaN;
  const date = new Date(time);
  if (!Number.isFinite(date.getTime())) throw new Error('ChatGPT plan earliest refresh time is invalid');
  return date.toISOString();
}

export function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

export async function verifyChatGptPlanSubject(
  transport: ProviderHttpTransport, idToken: string, clientId: string, nonce?: string,
): Promise<string> {
  try {
    const jwks = await transport.getJson({ url: `${CHATGPT_PLAN_ISSUER}/.well-known/jwks.json`, allowPrivateNetwork: false });
    const keys = createLocalJWKSet(jwks as JSONWebKeySet);
    const { payload } = await jwtVerify(idToken, keys, {
      issuer: CHATGPT_PLAN_ISSUER,
      audience: clientId,
      requiredClaims: nonce === undefined ? ['exp', 'sub'] : ['exp', 'sub', 'nonce'],
      algorithms: ['RS256', 'RS384', 'RS512', 'PS256', 'PS384', 'PS512', 'ES256', 'ES384', 'ES512'],
    });
    if (isNonEmptyString(payload.sub) && (nonce === undefined || payload.nonce === nonce)) return payload.sub;
  } catch {
    // The upstream response and the ID token must stay out of diagnostics.
  }
  throw new Error('ChatGPT plan account identity could not be verified');
}
