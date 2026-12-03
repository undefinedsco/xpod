import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import type { ApiContainerConfig } from '../../src/api/container';
import { localPiStorageRoot } from '../../src/api/runs/createInstalledLocalPiExecution';
import { DEVICE_PAIRING_REQUESTS_PATH } from '../../src/api/runs/RunDevicePairing';
import { startApiService, type ApiServiceHandle } from '../../src/api/runtime';

/**
 * A managed Local mini without any reviewed ACP installation is still a Pi
 * executor: it must hold its Cloud binding authority for the whole service
 * lifetime and reconcile its own authenticated node pairings. Cloud is a
 * disposable loopback fixture; every other origin is refused.
 */
it('keeps the managed authority and confirms its own authenticated node pairings without ACP', async () => {
  const fixtureRoot = path.resolve('.test-data', 'managed-pi-runtime');
  await mkdir(fixtureRoot, { recursive: true });
  const group = await mkdtemp(path.join(fixtureRoot, 'fixture-'));
  const servedRoot = path.join(group, 'served');
  const databaseUrl = `sqlite:${path.join(group, 'identity.sqlite')}`;
  const issuer = 'https://pi-only-mini.fixture.invalid/';
  const deviceId = 'pi-only-mini';
  await mkdir(servedRoot, { mode: 0o700, recursive: true });
  const storageRoot = localPiStorageRoot(databaseUrl, servedRoot);
  expect(storageRoot).toBeDefined();
  const origin = new URL(issuer).origin;

  let pairingReads = 0;
  let confirmations = 0;
  let blocked = 0;
  type Pairing = {
    id: string; deviceId: string; origin: string; confirmed: boolean;
    webId: string; podIri: string; expiresAt?: number;
  };
  let pending: Pairing[] = [];
  let confirmed: Pairing[] = [];
  const originalFetch = globalThis.fetch;
  const cloud: Server = createServer((request, response) => {
    const url = new URL(request.url ?? '/', 'http://fixture.invalid');
    // The already configured node authenticates as itself; a pairing record never
    // grants authority and mints no credential.
    if (request.headers.authorization !== `XpodNode ${deviceId}:node-token-fixture`) {
      response.writeHead(401).end();
      return;
    }
    if (url.pathname === DEVICE_PAIRING_REQUESTS_PATH) {
      pairingReads += 1;
      response.writeHead(200, { 'content-type': 'application/json' })
        .end(JSON.stringify({ pairings: pending, confirmed }));
      return;
    }
    const match = /^\/v1\/runs\/device-pairing-requests\/([^/]+)\/confirm$/u.exec(url.pathname);
    if (request.method === 'POST' && match) {
      const pair = pending.find(candidate => candidate.id === match[1]);
      if (!pair) {
        response.writeHead(404).end();
        return;
      }
      pending = pending.filter(candidate => candidate !== pair);
      confirmed = [...confirmed, { ...pair, confirmed: true, expiresAt: undefined }];
      confirmations += 1;
      response.writeHead(204).end();
      return;
    }
    response.writeHead(404).end();
  });
  cloud.listen(0, '127.0.0.1');
  await once(cloud, 'listening');
  const bound = cloud.address();
  if (!bound || typeof bound === 'string') throw new Error('Missing fixture Cloud address');
  const cloudOrigin = `http://127.0.0.1:${bound.port}`;
  globalThis.fetch = (async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.origin === cloudOrigin || url.protocol === 'data:') return await originalFetch(input, init);
    blocked += 1;
    return new Response(null, { status: 404 });
  }) as typeof fetch;

  let api: ApiServiceHandle | undefined;
  let competitor: Awaited<ReturnType<typeof import('../../src/api/runs/ManagedRunPodBindings')['openManagedRunPodAuthority']>> | undefined;
  const { openManagedRunPodAuthority } = await import('../../src/api/runs/ManagedRunPodBindings');
  const openCompetitor = () => openManagedRunPodAuthority({
    storageRoot: storageRoot!, deviceId, cloudApiEndpoint: `${cloudOrigin}/`,
    origin, local: async () => undefined,
  });
  try {
    api = await startApiService({
      initializeLogger: false,
      config: {
        edition: 'local', authMode: 'acp', host: '127.0.0.1', port: 0, corsOrigins: [],
        databaseUrl, nodeId: deviceId, nodeToken: 'node-token-fixture',
        publicUrl: issuer, solidBaseUrl: 'http://127.0.0.1:1/', cssTokenEndpoint: `${issuer}.oidc/token`,
        oidcIssuer: `${cloudOrigin}/`, cloudApiEndpoint: `${cloudOrigin}/`, solidRootFilePath: servedRoot,
        inngest: { enabled: false },
      } as ApiContainerConfig,
    });
    // No reviewed ACP installation was configured, yet the managed authority is
    // live: it is not closed or released while the API keeps serving.
    expect(api.config.localAcpInstallation).toBeUndefined();
    expect(api.config.managedRunPodAuthority).toBeDefined();
    await expect(openCompetitor()).rejects.toThrow(/owned by another writer/u);

    const pi = api.container.resolve('installedLocalRunExecution');
    expect(pi?.approvesRemotePairing).toBeDefined();
    expect(pi?.receiver?.checkPiContinuation).toBeDefined();
    await vi.waitFor(() => expect(pairingReads).toBeGreaterThan(0), { timeout: 10_000, interval: 50 });

    const webId = `${cloudOrigin}/owner/profile/card#me`;
    const podIri = `${cloudOrigin}/owner/`;
    const pairing: Pairing = { id: randomUUID(), deviceId, origin, confirmed: false, webId, podIri };
    pending = [pairing];
    // A pairing record alone never becomes local authority: this installation has
    // no active grant for that owner, so it refuses to confirm it.
    expect(await pi!.approvesRemotePairing!({ webId, podIri, deviceId }, new AbortController().signal)).toBe(false);
    // The same refusal holds for another owner, another Pod and another device.
    expect(await pi!.approvesRemotePairing!({ webId: `${cloudOrigin}/other/card#me`, podIri, deviceId },
      new AbortController().signal)).toBe(false);
    expect(await pi!.approvesRemotePairing!({ webId, podIri: `${cloudOrigin}/other/`, deviceId },
      new AbortController().signal)).toBe(false);
    expect(await pi!.approvesRemotePairing!({ webId, podIri, deviceId: 'another-device' },
      new AbortController().signal)).toBe(false);

    // The owner's own explicit task grant is what lets the receiving installation
    // approve. No token, model or invocation key is created by pairing.
    const grants = api.container.resolve('taskCredentialStore');
    expect(grants).toBeDefined();
    await grants!.grant({
      ownerWebId: webId, issuer: 'http://127.0.0.1:1/',
      clientId: 'fixture-client', clientSecret: 'fixture-only-secret', status: 'active',
    });
    await vi.waitFor(() => expect(confirmations).toBe(1), { timeout: 20_000, interval: 50 });

    // The confirmed snapshot Cloud returns is the only thing that admits the exact
    // owner/Pod scope for new work; nothing was remembered from the request itself.
    await vi.waitFor(async () => {
      expect(await api!.config.managedRunPodAuthority!.resolveAdmission(webId, podIri)).toBe(podIri);
    }, { timeout: 20_000, interval: 50 });
    expect(await pi!.receiver!.podBaseUrlResolver(webId, podIri)).toBe(podIri);
    const resolveHostedPod = api.container.resolve('aiConnectionsPodBaseUrlResolver');
    expect(await resolveHostedPod(webId, podIri)).toBeUndefined();
    expect(await resolveHostedPod.ownedPodUrls?.(webId)).toEqual([]);
    const gatewayCredentials = api.container.resolve('gatewayCredentialStore');
    const ownerAccess = api.container.resolve('ownerPodAccess');
    const listCredentials = (owner: string, root?: string) => gatewayCredentials.listCredentials({
      webId: owner, deployment: 'local', auth: { type: 'solid', webId: owner, authorizedPodUrl: root },
    });
    const expectUnboundModelPod = async (owner: string, root?: string) => {
      const access = vi.spyOn(ownerAccess, 'getPodFetch').mockResolvedValue(undefined);
      try {
        await expect(listCredentials(owner, root)).rejects.toThrow('service_access_missing');
        expect(access).not.toHaveBeenCalled();
      } finally {
        access.mockRestore();
      }
    };
    const access = vi.spyOn(ownerAccess, 'getPodFetch').mockResolvedValue(undefined);
    try {
      await expect(listCredentials(webId, podIri)).rejects.toThrow('pod_interface_key_missing');
      expect(access).toHaveBeenCalledWith(webId, expect.objectContaining({ podBaseUrl: podIri }));
    } finally {
      access.mockRestore();
    }
    await expectUnboundModelPod(webId);
    await expectUnboundModelPod(`${cloudOrigin}/other/card#me`, podIri);
    await expectUnboundModelPod(webId, `${cloudOrigin}/other/`);
    expect(await api!.config.managedRunPodAuthority!.resolveAdmission(`${cloudOrigin}/other/card#me`, podIri))
      .toBeUndefined();
    expect(await api!.config.managedRunPodAuthority!.resolveAdmission(webId, `${cloudOrigin}/other/`)).toBeUndefined();
    expect(blocked).toBeGreaterThanOrEqual(0);

    const devices = api.container.resolve('installedTaskDevices')!;
    const event = { id: 'managed-pi-replay', eventName: 'fixture.replay', at: Math.floor(Date.now() / 1000) };
    const ownerContext = { auth: { type: 'solid' as const, webId, authorizedPodUrl: podIri } };
    const staged = await devices.stageTaskEvent(event, ownerContext);
    expect(staged.confirmed).toBe(false);
    const scheduler = api.container.resolve('inngestTaskScheduler');
    const replay = vi.spyOn(scheduler, 'materializeEventTasks')
      .mockRejectedValueOnce(new Error('Fixture interrupted the first replay'))
      .mockImplementation(async input => {
        expect(input.reference).toEqual(staged.reference);
        expect(input.context.auth).toMatchObject({ webId, authorizedPodUrl: podIri, viaApiKey: true });
        const pendingEvent = await devices.readStagedEvent(input.eventName, staged.reference, input.context);
        expect(pendingEvent.confirmed).toBe(false);
        pendingEvent.confirm();
        return [];
      });
    await vi.waitFor(async () => {
      expect((await devices.readStagedEvent(event.eventName, staged.reference, ownerContext)).confirmed).toBe(true);
    }, { timeout: 35_000, interval: 100 });
    expect(replay).toHaveBeenCalledTimes(2);

    confirmed = [];
    await vi.waitFor(async () => {
      await expectUnboundModelPod(webId, podIri);
    }, { timeout: 20_000, interval: 50 });

    await api.stop();
    api = undefined;
    // Stopping releases the single-writer lease, so the next process can open it.
    competitor = await openCompetitor();
    competitor.update([]);
    expect(await competitor.resolveAdmission(webId, podIri)).toBeUndefined();
  } finally {
    globalThis.fetch = originalFetch;
    await competitor?.close();
    await api?.stop();
    cloud.close();
    cloud.closeAllConnections();
    await once(cloud, 'close');
    await rm(group, { recursive: true, force: true });
  }
}, 180_000);
