import { describe, expect, it } from 'bun:test';
import { EventEmitter } from 'node:events';
import { loginWithBrowserOidc, renderBrowserLoginResultPage } from '../src/lib/browser-login';
import { normalizeUserEnteredServerUrl, runLoginFlow } from '../src/lib/login-flow';
import { OFFICIAL_CN_LOGIN_URL, OFFICIAL_GLOBAL_LOGIN_URL } from '../src/lib/login-server';
import {
  discoverPodRootFromWebId,
  parsePimStorageFromProfile,
  type StoredCredentials,
} from '@undefineds.co/xpod-client';
import { memoryAccountSessionStore } from './helpers/memory-account-session-store';

function scriptedPrompts(answers: readonly string[]) {
  const queue = [...answers];
  return async () => queue.shift() ?? '';
}

describe('normalizeUserEnteredServerUrl', () => {
  it('adds https:// to remote hosts and http:// to loopback hosts', () => {
    expect(normalizeUserEnteredServerUrl('id.undefineds.co')).toBe('https://id.undefineds.co/');
    expect(normalizeUserEnteredServerUrl('localhost:3000')).toBe('http://localhost:3000/');
    expect(normalizeUserEnteredServerUrl('127.0.0.1:4000')).toBe('http://127.0.0.1:4000/');
    expect(normalizeUserEnteredServerUrl('https://pod.example.com/base')).toBe('https://pod.example.com/base/');
    expect(() => normalizeUserEnteredServerUrl('   ')).toThrow('Server URL cannot be empty.');
  });
});

describe('loginWithBrowserOidc', () => {
  it('completes loopback OIDC callback, persists oidc_oauth credentials, and renders success page', async () => {
    let saved: StoredCredentials | undefined;
    let cleared = false;
    let openedUrl = '';

    class FakeSession {
      public readonly events = new EventEmitter();
      public readonly info: { isLoggedIn: boolean; webId?: string } = { isLoggedIn: false };
      private redirectUrl = '';

      async login(opts: { redirectUrl: string; handleRedirect: (url: string) => void; tokenType?: string }) {
        expect(opts.tokenType).toBe('Bearer');
        this.redirectUrl = opts.redirectUrl;
        opts.handleRedirect('https://id.undefineds.cn/.oidc/auth?state=test-state');
      }

      async handleIncomingRedirect(url: string) {
        expect(url).toContain('code=auth-code-123');
        this.info.isLoggedIn = true;
        this.info.webId = 'https://id.undefineds.cn/alice/profile/card#me';
        this.events.emit('newTokens', {
          accessToken: 'oidc-access-token',
          refreshToken: 'oidc-refresh-token',
          expiresAt: Math.floor(Date.now() / 1000) + 3600,
          clientId: 'dynamic-client-id',
        });
      }

      getRedirectUrl() {
        return this.redirectUrl;
      }
    }

    let instance: FakeSession | undefined;
    let callbackResponseStatus = 0;
    let callbackHtml = '';
    let callbackFetchPromise: Promise<void> | undefined;

    const result = await loginWithBrowserOidc({
      baseUrl: OFFICIAL_CN_LOGIN_URL,
      timeoutMs: 10_000,
      openBrowserImpl: (url) => {
        openedUrl = url;
        callbackFetchPromise = (async () => {
          const callbackUrl = `${instance!.getRedirectUrl()}?code=auth-code-123&state=test-state`;
          const res = await fetch(callbackUrl);
          callbackResponseStatus = res.status;
          callbackHtml = await res.text();
        })();
        return true;
      },
      loadSdkImpl: async () => ({
        Session: class extends FakeSession {
          constructor() {
            super();
            instance = this;
          }
        },
        EVENTS: { NEW_TOKENS: 'newTokens' },
      }) as unknown as Awaited<ReturnType<typeof import('@undefineds.co/xpod-client').loadSolidAuthnSdk>>,
      createStorageImpl: () => ({
        get: async () => undefined,
        set: async () => undefined,
        delete: async () => undefined,
      }),
      clearStorageImpl: () => { cleared = true; },
      saveCredentialsImpl: (creds) => { saved = creds; },
      discoverPodRootImpl: async () => 'https://pods.undefineds.cn/alice/',
    });

    await callbackFetchPromise;
    expect(cleared).toBe(true);
    expect(openedUrl).toBe('https://id.undefineds.cn/.oidc/auth?state=test-state');
    expect(callbackResponseStatus).toBe(200);
    expect(callbackHtml).toContain('Signed in to Xpod');
    expect(callbackHtml).toContain('id.undefineds.cn');
    expect(callbackHtml).toContain('data-pod-sign-in="idp-chrome"');
    expect(result.authType).toBe('oidc_oauth');
    expect(result.webId).toBe('https://id.undefineds.cn/alice/profile/card#me');
    expect(result.podRoot).toBe('https://pods.undefineds.cn/alice/');
    expect(saved?.authType).toBe('oidc_oauth');
    expect(saved?.podUrl).toBe('https://pods.undefineds.cn/alice/');
    expect(saved?.secrets).toMatchObject({
      oidcAccessToken: 'oidc-access-token',
      oidcRefreshToken: 'oidc-refresh-token',
      oidcClientId: 'dynamic-client-id',
    });
  });

  it('rejects cleanly when OAuth callback returns an error', async () => {
    let callbackUrl = '';
    class FakeSession {
      public readonly events = new EventEmitter();
      public readonly info = { isLoggedIn: false };
      async login(opts: { redirectUrl: string; handleRedirect: (url: string) => void }) {
        callbackUrl = opts.redirectUrl;
        opts.handleRedirect('https://id.undefineds.co/.oidc/auth?state=cancel');
      }
      async handleIncomingRedirect() { /* not reached */ }
    }

    await expect(
      loginWithBrowserOidc({
        baseUrl: OFFICIAL_GLOBAL_LOGIN_URL,
        timeoutMs: 10_000,
        openBrowserImpl: () => {
          queueMicrotask(async () => {
            await fetch(`${callbackUrl}?error=access_denied&error_description=User+cancelled`);
          });
          return true;
        },
        loadSdkImpl: async () => ({
          Session: FakeSession,
          EVENTS: { NEW_TOKENS: 'newTokens' },
        }) as unknown as Awaited<ReturnType<typeof import('@undefineds.co/xpod-client').loadSolidAuthnSdk>>,
        createStorageImpl: () => ({ get: async () => undefined, set: async () => undefined, delete: async () => undefined }),
        clearStorageImpl: () => undefined,
        saveCredentialsImpl: () => undefined,
      }),
    ).rejects.toThrow('User cancelled');
  });
});

