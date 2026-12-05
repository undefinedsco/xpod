import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { getIdentityDatabase } from '../../../src/identity/drizzle/db';
import { indexRebuildPodKey, RdfSearchReconciliationRepository } from '../../../src/search/RdfSearchReconciliationRepository';

const owner = { webId: 'https://id.example/alice#me', podUrl: 'https://pod.example/alice/' };
const podKey = indexRebuildPodKey(owner.podUrl);
const sourceUri = owner.podUrl + 'note.txt';
const intent = { sourceKey: sourceUri, sourceUri, podRoot: owner.podUrl, sourceHash: 'r1', reason: 'text-source-committed' };
const now = new Date('2026-11-25T00:00:00Z');
const after = (seconds: number) => new Date(now.getTime() + 1000 * seconds);
const connection = { provider: 'openai', model: 'embedding', credentialId: 'id', credentialIri: owner.podUrl + 'credential#id' };

function fixture() {
  const db = getIdentityDatabase(`sqlite::memory:rdf-reconcile-${randomUUID()}`);
  const open = () => new RdfSearchReconciliationRepository(db);
  return { open, repo: open() };
}

describe('Durable RDF indexing source work', () => {
  it('allows only one worker for a matching Pod and fences expired workers', async () => {
    const { open, repo } = fixture();
    await repo.enqueueOwnedSource({ ...intent, ownerWebId: owner.webId }, now);
    const second = open();
    await expect(repo.claimNext('other', indexRebuildPodKey('https://pod.example/bob/'), now)).resolves.toBeUndefined();
    const claims = await Promise.all([repo.claimNext('first', podKey, now), second.claimNext('second', podKey, now)]);
    expect(claims.filter(Boolean)).toHaveLength(1);
    const firstWorker = claims.find(Boolean)!.leaseOwner!;
    await expect(second.claimNext('replacement', podKey, after(59))).resolves.toBeUndefined();
    await expect(second.claimNext('replacement', podKey, after(60))).resolves.toMatchObject({ leaseOwner: 'replacement' });
    await expect(repo.complete(sourceUri, firstWorker, after(61))).rejects.toThrow('ownership mismatch');
    await second.complete(sourceUri, 'replacement', after(61));
    await expect(repo.runnableOwnedPodKeys(after(62), 5)).resolves.toEqual([]);
  });

  it('keeps the exact connection and deadline on retry, and resets them only for a new revision', async () => {
    const { open, repo } = fixture();
    const owned = { ...intent, ownerWebId: owner.webId };
    await repo.enqueueOwnedSource(owned, now);
    await repo.claimNext('first', podKey, now);
    await repo.bindIndexConnection(sourceUri, 'first', connection, now);
    await repo.markRetryable(sourceUri, 'first', 'embedding_rate_limited', after(90), now);
    await repo.enqueueOwnedSource(owned, after(15));
    await expect(open().claimNext('replacement', podKey, after(89))).resolves.toBeUndefined();
    const restarted = open();
    await restarted.claimNext('replacement', podKey, after(90));
    await expect(restarted.leasedIndexConnection(sourceUri, 'replacement', after(90))).resolves.toEqual(connection);
    await expect(restarted.bindIndexConnection(sourceUri, 'replacement', { ...connection, credentialId: 'other' }, after(90)))
      .rejects.toThrow('binding_changed');
    await restarted.enqueueOwnedSource({ ...owned, sourceHash: 'r2' }, after(93));
    await expect(repo.claimNext('new-revision', podKey, after(93))).resolves.toMatchObject({ attemptCount: 0 });
    await expect(repo.leasedIndexConnection(sourceUri, 'new-revision', after(93))).resolves.toBeUndefined();
  });

  it('rebinds old rows without resetting published rows or resurrecting a deleted source', async () => {
    const { repo } = fixture();
    await repo.waitForConfig(intent, now);
    await expect(repo.claimNext('unverified', podKey, now)).resolves.toBeUndefined();
    const [row] = await repo.unboundIntents(now, 1);
    await repo.rebindIntent(row, undefined, now);
    await expect(repo.unboundIntents(after(60), 1)).resolves.toEqual([]);
    await repo.deleteSource(sourceUri);
    await repo.rebindIntent(row, owner, after(900));
    await expect(repo.get(sourceUri)).resolves.toBeUndefined();
    await repo.waitForConfig(intent, after(901));
    const [current] = await repo.unboundIntents(after(901), 1);
    await repo.rebindIntent(current, owner, after(901));
    await expect(repo.claimNext('verified-registry', podKey, after(901))).resolves.toMatchObject({
      sourceHash: 'r1', ownerWebId: owner.webId, state: 'in-progress',
    });
    await repo.complete(sourceUri, 'verified-registry', after(902));
    await repo.rebindIntent(current, undefined, after(903));
    await expect(repo.get(sourceUri)).resolves.toMatchObject({ state: 'applied' });
  });
});
