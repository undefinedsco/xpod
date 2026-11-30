import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import type { IncomingMessage } from 'node:http';
import { describe, expect, it, vi } from 'vitest';
import { createChatGptPlanAuthorization } from '../../../src/api/ai-gateway/connect/ChatGptPlanAuthorizationSession';
import type { LocalOAuthRegistrationSummary } from '../../../src/api/ai-gateway/credentials/LocalOAuthRegistrationRepository';
import { withExecutionHostAuthority } from '../../../src/api/auth/ExecutionHostAuthority';
import { ProviderHttpTransport } from '../../../src/api/service/provider-http-transport';

const issuer = 'https://auth.openai.com';
const planScope = 'chatgpt.tokens.use.direct';
const clientId = 'issued.client-test';
const registrationId = 'opaque-connection-fixture';
const owner = {
  hostId: 'host-fixture',
  webId: 'https://example.test/alice/profile/card#me',
  podUrl: 'https://example.test/alice/',
};
const ownerAuth = { type: 'solid' as const, webId: owner.webId, authorizedPodUrl: owner.podUrl };
const request = {
  auth: withExecutionHostAuthority(ownerAuth, {
    headers: {}, socket: { remoteAddress: '127.0.0.1' } as IncomingMessage['socket'],
    method: 'POST', url: '/fixture/authorize',
  }),
  webId: owner.webId,
  deployment: 'local' as const,
  provider: 'openai',
  attemptId: 'attempt-fixture',
  state: 'state-fixture',
  signature: 'signature-fixture',
};

describe('ChatGPT plan authorization session', () => {
  it('admits only the signed account with the expected nonce, registration and token grant', async () => {
    const { publicKey, privateKey } = await generateKeyPair('RS256');
    const jwk = { ...await exportJWK(publicKey), alg: 'RS256', use: 'sig' };
    const fetch = vi.fn(async (url: string) => {
      expect(url).toBe(issuer + '/.well-known/jwks.json');
      return Response.json({ keys: [jwk] });
    });
    let revision = 4;
    const registered = (): LocalOAuthRegistrationSummary => ({
      registrationId, issuer, clientId, subject: 'original-account', status: 'active', revision,
      inferenceEligible: true, reauthRequired: false, grantedScopes: [planScope],
      savedAt: '2026-11-28T00:00:00.000Z', updatedAt: '2026-11-28T00:00:00.000Z',
      expiresAt: '2026-11-28T12:00:00.000Z', renewable: true, renewalPending: false,
    });
    const save = vi.fn(async () => registered());
    const registrationsFor = vi.fn(async () => ({
      getHostId: () => owner.hostId, list: () => [registered()], register: save,
    }));
    const { localSession } = createChatGptPlanAuthorization({
      transport: new ProviderHttpTransport({
        fetch: fetch as unknown as typeof globalThis.fetch,
        resolver: async () => [{ address: '93.184.216.34', family: 4 }],
      }),
      podBaseUrlResolver: async (_webId, selected) => selected === owner.podUrl ? owner.podUrl : undefined,
      registrationsFor,
    });

    await expect(localSession.authorize({ ...request, auth: ownerAuth }))
      .rejects.toThrow('local owner session');
    expect(registrationsFor).not.toHaveBeenCalled();
    const scope = await localSession.authorize(request);
    expect(registrationsFor).toHaveBeenCalledWith({ webId: owner.webId, podUrl: owner.podUrl });
    const begin = { ...request, requestedMode: 'authorizationCodeOAuth' as const, reauthorizeCredentialId: registrationId };
    const prepared = await localSession.prepare(begin, scope);
    expect(prepared).toEqual({
      client: { id: clientId, mode: 'reauthorization', subject: 'original-account', expectedRevision: 4 },
      authorizationParameters: { ext_agent_host_id: owner.hostId },
      resource: 'https://api.openai.com/v1',
    });
    const signedIdentity = (subject: string, nonce: string) => new SignJWT({ nonce })
      .setProtectedHeader({ alg: 'RS256' })
      .setIssuer(issuer)
      .setAudience(clientId)
      .setSubject(subject)
      .setExpirationTime('2m')
      .sign(privateKey);
    const finish = {
      request, scope, client: prepared.client, clientId, nonce: 'expected-nonce',
      expiresAt: new Date(Date.now() + 60_000),
    };
    const granted = {
      access_token: 'fixture-access', refresh_token: 'fixture-refresh', expires_in: 120,
      scope: 'openid ' + planScope, id_token: await signedIdentity('original-account', finish.nonce),
    };
    await expect(localSession.complete({ ...finish, tokenResponse: { ...granted, scope: 'openid' } }))
      .rejects.toThrow('permission was not granted');
    expect(fetch).not.toHaveBeenCalled();
    await expect(localSession.complete({
      ...finish, tokenResponse: { ...granted, id_token: await signedIdentity('original-account', 'wrong-nonce') },
    })).rejects.toThrow('identity could not be verified');
    await expect(localSession.complete({
      ...finish, tokenResponse: { ...granted, id_token: await signedIdentity('unrelated-account', finish.nonce) },
    })).rejects.toThrow('does not match the selected registration');
    revision = 5;
    await expect(localSession.complete({ ...finish, tokenResponse: granted }))
      .rejects.toThrow('does not match the selected registration');
    expect(save).not.toHaveBeenCalled();

    const newer = await localSession.prepare(begin, scope);
    await expect(localSession.complete({ ...finish, client: newer.client, tokenResponse: granted }))
      .resolves.toBe(registrationId);
    expect(save).toHaveBeenCalledTimes(1);
    expect(save).toHaveBeenCalledWith(expect.objectContaining({
      issuer, clientId, subject: 'original-account', authorizationExpiresAt: finish.expiresAt,
      expectedRevision: 5, grantedScopes: ['openid', planScope],
    }));
  });
});
