import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { ApiServer } from '../../../src/api/ApiServer';
import { AuthMiddleware } from '../../../src/api/middleware/AuthMiddleware';
import { NodeTokenAuthenticator } from '../../../src/api/auth/NodeTokenAuthenticator';
import { registerRunDevicePairingRoutes } from '../../../src/api/handlers/RunDevicePairingHandler';
import { createOwnerPodBaseUrlResolver } from '../../../src/api/ai-gateway/pod/PodBaseUrlResolver';
import type { EdgeNodeRepository } from '../../../src/identity/drizzle/EdgeNodeRepository';
import { RunDevicePairingRepository } from '../../../src/identity/drizzle/RunDevicePairingRepository';
import { closeAllIdentityConnections } from '../../../src/identity/drizzle/db';
import {
  HostHarnessScannerRegistry,
} from '@undefineds.co/xpod-client';
import {
  HEADLESS_RUNNER_STATUS_FILENAME,
  readHeadlessRunnerStatusFile,
  startHeadlessRunner,
} from '../../../src/runtime/HeadlessRunnerRuntime';
import { XpodTestStack } from '../../helpers/XpodTestStack';
import { setupAccount } from '../../integration/helpers/solidAccount';

const testRoot = path.resolve('.test-data/headless-runner');

afterAll(async () => {
  await closeAllIdentityConnections().catch(() => undefined);
  await rm(testRoot, { recursive: true, force: true });
});

async function makeTempDir(prefix: string): Promise<string> {
  await mkdir(testRoot, { recursive: true });
  return mkdtemp(path.join(testRoot, `${prefix}-`));
}

