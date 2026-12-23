import { getXpodAuthSurfaceHost } from '../auth/xpod-auth-surface-host';
import { scopeAccountUrl } from '../utils/account-interaction-url';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  Button,
  ConsentView,
  IdpNoWebIdView,
  resolvePodSignInCopy,
  webIdShortName,
  type ConsentViewProps,
} from '@undefineds.co/shared-ui';
import type { StorageBinding, WebIdLoginTransaction } from '@undefineds.co/solid-sdk';
import { XpodAccountPageSurface } from '../auth/XpodAuthSurface';
import { XpodDeploymentIdentity } from '../auth/XpodDeploymentIdentity';
import type { WebAccountConsentOption, WebAccountConsentSelection } from '../auth/WebAccountViews';
import { WebAccountErrorBanner, WebAccountFailureView, WebAccountRestoringView } from '../auth/WebAccountViews';
import { useAuth } from '../context/AuthContextValue';
import { readXpodAccountRememberChoice } from '../auth/xpod-remembered-login';
import { consumeReturnTo, persistReturnTo } from '../utils/returnTo';
import { storedAccountTokenHeaders } from '../utils/account-session';
import { getStoredProvisionCode, resolveProvisionCodeForCurrentScope } from '../utils/pod';
import {
  clearConsentContinuation,
  clearManagementContinuation,
  currentInteractionScope,
  resolveAuthoritativeAccountId,
  saveConsentContinuation,
} from '../utils/safe-continuation';
import {
  createXpodLoginTransactionStore,
  type XpodLoginTransactionStore,
} from '../auth/xpod-login-transaction';
import {
  reconcileXpodStorageSelection,
  storageBindingKey,
  type XpodStorageSelectionState,
} from '../auth/xpod-storage-selection';
import { xpodStorageLocationKind } from '../auth/xpod-storage-location';
import {
  consentResponseError,
  fetchOidcCancelRedirectLocation,
  resolveConsentDisplayWebIds,
  resolveConsentStorageBindings,
  resolveOidcCancelUrl,
} from './ConsentPage.utils';
import {
  xpodConsentCopy,
  xpodConsentErrors,
  xpodFirstPodErrors,
  xpodRegistrationCopy,
} from '../auth/xpod-account-copy';

interface ConsentClientInfo {
  client_id?: string;
  client_name?: string;
  client_uri?: string;
  scope?: string;
}

const KNOWN_CONSENT_SCOPE_LABELS: Record<string, string> = {
  openid: '验证你的身份',
  webid: '读取你的 WebID 身份信息',
  offline_access: '在后台保持登录状态',
  profile: '查看你的个人资料',
  email: '查看你的邮箱地址',
};

function resolveConsentScopes(client: ConsentClientInfo | null): ConsentViewProps['scopes'] {
  const raw = typeof client?.scope === 'string' ? client.scope.trim() : '';
  if (!raw) return [];
  const seen = new Set<string>();
  const scopes: ConsentViewProps['scopes'] = [];
  for (const token of raw.split(/\s+/u)) {
    if (!token || seen.has(token)) continue;
    seen.add(token);
    scopes.push({
      id: token,
      label: KNOWN_CONSENT_SCOPE_LABELS[token] ?? token,
    });
  }
  return scopes;
}

interface ConsentResponse {
  client?: ConsentClientInfo;
  location?: string;
  webId?: string;
}

interface PickWebIdResponse {
  resumeWebId?: unknown;
  location?: string;
  message?: string;
  webIds?: unknown;
  entries?: unknown;
  accountWebIds?: unknown;
}

type AccountWebIds = 'none' | 'present' | 'unknown';

function parseAccountWebIds(value: unknown): AccountWebIds {
  return value === 'none' || value === 'present' || value === 'unknown' ? value : 'unknown';
}

interface ParsedPickWebIdResponse {
  exactBindings: StorageBinding[];
  rawIds: string[];
  hasExplicitEmptyEntries: boolean;
  accountWebIds: AccountWebIds;
}

/** The application's host for the consent header: its client_uri, else its client_id when that is a URL. */
function consentClientHost(client: ConsentClientInfo | null): string {
  for (const candidate of [client?.client_uri, client?.client_id]) {
    if (!candidate) continue;
    try {
      return new URL(candidate).host;
    } catch {
      // not a URL; try the next identifier
    }
  }
  return '';
}

function safeConsentError(value: unknown, fallback: string): string {
  const message = value instanceof Error ? value.message : '';
  if (message === 'Invalid OIDC interaction'
    || message === 'This action can only be performed as part of an OIDC authentication flow.'
    || message === xpodConsentErrors.expiredInteraction) {
    return xpodConsentErrors.expiredInteraction;
  }
  if (
    message === 'fetch failed'
    || message.includes('Failed to fetch')
    || message.includes('Cloud storage is not ready')
    || message.includes('provision_refresh_failed')
    || message.includes('provision_refresh_unavailable')
  ) {
    return xpodFirstPodErrors.cloudRouteUnavailable;
  }
  if (
    message === xpodConsentErrors.chooseStorage
    || message === xpodConsentErrors.cannotPersistStorage
    || message === xpodConsentErrors.missingRedirect
    || message === xpodConsentErrors.webIdSelectionFailed
    || message === xpodConsentErrors.authorizationFailed
    || message === xpodConsentErrors.bindingsFailed
    || message === xpodRegistrationCopy.podNameTaken
    || message.startsWith('Pod name is already taken.')
  ) {
    return message;
  }
  return fallback;
}

