import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentWorker, offeredTaskExecutionKey, REPLY_READ_ATTEMPTS } from '../../../src/api/runs/AgentWorker';
import { readExecutorReply } from '../../../src/api/runs/AgentWorkerReply';
import type { AcpSessionHistoryReadResult } from '../../../src/api/runs/AcpSessionHistoryReplay';
import { generateTaskResourceId } from '../../../src/api/tasks/store';

const scope = { webId: 'https://id.example.test/owner#me', podIri: 'https://pod.example.test/owner/', deviceId: 'mini' };
const text = (value: string) => ({ kind: 'agent_text' as const, text: value });
const read = async (history: AcpSessionHistoryReadResult | Error, runs: { id: string }[] = [ { id: 'run' } ]) => {
  const readSessionHistory = vi.fn(async () => { if (history instanceof Error) throw history; return history; });
  const listRuns = vi.fn(async () => runs);
  const reply = await readExecutorReply({
    store: { listRuns }, devices: { readSessionHistory }, executionId: 'index.ttl#exec', scope, context: {} as never,
  });
  return { reply, listRuns, readSessionHistory };
};

describe('the reason an executor reply is missing', () => {
  it('writes the last non-blank reply and no reason', async () => {
    const { reply } = await read({ status: 'complete', items: [ text('first'), { kind: 'user_text', text: 'q' }, text('  last  ') ] });
    expect(reply).toEqual({ body: [ 'last' ] });
  });

  it('falls back to the last agent text that is not blank', async () => {
    const { reply } = await read({ status: 'complete', items: [ text('real answer'), text('  \n\t'), text('') ] });
    expect(reply.body).toEqual([ 'real answer' ]);
  });

  it('ignores Codex [features] deprecation warning banners when selecting the last reply', async () => {
    const warning = 'Warning: [features].multi_agent is deprecated. It still controls the V1 fallback.\n[agents].enabled = false disables subagent tools even when the model selects a subagent version, unless [features].multi_agent_v2 is enabled.';
    const { reply } = await read({ status: 'complete', items: [ text('AGY is running.'), text(warning) ] });
    expect(reply.body).toEqual([ 'AGY is running.' ]);

    const { reply: inline } = await read({ status: 'complete', items: [ text(`${warning}\n\nAGY is stopped.`) ] });
    expect(inline.body).toEqual([ 'AGY is stopped.' ]);
  });

  it('cuts a long reply at 4000 characters', async () => {
    const { reply } = await read({ status: 'truncated', items: [ text('x'.repeat(5_000)) ] });
    expect(reply.body[0]).toBe(`${'x'.repeat(4_000)}…`);
  });

  it('names a missing Run', async () => {
    const { reply, readSessionHistory } = await read({ status: 'complete', items: [] }, []);
    expect(reply.body).toEqual([ 'Reply unavailable: no Run was found for this task' ]);
    expect(reply.unavailable?.retryable).toBe(true);
    expect(readSessionHistory).not.toHaveBeenCalled();
  });

  it.each([
    [ 'unavailable', 'the device has not restored this scope yet', true ],
    [ 'unavailable', undefined, true ],
    [ 'missing', 'this device has no conversation recorded for the run', false ],
    [ 'unsupported', 'the agent did not negotiate session/load', false ],
  ] as const)('carries the %s history status and its reason (%s)', async (status, reason, retryable) => {
    const { reply } = await read({ status, items: [], ...(reason && { reason }) });
    expect(reply.unavailable?.retryable).toBe(retryable);
    expect(reply.body.join('\n')).toContain('Reply unavailable: ');
    expect(reply.body.join('\n')).toContain(status === 'unsupported' ? 'does not provide' : status);
    if (reason) expect(reply.body.join('\n')).toContain(reason);
  });

  it('says when the executor sent no text', async () => {
    const { reply } = await read({ status: 'complete', items: [ { kind: 'user_text', text: 'q' }, text('   ') ] });
    expect(reply.body).toEqual([ 'Reply unavailable: the executor sent no reply text' ]);
    expect(reply.unavailable?.retryable).toBe(false);
  });

  it('keeps the typed failure next to the reason', async () => {
    const { reply } = await read({ status: 'unavailable', items: [], failureReason: 'sign-in-required' });
    expect(reply.body[0]).toBe('Reason: sign-in-required');
    expect(reply.body[1]).toContain('Reply unavailable');
  });

  it('reports an exception by category only', async () => {
    const secret = '/Users/me/.codex/auth.json token=abc https://login.example/x';
    const { reply } = await read(new Error(secret));
    expect(reply.unavailable?.retryable).toBe(true);
    expect(reply.body.join('\n')).toBe('Reply unavailable: the conversation history could not be read; see the worker log on this machine');
    expect(reply.body.join('\n')).not.toMatch(/Users|token|https/u);
  });

  it('drops an underlying reason that could carry a path or a link', async () => {
    for (const reason of [ '/Users/me/work failed', 'see https://x.example/login', 'C:\\Users\\me', '~/x', 'a'.repeat(200) ]) {
      const { reply } = await read({ status: 'unavailable', items: [], reason });
      expect(reply.body.join('\n')).toBe('Reply unavailable: the conversation history is unavailable');
    }
  });
});

