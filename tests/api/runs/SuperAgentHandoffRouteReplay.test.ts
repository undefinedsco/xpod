import { describe, expect, it } from 'vitest';
import { applySupervisorControl } from '../../../src/api/runs/SuperAgentControl';

describe('SuperAgent handoff route replay', () => {
  const from = { instanceId: 'first', generation: 1 };
  const handoff = { type: 'handoff' as const, from, to: 'second', operationId: 'handoff-1' };
  const initial = JSON.stringify(applySupervisorControl(undefined, { type: 'claim', instanceId: from.instanceId }).next);

  it('returns the persisted route on replay without another write', () => {
    const operation = { ...handoff, route: { runner: 'runner-1', executionDeviceId: 'device-1' } };
    const first = applySupervisorControl(initial, operation);
    const replay = applySupervisorControl(JSON.stringify(first.next), operation);
    expect(replay.result).toEqual(first.result);
    expect(replay).not.toHaveProperty('next');
  });

  it('does not trust a replacement route supplied on replay', () => {
    const first = applySupervisorControl(initial, { ...handoff, route: { runner: 'runner-1' } });
    const replay = applySupervisorControl(JSON.stringify(first.next), { ...handoff, route: { runner: 'runner-2' } });
    expect(replay.result).toEqual(first.result);
    expect(replay).not.toHaveProperty('next');
  });

  it('does not add a route on replay when the original handoff had none', () => {
    const first = applySupervisorControl(initial, handoff);
    const replay = applySupervisorControl(JSON.stringify(first.next), { ...handoff, route: { runner: 'runner-2' } });
    expect(replay.result).toEqual(first.result);
    expect(replay.result).not.toHaveProperty('route');
    expect(replay).not.toHaveProperty('next');
  });
});
