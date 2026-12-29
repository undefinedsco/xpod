import { describe, expect, it } from 'vitest';
import { applySupervisorControl, type SupervisorControlOperation } from '../../../src/api/runs/SuperAgentControl';

describe('SuperAgent dispatch replay after handoff', () => {
  it('preserves the original dispatch while fencing rework to the new controller', () => {
    const first = { instanceId: 'superagent-a', generation: 1 };
    const second = { instanceId: 'superagent-b', generation: 2 };
    const original = {
      type: 'admit', from: first, action: 'dispatch', actionId: 'dispatch-original', digest: 'a'.repeat(64),
    } as const;
    let record: string | undefined;
    const apply = (operation: SupervisorControlOperation) => {
      const outcome = applySupervisorControl(record, operation);
      if (outcome.next) record = JSON.stringify(outcome.next);
      return outcome;
    };

    expect(apply({ type: 'claim', instanceId: first.instanceId }).result).toMatchObject({ status: 'current', current: first });
    expect(apply(original).result).toMatchObject({ status: 'admitted', accepted: first });
    expect(apply({ type: 'handoff', from: first, to: second.instanceId, operationId: 'handoff' }).result)
      .toMatchObject({ status: 'handed-off', current: second });

    const afterHandoff = record;
    const unchanged = (operation: SupervisorControlOperation, status: 'duplicate' | 'refused') => {
      const outcome = apply(operation);
      expect(outcome.result.status).toBe(status);
      expect(outcome.next).toBeUndefined();
      expect(record).toBe(afterHandoff);
    };
    unchanged(original, 'duplicate');
    unchanged({ ...original, digest: 'b'.repeat(64) }, 'refused');
    unchanged({ ...original, actionId: 'stale-rework', digest: 'b'.repeat(64) }, 'refused');
    // Only the new owner may resume the original admission, with its exact content.
    unchanged({ ...original, from: second }, 'duplicate');
    unchanged({ ...original, from: second, digest: 'b'.repeat(64) }, 'refused');

    const verified = apply({ type: 'verify', action: 'dispatch', actionId: original.actionId, digest: original.digest });
    expect(verified.result).toMatchObject({ status: 'verified', current: second, accepted: first });
    expect(verified.next).toBeUndefined();
    expect(record).toBe(afterHandoff);

    expect(apply({ ...original, from: second, actionId: 'dispatch-revised', digest: 'b'.repeat(64) }).result)
      .toMatchObject({ status: 'admitted', accepted: second });
    expect(JSON.parse(record!).entries.filter((entry: { type: string }) => entry.type === 'action'))
      .toMatchObject([
        { id: original.actionId, from: first, digest: original.digest },
        { id: 'dispatch-revised', from: second, digest: 'b'.repeat(64) },
      ]);
  });
});