describe('renderBrowserLoginResultPage', () => {
  it('renders Xpod warm theme tokens, IdpChrome bar, XpodMark, serviceHost, and status badges', () => {
    const successHtml = renderBrowserLoginResultPage({
      title: 'Signed in to Xpod',
      body: 'Authentication succeeded. You can close this tab and return to your terminal.',
      ok: true,
      serviceHost: 'id.undefineds.cn',
    });

    expect(successHtml).toContain('42 38.5% 94.9%');
    expect(successHtml).toContain('260.6 36.1% 38%');
    expect(successHtml).toContain('prefers-color-scheme: dark');
    expect(successHtml).toContain('data-pod-sign-in="idp-chrome"');
    expect(successHtml).toContain('#563E84');
    expect(successHtml).toContain('viewBox="0 0 100 100"');
    expect(successHtml).toContain('Xpod · CLI');
    expect(successHtml).toContain('id.undefineds.cn');
    expect(successHtml).toContain('data-status="success"');
    expect(successHtml).toContain('Close this tab');
    expect(successHtml).toContain('xpod pod list');

    const errorHtml = renderBrowserLoginResultPage({
      title: 'Sign-in cancelled',
      body: 'User cancelled',
      ok: false,
    });

    expect(errorHtml).toContain('data-status="error"');
    expect(errorHtml).toContain('xpod login');
    expect(errorHtml).not.toContain('data-status="success"');
    expect(errorHtml).not.toContain('id.undefineds.cn');
  });

  it('HTML-escapes <script>, &, " and \' in title, body, and serviceHost', () => {
    const html = renderBrowserLoginResultPage({
      title: '<script>alert("t")</script>',
      body: 'Tom & Jerry\'s "quote"',
      ok: false,
      serviceHost: 'pod.example.com/<script>',
    });

    expect(html).not.toContain('<script>alert');
    expect(html).toContain('&lt;script&gt;alert(&quot;t&quot;)&lt;/script&gt;');
    expect(html).toContain('Tom &amp; Jerry&#39;s &quot;quote&quot;');
    expect(html).toContain('pod.example.com/&lt;script&gt;');
    expect(html).not.toContain('pod.example.com/<script>');
  });
});

