// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReactElement } from 'react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { AuthContext, type AuthContextType } from '../context/AuthContextValue';
import { WelcomePage } from './WelcomePage';
import { IndexPage } from './IndexPage';
import { LoginSelectPage } from './LoginSelectPage';
import { FirstPodPage } from './FirstPodPage';
import { ForgotPasswordPage } from './ForgotPasswordPage';
import { ResetPasswordPage } from './ResetPasswordPage';
import {
  consumeReturnTo,
  getReturnToFromLocation,
  peekReturnTo,
  persistReturnTo,
  resolveReturnToSearch,
  resolveSafeReturnTo,
} from '../utils/returnTo';

const flow = vi.hoisted(() => ({ login: vi.fn(), bootstrap: vi.fn() }));
vi.mock('../utils/registration-flow', async (importOriginal) => ({
  ...await importOriginal<typeof import('../utils/registration-flow')>(),
  loginAccountPassword: flow.login,
  bootstrapAccountPasswordLogin: flow.bootstrap,
}));
vi.mock('../utils/account-control-url', async (importOriginal) => ({
  ...await importOriginal<typeof import('../utils/account-control-url')>(),
  resolveHostedAccountControlUrl: vi.fn(async (value: string) => value),
}));

function authValue(overrides: Partial<AuthContextType> = {}): AuthContextType {
  return {
    controls: {
      html: { password: { login: '/.account/login/password/' } },
      password: { login: '/.account/login/password/' },
      account: { create: '/.account/account/' },
    },
    idpIndex: '/.account/',
    isLoggedIn: false,
    authenticating: false,
    hasOidcPending: false,
    isInitializing: false,
    initError: null,
    accountState: { status: 'anonymous', mode: 'login' },
    refetchControls: vi.fn(),
    retry: vi.fn(),
    logout: vi.fn(),
    ...overrides,
  };
}

function LocationProbe() {
  const loc = useLocation();
  return <output data-testid="route">{`${loc.pathname}${loc.search}`}</output>;
}

function mockLocation(pathname = '/.account/login/password/') {
  const assign = vi.fn();
  let currentHref = `https://id.undefineds.cn${pathname}`;
  Object.defineProperty(window, 'location', {
    configurable: true,
    value: {
      origin: 'https://id.undefineds.cn',
      host: 'id.undefineds.cn',
      pathname,
      search: '',
      hash: '',
      assign,
      replace: vi.fn(),
      get href() {
        return currentHref;
      },
      set href(next: string) {
        currentHref = next;
        assign(next);
      },
    },
  });
  return { assign, href: () => currentHref };
}

beforeEach(() => {
  sessionStorage.clear();
  mockLocation();
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
  sessionStorage.clear();
});