function parsePickWebIdResponse(data: PickWebIdResponse): ParsedPickWebIdResponse {
  if (!Array.isArray(data.entries)) {
    throw new Error(xpodConsentErrors.bindingsFailed);
  }

  const rawIds = Array.isArray(data.webIds)
    ? data.webIds.filter((id: unknown): id is string => typeof id === 'string' && id.length > 0)
    : [];
  for (const entry of data.entries) {
    if (resolveConsentStorageBindings([entry]).length !== 1) {
      throw new Error(xpodConsentErrors.bindingsFailed);
    }
  }

  return {
    exactBindings: resolveConsentStorageBindings(data.entries, rawIds),
    rawIds,
    hasExplicitEmptyEntries: data.entries.length === 0,
    accountWebIds: parseAccountWebIds(data.accountWebIds),
  };
}

export function ConsentPage() {
  const { idpIndex, identity, isLoggedIn, isAnonymous, controls, logout: accountLogout, refetchControls } = useAuth();
  const navigate = useNavigate();
  const [isLoading, setIsLoading] = useState(true);
  const [clientInfo, setClientInfo] = useState<ConsentClientInfo | null>(null);
  const [currentWebId, setCurrentWebId] = useState<string | null>(null);
  const [webIds, setWebIds] = useState<string[]>([]);
  const [accountWebIds, setAccountWebIds] = useState<AccountWebIds>('unknown');
  const [consentBindings, setConsentBindings] = useState<StorageBinding[]>([]);
  const [selectedStorageUrl, setSelectedStorageUrl] = useState('');
  const [storageSelection, setStorageSelection] = useState<XpodStorageSelectionState>({ status: 'loading' });
  const [pendingTransaction, setPendingTransaction] = useState<WebIdLoginTransaction>();
  const [selectedWebId, setSelectedWebId] = useState('');
  // The operator's explicit Pod binding is a session-local observation, not an
  // Account fact: an authoritative reload may re-list bindings at any time, and
  // it must keep the exact chosen pair while that pair still exists instead of
  // dropping the choice (and re-disabling 允许) back to the empty chooser.
  const explicitBindingRef = useRef<StorageBinding | undefined>(undefined);
  const [error, setError] = useState<string | null>(null);
  const [failedAction, setFailedAction] = useState<'load' | 'authorize' | 'cancel' | 'switch' | 'return'>('load');
  const [rememberClient, setRememberClient] = useState(false);
  const [provisionCode, setProvisionCode] = useState<string | undefined>(() => getStoredProvisionCode());
  const [isAuthorizing, setIsAuthorizing] = useState(false);
  const [isCancelling, setIsCancelling] = useState(false);
  const [isSwitchingAccount, setIsSwitchingAccount] = useState(false);
  const [isReturning, setIsReturning] = useState(false);
  const [firstPodError, setFirstPodError] = useState<string | null>(null);
  const missingOwnerBinding = useRef<string | undefined>(undefined);
  const resumeAttemptedRef = useRef(false);
  const entryBindingScope = useRef<{ transactionId?: string; binding?: StorageBinding } | undefined>(undefined);
  const [entryBinding, setEntryBinding] = useState<StorageBinding>();
  const [resumeState, setResumeState] = useState<'idle' | 'pending' | 'failed'>('idle');
  const [prebindState, setPrebindState] = useState<'idle' | 'pending' | 'failed'>('idle');
  // One automatic identity binding per page load. A read refresh, a retried
  // load or a StrictMode effect replay must never POST the picker again.
  const prebindAttemptedRef = useRef<string | undefined>(undefined);
  const transactionStore = useMemo<XpodLoginTransactionStore | undefined>(() => {
    try {
      return createXpodLoginTransactionStore({
        origin: window.location.origin,
        storage: window.sessionStorage,
      });
    } catch {
      return undefined;
    }
  }, []);

  const consentUrl = `${idpIndex}oidc/consent/`;
  const pickWebIdUrl = `${idpIndex}oidc/pick-webid/`;
  const cancelUrl = resolveOidcCancelUrl(controls, idpIndex);

  /**
   * Post the user's explicit consent and leave for the client callback.
   */
  const completeConsent = useCallback(async (remember: boolean): Promise<void> => {
    const consentRes = await fetch(scopeAccountUrl(consentUrl), {
      method: 'POST',
      headers: storedAccountTokenHeaders({ 'Content-Type': 'application/json', Accept: 'application/json' }),
      credentials: 'include',
      redirect: 'manual',
      body: JSON.stringify({ remember }),
    });
    const consentJson = await consentRes.json().catch(() => ({})) as ConsentResponse & { message?: string };
    if (!consentRes.ok) {
      throw consentResponseError(consentJson, xpodConsentErrors.authorizationFailed);
    }
    const redirectUrl = consentJson.location || consentRes.headers.get('Location');
    if (!redirectUrl) {
      // Authorization complete but nowhere to go; this happens when the OIDC
      // session was lost between the approval and the response.
      throw new Error(xpodConsentErrors.missingRedirect);
    }
    window.location.assign(scopeAccountUrl(redirectUrl));
  }, [consentUrl]);

  const refreshConsentState = useCallback(async (
    preferredBinding?: StorageBinding,
    options: { allowPrebind?: boolean } = {},
  ): Promise<string[]> => {
    setAccountWebIds('unknown');
    let activeTransaction: WebIdLoginTransaction | undefined;
    try {
      activeTransaction = transactionStore?.readSinglePending();
    } catch (err: unknown) {
      setPendingTransaction(undefined);
      setStorageSelection({ status: 'error', message: safeConsentError(err, xpodConsentErrors.invalidTransaction) });
    }
    setPendingTransaction(activeTransaction);
    if (!entryBindingScope.current || entryBindingScope.current.transactionId !== activeTransaction?.id) {
      // Keep the application's entry constraint separate from a selection the
      // user saves before submitting. A failed submission must remain editable.
      entryBindingScope.current = { transactionId: activeTransaction?.id, binding: activeTransaction?.selectedStorage };
      setEntryBinding(activeTransaction?.selectedStorage);
    }

    const consentRes = await fetch(scopeAccountUrl(consentUrl), {
      headers: storedAccountTokenHeaders(),
      credentials: 'include',
    });

    if (consentRes.status === 401 || consentRes.status === 403) {
      await refetchControls().catch(() => undefined);
      setError(xpodConsentErrors.signInRequired);
      return [];
    }
    if (!consentRes.ok) {
      throw consentResponseError(await consentRes.json().catch(() => ({})), xpodConsentErrors.loadFailed);
    }

    const consentData = await consentRes.json().catch(() => ({})) as ConsentResponse;
    if (!consentData.client || typeof consentData.client !== 'object'
      || (typeof consentData.client.client_name !== 'string' && typeof consentData.client.client_id !== 'string')) {
      throw new Error(xpodConsentErrors.clientUnavailable);
    }
    setClientInfo(consentData.client);
    setCurrentWebId(consentData.webId || null);

    const pickRes = await fetch(scopeAccountUrl(pickWebIdUrl), {
      headers: storedAccountTokenHeaders(),
      credentials: 'include',
    });
    if (!pickRes.ok) {
      const pickError = consentResponseError(await pickRes.json().catch(() => ({})), xpodConsentErrors.bindingsFailed);
      if (pickError.message === xpodConsentErrors.expiredInteraction) throw pickError;
      if ([401, 403, 404].includes(pickRes.status)) {
        const account = await refetchControls().catch(() => undefined);
        if (account?.status === 'anonymous') {
          setError(xpodConsentErrors.signInRequired);
          return [];
        }
      }
      setWebIds([]);
      setConsentBindings([]);
      setSelectedWebId('');
      setStorageSelection({ status: 'error', message: xpodConsentErrors.bindingsFailed });
      return [];
    }

    const pickData = await pickRes.json().catch(() => ({})) as PickWebIdResponse;
    const { exactBindings, rawIds, hasExplicitEmptyEntries, accountWebIds: nextAccountWebIds } = parsePickWebIdResponse(pickData);
    setAccountWebIds(nextAccountWebIds);
    if (exactBindings.length === 0 && hasExplicitEmptyEntries) {
      const currentProvisionCode = await resolveProvisionCodeForCurrentScope(provisionCode);
      setProvisionCode(currentProvisionCode);
    }
    const selectedPendingBinding = entryBindingScope.current.binding
      ?? (exactBindings.length === 1 ? exactBindings[0] : undefined);
    if (activeTransaction && !activeTransaction.selectedStorage && selectedPendingBinding && transactionStore) {
      // A product login that began before Account bindings were loaded can
      // still be one-path when the Account owns exactly one exact binding.
      // Persist that unambiguous pair before rendering consent so neither the
      // UI nor callback needs an implicit first-Pod guess.
      transactionStore.updateSelectedStorage(activeTransaction.id, selectedPendingBinding);
      activeTransaction = { ...activeTransaction, selectedStorage: selectedPendingBinding };
      setPendingTransaction(activeTransaction);
    }
    const eligibleBindings = selectedPendingBinding
      ? exactBindings.filter((binding) => storageBindingKey(binding) === storageBindingKey(selectedPendingBinding))
      : exactBindings;
    const requestedBinding = preferredBinding ?? explicitBindingRef.current;
    const requestedBindingSurvives = requestedBinding !== undefined
      && eligibleBindings.some((binding) => storageBindingKey(binding) === storageBindingKey(requestedBinding));
    if (requestedBinding && !requestedBindingSurvives) {
      // The selected pair is gone from the fresh Account enumeration; drop the
      // session-local observation instead of keeping a stale preference.
      explicitBindingRef.current = undefined;
    }
    const selection: XpodStorageSelectionState = entryBindingScope.current.binding && eligibleBindings.length === 0
      ? { status: 'conflict', message: xpodConsentErrors.bindingUnavailable }
      : reconcileXpodStorageSelection({
        bindings: eligibleBindings,
        remembered: requestedBindingSurvives ? requestedBinding : undefined,
      });
    setConsentBindings(exactBindings);
    if (exactBindings.length === 0 && missingOwnerBinding.current) {
      setError(missingOwnerBinding.current);
      setStorageSelection({ status: 'error', message: missingOwnerBinding.current });
    } else {
      missingOwnerBinding.current = undefined;
      setStorageSelection(selection);
    }

    // Keep the legacy IDs for old CSS responses, but never derive a storage
    // URL from those IDs. Canonical consent always renders exact bindings.
    const ids = exactBindings.length > 0
      ? Array.from(new Set(exactBindings.map((entry) => entry.webId)))
      : rawIds;
    setWebIds(ids);
    if (selection.status === 'ready') {
      setSelectedWebId(selection.selected.webId);
      setSelectedStorageUrl(selection.selected.storageUrl);
    } else if (consentData.webId && ids.includes(consentData.webId)) {
      setSelectedWebId(consentData.webId);
      setSelectedStorageUrl('');
    } else if (ids.length > 0) {
      setSelectedWebId(selection.status === 'selecting' || ids.length > 1 ? '' : ids.at(0) ?? '');
      setSelectedStorageUrl('');
    } else {
      setSelectedWebId('');
      setSelectedStorageUrl('');
    }

    // The server offers this only for a remembered grant in the login phase.
    // Verify its WebID against the loaded, scoped owned binding; the hint must
    // never create a binding or choose among multiple identities or Pods.
    // Returning to this document must not immediately send the user forward again.
    const navigation = window.performance?.getEntriesByType?.('navigation')[0] as PerformanceNavigationTiming | undefined;
    const historyTraversal = navigation?.type === 'back_forward';
    if (!historyTraversal && isLoggedIn && typeof pickData.resumeWebId === 'string'
      && exactBindings.length === 1
      && selection.status === 'ready'
      && selection.selected.webId === pickData.resumeWebId
      && !resumeAttemptedRef.current) {
      resumeAttemptedRef.current = true;
      setResumeState('pending');
      try {
        const response = await fetch(scopeAccountUrl(pickWebIdUrl), {
          method: 'POST',
          headers: storedAccountTokenHeaders({ 'Content-Type': 'application/json', Accept: 'application/json' }),
          credentials: 'include',
          redirect: 'manual',
          body: JSON.stringify({ webId: pickData.resumeWebId, remember: true }),
        });
        const result = await response.json().catch(() => ({})) as PickWebIdResponse;
        if (!response.ok) throw consentResponseError(result, xpodConsentErrors.webIdSelectionFailed);
        const location = typeof result.location === 'string' ? result.location.trim() : '';
        if (!location) throw new Error(xpodConsentErrors.missingRedirect);
        // Resume at the top level: the IdP may return a code immediately, or
        // request real consent for additional scopes. Never fetch that chain
        // or approve consent on behalf of the user.
        window.location.assign(scopeAccountUrl(location));
      } catch (err: unknown) {
        setResumeState('failed');
        prebindAttemptedRef.current = currentInteractionScope() ?? consentUrl;
        throw err;
      }
    }

    // A fresh interaction may ask for different authority. Its own server-provided
    // remembered-grant path above is authoritative; the browser never transfers an
    // approval merely because client, Account, or WebID happen to match.

    // Unambiguous pre-binding: when the interaction has no session WebID yet and
    // the Account owns exactly one exact binding, bind that identity once before
    // rendering approval. The server still validates ownership; the resulting
    // interaction always asks for real consent and is never approved here.
    const soleBinding = exactBindings.length === 1 ? exactBindings[0] : undefined;
    const prebindScope = currentInteractionScope() ?? consentUrl;
    // Only an explicit, issuer-scoped Account remember choice may persist the
    // OIDC session identity. Absent or false stays transient; this is separate
    // from the consent checkbox, which still controls remembered client grants.
    const rememberAccount = idpIndex ? readXpodAccountRememberChoice(idpIndex) === true : false;
    const canPrebind = !historyTraversal && options.allowPrebind === true
      && isLoggedIn
      && !consentData.webId
      && typeof pickData.resumeWebId !== 'string'
      && soleBinding !== undefined
      && rawIds.length <= 1
      && selection.status === 'ready'
      && storageBindingKey(selection.selected) === storageBindingKey(soleBinding)
      && !missingOwnerBinding.current
      && prebindAttemptedRef.current !== prebindScope;
    if (canPrebind && soleBinding) {
      prebindAttemptedRef.current = prebindScope;
      setPrebindState('pending');
      try {
        const response = await fetch(scopeAccountUrl(pickWebIdUrl), {
          method: 'POST',
          headers: storedAccountTokenHeaders({ 'Content-Type': 'application/json', Accept: 'application/json' }),
          credentials: 'include',
          redirect: 'manual',
          // Carry only the user's already-confirmed explicit choice. The
          // consent checkbox remains the separate control for remembered client
          // grants; a later user-initiated pick keeps its existing contract.
          body: JSON.stringify({ webId: soleBinding.webId, remember: rememberAccount }),
        });
        const result = await response.json().catch(() => ({})) as PickWebIdResponse;
        if (!response.ok) throw new Error(xpodConsentErrors.webIdSelectionFailed);
        const location = typeof result.location === 'string' ? result.location.trim() : '';
        if (!location) throw new Error(xpodConsentErrors.missingRedirect);
        window.location.assign(scopeAccountUrl(location));
        return ids;
      } catch {
        // No retry loop: the failure view offers an explicit reload. A reloaded
        // page does not pre-bind again, so the user recovers through the
        // ordinary approval (and explicit identity choice) path.
        setPrebindState('failed');
        setError('未能完成唯一身份绑定，请重试；如仍失败，请返回账号页或原应用重新发起登录。');
        return ids;
      }
    }

    return ids;
  }, [consentUrl, idpIndex, isLoggedIn, pickWebIdUrl, provisionCode, refetchControls, transactionStore]);

  const retryConsentLoad = useCallback((allowResume = true) => {
    resumeAttemptedRef.current = !allowResume;
    prebindAttemptedRef.current = prebindAttemptedRef.current ?? currentInteractionScope() ?? consentUrl;
    setResumeState('idle');
    setPrebindState('idle');
    setFailedAction('load');
    setIsLoading(true);
    setError(null);
    void refreshConsentState(storageSelection.status === 'ready' ? storageSelection.selected : undefined)
      .catch((err: unknown) => {
        setError(safeConsentError(err, xpodConsentErrors.loadFailed));
      })
      .finally(() => setIsLoading(false));
  }, [refreshConsentState, storageSelection]);

  useEffect(() => {
    persistReturnTo(window.location.href);
    (async () => {
      try {
        await refreshConsentState(undefined, { allowPrebind: true });
      } catch (err: unknown) {
        setError(safeConsentError(err, xpodConsentErrors.loadFailed));
      } finally {
        setIsLoading(false);
      }
    })();
  }, [refreshConsentState]);

  // Account switching is owned by CSS. WebID logout is a separate Solid action.
  const handleSwitchAccount = async () => {
    clearConsentContinuation();
    clearManagementContinuation();
    setIsSwitchingAccount(true);
    try {
      await accountLogout();
      // `logout()` reports a failed CSS revocation by settling with an error
      // Account state instead of rejecting, so the switch must confirm the
      // session is actually anonymous before it leaves this page. Otherwise a
      // 5xx or offline logout would silently keep the previous Account alive.
      if (isAnonymous && !isAnonymous()) {
        throw new Error('Account sign-out did not complete');
      }
      // Back must not replay the consent screen belonging to the signed-out account.
      navigate(scopeAccountUrl('/.account/login/password/'), { replace: true });
    } catch {
      setFailedAction('switch');
      setError(xpodConsentErrors.signOutIncomplete);
    } finally {
      setIsSwitchingAccount(false);
    }
  };

  const handleGoToSignIn = () => {
    persistReturnTo(window.location.href);
    navigate(scopeAccountUrl('/.account/login/password/'));
  };

  const handleReturn = async () => {
    clearConsentContinuation();
    if (window.xpodDesktop?.cancelLogin) {
      setIsReturning(true);
      try {
        await window.xpodDesktop.cancelLogin();
      } catch {
        setFailedAction('return');
        setError(error === xpodConsentErrors.expiredInteraction ? error : xpodConsentErrors.returnFailed);
      } finally {
        setIsReturning(false);
      }
      return;
    }
    // A failed/expired interaction has no trusted client return address.
    // Leave its scoped route without replaying it through browser history.
    consumeReturnTo();
    window.location.assign(new URL('/.account/', window.location.origin).href);
  };

  const handleBackToConsent = () => {
    resumeAttemptedRef.current = true;
    setResumeState('idle');
    setPrebindState('idle');
    setError(null);
  };

  const handleCancelConsent = useCallback(async () => {
    // Cancelling the authorization invalidates any quick-create task bound to it.
    clearConsentContinuation();
    try {
      setIsCancelling(true);
      const redirectUrl = await fetchOidcCancelRedirectLocation({
        cancelUrl: scopeAccountUrl(cancelUrl),
        headers: storedAccountTokenHeaders({ 'Content-Type': 'application/json', Accept: 'application/json' }),
      });
      // The client callback still needs this transaction's original returnTo.
      // The IdP has cancelled authorization; the callback owns local cleanup.
      window.location.href = scopeAccountUrl(redirectUrl);
    } catch (err: unknown) {
      setFailedAction('cancel');
      setError(safeConsentError(err, xpodConsentErrors.cancelFailed));
    } finally {
      setIsCancelling(false);
    }
  }, [cancelUrl]);

  const handleConsent = useCallback(async (allow: boolean, selected?: WebAccountConsentSelection) => {
    if (!allow) {
      await handleCancelConsent();
      return;
    }

    try {
      setIsAuthorizing(true);
      setError(null);

      let selectedBinding: StorageBinding | undefined;
      let requestedWebId = selectedWebId;
      let requestedStorageUrl = selectedStorageUrl;
      if (selected) {
        const selectedPair = consentBindings.find((binding) =>
          storageBindingKey(binding) === selected.webIdId || storageBindingKey(binding) === selected.storageId,
        );
        if (selectedPair) {
          requestedWebId = selectedPair.webId;
          requestedStorageUrl = selectedPair.storageUrl;
          setSelectedWebId(selectedPair.webId);
          setSelectedStorageUrl(selectedPair.storageUrl);
        }
      }
      if (pendingTransaction) {
        if (storageSelection.status !== 'ready') {
          throw new Error(xpodConsentErrors.chooseStorage);
        }
        selectedBinding = storageSelection.selected;
        if (!transactionStore) {
          throw new Error(xpodConsentErrors.cannotPersistStorage);
        }
        // The transaction is read-only until this exact pair is ready. This
        // update is scoped to the active id and never consumes the record.
        transactionStore.updateSelectedStorage(pendingTransaction.id, selectedBinding);
      } else if (consentBindings.length > 0) {
        if (storageSelection.status !== 'ready') {
          throw new Error(xpodConsentErrors.chooseStorage);
        }
        selectedBinding = consentBindings.find((binding) =>
          binding.webId === requestedWebId && (!requestedStorageUrl || binding.storageUrl === requestedStorageUrl));
        if (!selectedBinding) {
          throw new Error(xpodConsentErrors.chooseStorage);
        }
      }

      if (requestedWebId && requestedWebId !== currentWebId) {
        prebindAttemptedRef.current = currentInteractionScope() ?? consentUrl;
        const pickRes = await fetch(scopeAccountUrl(pickWebIdUrl), {
          method: 'POST',
          headers: storedAccountTokenHeaders({ 'Content-Type': 'application/json', Accept: 'application/json' }),
          credentials: 'include',
          redirect: 'manual',
          body: JSON.stringify({ webId: requestedWebId, remember: true })
        });
        const pickJson = await pickRes.json().catch(() => ({})) as PickWebIdResponse;
        if (!pickRes.ok) {
          throw consentResponseError(pickJson, xpodConsentErrors.webIdSelectionFailed);
        }
        const location = typeof pickJson.location === 'string' ? pickJson.location.trim() : '';
        if (!location) throw new Error(xpodConsentErrors.missingRedirect);
        // Native resume may redirect straight to the SDK code callback or
        // open a new consent interaction. Both belong to document navigation;
        // fetching the redirect chain can fail CORS before the SDK handles it.
        window.location.assign(scopeAccountUrl(location));
        return;
      }

      await completeConsent(rememberClient);
    } catch (err: unknown) {
      setFailedAction('authorize');
      setError(safeConsentError(err, xpodConsentErrors.authorizationFailed));
    } finally {
      setIsAuthorizing(false);
    }
  }, [
    completeConsent,
    consentBindings,
    currentWebId,
    handleCancelConsent,
    pendingTransaction,
    pickWebIdUrl,
    rememberClient,
    selectedStorageUrl,
    selectedWebId,
    storageSelection,
    transactionStore,
  ]);



  const displayWebIds = resolveConsentDisplayWebIds(webIds, currentWebId, Boolean(provisionCode));
  const displayBindings = entryBinding
    ? consentBindings.filter((binding) => storageBindingKey(binding) === storageBindingKey(entryBinding))
    : consentBindings;
  // 授权流程仍然不代用户创建 Pod（设计第二部分 §4.1 / U06）：缺 Pod 时说明原因，
  // 并给出创建/管理/拒绝三个出口；创建只在用户显式点击主操作后才发生，且复用
  // 全仓唯一的受守卫创建事务（U04 / U11）。
  const showNoPodStorage = Boolean(
    !isLoading
    && !error
    && clientInfo
    && displayBindings.length === 0
    && storageSelection.status === 'empty',
  );
  const isSubmitting = isAuthorizing || isCancelling || isSwitchingAccount || isReturning;
  const hasStorageConflict = storageSelection.status === 'conflict';

  const displayOptions: WebAccountConsentOption[] = displayBindings.length > 0
    ? displayBindings.map((binding) => ({
      id: storageBindingKey(binding),
      label: binding.label ?? `${binding.webId} · ${binding.storageUrl}`,
      webId: binding.webId,
      storageUrl: binding.storageUrl,
    }))
    : displayWebIds.map((webId) => ({ id: webId, label: webId, webId }));
  const selectedBinding = displayBindings.find((binding) => binding.webId === selectedWebId && binding.storageUrl === selectedStorageUrl)
    ?? displayBindings.find((binding) => binding.webId === selectedWebId);
  const selectedOptionId = displayBindings.length > 1 && storageSelection.status !== 'ready'
    ? ''
    : selectedBinding
      ? storageBindingKey(selectedBinding)
      : selectedWebId;
  // 只有"冲突/绑定异常"仍走存储引导视图；"完全没有 Pod"由 showNoPodStorage 处理，
  // 在那里由用户显式决定是否创建第一个 Pod（设计第二部分 §4.1 / U06 的显式例外）。
  const showStorageBootstrap = hasStorageConflict
    || (displayBindings.length === 0 && storageSelection.status === 'error');


  // 缺 Pod 的主操作进入 Consent 专用的轻量快速创建页（`/.account/create-pod/`），
  // 并把当前 Account + 原 interaction + 校验过的回程地址 + TTL 一次性续接一起带过去。
  // 轻页只提交本次创建所需字段，创建事务仍由全仓唯一的受守卫 prepare+POST 负责。
  const handleGoToCreatePod = useCallback(() => {
    const accountId = resolveAuthoritativeAccountId(controls, identity);
    const interaction = currentInteractionScope();
    if (!accountId || !interaction
      || !saveConsentContinuation({ accountId, interaction, returnTo: `${interaction}/oidc/consent/` })) {
      setFirstPodError(xpodFirstPodErrors.accountIdentityMissing);
      return;
    }
    clearManagementContinuation();
    navigate(scopeAccountUrl('/.account/create-pod/'));
  }, [controls, identity, navigate]);

  // 完整管理是明确的次要出口：保留当前 Account + 原 interaction + 回程地址 + TTL，
  // Web 轻量桌面入口或桌面管理页验证原任务后，回到同一个 Consent。
  const handleGoToPodManagement = () => {
    const accountId = resolveAuthoritativeAccountId(controls, identity);
    const interaction = currentInteractionScope();
    if (!accountId || !interaction
      || !saveConsentContinuation({ accountId, interaction, returnTo: `${interaction}/oidc/consent/` })) {
      setFirstPodError(xpodFirstPodErrors.accountIdentityMissing);
      return;
    }
    clearManagementContinuation();
    if (getXpodAuthSurfaceHost() === 'window') navigate(scopeAccountUrl('/.account/manage-pod/'));
    else window.location.assign('/settings/pod');
  };

  // Manage the account elsewhere and come back: the interaction and its return address are kept.
  const handleManageAccount = () => {
    persistReturnTo(window.location.href);
    navigate(scopeAccountUrl('/.account/account/'));
  };

  const interactionExpired = error === xpodConsentErrors.expiredInteraction;
  useEffect(() => {
    if (interactionExpired) clearConsentContinuation();
  }, [interactionExpired]);
  const needsSignIn = !isLoggedIn || error === xpodConsentErrors.signInRequired;
  const showFailure = Boolean(error && (
    interactionExpired || failedAction !== 'load' || resumeState === 'failed' || prebindState === 'failed' || !clientInfo
  ));
  const canReturnToConsent = Boolean(clientInfo && displayOptions.length > 0 && !interactionExpired && !needsSignIn);
  const returnLabel = window.xpodDesktop?.cancelLogin ? '返回应用' : '返回账号';
  const retryFailure = () => {
    if (failedAction === 'cancel') void handleCancelConsent();
    else if (failedAction === 'switch') void handleSwitchAccount();
    else if (failedAction === 'return') void handleReturn();
    else retryConsentLoad(failedAction !== 'authorize');
  };

  const waiting = isLoading || resumeState === 'pending' || prebindState === 'pending';
  const contentAvailable = !needsSignIn && !interactionExpired && !waiting;
  const noPodVisible = contentAvailable && showNoPodStorage;
  const consentVisible = contentAvailable && !showNoPodStorage && !showFailure && !showStorageBootstrap;
  const clientName = clientInfo?.client_name || consentClientHost(clientInfo) || xpodConsentCopy.applicationFallback;
  const consentScopes = useMemo(() => resolveConsentScopes(clientInfo), [clientInfo]);
  const wording = resolvePodSignInCopy('zh-CN');
  const serviceHost = window.location.host;
  const noWebIdCopy = accountWebIds === 'present'
    ? {
      noWebIdTitle: xpodConsentCopy.noWebIdPresentTitle,
      noWebIdLead: xpodConsentCopy.noWebIdPresentLead,
    }
    : accountWebIds === 'unknown'
      ? {
        noWebIdTitle: xpodConsentCopy.noWebIdUnknownTitle,
        noWebIdLead: xpodConsentCopy.noWebIdUnknownLead,
      }
      : undefined;
  const consentWebIds = displayOptions.map((option) => {
    const binding = displayBindings.find((candidate) => storageBindingKey(candidate) === option.id);
    const kind = xpodStorageLocationKind(option.storageUrl);
    return {
      id: option.id,
      displayName: binding?.label ?? webIdShortName(option.webId ?? option.id),
      shortName: webIdShortName(option.webId ?? option.id),
      webId: option.webId,
      storage: { kind, label: kind === 'cloud' ? wording.storageCloud : wording.storageEdge },
    };
  });

  return (
    // The consent and no-WebID views bring their own service bar and heading.
    // §4/§11.1/§13.11: the native desktop authentication surface fills the
    // host-selected 440x620 window; only a browser document is the two-column page.
    <XpodAccountPageSurface
      title={xpodConsentCopy.surfaceTitle}
      presentation={getXpodAuthSurfaceHost() === 'window' ? 'compact' : 'standard'}
      bare={noPodVisible || consentVisible}
    >
      <div className="flex min-h-0 flex-1 flex-col gap-4">
      {interactionExpired ? (
        <WebAccountFailureView
          title="授权请求已失效"
          description={error}
          primaryLabel={failedAction === 'return' ? '重试返回' : returnLabel}
          onPrimary={() => void handleReturn()}
          pending={isSubmitting}
        />
      ) : needsSignIn && !(error && failedAction !== 'load') ? (
        <WebAccountFailureView
          title={xpodConsentCopy.signInRequiredTitle}
          description={xpodConsentCopy.signInRequiredDescription}
          primaryLabel={xpodConsentCopy.goToSignIn}
          onPrimary={handleGoToSignIn}
          secondaryLabel={returnLabel}
          onSecondary={() => void handleReturn()}
          pending={isSubmitting}
        />
      ) : showFailure ? (
        <WebAccountFailureView
          title={xpodConsentCopy.unavailableTitle}
          description={error}
          primaryLabel={failedAction === 'cancel' ? '重试取消' : failedAction === 'return' ? '重试返回' : xpodConsentCopy.tryAgain}
          onPrimary={retryFailure}
          secondaryLabel={canReturnToConsent ? '返回授权' : returnLabel}
          onSecondary={canReturnToConsent ? handleBackToConsent : () => void handleReturn()}
          pending={isSubmitting || isLoading}
        />
      ) : error && !showStorageBootstrap ? (
        <WebAccountErrorBanner error={error} onDismiss={() => setError(null)} dismissLabel={xpodConsentCopy.dismiss} />
      ) : null}
      {(showFailure || needsSignIn) && !interactionExpired ? (
        <div className="flex flex-wrap justify-center gap-2">
          <Button type="button" variant="ghost" disabled={isSubmitting || isLoading}
            onClick={() => void handleCancelConsent()}>
            {isCancelling ? '正在取消…' : '取消授权'}
          </Button>
          {isLoggedIn ? (
            <Button type="button" variant="ghost" disabled={isSubmitting || isLoading}
              onClick={() => void handleSwitchAccount()}>{xpodConsentCopy.switchAccountLabel}</Button>
          ) : null}
          {canReturnToConsent && window.xpodDesktop?.cancelLogin ? (
            <Button type="button" variant="ghost" disabled={isSubmitting || isLoading}
              onClick={() => void handleReturn()}>{returnLabel}</Button>
          ) : null}
        </div>
      ) : null}
      {!needsSignIn && !interactionExpired ? (waiting ? (
        <WebAccountRestoringView label={xpodConsentCopy.restoring} />
      ) : showNoPodStorage ? (
        // 没有可用绑定不代表账号没有任何 WebID：可能已有 WebID 但数据存在别处，
        // 也可能状态不明确。这里可以起名并创建，创建走轻量快速创建页（受守卫的一次性续接）；
        // 也可去账号页存到边缘设备，或拒绝。
        <>
          <IdpNoWebIdView
            serviceName="Xpod"
            serviceHost={serviceHost}
            serviceIcon={<XpodDeploymentIdentity />}
            appName={clientName}
            copy={noWebIdCopy}
            error={firstPodError ?? undefined}
            pending={isSubmitting}
            onCreate={handleGoToCreatePod}
            onChooseOtherLocation={handleManageAccount}
          />
          <div className="flex flex-wrap justify-center gap-2">
            <Button type="button" variant="ghost" className="h-9 rounded-lg px-2"
              disabled={isSubmitting} onClick={() => void handleCancelConsent()}>
              {xpodConsentCopy.denyLabel}
            </Button>
          </div>
        </>
      ) : showFailure ? null : (
        <div className="flex min-h-0 flex-1 flex-col gap-4">
          {!showStorageBootstrap ? (
            <ConsentView
              serviceName="Xpod"
              serviceHost={serviceHost}
              serviceIcon={<XpodDeploymentIdentity />}
              app={{
                name: clientName,
                host: consentClientHost(clientInfo),
                clientId: clientInfo?.client_id,
                // The account service does not report a verification result yet.
                verified: false,
              }}
              webIds={consentWebIds}
              selectedWebId={selectedOptionId}
              scopes={consentScopes}
              rememberChoice={rememberClient}
              allowRememberChoice
              pending={isAuthorizing ? 'approve' : isCancelling ? 'deny' : undefined}
              disabled={isSubmitting}
              approveDisabled={!displayOptions.some((option) => option.id === selectedOptionId)}
              automationSelectId="oidc-consent-webid"
              onSelectWebId={(optionId) => {
                const binding = displayBindings.find((candidate) => storageBindingKey(candidate) === optionId);
                if (binding) {
                  explicitBindingRef.current = binding;
                  setSelectedWebId(binding.webId);
                  setSelectedStorageUrl(binding.storageUrl);
                  setStorageSelection({ status: 'ready', selected: binding });
                } else {
                  explicitBindingRef.current = undefined;
                  setSelectedWebId(optionId);
                  setSelectedStorageUrl('');
                }
              }}
              onRememberChange={setRememberClient}
              onApprove={() => void handleConsent(true, { webIdId: selectedOptionId, rememberClient })}
              onDeny={() => void handleConsent(false)}
              onManageAccount={handleManageAccount}
              onSwitchAccount={() => void handleSwitchAccount()}
            />
          ) : null}
          {showStorageBootstrap ? (
            // 冲突/绑定异常只给"重试/换账号/前往 Pod 管理"（设计第一部分 C7、第二部分 §4.1 / U06）：
            // 授权页在这里不提供创建动作，修复绑定由 Pod 管理页显式完成。
            <WebAccountFailureView
              title={hasStorageConflict ? xpodConsentCopy.conflictMessage : xpodConsentCopy.unavailableTitle}
              description={storageSelection.status === 'conflict' || storageSelection.status === 'error'
                ? storageSelection.message
                : error}
              primaryLabel={xpodConsentCopy.retryLabel}
              onPrimary={() => retryConsentLoad(true)}
              secondaryLabel={xpodConsentCopy.switchAccountLabel}
              onSecondary={handleSwitchAccount}
              tertiaryLabel={xpodConsentCopy.goToPodManagementLabel}
              onTertiary={handleGoToPodManagement}
              pending={isSubmitting}
            />
          ) : null}
        </div>
      )) : null}
      </div>
    </XpodAccountPageSurface>
  );
}
