import { describe, expect, it, vi } from 'vitest';
import { drizzle, type AnyPodTable, type PodColumn } from '@undefineds.co/drizzle-solid';
import { TripleBuilderImpl, handlerRegistry, type Triple } from '../../../node_modules/@undefineds.co/drizzle-solid/dist/core/triple/index.js';
import { AI_MODEL_CAPABILITY, AI_MODEL_CLASS, UDFS, aiModelResource, aiProviderResource, credentialResource } from '@undefineds.co/models';
import { customCredentialProviderRelation, type AiGatewayModel } from '@undefineds.co/ai-connections/client';
import { Parser as SparqlParser } from 'sparqljs';
import { modelCatalogId } from '../../../packages/ai-connections/src/AiModelCatalog';
import { groupCustomConnections } from '../../../packages/ai-connections/src/custom-provider-groups';
import { canChangeCredentialOffering } from '@undefineds.co/ai-connections/provider-catalog';
import { createXpodAiConnectionsPodStore, podModelReference } from './XpodAiConnectionsPodStore';

const WEB_ID = 'https://pod.example/alice/profile/card#me';
const POD_URL = 'https://pod.example/alice/';

/**
 * The SPARQL a credential row turns into.
 *
 * `drizzle-solid` drops values whose key is not a declared column, so asserting
 * on the row object alone cannot tell a persisted attribute from a silently
 * ignored one. This renders the real INSERT the Pod receives.
 */
function renderCredentialInsert(row: Record<string, unknown>): string {
  const database = drizzle(
    {
      info: { isLoggedIn: true, webId: WEB_ID },
      fetch: (async () => new Response('', { status: 200 })) as unknown as typeof fetch,
    } as never,
    {
      schema: { credential: credentialResource, aiProvider: aiProviderResource, aiModel: aiModelResource },
      podUrl: POD_URL,
      autoConnect: false,
      resourcePreparation: 'off',
    },
  ) as unknown as {
    insert(resource: unknown): { values(value: unknown): { toSPARQL(): { query: string } } };
  };
  return database.insert(credentialResource).values(row).toSPARQL().query;
}

/** Fake HTTP/storage, genuine installed ORM INSERT/UPDATE compiler and RDF term parsing. */
function createModelRdfDatabase(initialRows?: Map<unknown, Map<string, Record<string, unknown>>>) {
  const orm = drizzle({ info: { isLoggedIn: true, webId: WEB_ID }, fetch: async () => { throw new Error('no network in RDF resource regression'); } }, {
    schema: { aiModel: aiModelResource, aiProvider: aiProviderResource, credential: credentialResource }, podUrl: POD_URL, autoConnect: false, resourcePreparation: 'off',
  });
  const builder = new TripleBuilderImpl(orm.getDialect().getUriResolver());
  builder.setBaseUri(POD_URL);
  builder.setTableRegistry(new Map([[aiProviderResource.getType(), [aiProviderResource]]]), new Map([['aiProvider', aiProviderResource]]));
  const rows = initialRows ?? new Map<unknown, Map<string, Record<string, unknown>>>([[aiModelResource, new Map()], [aiProviderResource, new Map()], [credentialResource, new Map()]]);
  const targets = new Map<string, { resource: AnyPodTable; id: string }>();
  const graph = new Map<string, Triple[]>();
  const queries: string[] = [];
  const register = (resource: AnyPodTable, id: string) => {
    const subject = resource.buildIri(POD_URL, { id });
    targets.set(subject, { resource, id });
    return subject;
  };
  const materialize = (subject: string) => {
    const target = targets.get(subject)!;
    const terms = graph.get(subject) ?? [];
    const row: Record<string, unknown> = { id: target.id, '@id': subject };
    for (const [name, column] of Object.entries(target.resource.columns as Record<string, PodColumn>)) {
      if (name === 'id') continue;
      const matches = terms.filter(term => term.predicate.value === builder.getPredicateUri(column, target.resource));
      if (matches.length === 0) continue;
      const parsed = matches.map(term => handlerRegistry.getHandler(column).parseValue(term.object, column));
      row[name] = column.options?.isArray ? parsed : parsed[0];
    }
    rows.get(target.resource)!.set(target.id, row);
    return row;
  };
  const apply = (query: string) => {
    if (refusedDocument && query.includes(refusedDocument)) {
      throw new Error('fixture_write_refused:503');
    }
    queries.push(query);
    const parsed = new SparqlParser().parse(query);
    if (parsed.type !== 'update') throw new Error('fixture expected SPARQL update');
    const touched = new Set<string>();
    for (const operation of parsed.updates) {
      if ('delete' in operation) for (const pattern of operation.delete) for (const term of pattern.triples) {
        if (!('termType' in term.predicate)) throw new Error('fixture expected RDF predicate term');
        const predicate = term.predicate.value;
        const subject = term.subject.value;
        const current = graph.get(subject) ?? [];
        graph.set(subject, current.filter(existing => !(existing.predicate.value === predicate
          && (term.object.termType === 'Variable' || (existing.object.termType === term.object.termType && existing.object.value === term.object.value)))));
        touched.add(subject);
      }
      if ('insert' in operation) for (const pattern of operation.insert) for (const term of pattern.triples) {
        if (!('termType' in term.predicate)) throw new Error('fixture expected RDF predicate term');
        const predicate = term.predicate.value;
        const subject = term.subject.value;
        const current = graph.get(subject) ?? [];
        if (!current.some(existing => existing.predicate.value === predicate && existing.object.termType === term.object.termType && existing.object.value === term.object.value)) current.push(term as Triple);
        graph.set(subject, current);
        touched.add(subject);
      }
    }
    for (const subject of touched) if (targets.has(subject)) materialize(subject);
  };
  const persist = (resource: AnyPodTable, row: Record<string, unknown>) => {
    const values = orm.insert(resource).values(row).toIR().rows[0]!;
    const subject = register(resource, String(values.id));
    const triples = [builder.buildTypeTriple(subject, resource.getType())];
    for (const [name, column] of Object.entries(resource.columns as Record<string, PodColumn>)) {
      if (name !== 'id' && values[name] !== undefined && values[name] !== null) triples.push(...builder.buildInsert(subject, column, values[name], resource).triples);
    }
    graph.set(subject, triples);
    return materialize(subject);
  };
  for (const resource of [aiModelResource, aiProviderResource]) for (const row of rows.get(resource)?.values() ?? []) persist(resource, row);
  /** One document whose writes the Pod refuses, as a member write failure does. */
  let refusedDocument: string | undefined;
  const refuseWritesTo = (document: string | undefined) => { refusedDocument = document; };
  const isRefused = (iri: string) => refusedDocument !== undefined
    && String(iri).split('#', 1)[0] === refusedDocument;
  const authenticatedFetch = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
    if (isRefused(String(_url))) {
      return new Response('fixture write refused', { status: 503 });
    }
    if (init?.method === 'PATCH') apply(String(init.body));
    return new Response(null, { status: 204 });
  });
  /**
   * Reproduce the ORM's lossy read projection.
   *
   * A custom provider document encodes the credential key into its file name
   * (`custom-instance-credentials.ttl%23<credential>.ttl`). The generic id
   * template parser decodes that `%23`, so a SELECT reports an `id` whose
   * document is truncated at the first fragment separator. The physical
   * subject (`@id`) is untouched: the Pod still stores the encoded document.
   */
  const decodeProjectedId = (resource: AnyPodTable, row: Record<string, unknown>) => {
    const subject = String(row['@id'] ?? '');
    if (!subject.startsWith(POD_URL)) return row;
    const tableBase = String((resource as { getResourcePath?: () => string }).getResourcePath?.() ?? '')
      .replace(/^\/+/u, '');
    const relative = subject.slice(POD_URL.length);
    const withoutBase = tableBase && relative.startsWith(tableBase) ? relative.slice(tableBase.length) : relative;
    const hash = withoutBase.lastIndexOf('#');
    const document = hash < 0 ? withoutBase : withoutBase.slice(0, hash);
    if (!document.includes('%23')) return row;
    const fragment = hash < 0 ? '' : withoutBase.slice(hash);
    return { ...row, id: `${decodeURIComponent(document)}${fragment}` };
  };
  let projectingIds = false;
  /** Make subsequent reads report the same decoded `id` the real Pod SELECT does. */
  const projectIds = (enabled = true) => { projectingIds = enabled; };
  /** Exact-subject update, the public ORM entry point a fresh read must use. */
  const updateByIri = vi.fn(async (resource: AnyPodTable, iri: string, patch: Record<string, unknown>) => {
    const target = targets.get(iri);
    if (!target) return null;
    apply(orm.session.update(resource).set(patch).whereByIri(iri).toSPARQL().query);
    return rows.get(resource)?.get(target.id) ?? null;
  });
  // Only transport/storage is substituted. Public session.execute itself still
  // owns initialization, conversion dispatch and subject-index registration.
  vi.spyOn(orm.getDialect(), 'query').mockImplementation(async operation => {
    if (operation.type !== 'insert' || !operation.plan || !('rows' in operation.plan)) throw new Error('fixture expected public insert plan');
    const converter = orm.getDialect().getSPARQLConverter()!;
    for (const row of operation.plan.rows) register(operation.table, String(row.id));
    apply(converter.convertInsert(operation.plan).query);
    return operation.plan.rows.map(row => rows.get(operation.table)!.get(String(row.id))!);
  });
  return { rows, graph, queries, persist, projectIds, refuseWritesTo, authenticatedFetch, database: {
    init: vi.fn(),
    session: orm.session,
    select: () => ({ from: (resource: unknown) => ({ execute: async () => [...(rows.get(resource)?.values() ?? [])]
      .map(row => projectingIds ? decodeProjectedId(resource as AnyPodTable, row) : row) }) }),
    findById: vi.fn(async (resource: unknown, id: string) => rows.get(resource)?.get(id) ?? null),
    insert: (resource: AnyPodTable) => ({ values: (value: Record<string, unknown>) => {
      const insert = orm.insert(resource).values(value);
      return { toIR: insert.toIR, execute: async () => {
        const plan = insert.toIR();
        for (const row of plan.rows) register(resource, String(row.id));
        apply(insert.toSPARQL().query);
        return plan.rows.map(row => rows.get(resource)!.get(String(row.id))!);
      } };
    } }),
    updateByIri,
    updateById: vi.fn(async (resource: AnyPodTable, id: string, patch: Record<string, unknown>) => {
      if (!rows.get(resource)?.has(id)) return null;
      const subject = register(resource, id);
      apply(orm.session.update(resource).set(patch).whereByIri(subject).toSPARQL().query);
      return rows.get(resource)?.get(id);
    }),
  } };
}

