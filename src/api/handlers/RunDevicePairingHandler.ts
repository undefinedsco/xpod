import type { ServerResponse } from 'node:http';
import type { ApiServer, RouteHandler } from '../ApiServer';
import type { NodeTokenAuthenticator } from '../auth/NodeTokenAuthenticator';
import type { AuthenticatedRequest } from '../middleware/AuthMiddleware';
import { normalizeVerifiedPodRoot, resolveOwnerPodBaseUrl, type PodBaseUrlResolver } from '../ai-gateway/pod/PodBaseUrlResolver';
import { DEVICE_PAIRING_REQUESTS_PATH, registeredRunDeviceOrigin } from '../runs/RunDevicePairing';
import { readBoundedJsonBody } from '../http/readBoundedJsonBody';
import { sendPodAccessFailure } from './PodAccessFailureResponse';
import type { RunDevicePairing, RunDevicePairingRepository, RunDevicePairingScope } from '../../identity/drizzle/RunDevicePairingRepository';

const PAIRINGS_PATH = '/v1/runs/device-pairings';

export interface RunDeviceRecord {
  nodeId: string;
  publicUrl: string;
  displayName?: string;
  lastSeen?: Date;
}

export interface PairedTaskDevice {
  id: string;
  deviceId: string;
  label?: string;
  confirmed: boolean;
  origin?: string;
  expiresAt?: number;
  needsRepair?: true;
  lastSeen?: string;
}

export interface PairedTaskDeviceCandidate {
  deviceId: string;
  label?: string;
  origin: string;
  lastSeen?: string;
}

export interface PairedTaskDeviceList {
  devices: PairedTaskDevice[];
  candidates: PairedTaskDeviceCandidate[];
}

export interface CloudPairedTaskDeviceOptions {
  store: Pick<RunDevicePairingRepository, 'list'>;
  resolvePod: PodBaseUrlResolver;
  ownedDeviceIds(webId: string): Promise<string[]>;
  getDevice(deviceId: string): Promise<RunDeviceRecord | undefined>;
}

interface RunDevicePairingOptions extends CloudPairedTaskDeviceOptions {
  store: RunDevicePairingRepository;
  nodeAuth: Pick<NodeTokenAuthenticator, 'canAuthenticate' | 'authenticate'>;
}

async function resolveRunDeviceOwnerScope(
  auth: AuthenticatedRequest['auth'],
  resolvePod: PodBaseUrlResolver,
): Promise<RunDevicePairingScope | undefined> {
  if (auth?.type !== 'solid' || auth.internalInvocation || auth.viaGatewayApiKey || !auth.requestedPodUrl) {
    return undefined;
  }
  const podIri = await resolveOwnerPodBaseUrl(auth.webId, resolvePod, auth);
  if (normalizeVerifiedPodRoot(auth.requestedPodUrl) !== podIri) {
    return undefined;
  }
  return { webId: auth.webId, podIri };
}

async function resolveRegisteredDevice(
  getDevice: CloudPairedTaskDeviceOptions['getDevice'],
  deviceId: string,
): Promise<{ origin: string; label?: string; lastSeen?: string } | undefined> {
  const device = await getDevice(deviceId);
  const origin = device?.nodeId === deviceId ? registeredRunDeviceOrigin(device.publicUrl) : undefined;
  if (!origin) return undefined;
  return {
    origin,
    ...(device?.displayName ? { label: device.displayName } : {}),
    ...(device?.lastSeen ? { lastSeen: device.lastSeen.toISOString() } : {}),
  };
}

async function listOwnedDevicePairings(
  scope: RunDevicePairingScope,
  options: CloudPairedTaskDeviceOptions,
): Promise<PairedTaskDeviceList> {
  const [pairs, ownedDevices] = await Promise.all([options.store.list(scope), options.ownedDeviceIds(scope.webId)]);
  const owned = new Set(ownedDevices);
  const devices: PairedTaskDevice[] = await Promise.all(pairs.map(async (pair): Promise<PairedTaskDevice> => {
    const device = owned.has(pair.deviceId) ? await resolveRegisteredDevice(options.getDevice, pair.deviceId) : undefined;
    if (device?.origin !== pair.origin) {
      return { id: pair.id, deviceId: pair.deviceId, confirmed: false, needsRepair: true };
    }
    return {
      id: pair.id,
      deviceId: pair.deviceId,
      ...(device.label ? { label: device.label } : {}),
      confirmed: pair.confirmed,
      ...(pair.confirmed ? { origin: pair.origin } : { expiresAt: pair.expiresAt }),
      ...(device.lastSeen ? { lastSeen: device.lastSeen } : {}),
    };
  }));
  const candidates = (await Promise.all([...owned]
    .filter(deviceId => !pairs.some(pair => pair.deviceId === deviceId))
    .map(async (deviceId): Promise<PairedTaskDeviceCandidate | undefined> => {
      const device = await resolveRegisteredDevice(options.getDevice, deviceId);
      if (!device) return undefined;
      return {
        deviceId,
        ...(device.label ? { label: device.label } : {}),
        origin: device.origin,
        ...(device.lastSeen ? { lastSeen: device.lastSeen } : {}),
      };
    }))).filter((item): item is PairedTaskDeviceCandidate => item !== undefined);
  return { devices, candidates };
}

/**
 * Cloud control-plane reader for `GET /api/tasks/execution`.
 *
 * Returns only verified, owned paired devices and candidates without
 * fabricating a Local `DeviceTaskExecutors` catalogue.
 */
