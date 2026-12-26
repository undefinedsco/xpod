import { afterEach, describe, expect, test, vi } from 'vitest';
import { JSDOM } from 'jsdom';
import type { XpodSolidRuntimeValue } from '../solid/XpodSolidRuntime';
import {
  createXpodAiNativeExecutionCapability,
  type XpodAiNativeExecutionPod,
} from './ai-native-execution-host';
import { createXpodAiConnectionsHost } from './ai-connections-host';

const WEB_ID = 'https://pod.example/alice/profile/card#me';
const POD_URL = 'https://pod.example/alice/';
const ORIGIN = 'https://app.example';
const PAIRED = 'https://paired.example';
const SECOND_PAIRED = 'https://second-paired.example';
const PAIRING_ID = 'b0e0f9a1-4c05-4f6f-9d9a-2c9e2f4a6b71';
const SECOND_PAIRING_ID = 'f4b0e9a1-4c05-4f6f-9d9a-2c9e2f4a6b72';

function installDom(url = `${ORIGIN}/settings/models`) {
  const dom = new JSDOM('<!doctype html><html><body></body></html>', { url });
  globalThis.window = dom.window as unknown as Window & typeof globalThis;
  globalThis.document = dom.window.document;
  globalThis.HTMLElement = dom.window.HTMLElement;
  dom.window.fetch = vi.fn(async () => new Response('ok')) as unknown as typeof dom.window.fetch;
}

/** The exact status shape the API produces for one ACP executor. */
const executor = {
  runner: 'acp:claude',
  label: 'Claude Code',
  version: '1.2.3',
  installed: true,
  probed: true,
  availability: 'unverified',
  authenticated: 'unknown',
  verified: false,
  quota: null,
  sessionRestore: 'load',
};

const execution = (deviceId: string, executors: unknown[] = [executor]) => ({ deviceId, executors });

/** The exact execution envelope the paired-device discovery unwraps. */
const envelope = (value: unknown) => Response.json({ execution: value });

interface PairingFixture {
  id?: string;
  deviceId: string;
  confirmed?: boolean;
  origin?: string;
  needsRepair?: boolean;
}

function pairingsResponse(pairings: readonly PairingFixture[], candidates: readonly unknown[] = []) {
  return Response.json({
    candidates,
    pairings: pairings.map(pairing => ({
      confirmed: true,
      origin: PAIRED,
      ...pairing,
      id: pairing.id ?? PAIRING_ID,
    })),
  });
}

type RouteAnswer = unknown | (() => Response | Promise<Response>);

function recordingFetch(handler: (url: URL) => RouteAnswer | Promise<RouteAnswer>) {
  const calls: { url: URL; init?: RequestInit }[] = [];
  const fetcher = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    calls.push({ url, init });
    return handler(url);
  }) as unknown as typeof fetch;
  return { calls, fetcher };
}

/** Route every catalogue request by origin and leave the pairing listing explicit. */
function catalogues(
  answers: Record<string, RouteAnswer>,
  pairings: readonly PairingFixture[],
  options: { listing?: RouteAnswer } = {},
) {
  return recordingFetch(url => {
    if (url.pathname === '/v1/runs/device-pairings') {
      const listing = options.listing ?? pairingsResponse(pairings);
      return typeof listing === 'function' ? listing() : listing;
    }
    const answer = answers[url.origin];
    if (answer === undefined) return new Response(null, { status: 404 });
    return typeof answer === 'function' ? answer() : answer;
  });
}

function capability(options?: {
  pod?: XpodAiNativeExecutionPod;
  session?: { status: string; webId?: string };
  fetch?: typeof fetch;
  getSnapshot?: () => { status: string; webId?: string };
}) {
  const session = { status: 'authenticated', webId: WEB_ID };
  return createXpodAiNativeExecutionCapability({
    selectedPod: () => options?.pod ?? { webId: WEB_ID, podUrl: POD_URL },
    session: { getSnapshot: options?.getSnapshot ?? (() => options?.session ?? session) },
    fetch: options?.fetch ?? catalogues({
      [ORIGIN]: envelope(execution('device-1')),
    }, []).fetcher,
  });
}

