import type { WorkerSpecificationInput, WorkerSpecificationResult } from '../runs/WorkerSpecification';
import {
  Report,
  ReportStatus,
  type EvidenceKindType,
  type ReportKindType,
  type ReportOutcomeType,
  type ReportStatusType,
} from './schema';
import type { RunApprovalStore } from '../runs/RunApproval';
/**
 * ChatKit Store Interface
 * 
 * Abstract interface for persisting threads and items.
 * Based on https://github.com/openai/chatkit-python/blob/main/chatkit/store.py
 */

import type {
  ThreadMetadata,
  ThreadRef,
  ThreadItem,
  Attachment,
  Page,
  StoreItemType,
  ClientToolCallItem,
} from './types';
import { generateId, getThreadIdFromRef, getThreadParent, nowTimestamp } from './types';
import {
  buildRunResourceId,
  buildRunStepResourceId,
  canClaimRun,
  runFinishChanges,
  runFinishMetadataChanges,
  isRunFinishStatus,
  canStartClaimedRun,
  type RunStartInput,
  isRunResourceId,
  isRunStaleAt,
  type RunListOptions,
  type RunRecordData,
  type RunStepRecordData,
  type RunStore,
} from '../runs/store';
import { RunStatus } from '../runs/schema';
import { Task } from '../tasks/schema';
import { mergeRunCancellation } from '../runs/RunStateMerge';
import { assertWorkerTaskAdmission, preserveTaskWorkBinding, buildTaskResourceId, type TaskListOptions, type TaskRecordData, type TaskStore } from '../tasks/store';
import {
  TASK_AUTH_CREDENTIAL_SERVICE,
  type TaskAuthBindingRepository,
  type TaskAuthCredentialRecord,
} from '../tasks/TaskAuthBinding';

/**
 * Context type for store operations (generic)
 */
export type StoreContext = Record<string, unknown>;

export type LegacyTurnClaim = 'claimed' | 'duplicate' | 'conflict';

export interface ClientToolContinuationClaim {
  claimId: string;
  threadRef: ThreadRef;
  item: ClientToolCallItem;
  run: RunRecordData;
}

export interface EvidenceListFilter {
  taskId?: string;
  runId?: string;
  threadId?: string;
}

export interface ReportListFilter {
  taskId?: string;
  runId?: string;
  threadId?: string;
}

export interface EvidenceInput {
  id?: string;
  evidenceKind: EvidenceKindType | string;
  about: string;
  issue?: string | null;
  task?: string | null;
  delivery?: string | null;
  run?: string | null;
  thread?: string | null;
  summary?: string | null;
  specification?: string | null;
  specEtag?: string | null;
  specRevision?: number | null;
  source?: string | null;
  actor?: string | null;
  outcome?: string | null;
  metadata?: Record<string, unknown> | null;
  createdAt?: Date | string;
}

export interface EvidenceRecordData {
  id: string;
  evidenceKind: EvidenceKindType | string;
  about: string;
  issue?: string;
  task?: string;
  delivery?: string;
  run?: string;
  thread?: string;
  summary?: string;
  specification?: string;
  specEtag?: string;
  specRevision?: number;
  source?: string;
  actor?: string;
  outcome?: string;
  metadata?: Record<string, unknown>;
  createdAt: Date;
}

export interface ReportInput {
  id?: string;
  reportKind: ReportKindType | string;
  status?: ReportStatusType | string;
  outcome?: ReportOutcomeType | string | null;
  about: string;
  issue?: string | null;
  task?: string | null;
  delivery?: string | null;
  run?: string | null;
  thread?: string | null;
  evidence?: string[] | null;
  summary: string;
  reviewer?: string | null;
  actor?: string | null;
  specification?: string | null;
  specEtag?: string | null;
  specRevision?: number | null;
  source?: string | null;
  metricFacts?: Record<string, unknown> | null;
  metadata?: Record<string, unknown> | null;
  createdAt?: Date | string;
  publishedAt?: Date | string | null;
  updatedAt?: Date | string;
}

/** Trusted projection of an already-authorized review decision. Ordinary saves cannot set these bindings. */
export interface CreateReviewReportInput extends ReportInput {
  id: string;
  run: string;
  reviewerRun: string;
  evidenceDigest: string;
  evidence: string[];
}

/** Shared model layout; createdAt is the target Run's Unix timestamp in seconds. */
export function reviewReportId(taskId: string, createdAt: number, digest: string): string {
  if (!Number.isSafeInteger(createdAt) || createdAt < 0 || !/^[a-f0-9]{64}$/.test(digest)) {
    throw new Error('Review Report identity requires a finite Run timestamp and digest');
  }
  const date = new Date(createdAt * 1000);
  if (!Number.isFinite(date.getTime())) throw new Error('Invalid Review Report timestamp');
  const defaultId = Report.columns.id.options.defaultValue;
  if (typeof defaultId !== 'function') throw new Error('Shared Report identity factory unavailable');
  return String(defaultId(`report_${digest}`, {
    task: `${Task.config.base}${buildTaskResourceId(taskId)}`, createdAt: date,
  }));
}

