import { validateRunModelReceipt, type RunModelReceipt } from './RunModelReceipt';
import { NativeLoginOwnerReviewRequiredError } from './NativeLoginSession';
import { chmod, lstat, mkdir, open as openFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { getLoggerFor } from 'global-logger-factory';
import { getSqliteRuntime, type SqliteDatabase } from '../../storage/SqliteRuntime';
import type { StoreContext } from '../chatkit/store';
import { createAgentPermissionBridge } from './AgentPermissionBridge';
import { createAgentSignIn } from './AgentSignInBridge';
import { ApprovalDetailStore } from './ApprovalDetailStore';
import type { ApprovalJudge } from './ApprovalJudge';
import type { ApprovalDetail } from './ApprovalRequestDetail';
import type { AgentRuntimeRegistry } from './AgentRuntimeRegistry';
import { parseRunnerReference, usesXpodModels, type AcpConcurrencySnapshot, type AcpRunnerType,
  type AgentRuntimeFailureReason, type ParsedRunnerSelection } from './AgentRuntimeTypes';
import { LocalRunDispatchStore, type LocalRunDispatch, type LocalRunDispatchReceipt, type LocalRunProjectionSeed,
  type PendingLocalRunDispatch } from './LocalRunDispatchStore';
import type { NativeLoginSession } from './NativeLoginSession';
import { LocalStorageLock } from './PiDurableStorageLock';
import { fingerprintWorkspace, localWorkspaceDirectory } from './WorkspaceFingerprint';
import { sharedRunActivity, type RunActivityRegistry } from './RunActivityRegistry';
import { RunProjectionOutbox, type RunProjectionScope } from './RunProjectionOutbox';
import type { RunApprovalSource } from './RunApprovalDelivery';
import type { OpenRunModelAccess } from './RunModelAccess';
import { resolveDataResource, type RunRecordData } from './store';
import type { ScheduledLocalRunReceipt } from './ScheduledLocalRun';
import { dropAbandonedSuperAgentControl } from './SuperAgentControlAccess';
import { formatAcpSuperAgentPrompt, type OpenSuperAgentControl } from './SuperAgentControlContext';
import { isReadOnlySwarmRole, isSwarmWorkerRole, type SwarmWorkerRole } from './SwarmTierPolicy';

/** Non-secret worker execution preferences extracted from a Task's metadata. */
export interface AcpWorkerTaskPolicy {
  readonly model?: string;
  readonly modelTier?: string;
  readonly swarmRole?: SwarmWorkerRole;
  readonly ownedPaths?: readonly string[];
}

export function extractAcpWorkerTaskPolicy(metadata: Record<string, unknown> | undefined): AcpWorkerTaskPolicy | undefined {
  if (!metadata) return undefined;
  const model = typeof metadata.model === 'string' && metadata.model.trim().length > 0 ? metadata.model.trim() : undefined;
  const modelTier = typeof metadata.modelTier === 'string' && metadata.modelTier.trim().length > 0 ? metadata.modelTier.trim() : undefined;
  const swarmRole = isSwarmWorkerRole(metadata.swarmRole) ? metadata.swarmRole : undefined;
  const rawOwned = Array.isArray(metadata.ownedPaths)
    ? metadata.ownedPaths
    : typeof metadata.ownedPaths === 'string' ? [ metadata.ownedPaths ] : [];
  const ownedPaths = rawOwned.filter((entry): entry is string => typeof entry === 'string' && entry.trim().length > 0).map(entry => entry.trim());
  if (!model && !modelTier && !swarmRole && ownedPaths.length === 0) return undefined;
  return {
    ...(model ? { model } : {}),
    ...(modelTier ? { modelTier } : {}),
    ...(swarmRole ? { swarmRole } : {}),
    ...(ownedPaths.length > 0 ? { ownedPaths } : {}),
  };
}

/** Only an upper bound; the request that is waited for ends earlier by itself. */
const SIGN_IN_WAIT_MS = 60 * 60_000;

export interface LocalAcpRunDeviceOptions {
  storageDir: string;
  scope: RunProjectionScope;
  registry: Pick<AgentRuntimeRegistry, 'start' | 'hasProbedRuntime'> & Partial<Pick<AgentRuntimeRegistry, 'hasRestorableRuntime'>>;
  resolveContext(signal: AbortSignal): Promise<StoreContext | undefined>;
  verifyExecution?(workspace: string, executor: AcpRunnerType, signal: AbortSignal): Promise<boolean>;
  hasNativeSession?(input: {
    workspace: string; executor: AcpRunnerType; threadId: string; runId: string; attemptId: string; signal: AbortSignal;
  }): Promise<boolean>;
  /** The named account a workspace signs in with. Undefined for the default account. */
  loginAccount?(input: {
    workspace: string; executor: AcpRunnerType; threadId: string; runId: string; attemptId: string; signal: AbortSignal;
  }): Promise<string | undefined>;
  /** Starts the official login of an executor that lost its sign-in. */
  openLogin?(input: {
    workspace: string; executor: AcpRunnerType; threadId: string; runId: string; attemptId: string; signal: AbortSignal;
  }): Promise<NativeLoginSession | undefined>;
  syncNextProjection(outbox: RunProjectionOutbox, dispatch: LocalRunDispatchStore, signal: AbortSignal): Promise<boolean>;
  resolveCancellation?(run: LocalRunDispatchReceipt, signal: AbortSignal): Promise<boolean>;
  resolveApprovals?(run: Pick<LocalRunDispatchReceipt, 'runId' | 'attemptId'>, signal: AbortSignal): Promise<RunApprovalSource | undefined>;
  /** The owner's assistant, which decides requests of a Worker the owner leaves to it. */
  approvalJudge?: ApprovalJudge;
  /** Progress ledger read by the watchdog. Defaults to the process-wide one. */
  activity?: RunActivityRegistry;
  /** Opens this Run's control relay when its Task is a SuperAgent. Workers resolve to nothing. */
  resolveSuperAgentControl?(input: {
    runId: string;
    taskId?: string;
    threadId: string;
    workspace: string;
    scope: RunProjectionScope;
    context: StoreContext;
    storageDir: string;
    resolveContext(signal: AbortSignal): Promise<StoreContext | undefined>;
    signal: AbortSignal;
  }): Promise<OpenSuperAgentControl | undefined>;
  /** Opens this Run's model relay for executors that use the owner's Xpod models. */
  openModelAccess?(input: {
    runId: string;
    taskId?: string;
    threadId: string;
    scope: RunProjectionScope;
    resolveContext(signal: AbortSignal): Promise<StoreContext | undefined>;
    signal: AbortSignal;
  }): Promise<OpenRunModelAccess | undefined>;
  /** Resolves non-secret worker policy (`model`, `modelTier`, `swarmRole`, `ownedPaths`) from the Task. */
  resolveTaskPolicy?(input: {
    taskId: string;
    context: StoreContext;
    signal: AbortSignal;
  }): Promise<AcpWorkerTaskPolicy | undefined>;
  /** Live override for the maximum number of active (non-waiting) ACP turns per device scope. */
  resolveMaxConcurrentRuns?: () => number;
}

interface ActiveAcpRun {
  receipt: LocalRunDispatchReceipt;
  workspace: string;
  executor: AcpRunnerType;
  readOnly: boolean;
  waitingInput: boolean;
  controller: AbortController;
  stopped: boolean;
  cancellation?: Promise<void>;
  cancellationAbort?: AbortController;
}

const INITIAL_CANCELLATION_WAIT_MS = 1_000;
const CANCELLATION_READ_TIMEOUT_MS = 10_000;

export const MIN_CONCURRENT_ACP_RUNS = 1;
export const MAX_CONCURRENT_ACP_RUNS_LIMIT = 64;

/** Adaptive default based on host CPU parallelism, bounded to [16, 64]. */
export function resolveDefaultMaxConcurrentAcpRuns(): number {
  const parallelism = typeof os.availableParallelism === 'function'
    ? os.availableParallelism()
    : os.cpus().length;
  return Math.max(16, Math.min(MAX_CONCURRENT_ACP_RUNS_LIMIT, parallelism * 2));
}

/** Validate a user-configured concurrency limit. Returns `undefined` when invalid. */
export function normalizeMaxConcurrentAcpRuns(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isInteger(value)) return undefined;
  if (value < MIN_CONCURRENT_ACP_RUNS || value > MAX_CONCURRENT_ACP_RUNS_LIMIT) return undefined;
  return value;
}

