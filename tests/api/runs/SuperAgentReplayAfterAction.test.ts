import { describe, expect, it } from 'vitest';
import { applySupervisorControl, type SupervisorControlOperation } from '../../../src/api/runs/SuperAgentControl';

const serverNow = new Date('2026-12-01T08:00:00.000Z');
const lease = { leaseExpiresAt: '2026-12-01T08:02:00.000Z', recoveryPending: false };
const liveLease = { ...lease, expired: false };

const first = { instanceId: 'controller-a', generation: 1 };
const second = { instanceId: 'controller-b', generation: 2 };
const firstRoute = { runner: 'pi:pi', executionDeviceId: 'device-a' };
const secondRoute = { runner: 'acp:codex', executionDeviceId: 'device-b' };
const replacementRoute = { runner: 'acp:claude', executionDeviceId: 'device-c' };
const oldDigest = 'a'.repeat(64);
const newDigest = 'b'.repeat(64);
const handoff = { type: 'handoff', from: first, to: second.instanceId, operationId: 'handoff', route: secondRoute } as const;
const oldAction = { type: 'admit', from: first, action: 'dispatch', actionId: 'old-action', digest: oldDigest } as const;
const newAction = { type: 'admit', from: second, action: 'dispatch', actionId: 'new-action', digest: newDigest } as const;

function scenario() {
  let record: string | undefined;
  const apply = (operation: SupervisorControlOperation, receipt: object, writes: boolean) => {
    const before = record;
    const { result, next } = applySupervisorControl(record, JSON.parse(JSON.stringify(operation)) as SupervisorControlOperation, serverNow);
    expect(result).toEqual(operation.type === 'claim' || operation.type === 'read'
      ? { ...receipt, ...liveLease } : receipt);
    expect(next !== undefined).toBe(writes);
    if (next !== undefined) record = JSON.stringify(next);
    else if (record !== undefined) record = JSON.stringify(JSON.parse(record));
    if (!writes) expect(record).toBe(before);
    return record === undefined ? undefined : JSON.parse(record);
  };
  const initial = { ...lease, current: first, route: firstRoute, entries: [] };
  const oldEntry = { type: 'action', id: oldAction.actionId, from: first, action: 'dispatch', digest: oldDigest };
  const handoffEntry = { type: 'handoff', id: handoff.operationId, from: first, to: second };
  const newEntry = { type: 'action', id: newAction.actionId, from: second, action: 'dispatch', digest: newDigest };
  const expected = { ...lease, current: second, route: secondRoute, entries: [oldEntry, handoffEntry, newEntry] };

  expect(apply({ type: 'claim', instanceId: first.instanceId, route: firstRoute },
    { status: 'current', current: first, route: firstRoute }, true)).toEqual(initial);
  expect(apply(oldAction, { status: 'admitted', current: first, accepted: first }, true))
    .toEqual({ ...initial, entries: [oldEntry] });
  expect(apply(handoff, { status: 'handed-off', current: second, granted: second, route: secondRoute }, true))
    .toEqual({ ...lease, current: second, route: secondRoute, entries: [oldEntry, handoffEntry] });
  expect(apply(newAction, { status: 'admitted', current: second, accepted: second }, true)).toEqual(expected);

  const assertIntact = () => {
    expect(apply({ type: 'read' }, { status: 'current', current: second, route: secondRoute }, false)).toEqual(expected);
    expect(apply({ type: 'verify', action: 'dispatch', actionId: oldAction.actionId, digest: oldDigest },
      { status: 'verified', current: second, accepted: first }, false)).toEqual(expected);
    expect(apply({ type: 'verify', action: 'dispatch', actionId: newAction.actionId, digest: newDigest },
      { status: 'verified', current: second, accepted: second }, false)).toEqual(expected);
  };
  return { apply, expected, assertIntact };
}

describe('SuperAgent handoff replay after dispatch', () => {
  it('ignores replacement route input on a replay after the successor dispatches', () => {
    const { apply, expected, assertIntact } = scenario();
    expect(apply({ ...handoff, route: replacementRoute },
      { status: 'handed-off', current: second, granted: second, route: secondRoute }, false)).toEqual(expected);
    assertIntact();
  });

  it('replays the original route without rewriting state or losing unfinished actions', () => {
    const { apply, expected, assertIntact } = scenario();
    expect(apply(handoff, { status: 'handed-off', current: second, granted: second, route: secondRoute }, false))
      .toEqual(expected);
    assertIntact();
  });

  it('refuses a new dispatch from the old controller after replay', () => {
    const { apply, expected, assertIntact } = scenario();
    expect(apply(handoff, { status: 'handed-off', current: second, granted: second, route: secondRoute }, false))
      .toEqual(expected);
    expect(apply({ ...oldAction, actionId: 'late-action' }, { status: 'refused', current: second }, false))
      .toEqual(expected);
    assertIntact();
  });
});
