import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { spawn } from 'node:child_process';
import {
  clearOidcSessionStorage,
  createOidcSessionStorage,
  discoverPodRootFromWebId,
  getSolidCredentialsPath,
  loadSolidAuthnSdk,
  saveCredentials,
  type OidcOAuthSecrets,
} from '@undefineds.co/xpod-client';
import type { SessionTokenSet } from '@inrupt/solid-client-authn-node';
import { CliCommandError } from './output';

export interface BrowserLoginResult {
  baseUrl: string;
  webId: string;
  podRoot: string;
  authType: 'oidc_oauth';
  credentialsPath?: string;
}

export interface BrowserLoginOptions {
  baseUrl: string;
  timeoutMs?: number;
  save?: boolean;
  openBrowserImpl?: (url: string) => boolean;
  onAuthorizeUrl?: (url: string, opened: boolean) => void;
  loadSdkImpl?: typeof loadSolidAuthnSdk;
  createStorageImpl?: typeof createOidcSessionStorage;
  clearStorageImpl?: typeof clearOidcSessionStorage;
  saveCredentialsImpl?: typeof saveCredentials;
  discoverPodRootImpl?: typeof discoverPodRootFromWebId;
}

const DEFAULT_BROWSER_LOGIN_TIMEOUT_MS = 180_000;
const CALLBACK_PATH = '/callback';

