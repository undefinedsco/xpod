import { beforeEach, describe, expect, test, vi } from 'vitest';
import {
  createHostedPlatformModels,
  hostedPlatformBinding,
  HostedPlatformRouteError,
  isPlatformModelId,
  lookupHostedPlatformBinding,
  platformWireModelId,
  registerHostedPlatformModels,
  resolveHostedPlatformAuthority,
  withHostedPlatformCatalog,
  withHostedPlatformInference,
  type HostedPlatformAuthority,
  type HostedPlatformModels,
  type HostedPlatformOwner,
  type HostedPlatformSession,
} from './hosted-platform-models';

/**
 * The hosted platform route is the one place a Local session may address Cloud
 * with its own DPoP signature. These cases pin the exact facts that make that
 * safe: which authority is accepted, which URL is signed, that nothing else is
 * forwarded, and that every failure is local and typed instead of a fallback.
 */

const WEB_ID = 'https://node.example/alice/profile/card#me';
const OFFICIAL_ISSUER = 'https://id.undefineds.co/';
const OFFICIAL_API = 'https://api.undefineds.co';
const PAGE_ORIGIN = 'http://127.0.0.1:3000';

const test = it;

function authority(overrides: Partial<HostedPlatformAuthority> = {}): HostedPlatformAuthority {
  return { webId: WEB_ID, issuer: OFFICIAL_ISSUER, apiOrigin: OFFICIAL_API, ...overrides };
}

function session(overrides: Partial<HostedPlatformSession> = {}): HostedPlatformSession & {
  authorizedFetch: ReturnType<typeof vi.fn>;
} {
  const authorizedFetch = vi.fn<typeof fetch>();
  return {
    authorizedFetch,
    currentOwner: () => ({ webId: WEB_ID, issuer: OFFICIAL_ISSUER }),
    ...overrides,
    ...(overrides.authorizedFetch ? { authorizedFetch: overrides.authorizedFetch as never } : {}),
  } as never;
}

function jsonResponse(payload: unknown, init: ResponseInit = {}): Response {
  return new Response(JSON.stringify(payload), {
    status: 200,
    ...init,
    headers: { 'content-type': 'application/json', ...(init.headers as Record<string, string> | undefined) },
  });
}

function failureOf(run: () => Promise<unknown>): Promise<HostedPlatformRouteError> {
  return run().then(
    () => { throw new Error('expected the hosted route to fail'); },
    (error: unknown) => {
      expect(error).toBeInstanceOf(HostedPlatformRouteError);
      return error as HostedPlatformRouteError;
    },
  );
}

