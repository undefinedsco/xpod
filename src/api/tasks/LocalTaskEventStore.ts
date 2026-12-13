import { createHash } from 'node:crypto';
import type { SqliteDatabase } from '../../storage/SqliteRuntime';
import { runExecutionScopeKey, type RunProjectionScope } from '../runs/RunProjectionOutbox';
import type { EventLocalRunReference } from '../runs/ScheduledLocalRun';

export interface LocalTaskEventInput {
  id: string;
  at: number;
  eventName: string;
  payload?: Record<string, unknown>;
}

export interface TaskEventReference {
  id: string;
  at: number;
  hasPayload: boolean;
  sourceDeviceId?: string;
}

interface EventRow {
  id: string;
  event_name: string;
  occurred_at: number;
  has_payload: number;
  body: string | null;
  body_digest: string;
  task_ids: string | null;
  confirmed: number;
}

export type StagedTaskEvent = {
  confirmed: boolean;
  selectTasks(candidates: string[]): string[];
  confirm(): void;
};

/** The source keeps the event body until every intended device admission has a durable receipt. */
export class LocalTaskEventStore {
  public constructor(private readonly db: SqliteDatabase) {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS local_task_event (
        scope TEXT NOT NULL, id TEXT NOT NULL, event_name TEXT NOT NULL, occurred_at INTEGER NOT NULL,
        has_payload INTEGER NOT NULL, body TEXT, body_digest TEXT NOT NULL,
        task_ids TEXT, confirmed INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (scope, id)
      );
    `);
  }

  public stage(scope: RunProjectionScope, input: LocalTaskEventInput): TaskEventReference {
    if (![input.id, input.eventName].every(value => typeof value === 'string' && /^[\w.:-]{1,200}$/u.test(value)) ||
        !Number.isSafeInteger(input.at) || input.at < 0 || input.at > Math.floor(Date.now() / 1000)) {
      throw new Error('Invalid device task event identity');
    }
    if (input.payload !== undefined && (!input.payload || typeof input.payload !== 'object' || Array.isArray(input.payload))) {
      throw new Error('Device task event payload must be a JSON object');
    }
    const body = input.payload === undefined ? null : JSON.stringify(input.payload);
    if (body !== null && Buffer.byteLength(body) > 64 * 1024) throw new Error('Device task event is too large');
    const digest = createHash('sha256').update(body ?? '').digest('hex');
    const reference = { id: input.id, at: input.at, hasPayload: body !== null, sourceDeviceId: scope.deviceId };
    const key = runExecutionScopeKey(scope);
    this.db.transaction(() => {
      this.db.prepare(`
        INSERT INTO local_task_event (scope, id, event_name, occurred_at, has_payload, body, body_digest)
        VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING
      `).run(key, reference.id, input.eventName, reference.at, Number(reference.hasPayload), body, digest);
      if (this.requireEvent(key, input.eventName, reference).body_digest !== digest) {
        throw new Error('Event id is already bound to different input');
      }
    })();
    return reference;
  }

  public find(scope: RunProjectionScope, eventName: string, reference: TaskEventReference): StagedTaskEvent {
    if (reference.sourceDeviceId !== scope.deviceId) throw new Error('Event belongs to another source device');
    const key = runExecutionScopeKey(scope);
    const event = this.requireEvent(key, eventName, reference);
    return {
      confirmed: Boolean(event.confirmed),
      selectTasks: candidates => this.db.transaction(() => {
        this.db.prepare(`
          UPDATE local_task_event SET task_ids = ?
          WHERE scope = ? AND id = ? AND task_ids IS NULL
        `).run(JSON.stringify(candidates), key, reference.id);
        return JSON.parse(this.requireEvent(key, eventName, reference).task_ids!) as string[];
      })(),
      confirm: () => {
        this.db.prepare(`
          UPDATE local_task_event SET confirmed = 1, body = NULL WHERE scope = ? AND id = ?
        `).run(key, reference.id);
      },
    };
  }

  public readPayload(scope: RunProjectionScope, reference: EventLocalRunReference): Record<string, unknown> {
    const key = runExecutionScopeKey(scope);
    const event = this.requireEvent(key, reference.eventName, {
      id: reference.eventId, at: reference.scheduledFor, hasPayload: reference.hasPayload,
    });
    if (event.body === null || reference.targetDeviceId !== scope.deviceId) throw new Error('Event payload is not available on this device');
    return JSON.parse(event.body);
  }

  public pending(): { scope: RunProjectionScope; eventName: string; reference: TaskEventReference }[] {
    return this.db.prepare<Pick<EventRow, 'id' | 'event_name' | 'occurred_at' | 'has_payload'> & { scope: string }>(`
      SELECT scope, id, event_name, occurred_at, has_payload FROM local_task_event WHERE confirmed = 0 ORDER BY rowid
    `).all().map(row => {
      const [webId, podIri, deviceId] = JSON.parse(row.scope);
      return {
        scope: { webId, podIri, deviceId }, eventName: row.event_name,
        reference: { id: row.id, at: row.occurred_at, hasPayload: Boolean(row.has_payload), sourceDeviceId: deviceId },
      };
    });
  }

  private requireEvent(key: string, name: string, reference: TaskEventReference): EventRow {
    const row = this.db.prepare<EventRow>('SELECT * FROM local_task_event WHERE scope = ? AND id = ?').get(key, reference.id);
    if (!row || row.event_name !== name || row.occurred_at !== reference.at || row.has_payload !== Number(reference.hasPayload)) {
      throw new Error('No matching staged device event');
    }
    return row;
  }
}
