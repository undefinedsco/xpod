import { createHash } from 'node:crypto';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { ConversationBusy, type Conversation, type ConversationId } from '@earendil-works/pi-durable';
import { getThreadIdFromRef, isBaseRelativeThreadResourceId, threadParentFromThreadId } from '../chatkit/types';
import type {
  LocalRunApprovalBinding, LocalRunCancellationBinding, LocalRunDispatch, LocalRunDispatchReceipt,
  LocalRunDispatchStore, LocalRunNativeSubmission,
} from './LocalRunDispatchStore';
import type {
  ApprovalFeed, ApprovalReceiptSink, LocalPendingApproval, ToolRecoveryDecision,
} from './PiDurableToolRecovery';
import type { LocalPendingToolRecovery, LocalWorkerMessageReceipt, PiDurableHarnessHost } from './PiDurableHarnessHost';
import { watchLocalPiRuns } from './reconcileLocalPiRuns';
import { runExecutionScopeKey, type RunProjectionScope } from './RunProjectionIdentity';
import type { RunProjectionOutbox } from './RunProjectionOutbox';
import { submitAcceptedLocalRuns, type LocalRunSubmissionRuntime } from './submitNextLocalRun';
import { generateRunResourceId, resolveDataResource } from './store';
import type { LocalThreadHistoryItem } from './LocalThreadHistoryImport';
import type { ScheduledLocalRunReceipt } from './ScheduledLocalRun';

interface ThreadTurnInput {
  thread: string;
  clientRequestId: string;
  body: string;
}

const INITIAL_PROJECTION_RETRY_MS = 1_000;
const MAX_PROJECTION_RETRY_MS = 30_000;
const DEFAULT_APPROVAL_INTERVAL_MS = 30_000;
const DEFAULT_CANCELLATION_INTERVAL_MS = 30_000;
const DEFAULT_WS_FALLBACK_INTERVAL_MS = 120_000;

export interface LocalPiNotificationHandle {
  close(): Promise<void>;
}

export interface LocalPiNotificationSource {
  connect(onWake: () => void): LocalPiNotificationHandle;
}

type ThreadEntries = Conversation['entries'];

interface LocalPiThreadRead {
  conversation: Conversation | undefined;
  readEntries?: (
    filter: Parameters<ThreadEntries>[0],
    limit: Parameters<ThreadEntries>[1],
    cursor: Parameters<ThreadEntries>[2],
  ) => ReturnType<ThreadEntries>;
}

/**
 * Pod approval decisions and receipts for one verified Run attempt.
 * The feed excludes already confirmed decisions. The sink preserves the first
 * receipt when Pi reports that it has already delivered the decision.
 */
export interface LocalRunApprovalSource {
  /** Publish an owner-facing approval idempotently, before reading any decision. */
  publishPending?(approval: LocalPendingApproval, signal: AbortSignal): Promise<void>;
  readonly feed: ApprovalFeed;
  readonly receipts: ApprovalReceiptSink;
}

/**
 * The Pod side of Run cancellation for one verified device scope.
 *
 * The source is program-owned for this owner/Pod/device and is not read from an
 * HTTP body. It receives only the exact admitted Run and attempt, never native
 * Pi conversation, submission or task identities. The returned boolean is the
 * one durable fact: `false`, `undefined`, an unavailable source or a rejected
 * read all mean the device must make no native cancellation for that Run.
 */
export type LocalRunCancellationSource = (
  run: Readonly<Pick<LocalRunCancellationBinding, 'runId' | 'attemptId'>>,
  signal: AbortSignal,
) => boolean | undefined | Promise<boolean | undefined>;

/** The only logging methods this device uses; installed callers supply a standard logger. */
export interface LocalPiRunDeviceLogger {
  warn(message: string): unknown;
  debug(message: string): unknown;
}

