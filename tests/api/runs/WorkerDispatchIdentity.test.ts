import { describe, expect, it } from 'vitest';
import { applySupervisorControl } from '../../../src/api/runs/SuperAgentControl';
import { stableWorkerDispatch } from '../../../src/api/runs/WorkerDispatchIdentity';
import type { DispatchWorkerTaskHostInput } from '../../../src/api/runs/SuperAgentTools';

const input: DispatchWorkerTaskHostInput = {
  workKey: 'guide-v1', instruction: 'Review the guide', agentRole: 'worker', targetAgentId: 'guide',
  parentTaskId: 'index.ttl#parent', parentRunId: 'run-a', parentThreadId: 'task/parent/index.ttl#thread',
  workspace: 'https://pod.example/work/', ownedPaths: ['b.ts', 'a.ts'],
  causalChain: { rootTriggerId: 'request', hopCount: 0, maxHops: 3, visitedAgents: ['guide'] },
};
const identify = (overrides: Partial<DispatchWorkerTaskHostInput> = {}) => stableWorkerDispatch({ ...input, ...overrides })!;

describe('stable worker dispatch', () => {
  it('keeps the work identity across Run changes and unordered field encodings', () => {
    expect(identify({ parentRunId: 'run-b', ownedPaths: ['a.ts', 'b.ts'],
      parentTaskId: 'https://pod.example/.data/task/index.ttl#parent' })).toEqual(identify());
    expect(identify({ workKey: 'guide-v2' }).actionId).not.toBe(identify().actionId);
    expect(identify({ parentTaskId: 'index.ttl#other' }).actionId).not.toBe(identify().actionId);
  });

  it('binds content without changing the action or Task identity', () => {
    for (const changes of [
      { instruction: 'Publish' }, { ownedPaths: ['c.ts'] }, { targetAgentId: 'new-agent' }, { model: 'other' },
      { dependsOnTaskIds: ['index.ttl#pre'] }, { workspace: 'https://pod.example/else/' },
      { executionDeviceId: 'other' }, { supersedesTaskId: 'index.ttl#old' }, { allowedTools: ['write'] },
      { runner: 'acp:other' }, { contextRefs: ['urn:test:context'] }, { budget: { maxRuns: 2 } },
    ]) {
      expect(identify(changes).actionId).toBe(identify().actionId);
      expect(identify(changes).digest).not.toBe(identify().digest);
    }
  });

  it('admits creation once and lets the current controller recover an unfinished dispatch', () => {
    const first = { instanceId: 'first', generation: 1 };
    const next = { instanceId: 'next', generation: 2 };
    const { actionId, digest } = identify();
    const action = { type: 'admit', from: first, action: 'dispatch', actionId, digest } as const;
    const admitted = applySupervisorControl(JSON.stringify({ current: first, entries: [] }), action);
    const handoff = applySupervisorControl(JSON.stringify(admitted.next),
      { type: 'handoff', from: first, operationId: 'transfer', to: next.instanceId });
    const stored = JSON.stringify(handoff.next);
    const retry = applySupervisorControl(stored, { ...action, from: next });
    expect(retry).toEqual({ result: { status: 'duplicate', current: next, accepted: first } });
    expect(applySupervisorControl(stored, { ...action, from: next, digest: 'e'.repeat(64) }).result.status).toBe('refused');
    expect(applySupervisorControl(stored, { ...action, from: { ...first, generation: 3 } }).result.status).toBe('refused');
  });

  it('requires an exact key and a parent for keyed work', () => {
    expect(identify({ workKey: undefined })).toBeUndefined();
    expect(() => identify({ parentTaskId: undefined })).toThrow();
    for (const workKey of ['', ' ', 'task\n', 'a'.repeat(129), 'a/b']) expect(() => identify({ workKey })).toThrow();
  });
});
