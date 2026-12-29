import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createSqliteRuntime } from '../../../packages/xpod-afs/src/sqlite/SqliteRuntime';
import {
  LocalRunDispatchStore, isDispatchInExecutionPod, parsePendingLocalRun, validateLocalRunDispatch,
  type LocalRunDispatch,
} from '../../../src/api/runs/LocalRunDispatchStore';
import { createScheduledRunHttpTransport } from '../../../src/api/runs/LocalRunDelivery';
import { acceptScheduledLocalRun, projectPendingManualLocalRun, type ManualLocalRunReference } from '../../../src/api/runs/ScheduledLocalRun';
import { TASK_EXECUTION_DEVICE_METADATA, type TaskRecordData } from '../../../src/api/tasks/store';

const pod = 'https://pod.test/owner/';
const scope = { webId: 'https://id.test/owner#me', podIri: pod, deviceId: 'execution-device' };
const specification = `${pod}work/specification.md`;
const request = (): LocalRunDispatch => ({
  requestId: 'work-request', runId: 'task/worker/2026/12/01/runs.ttl#run_one', targetDeviceId: scope.deviceId,
  body: 'Read the selected specification',
  projection: { thread: `${pod}.data/task/worker/index.ttl#thread`, workspace: `${pod}work/`,
    runner: 'pi:pi', task: `${pod}.data/task/index.ttl#worker`, createdAt: 1, specification },
});
const cleanups: Array<() => void> = [];
afterEach(() => { while (cleanups.length) cleanups.pop()!(); });

function fixture() {
  mkdirSync('.test-data/specification-seed', { recursive: true });
  const directory = mkdtempSync(join('.test-data/specification-seed', 'seed-'));
  const runtime = createSqliteRuntime();
  let db = runtime.openDatabase(join(directory, 'dispatch.sqlite'));
  const store = () => new LocalRunDispatchStore(db, scope);
  cleanups.push(() => { db.close(); rmSync(directory, { recursive: true }); });
  return { store,
    reopen() { db.close(); db = runtime.openDatabase(join(directory, 'dispatch.sqlite')); },
    alterAccepted(projection: object) {
      db.prepare('UPDATE local_run_accepted SET projection = ?').run(JSON.stringify(projection));
    },
  };
}

describe('authoritative specification seeds', () => {
  it('retains the selected document across outgoing, accepted and restarted projection reads', () => {
    const f = fixture(); const store = f.store(); const input = request();
    store.stage(input);
    expect(store.pendingTo(scope.deviceId)?.projection.specification).toBe(specification);
    expect(store.pendingProjection(input.requestId)?.projection.specification).toBe(specification);
    expect(store.pendingProjections()[0].projection.specification).toBe(specification);
    store.accept(input, scope);
    f.reopen();
    expect(f.store().requireProjection(input.runId, scope).seed.specification).toBe(specification);
    expect(f.store().scheduledReceiptForScope(input.requestId, scope)?.projection.specification).toBe(specification);
  });

  it('keeps document versions and acknowledgements out of an origin seed', () => {
    const f = fixture(); const input = { ...request(), projection: { ...request().projection,
      specEtag: '"untrusted"', specRevision: 9, acknowledgedSpecEtag: '"untrusted"', acknowledgedSpecRevision: 9 } };
    const seed = validateLocalRunDispatch(input);
    expect(seed.specification).toBe(specification);
    for (const key of ['specEtag', 'specRevision', 'acknowledgedSpecEtag', 'acknowledgedSpecRevision']) {
      expect(seed).not.toHaveProperty(key);
    }
    f.store().accept(input, scope);
    expect(f.store().requireProjection(input.runId, scope).seed).toEqual(seed);
    expect(() => parsePendingLocalRun({ requestId: input.requestId, runId: input.runId,
      targetDeviceId: input.targetDeviceId, projection: input.projection })).toThrow();
  });

  it('revalidates stored seed reads and never returns injected acknowledgement fields', () => {
    const f = fixture(); const input = request();
    f.store().accept(input, scope);
    f.alterAccepted({ ...input.projection, acknowledgedSpecEtag: '"forged"', acknowledgedSpecRevision: 4 });
    expect(f.store().requireProjection(input.runId, scope).seed).not.toHaveProperty('acknowledgedSpecRevision');
    f.alterAccepted({ ...input.projection, specification: 'https://foreign.test/spec.md' });
    expect(() => f.store().requireProjection(input.runId, scope)).toThrow();
  });

  it.each([
    'https://foreign.test/spec.md', `${pod}outside/spec.md`, `${specification}#part`,
    `${specification}?version=1`, `${pod}work/../spec.md`, `${pod}work/%2e%2e/spec.md`,
    `${pod}work/%252e%252e/spec.md`, `${pod}work/.private/spec.md`, `${pod}work/credentials/spec.md`,
    `${pod}work/spec.acl`, 'relative-spec.md',
  ])('refuses an unauthorized or noncanonical specification %s', value => {
    const f = fixture(); const input = { ...request(), projection: { ...request().projection, specification: value } };
    expect(isDispatchInExecutionPod(input, pod)).toBe(false);
    expect(() => f.store().stage(input)).toThrow();
    expect(() => f.store().accept(input, scope)).toThrow();
  });

  it.each([{ task: undefined }, { task: 'https://foreign.test/.data/task/index.ttl#worker' }, { runner: 'acp:codex' }])(
    'requires a Pi Task in the authorized Pod (%j)', patch => {
      const f = fixture(); const input = { ...request(), projection: { ...request().projection, ...patch } };
      expect(() => f.store().accept(input, scope)).toThrow();
    },
  );

  it('does not allow a tracked Run to replace its accepted execution attempt', () => {
    const f = fixture(); const input = request(); const original = f.store().accept(input, scope);
    expect(() => f.store().handoffWorkerInboxToAttempt({ runId: input.runId, newAttemptId: 'replacement' })).toThrow();
    expect(f.store().requireProjection(input.runId, scope).receipt.attemptId).toBe(original.attemptId);
  });

  it('preserves untracked dispatch and attempt-handoff behavior', () => {
    const f = fixture(); const input = request(); delete input.projection.specification;
    const original = f.store().accept(input, scope);
    expect(f.store().requireProjection(input.runId, scope).seed.specification).toBeUndefined();
    expect(f.store().handoffWorkerInboxToAttempt({ runId: input.runId, newAttemptId: 'replacement' }))
      .toMatchObject({ previousAttemptId: original.attemptId });
  });
});

