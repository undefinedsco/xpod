import type { SqliteDatabase } from '../../storage/SqliteRuntime';
import { normalizeVerifiedPodRoot } from '../ai-gateway/pod/PodBaseUrlResolver';
import { runExecutionScopeKey, type RunProjectionScope } from './RunProjectionOutbox';

/**
 * Stable identity of one external Agent conversation in one workspace.
 *
 * `RunProjectionScope` already binds the verified Pod owner and execution device.
 * A native ACP session belongs to exactly one workspace, one registered executor
 * and one conversation inside that binding, so all three are part of the local
 * scope instead of being inferred from a path or a process.
 */
export interface ExternalAgentSessionScope extends RunProjectionScope {
  /** Stable workspace identity, not a process-local working directory. */
  workspaceId: string;
  /** Registered executor id, for example `agy-acp` or `claude-acp`. */
  executorId: string;
  /** Stable Run/thread conversation identity. */
  conversationId: string;
}

/**
 * The currently claimed execution attempt and the native session it may use.
 *
 * `sessionAttemptId` names the attempt that confirmed `nativeSessionId`. When it
 * differs from `attemptId`, the session is inherited from an older attempt in the
 * same scope and can still be replaced by the current attempt. It is never
 * copied: only the immutable native id is carried forward.
 */
export interface ExternalAgentSessionBinding {
  attemptId: string;
  predecessorAttemptId: string | null;
  nativeSessionId: string | null;
  sessionAttemptId: string | null;
}

export type ExternalAgentSessionConflictReason =
  | 'attempt_reused'
  | 'predecessor_mismatch'
  | 'session_mismatch';

/** Claiming a new execution attempt (the `begin` transition). */
export interface ExternalAgentSessionBeginInput {
  /** Opaque Run attempt supplied by the trusted caller. */
  attemptId: string;
  /** The attempt the caller expects to be current, or null for a first claim. */
  expectedPredecessor: string | null;
}

export type ExternalAgentSessionBeginResult =
  | { status: 'claimed'; binding: ExternalAgentSessionBinding }
  | { status: 'duplicate'; binding: ExternalAgentSessionBinding }
  | { status: 'stale'; currentAttemptId: string | null }
  | { status: 'conflict'; currentAttemptId: string | null; reason: ExternalAgentSessionConflictReason };

/** Confirming the native session id for the currently claimed attempt. */
export interface ExternalAgentSessionCommitInput {
  attemptId: string;
  expectedPredecessor: string | null;
  nativeSessionId: string;
}

export type ExternalAgentSessionCommitResult =
  | { status: 'committed'; binding: ExternalAgentSessionBinding }
  | { status: 'duplicate'; binding: ExternalAgentSessionBinding }
  | { status: 'stale'; currentAttemptId: string | null }
  | { status: 'conflict'; currentAttemptId: string | null; reason: ExternalAgentSessionConflictReason };

export type ExternalAgentSessionReadResult =
  | { status: 'current'; binding: ExternalAgentSessionBinding }
  | { status: 'stale'; currentAttemptId: string | null };

interface StoredBinding {
  scope: string;
  web_id: string;
  pod_iri: string;
  device_id: string;
  workspace_id: string;
  executor_id: string;
  conversation_id: string;
  attempt_id: string;
  predecessor_attempt_id: string | null;
  native_session_id: string | null;
  session_attempt_id: string | null;
}

const MAX_ATTEMPT_ID_LENGTH = 256;
const MAX_SESSION_ID_LENGTH = 1024;
const MAX_WORKSPACE_ID_LENGTH = 2048;

