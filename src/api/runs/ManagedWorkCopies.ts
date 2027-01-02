import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open as openFile, readdir, readFile, readlink, realpath, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { getLoggerFor } from 'global-logger-factory';
import { tryAcquirePiDurableWriter, type LocalStorageLock } from './PiDurableStorageLock';
import { writePrivateDeviceFile } from './PrivateDeviceFile';
import { writeBranch } from './WorkCopyBranchWriter';
import { runHostGit, GitFailure, HostTrustedGitRunner, type TrustedGitRunner } from './WorkCopyGit';
import { DEFAULT_RETENTION_DAYS, type RegisteredRepository, type WorkCopyRepositoryLookup } from './WorkCopyRepositoryRegistry';
import { WorkCopyError, type WorkCopyErrorCode } from './WorkCopyErrors';

const logger = getLoggerFor('ManagedWorkCopies');

export type WorkCopyState = 'preparing' | 'ready' | 'failed' | 'changes_saved' | 'reclaimed';
export type UnsavedKind =
  | 'uncommitted' | 'untracked' | 'new_commits' | 'stash' | 'other_branches' | 'reflog_commits' | 'changes_after_save';

const TRANSITIONS: Record<WorkCopyState, readonly WorkCopyState[]> = {
  preparing: [ 'ready', 'failed' ],
  ready: [ 'changes_saved', 'failed' ],
  changes_saved: [ 'reclaimed' ],
  failed: [ 'reclaimed' ],
  reclaimed: [ 'preparing' ],
};

const LEDGER_FIELDS = [
  'schemaVersion', 'copyId', 'taskId', 'key', 'repository', 'baseline', 'commit', 'state', 'directory', 'createdAt',
  'updatedAt', 'settledAt', 'savedFingerprint', 'failure', 'reclaiming', 'revision', 'reportedRevision', 'ignoredCount',
  'retentionDays', 'reclaimLast',
] as const;

/** The locally persisted registration of one managed copy. It is the only authority for what may be deleted. */
export interface WorkCopyRecord {
  schemaVersion: 1;
  copyId: string;
  taskId: string;
  key: string;
  /** The repository resource IRI. */
  repository: string;
  /** The baseline as the task wrote it. */
  baseline: string;
  /** The full commit the baseline resolved to; fixed for the life of the copy. */
  commit?: string;
  state: WorkCopyState;
  directory: string;
  createdAt: number;
  updatedAt: number;
  /** When the copy last entered changes_saved or failed; retention counts from here. */
  settledAt?: number;
  /** What the working copy looked like when its changes were saved. */
  savedFingerprint?: string;
  failure?: WorkCopyErrorCode;
  reclaiming?: boolean;
  revision: number;
  reportedRevision: number;
  /** Ignored entries found when the copy was reclaimed. */
  ignoredCount?: number;
  /** The repository's retention when the copy was made; reclaiming after it needs no registration to still exist. */
  retentionDays?: number;
  /** Holds commits the task discarded, which only a reflog still names: when room is needed, every other copy is reclaimed first. */
  reclaimLast?: boolean;
}

export interface WorkCopyStateReport {
  copyId: string;
  taskId: string;
  key: string;
  repository: string;
  baseline: string;
  commit?: string;
  state: WorkCopyState;
  previous?: WorkCopyState;
  failure?: WorkCopyErrorCode;
  revision: number;
  at: number;
}

/** Receives every state change so it can be written to the Pod. Failures are retried by flushReports. */
export interface WorkCopyReporter {
  report(event: WorkCopyStateReport): Promise<void>;
}

/** Runs a registered prepare command inside a copy. The sandbox lives behind this interface. */
export interface PrepareCommandExecutor {
  run(input: { argv: readonly string[]; cwd: string; repository: string; copyId: string }): Promise<{ exitCode: number }>;
}

export interface PrepareInput {
  taskId: string;
  /** Distinguishes several copies of one task; the same task and key always give the same copy. */
  key: string;
  repository: string;
  baseline: string;
}

export type PrepareResult =
  | { status: 'ready' | 'exists'; copy: WorkCopyRecord }
  | { status: 'waiting_for_space'; reason: 'copy_limit_reached' | 'disk_limit_reached' };

export type ReclaimResult =
  | { reclaimed: true; copyId: string; ignoredCount: number }
  | {
    reclaimed: false;
    copyId: string;
    reason: 'state' | 'in_use' | 'unsaved_changes' | 'check_failed' | 'registration_invalid' | 'not_found';
    unsaved?: UnsavedKind[];
    ignoredCount?: number;
  };

export interface SaveChangesRequest {
  /** The task's name; the new branch is named after it. */
  title: string;
}

export type SaveChangesResult =
  /** The copy holds nothing beyond its baseline. */
  | { saved: false; fingerprint: string; discarded: number }
  | { saved: true; fingerprint: string; branch: string; commit: string; reused: boolean; discarded: number };

export interface WorkCopyInspection {
  unsaved: UnsavedKind[];
  ignoredCount: number;
  fingerprint: string;
}

export interface ManagedWorkCopiesOptions {
  /** The managed root. Only directories created and registered below it are ever deleted. */
  root: string;
  registry: WorkCopyRepositoryLookup;
  executor?: PrepareCommandExecutor;
  reporter?: WorkCopyReporter;
  /** Where git runs against a copy. The host's git with a trusted git directory when absent. */
  trustedGit?: TrustedGitRunner;
  now?: () => number;
}

const BASELINE_PATTERN = /^[A-Za-z0-9_][A-Za-z0-9._/+@-]{0,199}$/u;
const COMMIT_PATTERN = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u;
const DAY_MS = 24 * 60 * 60 * 1000;

export class ManagedWorkCopies {
  private readonly root: string;
  private readonly registry: WorkCopyRepositoryLookup;
  private readonly trustedGit: TrustedGitRunner;
  private readonly executor?: PrepareCommandExecutor;
  private readonly reporter?: WorkCopyReporter;
  private readonly now: () => number;
  private readonly inflight = new Map<string, Promise<PrepareResult>>();
  private readonly users = new Map<string, number>();
  private tail: Promise<unknown> = Promise.resolve();

  private constructor(options: ManagedWorkCopiesOptions, private readonly lock: LocalStorageLock) {
    this.root = options.root;
    this.registry = options.registry;
    this.trustedGit = options.trustedGit ?? new HostTrustedGitRunner(path.join(options.root, 'home'));
    this.executor = options.executor;
    this.reporter = options.reporter;
    this.now = options.now ?? Date.now;
  }

