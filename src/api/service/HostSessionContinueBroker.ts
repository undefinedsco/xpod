import { randomBytes, timingSafeEqual } from 'node:crypto';
import {
  createDefaultContinuationRegistry,
  requirePageInfo,
  type HistoryPage,
  type HistoryPageInfo,
  defaultPiSessionRoots,
  executeContinuation,
  sanitizeMessageActivities,
  type ContinueExecutionResult,
  type HostHarnessMessageActivity,
  type HostSessionActionCapabilities,
} from '@undefineds.co/xpod-client';
import { getLoggerFor } from 'global-logger-factory';
import type {
  HostSessionContinuationRequest,
  HostSessionContinuationResponse,
} from './HostSessionContinueService';
import { sanitizeHostSessionText } from './HostSessionSyncService';

export const DEFAULT_BROKER_MAX_TOTAL_JOBS = 512;
export const DEFAULT_BROKER_MAX_PENDING_PER_OWNER = 32;
export const DEFAULT_BROKER_JOB_TTL_MS = 5 * 60_000;
/** Lease applied once a host claims a job: must outlive queue-until-idle waiting (<= 30 min) plus execution. */
export const DEFAULT_BROKER_RUNNING_JOB_TTL_MS = 45 * 60_000;
export const DEFAULT_BROKER_DEFAULT_WAIT_MS = 25_000;
export const DEFAULT_BROKER_MAX_WAIT_MS = 55_000;
export const DEFAULT_DEVICE_ONLINE_WINDOW_MS = 60_000;
export const DEFAULT_DEVICE_POLL_WAIT_SECONDS = 25;
export const MAX_DEVICE_POLL_WAIT_SECONDS = 30;

export type HostSessionContinueJobStatus =
  | 'queued'
  | 'running'
  | 'completed'
  | 'busy'
  | 'failed'
  | 'expired';

export type HostSessionBrokerOp = 'continue' | 'read_messages' | 'start' | 'webrtc_offer';

export interface HostSessionStartJobRequest {
  threadId: string;
  threadIri: string;
  chatIri: string;
  harnessId: string;
  harnessName: string;
  nativeSessionId: string;
  deviceId: string;
  hostId: string;
  cwd?: string;
  prompt: string;
  model?: string;
}

export interface HostSessionWebRtcOfferJobRequest {
  signalId: string;
  deviceId: string;
  offer: { type: 'offer'; sdp: string };
  iceServers?: Array<{ urls: string | string[]; username?: string; credential?: string }>;
  threadId: string;
  threadIri: string;
  chatIri: string;
  harnessId: string;
  harnessName: string;
  nativeSessionId: string;
  hostId: string;
}

export interface HostSessionReadMessagesJobRequest {
  threadId: string;
  threadIri: string;
  chatIri: string;
  harnessId: string;
  harnessName: string;
  nativeSessionId: string;
  deviceId: string;
  hostId: string;
  sourcePath?: string;
  afterCursor?: string;
  page?: HistoryPage;
  limit: number;
}

export interface HostSessionReadMessagesItem {
  key: string;
  role: 'user' | 'assistant' | 'system';
  content: string;
  createdAt: string;
  senderName?: string;
  activities?: HostHarnessMessageActivity[];
}

export type HostSessionContinueJobOutcome =
  | {
    ok: true;
    replyText: string;
    cwd?: string;
    newNativeSessionId?: string;
    model?: string;
    queued?: boolean;
    queuedMessageId?: string;
  }
  | {
    ok: true;
    messages: HostSessionReadMessagesItem[];
    nextCursor?: string | null;
    hasMore?: boolean;
    pageInfo?: HistoryPageInfo;
  }
  | {
    ok: true;
    answer: { type: 'answer'; sdp: string };
  }
  | {
    ok: false;
    code: 'session_busy';
    message?: string;
    sessionStatus?: 'active';
    suggestion?: 'fork_or_wait';
    capabilities?: HostSessionActionCapabilities;
  }
  | {
    ok: false;
    code: 'execution_failed' | 'invalid_request' | 'create_unsupported' | 'unsupported_pagination' | 'cursor_invalid' | 'history_unavailable' | 'scan_limit_exceeded';
    message?: string;
  };

