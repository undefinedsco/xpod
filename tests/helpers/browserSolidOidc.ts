import { randomUUID } from 'node:crypto';
import { errors, type Frame, type Locator, type Page, type Request, type Response } from '@playwright/test';
import type { AccountSetup } from '../integration/helpers/solidAccount';

export type BrowserSolidAccount = AccountSetup & {
  email: string;
  password: string;
};

export type BrowserSolidCredentials = Pick<BrowserSolidAccount, 'email' | 'password'>
  & Partial<Pick<BrowserSolidAccount, 'webId' | 'podUrl'>>;

export const OIDC_PRIMARY_ACTION_NAME = /authorize|allow|approve|consent|continue|submit|yes|log in|login|sign in|继续|允许|授权|批准|同意|登录|进入/iu;
const OIDC_LOGIN_ACTION_NAME = /log in|login|sign in|登录|进入/iu;
const REMEMBER_CLIENT_CHOICE_NAME = /^(?:以后不再询问|Do not ask again)$/u;

/** The real external operations this helper performs on the live page. A
 * Playwright action or renderer probe rejects on its own (timeout, detached
 * node, strict-mode violation) without any manual throw; that used to degrade an
 * entire desktop run to the driver's generic `unclassified` code. Each boundary
 * below therefore names its operation, so the public artifact can attribute the
 * failure while the raw cause stays in the private 600-mode evidence. */
export type OidcOperation = 'login-navigation' | 'account-credentials' | 'account-submit' | 'webid-entry'
  | 'remember-choice' | 'binding-select' | 'approval-action' | 'approval-observation';

/** Closed vocabulary for the operation that failed inside the browser approval
 * flow. Only these tokens may be projected onto a reviewed failure code, so a CI
 * artifact can name the failing step without the private 600-mode evidence. */
export type OidcApprovalCondition = OidcOperation | 'account-remember' | 'choice-not-offered'
  | 'choice-disabled' | 'choice-not-retained' | 'binding-not-retained' | 'binding-unavailable'
  | 'webid-unavailable' | 'multiple-webids' | 'second-login-action' | 'recovery-boundary' | 'login-timeout';

/** An approval-flow failure that keeps its exact diagnostic text private and
 * publishes only a reviewed closed-vocabulary condition. */
export class OidcApprovalError extends Error {
  readonly condition: OidcApprovalCondition;
  /** The untranslated browser rejection behind an attributed operation, kept for
   * the private 600-mode evidence only. */
  override readonly cause?: unknown;
  constructor(condition: OidcApprovalCondition, detail: string, cause?: unknown) {
    super(detail);
    this.name = 'OidcApprovalError';
    this.condition = condition;
    this.cause = cause;
  }
}

/** Run one external browser/renderer operation and attribute its own rejection
 * to a fixed operation token. A failure that already carries a specific
 * condition keeps that condition and message unchanged, so this never replaces a
 * precise diagnosis with a coarser one, and it is applied per boundary rather
 * than as one catch-all around the whole login. */
export async function attributeOidcOperation<T>(operation: OidcOperation, action: () => Promise<T>): Promise<T> {
  try {
    return await action();
  } catch (error) {
    if (error instanceof OidcApprovalError) throw error;
    const cause = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
    throw new OidcApprovalError(operation,
      `Approval operation "${operation}" was rejected by the browser: ${cause}`, error);
  }
}

/**
 * Disruptive controls the helper must never activate. The broad discovery
 * regex above intentionally matches label fragments, so logout
 * (`退出登录` → `登录`) and cancel-authorization (`取消授权` → `授权`) are
 * discovered as candidates and must be refused on the exact node that would be
 * clicked, atomically with the click, so a remount cannot swap it out.
 * Passed into `evaluate` because Node module scope is not serialized to the page.
 */
const OIDC_NEGATIVE_ACTION_SOURCE = '退出登录|退出|注销|登出|取消授权|取消|撤销|拒绝|切换账号|switch\\s*account|switch\\s*user|log\\s*out|sign\\s*out|logout|revoke|cancel|reject|deny|decline';

/** Resolve to `fallback` if `work` outlives `ms`, so no probe can outlive the
 * live test; the timer is always cleared. */
