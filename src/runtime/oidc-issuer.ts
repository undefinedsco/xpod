export type RuntimeEnv = Record<string, string | undefined>;

export const OIDC_ISSUER_ENV_KEYS = [
  'SOLID_OIDC_ISSUER',
] as const;

export const DEFAULT_LOCAL_OIDC_ISSUER = 'https://id.undefineds.co/';

export const OFFICIAL_CLOUD_IDENTITY_ORIGIN = new URL(DEFAULT_LOCAL_OIDC_ISSUER).origin;

const officialApiByIdentityOrigin = new Map([
  [OFFICIAL_CLOUD_IDENTITY_ORIGIN, 'https://api.undefineds.co'],
  ['https://id.undefineds.cn', 'https://api.undefineds.cn'],
]);

function cleanEnvValue(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

/**
 * Resolve the external IdP issuer used by local/SP mode.
 *
 * `SOLID_OIDC_ISSUER` is the single process-level contract. Components.js
 * still receives its internal `oidcIssuer` shorthand after resolution.
 * Cloud API endpoints are not identity issuers and must not implicitly
 * switch a local node into SP mode.
 */
export function resolveExternalOidcIssuer(env: RuntimeEnv): string | undefined {
  for (const key of OIDC_ISSUER_ENV_KEYS) {
    const value = cleanEnvValue(env[key]);
    if (value) {
      return value;
    }
  }
  return undefined;
}

export function oidcTokenEndpoint(issuer: string): string {
  return `${issuer.replace(/\/+$/u, '')}/.oidc/token`;
}

/**
 * Whether an issuer only this machine could serve.
 *
 * An explicit `SOLID_OIDC_ISSUER` may be loopback on purpose (a developer running their own IdP
 * next to the runtime). A *remembered* issuer is different: nothing in this process serves it, so
 * a loopback value there can only be residue from an older run - and adopting it sends every
 * login to a port with no listener.
 */
export function isLoopbackIssuer(issuer: string | undefined): boolean {
  const value = issuer?.trim();
  if (!value) {
    return false;
  }
  try {
    const host = new URL(value).hostname.toLowerCase().replace(/^\[|\]$/gu, '');
    // A literal in 127.0.0.0/8, not any host that merely starts with "127.".
    return host === 'localhost' || host === '::1' || /^127(?:\.\d{1,3}){3}$/u.test(host);
  } catch {
    return false;
  }
}

export function cloudApiEndpointFromIssuer(issuer: string, rememberedApiEndpoint?: string): string {
  const { origin } = new URL(issuer);
  const officialApi = officialApiByIdentityOrigin.get(origin);
  // Older Local registrations could store the issuer itself as the API URL.
  // Canonicalize only that exact origin for a declared official tenant.
  if (officialApi && (!rememberedApiEndpoint || rememberedApiEndpoint.replace(/\/$/u, '') === origin)) {
    return officialApi;
  }
  return rememberedApiEndpoint ?? origin;
}

/**
 * Resolve the CLI-visible issuer for a Local/Cloud runtime.
 *
 * Explicit environment configuration wins (loopback included). A remembered
 * issuer is residue from an earlier run, so it only counts when the network can
 * still serve it -- a loopback one points every login at a port with no listener.
 * An unconfigured Local runtime falls back to the official Cloud identity.
 */
export function resolveCliOidcIssuer(
  env: RuntimeEnv,
  provisionedIssuer?: string,
  edition?: string,
): string | undefined {
  const explicit = resolveExternalOidcIssuer(env);
  if (explicit) {
    return explicit;
  }
  const remembered = resolveExternalOidcIssuer({ SOLID_OIDC_ISSUER: provisionedIssuer });
  if (remembered && !isLoopbackIssuer(remembered)) {
    return remembered;
  }
  return edition === 'local' ? DEFAULT_LOCAL_OIDC_ISSUER : undefined;
}
