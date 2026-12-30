import { accountTokenHeaders, getAccountSessionToken } from './account-session';
import { scopeAccountUrl } from './account-interaction-url';
import { xpodRegistrationCopy } from '../auth/xpod-account-copy';
import { hasInvalidWebIdWhitespace } from '../auth/webid-validation';
import { resolveHostedAccountControlUrl } from './account-control-url';
import { buildPodCreatePayload, resolveProvisionCodeForPodCreate } from './pod';
import { lookupProvisionScopedWebIds, prepareProvisionedPod, resolveProvisionApiBaseUrl, resolveProvisionScope, storageUrlBelongsToRoot } from './provision-scope';
import { getRegistrationUsernameError, normalizeRegistrationUsername } from './registration';
import type { StorageBinding } from '@undefineds.co/solid-sdk';

export const FIRST_POD_BINDING_MISSING = '已有 Pod 的身份绑定尚未确认。请重试读取绑定或返回账号，不需要重新创建 Pod。';
export const FIRST_POD_INVENTORY_UNAVAILABLE = '暂时无法确认已有 Pod，请重试读取或返回账号。';

export class FirstPodReadinessError extends Error {
  readonly code: 'binding-missing' | 'inventory-unavailable' | 'account-changed';

  constructor(code: FirstPodReadinessError['code']) {
    super(code === 'binding-missing' ? FIRST_POD_BINDING_MISSING
      : code === 'inventory-unavailable' ? FIRST_POD_INVENTORY_UNAVAILABLE
        : '账号已切换，请返回当前账号重新操作。');
    this.name = 'FirstPodReadinessError';
    this.code = code;
  }
}

function firstPodAccountGuard(options: ConsentFirstPodOptions) {
  const token = getAccountSessionToken();
  const headers = accountTokenHeaders(token, { ...options.headers });
  const supplied = new Headers(headers).get('Authorization');
  const assertCurrentAccount = () => {
    try { options.assertCurrentAccount?.(); } catch { throw new FirstPodReadinessError('account-changed'); }
    if (getAccountSessionToken() !== token || (supplied?.startsWith('CSS-Account-Token ') && supplied !== (token ? `CSS-Account-Token ${token}` : undefined))) {
      throw new FirstPodReadinessError('account-changed');
    }
  };
  const originalFetch = options.fetchImpl ?? fetch;
  const guardedFetch: typeof fetch = async (input, init) => {
    assertCurrentAccount();
    const response = await originalFetch(input, init);
    try { assertCurrentAccount(); } catch (error) {
      void response.body?.cancel().catch(() => undefined);
      throw error;
    }
    const readBody = async <T>(read: () => Promise<T>): Promise<T> => {
      assertCurrentAccount();
      const value = await read();
      assertCurrentAccount();
      return value;
    };
    const json = response.json.bind(response);
    const text = response.text.bind(response);
    response.json = () => readBody(json);
    response.text = () => readBody(text);
    return response;
  };
  return { headers, assertCurrentAccount, fetch: guardedFetch };
}

async function assertFirstPodCreationIsNew(
  fetchImpl: typeof fetch,
  createPodUrl: string,
  provisionCode: string | undefined,
  guard: ReturnType<typeof firstPodAccountGuard>,
): Promise<void> {
  guard.assertCurrentAccount();
  let payload: unknown;
  try {
    const response = await fetchImpl(scopeAccountUrl(createPodUrl), {
      headers: { ...guard.headers, Accept: 'application/json' }, credentials: 'include',
    });
    if (!response.ok) throw new FirstPodReadinessError('inventory-unavailable');
    payload = await response.json();
  } catch {
    guard.assertCurrentAccount();
    throw new FirstPodReadinessError('inventory-unavailable');
  }
  guard.assertCurrentAccount();
  if (!isRecord(payload) || !isRecord(payload.pods)) throw new FirstPodReadinessError('inventory-unavailable');
  const pods = Object.entries(payload.pods);
  if (pods.some(([url, resource]) => !normalizeStorageUrl(url) || typeof resource !== 'string' || !resource)) {
    throw new FirstPodReadinessError('inventory-unavailable');
  }
  const scope = resolveProvisionScope(provisionCode);
  // Account inventory proves existence, never WebID ownership. A live scope
  // keeps its exact target; without a provision code, a valid server-provided
  // storage root names the current target. If neither exists, only an
  // explicitly empty inventory permits bootstrap.
  const targetRoot = scope?.storageRoot ?? (!provisionCode && typeof payload.storageRoot === 'string'
    ? normalizeStorageUrl(payload.storageRoot)
    : undefined);
  const hasExistingTarget = targetRoot
    ? pods.some(([url]) => storageUrlBelongsToRoot(url, targetRoot))
    : pods.length > 0;
  if (hasExistingTarget) {
    throw new FirstPodReadinessError('binding-missing');
  }
}

