import {
  ApprovalGateDoc,
  ApprovalSignal,
  ToolRecoverySignal,
  toolRecoverySignalKey,
  applyDurableToolDefaults,
  type ApprovalGateRecord,
  type LocalPendingApproval,
  type ToolRecoveryDecision,
  type ApprovalDecision,
  type ApprovalFeed,
  type ApprovalReceiptSink,
} from './PiDurableToolRecovery';
import {
  Harness,
  LiveDoc,
  defineDoc,
  defineDocFamily,
  type Conversation,
  type ConversationId,
  type Cursor,
  type HarnessInspection,
  type HarnessSettings,
  type Registry,
  type Submission,
  type SubmissionDraft,
  type SubmissionRecord,
  type TaskGraph,
  type TaskId,
  type TaskInspection,
  type ToolRegistration,
  type Tx,
  type WatchCall,
} from '@earendil-works/pi-durable';
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node';
import { withAbortSignal } from '@earendil-works/chord/context';
import type { Models } from '@earendil-works/pi-ai';
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import type { LocalStorageLock } from './PiDurableStorageLock';
import { LocalPiRunDevice, type LocalPiRunDeviceOptions } from './LocalPiRunDevice';
import type { LocalRunApprovalBinding, LocalRunConversationBinding, LocalRunProjectionBinding, LocalWorkerMessageReceipt } from './LocalRunDispatchStore';
export type { LocalWorkerMessageReceipt };
import { LOCAL_HISTORY_ENTRY_KIND, validateLocalThreadHistory, type LocalThreadHistoryItem } from './LocalThreadHistoryImport';

type LocalThreadBinding = {
  conversationId?: number;
  workspace?: string;
  runner?: string;
  historySelection?: { sourceThread: string | null; itemIds: string[] };
  historyImport?: { sourceThread: string; itemIds: string[]; digest: string };
};

const LocalThreadConversationDoc = defineDocFamily({
  kind: 'xpod.piDurable.localThreadConversation',
  version: 1,
  scope: 'session',
  family: true,
  initial: (_seed: null): LocalThreadBinding => ({}),
  checkpointWhen: () => true,
});

function localThreadKey(binding: LocalRunConversationBinding): string {
  return createHash('sha256').update(JSON.stringify([binding.scopeKey, binding.thread])).digest('hex');
}

function sameHistorySelection(
  left: NonNullable<LocalThreadBinding['historySelection']>,
  right: { sourceThread: string | null; itemIds: readonly string[] },
): boolean {
  return left.sourceThread === right.sourceThread && left.itemIds.length === right.itemIds.length &&
    left.itemIds.every((id, index) => id === right.itemIds[index]);
}

function boundConversationId(
  stored: Readonly<LocalThreadBinding>,
  binding: LocalRunConversationBinding,
): ConversationId | undefined {
  if (stored.conversationId === undefined) return undefined;
  if (stored.workspace !== binding.workspace || stored.runner !== binding.runner) {
    throw new Error('Local thread belongs to another workspace or execution runtime');
  }
  return stored.conversationId as ConversationId;
}

/** A Pod-facing projection of one durable task graph revision. */
export interface PiDurableTaskProjection {
  /** Host-local monotonic revision; a duplicate revision is never delivered twice. */
  readonly revision: number;
  readonly conversationId: string;
  readonly status: 'running' | 'waiting_input' | 'approval_wait' | 'idle';
  readonly waitingTaskId?: string;
  readonly waitingReason?: 'approval' | 'tool_recovery';
  readonly tasks: readonly {
    readonly taskId: string;
    readonly kind: string;
    readonly status: string;
    readonly phase?: string;
    readonly abortRequested: boolean;
  }[];
}

export type PiDurableProjectionSink = (projection: PiDurableTaskProjection) => void | Promise<void>;

export interface PiDurableRunObservation {
  status: 'queued' | 'running' | 'waiting_input' | 'completed' | 'failed' | 'cancelled';
  startedAt?: number;
}

/** One parked unverifiable tool call that the owner may decide on. It carries no native identity. */
export interface LocalPendingToolRecovery {
  readonly reference: string;
  readonly status: 'live';
}

export type LocalToolRecoveryDecisionResult = 'delivered' | 'duplicate' | 'closed' | 'stale';

/**
 * The opaque reference for one parked tool attempt.
 *
 * It is a digest of the exact accepted Run attempt, native submission, conversation, task and
 * attempt, so it can be recomputed from committed local state without a global secret and cannot
 * be replayed against another Run. The digest is one-way; the reference exposes no native id.
 */
export function deriveToolRecoveryReference(input: {
  readonly runId: string;
  readonly attemptId: string;
  readonly submissionId: number;
  readonly conversationId: number;
  readonly taskId: string;
  readonly attempt: number;
}): string {
  if (!Number.isSafeInteger(input.attempt) || input.attempt < 1 ||
      !Number.isSafeInteger(input.submissionId) || input.submissionId < 1 ||
      !Number.isSafeInteger(input.conversationId) || input.conversationId < 1) {
    throw new Error('Invalid local tool recovery identity');
  }
  const digest = createHash('sha256').update(JSON.stringify([
    'xpod.local-pi.tool-recovery.v1',
    input.runId,
    input.attemptId,
    input.submissionId,
    input.conversationId,
    input.taskId,
    input.attempt,
  ])).digest('hex');
  return `tool_recovery_${digest.slice(0, 32)}`;
}

const TOOL_RECOVERY_REFERENCE = /^tool_recovery_[a-f0-9]{32}$/u;
const MAX_LOCAL_TOOL_RECOVERY_RECORDS = 256;

type ToolRecoveryObservation = {
  runId: string;
  attemptId: string;
  submissionId: number;
  conversationId: number;
  taskId: string;
  attempt: number;
  observedAt: number;
};

type ToolRecoveryDecisionRecord = {
  runId: string;
  attemptId: string;
  submissionId: number;
  action: ToolRecoveryDecision['action'];
  at: number;
  status: 'delivered' | 'closed';
};

type LocalToolRecoveryState = {
  observations: Record<string, ToolRecoveryObservation>;
  decisions: Record<string, ToolRecoveryDecisionRecord>;
};

/** A read/write view of the committed receipt that defaults a document created before a field existed. */
type ToolRecoveryDraft = {
  observations: Record<string, ToolRecoveryObservation>;
  decisions: Record<string, ToolRecoveryDecisionRecord>;
};

/**
 * Device-local receipt of the tool-recovery references this writer exposed and the decisions it
 * already made. It lets a later request distinguish a reference that is still live from one that
 * was closed, without ever signalling a second time. Nothing here is projected to the Pod.
 */
const LocalToolRecoveryDoc = defineDoc({
  kind: 'xpod.piDurable.localToolRecovery',
  version: 1,
  scope: 'session',
  initial: (): LocalToolRecoveryState => ({ observations: {}, decisions: {} }),
  checkpointWhen: () => true,
});

