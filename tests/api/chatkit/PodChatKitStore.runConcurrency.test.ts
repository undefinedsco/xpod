import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { Parser } from 'n3';
import { createSqliteRuntime } from '../../../packages/xpod-afs/src/sqlite/SqliteRuntime';
import { RunProjectionOutbox, validateRunProjection } from '../../../src/api/runs/RunProjectionOutbox';
import { drizzle } from '@undefineds.co/drizzle-solid';
import { sessionResource } from '@undefineds.co/models';
import { PodChatKitStore } from '../../../src/api/chatkit/pod-store';
import type { ClientToolContinuationClaim, StoreContext } from '../../../src/api/chatkit/store';
import { Run } from '../../../src/api/runs/schema';
import type { RunRecordData } from '../../../src/api/runs/store';

const pod = 'https://pod.test/alice/';
const owner = `${pod}profile/card#me`;
const runId = 'task/work/2026/10/01/runs.ttl#one';
const iri = `${pod}.data/${runId}`;
const documentUrl = iri.split('#')[0];
const statusPredicate = Run.columns.status.options.predicate!;
const cancelPredicate = Run.columns.cancelRequestedAt.options.predicate!;
const timePredicate = Run.columns.updatedAt.options.predicate!;
const run = (status: RunRecordData['status'] = 'running'): RunRecordData => ({
  id: runId, thread: `${pod}.data/task/work/index.ttl#thread`, workspace: `${pod}work/`, runner: 'pi:pi',
  status, createdAt: 1, updatedAt: 1, metadata: { label: 'fresh' },
});
const seed = (status = 'running') => `
<${iri}> a <${Run.config.type}>; <${statusPredicate}> "${status}"; <${timePredicate}> "1970-01-01T00:00:01.000Z"^^<http://www.w3.org/2001/XMLSchema#dateTime>;
  <urn:untouched> "preserve this field".
<${documentUrl}#two> a <${Run.config.type}>; <${statusPredicate}> "queued".
<${documentUrl}#step> <urn:message> "preserve this step".
`;

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

function documentServer(initial: string) {
  let body = initial; let version = 1; let puts = 0; let conflicts = 0;
  let validator: string | undefined;
  let loseAcknowledgement = false;
  const reached = deferred(); const release = deferred();
  const makeFetch = (pauseFirstRead = false): typeof fetch => {
    let first = true;
    return vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      if (init?.method === 'PUT') {
        puts += 1;
        if (new Headers(init.headers).get('if-match') !== `"${version}"`) {
          conflicts += 1; return new Response('', { status: 412 });
        }
        body = String(init.body); version += 1;
        if (loseAcknowledgement) {
          loseAcknowledgement = false;
          throw new Error('Fixture lost the response after committing the Run');
        }
        return new Response(null, { status: 204 });
      }
      const snapshot = body; const etag = validator ?? `"${version}"`;
      if (first && pauseFirstRead) { first = false; reached.resolve(); await release.promise; }
      return new Response(snapshot, { headers: { 'content-type': 'text/turtle', etag } });
    }) as typeof fetch;
  };
  return { makeFetch, reached, release,
    loseNextAcknowledgement() { loseAcknowledgement = true; },
    get body() { return body; },
    values(subject: string, predicate: string) {
      return new Parser({ baseIRI: documentUrl }).parse(body)
        .filter(quad => quad.subject.value === subject && quad.predicate.value === predicate).map(quad => quad.object.value);
    },
    setValidator(value: string) { validator = value; },
    get puts() { return puts; }, get conflicts() { return conflicts; },
  };
}

function client(authenticatedFetch: typeof fetch, existing: object = run()) {
  const db = drizzle({ fetch: authenticatedFetch, info: { webId: owner, isLoggedIn: true } } as never,
    { schema: { run: Run, session: sessionResource } });
  vi.spyOn(db, 'findById').mockResolvedValue(existing as never);
  const context: StoreContext = { userId: owner, auth: { type: 'solid', webId: owner },
    _cachedDb: db, _cachedFetch: authenticatedFetch, _cachedPodBaseUrl: pod };
  return { store: new PodChatKitStore({}), context };
}

