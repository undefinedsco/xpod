import { AsyncLocalStorage } from 'node:async_hooks';
import { ConflictHttpError } from '@solid/community-server/dist/util/errors/ConflictHttpError';

export interface FencingLease {
  readonly resourceKey: string;
  readonly token: bigint;
  readonly leaseId: string;
  expired: boolean;
}

const fencingLeaseStorage = new AsyncLocalStorage<readonly FencingLease[]>();

export function getActiveFencingLeases(): readonly FencingLease[] {
  return fencingLeaseStorage.getStore() ?? [];
}

export function getActiveFencingLease(): FencingLease | undefined {
  const stack = fencingLeaseStorage.getStore();
  return stack && stack.length > 0 ? stack[stack.length - 1] : undefined;
}

export function runWithFencingLease<T>(lease: FencingLease, fn: () => T): T {
  const current = fencingLeaseStorage.getStore();
  return fencingLeaseStorage.run(current ? [...current, lease] : [lease], fn);
}

/**
 * Throws 409 Conflict if any active ancestor or leaf writer lease has lost ownership.
 */
export function assertActiveFencingLeases(): readonly FencingLease[] {
  const stack = fencingLeaseStorage.getStore() ?? [];
  for (const lease of stack) {
    if (lease.expired) {
      throw new ConflictHttpError(
        `FENCING_LEASE_EXPIRED: writer lease lost for resource=${lease.resourceKey} token=${lease.token} leaseId=${lease.leaseId}`,
      );
    }
  }
  return stack;
}

export function assertActiveFencingLease(): FencingLease | undefined {
  const stack = assertActiveFencingLeases();
  return stack.length > 0 ? stack[stack.length - 1] : undefined;
}

/**
 * Combine a millisecond epoch and 20-bit intra-millisecond sequence into a
 * strictly monotonic 61-bit token safe for signed Postgres BIGINT until ~2248.
 */
export function combineFencingToken(epochMs: bigint | string, seq: bigint | string): bigint {
  return (BigInt(epochMs) << 20n) | (BigInt(seq) & 0xfffffn);
}