describe('HeadlessRunnerRuntime', () => {
  it('boots with ZERO CSS process, ZERO quadstore, and ZERO local Pod storage', async () => {
    const root = await makeTempDir('isolated');
    const dataDir = path.join(root, 'runner-state');
    const binDir = path.join(root, 'bin');
    await mkdir(binDir, { recursive: true });
    for (const cli of ['agy', 'claude', 'codex']) {
      const target = path.join(binDir, cli);
      await writeFile(target, '#!/bin/sh\nexit 0\n');
      await chmod(target, 0o755);
    }

    const secretToken = 'super-secret-node-token-value-12345';
    const secretClient = 'super-secret-client-secret-67890';
    const runner = await startHeadlessRunner({
      dataDir,
      deviceId: 'runner-device-001',
      cloudUrl: 'https://cloud.example.test',
      nodeToken: secretToken,
      port: 0,
      pollIntervalMs: 0,
      probePath: binDir,
      initializeLogger: false,
      taskCredentials: {
        activeFor: async () => ({
          credentialRef: 'taskcred:fixture',
          version: 1,
          clientId: 'fixture-client',
          clientSecret: secretClient,
        }),
        forRef: async () => ({
          credentialRef: 'taskcred:fixture',
          version: 1,
          clientId: 'fixture-client',
          clientSecret: secretClient,
        }),
      },
    });

    try {
      const status = runner.status();
      expect(status.mode).toBe('runner');
      expect(status.active).toBe(true);
      expect(status.deviceId).toBe('runner-device-001');
      expect(status.cloudUrl).toBe('https://cloud.example.test');
      expect(status.cssStarted).toBe(false);
      expect(status.localPodStorage).toBe(false);
      expect(status.listenPort).toBeGreaterThan(0);
      expect(status.listenPort).not.toBe(3000);

      // Harness report exposes built-in pi:pi and detected local ACP CLIs.
      const byId = new Map(status.harnesses.map(h => [h.id, h]));
      expect(byId.get('pi')?.detected).toBe(true);
      expect(byId.get('pi')?.probed).toBe(true);
      expect(byId.get('agy')?.detected).toBe(true);
      expect(byId.get('claude')?.detected).toBe(true);
      expect(byId.get('codex')?.detected).toBe(true);
      expect(byId.get('codebuddy')?.detected).toBe(false);
      expect(byId.get('dsh')?.detected).toBe(false);

      // Loopback status/health endpoint answers without touching port 3000 or starting CSS.
      const healthResponse = await fetch(`http://127.0.0.1:${status.listenPort}/health`);
      expect(healthResponse.status).toBe(200);
      const healthText = await healthResponse.text();
      expect(healthText).not.toContain(secretToken);
      expect(healthText).not.toContain(secretClient);
      const healthJson = JSON.parse(healthText);
      expect(healthJson.cssStarted).toBe(false);
      expect(healthJson.localPodStorage).toBe(false);
      expect(healthJson.deviceId).toBe('runner-device-001');

      // Runner state directory holds NO CSS / Quadstore / RDF index / identity DB files.
      const entries = readdirSync(dataDir);
      expect(entries).toContain('.device-id');
      expect(entries).toContain(HEADLESS_RUNNER_STATUS_FILENAME);
      expect(entries).toContain('managed-native-runs');
      expect(entries).not.toContain('quadstore.sqlite');
      expect(entries).not.toContain('rdf-index.sqlite');
      expect(entries).not.toContain('identity.sqlite');
      expect(entries).not.toContain('css');
      expect(existsSync(path.join(dataDir, 'managed-native-runs', 'pod-bindings.sqlite'))).toBe(true);

      // Persisted status file never leaks secrets.
      const rawStatus = readFileSync(path.join(dataDir, HEADLESS_RUNNER_STATUS_FILENAME), 'utf8');
      expect(rawStatus).not.toContain(secretToken);
      expect(rawStatus).not.toContain(secretClient);

      // Single-writer lock prevents a second runner from sharing the same state directory.
      await expect(startHeadlessRunner({
        dataDir,
        deviceId: 'runner-device-001',
        pollIntervalMs: 0,
        initializeLogger: false,
      })).rejects.toThrow();
    } finally {
      await runner.stop();
    }

    // After clean shutdown, status file records active: false.
    const stopped = readHeadlessRunnerStatusFile(dataDir);
    expect(stopped?.active).toBe(false);
    expect(stopped?.cssStarted).toBe(false);
    expect(stopped?.localPodStorage).toBe(false);
  });

  it('reconciles confirmed pairings with a remote Cloud endpoint without hosting a local Pod', async () => {
    const root = await makeTempDir('pairing');
    const dataDir = path.join(root, 'runner-state');
    const owner = 'https://id.example.test/owner#me';
    const cloudPod = 'https://pod.example.test/owner/';
    const deviceId = 'runner-pairing-node';
    const nodeToken = 'fixture-runner-token';
    const nodeOrigin = 'https://runner.example.test';

    const store = new RunDevicePairingRepository(`sqlite:${path.join(root, 'cloud-identity.sqlite')}`);
    const resolvePod = createOwnerPodBaseUrlResolver({
      findByWebId: async () => undefined,
      findAllByWebId: async webId => webId === owner
        ? [{ podId: cloudPod, accountId: owner, webId, baseUrl: cloudPod }]
        : [],
    }, 'unique');
    const nodeAuth = new NodeTokenAuthenticator({
      repository: {
        getNodeSecret: async (id: string) => id === deviceId ? { tokenHash: id } : undefined,
        matchesToken: (_hash: string, token: string) => token === nodeToken,
      } as unknown as EdgeNodeRepository,
    });
    const cloudServer = new ApiServer({
      host: '127.0.0.1',
      port: 0,
      authMiddleware: new AuthMiddleware({
        authenticator: {
          canAuthenticate: req => req.headers.authorization === 'Bearer fixture-owner',
          authenticate: async () => ({ success: true, context: { type: 'solid', webId: owner } }),
        },
      }),
    });
    registerRunDevicePairingRoutes(cloudServer, {
      store,
      nodeAuth,
      resolvePod,
      ownedDeviceIds: async webId => webId === owner ? [deviceId] : [],
      getDevice: async id => id === deviceId ? { nodeId: id, publicUrl: nodeOrigin, displayName: 'Headless Runner' } : undefined,
    });

    await cloudServer.start();
    const address = cloudServer.address();
    if (!address || typeof address === 'string') throw new Error('Missing cloud server address');
    const cloudUrl = `http://127.0.0.1:${address.port}`;

    // Owner requests pairing with the headless runner device.
    const pairingResponse = await fetch(`${cloudUrl}/v1/runs/device-pairings`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer fixture-owner',
        'X-Xpod-Pod-Url': cloudPod,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ deviceId }),
    });
    expect(pairingResponse.status).toBe(200);

    const runner = await startHeadlessRunner({
      dataDir,
      deviceId,
      cloudUrl,
      nodeToken,
      publicUrl: nodeOrigin,
      pollIntervalMs: 0,
      initializeLogger: false,
      taskCredentials: {
        activeFor: async webId => webId === owner
          ? { credentialRef: 'taskcred:owner', version: 1, clientId: 'cid', clientSecret: 'csec' }
          : undefined,
        forRef: async ({ ownerWebId }) => ownerWebId === owner
          ? { credentialRef: 'taskcred:owner', version: 1, clientId: 'cid', clientSecret: 'csec' }
          : undefined,
      },
    });

    try {
      expect(runner.status().pairingActive).toBe(true);
      await runner.pollNow();
      // Second poll pulls the newly confirmed snapshot into managedRunPodAuthority.
      await runner.pollNow();

      expect(await runner.authority.resolveAdmission(owner, cloudPod)).toBe(cloudPod);
      expect(await runner.authority.resolveKnown(owner, cloudPod)).toBe(cloudPod);
      expect(await runner.authority.ownsRemoteScope(owner, cloudPod)).toBe(true);
      expect(runner.status().lastPairingSyncAt).toBeDefined();
      expect(runner.status().lastPairingError).toBeUndefined();
    } finally {
      await runner.stop();
      await cloudServer.stop();
    }
  });

  it('connects to an isolated remote XpodTestStack without starting any local CSS or Pod storage', async () => {
    const root = await makeTempDir('remote-stack');
    const dataDir = path.join(root, 'runner-state');
    const stack = new XpodTestStack();
    try {
      await stack.start('local', {
        runtimeRoot: path.join(root, 'remote-pod'),
        transport: 'port',
        apiOpen: false,
        logLevel: 'warn',
      });
      const owner = await setupAccount(stack.baseUrl, 'headless-runner');
      if (!owner) throw new Error('Fixture could not provision remote Pod owner');

      const runner = await startHeadlessRunner({
        dataDir,
        deviceId: 'remote-stack-runner',
        cloudUrl: stack.baseUrl,
        pollIntervalMs: 0,
        initializeLogger: false,
        taskCredentials: {
          activeFor: async webId => webId === owner.webId
            ? {
              credentialRef: 'taskcred:remote-stack',
              version: 1,
              clientId: owner.clientId,
              clientSecret: owner.clientSecret,
            }
            : undefined,
          forRef: async ({ ownerWebId }) => ownerWebId === owner.webId
            ? {
              credentialRef: 'taskcred:remote-stack',
              version: 1,
              clientId: owner.clientId,
              clientSecret: owner.clientSecret,
            }
            : undefined,
        },
      });

      try {
        expect(runner.status().active).toBe(true);
        expect(runner.status().cloudUrl).toBe(new URL(stack.baseUrl).origin);
        expect(runner.status().cssStarted).toBe(false);
        expect(runner.status().localPodStorage).toBe(false);
        expect(runner.pi).toBeDefined();
        expect(runner.taskStore).toBeDefined();
        expect(readdirSync(dataDir)).not.toContain('quadstore.sqlite');
        expect(readdirSync(dataDir)).not.toContain('rdf-index.sqlite');
      } finally {
        await runner.stop();
      }
    } finally {
      await stack.stop().catch(() => undefined);
    }
  }, 60_000);

  it('starts both host-session sync loop and continuation worker by default and respects syncHostSessions: false', async () => {
    const root = await makeTempDir('default-sync');
    const dataDirEnabled = path.join(root, 'enabled');
    const dataDirDisabled = path.join(root, 'disabled');
    const seenUrlsEnabled: string[] = [];
    const seenUrlsDisabled: string[] = [];

    const registry = new HostHarnessScannerRegistry().register({
      id: 'codex',
      displayName: 'Codex',
      resumable: true,
      scan: async () => [{
        harnessId: 'codex',
        harnessName: 'Codex',
        nativeSessionId: 'cx-runner-sync-1',
        title: 'Runner default sync test',
        sourcePath: '/tmp/rollout-cx-runner-sync-1.jsonl',
        status: 'completed',
        resumable: true,
        createdAt: '2026-12-26T01:00:00.000Z',
        updatedAt: '2026-12-26T01:05:00.000Z',
        messageCount: 1,
        messages: [{ key: 'm1', role: 'user', content: 'hello', createdAt: '2026-12-26T01:00:00.000Z' }],
      }],
    });

    const runnerEnabled = await startHeadlessRunner({
      dataDir: dataDirEnabled,
      deviceId: 'runner-sync-on',
      cloudUrl: 'https://cloud.example.test',
      nodeToken: 'fixture-node-token',
      pollIntervalMs: 0,
      hostSessionSyncIntervalMs: 60_000,
      hostSessionRegistry: registry,
      initializeLogger: false,
      fetch: (async (input, init) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        seenUrlsEnabled.push(`${(init?.method ?? 'GET').toUpperCase()} ${url}`);
        if (url.includes('/api/host-sessions/sync')) {
          return new Response(JSON.stringify({ syncedCount: 1 }), { status: 200 });
        }
        if (url.includes('/api/host-sessions/device/jobs/next')) {
          return new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true });
          });
        }
        return new Response('ok', { status: 200 });
      }) as typeof fetch,
    });

    try {
      await vi.waitFor(() => {
        expect(seenUrlsEnabled.some((u) => u.startsWith('POST https://cloud.example.test/api/host-sessions/sync'))).toBe(true);
        expect(seenUrlsEnabled.some((u) => u.startsWith('GET https://cloud.example.test/api/host-sessions/device/jobs/next'))).toBe(true);
      }, { timeout: 5_000 });
    } finally {
      await runnerEnabled.stop();
    }

    const runnerDisabled = await startHeadlessRunner({
      dataDir: dataDirDisabled,
      deviceId: 'runner-sync-off',
      cloudUrl: 'https://cloud.example.test',
      nodeToken: 'fixture-node-token',
      pollIntervalMs: 0,
      syncHostSessions: false,
      hostSessionRegistry: registry,
      initializeLogger: false,
      fetch: (async (input, init) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        seenUrlsDisabled.push(`${(init?.method ?? 'GET').toUpperCase()} ${url}`);
        if (url.includes('/api/host-sessions/device/jobs/next')) {
          return new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true });
          });
        }
        return new Response('ok', { status: 200 });
      }) as typeof fetch,
    });

    try {
      await vi.waitFor(() => {
        expect(seenUrlsDisabled.some((u) => u.startsWith('GET https://cloud.example.test/api/host-sessions/device/jobs/next'))).toBe(true);
      }, { timeout: 5_000 });
      expect(seenUrlsDisabled.some((u) => u.includes('/api/host-sessions/sync'))).toBe(false);
    } finally {
      await runnerDisabled.stop();
    }
  });
});