  /**
   * Takes the single-owner lock of the managed root, validates it and recovers from an earlier crash.
   * A second manager on the same root fails instead of racing the first.
   */
  static async open(options: ManagedWorkCopiesOptions): Promise<ManagedWorkCopies> {
    const root = options.root;
    await mkdir(root, { recursive: true, mode: 0o700 });
    const uid = process.getuid?.();
    const stat = await lstat(root);
    if (uid === undefined || !path.isAbsolute(root) || !stat.isDirectory() || stat.uid !== uid || (stat.mode & 0o077) !== 0 ||
        await realpath(root) !== root) {
      logger.warn('Managed work copy root is not a private, real, absolute directory');
      throw new WorkCopyError('storage_unsafe', 'The managed work copy storage is not private');
    }
    for (const name of [ 'copies', 'ledger', 'trash', 'inspect', 'home', 'lock' ]) await mkdir(path.join(root, name), { mode: 0o700, recursive: true });
    const lock = await tryAcquirePiDurableWriter(path.join(root, 'lock'));
    if (!lock) throw new WorkCopyError('storage_unsafe', 'The managed work copy storage is owned by another process');
    const manager = new ManagedWorkCopies(options, lock);
    try {
      await manager.recover();
    } catch (error) {
      await lock.release();
      throw error;
    }
    return manager;
  }

  async close(): Promise<void> {
    await this.lock.release();
  }

  // ---- queries -----------------------------------------------------------------------------------------------

  async get(copyId: string): Promise<WorkCopyRecord | undefined> {
    return this.readRecord(copyId);
  }

  async list(): Promise<WorkCopyRecord[]> {
    const names = await readdir(path.join(this.root, 'ledger'));
    const records: WorkCopyRecord[] = [];
    for (const name of names.filter(entry => entry.endsWith('.json'))) {
      const record = await this.readRecord(name.slice(0, -'.json'.length));
      if (record) records.push(record);
    }
    return records.sort((left, right) => left.createdAt - right.createdAt);
  }

  /**
   * The directory of a copy its task works in: registered, ready or just saved (the task's conversation is
   * still read from there), and exactly the directory this module created. Anything else gives nothing, so a
   * name from outside can never lead to another path.
   */
  async workingDirectory(copyId: string): Promise<string | undefined> {
    const record = await this.readRecord(copyId).catch(() => undefined);
    return record?.state === 'ready' || record?.state === 'changes_saved' ? this.verifiedDirectory(record) : undefined;
  }

  /** Marks a copy as being read or written; a copy in use is never reclaimed. Call the returned function when done. */
  beginUse(copyId: string): () => void {
    this.users.set(copyId, (this.users.get(copyId) ?? 0) + 1);
    let done = false;
    return () => {
      if (done) return;
      done = true;
      const left = (this.users.get(copyId) ?? 1) - 1;
      if (left <= 0) this.users.delete(copyId); else this.users.set(copyId, left);
    };
  }

  /** The unsaved-change judgement used for reclaim, exposed so callers can decide what to save. */
  async inspect(copyId: string): Promise<WorkCopyInspection> {
    const record = await this.mustGet(copyId);
    const directory = await this.verifiedDirectory(record);
    if (!directory || !record.commit) throw new WorkCopyError('storage_unsafe', 'The work copy registration is not valid', copyId);
    return this.inspectDirectory(directory, record.commit);
  }

  // ---- prepare -----------------------------------------------------------------------------------------------