export type ReportPatch = Partial<Omit<ReportInput, 'id'>>;

export interface ReportRecordData {
  id: string;
  reportKind: ReportKindType | string;
  status: ReportStatusType | string;
  outcome?: string;
  about: string;
  issue?: string;
  task?: string;
  delivery?: string;
  run?: string;
  thread?: string;
  evidence: string[];
  summary: string;
  reviewerRun?: string;
  evidenceDigest?: string;
  reviewer?: string;
  actor?: string;
  specification?: string;
  specEtag?: string;
  specRevision?: number;
  source?: string;
  metricFacts?: Record<string, unknown>;
  metadata?: Record<string, unknown>;
  createdAt: Date;
  publishedAt?: Date;
  updatedAt: Date;
}

/**
 * Abstract Store interface
 */
export interface ChatKitStore<TContext = StoreContext> extends Partial<RunStore<TContext>>, RunApprovalStore<TContext> {
  /** Observe the selected document; only the bound execution attempt may acknowledge its current version. */
  syncWorkerSpecification?(context: TContext, input: WorkerSpecificationInput, signal?: AbortSignal): Promise<WorkerSpecificationResult>;

  // ID Generation
  generateThreadId(context: TContext, key?: string): string;
  generateItemId(itemType: StoreItemType, thread: ThreadMetadata, context: TContext): string;

  // Thread operations
  loadThread(thread: ThreadRef, context: TContext): Promise<ThreadMetadata>;
  hasLocalRunForThread?(thread: ThreadRef, context: TContext): Promise<boolean>;
  saveThread(thread: ThreadMetadata, context: TContext): Promise<void>;
  loadThreads(limit: number, after: string | undefined, order: string, context: TContext): Promise<Page<ThreadMetadata>>;
  deleteThread(thread: ThreadRef, context: TContext): Promise<void>;

  /** Atomically reserve an explicit request before legacy history or execution is changed. */
  claimLegacyTurn?(
    thread: ThreadRef, requestId: string, fingerprint: string, context: TContext,
  ): Promise<LegacyTurnClaim>;

  // Thread Item operations
  loadThreadItems(thread: ThreadRef, after: string | undefined, limit: number, order: string, context: TContext): Promise<Page<ThreadItem>>;
  addThreadItem(thread: ThreadRef, item: ThreadItem, context: TContext): Promise<void>;
  saveItem(thread: ThreadRef, item: ThreadItem, context: TContext): Promise<void>;
  /** A history import may read only an original user or assistant message. */
  loadItem(thread: ThreadRef, itemId: string, context: TContext, purpose?: 'history-import'): Promise<ThreadItem>;
  deleteThreadItem(thread: ThreadRef, itemId: string, context: TContext): Promise<void>;
  claimClientToolContinuation?(
    input: {
      threadRef: ThreadRef;
      itemId: string;
      claimId: string;
      leaseExpiresAt: number;
      now: number;
    },
    context: TContext,
  ): Promise<ClientToolContinuationClaim | undefined>;
  releaseClientToolContinuation?(
    claim: ClientToolContinuationClaim,
    now: number,
    context: TContext,
  ): Promise<boolean>;

  // Attachment operations (optional)
  saveAttachment?(attachment: Attachment, context: TContext): Promise<void>;
  loadAttachment?(attachmentId: string, context: TContext): Promise<Attachment>;
  deleteAttachment?(attachmentId: string, context: TContext): Promise<void>;

  // Evidence & Report operations (optional)
  readReviewSource?(context: TContext, run: RunRecordData, evidence: EvidenceRecordData): Promise<string | Uint8Array>;
  saveEvidence?(context: TContext, input: EvidenceInput): Promise<EvidenceRecordData>;
  listEvidence?(context: TContext, filter?: EvidenceListFilter): Promise<EvidenceRecordData[]>;
  getEvidence?(context: TContext, id: string): Promise<EvidenceRecordData | null>;
  saveReport?(context: TContext, input: ReportInput): Promise<ReportRecordData>;
  createReviewReportIfAbsent?(context: TContext, input: CreateReviewReportInput): Promise<ReportRecordData>;
  listReports?(context: TContext, filter?: ReportListFilter): Promise<ReportRecordData[]>;
  getReport?(context: TContext, id: string): Promise<ReportRecordData | null>;
  updateReport?(context: TContext, id: string, patch: ReportPatch): Promise<ReportRecordData | null>;
}

/**
 * In-Memory Store Implementation
 * 
 * Simple in-memory store for development and testing.
 * Data is lost when the server restarts.
 */
