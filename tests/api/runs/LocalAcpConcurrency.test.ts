import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { describe, expect, it, vi } from 'vitest';
import type { AgentRuntimeEvent } from '../../../src/api/runs/AgentRuntimeTypes';
import { InstalledAcpDevices } from '../../../src/api/runs/InstalledAcpDevices';
import {
  LocalAcpRunDevice,
  MAX_CONCURRENT_ACP_RUNS,
  MAX_CONCURRENT_ACP_RUNS_LIMIT,
  MIN_CONCURRENT_ACP_RUNS,
  resolveDefaultMaxConcurrentAcpRuns,
  type AcpWorkerTaskPolicy,
} from '../../../src/api/runs/LocalAcpRunDevice';
import type { RunExecutionInput } from '../../../src/api/runs/RunExecutionBackend';
import type { RunProjection, RunProjectionOutbox } from '../../../src/api/runs/RunProjectionOutbox';
import type { LocalPendingApproval } from '../../../src/api/runs/PiDurableToolRecovery';

const scope = {
  webId: 'https://id.example.test/owner#me',
  podIri: 'https://pod.example.test/owner/',
  deviceId: 'mini',
};

function makeRun(id: string, workspace = `${scope.podIri}work/`, task?: string) {
  return {
    requestId: `req-${id}`,
    runId: `task/example/2026/12/26/runs.ttl#${id}`,
    targetDeviceId: scope.deviceId,
    projection: {
      workspace,
      thread: `${scope.podIri}.data/task/example/index.ttl#thread-${id}`,
      runner: 'acp:claude',
      ...(task ? { task } : {}),
      createdAt: 1,
    },
    body: `run ${id}`,
  };
}

function makeFixture(options?: {
  resolveMaxConcurrentRuns?: () => number;
  policies?: Record<string, AcpWorkerTaskPolicy>;
  withApprovals?: boolean;
}) {
  const root = resolve('.test-data/acp-concurrency');
  mkdirSync(root, { recursive: true });
  const storageDir = mkdtempSync(join(root, 'fixture-'));
  const published: RunProjection[] = [];
  const context = { userId: scope.webId };
  const releases = new Map<string, () => void>();
  const startedOrder: string[] = [];
  const activeRunIds = new Set<string>();
  const bridges = new Map<string, NonNullable<RunExecutionInput['localExecution']>['permissionBridge']>();

  const start = vi.fn(async function* (input: RunExecutionInput): AsyncGenerator<AgentRuntimeEvent> {
    startedOrder.push(input.runId);
    activeRunIds.add(input.runId);
    if (input.localExecution?.permissionBridge) {
      bridges.set(input.runId, input.localExecution.permissionBridge);
    }
    try {
      await new Promise<void>(resolveRelease => {
        releases.set(input.runId, resolveRelease);
        input.signal?.addEventListener('abort', () => resolveRelease(), { once: true });
      });
      yield { type: 'text', text: 'done' };
      input.localExecution?.confirmTurnCompleted?.();
    } finally {
      activeRunIds.delete(input.runId);
    }
  });

  const deviceOptions = {
    storageDir,
    scope,
    registry: { hasProbedRuntime: vi.fn().mockReturnValue(true), start },
    resolveContext: vi.fn().mockResolvedValue(context),
    syncNextProjection: (outbox: RunProjectionOutbox) =>
      outbox.syncNext(async projection => {
        published.push(projection);
        return { runId: projection.runId, version: projection.version };
      }),
    ...(options?.resolveMaxConcurrentRuns ? { resolveMaxConcurrentRuns: options.resolveMaxConcurrentRuns } : {}),
    ...(options?.policies
      ? {
          resolveTaskPolicy: async ({ taskId }: { taskId: string }) => options.policies?.[taskId],
        }
      : {}),
    ...(options?.withApprovals
      ? {
          resolveApprovals: async () => ({
            publishPending: async (_approval: LocalPendingApproval) => undefined,
            feed: { listDecided: async () => [] },
            receipts: { writeDeliveryReceipt: async () => undefined },
          }),
        }
      : {}),
  };

  return {
    storageDir,
    deviceOptions,
    published,
    start,
    releases,
    startedOrder,
    activeRunIds,
    bridges,
    clean: () => rmSync(storageDir, { recursive: true, force: true }),
  };
}

