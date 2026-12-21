import type { SqliteDatabase } from '../../storage/SqliteRuntime';
import type { ApprovalDetail } from './ApprovalRequestDetail';

export interface ApprovalDetailRecord {
  approvalId: string;
  runId: string;
  attemptId: string;
  detail: ApprovalDetail;
  /** Epoch milliseconds; never later than the approval's own expiry. */
  expiresAt: number;
}

/**
 * Private, short-lived storage of open approval requests' full detail in the
 * execution device's own database. A record lives no longer than its request:
 * it is removed when the request is decided, expires or is cancelled, when its
 * attempt ends, and any leftover is removed when the device opens.
 */
export class ApprovalDetailStore {
  public constructor(private readonly db: SqliteDatabase) {
    // Removed rows are overwritten, not left readable in free pages.
    db.exec('PRAGMA secure_delete = ON');
    db.exec(`
      CREATE TABLE IF NOT EXISTS approval_detail (
        approval_id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL,
        attempt_id TEXT NOT NULL,
        detail_json TEXT NOT NULL,
        expires_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS approval_detail_attempt ON approval_detail (attempt_id);
    `);
  }

  public put(record: ApprovalDetailRecord): void {
    this.db.prepare(`
      INSERT INTO approval_detail (approval_id, run_id, attempt_id, detail_json, expires_at) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT (approval_id) DO UPDATE SET detail_json = excluded.detail_json, expires_at = excluded.expires_at
      WHERE approval_detail.run_id = excluded.run_id AND approval_detail.attempt_id = excluded.attempt_id
    `).run(record.approvalId, record.runId, record.attemptId, JSON.stringify(record.detail), Math.floor(record.expiresAt));
  }

  /** The live detail of one request of this Run; nothing once it expired or belongs to another Run. */
  public read(runId: string, approvalId: string, now = Date.now()): ApprovalDetail | undefined {
    const row = this.db.prepare<{ detail_json: string }>(`
      SELECT detail_json FROM approval_detail WHERE approval_id = ? AND run_id = ? AND expires_at > ?
    `).get(approvalId, runId, now);
    return row ? JSON.parse(row.detail_json) as ApprovalDetail : undefined;
  }

  public delete(approvalId: string): void {
    this.db.prepare('DELETE FROM approval_detail WHERE approval_id = ?').run(approvalId);
  }

  public deleteAttempt(attemptId: string): void {
    this.db.prepare('DELETE FROM approval_detail WHERE attempt_id = ?').run(attemptId);
  }

  /** Remove every record, when no request can be open: the device holds its storage lock and runs nothing yet. */
  public clear(): void {
    this.db.exec('DELETE FROM approval_detail');
  }
}
