import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { ApiServer } from '../../src/api/ApiServer';
import { createOwnerPodBaseUrlResolver } from '../../src/api/ai-gateway/pod/PodBaseUrlResolver';
import { NodeTokenAuthenticator } from '../../src/api/auth/NodeTokenAuthenticator';
import { registerLocalRunDeliveryRoute } from '../../src/api/handlers/LocalRunDeliveryHandler';
import { LocalAcpRunDevice } from '../../src/api/runs/LocalAcpRunDevice';
import { LOCAL_RUN_DELIVERY_PATH } from '../../src/api/runs/LocalRunDelivery';
import { createCloudPairedTaskDeviceLister, registerRunDevicePairingRoutes } from '../../src/api/handlers/RunDevicePairingHandler';
import { AuthMiddleware } from '../../src/api/middleware/AuthMiddleware';
import { ManagedRunPodBindings, openManagedRunPodAuthority } from '../../src/api/runs/ManagedRunPodBindings';
import { getSqliteRuntime } from '../../src/storage/SqliteRuntime';
import { createRunDevicePairingReconciler, DEVICE_PAIRING_REQUESTS_PATH } from '../../src/api/runs/RunDevicePairing';
import { closeAllIdentityConnections } from '../../src/identity/drizzle/db';
import type { EdgeNodeRepository } from '../../src/identity/drizzle/EdgeNodeRepository';
import { RunDevicePairingRepository } from '../../src/identity/drizzle/RunDevicePairingRepository';

const owner = 'https://id.example.test/owner#me';
const other = 'https://id.example.test/other#me';
const cloudPod = 'https://pod.example.test/owner/';
const otherPod = 'https://pod.example.test/other/';
const secondPod = 'https://pod.example.test/second/';
const deviceId = 'mini';
const nodeOrigin = 'https://mini.example.test';
const nodeToken = 'fixture-device-token';
const scope = { webId: owner, podIri: cloudPod, deviceId };