export interface LocalPiRunDeviceOptions {
  /** Both stores belong to the authenticated user, Pod and execution device. */
  dispatch: LocalRunDispatchStore;
  outbox: RunProjectionOutbox;
  /** Optional host logger; bare test callers run without one. */
  logger?: LocalPiRunDeviceLogger;
  /**
   * Resolve the Run's Pod approval access from its currently verified authority.
   * The resolver shares the device scope of `dispatch` and receives no native
   * conversation or submission identifiers.
   */
  resolveApprovals?(
    run: Readonly<Pick<LocalRunApprovalBinding, 'runId' | 'attemptId'>>,
    signal: AbortSignal,
  ): LocalRunApprovalSource | undefined | Promise<LocalRunApprovalSource | undefined>;
  /**
   * Read the durable cancellation authorization for one exact admitted Run
   * attempt. Like approvals, this is a program-owned source for this device
   * scope, and it receives no native identifiers.
   */
  resolveCancellation?: LocalRunCancellationSource;
  /** Periodic decided-approval reconciliation; zero disables the timer. */
  approvalIntervalMs?: number;
  /** Periodic authorized-cancellation reconciliation; zero disables the timer. */
  cancellationIntervalMs?: number;
  /** Optional multiplexed `/v1/notifications/ws` wakeup source; relaxes default timers to 120s. */
  notifications?: LocalPiNotificationSource;
  configureConversation?(conversation: Conversation, receipt: Readonly<LocalRunDispatchReceipt>): Promise<void>;
  /** Apply one projection with a currently authorized Pod context. False means there is no work. */
  syncNextProjection(signal: AbortSignal): Promise<boolean>;
}

/** Owns the local admission and Pod synchronization loops for a single Pi writer. */
export class LocalPiRunDevice {
  private readonly syncAbort = new AbortController();
  private observer?: NonNullable<Awaited<ReturnType<typeof watchLocalPiRuns>>>;
  private localTail?: Promise<void>;
  private localRecoveryRequested = false;
  private readonly admissionWaiters = new Map<string, Set<(binding: LocalRunNativeSubmission) => void>>();
  private syncing?: Promise<void>;
  private syncRequested = false;
  private projectionRetry?: ReturnType<typeof setTimeout>;
  private projectionRetryDelay = INITIAL_PROJECTION_RETRY_MS;
  private approvalTimer?: ReturnType<typeof setInterval>;
  private approvalTail?: Promise<void>;
  private approvalRequested = false;
  private cancellationTimer?: ReturnType<typeof setInterval>;
  private cancellationTail?: Promise<void>;
  private cancellationRequested = false;
  private notificationHandle?: LocalPiNotificationHandle;
  private closed = false;

  private constructor(
    private readonly host: PiDurableHarnessHost,
    private readonly options: LocalPiRunDeviceOptions,
  ) {}

  public static async start(host: PiDurableHarnessHost, options: LocalPiRunDeviceOptions): Promise<LocalPiRunDevice> {
    if (!host.isWriter) throw new Error('Local Run execution requires the Pi writer');
    const device = new LocalPiRunDevice(host, options);
    try {
      device.observer = await watchLocalPiRuns(
        options.dispatch, options.outbox, host, enteredWaitingInput => {
          device.requestSync();
          if (enteredWaitingInput) device.requestApprovalReconciliation();
        }, () => {
          if (device.observer && !device.closed && options.dispatch.nextAccepted()) device.requestLocalRecovery();
        },
      );
      await device.recoverLocal();
      if (options.notifications) {
        device.notificationHandle = options.notifications.connect(() => {
          if (device.closed) return;
          device.requestApprovalReconciliation();
          device.requestCancellationReconciliation();
        });
      }
      device.startApprovalPolling();
      device.startCancellationPolling();
      // Startup resynchronization is best effort: an offline Pod must not block
      // local admission or the writer from opening.
      device.requestApprovalReconciliation();
      device.requestCancellationReconciliation();
      return device;
    } catch (error) {
      await device.close().catch(() => undefined);
      throw error;
    }
  }

  /** Only an authenticated delivery entry may supply the caller's verified authority. */
  public accept(request: LocalRunDispatch, authority: Parameters<LocalRunDispatchStore['accept']>[1]): LocalRunDispatchReceipt {
    if (this.closed) throw new Error('Local Run execution device is closed');
    const runner = request.projection?.runner;
    if (typeof runner !== 'string' || !runner.startsWith('pi:')) {
      throw new Error('The local Pi execution device requires a Pi Run');
    }
    const receipt = this.options.dispatch.accept(request, authority);
    // The receipt reflects the local transaction. Pod and Pi availability do
    // not determine whether that transaction has already been acknowledged.
    this.requestLocalRecovery();
    return receipt;
  }