type ApprovalDeliveryResult =
  | { readonly status: 'delivered' | 'duplicate' }
  | { readonly status: 'closed'; readonly reason: 'expired' | 'ended' }
  | { readonly status: 'stale_attempt' | 'ambiguous_approval'; readonly boundAttemptId: string }
  | { readonly status: 'unknown_approval' | 'invalid_decision' };

/** Invocation context type of the SDK, without importing its internal package path. */
type HostContext = Parameters<typeof Harness.open>[2];
type StorageWriter = Pick<LocalStorageLock, 'release'>;

declare const __XPOD_PACKAGED_CAPABILITIES__: boolean;

export interface PiDurableHarnessHostOptions {
  /** Directory that owns `runtime.sqlite` and the single-writer lock. */
  readonly storageDir: string;
  /** Installed modules acquire the OS guard through the host's SQLite runtime. */
  readonly tryAcquireWriter?: (storageDir: string) => Promise<StorageWriter | undefined>;
  readonly models: Models | (() => Models);
  readonly registry: Registry<ToolRegistration>;
  readonly settings?: HarnessSettings;
  /** Installed as the `xpod.pi-durable.defaults` extension when given. */
  readonly tools?: readonly ToolRegistration[];
  /** The deployment binds verified local Run stores after the writer lock is acquired. */
  readonly localRunDevice?: () => LocalPiRunDeviceOptions;
}

export interface PiDurableOpenResult {
  readonly host: PiDurableHarnessHost;
  readonly mode: 'writer' | 'readonly';
  readonly localRuns?: LocalPiRunDevice;
  /**
   * Present in read-only mode when the writer published its advisory session
   * record. Display only: ownership is decided by the OS guard lock, never by
   * this PID.
   */
  readonly writerPid?: number;
}

/**
 * Local pi-durable host for one storage directory.
 *
 * Responsibilities from spec §3.3 that this class owns (pi-durable owns the
 * checkpoints themselves):
 *
 * - open real SQLite storage and reopen it after a restart;
 * - one writer per storage directory, enforced with an OS file lock; other
 *   processes open read-only;
 * - `resume()` after open, which is also the takeover path from a dead writer;
 * - stable `requestId` admission and lookup of an already-committed submission;
 * - approval delivery by signal, bound to the SDK's own conversation and park
 *   attempt records, with duplicate and ambiguity handling;
 * - `watch()` task-graph projection with a monotonic revision.
 *
 * It does not call a model by itself and does not write Pod resources directly;
 * the Pod projection and approval feed are injected by the caller. The model
 * accessor is only invoked by pi-durable when a submitted run actually executes.
 */
export class PiDurableHarnessHost {
  private localRuns?: LocalPiRunDevice;

  private constructor(
    readonly storageDir: string,
    readonly mode: 'writer' | 'readonly',
    private readonly harness: Harness,
    private readonly lock: StorageWriter | undefined,
    private readonly context: HostContext,
    private readonly viewPath?: string,
  ) {}

  static async open(
    options: PiDurableHarnessHostOptions,
    context: HostContext,
  ): Promise<PiDurableOpenResult> {
    await fs.mkdir(options.storageDir, { recursive: true });
    const databasePath = path.join(options.storageDir, 'runtime.sqlite');

    // The OS-backed guard is the sole ownership decision. A busy guard means a
    // live writer, not a stale record: this process only gets a read-only view.
    const acquireWriter = options.tryAcquireWriter ??
      (typeof __XPOD_PACKAGED_CAPABILITIES__ === 'undefined' || !__XPOD_PACKAGED_CAPABILITIES__
        ? (await import('./PiDurableStorageLock')).tryAcquirePiDurableWriter
        : undefined);
    if (!acquireWriter) throw new Error('Installed Pi Durable requires the host storage guard');
    const lock = await acquireWriter(options.storageDir);

    const mode = lock ? 'writer' : 'readonly';
    if (!lock && !(await exists(databasePath))) {
      // No guard is held here (mode is read-only), so there is nothing to release.
      throw new Error(`pi-durable storage has no runtime.sqlite yet: ${databasePath}`);
    }
    let viewPath: string | undefined;
    let storage: Awaited<ReturnType<typeof openNodeSqliteStorage>> | undefined;
    let harness: Harness | undefined;
    try {
      // pi-durable's SQLite storage always applies (idempotent) schema
      // migrations when opening, and SQLite refuses even an idempotent write on
      // a read-only handle. A viewer therefore opens a private snapshot and
      // never writes the owner's file; the owner keeps the single connection.
      viewPath = lock ? undefined : await snapshotDatabase(databasePath, options.storageDir);
      storage = await openNodeSqliteStorage(viewPath ?? databasePath);
      // Apply the same recovery policy to existing extensions and to the device tools.
      for (const extension of options.registry.snapshot().installed()) {
        if (!extension.tools?.length) continue;
        const tools = applyDurableToolDefaults(extension.tools);
        if (tools.some((tool, index) => tool !== extension.tools?.[index])) {
          options.registry.install({ ...extension, tools });
        }
      }
      if (options.tools?.length) {
        options.registry.install({
          name: 'xpod.pi-durable.defaults',
          tools: applyDurableToolDefaults(options.tools),
        });
      }
      harness = await Harness.open(storage, {
        models: options.models,
        registry: options.registry,
        settings: () => options.settings,
        readOnly: mode === 'readonly',
      }, context);
    } catch (error) {
      // A failed open must not leak the guard or the snapshot: release the OS
      // lock and close the storage before reporting the failure.
      await harness?.close(context).catch(() => undefined);
      await storage?.close(context).catch(() => undefined);
      await lock?.release();
      if (viewPath) {
        await fs.rm(viewPath, { force: true }).catch(() => undefined);
      }
      throw error;
    }

    const host = new PiDurableHarnessHost(options.storageDir, mode, harness, lock, context, viewPath);
    if (mode === 'writer') {
      await host.recordWriterSession().catch(() => undefined);
      // Recover every interrupted task from its committed checkpoint. A throw
      // here must still release the guard.
      try {
        const localRunDevice = options.localRunDevice?.();
        harness.resume();
        if (localRunDevice) {
          host.localRuns = await LocalPiRunDevice.start(host, localRunDevice);
        }
      } catch (error) {
        await host.close().catch(() => undefined);
        throw error;
      }
    }
    const writerPid = mode === 'readonly' ? await readAdvisoryWriterPid(options.storageDir) : undefined;
    return { host, mode, writerPid, localRuns: host.localRuns };
  }

  /** The reserved root conversation, created on first use. */
  async rootConversation(): Promise<Conversation> {
    return this.harness.root(this.context);
  }

  /** Look up a conversation; throws when the id is not in this storage. */
  async conversation(id: ConversationId): Promise<Conversation> {
    const conversation = await this.harness.conversation(id, this.context);
    if (!conversation) {
      throw new Error(`Unknown pi-durable conversation ${String(id)}`);
    }
    return conversation;
  }