describe('XpodAiConnectionsPodStore', () => {
  async function replacementFixture() {
    const fixture = createModelRdfDatabase();
    const store = createXpodAiConnectionsPodStore({ database: fixture.database as never, podUrl: POD_URL, webId: WEB_ID });
    const created = await store.createApiKeyCredential!('openai', {
      id: 'credentials.ttl#replacement', apiKey: 'old-owned-fixture-key', offeringId: 'api-platform',
      label: 'Keep label', baseUrl: 'https://fixture.example/v1', proxyUrl: 'https://proxy.example/', priority: 9,
    });
    const row = fixture.rows.get(credentialResource)!.get(created.id)!;
    fixture.persist(credentialResource, { ...row, keyVersion: '7', status: 'disabled', reauthRequired: true,
      failCount: 4, lastFailureCode: 'HTTP_401', lastFailureAt: new Date('2026-10-04T00:00:00Z'),
      rateLimitResetAt: new Date('2026-10-06T00:00:00Z'),
      metadata: { ...(row.metadata as object), enabled: false, health: 'expired', compatibility: 'openai' },
    });
    return { fixture, store, id: created.id };
  }

  it('replaces one API key envelope and clears only failure state while preserving its user configuration', async () => {
    const { fixture, store, id } = await replacementFixture();
    const before = { ...fixture.rows.get(credentialResource)!.get(id)! };
    const values = { expectedVersion: 7, apiKey: 'new-owned-fixture-key' };
    const updated = await store.updateProviderCredential!('openai', id, values);
    const after = fixture.rows.get(credentialResource)!.get(id)!;
    expect(after.encryptedSecret).not.toBe(before.encryptedSecret);
    await expect(store.readCredentialSecret!('openai', id)).resolves.toEqual({ type: 'apiKey', apiKey: values.apiKey });
    for (const field of ['id', 'provider', 'offeringId', 'accountLabel', 'label', 'baseUrl', 'proxyUrl', 'status']) {
      expect(after[field]).toEqual(before[field]);
    }
    expect(after).toMatchObject({ keyVersion: '8', reauthRequired: false, failCount: 0 });
    for (const field of ['lastFailureCode', 'lastFailureAt', 'rateLimitResetAt']) expect(after[field] == null).toBe(true);
    expect(after.metadata).toMatchObject({ enabled: false, priority: 9, compatibility: 'openai', health: 'unknown' });
    expect(updated).toMatchObject({ id, version: 8, enabled: false, health: 'unknown' });
    expect(JSON.stringify(updated)).not.toContain(values.apiKey);
    expect(JSON.stringify(updated)).not.toContain('old-owned-fixture-key');
  });

  it('does not rotate the secret or clear failures on a metadata-only credential edit', async () => {
    const { fixture, store, id } = await replacementFixture();
    const before = { ...fixture.rows.get(credentialResource)!.get(id)! };
    await store.updateProviderCredential!('openai', id, { expectedVersion: 7, label: 'Rename only' });
    const after = fixture.rows.get(credentialResource)!.get(id)!;
    for (const field of ['encryptedSecret', 'reauthRequired', 'failCount', 'lastFailureCode', 'lastFailureAt', 'rateLimitResetAt']) {
      expect(after[field]).toEqual(before[field]);
    }
    expect(after.metadata).toMatchObject({ health: 'expired' });
  });

  it('does not clear an old failure when the same API key is submitted again', async () => {
    const { fixture, store, id } = await replacementFixture();
    const before = { ...fixture.rows.get(credentialResource)!.get(id)! };
    const values = { expectedVersion: 7, apiKey: 'old-owned-fixture-key' };
    await store.updateProviderCredential!('openai', id, values);
    const after = fixture.rows.get(credentialResource)!.get(id)!;
    expect(after.encryptedSecret).toBe(before.encryptedSecret);
    expect(after).toMatchObject({ reauthRequired: true, failCount: 4, lastFailureCode: 'HTTP_401' });
    expect(after.metadata).toMatchObject({ health: 'expired' });
  });

  it.each(['empty', 'whitespace', 'wrong-auth', 'wrong-provider', 'stale'] as const)(
    'rejects %s key replacement without changing the original RDF row', async kind => {
      const { fixture, store, id } = await replacementFixture();
      if (kind === 'wrong-auth') fixture.persist(credentialResource, { ...fixture.rows.get(credentialResource)!.get(id)!, authMode: 'local' });
      const before = JSON.stringify(fixture.rows.get(credentialResource)!.get(id));
      const count = fixture.database.updateById.mock.calls.length;
      const values = { expectedVersion: kind === 'stale' ? 6 : 7, apiKey: kind === 'empty' ? '' : kind === 'whitespace' ? '   ' : 'new-owned-fixture-key' };
      await expect(store.updateProviderCredential!(kind === 'wrong-provider' ? 'deepseek' : 'openai', id, values)).rejects.toThrow();
      expect(fixture.database.updateById.mock.calls.length).toBe(count);
      expect(JSON.stringify(fixture.rows.get(credentialResource)!.get(id))).toBe(before);
    },
  );

  it('lists multiple same-provider credential rows from the opened Pod database', async () => {
    const rows = [
      {
        id: 'credentials.ttl#openai-primary',
        owner: WEB_ID,
        provider: aiProviderResource.buildId({ id: 'openai' }),
        service: 'ai',
        authMode: 'apiKey',
        status: 'active',
        accountLabel: 'Primary',
        keyVersion: '2',
        lastFailureCode: 'rate_limited',
        lastFailureAt: new Date('2026-10-02T00:00:00Z'),
        rateLimitResetAt: new Date('2026-10-02T00:01:00Z'),
        failCount: 1,
        encryptedSecret: JSON.stringify({
          algorithm: 'PLAINTEXT',
          ciphertext: JSON.stringify({ type: 'apiKey', apiKey: 'sk-primary-secret' }),
          webId: WEB_ID,
          credentialIri: credentialResource.buildIri(POD_URL, { id: 'credentials.ttl#openai-primary' }),
          provider: 'openai',
        }),
        metadata: { offeringId: 'api-platform', priority: 10, enabled: true, health: 'healthy' },
      },
      {
        id: 'credentials.ttl#openai-backup',
        owner: WEB_ID,
        provider: aiProviderResource.buildId({ id: 'openai' }),
        service: 'ai',
        authMode: 'apiKey',
        status: 'active',
        accountLabel: 'Backup',
        keyVersion: '1',
        encryptedSecret: JSON.stringify({
          algorithm: 'PLAINTEXT',
          ciphertext: JSON.stringify({ type: 'apiKey', apiKey: 'sk-backup-secret' }),
          webId: WEB_ID,
          credentialIri: credentialResource.buildIri(POD_URL, { id: 'credentials.ttl#openai-backup' }),
          provider: 'openai',
        }),
        metadata: { offeringId: 'api-platform', priority: 20, enabled: false, health: 'unknown' },
      },
    ];
    const database = {
      init: vi.fn(),
      select: () => ({
        from: (resource: unknown) => ({
          execute: async () => {
            return resource === credentialResource ? rows : [];
          },
        }),
      }),
    };

    const providers = await createXpodAiConnectionsPodStore({
      database: database as never,
      podUrl: POD_URL,
      webId: WEB_ID,
    }).listProviders();

    expect(database.init).toHaveBeenCalledWith(credentialResource, aiProviderResource, aiModelResource);
    expect(providers.find((provider) => provider.id === 'openai')).toMatchObject({
      status: 'available',
      credentials: [
        { id: 'credentials.ttl#openai-primary', label: 'Primary', enabled: true, priority: 10, maskedHint: 'sk-...cret', version: 2,
          lastFailureCode: 'rate_limited', lastFailureAt: '2026-10-02T00:00:00.000Z', rateLimitResetAt: '2026-10-02T00:01:00.000Z', failCount: 1 },
        { id: 'credentials.ttl#openai-backup', label: 'Backup', enabled: false, priority: 20, maskedHint: 'sk-...cret', version: 1 },
      ],
    });
  });

  it('publishes the dormant OpenAI subscription from the catalog for every store', async () => {
    const database = {
      init: vi.fn(),
      select: () => ({
        from: () => ({ execute: async () => [] }),
      }),
    };

    const first = await createXpodAiConnectionsPodStore({
      database: database as never,
      podUrl: POD_URL,
      webId: WEB_ID,
    }).listProviders();
    const second = await createXpodAiConnectionsPodStore({
      database: database as never,
      podUrl: POD_URL,
      webId: WEB_ID,
    }).listProviders();

    const offering = {
      id: 'official-subscription',
      label: 'OpenAI Subscription',
      lifecycle: 'unavailable',
      // The published OSS path is browser authorization-code OAuth only. A Pod
      // read cannot synthesize an active device-code or host-import entry, and
      // the prospective route is the public API, never the retired Codex backend.
      authModes: ['oauth'],
      authorizationMethods: [expect.objectContaining({
        id: 'browser-oauth', authMode: 'oauth', connectMode: 'authorizationCodeOAuth', lifecycle: 'unavailable',
      })],
      endpoints: [{ protocol: 'responses', baseUrl: 'https://api.openai.com/v1' }],
    };
    expect(first.find((provider) => provider.id === 'openai')?.offerings[0]).toMatchObject(offering);
    expect(second.find((provider) => provider.id === 'openai')?.offerings[0]).toMatchObject(offering);
    expect(JSON.stringify(first)).not.toContain('chatgpt.com/backend-api');
  });

  it('keeps legacy OpenAI subscription credentials in the subscription offering', async () => {
    const row = {
      id: 'credentials.ttl#openai-subscription',
      owner: WEB_ID,
      provider: aiProviderResource.buildId({ id: 'openai' }),
      service: 'ai',
      authMode: 'local',
      status: 'disabled',
      accountLabel: 'OpenAI Subscription',
      keyVersion: '2',
      encryptedSecret: JSON.stringify({ algorithm: 'PLAINTEXT', ciphertext: '{}' }),
    };
    const database = {
      init: vi.fn(),
      select: () => ({
        from: (resource: unknown) => ({ execute: async () => resource === credentialResource ? [row] : [] }),
      }),
    };

    const providers = await createXpodAiConnectionsPodStore({
      database: database as never,
      podUrl: POD_URL,
      webId: WEB_ID,
    }).listProviders();

    // Stored previous OpenAI rows stay listed for management/revocation. Reading
    // them does not make the offering usable, and the row keeps its own id.
    expect(providers.find((provider) => provider.id === 'openai')?.credentials[0]).toMatchObject({
      offeringId: 'official-subscription',
      enabled: false,
    });
  });

  it('creates, updates, and deletes API key credentials in the opened Pod database', async () => {
    const rows = new Map<string, Record<string, unknown>>();
    const database = {
      init: vi.fn(),
      select: () => ({
        from: () => ({
          execute: async () => [...rows.values()],
        }),
      }),
      findById: vi.fn(async (_resource: unknown, id: string) => rows.get(id) ?? null),
      insert: () => ({
        values: (value: Record<string, unknown>) => ({
          execute: async () => {
            rows.set(String(value.id), value);
            return [value];
          },
        }),
      }),
      updateById: vi.fn(async (_resource: unknown, id: string, patch: Record<string, unknown>) => {
        const current = rows.get(id);
        if (!current) return null;
        const updated = { ...current, ...patch };
        rows.set(id, updated);
        return updated;
      }),
      deleteById: vi.fn(async (_resource: unknown, id: string) => rows.delete(id)),
    };
    const store = createXpodAiConnectionsPodStore({
      database: database as never,
      podUrl: POD_URL,
      webId: WEB_ID,
    });

    const created = await store.createApiKeyCredential!('deepseek', {
      apiKey: 'sk-secret-value',
      label: 'Primary',
      baseUrl: 'https://api.deepseek.com/v1',
      priority: 5,
    }) as { id: string; maskedHint: string; version: number };
    expect(created).toMatchObject({ maskedHint: 'sk-...alue', version: 1, health: 'unknown' });
    const storedEnvelope = JSON.parse(String(rows.get(created.id)?.encryptedSecret));
    expect(storedEnvelope.encoding).toBe('base64');
    expect(JSON.parse(atob(storedEnvelope.ciphertext))).toEqual({
      type: 'apiKey',
      apiKey: 'sk-secret-value',
    });
    expect(rows.get(created.id)?.metadata).toMatchObject({
      baseUrl: 'https://api.deepseek.com/v1',
      health: 'unknown',
    });
    await expect(store.readCredentialSecret!('deepseek', created.id)).resolves.toEqual({
      type: 'apiKey',
      apiKey: 'sk-secret-value',
    });

    const updated = await store.updateProviderCredential!('deepseek', created.id, {
      expectedVersion: 1,
      label: 'Backup',
      enabled: false,
      priority: 20,
    }) as { label: string; enabled: boolean; priority: number; version: number };
    expect(updated).toMatchObject({ label: 'Backup', enabled: false, priority: 20, version: 2 });

    await expect(store.updateProviderCredential!('deepseek', created.id, {
      expectedVersion: 1,
      label: 'Stale',
    })).rejects.toThrow('credential_version_conflict');

    await store.deleteProviderCredential!('deepseek', created.id);
    expect(database.deleteById).toHaveBeenCalledWith(credentialResource, created.id);
    expect(rows.has(created.id)).toBe(false);
  });

  it('completes the row a live collection created instead of inserting a second one', async () => {
    // The collection writes the models descriptor's columns optimistically; the
    // secret envelope and the columns the descriptor does not declare are the
    // store's. One credential, two writers, one row.
    const id = 'credentials.ttl#openai-live';
    const rows = new Map<string, Record<string, unknown>>([[id, {
      service: 'ai',
      provider: 'openai.ttl',
      authMode: 'apiKey',
      status: 'active',
      accountLabel: 'Live',
      label: 'Live',
      keyVersion: '1',
      reauthRequired: false,
      encryptionAlgorithm: 'PLAINTEXT',
    }]]);
    const database = {
      init: vi.fn(),
      findById: vi.fn(async (_resource: unknown, resourceId: string) => rows.get(resourceId) ?? null),
      insert: vi.fn(),
      updateById: vi.fn(async (_resource: unknown, resourceId: string, patch: Record<string, unknown>) => {
        const current = rows.get(resourceId);
        if (!current) return null;
        const updated = { ...current, ...patch };
        rows.set(resourceId, updated);
        return { id: resourceId, ...updated };
      }),
    };
    const store = createXpodAiConnectionsPodStore({
      database: database as never,
      podUrl: POD_URL,
      webId: WEB_ID,
    });

    const created = await store.createApiKeyCredential!('openai', {
      apiKey: 'sk-live-secret',
      label: 'Live',
      id,
    });

    expect(database.insert).not.toHaveBeenCalled();
    expect(database.updateById).toHaveBeenCalledTimes(1);
    const [resource, updatedId, patch] = database.updateById.mock.calls[0] as unknown as [unknown, string, Record<string, unknown>];
    expect(resource).toBe(credentialResource);
    expect(updatedId).toBe(id);
    // The columns the descriptor cannot express, and the secret it cannot project.
    expect(patch.offeringId).toBeTruthy();
    expect(patch.metadata).toMatchObject({ enabled: true });
    expect(String(patch.encryptedSecret)).toContain('PLAINTEXT');
    expect(created.id).toBe(id);
  });

  it('derives the Token Plan Team base URL from its Offering descriptor', async () => {
    const rows = new Map<string, Record<string, unknown>>();
    const database = {
      init: vi.fn(),
      insert: () => ({
        values: (value: Record<string, unknown>) => ({
          execute: async () => {
            rows.set(String(value.id), value);
            return [value];
          },
        }),
      }),
    };
    const store = createXpodAiConnectionsPodStore({
      database: database as never,
      podUrl: POD_URL,
      webId: WEB_ID,
    });

    const created = await store.createApiKeyCredential!('bailian', {
      apiKey: 'sk-token-plan-team',
      label: 'Team',
      offeringId: 'token-plan-team',
    });

    expect(rows.get(created.id)?.baseUrl).toBe(
      'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1',
    );
  });

  it('persists a credential-free proxy independently of its provider Base URL', async () => {
    const rows = new Map<string, Record<string, unknown>>();
    const database = {
      init: vi.fn(),
      select: () => ({ from: () => ({ execute: async () => [...rows.values()] }) }),
      findById: vi.fn(async (_resource: unknown, id: string) => rows.get(id) ?? null),
      insert: () => ({
        values: (value: Record<string, unknown>) => ({
          execute: async () => {
            rows.set(String(value.id), value);
            return [value];
          },
        }),
      }),
      updateById: vi.fn(async (_resource: unknown, id: string, patch: Record<string, unknown>) => {
        const current = rows.get(id);
        if (!current) return null;
        const updated = { ...current, ...patch };
        rows.set(id, updated);
        return updated;
      }),
    };
    const store = createXpodAiConnectionsPodStore({
      database: database as never,
      podUrl: POD_URL,
      webId: WEB_ID,
    });

    const created = await store.createApiKeyCredential!('zhipu', {
      apiKey: 'id.secret-key',
      offeringId: 'coding-plan',
      baseUrl: 'https://open.bigmodel.cn/api/coding/paas/v4',
      proxyUrl: 'https://proxy.example:8443',
    } as never);

    expect(rows.get(created.id)).toMatchObject({
      baseUrl: 'https://open.bigmodel.cn/api/coding/paas/v4',
      proxyUrl: 'https://proxy.example:8443',
    });
    expect(created).toMatchObject({
      offeringId: 'coding-plan',
      baseUrl: 'https://open.bigmodel.cn/api/coding/paas/v4',
      proxyUrl: 'https://proxy.example:8443',
    });
    await expect(store.createApiKeyCredential!('zhipu', {
      apiKey: 'id.other-key',
      offeringId: 'coding-plan',
      proxyUrl: 'https://proxy-user:proxy-password@proxy.example:8443',
    } as never)).rejects.toThrow('invalid_proxy_url');

    const updated = await store.updateProviderCredential!('zhipu', created.id, {
      expectedVersion: 1,
      proxyUrl: 'https://proxy.example:8443',
    } as never);
    expect(rows.get(created.id)).toMatchObject({
      baseUrl: 'https://open.bigmodel.cn/api/coding/paas/v4',
      proxyUrl: 'https://proxy.example:8443',
    });
    expect(updated).toMatchObject({
      baseUrl: 'https://open.bigmodel.cn/api/coding/paas/v4',
      proxyUrl: 'https://proxy.example:8443',
      version: 2,
    });

    const providers = await store.listProviders();
    expect(providers.find((provider) => provider.id === 'zhipu')?.credentials).toEqual([
      expect.objectContaining({
        offeringId: 'coding-plan',
        baseUrl: 'https://open.bigmodel.cn/api/coding/paas/v4',
        proxyUrl: 'https://proxy.example:8443',
      }),
    ]);
  });

  it('stores a custom Provider credential with normalized endpoint and restores its product metadata', async () => {
    const rows = new Map<string, Record<string, unknown>>();
    const database = {
      init: vi.fn(),
      select: () => ({
        from: (resource: unknown) => ({
          execute: async () => resource === credentialResource ? [...rows.values()] : [],
        }),
      }),
      insert: () => ({
        values: (value: Record<string, unknown>) => ({
          execute: async () => {
            rows.set(String(value.id), value);
            return [value];
          },
        }),
      }),
    };
    const store = createXpodAiConnectionsPodStore({
      database: database as never,
      podUrl: POD_URL,
      webId: WEB_ID,
    });

    const created = await store.createApiKeyCredential!('custom', {
      apiKey: 'sk-custom-secret',
      label: 'timicc',
      offeringId: 'openai-compatible',
      baseUrl: 'https://timicc.com/v1',
      compatibility: 'openai',
    } as never);

    expect(created).toMatchObject({
      provider: 'custom',
      label: 'timicc',
      offeringId: 'openai-compatible',
      baseUrl: 'https://timicc.com/v1',
    });
    expect(rows.get(created.id)?.metadata).toMatchObject({
      offeringId: 'openai-compatible',
      compatibility: 'openai',
      baseUrl: 'https://timicc.com/v1',
    });

    const providers = await store.listProviders();
    expect(providers.find((provider) => provider.id === 'custom')).toMatchObject({
      id: 'custom',
      name: 'timicc',
      status: 'available',
      offerings: [
        expect.objectContaining({
          id: 'openai-compatible',
          label: 'OpenAI Compatible',
          modelDiscovery: { strategy: 'openaiCompatible', path: '/models', endpointProtocol: 'chatCompletions' },
          endpoints: [{ protocol: 'chatCompletions', baseUrl: 'https://timicc.com/v1' }],
        }),
        // The declared migration target is listed but not selected: the row
        // above stays openai-compatible until the user explicitly switches.
        expect.objectContaining({
          id: 'opencode-go',
          label: 'OpenCode Go',
          endpoints: [{ protocol: 'chatCompletions', baseUrl: 'https://opencode.ai/inference/go/openai/v1' }],
          modelDiscovery: { strategy: 'openaiCompatible', baseUrl: 'https://opencode.ai/inference/go/v1', path: '/models', endpointProtocol: 'chatCompletions' },
        }),
      ],
      credentials: [
        expect.objectContaining({
          label: 'timicc',
          baseUrl: 'https://timicc.com/v1',
        }),
      ],
    });
  });

  it('assigns independent provider resources to custom credentials with the same protocol', async () => {
    const rows = new Map<string, Record<string, unknown>>();
    const database = {
      init: vi.fn(),
      select: () => ({ from: (resource: unknown) => ({ execute: async () => resource === credentialResource ? [...rows.values()] : [] }) }),
      insert: () => ({ values: (value: Record<string, unknown>) => ({ execute: async () => { rows.set(String(value.id), value); return [value]; } }) }),
    };
    const store = createXpodAiConnectionsPodStore({ database: database as never, podUrl: POD_URL, webId: WEB_ID });

    const first = await store.createApiKeyCredential!('custom', {
      apiKey: 'sk-first', label: 'timicc', offeringId: 'openai-compatible', baseUrl: 'https://timicc.com/v1', compatibility: 'openai',
    } as never);
    const second = await store.createApiKeyCredential!('custom', {
      apiKey: 'sk-second', label: '备用接口', offeringId: 'openai-compatible', baseUrl: 'https://other.example/v1', compatibility: 'openai',
    } as never);

    expect(rows.get(first.id)?.provider).not.toBe(rows.get(second.id)?.provider);
    expect(String(rows.get(first.id)?.provider)).toContain('custom-instance-');
    expect(String(rows.get(second.id)?.provider)).toContain('custom-instance-');
  });

  it('persists model picks on the selected custom credential provider resource', async () => {
    const rowsByResource = new Map<unknown, Map<string, Record<string, unknown>>>([
      [credentialResource, new Map()],
      [aiProviderResource, new Map()],
      [aiModelResource, new Map()],
    ]);
    const { database, authenticatedFetch } = createModelRdfDatabase(rowsByResource);
    const store = createXpodAiConnectionsPodStore({ database: database as never, authenticatedFetch, podUrl: POD_URL, webId: WEB_ID });
    const first = await store.createApiKeyCredential!('custom', {
      apiKey: 'sk-first', label: 'timicc', offeringId: 'openai-compatible', baseUrl: 'https://timicc.com/v1', compatibility: 'openai',
    } as never) as { id: string };
    const second = await store.createApiKeyCredential!('custom', {
      apiKey: 'sk-second', label: '备用接口', offeringId: 'openai-compatible', baseUrl: 'https://other.example/v1', compatibility: 'openai',
    } as never) as { id: string };
    await store.saveDiscoveredModels!('custom', first.id, [{ id: 'shared-model' }]);
    await store.saveDiscoveredModels!('custom', second.id, [{ id: 'shared-model' }]);

    await store.saveModelSelection!('custom', [{ id: 'shared-model' }], second.id);

    const firstProviderId = String(rowsByResource.get(credentialResource)!.get(first.id)!.provider);
    const secondProviderId = String(rowsByResource.get(credentialResource)!.get(second.id)!.provider);
    expect([...rowsByResource.get(aiProviderResource)!.values()].find(row => row['@id'] === firstProviderId)?.hasModel).toBeUndefined();
    expect([...rowsByResource.get(aiProviderResource)!.values()].find(row => row['@id'] === secondProviderId)?.hasModel).toEqual([
      `${secondProviderId.split('#', 1)[0]}#shared-model`,
    ]);
    const refreshed = (await store.listProviders()).find(product => product.id === 'custom')!;
    expect(refreshed.selectedModels).toEqual([
      expect.objectContaining({ id: 'shared-model', credentialId: second.id }),
    ]);
  });

  /** The exact, base-relative model row id of a custom member's model. */
  function customModelRowId(credentialId: string, modelKey: string): string {
    return `${customCredentialProviderRelation(credentialId).split('#', 1)[0]}#${modelKey}`;
  }

  /**
   * Two custom members with the same endpoint, one shared model and one model
   * each, both selected - then the read projection the real Pod SELECT reports.
   *
   * The document name of a custom provider encodes the credential key
   * (`custom-instance-credentials.ttl%23<credential>.ttl`), and the generic id
   * template parser decodes that `%23`. A reopened store therefore sees rows
   * whose `id` no longer names their physical subject while `@id` still does.
   */
  async function customMemberFixture() {
    const rowsByResource = new Map<unknown, Map<string, Record<string, unknown>>>([
      [credentialResource, new Map()],
      [aiProviderResource, new Map()],
      [aiModelResource, new Map()],
    ]);
    const fixture = createModelRdfDatabase(rowsByResource);
    const open = () => createXpodAiConnectionsPodStore({
      database: fixture.database as never,
      authenticatedFetch: fixture.authenticatedFetch,
      podUrl: POD_URL,
      webId: WEB_ID,
    });
    const store = open();
    const create = (label: string) => store.createApiKeyCredential!('custom', {
      apiKey: `sk-${label}`, label: `OpenCode Go ${label}`, offeringId: 'openai-compatible',
      baseUrl: 'https://opencode.example/v1', compatibility: 'openai',
    } as never) as Promise<{ id: string }>;
    const first = await create('A');
    const second = await create('B');
    await store.saveDiscoveredModels!('custom', first.id, [{ id: 'shared-model' }, { id: 'only-a' }]);
    await store.saveDiscoveredModels!('custom', second.id, [{ id: 'shared-model' }, { id: 'only-b' }]);
    await store.saveModelSelection!('custom', [{ id: 'shared-model' }], first.id);
    await store.saveModelSelection!('custom', [{ id: 'shared-model' }], second.id);
    fixture.projectIds();
    return { fixture, rowsByResource, open, first, second };
  }

  it('restores both custom members’ models by exact subject when the read decodes the document name', async () => {
    const { open, first, second } = await customMemberFixture();

    const models = await open().listModels!() as AiGatewayModel[];
    const shared = models.filter((model) => model.id === 'shared-model');
    expect(shared).toHaveLength(2);
    expect(new Set(shared.map((model) => model.credentialId))).toEqual(new Set([first.id, second.id]));
    expect(shared.map((model) => model.resourceId)).toEqual(expect.arrayContaining([
      customModelRowId(first.id, 'shared-model'),
      customModelRowId(second.id, 'shared-model'),
    ]));
    // The physical row keeps the encoded document name; the decoded projection
    // must never become the resource identity.
    for (const model of shared) {
      expect(model.resourceId).toContain('%23');
      expect(model.resourceId?.match(/#/gu)).toHaveLength(1);
    }
  });

  it('reopens custom connections as one group with both members’ exact selections', async () => {
    const { fixture, open, first, second } = await customMemberFixture();
    const reopened = open();

    const custom = (await reopened.listProviders()).find((provider) => provider.id === 'custom')!;
    expect(custom.credentials).toHaveLength(2);
    expect(new Set(custom.credentials.map((credential) => credential.id))).toEqual(new Set([first.id, second.id]));
    const groups = groupCustomConnections(custom.credentials);
    expect(groups).toHaveLength(1);
    expect(groups[0]).toMatchObject({ name: 'OpenCode Go' });
    expect(new Set(groups[0]!.credentialIds)).toEqual(new Set([first.id, second.id]));

    expect(custom.selectedModels).toHaveLength(2);
    expect(new Set(custom.selectedModels.map((model) => model.credentialId))).toEqual(new Set([first.id, second.id]));
    expect(custom.selectedModels.map((model) => model.resourceId)).toEqual(expect.arrayContaining([
      customModelRowId(first.id, 'shared-model'),
      customModelRowId(second.id, 'shared-model'),
    ]));

    // Each member's own document keeps its exact NamedNode selection, and both
    // the shared clone and the member-only model reload from it.
    for (const member of [first, second]) {
      const document = reopened.providerTableDocument!('custom', member.id);
      const selectedIri = aiModelResource.buildIri(POD_URL, { id: customModelRowId(member.id, 'shared-model') });
      expect(selectedIri.split('#', 1)[0]).toBe(document);
      expect((await reopened.listModels!() as AiGatewayModel[])
        .map((model) => model.resourceId)).toContain(customModelRowId(member.id, 'shared-model'));
    }
    const models = await reopened.listModels!() as AiGatewayModel[];
    for (const key of ['only-a', 'only-b']) {
      expect(models.some((model) => model.id === key)).toBe(true);
    }

    // Rewriting the same picks on a reopened store still addresses each member's
    // exact document, so the Pod never sees the truncated filename.
    fixture.authenticatedFetch.mockClear();
    await reopened.saveModelSelection!('custom', [{ id: 'shared-model' }], first.id);
    await reopened.saveModelSelection!('custom', [{ id: 'shared-model' }], second.id);
    const patchTargets = fixture.authenticatedFetch.mock.calls
      .filter(([, init]) => init?.method === 'PATCH' && String(init.body).includes('hasModel'))
      .map(([url]) => String(url));
    expect(patchTargets).toHaveLength(2);
    expect(patchTargets.every((url) => url.includes('%23'))).toBe(true);
    expect(new Set(patchTargets)).toEqual(new Set([
      reopened.providerTableDocument!('custom', first.id),
      reopened.providerTableDocument!('custom', second.id),
    ]));
    expect((await reopened.listProviders()).find((provider) => provider.id === 'custom')!.selectedModels)
      .toHaveLength(2);
  });

  it('retires a stale custom model through its exact subject, never the decoded id', async () => {
    const { fixture, rowsByResource, open, first } = await customMemberFixture();
    fixture.database.updateByIri.mockClear();
    fixture.database.updateById.mockClear();

    await open().saveDiscoveredModels!('custom', first.id, [{ id: 'shared-model' }]);

    const staleIri = aiModelResource.buildIri(POD_URL, { id: customModelRowId(first.id, 'only-a') });
    expect(fixture.database.updateByIri).toHaveBeenCalledWith(
      aiModelResource,
      staleIri,
      expect.objectContaining({ status: 'unavailable' }),
    );
    expect([...rowsByResource.get(aiModelResource)!.values()]
      .find((row) => row['@id'] === staleIri)?.status).toBe('unavailable');
    // A decoded `custom-instance-…ttl#<credential>.ttl#<model>` id would truncate
    // the document at its first `#`; it must never reach updateById.
    for (const [resource, id] of fixture.database.updateById.mock.calls) {
      expect(resource).not.toBe(aiModelResource);
      expect(String(id).match(/#/gu)?.length ?? 0).toBeLessThan(2);
    }
  });

  it('keeps a failed custom member’s catalog and selections while its sibling saves', async () => {
    const { fixture, open, first, second } = await customMemberFixture();
    const secondDocument = open().providerTableDocument!('custom', second.id);
    const beforeProvider = JSON.stringify([...fixture.graph].filter(([subject]) => subject.startsWith(secondDocument)));
    const beforeSelected = (await open().listProviders()).find((provider) => provider.id === 'custom')!
      .selectedModels.filter((model) => model.credentialId === second.id);

    fixture.refuseWritesTo(secondDocument);
    await expect(open().saveDiscoveredModels!('custom', second.id, [
      { id: 'shared-model' }, { id: 'should-not-appear' },
    ])).rejects.toThrow('fixture_write_refused');
    fixture.refuseWritesTo(undefined);

    await open().saveDiscoveredModels!('custom', first.id, [{ id: 'shared-model' }, { id: 'only-a-refreshed' }]);

    // The refused member is byte-stable and its selection is untouched; its
    // sibling still discovered and saved a new model.
    expect(JSON.stringify([...fixture.graph].filter(([subject]) => subject.startsWith(secondDocument)))).toBe(beforeProvider);
    const reopened = open();
    const custom = (await reopened.listProviders()).find((provider) => provider.id === 'custom')!;
    expect(custom.selectedModels.filter((model) => model.credentialId === second.id)).toEqual(beforeSelected);
    expect(custom.selectedModels.filter((model) => model.credentialId === first.id)).toEqual([
      expect.objectContaining({ id: 'shared-model' }),
    ]);
    expect((await reopened.listModels!() as AiGatewayModel[])
      .some((model) => model.credentialId === first.id && model.id === 'only-a-refreshed')).toBe(true);
    expect((await reopened.listModels!() as AiGatewayModel[])
      .some((model) => model.id === 'should-not-appear')).toBe(false);
  });

  it('keeps older rows without an exact subject readable and updated by resource id', async () => {
    const legacyId = 'openai.ttl#legacy-gpt';
    const rowsByResource = new Map<unknown, Map<string, Record<string, unknown>>>([
      [credentialResource, new Map()],
      [aiProviderResource, new Map()],
      [aiModelResource, new Map([[legacyId, {
        id: legacyId,
        displayName: 'Legacy GPT',
        isProvidedBy: 'openai.ttl#this',
        status: 'active',
      }]])],
    ]);
    // Rows written before reads reported an exact subject have no `@id`; the
    // declared resource id is then the only identity, and must keep working.
    const fixture = createModelRdfDatabase(rowsByResource);
    delete rowsByResource.get(aiModelResource)!.get(legacyId)!['@id'];
    const store = createXpodAiConnectionsPodStore({
      database: fixture.database as never,
      authenticatedFetch: fixture.authenticatedFetch,
      podUrl: POD_URL,
      webId: WEB_ID,
    });

    await expect(store.listModels!()).resolves.toEqual([
      expect.objectContaining({ id: 'legacy-gpt', resourceId: legacyId, provider: 'openai' }),
    ]);
    await store.saveDiscoveredModels!('openai', 'credentials.ttl#openai-primary', [
      { id: 'legacy-gpt', displayName: 'Refreshed Legacy GPT' },
    ]);

    expect(fixture.database.updateByIri).not.toHaveBeenCalled();
    expect(fixture.database.updateById).toHaveBeenCalledWith(
      aiModelResource,
      legacyId,
      expect.objectContaining({ displayName: 'Refreshed Legacy GPT' }),
    );
    expect(rowsByResource.get(aiModelResource)!.get(legacyId)?.displayName).toBe('Refreshed Legacy GPT');
  });

  it('still reads a model that only an older offering document names', async () => {
    const legacyId = 'openai-official-subscription.ttl#legacy-gpt';
    const fixture = createModelRdfDatabase(new Map<unknown, Map<string, Record<string, unknown>>>([
      [credentialResource, new Map()],
      [aiProviderResource, new Map()],
      [aiModelResource, new Map([[legacyId, {
        id: legacyId,
        displayName: 'Legacy GPT',
        isProvidedBy: 'openai-official-subscription.ttl#this',
        status: 'active',
      }]])],
    ]));

    const models = await createXpodAiConnectionsPodStore({
      database: fixture.database as never,
      authenticatedFetch: fixture.authenticatedFetch,
      podUrl: POD_URL,
      webId: WEB_ID,
    }).listModels!();

    expect(models).toEqual([
      expect.objectContaining({
        id: 'legacy-gpt',
        provider: 'openai',
        resourceId: legacyId,
        offeringId: 'official-subscription',
      }),
    ]);
  });

  it('never projects a model row whose exact subject is outside this Pod’s provider table', async () => {
    const fixture = createModelRdfDatabase();
    fixture.rows.get(aiModelResource)!.set('openai.ttl#local', {
      id: 'openai.ttl#local', '@id': `${POD_URL}settings/providers/openai.ttl#local`,
      displayName: 'Local', isProvidedBy: 'openai.ttl#this', status: 'active',
    });
    fixture.rows.get(aiModelResource)!.set('openai.ttl#foreign-pod', {
      id: 'openai.ttl#foreign-pod',
      '@id': 'https://other.example/alice/settings/providers/openai.ttl#foreign-pod',
      displayName: 'Foreign Pod', isProvidedBy: 'openai.ttl#this', status: 'active',
    });
    fixture.rows.get(aiModelResource)!.set('openai.ttl#other-table', {
      id: 'openai.ttl#other-table',
      '@id': `${POD_URL}settings/credentials.ttl#other-table`,
      displayName: 'Other table', isProvidedBy: 'openai.ttl#this', status: 'active',
    });

    const models = await createXpodAiConnectionsPodStore({
      database: fixture.database as never,
      authenticatedFetch: fixture.authenticatedFetch,
      podUrl: POD_URL,
      webId: WEB_ID,
    }).listModels!() as AiGatewayModel[];

    // A foreign subject must not fall back to its decoded local-looking `id`:
    // that projection names a different document inside this Pod.
    expect(models).toEqual([expect.objectContaining({ id: 'local', resourceId: 'openai.ttl#local' })]);
  });

  it('round-trips an exact model key within its own table only', () => {
    const key = 'custom-instance-credentials.ttl%23cred_1.ttl#team%2Fshared';
    expect(podModelReference(POD_URL, key)).toBe(aiModelResource.buildIri(POD_URL, { id: key }));
    expect(podModelReference(POD_URL, '../credentials.ttl#outside')).toBeUndefined();
    expect(podModelReference(POD_URL, `https://other.example/alice/settings/providers/${key}`)).toBeUndefined();
    expect(podModelReference(POD_URL, 'openai.ttl')).toBeUndefined();
  });

  it('rejects a custom selection scoped to a credential the Pod does not hold', async () => {
    const { open } = await customMemberFixture();

    await expect(open().saveModelSelection!('custom', [{ id: 'shared-model' }], 'credentials.ttl#missing'))
      .rejects.toThrow('credential_not_found');
  });

  it('persists credential health after a connection test', async () => {
    const rows = new Map<string, Record<string, unknown>>();
    const database = {
      init: vi.fn(),
      select: () => ({ from: (resource: unknown) => ({ execute: async () => resource === credentialResource ? [...rows.values()] : [] }) }),
      insert: () => ({ values: (value: Record<string, unknown>) => ({ execute: async () => { rows.set(String(value.id), value); return [value]; } }) }),
      findById: async (_resource: unknown, id: string) => rows.get(id) ?? null,
      updateById: async (_resource: unknown, id: string, patch: Record<string, unknown>) => {
        const updated = { ...rows.get(id), ...patch };
        rows.set(id, updated);
        return updated;
      },
    };
    const store = createXpodAiConnectionsPodStore({ database: database as never, podUrl: POD_URL, webId: WEB_ID });
    const created = await store.createApiKeyCredential!('custom', {
      apiKey: 'sk-test', label: 'timicc', offeringId: 'openai-compatible', baseUrl: 'https://timicc.com/v1', compatibility: 'openai',
    } as never) as { id: string; version: number };

    Object.assign(rows.get(created.id)!, { lastFailureCode: 'quota_exhausted', lastFailureAt: new Date(), failCount: 2 });
    await store.markCredentialHealth!('custom', created.id, 'healthy', created.version);

    expect(rows.get(created.id)?.metadata).toMatchObject({ health: 'healthy' });
    expect(rows.get(created.id)?.keyVersion).toBe('2');
    expect(rows.get(created.id)).toMatchObject({ lastFailureCode: null, lastFailureAt: null, rateLimitResetAt: null, failCount: 0 });
  });

  it('stores an Ollama local credential without an API key', async () => {
    const rows = new Map<string, Record<string, unknown>>();
    const database = {
      init: vi.fn(),
      select: () => ({ from: (resource: unknown) => ({ execute: async () => resource === credentialResource ? [...rows.values()] : [] }) }),
      insert: () => ({ values: (value: Record<string, unknown>) => ({ execute: async () => { rows.set(String(value.id), value); return [value]; } }) }),
    };
    const store = createXpodAiConnectionsPodStore({ database: database as never, podUrl: POD_URL, webId: WEB_ID });

    const created = await store.createLocalCredential!('ollama', {
      offeringId: 'local',
      baseUrl: 'http://localhost:11434/v1',
    }) as { id: string };
    const row = rows.get(created.id)!;
    expect(row).toMatchObject({ authMode: 'local', baseUrl: 'http://localhost:11434/v1' });
    expect(JSON.stringify(row.encryptedSecret)).not.toContain('apiKey');
  });

  it('lists Ollama as a local offering and uses it as the default local credential scope', async () => {
    const rows = new Map<string, Record<string, unknown>>();
    const database = {
      init: vi.fn(),
      select: () => ({ from: (resource: unknown) => ({ execute: async () => resource === credentialResource ? [...rows.values()] : [] }) }),
      insert: () => ({ values: (value: Record<string, unknown>) => ({ execute: async () => { rows.set(String(value.id), value); return [value]; } }) }),
    };
    const store = createXpodAiConnectionsPodStore({ database: database as never, podUrl: POD_URL, webId: WEB_ID });

    const beforeCreate = await store.listProviders();
    expect(beforeCreate.find((provider) => provider.id === 'ollama')?.offerings).toEqual([
      expect.objectContaining({
        id: 'local',
        label: 'Local Ollama',
        kind: 'local',
        lifecycle: 'active',
        authModes: ['local'],
        endpoints: [{ protocol: 'chatCompletions', baseUrl: 'http://localhost:11434/v1' }],
        modelDiscovery: { strategy: 'openaiCompatible', path: '/models', endpointProtocol: 'chatCompletions' },
        quota: { strategy: 'unsupported', url: 'https://ollama.com' },
      }),
    ]);

    const created = await store.createLocalCredential!('ollama', {}) as { id: string };
    expect(created).toMatchObject({
      provider: 'ollama',
      offeringId: 'local',
      authMode: 'local',
      baseUrl: 'http://localhost:11434/v1',
    });
    expect(rows.get(created.id)).toMatchObject({
      provider: aiProviderResource.buildId({ id: 'ollama' }),
      // The offering is an attribute of the credential, never a provider
      // document name: `providers/ollama.ttl` holds every Ollama row.
      offeringId: 'local',
      authMode: 'local',
      baseUrl: 'http://localhost:11434/v1',
      metadata: expect.objectContaining({
        offeringId: 'local',
        baseUrl: 'http://localhost:11434/v1',
      }),
    });

    const afterCreate = await store.listProviders();
    expect(afterCreate.find((provider) => provider.id === 'ollama')?.credentials).toEqual([
      expect.objectContaining({
        id: created.id,
        offeringId: 'local',
        authMode: 'local',
        baseUrl: 'http://localhost:11434/v1',
      }),
    ]);
  });

  it('records the offering on the credential instead of the provider document name', async () => {
    const rows = new Map<string, Record<string, unknown>>();
    const database = {
      init: vi.fn(),
      select: () => ({
        from: (resource: unknown) => ({
          execute: async () => resource === credentialResource ? [...rows.values()] : [],
        }),
      }),
      insert: () => ({
        values: (value: Record<string, unknown>) => ({
          execute: async () => {
            rows.set(String(value.id), value);
            return [value];
          },
        }),
      }),
    };
    const store = createXpodAiConnectionsPodStore({
      database: database as never,
      podUrl: POD_URL,
      webId: WEB_ID,
    });

    const kimi = await store.createApiKeyCredential!('kimi', {
      apiKey: 'sk-kimi-subscription',
      offeringId: 'subscription-key',
    });
    const bailian = await store.createApiKeyCredential!('bailian', {
      apiKey: 'sk-sp-coding-plan',
      offeringId: 'coding-plan',
    });

    // Every offering resolves to the provider's own document. An offering
    // segment here is what created a phantom `providers/openai-<offering>.ttl`
    // document whose `hasModel` entries dangle.
    expect(rows.get(kimi.id)?.provider).toBe(aiProviderResource.buildId({ id: 'kimi' }));
    expect(rows.get(bailian.id)?.provider).toBe(aiProviderResource.buildId({ id: 'bailian' }));
    expect(rows.get(kimi.id)?.offeringId).toBe('subscription-key');
    // Bailian's catalog id is `coding-plan`; the document-name variant
    // (`coding-plan-pro`) must not leak into the attribute.
    expect(rows.get(bailian.id)?.offeringId).toBe('coding-plan');

    // The row reaches the Pod as these two triples: the offering as the
    // credential's own attribute, and the provider as the provider's document.
    const kimiInsert = renderCredentialInsert(rows.get(kimi.id)!);
    expect(kimiInsert).toContain('<https://undefineds.co/ns#offeringId> "subscription-key"');
    expect(kimiInsert).toContain('<https://undefineds.co/ns#provider> <https://pod.example/alice/settings/providers/kimi.ttl>');
    expect(kimiInsert).not.toContain('kimi-subscription-key.ttl');
    const bailianInsert = renderCredentialInsert(rows.get(bailian.id)!);
    expect(bailianInsert).toContain('<https://undefineds.co/ns#offeringId> "coding-plan"');
    expect(bailianInsert).toContain('<https://undefineds.co/ns#provider> <https://pod.example/alice/settings/providers/bailian.ttl>');
    expect(bailianInsert).not.toContain('bailian-coding-plan');

    // The offering is a first-class credential attribute, so it survives even
    // when the JSON metadata bag is not hydrated - and no reader has to fall
    // back to reverse-engineering it from a provider reference.
    rows.set(kimi.id, { ...rows.get(kimi.id)!, metadata: undefined });
    rows.set(bailian.id, { ...rows.get(bailian.id)!, metadata: undefined });

    const providers = await store.listProviders();
    expect(providers.find((provider) => provider.id === 'kimi')?.credentials).toEqual([
      expect.objectContaining({
        offeringId: 'subscription-key',
        baseUrl: 'https://api.kimi.com/coding/v1',
      }),
    ]);
    expect(providers.find((provider) => provider.id === 'bailian')?.credentials).toEqual([
      expect.objectContaining({
        offeringId: 'coding-plan',
        baseUrl: 'https://coding.dashscope.aliyuncs.com/v1',
      }),
    ]);
  });

  it('writes model references the fragment-folding fallback has nothing to fold', async () => {
    const rowsByResource = new Map<unknown, Map<string, Record<string, unknown>>>([
      [credentialResource, new Map()],
      [aiProviderResource, new Map()],
      [aiModelResource, new Map()],
    ]);
    const { database, authenticatedFetch } = createModelRdfDatabase(rowsByResource);
    const store = createXpodAiConnectionsPodStore({
      database: database as never,
      authenticatedFetch,
      podUrl: POD_URL,
      webId: WEB_ID,
    });

    const subscription = await store.createLocalCredential!('openai', {
      offeringId: 'official-subscription',
    }) as { id: string };
    const platform = await store.createApiKeyCredential!('openai', {
      apiKey: 'sk-platform',
      offeringId: 'api-platform',
    }) as { id: string };

    // The subscription offering on its own credential used to become
    // `providers/openai-official-subscription.ttl`; both credentials now name
    // the provider's own document.
    const providerDocument = aiProviderResource.buildId({ id: 'openai' });
    expect(rowsByResource.get(credentialResource)!.get(subscription.id)?.provider).toBe(aiProviderResource.buildIri(POD_URL, { id: providerDocument }));
    expect(rowsByResource.get(credentialResource)!.get(platform.id)?.provider).toBe(aiProviderResource.buildIri(POD_URL, { id: providerDocument }));

    await store.saveDiscoveredModels!('openai', subscription.id, [
      { id: 'gpt-6-astra', displayName: 'GPT-6-Astra' },
    ]);
    await store.saveModelSelection!('openai', [
      { id: 'gpt-6-astra', offeringId: 'official-subscription' },
    ]);

    // The selection stores one reference into the provider's own document, and
    // no phantom offering document is created for it.
    expect(rowsByResource.get(aiProviderResource)!.get(providerDocument)?.hasModel).toEqual([
      aiModelResource.buildIri(POD_URL, { id: aiModelResource.buildId({ id: 'gpt-6-astra', isProvidedBy: providerDocument }) }),
    ]);
    expect([...rowsByResource.get(aiProviderResource)!.keys()]).toEqual([providerDocument]);

    // A freshly written selection therefore lists a plain model id, so the
    // fragment-folding fallback has nothing to fold...
    const selected = (await store.listProviders())
      .find((provider) => provider.id === 'openai')!.selectedModels[0]!;
    expect(selected.id).toBe('gpt-6-astra');
    expect(modelCatalogId(selected)).toBe(selected.id);
    // ...while it stays in place for the old shape the migration still cleans up.
    expect(modelCatalogId({ id: 'openai-official-subscription.ttl#gpt-6-astra' })).toBe('gpt-6-astra');
  });

  it('lists complete Kimi offering metadata and derives offering base URLs', async () => {
    const rows = new Map<string, Record<string, unknown>>();
    const database = {
      init: vi.fn(),
      select: () => ({
        from: () => ({
          execute: async () => [],
        }),
      }),
      insert: () => ({
        values: (value: Record<string, unknown>) => ({
          execute: async () => {
            rows.set(String(value.id), value);
            return [value];
          },
        }),
      }),
    };
    const store = createXpodAiConnectionsPodStore({
      database: database as never,
      podUrl: POD_URL,
      webId: WEB_ID,
    });

    const kimi = (await store.listProviders()).find((provider) => provider.id === 'kimi');

    expect(kimi?.offerings).toEqual([
      expect.objectContaining({
        id: 'subscription-key',
        label: 'Token Plan',
        kind: 'token-plan',
        lifecycle: 'active',
        authModes: ['apiKey'],
        productLabel: 'Kimi Coding',
        runtimeProviderIds: ['kimi'],
        credentialPrefixHints: ['sk-kimi-'],
        consoleUrl: 'https://www.kimi.com/code/console',
        subscriptionUrl: 'https://www.kimi.com/code',
        endpoints: [
          { protocol: 'chatCompletions', baseUrl: 'https://api.kimi.com/coding/v1', region: 'cn', supportsDeveloperMessages: false },
          { protocol: 'anthropic', baseUrl: 'https://api.kimi.com/coding/', region: 'cn' },
        ],
        modelDiscovery: { strategy: 'openaiCompatible', path: '/models', endpointProtocol: 'chatCompletions' },
        quota: { strategy: 'subscription', url: 'https://www.kimi.com/code' },
        usagePolicyUrl: 'https://www.kimi.com/user/agreement',
        region: 'cn',
      }),
      expect.objectContaining({
        id: 'api-platform',
        label: 'API Platform',
        kind: 'api-platform',
        lifecycle: 'active',
        authModes: ['apiKey'],
        productLabel: 'Moonshot AI',
        runtimeProviderIds: ['kimi'],
        credentialPrefixHints: ['sk-'],
        consoleUrl: 'https://platform.moonshot.cn/console/api-keys',
        subscriptionUrl: 'https://platform.moonshot.cn/console/account',
        endpoints: [{ protocol: 'chatCompletions', baseUrl: 'https://api.moonshot.ai/v1', region: 'cn' }],
        modelDiscovery: { strategy: 'openaiCompatible', path: '/models', endpointProtocol: 'chatCompletions' },
        quota: { strategy: 'console', url: 'https://platform.moonshot.cn/console/account' },
        usagePolicyUrl: 'https://platform.moonshot.cn/docs/intro',
        region: 'cn',
      }),
    ]);

    const subscriptionKey = await store.createApiKeyCredential!('kimi', {
      apiKey: 'sk-kimi-subscription',
      label: 'Subscription Key',
      offeringId: 'subscription-key',
    });
    const apiPlatform = await store.createApiKeyCredential!('kimi', {
      apiKey: 'sk-kimi-platform',
      label: 'API Platform',
      offeringId: 'api-platform',
    });

    expect(rows.get(subscriptionKey.id)?.baseUrl).toBe('https://api.kimi.com/coding/v1');
    expect(rows.get(apiPlatform.id)?.baseUrl).toBe('https://api.moonshot.ai/v1');
  });

  it('describes each provider offering with its own endpoint, console, and quota source', async () => {
    const database = {
      init: vi.fn(),
      select: () => ({ from: () => ({ execute: async () => [] }) }),
    };
    const store = createXpodAiConnectionsPodStore({
      database: database as never,
      podUrl: POD_URL,
      webId: WEB_ID,
    });
    const providers = await store.listProviders();

    const openai = providers.find((provider) => provider.id === 'openai');
    expect(openai?.offerings).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: 'official-subscription',
        lifecycle: 'unavailable',
        quota: { strategy: 'subscription', url: 'https://chatgpt.com/codex' },
      }),
      expect.objectContaining({
        id: 'api-platform',
        consoleUrl: 'https://platform.openai.com/api-keys',
        endpoints: expect.arrayContaining([
          expect.objectContaining({ protocol: 'responses', baseUrl: 'https://api.openai.com/v1' }),
        ]),
        quota: { strategy: 'providerApi', url: 'https://platform.openai.com/usage' },
      }),
    ]));

    const anthropic = providers.find((provider) => provider.id === 'anthropic');
    expect(anthropic?.offerings).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: 'official-subscription', lifecycle: 'unavailable' }),
      expect.objectContaining({
        id: 'api-platform',
        consoleUrl: 'https://console.anthropic.com/settings/keys',
        endpoints: [{ protocol: 'anthropic', baseUrl: 'https://api.anthropic.com/v1' }],
        quota: { strategy: 'console', url: 'https://console.anthropic.com/settings/limits' },
      }),
    ]));

    const deepseek = providers.find((provider) => provider.id === 'deepseek');
    expect(deepseek?.offerings).toEqual([
      expect.objectContaining({
        id: 'api-platform',
        consoleUrl: 'https://platform.deepseek.com/api_keys',
        subscriptionUrl: 'https://platform.deepseek.com/usage',
        endpoints: [{ protocol: 'chatCompletions', baseUrl: 'https://api.deepseek.com/v1' }],
        quota: { strategy: 'console', url: 'https://platform.deepseek.com/usage' },
      }),
    ]);

    const bailian = providers.find((provider) => provider.id === 'bailian');
    expect(bailian?.offerings).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: 'pay-as-you-go',
        endpoints: [
          { protocol: 'chatCompletions', baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1', region: 'cn' },
          { protocol: 'anthropic', baseUrl: 'https://dashscope.aliyuncs.com/apps/anthropic', region: 'cn' },
        ],
      }),
      expect.objectContaining({
        id: 'token-plan',
        endpoints: [
          { protocol: 'chatCompletions', baseUrl: 'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1', region: 'cn-beijing' },
          { protocol: 'anthropic', baseUrl: 'https://token-plan.cn-beijing.maas.aliyuncs.com/apps/anthropic', region: 'cn-beijing' },
        ],
      }),
      expect.objectContaining({
        id: 'coding-plan',
        endpoints: [
          { protocol: 'chatCompletions', baseUrl: 'https://coding.dashscope.aliyuncs.com/v1', region: 'cn' },
          { protocol: 'anthropic', baseUrl: 'https://coding.dashscope.aliyuncs.com/apps/anthropic', region: 'cn' },
        ],
      }),
    ]));
  });

  it.each([undefined, null] as const)(
    'rejects credential updates when the Pod returns %s and keeps the persisted row unchanged',
    async (updateResult) => {
      const credentialId = 'credentials.ttl#openai-primary';
      const rows = new Map<string, Record<string, unknown>>([
        [credentialId, {
          id: credentialId,
          provider: aiProviderResource.buildId({ id: 'openai' }),
          service: 'ai',
          authMode: 'apiKey',
          status: 'active',
          accountLabel: 'Primary',
          keyVersion: '2',
          encryptedSecret: JSON.stringify({
            algorithm: 'PLAINTEXT',
            ciphertext: JSON.stringify({ type: 'apiKey', apiKey: 'sk-primary-secret' }),
            webId: WEB_ID,
            credentialIri: credentialResource.buildIri(POD_URL, { id: credentialId }),
            provider: 'openai',
          }),
          metadata: { offeringId: 'api-platform', priority: 10, enabled: true, health: 'healthy' },
        }],
      ]);
      const database = {
        init: vi.fn(),
        select: () => ({
          from: (resource: unknown) => ({
            execute: async () => resource === credentialResource ? [...rows.values()] : [],
          }),
        }),
        findById: vi.fn(async (_resource: unknown, id: string) => rows.get(id) ?? null),
        updateById: vi.fn(async () => updateResult),
      };
      const store = createXpodAiConnectionsPodStore({
        database: database as never,
        podUrl: POD_URL,
        webId: WEB_ID,
      });

      await expect(store.updateProviderCredential!('openai', credentialId, {
        expectedVersion: 2,
        label: 'Renamed',
        enabled: false,
      })).rejects.toThrow('credential_update_failed');

      const provider = (await store.listProviders()).find((item) => item.id === 'openai');
      expect(provider?.credentials).toEqual([
        expect.objectContaining({
          id: credentialId,
          label: 'Primary',
          enabled: true,
          version: 2,
        }),
      ]);
    },
  );

  it('persists OAuth completion as a sibling credential with the current Pod database', async () => {
    const rows = new Map<string, Record<string, unknown>>();
    rows.set('credentials.ttl#kimi-api', {
      id: 'credentials.ttl#kimi-api',
      provider: aiProviderResource.buildId({ id: 'kimi' }),
      service: 'ai',
      authMode: 'apiKey',
      status: 'active',
    });
    const database = {
      init: vi.fn(),
      select: () => ({ from: () => ({ execute: async () => [...rows.values()] }) }),
      findById: vi.fn(async (_resource: unknown, id: string) => rows.get(id) ?? null),
      insert: () => ({
        values: (value: Record<string, unknown>) => ({
          execute: async () => {
            rows.set(String(value.id), value);
            return [value];
          },
        }),
      }),
      updateById: vi.fn(async (_resource: unknown, id: string, patch: Record<string, unknown>) => {
        const current = rows.get(id);
        if (!current) return null;
        const updated = { ...current, ...patch };
        rows.set(id, updated);
        return updated;
      }),
    };
    const store = createXpodAiConnectionsPodStore({
      database: database as never,
      podUrl: POD_URL,
      webId: WEB_ID,
    });

    const saved = await store.saveOAuthCredential!('kimi', {
      accessToken: 'kimi-access-token',
      refreshToken: 'kimi-refresh-token',
      expiresAt: '2026-08-09T08:00:00.000Z',
      scope: 'openid profile',
      accountSubject: 'moonshot-user-1',
      offeringId: 'subscription-key',
      accountId: 'moonshot-account-1',
      accountLabel: 'alice@kimi.example',
    }) as { id: string; authMode: string };

    expect(saved).toMatchObject({ authMode: 'deviceCode' });
    expect(rows.has('credentials.ttl#kimi-api')).toBe(true);
    const stored = rows.get(saved.id)!;
    expect(stored.metadata).toMatchObject({
      offeringId: 'subscription-key',
      authoritativeSubject: 'moonshot-user-1',
      accountId: 'moonshot-account-1',
    });
    expect(stored.accountLabel).toBe('alice@kimi.example');
    const envelope = JSON.parse(String(stored.encryptedSecret));
    expect(JSON.parse(atob(envelope.ciphertext))).toEqual(expect.objectContaining({
      type: 'deviceCodeOAuth',
      accessToken: 'kimi-access-token',
      refreshToken: 'kimi-refresh-token',
    }));

    rows.set(saved.id, {
      ...stored, status: 'disabled', accountLabel: 'My subscription', label: 'My subscription',
      metadata: { ...stored.metadata as object, priority: 7, enabled: false },
      models: ['selected-model'],
    });
    const secondStore = createXpodAiConnectionsPodStore({ database: database as never, podUrl: POD_URL, webId: WEB_ID });
    const identity = { offeringId: 'subscription-key', accountId: 'moonshot-account-1', accountSubject: 'moonshot-user-1' };
    const repeated = await Promise.all([store, secondStore].map((target) => target.saveOAuthCredential!('kimi', {
      ...identity, accessToken: 'replacement-token', accountLabel: 'Changed upstream label',
    })));
    expect(repeated).toEqual([
      expect.objectContaining({ id: saved.id, version: 2, label: 'My subscription', priority: 7, enabled: false }),
      expect.objectContaining({ id: saved.id, version: 3, label: 'My subscription', priority: 7, enabled: false }),
    ]);
    expect(rows.size).toBe(2);
    expect(rows.get(saved.id)).toMatchObject({ status: 'disabled', models: ['selected-model'] });

    // Missing metadata must still permit exact identity matching from the bound secret.
    rows.set(saved.id, { ...rows.get(saved.id)!, metadata: undefined });
    const fromSecret = await store.saveOAuthCredential!('kimi', { ...identity, accessToken: 'secret-matched-token' });
    expect(fromSecret).toMatchObject({ id: saved.id, version: 4, enabled: false });
    expect(rows.size).toBe(2);

    // A shared account id cannot override a conflicting authoritative subject.
    const conflict = await store.saveOAuthCredential!('kimi', {
      ...identity, accountSubject: 'different-subject', accessToken: 'different-token', accountLabel: 'My subscription',
    }) as { id: string };
    expect(conflict.id).not.toBe(saved.id);
    const unidentified = await store.saveOAuthCredential!('kimi', {
      offeringId: 'subscription-key', accessToken: 'unidentified-token', accountLabel: 'My subscription',
    }) as { id: string };
    expect(unidentified.id).not.toBe(saved.id);
    const otherOffering = await store.saveOAuthCredential!('kimi', {
      ...identity, offeringId: 'official-subscription', accessToken: 'other-offering-token',
    }) as { id: string };
    expect(otherOffering.id).not.toBe(saved.id);

    const beforeConcurrentCreate = rows.size;
    const concurrentCreates = await Promise.all([store, secondStore].map((target) => target.saveOAuthCredential!('kimi', {
      offeringId: 'subscription-key', accountId: 'brand-new-account', accessToken: 'new-token',
    }))) as Array<{ id: string }>;
    expect(concurrentCreates[0].id).toBe(concurrentCreates[1].id);
    expect(rows.size).toBe(beforeConcurrentCreate + 1);

    await expect(store.updateOAuthCredential!('kimi', saved.id, 4, {
      accessToken: 'next-access-token',
      refreshToken: 'next-refresh-token',
      expiresAt: '2026-08-09T09:00:00.000Z',
    })).resolves.toMatchObject({ version: 5, authMode: 'deviceCode' });
    await expect(store.updateOAuthCredential!('kimi', saved.id, 1, {
      accessToken: 'stale-access-token',
      refreshToken: 'stale-refresh-token',
    })).rejects.toThrow('credential_version_conflict');
    const refreshedEnvelope = JSON.parse(String(rows.get(saved.id)?.encryptedSecret));
    expect(JSON.parse(atob(refreshedEnvelope.ciphertext))).toEqual(expect.objectContaining({
      accessToken: 'next-access-token',
      refreshToken: 'next-refresh-token',
      accountId: 'moonshot-account-1',
      accountSubject: 'moonshot-user-1',
    }));
  });

  it('roundtrips discovered chat and embedding classes through the installed ORM RDF resource', async () => {
    const { rows, graph, queries, database, authenticatedFetch } = createModelRdfDatabase();
    const store = createXpodAiConnectionsPodStore({ database: database as never, authenticatedFetch, podUrl: POD_URL, webId: WEB_ID });
    await store.saveDiscoveredModels!('openai', 'credentials.ttl#openai-primary', [
      { id: 'gpt-5', modelType: 'chat' },
      { id: 'text-embedding-3-small', modelType: 'embedding' },
    ]);
    expect(rows.get(aiModelResource)?.get('openai.ttl#gpt-5')?.rdfType).toContain(AI_MODEL_CLASS.chat);
    expect(rows.get(aiModelResource)?.get('openai.ttl#text-embedding-3-small')?.rdfType).toContain(AI_MODEL_CLASS.embedding);
    const chatRow = rows.get(aiModelResource)?.get('openai.ttl#gpt-5');
    expect(chatRow).not.toHaveProperty('modelType');
    expect(chatRow?.createdAt).toBeInstanceOf(Date);
    expect(chatRow?.updatedAt).toBeInstanceOf(Date);
    const classTerms = graph.get(aiModelResource.buildIri(POD_URL, { id: 'openai.ttl#gpt-5' }))!.filter(term => term.predicate.value === aiModelResource.columns.rdfType.options.predicate);
    expect(classTerms.map(term => term.object.value)).toEqual(expect.arrayContaining([aiModelResource.getType(), AI_MODEL_CLASS.chat]));
    expect(classTerms.every(term => term.object.termType === 'NamedNode')).toBe(true);
    const scalarInserts = queries.filter(query => query.includes('INSERT DATA') && query.includes('#gpt-5') && query.includes('createdAt'));
    expect(scalarInserts).toHaveLength(1);
    expect(scalarInserts[0]).not.toContain(AI_MODEL_CLASS.chat);
    expect(scalarInserts[0]).not.toContain('\\"https://undefineds.co/ns#AIModel');
    await expect(store.listModels!()).resolves.toEqual(expect.arrayContaining([
      expect.objectContaining({ id: 'gpt-5', modelType: 'chat', capabilities: ['chat'] }),
      expect.objectContaining({ id: 'text-embedding-3-small', modelType: 'embedding', capabilities: ['embedding'] }),
    ]));
  });

  it('preserves known class and independent canonical capabilities when a later discovery omits them', async () => {
    const { rows, database, authenticatedFetch } = createModelRdfDatabase();
    const store = createXpodAiConnectionsPodStore({ database: database as never, authenticatedFetch, podUrl: POD_URL, webId: WEB_ID });
    await store.saveDiscoveredModels!('openai', 'credentials.ttl#openai-primary', [{
      id: 'gpt-5', modelType: 'chat', capabilities: ['vision', AI_MODEL_CAPABILITY.tool_call],
    }]);
    const initial = rows.get(aiModelResource)?.get('openai.ttl#gpt-5');
    expect(initial?.capabilities).toEqual([AI_MODEL_CAPABILITY.vision, AI_MODEL_CAPABILITY.tool_call]);
    await store.saveDiscoveredModels!('openai', 'credentials.ttl#openai-primary', [{ id: 'gpt-5', displayName: 'Updated' }]);
    const updated = rows.get(aiModelResource)?.get('openai.ttl#gpt-5');
    expect(updated?.rdfType).toEqual(initial?.rdfType);
    expect(updated?.capabilities).toEqual(initial?.capabilities);
    await expect(store.listModels!()).resolves.toEqual([expect.objectContaining({
      id: 'gpt-5', displayName: 'Updated', modelType: 'chat', capabilities: expect.arrayContaining(['chat', 'vision', 'tool_call']),
    })]);
  });

  it('replaces an explicitly changed class without dropping independently stored capabilities', async () => {
    const { rows, persist, database, authenticatedFetch } = createModelRdfDatabase();
    const store = createXpodAiConnectionsPodStore({ database: database as never, authenticatedFetch, podUrl: POD_URL, webId: WEB_ID });
    await store.saveDiscoveredModels!('openai', 'credentials.ttl#openai-primary', [{ id: 'change', modelType: 'chat', capabilities: ['vision'] }]);
    const first = rows.get(aiModelResource)!.get('openai.ttl#change')!;
    persist(aiModelResource, { ...first, rdfType: [...first.rdfType as string[], 'https://example.test/AdditionalModel'] });
    await store.saveDiscoveredModels!('openai', 'credentials.ttl#openai-primary', [{ id: 'change', modelType: 'embedding' }]);
    const row = rows.get(aiModelResource)?.get('openai.ttl#change');
    expect(row?.rdfType).toContain(AI_MODEL_CLASS.embedding);
    expect(row?.rdfType).not.toContain(AI_MODEL_CLASS.chat);
    expect(row?.rdfType).toContain('https://example.test/AdditionalModel');
    expect(row?.capabilities).toEqual([AI_MODEL_CAPABILITY.vision]);
    await expect(store.listModels!()).resolves.toEqual([expect.objectContaining({ modelType: 'embedding', capabilities: ['vision', 'embedding'] })]);
  });

  it('adds and reactivates confirmed models from a partial refresh without overwriting other evidence', async () => {
    const { rows, database, authenticatedFetch } = createModelRdfDatabase();
    const store = createXpodAiConnectionsPodStore({ database: database as never, authenticatedFetch, podUrl: POD_URL, webId: WEB_ID });
    const shared = { id: 'shared', displayName: 'Existing label', modelType: 'chat', capabilities: ['vision'] };
    await store.saveDiscoveredModels!('openai', 'credentials.ttl#first', [shared, { id: 'other-account' }, { id: 'returned' }]);
    await store.saveDiscoveredModels!('openai', 'credentials.ttl#first', [shared, { id: 'other-account' }]);
    const records = rows.get(aiModelResource)!;
    expect(records.get('openai.ttl#returned')?.status).toBe('unavailable');

    await store.upsertDiscoveredModels!('openai', 'credentials.ttl#second', [
      { id: 'shared', displayName: 'Account-specific label', modelType: 'embedding', capabilities: ['embedding'] },
      { id: 'new' }, { id: 'returned' },
    ]);
    expect(records.get('openai.ttl#shared')).toMatchObject({
      status: 'active', displayName: 'Existing label', capabilities: [AI_MODEL_CAPABILITY.vision],
      rdfType: expect.arrayContaining([AI_MODEL_CLASS.chat]),
    });
    expect(records.get('openai.ttl#shared')?.rdfType).not.toContain(AI_MODEL_CLASS.embedding);
    expect(records.get('openai.ttl#other-account')?.status).toBe('active');
    expect(records.get('openai.ttl#new')?.status).toBe('active');
    expect(records.get('openai.ttl#returned')?.status).toBe('active');
  });

  it('does not turn missing or unknown discovery types into chat', async () => {
    const { rows, database, authenticatedFetch } = createModelRdfDatabase();
    const store = createXpodAiConnectionsPodStore({ database: database as never, authenticatedFetch, podUrl: POD_URL, webId: WEB_ID });
    await store.saveDiscoveredModels!('openai', 'credentials.ttl#openai-primary', [{ id: 'missing' }, { id: 'unknown', modelType: 'not-a-model-class' }, { id: 'null-type', modelType: null }]);
    for (const row of rows.get(aiModelResource)!.values()) expect(row.rdfType).not.toContain(AI_MODEL_CLASS.chat);
    const models = await store.listModels!() as AiGatewayModel[];
    expect(models).toHaveLength(3);
    expect(models.every(model => model.modelType === undefined && !model.capabilities?.includes('chat'))).toBe(true);
  });

  it('does not invent chat for a base or unknown RDF class while retaining explicit capabilities', async () => {
    const { persist, database, authenticatedFetch } = createModelRdfDatabase();
    persist(aiModelResource, { id: 'openai.ttl#unknown', isProvidedBy: 'openai.ttl', rdfType: [UDFS.AIModel, 'https://example.test/UnknownModel'], capabilities: [AI_MODEL_CAPABILITY.ocr] });
    persist(aiModelResource, { id: 'openai.ttl#base', isProvidedBy: 'openai.ttl', rdfType: [UDFS.AIModel] });
    const store = createXpodAiConnectionsPodStore({ database: database as never, authenticatedFetch, podUrl: POD_URL, webId: WEB_ID });
    const models = await store.listModels!() as AiGatewayModel[];
    expect(models.find(model => model.id === 'unknown')).toMatchObject({ capabilities: ['ocr'] });
    expect(models.every(model => model.modelType === undefined && !model.capabilities?.includes('chat'))).toBe(true);
  });

  it('writes selection links as named nodes without sending an ORM array update or leaving literals', async () => {
    const { persist, database, authenticatedFetch, rows, graph } = createModelRdfDatabase();
    persist(aiProviderResource, { id: 'openai.ttl', displayName: 'OpenAI' });
    persist(aiModelResource, { id: 'openai.ttl#choice', isProvidedBy: 'openai.ttl', rdfType: [aiModelResource.getType(), AI_MODEL_CLASS.chat] });
    const store = createXpodAiConnectionsPodStore({ database: database as never, authenticatedFetch, podUrl: POD_URL, webId: WEB_ID });
    await store.saveModelSelection!('openai', [{ id: 'choice' }]);
    expect(rows.get(aiProviderResource)?.get('openai.ttl')?.hasModel).toEqual([aiModelResource.buildIri(POD_URL, { id: 'openai.ttl#choice' })]);
    expect(database.updateById.mock.calls.some(call => 'hasModel' in call[2])).toBe(false);
    const terms = graph.get(aiProviderResource.buildIri(POD_URL, { id: 'openai.ttl' }))!.filter(term => term.predicate.value === aiProviderResource.columns.hasModel.options.predicate);
    expect(terms).toHaveLength(1);
    expect(terms[0]?.object.termType).toBe('NamedNode');
    expect(rows.get(aiProviderResource)?.get('openai.ttl')?.displayName).toBe('OpenAI');
    await store.saveModelSelection!('openai', []);
    expect(rows.get(aiProviderResource)?.get('openai.ttl')?.hasModel).toBeUndefined();
  });

  it('propagates authenticated URI metadata failure and does not claim discovery persistence', async () => {
    const { database, authenticatedFetch, rows } = createModelRdfDatabase();
    const store = createXpodAiConnectionsPodStore({ database: database as never, authenticatedFetch, podUrl: POD_URL, webId: WEB_ID });
    await store.saveDiscoveredModels!('openai', 'credentials.ttl#key', [{ id: 'previous' }]);
    authenticatedFetch.mockResolvedValueOnce(new Response(null, { status: 503 }));
    await expect(store.saveDiscoveredModels!('openai', 'credentials.ttl#key', [{ id: 'failure', modelType: 'chat' }])).rejects.toThrow('uri_array_persist_failed:503');
    expect(rows.get(aiModelResource)?.get('openai.ttl#previous')?.status).toBe('active');
    expect(rows.get(aiModelResource)?.get('openai.ttl#failure')?.rdfType).toEqual([aiModelResource.getType()]);
    expect((await store.listModels!() as AiGatewayModel[]).find(model => model.id === 'failure')?.capabilities).toBeUndefined();
  });

  it('preserves scalar insert rejection through the public ORM session before URI metadata writes', async () => {
    const { database, authenticatedFetch } = createModelRdfDatabase();
    vi.spyOn(database.session, 'execute').mockRejectedValueOnce(new Error('scalar-insert-rejected'));
    const store = createXpodAiConnectionsPodStore({ database: database as never, authenticatedFetch, podUrl: POD_URL, webId: WEB_ID });
    await expect(store.saveDiscoveredModels!('openai', 'credentials.ttl#key', [{ id: 'failure', modelType: 'chat' }])).rejects.toThrow('scalar-insert-rejected');
    expect(authenticatedFetch).not.toHaveBeenCalled();
  });

  it('persists discovered models and provider selection while retaining missing selected models', async () => {
    const providerId = aiProviderResource.buildId({ id: 'deepseek' });
    const selectedModelId = 'deepseek.ttl#deepseek-reasoner';
    const rowsByResource = new Map<unknown, Map<string, Record<string, unknown>>>([
      [credentialResource, new Map()],
      [aiProviderResource, new Map([
        ['deepseek-api-platform.ttl#this', {
          id: 'deepseek-api-platform.ttl#this',
          displayName: 'DeepSeek API Platform',
        }],
        [providerId, {
          id: providerId,
          displayName: 'DeepSeek',
          hasModel: [selectedModelId],
        }],
      ])],
      [aiModelResource, new Map([[selectedModelId, {
        id: selectedModelId,
        displayName: 'DeepSeek Reasoner',
        isProvidedBy: providerId,
        status: 'active',
      }]])],
    ]);
    const { database, authenticatedFetch } = createModelRdfDatabase(rowsByResource);
    const store = createXpodAiConnectionsPodStore({
      database: database as never,
      authenticatedFetch,
      podUrl: POD_URL,
      webId: WEB_ID,
    });

    await store.saveDiscoveredModels!('deepseek', 'credentials.ttl#deepseek-primary', [
      { id: 'deepseek-chat', displayName: 'DeepSeek Chat' },
    ]);

    await expect(store.listModels!()).resolves.toEqual(expect.arrayContaining([
      expect.objectContaining({ id: 'deepseek-chat', availability: 'available' }),
      // A missing model remains visible as unavailable; no capability is guessed from its id.
      expect.objectContaining({ id: 'deepseek-reasoner', availability: 'unavailable' }),
    ]));

    let provider = (await store.listProviders()).find((item) => item.id === 'deepseek')!;
    expect(provider.selectedModels).toEqual([
      expect.objectContaining({ id: 'deepseek-reasoner', availability: 'unavailable' }),
    ]);

    await store.saveModelSelection!('deepseek', [{ id: 'deepseek-chat' }]);
    provider = (await store.listProviders()).find((item) => item.id === 'deepseek')!;
    expect(provider.selectedModels).toEqual([
      expect.objectContaining({ id: 'deepseek-chat', displayName: 'DeepSeek Chat', availability: 'available' }),
    ]);
    expect(rowsByResource.get(aiProviderResource)?.get(providerId)?.hasModel).toEqual([
      aiModelResource.buildIri(POD_URL, { id: 'deepseek.ttl#deepseek-chat' }),
    ]);
    expect(authenticatedFetch).toHaveBeenCalledWith(
      expect.stringContaining('/settings/providers/deepseek.ttl'),
      expect.objectContaining({
        method: 'PATCH',
        body: expect.stringContaining('https://undefineds.co/ns#hasModel'),
      }),
    );
    const selectionPatch = String(authenticatedFetch.mock.calls.at(-1)?.[1]?.body);
    expect(selectionPatch).toContain('DELETE WHERE');
    expect(selectionPatch).toContain(aiProviderResource.columns.hasModel.options.predicate);
    expect(selectionPatch).toContain('INSERT DATA');
    expect(selectionPatch).toContain('deepseek-chat');
    expect(selectionPatch).not.toContain(aiProviderResource.columns.displayName.options.predicate);
    expect(rowsByResource.get(aiProviderResource)?.get(providerId)?.displayName).toBe('DeepSeek');

    await store.saveModelSelection!('deepseek', [
      { id: 'stale-upstream-id', resourceId: 'deepseek.ttl#deepseek-chat' },
    ]);
    expect(rowsByResource.get(aiProviderResource)?.get(providerId)?.hasModel).toEqual([
      aiModelResource.buildIri(POD_URL, { id: 'deepseek.ttl#deepseek-chat' }),
    ]);

    // A selection pinned before the storage model moved a provider's model
    // documents still names the older document. It is carried over to where the
    // model lives now, instead of failing the write and stranding every other
    // model in the selection.
    await store.saveModelSelection!('deepseek', [
      { id: 'deepseek-chat', resourceId: 'deepseek-official-subscription.ttl#deepseek-chat' },
    ]);
    expect(rowsByResource.get(aiProviderResource)?.get(providerId)?.hasModel).toEqual([
      aiModelResource.buildIri(POD_URL, { id: 'deepseek.ttl#deepseek-chat' }),
    ]);

    await expect(store.saveModelSelection!('deepseek', [
      { id: 'foreign-model', resourceId: 'kimi-subscription-key.ttl#foreign-model' },
    ])).rejects.toThrow('invalid_model_selection_resource');
  });

  it('uses credential IRIs from gateway model discovery when updating offering-scoped catalogs', async () => {
    const productProviderId = aiProviderResource.buildId({ id: 'openai' });
    const offeringProviderId = aiProviderResource.buildId({ id: 'openai-api-platform.ttl#this' });
    const credentialId = credentialResource.buildId({ id: 'openai-primary' });
    const selectedModelId = 'openai.ttl#fixture-gpt-acceptance';
    const offeringModelId = 'openai-api-platform.ttl#fixture-gpt-acceptance';
    const rowsByResource = new Map<unknown, Map<string, Record<string, unknown>>>([
      [credentialResource, new Map([[credentialId, {
        id: credentialId,
        provider: productProviderId,
        service: 'ai',
        authMode: 'apiKey',
        status: 'active',
        metadata: { offeringId: 'api-platform', priority: 10, enabled: true },
      }]])],
      [aiProviderResource, new Map([
        [productProviderId, { id: productProviderId, displayName: 'OpenAI', hasModel: [selectedModelId] }],
        [offeringProviderId, { id: offeringProviderId, displayName: 'OpenAI API Platform' }],
      ])],
      [aiModelResource, new Map([[offeringModelId, {
        id: offeringModelId,
        displayName: 'Fixture GPT Acceptance',
        isProvidedBy: offeringProviderId,
        status: 'active',
      }]])],
    ]);
    const { database, authenticatedFetch } = createModelRdfDatabase(rowsByResource);
    const store = createXpodAiConnectionsPodStore({
      database: database as never,
      authenticatedFetch,
      podUrl: POD_URL,
      webId: WEB_ID,
    });

    await store.saveDiscoveredModels!(
      'openai',
      credentialResource.buildIri(POD_URL, { id: credentialId }),
      [],
    );

    expect(rowsByResource.get(aiModelResource)?.get(offeringModelId)?.status).toBe('unavailable');
    const provider = (await store.listProviders()).find((item) => item.id === 'openai')!;
    expect(provider.selectedModels).toEqual([
      expect.objectContaining({ id: 'fixture-gpt-acceptance', availability: 'unavailable' }),
    ]);
  });

  it('stores a provider’s models in one document whatever offering discovered them', async () => {
    const productProviderId = aiProviderResource.buildId({ id: 'bailian' });
    const paygCredentialId = credentialResource.buildId({ id: 'bailian-payg' });
    const tokenCredentialId = credentialResource.buildId({ id: 'bailian-token-personal' });
    const rowsByResource = new Map<unknown, Map<string, Record<string, unknown>>>([
      [credentialResource, new Map([
        [paygCredentialId, {
          id: paygCredentialId,
          provider: productProviderId,
          service: 'ai',
          authMode: 'apiKey',
          status: 'active',
          accountLabel: 'Pay as you go',
          metadata: { offeringId: 'pay-as-you-go', enabled: true },
        }],
        [tokenCredentialId, {
          id: tokenCredentialId,
          provider: productProviderId,
          service: 'ai',
          authMode: 'apiKey',
          status: 'active',
          accountLabel: 'Token Plan Personal',
          metadata: { offeringId: 'token-plan-personal', enabled: true },
        }],
      ])],
      [aiProviderResource, new Map([[productProviderId, {
        id: productProviderId,
        displayName: '百炼',
      }]])],
      [aiModelResource, new Map()],
    ]);
    const { database, authenticatedFetch } = createModelRdfDatabase(rowsByResource);
    const store = createXpodAiConnectionsPodStore({
      database: database as never,
      authenticatedFetch,
      podUrl: POD_URL,
      webId: WEB_ID,
    });

    await store.saveDiscoveredModels!("bailian", paygCredentialId, [
      { id: 'qwen-same', displayName: 'Qwen Pay as You Go' },
    ]);
    await store.saveDiscoveredModels!("bailian", tokenCredentialId, [
      { id: 'qwen-same', displayName: 'Qwen Token Plan Personal' },
    ]);

    // One provider document holds the provider's models: the same upstream id
    // discovered through two offerings is one row, not one row per offering, and
    // no `providers/bailian-<offering>.ttl` document appears.
    const persistedModels = [...rowsByResource.get(aiModelResource)!.values()];
    expect(persistedModels).toHaveLength(1);
    expect(persistedModels[0]).toMatchObject({
      id: aiModelResource.buildId({ id: 'qwen-same', isProvidedBy: productProviderId }),
      isProvidedBy: aiProviderResource.buildIri(POD_URL, { id: productProviderId }),
    });
    expect([...rowsByResource.get(aiProviderResource)!.keys()]).toEqual([productProviderId]);

    const reloadedStore = createXpodAiConnectionsPodStore({
      database: database as never,
      authenticatedFetch,
      podUrl: POD_URL,
      webId: WEB_ID,
    });
    await expect(reloadedStore.listModels!()).resolves.toEqual([
      expect.objectContaining({
        id: 'qwen-same',
        provider: 'bailian',
        resourceId: aiModelResource.buildId({ id: 'qwen-same', isProvidedBy: productProviderId }),
      }),
    ]);

    await reloadedStore.saveModelSelection!('bailian', [
      { id: 'qwen-same', offeringId: 'pay-as-you-go' },
      { id: 'qwen-same', offeringId: 'token-plan' },
    ]);
    // Two offerings picking the same upstream model are one provider reference,
    // not a real entry plus a dangling twin.
    expect(rowsByResource.get(aiProviderResource)?.get(productProviderId)?.hasModel).toEqual([
      aiModelResource.buildIri(POD_URL, { id: aiModelResource.buildId({ id: 'qwen-same', isProvidedBy: productProviderId }) }),
    ]);
    const bailian = (await reloadedStore.listProviders()).find((provider) => provider.id === 'bailian');
    expect(bailian?.selectedModels).toEqual([
      expect.objectContaining({
        id: 'qwen-same',
        resourceId: aiModelResource.buildId({ id: 'qwen-same', isProvidedBy: productProviderId }),
        availability: 'available',
      }),
    ]);
  });
  it('names the document each table lives in, and never a row, as its live-update topic', () => {
    const store = createXpodAiConnectionsPodStore({
      database: {
        init: vi.fn(),
        select: () => ({ from: () => ({ execute: async () => [] }) }),
      } as never,
      podUrl: POD_URL,
      webId: WEB_ID,
    });

    // A table is one document: the credentials table, and one document per
    // provider holding that provider's row plus its model rows.
    expect(store.credentialsTableDocument!()).toBe(`${POD_URL}settings/credentials.ttl`);
    expect(store.providerTableDocument!('openai')).toBe(`${POD_URL}settings/providers/openai.ttl`);

    // A user-defined provider instance owns its own document, so the instance -
    // not the provider id - selects the topic, and the row fragment is dropped.
    const customDocument = store.providerTableDocument!('custom', 'credentials.ttl#custom-one');
    expect(customDocument.startsWith(`${POD_URL}settings/providers/custom-instance-`)).toBe(true);
    expect(customDocument.endsWith('.ttl')).toBe(true);
    expect(customDocument).not.toContain('#');
  });
});

