import { describe, expect, it } from 'vitest';
import {
  applySupervisorControl, SUPERVISOR_LEASE_MS, SUPERVISOR_REVIEW_TTL_MS,
  type SupervisorControlOperation,
} from '../../../src/api/runs/SuperAgentControl';

const first = { instanceId: 'primary', generation: 1 };
const second = { instanceId: 'successor', generation: 2 };
const scope = { reviewer: 'a'.repeat(64), target: 'b'.repeat(64) };
const replacement = { ...scope, reviewer: 'c'.repeat(64) };
const evidenceDigest = 'd'.repeat(64);
const decisionDigest = 'e'.repeat(64);
const reportId = 'reports/review#original';
const summary = 'Private independent review detail';
const binding = { from: first, scope, evidenceDigest };
const dispatch = { type: 'admit', from: first, action: 'dispatch', actionId: 'same-work-key', digest: 'f'.repeat(64) } as const;

function journal() {
  let raw: string | undefined;
  let time = Date.parse('2026-12-27T00:00:00.000Z');
  const apply = (operation: SupervisorControlOperation) => {
    const outcome = applySupervisorControl(raw, operation, new Date(time));
    if (outcome.next) raw = JSON.stringify(outcome.next);
    return outcome;
  };
  apply({ type: 'claim', instanceId: first.instanceId });
  return {
    apply,
    raw: () => raw!,
    advance: (ms: number) => { time += ms; },
    now: () => new Date(time),
    grant: () => apply({ type: 'grant-reviewer', ...binding }),
    decide: () => {
      apply({ type: 'grant-reviewer', ...binding });
      apply({ type: 'record-opinion', ...binding, opinion: 'approved', summary });
      return apply({ type: 'commit-review', ...binding, decisionDigest, reportId });
    },
  };
}

function reviewReceipt(outcome: ReturnType<typeof applySupervisorControl>) {
  if (outcome.result.status !== 'current' || outcome.result.review === undefined) {
    throw new Error('Expected a current independent review receipt');
  }
  return outcome.result.review;
}

function recoverySnapshot(outcome: ReturnType<typeof applySupervisorControl>) {
  const result = outcome.result;
  if (result.status !== 'current' || result.journalDigest === undefined || result.pendingActions === undefined) {
    throw new Error('Expected a current controller recovery snapshot');
  }
  return { ...result, journalDigest: result.journalDigest, pendingActions: result.pendingActions };
}

function reconcile(log: ReturnType<typeof journal>, from = second) {
  const snapshot = recoverySnapshot(log.apply({ type: 'read-recovery', from }));
  expect(snapshot.journalDigest).toMatch(/^[a-f0-9]{64}$/);
  expect(log.apply({ type: 'reconcile', from, journalDigest: snapshot.journalDigest }).result)
    .toMatchObject({ status: 'current', recoveryPending: false });
  return snapshot;
}