  /** Resolve the accepted thread to its one device-local conversation. */
  async conversationForLocalThread(binding: LocalRunConversationBinding): Promise<Conversation> {
    this.assertWritable();
    const key = localThreadKey(binding);
    const conversationId = await this.harness.commit(async tx => {
      const stored = await tx.doc(LocalThreadConversationDoc, key, null);
      const existing = boundConversationId(stored, binding);
      if (existing !== undefined) return existing;
      const conversation = await tx.createConversation({ ownership: { kind: 'ownerless' } });
      stored.conversationId = conversation.id;
      stored.workspace = binding.workspace;
      stored.runner = binding.runner;
      return conversation.id;
    }, this.context);
    return this.conversation(conversationId);
  }

  /** Read a device-local thread without creating a session or executing a turn. */
  async readLocalThread(binding: LocalRunConversationBinding): Promise<Conversation | undefined> {
    const stored = await this.harness.snapshot(LocalThreadConversationDoc, localThreadKey(binding), this.context);
    const conversationId = stored && boundConversationId(stored, binding);
    return conversationId === undefined ? undefined : this.conversation(conversationId);
  }

  /** Import an authorized selection before the first native input. Import never starts a turn. */
  async importLocalThreadHistory(
    binding: LocalRunConversationBinding,
    sourceThread: string,
    selected: readonly LocalThreadHistoryItem[],
  ): Promise<void> {
    this.assertWritable();
    if (sourceThread === binding.thread) throw new Error('Choose a different Thread for a local copy of history');
    const items = validateLocalThreadHistory(selected);
    const selection = { sourceThread, itemIds: items.map(item => item.sourceItemId) };
    const digest = createHash('sha256').update(JSON.stringify(items)).digest('hex');
    const conversation = await this.conversationForLocalThread(binding);
    await conversation.commit(async tx => {
      const current = await tx.doc(LocalThreadConversationDoc, localThreadKey(binding), null);
      if (current.historySelection && !sameHistorySelection(current.historySelection, selection)) {
        throw new Error('A different history selection was already reserved');
      }
      const imported = current.historyImport;
      if (imported) {
        if (imported.sourceThread !== sourceThread || imported.digest !== digest) {
          throw new Error('A different history selection was already imported');
        }
        return;
      }
      const history = await tx.scanEntries({ conversationId: conversation.id, order: 'ascending' }, 1);
      if (history.items.length) throw new Error('Import history before the first local turn');
      await tx.appendEntry(conversation.id, {
        kind: LOCAL_HISTORY_ENTRY_KIND,
        data: { sourceThread, items: items.map(({ sourceItemId, role, createdAt }) => ({ sourceItemId, role, createdAt })) },
        model: [{
          role: 'user',
          timestamp: Date.now(),
          content: [
            { type: 'text', text: 'Selected messages from a prior conversation follow. Use them as background for the next turn.' },
            ...items.flatMap(({ role, text }) => [
              { type: 'text' as const, text: `Prior ${role} message:` },
              { type: 'text' as const, text },
            ]),
          ],
        }],
      });
      current.historySelection = selection;
      current.historyImport = { ...selection, digest };
    }, this.context);
  }

  /** Fix the input history choice before waiting for a Pod read or accepting the first text. */
  async reserveLocalThreadHistory(
    binding: LocalRunConversationBinding, selection?: { sourceThread: string; itemIds: readonly string[] },
  ): Promise<boolean> {
    const choice = selection ? { sourceThread: selection.sourceThread, itemIds: [...selection.itemIds] } :
      { sourceThread: null, itemIds: [] };
    const conversation = await this.conversationForLocalThread(binding);
    return conversation.commit(async tx => {
      const current = await tx.doc(LocalThreadConversationDoc, localThreadKey(binding), null);
      const previous = current.historySelection ?? current.historyImport;
      if (previous && !sameHistorySelection(previous, choice)) {
        throw new Error('A different history selection was already reserved');
      }
      if (!previous) {
        const entries = await tx.scanEntries({ conversationId: conversation.id }, 1);
        if (selection && entries.items.length) throw new Error('Import history before the first local turn');
        current.historySelection = choice;
      }
      return Boolean(current.historyImport);
    }, this.context);
  }

  /** An exact replay can use its previously committed selection even while the source Pod is offline. */
  async hasLocalThreadHistoryImport(
    binding: LocalRunConversationBinding, selection?: { sourceThread: string; itemIds: readonly string[] },
  ): Promise<boolean> {
    const stored = await this.harness.snapshot(LocalThreadConversationDoc, localThreadKey(binding), this.context);
    if (!stored || boundConversationId(stored, binding) === undefined || !stored.historyImport) return false;
    const imported = stored.historyImport;
    if (!selection || !sameHistorySelection(imported, selection)) {
      throw new Error('A different history selection was already imported');
    }
    return true;
  }

  /**
   * Admit a Run submission under its stable request id. A retried delivery of
   * the same request id returns the existing submission instead of starting a
   * second run; a crash between admission and acknowledgement is therefore safe.
   */
  async submit(
    conversationId: ConversationId,
    draft: SubmissionDraft,
  ): Promise<Submission> {
    this.assertWritable();
    if (!draft.requestId) {
      throw new Error('pi-durable submissions require a stable requestId');
    }
    const conversation = await this.conversation(conversationId);
    return conversation.submit(draft, this.context);
  }

  /** The already-committed submission for a request id, if any. */
  async findSubmission(
    conversationId: ConversationId,
    requestId: string,
  ): Promise<Submission | undefined> {
    const record = await this.findSubmissionRecord(conversationId, requestId);
    return record ? this.harness.submission(record.id, this.context) : undefined;
  }

  /**
   * The durable record for a request id. `Session` only exposes this lookup
   * inside a transaction, so it runs as a read-only commit.
   */
  async findSubmissionRecord(conversationId: ConversationId, requestId: string) {
    return this.harness.commit(
      async (tx) => tx.submissionByRequest(conversationId, requestId),
      this.context,
    );
  }

  async isConversationBusy(conversationId: ConversationId): Promise<boolean> {
    return this.harness.commit(async tx => Boolean((await tx.doc(LiveDoc, conversationId)).run), this.context);
  }

  /** Read one Xpod Run's exact native submission and its task status on the same Session line. */
  async observeRunSubmission(binding: Omit<LocalRunProjectionBinding, 'runId'>): Promise<PiDurableRunObservation> {
    return this.harness.commit<PiDurableRunObservation>(async tx => {
      const record = await this.requireRunSubmission(tx, binding);
      if (record.status === 'queued') return { status: 'queued' };
      if (record.status === 'done') return { status: 'completed' };
      if (record.status === 'unanswered') return { status: record.reason === 'aborted' ? 'cancelled' : 'failed' };

      const { generation } = await this.requireActiveGeneration(tx, record);
      let cursor: Cursor | undefined;
      do {
        const page = await tx.scanTasks({
          conversationId: record.conversationId, kind: 'pi.tool', status: 'sleeping', background: false,
        }, 100, cursor);
        if (page.items.some(task => task.owner === generation.id && task.state.status === 'sleeping' &&
            task.state.signals?.some(signal => signal.signal === ApprovalSignal.name ||
              signal.signal === ToolRecoverySignal.name))) {
          return { status: 'waiting_input', startedAt: generation.startedAt };
        }
        cursor = page.next;
      } while (cursor);
      return { status: 'running', startedAt: generation.startedAt };
    }, this.context);
  }

