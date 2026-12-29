import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { startSuperAgentControllerRenewal } from '../../../src/api/runs/SuperAgentControllerRenewal';
import { SUPERVISOR_CONTROL_RELATIVE_PATH } from '../../../src/api/runs/SuperAgentControl';

const interval = 30_000;
const current = (generation = 1, extra: Record<string, unknown> = {}) => ({
  status: 'current', instanceId: 'run-1', current: { instanceId: 'run-1', generation },
  leaseExpiresAt: '2026-12-27T00:02:00.000Z', expired: false, ...extra,
});
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status });
const operation = (call: unknown[]) => JSON.parse((call[1] as RequestInit).body as string);

describe('active controller renewal', () => {
  const closers: Array<() => Promise<void>> = [];

  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(async () => {
    while (closers.length) await closers.pop()!();
    vi.useRealTimers();
  });

  function start(request = vi.fn<Parameters<typeof fetch>, ReturnType<typeof fetch>>().mockImplementation(async () => json(current()))) {
    const abort = new AbortController();
    const renewal = startSuperAgentControllerRenewal({
      relay: { origin: 'http://127.0.0.1:43210', token: 'local-relay-token' },
      podPath: '/pod/',
      signal: abort.signal,
      fetch: request,
    });
    closers.push(renewal.close);
    return { request, abort, renewal };
  }

  it('waits for active access, confirms ownership, then renews only the bound generation', async () => {
    const { request } = start();
    await vi.advanceTimersByTimeAsync(interval - 1);
    expect(request).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(request.mock.calls.map(operation)).toEqual([
      { operation: 'status' }, { operation: 'renew', expectedGeneration: 1 },
    ]);
    expect(request.mock.calls[0][0]).toBe('http://127.0.0.1:43210/pod/' + SUPERVISOR_CONTROL_RELATIVE_PATH);
    expect(request.mock.calls[0][1]).toMatchObject({
      method: 'POST', headers: { authorization: 'Bearer local-relay-token' },
    });
    await vi.advanceTimersByTimeAsync(interval);
    expect(request.mock.calls.map(operation)).toEqual([
      { operation: 'status' }, { operation: 'renew', expectedGeneration: 1 },
      { operation: 'renew', expectedGeneration: 1 },
    ]);
  });

  it('polls unclaimed sessions without claiming or treating a running record as ownership', async () => {
    const request = vi.fn<Parameters<typeof fetch>, ReturnType<typeof fetch>>()
      .mockResolvedValueOnce(json({ status: 'current', instanceId: 'run-1' }))
      .mockResolvedValueOnce(json(current(1, { current: { instanceId: 'other', generation: 1 } })))
      .mockResolvedValueOnce(json({ status: 'running', instanceId: 'run-1' }))
      .mockImplementation(async () => json(current()));
    start(request);
    await vi.advanceTimersByTimeAsync(interval * 3);
    expect(request.mock.calls.map(operation)).toEqual(Array(3).fill({ operation: 'status' }));
  });

  it.each([
    current(2),
    current(1, { current: { instanceId: 'other', generation: 2 } }),
    current(1, { expired: true }),
    current(1, { leaseExpiresAt: undefined, expired: undefined }),
    { status: 'current', instanceId: 'run-1' },
  ])('stops permanently when a bound controller is no longer valid: %j', async (changed) => {
    const request = vi.fn<Parameters<typeof fetch>, ReturnType<typeof fetch>>()
      .mockResolvedValueOnce(json(current()))
      .mockResolvedValueOnce(json(current()))
      .mockResolvedValueOnce(json(changed))
      .mockImplementation(async () => json(current(2)));
    start(request);
    await vi.advanceTimersByTimeAsync(interval * 4);
    expect(request).toHaveBeenCalledTimes(3);
    expect(request.mock.calls.map(operation).filter((entry) => entry.operation === 'renew'))
      .toEqual(Array(2).fill({ operation: 'renew', expectedGeneration: 1 }));
  });

  it.each([
    current(1, { expired: true }),
    current(1, { leaseExpiresAt: undefined, expired: undefined }),
  ])('never renews an already expired or legacy controller: %j', async (value) => {
    const request = vi.fn<Parameters<typeof fetch>, ReturnType<typeof fetch>>()
      .mockImplementation(async () => json(value));
    start(request);
    await vi.advanceTimersByTimeAsync(interval * 3);
    expect(request.mock.calls.map(operation)).toEqual([{ operation: 'status' }]);
  });

  it('stops scheduled renewal immediately when the active session aborts', async () => {
    const { request, abort } = start();
    await vi.advanceTimersByTimeAsync(interval);
    expect(request).toHaveBeenCalledTimes(2);
    abort.abort();
    await vi.advanceTimersByTimeAsync(interval * 4);
    expect(request).toHaveBeenCalledTimes(2);
  });

  it.each([403, 409])('stops on terminal HTTP %s without retrying a write', async (status) => {
    const request = vi.fn<Parameters<typeof fetch>, ReturnType<typeof fetch>>()
      .mockResolvedValueOnce(json(current()))
      .mockResolvedValueOnce(json({}, status));
    start(request);
    await vi.advanceTimersByTimeAsync(interval * 4);
    expect(request).toHaveBeenCalledTimes(2);
  });

  it.each([408, 429, 503])('retries a transient HTTP %s read on the next interval', async (status) => {
    const request = vi.fn<Parameters<typeof fetch>, ReturnType<typeof fetch>>()
      .mockResolvedValueOnce(json({}, status))
      .mockImplementation(async () => json(current()));
    start(request);
    await vi.advanceTimersByTimeAsync(interval);
    expect(request).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(interval);
    expect(request.mock.calls.map(operation)).toEqual([
      { operation: 'status' }, { operation: 'status' }, { operation: 'renew', expectedGeneration: 1 },
    ]);
  });

  it('retries a transient initial read only on the next interval', async () => {
    const request = vi.fn<Parameters<typeof fetch>, ReturnType<typeof fetch>>()
      .mockRejectedValueOnce(new Error('temporarily unavailable'))
      .mockImplementation(async () => json(current()));
    start(request);
    await vi.advanceTimersByTimeAsync(interval);
    expect(request).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(interval);
    expect(request.mock.calls.map(operation)).toEqual([
      { operation: 'status' }, { operation: 'status' }, { operation: 'renew', expectedGeneration: 1 },
    ]);
  });

  it('confirms an uncertain renewal once by reading, without replaying the write', async () => {
    const request = vi.fn<Parameters<typeof fetch>, ReturnType<typeof fetch>>()
      .mockResolvedValueOnce(json(current()))
      .mockResolvedValueOnce(json({}, 502))
      .mockImplementation(async () => json(current()));
    start(request);
    await vi.advanceTimersByTimeAsync(interval);
    expect(request.mock.calls.map(operation)).toEqual([
      { operation: 'status' }, { operation: 'renew', expectedGeneration: 1 }, { operation: 'status' },
    ]);
    await vi.advanceTimersByTimeAsync(interval - 1);
    expect(request).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(1);
    expect(operation(request.mock.calls[3])).toEqual({ operation: 'renew', expectedGeneration: 1 });
  });

  it('keeps reading after an uncertain write whose confirmation failed, never blindly rewriting', async () => {
    const request = vi.fn<Parameters<typeof fetch>, ReturnType<typeof fetch>>()
      .mockResolvedValueOnce(json(current()))
      .mockRejectedValueOnce(new Error('write response lost'))
      .mockRejectedValueOnce(new Error('read unavailable'))
      .mockResolvedValueOnce(json(current(2)))
      .mockImplementation(async () => json(current(2)));
    start(request);
    await vi.advanceTimersByTimeAsync(interval * 4);
    expect(request.mock.calls.map(operation)).toEqual([
      { operation: 'status' }, { operation: 'renew', expectedGeneration: 1 },
      { operation: 'status' }, { operation: 'status' },
    ]);
  });

  it.each([['close', 'status'], ['abort', 'status'], ['close', 'renew'], ['abort', 'renew']])(
    'cancels pending %s work during %s without waiting for transport', async (kind, stage) => {
    let resolve!: (response: Response) => void;
    const request = vi.fn<Parameters<typeof fetch>, ReturnType<typeof fetch>>().mockImplementation(() => new Promise<Response>((done) => { resolve = done; }));
    if (stage === 'renew') request.mockResolvedValueOnce(json(current()));
    const { renewal, abort } = start(request);
    await vi.advanceTimersByTimeAsync(interval);
    const count = stage === 'renew' ? 2 : 1;
    expect(request).toHaveBeenCalledTimes(count);
    if (kind === 'abort') abort.abort();
    let closed = false;
    const closing = renewal.close().then(() => { closed = true; });
    await vi.advanceTimersByTimeAsync(0);
    expect(closed).toBe(true);
    expect((request.mock.calls[count - 1][1]!.signal as AbortSignal).aborted).toBe(true);
    resolve(json(current()));
    await closing;
    await vi.advanceTimersByTimeAsync(interval * 4);
    expect(request).toHaveBeenCalledTimes(count);
  });

  it('aborts a hung renewal within 20 seconds and reads before another write', async () => {
    const request = vi.fn<Parameters<typeof fetch>, ReturnType<typeof fetch>>()
      .mockResolvedValueOnce(json(current()))
      .mockImplementationOnce(() => new Promise<Response>(() => {}))
      .mockResolvedValueOnce(json(current(2)));
    start(request);
    await vi.advanceTimersByTimeAsync(interval);
    expect(request).toHaveBeenCalledTimes(2);
    const signal = request.mock.calls[1][1]!.signal as AbortSignal;
    await vi.advanceTimersByTimeAsync(20_000);
    expect(signal.aborted).toBe(true);
    expect(request).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(interval * 3);
    expect(request.mock.calls.map(operation)).toEqual([
      { operation: 'status' }, { operation: 'renew', expectedGeneration: 1 }, { operation: 'status' },
    ]);
  });

  it('does not start for already aborted access', async () => {
    const abort = new AbortController();
    abort.abort();
    const request = vi.fn<Parameters<typeof fetch>, ReturnType<typeof fetch>>();
    const renewal = startSuperAgentControllerRenewal({
      relay: { origin: 'http://127.0.0.1:43210', token: 'local-relay-token' },
      podPath: '/pod/', signal: abort.signal, fetch: request,
    });
    await vi.advanceTimersByTimeAsync(interval * 2);
    await renewal.close();
    expect(request).not.toHaveBeenCalled();
  });
});
