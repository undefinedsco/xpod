import { getLoggerFor } from 'global-logger-factory';
import type { StoreContext } from '../chatkit/store';
import { generateId, nowTimestamp } from '../chatkit/types';
import { TaskStatus, TaskTriggerKind } from '../tasks/schema';
import type { TaskRecordData, TaskStore } from '../tasks/store';
import { cancelRun } from './RunCancellation';
import {
  NO_PROGRESS_REASON,
  NO_PROGRESS_RECLAIM_SECONDS,
  NO_PROGRESS_REMIND_SECONDS,
  sharedRunActivity,
  type RunActivityRegistry,
} from './RunActivityRegistry';
import { updateRunApprovalSession, type RunApprovalStore } from './RunApproval';
import type { RunFinishedCallback } from './RunExecutionBackend';
import { buildRunFinishedEvent } from './RunFinishedEvent';
import { RunStatus, XpodRunStepType as RunStepType } from './schema';
import {
  generateRunStepResourceId,
  getRunStaleReason,
  type RunRecordData,
  type RunStore,
  type StaleRunReason,
} from './store';

export const DEFAULT_FALLBACK_STALE_TIMEOUT_SECONDS = 600;
export const DEFAULT_MAX_RECOVERIES_PER_SWEEP = 50;
export const DEFAULT_WATCHDOG_INTERVAL_MS = 60_000;
export const DEFAULT_WATCHDOG_BOOT_SWEEP_DELAY_MS = 5_000;
export const WATCHDOG_LEASE_EXPIRED_ERROR = 'Run lease expired (stale run recovered by watchdog)';

export type { StaleRunReason };

export interface NoProgressNotice {
  run: RunRecordData;
  kind: 'reminder' | 'reclaimed';
  sequence: number;
  runningSeconds: number;
  idleSeconds: number;
  operations: number;
  outputs: number;
}

export interface NoProgressResult {
  runId: string;
  action: 'reminded' | 'reclaimed';
}

export interface StaleRunRecoveryResult {
  runId: string;
  taskId?: string;
  previousStatus: typeof RunStatus.RUNNING;
  status: typeof RunStatus.FAILED | typeof RunStatus.CANCELLED;
  reason: StaleRunReason;
  recoveredAt: number;
  error?: string;
}

export type StaleRunWatchdogStore<TContext = StoreContext> =
  RunStore<TContext>
  & RunApprovalStore<TContext>
  & Partial<Pick<TaskStore<TContext>, 'loadTask' | 'saveTask'>>;

export interface StaleRunWatchdogOptions<TContext = StoreContext> {
  store: StaleRunWatchdogStore<TContext>;
  onRunFinished?: RunFinishedCallback<TContext>;
  onRunCancel?: (runId: string) => Promise<void> | void;
  /**
   * Stale timeout in Unix seconds (matching `nowTimestamp()`) applied ONLY when a
   * `running` Run has no numeric `leaseExpiresAt` (e.g. legacy or unleased runs).
   * Defaults to 600 seconds.
   */
  fallbackStaleTimeoutSeconds?: number;
  /** Maximum number of stale Runs recovered per sweep call. Defaults to 50. */
  maxRecoveriesPerSweep?: number;
  /** Progress ledger of the devices in this process. Defaults to the process-wide one. */
  activity?: RunActivityRegistry;
  /** Tell the dispatching SuperAgent that a Worker stalled or was reclaimed. */
  onNoProgress?: (notice: NoProgressNotice, context: TContext) => Promise<void> | void;
}

/**
 * Zero-LLM watchdog that detects crashed/hung Runs stuck in `running`,
 * transitions them atomically via `recoverStaleRun` CAS to a terminal state
 * (`failed` or `cancelled`), syncs `ONCE` tasks, and emits `xpod/run.finished`
 * so SuperAgent can recover.
 *
 * All Run timestamps (`leaseExpiresAt`, `heartbeatAt`, `updatedAt`, `startedAt`,
 * `createdAt`, `completedAt`) and `now` are Unix seconds (`nowTimestamp()`).
 */
