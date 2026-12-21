// @vitest-environment jsdom
//
// 只有**当前 provision target** 的权威绑定能证明就绪；其他 root、读失败都不能
// 被当作“没有存储”。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resolveFirstPodCurrentBindings } from './first-pod-current-bindings';

const ACCOUNT_ID = 'alice';
const BINDINGS = `/.account/account/${ACCOUNT_ID}/bindings/`;
const WEBID = `/.account/account/${ACCOUNT_ID}/webid/`;

function makeProvisionCode(payload: Record<string, unknown>): string {
  return `${btoa(JSON.stringify(payload)).replace(/=+$/gu, '')}.signature`;
}

function installProvisionContext(payload: Record<string, unknown>): void {
  window.__XPOD__ = { authenticating: false, provisionCode: makeProvisionCode(payload) };
}

function reset(): void {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  window.sessionStorage.clear();
  window.__XPOD__ = undefined;
}

beforeEach(reset);
afterEach(reset);

function requestPath(input: RequestInfo | URL): string {
  return new URL(String(input), window.location.origin).pathname;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

function controls(overrides: Record<string, string | undefined> = {}) {
  return { account: { id: ACCOUNT_ID, bindings: BINDINGS, webId: WEBID, ...overrides } };
}

const LIVE_CODE = { spUrl: 'https://node.example/', serviceToken: 'token', exp: Math.floor(Date.now() / 1000) + 3600 };

describe('resolveFirstPodCurrentBindings', () => {
  it('is ready for a durable binding on the current target root, even with an expired code', async () => {
    installProvisionContext({ spUrl: 'https://node-a.example/', spDomain: 'node-a.example', serviceToken: 'token', exp: 1 });
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      if (requestPath(input) === BINDINGS) {
        return jsonResponse({ bindings: [{ webId: 'https://id.example/alice/card#me', storageUrl: 'https://node-a.example/alice/' }] });
      }
      throw new Error(`Unexpected request ${requestPath(input)}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    const result = await resolveFirstPodCurrentBindings({ controls: controls(), idpIndex: '/.account/' });

    expect(result.status).toBe('ready');
    expect(result.bindings).toEqual([{ webId: 'https://id.example/alice/card#me', storageUrl: 'https://node-a.example/alice/' }]);
    expect(fetchMock.mock.calls.some(([input]) => requestPath(input) === WEBID)).toBe(false);
  });

  it('is ready when the live scoped lookup reports the Account storage on the current root', async () => {
    installProvisionContext(LIVE_CODE);
    const webId = 'https://node.example/alice/card#me';
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = requestPath(input);
      if (path === BINDINGS) return jsonResponse({ bindings: [] });
      if (path === WEBID) return jsonResponse({ webIdLinks: { [webId]: '/.account/webid/alice/' } });
      if (path === '/provision/webids') {
        expect(JSON.parse(String(init?.body))).toEqual({ webIds: [webId] });
        return jsonResponse({ entries: [{ webId, storageUrl: 'https://node.example/alice/' }] });
      }
      throw new Error(`Unexpected request ${path}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    const result = await resolveFirstPodCurrentBindings({ controls: controls(), idpIndex: '/.account/' });

    expect(result.status).toBe('ready');
    expect(result.bindings).toEqual([{ webId, storageUrl: 'https://node.example/alice/' }]);
  });

  it('is none when only another root is bound and the current target has nothing', async () => {
    installProvisionContext(LIVE_CODE);
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const path = requestPath(input);
      if (path === BINDINGS) {
        return jsonResponse({ bindings: [{ webId: 'https://cloud.example/owner/card#me', storageUrl: 'https://cloud.example/owner/' }] });
      }
      if (path === '/provision/webids') return jsonResponse({ entries: [] });
      throw new Error(`Unexpected request ${path}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    const result = await resolveFirstPodCurrentBindings({ controls: controls({ webId: undefined }), idpIndex: '/.account/' });

    expect(result).toEqual({ status: 'none', bindings: [] });
  });

  it('fails closed when the current target needs candidates but the WebID control is missing', async () => {
    installProvisionContext(LIVE_CODE);
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      if (requestPath(input) === BINDINGS) return jsonResponse({ bindings: [] });
      throw new Error(`Unexpected request ${requestPath(input)}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    const result = await resolveFirstPodCurrentBindings({ controls: controls({ webId: undefined }), idpIndex: '/.account/' });

    expect(result).toEqual({ status: 'unreadable', bindings: [] });
  });

  it('fails closed when the Account WebID read is broken', async () => {
    installProvisionContext(LIVE_CODE);
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const path = requestPath(input);
      if (path === BINDINGS) return jsonResponse({ bindings: [] });
      if (path === WEBID) return jsonResponse({ message: 'boom' }, 500);
      throw new Error(`Unexpected request ${path}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    const result = await resolveFirstPodCurrentBindings({ controls: controls(), idpIndex: '/.account/' });

    expect(result).toEqual({ status: 'unreadable', bindings: [] });
  });

  it('is none without a provision target and no durable pair, without reading the Pod inventory', async () => {
    window.__XPOD__ = undefined;
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      if (requestPath(input) === BINDINGS) return jsonResponse({ bindings: [] });
      throw new Error(`Unexpected request ${requestPath(input)}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    expect(await resolveFirstPodCurrentBindings({
      controls: controls({ pod: '/.account/account/alice/pod/' }),
      idpIndex: '/.account/',
    })).toEqual({ status: 'none', bindings: [] });
    expect(fetchMock.mock.calls.some(([input]) => requestPath(input) === '/.account/account/alice/pod/')).toBe(false);
  });

  it('is none when the Account only owns an edge Pod outside the server storage root', async () => {
    window.__XPOD__ = undefined;
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const path = requestPath(input);
      if (path === BINDINGS) {
        return jsonResponse({ bindings: [{
          webId: 'https://id.example/alice/card#me',
          storageUrl: 'https://edge.example/alice/',
        }] });
      }
      if (path === '/.account/account/alice/pod/') {
        return jsonResponse({
          pods: { 'https://edge.example/alice/': '/.account/pod/alice/' },
          storageRoot: 'https://current.example/',
        });
      }
      throw new Error(`Unexpected request ${path}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    expect(await resolveFirstPodCurrentBindings({
      controls: controls({ pod: '/.account/account/alice/pod/' }),
      idpIndex: '/.account/',
    })).toEqual({ status: 'none', bindings: [] });
  });

  it('is ready when the Account has a binding under the server storage root', async () => {
    window.__XPOD__ = undefined;
    const binding = {
      webId: 'https://id.example/alice/card#me',
      storageUrl: 'https://current.example/alice/',
    };
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const path = requestPath(input);
      if (path === BINDINGS) return jsonResponse({ bindings: [binding] });
      if (path === '/.account/account/alice/pod/') {
        return jsonResponse({
          pods: { 'https://current.example/alice/': '/.account/pod/alice/' },
          storageRoot: 'https://current.example/',
        });
      }
      throw new Error(`Unexpected request ${path}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    expect(await resolveFirstPodCurrentBindings({
      controls: controls({ pod: '/.account/account/alice/pod/' }),
      idpIndex: '/.account/',
    })).toEqual({ status: 'ready', bindings: [binding] });
  });

  it('returns only the bindings under the server storage root when both roots are bound', async () => {
    window.__XPOD__ = undefined;
    const current = {
      webId: 'https://id.example/alice/card#me',
      storageUrl: 'https://current.example/alice/',
    };
    const edge = {
      webId: 'https://id.example/alice/card#me',
      storageUrl: 'https://edge.example/alice/',
    };
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const path = requestPath(input);
      if (path === BINDINGS) return jsonResponse({ bindings: [edge, current] });
      if (path === '/.account/account/alice/pod/') {
        return jsonResponse({
          pods: {
            'https://edge.example/alice/': '/.account/pod/edge/',
            'https://current.example/alice/': '/.account/pod/alice/',
          },
          storageRoot: 'https://current.example/',
        });
      }
      throw new Error(`Unexpected request ${path}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    expect(await resolveFirstPodCurrentBindings({
      controls: controls({ pod: '/.account/account/alice/pod/' }),
      idpIndex: '/.account/',
    })).toEqual({ status: 'ready', bindings: [current] });
  });

  it.each([
    { name: 'network failure', read: () => Promise.reject(new Error('network unavailable')) },
    { name: 'HTTP error', read: () => Promise.resolve(jsonResponse({ message: 'boom' }, 500)) },
    { name: 'missing storageRoot field', read: () => Promise.resolve(jsonResponse({ pods: {} })) },
    { name: 'invalid storageRoot address', read: () => Promise.resolve(jsonResponse({ storageRoot: 'ftp://current.example/' })) },
  ])('is unreadable when the server storageRoot read has $name', async ({ read }) => {
    window.__XPOD__ = undefined;
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const path = requestPath(input);
      if (path === BINDINGS) {
        return jsonResponse({ bindings: [{
          webId: 'https://id.example/alice/card#me',
          storageUrl: 'https://current.example/alice/',
        }] });
      }
      if (path === '/.account/account/alice/pod/') return read();
      throw new Error(`Unexpected request ${path}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    expect(await resolveFirstPodCurrentBindings({
      controls: controls({ pod: '/.account/account/alice/pod/' }),
      idpIndex: '/.account/',
    })).toEqual({ status: 'unreadable', bindings: [] });
  });

  it('is unreadable when bindings exist without a controls.account.pod entry', async () => {
    window.__XPOD__ = undefined;
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      if (requestPath(input) === BINDINGS) {
        return jsonResponse({ bindings: [{
          webId: 'https://id.example/alice/card#me',
          storageUrl: 'https://current.example/alice/',
        }] });
      }
      throw new Error(`Unexpected request ${requestPath(input)}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    expect(await resolveFirstPodCurrentBindings({
      controls: controls({ pod: undefined }),
      idpIndex: '/.account/',
    })).toEqual({ status: 'unreadable', bindings: [] });
  });

  it('does not read the server storage root when a local provision target is known', async () => {
    installProvisionContext(LIVE_CODE);
    const binding = {
      webId: 'https://node.example/alice/card#me',
      storageUrl: 'https://node.example/alice/',
    };
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const path = requestPath(input);
      if (path === BINDINGS) return jsonResponse({ bindings: [binding] });
      if (path === '/.account/account/alice/pod/') throw new Error('Unexpected server storage root read');
      throw new Error(`Unexpected request ${path}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    expect(await resolveFirstPodCurrentBindings({
      controls: controls({ pod: '/.account/account/alice/pod/' }),
      idpIndex: '/.account/',
    })).toEqual({ status: 'ready', bindings: [binding] });
  });
});
