import { createHash } from 'node:crypto';
import { sql } from 'drizzle-orm';
import type { IdentityDatabase } from '../identity/drizzle/db';
import {
  executePostgresLockedStatements,
  executeQuery,
  executeStatement,
  fromDbTimestamp,
  isDatabaseSqlite,
  toDbTimestamp,
} from '../identity/drizzle/db';

export type RdfSearchReconciliationState =
  | 'waiting-config'
  | 'retryable'
  | 'blocked-config'
  | 'applied'
  | 'ready'
  | 'in-progress';

export interface RdfSearchConfigWaitInput {
  sourceKey: string;
  sourceUri: string;
  podRoot: string;
  sourceHash?: string;
  sourceVersion?: string;
  reason: string;
  failureCategory?: string;
}

export function indexRebuildPodKey(podUrl: string): string {
  return createHash('sha256').update(podUrl).digest('hex');
}

export interface RdfSearchIndexConnection {
  provider: string;
  model: string;
  credentialId: string;
  credentialIri: string;
}

export interface RdfSearchReconciliationRow {
  sourceKey: string;
  sourceUri: string;
  podRoot: string;
  ownerWebId?: string;
  providerId?: string;
  model?: string;
  modelVersion?: string;
  configFingerprint?: string;
  sourceHash?: string;
  sourceVersion?: string;
  state: RdfSearchReconciliationState;
  reason: string;
  attemptCount: number;
  nextAttemptAt: Date;
  leaseOwner?: string;
  leaseExpiresAt?: Date;
  failureCategory?: string;
  updatedAt: Date;
}

interface RdfSearchReconciliationDbRow {
  source_key: string;
  source_uri: string;
  pod_root: string;
  owner_web_id: string | null;
  provider_id: string | null;
  model: string | null;
  model_version: string | null;
  config_fingerprint: string | null;
  source_hash: string | null;
  source_version: string | null;
  state: RdfSearchReconciliationState;
  reason: string;
  attempt_count: number;
  next_attempt_at: string;
  lease_owner: string | null;
  lease_expires_at: string | null;
  failure_category: string | null;
  updated_at: string;
}

const PG_RDF_SEARCH_RECONCILIATION_SCHEMA_LOCK_KEY = 1_936_528_502;

/**
 * Durable product queue for RDF FTS/VEC parity work.
 *
 * One row per source, pegged to its current revision. Provider failures retain
 * the lease-independent binding and retry date. Older profile columns remain in
 * the schema so existing data survives an upgrade.
 */
export class RdfSearchReconciliationRepository {
  private readonly ready: Promise<void>;

  public constructor(private readonly db: IdentityDatabase) {
    this.ready = this.initialize();
  }

  public async waitForConfig(input: RdfSearchConfigWaitInput, now = new Date()): Promise<RdfSearchReconciliationRow> {
    return this.recordIntent(input, undefined, now);
  }

  public async enqueueOwnedSource(
    input: RdfSearchConfigWaitInput & { ownerWebId: string },
    now = new Date(),
  ): Promise<RdfSearchReconciliationRow> {
    return this.recordIntent(input, input.ownerWebId, now);
  }

