import type { IncomingMessage, ServerResponse } from 'node:http';
import { getLoggerFor } from 'global-logger-factory';
import type { ApiServer } from '../ApiServer';
import type { AuthenticatedRequest } from '../middleware/AuthMiddleware';
import { readBoundedJsonBody } from '../http/readBoundedJsonBody';
import {
  type CliDeviceAuthStore,
  type CliDeviceRole,
  createCliDeviceAuthStore,
  normalizeUserCode,
} from './CliDeviceAuthStore';
import {
  type CliDeviceInviteStore,
  createCliDeviceInviteStore,
} from './CliDeviceInviteStore';

export const CLI_DEVICE_AUTH_BASE_PATH = '/v1/auth/device';

export interface VerifyAccountWebIdInput {
  webId: string;
  cookieHeader?: string;
  authorizationHeader?: string;
}

export interface CliDeviceAuthHandlerOptions {
  /** Public origin advertised in verificationUri (e.g. https://id.undefineds.cn). */
  publicBaseUrl?: string;
  /** Internal or public Solid/CSS base URL used to verify browser account sessions against /.account/. */
  solidBaseUrl: string;
  /** Optional custom store (defaults to Redis if redisUrl set, else bounded memory). */
  store?: CliDeviceAuthStore;
  /** Optional custom single-use invite store (defaults to Redis if redisUrl set, else bounded memory). */
  inviteStore?: CliDeviceInviteStore;
  redisUrl?: string;
  /** Optional custom account session verifier (for tests). */
  verifyAccountOwnsWebId?: (input: VerifyAccountWebIdInput) => Promise<boolean>;
  fetchImpl?: typeof fetch;
}

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function normalizeOrigin(raw: string): string {
  return raw.replace(/\/+$/, '');
}

function resolveRequestOrigin(req: IncomingMessage, fallbackBaseUrl: string): string {
  const forwardedProto = firstHeaderValue(req.headers['x-forwarded-proto']);
  const forwardedHost = firstHeaderValue(req.headers['x-forwarded-host']);
  const host = forwardedHost || firstHeaderValue(req.headers.host);
  if (host) {
    const proto = forwardedProto === 'https' || forwardedProto === 'http'
      ? forwardedProto
      : (fallbackBaseUrl.startsWith('https://') ? 'https' : 'http');
    return `${proto}://${host}`;
  }
  return normalizeOrigin(fallbackBaseUrl);
}

function firstHeaderValue(header: string | string[] | undefined): string | undefined {
  const raw = Array.isArray(header) ? header[0] : header;
  if (!raw) return undefined;
  return raw.split(',')[0]?.trim() || undefined;
}

async function defaultVerifyAccountOwnsWebId(
  solidBaseUrl: string,
  input: VerifyAccountWebIdInput,
  fetchImpl: typeof fetch,
): Promise<boolean> {
  if (!input.cookieHeader && !input.authorizationHeader) {
    return false;
  }
  const base = solidBaseUrl.endsWith('/') ? solidBaseUrl : `${solidBaseUrl}/`;
  const headers: Record<string, string> = { Accept: 'application/json' };
  if (input.cookieHeader) headers.Cookie = input.cookieHeader;
  if (input.authorizationHeader) headers.Authorization = input.authorizationHeader;

  try {
    const response = await fetchImpl(`${base}.account/`, {
      headers,
      signal: AbortSignal.timeout(5_000),
    });
    if (!response.ok) return false;
    const data = await response.json() as {
      webIds?: Record<string, string>;
      controls?: { account?: { webId?: string } };
    };
    if (data.webIds && Object.prototype.hasOwnProperty.call(data.webIds, input.webId)) {
      return true;
    }
    const webIdEndpoint = data.controls?.account?.webId;
    if (webIdEndpoint) {
      const targetUrl = webIdEndpoint.startsWith('http://') || webIdEndpoint.startsWith('https://')
        ? webIdEndpoint
        : new URL(webIdEndpoint, base).toString();
      const webIdRes = await fetchImpl(targetUrl, {
        headers,
        signal: AbortSignal.timeout(5_000),
      });
      if (!webIdRes.ok) return false;
      const webIdData = await webIdRes.json() as {
        webIds?: Record<string, string>;
        webIdLinks?: Record<string, string>;
      };
      const map = webIdData.webIds ?? webIdData.webIdLinks ?? {};
      return Object.prototype.hasOwnProperty.call(map, input.webId);
    }
    return false;
  } catch {
    return false;
  }
}

