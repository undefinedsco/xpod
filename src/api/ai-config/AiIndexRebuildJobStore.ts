import { indexRebuildPodKey } from '../../search/RdfSearchReconciliationRepository';
import { sql } from 'drizzle-orm';
import {
  executePostgresLockedStatements,
  executeQuery,
  executeStatement,
  isDatabaseSqlite,
  type IdentityDatabase,
} from '../../identity/drizzle/db';
import type { AiConfigOwner, AiConfigRebuildJob, AiConfigRebuildTarget } from '../handlers/AiConfigHandler';
import type { IndexGatewayBinding } from '../ai-gateway/AiGatewayService';
import type { IndexRebuildWaitReason, PodSearchIndexRebuildCheckpoint, PodSearchIndexRebuildPhase } from './PodSearchIndexRebuilder';

type Owner = Pick<AiConfigOwner, 'webId' | 'podUrl'>;
export interface AiIndexRebuildDelivery { jobId: string; podKey: string; generation: number }

export interface IndexRebuildExecution {
  owner: Owner;
  target: AiConfigRebuildTarget;
  checkpoints: IndexRebuildCheckpoints;
}

export type IndexRebuildCheckpoints = Partial<Record<PodSearchIndexRebuildPhase, PodSearchIndexRebuildCheckpoint>>;

// Allow one outbox interval for an acknowledged event to reach its consumer.
const dispatchClaimTimeoutMs = 60_000;
const executionLeaseMs = 120_000;

interface JobRow {
  id: string;
  web_id: string;
  pod_url: string;
  target: AiConfigRebuildTarget;
  status: AiConfigRebuildJob['status'];
  created_at: string;
  started_at: string | null;
  completed_at: string | null;
  error: string | null;
  retry_after: string | null;
  fts_checkpoint: string | null;
  vector_checkpoint: string | null;
}

function publicJob(row: JobRow): AiConfigRebuildJob {
  return {
    id: row.id,
    target: row.target,
    status: row.status,
    createdAt: row.created_at,
    ...(row.started_at ? { startedAt: row.started_at } : {}),
    ...(row.completed_at ? { completedAt: row.completed_at } : {}),
    progress: row.status === 'succeeded' ? 100 : row.status === 'running' ? 1 : 0,
    ...(row.error ? { error: row.error } : {}),
    ...(row.status === 'queued' && row.retry_after ? { retryAt: row.retry_after } : {}),
  };
}

/** Exact Pod scope for the Inngest function's concurrency key. */
export { indexRebuildPodKey };

/** Operational job state. The Pod remains authoritative for config and source data. */
export class AiIndexRebuildJobStore {
  private initialization?: Promise<void>;

  public constructor(private readonly db: IdentityDatabase) {}

  public async create(owner: Owner, id: string, target: AiConfigRebuildTarget, now: string): Promise<AiConfigRebuildJob> {
    await this.ready();
    await executeStatement(this.db, sql`
      INSERT INTO xpod_ai_index_rebuild (id, web_id, pod_url, pod_key, target, status, created_at)
      VALUES (${id}, ${owner.webId}, ${owner.podUrl}, ${indexRebuildPodKey(owner.podUrl)}, ${target}, 'queued', ${now})
    `);
    return { id, target, status: 'queued', createdAt: now, progress: 0 };
  }

  public async recent(owner: Owner, limit: number): Promise<{ pending: number; recent: AiConfigRebuildJob[] }> {
    await this.ready();
    const match = sql`web_id = ${owner.webId} AND pod_url = ${owner.podUrl}`;
    const [recent, pending] = await Promise.all([
      executeQuery<JobRow>(this.db, sql`
        SELECT * FROM xpod_ai_index_rebuild WHERE ${match}
        ORDER BY created_at DESC, id DESC LIMIT ${limit}
      `),
      executeQuery<{ count: number | string }>(this.db, sql`
        SELECT COUNT(*) AS count FROM xpod_ai_index_rebuild WHERE ${match} AND status IN ('queued', 'running')
      `),
    ]);
    return { pending: Number(pending.rows[0]?.count ?? 0), recent: recent.rows.map(publicJob) };
  }

