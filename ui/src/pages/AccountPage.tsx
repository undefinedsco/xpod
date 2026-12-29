import { accountInteractionBase, scopeAccountUrl } from '../utils/account-interaction-url';
import { consumeReturnTo, getReturnToFromLocation, persistReturnTo } from '../utils/returnTo';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useLocation, useNavigate, Link } from 'react-router-dom';
import type { StorageBinding } from '@undefineds.co/solid-sdk';
import { LogOut, Key, Copy, Check, ChevronDown, Info, AlertCircle, X } from 'lucide-react';
import {
  useAuth,
  type Controls,
  type SanitizedAccountIdentity,
} from '../context/AuthContextValue';
import {
  clearStoredProvisionCode,
  getStoredProvisionCode,
} from '../utils/pod';
import { clearAccountSessionToken, storedAccountTokenHeaders } from '../utils/account-session';
import { resolveHostedAccountControlUrl, resolveSameOriginAccountControlUrl } from '../utils/account-control-url';
import {
  currentStorageScope,
  dedupeScopedEntries,
  lookupProvisionScopedWebIds,
  scopedEntriesFromPods,
  storageModeFor,
  storageUrlBelongsToRoot,
  type ScopedWebIdEntry,
  type StorageMode,
} from '../utils/storage-scope';
import {
  resolveXpodAccountPageLocale,
  xpodAccountDashboardCopy,
  xpodFirstPodErrors,
} from '../auth/xpod-account-copy';
import { fetchAccountStorageBindings } from '../auth/account-storage-bindings';
import { CreatePodForm } from '../auth/CreatePodForm';
import { getXpodAuthSurfaceHost } from '../auth/xpod-auth-surface-host';
import {
  createAccountClientCredentialsCapability,
  listAccountClientCredentials,
} from '../auth/account-client-credentials';
import {
  ConsentResumeBanner,
  CredentialSection,
  IdpChrome,
  Input,
  Button,
  ConfirmationDialog,
  WebIdSection,
  resolvePodSignInCopy,
  webIdShortName,
  type CredentialEntry,
  type StorageLocation,
  type UnlinkedPodEntry,
  type WebIdEntry,
} from '@undefineds.co/shared-ui';
import { fetchOidcCancelRedirectLocation, resolveOidcCancelUrl } from './ConsentPage.utils';
import {
  clearConsentContinuation,
  clearManagementContinuation,
  currentInteractionScope,
  resolveAuthoritativeAccountId,
  saveConsentContinuation,
  saveManagementContinuation,
} from '../utils/safe-continuation';

interface PodView {
  id: string;
  resourceUrl?: string;
  deletionUrl?: string;
  authorizationUrl?: string;
  name?: string;
  storageMode?: StorageMode;
}

interface AccountPodResponse {
  pods?: Record<string, string>;
  podDeletionControls?: Record<string, string>;
  podDeletionAuthorizationControls?: Record<string, string>;
  storageRoot?: unknown;
}

interface AccountWebIdResponse {
  webIdLinks?: Record<string, string>;
}

interface CredentialView {
  id: string;
  /** The authenticated CSS detail URL, which is the resource a DELETE targets. */
  resourceUrl: string;
  webId: string;
}

type RemovalAction =
  | { kind: 'pod'; target: PodView }
  | { kind: 'credential'; target: CredentialView };

type PendingRemoval = RemovalAction & { assertAccount?: () => void };

function derivePodName(storageUrl: string): string | undefined {
  try {
    const url = new URL(storageUrl);
    const segments = url.pathname.split('/').filter(Boolean);
    return segments[segments.length - 1];
  } catch {
    return undefined;
  }
}

function normalizePods(json: AccountPodResponse | undefined): PodView[] {
  const pods = json?.pods;
  if (!pods || typeof pods !== 'object') {
    return [];
  }

  return Object.entries(pods).map(([storageUrl, resourceUrl]) => ({
    id: storageUrl,
    resourceUrl,
    deletionUrl: typeof json?.podDeletionControls?.[storageUrl] === 'string' ? json.podDeletionControls[storageUrl] : undefined,
    authorizationUrl: typeof json?.podDeletionAuthorizationControls?.[storageUrl] === 'string' ? json.podDeletionAuthorizationControls[storageUrl] : undefined,
    name: derivePodName(storageUrl),
  }));
}

function podsFromScopedEntries(entries: ScopedWebIdEntry[]): PodView[] {
  const seen = new Set<string>();
  const pods: PodView[] = [];
  for (const entry of entries) {
    if (seen.has(entry.storageUrl)) {
      continue;
    }
    seen.add(entry.storageUrl);
    pods.push({
      id: entry.storageUrl,
      name: derivePodName(entry.storageUrl),
      storageMode: entry.storageMode ?? storageModeFor(entry.webId, entry.storageUrl),
    });
  }
  return pods;
}

/** Merge bindings with separately advertised owner-management and deletion controls. */
function mergePodsByStorageUrl(existing: PodView[], incoming: PodView[]): PodView[] {
  const byId = new Map(existing.map((pod) => [pod.id, pod] as const));
  for (const pod of incoming) {
    const current = byId.get(pod.id);
    if (!current) {
      byId.set(pod.id, pod);
      continue;
    }
    byId.set(pod.id, {
      ...current,
      resourceUrl: pod.resourceUrl ?? current.resourceUrl,
      deletionUrl: pod.deletionUrl ?? current.deletionUrl,
      authorizationUrl: pod.authorizationUrl ?? current.authorizationUrl,
      name: current.name ?? pod.name,
      storageMode: current.storageMode ?? pod.storageMode,
    });
  }
  return Array.from(byId.values());
}

/** Scope filtering must retain both inventory capabilities for the same storage URL. */
function attachInventoryManagement(pod: PodView, inventory: PodView[]): PodView {
  const match = inventory.find((candidate) => candidate.id === pod.id);
  return match ? { ...pod, resourceUrl: match.resourceUrl, deletionUrl: match.deletionUrl, authorizationUrl: match.authorizationUrl } : pod;
}

function localProvisionError(value: unknown, fallback: string): string {
  const message = value instanceof Error ? value.message : '';
  if (
    message === 'fetch failed'
    || message.includes('Failed to fetch')
    || message.includes('Cloud storage is not ready')
    || message.includes('provision_refresh_failed')
    || message.includes('provision_refresh_unavailable')
  ) {
    return xpodFirstPodErrors.cloudRouteUnavailable;
  }
  return fallback;
}

function accountActionError(value: unknown, fallback: string): string {
  const message = value instanceof Error ? value.message : '';
  if (message.startsWith('Pod name is already taken.')) {
    return message;
  }
  return fallback;
}

async function responseError(response: Response, fallback: string): Promise<string> {
  const body = await response.json().catch(() => ({})) as { message?: unknown };
  return accountActionError(
    typeof body.message === 'string' ? new Error(body.message) : undefined,
    fallback,
  );
}