describe('resolveHostedPlatformAuthority', () => {
  test('accepts the configured same-tenant authority of a managed Local session', () => {
    expect(resolveHostedPlatformAuthority({
      webId: WEB_ID,
      issuer: OFFICIAL_ISSUER,
      configuredIssuer: OFFICIAL_ISSUER,
      cloudUrl: OFFICIAL_API,
      managed: true,
      pageOrigin: PAGE_ORIGIN,
      podUrl: 'https://node.example/alice/',
    })).toEqual({
      status: 'ready',
      authority: { webId: WEB_ID, issuer: OFFICIAL_ISSUER, apiOrigin: OFFICIAL_API },
    });
  });

  test('accepts the node-reported issuer without a trailing slash', () => {
    const resolution = resolveHostedPlatformAuthority({
      webId: WEB_ID,
      issuer: 'https://id.undefineds.co',
      configuredIssuer: 'https://id.undefineds.co/',
      cloudUrl: `${OFFICIAL_API}/`,
      managed: true,
      pageOrigin: PAGE_ORIGIN,
    });
    expect(resolution.status).toBe('ready');
  });

  test('treats the unmanaged Local deployment as "no hosted route", not a failure', () => {
    expect(resolveHostedPlatformAuthority({ webId: WEB_ID, issuer: OFFICIAL_ISSUER }))
      .toEqual({ status: 'unavailable', reason: 'not_managed' });
    expect(resolveHostedPlatformAuthority({
      webId: WEB_ID, issuer: OFFICIAL_ISSUER, managed: false, cloudUrl: OFFICIAL_API,
    })).toEqual({ status: 'unavailable', reason: 'not_managed' });
  });

  test.each([
    ['a missing issuer', { webId: WEB_ID, cloudUrl: OFFICIAL_API, managed: true }, { status: 'unavailable', reason: 'missing_issuer' }],
    ['a non-URL issuer', { webId: WEB_ID, issuer: 'not a url', cloudUrl: OFFICIAL_API, managed: true }, { status: 'rejected', reason: 'untrusted_issuer' }],
    ['a missing Cloud URL', { webId: WEB_ID, issuer: OFFICIAL_ISSUER, managed: true }, { status: 'unavailable', reason: 'missing_cloud_url' }],
  ] as const)('reports %s without inventing a route', (_label, input, expected) => {
    expect(resolveHostedPlatformAuthority(input)).toEqual(expected);
  });

  test.each([
    ['a Cloud URL with a path', { cloudUrl: `${OFFICIAL_API}/v1` }],
    ['a Cloud URL with a query', { cloudUrl: `${OFFICIAL_API}/?next=other` }],
    ['a Cloud URL with userinfo', { cloudUrl: 'https://who:secret@api.undefineds.co' }],
    ['a non-HTTP Cloud URL', { cloudUrl: 'ftp://api.undefineds.co' }],
  ] as const)('rejects %s', (_label, overrides) => {
    expect(resolveHostedPlatformAuthority({
      webId: WEB_ID, issuer: OFFICIAL_ISSUER, managed: true, pageOrigin: PAGE_ORIGIN, ...overrides,
    })).toEqual({ status: 'rejected', reason: 'untrusted_cloud_url' });
  });

  test('rejects a Cloud URL that belongs to another tenant than the verified issuer', () => {
    expect(resolveHostedPlatformAuthority({
      webId: WEB_ID,
      issuer: OFFICIAL_ISSUER,
      cloudUrl: 'https://api.attacker.example',
      managed: true,
      pageOrigin: PAGE_ORIGIN,
    })).toEqual({ status: 'rejected', reason: 'tenant_mismatch' });
    expect(resolveHostedPlatformAuthority({
      webId: WEB_ID,
      issuer: 'https://id.example/',
      cloudUrl: OFFICIAL_API,
      managed: true,
      pageOrigin: PAGE_ORIGIN,
    })).toEqual({ status: 'rejected', reason: 'tenant_mismatch' });
  });

  test('rejects a node-reported issuer that contradicts the live session', () => {
    expect(resolveHostedPlatformAuthority({
      webId: WEB_ID,
      issuer: OFFICIAL_ISSUER,
      configuredIssuer: 'https://id.example/',
      cloudUrl: OFFICIAL_API,
      managed: true,
      pageOrigin: PAGE_ORIGIN,
    })).toEqual({ status: 'rejected', reason: 'tenant_mismatch' });
  });

  test('rejects a plain-HTTP non-loopback Cloud URL', () => {
    expect(resolveHostedPlatformAuthority({
      webId: WEB_ID,
      issuer: 'http://id.example/',
      cloudUrl: 'http://id.example',
      managed: true,
      pageOrigin: PAGE_ORIGIN,
    })).toEqual({ status: 'rejected', reason: 'insecure_authority' });
  });

  test('accepts a loopback controlled endpoint for a controlled tenant', () => {
    expect(resolveHostedPlatformAuthority({
      webId: WEB_ID,
      issuer: 'http://127.0.0.1:41000/',
      cloudUrl: 'http://127.0.0.1:41000',
      managed: true,
      pageOrigin: 'http://127.0.0.1:3000',
    })).toMatchObject({ status: 'ready', authority: { apiOrigin: 'http://127.0.0.1:41000' } });
  });

  test.each([
    ['this page', { pageOrigin: OFFICIAL_API }],
    ['the opened Pod', { podUrl: 'https://api.undefineds.co/alice/' }],
  ] as const)('rejects a Cloud URL that is %s itself', (_label, overrides) => {
    expect(resolveHostedPlatformAuthority({
      webId: WEB_ID, issuer: OFFICIAL_ISSUER, cloudUrl: OFFICIAL_API, managed: true, ...overrides,
    })).toEqual({ status: 'rejected', reason: 'local_authority' });
  });

  test('reports a missing owner instead of signing as nobody', () => {
    expect(resolveHostedPlatformAuthority({
      webId: undefined, issuer: OFFICIAL_ISSUER, cloudUrl: OFFICIAL_API, managed: true, pageOrigin: PAGE_ORIGIN,
    })).toEqual({ status: 'unavailable', reason: 'missing_owner' });
    expect(resolveHostedPlatformAuthority({
      webId: 'urn:uuid:not-a-resource', issuer: OFFICIAL_ISSUER, cloudUrl: OFFICIAL_API, managed: true,
    })).toEqual({ status: 'unavailable', reason: 'missing_owner' });
  });
});