export class InMemoryStore<TContext = StoreContext> implements ChatKitStore<TContext>, TaskStore<TContext>, TaskAuthBindingRepository<TContext & StoreContext> {
  private threads: Map<string, ThreadMetadata> = new Map();
  private items: Map<string, Map<string, ThreadItem>> = new Map(); // threadId -> (itemId -> item)
  private attachments: Map<string, Attachment> = new Map();
  private runs: Map<string, RunRecordData> = new Map();
  private runSteps: Map<string, RunStepRecordData[]> = new Map();
  private tasks: Map<string, TaskRecordData> = new Map();
  private taskAuthCredentials: Map<string, TaskAuthCredentialRecord> = new Map();
  private evidences: Map<string, EvidenceRecordData> = new Map();
  private reports: Map<string, ReportRecordData> = new Map();

  // Store per-user data using a key from context
  private getUserKey(context: TContext): string {
    const userId = (context as Record<string, unknown>).userId;
    return typeof userId === 'string' ? userId : 'default';
  }

  private getThreadKey(threadId: string, context: TContext): string {
    return `${this.getUserKey(context)}:${threadId}`;
  }

  private normalizeThreadId(thread: ThreadRef): string {
    return getThreadIdFromRef(thread);
  }

  private stripThreadProtocolMetadata(metadata: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
    if (!metadata) {
      return undefined;
    }
    const stripped = { ...metadata };
    delete stripped.chat_id;
    delete stripped.surface_id;
    delete stripped.commandKind;
    delete stripped.parent;
    return Object.keys(stripped).length > 0 ? stripped : undefined;
  }

  // ID Generation
  generateThreadId(_context: TContext, key = generateId('thread')): string {
    return `chat/default/index.ttl#${key}`;
  }

  generateItemId(itemType: StoreItemType, thread: ThreadMetadata, _context: TContext): string {
    const parent = getThreadParent(thread);
    const storageKind = parent?.kind ?? 'chat';
    const storageKey = parent?.key ?? 'default';
    const date = new Date();
    const yyyy = String(date.getUTCFullYear());
    const MM = String(date.getUTCMonth() + 1).padStart(2, '0');
    const dd = String(date.getUTCDate()).padStart(2, '0');
    return `${storageKind}/${storageKey}/${yyyy}/${MM}/${dd}/messages.ttl#${generateId(itemType)}`;
  }

  // Thread operations
  async loadThread(thread: ThreadRef, context: TContext): Promise<ThreadMetadata> {
    const threadId = this.normalizeThreadId(thread);
    const key = this.getThreadKey(threadId, context);
    const threadData = this.threads.get(key);
    if (!threadData) {
      throw new Error(`Thread not found: ${threadId}`);
    }
    return threadData;
  }

  async saveThread(thread: ThreadMetadata, context: TContext): Promise<void> {
    const key = this.getThreadKey(thread.id, context);
    this.threads.set(key, {
      ...thread,
      parent: thread.parent ?? getThreadParent(thread)?.parent,
      metadata: this.stripThreadProtocolMetadata(thread.metadata),
      updated_at: nowTimestamp(),
    });
  }

  async loadThreads(limit: number, after: string | undefined, order: string, context: TContext): Promise<Page<ThreadMetadata>> {
    const userKey = this.getUserKey(context);
    const prefix = `${userKey}:`;
    
    // Get all threads for this user
    const userThreads: ThreadMetadata[] = [];
    for (const [key, thread] of this.threads) {
      if (key.startsWith(prefix)) {
        userThreads.push(thread);
      }
    }

    // Sort by created_at
    userThreads.sort((a, b) => {
      return order === 'desc' ? b.created_at - a.created_at : a.created_at - b.created_at;
    });

    // Apply pagination
    let startIndex = 0;
    if (after) {
      const afterIndex = userThreads.findIndex((t) => t.id === after);
      if (afterIndex !== -1) {
        startIndex = afterIndex + 1;
      }
    }

    const slice = userThreads.slice(startIndex, startIndex + limit);
    const hasMore = startIndex + limit < userThreads.length;

    return {
      data: slice,
      has_more: hasMore,
      after: slice.length > 0 ? slice[slice.length - 1].id : undefined,
    };
  }

  async deleteThread(thread: ThreadRef, context: TContext): Promise<void> {
    const threadId = this.normalizeThreadId(thread);
    const key = this.getThreadKey(threadId, context);
    this.threads.delete(key);
    this.items.delete(key);
  }

  // Thread Item operations
  async loadThreadItems(thread: ThreadRef, after: string | undefined, limit: number, order: string, context: TContext): Promise<Page<ThreadItem>> {
    const threadId = this.normalizeThreadId(thread);
    const key = this.getThreadKey(threadId, context);
    const threadItems = this.items.get(key);
    
    if (!threadItems) {
      return { data: [], has_more: false };
    }

    const itemList = Array.from(threadItems.values());
    
    // Sort by created_at
    itemList.sort((a, b) => {
      return order === 'desc' ? b.created_at - a.created_at : a.created_at - b.created_at;
    });

    // Apply pagination
    let startIndex = 0;
    if (after) {
      const afterIndex = itemList.findIndex((item) => item.id === after);
      if (afterIndex !== -1) {
        startIndex = afterIndex + 1;
      }
    }

    const slice = itemList.slice(startIndex, startIndex + limit);
    const hasMore = startIndex + limit < itemList.length;

    return {
      data: slice,
      has_more: hasMore,
      after: slice.length > 0 ? slice[slice.length - 1].id : undefined,
    };
  }

