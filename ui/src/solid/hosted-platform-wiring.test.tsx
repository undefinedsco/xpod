import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { JSDOM } from 'jsdom';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { createSolidSessionRuntime, type SolidSessionAdapter } from '@undefineds.co/solid-sdk';
import { createXpodSolidRuntimeValue, type XpodSolidRuntimeCore, type XpodSolidRuntimeValue } from './XpodSolidRuntime';
import { XpodSolidRuntimeProvider } from './XpodSolidRuntimeProvider';
import { useXpodSolidRuntime } from './useXpodSolidRuntime';
import { createXpodAiConnectionsClient } from '../api/ai-connections';
import { testAiConfigModel } from '../api/ai-config';
import { HostedPlatformRouteError } from './hosted-platform-models';

/**
 * The product path, end to end through the real provider:
 *
 * `/provision/status` names a managed Cloud pairing, the live Solid session is
 * authenticated against that identity, and the ordinary `runtime.fetch` becomes
 * the one place a platform call is signed for Cloud. Everything else - Pod
 * traffic, personal models, the Local Gateway directory - stays where it was.
 *
 * Two disposable origins are used and nothing else: `127.0.0.1` page/Gateway and
 * a loopback "Cloud" the test controls, so an accidental request to the other
 * origin is visible in the recorded wire calls.
 */

const PAGE_ORIGIN = 'http://127.0.0.1:3000';
const CLOUD_ORIGIN = 'http://127.0.0.1:41000';
const ISSUER = `${CLOUD_ORIGIN}/`;
const CANONICAL_NODE = 'https://node.example/';
const WEB_ID = `${CANONICAL_NODE}alice/profile/card#me`;
const POD_URL = `${CANONICAL_NODE}alice/`;

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

type Listener = (...args: unknown[]) => void;

class FakeSession implements SolidSessionAdapter {
  readonly fetch = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url === `${CLOUD_ORIGIN}/v1/models`) {
      return Response.json({
        data: [
          { id: 'linx', display_name: 'Linx', provider: 'cloud' },
          { id: 'linx-lite', display_name: 'Linx Lite', provider: 'cloud' },
        ],
      });
    }
    if (url === `${CLOUD_ORIGIN}/v1/chat/completions`) {
      return Response.json({ id: 'hosted-completion', choices: [{ message: { content: 'OK' } }] });
    }
    if (url.startsWith(`${PAGE_ORIGIN}/api/ai/`) || url.startsWith(`${PAGE_ORIGIN}/v1/`)) {
      return Response.json({ data: [{ id: 'personal' }] });
    }
    return new Response('{}', { status: 404 });
  });
  readonly handleIncomingRedirect = vi.fn(async () => this.info);
  readonly login = vi.fn(async () => undefined);
  readonly logout = vi.fn(async () => {
    this.info = { isLoggedIn: false };
    this.emit('logout');
  });
  info: SolidSessionAdapter['info'] & { issuer?: string } = { isLoggedIn: false };
  private readonly listeners = new Map<string, Set<Listener>>();

  readonly events = {
    on: (event: string, listener: Listener) => {
      const listeners = this.listeners.get(event) ?? new Set<Listener>();
      listeners.add(listener);
      this.listeners.set(event, listeners);
    },
    off: (event: string, listener: Listener) => {
      this.listeners.get(event)?.delete(listener);
    },
  } as SolidSessionAdapter['events'];

  authenticate(webId = WEB_ID, issuer?: string) {
    this.info = { isLoggedIn: true, webId, issuer };
    this.emit('login');
  }

  private emit(event: string, ...args: unknown[]) {
    for (const listener of this.listeners.get(event) ?? []) listener(...args);
  }
}

interface RecordedRequest {
  url: string;
  method: string;
  authorization: string | null;
  dpop: string | null;
  podUrl: string | null;
  body: string;
}

function installDom(url = `${PAGE_ORIGIN}/settings/models`) {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url });
  globalThis.window = dom.window as unknown as Window & typeof globalThis;
  globalThis.document = dom.window.document;
  globalThis.HTMLElement = dom.window.HTMLElement;
  globalThis.Event = dom.window.Event;
  globalThis.MouseEvent = dom.window.MouseEvent;
}

