import { describe, expect, it } from 'vitest';
import {
  canClaimRun,
  isDeviceOwnedRun,
  runExecutionRefusal,
  type RunRecordData,
} from '../../../src/api/runs/store';

const base: RunRecordData = {
  id: 'chat/default/2026/11/25/runs.ttl#run_one',
  thread: 'chat/default/index.ttl#thread',
  workspace: 'https://pod.test/work/',
  status: 'queued',
  runner: 'pi:pi',
  createdAt: 1,
  updatedAt: 1,
};
const input = { leaseOwner: 'legacy-worker', now: 110 };

describe('canonical Run claim admission', () => {
  it('claims a genuine legacy queued Run whose lease is free', () => {
    expect(canClaimRun(base, input)).toBe(true);
    expect(runExecutionRefusal(base)).toBeUndefined();
  });

  it.each(['pending', 'accepted'] as const)(
    'refuses a %s device-owned Run even though it is queued and lease-free',
    deliveryState => {
      const run = { ...base, deliveryState, executionDeviceId: 'fixture-device' };
      expect(isDeviceOwnedRun(run)).toBe(true);
      expect(canClaimRun(run, input)).toBe(false);
      expect(runExecutionRefusal(run)).toBe('device-owned');
    },
  );

  it('treats the derived device id alone as authoritative ownership evidence', () => {
    const run = { ...base, executionDeviceId: 'fixture-device' };
    expect(canClaimRun(run, input)).toBe(false);
    expect(runExecutionRefusal(run)).toBe('device-owned');
  });

  it('does not let a foreign lease-holder or a cancelled Run bypass the refusal', () => {
    const deviceOwned = { ...base, deliveryState: 'accepted' as const, executionDeviceId: 'device' };
    expect(canClaimRun(deviceOwned, { leaseOwner: 'live-worker', now: 110 })).toBe(false);
    expect(canClaimRun({ ...deviceOwned, cancelRequestedAt: 5 }, input)).toBe(false);
    expect(canClaimRun({ ...base, cancelRequestedAt: 5 }, input)).toBe(false);
  });

  it('keeps normal lease arbitration for legacy Runs', () => {
    const leased = { ...base, leaseOwner: 'live-worker', leaseExpiresAt: 200 };
    expect(canClaimRun(leased, input)).toBe(false);
    // An active lease blocks even its own owner: re-entering the claim would
    // start a second turn for a Run whose first turn already began.
    expect(canClaimRun(leased, { leaseOwner: 'live-worker', now: 110 })).toBe(false);
    expect(canClaimRun({ ...leased, leaseExpiresAt: 50 }, input)).toBe(true);
    expect(canClaimRun({ ...leased, leaseExpiresAt: 50 }, { leaseOwner: 'live-worker', now: 110 })).toBe(true);
    expect(canClaimRun({ ...base, leaseOwner: 'live-worker' }, input)).toBe(true);
    expect(canClaimRun({ ...base, leaseExpiresAt: 50 }, input)).toBe(true);
  });

  it('never claims an unbound RUNNING Run whose worker may already have acted', () => {
    expect(canClaimRun({ ...base, status: 'running' }, input)).toBe(false);
    expect(runExecutionRefusal({ ...base, status: 'running' })).toBe('not-queued');
    expect(canClaimRun({ ...base, status: 'running', leaseOwner: 'lost', leaseExpiresAt: 50 }, input)).toBe(false);
  });

  it.each(['waiting_input', 'waiting_runner', 'completed', 'failed', 'cancelled'] as const)(
    'never re-claims a %s Run',
    status => {
      expect(canClaimRun({ ...base, status }, input)).toBe(false);
    },
  );
});