export function createCloudPairedTaskDeviceLister(
  options: CloudPairedTaskDeviceOptions,
): (auth: AuthenticatedRequest['auth']) => Promise<PairedTaskDeviceList | undefined> {
  return async (auth) => {
    const scope = await resolveRunDeviceOwnerScope(auth, options.resolvePod);
    if (!scope) return undefined;
    return listOwnedDevicePairings(scope, options);
  };
}

function pairingView(pair: RunDevicePairing, label?: string) {
  return {
    id: pair.id, deviceId: pair.deviceId, label, confirmed: pair.confirmed,
    ...(pair.confirmed ? { origin: pair.origin } : { expiresAt: pair.expiresAt }),
  };
}

/** The Cloud control plane stores identity and endpoint metadata only. */
export function registerRunDevicePairingRoutes(server: ApiServer, options: RunDevicePairingOptions): void {
  const { store, nodeAuth } = options;
  const ownerScope = (request: AuthenticatedRequest) => resolveRunDeviceOwnerScope(request.auth, options.resolvePod);
  const registeredDevice = (deviceId: string) => resolveRegisteredDevice(options.getDevice, deviceId);

  async function deviceFor(scope: RunDevicePairingScope, deviceId: string) {
    if (!(await options.ownedDeviceIds(scope.webId)).includes(deviceId)) return undefined;
    return registeredDevice(deviceId);
  }

  async function canConfirm(pair: RunDevicePairing) {
    const pod = await options.resolvePod(pair.webId, pair.podIri);
    return pod && normalizeVerifiedPodRoot(pod) === pair.podIri &&
      (await deviceFor(pair, pair.deviceId))?.origin === pair.origin;
  }

  const asOwner = (run: (scope: RunDevicePairingScope, ...args: Parameters<RouteHandler>) => Promise<void>): RouteHandler =>
    async (request, response, params) => {
      try {
        const scope = await ownerScope(request);
        if (!scope) { send(response, 403, { error: 'Select an owned Pod with a Solid session' }); return; }
        await run(scope, request, response, params);
      } catch (error) {
        if (!sendPodAccessFailure(response, error)) send(response, 503, { error: 'Device pairings are unavailable' });
      }
    };

  const asDevice = (run: (deviceId: string, ...args: Parameters<RouteHandler>) => Promise<void>): RouteHandler =>
    async (request, response, params) => {
      try {
        const identity = nodeAuth.canAuthenticate(request) ? await nodeAuth.authenticate(request) : undefined;
        if (!identity?.success || identity.context?.type !== 'node') {
          send(response, 401, { error: 'Registered device authentication is required' });
          return;
        }
        await run(identity.context.nodeId, request, response, params);
      } catch {
        send(response, 503, { error: 'Device pairing requests are unavailable' });
      }
    };

  server.post(PAIRINGS_PATH, asOwner(async (scope, request, response) => {
    const body = await readBoundedJsonBody(request, { limitBytes: 1024 });
    if (!body.ok) { send(response, body.status, { error: body.error }); return; }
    const value = body.value as { deviceId?: unknown } | null;
    if (!value || typeof value !== 'object' || Object.keys(value).length !== 1 ||
        typeof value.deviceId !== 'string' || !/^[\w.-]{1,128}$/u.test(value.deviceId)) {
      send(response, 400, { error: 'Select a registered device' });
      return;
    }
    const device = await deviceFor(scope, value.deviceId);
    if (!device) { send(response, 403, { error: 'No authorized route to this device' }); return; }
    const pair = await store.request({ ...scope, ...device, deviceId: value.deviceId });
    if (pair.origin !== device.origin) { send(response, 409, { error: 'Device route changed after pairing' }); return; }
    send(response, 200, { pairing: pairingView(pair, device.label) });
  }));

  server.get(PAIRINGS_PATH, asOwner(async (scope, _request, response) => {
    const { devices, candidates } = await listOwnedDevicePairings(scope, options);
    const pairings = devices.map(({ id, deviceId, label, confirmed, origin, expiresAt, needsRepair }) => (
      needsRepair
        ? { id, deviceId, confirmed: false, needsRepair: true }
        : {
          id,
          deviceId,
          label,
          confirmed,
          ...(confirmed ? { origin } : { expiresAt }),
        }
    ));
    send(response, 200, {
      pairings,
      candidates: candidates.map(({ deviceId, label }) => ({ deviceId, label })),
    });
  }));

  server.delete(`${PAIRINGS_PATH}/:id`, asOwner(async (scope, _request, response, params) => {
    await store.revoke(scope, params.id);
    send(response, 204);
  }));

  server.get(DEVICE_PAIRING_REQUESTS_PATH, asDevice(async (deviceId, _request, response) => {
    const pairs = await store.activeForDevice(deviceId);
    const available = (await Promise.all(pairs.map(async pair => await canConfirm(pair) ? pair : undefined)))
      .filter(pair => pair !== undefined);
    send(response, 200, {
      pairings: available.filter(pair => !pair.confirmed),
      confirmed: available.filter(pair => pair.confirmed),
    });
  }), { public: true });

  server.post(`${DEVICE_PAIRING_REQUESTS_PATH}/:id/confirm`, asDevice(async (deviceId, _request, response, params) => {
    const pair = await store.forDevice(deviceId, params.id);
    if (!pair || !await canConfirm(pair) || !await store.confirm(pair)) {
      send(response, 404, { error: 'No active pairing request' });
      return;
    }
    send(response, 204);
  }), { public: true });
}

function send(response: ServerResponse, status: number, body?: object): void {
  response.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  response.end(body === undefined ? undefined : JSON.stringify(body));
}
