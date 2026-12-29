import { describe, expect, it } from 'vitest';
import { applySupervisorControl, type SupervisorControlOperation } from '../../../src/api/runs/SuperAgentControl';

const serverNow = new Date('2026-12-01T08:00:00.000Z');
const lease = { leaseExpiresAt: '2026-12-01T08:02:00.000Z', recoveryPending: false };
const liveLease = { ...lease, expired: false };

const a1 = { instanceId: 'agent-a', generation: 1 };
const b2 = { instanceId: 'agent-b', generation: 2 };
const a3 = { instanceId: 'agent-a', generation: 3 };
const digest = 'd'.repeat(64);
const scope = { reviewer: 'a'.repeat(64), target: 'b'.repeat(64) };
const ab = { type: 'handoff', from: a1, to: b2.instanceId, operationId: 'a-to-b' } as const;
const ba = { type: 'handoff', from: b2, to: a3.instanceId, operationId: 'b-to-a' } as const;
const abEntry = { type: 'handoff', id: 'a-to-b', from: a1, to: b2 };
const baEntry = { type: 'handoff', id: 'b-to-a', from: b2, to: a3 };

// Persist each decision as JSON; every subsequent operation reads the serialized record.
function ledger() {
  let raw: string | undefined;
  return {
    step(operation: SupervisorControlOperation, result: object, state: object, writes: boolean) {
      const before = raw;
      const decision = applySupervisorControl(raw, operation, serverNow);
      expect(decision.result).toEqual(operation.type === 'claim' || operation.type === 'read'
        ? { ...result, ...liveLease } : result);
      expect(decision.next !== undefined).toBe(writes);
      if (decision.next !== undefined) raw = JSON.stringify(decision.next);
      if (!writes) expect(raw).toBe(before);
      expect(raw === undefined ? undefined : JSON.parse(raw)).toEqual({ ...state, ...lease });
    },
  };
}

const current = (fence: typeof a1) => ({ status: 'current', current: fence });
const handed = (fence: typeof a1) => ({ status: 'handed-off', current: fence, granted: fence });
const refused = (fence: typeof a1) => ({ status: 'refused', current: fence });

