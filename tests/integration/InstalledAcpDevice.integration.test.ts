import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { drizzle, eq } from '@undefineds.co/drizzle-solid';
import { approvalResource, threadResource } from '@undefineds.co/models';
import { PodChatKitStore } from '../../src/api/chatkit/pod-store';
import type { StoreContext } from '../../src/api/chatkit/store';
import { loadConfigFromEnv } from '../../src/api/container';
import { startApiService, type ApiServiceHandle } from '../../src/api/runtime';
import type { AgentProcessPolicy } from '../../src/api/runs/AgentProcessSupervisor';
import { LOCAL_RUN_CONTINUATION_CHECK_PATH, LOCAL_RUN_DELIVERY_PATH } from '../../src/api/runs/LocalRunDelivery';
import { scheduledLocalRunIdentity, type EventLocalRunReference } from '../../src/api/runs/ScheduledLocalRun';
import { readRunApprovalDeliveryMarker, RUN_APPROVAL_DELIVERY_METADATA } from '../../src/api/runs/RunApprovalDelivery';
import { Run } from '../../src/api/runs/schema';
import { resolveDataResource } from '../../src/api/runs/store';
import { resolveTaskResource } from '../../src/api/tasks/store';
import { CredentialStatus } from '../../src/credential/schema/types';
import { runExecutionScopeKey, type RunProjectionScope } from '../../src/api/runs/RunProjectionOutbox';
import { localPiStorageRoot } from '../../src/api/runs/createInstalledLocalPiExecution';
import {
  MAX_CONCURRENT_ACP_RUNS_LIMIT,
  MIN_CONCURRENT_ACP_RUNS,
  resolveDefaultMaxConcurrentAcpRuns,
} from '../../src/api/runs/LocalAcpRunDevice';
import { getSqliteRuntime } from '../../src/storage/SqliteRuntime';
import { XpodTestStack } from '../helpers/XpodTestStack';
import { launchFixture, reviewedClaudeFixture } from '../helpers/fixtureAcpLaunch';
import { loginWithClientCredentials, setupAccount } from './helpers/solidAccount';
import { readShellSnapshot } from '../../ui/src/shell/shell-state';