  public async pendingDeliveries(limit: number, now: string): Promise<AiIndexRebuildDelivery[]> {
    await this.ready();
    // Inngest can accept an event before its function is registered. A queued
    // job with an old dispatch receipt has never begun this generation. Fence
    // delayed callbacks before offering a new event ID to the outbox. A
    // running generation can also disappear when both executor and scheduler
    // restart. Only leased executions are eligible for this second recovery.
    const claimDeadline = new Date(Date.parse(now) - dispatchClaimTimeoutMs).toISOString();
    const stale = sql`(
      (status = 'queued' AND dispatched_at <= ${claimDeadline})
      OR (status = 'running' AND execution_lease_until <= ${now})
    )`;
    await executeStatement(this.db, sql`
      UPDATE xpod_ai_index_rebuild
      SET status = 'queued', generation = generation + 1, dispatched_at = NULL, execution_lease_until = NULL
      WHERE ${stale} AND id IN (
        SELECT id FROM xpod_ai_index_rebuild
        WHERE ${stale}
        ORDER BY COALESCE(execution_lease_until, dispatched_at), id LIMIT ${limit}
      )
    `);
    const result = await executeQuery<{ id: string; pod_key: string; generation: number }>(this.db, sql`
      SELECT id, pod_key, generation FROM xpod_ai_index_rebuild
      WHERE status = 'queued' AND dispatched_at IS NULL
        AND (retry_after IS NULL OR retry_after <= ${now})
      ORDER BY created_at, id LIMIT ${limit}
    `);
    return result.rows.map((row) => ({ jobId: row.id, podKey: row.pod_key, generation: row.generation }));
  }

  public async markDispatched(delivery: AiIndexRebuildDelivery, now: string): Promise<void> {
    await this.ready();
    await executeStatement(this.db, sql`
      UPDATE xpod_ai_index_rebuild SET dispatched_at = ${now}
      WHERE ${matchDelivery(delivery)} AND dispatched_at IS NULL
    `);
  }

  /** Event data carries a job id and concurrency key. Only a stored match can run. */
  public async start(delivery: AiIndexRebuildDelivery, now: string): Promise<IndexRebuildExecution | undefined> {
    await this.ready();
    const result = await executeQuery<JobRow>(this.db, sql`
      UPDATE xpod_ai_index_rebuild SET status = 'running', started_at = COALESCE(started_at, ${now}),
        error = NULL, retry_after = NULL, execution_lease_until = ${executionLeaseUntil(now)}
      WHERE ${matchDelivery(delivery)} AND status IN ('queued', 'running')
        AND (retry_after IS NULL OR retry_after <= ${now})
        AND (execution_lease_until IS NULL OR execution_lease_until > ${now})
      RETURNING *
    `);
    const row = result.rows[0];
    return row && { owner: { webId: row.web_id, podUrl: row.pod_url }, target: row.target, checkpoints: {
      ...(row.fts_checkpoint ? { fts: JSON.parse(row.fts_checkpoint) as PodSearchIndexRebuildCheckpoint } : {}),
      ...(row.vector_checkpoint ? { vector: JSON.parse(row.vector_checkpoint) as PodSearchIndexRebuildCheckpoint } : {}),
    } };
  }

  public async renewExecution(delivery: AiIndexRebuildDelivery, now: string): Promise<void> {
    await this.ready();
    const { rows } = await executeQuery<{ id: string }>(this.db, sql`
      UPDATE xpod_ai_index_rebuild SET execution_lease_until = ${executionLeaseUntil(now)}
      WHERE ${liveExecution(delivery, now)}
      RETURNING id
    `);
    if (!rows.length) throw new Error('Index rebuild execution is no longer current');
  }

  public async assertExecution(delivery: AiIndexRebuildDelivery, now: string): Promise<void> {
    await this.ready();
    const { rows } = await executeQuery<{ id: string }>(this.db, sql`
      SELECT id FROM xpod_ai_index_rebuild WHERE ${liveExecution(delivery, now)}
    `);
    if (!rows.length) throw new Error('Index rebuild execution is no longer current');
  }

  public async defer(delivery: AiIndexRebuildDelivery, reason: IndexRebuildWaitReason, retryAfter: string, now: string): Promise<void> {
    await this.ready();
    await executeStatement(this.db, sql`
      UPDATE xpod_ai_index_rebuild SET status = 'queued', generation = generation + 1,
        error = ${reason}, retry_after = ${retryAfter}, dispatched_at = NULL, execution_lease_until = NULL
      WHERE ${liveExecution(delivery, now)}
    `);
  }

  public async checkpoint(delivery: AiIndexRebuildDelivery, phase: PodSearchIndexRebuildPhase):
  Promise<PodSearchIndexRebuildCheckpoint | undefined> {
    await this.ready();
    const column = checkpointColumn(phase);
    const { rows } = await executeQuery<{ value: string | null }>(this.db, sql`
      SELECT ${column} AS value FROM xpod_ai_index_rebuild
      WHERE ${matchDelivery(delivery)} AND status = 'running'
    `);
    if (!rows[0]) throw new Error('Index rebuild execution is no longer current');
    return rows[0].value ? JSON.parse(rows[0].value) as PodSearchIndexRebuildCheckpoint : undefined;
  }

  public async saveCheckpoint(
    delivery: AiIndexRebuildDelivery, phase: PodSearchIndexRebuildPhase, checkpoint: PodSearchIndexRebuildCheckpoint, now: string,
  ): Promise<void> {
    await this.ready();
    const column = checkpointColumn(phase);
    const { rows } = await executeQuery<{ id: string }>(this.db, sql`
      UPDATE xpod_ai_index_rebuild SET ${column} = ${JSON.stringify(checkpoint)}
      WHERE ${liveExecution(delivery, now)}
      RETURNING id
    `);
    if (!rows[0]) throw new Error('Index rebuild execution is no longer current');
  }