  prepare(input: PrepareInput): Promise<PrepareResult> {
    const repository = this.registry.get(input.repository);
    if (!repository) return Promise.reject(new WorkCopyError('repository_not_registered', 'The repository is not registered on this device'));
    if (!BASELINE_PATTERN.test(input.baseline) || /\.\.|@\{|\/\/|\/$|\.$|\.lock$/u.test(input.baseline)) {
      return Promise.reject(new WorkCopyError('invalid_baseline', 'The baseline is not a valid branch or commit'));
    }
    for (const field of [ input.taskId, input.key ]) {
      if (!field || field.length > 512 || /[\u0000-\u001f\u007f]/u.test(field)) {
        return Promise.reject(new WorkCopyError('key_conflict', 'The task or key is not valid'));
      }
    }
    const copyId = copyIdFor(input.taskId, input.key);
    const running = this.inflight.get(copyId);
    if (running) return running;
    const started = this.doPrepare(input, repository, copyId).finally(() => this.inflight.delete(copyId));
    this.inflight.set(copyId, started);
    return started;
  }

  private async doPrepare(input: PrepareInput, repository: RegisteredRepository, copyId: string): Promise<PrepareResult> {
    const existing = await this.readRecord(copyId);
    if (existing) {
      if (existing.repository !== input.repository || existing.baseline !== input.baseline) {
        throw new WorkCopyError('key_conflict', 'The key already names a different repository or baseline', copyId);
      }
      if (existing.state === 'preparing') throw new WorkCopyError('interrupted', 'An earlier preparation was interrupted', copyId);
      if (existing.state !== 'reclaimed' && (existing.state !== 'failed' || await exists(existing.directory))) {
        return { status: 'exists', copy: existing };
      }
    }
    const source = await this.inspectSource(repository, input.baseline);

    const reserved = await this.exclusive(async (): Promise<WorkCopyRecord | PrepareResult> => {
      const waiting = await this.makeRoom(repository, source.estimatedBytes);
      if (waiting) return waiting;
      const at = this.now();
      const base: WorkCopyRecord = existing
        ? { ...existing, state: 'reclaimed' as const, failure: undefined, savedFingerprint: undefined, settledAt: undefined, reclaiming: undefined, ignoredCount: undefined, reclaimLast: undefined }
        : {
          schemaVersion: 1, copyId, taskId: input.taskId, key: input.key, repository: input.repository, baseline: input.baseline,
          state: 'reclaimed', directory: path.join(this.root, 'copies', copyId), createdAt: at, updatedAt: at, revision: 0, reportedRevision: 0,
        };
      return this.commit({ ...base, commit: source.commit, createdAt: at, retentionDays: repository.retentionDays }, 'preparing');
    });
    if ('status' in reserved) return reserved;

    try {
      await this.clone(repository, reserved, source.commit);
      if (repository.prepareCommand) {
        if (!this.executor) throw new WorkCopyError('prepare_command_unavailable', 'No sandbox is available to run the prepare command', copyId);
        const outcome = await this.executor.run({
          argv: repository.prepareCommand, cwd: reserved.directory, repository: reserved.repository, copyId,
        });
        if (outcome.exitCode !== 0) throw new WorkCopyError('prepare_command_failed', 'The prepare command did not succeed', copyId);
      }
    } catch (error) {
      const failure = error instanceof WorkCopyError ? error : new WorkCopyError('prepare_failed', 'The copy could not be prepared', copyId);
      if (!(error instanceof WorkCopyError)) logger.warn(`Work copy ${copyId} preparation failed: ${String(error)}`);
      await this.discardPartial(reserved).catch(discard => logger.warn(`Work copy ${copyId} cleanup failed: ${String(discard)}`));
      await this.exclusive(() => this.commit({ ...reserved, failure: failure.code, settledAt: this.now() }, 'failed'));
      throw new WorkCopyError(failure.code, failure.message, copyId);
    }
    const ready = await this.exclusive(() => this.commit({ ...reserved }, 'ready'));
    return { status: 'ready', copy: ready };
  }

  // ---- transitions -------------------------------------------------------------------------------------------

  /**
   * Stores what the task did as a new branch `xpod/<title>` in the registered source repository, and says what
   * to pass to markChangesSaved. The task's own commits keep their history; whatever is still uncommitted
   * (including untracked files, but not ignored ones) becomes one more commit on top. A copy with nothing beyond
   * its baseline creates no branch.
   *
   * The copy is read only through a git directory this module builds (see inspectDirectory), and the commit is
   * made there, never in the copy. A copy that holds work a single branch cannot hold (a stash, or commits that
   * no branch leads to) is refused and stays as it is.
   */
  async saveChanges(copyId: string, request: SaveChangesRequest): Promise<SaveChangesResult> {
    const record = await this.mustGet(copyId);
    this.requireTransition(record, 'changes_saved');
    const repository = this.registry.get(record.repository);
    if (!repository) throw new WorkCopyError('repository_not_registered', 'The repository is not registered on this device', copyId);
    const directory = await this.verifiedDirectory(record);
    if (!directory || !record.commit) throw new WorkCopyError('storage_unsafe', 'The work copy registration is not valid', copyId);
    const base = record.commit;
    const holder = path.join(this.root, 'inspect', randomUUID());
    try {
      let inspection: WorkCopyInspection;
      try {
        inspection = await this.inspectDirectory(directory, base);
      } catch (error) {
        logger.warn(`Work copy ${copyId} could not be checked before saving: ${String(error)}`);
        throw new WorkCopyError('check_failed', 'The work copy could not be checked safely, so it was kept', copyId);
      }
      const gitDir = path.join(holder, 'git');
      await mkdir(gitDir, { recursive: true, mode: 0o700 });
      const pack = path.join(holder, 'changes.pack');
      let tip: string;
      let discarded = 0;
      try {
        const sources = await buildTrustedGitDirectory(directory, gitDir, base);
        const run = (args: string[], options: { maxBuffer?: number; env?: Record<string, string>; input?: string; outputFile?: string } = {}) =>
          this.trustedGit.run({ args, gitDir, workTree: directory, holder, ...options });
        const index = path.join(holder, 'index');
        const head = (await run([ 'rev-parse', '--verify', 'HEAD^{commit}' ])).trim();
        const hasLinks = async (tree: string) =>
          (await run([ 'ls-tree', '-r', '-z', tree ], { maxBuffer: 512 * 1024 * 1024 })).split('\0').some(line => line.startsWith('160000 '));
        if (await hasLinks(head)) checkFailed();
        // What a task leaves uncommitted goes into a temporary index, so neither the copy's index nor ours is the source of truth.
        await run([ 'read-tree', head ], { env: { GIT_INDEX_FILE: index } });
        await run([ 'add', '--all' ], { env: { GIT_INDEX_FILE: index } });
        const tree = (await run([ 'write-tree' ], { env: { GIT_INDEX_FILE: index } })).trim();
        if (await hasLinks(tree)) checkFailed();
        tip = head;
        if (tree !== (await run([ 'rev-parse', '--verify', `${head}^{tree}` ])).trim()) {
          // A fixed identity and date make saving the same copy twice give the same commit.
          const at = `${Math.floor(record.createdAt / 1000)} +0000`;
          tip = (await run([ 'commit-tree', tree, '-p', head, '-m', `Uncommitted changes of ${oneLine(request.title)}\n\nSaved by Xpod from a managed work copy.` ], {
            env: {
              GIT_AUTHOR_NAME: 'Xpod', GIT_AUTHOR_EMAIL: 'xpod@localhost', GIT_AUTHOR_DATE: at,
              GIT_COMMITTER_NAME: 'Xpod', GIT_COMMITTER_EMAIL: 'xpod@localhost', GIT_COMMITTER_DATE: at,
            },
          })).trim();
        }
        // Everything a ref or a reflog still names must lead into the saved commit, or it would be lost with the copy.
        const refs = (await run([ 'for-each-ref', '--format=%(refname) %(objectname) %(*objectname)' ])).split('\n').filter(Boolean);
        const others: string[] = [];
        for (const line of refs) {
          const [ name, object, peeled ] = line.split(' ');
          if (name === 'refs/xpod/base') continue;
          if (name === 'refs/stash') throw new WorkCopyError('unsaved_refs', 'The work copy holds work that one branch cannot keep, so it was kept', copyId);
          others.push(peeled || object);
        }
        for (let start = 0; start < others.length; start += 100) {
          const count = Number((await run([ 'rev-list', '--count', ...others.slice(start, start + 100), '--not', tip ])).trim());
          if (!Number.isSafeInteger(count)) throw new Error('unreadable commit count');
          if (count > 0) throw new WorkCopyError('unsaved_refs', 'The work copy holds work that one branch cannot keep, so it was kept', copyId);
        }
        // Commits only a reflog still names were replaced or discarded by the task (amend, reset). The final state
        // is what gets saved; they are only counted, as the copy is kept for the owner to find them.
        const lost = new Set<string>();
        for (let start = 0; start < sources.reflogShas.length; start += 100) {
          const listed = await run([ 'rev-list', ...sources.reflogShas.slice(start, start + 100), '--not', tip, base ], { maxBuffer: 64 * 1024 * 1024 });
          for (const sha of listed.split('\n').filter(Boolean)) lost.add(sha);
        }
        discarded = lost.size;
        if (tip === base) return { saved: false, fingerprint: inspection.fingerprint, discarded };
        await run([ 'pack-objects', '--revs', '--stdout' ], { input: `${tip}\n^${base}\n`, outputFile: pack, maxBuffer: 1024 * 1024 * 1024 });
      } catch (error) {
        if (error instanceof WorkCopyError) throw error;
        logger.warn(`Work copy ${copyId} could not be read for saving: ${String(error)}`);
        throw new WorkCopyError('check_failed', 'The work copy could not be checked safely, so it was kept', copyId);
      }
      try {
        const written = await writeBranch({
          source: repository.sourceDirectory, home: path.join(this.root, 'home'), tip, base, pack, title: request.title,
          salt: `${record.copyId}`, reason: `xpod: changes of work copy ${record.copyId}`,
        });
        return { saved: true, fingerprint: inspection.fingerprint, ...written, discarded };
      } catch (error) {
        logger.warn(`Work copy ${copyId} changes could not be written to the source repository: ${String(error instanceof GitFailure ? `${error.message}: ${error.stderr}` : error)}`);
        throw new WorkCopyError('save_failed', 'The changes could not be saved as a branch, so the copy was kept', copyId);
      }
    } finally {
      if (await exists(holder)) await this.removeTrash(holder).catch(error => logger.warn(`Work copy save cleanup failed: ${String(error)}`));
    }
  }

  /**
   * The caller has persisted the copy's changes as they were when `fingerprint` came from inspect(), taken before
   * saving. A copy that looks different now has changes made after that point, so the mark is refused.
   */
  async markChangesSaved(copyId: string, fingerprint: string, options: { reclaimLast?: boolean } = {}): Promise<WorkCopyRecord> {
    const record = await this.mustGet(copyId);
    this.requireTransition(record, 'changes_saved');
    const directory = await this.verifiedDirectory(record);
    if (!directory || !record.commit) throw new WorkCopyError('storage_unsafe', 'The work copy registration is not valid', copyId);
    const current = await this.inspectDirectory(directory, record.commit);
    if (current.fingerprint !== fingerprint) {
      throw new WorkCopyError('fingerprint_mismatch', 'The work copy changed after the saved changes were captured', copyId);
    }
    return this.exclusive(() => this.commit({ ...record, savedFingerprint: fingerprint, settledAt: this.now(), ...(options.reclaimLast && { reclaimLast: true }) }, 'changes_saved'));
  }

  async markFailed(copyId: string, failure: WorkCopyErrorCode = 'prepare_failed'): Promise<WorkCopyRecord> {
    const record = await this.mustGet(copyId);
    this.requireTransition(record, 'failed');
    return this.exclusive(() => this.commit({ ...record, failure, settledAt: this.now() }, 'failed'));
  }

  // ---- reclaim -----------------------------------------------------------------------------------------------

  reclaim(copyId: string): Promise<ReclaimResult> {
    return this.exclusive(() => this.reclaimLocked(copyId));
  }

  /** Reclaims every saved or failed copy past its repository's retention, when it is safe to. */
  async reclaimExpired(): Promise<ReclaimResult[]> {
    const results: ReclaimResult[] = [];
    for (const record of await this.list()) {
      if (!record.settledAt || (record.state !== 'changes_saved' && record.state !== 'failed')) continue;
      // The retention was written into the ledger, so it still applies after the repository is unregistered.
      const retentionDays = record.retentionDays ?? this.registry.get(record.repository)?.retentionDays ?? DEFAULT_RETENTION_DAYS;
      if (record.settledAt + retentionDays * DAY_MS <= this.now()) results.push(await this.reclaim(record.copyId));
    }
    return results;
  }

  private async reclaimLocked(copyId: string): Promise<ReclaimResult> {
    const record = await this.readRecord(copyId);
    if (!record) return { reclaimed: false, copyId, reason: 'not_found' };
    if (record.state === 'reclaimed') return { reclaimed: true, copyId, ignoredCount: record.ignoredCount ?? 0 };
    if (record.state !== 'changes_saved' && record.state !== 'failed') return { reclaimed: false, copyId, reason: 'state' };
    if (this.users.has(copyId) || this.inflight.has(copyId)) return { reclaimed: false, copyId, reason: 'in_use' };

    let ignoredCount = 0;
    if (!await exists(record.directory)) {
      if (record.directory !== path.join(this.root, 'copies', copyId)) return { reclaimed: false, copyId, reason: 'registration_invalid' };
    } else {
      const directory = await this.verifiedDirectory(record);
      if (!directory || !record.commit) return { reclaimed: false, copyId, reason: 'registration_invalid' };
      let inspection: WorkCopyInspection;
      try {
        inspection = await this.inspectDirectory(directory, record.commit);
      } catch (error) {
        logger.warn(`Work copy ${copyId} could not be checked, so it is kept: ${String(error)}`);
        return { reclaimed: false, copyId, reason: 'check_failed' };
      }
      ignoredCount = inspection.ignoredCount;
      const unsaved: UnsavedKind[] = record.state === 'changes_saved'
        ? (inspection.fingerprint === record.savedFingerprint ? [] : [ 'changes_after_save' ])
        : inspection.unsaved;
      if (unsaved.length > 0) return { reclaimed: false, copyId, reason: 'unsaved_changes', unsaved, ignoredCount };
      // Moving first makes the deletion crash-safe and shuts out a link swapped in after the check.
      await writeLedger(this.root, { ...record, reclaiming: true });
      const trash = path.join(this.root, 'trash', `${copyId}-${randomUUID()}`);
      await rename(directory, trash);
      await this.removeTrash(trash);
    }
    await this.commit({ ...record, ignoredCount }, 'reclaimed');
    return { reclaimed: true, copyId, ignoredCount };
  }

  // ---- recovery ----------------------------------------------------------------------------------------------

  /** Settles whatever a crash left behind. Directories without a registration are never touched. */
  async recover(): Promise<void> {
    for (const record of await this.list()) {
      if (record.state === 'preparing') {
        // A copy still being prepared holds no work of the owner or the task, so its partial directory may go.
        await this.discardPartial(record).catch(error => logger.warn(`Work copy ${record.copyId} cleanup failed: ${String(error)}`));
        await this.commit({ ...record, failure: 'interrupted', settledAt: this.now() }, 'failed');
      } else if (record.reclaiming && record.state !== 'reclaimed') {
        // The directory is only registered as gone once it has really left copies/. Otherwise the normal
        // reclaim checks it again, so a crash between the marker and the move cannot orphan it.
        if (await exists(path.join(this.root, 'copies', record.copyId))) await writeLedger(this.root, { ...record, reclaiming: undefined });
        else await this.commit({ ...record, reclaiming: undefined }, 'reclaimed');
      }
    }
    for (const name of [ ...await readdir(path.join(this.root, 'trash')).then(names => names.map(entry => path.join('trash', entry))),
      ...await readdir(path.join(this.root, 'inspect')).then(names => names.map(entry => path.join('inspect', entry))) ]) {
      await this.removeTrash(path.join(this.root, name)).catch(error => logger.warn(`Work copy trash cleanup failed: ${String(error)}`));
    }
    await this.flushReports();
  }

  /** Delivers state changes whose report failed earlier. */
  async flushReports(): Promise<void> {
    for (const record of await this.list()) {
      if (record.reportedRevision < record.revision) await this.deliver(record);
    }
  }

  // ---- internals ---------------------------------------------------------------------------------------------

  private exclusive<T>(task: () => Promise<T>): Promise<T> {
    const next = this.tail.then(task, task);
    this.tail = next.catch(() => undefined);
    return next;
  }

  private requireTransition(record: WorkCopyRecord, to: WorkCopyState): void {
    if (!TRANSITIONS[record.state].includes(to)) {
      throw new WorkCopyError('invalid_transition', 'The work copy cannot move to that state', record.copyId);
    }
  }

  private async mustGet(copyId: string): Promise<WorkCopyRecord> {
    const record = await this.readRecord(copyId);
    if (!record) throw new WorkCopyError('copy_not_found', 'The work copy is not registered', copyId);
    return record;
  }

  private async readRecord(copyId: string): Promise<WorkCopyRecord | undefined> {
    if (!/^wc_[0-9a-f]{32}$/u.test(copyId)) return undefined;
    let text: string;
    try {
      text = await readFile(path.join(this.root, 'ledger', `${copyId}.json`), 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw error;
    }
    return parseRecord(text, copyId);
  }

  /** Persists the new state, then reports it. The ledger is the authority; a failed report is retried later. */
  private async commit(record: WorkCopyRecord, to: WorkCopyState): Promise<WorkCopyRecord> {
    if (record.state !== to && !TRANSITIONS[record.state].includes(to)) {
      throw new WorkCopyError('invalid_transition', 'The work copy cannot move to that state', record.copyId);
    }
    const next: WorkCopyRecord = clean({ ...record, state: to, updatedAt: this.now(), revision: record.revision + 1, reclaiming: undefined });
    await writeLedger(this.root, next);
    await this.deliver(next, record.state === to ? undefined : record.state);
    return (await this.readRecord(next.copyId)) ?? next;
  }

  private async deliver(record: WorkCopyRecord, previous?: WorkCopyState): Promise<void> {
    if (!this.reporter) return;
    try {
      await this.reporter.report({
        copyId: record.copyId, taskId: record.taskId, key: record.key, repository: record.repository, baseline: record.baseline,
        commit: record.commit, state: record.state, previous, failure: record.failure, revision: record.revision, at: record.updatedAt,
      });
      await writeLedger(this.root, { ...record, reportedRevision: record.revision });
    } catch (error) {
      logger.warn(`Work copy ${record.copyId} state report failed and will be retried: ${String(error)}`);
    }
  }

  /** The registered directory, only when it is exactly the one this module created: real, below the root, not a link. */
  private async verifiedDirectory(record: WorkCopyRecord): Promise<string | undefined> {
    const expected = path.join(this.root, 'copies', record.copyId);
    if (record.directory !== expected) return undefined;
    try {
      const stat = await lstat(expected);
      if (!stat.isDirectory() || stat.isSymbolicLink() || await realpath(expected) !== expected) return undefined;
      const git = await lstat(path.join(expected, '.git')).catch(() => undefined);
      return git?.isDirectory() && !git.isSymbolicLink() ? expected : undefined;
    } catch {
      return undefined;
    }
  }

  /** Removes a partial directory that this module itself created for a registered copy. */
  private async discardPartial(record: WorkCopyRecord): Promise<void> {
    const expected = path.join(this.root, 'copies', record.copyId);
    if (record.directory !== expected) return;
    const stat = await lstat(expected).catch(() => undefined);
    if (!stat) return;
    const trash = path.join(this.root, 'trash', `${record.copyId}-${randomUUID()}`);
    await rename(expected, trash);
    await this.removeTrash(trash);
  }

  private async removeTrash(target: string): Promise<void> {
    const stat = await lstat(target);
    if (stat.isSymbolicLink()) {
      await rm(target, { force: true });
      return;
    }
    await makeWritable(target);
    await rm(target, { recursive: true, force: true });
  }

  // ---- capacity ----------------------------------------------------------------------------------------------

  /** Reclaims the oldest reclaimable copies until a new one fits. Returns a waiting result when it still does not. */
  private async makeRoom(repository: RegisteredRepository, estimatedBytes: number): Promise<PrepareResult | undefined> {
    for (;;) {
      const live = await this.liveCopies(repository.resource);
      const count = live.length;
      const bytes = (await Promise.all(live.map(record => directorySize(record.directory)))).reduce((sum, size) => sum + size, 0);
      const reason = count >= repository.maxCopies ? 'copy_limit_reached'
        : bytes + estimatedBytes > repository.maxDiskBytes ? 'disk_limit_reached' : undefined;
      if (!reason) return undefined;
      const candidates = live.filter(record => record.state === 'changes_saved' || record.state === 'failed')
        .sort((left, right) => Number(left.reclaimLast ?? false) - Number(right.reclaimLast ?? false) || left.createdAt - right.createdAt);
      let freed = false;
      for (const candidate of candidates) {
        if ((await this.reclaimLocked(candidate.copyId)).reclaimed) {
          freed = true;
          break;
        }
      }
      if (!freed) return { status: 'waiting_for_space', reason };
    }
  }

  private async liveCopies(repository: string): Promise<WorkCopyRecord[]> {
    const live: WorkCopyRecord[] = [];
    for (const record of await this.list()) {
      if (record.repository === repository && record.state !== 'reclaimed' && await exists(record.directory)) live.push(record);
    }
    return live;
  }

  // ---- git ---------------------------------------------------------------------------------------------------

  private git(args: string[], cwd: string, extra: { allowFile?: boolean; ceiling?: string; maxBuffer?: number } = {}): Promise<string> {
    return runHostGit(args, { cwd, home: path.join(this.root, 'home'), ...extra });
  }

  /** Reads the source repository without modifying it: resolves the baseline and refuses what cannot be copied faithfully. */
  private async inspectSource(repository: RegisteredRepository, baseline: string): Promise<{ commit: string; estimatedBytes: number }> {
    const source = repository.sourceDirectory;
    const fail = (code: WorkCopyErrorCode, message: string, cause?: unknown): never => {
      if (cause) logger.warn(`Work copy source check failed (${code}): ${String(cause)}`);
      throw new WorkCopyError(code, message);
    };
    try {
      const stat = await lstat(source);
      if (!stat.isDirectory() || stat.isSymbolicLink() || await realpath(source) !== source || contains(this.root, source) || contains(source, this.root)) {
        return fail('source_unavailable', 'The registered source repository is not available');
      }
    } catch (error) {
      return fail('source_unavailable', 'The registered source repository is not available', error);
    }
    const ceiling = path.dirname(source);
    let commit: string;
    try {
      const top = (await this.git([ 'rev-parse', '--show-toplevel' ], source, { ceiling }).catch(() => '')).trim();
      const bare = (await this.git([ 'rev-parse', '--is-bare-repository' ], source, { ceiling }).catch(() => '')).trim() === 'true';
      if (!bare && (!top || await realpath(top) !== source)) return fail('source_unavailable', 'The registered source repository is not available');
    } catch (error) {
      return fail('source_unavailable', 'The registered source repository is not available', error);
    }
    try {
      commit = (await this.git([ 'rev-parse', '--verify', '--end-of-options', `${baseline}^{commit}` ], source, { ceiling })).trim();
    } catch (error) {
      return fail('baseline_not_found', 'The baseline does not exist in the source repository', error);
    }
    if (!COMMIT_PATTERN.test(commit)) return fail('baseline_not_found', 'The baseline does not exist in the source repository');
    try {
      const tree = await this.git([ 'ls-tree', '-r', '-z', commit ], source, { ceiling, maxBuffer: 512 * 1024 * 1024 });
      if (tree.split('\0').some(line => line.startsWith('160000 '))) {
        return fail('unsupported_submodules', 'This repository uses submodules, which managed copies do not support');
      }
    } catch (error) {
      if (error instanceof WorkCopyError) throw error;
      return fail('source_unavailable', 'The registered source repository is not available', error);
    }
    const lfs = await this.git([ 'grep', '-l', '-e', 'filter=lfs', commit, '--', '.gitattributes', ':(glob)**/.gitattributes' ], source, { ceiling })
      .then(() => true, (error: { exitCode?: number }) => {
        if (error.exitCode === 1) return false;
        return fail('source_unavailable', 'The registered source repository is not available', error);
      });
    if (lfs) return fail('unsupported_lfs', 'This repository uses Git LFS, which managed copies do not support');
    let estimatedBytes = 0;
    try {
      const counts = await this.git([ 'count-objects', '-v' ], source, { ceiling });
      for (const line of counts.split('\n')) {
        const [ name, value ] = line.split(': ');
        if (name === 'size' || name === 'size-pack') estimatedBytes += Number(value) * 1024;
      }
    } catch (error) {
      return fail('source_unavailable', 'The registered source repository is not available', error);
    }
    return { commit, estimatedBytes: Number.isFinite(estimatedBytes) ? estimatedBytes : 0 };
  }

  /** Builds an independent repository at the commit: no hardlinks, no alternates, no remote, no branches, no hooks. */
  private async clone(repository: RegisteredRepository, record: WorkCopyRecord, commit: string): Promise<void> {
    const destination = path.join(this.root, 'copies', record.copyId);
    if (record.directory !== destination || await exists(destination)) {
      throw new WorkCopyError('prepare_failed', 'The copy could not be prepared', record.copyId);
    }
    const copies = path.join(this.root, 'copies');
    try {
      await this.git([
        'clone', '--no-checkout', '--no-hardlinks', '--no-tags', '--template=', '--origin', 'origin',
        pathToFileURL(repository.sourceDirectory).href, destination,
      ], copies, { allowFile: true });
      await this.git([ 'cat-file', '-e', `${commit}^{commit}` ], destination);
      await this.git([ 'update-ref', 'refs/xpod/base', commit ], destination);
      await this.git([ '-c', 'advice.detachedHead=false', 'checkout', '--detach', '--force', commit ], destination);
      await this.git([ 'remote', 'remove', 'origin' ], destination);
      const branches = (await this.git([ 'for-each-ref', '--format=%(refname)', 'refs/heads', 'refs/remotes', 'refs/tags' ], destination)).split('\n').filter(Boolean);
      for (const ref of branches) await this.git([ 'update-ref', '-d', ref ], destination);
      await this.git([ 'config', '--local', 'core.hooksPath', '/dev/null' ], destination);
      // Reflogs from the clone name the source's own commits; only what the task does from here on belongs in them.
      await rm(path.join(destination, '.git', 'logs'), { recursive: true, force: true });
      if (await exists(path.join(destination, '.git', 'objects', 'info', 'alternates'))) throw new Error('alternates present');
    } catch (error) {
      logger.warn(`Work copy ${record.copyId} clone failed: ${String(error)}`);
      throw new WorkCopyError('prepare_failed', 'The copy could not be prepared', record.copyId);
    }
  }

  /**
   * Everything the owner could lose by deleting the copy: uncommitted and untracked files, commits after the
   * baseline (including ones only a reflog still names), stashes and any ref beyond it. Ignored files are
   * counted but never block.
   *
   * The task can write anything below the copy, so git never runs against the copy's own repository metadata.
   * It runs against a trusted git directory built outside the copy: our own config (so no filter, fsmonitor,
   * include, hook, pager or promisor can exist), nothing from `info/` or `index`, and only plain refs, HEAD
   * and reflogs copied as data. Objects are read through a read-only alternate, replace refs are disabled and
   * the index is rebuilt from HEAD, so assume-unchanged, skip-worktree, excludes and core.worktree have no
   * effect. Nothing here depends on listing dangerous settings.
   */
  private async inspectDirectory(directory: string, commit: string): Promise<WorkCopyInspection> {
    const holder = path.join(this.root, 'inspect', randomUUID());
    const gitDir = path.join(holder, 'git');
    try {
      await mkdir(gitDir, { recursive: true, mode: 0o700 });
      const sources = await buildTrustedGitDirectory(directory, gitDir, commit);
      const run = (args: string[], options: { maxBuffer?: number } = {}) =>
        this.trustedGit.run({ args, gitDir, workTree: directory, holder, ...options });
      const head = (await run([ 'rev-parse', '--verify', 'HEAD^{commit}' ])).trim();
      // For a submodule entry in the index, git starts another git inside that directory, which would read the
      // task's own config there. No such entry may reach the index; a copy with one is kept for the owner.
      const tree = await run([ 'ls-tree', '-r', '-z', head ], { maxBuffer: 512 * 1024 * 1024 });
      if (tree.split('\0').some(line => line.startsWith('160000 '))) checkFailed();
      await run([ 'read-tree', head ]);

      const status = (await run([
        'status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignored', '--ignore-submodules=all',
      ])).split('\0');
      const unsaved = new Set<UnsavedKind>();
      const changed: string[] = [];
      let ignoredCount = 0;
      for (let index = 0; index < status.length; index++) {
        const entry = status[index];
        if (!entry) continue;
        const code = entry.slice(0, 2);
        if (/[RC]/u.test(code)) index++;
        if (code === '!!') { ignoredCount++; continue; }
        unsaved.add(code === '??' ? 'untracked' : 'uncommitted');
        changed.push(entry.slice(3));
      }
      const outside = async (shas: string[]): Promise<boolean> => {
        for (let start = 0; start < shas.length; start += 100) {
          const count = Number((await run([ 'rev-list', '--count', ...shas.slice(start, start + 100), '--not', commit ])).trim());
          if (!Number.isSafeInteger(count)) throw new Error('unreadable commit count');
          if (count > 0) return true;
        }
        return false;
      };
      if (await outside([ head ])) unsaved.add('new_commits');
      const refs = (await run([ 'for-each-ref', '--format=%(refname) %(objectname) %(*objectname)' ])).split('\n').filter(Boolean);
      const refState: string[] = [];
      const tips: string[] = [];
      for (const line of refs) {
        const [ name, object, peeled ] = line.split(' ');
        if (name === 'refs/xpod/base') continue;
        refState.push(line);
        if (name !== 'refs/stash') tips.push(peeled || object);
      }
      const stash = refState.some(line => line.startsWith('refs/stash '));
      if (stash) unsaved.add('stash');
      if (tips.length > 0 && await outside(tips)) unsaved.add('other_branches');
      if (sources.reflogShas.length > 0 && await outside(sources.reflogShas)) unsaved.add('reflog_commits');
      const content = await fingerprintFiles(directory, changed.sort());
      const fingerprint = createHash('sha256').update(JSON.stringify([ head, content, refState.sort(), sources.reflogShas.sort() ])).digest('hex');
      return { unsaved: [ ...unsaved ], ignoredCount, fingerprint };
    } finally {
      await this.removeTrash(holder).catch(error => logger.warn(`Work copy inspection cleanup failed: ${String(error)}`));
    }
  }
}

const MAX_FILE_BYTES = 64 * 1024 * 1024;
const MAX_TOTAL_BYTES = 1024 * 1024 * 1024;
const MAX_ENTRIES = 100_000;
const MAX_METADATA_FILES = 20_000;
/** A commit starts git's maintenance in the background. Its lock is an empty file, and stays when the task ends first. */
const MAINTENANCE_LOCK = 'maintenance.lock';
const SHA_PATTERN = /[0-9a-f]{40}(?:[0-9a-f]{24})?/gu;

function oneLine(text: string): string {
  return text.replace(/[\u0000-\u001f\u007f]+/gu, ' ').trim().slice(0, 200) || 'a task';
}

function checkFailed(): never {
  throw new Error('The work copy metadata cannot be trusted');
}

async function readRegular(file: string, maxBytes: number): Promise<Buffer> {
  const handle = await openFile(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > maxBytes) checkFailed();
    const buffer = Buffer.alloc(stat.size);
    const { bytesRead } = await handle.read(buffer, 0, stat.size, 0);
    return buffer.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
}

/** Copies ref or log files as plain data. A link, a special file or an oversized or excessive tree fails the check. */
async function copyPlainTree(from: string, to: string, maxFileBytes: number, budget: { files: number }, onFile?: (data: Buffer) => void): Promise<void> {
  const stat = await lstat(from).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  });
  if (!stat) return;
  if (!stat.isDirectory() || stat.isSymbolicLink()) checkFailed();
  await mkdir(to, { recursive: true, mode: 0o700 });
  for (const name of await readdir(from)) {
    const source = path.join(from, name);
    const entry = await lstat(source);
    if (entry.isSymbolicLink()) checkFailed();
    if (entry.isDirectory()) {
      await copyPlainTree(source, path.join(to, name), maxFileBytes, budget, onFile);
    } else if (entry.isFile()) {
      if (++budget.files > MAX_METADATA_FILES) checkFailed();
      const data = await readRegular(source, maxFileBytes);
      await writeFile(path.join(to, name), data, { mode: 0o600 });
      onFile?.(data);
    } else checkFailed();
  }
}

