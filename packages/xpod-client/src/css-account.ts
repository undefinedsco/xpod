/**
 * CSS Account API helpers for CLI commands.
 *
 * Wraps the CSS .account/* endpoints used by login, credential management, etc.
 */

export interface AccountControls {
  pod?: string;
  clientCredentials?: string;
  webId?: string[];
}

export interface AccountData {
  controls: AccountControls;
  pods: Record<string, string>;
  webIds: Record<string, string>;
  clientCredentials: Record<string, string>;
}

export interface ClientCredential {
  id: string;
  secret?: string;
  label?: string;
  webId?: string;
}

type FetchLike = typeof fetch;

/**
 * Why an account API call failed. Callers (CLI, UI) own the user-facing wording.
 *
 * - `network`: the server could not be reached (DNS, refused, timeout, TLS).
 * - `unauthorized`: 401, or the account API answered without an account session.
 * - `forbidden`: 403 (CSS uses it for wrong email/password and unverified logins).
 * - `conflict`: 409, or a 400 whose message says the resource already exists.
 * - `bad_request`: any other 4xx.
 * - `server_error`: 5xx.
 * - `invalid_response`: a 2xx answer that is not the expected JSON shape.
 */
export type AccountApiFailureReason =
  | 'network'
  | 'unauthorized'
  | 'forbidden'
  | 'conflict'
  | 'bad_request'
  | 'server_error'
  | 'invalid_response';

export interface AccountApiFailure {
  ok: false;
  reason: AccountApiFailureReason;
  /** HTTP status when the server answered. */
  status?: number;
  /** Error description from the CSS JSON error body (or the network error), sanitized. */
  message?: string;
  /** CSS `errorCode` (e.g. `H400`) when present. */
  errorCode?: string;
}

export type AccountApiResult<T> = { ok: true; value: T } | AccountApiFailure;

const MAX_ERROR_MESSAGE_LENGTH = 300;

function sanitizeServerMessage(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  // eslint-disable-next-line no-control-regex
  const cleaned = raw.replace(/[\u0000-\u001f\u007f]+/gu, ' ').replace(/\s+/gu, ' ').trim();
  if (!cleaned) return undefined;
  return cleaned.length > MAX_ERROR_MESSAGE_LENGTH ? `${cleaned.slice(0, MAX_ERROR_MESSAGE_LENGTH - 1)}…` : cleaned;
}

function describeNetworkError(error: unknown): string {
  if (!(error instanceof Error)) return 'network request failed';
  const cause = (error as Error & { cause?: unknown }).cause;
  const causeCode = cause && typeof cause === 'object' && 'code' in cause && typeof (cause as { code?: unknown }).code === 'string'
    ? (cause as { code: string }).code
    : undefined;
  const base = error.name === 'TimeoutError' ? 'request timed out' : error.message || 'network request failed';
  return sanitizeServerMessage(causeCode && !base.includes(causeCode) ? `${base} (${causeCode})` : base) ?? 'network request failed';
}

function networkFailure(error: unknown): AccountApiFailure {
  return { ok: false, reason: 'network', message: describeNetworkError(error) };
}

function invalidResponse(status: number, message: string): AccountApiFailure {
  return { ok: false, reason: 'invalid_response', status, message };
}

/**
 * Turn a non-2xx account API response into a typed failure, keeping the CSS JSON
 * error description (`{ name, message, statusCode, errorCode }`) when present.
 */
async function httpFailure(res: Response): Promise<AccountApiFailure> {
  let message: string | undefined;
  let errorCode: string | undefined;
  try {
    const text = await res.text();
    try {
      const body = JSON.parse(text) as { message?: unknown; errorCode?: unknown };
      message = sanitizeServerMessage(body.message);
      errorCode = typeof body.errorCode === 'string' ? body.errorCode : undefined;
    } catch {
      // Non-JSON bodies (HTML error pages, proxies) are not echoed to the user.
    }
  } catch {
    // Body unreadable; keep status only.
  }
  const status = res.status;
  let reason: AccountApiFailureReason;
  if (status >= 500) {
    reason = 'server_error';
  } else if (status === 401) {
    reason = 'unauthorized';
  } else if (status === 403) {
    reason = 'forbidden';
  } else if (status === 409 || (status === 400 && message !== undefined && /\balready\b/iu.test(message))) {
    reason = 'conflict';
  } else {
    reason = 'bad_request';
  }
  return {
    ok: false,
    reason,
    status,
    ...(message ? { message } : {}),
    ...(errorCode ? { errorCode } : {}),
  };
}

async function readJsonBody<T>(res: Response): Promise<T | undefined> {
  try {
    return (await res.json()) as T;
  } catch {
    return undefined;
  }
}

function resolveBaseUrl(url?: string): string {
  const raw = url ?? process.env.CSS_BASE_URL ?? 'http://localhost:3000';
  return raw.endsWith('/') ? raw : `${raw}/`;
}

function accountTokenHeaders(token: string): Record<string, string> {
  return {
    Accept: 'application/json',
    Authorization: `CSS-Account-Token ${token}`,
  };
}

