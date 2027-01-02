import { expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import type { CliAuthContext } from '@undefineds.co/xpod-client';
import { readRunModelReceipt } from '../src/lib/run-model-receipt';
import { executeTaskModelReceiptCommand } from '../src/lib/task-run';

const scope = { runId: 'chat/default/2026/12/30/runs.ttl#run_1',
  webId: 'https://pod.example/alice/profile/card#me', podIri: 'https://pod.example/alice/' };
function fixture() {
  const receipt = { schemaVersion: 1, requestedModel: 'm1', reportedModel: 'm1', nativeSessionId: 'native-1',
    confirmationMethod: 'session-state', adapter: 'acp-exact-model', confirmedAt: 20,
    lifecycle: 'turn-completed', runId: scope.runId, attemptId: 'attempt-1', webId: scope.webId,
    podIri: scope.podIri, deviceId: 'device-1', workspace: 'file:///work/app', executor: 'claude', taskId: `${scope.podIri}.data/task/index.ttl#t1` };
  const snapshot = { runId: scope.runId, status: 'completed', startedAt: 10, completedAt: 30, updatedAt: 30,
    modelReceipt: receipt, version: 2 };
  return { id: scope.runId, task: 'index.ttl#t1', taskIri: receipt.taskId, status: 'completed', startedAt: 10, completedAt: 30, updatedAt: 30,
    workspace: receipt.workspace, runner: 'acp:claude', externalRunId: 'native-1', deliveryState: 'accepted',
    executionDeviceId: 'device-1', executionAttemptId: 'attempt-1',
    executionProjection: { deviceId: 'device-1', attemptId: 'attempt-1', version: 2,
      digest: createHash('sha256').update(JSON.stringify(snapshot)).digest('hex'), snapshot } };
}
function redigest(run: ReturnType<typeof fixture>) {
  run.executionProjection.digest = createHash('sha256').update(JSON.stringify(run.executionProjection.snapshot)).digest('hex');
}

test('committed exact receipt reports requested and executor-confirmed separately', () => {
  expect(readRunModelReceipt(fixture(), scope)).toMatchObject({ confirmation: 'executor-confirmed',
    requestedModel: 'm1', reportedModel: 'm1', evidence: 'executor-protocol' });
  expect(() => readRunModelReceipt(fixture(), scope, 'other')).toThrow('expected requested model');
});
test('legacy or missing receipt never promotes model metadata into confirmation', () => {
  const run = fixture();
  const { executionProjection: marker, ...legacy } = run;
  expect(readRunModelReceipt({ ...legacy, metadata: { model: 'm1', modelReceipt: marker.snapshot.modelReceipt } }, scope))
    .toMatchObject({ confirmation: 'unknown', requestedModel: null, reportedModel: null });
  const { snapshot, ...oldMarker } = marker;
  expect(readRunModelReceipt({ ...run, executionProjection: { ...oldMarker, version: 0 } }, scope).confirmation).toBe('unknown');
  expect(() => readRunModelReceipt({ ...run, executionProjection: { ...marker, version: 0 } }, scope)).toThrow('malformed');
  expect(readRunModelReceipt({ ...run, executionProjection: oldMarker }, scope).confirmation).toBe('unknown');
});
test('Task relation uses the server shared-model IRI while preserving the relative API ID', () => {
  const run = fixture();
  expect(run.task).toBe('index.ttl#t1');
  expect(readRunModelReceipt(run, scope).confirmation).toBe('executor-confirmed');
  for (const mutate of [
    (r: any) => delete r.taskIri,
    (r: any) => delete r.task,
    (r: any) => r.taskIri = 'https://other.example/.data/task/index.ttl#t1',
    (r: any) => { r.taskIri = 'https://other.example/.data/task/index.ttl#t1'; r.executionProjection.snapshot.modelReceipt.taskId = r.taskIri; redigest(r); },
    (r: any) => { r.taskIri = `${scope.podIri}../other/index.ttl#t1`; r.executionProjection.snapshot.modelReceipt.taskId = r.taskIri; redigest(r); },
  ]) {
    const value = fixture(); mutate(value);
    expect(() => readRunModelReceipt(value, scope)).toThrow('malformed');
  }
  const withoutTask: any = fixture();
  delete withoutTask.task; delete withoutTask.taskIri; delete withoutTask.executionProjection.snapshot.modelReceipt.taskId;
  redigest(withoutTask);
  expect(readRunModelReceipt(withoutTask, scope).confirmation).toBe('executor-confirmed');
});
test('canonical transport field reordering keeps the same digest', () => {
  const run = fixture();
  run.executionProjection.snapshot.modelReceipt = Object.fromEntries(Object.entries(run.executionProjection.snapshot.modelReceipt).reverse()) as typeof run.executionProjection.snapshot.modelReceipt;
  run.executionProjection.snapshot = Object.fromEntries(Object.entries(run.executionProjection.snapshot).reverse()) as typeof run.executionProjection.snapshot;
  expect(readRunModelReceipt(run, scope).confirmation).toBe('executor-confirmed');
});
test('reviewed composite adapter accepts a bounded suffix only', () => {
  const run = fixture();
  const r = run.executionProjection.snapshot.modelReceipt;
  r.adapter = 'reviewed-codex-composite'; r.executor = 'codex'; run.runner = 'acp:codex'; r.reportedModel = 'm1[high]';
  redigest(run);
  expect(readRunModelReceipt(run, scope).reportedModel).toBe('m1[high]');
  r.executor = 'claude'; run.runner = 'acp:claude'; redigest(run);
  expect(() => readRunModelReceipt(run, scope)).toThrow('malformed');
  r.executor = 'codex'; run.runner = 'acp:codex';
  for (const reported of ['m10[high]', 'm1', 'm1[high][extra]', 'm1[a b]']) {
    r.reportedModel = reported; redigest(run);
    expect(() => readRunModelReceipt(run, scope)).toThrow('malformed');
  }
});
for (const key of ['runId', 'webId', 'podIri', 'deviceId', 'attemptId', 'workspace', 'executor', 'taskId', 'nativeSessionId']) {
  test(`reject receipt ${key} crossed with another execution even after digest recomputation`, () => {
    const run = fixture();
    (run.executionProjection.snapshot.modelReceipt as Record<string, unknown>)[key] = 'different'; redigest(run);
    expect(() => readRunModelReceipt(run, scope)).toThrow('malformed');
  });
}
for (const [key, value] of [['schemaVersion', 2], ['lifecycle', 'started'], ['confirmedAt', 31], ['confirmedAt', 9],
  ['adapter', 'unreviewed'], ['confirmationMethod', 'agent-info'], ['reportedModel', 'other'], ['rawReply', 'secret']]) {
  test(`reject malformed receipt ${key}=${value}`, () => {
    const run = fixture();
    (run.executionProjection.snapshot.modelReceipt as Record<string, unknown>)[key as string] = value; redigest(run);
    expect(() => readRunModelReceipt(run, scope)).toThrow('malformed');
  });
}
test('tampered snapshot, marker, row and wrong identity fail explicitly', () => {
  for (const mutate of [
    (r: any) => r.executionProjection.digest = '0'.repeat(64),
    (r: any) => r.executionProjection.version++,
    (r: any) => r.executionProjection.snapshot = null,
    (r: any) => r.executionProjection.snapshot.modelReceipt = undefined,
    (r: any) => r.executionProjection.snapshot.extra = 'raw',
    (r: any) => r.updatedAt++,
    (r: any) => r.executionDeviceId = 'different',
    (r: any) => r.executionAttemptId = 'different',
    (r: any) => r.status = 'running',
  ]) {
    const run = fixture(); mutate(run);
    expect(() => readRunModelReceipt(run, scope)).toThrow('malformed');
  }
  expect(() => readRunModelReceipt(fixture(), { ...scope, webId: 'other' })).toThrow('malformed');
});
test('GET uses current human auth, selected Pod and committed no-cache read; HTTP failure never becomes unknown', async () => {
  const auth = { baseUrl: 'https://api.example/', webId: scope.webId, podRoot: scope.podIri,
    baseIri: scope.podIri, accessToken: 'fixture-only-token' } as CliAuthContext;
  const calls: { url: string; init?: RequestInit }[] = [];
  const authCalls: unknown[] = [];
  const options = { url: 'https://override-api.example/',
    requireAuthImpl: async (options: { url?: string }) => { authCalls.push(options); return auth; },
    fetchImpl: (async (url, init) => {
    calls.push({ url: String(url), init }); return Response.json({ run: fixture() });
  }) as typeof fetch };
  expect((await executeTaskModelReceiptCommand(scope.runId, options)).confirmation).toBe('executor-confirmed');
  expect(calls).toHaveLength(1);
  expect(authCalls).toEqual([{}]);
  expect(calls[0].url).toBe(`https://override-api.example/v1/runs/${encodeURIComponent(scope.runId)}?committed=true`);
  expect(calls[0].init).toMatchObject({ method: 'GET', cache: 'no-store', headers: {
    Authorization: 'Bearer fixture-only-token', 'X-Xpod-Pod-Url': scope.podIri } });
  expect((await executeTaskModelReceiptCommand(scope.runId, { ...options, url: undefined })).confirmation).toBe('executor-confirmed');
  expect(calls).toHaveLength(2);
  expect(calls[1].url).toBe(`https://api.example/v1/runs/${encodeURIComponent(scope.runId)}?committed=true`);
  expect(authCalls).toEqual([{}, {}]);
  await expect(executeTaskModelReceiptCommand(scope.runId, { ...options,
    fetchImpl: (async () => Response.json({ error: 'Committed read unavailable' }, { status: 503 })) as typeof fetch,
  })).rejects.toThrow('Committed read unavailable');
});
test('CLI exposes read-only model-receipt help without credentials', () => {
  const core = new URL('../src/core.ts', import.meta.url).pathname;
  const result = spawnSync('bun', ['-e', `import {runCli} from ${JSON.stringify(core)}; await runCli(['task','model-receipt','--help']);`], { encoding: 'utf8', timeout: 10000 });
  expect(result.status).toBe(0); expect(result.stdout).toContain('executor protocol'); expect(result.stdout).toContain('runId');
});
