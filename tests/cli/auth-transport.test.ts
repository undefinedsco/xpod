import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const previousSolidHome = process.env.SOLID_HOME;
let directory: string;
let credentialsPath: string;
let stored: string;

beforeEach(() => {
  mkdirSync('.test-data', { recursive: true });
  directory = mkdtempSync(path.resolve('.test-data/auth-transport-'));
  process.env.SOLID_HOME = directory;
  mkdirSync(path.join(directory, 'auth'));
  credentialsPath = path.join(directory, 'auth', 'credentials.json');
  stored = JSON.stringify({
    url: 'https://pod.example/', webId: 'https://pod.example/alice/profile/card#me',
    authType: 'client_credentials', secrets: { clientId: 'fixture-client', clientSecret: 'fixture-secret' },
  });
  writeFileSync(credentialsPath, stored, { mode: 0o600 });
  vi.resetModules();
});

afterEach(() => {
  if (previousSolidHome === undefined) delete process.env.SOLID_HOME;
  else process.env.SOLID_HOME = previousSolidHome;
  vi.unstubAllGlobals();
  vi.resetModules();
  rmSync(directory, { recursive: true, force: true });
});

function healthyResponse(url: string): Response {
  return url.endsWith('openid-configuration')
    ? Response.json({ token_endpoint: 'https://pod.example/token' })
    : Response.json({ access_token: 'fixture-token', expires_in: 3600 });
}

describe('client credential transport failures', () => {
  it.each(['discovery', 'exchange', 'body'])('retries after %s interruption without replacing credentials', async (stage) => {
    let offline = true;
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      const discovery = url.endsWith('openid-configuration');
      if (offline && ((stage === 'discovery' && discovery) || (stage !== 'discovery' && !discovery))) {
        if (stage === 'body') {
          return new Response(new ReadableStream({ start(controller) { controller.error(new TypeError('terminated')); } }));
        }
        throw new TypeError('fetch failed');
      }
      return healthyResponse(url);
    }));
    const { requireAuthContext } = await import('../../packages/xpod-client/src/auth-context');
    await expect(requireAuthContext()).rejects.toMatchObject({ code: 'transport', exitCode: 1 });
    expect(readFileSync(credentialsPath, 'utf8')).toBe(stored);
    offline = false;
    await expect(requireAuthContext()).resolves.toMatchObject({ accessToken: 'fixture-token' });
  });

  it.each([408, 429, 500, 502, 503, 504].flatMap(status => ['discovery', 'exchange'].map(stage => ({ status, stage }))))('classifies $stage HTTP $status as transient without accepting a token', async ({ status, stage }) => {
    vi.stubGlobal('fetch', vi.fn(async (url: string) => stage === 'exchange' && url.endsWith('openid-configuration')
      ? healthyResponse(url) : new Response('', { status })));
    const { requireAuthContext } = await import('../../packages/xpod-client/src/auth-context');
    await expect(requireAuthContext()).rejects.toMatchObject({ code: 'transport' });
  });

  it.each([400, 401, 403])('keeps token endpoint rejection HTTP %i as auth_failed', async (status) => {
    vi.stubGlobal('fetch', vi.fn(async (url: string) => url.endsWith('openid-configuration')
      ? healthyResponse(url) : Response.json({ error: 'invalid_client' }, { status })));
    const { requireAuthContext } = await import('../../packages/xpod-client/src/auth-context');
    await expect(requireAuthContext()).rejects.toMatchObject({ code: 'auth_failed', exitCode: 2 });
  });

  it.each(['{}', 'not json'])('never accepts an invalid successful token response: %s', async (body) => {
    vi.stubGlobal('fetch', vi.fn(async (url: string) => url.endsWith('openid-configuration')
      ? healthyResponse(url) : new Response(body)));
    const { requireAuthContext } = await import('../../packages/xpod-client/src/auth-context');
    await expect(requireAuthContext()).rejects.toMatchObject({ code: 'auth_failed' });
  });

  it('does not reuse an old token after a forced refresh fails', async () => {
    const fetchMock = vi.fn(async (url: string) => healthyResponse(url));
    vi.stubGlobal('fetch', fetchMock);
    const { requireAuthContext } = await import('../../packages/xpod-client/src/auth-context');
    await requireAuthContext();
    fetchMock.mockRejectedValue(new TypeError('fetch failed'));
    await expect(requireAuthContext({ forceRefresh: true })).rejects.toMatchObject({ code: 'transport' });
    await expect(requireAuthContext()).rejects.toMatchObject({ code: 'transport' });
  });
});