describe('Xpod AI native execution capability', () => {
  afterEach(() => { vi.unstubAllGlobals(); });

  test('reads this page origin and every confirmed paired device through scoped discovery', async () => {
    installDom();
    const { calls, fetcher } = catalogues({
      [ORIGIN]: envelope(execution('device-1')),
      [PAIRED]: envelope(execution('paired-device')),
    }, [{ deviceId: 'paired-device', origin: PAIRED }]);

    const read = await capability({ fetch: fetcher }).list(new AbortController().signal);

    expect(read).toEqual({
      state: 'ready',
      devices: [
        {
          deviceId: 'device-1',
          executors: [{
            runner: 'acp:claude', label: 'Claude Code', version: '1.2.3',
            installed: true, probed: true, availability: 'unverified',
            authenticated: 'unknown', verified: false, quota: null, sessionRestore: 'load',
          }],
        },
        {
          deviceId: 'paired-device',
          executors: [{
            runner: 'acp:claude', label: 'Claude Code', version: '1.2.3',
            installed: true, probed: true, availability: 'unverified',
            authenticated: 'unknown', verified: false, quota: null, sessionRestore: 'load',
          }],
        },
      ],
    });
    const cataloguesCalled = calls.filter(call => call.url.pathname === '/api/tasks/execution');
    expect(cataloguesCalled.map(call => call.url.origin)).toEqual([ORIGIN, PAIRED]);
    // Nothing besides the discovery read and its confirmed routes is touched.
    expect(new Set(calls.map(call => call.url.pathname)))
      .toEqual(new Set(['/api/tasks/execution', '/v1/runs/device-pairings']));
    for (const call of calls) {
      // Every catalogue and the pairing listing use the same explicit Pod read.
      expect(call.init).toMatchObject({
        headers: { 'X-Xpod-Pod-Url': POD_URL },
        credentials: 'omit',
        redirect: 'error',
        cache: 'no-store',
      });
      expect(call.init?.method).toBeUndefined();
      expect(call.init?.body).toBeUndefined();
    }
  });

  test('treats a host with no execution device as an absence, not an unavailable read', async () => {
    installDom();
    const { fetcher } = catalogues({
      [ORIGIN]: Response.json({}),
    }, []);

    await expect(capability({ fetch: fetcher }).list(new AbortController().signal))
      .resolves.toEqual({ state: 'ready', devices: [] });
  });

  test('keeps a proven local absence visible when paired routes cannot be listed', async () => {
    installDom();
    const broken = catalogues({ [ORIGIN]: Response.json({}) }, [], {
      listing: () => { throw new TypeError('network down'); },
    });

    // This origin was read and has no device, but the Pod's paired devices are
    // unknown, so the empty snapshot must carry the incomplete marker.
    await expect(capability({ fetch: broken.fetcher }).list(new AbortController().signal))
      .resolves.toEqual({ state: 'ready', devices: [], incomplete: true });
  });

  test('reports unavailable when the local catalogue answered but was malformed', async () => {
    installDom();
    const { fetcher } = catalogues({
      [ORIGIN]: Response.json({ execution: { deviceId: 'device-1', executors: 'not-a-list' } }),
    }, []);

    await expect(capability({ fetch: fetcher }).list(new AbortController().signal))
      .resolves.toEqual({ state: 'unavailable' });
  });

  test('keeps a verified paired host when the local catalogue is unreadable', async () => {
    installDom();
    const { fetcher } = catalogues({
      [ORIGIN]: new Response(null, { status: 500 }),
      [PAIRED]: envelope(execution('paired-device')),
    }, [{ deviceId: 'paired-device', origin: PAIRED }]);

    await expect(capability({ fetch: fetcher }).list(new AbortController().signal)).resolves.toEqual({
      state: 'ready',
      devices: [{ deviceId: 'paired-device', executors: [executor] }],
      incomplete: true,
    });
  });

  test('distinguishes a denied local catalogue from a proven absence', async () => {
    installDom();
    const absent = catalogues({ [ORIGIN]: Response.json({}) }, []);
    await expect(capability({ fetch: absent.fetcher }).list(new AbortController().signal))
      .resolves.toEqual({ state: 'ready', devices: [] });

    const denied = catalogues({ [ORIGIN]: new Response(null, { status: 403 }) }, []);
    await expect(capability({ fetch: denied.fetcher }).list(new AbortController().signal))
      .resolves.toEqual({ state: 'unavailable' });
  });

  test('keeps a valid local host when a confirmed route denies the status read', async () => {
    installDom();
    const { fetcher } = catalogues({
      [ORIGIN]: envelope(execution('local-device')),
      [PAIRED]: new Response(null, { status: 403 }),
    }, [{ deviceId: 'paired-device', origin: PAIRED }]);

    await expect(capability({ fetch: fetcher }).list(new AbortController().signal)).resolves.toEqual({
      state: 'ready',
      devices: [{ deviceId: 'local-device', executors: [executor] }],
      incomplete: true,
    });
  });

  test('never queries unconfirmed or non-HTTPS pairings and does not invent a device', async () => {
    installDom();
    const { calls, fetcher } = catalogues({
      [ORIGIN]: envelope(execution('local-device')),
      [PAIRED]: envelope(execution('forged-device')),
      'http://plain.example': envelope(execution('plain-device')),
    }, [
      { deviceId: 'unconfirmed-device', confirmed: false, origin: PAIRED },
      { deviceId: 'repaired-device', needsRepair: true, origin: PAIRED },
      { deviceId: 'plain-device', origin: 'http://plain.example' },
    ]);

    const read = await capability({ fetch: fetcher }).list(new AbortController().signal);

    expect(read).toEqual({
      state: 'ready',
      devices: [{ deviceId: 'local-device', executors: [executor] }],
    });
    expect(calls.filter(call => call.url.pathname === '/api/tasks/execution').map(call => call.url.origin))
      .toEqual([ORIGIN]);
    // A forged origin in the executor payload cannot become a destination.
    expect(calls.some(call => call.url.origin === 'http://plain.example')).toBe(false);
  });

  test('omits a route that answers with another exact device id and keeps valid hosts', async () => {
    installDom();
    const { calls, fetcher } = catalogues({
      [ORIGIN]: envelope(execution('local-device')),
      [PAIRED]: envelope(execution('another-device')),
    }, [{ deviceId: 'paired-device', origin: PAIRED }]);

    await expect(capability({ fetch: fetcher }).list(new AbortController().signal)).resolves.toEqual({
      state: 'ready',
      devices: [{ deviceId: 'local-device', executors: [executor] }],
      incomplete: true,
    });
    expect(calls.some(call => call.url.origin === PAIRED)).toBe(true);
  });

  test.each(['reachable', 'unavailable'])('omits repeated device ids with a %s competing route', async (route) => {
    installDom();
    const { fetcher } = catalogues({
      [ORIGIN]: envelope(execution('local-device')),
      [PAIRED]: envelope(execution('duplicated-device')),
      [SECOND_PAIRED]: route === 'reachable' ? envelope(execution('duplicated-device')) : new Response(null, { status: 503 }),
    }, [
      { deviceId: 'duplicated-device', origin: PAIRED },
      { id: SECOND_PAIRING_ID, deviceId: 'duplicated-device', origin: SECOND_PAIRED },
    ]);

    const read = await capability({ fetch: fetcher }).list(new AbortController().signal);

    expect(read).toEqual({
      state: 'ready',
      devices: [{ deviceId: 'local-device', executors: [executor] }],
      incomplete: true,
    });
  });

  test('fails closed when the local origin and a paired route claim the same device id', async () => {
    installDom();
    const { fetcher } = catalogues({
      [ORIGIN]: envelope(execution('shared-device')),
      [PAIRED]: envelope(execution('shared-device')),
      [SECOND_PAIRED]: envelope(execution('other-device')),
    }, [
      { deviceId: 'shared-device', origin: PAIRED },
      { id: SECOND_PAIRING_ID, deviceId: 'other-device', origin: SECOND_PAIRED },
    ]);

    const read = await capability({ fetch: fetcher }).list(new AbortController().signal);

    expect(read).toEqual({
      state: 'ready',
      devices: [{ deviceId: 'other-device', executors: [executor] }],
      incomplete: true,
    });
  });

  test('keeps a valid paired host when another route is unavailable', async () => {
    installDom();
    const { fetcher } = catalogues({
      [ORIGIN]: envelope(execution('local-device')),
      [PAIRED]: envelope(execution('paired-device')),
      [SECOND_PAIRED]: new Response(null, { status: 503 }),
    }, [
      { deviceId: 'paired-device', origin: PAIRED },
      { id: SECOND_PAIRING_ID, deviceId: 'offline-device', origin: SECOND_PAIRED },
    ]);

    await expect(capability({ fetch: fetcher }).list(new AbortController().signal)).resolves.toEqual({
      state: 'ready',
      devices: [
        { deviceId: 'local-device', executors: [executor] },
        { deviceId: 'paired-device', executors: [executor] },
      ],
      incomplete: true,
    });
  });

  test('never reports a remembered status for a route that did not answer now', async () => {
    installDom();
    const { fetcher } = catalogues({
      [ORIGIN]: envelope(execution('local-device')),
      [PAIRED]: new Response(null, { status: 500 }),
    }, [{ deviceId: 'paired-device', origin: PAIRED }]);

    const read = await capability({ fetch: fetcher }).list(new AbortController().signal);

    expect(read).toEqual({
      state: 'ready',
      devices: [{ deviceId: 'local-device', executors: [executor] }],
      incomplete: true,
    });
    expect(JSON.stringify(read)).not.toContain('paired-device');
  });

  test('marks a malformed catalogue as incomplete instead of accepting a partial device', async () => {
    installDom();
    const malformed = { deviceId: 'local-device', executors: [executor, { ...executor }] };
    const { fetcher } = catalogues({
      [ORIGIN]: envelope(malformed),
      [PAIRED]: envelope(execution('paired-device')),
    }, [{ deviceId: 'paired-device', origin: PAIRED }]);

    await expect(capability({ fetch: fetcher }).list(new AbortController().signal)).resolves.toEqual({
      state: 'ready',
      devices: [{ deviceId: 'paired-device', executors: [executor] }],
      incomplete: true,
    });
  });

  test('never reports auth, verification or quota the probe did not establish', async () => {
    installDom();
    const { fetcher } = catalogues({
      [ORIGIN]: envelope({
        deviceId: 'device-1',
        executors: [
          { ...executor, authenticated: 'signed-in', verified: true, quota: { remaining: 42 } },
        ],
      }),
    }, []);

    await expect(capability({ fetch: fetcher }).list(new AbortController().signal))
      .resolves.toEqual({ state: 'unavailable' });
  });

  test('drops every status field outside the safelist and every executor-supplied URL', async () => {
    installDom();
    const { calls, fetcher } = catalogues({
      [ORIGIN]: envelope({
        deviceId: 'device-1',
        piWorkspace: POD_URL,
        origin: 'https://evil.example',
        pairing: { id: PAIRING_ID, origin: 'https://evil.example' },
        acceptsTaskAssignments: true,
        workspaces: [{ runner: 'acp:claude', workspace: `${POD_URL}work/` }],
        executors: [{
          ...executor,
          reason: { code: 'review-missing', message: 'raw probe stderr', command: '/usr/bin/claude' },
          task: { prompt: 'secret task body' },
          credential: 'sk-secret',
        }],
      }),
    }, []);

    const read = await capability({ fetch: fetcher }).list(new AbortController().signal);

    expect(read).toEqual({
      state: 'ready',
      devices: [{
        deviceId: 'device-1',
        executors: [{
          runner: 'acp:claude', label: 'Claude Code', version: '1.2.3',
          installed: true, probed: true, availability: 'unverified',
          authenticated: 'unknown', verified: false, quota: null,
          reason: { code: 'review-missing' }, sessionRestore: 'load',
        }],
      }],
    });
    const serialized = JSON.stringify(read);
    expect(serialized).not.toContain('raw probe stderr');
    expect(serialized).not.toContain('/usr/bin/claude');
    expect(serialized).not.toContain('secret task body');
    expect(serialized).not.toContain('sk-secret');
    expect(serialized).not.toContain('work/');
    expect(serialized).not.toContain('evil.example');
    expect(calls.every(call => call.url.origin === ORIGIN)).toBe(true);
  });

  test.each([
    ['an unknown reason code', { ...executor, reason: { code: 'raw-probe-failed' } }],
    ['an unknown availability', { ...executor, availability: 'excellent' }],
    ['a malformed runner', { ...executor, runner: 'claude' }],
    ['a malformed label', { ...executor, label: 'Claude\u0007Code' }],
    ['an unknown sessionRestore', { ...executor, sessionRestore: 'forever' }],
  ])('keeps the device unavailable for %s', async (_name, entry) => {
    installDom();
    const { fetcher } = catalogues({
      [ORIGIN]: envelope({ deviceId: 'device-1', executors: [entry] }),
    }, []);

    await expect(capability({ fetch: fetcher }).list(new AbortController().signal))
      .resolves.toEqual({ state: 'unavailable' });
  });

  test('accepts an entry without optional fields and keeps only the required status', async () => {
    installDom();
    const minimal = {
      runner: 'acp:codex', label: 'Codex', installed: false, probed: false,
      availability: 'unavailable', authenticated: 'unknown', verified: false, quota: null,
      reason: { code: 'not-installed' },
    };
    const { fetcher } = catalogues({
      [ORIGIN]: envelope({ deviceId: 'device-1', executors: [minimal] }),
    }, []);

    await expect(capability({ fetch: fetcher }).list(new AbortController().signal)).resolves.toEqual({
      state: 'ready',
      devices: [{ deviceId: 'device-1', executors: [minimal] }],
    });
  });

  test('is ready for a Pi-only device with an empty executor list', async () => {
    installDom();
    const { fetcher } = catalogues({
      [ORIGIN]: envelope({ deviceId: 'pi-mini', executors: [] }),
    }, []);

    await expect(capability({ fetch: fetcher }).list(new AbortController().signal))
      .resolves.toEqual({ state: 'ready', devices: [{ deviceId: 'pi-mini', executors: [] }] });
  });

  test('does not call the endpoint for an anonymous session or another WebID', async () => {
    installDom();
    const { fetcher } = catalogues({
      [ORIGIN]: envelope(execution('device-1')),
    }, []);

    await expect(capability({ fetch: fetcher, session: { status: 'anonymous' } })
      .list(new AbortController().signal)).resolves.toEqual({ state: 'unavailable' });
    await expect(capability({ fetch: fetcher, session: { status: 'authenticated', webId: 'https://pod.example/bob/card#me' } })
      .list(new AbortController().signal)).resolves.toEqual({ state: 'unavailable' });
    // A session that is still logged in but no longer owns the selected Pod is
    // not evidence for it.
    await expect(capability({ fetch: fetcher, pod: { webId: 'https://pod.example/bob/card#me', podUrl: POD_URL } })
      .list(new AbortController().signal)).resolves.toEqual({ state: 'unavailable' });
    expect(fetcher).not.toHaveBeenCalled();
  });

  test('discards a reply that lands after the session or Pod moved', async () => {
    installDom();
    let snapshot: { status: string; webId?: string } = { status: 'authenticated', webId: WEB_ID };
    let pod: XpodAiNativeExecutionPod | undefined = { webId: WEB_ID, podUrl: POD_URL };
    const { fetcher } = catalogues({
      [ORIGIN]: async () => {
        // The awaits inside discovery are where a stale tab loses its authority.
        snapshot = { status: 'anonymous' };
        pod = undefined;
        return envelope(execution('device-1'));
      },
    }, []);
    const read = createXpodAiNativeExecutionCapability({
      selectedPod: () => pod,
      session: { getSnapshot: () => snapshot },
      fetch: fetcher,
    });

    await expect(read.list(new AbortController().signal)).resolves.toEqual({ state: 'unavailable' });
  });

  test('does not follow a former Pod pairing listing after the selection changes', async () => {
    installDom();
    let podUrl = POD_URL;
    const { calls, fetcher } = catalogues({
      [ORIGIN]: envelope(execution('local-device')),
      [PAIRED]: envelope(execution('paired-device')),
    }, [], {
      listing: async () => {
        await Promise.resolve();
        podUrl = 'https://pod.example/alice/second/';
        return pairingsResponse([{ deviceId: 'paired-device' }]);
      },
    });
    const read = createXpodAiNativeExecutionCapability({
      selectedPod: () => ({ webId: WEB_ID, podUrl }),
      session: { getSnapshot: () => ({ status: 'authenticated', webId: WEB_ID }) },
      fetch: fetcher,
    });

    await expect(read.list(new AbortController().signal)).resolves.toEqual({ state: 'unavailable' });
    expect(calls.map(call => call.url.origin)).toEqual([ORIGIN, ORIGIN]);
  });

  test('discards a reply when the selected Pod changed but the WebID did not', async () => {
    installDom();
    let pod: XpodAiNativeExecutionPod = { webId: WEB_ID, podUrl: POD_URL };
    const { fetcher } = catalogues({
      [ORIGIN]: async () => {
        pod = { webId: WEB_ID, podUrl: 'https://pod.example/alice/second/' };
        return envelope(execution('device-1'));
      },
    }, []);
    const read = createXpodAiNativeExecutionCapability({
      selectedPod: () => pod,
      session: { getSnapshot: () => ({ status: 'authenticated', webId: WEB_ID }) },
      fetch: fetcher,
    });

    await expect(read.list(new AbortController().signal)).resolves.toEqual({ state: 'unavailable' });
  });

  test('does not carry a previous Pod\'s devices into a switched Pod', async () => {
    installDom();
    let podUrl = POD_URL;
    const fetcher = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input));
      const podIri = (init?.headers as Record<string, string>)['X-Xpod-Pod-Url'];
      expect(podIri).toBe(podUrl);
      if (url.pathname === '/v1/runs/device-pairings') return pairingsResponse([]);
      return envelope(execution(podIri === POD_URL ? 'first-pod-device' : 'second-pod-device'));
    }) as unknown as typeof fetch;
    const read = createXpodAiNativeExecutionCapability({
      selectedPod: () => ({ webId: WEB_ID, podUrl }),
      session: { getSnapshot: () => ({ status: 'authenticated', webId: WEB_ID }) },
      fetch: fetcher,
    });

    await expect(read.list(new AbortController().signal)).resolves.toEqual({
      state: 'ready', devices: [{ deviceId: 'first-pod-device', executors: [executor] }],
    });
    podUrl = 'https://pod.example/alice/second/';
    await expect(read.list(new AbortController().signal)).resolves.toEqual({
      state: 'ready', devices: [{ deviceId: 'second-pod-device', executors: [executor] }],
    });
    expect(fetcher).toHaveBeenCalledTimes(4);
  });

  test('discards a reply when the page origin changed during the read', async () => {
    installDom();
    const dom = window;
    const { fetcher } = catalogues({
      [ORIGIN]: async () => {
        dom.history.replaceState({}, '', 'https://other.example/settings/models');
        return envelope(execution('device-1'));
      },
    }, []);

    await expect(capability({ fetch: fetcher }).list(new AbortController().signal))
      .resolves.toEqual({ state: 'unavailable' });
  });

  test('rethrows caller cancellation instead of reporting an unavailable device', async () => {
    installDom();
    const stop = new AbortController();
    const { fetcher } = catalogues({
      [ORIGIN]: async () => {
        stop.abort();
        throw new DOMException('aborted', 'AbortError');
      },
    }, []);

    await expect(capability({ fetch: fetcher }).list(stop.signal)).rejects.toThrow();
  });

  test('does not query at all when the signal is already aborted', async () => {
    installDom();
    const { fetcher } = catalogues({
      [ORIGIN]: envelope(execution('device-1')),
    }, []);
    const stop = new AbortController();
    stop.abort();

    await expect(capability({ fetch: fetcher }).list(stop.signal)).rejects.toThrow();
    expect(fetcher).not.toHaveBeenCalled();
  });
});

