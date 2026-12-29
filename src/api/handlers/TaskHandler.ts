import { getTaskResumeStage, getTaskResumeErrorType, getTaskResumeFailure, withTaskResumeStage } from '../tasks/TaskResumeDiagnostics';
import { projectTaskRunFailureDiagnostic } from '../tasks/TaskRunFailureDiagnostic';
import type { ServerResponse } from 'node:http';
import type { ApiServer, RouteHandler } from '../ApiServer';
import type { AuthenticatedRequest } from '../middleware/AuthMiddleware';
import type { StoreContext } from '../chatkit/store';
import type { TaskService } from '../tasks/TaskService';
import type { TaskAgentBinding } from '../tasks/TaskAgentBinding';
import { taskExecutionDevice, type TaskRecordData } from '../tasks/store';
import type { ManualTaskRunInvocation, MaterializedTaskRun } from '../tasks/TaskMaterializer';
import type { AgentRole } from '../runs/AgentRuntimeTypes';
import type { RunRecordData, RunStore } from '../runs/store';
import type { RunLiveStepBuffer } from '../runs/RunLiveStepBuffer';
import { cancelRun } from '../runs/RunCancellation';
import { scheduledLocalRunIdentity } from '../runs/ScheduledLocalRun';
import {
  parseRunnerReference,
  type AcpConcurrencySnapshot,
  type DeviceTaskExecutors,
} from '../runs/AgentRuntimeTypes';
import {
  MAX_CONCURRENT_ACP_RUNS_LIMIT,
  MIN_CONCURRENT_ACP_RUNS,
} from '../runs/LocalAcpRunDevice';
import { sendPodAccessFailure } from './PodAccessFailureResponse';
import type { LocalTaskEventInput, TaskEventReference } from '../tasks/LocalTaskEventStore';

export interface TaskHandlerOptions {
  taskService: TaskService<StoreContext>;
  runStore: RunStore<StoreContext>;
  liveStepBuffer?: RunLiveStepBuffer;
  listTaskExecutors?(context: StoreContext): Promise<DeviceTaskExecutors | undefined>;
  setTaskConcurrency?(maxConcurrentRuns: number | null, context: StoreContext): Promise<AcpConcurrencySnapshot>;
  resolveDeviceTaskCreation?(context: StoreContext, deviceId: string): Promise<{
    service: TaskService<StoreContext>; context: StoreContext; binding: TaskAgentBinding;
  } | undefined>;
  submitDeviceEvent?(input: LocalTaskEventInput, context: StoreContext): Promise<{
    event: TaskEventReference; delivery: 'pending' | 'accepted';
  }>;
  resolveExecutionContext?: (task: TaskRecordData, caller: StoreContext) => Promise<StoreContext | undefined>;
  /**
   * Manual start of a Task already assigned to this installation's own device.
   *
   * Called only when the caller explicitly names a Pod. `undefined` keeps the
   * regular unassigned/legacy route; once an admitted Task is assigned, its
   * rejection must surface instead of falling through to that route.
   */
  runAssignedTask?(
    caller: StoreContext, taskId: string, invocation?: ManualTaskRunInvocation,
  ): Promise<MaterializedTaskRun | undefined>;
}