describe('adaptive ACP subagent concurrency', () => {
  it('exposes adaptive default limit strictly greater than legacy 4 within [16, 64]', () => {
    const defaultLimit = resolveDefaultMaxConcurrentAcpRuns();
    expect(defaultLimit).toBeGreaterThan(4);
    expect(defaultLimit).toBeGreaterThanOrEqual(16);
    expect(defaultLimit).toBeLessThanOrEqual(MAX_CONCURRENT_ACP_RUNS_LIMIT);
    expect(MAX_CONCURRENT_ACP_RUNS).toBe(defaultLimit);
    expect(MIN_CONCURRENT_ACP_RUNS).toBe(1);
    expect(MAX_CONCURRENT_ACP_RUNS_LIMIT).toBe(64);
  });

  it('hot-reloads custom limit and immediately drains queued turns when raised', async () => {
    const f = makeFixture({ resolveMaxConcurrentRuns: () => 2 });
    const device = await LocalAcpRunDevice.open(f.deviceOptions);
    try {
      const runs = [0, 1, 2, 3].map(i => makeRun(`hot${i}`, `${scope.podIri}work-${i}/`));
      for (const run of runs) device.accept(run, scope);

      await vi.waitFor(() => expect(f.start).toHaveBeenCalledTimes(2), { timeout: 6_000 });
      await delay(150);
      expect(f.start).toHaveBeenCalledTimes(2);
      expect(device.concurrencySnapshot()).toMatchObject({
        limit: 2,
        mode: 'auto',
        running: 2,
        waitingInput: 0,
        available: 0,
      });

      device.setMaxConcurrentRuns(4);
      await vi.waitFor(() => expect(f.start).toHaveBeenCalledTimes(4), { timeout: 6_000 });
      expect(device.concurrencySnapshot()).toMatchObject({
        limit: 4,
        mode: 'custom',
        running: 4,
        waitingInput: 0,
        available: 0,
      });

      for (const run of runs) f.releases.get(run.runId)?.();
      await vi.waitFor(() => expect(f.activeRunIds.size).toBe(0), { timeout: 6_000 });

      expect(() => device.setMaxConcurrentRuns(0)).toThrow();
      expect(() => device.setMaxConcurrentRuns(65)).toThrow();
      expect(() => device.setMaxConcurrentRuns(2.5)).toThrow();

      device.setMaxConcurrentRuns(null);
      expect(device.concurrencySnapshot().mode).toBe('auto');
      expect(device.concurrencySnapshot().limit).toBe(2);
    } finally {
      await device.close();
      f.clean();
    }
  }, 15_000);

  it('exempts waiting_input turns from active execution slot count so a 5th turn can start', async () => {
    const f = makeFixture({ withApprovals: true });
    const device = await LocalAcpRunDevice.open(f.deviceOptions);
    try {
      device.setMaxConcurrentRuns(4);
      const runs = [0, 1, 2, 3, 4].map(i => makeRun(`wait${i}`, `${scope.podIri}wait-${i}/`));
      for (const run of runs) device.accept(run, scope);

      await vi.waitFor(() => expect(f.start).toHaveBeenCalledTimes(4), { timeout: 6_000 });
      await delay(150);
      expect(f.start).toHaveBeenCalledTimes(4);

      const approvalPromises: Promise<unknown>[] = [];
      for (let i = 0; i < 4; i += 1) {
        const runId = runs[i]!.runId;
        const bridge = f.bridges.get(runId);
        expect(bridge).toBeDefined();
        const abort = new AbortController();
        approvalPromises.push(
          Promise.resolve(
            bridge!.requestPermission({
              sessionId: `session-${i}`,
              requestId: `perm-${i}`,
              toolCall: { toolCallId: `tc-${i}`, title: 'shell', kind: 'execute' },
              options: [
                { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
                { optionId: 'reject', name: 'Reject', kind: 'reject_once' },
              ],
            }, abort.signal),
          ).catch(() => undefined),
        );
      }

      await vi.waitFor(() => expect(f.start).toHaveBeenCalledTimes(5), { timeout: 6_000 });
      expect(device.concurrencySnapshot()).toMatchObject({
        limit: 4,
        mode: 'custom',
        running: 1,
        waitingInput: 4,
        available: 3,
      });

      for (const run of runs) f.releases.get(run.runId)?.();
      await device.close();
      await Promise.allSettled(approvalPromises);
    } finally {
      await device.close();
      f.clean();
    }
  }, 15_000);

  it('runs multiple read-only roles concurrently on one workspace while serializing mutating turns', async () => {
    const sharedWorkspace = `${scope.podIri}shared/`;
    const scoutTask = `${scope.podIri}.data/task/scout/index.ttl#task`;
    const verifierTask = `${scope.podIri}.data/task/verifier/index.ttl#task`;
    const builder1Task = `${scope.podIri}.data/task/builder1/index.ttl#task`;
    const builder2Task = `${scope.podIri}.data/task/builder2/index.ttl#task`;
    const f = makeFixture({
      policies: {
        [scoutTask]: { swarmRole: 'scout' },
        [verifierTask]: { swarmRole: 'verifier' },
        [builder1Task]: { swarmRole: 'builder' },
        [builder2Task]: { swarmRole: 'builder' },
      },
    });
    const device = await LocalAcpRunDevice.open(f.deviceOptions);
    try {
      const scout = makeRun('scout1', sharedWorkspace, scoutTask);
      const verifier = makeRun('verifier1', sharedWorkspace, verifierTask);
      const builder1 = makeRun('builder1', sharedWorkspace, builder1Task);
      const builder2 = makeRun('builder2', sharedWorkspace, builder2Task);

      // Both read-only turns start together on the same workspace.
      device.accept(scout, scope);
      device.accept(verifier, scope);
      await vi.waitFor(() => expect(f.start).toHaveBeenCalledTimes(2), { timeout: 6_000 });
      expect(f.activeRunIds.has(scout.runId)).toBe(true);
      expect(f.activeRunIds.has(verifier.runId)).toBe(true);

      // Builder 1 can start alongside read-only turns; Builder 2 must wait on Builder 1.
      device.accept(builder1, scope);
      device.accept(builder2, scope);
      await vi.waitFor(() => expect(f.activeRunIds.has(builder1.runId)).toBe(true), { timeout: 6_000 });
      await delay(200);
      expect(f.activeRunIds.has(builder2.runId)).toBe(false);
      expect(f.start).toHaveBeenCalledTimes(3);

      // Releasing Builder 1 unblocks Builder 2 immediately.
      f.releases.get(builder1.runId)?.();
      await vi.waitFor(() => expect(f.activeRunIds.has(builder2.runId)).toBe(true), { timeout: 6_000 });
      expect(f.start).toHaveBeenCalledTimes(4);

      for (const run of [scout, verifier, builder2]) f.releases.get(run.runId)?.();
      await vi.waitFor(() => expect(f.activeRunIds.size).toBe(0), { timeout: 6_000 });
    } finally {
      await device.close();
      f.clean();
    }
  }, 15_000);

  it('persists custom concurrency locally in InstalledAcpDevices and exposes snapshot via taskExecutors', async () => {
    const root = resolve('.test-data/acp-concurrency');
    mkdirSync(root, { recursive: true });
    const storageRoot = mkdtempSync(join(root, 'installed-'));
    const context = {
      userId: scope.webId,
      auth: { type: 'solid' as const, webId: scope.webId, authorizedPodUrl: scope.podIri },
    };
    const makeInstalled = () =>
      new InstalledAcpDevices({
        storageRoot,
        deviceId: scope.deviceId,
        resolvePod: async () => scope.podIri,
        authorizeScheduledTask: async () => true,
        pod: {
          syncNextLocalRunProjection: async () => false,
          isProjectedRunCancellationRequested: async () => false,
          createRunApprovalSource: () => undefined as never,
          loadTask: async () => { throw new Error('unused'); },
        },
        installation: {
          registry: {
            hasProbedRuntime: () => true,
            start: async function* () { /* unused */ },
            taskExecutorStatuses: () => [{
              runner: 'acp:claude' as const,
              label: 'Claude Code',
              installed: true,
              probed: true,
              availability: 'unverified' as const,
              authenticated: 'unknown' as const,
              verified: false as const,
              quota: null,
            }],
          },
          resolveContext: async () => context,
        },
      });

    const first = makeInstalled();
    try {
      const initial = await first.taskExecutors(context);
      expect(initial?.concurrency).toMatchObject({
        mode: 'auto',
        limit: resolveDefaultMaxConcurrentAcpRuns(),
        defaultLimit: resolveDefaultMaxConcurrentAcpRuns(),
        min: 1,
        max: 64,
        running: 0,
        waitingInput: 0,
      });

      const updated = await first.setMaxConcurrentRunsForOwner(12, context);
      expect(updated).toMatchObject({ mode: 'custom', limit: 12, available: 12 });

      const configPath = join(storageRoot, 'concurrency.json');
      expect(existsSync(configPath)).toBe(true);
      expect(JSON.parse(readFileSync(configPath, 'utf8'))).toEqual({ maxConcurrentAcpRuns: 12 });
    } finally {
      await first.close();
    }

    // Reopen reads persisted custom limit.
    const second = makeInstalled();
    try {
      expect(second.concurrencySnapshot()).toMatchObject({ mode: 'custom', limit: 12 });
      const reset = await second.setMaxConcurrentRunsForOwner(null, context);
      expect(reset).toMatchObject({ mode: 'auto', limit: resolveDefaultMaxConcurrentAcpRuns() });
      expect(existsSync(join(storageRoot, 'concurrency.json'))).toBe(false);
    } finally {
      await second.close();
      rmSync(storageRoot, { recursive: true, force: true });
    }
  });
});
