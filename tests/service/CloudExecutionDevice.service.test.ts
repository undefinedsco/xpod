import { Readable } from 'node:stream';
import type { ServerResponse } from 'node:http';
import { describe, expect, it, vi } from 'vitest';
import type { ApiServer, RouteHandler } from '../../src/api/ApiServer';
import type { AuthenticatedRequest } from '../../src/api/middleware/AuthMiddleware';
import { ChatKitService, HOSTED_EXECUTION_DEVICE_METADATA } from '../../src/api/chatkit/service';
import { InMemoryStore, type StoreContext } from '../../src/api/chatkit/store';
import { registerTaskRoutes } from '../../src/api/handlers/TaskHandler';
import { CloudExecutionAdmission, CloudRunSlots, MAX_CONCURRENT_CLOUD_RUNS_PER_ACCOUNT } from '../../src/api/runs/CloudExecutionAdmission';
import { CLOUD_EXECUTION_DEVICE_ID, CloudExecutionDevice } from '../../src/api/runs/CloudExecutionDevice';
import { InstalledTaskDevices } from '../../src/api/runs/InstalledTaskDevices';
import type { RunExecutionInput } from '../../src/api/runs/RunExecutionBackend';
import { TaskService } from '../../src/api/tasks/TaskService';
import { TaskTriggerKind } from '../../src/api/tasks/schema';
import { taskExecutionDevice } from '../../src/api/tasks/store';

const alice = 'https://pod.example.test/alice/profile/card#me';
const bob = 'https://pod.example.test/bob/profile/card#me';
const pods: Record<string, { podId: string; accountId: string; baseUrl: string }> = {
  [alice]: { podId: 'pod-alice', accountId: 'acct-alice', baseUrl: 'https://pod.example.test/alice/' },
  [bob]: { podId: 'pod-bob', accountId: 'acct-bob', baseUrl: 'https://pod.example.test/bob/' },
};
const aliceWorkspace = 'https://pod.example.test/alice/work/';

function contextFor(webId: string, requestedPodUrl?: string): StoreContext {
  return { userId: webId, auth: { type: 'solid', webId, clientId: 'fixture-client', ...(requestedPodUrl ? { requestedPodUrl } : {}) } };
}

function fixture(options: {
  enrolled?: string[];
  isolation?: boolean;
  computeLimit?: number | null;
  usedSeconds?: number;
  grant?: boolean;
} = {}) {
  const enrolled = new Set(options.enrolled ?? [alice]);
  const accountOf = (accountId: string) => Object.entries(pods).find(([, pod]) => pod.accountId === accountId)![0];
  const calls: string[] = [];
  const slots = new CloudRunSlots();
  const admission = new CloudExecutionAdmission({
    findPods: async webId => (pods[webId] ? [pods[webId]] : []),
    capabilities: { async getAccountCapabilities(accountId) {
      calls.push(`capability:${accountId}`);
      return { cloudExecution: enrolled.has(accountOf(accountId)) };
    } },
    quota: { async getAccountQuota(accountId) {
      calls.push(`quota:${accountId}`);
      return { computeLimitSeconds: options.computeLimit ?? null, tokenLimitMonthly: null };
    } },
    usage: { async getAccountUsage() { return { computeSeconds: options.usedSeconds ?? 0, tokensUsed: 0 }; } },
    networkIsolation: async () => {
      calls.push('isolation');
      return options.isolation ?? true;
    },
    slots,
  });
  const device = new CloudExecutionDevice({
    admission,
    taskCredentials: { async activeFor(webId) {
      return options.grant === false ? undefined
        : { credentialRef: `grant:${webId}`, version: 1, clientId: `client:${webId}`, clientSecret: 'fixture-secret' };
    } },
  });
  return { admission, device, calls, slots, enrolled };
}