  /** The calling control plane must already have authorized this Run; inbox identity is (runId, deviceId, messageId). */
  public async acceptWorkerMessage(
    input: { runId: string; attemptId?: string; messageId: string; text: string },
    authority: RunProjectionScope,
  ): Promise<LocalWorkerMessageReceipt> {
    const binding = this.workerMessageBinding(input.runId, authority);
    if (!binding) return { status: 'closed' };
    const active = await this.host.isRunSubmissionActive(binding);
    return this.options.dispatch.acceptWorkerMessage({
      runId: input.runId,
      messageId: input.messageId,
      text: input.text,
      active,
    });
  }

  public async readWorkerMessageReceipt(
    input: { runId: string; attemptId?: string; messageId: string },
    authority: RunProjectionScope,
  ): Promise<LocalWorkerMessageReceipt> {
    if (this.closed) return { status: 'missing' };
    const admitted = this.options.dispatch.findProjection(input.runId, authority);
    if (!admitted?.seed.task) return { status: 'missing' };
    const native = this.options.dispatch.confirmedSubmission(admitted.receipt);
    const active = native
      ? await this.host.isRunSubmissionActive({ requestId: admitted.receipt.requestId, ...native })
      : false;
    return this.options.dispatch.readWorkerMessageReceipt({
      runId: input.runId,
      messageId: input.messageId,
      active,
    });
  }

  private workerMessageBinding(
    runId: string,
    authority: RunProjectionScope,
  ): LocalRunApprovalBinding | undefined {
    if (this.closed) return undefined;
    const admitted = this.options.dispatch.findProjection(runId, authority);
    if (!admitted?.seed.task) return undefined;
    const native = this.options.dispatch.confirmedSubmission(admitted.receipt);
    return native && {
      runId,
      attemptId: admitted.receipt.attemptId,
      requestId: admitted.receipt.requestId,
      ...native,
    };
  }

  public scheduledReceiptForScope(requestId: string, scope: RunProjectionScope): ScheduledLocalRunReceipt | undefined {
    if (this.closed) throw new Error('Local Pi execution device is closed');
    return this.options.dispatch.scheduledReceiptForScope(requestId, scope);
  }

  public recoverLocal(): Promise<void> {
    if (this.closed) return Promise.resolve();
    this.localRecoveryRequested = true;
    this.localTail ??= Promise.resolve().then(async () => {
      const runtime: LocalRunSubmissionRuntime = {
        mode: this.host.mode,
        resolveConversation: async receipt => {
          const existing = this.options.dispatch.continuationConversation(receipt);
          if (existing !== undefined) return (await this.host.conversation(existing as ConversationId)).id;
          const binding = this.options.dispatch.localConversationBinding(receipt);
          return (await this.host.conversationForLocalThread(binding)).id;
        },
        submit: async (id, draft, receipt) => {
          const conversationId = id as ConversationId;
          const existing = await this.host.findSubmission(conversationId, receipt.requestId);
          if (existing) return existing;
          if (this.options.configureConversation) {
            if (await this.host.isConversationBusy(conversationId)) throw new ConversationBusy(conversationId);
            await this.options.configureConversation(await this.host.conversation(conversationId), receipt);
          }
          return this.host.submit(conversationId, draft);
        },
      };
      while (this.localRecoveryRequested && !this.closed) {
        this.localRecoveryRequested = false;
        for await (const { receipt, binding } of submitAcceptedLocalRuns(this.options.dispatch, runtime, this.syncAbort.signal)) {
          for (const finish of this.admissionWaiters.get(receipt.requestId) ?? []) finish(binding);
          // A newly admitted submission may already have a durable stop
          // authorization. This is still post-admission: nothing is cancelled
          // before Pi commits the exact native submission.
          this.requestCancellationReconciliation();
        }
        // A graph change can arrive before its submission binding is committed.
        await this.observer?.reconcile();
      }
    }).finally(() => {
      this.localTail = undefined;
      if (this.localRecoveryRequested && !this.closed) this.requestLocalRecovery();
    });
    return this.localTail;
  }

  private requestLocalRecovery(): void {
    void this.recoverLocal().catch(() => {
      if (!this.closed) this.options.logger?.warn('Local Run submission remains pending');
    });
  }