describe('createHostedPlatformModels directory', () => {
  test('reads the canonical Cloud directory once, signed for that exact URL', async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(jsonResponse({
      data: [
        { id: 'linx', display_name: 'Linx', owned_by: 'cloud' },
        { id: 'linx-lite', name: 'Linx Lite', provider: 'platform' },
        { id: 'linx' },
        { id: '' },
      ],
    }));
    const models = createHostedPlatformModels({
      authority: authority(),
      session: session({ authorizedFetch: fetchImpl as never }),
    });

    await expect(models.listCatalog()).resolves.toEqual([
      { id: 'linx', displayName: 'Linx', provider: 'cloud' },
      { id: 'linx-lite', displayName: 'Linx Lite', provider: 'platform' },
    ]);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = fetchImpl.mock.calls[0]!;
    expect(String(url)).toBe('https://api.undefineds.co/v1/models');
    expect(init).toMatchObject({
      method: 'GET',
      credentials: 'omit',
      redirect: 'error',
      cache: 'no-store',
      headers: { accept: 'application/json' },
    });
    // No caller credential or Pod header may ride along: the session fetch adds
    // only the proof it builds for this URL.
    expect(new Headers(init?.headers).has('authorization')).toBe(false);
    expect(new Headers(init?.headers).has('dpop')).toBe(false);
    expect(new Headers(init?.headers).has('x-xpod-pod-url')).toBe(false);
    expect(init?.body).toBeUndefined();
    expect(init?.signal).toBeInstanceOf(AbortSignal);
  });

  test('reports a failed directory read as its own typed failure', async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(jsonResponse(
      { error: 'unauthorized' }, { status: 401 },
    ));
    const models = createHostedPlatformModels({
      authority: authority(),
      session: session({ authorizedFetch: fetchImpl as never }),
    });
    await expect(models.listCatalog()).rejects.toMatchObject({
      name: 'HostedPlatformRouteError',
      code: 'platform_request_failed',
      message: '云端平台模型目录读取失败。',
    });
  });

  test('rejects a directory that is not the published model list', async () => {
    for (const payload of [undefined, null, [], {}, { data: 'linx' }]) {
      const models = createHostedPlatformModels({
        authority: authority(),
        session: session({ authorizedFetch: vi.fn<typeof fetch>().mockResolvedValue(jsonResponse(payload)) as never }),
      });
      await expect(models.listCatalog()).rejects.toMatchObject({
        code: 'invalid_response',
        message: '云端平台模型目录返回了无效响应。',
      });
    }
  });
});

