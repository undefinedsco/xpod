import { expect, it } from 'vitest';
import { NativeLoginOwnerReviewRequiredError } from '../../../src/api/runs/NativeLoginSession';
import { LocalAcpRunDevice } from '../../../src/api/runs/LocalAcpRunDevice';
import { AcpAgentRuntime } from '../../../src/api/chatkit/runtime/AcpAgentRuntime';

it('preserves permanent owner-review errors across the device deduplication boundary', async () => {
  const boundary = (LocalAcpRunDevice.prototype as any).signInOnce;
  const context = { signIns: new Map() };
  await expect(boundary.call(context, 'fixture-account', async () => { throw new NativeLoginOwnerReviewRequiredError(); },
    () => undefined, new AbortController().signal)).rejects.toBeInstanceOf(NativeLoginOwnerReviewRequiredError);
  expect(context.signIns.size).toBe(0);
});

it.each([true, false])('renders only the safe owner-review message for permanent conflicts (%s)', async permanent => {
  const original = { type: 'error', failureReason: 'sign-in-required', message: 'original authentication required' };
  const context = { async *runProcess() { yield original; } };
  const events = [];
  for await (const event of (AcpAgentRuntime.prototype as any).runTurn.call(context, {
    localExecution: { signIn: async () => { throw permanent ? new NativeLoginOwnerReviewRequiredError() : new Error('private vendor detail'); } },
    signal: new AbortController().signal,
  }, true)) events.push(event);
  expect(events).toEqual([permanent ? { ...original, failureReason: 'sign-in-owner-review-required', message: new NativeLoginOwnerReviewRequiredError().message } : original]);
  expect(JSON.stringify(events)).not.toContain('private vendor detail');
});
