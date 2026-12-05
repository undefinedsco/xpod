import {
  createAiConnectionsController,
  createAiConnectionsExtension,
  type AiConnectionsController,
} from '@undefineds.co/ai-connections';
import type { AiConnectionsClient } from '@undefineds.co/ai-connections/client';
import {
  mountApplet,
  createSolidPermissionCapability,
  type AppletModule,
  type MountedTwoPaneApplet,
  type TwoPaneAppletModule,
  type WebExtensionHost,
} from '@undefineds.co/extension-sdk/web';
import { useContext, useLayoutEffect, useMemo, useRef } from 'react';
import type { SolidDatabase } from '@undefineds.co/drizzle-solid';
import type { SolidSessionSnapshot } from '@undefineds.co/solid-sdk';
import { createXpodAiClientConfigurationBridge } from '../api/ai-connections';
import {
  lookupHostedPlatformBinding,
  withHostedPlatformBuiltinDirectory,
} from '../solid/hosted-platform-models';
import { createXpodLoginController } from '../auth/XpodLoginController';
import { createAccountClientCredentialsCapability } from '../auth/account-client-credentials';
import { AuthContext, type AuthContextType } from '../context/AuthContextValue';
import type { XpodSolidRuntimeValue } from '../solid/XpodSolidRuntime';
import { createXpodAiConnectionsPodStore } from './XpodAiConnectionsPodStore';
import { createLazyPodCollectionsCapability } from './pod-collections-lazy-host';
import { createSolidNotificationsCapability } from './solid-notifications';
import { createXpodAiNativeExecutionCapability } from './ai-native-execution-host';

const aiConnectionExtension = createAiConnectionsExtension({ renderToaster: false });
const aiConnectionAppletId = aiConnectionExtension.manifest.contributes.applets[0]?.appId;
const discoveredAiConnectionsApplet = (aiConnectionAppletId
  ? aiConnectionExtension.applets[aiConnectionAppletId]
  : undefined) as AppletModule<SolidDatabase> | undefined;

if (!discoveredAiConnectionsApplet) {
  throw new Error('AI Connection extension did not contribute an applet');
}

const aiConnectionApplet = discoveredAiConnectionsApplet;

/**
 * The product controller, with the deployment's declared directory added.
 *
 * The applet builds its own client from the host, so the hosted source is
 * attached to the controller it returns. This is deliberately the *only* change:
 * `listProviders`, `listModels`, the Gateway routing projection, the Pod store
 * and every credential/management call keep the local answer, which is what
 * keeps personal models, per-connection editing and Cloud/unpaired behaviour
 * exactly as they were.
 *
 * The property is redefined on the controller itself rather than on a copy,
 * because the controller publishes live state through getters; a spread would
 * freeze them at mount time. With no authenticated client there is nothing to
 * decorate, so the anonymous controller is returned unchanged.
 */
export function createXpodAiConnectionsController(
  host: WebExtensionHost<SolidDatabase>,
): AiConnectionsController {
  const controller = createAiConnectionsController(host);
  const client = controller.client;
  if (!client) return controller;
  const decorated: AiConnectionsClient = withHostedPlatformBuiltinDirectory(
    client,
    // The binding belongs to the fetch this session was handed, so the read
    // follows whichever session the page is actually in.
    () => lookupHostedPlatformBinding(host.solid.session.fetch),
  );
  Object.defineProperty(controller, 'client', {
    value: decorated,
    enumerable: true,
    configurable: true,
  });
  return controller;
}

/**
 * The applet the settings page mounts: the product applet, addressing the same
 * controller. Slots and activation are the extension's own, unchanged.
 */
export const xpodAiConnectionsApplet: TwoPaneAppletModule<AiConnectionsController, SolidDatabase> = {
  ...(aiConnectionApplet as TwoPaneAppletModule<AiConnectionsController, SolidDatabase>),
  createController: createXpodAiConnectionsController,
};

