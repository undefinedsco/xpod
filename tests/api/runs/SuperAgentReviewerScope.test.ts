import { describe, expect, it } from 'vitest';
import { applySupervisorControl, type SupervisorControlOperation } from '../../../src/api/runs/SuperAgentControl';

const reviewer = 'a'.repeat(64);
const target = 'b'.repeat(64);
const otherTarget = 'c'.repeat(64);
const first = { instanceId: 'superagent-a', generation: 1 };
const second = { instanceId: 'superagent-b', generation: 2 };

function ledger() {
  let record: string | undefined;
  return (operation: SupervisorControlOperation) => {
    const { result, next } = applySupervisorControl(record, operation);
    if (next) record = JSON.stringify(next);
    return result;
  };
}

describe('SuperAgent reviewer scope', () => {
  it('authorizes only the exact Worker and revokes the grant on ownership transfer', () => {
    const apply = ledger();
    const scope = { reviewer, target };
    apply({ type: 'claim', instanceId: first.instanceId });
    expect(apply({ type: 'read-reviewer', scope }).status).toBe('refused');
    expect(apply({ type: 'grant-reviewer', from: first, scope }).status).toBe('current');
    expect(apply({ type: 'read-reviewer', scope }).status).toBe('current');
    expect(apply({ type: 'read-reviewer', scope: { reviewer, target: otherTarget } }).status).toBe('refused');

    const message = { type: 'admit', action: 'message', actionId: 'message', digest: 'd'.repeat(64) } as const;
    expect(apply({ ...message, from: first, reviewerScope: scope }).status).toBe('admitted');
    expect(apply({ ...message, from: first, reviewerScope: scope }).status).toBe('duplicate');
    expect(apply({ ...message, from: first, action: 'cancel', reviewerScope: scope }).status).toBe('refused');

    apply({ type: 'handoff', from: first, to: second.instanceId, operationId: 'transfer' });
    expect(apply({ type: 'grant-reviewer', from: first, scope }).status).toBe('refused');
    expect(apply({ type: 'read-reviewer', scope }).status).toBe('refused');
    expect(apply({ ...message, actionId: 'late', from: second, reviewerScope: scope }).status).toBe('refused');
    expect(apply({ type: 'verify', action: 'message', actionId: 'message', digest: message.digest }).status).toBe('verified');
    expect(apply({ type: 'grant-reviewer', from: second, scope }).status).toBe('current');
    expect(apply({ ...message, actionId: 'second', from: second, reviewerScope: scope }).status).toBe('admitted');
  });

  it('binds a relay capability to one admitted message and refuses key replacement', () => {
    const apply = ledger();
    apply({ type: 'claim', instanceId: first.instanceId });
    const message = {
      type: 'admit', from: first, action: 'message', actionId: 'question', digest: 'd'.repeat(64),
      capabilityDigest: 'e'.repeat(64),
    } as const;
    expect(apply(message).status).toBe('admitted');
    expect(apply(message).status).toBe('duplicate');
    expect(apply({ ...message, capabilityDigest: 'f'.repeat(64) }).status).toBe('refused');
    const verify = { type: 'verify', action: message.action, actionId: message.actionId, digest: message.digest } as const;
    expect(apply({ ...verify, capabilityDigest: message.capabilityDigest }).status).toBe('verified');
    expect(apply({ ...verify, capabilityDigest: 'f'.repeat(64) }).status).toBe('refused');
    expect(apply({ ...verify, actionId: 'other-message', capabilityDigest: message.capabilityDigest }).status).toBe('refused');
  });

  it('lets the current controller read the reviewer receipt without authorizing a send', () => {
    const apply = ledger();
    apply({ type: 'claim', instanceId: first.instanceId });
    const actionId = 'reviewer-message';
    const digest = 'd'.repeat(64);
    const receiptKey = 'e'.repeat(64);
    apply({ type: 'admit', from: first, action: 'message', actionId, digest, capabilityDigest: 'a'.repeat(64) });
    expect(apply({ type: 'authorize-receipt', from: first, actionId, capabilityDigest: receiptKey }))
      .toMatchObject({ status: 'receipt-authorized', digest });
    const verify = { type: 'verify', action: 'message', actionId, digest, capabilityDigest: receiptKey } as const;
    expect(apply({ ...verify, messageAccess: 'send' }).status).toBe('refused');
    expect(apply({ ...verify, messageAccess: 'receipt' }).status).toBe('verified');

    apply({ type: 'handoff', from: first, to: second.instanceId, operationId: 'receipt-transfer' });
    expect(apply({ ...verify, messageAccess: 'receipt' }).status).toBe('refused');
    expect(apply({ type: 'authorize-receipt', from: first, actionId, capabilityDigest: receiptKey }).status).toBe('refused');
    const successorKey = 'f'.repeat(64);
    expect(apply({ type: 'authorize-receipt', from: second, actionId, capabilityDigest: successorKey })
      .status).toBe('receipt-authorized');
    expect(apply({ ...verify, capabilityDigest: successorKey, messageAccess: 'receipt' }).status).toBe('verified');
  });

  it('keeps message lineage and advances its durable receipt status without reopening it', () => {
    const apply = ledger();
    apply({ type: 'claim', instanceId: first.instanceId });
    const actionId = 'target-bound-message';
    const digest = 'd'.repeat(64);
    const message = {
      runId: 'task/example/2026/12/06/runs.ttl#run_target', targetDeviceId: 'mini', attemptId: 'attempt',
      messageId: 'question', senderRunId: 'task/reviewer/2026/12/06/runs.ttl#run_reviewer',
    };
    expect(apply({ type: 'admit', from: first, action: 'message', actionId, digest, message }).status).toBe('admitted');
    expect(apply({ type: 'admit', from: first, action: 'message', actionId, digest,
      message: { ...message, senderRunId: 'task/other/2026/12/06/runs.ttl#run_other' } }).status).toBe('refused');
    const read = () => apply({ type: 'authorize-receipt', from: first, actionId, capabilityDigest: 'f'.repeat(64) });
    expect(read()).toMatchObject({ messageStatus: 'admitted' });
    apply({ type: 'record-message-status', actionId, digest, status: 'received' });
    expect(read()).toMatchObject({ messageStatus: 'received' });
    apply({ type: 'record-message-status', actionId, digest, status: 'replied' });
    apply({ type: 'record-message-status', actionId, digest, status: 'queued' });
    expect(read()).toMatchObject({ messageStatus: 'replied' });
  });

  it('prunes completed actions by completion (never by generation), prunes expired reviewer grants, and keeps only the latest handoff pointer', () => {
    let record: string | undefined;
    const apply = (operation: SupervisorControlOperation) => {
      const { result, next } = applySupervisorControl(record, operation);
      if (next) record = JSON.stringify(next);
      return result;
    };
    const third = { instanceId: 'superagent-c', generation: 3 };
    const scope = { reviewer, target };
    const digest = 'd'.repeat(64);
    const runId = 'task/example/2026/12/06/runs.ttl#run_target';

    expect(apply({ type: 'claim', instanceId: first.instanceId, route: { runner: 'pi:pi', executionDeviceId: 'mini-a' } }))
      .toMatchObject({ status: 'current', current: first, route: { runner: 'pi:pi', executionDeviceId: 'mini-a' } });
    expect(apply({ type: 'grant-reviewer', from: first, scope }).status).toBe('current');
    expect(apply({ type: 'admit', from: first, action: 'dispatch', actionId: 'dispatch-1', digest }).status).toBe('admitted');
    expect(apply({
      type: 'admit', from: first, action: 'message', actionId: 'msg-inflight', digest,
      message: { runId, targetDeviceId: 'mini', attemptId: 'attempt-1', messageId: 'm1' },
    }).status).toBe('admitted');
    expect(apply({
      type: 'admit', from: first, action: 'message', actionId: 'msg-done', digest,
      message: { runId, targetDeviceId: 'mini', attemptId: 'attempt-1', messageId: 'm2' },
    }).status).toBe('admitted');

    // Handoff A -> B: old reviewer grant pruned, handoff pointer recorded, old-gen actions retained!
    expect(apply({
      type: 'handoff', from: first, to: second.instanceId, operationId: 'handoff-1',
      route: { runner: 'acp:claude', executionDeviceId: 'mini-b' },
    })).toMatchObject({ status: 'handed-off', current: second, route: { runner: 'acp:claude', executionDeviceId: 'mini-b' } });
    const afterFirstHandoff = JSON.parse(record!) as { entries: Array<{ type: string; id: string }> };
    expect(afterFirstHandoff.entries.some(e => e.type === 'reviewer')).toBe(false);
    expect(afterFirstHandoff.entries.filter(e => e.type === 'handoff').map(e => e.id)).toEqual(['handoff-1']);
    expect(afterFirstHandoff.entries.filter(e => e.type === 'action').map(e => e.id))
      .toEqual(['dispatch-1', 'msg-inflight', 'msg-done']);

    // Old-generation message cannot be pruned while still admitted/received or without message metadata.
    expect(apply({ type: 'admit', from: second, action: 'message', actionId: 'msg-bare', digest }).status).toBe('admitted');
    expect(apply({ type: 'complete-action', action: 'message', actionId: 'msg-bare', digest }).status).toBe('refused');
    expect(apply({ type: 'complete-action', action: 'message', actionId: 'msg-inflight', digest }).status).toBe('refused');
    expect(apply({ type: 'record-message-status', actionId: 'msg-inflight', digest, status: 'received' }).status).toBe('verified');
    expect(apply({ type: 'complete-action', action: 'message', actionId: 'msg-inflight', digest }).status).toBe('refused');

    // Old-generation message CAN be pruned once replied; non-message action pruned once confirmed.
    expect(apply({ type: 'record-message-status', actionId: 'msg-done', digest, status: 'replied' }).status).toBe('verified');
    expect(apply({ type: 'prune-completed-messages', runId })).toMatchObject({ status: 'pruned', removed: 1 });
    expect(apply({ type: 'complete-action', action: 'dispatch', actionId: 'dispatch-1', digest }))
      .toMatchObject({ status: 'pruned', removed: 1 });
    // Idempotent repeat prune removes 0 without error.
    expect(apply({ type: 'complete-action', action: 'dispatch', actionId: 'dispatch-1', digest }))
      .toMatchObject({ status: 'pruned', removed: 0 });

    // Second handoff B -> C keeps ONLY the latest handoff pointer and still retains msg-inflight!
    expect(apply({ type: 'grant-reviewer', from: second, scope }).status).toBe('current');
    expect(apply({
      type: 'handoff', from: second, to: third.instanceId, operationId: 'handoff-2',
      route: { runner: 'acp:codex', executionDeviceId: 'mini-c' },
    })).toMatchObject({ status: 'handed-off', current: third, route: { runner: 'acp:codex', executionDeviceId: 'mini-c' } });
    const afterSecondHandoff = JSON.parse(record!) as { entries: Array<{ type: string; id: string }> };
    expect(afterSecondHandoff.entries.some(e => e.type === 'reviewer')).toBe(false);
    expect(afterSecondHandoff.entries.filter(e => e.type === 'handoff').map(e => e.id)).toEqual(['handoff-2']);
    expect(afterSecondHandoff.entries.filter(e => e.type === 'action').map(e => e.id)).toEqual(['msg-inflight', 'msg-bare']);
    // Reading state preserves latest controller route.
    expect(apply({ type: 'read' })).toMatchObject({
      status: 'current', current: third, route: { runner: 'acp:codex', executionDeviceId: 'mini-c' },
    });
  });
});
