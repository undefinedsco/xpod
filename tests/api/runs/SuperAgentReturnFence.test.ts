import { describe, expect, it } from 'vitest';
import { applySupervisorControl, type SupervisorControlOperation } from '../../../src/api/runs/SuperAgentControl';

describe('SuperAgent return fence', () => {
  it('fences the first A generation and does not restore its reviewer grant when A returns', () => {
    let record: string | undefined;
    const apply = (operation: SupervisorControlOperation) => {
      const { result, next } = applySupervisorControl(record, operation);
      if (next) record = JSON.stringify(next);
      return result;
    };
    const first = { instanceId: 'superagent-a', generation: 1 };
    const second = { instanceId: 'superagent-b', generation: 2 };
    const third = { instanceId: 'superagent-a', generation: 3 };
    const scope = { reviewer: 'a'.repeat(64), target: 'b'.repeat(64) };
    const dispatch = { type: 'admit', action: 'dispatch', digest: 'd'.repeat(64) } as const;
    const reviewMessage = {
      type: 'admit', action: 'message', digest: 'e'.repeat(64), reviewerScope: scope,
    } as const;

    expect(apply({ type: 'claim', instanceId: first.instanceId })).toMatchObject({ status: 'current', current: first });
    expect(apply({ type: 'grant-reviewer', from: first, scope }).status).toBe('current');
    expect(apply({ type: 'read-reviewer', scope }).status).toBe('current');
    expect(apply({ ...dispatch, from: first, actionId: 'first-dispatch' }).status).toBe('admitted');

    expect(apply({ type: 'handoff', from: first, to: second.instanceId, operationId: 'a-to-b' }))
      .toMatchObject({ status: 'handed-off', current: second });
    expect(apply({ type: 'handoff', from: second, to: third.instanceId, operationId: 'b-to-a' }))
      .toMatchObject({ status: 'handed-off', current: third });

    expect(apply({ ...dispatch, from: first, actionId: 'stale-dispatch' })).toMatchObject({ status: 'refused', current: third });
    expect(apply({ ...dispatch, from: third, actionId: 'return-dispatch' })).toMatchObject({ status: 'admitted', accepted: third });
    expect(apply({ type: 'read-reviewer', scope }).status).toBe('refused');
    expect(apply({ ...reviewMessage, from: third, actionId: 'review-before-grant' }).status).toBe('refused');
    expect(apply({ type: 'grant-reviewer', from: first, scope }).status).toBe('refused');
    expect(apply({ type: 'grant-reviewer', from: third, scope }).status).toBe('current');
    expect(apply({ ...reviewMessage, from: third, actionId: 'review-after-grant' }).status).toBe('admitted');
  });
});