it('requires the selected Pod owner and the registered device to confirm the same current pairing', async () => {
  const root = path.resolve('.test-data/run-device-pairing');
  await mkdir(root, { recursive: true });
  const directory = await mkdtemp(path.join(root, 'fixture-'));
  let now = 1_800_000_000_000;
  const cacheDatabase = getSqliteRuntime().openDatabase(path.join(directory, 'device.sqlite'));
  const cache = new ManagedRunPodBindings(cacheDatabase, 'fixture-managed-device', () => now);
  const store = new RunDevicePairingRepository(`sqlite:${path.join(directory, 'identity.sqlite')}`, () => now);
  const ownerPods = new Map([[owner, [cloudPod, secondPod]], [other, [otherPod]]]);
  const resolvePod = createOwnerPodBaseUrlResolver({
    findByWebId: async () => undefined,
    findAllByWebId: async webId => (ownerPods.get(webId) ?? []).map(baseUrl => ({
      podId: baseUrl, accountId: webId, webId, baseUrl,
    })),
  }, 'unique');
  let deviceOrigin = nodeOrigin;
  const nodeAuth = new NodeTokenAuthenticator({
    repository: {
      getNodeSecret: async (id: string) => id === deviceId || id === 'other-node' ? { tokenHash: id } : undefined,
      matchesToken: (hash: string, token: string) => token === (hash === deviceId ? nodeToken : 'other-fixture-token'),
    } as EdgeNodeRepository,
  });
  const openApi = () => new ApiServer({
    host: '127.0.0.1', port: 0,
    authMiddleware: new AuthMiddleware({
      authenticator: {
        canAuthenticate: request => request.headers.authorization?.startsWith('Bearer fixture-') ?? false,
        authenticate: async request => ({
          success: true,
          context: { type: 'solid', webId: request.headers.authorization === 'Bearer fixture-owner' ? owner : other },
        }),
      },
    }),
  });
  const server = openApi();
  const nativeServer = openApi();
  let native: LocalAcpRunDevice | undefined;
  registerRunDevicePairingRoutes(server, {
    store, nodeAuth, resolvePod,
    ownedDeviceIds: async webId => webId === owner ? [deviceId, 'foreign-node'] : [],
    getDevice: async id => {
      if (id === deviceId) return { nodeId: id, publicUrl: deviceOrigin, displayName: 'Mini' };
      if (id === 'other-node') return { nodeId: id, publicUrl: 'https://other-device.example.test' };
    },
  });
  try {
    const start = vi.fn(async function* () { yield { type: 'text' as const, text: 'local native result' }; });
    let localReview = false;
    native = await LocalAcpRunDevice.open({
      storageDir: path.join(directory, 'native-acp'), scope,
      registry: { hasProbedRuntime: () => true, start },
      resolveContext: async () => cache.resolveKnown(owner, cloudPod) ? { userId: owner } : undefined,
      verifyExecution: async () => localReview,
      syncNextProjection: async () => false,
    });
    registerLocalRunDeliveryRoute(nativeServer, {
      podBaseUrlResolver: async () => undefined, // This mini does not host the Cloud Pod.
      resolveNativeAcpPod: async (webId, root) => cache.resolveAdmission(webId, root),
      resolveDevice: async () => undefined,
      resolveAcpDevice: async candidate => candidate.deviceId === deviceId && native
        ? { accept: native.acceptAuthorized.bind(native) } : undefined,
    });
    await nativeServer.start();
    const nativeAddress = nativeServer.address();
    if (!nativeAddress || typeof nativeAddress === 'string') throw new Error('Missing native receiver address');
    const envelope = {
      requestId: 'managed-device-request', runId: 'task/demo/2026/11/25/runs.ttl#run_managed_scope',
      targetDeviceId: deviceId, body: 'private input retained by the device',
      projection: {
        workspace: `${cloudPod}project/`, runner: 'acp:claude',
        thread: `${cloudPod}.data/task/demo/index.ttl#thread`, createdAt: 1,
      },
    };
    const deliver = (input = envelope, as = 'owner') => fetch(`http://127.0.0.1:${nativeAddress.port}${LOCAL_RUN_DELIVERY_PATH}`, {
      method: 'POST', body: JSON.stringify(input),
      headers: { Authorization: `Bearer fixture-${as}`, 'X-Xpod-Pod-Url': cloudPod, 'Content-Type': 'application/json' },
    });
    await server.start();
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Missing fixture address');
    const cloudApiEndpoint = `http://127.0.0.1:${address.port}`;
    const ask = (init: RequestInit = {}, pod = cloudPod, as = 'owner', suffix = '') => fetch(
      `${cloudApiEndpoint}/v1/runs/device-pairings${suffix}`,
      {
        ...init,
        headers: { Authorization: `Bearer fixture-${as}`, 'X-Xpod-Pod-Url': pod, 'Content-Type': 'application/json' },
      },
    );
    const request = (body: object) => ({ method: 'POST', body: JSON.stringify(body) });
    const fromDevice = (id: string, token: string, suffix = '', method = 'GET') =>
      fetch(`${cloudApiEndpoint}${DEVICE_PAIRING_REQUESTS_PATH}${suffix}`, {
        method, headers: { Authorization: `XpodNode ${id}:${token}` },
      });
    const expectStatus = async (response: Promise<Response>, status: number) => {
      const actual = await response;
      expect(actual.status).toBe(status);
      await actual.arrayBuffer();
    };
    await expectStatus(deliver(), 403);
    await expectStatus(ask(request({ deviceId }), otherPod), 403);
    await expectStatus(ask(request({ deviceId }), otherPod, 'other'), 403);
    await expectStatus(ask(request({ deviceId: 'other-node' })), 403);
    await expectStatus(ask(request({ deviceId, origin: 'https://untrusted.example.test' })), 400);

    const candidates = [{ deviceId, label: 'Mini' }];
    expect(await (await ask()).json()).toEqual({ pairings: [], candidates });
    const pendingResponse = await ask(request({ deviceId }));
    expect(pendingResponse.status).toBe(200);
    const { pairing } = await pendingResponse.json();
    expect(pairing).toEqual({ id: expect.any(String), deviceId, label: 'Mini', confirmed: false, expiresAt: now + 600_000 });
    expect(await (await ask(request({ deviceId }))).json()).toEqual({ pairing });
    expect(await (await ask({}, secondPod)).json()).toEqual({ pairings: [], candidates });
    expect(await (await ask({}, otherPod, 'other')).json()).toEqual({ pairings: [], candidates: [] });
    await expectStatus(fromDevice(deviceId, 'wrong-fixture-token'), 401);
    const confirmPath = `/${pairing.id}/confirm`;
    await expectStatus(fromDevice('other-node', 'other-fixture-token', confirmPath, 'POST'), 404);
    expect(await (await fromDevice('other-node', 'other-fixture-token')).json()).toEqual({ pairings: [], confirmed: [] });

    const verify = vi.fn().mockResolvedValue(false);
    const config = { deviceId, cloudApiEndpoint, publicUrl: nodeOrigin, nodeToken };
    const reconcile = createRunDevicePairingReconciler(config, verify, fetch, bindings => cache.update(bindings))!;
    const signal = new AbortController().signal;
    await reconcile(signal);
    expect(verify).toHaveBeenCalledWith(scope, expect.any(AbortSignal));
    expect(await (await ask()).json()).toEqual({ pairings: [pairing], candidates: [] });
    expect(cache.resolveKnown(owner, cloudPod)).toBeUndefined();
    verify.mockResolvedValue(true);
    await reconcile(signal);
    const confirmed = { id: pairing.id, label: 'Mini', deviceId, confirmed: true, origin: nodeOrigin };
    expect(await (await ask()).json()).toEqual({ pairings: [confirmed], candidates: [] });
    expect(cache.resolveAdmission(owner, cloudPod)).toBeUndefined();
    await reconcile(signal);
    expect(cache.resolveAdmission(owner, cloudPod)).toBe(cloudPod);
    expect(cache.resolveAdmission(owner, secondPod)).toBeUndefined();
    expect(cache.resolveKnown(other, cloudPod)).toBeUndefined();
    const restarted = new ManagedRunPodBindings(cacheDatabase, 'fixture-managed-device', () => now);
    expect(restarted.resolveKnown(owner, cloudPod)).toBe(cloudPod);
    expect(restarted.resolveAdmission(owner, cloudPod)).toBeUndefined();
    expect(new ManagedRunPodBindings(cacheDatabase, 'different-deployment').resolveKnown(owner, cloudPod)).toBeUndefined();
    await expectStatus(deliver(envelope, 'other'), 403);
    await expectStatus(deliver({ ...envelope, projection: { ...envelope.projection, runner: 'pi:pi' } }), 403);
    await expectStatus(deliver(), 409);
    localReview = true;
    const accepted = await deliver();
    expect(accepted.status).toBe(200);
    const receipt = await accepted.json();
    expect(receipt).toMatchObject({ requestId: envelope.requestId, runId: envelope.runId, targetDeviceId: deviceId });
    expect(await (await deliver()).json()).toEqual(receipt);
    await vi.waitFor(() => expect(start).toHaveBeenCalledOnce());
    expect(start).toHaveBeenCalledWith(expect.objectContaining({ prompt: envelope.body }));
    now += 60_000;
    await expectStatus(deliver({ ...envelope, requestId: 'expired-authority' }), 403);
    expect(cache.resolveKnown(owner, cloudPod)).toBe(cloudPod);
    expect(cache.resolveAdmission(owner, cloudPod)).toBeUndefined();
    await expectStatus(fromDevice(deviceId, nodeToken, confirmPath, 'POST'), 204);

    await expectStatus(ask({ method: 'DELETE' }, secondPod, 'owner', `/${pairing.id}`), 204);
    expect(await (await ask()).json()).toEqual({ pairings: [confirmed], candidates: [] });
    deviceOrigin = 'https://mini-replaced.example.test';
    expect(await (await ask()).json()).toEqual({
      pairings: [{ id: pairing.id, deviceId, confirmed: false, needsRepair: true }], candidates: [],
    });
    await expectStatus(fromDevice(deviceId, nodeToken, confirmPath, 'POST'), 404);
    await expectStatus(ask(request({ deviceId })), 409);
    await expectStatus(ask({ method: 'DELETE' }, cloudPod, 'owner', `/${pairing.id}`), 204);
    await expectStatus(fromDevice(deviceId, nodeToken, confirmPath, 'POST'), 404);
    await reconcile(signal);
    expect(cache.resolveKnown(owner, cloudPod)).toBeUndefined();

    const renewed = (await (await ask(request({ deviceId }))).json()).pairing;
    expect(renewed.id).not.toBe(pairing.id);
    now += 600_000;
    await expectStatus(fromDevice(deviceId, nodeToken, `/${renewed.id}/confirm`, 'POST'), 404);
    expect(await (await ask()).json()).toEqual({ pairings: [], candidates });
    const fresh = (await (await ask(request({ deviceId }))).json()).pairing;
    expect(fresh.id).not.toBe(renewed.id);
    verify.mockClear();
    await reconcile(signal);
    expect(verify).not.toHaveBeenCalled();
    expect(await (await ask()).json()).toEqual({ pairings: [fresh], candidates: [] });

    const currentDevice = createRunDevicePairingReconciler({ ...config, publicUrl: deviceOrigin }, verify)!;
    ownerPods.set(owner, [secondPod]);
    await currentDevice(signal);
    expect(verify).not.toHaveBeenCalled();
    await expectStatus(fromDevice(deviceId, nodeToken, `/${fresh.id}/confirm`, 'POST'), 404);
  } finally {
    await nativeServer.stop();
    await native?.close();
    await server.stop();
    cacheDatabase.close();
    await closeAllIdentityConnections();
    await rm(directory, { recursive: true, force: true });
  }
});