async function fetchWebIdLinks(
  token: string,
  webIdUrl?: string,
  fetchFn: FetchLike = fetch,
): Promise<Record<string, string>> {
  if (!webIdUrl) {
    return {};
  }

  try {
    const res = await fetchFn(webIdUrl, {
      headers: accountTokenHeaders(token),
    });
    if (!res.ok) return {};
    const data = (await res.json()) as {
      webIds?: Record<string, string>;
      webIdLinks?: Record<string, string>;
    };
    return data.webIds ?? data.webIdLinks ?? {};
  } catch {
    return {};
  }
}

/**
 * Check if the CSS server is reachable.
 */
export async function checkServer(
  baseUrl?: string,
  fetchFn: FetchLike = fetch,
): Promise<boolean> {
  const base = resolveBaseUrl(baseUrl);
  try {
    const res = await fetchFn(`${base}.well-known/openid-configuration`, {
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(5_000),
    });
    return res.ok;
  } catch {
    return false;
  }
}

/**
 * Login with email/password and return a typed result carrying the CSS account token.
 */
export async function loginAccount(
  email: string,
  password: string,
  baseUrl?: string,
  fetchFn: FetchLike = fetch,
): Promise<AccountApiResult<string>> {
  const base = resolveBaseUrl(baseUrl);
  let res: Response;
  try {
    res = await fetchFn(`${base}.account/login/password/`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({ email, password }),
    });
  } catch (error) {
    return networkFailure(error);
  }
  if (!res.ok) return httpFailure(res);
  const data = await readJsonBody<{ authorization?: unknown }>(res);
  if (typeof data?.authorization !== 'string' || !data.authorization) {
    return invalidResponse(res.status, 'Login response did not include an account token.');
  }
  return { ok: true, value: data.authorization };
}

/**
 * Login with email/password, returns a CSS account token.
 *
 * @deprecated Use {@link loginAccount}, which tells callers why sign-in failed.
 */
export async function login(
  email: string,
  password: string,
  baseUrl?: string,
  fetchFn: FetchLike = fetch,
): Promise<string | null> {
  const result = await loginAccount(email, password, baseUrl, fetchFn);
  return result.ok ? result.value : null;
}

/**
 * Fetch account controls (endpoints for pod/credential management).
 */
export async function getAccountControls(
  token: string,
  baseUrl?: string,
  fetchFn: FetchLike = fetch,
): Promise<AccountControls | null> {
  const base = resolveBaseUrl(baseUrl);
  try {
    const res = await fetchFn(`${base}.account/`, {
      headers: {
        Accept: 'application/json',
        Authorization: `CSS-Account-Token ${token}`,
      },
    });
    if (!res.ok) return null;
    const data = (await res.json()) as {
      controls?: {
        account?: {
          pod?: string;
          clientCredentials?: string;
          webId?: string;
        };
      };
    };
    return {
      pod: data.controls?.account?.pod,
      clientCredentials: data.controls?.account?.clientCredentials,
    };
  } catch {
    return null;
  }
}

interface RawAccountResponse {
  controls?: {
    account?: {
      pod?: string;
      clientCredentials?: string;
      webId?: string;
    };
  };
  pods?: Record<string, string>;
  webIds?: Record<string, string>;
  clientCredentials?: Record<string, string>;
}

async function toAccountData(token: string, data: RawAccountResponse, fetchFn: FetchLike): Promise<AccountData> {
  const webIds = data.webIds ?? await fetchWebIdLinks(token, data.controls?.account?.webId, fetchFn);
  return {
    controls: {
      pod: data.controls?.account?.pod,
      clientCredentials: data.controls?.account?.clientCredentials,
      webId: data.controls?.account?.webId ? [ data.controls.account.webId ] : undefined,
    },
    pods: data.pods ?? {},
    webIds,
    clientCredentials: data.clientCredentials ?? {},
  };
}

/**
 * Fetch full account data with a typed result.
 *
 * CSS answers `GET .account/` with 200 even for an unknown or expired token, but then
 * omits the account controls; that case is reported as `unauthorized`.
 */
export async function getAccountDataResult(
  token: string,
  baseUrl?: string,
  fetchFn: FetchLike = fetch,
): Promise<AccountApiResult<AccountData>> {
  const base = resolveBaseUrl(baseUrl);
  let res: Response;
  try {
    res = await fetchFn(`${base}.account/`, { headers: accountTokenHeaders(token) });
  } catch (error) {
    return networkFailure(error);
  }
  if (!res.ok) return httpFailure(res);
  const data = await readJsonBody<RawAccountResponse>(res);
  if (!data || typeof data !== 'object') {
    return invalidResponse(res.status, 'Account response was not JSON.');
  }
  if (!data.controls?.account) {
    return { ok: false, reason: 'unauthorized', status: res.status, message: 'The account session is not signed in or has expired.' };
  }
  return { ok: true, value: await toAccountData(token, data, fetchFn) };
}

/**
 * Fetch full account data including pods, webIds, and credentials.
 */