  private async recordIntent(
    input: RdfSearchConfigWaitInput,
    ownerWebId: string | undefined,
    now: Date,
  ): Promise<RdfSearchReconciliationRow> {
    await this.ready;
    await this.assertSourceIdentity(input);
    const ts = timestampText(this.db, now);
    const state = ownerWebId === undefined ? 'waiting-config' : 'ready';
    const result = await executeQuery<RdfSearchReconciliationDbRow>(this.db, sql`
      INSERT INTO rdf_search_reconciliation (
        source_key,
        source_uri,
        pod_root,
        owner_web_id,
        pod_key,
        provider_id,
        model,
        model_version,
        config_fingerprint,
        source_hash,
        source_version,
        state,
        reason,
        attempt_count,
        next_attempt_at,
        lease_owner,
        lease_expires_at,
        failure_category,
        updated_at
      ) VALUES (
        ${input.sourceKey},
        ${input.sourceUri},
        ${input.podRoot},
        ${ownerWebId ?? null},
        ${ownerWebId ? indexRebuildPodKey(input.podRoot) : null},
        NULL,
        NULL,
        NULL,
        NULL,
        ${input.sourceHash ?? null},
        ${input.sourceVersion ?? null},
        ${state},
        ${input.reason},
        0,
        ${ts},
        NULL,
        NULL,
        ${input.failureCategory ?? null},
        ${ts}
      )
      ON CONFLICT (source_key) DO UPDATE SET
        source_uri = excluded.source_uri,
        owner_web_id = COALESCE(excluded.owner_web_id, rdf_search_reconciliation.owner_web_id),
        pod_key = COALESCE(excluded.pod_key, rdf_search_reconciliation.pod_key),
        index_connection = NULL,
        state = excluded.state,
        attempt_count = CASE WHEN excluded.owner_web_id IS NULL THEN rdf_search_reconciliation.attempt_count ELSE 0 END,
        next_attempt_at = CASE WHEN excluded.owner_web_id IS NULL
          THEN rdf_search_reconciliation.next_attempt_at ELSE excluded.next_attempt_at END,
        source_hash = excluded.source_hash,
        source_version = excluded.source_version,
        reason = excluded.reason,
        lease_owner = NULL,
        lease_expires_at = NULL,
        failure_category = excluded.failure_category,
        updated_at = excluded.updated_at
      WHERE rdf_search_reconciliation.pod_root = excluded.pod_root
        AND rdf_search_reconciliation.source_uri = excluded.source_uri
        AND (rdf_search_reconciliation.owner_web_id IS NULL
          OR rdf_search_reconciliation.owner_web_id = excluded.owner_web_id)
        AND (excluded.owner_web_id IS NULL
          OR rdf_search_reconciliation.pod_key IS NULL
          OR rdf_search_reconciliation.owner_web_id IS NULL
          OR (excluded.source_hash IS NULL AND excluded.source_version IS NULL)
          OR rdf_search_reconciliation.source_hash IS DISTINCT FROM excluded.source_hash
          OR rdf_search_reconciliation.source_version IS DISTINCT FROM excluded.source_version)
      RETURNING
        source_key,
        source_uri,
        pod_root,
        owner_web_id,
        provider_id,
        model,
        model_version,
        config_fingerprint,
        source_hash,
        source_version,
        state,
        reason,
        attempt_count,
        next_attempt_at,
        lease_owner,
        lease_expires_at,
        failure_category,
        updated_at
    `);

    if (!result.rows[0]) {
      const existing = await this.get(input.sourceKey);
      if (existing?.ownerWebId && existing.sourceUri === input.sourceUri && existing.podRoot === input.podRoot
        && (ownerWebId === undefined || (existing.ownerWebId === ownerWebId
          && existing.sourceHash === input.sourceHash && existing.sourceVersion === input.sourceVersion))) return existing;
      throw new Error('RDF search reconciliation source binding mismatch');
    }
    return mapRow(result.rows[0]);
  }

  public async get(sourceKey: string): Promise<RdfSearchReconciliationRow | undefined> {
    await this.ready;
    const result = await executeQuery<RdfSearchReconciliationDbRow>(this.db, sql`
      SELECT
        source_key,
        source_uri,
        pod_root,
        owner_web_id,
        provider_id,
        model,
        model_version,
        config_fingerprint,
        source_hash,
        source_version,
        state,
        reason,
        attempt_count,
        next_attempt_at,
        lease_owner,
        lease_expires_at,
        failure_category,
        updated_at
      FROM rdf_search_reconciliation
      WHERE source_key = ${sourceKey}
      LIMIT 1
    `);
    return result.rows[0] ? mapRow(result.rows[0]) : undefined;
  }

  public async unboundIntents(now: Date, limit: number): Promise<RdfSearchReconciliationRow[]> {
    await this.ready;
    const result = await executeQuery<RdfSearchReconciliationDbRow>(this.db, sql`
      SELECT * FROM rdf_search_reconciliation
      WHERE ${unboundAt(timestampText(this.db, now))}
      ORDER BY next_attempt_at, source_key LIMIT ${limit}
    `);
    return result.rows.map(mapRow);
  }

