import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { createSqliteRuntime } from '../../packages/xpod-afs/src/sqlite/SqliteRuntime';
import {
  LocalRunDispatchStore, requireLocalPiContinuation, type LocalRunDispatch,
} from '../../src/api/runs/LocalRunDispatchStore';
import { createLocalRunHttpTransport, LocalRunDelivery } from '../../src/api/runs/LocalRunDelivery';
import { submitAcceptedLocalRuns, type LocalRunSubmissionRuntime } from '../../src/api/runs/submitNextLocalRun';
import { ApiServer } from '../../src/api/ApiServer';
import { registerLocalRunDeliveryRoute } from '../../src/api/handlers/LocalRunDeliveryHandler';
import { AuthMiddleware } from '../../src/api/middleware/AuthMiddleware';
import { LOCAL_RUN_CONTINUATION_CHECK_PATH } from '../../src/api/runs/LocalRunDelivery';

const user = { webId: 'https://id.example.test/owner#me', podIri: 'https://pod.example.test/owner/' };
const origin = { ...user, deviceId: 'phone' };
const executor = { ...user, deviceId: 'mini' };
const request = {
  requestId: 'origin-generated-once',
  runId: 'task/example/2026/11/25/runs.ttl#run_example',
  targetDeviceId: 'mini',
  body: 'fixture body from the phone',
  projection: {
    thread: `${user.podIri}.data/task/example/index.ttl#thread`,
    workspace: `${user.podIri}work/`, runner: 'pi:pi', createdAt: 1,
  },
};
const runtime = createSqliteRuntime();

function fixture() {
  mkdirSync('.test-data/pi-d2', { recursive: true });
  const directory = mkdtempSync(join('.test-data/pi-d2', 'dispatch-'));
  let outgoingDb = runtime.openDatabase(join(directory, 'origin.sqlite'));
  let incomingDb = runtime.openDatabase(join(directory, 'execution.sqlite'));
  return {
    directory,
    sender: () => new LocalRunDispatchStore(outgoingDb, origin),
    target: () => new LocalRunDispatchStore(incomingDb, executor),
    anotherTarget: (scope: typeof executor) => new LocalRunDispatchStore(incomingDb, scope),
    reopenOrigin() {
      outgoingDb.close();
      outgoingDb = runtime.openDatabase(join(directory, 'origin.sqlite'));
    },
    reopenExecution() {
      incomingDb.close();
      incomingDb = runtime.openDatabase(join(directory, 'execution.sqlite'));
    },
    originBody: () => outgoingDb.prepare<{ body: string | null }>(
      'SELECT body FROM local_run_outgoing WHERE request_id = ?',
    ).get(request.requestId)?.body,
    executionBody: () => incomingDb.prepare<{ body: string }>(
      'SELECT body FROM local_run_accepted WHERE request_id = ?',
    ).get(request.requestId)?.body,
    acceptedCount: () => incomingDb.prepare<{ count: number }>('SELECT count(*) AS count FROM local_run_accepted').get()?.count,
    close() {
      outgoingDb.close();
      incomingDb.close();
      rmSync(directory, { recursive: true });
    },
  };
}

