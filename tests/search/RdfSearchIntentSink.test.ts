import { mkdir, rm } from 'node:fs/promises';
import { sql } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import { getIdentityDatabase, executeStatement } from '../../src/identity/drizzle/db';
import { RdfSearchReconciliationIntentSink } from '../../src/search/RdfSearchIntentSink';
import { indexRebuildPodKey, RdfSearchReconciliationRepository } from '../../src/search/RdfSearchReconciliationRepository';

const tempDbPaths: string[] = [];

async function createDb(suffix: string) {
  await mkdir('.test-data/rdf-search-intent-sink', { recursive: true });
  const dbPath = `.test-data/rdf-search-intent-sink/${Date.now()}-${suffix}.sqlite`;
  tempDbPaths.push(dbPath);
  const db = getIdentityDatabase(`sqlite:${dbPath}`);
  await executeStatement(db, sql`
    CREATE TABLE internal_kv (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    )
  `);
  return { db, dbUrl: `sqlite:${dbPath}` };
}

async function insertAccountPods(
  db: Awaited<ReturnType<typeof createDb>>['db'],
  pods: Record<string, Record<string, unknown>>,
) {
  await executeStatement(db, sql`
    INSERT INTO internal_kv (key, value)
    VALUES (
      'accounts/data/account-1',
      ${JSON.stringify({ '**pod**': pods })}
    )
  `);
}

describe('RdfSearchReconciliationIntentSink', () => {
  afterEach(async () => {
    await Promise.all(tempDbPaths.splice(0).flatMap((path) => [
      rm(path, { force: true }),
      rm(`${path}-wal`, { force: true }),
      rm(`${path}-shm`, { force: true }),
    ]));
  });

  it('records a committed text source as waiting-config work under the resolved Pod storage root', async () => {
    const { db, dbUrl } = await createDb('committed');
    await insertAccountPods(db, {
      public: { baseUrl: 'https://pods.example/alice/' },
      storage: {
        baseUrl: 'https://id.example/alice/',
        storageUrl: 'https://node.example/alice/',
      },
    });

    const sink = new RdfSearchReconciliationIntentSink(dbUrl);
    await sink.recordTextCommitted({
      sourceKey: 'https://node.example/alice/docs/a.md',
      source: 'https://node.example/alice/docs/a.md',
      workspace: 'https://node.example/alice/',
      contentType: 'text/markdown',
      sourceHash: 'sha256:text-a',
      sourceVersion: 'version-a',
    });

    const repo = new RdfSearchReconciliationRepository(db);
    await expect(repo.get('https://node.example/alice/docs/a.md')).resolves.toMatchObject({
      sourceKey: 'https://node.example/alice/docs/a.md',
      sourceUri: 'https://node.example/alice/docs/a.md',
      podRoot: 'https://node.example/alice/',
      sourceHash: 'sha256:text-a',
      sourceVersion: 'version-a',
      state: 'waiting-config',
      reason: 'text-source-committed',
    });
  });

  it('keeps the same owner and lease on repeat commits and readies a new revision', async () => {
    const { db, dbUrl } = await createDb('owned');
    const webId = 'https://id.example/alice/profile/card#me';
    const podRoot = 'https://node.example/alice/';
    const sourceUri = `${podRoot}docs/a.md`;
    await insertAccountPods(db, { alice: { baseUrl: 'https://id.example/alice/', storageUrl: podRoot, webId } });

    const sink = new RdfSearchReconciliationIntentSink(dbUrl);
    const source = { source: sourceUri, workspace: podRoot, sourceHash: 'sha256:first' };
    await sink.recordTextCommitted(source);

    const repo = new RdfSearchReconciliationRepository(db);
    await expect(repo.claimNext('first-worker', indexRebuildPodKey(podRoot))).resolves.toMatchObject({
      state: 'in-progress', ownerWebId: webId, podRoot, sourceUri, leaseOwner: 'first-worker',
    });
    await sink.recordTextCommitted(source);
    await expect(repo.claimNext('another-worker', indexRebuildPodKey(podRoot))).resolves.toBeUndefined();
    await expect(repo.enqueueOwnedSource({
      sourceKey: sourceUri, sourceUri, podRoot, ownerWebId: 'https://id.example/other#me', reason: 'other-owner',
    })).rejects.toThrow('source binding mismatch');

    await sink.recordTextCommitted({ ...source, sourceHash: 'sha256:second' });
    await expect(repo.complete(sourceUri, 'first-worker')).rejects.toThrow('ownership mismatch');
    await expect(repo.claimNext('new-revision', indexRebuildPodKey(podRoot))).resolves.toMatchObject({
      leaseOwner: 'new-revision', ownerWebId: webId, sourceHash: 'sha256:second',
    });
  });

  it('does not make alias URLs, escaped paths, or ambiguous WebIDs executable', async () => {
    const { db, dbUrl } = await createDb('unverified');
    const webId = 'https://id.example/alice/profile/card#me';
    const podRoot = 'https://node.example/alice/';
    await insertAccountPods(db, {
      alice: { baseUrl: 'https://id.example/alice/', storageUrl: podRoot, webId },
      team: {
        baseUrl: 'https://node.example/team/',
        webId,
        owner: { bob: { webId: 'https://id.example/bob/profile/card#me' } },
      },
    });
    const sink = new RdfSearchReconciliationIntentSink(dbUrl);
    for (const source of ['https://id.example/alice/docs/a.md', `${podRoot}docs%2Fa.md`, 'https://node.example/team/a.md']) {
      await sink.recordTextCommitted({ source, workspace: podRoot });
    }

    const repo = new RdfSearchReconciliationRepository(db);
    await expect(repo.runnableOwnedPodKeys(new Date(), 10)).resolves.toEqual([]);
  });

  it('fails closed without blocking the committed write when a text source cannot be resolved to a Pod', async () => {
    const { db, dbUrl } = await createDb('unknown-pod');
    await insertAccountPods(db, {
      alice: { baseUrl: 'https://pods.example/alice/' },
    });

    const sink = new RdfSearchReconciliationIntentSink(dbUrl);
    await expect(sink.recordTextCommitted({
      source: 'https://pods.example/bob/docs/a.md',
      workspace: 'https://pods.example/bob/',
    })).resolves.toBeUndefined();

    const repo = new RdfSearchReconciliationRepository(db);
    await expect(repo.get('https://pods.example/bob/docs/a.md')).resolves.toBeUndefined();
  });

  it('deletes queued source work without requiring Pod lookup or credentials', async () => {
    const { db, dbUrl } = await createDb('deleted');
    await insertAccountPods(db, {
      alice: { baseUrl: 'https://pods.example/alice/' },
    });
    const sink = new RdfSearchReconciliationIntentSink(dbUrl);
    const repo = new RdfSearchReconciliationRepository(db);

    await sink.recordTextCommitted({
      source: 'https://pods.example/alice/docs/a.md',
      workspace: 'https://pods.example/alice/',
    });
    await sink.recordSourceDeleted('https://pods.example/alice/docs/a.md');

    await expect(repo.get('https://pods.example/alice/docs/a.md')).resolves.toBeUndefined();
  });
});
