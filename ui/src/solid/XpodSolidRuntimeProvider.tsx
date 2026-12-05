import desktopClient from '../../../src/identity/oidc/xpod-desktop-client.json';
import {
  SolidRuntimeProvider,
  type OpenPodRuntime,
  type SolidSessionSnapshot,
  type StorageBinding,
} from '@undefineds.co/solid-sdk';
import { type SolidDatabase } from '@undefineds.co/drizzle-solid';
import { useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { AiClientConfigurationCapability } from '@undefineds.co/extension-sdk/web';
import type { WebIdLoginTransaction } from '@undefineds.co/solid-sdk';
import {
  clearXpodSelectedStorage,
  readXpodSelectedStorage,
} from '../auth/xpod-login-transaction';
import {
  getXpodSolidRuntimeValue,
  clearStoredXpodOidcIssuer,
  isCurrentXpodSessionSnapshot,
  normalizeXpodLoginTransaction,
  resolveXpodLoginContext,
  safeAuthError,
  snapshotToState,
  withXpodProvisionScope,
  XpodSolidRuntimeContext,
  type XpodSolidRuntimeCore,
  type XpodSolidRuntimeValue,
} from './XpodSolidRuntime';
import {
  currentHostLocalPodRoutes,
  fetchCurrentProvisionRouteStatus,
  provisionLocalPodRoutes,
  type XpodProvisionRouteStatus,
} from './xpod-local-route';
import {
  createHostedPlatformModels,
  hostedPlatformBinding,
  resolveHostedPlatformAuthority,
  withHostedPlatformInference,
  type HostedPlatformBinding,
} from './hosted-platform-models';
import { resolveOnDemandSessionCapability } from '../auth/ondemand-session-credential';
import {
  createSessionRequestCredential,
  withRequestPodAuthorization,
  type SessionRequestCredential,
} from '../auth/session-request-credential';
import { AuthContext } from '../context/AuthContextValue';

export function XpodSolidRuntimeProvider({
  children,
  value,
}: {
  children: ReactNode;
  value?: XpodSolidRuntimeCore;
}) {
  const runtime = value ?? getXpodSolidRuntimeValue();
  const runtimeStorage = useMemo(() => runtime.storage ?? {}, [runtime]);
  const initialProviderSession = useMemo(() => currentProviderSession(runtime), [runtime]);
  const [snapshot, setSnapshot] = useState(initialProviderSession.snapshot);
  const [issuer, setIssuer] = useState(initialProviderSession.issuer);
  const [currentPod, setCurrentPod] = useState<OpenPodRuntime<SolidDatabase>>();
  const [selectedStorage, setSelectedStorage] = useState<StorageBinding>();
  const [podError, setPodError] = useState<{ webId: string; error: Error }>();
  const [podOpenAttempt, setPodOpenAttempt] = useState(0);
  const [aiClientConfiguration, setAiClientConfiguration] =
    useState<Pick<AiClientConfigurationCapability, 'available' | 'authority' | 'manualInstructions'>>();
  /**
   * The Cloud pairing this node reported for the current identity. It is set by
   * the same bounded preflight that discovers Pod routes, so it is cleared with
   * them: a stale pairing must never outlive the session that read it.
   */
  const [hostedProvision, setHostedProvision] = useState<HostedProvision | undefined>(() => {
    // A restored or redirected session may already carry the preflight that ran
    // during login. Seeding from it keeps the pair available on the first
    // authenticated render instead of waiting for the Pod effect.
    const status = runtime.getProvisionRouteStatus?.();
    const current = runtime.session.getSnapshot();
    return status && current.status === 'authenticated'
      ? hostedProvisionFrom(current.webId, status)
      : undefined;
  });
  const snapshotRef = useRef(snapshot);
  const rejectedSessionRef = useRef(initialProviderSession.rejected);
  const rejectedSessionResetRef = useRef<Promise<void> | undefined>(undefined);

  const exposedFetch = useCallback<typeof fetch>(async (input, init) => {
    if (rejectedSessionRef.current) {
      return Promise.reject(REJECTED_SESSION_FETCH_ERROR);
    }
    return init === undefined
      ? runtime.session.fetch(input)
      : runtime.session.fetch(input, init);
  }, [runtime.session]);

  // Public/session fetch retains anonymous semantics. Pod and business work
  // receives a capability revoked by the SDK when its session ends or changes.
  const boundFetch = useMemo(() => snapshot.status === 'authenticated'
    ? runtime.session.createAuthenticatedFetch(snapshot.webId)
    : undefined, [runtime.session, snapshot]);
  const authenticatedFetch = useCallback<typeof fetch>(async (input, init) => {
    if (!boundFetch || rejectedSessionRef.current) throw REJECTED_SESSION_FETCH_ERROR;
    return init === undefined ? boundFetch(input) : boundFetch(input, init);
  }, [boundFetch]);

  const clearRejectedSession = useCallback(() => {
    if (rejectedSessionResetRef.current) return rejectedSessionResetRef.current;

    const reset = (async () => {
      try {
        await runtime.session.logout();
        const resetSnapshot = runtime.session.getSnapshot();
        if (resetSnapshot.status !== 'authenticated'
          || isCurrentXpodSessionSnapshot(
            resetSnapshot,
            runtime.getIssuer(),
            runtime.getExpectedIssuer?.() ?? window.location.origin,
          )) {
          rejectedSessionRef.current = false;
        }
      } catch {
        // A rejected provider must remain unusable even if its logout endpoint
        // is unavailable. The host clears all local runtime state below.
      } finally {
        const anonymous = { status: 'anonymous' } as const;
        runtime.pod.clear();
        clearXpodSelectedStorage({ storage: runtimeStorage.selectedStorage });
        clearStoredXpodOidcIssuer(runtimeStorage.issuer);
        runtime.setIssuer(undefined);
        snapshotRef.current = anonymous;
        setSnapshot(anonymous);
        setIssuer(undefined);
        setCurrentPod(undefined);
        setSelectedStorage(undefined);
        setPodError(undefined);
        setAiClientConfiguration(undefined);
      }
    })().finally(() => {
      if (rejectedSessionResetRef.current === reset) {
        rejectedSessionResetRef.current = undefined;
      }
    });
    rejectedSessionResetRef.current = reset;
    return reset;
  }, [runtime, runtimeStorage.issuer, runtimeStorage.selectedStorage]);

  // Discover the Account capability inside the first credential request. A child can fetch
  // immediately on mount, before effects run; discovery and issuance share one pending promise.
  const account = useContext(AuthContext);
  const accountIndex = account?.idpIndex;
  const registerAccountSession = account?.registerAccountSession;
  useLayoutEffect(() => {
    if (!registerAccountSession || snapshot.status !== 'authenticated' || !issuer || rejectedSessionRef.current) return;
    return registerAccountSession({
      issuer,
      fetch: authenticatedFetch,
      assertCurrent: () => {
        if (rejectedSessionRef.current || runtime.session.getSnapshot() !== snapshot || runtime.getIssuer() !== issuer) {
          throw new Error('Solid 会话已改变，请重新打开账号操作。');
        }
      },
    });
  }, [authenticatedFetch, issuer, registerAccountSession, runtime, snapshot]);
  const boundWebId = snapshot.status === 'authenticated' ? snapshot.webId : undefined;
  const accountCollection = account?.controls?.account?.clientCredentials;
  const accountWebId = account?.identity?.webId;
  const bindAccountCapability = account?.bindAccountCapability;
  const accountBinding = useMemo(() => accountCollection && accountWebId && accountWebId === boundWebId && bindAccountCapability
    ? { collection: accountCollection, webId: accountWebId, assertCurrent: bindAccountCapability(), fetch: plainFetch }
    : undefined, [accountCollection, accountWebId, bindAccountCapability, boundWebId]);
  const requestCredential = useMemo(() => {
    const assertSession = () => {
      if (runtime.session.getSnapshot() !== snapshot) {
        throw new Error('Solid 会话已改变，请重新打开客户端凭据操作。');
      }
    };
    return createSessionRequestCredential({
      webId: boundWebId,
      resolveCapability: () => resolveOnDemandSessionCapability({
        accountIndex,
        webId: boundWebId,
        binding: accountBinding,
        accountFetch: plainFetch,
        sessionFetch: boundFetch,
        assertCurrent: assertSession,
      }),
    });
  }, [accountBinding, accountIndex, boundFetch, boundWebId, runtime.session, snapshot]);
  // StrictMode replays effects without ending the mounted session. Cancel only that synthetic
  // cleanup; a replaced credential or an actual unmount still releases its own resource.
  const pendingRelease = useRef<{ credential: SessionRequestCredential; cancelled: boolean } | undefined>(undefined);
  useEffect(() => {
    if (pendingRelease.current?.credential === requestCredential) pendingRelease.current.cancelled = true;
    return () => {
      const release = { credential: requestCredential, cancelled: false };
      pendingRelease.current = release;
      queueMicrotask(() => {
        if (!release.cancelled) void requestCredential.release().catch(() => undefined);
      });
    };
  }, [requestCredential]);

  // API calls that open the user's Pod retry with this session's request credential; Pod traffic,
  // capability calls and other origins keep using the session itself. The retry leaves the session
  // transport behind, because that transport would replace the credential with the session's own
  // token - the very token the server just refused.
  const podAuthorizedFetch = useCallback<typeof fetch>(
    (input, init) => withRequestPodAuthorization(
      authenticatedFetch,
      () => requestCredential.authorization(),
      runtime.transportFetch ?? plainFetch,
      window.location.origin,
      runtime.resolveLocalUrl,
    )(input, init),
    [authenticatedFetch, requestCredential, runtime],
  );
  const authorizedSessionFetch = useCallback<typeof fetch>((input, init) => withRequestPodAuthorization(
    exposedFetch,
    () => requestCredential.authorization(),
    runtime.transportFetch ?? plainFetch,
    window.location.origin,
    runtime.resolveLocalUrl,
  )(input, init), [exposedFetch, requestCredential, runtime]);
  const exposedSession = useMemo(() => ({
    ...runtime.session,
    fetch: authorizedSessionFetch,
    getSnapshot: () => snapshotRef.current,
  }), [authorizedSessionFetch, runtime.session]);

  /**
   * What this session may do against the configured Cloud platform, resolved
   * from facts this host already verified: the live authenticated issuer, the
   * node's own reported pairing, and the opened Pod.
   *
   * The adapter signs each request with `authenticatedFetch`, whose revocable
   * capability belongs to this exact WebID: a replaced session fails before the
   * request is made rather than reusing the previous owner's grant.
   */
  const hostedBinding = useMemo<HostedPlatformBinding | undefined>(() => {
    if (snapshot.status !== 'authenticated' || rejectedSessionRef.current) return undefined;
    // A pairing read for another owner is not this session's pairing.
    const provision = hostedProvision?.webId === snapshot.webId ? hostedProvision : undefined;
    // An unread pairing is not an unmanaged one: the node may well be
    // Cloud-paired and only the probe failed or has not settled. Platform ids
    // then fail locally instead of being answered by a Gateway that cannot sign
    // for them. `not_managed` is only reported once the node itself said so.
    if (provision?.status !== 'verified') {
      return { status: 'unavailable', reason: 'unverified_pairing' };
    }
    const activeIssuer = issuer ?? runtime.getIssuer();
    const resolution = resolveHostedPlatformAuthority({
      webId: snapshot.webId,
      ...(activeIssuer ? { issuer: activeIssuer } : {}),
      ...(provision?.issuer ? { configuredIssuer: provision.issuer } : {}),
      ...(provision?.cloudUrl ? { cloudUrl: provision.cloudUrl } : {}),
      managed: provision?.managed,
      ...(typeof window === 'undefined' ? {} : { pageOrigin: window.location.origin }),
      ...(currentPod ? { podUrl: currentPod.podUrl } : {}),
    });
    if (resolution.status !== 'ready') {
      return hostedPlatformBinding(resolution, undefined);
    }
    return hostedPlatformBinding(resolution, createHostedPlatformModels({
      authority: resolution.authority,
      session: {
        authorizedFetch: authenticatedFetch,
        currentOwner: () => {
          const current = runtime.session.getSnapshot();
          // The snapshot object is the SDK's authentication generation: a new
          // login for the same WebID publishes a new one, so a response minted
          // for the previous generation cannot be inherited by this one.
          return current.status === 'authenticated'
            ? { webId: current.webId, issuer: runtime.getIssuer(), sessionSnapshot: current }
            : {};
        },
      },
    }));
  }, [authenticatedFetch, currentPod, hostedProvision, issuer, runtime, snapshot]);
  // A new binding is a new product fetch: callers keyed on `runtime.fetch` (the
  // AI Connection client, the readiness probe) are rebuilt with it, and the
  // fetch itself registers that same binding for its directory reader, so the
  // two can never disagree about the session they belong to.
  const hostedPlatformFetch = useMemo(() => withHostedPlatformInference(
    podAuthorizedFetch,
    () => hostedBinding,
    { localOrigin: window.location.origin },
  ), [hostedBinding, podAuthorizedFetch]);

  useEffect(() => {
    const projectSnapshot = (nextSnapshot: SolidSessionSnapshot) => {
      const nextIssuer = runtime.getIssuer();
      if (!isCurrentXpodSessionSnapshot(
        nextSnapshot,
        nextIssuer,
        runtime.getExpectedIssuer?.() ?? window.location.origin,
      )) {
        rejectedSessionRef.current = true;
        void clearRejectedSession();
        return;
      }
      if (nextSnapshot.status === 'authenticated') {
        rejectedSessionRef.current = false;
      }
      const previousSnapshot = snapshotRef.current;
      snapshotRef.current = nextSnapshot;
      setSnapshot(nextSnapshot);
      setIssuer(nextIssuer);
      if (nextSnapshot.status !== 'authenticated') {
        runtime.setLocalPodRoutes?.(undefined);
        runtime.setLocalPodRoutesRefresh?.(undefined);
        setCurrentPod(undefined);
        if (nextSnapshot.status !== 'expired') setSelectedStorage(undefined);
        setPodError(undefined);
        setAiClientConfiguration(undefined);
        setHostedProvision(undefined);
        runtime.pod.clear();
      } else if (previousSnapshot !== nextSnapshot) {
        setCurrentPod(undefined);
        setSelectedStorage(undefined);
        setPodError(undefined);
        setAiClientConfiguration(undefined);
        setHostedProvision(undefined);
        runtime.pod.clear(previousSnapshot.status === 'authenticated'
          ? { webId: previousSnapshot.webId }
          : undefined);
      }
    };
    const unsubscribe = runtime.session.subscribe(projectSnapshot);
    // Child route boundaries can restore synchronously before this parent
    // effect subscribes. Project the settled snapshot once after subscribing
    // so no authenticated transition is lost between render and effect setup.
    projectSnapshot(runtime.session.getSnapshot());
    return unsubscribe;
  }, [clearRejectedSession, runtime, runtimeStorage]);

  useEffect(() => {
    if (rejectedSessionRef.current) void clearRejectedSession();
  }, [clearRejectedSession]);

  useEffect(() => {
    if (snapshot.status !== 'authenticated') {
      return;
    }

    let cancelled = false;
    // One owner for every route probe this session starts: the pre-open
    // discovery, the routes read for the opened Pod, and the transport's later
    // refresh. Tearing the session down aborts all of them so a hung
    // `/provision/status` or a late answer cannot outlive the identity that
    // asked for it.
    const routeDiscovery = new AbortController();
    const rememberedBinding = readXpodSelectedStorage({
      storage: runtimeStorage.selectedStorage,
      origin: typeof window === 'undefined' ? undefined : window.location.origin,
      webId: snapshot.webId,
    });
    const openArgs = {
      webId: snapshot.webId,
      ...(rememberedBinding ? { podUrl: rememberedBinding.storageUrl } : {}),
      fetch: podAuthorizedFetch,
    };
    void (async () => {
      try {
        // Register the bounded, cancellable route discovery before every first Pod read,
        // including remembered bindings whose canonical public address is unavailable.
        const provisionStatus = runtime.getProvisionRouteStatus?.() ?? await fetchCurrentProvisionRouteStatus(fetch, {
          signal: routeDiscovery.signal,
        });
        if (cancelled) return;
        // The hosted authority is recorded with the same preflight that owned
        // the route probe: one read of this node's own facts per session, and a
        // later session can never inherit them.
        setHostedProvision(hostedProvisionFrom(snapshot.webId, provisionStatus));
        runtime.setLocalPodRoutes?.(provisionLocalPodRoutes(
          rememberedBinding?.storageUrl ?? provisionStatus.storageRoot,
          provisionStatus,
        ));
        const opened = await runtime.pod.open(openArgs);
        const localRoutes = provisionLocalPodRoutes(opened.podUrl, provisionStatus);
        if (cancelled) return;
        runtime.setLocalPodRoutes?.(localRoutes);
        // The transport asks for this when the route it used stops answering: a
        // tunnel the user just started, or a LAN address that changed, is picked
        // up without reloading the app.
        runtime.setLocalPodRoutesRefresh?.(async () => {
          const refreshed = await currentHostLocalPodRoutes(opened.podUrl, fetch, {
            signal: routeDiscovery.signal,
          });
          if (cancelled) return;
          runtime.setLocalPodRoutes?.(refreshed);
        });
        if (!cancelled) {
          if (rememberedBinding && (
            opened.webId !== rememberedBinding.webId
            || !sameUrl(opened.podUrl, rememberedBinding.storageUrl)
          )) {
            clearXpodSelectedStorage({ storage: runtimeStorage.selectedStorage });
            setCurrentPod(undefined);
            setSelectedStorage(undefined);
            setPodError({ webId: snapshot.webId, error: new Error('Selected Pod binding mismatch') });
            return;
          }
          setCurrentPod(opened);
          setSelectedStorage(rememberedBinding ?? { webId: opened.webId, storageUrl: opened.podUrl });
          setPodError(undefined);
        }
      } catch (error: unknown) {
        if (!cancelled) {
          setPodError({
            webId: snapshot.webId,
            error: error instanceof Error ? error : new Error(String(error)),
          });
        }
      }
    })();

    return () => {
      cancelled = true;
      routeDiscovery.abort();
      // The routes and the way to re-discover them belong to one open Pod; a
      // later session must not refresh through this one's registration.
      runtime.setLocalPodRoutesRefresh?.(undefined);
    };
  }, [podAuthorizedFetch, podOpenAttempt, runtime, runtimeStorage.selectedStorage, snapshot]);

  const retryPodOpen = useCallback(() => {
    setPodError(undefined);
    setPodOpenAttempt((attempt) => attempt + 1);
  }, []);

  const authenticatedWebId = snapshot.status === 'authenticated' ? snapshot.webId : undefined;

  useEffect(() => {
    if (!authenticatedWebId) return;
    let cancelled = false;
    void discoverAiClientConfigurationCapability(authenticatedFetch).then((capability) => {
      if (!cancelled && runtime.session.getSnapshot().status === 'authenticated' &&
        runtime.session.getSnapshot().webId === authenticatedWebId) {
        setAiClientConfiguration(capability);
      }
    });

    return () => {
      cancelled = true;
    };
  }, [authenticatedFetch, authenticatedWebId, runtime]);

  const xpodRuntime = useMemo<XpodSolidRuntimeValue>(() => {
    const activeIssuer = issuer ?? runtime.getIssuer();
    const activePodError = snapshot.status === 'authenticated' && podError?.webId === snapshot.webId
      ? podError
      : undefined;
    // Pod failures stay out of the WebID session state: the session is still
    // authenticated, and boundaries must offer "retry Pod" rather than a
    // misleading full re-login.
    const state = snapshotToState(snapshot, currentPod, activeIssuer);

    return {
      session: exposedSession,
      pod: runtime.pod,
      // The product fetch: Pod/business calls exactly as before, plus the one
      // canonical platform Chat request this session can sign for Cloud.
      fetch: hostedPlatformFetch,
      transportFetch: runtime.transportFetch ?? plainFetch,
      state: state.status === 'error' ? { ...state, error: safeAuthError(state.error) } : state,
      webId: state.webId,
      podUrl: state.podUrl,
      issuer: state.issuer,
      currentPod,
      selectedStorage,
      ...(activePodError ? { podError: activePodError } : {}),
      retryPodOpen,
      aiClientConfiguration,
      // Bound here rather than passed by reference: the value is handed to
      // callers that do not share the core object.
      resolveLocalUrl: (url: string) => runtime.resolveLocalUrl(url),
      requestPodAuthorization: () => requestCredential.authorization(),
      requestPodApiKey: () => requestCredential.apiKey(),
      login: async (transaction: WebIdLoginTransaction) => {
        const validated = normalizeXpodLoginTransaction(transaction);
        const loginContext = await resolveXpodLoginContext(
          validated.route.identityProvider.url,
          fetch,
        );
        const oidcIssuer = loginContext.oidcIssuer;
        if (!oidcIssuer) throw new TypeError('Xpod login route has no valid issuer');
        const redirectUrl = new URL('/auth/callback', window.location.origin);
        const desktopClientId = globalThis.xpodDesktop
          ? desktopClient.client_id
          : undefined;
        try {
          await runtime.session.login({
            ...(desktopClientId ? { clientId: desktopClientId } : {}),
            oidcIssuer,
            redirectUrl: redirectUrl.toString(),
            handleRedirect: (authorizationUrl) => {
                runtime.setIssuer(oidcIssuer);
                setIssuer(oidcIssuer);
                const authorization = new URL(authorizationUrl);
                if (validated.prompt) {
                  authorization.searchParams.set('prompt', validated.prompt);
                } else if (desktopClientId && authorization.searchParams.get('prompt') === 'consent') {
                  // Inrupt defaults every interactive login to forced consent.
                  // A fixed app identity lets the IdP decide whether
                  // its grant is sufficient; new grants still require consent.
                  authorization.searchParams.delete('prompt');
                }
                window.location.assign(loginContext.provisionCode
                  ? withXpodProvisionScope(authorization.href, loginContext.provisionCode)
                  : authorization.href);
              },
          });
          runtime.setIssuer(oidcIssuer);
          setIssuer(oidcIssuer);
        } catch (error) {
          // Inrupt wraps dynamic-registration and persistence failures in a
          // generic `Client registration failed` error. Keep the nested cause
          // in developer diagnostics while the product surface stays concise.
          console.error('[XpodSolidRuntimeProvider] WebID login failed', error,
            error instanceof Error ? error.cause : undefined);
          throw error;
        }
      },
      logout: async () => {
        await requestCredential.release().catch(() => undefined);
        await runtime.session.logout();
        runtime.pod.clear();
        clearXpodSelectedStorage({ storage: runtimeStorage.selectedStorage });
        clearStoredXpodOidcIssuer(runtimeStorage.issuer);
        setCurrentPod(undefined);
        setSelectedStorage(undefined);
        setAiClientConfiguration(undefined);
        setHostedProvision(undefined);
      },
    };
  }, [aiClientConfiguration, currentPod, exposedSession, hostedPlatformFetch, issuer, podError, requestCredential, retryPodOpen, runtime, runtimeStorage, selectedStorage, snapshot]);

  return (
    <SolidRuntimeProvider value={{ session: exposedSession, pod: runtime.pod, currentPod }}>
      <XpodSolidRuntimeContext.Provider value={xpodRuntime}>
        {children}
      </XpodSolidRuntimeContext.Provider>
    </SolidRuntimeProvider>
  );
}

const ANONYMOUS_SNAPSHOT = { status: 'anonymous' } as const satisfies SolidSessionSnapshot;
const REJECTED_SESSION_FETCH_ERROR = new Error('Xpod session is unavailable');

/**
 * A transport that attaches no credential of its own, for the one retry that carries a request
 * credential the caller was handed. A session-bound transport would overwrite that header.
 */
const plainFetch: typeof fetch = (input, init) => globalThis.fetch(input, init);

function currentProviderSession(runtime: XpodSolidRuntimeCore): {
  snapshot: SolidSessionSnapshot;
  issuer: string | undefined;
  rejected: boolean;
} {
  const snapshot = runtime.session.getSnapshot();
  const issuer = runtime.getIssuer();
  return isCurrentXpodSessionSnapshot(
    snapshot,
    issuer,
    runtime.getExpectedIssuer?.() ?? window.location.origin,
  )
    ? { snapshot, issuer, rejected: false }
    : { snapshot: ANONYMOUS_SNAPSHOT, issuer: undefined, rejected: true };
}

/**
 * What the node's own `/provision/status` said about the Cloud pairing.
 *
 * `unverified` is deliberately separate from `unmanaged`: a probe that failed
 * says nothing about whether this node is Cloud-paired, and treating it as
 * "unmanaged" would route platform ids to a Gateway that cannot sign for them.
 */
type HostedProvision =
  | { readonly status: 'verified'; readonly webId: string; readonly managed: boolean; readonly issuer?: string; readonly cloudUrl?: string }
  | { readonly status: 'unverified'; readonly webId: string };

function hostedProvisionFrom(webId: string, provisionStatus: XpodProvisionRouteStatus): HostedProvision {
  if (provisionStatus.managed === undefined) {
    return { status: 'unverified', webId };
  }
  return {
    status: 'verified',
    webId,
    managed: provisionStatus.managed === true,
    ...(provisionStatus.oidcIssuer ? { issuer: provisionStatus.oidcIssuer } : {}),
    ...(provisionStatus.cloudUrl ? { cloudUrl: provisionStatus.cloudUrl } : {}),
  };
}

function sameUrl(left: string, right: string): boolean {
  try {
    return new URL(left).href === new URL(right).href;
  } catch {
    return left === right;
  }
}

async function discoverAiClientConfigurationCapability(
  fetchImpl: typeof fetch,
): Promise<Pick<AiClientConfigurationCapability, 'available' | 'authority' | 'manualInstructions'>> {
  try {
    const capabilityUrl = new URL('/api/ai/client-configuration/capability', window.location.href).toString();
    const response = await fetchImpl(capabilityUrl, {
      method: 'GET',
      credentials: 'include',
      headers: { accept: 'application/json' },
    });
    if (!response.ok || !response.headers.get('content-type')?.includes('application/json')) {
      await response.arrayBuffer().catch(() => undefined);
      return manualAiClientConfigurationCapability();
    }
    const payload = await response.json() as unknown;
    if (isRecord(payload) && payload.available === true && payload.authority === 'local-filesystem') {
      return {
        available: true,
        authority: 'local-filesystem',
        manualInstructions: typeof payload.manualInstructions === 'string'
          ? payload.manualInstructions
          : manualAiClientConfigurationCapability().manualInstructions,
      };
    }
  } catch {
    // Capability discovery is optional; unsupported hosts fall back to manual setup.
  }
  return manualAiClientConfigurationCapability();
}

function manualAiClientConfigurationCapability(): Pick<AiClientConfigurationCapability, 'available' | 'authority' | 'manualInstructions'> {
  return {
    available: false,
    manualInstructions: 'manual client setup is available',
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}