const cardClass = 'bg-card border border-border rounded-xl shadow-sm';
const labelClass = 'block text-sm text-muted-foreground mb-1';
const primaryButtonClass = 'bg-primary hover:bg-primary/90 text-primary-foreground transition-colors disabled:opacity-50';
const quietButtonClass = 'text-muted-foreground hover:text-foreground hover:bg-muted rounded-lg transition-colors';
const inputClass = 'bg-background border border-input rounded-lg text-sm text-foreground focus:border-primary focus:outline-none';
const copyButtonClass = 'p-1.5 text-muted-foreground hover:text-foreground hover:bg-muted rounded transition-colors shrink-0';

// Stable empty values: a session change must render as "not loaded yet", never as
// the previous Account's inventory, so a reset replaces the arrays instead of
// mutating them and React can compare them by identity.
const EMPTY_WEB_IDS: readonly string[] = [];
const EMPTY_PODS: readonly PodView[] = [];
const EMPTY_BINDINGS: readonly StorageBinding[] = [];
const EMPTY_CREDENTIALS: readonly CredentialView[] = [];

/** Ask the Account session capability whether the captured session is still current. */
function accountCapabilityIsCurrent(assertAccount: (() => void) | undefined): boolean {
  if (!assertAccount) return true;
  try {
    assertAccount();
    return true;
  } catch {
    return false;
  }
}

/**
 * The Account this page answers.
 *
 * The authority, the authoritative Account id and the interaction scope identify
 * one session; the advertised control strings are part of the key because a
 * transient disagreement between evidence sources must not read as "the same
 * Account". Control URLs alone are not enough: `scopeAccountUrl` can make two
 * different interactions resolve to the same final URL.
 */
function accountSessionScopeKey(
  controls: Controls | null,
  idpIndex: string,
  identity: SanitizedAccountIdentity | undefined,
): string {
  return JSON.stringify([
    idpIndex,
    currentInteractionScope() ?? null,
    resolveAuthoritativeAccountId(controls, identity) ?? null,
    controls?.account?.id ?? null,
    controls?.account?.logout ?? null,
    controls?.account?.clientCredentials ?? null,
    controls?.account?.bindings ?? null,
    controls?.account?.pod ?? null,
    controls?.account?.webId ?? null,
    identity?.id ?? null,
    identity?.webId ?? null,
  ]);
}

/** A read bound to one session and ordered against the other reads of that session. */
interface AccountReadCapture {
  generation: number;
  scopeKey: string;
  read: number;
  /** Proves the token and transport behind the read are still the bound ones. */
  assertAccount?: () => void;
}

/**
 * Everything one Account read may publish.
 *
 * `generation` names the session and `read` orders reads inside it, so a slower
 * earlier read can never commit over a newer one. Keeping the inventory in one
 * value means a session change replaces all of it at once instead of clearing
 * state piece by piece after the previous Account was already on screen.
 */
interface AccountView {
  scopeKey: string;
  generation: number;
  read: number;
  webIds: readonly string[];
  pods: readonly PodView[];
  bindings: readonly StorageBinding[];
  credentials: readonly CredentialView[];
  credentialsError: string | null;
  /** A page-level failure to report, unless an action error is showing. */
  loadError: string | null;
  /**
   * The inventory could not be read at all. The sections that would otherwise
   * say "no WebIDs" or "no credentials" stay hidden: an empty list is a claim
   * this page cannot make when the read failed.
   */
  inventoryUnknown: boolean;
  /** Whether the advertised storage root already hosts one of this Account's Pods. */
  hasCurrentPod: boolean;
}

/**
 * Control URLs resolved for exactly one session.
 *
 * `resolved` separates "this Account advertises nothing" from "the advertisement
 * has not been read yet": without it the first render would publish an empty
 * inventory that the page would then have to retract.
 */
interface AccountControlUrls {
  scopeKey: string;
  resolved: boolean;
  webId?: string;
  pod?: string;
  bindings?: string;
  clientCredentials?: string;
  logout?: string;
}

function sameControlUrls(left: AccountControlUrls, right: AccountControlUrls): boolean {
  return left.scopeKey === right.scopeKey
    && left.webId === right.webId
    && left.pod === right.pod
    && left.bindings === right.bindings
    && left.clientCredentials === right.clientCredentials
    && left.logout === right.logout;
}

function isHttpAddress(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  try {
    const url = new URL(value);
    return url.protocol === 'http:' || url.protocol === 'https:';
  } catch {
    return false;
  }
}

function emptyAccountView(scopeKey: string, generation: number, read: number): AccountView {
  return {
    scopeKey,
    generation,
    read,
    webIds: EMPTY_WEB_IDS,
    pods: EMPTY_PODS,
    bindings: EMPTY_BINDINGS,
    credentials: EMPTY_CREDENTIALS,
    credentialsError: null,
    loadError: null,
    inventoryUnknown: true,
    hasCurrentPod: false,
  };
}

