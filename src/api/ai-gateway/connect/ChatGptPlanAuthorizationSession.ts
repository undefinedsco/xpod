import type { ProviderHttpTransport } from '../../service/provider-http-transport';
import { LocalOAuthRegistrationError, type LocalOAuthRegistrationRepository } from '../credentials/LocalOAuthRegistrationRepository';
import { GatewayProtocolError } from '../errors';
import type { AuthorizationCodeOAuthIntegration } from './DeviceCodeProtocol';
import type { ConnectBeginInput, LocalAuthorizationCodeSession, PollDeviceInput } from './index';
import { withChatGptPlanOwner, type ChatGptPlanOwner, type ChatGptPlanOwnerOptions } from './ChatGptPlanOwner';
import {
  CHATGPT_PLAN_ISSUER as ISSUER, CHATGPT_PLAN_RESOURCE as RESOURCE,
  CHATGPT_PLAN_SCOPE as PLAN_SCOPE, CHATGPT_PLAN_TOKEN_ENDPOINT,
  CHATGPT_PLAN_DYNAMIC_CLIENT as DYNAMIC_CLIENT_ID,
  CHATGPT_PLAN_PROVIDER, CHATGPT_PLAN_OFFERING, CHATGPT_PLAN_INTEGRATION,
  chatGptPlanTokens, isIssuedChatGptClient, isNonEmptyString, verifyChatGptPlanSubject,
} from './ChatGptPlanOAuth';

type RegistrationStore = Pick<LocalOAuthRegistrationRepository, 'getHostId' | 'list' | 'register'>;

export interface ChatGptPlanAuthorizationOptions extends ChatGptPlanOwnerOptions<RegistrationStore> {
  transport: ProviderHttpTransport;
}

/** The public-client profile is composed only on its execution host. */
export function createChatGptPlanAuthorization(options: ChatGptPlanAuthorizationOptions): {
  integration: AuthorizationCodeOAuthIntegration;
  localSession: LocalAuthorizationCodeSession;
} {
  const withBoundOwner = <Result>(
    input: ConnectBeginInput | PollDeviceInput,
    expectedScope: string,
    operation: (owner: ChatGptPlanOwner<RegistrationStore>) => Result | Promise<Result>,
  ) => withChatGptPlanOwner(input, options, (owner) => {
    if (scopeOf(owner) !== expectedScope) throw new Error('ChatGPT plan authorization scope changed');
    return operation(owner);
  });

  return {
    integration: {
      provider: CHATGPT_PLAN_PROVIDER,
      offeringId: CHATGPT_PLAN_OFFERING,
      mode: 'authorizationCodeOAuth',
      integrationId: CHATGPT_PLAN_INTEGRATION,
      issuedBy: ISSUER,
      clientId: DYNAMIC_CLIENT_ID,
      protocol: {
        id: 'siwc-local-authorization-code',
        authorization: {
          endpoint: `${ISSUER}/api/accounts/authorize`,
          redirectUris: [1455, 1457, 1459, 1461].map((port) => `http://127.0.0.1:${port}/auth/callback`),
          scopes: ['openid', 'profile', 'email', 'offline_access', 'resource.invoke', PLAN_SCOPE],
        },
        token: { endpoint: CHATGPT_PLAN_TOKEN_ENDPOINT, codec: 'authorizationCodeForm' },
      },
    },
    localSession: {
      transport: options.transport,
      async authorize(input) {
        return withChatGptPlanOwner(input, options, scopeOf);
      },
      async prepare(input, scope) {
        return withBoundOwner(input, scope, (owner) => {
          const previous = input.reauthorizeCredentialId
            ? owner.registrations.list().find((registration) =>
                registration.issuer === ISSUER && registration.registrationId === input.reauthorizeCredentialId)
            : undefined;
          if (input.reauthorizeCredentialId && !previous) throw new Error('Selected local ChatGPT plan registration was not found');
          if (previous && (!isIssuedChatGptClient(previous.clientId) || !isNonEmptyString(previous.subject)
            || !Number.isSafeInteger(previous.revision) || previous.revision < 1)) {
            throw new Error('Selected ChatGPT plan registration is invalid');
          }
          return {
            client: previous
              ? { id: previous.clientId, mode: 'reauthorization', subject: previous.subject, expectedRevision: previous.revision }
              : { id: DYNAMIC_CLIENT_ID, mode: 'registration' },
            authorizationParameters: {
              ext_agent_host_id: owner.hostId,
              ...(!previous ? { agent_name_hint: 'Xpod' } : {}),
            },
            resource: RESOURCE,
          };
        });
      },
      async complete({ request, scope, client, clientId, nonce, expiresAt, tokenResponse }) {
        return withBoundOwner(request, scope, async (owner) => {
          const tokens = chatGptPlanTokens(tokenResponse, new Date());
          if (!tokens.grantedScopes.includes(PLAN_SCOPE)) throw new Error('ChatGPT plan permission was not granted');
          if (!isIssuedChatGptClient(clientId) || !tokens.idToken) throw new Error('ChatGPT plan token response is incomplete');
          const subject = await verifyChatGptPlanSubject(options.transport, tokens.idToken, clientId, nonce);
          const previous = owner.registrations.list().find((registration) =>
            registration.issuer === ISSUER && registration.clientId === clientId
            && (client.mode === 'registration' || registration.subject === client.subject));
          if (client.mode === 'reauthorization'
            ? client.id !== clientId || client.subject !== subject
              || previous?.subject !== client.subject || previous?.revision !== client.expectedRevision
            : previous !== undefined) {
            throw new Error('ChatGPT plan authorization does not match the selected registration');
          }
          try {
            const registered = await owner.registrations.register({
              issuer: ISSUER, clientId, subject,
              ...(client.mode === 'reauthorization' ? { expectedRevision: client.expectedRevision } : {}),
              authorizationExpiresAt: expiresAt,
              ...tokens, idToken: tokens.idToken,
              inferenceGrant: PLAN_SCOPE,
            });
            return registered.registrationId;
          } catch (error) {
            if (error instanceof LocalOAuthRegistrationError && error.code === 'registration_conflict') {
              throw new GatewayProtocolError('The local ChatGPT plan registration changed during authorization', {
                code: 'credential_unavailable', status: 409,
              });
            }
            if (error instanceof LocalOAuthRegistrationError && error.code === 'authorization_expired') {
              throw new GatewayProtocolError('The local ChatGPT plan authorization expired', {
                code: 'invalid_request', status: 409,
              });
            }
            throw error;
          }
        });
      },
    },
  };
}

function scopeOf({ hostId, webId, podUrl }: { hostId: string; webId: string; podUrl: string }): string {
  return JSON.stringify([hostId, webId, podUrl]);
}
