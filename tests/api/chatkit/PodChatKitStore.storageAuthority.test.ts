import { asValue, createContainer } from 'awilix';
import { describe, expect, it, vi } from 'vitest';
import { drizzle } from '@undefineds.co/drizzle-solid';
import { taskResource } from '@undefineds.co/models';
import { PodChatKitStore, type PodChatKitStoreOptions } from '../../../src/api/chatkit/pod-store';
import { registerCommonServices } from '../../../src/api/container/common';
import type { StoreContext } from '../../../src/api/chatkit/store';
import type { ThreadMetadata } from '../../../src/api/chatkit/types';

const WEB_ID = 'https://id.example/alice/profile/card#me';
const STORAGE = 'https://storage.example/alice/';
const THREAD_ID = 'task/task_1/index.ttl#thread_1';

function context(): StoreContext {
  return { userId: WEB_ID, auth: { type: 'solid', webId: WEB_ID } };
}
function thread(): ThreadMetadata {
  return { id: THREAD_ID, parent: 'task/index.ttl#task_1', status: { type: 'active' },
    created_at: 1, updated_at: 1, workspace: `${STORAGE}work/` };
}
function transport(denied = false) {
  return vi.fn<Parameters<typeof fetch>, ReturnType<typeof fetch>>(async (input, init) => {
    const url = String(input);
    if (url.startsWith('https://id.example/') || denied) return new Response(null, { status: 403 });
    const method = init?.method ?? 'GET';
    return new Response(null, { status: method === 'PUT' ? 201 : method === 'PATCH' ? 205 : 404 });
  });
}
function wiredStore(roots: string[], request: typeof fetch) {
  const container = createContainer();
  registerCommonServices(container);
  const lookup = {
    findByWebId: vi.fn(async () => roots.length ? { storageUrl: roots[0], baseUrl: roots[0] } : undefined),
    findAllByWebId: vi.fn(async () => roots.map(storageUrl => ({ storageUrl, baseUrl: storageUrl }))),
  };
  container.register({
    config: asValue({ edition: 'local' }), ownerPodAccess: asValue({ getPodFetch: async () => request }),
    podLookupRepo: asValue(lookup), serverGroupReconcilerService: asValue(undefined),
  });
  return { store: container.resolve<PodChatKitStore>('chatKitStore'), lookup };
}

