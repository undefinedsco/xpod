import type { DeviceCodeOAuthIntegration, AuthorizationCodeOAuthIntegration } from './DeviceCodeProtocol';
import {
  SUBSCRIPTION_AUTHORIZATION_BINDINGS,
  admittedSubscriptionMethods,
  subscriptionIntegrationAdmitted,
} from '../providers/OfferingAuthorization';

// Public first-party client profiles, not Xpod-owned registrations. These values
// are trusted application configuration; management requests never supply them.
// Wire formats and source revisions are recorded in docs/ai-authorization-mechanisms.md.
const CLIENT_PROFILES: Record<string, Omit<DeviceCodeOAuthIntegration, 'provider' | 'offeringId' | 'integrationId' | 'mode'>> = {
  'kimi-code-public': {
    issuedBy: 'MoonshotAI/kimi-cli',
    clientId: '17e5f671-d194-4dfb-9706-5516cb48c098',
    accountLabel: 'Kimi Subscription',
    protocol: {
      id: 'oauth-device-code-form',
      verificationUriOrigins: ['https://www.kimi.com'],
      begin: {
        endpoint: 'https://auth.kimi.com/api/oauth/device_authorization',
        codec: 'oauthDeviceCode',
        headers: { 'X-Msh-Platform': 'xpod' },
      },
      poll: {
        endpoint: 'https://auth.kimi.com/api/oauth/token',
        headers: { 'X-Msh-Platform': 'xpod' },
        codec: 'oauthDeviceCode',
      },
      refresh: {
        endpoint: 'https://auth.kimi.com/api/oauth/token',
        headers: { 'X-Msh-Platform': 'xpod' },
        codec: 'refreshTokenForm',
      },
    },
  },
};

export function createProviderOAuthIntegrations(): DeviceCodeOAuthIntegration[] {
  return SUBSCRIPTION_AUTHORIZATION_BINDINGS.flatMap((binding) => {
    const integrationId = binding.integrationId;
    if (!integrationId || !subscriptionIntegrationAdmitted(binding)) return [];
    if (binding.admission && !(['local', 'cloud'] as const).some((deployment) =>
      admittedSubscriptionMethods(binding, deployment).includes('device-code'))) return [];
    const profile = CLIENT_PROFILES[integrationId];
    if (!profile) throw new Error(`OAuth client profile is not registered: ${integrationId}`);
    return [{
      provider: binding.provider,
      offeringId: binding.offeringId,
      integrationId,
      ...structuredClone(profile),
      mode: 'deviceCodeOAuth' as const,
    }];
  });
}

/**
 * Browser authorization protocols, keyed by the binding's registration id.
 *
 * Empty on purpose: the build has no approved browser registration, so a future
 * declaration that registers `browser-oauth` must add its protocol here together
 * with verified program evidence. No third-party client identity is listed, and
 * there is no second browser-only descriptor id to keep in sync.
 */
const BROWSER_PROTOCOLS: Record<string, AuthorizationCodeOAuthIntegration['protocol']> = {};

/**
 * Browser authorization shares the trusted client identity and token lifecycle.
 *
 * Only a binding whose declaration is admitted somewhere, and that explicitly
 * registers `browser-oauth`, may be instantiated: an unapproved client identity
 * is not registered at all, so no authorization URL, callback listener or token
 * exchange can be reached for it.
 */
export function createBrowserOAuthIntegrations(
  installed: readonly AuthorizationCodeOAuthIntegration[] = [],
): AuthorizationCodeOAuthIntegration[] {
  return SUBSCRIPTION_AUTHORIZATION_BINDINGS.flatMap((binding) => {
    if (!binding.integrationId || !subscriptionIntegrationAdmitted(binding)) return [];
    const registered = (['local', 'cloud'] as const).some((deployment) =>
      admittedSubscriptionMethods(binding, deployment).includes('browser-oauth'));
    if (!registered) return [];
    if (binding.admission?.tokenBoundary === 'execution-host-store') {
      return installed.filter((profile) => profile.integrationId === binding.integrationId
        && profile.provider === binding.provider && profile.offeringId === binding.offeringId);
    }
    const profile = CLIENT_PROFILES[binding.integrationId];
    const browserProfile = BROWSER_PROTOCOLS[binding.integrationId];
    if (!profile || !browserProfile) {
      throw new Error(`OAuth browser profile is not registered: ${binding.integrationId}`);
    }
    return [{
      provider: binding.provider,
      offeringId: binding.offeringId,
      integrationId: binding.integrationId,
      issuedBy: profile.issuedBy,
      clientId: profile.clientId,
      accountLabel: profile.accountLabel,
      mode: 'authorizationCodeOAuth' as const,
      protocol: {
        ...structuredClone(browserProfile),
        refresh: structuredClone(profile.protocol.refresh),
        ...(profile.protocol.accountIdClaim
          ? { accountIdClaim: structuredClone(profile.protocol.accountIdClaim) }
          : {}),
      },
    }];
  });
}