/**
 * §5.2 第 6 步要求分开表达"创建请求已提交""Pod 已创建""绑定已确认""Pod 已就绪"。
 * 本 helper 给出提交、创建与绑定确认三段；"已就绪"还需要一次鉴权读写命中该 Pod 的证据，
 * 不由本 helper 宣称（见 docs/superpowers/audits/2026-09-27-w3-account-pod-self-review.md）。
 */
export type FirstPodCreationStage = 'submitting' | 'submitted' | 'binding-confirmed';

export type CurrentTargetStorageStatus = 'exists' | 'none' | 'unreadable';

export interface CurrentTargetStorageResult {
  status: CurrentTargetStorageStatus;
  /** The bindings that authoritatively prove storage already exists for this target. */
  bindings: StorageBinding[];
}

export interface ResolveCurrentTargetStorageOptions {
  /** Authoritative Account WebID/storage pairs the caller already read. */
  accountBindings: StorageBinding[];
  /** Account WebID control advertised by the current session, when there is one. */
  accountWebIdUrl?: string;
  fetchImpl?: typeof fetch;
  idpIndex: string;
  /** Active Local/edge provision code, when the operation is still live. */
  provisionCode?: string;
  /** Canonical storage root of the current target (also known for an expired code). */
  provisionStorageRoot?: string;
}

/**
 * Decide whether the *current* deployment already owns storage for this Account.
 *
 * Returning to the original authorization is only correct when storage for the
 * exact current target root exists: either a durable Account binding on that
 * root, or — when the Account control recorded no durable pair — an active
 * Local/edge scope whose own SP reports one of the Account's WebIDs. A binding
 * on a *different* root (e.g. a Cloud Pod seen from a Local node) never proves
 * this deployment is ready, so it must not skip the explicit create form.
 *
 * Failed reads fail closed: an unreadable Account or SP answer is reported as
 * `unreadable`, never as "no storage", so a broken read can never unblock a
 * duplicate create. The Account WebID control being absent is not a failure —
 * it means this deployment advertises no extra candidates.
 */
export async function resolveCurrentTargetStorage(
  options: ResolveCurrentTargetStorageOptions,
): Promise<CurrentTargetStorageResult> {
  const root = options.provisionStorageRoot;
  const durable = root
    ? options.accountBindings.filter((binding) => storageUrlBelongsToRoot(binding.storageUrl, root))
    : options.accountBindings;
  if (durable.length > 0) {
    return { status: 'exists', bindings: durable };
  }
  // No scoped target to look up: without a Local/edge scope there is no second
  // deployment whose own SP could hold the storage.
  if (!root) {
    return { status: 'none', bindings: [] };
  }

  const candidates = new Set(options.accountBindings.map((binding) => binding.webId));
  if (options.accountWebIdUrl) {
    try {
      const accountWebIds = await fetchAccountWebIds(options.accountWebIdUrl, options.idpIndex, options.fetchImpl);
      for (const webId of accountWebIds) candidates.add(webId);
    } catch {
      return { status: 'unreadable', bindings: [] };
    }
  }
  // The code is expired or unreachable: the SP cannot be asked, so no lookup.
  if (!options.provisionCode) {
    return { status: 'none', bindings: [] };
  }
  let scoped;
  try {
    scoped = await lookupProvisionScopedWebIds(options.fetchImpl ?? fetch, Array.from(candidates), options.provisionCode);
  } catch {
    return { status: 'unreadable', bindings: [] };
  }
  if (!scoped) {
    return { status: 'unreadable', bindings: [] };
  }
  if (scoped.length === 0) {
    return { status: 'none', bindings: [] };
  }
  return {
    status: 'exists',
    bindings: scoped.map((entry) => ({ webId: entry.webId, storageUrl: entry.storageUrl })),
  };
}