const task = (): TaskRecordData => ({
  id: 'index.ttl#worker', prompt: 'Follow the document', thread: 'task/worker/index.ttl#thread',
  workspace: `${pod}work/`, runner: 'pi:pi', status: 'active', triggerKind: 'once', specification,
  metadata: { agentRole: 'worker', parentTaskId: 'index.ttl#parent', [TASK_EXECUTION_DEVICE_METADATA]: scope.deviceId },
  authBinding: { id: 'fixture-binding', kind: 'solid-client-credentials', webId: scope.webId,
    clientId: 'fixture-client', status: 'active', createdAt: 1 },
  createdAt: 1, updatedAt: 1,
});
const reference: ManualLocalRunReference = {
  kind: 'scheduled-task', schedule: 'manual', taskId: 'index.ttl#worker', targetDeviceId: scope.deviceId,
  invocationId: 'xpod-once-worker', scheduledFor: 1,
};

describe('scheduled specification propagation', () => {
  it('takes the specification from the authorized Task for pending and accepted seeds', async () => {
    expect(projectPendingManualLocalRun(reference, task(), scope).projection.specification).toBe(specification);
    const f = fixture();
    const result = await acceptScheduledLocalRun({
      reference, scope, receipt: async () => undefined, loadTask: async () => task(),
      accept: async input => f.store().accept(input, scope),
    });
    expect(result.projection.specification).toBe(specification);
    expect(f.store().requireProjection(result.runId, scope).seed.specification).toBe(specification);
  });

  it('rejects a Task whose specification is outside its authorized Pod', () => {
    expect(() => projectPendingManualLocalRun(reference, { ...task(), specification: 'https://foreign.test/spec.md' }, scope))
      .toThrow();
  });

  it('preserves only the specification URI in an authenticated scheduled receipt', async () => {
    const input = request();
    const transport = createScheduledRunHttpTransport(new URL('https://execution.test/'), vi.fn(async () =>
      Response.json({ requestId: input.requestId, runId: input.runId, targetDeviceId: input.targetDeviceId,
        attemptId: 'accepted-attempt', projection: { ...input.projection, specEtag: '"foreign-version"',
          specRevision: 12, acknowledgedSpecEtag: '"foreign-version"', acknowledgedSpecRevision: 12 } })) as typeof fetch);
    const receipt = await transport(reference);
    expect(receipt.projection.specification).toBe(specification);
    expect(receipt.projection).not.toHaveProperty('specEtag');
    expect(receipt.projection).not.toHaveProperty('acknowledgedSpecRevision');
  });

  it('rejects a scheduled receipt carrying a specification outside its workspace', async () => {
    const input = request();
    const transport = createScheduledRunHttpTransport(new URL('https://execution.test/'), vi.fn(async () =>
      Response.json({ requestId: input.requestId, runId: input.runId, targetDeviceId: input.targetDeviceId,
        attemptId: 'accepted-attempt', projection: { ...input.projection, specification: `${pod}other/spec.md` } })) as typeof fetch);
    await expect(transport(reference)).rejects.toThrow();
  });
});
