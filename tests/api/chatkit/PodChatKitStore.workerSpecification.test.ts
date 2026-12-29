import { describe, expect, it, vi } from 'vitest';
import { drizzle } from '@undefineds.co/drizzle-solid';
import { DataFactory, Parser, Writer } from 'n3';
import { PodChatKitStore } from '../../../src/api/chatkit/pod-store';
import type { StoreContext } from '../../../src/api/chatkit/store';
import { Run } from '../../../src/api/runs/schema';
import { Task } from '../../../src/api/tasks/schema';
import { TASK_EXECUTION_DEVICE_METADATA, type TaskRecordData } from '../../../src/api/tasks/store';
import { ormInsertQuads } from '../../../src/shared/orm-insert-quads';
import type { LocalRunDispatchStore, LocalRunProjectionSeed } from '../../../src/api/runs/LocalRunDispatchStore';
import type { WorkerSpecificationInput } from '../../../src/api/runs/WorkerSpecification';

const pod = 'https://pod.example/alice/';
const workspace = `${pod}workspaces/default/`;
const specification = `${workspace}spec.md`;
const runId = 'task/fixture/2026/12/27/runs.ttl#run_worker';
const taskId = 'index.ttl#task_fixture';
const runIri = `${pod}.data/${runId}`;
const taskIri = `${pod}.data/task/${taskId}`;
const runDocument = runIri.split('#')[0];
const taskDocument = taskIri.split('#')[0];
const input: WorkerSpecificationInput = { runId, taskId, attemptId: 'attempt-original', deviceId: 'device-original', specification };
const v1 = { specification, specEtag: '"spec-v1"', specRevision: 1 };
const marker = { version: 1, digest: '1'.repeat(64), deviceId: input.deviceId, attemptId: input.attemptId, specification };

