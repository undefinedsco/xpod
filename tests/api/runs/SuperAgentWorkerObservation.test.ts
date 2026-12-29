import { describe, expect, it, vi } from 'vitest';
import { InMemoryStore, type StoreContext } from '../../../src/api/chatkit/store';
import { toThreadRef } from '../../../src/api/chatkit/types';
import { SuperAgentHost } from '../../../src/api/runs/SuperAgentHost';
import { RunStepType } from '../../../src/api/runs/schema';
import type { RunRecordData } from '../../../src/api/runs/store';
import { TASK_EXECUTION_DEVICE_METADATA, type TaskRecordData } from '../../../src/api/tasks/store';

const webId = 'https://storage.example/profile/card#me';
const context: StoreContext = { userId: webId, auth: { type: 'solid', webId } };
const taskId = 'index.ttl#task_build';
const thread = 'task/task_build/index.ttl#thread_build';
const previous = 'task/task_build/2026/12/01/runs.ttl#run_previous';
const current = 'task/task_build/2026/12/01/runs.ttl#run_current';

async function fixture() {
  const store = new InMemoryStore<StoreContext>();
  const service = { createTask: vi.fn(async () => { throw new Error('Observation cannot create a Task'); }) };
  const host = new SuperAgentHost({ store, taskService: service });
  const task: TaskRecordData = {
    id: taskId, workKey: 'compile', workDigest: '1'.repeat(64),
    prompt: 'Private execution prompt', thread, runner: 'pi:pi', workspace: 'https://storage.example/work/',
    status: 'active', triggerKind: 'once', createdAt: 10, updatedAt: 15,
    authBinding: { id: 'binding', webId, kind: 'solid-client-credentials', clientId: 'client', status: 'active', createdAt: 1 },
    metadata: { agentRole: 'worker', parentTaskId: 'index.ttl#task_parent', [TASK_EXECUTION_DEVICE_METADATA]: 'assigned' },
  };
  await store.admitWorkerTask(task, context);
  const run: RunRecordData = { id: current, thread, task: task.id, workspace: task.workspace,
    runner: task.runner, deliveryState: 'accepted', executionDeviceId: 'accepted-device', executionAttemptId: 'private-attempt',
    status: 'running', leaseOwner: 'private-lease', createdAt: 30, updatedAt: 35, heartbeatAt: 32, leaseExpiresAt: 62 };
  const save = (values: Partial<RunRecordData> = {}) => store.saveRun({ ...run, ...values }, context);
  const view = (runId?: string) => host.getTaskRunResult({ taskId, runId, storeContext: context });
  const page = () => host.listTasks({ parentTaskId: 'index.ttl#task_parent', storeContext: context });
  return { store, host, service, save, view, page, task };
}