  async addThreadItem(thread: ThreadRef, item: ThreadItem, context: TContext): Promise<void> {
    const threadId = this.normalizeThreadId(thread);
    const key = this.getThreadKey(threadId, context);
    let threadItems = this.items.get(key);
    if (!threadItems) {
      threadItems = new Map();
      this.items.set(key, threadItems);
    }
    threadItems.set(item.id, item);
  }

  async saveItem(thread: ThreadRef, item: ThreadItem, context: TContext): Promise<void> {
    await this.addThreadItem(thread, item, context);
  }

  async loadItem(thread: ThreadRef, itemId: string, context: TContext): Promise<ThreadItem> {
    const threadId = this.normalizeThreadId(thread);
    const key = this.getThreadKey(threadId, context);
    const threadItems = this.items.get(key);
    if (!threadItems) {
      throw new Error(`Thread not found: ${threadId}`);
    }
    const item = threadItems.get(itemId);
    if (!item) {
      throw new Error(`Item not found: ${itemId}`);
    }
    return item;
  }

  async deleteThreadItem(thread: ThreadRef, itemId: string, context: TContext): Promise<void> {
    const threadId = this.normalizeThreadId(thread);
    const key = this.getThreadKey(threadId, context);
    const threadItems = this.items.get(key);
    if (threadItems) {
      threadItems.delete(itemId);
    }
  }

  async claimClientToolContinuation(
    input: {
      threadRef: ThreadRef;
      itemId: string;
      claimId: string;
      leaseExpiresAt: number;
      now: number;
    },
    context: TContext,
  ): Promise<ClientToolContinuationClaim | undefined> {
    const item = await this.loadItem(input.threadRef, input.itemId, context);
    if (item.type !== 'client_tool_call' || item.status !== 'pending') {
      return undefined;
    }
    const runId = item.metadata?.runId;
    if (typeof runId !== 'string') {
      return undefined;
    }
    const key = this.getRunKey(runId, context);
    const run = this.runs.get(key);
    const waitingTool = run?.metadata?.waitingTool;
    if (
      !run
      || run.status !== RunStatus.WAITING_INPUT
      || run.cancelRequestedAt !== undefined
      || (run.leaseOwner && run.leaseExpiresAt && run.leaseExpiresAt > input.now)
      || typeof waitingTool !== 'object'
      || (waitingTool as { itemId?: unknown }).itemId !== item.id
    ) {
      return undefined;
    }
    const claimed = {
      ...run,
      leaseOwner: input.claimId,
      leaseExpiresAt: input.leaseExpiresAt,
      heartbeatAt: input.now,
      updatedAt: input.now,
    };
    this.runs.set(key, claimed);
    return {
      claimId: input.claimId,
      threadRef: input.threadRef,
      item: { ...item },
      run: { ...claimed },
    };
  }

  async releaseClientToolContinuation(
    claim: ClientToolContinuationClaim,
    now: number,
    context: TContext,
  ): Promise<boolean> {
    const key = this.getRunKey(claim.run.id, context);
    const run = this.runs.get(key);
    if (!run || run.cancelRequestedAt !== undefined || run.status === RunStatus.CANCELLED || run.leaseOwner !== claim.claimId) {
      return false;
    }
    this.runs.set(key, {
      ...claim.run,
      status: RunStatus.WAITING_INPUT,
      leaseOwner: undefined,
      leaseExpiresAt: undefined,
      heartbeatAt: now,
      updatedAt: now,
    });
    await this.saveItem(claim.threadRef, {
      ...claim.item,
      status: 'pending',
      output: undefined,
    }, context);
    return true;
  }

  // Attachment operations
  async saveAttachment(attachment: Attachment, _context: TContext): Promise<void> {
    this.attachments.set(attachment.id, attachment);
  }

  async loadAttachment(attachmentId: string, _context: TContext): Promise<Attachment> {
    const attachment = this.attachments.get(attachmentId);
    if (!attachment) {
      throw new Error(`Attachment not found: ${attachmentId}`);
    }
    return attachment;
  }

  async deleteAttachment(attachmentId: string, _context: TContext): Promise<void> {
    this.attachments.delete(attachmentId);
  }