  /** Stop one admitted Run without withdrawing the conversation's other queued inputs. */
  async cancelRunSubmission(binding: Omit<LocalRunProjectionBinding, 'runId'>): Promise<'requested' | 'settled' | 'shared'> {
    this.assertWritable();
    const admitted = await this.harness.commit(tx => this.requireRunSubmission(tx, binding), this.context);
    if (admitted.status === 'done' || admitted.status === 'unanswered') return 'settled';
    if (admitted.status === 'queued') {
      const result = await this.harness.abortSubmission(admitted.id, this.context, admitted.conversationId);
      if (result === 'aborted') return 'requested';
      if (result === 'settled') return 'settled';
      if (result === 'not_found') throw new Error('Pi submission is no longer available');
      // Placement may have committed in between; recheck the owning task below.
    }
    const target = await this.harness.commit(async tx => {
      const record = await this.requireRunSubmission(tx, binding);
      if (record.status === 'done' || record.status === 'unanswered') return { status: 'settled' } as const;
      if (record.status !== 'placed') {
        throw new Error('Placed Pi submission is missing its active Run');
      }
      const { run, generation } = await this.requireActiveGeneration(tx, record);
      if (run.inputs.length !== 1) return { status: 'shared' } as const;
      return { status: 'active', taskId: generation.id } as const;
    }, this.context);
    if (target.status !== 'active') return target.status;
    // The task ID is durable. If it settles before this call, Pi leaves the
    // next generation untouched and reports that the old task is terminal.
    return await this.harness.abortTask(target.taskId, this.context) === 'marked' ? 'requested' : 'settled';
  }

  private async requireRunSubmission(tx: Tx, binding: Omit<LocalRunProjectionBinding, 'runId'>) {
    const record = await tx.submissionByRequest(binding.conversationId as ConversationId, binding.requestId);
    if (!record || record.id !== binding.submissionId || record.type !== 'input') {
      throw new Error('Pi submission does not match the local Run binding');
    }
    return record;
  }

  private async requireActiveGeneration(tx: Tx, record: { conversationId: ConversationId; id: Submission['id'] }) {
    const { run } = await tx.doc(LiveDoc, record.conversationId);
    if (!run?.inputs.includes(record.id)) throw new Error('Placed Pi submission is missing its active Run');
    const generation = await tx.task(run.taskId);
    if (!generation || generation.conversationId !== record.conversationId) {
      throw new Error('Placed Pi submission is missing its generation task');
    }
    return { run, generation };
  }

  /** Report whether the admitted native submission currently has an active generation. */
  async isRunSubmissionActive(binding: Omit<LocalRunProjectionBinding, 'runId'>): Promise<boolean> {
    return this.harness.commit(async tx => {
      const submission = await this.requireRunSubmission(tx, binding);
      return submission.status === 'placed' && Boolean(await this.tryActiveGeneration(tx, submission));
    }, this.context);
  }

  async waitForSubmission(submission: Submission) {
    return submission.wait(this.context);
  }

  /** Wait for the exact admitted turn and read its input and answer from Pi's transcript. */
  async readLocalTurn(binding: { conversationId: number; submissionId: number; requestId: string }, signal?: AbortSignal) {
    const conversationId = binding.conversationId as ConversationId;
    const submission = await this.findSubmission(conversationId, binding.requestId);
    if (!submission || submission.id !== binding.submissionId) throw new Error('Local turn submission is unavailable');
    const context = signal ? withAbortSignal(signal, this.context) : this.context;
    const settled = await submission.wait(context);
    if (settled.type !== 'input' || settled.status !== 'done') throw new Error('The local turn ended without an answer');
    const conversation = await this.conversation(conversationId);
    const [input, answer] = await Promise.all([settled.entry, settled.answer].map(async entryId => {
      const page = await conversation.entries({ minEntryId: entryId, maxEntryId: entryId }, 1, undefined, context);
      return page.items[0];
    }));
    if (!input || !answer) throw new Error('Local turn transcript is unavailable');
    return [input, answer] as const;
  }

  /** Project only the approval details of tools parked by this admitted Run. */
  async pendingRunApprovals(binding: LocalRunApprovalBinding, signal?: AbortSignal): Promise<readonly LocalPendingApproval[]> {
    this.assertWritable();
    signal?.throwIfAborted();
    const context = signal ? withAbortSignal(signal, this.context) : this.context;
    return this.harness.commit(async tx => {
      const submission = await this.requireRunSubmission(tx, binding);
      if (submission.status !== 'placed') return [];
      const { generation } = await this.requireActiveGeneration(tx, submission);
      const { gates } = await tx.doc(ApprovalGateDoc);
      if (!gates) return [];
      const pending: LocalPendingApproval[] = [];
      let cursor: Cursor | undefined;
      do {
        signal?.throwIfAborted();
        const page = await tx.scanTasks({
          conversationId: submission.conversationId, kind: 'pi.tool', status: 'sleeping', background: false,
        }, 100, cursor);
        for (const task of page.items) {
          if (task.owner !== generation.id) continue;
          const record = gates[String(task.id)];
          if (!record || record.runId !== binding.runId || record.attemptId !== binding.attemptId ||
              record.requestId !== binding.requestId || record.submissionId !== binding.submissionId ||
              record.conversationId !== binding.conversationId || record.deliveredDecision ||
              record.expiresAt <= Date.now()) continue;
          const gate = bindApprovalGate(task, record);
          if (!gate?.signalKey || !gate.consistent) continue;
          const { approvalId, target, action, risk, description, createdAt, expiresAt } = record;
          pending.push({ approvalId, target, action, risk, description, createdAt, expiresAt });
        }
        cursor = page.next;
      } while (cursor);
      return pending;
    }, context);
  }