describe('hosted execution admission', () => {
  it('stops a non-enrolled account before isolation, quota or any execution check', async () => {
    const { admission, calls } = fixture({ enrolled: [] });
    await expect(admission.decide(contextFor(bob))).resolves.toEqual({ admitted: false, reason: 'entitlement-required' });
    expect(calls).toEqual(['capability:acct-bob']);
  });

  it('refuses a Pod the WebID does not own and a context without a Solid identity', async () => {
    const { admission, calls } = fixture();
    await expect(admission.decide(contextFor(alice, 'https://pod.example.test/bob/'))).resolves
      .toEqual({ admitted: false, reason: 'scope-missing' });
    await expect(admission.decide({ userId: alice })).resolves.toEqual({ admitted: false, reason: 'scope-missing' });
    expect(calls).toEqual([]);
  });

  it('keeps the device unavailable without network isolation evidence', async () => {
    const { admission } = fixture({ isolation: false });
    await expect(admission.decide(contextFor(alice))).resolves.toEqual({ admitted: false, reason: 'isolation-failed' });
  });

  it('checks the compute allowance and the per-account concurrency ceiling', async () => {
    await expect(fixture({ computeLimit: 60, usedSeconds: 60 }).admission.decide(contextFor(alice))).resolves
      .toEqual({ admitted: false, reason: 'quota-exhausted' });
    const { admission, slots } = fixture({ computeLimit: 60, usedSeconds: 59 });
    const releases = Array.from({ length: MAX_CONCURRENT_CLOUD_RUNS_PER_ACCOUNT }, () => slots.enter('acct-alice'));
    await expect(admission.decide(contextFor(alice))).resolves.toEqual({ admitted: false, reason: 'concurrency-limit' });
    releases[0]!();
    releases[0]!();
    await expect(admission.decide(contextFor(alice))).resolves.toMatchObject({
      admitted: true, scope: { accountId: 'acct-alice', podId: 'pod-alice', podUrl: 'https://pod.example.test/alice/' },
    });
  });
});

describe('hosted execution device catalogue and binding', () => {
  it('lists itself as cloud-hosted: usable for an enrolled owner, explained for others', async () => {
    const { device } = fixture();
    await expect(device.taskExecutors(contextFor(alice, 'https://pod.example.test/alice/'))).resolves.toEqual({
      deviceId: CLOUD_EXECUTION_DEVICE_ID, hosting: 'cloud', executors: [],
      piWorkspace: 'https://pod.example.test/alice/', acceptsManagedSchedules: true,
    });
    await expect(device.taskExecutors(contextFor(bob))).resolves.toEqual({
      deviceId: CLOUD_EXECUTION_DEVICE_ID, hosting: 'cloud', executors: [], unavailable: { code: 'entitlement-required' },
    });
  });

  it('binds only Pi Tasks inside the owner Pod with the owner grant', async () => {
    const { device } = fixture();
    const base = { id: 'index.ttl#task', runner: 'pi:pi', workspace: aliceWorkspace, deviceId: CLOUD_EXECUTION_DEVICE_ID };
    await expect(device.bindTaskExecution(base, contextFor(alice))).resolves.toBe(true);
    await expect(device.bindTaskExecution({ ...base, runner: 'acp:claude' }, contextFor(alice))).resolves.toBe(false);
    await expect(device.bindTaskExecution({ ...base, deviceId: 'another-device' }, contextFor(alice))).resolves.toBe(false);
    await expect(device.bindTaskExecution({ ...base, workspace: 'https://pod.example.test/bob/work/' }, contextFor(alice))).resolves.toBe(false);
    await expect(device.bindTaskExecution({ ...base, workspace: `file://${process.cwd()}` }, contextFor(alice))).resolves.toBe(false);
    await expect(device.bindTaskExecution(base, contextFor(bob))).resolves.toBe(false);
  });

  it('assigns new Tasks only with the owner task-layer grant', async () => {
    await expect(fixture().device.managedTaskAgent(contextFor(alice), CLOUD_EXECUTION_DEVICE_ID)).resolves.toMatchObject({
      binding: { assignedTo: 'urn:xpod:agent:pi', authBinding: { id: `grant:${alice}`, webId: alice, status: 'active' } },
    });
    await expect(fixture({ grant: false }).device.managedTaskAgent(contextFor(alice), CLOUD_EXECUTION_DEVICE_ID)).resolves.toBeUndefined();
    await expect(fixture({ enrolled: [] }).device.managedTaskAgent(contextFor(alice), CLOUD_EXECUTION_DEVICE_ID)).resolves.toBeUndefined();
  });
});

async function chatEvents(service: ChatKitService<StoreContext>, body: object, context: StoreContext): Promise<any[]> {
  const response = await service.process(JSON.stringify(body), context);
  const events: any[] = [];
  if (response.type === 'streaming') {
    for await (const chunk of response.stream()) {
      events.push(...new TextDecoder().decode(chunk).split('\n')
        .filter(line => line.startsWith('data: {'))
        .map(line => JSON.parse(line.slice(6))));
    }
  }
  return events;
}