it('lists the declared Go target for a legacy row without switching it, and keeps ordinary offerings unchanged', async () => {
  const id = 'credentials.ttl#custom-legacy';
  const row = { id, provider: 'providers/custom-legacy.ttl#this', service: 'ai', authMode: 'apiKey', status: 'active', keyVersion: '2', offeringId: 'openai-compatible', accountLabel: 'Legacy', encryptedSecret: 'opaque-legacy', baseUrl: 'https://gateway.example/v1', metadata: { offeringId: 'openai-compatible', enabled: true, health: 'healthy', priority: 7 } };
  const database = { init: vi.fn(), select: () => ({ from: (resource: unknown) => ({ execute: async () => resource === credentialResource ? [row] : [] }) }) };
  const store = createXpodAiConnectionsPodStore({ database: database as never, podUrl: POD_URL, webId: WEB_ID });
  const custom = (await store.listProviders()).find((provider) => provider.id === 'custom')!;
  expect(custom.credentials).toEqual([expect.objectContaining({ id, offeringId: 'openai-compatible', baseUrl: row.baseUrl })]);
  expect(custom.offerings.map((offering) => offering.id)).toEqual(['openai-compatible', 'opencode-go']);
  // The declared target is catalog content; nothing is switched by reading it.
  expect(custom.credentials[0]?.offeringId).toBe('openai-compatible');
  expect(custom.offerings.find((offering) => offering.id === 'opencode-go')).toMatchObject({
    label: 'OpenCode Go',
    endpoints: [{ protocol: 'chatCompletions', baseUrl: 'https://opencode.ai/inference/go/openai/v1' }],
    quota: { strategy: 'subscription', url: 'https://opencode.ai/console/go' },
  });
  // Anthropic Compatible publishes no Go transition, so it never appears for
  // that connection and is not a migration source.
  expect(canChangeCredentialOffering('custom', 'anthropic-compatible', 'opencode-go')).toBe(false);
});