  async finishOwnedRun(proposed: RunRecordData, owner: string, context: TContext): Promise<boolean> {
    if (typeof owner !== 'string' || !owner.trim() || !isRunFinishStatus(proposed.status)) return false;
    const key = this.getRunKey(proposed.id, context);
    const current = this.runs.get(key);
    if (current?.status !== RunStatus.RUNNING || current.leaseOwner !== owner) return false;
    const merged = mergeRunCancellation({ ...current, ...runFinishChanges(proposed) }, current);
    const metadataChanges = runFinishMetadataChanges({ ...proposed, status: merged.status }, current.metadata);
    if (Object.keys(metadataChanges).length > 0) {
      merged.metadata = { ...current.metadata, ...metadataChanges };
    }
    this.runs.set(key, merged);
    Object.assign(proposed, merged);
    return true;
  }

  async saveRun(run: RunRecordData, context: TContext): Promise<void> {
    run.id = buildRunResourceId(run.id);
    const key = this.getRunKey(run.id, context);
    const merged = mergeRunCancellation(run, this.runs.get(key));
    this.runs.set(key, merged);
    Object.assign(run, merged);
  }

  async loadRun(runId: string, context: TContext): Promise<RunRecordData> {
    const run = this.runs.get(this.getRunKey(runId, context));
    if (!run) {
      throw new Error(`Run not found: ${runId}`);
    }
    return { ...run };
  }

  /** Committed in-memory state is already exact; admission reads it directly. */
  async loadCommittedRun(runId: string, context: TContext): Promise<RunRecordData> {
    return this.loadRun(runId, context);
  }

  async listRuns(options: RunListOptions, context: TContext): Promise<RunRecordData[]> {
    const userKey = this.getUserKey(context);
    const prefix = `${userKey}:`;
    let runs = Array.from(this.runs.entries())
      .filter(([key]) => key.startsWith(prefix))
      .map(([, run]) => ({ ...run }));

    if (options.task) {
      runs = runs.filter((run) => run.task === options.task);
    }
    if (options.thread) {
      runs = runs.filter((run) => run.thread === options.thread);
    }
    if (options.workspace) {
      runs = runs.filter((run) => run.workspace === options.workspace);
    }
    if (options.status) {
      runs = runs.filter((run) => run.status === options.status);
    }

    runs.sort((a, b) => b.createdAt - a.createdAt || b.id.localeCompare(a.id));
    return runs.slice(0, options.limit ?? runs.length);
  }

  async appendRunStep(event: RunStepRecordData, context: TContext): Promise<void> {
    if (!isRunResourceId(event.runId)) {
      throw new Error(`RunStep runId must be a complete Run resource id: ${event.runId}`);
    }
    event.id = buildRunStepResourceId(event.id);
    const key = this.getRunKey(event.runId, context);
    const events = this.runSteps.get(key) ?? [];
    events.push({ ...event });
    this.runSteps.set(key, events);
  }

  async loadRunSteps(runId: string, context: TContext): Promise<RunStepRecordData[]> {
    return [...(this.runSteps.get(this.getRunKey(runId, context)) ?? [])];
  }

  async startClaimedRun(input: RunStartInput, context: TContext): Promise<RunRecordData | undefined> {
    if (!Number.isSafeInteger(input.now)) return undefined;
    const key = this.getRunKey(input.runId, context);
    const current = this.runs.get(key);
    const now = Math.max(input.now, nowTimestamp());
    if (!current || !canStartClaimedRun(current, { ...input, now })) return undefined;
    const started: RunRecordData = {
      ...current, status: RunStatus.RUNNING, startedAt: now, updatedAt: Math.max(now, current.updatedAt),
      ...(input.acquireUntil === undefined ? {} : {
        leaseOwner: input.leaseOwner, leaseExpiresAt: input.acquireUntil, heartbeatAt: now,
      }),
    };
    this.runs.set(key, started);
    return { ...started };
  }

  async claimRun(input: {
    runId: string;
    leaseOwner: string;
    leaseExpiresAt: number;
    now: number;
  }, context: TContext): Promise<RunRecordData | undefined> {
    const key = this.getRunKey(input.runId, context);
    const run = this.runs.get(key);
    if (!run || !canClaimRun(run, input)) {
      return undefined;
    }
    const claimed = {
      ...run,
      leaseOwner: input.leaseOwner,
      leaseExpiresAt: input.leaseExpiresAt,
      heartbeatAt: input.now,
      updatedAt: input.now,
    };
    this.runs.set(key, claimed);
    return { ...claimed };
  }

  async renewRunLease(input: {
    runId: string;
    leaseOwner: string;
    leaseExpiresAt: number;
    now: number;
  }, context: TContext): Promise<RunRecordData | undefined> {
    const key = this.getRunKey(input.runId, context);
    const run = this.runs.get(key);
    if (
      !run
      || run.status !== 'running'
      || run.cancelRequestedAt !== undefined
      || run.leaseOwner !== input.leaseOwner
    ) {
      return undefined;
    }
    const renewed: RunRecordData = {
      ...run,
      heartbeatAt: input.now,
      leaseExpiresAt: input.leaseExpiresAt,
      updatedAt: input.now,
    };
    this.runs.set(key, renewed);
    return { ...renewed };
  }

