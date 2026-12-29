import { DataFactory } from 'n3';
import { ConflictHttpError } from '@solid/community-server';
import { describe, expect, it } from 'vitest';
import { PostgresRdfEngine } from '../../../src/storage/rdf/PostgresRdfEngine';
import { combineFencingToken, runWithFencingLease } from '../../../src/storage/locking/FencingToken';

const { namedNode, literal, quad } = DataFactory;

describe('PostgresRdfEngine fencing token guard', () => {
  it('accepts newer tokens, allows same-lease multi-writes, and rejects stale/mismatched writes with 409', async () => {
    const engine = new PostgresRdfEngine({ driver: 'pglite' });
    await engine.open();
    try {
      const resource = 'https://pod.example/alice/doc.ttl';
      const subject = namedNode(`${resource}#item`);
      const predicate = namedNode('https://schema.org/name');
      const graph = namedNode(resource);
      const token1 = combineFencingToken(1_700_000_000_000n, 1n);
      const token2 = combineFencingToken(1_700_000_000_000n, 2n);

      // Same-lease multi-statement writes succeed under token1 / lease-A.
      const leaseA = { resourceKey: resource, token: token1, leaseId: 'lease-A', expired: false };
      await runWithFencingLease(leaseA, async () => {
        await engine.put(quad(subject, predicate, literal('v1-a'), graph), { source: { source: resource, workspace: 'alice' } });
        await engine.put(quad(subject, predicate, literal('v1-b'), graph), { source: { source: resource, workspace: 'alice' } });
      });

      // Newer token2 / lease-B advances the fence and replaces the value.
      const leaseB = { resourceKey: resource, token: token2, leaseId: 'lease-B', expired: false };
      await runWithFencingLease(leaseB, async () => {
        await engine.replaceSource(
          [quad(subject, predicate, literal('v2-authoritative'), graph)],
          { source: resource, workspace: 'alice' },
        );
      });

      // Stale late write from expired lease-A (token1 < token2) is rejected atomically with 409.
      await expect(
        runWithFencingLease(leaseA, async () => {
          await engine.replaceSource(
            [quad(subject, predicate, literal('stale-overwrite'), graph)],
            { source: resource, workspace: 'alice' },
          );
        }),
      ).rejects.toBeInstanceOf(ConflictHttpError);

      // Same token2 with a DIFFERENT leaseId is also rejected.
      const forgedLease = { resourceKey: resource, token: token2, leaseId: 'lease-forged', expired: false };
      await expect(
        runWithFencingLease(forgedLease, async () => {
          await engine.put(quad(subject, predicate, literal('forged-overwrite'), graph));
        }),
      ).rejects.toBeInstanceOf(ConflictHttpError);

      // Locally expired lease fails closed immediately.
      const expiredLease = { resourceKey: resource, token: token2 + 1n, leaseId: 'lease-expired', expired: true };
      await expect(
        runWithFencingLease(expiredLease, async () => {
          await engine.put(quad(subject, predicate, literal('after-expiry'), graph));
        }),
      ).rejects.toBeInstanceOf(ConflictHttpError);

      // Stale late deleteSource from expired lease-A is also rejected atomically with 409.
      await expect(
        runWithFencingLease(leaseA, async () => {
          await engine.deleteSource(resource);
        }),
      ).rejects.toBeInstanceOf(ConflictHttpError);

      // Authoritative v2 value remains intact with zero stale overwrite.
      const scan = await engine.scan({ pattern: { graph, subject, predicate } });
      expect(scan.quads.map((q) => q.object.value)).toEqual(['v2-authoritative']);

      // Unfenced write (e.g., local/standalone SQLite or non-fenced caller) remains backward compatible.
      await engine.put(quad(subject, predicate, literal('unfenced-ok'), graph));
      const afterUnfenced = await engine.scan({ pattern: { graph, subject, predicate } });
      expect(afterUnfenced.quads.map((q) => q.object.value)).toContain('unfenced-ok');
    } finally {
      await engine.close();
    }
  });
});