describe('returnTo helper validation', () => {
  it('allows same-origin relative paths and allowlisted origins while rejecting open redirects', () => {
    const origin = 'https://id.undefineds.cn';

    // Allowed targets
    expect(resolveSafeReturnTo('/invite/inv_abc123', origin)).toBe('/invite/inv_abc123');
    expect(resolveSafeReturnTo('/invite/inv_abc123?tab=join#ok', origin)).toBe('/invite/inv_abc123?tab=join#ok');
    expect(resolveSafeReturnTo('https://id.undefineds.cn/invite/inv_1', origin)).toBe('https://id.undefineds.cn/invite/inv_1');
    expect(resolveSafeReturnTo('https://linx.undefineds.cn/invite/inv_1', origin)).toBe('https://linx.undefineds.cn/invite/inv_1');
    expect(resolveSafeReturnTo('https://linx.undefineds.co/channels/room-1', origin)).toBe('https://linx.undefineds.co/channels/room-1');
    expect(resolveSafeReturnTo('http://localhost:5173/invite/inv_1', origin)).toBe('http://localhost:5173/invite/inv_1');
    expect(resolveSafeReturnTo('http://127.0.0.1:3001/callback', origin)).toBe('http://127.0.0.1:3001/callback');
    expect(resolveSafeReturnTo('http://[::1]:5173/', origin)).toBe('http://[::1]:5173/');

    // Rejected open-redirect & obfuscation vectors
    expect(resolveSafeReturnTo(null, origin)).toBeNull();
    expect(resolveSafeReturnTo('   ', origin)).toBeNull();
    expect(resolveSafeReturnTo('//evil.example/phish', origin)).toBeNull();
    expect(resolveSafeReturnTo('/%2f/evil.example/phish', origin)).toBeNull();
    expect(resolveSafeReturnTo('/\\evil.example', origin)).toBeNull();
    expect(resolveSafeReturnTo('/%5cevil.example', origin)).toBeNull();
    expect(resolveSafeReturnTo('javascript:alert(1)', origin)).toBeNull();
    expect(resolveSafeReturnTo('JAVASCRIPT:alert(1)', origin)).toBeNull();
    expect(resolveSafeReturnTo('javascript%3aalert(1)', origin)).toBeNull();
    expect(resolveSafeReturnTo('data:text/html,<script>alert(1)</script>', origin)).toBeNull();
    expect(resolveSafeReturnTo('https://evil.example/steal', origin)).toBeNull();
    expect(resolveSafeReturnTo('https://linx.undefineds.cn.evil.example/', origin)).toBeNull();
    expect(resolveSafeReturnTo('https://localhost.evil.example/', origin)).toBeNull();
    expect(resolveSafeReturnTo('http://linx.undefineds.cn/', origin)).toBeNull();
    expect(resolveSafeReturnTo('https://user:pass@linx.undefineds.cn/', origin)).toBeNull();
    expect(resolveSafeReturnTo('/invite/%E0%A4%A', origin)).toBeNull();
    expect(resolveSafeReturnTo('/invite/abc\r\nLocation: https://evil.example', origin)).toBeNull();

    // Tampered sessionStorage is rejected and cleared
    sessionStorage.setItem('xpod:returnTo', 'https://evil.example/steal');
    expect(peekReturnTo()).toBeNull();
    expect(sessionStorage.getItem('xpod:returnTo')).toBeNull();

    persistReturnTo('javascript:alert(1)');
    expect(sessionStorage.getItem('xpod:returnTo')).toBeNull();

    persistReturnTo('https://linx.undefineds.cn/invite/inv_99');
    expect(peekReturnTo()).toBe('https://linx.undefineds.cn/invite/inv_99');
    expect(consumeReturnTo()).toBe('https://linx.undefineds.cn/invite/inv_99');
    expect(consumeReturnTo()).toBeNull();

    expect(getReturnToFromLocation('?returnTo=https%3A%2F%2Flinx.undefineds.co%2Finvite%2F1'))
      .toBe('https://linx.undefineds.co/invite/1');
    expect(resolveReturnToSearch('?returnTo=https%3A%2F%2Fevil.example%2Fsteal')).toBe('');
  });

  it('rejects ephemeral /.account/interaction/ URLs in raw, encoded, traversal, and absolute forms', () => {
    const origin = 'https://id.undefineds.cn';
    const interactionTargets = [
      '/.account/interaction',
      '/.account/interaction/',
      '/.account/interaction/abc/oidc/consent/',
      '/.account/interaction?step=consent',
      '/.account/./interaction/abc/oidc/consent/',
      '/foo/../.account/interaction/abc/oidc/consent/',
      '/%2eaccount/interaction/abc/oidc/consent/',
      '/.account/%69nteraction/abc/oidc/consent/',
      '/.account/interaction%2fabc/oidc/consent/',
      '/.account/%2569nteraction/abc/oidc/consent/',
      'https://id.undefineds.cn/.account/interaction/abc/oidc/consent/',
      'https://linx.undefineds.cn/.account/interaction/abc/oidc/consent/',
      'https://id.undefineds.cn/foo/../.account/interaction/abc/oidc/consent/',
    ];

    for (const target of interactionTargets) {
      expect(resolveSafeReturnTo(target, origin), target).toBeNull();
      persistReturnTo(target);
      expect(sessionStorage.getItem('xpod:returnTo'), target).toBeNull();
    }

    // Legacy / tampered interaction URL already in sessionStorage is rejected and cleared
    sessionStorage.setItem('xpod:returnTo', '/.account/interaction/old-id/oidc/consent/');
    expect(peekReturnTo()).toBeNull();
    expect(sessionStorage.getItem('xpod:returnTo')).toBeNull();
  });
});

