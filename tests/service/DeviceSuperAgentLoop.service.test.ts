import { Readable } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import type { ApiServer } from '../../src/api/ApiServer';
import { InMemoryStore, type CreateReviewReportInput, type ReportRecordData, type StoreContext } from '../../src/api/chatkit/store';
import { registerPodInvocationProxyRoutes } from '../../src/api/handlers/PodInvocationProxyHandler';
import type { TerminalRunStatus } from '../../src/api/runs/RunExecutionBackend';
import { buildRunFinishedEvent } from '../../src/api/runs/RunFinishedEvent';
import { scheduledLocalRunIdentity, type ScheduledLocalRunReference } from '../../src/api/runs/ScheduledLocalRun';
import {
  applySupervisorControl, SUPERVISOR_CONTROL_RELATIVE_PATH, SUPERVISOR_REVIEWER_RELATIVE_PATH, type SupervisorControlInput, type SupervisorControlResult,
} from '../../src/api/runs/SuperAgentControl';
import { SuperAgentHost } from '../../src/api/runs/SuperAgentHost';
import type { RunRecordData } from '../../src/api/runs/store';
import type { TaskAuthBindingSnapshot } from '../../src/api/tasks/TaskAuthBinding';
import { TaskService } from '../../src/api/tasks/TaskService';
import { taskExecutionDevice, type TaskRecordData } from '../../src/api/tasks/store';
import { buildReportSubmitSparqlUpdate } from '../../src/cli/commands/report';
import { buildTaskCancelSparqlUpdate, buildTaskDispatchSparqlUpdate } from '../../src/cli/commands/task';

const pod = 'https://pod.example/';
const webId = `${pod}profile/card#me`;
const context: StoreContext = { userId: webId, auth: { type: 'solid', webId } };
const authBinding: TaskAuthBindingSnapshot = {
  kind: 'solid-client-credentials', id: 'grant', clientId: 'client', webId, status: 'active', createdAt: 100,
};
const workspace = 'file:///workspace';
const deviceId = 'mini';
const runner = 'acp:dsh';

/** The control record of the Pod, held in memory around the real state machine. */
class ControlledStore extends InMemoryStore<StoreContext> {
  private readonly control = new Map<string, string>();
  private readonly reviewReports = new Map<string, Promise<ReportRecordData>>();

  public async createReviewReportIfAbsent(context: StoreContext, input: CreateReviewReportInput): Promise<ReportRecordData> {
    const key = JSON.stringify([context.userId, input.id]);
    let pending = this.reviewReports.get(key);
    if (!pending) {
      pending = this.saveReport(context, input).then(report => ({
        ...report, reviewerRun: input.reviewerRun, evidenceDigest: input.evidenceDigest,
      }));
      this.reviewReports.set(key, pending);
    }
    return pending;
  }

  /** Like the Pod store, every Task read accepts the exact IRI as well as the base-relative id. */
  public override async loadTask(taskId: string, context: StoreContext): Promise<TaskRecordData> {
    return super.loadTask(taskId.replace(`${pod}.data/task/`, ''), context);
  }

  public async applySuperAgentControl(input: SupervisorControlInput): Promise<SupervisorControlResult> {
    const key = JSON.stringify([input.taskId.replace(`${pod}.data/task/`, ''), input.threadId]);
    const { result, next } = applySupervisorControl(this.control.get(key), input.operation);
    if (next) this.control.set(key, JSON.stringify(next));
    return result;
  }
}

interface Actor { agentRole: 'superagent' | 'worker'; agentId: string; run: RunRecordData; threadId?: string }

