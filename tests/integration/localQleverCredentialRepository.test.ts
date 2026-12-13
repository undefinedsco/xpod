import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { rm } from 'node:fs/promises';
import path from 'node:path';
import { Parser } from 'n3';
import { afterEach, describe, expect, it } from 'vitest';
import {
  alias,
  drizzle,
  eq,
  type SolidAuthSession,
  type SolidDatabase,
} from '@undefineds.co/drizzle-solid';
import { aiModelResource, aiProviderResource, credentialResource } from '@undefineds.co/models';
import type { AiGatewayModel, AiProviderSummary } from '@undefineds.co/ai-connections/client';
import { PodConnectedCredentialRepository } from '../../src/api/ai-gateway/connect';
import { executionHostModelSelectionRef } from '../../src/api/ai-gateway/credentials/ExecutionHostConnection';
import { createDefaultProviderRegistry } from '../../src/api/ai-gateway/providers/ProviderRegistry';
import { ModelRouter } from '../../src/api/ai-gateway/routing/ModelRouter';
import { InMemorySessionAffinityStore } from '../../src/api/ai-gateway/routing/InMemorySessionAffinityStore';
import { createInterfaceKeyPodAccess } from '../helpers/podInterfaceKeyAccess';
import { createAiConnectionsController } from '../../packages/ai-connections/src/controller';
import type { WebExtensionHost } from '@undefineds.co/extension-sdk/web';
import { createXpodAiConnectionsPodStore } from '../../ui/src/extensions/XpodAiConnectionsPodStore';
import { XpodTestStack } from '../helpers/XpodTestStack';
import {
  listPodConnectionModelSelections,
  savePodConnectionModelSelection,
} from '../../src/shared/pod-connection-model-selections';
import {
  loginWithClientCredentials,
  setupAccount,
  type ClientCredentialsSolidSession,
} from './helpers/solidAccount';

const runtimeCommand = process.env.XPOD_QLEVER_ACCEPTANCE_RUNTIME_COMMAND;
const runtimeTest = runtimeCommand ? it : it.skip;