describe('ChatKit authoritative Pod storage', () => {
  it('identifies the embedding connection by its resource in the verified Pod', async () => {
    const base = transport();
    const credentialIri = `${STORAGE}settings/credentials.ttl#exact-connection`;
    const request = vi.fn<Parameters<typeof fetch>, ReturnType<typeof fetch>>(async (input, init) => {
      if (String(input) !== `${STORAGE}settings/-/sparql`) return base(input, init);
      return Response.json({ results: { bindings: [{
        cred: { type: 'uri', value: credentialIri },
        provider: { type: 'uri', value: `${STORAGE}settings/providers/openai.ttl` },
        providerBaseUrl: { type: 'literal', value: 'https://api.openai.com/v1' },
        apiKey: { type: 'literal', value: 'fixture-only' },
      }] } });
    });
    const { store } = wiredStore([STORAGE], request);
    await expect(store.getAiConfig(context())).resolves.toMatchObject({
      credentialId: 'credentials.ttl#exact-connection', credentialIri, providerId: 'openai',
    });
    expect(request.mock.calls.every(([input]) => String(input).startsWith(STORAGE))).toBe(true);
  });

  it('creates the Task thread through real drizzle at Local storage and never Cloud card data', async () => {
    const request = transport();
    const { store } = wiredStore([STORAGE], request);
    await store.saveThread(thread(), context());
    const targets = request.mock.calls.map(([input, init]) => ({ url: String(input), method: init?.method ?? 'GET' }));
    expect(targets.some(row => row.url === `${STORAGE}.data/task/task_1/index.ttl` && ['PUT', 'PATCH'].includes(row.method))).toBe(true);
    expect(targets.every(row => row.url.startsWith(STORAGE))).toBe(true);
  });

  it('reads the committed Task through the authenticated Pod binding', async () => {
    const id = 'index.ttl#task_1';
    const document = `${STORAGE}.data/task/index.ttl`;
    const fallback = transport();
    let status = 'active';
    const request = vi.fn<Parameters<typeof fetch>, ReturnType<typeof fetch>>(async (input, init) => {
      if (String(input) !== document) return fallback(input, init);
      const turtle = `<#task_1> a <${taskResource.config.type}>; <${taskResource.columns.status.options.predicate}> "${status}".`;
      return new Response(turtle, { headers: { 'content-type': 'text/turtle' } });
    });
    const { store } = wiredStore([STORAGE], request);
    const bound = { ...context(), podUrl: STORAGE } as StoreContext;
    await expect(store.loadTask(id, bound)).resolves.toMatchObject({ id, status: 'active' });
    status = 'blocked';
    request.mockClear();
    await expect(store.loadCommittedTask(id, bound)).resolves.toMatchObject({ id, status: 'blocked' });
    expect(request.mock.calls.some(([input]) => String(input) === document)).toBe(true);

    request.mockClear();
    bound.podUrl = 'https://other.example/alice/';
    await expect(store.loadCommittedTask(id, bound)).rejects.toThrow(/storage.*binding.*changed/i);
    expect(request).not.toHaveBeenCalled();
  });

  it('fails before data access when no owned storage binding is available', async () => {
    const request = transport();
    const { store } = wiredStore([], request);
    await expect(store.saveThread(thread(), context())).rejects.toThrow('service_access_missing');
    expect(request).not.toHaveBeenCalled();
  });

  it('refuses multiple storage roots for the same WebID', async () => {
    const request = transport();
    const { store } = wiredStore([STORAGE, 'https://other.example/alice/'], request);
    await expect(store.saveThread(thread(), context())).rejects.toThrow(/storage.*ambiguous/i);
    expect(request).not.toHaveBeenCalled();
  });

  it('deduplicates repeated bindings of one storage root', async () => {
    const request = transport();
    const { store, lookup } = wiredStore([STORAGE, STORAGE.replace(/\/$/u, '')], request);
    await store.saveThread(thread(), context());
    expect(lookup.findAllByWebId).toHaveBeenCalledWith(WEB_ID);
    expect(request.mock.calls.every(([input]) => String(input).startsWith(STORAGE))).toBe(true);
  });

  it('retains a real Local storage 403 without treating it as missing or trying Cloud', async () => {
    const request = transport(true);
    const { store } = wiredStore([STORAGE], request);
    await expect(store.saveThread(thread(), context())).rejects.toThrow();
    expect(request.mock.calls.every(([input]) => String(input).startsWith(STORAGE))).toBe(true);
    expect(request.mock.calls.every(([, init]) => !['PUT', 'PATCH'].includes(init?.method ?? 'GET'))).toBe(true);
  });

  it('uses a previously verified explicit context root without selecting another binding', async () => {
    const request = transport();
    const resolver = vi.fn(async () => 'https://other.example/alice/');
    const store = new PodChatKitStore({ podAccess: { getPodFetch: async () => request },
      podBaseUrlResolver: resolver } as PodChatKitStoreOptions);
    await store.saveThread(thread(), { ...context(), podUrl: STORAGE } as StoreContext);
    expect(resolver).not.toHaveBeenCalled();
    expect(request.mock.calls.every(([input]) => String(input).startsWith(STORAGE))).toBe(true);
  });

  it('rejects changing an explicit root on a context with an already bound database', async () => {
    const request = transport();
    const { store } = wiredStore([STORAGE], request);
    const boundContext = { ...context(), podUrl: STORAGE } as StoreContext;
    await store.saveThread(thread(), boundContext);
    const db = (boundContext as StoreContext & { _cachedDb?: unknown })._cachedDb;
    request.mockClear();
    (boundContext as StoreContext & { podUrl: string }).podUrl = 'https://other.example/alice/';
    await expect(store.saveThread(thread(), boundContext)).rejects.toThrow(/storage.*binding.*changed/i);
    expect(request).not.toHaveBeenCalled();
    expect((boundContext as StoreContext & { _cachedDb?: unknown })._cachedDb).toBe(db);
  });

  it('preserves the explicit Standalone database binding contract', async () => {
    const request = transport();
    const db = drizzle({ fetch: request, info: { webId: WEB_ID, isLoggedIn: true } }, { podUrl: STORAGE });
    const store = new PodChatKitStore({});
    await store.saveThread(thread(), { ...context(), _cachedDb: db } as StoreContext);
    expect(request.mock.calls.every(([input]) => String(input).startsWith(STORAGE))).toBe(true);
  });

  it('isolates equal resource ids in two selected Pods and reuses only the same Pod database', async () => {
    const otherRoot = 'https://other.example/alice/';
    const request = transport();
    const { store } = wiredStore([STORAGE, otherRoot], request);
    const selected = (root: string): StoreContext => ({ ...context(), auth: { type: 'solid', webId: WEB_ID, requestedPodUrl: root } });
    const first = selected(STORAGE); const second = selected(otherRoot);
    await store.saveThread(thread(), first);
    const firstDb = (first as { _cachedDb?: unknown })._cachedDb;
    await store.saveThread(thread(), first);
    expect((first as { _cachedDb?: unknown })._cachedDb).toBe(firstDb);
    await store.saveThread(thread(), second);
    expect((second as { _cachedDb?: unknown })._cachedDb).not.toBe(firstDb);
    const writes = request.mock.calls.filter(([, init]) => ['PUT', 'PATCH'].includes(init?.method ?? 'GET')).map(([input]) => String(input));
    expect(writes).toContain(`${STORAGE}.data/task/task_1/index.ttl`);
    expect(writes).toContain(`${otherRoot}.data/task/task_1/index.ttl`);
  });

  it('refuses an existing Pod-scoped grant selecting another owned Pod before any access', async () => {
    const request = transport();
    const { store } = wiredStore([STORAGE, 'https://other.example/alice/'], request);
    await expect(store.saveThread(thread(), { ...context(), podUrl: STORAGE,
      auth: { type: 'solid', webId: WEB_ID, authorizedPodUrl: STORAGE, requestedPodUrl: 'https://other.example/alice/' },
    } as StoreContext)).rejects.toThrow();
    expect(request).not.toHaveBeenCalled();
  });

  it('cannot resume or write the old Run after the request context selects another Pod', async () => {
    const request = transport();
    const { store } = wiredStore([STORAGE, 'https://other.example/alice/'], request);
    const boundContext: StoreContext = { ...context(), auth: { type: 'solid', webId: WEB_ID, requestedPodUrl: STORAGE } };
    await store.saveThread(thread(), boundContext);
    request.mockClear();
    boundContext.auth = { type: 'solid', webId: WEB_ID, requestedPodUrl: 'https://other.example/alice/' };
    await expect(store.loadRun('task/task_1/2026/10/05/runs.ttl#run_1', boundContext)).rejects.toThrow(/binding.*changed/i);
    await expect(store.saveRun({ id: 'task/task_1/2026/10/05/runs.ttl#run_1', thread: THREAD_ID,
      status: 'running', workspace: `${STORAGE}work/`, runner: 'pi:pi', createdAt: 1, updatedAt: 2 }, boundContext))
      .rejects.toThrow(/binding.*changed/i);
    expect(request).not.toHaveBeenCalled();
  });

  it('forwards the task credential binding to Pod access and binds it to the cached database', async () => {
    const request = transport();
    const getPodFetch = vi.fn(async () => request);
    const store = new PodChatKitStore({ podAccess: { getPodFetch }, podBaseUrlResolver: async () => STORAGE });
    const boundContext = { ...context(), taskCredential: { credentialRef: 'taskcred_a', version: 3 } } as StoreContext;
    await store.saveThread(thread(), boundContext);
    expect(getPodFetch).toHaveBeenCalledWith(WEB_ID, expect.objectContaining({
      taskCredential: { credentialRef: 'taskcred_a', version: 3 },
    }));
    expect((boundContext as { _cachedAuth?: string })._cachedAuth).toBeDefined();
  });

  it('does not reuse a cached database after the task credential binding changes', async () => {
    const request = transport();
    const getPodFetch = vi.fn(async () => request);
    const store = new PodChatKitStore({ podAccess: { getPodFetch }, podBaseUrlResolver: async () => STORAGE });
    const boundContext = { ...context(), taskCredential: { credentialRef: 'taskcred_a', version: 3 } } as StoreContext;
    await store.saveThread(thread(), boundContext);
    const callsBefore = getPodFetch.mock.calls.length;
    (boundContext as { taskCredential?: unknown }).taskCredential = { credentialRef: 'taskcred_a', version: 4 };
    await expect(store.saveThread(thread(), boundContext)).rejects.toThrow(/credential binding changed/i);
    expect(getPodFetch.mock.calls.length).toBe(callsBefore);
  });
});