describe('Pi session on the hosted device (ChatKit API)', () => {
  const piRuntime = { runner: { type: 'pi', protocol: 'pi' } };
  function chat(device: CloudExecutionDevice) {
    const store = new InMemoryStore<StoreContext>();
    const runs: RunExecutionInput[] = [];
    const service = new ChatKitService<StoreContext>({
      store,
      admitHostedSession: (deviceId, context) => device.admitsHostedSession(deviceId, context),
      runExecutionBackend: { async *start(input) {
        runs.push(input);
        yield { type: 'text', text: 'hosted reply' };
      } },
    });
    const create = (context: StoreContext, deviceId?: string) => chatEvents(service, {
      type: 'threads.create',
      metadata: { runtime: piRuntime, [HOSTED_EXECUTION_DEVICE_METADATA]: 'client-forged' },
      params: { workspace: aliceWorkspace, ...(deviceId ? { execution_device_id: deviceId } : {}),
        input: { content: [{ type: 'input_text', text: 'first input' }] } },
    }, context);
    return { store, runs, service, create };
  }

  it('writes the first input to the owner Pod store and runs the whole turn for an enrolled owner', async () => {
    const { device, enrolled } = fixture();
    const { store, runs, service, create } = chat(device);
    const events = await create(contextFor(alice), CLOUD_EXECUTION_DEVICE_ID);
    expect(events.some(event => event.type === 'error')).toBe(false);
    const threads = await store.loadThreads(20, undefined, 'desc', contextFor(alice));
    expect(threads.data).toHaveLength(1);
    expect(threads.data[0]!.metadata?.[HOSTED_EXECUTION_DEVICE_METADATA]).toBe(CLOUD_EXECUTION_DEVICE_ID);
    const items = await store.loadThreadItems({ thread_id: threads.data[0]!.id }, undefined, 20, 'asc', contextFor(alice));
    expect(items.data.map(item => item.type)).toContain('user_message');
    expect(runs).toHaveLength(1);

    // Every later turn is re-admitted by the device; revoking the capability stops it.
    enrolled.delete(alice);
    const followUp = await chatEvents(service, {
      type: 'threads.add_user_message',
      params: { thread_id: threads.data[0]!.id, input: { content: [{ type: 'input_text', text: 'second' }] } },
    }, contextFor(alice));
    expect(followUp).toEqual([expect.objectContaining({ type: 'error', error: expect.objectContaining({ code: 'execution_device_unavailable' }) })]);
    expect(runs).toHaveLength(1);
  });

  it('refuses a non-enrolled owner before any write', async () => {
    const { store, runs, create } = chat(fixture({ enrolled: [] }).device);
    const events = await create(contextFor(alice), CLOUD_EXECUTION_DEVICE_ID);
    expect(events).toEqual([expect.objectContaining({ type: 'error', error: expect.objectContaining({
      message: expect.stringContaining('selected execution device is unavailable') }) })]);
    expect((await store.loadThreads(20, undefined, 'desc', contextFor(alice))).data).toEqual([]);
    expect(runs).toEqual([]);
  });

  it('keeps the existing refusal when no device is selected', async () => {
    const { store, runs, create } = chat(fixture().device);
    const events = await create(contextFor(alice));
    expect(events).toEqual([expect.objectContaining({ type: 'error', error: expect.objectContaining({
      message: expect.stringContaining('explicitly selected verified execution device') }) })]);
    expect((await store.loadThreads(20, undefined, 'desc', contextFor(alice))).data).toEqual([]);
    expect(runs).toEqual([]);
  });
});

function taskRoutes(device: CloudExecutionDevice) {
  const store = new InMemoryStore<StoreContext>();
  const runs: RunExecutionInput[] = [];
  const devices = new InstalledTaskDevices({ deviceId: device.deviceId, pi: device });
  const service = new TaskService({
    store,
    executionBackend: { async *start(input) {
      runs.push(input);
      yield { type: 'text', text: 'scheduled hosted reply' };
    } },
    bindExecutionDevice: devices.bindTaskExecution,
    acceptsScheduledTask: task => taskExecutionDevice(task) === undefined || device.acceptsManagedTask(task),
    hostedExecution: { deviceId: device.deviceId, admit: (task, context) => device.admitsScheduledTask(task, context) },
  });
  const routes = new Map<string, RouteHandler>();
  const server = Object.fromEntries(['get', 'post', 'patch'].map(method =>
    [method, (path: string, handler: RouteHandler) => routes.set(`${method} ${path}`, handler)])) as unknown as ApiServer;
  registerTaskRoutes(server, {
    taskService: service, runStore: store,
    listTaskExecutors: context => devices.taskExecutors(context),
    resolveDeviceTaskCreation: async (context, deviceId) => {
      const resolved = await devices.resolveDeviceTaskCreation(context, deviceId);
      return resolved && { ...resolved, service };
    },
  });
  const request = async (method: string, path: string, webId: string, input?: unknown) => {
    const req = Readable.from(input === undefined ? [] : [Buffer.from(JSON.stringify(input))]) as AuthenticatedRequest;
    req.url = path;
    req.auth = { type: 'solid', webId, requestedPodUrl: pods[webId]!.baseUrl };
    let status = 0;
    let body: any;
    const response = { set statusCode(code: number) { status = code; }, setHeader: vi.fn(),
      writeHead: (code: number) => { status = code; }, end: (data: string) => { body = JSON.parse(data); } } as unknown as ServerResponse;
    await routes.get(`${method} ${path}`)!(req, response, {});
    return { status, body };
  };
  return { store, service, runs, request };
}

