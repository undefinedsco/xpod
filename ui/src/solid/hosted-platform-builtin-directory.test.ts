import { describe, expect, test, vi } from 'vitest';
import type { AiBuiltinProviderSummary } from '@undefineds.co/ai-connections/client';
import {
  createHostedPlatformModels,
  HostedPlatformRouteError,
  withHostedPlatformBuiltinDirectory,
  type HostedPlatformAuthority,
  type HostedPlatformOwner,
  type HostedPlatformSession,
} from './hosted-platform-models';

/**
 * The deployment's declared read-only directory, read over the hosted route.
 *
 * The security-relevant facts are all here: the request is the one canonical
 * path on the verified Cloud origin, only rows the deployment declares about
 * itself are accepted, a malformed row never becomes a provider or a model, and
 * a response minted for one session generation is never adopted by the next.
 * `withHostedPlatformBuiltinDirectory` then shows the same read reaching the
 * client while every other client method keeps its local answer.
 *
 * The row rules themselves are not restated in this adapter: they are the shared
 * contract's (`parseBuiltinProviderDirectory`), which this file exercises through
 * the adapter rather than through a copy.
 */

const WEB_ID = 'https://node.example/alice/profile/card#me';
const ISSUER = 'https://id.undefineds.co/';
const API_ORIGIN = 'https://api.undefineds.co';
const POD_URL = 'https://node.example/alice/';

function authority(overrides: Partial<HostedPlatformAuthority> = {}): HostedPlatformAuthority {
  return { webId: WEB_ID, issuer: ISSUER, apiOrigin: API_ORIGIN, ...overrides };
}

function session(overrides: Partial<HostedPlatformSession> = {}): HostedPlatformSession {
  return {
    authorizedFetch: vi.fn() as unknown as typeof fetch,
    currentOwner: () => ({ webId: WEB_ID, issuer: ISSUER }),
    ...overrides,
  };
}

function jsonResponse(payload: unknown, init: ResponseInit = {}): Response {
  return new Response(JSON.stringify(payload), {
    status: 200,
    ...init,
    headers: { 'content-type': 'application/json' },
  });
}

/** What the Local Gateway answers when it has no declared directory of its own. */
function localRow(): AiBuiltinProviderSummary {
  return {
    id: 'local-builtin',
    name: 'Local',
    status: 'available',
    models: [{ id: 'local-model', provider: 'local-builtin' }],
  };
}

/** One row exactly as the Cloud `/api/ai/providers` route publishes it. */
function declaredRow(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'xpod-builtin',
    name: 'Xpod',
    status: 'available',
    builtin: true,
    readOnly: true,
    offerings: [],
    credentials: [],
    selectedModels: [
      { id: 'linx', provider: 'xpod-builtin', displayName: 'linx', protocols: ['chatCompletions', 'responses'] },
      { id: 'linx-lite', provider: 'xpod-builtin', displayName: 'linx-lite', protocols: ['chatCompletions', 'responses'] },
    ],
    ...overrides,
  };
}

function modelsWith(
  payload: unknown,
  options: {
    owner?: () => HostedPlatformOwner;
    authorizedFetch?: typeof fetch;
  } = {},
) {
  const authorizedFetch = options.authorizedFetch
    ?? vi.fn().mockResolvedValue(jsonResponse(payload)) as unknown as typeof fetch;
  return createHostedPlatformModels({
    authority: authority(),
    session: session({
      authorizedFetch,
      ...(options.owner ? { currentOwner: options.owner } : {}),
    }),
  });
}

