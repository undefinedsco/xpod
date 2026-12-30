import { describe, expect, it, vi } from 'vitest';
import { InMemoryStore, type StoreContext } from '../../../src/api/chatkit/store';
import {
  NO_PROGRESS_REASON,
  NO_PROGRESS_RECLAIM_SECONDS,
  NO_PROGRESS_REMIND_SECONDS,
  RunActivityRegistry,
} from '../../../src/api/runs/RunActivityRegistry';
import { acpToolCallChangesWorkspace } from '../../../src/api/chatkit/runtime/AcpAgentRuntime';
import { RunStatus } from '../../../src/api/runs/schema';
import { StaleRunWatchdog, type NoProgressNotice } from '../../../src/api/runs/StaleRunWatchdog';
import { generateRunResourceId, type RunRecordData } from '../../../src/api/runs/store';
import { TaskStatus, TaskTriggerKind } from '../../../src/api/tasks/schema';
import { generateTaskResourceId } from '../../../src/api/tasks/store';

const context: StoreContext = { userId: 'user-1' };
const T0 = 1_800_000_000;
const MIN = 60;

async function setup(taskMetadata: Record<string, unknown> = {}) {
  const store = new InMemoryStore<StoreContext>();
  const activity = new RunActivityRegistry();
  const notices: NoProgressNotice[] = [];
  const onRunCancel = vi.fn();
  const taskId = generateTaskResourceId({ key: 'stall', createdAt: T0 });
  await store.saveTask({
    id: taskId, title: 'Worker', prompt: 'work', thread: 'task/stall/index.ttl#this',
    workspace: 'file://localhost/tmp/ws', runner: 'claude:acp', status: TaskStatus.ACTIVE,
    triggerKind: TaskTriggerKind.ONCE, metadata: taskMetadata, createdAt: T0, updatedAt: T0,
  } as never, context);
  const run: RunRecordData = {
    id: generateRunResourceId({ key: 'run_stall', parentKind: 'task', parentKey: 'stall', createdAt: T0 }),
    task: taskId, thread: 'task/stall/index.ttl#this', workspace: 'file://localhost/tmp/ws',
    status: RunStatus.RUNNING, runner: 'claude:acp', leaseOwner: 'device', leaseExpiresAt: T0 + 100_000,
    heartbeatAt: T0, createdAt: T0, startedAt: T0, updatedAt: T0,
  };
  await store.saveRun(run, context);
  activity.begin(run.id, T0);
  const watchdog = new StaleRunWatchdog({
    store, activity, onRunCancel,
    onNoProgress: notice => { notices.push(notice); },
  });
  return { store, activity, watchdog, run, notices, onRunCancel };
}

