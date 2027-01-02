import { validateRunModelReceipt, type RunModelReceipt } from './RunModelReceipt';
import type { SqliteDatabase } from '../../storage/SqliteRuntime';
import { assertCanonicalRunId, runExecutionScopeKey, type RunProjectionScope } from './RunProjectionIdentity';
import { RunStatus } from './schema';
import type { RunRecordData } from './store';

export { assertCanonicalRunId, runExecutionScopeKey, type RunProjectionScope };

export interface RunProjectionSnapshot {
  runId: string;
  status: RunRecordData['status'];
  startedAt?: number;
  completedAt?: number;
  updatedAt: number;
  modelReceipt?: RunModelReceipt;
}

/** A version is assigned by the execution device for the lifetime of this Run. */
export interface RunProjection extends RunProjectionSnapshot {
  version: number;
}

interface ProjectionHead {
  version: number;
  payload: string;
}

interface PendingProjection {
  sequence: number;
  projection: RunProjection;
}

export interface RunProjectionConfirmation {
  runId: string;
  version: number;
}

/**
 * One device and user's Pod projection stream. The Pod writer applies versions
 * conditionally and confirms the committed version, including on read-back after
 * an ambiguous write. The local cursor advances only through the pending prefix.
 */
export class RunProjectionOutbox {
  private readonly scopeKey: string;