/**
 * Native turns run side by side up to the active device limit (adaptive default
 * via `resolveDefaultMaxConcurrentAcpRuns()`, live-adjustable via
 * `setMaxConcurrentRuns` / `resolveMaxConcurrentRuns`). Turns paused in
 * `waiting_input` do not consume an execution slot, subject to a generous total
 * live-process safety cap.
 *
 * Workspace locking: mutating-vs-mutating turns on the same workspace are
 * serialized in acceptance order so two writers never clobber one directory.
 * Read-only Swarm roles (`scout` / `verifier`) run concurrently on the same
 * workspace without blocking each other or waiting on/blocking a mutating turn.
 *
 * The accepted workspace IRI is the workspace identity. Execution only starts
 * for the exact IRI of an approved workspace, and approvals of different IRIs
 * cannot overlap on disk, so two IRIs never name one directory here.
 */
export const MAX_CONCURRENT_ACP_RUNS = resolveDefaultMaxConcurrentAcpRuns();

type AcceptedAcpRun = NonNullable<ReturnType<LocalRunDispatchStore['nextAcceptedAcp']>>;
type AcpRunnerReference = ParsedRunnerSelection & { protocol: 'acp'; type: AcpRunnerType };

/** Executes only durably accepted native ACP turns and publishes metadata through the device outbox. */
export class LocalAcpRunDevice {
  private readonly logger = getLoggerFor(this);
  private readonly controller = new AbortController();
  private readonly dispatch: LocalRunDispatchStore;
  private readonly outbox: RunProjectionOutbox;
  private readonly approvalDetails: ApprovalDetailStore;
  private readonly timer: ReturnType<typeof setInterval>;
  private drain?: Promise<void>;
  private drainRequested = false;
  private syncing?: Promise<void>;
  private checkingAuthority?: Promise<void>;
  /** Launched turns keyed by runId; mutating turns serialize per workspace while read-only roles run concurrently. */
  private readonly active = new Map<string, ActiveAcpRun>();
  private readonly running = new Set<Promise<void>>();
  /** The sign-in the owner is being asked for now, by executor; its login serves every workspace. */
  private readonly signIns = new Map<string, Promise<boolean>>();
  private customMaxConcurrentRuns?: number;
  private closing?: Promise<void>;