describe('listBuiltinProviders', () => {
  test('reads the declared directory from the one canonical Cloud path', async () => {
    const authorizedFetch = vi.fn().mockResolvedValue(jsonResponse({ data: [declaredRow()] })) as unknown as typeof fetch;
    const models = modelsWith({ data: [declaredRow()] }, { authorizedFetch });

    await expect(models.listBuiltinProviders()).resolves.toEqual([{
      id: 'xpod-builtin',
      name: 'Xpod',
      status: 'available',
      models: [
        { id: 'linx', displayName: 'linx', provider: 'xpod-builtin' },
        { id: 'linx-lite', displayName: 'linx-lite', provider: 'xpod-builtin' },
      ],
    }]);

    expect(authorizedFetch).toHaveBeenCalledTimes(1);
    const [url, init] = vi.mocked(authorizedFetch).mock.calls[0]!;
    expect(url).toBe(`${API_ORIGIN}/api/ai/providers`);
    expect(init).toMatchObject({
      method: 'GET',
      credentials: 'omit',
      mode: 'cors',
      redirect: 'error',
      cache: 'no-store',
    });
    // No caller credential, Pod binding or foreign header is forwarded.
    expect(Object.keys(init?.headers ?? {}).map((key) => key.toLowerCase())).toEqual(['accept']);
    expect(init?.body).toBeUndefined();
  });

  test('drops every row the deployment does not declare about itself', async () => {
    const models = modelsWith({
      data: [
        declaredRow(),
        // A Pod-backed connection: the user owns a credential for it.
        { id: 'openai', name: 'OpenAI', status: 'available', offerings: [], credentials: [{ id: 'mine' }] },
        // Declared flags but claims credentials: malformed, not partially accepted.
        declaredRow({ id: 'second-builtin', credentials: [{ id: 'leak' }] }),
        declaredRow({ id: 'third-builtin', offerings: [{ id: 'plan' }] }),
        declaredRow({ id: 'fourth-builtin', readOnly: false }),
        declaredRow({ id: 'fifth-builtin', builtin: false }),
        // A declared row must carry a real provider status.
        declaredRow({ id: 'sixth-builtin', status: 'connected' }),
        declaredRow({ id: '   ' }),
        declaredRow({ id: 'xpod-builtin' }),
      ],
    });

    await expect(models.listBuiltinProviders()).resolves.toEqual([{
      id: 'xpod-builtin',
      name: 'Xpod',
      status: 'available',
      models: [
        { id: 'linx', displayName: 'linx', provider: 'xpod-builtin' },
        { id: 'linx-lite', displayName: 'linx-lite', provider: 'xpod-builtin' },
      ],
    }]);
  });

  test('keeps a model out of a provider it does not belong to', async () => {
    const models = modelsWith({
      data: [declaredRow({
        selectedModels: [
          { id: 'linx', provider: 'xpod-builtin' },
          // Another provider's entry, not this directory's.
          { id: 'gpt-5', provider: 'openai' },
          // Claiming two owners at once is not a declaration.
          { id: 'linx-lite', providerId: 'undefineds' },
        ],
      })],
    });

    const providers = await models.listBuiltinProviders();
    expect(providers[0]?.models).toEqual([{ id: 'linx', provider: 'xpod-builtin' }]);
  });

  test('reports a malformed directory as an invalid response, not as an empty deployment', async () => {
    for (const payload of [
      { models: [] },
      { data: 'none' },
      [],
      null,
    ]) {
      const models = modelsWith(payload);
      await expect(models.listBuiltinProviders()).rejects.toMatchObject({
        name: 'HostedPlatformRouteError',
        code: 'invalid_response',
      });
    }
  });

  test('treats a directory with no declared row as a valid empty deployment', async () => {
    const models = modelsWith({ data: [{ id: 'openai', status: 'available', offerings: [], credentials: [] }] });
    await expect(models.listBuiltinProviders()).resolves.toEqual([]);
  });

  test('fails locally on an unsuccessful hosted response', async () => {
    const models = modelsWith({}, {
      authorizedFetch: vi.fn().mockResolvedValue(
        jsonResponse({ error: 'builtin_unavailable' }, { status: 503 }),
      ) as unknown as typeof fetch,
    });
    await expect(models.listBuiltinProviders()).rejects.toMatchObject({
      name: 'HostedPlatformRouteError',
      code: 'platform_request_failed',
      message: '云端平台模型目录读取失败。',
    });
  });

  test('never adopts a directory minted for a replaced session', async () => {
    const first: HostedPlatformOwner = { webId: WEB_ID, issuer: ISSUER };
    let current = first;
    const models = modelsWith({ data: [declaredRow()] }, { owner: () => current });

    current = { webId: 'https://node.example/bob/profile/card#me', issuer: ISSUER };

    // Checked before the request is made: the previous grant is not spent.
    await expect(models.listBuiltinProviders()).rejects.toMatchObject({ code: 'stale_owner' });
  });

  test('never adopts a directory read by an earlier authentication generation', async () => {
    // Headers arrive first, then the session is replaced, then the body. This is
    // the window a same-WebID re-authentication creates, and the previous
    // generation's bytes must not be delivered into it.
    const snapshot = { status: 'authenticated', webId: WEB_ID };
    let current: HostedPlatformOwner = { webId: WEB_ID, issuer: ISSUER, sessionSnapshot: snapshot };
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    let openedHeaders!: () => void;
    const headers = new Promise<void>((resolve) => { openedHeaders = resolve; });
    const models = modelsWith({}, {
      owner: () => current,
      authorizedFetch: vi.fn().mockImplementation(async () => new Response(
        new ReadableStream({ start(value) { controller = value; openedHeaders(); } }),
        { headers: { 'content-type': 'application/json' } },
      )) as unknown as typeof fetch,
    });

    const inFlight = models.listBuiltinProviders();
    await headers;
    // Let the post-headers check settle: the window under test is the one where
    // only the body is still outstanding.
    await new Promise((resolve) => setTimeout(resolve, 5));
    // Same WebID, new authentication: the SDK publishes a new snapshot.
    current = { webId: WEB_ID, issuer: ISSUER, sessionSnapshot: { status: 'authenticated', webId: WEB_ID } };
    controller.enqueue(new TextEncoder().encode(JSON.stringify({ data: [declaredRow()] })));
    controller.close();

    await expect(inFlight).rejects.toMatchObject({ code: 'stale_owner' });
  });

  test('rejects a hosted response that redirects off the verified origin', async () => {
    const redirect = jsonResponse({ data: [declaredRow()] });
    Object.defineProperty(redirect, 'url', { value: 'https://elsewhere.example/api/ai/providers' });
    const models = modelsWith({}, {
      authorizedFetch: vi.fn().mockResolvedValue(redirect) as unknown as typeof fetch,
    });

    await expect(models.listBuiltinProviders()).rejects.toMatchObject({ code: 'redirected' });
  });
});

