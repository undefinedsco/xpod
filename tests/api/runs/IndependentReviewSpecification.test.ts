import { describe, expect, it, vi } from 'vitest';
import {
  acknowledgeSpecification, isSpecificationAcknowledged, observeSpecification,
  type RunSpecification, type SpecificationVersion,
} from '@undefineds.co/models';
import type { StoreContext } from '../../../src/api/chatkit/store';
import { currentReviewEvidence } from '../../../src/api/runs/IndependentReview';
import type { SuperAgentHostStore } from '../../../src/api/runs/SuperAgentHost';
import { TASK_EXECUTION_DEVICE_METADATA } from '../../../src/api/tasks/store';

const workspace = 'https://storage.example/work/';
const document = { specification: workspace + 'brief.md', specEtag: '"v1"' };
const observed = observeSpecification(undefined, document);
const acknowledged = acknowledgeSpecification(observed, observed);
const next = observeSpecification(acknowledged, { ...document, specEtag: '"v2"' });
const reverted = observeSpecification(next, document);
const context = { userId: 'fixture' };

function fixture() {
  const task = { id: 'index.ttl#worker', specification: document.specification, workspace,
    metadata: { agentRole: 'worker', [TASK_EXECUTION_DEVICE_METADATA]: 'device-a' } };
  const run = { id: 'task/worker/2026/12/01/runs.ttl#run_work', task: task.id,
    thread: 'task/worker/index.ttl#thread_worker', workspace, runner: 'pi:pi',
    executionDeviceId: 'device-a', executionAttemptId: 'attempt-a', deliveryState: 'accepted',
    status: 'completed', createdAt: 1, updatedAt: 2, ...acknowledged };
  const row = { id: 'evidence/2026/12/01.ttl#ev_1', task: task.id, about: task.id, run: run.id,
    thread: run.thread, summary: 'Verified checks', evidenceKind: 'test', createdAt: new Date(0), ...observed };
  let live: RunSpecification = acknowledged;
  const sync = vi.fn(async (_context: StoreContext, _input: unknown) => ({
    version: { ...live }, acknowledged: isSpecificationAcknowledged(live), content: 'Authoritative brief',
  }));
  const load = vi.fn(async () => ({ ...run }));
  const list = vi.fn(async () => [{ ...row }]);
  const store = {
    loadCommittedTask: async () => ({ ...task }), loadCommittedRun: load,
    syncWorkerSpecification: sync, listEvidence: list, getPodBaseUrl: async () => 'https://storage.example/',
  } as unknown as SuperAgentHostStore<StoreContext>;
  return { run, task, row, store, list, sync, load,
    update: (v: RunSpecification) => { live = v; },
    check: () => currentReviewEvidence(store, context, run.id, task.id) };
}

describe('reviewing a delivery against the authoritative document', () => {
  it('only observes the exact accepted execution and binds every row to its confirmed revision', async () => {
    const f = fixture();
    const result = await f.check();
    expect(result.version).toStrictEqual(observed);
    expect(f.sync).toHaveBeenCalledWith(context, {
      specification: document.specification, purpose: 'review', attemptId: 'attempt-a',
      deviceId: 'device-a', taskId: f.task.id, runId: f.run.id,
    });
    expect(f.sync.mock.calls.every(([, input]) => !Object.hasOwn(input as object, 'expected'))).toBe(true);
  });

  it.each([next, reverted, acknowledgeSpecification(next, next)])(
    'rejects changed, reverted or otherwise acknowledged document revisions (%j)', async version => {
      const f = fixture();
      f.update(version);
      await expect(f.check()).rejects.toMatchObject({ code: 'REVIEW_CONFLICT' });
      expect(f.sync).toHaveBeenCalledTimes(1);
    });

  it('does not accept a version read by the Worker without its acknowledgement', async () => {
    const f = fixture();
    delete f.run.acknowledgedSpecEtag;
    delete f.run.acknowledgedSpecRevision;
    f.update(observed);
    await expect(f.check()).rejects.toMatchObject({ code: 'REVIEW_CONFLICT' });
  });

  it('requires a trusted observation, never infers freshness from persisted metadata', async () => {
    const f = fixture();
    f.sync.mockRejectedValueOnce(new Error('Document unavailable'));
    await expect(f.check()).rejects.toMatchObject({ code: 'REVIEW_CONFLICT' });
    delete f.store.syncWorkerSpecification;
    await expect(f.check()).rejects.toMatchObject({ code: 'REVIEW_CONFLICT' });
  });

  it.each([
    { executionDeviceId: 'device-b' }, { executionAttemptId: 'attempt-b' }, { deliveryState: 'pending' },
    { status: 'running' }, { task: 'index.ttl#different' }, { runner: 'acp:other' },
    { ...reverted }, { acknowledgedSpecRevision: undefined, acknowledgedSpecEtag: undefined },
  ])('rechecks the accepted execution after observation (%j)', async change => {
    const f = fixture();
    f.load.mockResolvedValueOnce({ ...f.run }).mockResolvedValueOnce({ ...f.run, ...change });
    await expect(f.check()).rejects.toMatchObject({ code: 'REVIEW_CONFLICT' });
  });

  it.each<Partial<SpecificationVersion>>([
    { specification: undefined, specEtag: undefined, specRevision: undefined },
    { specification: workspace + 'other.md' }, { specRevision: 2 }, { specEtag: '"v2"' },
  ])('refuses a partially stale evidence set (%j)', async change => {
    const f = fixture();
    f.list.mockResolvedValue([f.row, { ...f.row, id: 'evidence/2026/12/01.ttl#ev_2', ...change }]);
    await expect(f.check()).rejects.toMatchObject({ code: 'REVIEW_CONFLICT' });
  });

  it('cannot detach the document or replace the assigned device on the Task', async () => {
    const f = fixture();
    f.task.metadata[TASK_EXECUTION_DEVICE_METADATA] = 'device-b';
    await expect(f.check()).rejects.toMatchObject({ code: 'REVIEW_CONFLICT' });
    const other = fixture();
    Object.assign(other.task, { specification: undefined });
    await expect(other.check()).rejects.toMatchObject({ code: 'REVIEW_CONFLICT' });
  });
});
