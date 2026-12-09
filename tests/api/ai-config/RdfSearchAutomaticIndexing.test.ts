import { randomUUID } from 'node:crypto';
import { APICallError } from 'ai';
import { describe, expect, it, vi } from 'vitest';
import { DrizzlePodAiConfigStore } from '../../../src/api/ai-config/AiConfigStore';
import { RdfSearchAutomaticIndexing } from '../../../src/api/ai-config/RdfSearchAutomaticIndexing';
import type { IndexGatewayBinding } from '../../../src/api/ai-gateway/AiGatewayService';
import { RdfSearchIndexingService } from '../../../src/api/service/RdfSearchIndexingService';
import { getIdentityDatabase } from '../../../src/identity/drizzle/db';
import { indexRebuildPodKey, RdfSearchReconciliationRepository } from '../../../src/search/RdfSearchReconciliationRepository';
import type { RdfTextSearchResult } from '../../../src/storage/rdf/types';

const owner = { webId: 'https://id.example/alice#me', podUrl: 'https://pod.example/alice/' };
const source = new URL('runbook.md', owner.podUrl).href;
const podKey = indexRebuildPodKey(owner.podUrl);
const connection: IndexGatewayBinding = {
  provider: 'openai', model: 'text-embedding-3-small', credentialId: 'first',
  credentialIri: new URL('settings/credentials.ttl#first', owner.podUrl).href,
};

function fixture() {
  const db = getIdentityDatabase(`sqlite::memory:automatic-index-${randomUUID()}`);
  const repository = new RdfSearchReconciliationRepository(db);
  let currentTime = Math.floor(Date.now() / 1000) * 1000;
  const now = () => new Date(currentTime);
  const head = vi.fn(async () => new Response(null, { status: 200 }));
  const getOwnerFetch = vi.fn(async () => head as unknown as typeof fetch);
  const lookup = vi.fn(async () => ({
    podId: 'alice', accountId: 'alice', baseUrl: owner.podUrl, webId: owner.webId,
  }));
  const policy = new DrizzlePodAiConfigStore({
    podAccess: { getPodFetch: getOwnerFetch },
    dbFactory: async () => ({
      findById: async <Row>() => ({ embeddingModel: `settings/providers/openai.ttl#${connection.model}` }) as Row,
      updateById: async () => null,
      insert: () => ({ values: () => ({ execute: async () => undefined }) }),
    }),
  });
  const resolveIndexEmbedding = vi.fn(async (
    _owner: typeof owner, _target: { provider: string; model: string }, _bound?: IndexGatewayBinding,
  ) => ({
    binding: connection,
    config: {
      providerId: connection.provider, embeddingModel: connection.model, credentialId: connection.credentialId,
      baseUrl: 'https://test.invalid', apiKey: 'fixture-only',
    },
  }));
  const embedBatch = vi.fn(async () => [[0.1, 0.2]]);
  const writeVector = vi.fn(async () => undefined);
  const chunk: RdfTextSearchResult = {
    source, sourceKey: source, workspace: owner.podUrl, sourceHash: 'r1',
    chunkKey: 'p1', retrievalPointKey: 'p1', retrievalKind: 'file-chunk', ordinal: 0,
    level: 0, path: [], content: 'Isolated fixture', startOffset: 0, endOffset: 16, score: 0, entities: [],
  };
  const listTextSourceChunks = vi.fn(async () => [chunk]);
  const indexing = new RdfSearchIndexingService({
    rdfEngine: { listTextSourceChunks, indexVectorSource: writeVector },
    store: { getAiConfig: () => undefined },
    embeddingService: { embedBatch },
    embeddingInputKinds: ['semantic'],
  });
  const worker = () => new RdfSearchAutomaticIndexing({
    now,
    repository: new RdfSearchReconciliationRepository(db),
    lookup: { findByResourceIdentifier: lookup },
    getOwnerFetch, policy, indexing,
    gateway: {
      resolveIndexEmbedding,
      runIndexRequest: async (_webId, _bound, fn) => ({ value: await fn(new AbortController().signal) }),
    },
  });
  const enqueue = (sourceHash = 'r1') => repository.enqueueOwnedSource({
    sourceKey: source, sourceUri: source, podRoot: owner.podUrl, ownerWebId: owner.webId,
    sourceHash, reason: 'text-source-committed',
  }, now());
  return {
    repository, worker, enqueue, head, resolveIndexEmbedding, listTextSourceChunks, embedBatch,
    writeVector, chunk, advanceTo: (next: Date) => { currentTime = next.getTime(); },
  };
}