/** Read the Account control's native WebIDs as Local lookup candidates. */
async function fetchAccountWebIds(
  accountWebIdUrl: string,
  idpIndex: string,
  fetchImpl: typeof fetch = fetch,
): Promise<string[]> {
  const webIdUrl = await resolveHostedAccountControlUrl(accountWebIdUrl, fetchImpl, idpIndex);
  if (!webIdUrl) {
    throw new Error('Account WebID control is unavailable');
  }
  const response = await fetchImpl(scopeAccountUrl(webIdUrl), {
    headers: accountTokenHeaders(getAccountSessionToken(), { Accept: 'application/json' }),
    credentials: 'include',
  });
  if (!response.ok) {
    throw new Error('Account WebID control read failed');
  }
  const body = await response.json().catch(() => undefined) as { webIdLinks?: unknown } | undefined;
  if (!isRecord(body) || !isRecord(body.webIdLinks)) {
    throw new Error('Account WebID control response is malformed');
  }
  return Object.keys(body.webIdLinks).filter((webId) => {
    try {
      const url = new URL(webId);
      return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password;
    } catch {
      return false;
    }
  });
}

/** Read the Account Pod inventory's authoritative storage root. */
export async function fetchAccountStorageRoot(
  podControlUrl: string,
  idpIndex: string,
  fetchImpl: typeof fetch = fetch,
): Promise<string> {
  const controlUrl = await resolveHostedAccountControlUrl(podControlUrl, fetchImpl, idpIndex);
  if (!controlUrl) {
    throw new Error('Account storage root control is unavailable');
  }
  const response = await fetchImpl(scopeAccountUrl(controlUrl), {
    headers: accountTokenHeaders(getAccountSessionToken(), { Accept: 'application/json' }),
    credentials: 'include',
  });
  if (!response.ok) {
    throw new Error('Account storage root read failed');
  }
  const body = await response.json().catch(() => undefined) as { storageRoot?: unknown } | undefined;
  if (!isRecord(body) || typeof body.storageRoot !== 'string') {
    throw new Error('Account storage root response is malformed');
  }
  const storageRoot = normalizeStorageUrl(body.storageRoot);
  if (!storageRoot) {
    throw new Error('Account storage root is invalid');
  }
  return storageRoot;
}

export interface ConsentFirstPodOptions {
  assertCurrentAccount?: () => void;
  /** 阶段回调：把创建过程如实显示成阶段，而不是一个模糊的"进行中"。 */
  onStage?: (stage: FirstPodCreationStage) => void;
  createPodUrl: string;
  fetchImpl?: typeof fetch;
  headers?: Record<string, string>;
  maxAttempts?: number;
  pickWebIdUrl?: string;
  pollIntervalMs?: number;
  provisionCode?: string;
  trustedAccountIndex?: string;
  username: string;
}

export type FirstPodNameAvailabilityStatus = 'available' | 'taken' | 'invalid' | 'unknown';

export interface FirstPodNameAvailabilityOptions {
  fetchImpl?: typeof fetch;
  provisionCode?: string;
  username: string;
}

export interface FirstPodNameAvailability {
  message?: string;
  status: FirstPodNameAvailabilityStatus;
}

interface PodCreateResponse {
  webId?: unknown;
  webIds?: unknown;
  podUrl?: unknown;
}