describe('createHostedPlatformModels inference', () => {
  test('posts the platform Chat request to the canonical Cloud URL exactly once', async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(jsonResponse({ choices: [{ message: { content: 'OK' } }] }));
    const models = createHostedPlatformModels({
      authority: authority(),
      session: session({ authorizedFetch: fetchImpl as never }),
    });

    const body = { model: 'linx', messages: [{ role: 'user', content: 'Reply OK.' }], max_tokens: 1, stream: false };
    const response = await models.chat(body);
    await expect(response.json()).resolves.toMatchObject({ choices: [{ message: { content: 'OK' } }] });

    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = fetchImpl.mock.calls[0]!;
    expect(String(url)).toBe('https://api.undefineds.co/v1/chat/completions');
    expect(init).toMatchObject({ method: 'POST', credentials: 'omit', redirect: 'error' });
    expect(JSON.parse(String(init?.body))).toEqual(body);
    // Chat carries no budget of its own: only the caller's cancellation, so a
    // long stream is never cut short by a directory timeout.
    expect(init?.signal).toBeUndefined();
  });

  test('forwards the caller cancellation to the signed Cloud request', async () => {
    const controller = new AbortController();
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(jsonResponse({}));
    const models = createHostedPlatformModels({
      authority: authority(),
      session: session({ authorizedFetch: fetchImpl as never }),
    });

    await models.chat({ model: 'linx' }, { signal: controller.signal });

    expect(fetchImpl.mock.calls[0]?.[1]?.signal).toBe(controller.signal);
  });

  test.each([
    ['the bare wire id', 'linx', 'linx'],
    ['the shared protocol alias', 'undefineds/linx', 'linx'],
    ['the deployment provider reference', 'xpod-builtin/linx', 'linx'],
    ['the fast bare wire id', 'linx-lite', 'linx-lite'],
    ['the fast protocol alias', 'undefineds/linx-lite', 'linx-lite'],
    ['the fast deployment reference', 'xpod-builtin/linx-lite', 'linx-lite'],
    ['an upper-case alias', 'UNDEFINEDS/LINX', 'linx'],
    ['an upper-case deployment reference', 'XPOD-BUILTIN/LINX-LITE', 'linx-lite'],
  ] as const)('sends %s to Cloud as the one bare wire id', async (_label, requested, wire) => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(jsonResponse({ id: 'hosted' }));
    const models = createHostedPlatformModels({
      authority: authority(),
      session: session({ authorizedFetch: fetchImpl as never }),
    });

    await models.chat({ model: requested, messages: [] });

    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(fetchImpl.mock.calls[0]?.[1]?.body))).toMatchObject({ model: wire });
  });

  test.each([
    ['a personal provider namespace', 'different/linx'],
    ['a personal provider reference', 'openai/gpt-5.4'],
    ['a personal bare id', 'kimi-k2.5'],
    ['a deployment prefix over an undeclared id', 'xpod-builtin/linx-pro'],
  ] as const)('leaves %s to the Local Gateway', async (_label, model) => {
    const fetchImpl = vi.fn<typeof fetch>();
    const models = createHostedPlatformModels({
      authority: authority(),
      session: session({ authorizedFetch: fetchImpl as never }),
    });

    await expect(models.chat({ model, messages: [] })).rejects.toMatchObject({ code: 'invalid_request' });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  test('keeps the published catalog identifiers exactly as Cloud lists them', async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(jsonResponse({
      data: [
        { id: 'xpod-builtin/linx', owned_by: 'xpod-builtin' },
        { id: 'undefineds/linx-lite' },
        { id: 'different/linx' },
        { id: 'personal-model', provider: 'openai', xpod_route_id: 'openai/personal-model' },
        { id: 'personal-model', provider: 'deepseek', xpod_route_id: 'deepseek/personal-model' },
        { id: 'personal-model', provider: 'openai', display_name: 'duplicate' },
      ],
    }));
    const models = createHostedPlatformModels({
      authority: authority(),
      session: session({ authorizedFetch: fetchImpl as never }),
    });

    // A catalog row is an identity, not a request: it is never rewritten.
    await expect(models.listCatalog()).resolves.toEqual([
      { id: 'xpod-builtin/linx', provider: 'xpod-builtin' },
      { id: 'undefineds/linx-lite' },
      { id: 'different/linx' },
      { id: 'personal-model', provider: 'openai', routeId: 'openai/personal-model' },
      { id: 'personal-model', provider: 'deepseek', routeId: 'deepseek/personal-model' },
    ]);
  });

  test('refuses a model it cannot host and a request that selects a Pod credential', async () => {
    const fetchImpl = vi.fn<typeof fetch>();
    const models = createHostedPlatformModels({
      authority: authority(),
      session: session({ authorizedFetch: fetchImpl as never }),
    });

    await expect(models.chat({ model: 'kimi-k2.5', messages: [] })).rejects.toMatchObject({
      code: 'invalid_request',
      message: '该请求不是可托管的平台模型请求。',
    });
    await expect(models.chat({ model: 'linx', credential_id: 'pod-key' })).rejects.toMatchObject({
      code: 'invalid_request',
      message: '显式凭据请求必须走本地模型路由。',
    });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  test('fails locally when the session owner is no longer the verified one', async () => {
    const fetchImpl = vi.fn<typeof fetch>();
    const models = createHostedPlatformModels({
      authority: authority(),
      session: session({
        authorizedFetch: fetchImpl as never,
        currentOwner: () => ({ webId: 'https://node.example/bob/profile/card#me', issuer: OFFICIAL_ISSUER }),
      }),
    });

    await expect(models.chat({ model: 'linx' })).rejects.toMatchObject({
      code: 'stale_owner',
      message: 'Solid 会话已改变，请重新登录后再试。',
    });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  test('refuses a directory whose owner changed after the headers arrived', async () => {
    // The exact shape root observed: the request is answered with headers, the
    // session is replaced, and only then does the JSON body arrive.
    let owner = { webId: WEB_ID, issuer: OFFICIAL_ISSUER };
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    let openedHeaders!: () => void;
    const headers = new Promise<void>((resolve) => { openedHeaders = resolve; });
    const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async () => new Response(new ReadableStream({
      start(value) {
        controller = value;
        openedHeaders();
      },
    }), { headers: { 'content-type': 'application/json' } }));
    const models = createHostedPlatformModels({
      authority: authority(),
      session: session({ authorizedFetch: fetchImpl as never, currentOwner: () => owner }),
    });

    const inFlight = models.listCatalog();
    await headers;
    // Let the response's own post-headers check settle first: the window under
    // test is the one where only the body is still outstanding.
    await new Promise((resolve) => setTimeout(resolve, 5));
    owner = { webId: 'https://node.example/bob/profile/card#me', issuer: OFFICIAL_ISSUER };
    controller.enqueue(new TextEncoder().encode(JSON.stringify({ data: [{ id: 'linx' }] })));
    controller.close();

    // The previous owner's directory is never returned to the new session.
    await expect(inFlight).rejects.toMatchObject({
      code: 'stale_owner',
      message: 'Solid 会话已改变，请重新登录后再试。',
    });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  test('refuses a directory requested by an earlier authentication generation of the same owner', async () => {
    // A same-WebID re-authentication is still a new session: the SDK publishes
    // a new snapshot and cancels the previous capability. Its bytes must not be
    // inherited.
    const first = { status: 'authenticated', webId: WEB_ID };
    let current: HostedPlatformOwner = { webId: WEB_ID, issuer: OFFICIAL_ISSUER, sessionSnapshot: first };
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    let openedHeaders!: () => void;
    const headers = new Promise<void>((resolve) => { openedHeaders = resolve; });
    const models = createHostedPlatformModels({
      authority: authority(),
      session: session({
        currentOwner: () => current,
        authorizedFetch: vi.fn<typeof fetch>().mockImplementation(async () => new Response(new ReadableStream({
          start(value) {
            controller = value;
            openedHeaders();
          },
        }), { headers: { 'content-type': 'application/json' } })) as never,
      }),
    });

    const inFlight = models.listCatalog();
    await headers;
    current = { webId: WEB_ID, issuer: OFFICIAL_ISSUER, sessionSnapshot: { status: 'authenticated', webId: WEB_ID } };
    controller.enqueue(new TextEncoder().encode(JSON.stringify({ data: [{ id: 'linx' }] })));
    controller.close();

    await expect(inFlight).rejects.toMatchObject({ code: 'stale_owner' });
  });

  test('delivers a buffered Chat answer only while its own session is current', async () => {
    let owner: HostedPlatformOwner = { webId: WEB_ID, issuer: OFFICIAL_ISSUER };
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    let openedHeaders!: () => void;
    const headers = new Promise<void>((resolve) => { openedHeaders = resolve; });
    const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async () => new Response(new ReadableStream({
      start(value) {
        controller = value;
        openedHeaders();
      },
    }), { status: 201, headers: { 'content-type': 'application/json', 'x-platform': 'one' } }));
    const models = createHostedPlatformModels({
      authority: authority(),
      session: session({ authorizedFetch: fetchImpl as never, currentOwner: () => owner }),
    });

    const response = await models.chat({ model: 'linx' });
    // Status and headers are the upstream's, unchanged.
    expect(response.status).toBe(201);
    expect(response.headers.get('x-platform')).toBe('one');
    await headers;
    owner = { webId: 'https://node.example/bob/profile/card#me', issuer: OFFICIAL_ISSUER };
    controller.enqueue(new TextEncoder().encode(JSON.stringify({ secret: 'previous-owner' })));
    controller.close();

    // Buffered consumption of the old body is aborted, not answered.
    await expect(response.json()).rejects.toMatchObject({ name: 'AbortError' });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  test('stops a streamed Chat answer at the first byte after the session ended', async () => {
    let owner: HostedPlatformOwner = { webId: WEB_ID, issuer: OFFICIAL_ISSUER };
    const cancel = vi.fn(async () => undefined);
    const chunks = [
      new TextEncoder().encode('data: {"delta":"one"}\n\n'),
      new TextEncoder().encode('data: {"delta":"two"}\n\n'),
    ];
    let delivered = 0;
    let release!: () => void;
    const released = new Promise<void>((resolve) => { release = resolve; });
    let secondInFlight!: () => void;
    const inFlight = new Promise<void>((resolve) => { secondInFlight = resolve; });
    const upstream = new ReadableStream<Uint8Array>({
      async pull(controller) {
        if (delivered >= chunks.length) {
          controller.close();
          return;
        }
        // The second chunk is in flight while the session ends: this is the
        // window where bytes for the old owner would otherwise arrive.
        if (delivered === 1) {
          secondInFlight();
          await released;
        }
        controller.enqueue(chunks[delivered++]!);
      },
      cancel,
    });
    const models = createHostedPlatformModels({
      authority: authority(),
      session: session({
        currentOwner: () => owner,
        authorizedFetch: vi.fn<typeof fetch>().mockResolvedValue(new Response(upstream, {
          headers: { 'content-type': 'text/event-stream' },
        })) as never,
      }),
    });

    const response = await models.chat({ model: 'linx', stream: true });
    const reader = response.body!.getReader();
    const first = await reader.read();
    expect(new TextDecoder().decode(first.value)).toBe('data: {"delta":"one"}\n\n');

    const pending = reader.read();
    await inFlight;
    // Let the guard hand the read to the upstream reader, so the session ends
    // while that read is genuinely outstanding.
    await new Promise((resolve) => setTimeout(resolve, 5));
    owner = { webId: 'https://node.example/bob/profile/card#me', issuer: OFFICIAL_ISSUER };
    release();

    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    // The upstream body is released, so Cloud cannot keep producing bytes for a
    // session that ended.
    await vi.waitFor(() => expect(cancel).toHaveBeenCalledTimes(1));
  });

  test('forwards a caller cancellation of a streamed Chat answer upstream', async () => {
    const cancel = vi.fn(async () => undefined);
    const models = createHostedPlatformModels({
      authority: authority(),
      session: session({
        authorizedFetch: vi.fn<typeof fetch>().mockResolvedValue(new Response(new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('data: one\n\n'));
          },
          cancel,
        }), { headers: { 'content-type': 'text/event-stream' } })) as never,
      }),
    });

    const response = await models.chat({ model: 'linx', stream: true });
    await response.body!.cancel('caller stopped');
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  test('discards a response that was produced for a session this host no longer holds', async () => {
    let owner: HostedPlatformOwner = { webId: WEB_ID, issuer: OFFICIAL_ISSUER };
    const cancel = vi.fn(async () => undefined);
    const models = createHostedPlatformModels({
      authority: authority(),
      session: session({
        currentOwner: () => owner,
        authorizedFetch: vi.fn<typeof fetch>().mockImplementation(async () => {
          // The session is replaced while the request is in flight; the headers
          // that come back belong to the previous owner.
          owner = { webId: 'https://node.example/bob/profile/card#me', issuer: OFFICIAL_ISSUER };
          return {
            ok: true,
            type: 'basic',
            redirected: false,
            url: `${OFFICIAL_API}/v1/models`,
            body: { cancel },
          } as unknown as Response;
        }) as never,
      }),
    });

    await expect(models.listCatalog()).rejects.toMatchObject({ code: 'stale_owner' });
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  test.each([
    ['a redirected response', { redirected: true, url: `${OFFICIAL_API}/v1/models` }],
    ['a response from another origin', { redirected: false, url: 'https://api.attacker.example/v1/models' }],
  ] as const)('rejects %s and cancels it', async (_label, overrides) => {
    const cancel = vi.fn(async () => undefined);
    const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async () => ({
      ok: true, type: 'basic', body: { cancel }, ...overrides,
    }) as unknown as Response);
    const models = createHostedPlatformModels({
      authority: authority(),
      session: session({ authorizedFetch: fetchImpl as never }),
    });

    await expect(models.listCatalog()).rejects.toMatchObject({
      code: 'redirected',
      message: '云端平台模型地址返回了跨源跳转，已拒绝。',
    });
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  test('propagates the caller cancellation instead of reporting a platform failure', async () => {
    const controller = new AbortController();
    const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async () => {
      controller.abort();
      const aborted = new Error('aborted');
      aborted.name = 'AbortError';
      throw aborted;
    });
    const models = createHostedPlatformModels({
      authority: authority(),
      session: session({ authorizedFetch: fetchImpl as never }),
    });

    await expect(models.chat({ model: 'linx' }, { signal: controller.signal }))
      .rejects.toMatchObject({ name: 'AbortError' });
  });

  test('reports a transport failure as a platform request failure', async () => {
    const models = createHostedPlatformModels({
      authority: authority(),
      session: session({
        authorizedFetch: vi.fn<typeof fetch>().mockRejectedValue(new TypeError('Failed to fetch')) as never,
      }),
    });
    await expect(models.chat({ model: 'linx' })).rejects.toMatchObject({
      code: 'platform_request_failed',
      message: '云端平台模型请求失败。',
    });
  });
});

describe('withHostedPlatformInference', () => {
  const local = 'http://127.0.0.1:3000';
  const chatUrl = `${local}/v1/chat/completions`;

  function readyModels(chat: HostedPlatformModels['chat']): HostedPlatformModels {
    return { origin: OFFICIAL_API, webId: WEB_ID, listCatalog: async () => [], chat };
  }

  test('routes only the canonical platform Chat request to the hosted route', async () => {
    const chat = vi.fn<typeof fetch>().mockResolvedValue(jsonResponse({ id: 'hosted' }));
    const localFetch = vi.fn<typeof fetch>().mockResolvedValue(jsonResponse({ id: 'local' }));
    const routed = withHostedPlatformInference(
      localFetch as typeof fetch,
      () => ({ status: 'ready', models: readyModels(chat as never) }),
      { localOrigin: local },
    );

    const response = await routed(chatUrl, {
      method: 'POST',
      headers: { accept: 'application/json', 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'undefineds/LINX', messages: [{ role: 'user', content: 'Reply OK.' }] }),
    });

    await expect(response.json()).resolves.toEqual({ id: 'hosted' });
    expect(chat).toHaveBeenCalledTimes(1);
    expect(localFetch).not.toHaveBeenCalled();
    // The router decides *whether* a call is a platform call; `chat` itself is
    // what rewrites the alias to the bare wire id Cloud accepts.
    expect(chat.mock.calls[0]?.[0]).toMatchObject({ model: 'undefineds/LINX' });
  });

  test('routes a deployment provider reference to the same hosted Chat route', async () => {
    const chat = vi.fn<typeof fetch>().mockResolvedValue(jsonResponse({ id: 'hosted' }));
    const localFetch = vi.fn<typeof fetch>().mockResolvedValue(jsonResponse({ id: 'local' }));
    const routed = withHostedPlatformInference(
      localFetch as typeof fetch,
      () => ({ status: 'ready', models: readyModels(chat as never) }),
      { localOrigin: local },
    );

    await routed(chatUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'xpod-builtin/linx-lite', messages: [] }),
    });

    expect(chat).toHaveBeenCalledTimes(1);
    expect(localFetch).not.toHaveBeenCalled();
    expect(chat.mock.calls[0]?.[0]).toMatchObject({ model: 'xpod-builtin/linx-lite' });
  });

  test.each([
    ['another path', `${local}/v1/embeddings`, { model: 'linx' }],
    ['the model directory', `${local}/v1/models`, undefined],
    ['a query string', `${local}/v1/chat/completions?stream=1`, { model: 'linx' }],
    ['a personal model', chatUrl, { model: 'kimi-k2.5' }],
    ['a personal provider namespace', chatUrl, { model: 'different/linx' }],
    ['an undeclared deployment reference', chatUrl, { model: 'xpod-builtin/linx-pro' }],
    ['a second-qualified deployment reference', chatUrl, { model: 'xpod-builtin/openai/linx' }],
    ['an explicit credential', chatUrl, { model: 'linx', apiKey: 'sk-pod' }],
    ['a credential id', chatUrl, { model: 'linx', xpod_credential_id: 'credential' }],
  ] as const)('leaves %s to the Local Gateway', async (_label, url, body) => {
    const chat = vi.fn<typeof fetch>();
    const localFetch = vi.fn<typeof fetch>().mockResolvedValue(jsonResponse({ local: true }));
    const routed = withHostedPlatformInference(
      localFetch as typeof fetch,
      () => ({ status: 'ready', models: readyModels(chat as never) }),
      { localOrigin: local },
    );

    await routed(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });

    expect(localFetch).toHaveBeenCalledTimes(1);
    expect(chat).not.toHaveBeenCalled();
  });

  test('does not take over a request that already carries its own authorization', async () => {
    const chat = vi.fn<typeof fetch>();
    const localFetch = vi.fn<typeof fetch>().mockResolvedValue(jsonResponse({ local: true }));
    const routed = withHostedPlatformInference(
      localFetch as typeof fetch,
      () => ({ status: 'ready', models: readyModels(chat as never) }),
      { localOrigin: local },
    );

    await routed(chatUrl, {
      method: 'POST',
      headers: { authorization: 'Bearer caller-key', 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'linx' }),
    });

    expect(localFetch).toHaveBeenCalledTimes(1);
    expect(chat).not.toHaveBeenCalled();
  });

  test.each([
    ['a contradicted authority', { status: 'rejected', reason: 'tenant_mismatch' } as const, 'untrusted_authority'],
    ['no verified authority', { status: 'unavailable', reason: 'missing_cloud_url' } as const, 'no_verified_authority'],
  ])('%s fails locally without asking the Local Gateway', async (_label, binding, code) => {
    const localFetch = vi.fn<typeof fetch>();
    const routed = withHostedPlatformInference(localFetch as typeof fetch, () => binding, { localOrigin: local });

    await expect(routed(chatUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'linx' }),
    })).rejects.toMatchObject({ name: 'HostedPlatformRouteError', code });
    expect(localFetch).not.toHaveBeenCalled();
  });

  test('keeps an unmanaged Local deployment on its own Gateway', async () => {
    const localFetch = vi.fn<typeof fetch>().mockResolvedValue(jsonResponse({ local: true }));
    const routed = withHostedPlatformInference(
      localFetch as typeof fetch,
      () => ({ status: 'unavailable', reason: 'not_managed' }),
      { localOrigin: local },
    );

    await routed(chatUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'linx' }),
    });

    expect(localFetch).toHaveBeenCalledTimes(1);
  });

  test('registers itself as the hosted capability of the fetch it returns', () => {
    const read = () => ({ status: 'unavailable', reason: 'not_managed' }) as const;
    const routed = withHostedPlatformInference(vi.fn<typeof fetch>() as typeof fetch, read, { localOrigin: local });
    expect(lookupHostedPlatformBinding(routed)).toEqual({ status: 'unavailable', reason: 'not_managed' });
    expect(lookupHostedPlatformBinding(vi.fn<typeof fetch>() as typeof fetch)).toBeUndefined();
  });
});