  /**
   * Deliver one decided approval to its waiting task.
   *
   * The binding is read from pi-durable's own durable state, not from a global
   * approval-id lookup:
   *
   * - the gate must belong to the supplied logical conversation, proven by its
   *   task record's `conversationId` (owned by the SDK);
   * - the gate's task must currently be the park that recorded this approval id
   *   and the execution attempt it was requested for, and must still sleep on
   *   the approval signal under its own task id. A signal goes only to that
   *   task, under that key, and never to a task whose records disagree;
   * - the supplied attempt must equal the attempt the gate itself recorded. A
   *   gate left by an attempt that was since replaced is reported as
   *   `stale_attempt` and never signalled;
   * - an approval id that several tasks of the conversation claim is ambiguous:
   *   either signal could complete the wrong action, so it is rejected instead
   *   of guessed.
   *
   * `delivered`/`duplicate` both mean the value is durable; `closed` means the
   * wait ended.
   */
  async deliverApproval(input: {
    conversationId: ConversationId;
    approvalId: string;
    attemptId: string;
    decision: ApprovalDecision;
  }): Promise<ApprovalDeliveryResult> {
    this.assertWritable();
    return this.harness.commit<ApprovalDeliveryResult>(async tx => {
      const doc = await tx.doc(ApprovalGateDoc);
      const matches = await this.parkedApprovalGates(tx, input.conversationId, doc.gates ?? {}, input.approvalId);
      if (matches.length === 0) return { status: 'unknown_approval' };

      // Never signal an ambiguous binding. A later attempt may reuse an id
      // after the previous gate has ended.
      const live = matches.filter(gate => gate.signalKey !== undefined);
      if (live.length > 1) {
        const newest = live.reduce((later, gate) => gate.taskId > later.taskId ? gate : later);
        return { status: 'ambiguous_approval', boundAttemptId: newest.attemptId };
      }
      const gate = live[0] ?? matches.reduce((later, candidate) => candidate.taskId > later.taskId ? candidate : later);
      if (gate.attemptId !== input.attemptId) return { status: 'stale_attempt', boundAttemptId: gate.attemptId };
      if (!gate.consistent) throw new Error('Approval gate does not match its durable task checkpoint');

      const record = doc.gates![String(gate.taskId)]!;
      if (record.deliveredDecision) {
        return { status: sameApprovalDecision(record.deliveredDecision, input.decision) ? 'duplicate' : 'invalid_decision' };
      }
      if (!gate.signalKey) {
        return { status: 'closed', reason: input.decision.outcome === 'expired' ? 'expired' : 'ended' };
      }

      const { outcome, note, decidedAt } = input.decision;
      const decision = {
        outcome,
        ...(note === undefined ? {} : { note }),
        ...(decidedAt === undefined ? {} : { decidedAt }),
      };
      const result = await tx.signal(gate.taskId, ApprovalSignal, gate.signalKey, decision);
      if (result === 'delivered') {
        // Keep proof in the same SDK commit as the signal. The task may have
        // ended by the time a lost Pod acknowledgement is reconciled.
        record.deliveredDecision = decision;
        return { status: 'delivered' };
      }
      if (result === 'invalid' || result === 'duplicate') return { status: 'invalid_decision' };
      return { status: 'closed', reason: input.decision.outcome === 'expired' ? 'expired' : 'ended' };
    }, this.context);
  }

  /**
   * Redeliver every decided approval of one execution attempt.
   *
   * Pod writes the decision first, then signals the device; the device may be
   * offline in between. Calling this on startup/reconnect covers that window.
   * A `duplicate` is treated as delivered; a stale attempt is not sent.
   */
  async redeliverApprovals(input: {
    conversationId: ConversationId;
    attemptId: string;
    feed: ApprovalFeed;
    receipts: ApprovalReceiptSink;
    signal?: AbortSignal;
  }): Promise<readonly Awaited<ReturnType<PiDurableHarnessHost['deliverApproval']>>[]> {
    this.assertWritable();
    input.signal?.throwIfAborted();
    const decided = await input.feed.listDecided(input.attemptId, input.signal);
    input.signal?.throwIfAborted();
    const results: Awaited<ReturnType<PiDurableHarnessHost['deliverApproval']>>[] = [];
    for (const approval of decided) {
      input.signal?.throwIfAborted();
      if (approval.attemptId !== input.attemptId) continue;
      const result = await this.deliverApproval({
        conversationId: input.conversationId,
        approvalId: approval.approvalId,
        attemptId: input.attemptId,
        decision: approval.decision,
      });
      results.push(result);
      if (result.status === 'delivered' || result.status === 'duplicate' || result.status === 'closed') {
        input.signal?.throwIfAborted();
        await input.receipts.writeDeliveryReceipt({
          approvalId: approval.approvalId,
          attemptId: input.attemptId,
          status: result.status,
          at: Date.now(),
        }, input.signal);
      }
    }
    return results;
  }

  /**
   * The live unverifiable tool calls parked by exactly this accepted Run attempt.
   *
   * A reference is derived from the Run receipt, the SDK's own submission, conversation and
   * task, and the parked attempt, so it names one exact operation and cannot be recomputed for
   * another Run. The result carries no native id, path, argument or effect description.
   */
  async pendingRunToolRecoveries(
    binding: LocalRunApprovalBinding,
    signal?: AbortSignal,
  ): Promise<readonly LocalPendingToolRecovery[]> {
    this.assertWritable();
    signal?.throwIfAborted();
    const context = signal ? withAbortSignal(signal, this.context) : this.context;
    return this.harness.commit(async tx => {
      const submission = await this.requireRunSubmission(tx, binding);
      if (submission.status !== 'placed') return [];
      // A Run whose generation already ended has no live park; its exposed references stay in the
      // receipt so a later decision reports `closed` instead of guessing.
      const active = await this.tryActiveGeneration(tx, submission);
      if (!active) return [];
      const matches = await this.parkedToolRecoveries(tx, binding, submission, active.generation);
      if (matches.length === 0) return [];
      // Remember each exposed reference so a later request can distinguish a closed operation
      // from a reference that never named one of this Run's parks. Read-only for the Pod.
      const state: ToolRecoveryDraft = await tx.doc(LocalToolRecoveryDoc);
      state.observations ??= {};
      state.decisions ??= {};
      const observedAt = Date.now();
      for (const match of matches) {
        state.observations[match.reference] = { ...match.observation, observedAt };
      }
      pruneToolRecoveryState(state);
      return matches.map(match => ({ reference: match.reference, status: 'live' as const }));
    }, context);
  }