describe('Pod Run document cancellation compare-and-swap', () => {
  it.each(['running', 'failed', 'completed', 'waiting_input'] as const)('rebases a stale %s write after another client cancels', async status => {
    const server = documentServer(seed(status === 'running' ? 'queued' : 'running'));
    const first = client(server.makeFetch(true)); const second = client(server.makeFetch());
    const stale = { ...run(), status, error: 'obsolete failure' };
    const pending = first.store.saveRun(stale, first.context);
    await server.reached.promise;
    const cancelled = { ...run(), status: 'cancelled' as const, cancelRequestedAt: 123, completedAt: 123 };
    await second.store.saveRun(cancelled, second.context);
    server.release.resolve(); await pending;
    expect(server.conflicts).toBe(1);
    expect(server.values(iri, statusPredicate)).toEqual(['cancelled']);
    expect(server.values(iri, cancelPredicate)).toEqual(['1970-01-01T00:02:03.000Z']);
    expect(server.values(iri, Run.columns.error.options.predicate!)).toEqual([]);
    expect(stale).toMatchObject({ status: 'cancelled', cancelRequestedAt: 123 });
    expect(stale.error).toBeUndefined();
    expect(server.values(`${documentUrl}#two`, statusPredicate)).toEqual(['queued']);
    expect(server.values(`${documentUrl}#step`, 'urn:message')).toEqual(['preserve this step']);
    expect(server.values(iri, 'urn:untouched')).toEqual(['preserve this field']);
  });

  it('keeps a running Stop request monotonic until the finisher records cancellation', async () => {
    const server = documentServer(seed());
    const first = client(server.makeFetch(true)); const second = client(server.makeFetch());
    const pending = first.store.saveRun({ ...run(), status: 'failed' }, first.context);
    await server.reached.promise;
    await second.store.saveRun({ ...run(), cancelRequestedAt: 123 }, second.context);
    expect(server.values(iri, statusPredicate)).toEqual(['running']);
    server.release.resolve(); await pending;
    expect(server.values(iri, statusPredicate)).toEqual(['cancelled']);
    expect(server.values(iri, cancelPredicate)).toEqual(['1970-01-01T00:02:03.000Z']);
  });

  it('preserves another Run committed to the same document while retrying', async () => {
    const server = documentServer(seed());
    const first = client(server.makeFetch(true)); const second = client(server.makeFetch());
    const pending = first.store.saveRun({ ...run(), status: 'completed' }, first.context);
    await server.reached.promise;
    await second.store.saveRun({ ...run(), id: runId.replace('#one', '#two'), status: 'failed' }, second.context);
    server.release.resolve(); await pending;
    expect(server.conflicts).toBe(1);
    expect(server.values(iri, statusPredicate)).toEqual(['completed']);
    expect(server.values(`${documentUrl}#two`, statusPredicate)).toEqual(['failed']);
    expect(server.values(`${documentUrl}#step`, 'urn:message')).toEqual(['preserve this step']);
  });

  it('grants a continuation lease to only one independent client', async () => {
    const server = documentServer(seed('waiting_input'));
    const first = client(server.makeFetch(true)); const second = client(server.makeFetch());
    const waiting = { ...run('waiting_input'), metadata: { waitingTool: { itemId: 'tool-one' } } };
    const item: ClientToolContinuationClaim['item'] = { id: 'tool-one', thread_id: waiting.thread,
      type: 'client_tool_call', created_at: 1, status: 'pending',
      call_id: 'call-one', name: 'request_approval', arguments: '{}', metadata: { runId } };
    for (const candidate of [first, second]) {
      vi.spyOn(candidate.store, 'loadRun').mockImplementation(async () => ({ ...waiting }));
      vi.spyOn(candidate.store, 'loadItem').mockResolvedValue(item);
    }
    const input = { threadRef: { thread_id: waiting.thread }, itemId: item.id, leaseExpiresAt: 100, now: 2 };
    const pending = first.store.claimClientToolContinuation({ ...input, claimId: 'first' }, first.context);
    await server.reached.promise;
    const winner = await second.store.claimClientToolContinuation({ ...input, claimId: 'second' }, second.context);
    server.release.resolve();
    expect(await pending).toBeUndefined();
    expect(winner?.claimId).toBe('second');
    expect(server.values(iri, Run.columns.leaseOwner.options.predicate!)).toEqual(['second']);
    const saveItem = vi.spyOn(second.store, 'saveItem').mockResolvedValue();
    expect(await second.store.releaseClientToolContinuation(winner!, 3, second.context)).toBe(true);
    expect(server.values(iri, Run.columns.leaseOwner.options.predicate!)).toEqual([]);
    expect(saveItem).toHaveBeenCalledOnce();
  });

  it('does not release a stale continuation back to waiting after cancellation', async () => {
    const server = documentServer(`${seed()} <${iri}> <${Run.columns.leaseOwner.options.predicate}> "claim-one".`);
    const first = client(server.makeFetch(true)); const second = client(server.makeFetch());
    const claim: ClientToolContinuationClaim = { claimId: 'claim-one', threadRef: { thread_id: run().thread },
      run: { ...run('waiting_input'), leaseOwner: 'claim-one' }, item: {
        id: 'tool-one', thread_id: run().thread, type: 'client_tool_call', created_at: 1,
        status: 'pending', call_id: 'call-one', name: 'request_approval', arguments: '{}',
      } };
    const saveItem = vi.spyOn(first.store, 'saveItem').mockResolvedValue();
    const pending = first.store.releaseClientToolContinuation(claim, 3, first.context);
    await server.reached.promise;
    await second.store.saveRun({ ...run(), status: 'cancelled', cancelRequestedAt: 123 }, second.context);
    server.release.resolve();
    expect(await pending).toBe(false);
    expect(server.values(iri, statusPredicate)).toEqual(['cancelled']);
    expect(saveItem).not.toHaveBeenCalled();
  });

  it.each(['', 'W/"1"'])('fails closed for an unavailable strong ETag (%s)', async validator => {
    const server = documentServer(seed()); server.setValidator(validator);
    const first = client(server.makeFetch());
    await expect(first.store.saveRun({ ...run(), status: 'failed' }, first.context)).rejects.toThrow('strong document ETag');
    expect(server.puts).toBe(0);
  });

  it('does not reopen an approval Session completed by another client', async () => {
    const session = { id: '2026/10/01/sessions.ttl#run_one', owner, thread: run().thread,
      tool: 'pi', status: 'paused' as const, createdAt: new Date(1000), updatedAt: new Date(1000) };
    const sessionIri = sessionResource.buildIri(pod, { id: session.id });
    const predicate = sessionResource.columns.status.options.predicate!;
    const server = documentServer(`<${sessionIri}> a <${sessionResource.config.type}>; <${predicate}> "paused".`);
    const first = client(server.makeFetch(true), session); const second = client(server.makeFetch(), session);
    const pending = first.store.saveRunApprovalSession({ ...session, status: 'active' }, first.context);
    await server.reached.promise;
    await second.store.saveRunApprovalSession({ ...session, status: 'completed' }, second.context);
    server.release.resolve(); await pending;
    expect(server.conflicts).toBe(1);
    expect(server.values(sessionIri, predicate)).toEqual(['completed']);
  });
});

