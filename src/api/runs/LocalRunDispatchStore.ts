import { assertWorkerSpecificationLocation } from './WorkerSpecification';
import { createHash, randomUUID } from 'node:crypto';
import type { SqliteDatabase } from '../../storage/SqliteRuntime';
import { normalizeVerifiedPodRoot } from '../ai-gateway/pod/normalizeVerifiedPodRoot';
import { isAgentRuntimeFailureReason, type AgentRuntimeFailureReason } from './AgentRuntimeTypes';
import { assertCanonicalRunId, runExecutionScopeKey } from './RunProjectionIdentity';
import type { RunProjectionScope } from './RunProjectionOutbox';
import type { RunRecordData } from './store';
import type { ScheduledLocalRunReceipt } from './ScheduledLocalRun';

export type LocalRunProjectionSeed = Pick<RunRecordData,
  'thread' | 'workspace' | 'runner' | 'task' | 'delivery' | 'trigger' | 'createdAt' | 'specification'> & {
  /** The accepted first turn also owns publication of the new Thread's metadata. */
  createThread?: true;
  /** Canonical Run id for an earlier turn on the same device and executor. */
  continueFrom?: string;
};

export interface LocalRunDispatch {
  requestId: string;
  runId: string;
  targetDeviceId: string;
  body: string;
  projection: LocalRunProjectionSeed;
}

export interface LocalRunDispatchReceipt {
  requestId: string;
  runId: string;
  targetDeviceId: string;
  attemptId: string;
}

/** Origin projection input. It deliberately does not open the staged body. */
export type PendingLocalRunDispatch = Pick<LocalRunDispatch, 'requestId' | 'runId' | 'targetDeviceId' | 'projection'>;

export interface AcceptedLocalRun extends LocalRunDispatchReceipt {
  body: string;
}

export interface AcceptedLocalRunProjection {
  receipt: LocalRunDispatchReceipt;
  seed: LocalRunProjectionSeed;
}

export interface LocalRunNativeSubmission {
  conversationId: number;
  submissionId: number;
}

export interface LocalRunConversationBinding {
  scopeKey: string;
  thread: string;
  workspace: string;
  runner: string;
}

export interface LocalRunProjectionBinding extends LocalRunNativeSubmission {
  runId: string;
  requestId: string;
}

/** The persisted conversation and execution attempt that own a live Run. */
export interface LocalRunApprovalBinding extends LocalRunProjectionBinding {
  attemptId: string;
}

/** An admitted native submission that may still be authorized to stop. */
export type LocalRunCancellationBinding = LocalRunApprovalBinding;

export type LocalRunApprovalCandidate = Omit<LocalRunApprovalBinding, 'submissionId'> & {
  submissionId?: number;
};

export type LocalWorkerMessageReceipt =
  | { status: 'queued' | 'received' }
  | { status: 'replied'; reply: string }
  | { status: 'closed' | 'missing' };

export interface ClaimedWorkerMessage {
  messageId: string;
  text: string;
}

export interface LocalWorkerMessageInbox {
  acceptWorkerMessage(input: { runId: string; messageId: string; text: string; active: boolean }): LocalWorkerMessageReceipt;
  readWorkerMessageReceipt(input: { runId: string; messageId: string; active: boolean }): LocalWorkerMessageReceipt;
  readWorkerMessages(input: { runId: string; attemptId: string; claimKey: string; limit?: number }): ClaimedWorkerMessage[];
  replyWorkerMessage(input: { runId: string; attemptId: string; messageId: string; reply: string }): void;
  handoffWorkerInboxToAttempt(input: { runId: string; newAttemptId: string; newRunner?: string }): {
    previousAttemptId: string;
    resetMessageIds: string[];
    pendingMessageIds: string[];
  };
}

interface StoredWorkerMessage {
  message_id: string;
  text: string;
  status: string;
  claimed_by: string | null;
  claimed_attempt_id: string | null;
  replied_attempt_id: string | null;
  reply: string | null;
  created_seq: number;
}

interface StoredNativeSubmission {
  conversation_id: number;
  submission_id: number | null;
}

interface StoredProjection {
  request_id: string;
  run_id: string;
  target_device_id: string;
  projection: string;
}

interface StoredDispatch extends StoredProjection {
  body: string | null;
  body_digest: string;
  attempt_id: string | null;
}

/**
 * Local state for the authenticated device transport. Construct this with the
 * device's verified owner and Pod binding. The request body belongs in this
 * database only; schedulers and Pod writers consume the receipt, not the request.
 */
export class LocalRunDispatchStore {
  private readonly scopeKey: string;