it('retains confirmed ownership across a writer restart and waits for a fresh snapshot before admission', async () => {
  const root = path.resolve('.test-data/run-device-pairing');
  await mkdir(root, { recursive: true });
  const directory = await mkdtemp(path.join(root, 'authority-writer-'));
  const settings = {
    storageRoot: directory, deviceId, origin: nodeOrigin, cloudApiEndpoint: 'https://cloud.example.test',
    local: async () => undefined,
  };
  let authority: Awaited<ReturnType<typeof openManagedRunPodAuthority>> | undefined;
  try {
    authority = await openManagedRunPodAuthority(settings);
    authority.update([{ id: 'persisted-cloud-pairing', webId: owner, podIri: cloudPod }]);
    expect(await authority.resolveAdmission(owner, cloudPod)).toBe(cloudPod);
    await expect(openManagedRunPodAuthority(settings)).rejects.toThrow(/owned by another writer/u);
    await authority.close();
    authority = await openManagedRunPodAuthority(settings);
    expect(await authority.resolveKnown(owner, cloudPod)).toBe(cloudPod);
    expect(await authority.resolveAdmission(owner, cloudPod)).toBeUndefined();
    authority.update([]);
    expect(await authority.resolveKnown(owner, cloudPod)).toBeUndefined();
  } finally {
    await authority?.close();
    await rm(directory, { recursive: true, force: true });
  }
});