describe('withHostedPlatformBuiltinDirectory', () => {
  function client() {
    const local = vi.fn(async (): Promise<AiBuiltinProviderSummary[]> => [localRow()]);
    return {
      podBaseUrl: POD_URL,
      listBuiltinProviders: local,
      listProviders: vi.fn(async () => [{ id: 'openai' }]),
      listModels: vi.fn(async () => [{ id: 'personal', provider: 'openai' }]),
      createApiKeyCredential: vi.fn(async () => ({ id: 'created' })),
    };
  }

  test('reads the declared directory over the hosted route when one is ready', async () => {
    const base = client();
    const hosted = modelsWith({ data: [declaredRow()] });
    const decorated = withHostedPlatformBuiltinDirectory(base, () => ({ status: 'ready', models: hosted }));

    const providers = await decorated.listBuiltinProviders!();
    expect(providers.map((provider) => provider.id)).toEqual(['xpod-builtin']);
    expect(base.listBuiltinProviders).not.toHaveBeenCalled();
    // Every other method keeps its local answer, including the write paths.
    expect(await decorated.listProviders()).toEqual([{ id: 'openai' }]);
    expect(await decorated.listModels()).toEqual([{ id: 'personal', provider: 'openai' }]);
    expect(await decorated.createApiKeyCredential()).toEqual({ id: 'created' });
  });

  test('keeps the Gateway directory on an unmanaged or unread host', async () => {
    for (const binding of [undefined, { status: 'unavailable', reason: 'not_managed' } as const]) {
      const base = client();
      const decorated = withHostedPlatformBuiltinDirectory(base, () => binding);
      await expect(decorated.listBuiltinProviders!()).resolves.toEqual([localRow()]);
      expect(base.listBuiltinProviders).toHaveBeenCalledTimes(1);
    }
  });

  test('surfaces a contradicted authority instead of the Local Gateway answer', async () => {
    const base = client();
    const decorated = withHostedPlatformBuiltinDirectory(base, () => ({ status: 'rejected', reason: 'local_authority' }));

    const error = await decorated.listBuiltinProviders!().then(
      () => { throw new Error('expected the hosted directory to fail'); },
      (cause: unknown) => cause as HostedPlatformRouteError,
    );
    expect(error).toBeInstanceOf(HostedPlatformRouteError);
    expect(error.code).toBe('untrusted_authority');
    // The Local Gateway was not asked: its empty answer would claim the page
    // knows there are no built-ins when it does not.
    expect(base.listBuiltinProviders).not.toHaveBeenCalled();
  });

  test('leaves a client without the directory surface untouched', () => {
    const base = { podBaseUrl: POD_URL, listModels: vi.fn() };
    expect(withHostedPlatformBuiltinDirectory(base, () => undefined)).toBe(base);
  });

  test('keeps the Pod binding immutable through the decoration', () => {
    const decorated = withHostedPlatformBuiltinDirectory(client(), () => undefined);
    expect(decorated.podBaseUrl).toBe(POD_URL);
    expect(Object.getOwnPropertyDescriptor(decorated, 'podBaseUrl')?.configurable).toBe(false);
    expect(() => {
      (decorated as { podBaseUrl: string }).podBaseUrl = 'https://elsewhere.example/';
    }).toThrow();
  });
});
