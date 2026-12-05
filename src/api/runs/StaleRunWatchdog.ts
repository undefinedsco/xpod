import { getLoggerFor } from 'global-logger-factory';
import type { StoreContext } from '../chatkit/store';
import { generateId, nowTimestamp } from '../chatkit/types';
import { TaskStatus, TaskTriggerKind } from '../tasks/schema';
import type { TaskRecordData, TaskStore } from '../tasks/store';
import { updateRunApprovalSession, type RunApprovalStore } from './RunApproval';
import type { RunFinishedCallback } from './RunExecutionBackend';
import { buildRunFinishedEvent } from './RunFinishedEvent';
import { RunStatus, XpodRunStepType as RunStepType } from './schema';
import {
  generateRunStepResourceId,
  type RunRecordData,
  type RunStore,
} from './store';

export const DEFAULT_FALLBACK_STALE_TIMEOUT_SECONDS = 600;
export const DEFAULT_MAX_RECOVERIES_PER_SWEEP = 50;
export const WATCHDOG_LEASE_EXPIRED_ERROR = 'Run lease expired (stale run recovered by watchdog)';

export type StaleRunReason = 'lease_expired' | 'unleased_timeout';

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
}

/**
 * Zero-LLM watchdog that detects crashed/hung Runs stuck in `running`,
 * transitions them safely to a terminal state (`failed` or `cancelled`),
 * syncs `ONCE` tasks, and emits `xpod/run.finished` so SuperAgent can recover.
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

  public constructor(options: StaleRunWatchdogOptions<TContext>) {
    this.store = options.store;
    this.onRunFinished = options.onRunFinished;
    this.onRunCancel = options.onRunCancel;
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

    for (const candidate of runningRuns) {
      if (recoveries.length >= maxRecoveries) {
        break;
      }

      if (!this.checkStaleness(candidate, now)) {
        continue;
      }

      let fresh: RunRecordData;
      try {
        fresh = await this.store.loadRun(candidate.id, context);
      } catch (loadError) {
        this.logger.warn(`Skipping stale run ${candidate.id} because fresh reload failed: ${String(loadError)}`);
        continue;
      }

      const staleReason = this.checkStaleness(fresh, now);
      if (!staleReason) {
        continue;
      }

      let task: TaskRecordData | undefined;
      if (fresh.task && this.store.loadTask) {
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

      const terminalStatus: typeof RunStatus.FAILED | typeof RunStatus.CANCELLED =
        fresh.cancelRequestedAt !== undefined ? RunStatus.CANCELLED : RunStatus.FAILED;
      const errorMessage = WATCHDOG_LEASE_EXPIRED_ERROR;

      fresh.status = terminalStatus;
      fresh.completedAt = now;
      fresh.updatedAt = now;
      fresh.leaseOwner = undefined;
      fresh.leaseExpiresAt = undefined;
      fresh.error = terminalStatus === RunStatus.FAILED ? errorMessage : fresh.error;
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

      // Post-save RunStateMerge protection: if a concurrent writer settled the Run
      // into a different status, skip side-effects and do not emit a conflicting event.
      if (fresh.status !== terminalStatus) {
        this.logger.info(
          `Skipping watchdog side-effects for run ${fresh.id}: committed status is ${fresh.status} (expected ${terminalStatus})`,
        );
        continue;
      }

      try {
        await this.store.appendRunStep({
          id: generateRunStepResourceId({
            key: generateId('run-step'),
            runId: fresh.id,
            createdAt: now,
          }),
          runId: fresh.id,
          run: fresh.id,
          type: terminalStatus === RunStatus.CANCELLED ? RunStepType.CANCELLED : RunStepType.FAILED,
          message: fresh.error ?? `Run ${fresh.status} (recovered by watchdog)`,
          data: {
            status: fresh.status,
            watchdogRecovered: true,
          },
          createdAt: now,
        }, context);
      } catch (stepError) {
        this.logger.warn(`Failed to append watchdog audit RunStep for run ${fresh.id}: ${String(stepError)}`);
      }

      try {
        await updateRunApprovalSession(
          this.store,
          fresh,
          terminalStatus === RunStatus.FAILED ? 'error' : 'completed',
          context,
        );
      } catch (approvalError) {
        this.logger.warn(`Failed to update approval session for recovered run ${fresh.id}: ${String(approvalError)}`);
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
          this.logger.warn(`Failed to sync ONCE task ${task.id} for recovered run ${fresh.id}: ${String(taskError)}`);
        }
      }

      if (this.onRunCancel) {
        try {
          await this.onRunCancel(fresh.id);
        } catch (cancelError) {
          this.logger.warn(`Failed to emit cancel signal for recovered run ${fresh.id}: ${String(cancelError)}`);
        }
      }

      if (this.onRunFinished) {
        const finishedEvent = buildRunFinishedEvent({
          run: fresh,
          status: terminalStatus,
          error: fresh.error,
          taskMetadata: task?.metadata,
          context: context as StoreContext,
        });
        try {
          await this.onRunFinished(finishedEvent, context);
        } catch (notifyError) {
          this.logger.error(`Failed to emit run.finished for recovered run ${fresh.id}: ${String(notifyError)}`);
        }
      }

      recoveries.push({
        runId: fresh.id,
        ...(fresh.task ? { taskId: fresh.task } : {}),
        previousStatus: RunStatus.RUNNING,
        status: terminalStatus,
        reason: staleReason,
        recoveredAt: now,
        ...(fresh.error ? { error: fresh.error } : {}),
      });
    }

    return recoveries;
  }

  private checkStaleness(run: RunRecordData, now: number): StaleRunReason | undefined {
    if (run.status !== RunStatus.RUNNING) {
      return undefined;
    }
    if (typeof run.leaseExpiresAt === 'number' && Number.isFinite(run.leaseExpiresAt)) {
      return run.leaseExpiresAt <= now ? 'lease_expired' : undefined;
    }
    const lastActivity = Math.max(
      run.heartbeatAt ?? 0,
      run.updatedAt ?? 0,
      run.startedAt ?? 0,
      run.createdAt ?? 0,
    );
    return lastActivity + this.fallbackStaleTimeoutSeconds <= now ? 'unleased_timeout' : undefined;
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

function isTerminalTaskStatus(status: string): boolean {
  return status === TaskStatus.COMPLETED
    || status === TaskStatus.FAILED
    || status === TaskStatus.CANCELLED;
}
