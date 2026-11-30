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

interface RunDevicePairingOptions {
  store: RunDevicePairingRepository;
  nodeAuth: Pick<NodeTokenAuthenticator, 'canAuthenticate' | 'authenticate'>;
  resolvePod: PodBaseUrlResolver;
  ownedDeviceIds(webId: string): Promise<string[]>;
  getDevice(deviceId: string): Promise<{ nodeId: string; publicUrl: string; displayName?: string } | undefined>;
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
  async function ownerScope(request: AuthenticatedRequest): Promise<RunDevicePairingScope | undefined> {
    const auth = request.auth;
    if (auth?.type !== 'solid' || auth.internalInvocation || auth.viaGatewayApiKey || !auth.requestedPodUrl) return undefined;
    const podIri = await resolveOwnerPodBaseUrl(auth.webId, options.resolvePod, auth);
    if (normalizeVerifiedPodRoot(auth.requestedPodUrl) !== podIri) return undefined;
    return { webId: auth.webId, podIri };
  }

  async function registeredDevice(deviceId: string) {
    const device = await options.getDevice(deviceId);
    const origin = device?.nodeId === deviceId && registeredRunDeviceOrigin(device.publicUrl);
    return origin ? { origin, label: device?.displayName } : undefined;
  }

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
    const [pairs, ownedDevices] = await Promise.all([store.list(scope), options.ownedDeviceIds(scope.webId)]);
    const owned = new Set(ownedDevices);
    const visible = await Promise.all(pairs.map(async (pair) => {
      const device = owned.has(pair.deviceId) ? await registeredDevice(pair.deviceId) : undefined;
      return device?.origin === pair.origin ? pairingView(pair, device.label) :
        { id: pair.id, deviceId: pair.deviceId, confirmed: false, needsRepair: true };
    }));
    const candidates = await Promise.all([...owned]
      .filter(deviceId => !pairs.some(pair => pair.deviceId === deviceId))
      .map(async deviceId => {
        const device = await registeredDevice(deviceId);
        return device && { deviceId, label: device.label };
      }));
    send(response, 200, { pairings: visible, candidates: candidates.filter(Boolean) });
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