  /**
   * Promote an old intent only after registry verification. The snapshot guard
   * keeps a deleted, edited or already bound source from being resurrected.
   */
  public async rebindIntent(
    row: RdfSearchReconciliationRow, owner: { webId: string; podUrl: string } | undefined, now: Date,
  ): Promise<void> {
    await this.ready;
    const ts = timestampText(this.db, now);
    const delay = 15 * 60_000;
    await executeStatement(this.db, sql`
      UPDATE rdf_search_reconciliation
      SET owner_web_id = COALESCE(${owner?.webId ?? null}, owner_web_id),
          pod_key = ${owner ? indexRebuildPodKey(owner.podUrl) : null},
          pod_root = COALESCE(${owner?.podUrl ?? null}, pod_root),
          state = ${owner ? 'ready' : 'waiting-config'},
          next_attempt_at = ${owner ? ts : timestampText(this.db, new Date(now.getTime() + delay))},
          lease_owner = NULL,
          lease_expires_at = NULL,
          failure_category = ${owner ? null : 'source_owner_binding_unavailable'},
          updated_at = ${ts}
      WHERE source_key = ${row.sourceKey} AND source_uri = ${row.sourceUri}
        AND pod_root = ${row.podRoot}
        AND owner_web_id IS NOT DISTINCT FROM ${row.ownerWebId ?? null}
        AND source_hash IS NOT DISTINCT FROM ${row.sourceHash ?? null}
        AND source_version IS NOT DISTINCT FROM ${row.sourceVersion ?? null}
        AND updated_at = ${timestampText(this.db, row.updatedAt)}
        AND ${unboundAt(ts)}
    `);
  }

  public async runnableOwnedPodKeys(now: Date, limit: number): Promise<string[]> {
    await this.ready;
    const result = await executeQuery<{ pod_key: string }>(this.db, sql`
      SELECT pod_key FROM rdf_search_reconciliation
      WHERE pod_key IS NOT NULL AND owner_web_id IS NOT NULL
        AND ${runnableAt(timestampText(this.db, now))}
      GROUP BY pod_key ORDER BY MIN(next_attempt_at), pod_key LIMIT ${limit}
    `);
    return result.rows.map((row) => row.pod_key);
  }

  public async pendingOwnedSources(
    owner: { webId: string; podUrl: string },
  ): Promise<Array<{ reason: string; count: number }>> {
    await this.ready;
    const result = await executeQuery<{ reason: string; total: number | string }>(this.db, sql`
      SELECT COALESCE(failure_category, state) AS reason, COUNT(*) AS total
      FROM rdf_search_reconciliation
      WHERE pod_root = ${owner.podUrl} AND owner_web_id = ${owner.webId} AND state != 'applied'
      GROUP BY COALESCE(failure_category, state)
      ORDER BY total DESC, reason
    `);
    return result.rows.map(row => ({ reason: row.reason, count: Number(row.total) }));
  }

  public async leasedIndexConnection(sourceKey: string, workerId: string, now: Date):
    Promise<RdfSearchIndexConnection | undefined> {
    await this.ready;
    const result = await executeQuery<{ index_connection: string | null }>(this.db, sql`
      SELECT index_connection FROM rdf_search_reconciliation
      WHERE source_key = ${sourceKey} AND ${leaseHeld(workerId, timestampText(this.db, now))}
    `);
    if (!result.rows[0]) throw new Error('embedding_reconciliation_lease_lost');
    const binding = result.rows[0].index_connection;
    return binding ? JSON.parse(binding) as RdfSearchIndexConnection : undefined;
  }

  public async bindIndexConnection(
    sourceKey: string, workerId: string, binding: RdfSearchIndexConnection, now: Date,
  ): Promise<void> {
    await this.ready;
    const serialized = JSON.stringify({
      provider: binding.provider, model: binding.model,
      credentialId: binding.credentialId, credentialIri: binding.credentialIri,
    });
    const result = await executeQuery<{ source_key: string }>(this.db, sql`
      UPDATE rdf_search_reconciliation SET index_connection = ${serialized}
      WHERE source_key = ${sourceKey} AND ${leaseHeld(workerId, timestampText(this.db, now))}
        AND (index_connection IS NULL OR index_connection = ${serialized})
      RETURNING source_key
    `);
    if (!result.rows[0]) throw new Error('embedding_reconciliation_lease_or_binding_changed');
  }