  /**
   * The accepted local Pi Run and its exact confirmed native submission, or undefined when this
   * device has no such receipt. Only a `pi:pi` Run whose Pi submission Pi already acknowledged is
   * a candidate: a locally accepted Run without a confirmed submission is still being admitted.
   */
  public toolRecoveryBinding(
    runId: string,
    scope: RunProjectionScope,
  ): LocalRunApprovalBinding | undefined {
    if (this.closed) return undefined;
    // The dispatch store validates the scope key and Run id shape; an unknown Run is simply absent.
    const accepted = this.options.dispatch.findProjection(runId, scope);
    if (!accepted || accepted.seed.runner !== 'pi:pi') return undefined;
    const submission = this.options.dispatch.confirmedSubmission(accepted.receipt);
    if (!submission) return undefined;
    return {
      runId,
      requestId: accepted.receipt.requestId,
      attemptId: accepted.receipt.attemptId,
      conversationId: submission.conversationId,
      submissionId: submission.submissionId,
    };
  }

  /** List the live parked unverifiable tools of exactly this accepted Run; undefined when it is not local. */
  public async pendingToolRecoveries(
    runId: string,
    scope: RunProjectionScope,
    signal?: AbortSignal,
  ): Promise<readonly LocalPendingToolRecovery[] | undefined> {
    const binding = this.toolRecoveryBinding(runId, scope);
    return binding && this.host.pendingRunToolRecoveries(binding, signal);
  }

  /** Decide one parked operation by its opaque reference, never by a caller-supplied native id. */
  public async decideToolRecovery(
    runId: string,
    scope: RunProjectionScope,
    reference: string,
    decision: ToolRecoveryDecision,
  ): Promise<'delivered' | 'duplicate' | 'closed' | 'stale' | undefined> {
    const binding = this.toolRecoveryBinding(runId, scope);
    return binding && this.host.decideRunToolRecovery({ binding, reference, decision });
  }

  /** Distinguish a live reference from one this Run already closed or never exposed. */
  public async inspectToolRecovery(
    runId: string,
    scope: RunProjectionScope,
    reference: string,
  ): Promise<'live' | 'closed' | 'stale' | undefined> {
    const binding = this.toolRecoveryBinding(runId, scope);
    return binding && this.host.inspectRunToolRecovery(binding, reference);
  }

  /** A known Thread can have no transcript yet while its first input awaits admission. */
  public async readThread(thread: string, scope: RunProjectionScope): Promise<LocalPiThreadRead | undefined> {
    if (this.closed) throw new Error('Local Run execution device is closed');
    const binding = this.options.dispatch.localThreadBinding(thread, scope);
    if (!binding) return undefined;
    const conversation = await this.host.readLocalThread(binding);
    if (!conversation) return { conversation };
    return {
      conversation,
      readEntries: (filter, limit, cursor) => conversation.entries(filter, limit, cursor, BACKGROUND_CONTEXT),
    };
  }

  public async submitThreadTurn(input: ThreadTurnInput, scope: RunProjectionScope, signal?: AbortSignal) {
    signal?.throwIfAborted();
    const binding = this.options.dispatch.localThreadBinding(input.thread, scope);
    if (!binding) return undefined;
    const prepared = this.acceptThreadTurn(input, scope, binding);
    return this.waitForAcceptedTurn(prepared.receipt, signal);
  }

  /** Commit the first turn before publishing the new Thread to its Pod. */
  public startThread(input: ThreadTurnInput & { workspace: string; runner: string }, scope: RunProjectionScope) {
    assertNewThreadInPod(input.thread, scope);
    const { receipt, createdAt } = this.acceptThreadTurn(input, scope, input, true);
    return { createdAt, read: (signal?: AbortSignal) => this.waitForAcceptedTurn(receipt, signal) };
  }

  public async prepareThreadHistory(input: {
    thread: string;
    workspace: string;
    runner: string;
    selection?: { sourceThread: string; itemIds: readonly string[]; load(): Promise<readonly LocalThreadHistoryItem[]> };
  }, scope: RunProjectionScope): Promise<void> {
    assertNewThreadInPod(input.thread, scope);
    const accepted = this.options.dispatch.localThreadBinding(input.thread, scope);
    const binding = { scopeKey: runExecutionScopeKey(scope), thread: input.thread, workspace: input.workspace, runner: input.runner };
    const imported = await this.host.hasLocalThreadHistoryImport(binding, input.selection);
    if (accepted && input.selection && !imported) throw new Error('Import history before the first local turn');
    if (await this.host.reserveLocalThreadHistory(binding, input.selection) || !input.selection) return;
    const { sourceThread, itemIds, load } = input.selection;
    const snapshot = await load();
    if (JSON.stringify(snapshot.map(item => item.sourceItemId)) !== JSON.stringify(itemIds)) {
      throw new Error('Loaded history differs from the selected messages');
    }
    if (await this.host.hasLocalThreadHistoryImport(binding, input.selection)) return;
    await this.host.importLocalThreadHistory(binding, sourceThread, snapshot);
  }