function harness() {
  const store = new ControlledStore();
  // A device projects its accepted Run without metadata, exactly as PodChatKitStore does.
  const deliver = vi.fn(async (reference: Readonly<ScheduledLocalRunReference>) => {
    const identity = scheduledLocalRunIdentity(reference);
    const task = await store.loadTask(reference.taskId, context);
    if (!await store.loadRun(identity.runId, context).catch(() => undefined)) {
      await store.saveRun({
        id: identity.runId, task: task.id, thread: task.thread!, workspace: task.workspace, runner: task.runner, status: 'running',
        executionDeviceId: deviceId, executionAttemptId: 'attempt', deliveryState: 'accepted',
        createdAt: reference.scheduledFor, updatedAt: reference.scheduledFor,
      }, context);
    }
    return {
      ...identity, targetDeviceId: deviceId, attemptId: 'attempt',
      projection: { thread: task.thread!, workspace: task.workspace, runner: task.runner, createdAt: reference.scheduledFor },
    };
  });
  const taskService = new TaskService<StoreContext>({
    store, executeRuns: true, bindExecutionDevice: async () => true,
    resolveScheduledDevice: async task => taskExecutionDevice(task) === deviceId ? { deviceId, deliver } : undefined,
  });
  const host = new SuperAgentHost<StoreContext>({ store, taskService, resolveTaskContext: async () => context } as never);

  let handle!: (request: unknown, response: unknown) => Promise<void>;
  registerPodInvocationProxyRoutes({
    all: (_path: string, handler: typeof handle) => { handle = handler; },
  } as unknown as ApiServer, {
    superAgentHost: host, store, podBaseUrlResolver: async () => pod,
    podAccess: { getPodFetch: async () => fetch } as never,
  });

  const call = async (actor: Actor, method: string, url: string, body: string, contentType: string) => {
    const request = Object.assign(Readable.from([Buffer.from(body)]), {
      method, url, headers: { 'content-type': contentType },
      auth: {
        type: 'solid', webId, authorizedPodUrl: pod, internalInvocation: true, scopes: actor.agentRole === 'worker' ? ['inference:write'] : ['orchestrate:tasks', 'sparql:read'],
        actor: {
          agentRole: actor.agentRole, agentId: actor.agentId, runId: actor.run.id,
          threadId: actor.threadId ?? actor.run.thread, taskId: actor.run.task,
        },
      },
    });
    let payload = '';
    const response = {
      statusCode: 200, headersSent: false, setHeader() { return this; }, writeHead(status: number) { this.statusCode = status; return this; },
      end(chunk?: string | Buffer) { payload = String(chunk ?? ''); },
    };
    await handle(request, response);
    return { status: response.statusCode, body: JSON.parse(payload) };
  };

  const create = async (agentRole: 'superagent' | 'worker', agentId?: string, extra: Record<string, unknown> = {}) => {
    const { task, run } = await taskService.createTask({
      prompt: 'work', workspace, runner, executionDeviceId: deviceId, triggerKind: 'once', agentRole, agentId, authBinding, ...extra,
    }, context);
    return { task, run: await store.loadRun(run!.id, context) };
  };
  const finish = async (run: RunRecordData, status: TerminalRunStatus, taskStatus: string = status) => {
    const finished = { ...run, status, updatedAt: run.createdAt + 1, completedAt: run.createdAt + 1 };
    await store.saveRun(finished, context);
    const task = await store.loadTask(run.task!, context);
    await store.saveTask({ ...task, status: taskStatus } as never, context);
    return host.handleRunFinished(buildRunFinishedEvent({ run: finished, status, taskMetadata: task.metadata, context }), context);
  };
  const dispatch = (actor: Actor, extra: object = {}) => call(actor, 'PATCH', '/.data/task/index.ttl', buildTaskDispatchSparqlUpdate({
    workKey: 'fix', instruction: 'Fix it', targetAgentId: 'coder', runner, executionDeviceId: deviceId, ...extra,
  }), 'application/sparql-update');
  const report = (actor: Actor, extra: { taskId: string; runId?: string; reviewerRunId?: string; evidenceIds?: string[]; verdict?: 'approved' | 'rejected' | 'change_requested' }) => call(
    actor, 'PATCH', '/.data/reports/2026/12/20/reports.ttl', buildReportSubmitSparqlUpdate({
      taskId: extra.taskId, runId: extra.runId, reviewerRunId: extra.reviewerRunId, evidenceIds: extra.evidenceIds, verdict: extra.verdict ?? 'change_requested', summary: 'Reviewed the Worker result',
    }), 'application/sparql-update',
  );
  const cancel = (actor: Actor, taskId: string) => call(
    actor, 'PATCH', '/.data/task/index.ttl', buildTaskCancelSparqlUpdate({ taskId, reason: 'Cancelled by review' }),
    'application/sparql-update',
  );
  return {
    store, taskService, host, deliver, create, finish,
    control: (actor: Actor, body: object) => call(actor, 'POST', `/${SUPERVISOR_CONTROL_RELATIVE_PATH}`, JSON.stringify(body), 'application/json'),
    reviewerControl: (actor: Actor, body: object) => call(
      actor, 'POST', `/${SUPERVISOR_REVIEWER_RELATIVE_PATH}`, JSON.stringify(body), 'application/json',
    ),
    dispatch,
    report,
    cancel,
  };
}

