import { describe, expect, it, vi } from 'vitest';
import { InMemoryStore, type StoreContext } from '../../../src/api/chatkit/store';
import type { AgentRuntimeEvent } from '../../../src/api/runs/AgentRuntimeTypes';
import {
  advanceCausalChain,
  CausalChainError,
  createRootCausalChain,
  type CausalChain,
} from '../../../src/api/runs/CausalChain';
import {
  InngestRunExecutionBackend,
  XPOD_RUN_FINISHED_EVENT,
} from '../../../src/api/runs/InngestRunExecutionBackend';
import { ManagedRunWorker } from '../../../src/api/runs/ManagedRunWorker';
import type {
  RunExecutionBackend,
  RunExecutionInput,
  RunFinishedEventData,
} from '../../../src/api/runs/RunExecutionBackend';
import {
  createRunFinishedReverseWakeHandler,
  type ReverseWakeRequest,
} from '../../../src/api/runs/RunFinishedEvent';
import {
  createSuperAgentCustomTools,
  SUPERAGENT_DISPATCH_WORKER_TASK_TOOL,
  SUPERAGENT_SUBMIT_REVIEW_REPORT_TOOL,
  type SuperAgentToolHost,
} from '../../../src/api/runs/SuperAgentTools';
import { RunStatus } from '../../../src/api/runs/schema';
import { InngestTaskScheduler } from '../../../src/api/tasks/InngestTaskScheduler';
import { TaskAuthBindingService } from '../../../src/api/tasks/TaskAuthBinding';
import { TaskTriggerKind, TaskStatus } from '../../../src/api/tasks/schema';
import { TaskService } from '../../../src/api/tasks/TaskService';

const owner = 'https://pod.test/alice/profile/card#me';
const workspaceRef = `file://localhost${process.cwd()}`;
const baseContext: StoreContext = {
  userId: owner,
  auth: {
    type: 'solid',
    webId: owner,
    clientId: 'task-client-id',
    clientSecret: 'super-secret-do-not-leak',
  },
};

class RecordingInngestClient {
  public sent: Array<{ id?: string; name: string; data: any }> = [];

  public async send(payload: { id?: string; name: string; data: any }): Promise<{ ids: string[] }> {
    this.sent.push(payload);
    return { ids: ['evt-1'] };
  }

  public createFunction(options: unknown, handler: unknown): { options: unknown; handler: unknown } {
    return { options, handler };
  }
}

async function createBinding(store: InMemoryStore<StoreContext>, id = 'binding-1') {
  return new TaskAuthBindingService({ repository: store }).createBinding({ id }, baseContext);
}

