import { DataFactory } from 'n3';
import { describe, expect, it, vi } from 'vitest';
import { createApiContainer, type ApiContainerConfig } from '../../../src/api/container';
import {
  createApiRdfEngine,
  createApiRdfSearchIndexingService,
  createApiRunContextRetriever,
} from '../../../src/api/container/rdf';
import { RdfRunContextRetriever } from '../../../src/api/runs/RdfRunContextRetriever';
import { AgentRuntimeRegistry } from '../../../src/api/runs/AgentRuntimeRegistry';
import { CloudComputeMeter } from '../../../src/api/runs/CloudComputeMeter';
import { PiAgentRuntimeDriver } from '../../../src/api/runs/PiAgentRuntimeDriver';
import { RdfSearchIndexingService } from '../../../src/api/service/RdfSearchIndexingService';
import { RdfSearchReconciliationRepository } from '../../../src/search/RdfSearchReconciliationRepository';
import type { RunContextRetrievalInput } from '../../../src/api/runs/RunExecutionBackend';
import {
  PostgresRdfEngine,
  SolidRdfEngine,
  type RdfEngineLike,
  type RdfQuery,
  type RdfQueryResult,
} from '../../../src/storage/rdf';

const { literal, namedNode } = DataFactory;

function baseConfig(overrides: Partial<ApiContainerConfig> = {}): ApiContainerConfig {
  return {
    edition: 'cloud',
    port: 3001,
    host: '127.0.0.1',
    authMode: 'acp',
    databaseUrl: 'sqlite::memory:',
    corsOrigins: ['*'],
    cssTokenEndpoint: 'http://localhost/.oidc/token',
    ...overrides,
  };
}

function withoutLocalQleverRuntimeOverride<T>(run: () => T): T {
  const previous = process.env.XPOD_QLEVER_LOCAL_RUNTIME_COMMAND;
  delete process.env.XPOD_QLEVER_LOCAL_RUNTIME_COMMAND;
  try {
    return run();
  } finally {
    if (previous === undefined) {
      delete process.env.XPOD_QLEVER_LOCAL_RUNTIME_COMMAND;
    } else {
      process.env.XPOD_QLEVER_LOCAL_RUNTIME_COMMAND = previous;
    }
  }
}

