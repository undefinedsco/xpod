import { expect, it, vi } from 'vitest';
import { discoverPairedRunDevices, parseApprovedRunDevice, readDeviceTaskExecution } from './paired-run-devices';

const POD = 'https://pod.test/';
const LOCAL = 'https://origin.test';
const PAIRED = 'https://paired.test';
const PAIRING_ID = 'b0e0f9a1-4c05-4f6f-9d9a-2c9e2f4a6b71';

const device = (deviceId: string) => ({
  deviceId,
  executors: [{ runner: 'acp:claude', label: 'Claude Code' }],
  workspaces: [{ runner: 'acp:claude', workspace: `${POD}work/` }],
});

function recordingFetch(handler: (url: URL) => Response | Promise<Response>) {
  const calls: { url: URL; init?: RequestInit }[] = [];
  const fetcher = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    calls.push({ url, init });
    return handler(url);
  }) as unknown as typeof fetch;
  return { calls, fetcher };
}

it('reads the exact device catalogue through the supplied scoped transport', async () => {
  const stop = new AbortController();
  const { calls, fetcher } = recordingFetch(() => Response.json({ execution: { deviceId: 'local-mini' } }));
  const found = await readDeviceTaskExecution(LOCAL, fetcher, POD, stop.signal);
  expect(found).toEqual({ state: 'available', value: { execution: { deviceId: 'local-mini' } } });
  expect(calls).toHaveLength(1);
  const [{ url, init }] = calls;
  expect(String(url)).toBe(`${LOCAL}/api/tasks/execution`);
  expect(init).toMatchObject({
    headers: { 'X-Xpod-Pod-Url': POD },
    credentials: 'omit',
    redirect: 'error',
    cache: 'no-store',
  });
  expect(init?.method).toBeUndefined();
  expect(init?.body).toBeUndefined();
});

it.each([
  [401, 'denied'],
  [403, 'denied'],
  [404, 'denied'],
  [500, 'unavailable'],
  [503, 'unavailable'],
])('maps %s to %s without conflating the answer', async (status, state) => {
  const { fetcher } = recordingFetch(() => new Response(null, { status }));
  await expect(readDeviceTaskExecution(LOCAL, fetcher, POD, new AbortController().signal))
    .resolves.toEqual({ state });
});

it('maps a failed transport to unavailable', async () => {
  const { fetcher } = recordingFetch(() => { throw new TypeError('network down'); });
  await expect(readDeviceTaskExecution(LOCAL, fetcher, POD, new AbortController().signal))
    .resolves.toEqual({ state: 'unavailable' });
});

it('projects a status snapshot with no workspace through the same discovery', async () => {
  // The status projection has no `workspaces` at all: discovery owns only the
  // identity and the confirmed route it proves, so this must stay reusable.
  interface DeviceStatusSnapshot {
    deviceId: string;
    pairing?: { id: string; origin: string };
    state: 'ready' | 'unavailable';
  }
  const parseStatus = (value: unknown, _podIri: string): DeviceStatusSnapshot | undefined => {
    const item = value as { deviceId?: unknown; state?: unknown } | null;
    return typeof item?.deviceId === 'string' && (item.state === 'ready' || item.state === 'unavailable')
      ? { deviceId: item.deviceId, state: item.state }
      : undefined;
  };
  const { calls, fetcher } = recordingFetch(url => {
    if (url.pathname === '/v1/runs/device-pairings') {
      return Response.json({ candidates: [], pairings: [{ id: PAIRING_ID, deviceId: 'paired-mini', confirmed: true, origin: PAIRED }] });
    }
    return Response.json({ execution: { deviceId: url.origin === LOCAL ? 'local-mini' : 'paired-mini', state: 'ready' } });
  });

  const found = await discoverPairedRunDevices({
    origin: LOCAL, podIri: POD, fetch: fetcher, signal: new AbortController().signal,
    remembered: [], parseDevice: parseStatus,
  });

  expect(found.localState).toBe('available');
  expect(found.devices).toEqual([
    { deviceId: 'local-mini', state: 'ready' },
    { deviceId: 'paired-mini', state: 'ready', pairing: { id: PAIRING_ID, origin: PAIRED } },
  ]);
  expect(found.routeResults).toEqual([{ route: { id: PAIRING_ID, origin: PAIRED }, deviceId: 'paired-mini', state: 'verified' }]);
  expect(calls.filter(call => call.url.pathname === '/api/tasks/execution').map(call => call.url.origin))
    .toEqual([LOCAL, PAIRED]);
});

