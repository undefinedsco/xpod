import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import { expect, it } from 'vitest';
import { asValue } from 'awilix';
import { createApiContainer, type ApiContainerConfig } from '../../src/api/container';
import type { AiConnectionsInvocationKeyIssuer } from '../../src/api/ai-gateway/auth/AiConnectionsInvocationKeyIssuer';
import { registerRoutes } from '../../src/api/container/routes';
import { LOCAL_RUN_DELIVERY_PATH } from '../../src/api/runs/LocalRunDelivery';
import { openManagedRunPodAuthority } from '../../src/api/runs/ManagedRunPodBindings';
import { TaskService } from '../../src/api/tasks/TaskService';
import { scheduledLocalRunIdentity } from '../../src/api/runs/ScheduledLocalRun';
import { localPiStorageRoot } from '../../src/api/runs/createInstalledLocalPiExecution';
import { resolveTaskResource } from '../../src/api/tasks/store';
import { DeploymentRootKeyProvider, SecretCellVault } from '../../src/security/secret-cell';
import { XpodTestStack } from '../helpers/XpodTestStack';
import { setupAccount } from './helpers/solidAccount';

/**
 * The Pi-only mini manages a Cloud Pod it does not host.
 *
 * This fixture proves the whole registered path: the advertised catalogue, the
 * actual `POST /api/tasks` creation, the durable assignment it records, and the
 * production `POST /v1/runs/dispatch` receiver that reads the managed Task
 * through the device's own grant rather than the caller's browser credential.
 */
