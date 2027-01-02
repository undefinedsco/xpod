import { Parser, type Quad } from 'n3';
import type { StoreContext } from '../chatkit/store';
import { generateId, nowTimestamp } from '../chatkit/types';
import { TaskStatus, TaskTriggerKind } from '../tasks/schema';
import { generateTaskResourceId, type TaskRecordData, type TaskStore } from '../tasks/store';
import { podAssistantTool, type PodAssistantAccess } from './PodAssistant';
import type { PiCustomToolDefinition } from './RunExecutionBackend';

const WORKERS = '.data/worker/';
const TASKS = '.data/task/index.ttl';
const UDFS = 'https://undefineds.co/ns#';
const DCTERMS = 'http://purl.org/dc/terms/';
const LDP_CONTAINS = 'http://www.w3.org/ns/ldp#contains';
/** A running worker announces itself again every five minutes. */
const SEEN_WITHIN_MS = 15 * 60_000;
const LISTED_TASKS = 20;
const NOTE_CHARS = 600;
const RESULT_CHARS = 8_000;
const ENDED = new Set<string>([ 'completed', 'failed', 'cancelled', 'archived' ]);

export const ASSISTANT_TASK_TOOL_NAMES = [ 'list_devices', 'dispatch_task', 'list_tasks', 'get_task_result', 'stop_task' ] as const;

/** One directory and executor a machine of the owner takes tasks for. */
interface Target { deviceId: string; label?: string; workspace: string; runner: string; model?: string; seenAt: number }

interface OfferedTask { id: string; status: string; instruction: string; title?: string; notes?: string; runner?: string; updatedAt: string }

export interface PodAssistantTasksOptions {
  access: PodAssistantAccess;
  store: Pick<TaskStore<StoreContext>, 'saveTask' | 'loadTask' | 'loadCommittedTask'>;
  context: StoreContext;
  /** The chat that asks. Approvals and the result go back there. */
  thread: string;
}

/**
 * Lets the assistant hand work to the owner's own machines. It only writes the
 * Task to the Pod, as `xpod task dispatch` does: the machine decides itself what
 * it takes, runs it where its owner approved, and asks for what it may not do.
 */
export function createPodAssistantTaskTools({ access, store, context, thread }: PodAssistantTasksOptions): PiCustomToolDefinition[] {
  const sent = new Map<string, Promise<string>>();
  const find = async (id: string): Promise<OfferedTask> => {
    const task = (await readOfferedTasks(access)).find(candidate => candidate.id === fragment(id));
    if (!task) throw new Error('There is no such task');
    return task;
  };
  const dispatch = async ({ instruction, title, device_id: deviceId, workspace, runner, model }: Record<string, any>): Promise<string> => {
    const requestedModel = typeof model === 'string' && model.trim().length > 0 ? model.trim() : undefined;
    const targets = (await readTargets(access)).filter(target =>
      (!deviceId || target.deviceId === deviceId || target.label === deviceId) &&
      (!workspace || target.workspace === workspace) &&
      (!runner || target.runner === runner) &&
      (!requestedModel || target.model === requestedModel));
    if (targets.length === 0) throw new Error('No machine takes tasks for this. Call list_devices');
    const places = new Set(targets.map(target => `${target.deviceId} ${target.workspace}`));
    if (places.size > 1) throw new Error(`Several places fit. Choose device_id and workspace:\n${targets.map(describe).join('\n')}`);
    const target = targets[0];
    const now = nowTimestamp();
    const id = generateTaskResourceId(`task-${generateId('task').replace(/[^a-z0-9]/giu, '').slice(-12).toLowerCase()}`);
    await store.saveTask({
      id, title: title?.trim() || instruction.slice(0, 60), prompt: instruction, thread, source: thread,
      workspace: target.workspace as TaskRecordData['workspace'], runner: target.runner,
      status: TaskStatus.ACTIVE, triggerKind: TaskTriggerKind.ONCE, createdAt: now, updatedAt: now,
      metadata: { agentId: 'worker', runner: target.runner, executionDeviceId: target.deviceId, notifyOnFinish: true, ...((requestedModel ?? target.model) && { model: requestedModel ?? target.model }) },
    }, context);
    return `Task ${fragment(id)} was written for ${describe(target)}. It starts when the machine takes it. Its questions and its result appear in this chat.`;
  };
  return [
    podAssistantTool('list_devices', 'List the owner\'s machines that take tasks, with their directories and executors.', {}, [], async () => {
      const targets = await readTargets(access);
      return targets.length > 0 ? targets.map(describe).join('\n') : 'No machine takes tasks. The owner can start one with `xpod worker`.';
    }),
    podAssistantTool('dispatch_task', 'Hand a task to one of the owner\'s machines. Use it when the owner asks for work on their computer. The instruction must make sense on its own.', {
      instruction: { type: 'string', minLength: 1 }, title: { type: 'string' },
      device_id: { type: 'string' }, workspace: { type: 'string' }, runner: { type: 'string', description: 'For example acp:claude. As in list_devices.' }, model: { type: 'string' },
    }, [ 'instruction' ], (args) => {
      // A model may repeat a call; the same work is handed over once per turn.
      const key = JSON.stringify([ args.instruction, args.device_id, args.workspace, args.runner, args.model ]);
      const task = sent.get(key) ?? dispatch(args);
      sent.set(key, task);
      task.catch(() => sent.delete(key));
      return task;
    }),
    podAssistantTool('list_tasks', 'List the latest tasks on the owner\'s machines and how they stand.', {}, [], async () => {
      const tasks = (await readOfferedTasks(access)).slice(0, LISTED_TASKS);
      return tasks.length > 0 ? tasks.map(task => `${summary(task)}${task.notes ? ` — ${task.notes.slice(0, NOTE_CHARS)}` : ''}`).join('\n') : 'There are no tasks.';
    }),
    podAssistantTool('get_task_result', 'Read what a task was asked to do and what its machine reported.', { task_id: { type: 'string', minLength: 1 } }, [ 'task_id' ], async ({ task_id: id }) => {
      const task = await find(id);
      return `${summary(task)}\nAsked: ${task.instruction.slice(0, RESULT_CHARS)}\nReported: ${task.notes?.slice(0, RESULT_CHARS) ?? 'nothing yet'}`;
    }),
    podAssistantTool('stop_task', 'Stop a task when the owner asks for it.', { task_id: { type: 'string', minLength: 1 } }, [ 'task_id' ], async ({ task_id: id }) => {
      const task = await find(id);
      if (ENDED.has(task.status)) return `The task has already ended (${task.status}).`;
      const resource = generateTaskResourceId(task.id);
      const current = await (store.loadCommittedTask?.(resource, context) ?? store.loadTask(resource, context));
      if (ENDED.has(current.status)) return `The task has already ended (${current.status}).`;
      await store.saveTask({ ...current, status: TaskStatus.CANCELLED, updatedAt: nowTimestamp() }, context);
      return 'The task is cancelled. Its machine stops it within a minute.';
    }),
  ];
}

