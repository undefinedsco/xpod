import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { RunControllerHeartbeat } from '../../../src/api/runs/RunControllerHeartbeat';
import { supervisorInstance, type SupervisorControlResult } from '../../../src/api/runs/SuperAgentControl';
import type { RunRecordData } from '../../../src/api/runs/store';
beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(0); });
afterEach(() => { vi.useRealTimers(); });
const current = (generation = 1): SupervisorControlResult => ({ status: 'current', current: { instanceId: supervisorInstance('run'), generation }, leaseExpiresAt: new Date(120_000).toISOString() });
function setup() {
  const control = vi.fn().mockResolvedValue(current());
  const heartbeat = new RunControllerHeartbeat({ runId: 'run', leaseOwner: 'owner', taskId: 'task', threadId: 'thread', context: {}, isLive: () => true, control });
  const run = { id: 'run', status: 'running', leaseOwner: 'owner', leaseExpiresAt: 120 } as RunRecordData;
  return { control, heartbeat, run };
}
it.each(['read', 'renew'])('stop releases a hung %s without waiting for storage', async stage => {
  const { control, heartbeat, run } = setup();
  if (stage === 'renew') control.mockResolvedValueOnce(current());
  control.mockImplementation(() => new Promise(() => {}));
  let done = false;
  const pending = heartbeat.afterRunLeaseRenewal(run).then(() => { done = true; });
  await vi.advanceTimersByTimeAsync(0);
  heartbeat.stop();
  await vi.advanceTimersByTimeAsync(0);
  expect(done).toBe(true);
  await pending;
});
it('bounds a hung control round to 20 seconds and never overlaps it', async () => {
  const { control, heartbeat, run } = setup();
  control.mockImplementation(() => new Promise(() => {}));
  let done = false;
  const pending = heartbeat.afterRunLeaseRenewal(run).then(() => { done = true; });
  await vi.advanceTimersByTimeAsync(20_000);
  expect(done).toBe(true);
  await pending;
  await heartbeat.afterRunLeaseRenewal(run);
  expect(control).toHaveBeenCalledTimes(1);
});
it('allows the next tick after a transient first read error', async () => {
  const { control, heartbeat, run } = setup();
  control.mockRejectedValueOnce(new Error('temporary'));
  await expect(heartbeat.afterRunLeaseRenewal(run)).rejects.toThrow('temporary');
  await heartbeat.afterRunLeaseRenewal(run);
  expect(control.mock.calls.map(([input]) => input.operation.type)).toEqual(['read', 'read', 'renew']);
});
it('confirms an uncertain write without replaying it or accepting a changed generation', async () => {
  const { control, heartbeat, run } = setup();
  control.mockResolvedValueOnce(current()).mockRejectedValueOnce(new Error('lost response')).mockResolvedValueOnce(current(2));
  await heartbeat.afterRunLeaseRenewal(run);
  await heartbeat.afterRunLeaseRenewal(run);
  expect(control.mock.calls.map(([input]) => input.operation.type)).toEqual(['read', 'renew', 'read']);
});

it('does not act on a late read after stop', async () => {
  const { control, heartbeat, run } = setup();
  let resolve!: (value: SupervisorControlResult) => void;
  control.mockImplementationOnce(() => new Promise(done => { resolve = done; }));
  const pending = heartbeat.afterRunLeaseRenewal(run);
  heartbeat.stop();
  await pending;
  resolve(current());
  await vi.advanceTimersByTimeAsync(0);
  await heartbeat.afterRunLeaseRenewal(run);
  expect(control).toHaveBeenCalledTimes(1);
});
it('keeps reading after failed confirmation and never adopts a new generation', async () => {
  const { control, heartbeat, run } = setup();
  control.mockResolvedValueOnce(current()).mockRejectedValueOnce(new Error('lost write'))
    .mockRejectedValueOnce(new Error('read unavailable')).mockResolvedValueOnce(current(2));
  await expect(heartbeat.afterRunLeaseRenewal(run)).rejects.toThrow('read unavailable');
  await heartbeat.afterRunLeaseRenewal(run);
  await heartbeat.afterRunLeaseRenewal(run);
  expect(control.mock.calls.map(([input]) => input.operation.type)).toEqual(['read', 'renew', 'read', 'read']);
});