function fixture() {
  const documents = new Map<string, string>();
  const calls: Array<{ url: string; method: string }> = [];
  let runRevision = 1;
  let specEtag = v1.specEtag;
  let runEtag: string | undefined;
  let specificationResponse: (() => Response) | undefined;
  let beforeWrite: (() => 'conflict' | void) | undefined;
  let afterWrite: (() => void) | undefined;
  const fetch = (async (url: RequestInfo | URL, init?: RequestInit) => {
    const target = String(url);
    calls.push({ url: target, method: init?.method ?? 'GET' });
    init?.signal?.throwIfAborted();
    if (target === specification) {
      expect(init?.redirect).toBe('error');
      expect(init?.cache).toBe('no-store');
      return specificationResponse?.() ?? new Response('Current authoritative specification', {
        headers: { 'content-type': 'text/markdown; charset=utf-8', etag: specEtag },
      });
    }
    if (init?.method === 'PUT') {
      expect(target).toBe(runDocument);
      expect(new Headers(init.headers).get('if-match')).toBe(`"run-${runRevision}"`);
      const action = beforeWrite?.();
      if (action === 'conflict') { runRevision += 1; return new Response(null, { status: 412 }); }
      documents.set(target, String(init.body));
      runRevision += 1;
      afterWrite?.();
      return new Response(null, { status: 204 });
    }
    const body = documents.get(target);
    if (body === undefined) throw new Error(`Unexpected Pod read: ${target}`);
    return new Response(body, { headers: { 'content-type': 'text/turtle', etag: target === runDocument ? runEtag ?? `"run-${runRevision}"` : '"task"' } });
  }) as typeof globalThis.fetch;
  const db = drizzle({ fetch, info: { webId: `${pod}profile/card#me`, isLoggedIn: true } } as never, {
    podUrl: pod, schema: { run: Run, task: Task },
  });
  const context = { _cachedDb: db, _cachedFetch: fetch, _cachedPodBaseUrl: pod,
    auth: { type: 'solid', webId: `${pod}profile/card#me`, clientId: 'fixture', clientSecret: 'fixture' },
  } as StoreContext;
  const write = (resource: typeof Run | typeof Task, id: string, values: Record<string, unknown>) => {
    const iri = resource === Run ? runIri : taskIri;
    const document = iri.split('#')[0];
    const query = db.insert(resource as typeof Run).values({ id, ...values } as never).toSPARQL().query;
    const quads = ormInsertQuads(query, document, () => true);
    quads.push(DataFactory.quad(DataFactory.namedNode(`${document}#unrelated`), DataFactory.namedNode('urn:keep'), DataFactory.literal('untouched')));
    documents.set(document, new Writer({ format: 'Turtle' }).quadsToString(quads));
  };
  const run = { thread: `${pod}.data/task/fixture/index.ttl#thread_1`, task: taskIri, workspace,
    runner: 'pi:pi', status: 'running', createdAt: '2026-12-27T00:00:00Z', updatedAt: '2026-12-27T00:00:00Z',
    metadata: { xpodRunProjection: marker },
  };
  const task = { instruction: 'Execute specification', workspace, runner: 'pi:pi', specification,
    status: 'active', createdAt: '2026-12-27T00:00:00Z', updatedAt: '2026-12-27T00:00:00Z',
    metadata: { [TASK_EXECUTION_DEVICE_METADATA]: input.deviceId },
  };
  const seedRun = (patch: Record<string, unknown> = {}) => write(Run, runId, { ...run, ...patch });
  const seedTask = (patch: Record<string, unknown> = {}) => write(Task, taskId, {
    ...task, ...patch, metadata: { ...(patch.metadata as Record<string, unknown> ?? task.metadata),
      xpod: { runner: patch.runner ?? task.runner } },
  });
  seedRun(); seedTask();
  const store = new PodChatKitStore({});
  const sync = (patch: Partial<WorkerSpecificationInput> = {}, signal?: AbortSignal) => store.syncWorkerSpecification(context, { ...input, ...patch }, signal);
  const readRun = () => store.loadCommittedRun(runId, context);
  return { store, context, sync, readRun, seedRun, seedTask, calls, documents,
    setSpec(etag: string) { specEtag = etag; },
    setRunEtag(etag: string) { runEtag = etag; },
    respondSpec(response: () => Response) { specificationResponse = response; },
    beforeWrite(callback?: () => 'conflict' | void) { beforeWrite = callback; },
    afterWrite(callback?: () => void) { afterWrite = callback; },
    writes() { return calls.filter(call => call.method === 'PUT').length; },
  };
}

