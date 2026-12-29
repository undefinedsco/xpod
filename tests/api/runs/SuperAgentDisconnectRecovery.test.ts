import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  applySupervisorControl, SUPERVISOR_LEASE_MS, type SupervisorControlOperation,
} from '../../../src/api/runs/SuperAgentControl';

const macbook = { instanceId: 'macbook-controller', generation: 1 };
const successor = { instanceId: 'other-controller', generation: 2 };
const route = { executionDeviceId: 'other-device', runner: 'pi:pi' };
const start = Date.parse('2026-12-27T08:00:00.000Z');
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

// These are journal fixtures, not connected devices or actual Worker records.
// The reducer can match admitted work IDs/digests but cannot load Worker tasks,
// prove their runtime status, or establish end-to-end exactly-once execution.
const work = [
  { workKey: 'worker-build', taskId: 'task/build', runId: 'run/build', instruction: 'Build existing task' },
  { workKey: 'worker-test', taskId: 'task/test', runId: 'run/test', instruction: 'Test existing task' },
];
const admissions = work.map(item => ({
  type: 'admit', from: macbook, action: 'dispatch', actionId: item.workKey, digest: hash(item),
} as const));
const message = {
  runId: work[0].runId, messageId: 'progress-query', targetDeviceId: 'worker-device', attemptId: 'original-attempt',
};
const messageAction = {
  type: 'admit', from: macbook, action: 'message', actionId: 'query-build-progress',
  digest: hash(message), capabilityDigest: 'a'.repeat(64), message,
} as const;

function disconnectedMacbook() {
  let raw: string | undefined;
  let timestamp = start;
  const apply = (operation: SupervisorControlOperation) => {
    const outcome = applySupervisorControl(raw, operation, new Date(timestamp));
    if (outcome.next) raw = JSON.stringify(outcome.next);
    return outcome;
  };
  apply({ type: 'claim', instanceId: macbook.instanceId, route: { executionDeviceId: 'macbook' } });
  for (const admission of admissions) expect(apply(admission).result.status).toBe('admitted');
  expect(apply(messageAction).result.status).toBe('admitted');
  // Disconnection is represented solely by absence of renewal operations.
  return { apply, raw: () => raw!, at: (elapsed: number) => { timestamp = start + elapsed; } };
}

function takeOver(log: ReturnType<typeof disconnectedMacbook>) {
  log.at(SUPERVISOR_LEASE_MS);
  expect(log.apply({ type: 'claim', instanceId: successor.instanceId, route }).result)
    .toMatchObject({ current: successor, recoveryPending: true, route });
}

function recoverySnapshot(log: ReturnType<typeof disconnectedMacbook>) {
  const result = log.apply({ type: 'read-recovery', from: successor }).result;
  if (result.status !== 'current' || result.journalDigest === undefined || result.pendingActions === undefined) {
    throw new Error('Expected a current controller recovery snapshot');
  }
  return { ...result, journalDigest: result.journalDigest, pendingActions: result.pendingActions };
}

function recover(log: ReturnType<typeof disconnectedMacbook>) {
  const snapshot = recoverySnapshot(log);
  expect(snapshot.journalDigest).toMatch(/^[a-f0-9]{64}$/);
  expect(log.apply({ type: 'reconcile', from: successor, journalDigest: snapshot.journalDigest }).result)
    .toMatchObject({ status: 'current', recoveryPending: false });
}