  private acceptThreadTurn(
    input: ThreadTurnInput,
    scope: RunProjectionScope,
    binding: { workspace: string; runner: string },
    createThread?: true,
  ): { receipt: LocalRunDispatchReceipt; createdAt: number } {
    if (typeof input.clientRequestId !== 'string' || !input.clientRequestId.trim() ||
        input.clientRequestId.length > 256 || input.clientRequestId !== input.clientRequestId.trim()) {
      throw new Error('Continuing on the execution device requires a stable request ID');
    }
    const parent = threadParentFromThreadId(input.thread);
    if (!parent) throw new Error('Local Thread has no Run storage parent');
    const key = createHash('sha256').update(JSON.stringify([input.thread, input.clientRequestId])).digest('hex');
    const requestId = `chat-${key}`;
    const previous = this.options.dispatch.receiptForScope(requestId, scope);
    const previousSeed = previous && this.options.dispatch.requireProjection(previous.runId, scope).seed;
    const createdAt = previousSeed?.createdAt ?? Math.floor(Date.now() / 1000);
    const receipt = this.accept({
      requestId,
      runId: previous?.runId ?? generateRunResourceId({
        key: `run_${key}`, parentKind: parent.kind, parentKey: parent.key, createdAt,
      }),
      targetDeviceId: scope.deviceId,
      body: input.body,
      projection: { thread: input.thread, workspace: binding.workspace, runner: binding.runner, createdAt, createThread },
    }, scope);
    return { receipt, createdAt };
  }

  private async waitForAcceptedTurn(receipt: LocalRunDispatchReceipt, signal?: AbortSignal) {
    const waitSignal = signal ? AbortSignal.any([signal, this.syncAbort.signal]) : this.syncAbort.signal;
    waitSignal.throwIfAborted();
    await this.recoverLocal();
    waitSignal.throwIfAborted();
    const native = this.options.dispatch.confirmedSubmission(receipt) ??
      await this.waitForAdmission(receipt.requestId, waitSignal);
    return this.host.readLocalTurn({ ...native, requestId: receipt.requestId }, waitSignal);
  }

  private waitForAdmission(requestId: string, signal: AbortSignal): Promise<LocalRunNativeSubmission> {
    return new Promise((resolve, reject) => {
      const listeners = this.admissionWaiters.get(requestId) ?? new Set();
      const cleanup = () => {
        signal.removeEventListener('abort', abort);
        listeners.delete(finish);
        if (listeners.size === 0) this.admissionWaiters.delete(requestId);
      };
      const abort = () => {
        cleanup();
        reject(signal.reason);
      };
      const finish = (binding: LocalRunNativeSubmission) => {
        cleanup();
        resolve(binding);
      };
      listeners.add(finish);
      this.admissionWaiters.set(requestId, listeners);
      signal.addEventListener('abort', abort, { once: true });
    });
  }

  /** Retry from the confirmed cursor on startup, on a local change, or after reconnect. */
  public syncProjection(): Promise<void> {
    if (this.closed) return Promise.resolve();
    this.requestApprovalReconciliation();
    this.requestCancellationReconciliation();
    return this.syncRunProjection();
  }

  private syncRunProjection(): Promise<void> {
    if (this.closed) return Promise.resolve();
    clearTimeout(this.projectionRetry);
    this.projectionRetry = undefined;
    this.syncRequested = true;
    this.syncing ??= this.drainProjection().then(
      () => {
        if (this.projectionRetryDelay > INITIAL_PROJECTION_RETRY_MS) {
          this.requestApprovalReconciliation();
          this.requestCancellationReconciliation();
        }
        this.projectionRetryDelay = INITIAL_PROJECTION_RETRY_MS;
      },
      error => {
        this.scheduleProjectionRetry();
        throw error;
      },
    ).finally(() => { this.syncing = undefined; });
    return this.syncing;
  }