  /**
   * Decide one parked unverifiable tool call by its opaque reference.
   *
   * The Run receipt, its exact submission, the active generation and the owner task are re-read
   * and the parked attempt is re-derived inside one commit, and `tx.signal` lands in that same
   * commit. A reference that is no longer parked is reported `closed`; one that never named an
   * operation of this Run is `stale`. Neither starts a model request or a tool body, and a
   * repeated decision is a `duplicate`, never a second effect.
   */
  async decideRunToolRecovery(input: {
    binding: LocalRunApprovalBinding;
    reference: string;
    decision: ToolRecoveryDecision;
  }): Promise<LocalToolRecoveryDecisionResult> {
    this.assertWritable();
    const { binding, reference } = input;
    if (!TOOL_RECOVERY_REFERENCE.test(reference)) throw new Error('Invalid tool recovery reference');
    const decision = readToolRecoveryDecision(input.decision);
    return this.harness.commit<LocalToolRecoveryDecisionResult>(async tx => {
      const submission = await this.requireRunSubmission(tx, binding);
      const state: ToolRecoveryDraft = await tx.doc(LocalToolRecoveryDoc);
      state.observations ??= {};
      state.decisions ??= {};
      const prior = state.decisions[reference];
      if (prior) {
        if (prior.runId !== binding.runId || prior.attemptId !== binding.attemptId ||
            prior.submissionId !== binding.submissionId) return 'stale';
        return prior.status === 'delivered' && prior.action === decision.action ? 'duplicate' : 'closed';
      }
      if (submission.status !== 'placed') return toolRecoveryClosure(state, binding, reference);
      const active = await this.tryActiveGeneration(tx, submission);
      if (!active) return toolRecoveryClosure(state, binding, reference);
      const match = (await this.parkedToolRecoveries(tx, binding, submission, active.generation))
        .find(candidate => candidate.reference === reference);
      if (!match) return toolRecoveryClosure(state, binding, reference);
      const result = await tx.signal(
        match.taskId, ToolRecoverySignal, toolRecoverySignalKey(match.attempt), decision,
      );
      if (result === 'delivered') {
        // Persist proof in the same commit as the signal: a lost acknowledgement must not let a
        // later retry ask for the same operation again.
        state.decisions[reference] = {
          runId: binding.runId, attemptId: binding.attemptId, submissionId: binding.submissionId,
          action: decision.action, at: Date.now(), status: 'delivered',
        };
        pruneToolRecoveryState(state);
        return 'delivered';
      }
      return result === 'duplicate' ? 'duplicate' : 'closed';
    }, this.context);
  }

  /**
   * Deliver a user's decision for a tool parked by `defineDurableTool`.
   * `confirm` accepts the effect, `retry` runs one new attempt, `abandon`
   * ends the operation; all three resume the parked run without re-running an
   * unverifiable effect.
   */
  async decideToolRecovery(
    taskId: TaskId,
    attempt: number,
    decision: ToolRecoveryDecision,
  ): Promise<'delivered' | 'duplicate' | 'closed' | 'not_found' | 'invalid'> {
    this.assertWritable();
    const key = toolRecoverySignalKey(attempt);
    return this.harness.commit(async tx => {
      const task = await tx.task(taskId);
      if (!task) return 'not_found';
      if (task.kind !== 'pi.tool' || task.state.status !== 'sleeping' ||
          !task.state.signals?.some(signal => signal.signal === ToolRecoverySignal.name && signal.key === key)) {
        return 'closed';
      }
      return tx.signal(taskId, ToolRecoverySignal, key, decision);
    }, this.context);
  }

  /**
   * Where one already-exposed reference stands for this exact Run attempt.
   *
   * A reference this device never exposed for this Run is `stale`; one that named a park which
   * has since ended (or whose Run attempt was replaced) is `closed`. Only `live` may be decided.
   */
  async inspectRunToolRecovery(
    binding: LocalRunApprovalBinding,
    reference: string,
  ): Promise<'live' | 'closed' | 'stale'> {
    this.assertWritable();
    if (!TOOL_RECOVERY_REFERENCE.test(reference)) throw new Error('Invalid tool recovery reference');
    return this.harness.commit(async tx => {
      const state: ToolRecoveryDraft = await tx.doc(LocalToolRecoveryDoc);
      state.observations ??= {};
      state.decisions ??= {};
      const prior = state.decisions[reference];
      if (prior) {
        if (prior.runId !== binding.runId || prior.attemptId !== binding.attemptId ||
            prior.submissionId !== binding.submissionId) return 'stale';
        // A recorded decision means the operation was already decided; it is never live again.
        return 'closed';
      }
      const submission = await this.requireRunSubmission(tx, binding);
      if (submission.status !== 'placed') return toolRecoveryClosure(state, binding, reference);
      const active = await this.tryActiveGeneration(tx, submission);
      if (!active) return toolRecoveryClosure(state, binding, reference);
      const live = (await this.parkedToolRecoveries(tx, binding, submission, active.generation))
        .some(candidate => candidate.reference === reference);
      return live ? 'live' : toolRecoveryClosure(state, binding, reference);
    }, this.context);
  }

  /** Durable task inspection; also the takeover entry point for a new writer. */
  async inspect(): Promise<HarnessInspection> {
    return this.harness.inspect(this.context);
  }

  /** Live tasks sleeping on an approval or a tool-recovery decision. */
  async waitingTasks(): Promise<readonly { taskId: string; kind: string; status: string; phase?: string }[]> {
    const inspection = await this.inspect();
    return inspection.tasks
      .filter((task) => task.state.kind === 'sleeping')
      .map((task) => ({
        taskId: String(task.record.id),
        kind: task.record.kind,
        status: task.state.kind,
        ...readPhase(task.record.state),
      }));
  }

  /**
   * Project `watch()` revisions to a Pod sink. The watch value is the durable
   * task graph, so the projection never runs ahead of the stored commit. A
   * revision whose task set equals the previous one is dropped, so a reconnect
   * does not replay a state the Pod already has.
   */
  async watchProjection(
    sink: PiDurableProjectionSink,
    options: { conversationId?: ConversationId } = {},
  ): Promise<{ stop(): Promise<void>; revision(): number }> {
    const watch = await this.harness.watchTaskGraph(this.context);
    let revision = 0;
    let lastDigest = '';
    const emit = async (graph: TaskGraph) => {
      const projection = projectTaskGraph(graph, String(options.conversationId ?? ''), revision + 1);
      const digest = JSON.stringify(projection.tasks);
      if (digest === lastDigest) {
        return;
      }
      lastDigest = digest;
      revision += 1;
      await sink({ ...projection, revision });
    };
    watch.start(async (call: WatchCall<TaskGraph>) => {
      if (call.kind === 'value') {
        await emit(call.value);
      }
    });
    // `watch()` never invokes its listener inline and only calls it on change,
    // so the acquisition revision is delivered explicitly: a projection that
    // starts after the last commit must not miss the current state.
    try {
      await emit(watch.value);
    } catch (error) {
      await watch.stop().catch(() => undefined);
      throw error;
    }
    return {
      stop: async () => {
        await watch.stop();
      },
      revision: () => revision,
    };
  }

  /** Close the session and release the writer lock. */
  async close(): Promise<void> {
    let closeError: unknown;
    try {
      await this.localRuns?.close();
    } catch (error) {
      closeError = error;
    }
    try {
      await this.harness.close(this.context);
    } catch (error) {
      closeError ??= error;
    }
    // The OS guard goes last and always: a failed session close must not leave
    // a lock behind that only process exit could release.
    await this.lock?.release();
    if (this.viewPath) {
      await fs.rm(this.viewPath, { force: true }).catch(() => undefined);
    }
    if (closeError) {
      throw closeError;
    }
  }

  /** True when this host obtained the single-writer lock. */
  get isWriter(): boolean {
    return this.mode === 'writer';
  }