  public constructor(private readonly db: SqliteDatabase, scope: RunProjectionScope) {
    this.scopeKey = runExecutionScopeKey(scope);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS run_projection_head (
        scope TEXT NOT NULL, run_id TEXT NOT NULL, version INTEGER NOT NULL, payload TEXT NOT NULL,
        PRIMARY KEY (scope, run_id)
      );
      CREATE TABLE IF NOT EXISTS run_projection_outbox (
        sequence INTEGER PRIMARY KEY AUTOINCREMENT, scope TEXT NOT NULL, payload TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS run_projection_outbox_scope
        ON run_projection_outbox (scope, sequence);
      CREATE TABLE IF NOT EXISTS run_projection_cursor (
        scope TEXT PRIMARY KEY, sequence INTEGER NOT NULL
      );
    `);
  }

  /** Replay of a committed Run snapshot repairs a missing outbox entry after restart. */
  public enqueue(projection: RunProjection): boolean {
    const validated = validateRunProjection(projection);
    const { version, ...snapshot } = validated;
    const payload = JSON.stringify(validated);
    return this.db.transaction(() => {
      const existing = this.head(snapshot.runId);
      if (existing && existing.version < version) assertReceiptUnchanged(snapshot, JSON.parse(existing.payload));
      if (existing && existing.version >= version) {
        if (existing.version === version && !sameSnapshot(snapshot, JSON.parse(existing.payload))) {
          throw new Error('Run projection version is already bound to another snapshot');
        }
        return false;
      }
      this.write(snapshot.runId, version, payload);
      return true;
    })();
  }

  /** Call with the current committed local Run, including during startup reconciliation. */
  public reconcile(snapshot: RunProjectionSnapshot): void {
    const current = validatedSnapshot(snapshot);
    this.db.transaction(() => {
      const existing = this.head(current.runId);
      if (existing) assertReceiptUnchanged(current, JSON.parse(existing.payload));
      if (existing && sameSnapshot(current, JSON.parse(existing.payload))) return;
      this.writeNext(current, existing);
    })();
  }

  /** Observe a native Run while retaining times already committed locally. */
  public reconcileNativeStatus(snapshot: RunProjectionSnapshot): boolean {
    return this.db.transaction(() => this.reconcileNativeStatusInTransaction(snapshot))();
  }

  /** Append to the outbox inside the caller's launch/finish transaction on this database. */
  public reconcileNativeStatusInTransaction(snapshot: RunProjectionSnapshot): boolean {
    const next = validatedSnapshot({ ...snapshot, ...(isTerminalProjection(snapshot.status) ? { completedAt: snapshot.updatedAt } : {}) });
    const existing = this.head(next.runId);
    const previous = existing && (JSON.parse(existing.payload) as RunProjection);
    if (previous && (isTerminalProjection(previous.status) ||
        (next.status === 'queued' && previous.status !== 'queued'))) return false;
    const startedAt = previous?.startedAt ?? next.startedAt;
    if (previous?.status === next.status && previous.startedAt === startedAt) return false;
    const updatedAt = Math.max(next.updatedAt, previous?.updatedAt ?? 0);
    this.writeNext({
      ...next, startedAt, updatedAt,
      completedAt: isTerminalProjection(next.status) ? updatedAt : undefined,
    }, existing);
    return true;
  }

  public cursor(): number {
    return this.db.prepare<{ sequence: number }>(
      'SELECT sequence FROM run_projection_cursor WHERE scope = ?',
    ).get(this.scopeKey)?.sequence ?? 0;
  }

  /** Whether a Run projection status is already final for outbox reconciliation. */
  public isTerminal(status: RunProjectionSnapshot['status']): boolean {
    return isTerminalProjection(status);
  }

  /**
   * A send failure leaves the same entry available for the next sync. If two
   * drains overlap, both may send it but neither can acknowledge past it.
   */
  public async syncNext(
    apply: (projection: RunProjection) => Promise<RunProjectionConfirmation>,
  ): Promise<boolean> {
    const pending = this.next();
    if (!pending) return false;

    const confirmed = await apply(pending.projection);
    if (confirmed.runId !== pending.projection.runId || !Number.isSafeInteger(confirmed.version) ||
        confirmed.version < pending.projection.version) {
      throw new Error('Pod did not confirm the Run projection');
    }

    this.db.transaction(() => {
      if (pending.sequence <= this.cursor()) return;
      if (this.next()?.sequence !== pending.sequence) {
        throw new Error('Run projection acknowledgement is out of order');
      }
      this.db.prepare(`
        INSERT INTO run_projection_cursor (scope, sequence) VALUES (?, ?)
        ON CONFLICT (scope) DO UPDATE SET sequence = excluded.sequence
      `).run(this.scopeKey, pending.sequence);
      this.db.prepare('DELETE FROM run_projection_outbox WHERE scope = ? AND sequence = ?')
        .run(this.scopeKey, pending.sequence);
    })();
    return true;
  }

  private next(): PendingProjection | undefined {
    const row = this.db.prepare<{ sequence: number; payload: string }>(`
      SELECT sequence, payload FROM run_projection_outbox WHERE scope = ? ORDER BY sequence LIMIT 1
    `).get(this.scopeKey);
    return row && { sequence: row.sequence, projection: JSON.parse(row.payload) as RunProjection };
  }

  private head(runId: string): ProjectionHead | undefined {
    return this.db.prepare<ProjectionHead>(
      'SELECT version, payload FROM run_projection_head WHERE scope = ? AND run_id = ?',
    ).get(this.scopeKey, runId);
  }

  private writeNext(snapshot: RunProjectionSnapshot, existing: ProjectionHead | undefined): void {
    const version = (existing?.version ?? 0) + 1;
    if (!Number.isSafeInteger(version)) throw new Error('Run projection version exhausted');
    this.write(snapshot.runId, version, JSON.stringify({ ...snapshot, version }));
  }

  private write(runId: string, version: number, payload: string): void {
    this.db.prepare(`
      INSERT INTO run_projection_head (scope, run_id, version, payload) VALUES (?, ?, ?, ?)
      ON CONFLICT (scope, run_id) DO UPDATE SET version = excluded.version, payload = excluded.payload
    `).run(this.scopeKey, runId, version, payload);
    this.db.prepare('INSERT INTO run_projection_outbox (scope, payload) VALUES (?, ?)')
      .run(this.scopeKey, payload);
  }
}

export function isTerminalProjection(status: RunProjectionSnapshot['status']): boolean {
  return status === RunStatus.COMPLETED || status === RunStatus.FAILED || status === RunStatus.CANCELLED;
}

export function validateRunProjection(projection: RunProjection): RunProjection {
  const snapshot = validatedSnapshot(projection);
  const { version } = projection;
  if (!Number.isSafeInteger(version) || version < 1) throw new Error('Invalid versioned Run projection');
  return { ...snapshot, version };
}

function validatedSnapshot(snapshot: RunProjectionSnapshot): RunProjectionSnapshot {
  const { runId, status, startedAt, completedAt, updatedAt } = snapshot;
  assertCanonicalRunId(runId);
  if (!Object.values(RunStatus).includes(status) || !Number.isFinite(updatedAt) ||
      (startedAt !== undefined && !Number.isFinite(startedAt)) ||
      (completedAt !== undefined && !Number.isFinite(completedAt))) {
    throw new Error('Invalid versioned Run projection');
  }
  const modelReceipt = snapshot.modelReceipt === undefined ? undefined : validateRunModelReceipt(snapshot.modelReceipt);
  if (modelReceipt && (status !== 'completed' || modelReceipt.runId !== runId || completedAt === undefined ||
      modelReceipt.confirmedAt > completedAt || (startedAt !== undefined && modelReceipt.confirmedAt < startedAt))) {
    throw new Error('Run model receipt is not bound to this completed execution');
  }
  return { runId, status, startedAt, completedAt, updatedAt, ...(modelReceipt ? { modelReceipt } : {}) };
}

function sameSnapshot(left: RunProjectionSnapshot, right: RunProjectionSnapshot): boolean {
  return left.runId === right.runId && left.status === right.status && left.updatedAt === right.updatedAt &&
    left.startedAt === right.startedAt && left.completedAt === right.completedAt &&
    JSON.stringify(left.modelReceipt) === JSON.stringify(right.modelReceipt);
}

function assertReceiptUnchanged(next: RunProjectionSnapshot, previous: RunProjectionSnapshot): void {
  if (previous.modelReceipt && JSON.stringify(next.modelReceipt) !== JSON.stringify(previous.modelReceipt)) {
    throw new Error('A completed Run model receipt cannot be replaced or removed');
  }
}
