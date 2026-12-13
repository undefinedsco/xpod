import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import {
  executePostgresLockedStatements, executeQuery, executeStatement, getIdentityDatabase, isDatabaseSqlite, type IdentityDatabase,
} from './db';

export interface RunDevicePairingScope {
  webId: string;
  podIri: string;
}

export interface RunDevicePairing extends RunDevicePairingScope {
  id: string;
  deviceId: string;
  origin: string;
  expiresAt: number;
  confirmed: boolean;
}

interface StoredPairing {
  id: string;
  web_id: string;
  pod_iri: string;
  device_id: string;
  origin: string;
  expires_at: number | string;
  confirmed: number | string;
}

const PAIRING_WINDOW_MS = 10 * 60_000;
const CREATE_PAIRINGS = `CREATE TABLE IF NOT EXISTS run_device_pairing (
  id TEXT PRIMARY KEY, web_id TEXT NOT NULL, pod_iri TEXT NOT NULL, device_id TEXT NOT NULL,
  origin TEXT NOT NULL, expires_at BIGINT NOT NULL, confirmed INTEGER NOT NULL DEFAULT 0,
  UNIQUE (web_id, pod_iri, device_id)
)`;
const PAIRINGS_BY_DEVICE = 'CREATE INDEX IF NOT EXISTS run_device_pairing_by_device ON run_device_pairing (device_id)';

function pairing(row: StoredPairing): RunDevicePairing {
  return {
    id: row.id, webId: row.web_id, podIri: row.pod_iri, deviceId: row.device_id, origin: row.origin,
    expiresAt: Number(row.expires_at), confirmed: Number(row.confirmed) === 1,
  };
}

export class RunDevicePairingRepository {
  private readonly db: IdentityDatabase;
  private readonly ready: Promise<void>;

  public constructor(databaseUrl: string, private readonly now: () => number = Date.now) {
    this.db = getIdentityDatabase(databaseUrl);
    this.ready = this.initialize();
  }

  public async request(scope: RunDevicePairingScope & { deviceId: string; origin: string }): Promise<RunDevicePairing> {
    await this.ready;
    const now = this.now();
    // Retrying the same owner request preserves the record the device may
    // already be reading. Only an expired, unconfirmed request can be replaced.
    await executeStatement(this.db, sql`
      INSERT INTO run_device_pairing (id, web_id, pod_iri, device_id, origin, expires_at)
      VALUES (${randomUUID()}, ${scope.webId}, ${scope.podIri}, ${scope.deviceId}, ${scope.origin}, ${now + PAIRING_WINDOW_MS})
      ON CONFLICT (web_id, pod_iri, device_id) DO UPDATE SET
        id = excluded.id, origin = excluded.origin, expires_at = excluded.expires_at
      WHERE run_device_pairing.confirmed = 0 AND run_device_pairing.expires_at <= ${now}
    `);
    const rows = await executeQuery<StoredPairing>(this.db, sql`
      SELECT * FROM run_device_pairing
      WHERE web_id = ${scope.webId} AND pod_iri = ${scope.podIri} AND device_id = ${scope.deviceId}
    `);
    if (!rows.rows[0]) throw new Error('Pairing is no longer available');
    return pairing(rows.rows[0]);
  }

  public async list(scope: RunDevicePairingScope): Promise<RunDevicePairing[]> {
    await this.ready;
    const rows = await executeQuery<StoredPairing>(this.db, sql`
      SELECT * FROM run_device_pairing WHERE web_id = ${scope.webId} AND pod_iri = ${scope.podIri}
      AND (confirmed = 1 OR expires_at > ${this.now()}) ORDER BY device_id
    `);
    return rows.rows.map(pairing);
  }

  public async activeForDevice(deviceId: string): Promise<RunDevicePairing[]> {
    await this.ready;
    const rows = await executeQuery<StoredPairing>(this.db, sql`
      SELECT * FROM run_device_pairing WHERE device_id = ${deviceId}
      AND (confirmed = 1 OR expires_at > ${this.now()}) ORDER BY id
    `);
    return rows.rows.map(pairing);
  }

  public async forDevice(deviceId: string, id: string): Promise<RunDevicePairing | undefined> {
    await this.ready;
    const rows = await executeQuery<StoredPairing>(this.db, sql`
      SELECT * FROM run_device_pairing WHERE device_id = ${deviceId} AND id = ${id}
      AND (confirmed = 1 OR expires_at > ${this.now()})
    `);
    return rows.rows[0] && pairing(rows.rows[0]);
  }

  public async confirm(expected: RunDevicePairing): Promise<boolean> {
    await this.ready;
    const rows = await executeQuery<{ id: string }>(this.db, sql`
      UPDATE run_device_pairing SET confirmed = 1
      WHERE id = ${expected.id} AND device_id = ${expected.deviceId} AND origin = ${expected.origin}
      AND web_id = ${expected.webId} AND pod_iri = ${expected.podIri}
      AND (confirmed = 1 OR expires_at > ${this.now()}) RETURNING id
    `);
    return rows.rows.length === 1;
  }

  public async revoke(scope: RunDevicePairingScope, id: string): Promise<boolean> {
    await this.ready;
    const rows = await executeQuery<{ id: string }>(this.db, sql`
      DELETE FROM run_device_pairing WHERE web_id = ${scope.webId} AND pod_iri = ${scope.podIri}
      AND id = ${id} RETURNING id
    `);
    return rows.rows.length === 1;
  }

  private async initialize(): Promise<void> {
    if (isDatabaseSqlite(this.db)) {
      await executeStatement(this.db, sql.raw(CREATE_PAIRINGS));
      await executeStatement(this.db, sql.raw(PAIRINGS_BY_DEVICE));
    } else {
      await executePostgresLockedStatements(this.db, 1_936_528_509, [CREATE_PAIRINGS, PAIRINGS_BY_DEVICE]);
    }
  }
}