  async recoverStaleRun(input: {
    runId: string;
    now: number;
    fallbackStaleTimeoutSeconds: number;
    errorMessage: string;
  }, context: TContext): Promise<RunRecordData | undefined> {
    const key = this.getRunKey(input.runId, context);
    const current = this.runs.get(key);
    if (!current || current.status !== RunStatus.RUNNING) {
      return undefined;
    }
    if (!isRunStaleAt(current, input.now, input.fallbackStaleTimeoutSeconds)) {
      return undefined;
    }
    const terminalStatus = current.cancelRequestedAt !== undefined
      ? RunStatus.CANCELLED
      : RunStatus.FAILED;
    const recovered: RunRecordData = {
      ...current,
      status: terminalStatus,
      completedAt: input.now,
      updatedAt: input.now,
      leaseOwner: undefined,
      leaseExpiresAt: undefined,
      error: terminalStatus === RunStatus.FAILED ? input.errorMessage : current.error,
      metadata: {
        ...(current.metadata ?? {}),
        watchdogRecovered: true,
        watchdogRecoveredAt: input.now,
      },
    };
    this.runs.set(key, recovered);
    return { ...recovered };
  }

  async admitWorkerTask(task: TaskRecordData, context: TContext): Promise<'created' | 'existing'> {
    assertWorkerTaskAdmission(task);
    if (this.tasks.has(this.getTaskKey(task.id, context))) return 'existing';
    // No await between checking the exact subject and publishing its first row.
    this.putTask(task, context);
    return 'created';
  }

  async saveTask(task: TaskRecordData, context: TContext): Promise<void> {
    task.id = buildTaskResourceId(task.id);
    const binding = preserveTaskWorkBinding(task, this.tasks.get(this.getTaskKey(task.id, context)));
    this.putTask({ ...task, ...binding }, context);
    Object.assign(task, binding);
  }

  private putTask(task: TaskRecordData, context: TContext): void {
    this.tasks.set(this.getTaskKey(task.id, context), {
      ...task,
      metadata: this.withAuthBindingMetadata(task.metadata, task.authBinding),
    });
  }

  async loadCommittedTask(taskId: string, context: TContext): Promise<TaskRecordData> {
    return this.loadTask(taskId, context);
  }

  async loadTask(taskId: string, context: TContext): Promise<TaskRecordData> {
    const task = this.tasks.get(this.getTaskKey(taskId, context));
    if (!task) {
      throw new Error(`Task not found: ${taskId}`);
    }
    return { ...task };
  }

  async listTasks(options: TaskListOptions, context: TContext): Promise<TaskRecordData[]> {
    const userKey = this.getUserKey(context);
    const prefix = `${userKey}:`;
    const dueAt = options.dueAt ?? nowTimestamp();
    let tasks = Array.from(this.tasks.entries())
      .filter(([key]) => key.startsWith(prefix))
      .map(([, task]) => ({ ...task }));

    if (options.status) {
      tasks = tasks.filter((task) => task.status === options.status);
    }
    if (options.triggerKind) {
      tasks = tasks.filter((task) => task.triggerKind === options.triggerKind);
    }
    if (options.eventName) {
      tasks = tasks.filter((task) => task.eventName === options.eventName);
    }
    if (typeof options.dueAt === 'number') {
      tasks = tasks.filter((task) => typeof task.nextRunAt === 'number' && task.nextRunAt <= dueAt);
    }

    tasks.sort((a, b) => (a.nextRunAt ?? a.createdAt) - (b.nextRunAt ?? b.createdAt) || a.id.localeCompare(b.id));
    return tasks.slice(0, options.limit ?? tasks.length);
  }

  async saveTaskAuthCredential(input: {
    id: string;
    apiKey: string;
    displayName?: string;
    expiresAt?: number;
  }, context: TContext & StoreContext): Promise<TaskAuthCredentialRecord> {
    const record: TaskAuthCredentialRecord = {
      id: input.id,
      service: TASK_AUTH_CREDENTIAL_SERVICE,
      status: 'active',
      apiKey: input.apiKey,
      label: input.displayName,
      oauthExpiresAt: input.expiresAt ? new Date(input.expiresAt * 1000).toISOString() : undefined,
      createdAt: new Date().toISOString(),
    };
    this.taskAuthCredentials.set(this.getTaskAuthCredentialKey(input.id, context), record);
    return { ...record };
  }

  async loadTaskAuthCredential(id: string, context: TContext & StoreContext): Promise<TaskAuthCredentialRecord | undefined> {
    const record = this.taskAuthCredentials.get(this.getTaskAuthCredentialKey(id, context));
    return record ? { ...record } : undefined;
  }