  private constructor(private readonly options: LocalAcpRunDeviceOptions, private readonly db: SqliteDatabase,
    private readonly lock: LocalStorageLock) {
    this.dispatch = new LocalRunDispatchStore(db, options.scope);
    this.outbox = new RunProjectionOutbox(db, options.scope);
    this.approvalDetails = new ApprovalDetailStore(db);
    // No request of an earlier process is still open.
    this.approvalDetails.clear();
    for (const attempt of this.dispatch.unfinishedAcp()) this.finish(attempt, 'failed');
    this.timer = setInterval(() => this.kick(), 2_000);
    this.timer.unref?.();
    this.kick();
  }

  static async open(options: LocalAcpRunDeviceOptions): Promise<LocalAcpRunDevice> {
    if (!path.isAbsolute(options.storageDir)) throw new Error('ACP storage must be an absolute device-owned directory');
    await mkdir(options.storageDir, { recursive: true, mode: 0o700 });
    const directory = await lstat(options.storageDir);
    if (!directory.isDirectory() || (directory.mode & 0o077) !== 0) throw new Error('ACP storage directory must be private');
    const lock = await LocalStorageLock.acquire(options.storageDir);
    let db: SqliteDatabase | undefined;
    try {
      // No Run of this storage is live before the lock was ours.
      await dropAbandonedSuperAgentControl(options.storageDir);
      const file = path.join(options.storageDir, 'device.sqlite');
      // Owner-only before SQLite writes anything; its journal files take the same mode.
      await (await openFile(file, 'a', 0o600)).close();
      await chmod(file, 0o600);
      db = getSqliteRuntime().openDatabase(file);
      return new LocalAcpRunDevice(options, db, lock);
    } catch (error) {
      try { db?.close(); } finally { await lock.release(); }
      throw error;
    }
  }

  public accept(request: LocalRunDispatch, authority: RunProjectionScope): LocalRunDispatchReceipt {
    if (this.controller.signal.aborted) throw new Error('ACP execution device is closed');
    const runner = parseRunnerReference(request.projection?.runner);
    if (!runner || runner.protocol !== 'acp' || runner.type === 'pi') throw new Error('ACP execution requires an ACP Run');
    if (!this.dispatch.receiptForScope(request.requestId, authority) && !this.options.registry.hasProbedRuntime(runner.type)) {
      throw new Error('The requested native ACP executor is unavailable');
    }
    const receipt = this.dispatch.accept(request, authority);
    this.kick();
    return receipt;
  }

