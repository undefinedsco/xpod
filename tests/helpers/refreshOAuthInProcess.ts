import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createInterfaceKeyPodAccess } from './podInterfaceKeyAccess';
import { PodConnectedCredentialRepository } from '../../src/api/ai-gateway/connect';
import { PlaintextCredentialVault } from '../../src/api/ai-gateway/credentials/PlaintextCredentialVault';
import {
  PiConnectionCredentialStore, PiCredentialStoreError, type PiConnectionCredentialBinding,
} from '../../src/api/ai-gateway/credentials/PiConnectionCredentialStore';

async function main() {
  const input = JSON.parse(readFileSync(0, 'utf8')) as {
    credentials: Parameters<typeof createInterfaceKeyPodAccess>[0];
    binding: PiConnectionCredentialBinding;
    tokenEndpoint: string;
  };
  const endpoint = new URL(input.tokenEndpoint);
  assert(endpoint.protocol === 'http:' && endpoint.hostname === '127.0.0.1' && endpoint.port
    && endpoint.pathname === '/token' && !endpoint.username && !endpoint.password);
  const { podAccess, auth } = await createInterfaceKeyPodAccess(input.credentials);
  const repository = new PodConnectedCredentialRepository({ podAccess, podBaseUrlResolver: async () => input.binding.podBaseUrl });
  const store = new PiConnectionCredentialStore({
    binding: input.binding, credentialRepository: repository, vault: new PlaintextCredentialVault(), auth,
    providerRegistry: {
      isProvidedInDeployment: (provider, deployment) => provider === input.binding.provider && deployment === input.binding.deployment,
      getProduct: provider => provider === input.binding.provider ? {
        offerings: [{ id: 'fixture-oauth', kind: 'oauth-subscription', lifecycle: 'active', authModes: ['oauth'] }],
      } : undefined,
    },
  });
  try {
    await store.modify('fixture-oauth', async current => {
      assert(current?.type === 'oauth');
      const response = await fetch(endpoint, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ refreshToken: current.refresh }),
      });
      assert(response.ok);
      const rotated = await response.json() as {
        accessToken: string; refreshToken: string; expiresAt: string; scope: string; accountId: string;
      };
      return { ...current, access: rotated.accessToken, refresh: rotated.refreshToken,
        expires: Date.parse(rotated.expiresAt), scope: rotated.scope, accountId: rotated.accountId };
    });
    process.stdout.write('fixture-refresh=committed\n');
  } catch (error) {
    if (error instanceof PiCredentialStoreError && error.code === 'credential_refresh_pending') {
      process.stdout.write('fixture-refresh=credential_refresh_pending\n');
    } else {
      const code = error instanceof PiCredentialStoreError ? error.code : error instanceof Error ? error.name : 'unknown';
      process.stdout.write('fixture-refresh=' + code + '\n');
      process.exitCode = 1;
    }
  }
}

void main().catch(() => { process.exitCode = 1; });