export interface HostSessionContinueJobRecord {
  jobId: string;
  op: HostSessionBrokerOp;
  claimToken?: string;
  ownerWebId: string;
  podUrl: string;
  targetDeviceId: string;
  request: HostSessionContinuationRequest | HostSessionReadMessagesJobRequest | HostSessionStartJobRequest | HostSessionWebRtcOfferJobRequest;
  activeWithinSeconds: number;
  status: HostSessionContinueJobStatus;
  result?: Record<string, unknown>;
  error?: string;
  createdAt: string;
  updatedAt: string;
  expiresAt: string;
}

export interface HostSessionContinueJobClaim {
  jobId: string;
  op: HostSessionBrokerOp;
  claimToken: string;
  ownerWebId: string;
  podUrl: string;
  targetDeviceId: string;
  request: HostSessionContinuationRequest | HostSessionReadMessagesJobRequest | HostSessionStartJobRequest | HostSessionWebRtcOfferJobRequest;
  activeWithinSeconds: number;
  createdAt: string;
  expiresAt: string;
}

export interface HostSessionContinueJobPublicView {
  jobId: string;
  op: HostSessionBrokerOp;
  ownerWebId: string;
  podUrl: string;
  targetDeviceId: string;
  deviceOnline: boolean;
  threadId: string;
  threadIri: string;
  chatIri: string;
  harnessId: string;
  harnessName: string;
  nativeSessionId: string;
  mode?: HostSessionContinuationRequest['mode'];
  status: HostSessionContinueJobStatus;
  result?: Record<string, unknown>;
  error?: string;
  createdAt: string;
  updatedAt: string;
  expiresAt: string;
}

export type HostSessionContinueJobCompletionCallback = (outcome: {
  replyText: string;
  cwd?: string;
  newNativeSessionId?: string;
  model?: string;
  queued?: boolean;
  queuedMessageId?: string;
}) => Promise<Record<string, unknown>>;

export interface EnqueueHostSessionContinueJobInput {
  ownerWebId: string;
  podUrl: string;
  targetDeviceId: string;
  request: HostSessionContinuationRequest;
  activeWithinSeconds: number;
  onCompleted?: HostSessionContinueJobCompletionCallback;
}

export interface EnqueueHostSessionOpJobInput {
  op?: HostSessionBrokerOp;
  ownerWebId: string;
  podUrl: string;
  targetDeviceId: string;
  request: HostSessionContinuationRequest | HostSessionReadMessagesJobRequest | HostSessionStartJobRequest | HostSessionWebRtcOfferJobRequest;
  activeWithinSeconds: number;
  onCompleted?: HostSessionContinueJobCompletionCallback;
}

export interface WaitForNextJobOptions {
  deviceId: string;
  ownerWebId?: string;
  allowedOwners?: ReadonlySet<string>;
  authorizeOwner?: (ownerWebId: string) => boolean | Promise<boolean>;
  waitMs?: number;
  signal?: AbortSignal;
  webrtcSupported?: boolean;
}

export interface CompleteHostSessionContinueJobInput {
  jobId: string;
  claimToken: string;
  deviceId: string;
  ownerWebId?: string;
  authorizeOwner?: (ownerWebId: string) => boolean | Promise<boolean>;
  outcome: HostSessionContinueJobOutcome;
}

export interface HostSessionContinueBrokerOptions {
  /** Only set on non-cloud deployments; enables direct same-host continuation. */
  localDeviceId?: string;
  maxTotalJobs?: number;
  maxPendingPerOwner?: number;
  jobTtlMs?: number;
  runningJobTtlMs?: number;
  defaultWaitMs?: number;
  maxWaitMs?: number;
  deviceOnlineWindowMs?: number;
  now?: () => Date;
  /** Optional local execution override for tests. */
  localExecute?: (
    request: HostSessionContinuationRequest,
    options: { activeWithinSeconds: number },
  ) => Promise<ContinueExecutionResult>;
}

export class HostSessionContinueBusyError extends Error {
  public readonly statusCode = 409;
  public readonly code = 'session_busy' as const;
  public readonly sessionStatus = 'active' as const;
  public readonly suggestion = 'fork_or_wait' as const;
  public readonly capabilities?: HostSessionActionCapabilities;

  constructor(message: string, capabilities?: HostSessionActionCapabilities) {
    super(message);
    this.name = 'HostSessionContinueBusyError';
    this.capabilities = capabilities;
  }
}

interface ClaimWaiter {
  options: WaitForNextJobOptions;
  skippedJobIds: Set<string>;
  checking: boolean;
  settled: boolean;
  timer?: ReturnType<typeof setTimeout>;
  onAbort?: () => void;
  resolve: (claim: HostSessionContinueJobClaim | null) => void;
  cleanup: () => void;
}

