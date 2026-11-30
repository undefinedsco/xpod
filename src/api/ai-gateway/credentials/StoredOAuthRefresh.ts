import { createHash, randomUUID } from 'node:crypto';
import type { ConnectCredentialRecord, OAuthRefreshClaimTarget, ProviderCredentialQuery } from '../connect';

/** Bind both SDK and gateway refreshes to the same stored token generation. */
export function createStoredOAuthRefreshClaim(
  scope: ProviderCredentialQuery,
  credential: ConnectCredentialRecord,
  refreshToken: string,
): OAuthRefreshClaimTarget {
  return {
    webId: scope.webId,
    deployment: scope.deployment,
    provider: scope.provider,
    auth: scope.auth,
    credentialId: credential.id,
    credentialIri: credential.credentialIri,
    expectedVersion: credential.version ?? 0,
    claimId: randomUUID(),
    tokenFingerprint: createHash('sha256').update('xpod/oauth-refresh\0').update(refreshToken).digest('hex'),
    expectedCiphertext: credential.encryptedSecret.ciphertext,
  };
}