export function deriveFirstPodNameCandidate(webIds: Array<string | null | undefined>): string {
  for (const webId of webIds) {
    if (!webId) {
      continue;
    }
    const candidate = derivePodSegment(webId);
    if (!candidate) {
      continue;
    }
    const normalized = normalizeRegistrationUsername(candidate)
      .replace(/[^a-z0-9-]/gu, '-')
      .replace(/-+/gu, '-')
      .replace(/^-+|-+$/gu, '');
    if (normalized && !getRegistrationUsernameError(normalized)) {
      return normalized;
    }
  }

  return '';
}

export async function checkFirstPodNameAvailability(
  options: FirstPodNameAvailabilityOptions,
): Promise<FirstPodNameAvailability> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const username = normalizeRegistrationUsername(options.username);
  const usernameError = getRegistrationUsernameError(username);
  if (usernameError) {
    return { status: 'invalid', message: usernameError };
  }

  const provisionCode = await resolveProvisionCodeForPodCreate(options.provisionCode);
  const scope = resolveProvisionScope(provisionCode);
  if (!scope) {
    return { status: 'unknown' };
  }

  const url = new URL(`/provision/pods/${encodeURIComponent(username)}`, resolveProvisionApiBaseUrl(scope)).toString();
  const response = await fetchImpl(url, {
    headers: {
      Accept: 'application/json',
      Authorization: `Bearer ${scope.serviceToken}`,
    },
    credentials: 'include',
  } as RequestInit).catch(() => undefined);

  if (!response) {
    return {
      status: 'unknown',
      message: 'Could not check this Pod name right now.',
    };
  }
  if (response.status === 404) {
    return { status: 'available', message: 'This Pod name is available.' };
  }
  if (response.ok) {
    return {
      status: 'taken',
      message: `Pod name "${username}" is already used on this storage.`,
    };
  }
  if (response.status === 409) {
    return {
      status: 'taken',
      message: await readResponseMessage(response) ?? `Pod name "${username}" is already used on this storage.`,
    };
  }

  return {
    status: 'unknown',
    message: await readResponseMessage(response) ?? 'Could not check this Pod name right now.',
  };
}

export async function createFirstPodAndWaitForWebIds(options: ConsentFirstPodOptions): Promise<string[]> {
  const guard = firstPodAccountGuard(options);
  const fetchImpl = guard.fetch;
  const username = normalizeRegistrationUsername(options.username);
  const usernameError = getRegistrationUsernameError(username);
  if (usernameError) {
    throw new Error(usernameError);
  }
  const provisionCode = await resolveProvisionCodeForPodCreate(options.provisionCode);
  const createPodUrl = await resolveHostedAccountControlUrl(
    options.createPodUrl,
    fetchImpl,
    options.trustedAccountIndex,
  );
  if (!createPodUrl) throw new Error('Pod creation control is not hosted by this Xpod');
  await assertFirstPodCreationIsNew(fetchImpl, createPodUrl, provisionCode, guard);
  const preparedProvision = await prepareFirstPodProvision(
    fetchImpl,
    username,
    provisionCode,
    createPodUrl,
    options.trustedAccountIndex,
    guard.headers,
  );

  guard.assertCurrentAccount();
  const response = await fetchImpl(scopeAccountUrl(createPodUrl), {
    method: 'POST',
    headers: {
      ...guard.headers,
      Accept: 'application/json',
      'Content-Type': 'application/json',
    },
    credentials: 'include',
    body: JSON.stringify({
      ...buildPodCreatePayload(
        username,
        preparedProvision?.provisionCode ?? provisionCode,
        preparedProvision?.provisionReceipt,
      ),
      ...(preparedProvision?.preparedWebId ? {
        settings: {
          provisionCode: preparedProvision.provisionCode,
          provisionReceipt: preparedProvision.provisionReceipt,
          webId: preparedProvision.preparedWebId,
        },
      } : {}),
    }),
  } as RequestInit);

  guard.assertCurrentAccount();
  if (!response.ok) {
    const message = await readResponseMessage(response);
    if (response.status === 409 || isPodNameConflict(message)) {
      throw new Error(xpodRegistrationCopy.podNameTaken);
    }
    throw new Error(message || 'Failed to create Pod');
  }

  const createBody = await response.json().catch(preserveAccountFailure) as PodCreateResponse | undefined;
  guard.assertCurrentAccount();
  const createdWebIds = extractCreatedWebIds(createBody);

  if (!options.pickWebIdUrl) {
    return createdWebIds;
  }

  const pickedWebIds = await waitForConsentWebIds({
    fetchImpl,
    headers: guard.headers,
    maxAttempts: options.maxAttempts,
    pickWebIdUrl: options.pickWebIdUrl,
    pollIntervalMs: options.pollIntervalMs,
  });
  guard.assertCurrentAccount();
  return pickedWebIds.length > 0 ? pickedWebIds : createdWebIds;
}

