import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { expect, it } from 'vitest';
import { PodConnectedCredentialRepository } from '../../src/api/ai-gateway/connect';
import type { PiConnectionCredentialBinding } from '../../src/api/ai-gateway/credentials/PiConnectionCredentialStore';
import { PlaintextCredentialVault } from '../../src/api/ai-gateway/credentials/PlaintextCredentialVault';
import { XpodTestStack } from '../helpers/XpodTestStack';
import { createInterfaceKeyPodAccess } from '../helpers/podInterfaceKeyAccess';
import { setupAccount } from './helpers/solidAccount';

const runtimeCommand = process.env.XPOD_QLEVER_ACCEPTANCE_RUNTIME_COMMAND;
const nativeTest = runtimeCommand ? it : it.skip;

function exchangeInFreshProcess(input: {
  credentials: Parameters<typeof createInterfaceKeyPodAccess>[0];
  binding: PiConnectionCredentialBinding;
  tokenEndpoint: string;
}): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn('bun', ['--no-env-file', path.resolve('tests/helpers/refreshOAuthInProcess.ts')], {
      stdio: ['pipe', 'pipe', 'ignore'],
    });
    const timeout = setTimeout(() => child.kill('SIGKILL'), 20_000);
    let output = '';
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => { output += chunk; });
    child.on('error', reject);
    child.stdin.on('error', reject);
    child.on('close', (code) => {
      clearTimeout(timeout);
      const receipt = output.match(/^fixture-refresh=(committed|credential_refresh_pending)$/mu)?.[1];
      if (code !== 0 || !receipt) reject(new Error('OAuth fixture child did not return a valid receipt'));
      else resolve(receipt);
    });
    child.stdin.end(JSON.stringify(input));
  });
}

nativeTest('commits one OAuth exchange when two fresh processes share a native Pod connection', async () => {
  const runtimeRoot = path.resolve('.test-data', 'oauth-pod-refresh-exchange', randomUUID());
  const stack = new XpodTestStack();
  // Fixture values only. Real account credentials remain in subprocess stdin.
  const before = { accessToken: 'fixture-access-before', refreshToken: 'fixture-refresh-before' };
  const after = {
    accessToken: 'fixture-access-after', refreshToken: 'fixture-refresh-after',
    expiresAt: new Date(Date.now() + 600_000).toISOString(), scope: 'openid profile rotated',
    accountId: 'fixture-provider-account',
  };
  let exchanges = 0;
  let enterExchange!: () => void;
  let releaseExchange!: () => void;
  const entered = new Promise<void>((resolve) => { enterExchange = resolve; });
  const responseGate = new Promise<void>((resolve) => { releaseExchange = resolve; });
  const provider = createServer(async (request, response) => {
    try {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { refreshToken?: string };
      if (request.method !== 'POST' || request.url !== '/token' || body.refreshToken !== before.refreshToken) {
        response.writeHead(400).end();
        return;
      }
      exchanges += 1;
      enterExchange();
      await responseGate;
      response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(after));
    } catch {
      response.writeHead(400).end();
    }
  });
  const children: Promise<string>[] = [];
  try {
    provider.listen(0, '127.0.0.1');
    await once(provider, 'listening');
    await stack.start('local', {
      authMode: 'acp', open: false, transport: 'port', runtimeRoot, logLevel: 'error',
      env: { XPOD_QLEVER_LOCAL_RUNTIME_COMMAND: runtimeCommand! },
    });
    const account = await setupAccount(stack.baseUrl.replace(/\/$/u, ''), 'oauth-race');
    if (!account) throw new Error('The disposable Pod account could not be created');
    const credentials = {
      webId: account.webId, clientId: account.clientId, clientSecret: account.clientSecret,
      tokenEndpoint: new URL('.oidc/token', account.issuer).href, publicBaseUrl: account.issuer,
    };
    const { podAccess, auth } = await createInterfaceKeyPodAccess(credentials);
    const repository = new PodConnectedCredentialRepository({
      podAccess, podBaseUrlResolver: async () => account.podUrl,
    });
    const vault = new PlaintextCredentialVault();
    const id = randomUUID();
    const binding: PiConnectionCredentialBinding = {
      webId: account.webId, podBaseUrl: account.podUrl, deployment: 'local', provider: 'openai',
      runtimeProviderIds: ['fixture-oauth'], offeringId: 'fixture-oauth', authMode: 'deviceCodeOAuth',
      credentialId: `credentials.ttl#${id}`,
      credentialIri: new URL(`settings/credentials.ttl#${id}`, account.podUrl).href,
    };
    const selector = {
      webId: binding.webId, deployment: binding.deployment, provider: binding.provider,
      credentialId: binding.credentialId, auth,
    };
    const initial = await repository.createCredential({
      id: binding.credentialId, credentialIri: binding.credentialIri, webId: binding.webId,
      deployment: binding.deployment, provider: binding.provider, authMode: binding.authMode,
      status: 'active', enabled: true, offeringId: binding.offeringId, metadata: { offeringId: binding.offeringId },
      encryptedSecret: await vault.seal({ webId: account.webId }, binding.credentialIri, binding.provider, {
        ...before, type: 'deviceCodeOAuth', expiresAt: new Date(1_000).toISOString(),
        scope: 'openid profile', accountId: after.accountId,
      }),
    }, { auth });
    expect(initial.version).toBeTypeOf('number');
    const endpoint = `http://127.0.0.1:${(provider.address() as AddressInfo).port}/token`;
    const input = { credentials, binding, tokenEndpoint: endpoint };
    children.push(exchangeInFreshProcess(input), exchangeInFreshProcess(input));
    const complete = Promise.all(children);
    void complete.catch(() => undefined);

    expect(await Promise.race(children)).toBe('credential_refresh_pending');
    await Promise.race([
      entered,
      complete.then(() => { throw new Error('Refresh children exited before the provider received an exchange'); }),
    ]);
    releaseExchange();
    expect((await complete).sort()).toEqual(['committed', 'credential_refresh_pending']);
    expect(exchanges).toBe(1);

    const stored = await repository.getCredentialById(selector);
    if (!stored) throw new Error('The winner did not persist its connection');
    expect(stored.version).toBe(initial.version! + 1);
    expect(stored.metadata).not.toHaveProperty('xpodOAuthRefreshClaim');
    const payload = await vault.open({ webId: account.webId }, binding.credentialIri, binding.provider, stored.encryptedSecret);
    expect(payload.accessToken === after.accessToken && payload.refreshToken === after.refreshToken).toBe(true);
    expect(payload.expiresAt === after.expiresAt && payload.scope === after.scope && payload.accountId === after.accountId)
      .toBe(true);
  } finally {
    releaseExchange();
    await Promise.allSettled(children);
    provider.closeAllConnections();
    try {
      await new Promise<void>((resolve) => { provider.close(() => resolve()); });
      await stack.stop();
    } finally {
      await rm(runtimeRoot, { recursive: true, force: true });
    }
  }
}, 60_000);
