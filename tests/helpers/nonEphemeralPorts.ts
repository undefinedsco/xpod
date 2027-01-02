import { isFreePortForWildcard } from '../../src/runtime/port-finder';
import { releasePort, reservePort, reservedPorts } from '../../src/runtime/port-reservations';
import { withRuntimeStartLock } from './testRuntime';

// Below XpodTestStack's random range (30000..50000) and OS ephemeral ranges
// (Linux 32768..60999, macOS 49152..65535).
const NON_EPHEMERAL_RANGE_START = 15_000;
const NON_EPHEMERAL_RANGE_SIZE = 10_000;
const MAX_SCAN_ATTEMPTS = 2_000;

/**
 * Finds a base port in the non-ephemeral range where every `base + offset`
 * is unreserved and currently free on wildcard and loopback addresses.
 */
export async function findFreeNonEphemeralPortBlock(offsets: readonly number[]): Promise<number> {
  if (offsets.length === 0) {
    throw new Error('Port block offsets must not be empty');
  }
  const startOffset = Math.floor(Math.random() * NON_EPHEMERAL_RANGE_SIZE);
  const reserved = reservedPorts();
  for (let attempt = 0; attempt < MAX_SCAN_ATTEMPTS; attempt += 1) {
    const base = NON_EPHEMERAL_RANGE_START + ((startOffset + attempt) % NON_EPHEMERAL_RANGE_SIZE);
    if (offsets.some(delta => base + delta > 65_535 || reserved.has(base + delta))) {
      continue;
    }
    let allFree = true;
    for (const delta of offsets) {
      if (!await isFreePortForWildcard(base + delta)) {
        allFree = false;
        break;
      }
    }
    if (allFree) {
      return base;
    }
  }
  throw new Error('Could not find a free non-ephemeral port block');
}

export interface ReservedPortBlock {
  ports: number[];
  release(): void;
}

/**
 * Atomically selects and reserves a non-ephemeral port block across test
 * processes so a restarted runtime can rebind the same origin safely.
 */
export async function reserveNonEphemeralPortBlock(
  owner: string,
  offsets: readonly number[],
  note?: string,
): Promise<ReservedPortBlock> {
  const ports = await withRuntimeStartLock(async () => {
    const base = await findFreeNonEphemeralPortBlock(offsets);
    const selected = offsets.map(delta => base + delta);
    for (const port of selected) {
      reservePort({ port, owner, group: 'test', note });
    }
    return selected;
  });
  let released = false;
  return {
    ports,
    release() {
      if (released) return;
      released = true;
      for (const port of ports) {
        releasePort(port, owner);
      }
    },
  };
}