describe('observing an existing Worker through its stored Task and Run', () => {
  it('separates the intended device from the receipt and exposes no private execution fields', async () => {
    const f = await fixture();
    await f.save();
    const writes = [vi.spyOn(f.store, 'saveRun'), vi.spyOn(f.store, 'saveTask'), f.service.createTask];
    const expected = {
      taskId, workKey: 'compile', assignedDeviceId: 'assigned',
      latestRun: { runId: current, status: 'running', deliveryState: 'accepted',
        executionDeviceId: 'accepted-device', heartbeatAt: 32, leaseExpiresAt: 62 },
    };
    for (const value of [await f.view(), (await f.page()).tasks[0]]) {
      expect(value).toMatchObject(expected);
      expect(JSON.stringify(value)).not.toMatch(/private-attempt|private-lease|Private execution prompt|workDigest|authBinding/);
    }
    for (const write of writes) expect(write).not.toHaveBeenCalled();
  });

  it('does not infer acceptance, a heartbeat or a current process from assignment alone', async () => {
    const f = await fixture();
    expect((await f.page()).tasks[0]).toMatchObject({ assignedDeviceId: 'assigned', workKey: 'compile' });
    expect(await f.view()).not.toHaveProperty('latestRun');
    await f.save({ deliveryState: 'pending', executionDeviceId: undefined, executionAttemptId: undefined,
      status: 'queued', heartbeatAt: undefined, leaseExpiresAt: undefined });
    for (const value of [await f.view(), (await f.page()).tasks[0]]) {
      expect(value.latestRun).toMatchObject({ deliveryState: 'pending', status: 'queued' });
      expect(value.latestRun).not.toHaveProperty('heartbeatAt');
      expect(value.latestRun).not.toHaveProperty('executionDeviceId');
    }
  });

  it('does not attach a previous success or unmatched chat text to a new attempt', async () => {
    const f = await fixture();
    await f.save({ id: previous, status: 'completed', createdAt: 11, completedAt: 14, updatedAt: 14,
      metadata: { assistantItemId: 'answer-old' } });
    await f.store.addThreadItem(toThreadRef({ thread_id: thread }), {
      id: 'answer-old', type: 'assistant_message', thread_id: thread, created_at: 14,
      content: [{ type: 'output_text', text: 'Earlier success' }], status: 'completed',
    }, context);
    await f.store.saveEvidence(context, { about: taskId, task: taskId, run: previous,
      evidenceKind: 'test', summary: 'Only the first build succeeded' });
    await f.save();
    const latest = await f.view();
    expect(latest.evidences).toEqual([]);
    expect(latest.latestRun).not.toHaveProperty('outputSummary');
    expect((await f.page()).tasks[0].latestRun).not.toHaveProperty('outputSummary');
    const old = await f.view(previous);
    expect(old.evidences).toHaveLength(1);
    expect(old.latestRun?.outputSummary).toEqual('Earlier success');
    await f.store.appendRunStep({
      id: 'task/task_build/2026/12/01/runs.ttl#step_current', run: current, runId: current,
      type: RunStepType.TEXT_DELTA, data: { delta: 'Current output' }, createdAt: 32,
    }, context);
    expect((await f.view()).latestRun?.outputSummary).toEqual('Current output');
  });

  it('does not return orphaned evidence or thread approvals before a Run can be observed', async () => {
    const f = await fixture();
    await f.store.saveEvidence(context, { about: taskId, task: taskId, run: previous,
      evidenceKind: 'test', summary: 'No matching receipt' });
    await f.store.addThreadItem(toThreadRef({ thread_id: thread }), {
      id: 'orphan', call_id: 'orphan', type: 'client_tool_call', thread_id: thread,
      name: 'request_approval', arguments: '{}', status: 'pending', created_at: 23,
      metadata: { runId: previous },
    }, context);
    const history = vi.spyOn(f.store, 'loadThreadItems');
    const result = await f.view();
    expect(result).toMatchObject({ evidences: [], approvals: [] });
    expect(result).not.toHaveProperty('latestRun');
    expect(history).not.toHaveBeenCalled();
  });

  it('shows only approvals bound by Run id or its exact pending item, respecting conflicting ids', async () => {
    const f = await fixture();
    for (const [id, runId] of [
      ['unlinked', undefined], ['old', previous], ['waiting', undefined], ['current', current],
    ] as const) {
      await f.store.addThreadItem(toThreadRef({ thread_id: thread }), {
        id, call_id: id, type: 'client_tool_call', thread_id: thread, name: 'request_approval',
        arguments: '{}', status: 'pending', created_at: 33, ...(runId ? { metadata: { runId } } : {}),
      }, context);
    }
    await f.save({ metadata: { waitingTool: { itemId: 'waiting' } } });
    expect((await f.view()).approvals.map(item => item.id).sort()).toEqual(['current', 'waiting']);
    await f.save({ metadata: { waitingTool: { itemId: 'old' } } });
    expect((await f.view()).approvals.map(item => item.id)).toEqual(['current']);
  });

  it('rejects a different WebID before looking up the execution or output', async () => {
    const f = await fixture();
    await f.save();
    const runs = vi.spyOn(f.store, 'listRuns');
    await expect(f.host.getTaskRunResult({
      taskId, storeContext: { ...context, auth: { type: 'solid', webId: 'https://other.example/profile/card#me' } },
    })).rejects.toMatchObject({ code: 'TASK_NOT_FOUND' });
    expect(runs).not.toHaveBeenCalled();
  });
});