it('keeps missing and denied answers distinct for a workspace-free projection', async () => {
  const parseStatus = (value: unknown): { deviceId: string } | undefined => {
    const deviceId = (value as { deviceId?: unknown } | null)?.deviceId;
    return typeof deviceId === 'string' ? { deviceId } : undefined;
  };
  const denied = recordingFetch(url => url.pathname === '/v1/runs/device-pairings'
    ? new Response(null, { status: 403 })
    : new Response(null, { status: 404 }));
  const deniedFound = await discoverPairedRunDevices({
    origin: LOCAL, podIri: POD, fetch: denied.fetcher, signal: new AbortController().signal,
    remembered: [], parseDevice: parseStatus,
  });
  expect(deniedFound).toEqual({ devices: [], choices: [], localState: 'denied', pairs: null });

  const unavailable = recordingFetch(url => {
    if (url.pathname === '/v1/runs/device-pairings') return Response.json({ candidates: [], pairings: [] });
    throw new TypeError('network down');
  });
  const unavailableFound = await discoverPairedRunDevices({
    origin: LOCAL, podIri: POD, fetch: unavailable.fetcher, signal: new AbortController().signal,
    remembered: [{ deviceId: 'remembered-mini' }], parseDevice: parseStatus,
  });
  expect(unavailableFound).toEqual({
    devices: [], choices: [{ deviceId: 'remembered-mini' }], localState: 'unavailable',
    pairs: { pairings: [], candidates: [] }, routeResults: [],
  });
  // A missing local answer must not be reported as a denial or the reverse.
  expect(deniedFound.localState).not.toBe(unavailableFound.localState);
});

it('uses the same helper for the local and every confirmed paired origin', async () => {
  const { calls, fetcher } = recordingFetch(url => {
    if (url.pathname === '/v1/runs/device-pairings') {
      return Response.json({ candidates: [], pairings: [{ id: PAIRING_ID, deviceId: 'paired-mini', confirmed: true, origin: PAIRED }] });
    }
    return Response.json({ execution: device(url.origin === LOCAL ? 'local-mini' : 'paired-mini') });
  });
  const found = await discoverPairedRunDevices({
    origin: LOCAL, podIri: POD, fetch: fetcher, signal: new AbortController().signal,
    remembered: [], parseDevice: parseApprovedRunDevice,
  });
  expect(found.devices.map(item => item.deviceId)).toEqual(['local-mini', 'paired-mini']);
  expect(found.localState).toBe('available');
  expect(found.routeResults).toEqual([{ route: { id: PAIRING_ID, origin: PAIRED }, deviceId: 'paired-mini', state: 'verified' }]);
  const catalogues = calls.filter(call => call.url.pathname === '/api/tasks/execution');
  expect(catalogues.map(call => call.url.origin)).toEqual([LOCAL, PAIRED]);
  for (const call of catalogues) {
    expect(call.init).toMatchObject({
      headers: { 'X-Xpod-Pod-Url': POD },
      credentials: 'omit',
      redirect: 'error',
      cache: 'no-store',
    });
  }
});

it('keeps the declared cloud hosting and surfaces an unavailable hosted device with its reason only', async () => {
  const hosted = { deviceId: 'xpod-cloud', hosting: 'cloud', executors: [], piWorkspace: POD, acceptsManagedSchedules: true };
  expect(parseApprovedRunDevice(hosted, POD)).toEqual({
    deviceId: 'xpod-cloud', hosting: 'cloud', acceptsManagedSchedules: true,
    workspaces: [{ runner: 'pi:pi', workspace: POD, label: 'Pi' }],
  });
  const { fetcher } = recordingFetch(url => url.pathname === '/api/tasks/execution'
    ? Response.json({ execution: { deviceId: 'xpod-cloud', hosting: 'cloud', executors: [],
      unavailable: { code: 'entitlement-required', detail: 'never shown' } } })
    : new Response(null, { status: 404 }));
  const found = await discoverPairedRunDevices({
    origin: LOCAL, podIri: POD, fetch: fetcher, signal: new AbortController().signal,
    remembered: [], parseDevice: parseApprovedRunDevice,
  });
  expect(found.devices).toEqual([]);
  expect(found.unavailable).toEqual({ deviceId: 'xpod-cloud', hosting: 'cloud', reason: 'entitlement-required' });

  const { fetcher: unknownReason } = recordingFetch(url => url.pathname === '/api/tasks/execution'
    ? Response.json({ execution: { deviceId: 'xpod-cloud', hosting: 'cloud', executors: [], unavailable: { code: 'buy-now' } } })
    : new Response(null, { status: 404 }));
  expect((await discoverPairedRunDevices({
    origin: LOCAL, podIri: POD, fetch: unknownReason, signal: new AbortController().signal,
    remembered: [], parseDevice: parseApprovedRunDevice,
  })).unavailable).toBeUndefined();
});