describe('runLoginFlow interactive experience', () => {
  it('lets interactive users pick Global (.co) via menu and sign in with browser by default', async () => {
    const lines: string[] = [];
    let chosenServer = '';
    const result = await runLoginFlow({
      isInteractive: true,
      platform: 'darwin',
      timeZone: 'Asia/Shanghai',
      env: {},
      writeLine: (line) => lines.push(line),
      writeError: (line) => lines.push(`ERR: ${line}`),
      // Choice 2 = Global (.co), Enter = Browser (default)
      promptTextImpl: scriptedPrompts(['2', '']),
      checkServerImpl: async () => true,
      browserLoginImpl: async (opts) => {
        chosenServer = opts.baseUrl;
        opts.onAuthorizeUrl?.('https://id.undefineds.co/.oidc/auth?x=1', true);
        return {
          baseUrl: opts.baseUrl,
          webId: 'https://id.undefineds.co/bob/profile/card#me',
          authType: 'oidc_oauth',
          credentialsPath: '/tmp/credentials.json',
        };
      },
    });

    expect(chosenServer).toBe(OFFICIAL_GLOBAL_LOGIN_URL);
    expect(result.authType).toBe('oidc_oauth');
    expect(result.podRoot).toBe('https://id.undefineds.co/bob/');
    const output = lines.join('\n');
    expect(output).toContain('Select server (press Enter for default):');
    expect(output).toContain('How would you like to sign in?');
    expect(output).toContain('Signed in to Xpod!');
    expect(output).toContain('xpod auth whoami');
  });

  it('guides user with region-switch hint on wrong password, supports retry, and lets user pick among multiple WebIDs', async () => {
    const errors: string[] = [];
    const lines: string[] = [];
    let loginAttempts = 0;
    let saved: StoredCredentials | undefined;

    const result = await runLoginFlow({
      isInteractive: true,
      platform: 'darwin',
      timeZone: 'Asia/Shanghai',
      env: {},
      writeLine: (line) => lines.push(line),
      writeError: (line) => errors.push(line),
      // Server Enter (.cn), Method 2 (Password), attempt 1 email, retry 'y', attempt 2 email, pick WebID 2
      promptTextImpl: scriptedPrompts(['', '2', 'alice@example.com', 'y', 'alice@example.com', '2']),
      promptPasswordImpl: scriptedPrompts(['wrong-pass', 'right-pass']),
      checkServerImpl: async () => true,
      passwordLoginImpl: async (_email, password) => {
        loginAttempts += 1;
        return password === 'right-pass'
          ? { ok: true as const, value: 'account-token' }
          : { ok: false as const, reason: 'forbidden' as const, status: 403, message: 'Invalid email/password combination.' };
      },
      getAccountControlsImpl: async () => ({ clientCredentials: 'https://id.undefineds.cn/.account/cc/' }),
      getAccountDataImpl: async () => ({
        controls: { clientCredentials: 'https://id.undefineds.cn/.account/cc/' },
        pods: {},
        webIds: {
          'https://id.undefineds.cn/alice/profile/card#me': '1',
          'https://id.undefineds.cn/alice-work/profile/card#me': '2',
        },
        clientCredentials: {},
      }),
      createClientCredentialsImpl: async (_t, _u, webId) => ({
        ok: true as const,
        value: { id: 'cc-123', secret: 'sec-456', webId },
      }),
      accountSessionStore: memoryAccountSessionStore(),
      saveCredentialsImpl: (creds) => { saved = creds; },
      discoverPodRootImpl: async () => 'https://pods.undefineds.cn/alice-work/',
    });

    expect(loginAttempts).toBe(2);
    expect(errors.join('\n')).toContain(`xpod login --url ${OFFICIAL_GLOBAL_LOGIN_URL}`);
    expect(result.webId).toBe('https://id.undefineds.cn/alice-work/profile/card#me');
    expect(result.podRoot).toBe('https://pods.undefineds.cn/alice-work/');
    expect(saved?.authType).toBe('client_credentials');
    expect(saved?.podUrl).toBe('https://pods.undefineds.cn/alice-work/');
    expect(lines.join('\n')).toContain('Select account identity (WebID):');
  });
});

describe('pim:storage Pod root discovery', () => {
  it('parses dual-domain pim:storage from WebID Turtle profile and falls back cleanly on error', async () => {
    const turtle = `
      @prefix pim: <http://www.w3.org/ns/pim/space#>.
      <#me> pim:storage <https://pods.undefineds.cn/alice/>.
    `;
    expect(parsePimStorageFromProfile(turtle, 'https://id.undefineds.cn/alice/profile/card#me'))
      .toBe('https://pods.undefineds.cn/alice/');

    const discovered = await discoverPodRootFromWebId('https://id.undefineds.cn/alice/profile/card#me', {
      fetchImpl: (async () => new Response(turtle, { status: 200, headers: { 'content-type': 'text/turtle' } })) as unknown as typeof fetch,
    });
    expect(discovered).toBe('https://pods.undefineds.cn/alice/');

    const fallback = await discoverPodRootFromWebId('https://id.undefineds.cn/alice/profile/card#me', {
      fetchImpl: (async () => new Response('', { status: 404 })) as unknown as typeof fetch,
    });
    expect(fallback).toBe('https://id.undefineds.cn/alice/');
  });
});