function fragment(id: string): string {
  return id.slice(id.lastIndexOf('#') + 1);
}

function summary({ id, status, title, runner }: OfferedTask): string {
  return `[${status}] ${title ?? 'untitled'} (task_id ${id}${runner ? `, ${runner}` : ''})`;
}

function describe({ deviceId, label, workspace, runner, model, seenAt }: Target): string {
  return `- ${label ?? deviceId} (device_id ${deviceId}), ${runner}${model ? `, model ${model}` : ''}, ${workspace}: ${Date.now() - seenAt < SEEN_WITHIN_MS ? 'online' : 'probably off; a task waits until it is back'}`;
}

async function readDocument({ fetch }: PodAssistantAccess, url: string): Promise<Quad[]> {
  const response = await fetch(url, { headers: { accept: 'text/turtle' } });
  if (response.ok) return new Parser({ baseIRI: url }).parse(await response.text());
  await response.body?.cancel();
  if (response.status === 404) return [];
  throw new Error(`The Pod answered HTTP ${response.status}`);
}

/** The values of one predicate by subject, so that large documents are walked once. */
function valuesOf(quads: readonly Quad[], predicate: string): Map<string, string> {
  return new Map(quads.filter(quad => quad.predicate.value === predicate).map(quad => [ quad.subject.value, quad.object.value ]));
}

/** What machines were asked to do, latest first. All of it is in one document, so it is read once. */
async function readOfferedTasks(access: PodAssistantAccess): Promise<OfferedTask[]> {
  const quads = await readDocument(access, `${access.podUrl}${TASKS}`);
  const [ devices, runners, status, title, notes, instruction, modified ] = [
    `${UDFS}executionDeviceId`, `${UDFS}runner`, `${UDFS}status`, `${DCTERMS}title`, `${DCTERMS}description`, `${UDFS}instruction`, `${DCTERMS}modified`,
  ].map(predicate => valuesOf(quads, predicate));
  return quads.filter(quad => quad.predicate.value === `${UDFS}metadata` && devices.has(quad.object.value)).flatMap(({ subject: { value: task }, object: { value: metadata } }) =>
    status.has(task) ? [ {
      id: fragment(task), status: status.get(task)!, instruction: instruction.get(task) ?? '', title: title.get(task), notes: notes.get(task),
      runner: runners.get(metadata), updatedAt: modified.get(task) ?? '',
    } ] : []).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

/** Every machine keeps one document about itself; see `AgentWorkerAnnouncement`. */
async function readTargets(access: PodAssistantAccess): Promise<Target[]> {
  const documents = (await readDocument(access, `${access.podUrl}${WORKERS}`)).filter(quad => quad.predicate.value === LDP_CONTAINS).map(quad => quad.object.value);
  const targets = (await Promise.all(documents.map(async url => readDocument(access, url)))).flatMap((quads) => {
    const [ device, workspace, runner, modified, label, model ] = [
      `${UDFS}executionDeviceId`, `${UDFS}workspace`, `${UDFS}runner`, `${DCTERMS}modified`, `${DCTERMS}title`, `${UDFS}model`,
    ].map(predicate => valuesOf(quads, predicate));
    return quads.filter(quad => quad.object.value === `${UDFS}WorkerTarget`).flatMap(({ subject: { value: id } }) =>
      device.has(id) && workspace.has(id) && runner.has(id) && modified.has(id)
        ? [ { deviceId: device.get(id)!, workspace: workspace.get(id)!, runner: runner.get(id)!, seenAt: Date.parse(modified.get(id)!), label: label.get(id), model: model.get(id) } ] : []);
  });
  return targets.sort((a, b) => b.seenAt - a.seenAt);
}
