import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { loadConfigFromEnv, type ApiContainerConfig } from '../../src/api/container';
import { PodChatKitStore } from '../../src/api/chatkit/pod-store';
import { startApiService, type ApiServiceHandle } from '../../src/api/runtime';
import type { AgentProcessPolicy } from '../../src/api/runs/AgentProcessSupervisor';
import { createLocalDevicePodContext, type LocalDevicePodAccess } from '../../src/api/runs/LocalPiDeviceAccess';
import { createReviewedAcpInstallation } from '../../src/api/runs/createReviewedAcpInstallation';
import { openManagedRunPodAuthority } from '../../src/api/runs/ManagedRunPodBindings';
import { scheduledLocalRunIdentity } from '../../src/api/runs/ScheduledLocalRun';
import { createTaskCredentialSource } from '../../src/api/tasks/TaskCredentialStore';
import { generateTaskResourceId, TASK_EXECUTION_DEVICE_METADATA } from '../../src/api/tasks/store';
import { launchFixture, reviewedClaudeFixture } from '../helpers/fixtureAcpLaunch';
import { XpodTestStack } from '../helpers/XpodTestStack';
import { loginWithClientCredentials, setupAccount } from './helpers/solidAccount';

it.skipIf(process.platform === 'win32')('the mini schedules assigned Cloud Pod tasks with its own approved grant', async () => {
  const directory = path.resolve('.test-data/managed-scheduled-task');
  await mkdir(directory, { recursive: true });
  const root = await realpath(await mkdtemp(path.join(directory, 'fixture-')));
  const podStack = new XpodTestStack();
  const deviceId = 'managed-scheduled-mini';
  let podConfig!: ApiContainerConfig;
  let api: ApiServiceHandle | undefined;
  let authority: Awaited<ReturnType<typeof openManagedRunPodAuthority>> | undefined;
  let installation: Awaited<ReturnType<typeof createReviewedAcpInstallation>> | undefined;
  try {
    await podStack.start('local', {
      runtimeRoot: path.join(root, 'pod'), transport: 'port', apiOpen: false, logLevel: 'warn',
      apiRunner: { name: 'isolated-pod-api', start: options => {
        podConfig = loadConfigFromEnv();
        return startApiService({ ...options, initializeLogger: false, config: podConfig });
      } },
    });
    const owner = await setupAccount(podStack.baseUrl, 'managed-scheduling');
    if (!owner) throw new Error('Fixture could not provision Pod owner');
    const session = await loginWithClientCredentials(owner);
    const pod = new PodChatKitStore({});
    const scope = { webId: owner.webId, podIri: owner.podUrl, deviceId };
    const deviceRoot = path.join(root, 'device');
    const solidRootFilePath = path.join(deviceRoot, 'pod-data');
    const workdir = path.join(deviceRoot, 'work');
    await mkdir(solidRootFilePath, { recursive: true, mode: 0o700 });
    await mkdir(workdir);
    const workspace = new URL('work/', owner.podUrl).href;
    const bindingCache = await openManagedRunPodAuthority({
      storageRoot: deviceRoot, deviceId, cloudApiEndpoint: podStack.baseUrl,
      origin: 'https://managed-scheduled-mini.example.test', local: async () => undefined,
    });
    authority = bindingCache;
    bindingCache.update([{ ...scope, id: 'confirmed-scheduled-device' }]);
    let access: LocalDevicePodAccess | undefined;
    const { reviewed } = reviewedClaudeFixture(deviceRoot);
    const launchAdapter = vi.fn((policy: AgentProcessPolicy) => launchFixture({ ...policy, env: { HOME: policy.sessionDir } }));
    installation = await createReviewedAcpInstallation({
      storageRoot: path.join(deviceRoot, 'native-home'),
      executors: [reviewed],
      supervisor: { launch: launchAdapter },
      resolveContext: async (target, signal) => access && target.webId === scope.webId && target.podIri === scope.podIri && target.deviceId === deviceId
        ? createLocalDevicePodContext(access)(signal) : undefined,
      taskWorkspaces: async () => [{ workspace, runner: 'acp:claude' }],
      authorizeTaskWorkspace: async input => input.scope.podIri === scope.podIri && input.workspace === workspace,
      verifyExecution: async input => input.scope.podIri === scope.podIri && input.workspace === workspace,
      resolveWorkspace: async input => input.workspace === workspace ? { workdir } : undefined,
    });
    api = await startApiService({ initializeLogger: false, config: {
      ...podConfig,
      host: '127.0.0.1', port: 0, socketPath: undefined, oidcIssuer: undefined, nodeId: deviceId,
      databaseUrl: `sqlite:${path.join(deviceRoot, 'identity.sqlite')}`, solidRootFilePath,
      publicUrl: undefined, taskDatabaseUrl: undefined, cloudApiEndpoint: undefined,
      localAcpInstallation: installation, managedRunPodAuthority: bindingCache,
      inngest: { enabled: false },
    } });
    const config = api.config;
    const service = api.container.resolve('managedDeviceTaskService')!;
    const miniStore = api.container.resolve('managedDeviceTaskStore')!;
    const credentialStore = api.container.resolve('taskCredentialStore')!;
    const issuer = config.solidBaseUrl!;
    const grant = await credentialStore.grant({
      ownerWebId: scope.webId, issuer, clientId: owner.clientId, clientSecret: owner.clientSecret, status: 'active',
    });
    access = { scope, grant, resolvePod: bindingCache.resolveKnown, taskCredentials: createTaskCredentialSource({ store: credentialStore, issuer }) };
    expect(await api.container.resolve('aiConnectionsPodBaseUrlResolver')(owner.webId, owner.podUrl)).toBeUndefined();

    const address = api.container.resolve('apiServer').address();
    if (!address || typeof address === 'string') throw new Error('Missing mini API address');
    const header = `sk-${Buffer.from(`${owner.clientId}:${owner.clientSecret}`).toString('base64')}`;
    const send = (pathname: string, value?: object) => fetch(`http://127.0.0.1:${address.port}${pathname}`, {
      method: value ? 'POST' : 'GET', body: value && JSON.stringify(value),
      headers: { Authorization: `Bearer ${header}`, 'X-Xpod-Pod-Url': scope.podIri, 'Content-Type': 'application/json' },
    });
    const catalogue = await send('/api/tasks/execution');
    expect(catalogue.status).toBe(200);
    expect(await catalogue.json()).toMatchObject({ execution: { deviceId, acceptsManagedSchedules: true } });
    const definition = {
      prompt: 'private managed schedule definition', kind: 'interval', intervalSeconds: 60, deviceId, runner: 'acp:claude', workspace,
    };
    const created = await send('/api/tasks', definition);
    const createdBody = await created.json();
    expect(created.status, createdBody.error).toBe(200);
    expect(createdBody.task).toMatchObject({ deviceId, runner: 'acp:claude' });
    const context = () => pod.createTrustedContext({ webId: owner.webId, podUrl: owner.podUrl, fetch: session.fetch });
    const task = await pod.loadTask(createdBody.task.id, await context());
    expect(task.authBinding?.id).toBe(grant.credentialRef);

    const dueAt = Math.floor(Date.now() / 1000) - 2;
    task.nextRunAt = dueAt;
    await pod.saveTask(task, await context());
    const forgedId = generateTaskResourceId({ key: 'task_forged_assignment', createdAt: dueAt });
    await pod.saveTask({
      ...task, id: forgedId, prompt: 'never start this unassigned Task',
      metadata: { [TASK_EXECUTION_DEVICE_METADATA]: deviceId, fixtureForgery: true },
    }, await context());
    const { runId } = scheduledLocalRunIdentity({
      kind: 'scheduled-task', taskId: task.id, targetDeviceId: deviceId, schedule: 'interval', scheduledFor: dueAt,
    });
    type CronCallback = { fn(input: { step: { run<T>(id: string, fn: () => Promise<T>): Promise<T> } }): Promise<unknown> };
    const cron = api.container.resolve('inngestTaskScheduler').materializeDueRunsFunction as unknown as CronCallback;
    const tick = () => cron.fn({ step: { run: (_id, work) => work() } });

    const installed = api.container.resolve('installedAcpDevices')!;
    const readers = [];
    for await (const reader of installed.managedScheduleContexts()) readers.push(reader);
    expect(readers).toHaveLength(1);
    expect(await miniStore.loadTask(task.id, readers[0])).toMatchObject({ nextRunAt: dueAt });
    const due = await miniStore.listTasks({ status: 'active', dueAt: Math.floor(Date.now() / 1000) },
      readers[0], installed.managedTaskIds(readers[0]));
    expect(due.map(item => item.id)).toEqual([task.id]);

    const materializeDueTasks = service.materializeDueTasks.bind(service);
    const failures: string[] = [];
    vi.spyOn(service, 'materializeDueTasks').mockImplementation(async (...args) => {
      try {
        return await materializeDueTasks(...args);
      } catch (error) {
        failures.push(error instanceof Error ? error.message : 'Unexpected scheduling failure');
        throw error;
      }
    });
    const lostAdvance = vi.spyOn(miniStore, 'advanceScheduledTaskOccurrence').mockRejectedValueOnce(new Error('fixture interrupted schedule advance'));
    expect(await tick()).toEqual([]);
    expect(failures).toEqual(['fixture interrupted schedule advance']);
    lostAdvance.mockRestore();
    expect((await pod.loadTask(task.id, await context())).nextRunAt).toBe(dueAt);
    const retried = await tick();
    expect(failures).toHaveLength(1);
    expect(retried).toEqual([{ task: { id: task.id }, run: { id: runId, status: 'queued' } }]);
    expect(await tick()).toEqual([]);
    await vi.waitFor(async () => {
      const published = await pod.loadRun(runId, await context());
      expect(published).toMatchObject({ status: 'completed', runner: 'acp:claude' });
      expect(JSON.stringify(published)).not.toContain(definition.prompt);
    }, { timeout: 10_000, interval: 200 });
    expect(launchAdapter.mock.calls.filter(([policy]) => policy.workdir === workdir)).toHaveLength(1);
    expect((await pod.loadTask(task.id, await context())).nextRunAt).toBeGreaterThan(dueAt);
    const forgedRun = scheduledLocalRunIdentity({
      kind: 'scheduled-task', taskId: forgedId, targetDeviceId: deviceId, schedule: 'interval', scheduledFor: dueAt,
    });
    await expect(pod.loadRun(forgedRun.runId, await context())).rejects.toThrow(/Run not found/i);

    const eventName = 'fixture.managed.change';
    const event = await send('/api/tasks', { ...definition, kind: 'event', eventName });
    const eventBody = await event.json();
    expect(event.status, eventBody.error).toBe(200);
    const eventAt = Math.floor(Date.now() / 1000);
    const eventInput = { requestId: 'managed-fixture-event', occurredAt: eventAt, eventName, payload: { text: 'source-only event input' } };
    const submitted = await send('/api/tasks/events', eventInput);
    expect(submitted.status).toBe(200);
    expect(await submitted.json()).toMatchObject({ delivery: 'accepted', event: { id: eventInput.requestId } });
    const { runId: eventRunId } = scheduledLocalRunIdentity({
      kind: 'scheduled-task', taskId: eventBody.task.id, targetDeviceId: deviceId,
      schedule: 'event', eventName, scheduledFor: eventAt, eventId: eventInput.requestId, hasPayload: true,
    });
    await vi.waitFor(async () => {
      const published = await pod.loadRun(eventRunId, await context());
      expect(published).toMatchObject({ status: 'completed', runner: 'acp:claude' });
      expect(JSON.stringify(published)).not.toContain(eventInput.payload.text);
    }, { timeout: 10_000, interval: 200 });
    expect(await (await send('/api/tasks/events', eventInput)).json()).toMatchObject({ delivery: 'accepted' });
    expect(launchAdapter.mock.calls.filter(([policy]) => policy.workdir === workdir)).toHaveLength(2);

    const manualPrompt = 'private manual managed run';
    const manualCreated = await send('/api/tasks', { ...definition, prompt: manualPrompt, intervalSeconds: 120 });
    const manualCreatedBody = await manualCreated.json();
    expect(manualCreated.status, manualCreatedBody.error).toBe(200);
    const manualTask = await pod.loadTask(manualCreatedBody.task.id, await context());
    const manualNextRunAt = manualTask.nextRunAt;
    expect(manualNextRunAt).toBeGreaterThan(dueAt);
    const manualAt = Math.floor(Date.now() / 1000);
    const manualInvocation = { requestId: 'managed-fixture-manual-run', requestedAt: manualAt };
    const manualReference = {
      kind: 'scheduled-task', schedule: 'manual', taskId: manualTask.id,
      targetDeviceId: deviceId, invocationId: manualInvocation.requestId, scheduledFor: manualAt,
    } as const;
    const { runId: manualRunId } = scheduledLocalRunIdentity(manualReference);
    const publishManualReference = (body: unknown) => fetch(new URL('/v1/runs/pending', podStack.baseUrl), {
      method: 'POST', body: JSON.stringify(body),
      headers: { Authorization: `Bearer ${header}`, 'X-Xpod-Pod-Url': scope.podIri, 'Content-Type': 'application/json' },
    });
    const rejectedBody = await publishManualReference({ ...manualReference, body: manualPrompt });
    expect(rejectedBody.status).toBe(400);
    expect(await rejectedBody.text()).not.toContain(manualPrompt);
    expect((await publishManualReference(manualReference)).status).toBe(204);
    const manualPending = await pod.loadRun(manualRunId, await context());
    expect(manualPending).toMatchObject({ status: 'queued', deliveryState: 'pending' });
    expect(JSON.stringify(manualPending)).not.toContain(manualPrompt);
    expect(launchAdapter.mock.calls.filter(([policy]) => policy.workdir === workdir)).toHaveLength(2);
    const manualPath = `/api/tasks/run?id=${encodeURIComponent(manualTask.id)}`;
    const manualFirst = await session.fetch(`http://127.0.0.1:${address.port}${manualPath}`, {
      method: 'POST', body: JSON.stringify(manualInvocation),
      headers: { 'X-Xpod-Pod-Url': scope.podIri, 'Content-Type': 'application/json' },
    });
    const manualFirstBody = await manualFirst.json();
    expect(manualFirst.status, manualFirstBody.error).toBe(200);
    expect(manualFirstBody.run).toMatchObject({ id: manualRunId, runner: 'acp:claude', createdAt: manualAt });
    const manualSecond = await send(manualPath, manualInvocation);
    const manualSecondBody = await manualSecond.json();
    expect(manualSecond.status, manualSecondBody.error).toBe(200);
    expect(manualSecondBody.run).toMatchObject({ id: manualRunId, createdAt: manualAt });
    await vi.waitFor(async () => {
      const published = await pod.loadRun(manualRunId, await context());
      expect(published).toMatchObject({ status: 'completed', runner: 'acp:claude' });
      expect(JSON.stringify(published)).not.toContain(manualPrompt);
    }, { timeout: 10_000, interval: 200 });
    const manualTerminal = await pod.loadRun(manualRunId, await context());
    expect(manualTerminal).toMatchObject({ id: manualRunId, status: 'completed', deliveryState: 'accepted', createdAt: manualAt });
    expect((await publishManualReference(manualReference)).status).toBe(204);
    expect(await pod.loadRun(manualRunId, await context())).toEqual(manualTerminal);
    const manualReadback = await pod.loadTask(manualTask.id, await context());
    expect(manualReadback.nextRunAt).toBe(manualNextRunAt);
    expect(manualReadback.lastRunAt).toBe(manualAt);
    expect(launchAdapter.mock.calls.filter(([policy]) => policy.workdir === workdir)).toHaveLength(3);

    const forgedTask = await pod.loadTask(forgedId, await context());
    expect(forgedTask.metadata?.[TASK_EXECUTION_DEVICE_METADATA]).toBe(deviceId);
    const unassignedRun = await send(`/api/tasks/run?id=${encodeURIComponent(forgedId)}`,
      { requestId: 'managed-fixture-unassigned-run', requestedAt: manualAt });
    const unassignedRunBody = await unassignedRun.json();
    expect(unassignedRun.status, unassignedRunBody.error).toBe(400);
    expect(unassignedRunBody.error).toBe('Assigned task is not executable on this device');
    expect(launchAdapter.mock.calls.filter(([policy]) => policy.workdir === workdir)).toHaveLength(3);

    bindingCache.update([]);
    expect(await tick()).toEqual([]);
    expect(await service.listTasks(await context())).toBeDefined();
  } finally {
    try {
      if (api) await api.stop();
      else await installation?.close?.();
    } finally {
      try { await authority?.close(); } finally {
        try { await podStack.stop(); } finally { await rm(root, { recursive: true, force: true }); }
      }
    }
  }
}, 90_000);
