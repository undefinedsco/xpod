// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { act } from 'react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { MemoryRouter } from 'react-router-dom';
import { AuthContext, type AuthContextType } from '../context/AuthContextValue';
import { xpodFirstPodErrors } from '../auth/xpod-account-copy';
import { AccountPage } from './AccountPage';
import { webIdShortName } from '@undefineds.co/shared-ui';
import { peekConsentContinuation, saveConsentContinuation } from '../utils/safe-continuation';

function authValue(overrides: Partial<AuthContextType> = {}): AuthContextType {
  const authenticated = { status: 'authenticated' } as const;
  return {
    controls: {
      account: {
        webId: '/.account/account/web-id/',
      },
    },
    isInitializing: false,
    initError: null,
    idpIndex: '/.account/',
    isLoggedIn: true,
    authenticating: false,
    hasOidcPending: false,
    refetchControls: vi.fn(async () => undefined),
    retry: vi.fn(async () => undefined),
    logout: vi.fn(async () => undefined),
    accountState: authenticated,
    ...overrides,
  };
}

describe('AccountPage', () => {
  test('reads durable Account bindings even after an old creation code expires', async () => {
    sessionStorage.setItem('provisionCode', `${btoa(JSON.stringify({ exp: 1 }))}.signature`);
    const origin = window.location.origin;
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ bindings: [{
      webId: `${origin}/alice/profile/card#me`, storageUrl: `${origin}/alice/`,
    }] })));
    vi.stubGlobal('fetch', fetchMock);
    render(<AuthContext.Provider value={authValue({ controls: { account: {
      bindings: '/.account/account/bindings/',
    } } })}><MemoryRouter><AccountPage locale="en" /></MemoryRouter></AuthContext.Provider>);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(`${origin}/.account/account/bindings/`, expect.anything()));
    expect(fetchMock.mock.calls.some(([input]) => String(input).includes('/provision/'))).toBe(false);
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    sessionStorage.clear();
  });

  test('does not expose arbitrary WebID linking in the Xpod account product', () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ webIdLinks: {} }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    })));

    render(
      <AuthContext.Provider value={authValue()}>
        <MemoryRouter>
          <AccountPage locale="en" />
        </MemoryRouter>
      </AuthContext.Provider>,
    );

    expect(screen.queryByRole('button', { name: /link webid/i })).toBeNull();
    expect(screen.queryByLabelText(/webid url/i)).toBeNull();
  });

  test('fails closed without fetching external account controls with Account token headers', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({}), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    }));
    vi.stubGlobal('fetch', fetchMock);

    render(
      <AuthContext.Provider value={authValue({
        controls: {
          account: {
            webId: 'https://evil.example/.account/account/web-id/',
            pod: 'https://evil.example/.account/account/pod/',
            clientCredentials: 'https://evil.example/.account/client-credentials/',
          },
          password: {
            forgot: `${window.location.protocol}//user@${window.location.host}/.account/login/password/forgot/`,
          },
        },
      })}>
        <MemoryRouter>
          <AccountPage locale="en" />
        </MemoryRouter>
      </AuthContext.Provider>,
    );

    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    // Same-origin provisioning discovery is allowed, but external Account
    // controls must never be fetched and no request may carry the Account
    // token header.
    for (const call of fetchMock.mock.calls) {
      expect(String(call[0])).not.toContain('evil.example');
      const headers = (call[1]?.headers ?? {}) as Record<string, string>;
      expect(headers.authorization ?? headers.Authorization).toBeUndefined();
    }
    expect(screen.queryByRole('button', { name: /add pod/i })).toBeNull();
    expect(screen.queryByRole('button', { name: /new credential/i })).toBeNull();
    expect(screen.getByRole('link', { name: /change password/i }).getAttribute('href'))
      .toBe('/.account/login/password/forgot/');
  });

  test('fetches current-origin account controls through resolved absolute URLs', async () => {
    const origin = window.location.origin;
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/web-id/')) {
        return new Response(JSON.stringify({ webIdLinks: { [`${origin}/alice/profile/card#me`]: `${origin}/.account/web-id/alice/` } }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.endsWith('/pod/')) {
        return new Response(JSON.stringify({ pods: { [`${origin}/alice/`]: `${origin}/.account/pod/alice/` } }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ clientCredentials: {} }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    render(
      <AuthContext.Provider value={authValue({
        controls: {
          account: {
            webId: '/.account/account/web-id/',
            pod: '/.account/account/pod/',
            clientCredentials: '/.account/client-credentials/',
          },
        },
      })}>
        <MemoryRouter>
          <AccountPage locale="en" />
        </MemoryRouter>
      </AuthContext.Provider>,
    );

    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(3));

    expect(fetchMock.mock.calls.map(([input]) => String(input))).toEqual([
      `${origin}/.account/account/web-id/`,
      `${origin}/.account/account/pod/`,
      `${origin}/.account/client-credentials/`,
    ]);
  });

  test('fetches controls advertised by the authenticated Cloud Account index', async () => {
    const cloudAccountIndex = 'https://id.example/.account/';
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/web-id/')) {
        return new Response(JSON.stringify({
          webIdLinks: { 'https://id.example/alice/profile/card#me': 'https://id.example/.account/web-id/alice/' },
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (url.endsWith('/pod/')) {
        return new Response(JSON.stringify({ pods: {} }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ clientCredentials: {} }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    render(
      <AuthContext.Provider value={authValue({
        idpIndex: cloudAccountIndex,
        controls: {
          account: {
            webId: `${cloudAccountIndex}account/account-1/web-id/`,
            pod: `${cloudAccountIndex}account/account-1/pod/`,
            clientCredentials: `${cloudAccountIndex}account/account-1/client-credentials/`,
          },
        },
      })}>
        <MemoryRouter>
          <AccountPage locale="en" />
        </MemoryRouter>
      </AuthContext.Provider>,
    );

    await waitFor(() => {
      const link = screen.getByRole('link', { name: webIdShortName('https://id.example/alice/profile/card#me') });
      expect(link.getAttribute('href')).toBe('https://id.example/alice/profile/card#me');
      expect(screen.getByText('https://id.example/alice/profile/card#me')).toBeTruthy();
    });
    expect(fetchMock.mock.calls.map(([input]) => String(input))).toEqual([
      `${cloudAccountIndex}account/account-1/web-id/`,
      `${cloudAccountIndex}account/account-1/pod/`,
      `${cloudAccountIndex}account/account-1/client-credentials/`,
    ]);
  });

  test('uses the Account storage binding as the local Xpod identity and Pod fallback', async () => {
    const webId = 'https://id.undefineds.co/alice/profile/card#me';
    const storageUrl = 'https://node.example/alice/';
    const payload = btoa(JSON.stringify({
      spUrl: 'https://node.example/',
      serviceAccessToken: 'local-service-token',
      serviceAccessTokenExp: Math.floor(Date.now() / 1000) + 3600,
    })).replace(/\+/gu, '-').replace(/\//gu, '_').replace(/=+$/gu, '');
    const provisionCode = `${payload}.signature`;
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/provision/status')) {
        return new Response(JSON.stringify({ registered: true, provisionCode }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.endsWith('/provision/webids')) {
        return new Response(JSON.stringify({ entries: [{ webId, storageUrl }] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.endsWith('/bindings')) {
        return new Response(JSON.stringify({
          bindings: [{ webId, storageUrl }],
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (url.endsWith('/web-id/') || url.endsWith('/pod/')) {
        return new Response(JSON.stringify({ message: 'not available through this origin' }), {
          status: 503,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ clientCredentials: {} }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    render(
      <AuthContext.Provider value={authValue({
        controls: {
          account: {
            bindings: '/.account/account/bindings',
            webId: '/.account/account/web-id/',
            pod: '/.account/account/pod/',
            clientCredentials: '/.account/client-credentials/',
          },
        },
      })}>
        <MemoryRouter>
          <AccountPage locale="en" />
        </MemoryRouter>
      </AuthContext.Provider>,
    );

    const webIdLink = await screen.findByRole('link', { name: webIdShortName(webId) });
    expect(webIdLink.getAttribute('href')).toBe(webId);
    expect(screen.getByText(webId)).toBeTruthy();
    expect(screen.getByRole('link', { name: storageUrl })).toBeTruthy();
    expect(screen.queryByText('No Pods found. Create one to get started.')).toBeNull();
    expect(screen.queryByRole('button', { name: /delete pod/i })).toBeNull();
  });

  test('shows Cloud WebID and an empty local storage prompt instead of a fake sync banner', async () => {
    const payload = btoa(JSON.stringify({
      spUrl: 'https://node-0000.undefineds.co/',
      serviceToken: 'svc-local',
      spDomain: 'node-0000.undefineds.co',
    }));
    sessionStorage.setItem('provisionCode', `${payload}.sig`);
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/web-id/')) {
        return new Response(JSON.stringify({
          webIdLinks: { 'https://id.undefineds.co/gcloud/profile/card#me': 'https://id.undefineds.co/.account/web-id/gcloud/' },
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (url.endsWith('/pod/')) {
        return new Response(JSON.stringify({
          pods: { 'https://id.undefineds.co/gcloud/': 'https://id.undefineds.co/.account/pod/gcloud/' },
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (url.endsWith('/provision/webids')) {
        return new Response(JSON.stringify({ entries: [] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ clientCredentials: {} }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    render(
      <AuthContext.Provider value={authValue({
        controls: {
          account: {
            webId: '/.account/account/web-id/',
            pod: '/.account/account/pod/',
            clientCredentials: '/.account/client-credentials/',
          },
        },
      })}>
        <MemoryRouter>
          <AccountPage locale="en" />
        </MemoryRouter>
      </AuthContext.Provider>,
    );

    await waitFor(() => {
      expect(screen.getByRole('link', { name: webIdShortName('https://id.undefineds.co/gcloud/profile/card#me') })).toBeTruthy();
    });
    expect(screen.getByText('This device has no Pod yet. Create one to store data here.')).toBeTruthy();
    expect(screen.queryByText(/正在同步/)).toBeNull();
    sessionStorage.removeItem('provisionCode');
  });

  test('keeps the Cloud WebID visible when the provisioned Local Pod route is temporarily unreachable', async () => {
    const webId = 'https://id.undefineds.co/alice/profile/card#me';
    const payload = btoa(JSON.stringify({
      spUrl: 'https://node-unreachable.undefineds.co/',
      serviceToken: 'svc-local',
      spDomain: 'node-unreachable.undefineds.co',
    }));
    sessionStorage.setItem('provisionCode', `${payload}.sig`);
    const alertMock = vi.fn();
    vi.stubGlobal('alert', alertMock);
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/web-id/')) {
        return new Response(JSON.stringify({
          webIdLinks: { [webId]: 'https://id.undefineds.co/.account/web-id/alice/' },
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (url.endsWith('/pod/')) {
        return new Response(JSON.stringify({ pods: {} }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.endsWith('/provision/webids')) {
        throw new TypeError('fetch failed');
      }
      return new Response(JSON.stringify({ clientCredentials: {} }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    render(
      <AuthContext.Provider value={authValue({
        controls: {
          account: {
            webId: '/.account/account/web-id/',
            pod: '/.account/account/pod/',
            clientCredentials: '/.account/client-credentials/',
          },
        },
      })}>
        <MemoryRouter>
          <AccountPage locale="en" />
        </MemoryRouter>
      </AuthContext.Provider>,
    );

    expect(await screen.findByRole('link', { name: webIdShortName(webId) })).toBeTruthy();
    expect(screen.getByRole('alert').textContent).toContain(xpodFirstPodErrors.cloudRouteUnavailable);
    expect(screen.getByText('This device has no Pod yet. Create one to store data here.')).toBeTruthy();
    expect(alertMock).not.toHaveBeenCalled();
  });

  test('keeps client credential request failures scoped to the credential action', async () => {
    const webId = 'https://id.undefineds.co/alice/profile/card#me';
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (init?.method === 'POST' && url.endsWith('/client-credentials/')) {
        throw new TypeError('fetch failed');
      }
      if (url.endsWith('/web-id/')) {
        return new Response(JSON.stringify({
          webIdLinks: { [webId]: 'https://id.undefineds.co/.account/web-id/alice/' },
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (url.endsWith('/pod/')) {
        return new Response(JSON.stringify({ pods: {} }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ clientCredentials: {} }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    render(
      <AuthContext.Provider value={authValue({
        controls: {
          account: {
            webId: '/.account/account/web-id/',
            pod: '/.account/account/pod/',
            clientCredentials: '/.account/client-credentials/',
          },
        },
      })}>
        <MemoryRouter>
          <AccountPage locale="en" />
        </MemoryRouter>
      </AuthContext.Provider>,
    );

    await screen.findByRole('link', { name: webIdShortName(webId) });
    fireEvent.click(screen.getByRole('button', { name: /new credential/i }));
    fireEvent.change(screen.getByPlaceholderText('my-solid-client'), { target: { value: 'Workbench' } });
    fireEvent.click(screen.getByRole('button', { name: /^create$/i }));

    expect((await screen.findByRole('alert')).textContent).toContain('无法创建客户端凭据，请重试。');
    expect(screen.getByRole('alert').textContent).not.toContain(xpodFirstPodErrors.cloudRouteUnavailable);
  });

  // 设计第二部分 §4.1 / U04：创建只在统一的 Pod 管理页发生。
  // AccountPage 不再内嵌独立 prepare+POST 事务，入口只做导航。
  test('does not create or prepare a Pod from AccountPage; the entry only leads to Pod management', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/web-id/')) {
        return new Response(JSON.stringify({ webIdLinks: {} }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (url.endsWith('/pod/')) {
        return new Response(JSON.stringify({ pods: {} }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      return new Response(JSON.stringify({ clientCredentials: {} }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    });
    vi.stubGlobal('fetch', fetchMock);

    render(
      <AuthContext.Provider value={authValue({
        controls: {
          account: {
            webId: '/.account/account/web-id/',
            pod: '/.account/account/pod/',
            clientCredentials: '/.account/client-credentials/',
          },
        },
      })}>
        <MemoryRouter>
          <AccountPage locale="en" />
        </MemoryRouter>
      </AuthContext.Provider>,
    );

    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    const entry = await screen.findByRole('button', { name: /open xpod workspace/i });
    fireEvent.click(entry);

    // 不发起任何写请求，也不触发 provisioning。
    expect(fetchMock.mock.calls.some(([, init]) => init?.method === 'POST')).toBe(false);
    expect(fetchMock.mock.calls.some(([input]) => String(input).includes('/provision/'))).toBe(false);
    // 旧的 Pod 名称输入框不再存在。
    expect(screen.queryByPlaceholderText('my-pod')).toBeNull();
  });

  test('uses theme tokens instead of light-only product colors', () => {
    const source = readFileSync(join(process.cwd(), 'ui/src/pages/AccountPage.tsx'), 'utf8');

    expect(source).toContain('bg-background');
    expect(source).toContain('bg-card');
    expect(source).toContain('text-foreground');
    expect(source).toContain('text-muted-foreground');
    expect(source).toContain('bg-primary');
    expect(source).not.toMatch(/bg-white|bg-zinc|text-zinc|border-zinc|divide-zinc|#7C4DFF|#6B3FE8/);
  });

  test('does not present Solid client credentials as Xpod API Keys', () => {
    const source = readFileSync(join(process.cwd(), 'ui/src/pages/AccountPage.tsx'), 'utf8');

    expect(source).not.toContain('generateApiKey');
    expect(source).not.toContain('New API Key Created');
    expect(source).not.toContain('/chat/completions · /responses · /models');
    expect(source).not.toContain('Authorization: Bearer sk-xxx');
  });

  test('默认 zh-CN；日常管理入口只存 Account 续接并进入重管理页', async () => {
    window.localStorage.clear();
    window.sessionStorage.clear();
    const browserWindow = window;
    // The URL even looks like a consent route, but the provider reports no
    // pending authorization: daily management must not fabricate a task.
    const navigation = { href: browserWindow.location.href, origin: browserWindow.location.origin, pathname: '/.account/interaction/flow-nine/oidc/consent/' };
    const facade = Object.create(browserWindow);
    Object.defineProperty(facade, 'location', { value: navigation });
    vi.stubGlobal('window', facade);
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({}), {
      status: 200, headers: { 'Content-Type': 'application/json' },
    })));

    render(
      <AuthContext.Provider value={authValue({ controls: { account: {
        pod: '/.account/account/alice/pod/',
        logout: '/.account/account/alice/logout/',
      } } })}>
        <MemoryRouter><AccountPage /></MemoryRouter>
      </AuthContext.Provider>,
    );

    // 没有显式 locale 时默认中文。
    expect(await screen.findByText('账号总览')).toBeTruthy();
    fireEvent.click(await screen.findByRole('button', { name: '桌面管理入口' }));
    expect(navigation.href).toBe('/settings/pod');
    const record = JSON.parse(window.sessionStorage.getItem('xpod.safe-continuation.management.v2') ?? 'null');
    expect(record?.accountId).toBe('alice');
    expect(record?.returnTo).toBe('/.account/interaction/flow-nine/account/');
    expect(record?.kind).toBe('management');
    expect(window.sessionStorage.getItem('xpod.safe-continuation.consent.v2')).toBeNull();
  });

  test('从授权上下文进入管理时写入 consent 续接，保留原 interaction 与回程', async () => {
    window.localStorage.clear();
    window.sessionStorage.clear();
    const browserWindow = window;
    const interactionPath = '/.account/interaction/flow-nine/oidc/consent/';
    const navigation = { href: `${browserWindow.location.origin}${interactionPath}`, origin: browserWindow.location.origin, pathname: interactionPath };
    const facade = Object.create(browserWindow);
    Object.defineProperty(facade, 'location', { value: navigation });
    vi.stubGlobal('window', facade);
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({}), {
      status: 200, headers: { 'Content-Type': 'application/json' },
    })));

    render(
      <AuthContext.Provider value={authValue({ hasOidcPending: true, controls: { account: {
        pod: '/.account/account/alice/pod/',
        logout: '/.account/account/alice/logout/',
      } } })}>
        <MemoryRouter><AccountPage /></MemoryRouter>
      </AuthContext.Provider>,
    );

    fireEvent.click(await screen.findByRole('button', { name: '桌面管理入口' }));
    const record = JSON.parse(window.sessionStorage.getItem('xpod.safe-continuation.consent.v2') ?? 'null');
    expect(record?.accountId).toBe('alice');
    expect(record?.interaction).toBe('/.account/interaction/flow-nine');
    expect(record?.returnTo).toBe('/.account/interaction/flow-nine/oidc/consent/');
  });
  /**
   * A Pod has two authority sources: the bindings listing (WebID ↔ storage URL)
   * and the Pod inventory (separate owner and deletion capabilities). Explicit
   * deletion controls must survive merging onto the same binding row.
   */
  test('merges the explicit Pod deletion capability onto the binding row', async () => {
    const origin = window.location.origin;
    const webId = `${origin}/alice/profile/card#me`;
    const storageUrl = `${origin}/alice/`;
    const podResource = `${origin}/.account/account/alice/pod/alice/`;
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/bindings/')) {
        return new Response(JSON.stringify({ bindings: [{ webId, storageUrl }] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (url.endsWith('/pod/') && init?.method !== 'DELETE') {
        return new Response(JSON.stringify({ pods: { [storageUrl]: podResource }, podDeletionControls: { [storageUrl]: podResource } }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (url === podResource && init?.method === 'DELETE') {
        return new Response(null, { status: 204 });
      }
      return new Response(JSON.stringify({ clientCredentials: {} }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    });
    vi.stubGlobal('fetch', fetchMock);
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(true);

    render(
      <AuthContext.Provider value={authValue({ controls: { account: {
        bindings: '/.account/account/alice/bindings/',
        pod: '/.account/account/alice/pod/',
      } } })}>
        <MemoryRouter><AccountPage locale="zh-CN" /></MemoryRouter>
      </AuthContext.Provider>,
    );

    const webIdLink = await screen.findByRole('link', { name: webIdShortName(webId) });
    expect(webIdLink.getAttribute('href')).toBe(webId);
    // Only an explicit deletion capability drives removal; owner URLs are not sufficient.
    const deleteButton = await screen.findByRole('button', { name: new RegExp(`删除 Pod ${webIdShortName(webId)}`) });
    fireEvent.click(deleteButton);
    const dialog = await screen.findByRole('dialog', { name: '删除 Pod' });
    expect(confirmSpy).not.toHaveBeenCalled();
    expect(fetchMock.mock.calls.some(([, init]) => init?.method === 'DELETE')).toBe(false);
    fireEvent.click(within(dialog).getByRole('button', { name: '删除 Pod', exact: true }));
    await waitFor(() => expect(fetchMock.mock.calls.some(([input, init]) => String(input) === podResource && init?.method === 'DELETE')).toBe(true));
    // The storage URL itself must never be used as the management address.
    expect(fetchMock.mock.calls.some(([input, init]) => String(input) === storageUrl && init?.method === 'DELETE')).toBe(false);
    confirmSpy.mockRestore();
  });

  test('keeps the Pod when the user cancels the confirmation', async () => {
    const origin = window.location.origin;
    const webId = `${origin}/alice/profile/card#me`;
    const storageUrl = `${origin}/alice/`;
    const podResource = `${origin}/.account/account/alice/pod/alice/`;
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/bindings/')) {
        return new Response(JSON.stringify({ bindings: [{ webId, storageUrl }] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (url.endsWith('/pod/') && init?.method !== 'DELETE') {
        return new Response(JSON.stringify({ pods: { [storageUrl]: podResource }, podDeletionControls: { [storageUrl]: podResource } }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      return new Response(JSON.stringify({ clientCredentials: {} }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    });
    vi.stubGlobal('fetch', fetchMock);
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(false);

    render(
      <AuthContext.Provider value={authValue({ controls: { account: {
        bindings: '/.account/account/alice/bindings/',
        pod: '/.account/account/alice/pod/',
      } } })}>
        <MemoryRouter><AccountPage locale="zh-CN" /></MemoryRouter>
      </AuthContext.Provider>,
    );

    fireEvent.click(await screen.findByRole('button', { name: new RegExp(`删除 Pod ${webIdShortName(webId)}`) }));
    const dialog = await screen.findByRole('dialog', { name: '删除 Pod' });
    fireEvent.click(within(dialog).getByRole('button', { name: '取消', exact: true }));
    await act(async () => { await Promise.resolve(); });
    expect(fetchMock.mock.calls.some(([, init]) => init?.method === 'DELETE')).toBe(false);
    expect(confirmSpy).not.toHaveBeenCalled();
    confirmSpy.mockRestore();
  });

  test('an old server advertising only owner management offers no removal action', async () => {
    const origin = window.location.origin;
    const webId = `${origin}/alice/profile/card#me`;
    const storageUrl = `${origin}/alice/`;
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/bindings/')) {
        return new Response(JSON.stringify({ bindings: [{ webId, storageUrl }] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      return new Response(JSON.stringify({ pods: { [storageUrl]: `${origin}/.account/pod/alice/` } }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }));

    render(
      <AuthContext.Provider value={authValue({ controls: { account: {
        bindings: '/.account/account/alice/bindings/',
        pod: '/.account/account/alice/pod/',
      } } })}>
        <MemoryRouter><AccountPage locale="zh-CN" /></MemoryRouter>
      </AuthContext.Provider>,
    );

    await screen.findByRole('link', { name: webIdShortName(webId) });
    expect(screen.queryByRole('button', { name: /删除 Pod/ })).toBeNull();
  });

  test('keeps a real Pod visible when it cannot be linked to any WebID', async () => {
    const origin = window.location.origin;
    const webId = `${origin}/alice/profile/card#me`;
    const storageUrl = `${origin}/alice/`;
    const orphanStorage = `${origin}/backup/`;
    const orphanResource = `${origin}/.account/account/alice/pod/backup/`;
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/bindings/')) {
        return new Response(JSON.stringify({ bindings: [{ webId, storageUrl }] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (url.endsWith('/pod/') && init?.method !== 'DELETE') {
        return new Response(JSON.stringify({ pods: { [storageUrl]: `${origin}/.account/account/alice/pod/alice/`, [orphanStorage]: orphanResource }, podDeletionControls: { [orphanStorage]: orphanResource } }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      return new Response(JSON.stringify({ clientCredentials: {} }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }));

    render(
      <AuthContext.Provider value={authValue({ controls: { account: {
        bindings: '/.account/account/alice/bindings/',
        pod: '/.account/account/alice/pod/',
      } } })}>
        <MemoryRouter><AccountPage locale="zh-CN" /></MemoryRouter>
      </AuthContext.Provider>,
    );

    // The unlinked Pod is shown as its own storage row, not silently dropped and
    // not dressed up as a WebID identity.
    const orphanLink = await screen.findByRole('link', { name: /backup/ });
    expect(orphanLink.getAttribute('href')).toBe(orphanStorage);
    expect(screen.getByRole('button', { name: /删除 Pod backup/ })).toBeTruthy();
  });

  test('daily management drops a leftover consent task so the heavy page cannot resume it', async () => {
    window.localStorage.clear();
    window.sessionStorage.clear();
    const browserWindow = window;
    const navigation = { href: browserWindow.location.href, origin: browserWindow.location.origin, pathname: '/.account/account/' };
    const facade = Object.create(browserWindow);
    Object.defineProperty(facade, 'location', { value: navigation });
    vi.stubGlobal('window', facade);
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({}), {
      status: 200, headers: { 'Content-Type': 'application/json' },
    })));

    // A still-valid consent task queued earlier for this same Account.
    saveConsentContinuation({
      accountId: 'alice',
      interaction: '/.account/interaction/flow-nine',
      returnTo: '/.account/interaction/flow-nine/oidc/consent/',
    });
    expect(peekConsentContinuation({ accountId: 'alice' })).not.toBeNull();

    render(
      <AuthContext.Provider value={authValue({ hasOidcPending: false, controls: { account: {
        pod: '/.account/account/alice/pod/',
        logout: '/.account/account/alice/logout/',
      } } })}>
        <MemoryRouter><AccountPage locale="zh-CN" /></MemoryRouter>
      </AuthContext.Provider>,
    );

    fireEvent.click(await screen.findByRole('button', { name: '桌面管理入口' }));
    // The explicit daily intent is the only source of navigation.
    expect(peekConsentContinuation({ accountId: 'alice' })).toBeNull();
    const record = JSON.parse(window.sessionStorage.getItem('xpod.safe-continuation.management.v2') ?? 'null');
    expect(record?.kind).toBe('management');
    expect(record?.accountId).toBe('alice');
  });

  /**
   * The local provision scope filters *which* storage may show; it must not drop
   * the management address the account inventory already advertised for the very
   * same storage URL. Otherwise the local branch loses the only delete address.
   */
  test('local provision scope keeps the advertised Pod management address', async () => {
    window.sessionStorage.clear();
    const origin = window.location.origin;
    const webId = `${origin}/alice/profile/card#me`;
    const storageUrl = `${origin}/alice/`;
    const podResource = `${origin}/.account/account/alice/pod/alice/`;
    const outsideStorage = 'https://other.example/backup/';
    const outsideResource = `${origin}/.account/account/alice/pod/backup/`;
    const provisionCode = `${btoa(JSON.stringify({ spUrl: `${origin}/`, serviceToken: 'local-service-token', exp: Math.floor(Date.now() / 1000) + 3600 }))}.signature`;
    window.sessionStorage.setItem('provisionCode', provisionCode);

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/provision/webids')) {
        return new Response(JSON.stringify({ entries: [{ webId, storageUrl, storageMode: 'local' }] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (url.endsWith('/bindings/')) {
        return new Response(JSON.stringify({ bindings: [{ webId, storageUrl }] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (url.endsWith('/pod/') && init?.method !== 'DELETE') {
        return new Response(JSON.stringify({ pods: { [storageUrl]: podResource, [outsideStorage]: outsideResource }, podDeletionControls: { [storageUrl]: podResource, [outsideStorage]: outsideResource } }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (url === podResource && init?.method === 'DELETE') {
        return new Response(null, { status: 204 });
      }
      return new Response(JSON.stringify({ clientCredentials: {} }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    });
    vi.stubGlobal('fetch', fetchMock);
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(false);

    render(
      <AuthContext.Provider value={authValue({ controls: { account: {
        bindings: '/.account/account/alice/bindings/',
        pod: '/.account/account/alice/pod/',
        webId: '/.account/account/alice/web-id/',
      } } })}>
        <MemoryRouter><AccountPage locale="zh-CN" /></MemoryRouter>
      </AuthContext.Provider>,
    );

    await screen.findByRole('link', { name: webIdShortName(webId) });
    // The scoped branch must still show the inventory's advertised action.
    const deleteButton = await screen.findByRole('button', { name: new RegExp(`删除 Pod ${webIdShortName(webId)}`) });
    // Storage outside the local scope is filtered out, even though the inventory listed it.
    expect(screen.queryByRole('link', { name: /other\.example/ })).toBeNull();

    // Cancelling the confirmation must not delete anything.
    fireEvent.click(deleteButton);
    const dialog = await screen.findByRole('dialog', { name: '删除 Pod' });
    fireEvent.click(within(dialog).getByRole('button', { name: '取消', exact: true }));
    await act(async () => { await Promise.resolve(); });
    expect(fetchMock.mock.calls.some(([, init]) => init?.method === 'DELETE')).toBe(false);

    confirmSpy.mockReturnValue(true);
    fireEvent.click(deleteButton);
    fireEvent.click(within(await screen.findByRole('dialog', { name: '删除 Pod' })).getByRole('button', { name: '删除 Pod', exact: true }));
    await waitFor(() => expect(fetchMock.mock.calls.some(([input, init]) => String(input) === podResource && init?.method === 'DELETE')).toBe(true));
    // Never the storage URL, never the out-of-scope inventory address.
    expect(fetchMock.mock.calls.some(([input, init]) => String(input) === storageUrl && init?.method === 'DELETE')).toBe(false);
    expect(fetchMock.mock.calls.some(([input, init]) => String(input) === outsideResource && init?.method === 'DELETE')).toBe(false);
    expect(confirmSpy).not.toHaveBeenCalled();
    confirmSpy.mockRestore();
  });

  test('local provision scope shows a Pod with no advertised address but offers no removal', async () => {
    window.sessionStorage.clear();
    const origin = window.location.origin;
    const webId = `${origin}/alice/profile/card#me`;
    const storageUrl = `${origin}/alice/`;
    const provisionCode = `${btoa(JSON.stringify({ spUrl: `${origin}/`, serviceToken: 'local-service-token', exp: Math.floor(Date.now() / 1000) + 3600 }))}.signature`;
    window.sessionStorage.setItem('provisionCode', provisionCode);

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/provision/webids')) {
        return new Response(JSON.stringify({ entries: [{ webId, storageUrl, storageMode: 'local' }] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (url.endsWith('/bindings/')) {
        return new Response(JSON.stringify({ bindings: [{ webId, storageUrl }] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (url.endsWith('/pod/') && init?.method !== 'DELETE') {
        return new Response(JSON.stringify({ pods: {} }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      return new Response(JSON.stringify({ clientCredentials: {} }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    });
    vi.stubGlobal('fetch', fetchMock);

    render(
      <AuthContext.Provider value={authValue({ controls: { account: {
        bindings: '/.account/account/alice/bindings/',
        pod: '/.account/account/alice/pod/',
        webId: '/.account/account/alice/web-id/',
      } } })}>
        <MemoryRouter><AccountPage locale="zh-CN" /></MemoryRouter>
      </AuthContext.Provider>,
    );

    expect(await screen.findByRole('link', { name: storageUrl, exact: true })).toBeTruthy();
    expect(screen.queryByRole('button', { name: /删除 Pod/ })).toBeNull();
  });
});

describe('Account Pod deletion confirmation', () => {
  afterEach(() => { cleanup(); vi.unstubAllGlobals(); sessionStorage.clear(); });

  async function setup(remove: () => Promise<Response>, assertAccount = vi.fn()) {
    const origin = window.location.origin;
    const storageUrl = `${origin}/alice/`;
    const deletionUrl = `${origin}/.account/delete/alice/`;
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === 'DELETE') return remove();
      if (String(input).endsWith('/bindings/')) return Response.json({ bindings: [{ webId: `${storageUrl}profile/card#me`, storageUrl }] });
      if (String(input).endsWith('/pod/')) return Response.json({ pods: { [storageUrl]: `${origin}/.account/owner/alice/` }, podDeletionControls: { [storageUrl]: deletionUrl } });
      return Response.json({});
    });
    vi.stubGlobal('fetch', fetchMock);
    render(<AuthContext.Provider value={authValue({ bindAccountCapability: () => assertAccount, controls: { account: {
      bindings: '/.account/bindings/', pod: '/.account/pod/',
    } } })}><MemoryRouter><AccountPage locale="zh-CN" /></MemoryRouter></AuthContext.Provider>);
    fireEvent.click(await screen.findByRole('button', { name: /删除 Pod alice/ }));
    const dialog = await screen.findByRole('dialog', { name: '删除 Pod' });
    return { dialog, fetchMock, deletionUrl };
  }

  test('keeps failures retryable, translates known errors, and uses only the deletion capability', async () => {
    const remove = vi.fn().mockResolvedValueOnce(Response.json({ message: 'POD_DELETE_NODE_UNAVAILABLE' }, { status: 503 }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }));
    const { dialog, fetchMock, deletionUrl } = await setup(remove);
    fireEvent.click(within(dialog).getByRole('button', { name: '删除 Pod', exact: true }));
    expect((await within(dialog).findByRole('alert')).textContent).toContain('请确认设备在线');
    fireEvent.click(within(dialog).getByRole('button', { name: '删除 Pod', exact: true }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(remove).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls.filter(([, init]) => init?.method === 'DELETE').map(([url]) => url)).toEqual([deletionUrl, deletionUrl]);
  });

  test('disables actions and blocks duplicate submission while deletion is pending', async () => {
    let resolve!: (response: Response) => void;
    const remove = vi.fn(() => new Promise<Response>((done) => { resolve = done; }));
    const { dialog } = await setup(remove);
    const confirm = within(dialog).getByRole('button', { name: '删除 Pod', exact: true });
    fireEvent.click(confirm);
    fireEvent.click(confirm);
    await waitFor(() => expect(remove).toHaveBeenCalledTimes(1));
    expect((within(dialog).getByRole('button', { name: '取消' }) as HTMLButtonElement).disabled).toBe(true);
    expect((within(dialog).getByRole('button', { name: '正在删除…' }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.keyDown(dialog, { key: 'Escape' });
    expect(screen.getByRole('dialog')).toBeTruthy();
    await act(async () => { resolve(Response.json({ message: 'private server details' }, { status: 500 })); });
    expect(within(dialog).getByRole('alert').textContent).toBe('无法删除 Pod，请重试。');
  });

  test('rejects a stale account capability before issuing DELETE', async () => {
    const assertAccount = vi.fn();
    const remove = vi.fn(async () => new Response(null, { status: 204 }));
    const { dialog, fetchMock } = await setup(remove, assertAccount);
    assertAccount.mockImplementation(() => { throw new Error('xpod-account-session-changed'); });
    fireEvent.click(within(dialog).getByRole('button', { name: '删除 Pod', exact: true }));
    expect((await within(dialog).findByRole('alert')).textContent).toContain('当前账号或操作已失效');
    expect(fetchMock.mock.calls.some(([, init]) => init?.method === 'DELETE')).toBe(false);
  });
});

describe('legacy Pod deletion authorization', () => {
  afterEach(() => { cleanup(); vi.unstubAllGlobals(); sessionStorage.clear(); });
  test('offers an independent authorization action and rejects an off-device destination', async () => {
    const origin = window.location.origin;
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === 'POST') return Response.json({ deletionAuthorization: {
        challenge: 'opaque', podName: 'alice', expiresAt: Date.now() + 60000,
        localManagementUrl: 'https://evil.test/settings/pod?deletionAuthorization=opaque&podName=alice',
      } });
      if (String(input).endsWith('/bindings/')) return Response.json({ bindings: [{ webId: 'https://node.test/alice/profile/card#me', storageUrl: 'https://node.test/alice/' }] });
      return Response.json({ pods: { 'https://node.test/alice/': `${origin}/.account/pod/alice/` }, podDeletionAuthorizationControls: { 'https://node.test/alice/': `${origin}/.account/pod/alice/` } });
    });
    vi.stubGlobal('fetch', fetchMock);
    render(<AuthContext.Provider value={authValue({ controls: { account: { bindings: '/.account/bindings/', pod: '/.account/pod/' } } })}>
      <MemoryRouter><AccountPage locale="zh-CN" /></MemoryRouter></AuthContext.Provider>);
    const action = await screen.findByRole('button', { name: '启用删除 alice' });
    expect(screen.queryByRole('button', { name: /^删除 Pod/ })).toBeNull();
    expect(fetchMock.mock.calls.some(([, init]) => init?.method === 'POST')).toBe(false);
    fireEvent.click(action);
    expect((await screen.findByRole('alert')).textContent).toContain('无法打开设备授权页面');
    const requests = fetchMock.mock.calls.filter(([, init]) => init?.method === 'POST');
    expect(requests).toHaveLength(1);
    expect(JSON.parse(String(requests[0][1]?.body))).toEqual({ action: 'requestDeletionAuthorization' });
    expect(fetchMock.mock.calls.some(([, init]) => init?.method === 'DELETE')).toBe(false);
  });

  test('resolves CSS credential labels to advertised detail resources, even for WebIDs absent from the WebID inventory', async () => {
    const origin = window.location.origin;
    const collectionUrl = `${origin}/.account/client-credentials/`;
    const detailUrl = `${collectionUrl}credential-detail-7/`;
    const orphanWebId = `${origin}/gbb-mini/profile/card#me`;
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/web-id/')) {
        return new Response(JSON.stringify({ webIdLinks: { [`${origin}/gtest/profile/card#me`]: `${origin}/.account/web-id/gtest/` } }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      // The installed CSS CreateClientCredentialsHandler#getView advertises
      // `{ [label]: detailPath }`; the label is not a resource.
      if (url === collectionUrl) {
        return new Response(JSON.stringify({ clientCredentials: { 'gbb-mini_7': detailUrl } }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      // ClientCredentialsDetailsHandler answers `{ id: label, webId }` only.
      if (url === detailUrl) {
        return new Response(JSON.stringify({ id: 'gbb-mini_7', webId: orphanWebId }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      throw new Error(`unexpected request ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    render(
      <AuthContext.Provider value={authValue({ controls: { account: {
        webId: '/.account/account/web-id/',
        clientCredentials: '/.account/client-credentials/',
      } } })}>
        <MemoryRouter><AccountPage locale="en" /></MemoryRouter>
      </AuthContext.Provider>,
    );

    expect(await screen.findByText('gbb-mini_7')).toBeTruthy();
    // The advertised detail path is the resource, never the collection label.
    expect(fetchMock.mock.calls.some(([input]) => String(input) === detailUrl)).toBe(true);
    expect(fetchMock.mock.calls.some(([input]) => String(input) === `${collectionUrl}gbb-mini_7/`)).toBe(false);
    expect(screen.queryByText('No client credentials found.')).toBeNull();
  });

  test('surfaces a credential listing error instead of the empty state', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/client-credentials/')) {
        return new Response(JSON.stringify({ message: 'unavailable' }), {
          status: 500,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ webIdLinks: {} }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    render(
      <AuthContext.Provider value={authValue({ controls: { account: {
        webId: '/.account/account/web-id/',
        clientCredentials: '/.account/client-credentials/',
      } } })}>
        <MemoryRouter><AccountPage locale="en" /></MemoryRouter>
      </AuthContext.Provider>,
    );

    expect(await screen.findByText('Could not load client credentials. Try again.')).toBeTruthy();
    expect(screen.queryByText('No client credentials found.')).toBeNull();
  });

  test('shows the authoritative empty credential inventory as empty, not as an error', async () => {
    const origin = window.location.origin;
    const webId = `${origin}/alice/profile/card#me`;
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/web-id/')) return Response.json({ webIdLinks: { [webId]: `${origin}/.account/web-id/alice/` } });
      if (url.endsWith('/client-credentials/')) return Response.json({ clientCredentials: {} });
      return Response.json({});
    }));

    render(
      <AuthContext.Provider value={authValue({ controls: { account: {
        webId: '/.account/account/web-id/',
        clientCredentials: '/.account/client-credentials/',
      } } })}>
        <MemoryRouter><AccountPage locale="en" /></MemoryRouter>
      </AuthContext.Provider>,
    );

    expect(await screen.findByRole('link', { name: webIdShortName(webId) })).toBeTruthy();
    expect(await screen.findByText('No client credentials found.')).toBeTruthy();
    expect(screen.queryByText('Could not load client credentials. Try again.')).toBeNull();
  });

  test('keeps the valid WebID section when the credential collection read fails at the network layer', async () => {
    const origin = window.location.origin;
    const webId = `${origin}/alice/profile/card#me`;
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/web-id/')) return Response.json({ webIdLinks: { [webId]: `${origin}/.account/web-id/alice/` } });
      if (url.endsWith('/client-credentials/')) throw new TypeError('fetch failed');
      return Response.json({});
    }));

    render(
      <AuthContext.Provider value={authValue({ controls: { account: {
        webId: '/.account/account/web-id/',
        clientCredentials: '/.account/client-credentials/',
      } } })}>
        <MemoryRouter><AccountPage locale="en" /></MemoryRouter>
      </AuthContext.Provider>,
    );

    expect(await screen.findByRole('link', { name: webIdShortName(webId) })).toBeTruthy();
    expect(await screen.findByText('Could not load client credentials. Try again.')).toBeTruthy();
    expect(screen.queryByText('No client credentials found.')).toBeNull();
    // The page-level load failure literal stays absent: only the credential
    // section reports the failure.
    expect(screen.queryByText('无法加载账号信息，请重试。')).toBeNull();
  });

  test('fails an authenticated detail that cannot prove its WebID instead of showing an empty inventory', async () => {
    const origin = window.location.origin;
    const webId = `${origin}/alice/profile/card#me`;
    const collectionUrl = `${origin}/.account/client-credentials/`;
    const detailUrl = `${collectionUrl}credential-1/`;
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/web-id/')) return Response.json({ webIdLinks: { [webId]: `${origin}/.account/web-id/alice/` } });
      if (url === collectionUrl) return Response.json({ clientCredentials: { alice_1: detailUrl } });
      // A successful detail with the right id but no owner WebID is not proof
      // of an empty Account; the overview must report it as a failed read.
      if (url === detailUrl) return Response.json({ id: 'alice_1' });
      return Response.json({});
    }));

    render(
      <AuthContext.Provider value={authValue({ controls: { account: {
        webId: '/.account/account/web-id/',
        clientCredentials: '/.account/client-credentials/',
      } } })}>
        <MemoryRouter><AccountPage locale="en" /></MemoryRouter>
      </AuthContext.Provider>,
    );

    expect(await screen.findByRole('link', { name: webIdShortName(webId) })).toBeTruthy();
    expect(await screen.findByText('Could not load client credentials. Try again.')).toBeTruthy();
    expect(screen.queryByText('No client credentials found.')).toBeNull();
  });

  test('keeps the valid WebID section when an authenticated credential detail read fails', async () => {
    const origin = window.location.origin;
    const webId = `${origin}/alice/profile/card#me`;
    const collectionUrl = `${origin}/.account/client-credentials/`;
    const detailUrl = `${collectionUrl}credential-1/`;
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/web-id/')) {
        return Response.json({ webIdLinks: { [webId]: `${origin}/.account/web-id/alice/` } });
      }
      if (url === collectionUrl) {
        return Response.json({ clientCredentials: { alice_1: detailUrl } });
      }
      if (url === detailUrl) {
        return new Response(JSON.stringify({ message: 'unauthorized' }), { status: 401 });
      }
      throw new Error(`unexpected request ${url}`);
    }));

    render(
      <AuthContext.Provider value={authValue({ controls: { account: {
        webId: '/.account/account/web-id/',
        clientCredentials: '/.account/client-credentials/',
      } } })}>
        <MemoryRouter><AccountPage locale="en" /></MemoryRouter>
      </AuthContext.Provider>,
    );

    expect(await screen.findByRole('link', { name: webIdShortName(webId) })).toBeTruthy();
    expect(await screen.findByText('Could not load client credentials. Try again.')).toBeTruthy();
    // A failed/unauthorized detail read is not an authoritative empty inventory.
    expect(screen.queryByText('No client credentials found.')).toBeNull();
  });

  test('drops an expired credential detail but keeps the rest of the inventory', async () => {
    const origin = window.location.origin;
    const collectionUrl = `${origin}/.account/client-credentials/`;
    const presentWebId = `${origin}/alice/profile/card#me`;
    const expiredDetail = `${collectionUrl}credential-gone/`;
    const presentDetail = `${collectionUrl}credential-live/`;
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === collectionUrl) {
        return Response.json({
          clientCredentials: { gone_1: expiredDetail, live_1: presentDetail },
        });
      }
      if (url === expiredDetail) return new Response(null, { status: 404 });
      if (url === presentDetail) return Response.json({ id: 'live_1', webId: presentWebId });
      return Response.json({ webIdLinks: { [presentWebId]: `${origin}/.account/web-id/alice/` } });
    }));

    render(
      <AuthContext.Provider value={authValue({ controls: { account: {
        webId: '/.account/account/web-id/',
        clientCredentials: '/.account/client-credentials/',
      } } })}>
        <MemoryRouter><AccountPage locale="en" /></MemoryRouter>
      </AuthContext.Provider>,
    );

    expect(await screen.findByText('live_1')).toBeTruthy();
    expect(screen.queryByText('gone_1')).toBeNull();
    expect(screen.queryByText('Could not load client credentials. Try again.')).toBeNull();
    expect(screen.getAllByText('alice').length).toBeGreaterThan(0);
  });

  test('surfaces a malformed credential collection as a credential error, not an empty list', async () => {
    const origin = window.location.origin;
    const webId = `${origin}/alice/profile/card#me`;
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/web-id/')) return Response.json({ webIdLinks: { [webId]: `${origin}/.account/web-id/alice/` } });
      if (url.endsWith('/client-credentials/')) return Response.json({ clientCredentials: { 'label': 42 } });
      return Response.json({});
    }));

    render(
      <AuthContext.Provider value={authValue({ controls: { account: {
        webId: '/.account/account/web-id/',
        clientCredentials: '/.account/client-credentials/',
      } } })}>
        <MemoryRouter><AccountPage locale="en" /></MemoryRouter>
      </AuthContext.Provider>,
    );

    expect(await screen.findByRole('link', { name: webIdShortName(webId) })).toBeTruthy();
    expect(await screen.findByText('Could not load client credentials. Try again.')).toBeTruthy();
    expect(screen.queryByText('No client credentials found.')).toBeNull();
  });

  test('revokes the advertised credential detail URL and never the collection label', async () => {
    const origin = window.location.origin;
    const webId = `${origin}/alice/profile/card#me`;
    const collectionUrl = `${origin}/.account/client-credentials/`;
    const detailUrl = `${collectionUrl}credential-detail-9/`;
    let deleted = false;
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === collectionUrl) {
        return Response.json({ clientCredentials: deleted ? {} : { 'work_9': detailUrl } });
      }
      if (url === detailUrl && init?.method === 'DELETE') {
        deleted = true;
        return new Response(null, { status: 204 });
      }
      if (url === detailUrl) return Response.json({ id: 'work_9', webId });
      if (url.endsWith('/web-id/')) return Response.json({ webIdLinks: { [webId]: `${origin}/.account/web-id/alice/` } });
      return Response.json({});
    });
    vi.stubGlobal('fetch', fetchMock);

    render(
      <AuthContext.Provider value={authValue({ controls: { account: {
        webId: '/.account/account/web-id/',
        clientCredentials: '/.account/client-credentials/',
      } } })}>
        <MemoryRouter><AccountPage locale="en" /></MemoryRouter>
      </AuthContext.Provider>,
    );

    fireEvent.click(await screen.findByRole('button', { name: 'Revoke Credential work_9' }));
    const dialog = await screen.findByRole('dialog', { name: 'Revoke Credential' });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Revoke Credential', exact: true }));

    await waitFor(() => expect(deleted).toBe(true));
    const deletes = fetchMock.mock.calls.filter(([, init]) => init?.method === 'DELETE');
    expect(deletes.map(([input]) => String(input))).toEqual([detailUrl]);
    expect(deletes[0]?.[1]).toMatchObject({ credentials: 'include', redirect: 'error' });
    await waitFor(() => expect(screen.queryByText('work_9')).toBeNull());
  });

  test('renders the Account inventory and its credentials once both reads settle', async () => {
    const origin = window.location.origin;
    const webId = `${origin}/alice/profile/card#me`;
    const collectionUrl = `${origin}/.account/client-credentials/`;
    const detailUrl = `${collectionUrl}key-1/`;
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/web-id/')) {
        return Response.json({ webIdLinks: { [webId]: `${origin}/.account/web-id/alice/` } });
      }
      if (url === collectionUrl) {
        return Response.json({ clientCredentials: { 'key-1': detailUrl } });
      }
      if (url === detailUrl) return Response.json({ id: 'key-1', webId });
      throw new Error(`unexpected request ${url}`);
    }));

    render(
      <AuthContext.Provider value={authValue({ controls: { account: {
        webId: '/.account/account/web-id/',
        clientCredentials: '/.account/client-credentials/',
      } } })}>
        <MemoryRouter><AccountPage locale="en" /></MemoryRouter>
      </AuthContext.Provider>,
    );

    expect(await screen.findByRole('link', { name: webIdShortName(webId) })).toBeTruthy();
    expect(await screen.findByText('key-1')).toBeTruthy();
    // The detail-supplied WebID labels the row via the same WebID inventory.
    expect(screen.getAllByText(webIdShortName(webId)).length).toBeGreaterThan(0);
    expect(screen.queryByRole('alert')).toBeNull();
  });

  test('never sends Account auth to an untrusted advertised credential detail path', async () => {
    const origin = window.location.origin;
    const webId = `${origin}/alice/profile/card#me`;
    const collectionUrl = `${origin}/.account/client-credentials/`;
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === collectionUrl) {
        return Response.json({ clientCredentials: { alice_1: 'https://evil.example/.account/credential/' } });
      }
      if (url.endsWith('/web-id/')) return Response.json({ webIdLinks: { [webId]: `${origin}/.account/web-id/alice/` } });
      return Response.json({});
    });
    vi.stubGlobal('fetch', fetchMock);

    render(
      <AuthContext.Provider value={authValue({ controls: { account: {
        webId: '/.account/account/web-id/',
        clientCredentials: '/.account/client-credentials/',
      } } })}>
        <MemoryRouter><AccountPage locale="en" /></MemoryRouter>
      </AuthContext.Provider>,
    );

    expect(await screen.findByRole('link', { name: webIdShortName(webId) })).toBeTruthy();
    expect(await screen.findByText('Could not load client credentials. Try again.')).toBeTruthy();
    expect(screen.queryByText('No client credentials found.')).toBeNull();
    // The detail path is not a resource here: no request leaves the trusted
    // Account authority, with or without the Account token.
    expect(fetchMock.mock.calls.some(([input]) => String(input).includes('evil.example'))).toBe(false);
    for (const [input, init] of fetchMock.mock.calls) {
      if (String(input) !== collectionUrl) continue;
      const headers = (init?.headers ?? {}) as Record<string, string>;
      expect(headers.authorization ?? headers.Authorization).toBeUndefined();
    }
  });

  test('keeps a failed Account read an error instead of an empty inventory', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/bindings/')) throw new TypeError('fetch failed');
      if (url.endsWith('/client-credentials/')) return Response.json({ clientCredentials: {} });
      return Response.json({});
    });
    vi.stubGlobal('fetch', fetchMock);

    render(
      <AuthContext.Provider value={authValue({ controls: { account: {
        bindings: '/.account/account/bindings/',
        clientCredentials: '/.account/client-credentials/',
      } } })}>
        <MemoryRouter><AccountPage locale="zh-CN" /></MemoryRouter>
      </AuthContext.Provider>,
    );

    expect((await screen.findByRole('alert')).textContent).toContain('无法加载账号信息，请重试。');
    // Neither inventory may be presented as "this Account owns nothing".
    expect(screen.queryByText('还没有客户端凭据。')).toBeNull();
    expect(screen.queryByText('还没有 WebID。先创建存储空间即可获得 WebID。')).toBeNull();
    // A failed read is not a licence to keep querying the authority.
    expect(fetchMock.mock.calls.filter(([input]) => String(input).endsWith('/client-credentials/'))).toHaveLength(0);
  });

  test('discards a delayed read from the Account that was open before a switch', async () => {
    const origin = window.location.origin;
    const aliceWebId = `${origin}/alice/profile/card#me`;
    const bobWebId = `${origin}/bob/profile/card#me`;
    let releaseAlice: (() => void) | undefined;
    const aliceGate = new Promise<void>((resolve) => { releaseAlice = resolve; });
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/web-id/') && url.includes('/alice/')) {
        await aliceGate;
        return Response.json({ webIdLinks: { [aliceWebId]: `${origin}/.account/alice/web-id/` } });
      }
      if (url.endsWith('/web-id/')) {
        return Response.json({ webIdLinks: { [bobWebId]: `${origin}/.account/bob/web-id/` } });
      }
      return Response.json({});
    });
    vi.stubGlobal('fetch', fetchMock);

    const tree = (account: 'alice' | 'bob') => (
      <AuthContext.Provider value={authValue({ controls: { account: {
        webId: `/.account/account/${account}/web-id/`,
      } } })}>
        <MemoryRouter><AccountPage locale="en" /></MemoryRouter>
      </AuthContext.Provider>
    );
    const { rerender } = render(tree('alice'));
    await waitFor(() => expect(fetchMock.mock.calls.some(([input]) => String(input).includes('/alice/'))).toBe(true));

    rerender(tree('bob'));
    expect(await screen.findByRole('link', { name: webIdShortName(bobWebId) })).toBeTruthy();

    await act(async () => { releaseAlice?.(); await Promise.resolve(); });

    // The old Account's answer must never land in the new Account's view.
    expect(screen.queryByRole('link', { name: webIdShortName(aliceWebId) })).toBeNull();
    expect(screen.getByRole('link', { name: webIdShortName(bobWebId) })).toBeTruthy();
  });


  test('discards an in-flight read when the Account session capability is revoked', async () => {
    const origin = window.location.origin;
    const webId = `${origin}/alice/profile/card#me`;
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    vi.stubGlobal('fetch', vi.fn(async () => {
      await gate;
      return Response.json({ webIdLinks: { [webId]: `${origin}/.account/web-id/alice/` } });
    }));

    // Stands in for `AuthProvider`: the same Account controls, but the session
    // behind them has ended by the time the response arrives.
    let current = true;
    const assertAccount = vi.fn(() => {
      if (!current) throw new Error('Account 登录状态已改变，请重新打开客户端凭据操作。');
    });

    render(
      <AuthContext.Provider value={authValue({
        bindAccountCapability: () => assertAccount,
        controls: { account: { webId: '/.account/account/web-id/' } },
      })}>
        <MemoryRouter><AccountPage locale="en" /></MemoryRouter>
      </AuthContext.Provider>,
    );

    await waitFor(() => expect(assertAccount).toHaveBeenCalled());
    current = false;
    await act(async () => { release?.(); await Promise.resolve(); });

    expect(screen.queryByRole('link', { name: webIdShortName(webId) })).toBeNull();
    // A revoked session must not be described as an Account without WebIDs.
    expect(screen.queryByText('No WebIDs found. Create a Pod first to get a WebID.')).toBeNull();
  });

  test('discards a delayed read when a different Account reuses the same control URL', async () => {
    const origin = window.location.origin;
    const aliceWebId = `${origin}/alice/profile/card#me`;
    const bobWebId = `${origin}/bob/profile/card#me`;
    let releaseAlice: (() => void) | undefined;
    const aliceGate = new Promise<void>((resolve) => { releaseAlice = resolve; });
    let account: 'alice' | 'bob' = 'alice';
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      if (!String(input).endsWith('/web-id/')) return Response.json({});
      if (account === 'alice') {
        await aliceGate;
        return Response.json({ webIdLinks: { [aliceWebId]: `${origin}/.account/web-id/alice/` } });
      }
      return Response.json({ webIdLinks: { [bobWebId]: `${origin}/.account/web-id/bob/` } });
    });
    vi.stubGlobal('fetch', fetchMock);

    const tree = (id: 'alice' | 'bob') => (
      <AuthContext.Provider value={authValue({ controls: { account: {
        id,
        webId: '/.account/account/web-id/',
      } } })}>
        <MemoryRouter><AccountPage locale="en" /></MemoryRouter>
      </AuthContext.Provider>
    );
    const { rerender } = render(tree('alice'));
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    // Same URL, different authoritative Account: only the session id separates them.
    account = 'bob';
    rerender(tree('bob'));

    expect(await screen.findByRole('link', { name: webIdShortName(bobWebId) })).toBeTruthy();
    await act(async () => { releaseAlice?.(); await Promise.resolve(); });
    expect(screen.queryByRole('link', { name: webIdShortName(aliceWebId) })).toBeNull();
  });



  test('retries the read when a failed Account load is dismissed', async () => {
    const origin = window.location.origin;
    const webId = `${origin}/alice/profile/card#me`;
    let failing = true;
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (failing) throw new TypeError('fetch failed');
      if (url.endsWith('/web-id/')) return Response.json({ webIdLinks: { [webId]: `${origin}/.account/web-id/alice/` } });
      return Response.json({});
    }));

    render(
      <AuthContext.Provider value={authValue({ controls: { account: {
        webId: '/.account/account/web-id/',
      } } })}>
        <MemoryRouter><AccountPage locale="en" /></MemoryRouter>
      </AuthContext.Provider>,
    );

    const alert = await screen.findByRole('alert');
    failing = false;
    fireEvent.click(within(alert).getByRole('button', { name: 'Dismiss error' }));

    expect(await screen.findByRole('link', { name: webIdShortName(webId) })).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  test('lets the newest read of one session win over a slower older credential detail read', async () => {
    const origin = window.location.origin;
    const baseWebId = `${origin}/alice/profile/card#me`;
    const staleWebId = `${origin}/alice-stale/profile/card#me`;
    const freshWebId = `${origin}/alice-fresh/profile/card#me`;
    const collectionUrl = `${origin}/.account/client-credentials/`;
    const detailUrl = (key: string) => `${collectionUrl}${key}/`;
    let releaseStale: (() => void) | undefined;
    const staleGate = new Promise<void>((resolve) => { releaseStale = resolve; });
    let collectionReads = 0;
    let writes = 0;
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === collectionUrl && init?.method === 'POST') {
        writes += 1;
        return Response.json({ id: `key-${writes}`, secret: 'test-secret', resource: detailUrl(`key-${writes}`) });
      }
      // CSS collection: `{ [label]: detailPath }`; the detail carries the WebID.
      if (url === collectionUrl) {
        collectionReads += 1;
        const read = collectionReads;
        if (read === 1) return Response.json({ clientCredentials: { 'key-base': detailUrl('key-base') } });
        // The read started by the first submission answers with an inventory
        // that the second submission has already superseded.
        if (read === 2) return Response.json({ clientCredentials: { 'key-stale': detailUrl('key-stale') } });
        return Response.json({ clientCredentials: { 'key-fresh': detailUrl('key-fresh') } });
      }
      if (url === detailUrl('key-base')) return Response.json({ id: 'key-base', webId: baseWebId });
      if (url === detailUrl('key-fresh')) return Response.json({ id: 'key-fresh', webId: freshWebId });
      if (url === detailUrl('key-stale')) {
        // The older read's detail resolves last and must be dropped.
        await staleGate;
        return Response.json({ id: 'key-stale', webId: staleWebId });
      }
      if (url.endsWith('/web-id/')) {
        const read = collectionReads;
        return Response.json({ webIdLinks: {
          [read >= 3 ? freshWebId : read === 2 ? staleWebId : baseWebId]: `${origin}/.account/web-id/alice/`,
        } });
      }
      return Response.json({});
    }));

    render(
      <AuthContext.Provider value={authValue({ controls: { account: {
        webId: '/.account/account/alice/web-id/',
        clientCredentials: '/.account/client-credentials/',
      } } })}>
        <MemoryRouter><AccountPage locale="en" /></MemoryRouter>
      </AuthContext.Provider>,
    );

    expect(await screen.findByText('key-base')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /new credential/i }));
    fireEvent.change(screen.getByPlaceholderText('my-solid-client'), { target: { value: 'Workbench' } });
    const form = screen.getByRole('button', { name: /^create$/i }).closest('form');
    expect(form).toBeTruthy();
    // A repeated submit while the first create is still running starts a second
    // read of the same session; the older one's detail answers last.
    fireEvent.submit(form as HTMLFormElement);
    fireEvent.submit(form as HTMLFormElement);

    expect(await screen.findByText('key-fresh')).toBeTruthy();
    await act(async () => { releaseStale?.(); await Promise.resolve(); });
    expect(screen.queryByText('key-stale')).toBeNull();
    expect(screen.queryByRole('link', { name: webIdShortName(staleWebId) })).toBeNull();
    expect(screen.getByText('key-fresh')).toBeTruthy();
  });

  test('discards a delayed read when the interaction scope changes under the same Account', async () => {
    const origin = window.location.origin;
    const firstWebId = `${origin}/first/profile/card#me`;
    const secondWebId = `${origin}/second/profile/card#me`;
    // The advertised control is already interaction-scoped, so `scopeAccountUrl`
    // leaves it alone: both interactions resolve to this exact same URL, and
    // only the interaction itself distinguishes the two sessions.
    const sharedControl = '/.account/interaction/flow-one/account/web-id/';
    const navigation: { href: string; origin: string; pathname: string; host: string } = {
      href: `${origin}${sharedControl}`,
      origin,
      pathname: sharedControl,
      host: window.location.host,
    };
    const facade = Object.create(window);
    Object.defineProperty(facade, 'location', { value: navigation });
    vi.stubGlobal('window', facade);
    let releaseFirst: (() => void) | undefined;
    const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve; });
    const fetchMock = vi.fn(async () => {
      const scoped = window.location.pathname.includes('flow-one');
      if (scoped) await firstGate;
      return Response.json({ webIdLinks: {
        [scoped ? firstWebId : secondWebId]: `${origin}/.account/web-id/${scoped ? 'first' : 'second'}/`,
      } });
    });
    vi.stubGlobal('fetch', fetchMock);

    const tree = () => (
      <AuthContext.Provider value={authValue({ controls: { account: { webId: sharedControl } } })}>
        <MemoryRouter><AccountPage locale="en" /></MemoryRouter>
      </AuthContext.Provider>
    );
    const { rerender } = render(tree());
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));

    navigation.pathname = '/.account/interaction/flow-two/account/';
    rerender(tree());

    expect(await screen.findByRole('link', { name: webIdShortName(secondWebId) })).toBeTruthy();
    // The first interaction's answer arrives last and must be dropped.
    await act(async () => { releaseFirst?.(); await Promise.resolve(); });
    expect(screen.queryByRole('link', { name: webIdShortName(firstWebId) })).toBeNull();
    expect(screen.getByRole('link', { name: webIdShortName(secondWebId) })).toBeTruthy();
  });

  test('transitions ConsentResumeBanner to expired recovery when a live authorization expires', async () => {
    const browserWindow = window;
    const interactionPath = '/.account/interaction/flow-expire/account/';
    const navigation = { href: `${browserWindow.location.origin}${interactionPath}`, origin: browserWindow.location.origin, pathname: interactionPath };
    const facade = Object.create(browserWindow);
    Object.defineProperty(facade, 'location', { value: navigation });
    vi.stubGlobal('window', facade);
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({}), {
      status: 200, headers: { 'Content-Type': 'application/json' },
    })));

    const renderWithPending = (hasOidcPending: boolean) => (
      <AuthContext.Provider value={authValue({
        hasOidcPending,
        controls: { account: { id: 'alice', pod: '/.account/account/alice/pod/' } },
      })}>
        <MemoryRouter><AccountPage locale="zh-CN" /></MemoryRouter>
      </AuthContext.Provider>
    );

    const { rerender } = render(renderWithPending(true));
    expect(await screen.findByRole('button', { name: '取消授权' })).toBeTruthy();

    // Simulate OIDC interaction expiring while user is still on AccountPage.
    rerender(renderWithPending(false));
    expect(await screen.findByText('授权请求已超时')).toBeTruthy();
    expect(screen.getByRole('button', { name: '重新发起登录' })).toBeTruthy();
  });

});

describe('AccountPage web Pod creation', () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    sessionStorage.clear();
    localStorage.clear();
  });

  function podInventoryFetch(pods: Record<string, string> = {}, storageRoot: unknown = window.location.origin, omitRoot = false) {
    const origin = window.location.origin;
    return vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/pod/')) {
        return Response.json(omitRoot ? { pods } : { pods, storageRoot });
      }
      throw new Error(`unexpected request ${init?.method ?? 'GET'} ${url}`);
    });
  }

  test('offers the Chinese button on the web surface and does not write before submit', async () => {
    const fetchMock = podInventoryFetch();
    vi.stubGlobal('fetch', fetchMock);
    window.sessionStorage.clear();

    render(
      <AuthContext.Provider value={authValue({ controls: { account: {
        id: 'alice',
        pod: '/.account/account/pod/',
      } } })}>
        <MemoryRouter><AccountPage locale="zh-CN" /></MemoryRouter>
      </AuthContext.Provider>,
    );

    const button = await screen.findByRole('button', { name: '新建 Pod' });
    expect(fetchMock.mock.calls.some(([, init]) => init?.method === 'POST')).toBe(false);
    fireEvent.click(button);
    expect(screen.getByLabelText('创建存储空间')).toBeTruthy();
    expect(fetchMock.mock.calls.some(([, init]) => init?.method === 'POST')).toBe(false);
  });

  test('does not offer the button on the desktop surface', async () => {
    vi.stubGlobal('xpodDesktop', { setWindowMode: vi.fn() });
    const fetchMock = podInventoryFetch();
    vi.stubGlobal('fetch', fetchMock);

    render(
      <AuthContext.Provider value={authValue({ controls: { account: {
        id: 'alice',
        pod: '/.account/account/pod/',
      } } })}>
        <MemoryRouter><AccountPage locale="en" /></MemoryRouter>
      </AuthContext.Provider>,
    );

    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    expect(screen.queryByRole('button', { name: 'New Pod' })).toBeNull();
    expect(screen.queryByRole('button', { name: '新建 Pod' })).toBeNull();
  });

  test('does not offer the button when the Account advertises no Pod entry', async () => {
    const fetchMock = vi.fn(async () => Response.json({ webIdLinks: {} }));
    vi.stubGlobal('fetch', fetchMock);

    render(
      <AuthContext.Provider value={authValue({ controls: { account: {
        id: 'alice',
        webId: '/.account/account/web-id/',
      } } })}>
        <MemoryRouter><AccountPage locale="en" /></MemoryRouter>
      </AuthContext.Provider>,
    );

    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    expect(screen.queryByRole('button', { name: 'New Pod' })).toBeNull();
    expect(screen.queryByRole('button', { name: '新建 Pod' })).toBeNull();
  });

  test('creates on an Edge-only Account with one POST and refreshes the Pod list', async () => {
    const origin = window.location.origin;
    const edgeStorage = 'https://edge.example/alice/';
    const createdStorage = `${origin}/newpod/`;
    let pods: Record<string, string> = { [edgeStorage]: `${origin}/.account/account/alice/pod/alice/` };
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/pod/') && init?.method === 'POST') {
        pods = {
          ...pods,
          [createdStorage]: `${origin}/.account/account/alice/pod/newpod/`,
        };
        return Response.json({
          podUrl: createdStorage,
          webId: 'https://id.example/newpod/profile/card#me',
        });
      }
      if (url.endsWith('/pod/')) {
        return Response.json({ pods, storageRoot: origin });
      }
      throw new Error(`unexpected request ${init?.method ?? 'GET'} ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);
    window.sessionStorage.clear();

    render(
      <AuthContext.Provider value={authValue({ controls: { account: {
        id: 'alice',
        username: 'alice',
        pod: '/.account/account/pod/',
      } } })}>
        <MemoryRouter><AccountPage locale="en" /></MemoryRouter>
      </AuthContext.Provider>,
    );

    fireEvent.click(await screen.findByRole('button', { name: 'New Pod' }));
    fireEvent.change(screen.getByLabelText('Create storage'), { target: { value: 'newpod' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create' }));

    expect(await screen.findByText('newpod')).toBeTruthy();
    const posts = fetchMock.mock.calls.filter(([, init]) => init?.method === 'POST');
    expect(posts).toHaveLength(1);
    expect(String(posts[0]?.[0])).toBe(`${origin}/.account/account/pod/`);
  });

  test('does not offer the New Pod button when the current storage root already has a Pod', async () => {
    const origin = window.location.origin;
    const fetchMock = podInventoryFetch({
      [`${origin}/alice/`]: `${origin}/.account/account/alice/pod/alice/`,
    });
    vi.stubGlobal('fetch', fetchMock);
    window.sessionStorage.clear();

    render(
      <AuthContext.Provider value={authValue({ controls: { account: {
        id: 'alice',
        username: 'alice',
        pod: '/.account/account/pod/',
      } } })}>
        <MemoryRouter><AccountPage locale="en" /></MemoryRouter>
      </AuthContext.Provider>,
    );

    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    expect(screen.queryByRole('button', { name: 'New Pod' })).toBeNull();
    expect(screen.queryByRole('button', { name: '新建 Pod' })).toBeNull();
    expect(fetchMock.mock.calls.some(([, init]) => init?.method === 'POST')).toBe(false);
  });

  test('collapses the create form when the Account switches', async () => {
    const fetchMock = podInventoryFetch();
    vi.stubGlobal('fetch', fetchMock);

    const tree = (accountId: string) => (
      <AuthContext.Provider value={authValue({ controls: { account: {
        id: accountId,
        pod: '/.account/account/pod/',
      } } })}>
        <MemoryRouter><AccountPage locale="en" /></MemoryRouter>
      </AuthContext.Provider>
    );
    const { rerender } = render(tree('alice'));

    fireEvent.click(await screen.findByRole('button', { name: 'New Pod' }));
    expect(screen.getByLabelText('Create storage')).toBeTruthy();

    rerender(tree('bob'));
    await waitFor(() => expect(screen.queryByLabelText('Create storage')).toBeNull());
  });

  test('offers the button for an Edge-only Account, with no Pods, or with a missing or invalid storageRoot', async () => {
    const origin = window.location.origin;
    const cases: Array<[string, Record<string, string>, unknown, boolean]> = [
      ['Edge-only', { 'https://edge.example/alice/': `${origin}/.account/account/alice/pod/alice/` }, origin, false],
      ['no Pods', {}, origin, false],
      ['missing storageRoot', { [`${origin}/alice/`]: `${origin}/.account/account/alice/pod/alice/` }, undefined, true],
      ['invalid storageRoot', { [`${origin}/alice/`]: `${origin}/.account/account/alice/pod/alice/` }, 'not-a-url', false],
      ['non-http storageRoot', { [`${origin}/alice/`]: `${origin}/.account/account/alice/pod/alice/` }, 'ftp://example.test/', false],
    ];
    for (const [label, pods, storageRoot, omitRoot] of cases) {
      cleanup();
      const fetchMock = podInventoryFetch(pods, storageRoot, omitRoot);
      vi.stubGlobal('fetch', fetchMock);
      render(
        <AuthContext.Provider value={authValue({ controls: { account: {
          id: 'alice',
          pod: '/.account/account/pod/',
        } } })}>
          <MemoryRouter><AccountPage locale="en" /></MemoryRouter>
        </AuthContext.Provider>,
      );
      expect(await screen.findByRole('button', { name: 'New Pod' }), label).toBeTruthy();
      cleanup();
    }
  });

  test('does not offer the button when the Pod list read fails', async () => {
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).endsWith('/pod/')) throw new TypeError('fetch failed');
      throw new Error(`unexpected request ${String(input)}`);
    }));
    render(
      <AuthContext.Provider value={authValue({ controls: { account: {
        id: 'alice',
        pod: '/.account/account/pod/',
      } } })}>
        <MemoryRouter><AccountPage locale="en" /></MemoryRouter>
      </AuthContext.Provider>,
    );
    expect(await screen.findByRole('alert')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'New Pod' })).toBeNull();
    expect(screen.queryByRole('button', { name: '新建 Pod' })).toBeNull();
  });

  test('keeps the creation success notice, hides the button, and POSTs once', async () => {
    const origin = window.location.origin;
    const createdStorage = `${origin}/newpod/`;
    let pods: Record<string, string> = {};
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/pod/') && init?.method === 'POST') {
        pods = { ...pods, [createdStorage]: `${origin}/.account/account/alice/pod/newpod/` };
        return Response.json({ podUrl: createdStorage, webId: 'https://id.example/newpod/profile/card#me' });
      }
      if (url.endsWith('/pod/')) {
        return Response.json({ pods, storageRoot: origin });
      }
      throw new Error(`unexpected request ${init?.method ?? 'GET'} ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);
    render(
      <AuthContext.Provider value={authValue({ controls: { account: {
        id: 'alice',
        username: 'alice',
        pod: '/.account/account/pod/',
      } } })}>
        <MemoryRouter><AccountPage locale="en" /></MemoryRouter>
      </AuthContext.Provider>,
    );
    fireEvent.click(await screen.findByRole('button', { name: 'New Pod' }));
    fireEvent.change(screen.getByLabelText('Create storage'), { target: { value: 'newpod' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create' }));

    expect(await screen.findByText('Storage created.')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'New Pod' })).toBeNull();
    expect(fetchMock.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(1);
  });

  test('renders the expanded form in English with no Chinese text, and keeps Chinese copy unchanged', async () => {
    const fetchMock = podInventoryFetch();
    vi.stubGlobal('fetch', fetchMock);

    const { unmount } = render(
      <AuthContext.Provider value={authValue({ controls: { account: {
        id: 'alice',
        pod: '/.account/account/pod/',
      } } })}>
        <MemoryRouter><AccountPage locale="en" /></MemoryRouter>
      </AuthContext.Provider>,
    );
    fireEvent.click(await screen.findByRole('button', { name: 'New Pod' }));
    const englishForm = screen.getByLabelText('Create storage').closest('form');
    expect(englishForm).toBeTruthy();
    expect(englishForm?.textContent).not.toMatch(/[\u4e00-\u9fff]/u);
    expect(screen.getByRole('button', { name: 'Create' })).toBeTruthy();
    unmount();
    cleanup();

    const chineseFetchMock = podInventoryFetch();
    vi.stubGlobal('fetch', chineseFetchMock);
    render(
      <AuthContext.Provider value={authValue({ controls: { account: {
        id: 'alice',
        pod: '/.account/account/pod/',
      } } })}>
        <MemoryRouter><AccountPage locale="zh-CN" /></MemoryRouter>
      </AuthContext.Provider>,
    );
    fireEvent.click(await screen.findByRole('button', { name: '新建 Pod' }));
    expect(screen.getByLabelText('创建存储空间')).toBeTruthy();
    expect(screen.getByText('创建是一次显式操作：不会因为登录或授权而自动发生。')).toBeTruthy();
    expect(screen.getByRole('button', { name: '创建' })).toBeTruthy();
  });
});
