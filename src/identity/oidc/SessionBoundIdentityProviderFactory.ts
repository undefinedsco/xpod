import { IdentityProviderFactory, type IdentityProviderFactoryArgs } from '@solid/community-server';
import type { ClientMetadata, Configuration, KoaContextWithOIDC } from 'oidc-provider';
import {
  FIRST_PARTY_REMEMBERED_CLIENTS,
  isRememberedClientId,
} from './RememberedClientGrantStore';

const MAX_REFRESH_TOKEN_LIFETIME_SECONDS = 365.25 * 24 * 60 * 60;

/**
 * Default refresh-token rotation policy for Xpod (`oidc-provider` 9.5.1 calls
 * `rotateRefreshToken(ctx)` with a single argument and validated entities on
 * `ctx.oidc.entities.{RefreshToken, Client}`).
 *
 * Security rationale:
 * - Sender-constrained refresh tokens (DPoP `jkt` or mTLS `x5t#S256`) require
 *   proof-of-possession on every refresh (plus DPoP `jti` replay protection).
 *   Under oidc-provider's default policy, rotating them after 70% TTL causes
 *   concurrent refreshes (mobile wake-up, multi-tab, background sync) to race
 *   and trigger replay detection, which destroys the entire grant. Keeping them
 *   unrotated preserves holder-of-key security while bounding lifetime to the
 *   RefreshToken / Grant / Session TTL (30 days).
 * - Remembered first-party public clients (`clientAuthMethod === 'none'` and
 *   `isRememberedClientId(client.clientId)`) also skip single-use rotation so
 *   concurrent tab/worker refreshes never wipe the user's grant; non-DPoP
 *   online grants remain strictly bound to the live Session and Grant.
 * - Unrecognized non-sender-constrained public clients retain oidc-provider's
 *   default single-use rotation and replay revocation.
 * - Confidential clients retain the default 70% TTL rotation threshold (capped
 *   at 1 year total chain lifetime).
 */
export function defaultRotateRefreshToken(ctx: KoaContextWithOIDC): boolean {
  const { RefreshToken: refreshToken, Client: client } = ctx.oidc.entities;
  if (!refreshToken || !client) {
    return true;
  }

  if (refreshToken.isSenderConstrained()) {
    return false;
  }

  if (client.clientAuthMethod === 'none' && isRememberedClientId(client.clientId)) {
    return false;
  }

  if (refreshToken.totalLifetime() >= MAX_REFRESH_TOKEN_LIFETIME_SECONDS) {
    return false;
  }

  if (client.clientAuthMethod === 'none') {
    return true;
  }

  return refreshToken.ttlPercentagePassed() >= 70;
}

/** Retain the IdP session boundary while allowing first-party apps to renew online access. */
export class SessionBoundIdentityProviderFactory extends IdentityProviderFactory {
  /**
   * @param config - JSON config for the OIDC library @range {json}
   * @param args - Remaining parameters required for the factory.
   */
  public constructor(config: Configuration, args: IdentityProviderFactoryArgs) {
    const existingClients = config.clients ?? [];
    const existingIds = new Set(existingClients.map((client) => client.client_id));
    const missingBundledClients = FIRST_PARTY_REMEMBERED_CLIENTS
      .filter((client) => !existingIds.has(client.client_id))
      .map((client) => client as ClientMetadata);
    const rotateRefreshToken = config.rotateRefreshToken ?? defaultRotateRefreshToken;

    super({
      ...config,
      // Bundled application metadata is available even without public network
      // access. Preserve explicit registrations and the adapter for other apps.
      clients: missingBundledClients.length === 0
        ? existingClients
        : [...existingClients, ...missingBundledClients],
      issueRefreshToken: config.issueRefreshToken ?? (async (_ctx, client, code) =>
        client.grantTypeAllowed('refresh_token') && (
          code.scopes.has('offline_access') ||
          (isRememberedClientId(client.clientId) && 'expiresWithSession' in code && code.expiresWithSession === true)
        )),
      rotateRefreshToken,
    }, args);

    // CSS IdentityProviderFactory.initConfig clones config via JSON.parse/stringify
    // and only restores issueRefreshToken. Re-attach rotateRefreshToken so our
    // policy function (or explicit override) survives into the Provider instance.
    const self = this as unknown as { initConfig(key: unknown): Promise<Configuration> };
    const baseInitConfig = self.initConfig.bind(this);
    self.initConfig = async (key: unknown): Promise<Configuration> => {
      const cloned = await baseInitConfig(key);
      if (typeof rotateRefreshToken === 'function' || typeof rotateRefreshToken === 'boolean') {
        cloned.rotateRefreshToken = rotateRefreshToken;
      }
      return cloned;
    };
  }
}