describe('Pod worker specification authority', () => {
  it('observes a complete current version without acknowledgement, then confirms only the matching original attempt', async () => {
    const f = fixture();
    await expect(f.store.loadCommittedTask(taskId, f.context, undefined, { resolveThread: false })).resolves.toMatchObject({ specification, workspace, runner: 'pi:pi', metadata: { [TASK_EXECUTION_DEVICE_METADATA]: input.deviceId } });
    await expect(f.sync()).resolves.toEqual({ version: v1, content: 'Current authoritative specification', acknowledged: false });
    expect(await f.readRun()).toMatchObject(v1);
    const written = f.writes();
    await f.sync();
    expect(f.writes()).toBe(written);
    const confirmed = await f.sync({ expected: v1 });
    expect(confirmed.acknowledged).toBe(true);
    expect(await f.readRun()).toMatchObject({ ...v1, acknowledgedSpecEtag: v1.specEtag, acknowledgedSpecRevision: 1 });
    const quads = new Parser({ baseIRI: runDocument }).parse(f.documents.get(runDocument)!);
    expect(quads.some(quad => quad.predicate.value === 'urn:keep' && quad.object.value === 'untouched')).toBe(true);
  });

  it('never acknowledges a first observation through an expected-version guess', async () => {
    const f = fixture();
    await expect(f.sync({ expected: v1 })).rejects.toThrow('Read and acknowledge');
    expect(await f.readRun()).toMatchObject(v1);
    expect((await f.readRun()).acknowledgedSpecRevision).toBeUndefined();
  });

  it('advances revisions on A → B → A without reviving the old acknowledgement', async () => {
    const f = fixture();
    await f.sync(); await f.sync({ expected: v1 });
    f.setSpec('"spec-v2"');
    await expect(f.sync({ expected: v1 })).rejects.toThrow('Read and acknowledge');
    expect(await f.readRun()).toMatchObject({ specRevision: 2, specEtag: '"spec-v2"', acknowledgedSpecRevision: 1 });
    f.setSpec(v1.specEtag);
    const current = await f.sync();
    expect(current).toMatchObject({ version: { specRevision: 3, specEtag: v1.specEtag }, acknowledged: false });
    await expect(f.sync({ expected: v1 })).rejects.toThrow('Read and acknowledge');
  });

  it.each([
    { attemptId: 'another-attempt' }, { deviceId: 'another-device' }, { taskId: 'index.ttl#task_other' },
    { taskId: 'https://foreign.example/.data/task/index.ttl#task_fixture' },
    { specification: `${pod}workspaces/other/spec.md` },
    { specification: 'https://foreign.example/spec.md' },
  ])('rejects a mismatched receipt before reading the selected file: %j', async patch => {
    const f = fixture();
    await expect(f.sync(patch)).rejects.toThrow();
    expect(f.calls.some(call => call.url === specification)).toBe(false);
    expect(f.writes()).toBe(0);
  });

  it.each([
    { specification: `${workspace}replacement.md` }, { workspace: `${pod}workspaces/other/` },
    { runner: 'codex:codex' }, { status: 'cancelled' },
    { metadata: { [TASK_EXECUTION_DEVICE_METADATA]: 'another-device' } },
    { metadata: { [TASK_EXECUTION_DEVICE_METADATA]: input.deviceId, superseded: true } },
  ])('rejects changed committed Task authority: %j', async patch => {
    const f = fixture(); f.seedTask(patch);
    await expect(f.sync()).rejects.toThrow('committed Task');
    expect(f.writes()).toBe(0);
  });

  it.each(['completed', 'failed', 'cancelled'])('refuses executor access after Run is %s', async status => {
    const f = fixture(); f.seedRun({ status });
    await expect(f.sync()).rejects.toThrow('stopped execution');
    expect(f.writes()).toBe(0);
  });

  it('lets reviewers observe a completed execution but never acknowledge or change its ownership/status', async () => {
    const f = fixture();
    f.seedRun({ ...v1, acknowledgedSpecEtag: v1.specEtag, acknowledgedSpecRevision: 1, status: 'completed' });
    f.seedTask({ status: 'completed' });
    f.setSpec('"spec-v2"');
    await expect(f.sync({ purpose: 'review', expected: v1 })).rejects.toThrow('reviewer cannot acknowledge');
    expect(f.calls).toHaveLength(0);
    expect(await f.sync({ purpose: 'review' })).toMatchObject({ acknowledged: false, version: { specRevision: 2 } });
    expect(await f.readRun()).toMatchObject({ status: 'completed', executionDeviceId: input.deviceId,
      executionAttemptId: input.attemptId, acknowledgedSpecRevision: 1 });
  });

  it('refuses a cancellation request even before the execution reaches its terminal state', async () => {
    const f = fixture(); f.seedRun({ cancelRequestedAt: '2026-12-27T00:01:00Z' });
    await expect(f.sync()).rejects.toThrow('stopped execution');
    expect(f.writes()).toBe(0);
  });

  it('re-reads the specification inside every conditional-write retry', async () => {
    const f = fixture();
    f.beforeWrite(() => { f.beforeWrite(); f.setSpec('"spec-v2"'); return 'conflict'; });
    expect(await f.sync()).toMatchObject({ version: { specEtag: '"spec-v2"', specRevision: 1 }, acknowledged: false });
    expect(f.calls.filter(call => call.url === specification)).toHaveLength(2);
    const conflict = f.calls.findIndex(call => call.method === 'PUT');
    expect(f.calls.slice(0, conflict).some(call => call.url === taskDocument)).toBe(true);
    expect(f.calls.slice(conflict + 1).some(call => call.url === taskDocument)).toBe(true);
  });

  it('rechecks changed Task authority after a 412 instead of replaying the old acknowledgement', async () => {
    const f = fixture(); await f.sync();
    f.beforeWrite(() => { f.beforeWrite(); f.seedTask({ status: 'cancelled' }); return 'conflict'; });
    await expect(f.sync({ expected: v1 })).rejects.toThrow('committed Task');
    expect((await f.readRun()).acknowledgedSpecRevision).toBeUndefined();
  });

  it('does not report an acknowledgement after the file changes immediately after its conditional write', async () => {
    const f = fixture(); await f.sync();
    f.afterWrite(() => { f.afterWrite(); f.setSpec('"spec-v2"'); });
    await expect(f.sync({ expected: v1 })).rejects.toThrow('Read and acknowledge');
    expect(await f.readRun()).toMatchObject({ specRevision: 2, acknowledgedSpecRevision: 1 });
  });

  it('does not report an acknowledgement when Task authority changes after its write', async () => {
    const f = fixture(); await f.sync();
    f.afterWrite(() => { f.afterWrite(); f.seedTask({ status: 'cancelled' }); });
    await expect(f.sync({ expected: v1 })).rejects.toThrow('committed Task');
  });

  it.each([
    () => new Response('body', { headers: { 'content-type': 'text/markdown', etag: 'W/"weak"' } }),
    () => new Response('body', { status: 206, headers: { 'content-type': 'text/markdown', etag: '"partial"' } }),
    () => new Response('', { headers: { 'content-type': 'text/markdown', etag: '"empty"' } }),
    () => new Response(null, { status: 302, headers: { location: 'https://foreign.example/spec.md' } }),
  ])('fails closed on unavailable complete strongly versioned specification %#', async response => {
    const f = fixture(); f.respondSpec(response);
    await expect(f.sync()).rejects.toThrow('specification is unavailable');
    expect(f.writes()).toBe(0);
  });

  it('recovers a lost acknowledgement response by reading the already committed version', async () => {
    const f = fixture(); await f.sync();
    f.afterWrite(() => { f.afterWrite(); throw new Error('Lost acknowledgement response'); });
    await expect(f.sync({ expected: v1 })).rejects.toThrow('Lost acknowledgement response');
    const writes = f.writes();
    expect(await f.sync({ expected: v1 })).toMatchObject({ version: v1, acknowledged: true });
    expect(f.writes()).toBe(writes);
  });

  it.each(['duplicate', 'wrong datatype', 'noncanonical integer'])('refuses %s persisted specification terms', async mode => {
    const f = fixture(); f.seedRun(v1);
    const quads = new Parser({ baseIRI: runDocument }).parse(f.documents.get(runDocument)!);
    const predicate = Run.columns.specRevision.options.predicate!;
    const index = quads.findIndex(quad => quad.subject.value === runIri && quad.predicate.value === predicate);
    const replacement = DataFactory.quad(DataFactory.namedNode(runIri), DataFactory.namedNode(predicate),
      mode === 'noncanonical integer' ? DataFactory.literal('01', DataFactory.namedNode('http://www.w3.org/2001/XMLSchema#integer'))
        : DataFactory.literal('1', DataFactory.namedNode('http://www.w3.org/2001/XMLSchema#boolean')));
    if (mode === 'duplicate') quads.push(replacement);
    else quads[index] = replacement;
    f.documents.set(runDocument, new Writer({ format: 'Turtle' }).quadsToString(quads));
    await expect(f.sync()).rejects.toThrow();
    expect(f.writes()).toBe(0);
  });

  it('does not write after cancellation during the specification read', async () => {
    const f = fixture(); const controller = new AbortController();
    f.respondSpec(() => { controller.abort(); return new Response('body', { headers: { etag: v1.specEtag, 'content-type': 'text/plain' } }); });
    await expect(f.sync({}, controller.signal)).rejects.toThrow();
    expect(f.writes()).toBe(0);
  });

  it('requires the Run document strong ETag before any specification operation', async () => {
    const f = fixture(); f.setRunEtag('W/"weak"');
    await expect(f.sync()).rejects.toThrow('strong document ETag');
    expect(f.writes()).toBe(0);
  });

  it('rejects already aborted operations without a fetch', async () => {
    const f = fixture(); const controller = new AbortController(); controller.abort();
    await expect(f.sync({}, controller.signal)).rejects.toThrow();
    expect(f.calls).toHaveLength(0);
  });
});


