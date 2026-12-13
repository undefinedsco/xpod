import { randomUUID } from 'node:crypto';
import { Inngest } from 'inngest';
import { describe, expect, it, vi } from 'vitest';
import { AiIndexRebuildJobStore, indexRebuildPodKey, type AiIndexRebuildDelivery } from '../../../src/api/ai-config/AiIndexRebuildJobStore';
import { InngestAiIndexRebuildService, type InngestAiIndexRebuildServiceOptions } from '../../../src/api/ai-config/InngestAiIndexRebuildService';
import { PodSearchIndexRebuilder } from '../../../src/api/ai-config/PodSearchIndexRebuilder';
import { getIdentityDatabase } from '../../../src/identity/drizzle/db';

const owner = { webId: 'https://id.example/alice#me', podUrl: 'https://pod.example/alice/' };
const now = '2026-11-25T00:00:00.000Z';

function makeFixture(verifyOwnerAccess?: () => Promise<void>) {
  const db = getIdentityDatabase(`sqlite::memory:ai-index-${randomUUID()}`);
  const client = new Inngest({ id: 'index-test', isDev: true });
  const registered = vi.spyOn(client, 'createFunction');
  const send = vi.spyOn(client, 'send').mockResolvedValue({ ids: ['sent'] });
  const jobs = new AiIndexRebuildJobStore(db);
  const rebuild = vi.fn(async () => undefined);
  const service = new InngestAiIndexRebuildService({
    client, jobs, executors: { fts: rebuild },
    verifyOwnerAccess,
    configurationVersion: async () => now,
    now: () => new Date(now),
  });
  return { db, jobs, rebuild, send, service, registered };
}