describe('a SuperAgent Run on a local ACP device', () => {
  it.each(['superagent', 'dsh-lead'])('claims as %s, places a Worker on its device and is woken once when it ends', async agentId => {
    const { store, create, control, dispatch, finish } = harness();
    const { task: parent, run } = await create('superagent', agentId, {
      prompt: 'Coordinate the MVP workers',
      metadata: { model: 'lead-model' },
    });
    expect(run.metadata).toBeUndefined();
    const lead: Actor = { agentRole: 'superagent', agentId, run };

    expect(await dispatch(lead)).toMatchObject({ status: 409, body: { error: { code: 'STALE_SUPERVISOR' } } });
    expect(await control(lead, { operation: 'claim' })).toMatchObject({ status: 200, body: { status: 'current' } });

    const dispatched = await dispatch(lead, { instruction: 'Fix the bug' });
    expect(dispatched.status).toBeLessThan(300);
    const worker = await store.loadRun(dispatched.body.runId, context);
    const workerTask = await store.loadTask(worker.task!, context);
    expect(taskExecutionDevice(workerTask)).toBe(deviceId);
    expect(workerTask.metadata).toMatchObject({ agentRole: 'worker', notifyAgentId: agentId });

    const first = await finish(worker, 'completed');
    expect(first.woken).toBe(true);
    const again = await finish(worker, 'completed');
    expect(again).toMatchObject({ woken: true, wakeTaskId: first.wakeTaskId });

    const tasks = await store.listTasks({}, context);
    expect(tasks).toHaveLength(3);
    const review = tasks.find(task => ![parent.id, workerTask.id].includes(task.id))!;
    expect(taskExecutionDevice(review)).toBe(deviceId);
    expect(review).toMatchObject({ runner, metadata: { agentRole: 'superagent', agentId, model: 'lead-model' } });
    expect(review.prompt).toContain(
      'Original request of your SuperAgent Task, for its goal and remaining steps (do not repeat steps that are already done):\nCoordinate the MVP workers',
    );
    expect(review.prompt).toContain('Instruction the Worker received:\nFix the bug');
    expect(await store.listRuns({ task: review.id }, context)).toHaveLength(1);

    // The woken Run is itself an eligible controller of its own Task.
    const [reviewRun] = await store.listRuns({ task: review.id }, context);
    expect(await control({ agentRole: 'superagent', agentId, run: reviewRun }, { operation: 'claim' })).toMatchObject({ status: 200 });
    // Its own completion must not wake anyone again.
    expect(await finish(reviewRun, 'completed')).toMatchObject({ woken: false });
    expect(await store.listTasks({}, context)).toHaveLength(3);
  });

  it('wakes for a failed Worker, and not for one that was cancelled', async () => {
    for (const [status, woken] of [['failed', true], ['cancelled', false]] as const) {
      const { create, control, dispatch, finish, store } = harness();
      const { run } = await create('superagent');
      const lead: Actor = { agentRole: 'superagent', agentId: 'superagent', run };
      await control(lead, { operation: 'claim' });
      const worker = await store.loadRun((await dispatch(lead)).body.runId, context);
      expect((await finish(worker, status)).woken, status).toBe(woken);
    }
  });

  it('retries instead of fixing the review in the wrong place when the parent cannot be read', async () => {
    const { create, control, dispatch, finish, store } = harness();
    const { task: parent, run } = await create('superagent');
    const lead: Actor = { agentRole: 'superagent', agentId: 'superagent', run };
    await control(lead, { operation: 'claim' });
    const worker = await store.loadRun((await dispatch(lead)).body.runId, context);
    const loadTask = store.loadTask.bind(store);
    const broken = vi.spyOn(store, 'loadTask').mockImplementation(async (id, ctx) => {
      if (id === parent.id) throw new Error('Pod unavailable');
      return loadTask(id, ctx);
    });
    await expect(finish(worker, 'completed')).rejects.toThrow('could not be read');
    broken.mockRestore();
    expect(await finish(worker, 'completed')).toMatchObject({ woken: true });
  });

  it('refuses every identity that the committed Task does not name', async () => {
    const { create, control, dispatch, store } = harness();
    const { run } = await create('superagent');
    const { run: foreign } = await create('superagent', 'other-lead');
    const { run: worker } = await create('worker', 'superagent', { parentTaskId: run.task });
    const lead: Actor = { agentRole: 'superagent', agentId: 'superagent', run };
    const refused = { status: 403 };

    // A Worker: its honest token, a forged SuperAgent token, and a role in the body.
    expect(await control({ agentRole: 'worker', agentId: 'superagent', run: worker }, { operation: 'claim' })).toMatchObject(refused);
    expect(await control({ agentRole: 'superagent', agentId: 'superagent', run: worker }, { operation: 'claim' })).toMatchObject(refused);
    expect(await control({ agentRole: 'superagent', agentId: 'superagent', run: worker },
      { operation: 'claim', agentRole: 'superagent', agentId: 'superagent' })).toMatchObject(refused);
    expect(await dispatch({ agentRole: 'superagent', agentId: 'superagent', run: worker })).toMatchObject(refused);
    // Another SuperAgent's Run, and this Run with another signed Thread.
    expect(await control({ ...lead, run: foreign }, { operation: 'claim' })).toMatchObject(refused);
    expect(await control({ ...lead, threadId: foreign.thread }, { operation: 'claim' })).toMatchObject(refused);
    // Handoff to a Worker or a foreign SuperAgent.
    expect(await control(lead, { operation: 'claim' })).toMatchObject({ status: 200 });
    for (const target of [worker, foreign]) {
      expect(await control(lead, { operation: 'handoff', targetRunId: target.id, operationId: 'op' })).toMatchObject(refused);
    }
    // A Worker can still never be dispatched as a SuperAgent.
    expect(await dispatch(lead, { targetAgentId: 'superagent' })).toMatchObject(refused);

    // A Run no device has accepted, a Run that names itself a Worker, and a Task without a role.
    const { run: pending } = await create('superagent');
    await store.saveRun({ ...pending, deliveryState: undefined }, context);
    expect(await control({ ...lead, run: pending }, { operation: 'claim' })).toMatchObject(refused);
    const { run: conflicting } = await create('superagent');
    await store.saveRun({ ...conflicting, metadata: { agentRole: 'worker', agentId: 'superagent' } }, context);
    expect(await control({ ...lead, run: conflicting }, { operation: 'claim' })).toMatchObject(refused);
    const { task, run: unnamed } = await create('superagent');
    const { agentRole: _role, ...metadata } = task.metadata!;
    await store.saveTask({ ...task, metadata }, context);
    expect(await control({ ...lead, run: unnamed }, { operation: 'claim' })).toMatchObject(refused);
  });
});