describe('continuous SuperAgent handoff', () => {
  it('increments A → B → A generations and rejects both old generations', () => {
    const l = ledger();
    const s1 = { current: a1, entries: [] };
    const s2 = { current: b2, entries: [abEntry] };
    const s3 = { current: a3, entries: [baEntry] };
    l.step({ type: 'claim', instanceId: a1.instanceId }, current(a1), s1, true);
    l.step(ab, handed(b2), s2, true);
    l.step(ba, handed(a3), s3, true);
    for (const from of [a1, b2]) {
      l.step({ type: 'admit', from, action: 'dispatch', actionId: `stale-${from.generation}`, digest }, refused(a3), s3, false);
    }
    l.step({ type: 'read' }, current(a3), s3, false);
  });

  it('rejects replay of an older handoff without replacing the latest state', () => {
    const l = ledger();
    const route = { runner: 'pi:pi', executionDeviceId: 'device-a' };
    const s3 = { current: a3, route, entries: [baEntry] };
    l.step({ type: 'claim', instanceId: a1.instanceId }, current(a1), { current: a1, entries: [] }, true);
    l.step(ab, handed(b2), { current: b2, entries: [abEntry] }, true);
    l.step({ ...ba, route }, { ...handed(a3), route }, s3, true);
    l.step(ab, refused(a3), s3, false);
    l.step({ type: 'read' }, { ...current(a3), route }, s3, false);
  });

  it('retains the bound route on a repeat claim from the current instance', () => {
    const l = ledger();
    const route = { runner: 'pi:pi', executionDeviceId: 'original' };
    const state = { current: a1, route, entries: [] };
    l.step({ type: 'claim', instanceId: a1.instanceId, route }, { ...current(a1), route }, state, true);
    l.step({ type: 'claim', instanceId: a1.instanceId, route: { runner: 'acp:other' } },
      { ...current(a1), route }, state, false);
    l.step({ type: 'read' }, { ...current(a1), route }, state, false);
  });

  it('returns the original grant for a duplicate handoff without writing', () => {
    const l = ledger();
    const route = { runner: 'pi:pi', executionDeviceId: 'device-b' };
    const state = { current: b2, route, entries: [abEntry] };
    l.step({ type: 'claim', instanceId: a1.instanceId }, current(a1), { current: a1, entries: [] }, true);
    l.step({ ...ab, route }, { ...handed(b2), route }, state, true);
    l.step({ ...ab, route: { runner: 'acp:other' } }, { ...handed(b2), route }, state, false);
    l.step({ type: 'read' }, { ...current(b2), route }, state, false);
  });

  it('revokes reviewer authority at handoff until the successor grants it', () => {
    const l = ledger();
    const reviewerEntry = { type: 'reviewer', id: expect.stringMatching(/^[a-f0-9]{64}$/), from: a1, scope };
    const successorEntry = { ...reviewerEntry, from: b2 };
    const s1 = { current: a1, entries: [] };
    const granted = { current: a1, entries: [reviewerEntry] };
    const transferred = { current: b2, entries: [abEntry] };
    const regranted = { current: b2, entries: [abEntry, successorEntry] };
    const admission = { type: 'admit', from: b2, action: 'message', actionId: 'review', digest, reviewerScope: scope } as const;
    l.step({ type: 'claim', instanceId: a1.instanceId }, current(a1), s1, true);
    l.step({ type: 'grant-reviewer', from: a1, scope }, current(a1), granted, true);
    l.step({ type: 'read-reviewer', scope }, current(a1), granted, false);
    l.step(ab, handed(b2), transferred, true);
    l.step({ type: 'read-reviewer', scope }, refused(b2), transferred, false);
    l.step({ type: 'grant-reviewer', from: a1, scope }, refused(b2), transferred, false);
    l.step(admission, refused(b2), transferred, false);
    l.step({ type: 'grant-reviewer', from: b2, scope }, current(b2), regranted, true);
    l.step({ type: 'read-reviewer', scope }, current(b2), regranted, false);
    l.step(admission, { status: 'admitted', current: b2, accepted: b2 },
      { current: b2, entries: [abEntry, successorEntry, { type: 'action', id: 'review', from: b2, action: 'message', digest }] }, true);
  });

  it('retains an unfinished action across transfers and completes it only after reply', () => {
    const l = ledger();
    const message = { runId: 'run-1', messageId: 'msg-1', targetDeviceId: 'device', attemptId: 'attempt' };
    const action = { type: 'action', id: 'pending', from: a1, action: 'message', digest, message: { ...message, status: 'admitted' } };
    const s1 = { current: a1, entries: [] };
    const admitted = { current: a1, entries: [action] };
    const s2 = { current: b2, entries: [action, abEntry] };
    const s3 = { current: a3, entries: [action, baEntry] };
    const replied = { current: a3, entries: [{ ...action, message: { ...message, status: 'replied' } }, baEntry] };
    const completed = { current: a3, entries: [baEntry] };
    const verify = { type: 'verify', action: 'message', actionId: 'pending', digest } as const;
    const complete = { type: 'complete-action', action: 'message', actionId: 'pending', digest } as const;
    l.step({ type: 'claim', instanceId: a1.instanceId }, current(a1), s1, true);
    l.step({ type: 'admit', from: a1, action: 'message', actionId: 'pending', digest, message },
      { status: 'admitted', current: a1, accepted: a1 }, admitted, true);
    l.step(ab, handed(b2), s2, true);
    l.step(ba, handed(a3), s3, true);
    l.step(verify, { status: 'verified', current: a3, accepted: a1 }, s3, false);
    l.step(complete, refused(a3), s3, false);
    l.step({ type: 'record-message-status', actionId: 'pending', digest, status: 'replied' },
      { status: 'verified', current: a3, accepted: a1 }, replied, true);
    l.step(complete, { status: 'pruned', current: a3, removed: 1 }, completed, true);
    l.step(complete, { status: 'pruned', current: a3, removed: 0 }, completed, false);
    l.step(verify, refused(a3), completed, false);
  });
});