describe('scheduled Task on the hosted device (Task API and scheduler)', () => {
  const draft = { kind: 'interval', intervalSeconds: 60, prompt: 'daily summary', workspace: aliceWorkspace, runner: 'pi:pi' };

  it('creates, lists and schedules a Pi Task for an enrolled owner without any user device', async () => {
    const { device } = fixture();
    const app = taskRoutes(device);
    const listed = await app.request('get', '/api/tasks/execution', alice);
    expect(listed.body.execution).toMatchObject({ deviceId: CLOUD_EXECUTION_DEVICE_ID, hosting: 'cloud', piWorkspace: aliceWorkspace.replace('work/', '') });
    const created = await app.request('post', '/api/tasks', alice, { ...draft, deviceId: CLOUD_EXECUTION_DEVICE_ID });
    expect(created.status).toBe(200);
    expect(created.body.task).toMatchObject({ deviceId: CLOUD_EXECUTION_DEVICE_ID, runner: 'pi:pi' });

    const context = contextFor(alice);
    const stored = await app.store.loadTask(created.body.task.id, context);
    const [scheduled] = await app.service.materializeDueTasks(context, { now: (stored.nextRunAt ?? 0) + 1 });
    expect(scheduled?.run.task).toBe(stored.id);
    expect(app.runs).toHaveLength(1);
  });

  it('keeps the existing refusal without a device and refuses a non-enrolled owner', async () => {
    const { device } = fixture({ enrolled: [alice] });
    const app = taskRoutes(device);
    expect((await app.request('post', '/api/tasks', alice, draft)).body.error).toBe('请先为该任务绑定已验证的执行器');
    const bobDraft = { ...draft, workspace: 'https://pod.example.test/bob/work/', deviceId: CLOUD_EXECUTION_DEVICE_ID };
    expect((await app.request('post', '/api/tasks', bob, bobDraft)).body.error).toBe('代理执行凭据尚未授权');
    expect((await app.request('get', '/api/tasks/execution', bob)).body.execution).toMatchObject({
      hosting: 'cloud', unavailable: { code: 'entitlement-required' },
    });
  });

  it('does not run an assigned occurrence once the owner is no longer admitted', async () => {
    const { device, enrolled } = fixture();
    const store = new InMemoryStore<StoreContext>();
    const runs: RunExecutionInput[] = [];
    const service = new TaskService({
      store,
      executionBackend: { async *start(input) { runs.push(input); yield { type: 'text', text: 'x' }; } },
      bindExecutionDevice: (input, context) => device.bindTaskExecution(input, context),
      hostedExecution: { deviceId: device.deviceId, admit: (task, context) => device.admitsScheduledTask(task, context) },
    });
    const context = contextFor(alice);
    const authBinding = { id: 'fixture-grant', kind: 'solid-client-credentials' as const, webId: alice,
      clientId: 'fixture-client', status: 'active' as const, createdAt: 1 };
    const { task } = await service.createTask({
      title: 'hosted', prompt: 'hosted', workspace: aliceWorkspace, runner: 'pi:pi', triggerKind: TaskTriggerKind.INTERVAL,
      intervalSeconds: 60, startAt: 100, authBinding, executionDeviceId: CLOUD_EXECUTION_DEVICE_ID,
    }, context);
    enrolled.delete(alice);
    await expect(service.materializeDueTasks(context, { now: 100 })).rejects.toThrow('registered execution device');
    expect((await store.loadTask(task.id, context)).nextRunAt).toBe(100);
    expect(runs).toEqual([]);
  });
});