describe('SuperAgent recovery, independent review and dispatch replay', () => {
  it('preserves immutable decisions and original work keys through voluntary A → B → A handoff', () => {
    const log = journal();
    const decision = reviewReceipt(log.decide());
    log.apply(dispatch);
    log.apply({ type: 'handoff', from: first, to: second.instanceId, operationId: 'to-successor' });
    const third = { instanceId: first.instanceId, generation: 3 };
    log.apply({ type: 'handoff', from: second, to: third.instanceId, operationId: 'back-to-primary' });
    expect(reviewReceipt(log.apply({ type: 'inspect-review', ...binding, from: third }))).toEqual(decision);
    expect(reviewReceipt(log.apply({ type: 'commit-review', ...binding, from: third, decisionDigest, reportId })))
      .toEqual(decision);
    expect(log.apply({ type: 'commit-review', ...binding, from: third, decisionDigest, reportId: 'other' }).result.status)
      .toBe('refused');
    expect(log.apply({ type: 'record-opinion', ...binding, from: third, opinion: 'rejected', summary }).result.status)
      .toBe('refused');
    expect(log.apply({ ...dispatch, from: third }).result).toMatchObject({ status: 'duplicate', accepted: first });
    expect(log.apply({ ...dispatch, from: third, digest: '0'.repeat(64) }).result.status).toBe('refused');
    for (const from of [first, second]) {
      expect(log.apply({ type: 'inspect-review', ...binding, from }).result.status).toBe('refused');
      expect(log.apply({ type: 'commit-review', ...binding, from, decisionDigest, reportId }).result.status).toBe('refused');
      expect(log.apply({ ...dispatch, from, actionId: 'stale-new-work' }).result.status).toBe('refused');
    }
  });

  it('fences expired and unreconciled controllers, then resumes original work and historical decisions', () => {
    const log = journal();
    const decision = reviewReceipt(log.decide());
    log.apply(dispatch);
    log.advance(SUPERVISOR_LEASE_MS);
    for (const operation of [
      { type: 'renew', from: first },
      { type: 'record-opinion', ...binding, opinion: 'approved', summary },
      { type: 'commit-review', ...binding, decisionDigest, reportId },
      dispatch,
    ] satisfies SupervisorControlOperation[]) expect(log.apply(operation).result.status).toBe('refused');
    expect(log.apply({ type: 'claim', instanceId: second.instanceId }).result)
      .toMatchObject({ current: second, recoveryPending: true });
    const retained = JSON.parse(log.raw()).entries;
    expect(retained.filter((entry: { type: string }) => entry.type === 'review')).toHaveLength(1);
    for (const operation of [
      { type: 'grant-reviewer', ...binding, from: second },
      { type: 'inspect-review', ...binding, from: second },
      { type: 'record-opinion', ...binding, from: second, opinion: 'approved', summary },
      { type: 'commit-review', ...binding, from: second, decisionDigest, reportId },
      { ...dispatch, from: second },
    ] satisfies SupervisorControlOperation[]) expect(log.apply(operation).result.status).toBe('refused');
    const snapshot = reconcile(log);
    expect(snapshot.pendingActions).toEqual([{ actionId: dispatch.actionId, action: 'dispatch', digest: dispatch.digest, from: first }]);
    for (const privateValue of [summary, reportId, decisionDigest, scope.reviewer, evidenceDigest]) {
      expect(JSON.stringify(snapshot)).not.toContain(privateValue);
    }
    expect(reviewReceipt(log.apply({ type: 'inspect-review', ...binding, from: second }))).toEqual(decision);
    expect(log.apply({ ...dispatch, from: second }).result).toMatchObject({ status: 'duplicate', accepted: first });
    expect(log.apply({ type: 'record-opinion', ...binding, opinion: 'rejected', summary }).result.status).toBe('refused');
    expect(log.apply({ type: 'commit-review', ...binding, decisionDigest, reportId }).result.status).toBe('refused');
    expect(log.apply({ ...dispatch, actionId: 'stale-new-work' }).result.status).toBe('refused');
  });

  it('fingerprints review opinion and decision state without returning their content', () => {
    const log = journal();
    log.decide();
    log.advance(SUPERVISOR_LEASE_MS);
    log.apply({ type: 'claim', instanceId: second.instanceId });
    const snapshot = recoverySnapshot(log.apply({ type: 'read-recovery', from: second }));
    for (const change of [{ summary: 'Different private content' }, { decisionDigest: '0'.repeat(64) }, { opinion: 'rejected' }]) {
      const state = JSON.parse(log.raw());
      Object.assign(state.entries.find((entry: { type: string }) => entry.type === 'review'), change);
      const changedRaw = JSON.stringify(state);
      const fresh = recoverySnapshot(applySupervisorControl(changedRaw, { type: 'read-recovery', from: second }, log.now()));
      expect(fresh.journalDigest).not.toBe(snapshot.journalDigest);
      expect(applySupervisorControl(changedRaw, {
        type: 'reconcile', from: second, journalDigest: snapshot.journalDigest,
      }, log.now()).result.status).toBe('refused');
    }
  });

  it('rejects a recovery snapshot after completion bookkeeping changes the pending work', () => {
    const log = journal();
    log.decide();
    log.apply(dispatch);
    log.advance(SUPERVISOR_LEASE_MS);
    log.apply({ type: 'claim', instanceId: second.instanceId });
    const snapshot = recoverySnapshot(log.apply({ type: 'read-recovery', from: second }));
    expect(log.apply({ type: 'complete-action', actionId: dispatch.actionId, action: 'dispatch', digest: dispatch.digest }).result.status)
      .toBe('pruned');
    expect(log.apply({ type: 'reconcile', from: second, journalDigest: snapshot.journalDigest }).result.status).toBe('refused');
    reconcile(log);
    expect(reviewReceipt(log.apply({ type: 'inspect-review', ...binding, from: second }))?.decisionDigest).toBe(decisionDigest);
  });

  it('replaces an expired reviewer Run while keeping the controller lease live and rejecting delayed old opinions', () => {
    const log = journal();
    log.grant();
    for (let elapsed = 0; elapsed < SUPERVISOR_REVIEW_TTL_MS; elapsed += 100_000) {
      log.advance(100_000);
      expect(log.apply({ type: 'renew', from: first }).result.status).toBe('current');
    }
    expect(log.apply({ type: 'record-opinion', ...binding, opinion: 'approved', summary }).result.status).toBe('refused');
    expect(log.grant().result.status).toBe('refused');
    expect(log.apply({ type: 'grant-reviewer', ...binding, scope: replacement }).result.status).toBe('current');
    expect(log.apply({ type: 'record-opinion', ...binding, opinion: 'approved', summary }).result.status).toBe('refused');
    expect(log.apply({ type: 'commit-review', ...binding, decisionDigest, reportId }).result.status).toBe('refused');
    expect(log.apply({ type: 'record-opinion', ...binding, scope: replacement, opinion: 'approved', summary }).result.status)
      .toBe('current');
    expect(reviewReceipt(log.apply({ type: 'commit-review', ...binding, scope: replacement, decisionDigest, reportId })))
      .toMatchObject({ scope: replacement, decisionDigest });
  });

  it('requires a new reviewer Run after crash recovery while preserving the superseded candidate', () => {
    const log = journal();
    log.grant();
    log.advance(SUPERVISOR_LEASE_MS);
    log.apply({ type: 'claim', instanceId: second.instanceId });
    reconcile(log);
    expect(log.apply({ type: 'grant-reviewer', ...binding, from: second }).result.status).toBe('refused');
    expect(log.apply({ type: 'grant-reviewer', ...binding, from: second, scope: replacement }).result.status).toBe('current');
    expect(log.apply({ type: 'record-opinion', ...binding, from: second, opinion: 'approved', summary }).result.status).toBe('refused');
    expect(JSON.parse(log.raw()).entries.filter((entry: { type: string }) => entry.type === 'review')).toHaveLength(2);
  });

  it('preserves reviews and work keys when explicitly recovering a legacy journal', () => {
    const log = journal();
    const decision = reviewReceipt(log.decide());
    log.apply(dispatch);
    const state = JSON.parse(log.raw());
    delete state.leaseExpiresAt;
    delete state.recoveryPending;
    const recovered = applySupervisorControl(JSON.stringify(state), {
      type: 'recover-legacy', from: first, instanceId: second.instanceId,
    }, log.now());
    expect(recovered.result).toMatchObject({ current: second, recoveryPending: true });
    const raw = JSON.stringify(recovered.next);
    const snapshot = recoverySnapshot(applySupervisorControl(raw, { type: 'read-recovery', from: second }, log.now()));
    const reconciled = applySupervisorControl(raw, {
      type: 'reconcile', from: second, journalDigest: snapshot.journalDigest,
    }, log.now());
    const restored = JSON.stringify(reconciled.next);
    expect(reviewReceipt(applySupervisorControl(restored, { type: 'inspect-review', ...binding, from: second }, log.now())))
      .toEqual(decision);
    expect(applySupervisorControl(restored, { ...dispatch, from: second }, log.now()).result)
      .toMatchObject({ status: 'duplicate', accepted: first });
  });

  it('routes message receipts and pruning by category even when a review has the same ID', () => {
    const log = journal();
    const decision = reviewReceipt(log.decide());
    const actionId = JSON.parse(log.raw()).entries.find((entry: { type: string }) => entry.type === 'review').id;
    const message = { runId: 'worker-run', messageId: 'inbox-message', targetDeviceId: 'device', attemptId: 'attempt' };
    const capabilityDigest = '1'.repeat(64);
    expect(log.apply({ ...dispatch, actionId, action: 'message', message, capabilityDigest }).result.status).toBe('admitted');
    expect(log.apply({ type: 'authorize-receipt', from: first, actionId, capabilityDigest: '2'.repeat(64) }).result.status)
      .toBe('receipt-authorized');
    expect(log.apply({ type: 'record-message-status', actionId, digest: dispatch.digest, status: 'replied' }).result.status)
      .toBe('verified');
    expect(log.apply({ type: 'verify', actionId, action: 'message', digest: dispatch.digest,
      capabilityDigest: '2'.repeat(64), messageAccess: 'receipt' }).result.status).toBe('verified');
    expect(log.apply({ type: 'prune-completed-messages', runId: message.runId }).result)
      .toMatchObject({ status: 'pruned', removed: 1 });
    expect(reviewReceipt(log.apply({ type: 'inspect-review', ...binding }))).toEqual(decision);
  });

  it('keeps a review receipt when an action with the same ID is completed', () => {
    const log = journal();
    const decision = reviewReceipt(log.decide());
    const reviewId = JSON.parse(log.raw()).entries.find((entry: { type: string }) => entry.type === 'review').id;
    expect(log.apply({ ...dispatch, actionId: reviewId }).result.status).toBe('admitted');
    expect(log.apply({ type: 'verify', actionId: reviewId, action: 'dispatch', digest: dispatch.digest }).result.status)
      .toBe('verified');
    expect(log.apply({ type: 'complete-action', actionId: reviewId, action: 'message' }).result.status).toBe('refused');
    expect(log.apply({ type: 'complete-action', actionId: reviewId, action: 'dispatch' }).result)
      .toMatchObject({ status: 'pruned', removed: 1 });
    expect(reviewReceipt(log.apply({ type: 'inspect-review', ...binding }))).toEqual(decision);
    expect(log.apply({ type: 'complete-action', actionId: reviewId, action: 'dispatch' }).result)
      .toMatchObject({ status: 'pruned', removed: 0 });
    expect(log.apply({ type: 'handoff', from: first, to: second.instanceId, operationId: reviewId }).result.status)
      .toBe('handed-off');
    expect(reviewReceipt(log.apply({ type: 'inspect-review', ...binding, from: second }))).toEqual(decision);
  });
});
