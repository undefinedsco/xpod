import { describe, expect, it, vi } from 'vitest';
import { InMemoryStore, type StoreContext } from '../../src/api/chatkit/store';
import { cancelRun } from '../../src/api/runs/RunCancellation';
import { RunStateCenter } from '../../src/api/runs/RunStateCenter';
import { TaskMaterializer } from '../../src/api/tasks/TaskMaterializer';
import type { RunRecordData } from '../../src/api/runs/store';

const context: StoreContext = { userId: 'https://pod.test/alice/profile/card#me',
  auth: { type: 'solid', webId: 'https://pod.test/alice/profile/card#me' } };
const seed = (status: RunRecordData['status']): RunRecordData => ({
  id: 'task/work/2026/10/01/runs.ttl#run_one', thread: 'https://pod.test/alice/.data/task/work/index.ttl#thread',
  workspace: 'https://pod.test/alice/work/', runner: 'pi:pi', status, createdAt: 1, updatedAt: 1,
  metadata: { approvalSessionKey: 'session_one' },
});

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

describe('Run cancellation versus stale Task transitions', () => {
  it.each(['start', 'finish'] as const)('keeps cancellation when %s was already prepared before Stop', async phase => {
    const store = new InMemoryStore<StoreContext>();
    const run = seed(phase === 'start' ? 'queued' : 'running');
    if (phase === 'finish') run.leaseOwner = 'race-worker';
    await store.saveRun(run, context);
    const stale = { ...run };
    const reached = deferred(); const release = deferred();
    if (phase === 'start') {
      const start = store.startClaimedRun.bind(store);
      vi.spyOn(store, 'startClaimedRun').mockImplementation(async (input, ctx) => {
        expect(input.runId).toBe(run.id);
        reached.resolve();
        await release.promise;
        return start(input, ctx);
      });
    } else {
      const finish = store.finishOwnedRun.bind(store);
      vi.spyOn(store, 'finishOwnedRun').mockImplementation(async (proposed, owner, ctx) => {
        expect(proposed).toMatchObject({ id: run.id, status: 'failed', error: 'obsolete failure' });
        expect(owner).toBe('race-worker');
        reached.resolve();
        await release.promise;
        return finish(proposed, owner, ctx);
      });
    }
    const sessions: string[] = [];
    Object.assign(store, { saveRunApprovalSession: async (session: { status: string }) => {
      sessions.push(session.status); return 'https://pod.test/alice/.data/sessions/one.ttl#session';
    } });
    const materializer = new TaskMaterializer({ store, executeRuns: false }) as unknown as {
      markRunStarted(run: RunRecordData, context: StoreContext, diagnostic: { stage: 'mark_run_started' }): Promise<boolean>;
      finishRun(run: RunRecordData, status: RunRecordData['status'], context: StoreContext, error?: string): Promise<boolean>;
    };
    const transition = phase === 'start'
      ? materializer.markRunStarted(stale, context, { stage: 'mark_run_started' })
      : materializer.finishRun(stale, 'failed', context, 'obsolete failure');
    await Promise.race([reached.promise, transition.then(() => {
      throw new Error('Transition finished before the conditional write');
    })]);
    let stopped: RunRecordData;
    try {
      stopped = await cancelRun({ store, runId: run.id, context, resourceIri: () => `https://pod.test/alice/.data/${run.id}` });
    } finally {
      release.resolve();
    }
    const result = await transition;
    expect(await store.loadRun(run.id, context)).toMatchObject({ status: 'cancelled', cancelRequestedAt: stopped.cancelRequestedAt });
    if (phase === 'start') {
      // Rejected conditional starts must leave the caller's stale snapshot untouched.
      expect(result).toBe(false);
      expect(stale).toEqual(run);
    } else {
      expect(result).toBe(true);
      expect(stale).toMatchObject({ status: 'cancelled', cancelRequestedAt: stopped.cancelRequestedAt });
    }
    expect(stale.error).toBeUndefined();
    expect(sessions.every(status => status === 'completed')).toBe(true);
    const steps = await store.loadRunSteps(run.id, context);
    expect(steps.some(step => step.type === 'run.started' || step.type === 'run.failed')).toBe(false);
    expect(steps.some(step => step.type === 'run.cancelled')).toBe(true);
  });
});


describe('Run start audit after concurrent Stop', () => {
  it('does not publish a started event from RunStateCenter after cancellation wins', async () => {
    const store = new InMemoryStore<StoreContext>();
    const run = { ...seed('queued'), metadata: undefined };
    await store.saveRun(run, context);
    const reached = deferred(); const release = deferred();
    const save = store.saveRun.bind(store);
    vi.spyOn(store, 'saveRun').mockImplementation(async (value, ctx) => {
      if (value.status === 'running') { reached.resolve(); await release.promise; }
      await save(value, ctx);
    });
    const subject = new RunStateCenter({ store }) as unknown as {
        markRunStarted(run: RunRecordData, context: StoreContext): Promise<void>;
      };
    const starting = subject.markRunStarted({ ...run }, context);
    await reached.promise;
    await cancelRun({ store, runId: run.id, context, resourceIri: () => `https://pod.test/alice/.data/${run.id}` });
    release.resolve();
    await starting;
    expect((await store.loadRun(run.id, context)).status).toBe('cancelled');
    expect((await store.loadRunSteps(run.id, context)).some(step => step.type === 'run.started')).toBe(false);
  });
});
