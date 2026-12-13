import { once } from 'node:events';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { PodChatKitStore } from '../../src/api/chatkit/pod-store';
import { LOCAL_RUN_DELIVERY_PATH } from '../../src/api/runs/LocalRunDelivery';
import { scheduledLocalRunIdentity, type ScheduledLocalRunReceipt } from '../../src/api/runs/ScheduledLocalRun';
import { TaskMaterializer } from '../../src/api/tasks/TaskMaterializer';
import { TaskService } from '../../src/api/tasks/TaskService';
import { XpodTestStack } from '../helpers/XpodTestStack';
import { loginWithClientCredentials, setupAccount } from './helpers/solidAccount';

it('assigns and delivers Pi-only schedules on its own Local Pod through the registered routes', async () => {
  const fixtures = path.resolve('.test-data', 'pi-installed-scheduling');
  await mkdir(fixtures, { recursive: true });
  const root = await mkdtemp(path.join(fixtures, 'runtime-'));
  const deviceId = 'pi-scheduling-fixture';
  let modelRequests = 0;
  const modelInputs: string[] = [];
  const upstream = createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/v1/models') {
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
        object: 'list', data: [{ id: 'gpt-4o-mini', object: 'model' }],
      }));
      return;
    }
    if (req.method !== 'POST' || req.url !== '/v1/chat/completions') {
      res.writeHead(404).end();
      return;
    }
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      modelInputs.push(Buffer.concat(chunks).toString('utf8'));
      modelRequests++;
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
        id: 'fixture', object: 'chat.completion', model: 'gpt-4o-mini',
        choices: [{ index: 0, message: { role: 'assistant', content: 'fixture answer' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      }));
    });
  });
  const stack = new XpodTestStack();
  try {
    upstream.listen(0, '127.0.0.1');
    await once(upstream, 'listening');
    const address = upstream.address();
    if (!address || typeof address === 'string') throw new Error('Missing fixture provider address');
    const provider = `http://127.0.0.1:${address.port}`;
    await stack.start('local', {
      runtimeRoot: root, transport: 'port', apiOpen: false, logLevel: 'warn',
      env: {
        XPOD_NODE_ID: deviceId,
        DEFAULT_API_BASE: `${provider}/v1`,
        DEFAULT_API_KEY: 'fixture-provider-key',
        DEFAULT_MODEL: 'gpt-4o-mini',
      },
    });
    const owner = await setupAccount(stack.baseUrl, 'pi-scheduling');
    if (!owner) throw new Error('Fixture could not provision a Pod owner');
    const wrapper = `sk-${Buffer.from(`${owner.clientId}:${owner.clientSecret}`).toString('base64')}`;
    const send = (route: string, method: string, payload?: object) => stack.runtimeFetch(new URL(route, stack.baseUrl), {
      method,
      headers: { authorization: `Bearer ${wrapper}`, 'content-type': 'application/json', 'x-xpod-pod-url': owner.podUrl },
      body: payload && JSON.stringify(payload),
    });
    const window = await send('/api/ai/task-credentials', 'POST', { apiKey: wrapper });
    expect(window.status).toBe(201);
    await window.arrayBuffer();

    const catalogue = await send('/api/tasks/execution', 'GET');
    expect(catalogue.status).toBe(200);
    expect(await catalogue.json()).toEqual({ execution: {
      deviceId, piWorkspace: owner.podUrl, continuesPi: true, acceptsManagedSchedules: true, executors: [],
    } });

    for (const selection of [{}, { runner: 'pi:pi' }]) {
      const unbound = await send('/api/tasks', 'POST', {
        ...selection, kind: 'interval', intervalSeconds: 60, workspace: owner.podUrl,
        prompt: 'fixture instruction without an execution device',
      });
      expect(unbound.status).toBe(400);
      expect(await unbound.json()).toEqual({ error: '请先为该任务绑定已验证的执行器' });
    }
    const beforeCreation = await send('/api/tasks', 'GET');
    expect(beforeCreation.status).toBe(200);
    expect(await beforeCreation.json()).toMatchObject({
      tasks: [], capabilities: { createAi: true },
      execution: { deviceId, piWorkspace: owner.podUrl, acceptsManagedSchedules: true },
    });
    expect(modelRequests).toBe(0);

    const definitions = [
      { kind: 'interval', intervalSeconds: 60 },
      { kind: 'cron', cron: '0 9 * * *' },
      { kind: 'event', eventName: 'fixture.pi.schedule' },
    ];
    const created: { id: string; kind: string }[] = [];
    for (const definition of definitions) {
      const response = await send('/api/tasks', 'POST', {
        ...definition, deviceId, runner: 'pi:pi', workspace: owner.podUrl, prompt: 'fixture scheduled instruction',
      });
      const body = await response.json() as { task?: { id: string }; error?: string };
      expect(response.status, body.error).toBe(200);
      created.push({ id: body.task!.id, kind: definition.kind });
    }
    expect(modelRequests).toBe(0);

    // A device other than the built-in one is refused before any Task is written.
    const foreign = await send('/api/tasks', 'POST', {
      kind: 'interval', intervalSeconds: 60, deviceId: 'foreign-device', runner: 'pi:pi',
      workspace: owner.podUrl, prompt: 'must not be created',
    });
    expect(foreign.status).toBe(400);
    await foreign.arrayBuffer();
    const listing = await send('/api/tasks', 'GET');
    expect((await listing.json() as { tasks: unknown[] }).tasks).toHaveLength(created.length);

    // Adopt a due legacy occurrence and dispatch its bodyless reference at the
    // installed receiver, retaining the scheduler's pre-adoption snapshot.
    const session = await loginWithClientCredentials(owner);
    const pod = new PodChatKitStore({});
    const context = await pod.createTrustedContext({ webId: owner.webId, podUrl: owner.podUrl, fetch: session.fetch });
    // Existing Tasks used a different grant; the installed device must not
    // need that old credential to adopt this exact, owner-authorized row.
    const historicalGrant = {
      id: 'historical-schedule-grant', clientId: 'historical-schedule-client',
      kind: 'solid-client-credentials' as const, webId: owner.webId, status: 'active' as const,
      createdAt: Math.floor(Date.now() / 1000) - 50,
    };
    const seed = new TaskService({ store: pod, executeRuns: false });
    const { task: unboundLegacy } = await seed.createTask({
      prompt: 'historical recurring instruction', workspace: owner.podUrl, runner: 'pi:pi',
      triggerKind: 'interval', intervalSeconds: 120, authBinding: historicalGrant,
    }, context);
    // Both occurrences are due without changing the host clock or waiting a full interval.
    const due = Math.floor(Date.now() / 1000) - 125;
    await pod.saveTask({ ...unboundLegacy, nextRunAt: due }, context);
    const legacy = await pod.loadCommittedTask(unboundLegacy.id, context);
    const attach = `/api/tasks/execution/attach?id=${encodeURIComponent(legacy.id)}`;
    const selection = { deviceId, expectedUpdatedAt: legacy.updatedAt };
    const stale = await send(attach, 'POST', { ...selection, expectedUpdatedAt: legacy.updatedAt - 1 });
    expect(stale.status).toBe(400);
    await stale.arrayBuffer();
    expect((await pod.loadCommittedTask(legacy.id, context)).metadata?.xpodExecutionDevice).toBeUndefined();

    const adopted = await send(attach, 'POST', selection);
    const adoption = await adopted.json() as { task?: object; error?: string };
    expect(adopted.status, adoption.error).toBe(200);
    expect(adoption.task).toMatchObject({ id: legacy.id, deviceId });
    const persisted = await pod.loadCommittedTask(legacy.id, context);
    expect(persisted.authBinding?.id).not.toBe(historicalGrant.id);
    expect(persisted.authBinding?.clientId).not.toBe(historicalGrant.clientId);
    expect(persisted.metadata?.xpodExecutionDevice).toBe(deviceId);
    expect(persisted.nextRunAt).toBe(legacy.nextRunAt);
    expect(persisted.thread).toBe(legacy.thread);
    const repeated = await send(attach, 'POST', selection);
    expect(repeated.status).toBe(200);
    await repeated.arrayBuffer();
    expect((await pod.loadCommittedTask(legacy.id, context)).authBinding).toEqual(persisted.authBinding);
    expect(modelRequests).toBe(0);

    const reference = {
      kind: 'scheduled-task' as const, taskId: legacy.id, targetDeviceId: deviceId,
      schedule: 'interval' as const, scheduledFor: due,
    };
    const expected = scheduledLocalRunIdentity(reference);
    let legacyStarts = 0;
    const oldScheduler = new TaskMaterializer({
      store: pod,
      executionBackend: { async *start() {
        legacyStarts++;
        yield { type: 'text', text: 'unexpected legacy execution' };
      } },
    });
    const occurrence = { task: legacy, context, schedule: 'interval' as const, scheduledFor: due };
    await expect(oldScheduler.materializeScheduled(occurrence))
      .rejects.toThrow('requires its registered execution device');
    expect(legacyStarts).toBe(0);
    expect(JSON.stringify(reference)).not.toContain('historical recurring instruction');
    const [dispatch, concurrent] = await Promise.all([
      send(LOCAL_RUN_DELIVERY_PATH, 'POST', reference),
      send(LOCAL_RUN_DELIVERY_PATH, 'POST', reference),
    ]);
    expect(concurrent.status).toBe(200);
    expect(await concurrent.json()).toMatchObject({ requestId: expected.requestId, runId: expected.runId });
    const receipt = await dispatch.json() as { requestId?: string; runId?: string; error?: string };
    expect(dispatch.status, receipt.error).toBe(200);
    expect(receipt).toMatchObject({ requestId: expected.requestId, runId: expected.runId, targetDeviceId: deviceId });
    expect(JSON.stringify(receipt)).not.toContain('fixture scheduled instruction');

    // The same occurrence is idempotent and never becomes a second execution.
    const replay = await send(LOCAL_RUN_DELIVERY_PATH, 'POST', reference);
    expect(replay.status).toBe(200);
    expect(await replay.json()).toMatchObject({ requestId: expected.requestId, runId: expected.runId });

    await vi.waitFor(async () => {
      const projected = await pod.listRuns({ task: legacy.id }, context);
      expect(projected.map(run => [run.id, run.status])).toEqual([[expected.runId, 'completed']]);
    }, { timeout: 15_000 });
    expect(modelRequests).toBe(1);
    expect(modelInputs[0]).toContain('historical recurring instruction');
    const terminalReplay = await send(LOCAL_RUN_DELIVERY_PATH, 'POST', reference);
    expect(terminalReplay.status).toBe(200);
    expect(await terminalReplay.json()).toMatchObject({ requestId: expected.requestId, runId: expected.runId });
    expect(modelRequests).toBe(1);

    const currentScheduler = new TaskMaterializer({
      store: pod,
      resolveScheduledDevice: async () => ({
        deviceId,
        deliver: async delivered => {
          const response = await send(LOCAL_RUN_DELIVERY_PATH, 'POST', delivered);
          expect(response.status).toBe(200);
          return await response.json() as ScheduledLocalRunReceipt;
        },
      }),
    });
    const completed = await currentScheduler.materializeScheduled(occurrence);
    expect(completed.run.id).toBe(expected.runId);
    await expect(currentScheduler.materializeScheduled(occurrence)).rejects.toThrow('not the current due occurrence');
    expect((await pod.loadCommittedTask(legacy.id, context)).nextRunAt).toBe(due + 120);
    expect(legacyStarts).toBe(0);
    expect(modelRequests).toBe(1);

    const nextReference = { ...reference, scheduledFor: due + 120 };
    const nextIdentity = scheduledLocalRunIdentity(nextReference);
    expect(nextIdentity.runId).not.toBe(expected.runId);
    const nextDispatch = await send(LOCAL_RUN_DELIVERY_PATH, 'POST', nextReference);
    expect(nextDispatch.status).toBe(200);
    expect(await nextDispatch.json()).toMatchObject(nextIdentity);
    const nextOccurrence = { ...occurrence, scheduledFor: nextReference.scheduledFor };
    // The device has claimed this occurrence before the stale scheduler tries it.
    await expect(pod.claimScheduledTaskOccurrence({
      taskId: legacy.id, schedule: 'interval', scheduledFor: nextReference.scheduledFor,
      owner: { kind: 'legacy' },
    }, context)).resolves.toMatchObject({
      status: 'existing', runId: nextIdentity.runId, owner: { kind: 'device', deviceId },
    });
    await expect(oldScheduler.materializeScheduled(nextOccurrence))
      .rejects.toThrow('requires its registered execution device');
    expect((await currentScheduler.materializeScheduled(nextOccurrence)).run.id).toBe(nextIdentity.runId);
    await vi.waitFor(async () => {
      const projected = await pod.listRuns({ task: legacy.id }, context);
      expect(projected.map(run => [run.id, run.status]).sort()).toEqual([
        [expected.runId, 'completed'], [nextIdentity.runId, 'completed'],
      ].sort());
    }, { timeout: 15_000 });
    expect(modelRequests).toBe(2);
    expect(legacyStarts).toBe(0);
    const nextReplay = await send(LOCAL_RUN_DELIVERY_PATH, 'POST', nextReference);
    expect(nextReplay.status).toBe(200);
    expect(await nextReplay.json()).toMatchObject(nextIdentity);
    expect(modelRequests).toBe(2);

    // A forged Task id has no durable assignment on this device.
    const forgedDue = Math.floor(Date.now() / 1000) - 1;
    const forged = await send(LOCAL_RUN_DELIVERY_PATH, 'POST', {
      kind: 'scheduled-task', taskId: 'index.ttl#task_never_assigned', targetDeviceId: deviceId,
      schedule: 'interval', scheduledFor: forgedDue,
    });
    expect(forged.status).toBe(409);
    await forged.arrayBuffer();
    // The registered receiver and scheduler keep the adopted binding and
    // replacement grant intact after execution and advancement.
    const after = await pod.loadCommittedTask(legacy.id, context);
    expect(after.prompt).toBe('historical recurring instruction');
    expect(after.metadata?.xpodExecutionDevice).toBe(deviceId);
    expect(after.authBinding).toEqual(persisted.authBinding);
    expect(after.nextRunAt).toBe(due + 240);
    expect(after.status).toBe('active');
    expect(after.triggerKind).toBe('interval');
  } finally {
    await stack.stop();
    upstream.closeAllConnections();
    upstream.close();
    await rm(root, { recursive: true, force: true });
  }
}, 120_000);
