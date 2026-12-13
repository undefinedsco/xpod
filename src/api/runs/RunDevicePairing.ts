import type { RunDevicePairing } from '../../identity/drizzle/RunDevicePairingRepository';
import type { RunProjectionScope } from './RunProjectionOutbox';
import { normalizeVerifiedPodRoot } from '../ai-gateway/pod/PodBaseUrlResolver';
import type { ManagedRunPodBinding } from './ManagedRunPodBindings';

export const DEVICE_PAIRING_REQUESTS_PATH = '/v1/runs/device-pairing-requests';

export function registeredRunDeviceOrigin(value: string): string | undefined {
  if (!URL.canParse(value)) return undefined;
  const url = new URL(value);
  return url.protocol === 'https:' && url.pathname === '/' && !url.username && !url.password &&
    !url.search && !url.hash ? url.origin : undefined;
}

export function confirmedRunDeviceOrigin(
  scope: RunProjectionScope,
  ownedDeviceIds: readonly string[],
  registered: { nodeId: string; publicUrl: string } | undefined,
  pairings: readonly RunDevicePairing[],
): string | undefined {
  if (!ownedDeviceIds.includes(scope.deviceId) || registered?.nodeId !== scope.deviceId) return undefined;
  const origin = registeredRunDeviceOrigin(registered.publicUrl);
  if (!origin) return undefined;
  const matches = pairings.filter(pair => pair.webId === scope.webId && pair.podIri === scope.podIri &&
    pair.deviceId === scope.deviceId);
  return matches.length === 1 && matches[0].confirmed && matches[0].origin === origin ? origin : undefined;
}

/** The already configured managed node checks its own installation before confirming an owner request. */
export function createRunDevicePairingReconciler(
  config: { deviceId: string; nodeToken: string; cloudApiEndpoint: string; publicUrl: string },
  verify: (scope: RunProjectionScope, signal: AbortSignal) => Promise<boolean>,
  fetchImpl: typeof fetch = fetch,
  updateBindings?: (confirmed: readonly ManagedRunPodBinding[]) => void,
): ((signal: AbortSignal) => Promise<void>) | undefined {
  const origin = registeredRunDeviceOrigin(config.publicUrl);
  if (!origin || !URL.canParse(config.cloudApiEndpoint)) return undefined;
  const cloud = new URL(config.cloudApiEndpoint);
  const loopback = cloud.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(cloud.hostname);
  if ((cloud.protocol !== 'https:' && !loopback) || cloud.username || cloud.password || cloud.search || cloud.hash) return undefined;
  const headers = { Authorization: `XpodNode ${config.deviceId}:${config.nodeToken}`, Accept: 'application/json' };
  const endpoint = new URL(DEVICE_PAIRING_REQUESTS_PATH, cloud);

  return async (shutdown) => {
    const signal = AbortSignal.any([shutdown, AbortSignal.timeout(8_000)]);
    const init = { headers, signal, redirect: 'error' as const, cache: 'no-store' as const };
    const response = await fetchImpl(endpoint, init);
    if (response.status === 404) {
      // A managed installation can still be connected to an older Cloud.
      await response.body?.cancel();
      return;
    }
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error('Cloud pairing requests are unavailable');
    }
    const body = await response.json() as { pairings?: unknown; confirmed?: unknown };
    if (!Array.isArray(body?.pairings)) throw new Error('Cloud returned invalid pairing requests');
    if (updateBindings && body.confirmed !== undefined) {
      if (!Array.isArray(body.confirmed)) throw new Error('Cloud returned invalid confirmed device pairings');
      const bindings = body.confirmed.map((raw): ManagedRunPodBinding => {
        if (!raw || typeof raw.id !== 'string' || !/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/u.test(raw.id) ||
            raw.deviceId !== config.deviceId || raw.origin !== origin || raw.confirmed !== true ||
            typeof raw.webId !== 'string' || typeof raw.podIri !== 'string' ||
            normalizeVerifiedPodRoot(raw.podIri) !== raw.podIri) {
          throw new Error('Cloud returned a mismatched confirmed device pairing');
        }
        return { id: raw.id, webId: raw.webId, podIri: raw.podIri };
      });
      signal.throwIfAborted();
      updateBindings(bindings);
    }
    for (const raw of body.pairings) {
      signal.throwIfAborted();
      if (!raw || typeof raw.id !== 'string' || !/^[\da-f-]{36}$/u.test(raw.id) ||
          raw.deviceId !== config.deviceId || raw.origin !== origin || raw.confirmed !== false ||
          typeof raw.webId !== 'string' || typeof raw.podIri !== 'string') continue;
      const scope = { webId: raw.webId, podIri: raw.podIri, deviceId: config.deviceId };
      if (normalizeVerifiedPodRoot(scope.podIri) !== scope.podIri || !await verify(scope, signal)) continue;
      signal.throwIfAborted();
      const confirmation = await fetchImpl(new URL(`${endpoint.pathname}/${raw.id}/confirm`, cloud), { ...init, method: 'POST' });
      await confirmation.body?.cancel();
      // Revocation/expiry may race the local review. It does not affect other
      // requests for this same node, and Cloud remains the pairing authority.
      if (confirmation.status !== 204 && confirmation.status !== 404) {
        throw new Error('Cloud pairing confirmation was rejected');
      }
    }
  };
}