  /** A retry may read its exact committed receipt after the executor was disabled. */
  public async acceptAuthorized(request: LocalRunDispatch, authority: RunProjectionScope): Promise<LocalRunDispatchReceipt> {
    if (this.dispatch.receiptForScope(request.requestId, authority)) return this.accept(request, authority);
    const verify = this.options.verifyExecution;
    const runner = parseRunnerReference(request.projection?.runner);
    const signal = this.controller.signal;
    const { workspace, continueFrom } = request.projection;
    if (runner?.protocol !== 'acp' || runner.type === 'pi' || (verify && !await verify(workspace, runner.type, signal))) {
      throw new Error('Native ACP execution authority is unavailable');
    }
    if (continueFrom) await this.verifyContinuation(request.projection, runner.type, signal);
    return this.accept(request, authority);
  }

  public async checkContinuation(input: PendingLocalRunDispatch, authority: RunProjectionScope): Promise<void> {
    const signal = this.controller.signal;
    signal.throwIfAborted();
    if (input.targetDeviceId !== this.options.scope.deviceId) throw new Error('Original device is unavailable');
    const receipt = this.dispatch.receiptForScope(input.requestId, authority);
    if (receipt) {
      const { seed } = this.dispatch.requireProjection(receipt.runId, authority);
      if (receipt.runId === input.runId && JSON.stringify(seed) === JSON.stringify(input.projection)) return;
      throw new Error('Run continuation does not match the committed receipt');
    }
    const runner = parseRunnerReference(input.projection.runner);
    if (runner?.protocol !== 'acp' || runner.type === 'pi' || (this.options.verifyExecution &&
        !await this.options.verifyExecution(input.projection.workspace, runner.type, signal))) {
      throw new Error('Native ACP execution authority is unavailable');
    }
    await this.verifyContinuation(input.projection, runner.type, signal);
  }

  private async verifyContinuation(seed: LocalRunProjectionSeed, executor: AcpRunnerType, signal: AbortSignal): Promise<void> {
    const predecessor = this.dispatch.requireAcpPredecessor(seed);
    if (!this.options.registry.hasRestorableRuntime?.(executor) || !await this.options.hasNativeSession?.({
      workspace: seed.workspace, executor, threadId: seed.thread, runId: predecessor.runId, attemptId: predecessor.attemptId, signal,
    })) throw new Error('The recorded native ACP session is unavailable');
    signal.throwIfAborted();
  }

  public findNativeHistoryBinding(runId: string, scope: RunProjectionScope) {
    if (this.controller.signal.aborted) throw new Error('Native ACP execution device is closed');
    const accepted = this.dispatch.findProjection(runId, scope);
    if (!accepted) return undefined;
    const { seed, receipt } = accepted;
    const runner = parseRunnerReference(seed.runner);
    if (runner?.protocol !== 'acp' || runner.type === 'pi') return undefined;
    return { scope, workspace: seed.workspace, executor: runner.type, threadId: seed.thread,
      runId: receipt.runId, attemptId: receipt.attemptId };
  }

  /**
   * The typed cause of this accepted Run attempt's terminal failure, if any.
   *
   * Only this device's exact accepted attempt can answer; a missing, foreign or
   * unfinished Run has no reason.
   */
  public failureReasonFor(runId: string, scope: RunProjectionScope): AgentRuntimeFailureReason | undefined {
    if (this.controller.signal.aborted) throw new Error('Native ACP execution device is closed');
    return this.dispatch.acpFailureReason(runId, scope);
  }

  /**
   * The private detail of one open approval request of this device's exact
   * accepted Run. A foreign, missing, decided or expired request has none.
   */
  public readApprovalDetail(runId: string, approvalId: string, scope: RunProjectionScope): ApprovalDetail | undefined {
    if (this.controller.signal.aborted) throw new Error('Native ACP execution device is closed');
    if (!this.dispatch.findProjection(runId, scope)) return undefined;
    return this.approvalDetails.read(runId, approvalId);
  }

  public scheduledReceiptForScope(requestId: string, scope: RunProjectionScope): ScheduledLocalRunReceipt | undefined {
    if (this.controller.signal.aborted) throw new Error('Native ACP execution device is closed');
    return this.dispatch.scheduledReceiptForScope(requestId, scope);
  }

  public hasAcceptedTask(task: string, scope: RunProjectionScope): boolean {
    if (this.controller.signal.aborted) throw new Error('Native ACP execution device is closed');
    return this.dispatch.hasAcceptedTask(task, scope);
  }