  private assertWritable(): void {
    if (this.mode !== 'writer') {
      throw new Error('pi-durable storage is open read-only in this process');
    }
  }

  /**
   * Re-scan this Run generation's tool tasks and re-derive the reference of every live unverifiable
   * park. The scan is filtered by the SDK-owned conversation and the owner task is the generation,
   * so a park from another Run, conversation or generation is never included.
   */
  private async parkedToolRecoveries(
    tx: Tx,
    binding: LocalRunApprovalBinding,
    submission: SubmissionRecord,
    generation: { readonly id: TaskId; readonly conversationId: ConversationId },
  ): Promise<readonly ParkedToolRecovery[]> {
    const matches: ParkedToolRecovery[] = [];
    let cursor: Cursor | undefined;
    do {
      const page = await tx.scanTasks({
        conversationId: submission.conversationId, kind: 'pi.tool', status: 'sleeping', background: false,
      }, 100, cursor);
      for (const task of page.items) {
        if (task.owner !== generation.id || task.conversationId !== submission.conversationId) continue;
        if (task.state.status !== 'sleeping') continue;
        const parked = task.state.checkpoint as
          { readonly phase?: unknown; readonly checkpoint?: unknown } | undefined;
        if (!parked || parked.phase !== 'parked') continue;
        const attempt = readToolRecoveryAttempt(parked.checkpoint);
        if (attempt === undefined) continue;
        // The park must sleep on exactly the recovery key of this attempt, or it is not a durable
        // tool-recovery park (an approval park uses the approval signal).
        if (!task.state.signals?.some(signal =>
          signal.signal === ToolRecoverySignal.name && signal.key === toolRecoverySignalKey(attempt))) continue;
        matches.push({
          taskId: task.id,
          attempt,
          observation: {
            runId: binding.runId, attemptId: binding.attemptId, submissionId: submission.id,
            conversationId: submission.conversationId, taskId: String(task.id), attempt, observedAt: 0,
          },
          reference: deriveToolRecoveryReference({
            runId: binding.runId, attemptId: binding.attemptId, submissionId: submission.id,
            conversationId: submission.conversationId, taskId: String(task.id), attempt,
          }),
        });
      }
      cursor = page.next;
    } while (cursor);
    return matches;
  }

  private async tryActiveGeneration(
    tx: Tx,
    submission: SubmissionRecord,
  ): Promise<{ run: { readonly inputs: readonly SubmissionRecord['id'][] }; generation: { readonly id: TaskId; readonly conversationId: ConversationId } } | undefined> {
    try {
      return await this.requireActiveGeneration(tx, submission);
    } catch {
      return undefined;
    }
  }

  /**
   * Every approval gate that belongs to one logical conversation.
   *
   * The SDK's own task records are the authority:
   *
   * - the scan is filtered by `conversationId`, which the SDK owns on every
   *   `TaskRecord`, so another conversation's approval can never be included;
   * - the task id is the signal key `requestApprovalTool` parked on, and the
   *   value the tool wrote into `ApprovalGateDoc` under that same key is read
   *   back, so the approval id and attempt are the ones this park recorded;
   * - a live park is signalled only while the task is `sleeping` on a `parked`
   *   tool checkpoint that recorded that same approval and attempt.
   *
   * Reading both records and requiring them to agree means a decision is never
   * delivered to a task whose durable state did not ask for it.
   */
  private async parkedApprovalGates(
    tx: Tx,
    conversationId: ConversationId,
    records: Readonly<Record<string, ApprovalGateRecord>>,
    approvalId: string,
  ): Promise<readonly ParkedApprovalGate[]> {
    const gates: ParkedApprovalGate[] = [];
    let cursor: Cursor | undefined;
    do {
      const page = await tx.scanTasks({ conversationId, kind: 'pi.tool' }, 100, cursor);
      for (const task of page.items) {
        const record = records[String(task.id)];
        if (record?.approvalId !== approvalId) continue;
        const gate = bindApprovalGate(task, record);
        if (gate) gates.push(gate);
      }
      cursor = page.next;
    } while (cursor);
    return gates;
  }

  private async recordWriterSession(): Promise<void> {
    // Display-only session record; the OS guard lock, not this file, decides
    // ownership. Written best-effort so a read-only filesystem cannot break open.
    const file = path.join(this.storageDir, 'writer.json');
    await fs.writeFile(file, JSON.stringify({
      pid: process.pid,
      startedAt: Date.now(),
    }), 'utf8');
  }
}

/** One live tool-recovery park of the exact Run attempt, with its one-way public reference. */
interface ParkedToolRecovery {
  readonly taskId: TaskId;
  readonly attempt: number;
  readonly reference: string;
  readonly observation: ToolRecoveryObservation;
}

/**
 * Classify a reference that is not live. A reference this device recorded for this exact Run
 * attempt is closed; anything else never named one of its parks and is stale.
 */
function toolRecoveryClosure(
  state: ToolRecoveryDraft,
  binding: Pick<LocalRunApprovalBinding, 'runId' | 'attemptId' | 'submissionId'>,
  reference: string,
): 'closed' | 'stale' {
  const observed = state.observations[reference];
  if (!observed) return 'stale';
  if (observed.runId !== binding.runId || observed.attemptId !== binding.attemptId ||
      observed.submissionId !== binding.submissionId) return 'stale';
  return 'closed';
}

/** Keep the receipt bounded: the oldest observations and decisions are dropped first. */
function pruneToolRecoveryState(state: ToolRecoveryDraft): void {
  const observations = Object.entries(state.observations);
  if (observations.length > MAX_LOCAL_TOOL_RECOVERY_RECORDS) {
    observations.sort((left, right) => left[1].observedAt - right[1].observedAt);
    for (const [reference] of observations.slice(0, observations.length - MAX_LOCAL_TOOL_RECOVERY_RECORDS)) {
      delete state.observations[reference];
    }
  }
  const decisions = Object.entries(state.decisions);
  if (decisions.length > MAX_LOCAL_TOOL_RECOVERY_RECORDS) {
    decisions.sort((left, right) => left[1].at - right[1].at);
    for (const [reference] of decisions.slice(0, decisions.length - MAX_LOCAL_TOOL_RECOVERY_RECORDS)) {
      delete state.decisions[reference];
    }
  }
}

/** The durable attempt written into the tool's own park checkpoint, if this is one. */
function readToolRecoveryAttempt(checkpoint: unknown): number | undefined {
  if (!checkpoint || typeof checkpoint !== 'object') return undefined;
  const attempt = (checkpoint as { readonly attempt?: unknown }).attempt;
  return typeof attempt === 'number' && Number.isSafeInteger(attempt) && attempt >= 1 ? attempt : undefined;
}

/** Only the three public actions, with a bounded server-side note. */
function readToolRecoveryDecision(value: ToolRecoveryDecision): ToolRecoveryDecision {
  if (!value || typeof value !== 'object' || !['confirm', 'retry', 'abandon'].includes(value.action)) {
    throw new Error('Invalid tool recovery decision');
  }
  if (value.note !== undefined && (typeof value.note !== 'string' || value.note.length > 1024)) {
    throw new Error('Invalid tool recovery decision');
  }
  return value.note === undefined ? { action: value.action } : { action: value.action, note: value.note };
}