describe('withHostedPlatformCatalog', () => {
  const baseCatalog = [{ id: 'kimi-k2.5' }];

  function client(): { listGatewayCatalogModels(): Promise<{ id: string }[]>; listModels(): Promise<{ id: string }[]> } {
    return {
      listGatewayCatalogModels: vi.fn(async () => baseCatalog.map((row) => ({ ...row }))),
      listModels: vi.fn(async () => [{ id: 'personal' }]),
    };
  }

  test('replaces only the deployment directory with the hosted one', async () => {
    const inner = client();
    const overlay = withHostedPlatformCatalog(inner, () => ({
      status: 'ready',
      models: {
        origin: OFFICIAL_API,
        webId: WEB_ID,
        listCatalog: async () => [{ id: 'linx' }, { id: 'linx-lite' }],
        chat: async () => jsonResponse({}),
      },
    }));

    expect(overlay.listGatewayCatalogModels).not.toBe(inner.listGatewayCatalogModels);
    await expect(overlay.listGatewayCatalogModels?.()).resolves.toEqual([{ id: 'linx' }, { id: 'linx-lite' }]);
    expect(inner.listGatewayCatalogModels).not.toHaveBeenCalled();
    await expect(overlay.listModels()).resolves.toEqual([{ id: 'personal' }]);
  });

  test('keeps the Gateway directory when this host has no hosted route', async () => {
    for (const binding of [undefined, { status: 'unavailable', reason: 'not_managed' } as const]) {
      const inner = client();
      const overlay = withHostedPlatformCatalog(inner, () => binding);
      await expect(overlay.listGatewayCatalogModels()).resolves.toEqual(baseCatalog);
      expect(inner.listGatewayCatalogModels).toHaveBeenCalledTimes(1);
    }
  });

  test('surfaces a restricted hosted route as a local failure, not an empty directory', async () => {
    const inner = client();
    const overlay = withHostedPlatformCatalog(inner, () => ({ status: 'rejected', reason: 'local_authority' }));
    const error = await failureOf(async () => overlay.listGatewayCatalogModels());
    expect(error.code).toBe('untrusted_authority');
    expect(error.message).toBe('Cloud API 地址指向本机，已拒绝平台模型请求。');
    expect(inner.listGatewayCatalogModels).not.toHaveBeenCalled();
  });
});