  /**
   * Retry decided approvals for every active local execution binding.
   *
   * This is the startup, reconnect and periodic entry point. The feed and the
   * receipt sink are program-owned for this device scope, and each pass uses
   * the persisted conversation and exact attempt of one accepted Run. A pass
   * that cannot reach the Pod keeps all pending approvals: nothing local is
   * cleared and no admission waits for it. Passes never overlap.
   */
  public reconcileApprovals(): Promise<void> {
    if (this.closed || !this.options.resolveApprovals) return Promise.resolve();
    this.approvalRequested = true;
    // One pass at a time. A request that arrives during a pass is consumed by
    // the running loop or by the follow-up scheduled when it settles.
    this.approvalTail ??= this.drainApprovals().finally(() => {
      this.approvalTail = undefined;
      if (this.approvalRequested && !this.closed) {
        this.requestApprovalReconciliation();
      }
    });
    return this.approvalTail;
  }

  /**
   * Reconcile durable cancellation authorization for every admitted native Run.
   *
   * This is the startup, reconnect and periodic entry point. Each pass asks the
   * program-owned source about the exact accepted Run attempt and only then
   * hands the exact persisted native submission to the writer. A source that is
   * unavailable, refuses the read, or reports no authorization makes no native
   * cancellation. Passes never overlap, and the drain reads the exact binding
   * again after the remote read so a submission that settles in flight is left
   * to Pi rather than aborted.
   */
  public reconcileCancellations(): Promise<void> {
    if (this.closed || !this.options.resolveCancellation) return Promise.resolve();
    this.cancellationRequested = true;
    this.cancellationTail ??= this.drainCancellations().finally(() => {
      this.cancellationTail = undefined;
      if (this.cancellationRequested && !this.closed) {
        this.requestCancellationReconciliation();
      }
    });
    return this.cancellationTail;
  }

  public async close(): Promise<void> {
    this.closed = true;
    clearTimeout(this.projectionRetry);
    if (this.approvalTimer) {
      clearInterval(this.approvalTimer);
      this.approvalTimer = undefined;
    }
    if (this.cancellationTimer) {
      clearInterval(this.cancellationTimer);
      this.cancellationTimer = undefined;
    }
    const notificationHandle = this.notificationHandle;
    this.notificationHandle = undefined;
    this.syncAbort.abort();
    try {
      await notificationHandle?.close().catch(() => undefined);
      await this.localTail?.catch(() => undefined);
      await this.observer?.stop();
    } finally {
      await this.syncing?.catch(() => undefined);
      await this.approvalTail?.catch(() => undefined);
      await this.cancellationTail?.catch(() => undefined);
    }
  }

  private startApprovalPolling(): void {
    if (!this.options.resolveApprovals) return;
    const defaultInterval = this.options.notifications ? DEFAULT_WS_FALLBACK_INTERVAL_MS : DEFAULT_APPROVAL_INTERVAL_MS;
    const interval = this.options.approvalIntervalMs ?? defaultInterval;
    if (!Number.isFinite(interval) || interval <= 0) return;
    this.approvalTimer = setInterval(() => {
      this.requestApprovalReconciliation();
    }, interval);
    this.approvalTimer.unref?.();
  }

  private startCancellationPolling(): void {
    if (!this.options.resolveCancellation) return;
    const defaultInterval = this.options.notifications ? DEFAULT_WS_FALLBACK_INTERVAL_MS : DEFAULT_CANCELLATION_INTERVAL_MS;
    const interval = this.options.cancellationIntervalMs ?? defaultInterval;
    if (!Number.isFinite(interval) || interval <= 0) return;
    this.cancellationTimer = setInterval(() => {
      this.requestCancellationReconciliation();
    }, interval);
    this.cancellationTimer.unref?.();
  }

  private async drainCancellations(): Promise<void> {
    while (this.cancellationRequested && !this.closed) {
      this.cancellationRequested = false;
      await this.reconcileCancellationBatch();
    }
  }

