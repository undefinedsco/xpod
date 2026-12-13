import { randomUUID } from 'node:crypto';
import type { Inngest } from 'inngest';
import type { IndexGatewayBinding } from '../ai-gateway/AiGatewayService';
import type {
  AiConfigLifecycleService,
  AiConfigLifecycleSnapshot,
  AiConfigOwner,
  AiConfigRebuildJob,
  AiConfigRebuildTarget,
} from '../handlers/AiConfigHandler';
import {
  indexRebuildPodKey, type AiIndexRebuildDelivery, type AiIndexRebuildJobStore, type IndexRebuildCheckpoints,
} from './AiIndexRebuildJobStore';
import type { RdfSearchAutomaticIndexing } from './RdfSearchAutomaticIndexing';
import { IndexRebuildDeferred, type PodSearchIndexRebuildStep } from './PodSearchIndexRebuilder';

type Owner = Pick<AiConfigOwner, 'webId' | 'podUrl'>;
export interface IndexRebuildRunContext {
  checkpoints: IndexRebuildCheckpoints;
  assertActive(): Promise<void>;
  executionSignal(): AbortSignal | undefined;
  indexConnection(): Promise<IndexGatewayBinding | undefined>;
  bindIndexConnection(binding: IndexGatewayBinding): Promise<void>;
}

type Rebuild = (owner: Owner, step: PodSearchIndexRebuildStep, context: IndexRebuildRunContext) => Promise<void>;
const rebuildEvent = 'xpod/ai.index_rebuild';
const automaticIndexEvent = 'xpod/ai.index_automatic';
const podIndexConcurrency = { limit: 1, key: 'event.data.podKey', scope: 'env' } as const;
const indexRetryDelayMs = 60_000;
const executionHeartbeatMs = 15_000;

export interface InngestAiIndexRebuildServiceOptions {
  client: Inngest;
  jobs: AiIndexRebuildJobStore;
  executors: Partial<Record<AiConfigRebuildTarget, Rebuild>>;
  verifyOwnerAccess?(owner: Owner): Promise<void>;
  automatic?: RdfSearchAutomaticIndexing;
  configurationVersion(owner: AiConfigOwner): Promise<string | undefined>;
  now?: () => Date;
}

export class InngestAiIndexRebuildService implements AiConfigLifecycleService {
  public readonly functions: readonly unknown[];

  public constructor(private readonly options: InngestAiIndexRebuildServiceOptions) {
    this.functions = [
      options.client.createFunction({
        id: 'ai-index-rebuild',
        triggers: [{ event: rebuildEvent }],
        concurrency: podIndexConcurrency,
        retries: 3,
        onFailure: async ({ event }) => {
          const data = readDelivery(event.data.event.data);
          if (data) await this.options.jobs.finish(data, 'failed', this.now());
        },
      }, async ({ event, step }) => {
        const data = readDelivery(event.data);
        if (!data) return;
        const job = await step.run('begin', () => options.jobs.start(data, this.now()));
        if (!job) return;
        const rebuild = options.executors[job.target];
        if (!rebuild) throw new Error('rebuild_target_unsupported');
        let batchSignal: AbortSignal | undefined;
        const batch: PodSearchIndexRebuildStep = async (id, run) => {
          const parts = /^index-(fts|vector)-(\d+)$/u.exec(id);
          if (!parts) throw new Error('Invalid index rebuild step identifier');
          const phase = parts[1] === 'fts' ? 'fts' : 'vector';
          const scanned = Number(parts[2]);
          const result = await step.run(id, () => this.runBatch(data, phase, scanned, async (signal) => {
            batchSignal = signal;
            try {
              return await run();
            } finally {
              batchSignal = undefined;
            }
          }));
          if ('deferred' in result) throw new IndexRebuildDeferred(result.deferred, undefined, result.retryAt);
          return result.checkpoint;
        };
        try {
          await rebuild(job.owner, batch, {
            checkpoints: job.checkpoints,
            assertActive: () => options.jobs.assertExecution(data, this.now()),
            executionSignal: () => batchSignal,
            indexConnection: () => options.jobs.indexConnection(data),
            bindIndexConnection: (binding) => options.jobs.bindIndexConnection(data, binding),
          });
        } catch (error) {
          if (!(error instanceof IndexRebuildDeferred)) throw error;
          const now = Date.parse(this.now());
          const defaultDelay = error.reason === 'embedding_quota_exhausted' ? 60 * indexRetryDelayMs : indexRetryDelayMs;
          const retryAfter = new Date(Math.max(now + indexRetryDelayMs, error.retryAt ?? now + defaultDelay)).toISOString();
          await step.run('defer', () => options.jobs.defer(data, error.reason, retryAfter, this.now()));
          return;
        }
        await step.run('finish', () => options.jobs.finish(data, 'succeeded', this.now()));
      }),
      options.client.createFunction({
        id: 'ai-index-rebuild-outbox',
        triggers: [{ cron: '*/1 * * * *' }],
        concurrency: { limit: 1 },
      }, async ({ step }) => {
        const jobs = await step.run('pending-index-deliveries', () => options.jobs.pendingDeliveries(40, this.now()));
        for (const job of jobs) {
          await step.run(`send-${job.jobId}`, () => this.send(job));
        }
      }),
      ...options.automatic ? this.automaticFunctions(options.automatic) : [],
    ];
  }