describe('offline MacBook disconnection journal recovery', () => {
  it.each([0, 1])('allows takeover at expiry + %i ms, but refuses one millisecond before expiry', offset => {
    const log = disconnectedMacbook();
    const original = log.raw();
    log.at(SUPERVISOR_LEASE_MS - 1);
    const early = log.apply({ type: 'claim', instanceId: successor.instanceId, route });
    expect(early.result).toMatchObject({ status: 'refused', current: macbook });
    expect(early.next).toBeUndefined();
    expect(log.raw()).toBe(original);
    log.at(SUPERVISOR_LEASE_MS + offset);
    expect(log.apply({ type: 'claim', instanceId: macbook.instanceId }).result.status).toBe('refused');
    expect(log.apply({ type: 'claim', instanceId: successor.instanceId, route }).result)
      .toMatchObject({ status: 'current', current: successor, recoveryPending: true, route });
    const claimed = log.raw();
    // A second claimant evaluated against the freshly persisted snapshot loses.
    expect(log.apply({ type: 'claim', instanceId: 'competing-controller' }).result.status).toBe('refused');
    expect(log.raw()).toBe(claimed);
  });

  it('matches every pending admission to the original work inventory before permitting dispatch replay', () => {
    const log = disconnectedMacbook();
    takeOver(log);
    const snapshot = recoverySnapshot(log);
    expect(snapshot.pendingActions).toEqual([...admissions, messageAction].map(admission => ({
      actionId: admission.actionId, action: admission.action, digest: admission.digest, from: macbook,
    })));
    for (const item of work) {
      expect(snapshot.pendingActions?.find(action => action.actionId === item.workKey)?.digest).toBe(hash(item));
    }
    // Recovery has IDs/digests, not a fabricated live task inventory.
    expect(JSON.stringify(snapshot)).not.toContain(work[0].instruction);
    const recovering = log.raw();
    for (const admission of admissions) {
      expect(log.apply({ ...admission, from: successor }).result.status).toBe('refused');
    }
    expect(log.raw()).toBe(recovering);
    expect(log.apply({ type: 'reconcile', from: successor, journalDigest: snapshot.journalDigest }).result.status)
      .toBe('current');
    const recovered = log.raw();
    for (const admission of admissions) {
      for (let retry = 0; retry < 3; retry++) {
        const duplicate = log.apply({ ...admission, from: successor });
        expect(duplicate.result).toMatchObject({ status: 'duplicate', current: successor, accepted: macbook });
        expect(duplicate.next).toBeUndefined();
      }
      expect(log.apply({ ...admission, from: successor, digest: hash('changed task') }).result.status).toBe('refused');
    }
    expect(log.raw()).toBe(recovered);
    expect(JSON.parse(recovered).entries.filter((entry: { action?: string }) => entry.action === 'dispatch')).toHaveLength(2);
  });

  it('requires a fresh recovery snapshot when an admitted Worker receipt arrives during disconnection', () => {
    const log = disconnectedMacbook();
    takeOver(log);
    const snapshot = recoverySnapshot(log);
    expect(log.apply({ type: 'verify', action: 'message', actionId: messageAction.actionId,
      digest: messageAction.digest, capabilityDigest: messageAction.capabilityDigest }).result.status).toBe('verified');
    expect(log.apply({ type: 'record-message-status', actionId: messageAction.actionId,
      digest: messageAction.digest, status: 'received' }).result.status).toBe('verified');
    expect(log.apply({ type: 'reconcile', from: successor, journalDigest: snapshot.journalDigest }).result.status)
      .toBe('refused');
    const fresh = recoverySnapshot(log);
    expect(fresh.pendingActions).toEqual(snapshot.pendingActions);
    expect(fresh.journalDigest).not.toBe(snapshot.journalDigest);
    recover(log);
    const storedMessage = JSON.parse(log.raw()).entries.find((entry: { id: string }) => entry.id === messageAction.actionId);
    expect(storedMessage.message).toEqual({ ...message, status: 'received' });
  });

  it('refuses writes from the returning MacBook while exact old retries leave the ledger unchanged', () => {
    const log = disconnectedMacbook();
    takeOver(log);
    recover(log);
    const beforeReturn = log.raw();
    const staleWrites: SupervisorControlOperation[] = [
      { type: 'renew', from: macbook },
      { type: 'claim', instanceId: macbook.instanceId },
      { type: 'handoff', from: macbook, to: 'third-controller', operationId: 'stale-handoff' },
      { type: 'read-recovery', from: macbook },
      { ...admissions[0], actionId: 'duplicate-task-new-key' },
      { ...admissions[0], digest: hash('changed task') },
      { ...messageAction, actionId: 'stale-new-message' },
      { type: 'authorize-receipt', from: macbook, actionId: messageAction.actionId, capabilityDigest: 'b'.repeat(64) },
    ];
    for (const operation of staleWrites) {
      const refused = log.apply(operation);
      expect(refused.result.status).toBe('refused');
      expect(refused.next).toBeUndefined();
      expect(log.raw()).toBe(beforeReturn);
    }
    // An exact admitted retry is a read-only duplicate, not authority to dispatch new work.
    for (const admission of admissions) {
      expect(log.apply(admission).result).toMatchObject({ status: 'duplicate', accepted: macbook });
    }
    expect(log.raw()).toBe(beforeReturn);
    expect(log.apply({ type: 'read' }).result).toMatchObject({ current: successor, route, recoveryPending: false });
  });
});