  public async indexConnection(delivery: AiIndexRebuildDelivery): Promise<IndexGatewayBinding | undefined> {
    await this.ready();
    const { rows } = await executeQuery<{ index_connection: string | null }>(this.db, sql`
      SELECT index_connection FROM xpod_ai_index_rebuild
      WHERE ${matchDelivery(delivery)} AND status = 'running'
    `);
    if (!rows[0]) throw new Error('Index rebuild execution is no longer current');
    return rows[0].index_connection ? JSON.parse(rows[0].index_connection) as IndexGatewayBinding : undefined;
  }

  public async bindIndexConnection(delivery: AiIndexRebuildDelivery, binding: IndexGatewayBinding): Promise<void> {
    await this.ready();
    const { provider, model, credentialId, credentialIri } = binding;
    const payload = JSON.stringify({ provider, model, credentialId, credentialIri });
    const { rows } = await executeQuery<{ id: string }>(this.db, sql`
      UPDATE xpod_ai_index_rebuild SET index_connection = ${payload}
      WHERE ${matchDelivery(delivery)} AND status = 'running'
        AND (index_connection IS NULL OR index_connection = ${payload})
      RETURNING id
    `);
    if (!rows[0]) throw new Error('Index rebuild connection binding changed');
  }

  public async finish(delivery: AiIndexRebuildDelivery, status: 'succeeded' | 'failed', now: string): Promise<void> {
    await this.ready();
    await executeStatement(this.db, sql`
      UPDATE xpod_ai_index_rebuild SET status = ${status}, completed_at = ${now},
        error = ${status === 'failed' ? 'Rebuild failed' : null},
        fts_checkpoint = NULL, vector_checkpoint = NULL, index_connection = NULL, execution_lease_until = NULL
      WHERE ${matchDelivery(delivery)} AND status IN ('queued', 'running')
        AND (execution_lease_until IS NULL OR execution_lease_until > ${now})
    `);
  }

  private ready(): Promise<void> {
    this.initialization ??= executePostgresLockedStatements(this.db, 71915026, [
      `CREATE TABLE IF NOT EXISTS xpod_ai_index_rebuild (
        id TEXT PRIMARY KEY,
        web_id TEXT NOT NULL,
        pod_url TEXT NOT NULL,
        pod_key TEXT NOT NULL,
        target TEXT NOT NULL,
        status TEXT NOT NULL,
        created_at TEXT NOT NULL,
        dispatched_at TEXT,
        started_at TEXT,
        completed_at TEXT,
        error TEXT,
        generation INTEGER NOT NULL DEFAULT 0,
        retry_after TEXT,
        fts_checkpoint TEXT,
        vector_checkpoint TEXT,
        index_connection TEXT,
        execution_lease_until TEXT
      )`,
      'CREATE INDEX IF NOT EXISTS xpod_ai_index_rebuild_owner ON xpod_ai_index_rebuild (web_id, pod_url, created_at)',
      ...isDatabaseSqlite(this.db) ? [] : ['ALTER TABLE xpod_ai_index_rebuild ADD COLUMN IF NOT EXISTS execution_lease_until TEXT'],
    ]).then(async () => {
      if (!isDatabaseSqlite(this.db)) return;
      const hasColumn = async (): Promise<boolean> => {
        const { rows } = await executeQuery<{ name: string }>(this.db, sql`PRAGMA table_info(xpod_ai_index_rebuild)`);
        return rows.some(({ name }) => name === 'execution_lease_until');
      };
      if (await hasColumn()) return;
      try {
        await executeStatement(this.db, sql`ALTER TABLE xpod_ai_index_rebuild ADD COLUMN execution_lease_until TEXT`);
      } catch (error) {
        if (!await hasColumn()) throw error;
      }
    }).catch((error: unknown) => {
      this.initialization = undefined;
      throw error;
    });
    return this.initialization;
  }
}

function matchDelivery(delivery: AiIndexRebuildDelivery) {
  return sql`id = ${delivery.jobId} AND pod_key = ${delivery.podKey} AND generation = ${delivery.generation}`;
}

function liveExecution(delivery: AiIndexRebuildDelivery, now: string) {
  return sql`${matchDelivery(delivery)} AND status = 'running' AND execution_lease_until > ${now}`;
}

function executionLeaseUntil(now: string): string {
  return new Date(Date.parse(now) + executionLeaseMs).toISOString();
}

function checkpointColumn(phase: PodSearchIndexRebuildPhase) {
  return phase === 'fts' ? sql`fts_checkpoint` : sql`vector_checkpoint`;
}
