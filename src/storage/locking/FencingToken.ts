import { AsyncLocalStorage } from 'node:async_hooks';
import { ConflictHttpError } from '@solid/community-server';

export interface FencingLease {
  readonly resourceKey: string;
  readonly token: bigint;
  readonly leaseId: string;
  expired: boolean;
}

const fencingLeaseStorage = new AsyncLocalStorage<FencingLease>();

export function getActiveFencingLease(): FencingLease | undefined {
  return fencingLeaseStorage.getStore();
}

export function runWithFencingLease<T>(lease: FencingLease, fn: () => T): T {
  return fencingLeaseStorage.run(lease, fn);
}

/**
 * Throws 409 Conflict if the active writer lease has already lost ownership.
 */
export function assertActiveFencingLease(): FencingLease | undefined {
  const lease = fencingLeaseStorage.getStore();
  if (lease?.expired) {
    throw new ConflictHttpError(
      `FENCING_LEASE_EXPIRED: writer lease lost for resource=${lease.resourceKey} token=${lease.token} leaseId=${lease.leaseId}`,
    );
  }
  return lease;
}

/**
 * Combine a millisecond epoch and 20-bit intra-millisecond sequence into a
 * strictly monotonic 61-bit token safe for signed Postgres BIGINT until ~2248.
 */
export function combineFencingToken(epochMs: bigint | string, seq: bigint | string): bigint {
  return (BigInt(epochMs) << 20n) | (BigInt(seq) & 0xfffffn);
}
