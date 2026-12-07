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

function renderResultPage(title: string, body: string, ok: boolean): string {
  const accent = ok ? '#15803d' : '#b91c1c';
  const safeTitle = title.replace(/[<>&"]/g, '');
  const safeBody = body.replace(/[<>&"]/g, '');
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>${safeTitle}</title>
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; margin: 0; min-height: 100vh;
      display: grid; place-items: center; background: #f8fafc; color: #0f172a; }
    main { max-width: 460px; padding: 28px 32px; background: #fff; border-radius: 14px;
      box-shadow: 0 8px 30px rgba(15, 23, 42, 0.08); text-align: center; }
    h1 { margin: 0 0 10px; font-size: 20px; color: ${accent}; }
    p { margin: 0; font-size: 14px; line-height: 1.6; color: #475569; }
  </style>
</head>
<body>
  <main>
    <h1>${safeTitle}</h1>
    <p>${safeBody}</p>
  </main>
</body>
</html>`;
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
      res.end(renderResultPage('Already signed in', 'You can close this tab and return to your terminal.', true));
      return;
    }
    callbackHandled = true;

    const oauthError = reqUrl.searchParams.get('error');
    if (oauthError) {
      const description = reqUrl.searchParams.get('error_description') || oauthError;
      res.writeHead(400, { 'content-type': 'text/html; charset=utf-8' });
      res.end(renderResultPage('Sign-in cancelled', description, false));
      rejectCallback(new CliCommandError('browser_auth_failed', `Browser sign-in was rejected: ${description}`, 1));
      return;
    }

    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(renderResultPage('Signed in to Xpod', 'Authentication succeeded. You can close this tab and return to your terminal.', true));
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
