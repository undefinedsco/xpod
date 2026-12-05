import { describe, expect, it } from 'vitest';
import { canStartClaimedRun } from '../../src/api/runs/store';

const now = 1_795_902_720;
const input = { leaseOwner: 'attempt-current', now };
const queued = { status: 'queued', leaseOwner: input.leaseOwner, leaseExpiresAt: now + 30 } as const;

describe('starting a claimed Run', () => {
  it('admits a queued Run with its current lease', () => {
    expect(canStartClaimedRun(queued, input)).toBe(true);
  });

  it('refuses a replaced or expired lease', () => {
    expect(canStartClaimedRun(queued, { ...input, leaseOwner: 'attempt-stale' })).toBe(false);
    expect(canStartClaimedRun({ ...queued, leaseExpiresAt: now }, input)).toBe(false);
    expect(canStartClaimedRun({ ...queued, leaseOwner: undefined }, input)).toBe(false);
  });

  it('refuses post-start recovery, cancellation and device-owned Runs', () => {
    expect(canStartClaimedRun({ ...queued, status: 'running' }, input)).toBe(false);
    expect(canStartClaimedRun({ ...queued, startedAt: now - 10 }, input)).toBe(false);
    expect(canStartClaimedRun({ ...queued, cancelRequestedAt: now }, input)).toBe(false);
    expect(canStartClaimedRun({ ...queued, executionDeviceId: 'mini' }, input)).toBe(false);
  });
});