/** Builds the trusted git directory for one inspection and returns the commits its reflogs mention. */
async function buildTrustedGitDirectory(copy: string, gitDir: string, commit: string): Promise<{ reflogShas: string[] }> {
  const metadata = path.join(copy, '.git');
  const objects = path.join(metadata, 'objects');
  const stat = await lstat(metadata);
  if (!stat.isDirectory() || stat.isSymbolicLink()) checkFailed();
  // Object storage must be the copy's own: no link, no alternates, no entry that leaves it.
  const objectStat = await lstat(objects);
  if (!objectStat.isDirectory() || objectStat.isSymbolicLink() || await realpath(objects) !== objects) checkFailed();
  for (const name of await readdir(objects)) {
    const entry = await lstat(path.join(objects, name)).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT' && name === MAINTENANCE_LOCK) return undefined;
      throw error;
    });
    if (!entry || (name === MAINTENANCE_LOCK && entry.isFile())) continue;
    if (entry.isSymbolicLink() || !entry.isDirectory()) checkFailed();
  }
  for (const name of [ 'alternates', 'http-alternates' ]) {
    if (await lstat(path.join(objects, 'info', name)).then(() => true, () => false)) checkFailed();
  }
  for (const name of await readdir(path.join(objects, 'pack')).catch(() => [])) {
    if (!(await lstat(path.join(objects, 'pack', name))).isFile()) checkFailed();
  }
  const sha256 = commit.length === 64;
  await writeFile(path.join(gitDir, 'config'), [
    '[core]', `\trepositoryformatversion = ${sha256 ? 1 : 0}`, '\tbare = false', '\tfilemode = true',
    ...(sha256 ? [ '[extensions]', '\tobjectformat = sha256' ] : []), '',
  ].join('\n'), { mode: 0o600 });
  await mkdir(path.join(gitDir, 'objects', 'info'), { recursive: true });
  await writeFile(path.join(gitDir, 'objects', 'info', 'alternates'), `${objects}\n`, { mode: 0o600 });
  const head = (await readRegular(path.join(metadata, 'HEAD'), 4096)).toString('utf8');
  if (!/^(?:ref: refs\/[A-Za-z0-9._\/-]+|[0-9a-f]{40}(?:[0-9a-f]{24})?)\n?$/u.test(head)) checkFailed();
  await writeFile(path.join(gitDir, 'HEAD'), head, { mode: 0o600 });
  const budget = { files: 0 };
  await copyPlainTree(path.join(metadata, 'refs'), path.join(gitDir, 'refs'), 4096, budget);
  await mkdir(path.join(gitDir, 'refs'), { recursive: true });
  const packed = await readRegular(path.join(metadata, 'packed-refs'), 32 * 1024 * 1024).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  });
  if (packed) await writeFile(path.join(gitDir, 'packed-refs'), packed, { mode: 0o600 });
  const reflogShas = new Set<string>();
  await copyPlainTree(path.join(metadata, 'logs'), path.join(gitDir, 'logs'), 4 * 1024 * 1024, budget, data => {
    for (const line of data.toString('utf8').split('\n')) {
      for (const sha of line.slice(0, 130).match(SHA_PATTERN) ?? []) {
        if (!/^0+$/u.test(sha)) reflogShas.add(sha);
      }
    }
  });
  return { reflogShas: [ ...reflogShas ] };
}