/**
 * Create a Pod and wait for CSS to publish its exact WebID/storage pair.
 * Legacy WebID-only polling remains available through
 * createFirstPodAndWaitForWebIds, but canonical consent must use this helper.
 */
export async function createFirstPodAndWaitForBinding(options: ConsentFirstPodOptions): Promise<StorageBinding[]> {
  const guard = firstPodAccountGuard(options);
  const fetchImpl = guard.fetch;
  const username = normalizeRegistrationUsername(options.username);
  const usernameError = getRegistrationUsernameError(username);
  if (usernameError) {
    throw new Error(usernameError);
  }
  const provisionCode = await resolveProvisionCodeForPodCreate(options.provisionCode);
  const createPodUrl = await resolveHostedAccountControlUrl(
    options.createPodUrl,
    fetchImpl,
    options.trustedAccountIndex,
  );
  if (!createPodUrl) throw new Error('Pod creation control is not hosted by this Xpod');
  await assertFirstPodCreationIsNew(fetchImpl, createPodUrl, provisionCode, guard);
  const preparedProvision = await prepareFirstPodProvision(
    fetchImpl,
    username,
    provisionCode,
    createPodUrl,
    options.trustedAccountIndex,
    guard.headers,
  );

  guard.assertCurrentAccount();
  options.onStage?.('submitting');
  const response = await fetchImpl(scopeAccountUrl(createPodUrl), {
    method: 'POST',
    headers: {
      ...guard.headers,
      Accept: 'application/json',
      'Content-Type': 'application/json',
    },
    credentials: 'include',
    body: JSON.stringify({
      ...buildPodCreatePayload(
        username,
        preparedProvision?.provisionCode ?? provisionCode,
        preparedProvision?.provisionReceipt,
      ),
      ...(preparedProvision?.preparedWebId ? {
        settings: {
          provisionCode: preparedProvision.provisionCode,
          provisionReceipt: preparedProvision.provisionReceipt,
          webId: preparedProvision.preparedWebId,
        },
      } : {}),
    }),
  } as RequestInit);

  guard.assertCurrentAccount();
  if (!response.ok) {
    const message = await readResponseMessage(response);
    if (response.status === 409 || isPodNameConflict(message)) {
      throw new Error(xpodRegistrationCopy.podNameTaken);
    }
    throw new Error(message || 'Failed to create Pod');
  }

  const createBody = await response.json().catch(preserveAccountFailure) as PodCreateResponse | undefined;
  guard.assertCurrentAccount();
  options.onStage?.('submitted');
  const createdBindings = extractCreatedBindings(createBody);
  if (!options.pickWebIdUrl) {
    return createdBindings;
  }

  const pickedBindings = await waitForConsentBindings({
    fetchImpl,
    headers: guard.headers,
    maxAttempts: options.maxAttempts,
    pickWebIdUrl: options.pickWebIdUrl,
    pollIntervalMs: options.pollIntervalMs,
  });
  guard.assertCurrentAccount();
  if (pickedBindings.length > 0) {
    options.onStage?.('binding-confirmed');
    return pickedBindings;
  }
  return createdBindings;
}

export interface WaitForConsentWebIdsOptions {
  fetchImpl?: typeof fetch;
  headers?: Record<string, string>;
  maxAttempts?: number;
  pickWebIdUrl: string;
  pollIntervalMs?: number;
}