/** UI reads durable Pod projections; the scheduler is never a query backend. */
export function registerTaskRoutes(server: ApiServer, options: TaskHandlerOptions): void {
  const guarded = (handler: (request: AuthenticatedRequest, context: StoreContext, owner: string) => Promise<unknown>, resume = false): RouteHandler =>
    async (request, response) => {
      if (request.auth?.type !== 'solid') { send(response, 401, { error: 'Authentication required' }); return; }
      try {
        send(response, 200, await handler(request, { userId: request.auth.webId, auth: request.auth }, request.auth.webId));
      } catch (error) {
        if (sendPodAccessFailure(response, error)) return;
        send(response, 400, { error: error instanceof Error ? error.message : 'Task request failed', ...(resume ? { taskResumeStage: getTaskResumeStage(error) ?? 'route_request', taskResumeErrorType: getTaskResumeErrorType(error), taskResumeFailure: getTaskResumeFailure(error) } : {}) });
      }
    };
  const idOf = (request: AuthenticatedRequest): string => {
    const id = new URL(request.url ?? '', 'http://localhost').searchParams.get('id');
    if (!id) throw new Error('Resource id is required');
    return id;
  };
  const listExecutors = options.listTaskExecutors;
  if (listExecutors) server.get('/api/tasks/execution', guarded(async (request, context) => {
    if (request.auth?.type !== 'solid' || !request.auth.requestedPodUrl) throw new Error('Select the exact Pod for this device');
    return { execution: await listExecutors(context) };
  }));
  const setTaskConcurrency = options.setTaskConcurrency;
  if (setTaskConcurrency) server.patch('/api/tasks/execution/concurrency', guarded(async (request, context) => {
    if (request.auth?.type !== 'solid' || !request.auth.requestedPodUrl) throw new Error('Select the exact Pod for this device');
    const input = await body(request);
    if (!Object.prototype.hasOwnProperty.call(input, 'maxConcurrentRuns')) {
      throw new Error(`maxConcurrentRuns must be an integer between ${MIN_CONCURRENT_ACP_RUNS} and ${MAX_CONCURRENT_ACP_RUNS_LIMIT} or null`);
    }
    const raw = input.maxConcurrentRuns;
    if (
      raw !== null &&
      (typeof raw !== 'number' || !Number.isInteger(raw) || raw < MIN_CONCURRENT_ACP_RUNS || raw > MAX_CONCURRENT_ACP_RUNS_LIMIT)
    ) {
      throw new Error(`maxConcurrentRuns must be an integer between ${MIN_CONCURRENT_ACP_RUNS} and ${MAX_CONCURRENT_ACP_RUNS_LIMIT} or null`);
    }
    return { concurrency: await setTaskConcurrency(raw, context) };
  }));
  server.get('/api/tasks', guarded(async (_request, context, owner) => {
    const [tasks, waiting] = await Promise.all([
      options.taskService.listTasks(context), options.runStore.listRuns({ status: 'waiting_input' }, context),
    ]);
    const execution = await options.listTaskExecutors?.(context).catch(() => undefined);
    const waitingTasks = new Set(waiting.map(run => run.task));
    return {
      tasks: tasks.map(task => ({ ...projectTask(task), iri: task.id, waiting: waitingTasks.has(task.id) })),
      ...(execution && { execution }),
      capabilities: {
        createAi: advertisesScheduledCreation(execution, Boolean(options.resolveDeviceTaskCreation)),
        resumeStep: false, handoff: false, approve: true,
      },
    };
  }));
  server.post('/api/tasks', guarded(async (request, context, owner) => {
    const input = await body(request);
    const prompt = requiredString(input.prompt, 'Instruction');
    const workspace = requiredString(input.workspace, 'Workspace');
    if (['specEtag', 'specRevision', 'acknowledgedSpecEtag', 'acknowledgedSpecRevision'].some(key => key in input)) {
      throw new Error('Task creation cannot supply execution specification versions');
    }
    if (input.kind === 'todo') {
      if (input.specification !== undefined) throw new Error('Specification tracking requires a selected Pi execution task');
      return { task: projectTask(await options.taskService.createTodo({
        prompt, workspace, assignedTo: owner,
        dueAt: optionalTimestamp(input.dueAt),
        notes: optionalString(input.notes), priority: optionalString(input.priority), source: optionalUri(input.source),
      }, context)) };
    }
    if (input.kind !== 'cron' && input.kind !== 'interval' && input.kind !== 'event') throw new Error('Choose cron, interval or event');
    const selected = optionalString(input.runner);
    const runner = parseRunnerReference(selected);
    const deviceId = optionalString(input.deviceId);
    // Every new scheduled AI task names both its parsed runner and the exact
    // installed execution device, including Pi. A persisted unbound Task stays
    // readable, manually runnable and resumable, but no new one is admitted by
    // inferring a device from the workspace or the caller's Pod URL.
    if (!runner || deviceId === undefined || !deviceId.trim()) {
      throw new Error('请先为该任务绑定已验证的执行器');
    }
    const resolveDeviceTaskCreation = options.resolveDeviceTaskCreation;
    if (!resolveDeviceTaskCreation) throw new Error('代理执行身份待接入');
    // The selected device owns the assignment and its authorization. A caller
    // grant is never a fallback for a device that did not resolve.
    const device = await resolveDeviceTaskCreation(context, deviceId);
    const binding = device?.binding;
    if (!device || !binding) throw new Error('代理执行凭据尚未授权');
    if (binding.assignedTo === owner) throw new Error('AI tasks must be assigned to the agent');
    if (binding.authBinding.webId !== owner) throw new Error('Task credential belongs to another Pod owner');
    const title = optionalString(input.title)?.trim() || prompt;
    const agentId = optionalString(input.agentId)?.trim() || undefined;
    const agentRole = optionalAgentRole(input.agentRole);
    const model = optionalString(input.model)?.trim() || undefined;
    const result = await device.service.createTask({
      prompt, title, workspace, ...binding, triggerKind: input.kind, source: optionalUri(input.source),
      runner: `${runner.protocol}:${runner.type}`,
      executionDeviceId: deviceId,
      specification: input.specification === undefined ? undefined : requiredString(input.specification, 'Specification'),
      cron: optionalString(input.cron), intervalSeconds: optionalTimestamp(input.intervalSeconds),
      eventName: optionalString(input.eventName),
      ...(agentId ? { agentId } : {}),
      ...(agentRole ? { agentRole } : {}),
      ...(model ? { metadata: { model } } : {}),
    }, device.context);
    return { task: projectTask(result.task) };
  }));
  server.patch('/api/tasks', guarded(async (request, context, owner) => {
    const input = await body(request);
    if (['specification', 'specEtag', 'specRevision', 'acknowledgedSpecEtag', 'acknowledgedSpecRevision'].some(key => key in input)) {
      throw new Error('Task updates cannot change the specification binding or execution versions');
    }
    if (input.completed !== undefined && typeof input.completed !== 'boolean') throw new Error('completed must be boolean');
    return { task: projectTask(await options.taskService.updateTodo(idOf(request), owner, {
      completed: input.completed as boolean | undefined,
      dueAt: input.dueAt === null ? null : optionalTimestamp(input.dueAt),
      notes: optionalString(input.notes), priority: optionalString(input.priority),
    }, context)) };
  }));
  server.post('/api/tasks/execution/attach', guarded(async (request, context, owner) => {
    if (request.auth?.type !== 'solid' || !request.auth.requestedPodUrl) throw new Error('Select the exact Pod for this device');
    const input = await body(request);
    const deviceId = requiredString(input.deviceId, 'Execution device');
    const expectedUpdatedAt = optionalTimestamp(input.expectedUpdatedAt);
    if (expectedUpdatedAt === undefined || !Number.isSafeInteger(expectedUpdatedAt) || expectedUpdatedAt <= 0) {
      throw new Error('Exact Task revision is required');
    }
    const device = await options.resolveDeviceTaskCreation?.(context, deviceId);
    if (!device || device.binding.authBinding.webId !== owner) throw new Error('Selected device is not authorized');
    return { task: projectTask(await device.service.attachRecurringTaskExecution({
      taskId: idOf(request), deviceId, expectedUpdatedAt, authBinding: device.binding.authBinding,
    }, device.context)) };
  }));
  server.post('/api/tasks/pause', guarded(async (request, context) => {
    const input = await body(request);
    if (typeof input.paused !== 'boolean') throw new Error('paused must be boolean');
    return { task: projectTask(await options.taskService.setSchedulePaused(idOf(request), input.paused, context)) };
  }));
  const submitDeviceEvent = options.submitDeviceEvent;
  if (submitDeviceEvent) server.post('/api/tasks/events', guarded(async (request, context) => {
    const input = await body(request);
    const payload = input.payload;
    if (payload !== undefined && (!payload || typeof payload !== 'object' || Array.isArray(payload))) {
      throw new Error('Device task event payload must be a JSON object');
    }
    return submitDeviceEvent({
      id: requiredString(input.requestId, 'Event request id'),
      at: optionalTimestamp(input.occurredAt) ?? -1,
      eventName: requiredString(input.eventName, 'Event name'),
      payload: payload as Record<string, unknown> | undefined,
    }, context);
  }));
  server.post('/api/tasks/run', guarded(async (request, context) => {
    const input = await body(request, true);
    const invocationId = optionalString(input.requestId);
    const requestedAt = optionalTimestamp(input.requestedAt);
    if ((invocationId === undefined) !== (requestedAt === undefined) ||
        (requestedAt !== undefined && (!Number.isSafeInteger(requestedAt) || !invocationId?.trim()))) {
      throw new Error('运行请求标识或时间不完整');
    }
    if (input.requireDeviceBound !== undefined && typeof input.requireDeviceBound !== 'boolean') {
      throw new Error('Expected a boolean device-bound start requirement');
    }
    const requireDeviceBound = input.requireDeviceBound === true;
    if (requireDeviceBound && (invocationId === undefined || requestedAt === undefined ||
        request.auth?.type !== 'solid' || !request.auth.requestedPodUrl)) {
      throw new Error('Protected manual start requires the exact Pod and invocation');
    }
    const invocation: ManualTaskRunInvocation | undefined = invocationId !== undefined && requestedAt !== undefined
      ? { id: invocationId, at: requestedAt, ...(requireDeviceBound && { requireDeviceBound: true as const }) }
      : undefined;
    const taskId = idOf(request);
    // A caller that explicitly selects a Pod may be the installation this Task
    // is assigned to. Only the server-owned device admission can establish that;
    // a Task with an execution device is never resolved through the caller body
    // or the deployment store.
    if (options.runAssignedTask && request.auth?.type === 'solid' && request.auth.requestedPodUrl) {
      const assigned = await options.runAssignedTask(context, taskId, invocation);
      if (assigned) return projectManualStart(assigned, taskId, invocation);
    }
    const task = await options.taskService.loadTask(taskId, context);
    if (requireDeviceBound && (task.id !== taskId || !taskExecutionDevice(task))) {
      throw new Error('Protected manual start requires an exact device-bound Task');
    }
    const execution = await options.resolveExecutionContext?.(task, context);
    if (!execution) throw new Error('代理执行凭据待接入或已失效');
    // Re-read under the execution context: resolving the identity above may have changed the Task
    // (for example a pause), and the run must materialize from the freshest persisted state.
    const result = await options.taskService.runNow(task.id, execution, invocation);
    return projectManualStart(result, taskId, invocation);
  }));
  server.get('/api/tasks/runs', guarded(async (request, context, owner) => {
    const task = await options.taskService.loadTask(idOf(request), context);
    return { runs: (await options.runStore.listRuns({ task: task.id }, context)).map(projectRun) };
  }));
  server.post('/api/tasks/resume', guarded(async (request, context, owner) => {
    const { approval, target } = await withTaskResumeStage('route_validation', async () => {
      const input = await body(request);
      return { approval: requiredString(input.approval, 'Approval'), target: idOf(request) };
    });
    const run = await withTaskResumeStage('route_run_read', async () => {
      const run = (await options.runStore.listRuns({}, context)).find(item => item.id === target)
        ?? (target.startsWith('https://') || target.startsWith('http://') ? undefined : await options.runStore.loadRun(target, context));
      if (!run) throw new Error('Run not found');
      return run;
    });
    const result = await options.taskService.resumeApprovedRun({ runId: run.id, approval, owner }, context, options.resolveExecutionContext);
    return { ...result, run: projectRun(result.run) };
  }, true));
  server.get('/api/tasks/selection', guarded(async (request, context, owner) => {
    const target = idOf(request);
    const runs = await options.runStore.listRuns({}, context);
    const run = runs.find(item => item.id === target);
    if (!run) throw new Error('Run not found');
    const tasks = await options.taskService.listTasks(context);
    const task = tasks.find(item => item.id === run.task);
    if (!task) throw new Error('Task not found for this run');
    return { taskId: task.id, run: projectRun(run) };
  }));
  server.get('/api/tasks/steps', guarded(async (request, context, owner) => {
    const runId = idOf(request);
    const steps = options.liveStepBuffer?.get(runId, owner)
      ?? await options.runStore.loadRunSteps(runId, context);
    return {
      steps: steps.map(step => ({
        id: step.id, type: step.type, message: step.message, createdAt: step.createdAt,
      })),
    };
  }));
  server.post('/api/tasks/stop', guarded(async (request, context, owner) => {
    const run = await cancelRun({
      store: options.runStore, runId: idOf(request), context,
      resourceIri: run => run.id,
    });
    return { run: projectRun(run) };
  }));
}

