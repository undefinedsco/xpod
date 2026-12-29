import type { RunRelay } from './RunRelay';
import { SUPERVISOR_CONTROL_RELATIVE_PATH, SUPERVISOR_RENEW_INTERVAL_MS } from './SuperAgentControl';

/**
 * Renew only while this control access is live and the server has confirmed its
 * own controller identity. The first owned generation stays pinned for life.
 */
export function startSuperAgentControllerRenewal(options: {
  relay: Pick<RunRelay, 'origin' | 'token'>;
  podPath: string;
  signal: AbortSignal;
  fetch?: typeof fetch;
}): { close(): Promise<void> } {
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let pending: Promise<void> | undefined;
  let owner: { instanceId: string; generation: number } | undefined;
  let needsStatus = true;
  let round: AbortController | undefined;

  const stop = (): void => {
    stopped = true;
    clearTimeout(timer);
    round?.abort();
    options.signal.removeEventListener('abort', stop);
  };

  const request = async (body: Record<string, unknown>): Promise<unknown> => {
    if (stopped) return undefined;
    const signal = round!.signal;
    if (signal.aborted) return undefined;
    let onAbort!: () => void;
    const aborted = new Promise<undefined>(resolve => { onAbort = () => resolve(undefined); });
    signal.addEventListener('abort', onAbort, { once: true });
    try {
      return await Promise.race([aborted, (async () => {
        const response = await (options.fetch ?? globalThis.fetch)(
          options.relay.origin + options.podPath + SUPERVISOR_CONTROL_RELATIVE_PATH,
          {
            method: 'POST',
            headers: { authorization: `Bearer ${options.relay.token}`, 'content-type': 'application/json' },
            body: JSON.stringify(body),
            signal,
            redirect: 'error',
          },
        );
        if (!response.ok) {
          if (response.status >= 400 && response.status < 500 && response.status !== 408 && response.status !== 429) stop();
          await response.body?.cancel();
          return undefined;
        }
        return await response.json();
      })()]);
    } catch {
      // Reads may be retried next period. An uncertain write must be read back.
      return undefined;
    } finally {
      signal.removeEventListener('abort', onAbort);
    }
  };

  const accept = (value: unknown): boolean => {
    if (stopped) return false;
    const data = value as {
      status?: unknown;
      instanceId?: unknown;
      current?: { instanceId?: unknown; generation?: unknown } | null;
      expired?: unknown;
      leaseExpiresAt?: unknown;
    } | null;
    if (
      data?.status !== 'current' || typeof data.instanceId !== 'string' || !data.instanceId
      || !data.current || data.current.instanceId !== data.instanceId
    ) {
      if (owner) stop();
      return false;
    }
    const { generation } = data.current;
    if (
      typeof generation !== 'number' || !Number.isSafeInteger(generation) || generation < 1
      || data.expired !== false
      || typeof data.leaseExpiresAt !== 'string' || !Number.isFinite(Date.parse(data.leaseExpiresAt))
      || (owner && (owner.instanceId !== data.instanceId || owner.generation !== generation))
    ) {
      stop();
      return false;
    }
    owner ??= { instanceId: data.instanceId, generation };
    return true;
  };

  const readStatus = async (): Promise<boolean> => {
    const value = await request({ operation: 'status' });
    if (value === undefined) return false;
    if (!accept(value)) return false;
    needsStatus = false;
    return true;
  };

  const renew = async (): Promise<void> => {
    if (needsStatus && !await readStatus()) return;
    if (stopped || !owner) return;
    const value = await request({ operation: 'renew', expectedGeneration: owner.generation });
    if (stopped) return;
    if (value !== undefined) {
      accept(value);
      return;
    }
    // A missing response does not authorize replaying a write. Read once now;
    // if that read fails, only read on the next period until ownership is known.
    needsStatus = true;
    await readStatus();
  };

  const schedule = (): void => {
    if (stopped) return;
    timer = setTimeout(() => {
      round = new AbortController();
      // One budget covers status, renewal and any confirmation read.
      const deadline = setTimeout(() => round?.abort(), 20_000);
      deadline.unref?.();
      pending = renew().finally(() => {
        clearTimeout(deadline);
        round = undefined;
        pending = undefined;
        schedule();
      });
    }, SUPERVISOR_RENEW_INTERVAL_MS);
    timer.unref?.();
  };

  options.signal.addEventListener('abort', stop, { once: true });
  if (options.signal.aborted) stop();
  else schedule();

  return {
    close: async () => {
      stop();
      await pending;
    },
  };
}