  public async claimNext(
    workerId: string, ownedPodKey: string, now = new Date(), leaseDurationMs = 60_000,
  ): Promise<RdfSearchReconciliationRow | undefined> {
    await this.ready;
    const ts = timestampText(this.db, now);
    const leaseExpiresAt = timestampText(this.db, new Date(now.getTime() + leaseDurationMs));
    const ownedScope = sql`AND pod_key = ${ownedPodKey} AND owner_web_id IS NOT NULL`;
    const result = await executeQuery<RdfSearchReconciliationDbRow>(this.db, sql`
      UPDATE rdf_search_reconciliation
      SET state = 'in-progress',
          lease_owner = ${workerId},
          lease_expires_at = ${leaseExpiresAt},
          updated_at = ${ts}
      WHERE source_key = (
        SELECT source_key
        FROM rdf_search_reconciliation
        WHERE ${runnableAt(ts)} ${ownedScope}
        ORDER BY next_attempt_at ASC, source_key ASC
        LIMIT 1
      )
      AND ${runnableAt(ts)} ${ownedScope}
      RETURNING
        source_key,
        source_uri,
        pod_root,
        owner_web_id,
        provider_id,
        model,
        model_version,
        config_fingerprint,
        source_hash,
        source_version,
        state,
        reason,
        attempt_count,
        next_attempt_at,
        lease_owner,
        lease_expires_at,
        failure_category,
        updated_at
    `);

    return result.rows[0] ? mapRow(result.rows[0]) : undefined;
  }

  public async markRetryable(
    sourceKey: string,
    workerId: string,
    failureCategory: string,
    nextAttemptAt: Date,
    now = new Date(),
  ): Promise<void> {
    await this.ready;
    const result = await executeQuery<RdfSearchReconciliationDbRow>(this.db, sql`
      UPDATE rdf_search_reconciliation
      SET state = 'retryable',
          attempt_count = attempt_count + 1,
          next_attempt_at = ${timestampText(this.db, nextAttemptAt)},
          lease_owner = NULL,
          lease_expires_at = NULL,
          failure_category = ${failureCategory},
          updated_at = ${timestampText(this.db, now)}
      WHERE source_key = ${sourceKey}
        AND state = 'in-progress'
        AND lease_owner = ${workerId}
        AND lease_expires_at > ${timestampText(this.db, now)}
      RETURNING
        source_key,
        source_uri,
        pod_root,
        owner_web_id,
        provider_id,
        model,
        model_version,
        config_fingerprint,
        source_hash,
        source_version,
        state,
        reason,
        attempt_count,
        next_attempt_at,
        lease_owner,
        lease_expires_at,
        failure_category,
        updated_at
    `);
    if (!result.rows[0]) {
      throw new Error(`RDF search reconciliation ownership mismatch for source key ${sourceKey}`);
    }
  }

  public async complete(sourceKey: string, workerId: string, now = new Date()): Promise<void> {
    await this.ready;
    const result = await executeQuery<RdfSearchReconciliationDbRow>(this.db, sql`
      UPDATE rdf_search_reconciliation
      SET state = 'applied',
          lease_owner = NULL,
          lease_expires_at = NULL,
          failure_category = NULL,
          next_attempt_at = ${timestampText(this.db, now)},
          updated_at = ${timestampText(this.db, now)}
      WHERE source_key = ${sourceKey}
        AND state = 'in-progress'
        AND lease_owner = ${workerId}
        AND lease_expires_at > ${timestampText(this.db, now)}
      RETURNING
        source_key,
        source_uri,
        pod_root,
        owner_web_id,
        provider_id,
        model,
        model_version,
        config_fingerprint,
        source_hash,
        source_version,
        state,
        reason,
        attempt_count,
        next_attempt_at,
        lease_owner,
        lease_expires_at,
        failure_category,
        updated_at
    `);
    if (!result.rows[0]) {
      throw new Error(`RDF search reconciliation ownership mismatch for source key ${sourceKey}`);
    }
  }

  public async deleteSource(sourceKey: string): Promise<void> {
    await this.ready;
    await executeStatement(this.db, sql`
      DELETE FROM rdf_search_reconciliation
      WHERE source_key = ${sourceKey}
    `);
  }