/**
 * Whether this exact scoped device catalogue can actually admit a scheduled AI Task.
 *
 * The listed catalogue is the same server-owned execution catalogue that the
 * creation route resolves the selected device through; a prior caller grant is
 * never a creation authority. A device qualifies only through an eligible Pi
 * workspace or an eligible ACP assignment, and only while the creation route
 * itself exists. Missing, malformed or failed catalogues stay closed.
 */
function advertisesScheduledCreation(
  execution: DeviceTaskExecutors | undefined, creationRoute: boolean,
): boolean {
  if (!execution?.deviceId?.trim()) return false;
  const pi = typeof execution.piWorkspace === 'string' && execution.piWorkspace.length > 0 &&
    execution.acceptsManagedSchedules === true;
  const executors = Array.isArray(execution.executors) ? execution.executors : [];
  const approvedRunners = new Set(executors.flatMap(executor =>
    typeof executor?.runner === 'string' ? [executor.runner] : []));
  const workspaces = Array.isArray(execution.workspaces) ? execution.workspaces : [];
  const acp = execution.acceptsTaskAssignments === true &&
    workspaces.some(workspace => typeof workspace?.runner === 'string' && approvedRunners.has(workspace.runner));
  return creationRoute && (pi || acp);
}

function projectManualStart(result: MaterializedTaskRun, taskId: string, invocation?: ManualTaskRunInvocation) {
  const { task, run } = result;
  const response = { task: projectTask(task), run: projectRun(run) };
  if (!invocation?.requireDeviceBound) return response;
  const deviceId = taskExecutionDevice(task);
  if (!deviceId || task.id !== taskId || run.task !== taskId || run.createdAt !== invocation.at) {
    throw new Error('Protected manual start did not return the exact device-bound Task and Run');
  }
  const expected = scheduledLocalRunIdentity({ kind: 'scheduled-task', schedule: 'manual', taskId,
    targetDeviceId: deviceId, invocationId: invocation.id, scheduledFor: invocation.at });
  if (run.id !== expected.runId) throw new Error('Protected manual start returned a different invocation');
  return { ...response, deviceInvocation: { taskId, runId: run.id, deviceId,
    requestId: invocation.id, requestedAt: invocation.at } };
}