describe('repeated Task creation with one key', () => {
  const input = { prompt: 'review', workspace, runner, triggerKind: 'once' as const, authBinding, idempotencyKey: 'same' };

  it('returns the same Task and Run, and completes an interrupted delivery', async () => {
    const { taskService, store, deliver } = harness();
    deliver.mockRejectedValueOnce(new Error('Device is busy'));
    await expect(taskService.createTask({ ...input, executionDeviceId: deviceId, agentRole: 'superagent' }, context)).rejects.toThrow();
    const second = await taskService.createTask({ ...input, executionDeviceId: deviceId, agentRole: 'superagent' }, context);
    const third = await taskService.createTask({ ...input, executionDeviceId: deviceId, agentRole: 'superagent' }, context);
    expect(third.task.id).toBe(second.task.id);
    expect(third.run?.id).toBe(second.run?.id);
    expect(await store.listTasks({}, context)).toHaveLength(1);
    expect(await store.listRuns({}, context)).toHaveLength(1);
  });

  it('does not create anything while the Pod cannot be read', async () => {
    const { taskService, store } = harness();
    vi.spyOn(store, 'loadCommittedTask').mockRejectedValue(new Error('Pod unavailable'));
    await expect(taskService.createTask(input, context)).rejects.toThrow('Pod unavailable');
    expect(await store.listTasks({}, context)).toEqual([]);
  });
});