  public setMaxConcurrentRuns(limit: number | null): void {
    if (limit === null) {
      this.customMaxConcurrentRuns = undefined;
    } else {
      const normalized = normalizeMaxConcurrentAcpRuns(limit);
      if (normalized === undefined) {
        throw new Error(`maxConcurrentRuns must be an integer between ${MIN_CONCURRENT_ACP_RUNS} and ${MAX_CONCURRENT_ACP_RUNS_LIMIT}`);
      }
      this.customMaxConcurrentRuns = normalized;
    }
    this.kick();
  }

  public concurrencySnapshot(): AcpConcurrencySnapshot {
    const limit = this.resolveEffectiveLimit();
    const defaultLimit = resolveDefaultMaxConcurrentAcpRuns();
    const { running, waitingInput } = this.activeCounts();
    return {
      limit,
      defaultLimit,
      mode: this.customMaxConcurrentRuns !== undefined ? 'custom' : 'auto',
      min: MIN_CONCURRENT_ACP_RUNS,
      max: MAX_CONCURRENT_ACP_RUNS_LIMIT,
      running,
      waitingInput,
      available: Math.max(0, limit - running),
    };
  }

  public activeCounts(): { running: number; waitingInput: number } {
    let running = 0;
    let waitingInput = 0;
    for (const active of this.active.values()) {
      if (active.waitingInput) waitingInput += 1;
      else running += 1;
    }
    return { running, waitingInput };
  }

  private resolveEffectiveLimit(): number {
    if (this.customMaxConcurrentRuns !== undefined) return this.customMaxConcurrentRuns;
    const fromOption = normalizeMaxConcurrentAcpRuns(this.options.resolveMaxConcurrentRuns?.());
    return fromOption ?? resolveDefaultMaxConcurrentAcpRuns();
  }

  private hasMutatingOnWorkspace(workspace: string): boolean {
    for (const active of this.active.values()) {
      if (active.workspace === workspace && !active.readOnly) return true;
    }
    return false;
  }

  public close(): Promise<void> {
    return this.closing ??= this.shutdown();
  }

  private async shutdown(): Promise<void> {
    const active = [...this.active.values()];
    this.controller.abort();
    for (const run of active) run.controller.abort();
    clearInterval(this.timer);
    try {
      await Promise.allSettled([this.drain, this.syncing, this.checkingAuthority, ...this.running,
        ...active.map(run => run.cancellation)]);
      this.db.close();
    } finally {
      await this.lock.release();
    }
  }

  private kick(): void {
    if (this.controller.signal.aborted) return;
    this.drainRequested = true;
    this.drain ??= this.drainAccepted().catch(() => {
      if (!this.controller.signal.aborted) this.logger.warn('Native ACP execution is awaiting recovery');
    }).finally(() => {
      this.drain = undefined;
      if (this.drainRequested) this.kick();
    });
    this.syncing ??= this.project().catch(() => {
      if (!this.controller.signal.aborted) this.logger.warn('Native ACP Run projection is awaiting authorized Pod access');
    }).finally(() => { this.syncing = undefined; });
    for (const active of this.active.values()) void this.checkActiveCancellation(active);
    this.checkingAuthority ??= this.checkActiveAuthority().catch(() => {
      if (!this.controller.signal.aborted) this.logger.warn('Native ACP execution authority could not be checked');
    }).finally(() => { this.checkingAuthority = undefined; });
  }

  private async project(): Promise<void> {
    const signal = this.controller.signal;
    while (!signal.aborted && await this.options.syncNextProjection(this.outbox, this.dispatch, signal)) { /* ordered outbox */ }
  }

  private async checkActiveCancellation(active: ActiveAcpRun): Promise<void> {
    const resolve = this.options.resolveCancellation;
    if (!resolve || active.stopped || active.controller.signal.aborted) return;
    if (active.cancellation) return active.cancellation;
    const controller = new AbortController();
    active.cancellationAbort = controller;
    const signal = AbortSignal.any([active.controller.signal, controller.signal]);
    return active.cancellation = (async () => {
      try {
        // Keep a single bounded read on the exact attempt. A delayed Stop
        // can still cancel that attempt while the executor is active.
        const stopped = await Promise.race([
          resolve(active.receipt, signal),
          delay(CANCELLATION_READ_TIMEOUT_MS, false, { signal, ref: false }),
        ]);
        if (stopped && !signal.aborted) this.stopActive(active);
      } catch {
        // The next poll can read the same attempt once the Pod is reachable.
      } finally {
        controller.abort();
      }
    })().finally(() => {
      active.cancellation = undefined;
      active.cancellationAbort = undefined;
    });
  }

