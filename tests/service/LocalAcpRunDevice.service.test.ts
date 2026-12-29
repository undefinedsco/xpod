import { mkdirSync, mkdtempSync, realpathSync, rmSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { describe, expect, it, vi } from 'vitest';
import { createSqliteRuntime } from '../../packages/xpod-afs/src/sqlite/SqliteRuntime';
import { ApiServer } from '../../src/api/ApiServer';
import { AcpAgentRuntime } from '../../src/api/chatkit/runtime/AcpAgentRuntime';
import { registerLocalRunDeliveryRoute } from '../../src/api/handlers/LocalRunDeliveryHandler';
import { AuthMiddleware } from '../../src/api/middleware/AuthMiddleware';
import type { AgentRuntimeEvent } from '../../src/api/runs/AgentRuntimeTypes';
import { InstalledAcpDevices } from '../../src/api/runs/InstalledAcpDevices';
import { extractAcpWorkerTaskPolicy, LocalAcpRunDevice, MAX_CONCURRENT_ACP_RUNS,
  type LocalAcpRunDeviceOptions } from '../../src/api/runs/LocalAcpRunDevice';
import { LOCAL_RUN_DELIVERY_PATH } from '../../src/api/runs/LocalRunDelivery';
import { LocalRunDispatchStore } from '../../src/api/runs/LocalRunDispatchStore';
import type { ApprovedApprovalRecord, LocalPendingApproval } from '../../src/api/runs/PiDurableToolRecovery';
import { withWorkspaceRoots } from '../../src/api/runs/RoutineWorkspaceApprovals';
import type { RunExecutionInput } from '../../src/api/runs/RunExecutionBackend';
import { RunProjectionOutbox, type RunProjection } from '../../src/api/runs/RunProjectionOutbox';

const scope = { webId: 'https://id.example.test/owner#me', podIri: 'https://pod.example.test/owner/', deviceId: 'mini' };
const request = {
  requestId: 'phone-request', runId: 'task/example/2026/11/25/runs.ttl#run_one', targetDeviceId: scope.deviceId,
  projection: {
    workspace: `${scope.podIri}work/`, thread: `${scope.podIri}.data/task/example/index.ttl#thread`,
    runner: 'acp:claude', createdAt: 1,
  },
  body: 'kept on sender or executing device',
};

function fixture() {
  const root = resolve('.test-data/pi-e1/native-device');
  mkdirSync(root, { recursive: true });
  const storageDir = mkdtempSync(join(root, 'fixture-'));
  const published: RunProjection[] = [];
  const context = { userId: scope.webId };
  const start = vi.fn(async function* (input: RunExecutionInput): AsyncGenerator<AgentRuntimeEvent> {
    yield { type: 'text', text: 'native-only response' };
    input.localExecution?.confirmTurnCompleted?.();
  });
  const options = {
    storageDir, scope,
    registry: { hasProbedRuntime: vi.fn().mockReturnValue(true), start },
    resolveContext: vi.fn().mockResolvedValue(undefined),
    resolveTaskPolicy: undefined as LocalAcpRunDeviceOptions['resolveTaskPolicy'],
    resolveSuperAgentControl: undefined as LocalAcpRunDeviceOptions['resolveSuperAgentControl'],
    syncNextProjection: (outbox: RunProjectionOutbox) => outbox.syncNext(async projection => {
      published.push(projection);
      return { runId: projection.runId, version: projection.version };
    }),
  };
  return { options, published, context, start, clean: () => rmSync(storageDir, { recursive: true, force: true }) };
}

it.each<{ events: AgentRuntimeEvent[]; confirmed: boolean; status: 'failed' | 'completed' }>([
  { events: [{ type: 'text', text: 'partial reply' }], confirmed: false, status: 'failed' },
  { events: [
    { type: 'tool_call', name: 'tool/example', requestId: 'permission', arguments: '{}' },
  ], confirmed: true, status: 'completed' },
])('projects $status from the actual ACP terminal result', async ({ events, confirmed, status }) => {
  const f = fixture();
  f.options.resolveContext.mockResolvedValue(f.context);
  f.start.mockImplementation(async function* (input) {
    yield* events;
    if (confirmed) input.localExecution?.confirmTurnCompleted?.();
  });
  const device = await LocalAcpRunDevice.open(f.options);
  try {
    device.accept(request, scope);
    await vi.waitFor(() => expect(f.published.map(projection => projection.status)).toHaveLength(2), { timeout: 6_000 });
    expect(f.published.map(projection => projection.status)).toEqual(['running', status]);
  } finally {
    await device.close();
    f.clean();
  }
});

it('routes an authorized HTTP delivery to native ACP and publishes only local Run metadata', async () => {
  const f = fixture();
  const device = await LocalAcpRunDevice.open(f.options);
  const resolvePi = vi.fn();
  const resolveAcp = vi.fn(async (owner: typeof scope) => owner.deviceId === scope.deviceId ? device : undefined);
  const server = new ApiServer({ host: '127.0.0.1', port: 0, authMiddleware: new AuthMiddleware({
    authenticator: {
      canAuthenticate: () => true,
      authenticate: async () => ({ success: true, context: { type: 'solid', webId: scope.webId } }),
    },
  }) });
  registerLocalRunDeliveryRoute(server, {
    podBaseUrlResolver: async (owner) => owner === scope.webId ? scope.podIri : undefined,
    resolveDevice: resolvePi,
    resolveAcpDevice: resolveAcp,
  });

  try {
    await server.start();
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Missing fixture address');
    const endpoint = new URL(LOCAL_RUN_DELIVERY_PATH, `http://127.0.0.1:${address.port}`);
    const send = (targetDeviceId: string) => fetch(endpoint, {
      method: 'POST', headers: { authorization: 'Bearer fixture', 'content-type': 'application/json' },
      body: JSON.stringify({ ...request, targetDeviceId }),
    });
    await expect(LocalAcpRunDevice.open(f.options)).rejects.toThrow('owned by another writer');
    const wrong = await send('other-device');
    expect(wrong.status).toBe(503);
    await wrong.arrayBuffer();
    const accepted = await send(scope.deviceId);
    expect(accepted.status).toBe(200);
    const receipt = await accepted.json();
    expect(receipt).toMatchObject({ requestId: request.requestId, runId: request.runId, attemptId: expect.any(String) });
    expect(JSON.stringify(receipt)).not.toContain(request.body);
    expect(resolveAcp).toHaveBeenCalledWith(scope, 'claude');
    expect(resolvePi).not.toHaveBeenCalled();
    expect(f.start).not.toHaveBeenCalled();
    f.options.resolveContext.mockResolvedValue(f.context);
    const replay = await send(scope.deviceId);
    expect(await replay.json()).toEqual(receipt);

    await vi.waitFor(() => expect(f.published.map(p => p.status)).toEqual(['running', 'completed']), { timeout: 6_000 });
    expect(f.start).toHaveBeenCalledOnce();
    expect(f.start).toHaveBeenCalledWith(expect.objectContaining({
      prompt: request.body, conversation: [], context: f.context,
      config: { workspace: request.projection.workspace, runner: { protocol: 'acp', type: 'claude' } },
      localExecution: { scope, requestId: request.requestId, attemptId: receipt.attemptId, confirmTurnCompleted: expect.any(Function) },
    }));
    expect(JSON.stringify(f.published)).not.toMatch(/kept on sender|native-only response|phone-request/u);
  } finally {
    await server.stop();
    await device.close();
    f.clean();
  }
}, 15_000);

it('keeps the typed sign-in cause on the exact failed attempt across restart and never on ordinary failures', async () => {
  const f = fixture();
  f.options.resolveContext.mockResolvedValue(f.context);
  const ordinaryRun = 'task/example/2026/11/25/runs.ttl#run_ordinary';
  f.start.mockImplementation(async function* (input) {
    if (input.runId !== request.runId) {
      yield { type: 'error', message: 'ACP request failed (code=-32603)' };
      return;
    }
    yield { type: 'error', message: 'ACP request failed (code=-32000)', failureReason: 'sign-in-required' };
  });
  const db = createSqliteRuntime().openDatabase(join(f.options.storageDir, 'device.sqlite'));
  const dispatch = new LocalRunDispatchStore(db, scope);
  const outbox = new RunProjectionOutbox(db, scope);
  const receipts = [dispatch.accept(request, scope), dispatch.accept({
    ...request, requestId: 'ordinary-request', runId: ordinaryRun,
    projection: { ...request.projection, thread: `${scope.podIri}.data/task/other/index.ttl#thread` },
  }, scope)];
  db.close();
  let device = await LocalAcpRunDevice.open(f.options);
  try {
    await vi.waitFor(() => expect(f.published.map(projection => projection.status))
      .toEqual(['running', 'failed', 'running', 'failed']), { timeout: 6_000 });
    // The cause is the typed terminal fact of exactly this attempt.
    expect(device.failureReasonFor(request.runId, scope)).toBe('sign-in-required');
    expect(device.failureReasonFor(ordinaryRun, scope)).toBeUndefined();
    expect(device.failureReasonFor('task/example/2026/11/25/runs.ttl#run_missing', scope)).toBeUndefined();
    await device.close();
    // Both the reason and the exact attempt survive a device restart; the
    // content binding is unchanged and no replay is stored.
    f.published.length = 0;
    device = await LocalAcpRunDevice.open(f.options);
    expect(device.failureReasonFor(request.runId, scope)).toBe('sign-in-required');
    expect(device.failureReasonFor(ordinaryRun, scope)).toBeUndefined();
    expect(f.start).toHaveBeenCalledTimes(2);
    expect(f.published).toEqual([]);
    expect(device.findNativeHistoryBinding(request.runId, scope)).toMatchObject({
      runId: receipts[0].runId, attemptId: receipts[0].attemptId,
    });
    // A foreign scope cannot read the same Run's cause.
    expect(() => device.failureReasonFor(request.runId, { ...scope, webId: 'https://id.example.test/other#me' }))
      .toThrow('outside this execution device scope');
  } finally {
    await device.close();
    f.clean();
  }
}, 20_000);

it('never stores a sign-in cause for a cancelled ACP attempt', async () => {
  const f = fixture();
  f.options.resolveContext.mockResolvedValue(f.context);
  const resolveCancellation = vi.fn().mockResolvedValue(false);
  f.start.mockImplementation(async function* ({ signal }) {
    yield { type: 'error', message: 'ACP turn cancelled by caller' };
    if (!signal?.aborted) await new Promise<void>(done => signal?.addEventListener('abort', () => done(), { once: true }));
  });
  const device = await LocalAcpRunDevice.open({ ...f.options, resolveCancellation });
  try {
    const receipt = device.accept(request, scope);
    await vi.waitFor(() => expect(f.start).toHaveBeenCalledOnce(), { timeout: 5_000 });
    resolveCancellation.mockResolvedValue(true);
    await vi.waitFor(() => expect(f.published.map(projection => projection.status)).toEqual(['running', 'cancelled']),
      { timeout: 8_000, interval: 100 });
    expect(resolveCancellation).toHaveBeenCalledWith(receipt, expect.any(AbortSignal));
    expect(device.failureReasonFor(request.runId, scope)).toBeUndefined();
  } finally {
    await device.close();
    f.clean();
  }
}, 15_000);


it('recovers a lost live process as interrupted and executes only the next explicit Run', async () => {
  const f = fixture();
  const db = createSqliteRuntime().openDatabase(join(f.options.storageDir, 'device.sqlite'));
  const dispatch = new LocalRunDispatchStore(db, scope);
  const outbox = new RunProjectionOutbox(db, scope);
  const old = dispatch.accept(request, scope);
  const later = { ...request, requestId: 'next-explicit-run', runId: 'task/example/2026/11/25/runs.ttl#run_two', body: 'new turn' };
  dispatch.accept(later, scope);
  expect(dispatch.beginAcp(old, () => {
    outbox.reconcileNativeStatusInTransaction({ runId: old.runId, status: 'running', startedAt: 2, updatedAt: 2 });
  })).toBe(true);
  db.close();
  f.options.resolveContext.mockResolvedValue(f.context);
  const device = await LocalAcpRunDevice.open(f.options);
  try {
    await vi.waitFor(() => expect(f.published.map(p => [p.runId, p.status])).toEqual([
      [old.runId, 'running'], [old.runId, 'failed'], [later.runId, 'running'], [later.runId, 'completed'],
    ]), { timeout: 6_000 });
    expect(f.start).toHaveBeenCalledOnce();
    expect(f.start).toHaveBeenCalledWith(expect.objectContaining({ runId: later.runId, prompt: 'new turn' }));
  } finally {
    await device.close();
    f.clean();
  }
}, 12_000);

it('stops the active ACP turn only after the exact attempt has a durable stop decision', async () => {
  const f = fixture();
  f.options.resolveContext.mockResolvedValue(f.context);
  f.start.mockImplementation(async function* ({ signal }) {
    yield { type: 'text', text: 'ongoing response' };
    if (!signal?.aborted) await new Promise<void>(done => signal?.addEventListener('abort', () => done(), { once: true }));
  });
  const resolveCancellation = vi.fn().mockResolvedValue(false);
  const device = await LocalAcpRunDevice.open({ ...f.options, resolveCancellation });
  try {
    const receipt = device.accept(request, scope);
    await vi.waitFor(() => expect(f.start).toHaveBeenCalledOnce());
    expect(resolveCancellation).toHaveBeenCalledWith(receipt, expect.any(AbortSignal));
    expect(f.start.mock.calls[0][0].signal?.aborted).toBe(false);
    resolveCancellation.mockResolvedValue(true);
    await vi.waitFor(() => expect(f.published.map(p => p.status)).toEqual(['running', 'cancelled']), { timeout: 6_000 });
    expect(f.start.mock.calls[0][0].signal?.aborted).toBe(true);
  } finally {
    await device.close();
    f.clean();
  }
}, 12_000);

it('cancels a revoked local turn while Pod stop polling hangs and keeps the other executor runnable', async () => {
  const f = fixture();
  f.options.resolveContext.mockResolvedValue(f.context);
  const verifyExecution = vi.fn(async (_workspace: string, _executor: string) => true);
  const resolveCancellation = vi.fn(async (_receipt: { requestId: string }, _signal: AbortSignal) => false);
  f.start.mockImplementation(async function* ({ config, signal, localExecution }) {
    yield { type: 'text', text: 'native response' };
    if (config.runner.type === 'claude' && !signal?.aborted) {
      await new Promise<void>(done => signal?.addEventListener('abort', () => done(), { once: true }));
    }
    if (!signal?.aborted) localExecution?.confirmTurnCompleted?.();
  });
  const device = await LocalAcpRunDevice.open({ ...f.options, verifyExecution, resolveCancellation });
  try {
    device.accept(request, scope);
    await vi.waitFor(() => expect(f.start).toHaveBeenCalledOnce());
    const signal = f.start.mock.calls[0][0].signal;
    resolveCancellation.mockImplementation(async ({ requestId }, pollSignal: AbortSignal) => {
      if (requestId !== request.requestId) return false;
      await new Promise<void>(done => pollSignal.addEventListener('abort', () => done(), { once: true }));
      return false;
    });
    const cancelledRun = 'task/example/2026/11/25/runs.ttl#run_revoked_waiting';
    const nextRun = 'task/example/2026/11/25/runs.ttl#run_approved_next';
    device.accept({ ...request, requestId: 'revoked-waiting', runId: cancelledRun }, scope);
    device.accept({ ...request, requestId: 'approved-next', runId: nextRun,
      projection: { ...request.projection, thread: `${scope.podIri}.data/task/another/index.ttl#thread`, runner: 'acp:agy' } }, scope);
    expect(signal?.aborted).toBe(false);
    verifyExecution.mockImplementation(async (_workspace, executor) => executor === 'agy');
    await vi.waitFor(() => {
      expect(f.published).toContainEqual(expect.objectContaining({ runId: request.runId, status: 'cancelled' }));
      expect(f.published).toContainEqual(expect.objectContaining({ runId: nextRun, status: 'completed' }));
    }, { timeout: 8_000 });
    expect(signal?.aborted).toBe(true);
    expect(f.start.mock.calls.map(([input]) => input.runId)).toEqual([request.runId, nextRun]);
  } finally {
    await device.close();
    f.clean();
  }
}, 12_000);


it('runs a locally authorized prompt even if the first remote Stop read never responds', async () => {
  const f = fixture();
  f.options.resolveContext.mockResolvedValue(f.context);
  let pollSignal: AbortSignal | undefined;
  const resolveCancellation = vi.fn((_receipt, signal: AbortSignal) => {
    pollSignal = signal;
    return new Promise<boolean>(() => {});
  });
  const device = await LocalAcpRunDevice.open({ ...f.options, resolveCancellation });
  try {
    device.accept(request, scope);
    await vi.waitFor(() => {
      expect(pollSignal?.aborted).toBe(true);
      expect(f.start).toHaveBeenCalledOnce();
      expect(f.published.map(projection => projection.status)).toEqual(['running', 'completed']);
    }, { timeout: 5_000, interval: 100 });
  } finally {
    await device.close();
    f.clean();
  }
}, 10_000);


it('observes a delayed Stop for the same attempt after the initial start wait', async () => {
  const f = fixture();
  f.options.resolveContext.mockResolvedValue(f.context);
  f.start.mockImplementation(async function* ({ signal }) {
    yield { type: 'text', text: 'native response' };
    if (!signal?.aborted) await new Promise<void>(done => signal?.addEventListener('abort', () => done(), { once: true }));
  });
  let stop: ((value: boolean) => void) | undefined;
  const resolveCancellation = vi.fn(() => new Promise<boolean>(resolve => { stop = resolve; }));
  const device = await LocalAcpRunDevice.open({ ...f.options, resolveCancellation });
  try {
    const receipt = device.accept(request, scope);
    await vi.waitFor(() => expect(f.start).toHaveBeenCalledOnce(), { timeout: 5_000 });
    expect(resolveCancellation).toHaveBeenCalledOnce();
    expect(resolveCancellation).toHaveBeenCalledWith(receipt, expect.any(AbortSignal));
    stop?.(true);
    await vi.waitFor(() => expect(f.published.map(projection => projection.status)).toEqual(['running', 'cancelled']),
      { timeout: 6_000, interval: 100 });
    expect(f.start.mock.calls[0][0].signal?.aborted).toBe(true);
  } finally {
    await device.close();
    f.clean();
  }
}, 10_000);

it('opens history from the accepted local binding and discards a replay if the workspace is revoked', async () => {
  const f = fixture();
  let authorized = true;
  const read = vi.fn().mockResolvedValue({ status: 'complete', items: [{ kind: 'agent_text', text: 'private history' }] });
  const installed = new InstalledAcpDevices({
    storageRoot: f.options.storageDir, deviceId: scope.deviceId, resolvePod: async () => scope.podIri,
    installation: { registry: f.options.registry,
      resolveContext: async owner => owner.webId === scope.webId && owner.podIri === scope.podIri
        ? { _cachedWebId: scope.webId, _cachedPodBaseUrl: scope.podIri } : undefined,
      verifyExecution: async () => authorized, readSessionHistory: read,
    },
    pod: { syncNextLocalRunProjection: vi.fn().mockResolvedValue(false), isProjectedRunCancellationRequested: vi.fn(),
      createRunApprovalSource: vi.fn(), loadTask: vi.fn() },
    authorizeScheduledTask: async () => false,
  });
  const openHistory = (webId = scope.webId) => installed.readSessionHistory(request.runId, { webId, podIri: scope.podIri },
    new AbortController().signal);
  try {
    expect(await openHistory()).toEqual({ status: 'unavailable', items: [] });
    expect(read).not.toHaveBeenCalled();
    const writer = await installed.resolve(scope, 'claude');
    if (!writer) throw new Error('Expected enrolled fixture');
    const accepted = await writer.accept(request, scope);
    await vi.waitFor(() => expect(f.start).toHaveBeenCalledOnce());
    expect(await openHistory('https://id.example.test/other#me')).toEqual({ status: 'unavailable', items: [] });
    expect(read).not.toHaveBeenCalled();
    expect((await openHistory()).status).toBe('complete');
    expect(read).toHaveBeenCalledWith({ scope, workspace: request.projection.workspace, executor: 'claude',
      threadId: request.projection.thread, runId: accepted.runId, attemptId: accepted.attemptId, signal: expect.any(AbortSignal) });
    read.mockImplementationOnce(async () => {
      authorized = false;
      return { status: 'complete', items: [{ kind: 'agent_text', text: 'discard this' }] };
    });
    expect(await openHistory()).toEqual({ status: 'unavailable', items: [] });
    expect(f.start).toHaveBeenCalledOnce();
  } finally {
    await installed.close();
    f.clean();
  }
});

it('attaches the typed sign-in cause to the exact failed Run only after revalidating scope and grant', async () => {
  const f = fixture();
  f.options.resolveContext.mockResolvedValue(f.context);
  f.start.mockImplementation(async function* (input) {
    if (input.runId === request.runId) {
      yield { type: 'error', message: 'ACP request failed (code=-32000)', failureReason: 'sign-in-required' };
      return;
    }
    yield { type: 'error', message: 'ACP request failed (code=-32603)' };
  });
  const ordinary = { ...request, requestId: 'ordinary-request', runId: 'task/example/2026/11/25/runs.ttl#run_ordinary',
    projection: { ...request.projection, thread: `${scope.podIri}.data/task/other/index.ttl#thread` } };
  let authorized = true;
  const read = vi.fn().mockResolvedValue({ status: 'complete', items: [{ kind: 'agent_text', text: 'prior history' }] });
  const installed = new InstalledAcpDevices({
    storageRoot: f.options.storageDir, deviceId: scope.deviceId, resolvePod: async () => scope.podIri,
    installation: { registry: f.options.registry,
      resolveContext: async owner => owner.webId === scope.webId && owner.podIri === scope.podIri
        ? { _cachedWebId: scope.webId, _cachedPodBaseUrl: scope.podIri } : undefined,
      verifyExecution: async () => authorized, readSessionHistory: read,
    },
    pod: { syncNextLocalRunProjection: vi.fn().mockResolvedValue(false), isProjectedRunCancellationRequested: vi.fn(),
      createRunApprovalSource: vi.fn(), loadTask: vi.fn() },
    authorizeScheduledTask: async () => false,
  });
  const openHistory = (runId = request.runId) => installed.readSessionHistory(runId, { webId: scope.webId, podIri: scope.podIri },
    new AbortController().signal);
  try {
    const writer = await installed.resolve(scope, 'claude');
    if (!writer) throw new Error('Expected enrolled fixture');
    await writer.accept(request, scope);
    await writer.accept(ordinary, scope);
    await vi.waitFor(() => expect(f.start).toHaveBeenCalledTimes(2), { timeout: 8_000 });
    // Completed prior history and items are preserved for both Runs.
    expect(await openHistory()).toEqual({
      status: 'complete', items: [{ kind: 'agent_text', text: 'prior history' }], failureReason: 'sign-in-required',
    });
    expect(await openHistory(ordinary.runId)).toEqual({
      status: 'complete', items: [{ kind: 'agent_text', text: 'prior history' }],
    });
    // Transcript availability does not change the accepted Run's local cause.
    read.mockResolvedValueOnce({ status: 'unavailable', items: [] });
    expect(await openHistory()).toEqual({ status: 'unavailable', items: [], failureReason: 'sign-in-required' });
    read.mockResolvedValueOnce({ status: 'complete', items: [], failureReason: 'sign-in-required' });
    expect(await openHistory(ordinary.runId)).toEqual({ status: 'complete', items: [] });
    // A missing or foreign Run never inherits the sign-in cause.
    expect(await openHistory('task/example/2026/11/25/runs.ttl#run_missing')).toEqual({ status: 'missing', items: [] });
    expect(await installed.readSessionHistory(request.runId,
      { webId: 'https://id.example.test/other#me', podIri: scope.podIri }, new AbortController().signal))
      .toEqual({ status: 'unavailable', items: [] });
    // The final grant check also protects a read already in progress.
    read.mockImplementationOnce(async () => {
      authorized = false;
      return { status: 'complete', items: [{ kind: 'agent_text', text: 'prior history' }] };
    });
    expect(await openHistory()).toEqual({ status: 'unavailable', items: [] });
    // A revoked grant discards the replay and the cause with it.
    authorized = false;
    expect(await openHistory()).toEqual({ status: 'unavailable', items: [] });
  } finally {
    await installed.close();
    f.clean();
  }
}, 20_000);

describe('several accepted Runs on one device', () => {
  const blockingStart = (f: ReturnType<typeof fixture>) => {
    const release = new Map<string, () => void>();
    f.start.mockImplementation(async function* (input) {
      yield { type: 'text', text: 'native response' };
      await new Promise<void>(done => {
        release.set(input.runId, done);
        input.signal?.addEventListener('abort', () => done(), { once: true });
      });
      if (!input.signal?.aborted) input.localExecution?.confirmTurnCompleted?.();
    });
    return release;
  };
  /** Another Task with its own conversation, in `workspace` (the shared one unless given). */
  const task = (name: string, workspace = request.projection.workspace) => ({
    ...request, requestId: `request-${name}`, runId: `task/${name}/2026/11/25/runs.ttl#run`,
    projection: { ...request.projection, workspace, thread: `${scope.podIri}.data/task/${name}/index.ttl#thread` },
  });
  const taskIri = (name: string) => `${scope.podIri}.data/task/${name}/index.ttl#task_${name}`;
  const inOwnWorkspace = (name: string) => task(name, `${scope.podIri}${name}/`);
  const settled = (f: ReturnType<typeof fixture>, runId: string, status: string) => vi.waitFor(
    () => expect(f.published).toContainEqual(expect.objectContaining({ runId, status })), { timeout: 6_000 });

  it('runs the Tasks of different workspaces at the same time', async () => {
    const f = fixture();
    f.options.resolveContext.mockResolvedValue(f.context);
    const release = blockingStart(f);
    const device = await LocalAcpRunDevice.open(f.options);
    try {
      const second = inOwnWorkspace('second');
      device.accept(request, scope);
      device.accept(second, scope);
      // Neither turn has ended, yet both are executing.
      await vi.waitFor(() => expect(f.start).toHaveBeenCalledTimes(2), { timeout: 6_000 });
      expect(f.start.mock.calls.map(([input]) => input.runId)).toEqual([request.runId, second.runId]);
      release.get(second.runId)!();
      await settled(f, second.runId, 'completed');
      expect(f.published).not.toContainEqual(expect.objectContaining({ runId: request.runId, status: 'completed' }));
      release.get(request.runId)!();
      await settled(f, request.runId, 'completed');
    } finally {
      await device.close();
      f.clean();
    }
  }, 15_000);

  it('runs the Tasks of one workspace one at a time, in acceptance order', async () => {
    const f = fixture();
    f.options.resolveContext.mockResolvedValue(f.context);
    const release = blockingStart(f);
    const device = await LocalAcpRunDevice.open(f.options);
    try {
      // A different Task and executor, but the same directory.
      const sameWorkspace = { ...task('same'), projection: { ...task('same').projection, runner: 'acp:agy' } };
      const elsewhere = inOwnWorkspace('elsewhere');
      device.accept(request, scope);
      device.accept(sameWorkspace, scope);
      device.accept(elsewhere, scope);
      await vi.waitFor(() => expect(f.start).toHaveBeenCalledTimes(2), { timeout: 6_000 });
      // The busy workspace's later Task waits; another workspace overtakes it.
      expect(f.start.mock.calls.map(([input]) => input.runId)).toEqual([request.runId, elsewhere.runId]);
      release.get(elsewhere.runId)!();
      await settled(f, elsewhere.runId, 'completed');
      await delay(300);
      expect(f.start).toHaveBeenCalledTimes(2);
      release.get(request.runId)!();
      await vi.waitFor(() => expect(f.start).toHaveBeenCalledTimes(3), { timeout: 6_000 });
      expect(f.start.mock.calls[2][0].runId).toBe(sameWorkspace.runId);
      release.get(sameWorkspace.runId)!();
      await settled(f, sameWorkspace.runId, 'completed');
    } finally {
      await device.close();
      f.clean();
    }
  }, 20_000);

  it(`launches at most ${MAX_CONCURRENT_ACP_RUNS} workspaces at once and starts the next when one ends`, async () => {
    const f = fixture();
    f.options.resolveContext.mockResolvedValue(f.context);
    const release = blockingStart(f);
    const device = await LocalAcpRunDevice.open(f.options);
    try {
      const runs = Array.from({ length: MAX_CONCURRENT_ACP_RUNS + 1 }, (_, index) => inOwnWorkspace(`run${index}`));
      for (const run of runs) device.accept(run, scope);
      await vi.waitFor(() => expect(f.start).toHaveBeenCalledTimes(MAX_CONCURRENT_ACP_RUNS), { timeout: 6_000 });
      await delay(300);
      expect(f.start).toHaveBeenCalledTimes(MAX_CONCURRENT_ACP_RUNS);
      release.get(runs[1].runId)!();
      await vi.waitFor(() => expect(f.start).toHaveBeenCalledTimes(MAX_CONCURRENT_ACP_RUNS + 1), { timeout: 6_000 });
      expect(f.start.mock.calls.at(-1)![0].runId).toBe(runs.at(-1)!.runId);
    } finally {
      await device.close();
      f.clean();
    }
  }, 15_000);

  it('stops only the Run whose workspace was revoked, and a restart fails every lost turn', async () => {
    const f = fixture();
    f.options.resolveContext.mockResolvedValue(f.context);
    blockingStart(f);
    const verifyExecution = vi.fn(async (_workspace: string, _executor: string) => true);
    const first = await LocalAcpRunDevice.open({ ...f.options, verifyExecution });
    const revoked = inOwnWorkspace('revoked');
    const kept = inOwnWorkspace('kept');
    first.accept(revoked, scope);
    first.accept(kept, scope);
    await vi.waitFor(() => expect(f.start).toHaveBeenCalledTimes(2), { timeout: 6_000 });
    verifyExecution.mockImplementation(async workspace => workspace !== revoked.projection.workspace);
    await settled(f, revoked.runId, 'cancelled');
    const keptSignal = f.start.mock.calls.find(([input]) => input.runId === kept.runId)![0].signal;
    expect(keptSignal?.aborted).toBe(false);

    // Closing releases the storage lock, as a crash would; the next owner never resumes a lost turn.
    const db = createSqliteRuntime().openDatabase(join(f.options.storageDir, 'device.sqlite'));
    const dispatch = new LocalRunDispatchStore(db, scope);
    const lost = inOwnWorkspace('lost');
    dispatch.accept(lost, scope);
    dispatch.beginAcp(dispatch.receipt(lost.requestId)!, () => {});
    db.close();
    await first.close();
    expect(keptSignal?.aborted).toBe(true);
    f.published.length = 0;
    const second = await LocalAcpRunDevice.open({ ...f.options, verifyExecution });
    try {
      await vi.waitFor(() => expect(f.published).toEqual(expect.arrayContaining([
        expect.objectContaining({ runId: kept.runId, status: 'failed' }),
        expect.objectContaining({ runId: lost.runId, status: 'failed' }),
      ])), { timeout: 6_000 });
      expect(f.start).toHaveBeenCalledTimes(2);
    } finally {
      await second.close();
      f.clean();
    }
  }, 20_000);

  it('leaves a policy-read failure pending, runs later accepted work, and retries the earlier Run once', async () => {
    const f = fixture();
    f.options.resolveContext.mockResolvedValue(f.context);
    const firstTask = task('policy-first');
    const secondTask = task('policy-second');
    const firstId = taskIri('policy-first');
    const secondId = taskIri('policy-second');
    const first = { ...firstTask, projection: { ...firstTask.projection, task: firstId } };
    const second = { ...secondTask, projection: { ...secondTask.projection, task: secondId } };
    let firstPolicyAvailable = false;
    let observeFirstPolicyFailure!: () => void;
    const firstPolicyFailure = new Promise<void>((resolve) => { observeFirstPolicyFailure = resolve; });
    const resolveTaskPolicy = vi.fn(async ({ taskId }: { taskId: string; context: unknown; signal: AbortSignal }) => {
      if (taskId === firstId && !firstPolicyAvailable) {
        observeFirstPolicyFailure();
        throw new Error('temporary task policy read failure');
      }
      return undefined;
    });
    f.options.resolveTaskPolicy = resolveTaskPolicy;
    const device = await LocalAcpRunDevice.open(f.options);
    try {
      device.accept(first, scope);
      device.accept(second, scope);
      await firstPolicyFailure;
      await settled(f, second.runId, 'completed');
      expect(f.start).toHaveBeenCalledTimes(1);
      expect(f.start.mock.calls.map(([input]) => input.runId)).toEqual([second.runId]);
      expect(f.start.mock.calls.some(([input]) => input.runId === first.runId)).toBe(false);

      firstPolicyAvailable = true;
      device.setMaxConcurrentRuns(null);
      await vi.waitFor(() => expect(f.start).toHaveBeenCalledTimes(2), { timeout: 6_000 });
      expect(f.start.mock.calls.map(([input]) => input.runId)).toEqual([second.runId, first.runId]);
      await settled(f, first.runId, 'completed');
      expect(resolveTaskPolicy.mock.calls.filter(([input]) => input.taskId === firstId).length).toBeGreaterThanOrEqual(2);
      expect(f.start.mock.calls.filter(([input]) => input.runId === first.runId)).toHaveLength(1);
    } finally {
      await device.close();
      f.clean();
    }
  }, 15_000);

  it('keeps only the exact requested model on a SuperAgent control Run', async () => {
    const f = fixture();
    f.options.resolveContext.mockResolvedValue(f.context);
    const control = { binding: { runId: request.runId }, close: vi.fn(async () => undefined) } as never;
    f.options.resolveSuperAgentControl = vi.fn(async () => control);
    f.options.resolveTaskPolicy = vi.fn()
      .mockResolvedValueOnce({ model: 'codex-exact-model', modelTier: 'strong', swarmRole: 'builder', ownedPaths: ['src/only-this'] })
      .mockResolvedValueOnce(undefined);
    const device = await LocalAcpRunDevice.open(f.options);
    try {
      const managed = { ...request, projection: { ...request.projection, task: taskIri('superagent') } };
      const noModelTask = task('superagent-no-model');
      const noModel = { ...noModelTask, projection: { ...noModelTask.projection, task: taskIri('superagent-no-model') } };
      device.accept(managed, scope);
      device.accept(noModel, scope);
      await vi.waitFor(() => expect(f.start).toHaveBeenCalledTimes(2), { timeout: 6_000 });
      expect(f.start.mock.calls[0]![0].config).toMatchObject({
        agentRole: 'superagent', model: 'codex-exact-model', runner: { protocol: 'acp', type: 'claude' },
      });
      expect(f.start.mock.calls[0]![0].config).not.toHaveProperty('modelTier');
      expect(f.start.mock.calls[0]![0].config).not.toHaveProperty('swarmRole');
      expect(f.start.mock.calls[0]![0].config).not.toHaveProperty('ownedPaths');
      expect(f.start.mock.calls[1]![0].config).not.toHaveProperty('model');
    } finally {
      await device.close();
      f.clean();
    }
  }, 12_000);
});

it('rejects explicitly malformed model policy instead of treating it as unrequested', () => {
  expect(extractAcpWorkerTaskPolicy({})).toBeUndefined();
  expect(extractAcpWorkerTaskPolicy({ model: ' exact-model ' })).toEqual({ model: 'exact-model' });
  for (const model of [ ['first', 'second'], 17, { id: 'model' }, '' ]) {
    expect(() => extractAcpWorkerTaskPolicy({ model })).toThrow('Invalid explicit Task model policy');
  }
});

it('keeps the full detail of an open native approval only on the device and removes it once decided', async () => {
  const f = fixture();
  f.options.resolveContext.mockResolvedValue(f.context);
  const workspace = mkdtempSync(join(f.options.storageDir, '..', 'workspace-'));
  const realWorkspace = realpathSync(workspace);
  const published: LocalPendingApproval[] = [];
  const decided: ApprovedApprovalRecord[] = [];
  const source = {
    publishPending: vi.fn(async (approval: LocalPendingApproval) => { published.push(approval); }),
    feed: { listDecided: vi.fn(async () => decided) },
    receipts: { writeDeliveryReceipt: vi.fn(async () => undefined) },
  };
  f.start.mockImplementation(async function* (input: RunExecutionInput) {
    const bridge = input.localExecution?.permissionBridge;
    if (!bridge) throw new Error('Missing approval bridge');
    // The real ACP runtime against the fixture agent: a tool_call, then an id-only permission request.
    const runtime = new AcpAgentRuntime({ permissionBridge: withWorkspaceRoots(bridge, { workspace: realWorkspace }) });
    yield* runtime.run({
      threadId: 'thread-approval-detail', prompt: 'hello', signal: input.signal,
      config: {
        workspace: `file://localhost${realWorkspace}`, idleMs: 10_000,
        runner: { type: 'codex', protocol: 'acp', argv: [ 'node', resolve('tests/fixtures/acp-permission-agent.js'), 'announced-tool-call' ] },
        aiConnection: { baseUrl: 'http://127.0.0.1:9/v1', apiKey: 'fixture-key', model: 'fixture' },
      },
    } as never);
    input.localExecution?.confirmTurnCompleted?.();
  });
  const device = await LocalAcpRunDevice.open({ ...f.options, resolveApprovals: async () => source });
  try {
    expect(statSync(join(f.options.storageDir, 'device.sqlite')).mode & 0o777).toBe(0o600);
    const receipt = device.accept(request, scope);
    await vi.waitFor(() => expect(published).toHaveLength(1), { timeout: 10_000 });
    const [ approval ] = published;
    expect(device.readApprovalDetail(request.runId, approval.approvalId, scope)).toEqual({
      operation: { kind: 'other', title: 'bash' },
      command: { line: 'git status' },
      files: [],
      changes: [],
      reason: 'I will check the repository status.',
      scope: { workspace: 'inside', limits: [] },
      outerSandbox: false,
    });
    expect(() => device.readApprovalDetail(request.runId, approval.approvalId, { ...scope, podIri: 'https://pod.example.test/other/' }))
      .toThrow('outside this execution device scope');
    expect(device.readApprovalDetail('task/example/2026/11/25/runs.ttl#run_other', approval.approvalId, scope)).toBeUndefined();
    expect(JSON.stringify(approval)).not.toMatch(/git status|repository status/u);
    expect(approval.description).toContain('详情请在执行设备上查看');

    decided.push({ approvalId: approval.approvalId, attemptId: receipt.attemptId, decision: { outcome: 'approved', decidedAt: Date.now() } });
    await vi.waitFor(() => expect(f.published.map(projection => projection.status)).toContain('completed'), { timeout: 10_000 });
    expect(device.readApprovalDetail(request.runId, approval.approvalId, scope)).toBeUndefined();
  } finally {
    await device.close();
    f.clean();
    rmSync(workspace, { recursive: true, force: true });
  }
}, 30_000);