describe('a woken review', () => {
  const leadAgentId = 'superagent';
  const fullTaskIri = (task: TaskRecordData) =>
    `${pod}.data/task/index.ttl#${task.id.split('#').at(-1)}`;

  async function wokenReview() {
    const h = harness();
    const { task: parent, run } = await h.create('superagent', leadAgentId);
    const lead: Actor = { agentRole: 'superagent', agentId: leadAgentId, run };
    expect(await h.control(lead, { operation: 'claim' })).toMatchObject({ status: 200 });
    const dispatched = await h.dispatch(lead);
    expect(dispatched.status).toBeLessThan(300);
    const worker = await h.store.loadRun(dispatched.body.runId, context);
    const workerTask = await h.store.loadTask(worker.task!, context);
    const finished = await h.finish(worker, 'failed');
    expect(finished.woken).toBe(true);
    const [reviewRun] = await h.store.listRuns({ task: finished.wakeTaskId }, context);
    expect(reviewRun).toBeDefined();
    const reviewTask = await h.store.loadTask(reviewRun.task!, context);
    const review: Actor = { agentRole: 'superagent', agentId: leadAgentId, run: reviewRun };
    const dispatchedReviewer = await h.dispatch(lead, { workKey: 'independent-review', targetAgentId: 'independent-reviewer', notifyOnFinish: false });
    expect(dispatchedReviewer.status).toBe(201);
    const independentRun = await h.store.loadRun(dispatchedReviewer.body.runId, context);
    const independent: Actor = { agentRole: 'worker', agentId: 'independent-reviewer', run: independentRun };
    // Complete proof inputs ensure refusals exercise scope checks, not missing fields.
    const report: typeof h.report = async (actor, extra) => h.report(actor, {
      reviewerRunId: independentRun.id,
      evidenceIds: (await h.store.listEvidence(context, {
        runId: extra.runId?.replace(`${pod}.data/`, ''),
      })).map(row => row.id),
      ...extra,
    });
    return { ...h, report, parent, lead, worker, workerTask, reviewTask, reviewRun, review, independent };
  }

  it('lets the woken review read the result while only the parent controller finalizes independent review', async () => {
    for (const ids of [
      (worker: RunRecordData, workerTask: TaskRecordData) => ({ taskId: workerTask.id, runId: worker.id }),
      (worker: RunRecordData, workerTask: TaskRecordData) => ({
        taskId: fullTaskIri(workerTask), runId: `${pod}.data/${worker.id}`,
      }),
    ]) {
      const { store, control, reviewerControl, report, lead, worker, workerTask, review, independent } = await wokenReview();
      expect(await control(review, { operation: 'claim' })).toMatchObject({ status: 200 });
      expect(await control(review, { operation: 'worker-result', runId: worker.id })).toMatchObject({ status: 200 });
      const decision = { ...ids(worker, workerTask), verdict: 'change_requested' as const };
      expect(await report(review, decision)).toMatchObject({
        status: 409, body: { error: { code: 'REVIEW_CONFLICT', message: 'Review participants must belong to the current SuperAgent' } },
      });
      expect(await report(lead, decision)).toMatchObject({
        status: 409, body: { error: { code: 'REVIEW_CONFLICT', message: 'The independent opinion is missing, expired, or conflicts with this decision' } },
      });
      expect(await store.listReports(context)).toHaveLength(0);
      expect(await control(lead, { operation: 'grant-reviewer', reviewerRunId: independent.run.id, runId: worker.id }))
        .toMatchObject({ status: 200, body: { status: 'current' } });
      const inspected = await reviewerControl(independent, { operation: 'inspect', runId: worker.id });
      expect(inspected).toMatchObject({ status: 200, body: { evidenceIds: expect.any(Array) } });
      expect(inspected.body.evidenceIds.length).toBeGreaterThan(0);
      expect(await reviewerControl(independent, {
        operation: 'opinion', runId: worker.id, evidenceDigest: inspected.body.review.evidenceDigest,
        verdict: 'change_requested', summary: 'Confirmed the failed Worker evidence independently',
      })).toMatchObject({ status: 200, body: { review: { opinion: 'change_requested' } } });
      const submitted = await report(lead, decision);
      expect(submitted).toMatchObject({ status: 201, body: { runId: worker.id, verdict: 'change_requested' } });
      expect(await report(lead, decision)).toMatchObject({ status: 201, body: { reportId: submitted.body.reportId } });
      expect(await store.listReports(context)).toHaveLength(1);
    }
  });

  it('refuses independent review when the terminal Worker has no evidence', async () => {
    const { store, control, report, lead, worker, workerTask, independent } = await wokenReview();
    const missingEvidence = vi.spyOn(store, 'listEvidence').mockResolvedValue([]);
    const refused = {
      status: 409,
      body: { error: {
        code: 'REVIEW_CONFLICT',
        message: 'A terminal Run and complete, verifiable evidence are required for review',
      } },
    };
    expect(await control(lead, {
      operation: 'grant-reviewer', reviewerRunId: independent.run.id, runId: worker.id,
    })).toMatchObject(refused);
    expect(await report(lead, { taskId: workerTask.id, runId: worker.id })).toMatchObject(refused);
    expect(await store.listReports(context)).toHaveLength(0);
    missingEvidence.mockRestore();
  });

  it('refuses worker-result before the review claims control', async () => {
    const { control, worker, review } = await wokenReview();
    expect(await control(review, { operation: 'worker-result', runId: worker.id })).toMatchObject({ status: 409 });
  });

  it('requires current control and independent scope even after the woken review claims', async () => {
    const { store, control, report, worker, workerTask, review } = await wokenReview();
    const decision = { taskId: workerTask.id, runId: worker.id };
    expect(await report(review, decision)).toMatchObject({
      status: 409, body: { error: { code: 'REVIEW_CONFLICT', message: 'Only the current controller may submit a final review' } },
    });
    expect(await control(review, { operation: 'claim' })).toMatchObject({ status: 200 });
    expect(await report(review, decision)).toMatchObject({
      status: 409, body: { error: { code: 'REVIEW_CONFLICT', message: 'Review participants must belong to the current SuperAgent' } },
    });
    expect(await store.listReports(context)).toHaveLength(0);
  });

  it('refuses other Workers, reports and cancel after the review claims control', async () => {
    const h = await wokenReview();
    const { store, control, dispatch, report, cancel, lead, workerTask, review } = h;

    const secondDispatched = await dispatch(lead, { workKey: 'second-fix' });
    expect(secondDispatched.status).toBeLessThan(300);
    const secondWorker = await store.loadRun(secondDispatched.body.runId, context);
    const secondWorkerTask = await store.loadTask(secondWorker.task!, context);
    await h.finish(secondWorker, 'completed');

    const otherAgentId = 'other-superagent';
    const { run: otherRun } = await h.create('superagent', otherAgentId);
    const otherLead: Actor = { agentRole: 'superagent', agentId: otherAgentId, run: otherRun };
    expect(await control(otherLead, { operation: 'claim' })).toMatchObject({ status: 200 });
    const otherDispatched = await dispatch(otherLead);
    expect(otherDispatched.status).toBeLessThan(300);
    const otherWorker = await store.loadRun(otherDispatched.body.runId, context);
    const otherWorkerTask = await store.loadTask(otherWorker.task!, context);
    await h.finish(otherWorker, 'completed');

    expect(await control(review, { operation: 'claim' })).toMatchObject({ status: 200 });

    const refused = { status: 403 };
    expect(await control(review, { operation: 'worker-result', runId: secondWorker.id })).toMatchObject(refused);
    expect(await report(review, { taskId: secondWorkerTask.id, runId: secondWorker.id })).toMatchObject({
      status: 409, body: { error: { code: 'REVIEW_CONFLICT', message: 'Review participants must belong to the current SuperAgent' } },
    });
    expect(await report(review, { taskId: secondWorkerTask.id })).toMatchObject({
      status: 409, body: { error: { code: 'REVIEW_CONFLICT', message: 'Review requires the target and reviewer Runs, a summary and a consistent verdict' } },
    });
    expect(await control(review, { operation: 'worker-result', runId: otherWorker.id })).toMatchObject(refused);
    expect(await report(review, { taskId: otherWorkerTask.id, runId: otherWorker.id })).toMatchObject({
      status: 409, body: { error: { code: 'REVIEW_CONFLICT', message: 'Review participants must belong to the current SuperAgent' } },
    });
    expect(await report(review, { taskId: workerTask.id, runId: secondWorker.id })).toMatchObject({
      status: 404, body: { error: { code: 'TASK_NOT_FOUND', message: 'Task not found within the target Run scope' } },
    });
    expect(await cancel(review, workerTask.id)).toMatchObject(refused);
  });

  it('refuses a SuperAgent Task with the same parent and no reverseWake', async () => {
    const { create, control, report, reviewTask, worker, workerTask } = await wokenReview();
    expect(reviewTask.metadata?.parentTaskId).toBeDefined();
    const { run: siblingRun } = await create('superagent', leadAgentId, {
      parentTaskId: reviewTask.metadata!.parentTaskId,
    });
    const sibling: Actor = { agentRole: 'superagent', agentId: leadAgentId, run: siblingRun };
    expect(await control(sibling, { operation: 'claim' })).toMatchObject({ status: 200 });
    const refused = { status: 403 };
    expect(await control(sibling, { operation: 'worker-result', runId: worker.id })).toMatchObject(refused);
    expect(await report(sibling, { taskId: workerTask.id, runId: worker.id })).toMatchObject({
      status: 409, body: { error: { code: 'REVIEW_CONFLICT', message: 'Review participants must belong to the current SuperAgent' } },
    });
  });

  it('refuses when reverseWake is changed to name another SuperAgent Worker', async () => {
    const h = await wokenReview();
    const { store, create, control, dispatch, report, reviewTask, review } = h;
    const otherAgentId = 'other-superagent';
    const { run: otherRun } = await create('superagent', otherAgentId);
    const otherLead: Actor = { agentRole: 'superagent', agentId: otherAgentId, run: otherRun };
    expect(await control(otherLead, { operation: 'claim' })).toMatchObject({ status: 200 });
    const dispatched = await dispatch(otherLead);
    expect(dispatched.status).toBeLessThan(300);
    const otherWorker = await store.loadRun(dispatched.body.runId, context);
    const otherWorkerTask = await store.loadTask(otherWorker.task!, context);
    await h.finish(otherWorker, 'completed');

    expect(await control(review, { operation: 'claim' })).toMatchObject({ status: 200 });
    const reverseWake = reviewTask.metadata?.reverseWake as Record<string, unknown> | undefined;
    expect(reverseWake).toBeDefined();
    await store.saveTask({
      ...reviewTask,
      metadata: {
        ...reviewTask.metadata,
        reverseWake: { ...reverseWake, sourceTaskId: otherWorkerTask.id, sourceRunId: otherWorker.id },
      },
    }, context);

    const refused = { status: 403 };
    expect(await control(review, { operation: 'worker-result', runId: otherWorker.id })).toMatchObject(refused);
    expect(await report(review, { taskId: otherWorkerTask.id, runId: otherWorker.id })).toMatchObject({
      status: 409, body: { error: { code: 'REVIEW_CONFLICT', message: 'Review participants must belong to the current SuperAgent' } },
    });
  });
});