describe('accepted specification projection', () => {
  const scope = { webId: `${pod}profile/card#me`, podIri: pod, deviceId: input.deviceId };
  const receipt = { requestId: 'request-original', runId, targetDeviceId: input.deviceId, attemptId: input.attemptId };
  const seed: LocalRunProjectionSeed = { thread: `${pod}.data/task/fixture/index.ttl#thread_1`,
    workspace, task: taskIri, runner: 'pi:pi', createdAt: 1798329600, specification };
  const dispatch = (projection: LocalRunProjectionSeed): Pick<LocalRunDispatchStore, 'requireProjection' | 'confirmProjectionInitialized'> => ({
    requireProjection: () => ({ receipt, seed: projection }), confirmProjectionInitialized: vi.fn(),
  });

  it('preserves the selected specification and acknowledgement across status projections', async () => {
    const f = fixture(); await f.sync(); await f.sync({ expected: v1 });
    await f.store.projectRunStatus({ runId, version: 2, status: 'running', updatedAt: 1798329601 },
      { ...scope, attemptId: input.attemptId }, f.context);
    expect(await f.sync()).toMatchObject({ version: v1, acknowledged: true });
  });

  it('ignores an acknowledgement supplied through the ordinary Run save path', async () => {
    const f = fixture(); await f.sync();
    await f.store.saveRun({ ...await f.readRun(), acknowledgedSpecEtag: v1.specEtag, acknowledgedSpecRevision: 1 }, f.context);
    expect((await f.readRun()).acknowledgedSpecRevision).toBeUndefined();
  });

  it('replays only the same accepted specification selection', async () => {
    const f = fixture();
    await expect(f.store.initializeAcceptedRun(dispatch(seed), runId, scope, f.context)).resolves.toEqual(receipt);
    await expect(f.store.initializeAcceptedRun(dispatch({ ...seed, specification: `${workspace}replacement.md` }), runId, scope, f.context))
      .rejects.toThrow('another execution attempt');
    expect(f.writes()).toBe(0);
  });

  it.each([
    { specification: 'https://foreign.example/spec.md' },
    { task: 'https://foreign.example/.data/task/index.ttl#task_fixture' },
    { specification: `${workspace}.env` },
    { runner: 'codex:codex' },
  ])('rejects an unauthorized specification seed before writing the Pod: %j', async patch => {
    const f = fixture();
    await expect(f.store.initializeAcceptedRun(dispatch({ ...seed, ...patch }), runId, scope, f.context)).rejects.toThrow();
    expect(f.writes()).toBe(0);
  });
});