describe('Xpod AI Connections host wiring', () => {
  test('exposes the capability bound to the runtime session fetch and current Pod', async () => {
    installDom();
    const authenticatedFetch = vi.fn(async (input: string | URL | Request) => {
      const url = new URL(String(input));
      if (url.pathname === '/v1/runs/device-pairings') return pairingsResponse([]);
      return envelope(execution('device-1'));
    }) as unknown as typeof fetch;
    const runtime = {
      session: {
        getSnapshot: () => ({ status: 'authenticated', webId: WEB_ID }),
        subscribe: () => () => undefined,
        fetch: authenticatedFetch,
      },
      pod: {},
      fetch: authenticatedFetch,
      state: { status: 'authenticated', webId: WEB_ID },
      login: vi.fn(async () => undefined),
      logout: vi.fn(async () => undefined),
      currentPod: {
        webId: WEB_ID, podUrl: POD_URL, database: {}, collections: 'ready',
      },
    } as unknown as XpodSolidRuntimeValue;
    const host = createXpodAiConnectionsHost(runtime);

    await expect(host.capabilities.aiNativeExecution!.list(new AbortController().signal))
      .resolves.toEqual({
        state: 'ready',
        devices: [{
          deviceId: 'device-1',
          executors: [{
            runner: 'acp:claude', label: 'Claude Code', version: '1.2.3',
            installed: true, probed: true, availability: 'unverified',
            authenticated: 'unknown', verified: false, quota: null, sessionRestore: 'load',
          }],
        }],
      });
    expect(authenticatedFetch).toHaveBeenCalledTimes(2);
    expect(String(vi.mocked(authenticatedFetch).mock.calls[0]?.[0])).toBe(`${ORIGIN}/api/tasks/execution`);
    expect(String(vi.mocked(authenticatedFetch).mock.calls[1]?.[0])).toBe(`${ORIGIN}/v1/runs/device-pairings`);
  });

  test('parses optional concurrency snapshot, drops malformed extras, and sends PATCH via setConcurrency', async () => {
    installDom();
    const concurrency = {
      limit: 20,
      defaultLimit: 16,
      mode: 'custom' as const,
      min: 1,
      max: 64,
      running: 2,
      waitingInput: 1,
      available: 18,
    };
    const calls: { url: string; init?: RequestInit }[] = [];
    const fetcher = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input));
      calls.push({ url: url.toString(), init });
      if (url.pathname === '/v1/runs/device-pairings') {
        return pairingsResponse([{ deviceId: 'paired-device', origin: PAIRED }]);
      }
      if (url.pathname === '/api/tasks/execution' && url.origin === ORIGIN) {
        return envelope({
          deviceId: 'local-device',
          executors: [executor],
          concurrency: { ...concurrency, secret: 'should-strip' },
        });
      }
      if (url.pathname === '/api/tasks/execution' && url.origin === PAIRED) {
        return envelope({
          deviceId: 'paired-device',
          executors: [executor],
          concurrency: { limit: -1, mode: 'invalid' },
        });
      }
      if (url.pathname === '/api/tasks/execution/concurrency') {
        const body = JSON.parse(String(init?.body)) as { maxConcurrentRuns: number | null };
        const next = body.maxConcurrentRuns === null
          ? { ...concurrency, limit: 16, mode: 'auto', available: 14 }
          : { ...concurrency, limit: body.maxConcurrentRuns, mode: 'custom', available: body.maxConcurrentRuns - 2 };
        return Response.json({ concurrency: next });
      }
      return new Response(null, { status: 404 });
    }) as unknown as typeof fetch;

    const cap = capability({ fetch: fetcher });
    const listed = await cap.list(new AbortController().signal);
    expect(listed).toEqual({
      state: 'ready',
      devices: [
        { deviceId: 'local-device', executors: [executor], concurrency },
        { deviceId: 'paired-device', executors: [executor] },
      ],
    });

    await expect(cap.setConcurrency!(0, new AbortController().signal, 'local-device')).rejects.toThrow();
    await expect(cap.setConcurrency!(12, new AbortController().signal, 'unknown-device')).rejects.toThrow();

    const updated = await cap.setConcurrency!(24, new AbortController().signal, 'local-device');
    expect(updated).toEqual({ ...concurrency, limit: 24, mode: 'custom', available: 22 });

    const patchCall = calls.find(c => c.url === `${ORIGIN}/api/tasks/execution/concurrency`);
    expect(patchCall?.init).toMatchObject({
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        'X-Xpod-Pod-Url': POD_URL,
      },
      credentials: 'omit',
      redirect: 'error',
      cache: 'no-store',
      body: JSON.stringify({ maxConcurrentRuns: 24 }),
    });

    const reset = await cap.setConcurrency!(null, new AbortController().signal, 'paired-device');
    expect(reset).toEqual({ ...concurrency, limit: 16, mode: 'auto', available: 14 });
    expect(calls.some(c => c.url === `${PAIRED}/api/tasks/execution/concurrency`)).toBe(true);
  });
});