describe('Local Run dispatch', () => {
  it('rejects a different workspace on the accepted thread without blocking its next delivery', () => {
    const f = fixture();
    try {
      const first = f.target().accept(request, user);
      f.reopenExecution();
      const next = {
        ...request,
        requestId: 'follow-up',
        runId: 'task/example/2026/11/25/runs.ttl#run_follow_up',
      };
      const receiver = f.target();
      expect(() => receiver.accept({
        ...next, projection: { ...next.projection, workspace: `${user.podIri}other/` },
      }, user)).toThrow('another workspace or execution runtime');
      expect(receiver.receipt(next.requestId)).toBeUndefined();
      const second = receiver.accept(next, user);
      expect(receiver.localConversationBinding(second)).toEqual(receiver.localConversationBinding(first));
      expect(() => receiver.localConversationBinding({ ...second, attemptId: 'wrong' })).toThrow('not bound');
      expect(f.acceptedCount()).toBe(2);
    } finally {
      f.close();
    }
  });

  it('persists one direct authenticated HTTP delivery despite a lost response and a device restart', async () => {
    const f = fixture();
    f.target();
    const server = new ApiServer({
      host: '127.0.0.1',
      port: 0,
      authMiddleware: new AuthMiddleware({
        authenticator: {
          canAuthenticate: () => true,
          authenticate: async () => ({ success: true, context: { type: 'solid', webId: user.webId } }),
        },
      }),
    });
    registerLocalRunDeliveryRoute(server, {
      podBaseUrlResolver: async (owner, requested) =>
        owner === user.webId && (!requested || requested === user.podIri) ? user.podIri : undefined,
      resolveDevice: async ({ deviceId }) => deviceId === executor.deviceId ? f.target() : undefined,
    });
    try {
      await server.start();
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('Missing test server address');
      const baseUrl = new URL(`http://127.0.0.1:${address.port}/`);
      const deviceFetch = (podIri: string, loseResponse = false): typeof fetch => async (url, init) => {
        const headers = new Headers(init?.headers);
        headers.set('Authorization', 'Bearer local-fixture');
        headers.set('X-Xpod-Pod-Url', podIri);
        const response = await fetch(url, { ...init, headers });
        if (loseResponse) {
          expect(response.status).toBe(200);
          expect(await response.text()).not.toContain(request.body);
          throw new Error('Dropped HTTP response');
        }
        return response;
      };
      const delivery = (podIri: string, loseResponse = false) =>
        new LocalRunDelivery(f.sender(), deviceId => deviceId === executor.deviceId
          ? createLocalRunHttpTransport(baseUrl, deviceFetch(podIri, loseResponse)) : undefined);
      const unauthorized = createLocalRunHttpTransport(baseUrl, fetch);
      await expect(unauthorized(request)).rejects.toThrow('HTTP 401');
      await expect(delivery('https://other.example/pod/').dispatch(request)).rejects.toThrow('HTTP 403');
      expect(f.originBody()).toBe(request.body);
      expect(f.acceptedCount()).toBe(0);
      await expect(delivery(user.podIri, true).flush('mini')).rejects.toThrow('Dropped HTTP response');
      const first = f.target().receipt(request.requestId);
      expect(first).toBeDefined();
      expect(f.sender().outgoingReceipt(request.requestId)).toBeUndefined();
      f.reopenOrigin();
      f.reopenExecution();
      await delivery(user.podIri).flush('mini');
      expect(f.target().receipt(request.requestId)).toEqual(first);
      expect(f.acceptedCount()).toBe(1);
      expect(f.originBody()).toBeNull();
      await expect(new LocalRunDelivery(f.sender(), async () => {
        throw new Error('confirmed delivery was sent again');
      }).dispatch(request)).resolves.toEqual(first);
    } finally {
      await server.stop();
      f.close();
    }
  });

  it('keeps the outgoing input when a different pending Run is returned instead', async () => {
    const f = fixture();
    try {
      const other = {
        ...request,
        runId: 'task/example/2026/11/25/runs.ttl#run_other',
        requestId: 'other-request',
      };
      const outgoing = f.sender();
      outgoing.stage(request);
      outgoing.stage(other);
      const wrong = f.target().accept(other, user);
      await expect(new LocalRunDelivery(outgoing, () => async () => wrong).flush('mini'))
        .rejects.toThrow('does not match the dispatch in flight');
      expect(f.originBody()).toBe(request.body);
      outgoing.acknowledge(wrong);
      expect(f.sender().pendingTo('mini')).toEqual(request);
    } finally {
      f.close();
    }
  });

  it('keeps a confirmed delivery successful when a later queued request cannot be sent', async () => {
    const f = fixture();
    let releaseFirst!: () => void;
    const allowReceipt = new Promise<void>(resolve => { releaseFirst = resolve; });
    try {
      const later = {
        ...request,
        requestId: 'later-request',
        runId: 'task/example/2026/11/25/runs.ttl#run_later',
      };
      const sent: string[] = [];
      const originStore = f.sender();
      const delivery = new LocalRunDelivery(originStore, () => async envelope => {
        sent.push(envelope.requestId);
        if (envelope.requestId === request.requestId) {
          await allowReceipt;
          return f.target().accept(envelope, user);
        }
        throw new Error('mini went offline');
      });
      const first = delivery.dispatch(request);
      const second = delivery.dispatch(later);
      const outcomes = Promise.allSettled([first, second]);
      releaseFirst();
      const [accepted, offline] = await outcomes;
      expect(accepted).toEqual({ status: 'fulfilled', value: f.target().receipt(request.requestId) });
      expect(offline).toMatchObject({ status: 'rejected', reason: new Error('mini went offline') });
      expect(sent).toEqual([request.requestId, later.requestId]);
      expect(f.originBody()).toBeNull();
      expect(originStore.pendingTo(executor.deviceId)).toEqual(later);
      expect(f.acceptedCount()).toBe(1);
    } finally {
      releaseFirst();
      f.close();
    }
  });

  it('resends to each authenticated target and keeps inputs without an authorized route', async () => {
    const f = fixture();
    try {
      const unavailable = {
        ...request,
        targetDeviceId: 'another-device',
        requestId: 'request-for-another-device',
        runId: 'task/example/2026/11/25/runs.ttl#run_another_device',
      };
      const outgoing = f.sender();
      outgoing.stage(request);
      outgoing.stage(unavailable);
      const send = vi.fn(async (envelope: LocalRunDispatch) => f.target().accept(envelope, user));
      const delivery = new LocalRunDelivery(outgoing, deviceId => deviceId === executor.deviceId ? send : undefined);
      expect(await delivery.resumePending()).toEqual([unavailable.targetDeviceId]);
      expect(send).toHaveBeenCalledTimes(1);
      expect(send).toHaveBeenCalledWith(request, undefined);
      expect(outgoing.pendingProjection(unavailable.requestId)).toMatchObject({ targetDeviceId: unavailable.targetDeviceId });
      expect(outgoing.pendingTo(unavailable.targetDeviceId)).toEqual(unavailable);
    } finally {
      f.close();
    }
  });

  it('retains the origin body while offline and retries with the same identity after restart', () => {
    const f = fixture();
    try {
      f.sender().stage(request);
      expect(f.sender().pendingTo('another')).toBeUndefined();
      f.reopenOrigin();
      expect(f.sender().pendingTo('mini')).toEqual(request);

      // No Pod Run exists, but the executor can commit this envelope and respond.
      const first = f.target().accept(f.sender().pendingTo('mini')!, user);
      expect(Object.keys(first).sort()).toEqual(['attemptId', 'requestId', 'runId', 'targetDeviceId']);
      expect(first).toMatchObject({ requestId: request.requestId, runId: request.runId, targetDeviceId: 'mini' });
      // Lost reply and both devices restart before reconciliation.
      f.reopenOrigin();
      f.reopenExecution();
      expect(f.originBody()).toBe(request.body);
      expect(f.target().requireProjection(request.runId, executor)).toEqual({ receipt: first, seed: request.projection });
      expect(() => f.target().requireProjection(request.runId, origin)).toThrow('outside this execution device');
      expect(f.target().nextUnprojectedRun()).toBe(request.runId);
      expect(() => f.target().confirmProjectionInitialized({ ...first, attemptId: 'another-attempt' })).toThrow('not bound');
      const retry = f.target().accept(f.sender().pendingTo('mini')!, user);
      expect(retry).toEqual(first);
      expect(f.target().receipt(request.requestId)).toEqual(first);
      expect(f.target().nextAccepted()).toEqual({ ...first, body: request.body });
      expect(f.acceptedCount()).toBe(1);
      f.sender().acknowledge(first);
      expect(f.originBody()).toBeNull();
      expect(f.sender().pendingTo('mini')).toBeUndefined();
      f.sender().stage(request);
      expect(f.sender().pendingTo('mini')).toBeUndefined();
      expect(() => f.sender().acknowledge({ ...retry, attemptId: 'wrong' })).toThrow('does not match');
    } finally {
      f.close();
    }
  });

  it('keeps a pending accepted attempt until the durable harness confirms its exact submission', () => {
    const f = fixture();
    try {
      const receipt = f.target().accept(request, user);
      const native = { conversationId: 21, submissionId: 47 };
      expect(() => f.target().confirmSubmission({ ...receipt, attemptId: 'other' }, native)).toThrow('not bound');
      expect(() => f.target().confirmSubmission(receipt, native)).toThrow('does not match');
      f.target().bindSubmissionConversation(receipt, native.conversationId);
      expect(f.target().bindSubmissionConversation(receipt, 31)).toBe(native.conversationId);
      f.reopenExecution();
      expect(f.target().nextAccepted()).toEqual({ ...receipt, body: request.body });
      expect(f.target().boundConversation(receipt)).toBe(native.conversationId);
      expect(() => f.target().confirmSubmission(receipt, { ...native, conversationId: 31 })).toThrow('does not match');
      expect(f.executionBody()).toBe(request.body);
      f.target().confirmSubmission(receipt, native);
      f.target().confirmSubmission(receipt, native);
      expect(() => f.target().confirmSubmission(receipt, { ...native, submissionId: 48 })).toThrow('does not match');
      f.reopenExecution();
      expect(f.target().nextAccepted()).toBeUndefined();
      expect(f.executionBody()).toBe('');
      expect(f.target().accept(request, user)).toEqual(receipt);
      expect(f.target().confirmedSubmission(receipt)).toEqual(native);
      expect(f.target().nextUnprojectedRun()).toBe(request.runId);
      f.target().confirmProjectionInitialized(receipt);
      f.reopenExecution();
      expect(f.target().nextUnprojectedRun()).toBeUndefined();
      expect(f.acceptedCount()).toBe(1);
    } finally {
      f.close();
    }
  });

  it('scopes approval candidates to pinned, nonterminal Runs, including before native acknowledgement', () => {
    const f = fixture();
    try {
      const dispatch = f.target();
      const receipt = dispatch.accept(request, user);
      const native = { conversationId: 21, submissionId: 47 };
      const candidate = {
        runId: receipt.runId, requestId: receipt.requestId,
        attemptId: receipt.attemptId, conversationId: native.conversationId,
      };
      expect(dispatch.approvalCandidates(native.conversationId)).toEqual([]);
      dispatch.bindSubmissionConversation(receipt, native.conversationId);

      const otherDevice = f.anotherTarget({ ...executor, deviceId: 'other-device' });
      const otherReceipt = otherDevice.accept({ ...request, targetDeviceId: 'other-device' }, user);
      otherDevice.bindSubmissionConversation(otherReceipt, native.conversationId);
      f.reopenExecution();
      const reopened = f.target();
      expect(reopened.approvalCandidates(native.conversationId)).toEqual([candidate]);
      expect(reopened.approvalCandidates(31)).toEqual([]);
      reopened.confirmSubmission(receipt, native);
      expect(reopened.approvalCandidates(native.conversationId)).toEqual([
        { ...candidate, submissionId: native.submissionId },
      ]);
      reopened.confirmTerminalProjection({ ...native, runId: receipt.runId, requestId: receipt.requestId });
      expect(reopened.approvalCandidates(native.conversationId)).toEqual([]);
      expect(f.anotherTarget({ ...executor, deviceId: 'other-device' }).approvalCandidates(native.conversationId))
        .toEqual([{ ...candidate, attemptId: otherReceipt.attemptId }]);
    } finally {
      f.close();
    }
  });

  it('resubmits the same native request after losing its acknowledgement without resolving a new conversation', async () => {
    const f = fixture();
    try {
      const receipt = f.target().accept(request, user);
      const resolveConversation = vi.fn(async () => 21);
      const submit = vi.fn()
        .mockRejectedValueOnce(new Error('Pi committed; response lost'))
        .mockResolvedValueOnce({ id: 47 });
      const run = (mode: LocalRunSubmissionRuntime['mode']) =>
        submitAcceptedLocalRuns(f.target(), { mode, resolveConversation, submit }).next();
      expect((await run('readonly')).done).toBe(true);
      expect(resolveConversation).not.toHaveBeenCalled();

      await expect(run('writer')).rejects.toThrow('response lost');
      expect(f.target().confirmedSubmission(receipt)).toBeUndefined();
      f.reopenExecution();
      expect(f.target().accept(request, user)).toEqual(receipt);
      expect((await run('writer')).value).toEqual({ receipt, binding: { conversationId: 21, submissionId: 47 } });
      expect((await run('writer')).done).toBe(true);
      expect(resolveConversation).toHaveBeenCalledTimes(1);
      expect(resolveConversation).toHaveBeenCalledWith(receipt);
      expect(submit.mock.calls).toEqual(Array(2).fill([21, {
        type: 'input', requestId: request.requestId, content: request.body, whenBusy: 'reject',
      }, receipt]));
    } finally {
      f.close();
    }
  });

  it.each(['sign-in-required', 'sign-in-owner-review-required'] as const)('persists %s in an existing database without changing old rows', failureReason => {
    const f = fixture();
    try {
      const legacyPath = join(f.directory, 'legacy.sqlite');
      const legacy = runtime.openDatabase(legacyPath);
      legacy.exec(`CREATE TABLE local_run_acp_started (
        scope TEXT NOT NULL, request_id TEXT NOT NULL, attempt_id TEXT NOT NULL,
        finished INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (scope, request_id)
      )`);
      const legacyScope = JSON.stringify([executor.webId, executor.podIri, executor.deviceId]);
      legacy.prepare(`INSERT INTO local_run_acp_started (scope, request_id, attempt_id, finished)
        VALUES (?, ?, ?, 1)`).run(legacyScope, 'legacy-request', 'legacy-attempt');
      legacy.close();
      // Reopening the old database migrates in place; the legacy terminal row
      // stays explicit `NULL` and is never read as a cause.
      const reopened = runtime.openDatabase(legacyPath);
      const store = new LocalRunDispatchStore(reopened, executor);
      expect(reopened.prepare<{ name: string }>('PRAGMA table_info(local_run_acp_started)').all()
        .map(column => column.name)).toContain('failure_reason');
      expect(reopened.prepare<{ failure_reason: string | null }>(
        'SELECT failure_reason FROM local_run_acp_started WHERE request_id = ?',
      ).get('legacy-request')?.failure_reason).toBeNull();
      const receipt = store.accept({
        ...request,
        requestId: 'acp-request',
        runId: 'task/example/2026/11/25/runs.ttl#run_acp_reason',
        projection: { ...request.projection, runner: 'acp:claude' },
      }, user);
      expect(store.beginAcp(receipt, () => undefined)).toBe(true);
      expect(store.acpFailureReason(receipt.runId, executor)).toBeUndefined();
      expect(() => store.finishAcp(receipt, () => undefined, 'vendor-private' as never))
        .toThrow('Invalid native ACP failure reason');
      expect(store.acpFailureReason(receipt.runId, executor)).toBeUndefined();
      store.finishAcp(receipt, () => undefined, failureReason);
      expect(store.acpFailureReason(receipt.runId, executor)).toBe(failureReason);
      reopened.close();
      // Restarting the exact accepted attempt keeps the same typed cause.
      const restart = runtime.openDatabase(legacyPath);
      const again = new LocalRunDispatchStore(restart, executor);
      expect(again.acpFailureReason(receipt.runId, executor)).toBe(failureReason);
      expect(again.acpFailureReason('task/example/2026/11/25/runs.ttl#run_missing', executor)).toBeUndefined();
      expect(() => again.acpFailureReason(receipt.runId, { ...executor, webId: 'https://id.example.test/other#me' }))
        .toThrow('outside this execution device scope');
      restart.prepare('UPDATE local_run_acp_started SET failure_reason = ? WHERE request_id = ?')
        .run('vendor-private', receipt.requestId);
      expect(again.acpFailureReason(receipt.runId, executor)).toBeUndefined();
      restart.prepare('UPDATE local_run_acp_started SET failure_reason = ?, attempt_id = ? WHERE request_id = ?')
        .run(failureReason, 'stale-attempt', receipt.requestId);
      expect(again.acpFailureReason(receipt.runId, executor)).toBeUndefined();
      restart.close();
    } finally {
      f.close();
    }
  });

  it('rejects cross-user, cross-Pod, off-target and conflicting requests', () => {
    const f = fixture();
    try {
      const target = f.target();
      expect(() => target.accept(request, { ...user, webId: 'https://id.example.test/other#me' })).toThrow('outside');
      expect(() => target.accept(request, { ...user, podIri: 'https://pod.example.test/other/' })).toThrow('outside');
      expect(() => target.accept({ ...request, targetDeviceId: 'other' }, user)).toThrow('outside');
      expect(() => target.accept({ ...request, runId: 'task/%2e%2e/2026/11/25/runs.ttl#run_example' }, user))
        .toThrow('canonical Pod resource');
      const accepted = target.accept(request, user);
      expect(() => target.accept({ ...request, body: 'changed' }, user)).toThrow('already bound');
      expect(() => target.accept({
        ...request, projection: { ...request.projection, workspace: `${user.podIri}other/` },
      }, user)).toThrow('already bound');
      expect(() => target.accept({ ...request, requestId: 'different' }, user)).toThrow('already bound');
      f.sender().stage(request);
      expect(() => f.sender().stage({ ...request, targetDeviceId: 'other' })).toThrow('already bound');
      expect(() => f.sender().acknowledge({ ...accepted, targetDeviceId: 'other' })).toThrow('does not match');
      expect(f.originBody()).toBe(request.body);
      expect(f.anotherTarget({ ...executor, podIri: 'https://pod.example.test/other/' }).receipt(request.requestId)).toBeUndefined();
      expect(f.anotherTarget({ ...executor, podIri: user.podIri.slice(0, -1) }).receipt(request.requestId)).toEqual(accepted);
    } finally {
      f.close();
    }
  });

  it.each([
    'file:///Users/example/private-workspace',
    '/Users/example/private-workspace',
    'https://fixture-user:fixture-secret@pod.test/alice/work/',
    'https://pod.test/alice/work/?signature=fixture-only',
  ])('keeps private workspace locations out of a Pod projection (%s)', workspace => {
    const f = fixture();
    try {
      const invalid = { ...request, projection: { ...request.projection, workspace } };
      expect(() => f.sender().stage(invalid)).toThrow('shareable resource IRIs');
      expect(() => f.target().accept(invalid, user)).toThrow('shareable resource IRIs');
      expect(f.sender().pendingTo('mini')).toBeUndefined();
      expect(f.acceptedCount()).toBe(0);
    } finally {
      f.close();
    }
  });

  it('checks the exact accepted Pi predecessor without enrolling, writing or opening the writer', () => {
    const f = fixture();
    try {
      const target = f.target();
      const receipt = target.accept(request, user);
      const continuation = {
        requestId: 'pi-continuation-request',
        runId: 'task/example/2026/11/25/runs.ttl#run_continuation',
        targetDeviceId: executor.deviceId,
        projection: { ...request.projection, continueFrom: request.runId },
      };
      const readonly = () => runtime.openDatabase(join(f.directory, 'execution.sqlite'), { readonly: true });
      let db = readonly();
      try {
        expect(() => requireLocalPiContinuation(db, executor, continuation))
          .toThrow('has not been established');
        expect(() => requireLocalPiContinuation(db, executor, { ...continuation, targetDeviceId: 'other' }))
          .toThrow('Invalid local Pi continuation');
        expect(() => requireLocalPiContinuation(db, executor, {
          ...continuation, projection: { ...continuation.projection, workspace: `${user.podIri}other/` },
        })).toThrow('has not been established');
        expect(() => requireLocalPiContinuation(db, executor, {
          ...continuation, projection: { ...continuation.projection, runner: 'acp:claude' },
        })).toThrow('Invalid local Pi continuation');
        expect(() => requireLocalPiContinuation(db, executor, {
          ...continuation, projection: { ...continuation.projection, continueFrom: continuation.runId },
        })).toThrow('has not been established');
        // Local admission must not be bypassed by the preflight.
        expect(() => target.accept({ ...continuation, body: 'private follow-up' }, user))
          .toThrow('has not been established');
      } finally {
        db.close();
      }

      target.bindSubmissionConversation(receipt, 21);
      db = readonly();
      try {
        expect(() => requireLocalPiContinuation(db, executor, continuation))
          .toThrow('has not been established');
      } finally {
        db.close();
      }
      target.confirmSubmission(receipt, { conversationId: 21, submissionId: 47 });

      db = readonly();
      try {
        expect(() => requireLocalPiContinuation(db, executor, continuation)).not.toThrow();
      } finally {
        db.close();
      }
      // The preflight is read-only: nothing was admitted for the continuation Run.
      expect(() => target.requireProjection(continuation.runId, executor)).toThrow('has not been durably accepted');
      expect(f.acceptedCount()).toBe(1);
      expect(f.executionBody()).toBe('');
    } finally {
      f.close();
    }
  });

  it('serves the bodyless Pi continuation preflight only for the selected Pod and exact metadata', async () => {
    const f = fixture();
    const checkPi = vi.fn(async () => undefined);
    const checkAcp = vi.fn(async () => undefined);
    const server = new ApiServer({ host: '127.0.0.1', port: 0, authMiddleware: new AuthMiddleware({
      authenticator: {
        canAuthenticate: () => true,
        authenticate: async () => ({ success: true, context: { type: 'solid', webId: user.webId } }),
      },
    }) });
    registerLocalRunDeliveryRoute(server, {
      podBaseUrlResolver: async (owner, requested) =>
        owner === user.webId && (!requested || requested === user.podIri) ? user.podIri : undefined,
      resolveDevice: async () => undefined,
      checkAcpContinuation: checkAcp,
      checkPiContinuation: checkPi,
    });
    try {
      await server.start();
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('Missing test server address');
      const endpoint = new URL(LOCAL_RUN_CONTINUATION_CHECK_PATH, `http://127.0.0.1:${address.port}/`);
      const send = (body: unknown, pod: string | null = user.podIri) => fetch(endpoint, {
        method: 'POST',
        headers: { authorization: 'Bearer fixture', 'content-type': 'application/json',
          ...(pod !== null && { 'x-xpod-pod-url': pod }) },
        body: JSON.stringify(body),
      });
      const pi = {
        requestId: 'pi-continuation-request', runId: 'task/example/2026/11/25/runs.ttl#run_continuation',
        targetDeviceId: executor.deviceId, projection: { ...request.projection, continueFrom: request.runId },
      };
      const accepted = await send(pi);
      expect(accepted.status).toBe(204);
      expect(accepted.headers.get('cache-control')).toBe('no-store');
      expect(checkPi).toHaveBeenCalledOnce();
      expect(checkPi).toHaveBeenCalledWith(pi, { ...user, deviceId: executor.deviceId });
      expect(checkAcp).not.toHaveBeenCalled();

      const withBody = await send({ ...pi, body: 'must stay in the browser' });
      expect(withBody.status).toBe(404);
      await withBody.arrayBuffer();
      const otherPod = await send(pi, 'https://pod.example.test/other/');
      expect(otherPod.status).toBe(403);
      await otherPod.arrayBuffer();
      const unselected = await send(pi, null);
      expect(unselected.status).toBe(403);
      await unselected.arrayBuffer();
      expect(checkPi).toHaveBeenCalledOnce();

      checkPi.mockRejectedValueOnce(new Error('stale predecessor'));
      const stale = await send({ ...pi, requestId: 'stale-pi-continuation' });
      expect(stale.status).toBe(404);
      expect(await stale.json()).toEqual({ error: 'No matching native continuation on this device' });

      const acp = { ...pi, projection: { ...pi.projection, runner: 'acp:claude' } };
      expect((await send(acp)).status).toBe(204);
      expect(checkAcp).toHaveBeenCalledOnce();
      expect(checkPi).toHaveBeenCalledTimes(2);
    } finally {
      await server.stop();
      f.close();
    }
  });
});