export function createXpodAiConnectionsHost(
  runtime: XpodSolidRuntimeValue,
  account?: Pick<AuthContextType, 'controls' | 'idpIndex' | 'bindAccountCapability' | 'accountFetch'> | null,
  readRuntime: () => XpodSolidRuntimeValue = () => runtime,
): WebExtensionHost<SolidDatabase> {
  const loginController = createXpodLoginController({ runtime });
  const clientConfigurationPodUrl = runtime.currentPod?.podUrl
    ?? runtime.selectedStorage?.storageUrl
    ?? runtime.podUrl;
  const pod = runtime.currentPod
    ? { status: 'ready' as const, current: runtime.currentPod }
    : runtime.podError
      ? { status: 'error' as const, error: runtime.podError.error }
      : runtime.state.status === 'authenticated'
        ? { status: 'opening' as const }
        : runtime.state.status === 'error'
          ? { status: 'error' as const, error: runtime.state.error }
          : { status: 'unavailable' as const };
  const invocationFetch = runtime.transportFetch ?? window.fetch.bind(window);
  const session = {
    // Read the live authority even while React still holds this host value.
    getSnapshot: () => runtime.session.getSnapshot(),
    subscribe: (listener: (snapshot: SolidSessionSnapshot) => void) => runtime.session.subscribe(listener),
    fetch: runtime.fetch,
  };
  /**
   * One notification transport per session. Every live table - the page's own
   * subscriptions and the `podCollections` capability below - shares it, so a
   * document watched by both still has exactly one channel.
   */
  const notifications = createSolidNotificationsCapability({
    fetch: runtime.fetch,
    session,
    document: typeof document === 'undefined' ? null : document,
    // The channel endpoint and the socket name the Pod's canonical origin,
    // which this host may not be able to reach. The runtime knows which
    // canonical origins this Gateway serves; the session transport applies the
    // same rule to fetch, but a raw WebSocket bypasses it.
    resolveLocalUrl: (url) => runtime.resolveLocalUrl?.(url) ?? url,
  });

  return {
    solid: {
      session,
      pod,
      permissions: {
        ...createSolidPermissionCapability({ fetch: runtime.fetch }),
      },
      requireLogin: async () => {
        await loginController.startLogin();
      },
    },
    navigation: {
      openExternal: async (url) => {
        window.open(url, '_blank', 'noopener,noreferrer');
      },
    },
    capabilities: {
      // One subscription per watched table document for this session; the
      // capability tears itself down when the session or the page goes away.
      solidNotifications: notifications,
      // The same notification primitive drives every live table: an applet
      // declares the table, this host turns it into a collection over the Pod
      // database, and no second socket path is opened for it. The engine behind
      // that declaration is fetched on first use (see the lazy front), so the
      // page's initial chunk does not carry it.
      podCollections: runtime.currentPod
        ? createLazyPodCollectionsCapability({
          database: runtime.currentPod.database,
          podUrl: runtime.currentPod.podUrl,
          feed: notifications,
        })
        : undefined,
      aiClientCredentials: account?.controls?.account?.clientCredentials && account.bindAccountCapability
        ? createAccountClientCredentialsCapability({
          collection: account.controls.account.clientCredentials,
          assertCurrent: account.bindAccountCapability(),
          accountIndex: account.idpIndex,
          fetch: account.accountFetch ?? invocationFetch,
        })
        : undefined,
      aiConnectionsPodStore: runtime.currentPod
        ? createXpodAiConnectionsPodStore({
          database: runtime.currentPod.database,
          authenticatedFetch: runtime.fetch,
          podUrl: runtime.currentPod.podUrl,
          webId: runtime.currentPod.webId,
        })
        : undefined,
      // Read execution status for the explicit current Pod through the same
      // session transport as Tasks. Established pairing routes can supply
      // device status. The live Pod and session remain the scope authority.
      aiNativeExecution: runtime.currentPod ? createXpodAiNativeExecutionCapability({
        selectedPod: () => {
          const live = readRuntime();
          const current = live.currentPod;
          return live.session === runtime.session && current?.podUrl === runtime.currentPod?.podUrl &&
            current?.webId === runtime.currentPod?.webId ? current : undefined;
        },
        session,
        fetch: runtime.fetch,
      }) : undefined,
      aiClientConfiguration: clientConfigurationPodUrl && (
        globalThis.xpodDesktop !== undefined || (
          runtime.aiClientConfiguration?.available === true &&
          runtime.aiClientConfiguration.authority === 'local-filesystem'
        ))
        ? createXpodAiClientConfigurationBridge({
          podUrl: clientConfigurationPodUrl,
          controlPlaneOrigin: window.location.origin,
          authenticatedFetch: runtime.fetch,
          invocationFetch,
        })
        : undefined,
    },
  };
}

export function useMountedAiConnectionsApplet(runtime: XpodSolidRuntimeValue): MountedTwoPaneApplet<AiConnectionsController> {
  const account = useContext(AuthContext);
  const liveRuntime = useRef(runtime);
  useLayoutEffect(() => { liveRuntime.current = runtime; }, [runtime]);
  const host = useMemo(() => createXpodAiConnectionsHost(runtime, account, () => liveRuntime.current), [runtime, account]);
  // The capability is session-scoped and is not disposed from an effect: React
  // StrictMode's simulated unmount would tear down the very instance the next
  // setup reuses. Sockets are released by the applet that opened them, by the
  // pagehide/visibility rules, and by the capability's own session watch.
  return useMemo(() => {
    const mounted = mountApplet(xpodAiConnectionsApplet, host);
    if (mounted.layout !== 'two-pane') {
      throw new Error('AI Connection applet must use a two-pane layout');
    }
    return mounted as MountedTwoPaneApplet<AiConnectionsController>;
  }, [host]);
}
