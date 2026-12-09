import { describe, expect, it, vi } from 'vitest';
import { ApiServer } from '../../src/api/ApiServer';
import { InMemoryStore, type StoreContext } from '../../src/api/chatkit/store';
import { registerLocalRunDeliveryRoute } from '../../src/api/handlers/LocalRunDeliveryHandler';
import { AuthMiddleware } from '../../src/api/middleware/AuthMiddleware';
import { InlineRunExecutionBackend } from '../../src/api/runs/InlineRunExecutionBackend';
import { RunAuthContextRegistry } from '../../src/api/runs/RunAuthContextRegistry';
import { createScheduledRunHttpTransport } from '../../src/api/runs/LocalRunDelivery';
import { LocalRunDispatchStore } from '../../src/api/runs/LocalRunDispatchStore';
import { createSqliteRuntime } from '../../packages/xpod-afs/src/sqlite/SqliteRuntime';
import type { AgentRuntimeEvent } from '../../src/api/runs/AgentRuntimeTypes';
import type { RunExecutionBackend, RunExecutionInput } from '../../src/api/runs/RunExecutionBackend';
import { RunStatus } from '../../src/api/runs/schema';
import {
  InngestTaskScheduler,
  XPOD_TASK_EVENT,
  XPOD_TASK_MATERIALIZE_DUE_EVENT,
} from '../../src/api/tasks/InngestTaskScheduler';
import { TaskAuthBindingService } from '../../src/api/tasks/TaskAuthBinding';
import { TaskService } from '../../src/api/tasks/TaskService';
import { TaskTriggerKind } from '../../src/api/tasks/schema';

const workspaceRef = `file://localhost${process.cwd()}`;

class RecordingInngestClient {
  public sent: unknown[] = [];

  public async send(payload: unknown): Promise<{ ids: string[] }> {
    this.sent.push(payload);
    return { ids: ['evt-test'] };
  }

  public createFunction(options: unknown, handler: unknown): { options: unknown; handler: unknown } {
    return { options, handler };
  }
}

class RecordingRunBackend implements RunExecutionBackend {
  public inputs: RunExecutionInput[] = [];

  public async *start(input: RunExecutionInput): AsyncIterable<AgentRuntimeEvent> {
    this.inputs.push(input);
    yield { type: 'text', text: `ran:${input.prompt}` };
  }
}

async function createTaskAuthBinding(
  store: InMemoryStore<StoreContext>,
  context: StoreContext,
  input: { id?: string; displayName?: string } = {},
) {
  return new TaskAuthBindingService({ repository: store }).createBinding(input, context);
}

