import { nowTimestamp } from '../chatkit/types';

/** Consecutive seconds without output after which the dispatching SuperAgent is reminded (and every period again). */
export const NO_PROGRESS_REMIND_SECONDS = 20 * 60;
/** Consecutive seconds without output after which a Run is reclaimed (reminded only when read-only). */
export const NO_PROGRESS_RECLAIM_SECONDS = 60 * 60;
/** Structured reason recorded on a Run reclaimed for producing nothing. */
export const NO_PROGRESS_REASON = 'no-progress';

/** Reads a digest of the workspace's change state; `undefined` when it cannot be judged. */
export type WorkspaceFingerprinter = () => Promise<string | undefined>;

/** What a Run has done so far. Counts and times only: never text, paths or tool output. */
export interface RunActivitySnapshot {
  runId: string;
  startedAt: number;
  /** Last time the Run changed its workspace, submitted a report or dispatched a task, else `startedAt`. */
  lastOutputAt: number;
  operations: number;
  outputs: number;
  reminders: number;
  lastRemindedAt?: number;
}

/**
 * In-process ledger of execution progress, written by the device that executes a
 * Run and read by the {@link StaleRunWatchdog}. Output is a workspace change,
 * a submitted report or a dispatched task; reading and searching are only
 * operations. Times are Unix seconds (`nowTimestamp()`).
 *
 * The ledger sees Runs executed by this process only. A Run executed by a
 * device in another process has no entry and is never judged.
 */
export class RunActivityRegistry {
  private readonly runs = new Map<string, RunActivitySnapshot>();
  private readonly workspaces = new Map<string, { read: WorkspaceFingerprinter; last?: string }>();

  /**
   * `fingerprint` reads the Run's workspace change state on the executing device.
   * Its first result is the baseline, taken now.
   */
  public begin(runId: string, now: number = nowTimestamp(), fingerprint?: WorkspaceFingerprinter): void {
    this.runs.set(runId, { runId, startedAt: now, lastOutputAt: now, operations: 0, outputs: 0, reminders: 0 });
    this.workspaces.delete(runId);
    if (!fingerprint) return;
    const workspace: { read: WorkspaceFingerprinter; last?: string } = { read: fingerprint };
    this.workspaces.set(runId, workspace);
    void fingerprint().then(value => { workspace.last ??= value; }, () => undefined);
  }

  /**
   * Whether the workspace is provably unchanged since the last look. A changed
   * or unjudgeable workspace counts as output (so the Run is neither reminded nor
   * reclaimed on this evidence); only an identical fingerprint returns `true`.
   * This is how edits made through shell commands are noticed.
   */
  public async workspaceUnchanged(runId: string, now: number): Promise<boolean> {
    const workspace = this.workspaces.get(runId);
    // A Run whose device supplied no fingerprint offers no evidence either way.
    if (!workspace) return true;
    let current: string | undefined;
    try {
      current = await workspace.read();
    } catch {
      current = undefined;
    }
    const unchanged = current !== undefined && workspace.last === current;
    if (current !== undefined) workspace.last = current;
    if (!unchanged) this.recordOutput(runId, now);
    return unchanged;
  }

  public recordOperation(runId: string, output: boolean, now: number = nowTimestamp()): void {
    const entry = this.runs.get(runId);
    if (!entry) return;
    entry.operations += 1;
    if (output) this.markOutput(entry, now);
  }

  /** A report submitted or a task dispatched by this Run. */
  public recordOutput(runId: string, now: number = nowTimestamp()): void {
    const entry = this.runs.get(runId);
    if (entry) this.markOutput(entry, now);
  }

  public recordReminder(runId: string, now: number): void {
    const entry = this.runs.get(runId);
    if (!entry) return;
    entry.reminders += 1;
    entry.lastRemindedAt = now;
  }

  public end(runId: string): void {
    this.runs.delete(runId);
    this.workspaces.delete(runId);
  }

  public snapshot(runId: string): RunActivitySnapshot | undefined {
    const entry = this.runs.get(runId);
    return entry && { ...entry };
  }

  private markOutput(entry: RunActivitySnapshot, now: number): void {
    entry.outputs += 1;
    entry.lastOutputAt = now;
    // A fresh output restarts the reminder cadence.
    entry.lastRemindedAt = undefined;
  }
}

/** The ledger shared by the devices and watchdog of one process. */
export const sharedRunActivity = new RunActivityRegistry();