/**
 * Hashes the content, mode and link target of every changed or untracked path, so a task cannot make a
 * different file look the same by restoring a timestamp. Anything too large to hash fails the check.
 */
async function fingerprintFiles(directory: string, paths: string[]): Promise<string[]> {
  const budget = { entries: 0, bytes: 0 };
  const result: string[] = [];
  const visit = async (relative: string): Promise<void> => {
    if (++budget.entries > MAX_ENTRIES) throw new Error('Too many changed files to check');
    const full = path.join(directory, relative);
    const stat = await lstat(full).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return undefined;
      throw error;
    });
    if (!stat) { result.push(`${relative}:deleted`); return; }
    if (stat.isSymbolicLink()) {
      result.push(`${relative}:link:${createHash('sha256').update(await readlink(full)).digest('hex')}`);
    } else if (stat.isDirectory()) {
      result.push(`${relative}:dir:${stat.mode & 0o777}`);
      for (const name of (await readdir(full)).sort()) await visit(path.join(relative, name));
    } else if (stat.isFile()) {
      if (stat.size > MAX_FILE_BYTES || (budget.bytes += stat.size) > MAX_TOTAL_BYTES) throw new Error('A changed file is too large to check');
      const hash = createHash('sha256');
      const handle = await openFile(full, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const chunk = Buffer.alloc(1024 * 1024);
        for (let position = 0; position < stat.size;) {
          const { bytesRead } = await handle.read(chunk, 0, chunk.length, position);
          if (bytesRead === 0) break;
          hash.update(chunk.subarray(0, bytesRead));
          position += bytesRead;
        }
      } finally {
        await handle.close();
      }
      result.push(`${relative}:file:${stat.mode & 0o777}:${hash.digest('hex')}`);
    } else {
      throw new Error('A changed path is not a regular file');
    }
  };
  for (const relative of paths) await visit(relative.replace(/\/$/u, ''));
  return result;
}