  private async checkActiveAuthority(only?: ActiveAcpRun): Promise<void> {
    const verify = this.options.verifyExecution;
    if (!verify) return;
    await Promise.all((only ? [only] : [...this.active.values()]).map(async active => {
      if (active.stopped) return;
      if (!await verify(active.workspace, active.executor, this.controller.signal)) this.stopActive(active);
    }));
  }

  /** Turns that need the same login wait for one request. If that request ends unanswered, the next turn asks itself. */
  private async signInOnce(login: string, signIn: (signal: AbortSignal) => Promise<boolean>,
    setWaiting: (waiting: boolean) => void, signal: AbortSignal): Promise<boolean> {
    let waited = false;
    try {
      while (!signal.aborted) {
        const pending = this.signIns.get(login);
        if (!pending) {
          const own = signIn(signal).catch(error => {
            if (error instanceof NativeLoginOwnerReviewRequiredError) throw error;
            return false;
          }).finally(() => this.signIns.delete(login));
          this.signIns.set(login, own);
          return await own;
        }
        if (!waited) setWaiting(waited = true);
        const ended = new AbortController();
        const signedIn = await Promise.race([
          pending, delay(SIGN_IN_WAIT_MS, false, { signal: AbortSignal.any([ signal, ended.signal ]) }).catch(() => false),
        ]).finally(() => ended.abort());
        if (signedIn && !signal.aborted) return true;
      }
      return false;
    } finally {
      if (waited) setWaiting(false);
    }
  }

  private isActive(active: ActiveAcpRun): boolean {
    return this.active.get(active.receipt.runId) === active;
  }

  private stopActive(active: ActiveAcpRun): void {
    if (!this.isActive(active) || active.stopped || this.controller.signal.aborted) return;
    active.stopped = true;
    active.controller.abort();
  }

  private async drainAccepted(): Promise<void> {
    while (this.drainRequested && !this.controller.signal.aborted) {
      this.drainRequested = false;
      await this.executeAccepted();
    }
  }

  /**
   * Launch accepted turns in acceptance order while active (non-waiting) execution
   * slots are free and the total live-process safety cap has not been reached.
   * Mutating turns wait if another mutating turn is active on the same workspace;
   * read-only (`scout` / `verifier`) turns run concurrently on the same workspace
   * without blocking each other or mutating turns.
   */
  private async executeAccepted(): Promise<void> {
    const signal = this.controller.signal;
    let sequence = 0;
    while (!signal.aborted) {
      const limit = this.resolveEffectiveLimit();
      const safetyCap = Math.max(limit * 4, 64);
      const { running: activeRunning, waitingInput } = this.activeCounts();
      if (activeRunning >= limit || activeRunning + waitingInput >= safetyCap) return;
      const accepted = this.dispatch.nextAcceptedAcp(sequence);
      if (!accepted) return;
      sequence = accepted.sequence;
      const mutatingConflict = this.hasMutatingOnWorkspace(accepted.seed.workspace);
      if (mutatingConflict && (!accepted.seed.task || !this.options.resolveTaskPolicy)) continue;
      const runner = parseRunnerReference(accepted.seed.runner);
      if (!runner || runner.protocol !== 'acp' || runner.type === 'pi') throw new Error('Invalid accepted ACP executor');
      const context = await this.options.resolveContext(signal);
      if (!context || signal.aborted) return;
      if (!this.options.registry.hasProbedRuntime(runner.type) ||
          (this.options.verifyExecution && !await this.options.verifyExecution(accepted.seed.workspace, runner.type, signal))) continue;
      if (signal.aborted) return;
      const prefetchedTaskPolicy = accepted.seed.task && this.options.resolveTaskPolicy
        ? await this.options.resolveTaskPolicy({
            taskId: accepted.seed.task,
            context,
            signal,
          }).catch(() => undefined)
        : undefined;
      if (signal.aborted) return;
      const readOnly = isReadOnlySwarmRole(prefetchedTaskPolicy?.swarmRole);
      if (!readOnly && this.hasMutatingOnWorkspace(accepted.seed.workspace)) continue;
      // Re-check live slots after async probes so concurrent drains/updates stay bounded.
      const currentLimit = this.resolveEffectiveLimit();
      const currentSafetyCap = Math.max(currentLimit * 4, 64);
      const current = this.activeCounts();
      if (current.running >= currentLimit || current.running + current.waitingInput >= currentSafetyCap) return;
      const startedAt = Date.now() / 1_000;
      if (!this.dispatch.beginAcp(accepted, () => {
        this.outbox.reconcileNativeStatusInTransaction({ runId: accepted.runId, status: 'running', startedAt, updatedAt: startedAt });
      })) continue;

      const { requestId, runId, targetDeviceId, attemptId } = accepted;
      const active: ActiveAcpRun = {
        receipt: { requestId, runId, targetDeviceId, attemptId },
        workspace: accepted.seed.workspace,
        executor: runner.type,
        readOnly,
        waitingInput: false,
        controller: new AbortController(),
        stopped: false,
      };
      this.active.set(runId, active);
      const running: Promise<void> = this.executeTurn(accepted, active, runner as AcpRunnerReference, context, prefetchedTaskPolicy)
        .catch(() => {
          if (!signal.aborted) this.logger.warn('A native ACP turn ended without a terminal result');
        })
        .finally(() => {
          this.running.delete(running);
          this.kick();
        });
      this.running.add(running);
    }
  }