describe('local Run status projection', () => {
  const scope = { webId: owner, podIri: pod, deviceId: 'mini', attemptId: 'attempt-1' };
  const running = { runId, status: 'running' as const, startedAt: 2, updatedAt: 2, version: 1 };
  const completed = { ...running, status: 'completed' as const, completedAt: 3, updatedAt: 3, version: 2 };
  const dispatchFor = (seed = run('queued')) => ({
    requireProjection: (requestedRunId: string) => ({
      receipt: { requestId: 'accepted-request', runId: requestedRunId, targetDeviceId: scope.deviceId, attemptId: scope.attemptId },
      seed,
    }),
    confirmProjectionInitialized: vi.fn(),
  });

  async function boundServer() {
    const server = documentServer(seed('queued'));
    const writer = client(server.makeFetch());
    await writer.store.saveRun({ ...run('queued'), metadata: { label: 'keep-existing-metadata' } }, writer.context);
    await writer.store.initializeAcceptedRun(dispatchFor(), runId, scope, writer.context);
    return { server, writer, initialPuts: server.puts };
  }

  it('preserves precise receipt times and exposes the shared-model Task IRI without changing legacy times', () => {
    const writer = client(documentServer(seed()).makeFetch());
    const taskId = `${pod}.data/task/index.ttl#task_one`;
    const modelReceipt = { schemaVersion: 1 as const, requestedModel: 'model-1', reportedModel: 'model-1',
      nativeSessionId: 'native-1', confirmationMethod: 'session-state' as const, adapter: 'acp-exact-model' as const,
      confirmedAt: 2.5, lifecycle: 'turn-completed' as const, runId, ...scope, workspace: run().workspace,
      executor: 'claude', taskId };
    const snapshot = validateRunProjection({ runId, status: 'completed' as const, startedAt: 2.123, completedAt: 3.456,
      updatedAt: 3.456, modelReceipt, version: 2 });
    const marker = { version: 2, digest: createHash('sha256').update(JSON.stringify(snapshot)).digest('hex'),
      deviceId: scope.deviceId, attemptId: scope.attemptId, snapshot };
    const row = { ...run('completed'), task: taskId, startedAt: new Date(2123), completedAt: new Date(3456), updatedAt: new Date(3456) };
    expect(writer.store['runRecordToData'](row as never, writer.context)).toMatchObject({ startedAt: 2, completedAt: 3, updatedAt: 3 });
    expect(writer.store['runRecordToData']({ ...row, metadata: { xpodRunProjection: marker } } as never, writer.context))
      .toMatchObject({ startedAt: 2.123, completedAt: 3.456, updatedAt: 3.456,
        task: 'index.ttl#task_one', taskIri: taskId, executionProjection: marker });
  });

  it('writes receipt with status under the same ETag and validates replay content and identity', async () => {
    const server = documentServer(seed('queued'));
    const writer = client(server.makeFetch());
    const acp = { ...run('queued'), runner: 'acp:claude' };
    await writer.store.saveRun(acp, writer.context);
    await writer.store.initializeAcceptedRun(dispatchFor(acp), runId, scope, writer.context);
    const modelReceipt = { schemaVersion: 1 as const, requestedModel: 'model-1', reportedModel: 'model-1',
      nativeSessionId: 'native-1', confirmationMethod: 'session-state' as const, adapter: 'acp-exact-model' as const,
      confirmedAt: 2.5, lifecycle: 'turn-completed' as const, runId, ...scope, workspace: acp.workspace, executor: 'claude' };
    for (const changed of [{ attemptId: 'other' }, { deviceId: 'other' }, { webId: 'https://other.test/#me' },
      { podIri: 'https://other.test/' }, { workspace: `${pod}other/` }, { executor: 'codex' }, { taskId: 'task/other' }]) {
      await expect(writer.store.projectRunStatus({ ...completed, modelReceipt: { ...modelReceipt, ...changed } }, scope, writer.context)).rejects.toThrow();
    }
    const snapshot = { ...completed, modelReceipt };
    server.loseNextAcknowledgement();
    await expect(writer.store.projectRunStatus(snapshot, scope, writer.context)).rejects.toThrow('lost the response');
    const writes = server.puts;
    await expect(writer.store.projectRunStatus(snapshot, scope, writer.context)).resolves.toEqual({ runId, version: 2 });
    expect(server.puts).toBe(writes);
    await expect(writer.store.projectRunStatus({ ...completed, version: 3 }, scope, writer.context))
      .rejects.toThrow('cannot be replaced or removed');
    expect(server.body).toContain('modelReceipt');
    expect(server.values(iri, Run.columns.externalRunId.options.predicate!)).toEqual(['native-1']);
    await expect(writer.store.projectRunStatus({ ...snapshot, modelReceipt: { ...modelReceipt, nativeSessionId: 'other' } }, scope, writer.context)).rejects.toThrow();
    await expect(writer.store.projectRunStatus({ ...snapshot, modelReceipt: { ...modelReceipt, confirmedAt: 2.6 } }, scope, writer.context)).rejects.toThrow('another state');
  });

  it('preserves an active legacy Run and requires a receipt before applying a projection', async () => {
    const server = documentServer(seed());
    const writer = client(server.makeFetch());
    await expect(writer.store.projectRunStatus(running, scope, writer.context)).rejects.toThrow('accepted local execution');
    await expect(writer.store.initializeAcceptedRun(dispatchFor(), runId, scope, writer.context))
      .rejects.toThrow('cannot be attached');
    expect(server.puts).toBe(0);
  });

  it('refuses to attach to a queued Run with different links', async () => {
    const server = documentServer(seed('queued'));
    const writer = client(server.makeFetch());
    await writer.store.saveRun(run('queued'), writer.context);
    await expect(writer.store.initializeAcceptedRun(dispatchFor({
      ...run('queued'), thread: `${pod}.data/task/other/index.ttl#thread`,
    }), runId, scope, writer.context)).rejects.toThrow('cannot be attached');
    expect(server.puts).toBe(1);
  });

  it('uses the committed version after a lost acknowledgement without rewriting content', async () => {
    const { server, writer, initialPuts } = await boundServer();
    server.loseNextAcknowledgement();
    const attempted = { ...completed, prompt: 'private new text', externalRunId: 'local-native-session' };
    await expect(writer.store.projectRunStatus(attempted, scope, writer.context)).rejects.toThrow('lost the response');
    const replacement = client(server.makeFetch());
    await expect(replacement.store.projectRunStatus(completed, scope, replacement.context)).resolves.toEqual({ runId, version: 2 });
    expect(server.puts).toBe(initialPuts + 1);
    expect(server.values(iri, statusPredicate)).toEqual(['completed']);
    expect(server.body).toContain('keep-existing-metadata');
    expect(server.body).not.toContain('private new text');
    expect(server.body).not.toContain('local-native-session');
    expect(server.body).toContain('preserve this step');
    await expect(replacement.store.projectRunStatus({ ...completed, completedAt: 4 }, scope, replacement.context))
      .rejects.toThrow('another state');
  });

  it('advances the actual SQLite cursor after a Pod write was confirmed on restart', async () => {
    const { server, initialPuts } = await boundServer();
    let available = false;
    const authenticated = server.makeFetch();
    const network: typeof fetch = (input, init) => available
      ? authenticated(input, init)
      : Promise.reject(new Error('Fixture Pod is unreachable'));
    const directory = '.test-data/pi-d2';
    mkdirSync(directory, { recursive: true });
    const scratch = mkdtempSync(join(directory, 'pod-projection-'));
    const file = join(scratch, 'outbox.sqlite');
    const runtime = createSqliteRuntime();
    let database = runtime.openDatabase(file);
    try {
      let outbox = new RunProjectionOutbox(database, scope);
      const writer = client(network);
      const apply = (projection: typeof running | typeof completed) => writer.store.projectRunStatus(projection, scope, writer.context);
      outbox.enqueue(running);
      await expect(outbox.syncNext(projection => writer.store.projectRunStatus(projection, scope, writer.context)))
        .rejects.toThrow('unreachable');
      expect(outbox.cursor()).toBe(0);
      available = true;
      server.loseNextAcknowledgement();
      await expect(outbox.syncNext(projection => writer.store.projectRunStatus(projection, scope, writer.context)))
        .rejects.toThrow('lost the response');
      expect(outbox.cursor()).toBe(0);
      expect(server.puts).toBe(initialPuts + 1);
      database.close();
      database = runtime.openDatabase(file);
      outbox = new RunProjectionOutbox(database, scope);
      const replacement = client(network);
      await expect(outbox.syncNext(projection => replacement.store.projectRunStatus(projection, scope, replacement.context)))
        .resolves.toBe(true);
      expect(outbox.cursor()).toBe(1);
      expect(server.puts).toBe(initialPuts + 1);
      outbox.enqueue(completed);
      await apply(completed);
      await expect(outbox.syncNext(projection => replacement.store.projectRunStatus(projection, scope, replacement.context)))
        .resolves.toBe(true);
      expect(outbox.cursor()).toBe(2);
      expect(server.values(iri, statusPredicate)).toEqual(['completed']);
      expect(server.puts).toBe(initialPuts + 2);
    } finally {
      database.close();
      rmSync(scratch, { recursive: true });
    }
  });

  it('keeps the later state when a delayed update loses the ETag race', async () => {
    const { server } = await boundServer();
    const early = client(server.makeFetch(true));
    const late = client(server.makeFetch());
    const delayed = early.store.projectRunStatus(running, scope, early.context);
    await Promise.race([server.reached.promise, delayed.then(() => { throw new Error('expected pending read'); })]);
    try {
      await expect(late.store.projectRunStatus(completed, scope, late.context)).resolves.toEqual({ runId, version: 2 });
    } finally {
      server.release.resolve();
    }
    await expect(delayed).resolves.toEqual({ runId, version: 2 });
    expect(server.conflicts).toBe(1);
    expect(server.values(iri, statusPredicate)).toEqual(['completed']);
    await expect(early.store.projectRunStatus({ ...completed, version: 3 }, { ...scope, attemptId: 'another' }, early.context))
      .rejects.toThrow('another execution attempt');
    await expect(early.store.projectRunStatus(completed, { ...scope, podIri: 'https://pod.test/wrong/' }, early.context))
      .rejects.toThrow('authority does not match');
  });

  it('does not allow old saves or projection retries to clear cancellation', async () => {
    const { server, writer } = await boundServer();
    await writer.store.projectRunStatus(running, scope, writer.context);
    await writer.store.saveRun({ ...run(), status: 'cancelled', cancelRequestedAt: 4, updatedAt: 4 }, writer.context);
    await writer.store.saveRun({ ...run(), externalRunId: 'late-legacy-native-id' }, writer.context);
    await expect(writer.store.projectRunStatus(completed, scope, writer.context)).resolves.toEqual({ runId, version: 2 });
    expect(server.values(iri, statusPredicate)).toEqual(['cancelled']);
    expect(server.values(iri, cancelPredicate)).toEqual(['1970-01-01T00:00:04.000Z']);
    expect(server.body).not.toContain('late-legacy-native-id');
  });
});