describe('reading the reply again later', () => {
  const RETRY_MS = 20_000;
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });
  const later = (ms = RETRY_MS) => vi.advanceTimersByTime(ms);
  const offer = { id: 'index.ttl#offer', title: 'Offer' };
  const executionId = generateTaskResourceId(`task_${offeredTaskExecutionKey(offer.id, scope.deviceId)}`);

  function setup(history: () => Promise<AcpSessionHistoryReadResult>, settled = true) {
    const worker = Object.create(AgentWorker.prototype) as any;
    const reports: string[] = [];
    const settle = vi.fn(async (_id: string, _change: { status: string; notes: string }, _context: unknown) => settled);
    Object.assign(worker, {
      store: { listRuns: async () => [ { id: 'run' } ], settleOfferedTask: settle },
      options: { report: (message: string) => reports.push(message), replyRetryMs: RETRY_MS },
      reported: new Map(), replyReads: new Map(), started: new Set(),
    });
    const opened = { scope, devices: { readSessionHistory: vi.fn(history) } };
    const pass = (status = 'completed') => worker.reconcileOffer(offer, opened, new Map([ [ executionId.slice(executionId.indexOf('#') + 1), status ] ]), false, {});
    return { pass, settle, reports, opened, worker };
  }

  it('keeps the task active while the device restores, then writes the reply', async () => {
    let calls = 0;
    const { pass, settle, reports } = setup(async () => ++calls < 3
      ? { status: 'unavailable', items: [], reason: 'the device has not restored this scope yet' }
      : { status: 'complete', items: [ text('done') ] });
    await pass();
    later();
    await pass();
    expect(settle).not.toHaveBeenCalled();
    expect(reports).toHaveLength(2);
    expect(reports[1]).toBe('Offer: reply unavailable: the conversation history is unavailable: the device has not restored this scope yet. Trying again (2/3).');
    later();
    await pass();
    expect(settle).toHaveBeenCalledOnce();
    expect(settle.mock.calls[0][1]).toEqual({ status: 'completed', notes: expect.stringMatching(/\n\ndone$/u) });
    expect(reports.at(-1)).toBe('Offer: completed');
  });

  it('settles with the reason after the last attempt, and does not read again', async () => {
    const { pass, settle, reports, opened } = setup(async () => ({ status: 'unavailable', items: [], reason: 'the device has not restored this scope yet' }));
    for (let index = 0; index < REPLY_READ_ATTEMPTS; index++) { await pass(); later(); }
    expect(opened.devices.readSessionHistory).toHaveBeenCalledTimes(REPLY_READ_ATTEMPTS);
    expect(settle).toHaveBeenCalledOnce();
    const { notes } = settle.mock.calls[0][1];
    expect(notes).toContain('Reply unavailable: the conversation history is unavailable: the device has not restored this scope yet');
    expect(reports.at(-1)).toContain('Offer: completed. Reply unavailable:');
  });

  it('does not retry a final reason', async () => {
    const { pass, settle, opened } = setup(async () => ({ status: 'missing', items: [], reason: 'no conversation' }));
    await pass();
    expect(opened.devices.readSessionHistory).toHaveBeenCalledOnce();
    expect(settle).toHaveBeenCalledOnce();
  });

  it('retries a thrown read', async () => {
    let calls = 0;
    const { pass, settle } = setup(async () => { if (++calls === 1) throw new Error('boom'); return { status: 'complete', items: [ text('ok') ] }; });
    await pass();
    expect(settle).not.toHaveBeenCalled();
    later();
    await pass();
    expect(settle).toHaveBeenCalledOnce();
  });

  it('never overwrites a task the owner cancelled meanwhile', async () => {
    const { pass, settle, reports, worker } = setup(async () => ({ status: 'unavailable', items: [] }), false);
    await pass();
    later();
    await pass();
    later();
    await pass();
    // The conditional write refused, so nothing was changed or announced as finished.
    expect(settle).toHaveBeenCalledOnce();
    expect(settle).toHaveBeenCalledTimes(1);
    expect(reports.filter(message => message.endsWith(': completed'))).toEqual([]);
    expect(worker.replyReads.size).toBe(0);
  });

  it('settles a cancelled execution at once without reading history', async () => {
    const { pass, settle, opened } = setup(async () => ({ status: 'unavailable', items: [] }));
    await pass('cancelled');
    expect(opened.devices.readSessionHistory).not.toHaveBeenCalled();
    expect(settle.mock.calls[0][1]).toEqual({ status: 'cancelled', notes: `Finished on mini with status cancelled (${executionId})` });
  });

  it('does not count or repeat a poll that comes before the interval', async () => {
    const { pass, settle, reports, opened, worker } = setup(async () => ({ status: 'unavailable', items: [] }));
    await pass();
    const announced = reports.length;
    for (let index = 0; index < 10; index++) { later(1_000); await pass(); }
    expect(opened.devices.readSessionHistory).toHaveBeenCalledOnce();
    expect(reports).toHaveLength(announced);
    expect(worker.replyReads.get(offer.id).count).toBe(1);
    expect(settle).not.toHaveBeenCalled();
    later(RETRY_MS);
    await pass();
    expect(opened.devices.readSessionHistory).toHaveBeenCalledTimes(2);
  });

  it('writes the reply when the second read, after the interval, succeeds', async () => {
    let calls = 0;
    const { pass, settle } = setup(async () => ++calls === 1 ? { status: 'unavailable', items: [] } : { status: 'complete', items: [ text('late') ] });
    await pass();
    later(RETRY_MS - 1);
    await pass();
    expect(settle).not.toHaveBeenCalled();
    later(1);
    await pass();
    expect(settle.mock.calls[0][1].notes).toMatch(/\n\nlate$/u);
  });

  it('finds a Run that appears after the first read', async () => {
    const runs: { id: string }[] = [];
    const { pass, settle, worker } = setup(async () => ({ status: 'complete', items: [ text('there') ] }));
    worker.store.listRuns = async () => runs;
    await pass();
    expect(settle).not.toHaveBeenCalled();
    runs.push({ id: 'run' });
    later();
    await pass();
    expect(settle.mock.calls[0][1].notes).toMatch(/\n\nthere$/u);
  });

  it('settles with the reason when the Run never appears', async () => {
    const { pass, settle, worker } = setup(async () => ({ status: 'complete', items: [] }));
    worker.store.listRuns = async () => [];
    for (let index = 0; index < REPLY_READ_ATTEMPTS; index++) { await pass(); later(); }
    expect(settle).toHaveBeenCalledOnce();
    expect(settle.mock.calls[0][1].notes).toContain('Reply unavailable: no Run was found for this task');
  });
});