it('switches an owned compatible credential to Go without rewriting its secret or model rows', async () => {
  const id = 'credentials.ttl#custom-kept';
  const original = { id, provider: 'providers/custom-kept.ttl#this', service: 'ai', authMode: 'apiKey', status: 'active', keyVersion: '4', offeringId: 'openai-compatible', accountLabel: 'Kept', encryptedSecret: 'opaque-secret-preserved', baseUrl: 'https://opencode.ai/inference/go/openai/v1', metadata: { offeringId: 'openai-compatible', enabled: true, health: 'healthy', priority: 7 } };
  let row = { ...original };
  const database = { init: vi.fn(), findById: vi.fn(async () => row), updateById: vi.fn(async (_table, _id, patch) => (row = { ...row, ...patch })) };
  const store = createXpodAiConnectionsPodStore({ database: database as never, podUrl: POD_URL, webId: WEB_ID });
  const updated = await store.updateProviderCredential!('custom', id, { expectedVersion: 4, offeringId: 'opencode-go' });
  expect(updated).toMatchObject({ id, offeringId: 'opencode-go', version: 5, baseUrl: original.baseUrl, priority: 7 });
  expect(row.encryptedSecret).toBe(original.encryptedSecret);
  expect(database.updateById).toHaveBeenCalledTimes(1);
  expect(database.updateById.mock.calls[0][0]).toBe(credentialResource);
  await expect(store.updateProviderCredential!('custom', id, { expectedVersion: 4, offeringId: 'opencode-go' })).rejects.toThrow('credential_version_conflict');
  await expect(store.updateProviderCredential!('custom', id, { expectedVersion: 5, offeringId: 'anthropic-compatible' })).rejects.toThrow('invalid_credential_offering');
  expect(database.updateById).toHaveBeenCalledTimes(1);
});