describe('Local QLever credential repository', () => {
  let stack: XpodTestStack | undefined;
  let session: ClientCredentialsSolidSession | undefined;
  let runtimeRoot: string | undefined;

  afterEach(async () => {
    await session?.logout().catch(() => undefined);
    await stack?.stop();
    if (runtimeRoot) await rm(runtimeRoot, { recursive: true, force: true });
  });

  runtimeTest('reopens same-id selections across providers after a partially failed refresh', async () => {
    runtimeRoot = path.resolve('.test-data', 'local-qlever-credential-repository', randomUUID());
    stack = new XpodTestStack();
    await stack.start('local', {
      authMode: 'acp',
      open: false,
      transport: 'port',
      runtimeRoot,
      logLevel: 'error',
      env: { XPOD_QLEVER_LOCAL_RUNTIME_COMMAND: runtimeCommand! },
    });
    const account = (await setupAccount(stack.baseUrl.replace(/\/$/u, ''), 'cross-provider-selection'))!;
    session = await loginWithClientCredentials(account);
    const { webId, podUrl } = account;
    const newDatabase = () => drizzle(session!, {
      podUrl,
      schema: { aiProvider: aiProviderResource, aiModel: aiModelResource, credential: credentialResource },
      autoConnect: false,
      resourcePreparation: 'off',
    }) as SolidDatabase;
    const newStore = () => createXpodAiConnectionsPodStore({
      database: newDatabase(), authenticatedFetch: session!.fetch, webId, podUrl,
    });

    const sources = [
      { provider: 'openai', id: credentialResource.buildId({ id: 'openai-selected' }), selected: true },
      { provider: 'openai', id: credentialResource.buildId({ id: 'openai-other' }), selected: false },
      { provider: 'deepseek', id: credentialResource.buildId({ id: 'deepseek-selected' }), selected: true },
    ] as const;
    const writer = newStore();
    for (const source of sources) {
      const created = await writer.createApiKeyCredential!(source.provider, {
        id: source.id, offeringId: 'api-platform', apiKey: 'fixture-api-key',
      }) as { version: number };
      await writer.markCredentialHealth!(source.provider, source.id, 'healthy', created.version);
    }

    const sharedId = 'cross-provider-fixture';
    let refreshed = false;
    const modelRequests: { provider: string; credentialId: string; status: number }[] = [];
    const upstream: typeof fetch = async (input, init) => {
      const url = new URL(String(input));
      const provider = url.pathname.match(/\/api\/ai\/gateway\/providers\/(openai|deepseek)\/models\/refresh$/u)?.[1];
      if (url.origin !== new URL(podUrl).origin || init?.method !== 'POST' || !provider) {
        throw new Error('Unexpected model fixture request');
      }
      const { credentialId } = JSON.parse(String(init.body)) as { credentialId: string };
      const source = sources.find(candidate => candidate.provider === provider && candidate.id === credentialId);
      if (!source) throw new Error('Discovery selected an unexpected connection');
      const status = refreshed && source === sources[0] ? 503 : 200;
      modelRequests.push({ provider, credentialId, status });
      if (status === 503) return Response.json({ error: 'fixture temporarily unavailable' }, { status });
      const id = source.selected ? sharedId : 'other-model';
      return Response.json({
        provider, credential: credentialId, source: 'fixture:/models',
        models: [{ id, modelType: 'chat', displayName: `${provider} ${refreshed ? 'refreshed' : 'initial'}` }],
      });
    };
    const newClient = () => createAiConnectionsController({
      solid: {
        session: { fetch: upstream, getSnapshot: () => ({ status: 'authenticated', webId }), subscribe: () => () => undefined },
        pod: { status: 'ready', current: { webId, podUrl, database: newDatabase(), collections: 'ready' } },
        requireLogin: async () => undefined,
      },
      navigation: { openExternal: async () => undefined },
      capabilities: { aiConnectionsPodStore: newStore() },
    } as WebExtensionHost).client!;

    const client = newClient();
    for (const provider of ['openai', 'deepseek'] as const) {
      expect(await client.discoverModels(provider)).toMatchObject({ complete: true });
    }
    for (const { provider, id, selected } of sources) {
      await client.saveModelSelection!(provider, [{ id: selected ? sharedId : 'other-model' }], id);
    }

    const readSelections = () => listPodConnectionModelSelections(newDatabase(), podUrl);
    const expectedMembership = new Map(sources.map(({ provider, id, selected }) => [
      credentialResource.buildIri(podUrl, { id }),
      [aiModelResource.buildIri(podUrl, { id: `${provider}.ttl#${selected ? sharedId : 'other-model'}` })],
    ]));
    expect(await readSelections()).toEqual(expectedMembership);

    refreshed = true;
    const reopened = newClient();
    const [partial, healthy] = await Promise.all([
      reopened.discoverModels('openai'),
      reopened.discoverModels('deepseek'),
    ]);
    expect(partial).toMatchObject({ complete: false, models: [{ id: 'other-model' }] });
    expect(partial.models).toHaveLength(1);
    expect(healthy).toMatchObject({ complete: true, models: [{ id: sharedId, displayName: 'deepseek refreshed' }] });
    expect(modelRequests.filter(({ status }) => status === 503)).toEqual([
      { provider: sources[0].provider, credentialId: sources[0].id, status: 503 },
    ]);
    expect(await readSelections()).toEqual(expectedMembership);

    const reopenedStore = newStore();
    const reopenedCatalog = await reopenedStore.listModels!() as AiGatewayModel[];
    expect(reopenedCatalog.filter(model => model.id === sharedId)).toHaveLength(2);
    expect(reopenedCatalog).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: sharedId, provider: 'openai', displayName: 'openai initial' }),
      expect.objectContaining({ id: sharedId, provider: 'deepseek', displayName: 'deepseek refreshed' }),
    ]));
    const desktopProviders = await reopenedStore.listProviders() as AiProviderSummary[];
    for (const { provider, id, selected } of sources) {
      expect(desktopProviders.find(row => row.id === provider)?.selectedModels.filter(model => model.credentialId === id)).toEqual([
        expect.objectContaining({ id: selected ? sharedId : 'other-model', provider, credentialId: id }),
      ]);
    }
    const { podAccess, auth } = await createInterfaceKeyPodAccess({
      webId, clientId: account.clientId, clientSecret: account.clientSecret,
      tokenEndpoint: new URL('.oidc/token', account.issuer).href, publicBaseUrl: account.issuer,
    });
    const gatewayInput = { webId, deployment: 'local', auth } as const;
    const router = new ModelRouter({
      registry: createDefaultProviderRegistry(),
      affinityStore: new InMemorySessionAffinityStore({ secret: randomUUID() }),
      credentials: () => new PodConnectedCredentialRepository({
        podAccess, podBaseUrlResolver: async () => podUrl, providerIds: ['openai', 'deepseek'],
      }).listCredentials(gatewayInput),
    });
    await expect(router.route({ ...gatewayInput, model: `openai/${sharedId}`, explicitCredentialId: sources[1].id }))
      .rejects.toMatchObject({ code: 'credential_unavailable' });
    const listed = (await router.listVisibleModels(gatewayInput)).filter(row => row.id === sharedId);
    expect(listed.map(({ owned_by }) => owned_by).sort()).toEqual(['deepseek', 'openai']);
    for (const { provider, id } of sources.filter(source => source.selected)) {
      await expect(router.route({ ...gatewayInput, model: `${provider}/${sharedId}` })).resolves.toMatchObject({
        provider: { id: provider },
        model: sharedId,
        credential: { credentialIri: credentialResource.buildIri(podUrl, { id }) },
      });
    }
  }, 60_000);

  runtimeTest('atomically replaces a scoped model selection and preserves the sibling', async () => {
    runtimeRoot = path.resolve('.test-data', 'local-qlever-credential-repository', randomUUID());
    stack = new XpodTestStack();
    await stack.start('local', {
      authMode: 'acp',
      open: false,
      transport: 'port',
      runtimeRoot,
      logLevel: 'error',
      env: { XPOD_QLEVER_LOCAL_RUNTIME_COMMAND: runtimeCommand! },
    });
    const account = (await setupAccount(stack.baseUrl.replace(/\/$/u, ''), 'scoped-selection'))!;
    session = await loginWithClientCredentials(account);
    const { podUrl } = account;
    const newDatabase = () => drizzle(session!, {
      podUrl,
      schema: { aiProvider: aiProviderResource, aiModel: aiModelResource, credential: credentialResource },
      autoConnect: false,
      resourcePreparation: 'off',
    }) as SolidDatabase;
    const ids = ['first', 'second'].map(id => credentialResource.buildId({ id }));
    const [first, second] = ids.map(id => credentialResource.buildIri(podUrl, { id }));
    const [alpha, beta] = ['alpha', 'beta'].map(id => aiModelResource.buildIri(podUrl, {
      id: `openai.ttl#${id}`,
    }));
    const write = (connectionRef: string, modelRefs: string[], authFetch = session!.fetch) =>
      savePodConnectionModelSelection({
        database: newDatabase(), fetch: authFetch, podUrl, connectionRef, modelRefs,
      });
    const read = () => listPodConnectionModelSelections(newDatabase(), podUrl);

    expect(await read()).toEqual(new Map());
    await expect(write(new URL('https://unowned.example/settings/credentials.ttl#first').href, [alpha]))
      .rejects.toThrow('invalid_model_selection_connection');
    const newStore = (authenticatedFetch = session!.fetch) => createXpodAiConnectionsPodStore({
      database: newDatabase(), authenticatedFetch, webId: account.webId, podUrl,
    });
    const store = newStore();
    const readDesktopProvider = async () => (await newStore().listProviders() as AiProviderSummary[])
      .find(provider => provider.id === 'openai');
    for (const [index, id] of ids.entries()) {
      await store.createApiKeyCredential!('openai', {
        id, apiKey: `fixture-model-selection-${index}`, offeringId: 'api-platform',
      });
      await store.markCredentialHealth!('openai', id, 'healthy', 1);
    }
    await store.saveDiscoveredModels!('openai', ids[0], [{ id: 'alpha' }, { id: 'beta' }]);

    const { podAccess, auth } = await createInterfaceKeyPodAccess({
      webId: account.webId, clientId: account.clientId, clientSecret: account.clientSecret,
      tokenEndpoint: new URL('.oidc/token', account.issuer).href,
      publicBaseUrl: account.issuer,
    });
    const gatewayInput = { webId: account.webId, deployment: 'local', auth } as const;
    const newRepository = () => new PodConnectedCredentialRepository({
      podAccess, podBaseUrlResolver: async () => podUrl, providerIds: ['openai'],
    });
    const readGatewayCredentials = () => newRepository().listCredentials(gatewayInput);
    const readGatewayModels = async () => new Map((await readGatewayCredentials()).map(
      credential => [credential.credentialIri, credential.models],
    ));
    const router = new ModelRouter({
      registry: createDefaultProviderRegistry(),
      affinityStore: new InMemorySessionAffinityStore({ secret: randomUUID() }),
      credentials: readGatewayCredentials,
    });

    await store.saveModelSelection!('openai', [{ id: 'beta' }]);
    expect(await readGatewayModels()).toEqual(new Map([[first, ['beta']], [second, ['beta']]]));
    await Promise.all([
      store.saveModelSelection!('openai', [{ id: 'alpha', resourceId: 'openai.ttl#alpha' }], ids[0]),
      store.saveModelSelection!('openai', [{ id: 'beta', resourceId: 'openai.ttl#beta' }], second),
    ]);
    expect(await readDesktopProvider()).toMatchObject({
      selectedModelConnectionIds: expect.arrayContaining(ids),
      selectedModels: expect.arrayContaining([
        expect.objectContaining({ id: 'alpha', credentialId: ids[0] }),
        expect.objectContaining({ id: 'beta', credentialId: ids[1] }),
      ]),
    });
    expect(await read()).toEqual(new Map([[first, [alpha]], [second, [beta]]]));
    expect(await readGatewayModels()).toEqual(new Map([[first, ['alpha']], [second, ['beta']]]));
    expect((await router.listVisibleModels(gatewayInput)).map(model => model.id).sort()).toEqual(['alpha', 'beta']);
    await expect(router.route({ ...gatewayInput, model: 'alpha' }))
      .resolves.toMatchObject({ credential: { credentialIri: first } });
    await expect(router.route({ ...gatewayInput, model: 'beta', explicitCredentialId: ids[0] }))
      .rejects.toMatchObject({ code: 'credential_unavailable' });
    await store.upsertDiscoveredModels!('openai', ids[0], [{ id: 'alpha' }, { id: 'new-alpha' }]);
    expect(await readGatewayModels()).toEqual(new Map([[first, ['alpha']], [second, ['beta']]]));

    const blockedWrite: typeof fetch = async (url, init) => init?.method === 'PUT'
      ? new Response(null, { status: 503 })
      : session!.fetch(url, init);
    await expect(write(first, [], blockedWrite)).rejects.toThrow('model_selection_persist_failed:503');
    expect(await read()).toEqual(new Map([[first, [alpha]], [second, [beta]]]));

    let conditionalWrites = 0;
    const losePrecondition: typeof fetch = async (url, init) => {
      if (init?.method === 'PUT' && ++conditionalWrites === 1) {
        expect(new Headers(init.headers).has('if-match')).toBe(true);
        return new Response(null, { status: 412 });
      }
      return session!.fetch(url, init);
    };
    await newStore(losePrecondition).saveModelSelection!('openai', [], ids[0]);
    expect(conditionalWrites).toBe(2);
    expect(await readDesktopProvider()).toMatchObject({
      selectedModelConnectionIds: expect.arrayContaining(ids),
      selectedModels: [expect.objectContaining({ id: 'beta', credentialId: ids[1] })],
    });
    expect(await read()).toEqual(new Map([[first, []], [second, [beta]]]));
    expect(await readGatewayModels()).toEqual(new Map([[first, []], [second, ['beta']]]));
    expect((await router.listVisibleModels(gatewayInput)).map(model => model.id)).toEqual(['beta']);
    await expect(router.route({ ...gatewayInput, model: 'beta' }))
      .resolves.toMatchObject({ credential: { credentialIri: second } });

    const hostBinding = { webId: account.webId, podUrl, hostId: 'fixture-mini', connectionId: 'fixture-host-connection' };
    const hostRef = executionHostModelSelectionRef(hostBinding);
    const otherHostRef = executionHostModelSelectionRef({ ...hostBinding, hostId: 'fixture-other-host' });
    const readHostModels = async (connectionRef: string) => (await newRepository().listSelectedOfferingModels({
      ...gatewayInput, provider: 'openai', offeringId: 'api-platform', connectionRef,
    })).map(model => model.id);
    const hosted = {
      id: hostBinding.connectionId, provider: 'openai', offeringId: 'api-platform', modelSelectionRef: hostRef,
    };
    await store.saveModelSelection!('openai', [{ id: 'alpha' }], hosted.id, hosted);
    expect(await readHostModels(hostRef)).toEqual(['alpha']);
    expect(await readHostModels(otherHostRef)).toEqual(['beta']);
    const desktopHosted = async () => ((await newStore().listProviders([hosted])) as AiProviderSummary[])
      .find(provider => provider.id === 'openai')!;
    expect((await desktopHosted()).selectedModels).toContainEqual(expect.objectContaining({
      id: 'alpha', credentialId: hosted.id,
    }));
    expect((await readDesktopProvider())?.selectedModels.some(model => model.credentialId === hosted.id)).toBe(false);
    await store.saveModelSelection!('openai', [], hosted.id, hosted);
    const clearedHost = await desktopHosted();
    expect(clearedHost.selectedModelConnectionIds).toContain(hosted.id);
    expect(clearedHost.selectedModels.some(model => model.credentialId === hosted.id)).toBe(false);
    expect(await readHostModels(hostRef)).toEqual([]);
    expect(await readGatewayModels()).toEqual(new Map([[first, []], [second, ['beta']]]));
  }, 60_000);

  runtimeTest('reads a UI-written API credential through the Gateway repository', async () => {
    runtimeRoot = path.resolve(
      '.test-data',
      'local-qlever-credential-repository',
      randomUUID(),
    );
    stack = new XpodTestStack();
    await stack.start('local', {
      authMode: 'acp',
      open: false,
      transport: 'port',
      runtimeRoot,
      logLevel: 'error',
      env: {
        XPOD_QLEVER_LOCAL_RUNTIME_COMMAND: runtimeCommand!,
      },
    });
    const account = await setupAccount(stack.baseUrl.replace(/\/$/u, ''), 'qlever-credential');
    expect(account).not.toBeNull();
    session = await loginWithClientCredentials(account!);
    let credentialPatchBody = '';
    const authenticatedFetch: typeof fetch = async (input, init) => {
      const request = new Request(input, init);
      if (
        request.method === 'PATCH'
        && new URL(request.url).pathname.endsWith('/settings/credentials.ttl')
      ) {
        credentialPatchBody = await request.clone().text();
      }
      return session!.fetch(input, init);
    };
    const authSession: SolidAuthSession = {
      info: session.info,
      fetch: authenticatedFetch,
    };
    const database = drizzle(authSession, {
      podUrl: account!.podUrl,
      schema: {
        aiModel: aiModelResource,
        aiProvider: aiProviderResource,
        credential: credentialResource,
      },
      autoConnect: false,
      resourcePreparation: 'off',
    }) as unknown as SolidDatabase;
    const store = createXpodAiConnectionsPodStore({
      database,
      authenticatedFetch,
      webId: account!.webId,
      podUrl: account!.podUrl,
    });
    if (!store.createApiKeyCredential) throw new Error('UI store is missing API key credential creation');
    const created = await store.createApiKeyCredential('deepseek', {
      offeringId: 'api-platform',
      apiKey: 'qlever-credential-smoke-key',
      label: 'QLever credential smoke',
    });
    if (!created || typeof created !== 'object' || !('id' in created) || typeof created.id !== 'string') {
      throw new Error('UI credential creation did not return a resource id');
    }
    expect(credentialPatchBody).toContain('\\"algorithm\\"');
    const rawCredentialResponse = await authenticatedFetch(
      new URL('settings/credentials.ttl', account!.podUrl),
      { headers: { accept: 'text/turtle' } },
    );
    expect(rawCredentialResponse.ok).toBe(true);
    const rawCredentialDocument = await rawCredentialResponse.text();
    expect(rawCredentialDocument).toContain('PLAINTEXT');
    expect(rawCredentialDocument).toContain('base64');
    expect(await store.readCredentialSecret?.('deepseek', created.id)).toMatchObject({
      apiKey: 'qlever-credential-smoke-key',
    });
    const directRows = await database
      .select()
      .from(credentialResource)
      .execute() as Array<Record<string, unknown>>;
    expect(directRows).toHaveLength(1);
    expect(directRows[0]).toMatchObject({
      id: created.id,
      service: 'ai',
      status: 'active',
    });
    expect(directRows[0]?.createdAt).toBeInstanceOf(Date);
    expect(typeof directRows[0]?.encryptedSecret).toBe('string');
    expect(() => JSON.parse(directRows[0]?.encryptedSecret as string)).not.toThrow();

    const gatewayCredential = alias(credentialResource, 'gatewayCredential');
    gatewayCredential.setSparqlEndpoint(`${account!.podUrl.replace(/\/$/u, '')}/settings/-/sparql`);
    const gatewayDatabase = drizzle(authSession, {
      podUrl: account!.podUrl,
      schema: { credential: gatewayCredential },
      autoConnect: false,
      resourcePreparation: 'off',
    }) as unknown as SolidDatabase;
    const gatewayRows = await gatewayDatabase
      .select()
      .from(gatewayCredential)
      .where(eq(gatewayCredential.service, 'ai'))
      .execute() as Array<Record<string, unknown>>;
    expect(gatewayRows).toHaveLength(1);
    expect(gatewayRows[0]).toMatchObject({
      id: created.id,
      provider: directRows[0]?.provider,
      service: 'ai',
      status: 'active',
      encryptedSecret: directRows[0]?.encryptedSecret,
    });

    // The Gateway reaches the Pod through its standard interface, authenticated with the owner's
    // own interface key: the credential rides with the request, as it does for an API-key caller.
    // The key exchange and every Pod request below are real.
    const { podAccess, auth: callerAuth } = await createInterfaceKeyPodAccess({
      webId: account!.webId,
      clientId: account!.clientId,
      clientSecret: account!.clientSecret,
      tokenEndpoint: new URL('.oidc/token', account!.issuer).toString(),
      publicBaseUrl: account!.issuer,
    });
    const repository = new PodConnectedCredentialRepository({
      podAccess,
      podBaseUrlResolver: async () => account!.podUrl,
      providerIds: ['deepseek'],
    });
    const credentials = await repository.listCredentials({
      webId: account!.webId,
      deployment: 'local',
      auth: callerAuth,
    });

    expect(credentials).toHaveLength(1);
    expect(credentials[0]).toMatchObject({
      id: created.id,
      provider: 'deepseek',
      authMode: 'apiKey',
      enabled: true,
      accountLabel: 'QLever credential smoke',
    });
    expect(credentials[0]?.encryptedSecret).toMatchObject({
      algorithm: 'PLAINTEXT',
      webId: account!.webId,
    });
    // Credentials are keyed per caller: a request that brings none gets no fetch, because the
    // API keeps no interface key of its own to fall back on.
    await expect(podAccess.getPodFetch(account!.webId)).resolves.toBeUndefined();
    await expect(podAccess.getPodFetch('https://id.example/other/profile/card#me'))
      .resolves.toBeUndefined();

    // Version 0.2.53 wrote this exact resource without dcterms:created. Remove
    // only that additive field to lock compatibility with existing user Pods.
    const legacyResponse = await authenticatedFetch(
      new URL('settings/credentials.ttl', account!.podUrl),
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/sparql-update' },
        body: `DELETE WHERE { <${credentialResource.buildIri(account!.podUrl, { id: created.id })}> <http://purl.org/dc/terms/created> ?created . }`,
      },
    );
    expect(legacyResponse.ok).toBe(true);
    const legacyDocumentResponse = await authenticatedFetch(new URL('settings/credentials.ttl', account!.podUrl), {
      headers: { accept: 'text/turtle' },
    });
    expect(legacyDocumentResponse.ok).toBe(true);
    const legacyQuads = new Parser().parse(await legacyDocumentResponse.text());
    expect(legacyQuads.filter((quad) => quad.predicate.value === 'http://purl.org/dc/terms/created')).toHaveLength(0);
    const legacyRows = await database.select().from(credentialResource).execute() as Array<Record<string, unknown>>;
    expect(legacyRows).toHaveLength(1);
    expect(legacyRows[0]?.createdAt == null).toBe(true);
    expect(legacyRows[0]).toMatchObject({ id: created.id, service: 'ai', status: 'active' });
    const legacyCredentials = await repository.listCredentials({
      webId: account!.webId,
      deployment: 'local',
      auth: callerAuth,
    });
    expect(legacyCredentials).toHaveLength(1);
    expect(legacyCredentials[0]).toMatchObject({ id: created.id, provider: 'deepseek', enabled: true });
    expect(legacyCredentials[0]?.encryptedSecret).toEqual(credentials[0]?.encryptedSecret);
    expect(await store.readCredentialSecret?.('deepseek', created.id)).toMatchObject({ apiKey: 'qlever-credential-smoke-key' });

    const peer = await store.createApiKeyCredential('deepseek', {
      offeringId: 'api-platform',
      apiKey: 'qlever-peer-fixture-key',
      label: 'Sibling connection',
    });
    if (!peer || typeof peer !== 'object' || !('id' in peer) || typeof peer.id !== 'string') {
      throw new Error('UI store did not return the sibling credential resource id');
    }
    await store.saveDiscoveredModels!('deepseek', created.id, [
      { id: 'shared-fixture', displayName: 'Shared fixture', modelType: 'chat', capabilities: ['vision'] },
      { id: 'sibling-fixture', modelType: 'chat' },
    ]);
    await store.saveModelSelection!('deepseek', [{ id: 'sibling-fixture' }]);
    await store.upsertDiscoveredModels!('deepseek', peer.id, [
      { id: 'shared-fixture', displayName: 'Scoped observation', modelType: 'embedding' },
      { id: 'new-fixture', modelType: 'chat' },
    ]);
    const reloadedCatalog = await store.listModels!();
    expect(reloadedCatalog).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: 'shared-fixture', displayName: 'Shared fixture', modelType: 'chat', availability: 'available',
        capabilities: expect.arrayContaining(['vision']),
      }),
      expect.objectContaining({ id: 'sibling-fixture', availability: 'available' }),
      expect.objectContaining({ id: 'new-fixture', modelType: 'chat', availability: 'available' }),
    ]));
    const modelDocument = await authenticatedFetch(new URL('settings/providers/deepseek.ttl', account!.podUrl), {
      headers: { accept: 'text/turtle' },
    });
    expect(modelDocument.ok).toBe(true);
    const quads = new Parser().parse(await modelDocument.text());
    const modelLinks = quads.filter((quad) => quad.predicate.value === aiProviderResource.columns.hasModel.options.predicate);
    expect(modelLinks.map((quad) => [quad.object.termType, quad.object.value])).toEqual([[
      'NamedNode', aiModelResource.buildIri(account!.podUrl, { id: 'deepseek.ttl#sibling-fixture' }),
    ]]);
    const credentialId = created.id;
    const writes: Array<{ etag: string | null; status?: number }> = [];
    let release!: () => void;
    const barrier = new Promise<void>(resolve => { release = resolve; });
    const timer = setTimeout(release, 5_000);
    const concurrentRepository = () => new PodConnectedCredentialRepository({
      podBaseUrlResolver: async () => account!.podUrl,
      podAccess: {
        async getPodFetch(owner, context) {
          const trustedFetch = await podAccess.getPodFetch(owner, context);
          if (!trustedFetch) return undefined;
          return async (input, init) => {
            if (init?.method !== 'PUT' || !String(input).endsWith('/settings/credentials.ttl')) {
              return trustedFetch(input, init);
            }
            const write: typeof writes[number] = { etag: new Headers(init.headers).get('if-match') };
            writes.push(write);
            if (writes.length === 2) release();
            await barrier;
            const response = await trustedFetch(input, init);
            write.status = response.status;
            return response;
          };
        },
      },
    });
    const selector = { webId: account!.webId, deployment: 'local' as const, provider: 'deepseek', credentialId, auth: callerAuth };
    const expectedVersion = legacyCredentials[0]?.version;
    expect(expectedVersion).toBeTypeOf('number');
    try {
      const updates = await Promise.all([ 'Concurrent A', 'Concurrent B' ].map(accountLabel => (
        concurrentRepository().updateCredential({ ...selector, expectedVersion, patch: { accountLabel } })
      )));
      expect(updates.filter(Boolean)).toHaveLength(1);
      expect(writes).toHaveLength(2);
      expect(writes[0].etag).toMatch(/^".+"$/u);
      expect(writes[1].etag).toBe(writes[0].etag);
      expect(writes.filter(write => write.status === 412)).toHaveLength(1);
      const winner = updates.find(Boolean);
      const current = await repository.getCredentialById(selector);
      expect(current).toMatchObject({ accountLabel: winner?.accountLabel, version: expectedVersion! + 1 });
      const after = await repository.listCredentials({ ...selector });
      expect(after).toHaveLength(2);
      expect(after.find(row => row.accountLabel === 'Sibling connection')).toBeDefined();
      const rows = await database.select().from(credentialResource).execute();
      expect(rows.find(row => row.id === credentialId)?.createdAt == null).toBe(true);
      const reconnected = await repository.upsertConnectedCredential({
        ...current!, expectedVersion: current!.version, accountLabel: 'Reconnected fixture',
      }, { auth: callerAuth });
      expect(reconnected.version).toBe(current!.version! + 1);
      expect(await repository.rewrapCredential({
        ...selector, expectedVersion: reconnected.version, encryptedSecret: reconnected.encryptedSecret,
      })).toBe(true);
      expect(await repository.revokeCredential({ ...selector, expectedVersion: reconnected.version! + 1 }))
        .toMatchObject({ status: 'revoked', version: reconnected.version! + 2 });
      const connections = await repository.listProviderCredentials(selector);
      const sibling = connections.find(row => row.accountLabel === 'Sibling connection');
      expect(sibling?.status).toBe('active');

      const oauthSelector = { ...selector, credentialId: sibling!.id };
      const oauth = await repository.updateCredential({
        ...oauthSelector, expectedVersion: sibling!.version, patch: { authMode: 'deviceCodeOAuth' },
      });
      expect(oauth?.version).toBe(sibling!.version! + 1);
      const target = {
        webId: oauthSelector.webId, deployment: oauthSelector.deployment, provider: oauthSelector.provider,
        credentialId: oauthSelector.credentialId, credentialIri: oauth!.credentialIri,
        expectedVersion: oauth!.version!, tokenFingerprint: 'f'.repeat(64),
        expectedCiphertext: oauth!.encryptedSecret.ciphertext,
      };
      const claimInFreshProcess = async (claimId: string): Promise<boolean> => {
        const child = spawn('bun', [path.resolve('tests/helpers/claimOAuthRefreshInProcess.ts')], {
          stdio: ['pipe', 'pipe', 'ignore'],
        });
        let output = '';
        child.stdout.setEncoding('utf8').on('data', data => { output += data; });
        // Fixture-only interface credentials travel directly to the child.
        child.stdin.end(JSON.stringify({
          credentials: {
            webId: account!.webId, clientId: account!.clientId, clientSecret: account!.clientSecret,
            tokenEndpoint: new URL('.oidc/token', account!.issuer).href, publicBaseUrl: account!.issuer,
          },
          podUrl: account!.podUrl,
          target: { ...target, claimId },
        }));
        const stop = setTimeout(() => child.kill('SIGKILL'), 12_000);
        try {
          const [exitCode] = await once(child, 'close');
          expect(exitCode).toBe(0);
          expect(output).toMatch(/^fixture-refresh-claim=(won|denied)$/mu);
          return output.includes('fixture-refresh-claim=won');
        } finally {
          clearTimeout(stop);
        }
      };
      const candidates = [randomUUID(), randomUUID()];
      const grants = await Promise.all(candidates.map(claimInFreshProcess));
      expect(grants.filter(Boolean)).toHaveLength(1);
      const claimId = candidates[grants.indexOf(true)];
      await repository.recordSuccess({
        ...oauthSelector, credentialIri: target.credentialIri,
        expectedVersion: target.expectedVersion, auth: callerAuth,
      });
      expect(await claimInFreshProcess(randomUUID())).toBe(false);
      expect((await repository.getCredentialById(oauthSelector))?.metadata).not.toHaveProperty('xpodOAuthRefreshClaim');
      const rotatedSecret = {
        ...oauth!.encryptedSecret,
        ciphertext: Buffer.from('fixture-rotated-token-payload').toString('base64'),
      };
      expect(rotatedSecret.ciphertext).not.toBe(target.expectedCiphertext);
      const settle = {
        ...oauthSelector, expectedVersion: target.expectedVersion,
        patch: { accountLabel: 'Refreshed fixture', encryptedSecret: rotatedSecret },
      };
      expect(await repository.updateCredential({ ...settle, refreshClaimId: randomUUID() })).toBeUndefined();
      const settled = await repository.updateCredential({ ...settle, refreshClaimId: claimId });
      expect(settled?.version).toBe(target.expectedVersion + 1);

      const reopened = new PodConnectedCredentialRepository({
        podBaseUrlResolver: async () => account!.podUrl,
        podAccess,
      });
      await expect(reopened.updateCredential({
        ...oauthSelector, expectedVersion: target.expectedVersion,
        patch: { encryptedSecret: oauth!.encryptedSecret, accountLabel: 'Old application payload' },
      })).rejects.toThrow('credential_version_conflict');
      await expect(reopened.upsertConnectedCredential({
        ...oauth!, expectedVersion: target.expectedVersion,
      }, { auth: callerAuth })).rejects.toThrow('credential_version_conflict');
      const retained = await reopened.getCredentialById(oauthSelector);
      expect(retained).toMatchObject({
        id: oauth!.id, credentialIri: oauth!.credentialIri,
        version: target.expectedVersion + 1,
        encryptedSecret: rotatedSecret,
      });

      const noOp = {
        ...target, expectedVersion: settled!.version!, claimId: randomUUID(), auth: callerAuth,
        expectedCiphertext: rotatedSecret.ciphertext,
      };
      expect(await repository.claimOAuthRefresh!(noOp)).toBe(true);
      expect(await repository.releaseOAuthRefresh!({ ...noOp, claimId: randomUUID() })).toBe(false);
      expect(await repository.releaseOAuthRefresh!(noOp)).toBe(true);
      expect((await repository.getCredentialById(oauthSelector))?.version).toBe(noOp.expectedVersion);
      const next = { ...noOp, claimId: randomUUID() };
      expect(await repository.claimOAuthRefresh!(next)).toBe(true);
      expect(await repository.releaseOAuthRefresh!(next)).toBe(true);
    } finally {
      clearTimeout(timer);
      release();
    }

    // A runtime invocation token is not a Pod principal: the API keeps no owner key of its own to
    // fall back on, so the request has to present a Pod credential and the task layer restores its
    // own authorization through a task binding (`docs/pod-interface-key.md`, decisions 4 and 5).
    await expect(repository.listCredentials({
      webId: account!.webId,
      deployment: 'local',
      auth: { type: 'solid', webId: account!.webId, internalInvocation: true, tokenType: 'Bearer' },
    })).rejects.toThrow('pod_interface_key_missing');

    const memberIds: string[] = [];
    for (const label of ['A', 'B']) {
      const record = await store.createApiKeyCredential!('custom', {
        offeringId: 'openai-compatible', apiKey: 'fixture-custom-' + label,
        label, baseUrl: 'https://fixture-provider.example/v1',
      });
      if (!record || typeof record !== 'object' || !('id' in record) || typeof record.id !== 'string') {
        throw new Error('Fixture custom connection has no resource id');
      }
      memberIds.push(record.id);
    }
    const [a, b] = memberIds;
    await store.saveDiscoveredModels!('custom', a, [{ id: 'older-a' }, { id: 'new-a' }]);
    await store.saveDiscoveredModels!('custom', b, [{ id: 'older-b' }]);
    const catalog = await store.listModels!() as AiGatewayModel[];
    const ref = (id: string, owner: string) => {
      const model = catalog.find((candidate) => candidate.id === id && candidate.credentialId === owner);
      if (!model?.resourceId) throw new Error('Fixture model has no scoped RDF reference');
      return { id, resourceId: model.resourceId };
    };
    const olderA = ref('older-a', a);
    const olderB = ref('older-b', b);
    const newA = ref('new-a', a);
    await store.saveModelSelection!('custom', [olderA], a);
    await store.saveModelSelection!('custom', [olderB], b);
    await store.saveDiscoveredModels!('custom', b, []);
    await store.saveModelSelection!('custom', [olderA, newA], a);

    const reloadedStore = createXpodAiConnectionsPodStore({
      database, authenticatedFetch, webId: account!.webId, podUrl: account!.podUrl,
    });
    const readSelections = async () =>
      (await reloadedStore.listProviders() as AiProviderSummary[]).find(({ id }) => id === 'custom')!.selectedModels;
    const selected = await readSelections();
    expect(selected).toHaveLength(3);
    expect(selected).toEqual(expect.arrayContaining([
      expect.objectContaining({ ...olderA, credentialId: a }),
      expect.objectContaining({ ...newA, credentialId: a }),
      expect.objectContaining({ ...olderB, credentialId: b, availability: 'unavailable' }),
    ]));
    await store.saveModelSelection!('custom', [], b);
    expect((await readSelections()).map(({ credentialId }) => credentialId)).toEqual([a, a]);
  }, 60_000);
});