describe('Automatic vector indexing', () => {
  it('honors Retry-After and reopens the original connection after restarting the worker', async () => {
    const f = fixture();
    await f.enqueue();
    f.embedBatch.mockRejectedValueOnce(new APICallError({
      statusCode: 429, url: 'https://test.invalid', requestBodyValues: null, message: 'fixture rate limit',
      responseHeaders: { 'retry-after': '90' },
    }));
    expect(await f.worker().pendingPods()).toEqual([podKey]);
    await f.worker().processPod(podKey);
    const queued = await f.repository.get(source);
    expect(queued?.failureCategory).toBe('embedding_rate_limited');
    expect(queued && queued.nextAttemptAt.getTime() - queued.updatedAt.getTime()).toBeGreaterThanOrEqual(90_000);
    expect(await f.worker().pendingForOwner(owner)).toEqual([{ reason: 'embedding_rate_limited', count: 1 }]);
    expect(await f.worker().pendingForOwner({ ...owner, webId: 'https://id.example/bob#me' })).toEqual([]);
    await f.worker().processPod(podKey);
    expect(f.embedBatch).toHaveBeenCalledTimes(1);

    f.advanceTo(queued!.nextAttemptAt);
    await f.worker().processPod(podKey);
    expect(f.resolveIndexEmbedding).toHaveBeenLastCalledWith(owner, connection, connection);
    expect(f.writeVector).toHaveBeenCalledOnce();
    expect(await f.repository.get(source)).toMatchObject({ state: 'applied' });
    expect(await f.worker().pendingForOwner(owner)).toEqual([]);
  });

  it('recovers old authority intents and leaves an unrelated storage root unbound', async () => {
    const f = fixture();
    await f.repository.waitForConfig({
      sourceKey: source, sourceUri: source, podRoot: owner.podUrl, sourceHash: 'r1', reason: 'legacy-queue',
    });
    const otherSource = owner.podUrl + 'unbound.md';
    await f.repository.waitForConfig({
      sourceKey: otherSource, sourceUri: otherSource, podRoot: 'https://pod.example/other/',
      sourceHash: 'r1', reason: 'legacy-queue',
    });
    expect(await f.worker().pendingPods()).toEqual([podKey]);
    expect(f.head).not.toHaveBeenCalled();
    expect(await f.repository.get(otherSource)).toMatchObject({
      state: 'waiting-config', failureCategory: 'source_owner_binding_unavailable',
    });
    await f.worker().processPod(podKey);
    expect(f.writeVector).toHaveBeenCalledOnce();
    expect(await f.repository.get(source)).toMatchObject({ state: 'applied', ownerWebId: owner.webId });
    expect(await f.worker().pendingPods()).toEqual([]);
  });

  it('checks current source access both before computing and before writing an index', async () => {
    const f = fixture();
    await f.enqueue();
    f.head.mockResolvedValueOnce(new Response(null, { status: 200 }))
      .mockResolvedValueOnce(new Response(null, { status: 200 }))
      .mockResolvedValueOnce(new Response(null, { status: 403 }));
    await f.worker().processPod(podKey);
    expect(f.head.mock.calls).toHaveLength(3);
    expect(f.embedBatch).toHaveBeenCalledOnce();
    expect(f.writeVector).not.toHaveBeenCalled();
    expect(await f.repository.get(source)).toMatchObject({
      state: 'retryable', failureCategory: 'source_task_authorization_unavailable',
    });
  });

  it('does not read a denied source or send chunks from a mismatched source or revision', async () => {
    const f = fixture();
    await f.enqueue();
    f.head.mockResolvedValueOnce(new Response(null, { status: 403 }));
    await f.worker().processPod(podKey);
    expect(f.listTextSourceChunks).not.toHaveBeenCalled();
    await f.enqueue('r2');
    f.listTextSourceChunks.mockResolvedValueOnce([{ ...f.chunk, sourceHash: 'r2', source: 'https://other.invalid/note.md' }]);
    await f.worker().processPod(podKey);
    expect(await f.repository.get(source)).toMatchObject({
      state: 'retryable', failureCategory: 'text_source_revision_unavailable',
    });
    expect(f.embedBatch).not.toHaveBeenCalled();
    expect(f.writeVector).not.toHaveBeenCalled();
  });

  it('does not apply an index when a newer revision invalidates the source lease', async () => {
    const f = fixture();
    await f.enqueue();
    f.embedBatch.mockImplementationOnce(async () => { await f.enqueue('r2'); return [[0.1, 0.2]]; });
    await f.worker().processPod(podKey);
    expect(f.embedBatch).toHaveBeenCalledOnce();
    expect(f.writeVector).not.toHaveBeenCalled();
    expect(await f.repository.get(source)).toMatchObject({ state: 'ready', sourceHash: 'r2' });
  });
});