export function AccountPage({ locale }: { locale?: string } = {}) {
  const { bindAccountCapability, controls, refetchControls, hasOidcPending, idpIndex, identity } = useAuth();
  const accountLocale = resolveXpodAccountPageLocale(locale);
  const copy = xpodAccountDashboardCopy(accountLocale);
  const navigate = useNavigate();
  const location = useLocation();
  const inInteraction = accountInteractionBase(location.pathname) !== '/.account';
  useEffect(() => {
    if (inInteraction) return;
    const queryReturnTo = getReturnToFromLocation(location.search);
    if (queryReturnTo) persistReturnTo(queryReturnTo);
  }, [inInteraction, location.search]);
  /**
   * The current Account session, derived during render.
   *
   * A session change must not leave the previous Account's inventory or error on
   * screen even for one frame, so the reset happens in the render that first sees
   * the new key rather than in an effect that runs after it was committed.
   */
  const scopeKey = accountSessionScopeKey(controls, idpIndex, identity);
  const [session, setSession] = useState(() => ({ scopeKey, generation: 0, view: emptyAccountView(scopeKey, 0, 0) }));
  const resetSession = useMemo(() => {
    // Only ever used by the render that first sees a new scope key.
    const generation = session.scopeKey === scopeKey ? session.generation : session.generation + 1;
    return { scopeKey, generation, view: emptyAccountView(scopeKey, generation, 0) };
  }, [scopeKey, session.generation, session.scopeKey]);
  const current = session.scopeKey === scopeKey ? session : resetSession;
  if (current !== session) setSession(current);
  const { generation, view } = current;
  const { webIds, pods, bindings, credentials, credentialsError, inventoryUnknown, hasCurrentPod } = view;
  const [isLoading, setIsLoading] = useState(false);
  const [showCreatePod, setShowCreatePod] = useState(false);
  const [podCreated, setPodCreated] = useState(false);
  const [createPodScopeKey, setCreatePodScopeKey] = useState(scopeKey);
  if (createPodScopeKey !== scopeKey) {
    setCreatePodScopeKey(scopeKey);
    setShowCreatePod(false);
    setPodCreated(false);
  }
  const [newCredential, setNewCredential] = useState<{ id: string; secret: string } | null>(null);
  const [showCreateCredential, setShowCreateCredential] = useState(false);
  const [credentialWebId, setCredentialWebId] = useState('');
  const [credentialName, setCredentialName] = useState('');
  const [copiedField, setCopiedField] = useState<string | null>(null);
  const [showWebIdDropdown, setShowWebIdDropdown] = useState(false);
  const [accountError, setAccountError] = useState<string | null>(null);
  const [pendingRemoval, setPendingRemoval] = useState<PendingRemoval | null>(null);
  const [removalError, setRemovalError] = useState<string | null>(null);
  const [removalPending, setRemovalPending] = useState(false);
  const removalPendingRef = useRef(false);
  const dropdownRef = useRef<HTMLDivElement>(null);
  const passwordForgotUrl = resolveSameOriginAccountControlUrl(controls?.password?.forgot)
    ?? scopeAccountUrl('/.account/login/password/forgot/');

  // Store-previous-render: async work compares the generation it started under
  // with the one currently in flight. Keeping the refs in step within the same
  // commit means a read that was already past its last await when the Account
  // changed still sees the switch, and a read kicked off from a stale closure
  // can tell that the session it was meant for is gone.
  const generationRef = useRef(generation);
  const scopeKeyRef = useRef(scopeKey);
  useLayoutEffect(() => {
    generationRef.current = generation;
    scopeKeyRef.current = scopeKey;
  }, [generation, scopeKey]);
  // Read ordering lives in a ref so reads started from an event handler and from
  // an effect can never both believe they are the newest.
  const latestReadRef = useRef(0);

  useEffect(() => {
    let active = true;
    queueMicrotask(() => {
      if (!active) return;
      setPendingRemoval(null);
      setRemovalError(null);
    });
    return () => { active = false; };
  }, [scopeKey]);

  /**
   * Resolve this session's control URLs.
   *
   * The closure proves the session (token and transport) that started the
   * resolution; a resolution that finishes after a switch must not publish its
   * URLs, because the next read would otherwise address the previous Account's
   * authority through them.
   */
  const [controlUrls, setControlUrls] = useState<AccountControlUrls>(() => ({ scopeKey, resolved: false }));
  // Memoised so the reset object keeps one identity per session: the read effect
  // depends on it, and a fresh object on every render would restart the read.
  const resetControlUrls = useMemo<AccountControlUrls>(() => ({ scopeKey, resolved: false }), [scopeKey]);
  const resolvedControlUrls = controlUrls.scopeKey === scopeKey ? controlUrls : resetControlUrls;
  if (resolvedControlUrls !== controlUrls) setControlUrls(resolvedControlUrls);

  useEffect(() => {
    const assertAccount = bindAccountCapability?.();
    let active = true;
    void Promise.all([
      resolveHostedAccountControlUrl(controls?.account?.webId, fetch, idpIndex),
      resolveHostedAccountControlUrl(controls?.account?.pod, fetch, idpIndex),
      resolveHostedAccountControlUrl(controls?.account?.bindings, fetch, idpIndex),
      resolveHostedAccountControlUrl(controls?.account?.clientCredentials, fetch, idpIndex),
      resolveHostedAccountControlUrl(controls?.account?.logout, fetch, idpIndex),
    ]).then(([webId, pod, bindings, clientCredentials, logout]) => {
      if (!active
        || generation !== generationRef.current
        || scopeKey !== scopeKeyRef.current
        || !accountCapabilityIsCurrent(assertAccount)) return;
      const next = { scopeKey, resolved: true, webId, pod, bindings, clientCredentials, logout };
      // Re-resolving the same advertisement must not restart the read: Auth
      // Providers legitimately hand out a fresh `controls` object per update.
      setControlUrls((previous) => (previous.scopeKey === scopeKey && sameControlUrls(previous, next)
        ? previous : next));
    });
    return () => {
      active = false;
    };
  }, [bindAccountCapability, controls, generation, idpIndex, scopeKey]);

  // Close dropdown when clicking outside
  useEffect(() => {
    const handleClickOutside = (event: MouseEvent) => {
      if (dropdownRef.current && !dropdownRef.current.contains(event.target as Node)) {
        setShowWebIdDropdown(false);
      }
    };
    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, []);

  const handleManagePods = useCallback(() => {
    // Daily management entry. Only a genuinely pending authorization — both the
    // scoped route and the provider's own pending flag — carries the consent task
    // so the heavy page can offer the way back. A daily visit (or a bare
    // interaction-shaped URL with no pending authorization) stores only the
    // Account return address and must never fabricate an authorization task.
    const accountId = resolveAuthoritativeAccountId(controls, identity);
    const interaction = currentInteractionScope();
    if (accountId && interaction && hasOidcPending) {
      // This entry came from the authorization flow: that is the active intent,
      // so drop any daily-management context instead of letting the heavy page
      // offer two contradictory returns.
      clearManagementContinuation();
      saveConsentContinuation({ accountId, interaction, returnTo: `${interaction}/oidc/consent/` });
    } else if (accountId) {
      // A daily visit is the active intent. Any leftover consent record from an
      // earlier flow for this same Account must not override it on the heavy
      // page, which would send the user "back to authorization" they are not in.
      clearConsentContinuation();
      saveManagementContinuation({ accountId, returnTo: scopeAccountUrl('/.account/account/') });
    } else {
      // No authoritative Account id: never let a stale task from a previous
      // session ride along into the management page.
      clearConsentContinuation();
      clearManagementContinuation();
    }
    window.location.href = '/settings/pod';
  }, [controls, hasOidcPending, identity]);

  const copyToClipboard = async (text: string, field: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedField(field);
      setTimeout(() => setCopiedField(null), 2000);
    } catch {
      // fallback
    }
  };

  /**
   * Publish one read, but only if it still answers the session it started in and
   * is the newest read of that session. A read that lost either race is dropped
   * whole: half of an older Account's inventory must never merge into the
   * current one.
   */
  const publishAccountView = useCallback((
    capture: AccountReadCapture,
    change: (view: AccountView) => AccountView,
  ) => {
    if (capture.generation !== generationRef.current
      || capture.read !== latestReadRef.current
      || !accountCapabilityIsCurrent(capture.assertAccount)) return;
    setSession((previous) => (previous.generation === capture.generation
      ? { ...previous, view: change(previous.view) }
      : previous));
  }, []);

  const fetchData = useCallback(async (capture: AccountReadCapture, urls: AccountControlUrls) => {
    try {
      // The Cloud Account UI is not a Local Xpod host and must not probe its
      // own origin for `/provision/status`. A signed code arriving from the
      // Local Xpod remains enough to scope this account view.
      // Listing durable bindings is not a creation operation. An expired
      // creation hint must not block the CSS Account bindings endpoint.
      const provisionCode = getStoredProvisionCode();
      const scope = currentStorageScope(window.location.origin, provisionCode);
      let scopedLookupError: string | null = null;
      let nextBindings: readonly StorageBinding[] = EMPTY_BINDINGS;
      let allWebIds: string[] = [];
      let allPods: PodView[] = [];
      let scopedEntries: ScopedWebIdEntry[] = [];
      let podStorageRoot: unknown;
      let rawPodUrls: string[] = [];
      if (urls.bindings) {
        const bindings = await fetchAccountStorageBindings({
          controls: { account: { bindings: urls.bindings } },
          origin: window.location.origin,
          trustedAccountIndex: idpIndex,
        });
        nextBindings = bindings;
        allWebIds = bindings.map((entry) => entry.webId);
        allPods = podsFromScopedEntries(bindings.map((entry) => ({
          webId: entry.webId,
          storageUrl: entry.storageUrl,
          storageMode: storageModeFor(entry.webId, entry.storageUrl),
        })));
      }
      if (urls.webId) {
        const res = await fetch(scopeAccountUrl(urls.webId), { headers: storedAccountTokenHeaders(), credentials: 'include' });
        if (res.ok) {
          const json = await res.json() as AccountWebIdResponse;
          const links = json.webIdLinks || {};
          allWebIds = Array.from(new Set([...allWebIds, ...Object.keys(links)]));
        }
      }

      if (urls.pod) {
        const res = await fetch(scopeAccountUrl(urls.pod), { headers: storedAccountTokenHeaders(), credentials: 'include' });
        if (res.ok) {
          const json = await res.json() as AccountPodResponse;
          podStorageRoot = json.storageRoot;
          rawPodUrls = json.pods && typeof json.pods === 'object' ? Object.keys(json.pods) : [];
          allPods = mergePodsByStorageUrl(allPods, normalizePods(json));
        }
      }

      if (scope) {
        if (scope.serviceToken) {
          try {
            scopedEntries = await lookupProvisionScopedWebIds(fetch, allWebIds, scope);
          } catch (error) {
            // Account identity and Local Pod reachability are independent.
            // Keep the Cloud-owned WebID visible when this device is offline
            // instead of collapsing the entire account page into an error.
            scopedEntries = [];
            scopedLookupError = localProvisionError(error, xpodFirstPodErrors.checkFailed);
          }
        } else {
          scopedEntries = scopedEntriesFromPods(allWebIds, allPods.map((pod) => pod.id), scope);
        }
      }
      scopedEntries = dedupeScopedEntries(scopedEntries);
      // Identity is Cloud-owned. A local provision scope only filters storage,
      // not the user's WebID. Hiding Cloud WebIDs made this page look like a
      // stuck sync when this device simply has no Pod yet.
      const nextWebIds = allWebIds;
      const nextPods = scope?.serviceToken
        ? podsFromScopedEntries(scopedEntries).map((pod) => attachInventoryManagement(pod, allPods))
        : scope
          ? allPods
          .filter((pod) => storageUrlBelongsToRoot(pod.id, scope?.root))
          .map((pod) => ({
            ...pod,
            storageMode: scopedEntries.find((entry) => storageUrlBelongsToRoot(pod.id, entry.storageUrl))?.storageMode,
          }))
          : allPods;

      // The inventory above and the credential listing below are separate
      // reads; the inventory's success must not be published while the
      // credentials are still unresolved, or the page would flash "no
      // credentials" for an Account that has them. A credential failure is
      // reported in its own section instead of discarding a valid WebID/Pod
      // inventory.
      let nextCredentials: readonly CredentialView[] = EMPTY_CREDENTIALS;
      let nextCredentialsError: string | null = null;
      if (urls.clientCredentials) {
        try {
          // The shared reader resolves each advertised detail URL under the
          // captured Account issuer, so the collection label is never mistaken
          // for the resource and no auth follows an unrelated origin.
          const listed = await listAccountClientCredentials({
            collection: urls.clientCredentials,
            accountIndex: idpIndex,
            assertCurrent: () => {
              if (capture.generation !== generationRef.current
                || capture.scopeKey !== scopeKeyRef.current) {
                throw new Error('xpod-account-session-changed');
              }
              capture.assertAccount?.();
            },
          });
          // The client-credential collection is already scoped by the
          // authenticated Account. The WebID inventory is a separate resource
          // and can be incomplete (a failed WebID request, a local provision
          // scope, or an Account that owns several WebIDs), so it must never
          // hide credentials the Account actually owns.
          nextCredentials = listed.credentials.map((credential) => ({
            id: credential.clientId,
            resourceUrl: credential.resource,
            webId: credential.webId,
          }));
          // A 200 detail that cannot prove the collection label's owner is
          // malformed data, not an empty Account. Do not present the remaining
          // rows as the authoritative inventory; surface the dedicated error.
          if (listed.unverified > 0) nextCredentialsError = copy.credentialsLoadFailed;
        } catch {
          // A switched session is not a credential failure: publish nothing for
          // the old read instead of showing its error on the new Account.
          if (capture.generation !== generationRef.current
            || capture.scopeKey !== scopeKeyRef.current
            || !accountCapabilityIsCurrent(capture.assertAccount)) return;
          // A failed listing is not proof that the Account has no credentials.
          nextCredentialsError = copy.credentialsLoadFailed;
        }
      }

      const podStorageRootUrl = isHttpAddress(podStorageRoot) ? podStorageRoot : undefined;
      const hasCurrentPod = podStorageRootUrl !== undefined
        && rawPodUrls.some((podUrl) => storageUrlBelongsToRoot(podUrl, podStorageRootUrl));

      publishAccountView(capture, () => ({
        scopeKey: capture.scopeKey,
        generation: capture.generation,
        read: capture.read,
        webIds: nextWebIds,
        pods: nextPods,
        bindings: nextBindings,
        credentials: nextCredentials,
        credentialsError: nextCredentialsError,
        loadError: scopedLookupError,
        inventoryUnknown: false,
        hasCurrentPod,
      }));
    } catch (err) {
      console.error('Failed to fetch account data:', err);
      // The read failed as a whole, so nothing is known about this Account's
      // inventory. The view is emptied and the failure is reported once; the
      // sections that would otherwise claim "none" are not rendered while this
      // error stands.
      publishAccountView(capture, (view) => ({
        ...view,
        webIds: EMPTY_WEB_IDS,
        pods: EMPTY_PODS,
        bindings: EMPTY_BINDINGS,
        credentials: EMPTY_CREDENTIALS,
        credentialsError: null,
        loadError: accountActionError(err, '无法加载账号信息，请重试。'),
        inventoryUnknown: true,
        hasCurrentPod: false,
      }));
    }
  }, [copy.credentialsLoadFailed, idpIndex, publishAccountView]);

  /**
   * Start one read of the current session, ordered against every other read.
   *
   * The capability closure is bound here, at kickoff, so a logout or account
   * switch that happens while the request is in flight is visible to the read
   * after its last await instead of only cancelling the effect that started it.
   */
  const startRead = useCallback((urls: AccountControlUrls) => {
    // A kickoff can be deferred past the commit that superseded it. The scope key
    // is part of the check because a switch always produces a new one, while the
    // generation alone would let a stale closure read the new session's URLs.
    if (!urls.resolved || urls.scopeKey !== scopeKeyRef.current) return;
    const capture: AccountReadCapture = {
      generation: generationRef.current,
      scopeKey: urls.scopeKey,
      read: latestReadRef.current + 1,
      assertAccount: bindAccountCapability?.(),
    };
    latestReadRef.current = capture.read;
    void fetchData(capture, urls);
  }, [bindAccountCapability, fetchData]);

  const reloadAccount = useCallback(() => startRead(resolvedControlUrls), [resolvedControlUrls, startRead]);

  useEffect(() => {
    // Deferred one microtask so a superseded kickoff never starts a request it
    // would immediately have to discard; `startRead` re-checks the session.
    void Promise.resolve().then(() => startRead(resolvedControlUrls));
  }, [resolvedControlUrls, startRead]);

  // One alert slot, two sources: an action that just failed is what the user
  // needs to read first, while a read failure stays visible until dismissed or
  // replaced by a successful read of the same session.
  const pageError = accountError ?? view.loadError;
  const dismissPageError = useCallback(() => {
    setAccountError(null);
    if (view.loadError === null) return;
    setSession((previous) => (previous.generation === generation
      ? { ...previous, view: { ...previous.view, loadError: null } }
      : previous));
    // Dismissing a failed read must not strand the page with its sections
    // hidden, so the dismissal is also the retry.
    void reloadAccount();
  }, [generation, reloadAccount, view.loadError]);
  // An unread inventory shows no section that would claim the Account is empty.
  const showInventory = !inventoryUnknown;

  const handleLogout = async () => {
    clearConsentContinuation();
    clearManagementContinuation();
    if (!resolvedControlUrls.logout) return;
    setIsLoading(true);
    setAccountError(null);
    try {
      const res = await fetch(scopeAccountUrl(resolvedControlUrls.logout), {
        method: 'POST',
        headers: storedAccountTokenHeaders(),
        credentials: 'include',
      });
      if (res.ok) {
        clearStoredProvisionCode();
        clearAccountSessionToken();
        await refetchControls();
        navigate(scopeAccountUrl('/.account/'));
      } else {
        setAccountError('退出登录失败，请重试。');
      }
    } catch (err: unknown) {
      setAccountError(accountActionError(err, '退出登录失败，请重试。'));
    } finally {
      setIsLoading(false);
    }
  };


  const openRemoval = (action: RemovalAction) => {
    if (isLoading || removalPendingRef.current) return;
    setAccountError(null);
    setRemovalError(null);
    setPendingRemoval({ ...action, assertAccount: bindAccountCapability?.() });
  };

  const confirmRemoval = async () => {
    if (!pendingRemoval || removalPendingRef.current) return;
    const action = pendingRemoval;
    const fallback = action.kind === 'pod' ? copy.deletePodFailed : copy.revokeCredentialFailed;
    removalPendingRef.current = true;
    setRemovalPending(true);
    setIsLoading(true);
    setRemovalError(null);
    try {
      action.assertAccount?.();
      if (action.kind === 'credential') {
        // Revoke through the same shared Account capability the applet uses:
        // it re-reads the advertised detail URL, verifies the exact id/WebID,
        // and only then DELETEs, without following redirects.
        if (!resolvedControlUrls.clientCredentials) throw new Error('xpod-account-session-changed');
        const capability = createAccountClientCredentialsCapability({
          collection: resolvedControlUrls.clientCredentials,
          accountIndex: idpIndex,
          assertCurrent: () => {
            action.assertAccount?.();
            if (generation !== generationRef.current || scopeKey !== scopeKeyRef.current) {
              throw new Error('xpod-account-session-changed');
            }
          },
        });
        await capability.revoke({
          clientId: action.target.id,
          resource: action.target.resourceUrl,
          webId: action.target.webId,
        });
        action.assertAccount?.();
        await reloadAccount();
        action.assertAccount?.();
        setPendingRemoval(null);
        return;
      }
      const resourceUrl = await resolveHostedAccountControlUrl(action.target.deletionUrl, fetch, idpIndex);
      action.assertAccount?.();
      if (!resourceUrl) throw new Error('xpod-account-session-changed');
      const res = await fetch(scopeAccountUrl(resourceUrl), {
        method: 'DELETE', headers: storedAccountTokenHeaders(), credentials: 'include',
      });
      action.assertAccount?.();
      if (res.ok) {
        await reloadAccount();
        action.assertAccount?.();
        setPendingRemoval(null);
      } else {
        const body = await res.json().catch(() => ({})) as { message?: unknown; code?: unknown };
        const code = typeof body.code === 'string' ? body.code : body.message;
        const errors: Record<string, string> = {
          POD_DELETE_NODE_UNAVAILABLE: copy.deletePodNodeUnavailable,
          POD_DELETE_NODE_FAILED: copy.deletePodNodeFailed,
          POD_DELETE_NOT_ACKNOWLEDGED: copy.deletePodNotAcknowledged,
          POD_DELETE_UNSUPPORTED_PROVIDER: copy.deletePodUnsupported,
        };
        setRemovalError(action.kind === 'pod' && typeof code === 'string' && Object.prototype.hasOwnProperty.call(errors, code)
          ? errors[code] : fallback);
      }
    } catch (err: unknown) {
      setRemovalError(err instanceof Error && err.message === 'xpod-account-session-changed'
        ? copy.actionUnavailable : accountActionError(err, fallback));
    } finally {
      removalPendingRef.current = false;
      setRemovalPending(false);
      setIsLoading(false);
    }
  };

  const beginDeletionAuthorization = async (pod: PodView | undefined) => {
    if (!pod?.authorizationUrl || removalPendingRef.current) return;
    const assertAccount = bindAccountCapability?.();
    removalPendingRef.current = true;
    setIsLoading(true);
    setAccountError(null);
    try {
      assertAccount?.();
      const control = await resolveHostedAccountControlUrl(pod.authorizationUrl, fetch, idpIndex);
      assertAccount?.();
      if (!control) throw new Error('invalid-control');
      const response = await fetch(scopeAccountUrl(control), {
        method: 'POST', credentials: 'include', redirect: 'error',
        headers: storedAccountTokenHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ action: 'requestDeletionAuthorization' }),
      });
      const body = await response.json();
      assertAccount?.();
      if (!response.ok) throw new Error('authorization-failed');
      const request = body.deletionAuthorization;
      const target = new URL(request.localManagementUrl);
      if (!['http:', 'https:'].includes(target.protocol) || target.username || target.password || target.hash
        || target.origin !== new URL(pod.id).origin || !target.pathname.endsWith('/settings/pod')
        || typeof request.challenge !== 'string' || !request.challenge || typeof request.podName !== 'string'
        || target.searchParams.get('deletionAuthorization') !== request.challenge
        || target.searchParams.get('podName') !== request.podName || !(request.expiresAt > Date.now())) {
        throw new Error('invalid-target');
      }
      window.location.assign(target.href);
    } catch {
      setAccountError(copy.enablePodDeletionFailed);
    } finally {
      removalPendingRef.current = false;
      setIsLoading(false);
    }
  };

  const handleCreateCredential = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!resolvedControlUrls.clientCredentials || !credentialWebId || !credentialName.trim()) return;
    setIsLoading(true);
    setAccountError(null);
    try {
      const res = await fetch(scopeAccountUrl(resolvedControlUrls.clientCredentials), {
        method: 'POST',
        headers: storedAccountTokenHeaders({ 'Content-Type': 'application/json', Accept: 'application/json' }, idpIndex),
        credentials: 'include',
        redirect: 'error',
        body: JSON.stringify({ name: credentialName.trim(), webId: credentialWebId }),
      });
      if (res.ok) {
        const json = await res.json();
        setNewCredential({ id: json.id, secret: json.secret });
        setShowCreateCredential(false);
        setCredentialWebId('');
        setCredentialName('');
        await reloadAccount();
      } else {
        setAccountError(await responseError(res, '无法创建客户端凭据，请重试。'));
      }
    } catch (err: unknown) {
      setAccountError(accountActionError(err, '无法创建客户端凭据，请重试。'));
    } finally {
      setIsLoading(false);
    }
  };

  const openCreateCredential = () => {
    if (webIds.length === 0) {
      setAccountError('请先创建存储空间，再创建客户端凭据。');
      return;
    }
    setCredentialWebId(webIds[0]);
    setCredentialName('');
    setShowCreateCredential(true);
  };

  const signInCopy = resolvePodSignInCopy(accountLocale);
  const pendingInteraction = currentInteractionScope();
  // Remember when a genuinely live OIDC interaction was observed for this
  // session so that if it subsequently expires while the user is configuring a
  // Pod/device, the banner transitions to the expired recovery state instead of
  // silently disappearing (while never fabricating a banner for a daily visit).
  const [observedPendingInteraction, setObservedPendingInteraction] = useState<string | null>(() => (
    hasOidcPending && pendingInteraction ? pendingInteraction : null
  ));
  if (hasOidcPending && pendingInteraction && observedPendingInteraction !== pendingInteraction) {
    setObservedPendingInteraction(pendingInteraction);
  } else if (!pendingInteraction && observedPendingInteraction !== null) {
    setObservedPendingInteraction(null);
  }
  const resumeExpired = Boolean(
    pendingInteraction
    && observedPendingInteraction === pendingInteraction
    && !hasOidcPending,
  );
  // Only the provider's own pending flag, together with this page's scoped
  // interaction, is proof an authorization is still live. A bare
  // interaction-shaped URL must never fabricate a resume task.
  const showPendingBanner = Boolean(pendingInteraction) && (hasOidcPending || resumeExpired);

  const storageLocationFor = (storageUrl: string | undefined): StorageLocation | undefined => {
    if (!storageUrl) return undefined;
    try {
      // A WebID and Pod can share an edge origin. Their being same-origin says
      // nothing about cloud hosting; compare the real binding to its issuer.
      const issuer = new URL(idpIndex ?? '/.account/', window.location.origin);
      const storage = new URL(storageUrl);
      if (!['https:', 'http:'].includes(storage.protocol)) return undefined;
      return storage.origin === issuer.origin
        ? { kind: 'cloud', label: signInCopy.hostedStorage }
        : { kind: 'edge', label: signInCopy.independentStorage };
    } catch {
      return undefined;
    }
  };

  const podForWebId = (webId: string): PodView | undefined => {
    const storageUrl = bindings.find((item) => item.webId === webId)?.storageUrl;
    return storageUrl ? pods.find((pod) => pod.id === storageUrl) : undefined;
  };

  const webIdEntries: WebIdEntry[] = webIds.map((webId) => {
    const storageUrl = bindings.find((item) => item.webId === webId)?.storageUrl;
    const pod = storageUrl ? pods.find((item) => item.id === storageUrl) : undefined;
    const storage = storageLocationFor(storageUrl);
    return {
      id: webId,
      displayName: webIdShortName(webId),
      webId,
      podUrl: storageUrl,
      ...(storage ? { storage } : {}),
      removable: Boolean(pod?.deletionUrl),
      authorizable: Boolean(pod?.authorizationUrl),
    };
  });
  // Real Pods that the account advertises but that have no WebID binding must
  // stay visible: they are genuine storage, and hiding them would drop the
  // only management action the account advertises. No WebID link is invented.
  const linkedStorageUrls = new Set(bindings.map((item) => item.storageUrl));
  const unlinkedPodEntries: UnlinkedPodEntry[] = pods
    .filter((pod) => !linkedStorageUrls.has(pod.id))
    .map((pod) => {
      const storage = storageLocationFor(pod.id);
      return {
        id: pod.id,
        storageUrl: pod.id,
        displayName: pod.name ?? pod.id,
        ...(storage ? { storage } : {}),
        removable: Boolean(pod.deletionUrl),
        authorizable: Boolean(pod.authorizationUrl),
      };
    });
  const webIdLabelById = new Map(webIdEntries.map((entry) => [entry.id, entry.displayName]));
  const credentialEntries: CredentialEntry[] = credentials.map((credential) => ({
    id: credential.id,
    label: credential.id,
    webIdName: webIdLabelById.get(credential.webId) ?? webIdShortName(credential.webId),
  }));

  const handleRemoveWebIdEntry = (entry: WebIdEntry) => {
    const pod = podForWebId(entry.id);
    if (pod) openRemoval({ kind: 'pod', target: pod });
  };

  const handleRemoveUnlinkedPod = (entry: UnlinkedPodEntry) => {
    const pod = pods.find((item) => item.id === entry.id);
    if (pod) openRemoval({ kind: 'pod', target: pod });
  };

  /**
   * The banner actions capture the current Account capability exactly once and
   * re-check it after every await: a switch that lands while the server call is
   * in flight must not clear the new session's task or navigate this tab to the
   * old client. The authoritative Account id and interaction scope are re-read
   * at the same time, so a stale banner never resumes an old task.
   */
  const assertActionSession = useCallback((
    expectedAccountId: string,
    expectedInteraction: string,
    assertAccount: (() => void) | undefined,
  ) => {
    assertAccount?.();
    const currentAccountId = resolveAuthoritativeAccountId(controls, identity);
    if (!currentAccountId
      || currentAccountId !== expectedAccountId
      || currentInteractionScope() !== expectedInteraction) {
      throw new Error('xpod-account-session-changed');
    }
  }, [controls, identity]);

  const handleContinuePendingAuthorization = useCallback(() => {
    if (!pendingInteraction) return;
    const expectedAccountId = resolveAuthoritativeAccountId(controls, identity);
    if (!expectedAccountId) {
      setAccountError(copy.authorizationUnavailable);
      return;
    }
    try {
      assertActionSession(expectedAccountId, pendingInteraction, bindAccountCapability?.());
    } catch {
      setAccountError(copy.authorizationUnavailable);
      return;
    }
    navigate(`${pendingInteraction}/oidc/consent/`);
  }, [assertActionSession, bindAccountCapability, controls, copy.authorizationUnavailable, identity, navigate, pendingInteraction]);

  const handleCancelPendingAuthorization = useCallback(async () => {
    if (!pendingInteraction) return;
    const expectedAccountId = resolveAuthoritativeAccountId(controls, identity);
    if (!expectedAccountId) {
      setAccountError(copy.authorizationUnavailable);
      return;
    }
    // One capability closure for the whole call; never re-bind the new session.
    const assertAccount = bindAccountCapability?.();
    setIsLoading(true);
    setAccountError(null);
    try {
      assertActionSession(expectedAccountId, pendingInteraction, assertAccount);
      const redirect = await fetchOidcCancelRedirectLocation({
        cancelUrl: scopeAccountUrl(resolveOidcCancelUrl(controls, idpIndex)),
        headers: storedAccountTokenHeaders({ 'Content-Type': 'application/json', Accept: 'application/json' }),
      });
      assertActionSession(expectedAccountId, pendingInteraction, assertAccount);
      clearConsentContinuation();
      window.location.assign(scopeAccountUrl(redirect));
    } catch {
      // A failed cancel must stay retryable and must not pretend the
      // authorization was cancelled.
      setAccountError(copy.cancelAuthorizationFailed);
      setIsLoading(false);
    }
  }, [assertActionSession, bindAccountCapability, controls, copy.authorizationUnavailable, copy.cancelAuthorizationFailed, identity, idpIndex, pendingInteraction]);

  return (
    <div className="flex min-h-screen flex-col bg-background font-sans text-foreground">
      <IdpChrome
        serviceName={copy.brandName}
        serviceHost={typeof window !== 'undefined' ? window.location.host : undefined}
        locale={accountLocale}
      />
      <main className="mx-auto flex w-full max-w-[880px] flex-1 flex-col gap-6 px-4 py-8">
        <div className="flex items-center justify-between gap-4">
          <h1 className="text-xl font-semibold text-foreground">{copy.dashboardTitle}</h1>
          <div className="flex items-center gap-1">
            <Link to={scopeAccountUrl('/.account/about/')} className={`flex items-center gap-1.5 px-3 py-1.5 text-sm ${quietButtonClass}`}>
              <Info className="w-3.5 h-3.5" />
              {copy.about}
            </Link>
            <button type="button" onClick={handleLogout} disabled={isLoading} className={`flex items-center gap-2 px-3 py-1.5 text-sm ${quietButtonClass}`}>
              <LogOut className="w-3.5 h-3.5" />
              {copy.signOut}
            </button>
          </div>
        </div>

        {pageError ? (
          <div role="alert" className="flex items-start gap-3 rounded-xl border border-destructive/30 bg-destructive/10 p-4 text-destructive">
            <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
            <p className="min-w-0 flex-1 text-sm leading-5">{pageError}</p>
            <button
              type="button"
              onClick={dismissPageError}
              className="rounded p-1 text-destructive/70 transition-colors hover:bg-destructive/10 hover:text-destructive"
              aria-label={copy.closeError}
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        ) : null}

        {showPendingBanner ? (
          <ConsentResumeBanner
            app={{ name: '' }}
            podReady={pods.length > 0}
            expired={resumeExpired}
            pending={isLoading}
            onContinue={handleContinuePendingAuthorization}
            onCancel={() => void handleCancelPendingAuthorization()}
            onRestart={() => {
              clearConsentContinuation();
              setObservedPendingInteraction(null);
              navigate('/.account/account/', { replace: true });
            }}
            locale={accountLocale}
            copy={{
              resumeTitle: copy.authorizationPendingTitle,
              resumeWaiting: copy.authorizationPendingLead,
              resumeCancel: copy.cancelAuthorization,
              resumeContinue: copy.continueAuthorization,
              resumeExpiredTitle: accountLocale === 'en' ? 'Authorization expired' : '授权请求已超时',
              resumeExpiredReady: accountLocale === 'en'
                ? 'Your Pod is ready. This authorization session timed out — return to the app and sign in again.'
                : 'Pod 已创建完成；本次授权会话已超时，返回应用重新发起登录即可。',
              resumeExpiredNotReady: accountLocale === 'en'
                ? 'No Pod created yet. This authorization session timed out — finish setup here, then return to the app and sign in again.'
                : '尚未创建 Pod；本次授权会话已超时，可继续在此完成配置后返回应用重新登录。',
              resumeRestart: accountLocale === 'en' ? 'Restart sign-in' : '重新发起登录',
            }}
          />
        ) : null}

        {resolvedControlUrls.pod ? (
          <section aria-label={copy.workspaceTitle} className="flex flex-col gap-3 rounded-xl border border-border bg-card p-4 sm:flex-row sm:items-center sm:justify-between">
            <div className="min-w-0">
              <h2 className="text-sm font-semibold">{copy.workspaceTitle}</h2>
              <p className="mt-1 text-sm text-muted-foreground">{copy.workspaceHint}</p>
            </div>
            <Button onClick={handleManagePods} className="shrink-0">{copy.openWorkspace}</Button>
          </section>
        ) : null}

        {getXpodAuthSurfaceHost() !== 'window' && resolvedControlUrls.pod ? (() => {
          const canCreatePod = !inventoryUnknown && !hasCurrentPod;
          const showButton = canCreatePod && !podCreated;
          const showCreateForm = showCreatePod && (podCreated || canCreatePod);
          if (!showButton && !showCreateForm) return null;
          return (
            <section aria-label={copy.newPod} className="rounded-xl border border-border bg-card p-4">
              {showButton ? (
                <Button type="button" onClick={() => setShowCreatePod(true)}>{copy.newPod}</Button>
              ) : null}
              {showCreateForm ? (
                <div className="mt-3">
                  <CreatePodForm
                    locale={accountLocale}
                    onCreated={async () => {
                      setPodCreated(true);
                      await reloadAccount();
                      if (!hasOidcPending && !inInteraction) {
                        const returnTo = getReturnToFromLocation(location.search) ?? consumeReturnTo();
                        if (returnTo) {
                          consumeReturnTo();
                          window.location.assign(scopeAccountUrl(returnTo));
                        }
                      }
                    }}
                  />
                </div>
              ) : null}
            </section>
          );
        })() : null}

        {showInventory ? (
          <WebIdSection
            webIds={webIdEntries}
            locale={accountLocale}
            onRemoveStorage={handleRemoveWebIdEntry}
            removeStorageLabel={copy.deletePod}
            authorizeStorageLabel={copy.enablePodDeletion}
            onAuthorizeStorage={(entry) => void beginDeletionAuthorization(podForWebId(entry.id))}
            onAuthorizeUnlinkedPod={(entry) => void beginDeletionAuthorization(pods.find((pod) => pod.id === entry.id))}
            unlinkedPods={unlinkedPodEntries}
            onRemoveUnlinkedPod={handleRemoveUnlinkedPod}
          />
        ) : null}
        {showInventory && webIds.length > 0 && pods.length === 0 ? (
          <p className="text-[13px] text-muted-foreground">{copy.noPodOnDevice}</p>
        ) : null}

        {resolvedControlUrls.clientCredentials && showInventory ? (
          <>
            {credentialsError ? (
              <section role="alert" aria-label={copy.credentialsTitle} className={`${cardClass} p-4`}>
                <p className="text-sm text-destructive">{credentialsError}</p>
              </section>
            ) : (
            <CredentialSection
              credentials={credentialEntries}
              canCreate={webIds.length > 0 && !isLoading}
              onCreate={openCreateCredential}
              onRevoke={(credentialId) => {
                const credential = credentials.find((item) => item.id === credentialId);
                if (credential) openRemoval({ kind: 'credential', target: credential });
              }}
              locale={accountLocale}
              copy={{
                credentialSectionTitle: copy.credentialsTitle,
                credentialSectionHint: copy.credentialsLead,
                createCredential: copy.newCredential,
                credentialEmpty: copy.noCredentials,
                revokeCredential: copy.revokeCredential,
              }}
            />
            )}

            {showCreateCredential ? (
              <form onSubmit={handleCreateCredential} className={`${cardClass} space-y-3 p-4`}>
                <div>
                  <label className={labelClass} htmlFor="account-credential-name">{copy.credentialName}</label>
                  <Input
                    id="account-credential-name"
                    name="credentialName"
                    type="text"
                    value={credentialName}
                    onChange={(e) => setCredentialName(e.target.value)}
                    placeholder="my-solid-client"
                    required
                  />
                </div>
                <div>
                  <label className={labelClass}>WebID</label>
                  <div className="relative" ref={dropdownRef}>
                    <button
                      type="button"
                      onClick={() => setShowWebIdDropdown(!showWebIdDropdown)}
                      className={`flex w-full items-center justify-between px-3 py-2 text-left ${inputClass}`}
                    >
                      <span className="truncate text-foreground">{credentialWebId || copy.selectWebId}</span>
                      <ChevronDown className={`w-4 h-4 text-muted-foreground transition-transform ${showWebIdDropdown ? 'rotate-180' : ''}`} />
                    </button>
                    {showWebIdDropdown && (
                      <div className="absolute z-10 mt-1 max-h-48 w-full overflow-auto rounded-lg border border-border bg-popover text-popover-foreground shadow-lg">
                        {webIds.map((id) => (
                          <button
                            key={id}
                            type="button"
                            onClick={() => {
                              setCredentialWebId(id);
                              setShowWebIdDropdown(false);
                            }}
                            className={`w-full truncate px-3 py-2 text-left text-sm hover:bg-muted ${credentialWebId === id ? 'bg-primary/10 text-primary' : 'text-foreground'}`}
                          >
                            {id}
                          </button>
                        ))}
                      </div>
                    )}
                    <input type="hidden" name="webId" value={credentialWebId} required />
                  </div>
                </div>
                <div className="flex justify-end gap-2">
                  <button type="button" onClick={() => setShowCreateCredential(false)} className="px-3 py-2 text-sm text-muted-foreground hover:text-foreground">{copy.cancel}</button>
                  <button type="submit" disabled={isLoading} className={`rounded-lg px-4 py-2 text-sm ${primaryButtonClass}`}>{isLoading ? copy.creating : copy.create}</button>
                </div>
              </form>
            ) : null}

            {newCredential ? (
              <div className="rounded-xl border border-primary/30 bg-primary/10 p-4">
                <div className="flex items-start gap-3">
                  <div className="rounded-lg bg-primary/15 p-2"><Key className="w-4 h-4 text-primary" /></div>
                  <div className="flex-1">
                    <p className="mb-1 text-sm font-medium text-primary">{copy.credentialCreated}</p>
                    <p className="mb-3 text-sm text-muted-foreground">{copy.credentialCreatedLead}</p>
                    <div className="space-y-3 rounded-lg border border-border bg-card p-3 font-mono text-sm">
                      <div className="flex items-center justify-between gap-2">
                        <div className="min-w-0">
                          <span className="select-none text-muted-foreground">{copy.clientId}</span>
                          <p className="truncate text-foreground">{newCredential.id}</p>
                        </div>
                        <button onClick={() => copyToClipboard(newCredential.id, 'id')} className={copyButtonClass} title={copy.copyClientId}>
                          {copiedField === 'id' ? <Check className="w-3.5 h-3.5 text-primary" /> : <Copy className="w-3.5 h-3.5" />}
                        </button>
                      </div>
                      <div className="flex items-center justify-between gap-2">
                        <div className="min-w-0">
                          <span className="select-none text-muted-foreground">{copy.clientSecret}</span>
                          <p className="break-all text-foreground">{newCredential.secret}</p>
                        </div>
                        <button onClick={() => copyToClipboard(newCredential.secret, 'secret')} className={copyButtonClass} title={copy.copyClientSecret}>
                          {copiedField === 'secret' ? <Check className="w-3.5 h-3.5 text-primary" /> : <Copy className="w-3.5 h-3.5" />}
                        </button>
                      </div>
                    </div>
                    <button onClick={() => setNewCredential(null)} className="mt-2 text-xs font-medium text-muted-foreground hover:text-foreground">{copy.done}</button>
                  </div>
                </div>
              </div>
            ) : null}
          </>
        ) : (
          <section aria-label={copy.credentialsTitle} className={`${cardClass} p-4`}>
            <p className="text-sm text-muted-foreground">{copy.credentialEndpointMissing}</p>
          </section>
        )}

        <section aria-label={copy.securityTitle} className={`${cardClass} flex items-center justify-between p-4`}>
          <div>
            <h2 className="mb-1 text-sm font-medium text-foreground">{copy.passwordLabel}</h2>
            <p className="text-[13px] text-muted-foreground">{copy.passwordLead}</p>
          </div>
          <a href={passwordForgotUrl} className="rounded-lg bg-secondary px-3 py-1.5 text-sm text-secondary-foreground transition-colors hover:bg-secondary/80">
            {copy.changePassword}
          </a>
        </section>
      </main>
      <ConfirmationDialog
        open={Boolean(pendingRemoval)}
        onOpenChange={(open) => { if (!open) setPendingRemoval(null); }}
        title={pendingRemoval?.kind === 'credential' ? copy.revokeCredential : copy.deletePod}
        description={pendingRemoval?.kind === 'credential' ? copy.deleteCredentialConfirm : copy.deletePodWarning}
        confirmLabel={removalPending ? copy.deleting : pendingRemoval?.kind === 'credential' ? copy.revokeCredential : copy.deletePod}
        cancelLabel={copy.cancel}
        pending={removalPending}
        error={removalError}
        onConfirm={() => void confirmRemoval()}
      >
        {pendingRemoval ? (
          <div className="rounded-lg border border-border bg-muted/40 p-3 text-sm">
            <p className="text-muted-foreground">{pendingRemoval.kind === 'pod' ? signInCopy.storageAddress : copy.clientId}</p>
            <p className="mt-1 break-all font-mono">{pendingRemoval.target.id}</p>
          </div>
        ) : null}
      </ConfirmationDialog>
    </div>
  );
}
