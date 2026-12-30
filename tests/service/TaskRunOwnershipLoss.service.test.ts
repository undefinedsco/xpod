import { describe, expect, it, vi } from 'vitest';
import { InMemoryStore, type StoreContext } from '../../src/api/chatkit/store';
import { TaskService } from '../../src/api/tasks/TaskService';
import { TaskAuthBindingService } from '../../src/api/tasks/TaskAuthBinding';
import { TaskTriggerKind } from '../../src/api/tasks/schema';
import type { AgentRuntimeEvent } from '../../src/api/runs/AgentRuntimeTypes';
import type { RunExecutionBackend, RunExecutionInput } from '../../src/api/runs/RunExecutionBackend';

const context = { userId: 'u1', auth: { type: 'solid' as const, webId: 'https://pod.test/alice/profile/card#me',
  clientId: 'client', clientSecret: 'secret' } };
const approvalEvent: AgentRuntimeEvent = {
  type: 'tool_call', requestId: 'req-1', name: 'request_approval', arguments: '{}',
  approval: { target: 'https://pod.test/alice/work/a.txt', action: 'write', risk: 'low', description: 'write a file' },
};

async function setup(events: (input: RunExecutionInput, takeOver: () => Promise<void>) => AgentRuntimeEvent[], takeOver: boolean) {
  const store = new InMemoryStore<StoreContext>();
  const approvals: unknown[] = [];
  const sessions: string[] = [];
  Object.assign(store, {
    writeTaskApproval: async (approval: unknown) => { approvals.push(approval); return 'https://pod.test/alice/.data/approval#one'; },
    saveRunApprovalSession: async (session: { status: string }) => { sessions.push(session.status); return 'https://pod.test/alice/.data/session#one'; },
  });
  const usurp = async () => {
    const [run] = await store.listRuns({}, context);
    await store.saveRun({ ...run, leaseOwner: 'usurper' }, context);
  };
  const backend: RunExecutionBackend = {
    async *start(input) { for (const event of events(input, usurp)) { if (takeOver) await usurp(); yield event; } },
  };
  const onRunFinished = vi.fn(async () => undefined);
  const service = new TaskService({ store, executionBackend: backend, onRunFinished });
  const authBinding = await new TaskAuthBindingService({ repository: store }).createBinding({}, context);
  const create = () => service.createTask({ title: 't', prompt: 'work', workspace: `file://localhost${process.cwd()}`,
    runner: 'pi:pi', triggerKind: TaskTriggerKind.ONCE, authBinding }, context);
  return { store, approvals, sessions, onRunFinished, create };
}

describe('Run executor that lost ownership', () => {
  it('writes no approval, Session or tool item and leaves its Run object unchanged', async () => {
    const f = await setup(() => [approvalEvent], true);
    const result = await f.create();
    expect(f.approvals).toEqual([]);
    expect(f.sessions).toEqual([]);
    expect(result.run?.metadata?.approvalSessionKey).toBeUndefined();
    expect(result.run?.metadata?.waitingTool).toBeUndefined();
    const [stored] = await f.store.listRuns({}, context);
    expect(stored).toMatchObject({ status: 'running', leaseOwner: 'usurper' });
    expect(stored.metadata?.approvalSessionKey).toBeUndefined();
    const items = await f.store.loadThreadItems({ thread_id: result.task.thread }, undefined, 50, 'asc', context);
    expect(items.data.some(item => item.type === 'client_tool_call')).toBe(false);
    expect(f.onRunFinished).not.toHaveBeenCalled();
  });

  it('does not notify a terminal outcome that another owner superseded', async () => {
    const f = await setup(() => [{ type: 'text', text: 'late' }], true);
    await f.create();
    expect(f.onRunFinished).not.toHaveBeenCalled();
    const [stored] = await f.store.listRuns({}, context);
    expect(stored).toMatchObject({ status: 'running', leaseOwner: 'usurper' });
  });

  it('still records the approval and pauses the Session for the current owner', async () => {
    const f = await setup(() => [approvalEvent], false);
    const result = await f.create();
    expect(f.approvals).toHaveLength(1);
    expect(f.sessions).toContain('paused');
    expect(result.run).toMatchObject({ status: 'waiting_input' });
    expect(result.run?.metadata?.waitingTool).toMatchObject({ approval: 'https://pod.test/alice/.data/approval#one' });
  });
});