export class StaleRunWatchdog<TContext = StoreContext> {
  private readonly logger = getLoggerFor(this);
  private readonly store: StaleRunWatchdogStore<TContext>;
  private readonly onRunFinished?: RunFinishedCallback<TContext>;
  private readonly onRunCancel?: (runId: string) => Promise<void> | void;
  private readonly fallbackStaleTimeoutSeconds: number;
  private readonly maxRecoveriesPerSweep: number;
  private readonly activity: RunActivityRegistry;
  private readonly onNoProgress?: StaleRunWatchdogOptions<TContext>['onNoProgress'];

  public constructor(options: StaleRunWatchdogOptions<TContext>) {
    this.store = options.store;
    this.onRunFinished = options.onRunFinished;
    this.onRunCancel = options.onRunCancel;
    this.activity = options.activity ?? sharedRunActivity;
    this.onNoProgress = options.onNoProgress;
    this.fallbackStaleTimeoutSeconds = Math.max(
      1,
      Math.floor(options.fallbackStaleTimeoutSeconds ?? DEFAULT_FALLBACK_STALE_TIMEOUT_SECONDS),
    );
    this.maxRecoveriesPerSweep = Math.max(
      1,
      Math.floor(options.maxRecoveriesPerSweep ?? DEFAULT_MAX_RECOVERIES_PER_SWEEP),
    );
  }

