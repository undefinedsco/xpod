import { withTaskResumeStage, getTaskResumeStage } from '../../src/api/tasks/TaskResumeDiagnostics';
import { Readable } from 'node:stream';
import type { ServerResponse } from 'node:http';
import { describe, expect, it, vi } from 'vitest';
import type { ApiServer, RouteHandler } from '../../src/api/ApiServer';
import type { AuthenticatedRequest } from '../../src/api/middleware/AuthMiddleware';
import { InMemoryStore, type StoreContext } from '../../src/api/chatkit/store';
import { TaskService } from '../../src/api/tasks/TaskService';
import { registerTaskRoutes, type TaskHandlerOptions } from '../../src/api/handlers/TaskHandler';
import type { TaskRecordData } from '../../src/api/tasks/store';
import { scheduledLocalRunIdentity, type ScheduledLocalRunReference } from '../../src/api/runs/ScheduledLocalRun';
const owner = 'https://pod.test/alice/profile/card#me';
function setup(extra: Partial<TaskHandlerOptions> = {}) {
  const store = new InMemoryStore<StoreContext>();
  const service = new TaskService({ store, executeRuns: false });
  const routes = new Map<string, RouteHandler>();
  const server = Object.fromEntries(['get', 'post', 'patch'].map(method => [method, (path: string, handler: RouteHandler) => routes.set(`${method} ${path}`, handler)])) as unknown as ApiServer;
  registerTaskRoutes(server, { taskService: service, runStore: store, ...extra });
  return { store, service, async request(method: string, path: string, input?: unknown, authenticated = true, raw = false, requestedPodUrl?: string) {
    const request = Readable.from(input === undefined ? [] : [Buffer.from(raw ? String(input) : JSON.stringify(input))]) as AuthenticatedRequest;
    request.url = path; if (authenticated) request.auth = { type: 'solid', webId: owner, requestedPodUrl };
    let status = 0; let body: any;
    const response = { set statusCode(code: number) { status = code; }, setHeader: vi.fn(), writeHead: (code: number) => { status = code; }, end: (data: string) => { body = JSON.parse(data); } } as unknown as ServerResponse;
    await routes.get(`${method} ${path.split('?')[0]}`)!(request, response, {});
    return { status, body };
  } };
}
describe('public Pod task routes', () => {
  it('requires an exact Pod and revision before forwarding adoption to the verified device', async () => {
    const service = new TaskService({ store: new InMemoryStore<StoreContext>() });
    const grant = { id: 'verified-device-grant', kind: 'solid-client-credentials' as const,
      webId: owner, clientId: 'device-client', status: 'active' as const, createdAt: 1 };
    const deviceContext: StoreContext = { userId: owner, auth: { type: 'solid', webId: owner } };
    const attach = vi.spyOn(service, 'attachRecurringTaskExecution').mockRejectedValue(new Error('fixture adoption'));
    const resolve = vi.fn(async () => ({ service, context: deviceContext, binding: { assignedTo: 'urn:xpod:agent:pi', authBinding: grant } }));
    const app = setup({ resolveDeviceTaskCreation: resolve });
    const uri = '/api/tasks/execution/attach?id=index.ttl%23legacy';
    const body = { deviceId: 'mini', expectedUpdatedAt: 200, authBinding: { id: 'caller-supplied' } };
    expect((await app.request('post', uri, body)).status).toBe(400);
    expect((await app.request('post', uri, { ...body, expectedUpdatedAt: 1.5 }, true, false, 'https://pod.test/')).status).toBe(400);
    expect(resolve).not.toHaveBeenCalled();
    await app.request('post', uri, body, true, false, 'https://pod.test/');
    expect(attach).toHaveBeenCalledWith({
      taskId: 'index.ttl#legacy', deviceId: 'mini', expectedUpdatedAt: 200, authBinding: grant,
    }, deviceContext);
  });

  it('adds fixed stages only to resume400 without changing messages or mapped Pod failures', async () => {
    const app = setup();
    expect(await app.request('post', '/api/tasks/resume', {})).toEqual({ status: 400, body: { error: 'Approval is required', taskResumeStage: 'route_validation', taskResumeErrorType: 'error', taskResumeFailure: { name: 'Error' } } });
    expect(await app.request('post', '/api/tasks/resume', '{bad', true, true)).toMatchObject({ status: 400, body: { taskResumeStage: 'route_validation', taskResumeErrorType: 'syntax_error' } });
    expect(await app.request('post', '/api/tasks/resume', { approval: 'approval' })).toEqual({ status: 400, body: { error: 'Resource id is required', taskResumeStage: 'route_validation', taskResumeErrorType: 'error', taskResumeFailure: { name: 'Error' } } });
    const error = new Error('generic');
    vi.spyOn(app.store, 'loadRun').mockRejectedValueOnce(error);
    expect(await app.request('post', '/api/tasks/resume?id=run', { approval: 'approval' })).toEqual({ status: 400, body: { error: 'generic', taskResumeStage: 'route_run_read', taskResumeErrorType: 'error', taskResumeFailure: { name: 'Error' } } });
    vi.spyOn(app.store, 'loadRun').mockRejectedValueOnce('primitive');
    expect(await app.request('post', '/api/tasks/resume?id=run', { approval: 'approval' })).toEqual({ status: 400, body: { error: 'Task request failed', taskResumeStage: 'route_request', taskResumeErrorType: 'non_error' } });
    vi.spyOn(app.store, 'loadRun').mockRejectedValueOnce(new Error('caller_dpop_replay_unsupported'));
    expect(await app.request('post', '/api/tasks/resume?id=run', { approval: 'approval' })).toEqual({ status: 403, body: { error: 'service_access_missing' } });
    vi.spyOn(app.store, 'loadRun').mockRejectedValueOnce(new Error('caller_pod_access_unavailable'));
    expect(await app.request('post', '/api/tasks/resume?id=run', { approval: 'approval' })).toEqual({ status: 401, body: { error: 'authentication_required' } });
    expect(await app.request('post', '/api/tasks/resume?id=run', { approval: 'approval' }, false)).toEqual({ status: 401, body: { error: 'Authentication required' } });
    vi.spyOn(app.service, 'listTasks').mockRejectedValueOnce(error);
    expect(await app.request('get', '/api/tasks')).toEqual({ status: 400, body: { error: 'generic' } });
  });
  it('projects only trusted inner service stages and preserves built-in error identity', async () => {
    const app = setup();
    const error = Object.freeze(Object.assign(new TypeError('original service failure'), { taskResumeStage: 'forged', name: 'secret-name' }));
    await withTaskResumeStage('task_auth_restore', async () => { throw error; }).catch(() => undefined);
    vi.spyOn(app.store, 'loadRun').mockResolvedValueOnce({ id: 'run' } as never);
    vi.spyOn(app.service, 'resumeApprovedRun').mockRejectedValueOnce(error);
    expect(await app.request('post', '/api/tasks/resume?id=run', { approval: 'approval' })).toEqual({ status: 400, body: { error: 'original service failure', taskResumeStage: 'task_auth_restore', taskResumeErrorType: 'type_error', taskResumeFailure: { name: 'TypeError' } } });
  });
  it('adds bounded attribution without changing the original400 error response', async () => {
    const app = setup();
    const error = new Error('original private message');
    Object.defineProperty(error, 'stack', { value: 'Error: original private message\n    at async resume (/app/dist/api/runs/RunStateCenter.js:461:15)' });
    Object.assign(error, { code: 'ECONNRESET', cause: Object.assign(new Error('private cause'), { code: 'ECONNREFUSED' }) });
    Object.freeze(error);
    await withTaskResumeStage('continuation_complete', async () => { throw error; }).catch(() => undefined);
    vi.spyOn(app.store, 'loadRun').mockResolvedValueOnce({ id: 'run' } as never);
    vi.spyOn(app.service, 'resumeApprovedRun').mockRejectedValueOnce(error);
    const response = await app.request('post', '/api/tasks/resume?id=run', { approval: 'approval' });
    expect(response).toEqual({ status: 400, body: { error: 'original private message', taskResumeStage: 'continuation_complete', taskResumeErrorType: 'error',
      taskResumeFailure: { name: 'Error', code: 'ECONNRESET', causeCode: 'ECONNREFUSED',
        site: { module: 'api/runs/RunStateCenter', line: 461, column: 15, coordinate: 'compiled_js', kind: 'first_project_frame' } } } });
    expect(JSON.stringify(response.body.taskResumeFailure)).not.toContain('private');
    expect(JSON.stringify(response.body.taskResumeFailure)).not.toContain('/app');
    expect(getTaskResumeStage(error)).toBe('continuation_complete');
  });
  it('keeps run, selection, list and Stop on opaque Pod resource ids for a persisted legacy task', async () => {
    const app = setup({
      resolveExecutionContext: async (_task, caller) => ({ ...caller }),
    });
    // A Task admitted before device selection was mandatory stays readable,
    // listable and manually runnable. Seed it through the service path that
    // persisted it, exactly as the legacy lifecycle did.
    const legacy = await app.service.createTask({
      prompt: 'Summarize', workspace: 'https://pod.test/work/', triggerKind: 'interval', intervalSeconds: 3600,
      authBinding: { id: 'task-auth-legacy', kind: 'solid-client-credentials', webId: owner, clientId: 'agent-key', status: 'active', createdAt: 1 },
    }, { userId: owner, auth: { type: 'solid', webId: owner } });
    const taskId = legacy.task.id;
    // The task and its thread are opaque base-relative Pod ids, not the caller's Cloud card IRI.
    const taskParent = taskId.replace(/^index\.ttl#/, '');
    expect(taskId).toMatch(/^index\.ttl#task_/);
    const storedTask = await app.store.loadTask(taskId, { userId: owner });
    expect(storedTask.thread).toMatch(new RegExp(`^task/${taskParent}/index\\.ttl#thread_`));
    expect(storedTask.thread).not.toContain('pod.test');
    expect(storedTask.thread).not.toContain('storage.example');
    const started = await app.request('post', `/api/tasks/run?id=${encodeURIComponent(taskId)}`, {});
    expect(started.status).toBe(200);
    const runId = started.body.run.id as string;
    expect(await app.store.loadRun(runId, { userId: owner })).toMatchObject({ task: taskId, thread: storedTask.thread });
    expect((await app.request('get', `/api/tasks/runs?id=${encodeURIComponent(taskId)}`)).body.runs).toHaveLength(1);
    expect(await app.request('get', `/api/tasks/selection?id=${encodeURIComponent(runId)}`)).toMatchObject({ status: 200, body: { taskId } });
    expect((await app.request('get', '/api/tasks')).body.tasks[0].iri).toBe(taskId);
    expect(await app.request('post', `/api/tasks/stop?id=${encodeURIComponent(runId)}`, {})).toMatchObject({ status: 200, body: { run: { status: 'cancelled' } } });
    const steps = await app.store.loadRunSteps(runId, { userId: owner });
    expect(steps.map(step => step.type)).toEqual(['run.created', 'run.cancel_requested', 'run.cancelled']);
    expect(steps.every(step => step.run === runId)).toBe(true);
    const run = await app.store.loadRun(runId, { userId: owner });
    const storageRelations = [storedTask.thread, run.task, run.thread, ...steps.map(step => step.run)]
      .filter((relation): relation is string => typeof relation === 'string');
    expect(storageRelations.every(relation => !relation.includes('pod.test'))).toBe(true);
  });

  it.each([false, true])('returns only the protected exact device invocation on manual start and replay (assigned route: %s)', async assigned => {
    const store = new InMemoryStore<StoreContext>();
    const workspace = 'https://pod.test/work/';
    const context = { userId: owner, auth: { type: 'solid' as const, webId: owner } };
    const deliver = vi.fn(async (reference: ScheduledLocalRunReference) => {
      const record = await store.loadTask(reference.taskId, context);
      return { ...scheduledLocalRunIdentity(reference), targetDeviceId: reference.targetDeviceId, attemptId: 'attempt-1',
        projection: { workspace, runner: 'pi:pi', thread: record.thread, createdAt: reference.scheduledFor } };
    });
    const service = new TaskService({ store, executeRuns: true, bindExecutionDevice: async () => true,
      resolveScheduledDevice: async () => ({ deviceId: 'mini', deliver }) });
    const { task } = await service.createTask({ prompt: 'Review', workspace, triggerKind: 'interval', intervalSeconds: 3600,
      runner: 'pi:pi', executionDeviceId: 'mini', authBinding: { id: 'grant', kind: 'solid-client-credentials',
        webId: owner, clientId: 'agent-key', status: 'active', createdAt: 1 } }, context);
    const resolveExecutionContext = vi.fn(async (_task: TaskRecordData, caller: StoreContext) => caller);
    const app = setup({ taskService: service, runStore: store, resolveExecutionContext,
      ...(assigned ? { runAssignedTask: (caller, taskId, invocation) => service.runNow(taskId, caller, invocation) } : {}) });
    const invocation = { requestId: 'request-1', requestedAt: 100, requireDeviceBound: true };
    const uri = `/api/tasks/run?id=${encodeURIComponent(task.id)}`;
    const listTasks = vi.spyOn(service, 'listTasks');
    expect((await app.request('post', uri, invocation)).status).toBe(400);
    expect((await app.request('post', uri, { requireDeviceBound: true }, true, false, 'https://pod.test/')).status).toBe(400);
    deliver.mockRejectedValueOnce(new Error('Lost device receipt'));
    expect((await app.request('post', uri, invocation, true, false, 'https://pod.test/')).status).toBe(400);
    const first = await app.request('post', uri, invocation, true, false, 'https://pod.test/');
    expect(first).toMatchObject({ status: 200, body: { task: { id: task.id, deviceId: 'mini' },
      run: { createdAt: invocation.requestedAt }, deviceInvocation: { taskId: task.id, runId: first.body.run.id,
        deviceId: 'mini', requestId: invocation.requestId, requestedAt: invocation.requestedAt } } });
    const replay = await app.request('post', uri, invocation, true, false, 'https://pod.test/');
    expect(replay.body.deviceInvocation).toEqual(first.body.deviceInvocation);
    expect(replay.body.run).toEqual(first.body.run);
    expect(deliver).toHaveBeenCalledTimes(3);
    expect(deliver.mock.calls[1][0]).toEqual(deliver.mock.calls[0][0]);
    expect(deliver.mock.calls[2][0]).toEqual(deliver.mock.calls[0][0]);
    expect(listTasks).not.toHaveBeenCalled();
    if (assigned) expect(resolveExecutionContext).not.toHaveBeenCalled();
  });

  it('refuses a protected start of a legacy Task before executing or writing a Run', async () => {
    const app = setup({ resolveExecutionContext: async (_task, caller) => caller });
    const { task } = await app.service.createTask({ prompt: 'Review', workspace: 'https://pod.test/work/',
      triggerKind: 'interval', intervalSeconds: 3600, authBinding: { id: 'grant', kind: 'solid-client-credentials',
        webId: owner, clientId: 'agent-key', status: 'active', createdAt: 1 } }, { userId: owner });
    const result = await app.request('post', `/api/tasks/run?id=${encodeURIComponent(task.id)}`,
      { requestId: 'request-1', requestedAt: 100, requireDeviceBound: true }, true, false, 'https://pod.test/');
    expect(result.status).toBe(400);
    expect(await app.store.listRuns({}, { userId: owner })).toEqual([]);
  });

  it('returns the Pod authorization retry code for a caller DPoP replay failure', async () => {
    const app = setup();
    vi.spyOn(app.service, 'listTasks').mockRejectedValueOnce(new Error('caller_dpop_replay_unsupported'));
    expect(await app.request('get', '/api/tasks')).toEqual({ status: 403, body: { error: 'service_access_missing' } });
  });
  it('requires a Solid identity and persists todos under that owner', async () => {
    const app = setup();
    expect((await app.request('get', '/api/tasks', undefined, false)).status).toBe(401);
    const created = await app.request('post', '/api/tasks', { kind: 'todo', prompt: 'Read', workspace: 'https://pod.test/work/', dueAt: 1234 });
    expect(created.status).toBe(200); expect(created.body.task.assignedTo).toBe(owner);
    const list = await app.request('get', '/api/tasks'); expect(list.body.tasks).toHaveLength(1);
    expect(list.body.capabilities.createAi).toBe(false);
    const edited = await app.request('patch', `/api/tasks?id=${encodeURIComponent(created.body.task.id)}`, { completed: true });
    expect(edited.body.task.completedAt).toBeTypeOf('number');
    expect((await app.request('patch', `/api/tasks?id=${encodeURIComponent(created.body.task.id)}`, { completed: 'yes' })).status).toBe(400);
  });
  it.each([{}, { runner: 'pi:pi' }, { runner: 'acp:claude' }, { deviceId: 'local-device' }])(
    'rejects an incomplete runner/device selection before resolving, issuing or writing: %j',
    async selection => {
      const resolveDeviceTaskCreation = vi.fn(async () => undefined);
      const app = setup({ resolveDeviceTaskCreation });
      const createTask = vi.spyOn(app.service, 'createTask');
      const saveTask = vi.spyOn(app.store, 'saveTask');
      const saveThread = vi.spyOn(app.store, 'saveThread');
      expect(await app.request('post', '/api/tasks', {
        ...selection, kind: 'cron', prompt: 'Summarize', workspace: 'https://pod.test/work/', cron: '0 9 * * *',
      })).toEqual({ status: 400, body: { error: '请先为该任务绑定已验证的执行器' } });
      expect(resolveDeviceTaskCreation).not.toHaveBeenCalled();
      expect(createTask).not.toHaveBeenCalled();
      expect(saveTask).not.toHaveBeenCalled();
      expect(saveThread).not.toHaveBeenCalled();
      expect(app.store.getStats().threads).toBe(0);
      expect((await app.request('get', '/api/tasks')).body.tasks).toHaveLength(0);
      expect(await app.store.listRuns({}, { userId: owner })).toEqual([]);
    },
  );
  it('stops after an unbound selected device without falling back to the caller grant or writing', async () => {
    const resolveDeviceTaskCreation = vi.fn(async () => undefined);
    const app = setup({ resolveDeviceTaskCreation });
    const createTask = vi.spyOn(app.service, 'createTask');
    const saveTask = vi.spyOn(app.store, 'saveTask');
    const saveThread = vi.spyOn(app.store, 'saveThread');
    expect(await app.request('post', '/api/tasks', {
      kind: 'interval', prompt: 'Summarize', workspace: 'https://pod.test/work/', intervalSeconds: 3600,
      runner: 'pi:pi', deviceId: 'foreign-device',
    })).toEqual({ status: 400, body: { error: '代理执行凭据尚未授权' } });
    expect(resolveDeviceTaskCreation).toHaveBeenCalledWith(expect.anything(), 'foreign-device');
    // The caller's own store is never a fallback executor for a refused device.
    expect(createTask).not.toHaveBeenCalled();
    expect(saveTask).not.toHaveBeenCalled();
    expect(saveThread).not.toHaveBeenCalled();
    expect(app.store.getStats().threads).toBe(0);
    expect((await app.request('get', '/api/tasks')).body.tasks).toHaveLength(0);
  });
  it('admits bound Local Pi and native creation only through the selected device', async () => {
    const store = new InMemoryStore<StoreContext>();
    const service = new TaskService({ store, executeRuns: false, bindExecutionDevice: async () => true });
    const binding = { assignedTo: 'urn:xpod:agent:pi', authBinding: {
      id: 'task-auth-device', kind: 'solid-client-credentials' as const, webId: owner, clientId: 'agent-key', status: 'active' as const, createdAt: 1,
    } };
    const resolveDeviceTaskCreation = vi.fn(async (context: StoreContext) => ({ service, context, binding }));
    const app = setup({ taskService: service, runStore: store, resolveDeviceTaskCreation });
    const task = { workspace: 'https://pod.test/work/', prompt: 'Summarize', deviceId: 'local-device' };
    const created = await app.request('post', '/api/tasks', { ...task, kind: 'interval', intervalSeconds: 3600, runner: 'pi:pi' });
    expect(created).toMatchObject({ status: 200, body: { task: {
      runner: 'pi:pi', deviceId: 'local-device', assignedTo: 'urn:xpod:agent:pi',
    } } });
    // The persisted grant is internal: neither its client id nor any secret is projected.
    expect(JSON.stringify(created.body)).not.toContain('agent-key');
    expect(JSON.stringify(created.body)).not.toContain('secret');
    expect(await app.request('post', '/api/tasks', { ...task, kind: 'event', eventName: 'fixture.event', runner: 'acp:codex' }))
      .toMatchObject({ status: 200, body: { task: { runner: 'acp:codex', deviceId: 'local-device' } } });
    expect(resolveDeviceTaskCreation).toHaveBeenCalledTimes(2);
    expect(await store.listTasks({}, { userId: owner })).toHaveLength(2);
  });
  it('writes managed Cloud creation through the device service and context, not the caller store', async () => {
    const deviceStore = new InMemoryStore<StoreContext>();
    const deviceContext: StoreContext = { userId: owner, auth: { type: 'solid', webId: owner, authorizedPodUrl: 'https://pod.test/' } };
    const deviceService = new TaskService({ store: deviceStore, executeRuns: false, bindExecutionDevice: async () => true });
    const app = setup({ resolveDeviceTaskCreation: async () => ({
      service: deviceService, context: deviceContext,
      binding: { assignedTo: 'urn:xpod:agent:pi', authBinding: {
        id: 'task-auth-managed', kind: 'solid-client-credentials', webId: owner, clientId: 'agent-key', status: 'active', createdAt: 1,
      } },
    }) });
    const response = await app.request('post', '/api/tasks', {
      kind: 'interval', intervalSeconds: 3600, runner: 'pi:pi', deviceId: 'managed-device',
      prompt: 'Summarize', workspace: 'https://pod.test/work/',
    });
    expect(response).toMatchObject({ status: 200, body: { task: { runner: 'pi:pi', deviceId: 'managed-device' } } });
    expect(await deviceService.loadTask(response.body.task.id, deviceContext)).toMatchObject({ runner: 'pi:pi' });
    expect(deviceStore.getStats().threads).toBe(1);
    expect(app.store.getStats().threads).toBe(0);
    expect((await app.request('get', '/api/tasks')).body.tasks).toHaveLength(0);
  });
  it('advertises scheduled creation from the scoped device catalogue without a separate caller grant', async () => {
    const execution = { deviceId: 'approved-device', piWorkspace: 'https://pod.test/alice/',
      continuesPi: true as const, acceptsManagedSchedules: true as const, executors: [] };
    const app = setup({ listTaskExecutors: async () => execution, resolveDeviceTaskCreation: async () => undefined });
    expect(await app.request('get', '/api/tasks')).toMatchObject({
      status: 200, body: { execution, capabilities: { createAi: true } },
    });
  });
  it('advertises ACP creation only with assignment support and a matching approved workspace', async () => {
    const executor = { runner: 'acp:claude' as const, label: 'Claude Code', installed: true, probed: true,
      availability: 'unverified' as const, authenticated: 'unknown' as const, verified: false as const, quota: null };
    const execution = { deviceId: 'approved-device', acceptsTaskAssignments: true as const,
      executors: [executor], workspaces: [{ runner: 'acp:claude' as const, workspace: 'https://pod.test/alice/work/' }] };
    const app = setup({ listTaskExecutors: async () => execution, resolveDeviceTaskCreation: async () => undefined });
    expect(await app.request('get', '/api/tasks')).toMatchObject({ status: 200, body: { capabilities: { createAi: true } } });
    const unmatched = setup({ listTaskExecutors: async () => ({
      ...execution, workspaces: [{ runner: 'acp:codex' as const, workspace: 'https://pod.test/alice/work/' }],
    }), resolveDeviceTaskCreation: async () => undefined });
    expect(await unmatched.request('get', '/api/tasks')).toMatchObject({ status: 200, body: { capabilities: { createAi: false } } });
    const unassigned = setup({ listTaskExecutors: async () => ({
      deviceId: execution.deviceId, executors: execution.executors,
    }), resolveDeviceTaskCreation: async () => undefined });
    expect(await unassigned.request('get', '/api/tasks')).toMatchObject({ status: 200, body: { capabilities: { createAi: false } } });
  });
  it('does not advertise scheduled creation without the device creation route', async () => {
    const execution = { deviceId: 'approved-device', piWorkspace: 'https://pod.test/alice/',
      continuesPi: true as const, acceptsManagedSchedules: true as const, executors: [] };
    const app = setup({ listTaskExecutors: async () => execution });
    expect(await app.request('get', '/api/tasks')).toMatchObject({ status: 200, body: { capabilities: { createAi: false } } });
  });
  it('does not treat an old caller grant as scheduled creation authority', async () => {
    const app = setup({ listTaskExecutors: async () => undefined });
    // A Task persisted by the prior grant-based lifecycle keeps its own binding,
    // but that grant alone neither advertises nor admits a new scheduled Task.
    await app.service.createTask({
      prompt: 'Summarize', workspace: 'https://pod.test/work/', triggerKind: 'interval', intervalSeconds: 3600,
      authBinding: { id: 'task-auth-legacy', kind: 'solid-client-credentials', webId: owner, clientId: 'agent-key', status: 'active', createdAt: 1 },
    }, { userId: owner, auth: { type: 'solid', webId: owner } });
    expect(await app.request('get', '/api/tasks')).toMatchObject({ status: 200, body: { capabilities: { createAi: false } } });
    const createTask = vi.spyOn(app.service, 'createTask');
    expect(await app.request('post', '/api/tasks', {
      kind: 'interval', prompt: 'Summarize', workspace: 'https://pod.test/work/', intervalSeconds: 3600,
    })).toMatchObject({ status: 400, body: { error: '请先为该任务绑定已验证的执行器' } });
    expect(createTask).not.toHaveBeenCalled();
  });
  it('does not offer immediate one-shot creation or silently execute without a grant', async () => {
    const app = setup();
    expect((await app.request('get', '/api/tasks')).body.capabilities.createAi).toBe(false);
    expect((await app.request('post', '/api/tasks', { kind: 'once', prompt: 'Execute', workspace: 'https://pod.test/work/' })).status).toBe(400);
    expect((await app.request('post', '/api/tasks', { kind: 'cron', prompt: 'Execute', workspace: 'https://pod.test/work/', cron: '0 9 * * *' })).status).toBe(400);
  });
  it('forwards agentId, agentRole, title, and model for granted AI tasks and rejects invalid agentRole', async () => {
    const deviceStore = new InMemoryStore<StoreContext>();
    const deviceService = new TaskService({
      store: deviceStore,
      executeRuns: false,
      bindExecutionDevice: async () => true,
    });
    const deviceContext: StoreContext = { userId: owner, auth: { type: 'solid', webId: owner } };
    const app = setup({
      resolveDeviceTaskCreation: async () => ({
        service: deviceService,
        context: deviceContext,
        binding: {
          assignedTo: 'urn:xpod:agent:pi',
          runner: 'pi:pi',
          authBinding: {
            id: 'taskcred_super',
            kind: 'solid-client-credentials',
            webId: owner,
            clientId: 'agent-key',
            status: 'active',
            createdAt: 1,
          },
        },
      }),
    });
    const created = await app.request('post', '/api/tasks', {
      kind: 'event',
      eventName: 'superagent.manual',
      title: 'SuperAgent Review',
      prompt: 'Inspect workspace and dispatch worker',
      workspace: 'https://pod.test/work/',
      runner: 'pi:pi',
      deviceId: 'device-1',
      agentId: 'superagent',
      agentRole: 'superagent',
      model: 'kimi-k3',
    });
    expect(created.status).toBe(200);
    expect(created.body.task).toMatchObject({
      title: 'SuperAgent Review',
      agentId: 'superagent',
      agentRole: 'superagent',
    });
    const stored = await deviceStore.loadTask(created.body.task.id, deviceContext);
    expect(stored.metadata).toMatchObject({
      agentId: 'superagent',
      agentRole: 'superagent',
      model: 'kimi-k3',
    });
    const badRole = await app.request('post', '/api/tasks', {
      kind: 'event',
      eventName: 'superagent.manual',
      prompt: 'Invalid role',
      workspace: 'https://pod.test/work/',
      runner: 'pi:pi',
      deviceId: 'device-1',
      agentRole: 'admin',
    });
    expect(badRole.status).toBe(400);
  });

  it('exposes concurrency in GET /api/tasks/execution and validates PATCH /api/tasks/execution/concurrency', async () => {
    let limit: number | null = null;
    const defaultLimit = 16;
    const snapshot = () => ({
      limit: limit ?? defaultLimit,
      defaultLimit,
      mode: limit === null ? 'auto' as const : 'custom' as const,
      min: 1,
      max: 64,
      running: 2,
      waitingInput: 1,
      available: Math.max(0, (limit ?? defaultLimit) - 2),
    });
    const listTaskExecutors = vi.fn(async () => ({
      deviceId: 'local-mini',
      executors: [],
      concurrency: snapshot(),
    }));
    const setTaskConcurrency = vi.fn(async (next: number | null) => {
      limit = next;
      return snapshot();
    });
    const app = setup({ listTaskExecutors, setTaskConcurrency });

    const getRes = await app.request('get', '/api/tasks/execution', undefined, true, false, 'https://pod.test/');
    expect(getRes.status).toBe(200);
    expect(getRes.body.execution.concurrency).toEqual(snapshot());

    expect((await app.request('patch', '/api/tasks/execution/concurrency', { maxConcurrentRuns: 8 }, false)).status).toBe(401);
    expect((await app.request('patch', '/api/tasks/execution/concurrency', { maxConcurrentRuns: 8 }, true, false, undefined)).status).toBe(400);

    for (const invalid of [{}, { maxConcurrentRuns: 0 }, { maxConcurrentRuns: 65 }, { maxConcurrentRuns: 2.5 }, { maxConcurrentRuns: '8' }, { maxConcurrentRuns: true }]) {
      expect((await app.request('patch', '/api/tasks/execution/concurrency', invalid, true, false, 'https://pod.test/')).status).toBe(400);
    }
    expect(setTaskConcurrency).not.toHaveBeenCalled();

    const setRes = await app.request('patch', '/api/tasks/execution/concurrency', { maxConcurrentRuns: 24 }, true, false, 'https://pod.test/');
    expect(setRes).toEqual({ status: 200, body: { concurrency: { ...snapshot(), mode: 'custom', limit: 24, available: 22 } } });
    expect(setTaskConcurrency).toHaveBeenCalledWith(24, expect.anything());

    const resetRes = await app.request('patch', '/api/tasks/execution/concurrency', { maxConcurrentRuns: null }, true, false, 'https://pod.test/');
    expect(resetRes).toEqual({ status: 200, body: { concurrency: { ...snapshot(), mode: 'auto', limit: defaultLimit, available: 14 } } });
    expect(setTaskConcurrency).toHaveBeenCalledWith(null, expect.anything());
  });
});


it('projects only fixed failure fields for an authenticated failed Task Run', async () => {
  const app = setup();
  const created = await app.request('post', '/api/tasks', { kind: 'todo', prompt: 'Private', workspace: 'https://pod.test/work/' });
  vi.spyOn(app.store, 'listRuns').mockResolvedValue([{ id: 'run', thread: 'thread', status: 'failed',
    metadata: { failureDiagnostic: { code: 'TASK_EXECUTION_ERROR', stage: 'retrieve_context', status: 'failed', message: 'Bearer secret', owner: owner } },
    workspace: 'https://pod.test/work/', runner: 'pi:codex', createdAt: 1, updatedAt: 1 }]);
  const response = await app.request('get', `/api/tasks/runs?id=${encodeURIComponent(created.body.task.id)}`);
  expect(response.body.runs[0].failureDiagnostic).toEqual({ code: 'TASK_EXECUTION_ERROR', stage: 'retrieve_context', status: 'failed' });
  expect(JSON.stringify(response.body.runs[0].failureDiagnostic)).not.toContain('secret');
  expect((await app.request('get', `/api/tasks/runs?id=${encodeURIComponent(created.body.task.id)}`, undefined, false)).status).toBe(401);
});


it.each(['cancelled', 'completed', 'waiting_input', 'waiting_runner'] as const)('does not project stale failure metadata for %s', async status => {
  const app = setup();
  const created = await app.request('post', '/api/tasks', { kind: 'todo', prompt: 'Private', workspace: 'https://pod.test/work/' });
  vi.spyOn(app.store, 'listRuns').mockResolvedValue([{ id: 'run', thread: 'thread', status,
    metadata: { failureDiagnostic: { code: 'TASK_RUNTIME_ERROR', stage: 'start_backend', status: 'failed' } },
    workspace: 'https://pod.test/work/', runner: 'pi:codex', createdAt: 1, updatedAt: 1 }]);
  const response = await app.request('get', `/api/tasks/runs?id=${encodeURIComponent(created.body.task.id)}`);
  expect(response.body.runs[0].failureDiagnostic).toBeUndefined();
});

describe('explicit Task specification binding', () => {
  it('persists an explicit specification only through the selected device and never infers it from source', async () => {
    const pod = 'https://pod.test/';
    const specification = `${pod}work/docs/brief.md`;
    const deviceStore = new InMemoryStore<StoreContext>();
    const deviceContext: StoreContext = { userId: owner, auth: { type: 'solid', webId: owner, authorizedPodUrl: pod } };
    const deviceService = new TaskService({ store: deviceStore, executeRuns: false, bindExecutionDevice: async () => true });
    const app = setup({ resolveDeviceTaskCreation: async () => ({
      service: deviceService, context: deviceContext,
      binding: { assignedTo: 'urn:xpod:agent:pi', authBinding: {
        id: 'specification-device', kind: 'solid-client-credentials', webId: owner,
        clientId: 'device-client', status: 'active', createdAt: 1,
      } },
    }) });
    const input = {
      kind: 'interval', intervalSeconds: 3600, runner: 'pi:pi', deviceId: 'selected-device',
      prompt: 'Follow the selected document', workspace: `${pod}work/`,
    };
    const created = await app.request('post', '/api/tasks', { ...input, specification }, true, false, pod);
    expect(created).toMatchObject({ status: 200, body: { task: { specification, deviceId: 'selected-device' } } });
    expect(await deviceStore.loadTask(created.body.task.id, deviceContext)).toMatchObject({ specification });
    expect(app.store.getStats().threads).toBe(0);

    const ordinary = await app.request('post', '/api/tasks', { ...input, source: specification }, true, false, pod);
    expect(ordinary.status).toBe(200);
    expect(ordinary.body.task.specification).toBeUndefined();
    expect(await deviceStore.loadTask(ordinary.body.task.id, deviceContext)).not.toHaveProperty('specification', specification);
    for (const forbidden of [
      'https://other-pod.test/work/docs/brief.md',
      `${pod}.data/credentials/device.ttl`,
      `${pod}settings/providers/account.ttl`,
    ]) {
      const rejected = await app.request('post', '/api/tasks', { ...input, specification: forbidden }, true, false, pod);
      expect(rejected.status).toBe(400);
    }
    for (const specification of [null, 42, '']) {
      expect((await app.request('post', '/api/tasks', { ...input, specification }, true, false, pod)).status).toBe(400);
    }
    for (const fields of [{ specification: null }, { specEtag: '"v1"' }, { acknowledgedSpecRevision: 1 }]) {
      expect((await app.request('patch', `/api/tasks?id=${encodeURIComponent(created.body.task.id)}`, fields)).status).toBe(400);
    }
    expect((await app.request('post', '/api/tasks', { ...input, specification, specRevision: 1 }, true, false, pod)).status).toBe(400);
    expect((await app.request('post', '/api/tasks', { ...input, specification, runner: 'acp:codex' }, true, false, pod)).status).toBe(400);
    expect(await deviceStore.listTasks({}, deviceContext)).toHaveLength(2);
  });
});