  async saveEvidence(context: TContext, input: EvidenceInput): Promise<EvidenceRecordData> {
    const createdAt = this.toDateValue(input.createdAt) ?? new Date();
    const id = input.id?.trim() || this.generateInMemoryDatedId('evidence', createdAt, 'ev', false);
    const record: EvidenceRecordData = {
      id,
      evidenceKind: input.evidenceKind,
      about: input.about,
      issue: input.issue ?? undefined,
      task: input.task ?? undefined,
      delivery: input.delivery ?? undefined,
      run: input.run ?? undefined,
      thread: input.thread ?? undefined,
      summary: input.summary ?? undefined,
      specification: input.specification ?? undefined,
      specEtag: input.specEtag ?? undefined,
      specRevision: input.specRevision ?? undefined,
      source: input.source ?? undefined,
      actor: input.actor ?? undefined,
      outcome: input.outcome ?? undefined,
      metadata: input.metadata ? { ...input.metadata } : undefined,
      createdAt,
    };
    this.evidences.set(this.getEvidenceKey(id, context), record);
    return this.cloneEvidence(record);
  }

  async listEvidence(context: TContext, filter?: EvidenceListFilter): Promise<EvidenceRecordData[]> {
    const prefix = `${this.getUserKey(context)}:`;
    let items = Array.from(this.evidences.entries())
      .filter(([key]) => key.startsWith(prefix))
      .map(([, item]) => this.cloneEvidence(item));

    if (filter?.taskId) {
      items = items.filter((item) => this.matchesTaskRef(item.task, filter.taskId!));
    }
    if (filter?.runId) {
      items = items.filter((item) => item.run === filter.runId);
    }
    if (filter?.threadId) {
      items = items.filter((item) => item.thread === filter.threadId);
    }

    return items.sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime() || b.id.localeCompare(a.id));
  }

  async getEvidence(context: TContext, id: string): Promise<EvidenceRecordData | null> {
    const record = this.evidences.get(this.getEvidenceKey(id, context));
    return record ? this.cloneEvidence(record) : null;
  }

  async saveReport(context: TContext, input: ReportInput): Promise<ReportRecordData> {
    const createdAt = this.toDateValue(input.createdAt) ?? new Date();
    const updatedAt = this.toDateValue(input.updatedAt) ?? createdAt;
    const id = input.id?.trim() || this.generateInMemoryDatedId('reports', createdAt, 'report', true);
    const record: ReportRecordData = {
      id,
      reportKind: input.reportKind,
      status: input.status ?? ReportStatus.DRAFT,
      outcome: input.outcome ?? undefined,
      about: input.about,
      issue: input.issue ?? undefined,
      task: input.task ?? undefined,
      delivery: input.delivery ?? undefined,
      run: input.run ?? undefined,
      thread: input.thread ?? undefined,
      evidence: [...(input.evidence ?? [])],
      summary: input.summary,
      reviewer: input.reviewer ?? undefined,
      actor: input.actor ?? undefined,
      specification: input.specification ?? undefined,
      specEtag: input.specEtag ?? undefined,
      specRevision: input.specRevision ?? undefined,
      source: input.source ?? undefined,
      metricFacts: input.metricFacts ? { ...input.metricFacts } : undefined,
      metadata: input.metadata ? { ...input.metadata } : undefined,
      createdAt,
      publishedAt: this.toDateValue(input.publishedAt) ?? undefined,
      updatedAt,
    };
    this.reports.set(this.getReportKey(id, context), record);
    return this.cloneReport(record);
  }

  async listReports(context: TContext, filter?: ReportListFilter): Promise<ReportRecordData[]> {
    const prefix = `${this.getUserKey(context)}:`;
    let items = Array.from(this.reports.entries())
      .filter(([key]) => key.startsWith(prefix))
      .map(([, item]) => this.cloneReport(item));

    if (filter?.taskId) {
      items = items.filter((item) => this.matchesTaskRef(item.task, filter.taskId!));
    }
    if (filter?.runId) {
      items = items.filter((item) => item.run === filter.runId);
    }
    if (filter?.threadId) {
      items = items.filter((item) => item.thread === filter.threadId);
    }

    return items.sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime() || b.id.localeCompare(a.id));
  }

  async getReport(context: TContext, id: string): Promise<ReportRecordData | null> {
    const record = this.reports.get(this.getReportKey(id, context));
    return record ? this.cloneReport(record) : null;
  }

  async updateReport(context: TContext, id: string, patch: ReportPatch): Promise<ReportRecordData | null> {
    const key = this.getReportKey(id, context);
    const existing = this.reports.get(key);
    if (!existing) {
      return null;
    }

    const updated: ReportRecordData = {
      ...existing,
      ...(patch.reportKind !== undefined ? { reportKind: patch.reportKind } : {}),
      ...(patch.status !== undefined ? { status: patch.status } : {}),
      ...(patch.outcome !== undefined ? { outcome: patch.outcome ?? undefined } : {}),
      ...(patch.about !== undefined ? { about: patch.about } : {}),
      ...(patch.issue !== undefined ? { issue: patch.issue ?? undefined } : {}),
      ...(patch.task !== undefined ? { task: patch.task ?? undefined } : {}),
      ...(patch.delivery !== undefined ? { delivery: patch.delivery ?? undefined } : {}),
      ...(patch.run !== undefined ? { run: patch.run ?? undefined } : {}),
      ...(patch.thread !== undefined ? { thread: patch.thread ?? undefined } : {}),
      ...(patch.evidence !== undefined ? { evidence: [...(patch.evidence ?? [])] } : {}),
      ...(patch.summary !== undefined ? { summary: patch.summary } : {}),
      ...(patch.reviewer !== undefined ? { reviewer: patch.reviewer ?? undefined } : {}),
      ...(patch.actor !== undefined ? { actor: patch.actor ?? undefined } : {}),
      ...(patch.specification !== undefined ? { specification: patch.specification ?? undefined } : {}),
      ...(patch.specEtag !== undefined ? { specEtag: patch.specEtag ?? undefined } : {}),
      ...(patch.specRevision !== undefined ? { specRevision: patch.specRevision ?? undefined } : {}),
      ...(patch.source !== undefined ? { source: patch.source ?? undefined } : {}),
      ...(patch.metricFacts !== undefined ? { metricFacts: patch.metricFacts ? { ...patch.metricFacts } : undefined } : {}),
      ...(patch.metadata !== undefined ? { metadata: patch.metadata ? { ...patch.metadata } : undefined } : {}),
      ...(patch.publishedAt !== undefined ? { publishedAt: this.toDateValue(patch.publishedAt) ?? undefined } : {}),
      updatedAt: this.toDateValue(patch.updatedAt) ?? new Date(),
    };
    this.reports.set(key, updated);
    return this.cloneReport(updated);
  }

  private toDateValue(value: Date | string | null | undefined): Date | undefined {
    if (!value) {
      return undefined;
    }
    const parsed = value instanceof Date ? value : new Date(value);
    return Number.isNaN(parsed.getTime()) ? undefined : parsed;
  }

  private generateInMemoryDatedId(dir: string, date: Date, prefix: string, useNamedFile: boolean): string {
    const yyyy = String(date.getUTCFullYear());
    const MM = String(date.getUTCMonth() + 1).padStart(2, '0');
    const dd = String(date.getUTCDate()).padStart(2, '0');
    const localKey = generateId(prefix);
    return useNamedFile
      ? `${dir}/${yyyy}/${MM}/${dd}/${dir}.ttl#${localKey}`
      : `${dir}/${yyyy}/${MM}/${dd}.ttl#${localKey}`;
  }

  private matchesTaskRef(stored: string | undefined, expected: string): boolean {
    if (!stored) {
      return false;
    }
    const normalize = (value: string) => value.replace(/^task\//, '');
    return stored === expected || normalize(stored) === normalize(expected);
  }

  private cloneEvidence(record: EvidenceRecordData): EvidenceRecordData {
    return {
      ...record,
      metadata: record.metadata ? { ...record.metadata } : undefined,
      createdAt: new Date(record.createdAt.getTime()),
    };
  }

  private cloneReport(record: ReportRecordData): ReportRecordData {
    return {
      ...record,
      evidence: [...record.evidence],
      metricFacts: record.metricFacts ? { ...record.metricFacts } : undefined,
      metadata: record.metadata ? { ...record.metadata } : undefined,
      createdAt: new Date(record.createdAt.getTime()),
      publishedAt: record.publishedAt ? new Date(record.publishedAt.getTime()) : undefined,
      updatedAt: new Date(record.updatedAt.getTime()),
    };
  }

  private withAuthBindingMetadata(
    metadata: Record<string, unknown> | undefined,
    authBinding: TaskRecordData['authBinding'],
  ): Record<string, unknown> | undefined {
    if (!authBinding) {
      return metadata;
    }
    return {
      ...(metadata ?? {}),
      authBinding,
    };
  }

  // Utility methods for debugging
  getStats(): { threads: number; items: number; attachments: number } {
    let totalItems = 0;
    for (const threadItems of this.items.values()) {
      totalItems += threadItems.size;
    }
    return {
      threads: this.threads.size,
      items: totalItems,
      attachments: this.attachments.size,
    };
  }

  clear(): void {
    this.threads.clear();
    this.items.clear();
    this.attachments.clear();
    this.runs.clear();
    this.runSteps.clear();
    this.tasks.clear();
    this.taskAuthCredentials.clear();
    this.evidences.clear();
    this.reports.clear();
  }

  private getRunKey(runId: string, context: TContext): string {
    return `${this.getUserKey(context)}:${runId}`;
  }

  private getTaskKey(taskId: string, context: TContext): string {
    return `${this.getUserKey(context)}:${taskId}`;
  }

  private getTaskAuthCredentialKey(id: string, context: TContext): string {
    return `${this.getUserKey(context)}:${id}`;
  }

  private getEvidenceKey(id: string, context: TContext): string {
    return `${this.getUserKey(context)}:${id}`;
  }

  private getReportKey(id: string, context: TContext): string {
    return `${this.getUserKey(context)}:${id}`;
  }
}