describe('Inngest AI index rebuild lifecycle', () => {
  it('keeps scheduling durable when event delivery fails and exposes only job routing metadata', async () => {
    const { db, jobs, send, service, registered } = makeFixture();
    send.mockRejectedValueOnce(new Error('queue unreachable'));
    const job = await service.schedule({ ...owner, target: 'fts', auth: {
      type: 'solid', webId: owner.webId, accessToken: 'fixture-not-for-inngest',
    } });
    const delivery = { jobId: job.id, podKey: indexRebuildPodKey(owner.podUrl), generation: 0 };

    expect(registered.mock.calls[0]?.[0]).toMatchObject({ concurrency: { limit: 1, key: 'event.data.podKey' } });
    expect(send).toHaveBeenCalledWith({ id: `${job.id}:0`, name: 'xpod/ai.index_rebuild', data: delivery });
    await expect(new AiIndexRebuildJobStore(db).pendingDeliveries(40, now)).resolves.toEqual([delivery]);
    await expect(service.status(owner)).resolves.toEqual({ configurationVersion: now, pending: 1, recent: [job] });
    await expect(jobs.recent({ ...owner, webId: 'https://id.example/bob#me' }, 20)).resolves.toEqual({
      pending: 0, recent: [],
    });
  });

  it('admits only backed targets and does not queue an ungranted task', async () => {
    const { send, service, jobs } = makeFixture(async () => { throw new Error('service_access_missing'); });
    expect(service.supportedTargets()).toEqual(['fts']);
    await expect(service.schedule({ ...owner, target: 'vector' })).rejects.toThrow('rebuild_target_unsupported');
    await expect(service.schedule({ ...owner, target: 'fts' })).rejects.toThrow('service_access_missing');
    expect(send).not.toHaveBeenCalled();
    await expect(jobs.recent(owner, 20)).resolves.toEqual({ pending: 0, recent: [] });
  });

  it('confirms dispatch, rejects a mismatched Pod key, and preserves terminal job state', async () => {
    const { db, jobs, service } = makeFixture();
    const job = await service.schedule({ ...owner, target: 'fts' });
    const delivery = { jobId: job.id, podKey: indexRebuildPodKey(owner.podUrl), generation: 0 };
    await expect(jobs.pendingDeliveries(40, now)).resolves.toEqual([]);
    await expect(jobs.start({ ...delivery, podKey: indexRebuildPodKey('https://pod.example/bob/') }, now))
      .resolves.toBeUndefined();
    await expect(jobs.start(delivery, now)).resolves.toEqual({ owner, target: 'fts', checkpoints: {} });
    await jobs.finish(delivery, 'succeeded', now);

    const restarted = new AiIndexRebuildJobStore(db);
    await restarted.finish(delivery, 'failed', now);
    await expect(restarted.start(delivery, now)).resolves.toBeUndefined();
    await expect(restarted.recent(owner, 20)).resolves.toEqual({
      pending: 0,
      recent: [expect.objectContaining({ id: job.id, status: 'succeeded', progress: 100 })],
    });
  });

  it('recovers acknowledged deliveries with no consumer claim and fences the old generation', async () => {
    const { db, jobs, service } = makeFixture();
    const job = await service.schedule({ ...owner, target: 'fts' });
    const running = await service.schedule({ ...owner, target: 'fts' });
    const podKey = indexRebuildPodKey(owner.podUrl);
    const delivery = { jobId: job.id, podKey, generation: 0 };
    const runningDelivery = { jobId: running.id, podKey, generation: 0 };
    await jobs.start(runningDelivery, now);
    const restarted = new AiIndexRebuildJobStore(db);
    const availableAt = '2026-11-25T00:01:00.000Z';
    await expect(restarted.pendingDeliveries(40, '2026-11-25T00:00:59.999Z')).resolves.toEqual([]);

    const next = { ...delivery, generation: 1 };
    await expect(restarted.pendingDeliveries(40, availableAt)).resolves.toEqual([next]);
    await expect(jobs.pendingDeliveries(40, availableAt)).resolves.toEqual([next]);
    await expect(jobs.start(delivery, availableAt)).resolves.toBeUndefined();
    await jobs.markDispatched(delivery, availableAt);
    await jobs.finish(delivery, 'failed', availableAt);
    await expect(jobs.pendingDeliveries(40, availableAt)).resolves.toEqual([next]);

    await jobs.markDispatched(next, availableAt);
    await expect(jobs.start(next, availableAt)).resolves.toEqual({ owner, target: 'fts', checkpoints: {} });
    await expect(jobs.pendingDeliveries(40, '2026-11-25T00:01:59.000Z')).resolves.toEqual([]);
  });

  it('requeues an expired running execution once and preserves the last batch and binding', async () => {
    const { db, jobs, service } = makeFixture();
    const job = await service.schedule({ ...owner, target: 'fts' });
    const delivery = { jobId: job.id, podKey: indexRebuildPodKey(owner.podUrl), generation: 0 };
    const checkpoint = { resources: [owner.podUrl], result: { scanned: 1, indexed: 0, skipped: 1, failed: 0 } };
    const binding = { provider: 'openai', model: 'text-embedding-3-small', credentialId: 'first',
      credentialIri: `${owner.podUrl}settings/credentials.ttl#first` };
    await jobs.start(delivery, now);
    await jobs.saveCheckpoint(delivery, 'fts', checkpoint, now);
    await jobs.bindIndexConnection(delivery, binding);
    await jobs.renewExecution(delivery, '2026-11-25T00:01:00.000Z');
    const restarted = new AiIndexRebuildJobStore(db);
    await expect(restarted.pendingDeliveries(40, '2026-11-25T00:02:59.999Z')).resolves.toEqual([]);

    const deadline = '2026-11-25T00:03:00.000Z';
    await expect(jobs.assertExecution(delivery, deadline)).rejects.toThrow('no longer current');
    await expect(jobs.start(delivery, deadline)).resolves.toBeUndefined();
    const next = { ...delivery, generation: 1 };
    await expect(Promise.all([restarted.pendingDeliveries(40, deadline), jobs.pendingDeliveries(40, deadline)]))
      .resolves.toEqual([[next], [next]]);
    await expect(jobs.renewExecution(delivery, deadline)).rejects.toThrow('no longer current');
    await expect(jobs.saveCheckpoint(delivery, 'fts', checkpoint, deadline)).rejects.toThrow('no longer current');
    await jobs.finish(delivery, 'failed', deadline);
    await expect(restarted.start(next, deadline)).resolves.toEqual({ owner, target: 'fts', checkpoints: { fts: checkpoint } });
    await expect(restarted.indexConnection(next)).resolves.toEqual(binding);
  });

  it('keeps paused work pending and resumes from its durable checkpoint with a new event identity', async () => {
    const { db, jobs, service } = makeFixture();
    const job = await service.schedule({ ...owner, target: 'fts' });
    const delivery = { jobId: job.id, podKey: indexRebuildPodKey(owner.podUrl), generation: 0 };
    await jobs.start(delivery, now);
    const saved = {
      resources: [owner.podUrl, `${owner.podUrl}a.md`],
      result: { scanned: 1, indexed: 0, failed: 0, skipped: 1 },
    };
    await jobs.saveCheckpoint(delivery, 'fts', saved, now);
    const connection = {
      provider: 'openai', model: 'text-embedding-3-small', credentialId: 'first',
      credentialIri: `${owner.podUrl}settings/credentials.ttl#first`,
    };
    await jobs.bindIndexConnection(delivery, connection);
    const retryAfter = '2026-11-25T00:01:00.000Z';
    await jobs.defer(delivery, 'embedding_connection_unavailable', retryAfter, now);

    const restarted = new AiIndexRebuildJobStore(db);
    const next = { ...delivery, generation: 1 };
    await restarted.finish(delivery, 'failed', retryAfter);
    await restarted.markDispatched(delivery, retryAfter);
    await expect(restarted.start(delivery, retryAfter)).resolves.toBeUndefined();
    await expect(restarted.pendingDeliveries(10, now)).resolves.toEqual([]);
    await expect(restarted.start(next, now)).resolves.toBeUndefined();
    await expect(restarted.recent(owner, 20)).resolves.toMatchObject({
      pending: 1, recent: [{ id: job.id, status: 'queued', error: 'embedding_connection_unavailable', retryAt: retryAfter }],
    });
    await expect(restarted.pendingDeliveries(10, retryAfter)).resolves.toEqual([next]);
    await expect(restarted.start(next, retryAfter)).resolves.toEqual({ owner, target: 'fts', checkpoints: { fts: saved } });
    await expect(restarted.indexConnection(next)).resolves.toEqual(connection);
    await expect(restarted.bindIndexConnection(next, { ...connection, credentialId: 'second' }))
      .rejects.toThrow('connection binding changed');
    await expect(restarted.saveCheckpoint(delivery, 'fts', saved, retryAfter)).rejects.toThrow('no longer current');
  });

  it('queues a temporary Pod outage and resumes the saved batch on the next delivery', async () => {
    const db = getIdentityDatabase(`sqlite::memory:ai-index-${randomUUID()}`);
    let time = new Date(now);
    let podAvailable = false;
    const indexTextSource = vi.fn(async () => undefined);
    const trustedFetch = vi.fn(async (input: RequestInfo | URL) => {
      if (String(input) === owner.podUrl) {
        return new Response('<> <http://www.w3.org/ns/ldp#contains> <a.txt>, <b.txt> .', {
          headers: { 'content-type': 'text/turtle' },
        });
      }
      if (!podAvailable && String(input) === `${owner.podUrl}b.txt`) {
        return new Response(null, { status: 503 });
      }
      return new Response('fixture text', { headers: { 'content-type': 'text/plain' } });
    });
    const startService = () => {
      const client = new Inngest({ id: 'index-test', isDev: true });
      vi.spyOn(client, 'send').mockResolvedValue({ ids: ['sent'] });
      const registered = vi.spyOn(client, 'createFunction');
      const jobs = new AiIndexRebuildJobStore(db);
      const service = new InngestAiIndexRebuildService({
        client, jobs, configurationVersion: async () => now, now: () => time,
        executors: {
          fts: async (scope, step, { checkpoints }) => {
            await new PodSearchIndexRebuilder({ trustedFetch, indexTextSource }).rebuildText(scope, step, checkpoints.fts);
          },
        },
      });
      // Call the registered handler with only the delivery and step runner it consumes.
      const handler = registered.mock.calls[0]?.[1] as unknown as (input: {
        event: { data: AiIndexRebuildDelivery };
        step: { run<T>(name: string, callback: () => Promise<T>): Promise<T> };
      }) => Promise<void>;
      const deliver = (data: AiIndexRebuildDelivery) => handler({
        event: { data }, step: { run: (_name, callback) => callback() },
      });
      return { service, jobs, deliver };
    };

    const initial = startService();
    const job = await initial.service.schedule({ ...owner, target: 'fts' });
    const delivery = { jobId: job.id, podKey: indexRebuildPodKey(owner.podUrl), generation: 0 };
    await initial.deliver(delivery);
    const retryAt = '2026-11-25T00:01:00.000Z';
    await expect(initial.service.status(owner)).resolves.toMatchObject({
      pending: 1, recent: [{ id: job.id, status: 'queued', error: 'source_temporarily_unavailable', retryAt }],
    });
    expect(indexTextSource).toHaveBeenCalledOnce();

    const restarted = startService();
    await expect(restarted.jobs.pendingDeliveries(10, now)).resolves.toEqual([]);
    time = new Date(retryAt);
    podAvailable = true;
    const next = { ...delivery, generation: 1 };
    await expect(restarted.jobs.pendingDeliveries(10, retryAt)).resolves.toEqual([next]);
    await restarted.deliver(delivery);
    await restarted.deliver(next);
    expect(trustedFetch.mock.calls.map(([url]) => url)).toEqual([
      owner.podUrl, `${owner.podUrl}a.txt`, `${owner.podUrl}b.txt`, `${owner.podUrl}b.txt`,
    ]);
    expect(indexTextSource).toHaveBeenCalledTimes(2);
    await expect(restarted.service.status(owner)).resolves.toMatchObject({
      pending: 0, recent: [{ id: job.id, status: 'succeeded', progress: 100 }],
    });
  });

  it.each(['fts', 'vector'] as const)('resumes %s from the committed batch after losing a running attempt', async (target) => {
    const db = getIdentityDatabase(`sqlite::memory:ai-index-${randomUUID()}`);
    const jobs = new AiIndexRebuildJobStore(db);
    let time = new Date(now);
    const job = await jobs.create(owner, randomUUID(), target, now);
    const first = { jobId: job.id, podKey: indexRebuildPodKey(owner.podUrl), generation: 0 };
    const attempted: string[] = [];
    const indexSource = async ({ source }: { source: string }) => {
      attempted.push(source.slice(owner.podUrl.length));
    };

    const mount = (store: AiIndexRebuildJobStore) => {
      const client = new Inngest({ id: 'index-recovery-test', isDev: true });
      const createFunction = vi.spyOn(client, 'createFunction');
      const rebuild: NonNullable<InngestAiIndexRebuildServiceOptions['executors']['fts']> =
        async (scope, step, { checkpoints }) => {
          const rebuilder = new PodSearchIndexRebuilder({
            batchSize: 2,
            trustedFetch: async (input) => String(input) === owner.podUrl
              ? new Response('<> <http://www.w3.org/ns/ldp#contains> <a.txt>, <b.txt>, <c.txt> .', {
                headers: { 'content-type': 'text/turtle' },
              })
              : new Response('fixture', { headers: { 'content-type': 'text/plain' } }),
            indexTextSource: indexSource,
            indexVectorSource: indexSource,
          });
          if (target === 'fts') await rebuilder.rebuildText(scope, step, checkpoints.fts);
          else await rebuilder.rebuildVector(scope, step, checkpoints.vector);
        };
      new InngestAiIndexRebuildService({
        client, jobs: store, configurationVersion: async () => now, now: () => time,
        executors: { [target]: rebuild },
      });
      const handle = createFunction.mock.calls[0]?.[1] as unknown as (input: {
        event: { data: AiIndexRebuildDelivery };
        step: { run<T>(name: string, callback: () => Promise<T>): Promise<T> };
      }) => Promise<void>;
      return (data: AiIndexRebuildDelivery) => handle({ event: { data }, step: { run: (_name, run) => run() } });
    };

    const interrupted = new Error('process exited before saving the second batch');
    const save = jobs.saveCheckpoint.bind(jobs);
    vi.spyOn(jobs, 'saveCheckpoint').mockImplementation(async (...args) => {
      if (args[2].result.scanned > 2) throw interrupted;
      return save(...args);
    });
    await expect(mount(jobs)(first)).rejects.toBe(interrupted);
    expect(attempted).toEqual(['a.txt', 'b.txt', 'c.txt']);

    const restarted = new AiIndexRebuildJobStore(db);
    time = new Date('2026-11-25T00:02:00.000Z');
    const next = { ...first, generation: 1 };
    await expect(restarted.pendingDeliveries(10, time.toISOString())).resolves.toEqual([next]);
    const deliver = mount(restarted);
    await deliver(first);
    await deliver(next);
    expect(attempted).toEqual(['a.txt', 'b.txt', 'c.txt', 'b.txt', 'c.txt']);
    await expect(restarted.recent(owner, 20)).resolves.toMatchObject({
      pending: 0, recent: [{ id: job.id, status: 'succeeded', progress: 100 }],
    });
  });
});