describe('no-progress watchdog', () => {
  it('stays quiet before 20 minutes without output', async () => {
    const { watchdog, notices } = await setup();
    await watchdog.sweep(context, { now: T0 + NO_PROGRESS_REMIND_SECONDS - 1 });
    expect(notices).toEqual([]);
  });

  it('reminds at 20 minutes with counts and durations, then at most once per 20 minutes', async () => {
    const { watchdog, activity, run, notices } = await setup();
    for (let i = 0; i < 5; i++) activity.recordOperation(run.id, false, T0 + i);
    await watchdog.sweep(context, { now: T0 + NO_PROGRESS_REMIND_SECONDS });
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatchObject({
      kind: 'reminder', sequence: 1, operations: 5, outputs: 0,
      runningSeconds: NO_PROGRESS_REMIND_SECONDS, idleSeconds: NO_PROGRESS_REMIND_SECONDS,
    });

    await watchdog.sweep(context, { now: T0 + NO_PROGRESS_REMIND_SECONDS + 5 * MIN });
    await watchdog.sweep(context, { now: T0 + NO_PROGRESS_REMIND_SECONDS + 19 * MIN });
    expect(notices).toHaveLength(1);

    await watchdog.sweep(context, { now: T0 + 2 * NO_PROGRESS_REMIND_SECONDS });
    expect(notices).toHaveLength(2);
    expect(notices[1]).toMatchObject({ kind: 'reminder', sequence: 2 });
  });

  it('resets the clock when the Run produces output', async () => {
    const { watchdog, activity, run, notices } = await setup();
    await watchdog.sweep(context, { now: T0 + NO_PROGRESS_REMIND_SECONDS });
    expect(notices).toHaveLength(1);

    activity.recordOperation(run.id, true, T0 + 25 * MIN);
    await watchdog.sweep(context, { now: T0 + 44 * MIN });
    expect(notices).toHaveLength(1);
    await watchdog.sweep(context, { now: T0 + 45 * MIN });
    expect(notices).toHaveLength(2);
    expect(notices[1]).toMatchObject({ kind: 'reminder', outputs: 1, idleSeconds: 20 * MIN });
  });

  it('counts a dispatch or report as output, not a read', async () => {
    const { watchdog, activity, run, notices } = await setup();
    activity.recordOperation(run.id, false, T0 + 10 * MIN);
    await watchdog.sweep(context, { now: T0 + 20 * MIN });
    expect(notices).toHaveLength(1);
    activity.recordOutput(run.id, T0 + 30 * MIN);
    await watchdog.sweep(context, { now: T0 + 49 * MIN });
    expect(notices).toHaveLength(1);
  });

  it('reclaims at 60 minutes with the no-progress reason and tells the SuperAgent', async () => {
    const { watchdog, store, run, notices, onRunCancel, activity } = await setup();
    await watchdog.sweep(context, { now: T0 + NO_PROGRESS_RECLAIM_SECONDS });

    const saved = await store.loadRun(run.id, context);
    expect(saved.cancelRequestedAt).toBeDefined();
    expect(saved.metadata?.stallReclaim).toMatchObject({ reason: NO_PROGRESS_REASON, operations: 0 });
    const steps = await store.loadRunSteps(run.id, context);
    expect(steps.some(step => step.data?.reason === NO_PROGRESS_REASON)).toBe(true);
    expect(onRunCancel).toHaveBeenCalledWith(run.id);
    expect(notices.map(notice => notice.kind)).toEqual(['reclaimed']);
    expect(activity.snapshot(run.id)).toBeUndefined();
  });

  it('only reminds a read-only review Run, never reclaims it', async () => {
    const { watchdog, store, run, notices } = await setup({ reverseWake: { sourceRunId: 'run-x' } });
    await watchdog.sweep(context, { now: T0 + NO_PROGRESS_RECLAIM_SECONDS });
    await watchdog.sweep(context, { now: T0 + NO_PROGRESS_RECLAIM_SECONDS + 20 * MIN });
    expect(notices.map(notice => notice.kind)).toEqual(['reminder', 'reminder']);
    expect((await store.loadRun(run.id, context)).cancelRequestedAt).toBeUndefined();
  });

  it('does not judge Runs executed outside this process', async () => {
    const { watchdog, activity, run, notices } = await setup();
    activity.end(run.id);
    await watchdog.sweep(context, { now: T0 + NO_PROGRESS_RECLAIM_SECONDS * 2 });
    expect(notices).toEqual([]);
  });
});

describe('ACP tool calls as output', () => {
  const workdir = '/work/space';
  it('counts edits inside the workspace only', () => {
    expect(acpToolCallChangesWorkspace({ kind: 'edit', locations: [{ path: '/work/space/a.ts' }] }, workdir)).toBe(true);
    expect(acpToolCallChangesWorkspace({ kind: 'delete' }, workdir)).toBe(true);
    expect(acpToolCallChangesWorkspace({ kind: 'edit', locations: [{ path: '/elsewhere/a.ts' }] }, workdir)).toBe(false);
    expect(acpToolCallChangesWorkspace({ kind: 'edit', locations: [{ path: '../x' }] }, workdir)).toBe(false);
    expect(acpToolCallChangesWorkspace({ kind: 'read', locations: [{ path: '/work/space/a.ts' }] }, workdir)).toBe(false);
    expect(acpToolCallChangesWorkspace({ kind: 'execute' }, workdir)).toBe(false);
    expect(acpToolCallChangesWorkspace({}, workdir)).toBe(false);
  });
});