  public constructor(private readonly db: SqliteDatabase, private readonly scope: RunProjectionScope) {
    this.scopeKey = runExecutionScopeKey(scope);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS local_run_outgoing (
        scope TEXT NOT NULL, request_id TEXT NOT NULL, run_id TEXT NOT NULL,
        target_device_id TEXT NOT NULL, body TEXT, body_digest TEXT NOT NULL, projection TEXT NOT NULL,
        attempt_id TEXT,
        PRIMARY KEY (scope, request_id), UNIQUE (scope, run_id)
      );
      CREATE TABLE IF NOT EXISTS local_run_accepted (
        scope TEXT NOT NULL, request_id TEXT NOT NULL, run_id TEXT NOT NULL,
        target_device_id TEXT NOT NULL, body TEXT NOT NULL, body_digest TEXT NOT NULL, projection TEXT NOT NULL,
        attempt_id TEXT NOT NULL, projection_initialized INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (scope, request_id), UNIQUE (scope, run_id)
      );
      CREATE INDEX IF NOT EXISTS local_run_accepted_thread
        ON local_run_accepted (scope, json_extract(projection, '$.thread'));
      CREATE TABLE IF NOT EXISTS local_run_native_submission (
        scope TEXT NOT NULL, request_id TEXT NOT NULL,
        conversation_id INTEGER NOT NULL, submission_id INTEGER, terminal_projected INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (scope, request_id),
        UNIQUE (scope, conversation_id, submission_id)
      );
      CREATE TABLE IF NOT EXISTS local_run_approval_retry (
        scope TEXT NOT NULL, request_id TEXT NOT NULL, attempt_id TEXT NOT NULL,
        PRIMARY KEY (scope, request_id)
      );
      CREATE TABLE IF NOT EXISTS local_run_acp_started (
        scope TEXT NOT NULL, request_id TEXT NOT NULL, attempt_id TEXT NOT NULL, finished INTEGER NOT NULL DEFAULT 0,
        failure_reason TEXT,
        PRIMARY KEY (scope, request_id)
      );
      CREATE TABLE IF NOT EXISTS local_run_worker_messages (
        scope TEXT NOT NULL, run_id TEXT NOT NULL, message_id TEXT NOT NULL,
        text TEXT NOT NULL, status TEXT NOT NULL,
        claimed_by TEXT, claimed_attempt_id TEXT, replied_attempt_id TEXT,
        reply TEXT, created_seq INTEGER NOT NULL,
        PRIMARY KEY (scope, run_id, message_id)
      );
      CREATE INDEX IF NOT EXISTS local_run_worker_messages_claim
        ON local_run_worker_messages (scope, run_id, claimed_by, created_seq);
    `);
    // Existing devices predate the typed failure reason. Add the nullable
    // column in place; every unrelated history row keeps `NULL`.
    if (!this.db.prepare<{ name: string }>('PRAGMA table_info(local_run_acp_started)').all()
      .some(column => column.name === 'failure_reason')) {
      this.db.exec('ALTER TABLE local_run_acp_started ADD COLUMN failure_reason TEXT');
    }
  }

  /** The origin persists before delivery. An acknowledged request is never made pending again. */
  public stage(request: LocalRunDispatch): void {
    const { digest, projection } = validateDispatch(request, this.scope.podIri);
    this.db.transaction(() => {
      this.db.prepare(`
        INSERT INTO local_run_outgoing (scope, request_id, run_id, target_device_id, body, body_digest, projection)
        VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING
      `).run(this.scopeKey, request.requestId, request.runId, request.targetDeviceId, request.body, digest, projection);
      requireSameDispatch(this.outgoing(request.requestId), request, digest, projection);
    })();
  }

  public pendingTo(targetDeviceId: string): LocalRunDispatch | undefined {
    const row = this.db.prepare<StoredDispatch>(`
      SELECT * FROM local_run_outgoing
      WHERE scope = ? AND target_device_id = ? AND attempt_id IS NULL
      ORDER BY rowid LIMIT 1
    `).get(this.scopeKey, targetDeviceId);
    return row && row.body !== null ? {
      requestId: row.request_id, runId: row.run_id, targetDeviceId: row.target_device_id, body: row.body,
      projection: readProjectionSeed(row.projection, this.scope.podIri),
    } : undefined;
  }

  public pendingProjection(requestId: string): PendingLocalRunDispatch | undefined {
    const row = this.db.prepare<StoredProjection>(`
      SELECT request_id, run_id, target_device_id, projection
      FROM local_run_outgoing WHERE scope = ? AND request_id = ? AND attempt_id IS NULL
    `).get(this.scopeKey, requestId);
    return row && readOutgoingProjection(row, this.scope.podIri);
  }

  public pendingProjections(): PendingLocalRunDispatch[] {
    return this.db.prepare<StoredProjection>(`
      SELECT request_id, run_id, target_device_id, projection
      FROM local_run_outgoing WHERE scope = ? AND attempt_id IS NULL ORDER BY rowid
    `).all(this.scopeKey).map(row => readOutgoingProjection(row, this.scope.podIri));
  }

  /** Reconnect may resume all retained targets without the original request in memory. */
  public pendingTargets(): string[] {
    return this.db.prepare<{ target_device_id: string }>(`
      SELECT DISTINCT target_device_id FROM local_run_outgoing
      WHERE scope = ? AND attempt_id IS NULL ORDER BY target_device_id
    `).all(this.scopeKey).map(row => row.target_device_id);
  }

  /** An exact target receipt removes the origin's local copy in the same commit. */
  public acknowledge(receipt: LocalRunDispatchReceipt): void {
    this.db.transaction(() => {
      const row = this.outgoing(receipt.requestId);
      if (!row || row.run_id !== receipt.runId || row.target_device_id !== receipt.targetDeviceId ||
          !isDispatchLabel(receipt.attemptId) || (row.attempt_id !== null && receipt.attemptId !== row.attempt_id)) {
        throw new Error('Run receipt does not match the pending dispatch');
      }
      this.db.prepare(`
        UPDATE local_run_outgoing SET attempt_id = ?, body = NULL
        WHERE scope = ? AND request_id = ?
      `).run(receipt.attemptId, this.scopeKey, receipt.requestId);
    })();
  }

  /** View confirmed delivery without reopening the staged input. */
  public outgoingReceipt(requestId: string): LocalRunDispatchReceipt | undefined {
    const row = this.outgoing(requestId);
    return row?.attempt_id ? receiptFor(row) : undefined;
  }

  /** Acknowledge only after the executing device has committed this Run and its body. */
  public accept(request: LocalRunDispatch, authority: { webId: string; podIri: string }): LocalRunDispatchReceipt {
    if (authority.webId !== this.scope.webId || normalizeVerifiedPodRoot(authority.podIri) !== normalizeVerifiedPodRoot(this.scope.podIri) ||
        request.targetDeviceId !== this.scope.deviceId) {
      throw new Error('Run dispatch is outside this execution device scope');
    }
    const { digest, projection, seed } = validateDispatch(request, this.scope.podIri);
    return this.db.transaction(() => {
      // Resolve an unchanged replay before allowing newer Runs to attach to the same thread.
      const replay = this.incoming(request.requestId);
      if (replay) return receiptFor(requireSameDispatch(replay, request, digest, projection));
      const existing = this.localThreadBinding(seed.thread, this.scope);
      if (existing && (seed.workspace !== existing.workspace || seed.runner !== existing.runner)) {
        throw new Error('Local thread belongs to another workspace or execution runtime');
      }
      if (seed.continueFrom && seed.runner === 'pi:pi') {
        this.requirePiPredecessor(seed, seed.continueFrom);
      }
      if (seed.continueFrom && seed.runner.startsWith('acp:')) this.requireAcpPredecessor(seed);
      this.db.prepare(`
        INSERT INTO local_run_accepted (scope, request_id, run_id, target_device_id, body, body_digest, projection, attempt_id)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING
      `).run(this.scopeKey, request.requestId, request.runId, request.targetDeviceId, request.body, digest, projection, randomUUID());
      const row = requireSameDispatch(this.incoming(request.requestId), request, digest, projection);
      return receiptFor(row);
    })();
  }

  public receipt(requestId: string): LocalRunDispatchReceipt | undefined {
    const row = this.incoming(requestId);
    return row && receiptFor(row);
  }

  /** Resolve the established native conversation without creating a replacement. */
  public continuationConversation(receipt: LocalRunDispatchReceipt): number | undefined {
    this.assertAccepted(receipt);
    const { seed } = this.requireProjection(receipt.runId, this.scope);
    return seed.continueFrom && seed.runner === 'pi:pi' ? this.requirePiPredecessor(seed, seed.continueFrom) : undefined;
  }

  /** A native continuation must reference a locally settled ACP attempt. */
  public requireAcpPredecessor(seed: LocalRunProjectionSeed): LocalRunDispatchReceipt {
    const source = seed.continueFrom && this.readProjection('run_id', seed.continueFrom, this.scope);
    const receipt = source && source.receipt;
    if (source && receipt && sameConversationSeed(source.seed, seed) &&
        this.db.prepare(`SELECT 1 FROM local_run_acp_started WHERE scope = ? AND request_id = ? AND attempt_id = ? AND finished = 1`)
          .get(this.scopeKey, receipt.requestId, receipt.attemptId)) {
      return receipt;
    }
    throw new Error('The original native execution has not settled on this device');
  }

  private requirePiPredecessor(seed: LocalRunProjectionSeed, runId: string): number {
    const submission = confirmedPiSubmission(this.db, this.scopeKey, { ...seed, continueFrom: runId });
    if (submission) return submission.conversationId;
    throw new Error('The selected local Pi conversation has not been established on this device');
  }

  public receiptForScope(requestId: string, scope: RunProjectionScope): LocalRunDispatchReceipt | undefined {
    if (runExecutionScopeKey(scope) !== this.scopeKey) throw new Error('Run receipt is outside this execution device scope');
    return this.receipt(requestId);
  }

  public scheduledReceiptForScope(requestId: string, scope: RunProjectionScope): ScheduledLocalRunReceipt | undefined {
    const admitted = this.readProjection('request_id', requestId, scope);
    if (!admitted) return undefined;
    const { receipt, seed: { thread, workspace, runner, createdAt, specification } } = admitted;
    return { ...receipt, projection: { thread, workspace, runner, createdAt, ...(specification !== undefined && { specification }) } };
  }

  public hasAcceptedTask(task: string, scope: RunProjectionScope): boolean {
    if (runExecutionScopeKey(scope) !== this.scopeKey) throw new Error('Task is outside this execution device scope');
    return this.db.prepare(`
      SELECT 1 FROM local_run_accepted WHERE scope = ? AND json_extract(projection, '$.task') = ? LIMIT 1
    `).get(this.scopeKey, task) !== undefined;
  }

  /** Reads acceptance metadata without touching the saved prompt or starting a turn. */
  public findProjection(runId: string, scope: RunProjectionScope): AcceptedLocalRunProjection | undefined {
    return this.readProjection('run_id', runId, scope);
  }

  public requireProjection(runId: string, scope: RunProjectionScope): AcceptedLocalRunProjection {
    const admitted = this.findProjection(runId, scope);
    if (!admitted) throw new Error('Local Run has not been durably accepted');
    return admitted;
  }

  private readProjection(column: 'request_id' | 'run_id', id: string, scope: RunProjectionScope): AcceptedLocalRunProjection | undefined {
    if (runExecutionScopeKey(scope) !== this.scopeKey) throw new Error('Run receipt is outside this execution device scope');
    const row = this.db.prepare<Pick<StoredDispatch, 'request_id' | 'run_id' | 'target_device_id' | 'attempt_id' | 'projection'>>(`
      SELECT request_id, run_id, target_device_id, attempt_id, projection
      FROM local_run_accepted WHERE scope = ? AND ${column} = ?
    `).get(this.scopeKey, id);
    return row && { receipt: receiptFor(row), seed: readProjectionSeed(row.projection, this.scope.podIri) };
  }

  /** Check only the accepted attempt selected by the native tool binding. */
  public isProjectionInitialized(runId: string, attemptId: string): boolean {
    const row = this.db.prepare<{ projection_initialized: number }>(`
      SELECT projection_initialized FROM local_run_accepted
      WHERE scope = ? AND run_id = ? AND attempt_id = ?
    `).get(this.scopeKey, runId, attemptId);
    if (!row) throw new Error('Run projection is not bound to this execution attempt');
    return row.projection_initialized === 1;
  }

  public nextUnprojectedRun(): string | undefined {
    return this.db.prepare<{ run_id: string }>(`
      SELECT run_id FROM local_run_accepted WHERE scope = ? AND projection_initialized = 0 ORDER BY rowid LIMIT 1
    `).get(this.scopeKey)?.run_id;
  }

  public localConversationBinding(receipt: LocalRunDispatchReceipt): LocalRunConversationBinding {
    const accepted = this.requireProjection(receipt.runId, this.scope);
    if (accepted.receipt.requestId !== receipt.requestId || accepted.receipt.attemptId !== receipt.attemptId ||
        accepted.receipt.targetDeviceId !== receipt.targetDeviceId) {
      throw new Error('Conversation is not bound to the accepted Run');
    }
    const { thread, workspace, runner } = accepted.seed;
    return { scopeKey: this.scopeKey, thread, workspace, runner };
  }

  /** The current device can read only a Thread it durably accepted for this scope. */
  public localThreadBinding(thread: string, scope: RunProjectionScope): LocalRunConversationBinding | undefined {
    if (runExecutionScopeKey(scope) !== this.scopeKey) throw new Error('Thread is outside this execution device scope');
    const seed = this.db.prepare<Pick<LocalRunProjectionSeed, 'workspace' | 'runner'>>(`
      SELECT json_extract(projection, '$.workspace') AS workspace, json_extract(projection, '$.runner') AS runner
      FROM local_run_accepted WHERE scope = ? AND json_extract(projection, '$.thread') = ?
      ORDER BY rowid LIMIT 1
    `).get(this.scopeKey, thread);
    return seed && { scopeKey: this.scopeKey, thread, ...seed };
  }

  /** A successful Pod write or read-back confirms the initial projection. */
  public confirmProjectionInitialized(receipt: LocalRunDispatchReceipt): void {
    const result = this.db.prepare(`
      UPDATE local_run_accepted SET projection_initialized = 1
      WHERE scope = ? AND request_id = ? AND run_id = ? AND target_device_id = ? AND attempt_id = ?
    `).run(this.scopeKey, receipt.requestId, receipt.runId, receipt.targetDeviceId, receipt.attemptId);
    if (result.changes !== 1) throw new Error('Pod projection is not bound to the accepted Run');
  }

  /** Reopening this database yields the same request and attempt after a lost submission acknowledgement. */
  public nextAccepted(afterRequestId?: string): AcceptedLocalRun | undefined {
    const row = this.db.prepare<StoredDispatch>(`
      SELECT accepted.* FROM local_run_accepted AS accepted
      LEFT JOIN local_run_native_submission AS native
        ON native.scope = accepted.scope AND native.request_id = accepted.request_id
      WHERE accepted.scope = ? AND native.submission_id IS NULL
        AND (json_extract(accepted.projection, '$.runner') = 'pi' OR json_extract(accepted.projection, '$.runner') LIKE 'pi:%')
        AND accepted.rowid > COALESCE((
          SELECT rowid FROM local_run_accepted WHERE scope = ? AND request_id = ?
        ), 0)
      ORDER BY accepted.rowid LIMIT 1
    `).get(this.scopeKey, this.scopeKey, afterRequestId ?? null);
    return row && row.body !== null ? { ...receiptFor(row), body: row.body } : undefined;
  }

  public nextAcceptedAcp(after = 0): (AcceptedLocalRun & { seed: LocalRunProjectionSeed; sequence: number }) | undefined {
    const row = this.db.prepare<StoredDispatch & { sequence: number }>(`
      SELECT accepted.*, accepted.rowid AS sequence FROM local_run_accepted AS accepted
      LEFT JOIN local_run_acp_started AS started USING (scope, request_id)
      WHERE accepted.scope = ? AND accepted.rowid > ? AND started.request_id IS NULL
        AND json_extract(accepted.projection, '$.runner') LIKE 'acp:%'
      ORDER BY accepted.rowid LIMIT 1
    `).get(this.scopeKey, after);
    if (!row || row.body === null) return undefined;
    return { ...receiptFor(row), body: row.body, seed: readProjectionSeed(row.projection, this.scope.podIri), sequence: row.sequence };
  }

  /** A committed launch claim is never retried automatically, even when its process is lost. */
  public beginAcp(receipt: LocalRunDispatchReceipt, project: () => void): boolean {
    return this.db.transaction(() => {
      const accepted = this.requireProjection(receipt.runId, this.scope);
      this.assertAccepted(receipt);
      if (!accepted.seed.runner.startsWith('acp:')) throw new Error('Run does not belong to ACP');
      const inserted = this.db.prepare(`
        INSERT INTO local_run_acp_started (scope, request_id, attempt_id) VALUES (?, ?, ?)
        ON CONFLICT DO NOTHING
      `).run(this.scopeKey, receipt.requestId, receipt.attemptId);
      if (inserted.changes !== 1) return false;
      project();
      return true;
    })();
  }

  public unfinishedAcp(): LocalRunDispatchReceipt[] {
    return this.db.prepare<StoredDispatch>(`
      SELECT accepted.request_id, accepted.run_id, accepted.target_device_id, accepted.attempt_id
      FROM local_run_acp_started AS started JOIN local_run_accepted AS accepted USING (scope, request_id, attempt_id)
      WHERE started.scope = ? AND started.finished = 0 ORDER BY accepted.rowid
    `).all(this.scopeKey).map(receiptFor);
  }

  public finishAcp(receipt: LocalRunDispatchReceipt, project: () => void,
    failureReason?: AgentRuntimeFailureReason): void {
    if (failureReason !== undefined && !isAgentRuntimeFailureReason(failureReason)) {
      throw new Error('Invalid native ACP failure reason');
    }
    this.db.transaction(() => {
      this.assertAccepted(receipt);
      const changed = this.db.prepare(`
        UPDATE local_run_acp_started SET finished = 1, failure_reason = ?
        WHERE scope = ? AND request_id = ? AND attempt_id = ? AND finished = 0
      `).run(failureReason ?? null, this.scopeKey, receipt.requestId, receipt.attemptId);
      if (changed.changes === 1) project();
    })();
  }

  /**
   * The typed terminal failure of this exact accepted Run attempt, if any.
   *
   * Only the allowlisted constant is returned; a legacy row, a stale attempt or
   * another Run never yields one. Authorship is the ACP start/finish claim, so
   * the value cannot be inferred from a message or a later vendor state.
   */
  public acpFailureReason(runId: string, scope: RunProjectionScope): AgentRuntimeFailureReason | undefined {
    const accepted = this.findProjection(runId, scope);
    if (!accepted) return undefined;
    const row = this.db.prepare<{ failure_reason: string | null }>(`
      SELECT started.failure_reason FROM local_run_acp_started AS started
      JOIN local_run_accepted AS accepted USING (scope, request_id, attempt_id)
      WHERE started.scope = ? AND started.request_id = ? AND started.attempt_id = ? AND started.finished = 1
    `).get(this.scopeKey, accepted.receipt.requestId, accepted.receipt.attemptId);
    return isAgentRuntimeFailureReason(row?.failure_reason) ? row.failure_reason : undefined;
  }

  /** Pin the target conversation before entering Pi's independent transaction. */
  public bindSubmissionConversation(receipt: LocalRunDispatchReceipt, conversationId: number): number {
    if (!isNativeId(conversationId)) throw new Error('Invalid Pi conversation id');
    return this.db.transaction(() => {
      this.assertAccepted(receipt);
      this.db.prepare(`
        INSERT INTO local_run_native_submission (scope, request_id, conversation_id)
        VALUES (?, ?, ?) ON CONFLICT (scope, request_id) DO NOTHING
      `).run(this.scopeKey, receipt.requestId, conversationId);
      return this.nativeSubmission(receipt.requestId)!.conversation_id;
    })();
  }

  public boundConversation(receipt: LocalRunDispatchReceipt): number | undefined {
    this.assertAccepted(receipt);
    return this.nativeSubmission(receipt.requestId)?.conversation_id;
  }

  /** Save the native submission id after Pi commits the stable request id. */
  public confirmSubmission(receipt: LocalRunDispatchReceipt, native: LocalRunNativeSubmission): void {
    if (!isNativeId(native.conversationId) || !isNativeId(native.submissionId)) {
      throw new Error('Invalid Pi submission identity');
    }
    this.db.transaction(() => {
      this.assertAccepted(receipt);
      const result = this.db.prepare(`
        UPDATE local_run_native_submission SET submission_id = ?
        WHERE scope = ? AND request_id = ? AND conversation_id = ? AND (submission_id IS NULL OR submission_id = ?)
      `).run(native.submissionId, this.scopeKey, receipt.requestId, native.conversationId, native.submissionId);
      if (result.changes !== 1) throw new Error('Pi submission does not match the bound Run conversation');
      // Pi now owns the input. Keep the receipt and digest for retries.
      this.db.prepare(`
        UPDATE local_run_accepted SET body = '' WHERE scope = ? AND request_id = ?
      `).run(this.scopeKey, receipt.requestId);
    })();
  }

  public confirmedSubmission(receipt: LocalRunDispatchReceipt): LocalRunNativeSubmission | undefined {
    this.assertAccepted(receipt);
    const native = this.nativeSubmission(receipt.requestId);
    return native?.submission_id == null ? undefined : {
      conversationId: native.conversation_id, submissionId: native.submission_id,
    };
  }

  /** Scope-local native runs that still need to be observed after restart. */
  public pendingNativeProjections(): LocalRunProjectionBinding[] {
    return this.pendingNativeBindings().map(({ attemptId: _attemptId, ...binding }) => binding);
  }

  /**
   * Admitted native submissions that may still be authorized to stop.
   *
   * The accepted Run and its exact attempt identify each row; the native
   * conversation and submission stay local and are passed only to the writer.
   * A terminal projection is already settled and never needs cancellation.
   */
  public pendingNativeCancellations(): LocalRunCancellationBinding[] {
    return this.pendingNativeBindings();
  }

  private pendingNativeBindings(): LocalRunCancellationBinding[] {
    return this.db.prepare<LocalRunCancellationBinding>(`
      SELECT a.run_id AS runId, a.request_id AS requestId, a.attempt_id AS attemptId,
        n.conversation_id AS conversationId, n.submission_id AS submissionId
      FROM local_run_native_submission AS n
      JOIN local_run_accepted AS a ON a.scope = n.scope AND a.request_id = n.request_id
      WHERE n.scope = ? AND n.submission_id IS NOT NULL AND n.terminal_projected = 0
      ORDER BY a.rowid
    `).all(this.scopeKey);
  }

  /**
   * Local admission pins the conversation before Pi can run a tool. Include
   * those pins even if the native submission acknowledgement has not arrived.
   * The approval tool verifies the active submission and call in Pi storage.
   */
  public approvalCandidates(conversationId: number): LocalRunApprovalCandidate[] {
    if (!isNativeId(conversationId)) throw new Error('Invalid Pi conversation id');
    const rows = this.db.prepare<Omit<LocalRunApprovalBinding, 'submissionId'> & { submissionId: number | null }>(`
      SELECT a.run_id AS runId, a.request_id AS requestId, a.attempt_id AS attemptId,
        n.conversation_id AS conversationId, n.submission_id AS submissionId
      FROM local_run_native_submission AS n
      JOIN local_run_accepted AS a ON a.scope = n.scope AND a.request_id = n.request_id
      WHERE n.scope = ? AND n.conversation_id = ? AND n.terminal_projected = 0
      ORDER BY a.rowid
    `).all(this.scopeKey, conversationId);
    return rows.map(({ submissionId, ...binding }) =>
      submissionId === null ? binding : { ...binding, submissionId });
  }

  /**
   * Attempts whose decided approvals still need a Pod receipt.
   *
   * A run whose terminal projection committed while its delivery receipt was
   * lost is no longer in `pendingNativeProjections`; the retry marker keeps the
   * same exact attempt visible until a later drain confirms the duplicate.
   */
  public pendingApprovalReconciliations(): LocalRunApprovalBinding[] {
    return this.db.prepare<LocalRunApprovalBinding>(`
      SELECT a.run_id AS runId, a.request_id AS requestId, a.attempt_id AS attemptId,
        n.conversation_id AS conversationId, n.submission_id AS submissionId
      FROM local_run_native_submission AS n
      JOIN local_run_accepted AS a ON a.scope = n.scope AND a.request_id = n.request_id
      WHERE n.scope = ? AND n.submission_id IS NOT NULL AND n.terminal_projected = 0
      UNION
      SELECT a.run_id AS runId, a.request_id AS requestId, a.attempt_id AS attemptId,
        n.conversation_id AS conversationId, n.submission_id AS submissionId
      FROM local_run_approval_retry AS r
      JOIN local_run_accepted AS a ON a.scope = r.scope AND a.request_id = r.request_id
      JOIN local_run_native_submission AS n
        ON n.scope = r.scope AND n.request_id = r.request_id AND n.submission_id IS NOT NULL
      WHERE r.scope = ? AND r.attempt_id = a.attempt_id
      ORDER BY requestId
    `).all(this.scopeKey, this.scopeKey);
  }

  /** Keep this exact attempt eligible for another approval drain. */
  public markApprovalReconciliationPending(requestId: string, attemptId: string): void {
    const row = this.incoming(requestId);
    if (!row || row.attempt_id !== attemptId) throw new Error('Approval retry is not bound to the accepted Run');
    this.db.prepare(`
      INSERT INTO local_run_approval_retry (scope, request_id, attempt_id) VALUES (?, ?, ?)
      ON CONFLICT (scope, request_id) DO UPDATE SET attempt_id = excluded.attempt_id
    `).run(this.scopeKey, requestId, attemptId);
  }

  /** The exact attempt's decided approvals were receipted; stop resynchronizing it. */
  public clearApprovalReconciliation(requestId: string, attemptId: string): void {
    this.db.prepare(`
      DELETE FROM local_run_approval_retry
      WHERE scope = ? AND request_id = ? AND attempt_id = ?
    `).run(this.scopeKey, requestId, attemptId);
  }

  /** This can only be advanced after the terminal status is durable in the outbox. */
  public confirmTerminalProjection(binding: LocalRunProjectionBinding): void {
    const result = this.db.prepare(`
      UPDATE local_run_native_submission SET terminal_projected = 1
      WHERE scope = ? AND request_id = ? AND conversation_id = ? AND submission_id = ?
        AND EXISTS (
          SELECT 1 FROM local_run_accepted WHERE scope = ? AND request_id = ? AND run_id = ?
        )
    `).run(this.scopeKey, binding.requestId, binding.conversationId, binding.submissionId,
      this.scopeKey, binding.requestId, binding.runId);
    if (result.changes !== 1) throw new Error('Terminal projection does not match the native Run binding');
  }

  /** Enqueue a message in the Harness-neutral device inbox keyed by (runId, deviceId, messageId). */
  public acceptWorkerMessage(input: {
    runId: string;
    messageId: string;
    text: string;
    active: boolean;
  }): LocalWorkerMessageReceipt {
    if (!isWorkerMessageId(input.messageId) || !input.text.trim() || Buffer.byteLength(input.text, 'utf8') > 4096) {
      throw new Error('Invalid Worker message');
    }
    return this.db.transaction((): LocalWorkerMessageReceipt => {
      const accepted = this.incomingByRunId(input.runId);
      if (!accepted) return { status: 'closed' };
      const existing = this.workerMessageRow(input.runId, input.messageId);
      if (existing) {
        if (existing.text !== input.text) {
          throw new Error('Worker message ID already names different text');
        }
        if (existing.reply !== null) return { status: 'replied', reply: existing.reply };
        if (!input.active) return { status: 'closed' };
        if (existing.status === 'received') return { status: 'received' };
        return { status: 'queued' };
      }
      if (!input.active) return { status: 'closed' };
      const stats = this.db.prepare<{ count: number; max_seq: number | null }>(`
        SELECT COUNT(*) AS count, MAX(created_seq) AS max_seq
        FROM local_run_worker_messages WHERE scope = ? AND run_id = ?
      `).get(this.scopeKey, input.runId);
      if ((stats?.count ?? 0) >= 32) {
        throw new Error('Worker message inbox limit reached');
      }
      const nextSeq = (stats?.max_seq ?? 0) + 1;
      this.db.prepare(`
        INSERT INTO local_run_worker_messages (
          scope, run_id, message_id, text, status, claimed_by, claimed_attempt_id, replied_attempt_id, reply, created_seq
        ) VALUES (?, ?, ?, ?, 'queued', NULL, NULL, NULL, NULL, ?)
      `).run(this.scopeKey, input.runId, input.messageId, input.text, nextSeq);
      return { status: 'queued' };
    })();
  }

  /** Read message receipt from the Harness-neutral device inbox without coupling identity to attemptId. */
  public readWorkerMessageReceipt(input: {
    runId: string;
    messageId: string;
    active: boolean;
  }): LocalWorkerMessageReceipt {
    if (!isWorkerMessageId(input.messageId)) return { status: 'missing' };
    const accepted = this.incomingByRunId(input.runId);
    if (!accepted) return { status: 'missing' };
    const row = this.workerMessageRow(input.runId, input.messageId);
    if (!row) return { status: 'missing' };
    if (row.reply !== null) return { status: 'replied', reply: row.reply };
    if (!input.active) return { status: 'closed' };
    if (row.status === 'received') return { status: 'received' };
    return { status: 'queued' };
  }

  /**
   * Claim queued Worker messages idempotently by (runId, claimKey).
   *
   * If a Harness crashes after SQLite marks messages `received` under `claimKey`
   * but before the Harness persists its tool result, replaying with the same
   * `claimKey` returns the exact same batch of messages.
   */
  public readWorkerMessages(input: {
    runId: string;
    attemptId: string;
    claimKey: string;
    limit?: number;
  }): ClaimedWorkerMessage[] {
    if (!isDispatchLabel(input.attemptId) || !isDispatchLabel(input.claimKey)) {
      throw new Error('Invalid Worker message read claim');
    }
    const limit = Math.max(1, Math.min(32, Math.floor(input.limit ?? 4)));
    return this.db.transaction((): ClaimedWorkerMessage[] => {
      const accepted = this.incomingByRunId(input.runId);
      if (!accepted || accepted.attempt_id !== input.attemptId) {
        throw new Error('Stale execution attempt cannot read Worker messages');
      }
      const prior = this.db.prepare<Pick<StoredWorkerMessage, 'message_id' | 'text'>>(`
        SELECT message_id, text FROM local_run_worker_messages
        WHERE scope = ? AND run_id = ? AND claimed_by = ?
        ORDER BY created_seq ASC
      `).all(this.scopeKey, input.runId, input.claimKey);
      if (prior.length > 0) {
        return prior.map(row => ({ messageId: row.message_id, text: row.text }));
      }
      const next = this.db.prepare<Pick<StoredWorkerMessage, 'message_id' | 'text'>>(`
        SELECT message_id, text FROM local_run_worker_messages
        WHERE scope = ? AND run_id = ? AND status = 'queued'
        ORDER BY created_seq ASC LIMIT ?
      `).all(this.scopeKey, input.runId, limit);
      if (next.length === 0) return [];
      const mark = this.db.prepare(`
        UPDATE local_run_worker_messages
        SET status = 'received', claimed_by = ?, claimed_attempt_id = ?
        WHERE scope = ? AND run_id = ? AND message_id = ? AND status = 'queued'
      `);
      for (const row of next) {
        mark.run(input.claimKey, input.attemptId, this.scopeKey, input.runId, row.message_id);
      }
      return next.map(row => ({ messageId: row.message_id, text: row.text }));
    })();
  }

  /**
   * Record a Worker reply with active-attempt write fencing.
   *
   * Inbox and receipt identity exclude `attemptId`, but only the currently
   * active execution attempt may write a reply; stale zombie Harness attempts
   * are rejected.
   */
  public replyWorkerMessage(input: {
    runId: string;
    attemptId: string;
    messageId: string;
    reply: string;
  }): void {
    if (!isDispatchLabel(input.attemptId) || !isWorkerMessageId(input.messageId) ||
        !input.reply.trim() || Buffer.byteLength(input.reply, 'utf8') > 4096) {
      throw new Error('Invalid Worker message reply');
    }
    this.db.transaction(() => {
      const accepted = this.incomingByRunId(input.runId);
      if (!accepted || accepted.attempt_id !== input.attemptId) {
        throw new Error('Stale execution attempt cannot reply to Worker message');
      }
      const row = this.workerMessageRow(input.runId, input.messageId);
      if (!row || (row.status !== 'received' && row.status !== 'replied')) {
        throw new Error('Read the Worker message before replying');
      }
      if (row.reply !== null && row.reply !== input.reply) {
        throw new Error('Worker message already has a different reply');
      }
      if (row.reply === input.reply) return;
      this.db.prepare(`
        UPDATE local_run_worker_messages
        SET status = 'replied', reply = ?, replied_attempt_id = ?
        WHERE scope = ? AND run_id = ? AND message_id = ?
      `).run(input.reply, input.attemptId, this.scopeKey, input.runId, input.messageId);
    })();
  }

  /**
   * Advance a Run to a new same-environment Harness attempt and reset any
   * `received && reply IS NULL` inbox messages back to `queued` so the new
   * Harness attempt can claim and answer them. Already `replied` messages are
   * preserved unchanged.
   */
  public handoffWorkerInboxToAttempt(input: {
    runId: string;
    newAttemptId: string;
    newRunner?: string;
  }): { previousAttemptId: string; resetMessageIds: string[]; pendingMessageIds: string[] } {
    if (!isDispatchLabel(input.newAttemptId)) {
      throw new Error('Invalid replacement execution attempt');
    }
    return this.db.transaction(() => {
      const accepted = this.incomingByRunId(input.runId);
      if (!accepted?.attempt_id) {
        throw new Error('Local Run has not been durably accepted');
      }
      const previousAttemptId = accepted.attempt_id;
      const acceptedSeed = readProjectionSeed(accepted.projection, this.scope.podIri);
      if (acceptedSeed.specification !== undefined &&
          (input.newAttemptId !== previousAttemptId || (input.newRunner !== undefined && input.newRunner !== acceptedSeed.runner))) {
        throw new Error('A specification-tracked Run cannot replace its original execution attempt');
      }
      let nextProjection = accepted.projection;
      if (input.newRunner !== undefined) {
        const seed = validateProjectionSeed({
          ...acceptedSeed,
          runner: input.newRunner,
        });
        nextProjection = JSON.stringify(seed);
      }
      this.db.prepare(`
        UPDATE local_run_accepted SET attempt_id = ?, projection = ?
        WHERE scope = ? AND request_id = ?
      `).run(input.newAttemptId, nextProjection, this.scopeKey, accepted.request_id);
      const unreplied = this.db.prepare<{ message_id: string }>(`
        SELECT message_id FROM local_run_worker_messages
        WHERE scope = ? AND run_id = ? AND status = 'received' AND reply IS NULL
          AND (claimed_attempt_id IS NULL OR claimed_attempt_id != ?)
        ORDER BY created_seq ASC
      `).all(this.scopeKey, input.runId, input.newAttemptId);
      if (unreplied.length > 0) {
        this.db.prepare(`
          UPDATE local_run_worker_messages
          SET status = 'queued', claimed_by = NULL, claimed_attempt_id = NULL
          WHERE scope = ? AND run_id = ? AND status = 'received' AND reply IS NULL
            AND (claimed_attempt_id IS NULL OR claimed_attempt_id != ?)
        `).run(this.scopeKey, input.runId, input.newAttemptId);
      }
      const pending = this.db.prepare<{ message_id: string }>(`
        SELECT message_id FROM local_run_worker_messages
        WHERE scope = ? AND run_id = ? AND status = 'queued'
        ORDER BY created_seq ASC
      `).all(this.scopeKey, input.runId);
      return {
        previousAttemptId,
        resetMessageIds: unreplied.map(row => row.message_id),
        pendingMessageIds: pending.map(row => row.message_id),
      };
    })();
  }

  private assertAccepted(receipt: LocalRunDispatchReceipt): void {
    const row = this.incoming(receipt.requestId);
    if (!row || row.run_id !== receipt.runId || row.target_device_id !== receipt.targetDeviceId ||
        row.attempt_id !== receipt.attemptId) {
      throw new Error('Submission is not bound to the accepted Run');
    }
  }

  private nativeSubmission(requestId: string): StoredNativeSubmission | undefined {
    return this.db.prepare<StoredNativeSubmission>(`
      SELECT conversation_id, submission_id FROM local_run_native_submission WHERE scope = ? AND request_id = ?
    `).get(this.scopeKey, requestId);
  }

  private outgoing(requestId: string): StoredDispatch | undefined {
    return this.db.prepare<StoredDispatch>('SELECT * FROM local_run_outgoing WHERE scope = ? AND request_id = ?')
      .get(this.scopeKey, requestId);
  }

  private incoming(requestId: string): StoredDispatch | undefined {
    return this.db.prepare<StoredDispatch>('SELECT * FROM local_run_accepted WHERE scope = ? AND request_id = ?')
      .get(this.scopeKey, requestId);
  }

  private incomingByRunId(runId: string): StoredDispatch | undefined {
    return this.db.prepare<StoredDispatch>('SELECT * FROM local_run_accepted WHERE scope = ? AND run_id = ?')
      .get(this.scopeKey, runId);
  }

  private workerMessageRow(runId: string, messageId: string): StoredWorkerMessage | undefined {
    return this.db.prepare<StoredWorkerMessage>(`
      SELECT message_id, text, status, claimed_by, claimed_attempt_id, replied_attempt_id, reply, created_seq
      FROM local_run_worker_messages WHERE scope = ? AND run_id = ? AND message_id = ?
    `).get(this.scopeKey, runId, messageId);
  }
}

/**
 * The exact accepted Pi predecessor and the native submission Pi acknowledged.
 *
 * This reads acceptance metadata only; it neither opens the conversation nor
 * starts a turn, so a preflight can ask it of a read-only database handle.
 */
function confirmedPiSubmission(
  db: SqliteDatabase, scopeKey: string, seed: LocalRunProjectionSeed,
): LocalRunNativeSubmission | undefined {
  const runId = seed.continueFrom;
  if (!runId) return undefined;
  const source = db.prepare<Pick<StoredDispatch, 'request_id' | 'attempt_id' | 'projection'>>(`
    SELECT request_id, attempt_id, projection FROM local_run_accepted
    WHERE scope = ? AND run_id = ?
  `).get(scopeKey, runId);
  if (!source?.attempt_id) return undefined;
  if (!sameConversationSeed(JSON.parse(source.projection) as LocalRunProjectionSeed, seed)) return undefined;
  const native = db.prepare<StoredNativeSubmission>(`
    SELECT conversation_id, submission_id FROM local_run_native_submission
    WHERE scope = ? AND request_id = ?
  `).get(scopeKey, source.request_id);
  return native?.submission_id == null ? undefined : {
    conversationId: native.conversation_id, submissionId: native.submission_id,
  };
}

/**
 * Bodyless contract for a Pi continuation.
 *
 * The target device must already have accepted the exact canonical predecessor
 * for the same thread, workspace, runner and scope, and Pi must have
 * acknowledged its native submission. The caller's continuation Run is not
 * persisted, admitted, projected or handed to Pi here.
 */
export function requireLocalPiContinuation(
  db: SqliteDatabase, scope: RunProjectionScope, input: PendingLocalRunDispatch,
): void {
  const { projection } = input;
  if (input.targetDeviceId !== scope.deviceId || projection.runner !== 'pi:pi' || !projection.continueFrom) {
    throw new Error('Invalid local Pi continuation');
  }
  if (!confirmedPiSubmission(db, runExecutionScopeKey(scope), projection)) {
    throw new Error('The selected local Pi conversation has not been established on this device');
  }
}

function readOutgoingProjection(row: StoredProjection, podRoot: string): PendingLocalRunDispatch {
  return {
    requestId: row.request_id, runId: row.run_id, targetDeviceId: row.target_device_id,
    projection: readProjectionSeed(row.projection, podRoot),
  };
}

function validateDispatch(request: LocalRunDispatch, podRoot: string): {
  digest: string;
  projection: string;
  seed: LocalRunProjectionSeed;
} {
  const seed = validateLocalRunDispatch(request);
  validateSpecificationScope(seed, podRoot);
  return {
    digest: createHash('sha256').update(request.body).digest('hex'),
    projection: JSON.stringify(seed),
    seed,
  };
}

/** Check the same envelope and projection the writer will persist before opening it. */
export function validateLocalRunDispatch(request: LocalRunDispatch): LocalRunProjectionSeed {
  assertCanonicalRunId(request.runId);
  if (!isDispatchLabel(request.requestId) || !isDispatchLabel(request.targetDeviceId) || typeof request.body !== 'string') {
    throw new Error('Invalid Run dispatch envelope');
  }
  return validateProjectionSeed(request.projection);
}

function validateProjectionSeed(seed: LocalRunProjectionSeed): LocalRunProjectionSeed {
  if (!seed || typeof seed !== 'object') throw new Error('Run dispatch requires projection metadata');
  const { thread, workspace, runner, task, delivery, trigger, createdAt, createThread, continueFrom, specification } = seed;
  if (![thread, workspace, ...[task, delivery, trigger, specification].filter(value => value !== undefined)].every(isRunProjectionIri)) {
    throw new Error('Local Run projection requires shareable resource IRIs');
  }
  if (typeof runner !== 'string' || !/^[a-zA-Z0-9][\w.:-]{0,255}$/u.test(runner) ||
      typeof createdAt !== 'number' || !Number.isFinite(new Date(createdAt * 1000).getTime()) ||
      (createThread !== undefined && createThread !== true) ||
      (continueFrom !== undefined && (typeof continueFrom !== 'string' || createThread ||
        (runner !== 'pi:pi' && !runner.startsWith('acp:'))))) {
    throw new Error('Invalid Run projection metadata');
  }
  if (specification !== undefined) {
    if (!task || runner !== 'pi:pi') throw new Error('Specification tracking requires a Pi Task dispatch');
    // This is syntax and workspace containment only. Durable admission below
    // also checks the trusted Pod root, never a root supplied by the sender.
    assertWorkerSpecificationLocation(specification, workspace, workspace);
  }
  if (continueFrom !== undefined) assertCanonicalRunId(continueFrom);
  return { thread, workspace, runner, task, delivery, trigger, createdAt, createThread, continueFrom, specification };
}

function validateSpecificationScope(seed: LocalRunProjectionSeed, podRoot: string): void {
  if (seed.specification !== undefined) {
    assertWorkerSpecificationLocation(seed.specification, seed.workspace, podRoot);
    if (!isInExecutionPod(seed.task, normalizeVerifiedPodRoot(podRoot))) {
      throw new Error('Specification tracking requires a Task in the execution Pod');
    }
  }
}

function readProjectionSeed(serialized: string, podRoot: string): LocalRunProjectionSeed {
  const seed = validateProjectionSeed(JSON.parse(serialized) as LocalRunProjectionSeed);
  validateSpecificationScope(seed, podRoot);
  return seed;
}

function sameConversationSeed(left: LocalRunProjectionSeed, right: LocalRunProjectionSeed): boolean {
  return left.thread === right.thread && left.workspace === right.workspace && left.runner === right.runner;
}

export function isRunProjectionIri(value: unknown): value is string {
  if (typeof value !== 'string' || value !== value.trim() || !URL.canParse(value)) return false;
  const iri = new URL(value);
  return (iri.protocol === 'https:' || iri.protocol === 'http:') && !iri.username && !iri.password && !iri.search;
}

/** Strict metadata-only contract for publication by the dispatch origin. */
export function parsePendingLocalRun(value: unknown): PendingLocalRunDispatch {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).some(key => !['requestId', 'runId', 'targetDeviceId', 'projection'].includes(key))) {
    throw new Error('Invalid pending Run metadata');
  }
  const pending = value as PendingLocalRunDispatch;
  if (!isDispatchLabel(pending.requestId) || !isDispatchLabel(pending.targetDeviceId)) {
    throw new Error('Invalid pending Run identity');
  }
  assertCanonicalRunId(pending.runId);
  const projection = validateProjectionSeed(pending.projection);
  if (Object.keys(pending.projection).some(key => !Object.prototype.hasOwnProperty.call(projection, key))) {
    throw new Error('Invalid pending Run projection fields');
  }
  return { requestId: pending.requestId, runId: pending.runId, targetDeviceId: pending.targetDeviceId, projection };
}

export function isDispatchInExecutionPod(dispatch: Pick<LocalRunDispatch, 'projection'>, root: string): boolean {
  const { projection } = dispatch;
  if (projection?.specification !== undefined) {
    try {
      validateSpecificationScope(projection, root);
    } catch {
      return false;
    }
  }
  return Boolean(projection && isInExecutionPod(projection.thread, root) && isInExecutionPod(projection.workspace, root) &&
    [projection.task, projection.delivery, projection.trigger].every(value => value === undefined || isInExecutionPod(value, root)));
}

function isInExecutionPod(value: unknown, root: string): boolean {
  if (typeof value !== 'string' || !URL.canParse(value) || /%2f|%5c/iu.test(value)) return false;
  const url = new URL(value);
  return url.href === value && url.href.startsWith(root) && !url.search;
}

function isDispatchLabel(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 256 && value.trim() === value;
}

function isWorkerMessageId(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value);
}

function isNativeId(value: number): boolean {
  return Number.isSafeInteger(value) && value > 0;
}

function requireSameDispatch(
  row: StoredDispatch | undefined, request: LocalRunDispatch, digest: string, projection: string,
): StoredDispatch {
  if (!row || row.run_id !== request.runId || row.target_device_id !== request.targetDeviceId ||
      row.body_digest !== digest || row.projection !== projection) {
    throw new Error('Request id or Run is already bound to another dispatch');
  }
  return row;
}

function receiptFor(
  row: Pick<StoredDispatch, 'request_id' | 'run_id' | 'target_device_id' | 'attempt_id'>,
): LocalRunDispatchReceipt {
  if (!row.attempt_id) throw new Error('Accepted Run is missing its execution attempt');
  return {
    requestId: row.request_id, runId: row.run_id, targetDeviceId: row.target_device_id, attemptId: row.attempt_id,
  };
}