  public async sweep(
    context: TContext,
    options?: { now?: number; limit?: number },
  ): Promise<StaleRunRecoveryResult[]> {
    const maxRecoveries = this.resolveSweepLimit(options?.limit);
    if (maxRecoveries <= 0) {
      return [];
    }

    const runningRuns = await this.store.listRuns({ status: RunStatus.RUNNING }, context);
    if (runningRuns.length === 0) {
      return [];
    }

    const now = options?.now ?? nowTimestamp();
    const recoveries: StaleRunRecoveryResult[] = [];

    try {
      await this.sweepNoProgress(runningRuns, now, context);
    } catch (error) {
      this.logger.warn(`No-progress sweep failed: ${String(error)}`);
    }

    for (const candidate of runningRuns) {
      if (recoveries.length >= maxRecoveries) {
        break;
      }

      const candidateStaleReason = getRunStaleReason(candidate, now, this.fallbackStaleTimeoutSeconds);
      if (!candidateStaleReason) {
        continue;
      }

      // Check owner scope BEFORE attempting any CAS write so out-of-scope runs are never modified.
      let task: TaskRecordData | undefined;
      if (candidate.task && this.store.loadTask) {
        try {
          task = await this.store.loadTask(candidate.task, context);
        } catch {
          task = undefined;
        }
      }

      if (!this.isWithinOwnerScope(candidate, task, context)) {
        this.logger.warn(`Skipping stale run ${candidate.id}: run/task owner does not match sweep context`);
        continue;
      }

      let recovered: RunRecordData | undefined;
      let staleReason: StaleRunReason = candidateStaleReason;

      if (this.store.recoverStaleRun) {
        try {
          recovered = await this.store.recoverStaleRun({
            runId: candidate.id,
            now,
            fallbackStaleTimeoutSeconds: this.fallbackStaleTimeoutSeconds,
            errorMessage: WATCHDOG_LEASE_EXPIRED_ERROR,
          }, context);
        } catch (recoverError) {
          this.logger.error(`Failed to recover stale run ${candidate.id}: ${String(recoverError)}`);
          continue;
        }
        if (!recovered) {
          continue;
        }
      } else {
        // Fallback for minimal custom RunStore implementations that do not expose recoverStaleRun.
        let fresh: RunRecordData;
        try {
          fresh = await this.store.loadRun(candidate.id, context);
        } catch (loadError) {
          this.logger.warn(`Skipping stale run ${candidate.id} because fresh reload failed: ${String(loadError)}`);
          continue;
        }

        const freshReason = getRunStaleReason(fresh, now, this.fallbackStaleTimeoutSeconds);
        if (!freshReason) {
          continue;
        }
        staleReason = freshReason;

        if (!task && fresh.task && this.store.loadTask) {
          try {
            task = await this.store.loadTask(fresh.task, context);
          } catch {
            task = undefined;
          }
        }
        if (!this.isWithinOwnerScope(fresh, task, context)) {
          this.logger.warn(`Skipping stale run ${fresh.id}: run/task owner does not match sweep context`);
          continue;
        }

        const proposedStatus: typeof RunStatus.FAILED | typeof RunStatus.CANCELLED =
          fresh.cancelRequestedAt !== undefined ? RunStatus.CANCELLED : RunStatus.FAILED;
        fresh.status = proposedStatus;
        fresh.completedAt = now;
        fresh.updatedAt = now;
        fresh.leaseOwner = undefined;
        fresh.leaseExpiresAt = undefined;
        fresh.error = proposedStatus === RunStatus.FAILED ? WATCHDOG_LEASE_EXPIRED_ERROR : fresh.error;
        fresh.metadata = {
          ...(fresh.metadata ?? {}),
          watchdogRecovered: true,
          watchdogRecoveredAt: now,
        };

        try {
          await this.store.saveRun(fresh, context);
        } catch (saveError) {
          this.logger.error(`Failed to persist watchdog recovery for run ${fresh.id}: ${String(saveError)}`);
          continue;
        }

        if (fresh.status !== RunStatus.FAILED && fresh.status !== RunStatus.CANCELLED) {
          continue;
        }
        recovered = fresh;
      }

      if (recovered.status !== RunStatus.FAILED && recovered.status !== RunStatus.CANCELLED) {
        continue;
      }
      const terminalStatus: typeof RunStatus.FAILED | typeof RunStatus.CANCELLED = recovered.status;

      try {
        await this.store.appendRunStep({
          id: generateRunStepResourceId({
            key: generateId('run-step'),
            runId: recovered.id,
            createdAt: now,
          }),
          runId: recovered.id,
          run: recovered.id,
          type: terminalStatus === RunStatus.CANCELLED ? RunStepType.CANCELLED : RunStepType.FAILED,
          message: recovered.error ?? `Run ${terminalStatus} (recovered by watchdog)`,
          data: {
            status: terminalStatus,
            watchdogRecovered: true,
          },
          createdAt: now,
        }, context);
      } catch (stepError) {
        this.logger.warn(`Failed to append watchdog audit RunStep for run ${recovered.id}: ${String(stepError)}`);
      }

      try {
        await updateRunApprovalSession(
          this.store,
          recovered,
          terminalStatus === RunStatus.FAILED ? 'error' : 'completed',
          context,
        );
      } catch (approvalError) {
        this.logger.warn(`Failed to update approval session for recovered run ${recovered.id}: ${String(approvalError)}`);
      }

      if (recovered.task && this.store.loadTask) {
        try {
          task = await this.store.loadTask(recovered.task, context);
        } catch {
          // Keep previously loaded task snapshot if refresh fails.
        }
      }

      if (
        task
        && task.triggerKind === TaskTriggerKind.ONCE
        && this.store.saveTask
        && !isTerminalTaskStatus(task.status)
      ) {
        const nextTaskStatus = task.metadata?.superseded === true || terminalStatus === RunStatus.CANCELLED
          ? TaskStatus.CANCELLED
          : TaskStatus.FAILED;
        const updatedTask: TaskRecordData = {
          ...task,
          status: nextTaskStatus,
          updatedAt: now,
        };
        try {
          await this.store.saveTask(updatedTask, context);
          task = updatedTask;
        } catch (taskError) {
          this.logger.warn(`Failed to sync ONCE task ${task.id} for recovered run ${recovered.id}: ${String(taskError)}`);
        }
      }

      if (this.onRunCancel) {
        try {
          await this.onRunCancel(recovered.id);
        } catch (cancelError) {
          this.logger.warn(`Failed to emit cancel signal for recovered run ${recovered.id}: ${String(cancelError)}`);
        }
      }

      if (this.onRunFinished) {
        const finishedEvent = buildRunFinishedEvent({
          run: recovered,
          status: terminalStatus,
          error: recovered.error,
          taskMetadata: task?.metadata,
          context: context as StoreContext,
        });
        try {
          await this.onRunFinished(finishedEvent, context);
        } catch (notifyError) {
          this.logger.error(`Failed to emit run.finished for recovered run ${recovered.id}: ${String(notifyError)}`);
        }
      }

      recoveries.push({
        runId: recovered.id,
        ...(recovered.task ? { taskId: recovered.task } : {}),
        previousStatus: RunStatus.RUNNING,
        status: terminalStatus,
        reason: staleReason,
        recoveredAt: now,
        ...(recovered.error ? { error: recovered.error } : {}),
      });
    }

    return recoveries;
  }