describe('workspace fingerprint before acting', () => {
  async function withFingerprint(initial: string | undefined) {
    const ctx = await setup();
    let value = initial;
    ctx.activity.begin(ctx.run.id, T0, async () => value);
    await Promise.resolve();
    return { ...ctx, set: (next: string | undefined) => { value = next; } };
  }

  it('neither reminds nor reclaims a Run whose workspace changed through shell commands', async () => {
    const { watchdog, set, notices, store, run } = await withFingerprint('a');
    set('b');
    await watchdog.sweep(context, { now: T0 + NO_PROGRESS_REMIND_SECONDS });
    expect(notices).toEqual([]);
    set('c');
    await watchdog.sweep(context, { now: T0 + 20 * MIN + NO_PROGRESS_RECLAIM_SECONDS });
    expect(notices).toEqual([]);
    expect((await store.loadRun(run.id, context)).cancelRequestedAt).toBeUndefined();
  });

  it('reminds and reclaims as usual when the fingerprint is unchanged', async () => {
    const { watchdog, notices } = await withFingerprint('a');
    await watchdog.sweep(context, { now: T0 + NO_PROGRESS_REMIND_SECONDS });
    await watchdog.sweep(context, { now: T0 + NO_PROGRESS_RECLAIM_SECONDS });
    expect(notices.map(notice => notice.kind)).toEqual(['reminder', 'reclaimed']);
  });

  it('does not reclaim when the workspace cannot be judged', async () => {
    const { watchdog, notices, store, run } = await withFingerprint(undefined);
    await watchdog.sweep(context, { now: T0 + NO_PROGRESS_RECLAIM_SECONDS });
    expect(notices).toEqual([]);
    expect((await store.loadRun(run.id, context)).cancelRequestedAt).toBeUndefined();
  });
});

describe('fingerprintWorkspace', () => {
  it('changes with edits in a git workspace and stays put otherwise', async () => {
    const { mkdtempSync, writeFileSync, rmSync, mkdirSync } = await import('node:fs');
    const { execFileSync } = await import('node:child_process');
    const { join } = await import('node:path');
    const { fingerprintWorkspace } = await import('../../../src/api/runs/WorkspaceFingerprint');
    mkdirSync(join(process.cwd(), '.test-data'), { recursive: true });
    const dir = mkdtempSync(join(process.cwd(), '.test-data', 'fingerprint-'));
    try {
      const git = (...args: string[]) => execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args]);
      git('init', '-q');
      writeFileSync(join(dir, 'a.txt'), 'one');
      git('add', 'a.txt');
      git('commit', '-q', '-m', 'init');
      const clean = await fingerprintWorkspace(dir);
      expect(clean).toMatch(/^[0-9a-f]{64}$/);
      expect(await fingerprintWorkspace(dir)).toBe(clean);
      writeFileSync(join(dir, 'a.txt'), 'two');
      const edited = await fingerprintWorkspace(dir);
      expect(edited).not.toBe(clean);
      writeFileSync(join(dir, 'new.txt'), 'x');
      expect(await fingerprintWorkspace(dir)).not.toBe(edited);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('scans a plain directory and refuses to judge a missing one', async () => {
    const { mkdtempSync, writeFileSync, rmSync } = await import('node:fs');
    const { join } = await import('node:path');
    const { fingerprintWorkspace } = await import('../../../src/api/runs/WorkspaceFingerprint');
    const dir = mkdtempSync(join(process.cwd(), '.test-data', 'fingerprint-'));
    try {
      writeFileSync(join(dir, 'a.txt'), 'one');
      const before = await fingerprintWorkspace(dir);
      writeFileSync(join(dir, 'b.txt'), 'two');
      expect(await fingerprintWorkspace(dir)).not.toBe(before);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    expect(await fingerprintWorkspace(join(dir, 'missing'))).toBeUndefined();
  });
});
