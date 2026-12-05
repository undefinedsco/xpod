import {
  affinityStorageKey,
  cooldownStorageKey,
  createSessionAffinityKeyDeriver,
  isExpired,
  rotationStorageKey,
  type CredentialCooldownIdentity,
  type CredentialRotationIdentity,
  type SessionAffinityKeyDeriver,
  type SessionAffinityEntry,
  type SessionAffinityIdentity,
  type SessionAffinityStore,
} from './SessionAffinityStore';
import { InMemoryWorkloadLeaseStore, WorkloadAdmission } from './WorkloadAdmission';

export interface InMemorySessionAffinityStoreOptions {
  secret?: string | Uint8Array;
  keyDeriver?: SessionAffinityKeyDeriver;
  ttlMs?: number;
  /** Hard cap on live rotation cursors; oldest entries are reclaimed first. */
  maxRotationCursors?: number;
  now?: () => Date;
}

interface StoredAffinityEntry extends SessionAffinityEntry {
  expiresAt: Date;
}

interface StoredRotationCursor {
  slot: number;
  expiresAt: Date;
}

export class InMemorySessionAffinityStore implements SessionAffinityStore {
  public readonly workloadAdmission = new WorkloadAdmission(new InMemoryWorkloadLeaseStore());
  private readonly affinity = new Map<string, StoredAffinityEntry>();
  private readonly cooldowns = new Map<string, Date>();
  private readonly rotations = new Map<string, StoredRotationCursor>();
  private readonly keyDeriver: SessionAffinityKeyDeriver;
  private readonly ttlMs: number;
  private readonly maxRotationCursors: number;
  private readonly now: () => Date;

  public constructor(options: InMemorySessionAffinityStoreOptions = {}) {
    this.keyDeriver = createSessionAffinityKeyDeriver(options);
    this.ttlMs = options.ttlMs ?? 60 * 60 * 1000;
    this.maxRotationCursors = Math.max(1, options.maxRotationCursors ?? 4096);
    this.now = options.now ?? (() => new Date());
  }

  public affinityKey(input: SessionAffinityIdentity): string {
    return affinityStorageKey(input, this.keyDeriver);
  }

  public cooldownKey(input: CredentialCooldownIdentity): string {
    return cooldownStorageKey(input, this.keyDeriver);
  }

  public rotationKey(input: CredentialRotationIdentity): string {
    return rotationStorageKey(input);
  }

  public async get(input: SessionAffinityIdentity): Promise<SessionAffinityEntry | undefined> {
    const key = this.affinityKey(input);
    const entry = this.affinity.get(key);
    if (!entry) {
      return undefined;
    }
    if (isExpired(entry.expiresAt, this.now())) {
      this.affinity.delete(key);
      return undefined;
    }
    return { ...entry };
  }

  public async set(input: SessionAffinityEntry): Promise<void> {
    const expiresAt = input.expiresAt ?? new Date(this.now().getTime() + this.ttlMs);
    this.affinity.set(this.affinityKey(input), {
      ...input,
      expiresAt,
    });
  }

  public async delete(input: SessionAffinityIdentity): Promise<void> {
    this.affinity.delete(this.affinityKey(input));
  }

  public async getCooldown(input: CredentialCooldownIdentity): Promise<Date | undefined> {
    const key = this.cooldownKey(input);
    const until = this.cooldowns.get(key);
    if (!until) {
      return undefined;
    }
    if (isExpired(until, this.now())) {
      this.cooldowns.delete(key);
      return undefined;
    }
    return new Date(until);
  }

  public async setCooldown(input: CredentialCooldownIdentity & { until: Date }): Promise<void> {
    this.cooldowns.set(this.cooldownKey(input), new Date(input.until));
  }

  public async nextRotationSlot(input: CredentialRotationIdentity): Promise<number> {
    const key = this.rotationKey(input);
    const now = this.now();
    this.pruneExpiredRotations(now);
    const current = this.rotations.get(key);
    const slot = current && !isExpired(current.expiresAt, now) ? current.slot : 0;
    // Re-inserting refreshes LRU order so the cap evicts the least recently
    // used live cursor, not the one that happens to be oldest by creation.
    this.rotations.delete(key);
    this.rotations.set(key, {
      slot: slot + 1,
      expiresAt: new Date(now.getTime() + this.ttlMs),
    });
    if (this.rotations.size > this.maxRotationCursors) {
      const oldest = this.rotations.keys().next().value;
      if (oldest !== undefined) {
        this.rotations.delete(oldest);
      }
    }
    return slot;
  }

  public debugKeys(): Iterable<string> {
    return [
      ...this.affinity.keys(),
      ...this.cooldowns.keys(),
      ...this.rotations.keys(),
    ];
  }

  public debugAffinityKey(input: SessionAffinityIdentity): string {
    return this.affinityKey(input);
  }

  /** Test/diagnostic view of live rotation cursor count. */
  public debugRotationCount(): number {
    return this.rotations.size;
  }

  private pruneExpiredRotations(now: Date): void {
    for (const [key, cursor] of this.rotations) {
      if (isExpired(cursor.expiresAt, now)) {
        this.rotations.delete(key);
      }
    }
  }
}