describe('API RDF container services', () => {
  it('wires one PG-backed Run context retriever into inline Chat and Task execution', async() => {
    const container = createApiContainer(baseConfig({
      sparqlEndpoint: 'postgres://user:pass@localhost:5432/xpod',
      solidBaseUrl: 'https://pod.example/',
      solidRootFilePath: '/runtime/pods',
    }));

    try {
      const retriever = container.resolve('runContextRetriever');
      const indexingService = container.resolve('rdfSearchIndexingService');
      const reconciliationRepository = container.resolve('rdfSearchReconciliationRepository');
      expect(retriever).toBeInstanceOf(RdfRunContextRetriever);
      expect(indexingService).toBeInstanceOf(RdfSearchIndexingService);
      expect(reconciliationRepository).toBeInstanceOf(RdfSearchReconciliationRepository);
      expect(() => container.resolve('rdfSearchPodEmbeddingConfigResolver' as any)).toThrow();

      const backend = container.resolve('runExecutionBackend') as any;
      const chatKitService = container.resolve('chatKitService') as any;
      const taskService = container.resolve('taskService') as any;

      expect(backend.managedRunWorker).toBeUndefined();
      expect(backend.agentRunFunction).toBeUndefined();
      expect(chatKitService.runStateCenter.contextRetriever).toBe(retriever);
      expect(taskService.materializer.contextRetriever).toBe(retriever);
      // On Cloud the backend's runtime driver is the compute meter around the
      // registry; the Pi driver is the built-in executor the registry delegates to.
      // Its captured options are the product wiring, so the workspace and Pod
      // identity must survive both layers.
      expect(backend.runtimeDriver).toBeInstanceOf(CloudComputeMeter);
      const registry = (backend.runtimeDriver as unknown as { inner: AgentRuntimeRegistry }).inner;
      expect(registry).toBeInstanceOf(AgentRuntimeRegistry);
      const piDriver = (registry as unknown as { pi: PiAgentRuntimeDriver }).pi;
      expect(piDriver).toBeInstanceOf(PiAgentRuntimeDriver);
      const driverOptions = (piDriver as unknown as { options: Record<string, unknown> }).options;
      expect(driverOptions.podWorkspaceMapping).toEqual({ baseUrl: 'https://pod.example/', rootFilePath: '/runtime/pods' });
      expect(driverOptions.podAccess).toBe(container.resolve('ownerPodAccess'));
      expect(driverOptions.sandboxNetwork).toBe('gateway-only');
      // The CSS commit enqueues derived indexing. The PI run must not
      // perform provider calls through the old inline SolidFS hook.
      expect(driverOptions.rdfSearchIndexingService).toBeUndefined();
      expect(driverOptions.rdfSearchReconciliationRepository).toBeUndefined();
    } finally {
      await container.resolve('rdfEngine')?.close?.();
    }
  });

  it('uses Local SQLite regardless of a stale PostgreSQL endpoint and keeps Cloud on PostgreSQL', async () => {
    const localContainer = createApiContainer(baseConfig({
      edition: 'local',
      rdfIndexPath: ':memory:',
      sparqlEndpoint: 'postgres://user:pass@localhost:5432/xpod',
    }));
    const cloudContainer = createApiContainer(baseConfig({
      edition: 'cloud',
      sparqlEndpoint: 'postgres://user:pass@localhost:5432/xpod',
    }));
    try {
      expect(localContainer.resolve('rdfEngine')).toBeInstanceOf(SolidRdfEngine);
      expect(localContainer.resolve('runContextRetriever')).toBeInstanceOf(RdfRunContextRetriever);
      expect(localContainer.resolve('rdfSearchIndexingService')).toBeInstanceOf(RdfSearchIndexingService);
      expect(cloudContainer.resolve('rdfEngine')).toBeInstanceOf(PostgresRdfEngine);
      expect(cloudContainer.resolve('runContextRetriever')).toBeInstanceOf(RdfRunContextRetriever);
      expect(cloudContainer.resolve('rdfSearchIndexingService')).toBeInstanceOf(RdfSearchIndexingService);
    } finally {
      await localContainer.resolve('rdfEngine')?.close?.();
      await cloudContainer.resolve('rdfEngine')?.close?.();
    }
  });

  it('configures local SQLite RDF facts, FTS, and VEC without owning QLever', () => {
    const engine = withoutLocalQleverRuntimeOverride(() => createApiRdfEngine(baseConfig({
      edition: 'local',
      rdfIndexPath: ':memory:',
      sparqlEndpoint: 'sqlite:/must-not-be-used.sqlite',
    })));

    expect(engine).toBeInstanceOf(SolidRdfEngine);
    expect(engine?.sparqlQuery).toBeUndefined();
    expect((engine as SolidRdfEngine).index).toBeDefined();
    expect((engine as SolidRdfEngine).textIndex).toBeDefined();
    expect((engine as SolidRdfEngine).vectorIndex).toBeDefined();

    expect((engine as any).nativeSparqlClient).toBeUndefined();
  });

  it('opens and queries local facts and text without a QLever process', async () => {
    const engine = createApiRdfEngine(baseConfig({ edition: 'local', rdfIndexPath: ':memory:' })) as SolidRdfEngine;
    const source = 'https://pod.example/alice/notes.md';
    try {
      await engine.open();
      engine.put(DataFactory.quad(namedNode(source), namedNode('urn:title'), literal('runtime approvals')));
      const result = engine.query({ patterns: [{ subject: { variable: 'source' }, predicate: namedNode('urn:title'), object: literal('runtime approvals') }], select: ['source'] });
      expect(result.bindings).toHaveLength(1);
      engine.indexTextSource({ source, workspace: 'https://pod.example/alice/', localPath: 'notes.md', contentType: 'text/markdown' }, 'runtime approvals');
      expect(engine.searchText({ query: 'runtime approvals' })).toMatchObject([{ source }]);
      expect(engine.listTextSourceChunks(source).length).toBeGreaterThan(0);
    } finally {
      await engine.close();
    }
  });

  it('uses the public PostgreSQL RDF engine for Cloud without native QLever', () => {
    const engine = createApiRdfEngine(baseConfig({
      edition: 'cloud',
      sparqlEndpoint: 'postgres://user:pass@localhost:5432/xpod',
    }));

    expect(engine).toBeInstanceOf(PostgresRdfEngine);
    expect(engine?.sparqlQuery).toBeUndefined();
    expect((engine as any).pgOptions.rdfAccelerationProfile).toBe('pg-hot-operators');
    expect((engine as any).pgOptions.nativeSparqlEnabled).toBeUndefined();
    expect((engine as any).textIndex.options.textSearchBackend).toBe('pg-native-fts');
    expect((engine as any).vectorIndex.options.backend).toBe('component');
  });

  it('does not expose a native QLever feature toggle in the API config', async () => {
    const cloudEngine = createApiRdfEngine(baseConfig({
      sparqlEndpoint: 'postgres://user:pass@localhost:5432/xpod',
    } as Partial<ApiContainerConfig> & { rdfNativeSparqlEnabled: false }));

    try {
      expect(cloudEngine?.sparqlQuery).toBeUndefined();
      expect((cloudEngine as any).pgOptions).not.toHaveProperty('nativeSparqlEnabled');
      expect((cloudEngine as any).pgOptions).not.toHaveProperty('nativeSparqlRequired');
    } finally {
      await cloudEngine?.close?.();
    }
  });

  it('preserves the embedding service receiver when the RDF index writes vectors', async () => {
    const indexVectorSource = vi.fn(async () => {});
    const embeddingService = {
      vector: [0.1, 0.2, 0.3],
      async embedBatch() {
        return [this.vector];
      },
    };
    const service = createApiRdfSearchIndexingService(
      { indexVectorSource } as unknown as RdfEngineLike,
      { embeddingService },
    );

    expect(service).toBeInstanceOf(RdfSearchIndexingService);
    const source = {
      source: 'https://pod.example/alice/notes.md',
      workspace: 'https://pod.example/alice/',
      contentType: 'text/markdown',
    };
    await expect(service?.indexVectorSource({
      source,
      text: 'Runtime approvals should be searchable.',
      embeddingConfig: {
        providerId: 'openai',
        baseUrl: 'https://api.openai.com/v1',
        apiKey: 'fixture-index-key',
        credentialId: 'fixture-index-connection',
        embeddingModel: 'text-embedding-3-small',
      },
    })).resolves.toMatchObject({ status: 'indexed' });
    expect(indexVectorSource).toHaveBeenCalledTimes(1);
    expect(indexVectorSource).toHaveBeenCalledWith(
      expect.objectContaining(source),
      [expect.objectContaining({ embedding: embeddingService.vector })],
    );
  });

  it('adds vector retrieval to product Run context only with caller-owned client credentials', async () => {
    const queryMock = vi.fn(async (query: RdfQuery) => queryResult([
      query.vectorSearch ? {
        source: namedNode('file://localhost/workspace/notes.md'),
        textContent: literal('Runtime approvals'),
        textScore: literal('0.8'),
        vectorContent: literal('Runtime approval vector match'),
        vectorScore: literal('0.9'),
        fusionScore: literal('0.845'),
      } : {
        source: namedNode('file://localhost/workspace/notes.md'),
        textContent: literal('Runtime approvals'),
        textScore: literal('0.8'),
      },
    ]));
    const embed = vi.fn(async function (this: { vector: number[] }) {
      return this.vector;
    });
    const embeddingService = { vector: [0.1, 0.2, 0.3], embed };
    const credentialIri = 'https://pod.example/alice/settings/credentials.ttl#cred-1';
    const foregroundSignal = new AbortController().signal;
    const reserveEmbedding = vi.fn();
    const runInteractiveEmbedding = async <T>(scope: unknown, run: (signal: AbortSignal) => Promise<T>) => {
      reserveEmbedding(scope);
      return run(foregroundSignal);
    };
    const getAiConfig = vi.fn(async () => ({
      providerId: 'openai',
      baseUrl: 'https://api.openai.com/v1',
      apiKey: 'sk-test',
      credentialId: 'cred-1',
      credentialIri,
      embeddingModel: 'text-embedding-3-small',
      embeddingModelVersion: '2026-08-13T08:00:00.000Z',
    }));
    const retriever = createApiRunContextRetriever(
      { query: queryMock } as unknown as RdfEngineLike,
      { chatKitStore: { getAiConfig }, embeddingService, gateway: { runInteractiveEmbedding } },
    );

    const result = await retriever?.retrieve(runContextInput());
    const query = queryMock.mock.calls[0][0];

    expect(getAiConfig).not.toHaveBeenCalled();
    expect(embed).not.toHaveBeenCalled();
    expect(reserveEmbedding).not.toHaveBeenCalled();
    expect(query.textSearch).toHaveLength(1);
    expect(query.vectorSearch).toBeUndefined();
    expect(result?.items[0]).toMatchObject({
      source: 'file://localhost/workspace/notes.md',
      score: 0.8,
      metadata: {
        textScore: 0.8,
      },
    });

    await retriever?.retrieve(runContextInput({
      auth: clientCredentialsAuth(),
    }));
    const vectorQuery = queryMock.mock.calls[1][0];

    expect(getAiConfig).toHaveBeenCalledWith(expect.objectContaining({
      userId: clientCredentialsAuth().webId,
      auth: clientCredentialsAuth(),
    }));
    expect(reserveEmbedding).toHaveBeenCalledWith({
      webId: clientCredentialsAuth().webId,
      provider: 'openai',
      credentialIri,
    });
    expect(embed).toHaveBeenCalledWith('runtime approvals', {
      provider: 'openai',
      apiKey: 'sk-test',
      baseUrl: 'https://api.openai.com/v1',
      proxyUrl: undefined,
    }, 'text-embedding-3-small', foregroundSignal);
    expect(vectorQuery.vectorSearch).toEqual([expect.objectContaining({
      embedding: [0.1, 0.2, 0.3],
      vectorProvider: 'openai',
      vectorModel: 'text-embedding-3-small',
      vectorModelVersion: '2026-08-13T08:00:00.000Z',
      vectorInputKind: 'semantic',
      vectorProjectionPolicyVersion: 'rdf-vector-projection-v1',
    })]);
  });

  it('keeps browser DPoP product Run context retrieval text-only', async () => {
    const queryMock = vi.fn(async (_query: RdfQuery) => queryResult([]));
    const embed = vi.fn(async () => [0.1, 0.2, 0.3]);
    const getAiConfig = vi.fn(async () => ({
      providerId: 'openai',
      baseUrl: 'https://api.openai.com/v1',
      apiKey: 'sk-test',
      credentialId: 'cred-1',
      embeddingModel: 'text-embedding-3-small',
    }));
    const retriever = createApiRunContextRetriever(
      { query: queryMock } as unknown as RdfEngineLike,
      { chatKitStore: { getAiConfig }, embeddingService: { embed } },
    );

    await retriever?.retrieve(runContextInput({
      auth: {
        type: 'solid',
        webId: 'https://id.example/alice#me',
        accessToken: 'browser-access-token',
        tokenType: 'DPoP',
        dpopProof: 'browser-proof',
      },
    }));
    const query = queryMock.mock.calls[0][0];

    expect(getAiConfig).not.toHaveBeenCalled();
    expect(embed).not.toHaveBeenCalled();
    expect(query.textSearch).toHaveLength(1);
    expect(query.vectorSearch).toBeUndefined();
  });

  it('keeps the product Run context path text-only when Pod embedding config is absent', async () => {
    const queryMock = vi.fn(async (_query: RdfQuery) => queryResult([
      {
        source: namedNode('file://localhost/workspace/notes.md'),
        textContent: literal('Runtime approvals'),
        textScore: literal('0.8'),
      },
    ]));
    const embed = vi.fn(async () => [0.1, 0.2, 0.3]);
    const getAiConfig = vi.fn(async () => ({
      providerId: 'openai',
      baseUrl: 'https://api.openai.com/v1',
      apiKey: 'sk-test',
      credentialId: 'cred-1',
    }));
    const retriever = createApiRunContextRetriever(
      { query: queryMock } as unknown as RdfEngineLike,
      { chatKitStore: { getAiConfig }, embeddingService: { embed } },
    );

    await retriever?.retrieve(runContextInput({
      auth: clientCredentialsAuth(),
    }));
    const query = queryMock.mock.calls[0][0];

    expect(getAiConfig).toHaveBeenCalledTimes(1);
    expect(embed).not.toHaveBeenCalled();
    expect(query.textSearch).toHaveLength(1);
    expect(query.vectorSearch).toBeUndefined();
  });

  it('uses a stable vector profile when the Pod model has no explicit version', async () => {
    const queryMock = vi.fn(async (_query: RdfQuery) => queryResult([]));
    const retriever = createApiRunContextRetriever(
      { query: queryMock } as unknown as RdfEngineLike,
      {
        chatKitStore: {
          getAiConfig: vi.fn(async () => ({
            providerId: 'openai',
            baseUrl: 'https://api.openai.com/v1',
            apiKey: 'sk-test',
            credentialId: 'cred-1',
            embeddingModel: 'text-embedding-3-small',
          })),
        },
        embeddingService: { embed: vi.fn(async () => [0.1, 0.2]) },
      },
    );

    await retriever?.retrieve(runContextInput({
      auth: clientCredentialsAuth(),
    }));

    expect(queryMock.mock.calls[0][0].vectorSearch).toEqual([
      expect.objectContaining({ vectorModelVersion: 'unversioned' }),
    ]);
  });

  it('passes request RDF access scope into product Run context retrieval', async () => {
    const queryMock = vi.fn(async (_query: RdfQuery) => queryResult([]));
    const retriever = createApiRunContextRetriever(
      { query: queryMock } as unknown as RdfEngineLike,
    );

    await retriever?.retrieve(runContextInput({
      workspace: 'https://pod.example/alice/.data/',
      rdfAccessScope: {
        basePath: 'https://pod.example/alice/.data/',
        mode: 'read',
        principal: 'https://id.example/alice/profile/card#me',
        allowedGraphUrls: ['https://pod.example/alice/.data/public/notes.md'],
        deniedGraphUrls: ['https://pod.example/alice/.data/private/secret.md'],
        version: 'acr-v4',
      },
    }));
    const query = queryMock.mock.calls[0][0];

    expect(query.textSearch?.[0].scope).toEqual(expect.objectContaining({
      workspace: 'https://pod.example/alice/.data/',
      sourcePrefix: 'https://pod.example/alice/.data/',
      allowedSources: ['https://pod.example/alice/.data/public/notes.md'],
      deniedSources: ['https://pod.example/alice/.data/private/secret.md'],
    }));
    expect(query.cache?.scope).toEqual(expect.objectContaining({
      principal: 'https://id.example/alice/profile/card#me',
      permissionVersion: 'acr-v4',
    }));
  });
});

