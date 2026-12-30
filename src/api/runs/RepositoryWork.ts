import { mkdir, readdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { getLoggerFor } from 'global-logger-factory';
import type { AcpRunnerType } from './AgentRuntimeTypes';
import type { AgentProcessSupervisor } from './AgentProcessSupervisor';
import { ManagedWorkCopies, workCopyIdFor, type WorkCopyRecord } from './ManagedWorkCopies';
import { readPrivateDeviceFile, writePrivateDeviceFile } from './PrivateDeviceFile';
import type { RoutineWorkspaceScope } from './RoutineWorkspaceApprovals';
import { SandboxedGitRunner } from './SandboxedGitRunner';
import { SandboxedPrepareExecutor } from './SandboxedPrepareExecutor';
import { PrivateDeviceFileLimit, WorkCopyError, type WorkCopyErrorCode } from './WorkCopyErrors';
import { HostTrustedGitRunner, type TrustedGitRunner } from './WorkCopyGit';
import type { WorkCopyPodStore } from './WorkCopyPodStore';
import { WorkCopyRepositoryRegistry, type RegisteredRepository, type WorkCopyRepositoryLookup } from './WorkCopyRepositoryRegistry';

const logger = getLoggerFor('RepositoryWork');

/** One task has one copy of its repository; the key only tells apart several copies of one task. */
const COPY_KEY = 'work';
const COPY_WORKSPACE_PATH = 'workspaces/xpod-copies/';
const COPY_ID_PATTERN = /^wc_[0-9a-f]{32}$/u;

/** Whether a workspace IRI names a work copy of this device rather than a directory the owner approved. */
export function isCopyWorkspace(podIri: string, workspace: string): boolean {
  return workspace.startsWith(new URL(COPY_WORKSPACE_PATH, podIri).href);
}

/** Where a task can be interrupted for a test: a thrown error there leaves exactly what a crash would. */
export type RepositoryWorkStep = 'prepared' | 'finalizing' | 'saved' | 'marked';

export interface RepositoryWorkOptions {
  /** The worker's private directory; the registry file is read from it and the copies live below it. */
  root: string;
  deviceId: string;
  podIri: string;
  /** Runs preparation commands and, where possible, the git checks of copies. */
  supervisor: Pick<AgentProcessSupervisor, 'launch'> & Partial<Pick<AgentProcessSupervisor, 'getCapability'>>;
  /** Receives every state change of a copy so it can be written to the Pod. */
  podStore?: WorkCopyPodStore;
  report(message: string): void;
  now?: () => number;
  /** Test seam; see RepositoryWorkStep. */
  fault?(step: RepositoryWorkStep): void | Promise<void>;
}

export type PrepareOutcome =
  | { status: 'ready'; copy: WorkCopyRecord; workspace: string }
  /** The task waits for the device to have room. */
  | { status: 'waiting'; reason: string }
  /** The owner has to act; the reason is safe to show in the Pod. */
  | { status: 'blocked'; reason: string };

export type FinalizeOutcome =
  | { status: 'none'; discarded?: number }
  /** `discarded` counts commits the task replaced or dropped that the branch does not hold; the copy keeps them until its retention ends. */
  | { status: 'saved'; branch: string; commit: string; discarded?: number }
  /** The changes could not be saved; the copy is kept. */
  | { status: 'unsaved'; reason: string };

/** Safe, path-free words for what stopped a copy. Git output and local paths stay in the local log. */
const REASONS: Record<WorkCopyErrorCode, string> = {
  repository_not_registered: 'This repository is not registered on this device. Run: xpod worker repo add <directory>',
  invalid_baseline: 'The baseline is not a valid branch or commit',
  source_unavailable: 'The registered repository directory is not available on this device',
  baseline_not_found: 'The baseline does not exist in the repository on this device',
  unsupported_submodules: 'This repository uses submodules, which managed copies do not support',
  unsupported_lfs: 'This repository uses Git LFS, which managed copies do not support',
  prepare_failed: 'The work copy could not be prepared',
  prepare_command_unavailable: 'The repository\'s prepare command cannot run: no system sandbox is available for it',
  prepare_command_failed: 'The repository\'s prepare command did not succeed',
  key_conflict: 'The work copy of this task does not match its repository or baseline',
  copy_not_found: 'The work copy of this task is not registered',
  invalid_transition: 'The work copy is not in a state that allows this',
  storage_unsafe: 'The work copy storage on this device is not private',
  fingerprint_mismatch: 'The work copy changed while its changes were being saved',
  interrupted: 'An earlier preparation of the work copy was interrupted',
  check_failed: 'The work copy could not be checked safely (for example it contains submodules)',
  save_failed: 'The changes could not be saved as a branch in the repository',
  unsaved_refs: 'The work copy holds a stash or commits that no single branch contains',
};

/** What a registered repository adds to the review: the copy a task may work in right now. */
export interface ManagedWorkspace {
  workdir: string;
  routine?: RoutineWorkspaceScope;
  repository: string;
}

/**
 * The device side of tasks that name a repository: it knows the registered repositories, makes one copy per
 * task, tells the execution which directory is that copy, and afterwards saves what the task did and lets
 * the copy go. Nothing here looks at which harness runs in a copy.
 */
export class RepositoryWork {
  private readonly holds = new Map<string, () => void>();
  private readonly finalizing = new Map<string, Promise<FinalizeOutcome>>();
  private readonly runners = new Map<string, string>();
  private readonly lastRegistryProblem = { message: '' };

  private constructor(
    private readonly options: RepositoryWorkOptions,
    private readonly live: LiveRepositories,
    private readonly copies: ManagedWorkCopies,
    private readonly copyRoot: string,
    /** Whether the git checks of copies run in the system sandbox or only on a git directory built outside the copy. */
    readonly gitIsolation: TrustedGitRunner['isolation'],
  ) {}

  public static async open(options: RepositoryWorkOptions): Promise<RepositoryWork> {
    const copyRoot = path.join(options.root, 'work-copies');
    await mkdir(copyRoot, { recursive: true, mode: 0o700 });
    const repositories = new LiveRepositories(options.root, options.deviceId);
    await repositories.reload().catch(error => options.report(`The repository registrations cannot be read, so no repository is offered: ${String(error)}`));
    const sandboxed = await SandboxedGitRunner.create({ supervisor: options.supervisor, root: copyRoot });
    const trustedGit: TrustedGitRunner = sandboxed ?? new HostTrustedGitRunner(path.join(copyRoot, 'home'));
    let work: RepositoryWork | undefined;
    const copies = await ManagedWorkCopies.open({
      root: copyRoot, registry: repositories, trustedGit, now: options.now,
      executor: new SandboxedPrepareExecutor({ supervisor: options.supervisor, root: copyRoot, repositories }),
      reporter: options.podStore && { report: event => options.podStore!.reportWorkCopy(event, { runner: work?.runners.get(event.taskId) }) },
    });
    work = new RepositoryWork(options, repositories, copies, copyRoot, trustedGit.isolation);
    if (!sandboxed) options.report('No system sandbox is available, so git checks of work copies run without one (on a git directory built outside the copy)');
    return work;
  }

  /** Reads the owner's registrations again; a change takes effect at the next task. */
  public async refresh(): Promise<void> {
    try {
      await this.live.reload();
      this.lastRegistryProblem.message = '';
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (message !== this.lastRegistryProblem.message) this.options.report(`The repository registrations cannot be read, so no repository is offered: ${message}`);
      this.lastRegistryProblem.message = message;
    }
  }

  public repository(resource: string): RegisteredRepository | undefined {
    return this.live.get(resource);
  }

  /** The harnesses the owner allows for at least one repository: their executors must run even without a directory approval. */
  public harnesses(): string[] {
    return this.live.harnesses();
  }

  public workspaceFor(copyId: string): string {
    return new URL(`${COPY_WORKSPACE_PATH}${copyId}/`, this.options.podIri).href;
  }

  /** The directory behind a copy workspace, only for a copy that is ready and whose repository allows this harness. */
  public async resolve(input: { workspace: string; executor: AcpRunnerType }): Promise<ManagedWorkspace | undefined> {
    const prefix = new URL(COPY_WORKSPACE_PATH, this.options.podIri).href;
    if (!input.workspace.startsWith(prefix) || !input.workspace.endsWith('/')) return undefined;
    const copyId = input.workspace.slice(prefix.length, -1);
    if (!COPY_ID_PATTERN.test(copyId)) return undefined;
    const record = await this.copies.get(copyId).catch(() => undefined);
    const repository = record && this.live.get(record.repository);
    if (!record || !repository || !repository.harnesses.includes(input.executor)) return undefined;
    const workdir = await this.copies.workingDirectory(copyId);
    return workdir ? { workdir, repository: record.repository, ...(repository.routine && { routine: repository.routine }) } : undefined;
  }

  // ---- one task ----------------------------------------------------------------------------------------------

  public copyIdFor(taskId: string): string {
    return workCopyIdFor(taskId, COPY_KEY);
  }

  /** Makes, or finds, the copy of this task. `runner` is only recorded with the copy's report. */
  public async prepare(input: { taskId: string; repository: string; baseRef?: string; runner: string }): Promise<PrepareOutcome> {
    this.runners.set(input.taskId, input.runner);
    try {
      const result = await this.copies.prepare({
        taskId: input.taskId, key: COPY_KEY, repository: input.repository, baseline: input.baseRef ?? 'HEAD',
      });
      if (result.status === 'waiting_for_space') {
        return { status: 'waiting', reason: `Waiting for room on this device (${result.reason === 'copy_limit_reached' ? 'copy limit' : 'disk limit'} of the repository reached)` };
      }
      if (result.copy.state !== 'ready') return { status: 'blocked', reason: 'The work copy of this task has already finished' };
      this.hold(result.copy.copyId);
      await this.options.fault?.('prepared');
      return { status: 'ready', copy: result.copy, workspace: this.workspaceFor(result.copy.copyId) };
    } catch (error) {
      if (!(error instanceof WorkCopyError)) throw error;
      return { status: 'blocked', reason: REASONS[error.code] };
    }
  }

  /** Keeps a copy from being reclaimed while its task may still use it. */
  public hold(copyId: string): void {
    if (!this.holds.has(copyId)) this.holds.set(copyId, this.copies.beginUse(copyId));
  }

  /**
   * Saves what the task left in its copy and marks the copy, once, however often it is called and wherever an
   * earlier call stopped. The outcome of a copy that was already saved comes from the record kept with it.
   */
  public finalize(input: { taskId: string; title?: string }): Promise<FinalizeOutcome> {
    const copyId = this.copyIdFor(input.taskId);
    const running = this.finalizing.get(copyId);
    if (running) return running;
    const started = this.finalizeNow(copyId, input).finally(() => this.finalizing.delete(copyId));
    this.finalizing.set(copyId, started);
    return started;
  }

  private async finalizeNow(copyId: string, input: { taskId: string; title?: string }): Promise<FinalizeOutcome> {
    const copy = await this.copies.get(copyId);
    if (!copy) return { status: 'none' };
    if (copy.state === 'changes_saved' || copy.state === 'reclaimed') return await this.readOutcome(copyId) ?? { status: 'none' };
    if (copy.state !== 'ready') return { status: 'none' };
    this.hold(copyId);
    try {
      await this.options.fault?.('finalizing');
      const saved = await this.copies.saveChanges(copyId, { title: input.title?.trim() || input.taskId });
      await this.options.fault?.('saved');
      const discarded = saved.discarded > 0 ? { discarded: saved.discarded } : {};
      const outcome: FinalizeOutcome = saved.saved ? { status: 'saved', branch: saved.branch, commit: saved.commit, ...discarded } : { status: 'none', ...discarded };
      await this.writeOutcome(copyId, outcome);
      await this.copies.markChangesSaved(copyId, saved.fingerprint, { holdUntilExpiry: saved.discarded > 0 });
      await this.options.fault?.('marked');
      this.release(copyId);
      return outcome;
    } catch (error) {
      if (!(error instanceof WorkCopyError)) throw error;
      logger.warn(`Work copy ${copyId} was kept: ${error.code}`);
      return { status: 'unsaved', reason: REASONS[error.code] };
    }
  }

  private release(copyId: string): void {
    this.holds.get(copyId)?.();
    this.holds.delete(copyId);
  }

  /** Copies of tasks that ended while no one was looking: still ready, not in use, and with nothing left running. */
  public async readyCopies(): Promise<WorkCopyRecord[]> {
    return (await this.copies.list()).filter(record => record.state === 'ready');
  }

  /** Reclaims what has been saved long enough, delivers state reports that failed before, and forgets finished results. */
  public async maintain(): Promise<void> {
    for (const result of await this.copies.reclaimExpired()) {
      if (!result.reclaimed && result.reason !== 'in_use') logger.warn(`Work copy ${result.copyId} was kept: ${result.reason}`);
    }
    await this.copies.flushReports();
    const known = new Set((await this.copies.list()).filter(record => record.state !== 'reclaimed').map(record => `${record.copyId}.json`));
    const results = path.join(this.copyRoot, 'results');
    for (const name of await readdir(results).catch(() => [])) {
      if (name.endsWith('.json') && !known.has(name)) await rm(path.join(results, name), { force: true });
    }
  }

  public async close(): Promise<void> {
    for (const release of this.holds.values()) release();
    this.holds.clear();
    await this.copies.close();
  }

  // ---- results -----------------------------------------------------------------------------------------------

  private async writeOutcome(copyId: string, outcome: FinalizeOutcome): Promise<void> {
    const directory = path.join(this.copyRoot, 'results');
    await mkdir(directory, { recursive: true, mode: 0o700 });
    await writePrivateDeviceFile(path.join(directory, `${copyId}.json`), Buffer.from(`${JSON.stringify(outcome)}\n`));
  }

  private async readOutcome(copyId: string): Promise<FinalizeOutcome | undefined> {
    const raw = await readPrivateDeviceFile(path.join(this.copyRoot, 'results'), `${copyId}.json`, PrivateDeviceFileLimit).catch(() => undefined);
    if (!raw) return undefined;
    const value = JSON.parse(raw.toString()) as { status?: unknown; branch?: unknown; commit?: unknown; discarded?: unknown };
    const discarded = typeof value.discarded === 'number' && value.discarded > 0 ? { discarded: value.discarded } : {};
    if (value.status === 'saved' && typeof value.branch === 'string' && typeof value.commit === 'string') {
      return { status: 'saved', branch: value.branch, commit: value.commit, ...discarded };
    }
    return value.status === 'none' ? { status: 'none', ...discarded } : undefined;
  }
}

/** The owner's registrations, read again whenever the worker looks. */
class LiveRepositories implements WorkCopyRepositoryLookup {
  private current: WorkCopyRepositoryRegistry;

  public constructor(private readonly root: string, private readonly deviceId: string) {
    this.current = this.empty();
  }

  public async reload(): Promise<void> {
    try {
      this.current = await WorkCopyRepositoryRegistry.load(this.root, this.deviceId);
    } catch (error) {
      // A registration that cannot be read offers nothing, instead of whatever was read last.
      this.current = this.empty();
      throw error;
    }
  }

  public get(resource: string): RegisteredRepository | undefined {
    return this.current.get(resource);
  }

  public harnesses(): string[] {
    return [ ...new Set(this.current.list().flatMap(entry => entry.harnesses)) ];
  }

  private empty(): WorkCopyRepositoryRegistry {
    return WorkCopyRepositoryRegistry.parse(JSON.stringify({ schemaVersion: 1, deviceId: this.deviceId, repositories: [] }), this.deviceId);
  }
}