export function workCopyIdFor(taskId: string, key: string): string {
  return copyIdFor(taskId, key);
}

function copyIdFor(taskId: string, key: string): string {
  return `wc_${createHash('sha256').update(JSON.stringify([ taskId, key ])).digest('hex').slice(0, 32)}`;
}

function contains(parent: string, child: string): boolean {
  const relative = path.relative(parent, child);
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

async function exists(target: string): Promise<boolean> {
  return Boolean(await lstat(target).catch(() => undefined));
}

async function writeLedger(root: string, record: WorkCopyRecord): Promise<void> {
  await writePrivateDeviceFile(path.join(root, 'ledger', `${record.copyId}.json`), Buffer.from(JSON.stringify(clean(record)) + '\n'));
}

function clean<T extends object>(value: T): T {
  return Object.fromEntries(Object.entries(value).filter(([ , entry ]) => entry !== undefined)) as T;
}

function parseRecord(text: string, copyId: string): WorkCopyRecord {
  const value = JSON.parse(text) as Record<string, unknown>;
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(key => !(LEDGER_FIELDS as readonly string[]).includes(key)) ||
      value.schemaVersion !== 1 || value.copyId !== copyId || !((value.state as string) in TRANSITIONS) ||
      [ 'taskId', 'key', 'repository', 'baseline', 'directory' ].some(field => typeof value[field] !== 'string') ||
      [ 'createdAt', 'updatedAt', 'revision', 'reportedRevision' ].some(field => !Number.isSafeInteger(value[field]))) {
    throw new Error('Invalid work copy registration');
  }
  if (value.commit !== undefined && !COMMIT_PATTERN.test(String(value.commit))) throw new Error('Invalid work copy registration');
  if ((value.retentionDays !== undefined && !Number.isSafeInteger(value.retentionDays)) ||
      (value.reclaimLast !== undefined && typeof value.reclaimLast !== 'boolean')) throw new Error('Invalid work copy registration');
  return value as unknown as WorkCopyRecord;
}

/** A tree the task made read-only still has to be deletable. */
async function makeWritable(target: string): Promise<void> {
  const { chmod } = await import('node:fs/promises');
  const stat = await lstat(target).catch(() => undefined);
  if (!stat || stat.isSymbolicLink() || !stat.isDirectory()) return;
  await chmod(target, stat.mode | 0o700).catch(() => undefined);
  for (const name of await readdir(target).catch(() => [])) await makeWritable(path.join(target, name));
}

async function directorySize(target: string): Promise<number> {
  const stat = await lstat(target).catch(() => undefined);
  if (!stat) return 0;
  let total = (stat.blocks ?? 0) * 512 || stat.size;
  if (stat.isDirectory() && !stat.isSymbolicLink()) {
    for (const name of await readdir(target).catch(() => [])) total += await directorySize(path.join(target, name));
  }
  return total;
}