  private async reconcileCancellationBatch(): Promise<void> {
    const resolveCancellation = this.options.resolveCancellation;
    if (!resolveCancellation) return;
    const signal = this.syncAbort.signal;
    for (const binding of this.options.dispatch.pendingNativeCancellations()) {
      if (this.closed) return;
      try {
        // The source answers only for the exact Run and attempt it was asked
        // about. A false, missing or failed read makes no native cancellation.
        if (await resolveCancellation({ runId: binding.runId, attemptId: binding.attemptId }, signal) !== true) continue;
        signal.throwIfAborted();
        // The exact submission can settle while the Pod read is in flight, and
        // a neighboring turn may have started in the same conversation. Re-read
        // the durable binding and its native status on one Session line; a
        // settled, replaced or otherwise stale submission is never aborted.
        const current = this.options.dispatch.pendingNativeCancellations().find(candidate =>
          candidate.requestId === binding.requestId && candidate.attemptId === binding.attemptId &&
          candidate.conversationId === binding.conversationId && candidate.submissionId === binding.submissionId);
        if (!current) continue;
        const observation = await this.host.observeRunSubmission(current);
        signal.throwIfAborted();
        if (observation.status === 'completed' || observation.status === 'failed' ||
            observation.status === 'cancelled') continue;
        // `requested` means this exact turn was marked; `settled` means it
        // already ended, and `shared` means another input shares the generation
        // and Pi must not stop it. Both are safe replays after a lost receipt.
        await this.host.cancelRunSubmission(current);
      } catch {
        // An unavailable authorization, a lost Pod read or a submission that
        // settled mid-read makes no native cancellation. The next drain retries.
        if (!this.closed) this.options.logger?.debug('Authorized Run cancellation remains pending');
      }
    }
  }

  private requestCancellationReconciliation(): void {
    void this.reconcileCancellations().catch(() => {
      if (!this.closed) this.options.logger?.debug('Authorized Run cancellation remains pending');
    });
  }

  private async drainApprovals(): Promise<void> {
    while (this.approvalRequested && !this.closed) {
      this.approvalRequested = false;
      await this.reconcileApprovalBatch();
    }
  }

  private async reconcileApprovalBatch(): Promise<void> {
    const resolveApprovals = this.options.resolveApprovals;
    if (!resolveApprovals) return;
    const signal = this.syncAbort.signal;
    for (const binding of this.options.dispatch.pendingApprovalReconciliations()) {
      if (this.closed) return;
      try {
        const approvals = await resolveApprovals({ runId: binding.runId, attemptId: binding.attemptId }, signal);
        signal.throwIfAborted();
        if (!approvals) continue;
        // Persist the retry intent before the signal: a crash after the durable
        // signal but before the Pod receipt must still leave this attempt
        // visible after its terminal projection.
        this.options.dispatch.markApprovalReconciliationPending(binding.requestId, binding.attemptId);
        if (approvals.publishPending) {
          for (const pending of await this.host.pendingRunApprovals(binding, signal)) {
            signal.throwIfAborted();
            await approvals.publishPending(pending, signal);
          }
        }
        await this.host.redeliverApprovals({
          conversationId: binding.conversationId as ConversationId,
          attemptId: binding.attemptId,
          feed: approvals.feed,
          receipts: approvals.receipts,
          signal,
        });
        this.options.dispatch.clearApprovalReconciliation(binding.requestId, binding.attemptId);
      } catch {
        // Keep the retry marker if the Pod acknowledgement was interrupted.
        // The next pass can verify the durable decision as a duplicate.
        if (!this.closed) this.options.logger?.debug('Decided approvals remain pending');
      }
    }
  }

  private requestApprovalReconciliation(): void {
    void this.reconcileApprovals().catch(() => {
      if (!this.closed) this.options.logger?.debug('Decided approvals remain pending');
    });
  }

  private requestSync(): void {
    if (this.projectionRetry) return;
    void this.syncRunProjection().catch(() => this.options.logger?.debug('Local Run projection is waiting for Pod synchronization'));
  }

  private scheduleProjectionRetry(): void {
    if (this.closed || this.projectionRetry) return;
    this.projectionRetry = setTimeout(() => {
      this.projectionRetry = undefined;
      this.requestSync();
    }, this.projectionRetryDelay);
    this.projectionRetry.unref();
    this.projectionRetryDelay = Math.min(this.projectionRetryDelay * 2, MAX_PROJECTION_RETRY_MS);
  }

  private async drainProjection(): Promise<void> {
    while (this.syncRequested && !this.closed) {
      this.syncRequested = false;
      while (!this.closed && await this.options.syncNextProjection(this.syncAbort.signal)) {
        // Each successful write or read-back confirms one durable item.
      }
    }
  }
}

function assertNewThreadInPod(thread: string, scope: RunProjectionScope): void {
  const relative = getThreadIdFromRef({ thread_id: thread });
  if (!isBaseRelativeThreadResourceId(relative) || resolveDataResource(scope.podIri, relative) !== thread ||
      threadParentFromThreadId(relative)?.kind !== 'chat') {
    throw new Error('New local Thread must belong to the execution Pod');
  }
}