export function renderDeviceApprovalPage(options: {
  serviceHost: string;
  initialUserCode?: string;
}): string {
  const safeHost = escapeHtml(options.serviceHost);
  const safeCode = escapeHtml(options.initialUserCode ?? '');
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Authorize Device — Xpod</title>
  <style>
    :root {
      color-scheme: light dark;
      --bg: #f7f4ed;
      --surface: #fbf9f5;
      --border: #e4ded2;
      --text: #2a2621;
      --muted: #655f56;
      --primary: #563e84;
      --primary-hover: #493471;
      --primary-soft: rgba(86, 62, 132, 0.12);
      --danger: #dc2626;
      --success: #15803d;
      --radius: 16px;
    }
    @media (prefers-color-scheme: dark) {
      :root {
        --bg: #151412;
        --surface: #1e1c19;
        --border: #2f2c27;
        --text: #f7f4ed;
        --muted: #ada69a;
        --primary: #9d85cf;
        --primary-hover: #8a6ec4;
        --primary-soft: rgba(157, 133, 207, 0.16);
        --danger: #f87171;
        --success: #4ade80;
      }
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      min-height: 100vh;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      background: var(--bg);
      color: var(--text);
      display: flex;
      flex-direction: column;
    }
    header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      padding: 16px 24px;
      border-bottom: 1px solid var(--border);
      background: var(--surface);
    }
    .brand {
      display: inline-flex;
      align-items: center;
      gap: 10px;
      font-weight: 600;
      font-size: 15px;
    }
    .host { font-size: 13px; color: var(--muted); }
    main {
      flex: 1;
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 24px 16px;
    }
    .card {
      width: 100%;
      max-width: 440px;
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: var(--radius);
      padding: 28px;
      box-shadow: 0 8px 30px rgba(0, 0, 0, 0.04);
    }
    h1 { margin: 0 0 8px; font-size: 20px; font-weight: 600; }
    p.sub { margin: 0 0 20px; font-size: 14px; color: var(--muted); line-height: 1.5; }
    label { display: block; font-size: 13px; font-weight: 500; margin-bottom: 6px; }
    input, select {
      width: 100%;
      padding: 10px 12px;
      border: 1px solid var(--border);
      border-radius: 10px;
      background: var(--bg);
      color: var(--text);
      font-size: 15px;
      margin-bottom: 14px;
    }
    input.code-input {
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-size: 20px;
      letter-spacing: 0.14em;
      text-align: center;
      text-transform: uppercase;
    }
    .meta {
      background: var(--bg);
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 12px 14px;
      margin-bottom: 16px;
      font-size: 13px;
      line-height: 1.6;
    }
    .meta-row { display: flex; justify-content: space-between; gap: 12px; }
    .meta-key { color: var(--muted); }
    .badge {
      display: inline-block;
      padding: 2px 8px;
      border-radius: 999px;
      background: var(--primary-soft);
      color: var(--primary);
      font-weight: 600;
      font-size: 12px;
    }
    .actions { display: flex; gap: 10px; margin-top: 8px; }
    button {
      flex: 1;
      min-height: 44px;
      padding: 11px 16px;
      border-radius: 12px;
      font-size: 14px;
      font-weight: 600;
      cursor: pointer;
      border: 1px solid transparent;
    }
    button.primary { background: var(--primary); color: #ffffff; }
    button.primary:hover { background: var(--primary-hover); }
    button.secondary { background: transparent; border-color: var(--border); color: var(--text); }
    button:disabled { opacity: 0.55; cursor: not-allowed; }
    .status {
      margin-top: 14px;
      font-size: 13px;
      line-height: 1.5;
    }
    .status.error { color: var(--danger); }
    .status.success { color: var(--success); font-weight: 500; }
    .hidden { display: none; }
    a { color: var(--primary); text-decoration: none; }
  </style>
</head>
<body>
  <header>
    <div class="brand">
      <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100" width="24" height="24" aria-hidden="true" focusable="false">
        <rect x="10" y="10" width="80" height="80" rx="18" fill="#563E84" />
        <g fill="#F7F4ED">
          <path d="M31 24H52V45H73V73Q73 76 70 76H31Q28 76 28 73V27Q28 24 31 24Z" />
          <path d="M58 24L76 39H58Z" />
        </g>
      </svg>
      <span>Xpod</span>
    </div>
    <span class="host">${safeHost}</span>
  </header>
  <main>
    <section class="card">
      <h1>Authorize Device</h1>
      <p class="sub">Confirm the code shown in your terminal to connect this device to your Solid Pod.</p>

      <form id="signin-box" class="hidden" novalidate>
        <p class="sub">Sign in with your Xpod account to approve this device.</p>
        <label for="email">Email</label>
        <input id="email" type="email" autocomplete="email" placeholder="you@example.com" />
        <label for="password">Password</label>
        <input id="password" type="password" autocomplete="current-password" />
        <div class="actions">
          <button id="btn-signin" class="primary" type="submit">Sign in</button>
        </div>
        <p class="status"><a href="/.account/login/password/forgot/">Forgot password?</a></p>
      </form>

      <form id="code-box" class="hidden" novalidate>
        <label for="user-code">Device code</label>
        <input id="user-code" class="code-input" value="${safeCode}" maxlength="9" placeholder="XXXX-YYYY" />
        <div id="device-meta" class="meta hidden"></div>
        <div id="webid-row" class="hidden">
          <label for="webid-select">Account identity (WebID)</label>
          <select id="webid-select"></select>
        </div>
        <div id="pod-row" class="hidden">
          <label for="pod-select">Target Pod</label>
          <select id="pod-select"></select>
        </div>
        <div class="actions">
          <button id="btn-lookup" class="primary" type="submit">Continue</button>
          <button id="btn-approve" class="primary hidden" type="button">Authorize Device</button>
          <button id="btn-deny" class="secondary hidden" type="button">Deny</button>
        </div>
      </form>

      <p id="status" class="status"></p>
    </section>
  </main>
  <script>
    (function () {
      const signinBox = document.getElementById('signin-box');
      const codeBox = document.getElementById('code-box');
      const codeInput = document.getElementById('user-code');
      const deviceMeta = document.getElementById('device-meta');
      const webIdRow = document.getElementById('webid-row');
      const webIdSelect = document.getElementById('webid-select');
      const podRow = document.getElementById('pod-row');
      const podSelect = document.getElementById('pod-select');
      const btnLookup = document.getElementById('btn-lookup');
      const btnApprove = document.getElementById('btn-approve');
      const btnDeny = document.getElementById('btn-deny');
      const btnSignin = document.getElementById('btn-signin');
      const statusEl = document.getElementById('status');

      let accountToken = '';
      let accountData = null;
      let activeSession = null;

      function setStatus(text, kind) {
        statusEl.textContent = text || '';
        statusEl.className = 'status' + (kind ? ' ' + kind : '');
      }

      function accountHeaders(extra) {
        const h = Object.assign({ Accept: 'application/json' }, extra || {});
        if (accountToken) h.Authorization = 'CSS-Account-Token ' + accountToken;
        return h;
      }

      async function loadAccount() {
        const res = await fetch('/.account/', { credentials: 'include', headers: accountHeaders() });
        if (!res.ok) return null;
        const data = await res.json();
        if (!data || !data.controls || !data.controls.account || !data.controls.account.clientCredentials) {
          return null;
        }
        let webIds = Object.keys(data.webIds || {});
        if (webIds.length === 0 && data.controls.account.webId) {
          const wr = await fetch(data.controls.account.webId, { credentials: 'include', headers: accountHeaders() });
          if (wr.ok) {
            const wd = await wr.json();
            webIds = Object.keys(wd.webIds || wd.webIdLinks || {});
          }
        }
        return {
          clientCredentialsUrl: data.controls.account.clientCredentials,
          pods: Object.keys(data.pods || {}),
          webIds,
        };
      }

      function populateSelect(select, row, values, prompt) {
        select.innerHTML = '';
        if (values.length > 1) {
          const placeholder = document.createElement('option');
          placeholder.value = '';
          placeholder.textContent = prompt;
          placeholder.disabled = true;
          placeholder.selected = true;
          select.appendChild(placeholder);
        }
        for (const value of values) {
          const opt = document.createElement('option');
          opt.value = value;
          opt.textContent = value;
          select.appendChild(opt);
        }
        row.classList.toggle('hidden', values.length <= 1);
      }

      function populateWebIds(webIds, pods) {
        populateSelect(webIdSelect, webIdRow, webIds, 'Choose an account identity');
        populateSelect(podSelect, podRow, pods, 'Choose a target Pod');
      }

      async function lookupCode() {
        const code = codeInput.value.trim();
        if (!code) {
          setStatus('Enter the 8-character code shown in your terminal.', 'error');
          return;
        }
        setStatus('Checking device code…');
        const res = await fetch('/v1/auth/device/info?user_code=' + encodeURIComponent(code), {
          credentials: 'include',
          headers: accountHeaders(),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          activeSession = null;
          deviceMeta.classList.add('hidden');
          btnApprove.classList.add('hidden');
          btnDeny.classList.add('hidden');
          btnLookup.classList.remove('hidden');
          setStatus(data.error || 'Code not found or expired.', 'error');
          return;
        }
        activeSession = data;
        deviceMeta.innerHTML = '';
        const rows = [
          ['Device', data.deviceName || data.hostname || 'Headless Xpod CLI'],
          ['Host', data.hostname || 'Not reported'],
          ['Role', data.deviceRole || 'workstation'],
          ['Code', data.userCode],
        ];
        for (const [k, v] of rows) {
          const row = document.createElement('div');
          row.className = 'meta-row';
          const keyEl = document.createElement('span');
          keyEl.className = 'meta-key';
          keyEl.textContent = k;
          const valEl = document.createElement('span');
          if (k === 'Role') {
            const badge = document.createElement('span');
            badge.className = 'badge';
            badge.textContent = v;
            valEl.appendChild(badge);
          } else {
            valEl.textContent = v;
          }
          row.appendChild(keyEl);
          row.appendChild(valEl);
          deviceMeta.appendChild(row);
        }
        deviceMeta.classList.remove('hidden');
        btnLookup.classList.add('hidden');
        btnApprove.classList.remove('hidden');
        btnDeny.classList.remove('hidden');
        setStatus('Verify the device details above, then authorize.');
      }

      signinBox.addEventListener('submit', async (event) => {
        event.preventDefault();
        const email = document.getElementById('email').value.trim();
        const password = document.getElementById('password').value;
        if (!email || !password) {
          setStatus('Enter your email and password.', 'error');
          return;
        }
        btnSignin.disabled = true;
        setStatus('Signing in…');
        try {
          const res = await fetch('/.account/login/password/', {
            method: 'POST',
            credentials: 'include',
            headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
            body: JSON.stringify({ email, password }),
          });
          const data = await res.json().catch(() => ({}));
          if (!res.ok || !data.authorization) {
            setStatus(data.message || 'Sign-in failed. Check your email and password.', 'error');
            return;
          }
          accountToken = data.authorization;
          await bootstrap();
        } finally {
          btnSignin.disabled = false;
        }
      });

      codeBox.addEventListener('submit', (event) => {
        event.preventDefault();
        if (!btnLookup.classList.contains('hidden')) {
          void lookupCode();
        }
      });

      btnApprove.addEventListener('click', async () => {
        if (!activeSession || !accountData) return;
        const webId = webIdSelect.value;
        const podUrl = podSelect.value || undefined;
        if (!webId) {
          setStatus(accountData.webIds.length ? 'Choose an account identity.' : 'No WebID found on this account.', 'error');
          return;
        }
        if (accountData.pods.length && !podUrl) {
          setStatus('Choose a target Pod.', 'error');
          return;
        }
        btnApprove.disabled = true;
        btnDeny.disabled = true;
        setStatus('Minting device credentials…');
        try {
          const label = 'xpod-device:' + (activeSession.deviceName || activeSession.hostname || activeSession.userCode);
          const credRes = await fetch(accountData.clientCredentialsUrl, {
            method: 'POST',
            credentials: 'include',
            headers: accountHeaders({ 'Content-Type': 'application/json' }),
            body: JSON.stringify({ name: label.slice(0, 64), webId }),
          });
          const cred = await credRes.json().catch(() => ({}));
          if (!credRes.ok || !cred.id || !cred.secret) {
            setStatus('Failed to mint device credentials. Please sign in again.', 'error');
            return;
          }
          const approveRes = await fetch('/v1/auth/device/approve', {
            method: 'POST',
            credentials: 'include',
            headers: accountHeaders({ 'Content-Type': 'application/json' }),
            body: JSON.stringify({
              userCode: activeSession.userCode,
              webId,
              podUrl,
              clientId: cred.id,
              clientSecret: cred.secret,
            }),
          });
          const approveData = await approveRes.json().catch(() => ({}));
          if (!approveRes.ok) {
            setStatus(approveData.error || 'Could not authorize device.', 'error');
            return;
          }
          btnApprove.classList.add('hidden');
          btnDeny.classList.add('hidden');
          setStatus('Device authorized! You can close this tab and return to your terminal.', 'success');
        } finally {
          btnApprove.disabled = false;
          btnDeny.disabled = false;
        }
      });

      btnDeny.addEventListener('click', async () => {
        if (!activeSession) return;
        btnApprove.disabled = true;
        btnDeny.disabled = true;
        await fetch('/v1/auth/device/deny', {
          method: 'POST',
          credentials: 'include',
          headers: accountHeaders({ 'Content-Type': 'application/json' }),
          body: JSON.stringify({ userCode: activeSession.userCode }),
        });
        btnApprove.classList.add('hidden');
        btnDeny.classList.add('hidden');
        setStatus('Authorization request denied.', 'error');
      });

      async function bootstrap() {
        accountData = await loadAccount();
        if (!accountData) {
          signinBox.classList.remove('hidden');
          codeBox.classList.add('hidden');
          setStatus('');
          return;
        }
        signinBox.classList.add('hidden');
        codeBox.classList.remove('hidden');
        populateWebIds(accountData.webIds, accountData.pods || []);
        setStatus('');
        if (codeInput.value.trim().length >= 8) {
          await lookupCode();
        }
      }

      void bootstrap();
    })();
  </script>
</body>
</html>`;
}

export function registerCliDeviceAuthRoutes(
  server: ApiServer,
  options: CliDeviceAuthHandlerOptions,
): CliDeviceAuthStore {
  const logger = getLoggerFor('CliDeviceAuthHandler');
  const store = options.store ?? createCliDeviceAuthStore({ redisUrl: options.redisUrl });
  const inviteStore = options.inviteStore ?? createCliDeviceInviteStore({ redisUrl: options.redisUrl });
  const fetchImpl = options.fetchImpl ?? fetch;
  const verifyAccountOwnsWebId = options.verifyAccountOwnsWebId
    ?? ((input: VerifyAccountWebIdInput) => defaultVerifyAccountOwnsWebId(options.solidBaseUrl, input, fetchImpl));

  if (store.close) {
    const closeStore = store.close.bind(store);
    server.addShutdownHandler(async () => {
      await closeStore();
    });
  }
  if (inviteStore.close) {
    const closeInviteStore = inviteStore.close.bind(inviteStore);
    server.addShutdownHandler(async () => {
      await closeInviteStore();
    });
  }

  // Browser verification page (works on laptop & mobile browsers, same origin as CSS /.account/).
  server.get(CLI_DEVICE_AUTH_BASE_PATH, async (req, res) => {
    const parsedUrl = new URL(req.url ?? CLI_DEVICE_AUTH_BASE_PATH, 'http://xpod.local');
    const initialUserCode = parsedUrl.searchParams.get('user_code') ?? '';
    const origin = options.publicBaseUrl
      ? normalizeOrigin(options.publicBaseUrl)
      : resolveRequestOrigin(req, options.solidBaseUrl);
    let serviceHost = origin;
    try {
      serviceHost = new URL(origin).host;
    } catch {
      // Keep fallback
    }
    const html = renderDeviceApprovalPage({ serviceHost, initialUserCode });
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Frame-Options': 'DENY',
      'Content-Length': Buffer.byteLength(html),
    });
    res.end(html);
  }, { public: true });

  // Issue device code + user code for headless CLI.
  server.post(`${CLI_DEVICE_AUTH_BASE_PATH}/code`, async (req, res) => {
    const body = await readBoundedJsonBody(req, { limitBytes: 4096 });
    if (!body.ok) {
      sendJson(res, body.status, { error: body.error });
      return;
    }
    const value = (body.value && typeof body.value === 'object' ? body.value : {}) as {
      deviceName?: unknown;
      deviceRole?: unknown;
      hostname?: unknown;
    };
    const deviceRole: CliDeviceRole = value.deviceRole === 'controller' ? 'controller' : 'workstation';
    const session = await store.create({
      deviceName: typeof value.deviceName === 'string' ? value.deviceName : undefined,
      deviceRole,
      hostname: typeof value.hostname === 'string' ? value.hostname : undefined,
    });
    const origin = options.publicBaseUrl
      ? normalizeOrigin(options.publicBaseUrl)
      : resolveRequestOrigin(req, options.solidBaseUrl);
    const verificationUri = `${origin}${CLI_DEVICE_AUTH_BASE_PATH}`;
    const verificationUriComplete = `${verificationUri}?user_code=${encodeURIComponent(session.userCode)}`;
    logger.debug(`Issued CLI device auth code ${session.userCode} (role=${session.deviceRole})`);
    sendJson(res, 200, {
      deviceCode: session.deviceCode,
      userCode: session.userCode,
      verificationUri,
      verificationUriComplete,
      expiresIn: Math.max(1, Math.round((session.expiresAt - session.createdAt) / 1_000)),
      interval: session.intervalSeconds,
    });
  }, { public: true });

  // Inspect non-secret pending request info by user_code.
  server.get(`${CLI_DEVICE_AUTH_BASE_PATH}/info`, async (req, res) => {
    const parsedUrl = new URL(req.url ?? CLI_DEVICE_AUTH_BASE_PATH, 'http://xpod.local');
    const rawCode = parsedUrl.searchParams.get('user_code') ?? parsedUrl.searchParams.get('userCode') ?? '';
    if (normalizeUserCode(rawCode).length !== 8) {
      sendJson(res, 400, { error: 'Enter a valid 8-character device code.' });
      return;
    }
    const session = await store.findByUserCode(rawCode);
    if (!session || session.status !== 'pending') {
      sendJson(res, 404, { error: 'Device code not found or expired.' });
      return;
    }
    sendJson(res, 200, {
      userCode: session.userCode,
      deviceName: session.deviceName,
      deviceRole: session.deviceRole,
      hostname: session.hostname,
      status: session.status,
      expiresAt: session.expiresAt,
      ...(session.expectedWebId ? { expectedWebId: session.expectedWebId } : {}),
      ...(session.expectedPodUrl ? { expectedPodUrl: session.expectedPodUrl } : {}),
      ...(session.inviteId ? { inviteBound: true } : {}),
    });
  }, { public: true });

  // Issue a short-lived, single-use, SHA-256-hashed join invite bound to the caller's Solid WebID.
  server.post(`${CLI_DEVICE_AUTH_BASE_PATH}/invite`, async (req: AuthenticatedRequest, res) => {
    const auth = req.auth;
    if (auth?.type !== 'solid' || auth.internalInvocation || auth.viaGatewayApiKey) {
      sendJson(res, 403, { error: 'Authenticated Solid owner session is required to create a device invite.' });
      return;
    }
    const body = await readBoundedJsonBody(req, { limitBytes: 2048 });
    if (!body.ok) {
      sendJson(res, body.status, { error: body.error });
      return;
    }
    const value = (body.value && typeof body.value === 'object' ? body.value : {}) as {
      deviceName?: unknown;
      deviceRole?: unknown;
      podUrl?: unknown;
      expiresInSeconds?: unknown;
    };
    const requestedPod = auth.requestedPodUrl?.trim();
    const bodyPod = typeof value.podUrl === 'string' && value.podUrl.trim() ? value.podUrl.trim() : undefined;
    if (requestedPod && bodyPod && requestedPod.replace(/\/+$/, '') !== bodyPod.replace(/\/+$/, '')) {
      sendJson(res, 403, { error: 'Invite podUrl must match the selected Pod header.' });
      return;
    }
    const podUrl = requestedPod ?? bodyPod;
    if (podUrl && !/^https?:\/\//i.test(podUrl)) {
      sendJson(res, 400, { error: 'Invite podUrl must be an http(s) URL.' });
      return;
    }
    const origin = options.publicBaseUrl
      ? normalizeOrigin(options.publicBaseUrl)
      : resolveRequestOrigin(req, options.solidBaseUrl);
    const deviceRole: CliDeviceRole = value.deviceRole === 'controller' ? 'controller' : 'workstation';
    const created = await inviteStore.create({
      webId: auth.webId,
      ...(podUrl ? { podUrl } : {}),
      origin,
      deviceName: typeof value.deviceName === 'string' ? value.deviceName : undefined,
      deviceRole,
      expiresInSeconds: typeof value.expiresInSeconds === 'number' ? value.expiresInSeconds : undefined,
    });
    const joinCommand = `xpod mesh join --url ${origin} --invite ${created.inviteToken}`;
    sendJson(res, 200, {
      invite: {
        ...created.invite,
        inviteToken: created.inviteToken,
        expiresIn: Math.max(1, Math.round((created.invite.expiresAt - created.invite.createdAt) / 1_000)),
      },
      joinCommand,
    });
  });

  // List active (unused, unexpired) device invites owned by the caller (never exposes tokens or hashes).
  server.get(`${CLI_DEVICE_AUTH_BASE_PATH}/invites`, async (req: AuthenticatedRequest, res) => {
    const auth = req.auth;
    if (auth?.type !== 'solid' || auth.internalInvocation || auth.viaGatewayApiKey) {
      sendJson(res, 403, { error: 'Authenticated Solid owner session is required.' });
      return;
    }
    const invites = await inviteStore.listByOwner(auth.webId);
    sendJson(res, 200, { invites });
  });

  // Revoke an active device invite owned by the caller.
  server.delete(`${CLI_DEVICE_AUTH_BASE_PATH}/invite/:id`, async (req: AuthenticatedRequest, res, params) => {
    const auth = req.auth;
    if (auth?.type !== 'solid' || auth.internalInvocation || auth.viaGatewayApiKey) {
      sendJson(res, 403, { error: 'Authenticated Solid owner session is required.' });
      return;
    }
    const removed = await inviteStore.revoke(auth.webId, params.id);
    if (!removed) {
      sendJson(res, 404, { error: 'Invite not found or already consumed.' });
      return;
    }
    res.writeHead(204, { 'Cache-Control': 'no-store' });
    res.end();
  });

  // Consume a single-use invite token and start an owner-bound device-code pairing session.
  // Owner approval is still required before any long-lived per-device credential is minted.
  server.post(`${CLI_DEVICE_AUTH_BASE_PATH}/join`, async (req, res) => {
    const body = await readBoundedJsonBody(req, { limitBytes: 4096 });
    if (!body.ok) {
      sendJson(res, body.status, { error: body.error });
      return;
    }
    const value = body.value as {
      inviteToken?: unknown;
      deviceName?: unknown;
      hostname?: unknown;
    } | null;
    if (!value || typeof value.inviteToken !== 'string' || !value.inviteToken.trim()) {
      sendJson(res, 400, { error: 'inviteToken is required.' });
      return;
    }
    const invite = await inviteStore.consume(value.inviteToken);
    if (!invite) {
      sendJson(res, 404, { error: 'Invite token is invalid, expired, or already used.' });
      return;
    }
    const session = await store.create({
      deviceName: typeof value.deviceName === 'string' && value.deviceName.trim()
        ? value.deviceName
        : invite.deviceName,
      deviceRole: invite.deviceRole,
      hostname: typeof value.hostname === 'string' ? value.hostname : undefined,
      expectedWebId: invite.webId,
      expectedPodUrl: invite.podUrl,
      inviteId: invite.id,
    });
    const origin = options.publicBaseUrl
      ? normalizeOrigin(options.publicBaseUrl)
      : resolveRequestOrigin(req, options.solidBaseUrl);
    const verificationUri = `${origin}${CLI_DEVICE_AUTH_BASE_PATH}`;
    const verificationUriComplete = `${verificationUri}?user_code=${encodeURIComponent(session.userCode)}`;
    logger.debug(`Consumed device invite ${invite.id} -> session ${session.userCode} (role=${session.deviceRole})`);
    sendJson(res, 200, {
      deviceCode: session.deviceCode,
      userCode: session.userCode,
      verificationUri,
      verificationUriComplete,
      expiresIn: Math.max(1, Math.round((session.expiresAt - session.createdAt) / 1_000)),
      interval: session.intervalSeconds,
      expectedWebId: invite.webId,
      ...(invite.podUrl ? { expectedPodUrl: invite.podUrl } : {}),
      inviteBound: true,
    });
  }, { public: true });

  // Approve pending device request (must prove ownership of webId via Solid auth or CSS account session).
  server.post(`${CLI_DEVICE_AUTH_BASE_PATH}/approve`, async (req: AuthenticatedRequest, res) => {
    const body = await readBoundedJsonBody(req, { limitBytes: 4096 });
    if (!body.ok) {
      sendJson(res, body.status, { error: body.error });
      return;
    }
    const value = body.value as {
      userCode?: unknown;
      webId?: unknown;
      podUrl?: unknown;
      clientId?: unknown;
      clientSecret?: unknown;
    } | null;
    if (
      !value
      || typeof value.userCode !== 'string'
      || typeof value.webId !== 'string'
      || typeof value.clientId !== 'string'
      || typeof value.clientSecret !== 'string'
      || !value.webId.trim()
      || !value.clientId.trim()
      || !value.clientSecret.trim()
    ) {
      sendJson(res, 400, { error: 'userCode, webId, clientId, and clientSecret are required.' });
      return;
    }
    const webId = value.webId.trim();
    const requestedPodUrl = typeof value.podUrl === 'string' && value.podUrl.trim() ? value.podUrl.trim() : undefined;
    const solidAuthMatches = req.auth?.type === 'solid' && !req.auth.internalInvocation && req.auth.webId === webId;
    const cookieHeader = firstHeaderValue(req.headers.cookie);
    const authorizationHeader = firstHeaderValue(req.headers.authorization);
    const accountMatches = solidAuthMatches || await verifyAccountOwnsWebId({
      webId,
      cookieHeader,
      authorizationHeader,
    });
    if (!accountMatches) {
      sendJson(res, 403, { error: 'Active Xpod account session owning the selected WebID is required.' });
      return;
    }
    const pendingSession = await store.findByUserCode(value.userCode);
    if (!pendingSession || pendingSession.status !== 'pending') {
      sendJson(res, 404, { error: 'Device code is no longer pending or has expired.' });
      return;
    }
    if (pendingSession.expectedWebId && pendingSession.expectedWebId !== webId) {
      sendJson(res, 403, { error: 'This invite-bound device code can only be approved by the inviting WebID.' });
      return;
    }
    if (
      pendingSession.expectedPodUrl
      && requestedPodUrl
      && pendingSession.expectedPodUrl.replace(/\/+$/, '') !== requestedPodUrl.replace(/\/+$/, '')
    ) {
      sendJson(res, 403, { error: 'This invite-bound device code must be approved for the invited Pod.' });
      return;
    }
    const origin = options.publicBaseUrl
      ? normalizeOrigin(options.publicBaseUrl)
      : resolveRequestOrigin(req, options.solidBaseUrl);
    const approved = await store.approveByUserCode(value.userCode, {
      baseUrl: `${origin}/`,
      webId,
      podUrl: requestedPodUrl ?? pendingSession.expectedPodUrl,
      clientId: value.clientId.trim(),
      clientSecret: value.clientSecret.trim(),
    });
    if (!approved) {
      sendJson(res, 404, { error: 'Device code is no longer pending or has expired.' });
      return;
    }
    sendJson(res, 200, { ok: true });
  }, { public: true });

  // Deny pending device request.
  server.post(`${CLI_DEVICE_AUTH_BASE_PATH}/deny`, async (req, res) => {
    const body = await readBoundedJsonBody(req, { limitBytes: 1024 });
    if (!body.ok) {
      sendJson(res, body.status, { error: body.error });
      return;
    }
    const value = body.value as { userCode?: unknown } | null;
    if (!value || typeof value.userCode !== 'string' || !value.userCode.trim()) {
      sendJson(res, 400, { error: 'userCode is required.' });
      return;
    }
    const denied = await store.denyByUserCode(value.userCode);
    if (!denied) {
      sendJson(res, 404, { error: 'Device code is no longer pending or has expired.' });
      return;
    }
    sendJson(res, 200, { ok: true });
  }, { public: true });

  // Headless CLI polls by high-entropy deviceCode (strict one-time consumption on approval).
  server.post(`${CLI_DEVICE_AUTH_BASE_PATH}/token`, async (req, res) => {
    const body = await readBoundedJsonBody(req, { limitBytes: 1024 });
    if (!body.ok) {
      sendJson(res, body.status, { error: body.error });
      return;
    }
    const value = body.value as { deviceCode?: unknown } | null;
    if (!value || typeof value.deviceCode !== 'string' || !value.deviceCode.trim()) {
      sendJson(res, 400, { error: 'deviceCode is required.' });
      return;
    }
    const outcome = await store.pollToken(value.deviceCode.trim());
    if (outcome.status === 'approved') {
      sendJson(res, 200, {
        status: 'approved',
        baseUrl: outcome.payload.baseUrl,
        webId: outcome.payload.webId,
        podUrl: outcome.payload.podUrl,
        clientId: outcome.payload.clientId,
        clientSecret: outcome.payload.clientSecret,
      });
      return;
    }
    sendJson(res, 200, outcome);
  }, { public: true });

  return store;
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const encoded = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(encoded),
  });
  res.end(encoded);
}
