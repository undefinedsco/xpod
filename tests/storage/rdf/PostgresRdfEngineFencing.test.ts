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

  it('enforces the full nested (parent, child) fencing lease stack and rejects stale/expired ancestors', async () => {
    const engine = new PostgresRdfEngine({ driver: 'pglite' });
    await engine.open();
    try {
      const parent = 'https://pod.example/alice/';
      const child = 'https://pod.example/alice/nested.ttl';
      const subject = namedNode(`${child}#item`);
      const predicate = namedNode('https://schema.org/name');
      const graph = namedNode(child);

      const parentToken1 = combineFencingToken(1_700_000_000_100n, 1n);
      const parentToken2 = combineFencingToken(1_700_000_000_100n, 2n);
      const childToken1 = combineFencingToken(1_700_000_000_200n, 1n);
      const childToken2 = combineFencingToken(1_700_000_000_200n, 2n);

      // 1. Happy-path nested (parent, child) multi-write succeeds and records both keys.
      const parentLease1 = { resourceKey: parent, token: parentToken1, leaseId: 'parent-A', expired: false };
      const childLease1 = { resourceKey: child, token: childToken1, leaseId: 'child-A', expired: false };
      await runWithFencingLease(parentLease1, async () => {
        await runWithFencingLease(childLease1, async () => {
          await engine.put(quad(subject, predicate, literal('nested-v1-a'), graph), { source: { source: child, workspace: 'alice' } });
          await engine.put(quad(subject, predicate, literal('nested-v1-b'), graph), { source: { source: child, workspace: 'alice' } });
        });
      });

      // 2. Expired parent lease with healthy child lease must reject with 409.
      const expiredParent = { resourceKey: parent, token: parentToken2, leaseId: 'parent-expired', expired: true };
      const freshChild = { resourceKey: child, token: childToken2, leaseId: 'child-fresh', expired: false };
      await expect(
        runWithFencingLease(expiredParent, async () => {
          await runWithFencingLease(freshChild, async () => {
            await engine.replaceSource(
              [quad(subject, predicate, literal('should-fail-expired-parent'), graph)],
              { source: child, workspace: 'alice' },
            );
          });
        }),
      ).rejects.toBeInstanceOf(ConflictHttpError);

      // 3. Advance parent's token in Postgres with a newer writer; stale parent + fresh child must reject & roll back.
      const newerParent = { resourceKey: parent, token: parentToken2, leaseId: 'parent-B', expired: false };
      await runWithFencingLease(newerParent, async () => {
        await engine.put(
          quad(namedNode(`${parent}#meta`), predicate, literal('parent-v2'), namedNode(parent)),
          { source: { source: parent, workspace: 'alice' } },
        );
      });

      await expect(
        runWithFencingLease(parentLease1, async () => {
          await runWithFencingLease(freshChild, async () => {
            await engine.replaceSource(
              [quad(subject, predicate, literal('should-fail-stale-parent'), graph)],
              { source: child, workspace: 'alice' },
            );
          });
        }),
      ).rejects.toBeInstanceOf(ConflictHttpError);

      // Child remains at v1 (rolled back), never overwritten by either rejected nested write.
      const scan = await engine.scan({ pattern: { graph, subject, predicate } });
      expect(scan.quads.map((q) => q.object.value).sort()).toEqual(['nested-v1-a', 'nested-v1-b']);
    } finally {
      await engine.close();
    }
  });
});