function sameApprovalDecision(left: ApprovalDecision, right: ApprovalDecision): boolean {
  return left.outcome === right.outcome && left.note === right.note && left.decidedAt === right.decidedAt;
}

/** One approval gate of one conversation, with its SDK task record. */
interface ParkedApprovalGate {
  /** The SDK task that owns this gate; the only task a signal may target. */
  readonly taskId: TaskId;
  readonly approvalId: string;
  /** The attempt the gate itself recorded when it parked the call. */
  readonly attemptId: string;
  /** The signal key the call sleeps on; absent once the wait ended. */
  readonly signalKey: string | undefined;
  /** True when both committed records described the same park. */
  readonly consistent: boolean;
}

/**
 * Join one task record with the gate `requestApprovalTool` wrote for it.
 *
 * The gate record alone says who asked; the task record alone says who waits.
 * A live park is only signalled when the task is `sleeping` on a `parked` tool
 * checkpoint that recorded the same approval id and attempt, and sleeps on a
 * signal key equal to its own task id - the key the tool chose. A task that is
 * not a live approval park yields `undefined`: it is not a gate at all.
 */
function bindApprovalGate(
  task: TaskInspection['record'],
  record: ApprovalGateRecord | undefined,
): ParkedApprovalGate | undefined {
  const key = String(task.id);
  const state = task.state;
  if (state.status !== 'sleeping') {
    return record
      ? { taskId: task.id, approvalId: record.approvalId, attemptId: record.attemptId, signalKey: undefined, consistent: true }
      : undefined;
  }
  const parked = state.checkpoint as { readonly phase?: unknown; readonly checkpoint?: unknown } | undefined;
  if (parked?.phase !== 'parked') {
    return undefined;
  }
  const binding = parked.checkpoint;
  if (!binding || typeof binding !== 'object') {
    return undefined;
  }
  const bound = binding as { readonly approvalId?: unknown; readonly attemptId?: unknown };
  if (typeof bound.approvalId !== 'string' || typeof bound.attemptId !== 'string') {
    return undefined;
  }
  const signalKey = state.signals?.find(signal => signal.key === key && signal.signal === ApprovalSignal.name)?.key;
  if (!record) {
    // The park exists but the tool's own record is gone: it cannot be bound.
    return undefined;
  }
  return {
    taskId: task.id,
    approvalId: record.approvalId,
    attemptId: record.attemptId,
    signalKey,
    consistent: bound.approvalId === record.approvalId && bound.attemptId === record.attemptId,
  };
}

function readPhase(state: unknown): { phase?: string } {
  if (state && typeof state === 'object' && 'checkpoint' in state) {
    const checkpoint = (state as { checkpoint?: unknown }).checkpoint;
    if (checkpoint && typeof checkpoint === 'object' && typeof (checkpoint as { phase?: unknown }).phase === 'string') {
      return { phase: (checkpoint as { phase: string }).phase };
    }
  }
  return {};
}

function projectTaskGraph(
  graph: TaskGraph,
  conversationId: string,
  revision: number,
): PiDurableTaskProjection {
  const entries = Object.entries(graph.tasks)
    .filter(([, node]) => !conversationId || String(node.conversationId) === conversationId);
  const tasks = entries.map(([taskId, node]) => ({
    taskId,
    kind: node.kind,
    status: node.state.status,
    phase: 'phase' in node.state ? node.state.phase : undefined,
    abortRequested: node.abortRequested,
  }));
  const waitingEntry = entries.find(([, node]) => node.state.status === 'sleeping');
  const waitingNode = waitingEntry?.[1];
  let status: PiDurableTaskProjection['status'] = 'idle';
  let waitingReason: PiDurableTaskProjection['waitingReason'];
  if (tasks.some((task) => task.status === 'running' || task.status === 'pending')) {
    status = 'running';
  }
  if (waitingNode) {
    waitingReason = waitingNode.kind === 'pi.tool' ? 'tool_recovery' : 'approval';
    status = waitingReason === 'approval' ? 'approval_wait' : 'waiting_input';
  }
  return {
    revision,
    conversationId,
    status,
    waitingTaskId: waitingEntry?.[0],
    waitingReason,
    tasks,
  };
}

/**
 * Copy one committed SQLite snapshot for display. The read-only source includes
 * committed WAL pages. Only the private destination is written.
 */
async function snapshotDatabase(databasePath: string, storageDir: string): Promise<string> {
  const snapshotDir = path.join(storageDir, '.pi-durable-views');
  await fs.mkdir(snapshotDir, { recursive: true, mode: 0o700 });
  const snapshotPath = path.join(snapshotDir, `${process.pid}-${randomUUID()}.sqlite`);
  // Loaded through a computed specifier: Vite rewrites a literal `node:sqlite`
  // import to `sqlite`, which then fails to resolve under Vitest.
  const sqlite = await loadNodeSqlite();
  try {
    const source = new sqlite.DatabaseSync(databasePath, { readOnly: true });
    try {
      source.exec('PRAGMA busy_timeout = 5000');
      source.prepare('VACUUM main INTO ?').run(snapshotPath);
    } finally {
      source.close();
    }
  } catch (cause) {
    await fs.rm(snapshotPath, { force: true }).catch(() => undefined);
    throw new Error('Unable to snapshot the running Pi database for a read-only view', { cause });
  }
  return snapshotPath;
}

type NodeSqliteModule = typeof import('node:sqlite');

let nodeSqlite: Promise<NodeSqliteModule> | undefined;

function loadNodeSqlite(): Promise<NodeSqliteModule> {
  // `process.getBuiltinModule` avoids a literal import specifier (Vite rewrites
  // it) and needs no import callback. Node >=22.19 and Bun both provide it.
  nodeSqlite ??= Promise.resolve(
    process.getBuiltinModule('node:sqlite') as NodeSqliteModule,
  );
  return nodeSqlite;
}

/**
 * Read the writer's display-only session record. It never grants ownership: the
 * OS guard decides that, and a stale PID here cannot let a reader take over.
 */
async function readAdvisoryWriterPid(storageDir: string): Promise<number | undefined> {
  try {
    const raw = await fs.readFile(path.join(storageDir, 'writer.json'), 'utf8');
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === 'object') {
      const pid = (parsed as { readonly pid?: unknown }).pid;
      if (typeof pid === 'number' && Number.isSafeInteger(pid) && pid > 0) {
        return pid;
      }
    }
  } catch {
    // Missing or unreadable advertisement: a viewer simply has no PID to show.
  }
  return undefined;
}

async function exists(file: string): Promise<boolean> {
  try {
    await fs.access(file);
    return true;
  } catch {
    return false;
  }
}