describe('Task specification binding on ordinary saves', () => {
  function savedTask(initial: Record<string, unknown> | undefined) {
    let row: Record<string, unknown> | undefined = initial && { id: taskId, ...initial };
    let beforeUpdate: (() => void) | undefined;
    const update = vi.fn(async (_resource: unknown, _id: string, values: Record<string, unknown>) => {
      beforeUpdate?.();
      row = { ...row, ...values };
    });
    const insert = vi.fn(() => ({ values: async (values: Record<string, unknown>) => { row = { ...values }; } }));
    const db = { findById: vi.fn(async () => row && { ...row }), updateById: update, insert };
    const context = { _cachedDb: db, _cachedPodBaseUrl: pod } as StoreContext;
    const store = new PodChatKitStore({});
    const task = (patch: Partial<TaskRecordData> = {}): TaskRecordData => ({
      id: taskId, prompt: 'Update task notes', thread: '', workspace, runner: 'pi:pi',
      status: 'active', triggerKind: 'once', createdAt: 1798329600, updatedAt: 1798329601, ...patch,
    });
    return { store, context, task, update, insert, row: () => row,
      beforeUpdate(callback: () => void) { beforeUpdate = callback; },
      setSpecification(value: string) { row = { ...row, specification: value }; },
    };
  }

  it('preserves a selected document when a stale caller omits it and returns the existing binding', async () => {
    const f = savedTask({ specification });
    const task = f.task();
    await f.store.saveTask(task, f.context);
    expect(f.row()?.specification).toBe(specification);
    expect(task.specification).toBe(specification);
    expect(f.update.mock.calls[0][2]).not.toHaveProperty('specification');
  });

  it('allows ordinary field edits with the same selection without rewriting the specification predicate', async () => {
    const f = savedTask({ specification });
    await f.store.saveTask(f.task({ specification, title: 'Renamed' }), f.context);
    expect(f.row()).toMatchObject({ specification, title: 'Renamed' });
    expect(f.update.mock.calls[0][2]).not.toHaveProperty('specification');
  });

  it.each([`${workspace}replacement.md`, '', null])('refuses an explicit change or deletion: %j', async selected => {
    const f = savedTask({ specification });
    await expect(f.store.saveTask(f.task({ specification: selected as string }), f.context)).rejects.toThrow('specification');
    expect(f.update).not.toHaveBeenCalled();
    expect(f.row()?.specification).toBe(specification);
  });

  it('keeps existing unconfigured Tasks unconfigured on an ordinary save', async () => {
    const f = savedTask({ title: 'Old task' });
    const task = f.task({ title: 'Changed title' });
    await f.store.saveTask(task, f.context);
    expect(f.row()?.specification).toBeUndefined();
    expect(task.specification).toBeUndefined();
    expect(f.row()?.title).toBe('Changed title');
    expect(f.update.mock.calls[0][2]).not.toHaveProperty('specification');
  });

  it('refuses to install a specification on an existing unconfigured Task through ordinary save', async () => {
    const f = savedTask({ title: 'Old task' });
    await expect(f.store.saveTask(f.task({ specification }), f.context)).rejects.toThrow('specification');
    expect(f.update).not.toHaveBeenCalled();
    expect(f.row()?.specification).toBeUndefined();
  });

  it('allows the explicit typed selection when creating a new Task', async () => {
    const f = savedTask(undefined);
    await f.store.saveTask(f.task({ specification }), f.context);
    expect(f.row()?.specification).toBe(specification);
    expect(f.insert).toHaveBeenCalledOnce();
  });

  it('does not erase a binding installed concurrently after an unconfigured Task was read', async () => {
    const f = savedTask({ title: 'Old task' });
    f.beforeUpdate(() => f.setSpecification(specification));
    await f.store.saveTask(f.task(), f.context);
    expect(f.row()?.specification).toBe(specification);
    expect(f.update.mock.calls[0][2]).not.toHaveProperty('specification');
  });

  it.each(['specification', 'specEtag', 'specRevision', 'acknowledgedSpecEtag', 'acknowledgedSpecRevision'])
    ('refuses metadata authority field %s on an unconfigured Task', async key => {
      for (const metadata of [{ [key]: key === 'specification' ? specification : 1 }, { xpod: { [key]: 1 } }]) {
        const f = savedTask({ title: 'Old task' });
        await expect(f.store.saveTask(f.task({ metadata }), f.context)).rejects.toThrow('metadata');
        expect(f.update).not.toHaveBeenCalled();
        expect(f.row()?.specification).toBeUndefined();
      }
    });

  it('preserves unrelated application metadata while protecting the selected document', async () => {
    const f = savedTask({ specification });
    await f.store.saveTask(f.task({ metadata: { note: 'keep', xpod: { custom: true } } }), f.context);
    expect(f.row()).toMatchObject({ specification, metadata: { note: 'keep', xpod: { custom: true, runner: 'pi:pi' } } });
  });
});
