import { IdentityProviderFactory, type IdentityProviderFactoryArgs } from '@solid/community-server';
import type { ClientMetadata, Configuration } from 'oidc-provider';
import {
  FIRST_PARTY_REMEMBERED_CLIENTS,
  isRememberedClientId,
} from './RememberedClientGrantStore';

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
    }, args);
  }
}