  /** Run one claimed turn to its terminal state. The claim is settled exactly once. */
  private async executeTurn(accepted: AcceptedAcpRun, active: ActiveAcpRun,
    runner: AcpRunnerReference, context: StoreContext, prefetchedTaskPolicy?: AcpWorkerTaskPolicy): Promise<void> {
    const signal = this.controller.signal;
    const { requestId, runId, attemptId } = accepted;
    let outcome: RunRecordData['status'] = 'failed';
    let modelReceipt: RunModelReceipt | undefined;
    let terminalFailureReason: AgentRuntimeFailureReason | undefined;
    let modelAccess: OpenRunModelAccess | undefined;
    let control: OpenSuperAgentControl | undefined;
    const activity = this.options.activity ?? sharedRunActivity;
    const directory = localWorkspaceDirectory(accepted.seed.workspace);
    activity.begin(runId, undefined, directory ? () => fingerprintWorkspace(directory) : undefined);
    try {
      if (!signal.aborted && this.options.resolveCancellation) {
        await Promise.race([
          this.checkActiveCancellation(active),
          delay(INITIAL_CANCELLATION_WAIT_MS, undefined, { signal: active.controller.signal, ref: false })
            .catch(() => undefined),
        ]);
      }
      if (!signal.aborted) await this.checkActiveAuthority(active);
      if (!signal.aborted && !active.stopped) {
        const { resolveApprovals, openLogin, loginAccount } = this.options;
        const approvals = resolveApprovals && {
          attemptId, target: resolveDataResource(this.options.scope.podIri, runId), deviceSignal: active.controller.signal,
          resolveSource: (approvalSignal: AbortSignal) => resolveApprovals({ runId, attemptId }, approvalSignal),
          setWaiting: (waiting: boolean) => {
            if (!this.isActive(active) || active.controller.signal.aborted) return;
            active.waitingInput = waiting;
            const status = waiting ? 'waiting_input' : 'running';
            this.outbox.reconcileNativeStatus({ runId, status, updatedAt: Date.now() / 1_000 });
            this.kick();
          },
        };
        const permissionBridge = approvals && createAgentPermissionBridge({
          ...approvals, detail: { runId, store: this.approvalDetails },
          ...(this.options.approvalJudge && { assistant: { judge: this.options.approvalJudge, goal: accepted.body } }),
        });
        const signIn = approvals && openLogin && (async (promptSignal?: AbortSignal) => {
          const signInSignal = AbortSignal.any([ active.controller.signal, ...(promptSignal ? [ promptSignal ] : []) ]);
          const login = { workspace: accepted.seed.workspace, executor: runner.type, threadId: accepted.seed.thread, runId, attemptId };
          const account = await loginAccount?.({ ...login, signal: signInSignal });
          return this.signInOnce(JSON.stringify([ runner.type, account ]), createAgentSignIn({
            ...approvals, executor: runner.type, account,
            openLogin: loginSignal => openLogin({ ...login, signal: loginSignal }),
          }), approvals.setWaiting, signInSignal);
        });
        control = await this.options.resolveSuperAgentControl?.({
          runId: accepted.runId, taskId: accepted.seed.task, threadId: accepted.seed.thread, workspace: accepted.seed.workspace,
          scope: this.options.scope, context, storageDir: this.options.storageDir,
          resolveContext: this.options.resolveContext, signal: active.controller.signal,
        });
        const superAgentControl = control?.binding;
        const taskPolicy = superAgentControl ? undefined : prefetchedTaskPolicy;
        if (usesXpodModels(runner.type)) {
          modelAccess = await this.options.openModelAccess?.({
            runId: accepted.runId, taskId: accepted.seed.task, threadId: accepted.seed.thread, scope: this.options.scope,
            resolveContext: this.options.resolveContext, signal: active.controller.signal,
          });
          if (!modelAccess) throw new Error('No Xpod model is available to this executor');
        }
        const prompt = formatAcpSuperAgentPrompt(
          accepted.body,
          superAgentControl,
          Boolean(accepted.seed.continueFrom),
        );
        let completed = false;
        let failed = false;
        let failureReason: AgentRuntimeFailureReason | undefined;
        for await (const event of this.options.registry.start({
          runId: accepted.runId, threadId: accepted.seed.thread, taskId: accepted.seed.task, prompt, conversation: [],
          config: {
            workspace: accepted.seed.workspace,
            runner,
            ...(superAgentControl ? { agentRole: 'superagent' } : {
              ...(taskPolicy?.model ? { model: taskPolicy.model } : {}),
              ...(taskPolicy?.modelTier ? { modelTier: taskPolicy.modelTier } : {}),
              ...(taskPolicy?.swarmRole ? { agentRole: 'worker', swarmRole: taskPolicy.swarmRole } : {}),
              ...(taskPolicy?.ownedPaths?.length ? { ownedPaths: taskPolicy.ownedPaths } : {}),
            }),
          },
          context, signal: active.controller.signal,
          localExecution: { scope: this.options.scope, requestId, attemptId,
            confirmTurnCompleted: observation => {
              if (!this.isActive(active) || active.controller.signal.aborted) return;
              if (observation) modelReceipt = validateRunModelReceipt({ ...observation, schemaVersion: 1,
                lifecycle: 'turn-completed', runId, attemptId, ...this.options.scope,
                workspace: accepted.seed.workspace, executor: runner.type,
                ...(accepted.seed.task ? { taskId: accepted.seed.task } : {}) });
              completed = true;
            },
            ...(superAgentControl ? { superAgentControl } : {}),
            ...(modelAccess && { modelAccess: { baseUrl: modelAccess.baseUrl, token: modelAccess.token, model: modelAccess.model } }),
            ...(accepted.seed.continueFrom && { requiresExistingSession: true }), ...(permissionBridge && { permissionBridge }),
            ...(signIn && { signIn }) },
        })) {
          if (event.type === 'activity') activity.recordOperation(runId, event.output);
          if (event.type === 'error') {
            failed = true;
            // Only the runtime's typed, allowlisted fact is retained; the
            // message itself is never persisted or inferred from.
            failureReason ??= event.failureReason;
          }
        }
        if (completed && !failed && !signal.aborted && !active.controller.signal.aborted) {
          outcome = 'completed';
          failureReason = undefined;
        }
        terminalFailureReason = failureReason;
      }
    } finally {
      active.cancellationAbort?.abort();
      activity.end(runId);
      await Promise.allSettled([ modelAccess?.close(), control?.close() ]);
      if (this.active.get(active.receipt.runId) === active) {
        this.active.delete(active.receipt.runId);
      }
      try {
        this.approvalDetails.deleteAttempt(attemptId);
      } catch {
        // The next device start removes every leftover.
      }
      const status = active.stopped ? 'cancelled' : outcome;
      // A cancelled or completed Run never carries a sign-in cause; only the
      // exact failed attempt keeps the reason observed during its turn.
      this.finish(accepted, status, status === 'failed' ? terminalFailureReason : undefined,
        status === 'completed' ? modelReceipt : undefined);
    }
  }

  private finish(receipt: LocalRunDispatchReceipt, status: RunRecordData['status'],
    failureReason?: AgentRuntimeFailureReason, modelReceipt?: RunModelReceipt): void {
    this.dispatch.finishAcp(receipt, () => {
      this.outbox.reconcileNativeStatusInTransaction({ runId: receipt.runId, status, updatedAt: Date.now() / 1_000,
        ...(modelReceipt ? { modelReceipt } : {}) });
    }, failureReason);
  }
}
