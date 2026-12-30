import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createSqliteRuntime } from '../../packages/xpod-afs/src/sqlite/SqliteRuntime';
import type { SqliteDatabase } from '../../src/storage/SqliteRuntime';
import { RunProjectionOutbox, type RunProjection, type RunProjectionScope } from '../../src/api/runs/RunProjectionOutbox';

const scope: RunProjectionScope = {
  webId: 'https://id.example/alice#me', podIri: 'https://pod.example/alice/', deviceId: 'mini',
};
const runId = 'task/example/2026/11/25/runs.ttl#run_example';
const queued: RunProjection = { runId, version: 1, status: 'queued', updatedAt: 100 };
const running: RunProjection = { ...queued, version: 2, status: 'running', startedAt: 101, updatedAt: 101 };
const completed: RunProjection = { ...running, version: 3, status: 'completed', completedAt: 103, updatedAt: 103 };
const runtime = createSqliteRuntime();

describe('Run projection outbox', () => {
  let directory: string;
  let db: SqliteDatabase;

  beforeEach(() => {
    mkdirSync('.test-data', { recursive: true });
    directory = mkdtempSync(join('.test-data', 'run-projection-'));
    db = runtime.openDatabase(join(directory, 'runs.sqlite'));
  });

  afterEach(() => {
    db.close();
    rmSync(directory, { recursive: true });
  });

  function reopen(): RunProjectionOutbox {
    db.close();
    db = runtime.openDatabase(join(directory, 'runs.sqlite'));
    return new RunProjectionOutbox(db, scope);
  }

  it('retains receipt after restart and rejects same-version replacement', async () => {
    const modelReceipt = { schemaVersion: 1 as const, requestedModel: 'model-1', reportedModel: 'model-1',
      nativeSessionId: 'native-1', confirmationMethod: 'session-state' as const, adapter: 'acp-exact-model' as const,
      confirmedAt: 102, lifecycle: 'turn-completed' as const, runId, attemptId: 'attempt-1', ...scope,
      workspace: `${scope.podIri}work/`, executor: 'claude' };
    const snapshot = { ...completed, modelReceipt };
    let outbox = new RunProjectionOutbox(db, scope);
    outbox.enqueue(snapshot);
    outbox = reopen();
    expect(() => outbox.enqueue({ ...snapshot, modelReceipt: { ...modelReceipt, nativeSessionId: 'other' } })).toThrow('another snapshot');
    expect(() => outbox.enqueue({ ...completed, version: 4 })).toThrow('cannot be replaced or removed');
    expect(() => outbox.reconcile(completed)).toThrow('cannot be replaced or removed');
    await expect(outbox.syncNext(async () => { throw new Error('offline'); })).rejects.toThrow('offline');
    outbox = reopen();
    const apply = vi.fn(async (projection: RunProjection) => projection);
    await outbox.syncNext(apply);
    expect(apply).toHaveBeenCalledWith(snapshot);
  });

  it('repairs a missing projection, then confirms the persisted pending prefix after restart', async () => {
    let outbox = new RunProjectionOutbox(db, scope);
    expect(outbox.enqueue(queued)).toBe(true);
    expect(outbox.enqueue(running)).toBe(true);
    expect(outbox.enqueue(running)).toBe(false);
    await expect(outbox.syncNext(async () => { throw new Error('offline'); })).rejects.toThrow('offline');
    expect(outbox.cursor()).toBe(0);

    outbox = reopen();
    expect(outbox.enqueue(queued)).toBe(false);
    expect(outbox.enqueue(completed)).toBe(true);
    const apply = vi.fn(async (projection: RunProjection) => projection);
    for (const projection of [ queued, running, completed ]) {
      await expect(outbox.syncNext(apply)).resolves.toBe(true);
      expect(apply).toHaveBeenLastCalledWith(projection);
    }
    expect(outbox.cursor()).toBe(3);
    expect(reopen().cursor()).toBe(3);
    await expect(new RunProjectionOutbox(db, scope).syncNext(apply)).resolves.toBe(false);
  });

  it('retries the exact version after an ambiguous write without advancing on the first call', async () => {
    let outbox = new RunProjectionOutbox(db, scope);
    outbox.enqueue(running);
    let committedVersion = 0;
    let writes = 0;
    const apply = async (projection: RunProjection) => {
      if (committedVersion === 0) {
        committedVersion = projection.version;
        writes += 1;
        throw new Error('reply lost');
      }
      return { runId: projection.runId, version: committedVersion };
    };
    await expect(outbox.syncNext(apply)).rejects.toThrow('reply lost');
    expect(outbox.cursor()).toBe(0);

    outbox = reopen();
    await expect(outbox.syncNext(apply)).resolves.toBe(true);
    expect(outbox.cursor()).toBe(1);
    expect(writes).toBe(1);
  });

  it('assigns the next version from durable state and coalesces the startup replay of a committed snapshot', async () => {
    let outbox = new RunProjectionOutbox(db, scope);
    const apply = vi.fn(async (entry: RunProjection) => entry);
    outbox.enqueue(queued);
    await outbox.syncNext(apply);
    outbox.reconcile(running);
    await expect(outbox.syncNext(async () => { throw new Error('Pod unavailable'); })).rejects.toThrow('Pod unavailable');

    outbox = reopen();
    outbox.reconcile(running);
    outbox.reconcile(completed);
    outbox.reconcile(completed);
    expect(outbox.cursor()).toBe(1);
    expect(await outbox.syncNext(apply)).toBe(true);
    expect(await outbox.syncNext(apply)).toBe(true);
    expect(await outbox.syncNext(apply)).toBe(false);
    expect(apply.mock.calls.map(([entry]) => entry)).toEqual([queued, running, completed]);
    expect(outbox.cursor()).toBe(3);
  });

  it('does not acknowledge another Run or an older version', async () => {
    const outbox = new RunProjectionOutbox(db, scope);
    outbox.enqueue(running);
    await expect(outbox.syncNext(async () => ({ runId: 'other', version: 3 }))).rejects.toThrow('did not confirm');
    await expect(outbox.syncNext(async () => queued)).rejects.toThrow('did not confirm');
    expect(outbox.cursor()).toBe(0);
    await expect(outbox.syncNext(async () => completed)).resolves.toBe(true);
    expect(outbox.cursor()).toBe(1);
  });

  it('coalesces native status observations and never replaces a terminal Run on restart', async () => {
    let outbox = new RunProjectionOutbox(db, scope);
    outbox.reconcileNativeStatus(running);
    outbox.reconcileNativeStatus({ ...running, updatedAt: 102 });
    outbox.reconcileNativeStatus(queued);
    outbox.reconcileNativeStatus(completed);
    outbox = reopen();
    outbox.reconcileNativeStatus({ ...running, updatedAt: 109 });
    outbox.reconcileNativeStatus({ ...completed, updatedAt: 112 });
    const sent: RunProjection[] = [];
    const confirm = async (projection: RunProjection) => {
      sent.push(projection);
      return projection;
    };
    expect(await outbox.syncNext(confirm)).toBe(true);
    expect(await outbox.syncNext(confirm)).toBe(true);
    expect(await outbox.syncNext(confirm)).toBe(false);
    expect(sent).toEqual([{ ...running, version: 1 }, { ...completed, version: 2 }]);
  });

  it('does not rewind when a duplicate send finishes after a newer acknowledged write', async () => {
    const outbox = new RunProjectionOutbox(db, scope);
    outbox.enqueue(queued);
    outbox.enqueue(running);
    let release!: (entry: RunProjection) => void;
    const held = new Promise<RunProjection>((resolve) => { release = resolve; });
    const earlySend = outbox.syncNext(() => held);

    await outbox.syncNext(async (entry) => entry);
    await outbox.syncNext(async (entry) => entry);
    expect(outbox.cursor()).toBe(2);

    release(queued);
    await expect(earlySend).resolves.toBe(true);
    expect(outbox.cursor()).toBe(2);
  });

  it('scopes pending updates and cursors to the exact user, Pod and device', async () => {
    const original = new RunProjectionOutbox(db, scope);
    original.enqueue(completed);
    const otherScopes = [
      { ...scope, webId: 'https://id.example/bob#me' },
      { ...scope, podIri: 'https://pod.example/other/' },
      { ...scope, deviceId: 'other-device' },
    ];
    await original.syncNext(async (entry) => entry);

    for (const otherScope of otherScopes) {
      const other = new RunProjectionOutbox(db, otherScope);
      expect(other.cursor()).toBe(0);
      await expect(other.syncNext(async (entry) => entry)).resolves.toBe(false);
      expect(other.enqueue(queued)).toBe(true);
      await expect(other.syncNext(async (entry) => entry)).resolves.toBe(true);
      expect(other.cursor()).toBeGreaterThan(original.cursor());
    }
    expect(original.cursor()).toBe(1);
    expect(original.enqueue(running)).toBe(false);
  });

  it('projects only the declared status fields and rejects version reuse with different state', async () => {
    const outbox = new RunProjectionOutbox(db, scope);
    const localState = { ...running, prompt: 'local only', toolOutput: 'local only', sessionId: 'local only' };
    expect(outbox.enqueue(localState)).toBe(true);
    expect(() => outbox.enqueue({ ...running, status: 'queued' })).toThrow('already bound');
    const apply = vi.fn(async (projection: RunProjection) => projection);
    await outbox.syncNext(apply);
    expect(apply).toHaveBeenCalledWith(running);
    expect(apply.mock.calls[0]?.[0]).not.toHaveProperty('prompt');
    expect(apply.mock.calls[0]?.[0]).not.toHaveProperty('toolOutput');
    expect(apply.mock.calls[0]?.[0]).not.toHaveProperty('sessionId');
    expect(() => outbox.enqueue({ ...completed, runId: 'https://other.example/private' })).toThrow('Invalid Run projection resource id');
    expect(() => outbox.enqueue({ ...completed, status: 'local only' as RunProjection['status'] })).toThrow('Invalid versioned');
  });
});