it('recovers native dispatch and delivers an owner decision to the live ACP request through the installed Local API', async () => {
  const fixtures = path.resolve('.test-data', 'acp-installed');
  await mkdir(fixtures, { recursive: true });
  const root = await mkdtemp(path.join(fixtures, 'runtime-'));
  const stack = new XpodTestStack();
  const deviceId = 'acp-device-fixture';
  let acceptedScope: RunProjectionScope | undefined;
  let workspace: string | undefined;
  let approvedContext: StoreContext | undefined;
  let api: ApiServiceHandle | undefined;
  let reopenApi: (() => Promise<void>) | undefined;
  let executionApproved = true;
  let workspaceOnDisk = true;
  let access: 'none' | 'enroll' | 'allow' = 'none';
  const workdir = path.join(root, 'approved-workspace');
  await mkdir(workdir);
  const { reviewed } = reviewedClaudeFixture(root, true);
  const launchAdapter = vi.fn((policy: AgentProcessPolicy) => launchFixture({ ...policy, env: { HOME: policy.sessionDir } }));
  const resolveWorkspace = vi.fn(async (request: { workspace: string }) => request.workspace === workspace ? { workdir } : undefined);
  const installation = {
    executors: [reviewed], supervisor: { launch: launchAdapter }, resolveWorkspace,
    async authorizeTaskWorkspace(input: { scope: RunProjectionScope; workspace: string }) {
      return input.scope.podIri === acceptedScope?.podIri && input.workspace === workspace;
    },
    async taskWorkspaces(scope: RunProjectionScope) {
      return executionApproved && scope.podIri === acceptedScope?.podIri && workspace
        ? [{ workspace, runner: 'acp:claude' as const }] : [];
    },
    async verifyExecution() { return executionApproved && workspaceOnDisk; },
    async resolveContext(scope: RunProjectionScope) {
      if (access === 'none' || scope.webId !== acceptedScope?.webId || scope.podIri !== acceptedScope.podIri ||
          scope.deviceId !== acceptedScope.deviceId) return undefined;
      if (access === 'enroll') access = 'none';
      return approvedContext;
    },
  };
  const launch = () => stack.start('local', {
    runtimeRoot: root, transport: 'port', apiOpen: false, logLevel: 'warn', env: { XPOD_NODE_ID: deviceId },
    apiRunner: {
      name: 'fixture-local-acp',
      start: async options => {
        const config = loadConfigFromEnv();
        const open = () => startApiService({
          open: options.open, authContext: options.authContext, initializeLogger: false, runtimeHost: options.runtimeHost,
          config, reviewedAcpInstallation: installation,
        });
        const stop = async () => {
          const active = api;
          api = undefined;
          await active?.stop();
        };
        api = await open();
        reopenApi = async () => {
          await stop();
          api = await open();
        };
        return { ...api, stop };
      },
    },
  });

  try {
    await launch();
    const owner = await setupAccount(stack.baseUrl, 'native-acp');
    expect(owner).toBeTruthy();
    const session = await loginWithClientCredentials(owner!);
    const scope = { webId: owner!.webId, podIri: owner!.podUrl, deviceId };
    acceptedScope = scope;
    const pod = new PodChatKitStore({});
    const authorized = await pod.createTrustedContext({ webId: scope.webId, podUrl: scope.podIri, fetch: session.fetch });
    approvedContext = authorized;
    workspace = new URL('work/', scope.podIri).href;
    const body = 'native-install-private-input';
    const runId = 'task/work/2026/11/25/runs.ttl#run_installed_acp';
    const request = {
      requestId: 'installed-native-acp', runId, targetDeviceId: deviceId, body,
      projection: {
        workspace, thread: new URL('.data/task/work/index.ttl#thread', scope.podIri).href,
        runner: 'acp:claude', createdAt: 100,
      },
    };
    const wrapper = `sk-${Buffer.from(`${owner!.clientId}:${owner!.clientSecret}`).toString('base64')}`;
    const send = (pathName: string, input?: object) => stack.runtimeFetch(new URL(pathName, stack.baseUrl), {
      method: input ? 'POST' : 'GET',
      headers: { authorization: `Bearer ${wrapper}`, 'x-xpod-pod-url': scope.podIri, 'content-type': 'application/json' },
      body: input && JSON.stringify(input),
    });
    const refused = await send(LOCAL_RUN_DELIVERY_PATH, request);
    expect(refused.status).toBe(503);
    await refused.arrayBuffer();
    approvedContext = { ...authorized, _cachedPodBaseUrl: 'https://another-pod.invalid/' };
    access = 'enroll';
    const crossPod = await send(LOCAL_RUN_DELIVERY_PATH, request);
    expect(crossPod.status).toBe(503);
    await crossPod.arrayBuffer();
    approvedContext = { auth: { type: 'solid', webId: scope.webId, authorizedPodUrl: scope.podIri, viaGatewayApiKey: true } };
    access = 'enroll';
    const gatewayKey = await send(LOCAL_RUN_DELIVERY_PATH, request);
    expect(gatewayKey.status).toBe(503);
    await gatewayKey.arrayBuffer();
    approvedContext = authorized;
    access = 'enroll';
    const wrong = await send(LOCAL_RUN_DELIVERY_PATH, { ...request, targetDeviceId: 'another-device' });
    expect(wrong.status).toBe(503);
    await wrong.arrayBuffer();
    const admitted = await send(LOCAL_RUN_DELIVERY_PATH, request);
    expect(admitted.status).toBe(200);
    const receipt = await admitted.json();
    expect(receipt).toMatchObject({ runId, attemptId: expect.any(String) });
    expect(resolveWorkspace).not.toHaveBeenCalled();

    access = 'allow';
    await reopenApi!();
    await vi.waitFor(async () => {
      const result = await send(`/v1/runs/${encodeURIComponent(runId)}`);
      expect(result.status).toBe(200);
      expect(await result.json()).toMatchObject({ run: { runner: 'acp:claude', status: 'completed' } });
    }, { timeout: 8_000 });
    expect(resolveWorkspace).toHaveBeenCalledOnce();
    expect(resolveWorkspace).toHaveBeenCalledWith(expect.objectContaining({
      scope, workspace, runId, executor: 'claude', attemptId: receipt.attemptId,
    }));
    expect(launchAdapter.mock.calls.filter(([policy]) => policy.workdir === workdir)).toHaveLength(1);
    const catalog = await send('/api/tasks');
    expect(catalog.status).toBe(200);
    const entries = (await catalog.json()).execution;
    const defaultLimit = resolveDefaultMaxConcurrentAcpRuns();
    expect(entries).toEqual({
      deviceId,
      workspaces: [{ runner: 'acp:claude', workspace }],
      acceptsTaskAssignments: true,
      concurrency: {
        limit: defaultLimit,
        defaultLimit,
        mode: 'auto',
        min: MIN_CONCURRENT_ACP_RUNS,
        max: MAX_CONCURRENT_ACP_RUNS_LIMIT,
        running: 0,
        waitingInput: 0,
        available: defaultLimit,
      },
      executors: [{
        runner: 'acp:claude', label: 'Claude Code', version: '1.2.3', installed: true, probed: true,
        availability: 'unverified', authenticated: 'unknown', verified: false, quota: null,
        sessionRestore: 'load',
      }],
    });
    const deviceCatalog = await send('/api/tasks/execution');
    expect(deviceCatalog.status).toBe(200);
    expect(await deviceCatalog.json()).toEqual({ execution: entries });
    expect(JSON.stringify(entries)).not.toContain(workdir);
    const pairingDevice = api!.container.resolve('installedAcpDevices')!;
    const pairingSignal = new AbortController().signal;
    expect(await pairingDevice.approvesRemotePairing(scope, pairingSignal)).toBe(true);
    expect(await pairingDevice.approvesRemotePairing({ ...scope, deviceId: 'other-device' }, pairingSignal)).toBe(false);
    workspaceOnDisk = false;
    expect(await pairingDevice.approvesRemotePairing(scope, pairingSignal)).toBe(false);
    workspaceOnDisk = true;
    access = 'none';
    expect(await pairingDevice.approvesRemotePairing(scope, pairingSignal)).toBe(false);
    const unavailableDevice = await send('/api/tasks/execution');
    expect(unavailableDevice.status).toBe(200);
    expect(await unavailableDevice.json()).not.toHaveProperty('execution');
    const unavailableCatalog = await send('/api/tasks');
    expect(unavailableCatalog.status).toBe(200);
    expect(await unavailableCatalog.json()).not.toHaveProperty('execution');
    access = 'allow';
    const replay = await send(LOCAL_RUN_DELIVERY_PATH, request);
    expect(await replay.json()).toEqual(receipt);
    const resource = await session.fetch(new URL(`.data/${runId.split('#')[0]}`, scope.podIri), { headers: { accept: 'text/turtle' } });
    expect(resource.status).toBe(200);
    expect(await resource.text()).not.toContain(body);

    const permissionRun = {
      ...request,
      requestId: 'installed-acp-approval',
      runId: 'task/work/2026/11/25/runs.ttl#run_installed_acp_approval',
      body: 'fixture-request-permission:keep this on the executor',
    };
    const started = await send(LOCAL_RUN_DELIVERY_PATH, permissionRun);
    expect(started.status).toBe(200);
    const startedReceipt = await started.json();
    const target = resolveDataResource(scope.podIri, permissionRun.runId);
    const freshDb = () => drizzle({
      fetch: session.fetch, info: { webId: scope.webId, isLoggedIn: true },
    }, { podUrl: scope.podIri, schema: { approvalResource, Run } });
    const awaitApproval = async (forRun: string) => {
      await vi.waitFor(async () => {
        const status = await send(`/v1/runs/${encodeURIComponent(forRun)}`);
        expect(status.status).toBe(200);
        expect(await status.json()).toMatchObject({ run: { status: 'waiting_input' } });
        expect(await freshDb().select().from(approvalResource)
          .where(eq(approvalResource.target, resolveDataResource(scope.podIri, forRun)))).toHaveLength(1);
      }, { timeout: 10_000, interval: 200 });
      const db = freshDb();
      const [approval] = await db.select().from(approvalResource)
        .where(eq(approvalResource.target, resolveDataResource(scope.podIri, forRun)));
      return { db, approval, approvalIri: db.resolveRowIri(approvalResource, approval) };
    };
    const { db, approval, approvalIri } = await awaitApproval(permissionRun.runId);
    expect(approval).toMatchObject({ target, assignedTo: scope.webId, status: 'pending', action: 'urn:xpod:acp:permission:edit', risk: 'high' });
    await vi.waitFor(async () => {
      const snapshotDb = freshDb();
      const snapshot = await readShellSnapshot(snapshotDb);
      const pendingApproval = snapshot.attention.find(item => item.approvalId === approvalIri);
      expect(pendingApproval).toMatchObject({ run: target, kind: 'approval', deviceApproval: true });
      expect(threadResource.resolveIriForDatabase(snapshotDb, pendingApproval!.thread!)).toBe(approval.thread);
      expect(snapshot.attention.find(item => item.kind === 'run' && item.run === target)?.resumeApproval)
        .toBeUndefined();
    }, { timeout: 5_000, interval: 200 });
    for (const privateValue of ['private-fixture-id', 'private-fixture-title', 'native-fixture-permission', permissionRun.body]) {
      expect(JSON.stringify(approval)).not.toContain(privateValue);
    }
    const effect = path.join(workdir, 'fixture-approval-effect');
    await expect(readFile(effect)).rejects.toMatchObject({ code: 'ENOENT' });
    await db.updateByIri(approvalResource, approvalIri, {
      status: 'approved', resolvedAt: new Date(), decisionBy: scope.webId,
    });
    await vi.waitFor(async () => {
      expect(await readFile(effect, 'utf8')).toBe('approved once');
      const run = await freshDb().findById(Run, permissionRun.runId);
      expect(run?.status).toBe('completed');
      const marker = (run?.metadata as Record<string, unknown> | undefined)?.[RUN_APPROVAL_DELIVERY_METADATA];
      const delivery = readRunApprovalDeliveryMarker(typeof marker === 'string' ? marker : JSON.stringify(marker));
      expect(delivery).toMatchObject({ deviceId, attemptId: startedReceipt.attemptId, receipts: {
        [approval.toolCallId!]: { status: 'delivered', approval: approvalIri },
      } });
    }, { timeout: 10_000, interval: 200 });

    await rm(effect);
    const stoppedRun = {
      ...permissionRun,
      requestId: 'installed-acp-closed-approval',
      runId: 'task/work/2026/11/25/runs.ttl#run_installed_acp_closed_approval',
    };
    const stopped = await send(LOCAL_RUN_DELIVERY_PATH, stoppedRun);
    expect(stopped.status).toBe(200);
    const stoppedReceipt = await stopped.json();
    const stale = await awaitApproval(stoppedRun.runId);
    const nativeLaunch = await launchAdapter.mock.results.at(-1)?.value;
    expect(nativeLaunch?.status).toBe('launched');
    const cancellation = await send(`/v1/runs/${encodeURIComponent(stoppedRun.runId)}/cancel`, {});
    expect(cancellation.status).toBe(200);
    await cancellation.arrayBuffer();
    await nativeLaunch?.completed;

    // A decision saved after the executor has gone cannot continue that RPC.
    await stale.db.updateByIri(approvalResource, stale.approvalIri, {
      status: 'approved', resolvedAt: new Date(), decisionBy: scope.webId,
    });
    const replayStopped = await send(LOCAL_RUN_DELIVERY_PATH, stoppedRun);
    expect(await replayStopped.json()).toEqual(stoppedReceipt);
    expect(launchAdapter.mock.calls.filter(([policy]) => policy.workdir === workdir)).toHaveLength(3);
    await expect(readFile(effect)).rejects.toMatchObject({ code: 'ENOENT' });
    const stoppedRow = await freshDb().findById(Run, stoppedRun.runId);
    expect(stoppedRow?.status).toBe('cancelled');
    const closedMarker = (stoppedRow?.metadata as Record<string, unknown> | undefined)?.[RUN_APPROVAL_DELIVERY_METADATA];
    expect(readRunApprovalDeliveryMarker(typeof closedMarker === 'string' ? closedMarker : JSON.stringify(closedMarker)))
      .toMatchObject({ attemptId: stoppedReceipt.attemptId, receipts: {} });

    const taskContext: StoreContext = { ...authorized, auth: {
      type: 'solid', webId: scope.webId, authorizedPodUrl: scope.podIri, viaApiKey: true,
      clientId: owner!.clientId, clientSecret: owner!.clientSecret,
    } };
    approvedContext = taskContext;
    const taskService = api!.container.resolve('taskService');
    const scheduler = api!.container.resolve('inngestTaskScheduler');
    const binding = await api!.container.resolve('taskAuthBindingService')
      .createBinding({ id: 'installed-acp-schedule-binding' }, taskContext);
    const { task: scheduledTask } = await taskService.createTask({
      title: 'Repeat on the approved host', prompt: 'private scheduled execution',
      runner: 'acp:claude', workspace, triggerKind: 'interval', startAt: 300, intervalSeconds: 60,
      authBinding: binding,
    }, taskContext);
    await expect(scheduler.materializeDueTasks(taskContext, { now: 300 })).rejects.toThrow('registered execution device');
    expect((await taskService.loadTask(scheduledTask.id, taskContext)).nextRunAt).toBe(300);

    const enrolledTask = await send(LOCAL_RUN_DELIVERY_PATH, {
      ...request,
      requestId: 'installed-acp-bind-scheduled-task',
      runId: 'task/work/2026/11/25/runs.ttl#run_installed_acp_task_binding',
      projection: {
        ...request.projection,
        task: resolveTaskResource(scope.podIri, scheduledTask.id),
        thread: resolveDataResource(scope.podIri, scheduledTask.thread),
      },
    });
    expect(enrolledTask.status).toBe(200);
    await enrolledTask.arrayBuffer();
    const [scheduled] = await scheduler.materializeDueTasks(taskContext, { now: 300 });
    expect(scheduled.run).toMatchObject({ status: 'queued', runner: 'acp:claude', createdAt: 300 });
    expect(scheduled.task.nextRunAt).toBe(360);
    await vi.waitFor(async () => {
      const row = await freshDb().findById(Run, scheduled.run.id);
      expect(row).toMatchObject({ status: 'completed', runner: 'acp:claude' });
    }, { timeout: 10_000, interval: 200 });
    const runPath = `/api/tasks/run?id=${encodeURIComponent(scheduledTask.id)}`;
    const invocation = { requestId: 'installed-native-manual-run', requestedAt: 310 };
    const manual = await send(runPath, invocation);
    expect(manual.status).toBe(200);
    const manualRun = (await manual.json()).run;
    const duplicateManual = await send(runPath, invocation);
    expect(duplicateManual.status).toBe(200);
    expect((await duplicateManual.json()).run).toEqual(manualRun);
    expect(manualRun).toMatchObject({ runner: 'acp:claude', createdAt: 310 });
    const persistedTaskContext = await pod.createTrustedContext({ webId: scope.webId, podUrl: scope.podIri, fetch: session.fetch });
    expect(await taskService.loadTask(scheduledTask.id, persistedTaskContext)).toMatchObject({ nextRunAt: 360, lastRunAt: 310 });
    await vi.waitFor(async () => {
      const row = await freshDb().findById(Run, manualRun.id);
      expect(row).toMatchObject({ status: 'completed', runner: 'acp:claude' });
    }, { timeout: 10_000, interval: 200 });

    await api!.container.resolve('chatKitStore').updateCredentialStatus(taskContext, binding.id, CredentialStatus.INACTIVE);
    await expect(scheduler.materializeDueTasks(taskContext, { now: 360 })).rejects.toThrow('Scheduled task credential is unavailable');
    expect((await taskService.loadTask(scheduledTask.id, taskContext)).nextRunAt).toBe(360);
    const selected = launchAdapter.mock.calls.filter(([policy]) => policy.workdir === workdir);
    expect(selected).toHaveLength(6);

    const issuer = api!.config.solidBaseUrl ?? api!.config.publicUrl;
    expect(issuer).toBeTruthy();
    await api!.container.resolve('taskCredentialStore')!.grant({
      ownerWebId: scope.webId, issuer: issuer!, clientId: owner!.clientId, clientSecret: owner!.clientSecret, status: 'active',
    });
    const createInput = { prompt: 'New assignment instruction', runner: 'acp:claude', kind: 'interval', intervalSeconds: 60, workspace, deviceId };
    const foreign = await send('/api/tasks', { ...createInput, deviceId: 'foreign-fixture-device' });
    expect(foreign.status).toBe(400);
    await foreign.arrayBuffer();
    const unapproved = await send('/api/tasks', { ...createInput, workspace: new URL('other-work/', scope.podIri).href });
    expect(unapproved.status).toBe(400);
    await unapproved.arrayBuffer();
    const created = await send('/api/tasks', createInput);
    expect(created.status).toBe(200);
    const { task: assigned } = await created.json();
    expect(assigned).toMatchObject({ runner: 'acp:claude', deviceId });
    const assignmentReadback = await pod.createTrustedContext({ webId: scope.webId, podUrl: scope.podIri, fetch: session.fetch });
    const assignedTask = await taskService.loadTask(assigned.id, assignmentReadback);
    const bypass = await send(LOCAL_RUN_DELIVERY_PATH, {
      ...request,
      requestId: 'assigned-task-raw-bypass',
      runId: 'task/work/2026/11/25/runs.ttl#run_assigned_task_raw',
      projection: { ...request.projection, task: resolveTaskResource(scope.podIri, assigned.id),
        thread: resolveDataResource(scope.podIri, assignedTask.thread) },
    });
    expect(bypass.status).toBe(409);
    await bypass.arrayBuffer();
    const firstInvocation = { requestId: 'first-assigned-task-run', requestedAt: 380 };
    const assignedRunPath = `/api/tasks/run?id=${encodeURIComponent(assigned.id)}`;
    const firstAssigned = await send(assignedRunPath, firstInvocation);
    const assignedResult = await firstAssigned.json();
    expect(firstAssigned.status, assignedResult.error).toBe(200);
    const { run: assignedRun } = assignedResult;
    const replayAssigned = await send(assignedRunPath, firstInvocation);
    expect(await replayAssigned.json()).toMatchObject({ run: { id: assignedRun.id } });
    await vi.waitFor(async () => {
      expect(await freshDb().findById(Run, assignedRun.id)).toMatchObject({ status: 'completed', runner: 'acp:claude' });
    }, { timeout: 10_000, interval: 200 });
    expect(launchAdapter.mock.calls.filter(([policy]) => policy.workdir === workdir)).toHaveLength(7);

    const eventName = 'fixture.deployment';
    const triggered = await send('/api/tasks', { ...createInput, kind: 'event', eventName });
    expect(triggered.status).toBe(200);
    const eventTask = (await triggered.json()).task;
    const eventInput = {
      requestId: 'fixture-staged-event', eventName, occurredAt: Math.floor(Date.now() / 1000),
      payload: { detail: 'private source event fixture' },
    };
    executionApproved = false;
    const pendingEvent = await send('/api/tasks/events', eventInput);
    expect(pendingEvent.status).toBe(200);
    expect(await pendingEvent.json()).toMatchObject({ delivery: 'pending', event: { id: eventInput.requestId, hasPayload: true } });
    const stagedReference: EventLocalRunReference = {
      kind: 'scheduled-task', schedule: 'event', taskId: eventTask.id, targetDeviceId: deviceId,
      scheduledFor: eventInput.occurredAt, eventId: eventInput.requestId, eventName, hasPayload: true,
    };
    const device = api!.container.resolve('installedAcpDevices')!;
    expect(device.loadEventPayload(stagedReference, scope)).toEqual(eventInput.payload);
    const { runId: eventRun } = scheduledLocalRunIdentity(stagedReference);
    executionApproved = true;
    await vi.waitFor(async () => {
      const published = await freshDb().findById(Run, eventRun);
      expect(published).toMatchObject({ status: 'completed', runner: 'acp:claude' });
      expect(JSON.stringify(published)).not.toContain(eventInput.payload.detail);
    }, { timeout: 24_000, interval: 350 });
    await vi.waitFor(() => {
      expect(() => device.loadEventPayload(stagedReference, scope)).toThrow('Event payload is not available');
    }, { timeout: 8_000, interval: 200 });
    const replayedEvent = await send('/api/tasks/events', eventInput);
    expect(await replayedEvent.json()).toMatchObject({ delivery: 'accepted', event: { id: eventInput.requestId } });
    const conflictingEvent = await send('/api/tasks/events', { ...eventInput, payload: { detail: 'different input' } });
    expect(conflictingEvent.status).toBe(400);
    await conflictingEvent.arrayBuffer();
    expect(launchAdapter.mock.calls.filter(([policy]) => policy.workdir === workdir)).toHaveLength(8);

    const revoked = {
      ...request,
      requestId: 'installed-acp-approval-revoked',
      runId: 'task/work/2026/11/25/runs.ttl#run_authority_revoked',
      body: 'fixture-request-permission:stop if local authority disappears',
    };
    const revocable = await send(LOCAL_RUN_DELIVERY_PATH, revoked);
    expect(revocable.status).toBe(200);
    const revocableReceipt = await revocable.json();
    await awaitApproval(revoked.runId);
    const runningChild = await launchAdapter.mock.results.at(-1)?.value;
    expect(runningChild?.status).toBe('launched');
    executionApproved = false;
    await vi.waitFor(async () => {
      expect(await freshDb().findById(Run, revoked.runId)).toMatchObject({ status: 'cancelled' });
    }, { timeout: 10_000, interval: 200 });
    await runningChild?.completed;
    expect(await (await send(LOCAL_RUN_DELIVERY_PATH, revoked)).json()).toEqual(revocableReceipt);
    const denied = await send(LOCAL_RUN_DELIVERY_PATH, {
      ...revoked, requestId: 'new-run-after-authority-revoked',
      runId: 'task/work/2026/11/25/runs.ttl#run_new_after_revocation',
    });
    expect(denied.status).toBe(409);
    await denied.arrayBuffer();
    expect(launchAdapter.mock.calls.filter(([policy]) => policy.workdir === workdir)).toHaveLength(9);

    // Keep the user's authenticated device connection and local bindings live.
    // Disconnect only the device's Pod data transport, independently of the sender.
    let podReachable = true;
    let disconnectedDataReads = 0;
    const syncFetch: typeof fetch = async (input, init) => {
      if (!podReachable) {
        disconnectedDataReads++;
        throw new Error('Fixture disconnected the device from Pod data');
      }
      return session.fetch(input, init);
    };
    approvedContext = await pod.createTrustedContext({ webId: scope.webId, podUrl: scope.podIri, fetch: syncFetch });
    executionApproved = true;
    const down = {
      ...request, requestId: 'native-acp-pod-data-offline',
      runId: 'chat/default/2026/11/25/runs.ttl#run_pod_data_offline',
      projection: { ...request.projection, createThread: true,
        thread: new URL('.data/chat/default/index.ttl#thread_pod_data_offline', scope.podIri).href },
      body: 'private native input while Pod data is disconnected',
    };
    podReachable = false;
    const unavailablePodAccess = vi.spyOn(api!.container.resolve('ownerPodAccess'), 'getPodFetch')
      .mockRejectedValue(new Error('Fixture disconnected caller Pod data'));
    let offlineReceipt: { attemptId: string };
    try {
      const availableDevice = await send('/api/tasks/execution');
      expect(availableDevice.status).toBe(200);
      expect(await availableDevice.json()).toEqual({
        execution: { ...entries, piWorkspace: scope.podIri, continuesPi: true, acceptsManagedSchedules: true },
      });
      expect(unavailablePodAccess).not.toHaveBeenCalled();
      const admittedOffline = await send(LOCAL_RUN_DELIVERY_PATH, down);
      expect(admittedOffline.status).toBe(200);
      offlineReceipt = await admittedOffline.json();
      expect(offlineReceipt).toMatchObject({ requestId: down.requestId, runId: down.runId, targetDeviceId: deviceId });
    } finally { unavailablePodAccess.mockRestore(); }

    const localStorage = localPiStorageRoot(api!.config.databaseUrl, api!.config.solidRootFilePath!);
    if (!localStorage) throw new Error('The device must have private run storage');
    const scopeKey = runExecutionScopeKey(scope);
    const digest = createHash('sha256').update(scopeKey).digest('hex');
    const deviceDb = path.join(localStorage, 'native-acp', digest, 'device.sqlite');
    const localProjection = () => {
      const db = getSqliteRuntime().openDatabase(deviceDb);
      try {
        const head = db.prepare<{ payload: string }>(
          'SELECT payload FROM run_projection_head WHERE scope = ? AND run_id = ?',
        ).get(scopeKey, down.runId);
        const cursor = db.prepare<{ sequence: number }>(
          'SELECT sequence FROM run_projection_cursor WHERE scope = ?',
        ).get(scopeKey)?.sequence ?? 0;
        const pending = db.prepare<{ sequence: number }>(
          "SELECT sequence FROM run_projection_outbox WHERE scope = ? AND json_extract(payload, '$.runId') = ? ORDER BY sequence",
        ).all(scopeKey, down.runId).map(row => row.sequence);
        return { head: head && JSON.parse(head.payload), cursor, pending };
      } finally { db.close(); }
    };
    await vi.waitFor(() => {
      expect(localProjection().head).toMatchObject({ status: 'completed', version: 2 });
    }, { timeout: 10_000, interval: 200 });
    const unpublished = localProjection();
    expect(unpublished.pending).toHaveLength(2);
    expect(unpublished.cursor).toBeLessThan(unpublished.pending[0]);
    expect(disconnectedDataReads).toBeGreaterThan(0);
    expect(await freshDb().findById(Run, down.runId)).toBeNull();
    expect(launchAdapter.mock.calls.filter(([policy]) => policy.workdir === workdir)).toHaveLength(10);

    // Reopen the execution writer while keeping the Pod and its identity server independent.
    await reopenApi!();
    expect(await (await send(LOCAL_RUN_DELIVERY_PATH, down)).json()).toEqual(offlineReceipt);
    expect(await freshDb().findById(Run, down.runId)).toBeNull();
    expect(localProjection()).toEqual(unpublished);
    podReachable = true;
    await vi.waitFor(async () => {
      const projected = await freshDb().findById(Run, down.runId);
      expect(projected).toMatchObject({ status: 'completed', runner: 'acp:claude' });
      expect(JSON.stringify(projected)).not.toContain(down.body);
      const synced = localProjection();
      expect(synced.pending).toEqual([]);
      expect(synced.cursor).toBe(unpublished.pending[1]);
    }, { timeout: 10_000, interval: 250 });
    expect(launchAdapter.mock.calls.filter(([policy]) => policy.workdir === workdir)).toHaveLength(10);

    const historyPath = `/v1/runs/${encodeURIComponent(down.runId)}/native-history`;
    const nativeHome = launchAdapter.mock.calls.filter(([policy]) => policy.workdir === workdir).at(-1)![0].sessionDir;
    const methods = () => readFile(path.join(nativeHome, 'fixture-methods'), 'utf8');
    const beforeHistory = await methods();
    executionApproved = false;
    expect(await (await send(historyPath)).json()).toEqual({ status: 'unavailable', items: [] });
    expect(await methods()).toBe(beforeHistory);
    executionApproved = true;
    const beforeRead = localProjection();
    const history = await send(historyPath);
    expect(history.status).toBe(200);
    expect(history.headers.get('cache-control')).toBe('no-store');
    expect(await history.json()).toEqual({ status: 'complete', items: [
      { kind: 'user_text', text: down.body }, { kind: 'agent_text', text: `echo:${down.body}` },
    ] });
    expect((await methods()).slice(beforeHistory.length)).toBe('initialize\nsession/load\n');
    expect(localProjection()).toEqual(beforeRead);

    const { createThread: _createThread, ...exactThread } = down.projection;
    const continuation = {
      ...down,
      requestId: 'native-acp-continuation',
      runId: 'chat/default/2026/11/25/runs.ttl#run_native_continuation',
      body: 'fixture-require-native-restore:private next turn',
      projection: { ...exactThread, continueFrom: down.runId },
    };
    const { body: _privateInput, ...check } = continuation;
    const link = await send(`/v1/runs/${encodeURIComponent(down.runId)}/continuation`);
    expect(await link.json()).toEqual({ continuation: {
      runId: down.runId, targetDeviceId: deviceId,
      projection: { thread: down.projection.thread, workspace, runner: 'acp:claude' },
    } });
    const deniedCheck = await send(LOCAL_RUN_CONTINUATION_CHECK_PATH, {
      ...check, projection: { ...check.projection, continueFrom: check.runId },
    });
    expect(deniedCheck.status).toBe(404);
    await deniedCheck.arrayBuffer();
    const withInput = await send(LOCAL_RUN_CONTINUATION_CHECK_PATH, continuation);
    expect(withInput.status).toBe(404);
    await withInput.arrayBuffer();
    const preflight = await send(LOCAL_RUN_CONTINUATION_CHECK_PATH, check);
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get('cache-control')).toBe('no-store');
    const unknownPredecessor = await send(LOCAL_RUN_DELIVERY_PATH, {
      ...continuation,
      projection: { ...continuation.projection, continueFrom: continuation.runId },
    });
    expect(unknownPredecessor.status).toBe(409);
    await unknownPredecessor.arrayBuffer();
    const authContinuation = await send(LOCAL_RUN_DELIVERY_PATH, continuation);
    expect(authContinuation.status).toBe(200);
    const continued = await authContinuation.json();
    expect((await send(LOCAL_RUN_CONTINUATION_CHECK_PATH, check)).status).toBe(204);
    expect(await (await send(LOCAL_RUN_DELIVERY_PATH, continuation)).json()).toEqual(continued);
    await vi.waitFor(async () => {
      const projected = await freshDb().findById(Run, continuation.runId);
      expect(projected).toMatchObject({ status: 'completed', runner: 'acp:claude' });
      expect(JSON.stringify(projected)).not.toContain(continuation.body);
    }, { timeout: 10_000, interval: 250 });
    expect(launchAdapter.mock.calls.filter(([policy]) => policy.workdir === workdir)).toHaveLength(12);
  } finally {
    try { await stack.stop(); } finally { await rm(root, { recursive: true, force: true }); }
  }
}, 90_000);
