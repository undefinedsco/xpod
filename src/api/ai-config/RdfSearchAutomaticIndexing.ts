import { randomUUID } from 'node:crypto';
import type { PodLookupRepository } from '../../identity/drizzle/PodLookupRepository';
import { resolveRdfSearchSourceBinding } from '../../search/RdfSearchIntentSink';
import type {
  RdfSearchReconciliationRepository,
  RdfSearchReconciliationRow,
} from '../../search/RdfSearchReconciliationRepository';
import { parseEmbeddingModelRef } from '../../ai/service/EmbeddingModelPolicy';
import { normalizeVerifiedPodRoot } from '../ai-gateway/pod/PodBaseUrlResolver';
import type { AiGatewayService } from '../ai-gateway/AiGatewayService';
import type { RdfSearchIndexingService } from '../service/RdfSearchIndexingService';
import type { DrizzlePodAiConfigStore } from './AiConfigStore';
import { IndexRebuildDeferred } from './PodSearchIndexRebuilder';

interface Owner { webId: string; podUrl: string }

export interface RdfSearchAutomaticIndexingOptions {
  repository: RdfSearchReconciliationRepository;
  lookup: Pick<PodLookupRepository, 'findByResourceIdentifier'>;
  policy: Pick<DrizzlePodAiConfigStore, 'readForTask'>;
  gateway: Pick<AiGatewayService, 'resolveIndexEmbedding' | 'runIndexRequest'>;
  indexing: Pick<RdfSearchIndexingService, 'rebuildVectorSource'>;
  getOwnerFetch(owner: Owner): Promise<typeof fetch | undefined>;
  now?: () => Date;
}

const leaseDurationMs = 120_000;
const executionLimitMs = 90_000;
const retryFloorMs = 60_000;

export class RdfSearchAutomaticIndexing {
  public constructor(private readonly options: RdfSearchAutomaticIndexingOptions) {}

  public async pendingPods(): Promise<string[]> {
    const { repository, lookup } = this.options;
    const now = this.now();
    for (const row of await repository.unboundIntents(now, 40)) {
      const pod = await lookup.findByResourceIdentifier(row.sourceUri);
      const owner = resolveRdfSearchSourceBinding(pod, row.sourceUri);
      await repository.rebindIntent(row, sameStoredOwner(row, owner) ? owner : undefined, now);
    }
    return repository.runnableOwnedPodKeys(now, 40);
  }

  public pendingForOwner(owner: Owner): Promise<Array<{ reason: string; count: number }>> {
    return this.options.repository.pendingOwnedSources(owner);
  }

  public async processPod(podKey: string): Promise<void> {
    const { repository } = this.options;
    const workerId = randomUUID();
    const row = await repository.claimNext(workerId, podKey, this.now(), leaseDurationMs);
    if (!row) return;

    const deadline = AbortSignal.timeout(executionLimitMs);
    try {
      await this.index(row, workerId, deadline);
      deadline.throwIfAborted();
      await repository.complete(row.sourceKey, workerId, this.now());
    } catch (error) {
      const now = this.now();
      // A newer revision, deletion or expired lease has taken ownership.
      const current = await repository.get(row.sourceKey);
      if (current?.leaseOwner !== workerId || !current.leaseExpiresAt || current.leaseExpiresAt <= now) return;
      const reason = error instanceof IndexRebuildDeferred ? error.reason : 'embedding_reconciliation_failed';
      const retryAt = error instanceof IndexRebuildDeferred ? error.retryAt : undefined;
      const defaultDelay = reason === 'embedding_quota_exhausted' ? 3_600_000 :
        Math.min(900_000, retryFloorMs * 2 ** Math.min(row.attemptCount, 4));
      const next = Math.max(now.getTime() + retryFloorMs, retryAt ?? now.getTime() + defaultDelay);
      await repository.markRetryable(row.sourceKey, workerId, reason, new Date(next), now);
    }
  }

  private async index(row: RdfSearchReconciliationRow, workerId: string, deadline: AbortSignal): Promise<void> {
    const { repository, policy, gateway, indexing } = this.options;
    const owner = await this.verify(row, deadline);
    const config = await policy.readForTask(owner);
    if (!config.lifecycle.automaticIndexing || !config.searchIndexing.vectorEnabled) {
      throw new IndexRebuildDeferred('automatic_vector_indexing_disabled');
    }
    const bound = await repository.leasedIndexConnection(row.sourceKey, workerId, this.now());
    const ref = config.models.embeddingModel;
    const target = bound ?? (ref ? parseEmbeddingModelRef(ref) : undefined);
    const selection = target ? await gateway.resolveIndexEmbedding(owner, target, bound) : undefined;
    if (!selection) throw new IndexRebuildDeferred('embedding_connection_unavailable');
    deadline.throwIfAborted();
    if (!bound) await repository.bindIndexConnection(row.sourceKey, workerId, selection.binding, this.now());

    const result = await gateway.runIndexRequest(owner.webId, selection.binding, async (capacitySignal) => {
      const signal = AbortSignal.any([capacitySignal, deadline]);
      // Capacity waits and credential resolution can outlive the authorization check.
      await this.verify(row, signal);
      await repository.leasedIndexConnection(row.sourceKey, workerId, this.now());
      return indexing.rebuildVectorSource({
        sourceKey: row.sourceKey,
        expectedSource: row,
        embeddingConfig: selection.config,
        embeddingRequest: { abortSignal: signal, maxRetries: 0, maxParallelCalls: 1 },
        beforeWrite: async () => {
          await this.verify(row, signal);
          await repository.leasedIndexConnection(row.sourceKey, workerId, this.now());
        },
      });
    });
    if (!result) throw new IndexRebuildDeferred('embedding_budget_unavailable');
    if (result.value.status === 'retryable') {
      throw new IndexRebuildDeferred(result.value.reason, undefined, result.value.retryAt);
    }
    if (result.value.status !== 'indexed') throw new IndexRebuildDeferred(result.value.reason);
  }

  private async verify(row: RdfSearchReconciliationRow, signal: AbortSignal): Promise<Owner> {
    const pod = await this.options.lookup.findByResourceIdentifier(row.sourceUri);
    const binding = resolveRdfSearchSourceBinding(pod, row.sourceUri);
    if (!binding || binding.podUrl !== row.podRoot || binding.webId !== row.ownerWebId) {
      throw new IndexRebuildDeferred('source_owner_binding_unavailable');
    }
    const fetch = await this.options.getOwnerFetch(binding);
    if (!fetch) throw new IndexRebuildDeferred('source_task_authorization_unavailable');
    signal.throwIfAborted();
    const response = await fetch(row.sourceUri, { method: 'HEAD', redirect: 'error', signal });
    if (!response.ok || (response.url && response.url !== row.sourceUri)) {
      throw new IndexRebuildDeferred('source_task_authorization_unavailable');
    }
    return binding;
  }

  private now(): Date { return this.options.now?.() ?? new Date(); }
}

function sameStoredOwner(row: RdfSearchReconciliationRow, owner: Owner | undefined): boolean {
  if (!owner || (row.ownerWebId !== undefined && row.ownerWebId !== owner.webId)) return false;
  try {
    return normalizeVerifiedPodRoot(row.podRoot) === owner.podUrl;
  } catch {
    return false;
  }
}