describe('Causal reverse wake & xpod/run.finished anti-loop circuit breaker', () => {
  it('emits xpod/run.finished from ManagedRunWorker for terminal runs and wakes SuperAgent with advanced causalChain', async () => {
    const store = new InMemoryStore<StoreContext>();
    const authBinding = await createBinding(store);
    const taskService = new TaskService({ store, executeRuns: false });

    const rootChain = createRootCausalChain({
      rootTriggerId: 'trig-mrw-1',
      agentId: 'superagent',
      maxHops: 6,
    });
    const workerChain = advanceCausalChain(rootChain, 'worker-coder', {
      parentTaskId: 'index.ttl#task_parent',
      parentRunId: 'task/task_parent/2026/12/03/runs.ttl#run_parent',
    });

    const { task } = await taskService.createTask({
      title: 'Worker task',
      prompt: 'Fix parser bug',
      workspace: workspaceRef,
      runner: 'pi:pi',
      triggerKind: TaskTriggerKind.INTERVAL,
      intervalSeconds: 3600,
      authBinding,
      agentId: 'worker-coder',
      agentRole: 'worker',
      parentTaskId: 'index.ttl#task_parent',
      parentRunId: 'task/task_parent/2026/12/03/runs.ttl#run_parent',
      notifyAgentId: 'superagent',
      causalChain: workerChain,
    }, baseContext);
    const { run } = await taskService.runNow(task.id, baseContext);

    const finishedEvents: RunFinishedEventData[] = [];
    const wokenRequests: ReverseWakeRequest[] = [];
    const wakeHandler = createRunFinishedReverseWakeHandler<StoreContext>({
      onWake: (req) => {
        wokenRequests.push(req);
      },
    });

    const runtimeDriver: RunExecutionBackend = {
      async *start(input: RunExecutionInput): AsyncIterable<AgentRuntimeEvent> {
        expect(input.causalChain).toEqual(workerChain);
        yield { type: 'text', text: 'Parser bug fixed and tested.' };
      },
    };
    const worker = new ManagedRunWorker({
      store,
      runtimeDriver,
      onRunFinished: async (event, ctx) => {
        finishedEvents.push(event);
        await wakeHandler(event, ctx);
      },
    });

    const result = await worker.executeRun(run.id, baseContext);
    expect(result.status).toBe(RunStatus.COMPLETED);
    expect(finishedEvents).toHaveLength(1);
    expect(finishedEvents[0]).toMatchObject({
      runId: run.id,
      taskId: task.id,
      parentTaskId: 'index.ttl#task_parent',
      status: 'completed',
      agentId: 'worker-coder',
      notifyAgentId: 'superagent',
      outputSummary: 'Parser bug fixed and tested.',
      workspace: workspaceRef,
      causalChain: workerChain,
    });

    expect(wokenRequests).toHaveLength(1);
    expect(wokenRequests[0]).toMatchObject({
      targetAgentId: 'superagent',
      sourceRunId: run.id,
      sourceTaskId: task.id,
      sourceAgentId: 'worker-coder',
      sourceStatus: 'completed',
      causalChain: {
        rootTriggerId: 'trig-mrw-1',
        hopCount: 2,
        maxHops: 6,
        visitedAgents: ['superagent', 'worker-coder', 'superagent'],
        parentRunId: run.id,
        parentTaskId: task.id,
      },
    });
    expect(wokenRequests[0].reviewPrompt).toContain('xpod rdf sparql');
    expect(wokenRequests[0].reviewPrompt).toContain('xpod report submit');
    expect(wokenRequests[0].reviewPrompt).not.toContain('/v1/pod/sparql');
    expect(wokenRequests[0].reviewPrompt).not.toContain('/api/reports');
  });

  it('does not emit xpod/run.finished when a Run pauses in waiting_input or waiting_runner', async () => {
    const store = new InMemoryStore<StoreContext>();
    const authBinding = await createBinding(store);
    const taskService = new TaskService({ store, executeRuns: false });
    const { task } = await taskService.createTask({
      prompt: 'Wait for runner',
      workspace: workspaceRef,
      runner: 'pi:pi',
      triggerKind: TaskTriggerKind.INTERVAL,
      intervalSeconds: 3600,
      authBinding,
      notifyAgentId: 'superagent',
    }, baseContext);
    const { run } = await taskService.runNow(task.id, baseContext);

    const onRunFinished = vi.fn();
    const worker = new ManagedRunWorker({
      store,
      runtimeDriver: {
        async *start() {
          yield { type: 'waiting_runner', workspace: workspaceRef, message: 'No remote runner online' };
        },
      },
      onRunFinished,
    });

    const result = await worker.executeRun(run.id, baseContext);
    expect(result.status).toBe(RunStatus.WAITING_RUNNER);
    expect(onRunFinished).not.toHaveBeenCalled();
  });

  it('hard-intercepts a 10-hop SuperAgent <-> Worker mutual trigger loop at maxHops in TaskMaterializer', async () => {
    const store = new InMemoryStore<StoreContext>();
    const authBinding = await createBinding(store);
    const executedHops: Array<{ agentId: string; hopCount: number; status: string }> = [];
    const blockedErrors: CausalChainError[] = [];
    const MAX_HOPS = 6;
    const ATTEMPTED_ROUNDS = 10;

    let taskService!: TaskService<StoreContext>;

    const reverseWakeHandler = createRunFinishedReverseWakeHandler<StoreContext>({
      onWake: async (request, _event, ctx) => {
        // Simulate relentless ping-pong: SuperAgent always re-dispatches Worker,
        // and Worker always wakes SuperAgent upon finishing (up to 10 attempts).
        if (executedHops.length >= ATTEMPTED_ROUNDS) {
          return;
        }
        const isSuperAgentWake = request.targetAgentId === 'superagent';
        const nextNotify = isSuperAgentWake ? 'worker-loop' : 'superagent';

        // Verify the finished child task was already persisted as COMPLETED before reverse wake fired.
        if (request.sourceTaskId) {
          const finishedTask = await store.loadTask(request.sourceTaskId, ctx);
          expect(finishedTask.status).toBe(TaskStatus.COMPLETED);
        }

        await taskService.createTask({
          title: `Hop ${request.causalChain.hopCount} (${request.targetAgentId})`,
          prompt: request.reviewPrompt,
          workspace: workspaceRef,
          runner: 'pi:pi',
          triggerKind: TaskTriggerKind.ONCE,
          authBinding,
          agentId: request.targetAgentId,
          agentRole: isSuperAgentWake ? 'superagent' : 'worker',
          parentTaskId: request.sourceTaskId,
          parentRunId: request.sourceRunId,
          notifyAgentId: nextNotify,
          causalChain: request.causalChain,
        }, ctx);
      },
      onBlocked: (error) => {
        blockedErrors.push(error);
      },
    });

    taskService = new TaskService({
      store,
      executionBackend: {
        async *start(input: RunExecutionInput): AsyncIterable<AgentRuntimeEvent> {
          const hop = input.causalChain?.hopCount ?? -1;
          const agent = input.causalChain?.visitedAgents.at(-1) ?? 'unknown';
          executedHops.push({ agentId: agent, hopCount: hop, status: 'running' });
          yield { type: 'text', text: `completed hop ${hop} by ${agent}` };
        },
      },
      onRunFinished: reverseWakeHandler,
    });

    // Start at hop 1 (SuperAgent at hop 0 dispatched worker-loop at hop 1).
    const rootChain = createRootCausalChain({
      rootTriggerId: 'trig-pingpong-10',
      agentId: 'superagent',
      maxHops: MAX_HOPS,
    });
    const firstWorkerChain = advanceCausalChain(rootChain, 'worker-loop');

    await taskService.createTask({
      title: 'Initial worker task',
      prompt: 'Execute step 1',
      workspace: workspaceRef,
      runner: 'pi:pi',
      triggerKind: TaskTriggerKind.ONCE,
      authBinding,
      agentId: 'worker-loop',
      agentRole: 'worker',
      parentTaskId: 'index.ttl#task_root',
      notifyAgentId: 'superagent',
      causalChain: firstWorkerChain,
    }, baseContext);

    // Hops 1, 2, 3, 4, 5, 6 execute (6 runs total); hop 7 MUST be hard-blocked!
    expect(executedHops.map((h) => h.hopCount)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(executedHops.map((h) => h.agentId)).toEqual([
      'worker-loop',
      'superagent',
      'worker-loop',
      'superagent',
      'worker-loop',
      'superagent',
    ]);
    expect(blockedErrors).toHaveLength(1);
    expect(blockedErrors[0].code).toBe('CAUSAL_CHAIN_MAX_HOPS_EXCEEDED');
  });

  it('enforces scheduler-layer fail-closed causal chain checks in TaskService & InngestTaskScheduler', async () => {
    const store = new InMemoryStore<StoreContext>();
    const authBinding = await createBinding(store);
    const inngestClient = new RecordingInngestClient();
    const runBackend = new InngestRunExecutionBackend({
      client: inngestClient as any,
      runtimeDriver: {
        async *start() {
          yield { type: 'text', text: 'done' };
        },
      },
      durableDelivery: false,
      executeInline: true,
    });
    const taskService = new TaskService({ store, executionBackend: runBackend });
    const scheduler = new InngestTaskScheduler({
      backend: runBackend,
      taskService,
      durableDelivery: true,
      executeInline: true,
    });

    await taskService.createTask({
      title: 'Event review task',
      prompt: 'Review finished run',
      workspace: workspaceRef,
      runner: 'pi:pi',
      triggerKind: TaskTriggerKind.EVENT,
      eventName: 'worker.done',
      authBinding,
      agentId: 'superagent',
      agentRole: 'superagent',
    }, baseContext);

    const exhaustedChain: CausalChain = {
      rootTriggerId: 'trig-exhausted',
      hopCount: 6,
      maxHops: 6,
      visitedAgents: ['superagent', 'w1', 'superagent', 'w2', 'superagent', 'w3', 'superagent'],
    };

    // 1. TaskService.createTask with parentCausalChain at maxHops fails closed.
    await expect(taskService.createTask({
      prompt: 'Over limit child',
      workspace: workspaceRef,
      authBinding,
      agentId: 'w4',
      parentCausalChain: exhaustedChain,
    }, baseContext)).rejects.toMatchObject({ code: 'CAUSAL_CHAIN_MAX_HOPS_EXCEEDED' });

    // 2. TaskService.materializeEventTasks with exhausted causalChain fails closed.
    await expect(taskService.materializeEventTasks({
      eventName: 'worker.done',
      payload: { runId: 'run-6', causalChain: exhaustedChain },
      context: baseContext,
    })).rejects.toMatchObject({ code: 'CAUSAL_CHAIN_MAX_HOPS_EXCEEDED' });

    // 3. InngestTaskScheduler.materializeEventTasks refuses even to enqueue an exhausted chain.
    await expect(scheduler.materializeEventTasks({
      eventName: 'worker.done',
      payload: { runId: 'run-6' },
      causalChain: exhaustedChain,
      context: baseContext,
    })).rejects.toMatchObject({ code: 'CAUSAL_CHAIN_MAX_HOPS_EXCEEDED' });
    expect(inngestClient.sent).toHaveLength(0);
  });

  it('emits xpod/run.finished through InngestRunExecutionBackend and consumes it in InngestTaskScheduler.runFinishedFunction without leaking secrets', async () => {
    const store = new InMemoryStore<StoreContext>();
    const authBinding = await createBinding(store);
    const inngestClient = new RecordingInngestClient();
    const runBackend = new InngestRunExecutionBackend({
      client: inngestClient as any,
      runtimeDriver: {
        async *start() {
          yield { type: 'text', text: 'Artifact ready' };
        },
      },
      durableDelivery: true,
      executeInline: true,
    });
    const taskService = new TaskService({ store, executionBackend: runBackend });
    const woken: ReverseWakeRequest[] = [];
    const blocked: CausalChainError[] = [];
    const scheduler = new InngestTaskScheduler({
      backend: runBackend,
      taskService,
      resolveContext: () => baseContext,
      onReverseWake: (req) => {
        woken.push(req);
      },
      onReverseWakeBlocked: (err) => {
        blocked.push(err);
      },
      durableDelivery: false,
      executeInline: true,
    });

    const workerChain = advanceCausalChain(
      createRootCausalChain({ rootTriggerId: 'trig-inngest', agentId: 'superagent', maxHops: 6 }),
      'worker-docs',
    );

    const created = await taskService.createTask({
      title: 'Docs worker',
      prompt: 'Generate release notes',
      workspace: workspaceRef,
      runner: 'pi:pi',
      triggerKind: TaskTriggerKind.ONCE,
      authBinding,
      agentId: 'worker-docs',
      agentRole: 'worker',
      parentTaskId: 'index.ttl#task_parent_docs',
      notifyAgentId: 'superagent',
      causalChain: workerChain,
    }, baseContext);

    const finishedEvent = inngestClient.sent.find((evt) => evt.name === XPOD_RUN_FINISHED_EVENT);
    expect(finishedEvent).toBeDefined();
    expect(finishedEvent?.data).toMatchObject({
      runId: created.run?.id,
      taskId: created.task.id,
      status: 'completed',
      agentId: 'worker-docs',
      notifyAgentId: 'superagent',
      outputSummary: 'Artifact ready',
      causalChain: workerChain,
    });
    expect(JSON.stringify(finishedEvent)).not.toContain('super-secret-do-not-leak');

    // Feed the emitted event into InngestTaskScheduler.runFinishedFunction.
    const consumerResult = await (scheduler.runFinishedFunction as any).handler({
      event: finishedEvent,
      step: { run: async (_id: string, fn: Function) => fn() },
    });
    expect(consumerResult).toMatchObject({
      runId: created.run?.id,
      woken: true,
      blocked: false,
      targetAgentId: 'superagent',
    });
    expect(woken).toHaveLength(1);
    expect(woken[0].causalChain.hopCount).toBe(2);
    expect(blocked).toHaveLength(0);

    // Exhausted chain fed into runFinishedFunction is hard-blocked cleanly.
    const blockedResult = await (scheduler.runFinishedFunction as any).handler({
      event: {
        name: XPOD_RUN_FINISHED_EVENT,
        data: {
          ...finishedEvent!.data,
          causalChain: {
            rootTriggerId: 'trig-inngest',
            hopCount: 6,
            maxHops: 6,
            visitedAgents: ['superagent', 'w1', 'superagent', 'w2', 'superagent', 'w3', 'worker-docs'],
          },
        },
      },
      step: { run: async (_id: string, fn: Function) => fn() },
    });
    expect(blockedResult).toMatchObject({
      woken: false,
      blocked: true,
      errorCode: 'CAUSAL_CHAIN_MAX_HOPS_EXCEEDED',
    });
    expect(blocked).toHaveLength(1);
    expect((scheduler.runFinishedFunction as any).options).toMatchObject({
      idempotency: 'event.data.executionKey',
    });
  });

  it('deduplicates runFinished callbacks when durableDelivery and executeInline are both enabled and Inngest replays runFinishedFunction', async () => {
    const inngestClient = new RecordingInngestClient();
    const onRunFinished = vi.fn(async () => undefined);
    const backend = new InngestRunExecutionBackend({
      client: inngestClient as any,
      durableDelivery: true,
      executeInline: true,
      onRunFinished,
      contextResolver: () => baseContext,
    });

    await backend.emitRunFinished({
      runId: 'task/t1/2026/12/03/runs.ttl#run_dedupe_1',
      taskId: 'index.ttl#task_dedupe_1',
      threadId: 'task/t1/index.ttl#thread_1',
      status: 'completed',
      agentId: 'worker-1',
      notifyAgentId: 'superagent',
      workspace: workspaceRef,
      finishedAt: 1000,
    }, baseContext);

    expect(onRunFinished).toHaveBeenCalledTimes(1);
    const sent = inngestClient.sent.find((evt) => evt.name === XPOD_RUN_FINISHED_EVENT);
    expect(sent).toBeDefined();

    // Replay the durable Inngest callback for the exact same finished event -> must be deduped!
    const replay = await (backend.runFinishedFunction as any).handler({
      event: sent,
      step: { run: async (_id: string, fn: Function) => fn() },
    });
    expect(replay).toEqual({
      runId: 'task/t1/2026/12/03/runs.ttl#run_dedupe_1',
      handled: false,
    });
    expect(onRunFinished).toHaveBeenCalledTimes(1);
  });

  it('completes a 2-round Steer rework loop (SuperAgent -> worker -> SuperAgent change_requested -> worker -> SuperAgent approved)', async () => {
    const store = new InMemoryStore<StoreContext>();
    const authBinding = await createBinding(store);
    const verdicts: string[] = [];
    const dispatchedHops: number[] = [];

    let taskService!: TaskService<StoreContext>;

    const host: SuperAgentToolHost = {
      dispatchWorkerTask: async (input) => {
        dispatchedHops.push(input.causalChain.hopCount);
        const created = await taskService.createTask({
          title: input.title,
          prompt: input.instruction,
          workspace: input.workspace,
          runner: input.runner ?? 'pi:pi',
          triggerKind: TaskTriggerKind.ONCE,
          authBinding,
          agentId: input.targetAgentId,
          agentRole: 'worker',
          parentTaskId: input.parentTaskId,
          parentRunId: input.parentRunId,
          notifyAgentId: input.notifyAgentId,
          causalChain: input.causalChain,
        }, baseContext);
        return {
          taskId: created.task.id,
          runId: created.run?.id,
          threadId: created.task.thread,
          status: created.run?.status ?? 'queued',
          targetAgentId: input.targetAgentId,
          causalChain: input.causalChain,
        };
      },
      getTaskRunResult: async (input) => ({
        taskId: input.taskId,
        taskStatus: 'completed',
        evidences: [],
        approvals: [],
      }),
      submitReviewReport: async (input) => {
        verdicts.push(input.verdict);
        return {
          reportId: `report-${verdicts.length}`,
          taskId: input.taskId,
          runId: input.runId,
          verdict: input.verdict,
          reportOutcome: input.reportOutcome,
          summary: input.summary,
          evidenceIds: input.evidenceIds,
          findings: input.findings,
          nextAction: input.nextAction,
        };
      },
      listTasks: async () => ({ tasks: [], total: 0 }),
      cancelTaskRun: async (input) => ({
        taskId: input.taskId,
        previousStatus: 'active',
        taskStatus: 'cancelled',
        cancelledRunIds: [],
        alreadyTerminal: false,
        reason: input.reason,
        superseded: true,
        supersededByTaskId: input.supersededByTaskId,
      }),
    };

    const reverseWake = createRunFinishedReverseWakeHandler<StoreContext>({
      onWake: async (request) => {
        const tools = createSuperAgentCustomTools(host, {
          role: 'superagent',
          agentId: 'superagent',
          runId: `run-sa-review-${request.causalChain.hopCount}`,
          threadId: request.threadId,
          taskId: request.parentTaskId,
          workspace: request.workspace,
          causalChain: request.causalChain,
        });
        const submitReport = tools.find((t) => t.name === SUPERAGENT_SUBMIT_REVIEW_REPORT_TOOL)!;
        const dispatchWorker = tools.find((t) => t.name === SUPERAGENT_DISPATCH_WORKER_TASK_TOOL)!;

        if (request.causalChain.hopCount === 2) {
          // Round 1 review: request rework from the SAME worker!
          await submitReport.execute('rev-1', {
            taskId: request.sourceTaskId!,
            runId: request.sourceRunId,
            verdict: 'change_requested',
            summary: 'Missing edge-case test',
            findings: ['Add empty-input test'],
            nextAction: 'rework_worker',
          }, undefined, undefined, {} as any);
          const rework = await dispatchWorker.execute('disp-2', {
            title: 'Rework round 2',
            instruction: 'Add empty-input test',
            targetAgentId: 'worker-coder',
          }, undefined, undefined, {} as any);
          expect(rework.details).toMatchObject({ ok: true });
          return;
        }

        // Round 2 review: approve!
        await submitReport.execute('rev-2', {
          taskId: request.sourceTaskId!,
          runId: request.sourceRunId,
          verdict: 'approved',
          summary: 'All findings addressed',
          nextAction: 'deliver_to_user',
        }, undefined, undefined, {} as any);
      },
    });

    taskService = new TaskService({
      store,
      executionBackend: {
        async *start(input: RunExecutionInput) {
          yield { type: 'text', text: `worker done: ${input.prompt}` };
        },
      },
      onRunFinished: reverseWake,
    });

    const rootTools = createSuperAgentCustomTools(host, {
      role: 'superagent',
      agentId: 'superagent',
      runId: 'run-sa-root',
      threadId: 'thread-sa-root',
      taskId: 'index.ttl#task_sa_root',
      workspace: workspaceRef,
      causalChain: createRootCausalChain({ rootTriggerId: 'trig-steer-rework', agentId: 'superagent', maxHops: 6 }),
    });
    const firstDispatch = await rootTools.find((t) => t.name === SUPERAGENT_DISPATCH_WORKER_TASK_TOOL)!.execute(
      'disp-1',
      { title: 'Initial work', instruction: 'Implement feature', targetAgentId: 'worker-coder' },
      undefined,
      undefined,
      {} as any,
    );

    expect(firstDispatch.details).toMatchObject({ ok: true });
    expect(dispatchedHops).toEqual([1, 3]);
    expect(verdicts).toEqual(['change_requested', 'approved']);
  });

  it('isolates background onRunFinished errors in TaskMaterializer without overwriting a COMPLETED Run as FAILED', async () => {
    const store = new InMemoryStore<StoreContext>();
    const authBinding = await createBinding(store);
    let resolveNotify!: () => void;
    const notifyAttempted = new Promise<void>((resolve) => { resolveNotify = resolve; });
    const onRunFinished = vi.fn(async () => {
      resolveNotify();
      throw new Error('downstream notification failure');
    });

    const taskService = new TaskService({
      store,
      executionBackend: {
        async *start() {
          yield { type: 'text', text: 'Succeeded cleanly' };
        },
      },
      onRunFinished,
    });

    const { task } = await taskService.createTask({
      prompt: 'Background task',
      workspace: workspaceRef,
      runner: 'pi:pi',
      triggerKind: TaskTriggerKind.INTERVAL,
      intervalSeconds: 3600,
      authBinding,
      notifyAgentId: 'superagent',
    }, baseContext);

    const { run } = await taskService.runNow(task.id, baseContext);
    await notifyAttempted;
    // Allow background microtask chain to settle.
    await new Promise((resolve) => setTimeout(resolve, 25));

    const persisted = await store.loadRun(run.id, baseContext);
    expect(persisted.status).toBe(RunStatus.COMPLETED);
    expect(onRunFinished).toHaveBeenCalledTimes(1);
  });
});