export async function boundedProbe<T>(work: Promise<T>, ms: number, fallback: T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<T>(resolve => { timer = setTimeout(() => resolve(fallback), ms); }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** The single activation path for every non-password OIDC control (button,
 * submit input or anchor). Refuses disruptive labels (logout / cancel / revoke /
 * switch-account) and password forms, then clicks the *same* node inside one
 * browser task: a later Locator click could resolve to a freshly mounted
 * password submit or a different control.
 */
export async function clickNonPasswordOidcAction(candidate: Locator, policy: { manualConsent?: boolean } = {}): Promise<boolean> {
  return candidate.evaluate((element, activation) => {
    const control = element as HTMLButtonElement | HTMLInputElement;
    // Read and refuse on the same DOM task that would activate the control.
    // Consent can mount between the caller's ready probe and this evaluation.
    if (activation.manualConsent && control.ownerDocument.querySelector('[data-pod-sign-in-state="consent"]')) return false;
    if (!control.isConnected || control.matches(':disabled') || control.getAttribute('aria-disabled') === 'true') return false;
    const name = [control.getAttribute('aria-label') ?? '', control.textContent ?? '', control.value ?? ''].join(' ');
    if (new RegExp(activation.negativeActionSource, 'iu').test(name)) return false;
    const form = control.form ?? control.closest('form');
    if (form?.querySelector('input[type="password"], input[name="password"], input#password')) return false;
    control.click();
    return true;
  }, { negativeActionSource: OIDC_NEGATIVE_ACTION_SOURCE, manualConsent: policy.manualConsent }, { timeout: 1_000 }).catch((error: unknown) => {
    // Navigation can remove a discovered control before evaluation. Use the
    // native cancellable deadline; a Promise.race could leave a late click.
    if (error instanceof errors.TimeoutError) return false;
    throw error;
  });
}

export interface BrowserOidcTrace {
  authorizationRequestSeen: boolean;
  authCodeChallengeSeen: boolean;
  authCodeChallengeMethodS256: boolean;
  redirectCodeSeen: boolean;
  tokenAuthorizationCodeGrantSeen: boolean;
  tokenCodeVerifierSeen: boolean;
  callbackPathSeen: boolean;
  callbackHasCode: boolean;
  callbackHasState: boolean;
  callbackTransaction?: string;
  callbackReturnTo?: string;
  passwordSubmitted: boolean;
  /** Counts only actual password requests; bodies are never retained. */
  passwordRequestCount?: number;
  passwordSubmitCount?: number;
  secondPasswordFormSeen?: boolean;
  secondLoginActionSeen?: boolean;
  authorizationRedirectUris: string[];
  /** Observed authorization `scope` sets, normalized (deduped, sorted) per authorize
   * request; `'<none>'` when no scope was sent. Never inferred from requested input and
   * never retains state/PKCE/other authorization secrets. */
  authorizationScopeSets?: string[];
  /** Observed native Consent selection, never inferred from requested input. */
  storageBindingSelected?: { webId: string; podUrl: string };
  /** WebID explicitly selected from a radio-only Consent surface. The matching
   * storage binding is corroborated by the authenticated runtime, so this is
   * not inferred from a radio count alone. */
  consentWebIdSelected?: string;
  /** Explicit Consent remember-client scenario choice and the value the surface
   * actually retained before approval. Never inferred from requested input. */
  rememberClientRequested?: boolean;
  rememberClientObserved?: boolean;
  /** Observed reason the requested remember-client choice could not be applied
   * on the approval document that was rendered. Recorded from the live surface,
   * never inferred from requested input; the driver's remember gate still
   * decides the run, so an unapplied choice can never pass. */
  rememberClientBlocked?: 'not-offered' | 'disabled';
  /** Actual Consent POSTs and the safe `remember` boolean they carried. */
  consentRequestCount?: number;
  consentRememberPosted?: boolean;
  /** Observed rendered shape: the live Consent surface showed no WebID or
   * storage chooser and no WebID radio. `true` only from that observation,
   * never inferred from requested input; it is not user consent and not an
   * approval, which still need the actual callback/approval evidence. */
  consentSingleBindingOffered?: boolean;
  /** Exact binding painted by a no-chooser Consent surface. The full WebID is
   * read from the surface; a storage URL is included only when the product
   * actually renders it. Undefined means no unambiguous WebID was offered;
   * callers must fail closed. */
  consentSingleBindingOfferedBinding?: { webId: string; storageUrl?: string };
  /** Number of visible Consent episodes observed, including reload and
   * same-URL reentry. Repeated polls of one continuously visible document
   * count once. */
  consentSurfaceCount?: number;
  /** Number of selectable WebID/storage bindings the live Consent surface
   * offered. A no-chooser surface records the single implied binding as 1. */
  consentBindingOptionCount?: number;
}

interface ObservedAuthorization { redirectUri: string; state: string; s256: boolean }
interface CallbackLifecycle {
  completed: Array<{ id: string; record: string }>;
  consumed: string[];
  active?: string;
}

/** Correlate a new lifecycle marker with this call's actual PKCE request and
 * code/state callback. A pre-callback active hint is not a completed login. */
function correlateCallback(input: {
  origin: string; startedAt: number; baseline: string[]; authorizations: ObservedAuthorization[];
  callbacks: string[]; lifecycle: CallbackLifecycle;
}): string | undefined {
  const matches = new Set<string>();
  for (const callbackHref of input.callbacks) {
    const callback = new URL(callbackHref);
    const state = callback.searchParams.get('state');
    if (callback.origin !== input.origin || callback.pathname !== '/auth/callback' || callback.hash
      || callback.username || callback.password || !callback.searchParams.get('code') || !state
      || callback.searchParams.getAll('code').length !== 1 || callback.searchParams.getAll('state').length !== 1) continue;
    const authorized = input.authorizations.some(entry => {
      try {
        const redirect = new URL(entry.redirectUri);
        return entry.s256 && entry.state === state && redirect.origin === input.origin
          && redirect.pathname === callback.pathname && !redirect.hash && !redirect.username && !redirect.password
          && Array.from(redirect.searchParams).every(([key, value]) => callback.searchParams.get(key) === value);
      } catch { return false; }
    });
    if (!authorized) continue;
    for (const { id, record } of input.lifecycle.completed) {
      if (input.baseline.includes(id) || input.lifecycle.active === id || !input.lifecycle.consumed.includes(id)
        || callback.searchParams.has('transaction') && callback.searchParams.get('transaction') !== id) continue;
      try {
        const marker = JSON.parse(record) as { callback?: unknown; completedAt?: unknown; destination?: unknown };
        if (typeof marker.callback !== 'string' || typeof marker.destination !== 'string'
          || typeof marker.completedAt !== 'number' || !Number.isFinite(marker.completedAt)
          || marker.completedAt < input.startedAt || marker.completedAt > Date.now()) continue;
        const identity = new URL(marker.callback), destination = new URL(marker.destination);
        if (identity.origin === callback.origin && identity.pathname === callback.pathname
          && !identity.hash && !identity.username && !identity.password && identity.searchParams.size === 1
          && identity.searchParams.get('state') === state && destination.origin === input.origin
          && !destination.username && !destination.password) matches.add(id);
      } catch { /* A malformed or unrelated marker is never completion evidence. */ }
    }
  }
  return matches.size === 1 ? [...matches][0] : undefined;
}

async function readCallbackLifecycle(page: Page): Promise<CallbackLifecycle> {
  return page.evaluate(() => {
    const completedPrefix = 'xpod.auth.callback.completed.v1.';
    const consumedPrefix = 'xpod.auth.transaction.v1.consumed.';
    const keys = Object.keys(window.sessionStorage);
    return {
      completed: keys.filter(key => key.startsWith(completedPrefix)).map(key => ({
        id: key.slice(completedPrefix.length), record: window.sessionStorage.getItem(key) ?? '',
      })),
      consumed: keys.filter(key => key.startsWith(consumedPrefix)).map(key => key.slice(consumedPrefix.length)),
      active: window.sessionStorage.getItem('xpod.auth.transaction.v1.active') ?? undefined,
    };
  }).catch(() => ({ completed: [], consumed: [] }));
}

export function chooseConsentBinding(options: Array<{ value: string; disabled: boolean }>, currentValue: string,
  account: Pick<BrowserSolidCredentials, 'webId' | 'podUrl'>): string | undefined {
  const selectable = options.filter(option => option.value && !option.disabled);
  const webId = account.webId ? new URL(account.webId).href : undefined;
  const podUrl = account.podUrl?.replace(/\/$/u, '');
  const matches = (value: string): boolean => {
    const separator = value.indexOf('|');
    return separator >= 0 && (!webId || value.slice(0, separator) === webId)
      && (!podUrl || value.slice(separator + 1).replace(/\/$/u, '') === podUrl);
  };
  if (webId || podUrl) return selectable.find(option => option.value === currentValue && matches(option.value))?.value
    ?? selectable.find(option => matches(option.value))?.value;
  return selectable.find(option => option.value === currentValue)?.value
    ?? (selectable.length === 1 ? selectable[0].value : undefined);
}

/** What the rendered Consent surface actually offered, read from the live DOM. */
export interface ConsentSurfaceState {
  surfaceVisible: boolean;
  webIdChooserVisible: boolean;
  storageChooserVisible: boolean;
  webIdRadioCount: number;
}

/** Observation only: a visible Consent surface that rendered no chooser and no
 * WebID radio offers a single binding. This records the rendered shape; it is
 * not itself proof of user consent or of the authenticated binding, which the
 * driver still requires from the actual approval/callback plus the live runtime
 * binding. Any chooser at all means the scenario must make an explicit choice. */
export function consentOffersSingleBinding(state: ConsentSurfaceState): boolean {
  return state.surfaceVisible && !state.webIdChooserVisible && !state.storageChooserVisible
    && state.webIdRadioCount === 0;
}

/** Classify the full-URL title attributes the product renders for a no-chooser
 * Consent surface. Only an unambiguous WebID and storage URL are accepted; the
 * caller must fail closed when either is missing or duplicated. */
export function classifyConsentOfferedBindingSurface(input: {
  titles: readonly string[];
  texts: readonly string[];
}): { webId: string; storageUrl?: string } | undefined {
  const parse = (values: readonly string[]): Array<{ value: string; url: URL }> => {
    const parsed: Array<{ value: string; url: URL }> = [];
    for (const value of new Set(values.map((entry) => entry.trim()).filter(Boolean))) {
      try {
        const url = new URL(value);
        if (url.protocol === 'http:' || url.protocol === 'https:') parsed.push({ value, url });
      } catch {
        // Text that is not an absolute URL is not binding evidence.
      }
    }
    return parsed;
  };
  const webIds = [...new Set(parse([...input.titles, ...input.texts])
    .filter(({ url }) => url.hash.length > 1 || /\/profile\/card(?:$|[/#])/u.test(url.pathname))
    .map(({ value }) => value))];
  // A storage URL is accepted only from an explicit title attribute. Free text
  // can contain the application/client URL, which is not the storage binding.
  const storageUrls = [...new Set(parse(input.titles)
    .filter(({ url }) => url.hash === '' && url.pathname.endsWith('/'))
    .map(({ value }) => value))];
  if (webIds.length !== 1 || storageUrls.length > 1) return undefined;
  return { webId: webIds[0], ...(storageUrls[0] === undefined ? {} : { storageUrl: storageUrls[0] }) };
}

/** The live runtime binding the browser actually established for this login. */
export interface BrowserRuntimeBinding {
  status?: string;
  webId?: string;
  podUrl?: string;
}

/** Callback/PKCE evidence plus an exact binding proof that never invents a
 * choice: either the observed explicit selection, or the observed no-chooser
 * surface corroborated by the authenticated runtime binding. The no-chooser
 * shape is a rendered observation, not user consent. A surface that offered any
 * chooser can never take the second path, and a mismatched selection never
 * falls through to it. */
export function consentBindingProven(trace: BrowserOidcTrace, binding: { webId: string; storageUrl: string },
  runtime: BrowserRuntimeBinding | undefined): boolean {
  const callbackProven = trace.authorizationRequestSeen && trace.authCodeChallengeMethodS256
    && trace.tokenAuthorizationCodeGrantSeen && trace.tokenCodeVerifierSeen
    && trace.callbackHasCode && trace.callbackHasState;
  if (!callbackProven) return false;
  if (trace.storageBindingSelected) {
    return trace.storageBindingSelected.webId === binding.webId
      && trace.storageBindingSelected.podUrl === binding.storageUrl;
  }
  if (trace.consentWebIdSelected) {
    return trace.consentWebIdSelected === binding.webId && runtime?.status === 'authenticated'
      && runtime.webId === binding.webId && runtime.podUrl === binding.storageUrl;
  }
  return trace.consentSingleBindingOffered === true && runtime?.status === 'authenticated'
    && runtime.webId === binding.webId && runtime.podUrl === binding.storageUrl;
}

/** Page-side visibility episode counter. It stores the count per run in
 * sessionStorage so a same-URL reload continues the count instead of resetting
 * it, while repeated MutationObserver scans of one visible surface stay one. */
export function installConsentEpisodeCounter(runId: string): void {
  const state = window as unknown as {
    __xpodConsentEpisodeCount?: number;
    __xpodConsentEpisodeRunId?: string;
    __xpodConsentEpisodeObserver?: MutationObserver;
    __xpodConsentEpisodeAvailable?: boolean;
    __xpodConsentEpisodeFailure?: boolean;
  };
  if (state.__xpodConsentEpisodeRunId === runId) return;
  state.__xpodConsentEpisodeObserver?.disconnect();
  state.__xpodConsentEpisodeRunId = runId;
  state.__xpodConsentEpisodeAvailable = false;
  state.__xpodConsentEpisodeFailure = false;
  const key = 'xpod.acceptance.consentEpisodes.v1.' + runId;
  let count = 0;
  let visible = false;
  let available = false;
  const invalidate = (): void => {
    available = false;
    state.__xpodConsentEpisodeAvailable = false;
    state.__xpodConsentEpisodeFailure = true;
    state.__xpodConsentEpisodeCount = 0;
    state.__xpodConsentEpisodeObserver?.disconnect();
    state.__xpodConsentEpisodeObserver = undefined;
  };
  try {
    const stored = sessionStorage.getItem(key);
    if (stored !== null) {
      const parsed = Number(stored);
      if (stored.trim() === '' || !Number.isSafeInteger(parsed) || parsed < 0) throw new Error('invalid consent episode count');
      count = parsed;
    }
  } catch {
    invalidate();
    return;
  }
  const isVisible = (element: Element | null): boolean => {
    if (!element) return false;
    const rect = element.getBoundingClientRect();
    const style = getComputedStyle(element);
    return rect.width > 2 && rect.height > 2 && style.visibility !== 'hidden'
      && style.display !== 'none' && style.opacity !== '0';
  };
  const scan = (): void => {
    if (!available) return;
    try {
      const next = isVisible(document.querySelector('[data-pod-sign-in-state="consent"]'));
      if (next && !visible) {
        const nextCount = count + 1;
        if (!Number.isSafeInteger(nextCount) || nextCount < 0) {
          invalidate();
          return;
        }
        sessionStorage.setItem(key, String(nextCount));
        if (sessionStorage.getItem(key) !== String(nextCount)) {
          invalidate();
          return;
        }
        count = nextCount;
      }
      visible = next;
      state.__xpodConsentEpisodeCount = count;
    } catch {
      invalidate();
    }
  };
  const start = (): void => {
    if (!document.documentElement || typeof MutationObserver === 'undefined') {
      invalidate();
      return;
    }
    try {
      const observer = new MutationObserver(scan);
      observer.observe(document.documentElement, { childList: true, subtree: true, attributes: true });
      state.__xpodConsentEpisodeObserver = observer;
      available = true;
      state.__xpodConsentEpisodeAvailable = true;
      state.__xpodConsentEpisodeCount = count;
      scan();
    } catch {
      invalidate();
    }
  };
  state.__xpodConsentEpisodeCount = count;
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start, { once: true });
  else start();
}

async function readConsentEpisodeReading(page: Page, runId: string): Promise<{
  origin: string;
  available: boolean;
  count: number;
} | undefined> {
  return page.evaluate((id) => {
    const state = window as unknown as {
      __xpodConsentEpisodeCount?: number;
      __xpodConsentEpisodeRunId?: string;
      __xpodConsentEpisodeAvailable?: boolean;
    };
    if (state.__xpodConsentEpisodeRunId !== id) return undefined;
    if (state.__xpodConsentEpisodeAvailable !== true) return { origin: window.location.origin, available: false, count: 0 };
    const count = state.__xpodConsentEpisodeCount;
    if (!Number.isSafeInteger(count) || (count as number) < 0) return { origin: window.location.origin, available: false, count: 0 };
    return { origin: window.location.origin, available: true, count: count as number };
  }, runId).catch(() => undefined);
}

async function readConsentOfferedBindingSurface(page: Page): Promise<{
  titles: string[];
  texts: string[];
}> {
  return page.evaluate(() => {
    const surface = document.querySelector('[data-pod-sign-in-state="consent"]');
    if (!surface) return { titles: [], texts: [] };
    const titles = Array.from(surface.querySelectorAll('[title]'))
      .map((element) => element.getAttribute('title')?.trim() ?? '')
      .filter(Boolean);
    const texts = Array.from(surface.querySelectorAll('span, code, p, a'))
      .map((element) => element.textContent?.trim() ?? '')
      .filter((text) => text.length > 0 && text.length <= 2048 && !/\s/u.test(text));
    return { titles, texts };
  }).catch(() => ({ titles: [], texts: [] }));
}

export interface CompleteOidcLoginOptions {
  baseUrl: string;
  startUrl?: string;
  timeoutMs?: number;
  /** Resolve only when the scenario's protected route is actually ready. */
  ready?: (page: Page) => boolean | Promise<boolean>;
  /** Require callback code/state evidence before accepting route readiness. */
  requireCallbackEvidence?: boolean;
  /** Explicit UI choice; undefined preserves the form default for this scenario. */
  rememberAccount?: boolean;
  /** Explicit Consent remember-client choice, independent of account remembering.
   * undefined preserves the surface default; true or false must be offered, set
   * and retained before approval or the scenario fails. */
  rememberClient?: boolean;
  /** Let the scenario inspect and approve Consent instead of the generic action driver. */
  manualConsent?: boolean;
  /** Resolve an intentional callback failure without waiting for protected-route readiness. */
  failure?: (page: Page) => boolean | Promise<boolean>;
}

/**
 * Complete the browser's real Solid OIDC flow.
 *
 * The helper only observes navigation and requests. It deliberately does not
 * install a route, replace fetch, inject tokens, or persist a pre-authenticated
 * storage state. This keeps the acceptance path representative of a user login.
 */
export async function completeOidcLogin(
  page: Page,
  account: BrowserSolidCredentials,
  options: CompleteOidcLoginOptions,
): Promise<BrowserOidcTrace> {
  // Interleaved tab scenarios must activate the tab being operated, just as
  // a user does; background renderer throttling can otherwise stall scrolling.
  await attributeOidcOperation('approval-observation', () => page.bringToFront());
  const timeoutMs = options.timeoutMs ?? 60_000;
  const baseOrigin = new URL(options.baseUrl).origin;
  const trace: BrowserOidcTrace = {
    authorizationRequestSeen: false,
    authCodeChallengeSeen: false,
    authCodeChallengeMethodS256: false,
    redirectCodeSeen: false,
    tokenAuthorizationCodeGrantSeen: false,
    tokenCodeVerifierSeen: false,
    callbackPathSeen: false,
    callbackHasCode: false,
    callbackHasState: false,
    passwordSubmitted: false,
    authorizationRedirectUris: [],
    authorizationScopeSets: [],
    consentSurfaceCount: 0,
    consentBindingOptionCount: 0,
  };
  const consentRunId = randomUUID();
  const consentEpisodeCounts = new Map<string, number>();
  let consentObservationUnavailable = false;
  const browserErrors: string[] = [];
  const networkDiagnostics: string[] = [];
  const startedAt = Date.now();
  const initialCallbackIds = (await attributeOidcOperation('approval-observation', () => readCallbackLifecycle(page)))
    .completed.map(entry => entry.id);
  const observedAuthorizations: ObservedAuthorization[] = [];
  const observedCallbacks = new Set<string>();
  const recordDiagnostic = (entry: string) => {
    if (networkDiagnostics.length < 80) networkDiagnostics.push(`${Date.now() - startedAt}ms ${entry}`);
  };
  const observeConsole = (message: { type(): string; text(): string }) => {
    if (message.type() === 'error') browserErrors.push(message.text().slice(0, 240));
  };
  const observePageError = (error: Error) => browserErrors.push(error.message.slice(0, 240));

  const observeRequest = (request: Request) => {
    try {
      const url = new URL(request.url());
      observeCallbackUrl(url);
      const hasAuthorizationCodeParams = url.searchParams.get('response_type') === 'code'
        && url.searchParams.has('client_id')
        && url.searchParams.has('redirect_uri');
      const redirectUri = url.searchParams.get('redirect_uri');
      if (redirectUri) trace.authorizationRedirectUris.push(redirectUri);
      if (hasAuthorizationCodeParams) {
        const scopes = [...new Set(url.searchParams.getAll('scope')
          .flatMap(value => value.split(' ')).filter(Boolean))].sort();
        trace.authorizationScopeSets!.push(scopes.length > 0 ? scopes.join(' ') : '<none>');
      }
      if (hasAuthorizationCodeParams && redirectUri && url.searchParams.get('state')) {
        observedAuthorizations.push({ redirectUri, state: url.searchParams.get('state')!,
          s256: Boolean(url.searchParams.get('code_challenge')) && url.searchParams.get('code_challenge_method') === 'S256'
            && url.searchParams.getAll('state').length === 1 && url.searchParams.getAll('redirect_uri').length === 1 });
      }
      if (request.method() === 'POST' && /^\/\.account\/(?:interaction\/[^/]+\/)?login\/password\/?$/u.test(url.pathname)) {
        trace.passwordRequestCount = (trace.passwordRequestCount ?? 0) + 1;
      }
      if (request.method() === 'POST' && /^\/\.account\/(?:interaction\/[^/]+\/)?oidc\/consent\/?$/u.test(url.pathname)) {
        trace.consentRequestCount = (trace.consentRequestCount ?? 0) + 1;
        try {
          const body = JSON.parse(request.postData() ?? '') as { remember?: unknown };
          if (typeof body.remember === 'boolean') trace.consentRememberPosted = body.remember;
        } catch { /* A non-JSON consent body carries no remember evidence. */ }
      }
      if (url.pathname.startsWith('/api/ai/gateway/')) {
        const headers = request.headers();
        const authorizationScheme = headers.authorization?.split(/\s+/u, 1)[0] ?? '<none>';
        recordDiagnostic(
          `request ${request.method()} ${safeNetworkPath(url)} auth=${authorizationScheme} dpop=${headers.dpop ? 'present' : 'absent'}`,
        );
      }
      if (isDiagnosticPath(url.pathname) || url.pathname.startsWith('/app/')) {
        recordDiagnostic(`request ${request.method()} ${safeNetworkPath(url)}`);
      }
      if (hasAuthorizationCodeParams || url.pathname.endsWith('/authorize') || url.pathname.includes('/oidc/authorize')) {
        trace.authorizationRequestSeen = true;
      }
      if (url.searchParams.has('code_challenge')) {
        trace.authCodeChallengeSeen = true;
        trace.authCodeChallengeMethodS256 = url.searchParams.get('code_challenge_method') === 'S256';
      }
      if (url.pathname.endsWith('/token') || url.pathname.includes('/oidc/token')) {
        const params = new URLSearchParams(request.postData() ?? '');
        trace.tokenAuthorizationCodeGrantSeen = params.get('grant_type') === 'authorization_code';
        trace.tokenCodeVerifierSeen = params.has('code_verifier');
      }
    } catch {
      // Ignore requests which are not valid URLs for the trace.
    }
  };

  const observeResponse = (response: Response) => {
    try {
      const url = new URL(response.url());
      observeCallbackUrl(url);
      if (response.status() >= 400) {
        recordDiagnostic(`response ${response.status()} ${response.request().method()} ${safeNetworkPath(url)}`);
        void response.text().then((body) => {
          const safeBody = body
            .replace(/Bearer\s+[^\s"']+/giu, 'Bearer <redacted>')
            .replace(/[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/gu, '<redacted-jwt>')
            .replace(/sk-[A-Za-z0-9._-]+/gu, 'sk-<redacted>')
            .replace(/\s+/gu, ' ')
            .trim()
            .slice(0, 500);
          if (safeBody) {
            recordDiagnostic(`response-body ${response.status()} ${safeNetworkPath(url)} ${safeBody}`);
          }
        }).catch(() => undefined);
      }
      if (isDiagnosticPath(url.pathname) || url.pathname.startsWith('/app/')) {
        recordDiagnostic(`response ${response.status()} ${response.request().method()} ${safeNetworkPath(url)}`);
        if (url.pathname === '/.account/' && response.ok()) {
          void response.json().then((payload: unknown) => {
            const controls = payload && typeof payload === 'object' && !Array.isArray(payload)
              ? (payload as { controls?: unknown }).controls
              : undefined;
            const account = controls && typeof controls === 'object' && !Array.isArray(controls)
              ? (controls as { account?: unknown }).account
              : undefined;
            const keys = account && typeof account === 'object' && !Array.isArray(account)
              ? Object.keys(account).sort().join(',')
              : '<none>';
            recordDiagnostic(`account-controls account-keys=${keys}`);
          }).catch(() => undefined);
        }
      }
    } catch {
      // Ignore responses which are not valid URLs for diagnostics.
    }
  };

  const observeNavigation = (frame: Frame) => {
    if (frame !== page.mainFrame()) return;
    try {
      const url = new URL(frame.url());
      observeCallbackUrl(url);
    } catch {
      // Ignore transient browser URLs.
    }
  };

  const observeRequestFailed = (request: Request) => {
    try {
      const url = new URL(request.url());
      if (isDiagnosticPath(url.pathname) || url.pathname.startsWith('/app/')) {
        recordDiagnostic(`failed ${request.method()} ${safeNetworkPath(url)} ${request.failure()?.errorText ?? '<unknown>'}`);
      }
    } catch {
      // Ignore requests which are not valid URLs for diagnostics.
    }
  };

  const observeCallbackUrl = (url: URL) => {
    if (url.origin !== baseOrigin || url.pathname !== '/auth/callback') return;
    if (url.searchParams.has('code')) trace.redirectCodeSeen = true;
    trace.callbackPathSeen = true;
    trace.callbackHasCode ||= url.searchParams.has('code');
    trace.callbackHasState ||= url.searchParams.has('state');
    if (url.searchParams.get('code') && url.searchParams.get('state')) observedCallbacks.add(url.href);
    trace.callbackTransaction ??= url.searchParams.get('transaction') ?? undefined;
    trace.callbackReturnTo ??= url.searchParams.get('returnTo') ?? undefined;
  };

  page.on('request', observeRequest);
  page.on('response', observeResponse);
  page.on('requestfailed', observeRequestFailed);
  page.on('framenavigated', observeNavigation);
  page.on('console', observeConsole);
  page.on('pageerror', observePageError);
  try {
    try {
      if (typeof page.addInitScript === 'function') {
        await page.addInitScript(installConsentEpisodeCounter, consentRunId);
      }
    } catch {
      // No page-side counter can be installed. Do not guess a count: the RC
      // gate will fail closed, while auth-only callers continue normally.
    }
    const startUrl = options.startUrl;
    if (startUrl) {
      await attributeOidcOperation('login-navigation', () =>
        page.goto(startUrl, { waitUntil: 'domcontentloaded', timeout: Math.min(timeoutMs, 30_000) }));
    }
    try { await page.evaluate(installConsentEpisodeCounter, consentRunId); } catch {
      // The current document could not install the counter; a missing reading
      // leaves consentSurfaceCount at zero rather than claiming one screen.
    }

    const deadline = Date.now() + timeoutMs;
    let submittedPassword = false;
    let productWebIdEntryClicked = false;
    let localSpaceClickedAt = 0;
    let passwordFormLeftAfterSubmit = false;
    let consentRememberApplied = false;
    let consentRememberDocument = '';
    let lastPhase = '';

    while (Date.now() < deadline) {
      if (!trace.callbackTransaction) {
        trace.callbackTransaction = await attributeOidcOperation('approval-observation',
          () => readActiveCallbackTransaction(page));
      }
      const phase = safePath(page.url());
      if (phase !== lastPhase) {
        lastPhase = phase;
        recordDiagnostic(`phase ${phase}`);
      }
      if (await attributeOidcOperation('approval-observation', async () => options.failure?.(page))) return trace;
      const routeReady = await attributeOidcOperation('approval-observation',
        async () => options.ready?.(page) ?? isSettingsWorkspaceReady(page, baseOrigin));
      const matchedCallback = options.requireCallbackEvidence && trace.callbackPathSeen ? correlateCallback({
        origin: baseOrigin, startedAt, baseline: initialCallbackIds, authorizations: observedAuthorizations,
        callbacks: [...observedCallbacks],
        lifecycle: await attributeOidcOperation('approval-observation', () => readCallbackLifecycle(page)),
      }) : undefined;
      if (matchedCallback) trace.callbackTransaction = matchedCallback;
      const callbackReady = !options.requireCallbackEvidence
        || (trace.callbackPathSeen
          && trace.callbackHasCode
          && trace.callbackHasState
          && matchedCallback !== undefined);
      if (routeReady && callbackReady) {
        return trace;
      }
      if (trace.callbackPathSeen
        && await page.getByText('Could not connect to Xpod', { exact: true }).isVisible({ timeout: 100 }).catch(() => false)) {
        throw new OidcApprovalError('recovery-boundary',
          `Solid OIDC browser login reached the Xpod recovery boundary; `
          + `currentPath=${safePath(page.url())}; network=${networkDiagnostics.join(' || ')}; `
          + `visibleText=${await page.locator('body').innerText({ timeout: 1_000 })
            .then((value) => value.replace(/\s+/gu, ' ').trim().slice(0, 240))
            .catch(() => '<unavailable>')}`,
        );
      }

      // In the narrow stack layout the Provider list is the initial pane and
      // the main pane (including either login or authenticated detail) is not
      // exposed until an item is opened. Open one item so the same readiness
      // and login checks used on desktop can run without viewport heuristics.
      const stackProvider = page.locator('[data-workspace-mode="stack"] [role="option"]').first();
      if (await stackProvider.isVisible({ timeout: 250 }).catch(() => false)) {
        await attributeOidcOperation('login-navigation',
          () => stackProvider.click({ timeout: 2_000, noWaitAfter: true }));
        await page.waitForTimeout(100);
        continue;
      }

      const localSpace = page.getByRole('button', { name: /^(?:本机|Local)$/iu }).first();
      if (await localSpace.isVisible({ timeout: 250 }).catch(() => false)) {
        await attributeOidcOperation('login-navigation',
          () => localSpace.click({ timeout: 2_000, noWaitAfter: true }));
        continue;
      }

      const localCardLabel = page.getByText(/^(?:本机|Local)$/iu).last();
      if (await localCardLabel.isVisible({ timeout: 250 }).catch(() => false)) {
        const localCardAction = localCardLabel
          .locator('..')
          .locator('..')
          .getByRole('button', { name: /continue|继续/iu })
          .first();
        if (await localCardAction.isVisible({ timeout: 250 }).catch(() => false)) {
          if (Date.now() - localSpaceClickedAt > 3_000) {
            localSpaceClickedAt = Date.now();
            await localCardAction.click({ force: true, noWaitAfter: true, timeout: 2_000 }).catch(() => undefined);
          }
          await page.waitForTimeout(350);
          continue;
        }
      }

      const emailInput = page.locator('input[type="email"], input[name="email"], input#email').first();
      const passwordInput = page.locator('input[type="password"], input[name="password"], input#password').first();
      const emailVisible = await emailInput.isVisible({ timeout: 250 }).catch(() => false);
      const passwordVisible = await passwordInput.isVisible({ timeout: 250 }).catch(() => false);
      if (submittedPassword && (!emailVisible || !passwordVisible)) passwordFormLeftAfterSubmit = true;
      if (submittedPassword && passwordFormLeftAfterSubmit && emailVisible && passwordVisible) trace.secondPasswordFormSeen = true;
      if (emailVisible && passwordVisible && !submittedPassword) {
        await attributeOidcOperation('account-credentials', async () => {
          await emailInput.fill(account.email, { timeout: 2_000 });
          await passwordInput.fill(account.password, { timeout: 2_000 });
        });
        const rememberAccount = options.rememberAccount;
        if (rememberAccount !== undefined) {
          const remember = page.getByRole('checkbox', { name: /^(?:记住账号|Remember account)$/iu });
          await attributeOidcOperation('account-credentials', async () => {
            await remember.setChecked(rememberAccount, { timeout: 2_000 });
            if (await remember.isChecked() !== rememberAccount) {
              throw new OidcApprovalError('account-remember', 'Account remember choice did not match the scenario');
            }
          });
        }
        await attributeOidcOperation('account-submit', () => passwordInput.press('Enter', { timeout: 2_000 }));
        submittedPassword = true;
        trace.passwordSubmitted = true;
        trace.passwordSubmitCount = (trace.passwordSubmitCount ?? 0) + 1;
        await page.waitForTimeout(350);
        continue;
      }

      const productWebIdEntry = page.getByRole('button', { name: /使用 WebID 登录|Sign in with WebID/iu }).first();
      if (!productWebIdEntryClicked
        && await productWebIdEntry.isVisible({ timeout: 250 }).catch(() => false)
        && await productWebIdEntry.isEnabled({ timeout: 250 }).catch(() => false)) {
        productWebIdEntryClicked = true;
        await attributeOidcOperation('webid-entry',
          () => productWebIdEntry.click({ timeout: 2_000, noWaitAfter: true }));
        await page.waitForTimeout(350);
        continue;
      }

      // An explicit remember-client scenario must set and retain the real
      // Consent choice before approving; a missing or ignored choice fails the
      // scenario instead of silently defaulting to "do not remember".
      const consentSurface = page.locator('[data-pod-sign-in-state="consent"]');
      // One observation per iteration: a second independent probe can miss a
      // surface the product has already approved away, so both consumers below
      // must reason about the same rendered fact.
      const consentVisible = await consentSurface.isVisible({ timeout: 100 }).catch(() => false);
      // Count only the page-side visibility episodes. There is no Node-side
      // guess when instrumentation is unavailable: a missing/failed reading
      // leaves the count at zero so the RC gate fails closed, while old callers
      // that do not require count evidence keep working.
      const consentDocument = accountDocumentKey(page.url());
      const pageEpisode = await readConsentEpisodeReading(page, consentRunId);
      if (pageEpisode?.available && !consentObservationUnavailable) {
        consentEpisodeCounts.set(pageEpisode.origin,
          Math.max(consentEpisodeCounts.get(pageEpisode.origin) ?? 0, pageEpisode.count));
        trace.consentSurfaceCount = [...consentEpisodeCounts.values()]
          .reduce((total, value) => total + value, 0);
      } else if (consentVisible) {
        // Latch the first VISIBLE consent episode whose observation
        // capability was already unavailable. A later healthy document
        // cannot turn an incomplete history into an accepted count.
        consentObservationUnavailable = true;
        trace.consentSurfaceCount = 0;
      } else if (consentObservationUnavailable) {
        trace.consentSurfaceCount = 0;
      }
      // Record the rendered Consent shape before driving it: a single live
      // binding can render with no chooser, so a caller proving the exact
      // binding needs this observed fact rather than a selection the product
      // never asked for. No chooser is a rendered observation, not consent.
      if (!trace.consentSingleBindingOffered && consentVisible) {
        const singleBinding = consentOffersSingleBinding({
          surfaceVisible: true,
          webIdChooserVisible: await page.locator('#oidc-consent-webid').isVisible({ timeout: 100 }).catch(() => false),
          storageChooserVisible: await page.locator('#oidc-consent-storage').isVisible({ timeout: 100 }).catch(() => false),
          webIdRadioCount: await attributeOidcOperation('approval-observation',
            () => page.locator('input[type="radio"][name="webId"]').count()),
        });
        trace.consentSingleBindingOffered = singleBinding;
        if (singleBinding) trace.consentBindingOptionCount = 1;
      }
      if (trace.consentSingleBindingOffered && !trace.consentSingleBindingOfferedBinding && consentVisible) {
        // The folded request details can paint a tick after the surface first
        // appears; retry until the rendered WebID is available, but never
        // replace a recorded binding with a later observation.
        trace.consentSingleBindingOfferedBinding =
          classifyConsentOfferedBindingSurface(await readConsentOfferedBindingSurface(page));
      }
      // Pick-WebID and Consent are separate approval documents with independent
      // checkbox state, so an explicit remember-client choice is re-applied on
      // every document that offers it instead of only the first one.
      if (consentDocument !== consentRememberDocument) consentRememberApplied = false;
      if (options.rememberClient !== undefined && !consentRememberApplied && consentVisible) {
        const rememberClientChoice = page.getByRole('checkbox', { name: REMEMBER_CLIENT_CHOICE_NAME });
        if (!await rememberClientChoice.isVisible({ timeout: 250 }).catch(() => false)) {
          // The choice is folded into the collapsed request-details disclosure.
          const details = page.locator('summary', { hasText: /请求详情|Request details/u }).first();
          if (await details.isVisible({ timeout: 250 }).catch(() => false)) {
            await details.click({ timeout: 2_000, noWaitAfter: true }).catch(() => undefined);
          }
        }
        // A document can render the consent surface without an actionable
        // choice: it may not offer one at all, or the rendered control may be
        // disabled. Both are recorded observations, not product facts and not
        // approval; the driver's remember gate still requires the observed
        // choice AND the actual approval body to carry it, so an unapplied
        // choice is a reviewed red, never an unclassified crash.
        if (!await rememberClientChoice.isVisible({ timeout: 1_000 }).catch(() => false)) {
          trace.rememberClientBlocked = 'not-offered';
          recordDiagnostic('consent remember-client choice not offered');
        } else if (!await rememberClientChoice.isEnabled({ timeout: 250 }).catch(() => false)) {
          trace.rememberClientBlocked = 'disabled';
          recordDiagnostic('consent remember-client choice disabled');
        } else {
          const rememberClient = options.rememberClient;
          await attributeOidcOperation('remember-choice',
            () => rememberClientChoice.setChecked(rememberClient, { timeout: 2_000 }));
          const observedRemember = await attributeOidcOperation('remember-choice',
            () => rememberClientChoice.isChecked());
          if (observedRemember !== rememberClient) {
            throw new OidcApprovalError('choice-not-retained', 'Consent did not retain the requested remember-client choice');
          }
          trace.rememberClientRequested = rememberClient;
          trace.rememberClientObserved = observedRemember;
          trace.rememberClientBlocked = undefined;
          consentRememberDocument = consentDocument;
          consentRememberApplied = true;
          await page.waitForTimeout(150);
          continue;
        }
      }

      const consentWebIdSelect = page.locator('#oidc-consent-webid');
      if (await consentWebIdSelect.isVisible({ timeout: 100 }).catch(() => false)) {
        // The Account surface can keep the native select visible while it is
        // disabled, for example while it resolves the single offered binding.
        // That is an observation, not proof of approval or of a user choice;
        // do not let Playwright's selectOption wait until the scenario timeout
        // while the page is already navigating away.
        if (!await consentWebIdSelect.isEnabled({ timeout: 100 }).catch(() => false)) {
          await page.waitForTimeout(100);
          continue;
        }
        const currentOptionValue = await attributeOidcOperation('binding-select',
          () => consentWebIdSelect.inputValue());
        const availableOptions = await attributeOidcOperation('binding-select',
          () => consentWebIdSelect.locator('option').evaluateAll((options) => options.map((option) => ({
            label: option.textContent?.trim() ?? '',
            value: (option as HTMLOptionElement).value,
            disabled: (option as HTMLOptionElement).disabled,
          }))));
        const selectableOptions = availableOptions.filter((option) => option.value && !option.disabled);
        trace.consentBindingOptionCount = selectableOptions.length;
        const selectedValue = chooseConsentBinding(availableOptions, currentOptionValue, account);
        const requestedOption = selectableOptions.find(option => option.value === selectedValue);
        if (!requestedOption) {
          throw new OidcApprovalError('binding-unavailable', account.webId
            ? `The requested WebID and Pod are not available for this account: ${account.webId}; available=${selectableOptions.map((option) => option.label).join(',')}`
            : 'Multiple WebID and Pod bindings are available, but the login scenario did not provide the expected binding.');
        }
        // React renders the first native option even while its controlled
        // value is still empty. Always select the resolved option so the
        // change event commits the exact binding into the consent state.
        await attributeOidcOperation('binding-select',
          () => consentWebIdSelect.selectOption(requestedOption.value, { timeout: 2_000 }));
        const consentStorageSelect = page.locator('#oidc-consent-storage');
        if (await consentStorageSelect.isVisible({ timeout: 100 }).catch(() => false)
          && await consentStorageSelect.isEnabled({ timeout: 100 }).catch(() => false)) {
          await attributeOidcOperation('binding-select',
            () => consentStorageSelect.selectOption(requestedOption.value, { timeout: 2_000 }));
        }
        // The change event is what commits the binding into React state, and a
        // loaded renderer can finish that commit a tick after selectOption
        // resolves. Give the exact requested pair a bounded window to become the
        // live value instead of reading the DOM exactly once; the reviewed
        // failure is unchanged -- a chooser that never holds the requested pair
        // is still `binding-not-retained`.
        let observedValue = await attributeOidcOperation('binding-select',
          () => consentWebIdSelect.inputValue());
        const retentionDeadline = Date.now() + 2_000;
        while (observedValue !== requestedOption.value) {
          if (Date.now() >= retentionDeadline) {
            throw new OidcApprovalError('binding-not-retained', 'Consent did not retain the selected storage binding');
          }
          await page.waitForTimeout(50);
          observedValue = await attributeOidcOperation('binding-select',
            () => consentWebIdSelect.inputValue());
        }
        const separator = observedValue.indexOf('|');
        trace.storageBindingSelected = { webId: observedValue.slice(0, separator), podUrl: observedValue.slice(separator + 1) };
      }

      const webIdRadios = page.locator('input[type="radio"][name="webId"]');
      const webIdRadioCount = await attributeOidcOperation('binding-select', () => webIdRadios.count());
      if (webIdRadioCount > 0) {
        trace.consentBindingOptionCount = webIdRadioCount;
        let matchingRadio = account.webId ? undefined : webIdRadios.first();
        if (account.webId) {
          for (let index = 0; index < webIdRadioCount; index += 1) {
            const candidate = webIdRadios.nth(index);
            if (await attributeOidcOperation('binding-select', () => candidate.getAttribute('value')) === account.webId) {
              matchingRadio = candidate;
              break;
            }
          }
          if (!matchingRadio) {
            const availableWebIds = await attributeOidcOperation('binding-select', () => webIdRadios.evaluateAll((inputs) => inputs
              .map((input) => (input as HTMLInputElement).value)));
            throw new OidcApprovalError('webid-unavailable',
              `The requested WebID is not available for this account: ${account.webId}; available=${availableWebIds.join(',')}`);
          }
        } else if (webIdRadioCount > 1) {
          throw new OidcApprovalError('multiple-webids', 'Multiple WebIDs are available, but the login scenario did not provide the expected WebID.');
        }

        if (!await attributeOidcOperation('binding-select', () => matchingRadio!.isChecked())) {
          await attributeOidcOperation('binding-select', () => matchingRadio!.check({ timeout: 2_000 }));
        }
        const selectedWebId = await attributeOidcOperation('binding-select', () => matchingRadio!.getAttribute('value'));
        if (selectedWebId) trace.consentWebIdSelected = selectedWebId;
      }

      // A single offered binding renders without a chooser; multiple eligible
      // bindings are intentionally different and CSS must present one explicit
      // Pod chooser plus an actual consent action in the same OIDC transaction.
      const currentPath = safePath(page.url());
      const storageChooserVisible = await page.locator('#oidc-consent-storage').isVisible({ timeout: 100 }).catch(() => false);
      if (submittedPassword
        && webIdRadioCount === 0
        && !storageChooserVisible
        && baseOrigin === new URL(page.url()).origin
        && (currentPath === '/.account/oidc/consent/' || currentPath === '/.account/login/')) {
        const secondLoginAction = page.getByRole('button', {
          name: OIDC_LOGIN_ACTION_NAME,
        }).first();
        if (await secondLoginAction.isVisible({ timeout: 100 }).catch(() => false)) {
          trace.secondLoginActionSeen = true;
          throw new OidcApprovalError('second-login-action',
            `Xpod exposed a second visible login action after password submission: ${await secondLoginAction.innerText().catch(() => '<unavailable>')}`);
        }
      }

      const action = page.getByRole('button', {
        name: OIDC_PRIMARY_ACTION_NAME,
      });
      const actionCount = await attributeOidcOperation('approval-observation', () => action.count());
      let clickedAction = false;
      let consentUnobserved = false;
      for (let index = 0; index < actionCount; index += 1) {
        const candidate = action.nth(index);
        if (!await candidate.isVisible({ timeout: 250 }).catch(() => false)) continue;
        if (!await candidate.isEnabled({ timeout: 250 }).catch(() => false)) continue;
        // The requested intermediate surface can finish rendering while the
        // helper inspects its controls. Do not click past a newly ready
        // consent page that the caller needs to interact with itself.
        if (!options.requireCallbackEvidence
          && await attributeOidcOperation('approval-observation', async () => options.ready?.(page))) return trace;
        // Consent can paint after this iteration looked for it. Approving it now would leave the trace
        // without the binding it offered, so observe it in a new iteration first.
        if (!consentVisible && await consentSurface.isVisible({ timeout: 100 }).catch(() => false)) {
          consentUnobserved = true;
          break;
        }
        if (!await attributeOidcOperation('approval-action',
          () => clickNonPasswordOidcAction(candidate, options))) continue;
        recordDiagnostic(`automation-activated button ${safePath(page.url())}`);
        clickedAction = true;
        break;
      }
      if (consentUnobserved) continue;
      if (clickedAction) {
        await page.waitForTimeout(350);
        continue;
      }

      const actionLink = page.getByRole('link', {
        name: OIDC_PRIMARY_ACTION_NAME,
      });
      const actionLinkCount = await attributeOidcOperation('approval-observation', () => actionLink.count());
      let clickedActionLink = false;
      for (let index = 0; index < actionLinkCount; index += 1) {
        const candidate = actionLink.nth(index);
        if (!await candidate.isVisible({ timeout: 250 }).catch(() => false)) continue;
        // Same-node checked activation for anchors too: refusal and click are
        // evaluated on the exact node that is activated.
        if (!await attributeOidcOperation('approval-action',
          () => clickNonPasswordOidcAction(candidate, options))) continue;
        recordDiagnostic(`automation-activated link ${safePath(page.url())}`);
        clickedActionLink = true;
        break;
      }
      if (clickedActionLink) {
        await page.waitForTimeout(350);
        continue;
      }

      const submitInput = page.locator('input[type="submit"]').first();
      if (await submitInput.isVisible({ timeout: 250 }).catch(() => false)
        && await submitInput.isEnabled({ timeout: 250 }).catch(() => false)) {
        if (await attributeOidcOperation('approval-action',
          () => clickNonPasswordOidcAction(submitInput, options))) {
          recordDiagnostic(`automation-activated submit-input ${safePath(page.url())}`);
          await page.waitForTimeout(350);
          continue;
        }
      }

      await page.waitForTimeout(350);
    }

    // On the timeout path, compare Chromium's pending asset with an independent
    // HTTP client before fixture teardown removes the evidence. A pending asset
    // is a fact to compare, not proof of the cause of the timeout.
    try {
      const asset = new URL('/app/assets/main.js', options.baseUrl);
      const response = await fetch(asset, { signal: AbortSignal.timeout(3_000), cache: 'no-store' });
      const bytes = (await response.arrayBuffer()).byteLength;
      recordDiagnostic(`independent-asset-probe status=${response.status} bytes=${bytes}`);
    } catch (error) {
      recordDiagnostic(`independent-asset-probe failed=${error instanceof Error ? error.name : 'unknown'}`);
    }
    const visibleText = await page.locator('body').innerText({ timeout: 1_000 })
      .then((value) => value.replace(/\s+/gu, ' ').trim().slice(0, 240))
      .catch(() => '<unavailable>');
    // Read-only context for the timeout error: document identity plus the
    // resource paths the page actually attempted (paths only, no queries). On
    // its own it neither proves that the document committed nor that any
    // particular request stalled.
    type CallbackDebug = {
      params: string[]; storageKeys: string[]; completion: string[];
      readyState: string; visibility: string; resources: string[];
    };
    const callbackDebugFallback: CallbackDebug = {
      params: [], storageKeys: [], completion: [],
      readyState: '<unavailable>', visibility: '<unavailable>', resources: [],
    };
    const callbackDebug = await boundedProbe(page.evaluate((): CallbackDebug => {
      const resources = performance.getEntriesByType('resource').map((entry) => {
        const timing = entry as PerformanceResourceTiming & { responseStatus?: number };
        let target = timing.name;
        try {
          const url = new URL(timing.name);
          target = url.origin === window.location.origin ? url.pathname : url.origin;
        } catch {
          target = '<invalid>';
        }
        return `${timing.initiatorType}:${target}:${Math.round(timing.duration)}ms:${timing.transferSize ?? 0}B:${timing.responseStatus ?? '?'}`;
      });
      return {
        params: [...new URL(window.location.href).searchParams.keys()],
        storageKeys: Object.keys(window.sessionStorage).filter((key) => key.startsWith('xpod.auth.')),
        completion: Object.keys(window.sessionStorage)
          .filter((key) => key.startsWith('xpod.auth.callback.completed.'))
          .map((key) => window.sessionStorage.getItem(key) ?? ''),
        readyState: document.readyState,
        visibility: document.visibilityState,
        resources,
      };
    }).catch(() => callbackDebugFallback), 2_000, callbackDebugFallback);
    throw new OidcApprovalError('login-timeout',
      `Solid OIDC browser login did not finish before timeout; submittedPassword=${submittedPassword}; currentPath=${safePath(page.url())}; trace=${JSON.stringify({
        authorizationRequestSeen: trace.authorizationRequestSeen,
        authCodeChallengeSeen: trace.authCodeChallengeSeen,
        redirectCodeSeen: trace.redirectCodeSeen,
        tokenAuthorizationCodeGrantSeen: trace.tokenAuthorizationCodeGrantSeen,
        tokenCodeVerifierSeen: trace.tokenCodeVerifierSeen,
        callbackPathSeen: trace.callbackPathSeen,
        callbackHasCode: trace.callbackHasCode,
        callbackHasState: trace.callbackHasState,
        callbackTransaction: trace.callbackTransaction,
        authorizationRedirectUris: trace.authorizationRedirectUris.map((value) => {
          try { return safeNetworkPath(new URL(value)); } catch { return '<invalid>'; }
        }),
      })}; params=${callbackDebug.params.join(',')}; storageKeys=${callbackDebug.storageKeys.join(',')}; completion=${callbackDebug.completion.join(',')}; readyState=${callbackDebug.readyState}; visibility=${callbackDebug.visibility}; resources=${callbackDebug.resources.map(entry => entry.replace(/\/\.account\/interaction\/[^/:]+/gu, '/.account')).slice(-24).join(' || ')}; browserErrors=${browserErrors.join(' | ')}; network=${networkDiagnostics.join(' || ')}; visibleText=${visibleText}`,
    );
  } finally {
    page.off('request', observeRequest);
    page.off('response', observeResponse);
    page.off('requestfailed', observeRequestFailed);
    page.off('framenavigated', observeNavigation);
    page.off('console', observeConsole);
    page.off('pageerror', observePageError);
  }
}

async function isSettingsWorkspaceReady(page: Page, baseOrigin: string): Promise<boolean> {
  try {
    const url = new URL(page.url());
    if (url.origin !== baseOrigin || !url.pathname.startsWith('/settings')) return false;
    const workspaceVisible = await page
      .locator('[data-workspace-layout]')
      .first()
      .isVisible({ timeout: 250 });
    if (!workspaceVisible) return false;
    // The shared login view intentionally renders inside the same workspace
    // shell and the Provider navigation stays visible beside it. Only the
    // authenticated detail region proves that OIDC returned a usable session.
    // In stack/mobile mode that region is mounted in the hidden main pane until
    // a Provider is selected, so attachment—not visibility—is the contract.
    return await page.locator('[data-testid="workspace-main-pane"] section[role="region"]').first()
      .count() > 0;
  } catch {
    return false;
  }
}

/** Normalize only assertions/diagnostics; real requests retain their interaction scope. */
export function normalizeAccountPath(pathname: string): string {
  return pathname.replace(/^\/\.account\/interaction\/[^/]+(?=\/)/u, '/.account');
}

/** Identity of the current approval document for per-document UI state. Only
 * origin and pathname are kept, so no query value (potentially a secret) is
 * ever retained. */
function accountDocumentKey(rawUrl: string): string {
  try {
    const url = new URL(rawUrl);
    return `${url.origin}${url.pathname}`;
  } catch {
    return rawUrl;
  }
}

function safePath(rawUrl: string): string {
  try {
    const url = new URL(rawUrl);
    return `${normalizeAccountPath(url.pathname)}${url.search ? '?…' : ''}`;
  } catch {
    return '<unknown>';
  }
}

function isDiagnosticPath(pathname: string): boolean {
  pathname = normalizeAccountPath(pathname);
  return pathname === '/.account/'
    || pathname.startsWith('/.account/oidc/')
    || pathname.includes('/account/bindings')
    || pathname === '/auth/callback'
    || pathname.endsWith('/authorize')
    || pathname.endsWith('/token');
}

function safeNetworkPath(url: URL): string {
  const keys = [...url.searchParams.keys()].sort();
  const normalized = normalizeAccountPath(url.pathname);
  const scope = normalized === url.pathname ? '' : '[interaction]';
  return `${normalized}${scope}${keys.length > 0 ? `?keys=${keys.join(',')}` : ''}`;
}

async function readActiveCallbackTransaction(page: Page): Promise<string | undefined> {
  return await page.evaluate(() => window.sessionStorage.getItem('xpod.auth.transaction.v1.active') ?? undefined)
    .catch(() => undefined);
}