interface CompletionWaiter {
  settled: boolean;
  timer?: ReturnType<typeof setTimeout>;
  onAbort?: () => void;
  resolve: (view: HostSessionContinueJobPublicView) => void;
  cleanup: () => void;
}

function isTerminalStatus(status: HostSessionContinueJobStatus): boolean {
  return status === 'completed' || status === 'busy' || status === 'failed' || status === 'expired';
}

function httpError(statusCode: number, message: string, code?: string): Error & { statusCode: number; code?: string } {
  return Object.assign(new Error(message), { statusCode, ...(code ? { code } : {}) });
}

function constantTimeTokenMatch(expected: string, actual: string): boolean {
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(actual, 'utf8');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

/**
 * In-memory NAT-proof pull-queue relay and same-host executor bridge for
 * Phase 3 cross-device host session continuation.
 *
 * Performs zero Pod writes while jobs are queued or running; Pod persistence
 * runs strictly via the registered `onCompleted` callback once a device
 * reports `ok: true`.
 */
export class HostSessionContinueBroker {
  private readonly logger = getLoggerFor(this);
  public readonly localDeviceId?: string;
  public readonly maxTotalJobs: number;
  public readonly maxPendingPerOwner: number;
  public readonly jobTtlMs: number;
  public readonly runningJobTtlMs: number;
  public readonly defaultWaitMs: number;
  public readonly maxWaitMs: number;
  public readonly deviceOnlineWindowMs: number;

  private readonly now: () => Date;
  private readonly localExecute: (
    request: HostSessionContinuationRequest,
    options: { activeWithinSeconds: number },
  ) => Promise<ContinueExecutionResult>;

  private readonly jobs = new Map<string, HostSessionContinueJobRecord>();
  private readonly expiryTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly completionCallbacks = new Map<string, HostSessionContinueJobCompletionCallback>();
  private readonly completingJobs = new Set<string>();
  private readonly claimWaiters = new Set<ClaimWaiter>();
  private readonly completionWaiters = new Map<string, Set<CompletionWaiter>>();
  private readonly deviceLastSeen = new Map<string, number>();
  private readonly deviceWebRtcSupported = new Map<string, boolean>();
  private closed = false;

  constructor(options: HostSessionContinueBrokerOptions = {}) {
    const localId = options.localDeviceId?.trim();
    this.localDeviceId = localId || undefined;
    this.maxTotalJobs = options.maxTotalJobs ?? DEFAULT_BROKER_MAX_TOTAL_JOBS;
    this.maxPendingPerOwner = options.maxPendingPerOwner ?? DEFAULT_BROKER_MAX_PENDING_PER_OWNER;
    this.jobTtlMs = options.jobTtlMs ?? DEFAULT_BROKER_JOB_TTL_MS;
    this.runningJobTtlMs = options.runningJobTtlMs ?? DEFAULT_BROKER_RUNNING_JOB_TTL_MS;
    this.defaultWaitMs = options.defaultWaitMs ?? DEFAULT_BROKER_DEFAULT_WAIT_MS;
    this.maxWaitMs = options.maxWaitMs ?? DEFAULT_BROKER_MAX_WAIT_MS;
    this.deviceOnlineWindowMs = options.deviceOnlineWindowMs ?? DEFAULT_DEVICE_ONLINE_WINDOW_MS;
    this.now = options.now ?? (() => new Date());
    this.localExecute = options.localExecute ?? (async (request, execOptions) => {
      const registry = createDefaultContinuationRegistry({
        allowedSessionRoots: defaultPiSessionRoots(),
      });
      return executeContinuation({
        harnessId: request.harnessId,
        nativeSessionId: request.nativeSessionId,
        prompt: request.prompt,
        mode: request.mode,
        ...(request.model ? { model: request.model } : {}),
        sourcePath: request.sourcePath,
        cwd: request.cwd,
        handoffContext: request.handoffContext,
        activeWithinSeconds: execOptions.activeWithinSeconds,
        allowedSessionRoots: request.harnessId === 'pi' ? defaultPiSessionRoots() : undefined,
        registry,
      });
    });
  }

  public isLocalDevice(targetDeviceId?: string): boolean {
    if (!this.localDeviceId) return false;
    const normalized = targetDeviceId?.trim();
    return !normalized || normalized === this.localDeviceId;
  }

  public recordDeviceSeen(deviceId: string): void {
    const normalized = deviceId.trim();
    if (!normalized) return;
    this.deviceLastSeen.set(normalized, this.now().getTime());
  }

  public isDeviceOnline(deviceId: string): boolean {
    const normalized = deviceId.trim();
    if (!normalized) return false;
    const lastSeen = this.deviceLastSeen.get(normalized);
    if (lastSeen === undefined) return false;
    return this.now().getTime() - lastSeen <= this.deviceOnlineWindowMs;
  }

  public isDeviceWebRtcSupported(deviceId: string): boolean {
    const normalized = deviceId.trim();
    if (!normalized) return false;
    return this.isDeviceOnline(normalized) && this.deviceWebRtcSupported.get(normalized) === true;
  }

  public clampWaitMs(waitMs?: number): number {
    if (waitMs === undefined || !Number.isFinite(waitMs)) {
      return Math.min(Math.max(0, this.defaultWaitMs), this.maxWaitMs);
    }
    return Math.min(Math.max(0, Math.floor(waitMs)), this.maxWaitMs);
  }

  public async executeLocal(
    request: HostSessionContinuationRequest,
    options: { activeWithinSeconds: number },
  ): Promise<HostSessionContinuationResponse> {
    const result = await this.localExecute(request, options);
    if (result.ok) {
      return {
        replyText: result.replyText,
        ...(result.newNativeSessionId ? { newNativeSessionId: result.newNativeSessionId } : {}),
        ...(result.model ? { model: result.model } : {}),
        ...(result.queued ? { queued: true } : {}),
        ...(result.queuedMessageId ? { queuedMessageId: result.queuedMessageId } : {}),
      };
    }
    if (result.code === 'session_busy') {
      throw new HostSessionContinueBusyError(
        result.message,
        'capabilities' in result ? result.capabilities : undefined,
      );
    }
    throw httpError(result.status >= 400 && result.status < 600 ? result.status : 502, sanitizeHostSessionText(result.message, 500), result.code);
  }

  public enqueueJob(input: EnqueueHostSessionContinueJobInput): HostSessionContinueJobPublicView {
    return this.enqueueOpJob({ ...input, op: 'continue' });
  }

  public enqueueOpJob(input: EnqueueHostSessionOpJobInput): HostSessionContinueJobPublicView {
    if (this.closed) {
      throw httpError(503, 'Host session continuation broker is shutting down', 'broker_closed');
    }
    this.pruneExpiredJobs();

    let ownerPending = 0;
    for (const job of this.jobs.values()) {
      if (job.ownerWebId === input.ownerWebId && !isTerminalStatus(job.status)) {
        ownerPending += 1;
      }
    }
    if (ownerPending >= this.maxPendingPerOwner) {
      throw httpError(429, 'Too many pending host session continuation jobs for this owner', 'too_many_pending_jobs');
    }

    this.evictTerminalJobsIfNeeded();
    if (this.jobs.size >= this.maxTotalJobs) {
      throw httpError(503, 'Host session continuation queue is full', 'queue_full');
    }

    const nowDate = this.now();
    const createdAt = nowDate.toISOString();
    const expiresAt = new Date(nowDate.getTime() + this.jobTtlMs).toISOString();
    const jobId = `hscj_${randomBytes(12).toString('hex')}`;
    const op: HostSessionBrokerOp = input.op === 'read_messages'
      ? 'read_messages'
      : input.op === 'start'
        ? 'start'
        : input.op === 'webrtc_offer'
          ? 'webrtc_offer'
          : 'continue';

    const record: HostSessionContinueJobRecord = {
      jobId,
      op,
      ownerWebId: input.ownerWebId,
      podUrl: input.podUrl,
      targetDeviceId: input.targetDeviceId,
      request: input.request,
      activeWithinSeconds: input.activeWithinSeconds,
      status: 'queued',
      createdAt,
      updatedAt: createdAt,
      expiresAt,
    };

    this.jobs.set(jobId, record);
    if (input.onCompleted) {
      this.completionCallbacks.set(jobId, input.onCompleted);
    }

    const timer = setTimeout(() => {
      this.expireJob(jobId);
    }, Math.max(1, this.jobTtlMs));
    timer.unref?.();
    this.expiryTimers.set(jobId, timer);

    this.notifyClaimWaiters();
    return this.toPublicView(record);
  }

  public async waitForNextJob(options: WaitForNextJobOptions): Promise<HostSessionContinueJobClaim | null> {
    const deviceId = options.deviceId.trim();
    if (!deviceId) {
      throw httpError(400, 'deviceId is required');
    }
    this.recordDeviceSeen(deviceId);
    if (options.webrtcSupported !== undefined) {
      this.deviceWebRtcSupported.set(deviceId, options.webrtcSupported);
    }
    this.pruneExpiredJobs();

    if (this.closed || options.signal?.aborted) {
      return null;
    }

    const normalizedOptions: WaitForNextJobOptions = { ...options, deviceId };
    const skipped = new Set<string>();
    const immediate = await this.tryClaimMatchingJob(normalizedOptions, skipped);
    if (immediate) {
      return immediate;
    }

    const waitMs = this.clampWaitMs(options.waitMs);
    if (waitMs <= 0 || this.closed || options.signal?.aborted) {
      return null;
    }

    return new Promise<HostSessionContinueJobClaim | null>((resolve) => {
      const waiter: ClaimWaiter = {
        options: normalizedOptions,
        skippedJobIds: skipped,
        checking: false,
        settled: false,
        resolve: (claim) => {
          if (waiter.settled) return;
          waiter.settled = true;
          waiter.cleanup();
          resolve(claim);
        },
        cleanup: () => {
          this.claimWaiters.delete(waiter);
          if (waiter.timer) {
            clearTimeout(waiter.timer);
            waiter.timer = undefined;
          }
          if (waiter.onAbort && options.signal) {
            options.signal.removeEventListener('abort', waiter.onAbort);
            waiter.onAbort = undefined;
          }
        },
      };

      waiter.timer = setTimeout(() => {
        waiter.resolve(null);
      }, waitMs);
      waiter.timer.unref?.();

      if (options.signal) {
        waiter.onAbort = () => waiter.resolve(null);
        options.signal.addEventListener('abort', waiter.onAbort, { once: true });
      }

      this.claimWaiters.add(waiter);
    });
  }

  public async waitForCompletion(
    jobId: string,
    waitMs: number,
    signal?: AbortSignal,
  ): Promise<HostSessionContinueJobPublicView | undefined> {
    this.pruneExpiredJobs();
    const record = this.jobs.get(jobId);
    if (!record) return undefined;
    if (isTerminalStatus(record.status)) {
      return this.toPublicView(record);
    }

    const boundedWaitMs = this.clampWaitMs(waitMs);
    if (boundedWaitMs <= 0 || this.closed || signal?.aborted) {
      return this.toPublicView(record);
    }

    return new Promise<HostSessionContinueJobPublicView>((resolve) => {
      const waiter: CompletionWaiter = {
        settled: false,
        resolve: (view) => {
          if (waiter.settled) return;
          waiter.settled = true;
          waiter.cleanup();
          resolve(view);
        },
        cleanup: () => {
          const set = this.completionWaiters.get(jobId);
          if (set) {
            set.delete(waiter);
            if (set.size === 0) this.completionWaiters.delete(jobId);
          }
          if (waiter.timer) {
            clearTimeout(waiter.timer);
            waiter.timer = undefined;
          }
          if (waiter.onAbort && signal) {
            signal.removeEventListener('abort', waiter.onAbort);
            waiter.onAbort = undefined;
          }
        },
      };

      waiter.timer = setTimeout(() => {
        const latest = this.jobs.get(jobId);
        waiter.resolve(latest ? this.toPublicView(latest) : this.toPublicView(record));
      }, boundedWaitMs);
      waiter.timer.unref?.();

      if (signal) {
        waiter.onAbort = () => {
          const latest = this.jobs.get(jobId);
          waiter.resolve(latest ? this.toPublicView(latest) : this.toPublicView(record));
        };
        signal.addEventListener('abort', waiter.onAbort, { once: true });
      }

      let set = this.completionWaiters.get(jobId);
      if (!set) {
        set = new Set();
        this.completionWaiters.set(jobId, set);
      }
      set.add(waiter);
    });
  }

  public async completeJob(
    input: CompleteHostSessionContinueJobInput,
  ): Promise<HostSessionContinueJobPublicView> {
    this.pruneExpiredJobs();
    const record = this.jobs.get(input.jobId);
    if (!record) {
      throw httpError(404, 'Continuation job not found', 'job_not_found');
    }
    if (input.ownerWebId !== undefined && record.ownerWebId !== input.ownerWebId) {
      throw httpError(404, 'Continuation job not found', 'job_not_found');
    }
    if (input.authorizeOwner) {
      const allowed = await input.authorizeOwner(record.ownerWebId);
      if (!allowed) {
        throw httpError(404, 'Continuation job not found', 'job_not_found');
      }
    }
    if (record.targetDeviceId !== input.deviceId) {
      throw httpError(403, 'Job does not belong to this device', 'device_mismatch');
    }
    if (isTerminalStatus(record.status) || this.completingJobs.has(record.jobId)) {
      throw httpError(409, 'Continuation job is already terminal', 'job_already_terminal');
    }
    if (record.status !== 'running' || !record.claimToken) {
      throw httpError(409, 'Continuation job has not been claimed', 'job_not_claimed');
    }
    if (!constantTimeTokenMatch(record.claimToken, input.claimToken)) {
      throw httpError(403, 'Invalid claimToken', 'invalid_claim_token');
    }

    this.recordDeviceSeen(input.deviceId);
    // Invalidate claimToken immediately so replay attempts cannot re-enter completion.
    delete record.claimToken;
    this.completingJobs.add(record.jobId);

    try {
      const callback = this.completionCallbacks.get(record.jobId);
      this.completionCallbacks.delete(record.jobId);

      if (input.outcome.ok && 'messages' in input.outcome) {
        const sanitizedMessages = input.outcome.messages
          .slice(0, 200)
          .map((msg) => {
            const activities = sanitizeMessageActivities(msg.activities);
            return {
              key: sanitizeHostSessionText(msg.key, 256),
              role: msg.role,
              content: sanitizeHostSessionText(msg.content, 4_000),
              createdAt: msg.createdAt,
              ...(msg.senderName ? { senderName: sanitizeHostSessionText(msg.senderName, 160) } : {}),
              ...(activities ? { activities } : {}),
            };
          });
        record.result = {
          messages: sanitizedMessages,
          nextCursor: typeof input.outcome.nextCursor === 'string' ? input.outcome.nextCursor : null,
          hasMore: Boolean(input.outcome.hasMore),
          ...(input.outcome.pageInfo !== undefined ? { pageInfo: requirePageInfo(input.outcome.pageInfo) } : {}),
        };
        record.status = 'completed';
      } else if (input.outcome.ok && 'answer' in input.outcome) {
        record.result = {
          answer: {
            type: 'answer',
            sdp: input.outcome.answer.sdp,
          },
        };
        record.status = 'completed';
      } else if (input.outcome.ok) {
        const sanitizedReply = sanitizeHostSessionText(input.outcome.replyText, 4_000);
        const sanitizedCwd = typeof input.outcome.cwd === 'string'
          ? input.outcome.cwd.replace(/[\u0000-\u001f\u007f]/gu, '').trim().slice(0, 1024) || undefined
          : undefined;
        const queuedFields = {
          ...(input.outcome.queued === true ? { queued: true } : {}),
          ...(typeof input.outcome.queuedMessageId === 'string' && input.outcome.queuedMessageId.trim()
            ? { queuedMessageId: input.outcome.queuedMessageId.trim() }
            : {}),
        };
        if (callback) {
          try {
            const persisted = await callback({
              replyText: sanitizedReply,
              ...(sanitizedCwd ? { cwd: sanitizedCwd } : {}),
              ...(input.outcome.newNativeSessionId ? { newNativeSessionId: input.outcome.newNativeSessionId } : {}),
              ...(input.outcome.model ? { model: input.outcome.model } : {}),
              ...queuedFields,
            });
            record.result = persisted;
            record.status = 'completed';
          } catch (error) {
            const message = sanitizeHostSessionText(
              error instanceof Error ? error.message : String(error),
              500,
            );
            this.logger.warn(`Failed to persist continued turn for job ${record.jobId}: ${message}`);
            record.status = 'failed';
            record.error = message || 'Failed to persist continued turn';
          }
        } else {
          record.result = {
            status: 'continued',
            replyText: sanitizedReply,
            ...(sanitizedCwd ? { cwd: sanitizedCwd } : {}),
            ...(input.outcome.newNativeSessionId ? { newNativeSessionId: input.outcome.newNativeSessionId } : {}),
            ...(input.outcome.model ? { model: input.outcome.model } : {}),
            ...queuedFields,
            bypassedSuperAgent: true,
          };
          record.status = 'completed';
        }
      } else if (input.outcome.code === 'session_busy') {
        const message = sanitizeHostSessionText(
          input.outcome.message ?? 'Session is actively being written on target device',
          500,
        );
        record.status = 'busy';
        record.error = message;
        record.result = {
          error: 'session_busy',
          sessionStatus: 'active',
          suggestion: 'fork_or_wait',
          ...(input.outcome.capabilities ? { capabilities: input.outcome.capabilities } : {}),
          message,
          threadId: record.request.threadId,
          threadIri: record.request.threadIri,
          nativeSessionId: record.request.nativeSessionId,
          targetDeviceId: record.targetDeviceId,
        };
      } else {
        const message = sanitizeHostSessionText(
          input.outcome.message ?? 'Host session continuation failed on target device',
          500,
        );
        record.status = 'failed';
        record.error = message;
        if (['invalid_request','create_unsupported','unsupported_pagination','cursor_invalid','history_unavailable','scan_limit_exceeded'].includes(input.outcome.code)) {
          record.result = { error: input.outcome.code, message };
        }
      }

      record.updatedAt = this.now().toISOString();
      this.clearExpiryTimer(record.jobId);
      const view = this.toPublicView(record);
      this.resolveCompletionWaiters(record.jobId, view);
      return view;
    } finally {
      this.completingJobs.delete(record.jobId);
    }
  }

  /** Discard relay message bodies once the waiting read has consumed its result. */
  public clearReadMessagesResult(jobId: string): void {
    const record = this.jobs.get(jobId);
    if (record?.op === 'read_messages') delete record.result;
  }

  public getJobStatus(jobId: string, ownerWebId: string): HostSessionContinueJobPublicView | undefined {
    this.pruneExpiredJobs();
    const record = this.jobs.get(jobId);
    if (!record || record.ownerWebId !== ownerWebId) {
      return undefined;
    }
    return this.toPublicView(record);
  }

  public cancelJob(jobId: string): void {
    const record = this.jobs.get(jobId);
    if (!record || isTerminalStatus(record.status) || this.completingJobs.has(jobId)) {
      return;
    }
    this.clearExpiryTimer(jobId);
    record.status = 'expired';
    record.error = 'Job timed out before host answered';
    record.updatedAt = this.now().toISOString();
    delete record.claimToken;
    this.completionCallbacks.delete(jobId);
    this.resolveCompletionWaiters(jobId, this.toPublicView(record));
  }

  public close(): void {
    this.closed = true;
    for (const timer of this.expiryTimers.values()) {
      clearTimeout(timer);
    }
    this.expiryTimers.clear();
    this.completionCallbacks.clear();

    for (const waiter of [...this.claimWaiters]) {
      waiter.resolve(null);
    }
    this.claimWaiters.clear();

    for (const [jobId, waiters] of [...this.completionWaiters.entries()]) {
      const record = this.jobs.get(jobId);
      for (const waiter of [...waiters]) {
        if (record) {
          waiter.resolve(this.toPublicView(record));
        } else {
          waiter.cleanup();
        }
      }
    }
    this.completionWaiters.clear();
  }

  private async tryClaimMatchingJob(
    options: WaitForNextJobOptions,
    skipped: Set<string>,
  ): Promise<HostSessionContinueJobClaim | null> {
    const nowMs = this.now().getTime();
    for (const job of this.jobs.values()) {
      if (this.closed || options.signal?.aborted) return null;
      if (job.status !== 'queued') continue;
      if (skipped.has(job.jobId)) continue;
      if (Date.parse(job.expiresAt) <= nowMs) {
        this.expireJob(job.jobId);
        continue;
      }
      if (job.targetDeviceId !== options.deviceId) continue;
      if (options.ownerWebId !== undefined && job.ownerWebId !== options.ownerWebId) continue;
      if (options.allowedOwners !== undefined && !options.allowedOwners.has(job.ownerWebId)) continue;

      if (options.authorizeOwner) {
        let allowed = false;
        try {
          allowed = Boolean(await options.authorizeOwner(job.ownerWebId));
        } catch (error) {
          this.logger.warn(`Owner authorization check failed for job ${job.jobId}: ${sanitizeHostSessionText(error instanceof Error ? error.message : String(error), 200)}`);
          allowed = false;
        }
        if (!allowed) {
          skipped.add(job.jobId);
          continue;
        }
        if (this.closed || options.signal?.aborted) return null;
        if (job.status !== 'queued' || Date.parse(job.expiresAt) <= this.now().getTime()) {
          continue;
        }
      }

      const claimToken = randomBytes(32).toString('base64url');
      job.status = 'running';
      job.claimToken = claimToken;
      job.updatedAt = this.now().toISOString();
      this.extendRunningLease(job);

      return {
        jobId: job.jobId,
        op: job.op,
        claimToken,
        ownerWebId: job.ownerWebId,
        podUrl: job.podUrl,
        targetDeviceId: job.targetDeviceId,
        request: job.request,
        activeWithinSeconds: job.activeWithinSeconds,
        createdAt: job.createdAt,
        expiresAt: job.expiresAt,
      };
    }
    return null;
  }

  private notifyClaimWaiters(): void {
    for (const waiter of [...this.claimWaiters]) {
      if (waiter.settled || waiter.checking) continue;
      waiter.checking = true;
      void this.tryClaimMatchingJob(waiter.options, waiter.skippedJobIds)
        .then((claim) => {
          waiter.checking = false;
          if (claim && !waiter.settled) {
            waiter.resolve(claim);
          }
        })
        .catch(() => {
          waiter.checking = false;
        });
    }
  }

  private resolveCompletionWaiters(jobId: string, view: HostSessionContinueJobPublicView): void {
    const waiters = this.completionWaiters.get(jobId);
    if (!waiters) return;
    for (const waiter of [...waiters]) {
      waiter.resolve(view);
    }
    this.completionWaiters.delete(jobId);
  }

  /** A claimed job may legitimately wait (queue-until-idle) before running; extend its lease past the queued TTL. */
  private extendRunningLease(job: HostSessionContinueJobRecord): void {
    const leaseMs = Math.max(this.runningJobTtlMs, 1);
    const nowMs = this.now().getTime();
    const newExpiry = nowMs + leaseMs;
    if (newExpiry <= Date.parse(job.expiresAt)) return;
    job.expiresAt = new Date(newExpiry).toISOString();
    this.clearExpiryTimer(job.jobId);
    const timer = setTimeout(() => {
      this.expireJob(job.jobId);
    }, leaseMs);
    timer.unref?.();
    this.expiryTimers.set(job.jobId, timer);
  }

  private clearExpiryTimer(jobId: string): void {
    const timer = this.expiryTimers.get(jobId);
    if (timer) {
      clearTimeout(timer);
      this.expiryTimers.delete(jobId);
    }
  }

  private expireJob(jobId: string): void {
    this.clearExpiryTimer(jobId);
    const record = this.jobs.get(jobId);
    if (!record) return;
    if (isTerminalStatus(record.status)) {
      // Drop stale terminal records after TTL once waiters have already drained.
      this.jobs.delete(jobId);
      return;
    }
    if (this.completingJobs.has(jobId)) return;
    record.status = 'expired';
    record.error = 'Continuation job expired before completion';
    record.updatedAt = this.now().toISOString();
    delete record.claimToken;
    this.completionCallbacks.delete(jobId);
    this.resolveCompletionWaiters(jobId, this.toPublicView(record));
  }

  private pruneExpiredJobs(): void {
    const nowMs = this.now().getTime();
    for (const [jobId, record] of [...this.jobs.entries()]) {
      if (Date.parse(record.expiresAt) <= nowMs) {
        this.expireJob(jobId);
      }
    }
  }

  private evictTerminalJobsIfNeeded(): void {
    if (this.jobs.size < this.maxTotalJobs) return;
    for (const [jobId, record] of [...this.jobs.entries()]) {
      if (isTerminalStatus(record.status)) {
        this.clearExpiryTimer(jobId);
        this.jobs.delete(jobId);
        if (this.jobs.size < this.maxTotalJobs) return;
      }
    }
  }

  private toPublicView(record: HostSessionContinueJobRecord): HostSessionContinueJobPublicView {
    const mode = 'mode' in record.request ? record.request.mode : undefined;
    return {
      jobId: record.jobId,
      op: record.op,
      ownerWebId: record.ownerWebId,
      podUrl: record.podUrl,
      targetDeviceId: record.targetDeviceId,
      deviceOnline: this.isDeviceOnline(record.targetDeviceId),
      threadId: record.request.threadId,
      threadIri: record.request.threadIri,
      chatIri: record.request.chatIri,
      harnessId: record.request.harnessId,
      harnessName: record.request.harnessName,
      nativeSessionId: record.request.nativeSessionId,
      ...(mode ? { mode } : {}),
      status: record.status,
      ...(record.result !== undefined ? { result: record.result } : {}),
      ...(record.error !== undefined ? { error: record.error } : {}),
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
      expiresAt: record.expiresAt,
    };
  }
}
