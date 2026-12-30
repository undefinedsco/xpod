import { describe, expect, it } from 'vitest';
import { applySupervisorControl } from '../../../src/api/runs/SuperAgentControl';

describe('SuperAgent control ABA fencing', () => {
  it('refuses a fresh dispatch from the first A without polluting the ledger', () => {
    const firstA = { instanceId: 'superagent-a', generation: 1 };
    const b = { instanceId: 'superagent-b', generation: 2 };
    const secondA = { instanceId: 'superagent-a', generation: 3 };
    const claim = applySupervisorControl(undefined, { type: 'claim', instanceId: firstA.instanceId });
    expect(claim.result).toMatchObject({ status: 'current', current: firstA });
    expect(claim.next).toBeDefined();

    const firstHandoff = applySupervisorControl(JSON.stringify(claim.next), {
      type: 'handoff', from: firstA, to: b.instanceId, operationId: 'handoff-to-b',
    });
    expect(firstHandoff.result).toMatchObject({ status: 'handed-off', current: b });
    expect(firstHandoff.next).toBeDefined();
    const secondHandoff = applySupervisorControl(JSON.stringify(firstHandoff.next), {
      type: 'handoff', from: b, to: secondA.instanceId, operationId: 'handoff-to-a',
    });
    expect(secondHandoff.result).toMatchObject({ status: 'handed-off', current: secondA });
    expect(secondHandoff.next).toBeDefined();

    const record = JSON.stringify(secondHandoff.next);
    const dispatch = { type: 'admit', action: 'dispatch', actionId: 'fresh-dispatch', digest: 'd'.repeat(64) } as const;
    const stale = applySupervisorControl(record, { ...dispatch, from: firstA });
    expect(stale.result).toMatchObject({ status: 'refused', current: secondA });
    expect(stale.next).toBeUndefined();
    expect(JSON.stringify(secondHandoff.next)).toBe(record);
    expect(applySupervisorControl(record, {
      type: 'verify', action: dispatch.action, actionId: dispatch.actionId, digest: dispatch.digest,
    }).result.status).toBe('refused');

    const fresh = applySupervisorControl(record, { ...dispatch, from: secondA });
    expect(fresh.result).toMatchObject({ status: 'admitted', current: secondA, accepted: secondA });
    expect(fresh.next).toBeDefined();
    expect(applySupervisorControl(JSON.stringify(fresh.next), {
      type: 'verify', action: dispatch.action, actionId: dispatch.actionId, digest: dispatch.digest,
    }).result).toMatchObject({ status: 'verified', accepted: secondA });
  });
});