export async function waitForConsentWebIds(options: WaitForConsentWebIdsOptions): Promise<string[]> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const maxAttempts = Math.max(1, options.maxAttempts ?? 30);
  const pollIntervalMs = Math.max(0, options.pollIntervalMs ?? 500);

  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    const webIds = await fetchConsentWebIds(fetchImpl, options.pickWebIdUrl, options.headers);
    if (webIds.length > 0) {
      return webIds;
    }
    if (attempt < maxAttempts - 1 && pollIntervalMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, pollIntervalMs));
    }
  }

  return [];
}

export interface WaitForConsentBindingsOptions {
  fetchImpl?: typeof fetch;
  headers?: Record<string, string>;
  maxAttempts?: number;
  pickWebIdUrl: string;
  pollIntervalMs?: number;
}

export async function waitForConsentBindings(options: WaitForConsentBindingsOptions): Promise<StorageBinding[]> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const maxAttempts = Math.max(1, options.maxAttempts ?? 30);
  const pollIntervalMs = Math.max(0, options.pollIntervalMs ?? 500);

  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    const bindings = await fetchConsentBindings(fetchImpl, options.pickWebIdUrl, options.headers);
    if (bindings.length > 0) {
      return bindings;
    }
    if (attempt < maxAttempts - 1 && pollIntervalMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, pollIntervalMs));
    }
  }

  return [];
}

function preserveAccountFailure(error: unknown): undefined {
  if (error instanceof FirstPodReadinessError) throw error;
  return undefined;
}

async function fetchConsentWebIds(
  fetchImpl: typeof fetch,
  pickWebIdUrl: string,
  headers: Record<string, string> | undefined,
): Promise<string[]> {
  const response = await fetchImpl(scopeAccountUrl(pickWebIdUrl), {
    headers,
    credentials: 'include',
  } as RequestInit).catch(preserveAccountFailure);
  if (!response?.ok) {
    return [];
  }

  const data = await response.json().catch(preserveAccountFailure) as { webIds?: unknown } | undefined;
  if (!Array.isArray(data?.webIds)) {
    return [];
  }

  return data.webIds.filter((webId): webId is string => typeof webId === 'string' && webId.length > 0);
}

async function fetchConsentBindings(
  fetchImpl: typeof fetch,
  pickWebIdUrl: string,
  headers: Record<string, string> | undefined,
): Promise<StorageBinding[]> {
  const response = await fetchImpl(scopeAccountUrl(pickWebIdUrl), {
    headers,
    credentials: 'include',
  } as RequestInit).catch(preserveAccountFailure);
  if (!response?.ok) {
    return [];
  }

  const data = await response.json().catch(preserveAccountFailure) as { entries?: unknown } | undefined;
  if (!Array.isArray(data?.entries)) {
    return [];
  }

  const seen = new Set<string>();
  const bindings: StorageBinding[] = [];
  for (const entry of data.entries) {
    if (!isRecord(entry) || typeof entry.webId !== 'string' || typeof entry.storageUrl !== 'string') {
      continue;
    }
    const binding = normalizeBinding(entry.webId, entry.storageUrl);
    if (!binding) {
      continue;
    }
    const key = `${binding.webId}\n${binding.storageUrl}`;
    if (!seen.has(key)) {
      seen.add(key);
      bindings.push(binding);
    }
  }
  return bindings;
}

async function readResponseMessage(response: Response): Promise<string | undefined> {
  const text = await response.text?.().catch(preserveAccountFailure);
  if (!text) {
    return undefined;
  }

  try {
    const body = JSON.parse(text) as { message?: unknown; error?: unknown };
    return typeof body.message === 'string'
      ? body.message
      : typeof body.error === 'string'
        ? body.error
        : text;
  } catch {
    return text;
  }
}

function isPodNameConflict(message: string | undefined): boolean {
  if (!message) {
    return false;
  }

  return /already (?:is )?(?:a )?resource/iu.test(message) ||
    /already taken/iu.test(message) ||
    /already exists/iu.test(message);
}

