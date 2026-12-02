import { describe, expect, it, vi } from 'vitest';
import { InMemoryStore, type StoreContext } from '../../src/api/chatkit/store';
import { TaskService } from '../../src/api/tasks/TaskService';
import { TaskAuthBindingService } from '../../src/api/tasks/TaskAuthBinding';
import { TaskStatus, TaskTriggerKind } from '../../src/api/tasks/schema';
import { RunStepType, RunStatus } from '../../src/api/runs/schema';
import { extractResourceLocalId } from '../../src/api/runs/store';
import type { RunContextRetrievalInput, RunExecutionBackend, RunExecutionInput } from '../../src/api/runs/RunExecutionBackend';
import type { AgentRuntimeEvent } from '../../src/api/runs/AgentRuntimeTypes';

const workspaceRef = `file://localhost${process.cwd()}`;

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

describe('Task service Run materialization', () => {
  it('materializes a one-shot Task into a first-class Run', async () => {
    const store = new InMemoryStore<StoreContext>();
    const backend = new RecordingRunBackend();
    const invocationKeyIssuer = {
      issue: vi.fn(async () => ({
        baseUrl: 'http://127.0.0.1:3000/v1',
        apiKey: 'task-invocation-secret',
        model: 'linx',
      })),
    };
    const service = new TaskService({
      store,
      executionBackend: backend,
      aiConnectionInvocationKeyIssuer: invocationKeyIssuer,
      requireAiConnectionsInvocationKeyIssuer: true,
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

    const authBinding = await createTaskAuthBinding(store, context, {
      id: 'task-auth-one-shot',
      displayName: 'One shot task key',
    });

    const result = await service.createTask({
      title: 'One shot',
      prompt: 'ship this once',
      workspace: workspaceRef,
      runner: 'pi:codex',
      triggerKind: TaskTriggerKind.ONCE,
      authBinding,
    }, context);

    const taskParentKey = extractResourceLocalId(result.task.id);
    expect(result.run?.id).toMatch(new RegExp(`^task/${taskParentKey}/\\d{4}/\\d{2}/\\d{2}/runs\\.ttl#run_`));
    expect(result.task).toMatchObject({
      status: TaskStatus.COMPLETED,
      triggerKind: TaskTriggerKind.ONCE,
      workspace: workspaceRef,
      runner: 'pi:codex',
    });
    expect('surfaceId' in result.task).toBe(false);
    expect(result.run).toMatchObject({
      task: result.task.id,
      thread: result.task.thread,
      workspace: workspaceRef,
      status: RunStatus.COMPLETED,
      prompt: 'ship this once',
    });
    expect(backend.inputs).toHaveLength(1);
    expect(invocationKeyIssuer.issue).toHaveBeenCalledWith(expect.objectContaining({
      auth: expect.objectContaining({
        webId: 'http://localhost/alice/profile/card#me',
      }),
    }));
    expect(backend.inputs[0].config.aiConnection?.apiKey).toBe('task-invocation-secret');
    expect(backend.inputs[0]).toMatchObject({
      runId: result.run?.id,
      prompt: 'ship this once',
      authBindingId: 'task-auth-one-shot',
      config: {
        workspace: workspaceRef,
        runner: { protocol: 'pi', type: 'codex' },
      },
    });

    const run = await store.loadRun(result.run!.id, context);
    const events = await store.loadRunSteps(result.run!.id, context);
    const serializedTask = JSON.stringify(result.task);
    const serializedRun = JSON.stringify(run);
    expect(result.task.authBinding).toMatchObject({
      id: 'task-auth-one-shot',
      clientId: 'task-client-id',
      displayName: 'One shot task key',
      status: 'active',
    });
    expect(run.metadata?.authBindingId).toBe('task-auth-one-shot');
    expect(serializedTask).not.toContain('task-client-secret');
    expect(serializedRun).not.toContain('task-client-secret');
    expect(serializedRun).not.toContain('task-invocation-secret');
    expect(serializedTask).not.toContain('task-invocation-secret');
    expect(run.status).toBe(RunStatus.COMPLETED);
    expect('commandKind' in run).toBe(false);
    expect('surfaceId' in run).toBe(false);
    expect(events.map((event) => event.type)).toEqual([
      RunStepType.CREATED,
      RunStepType.STARTED,
      RunStepType.TEXT_DELTA,
      RunStepType.COMPLETED,
    ]);
    expect(events.every((event) => !('commandKind' in event) && !('surfaceId' in event))).toBe(true);
    expect(events.every((event) => event.runId === result.run!.id)).toBe(true);
    expect(events.every((event) => extractResourceLocalId(event.id).startsWith('run-step_'))).toBe(true);
  });

  it('passes retrieved context into task Run execution', async () => {
    const store = new InMemoryStore<StoreContext>();
    const backend = new RecordingRunBackend();
    const contextRetriever = {
      retrieve: async (input: RunContextRetrievalInput) => ({
        query: input.prompt,
        items: [
          {
            kind: 'vector_chunk' as const,
            source: `${workspaceRef}/plan.md`,
            text: `retrieved for ${input.threadId}`,
            score: 0.77,
          },
        ],
      }),
    };
    const service = new TaskService({
      store,
      executionBackend: backend,
      contextRetriever,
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

    const result = await service.createTask({
      title: 'Context task',
      prompt: 'summarize plan',
      workspace: workspaceRef,
      runner: 'pi:codex',
      triggerKind: TaskTriggerKind.ONCE,
      authBinding,
    }, context);

    expect(backend.inputs).toHaveLength(1);
    expect(backend.inputs[0].retrievedContext).toEqual({
      query: 'summarize plan',
      items: [
        {
          kind: 'vector_chunk',
          source: `${workspaceRef}/plan.md`,
          text: `retrieved for ${backend.inputs[0].threadId}`,
          score: 0.77,
        },
      ],
    });
  });

  it('does not expose a Task surface label while runtime storage derives from parent Task', async () => {
    const store = new InMemoryStore<StoreContext>();
    const backend = new RecordingRunBackend();
    const service = new TaskService({
      store,
      executionBackend: backend,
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

    const result = await service.createTask({
      title: 'Secretary task',
      prompt: 'review the workspace',
      workspace: workspaceRef,
      runner: 'pi:codex',
      triggerKind: TaskTriggerKind.ONCE,
      authBinding,
    }, context);

    const taskParentKey = extractResourceLocalId(result.task.id);
    expect('surfaceId' in result.task).toBe(false);
    expect(result.run?.id).toMatch(new RegExp(`^task/${taskParentKey}/\\d{4}/\\d{2}/\\d{2}/runs\\.ttl#run_`));
    expect(result.run).toMatchObject({
      runner: 'pi:codex',
    });
    expect('commandKind' in result.run!).toBe(false);
    expect('surfaceId' in result.run!).toBe(false);
  });

  it('materializes due interval Tasks and advances nextRunAt', async () => {
    const store = new InMemoryStore<StoreContext>();
    const backend = new RecordingRunBackend();
    const service = new TaskService({
      store,
      executionBackend: backend,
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

    const created = await service.createTask({
      title: 'Every minute',
      prompt: 'check status',
      workspace: workspaceRef,
      runner: 'pi:pi',
      triggerKind: TaskTriggerKind.INTERVAL,
      intervalSeconds: 60,
      startAt: 100,
      authBinding,
    }, context);

    const before = await store.loadTask(created.task.id, context);
    expect(before.nextRunAt).toBe(100);

    const materialized = await service.materializeDueTasks(context, { now: 100 });

    expect(materialized).toHaveLength(1);
    expect(materialized[0].run).toMatchObject({
      task: created.task.id,
      status: RunStatus.COMPLETED,
    });
    expect('commandKind' in materialized[0].run).toBe(false);
    expect('surfaceId' in materialized[0].run).toBe(false);
    const after = await store.loadTask(created.task.id, context);
    expect(after.status).toBe(TaskStatus.ACTIVE);
    expect(after.lastRunAt).toBe(100);
    expect(after.nextRunAt).toBe(160);
    expect(backend.inputs).toHaveLength(1);
  });

  it('materializes event Tasks when their event is triggered', async () => {
    const store = new InMemoryStore<StoreContext>();
    const backend = new RecordingRunBackend();
    const service = new TaskService({
      store,
      executionBackend: backend,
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

    const created = await service.createTask({
      title: 'On deploy',
      prompt: 'summarize deploy',
      workspace: workspaceRef,
      runner: 'pi:pi',
      triggerKind: TaskTriggerKind.EVENT,
      eventName: 'deploy.completed',
      authBinding,
    }, context);

    const materialized = await service.materializeEventTasks({
      eventName: 'deploy.completed',
      payload: { version: '1.2.3' },
      context,
    });

    expect(materialized).toHaveLength(1);
    expect(materialized[0].task.id).toBe(created.task.id);
    expect(materialized[0].run.metadata?.trigger).toEqual({
      kind: 'event',
      eventName: 'deploy.completed',
      payload: { version: '1.2.3' },
    });
    expect(backend.inputs).toHaveLength(1);
    expect(backend.inputs[0].prompt).toBe('summarize deploy\n\nEvent payload:\n{"version":"1.2.3"}');
  });

  it.each([
    ['waiting_input', { type: 'tool_call' as const, requestId: 'req-1', name: 'request_approval', arguments: '{}' }],
    ['waiting_runner', { type: 'waiting_runner' as const, workspace: workspaceRef, message: 'Waiting for remote runner' }],
  ])('keeps a ONCE Task active when its Run pauses in %s instead of marking it FAILED', async (expectedRunStatus, event) => {
    const store = new InMemoryStore<StoreContext>();
    const backend: RunExecutionBackend = {
      async *start() {
        yield event;
      },
    };
    const service = new TaskService({ store, executionBackend: backend });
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

    const result = await service.createTask({
      title: `Once ${expectedRunStatus}`,
      prompt: 'pause for decision or runner',
      workspace: workspaceRef,
      runner: 'pi:pi',
      triggerKind: TaskTriggerKind.ONCE,
      authBinding,
    }, context);

    expect(result.run?.status).toBe(expectedRunStatus);
    expect(result.task.status).toBe(TaskStatus.ACTIVE);
    const reloaded = await store.loadTask(result.task.id, context);
    expect(reloaded.status).toBe(TaskStatus.ACTIVE);
  });
});