  private async initialize(): Promise<void> {
    const durableColumns = ['owner_web_id', 'pod_key', 'index_connection'];
    await executePostgresLockedStatements(this.db, PG_RDF_SEARCH_RECONCILIATION_SCHEMA_LOCK_KEY, [
      `
        CREATE TABLE IF NOT EXISTS rdf_search_reconciliation (
          source_key TEXT PRIMARY KEY,
          source_uri TEXT NOT NULL,
          pod_root TEXT NOT NULL,
          owner_web_id TEXT,
          pod_key TEXT,
          index_connection TEXT,
          provider_id TEXT,
          model TEXT,
          model_version TEXT,
          config_fingerprint TEXT,
          source_hash TEXT,
          source_version TEXT,
          state TEXT NOT NULL,
          reason TEXT NOT NULL,
          attempt_count INTEGER NOT NULL DEFAULT 0,
          next_attempt_at TEXT NOT NULL,
          lease_owner TEXT,
          lease_expires_at TEXT,
          failure_category TEXT,
          updated_at TEXT NOT NULL
        )
      `,
      `
        CREATE INDEX IF NOT EXISTS rdf_search_reconciliation_runnable_idx
        ON rdf_search_reconciliation (state, next_attempt_at, lease_expires_at, source_key)
      `,
      ...isDatabaseSqlite(this.db) ? [] : durableColumns.map(column =>
        `ALTER TABLE rdf_search_reconciliation ADD COLUMN IF NOT EXISTS ${column} TEXT`),
    ]);
    if (isDatabaseSqlite(this.db)) {
      const hasColumn = async (column: string): Promise<boolean> => {
        const columns = await executeQuery<{ name: string }>(this.db, sql`PRAGMA table_info(rdf_search_reconciliation)`);
        return columns.rows.some(({ name }) => name === column);
      };
      for (const column of durableColumns) {
        if (await hasColumn(column)) continue;
        try {
          await executeStatement(this.db, sql.raw(`ALTER TABLE rdf_search_reconciliation ADD COLUMN ${column} TEXT`));
        } catch (error) {
          // CSS and API can both initialize an existing database.
          if (!await hasColumn(column)) throw error;
        }
      }
    }
  }

  private async assertSourceIdentity(input: { sourceKey: string; sourceUri: string; podRoot: string }): Promise<void> {
    assertSourceIdentity(await this.get(input.sourceKey), input);
  }
}

function leaseHeld(workerId: string, now: string) {
  return sql`state = 'in-progress' AND lease_owner = ${workerId} AND lease_expires_at > ${now}`;
}

function unboundAt(timestamp: string) {
  return sql`
    pod_key IS NULL AND state != 'applied'
    AND next_attempt_at <= ${timestamp}
    AND (state != 'in-progress' OR lease_expires_at <= ${timestamp})
  `;
}

function runnableAt(timestamp: string) {
  return sql`
    next_attempt_at <= ${timestamp}
    AND (
      state IN ('ready', 'retryable')
      OR (state = 'in-progress' AND lease_owner IS NOT NULL AND lease_expires_at <= ${timestamp})
    )
  `;
}

function mapRow(row: RdfSearchReconciliationDbRow): RdfSearchReconciliationRow {
  return {
    sourceKey: row.source_key,
    sourceUri: row.source_uri,
    podRoot: row.pod_root,
    ownerWebId: row.owner_web_id ?? undefined,
    providerId: row.provider_id ?? undefined,
    model: row.model ?? undefined,
    modelVersion: row.model_version ?? undefined,
    configFingerprint: row.config_fingerprint ?? undefined,
    sourceHash: row.source_hash ?? undefined,
    sourceVersion: row.source_version ?? undefined,
    state: row.state,
    reason: row.reason,
    attemptCount: Number(row.attempt_count),
    nextAttemptAt: parseTimestamp(row.next_attempt_at),
    leaseOwner: row.lease_owner ?? undefined,
    leaseExpiresAt: row.lease_expires_at ? parseTimestamp(row.lease_expires_at) : undefined,
    failureCategory: row.failure_category ?? undefined,
    updatedAt: parseTimestamp(row.updated_at),
  };
}

function assertSourceIdentity(
  existing: RdfSearchReconciliationRow | undefined,
  input: { sourceKey: string; sourceUri: string; podRoot: string },
): void {
  if (!existing) {
    return;
  }
  if (existing.podRoot !== input.podRoot) {
    throw new Error(`RDF search reconciliation Pod root is immutable for source key ${input.sourceKey}`);
  }
}

function timestampText(db: IdentityDatabase, date: Date): string {
  const value = toDbTimestamp(db, date);
  if (value instanceof Date) {
    return value.toISOString();
  }
  if (typeof value === 'number') {
    return new Date(value * 1000).toISOString();
  }
  return date.toISOString();
}

function parseTimestamp(value: string): Date {
  return fromDbTimestamp(value) ?? new Date(value);
}
