import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import {
  BaseLogger,
  resetInternalLoggerFactory,
  setGlobalLoggerFactory,
  type LogLevel,
} from 'global-logger-factory';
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
  saveCredentials,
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

interface CapturedLogEntry {
  level: LogLevel;
  message: string;
}

class CapturingLogger extends BaseLogger {
  public constructor(private readonly entries: CapturedLogEntry[]) {
    super();
  }

  public log(level: LogLevel, message: string): this {
    this.entries.push({ level, message });
    return this;
  }
}

async function withSolidHome<T>(solidHome: string, fn: () => Promise<T>): Promise<T> {
  const previous = process.env.SOLID_HOME;
  process.env.SOLID_HOME = solidHome;
  try {
    return await fn();
  } finally {
    if (previous === undefined) {
      delete process.env.SOLID_HOME;
    } else {
      process.env.SOLID_HOME = previous;
    }
  }
}

function createSingleSessionRegistry(title = 'Runner default sync test', content = 'hello'): HostHarnessScannerRegistry {
  return new HostHarnessScannerRegistry().register({
    id: 'codex',
    displayName: 'Codex',
    resumable: true,
    scan: async () => [{
      harnessId: 'codex',
      harnessName: 'Codex',
      nativeSessionId: 'cx-runner-sync-1',
      title,
      sourcePath: '/tmp/rollout-cx-runner-sync-1.jsonl',
      status: 'completed',
      resumable: true,
      createdAt: '2026-12-26T01:00:00.000Z',
      updatedAt: '2026-12-26T01:05:00.000Z',
      messageCount: 1,
      messages: [{ key: 'm1', role: 'user', content, createdAt: '2026-12-26T01:00:00.000Z' }],
    }],
  });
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

      // Verify real end-to-end CLI client_credentials Bearer exchange against live CSS + ApiServer
      // even when an unpaired stale nodeToken is present (zero 401/403 on authenticated endpoint).
      const solidHome = path.join(root, 'solid-home');
      const liveDataDir = path.join(root, 'runner-state-cli-live');
      const liveLogs: CapturedLogEntry[] = [];
      await withSolidHome(solidHome, async () => {
        saveCredentials({
          url: stack.baseUrl,
          webId: owner.webId,
          podUrl: owner.podUrl,
          authType: 'client_credentials',
          secrets: {
            clientId: owner.clientId,
            clientSecret: owner.clientSecret,
          },
        });

        resetInternalLoggerFactory();
        setGlobalLoggerFactory({ createLogger: () => new CapturingLogger(liveLogs) });
        let tokenStatus: number | undefined;
        let continuePollStarted = false;
        let continuePollStatus: number | undefined;
        const cliRunner = await startHeadlessRunner({
          dataDir: liveDataDir,
          deviceId: 'remote-stack-cli-auth-runner',
          cloudUrl: stack.baseUrl,
          nodeToken: 'stale-unpaired-desktop-node-token',
          pollIntervalMs: 0,
          syncHostSessions: false,
          initializeLogger: false,
          fetch: (async (input, init) => {
            const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
            if (url.includes('/api/host-sessions/device/jobs/next')) {
              continuePollStarted = true;
            }
            const res = await fetch(input, init);
            if (url.endsWith('/.oidc/token')) {
              tokenStatus = res.status;
            }
            if (url.includes('/api/host-sessions/device/jobs/next')) {
              continuePollStatus = res.status;
            }
            return res;
          }) as typeof fetch,
        });

        try {
          expect(cliRunner.status().pairingActive).toBe(false);
          await vi.waitFor(() => {
            expect(tokenStatus).toBe(200);
            expect(continuePollStarted).toBe(true);
          }, { timeout: 10_000 });
          // Give the server a brief moment to reject with 401/403 if the Bearer token were invalid.
          await new Promise((resolve) => setTimeout(resolve, 250));
          expect(continuePollStatus === undefined || continuePollStatus === 200).toBe(true);
          expect(liveLogs.some((e) => e.level === 'warn')).toBe(false);
        } finally {
          await cliRunner.stop();
          resetInternalLoggerFactory();
        }
      });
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

  it('prefers matching CLI login over an unpaired nodeToken for host-session sync and continuation worker', async () => {
    const root = await makeTempDir('cli-auth-fallback');
    const dataDir = path.join(root, 'runner-state');
    const solidHome = path.join(root, 'solid-home');
    const cloudOrigin = 'https://cloud.example.test';
    const podUrl = `${cloudOrigin}/alice/`;
    const staleNodeToken = 'stale-unpaired-node-token-9999';
    const clientSecret = 'fixture-cli-client-secret-8888';
    const issuedAccessToken = 'fixture-plain-bearer-token-7777';

    const recordedRequests: Array<{
      method: string;
      url: string;
      headers: Record<string, string>;
    }> = [];

    await withSolidHome(solidHome, async () => {
      saveCredentials({
        url: `${cloudOrigin}/`,
        webId: `${cloudOrigin}/alice/profile/card#me`,
        podUrl,
        authType: 'client_credentials',
        secrets: {
          clientId: 'fixture-cli-client',
          clientSecret,
        },
      });

      const runner = await startHeadlessRunner({
        dataDir,
        deviceId: 'runner-cli-fallback',
        cloudUrl: cloudOrigin,
        nodeToken: staleNodeToken,
        pollIntervalMs: 0,
        hostSessionSyncIntervalMs: 60_000,
        hostSessionRegistry: createSingleSessionRegistry(),
        initializeLogger: false,
        fetch: (async (input, init) => {
          const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
          const headers = Object.fromEntries(
            Array.from(new Headers(init?.headers).entries()).map(([k, v]) => [k.toLowerCase(), v]),
          );
          recordedRequests.push({
            method: (init?.method ?? 'GET').toUpperCase(),
            url,
            headers,
          });
          if (url.endsWith('/.oidc/token')) {
            return new Response(JSON.stringify({
              access_token: issuedAccessToken,
              token_type: 'Bearer',
              expires_in: 300,
            }), {
              status: 200,
              headers: { 'Content-Type': 'application/json' },
            });
          }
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
        expect(runner.status().pairingActive).toBe(false);

        await vi.waitFor(() => {
          expect(recordedRequests.some((r) => r.method === 'POST' && r.url === `${cloudOrigin}/api/host-sessions/sync`)).toBe(true);
          expect(recordedRequests.some((r) => r.method === 'GET' && r.url.startsWith(`${cloudOrigin}/api/host-sessions/device/jobs/next`))).toBe(true);
        }, { timeout: 5_000 });

        const tokenRequest = recordedRequests.find((r) => r.url.endsWith('/.oidc/token'));
        expect(tokenRequest).toBeDefined();
        expect(tokenRequest?.headers.authorization?.startsWith('Basic ')).toBe(true);
        expect(tokenRequest?.headers.dpop).toBeUndefined();

        const syncRequest = recordedRequests.find((r) => r.url === `${cloudOrigin}/api/host-sessions/sync`);
        expect(syncRequest?.headers.authorization).toBe(`Bearer ${issuedAccessToken}`);
        expect(syncRequest?.headers['x-xpod-pod-url']).toBe(podUrl);

        const continueRequest = recordedRequests.find((r) => r.url.startsWith(`${cloudOrigin}/api/host-sessions/device/jobs/next`));
        expect(continueRequest?.headers.authorization).toBe(`Bearer ${issuedAccessToken}`);
        expect(continueRequest?.headers['x-xpod-pod-url']).toBe(podUrl);

        const rawStatus = readFileSync(path.join(dataDir, HEADLESS_RUNNER_STATUS_FILENAME), 'utf8');
        expect(rawStatus).not.toContain(staleNodeToken);
        expect(rawStatus).not.toContain(clientSecret);
        expect(rawStatus).not.toContain(issuedAccessToken);
      } finally {
        await runner.stop();
      }

      // Also verify persisted local setup state from a different cloudApiUrl does not mask CLI login.
      const staleSetupDir = path.join(root, 'stale-local-setup');
      await mkdir(staleSetupDir, { recursive: true });
      await writeFile(
        path.join(staleSetupDir, '.xpod-cloud-registration.json'),
        JSON.stringify({
          local: {
            nodeId: 'stale-desktop-node',
            nodeToken: staleNodeToken,
            publicUrl: 'https://stale-desktop.example.test/',
            cloudApiUrl: 'https://other-cloud.example.test/',
          },
        }),
      );
      const staleSetupRequests: Array<{ url: string; authorization?: string; podUrl?: string }> = [];
      const runnerWithStaleSetup = await startHeadlessRunner({
        dataDir: staleSetupDir,
        cloudUrl: cloudOrigin,
        pollIntervalMs: 0,
        hostSessionSyncIntervalMs: 60_000,
        hostSessionRegistry: createSingleSessionRegistry(),
        initializeLogger: false,
        fetch: (async (input, init) => {
          const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
          const headers = new Headers(init?.headers);
          staleSetupRequests.push({
            url,
            authorization: headers.get('authorization') ?? undefined,
            podUrl: headers.get('x-xpod-pod-url') ?? undefined,
          });
          if (url.endsWith('/.oidc/token')) {
            return new Response(JSON.stringify({
              access_token: issuedAccessToken,
              token_type: 'Bearer',
              expires_in: 300,
            }), { status: 200, headers: { 'Content-Type': 'application/json' } });
          }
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
        expect(runnerWithStaleSetup.status().pairingActive).toBe(false);
        await vi.waitFor(() => {
          expect(staleSetupRequests.some((r) => r.url === `${cloudOrigin}/api/host-sessions/sync`)).toBe(true);
          expect(staleSetupRequests.some((r) => r.url.startsWith(`${cloudOrigin}/api/host-sessions/device/jobs/next`))).toBe(true);
        }, { timeout: 5_000 });
        expect(staleSetupRequests.find((r) => r.url === `${cloudOrigin}/api/host-sessions/sync`)?.authorization).toBe(
          `Bearer ${issuedAccessToken}`,
        );
        expect(staleSetupRequests.find((r) => r.url.startsWith(`${cloudOrigin}/api/host-sessions/device/jobs/next`))?.authorization).toBe(
          `Bearer ${issuedAccessToken}`,
        );
      } finally {
        await runnerWithStaleSetup.stop();
      }
    });
  });

  it('keeps nodeToken auth when no CLI login exists, and prefers nodeToken when pairing is active for the same cloud', async () => {
    const root = await makeTempDir('node-token-only');
    const dataDir = path.join(root, 'runner-state');
    const emptySolidHome = path.join(root, 'empty-solid-home');
    const pairedSolidHome = path.join(root, 'paired-solid-home');
    const cloudOrigin = 'https://cloud.example.test';
    const nodeToken = 'fixture-only-node-token';
    const recordedRequests: Array<{ url: string; authorization?: string }> = [];

    await withSolidHome(emptySolidHome, async () => {
      const runner = await startHeadlessRunner({
        dataDir,
        deviceId: 'runner-node-only',
        cloudUrl: cloudOrigin,
        nodeToken,
        pollIntervalMs: 0,
        hostSessionSyncIntervalMs: 60_000,
        hostSessionRegistry: createSingleSessionRegistry(),
        initializeLogger: false,
        fetch: (async (input, init) => {
          const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
          const headers = new Headers(init?.headers);
          recordedRequests.push({
            url,
            authorization: headers.get('authorization') ?? undefined,
          });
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
          expect(recordedRequests.some((r) => r.url === `${cloudOrigin}/api/host-sessions/sync`)).toBe(true);
          expect(recordedRequests.some((r) => r.url.startsWith(`${cloudOrigin}/api/host-sessions/device/jobs/next`))).toBe(true);
        }, { timeout: 5_000 });

        const syncRequest = recordedRequests.find((r) => r.url === `${cloudOrigin}/api/host-sessions/sync`);
        const continueRequest = recordedRequests.find((r) => r.url.startsWith(`${cloudOrigin}/api/host-sessions/device/jobs/next`));
        expect(syncRequest?.authorization).toBe(`XpodNode runner-node-only:${nodeToken}`);
        expect(continueRequest?.authorization).toBe(`XpodNode runner-node-only:${nodeToken}`);
      } finally {
        await runner.stop();
      }
    });

    // When pairing IS active for this cloudUrl, nodeToken stays preferred even if CLI login is present.
    const pairedRequests: Array<{ url: string; authorization?: string }> = [];
    await withSolidHome(pairedSolidHome, async () => {
      saveCredentials({
        url: `${cloudOrigin}/`,
        webId: `${cloudOrigin}/alice/profile/card#me`,
        podUrl: `${cloudOrigin}/alice/`,
        authType: 'client_credentials',
        secrets: {
          clientId: 'fixture-paired-cli-client',
          clientSecret: 'fixture-paired-cli-secret',
        },
      });

      const pairedRunner = await startHeadlessRunner({
        dataDir: path.join(root, 'paired-state'),
        deviceId: 'runner-paired-node',
        cloudUrl: cloudOrigin,
        nodeToken,
        publicUrl: 'https://runner.example.test',
        pollIntervalMs: 0,
        hostSessionSyncIntervalMs: 60_000,
        hostSessionRegistry: createSingleSessionRegistry(),
        initializeLogger: false,
        fetch: (async (input, init) => {
          const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
          const headers = new Headers(init?.headers);
          pairedRequests.push({
            url,
            authorization: headers.get('authorization') ?? undefined,
          });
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
        expect(pairedRunner.status().pairingActive).toBe(true);
        await vi.waitFor(() => {
          expect(pairedRequests.some((r) => r.url === `${cloudOrigin}/api/host-sessions/sync`)).toBe(true);
          expect(pairedRequests.some((r) => r.url.startsWith(`${cloudOrigin}/api/host-sessions/device/jobs/next`))).toBe(true);
        }, { timeout: 5_000 });

        const syncRequest = pairedRequests.find((r) => r.url === `${cloudOrigin}/api/host-sessions/sync`);
        const continueRequest = pairedRequests.find((r) => r.url.startsWith(`${cloudOrigin}/api/host-sessions/device/jobs/next`));
        expect(syncRequest?.authorization).toBe(`XpodNode runner-paired-node:${nodeToken}`);
        expect(continueRequest?.authorization).toBe(`XpodNode runner-paired-node:${nodeToken}`);
      } finally {
        await pairedRunner.stop();
      }
    });
  });

  it('logs concise count-only info summaries on sync success and throttled sanitized warns on errors', async () => {
    const root = await makeTempDir('sync-logging');
    const solidHome = path.join(root, 'empty-solid-home');
    const cloudOrigin = 'https://cloud.example.test';
    const privateTitle = 'SECRET-SESSION-TITLE-DO-NOT-LOG';
    const privateContent = 'SECRET-MESSAGE-BODY-DO-NOT-LOG';

    await withSolidHome(solidHome, async () => {
      // 1. Success path: logs concise info summary with counts only and never repeats for idle cycles.
      const successEntries: CapturedLogEntry[] = [];
      resetInternalLoggerFactory();
      setGlobalLoggerFactory({ createLogger: () => new CapturingLogger(successEntries) });
      let syncCalls = 0;
      const successRunner = await startHeadlessRunner({
        dataDir: path.join(root, 'ok'),
        deviceId: 'runner-log-ok',
        cloudUrl: cloudOrigin,
        nodeToken: 'fixture-node-token',
        pollIntervalMs: 0,
        hostSessionSyncIntervalMs: 20,
        hostSessionRegistry: createSingleSessionRegistry(privateTitle, privateContent),
        initializeLogger: false,
        fetch: (async (input, init) => {
          const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
          if (url.includes('/api/host-sessions/sync')) {
            syncCalls += 1;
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
          expect(successEntries.some((e) => e.level === 'info' && e.message.includes('host session sync complete'))).toBe(true);
        }, { timeout: 5_000 });
        // Give the 20ms interval time to run at least one idle unchanged cycle.
        await new Promise((resolve) => setTimeout(resolve, 80));

        const syncInfoLogs = successEntries.filter(
          (e) => e.level === 'info' && e.message.includes('host session sync complete'),
        );
        expect(syncInfoLogs).toHaveLength(1);
        expect(syncInfoLogs[0]?.message).toContain('scanned=1');
        expect(syncInfoLogs[0]?.message).toContain('uploaded=1');
        expect(syncInfoLogs[0]?.message).toContain('skipped=0');
        expect(syncCalls).toBe(1);

        const allText = successEntries.map((e) => e.message).join('\n');
        expect(allText).not.toContain(privateTitle);
        expect(allText).not.toContain(privateContent);
      } finally {
        await successRunner.stop();
        resetInternalLoggerFactory();
      }

      // 2. Error path: logs sanitized warn for sync 401 and continue worker failure, throttled on repeats.
      const errorEntries: CapturedLogEntry[] = [];
      resetInternalLoggerFactory();
      setGlobalLoggerFactory({ createLogger: () => new CapturingLogger(errorEntries) });
      const leakedBearer = 'secret-bearer-token-xyz123';
      const leakedNode = 'secret-node-token-abc456';
      const leakedSecret = 'secret-client-secret-def789';
      let syncAttempts = 0;

      const errorRunner = await startHeadlessRunner({
        dataDir: path.join(root, 'err'),
        deviceId: 'runner-log-err',
        cloudUrl: cloudOrigin,
        nodeToken: 'fixture-node-token',
        pollIntervalMs: 0,
        hostSessionSyncIntervalMs: 10,
        hostSessionRegistry: createSingleSessionRegistry(privateTitle, privateContent),
        initializeLogger: false,
        fetch: (async (input) => {
          const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
          if (url.includes('/api/host-sessions/sync')) {
            syncAttempts += 1;
            return new Response(JSON.stringify({ error: 'Authentication required' }), { status: 401 });
          }
          if (url.includes('/api/host-sessions/device/jobs/next')) {
            throw new Error(
              `upstream failed Bearer ${leakedBearer} XpodNode dev:${leakedNode} clientSecret=${leakedSecret}`,
            );
          }
          return new Response('ok', { status: 200 });
        }) as typeof fetch,
      });

      try {
        await vi.waitFor(() => {
          expect(errorEntries.some((e) => e.level === 'warn' && e.message.includes('HTTP 401'))).toBe(true);
          expect(errorEntries.some((e) => e.level === 'warn' && e.message.includes('Host session worker poll failed'))).toBe(true);
        }, { timeout: 5_000 });

        expect(syncAttempts).toBeGreaterThanOrEqual(1);
        const warn401 = errorEntries.filter((e) => e.level === 'warn' && e.message.includes('HTTP 401'));
        expect(warn401).toHaveLength(1);
        const warnWorker = errorEntries.filter((e) => e.level === 'warn' && e.message.includes('Host session worker poll failed'));
        expect(warnWorker).toHaveLength(1);
        expect(warnWorker[0]?.message).toContain('[redacted]');

        const allErrorLogs = errorEntries.map((e) => e.message).join('\n');
        expect(allErrorLogs).not.toContain(leakedBearer);
        expect(allErrorLogs).not.toContain(leakedNode);
        expect(allErrorLogs).not.toContain(leakedSecret);
        expect(allErrorLogs).not.toContain(privateTitle);
        expect(allErrorLogs).not.toContain(privateContent);
      } finally {
        await errorRunner.stop();
        resetInternalLoggerFactory();
      }
    });
  });
});