describe('SPA auth pages safe returnTo passthrough', () => {
  it('LoginSelectPage forwards safe returnTo and strips unsafe returnTo', async () => {
    render(
      <AuthContext.Provider value={authValue()}>
        <MemoryRouter initialEntries={['/.account/login/?returnTo=https%3A%2F%2Flinx.undefineds.cn%2Finvite%2Finv_1']}>
          <Routes>
            <Route path="/.account/login/" element={<LoginSelectPage />} />
            <Route path="*" element={<LocationProbe />} />
          </Routes>
        </MemoryRouter>
      </AuthContext.Provider>,
    );
    await waitFor(() =>
      expect(screen.getByTestId('route').textContent)
        .toBe('/.account/login/password/?returnTo=https%3A%2F%2Flinx.undefineds.cn%2Finvite%2Finv_1'),
    );

    cleanup();
    sessionStorage.clear();

    render(
      <AuthContext.Provider value={authValue()}>
        <MemoryRouter initialEntries={['/.account/login/?returnTo=https%3A%2F%2Fevil.example%2Fsteal']}>
          <Routes>
            <Route path="/.account/login/" element={<LoginSelectPage />} />
            <Route path="*" element={<LocationProbe />} />
          </Routes>
        </MemoryRouter>
      </AuthContext.Provider>,
    );
    await waitFor(() => expect(screen.getByTestId('route').textContent).toBe('/.account/login/password/'));
    expect(sessionStorage.getItem('xpod:returnTo')).toBeNull();
  });

  it('WelcomePage preserves safe returnTo across login <-> register toggle and strips unsafe values', async () => {
    render(
      <AuthContext.Provider value={authValue()}>
        <MemoryRouter initialEntries={['/.account/login/password/?returnTo=https%3A%2F%2Flinx.undefineds.cn%2Finvite%2Finv_2']}>
          <Routes>
            <Route path="/.account/login/password/" element={<><WelcomePage /><LocationProbe /></>} />
            <Route path="/.account/login/password/register/" element={<><WelcomePage initialIsRegister /><LocationProbe /></>} />
          </Routes>
        </MemoryRouter>
      </AuthContext.Provider>,
    );

    fireEvent.click(screen.getByRole('button', { name: '注册账号' }));
    await waitFor(() =>
      expect(screen.getByTestId('route').textContent)
        .toBe('/.account/login/password/register/?returnTo=https%3A%2F%2Flinx.undefineds.cn%2Finvite%2Finv_2'),
    );
    expect(peekReturnTo()).toBe('https://linx.undefineds.cn/invite/inv_2');

    cleanup();
    sessionStorage.clear();

    render(
      <AuthContext.Provider value={authValue()}>
        <MemoryRouter initialEntries={['/.account/login/password/?returnTo=javascript%3Aalert(1)']}>
          <Routes>
            <Route path="/.account/login/password/" element={<><WelcomePage /><LocationProbe /></>} />
            <Route path="/.account/login/password/register/" element={<><WelcomePage initialIsRegister /><LocationProbe /></>} />
          </Routes>
        </MemoryRouter>
      </AuthContext.Provider>,
    );

    fireEvent.click(screen.getByRole('button', { name: '注册账号' }));
    await waitFor(() => expect(screen.getByTestId('route').textContent).toBe('/.account/login/password/register/'));
    expect(peekReturnTo()).toBeNull();
  });

  it('WelcomePage redirects to safe returnTo after registration and after login when no OIDC pending', async () => {
    const loc = mockLocation();
    flow.login.mockResolvedValue({ accountToken: 'tok-1' });

    render(
      <AuthContext.Provider value={authValue()}>
        <MemoryRouter initialEntries={['/.account/login/password/register/?returnTo=https%3A%2F%2Flinx.undefineds.co%2Finvite%2Finv_3']}>
          <Routes>
            <Route path="/.account/login/password/register/" element={<WelcomePage initialIsRegister />} />
            <Route path="*" element={<LocationProbe />} />
          </Routes>
        </MemoryRouter>
      </AuthContext.Provider>,
    );

    fireEvent.change(screen.getByLabelText('邮箱'), { target: { value: 'alice@example.test' } });
    fireEvent.change(screen.getByLabelText('密码'), { target: { value: 'fixture-password' } });
    fireEvent.click(screen.getByRole('button', { name: '创建账号', exact: true }));

    await waitFor(() => expect(loc.assign).toHaveBeenCalledWith('https://linx.undefineds.co/invite/inv_3'));

    cleanup();
    sessionStorage.clear();
    const loc2 = mockLocation();
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ authorization: 'tok-2' }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    })));

    render(
      <AuthContext.Provider value={authValue()}>
        <MemoryRouter initialEntries={['/.account/login/password/?returnTo=%2Finvite%2Finv_4']}>
          <Routes>
            <Route path="/.account/login/password/" element={<WelcomePage />} />
            <Route path="*" element={<LocationProbe />} />
          </Routes>
        </MemoryRouter>
      </AuthContext.Provider>,
    );

    fireEvent.change(screen.getByLabelText('邮箱'), { target: { value: 'alice@example.test' } });
    fireEvent.change(screen.getByLabelText('密码'), { target: { value: 'fixture-password' } });
    fireEvent.click(screen.getByRole('button', { name: '登录', exact: true }));

    await waitFor(() => expect(loc2.assign).toHaveBeenCalledWith('/invite/inv_4'));
  });

  it('IndexPage and WelcomePage redirect signed-in users to safe returnTo unless OIDC consent is pending', async () => {
    const loc = mockLocation();
    render(
      <AuthContext.Provider value={authValue({ isLoggedIn: true, accountState: { status: 'authenticated' } })}>
        <MemoryRouter initialEntries={['/.account/?returnTo=https%3A%2F%2Flinx.undefineds.cn%2Finvite%2Finv_5']}>
          <Routes>
            <Route path="/.account/" element={<IndexPage />} />
            <Route path="*" element={<LocationProbe />} />
          </Routes>
        </MemoryRouter>
      </AuthContext.Provider>,
    );
    await waitFor(() => expect(loc.assign).toHaveBeenCalledWith('https://linx.undefineds.cn/invite/inv_5'));

    cleanup();
    const loc2 = mockLocation();
    render(
      <AuthContext.Provider value={authValue({ isLoggedIn: true, hasOidcPending: true, accountState: { status: 'authenticated' } })}>
        <MemoryRouter initialEntries={['/.account/?returnTo=https%3A%2F%2Flinx.undefineds.cn%2Finvite%2Finv_5']}>
          <Routes>
            <Route path="/.account/" element={<IndexPage />} />
            <Route path="*" element={<LocationProbe />} />
          </Routes>
        </MemoryRouter>
      </AuthContext.Provider>,
    );
    await waitFor(() => expect(screen.getByTestId('route').textContent).toBe('/.account/oidc/consent/'));
    expect(loc2.assign).not.toHaveBeenCalled();

    cleanup();
    const loc3 = mockLocation();
    render(
      <AuthContext.Provider value={authValue({ isLoggedIn: true, accountState: { status: 'authenticated' } })}>
        <MemoryRouter initialEntries={['/.account/login/password/?returnTo=%2Finvite%2Finv_6']}>
          <Routes>
            <Route path="/.account/login/password/" element={<WelcomePage />} />
            <Route path="*" element={<LocationProbe />} />
          </Routes>
        </MemoryRouter>
      </AuthContext.Provider>,
    );
    await waitFor(() => expect(loc3.assign).toHaveBeenCalledWith('/invite/inv_6'));
  });

  it('FirstPodPage preserves safe returnTo and strips unsafe returnTo on bare redirect', async () => {
    render(
      <AuthContext.Provider value={authValue({ isLoggedIn: true, accountState: { status: 'authenticated' } })}>
        <MemoryRouter initialEntries={['/.account/create-pod/?returnTo=https%3A%2F%2Flinx.undefineds.cn%2Finvite%2Finv_7']}>
          <Routes>
            <Route path="/.account/create-pod/" element={<FirstPodPage />} />
            <Route path="*" element={<LocationProbe />} />
          </Routes>
        </MemoryRouter>
      </AuthContext.Provider>,
    );
    await waitFor(() =>
      expect(screen.getByTestId('route').textContent)
        .toBe('/.account/account/?returnTo=https%3A%2F%2Flinx.undefineds.cn%2Finvite%2Finv_7'),
    );
    expect(peekReturnTo()).toBe('https://linx.undefineds.cn/invite/inv_7');

    cleanup();
    sessionStorage.clear();

    render(
      <AuthContext.Provider value={authValue({ isLoggedIn: true, accountState: { status: 'authenticated' } })}>
        <MemoryRouter initialEntries={['/.account/create-pod/?returnTo=https%3A%2F%2Fevil.example%2Fphish']}>
          <Routes>
            <Route path="/.account/create-pod/" element={<FirstPodPage />} />
            <Route path="*" element={<LocationProbe />} />
          </Routes>
        </MemoryRouter>
      </AuthContext.Provider>,
    );
    await waitFor(() => expect(screen.getByTestId('route').textContent).toBe('/.account/account/'));
    expect(peekReturnTo()).toBeNull();
  });

  it('ForgotPasswordPage and ResetPasswordPage strip unsafe returnTo when returning to login', () => {
    render(
      <AuthContext.Provider value={authValue()}>
        <MemoryRouter initialEntries={['/.account/login/password/forgot/?returnTo=https%3A%2F%2Fevil.example%2Fphish']}>
          <Routes>
            <Route path="/.account/login/password/forgot/" element={<ForgotPasswordPage />} />
            <Route path="/.account/login/password/" element={<LocationProbe />} />
          </Routes>
        </MemoryRouter>
      </AuthContext.Provider>,
    );
    fireEvent.click(screen.getByRole('button', { name: '返回登录' }));
    expect(screen.getByTestId('route').textContent).toBe('/.account/login/password/');

    cleanup();

    render(
      <AuthContext.Provider value={authValue()}>
        <MemoryRouter initialEntries={['/.account/login/password/reset/?rid=tok&returnTo=https%3A%2F%2Flinx.undefineds.cn%2Finvite%2F1']}>
          <Routes>
            <Route path="/.account/login/password/reset/" element={<ResetPasswordPage />} />
            <Route path="/.account/login/password/" element={<LocationProbe />} />
          </Routes>
        </MemoryRouter>
      </AuthContext.Provider>,
    );
    fireEvent.click(screen.getByRole('button', { name: '返回登录' }));
    expect(screen.getByTestId('route').textContent)
      .toBe('/.account/login/password/?returnTo=https%3A%2F%2Flinx.undefineds.cn%2Finvite%2F1');
  });

  it('does not hijack active OIDC interactions even when sessionStorage holds a valid returnTo and hasOidcPending is false', async () => {
    const validReturnTo = 'https://linx.undefineds.cn/invite/xyz';

    const cases: Array<{ name: string; initialEntry: string; routePath: string; element: ReactElement }> = [
      {
        name: 'IndexPage',
        initialEntry: '/.account/interaction/flow-1/',
        routePath: '/.account/interaction/:interaction/',
        element: <IndexPage />,
      },
      {
        name: 'LoginSelectPage',
        initialEntry: '/.account/interaction/flow-1/login/',
        routePath: '/.account/interaction/:interaction/login/',
        element: <LoginSelectPage />,
      },
      {
        name: 'WelcomePage',
        initialEntry: '/.account/interaction/flow-1/login/password/',
        routePath: '/.account/interaction/:interaction/login/password/',
        element: <WelcomePage />,
      },
    ];

    for (const testCase of cases) {
      cleanup();
      sessionStorage.clear();
      sessionStorage.setItem('xpod:returnTo', validReturnTo);
      const loc = mockLocation(testCase.initialEntry);

      render(
        <AuthContext.Provider value={authValue({ isLoggedIn: true, hasOidcPending: false, isInitializing: false, accountState: { status: 'authenticated' } })}>
          <MemoryRouter initialEntries={[testCase.initialEntry]}>
            <Routes>
              <Route path={testCase.routePath} element={testCase.element} />
              <Route path="*" element={<LocationProbe />} />
            </Routes>
          </MemoryRouter>
        </AuthContext.Provider>,
      );

      await Promise.resolve();
      expect(loc.assign, testCase.name).not.toHaveBeenCalled();
      expect(sessionStorage.getItem('xpod:returnTo'), testCase.name).toBe(validReturnTo);
    }
  });

  it('does not redirect to returnTo while auth state is still initializing', async () => {
    const validReturnTo = 'https://linx.undefineds.cn/invite/xyz';

    const cases: Array<{ name: string; initialEntry: string; routePath: string; element: ReactElement }> = [
      {
        name: 'IndexPage',
        initialEntry: '/.account/',
        routePath: '/.account/',
        element: <IndexPage />,
      },
      {
        name: 'LoginSelectPage',
        initialEntry: '/.account/login/',
        routePath: '/.account/login/',
        element: <LoginSelectPage />,
      },
      {
        name: 'WelcomePage',
        initialEntry: '/.account/login/password/',
        routePath: '/.account/login/password/',
        element: <WelcomePage />,
      },
    ];

    for (const testCase of cases) {
      cleanup();
      sessionStorage.clear();
      sessionStorage.setItem('xpod:returnTo', validReturnTo);
      const loc = mockLocation(testCase.initialEntry);

      render(
        <AuthContext.Provider value={authValue({ isLoggedIn: true, hasOidcPending: false, isInitializing: true, accountState: { status: 'authenticated' } })}>
          <MemoryRouter initialEntries={[testCase.initialEntry]}>
            <Routes>
              <Route path={testCase.routePath} element={testCase.element} />
              <Route path="*" element={<LocationProbe />} />
            </Routes>
          </MemoryRouter>
        </AuthContext.Provider>,
      );

      await Promise.resolve();
      expect(loc.assign, testCase.name).not.toHaveBeenCalled();
      expect(sessionStorage.getItem('xpod:returnTo'), testCase.name).toBe(validReturnTo);
    }
  });

  it('WelcomePage registration inside an interaction routes to scoped consent instead of external returnTo', async () => {
    const validReturnTo = 'https://linx.undefineds.cn/invite/xyz';
    sessionStorage.setItem('xpod:returnTo', validReturnTo);
    const loc = mockLocation('/.account/interaction/flow-2/login/password/register/');
    flow.login.mockResolvedValue({ accountToken: 'tok-3' });

    render(
      <AuthContext.Provider value={authValue({ hasOidcPending: false, isInitializing: false })}>
        <MemoryRouter initialEntries={['/.account/interaction/flow-2/login/password/register/']}>
          <Routes>
            <Route path="/.account/interaction/:interaction/login/password/register/" element={<WelcomePage initialIsRegister />} />
            <Route path="*" element={<LocationProbe />} />
          </Routes>
        </MemoryRouter>
      </AuthContext.Provider>,
    );

    fireEvent.change(screen.getByLabelText('邮箱'), { target: { value: 'alice@example.test' } });
    fireEvent.change(screen.getByLabelText('密码'), { target: { value: 'fixture-password' } });
    fireEvent.click(screen.getByRole('button', { name: '创建账号', exact: true }));

    await waitFor(() => expect(loc.assign).toHaveBeenCalledWith('/.account/interaction/flow-2/oidc/consent/'));
    expect(sessionStorage.getItem('xpod:returnTo')).toBe(validReturnTo);
  });
});