export function openUrlInBrowser(url: string): boolean {
  try {
    let command: string;
    let args: string[];
    if (process.platform === 'darwin') {
      command = 'open';
      args = [url];
    } else if (process.platform === 'win32') {
      command = 'cmd';
      args = ['/c', 'start', '', url];
    } else {
      command = 'xdg-open';
      args = [url];
    }
    const child = spawn(command, args, { detached: true, stdio: 'ignore' });
    child.on('error', () => undefined);
    child.unref();
    return true;
  } catch {
    return false;
  }
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export interface BrowserLoginResultPageOptions {
  title: string;
  body: string;
  ok: boolean;
  serviceHost?: string;
}

const XPOD_MARK_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100" width="24" height="24" aria-hidden="true" focusable="false"><rect x="10" y="10" width="80" height="80" rx="18" fill="#563E84" /><g fill="#F7F4ED"><path d="M31 24H52V45H73V73Q73 76 70 76H31Q28 76 28 73V27Q28 24 31 24Z" /><path d="M58 24L76 39H58Z" /></g></svg>';

const STATUS_ICON_SVG = {
  success:
    '<svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true" focusable="false" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 8.5 6.2 11.7 13 5" /></svg>',
  error:
    '<svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true" focusable="false" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M8 3.2V9.4" /><path d="M8 12.4V12.6" /></svg>',
} as const;

function renderResultPageStyles(): string {
  return `
    :root {
      color-scheme: light dark;
      --background: 42 38.5% 94.9%;
      --foreground: 30 13.2% 14.9%;
      --card: 45 33.3% 97.6%;
      --card-foreground: 30 13.2% 14.9%;
      --sunken: 41.3 38.1% 91.8%;
      --primary: 260.6 36.1% 38%;
      --primary-hover: 261 35.7% 32.9%;
      --primary-foreground: 42 38.5% 94.9%;
      --muted-foreground: 33.3 9.8% 36.1%;
      --border: 36 13.5% 85.5%;
      --ring: 260.6 36.1% 38%;
      --success: 160 48% 30%;
      --destructive: 352 43% 49%;
    }

    @media (prefers-color-scheme: dark) {
      :root {
        --background: 30 13.8% 11.4%;
        --foreground: 42 38.5% 94.9%;
        --card: 30 13.2% 14.9%;
        --card-foreground: 42 38.5% 94.9%;
        --sunken: 30 13.6% 8.6%;
        --primary: 270 16.7% 71.8%;
        --primary-hover: 271.6 16.8% 77.8%;
        --primary-foreground: 30 13.8% 11.4%;
        --muted-foreground: 34.3 15.8% 73.9%;
        --border: 30 12.3% 25.5%;
        --ring: 270 16.7% 71.8%;
        --success: 160 48% 42%;
        --destructive: 352 43% 49%;
      }
    }

    * { box-sizing: border-box; }

    body {
      margin: 0;
      min-height: 100vh;
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 16px;
      background: hsl(var(--background));
      color: hsl(var(--foreground));
      font-family: 'PingFang SC', 'SF Pro Text', -apple-system, BlinkMacSystemFont, 'Segoe UI', 'Noto Sans SC', 'Helvetica Neue', Arial, sans-serif;
      font-size: 14px;
      line-height: 22px;
      -webkit-font-smoothing: antialiased;
    }

    .pod-sign-in-frame {
      width: min(440px, calc(100vw - 32px));
      background: hsl(var(--card));
      border: 1px solid hsl(var(--border));
      border-radius: 16px;
      overflow: hidden;
      box-shadow: 0 10px 15px -3px rgb(0 0 0 / 0.05), 0 4px 6px -4px rgb(0 0 0 / 0.05);
    }

    .idp-chrome {
      min-height: 56px;
      padding: 8px 24px;
      background: hsl(var(--sunken));
      border-bottom: 1px solid hsl(var(--border));
      display: flex;
      align-items: center;
      gap: 12px;
      font-size: 13px;
      color: hsl(var(--foreground));
    }

    .idp-chrome__mark { display: flex; align-items: center; }

    .idp-chrome__label { font-weight: 500; letter-spacing: 0.01em; }

    .idp-chrome__host {
      margin-left: auto;
      font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      font-size: 12px;
      color: hsl(var(--muted-foreground));
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }

    .pod-sign-in-frame__content { padding: 28px 24px 24px; text-align: left; }

    .status-badge {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      height: 24px;
      padding: 0 10px 0 8px;
      border-radius: 999px;
      font-size: 12px;
      font-weight: 500;
      line-height: 1;
    }

    .status-badge[data-status='success'] {
      color: hsl(var(--success));
      background: hsl(var(--success) / 0.12);
    }

    .status-badge[data-status='error'] {
      color: hsl(var(--destructive));
      background: hsl(var(--destructive) / 0.12);
    }

    .status-badge svg { display: block; }

    h1 {
      margin: 14px 0 8px;
      font-size: 18px;
      font-weight: 600;
      line-height: 26px;
      color: hsl(var(--foreground));
    }

    p {
      margin: 0;
      font-size: 14px;
      line-height: 22px;
      color: hsl(var(--muted-foreground));
    }

    .terminal-hint {
      margin-top: 20px;
      padding: 10px 12px;
      border-radius: 10px;
      background: hsl(var(--sunken));
      border: 1px solid hsl(var(--border));
      font-size: 12px;
      line-height: 18px;
      color: hsl(var(--muted-foreground));
    }

    .terminal-hint code {
      font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      color: hsl(var(--foreground));
    }

    .action-row { margin-top: 20px; }

    .action-row button {
      width: 100%;
      height: 40px;
      padding: 0 16px;
      border: 0;
      border-radius: 8px;
      background: hsl(var(--primary));
      color: hsl(var(--primary-foreground));
      font-family: inherit;
      font-size: 14px;
      font-weight: 500;
      cursor: pointer;
      transition: background-color 120ms ease-in-out;
    }

    .action-row button:hover { background: hsl(var(--primary-hover)); }

    .action-row button:focus-visible {
      outline: 2px solid hsl(var(--ring));
      outline-offset: 3px;
    }
  `;
}

export function renderBrowserLoginResultPage(options: BrowserLoginResultPageOptions): string {
  const safeTitle = escapeHtml(options.title);
  const safeBody = escapeHtml(options.body);
  const serviceHost = options.serviceHost ? escapeHtml(options.serviceHost) : '';
  const status = options.ok ? 'success' : 'error';
  const statusLabel = options.ok ? 'Success' : 'Failed';
  const icon = options.ok ? STATUS_ICON_SVG.success : STATUS_ICON_SVG.error;
  const hint = options.ok
    ? 'Run <code>xpod pod list</code> in your terminal to see your pods.'
    : 'Run <code>xpod login</code> in your terminal to try again.';
  const hostBadge = serviceHost
    ? `\n        <span class="idp-chrome__host">${serviceHost}</span>`
    : '';

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>${safeTitle}</title>
  <style>${renderResultPageStyles()}
  </style>
</head>
<body>
  <div class="pod-sign-in-frame">
    <header class="idp-chrome" data-pod-sign-in="idp-chrome">
      <span class="idp-chrome__mark">${XPOD_MARK_SVG}</span>
      <span class="idp-chrome__label">Xpod · CLI</span>${hostBadge}
    </header>
    <main class="pod-sign-in-frame__content">
      <span class="status-badge" data-status="${status}">${icon}${statusLabel}</span>
      <h1>${safeTitle}</h1>
      <p>${safeBody}</p>
      <div class="terminal-hint">${hint}</div>
      <div class="action-row">
        <button type="button" onclick="window.close()">Close this tab</button>
      </div>
    </main>
  </div>
</body>
</html>`;
}

function resolveServiceHost(baseUrl: string): string {
  try {
    return new URL(baseUrl).host;
  } catch {
    return '';
  }
}

function disposeRefreshTimer(session: unknown): void {
  const handle = (session as { lastTimeoutHandle?: ReturnType<typeof setTimeout> | number } | null | undefined)
    ?.lastTimeoutHandle;
  if (handle) {
    clearTimeout(handle as ReturnType<typeof setTimeout>);
  }
}

function closeServer(server: Server): Promise<void> {
  return new Promise((resolve) => {
    server.close(() => resolve());
  });
}

/**
 * Signs in using Solid OIDC Authorization Code + PKCE via the user's browser
 * and an ephemeral loopback callback (`http://127.0.0.1:<port>/callback`).
 */
export async function loginWithBrowserOidc(options: BrowserLoginOptions): Promise<BrowserLoginResult> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_BROWSER_LOGIN_TIMEOUT_MS;
  const shouldSave = options.save !== false;
  const openBrowser = options.openBrowserImpl ?? openUrlInBrowser;
  const loadSdk = options.loadSdkImpl ?? loadSolidAuthnSdk;
  const createStorage = options.createStorageImpl ?? createOidcSessionStorage;
  const clearStorage = options.clearStorageImpl ?? clearOidcSessionStorage;
  const persistCredentials = options.saveCredentialsImpl ?? saveCredentials;
  const serviceHost = resolveServiceHost(options.baseUrl);

  const { Session, EVENTS } = await loadSdk();
  if (shouldSave) {
    clearStorage();
  }
  const storage = createStorage();
  const session = new Session({ storage, keepAlive: false });

  let capturedTokenSet: SessionTokenSet | null = null;
  const onNewTokens = (tokenSet: SessionTokenSet): void => {
    capturedTokenSet = tokenSet;
  };
  session.events.on(EVENTS.NEW_TOKENS, onNewTokens);

  let resolveCallback!: (incomingUrl: string) => void;
  let rejectCallback!: (error: Error) => void;
  const callbackPromise = new Promise<string>((resolve, reject) => {
    resolveCallback = resolve;
    rejectCallback = reject;
  });

  let callbackHandled = false;
  let port = 0;
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const reqUrl = new URL(req.url ?? '/', `http://127.0.0.1:${port}`);
    if (reqUrl.pathname !== CALLBACK_PATH) {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('Not found');
      return;
    }
    if (callbackHandled) {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(
        renderBrowserLoginResultPage({
          title: 'Already signed in',
          body: 'You can close this tab and return to your terminal.',
          ok: true,
          serviceHost,
        }),
      );
      return;
    }
    callbackHandled = true;

    const oauthError = reqUrl.searchParams.get('error');
    if (oauthError) {
      const description = reqUrl.searchParams.get('error_description') || oauthError;
      res.writeHead(400, { 'content-type': 'text/html; charset=utf-8' });
      res.end(
        renderBrowserLoginResultPage({
          title: 'Sign-in cancelled',
          body: description,
          ok: false,
          serviceHost,
        }),
      );
      rejectCallback(new CliCommandError('browser_auth_failed', `Browser sign-in was rejected: ${description}`, 1));
      return;
    }

    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(
      renderBrowserLoginResultPage({
        title: 'Signed in to Xpod',
        body: 'Authentication succeeded. You can close this tab and return to your terminal.',
        ok: true,
        serviceHost,
      }),
    );
    resolveCallback(reqUrl.toString());
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });

  const address = server.address();
  if (!address || typeof address === 'string') {
    await closeServer(server);
    throw new CliCommandError('browser_auth_failed', 'Failed to start local authentication callback server', 1);
  }
  port = address.port;
  const redirectUrl = `http://127.0.0.1:${port}${CALLBACK_PATH}`;

  const timer = setTimeout(() => {
    rejectCallback(
      new CliCommandError(
        'browser_auth_timeout',
        'Timed out waiting for browser sign-in. Run `xpod login` again or use `xpod login --password-login`.',
        1,
      ),
    );
  }, timeoutMs);

  try {
    let authorizationUrl: string | undefined;
    await session.login({
      oidcIssuer: options.baseUrl,
      redirectUrl,
      clientName: 'Xpod CLI',
      tokenType: 'Bearer',
      handleRedirect: (url: string) => {
        authorizationUrl = url;
        const opened = openBrowser(url);
        options.onAuthorizeUrl?.(url, opened);
      },
    });

    if (!authorizationUrl) {
      throw new CliCommandError(
        'browser_auth_failed',
        `Identity server at ${options.baseUrl} did not return a browser sign-in URL. Try \`xpod login --password-login\`.`,
        1,
      );
    }

    const incomingUrl = await callbackPromise;
    await session.handleIncomingRedirect(incomingUrl);

    const webId = session.info.webId;
    const tokenSet = capturedTokenSet as SessionTokenSet | null;
    if (!session.info.isLoggedIn || !webId || !tokenSet?.accessToken) {
      throw new CliCommandError(
        'browser_auth_failed',
        'Browser sign-in completed, but the identity server did not issue a usable session token.',
        1,
      );
    }

    const expiresAt = tokenSet.expiresAt
      ? new Date(tokenSet.expiresAt * 1000).toISOString()
      : new Date(Date.now() + 3600_000).toISOString();

    const secrets: OidcOAuthSecrets = {
      oidcRefreshToken: tokenSet.refreshToken ?? '',
      oidcAccessToken: tokenSet.accessToken,
      oidcExpiresAt: expiresAt,
      ...(tokenSet.clientId ? { oidcClientId: tokenSet.clientId } : {}),
    };

    const discoverPodRoot = options.discoverPodRootImpl ?? discoverPodRootFromWebId;
    const podRoot = await discoverPodRoot(webId, { accessToken: tokenSet.accessToken });

    if (shouldSave) {
      persistCredentials({
        url: options.baseUrl,
        webId,
        podUrl: podRoot,
        authType: 'oidc_oauth',
        secrets,
      });
    }

    return {
      baseUrl: options.baseUrl,
      webId,
      podRoot,
      authType: 'oidc_oauth',
      ...(shouldSave ? { credentialsPath: getSolidCredentialsPath() } : {}),
    };
  } finally {
    clearTimeout(timer);
    disposeRefreshTimer(session);
    const events = session.events as { off?: (e: string, fn: unknown) => void; removeListener?: (e: string, fn: unknown) => void };
    if (typeof events.off === 'function') events.off(EVENTS.NEW_TOKENS, onNewTokens);
    else if (typeof events.removeListener === 'function') events.removeListener(EVENTS.NEW_TOKENS, onNewTokens);
    await closeServer(server);
  }
}
