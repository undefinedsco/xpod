/**
 * Lightweight per-resource in-process async mutex.
 *
 * Serializes concurrent writes targeting the same `identifier.path` while
 * keeping writes to disjoint resources fully parallel. Tails are removed from
 * the map once settled so idle keys never leak memory.
 */
export class ResourceWriteLock {
  private readonly chains = new Map<string, Promise<void>>();

  public async withLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.chains.get(key) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = previous.then(() => current);
    this.chains.set(key, tail);

    await previous;
    try {
      return await fn();
    } finally {
      release();
      if (this.chains.get(key) === tail) {
        this.chains.delete(key);
      }
    }
  }

  /**
   * Acquire locks for multiple keys in deterministic lexicographical order
   * to prevent deadlocks across concurrent multi-resource updates.
   */
  public async withLocks<T>(keys: Iterable<string>, fn: () => Promise<T>): Promise<T> {
    const ordered = [...new Set(keys)].sort();
    const acquire = (index: number): Promise<T> => {
      if (index >= ordered.length) {
        return fn();
      }
      return this.withLock(ordered[index], () => acquire(index + 1));
    };
    return acquire(0);
  }

  public get activeKeyCount(): number {
    return this.chains.size;
  }
}