/**
 * Local metadata for ACP native sessions shared by AGY, Claude and future ACP
 * executors.
 *
 * Xpod never reads a runtime session/auth file here. The trusted caller owns the
 * native session lifecycle and supplies the workspace, conversation, registered
 * executor, attempt and native session id. This store persists only those
 * identifiers and applies a compare-and-set transition in one SQLite
 * transaction.
 *
 * - `begin` claims a new attempt only when `expectedPredecessor` is the current
 *   attempt (or null before the first claim).
 * - `commit` confirms the native session only for the current attempt, and only
 *   once for a given session. A newer attempt may inherit the confirmed native
 *   session and later replace it with its own.
 * - `read` returns a session only for the currently claimed attempt. An older
 *   attempt gets `stale`, never another attempt's session or executor.
 *
 * The exact same `begin`/`commit` replay is `duplicate` and performs no write.
 */
export class ExternalAgentSessionStore {
  private readonly scopeKey: string;
  private readonly podIri: string;

  public hasConfirmedSession(): boolean {
    return Boolean(this.head()?.native_session_id);
  }

  public constructor(private readonly db: SqliteDatabase, private readonly scope: ExternalAgentSessionScope) {
    this.scopeKey = externalAgentSessionScopeKey(scope);
    this.podIri = normalizeVerifiedPodRoot(scope.podIri);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS external_agent_session_binding (
        scope TEXT PRIMARY KEY,
        web_id TEXT NOT NULL,
        pod_iri TEXT NOT NULL,
        device_id TEXT NOT NULL,
        workspace_id TEXT NOT NULL,
        executor_id TEXT NOT NULL,
        conversation_id TEXT NOT NULL,
        attempt_id TEXT NOT NULL,
        predecessor_attempt_id TEXT,
        native_session_id TEXT,
        session_attempt_id TEXT
      );
      CREATE TABLE IF NOT EXISTS external_agent_session_attempt (
        scope TEXT NOT NULL,
        attempt_id TEXT NOT NULL,
        predecessor_attempt_id TEXT,
        PRIMARY KEY (scope, attempt_id)
      );
    `);
  }

  /** Claim the next execution attempt, conditioned on the expected predecessor. */
  public begin(input: ExternalAgentSessionBeginInput): ExternalAgentSessionBeginResult {
    const attemptId = stableIdentifier(input.attemptId, 'execution attempt', MAX_ATTEMPT_ID_LENGTH);
    const expectedPredecessor = predecessorId(input.expectedPredecessor);
    if (attemptId === expectedPredecessor) {
      throw new Error('External agent execution attempt cannot be its own predecessor');
    }

    return this.db.transaction<[], ExternalAgentSessionBeginResult>(() => {
      const current = this.head();
      if (current?.attempt_id === attemptId) {
        return current.predecessor_attempt_id === expectedPredecessor
          ? { status: 'duplicate', binding: bindingFor(current) }
          : { status: 'conflict', currentAttemptId: current.attempt_id, reason: 'predecessor_mismatch' };
      }
      if (current && expectedPredecessor !== current.attempt_id) {
        return { status: 'stale', currentAttemptId: current.attempt_id };
      }
      if (this.attemptExists(attemptId)) {
        return {
          status: 'conflict', currentAttemptId: current?.attempt_id ?? null, reason: 'attempt_reused',
        };
      }
      if (!current && expectedPredecessor !== null) {
        return { status: 'stale', currentAttemptId: null };
      }

      if (!current) {
        // The primary key is part of the claim: a concurrent first claim wins and
        // this transaction must classify against the committed row instead.
        const inserted = this.db.prepare(`
          INSERT INTO external_agent_session_binding
            (scope, web_id, pod_iri, device_id, workspace_id, executor_id, conversation_id,
             attempt_id, predecessor_attempt_id, native_session_id, session_attempt_id)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL)
          ON CONFLICT (scope) DO NOTHING
        `).run(
          this.scopeKey, this.scope.webId, this.podIri, this.scope.deviceId,
          this.scope.workspaceId, this.scope.executorId, this.scope.conversationId, attemptId,
        );
        if (inserted.changes !== 1) return this.failedBegin(attemptId, expectedPredecessor);
        this.insertAttempt(attemptId, null);
        return {
          status: 'claimed',
          binding: {
            attemptId, predecessorAttemptId: null, nativeSessionId: null, sessionAttemptId: null,
          },
        };
      }

      // The stored attempt is the condition: a head that moved since the read
      // makes this update a no-op instead of overwriting the newer attempt.
      const updated = this.db.prepare(`
        UPDATE external_agent_session_binding
        SET attempt_id = ?, predecessor_attempt_id = ?
        WHERE scope = ? AND attempt_id = ?
      `).run(attemptId, current.attempt_id, this.scopeKey, current.attempt_id);
      if (updated.changes !== 1) return this.failedBegin(attemptId, expectedPredecessor);
      // Record history only after the conditional move succeeded so a lost race
      // cannot leave a consumed attempt id behind.
      this.insertAttempt(attemptId, current.attempt_id);

      return {
        status: 'claimed',
        binding: {
          attemptId,
          predecessorAttemptId: current.attempt_id,
          nativeSessionId: current.native_session_id,
          sessionAttemptId: current.session_attempt_id,
        },
      };
    })();
  }

  /**
   * Confirm the native session id for the current attempt.
   *
   * A session inherited from an older attempt may be confirmed for this attempt
   * or replaced by a newly created one. A session already confirmed by this exact
   * attempt is immutable; repeating the same value is an idempotent `duplicate`.
   */
  public commit(input: ExternalAgentSessionCommitInput): ExternalAgentSessionCommitResult {
    const attemptId = stableIdentifier(input.attemptId, 'execution attempt', MAX_ATTEMPT_ID_LENGTH);
    const expectedPredecessor = predecessorId(input.expectedPredecessor);
    const nativeSessionId = stableIdentifier(input.nativeSessionId, 'native session id', MAX_SESSION_ID_LENGTH);
    if (attemptId === expectedPredecessor) {
      throw new Error('External agent execution attempt cannot be its own predecessor');
    }

    return this.db.transaction<[], ExternalAgentSessionCommitResult>(() => {
      const current = this.head();
      if (!current || current.attempt_id !== attemptId) {
        return { status: 'stale', currentAttemptId: current?.attempt_id ?? null };
      }
      if (current.predecessor_attempt_id !== expectedPredecessor) {
        return {
          status: 'conflict', currentAttemptId: current.attempt_id, reason: 'predecessor_mismatch',
        };
      }

      if (current.session_attempt_id === attemptId) {
        if (current.native_session_id === nativeSessionId) {
          return { status: 'duplicate', binding: bindingFor(current) };
        }
        return {
          status: 'conflict', currentAttemptId: current.attempt_id, reason: 'session_mismatch',
        };
      }

      const updated = this.db.prepare(`
        UPDATE external_agent_session_binding
        SET native_session_id = ?, session_attempt_id = ?
        WHERE scope = ? AND attempt_id = ? AND predecessor_attempt_id IS ?
          AND (session_attempt_id IS NULL OR session_attempt_id <> ?)
      `).run(nativeSessionId, attemptId, this.scopeKey, attemptId, expectedPredecessor, attemptId);
      if (updated.changes !== 1) return this.resolveFailedCommit(
        attemptId, expectedPredecessor, nativeSessionId,
      );

      return {
        status: 'committed',
        binding: {
          attemptId,
          predecessorAttemptId: current.predecessor_attempt_id,
          nativeSessionId,
          sessionAttemptId: attemptId,
        },
      };
    })();
  }

  /** Read the binding only while `attemptId` is still the currently claimed attempt. */
  public read(attemptId: string): ExternalAgentSessionReadResult {
    const expectedAttempt = stableIdentifier(attemptId, 'execution attempt', MAX_ATTEMPT_ID_LENGTH);
    const current = this.head();
    if (!current || current.attempt_id !== expectedAttempt) {
      return { status: 'stale', currentAttemptId: current?.attempt_id ?? null };
    }
    return { status: 'current', binding: bindingFor(current) };
  }

  /** A concurrent writer moved the head between this transaction's read and update. */
  private failedBegin(
    attemptId: string,
    expectedPredecessor: string | null,
  ): ExternalAgentSessionBeginResult {
    const current = this.head();
    if (current?.attempt_id === attemptId) {
      return current.predecessor_attempt_id === expectedPredecessor
        ? { status: 'duplicate', binding: bindingFor(current) }
        : { status: 'conflict', currentAttemptId: current.attempt_id, reason: 'predecessor_mismatch' };
    }
    if (current && expectedPredecessor !== current.attempt_id) {
      return { status: 'stale', currentAttemptId: current.attempt_id };
    }
    if (this.attemptExists(attemptId)) {
      return {
        status: 'conflict', currentAttemptId: current?.attempt_id ?? null, reason: 'attempt_reused',
      };
    }
    return { status: 'stale', currentAttemptId: current?.attempt_id ?? null };
  }

  /** A concurrent writer moved the head between this transaction's read and update. */
  private resolveFailedCommit(
    attemptId: string,
    expectedPredecessor: string | null,
    nativeSessionId: string,
  ): ExternalAgentSessionCommitResult {
    const current = this.head();
    if (!current || current.attempt_id !== attemptId) {
      return { status: 'stale', currentAttemptId: current?.attempt_id ?? null };
    }
    if (current.predecessor_attempt_id !== expectedPredecessor) {
      return { status: 'conflict', currentAttemptId: current.attempt_id, reason: 'predecessor_mismatch' };
    }
    return current.session_attempt_id === attemptId && current.native_session_id === nativeSessionId
      ? { status: 'duplicate', binding: bindingFor(current) }
      : { status: 'conflict', currentAttemptId: current.attempt_id, reason: 'session_mismatch' };
  }

  private head(): StoredBinding | undefined {
    return this.db.prepare<StoredBinding>(
      'SELECT * FROM external_agent_session_binding WHERE scope = ?',
    ).get(this.scopeKey);
  }

  private attemptExists(attemptId: string): boolean {
    // The Bun backend returns null for a missing row while the Node backend
    // returns undefined, so absence is checked against both.
    return this.db.prepare<{ attempt_id: string } | null>(`
      SELECT attempt_id FROM external_agent_session_attempt WHERE scope = ? AND attempt_id = ?
    `).get(this.scopeKey, attemptId) != null;
  }

  private insertAttempt(attemptId: string, predecessorAttemptId: string | null): void {
    this.db.prepare(`
      INSERT INTO external_agent_session_attempt (scope, attempt_id, predecessor_attempt_id)
      VALUES (?, ?, ?)
    `).run(this.scopeKey, attemptId, predecessorAttemptId);
  }
}

/**
 * Canonical scope key. The owner/Pod/device component is the existing Run
 * execution key, so a session cannot be reached by another owner, another Pod
 * storage binding or another execution device. Workspace, executor and
 * conversation are appended verbatim and are never normalized or derived.
 */
export function externalAgentSessionScopeKey(scope: ExternalAgentSessionScope): string {
  const execution = runExecutionScopeKey(scope);
  return JSON.stringify([
    execution,
    stableIdentifier(scope.workspaceId, 'workspace id', MAX_WORKSPACE_ID_LENGTH),
    stableIdentifier(scope.executorId, 'executor id', MAX_ATTEMPT_ID_LENGTH),
    stableIdentifier(scope.conversationId, 'conversation id', MAX_ATTEMPT_ID_LENGTH),
  ]);
}

function bindingFor(row: StoredBinding): ExternalAgentSessionBinding {
  return {
    attemptId: row.attempt_id,
    predecessorAttemptId: row.predecessor_attempt_id,
    nativeSessionId: row.native_session_id,
    sessionAttemptId: row.session_attempt_id,
  };
}

function predecessorId(value: string | null): string | null {
  return value === null ? null : stableIdentifier(value, 'predecessor attempt', MAX_ATTEMPT_ID_LENGTH);
}

function stableIdentifier(value: unknown, label: string, maxLength: number): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > maxLength ||
      value.trim() !== value || /[\u0000-\u001f\u007f]/u.test(value)) {
    throw new Error(`Invalid external agent ${label}`);
  }
  return value;
}
