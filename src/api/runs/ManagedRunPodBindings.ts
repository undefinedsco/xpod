import { lstatSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import type { PodBaseUrlResolver } from '../ai-gateway/pod/PodBaseUrlResolver';
import { getSqliteRuntime, type SqliteDatabase } from '../../storage/SqliteRuntime';
import { LocalStorageLock } from './PiDurableStorageLock';

export interface ManagedRunPodBinding {
  id: string;
  webId: string;
  podIri: string;
}

// Reconciliation repeats every 15 seconds. This lease allows brief network
// interruptions without accepting new remote work indefinitely on stale data.
const ADMISSION_WINDOW_MS = 60_000;

/**
 * Confirmed Cloud Pod ownership for one managed installation.
 *
 * Two questions are deliberately separate: `resolveAdmission` answers "may new
 * work use this owner/Pod now", from the most recent snapshot this process
 * received; `resolveKnown` answers "did this installation already commit work
 * under it", from the exact persisted binding, and never admits anything by
 * itself.
 *
 * Recovery deliberately has no wall-clock expiry. Cloud silence is not evidence
 * that a pairing was revoked, and an accepted local attempt must stay
 * recoverable while its own recorded enrollment and exact task grant are still
 * valid. Authority removal and grant revocation reach recovery through their own
 * evidence: a confirmed snapshot without the binding deletes the row here, and
 * every consumer re-leases the exact grant before touching Pod data.
 */
export class ManagedRunPodBindings {
  private readonly read: (webId: string, podIri: string) => string | undefined;
  private readonly replace: (bindings: readonly ManagedRunPodBinding[]) => void;
  /** Snapshot this process actually received; admission requires one. */
  private refreshedAt?: number;

  public constructor(db: SqliteDatabase, authorityKey: string, private readonly now: () => number = Date.now) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS managed_run_pod_bindings (
        authority TEXT NOT NULL, pairing_id TEXT NOT NULL, web_id TEXT NOT NULL, pod_iri TEXT NOT NULL,
        PRIMARY KEY (authority, web_id, pod_iri)
      )
    `);
    const find = db.prepare<{ pod_iri: string }>(
      'SELECT pod_iri FROM managed_run_pod_bindings WHERE authority = ? AND web_id = ? AND pod_iri = ?',
    );
    const remove = db.prepare('DELETE FROM managed_run_pod_bindings WHERE authority = ?');
    const insert = db.prepare('INSERT INTO managed_run_pod_bindings VALUES (?, ?, ?, ?)');
    this.read = (webId, podIri) => find.get(authorityKey, webId, podIri)?.pod_iri;
    this.replace = db.transaction((bindings: readonly ManagedRunPodBinding[]) => {
      remove.run(authorityKey);
      for (const { id, webId, podIri } of bindings) insert.run(authorityKey, id, webId, podIri);
    });
  }

  public update(bindings: readonly ManagedRunPodBinding[]): void {
    this.replace(bindings);
    this.refreshedAt = this.now();
  }

  /**
   * Fresh current ownership, and nothing else.
   *
   * A restart deliberately does not restore this: persisted rows prove what this
   * installation used to own, not what Cloud confirms now. New work therefore
   * waits for the next authenticated pairing snapshot after every boot, and stops
   * being admitted once the last snapshot is stale.
   */
  public resolveAdmission(webId: string, podIri: string | undefined): string | undefined {
    if (podIri === undefined || this.refreshedAt === undefined) return undefined;
    const now = this.now();
    // A clock that moved backwards cannot make an old snapshot current.
    if (now < this.refreshedAt || now - this.refreshedAt >= ADMISSION_WINDOW_MS) return undefined;
    return this.read(webId, podIri);
  }

  /**
   * Ownership this installation already committed work under.
   *
   * The row is the exact installation/owner/Pod binding a previous confirmed
   * snapshot wrote under this authority key, so a restart, a different owner, a
   * different Pod or a different installation cannot widen it. Returning it
   * authorizes no work on its own: delivery, catalogue, preflight and pairing all
   * resolve through `resolveAdmission` first, and every recovery consumer must
   * still hold the pre-existing committed local attempt and re-lease the exact
   * active grant.
   */
  public resolveKnown(webId: string, podIri: string | undefined): string | undefined {
    return podIri === undefined ? undefined : this.read(webId, podIri);
  }
}

export async function openManagedRunPodAuthority(input: {
  storageRoot: string;
  deviceId: string;
  cloudApiEndpoint: string;
  origin: string;
  local: PodBaseUrlResolver;
}) {
  const directory = path.join(input.storageRoot, 'managed-native-runs');
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const metadata = lstatSync(directory);
  if (!metadata.isDirectory() || (metadata.mode & 0o077) !== 0) {
    throw new Error('Managed Run authority requires private device storage');
  }
  const lock = await LocalStorageLock.acquire(directory);
  let db: SqliteDatabase | undefined;
  let closed = false;
  try {
    db = getSqliteRuntime().openDatabase(path.join(directory, 'pod-bindings.sqlite'));
    const cache = new ManagedRunPodBindings(db, JSON.stringify([input.deviceId, input.cloudApiEndpoint, input.origin]));
    const resolveAdmission: PodBaseUrlResolver = async (webId, root) =>
      await input.local(webId, root) ?? cache.resolveAdmission(webId, root);
    const resolveKnown: PodBaseUrlResolver = async (webId, root) =>
      await input.local(webId, root) ?? cache.resolveKnown(webId, root);
    return {
      resolveAdmission, resolveKnown,
      async ownsRemoteScope(webId: string, root: string) {
        return cache.resolveAdmission(webId, root) === root && await input.local(webId, root) === undefined;
      },
      update: (bindings: readonly ManagedRunPodBinding[]) => cache.update(bindings),
      // The service that injected this authority and the API runtime may both stop
      // it; closing twice must not fail or reopen the lease.
      async close() {
        if (closed) return;
        closed = true;
        try { db?.close(); } finally { await lock.release(); }
      },
    };
  } catch (error) {
    try { db?.close(); } finally { await lock.release(); }
    throw error;
  }
}