describe('Inngest Task scheduler', () => {
  it('keeps an unbound scheduled ACP task off the managed Run and model Gateway paths', async () => {
    const store = new InMemoryStore<StoreContext>();
    const webId = 'https://pod.example.test/users/test#me';
    const context: StoreContext = {
      userId: webId, auth: { type: 'solid', webId, clientId: 'fixture-client', clientSecret: 'fixture-secret' },
    };
    const issue = vi.fn();
    const runtime = new RecordingRunBackend();
    const service = new TaskService({ store, executionBackend: runtime, aiConnectionInvocationKeyIssuer: { issue } });
    const { task } = await service.createTask({
      title: 'Native schedule', prompt: 'local-only input', workspace: workspaceRef, runner: 'acp:claude',
      triggerKind: TaskTriggerKind.INTERVAL, intervalSeconds: 60, startAt: 100,
      authBinding: await createTaskAuthBinding(store, context),
    }, context);
    const saveRun = vi.spyOn(store, 'saveRun');
    const addItem = vi.spyOn(store, 'addThreadItem');
    await expect(service.materializeDueTasks(context, { now: 100 })).rejects.toThrow('registered execution device');
    expect((await store.loadTask(task.id, context)).nextRunAt).toBe(100);
    expect(saveRun).not.toHaveBeenCalled();
    expect(addItem).not.toHaveBeenCalled();
    expect(issue).not.toHaveBeenCalled();
    expect(runtime.inputs).toEqual([]);
  });

  it.each(['interval', 'referenced event', 'native interval'] as const)('retries the %s trigger using the same device reference', async (caseName) => {
    const native = caseName === 'native interval';
    const schedule = caseName === 'interval' || native ? 'interval' : 'event';
    const store = new InMemoryStore<StoreContext>();
    const addItem = vi.spyOn(store, 'addThreadItem');
    const writeRun = vi.spyOn(store, 'saveRun');
    const scope = { webId: 'https://issuer.example.test/alice/card#me', podIri: 'https://pod.example.test/alice/', deviceId: 'mini' };
    const context: StoreContext = {
      userId: scope.webId,
      auth: { type: 'solid', webId: scope.webId, clientId: 'fixture-client', clientSecret: 'fixture-secret' },
    };
    const sqlite = createSqliteRuntime().openDatabase(':memory:');
    const incoming = new LocalRunDispatchStore(sqlite, scope);
    const accept = vi.fn(incoming.accept.bind(incoming));
    const resolvePi = vi.fn(async () => native ? undefined : { accept });
    const resolveAcp = vi.fn(async (_scope, executor) => native && executor === 'claude' ? { accept } : undefined);
    const server = new ApiServer({
      host: '127.0.0.1',
      port: 0,
      authMiddleware: new AuthMiddleware({
        authenticator: {
          canAuthenticate: () => true,
          authenticate: async () => ({ success: true, context: { type: 'solid', webId: scope.webId } }),
        },
      }),
    });
    const readTask = vi.fn(async (taskId: string) => store.loadTask(taskId, context));
    const claimOccurrence = vi.fn(
      async (reference: { taskId: string }, task: { id: string }, currentScope: typeof scope) => (
        reference.taskId === task.id && currentScope.deviceId === scope.deviceId
        && currentScope.webId === scope.webId && currentScope.podIri === scope.podIri
      ),
    );
    const eventName = 'fixture.changed';
    const eventPayload = { value: 'authorized event context' };
    const readEvent = vi.fn(async () => eventPayload);
    registerLocalRunDeliveryRoute(server, {
      podBaseUrlResolver: async webId => webId === scope.webId ? scope.podIri : undefined,
      resolveDevice: resolvePi,
      resolveAcpDevice: resolveAcp,
      findScheduledReceipt: async (requestId, trusted) => incoming.scheduledReceiptForScope(requestId, trusted),
      loadScheduledTask: readTask,
      claimScheduledOccurrence: claimOccurrence,
      loadEventPayload: readEvent,
    });
    try {
      await server.start();
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('Missing execution address');
      const payloads: unknown[] = [];
      let loseReply = true;
      const deliver = createScheduledRunHttpTransport(new URL(`http://127.0.0.1:${address.port}/`), async (url, init) => {
        payloads.push(JSON.parse(String(init?.body)));
        const headers = new Headers(init?.headers);
        headers.set('Authorization', 'Bearer fixture-session');
        const response = await fetch(url, { ...init, headers });
        if (loseReply && response.ok) {
          loseReply = false;
          await response.arrayBuffer();
          throw new Error('Lost execution receipt');
        }
        return response;
      });
      const runtimeDriver = new RecordingRunBackend();
      const inngestClient = new RecordingInngestClient();
      const runBackend = new InlineRunExecutionBackend({ client: inngestClient as any, runtimeDriver });
      const taskService = new TaskService({
        store,
        executionBackend: runBackend,
        resolveScheduledDevice: async () => ({ deviceId: scope.deviceId, deliver }),
      });
      const scheduler = new InngestTaskScheduler({
        backend: runBackend, taskService, durableDelivery: true, executeInline: true,
        resolveContext: async () => context,
      });
      const body = 'private instruction kept in the task definition';
      const { task } = await taskService.createTask({
        title: 'Scheduled check', prompt: body, workspace: `${scope.podIri}work/`,
        ...(native && { runner: 'acp:claude' }),
        ...(schedule === 'event'
          ? { triggerKind: TaskTriggerKind.EVENT, eventName }
          : { triggerKind: TaskTriggerKind.INTERVAL, intervalSeconds: 60, startAt: 100 }),
        authBinding: await createTaskAuthBinding(store, context),
      }, context);

      const firstDelivery = schedule === 'event'
        ? scheduler.materializeEventTasks({ context, eventName, reference: { id: 'source-event-1', at: 100, hasPayload: true } })
        : scheduler.materializeDueTasks(context, { now: 100 });
      await expect(firstDelivery).rejects.toThrow('Lost execution receipt');
      if (schedule === 'interval') {
        expect(claimOccurrence).toHaveBeenCalledOnce();
        expect(claimOccurrence).toHaveBeenCalledWith(
          expect.objectContaining({ taskId: task.id, scheduledFor: 100 }),
          expect.objectContaining({ id: task.id }),
          scope,
          expect.objectContaining({ webId: scope.webId }),
        );
      } else {
        expect(claimOccurrence).not.toHaveBeenCalled();
      }
      const readAccepted = () => native ? incoming.nextAcceptedAcp() : incoming.nextAccepted();
      const first = readAccepted();
      expect(first).toMatchObject({
        body: schedule === 'event' ? `${body}\n\nEvent payload:\n${JSON.stringify(eventPayload)}` : body,
        targetDeviceId: scope.deviceId,
      });
      if (schedule === 'interval') expect((await store.loadTask(task.id, context)).nextRunAt).toBe(100);
      await store.saveTask({ ...task, prompt: 'edited after the execution committed', ...(native && {
        runner: 'pi:pi', workspace: `${scope.podIri}next-work/`,
        thread: `${scope.podIri}.data/task/changed/index.ttl#thread_changed`,
      }) }, context);
      if (schedule === 'event') {
        const event = inngestClient.sent[0];
        expect(event).toMatchObject({ id: 'source-event-1', data: { occurredAt: 100, hasPayload: true } });
        expect(JSON.stringify(event)).not.toContain(eventPayload.value);
        const result = await (scheduler.eventTaskFunction as any).handler({
          event, step: { run: async (_id: string, run: () => Promise<unknown>) => run() },
        });
        expect(result).toEqual([{ task: { id: task.id }, run: { id: first?.runId, status: RunStatus.QUEUED } }]);
        expect(readEvent).toHaveBeenCalledTimes(1);
      } else {
        const [result] = await scheduler.materializeDueTasks(context, { now: 100 });
        expect(result.run.id).toBe(first?.runId);
        if (native) {
          const original = incoming.requireProjection(first!.runId, scope).seed;
          expect(result.run).toMatchObject({ runner: 'acp:claude', thread: original.thread, workspace: original.workspace });
        }
        expect(result.task.nextRunAt).toBe(160);
        expect(readEvent).not.toHaveBeenCalled();
      }
      expect(readAccepted()).toEqual(first);
      if (native) {
        expect(resolveAcp).toHaveBeenCalledWith(scope, 'claude');
        expect(resolvePi).not.toHaveBeenCalled();
        expect(accept).toHaveBeenCalledTimes(1);
      }
      expect(readTask).toHaveBeenCalledTimes(1);
      const occurrence = schedule === 'event'
        ? { eventId: expect.any(String), eventName, hasPayload: true, scheduledFor: expect.any(Number) }
        : { scheduledFor: 100 };
      expect(payloads).toEqual(Array(2).fill({
        kind: 'scheduled-task', taskId: task.id, schedule, targetDeviceId: scope.deviceId, ...occurrence,
      }));
      expect(payloads[0]).toEqual(payloads[1]);
      expect(JSON.stringify(inngestClient.sent)).not.toContain(body);
      expect(addItem).not.toHaveBeenCalled();
      expect(writeRun).not.toHaveBeenCalled();
      expect(runtimeDriver.inputs).toEqual([]);
    } finally {
      await server.stop();
      sqlite.close();
    }
  });

  it.each([true, false])('keeps a referenced event off the legacy path when hasPayload=%s', async hasPayload => {
    const store = new InMemoryStore<StoreContext>();
    const client = new RecordingInngestClient();
    const backend = new InlineRunExecutionBackend({ client: client as any });
    const taskService = new TaskService({ store, executionBackend: backend });
    const scheduler = new InngestTaskScheduler({ backend, taskService, durableDelivery: false, executeInline: true });
    const context = {
      userId: 'origin-owner',
      auth: {
        type: 'solid', webId: 'https://example.test/origin-owner#me',
        clientId: 'fixture-client', clientSecret: 'fixture-secret',
      },
    };
    const binding = await createTaskAuthBinding(store, context);
    const addItem = vi.spyOn(store, 'addThreadItem');
    const writeRun = vi.spyOn(store, 'saveRun');
    await taskService.createTask({
      prompt: 'only the execution device should read this input', workspace: workspaceRef,
      triggerKind: TaskTriggerKind.EVENT, eventName: 'queued.event', authBinding: binding,
    }, context);

    await expect(scheduler.materializeEventTasks({
      eventName: 'queued.event', reference: { id: 'fixture-occurrence', at: 100, hasPayload }, context,
    })).rejects.toThrow('Referenced task event requires a registered execution device');
    expect(addItem).not.toHaveBeenCalled();
    expect(writeRun).not.toHaveBeenCalled();
  });

  it('isolates RC task functions, events, request ids, and payloads from production', async () => {
    const store = new InMemoryStore<StoreContext>();
    const inngestClient = new RecordingInngestClient();
    const runBackend = new InlineRunExecutionBackend({
      client: inngestClient as any,
      source: 'rc',
    });
    const scheduler = new InngestTaskScheduler({
      backend: runBackend,
      taskService: new TaskService({ store, executionBackend: runBackend }),
      durableDelivery: true,
      executeInline: false,
    });
    const context = { userId: 'rc-user' };

    await scheduler.materializeDueTasks(context, { now: 100, limit: 5 });
    await scheduler.materializeEventTasks({
      eventName: 'deploy.completed',
      context,
    });

    expect((scheduler.materializeDueRunsFunction as any).options).toMatchObject({
      id: 'xpod-task-materialize-due-runs-rc',
      triggers: [
        { cron: '*/1 * * * *' },
        { event: 'xpod/rc/task.materialize_due' },
      ],
    });
    expect((scheduler.eventTaskFunction as any).options).toMatchObject({
      id: 'xpod-task-event-rc',
      triggers: [{ event: 'xpod/rc/task.event' }],
    });
    expect(inngestClient.sent).toEqual([
      expect.objectContaining({
        id: expect.stringMatching(/^rc:task-due_/),
        name: 'xpod/rc/task.materialize_due',
        data: expect.objectContaining({
          source: 'rc',
          requestId: expect.stringMatching(/^rc:task-due_/),
        }),
      }),
      expect.objectContaining({
        id: expect.stringMatching(/^rc:task-event_/),
        name: 'xpod/rc/task.event',
        data: expect.objectContaining({
          source: 'rc',
          requestId: expect.stringMatching(/^rc:task-event_/),
        }),
      }),
    ]);
  });

  it('sends an Inngest due event before materializing due Tasks into Runs', async () => {
    const store = new InMemoryStore<StoreContext>();
    const runtimeDriver = new RecordingRunBackend();
    const inngestClient = new RecordingInngestClient();
    const runBackend = new InlineRunExecutionBackend({
      client: inngestClient as any,
      runtimeDriver,
    });
    const taskService = new TaskService({
      store,
      executionBackend: runBackend,
    });
    const scheduler = new InngestTaskScheduler({
      backend: runBackend,
      taskService,
      durableDelivery: true,
      executeInline: true,
    });
    const context = {
      userId: 'u1',
      authBindingId: 'task-auth-scheduler',
      auth: {
        type: 'solid',
        webId: 'http://localhost/alice/profile/card#me',
        clientId: 'task-client-id',
        clientSecret: 'task-client-secret',
      },
    };

    const authBinding = await createTaskAuthBinding(store, context, {
      id: 'task-auth-scheduler',
    });

    const created = await taskService.createTask({
      title: 'Every minute',
      prompt: 'check status',
      workspace: workspaceRef,
      runner: 'pi:pi',
      triggerKind: TaskTriggerKind.INTERVAL,
      intervalSeconds: 60,
      startAt: 100,
      authBinding,
    }, context);

    const materialized = await scheduler.materializeDueTasks(context, { now: 100, limit: 10 });

    expect(materialized).toHaveLength(1);
    expect(materialized[0].task.id).toBe(created.task.id);
    expect(materialized[0].run).toMatchObject({
      status: RunStatus.COMPLETED,
    });
    expect('commandKind' in materialized[0].run).toBe(false);
    expect(inngestClient.sent).toHaveLength(1);
    expect(inngestClient.sent[0]).toMatchObject({
      name: XPOD_TASK_MATERIALIZE_DUE_EVENT,
      data: {
        now: 100,
        limit: 10,
        authBindingId: 'task-auth-scheduler',
        webId: 'http://localhost/alice/profile/card#me',
      },
    });
    expect(JSON.stringify(inngestClient.sent[0])).not.toContain('task-client-secret');
    expect(runtimeDriver.inputs).toHaveLength(1);
  });

  it('sends an Inngest task event before materializing event Tasks into Runs', async () => {
    const store = new InMemoryStore<StoreContext>();
    const runtimeDriver = new RecordingRunBackend();
    const inngestClient = new RecordingInngestClient();
    const runBackend = new InlineRunExecutionBackend({
      client: inngestClient as any,
      runtimeDriver,
    });
    const taskService = new TaskService({
      store,
      executionBackend: runBackend,
    });
    const scheduler = new InngestTaskScheduler({
      backend: runBackend,
      taskService,
      durableDelivery: true,
      executeInline: true,
    });
    const context = {
      userId: 'u1',
      auth: {
        type: 'solid',
        webId: 'http://localhost/alice/profile/card#me',
        clientId: 'task-client-id',
        clientSecret: 'task-client-secret',
      },
    };

    const authBinding = await createTaskAuthBinding(store, context);

    const created = await taskService.createTask({
      title: 'On deploy',
      prompt: 'summarize deploy',
      workspace: workspaceRef,
      runner: 'pi:pi',
      triggerKind: TaskTriggerKind.EVENT,
      eventName: 'deploy.completed',
      authBinding,
    }, context);

    await expect(scheduler.materializeEventTasks({
      eventName: 'deploy.completed',
      context,
      ...{ payload: { version: 'sensitive-event-content' } },
    })).rejects.toThrow('Stage event bodies');
    expect(inngestClient.sent).toEqual([]);
    const materialized = await scheduler.materializeEventTasks({
      eventName: 'deploy.completed', context,
    });

    expect(materialized).toHaveLength(1);
    expect(materialized[0].task.id).toBe(created.task.id);
    expect(materialized[0].run.metadata?.trigger).toEqual({
      kind: 'event',
      eventName: 'deploy.completed',
    });
    expect(inngestClient.sent).toHaveLength(1);
    expect(inngestClient.sent[0]).toMatchObject({
      name: XPOD_TASK_EVENT,
      data: {
        eventName: 'deploy.completed',
      },
    });
    expect(runtimeDriver.inputs).toHaveLength(1);
  });

  it('materializes cron-triggered Tasks from registered server contexts without a pending request', async () => {
    const store = new InMemoryStore<StoreContext>();
    const runtimeDriver = new RecordingRunBackend();
    const inngestClient = new RecordingInngestClient();
    const runBackend = new InlineRunExecutionBackend({
      client: inngestClient as any,
      runtimeDriver,
    });
    const invocationKeyIssuer = {
      issue: vi.fn(async () => ({
        baseUrl: 'http://127.0.0.1:3000/v1',
        apiKey: 'scheduled-task-invocation-secret',
        model: 'linx',
      })),
    };
    const taskService = new TaskService({
      store,
      executionBackend: runBackend,
      aiConnectionInvocationKeyIssuer: invocationKeyIssuer,
      requireAiConnectionsInvocationKeyIssuer: true,
    });
    const context = {
      userId: 'alice',
      auth: {
        type: 'solid',
        webId: 'http://localhost/alice/profile/card#me',
        clientId: 'task-client-id',
        clientSecret: 'task-client-secret',
      },
    };
    const scheduler = new InngestTaskScheduler({
      backend: runBackend,
      taskService,
      durableDelivery: false,
      executeInline: true,
      getContexts: () => [context],
      resolveContext: (data) => data.webId === context.auth.webId ? context : undefined,
    });

    const authBinding = await createTaskAuthBinding(store, context);

    const created = await taskService.createTask({
      title: 'Cron task',
      prompt: 'cron check',
      workspace: workspaceRef,
      runner: 'pi:pi',
      triggerKind: TaskTriggerKind.CRON,
      cron: '* * * * *',
      startAt: 100,
      authBinding,
    }, context);

    const persisted: unknown[] = [];
    const result = await (scheduler.materializeDueRunsFunction as any).handler({
      event: {
        name: XPOD_TASK_MATERIALIZE_DUE_EVENT,
        data: {
          now: 100,
          limit: 10,
        },
      },
      step: {
        run: async (_id: string, fn: () => Promise<unknown>) => {
          const value = await fn();
          persisted.push(value);
          return value;
        },
      },
    });

    expect(result).toHaveLength(1);
    expect(result).toEqual([{
      task: { id: created.task.id },
      run: { id: expect.any(String), status: RunStatus.COMPLETED },
    }]);
    expect(persisted).toEqual([result]);
    expect(runtimeDriver.inputs).toHaveLength(1);
    expect(invocationKeyIssuer.issue).toHaveBeenCalledWith(expect.objectContaining({
      auth: expect.objectContaining({
        webId: 'http://localhost/alice/profile/card#me',
      }),
    }));
    expect(runtimeDriver.inputs[0].config.aiConnection?.apiKey).toBe('scheduled-task-invocation-secret');
    expect(JSON.stringify(persisted)).not.toContain('cron check');
    expect(JSON.stringify(persisted)).not.toContain('scheduled-task-invocation-secret');
  });

  it('stores only task and Run references after a remote event executes', async () => {
    const store = new InMemoryStore<StoreContext>();
    const runtimeDriver = new RecordingRunBackend();
    const client = new RecordingInngestClient();
    const backend = new InlineRunExecutionBackend({
      client: client as any, runtimeDriver,
    });
    const service = new TaskService({ store, executionBackend: backend });
    const context = {
      userId: 'event-owner',
      auth: {
        type: 'solid', webId: 'https://example.test/event-owner#me',
        clientId: 'fixture-client', clientSecret: 'fixture-secret',
      },
    };
    const binding = await createTaskAuthBinding(store, context);
    const created = await service.createTask({
      prompt: 'remote-only prompt', workspace: workspaceRef, triggerKind: TaskTriggerKind.EVENT,
      eventName: 'queued.event', authBinding: binding,
    }, context);
    const scheduler = new InngestTaskScheduler({
      backend, taskService: service, executeInline: false, resolveContext: () => context,
    });
    await scheduler.materializeEventTasks({
      eventName: 'queued.event', context,
    });
    const queued = client.sent[0] as { data: Record<string, unknown> };
    const handler = (scheduler.eventTaskFunction as any).handler;
    await expect(handler({
      event: { ...queued, data: { ...queued.data, payload: { detail: 'legacy raw body' } } },
      step: { run: vi.fn() },
    })).rejects.toThrow('Task event bodies are not queue inputs');
    let persisted: unknown;
    const result = await (scheduler.eventTaskFunction as any).handler({
      event: client.sent[0],
      step: {
        run: async (_id: string, fn: () => Promise<unknown>) => {
          persisted = await fn();
          return persisted;
        },
      },
    });
    expect(runtimeDriver.inputs[0]?.prompt).toBe('remote-only prompt');
    expect(result).toEqual([{
      task: { id: created.task.id },
      run: { id: expect.any(String), status: RunStatus.COMPLETED },
    }]);
    expect(persisted).toEqual(result);
  });

  it('keeps the original occurrence on scoped delivery and rejects incomplete Pod scope', async () => {
    const client = new RecordingInngestClient();
    const backend = new InlineRunExecutionBackend({ client: client as any, source: 'production' });
    const service = new TaskService({ store: new InMemoryStore<StoreContext>(), executionBackend: backend });
    const materialize = vi.spyOn(service, 'materializeEventTasks').mockResolvedValue([]);
    const registry = new RunAuthContextRegistry(async context => `https://pod.example/${context.userId}/`);
    const fallback = vi.fn(() => ({ userId: 'unrelated-fallback' }));
    const scheduler = new InngestTaskScheduler({
      backend, taskService: service, executeInline: false, getContext: fallback,
      recordContext: context => registry.record(context), resolveContext: data => registry.resolve(data),
    });
    const reference = { id: 'same-occurrence', at: 400, hasPayload: false };
    const webId = 'https://issuer.example/alice#me';
    for (const userId of ['mini', 'cloud']) {
      await scheduler.materializeEventTasks({
        eventName: 'queued.event', reference, context: { userId, auth: { type: 'solid', webId } },
      });
    }
    const [mini, cloud] = client.sent as Array<{ id: string; data: { webId?: string; podIri?: string; requestId: string } }>;
    expect(mini.id).not.toBe(cloud.id);
    expect(mini.data).toMatchObject({ webId, podIri: 'https://pod.example/mini/', requestId: reference.id });
    expect(cloud.data).toMatchObject({ webId, podIri: 'https://pod.example/cloud/', requestId: reference.id });
    const handler = (scheduler.eventTaskFunction as any).handler;
    const step = { run: async (_id: string, fn: () => Promise<unknown>) => fn() };
    await handler({ event: mini, step });
    await handler({ event: cloud, step });
    await handler({ event: { ...cloud, data: { ...cloud.data, webId: undefined } }, step });
    expect(materialize).toHaveBeenCalledTimes(2);
    for (const [index, userId] of ['mini', 'cloud'].entries()) {
      expect(materialize).toHaveBeenNthCalledWith(index + 1, expect.objectContaining({
        occurrence: { id: reference.id, at: reference.at },
        context: expect.objectContaining({ userId }),
      }));
    }
    expect(fallback).not.toHaveBeenCalled();
  });

  it('re-resolves queued scope and does not execute for a missing or revoked binding', async () => {
    const client = new RecordingInngestClient();
    const backend = new InlineRunExecutionBackend({ client: client as any });
    const service = new TaskService({ store: new InMemoryStore<StoreContext>(), executionBackend: backend });
    const materializeDue = vi.spyOn(service, 'materializeDueTasks');
    const materializeEvent = vi.spyOn(service, 'materializeEventTasks');
    const fallback = vi.fn(() => ({ userId: 'unrelated-fallback' }));
    const resolveContext = vi.fn(async () => undefined);
    const scheduler = new InngestTaskScheduler({
      backend, taskService: service, executeInline: false, resolveContext,
      getContext: fallback, getContexts: () => [fallback()],
    });
    const context = {
      userId: 'origin-owner', authBindingId: 'revoked-binding',
      auth: { type: 'solid', webId: 'https://example.test/origin-owner#me' },
    };
    await scheduler.materializeDueTasks(context, { now: 100 });
    await scheduler.materializeEventTasks({ eventName: 'queued.event', context });
    const step = { run: vi.fn() };
    expect(await (scheduler.materializeDueRunsFunction as any).handler({ event: client.sent[0], step })).toEqual([]);
    expect(await (scheduler.eventTaskFunction as any).handler({ event: client.sent[1], step })).toEqual([]);
    expect(resolveContext).toHaveBeenCalledTimes(2);
    expect(fallback).not.toHaveBeenCalled();
    expect(step.run).not.toHaveBeenCalled();
    expect(materializeDue).not.toHaveBeenCalled();
    expect(materializeEvent).not.toHaveBeenCalled();
  });
});