it('refuses to relabel a connection whose endpoint is not the Go authority', async () => {
  const id = 'credentials.ttl#custom-elsewhere';
  const original = { id, provider: 'providers/custom-elsewhere.ttl#this', service: 'ai', authMode: 'apiKey', status: 'active', keyVersion: '2', offeringId: 'openai-compatible', accountLabel: 'Elsewhere', encryptedSecret: 'opaque-secret-preserved', baseUrl: 'https://gateway.example/v1', metadata: { offeringId: 'openai-compatible', enabled: true, health: 'healthy', priority: 5 } };
  let row = { ...original };
  const database = { init: vi.fn(), findById: vi.fn(async () => row), updateById: vi.fn(async (_table, _id, patch) => (row = { ...row, ...patch })) };
  const store = createXpodAiConnectionsPodStore({ database: database as never, podUrl: POD_URL, webId: WEB_ID });

  // The Go target stays listed so the dialog can offer it, but selecting it does not
  // rewrite a key that currently addresses a different authority.
  await expect(store.updateProviderCredential!('custom', id, { expectedVersion: 2, offeringId: 'opencode-go' }))
    .rejects.toThrow('invalid_credential_offering_endpoint');
  expect(database.updateById).not.toHaveBeenCalled();
  expect(row.offeringId).toBe('openai-compatible');
  expect(row.encryptedSecret).toBe(original.encryptedSecret);

  // A different authority in the same edit is still refused: the migration may only
  // adopt the endpoint it names, never redirect the stored key somewhere else.
  await expect(store.updateProviderCredential!('custom', id, {
    expectedVersion: 2, offeringId: 'opencode-go', baseUrl: 'https://elsewhere.example/v1',
  })).rejects.toThrow('invalid_credential_offering_endpoint');
  expect(database.updateById).not.toHaveBeenCalled();

  // Naming the declared endpoint explicitly is the intended path, and it preserves
  // the secret while adopting that endpoint.
  const migrated = await store.updateProviderCredential!('custom', id, {
    expectedVersion: 2, offeringId: 'opencode-go', baseUrl: 'https://opencode.ai/inference/go/openai/v1',
  });
  expect(migrated).toMatchObject({
    id, offeringId: 'opencode-go', version: 3, baseUrl: 'https://opencode.ai/inference/go/openai/v1',
  });
  expect(row.encryptedSecret).toBe(original.encryptedSecret);
});