export async function getAccountData(
  token: string,
  baseUrl?: string,
  fetchFn: FetchLike = fetch,
): Promise<AccountData | null> {
  const base = resolveBaseUrl(baseUrl);
  try {
    const res = await fetchFn(`${base}.account/`, { headers: accountTokenHeaders(token) });
    if (!res.ok) return null;
    return await toAccountData(token, (await res.json()) as RawAccountResponse, fetchFn);
  } catch {
    return null;
  }
}

/**
 * Create a new pod for the account with a typed result.
 * A name that is already taken is reported as `conflict` with the server's description.
 */
export async function createAccountPod(
  token: string,
  podEndpoint: string,
  podName: string,
  fetchFn: FetchLike = fetch,
): Promise<AccountApiResult<{ podUrl: string; webId: string }>> {
  let res: Response;
  try {
    res = await fetchFn(podEndpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...accountTokenHeaders(token),
      },
      body: JSON.stringify({ name: podName }),
    });
  } catch (error) {
    return networkFailure(error);
  }
  if (!res.ok) return httpFailure(res);
  const data = await readJsonBody<{ pod?: unknown; webId?: unknown }>(res);
  if (typeof data?.pod !== 'string' || typeof data.webId !== 'string') {
    return invalidResponse(res.status, 'Pod creation response did not include the Pod URL and WebID.');
  }
  return { ok: true, value: { podUrl: data.pod, webId: data.webId } };
}

/**
 * Create a new pod for the account.
 *
 * @deprecated Use {@link createAccountPod}, which keeps the server's failure reason.
 */
export async function createPod(
  token: string,
  podEndpoint: string,
  podName: string,
  fetchFn: FetchLike = fetch,
): Promise<{ podUrl: string; webId: string } | null> {
  const result = await createAccountPod(token, podEndpoint, podName, fetchFn);
  return result.ok ? result.value : null;
}

/**
 * Create a new client credential bound to a WebID, with a typed result.
 * CSS rejects a WebID that is not linked to the account with a 400 `bad_request`.
 */
export async function createAccountClientCredentials(
  token: string,
  credentialsUrl: string,
  webId: string,
  name?: string,
  fetchFn: FetchLike = fetch,
): Promise<AccountApiResult<ClientCredential>> {
  let res: Response;
  try {
    res = await fetchFn(credentialsUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...accountTokenHeaders(token),
      },
      body: JSON.stringify({
        name: name ?? `xpod-cli-${Date.now()}`,
        webId,
      }),
    });
  } catch (error) {
    return networkFailure(error);
  }
  if (!res.ok) return httpFailure(res);
  const data = await readJsonBody<ClientCredential>(res);
  if (!data || typeof data.id !== 'string') {
    return invalidResponse(res.status, 'Client credentials response did not include a client id.');
  }
  return { ok: true, value: data };
}

/**
 * Create a new client credential bound to a WebID.
 *
 * @deprecated Use {@link createAccountClientCredentials}, which keeps the server's failure reason.
 */
export async function createClientCredentials(
  token: string,
  credentialsUrl: string,
  webId: string,
  name?: string,
  fetchFn: FetchLike = fetch,
): Promise<ClientCredential | null> {
  const result = await createAccountClientCredentials(token, credentialsUrl, webId, name, fetchFn);
  return result.ok ? result.value : null;
}

/**
 * List all client credentials for the account.
 */
export async function listClientCredentials(
  token: string,
  baseUrl?: string,
  fetchFn: FetchLike = fetch,
): Promise<ClientCredential[]> {
  const base = resolveBaseUrl(baseUrl);
  try {
    const res = await fetchFn(`${base}.account/`, {
      headers: {
        Accept: 'application/json',
        Authorization: `CSS-Account-Token ${token}`,
      },
    });
    if (!res.ok) return [];
    const data = (await res.json()) as {
      controls?: {
        account?: {
          clientCredentials?: string;
        };
      };
      clientCredentials?: Record<string, string>;
    };

    // CSS returns clientCredentials as { [credentialUrl]: webId }
    const creds = data.clientCredentials;
    if (!creds || typeof creds !== 'object') return [];

    return Object.entries(creds).map(([url, webId]) => {
      // Extract credential ID from URL (last path segment)
      const id = url.split('/').filter(Boolean).pop() ?? url;
      return { id, webId: typeof webId === 'string' ? webId : undefined };
    });
  } catch {
    return [];
  }
}

/**
 * Revoke (delete) a client credential by its ID.
 */
export async function revokeClientCredential(
  token: string,
  credentialId: string,
  baseUrl?: string,
  fetchFn: FetchLike = fetch,
): Promise<boolean> {
  const base = resolveBaseUrl(baseUrl);
  try {
    const url = `${base}.account/client-credentials/${credentialId}/`;
    const res = await fetchFn(url, {
      method: 'DELETE',
      headers: {
        Authorization: `CSS-Account-Token ${token}`,
      },
    });
    return res.ok;
  } catch {
    return false;
  }
}
