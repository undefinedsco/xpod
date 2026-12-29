import { describe, expect, it } from 'vitest';
import { applySupervisorControl, type SupervisorControlOperation } from '../../../src/api/runs/SuperAgentControl';

const epoch = Date.parse('2026-01-01T00:00:00Z');
const iso = (ms: number) => new Date(epoch + ms).toISOString();
const a = { instanceId: 'a', generation: 1 };
const b = { instanceId: 'b', generation: 2 };
const action = { type: 'admit', from: a, actionId: 'one', action: 'dispatch', digest: 'e'.repeat(64) } as const;
const step = (state: unknown, op: SupervisorControlOperation, millis = 0) =>
  applySupervisorControl(JSON.stringify(state), op, new Date(epoch + millis));
const claim = (instanceId: string) => ({ type: 'claim', instanceId } as const);
const first = () => step(undefined, claim('a')).next!;

describe('server-clock SuperAgent ownership', () => {
  it('uses two minutes, keeps claim idempotent and only renews the exact live generation', () => {
    const initial = first();
    expect(initial.leaseExpiresAt?.toISOString()).toBe(iso(120_000));
    expect(step(initial, claim('a'), 1)).not.toHaveProperty('next');
    expect(step(initial, claim('b'), 119_999)).toMatchObject({ result: { status: 'refused' } });
    expect(step(initial, { type: 'renew', from: { ...a, generation: 2 } }, 30_000).next).toBeUndefined();
    const renewed = step(initial, { type: 'renew', from: a }, 30_000);
    expect(renewed.result).toMatchObject({ status: 'current', current: a, leaseExpiresAt: iso(150_000) });
    expect(step(renewed.next, claim('b'), 130_000).next).toBeUndefined();
    expect(step(renewed.next, { type: 'renew', from: a }, 2_000).next).toBeUndefined();
  });

  it('treats expiry as eligibility only and fences all new decisions by the former owner', () => {
    const initial = first();
    expect(step(initial, { type: 'read' }, 120_000)).toMatchObject({ result: { current: a, expired: true } });
    for (const op of [action, claim('a'), { type: 'renew', from: a },
      { type: 'handoff', from: a, to: 'b', operationId: 'op' },
      { type: 'grant-reviewer', from: a, scope: { target: 'a'.repeat(64), reviewer: 'b'.repeat(64) } },
    ] as const) {
      const rejected = step(initial, op, 120_000);
      expect(rejected.result.status).toBe('refused');
      expect(rejected.next).toBeUndefined();
    }
    const won = step(initial, claim('b'), 120_000);
    expect(won.result).toMatchObject({ current: b, recoveryPending: true, leaseExpiresAt: iso(240_000) });
    expect(step(won.next, claim('c'), 120_001).next).toBeUndefined();
    expect(step(won.next, action, 120_002).next).toBeUndefined();
    expect(step(won.next, { type: 'renew', from: a }, 120_002).next).toBeUndefined();
  });

  it('keeps the action journal and checks the recovered version before resuming', () => {
    const admitted = step(first(), action).next!;
    const next = step(admitted, claim('b'), 120_000).next!;
    const forB = { ...action, from: b, actionId: 'two' };
    expect(step(next, forB, 120_001).result.status).toBe('refused');
    expect(step(next, { type: 'read-recovery', from: a }, 120_002).result.status).toBe('refused');
    const snapshot = step(next, { type: 'read-recovery', from: b }, 120_002).result;
    expect(snapshot).toMatchObject({ status: 'current', pendingActions: [
      { actionId: action.actionId, action: 'dispatch', digest: action.digest, from: a },
    ] });
    if (snapshot.status !== 'current' || !snapshot.journalDigest) throw new Error('missing recovery journal');
    const resume = { type: 'reconcile', from: b, journalDigest: snapshot.journalDigest } as const;
    expect(step(next, { ...resume, journalDigest: 'f'.repeat(64) }, 120_003).next).toBeUndefined();
    const changed = step(next, { type: 'complete-action', action: 'dispatch', actionId: 'one', digest: action.digest }, 120_004);
    expect(step(changed.next, resume, 120_005).next).toBeUndefined();
    const ready = step(next, resume, 120_005);
    expect(ready.result).toMatchObject({ status: 'current', current: b, recoveryPending: false });
    expect(step(ready.next, forB, 120_006).result.status).toBe('admitted');
  });

  it('requires an explicit fenced recovery of legacy controllers', () => {
    const legacy = { current: a, entries: [] };
    const recover = { type: 'recover-legacy', from: a, instanceId: 'b' } as const;
    expect(step(legacy, claim('b'), 1_000_000).result.status).toBe('refused');
    expect(step(legacy, { ...recover, from: b }).next).toBeUndefined();
    expect(step(first(), recover).next).toBeUndefined();
    expect(step(legacy, recover).next).toMatchObject({ current: b, recoveryPending: true });
    expect(step(legacy, { type: 'renew', from: a }).result).toMatchObject({ current: a, leaseExpiresAt: iso(120_000) });
  });

  it('gives voluntary successors their own window and never extends it by replay', () => {
    const handoff = { type: 'handoff', from: a, to: 'b', operationId: 'test' } as const;
    const transferred = step(first(), handoff, 60_000).next!;
    expect(transferred.leaseExpiresAt?.toISOString()).toBe(iso(180_000));
    expect(transferred.recoveryPending).toBe(false);
    expect(step(transferred, handoff, 90_000).next).toBeUndefined();
  });

  it('rejects malformed lease metadata and generation overflow', () => {
    for (const invalid of [null, 0, 'not-a-date', '2026-02-31T00:00:00.000Z', {}, '']) {
      expect(() => step({ current: a, entries: [], leaseExpiresAt: invalid }, claim('b'))).toThrow();
    }
    expect(() => step({ ...first(), recoveryPending: 'false' }, claim('b'))).toThrow();
    expect(() => step({ ...first(), current: { ...a, generation: Number.MAX_SAFE_INTEGER } }, claim('b'), 120_000)).toThrow();
  });
});