it('lists Cloud paired task devices and candidates with strict owner scope checks', async () => {
  const seenAt = new Date('2026-12-26T18:00:00.000Z');
  const listDevices = createCloudPairedTaskDeviceLister({
    store: {
      list: async () => [
        { id: 'pair-1', webId: owner, podIri: cloudPod, deviceId: deviceId, origin: nodeOrigin, expiresAt: 2000, confirmed: true },
        { id: 'pair-2', webId: owner, podIri: cloudPod, deviceId: 'stale-node', origin: 'https://old.example.test', expiresAt: 2000, confirmed: true },
      ],
    },
    resolvePod: createOwnerPodBaseUrlResolver({
      findByWebId: async () => undefined,
      findAllByWebId: async webId => webId === owner ? [{ podId: cloudPod, accountId: owner, webId, baseUrl: cloudPod }] : [],
    }, 'unique'),
    ownedDeviceIds: async webId => webId === owner ? [deviceId, 'stale-node', 'cand-node'] : [],
    getDevice: async id => {
      if (id === deviceId) return { nodeId: id, publicUrl: nodeOrigin, displayName: 'Mini', lastSeen: seenAt };
      if (id === 'stale-node') return { nodeId: id, publicUrl: 'https://new.example.test', displayName: 'Moved' };
      if (id === 'cand-node') return { nodeId: id, publicUrl: 'https://cand.example.test', displayName: 'Laptop', lastSeen: seenAt };
      return undefined;
    },
  });

  expect(await listDevices({ type: 'solid', webId: owner, requestedPodUrl: cloudPod, internalInvocation: true })).toBeUndefined();
  expect(await listDevices({ type: 'solid', webId: owner, requestedPodUrl: cloudPod, viaGatewayApiKey: true })).toBeUndefined();
  await expect(listDevices({ type: 'solid', webId: owner, requestedPodUrl: otherPod })).rejects.toThrow('service_access_missing');

  const result = await listDevices({ type: 'solid', webId: owner, requestedPodUrl: cloudPod });
  expect(result).toEqual({
    devices: [
      { id: 'pair-1', deviceId, label: 'Mini', confirmed: true, origin: nodeOrigin, lastSeen: seenAt.toISOString() },
      { id: 'pair-2', deviceId: 'stale-node', confirmed: false, needsRepair: true },
    ],
    candidates: [
      { deviceId: 'cand-node', label: 'Laptop', origin: 'https://cand.example.test', lastSeen: seenAt.toISOString() },
    ],
  });
});