async function prepareFirstPodProvision(
  fetchImpl: typeof fetch,
  username: string,
  provisionCode: string | undefined,
  createPodUrl: string,
  trustedAccountIndex: string | undefined,
  headers: Record<string, string>,
) {
  try {
    if (!resolveProvisionScope(provisionCode)) return await prepareProvisionedPod(fetchImpl, username, provisionCode);
    const index = trustedAccountIndex ?? new URL('/.account/', createPodUrl).href;
    const response = await fetchImpl(scopeAccountUrl(index), { headers, credentials: 'include' });
    if (!response.ok) throw new Error('Cloud Account controls unavailable. Retry loading your account.');
    const body = await response.json() as { controls?: { account?: { profile?: string } } };
    const profileControl = body.controls?.account?.profile;
    let profileUrl: string | undefined;
    if (profileControl) {
      const candidate = new URL(profileControl, index);
      if (candidate.origin === new URL(index).origin && candidate.pathname.startsWith('/.account/') && !candidate.username && !candidate.password) {
        profileUrl = await resolveHostedAccountControlUrl(candidate.href, fetchImpl, index);
      }
    }
    return await prepareProvisionedPod(fetchImpl, username, provisionCode, profileUrl ? { profileUrl, headers } : undefined);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (isPodNameConflict(message)) {
      throw new Error(xpodRegistrationCopy.podNameTaken);
    }
    throw error;
  }
}

function extractCreatedWebIds(body: PodCreateResponse | undefined): string[] {
  const webIds = new Set<string>();
  if (typeof body?.webId === 'string' && body.webId.length > 0) {
    webIds.add(body.webId);
  }
  if (Array.isArray(body?.webIds)) {
    for (const webId of body.webIds) {
      if (typeof webId === 'string' && webId.length > 0) {
        webIds.add(webId);
      }
    }
  }
  return Array.from(webIds);
}

function extractCreatedBindings(body: PodCreateResponse | undefined): StorageBinding[] {
  if (typeof body?.podUrl !== 'string') {
    return [];
  }
  const storageUrl = normalizeStorageUrl(body.podUrl);
  if (!storageUrl) {
    return [];
  }

  const webIds = new Set<string>();
  if (typeof body.webId === 'string' && body.webId.length > 0) {
    webIds.add(body.webId);
  }
  if (Array.isArray(body.webIds)) {
    for (const webId of body.webIds) {
      if (typeof webId === 'string' && webId.length > 0) {
        webIds.add(webId);
      }
    }
  }

  return Array.from(webIds)
    .map((webId) => normalizeBinding(webId, storageUrl))
    .filter((binding): binding is StorageBinding => Boolean(binding));
}

function derivePodSegment(webId: string): string | undefined {
  try {
    const url = new URL(webId);
    return url.pathname.split('/').filter(Boolean)[0];
  } catch {
    // Account controls do not consistently expose a username after password
    // login. The public email hint retained by the login surface is enough to
    // derive the same first-Pod candidate without asking the user again.
    return webId.includes('@') ? webId.split('@', 1)[0] : webId;
  }
}

function normalizeBinding(webId: string, storageUrl: string): StorageBinding | undefined {
  if (hasInvalidWebIdWhitespace(webId)) {
    return undefined;
  }
  try {
    const identity = new URL(webId);
    const storage = new URL(storageUrl);
    if (!['http:', 'https:'].includes(identity.protocol) || !['http:', 'https:'].includes(storage.protocol)) {
      return undefined;
    }
    storage.pathname = storage.pathname.endsWith('/') ? storage.pathname : `${storage.pathname}/`;
    return { webId, storageUrl: storage.href };
  } catch {
    return undefined;
  }
}

function normalizeStorageUrl(value: string): string | undefined {
  try {
    const url = new URL(value);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.hash || url.search) {
      return undefined;
    }
    url.pathname = url.pathname.endsWith('/') ? url.pathname : `${url.pathname}/`;
    return url.href;
  } catch {
    return undefined;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}