export function projectTask(task: TaskRecordData) {
  const agentId = typeof task.metadata?.agentId === 'string' && task.metadata.agentId.trim().length > 0
    ? task.metadata.agentId.trim()
    : undefined;
  const agentRole = task.metadata?.agentRole === 'superagent' || task.metadata?.agentRole === 'worker'
    ? task.metadata.agentRole
    : undefined;
  return {
    id: task.id, title: task.title, instruction: task.prompt, assignedTo: task.assignedTo,
    ...(agentId ? { agentId } : {}),
    ...(agentRole ? { agentRole } : {}),
    ...(task.specification !== undefined && { specification: task.specification }),
    source: task.source, status: task.status, dueAt: task.dueAt, completedAt: task.completedAt,
    notes: task.notes, priority: task.priority, createdAt: task.createdAt, updatedAt: task.updatedAt,
    ...(task.authBinding ? {
      runner: task.runner || undefined,
      deviceId: taskExecutionDevice(task),
    } : {}),
    schedule: task.authBinding ? {
      kind: task.triggerKind, cron: task.cron, intervalSeconds: task.intervalSeconds,
      eventName: task.eventName, nextRunAt: task.nextRunAt, paused: task.status === 'blocked',
    } : undefined,
  };
}
function projectRun(run: RunRecordData) {
  const waitingTool = run.metadata?.waitingTool as { requestId?: string } | undefined;
  return { id: run.id, thread: run.thread, runner: run.runner, status: run.status, deliveryState: run.deliveryState, error: run.error, createdAt: run.createdAt,
    failureDiagnostic: projectTaskRunFailureDiagnostic(run.metadata?.failureDiagnostic, run.status),
    waitingToolCallId: waitingTool?.requestId,
    completedAt: run.completedAt, cancelRequestedAt: run.cancelRequestedAt };
}
function requiredString(value: unknown, label: string): string {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`${label} is required`);
  return value.trim();
}
function optionalString(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') throw new Error('Expected text');
  return value;
}
function optionalAgentRole(value: unknown): AgentRole | undefined {
  const text = optionalString(value)?.trim();
  if (!text) return undefined;
  if (text !== 'superagent' && text !== 'worker') throw new Error('agentRole must be superagent or worker');
  return text;
}
function optionalUri(value: unknown): string | undefined {
  const text = optionalString(value);
  if (text !== undefined && !/^https?:\/\//.test(text)) throw new Error('Source must be an HTTP resource IRI');
  return text;
}
function optionalTimestamp(value: unknown): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) throw new Error('Expected a positive number');
  return value;
}
async function body(request: AuthenticatedRequest, allowEmpty = false): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = []; let bytes = 0;
  for await (const chunk of request) {
    const buffer = Buffer.from(chunk); bytes += buffer.length;
    if (bytes > 64 * 1024) throw new Error('Request is too large');
    chunks.push(buffer);
  }
  if (allowEmpty && bytes === 0) return {};
  const value: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Expected a JSON object');
  return value as Record<string, unknown>;
}
function send(response: ServerResponse, status: number, value: unknown): void {
  response.writeHead(status, { 'Content-Type': 'application/json' }); response.end(JSON.stringify(value));
}
