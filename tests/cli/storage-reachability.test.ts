import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const previousSolidHome = process.env.SOLID_HOME;
let directory: string;
let lookup: ReturnType<typeof vi.fn>;
let fetchBehavior: (url: URL) => Response | Promise<Response>;

beforeEach(() => {
  mkdirSync('.test-data', { recursive: true });
  directory = mkdtempSync(path.resolve('.test-data/storage-reachability-'));
  process.env.SOLID_HOME = directory;
  mkdirSync(path.join(directory, 'auth'));
  writeFileSync(path.join(directory, 'auth', 'credentials.json'), JSON.stringify({
    url: 'https://alice.pods.example/', webId: 'https://alice.pods.example/alice/profile/card#me',
    authType: 'client_credentials', secrets: { clientId: 'fixture-client', clientSecret: 'fixture-secret' },
  }), { mode: 0o600 });
  lookup = vi.fn();
  vi.resetModules();
  vi.doMock('node:dns/promises', () => ({ lookup }));
  fetchBehavior = () => new Response('ok');
  vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => fetchBehavior(new URL(String(input)))));
});

afterEach(() => {
  if (previousSolidHome === undefined) { delete process.env.SOLID_HOME; }
  else { process.env.SOLID_HOME = previousSolidHome; }
  vi.unstubAllGlobals(); vi.doUnmock('node:dns/promises'); vi.resetModules();
  rmSync(directory, { recursive: true, force: true });
});

const notFound = () => Object.assign(new Error('getaddrinfo ENOTFOUND'), { code: 'ENOTFOUND' });

describe('an unreachable storage device is not an expired session', () => {
  it('reports the device as unreachable when the token endpoint fails and the host does not resolve', async () => {
    fetchBehavior = () => { throw new TypeError('fetch failed'); };
    lookup.mockRejectedValue(notFound());
    const { requireAuthContext } = await import('../../packages/xpod-client/src/auth-context');
    await expect(requireAuthContext()).rejects.toMatchObject({
      code: 'storage_device_unreachable',
      message: expect.stringContaining('存放数据的设备不可达'),
    });
  });

  it('reports a 503 from discovery the same way, never as session expired', async () => {
    fetchBehavior = () => new Response('Service Unavailable', { status: 503 });
    lookup.mockRejectedValue(notFound());
    const { requireAuthContext } = await import('../../packages/xpod-client/src/auth-context');
    const error = await requireAuthContext().catch((e) => e);
    expect(error.code).toBe('storage_device_unreachable');
    expect(error.message).not.toMatch(/expired/i);
  });

  it('falls back to a generic connection error when the host resolves', async () => {
    fetchBehavior = () => { throw new TypeError('fetch failed'); };
    lookup.mockResolvedValue({ address: '203.0.113.7', family: 4 });
    const { requireAuthContext } = await import('../../packages/xpod-client/src/auth-context');
    await expect(requireAuthContext()).rejects.toMatchObject({ code: 'connection_failed' });
  });

  it('falls back to a generic connection error when name resolution times out', async () => {
    fetchBehavior = () => { throw new TypeError('fetch failed'); };
    lookup.mockImplementation(() => new Promise(() => undefined));
    vi.useFakeTimers();
    try {
      const { requireAuthContext } = await import('../../packages/xpod-client/src/auth-context');
      const pending = requireAuthContext().catch((e) => e);
      await vi.advanceTimersByTimeAsync(3_500);
      expect((await pending).code).toBe('connection_failed');
    } finally {
      vi.useRealTimers();
    }
  });

  it('still reports rejected credentials as an expired session', async () => {
    fetchBehavior = (url) => url.pathname.endsWith('openid-configuration')
      ? Response.json({ token_endpoint: 'https://alice.pods.example/.oidc/token' })
      : new Response('{"error":"invalid_client"}', { status: 401 });
    const { requireAuthContext } = await import('../../packages/xpod-client/src/auth-context');
    await expect(requireAuthContext()).rejects.toMatchObject({ code: 'auth_failed' });
    expect(lookup).not.toHaveBeenCalled();
  });

  it('authFetch names the device on a 503 only when the host does not resolve', async () => {
    const context = { accessToken: 't', baseUrl: 'https://alice.pods.example/', credentials: {} } as any;
    fetchBehavior = () => new Response('busy', { status: 503 });
    const { authFetch } = await import('../../packages/xpod-client/src/auth-context');

    lookup.mockRejectedValue(notFound());
    await expect(authFetch(context, 'https://alice.pods.example/data')).rejects.toMatchObject({
      code: 'storage_device_unreachable',
    });

    lookup.mockResolvedValue({ address: '203.0.113.7', family: 4 });
    const passthrough = await authFetch(context, 'https://alice.pods.example/data');
    expect(passthrough.status).toBe(503);
  });

  it('authFetch turns a network error into the unreachable-device error', async () => {
    const context = { accessToken: 't', baseUrl: 'https://alice.pods.example/', credentials: {} } as any;
    fetchBehavior = () => { throw new TypeError('fetch failed'); };
    lookup.mockRejectedValue(notFound());
    const { authFetch } = await import('../../packages/xpod-client/src/auth-context');
    await expect(authFetch(context, 'https://alice.pods.example/data')).rejects.toMatchObject({
      code: 'storage_device_unreachable',
    });
  });
});
