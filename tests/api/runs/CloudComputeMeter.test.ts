import { describe, expect, it } from 'vitest';
import { sql } from 'drizzle-orm';
import { executeQuery, getIdentityDatabase } from '../../../src/identity/drizzle/db';
import { UsageRepository } from '../../../src/storage/quota/UsageRepository';
import { CloudComputeMeter } from '../../../src/api/runs/CloudComputeMeter';
import { CloudRunSlots } from '../../../src/api/runs/CloudExecutionAdmission';
import type { RunExecutionInput } from '../../../src/api/runs/RunExecutionBackend';

const webId = 'https://pod.example.test/alice/profile/card#me';
const input = (runId: string) => ({
  runId, threadId: 't', prompt: 'p', conversation: [], config: { runner: { type: 'pi' } },
  context: { userId: webId, auth: { type: 'solid', webId } },
}) as unknown as RunExecutionInput;

describe('CloudComputeMeter', () => {
  it('adds each Run real duration to compute_seconds for the account and the Pod, even on failure', async () => {
    const db = getIdentityDatabase(`sqlite::memory:cloud-compute-meter-${Date.now()}`);
    const usage = new UsageRepository(db);
    const slots = new CloudRunSlots();
    let clock = 1_000;
    const inFlight: number[] = [];
    const meter = new CloudComputeMeter({
      async *start(run) {
        inFlight.push(slots.count('acct-alice'));
        clock += run.runId === 'slow' ? 2_500 : 10;
        if (run.runId === 'broken') throw new Error('runtime failed');
        yield { type: 'text', text: 'done' };
      },
    }, {
      resolveScope: async () => ({ accountId: 'acct-alice', podId: 'pod-alice' }),
      slots,
      record: (accountId, podId, seconds) => usage.incrementComputeUsage(accountId, podId, seconds),
      now: () => clock,
    });

    for await (const _event of meter.start(input('slow'))) { /* drain */ }
    for await (const _event of meter.start(input('fast'))) { /* drain */ }
    await expect((async () => { for await (const _event of meter.start(input('broken'))) { /* drain */ } })())
      .rejects.toThrow('runtime failed');

    // 2.5s rounds up to 3; each short Run still counts one second.
    expect((await usage.getAccountUsage('acct-alice'))?.computeSeconds).toBe(5);
    expect((await usage.getPodUsage('pod-alice'))?.computeSeconds).toBe(5);
    const rows = await executeQuery<{ scope_type: string; compute_seconds: number }>(db,
      sql`SELECT scope_type, compute_seconds FROM identity_usage ORDER BY scope_type`);
    expect(rows.rows).toEqual([{ scope_type: 'account', compute_seconds: 5 }, { scope_type: 'pod', compute_seconds: 5 }]);
    expect(inFlight).toEqual([1, 1, 1]);
    expect(slots.count('acct-alice')).toBe(0);
  });

  it('runs without metering when the scope cannot be proven', async () => {
    const recorded: number[] = [];
    const meter = new CloudComputeMeter({ async *start() { yield { type: 'text', text: 'ok' }; } }, {
      resolveScope: async () => undefined, slots: new CloudRunSlots(), record: async (_a, _p, s) => { recorded.push(s); },
    });
    const events = [];
    for await (const event of meter.start(input('anonymous'))) events.push(event);
    expect(events).toEqual([{ type: 'text', text: 'ok' }]);
    expect(recorded).toEqual([]);
  });

  it('forwards close to the metered runtime', async () => {
    let closed = 0;
    const inner = { async *start() { /* none */ }, close: async () => { closed += 1; } };
    await new CloudComputeMeter(inner, { resolveScope: async () => undefined, slots: new CloudRunSlots(), record: async () => undefined }).close();
    expect(closed).toBe(1);
  });
});