  /**
   * Remind (every {@link NO_PROGRESS_REMIND_SECONDS} without output) and then
   * reclaim (after {@link NO_PROGRESS_RECLAIM_SECONDS}) Runs that keep working
   * but produce nothing. Read-only Runs are only reminded. Only Runs with an
   * entry in the progress ledger are judged.
   */
  public async sweepNoProgress(
    runningRuns: RunRecordData[],
    now: number,
    context: TContext,
  ): Promise<NoProgressResult[]> {
    const results: NoProgressResult[] = [];
    for (const run of runningRuns) {
      const entry = this.activity.snapshot(run.id);
      if (!entry || run.cancelRequestedAt !== undefined) continue;
      const idleSeconds = now - entry.lastOutputAt;
      if (idleSeconds < NO_PROGRESS_REMIND_SECONDS) continue;

      let task: TaskRecordData | undefined;
      if (run.task && this.store.loadTask) {
        try {
          task = await this.store.loadTask(run.task, context);
        } catch {
          task = undefined;
        }
      }
      if (!this.isWithinOwnerScope(run, task, context)) continue;

      const base = {
        run,
        runningSeconds: now - entry.startedAt,
        idleSeconds,
        operations: entry.operations,
        outputs: entry.outputs,
      };
      const reclaimable = idleSeconds >= NO_PROGRESS_RECLAIM_SECONDS && !isReadOnlyRun(task);
      const remindDue = entry.lastRemindedAt === undefined || now - entry.lastRemindedAt >= NO_PROGRESS_REMIND_SECONDS;
      // Look at the workspace only at the moment of acting, not on every sweep.
      if ((reclaimable || remindDue) && !await this.activity.workspaceUnchanged(run.id, now)) continue;
      if (reclaimable) {
        if (await this.reclaim(run, base, now, context)) results.push({ runId: run.id, action: 'reclaimed' });
        continue;
      }
      if (!remindDue) continue;
      // Count first: a failing wake must not be retried on every sweep.
      this.activity.recordReminder(run.id, now);
      await this.notify({ ...base, kind: 'reminder', sequence: entry.reminders + 1 }, context);
      results.push({ runId: run.id, action: 'reminded' });
    }
    return results;
  }

  private async reclaim(
    run: RunRecordData,
    base: Omit<NoProgressNotice, 'kind' | 'sequence'>,
    now: number,
    context: TContext,
  ): Promise<boolean> {
    try {
      const fresh = await this.store.loadRun(run.id, context);
      if (fresh.status !== RunStatus.RUNNING) return false;
      fresh.metadata = {
        ...(fresh.metadata ?? {}),
        stallReclaim: {
          reason: NO_PROGRESS_REASON,
          at: now,
          idleSeconds: base.idleSeconds,
          operations: base.operations,
        },
      };
      await this.store.saveRun(fresh, context);
      await cancelRun({ store: this.store, runId: run.id, context, resourceIri: record => record.id });
      await this.store.appendRunStep({
        id: generateRunStepResourceId({ key: generateId('run-step'), runId: run.id, createdAt: now }),
        runId: run.id,
        run: run.id,
        type: 'run.reclaimed',
        message: 'Run reclaimed after producing nothing',
        data: { reason: NO_PROGRESS_REASON, idleSeconds: base.idleSeconds, operations: base.operations },
        createdAt: now,
      }, context);
    } catch (error) {
      this.logger.warn(`Failed to reclaim run ${run.id}: ${String(error)}`);
      return false;
    }
    this.activity.end(run.id);
    if (this.onRunCancel) {
      try {
        await this.onRunCancel(run.id);
      } catch (cancelError) {
        this.logger.warn(`Failed to emit cancel signal for reclaimed run ${run.id}: ${String(cancelError)}`);
      }
    }
    await this.notify({ ...base, kind: 'reclaimed', sequence: 1 }, context);
    return true;
  }

  private async notify(notice: NoProgressNotice, context: TContext): Promise<void> {
    try {
      await this.onNoProgress?.(notice, context);
    } catch (error) {
      this.logger.warn(`Failed to notify about ${notice.kind} of run ${notice.run.id}: ${String(error)}`);
    }
  }

