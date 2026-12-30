import { afterEach, describe, expect, it, vi } from 'vitest';
import { LocalPiRunDevice } from '../../../src/api/runs/LocalPiRunDevice';

describe('LocalPiRunDevice notification wakeup', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('triggers approval and cancellation reconciliation immediately on WS wakeup and relaxes fallback timers to 120s', async () => {
    vi.useFakeTimers();
    let onWake: (() => void) | undefined;
    const closeNotifications = vi.fn(async () => {});
    const pendingApprovals = vi.fn(() => []);
    const pendingCancellations = vi.fn(() => []);

    const host = {
      mode: 'local',
      isWriter: true,
      watch: vi.fn(async () => ({ stop: async () => {} })),
    } as any;
    const dispatch = {
      nextAccepted: vi.fn(() => undefined),
      pendingRuns: vi.fn(() => []),
      pendingApprovalReconciliations: pendingApprovals,
      pendingNativeCancellations: pendingCancellations,
    } as any;
    const outbox = {
      hasPending: vi.fn(() => false),
    } as any;

    const device = await LocalPiRunDevice.start(host, {
      dispatch,
      outbox,
      resolveApprovals: async () => undefined,
      resolveCancellation: async () => undefined,
      syncNextProjection: async () => false,
      notifications: {
        connect(callback) {
          onWake = callback;
          return { close: closeNotifications };
        },
      },
    });

    // Wait for startup reconciliation pass.
    await vi.advanceTimersByTimeAsync(0);
    const startupApprovals = pendingApprovals.mock.calls.length;
    const startupCancellations = pendingCancellations.mock.calls.length;
    expect(startupApprovals).toBe(1);
    expect(startupCancellations).toBe(1);

    // At 30s (old aggressive interval), no fallback poll should have fired.
    await vi.advanceTimersByTimeAsync(30_000);
    expect(pendingApprovals).toHaveBeenCalledTimes(startupApprovals);
    expect(pendingCancellations).toHaveBeenCalledTimes(startupCancellations);

    // A WS wakeup reconciles immediately.
    onWake!();
    await vi.advanceTimersByTimeAsync(0);
    expect(pendingApprovals).toHaveBeenCalledTimes(startupApprovals + 1);
    expect(pendingCancellations).toHaveBeenCalledTimes(startupCancellations + 1);

    // At 120s without events, the calm fallback timer reconciles.
    await vi.advanceTimersByTimeAsync(120_000);
    expect(pendingApprovals).toHaveBeenCalledTimes(startupApprovals + 2);
    expect(pendingCancellations).toHaveBeenCalledTimes(startupCancellations + 2);

    await device.close();
    expect(closeNotifications).toHaveBeenCalledTimes(1);
  });
});
