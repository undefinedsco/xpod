/**
 * Per-session FIFO async queue that strictly serializes concurrent continuation
 * calls for the same `${harnessId}:${nativeSessionId}` key while allowing
 * independent sessions to execute in parallel.
 *
 * Rejected tasks never poison subsequent queued tasks, and idle session keys
 * are evicted in `finally` to prevent unbounded map growth.
 */
export class PerSessionContinuationQueue {
  private readonly tails = new Map<string, Promise<unknown>>();

  enqueue<T>(sessionKey: string, task: () => Promise<T>): Promise<T> {
    const previous = this.tails.get(sessionKey) ?? Promise.resolve();
    const run = previous.then(() => task(), () => task());
    const tail = run.then(
      () => undefined,
      () => undefined,
    );
    this.tails.set(sessionKey, tail);
    return run.finally(() => {
      if (this.tails.get(sessionKey) === tail) {
        this.tails.delete(sessionKey);
      }
    });
  }

  /** Exposed primarily for tests and diagnostics. */
  get activeSessionCount(): number {
    return this.tails.size;
  }
}

export const defaultContinuationQueue = new PerSessionContinuationQueue();