  private isWithinOwnerScope(
    run: RunRecordData,
    task: TaskRecordData | undefined,
    context: TContext,
  ): boolean {
    const auth = (context as { auth?: { type?: unknown; webId?: unknown } } | undefined)?.auth;
    const callerWebId = auth?.type === 'solid' && typeof auth.webId === 'string' && auth.webId.trim().length > 0
      ? auth.webId.trim()
      : undefined;
    if (!callerWebId) {
      return true;
    }

    const taskWebId = typeof task?.authBinding?.webId === 'string' && task.authBinding.webId.trim().length > 0
      ? task.authBinding.webId.trim()
      : undefined;
    if (taskWebId && taskWebId !== callerWebId) {
      return false;
    }

    const runAuthBinding = run.metadata?.authBinding;
    const runWebId = runAuthBinding && typeof runAuthBinding === 'object'
      && typeof (runAuthBinding as { webId?: unknown }).webId === 'string'
      && (runAuthBinding as { webId: string }).webId.trim().length > 0
      ? (runAuthBinding as { webId: string }).webId.trim()
      : undefined;
    if (runWebId && runWebId !== callerWebId) {
      return false;
    }

    return true;
  }

  private resolveSweepLimit(limit: number | undefined): number {
    if (typeof limit !== 'number' || !Number.isFinite(limit)) {
      return this.maxRecoveriesPerSweep;
    }
    if (limit <= 0) {
      return 0;
    }
    return Math.min(Math.floor(limit), this.maxRecoveriesPerSweep);
  }
}

/**
 * Whether the Run only inspects: a reverse-wake review or acceptance Run.
 * Tasks carry no explicit read-only marker yet, so only these are exempt.
 */
function isReadOnlyRun(task: TaskRecordData | undefined): boolean {
  return task?.metadata?.reverseWake !== undefined && task.metadata.reverseWake !== null;
}

function isTerminalTaskStatus(status: string): boolean {
  return status === TaskStatus.COMPLETED
    || status === TaskStatus.FAILED
    || status === TaskStatus.CANCELLED;
}

export interface InProcessWatchdogOptions {
  sweep: () => Promise<unknown>;
  intervalMs?: number;
  bootDelayMs?: number;
  logger?: Pick<ReturnType<typeof getLoggerFor>, 'warn' | 'error'>;
}

export interface InProcessWatchdogHandle {
  stop: () => void;
  isStopped: () => boolean;
}

/**
 * Lightweight single-flight in-process periodic timer driving `StaleRunWatchdog`
 * when durable Inngest cron delivery is disabled (e.g. local/desktop default).
 *
 * Timers are `.unref?.()`'d and cleared immediately on `stop()`, ensuring clean
 * process and test shutdowns with zero open handles.
 */
export function startInProcessStaleRunWatchdog(
  options: InProcessWatchdogOptions,
): InProcessWatchdogHandle {
  const intervalMs = Math.max(1, Math.floor(options.intervalMs ?? DEFAULT_WATCHDOG_INTERVAL_MS));
  const bootDelayMs = Math.max(0, Math.floor(options.bootDelayMs ?? DEFAULT_WATCHDOG_BOOT_SWEEP_DELAY_MS));
  const logger = options.logger ?? getLoggerFor('StaleRunWatchdog');

  let stopped = false;
  let inFlight = false;
  let bootTimer: ReturnType<typeof setTimeout> | undefined;
  let intervalTimer: ReturnType<typeof setInterval> | undefined;

  const runSweep = (): void => {
    if (stopped || inFlight) {
      return;
    }
    inFlight = true;
    Promise.resolve()
      .then(() => {
        if (stopped) {
          return;
        }
        return options.sweep();
      })
      .catch((error: unknown) => {
        if (!stopped) {
          logger.warn(`In-process stale run watchdog sweep failed: ${String(error)}`);
        }
      })
      .finally(() => {
        inFlight = false;
      });
  };

  bootTimer = setTimeout(() => {
    bootTimer = undefined;
    runSweep();
  }, bootDelayMs);
  bootTimer.unref?.();

  intervalTimer = setInterval(() => {
    runSweep();
  }, intervalMs);
  intervalTimer.unref?.();

  const stop = (): void => {
    if (stopped) {
      return;
    }
    stopped = true;
    if (bootTimer !== undefined) {
      clearTimeout(bootTimer);
      bootTimer = undefined;
    }
    if (intervalTimer !== undefined) {
      clearInterval(intervalTimer);
      intervalTimer = undefined;
    }
  };

  return {
    stop,
    isStopped: () => stopped,
  };
}