describe('hostedPlatformBinding', () => {
  test('keeps the resolution reason when no adapter could be built', () => {
    expect(hostedPlatformBinding({ status: 'unavailable', reason: 'missing_issuer' }, undefined))
      .toEqual({ status: 'unavailable', reason: 'missing_issuer' });
    expect(hostedPlatformBinding({ status: 'rejected', reason: 'insecure_authority' }, undefined))
      .toEqual({ status: 'rejected', reason: 'insecure_authority' });
    expect(hostedPlatformBinding({
      status: 'ready',
      authority: authority(),
    }, undefined)).toEqual({ status: 'unavailable', reason: 'missing_owner' });
  });
});

describe('isPlatformModelId and the wire id it publishes', () => {
  test.each([
    ['linx', 'linx'],
    ['LINX', 'linx'],
    ['undefineds/linx', 'linx'],
    ['xpod-builtin/linx', 'linx'],
    ['linx-lite', 'linx-lite'],
    ['undefineds/LINX-LITE', 'linx-lite'],
    ['xpod-builtin/linx-lite', 'linx-lite'],
  ] as const)('accepts %s and publishes %s', (id, wire) => {
    expect(isPlatformModelId(id)).toBe(true);
    expect(platformWireModelId(id)).toBe(wire);
  });
  test.each([
    'other/linx', 'org/linx-lite', 'linx-mini', 'undefineds/linx-pro',
    'xpod-builtin/linx-pro', 'xpod-builtin/other/linx', 'xpod-builtin/', 'different/linx', '',
  ])('refuses %s', (id) => {
    expect(isPlatformModelId(id)).toBe(false);
    expect(platformWireModelId(id)).toBeUndefined();
  });
});

describe('registerHostedPlatformModels', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  test('reads the binding of the exact fetch it was registered against', () => {
    const first = vi.fn<typeof fetch>() as typeof fetch;
    const second = vi.fn<typeof fetch>() as typeof fetch;
    registerHostedPlatformModels(first, () => ({ status: 'unavailable', reason: 'missing_cloud_url' }));
    expect(lookupHostedPlatformBinding(first)).toEqual({ status: 'unavailable', reason: 'missing_cloud_url' });
    expect(lookupHostedPlatformBinding(second)).toBeUndefined();
  });
});
