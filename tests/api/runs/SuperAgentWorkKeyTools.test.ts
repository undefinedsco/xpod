import { describe, expect, it, vi } from 'vitest';
import { createRootCausalChain } from '../../../src/api/runs/CausalChain';
import {
  createSuperAgentCustomTools,
  type DispatchWorkerTaskHostInput,
  type SuperAgentToolHost,
} from '../../../src/api/runs/SuperAgentTools';

function setup() {
  const dispatchWorkerTask = vi.fn(async (input: DispatchWorkerTaskHostInput) => ({
    taskId: 'task-child',
    status: 'queued',
    targetAgentId: input.targetAgentId,
    causalChain: input.causalChain,
  }));
  const tool = createSuperAgentCustomTools({ dispatchWorkerTask } as unknown as SuperAgentToolHost, {
    role: 'superagent',
    agentId: 'controller',
    runId: 'run-controller',
    threadId: 'thread-controller',
    taskId: 'task-parent',
    workspace: 'file://localhost/workspace',
    causalChain: createRootCausalChain({ rootTriggerId: 'trigger', agentId: 'controller' }),
  }).find((entry) => entry.name === 'dispatch_worker_task')!;
  return { tool, dispatchWorkerTask };
}

describe('dispatch worker workKey boundary', () => {
  it.each(['build_v2-1', 'A'.repeat(128)])('forwards %s unchanged alongside supersedes', async (workKey) => {
    const { tool, dispatchWorkerTask } = setup();
    await tool.execute('call', { instruction: 'Build', workKey, supersedesTaskId: 'task-old' }, undefined, undefined, {} as Parameters<typeof tool.execute>[4]);
    expect(dispatchWorkerTask).toHaveBeenCalledWith(expect.objectContaining({
      workKey, supersedesTaskId: 'task-old',
    }));
  });

  it('preserves optional legacy input without inventing a key', async () => {
    const { tool, dispatchWorkerTask } = setup();
    await tool.execute('call', { instruction: 'Build' }, undefined, undefined, {} as Parameters<typeof tool.execute>[4]);
    expect(dispatchWorkerTask).toHaveBeenCalledOnce();
    expect(dispatchWorkerTask.mock.calls[0][0]).not.toHaveProperty('workKey');
  });

  it.each(['', ' key', 'key ', 'key\n', 'a.b', 'a/b', 'é', 'a'.repeat(129), null, 42])(
    'rejects invalid key %p before dispatch', async (workKey) => {
      const { tool, dispatchWorkerTask } = setup();
      const result = await tool.execute('call', { instruction: 'Build', workKey }, undefined, undefined, {} as Parameters<typeof tool.execute>[4]);
      expect(result.details).toMatchObject({
        ok: false, error: { code: 'INVALID_ARGUMENT', message: expect.stringContaining('workKey') },
      });
      expect(dispatchWorkerTask).not.toHaveBeenCalled();
    },
  );

  it('declares strict optional schema and managed replacement guidance', () => {
    const { tool } = setup();
    const schema = tool.parameters as unknown as {
      required: string[];
      properties: Record<string, Record<string, unknown>>;
    };
    expect(schema.required).not.toContain('workKey');
    expect(schema.properties.workKey).toMatchObject({
      type: 'string', minLength: 1, maxLength: 128, pattern: '^[A-Za-z0-9_-]{1,128}$',
    });
    expect(schema.properties.workKey.description).toMatch(/required.*managed/i);
    expect(schema.properties.workKey.description).toMatch(/new key.*supersedesTaskId/i);
  });
});