it('schedules and delivers Pi-only assigned tasks on a paired Cloud Pod', async () => {
  const fixtures = path.resolve('.test-data', 'pi-managed-scheduling');
  await mkdir(fixtures, { recursive: true });
  const root = await mkdtemp(path.join(fixtures, 'runtime-'));
  const deviceId = 'pi-managed-scheduling-mini';
  const stack = new XpodTestStack();
  let authority: Awaited<ReturnType<typeof openManagedRunPodAuthority>> | undefined;
  let api: ReturnType<typeof createApiContainer> | undefined;
  let closeDevice: (() => void | Promise<void>) | undefined;
  try {
    await stack.start('local', {
      runtimeRoot: path.join(root, 'cloud'), transport: 'port', apiOpen: false, logLevel: 'warn',
      env: { XPOD_QLEVER_LOCAL_RUNTIME_COMMAND: process.env.XPOD_QLEVER_LOCAL_RUNTIME_COMMAND },
    });
    const owner = await setupAccount(stack.baseUrl, 'pi-managed-scheduling');
    if (!owner) throw new Error('Fixture could not provision a Pod owner');
    const solidRootFilePath = path.join(root, 'mini-solid');
    await mkdir(solidRootFilePath, { recursive: true });
    const databaseUrl = `sqlite:${path.join(root, 'mini.sqlite')}`;
    const storageRoot = localPiStorageRoot(databaseUrl, solidRootFilePath);
    if (!storageRoot) throw new Error('The mini must derive its private Pi storage root');
    authority = await openManagedRunPodAuthority({
      storageRoot, deviceId, cloudApiEndpoint: stack.baseUrl,
      origin: 'https://pi-managed-scheduling-mini.invalid', local: async () => undefined,
    });
    authority.update([{ id: 'fixture-confirmed-pairing', webId: owner.webId, podIri: owner.podUrl }]);
    const issuer = 'https://pi-managed-scheduling-mini.invalid/';
    const config = {
      edition: 'local', authMode: 'acp', host: '127.0.0.1', port: 0, corsOrigins: [],
      databaseUrl, nodeId: deviceId, solidRootFilePath, publicUrl: issuer, solidBaseUrl: issuer,
      cloudApiEndpoint: stack.baseUrl, oidcIssuer: owner.issuer, cssTokenEndpoint: `${owner.issuer}.oidc/token`,
      managedRunPodAuthority: authority,
      secretCellVaultFactory: () => new SecretCellVault({
        rootKeys: new DeploymentRootKeyProvider({ activeKeyId: 'fixture', keys: { fixture: Buffer.alloc(32, 4) } }),
      }),
      inngest: { enabled: false },
    } as ApiContainerConfig;
    api = createApiContainer(config);
    // The only seams are the model address and the invocation config that
    // opening an enrolled device mints; neither sends a model request here.
    api.register({
      aiConnectionInvocationKeyIssuer: asValue({
        async issue() {
          return { baseUrl: 'http://127.0.0.1:9/v1', apiKey: 'fixture-not-used', model: 'fixture-not-used' };
        },
      } as unknown as AiConnectionsInvocationKeyIssuer),
    });
    registerRoutes(api);
    const server = api.resolve('apiServer');
    await server.start();
    const address = server.address();
    if (!address || typeof address !== 'object') throw new Error('Missing mini API address');
    const paired = api.resolve('installedLocalRunExecution');
    if (!paired?.approvesRemotePairing) throw new Error('The mini must expose its own pairing approval');
    closeDevice = paired.close;
    const scope = { webId: owner.webId, podIri: owner.podUrl, deviceId };
    expect(await paired.approvesRemotePairing(scope, new AbortController().signal)).toBe(false);

    const wrapper = `sk-${Buffer.from(`${owner.clientId}:${owner.clientSecret}`).toString('base64')}`;
    const send = (route: string, method: string, payload?: object) => fetch(
      new URL(route, `http://127.0.0.1:${address.port}`), {
        method,
        headers: { authorization: `Bearer ${wrapper}`, 'content-type': 'application/json', 'x-xpod-pod-url': owner.podUrl },
        body: payload === undefined ? undefined : JSON.stringify(payload),
      });
    const grantResponse = await send('/api/ai/task-credentials', 'POST', { apiKey: wrapper });
    expect(grantResponse.status).toBe(201);
    const grantBody = await grantResponse.json() as { credential: { credentialRef: string; version: number; issuer: string } };
    const grant = grantBody.credential;
    expect(await paired.approvesRemotePairing(scope, new AbortController().signal)).toBe(true);
    expect(api.resolve('installedAcpDevices')).toBeUndefined();

    const catalogue = await send('/api/tasks/execution', 'GET');
    expect(catalogue.status).toBe(200);
    expect(await catalogue.json()).toEqual({ execution: {
      deviceId, piWorkspace: owner.podUrl, continuesPi: true, acceptsManagedSchedules: true, executors: [],
    } });

    const store = api.resolve('managedDeviceTaskStore');
    if (!store) throw new Error('A managed mini needs its confirmed Cloud Task store');
    const context = {
      userId: owner.webId,
      auth: { type: 'solid' as const, webId: owner.webId, authorizedPodUrl: owner.podUrl },
      taskCredential: { credentialRef: grant.credentialRef, version: grant.version },
    };
    expect(await store.listTasks({}, context)).toEqual([]);
    const definitions = [
      { kind: 'interval', intervalSeconds: 60 },
      { kind: 'event', eventName: 'fixture.managed.pi.schedule' },
    ];
    const created: { id: string; kind: string }[] = [];
    for (const definition of definitions) {
      const response = await send('/api/tasks', 'POST', {
        ...definition, deviceId, runner: 'pi:pi', workspace: owner.podUrl, prompt: 'fixture managed instruction',
      });
      const body = await response.json() as { task?: { id: string }; error?: string };
      expect(response.status, body.error).toBe(200);
      created.push({ id: body.task!.id, kind: definition.kind });
    }
    expect(await store.listTasks({}, context)).toHaveLength(2);

    const devices = api.resolve('installedTaskDevices');
    if (!devices) throw new Error('The mini must expose one installed Task selection');
    expect(devices.acceptsManagedTask(await store.loadTask(created[0].id, context), context)).toBe(true);
    const readers = [];
    for await (const reader of devices.managedScheduleContexts()) readers.push(reader);
    expect(readers).toHaveLength(1);
    // The reader owns both assigned Tasks; only the interval one has a due time.
    const listed = await devices.managedTasks(store, { status: 'active' }, readers[0]);
    expect(listed.map(task => task.id).sort()).toEqual(created.map(task => task.id).sort());
    const due = await devices.managedTasks(store, { status: 'active', dueAt: Math.floor(Date.now() / 1000) + 3600 },
      readers[0]);
    expect(due.map(task => task.id)).toEqual([created.find(entry => entry.kind === 'interval')!.id]);

    const scheduledFor = Math.floor(Date.now() / 1000) - 10;
    const previousGrant = {
      id: 'previous-cloud-grant', clientId: 'previous-cloud-client',
      kind: 'solid-client-credentials' as const, webId: owner.webId, status: 'active' as const,
      createdAt: scheduledFor - 30,
    };
    const seeder = new TaskService({ store, executeRuns: false });
    const { task: legacy } = await seeder.createTask({
      prompt: 'old Cloud schedule', workspace: owner.podUrl, runner: 'pi:pi',
      triggerKind: 'interval', intervalSeconds: 60, startAt: scheduledFor, authBinding: previousGrant,
    }, context);
    const occurrence = await store.claimScheduledTaskOccurrence({
      taskId: legacy.id, schedule: 'interval', scheduledFor, owner: { kind: 'legacy' },
    }, context);
    expect(occurrence.status).toBe('claimed');
    const attach = `/api/tasks/execution/attach?id=${encodeURIComponent(legacy.id)}`;
    const busy = await send(attach, 'POST', { deviceId, expectedUpdatedAt: legacy.updatedAt });
    const busyBody = await busy.json() as { error?: string };
    expect(busy.status).toBe(400);
    expect(busyBody.error).toContain('occurrence-in-progress');
    const unchanged = await store.loadCommittedTask(legacy.id, context);
    expect(unchanged.authBinding).toEqual(previousGrant);
    expect(unchanged.metadata?.xpodExecutionDevice).toBeUndefined();
    expect(unchanged.nextRunAt).toBe(scheduledFor);

    // The completed occurrence leaves its claim readable but the new due
    // position can be adopted independently.
    expect(await store.advanceScheduledTaskOccurrence({
      taskId: legacy.id, schedule: 'interval', intervalSeconds: 60, scheduledFor, nextRunAt: scheduledFor + 60,
    }, context)).toBe(true);
    const ready = await store.loadCommittedTask(legacy.id, context);
    const adoption = await send(attach, 'POST', { deviceId, expectedUpdatedAt: ready.updatedAt });
    const adoptedBody = await adoption.json() as { task?: object; error?: string };
    expect(adoption.status, adoptedBody.error).toBe(200);
    expect(adoptedBody.task).toMatchObject({ id: legacy.id, deviceId });
    const adopted = await store.loadCommittedTask(legacy.id, context);
    expect(adopted.authBinding?.id).toBe(grant.credentialRef);
    expect(adopted.nextRunAt).toBe(scheduledFor + 60);
    expect(adopted.thread).toBe(legacy.thread);
    expect(adopted.metadata?.xpodExecutionDevice).toBe(deviceId);
    expect(devices.acceptsManagedTask(adopted, readers[0])).toBe(true);
    expect(await store.claimScheduledTaskOccurrence({
      taskId: legacy.id, schedule: 'interval', scheduledFor, owner: { kind: 'device', deviceId },
    }, context)).toEqual({ ...occurrence, status: 'existing' });

    // Bring the real interval occurrence due, then dispatch its exact bodyless
    // reference at the registered receiver with no overrides.
    const interval = created.find(entry => entry.kind === 'interval')!;
    const current = await store.loadTask(interval.id, context);
    const dueAt = Math.floor(Date.now() / 1000) - 1;
    current.nextRunAt = dueAt;
    await store.saveTask(current, context);
    const reference = {
      kind: 'scheduled-task' as const, taskId: interval.id, targetDeviceId: deviceId,
      schedule: 'interval' as const, scheduledFor: dueAt,
    };
    const expected = scheduledLocalRunIdentity(reference);
    expect(JSON.stringify(reference)).not.toContain('fixture managed instruction');
    const dispatch = await send(LOCAL_RUN_DELIVERY_PATH, 'POST', reference);
    const receipt = await dispatch.json() as { requestId?: string; runId?: string; error?: string };
    expect(dispatch.status, receipt.error).toBe(200);
    expect(receipt).toMatchObject({ requestId: expected.requestId, runId: expected.runId, targetDeviceId: deviceId });
    expect(JSON.stringify(receipt)).not.toContain('fixture managed instruction');
    const replay = await send(LOCAL_RUN_DELIVERY_PATH, 'POST', reference);
    expect(replay.status).toBe(200);
    expect(await replay.json()).toMatchObject({ requestId: expected.requestId, runId: expected.runId });

    // The registered cron tick must read that same Task through this device's
    // own grant and reuse the exact occurrence already receipted above. A second
    // execution, or a different reference, would surface as another run.
    type CronCallback = { fn(input: { step: { run<T>(id: string, fn: () => Promise<T>): Promise<T> } }): Promise<unknown> };
    const cron = api.resolve('inngestTaskScheduler').materializeDueRunsFunction as unknown as CronCallback;
    const ticked = await cron.fn({ step: { run: (_id, work) => work() } });
    expect(ticked).toEqual([{ task: { id: interval.id }, run: { id: expected.runId, status: 'queued' } }]);
    // Re-derive the device context: the cron tick wrote through its own fresh
    // scope, so an older cached reader must not be reused for the assertion.
    const refreshed = await devices.managedTaskContextFor(scope);
    if (!refreshed) throw new Error('The mini must keep its own admitted scope after a tick');
    const advanced = await store.loadTask(interval.id, refreshed);
    expect(advanced.nextRunAt).toBeGreaterThan(dueAt);
    expect(advanced.lastRunAt).toBe(dueAt);
    expect(advanced.prompt).toBe('fixture managed instruction');
    expect(JSON.stringify(ticked)).not.toContain('fixture managed instruction');

    // An assigned Task on another device is never admitted, even with a valid grant.
    const foreign = await send(LOCAL_RUN_DELIVERY_PATH, 'POST', {
      ...reference, targetDeviceId: 'foreign-device',
    });
    expect(foreign.status).toBeGreaterThanOrEqual(400);
    await foreign.arrayBuffer();
    // The durable Task is still owned by this device's verified scope.
    const recovered = await store.loadTask(interval.id, context);
    expect(recovered.metadata?.xpodExecutionDevice).toBe(deviceId);
    expect(recovered.runner).toBe('pi:pi');
    expect(resolveTaskResource(owner.podUrl, interval.id)).toContain('/.data/task/index.ttl#');
  } finally {
    await api?.resolve('apiServer').stop?.();
    await closeDevice?.();
    await authority?.close();
    await stack.stop();
    await rm(root, { recursive: true, force: true });
  }
}, 120_000);