function RuntimeProbe({ onReady }: { onReady: (runtime: XpodSolidRuntimeValue) => void }) {
  onReady(useXpodSolidRuntime());
  return null;
}

async function unmount(root: Root) {
  await act(async () => {
    root.unmount();
  });
}

async function renderRuntime(
  provision: Record<string, unknown>,
  sessionIssuer = ISSUER,
): Promise<{
  runtime: XpodSolidRuntimeCore;
  session: FakeSession;
  current: () => XpodSolidRuntimeValue;
  requests: RecordedRequest[];
  root: Root;
}> {
  installDom();
  const session = new FakeSession();
  const requests: RecordedRequest[] = [];
  // Two disposable origins, and nothing else: this page/Gateway on loopback and
  // the controlled "Cloud" the pairing names. Installed before the runtime so
  // its route transport is built on top of this network boundary.
  vi.spyOn(globalThis, 'fetch').mockImplementation((async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url === '/provision/status') return Response.json(provision);
    if (url === `${CLOUD_ORIGIN}/v1/models`) {
      return Response.json({
        data: [
          { id: 'linx', display_name: 'Linx', provider: 'cloud' },
          { id: 'linx-lite', display_name: 'Linx Lite', provider: 'cloud' },
        ],
      });
    }
    if (url === `${CLOUD_ORIGIN}/v1/chat/completions`) {
      return Response.json({ id: 'hosted-completion', choices: [{ message: { content: 'OK' } }] });
    }
    if (url.startsWith(`${PAGE_ORIGIN}/api/ai/`) || url.startsWith(`${PAGE_ORIGIN}/v1/`)) {
      return Response.json({ data: [{ id: 'personal' }] });
    }
    return new Response('{}', { status: 404 });
  }) as typeof fetch);
  const runtime = createXpodSolidRuntimeValue({
    sessionFactory: ({ fetch: routed }) => {
      // A DPoP session transport adds the browser's own credential pair to the
      // exact URL it is handed. Recording here shows which origin that is.
      session.fetch.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
        const headers = new Headers(init?.headers);
        headers.set('authorization', 'DPoP browser-session');
        headers.set('dpop', 'browser-proof');
        requests.push({
          url: String(input),
          method: init?.method ?? 'GET',
          authorization: headers.get('authorization'),
          dpop: headers.get('dpop'),
          podUrl: headers.get('x-xpod-pod-url'),
          body: typeof init?.body === 'string' ? init.body : '',
        });
        return await routed(input, { ...init, headers });
      });
      return session;
    },
  });
  runtime.pod.open = vi.fn(async (args: { webId: string; podUrl?: string }) => ({
    webId: args.webId,
    podUrl: args.podUrl ?? POD_URL,
    database: {},
    collections: 'ready' as const,
  })) as typeof runtime.pod.open;
  // A restored session completes through the SDK's redirect path, which is also
  // where this host verifies the issuer before accepting the snapshot.
  session.handleIncomingRedirect.mockImplementation(async () => {
    session.authenticate(WEB_ID, sessionIssuer);
    return session.info;
  });
  // The verified issuer is the one this host stored before the redirect, so the
  // provider can accept the restored snapshot without a second login.
  runtime.setIssuer(sessionIssuer);
  const container = document.getElementById('root');
  if (!container) throw new Error('missing root');
  const root = createRoot(container);
  let current!: XpodSolidRuntimeValue;
  await act(async () => {
    root.render(<XpodSolidRuntimeProvider value={runtime}>
      <RuntimeProbe onReady={(value) => { current = value; }} />
    </XpodSolidRuntimeProvider>);
    await new Promise((resolve) => setTimeout(resolve, 0));
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  return { runtime, session, current: () => current, requests, root };
}

beforeEach(() => {
  vi.restoreAllMocks();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('the managed Local platform route in the product runtime', () => {
  test('signs the canonical Cloud directory and Chat for the verified pairing', async () => {
    const harness = await renderRuntime({
      managed: true,
      publicUrl: CANONICAL_NODE,
      oidcIssuer: ISSUER,
      cloudUrl: CLOUD_ORIGIN,
      provisionCode: 'test-scope',
    });
    try {
      await act(async () => {
        await harness.runtime.session.initialize({ restorePreviousSession: true });
      });
      await vi.waitFor(() => {
        expect(harness.current().currentPod?.podUrl).toBe(POD_URL);
      });

      const client = createXpodAiConnectionsClient({
        webId: WEB_ID,
        podUrl: POD_URL,
        authenticatedFetch: harness.current().fetch,
      });
      harness.requests.length = 0;

      await expect(client.listGatewayCatalogModels?.()).resolves.toEqual([
        { id: 'linx', displayName: 'Linx', provider: 'cloud' },
        { id: 'linx-lite', displayName: 'Linx Lite', provider: 'cloud' },
      ]);
      // The directory went to Cloud, signed by this session, with no
      // deployment or Pod credential attached to it.
      expect(harness.requests).toEqual([{
        url: `${CLOUD_ORIGIN}/v1/models`,
        method: 'GET',
        authorization: 'DPoP browser-session',
        dpop: 'browser-proof',
        podUrl: null,
        body: '',
      }]);

      harness.requests.length = 0;
      // The catalog publishes `undefineds/linx`; Cloud's builtin connection only
      // accepts the bare wire id, so the alias is normalized on the way out
      // while the identifier the page holds stays what the catalog published.
      await testAiConfigModel(harness.current().fetch, { id: 'undefineds/linx', capabilities: ['chat'] });
      expect(harness.requests).toHaveLength(1);
      expect(harness.requests[0]).toMatchObject({
        url: `${CLOUD_ORIGIN}/v1/chat/completions`,
        method: 'POST',
        podUrl: null,
      });
      expect(JSON.parse(harness.requests[0]!.body)).toMatchObject({
        model: 'linx',
        max_tokens: 1,
      });

      // A provider-qualified reference the deployment itself advertises reaches
      // the same hosted route as the bare id.
      harness.requests.length = 0;
      await testAiConfigModel(harness.current().fetch, { id: 'xpod-builtin/linx-lite', capabilities: ['chat'] });
      expect(harness.requests).toHaveLength(1);
      expect(JSON.parse(harness.requests[0]!.body)).toMatchObject({ model: 'linx-lite' });
      expect(harness.requests[0]!.url).toBe(`${CLOUD_ORIGIN}/v1/chat/completions`);
    } finally {
      await unmount(harness.root);
      harness.runtime.session.dispose();
    }
  });

  test('keeps a personal model and other Gateway calls on the Local origin', async () => {
    const harness = await renderRuntime({
      managed: true,
      publicUrl: CANONICAL_NODE,
      oidcIssuer: ISSUER,
      cloudUrl: CLOUD_ORIGIN,
      provisionCode: 'test-scope',
    });
    try {
      await act(async () => {
        await harness.runtime.session.initialize({ restorePreviousSession: true });
      });
      await vi.waitFor(() => {
        expect(harness.current().currentPod?.podUrl).toBe(POD_URL);
      });
      harness.requests.length = 0;

      const personalResponse = await harness.current().fetch(`${PAGE_ORIGIN}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'kimi-k2.5', messages: [] }),
      });
      await personalResponse.arrayBuffer();
      const explicitCredential = await harness.current().fetch(`${PAGE_ORIGIN}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'linx', credential_id: 'pod-credential' }),
      });
      await explicitCredential.arrayBuffer();

      expect(harness.requests.map((request) => request.url)).toEqual([
        `${PAGE_ORIGIN}/v1/chat/completions`,
        `${PAGE_ORIGIN}/v1/chat/completions`,
      ]);
      // These calls kept the Local Gateway's own answer (the fixture says so)
      // instead of being rewritten to the hosted route.
      expect(personalResponse.status).toBe(200);
      expect(harness.session.fetch.mock.calls.filter(([url]) => String(url).startsWith(CLOUD_ORIGIN))).toHaveLength(0);
    } finally {
      await unmount(harness.root);
      harness.runtime.session.dispose();
    }
  });

  test('fails a platform call locally when the reported Cloud origin contradicts the session tenant', async () => {
    const harness = await renderRuntime({
      managed: true,
      publicUrl: CANONICAL_NODE,
      oidcIssuer: ISSUER,
      cloudUrl: 'http://127.0.0.1:41001',
      provisionCode: 'test-scope',
    });
    try {
      await act(async () => {
        await harness.runtime.session.initialize({ restorePreviousSession: true });
      });
      await vi.waitFor(() => {
        expect(harness.current().currentPod?.podUrl).toBe(POD_URL);
      });
      harness.requests.length = 0;
      const client = createXpodAiConnectionsClient({
        webId: WEB_ID,
        podUrl: POD_URL,
        authenticatedFetch: harness.current().fetch,
      });

      await expect(client.listGatewayCatalogModels?.()).rejects.toMatchObject({
        name: 'HostedPlatformRouteError',
        code: 'untrusted_authority',
        message: '本机报告的 Cloud API 地址与登录身份不属于同一租户，已拒绝平台模型请求。',
      });
      await expect(harness.current().fetch(`${PAGE_ORIGIN}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'linx', messages: [] }),
      })).rejects.toBeInstanceOf(HostedPlatformRouteError);

      // Neither the contradicted Cloud origin nor the Local Gateway was called:
      // the failure is local and neither route is claimed to work.
      expect(harness.requests).toEqual([]);
    } finally {
      await unmount(harness.root);
      harness.runtime.session.dispose();
    }
  });

  test('keeps an unmanaged deployment on its own Gateway for the platform id', async () => {
    // A Local deployment that is not Cloud-paired authenticates against its own
    // origin, so its session issuer is that origin.
    const harness = await renderRuntime({
      managed: false,
      publicUrl: CANONICAL_NODE,
      oidcIssuer: PAGE_ORIGIN,
      provisionCode: 'test-scope',
    }, PAGE_ORIGIN);
    try {
      await act(async () => {
        await harness.runtime.session.initialize({ restorePreviousSession: true });
      });
      await vi.waitFor(() => {
        expect(harness.current().currentPod?.podUrl).toBe(POD_URL);
      });
      harness.requests.length = 0;

      const response = await harness.current().fetch(`${PAGE_ORIGIN}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'linx', messages: [] }),
      });
      await response.arrayBuffer();

      expect(harness.requests.map((request) => request.url)).toEqual([`${PAGE_ORIGIN}/v1/chat/completions`]);
      expect(harness.session.fetch.mock.calls.filter(([url]) => String(url).startsWith(CLOUD_ORIGIN))).toHaveLength(0);
    } finally {
      await unmount(harness.root);
      harness.runtime.session.dispose();
    }
  });

  test('does not hand a same-owner re-authentication the previous response', async () => {
    const harness = await renderRuntime({
      managed: true,
      publicUrl: CANONICAL_NODE,
      oidcIssuer: ISSUER,
      cloudUrl: CLOUD_ORIGIN,
      provisionCode: 'test-scope',
    });
    try {
      await act(async () => {
        await harness.runtime.session.initialize({ restorePreviousSession: true });
      });
      await vi.waitFor(() => {
        expect(harness.current().currentPod?.podUrl).toBe(POD_URL);
      });

      let release!: () => void;
      const released = new Promise<void>((resolve) => { release = resolve; });
      const cloudChats: string[] = [];
      harness.session.fetch.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url === `${CLOUD_ORIGIN}/v1/chat/completions`) {
          cloudChats.push(String(init?.body ?? ''));
          return new Response(new ReadableStream<Uint8Array>({
            async start(controller) {
              await released;
              controller.enqueue(new TextEncoder().encode(JSON.stringify({ id: 'old-generation' })));
              controller.close();
            },
          }), { status: 200, headers: { 'content-type': 'application/json' } });
        }
        return new Response('{}', { status: 404 });
      });

      const response = await harness.current().fetch(`${PAGE_ORIGIN}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'linx', messages: [] }),
      });
      expect(response.status).toBe(200);

      // Same WebID, same issuer, new authentication: the SDK publishes a new
      // snapshot, so this is a different session generation.
      await act(async () => {
        harness.session.authenticate(WEB_ID, ISSUER);
      });
      release();

      await expect(response.json()).rejects.toMatchObject({ name: 'AbortError' });
      // Exactly the one request the ended generation made: no replay.
      expect(cloudChats).toHaveLength(1);
    } finally {
      await unmount(harness.root);
      harness.runtime.session.dispose();
    }
  });
});