  private automaticFunctions(automatic: RdfSearchAutomaticIndexing) {
    const { client } = this.options;
    return [
      client.createFunction({
        id: 'ai-index-automatic-outbox',
        triggers: [{ cron: '*/1 * * * *' }],
        concurrency: { limit: 1 },
      }, async ({ event, step }) => {
        const podKeys = await step.run('pending-automatic-index-pods', () => automatic.pendingPods());
        if (podKeys.length > 0) {
          await step.sendEvent('dispatch-automatic-index', podKeys.map((podKey) => ({
            id: `${event.id ?? event.ts}:${podKey}`, name: automaticIndexEvent, data: { podKey },
          })));
        }
      }),
      client.createFunction({
        id: 'ai-index-automatic',
        triggers: [{ event: automaticIndexEvent }],
        concurrency: podIndexConcurrency,
      }, async ({ event, step }) => {
        const podKey = event.data?.podKey;
        if (typeof podKey !== 'string' || !/^[a-f0-9]{64}$/u.test(podKey)) return;
        await step.run('reconcile-source', () => automatic.processPod(podKey));
      }),
    ];
  }

  public supportedTargets(): AiConfigRebuildTarget[] {
    return (['fts', 'vector', 'all'] as const).filter((target) => Boolean(this.options.executors[target]));
  }

  public async status(owner: AiConfigOwner): Promise<AiConfigLifecycleSnapshot> {
    const [configurationVersion, jobs, automaticPending] = await Promise.all([
      this.options.configurationVersion(owner),
      this.options.jobs.recent(owner, 20),
      this.options.automatic?.pendingForOwner(owner),
    ]);
    return { configurationVersion, ...jobs, ...(automaticPending ? { automaticPending } : {}) };
  }

  public async schedule(input: AiConfigOwner & { target: AiConfigRebuildTarget }): Promise<AiConfigRebuildJob> {
    if (!this.options.executors[input.target]) throw new Error('rebuild_target_unsupported');
    await this.options.verifyOwnerAccess?.(input);
    const job = await this.options.jobs.create(input, randomUUID(), input.target, this.now());
    // The row exists before sending. The outbox retries an unacknowledged send
    // with the same event ID, or advances a delivery the consumer never claimed.
    await this.send({ jobId: job.id, podKey: indexRebuildPodKey(input.podUrl), generation: 0 }).catch(() => undefined);
    return job;
  }

  private async send(delivery: AiIndexRebuildDelivery): Promise<void> {
    await this.options.client.send({ id: `${delivery.jobId}:${delivery.generation}`, name: rebuildEvent, data: delivery });
    await this.options.jobs.markDispatched(delivery, this.now());
  }

  private async runBatch(
    delivery: AiIndexRebuildDelivery,
    phase: 'fts' | 'vector',
    scanned: number,
    run: (signal: AbortSignal) => ReturnType<Parameters<PodSearchIndexRebuildStep>[1]>,
  ) {
    await this.options.jobs.renewExecution(delivery, this.now());
    const stored = await this.options.jobs.checkpoint(delivery, phase);
    if (stored && stored.result.scanned > scanned) return { checkpoint: stored };
    const controller = new AbortController();
    let heartbeat: Promise<void> | undefined;
    const timer = setInterval(() => {
      if (heartbeat || controller.signal.aborted) return;
      heartbeat = this.options.jobs.renewExecution(delivery, this.now())
        .catch((error: unknown) => controller.abort(error))
        .finally(() => { heartbeat = undefined; });
    }, executionHeartbeatMs);
    timer.unref();
    try {
      const checkpoint = await run(controller.signal);
      controller.signal.throwIfAborted();
      await this.options.jobs.saveCheckpoint(delivery, phase, checkpoint, this.now());
      return { checkpoint };
    } catch (error) {
      controller.signal.throwIfAborted();
      if (!(error instanceof IndexRebuildDeferred)) throw error;
      if (error.checkpoint && error.checkpoint.result.scanned > scanned) {
        await this.options.jobs.saveCheckpoint(delivery, phase, error.checkpoint, this.now());
      }
      return { deferred: error.reason, retryAt: error.retryAt };
    } finally {
      clearInterval(timer);
      await heartbeat;
    }
  }

  private now(): string {
    return (this.options.now?.() ?? new Date()).toISOString();
  }
}

function readDelivery(value: unknown): AiIndexRebuildDelivery | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const { jobId, podKey, generation } = value as Partial<AiIndexRebuildDelivery>;
  if (typeof jobId !== 'string' || typeof podKey !== 'string' || !/^[a-f0-9]{64}$/u.test(podKey) ||
      typeof generation !== 'number' || !Number.isSafeInteger(generation) || generation < 0) return undefined;
  return { jobId, podKey, generation };
}