function runContextInput(options: {
  workspace?: string;
  rdfAccessScope?: Record<string, unknown>;
  auth?: Record<string, unknown>;
} = {}): RunContextRetrievalInput {
  return {
    runId: 'chat/default/2026/06/09/runs.ttl#run_product_context',
    threadId: 'chat/default/index.ttl#thread_product_context',
    prompt: 'runtime approvals',
    conversation: [],
    config: {
      workspace: options.workspace ?? 'file://localhost/workspace',
      runner: { type: 'codex', protocol: 'acp' },
    },
    context: {
      userId: 'alice',
      ...(options.auth ? { auth: options.auth } : {}),
      ...(options.rdfAccessScope ? { rdfAccessScope: options.rdfAccessScope } : {}),
    },
  };
}

function clientCredentialsAuth(): Record<string, unknown> {
  return {
    type: 'solid',
    webId: 'https://id.example/alice#me',
    clientId: 'solid-client-id',
    clientSecret: 'solid-client-secret',
    viaApiKey: true,
    oidcIssuer: 'https://pod.example/',
  };
}

function queryResult(bindings: RdfQueryResult['bindings']): RdfQueryResult {
  return {
    bindings,
    metrics: {
      engine: 'postgres-rdf',
      plan: ['PostgresFactsScan', 'TextSearch(query:runtime approvals)'],
      scannedRows: bindings.length,
      joinedRows: bindings.length,
      returnedRows: bindings.length,
      durationMs: 1,
      indexChoices: [],
      filtersApplied: 0,
      filtersPushedDown: 0,
      planSize: 2,
    } as any,
  };
}
